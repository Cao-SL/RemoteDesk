import dgram from 'node:dgram';
import net from 'node:net';
import tls from 'node:tls';
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { ipBucket, isPublicV4, plainIp, RateLimiter } from './limits.ts';
import { Attr, checkIntegrity, Class, decode, encode, errorCode, get, isStun, longTermKey, Method, u32, unxorAddress, xorAddress } from './stun.ts';
import type { Address, StunMessage } from './stun.ts';

const REALM = 'suidesk';
const PERMISSION_MS = 5 * 60_000, CHANNEL_MS = 10 * 60_000, NONCE_MS = 60 * 60_000;
const MAX_LIFETIME = 3600, DEFAULT_LIFETIME = 600;
const MAX_TCP = 4000, MAX_TCP_PER_IP = 200;

export interface TurnOptions {
  port: number; tlsPort?: number; tls?: () => tls.SecureContextOptions;
  secret: string; externalIp: string; minPort: number; maxPort: number;
  allowPrivatePeers: boolean; maxAllocations: number; maxPerUser: number;
  /** Per allocation and direction, in Mbit/s. */
  maxMbps: number;
  /** Called about every ten seconds with what each account relayed since the last call. */
  onUsage?(account: string, bytes: number): void;
  /** Asked for every new allocation: credentials outlive a decision to stop an account. */
  mayRelay?(account: string): boolean;
  log(msg: string): void;
}

/** Same scheme as coturn's `use-auth-secret`, so an external coturn can be swapped in. */
export function turnCredentials(secret: string, label: string, ttlSec: number): { username: string; credential: string } {
  const username = `${Math.floor(Date.now() / 1000) + ttlSec}:${label}`;
  return { username, credential: createHmac('sha1', secret).update(username).digest('base64') };
}

interface Transport { key: string; ip: string; port: number; send(b: Buffer): void; stream: boolean }

interface Allocation {
  client: Transport; user: string; account: string; key: Buffer; relayPort: number; sock: dgram.Socket;
  expires: number; tid: Buffer;
  permissions: Map<string, number>;
  channels: Map<number, { peer: Address; expires: number }>;
  byPeer: Map<string, number>;
  up: Bucket; down: Bucket;
}

