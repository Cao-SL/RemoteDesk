// Only releases signed by the publisher, for this product and newer than what runs, are accepted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { newer, openRelease } from '../src/shared/update.ts';

const make = () => { const k = generateKeyPairSync('ec', { namedCurve: 'P-256' }), j = k.publicKey.export({ format: 'jwk' }) as { x: string; y: string }; return { key: k.privateKey, pub: Buffer.concat([Buffer.from([4]), Buffer.from(j.x, 'base64url'), Buffer.from(j.y, 'base64url')]).toString('base64') }; };
const good = { product: 'suidesk-win', version: '2.0.0', file: 'SuiDesk-Setup-2.0.0.exe', size: 5, sha256: 'a'.repeat(64) };
const signed = (k: ReturnType<typeof make>, m: object) => { const manifest = JSON.stringify(m); return { manifest, sig: sign('sha256', Buffer.from(manifest), { key: k.key, dsaEncoding: 'ieee-p1363' }).toString('base64') }; };

test('signature and contents are both checked', async () => {
  const me = make(), other = make(), s = signed(me, good);
  assert.equal((await openRelease(s, me.pub)).version, '2.0.0');
  await assert.rejects(openRelease(s, other.pub)); await assert.rejects(openRelease({ ...s, manifest: s.manifest.replace('2.0.0', '2.0.1') }, me.pub));
  for (const bad of [{ product: 'other' }, { version: '2.0' }, { file: '..\\..\\evil.exe' }, { file: 'SuiDesk-Setup-2.0.0.exe/../x' }, { sha256: 'zz' }, { size: 0 }]) await assert.rejects(openRelease(signed(me, { ...good, ...bad }), me.pub), JSON.stringify(bad));
});
test('versions are compared as numbers', () => {
  assert.ok(newer('1.10.0', '1.9.9')); assert.ok(newer('2.0.0', '1.99.99'));
  for (const [a, b] of [['1.2.0', '1.2.0'], ['1.2.0', '1.2.1'], ['1.9.0', '1.10.0']]) assert.ok(!newer(a, b));
});
