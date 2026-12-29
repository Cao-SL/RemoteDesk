/** Controlling side: one instance per remote computer. Shared by the desktop app, browsers and phones. */
import { AuthError, authenticateViewer } from '../../shared/auth.ts';
import type { AuthFailure, AuthKind, Credential, ViewerAuth } from '../../shared/auth.ts';
import type { Auth } from '../../shared/account.ts';
import { unb64 } from '../../shared/bytes.ts';
import { MAX_CLIP } from '../../shared/protocol.ts';
import type { HostInfo, InputMsg, Quality, ServerError, Shortcut, Signal, ToHost, ToViewer } from '../../shared/protocol.ts';
import { FileClient } from './files.ts';
import { ImageLink } from './images.ts';
import { canUseIdentity, loadIdentity } from './keystore.ts';
import { note, watchLink } from './notes.ts';
import { mappedCandidates, openChannels, sendJson } from './rtc.ts';
import type { Channels, PortMapper } from './rtc.ts';
import { SignalError, Signaling } from './signaling.ts';
import type { Pipe } from './signaling.ts';

export type Phase = 'connecting' | 'auth' | 'waiting' | 'linking' | 'connected' | 'reconnecting' | 'failed' | 'ended';
export type FailCode = AuthFailure | ServerError | 'offline' | 'denied' | 'unreachable' | 'ended' | 'need-password' | 'quota';

export interface Stats {
  rtt: number; fps: number; kbps: number; loss: number; width: number; height: number; codec: string;
  route: 'lan' | 'p2p' | 'relay' | ''; proto: string; hardware: boolean;
}

export interface ViewerOptions {
  server: string; auth: Auth; id: string; name: string; os: string; forceRelay?: boolean;
  password?: string;
  /** Pinned host key from an earlier "trust this device". */
  hostPub?: string;
  /** Desktop app only: opens a port on the router while connected. */
  ports?: PortMapper;
}

export interface ViewerEvents {
  phase(p: Phase, fail?: FailCode, retryAfter?: number, detail?: string): void;
  stream(s: MediaStream): void;
  host(h: HostInfo): void;
  stats(s: Stats): void;
  clipboard(text: string): void;
  image(png: Uint8Array<ArrayBuffer>): void;
  /** The monitors on the other side went black, or came back. */
  hidden(on: boolean): void;
  cursor(x: number, y: number): void;
  localActive(on: boolean): void;
  notice(text: string): void;
  trusted(hostPub: string | null): void;
  files(f: FileClient): void;
}

