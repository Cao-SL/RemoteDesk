import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import koffi from 'koffi';
import type { FeedFrame } from '../shared/desk.ts';

/**
 * The Windows service that comes with the installed version (native/service.cs). It reaches what an ordinary program
 * cannot: the lock screen, administrator prompts, and the time before anyone has signed in. Absent in the portable version.
 */
export interface Monitor { name: string; x: number; y: number; w: number; h: number; primary: boolean }
type Msg = { t: string } & Record<string, any>;
const PIPE = '\\\\.\\pipe\\', wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The service leaves our random number where only it can write, so nobody else can pose as it. */
function proofReader(): (nonce: string) => string {
  const get = koffi.load('advapi32.dll').func('int32 __stdcall RegGetValueW(intptr_t key, str16 sub, str16 name, uint32 flags, void *type, _Out_ uint8 *data, _Inout_ uint32 *size)');
  return (nonce) => {
    const b = Buffer.alloc(256), n = [256];
    return get(-2147483646, 'SOFTWARE\\SuiDesk\\Proof', nonce, 2, null, b, n) === 0 ? b.toString('utf16le', 0, Math.max(0, n[0] - 2)) : '';
  };
}

export class SystemService {
  ready = false; machine = false; unattended = false; sid = ''; version = ''; config: string | null = null;
  secure = false; monitors: Monitor[] = [];
  onChange: () => void = () => {};
  /** The protected desktop came to the front, or went away. */
  onSecure: () => void = () => {};
  onMonitors: () => void = () => {};
  onFrame: (f: FeedFrame) => void = () => {};
  onKick: () => void = () => {};
  onUpdate: (m: Msg) => void = () => {};
  #sock: Socket | null = null; #agent: Socket | null = null; #wantAgent = false; #starting = false; #stopped = false;
  #waiting = new Map<string, ((m: Msg | null) => void)[]>(); #proof = proofReader(); #capture: { on: boolean; fps: number } | null = null; #note = ''; #tries = 0;