class Bucket {
  #rate: number; #n: number; #at = Date.now();
  constructor(mbps: number) { this.#rate = (mbps * 1e6) / 8 / 1000; this.#n = this.#rate * 500; }
  take(bytes: number): boolean {
    const now = Date.now();
    this.#n = Math.min(this.#rate * 500, this.#n + (now - this.#at) * this.#rate); this.#at = now;
    if (this.#n < bytes) return false;
    this.#n -= bytes;
    return true;
  }
}

export class TurnServer {
  #o: TurnOptions;
  #allocs = new Map<string, Allocation>();
  #byPort = new Map<number, Allocation>();
  #perUser = new Map<string, number>();
  #perAccount = new Map<string, number>();
  #used = new Map<string, number>();
  #nonceKey = randomBytes(32);
  #limit = new RateLimiter(300, 10);
  #udp: dgram.Socket[] = [];
  #tcp: net.Server[] = [];
  #open = new Map<string, number>(); #openAll = 0;

  constructor(o: TurnOptions) { this.#o = o; }

  async start(): Promise<void> {
    await this.#listenUdp('udp4');
    await this.#listenUdp('udp6').catch((e) => this.#o.log(`TURN: IPv6 不可用 (${e.code ?? e.message})`));
    const plain = net.createServer((s) => this.#stream(s, 'tcp'));
    this.#tcp.push(plain);
    await listen(plain, this.#o.port);
    if (this.#o.tlsPort && this.#o.tls) {
      const secure = tls.createServer({ ...this.#o.tls(), minVersion: 'TLSv1.2' }, (s) => this.#stream(s, 'tls'));
      this.#tcp.push(secure);
      await listen(secure, this.#o.tlsPort);
    }
    setInterval(() => this.#sweep(), 10_000).unref();
  }

  setTlsContext(ctx: tls.SecureContextOptions): void {
    for (const s of this.#tcp) if (s instanceof tls.Server) s.setSecureContext(ctx);
  }

  /** Ends everything an account is relaying. New credentials are the caller's business. */
  stopAccount(account: string): void { for (const a of [...this.#allocs.values()]) if (a.account === account) this.#free(a); }

  #count(a: Allocation, bytes: number): void { if (a.account) this.#used.set(a.account, (this.#used.get(a.account) ?? 0) + bytes); }

  get stats() { return { allocations: this.#allocs.size }; }

  #listenUdp(type: 'udp4' | 'udp6'): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = dgram.createSocket({ type, ipv6Only: type === 'udp6', recvBufferSize: 4 << 20, sendBufferSize: 4 << 20 });
      s.once('error', reject);
      s.bind(this.#o.port, () => {
        s.off('error', reject);
        s.on('error', (e) => this.#o.log(`TURN UDP: ${e.message}`));
        this.#udp.push(s);
        resolve();
      });
      s.on('message', (b, r) => this.handle(b, {
        key: `${type}|${r.address}|${r.port}`, ip: plainIp(r.address), port: r.port, stream: false,
        send: (out) => s.send(out, r.port, r.address, () => {}),
      }));
    });
  }

  #stream(s: net.Socket, kind: string): void {
    const ip = plainIp(s.remoteAddress ?? ''), port = s.remotePort ?? 0;
    const from = ipBucket(ip || '0.0.0.0'), n = this.#open.get(from) ?? 0;
    if (!ip || n >= MAX_TCP_PER_IP || this.#openAll >= MAX_TCP) { s.on('error', () => {}); s.destroy(); return; }
    this.#open.set(from, n + 1); this.#openAll++;
    s.on('close', () => { const k = this.#open.get(from)! - 1; k > 0 ? this.#open.set(from, k) : this.#open.delete(from); this.#openAll--; });
    const t: Transport = {
      key: `${kind}|${ip}|${port}`, ip, port, stream: true,
      // Realtime media: dropping beats queueing when the client cannot keep up.
      send: (b) => { if (s.writable && s.writableLength < 1 << 20) s.write(b); },
    };
    s.setNoDelay(true);
    const idle = setTimeout(() => { if (!this.#allocs.has(t.key)) s.destroy(); }, 20_000);
    let buf: Buffer = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (buf.length >= 4) {
        const kindBits = buf[0] & 0xc0, len = buf.readUInt16BE(2);
        let size: number;
        if (kindBits === 0) size = 20 + len;
        else if (kindBits === 0x40) size = 4 + len + ((4 - (len % 4)) % 4);
        else { s.destroy(); return; }
        if (buf.length < size) break;
        this.handle(buf.subarray(0, size), t);
        buf = buf.subarray(size);
      }
    });
    s.on('error', () => {});
    s.on('close', () => { clearTimeout(idle); const a = this.#allocs.get(t.key); if (a) this.#free(a); });
  }

  /** Entry point for every packet or frame received from a client. */
  handle(b: Buffer, t: Transport): void {
    // Nothing a stranger sends may end the service.
    try { this.#handle(b, t); } catch (e) { this.#o.log(`TURN: 数据包处理失败: ${(e as Error).stack ?? e}`); }
  }
  #handle(b: Buffer, t: Transport): void {
    if (b.length >= 4 && (b[0] & 0xc0) === 0x40) { this.#channelData(b, t); return; }
    if (!isStun(b)) return;
    const m = decode(b);
    if (!m) return;
    if (m.cls === Class.Indication) { if (m.method === Method.Send) this.#sendIndication(m, t); return; }
    if (m.cls !== Class.Request) return;
    if (!this.#limit.take(ipBucket(t.ip))) return;
    if (m.method === Method.Binding) {
      t.send(encode(Method.Binding, Class.Success, m.tid, [[Attr.XorMappedAddress, xorAddress(t, m.tid)]]));
      return;
    }
    const auth = this.#authenticate(m, t);
    if (!auth) return;
    switch (m.method) {
      case Method.Allocate: void this.#allocate(m, t, auth); break;
      case Method.Refresh: this.#refresh(m, t, auth); break;
      case Method.CreatePermission: this.#permission(m, t, auth); break;
      case Method.ChannelBind: this.#channelBind(m, t, auth); break;
      default: this.#error(m, t, 400, 'Bad Request', auth.key);
    }
  }

  #error(m: StunMessage, t: Transport, code: number, reason: string, key?: Buffer, extra: [number, Buffer][] = []): void {
    t.send(encode(m.method, Class.Error, m.tid, [[Attr.ErrorCode, errorCode(code, reason)], ...extra], key));
  }

  #nonce(ip: string, at = Date.now()): string {
    const ts = at.toString(36);
    return `${ts}-${createHmac('sha256', this.#nonceKey).update(`${ts}|${ip}`).digest('hex').slice(0, 24)}`;
  }
  #nonceOk(n: string, ip: string): boolean {
    const at = parseInt(n.split('-')[0], 36);
    if (!Number.isFinite(at) || Date.now() - at > NONCE_MS || at > Date.now()) return false;
    const want = Buffer.from(this.#nonce(ip, at)), got = Buffer.from(n);
    return want.length === got.length && timingSafeEqual(want, got);
  }

  #authenticate(m: StunMessage, t: Transport): { user: string; key: Buffer } | null {
    const challenge = (code: number, reason: string) => {
      this.#error(m, t, code, reason, undefined, [[Attr.Realm, Buffer.from(REALM)], [Attr.Nonce, Buffer.from(this.#nonce(t.ip))]]);
      return null;
    };
    if (m.miOffset < 0) return challenge(401, 'Unauthorized');
    const user = get(m, Attr.Username)?.toString(), nonce = get(m, Attr.Nonce)?.toString(), realm = get(m, Attr.Realm)?.toString();
    if (!user || !nonce || !realm || user.length > 256) { this.#error(m, t, 400, 'Bad Request'); return null; }
    if (!this.#nonceOk(nonce, t.ip)) return challenge(438, 'Stale Nonce');
    const pass = createHmac('sha1', this.#o.secret).update(user).digest('base64');
    const key = longTermKey(user, REALM, pass);
    if (realm !== REALM || !checkIntegrity(m, key)) return challenge(401, 'Unauthorized');
    const a = this.#allocs.get(t.key);
    if (a && a.user !== user) { this.#error(m, t, 441, 'Wrong Credentials', key); return null; }
    // Expiry only gates new allocations: running sessions may keep refreshing theirs.
    if (!a && !(Number(user.split(':')[0]) * 1000 > Date.now())) return challenge(401, 'Unauthorized');
    return { user, key };
  }

  #allocateOk(m: StunMessage, a: Allocation): Buffer {
    return encode(Method.Allocate, Class.Success, m.tid, [
      [Attr.XorRelayedAddress, xorAddress({ ip: this.#o.externalIp, port: a.relayPort }, m.tid)],
      [Attr.XorMappedAddress, xorAddress(a.client, m.tid)],
      [Attr.Lifetime, u32(Math.max(0, Math.round((a.expires - Date.now()) / 1000)))],
      [Attr.Software, Buffer.from('suidesk')],
    ], a.key);
  }

  async #allocate(m: StunMessage, t: Transport, { user, key }: { user: string; key: Buffer }): Promise<void> {
    const old = this.#allocs.get(t.key);
    if (old) {
      if (old.tid.equals(m.tid)) { if (old.relayPort) t.send(this.#allocateOk(m, old)); } // retransmission; silent while still binding
      else this.#error(m, t, 437, 'Allocation Mismatch', key);
      return;
    }
    const proto = get(m, Attr.RequestedTransport);
    if (!proto?.length) return this.#error(m, t, 400, 'Bad Request', key);
    if (proto[0] !== 17) return this.#error(m, t, 442, 'Unsupported Transport Protocol', key);
    const fam = get(m, Attr.RequestedAddressFamily);
    if (fam && fam[0] !== 1) return this.#error(m, t, 440, 'Address Family not Supported', key);
    const used = this.#perUser.get(user) ?? 0;
    const account = accountOf(user), held = this.#perAccount.get(account) ?? 0;
    if (this.#o.mayRelay && !this.#o.mayRelay(account)) return this.#error(m, t, 403, 'Forbidden', key);
    if (used >= this.#o.maxPerUser || (account && held >= this.#o.maxPerUser * 4)) return this.#error(m, t, 486, 'Allocation Quota Reached', key);
    if (this.#allocs.size >= this.#o.maxAllocations) return this.#error(m, t, 508, 'Insufficient Capacity', key);

    const tid = Buffer.from(m.tid);
    const sock = dgram.createSocket({ type: 'udp4', recvBufferSize: 1 << 20, sendBufferSize: 1 << 20 });
    const a: Allocation = {
      client: t, user, account, key, relayPort: 0, sock, tid, expires: Date.now() + lifetime(m) * 1000,
      permissions: new Map(), channels: new Map(), byPeer: new Map(),
      up: new Bucket(this.#o.maxMbps), down: new Bucket(this.#o.maxMbps),
    };
    // Reserve synchronously, so retransmits arriving during bind() do not allocate twice.
    this.#allocs.set(t.key, a);
    this.#perUser.set(user, used + 1);
    this.#perAccount.set(account, held + 1);
    const port = await this.#bindRelay(sock);
    if (!port) { this.#free(a); return this.#error(m, t, 508, 'Insufficient Capacity', key); }
    if (this.#allocs.get(t.key) !== a) { try { sock.close(); } catch {} return; }
    a.relayPort = port;
    this.#byPort.set(port, a);
    sock.on('message', (d, r) => this.#toClient(a, { ip: r.address, port: r.port }, d));
    sock.on('error', () => this.#free(a));
    t.send(this.#allocateOk({ ...m, tid }, a));
  }

  async #bindRelay(sock: dgram.Socket): Promise<number> {
    for (let i = 0; i < 40; i++) {
      const port = randomInt(this.#o.minPort, this.#o.maxPort + 1);
      if (this.#byPort.has(port)) continue;
      const ok = await new Promise<boolean>((res) => {
        const err = () => res(false);
        sock.once('error', err);
        try { sock.bind(port, () => { sock.off('error', err); res(true); }); } catch { res(false); }
      });
      if (ok) return port;
    }
    return 0;
  }

  #refresh(m: StunMessage, t: Transport, { key }: { key: Buffer }): void {
    const a = this.#allocs.get(t.key);
    if (!a) return this.#error(m, t, 437, 'Allocation Mismatch', key);
    const life = lifetime(m);
    a.expires = Date.now() + life * 1000;
    t.send(encode(Method.Refresh, Class.Success, m.tid, [[Attr.Lifetime, u32(life)]], key));
    if (life === 0) this.#free(a);
  }

  /** Our own relay addresses are always fine: they are delivered internally, never sent to the network. */
  #peerAllowed(p: Address | null): p is Address {
    if (!p || p.ip.includes(':')) return false;
    return p.ip === this.#o.externalIp || this.#o.allowPrivatePeers || isPublicV4(p.ip);
  }

  #permission(m: StunMessage, t: Transport, { key }: { key: Buffer }): void {
    const a = this.#allocs.get(t.key);
    if (!a) return this.#error(m, t, 437, 'Allocation Mismatch', key);
    const peers = m.attrs.filter((x) => x.type === Attr.XorPeerAddress).map((x) => unxorAddress(x.value, m.tid));
    if (!peers.length) return this.#error(m, t, 400, 'Bad Request', key);
    if (!peers.every((p) => this.#peerAllowed(p))) return this.#error(m, t, 403, 'Forbidden', key);
    if (a.permissions.size + peers.length > 128) return this.#error(m, t, 508, 'Insufficient Capacity', key);
    for (const p of peers) a.permissions.set(p!.ip, Date.now() + PERMISSION_MS);
    t.send(encode(m.method, Class.Success, m.tid, [], key));
  }

  #channelBind(m: StunMessage, t: Transport, { key }: { key: Buffer }): void {
    const a = this.#allocs.get(t.key);
    if (!a) return this.#error(m, t, 437, 'Allocation Mismatch', key);
    const cn = get(m, Attr.ChannelNumber), pa = get(m, Attr.XorPeerAddress);
    const ch = cn && cn.length >= 2 ? cn.readUInt16BE(0) : 0, peer = pa ? unxorAddress(pa, m.tid) : null;
    if (ch < 0x4000 || ch > 0x4fff || !peer) return this.#error(m, t, 400, 'Bad Request', key);
    if (!this.#peerAllowed(peer)) return this.#error(m, t, 403, 'Forbidden', key);
    const pk = `${peer.ip}:${peer.port}`, bound = a.channels.get(ch), other = a.byPeer.get(pk);
    if ((bound && `${bound.peer.ip}:${bound.peer.port}` !== pk) || (other !== undefined && other !== ch)) return this.#error(m, t, 400, 'Bad Request', key);
    a.channels.set(ch, { peer, expires: Date.now() + CHANNEL_MS });
    a.byPeer.set(pk, ch);
    a.permissions.set(peer.ip, Date.now() + PERMISSION_MS);
    t.send(encode(m.method, Class.Success, m.tid, [], key));
  }

  #sendIndication(m: StunMessage, t: Transport): void {
    const a = this.#allocs.get(t.key), pa = get(m, Attr.XorPeerAddress), data = get(m, Attr.Data);
    const peer = pa ? unxorAddress(pa, m.tid) : null;
    if (a && peer && data) this.#toPeer(a, peer, data);
  }

  #channelData(b: Buffer, t: Transport): void {
    const a = this.#allocs.get(t.key), c = a?.channels.get(b.readUInt16BE(0)), len = b.readUInt16BE(2);
    if (!a || !c || c.expires < Date.now() || b.length < 4 + len) return;
    this.#toPeer(a, c.peer, b.subarray(4, 4 + len));
  }

  #permitted(a: Allocation, ip: string): boolean { return (a.permissions.get(ip) ?? 0) > Date.now(); }

  #toPeer(a: Allocation, peer: Address, data: Buffer): void {
    if (!a.relayPort || !this.#permitted(a, peer.ip) || !a.up.take(data.length)) return;
    if (peer.ip === this.#o.externalIp) {
      // Both sides use this relay. Hand over in-process: many clouds do not hairpin their own public IP.
      const b = this.#byPort.get(peer.port);
      if (b) this.#toClient(b, { ip: this.#o.externalIp, port: a.relayPort }, data);
      return;
    }
    this.#count(a, data.length);
    a.sock.send(data, peer.port, peer.ip, () => {});
  }

  #toClient(a: Allocation, from: Address, data: Buffer): void {
    if (!this.#permitted(a, from.ip) || !a.down.take(data.length)) return;
    this.#count(a, data.length);
    const ch = a.byPeer.get(`${from.ip}:${from.port}`);
    if (ch !== undefined && a.channels.get(ch)!.expires > Date.now()) {
      const pad = a.client.stream ? (4 - (data.length % 4)) % 4 : 0;
      const out = Buffer.alloc(4 + data.length + pad);
      out.writeUInt16BE(ch, 0); out.writeUInt16BE(data.length, 2); data.copy(out, 4);
      a.client.send(out);
      return;
    }
    const tid = randomBytes(12);
    a.client.send(encode(Method.Data, Class.Indication, tid, [[Attr.XorPeerAddress, xorAddress(from, tid)], [Attr.Data, data]]));
  }

  #free(a: Allocation): void {
    if (this.#allocs.get(a.client.key) !== a) return;
    this.#allocs.delete(a.client.key);
    if (a.relayPort) this.#byPort.delete(a.relayPort);
    const n = (this.#perUser.get(a.user) ?? 1) - 1;
    n > 0 ? this.#perUser.set(a.user, n) : this.#perUser.delete(a.user);
    const k = (this.#perAccount.get(a.account) ?? 1) - 1;
    k > 0 ? this.#perAccount.set(a.account, k) : this.#perAccount.delete(a.account);
    try { a.sock.close(); } catch {}
  }

  #sweep(): void {
    const now = Date.now(), used = [...this.#used];
    this.#used.clear();
    for (const [account, bytes] of used) this.#o.onUsage?.(account, bytes);
    for (const a of [...this.#allocs.values()]) {
      if (a.expires < now) { this.#free(a); continue; }
      for (const [ip, exp] of a.permissions) if (exp < now) a.permissions.delete(ip);
      for (const [ch, c] of a.channels) if (c.expires < now) { a.channels.delete(ch); a.byPeer.delete(`${c.peer.ip}:${c.peer.port}`); }
    }
  }
}

/** Usernames are `<expiry>:<account>.<session>`; anything else belongs to no account. */
function accountOf(user: string): string { return /^\d+:([0-9a-f]+)\./.exec(user)?.[1] ?? ''; }

function lifetime(m: StunMessage): number {
  const v = get(m, Attr.Lifetime);
  if (v?.length !== 4) return DEFAULT_LIFETIME;
  const n = v.readUInt32BE(0);
  return n === 0 ? 0 : Math.min(MAX_LIFETIME, Math.max(DEFAULT_LIFETIME, n));
}

function listen(s: net.Server, port: number): Promise<void> {
  return new Promise((res, rej) => { s.once('error', rej); s.listen(port, () => { s.off('error', rej); s.on('error', () => {}); res(); }); });
}
