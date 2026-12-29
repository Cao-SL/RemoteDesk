/** Short lines about what the connection does, for the diagnostic report. Never put passwords, keys, addresses or message contents in here. */
const own: string[] = [];
const stamp = (t = new Date()) => `${t.getMonth() + 1}-${t.getDate()} ${t.toTimeString().slice(0, 8)}`;

export function note(text: string): void {
  if (typeof window === 'undefined') return;
  if (window.desk) { window.desk.note?.(text); return; } // kept by the main process
  own.push(`${stamp()} ${text}`);
  if (own.length > 1500) own.shift();
}
/** What a browser has noted since the page was opened. */
export const noted = (): readonly string[] => own;

type Rec = Record<string, any>;
export interface Look { text: string; state: Rec }

const kind = (c?: Rec): string => {
  if (!c) return '?';
  const a = String(c.address ?? c.ip ?? '');
  return `${c.candidateType}/${c.relayProtocol ?? c.protocol ?? '?'}${a.includes(':') ? ' v6' : /^\d+(\.\d+){3}$/.test(a) ? ' v4' : ''}`;
};
const count = (l: string[]): string => Object.entries(l.reduce<Record<string, number>>((n, k) => { n[k] = (n[k] ?? 0) + 1; return n; }, {})).map(([k, n]) => `${k}×${n}`).join(' ') || '无';

/** Only the fields named here are read: the records themselves hold full addresses and the names used to log in to the relay. */
export function describe(all: Rec[], prev: Rec = {}): Look {
  const by = (id?: string) => all.find((r) => r.id === id), get = (type: string, k?: string) => all.find((r) => r.type === type && (!k || r.kind === k));
  const now = Number(get('transport')?.timestamp ?? all[0]?.timestamp ?? 0), dt = prev.now ? Math.max(0.001, (now - prev.now) / 1000) : 0;
  const state: Rec = { now }, out: string[] = [];
  /** Growth of a counter since the last look. */
  const d = (name: string, v: unknown) => { const n = Number(v ?? 0); state[name] = n; return prev.now ? Math.max(0, n - (prev[name] ?? 0)) : 0; };
  const avg = (name: string, sum: unknown, name2: string, n: unknown) => { const a = d(name, sum), b = d(name2, n); return b ? `${((a / b) * 1000).toFixed(1)}ms` : '-'; };
  const pair = by(get('transport')?.selectedCandidatePairId) ?? all.find((r) => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded');
  if (pair) {
    const l = by(pair.localCandidateId), r = by(pair.remoteCandidateId);
    const got = d('recv', pair.bytesReceived), sent = d('sent', pair.bytesSent);
    out.push(`线路 ${l?.candidateType === 'relay' || r?.candidateType === 'relay' ? '中转' : '直连'} (本机 ${kind(l)}${l?.networkType ? ` ${l.networkType}` : ''}, 对方 ${kind(r)})`, `延迟 ${Math.round((pair.currentRoundTripTime ?? 0) * 1000)}ms`);
    if (dt) out.push(`收 ${(got * 8 / 1e6 / dt).toFixed(2)}Mbps 发 ${(sent * 8 / 1e6 / dt).toFixed(2)}Mbps`);
    if (pair.availableOutgoingBitrate) out.push(`可用上行 ${(pair.availableOutgoingBitrate / 1e6).toFixed(1)}Mbps`);
  }
  const v = get('inbound-rtp', 'video'), o = get('outbound-rtp', 'video'), codec = (r: Rec) => String(by(r.codecId)?.mimeType ?? '?').replace('video/', '');
  if (v) {
    const lost = d('lost', v.packetsLost), recv = d('pkts', v.packetsReceived);
    out.push(`画面 ${v.frameWidth ?? 0}×${v.frameHeight ?? 0} ${codec(v)} ${Math.round(v.framesPerSecond ?? 0)}fps`, `丢包 ${(lost + recv ? (lost / (lost + recv)) * 100 : 0).toFixed(1)}%`, `抖动 ${Math.round((v.jitter ?? 0) * 1000)}ms`,
      `缓冲 ${avg('jb', v.jitterBufferDelay, 'jbn', v.jitterBufferEmittedCount)}`, `解码 ${avg('dec', v.totalDecodeTime, 'decn', v.framesDecoded)} ${v.decoderImplementation ?? '?'}${v.powerEfficientDecoder ? ' 硬解' : ''}`,
      `丢帧 ${d('drop', v.framesDropped)} 卡顿 ${d('frz', v.freezeCount)}`);
  }
  if (o) {
    const src = by(o.mediaSourceId) ?? get('media-source', 'video'), far = by(o.remoteId) ?? get('remote-inbound-rtp', 'video');
    out.push(`采集 ${src?.width ?? 0}×${src?.height ?? 0} ${Math.round(src?.framesPerSecond ?? 0)}fps`, `发送 ${o.frameWidth ?? 0}×${o.frameHeight ?? 0} ${codec(o)} ${Math.round(o.framesPerSecond ?? 0)}fps`,
      `编码 ${avg('enc', o.totalEncodeTime, 'encn', o.framesEncoded)} ${o.encoderImplementation ?? '?'}${o.powerEfficientEncoder ? ' 硬编' : ''}`, `受限于 ${o.qualityLimitationReason ?? '?'}`,
      `对方丢包 ${((far?.fractionLost ?? 0) * 100).toFixed(1)}%`, `重传 ${d('rtx', o.retransmittedPacketsSent)}`);
  }
  return { text: out.join('，'), state };
}

/** Which ways were tried when no connection came about. */
export const describePaths = (all: Rec[]): string =>
  `本机候选 ${count(all.filter((r) => r.type === 'local-candidate').map(kind))}；对方候选 ${count(all.filter((r) => r.type === 'remote-candidate').map(kind))}；尝试 ${count(all.filter((r) => r.type === 'candidate-pair').map((r) => String(r.state)))}`;

const EVERY = 15_000;
/** Follows a peer connection until it is closed. It only listens and reads statistics, so it cannot influence the connection. */
export function watchLink(pc: RTCPeerConnection, who: string): void {
  const began = Date.now(), say = (t: string) => note(`${who} ${t}`), stats = async () => [...(await pc.getStats()).values()] as Rec[];
  let prev: Rec | undefined, timer: ReturnType<typeof setInterval> | undefined;
  const look = async () => {
    if (pc.connectionState === 'closed') { clearInterval(timer); return; }
    if (pc.connectionState !== 'connected') return;
    try { const l = describe(await stats(), prev); prev = l.state; if (l.text) say(l.text); } catch {}
  };
  const seen = new Set<string>();
  pc.addEventListener('icecandidateerror', (e) => {
    // `url` names the server, `address` this computer: only the kind of server is of interest.
    const x = `${String(e.url).split(':')[0]} 服务器没有成功：${e.errorCode} ${e.errorText}`;
    if (!seen.has(x) && seen.size < 10) { seen.add(x); say(x); }
  });
  pc.addEventListener('iceconnectionstatechange', () => {
    say(`ICE ${pc.iceConnectionState}（${((Date.now() - began) / 1000).toFixed(1)} 秒）`);
    if (pc.iceConnectionState === 'failed') void stats().then((a) => say(describePaths(a)), () => {});
  });
  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState !== 'connected' || timer) return;
    void look(); setTimeout(() => void look(), 3000);
    timer = setInterval(() => void look(), EVERY);
  });
}
