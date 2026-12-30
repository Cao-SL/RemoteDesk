// Backups and one-time codes, without any network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Accounts, OpError } from '../src/server/accounts.ts';
import { Audit } from '../src/server/audit.ts';
import { Backups } from '../src/server/backup.ts';
import { Failures } from '../src/server/failures.ts';
import { base32, check, codeAt } from '../src/server/totp.ts';

const LIM = { label: '', expires: 0, maxDevices: 0, quota: 0, disabled: false }, phone = { name: 'P', os: 'iPhone', kind: 'web' as const };
const fails = (p: Promise<unknown>, code: string) => assert.rejects(p, (e) => e instanceof OpError && e.code === code);

test('codes match RFC 6238 and work once', () => {
  const s = base32(Buffer.from('12345678901234567890'));
  for (const [t, c] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']] as const) assert.equal(codeAt(s, Math.floor(t / 30)), c);
  const now = 1234567890_000, step = check(s, '005 924', now);
  assert.ok(step);
  assert.equal(check(s, '005924', now, step), 0, 'replay');
  assert.equal(check(s, '005924', now + 120_000), 0, 'too old');
  for (const bad of ['', '12345', 'abcdef', null, undefined, {}, '1234567']) assert.equal(check(s, bad, now), 0);
});

test('two-step verification guards new logins', async () => {
  const clock = { t: Date.now() }, a = new Accounts(join(mkdtempSync(join(tmpdir(), 'suidesk-2fa-')), 'accounts.json'), () => clock.t), u = a.add('ann', LIM);
  const code = (s: string) => { clock.t += 60_000; return codeAt(s, Math.floor(clock.t / 30_000)); };
  const { token } = await a.claim(a.invite(u), 'goodpass12', phone);
  await fails(a.totpBegin(u, 'wrong'), 'bad-login');
  const s = await a.totpBegin(u, 'goodpass12');
  await a.login('ann', 'goodpass12', phone); // not confirmed yet, so it must not lock anyone out
  assert.throws(() => a.totpConfirm(u, '000000x'), OpError);
  const first = code(s);
  a.totpConfirm(u, first);
  assert.equal(a.me(u, '').totp, true);
  await fails(a.totpBegin(u, 'goodpass12'), 'exists'); // a stolen login cannot swap the secret
  await fails(a.login('ann', 'goodpass12', phone), 'code');
  await fails(a.login('ann', 'goodpass12', phone, first), 'bad-code');
  await fails(a.login('ann', 'wrong pass', phone, code(s)), 'bad-login');
  await a.login('ann', 'goodpass12', phone, code(s));
  assert.ok(a.auth(token), 'signed-in devices stay');
  await fails(a.totpEnd(u, 'goodpass12', ''), 'code');
  await a.totpEnd(u, 'goodpass12', code(s));
  await a.login('ann', 'goodpass12', phone);
  a.totpConfirm(u, code(await a.totpBegin(u, 'goodpass12')));
  await a.claim(a.invite(u), 'another pass 1', phone);
  await a.login('ann', 'another pass 1', phone); // reset link also recovers from a lost phone
});

test('backup, retention and restore', () => {
  const dir = mkdtempSync(join(tmpdir(), 'suidesk-bak-')), at = join(dir, 'backups'), acc = join(dir, 'accounts.json');
  let flushed = 0;
  const b = new Backups(dir, at, () => { flushed++; });
  assert.equal(b.last(), 0);
  writeFileSync(acc, '{"users":[1],"devices":[]}'); writeFileSync(join(dir, 'turn-secret'), 'k');
  const t0 = Date.UTC(2025, 0, 1, 12);
  for (let i = 0; i < 40; i++) b.save(t0 + i * 86_400_000);
  assert.equal(b.list().length, 30); assert.equal(b.last(), t0 + 39 * 86_400_000); assert.ok(flushed >= 40);
  writeFileSync(acc, '{"users":[2],"devices":[]}');
  b.restore('latest');
  assert.equal(readFileSync(acc, 'utf8'), '{"users":[1],"devices":[]}');
  assert.ok(b.list().some((f) => readFileSync(join(at, f), 'utf8').includes('[2]')), 'replaced data was kept');
  rmSync(acc); writeFileSync(join(dir, 'bad.json'), '{"suidesk":1,"files":{}}');
  assert.throws(() => b.restore(join(dir, 'bad.json'))); assert.ok(!existsSync(acc));
});

test('the record of what was done only grows, and survives restarts, crashes and restoring', () => {
  const dir = mkdtempSync(join(tmpdir(), 'suidesk-audit-')), file = join(dir, Audit.FILE), clock = { t: 1000 }, mk = () => new Audit(dir, () => clock.t);
  let a = mk();
  assert.deepEqual(a.list(undefined, ''), { list: [], more: false });
  for (let i = 0; i < 120; i++) a.add({ op: 'edit', who: 'admin', ip: '203.0.113.9', target: `u${i}` }, true); // all within the same millisecond
  a = mk(); clock.t = 500; a.add({ op: 'remove', who: 'admin', target: 'last' }, true); // the clock was set back
  const one = a.list(undefined, ''), two = a.list(one.list.at(-1)!.at, ''), three = a.list(two.list.at(-1)!.at, '');
  assert.equal(one.list[0].target, 'last'); assert.deepEqual([one.list.length, one.more, two.list.length, two.more, three.list.length, three.more], [50, true, 50, true, 21, false]);
  assert.equal(new Set([...one.list, ...two.list, ...three.list].map((e) => e.target)).size, 121, 'no entry twice, none missing');
  assert.deepEqual(a.list(undefined, ' U77 ').list.map((e) => e.target), ['u77']); assert.equal(a.list('x', {}).list.length, 0); assert.ok(!('a' in one.list[0]));
  writeFileSync(file, readFileSync(file, 'utf8') + '{"at":99999,"op":"ed\n'); assert.equal(mk().list(undefined, '').list[0].target, 'last');

  writeFileSync(join(dir, 'accounts.json'), '{"users":[],"devices":[]}');
  const b = new Backups(dir, join(dir, 'backups'), () => {}); b.save();
  a.add({ op: 'add', who: 'admin', target: 'after the backup' }, true);
  b.restore('latest'); assert.equal(mk().list(undefined, 'after').list.length, 1, 'restoring does not wipe what came later');
  const saved = join(dir, 'backups', b.list()[0]); rmSync(file); b.restore(saved); assert.equal(mk().list(undefined, 'last').list.length, 1, 'but brings it back when it is gone');
});
test('a customer cannot push the administrator out of the record', () => {
  const a = new Audit(mkdtempSync(join(tmpdir(), 'suidesk-audit-')), Date.now, 20_000, 100);
  a.add({ op: 'remove', who: 'admin', target: 'gone' }, true);
  for (let i = 0; i < 1500; i++) a.add({ op: 'device', who: 'bob', item: `pc ${i}` }, false);
  assert.equal(a.list(undefined, 'gone').list.length, 1); assert.equal(a.list(undefined, '').list[0].item, 'pc 1499');
});

test('failed sign-ins are counted, not listed one by one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'suidesk-fail-')), clock = { t: Date.now() }, a = new Audit(dir, () => clock.t), f = new Failures(a, assert.fail, () => clock.t), all = () => a.list(undefined, '', true).list;
  a.add({ op: 'add', who: 'admin', target: 'ann' }, true);
  for (let i = 0; i < 15; i++) f.add({ reason: 'password', target: 'ann', ip: '203.0.113.9', device: 'x' });
  assert.deepEqual(all().map((e) => [e.op, e.target, e.reason, e.more]), [['login-failed', 'ann', 'password', undefined]], 'the first one shows at once');
  f.add({ reason: 'code', target: 'ann', ip: '203.0.113.9', device: 'x' });
  f.flush(); f.flush();
  assert.deepEqual(all().map((e) => [e.reason, e.more]), [['password', 14], ['code', undefined], ['password', undefined]]);
  assert.equal(f.recent, 16); assert.equal(new Failures(a, assert.fail, () => clock.t).recent, 16, 'still known after a restart');
  for (let i = 0; i < 5000; i++) f.add({ reason: 'unknown', ip: `198.18.${i >> 8}.${i & 255}`, device: 'x' });
  f.flush();
  assert.ok(readFileSync(join(dir, Audit.FILE), 'utf8').split('\n').length < 110, 'an attack from everywhere stays small'); assert.equal(all()[0].reason, 'many'); assert.equal(f.recent, 5016);
  clock.t += 25 * 3600_000; assert.equal(f.recent, 0);
});
test('strangers cannot push anybody out of the record', () => {
  const a = new Audit(mkdtempSync(join(tmpdir(), 'suidesk-fail-')), Date.now, 20_000, 100);
  a.add({ op: 'remove', who: 'admin', target: 'gone' }, true); a.add({ op: 'device', who: 'bob', item: 'old pc' }, false);
  for (let i = 0; i < 1500; i++) a.add({ op: 'login-failed', who: '', ip: `n${i}`, reason: 'unknown' }, false);
  assert.equal(a.list(undefined, 'gone').list.length, 1); assert.equal(a.list(undefined, 'old pc').list.length, 1); assert.equal(a.list(undefined, '').list[0].ip, 'n1499');
  for (let i = 0; i < 1500; i++) a.add({ op: 'device', who: 'bob', item: `pc ${i}` }, false);
  assert.ok(a.failed(0).length > 0, 'nor the other way round');
});
