import { createHash, randomBytes } from 'node:crypto';
import { MAX_WS_MESSAGE, PROTOCOL, safeLabel } from '../shared/protocol.ts';
import type { ClientMsg, IceServer, ServerError, ServerMsg } from '../shared/protocol.ts';
import type { AuditEntry, DeviceInfo, FailReason, Limits, NewDevice, Op, Ops, UserInfo } from '../shared/account.ts';
import { normalizeName } from '../shared/account.ts';
import { lv } from '../shared/bytes.ts';
import { verifySig } from '../shared/identity.ts';
import { OpError } from './accounts.ts';
import type { Accounts, Device, User } from './accounts.ts';
import type { Audit } from './audit.ts';
import type { DeviceStore } from './devices.ts';
import { Failures } from './failures.ts';
import { ipBucket, RateLimiter } from './limits.ts';

export interface Socket { send(s: string): void; close(): void }

interface Client {
  sock: Socket; ip: string; host: string; nonce: string; ready: boolean;
  /** When it connected, and when it last said something. */
  since: number; heard: number;
  /** Set for signed-in devices; a helper with a ticket has neither. */
  user?: string; device?: string;
  ticket?: Ticket; guest?: string;
  /** Device code, once registered as a computer that can be controlled. */
  id?: string; sessions: Set<string>; registering: boolean; watching: boolean; busy: number;
}
interface Session { sid: string; host: Client; viewer: Client; granted: boolean; at: number }
/** Lets one helper without an account reach one computer. The computer's own password is still required. */
interface Ticket { h: string; code: string; until: number; guest?: string; live: number }

const TICKET_MS = 10 * 60_000, RESUME_MS = 3 * 60_000;
/** Time to sign in. The program asks for everything it needs before that within about half a minute. */
const HELLO_MS = 60_000, MAX_UNKNOWN = 2000;
/** Computers say something every 15 seconds. The system answers pings even when the program itself hangs, so those prove nothing. */
const SILENT_MS = 90_000;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export interface HubOptions {
  accounts: Accounts; devices: DeviceStore;
  /** `host` is the hostname this client used to reach us, so ICE URLs work for it without extra config. No account: no relay. */
  iceServers(host: string, sid: string, account: string | null): IceServer[];
  /** The account may not relay any more: cut what is still running. */
  stopRelay(account: string): void;
  /** Daily copies of the data, for the administrator. */
  backups?: { last(): number; text(): string };
  /** Lasting record of what was done to accounts and devices. */
  audit?: Audit;
  log(msg: string): void;
  now?(): number;
}

const LIMITS = ['label', 'expires', 'maxDevices', 'quota', 'disabled'] as const;
const limitsOf = (u: Limits): Limits => ({ label: u.label, expires: u.expires, maxDevices: u.maxDevices, quota: u.quota, disabled: u.disabled });
const changes = (from: Limits | null, to: Limits): AuditEntry['changes'] => Object.fromEntries(LIMITS.filter((k) => (from ? from[k] !== to[k] : k !== 'disabled' || to[k])).map((k) => [k, [from ? from[k] : null, to[k]]]));

/**
 * Pairs viewers with hosts of the same account and forwards opaque end-to-end encrypted messages between them.
 * It never sees device passwords, SDP or candidates; the worst a compromised hub can do is refuse service.
 */
export class Hub {
  #o: HubOptions; #a: Accounts; #failures: Failures;
  #clients = new Set<Client>();
  /** Connections that have not signed in. */
  #unknown = 0;
  #hosts = new Map<string, Client>();
  #sessions = new Map<string, Session>();
  #tickets = new Map<string, Ticket>();
  #notify = new Map<string, NodeJS.Timeout>();
  #loginByIp = new RateLimiter(10, 300);
  /** Per account and network, then for all strangers together: guessing stays slow, and it takes many networks to be in the owner's way. */
  #loginFrom = new RateLimiter(15, 900);
  #loginByStrangers = new RateLimiter(150, 900);
  /** Password asked again of somebody who is signed in. */
  #proof = new RateLimiter(10, 900);
  #badToken = new RateLimiter(30, 300);
  #connectByIp = new RateLimiter(20, 60);
  #connectByTarget = new RateLimiter(30, 60);
  #newDevice = new RateLimiter(10, 3600);
  #wakes = new RateLimiter(10, 60);
  #traffic = new RateLimiter(600, 20);

