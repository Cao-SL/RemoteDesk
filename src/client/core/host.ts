/** Controlled side. Runs in a hidden Electron window: owns capture, authentication and every peer connection. */
import { AuthError, authenticateHost, Lockout } from '../../shared/auth.ts';
import type { DeviceInfo } from '../../shared/account.ts';
import type { AuthKind, HostAuth, HostAuthPolicy } from '../../shared/auth.ts';
import { b64, random, unb64 } from '../../shared/bytes.ts';
import type { DeskHost, HostConfig, HostSessionInfo } from '../../shared/desk.ts';
import type { Identity } from '../../shared/identity.ts';
import { parseInput, parseToHost, safeLabel } from '../../shared/protocol.ts';
import type { DisplayInfo, Permissions, Quality, Signal, ToViewer } from '../../shared/protocol.ts';
import { Feed } from './feed.ts';
import { serveFiles } from './files.ts';
import { ImageLink } from './images.ts';
import { note, watchLink } from './notes.ts';
import { boostStartBitrate, mappedCandidates, openChannels, planEncoding, preferredCodecs, sendJson } from './rtc.ts';
import type { Channels } from './rtc.ts';
import { Signaling } from './signaling.ts';
import type { Pipe } from './signaling.ts';

const RESUME_MS = 3 * 60_000;
/** Stands for whatever the Windows service shows, in place of a display. */
const FEED = '@feed';

