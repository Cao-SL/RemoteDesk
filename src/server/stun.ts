import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** STUN/TURN message codec (RFC 8489 / RFC 8656), IPv4 and IPv6 addresses. */
export const COOKIE = 0x2112a442;
export const Method = { Binding: 1, Allocate: 3, Refresh: 4, Send: 6, Data: 7, CreatePermission: 8, ChannelBind: 9 } as const;
export const Class = { Request: 0x000, Indication: 0x010, Success: 0x100, Error: 0x110 } as const;
export const Attr = {
  Username: 0x0006, MessageIntegrity: 0x0008, ErrorCode: 0x0009, ChannelNumber: 0x000c, Lifetime: 0x000d,
  XorPeerAddress: 0x0012, Data: 0x0013, Realm: 0x0014, Nonce: 0x0015, XorRelayedAddress: 0x0016,
  RequestedAddressFamily: 0x0017, RequestedTransport: 0x0019, XorMappedAddress: 0x0020, Software: 0x8022, Fingerprint: 0x8028,
} as const;

export interface Address { ip: string; port: number }
export interface StunMessage {
  method: number; cls: number; tid: Buffer;
  attrs: { type: number; value: Buffer }[];
  raw: Buffer;
  /** Byte offset of MESSAGE-INTEGRITY, or -1. Attributes after it are ignored, as the RFC requires. */
  miOffset: number;
}

export const isStun = (b: Buffer): boolean => b.length >= 20 && (b[0] & 0xc0) === 0 && b.readUInt32BE(4) === COOKIE;

export function decode(raw: Buffer): StunMessage | null {
  if (!isStun(raw)) return null;
  const len = raw.readUInt16BE(2);
  if (len % 4 || raw.length < 20 + len) return null;
  const type = raw.readUInt16BE(0);
  const m: StunMessage = { method: type & 0x3eef, cls: type & 0x110, tid: raw.subarray(8, 20), attrs: [], raw: raw.subarray(0, 20 + len), miOffset: -1 };
  let o = 20;
  while (o + 4 <= 20 + len) {
    const at = raw.readUInt16BE(o), al = raw.readUInt16BE(o + 2);
    if (o + 4 + al > 20 + len) return null;
    if (at === Attr.MessageIntegrity) { if (al !== 20) return null; m.miOffset = o; }
    if (m.miOffset < 0 || at === Attr.MessageIntegrity) m.attrs.push({ type: at, value: raw.subarray(o + 4, o + 4 + al) });
    o += 4 + al + ((4 - (al % 4)) % 4);
  }
  return m;
}

export const get = (m: StunMessage, type: number): Buffer | undefined => m.attrs.find((a) => a.type === type)?.value;

export const longTermKey = (user: string, realm: string, pass: string): Buffer =>
  createHash('md5').update(`${user}:${realm}:${pass}`).digest();

function integrity(upToMi: Buffer, key: Buffer): Buffer {
  const head = Buffer.from(upToMi);
  head.writeUInt16BE(upToMi.length - 20 + 24, 2);
  return createHmac('sha1', key).update(head).digest();
}

export function checkIntegrity(m: StunMessage, key: Buffer): boolean {
  if (m.miOffset < 0) return false;
  return timingSafeEqual(integrity(m.raw.subarray(0, m.miOffset), key), m.raw.subarray(m.miOffset + 4, m.miOffset + 24));
}

export function encode(method: number, cls: number, tid: Buffer, attrs: [number, Buffer][], key?: Buffer): Buffer {
  const parts: Buffer[] = [Buffer.alloc(20)];
  for (const [type, v] of attrs) {
    const h = Buffer.alloc(4);
    h.writeUInt16BE(type, 0); h.writeUInt16BE(v.length, 2);
    parts.push(h, v, Buffer.alloc((4 - (v.length % 4)) % 4));
  }
  let out = Buffer.concat(parts);
  out.writeUInt16BE(method | cls, 0); out.writeUInt16BE(out.length - 20, 2);
  out.writeUInt32BE(COOKIE, 4); tid.copy(out, 8);
  if (key) {
    const h = Buffer.alloc(4);
    h.writeUInt16BE(Attr.MessageIntegrity, 0); h.writeUInt16BE(20, 2);
    out = Buffer.concat([out, h, integrity(out, key)]);
    out.writeUInt16BE(out.length - 20, 2);
  }
  return out;
}

export function ipToBytes(ip: string): Buffer {
  if (ip.includes('.') && !ip.includes(':')) return Buffer.from(ip.split('.').map(Number));
  let s = ip.split('%')[0];
  const v4 = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) { const b = v4[2].split('.').map(Number); s = v4[1] + ((b[0] << 8) | b[1]).toString(16) + ':' + ((b[2] << 8) | b[3]).toString(16); }
  const [l, r] = s.split('::');
  const L = l ? l.split(':') : [], R = r ? r.split(':') : [];
  const words = r === undefined ? L : [...L, ...Array(8 - L.length - R.length).fill('0'), ...R];
  const out = Buffer.alloc(16);
  words.forEach((w, i) => out.writeUInt16BE(parseInt(w, 16), i * 2));
  return out;
}

function bytesToIp(b: Buffer): string {
  if (b.length === 4) return b.join('.');
  return Array.from({ length: 8 }, (_, i) => b.readUInt16BE(i * 2).toString(16)).join(':');
}

const mask = (tid: Buffer): Buffer => { const c = Buffer.alloc(4); c.writeUInt32BE(COOKIE); return Buffer.concat([c, tid]); };

export function xorAddress(a: Address, tid: Buffer): Buffer {
  const ip = ipToBytes(a.ip), k = mask(tid), out = Buffer.alloc(4 + ip.length);
  out[1] = ip.length === 4 ? 1 : 2;
  out.writeUInt16BE(a.port ^ (COOKIE >>> 16), 2);
  for (let i = 0; i < ip.length; i++) out[4 + i] = ip[i] ^ k[i];
  return out;
}

export function unxorAddress(v: Buffer, tid: Buffer): Address | null {
  if (v.length < 8) return null;
  const n = v[1] === 1 ? 4 : v[1] === 2 ? 16 : 0;
  if (!n || v.length !== 4 + n) return null;
  const k = mask(tid), ip = Buffer.alloc(n);
  for (let i = 0; i < n; i++) ip[i] = v[4 + i] ^ k[i];
  return { ip: bytesToIp(ip), port: v.readUInt16BE(2) ^ (COOKIE >>> 16) };
}

export function errorCode(code: number, reason: string): Buffer {
  return Buffer.concat([Buffer.from([0, 0, Math.floor(code / 100), code % 100]), Buffer.from(reason)]);
}
export const u32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