  constructor(o: HubOptions) {
    this.#o = o; this.#a = o.accounts; this.#failures = new Failures(o.audit, o.log);
    setInterval(() => this.sweep(), 15_000).unref();
    setInterval(() => this.#a.prune(), 6 * 3600_000).unref();
  }

  get stats() { return { clients: this.#clients.size, hosts: this.#hosts.size, sessions: this.#sessions.size }; }

  connect(sock: Socket, ip: string, host: string): { message(raw: string): void; close(): void } {
    const c: Client = { sock, ip, host, nonce: randomBytes(24).toString('base64url'), ready: false, since: this.#now(), heard: this.#now(), sessions: new Set(), registering: false, watching: false, busy: 0 };
    // The one that has been silent longest goes first; real ones sign in within moments.
    if (++this.#unknown > MAX_UNKNOWN) for (const old of this.#clients) if (!old.ready) { this.#cut(old); break; }
    this.#clients.add(c);
    this.#send(c, { t: 'challenge', v: PROTOCOL, nonce: c.nonce });
    // Nothing a client sends may end the service.
    return { message: (raw) => void this.#message(c, raw).catch((e) => { this.#o.log(`消息处理失败: ${(e as Error).stack ?? e}`); this.#cut(c); }), close: () => this.#gone(c) };
  }

  /** Relay traffic of an account, reported by the TURN server. */
  usage(account: string, bytes: number): void {
    if (!this.#a.addUsage(account, bytes)) return;
    this.#o.log(`账号 ${this.#a.user(account)?.name} 本月中转流量已用完，之后只能直连`);
    this.#o.stopRelay(account);
  }

  #now(): number { return this.#o.now?.() ?? Date.now(); }
  #cut(c: Client): void { c.sock.close(); this.#gone(c); }
  #accept(c: Client): void { c.ready = true; this.#unknown--; }

  /** Before the service ends. */
  flush(): void { this.#failures.flush(); }

  mayRelay(account: string): boolean { const u = this.#a.user(account); return !!u && !this.#a.blocked(u) && !this.#a.overQuota(u); }

  #send(c: Client, m: ServerMsg): void { c.sock.send(JSON.stringify(m)); }
  #error(c: Client, code: ServerError, retryAfter?: number): void { this.#send(c, { t: 'error', code, retryAfter }); }
  #refuse(c: Client, code: ServerError, retryAfter?: number): void { this.#error(c, code, retryAfter); c.sock.close(); this.#gone(c); }

  async #message(c: Client, raw: string): Promise<void> {
    if (!this.#clients.has(c)) return;
    c.heard = this.#now();
    if (raw.length > MAX_WS_MESSAGE) { c.sock.close(); return; }
    if (!this.#traffic.take(ipBucket(c.ip))) { this.#error(c, 'rate-limited'); return; }
    let m: ClientMsg;
    try { m = JSON.parse(raw); } catch { c.sock.close(); return; }
    if (!m || typeof m !== 'object') { c.sock.close(); return; }
    if (m.t === 'hello') return this.#hello(c, m);
    if (m.t === 'call') return this.#call(c, m);
    if (!c.ready) { c.sock.close(); return; }
    switch (m.t) {
      case 'ping': return this.#send(c, { t: 'pong' });
      case 'register': return this.#register(c, m);
      case 'connect': return this.#connect(c, String(m.target));
      case 'relay': {
        const s = this.#own(c, m.sid);
        if (s && typeof m.d === 'string') this.#send(s.host === c ? s.viewer : s.host, { t: 'relay', sid: s.sid, d: m.d });
        return;
      }
      case 'grant': {
        // Only the host can vouch for a viewer, and only then does either side get relay credentials.
        const s = this.#own(c, m.sid);
        if (!s || s.host !== c || s.granted) return;
        const t = s.viewer.ticket;
        if (t) {
          // The first helper who gets in keeps the ticket, so it can still be used to reconnect, by nobody else.
          if (t.guest && t.guest !== s.viewer.guest) return this.#end(s);
          t.guest = s.viewer.guest; t.live++;
        }
        s.granted = true; this.#ice(s, s.host); this.#ice(s, s.viewer);
        return;
      }
      case 'ice': { const s = this.#own(c, m.sid); if (s?.granted) this.#ice(s, c); return; }
      case 'close': {
        const s = this.#own(c, m.sid);
        if (!s) return;
        if (m.final === true && s.host === c && s.viewer.ticket && s.granted) this.#tickets.delete(s.viewer.ticket.h);
        return this.#end(s, c);
      }
      default: this.#error(c, 'bad-request');
    }
  }

  #own(c: Client, sid: unknown): Session | undefined {
    return typeof sid === 'string' && c.sessions.has(sid) ? this.#sessions.get(sid) : undefined;
  }
  /** Relay traffic always counts for the owner of the controlled computer, also when a helper connects. */
  #ice(s: Session, c: Client): void {
    const u = this.#a.user(s.host.user!), quota = !u || this.#a.overQuota(u);
    this.#send(c, { t: 'ice', sid: s.sid, servers: this.#o.iceServers(c.host, s.sid, quota ? null : u!.id), quota: quota || undefined });
  }

  #hello(c: Client, m: { v: number; token?: string; ticket?: string; guest?: string }): void {
    if (c.ready) return this.#error(c, 'bad-request');
    if (m.v !== PROTOCOL) return this.#refuse(c, 'version');
    if (m.ticket !== undefined) {
      const t = this.#tickets.get(sha(String(m.ticket)));
      if (!t || t.until < Date.now() || typeof m.guest !== 'string' || m.guest.length < 16 || m.guest.length > 64 || (t.guest && t.guest !== m.guest)) {
        return this.#refuse(c, this.#badToken.take(ipBucket(c.ip)) ? 'ticket' : 'rate-limited', undefined);
      }
      c.ticket = t; c.guest = m.guest; this.#accept(c);
      return this.#send(c, { t: 'ready' });
    }
    const a = this.#a.auth(m.token);
    if (!a) return this.#refuse(c, this.#badToken.take(ipBucket(c.ip)) ? 'login' : 'rate-limited');
    if (this.#a.blocked(a.user)) return this.#refuse(c, 'disabled');
    c.user = a.user.id; c.device = a.device.id; this.#accept(c);
    this.#a.seenAt(a.device, ipBucket(c.ip));
    this.#send(c, { t: 'ready', me: this.#a.me(a.user, a.device.id) });
  }

  async #register(c: Client, m: { pub: string; sig: string }): Promise<void> {
    const d = c.device && this.#a.device(c.device);
    if (!d || d.kind !== 'desktop' || c.id || c.registering || typeof m.pub !== 'string' || m.pub.length > 120 || typeof m.sig !== 'string') return this.#error(c, 'bad-request');
    c.registering = true;
    const ok = await verifySig(m.pub, lv('suidesk-register', c.nonce), m.sig);
    c.registering = false;
    if (!ok || !this.#clients.has(c)) return this.#error(c, 'bad-request');
    if (!this.#o.devices.has(m.pub) && !this.#newDevice.take(ipBucket(c.ip))) return this.#error(c, 'rate-limited', 3600);
    const id = this.#o.devices.touch(m.pub);
    const prev = this.#hosts.get(id);
    if (prev && prev !== c) this.#refuse(prev, 'replaced');
    for (const old of this.#a.bind(d, id)) this.#kick((x) => x.device === old, 'login');
    c.id = id;
    this.#hosts.set(id, c);
    this.#send(c, { t: 'registered', id });
    this.#changed(c.user!);
  }

  #connect(c: Client, target: string): void {
    if (!this.#connectByIp.take(ipBucket(c.ip))) return this.#error(c, 'rate-limited', 30);
    const host = this.#hosts.get(target);
    // Unknown, offline and "belongs to someone else" look the same, so other accounts' computers cannot be discovered.
    const allowed = host && host !== c && (c.ticket ? c.ticket.code === target && this.#tickets.has(c.ticket.h) : host.user === c.user);
    if (!allowed) return this.#error(c, 'unavailable');
    if (!this.#connectByTarget.take(target)) return this.#error(c, 'rate-limited', 30);
    let pending = 0;
    for (const sid of host.sessions) if (!this.#sessions.get(sid)?.granted) pending++;
    if (pending >= 8 || host.sessions.size >= 24 || c.sessions.size >= 8) return this.#error(c, 'busy');
    const s: Session = { sid: randomBytes(16).toString('base64url'), host, viewer: c, granted: false, at: Date.now() };
    this.#sessions.set(s.sid, s);
    host.sessions.add(s.sid); c.sessions.add(s.sid);
    this.#send(host, { t: 'incoming', sid: s.sid, ip: c.ip, guest: !!c.ticket, device: c.device });
    this.#send(c, { t: 'connected', sid: s.sid });
  }

  #end(s: Session, by?: Client): void {
    if (!this.#sessions.delete(s.sid)) return;
    const t = s.viewer.ticket;
    if (t && s.granted && --t.live <= 0) t.until = Math.min(t.until, Date.now() + RESUME_MS);
    for (const c of [s.host, s.viewer]) {
      c.sessions.delete(s.sid);
      if (c !== by && this.#clients.has(c)) this.#send(c, { t: 'closed', sid: s.sid });
    }
  }

  #gone(c: Client): void {
    if (!this.#clients.delete(c)) return;
    if (!c.ready) this.#unknown--;
    if (c.id && this.#hosts.get(c.id) === c) { this.#hosts.delete(c.id); this.#changed(c.user!); }
    for (const sid of [...c.sessions]) { const s = this.#sessions.get(sid); if (s) this.#end(s, c); }
  }

  #kick(which: (c: Client) => boolean, code: ServerError): void {
    for (const c of [...this.#clients]) if (which(c)) this.#refuse(c, code);
  }

  /** Runs every 15 seconds. */
  sweep(): void {
    for (const c of [...this.#clients]) {
      const now = this.#now();
      if (c.ready ? c.id && now - c.heard > SILENT_MS : !c.busy && now - c.since > HELLO_MS) this.#cut(c);
    }
    const now = Date.now(), cutoff = now - 120_000;
    for (const s of [...this.#sessions.values()]) if (!s.granted && s.at < cutoff) this.#end(s);
    for (const [k, t] of this.#tickets) {
      if (t.live > 0) t.until = Math.max(t.until, now + RESUME_MS);
      else if (t.until < now) this.#tickets.delete(k);
    }
    for (const id of new Set([...this.#clients].map((c) => c.user))) {
      const u = id && this.#a.user(id);
      if (u && this.#a.blocked(u)) this.#shut(u);
    }
    for (const c of this.#hosts.values()) { const d = this.#a.device(c.device!); if (d) this.#a.touch(d); }
  }

  /** The account was disabled or has expired. */
  #shut(u: User): void { this.#kick((c) => c.user === u.id, 'disabled'); this.#o.stopRelay(u.id); }

  // ---------- account requests ----------

  /** Called after the fact. If the disk is full the change stands all the same, but the server's own log says so. */
  #record(c: Client, by: User, op: AuditEntry['op'], more: Partial<AuditEntry> = {}, device = this.#a.device(c.device ?? '')?.name): void {
    try { this.#o.audit?.add({ op, who: by.name, device, ip: c.ip, ...more }, by.admin); }
    catch (e) { this.#o.log(`操作记录没有写入 (${op}，${by.name}): ${(e as Error).message}`); }
  }

  async #call(c: Client, m: { n: number; op: Op; a: unknown }): Promise<void> {
    if (!Number.isSafeInteger(m.n) || typeof m.op !== 'string') { c.sock.close(); return; }
    const refuse = (code: ServerError, retryAfter?: number) => this.#send(c, { t: 'refused', n: m.n, code, retryAfter });
    if (c.busy >= 4) return refuse('rate-limited');
    c.busy++;
    try { this.#send(c, { t: 'result', n: m.n, d: await this.#run(c, m.op, (m.a && typeof m.a === 'object' ? m.a : {}) as any) }); }
    catch (e) {
      if (e instanceof OpError) refuse(e.code, e.retryAfter);
      else { this.#o.log(`请求 ${m.op} 失败: ${(e as Error).message}`); refuse('bad-request'); }
    } finally { c.busy--; }
  }

  /** The name is only kept when there is such an account: people also type their password into that field. */
  #failed(c: Client, a: { user?: unknown; device?: NewDevice }, reason: FailReason): void {
    const target = this.#a.named(a.user)?.name;
    this.#failures.add({ reason: reason === 'password' && !target ? 'unknown' : reason, target, ip: c.ip, device: safeLabel(a.device?.name) });
  }

  async #run(c: Client, op: Op, a: any): Promise<Ops[Op]['out']> {
    const A = this.#a;
    if (op === 'login' || op === 'claim') {
      if (!this.#loginByIp.take(ipBucket(c.ip))) { if (op === 'login') this.#failed(c, a, 'limited'); throw new OpError('rate-limited', 60); }
      const d = a.device as NewDevice;
      if (op === 'claim') {
        const r = await A.claim(a.invite, a.pass, d);
        this.#o.log(`账号 ${r.user.name} 通过链接设置了密码 (${c.ip})`);
        this.#record(c, r.user, 'claim', {}, A.auth(r.token)?.device.name);
        return { token: r.token, name: r.user.name, admin: r.user.admin };
      }
      const net = ipBucket(c.ip), name = normalizeName(a.user).slice(0, 60);
      if (!this.#loginFrom.take(`${name}|${net}`) || (!A.knows(a.user, net) && !this.#loginByStrangers.take(name))) { this.#failed(c, a, 'limited'); throw new OpError('rate-limited', 60); }
      const r = await A.login(a.user, a.pass, d, a.code).catch((e) => {
        // `code` alone is no failure: everybody with two-step verification is asked for it after the password.
        const why = e instanceof OpError && ({ 'bad-login': 'password', 'bad-code': 'code', disabled: 'disabled' } as Partial<Record<ServerError, FailReason>>)[e.code];
        if (why) this.#failed(c, a, why);
        throw e;
      });
      this.#o.log(`账号 ${r.user.name} 登录 (${c.ip})`);
      A.seenAt(A.auth(r.token)!.device, net);
      if (r.user.admin) this.#record(c, r.user, 'login', {}, A.auth(r.token)?.device.name);
      this.#changed(r.user.id);
      return { token: r.token, name: r.user.name };
    }

    const user = c.user ? A.user(c.user) : undefined, device = c.device ? A.device(c.device) : undefined;
    if (!c.ready || !user || !device || A.blocked(user)) throw new OpError('forbidden');
    switch (op) {
      case 'logout': this.#drop(device.id, c); return {};
      case 'password': {
        if (!this.#proof.take(device.id)) throw new OpError('rate-limited', 60);
        await A.setPassword(user, a.old, a.pass);
        if (user.admin) this.#record(c, user, 'password');
        if (a.others === true) for (const d of A.devices(user.id)) if (d.id !== device.id) this.#drop(d.id);
        return {};
      }
      case 'totp': case 'totpOff': case 'totpOn': {
        if (!this.#proof.take(device.id)) throw new OpError('rate-limited', 60);
        if (op === 'totpOn') { A.totpConfirm(user, a.code); this.#o.log(`账号 ${user.name} 开启了两步验证`); if (user.admin) this.#record(c, user, 'totp-on'); return {}; }
        if (op === 'totpOff') { await A.totpEnd(user, a.pass, a.code); this.#o.log(`账号 ${user.name} 关闭了两步验证`); if (user.admin) this.#record(c, user, 'totp-off'); return {}; }
        const secret = await A.totpBegin(user, a.pass);
        return { secret, uri: `otpauth://totp/${encodeURIComponent(`SuiDesk:${user.name}`)}?secret=${secret}&issuer=SuiDesk` };
      }
      case 'devices': c.watching = true; return this.#list(user.id, device.id);
      case 'removeDevice': {
        const d = A.device(String(a.id));
        if (!d || d.user !== user.id) throw new OpError('invalid');
        this.#record(c, user, 'device', { item: d.name });
        this.#drop(d.id);
        return {};
      }
      case 'macs': if (device.kind !== 'desktop') throw new OpError('forbidden'); A.setMacs(device, a.macs); return {};
      case 'wake': {
        const d = A.device(String(a.id));
        if (!d || d.user !== user.id || !d.macs?.length) throw new OpError('invalid');
        if (!this.#wakes.take(user.id)) throw new OpError('rate-limited', 60);
        const helpers = [...this.#hosts.values()].filter((h) => h.user === user.id && h.device !== d.id);
        for (const h of helpers) this.#send(h, { t: 'wake', macs: d.macs });
        return { asked: helpers.length };
      }
      case 'rename': A.rename(device, a.name); this.#changed(user.id); return {};
      case 'assist': {
        if (!device.code || this.#hosts.get(device.code)?.device !== device.id) throw new OpError('unavailable');
        // Showing a new code withdraws the previous one, unless a helper is already using it.
        for (const [k, t] of this.#tickets) if (t.code === device.code && !t.guest) this.#tickets.delete(k);
        const ticket = randomBytes(18).toString('base64url'), t: Ticket = { h: sha(ticket), code: device.code, until: Date.now() + TICKET_MS, live: 0 };
        this.#tickets.set(t.h, t);
        return { ticket, until: t.until };
      }
    }

    if (!user.admin) throw new OpError('forbidden');
    const target = (): User => { const u = A.user(String(a.id)); if (!u) throw new OpError('invalid'); return u; };
    switch (op) {
      case 'users': return { users: A.users().map((u) => this.#info(u)), online: this.#hosts.size, sessions: [...this.#sessions.values()].filter((s) => s.granted).length, backup: this.#o.backups?.last() ?? 0, failed: this.#failures.recent };
      case 'audit': return this.#o.audit?.list(a.before, a.find, a.failed) ?? { list: [], more: false };
      case 'backup': {
        if (!this.#o.backups) throw new OpError('unavailable');
        if (!this.#proof.take(device.id)) throw new OpError('rate-limited', 60);
        await A.prove(user, a.pass, a.code);
        this.#o.log(`管理员下载了数据备份 (${c.ip})`);
        this.#record(c, user, 'backup');
        return { name: `suidesk-${new Date().toISOString().slice(0, 10)}.json`, text: this.#o.backups.text() };
      }
      case 'addUser': {
        const u = A.add(a.name, a as Limits);
        this.#o.log(`管理员新建账号 ${u.name}`);
        this.#record(c, user, 'add', { target: u.name, changes: changes(null, limitsOf(u)) });
        return { id: u.id, invite: A.invite(u) };
      }
      case 'editUser': {
        const u = target(), was = limitsOf(u);
        A.edit(u, a as Limits);
        const diff = changes(was, limitsOf(u))!;
        if (Object.keys(diff).length) this.#record(c, user, 'edit', { target: u.name, changes: diff });
        if (A.blocked(u)) this.#shut(u); else if (A.overQuota(u)) this.#o.stopRelay(u.id);
        this.#o.log(`管理员修改账号 ${u.name}${u.disabled ? '（已停用）' : ''}`);
        return {};
      }
      case 'invite': { const u = target(), invite = A.invite(u); this.#record(c, user, 'invite', { target: u.name }); return { invite }; }
      case 'signOutUser': {
        const u = target(), l = A.devices(u.id).filter((d) => d.id !== device.id);
        for (const d of l) this.#drop(d.id);
        this.#record(c, user, 'signout', { target: u.name, item: String(l.length) });
        return {};
      }
      case 'removeUser': {
        const u = target();
        A.remove(u);
        this.#kick((x) => x.user === u.id, 'login');
        this.#o.stopRelay(u.id);
        this.#o.log(`管理员删除账号 ${u.name}`);
        this.#record(c, user, 'remove', { target: u.name });
        return {};
      }
    }
    throw new OpError('bad-request');
  }

  /** `keep` is the connection that asked for it: it still has to receive the answer. */
  #drop(id: string, keep?: Client): void {
    const d = this.#a.device(id);
    if (!d) return;
    this.#a.removeDevice(id);
    this.#kick((c) => c.device === id && c !== keep, 'login');
    if (keep) keep.user = keep.device = undefined;
    this.#changed(d.user);
  }

  #list(user: string, self: string): DeviceInfo[] {
    const on = (d: Device) => this.#hosts.get(d.code)?.device === d.id, all = this.#a.devices(user), any = all.some(on);
    return all.map((d) => ({ id: d.id, name: d.name, os: d.os, kind: d.kind, code: d.code, online: on(d), seen: d.seen, self: d.id === self, wake: any && !on(d) && !!d.macs?.length }));
  }
  #changed(user: string): void {
    if (this.#notify.has(user)) return;
    this.#notify.set(user, setTimeout(() => {
      this.#notify.delete(user);
      for (const c of this.#clients) if (c.watching && c.user === user) this.#send(c, { t: 'devices', list: this.#list(user, c.device!) });
    }, 150).unref());
  }

  #info(u: User): UserInfo {
    const own = this.#a.devices(u.id), pcs = own.filter((d) => d.kind === 'desktop');
    return {
      id: u.id, name: u.name, label: u.label, admin: u.admin, disabled: u.disabled, expires: u.expires, maxDevices: u.maxDevices, quota: u.quota,
      used: this.#a.used(u), created: u.created, seen: Math.max(0, ...own.map((d) => d.seen)), active: !!u.pw, totp: !!u.totp?.on,
      computers: pcs.length, online: pcs.filter((d) => this.#hosts.get(d.code)?.device === d.id).length,
    };
  }
}
