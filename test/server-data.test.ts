// Backups and one-time codes, without any network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Accounts, OpError } from '../src/server/accounts.ts';
import { Backups } from '../src/server/backup.ts';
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
