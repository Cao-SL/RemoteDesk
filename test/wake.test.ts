// Wake-up packets and pictures from the other side. No network involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { broadcastOf, magicPacket, ownMacs, validMacs } from '../src/desktop/wake.ts';
import { pngSize } from '../src/client/core/images.ts';

test('wake-up packet', () => {
  const p = magicPacket('01:23:45:67:89:ab');
  assert.equal(p.length, 102);
  assert.equal(p.toString('hex'), 'ffffffffffff' + '0123456789ab'.repeat(16));
  assert.equal(broadcastOf('192.168.5.77', '255.255.254.0'), '192.168.5.255'); assert.equal(broadcastOf('10.1.2.3', '255.0.0.0'), '10.255.255.255');
});
test('only real addresses count', () => {
  assert.deepEqual(validMacs(['AA:BB:CC:DD:EE:FF', 'aa:bb:cc:dd:ee:ff', '00:00:00:00:00:00', 'x', null, 'aa:bb:cc:dd:ee', 7]), ['aa:bb:cc:dd:ee:ff']);
  assert.deepEqual(validMacs('aa:bb:cc:dd:ee:ff'), []); assert.equal(validMacs(Array.from({ length: 50 }, (_, i) => `aa:bb:cc:dd:ee:${String(i).padStart(2, '0')}`)).length, 8);
  const nic = (address: string, mac: string, internal = false, family = 'IPv4') => ({ address, mac, internal, family, netmask: '255.255.255.0', cidr: null }) as any;
  assert.deepEqual(ownMacs({ a: [nic('192.168.1.2', '02:00:00:00:00:01'), nic('fe80::1', '02:00:00:00:00:01', false, 'IPv6')], b: [nic('127.0.0.1', '02:00:00:00:00:02', true)], c: [nic('169.254.3.4', '02:00:00:00:00:03')] }), ['02:00:00:00:00:01']);
});
test('pictures that would fill the memory are refused before unpacking', () => {
  const png = (w: number, h: number) => { const b = Buffer.alloc(60); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]).copy(b); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); deflateSync(Buffer.alloc(1)).copy(b, 40); return new Uint8Array(b); };
  assert.deepEqual(pngSize(png(3840, 2160)), { w: 3840, h: 2160 });
  for (const [w, h] of [[0, 5], [16000, 16000], [100000, 1], [4294967295, 4294967295]]) assert.equal(pngSize(png(w, h)), null, `${w}x${h}`);
  assert.equal(pngSize(new Uint8Array(100)), null); assert.equal(pngSize(png(5, 5).subarray(0, 20)), null);
});
