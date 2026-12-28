import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticateHost, authenticateViewer, AuthError, generatePassword, Lockout, SecureChannel, stretchPassword } from '../src/shared/auth.ts';
import type { Credential, HostAuthPolicy, Io } from '../src/shared/auth.ts';
import { createKeyPair, identityFrom } from '../src/shared/identity.ts';
import { random } from '../src/shared/bytes.ts';
import { parseInput, safeLabel } from '../src/shared/protocol.ts';

function pipe(tamper: (dir: 'a' | 'b', n: number, m: string) => string = (_d, _n, m) => m): [Io, Io] {
  const mk = () => { const q: string[] = [], w: ((s: string) => void)[] = []; return {
    push(s: string) { const r = w.shift(); r ? r(s) : q.push(s); },
    pull: () => q.length ? Promise.resolve(q.shift()!) : new Promise<string>((r) => w.push(r)) }; };
  const toB = mk(), toA = mk(); let na = 0, nb = 0;
  return [{ send: (m) => toB.push(tamper('a', na++, m)), recv: toA.pull }, { send: (m) => toA.push(tamper('b', nb++, m)), recv: toB.pull }];
}

const ID = '123456789', SID = 'sid-1', me = { name: 'PC', os: 'Windows' };
const hostId = await identityFrom(await createKeyPair());
const viewerId = await identityFrom(await createKeyPair());
const temp = await stretchPassword('abcd2345', ID), perm = await stretchPassword('correct horse', ID);
const resume = random(32);

function policy(over: Partial<HostAuthPolicy> = {}) {
  const log: string[] = [];
  return { log, p: { deviceId: ID, identity: hostId, secrets: () => ({ temp, perm }), resumeSecret: (r) => r === 'r1' ? resume : null,
    isTrusted: (p) => p === viewerId.pub, lockedFor: () => 0, onFailure: (k) => { log.push('fail:' + k); }, onSuccess: (k) => { log.push('ok:' + k); }, ...over } as HostAuthPolicy };
}
async function run(cred: Credential, over: Partial<HostAuthPolicy> = {}, tamper?: Parameters<typeof pipe>[0], sidV = SID) {
  const [a, b] = pipe(tamper), { log, p } = policy(over);
  const [v, h] = await Promise.allSettled([authenticateViewer(a, sidV, ID, cred, me),
    authenticateHost(b, SID, p).catch((e) => { b.send(JSON.stringify({ t: 'fail', code: 'protocol' })); throw e; })]);
  return { v, h, log };
}
const code = (r: PromiseSettledResult<unknown>) => r.status === 'rejected' && r.reason instanceof AuthError ? r.reason.code : r.status;

