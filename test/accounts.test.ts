// Account rules without any network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Accounts, createSetup, OpError } from '../src/server/accounts.ts';
import type { Limits, NewDevice } from '../src/shared/account.ts';

const LIM: Limits = { label: '', expires: 0, maxDevices: 0, quota: 0, disabled: false };
const pc = (name = 'PC'): NewDevice => ({ name, os: 'win32', kind: 'desktop' }), phone: NewDevice = { name: 'Phone', os: 'iPhone', kind: 'web' };
const fails = (p: Promise<unknown> | (() => unknown), code: string) => (typeof p === 'function'
  ? assert.throws(p, (e) => e instanceof OpError && e.code === code) : assert.rejects(p, (e) => e instanceof OpError && e.code === code));
function make() {
  const dir = mkdtempSync(join(tmpdir(), 'suidesk-acc-')), file = join(dir, 'accounts.json'), clock = { t: Date.now() };
  return { dir, file, clock, open: () => new Accounts(file, () => clock.t) };
}

test('setup link creates the administrator once and resets a forgotten password', async () => {
  const w = make(), a = w.open();
  assert.equal(a.hasAdmin, false);
  const link = createSetup(w.dir);
  await fails(a.claim(link, 'short', phone), 'invalid'); // does not use it up
  const both = await Promise.allSettled([a.claim(link, 'admin pass 1', phone), a.claim(link, 'attacker 99x', phone)]);
  assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1, 'one winner');
  assert.equal(a.users().length, 1); assert.ok(a.hasAdmin);
  await fails(a.claim(link, 'admin pass 2', phone), 'invite');
  await a.claim(createSetup(w.dir), 'admin pass 3', phone);
  assert.equal(a.users().length, 1);
  await a.login('ADMIN ', 'admin pass 3', phone);
  await fails(a.login('admin', 'admin pass 1', phone), 'bad-login');
  const late = createSetup(w.dir); w.clock.t += 25 * 3600_000;
  await fails(a.claim(late, 'admin pass 4', phone), 'invite');
});

test('invitation, login, token, restart', async () => {
  const w = make(), a = w.open(), u = a.add('张三', LIM), first = a.invite(u), second = a.invite(u);
  await fails(a.login('张三', '', phone), 'bad-login');
  await fails(a.claim(first, 'goodpass12', phone), 'invite'); // replaced by the second
  const { token } = await a.claim(second, 'goodpass12', pc());
  assert.equal(a.auth(token)?.user.id, u.id);
  for (const bad of ['', 'x', token + 'x', token.split('.')[0], `${token.split('.')[0]}.`, undefined, null, {}]) assert.equal(a.auth(bad), null);
  await fails(a.login('张三', 'wrong pass', phone), 'bad-login'); await fails(a.login('nobody', 'goodpass12', phone), 'bad-login');
  a.flush();
  const raw = readFileSync(w.file, 'utf8');
  for (const s of ['goodpass12', token, token.split('.')[1], second]) assert.ok(!raw.includes(s), 'no usable secret on disk');
  assert.equal(w.open().auth(token)?.user.name, '张三');
});

test('names and limits are checked', () => {
  const a = make().open();
  a.add('Alice', LIM);
  fails(() => a.add('ALICE', LIM), 'exists');
  for (const n of ['', 'a', 'a b', '<b>x', '-ab', 'x'.repeat(41), null]) fails(() => a.add(n, LIM), 'invalid');
  for (const l of [{ quota: -1 }, { quota: NaN }, { maxDevices: 1.5 }, { expires: '1' }, { disabled: 1 }]) fails(() => a.add('bob', { ...LIM, ...l } as any), 'invalid');
});

test('computer limit, expiry, disabling, administrator protection', async () => {
  const w = make(), a = w.open(), u = a.add('shop', { ...LIM, maxDevices: 2, expires: w.clock.t + 1000 });
  const one = await a.claim(a.invite(u), 'goodpass12', pc('one')); await a.login('shop', 'goodpass12', pc('two'));
  await fails(a.login('shop', 'goodpass12', pc('three')), 'device-limit');
  await a.login('shop', 'goodpass12', phone);
  a.removeDevice(a.auth(one.token)!.device.id); assert.equal(a.auth(one.token), null);
  await a.login('shop', 'goodpass12', pc('three'));
  w.clock.t += 2000; assert.ok(a.blocked(u)); await fails(a.login('shop', 'goodpass12', phone), 'disabled');
  a.edit(u, LIM); assert.ok(!a.blocked(u)); a.edit(u, { ...LIM, disabled: true }); await fails(a.login('shop', 'goodpass12', phone), 'disabled');
  const { user: admin } = await a.claim(createSetup(w.dir), 'admin pass 1', phone);
  fails(() => a.edit(admin, { ...LIM, disabled: true }), 'forbidden'); fails(() => a.edit(admin, { ...LIM, expires: 1 }), 'forbidden'); fails(() => a.remove(admin), 'forbidden');
  a.remove(u); assert.equal(a.devices(u.id).length, 0);
});

test('one entry per computer; idle browsers are forgotten', async () => {
  const w = make(), a = w.open(), u = a.add('home', LIM);
  const x = await a.claim(a.invite(u), 'goodpass12', pc()), y = await a.login('home', 'goodpass12', pc());
  a.bind(a.auth(x.token)!.device, '123456789'); assert.equal(a.bind(a.auth(y.token)!.device, '123456789').length, 1);
  assert.equal(a.auth(x.token), null);
  const web = await a.login('home', 'goodpass12', phone); w.clock.t += 61 * 86_400_000; a.prune();
  assert.equal(a.auth(web.token), null); assert.ok(a.auth(y.token));
  for (let i = 0; i < 22; i++) { w.clock.t++; await a.login('home', 'goodpass12', phone); }
  assert.equal(a.devices(u.id).filter((d) => d.kind === 'web').length, 20);
});

test('monthly relay allowance', () => {
  const w = make(); w.clock.t = new Date(2026, 11, 31, 12).getTime();
  const a = w.open(), u = a.add('relay', { ...LIM, quota: 1000 });
  assert.equal(a.addUsage(u.id, 999), false); assert.equal(a.addUsage(u.id, 1), true, 'tells once'); assert.equal(a.addUsage(u.id, 1), false);
  assert.ok(a.overQuota(u)); assert.equal(a.addUsage('nobody', 5), false);
  w.clock.t = new Date(2027, 0, 1, 1).getTime(); assert.equal(a.used(u), 0); assert.ok(!a.overQuota(u));
});

test('changing the password needs the old one', async () => {
  const a = make().open(), u = a.add('carol', LIM); await a.claim(a.invite(u), 'goodpass12', phone);
  await fails(a.setPassword(u, 'nope nope', 'newpass12x'), 'bad-login'); await fails(a.setPassword(u, 'goodpass12', '12345678'), 'invalid');
  await a.setPassword(u, 'goodpass12', 'newpass12x'); await a.login('carol', 'newpass12x', phone); await fails(a.login('carol', 'goodpass12', phone), 'bad-login');
});
