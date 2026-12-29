import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';

const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;
export const validMacs = (l: unknown): string[] => (Array.isArray(l) ? [...new Set(l.map((m) => String(m).toLowerCase()))].filter((m) => MAC.test(m) && m !== '00:00:00:00:00:00').slice(0, 8) : []);

/** Hardware addresses this computer can be woken by. Virtual adapters are harmless here: nothing answers to them. */
export const ownMacs = (nets = networkInterfaces()): string[] => validMacs(Object.values(nets).flatMap((l) => (l ?? []).filter((i) => !i.internal && i.family === 'IPv4' && !i.address.startsWith('169.254.')).map((i) => i.mac)));

export function magicPacket(mac: string): Buffer { return Buffer.concat([Buffer.alloc(6, 0xff), ...Array<Buffer>(16).fill(Buffer.from(mac.replace(/:/g, ''), 'hex'))]); }
export function broadcastOf(ip: string, mask: string): string { const m = mask.split('.').map(Number); return ip.split('.').map((v, i) => (Number(v) | (~m[i] & 255))).join('.'); }

/** Asks sleeping computers on every network this one is part of to start. */
export function wake(macs: string[]): void {
  const packets = validMacs(macs).map(magicPacket);
  if (!packets.length) return;
  for (const i of Object.values(networkInterfaces()).flat()) {
    if (!i || i.internal || i.family !== 'IPv4') continue;
    const s = createSocket('udp4'), to = broadcastOf(i.address, i.netmask);
    s.on('error', (e) => { console.error('wake', e.message); try { s.close(); } catch {} });
    s.bind(0, i.address, () => {
      s.setBroadcast(true);
      for (let n = 0; n < 3; n++) setTimeout(() => { for (const p of packets) s.send(p, 9, to, () => {}); }, n * 300);
      setTimeout(() => { try { s.close(); } catch {} }, 1500);
    });
  }
}
