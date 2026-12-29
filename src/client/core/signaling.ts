import { PROTOCOL } from '../../shared/protocol.ts';
import type { ClientMsg, IceServer, ServerError, ServerMsg } from '../../shared/protocol.ts';
import type { Auth, DeviceInfo, Me, Op, Ops } from '../../shared/account.ts';
import { lv } from '../../shared/bytes.ts';
import type { Identity } from '../../shared/identity.ts';
import { note } from './notes.ts';

export function wsUrl(server: string): string {
  const u = new URL(server);
  return `${u.protocol === 'http:' ? 'ws' : 'wss'}://${u.host}/ws`;
}

/** One relayed session as seen by a client: an ordered queue of opaque strings plus ICE servers. */
export class Pipe {
  sid: string; ip: string;
  /** The other side is a helper with a one-time ticket, not a device of this account. */
  guest: boolean;
  device?: string;
  closed = false;
  /** No relay available: the account used up its monthly traffic. */
  quota = false;
  #sig: Signaling; #q: string[] = [];
  #wait: { res: (s: string) => void; rej: (e: Error) => void } | null = null;
  #onMsg: ((s: string) => void) | null = null;
  #onClose: (() => void) | null = null;
  #ice: IceServer[] | null = null; #iceWait: ((s: IceServer[]) => void)[] = [];