const MAX_RECONNECT = 8;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ViewerSession {
  phase: Phase = 'connecting';
  host: HostInfo | null = null;
  kind: AuthKind | null = null;
  files: FileClient | null = null;
  #images: ImageLink | null = null; #hide = false;
  #o: ViewerOptions; #ev: ViewerEvents;
  #sig: Signaling | null = null; #pipe: Pipe | null = null; #ch: ViewerAuth['channel'] | null = null;
  #pc: RTCPeerConnection | null = null; #dc: Channels | null = null;
  #resume: { rid: string; secret: Uint8Array } | null = null;
  #gen = 0; #seq = 0; #closed = false; #everLive = false; #busy = false;
  #view: Extract<ToHost, { t: 'view' }> = { t: 'view', quality: 'balanced', fps: 60, maxW: 1920, maxH: 1080 };
  #audio = true; #ports = mappedCandidates(undefined, () => {});
  #poll?: ReturnType<typeof setInterval>; #watch?: ReturnType<typeof setTimeout>;
  #prev = { bytes: 0, at: 0, lost: 0, recv: 0 };
  #online = () => { this.#sig?.kick(); if (this.phase === 'connected' || this.phase === 'reconnecting') this.#restartIce(); };

  constructor(o: ViewerOptions, ev: ViewerEvents) {
    this.#o = o; this.#ev = ev;
    window.addEventListener('online', this.#online);
  }

  #set(p: Phase, fail?: FailCode, retryAfter?: number, detail?: string): void {
    if (p !== this.phase || fail) note(`连接 ${p} ${fail ?? ''} ${detail ?? ''}`.trimEnd());
    this.phase = p; this.#ev.phase(p, fail, retryAfter, detail);
  }

  async start(): Promise<void> {
    if (!this.#resume && !this.#o.password && !(this.#o.hostPub && canUseIdentity())) { this.#set('failed', 'need-password'); return; }
    note(`连接 开始，设备码 ${this.#o.id}，${this.#o.password ? '用密码' : '免密'}${'ticket' in this.#o.auth ? '，扫码协助' : ''}${this.#o.forceRelay ? '，始终中转' : ''}`);
    this.#set('connecting');
    try { await this.#attempt(); } catch (e) { this.#failed(e); }
  }

  retryWith(password: string): void { this.#o.password = password; this.#o.hostPub = undefined; void this.start(); }

  #failed(e: unknown): void {
    if (this.#closed) return;
    note(`连接 失败原因 ${(e as { code?: string }).code ?? (e as Error).message}`);
    const quota = this.#pipe?.quota;
    this.#teardown();
    this.#everLive = false;
    if (e instanceof AuthError) {
      // A revoked or replaced pin falls back to asking for the password instead of dead-ending.
      this.#set('failed', e.code, e.retryAfter);
    } else if (e instanceof SignalError) this.#set('failed', e.code, e.retryAfter);
    else if (e instanceof Denied) this.#set('failed', 'denied');
    else if (e instanceof Ended) this.#set('ended', 'ended', undefined, e.message);
    else this.#set('failed', quota ? 'quota' : 'unreachable');
  }

  async #credential(): Promise<Credential> {
    if (this.#resume) return { type: 'resume', ...this.#resume };
    if (this.#o.password) return { type: 'password', password: this.#o.password };
    if (this.#o.hostPub && canUseIdentity()) return { type: 'trust', identity: await loadIdentity('viewer'), hostPub: this.#o.hostPub };
    throw new AuthError('bad-password');
  }

  async #attempt(): Promise<void> {
    this.#teardown();
    const gen = ++this.#gen;
    const live = () => { if (gen !== this.#gen || this.#closed) throw new Error('superseded'); };
    const sig = new Signaling({ server: this.#o.server, auth: this.#o.auth });
    this.#sig = sig;
    sig.start();
    await sig.whenReady(15_000); live();
    const cred = await this.#credential(); live();
    const pipe = await sig.connect(this.#o.id); live();
    this.#pipe = pipe;
    if (!this.#everLive) this.#set('auth');
    const timer = setTimeout(() => pipe.close(), 25_000);
    let auth: ViewerAuth;
    try { auth = await authenticateViewer(pipe, pipe.sid, this.#o.id, cred, { name: this.#o.name, os: this.#o.os }); }
    catch (e) { throw e instanceof AuthError ? e : new AuthError(pipe.closed ? 'timeout' : 'protocol'); }
    finally { clearTimeout(timer); }
    live();
    this.#ch = auth.channel;
    this.kind = auth.kind === 'resume' ? this.kind : auth.kind;

    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => done(new Error('timeout')), 90_000);
      let settled = false;
      const done: Done = (e) => {
        if (settled) return false;
        settled = true; clearTimeout(deadline); e ? reject(e) : resolve();
        return true;
      };
      let jobs: Promise<unknown> = Promise.resolve();
      pipe.listen((raw) => {
        let m: Signal;
        try { m = auth.channel.open<Signal>(raw); } catch { done(new AuthError('host-unverified')); pipe.close(); return; }
        jobs = jobs.then(() => (gen === this.#gen ? this.#onSignal(m, done) : undefined)).catch((e) => { console.error('signal', e); done(e as Error); });
      }, () => { if (!this.#pc || this.#pc.connectionState !== 'connected') jobs = jobs.then(() => { done(new Error('signaling closed')); }); });
    });
  }

  async #onSignal(m: Signal, done: Done): Promise<void> {
    switch (m.t) {
      case 'waiting': if (!this.#everLive) this.#set('waiting'); return;
      case 'denied': done(new Denied()); return;
      case 'accepted': if (!this.#everLive) this.#set('linking'); await this.#createPeer(done); return;
      case 'bye': {
        const e = new Ended(m.reason || '对方已结束连接');
        this.#resume = null;
        // Before the link is up this ends the attempt (and with it any retry loop); afterwards it ends the session.
        if (!done(e)) this.#failed(e);
        return;
      }
      case 'sdp': {
        const pc = this.#pc;
        if (!pc || m.type !== 'offer') return;
        await pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
        await pc.setLocalDescription(await pc.createAnswer());
        this.#signal({ t: 'sdp', type: 'answer', sdp: pc.localDescription!.sdp });
        return;
      }
      case 'cand': if (m.c) await this.#pc?.addIceCandidate(m.c).catch(() => {}); return;
      case 'restart': return;
    }
  }

  #signal(m: Signal): void { if (this.#pipe && !this.#pipe.closed && this.#ch) this.#pipe.send(this.#ch.seal(m)); }

  async #createPeer(done: Done): Promise<void> {
    const iceServers = await this.#pipe!.iceServers();
    const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle', iceTransportPolicy: this.#o.forceRelay ? 'relay' : 'all' });
    this.#pc = pc;
    watchLink(pc, '连接');
    const dc = this.#dc = openChannels(pc);
    const stream = new MediaStream();
    pc.ontrack = (e) => {
      // Interactive use: show frames as they arrive rather than smoothing them.
      const r = e.receiver as RTCRtpReceiver & { jitterBufferTarget?: number | null; playoutDelayHint?: number };
      if (e.track.kind === 'video') { try { r.jitterBufferTarget = 0; } catch {} try { r.playoutDelayHint = 0; } catch {} }
      stream.addTrack(e.track);
      this.#ev.stream(stream);
    };
    this.#ports = mappedCandidates(this.#o.ports, (c) => this.#signal({ t: 'cand', c }));
    pc.onicecandidate = (e) => { if (e.candidate) { this.#signal({ t: 'cand', c: e.candidate.toJSON() }); this.#ports.seen(e.candidate); } };
    pc.onconnectionstatechange = () => {
      if (pc !== this.#pc) return;
      clearTimeout(this.#watch);
      if (pc.connectionState === 'connected') { this.#live(); done(); }
      else if (pc.connectionState === 'disconnected') this.#watch = setTimeout(() => this.#restartIce(), 1500);
      else if (pc.connectionState === 'failed' && !done(new Error('ice failed'))) void this.#reconnect();
    };
    dc.ctl.onopen = () => { this.#ctl(this.#view); if (!this.#audio) this.#ctl({ t: 'audio', on: false }); };
    dc.ctl.onmessage = (e) => { try { this.#onCtl(JSON.parse(e.data)); } catch (err) { console.warn('ctl', err); } };
    dc.ctl.onclose = () => { if (pc === this.#pc && this.phase === 'connected') void this.#reconnect(); };
    this.files = new FileClient(dc.file);
    this.#images = new ImageLink(dc.image, () => !!this.host?.perms.clipboard, (d) => this.#ev.image(d));
    this.#ev.files(this.files);
  }

  #live(): void {
    this.#everLive = true;
    this.#set('connected');
    clearInterval(this.#poll);
    this.#prev = { bytes: 0, at: 0, lost: 0, recv: 0 };
    this.#poll = setInterval(() => void this.#stat(), 1000);
  }

  /** Cheap repair first: same session, new network path. */
  #restartIce(): void {
    if (this.#closed || this.#busy || !this.#pc || this.#pc.connectionState === 'connected') return;
    this.#set('reconnecting');
    if (!this.#pipe || this.#pipe.closed) { void this.#reconnect(); return; }
    this.#signal({ t: 'restart' });
    clearTimeout(this.#watch);
    this.#watch = setTimeout(() => { if (this.#pc?.connectionState !== 'connected') void this.#reconnect(); }, 7000);
  }

  /** Full repair: new session, authenticated by the one-time resume token instead of the password. */
  async #reconnect(): Promise<void> {
    if (this.#closed || this.#busy) return;
    if (!this.#resume) { this.#failed(new Error('lost')); return; }
    this.#busy = true;
    this.#set('reconnecting');
    try {
      for (let i = 0; i < MAX_RECONNECT && !this.#closed; i++) {
        if (i) await sleep(Math.min(10_000, 1000 * 1.7 ** i));
        try { await this.#attempt(); return; }
        catch (e) {
          if (this.#closed) return;
          note(`连接 第 ${i + 1} 次重连没有成功：${(e as Error).message}`);
          if (e instanceof Ended || e instanceof Denied || (e instanceof SignalError && ['login', 'disabled', 'ticket', 'version'].includes(e.code))) { this.#failed(e); return; }
          if (e instanceof AuthError && (e.code === 'not-trusted' || e.code === 'host-unverified')) {
            this.#resume = null;
            // The token is gone (host restarted or ended the session): log in again with what we still have.
            if (!this.#o.password && !this.#o.hostPub) { this.#failed(new Ended('连接已结束')); return; }
            try { await this.#attempt(); return; } catch (e2) { this.#failed(e2 instanceof AuthError ? new Ended('连接已结束') : e2); return; }
          }
        }
      }
      this.#failed(new Error('unreachable'));
    } finally { this.#busy = false; }
  }

  #onCtl(m: ToViewer): void {
    switch (m.t) {
      case 'info': {
        const [rid, secret] = String(m.resume).split('.');
        this.#resume = { rid, secret: unb64(secret, 32) };
        const { t: _t, resume: _r, ...info } = m;
        this.host = info;
        note(`连接 对方系统 ${info.platform}，显示器 ${info.displays.map((d) => `${d.width}×${d.height}`).join(' ')}，可操作 ${info.perms.control ? '是' : '否'}`);
        this.#ev.host(info);
        this.#ev.hidden(false);
        if (this.#hide) { if (info.hide) this.#ctl({ t: 'hide', on: true }); else this.#hide = false; } // after a reconnect
        return;
      }
      case 'perms': if (this.host) { this.host = { ...this.host, perms: m.perms }; this.#ev.host(this.host); } return;
      case 'displays': if (this.host) { this.host = { ...this.host, displays: m.displays, display: m.display }; this.#ev.host(this.host); } return;
      case 'clip': if (typeof m.text === 'string' && m.text.length <= MAX_CLIP) { this.#images?.forget(); this.#ev.clipboard(m.text); } return;
      case 'hidden': this.#ev.hidden(!!m.on); return;
      case 'cur': this.#ev.cursor(Number(m.x) || 0, Number(m.y) || 0); return;
      case 'local-active': this.#ev.localActive(!!m.on); return;
      case 'blocked':
        this.#ev.notice(m.reason === 'elevated' ? '对方前台是管理员权限的窗口。对方改用安装版随控后就能操作' : '对方正处于锁屏或管理员确认窗口。对方改用安装版随控后就能显示和操作');
        return;
      case 'capture-error': note(`连接 对方无法采集：${String(m.message).slice(0, 200)}`); this.#ev.notice(String(m.message).slice(0, 200)); return;
      case 'trusted': this.#o.hostPub = m.hostPub; this.#ev.trusted(m.hostPub); return;
      case 'trust-denied': this.#ev.trusted(null); return;
      case 'bye': this.#resume = null; this.#failed(new Ended(String(m.reason).slice(0, 100))); return;
      case 'pong': return;
    }
  }

  async #stat(): Promise<void> {
    const pc = this.#pc;
    if (!pc || pc.connectionState !== 'connected') return;
    const all = [...(await pc.getStats()).values()] as any[];
    const v = all.find((r) => r.type === 'inbound-rtp' && r.kind === 'video');
    const tr = all.find((r) => r.type === 'transport');
    const pair = all.find((r) => r.id === tr?.selectedCandidatePairId) ?? all.find((r) => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded');
    const local = all.find((r) => r.id === pair?.localCandidateId), remote = all.find((r) => r.id === pair?.remoteCandidateId);
    const now = performance.now(), p = this.#prev, dt = p.at ? (now - p.at) / 1000 : 1;
    const bytes = pair?.bytesReceived ?? v?.bytesReceived ?? 0, lost = v?.packetsLost ?? 0, recv = v?.packetsReceived ?? 0;
    const dl = Math.max(0, lost - p.lost), dr = Math.max(0, recv - p.recv);
    const relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
    this.#ev.stats({
      rtt: Math.round((pair?.currentRoundTripTime ?? 0) * 1000), fps: Math.round(v?.framesPerSecond ?? 0),
      kbps: p.at ? Math.round(((bytes - p.bytes) * 8) / 1000 / dt) : 0, loss: dl + dr ? dl / (dl + dr) : 0,
      width: v?.frameWidth ?? 0, height: v?.frameHeight ?? 0,
      codec: String(all.find((r) => r.id === v?.codecId)?.mimeType ?? '').replace('video/', ''),
      route: !pair ? '' : relay ? 'relay' : local?.candidateType === 'host' && remote?.candidateType === 'host' && near(local.address, remote.address) ? 'lan' : 'p2p',
      proto: local?.relayProtocol ?? local?.protocol ?? '', hardware: !!v?.powerEfficientDecoder,
    });
    this.#prev = { bytes, at: now, lost, recv };
  }

  // ---------- commands ----------

  #ctl(m: ToHost): void { if (this.#dc) sendJson(this.#dc.ctl, m); }
  get canControl(): boolean { return this.phase === 'connected' && !!this.host?.perms.control; }

  input(m: InputMsg): void { if (this.canControl) sendJson(this.#dc!.input, m); }
  move(x: number, y: number): void {
    if (!this.canControl) return;
    const c = this.#dc!.move;
    if (c.bufferedAmount < 4096) sendJson(c, { t: 'm', x, y, s: ++this.#seq } satisfies InputMsg);
  }
  setView(quality: Quality, fps: number, maxW: number, maxH: number): void {
    const v = { t: 'view' as const, quality, fps, maxW: Math.max(100, Math.round(maxW)), maxH: Math.max(100, Math.round(maxH)) };
    if (JSON.stringify(v) === JSON.stringify(this.#view)) return;
    this.#view = v; this.#ctl(v);
    note(`连接 画质 ${quality} 上限 ${v.maxW}×${v.maxH} ${fps}fps`);
  }
  setDisplay(id: string): void { this.#ctl({ t: 'display', id }); }
  setAudio(on: boolean): void { this.#audio = on; this.#ctl({ t: 'audio', on }); }
  shortcut(k: Shortcut): void { this.#ctl({ t: 'shortcut', k }); }
  sendClipboard(text: string): void { if (this.host?.perms.clipboard && text && text.length <= MAX_CLIP) { this.#images?.forget(); this.#ctl({ t: 'clip', text }); } }
  sendImage(png: Uint8Array<ArrayBuffer>): Promise<boolean> { return this.#images?.send(png) ?? Promise.resolve(false); }
  setHide(on: boolean): void { this.#hide = on; this.#ctl({ t: 'hide', on }); }
  async requestTrust(): Promise<void> { this.#ctl({ t: 'trust', pub: (await loadIdentity('viewer')).pub }); }

  #teardown(): void {
    clearInterval(this.#poll); clearTimeout(this.#watch); this.#ports.stop();
    const pc = this.#pc, sig = this.#sig;
    this.#images?.stop(); this.#images = null;
    this.#pc = null; this.#dc = null; this.#ch = null; this.#pipe = null; this.#sig = null;
    if (pc) { pc.onconnectionstatechange = null; pc.close(); }
    sig?.stop();
  }

  close(): void {
    if (this.#closed) return;
    this.#signal({ t: 'bye' });
    this.#closed = true; this.#gen++;
    window.removeEventListener('online', this.#online);
    const sig = this.#sig;
    this.#sig = null; // keep it open a moment so the goodbye gets out
    this.#teardown();
    setTimeout(() => sig?.stop(), 300);
    this.#set('ended');
  }
}

/** Two IPv6 addresses can reach each other across the world; only the same network part means the same place. */
function near(a = '', b = ''): boolean {
  if (!a.includes(':') || !b.includes(':') || /^fe80/i.test(a) || /^fe80/i.test(b)) return true;
  const net = (s: string) => { const [h, t] = s.split('::'), l = h.split(':'); if (t !== undefined) while (l.length + t.split(':').length < 8) l.push('0'); return l.slice(0, 4).map((x) => parseInt(x || '0', 16)).join(); };
  return net(a) === net(b);
}

/** Settles the current attempt; false when it was already settled. */
type Done = (e?: Error) => boolean;

class Denied extends Error {}
class Ended extends Error {}
