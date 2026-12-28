import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { MAX_WS_MESSAGE, PROTOCOL } from '../shared/protocol.ts';
import type { ClientMsg, IceServer, ServerError, ServerMsg } from '../shared/protocol.ts';
import { lv } from '../shared/bytes.ts';
import { verifySig } from '../shared/identity.ts';
import type { DeviceStore } from './devices.ts';
import { ipBucket, RateLimiter } from './limits.ts';

export interface Socket { send(s: string): void; close(): void }

interface Client {
  sock: Socket; ip: string; host: string; nonce: string; ready: boolean;
  id?: string; sessions: Set<string>; registering: boolean;
}
interface Session { sid: string; host: Client; viewer: Client; granted: boolean; at: number }

export interface HubOptions {
  devices: DeviceStore; accessKey?: string;
  /** `host` is the hostname this client used to reach us, so ICE URLs work for it without extra config. */
  iceServers(host: string, sid: string): IceServer[];
  log(msg: string): void;
}

/**
 * Pairs viewers with hosts and forwards opaque end-to-end encrypted messages between them.
 * It never sees passwords, SDP or candidates; the worst a compromised hub can do is refuse service.
 */
export class Hub {
  #o: HubOptions;
  #clients = new Set<Client>();
  #hosts = new Map<string, Client>();
  #sessions = new Map<string, Session>();
  #keyLimit = new RateLimiter(10, 300);
  #connectByIp = new RateLimiter(20, 60);
  #connectByTarget = new RateLimiter(30, 60);
  #newDevice = new RateLimiter(10, 3600);
  #traffic = new RateLimiter(600, 20);

  constructor(o: HubOptions) {
    this.#o = o;
    setInterval(() => this.#sweep(), 15_000).unref();
  }

  get stats() { return { clients: this.#clients.size, hosts: this.#hosts.size, sessions: this.#sessions.size }; }

  connect(sock: Socket, ip: string, host: string): { message(raw: string): void; close(): void } {
    const c: Client = { sock, ip, host, nonce: randomBytes(24).toString('base64url'), ready: false, sessions: new Set(), registering: false };
    this.#clients.add(c);
    this.#send(c, { t: 'challenge', nonce: c.nonce, keyRequired: !!this.#o.accessKey });
    return { message: (raw) => void this.#message(c, raw), close: () => this.#gone(c) };
  }

  #send(c: Client, m: ServerMsg): void { c.sock.send(JSON.stringify(m)); }
  #error(c: Client, code: ServerError, retryAfter?: number): void { this.#send(c, { t: 'error', code, retryAfter }); }

  async #message(c: Client, raw: string): Promise<void> {
    if (raw.length > MAX_WS_MESSAGE) { c.sock.close(); return; }
    if (!this.#traffic.take(ipBucket(c.ip))) { this.#error(c, 'rate-limited'); return; }
    let m: ClientMsg;
    try { m = JSON.parse(raw); } catch { c.sock.close(); return; }
    if (!m || typeof m !== 'object') { c.sock.close(); return; }
    if (m.t === 'hello') return this.#hello(c, m);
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
        if (s && s.host === c && !s.granted) { s.granted = true; this.#ice(s, s.host); this.#ice(s, s.viewer); }
        return;
      }
      case 'ice': { const s = this.#own(c, m.sid); if (s?.granted) this.#ice(s, c); return; }
      case 'close': { const s = this.#own(c, m.sid); if (s) this.#end(s, c); return; }
      default: this.#error(c, 'bad-request');
    }
  }

  #own(c: Client, sid: unknown): Session | undefined {
    return typeof sid === 'string' && c.sessions.has(sid) ? this.#sessions.get(sid) : undefined;
  }
  #ice(s: Session, c: Client): void { this.#send(c, { t: 'ice', sid: s.sid, servers: this.#o.iceServers(c.host, s.sid) }); }

  #hello(c: Client, m: { v: number; key?: string }): void {
    if (m.v !== PROTOCOL) { this.#error(c, 'version'); c.sock.close(); return; }
    if (this.#o.accessKey) {
      const h = (s: string) => createHash('sha256').update(s).digest();
      const ok = typeof m.key === 'string' && timingSafeEqual(h(m.key), h(this.#o.accessKey));
      if (!ok) {
        // A missing key is just a client that has not asked its user yet; only wrong guesses cost.
        const limited = m.key ? !this.#keyLimit.take(ipBucket(c.ip)) : false;
        this.#error(c, limited ? 'rate-limited' : 'access-key', limited ? 60 : undefined);
        c.sock.close();
        return;
      }
    }
    c.ready = true;
    this.#send(c, { t: 'ready' });
  }

  async #register(c: Client, m: { pub: string; sig: string }): Promise<void> {
    if (c.id || c.registering || typeof m.pub !== 'string' || m.pub.length > 120 || typeof m.sig !== 'string') return this.#error(c, 'bad-request');
    c.registering = true;
    const ok = await verifySig(m.pub, lv('suidesk-register', c.nonce), m.sig);
    c.registering = false;
    if (!ok || !this.#clients.has(c)) return this.#error(c, 'bad-request');
    if (!this.#o.devices.has(m.pub) && !this.#newDevice.take(ipBucket(c.ip))) return this.#error(c, 'rate-limited', 3600);
    const id = this.#o.devices.touch(m.pub);
    const prev = this.#hosts.get(id);
    if (prev && prev !== c) { this.#error(prev, 'replaced'); prev.sock.close(); this.#gone(prev); }
    c.id = id;
    this.#hosts.set(id, c);
    this.#send(c, { t: 'registered', id });
  }

  #connect(c: Client, target: string): void {
    if (!this.#connectByIp.take(ipBucket(c.ip))) return this.#error(c, 'rate-limited', 30);
    const host = this.#hosts.get(target);
    // Unknown and offline look the same, so IDs cannot be enumerated for more than "online right now".
    if (!host || host === c) return this.#error(c, 'unavailable');
    if (!this.#connectByTarget.take(target)) return this.#error(c, 'rate-limited', 30);
    let pending = 0;
    for (const sid of host.sessions) if (!this.#sessions.get(sid)?.granted) pending++;
    if (pending >= 8 || host.sessions.size >= 24 || c.sessions.size >= 8) return this.#error(c, 'busy');
    const s: Session = { sid: randomBytes(16).toString('base64url'), host, viewer: c, granted: false, at: Date.now() };
    this.#sessions.set(s.sid, s);
    host.sessions.add(s.sid); c.sessions.add(s.sid);
    this.#send(host, { t: 'incoming', sid: s.sid, ip: c.ip });
    this.#send(c, { t: 'connected', sid: s.sid });
  }

  #end(s: Session, by?: Client): void {
    if (!this.#sessions.delete(s.sid)) return;
    for (const c of [s.host, s.viewer]) {
      c.sessions.delete(s.sid);
      if (c !== by && this.#clients.has(c)) this.#send(c, { t: 'closed', sid: s.sid });
    }
  }

  #gone(c: Client): void {
    if (!this.#clients.delete(c)) return;
    if (c.id && this.#hosts.get(c.id) === c) this.#hosts.delete(c.id);
    for (const sid of [...c.sessions]) { const s = this.#sessions.get(sid); if (s) this.#end(s, c); }
  }

  #sweep(): void {
    const cutoff = Date.now() - 120_000;
    for (const s of [...this.#sessions.values()]) if (!s.granted && s.at < cutoff) this.#end(s);
  }
}