  constructor(sig: Signaling, sid: string, ip = '', guest = false) { this.#sig = sig; this.sid = sid; this.ip = ip; this.guest = guest; }

  send = (d: string): void => { if (!this.closed) this.#sig.send({ t: 'relay', sid: this.sid, d }); };
  recv = (): Promise<string> => {
    if (this.#q.length) return Promise.resolve(this.#q.shift()!);
    if (this.closed) return Promise.reject(new Error('closed'));
    return new Promise((res, rej) => { this.#wait = { res, rej }; });
  };
  /** Switches from pull (handshake) to push (signals), draining anything already queued. */
  listen(onMsg: (s: string) => void, onClose: () => void): void {
    this.#onMsg = onMsg; this.#onClose = onClose;
    for (const m of this.#q.splice(0)) onMsg(m);
    if (this.closed) onClose();
  }
  grant(): void { this.#sig.send({ t: 'grant', sid: this.sid }); }
  iceServers(): Promise<IceServer[]> { return this.#ice ? Promise.resolve(this.#ice) : new Promise((r) => this.#iceWait.push(r)); }
  /** Relay credentials expire, so ask again before an ICE restart. */
  async freshIceServers(): Promise<IceServer[]> {
    const old = this.#ice ?? [];
    this.#ice = null;
    this.#sig.send({ t: 'ice', sid: this.sid });
    return Promise.race([this.iceServers(), new Promise<IceServer[]>((r) => setTimeout(() => { this.#ice ??= old; r(old); }, 3000))]);
  }
  close(final = false): void {
    if (this.closed) return;
    this.#sig.send({ t: 'close', sid: this.sid, final: final || undefined });
    this._closed();
  }

  _push(d: string): void {
    if (this.#onMsg) return this.#onMsg(d);
    if (this.#wait) { const w = this.#wait; this.#wait = null; return w.res(d); }
    if (this.#q.length < 256) this.#q.push(d);
  }
  _ice(s: IceServer[], quota = false): void { this.quota = quota; this.#ice = s; for (const w of this.#iceWait.splice(0)) w(s); }
  _closed(): void {
    if (this.closed) return;
    this.closed = true;
    this.#sig._drop(this.sid);
    this._ice(this.#ice ?? []); // never leave anyone waiting for servers that will not come
    this.#wait?.rej(new Error('closed')); this.#wait = null;
    this.#onClose?.();
  }
}

export type SigState = 'connecting' | 'ready' | 'need-login' | 'disabled' | 'offline' | 'replaced' | 'stopped';

export interface SignalingOptions {
  server: string;
  /** Leave out to only call `login` or `claim`. */
  auth?: Auth;
  /** Present on the controlled side: registers this device and keeps it reachable. */
  identity?: Identity;
  onState?(s: SigState, id?: string): void;
  onIncoming?(p: Pipe): void;
  onMe?(me: Me): void;
  onDevices?(l: DeviceInfo[]): void;
  onWake?(macs: string[]): void;
}

export class SignalError extends Error {
  code: ServerError | 'offline'; retryAfter?: number;
  constructor(code: ServerError | 'offline', retryAfter?: number) { super(code); this.code = code; this.retryAfter = retryAfter; }
}

export class Signaling {
  #o: SignalingOptions;
  #ws: WebSocket | null = null;
  #pipes = new Map<string, Pipe>();
  #ready = false; #stopped = false; #tries = 0; #nonce = ''; #lastSeen = 0;
  #retry?: ReturnType<typeof setTimeout>; #beat?: ReturnType<typeof setInterval>;
  #pending: { res: (p: Pipe) => void; rej: (e: SignalError) => void } | null = null;
  #waitReady: { res: () => void; rej: (e: SignalError) => void }[] = [];
  #calls = new Map<number, { res: (d: any) => void; rej: (e: SignalError) => void }>(); #callN = 0;

  constructor(o: SignalingOptions) { this.#o = o; }

  get ready(): boolean { return this.#ready; }

  start(): void {
    if (this.#stopped || this.#ws) return;
    clearTimeout(this.#retry);
    this.#o.onState?.('connecting');
    let ws: WebSocket;
    try { ws = new WebSocket(wsUrl(this.#o.server)); } catch { this.#lost(); return; }
    this.#ws = ws;
    this.#lastSeen = Date.now();
    const began = Date.now(), took = () => `${((Date.now() - began) / 1000).toFixed(1)} 秒`;
    ws.onopen = () => note(`服务器 已接通（${took()}）`);
    ws.onmessage = (e) => { if (ws === this.#ws && typeof e.data === 'string') { this.#lastSeen = Date.now(); void this.#on(e.data); } };
    ws.onclose = (e) => { if (ws !== this.#ws) return; note(`服务器 断开，代码 ${e?.code}（${took()}），第 ${this.#tries + 1} 次重试`); this.#lost(); };
    this.#beat = setInterval(() => {
      if (Date.now() - this.#lastSeen > 45_000) { note('服务器 45 秒没有回应'); this.#drop(); return; }
      if (this.#ready) this.send({ t: 'ping' });
    }, 15_000);
  }

  /** Reconnect right away, e.g. after the OS reports the network came back. */
  kick(): void { if (!this.#ws && !this.#stopped) { this.#tries = 0; this.start(); } }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#retry);
    this.#drop();
    this.#o.onState?.('stopped');
  }

  send(m: ClientMsg): void { if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify(m)); }

  whenReady(ms: number): Promise<void> {
    if (this.#ready) return Promise.resolve();
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new SignalError('offline')), ms);
      this.#waitReady.push({ res: () => { clearTimeout(t); res(); }, rej: (e) => { clearTimeout(t); rej(e); } });
    });
  }

  connect(target: string): Promise<Pipe> {
    if (!this.#ready) return Promise.reject(new SignalError('offline'));
    this.#pending?.rej(new SignalError('offline'));
    return new Promise((res, rej) => { this.#pending = { res, rej }; this.send({ t: 'connect', target }); });
  }

  call<K extends Op>(op: K, a: Ops[K]['in']): Promise<Ops[K]['out']> {
    if (!this.#ready) return Promise.reject(new SignalError('offline'));
    return new Promise((res, rej) => {
      const n = ++this.#callN, t = setTimeout(() => { this.#calls.delete(n); rej(new SignalError('offline')); }, 20_000);
      this.#calls.set(n, { res: (d) => { clearTimeout(t); res(d); }, rej: (e) => { clearTimeout(t); note(`服务器 ${op} 没有完成：${e.code}`); rej(e); } });
      this.send({ t: 'call', n, op, a });
    });
  }

  _drop(sid: string): void { this.#pipes.delete(sid); }

  #drop(state?: SigState, wait?: number): void { const ws = this.#ws; if (!ws) return; ws.onclose = null; ws.close(); this.#lost(state, wait); }

  #lost(state: SigState = 'offline', wait = 0): void {
    this.#ws = null; this.#ready = false;
    clearInterval(this.#beat);
    this.#pending?.rej(new SignalError('offline')); this.#pending = null;
    for (const c of this.#calls.values()) c.rej(new SignalError('offline'));
    this.#calls.clear();
    for (const p of [...this.#pipes.values()]) p._closed();
    if (this.#stopped) return;
    this.#o.onState?.(state);
    const delay = wait || Math.min(30_000, 1000 * 2 ** this.#tries++) * (0.7 + Math.random() * 0.6);
    this.#retry = setTimeout(() => this.start(), delay);
  }

  #fatal(s: SigState, e: SignalError): void {
    this.#stopped = true;
    for (const w of this.#waitReady.splice(0)) w.rej(e);
    this.#drop();
    this.#o.onState?.(s);
  }

  #becomeReady(id?: string): void {
    this.#ready = true; this.#tries = 0;
    this.#o.onState?.('ready', id);
    for (const w of this.#waitReady.splice(0)) w.res();
  }

  async #on(raw: string): Promise<void> {
    let m: ServerMsg;
    try { m = JSON.parse(raw); } catch { return; }
    switch (m.t) {
      case 'challenge':
        this.#nonce = m.nonce;
        if (m.v !== PROTOCOL) return this.#fatal('stopped', new SignalError('version'));
        if (!this.#o.auth) return this.#becomeReady();
        return this.send({ t: 'hello', v: PROTOCOL, ...this.#o.auth });
      case 'ready': {
        if (m.me) this.#o.onMe?.(m.me);
        if (!this.#o.identity) return this.#becomeReady();
        const ws = this.#ws, sig = await this.#o.identity.sign(lv('suidesk-register', this.#nonce));
        if (ws === this.#ws) this.send({ t: 'register', pub: this.#o.identity.pub, sig });
        return;
      }
      case 'result': { const c = this.#calls.get(m.n); this.#calls.delete(m.n); c?.res(m.d); return; }
      case 'refused': { const c = this.#calls.get(m.n); this.#calls.delete(m.n); c?.rej(new SignalError(m.code, m.retryAfter)); return; }
      case 'devices': this.#o.onDevices?.(m.list); return;
      case 'wake': this.#o.onWake?.(m.macs); return;
      case 'registered': return this.#becomeReady(m.id);
      case 'incoming': { const p = new Pipe(this, m.sid, m.ip, m.guest === true); p.device = m.device; this.#pipes.set(m.sid, p); this.#o.onIncoming?.(p); return; }
      case 'connected': {
        const p = new Pipe(this, m.sid);
        this.#pipes.set(m.sid, p);
        const w = this.#pending; this.#pending = null;
        w ? w.res(p) : p.close();
        return;
      }
      case 'relay': this.#pipes.get(m.sid)?._push(m.d); return;
      case 'ice': this.#pipes.get(m.sid)?._ice(m.servers, m.quota === true); return;
      case 'closed': this.#pipes.get(m.sid)?._closed(); return;
      case 'error': {
        const e = new SignalError(m.code, m.retryAfter);
        note(`服务器 拒绝：${m.code}`);
        if (m.code === 'login') return this.#fatal('need-login', e);
        if (m.code === 'disabled') {
          // May be switched on again, and an unattended computer should then come back by itself.
          for (const w of this.#waitReady.splice(0)) w.rej(e);
          return this.#drop('disabled', 60_000 + Math.random() * 30_000);
        }
        if (m.code === 'version' || m.code === 'ticket') return this.#fatal('stopped', e);
        if (m.code === 'replaced') return this.#fatal('replaced', e);
        const w = this.#pending; this.#pending = null;
        w?.rej(e);
        // Registration was refused for now: start over later instead of idling on a useless connection.
        if (!this.#ready && this.#o.identity) { const ws = this.#ws; setTimeout(() => { if (ws === this.#ws && !this.#ready) this.#drop(); }, 60_000); }
      }
    }
  }
}

/** One request on its own connection, for signing in. */
export async function callOnce<K extends Op>(server: string, op: K, a: Ops[K]['in']): Promise<Ops[K]['out']> {
  const s = new Signaling({ server });
  s.start();
  try { await s.whenReady(12_000); return await s.call(op, a); } finally { s.stop(); }
}
