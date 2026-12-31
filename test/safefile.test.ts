// Damaged files, full disks and hanging windows, without any network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Watch } from '../src/desktop/watch.ts';
import { Accounts } from '../src/server/accounts.ts';
import { Audit } from '../src/server/audit.ts';
import { Backups } from '../src/server/backup.ts';
import { DeviceStore } from '../src/server/devices.ts';
import { Saved } from '../src/server/saved.ts';
import { decode, get, unxorAddress } from '../src/server/stun.ts';
import { readEither, writeTwice } from '../src/shared/safefile.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'suidesk-safe-')), LIM = { label: '', expires: 0, maxDevices: 0, quota: 0, disabled: false };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms)), zeros = Buffer.alloc(300);

test('two copies: either one is enough', () => {
  const f = join(dir(), 'x.json');
  assert.equal(readEither(f, JSON.parse), null);
  writeTwice(f, '{"a":1}'); writeTwice(f, '{"a":2}');
  assert.deepEqual(readEither(f, JSON.parse), { data: { a: 2 }, from: f });
  for (const bad of [zeros, Buffer.from(''), Buffer.from('{"a":')]) { writeFileSync(f, bad); assert.deepEqual(readEither(f, JSON.parse), { data: { a: 2 }, from: f + '.bak' }, 'the second copy is not older'); }
  writeFileSync(f + '.bak', zeros); assert.equal(readEither(f, JSON.parse), null);
  assert.ok(!existsSync(f + '.tmp'));
  if (process.platform !== 'win32') { writeTwice(f, '{}'); for (const x of [f, f + '.bak']) assert.equal(statSync(x).mode & 0o777, 0o600); }
});

test('a disk that takes nothing does not end the service, and nothing is lost', async () => {
  const d = dir(), f = join(d, 'x.json'), said: string[] = []; let v = 1;
  const s = new Saved(f, () => String(v), (m) => said.push(m), 40);
  assert.equal(s.flush(), true);
  mkdirSync(f + '.tmp'); v = 2;
  s.soon(5); await wait(200);
  assert.equal(readFileSync(f, 'utf8'), '1'); assert.equal(said.length, 1, 'said once, not at every try'); assert.equal(s.flush(), false);
  rmSync(f + '.tmp', { recursive: true }); await wait(200);
  assert.equal(readFileSync(f, 'utf8'), '2'); assert.equal(said.length, 2);
});
test('accounts and devices go on without a disk', async () => {
  const d = dir(), said: string[] = [], a = new Accounts(join(d, 'accounts.json'), Date.now, (m) => said.push(m)), s = new DeviceStore(join(d, 'devices.json'), (m) => said.push(m));
  mkdirSync(join(d, 'accounts.json.tmp')); mkdirSync(join(d, 'devices.json.tmp'));
  a.add('ann', LIM); await wait(400); const code = s.touch('key'); assert.equal(s.flush(), false);
  assert.ok(a.named('ann')); assert.equal(s.touch('key'), code); assert.equal(said.length, 2);
  assert.throws(() => new Backups(d, join(d, 'b'), () => { if (!a.flush()) throw new Error('disk'); }).save(), /disk/, 'no backup of old data that looks like a new one');
});

test('damaged data is repaired before the start', () => {
  const d = dir(), acc = join(d, 'accounts.json'), dev = join(d, 'devices.json'), b = new Backups(d, join(d, 'backups'), () => {});
  assert.deepEqual(b.repair(), [], 'nothing there yet');
  const a = new Accounts(acc); a.add('ann', LIM); a.flush(); writeTwice(dev, '{"k":{"id":"123456789","seen":1}}');
  assert.deepEqual(b.repair(), []);
  b.save(Date.now() - 86_400_000);
  a.add('bob', LIM); a.flush();
  writeFileSync(acc, zeros);
  assert.throws(() => new Accounts(acc));
  assert.deepEqual(b.repair(), [{ file: 'accounts.json', from: acc + '.bak' }]);
  assert.ok(new Accounts(acc).named('bob'), 'the second copy has everything'); assert.equal(readFileSync(acc + '.damaged').length, 300);
  rmSync(acc); assert.equal(b.repair().length, 1); assert.ok(new Accounts(acc).named('bob'));
  // Both gone: yesterday's backup, and not a damaged newer one.
  writeFileSync(acc, '{"users":1}'); writeFileSync(acc + '.bak', zeros); writeFileSync(dev, ''); rmSync(dev + '.bak'); b.save();
  const done = b.repair(); assert.equal(done.length, 2); assert.ok(done.every((x) => /suidesk-\d{4}/.test(x.from)));
  assert.ok(new Accounts(acc).named('ann')); assert.equal(new Accounts(acc).named('bob'), undefined); assert.match(readFileSync(dev, 'utf8'), /123456789/);
  assert.deepEqual(b.repair(), []);
  rmSync(join(d, 'backups'), { recursive: true }); writeFileSync(acc, zeros); writeFileSync(acc + '.bak', zeros);
  assert.throws(() => b.repair(), /已损坏/, 'never starts empty instead');
});

test('half a line in the record does not swallow the next entry', () => {
  const d = dir(), a = new Audit(d); a.add({ op: 'add', who: 'admin', target: 'one' }, true);
  writeFileSync(join(d, Audit.FILE), readFileSync(join(d, Audit.FILE), 'utf8') + '{"at":123,"op":"ad');
  const b = new Audit(d); b.add({ op: 'add', who: 'admin', target: 'two' }, true); b.add({ op: 'add', who: 'admin', target: 'three' }, true);
  assert.deepEqual(b.list(undefined, '').list.map((e) => e.target), ['three', 'two', 'one']);
});

test('a window that stops reporting is noticed once, sleep is not', () => {
  let hung = 0; const w = new Watch(60_000, () => hung++);
  for (let i = 0; i < 100; i++) { w.tick(5000); w.alive(); }
  assert.equal(hung, 0);
  for (let i = 0; i < 11; i++) w.tick(5000);
  assert.equal(hung, 0); w.tick(5000); assert.equal(hung, 1); w.tick(5000); assert.equal(hung, 1, 'the new one gets its time too');
});

test('packets made of anything are survived', () => {
  const tid = randomBytes(12);
  for (let i = 0; i < 60_000; i++) {
    const b = randomBytes(20 + (i % 60)); b[0] &= 0x3f; b.writeUInt32BE(0x2112a442, 4);
    if (i % 3) { b.writeUInt16BE((b.length - 20) & ~3, 2); if (b.length >= 24) { b.writeUInt16BE([0x12, 0x20, 0x08, 0x0d, 0x0c][i % 5], 20); b.writeUInt16BE((b.length - 24) & 0x1f, 22); } }
    const m = decode(b);
    if (m) for (const a of m.attrs) { get(m, a.type); unxorAddress(a.value, tid); }
  }
});
