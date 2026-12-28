import { isIPv6 } from 'node:net';
import { ipToBytes } from './stun.ts';

/** Token bucket keyed by an arbitrary string; idle buckets are forgotten. */
export class RateLimiter {
  #b = new Map<string, { n: number; at: number }>();
  #cap: number; #perMs: number;
  constructor(capacity: number, perSeconds: number) {
    this.#cap = capacity; this.#perMs = capacity / (perSeconds * 1000);
    setInterval(() => this.sweep(), 60_000).unref();
  }
  take(key: string, cost = 1): boolean {
    const now = Date.now();
    const b = this.#b.get(key) ?? { n: this.#cap, at: now };
    b.n = Math.min(this.#cap, b.n + (now - b.at) * this.#perMs); b.at = now;
    this.#b.set(key, b);
    if (b.n < cost) return false;
    b.n -= cost;
    return true;
  }
  sweep(): void {
    const now = Date.now();
    for (const [k, b] of this.#b) if (b.n + (now - b.at) * this.#perMs >= this.#cap) this.#b.delete(k);
  }
}

export const plainIp = (ip: string): string => ip.replace(/^::ffff:(?=\d+\.)/i, '');

/** One IPv6 customer usually owns a whole /64, so limit on that rather than on single addresses. */
export function ipBucket(ip: string): string {
  const p = plainIp(ip);
  return isIPv6(p) ? ipToBytes(p).subarray(0, 8).toString('hex') : p;
}

const BLOCKED: [string, number][] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const toInt = (ip: string) => ipToBytes(ip).readUInt32BE(0);

/** Relaying into private ranges would let clients use the server to reach its internal network (SSRF). */
export function isPublicV4(ip: string): boolean {
  const n = toInt(ip);
  return !BLOCKED.some(([net, bits]) => (n >>> (32 - bits)) === (toInt(net) >>> (32 - bits)));
}