test('temporary and permanent passwords both work and yield a matching channel', async () => {
  for (const [pw, kind] of [['abcd2345', 'temp'], ['correct horse', 'perm'], ['abcd 2345', 'temp']] as const) {
    const { v, h } = await run({ type: 'password', password: pw });
    assert.equal(v.status, 'fulfilled'); assert.equal(h.status, 'fulfilled');
    if (v.status !== 'fulfilled' || h.status !== 'fulfilled') return;
    assert.equal(v.value.kind, kind); assert.equal(h.value.kind, kind);
    assert.deepEqual(h.value.channel.open(v.value.channel.seal({ x: 1 })), { x: 1 });
    assert.deepEqual(v.value.channel.open(h.value.channel.seal({ y: 2 })), { y: 2 });
  }
});
test('wrong password fails and is counted', async () => {
  const { v, h, log } = await run({ type: 'password', password: 'nope' });
  assert.equal(code(v), 'bad-password'); assert.equal(code(h), 'bad-password'); assert.deepEqual(log, ['fail:password']);
});
test('disabled password kind is rejected even when its value is right', async () => {
  const { v } = await run({ type: 'password', password: 'correct horse' }, { secrets: () => ({ temp, perm: null }) });
  assert.equal(code(v), 'bad-password');
});
test('lockout blocks passwords but not trusted devices', async () => {
  const lock = { lockedFor: () => 30 };
  assert.equal(code((await run({ type: 'password', password: 'abcd2345' }, lock)).v), 'locked');
  assert.equal((await run({ type: 'trust', identity: viewerId, hostPub: hostId.pub }, lock)).v.status, 'fulfilled');
});
test('trusted device: mutual, revocable, and pinned to the host key', async () => {
  const c: Credential = { type: 'trust', identity: viewerId, hostPub: hostId.pub };
  assert.equal((await run(c)).v.status, 'fulfilled');
  assert.equal(code((await run(c, { isTrusted: () => false })).v), 'not-trusted');
  assert.equal(code((await run({ ...c, hostPub: viewerId.pub })).v), 'host-unverified');
  const stranger = await identityFrom(await createKeyPair());
  assert.equal(code((await run({ ...c, identity: { pub: viewerId.pub, sign: stranger.sign } })).v), 'not-trusted');
});
test('resume token', async () => {
  assert.equal((await run({ type: 'resume', rid: 'r1', secret: resume })).v.status, 'fulfilled');
  assert.equal(code((await run({ type: 'resume', rid: 'r1', secret: random(32) })).v), 'not-trusted');
  assert.equal(code((await run({ type: 'resume', rid: 'zz', secret: resume })).v), 'not-trusted');
});
test('a server that alters any handshake message is detected', async () => {
  const flip = (m: string, key: string) => m.replace(new RegExp(`("${key}":")(.)`), (_x, p, c) => p + (c === 'A' ? 'B' : 'A'));
  for (const [dir, n, key] of [['a', 0, 'n'], ['a', 0, 'name'], ['b', 0, 'n'], ['a', 1, 'temp'], ['b', 1, 'mac']] as const) {
    const { v } = await run({ type: 'password', password: 'abcd2345' }, {}, (d, i, m) => d === dir && i === n ? flip(m, key) : m);
    assert.equal(v.status, 'rejected', `${dir}${n}.${key}`);
  }
  assert.equal((await run({ type: 'password', password: 'abcd2345' }, {}, undefined, 'other-sid')).v.status, 'rejected');
});
test('a server impersonating the host without the password learns nothing usable', async () => {
  const { v } = await run({ type: 'password', password: 'abcd2345' }, { secrets: () => ({ temp: random(32), perm: random(32) }) });
  assert.equal(v.status, 'rejected');
});
test('invalid group elements are rejected', async () => {
  const zero = 'A'.repeat(43);
  for (const bad of [zero, 'A'.repeat(42) + 'E', '_'.repeat(43)]) {
    const { v, h } = await run({ type: 'password', password: 'abcd2345' }, {}, (d, i, m) => { if (d !== 'a' || i) return m; const o = JSON.parse(m); o.pw = { temp: bad, perm: bad }; return JSON.stringify(o); });
    assert.equal(v.status, 'rejected'); assert.equal(h.status, 'rejected');
  }
});
test('secure channel rejects replay, reorder, tamper and reflection', () => {
  const k1 = random(32), k2 = random(32), a = new SecureChannel(k1, k2), b = new SecureChannel(k2, k1);
  const m1 = a.seal('1'), m2 = a.seal('2');
  assert.throws(() => b.open(m2)); assert.equal(b.open(m1), '1'); assert.throws(() => b.open(m1)); assert.equal(b.open(m2), '2');
  assert.throws(() => a.open(a.seal('x'))); assert.throws(() => b.open('{"t":"sdp"}'));
});
test('lockout grows and expires', () => {
  let now = 0; const l = new Lockout(() => now);
  for (let i = 0; i < 4; i++) l.fail(); assert.equal(l.remaining(), 0);
  l.fail(); assert.equal(l.remaining(), 30); now = 31_000; assert.equal(l.remaining(), 0);
  l.fail(); assert.equal(l.remaining(), 60); l.reset(); assert.equal(l.remaining(), 0);
});
test('password generator and input validation', () => {
  for (let i = 0; i < 200; i++) assert.match(generatePassword(), /^[a-hjkmnp-z2-9]{8}$/);
  assert.equal(parseInput('{"t":"m","x":2,"y":0,"s":1}'), null);
  assert.equal(parseInput('{"t":"m","x":null,"y":0,"s":1}'), null);
  assert.equal(parseInput('{"t":"k","c":"../x","d":true}'), null);
  assert.deepEqual(parseInput('{"t":"b","b":0,"d":true,"evil":1}'), { t: 'b', b: 0, d: true });
  assert.equal(safeLabel('a\u202eb\nc'), 'abc');
});