  start(): void {
    const again = (ms: number) => { if (!this.#stopped) setTimeout(() => this.start(), ms); };
    const s = connect(`${PIPE}SuiDesk.Service`), nonce = randomBytes(16).toString('hex');
    let text = '', lost = false;
    s.setEncoding('utf8');
    s.on('connect', () => s.write(JSON.stringify({ op: 'hello', nonce }) + '\n'));
    s.on('data', (d) => {
      text += d;
      for (let i; (i = text.indexOf('\n')) >= 0;) {
        const line = text.slice(0, i);
        text = text.slice(i + 1);
        let m: Msg;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.t === 'hello') {
          if (this.#proof(nonce) !== String(process.pid)) { console.error('service could not prove itself'); s.destroy(); return; }
          this.#sock = s; this.ready = true;
          Object.assign(this, { machine: !!m.machine, unattended: !!m.unattended, sid: String(m.sid), version: String(m.version), config: m.config ?? null });
          this.onChange();
          if (this.#wantAgent) void this.#startAgent();
        } else if (this.ready) this.#message(m);
      }
    });
    s.on('error', () => {});
    s.on('close', () => {
      if (lost) return;
      lost = true;
      const was = this.#sock === s;
      if (was) { this.#sock = null; this.ready = false; for (const l of this.#waiting.values()) l.splice(0).forEach((f) => f(null)); this.onChange(); }
      again(was || this.machine || ++this.#tries < 20 ? 1000 : 15_000); // often just busy for a moment
    });
  }
  stop(): void { this.#stopped = true; this.#sock?.destroy(); this.#agent?.destroy(); }

  #message(m: Msg): void {
    if (m.t === 'status') { this.unattended = !!m.unattended; this.onChange(); }
    if (m.t === 'updating' || m.t === 'update-failed') this.onUpdate(m);
    if (m.t === 'error') { console.error('service:', m.message); for (const l of this.#waiting.values()) l.splice(0).forEach((f) => f(null)); }
    this.#waiting.get(m.t)?.splice(0).forEach((f) => f(m));
  }
  #tell(m: object): void { this.#sock?.write(JSON.stringify(m) + '\n'); }
  #ask(m: object, answer: string, ms = 15_000): Promise<Msg | null> {
    if (!this.#sock) return Promise.resolve(null);
    return new Promise((res) => {
      const l = this.#waiting.get(answer) ?? [], t = setTimeout(() => res(null), ms);
      this.#waiting.set(answer, l);
      l.push((v) => { clearTimeout(t); res(v); });
      this.#tell(m);
    });
  }

  /** Resolves once no other SuiDesk on this computer uses the same identity. */
  async hosting(on: boolean): Promise<void> { await this.#ask({ op: 'hosting', on }, 'hosting'); }
  async refresh(): Promise<boolean> { await this.#ask({ op: 'status' }, 'status'); return this.unattended; }
  async setConfig(data: string): Promise<boolean> { return !!(await this.#ask({ op: 'config', data }, 'config')); }
  async off(): Promise<void> { await this.#ask({ op: 'off' }, 'status'); }
  /** The service restarts the stand-in, which nobody watches, when it stops saying this. Not needed for a program with a user. */
  alive(): void { if (this.machine) this.#tell({ op: 'alive' }); }
  ctrlAltDel(): void { this.#tell({ op: 'sas' }); }
  update(manifest: string, sig: string, file: string): void { this.#tell({ op: 'update', manifest, sig, file }); }

  // ---------- the helper inside the session ----------

  get active(): boolean { return !!this.#agent; }
  agent(on: boolean): void {
    if (on === this.#wantAgent) return;
    this.#wantAgent = on;
    if (on) void this.#startAgent();
    else { this.#agent?.destroy(); this.#tell({ op: 'no-agent' }); }
  }
  async #startAgent(): Promise<void> {
    if (this.#agent || this.#starting) return;
    this.#starting = true;
    try {
      const m = await this.#ask({ op: 'agent' }, 'agent');
      if (!m?.pipe) throw new Error('no agent');
      let s: Socket | null = null;
      for (let i = 0; !s && i < 60; i++) {
        s = await new Promise<Socket | null>((res) => { const c = connect(PIPE + String(m.pipe)); c.once('connect', () => res(c)); c.once('error', () => res(null)); });
        if (!s) await wait(80);
      }
      if (!s) throw new Error('agent did not start');
      if (!this.#wantAgent) { s.destroy(); return; }
      this.#agent = s;
      s.on('error', () => {});
      s.on('close', () => {
        this.#agent = null;
        if (this.secure) { this.secure = false; this.onSecure(); }
        this.onChange();
        if (this.#wantAgent) setTimeout(() => void this.#startAgent(), 500);
      });
      this.#read(s);
      if (this.#capture) this.capture(this.#capture.on, this.#capture.fps);
      if (this.#note) this.note(this.#note);
      this.onChange();
    } catch (e) {
      console.error('agent', (e as Error).message);
      if (this.#wantAgent) setTimeout(() => void this.#startAgent(), 2000);
    } finally { this.#starting = false; }
  }
  #read(s: Socket): void {
    let head = Buffer.alloc(0), type = 0, body: Buffer | null = null, at = 0, frame: number[] | null = null;
    s.on('data', (d: Buffer) => {
      while (d.length || (body && at === body.length)) {
        if (body) {
          const n = d.copy(body, at);
          at += n; d = d.subarray(n);
          if (at < body.length) return;
          const b = body, f = frame;
          body = null; frame = null; head = Buffer.alloc(0);
          if (f) this.onFrame({ w: f[0], h: f[1], x: f[2], y: f[3], rw: f[4], rh: f[5], data: new Uint8Array(b.buffer as ArrayBuffer, b.byteOffset, b.length) });
          else try { this.#agentMessage(JSON.parse(b.toString())); } catch (e) { console.error('agent message', e); }
          continue;
        }
        const need = head.length >= 5 && head[4] === 2 ? 29 : 5, n = Math.min(need - head.length, d.length);
        head = Buffer.concat([head, d.subarray(0, n)]); d = d.subarray(n);
        if (head.length < 5) return;
        type = head[4];
        if (type === 2 && head.length < 29) continue;
        const size = head.readUInt32LE(0) - (type === 2 ? 25 : 1);
        if (size < 0 || size > 300_000_000) { s.destroy(); return; }
        if (type === 2) frame = [0, 1, 2, 3, 4, 5].map((i) => head.readInt32LE(5 + i * 4));
        body = Buffer.allocUnsafeSlow(size); at = 0;
      }
    });
  }
  #agentMessage(m: Msg): void {
    if (m.t === 'desktop' && this.secure !== !!m.secure) { this.secure = !!m.secure; this.onSecure(); }
    if (m.t === 'monitors') { this.monitors = m.list; this.onMonitors(); }
    if (m.t === 'kick') this.onKick();
  }
  #send(type: number, b: Buffer): void { const h = Buffer.alloc(5); h.writeUInt32LE(b.length + 1, 0); h[4] = type; this.#agent?.write(Buffer.concat([h, b])); }
  #json(m: object): void { this.#send(3, Buffer.from(JSON.stringify(m))); }

  /** See Agent.Input in service.cs for the format. False when the helper is not there. */
  input(events: number[][]): boolean {
    if (!this.#agent) return false;
    const b = Buffer.alloc(events.length * 20);
    events.forEach((e, i) => { for (let k = 0; k < 5; k++) b.writeInt32LE((e[k] ?? 0) | 0, i * 20 + k * 4); });
    this.#send(1, b);
    return true;
  }
  capture(on: boolean, fps: number): void { this.#capture = { on, fps }; if (this.#agent) this.#json({ capture: on, fps }); }
  /** The last picture has been used; the next one may come. */
  drawn(): void { this.#send(2, Buffer.alloc(0)); }
  note(text: string): void { this.#note = text; if (this.#agent) this.#json({ note: text }); }
  lock(): void { this.#json({ lock: true }); }
  get primary(): Monitor | undefined { return this.monitors.find((m) => m.primary) ?? this.monitors[0]; }
}
