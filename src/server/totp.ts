import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Time-based one-time codes as authenticator apps expect them (RFC 6238: SHA-1, 30 s, 6 digits). */
const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function newSecret(): string { return base32(randomBytes(20)); }
export function base32(b: Buffer): string {
  let bits = '', out = '';
  for (const x of b) bits += x.toString(2).padStart(8, '0');
  for (let i = 0; i < bits.length; i += 5) out += ABC[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}
function unbase32(s: string): Buffer {
  let bits = '';
  for (const c of s) bits += ABC.indexOf(c).toString(2).padStart(5, '0');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((x) => parseInt(x, 2)));
}
export function codeAt(secret: string, step: number): string {
  const t = Buffer.alloc(8); t.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', unbase32(secret)).update(t).digest(), o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
/** Returns the time step the code belongs to, or 0. Codes up to `used` were already accepted once and are refused. */
export function check(secret: string, code: unknown, now: number, used = 0): number {
  const c = String(code ?? '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return 0;
  const cur = Math.floor(now / 30_000);
  let hit = 0;
  for (const s of [cur - 1, cur, cur + 1]) if (timingSafeEqual(Buffer.from(codeAt(secret, s)), Buffer.from(c)) && s > used) hit = s;
  return hit;
}