/** One capture per display, shared by all viewers and stopped as soon as nobody watches. */
class Capture {
  #desk: DeskHost; #feed: Feed;
  #live = new Map<string, { stream: Promise<MediaStream>; users: number }>();
  #lock: Promise<unknown> = Promise.resolve();
  onEnded: (display: string) => void = () => {};
  constructor(desk: DeskHost) { this.#desk = desk; this.#feed = new Feed(desk); }

  acquire(display: string): Promise<MediaStream> {
    let e = this.#live.get(display);
    if (!e) {
      e = { users: 0, stream: this.#open(display) };
      this.#live.set(display, e);
      const mine = e;
      e.stream.then((s) => {
        s.getVideoTracks()[0].onended = () => {
          if (this.#live.get(display) !== mine) return;
          this.#live.delete(display);
          s.getTracks().forEach((t) => t.stop());
          this.onEnded(display);
        };
      }, () => { if (this.#live.get(display) === mine) this.#live.delete(display); });
    }
    e.users++;
    return e.stream;
  }
  release(display: string): void {
    const e = this.#live.get(display);
    if (!e || --e.users > 0) return;
    this.#live.delete(display);
    e.stream.then((s) => s.getTracks().forEach((t) => t.stop()), () => {});
  }
  #open(display: string): Promise<MediaStream> {
    if (display === FEED) return Promise.resolve(this.#feed.open(20));
    // The main process picks the source for the *next* request, so requests must not overlap.
    const run = async () => {
      await this.#desk.selectDisplay(display);
      const video = { frameRate: { ideal: 60, max: 144 } };
      const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
      try { return await navigator.mediaDevices.getDisplayMedia({ video, audio }); }
      catch { // machines without an audio device
        await this.#desk.selectDisplay(display);
        return navigator.mediaDevices.getDisplayMedia({ video, audio: false });
      }
    };
    const p = this.#lock.then(run, run);
    this.#lock = p.catch(() => {});
    return p;
  }
}

export class HostEngine {
  desk: DeskHost;
  cfg!: HostConfig;
  id = '';
  capture: Capture;
  displays: DisplayInfo[] = [];
  resumes = new Map<string, { secret: Uint8Array; kind: AuthKind; until: number }>();
  #identity: Identity;
  #sig: Signaling | null = null;
  #sigKey = '';
  #sessions = new Map<string, HostSession>();
  #lock = new Lockout();
  #handshakes = 0;
  #hiders = new Set<string>();

  constructor(desk: DeskHost, identity: Identity) {
    this.desk = desk; this.#identity = identity; this.capture = new Capture(desk);
    this.capture.onEnded = (d) => { for (const s of this.#sessions.values()) s.captureLost(d); };
  }

  async start(): Promise<void> {
    this.cfg = await this.desk.ready();
    this.displays = await this.desk.displays();
    this.desk.on('config', (c) => {
      const lostTrust = this.cfg.trusted.filter((p) => !c.trusted.includes(p));
      // Only a new permanent password clears the lockout. The temporary one is rotated *because of* failed guesses;
      // resetting on that would hand an attacker unlimited tries at the permanent password.
      if (c.secrets.perm !== this.cfg.secrets.perm) this.#lock.reset();
      const feed = c.feed !== this.cfg.feed;
      const renamed = c.settings.deviceName !== this.cfg.settings.deviceName;
      this.cfg = c;
      for (const s of this.#sessions.values()) { if (s.pub && lostTrust.includes(s.pub)) s.end('已取消信任'); else s.syncPerms(); if (feed) s.feedChanged(); if (!s.mayHide) this.hide(s.sid, false); }
      this.#sync();
      if (renamed && this.#sig?.ready) this.#sig.call('rename', { name: c.settings.deviceName }).catch(() => {});
    });
    this.desk.on('kick', (sid) => { for (const s of [...this.#sessions.values()]) if (sid === '*' || s.sid === sid) s.end('对方已断开连接'); });
    this.desk.on('displays', (d) => { this.displays = d; for (const s of this.#sessions.values()) s.displaysChanged(); });
    this.desk.on('clipboard', (text) => { for (const s of this.#sessions.values()) if (s.live && s.perms.clipboard) { s.send({ t: 'clip', text }); s.images?.forget(); } });
    this.desk.on('image', (d) => { for (const s of this.#sessions.values()) if (s.live) void s.images?.send(d); });
    this.desk.on('local-active', (on) => { for (const s of this.#sessions.values()) s.send({ t: 'local-active', on }); });
    this.desk.on('cursor', (c) => { for (const s of this.#sessions.values()) if (s.display === c.display) s.send({ t: 'cur', x: c.x, y: c.y }); });
    this.desk.on('blocked', (reason) => { if (reason) for (const s of this.#sessions.values()) s.send({ t: 'blocked', reason }); });
    window.addEventListener('online', () => this.#sig?.kick());
    this.#sync();
  }

  #sync(): void {
    const s = this.cfg.settings, key = !s.allowRemote ? 'off' : !s.server ? 'no-server' : !s.token ? 'need-login' : `${s.server}|${s.token}`;
    if (key === this.#sigKey) return;
    this.#sigKey = key;
    this.#sig?.stop();
    this.#sig = null;
    this.id = '';
    if (!s.allowRemote) { this.#endAll('对方已关闭远程访问'); this.desk.status('off', ''); return; }
    if (!s.server) { this.desk.status('no-server', ''); return; }
    if (!s.token) { this.#endAll('对方已退出登录'); this.desk.status('need-login', ''); return; }
    const sig = new Signaling({
      server: s.server, auth: { token: s.token }, identity: this.#identity,
      onState: (st, id) => {
        if (sig !== this.#sig) return;
        if (id) this.id = id;
        if (st === 'ready') {
          sig.call('devices', {}).then((l) => this.#known(l), () => {});
          this.desk.macs().then((macs) => sig.call('macs', { macs })).catch(() => {}); // servers before 1.3 refuse this
        }
        if (st === 'need-login' || st === 'disabled') this.#endAll('对方的账号已停用或退出登录');
        this.desk.status(st === 'ready' ? 'online' : st === 'need-login' || st === 'disabled' || st === 'replaced' ? st : st === 'stopped' ? 'error' : 'connecting', this.id);
      },
      onIncoming: (p) => { void this.#incoming(p); },
      onDevices: (l) => this.#known(l),
      onWake: (macs) => this.desk.wake(macs),
    });
    this.#sig = sig;
    sig.start();
  }

  /** A direct connection does not pass the server, so a device removed from the account has to be cut off here. */
  #known(list: DeviceInfo[]): void {
    const ids = new Set(list.map((d) => d.id));
    for (const s of [...this.#sessions.values()]) if (s.device && !ids.has(s.device)) s.end('该设备已从账号中移除');
  }
  #endAll(reason: string): void { for (const s of [...this.#sessions.values()]) s.end(reason); }

  #policy(): HostAuthPolicy {
    const secret = (s: string | null) => (s ? unb64(s, 32) : null);
    return {
      deviceId: this.id, identity: this.#identity,
      secrets: () => ({ temp: this.cfg.settings.tempPassword && !this.cfg.machine ? secret(this.cfg.secrets.temp) : null, perm: secret(this.cfg.secrets.perm) }),
      resumeSecret: (rid) => { const r = this.resumes.get(rid); return r && r.until > Date.now() ? r.secret : null; },
      isTrusted: (pub) => this.cfg.trusted.includes(pub),
      lockedFor: () => this.#lock.remaining(),
      onFailure: (k) => { if (k === 'password') { this.#lock.fail(); this.desk.passwordFailed(this.#lock.failures); } },
      onSuccess: () => this.#lock.reset(),
    };
  }

  async #incoming(p: Pipe): Promise<void> {
    if (!this.cfg.settings.allowRemote || !this.id || this.#handshakes >= 8) { p.close(); return; }
    this.#handshakes++;
    let auth: HostAuth;
    const timer = setTimeout(() => p.close(), 20_000);
    try { auth = await authenticateHost(p, p.sid, this.#policy()); }
    catch (e) {
      const code = e instanceof AuthError ? e.code : 'protocol';
      note(`来访 验证没有通过：${code}`);
      if (code === 'bad-password' || code === 'locked') this.desk.log({ event: 'failed', ip: p.ip, detail: code === 'locked' ? '尝试过多，已临时锁定' : '密码错误' });
      setTimeout(() => p.close(), 500); // let the error message out first
      return;
    } finally { clearTimeout(timer); this.#handshakes--; }

    const { name, os } = auth.peer;
    note(`来访 验证通过，方式 ${auth.kind}，对方系统 ${os}`);
    const fast = auth.kind === 'resume' ? this.resumes.get(auth.peer.rid!) : undefined;
    if (auth.kind === 'resume') this.resumes.delete(auth.peer.rid!);
    if (this.cfg.settings.confirm && auth.kind !== 'resume' && auth.kind !== 'trust') {
      p.send(auth.channel.seal({ t: 'waiting' } satisfies Signal));
      const ok = await this.desk.askConnect(name, os, p.ip);
      if (!ok || p.closed) {
        p.send(auth.channel.seal({ t: 'denied' } satisfies Signal));
        this.desk.log({ event: 'denied', name, ip: p.ip });
        setTimeout(() => p.close(), 500);
        return;
      }
    }
    p.send(auth.channel.seal({ t: 'accepted' } satisfies Signal));
    // A resumed session keeps the rights of the login it came from.
    const s = new HostSession(this, p, auth, fast?.kind ?? auth.kind);
    this.#sessions.set(s.sid, s);
    this.publish();
    this.desk.log({ event: 'connect', name, ip: p.ip, detail: { temp: '临时密码', perm: '永久密码', trust: '受信任设备', resume: '断线重连' }[auth.kind] + (p.guest ? '（扫码协助）' : '') });
    try { await s.run(); } catch (e) { console.error(e); s.end('连接失败'); }
  }

  /** The monitors stay black as long as one of the sessions that asked for it is there. */
  hide(sid: string, on: boolean): void {
    const was = this.#hiders.size > 0;
    on ? this.#hiders.add(sid) : this.#hiders.delete(sid);
    const now = this.#hiders.size > 0;
    if (now === was) return;
    this.desk.hide(now);
    for (const s of this.#sessions.values()) if (s.mayHide) s.send({ t: 'hidden', on: now });
  }
  get hidden(): boolean { return this.#hiders.size > 0; }

  /** While nobody is signed in there is no one whose files or clipboard could be shared. */
  perms(): Permissions { const p = this.cfg.settings.perms; return this.cfg.machine ? { control: p.control, clipboard: false, files: false, audio: false } : { ...p }; }
  hostPub(): Promise<string> { return Promise.resolve(this.#identity.pub); }
  publish(): void { this.desk.sessions([...this.#sessions.values()].map((s) => s.summary)); }

  ended(s: HostSession, graceful: boolean): void {
    if (!this.#sessions.delete(s.sid)) return;
    this.hide(s.sid, false);
    const r = this.resumes.get(s.rid);
    if (r) { if (graceful) this.resumes.delete(s.rid); else r.until = Date.now() + RESUME_MS; }
    for (const [k, v] of this.resumes) if (v.until < Date.now()) this.resumes.delete(k);
    this.desk.releaseInput(s.sid);
    this.desk.log({ event: 'disconnect', name: s.summary.name, ip: s.summary.ip });
    if (graceful) this.desk.sessionEnded(s.kind);
    this.publish();
  }
}

class HostSession {
  sid: string; kind: AuthKind; pub?: string; device?: string; rid = b64(random(12));
  live = false;
  perms: Permissions;
  display: string;
  summary: HostSessionInfo;
  images: ImageLink | null = null;
  #e: HostEngine; #p: Pipe; #ch: HostAuth['channel'];
  #pc!: RTCPeerConnection; #dc!: Channels;
  #video!: RTCRtpSender; #audio!: RTCRtpSender;
  #track: MediaStreamTrack | null = null; #sound: MediaStreamTrack | null = null; #held: string | null = null;
  #view = { quality: 'balanced' as Quality, fps: 60, w: 1920, h: 1080 };
  #soundOn = true; #lastMove = -1; #done = false; #asking = false;
  #cands: RTCIceCandidateInit[] = []; #jobs: Promise<unknown> = Promise.resolve();
  #ports = mappedCandidates(undefined, () => {});
  #grace?: ReturnType<typeof setTimeout>; #stopFiles: () => void = () => {};

  constructor(e: HostEngine, p: Pipe, auth: HostAuth, kind: AuthKind) {
    this.#e = e; this.#p = p; this.#ch = auth.channel;
    this.sid = p.sid; this.kind = kind; this.pub = auth.peer.pub; this.device = p.device;
    this.perms = e.perms();
    this.display = (e.displays.find((d) => d.primary) ?? e.displays[0])?.id ?? '';
    this.summary = { sid: p.sid, name: auth.peer.name, os: auth.peer.os, ip: p.ip, since: Date.now(), kind };
  }

  /** Never for helpers or the temporary password: hiding what happens is just what a fraudster on the phone would want. */
  get mayHide(): boolean { return this.#e.cfg.hide && !this.#p.guest && this.perms.control && (this.kind === 'perm' || this.kind === 'trust'); }

  send(m: ToViewer): void { if (this.#dc) sendJson(this.#dc.ctl, m); }
  #signal(m: Signal): void { if (!this.#p.closed) this.#p.send(this.#ch.seal(m)); }

  async run(): Promise<void> {
    this.#grace = setTimeout(() => this.end('连接超时'), 40_000);
    this.#p.listen((raw) => this.#onSignal(raw), () => {
      // Losing the signaling server does not matter once the peers talk directly.
      if (!this.live) this.end('信令已断开');
    });
    this.#p.grant();
    const iceServers = await this.#p.iceServers();
    if (this.#done) return;
    const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle', iceTransportPolicy: this.#e.cfg.settings.forceRelay ? 'relay' : 'all' });
    this.#pc = pc;
    watchLink(pc, '来访');
    this.#dc = openChannels(pc);
    this.#wire();
    this.#ports = mappedCandidates(this.#e.cfg.settings.upnp ? this.#e.desk.ports : undefined, (c) => this.#signal({ t: 'cand', c }));
    pc.onicecandidate = (ev) => { if (ev.candidate) { this.#signal({ t: 'cand', c: ev.candidate.toJSON() }); this.#ports.seen(ev.candidate); } };
    pc.onconnectionstatechange = () => {
      clearTimeout(this.#grace);
      if (pc.connectionState === 'connected') this.live = true;
      else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') this.#grace = setTimeout(() => this.end('网络中断', false), 25_000);
      else if (pc.connectionState === 'closed') this.end('已关闭');
      else if (!this.live) this.#grace = setTimeout(() => this.end('连接超时'), 40_000);
    };
    const vt = pc.addTransceiver('video', { direction: 'sendonly' });
    const at = pc.addTransceiver('audio', { direction: 'sendonly' });
    this.#video = vt.sender; this.#audio = at.sender;
    const d = this.#e.displays.find((x) => x.id === this.display), size = (d && { w: d.width, h: d.height }) ?? { w: 1920, h: 1080 };
    for (const from of [RTCRtpSender, RTCRtpReceiver]) { // which list is accepted depends on the Chromium version
      try { vt.setCodecPreferences(await preferredCodecs(size.w, size.h, from)); break; } catch {}
    }
    if (this.#done) return;
    await this.#source();
    await this.#offer(false);
  }

  async #offer(iceRestart: boolean): Promise<void> {
    await this.#pc.setLocalDescription(await this.#pc.createOffer({ iceRestart }));
    this.#signal({ t: 'sdp', type: 'offer', sdp: this.#pc.localDescription!.sdp });
  }

  #onSignal(raw: string): void {
    let m: Signal;
    // Anything that fails to decrypt was injected or altered on the way: stop trusting this link.
    try { m = this.#ch.open<Signal>(raw); } catch { this.end('信令校验失败'); return; }
    this.#jobs = this.#jobs.then(() => this.#handle(m)).catch((e) => console.error('signal', e));
  }

  async #handle(m: Signal): Promise<void> {
    if (this.#done) return;
    if (m.t === 'bye') return this.end('控制端已断开');
    if (!this.#pc) return;
    if (m.t === 'sdp' && m.type === 'answer') {
      await this.#pc.setRemoteDescription({ type: 'answer', sdp: boostStartBitrate(m.sdp, 4000) });
      for (const c of this.#cands.splice(0)) await this.#pc.addIceCandidate(c).catch(() => {});
      await this.#tune();
    } else if (m.t === 'cand' && m.c) {
      if (this.#pc.remoteDescription) await this.#pc.addIceCandidate(m.c).catch(() => {});
      else if (this.#cands.length < 100) this.#cands.push(m.c);
    } else if (m.t === 'restart') {
      if (this.#pc.signalingState !== 'stable') return;
      const iceServers = await this.#p.freshIceServers();
      if (this.#done) return;
      this.#pc.setConfiguration({ ...this.#pc.getConfiguration(), iceServers });
      await this.#offer(true);
    }
  }

  // ---------- media ----------

  async #source(): Promise<void> {
    const want = this.#e.cfg.feed ? FEED : this.display, prev = this.#held;
    let stream: MediaStream;
    try { stream = await this.#e.capture.acquire(want); }
    catch (e) { // a failed capture removes its own entry, so there is nothing to release
      note(`来访 无法采集屏幕：${(e as Error).name} ${(e as Error).message}`);
      this.send({ t: 'capture-error', message: `无法采集屏幕: ${(e as Error).message}` });
      return;
    }
    if (this.#done || (this.#e.cfg.feed ? FEED : this.display) !== want) { this.#e.capture.release(want); return; }
    if (prev) this.#e.capture.release(prev);
    this.#held = want;
    const old = [this.#track, this.#sound];
    this.#track = stream.getVideoTracks()[0].clone();
    this.#sound = stream.getAudioTracks()[0]?.clone() ?? null;
    if (this.#sound) this.#sound.contentHint = 'music';
    await this.#video.replaceTrack(this.#track);
    await this.#applySound();
    old.forEach((t) => t?.stop());
    await this.#tune();
  }

  async #applySound(): Promise<void> { await this.#audio.replaceTrack(this.#soundOn && this.perms.audio ? this.#sound : null); }

  async #tune(): Promise<void> {
    if (!this.#track || this.#done) return;
    const st = this.#track.getSettings(), v = this.#view;
    const d = this.#e.displays.find((x) => x.id === this.display); // generated tracks do not know their size
    const plan = planEncoding(v.quality, { w: st.width || d?.width || 1920, h: st.height || d?.height || 1080 }, v, v.fps);
    if (this.#track.contentHint !== plan.hint) this.#track.contentHint = plan.hint;
    const p = this.#video.getParameters();
    if (!p.encodings?.length) return; // not negotiated yet; called again after the answer
    p.degradationPreference = plan.degrade;
    Object.assign(p.encodings[0], { maxBitrate: Math.round(plan.maxBitrate), maxFramerate: plan.fps, scaleResolutionDownBy: plan.scale, priority: 'medium', networkPriority: 'high' });
    await this.#video.setParameters(p).catch(async () => {
      // An unsupported hint must not cost us the bitrate and scale settings.
      const q = this.#video.getParameters();
      Object.assign(q.encodings[0], { maxBitrate: Math.round(plan.maxBitrate), maxFramerate: plan.fps, scaleResolutionDownBy: plan.scale });
      await this.#video.setParameters(q).catch((e) => console.warn('setParameters', e));
    });
  }

  captureLost(display: string): void {
    if (this.#held !== display || this.#done || display === FEED) return;
    note('来访 屏幕采集中断，正在重试');
    this.#held = null;
    // Happens on resolution changes, display sleep and the lock screen: keep trying until it is back.
    const retry = async (n: number): Promise<void> => {
      if (this.#done || this.#held) return;
      await this.#source();
      if (!this.#held && n < 60) setTimeout(() => void retry(n + 1), 2000);
    };
    setTimeout(() => void retry(0), 500);
  }

  feedChanged(): void { note(`来访 画面改由${this.#e.cfg.feed ? '系统服务' : '普通方式'}采集`); if (this.#video) void this.#source(); }

  displaysChanged(): void {
    if (!this.#e.displays.some((d) => d.id === this.display)) {
      this.display = (this.#e.displays.find((d) => d.primary) ?? this.#e.displays[0])?.id ?? '';
      if (this.#video) void this.#source();
    }
    this.send({ t: 'displays', displays: this.#e.displays, display: this.display });
  }

  // ---------- control ----------

  syncPerms(): void {
    const next = this.#e.perms();
    if (JSON.stringify(next) === JSON.stringify(this.perms)) return;
    if (this.perms.control && !next.control) this.#e.desk.releaseInput(this.sid);
    this.perms = { ...next };
    if (this.#audio) void this.#applySound();
    this.send({ t: 'perms', perms: this.perms });
  }

  #wire(): void {
    const { ctl, input, move, file, image } = this.#dc, desk = this.#e.desk;
    ctl.onopen = () => {
      const secret = random(32);
      this.#e.resumes.set(this.rid, { secret, kind: this.kind, until: Number.MAX_SAFE_INTEGER });
      const s = this.#e.cfg.settings;
      this.send({
        t: 'info', resume: `${this.rid}.${b64(secret)}`, name: safeLabel(s.deviceName), platform: window.desk!.platform,
        displays: this.#e.displays, display: this.display, perms: this.perms, elevated: this.#e.cfg.elevated, cad: this.#e.cfg.cad, hide: this.mayHide,
      });
      if (this.#e.hidden && this.mayHide) this.send({ t: 'hidden', on: true });
    };
    ctl.onmessage = (e) => this.#onCtl(e.data);
    const onInput = (e: MessageEvent) => {
      if (!this.perms.control || this.#done) return;
      const m = parseInput(e.data);
      if (!m) return;
      if (m.t === 'm') { if (m.s <= this.#lastMove) return; this.#lastMove = m.s; }
      desk.input(this.sid, this.display, m);
    };
    input.onmessage = onInput; move.onmessage = onInput;
    this.images = new ImageLink(image, () => this.perms.clipboard && !this.#done, (d) => desk.setImage(d));
    this.#stopFiles = serveFiles(file, desk.fs, () => this.perms.files && !this.#done, (what) => desk.log({ event: 'connect', name: this.summary.name, ip: this.summary.ip, detail: what }));
  }

  #onCtl(raw: unknown): void {
    const m = parseToHost(raw), desk = this.#e.desk;
    if (!m || this.#done) return;
    switch (m.t) {
      case 'ping': this.send({ t: 'pong', n: m.n }); return;
      case 'view': this.#view = { quality: m.quality, fps: m.fps, w: m.maxW, h: m.maxH }; void this.#tune(); return;
      case 'display':
        if (m.id === this.display || !this.#e.displays.some((d) => d.id === m.id)) return;
        desk.releaseInput(this.sid);
        this.display = m.id;
        void this.#source().then(() => this.send({ t: 'displays', displays: this.#e.displays, display: this.display }));
        return;
      case 'clip': if (this.perms.clipboard) { desk.setClipboard(m.text); this.images?.forget(); } return;
      case 'hide': if (!m.on || this.mayHide) this.#e.hide(this.sid, m.on); return;
      case 'shortcut': if (this.perms.control) desk.shortcut(m.k); return;
      case 'audio': this.#soundOn = m.on; void this.#applySound(); return;
      case 'trust': void this.#trust(m.pub); return;
    }
  }

  /** The permanent password already grants lasting access; a temporary one must not silently become permanent. */
  async #trust(pub: string): Promise<void> {
    if (this.#asking) return;
    if (this.#p.guest || this.#e.cfg.machine) { this.send({ t: 'trust-denied' }); return; } // could not come back without a new code anyway
    try { unb64(pub, 65); } catch { return; }
    this.#asking = true;
    const { name, os } = this.summary;
    const ok = this.#e.cfg.trusted.includes(pub) || this.kind === 'perm' || await this.#e.desk.askTrust(name, os);
    this.#asking = false;
    if (this.#done) return;
    if (!ok) { this.send({ t: 'trust-denied' }); return; }
    this.pub = pub;
    this.#e.desk.trust({ pub, name, os });
    this.send({ t: 'trusted', hostPub: await this.#e.hostPub() });
  }

  end(reason: string, graceful = true): void {
    if (this.#done) return;
    this.#done = true; this.live = false;
    note(`来访 结束：${reason}`);
    clearTimeout(this.#grace);
    this.#signal({ t: 'bye', reason });
    this.send({ t: 'bye', reason });
    this.#stopFiles(); this.images?.stop(); this.#ports.stop();
    this.#track?.stop(); this.#sound?.stop();
    if (this.#held) this.#e.capture.release(this.#held);
    setTimeout(() => this.#p.close(graceful), 300);
    const pc = this.#pc;
    if (pc) { pc.onconnectionstatechange = null; setTimeout(() => pc.close(), 250); } // let the goodbye through
    this.#e.ended(this, graceful);
  }
}
