import { PROTOCOL } from '../../shared/protocol.ts';
import type { ClientMsg, IceServer, ServerError, ServerMsg } from '../../shared/protocol.ts';
import { lv } from '../../shared/bytes.ts';
import type { Identity } from '../../shared/identity.ts';

export function wsUrl(server: string): string {
  const u = new URL(server);
  return `${u.protocol === 'http:' ? 'ws' : 'wss'}://${u.host}/ws`;
}

/** One relayed session as seen by a client: an ordered queue of opaque strings plus ICE servers. */
export class Pipe {
  sid: string; ip: string;
  closed = false;
  #sig: Signaling; #q: string[] = [];
  #wait: { res: (s: string) => void; rej: (e: Error) => void } | null = null;
  #onMsg: ((s: string) => void) | null = null;
  #onClose: (() => void) | null = null;
  #ice: IceServer[] | null = null; #iceWait: ((s: IceServer[]) => void)[] = [];

  constructor(sig: Signaling, sid: string, ip = '') { this.#sig = sig; this.sid = sid; this.ip = ip; }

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
  close(): void {
    if (this.closed) return;
    this.#sig.send({ t: 'close', sid: this.sid });
    this._closed();
  }

  _push(d: string): void {
    if (this.#onMsg) return this.#onMsg(d);
    if (this.#wait) { const w = this.#wait; this.#wait = null; return w.res(d); }
    if (this.#q.length < 256) this.#q.push(d);
  }
  _ice(s: IceServer[]): void { this.#ice = s; for (const w of this.#iceWait.splice(0)) w(s); }
  _closed(): void {
    if (this.closed) return;
    this.closed = true;
    this.#sig._drop(this.sid);
    this._ice(this.#ice ?? []); // never leave anyone waiting for servers that will not come
    this.#wait?.rej(new Error('closed')); this.#wait = null;
    this.#onClose?.();
  }
}

export type SigState = 'connecting' | 'ready' | 'need-key' | 'offline' | 'replaced' | 'stopped';

export interface SignalingOptions {
  server: string; key?: string;
  /** Present on the controlled side: registers this device and keeps it reachable. */
  identity?: Identity;
  onState(s: SigState, id?: string): void;
  onIncoming?(p: Pipe): void;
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

  constructor(o: SignalingOptions) { this.#o = o; }

  get ready(): boolean { return this.#ready; }

  start(): void {
    if (this.#stopped || this.#ws) return;
    clearTimeout(this.#retry);
    this.#o.onState('connecting');
    let ws: WebSocket;
    try { ws = new WebSocket(wsUrl(this.#o.server)); } catch { this.#lost(); return; }
    this.#ws = ws;
    this.#lastSeen = Date.now();
    ws.onmessage = (e) => { if (ws === this.#ws && typeof e.data === 'string') { this.#lastSeen = Date.now(); void this.#on(e.data); } };
    ws.onclose = () => { if (ws === this.#ws) this.#lost(); };
    this.#beat = setInterval(() => {
      if (Date.now() - this.#lastSeen > 45_000) { this.#drop(); return; }
      if (this.#ready) this.send({ t: 'ping' });
    }, 15_000);
  }

  /** Reconnect right away, e.g. after the OS reports the network came back. */
  kick(): void { if (!this.#ws && !this.#stopped) { this.#tries = 0; this.start(); } }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#retry);
    this.#drop();
    this.#o.onState('stopped');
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

  _drop(sid: string): void { this.#pipes.delete(sid); }

  #drop(): void { const ws = this.#ws; if (!ws) return; ws.onclose = null; ws.close(); this.#lost(); }

  #lost(): void {
    this.#ws = null; this.#ready = false;
    clearInterval(this.#beat);
    this.#pending?.rej(new SignalError('offline')); this.#pending = null;
    for (const p of [...this.#pipes.values()]) p._closed();
    if (this.#stopped) return;
    this.#o.onState('offline');
    const delay = Math.min(30_000, 1000 * 2 ** this.#tries++) * (0.7 + Math.random() * 0.6);
    this.#retry = setTimeout(() => this.start(), delay);
  }

  #fatal(s: SigState, e: SignalError): void {
    this.#stopped = true;
    for (const w of this.#waitReady.splice(0)) w.rej(e);
    this.#drop();
    this.#o.onState(s);
  }

  #becomeReady(id?: string): void {
    this.#ready = true; this.#tries = 0;
    this.#o.onState('ready', id);
    for (const w of this.#waitReady.splice(0)) w.res();
  }

  async #on(raw: string): Promise<void> {
    let m: ServerMsg;
    try { m = JSON.parse(raw); } catch { return; }
    switch (m.t) {
      case 'challenge':
        this.#nonce = m.nonce;
        if (m.keyRequired && !this.#o.key) return this.#fatal('need-key', new SignalError('access-key'));
        return this.send({ t: 'hello', v: PROTOCOL, key: this.#o.key || undefined });
      case 'ready': {
        if (!this.#o.identity) return this.#becomeReady();
        const ws = this.#ws, sig = await this.#o.identity.sign(lv('suidesk-register', this.#nonce));
        if (ws === this.#ws) this.send({ t: 'register', pub: this.#o.identity.pub, sig });
        return;
      }
      case 'registered': return this.#becomeReady(m.id);
      case 'incoming': { const p = new Pipe(this, m.sid, m.ip); this.#pipes.set(m.sid, p); this.#o.onIncoming?.(p); return; }
      case 'connected': {
        const p = new Pipe(this, m.sid);
        this.#pipes.set(m.sid, p);
        const w = this.#pending; this.#pending = null;
        w ? w.res(p) : p.close();
        return;
      }
      case 'relay': this.#pipes.get(m.sid)?._push(m.d); return;
      case 'ice': this.#pipes.get(m.sid)?._ice(m.servers); return;
      case 'closed': this.#pipes.get(m.sid)?._closed(); return;
      case 'error': {
        const e = new SignalError(m.code, m.retryAfter);
        if (m.code === 'access-key') return this.#fatal('need-key', e);
        if (m.code === 'version') return this.#fatal('stopped', e);
        if (m.code === 'replaced') return this.#fatal('replaced', e);
        const w = this.#pending; this.#pending = null;
        w?.rej(e);
        // Registration was refused for now: start over later instead of idling on a useless connection.
        if (!this.#ready && this.#o.identity) { const ws = this.#ws; setTimeout(() => { if (ws === this.#ws && !this.#ready) this.#drop(); }, 60_000); }
      }
    }
  }
}
