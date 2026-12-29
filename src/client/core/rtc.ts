import type { Quality } from '../../shared/protocol.ts';

export interface Channels { ctl: RTCDataChannel; input: RTCDataChannel; move: RTCDataChannel; file: RTCDataChannel; image: RTCDataChannel }

/** Pre-negotiated channels: both sides create the same ids, so nothing depends on arrival order. */
export function openChannels(pc: RTCPeerConnection): Channels {
  const mk = (label: string, id: number, o: RTCDataChannelInit = {}) => {
    const c = pc.createDataChannel(label, { negotiated: true, id, ...o });
    c.binaryType = 'arraybuffer';
    return c;
  };
  return {
    ctl: mk('ctl', 0), input: mk('input', 1),
    // Pointer moves: a late one is worthless, so never retransmit and never block newer ones.
    move: mk('move', 2, { ordered: false, maxRetransmits: 0 }),
    file: mk('file', 3), image: mk('image', 4),
  };
}

export const sendJson = (c: RTCDataChannel, m: unknown): boolean => {
  if (c.readyState !== 'open') return false;
  try { c.send(JSON.stringify(m)); return true; } catch { return false; }
};

/** WebRTC starts at ~300 kbit/s and takes seconds to ramp up; a remote desktop should be sharp at once. */
export function boostStartBitrate(sdp: string, kbps: number): string {
  const sections = sdp.split(/(?=^m=)/m);
  return sections.map((s) => {
    if (!s.startsWith('m=video')) return s;
    const codecs = [...s.matchAll(/^a=rtpmap:(\d+) (VP8|VP9|H264|H265|AV1)\/90000/gim)].map((m) => m[1]);
    for (const pt of codecs) {
      const fmtp = new RegExp(`^a=fmtp:${pt} ([^\\r\\n]*)`, 'm');
      const extra = `x-google-start-bitrate=${kbps}`;
      if (fmtp.test(s)) s = s.replace(fmtp, (_l, p) => `a=fmtp:${pt} ${p};${extra}`);
      else s = s.replace(new RegExp(`^(a=rtpmap:${pt} [^\\r\\n]*)(\\r?\\n)`, 'm'), (_l, l, nl) => `${l}${nl}a=fmtp:${pt} ${extra}${nl}`);
    }
    return s;
  }).join('');
}

export interface PortMapper { map(ip: string, port: number): Promise<{ ip: string; port: number } | null>; unmap(ip: string, port: number): void }

/** For every local address of this computer, a second candidate through the port the router opened for it. */
export function mappedCandidates(m: PortMapper | undefined, send: (c: RTCIceCandidateInit) => void): { seen(c: RTCIceCandidate): void; stop(): void } {
  const used = new Set<string>();
  let over = false;
  return {
    seen(c) {
      const ip = c.address ?? '', port = c.port ?? 0, key = `${ip} ${port}`;
      if (!m || over || c.type !== 'host' || c.protocol !== 'udp' || !/^\d+(\.\d+){3}$/.test(ip) || used.has(key)) return;
      used.add(key);
      m.map(ip, port).then((ext) => {
        if (!ext || over) return;
        const j = c.toJSON();
        send({ ...j, candidate: j.candidate!.replace(/^candidate:\S+ (\d) udp \d+ \S+ \d+ typ host/, (_s, comp) => `candidate:9${used.size} ${comp} udp 1694498815 ${ext.ip} ${ext.port} typ srflx raddr ${ip} rport ${port}`) });
      }, () => {});
    },
    stop() { over = true; for (const k of used) { const [ip, port] = k.split(' '); m?.unmap(ip, Number(port)); } used.clear(); },
  };
}

export interface EncodePlan { maxBitrate: number; scale: number; fps: number; hint: 'motion' | 'detail'; degrade: RTCDegradationPreference }

export function planEncoding(q: Quality, src: { w: number; h: number }, view: { w: number; h: number }, fps: number): EncodePlan {
  const cap = q === 'smooth' ? { w: Math.min(view.w, 1920), h: Math.min(view.h, 1080) } : view;
  let scale = q === 'original' ? 1 : Math.max(1, Math.min(src.w / cap.w, src.h / cap.h));
  if (scale < 1.15) scale = 1; // resampling text by a few percent only blurs it
  const px = (src.w * src.h) / (scale * scale), ref = 1920 * 1080, k = Math.min(3, Math.max(0.5, px / ref));
  switch (q) {
    case 'smooth': return { maxBitrate: 3e6, scale, fps: Math.min(fps, 60), hint: 'detail', degrade: 'maintain-framerate' };
    case 'balanced': return { maxBitrate: 8e6 * k, scale, fps: Math.min(fps, 60), hint: 'detail', degrade: 'balanced' };
    case 'sharp': return { maxBitrate: 18e6 * k, scale, fps: Math.min(fps, 60), hint: 'detail', degrade: 'maintain-resolution' };
    case 'original': return { maxBitrate: 40e6 * k, scale: 1, fps, hint: 'detail', degrade: 'maintain-resolution' };
  }
}

/**
 * H.264 first, also in software: with screen content it recognises scrolling and keeps frames small. Measured against
 * VP9 over a path with 320 ms round trip (test/net/picture.ts): half the lag while scrolling, a fraction of the data per page.
 * Beyond 2560x1600 software H.264 is too slow, so VP9 takes over there.
 */
export async function preferredCodecs(w: number, h: number, from: { getCapabilities(kind: string): RTCRtpCapabilities | null }): Promise<RTCRtpCodec[]> {
  const all = from.getCapabilities('video')?.codecs ?? [];
  let hw = false;
  try {
    const i = await navigator.mediaCapabilities.encodingInfo({ type: 'webrtc', video: { contentType: 'video/H264', width: w, height: h, bitrate: 1e7, framerate: 60 } } as MediaEncodingConfiguration);
    hw = i.supported && i.powerEfficient;
  } catch {}
  const order = hw || w * h <= 2560 * 1600 ? ['video/h264', 'video/vp9', 'video/vp8', 'video/av1'] : ['video/vp9', 'video/h264', 'video/vp8', 'video/av1'];
  const rank = (c: RTCRtpCodec) => { const i = order.indexOf(c.mimeType.toLowerCase()); return i < 0 ? 99 : i; };
  return [...all].sort((a, b) => rank(a) - rank(b));
}
