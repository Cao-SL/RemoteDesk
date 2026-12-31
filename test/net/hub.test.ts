import './guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Accounts, createSetup } from '../../src/server/accounts.ts';
import type { Limits } from '../../src/shared/account.ts';
import { Audit } from '../../src/server/audit.ts';
import { DeviceStore } from '../../src/server/devices.ts';
import { Hub } from '../../src/server/hub.ts';
import { createKeyPair, identityFrom } from '../../src/shared/identity.ts';
import { lv } from '../../src/shared/bytes.ts';
import { boostStartBitrate, planEncoding } from '../../src/client/core/rtc.ts';

const LIM: Limits = { label: '', expires: 0, maxDevices: 0, quota: 0, disabled: false };
const PASS = 'goodpass12';
let dirs = 0;
async function world(now?: () => number) {
  const dir = mkdtempSync(join(tmpdir(), `suidesk-hub${dirs++}-`)), accounts = new Accounts(join(dir, 'accounts.json')), audit = new Audit(dir), stopped: string[] = [];
  const hub = new Hub({ now, accounts, audit, devices: new DeviceStore(join(dir, 'devices.json')), log: () => {}, stopRelay: (id) => { stopped.push(id); }, iceServers: (h, sid, acc) => [{ urls: [`stun:${h}`], username: `${sid}|${acc}` }] });
  const user = async (name: string, l: Partial<Limits> = {}) => { const u = accounts.add(name, { ...LIM, ...l }); await accounts.claim(accounts.invite(u), PASS, { name: 'first', os: 'x', kind: 'web' }); return u; };
  return { dir, hub, accounts, stopped, user };
}
type World = Awaited<ReturnType<typeof world>>;
let ips = 1;
function client(hub: Hub, ip = `198.51.${100 + (ips >> 8)}.${ips++ & 255}`) {
  const got: any[] = []; let closed = false, n = 0;
  const c = hub.connect({ send: (s) => { got.push(JSON.parse(s)); }, close: () => { closed = true; } }, ip, 'relay.example');
  const next = async (t: string, ok: (m: any) => boolean = () => true) => { for (let i = 0; i < 400; i++) { const k = got.findIndex((m) => m.t === t && ok(m)); if (k >= 0) return got.splice(k, 1)[0]; await new Promise((r) => setTimeout(r, 5)); } throw new Error(`no ${t}: ${JSON.stringify(got)}`); };
  const send = (m: unknown) => c.message(JSON.stringify(m));
  const call = async (op: string, a: unknown = {}) => { const id = ++n; send({ t: 'call', n: id, op, a }); for (let i = 0; i < 1000; i++) { const k = got.findIndex((m) => (m.t === 'result' || m.t === 'refused') && m.n === id); if (k >= 0) { const m = got.splice(k, 1)[0]; return m.t === 'result' ? m.d : m.code; } await new Promise((r) => setTimeout(r, 5)); } throw new Error('no answer to ' + op); };
  return { got, ip, send, call, next, close: c.close, get closed() { return closed; } };
}
async function login(w: World, user: string, kind: 'desktop' | 'web') {
  const { token } = await client(w.hub).call('login', { user, pass: PASS, device: { name: `${user} ${kind}`, os: 'win32', kind } });
  return token as string;
}
async function signedIn(w: World, user: string, kind: 'desktop' | 'web' = 'web', token?: string) {
  token ??= await login(w, user, kind);
  const c = client(w.hub), { nonce } = await c.next('challenge');
  c.send({ t: 'hello', v: 2, token }); await c.next('ready');
  return { c, nonce, token };
}
async function host(w: World, user: string, id?: Awaited<ReturnType<typeof identityFrom>>) {
  id ??= await identityFrom(await createKeyPair());
  const { c, nonce, token } = await signedIn(w, user, 'desktop');
  c.send({ t: 'register', pub: id.pub, sig: await id.sign(lv('suidesk-register', nonce)) });
  return { c, id, token, code: (await c.next('registered')).id as string };
}
async function helper(w: World, ticket: string, guest = 'g'.repeat(24)) { const c = client(w.hub); await c.next('challenge'); c.send({ t: 'hello', v: 2, ticket, guest }); return c; }

test('register, connect, relay, grant, close', async () => {
  const w = await world(), u = await w.user('ann'), h = await host(w, 'ann'), { c: v } = await signedIn(w, 'ann');
  assert.match(h.code, /^[1-9]\d{8}$/);
  v.send({ t: 'connect', target: h.code });
  const { sid } = await v.next('connected'), inc = await h.c.next('incoming');
  assert.equal(inc.sid, sid); assert.equal(inc.ip, v.ip); assert.equal(inc.guest, false); assert.ok((await h.c.call('devices')).some((d: any) => d.id === inc.device), 'the computer can tell which device is controlling it');
  v.send({ t: 'relay', sid, d: 'x' }); assert.equal((await h.c.next('relay')).d, 'x');
  v.send({ t: 'grant', sid }); v.send({ t: 'ice', sid }); await new Promise((r) => setTimeout(r, 20));
  assert.ok(!v.got.some((m) => m.t === 'ice'), 'a viewer cannot grant itself relay access');
  h.c.send({ t: 'grant', sid }); const ice = await v.next('ice'); await h.c.next('ice');
  assert.equal(ice.servers[0].urls[0], 'stun:relay.example'); assert.equal(ice.servers[0].username, `${sid}|${u.id}`);
  h.c.close(); await v.next('closed');
});
test('same key keeps its ID and replaces the old connection; forged signatures fail', async () => {
  const w = await world(); await w.user('ann');
  const a = await host(w, 'ann'), b = await host(w, 'ann', a.id);
  assert.equal(a.code, b.code); assert.equal((await a.c.next('error')).code, 'replaced');
  const x = await signedIn(w, 'ann', 'desktop');
  x.c.send({ t: 'register', pub: a.id.pub, sig: await a.id.sign(lv('suidesk-register', 'other-nonce')) });
  assert.equal((await x.c.next('error')).code, 'bad-request');
  const y = await signedIn(w, 'ann', 'web');
  y.c.send({ t: 'register', pub: a.id.pub, sig: await a.id.sign(lv('suidesk-register', y.nonce)) });
  assert.equal((await y.c.next('error')).code, 'bad-request', 'a browser login cannot pose as a computer');
});
test('sessions are private to their two ends', async () => {
  const w = await world(); await w.user('ann');
  const h = await host(w, 'ann'), { c: v } = await signedIn(w, 'ann'), { c: spy } = await signedIn(w, 'ann');
  v.send({ t: 'connect', target: h.code }); const { sid } = await v.next('connected');
  spy.send({ t: 'relay', sid, d: 'evil' }); spy.send({ t: 'close', sid }); v.send({ t: 'relay', sid, d: 'ok' });
  assert.equal((await h.c.next('relay')).d, 'ok');
});
test('nothing works without signing in; guesses are limited', async () => {
  const w = await world(); await w.user('ann');
  for (const hello of [{ token: 'nope.nope' }, {}, { token: null }]) { const c = client(w.hub); c.send({ t: 'hello', v: 2, ...hello }); assert.equal((await c.next('error')).code, 'login'); assert.ok(c.closed); }
  const old = client(w.hub); old.send({ t: 'hello', v: 1 }); assert.equal((await old.next('error')).code, 'version');
  const raw = client(w.hub); assert.equal(await raw.call('users'), 'forbidden'); assert.equal(await raw.call('devices'), 'forbidden'); raw.send({ t: 'connect', target: '123456789' }); assert.ok(raw.closed);
  const g = client(w.hub, '203.0.113.7'), dev = { name: 'x', os: 'x', kind: 'web' };
  for (let i = 0; i < 10; i++) assert.equal(await g.call('login', { user: 'ann', pass: 'wrong pass ' + i, device: dev }), 'bad-login');
  assert.equal(await g.call('login', { user: 'ann', pass: PASS, device: dev }), 'rate-limited');
});
test('accounts cannot see or reach each other', async () => {
  const w = await world(); await w.user('ann'); await w.user('bob');
  const h = await host(w, 'ann'), { c: bob } = await signedIn(w, 'bob');
  bob.send({ t: 'connect', target: h.code }); assert.equal((await bob.next('error')).code, 'unavailable');
  bob.send({ t: 'connect', target: '123456789' }); assert.equal((await bob.next('error')).code, 'unavailable', 'same answer as for a code that does not exist');
  const mine = await bob.call('devices'); assert.ok(mine.every((d: any) => d.name !== 'ann desktop'));
  const annPc = w.accounts.devices(w.accounts.users().find((u) => u.name === 'ann')!.id).find((d) => d.kind === 'desktop')!;
  assert.equal(await bob.call('removeDevice', { id: annPc.id }), 'invalid');
  for (const op of ['users', 'addUser', 'editUser', 'invite', 'signOutUser', 'removeUser']) assert.equal(await bob.call(op, { id: annPc.user, name: 'evil', ...LIM }), 'forbidden');
  assert.ok(!h.c.got.some((m) => m.t === 'incoming'));
});
test('device list follows reality; removing a device ends its login', async () => {
  const w = await world(); await w.user('ann');
  const { c: v } = await signedIn(w, 'ann'); assert.equal((await v.call('devices')).filter((d: any) => d.online).length, 0);
  const h = await host(w, 'ann'), on = (await v.next('devices', (m) => m.list.some((d: any) => d.online))).list.find((d: any) => d.online);
  assert.equal(on.code, h.code); assert.equal(on.name, 'ann desktop');
  await h.c.call('rename', { name: '前台\u202e电脑' }); await v.next('devices', (m) => m.list.some((d: any) => d.name === '前台电脑'));
  assert.deepEqual(await v.call('removeDevice', { id: on.id }), {}); assert.equal((await h.c.next('error')).code, 'login'); assert.ok(h.c.closed);
  const again = client(w.hub); again.send({ t: 'hello', v: 2, token: h.token }); assert.equal((await again.next('error')).code, 'login');
  const { c: out, token } = await signedIn(w, 'ann'); assert.deepEqual(await out.call('logout'), {}); assert.equal(w.accounts.auth(token), null); assert.equal(await out.call('devices'), 'forbidden');
});
test('disabling an account disconnects it and stops its relay traffic', async () => {
  const w = await world(), u = await w.user('ann'), h = await host(w, 'ann');
  const boss = client(w.hub), { token } = await boss.call('claim', { invite: createSetup(w.dir), pass: 'admin pass 1', device: { name: 'b', os: 'b', kind: 'web' } }), { c: admin } = await signedIn(w, 'admin', 'web', token);
  assert.ok(w.hub.mayRelay(u.id));
  assert.deepEqual(await admin.call('editUser', { id: u.id, ...LIM, disabled: true }), {});
  assert.equal((await h.c.next('error')).code, 'disabled'); assert.ok(h.c.closed); assert.deepEqual(w.stopped, [u.id]); assert.ok(!w.hub.mayRelay(u.id));
  const c = client(w.hub); c.send({ t: 'hello', v: 2, token: h.token }); assert.equal((await c.next('error')).code, 'disabled');
  await admin.call('editUser', { id: u.id, ...LIM }); const d = client(w.hub); d.send({ t: 'hello', v: 2, token: h.token }); await d.next('ready');
  const r = await admin.call('addUser', { name: 'new one', ...LIM }); assert.equal(r, 'invalid');
  const n = await admin.call('addUser', { name: 'newone', ...LIM }); assert.ok(n.invite); assert.equal((await admin.call('users')).users.length, 3);
  await admin.call('removeUser', { id: u.id }); assert.equal((await d.next('error')).code, 'login');
});
test('used up allowance: direct connections go on, relay is not offered', async () => {
  const w = await world(), u = await w.user('ann', { quota: 1000 }), h = await host(w, 'ann'), { c: v } = await signedIn(w, 'ann');
  w.hub.usage(u.id, 1000); assert.deepEqual(w.stopped, [u.id]);
  v.send({ t: 'connect', target: h.code }); const { sid } = await v.next('connected'); h.c.send({ t: 'grant', sid });
  const ice = await v.next('ice'); assert.equal(ice.quota, true); assert.equal(ice.servers[0].username, `${sid}|null`);
});
test('assistance ticket: one computer, one helper, once', async () => {
  const w = await world(); await w.user('ann'); await w.user('bob');
  const h = await host(w, 'ann'), other = await host(w, 'ann'), { c: phone } = await signedIn(w, 'ann');
  assert.equal(await phone.call('assist'), 'unavailable', 'only the computer itself can invite');
  const stale = (await h.c.call('assist')).ticket, { ticket } = await h.c.call('assist');
  assert.equal((await (await helper(w, stale)).next('error')).code, 'ticket', 'a new code withdraws the old one');
  assert.equal((await (await helper(w, 'x'.repeat(24))).next('error')).code, 'ticket');

  const v = await helper(w, ticket), late = await helper(w, ticket, 'h'.repeat(24)); await v.next('ready'); await late.next('ready');
  assert.equal(await v.call('devices'), 'forbidden');
  v.send({ t: 'connect', target: other.code }); assert.equal((await v.next('error')).code, 'unavailable', 'no other computer');
  v.send({ t: 'connect', target: h.code }); const { sid } = await v.next('connected'); assert.equal((await h.c.next('incoming')).guest, true);
  h.c.send({ t: 'grant', sid }); await v.next('ice');
  assert.equal((await (await helper(w, ticket, 'h'.repeat(24))).next('error')).code, 'ticket', 'taken');
  late.send({ t: 'connect', target: h.code }); const l = await late.next('connected'); h.c.send({ t: 'grant', sid: l.sid }); await late.next('closed'); assert.ok(!late.got.some((m) => m.t === 'ice'));

  v.close(); const back = await helper(w, ticket); await back.next('ready'); // network change: the same helper may return
  back.send({ t: 'connect', target: h.code }); const s2 = await back.next('connected'); h.c.send({ t: 'grant', sid: s2.sid }); await back.next('ice');
  h.c.send({ t: 'close', sid: s2.sid, final: true }); await back.next('closed');
  assert.equal((await (await helper(w, ticket)).next('error')).code, 'ticket', 'used up when the host ends the session');
});
test('SDP start bitrate and encoding plan', () => {
  const sdp = 'v=0\r\nm=audio 9 X 111\r\na=rtpmap:111 opus/48000/2\r\nm=video 9 X 96 102\r\na=rtpmap:96 VP8/90000\r\na=rtpmap:102 H264/90000\r\na=fmtp:102 packetization-mode=1\r\n';
  const out = boostStartBitrate(sdp, 4000);
  assert.match(out, /a=rtpmap:96 VP8\/90000\r\na=fmtp:96 x-google-start-bitrate=4000\r\n/);
  assert.match(out, /a=fmtp:102 packetization-mode=1;x-google-start-bitrate=4000\r\n/);
  assert.equal(planEncoding('balanced', { w: 3840, h: 2160 }, { w: 1920, h: 1080 }, 60).scale, 2);
  assert.equal(planEncoding('balanced', { w: 1920, h: 1080 }, { w: 1800, h: 1012 }, 60).scale, 1);
  assert.equal(planEncoding('original', { w: 3840, h: 2160 }, { w: 800, h: 600 }, 60).scale, 1);
});

test('a computer that is off can be woken by another one of the same account, and only by its owner', async () => {
  const w = await world(); await w.user('ann'); await w.user('bob');
  const a = await host(w, 'ann'), b = await host(w, 'ann'), other = await host(w, 'bob'), me = await signedIn(w, 'ann'), stranger = await signedIn(w, 'bob');
  assert.equal(await me.c.call('macs', { macs: ['aa:bb:cc:dd:ee:ff'] }), 'forbidden');
  assert.deepEqual(await a.c.call('macs', { macs: ['aa:bb:cc:dd:ee:ff', 'nonsense', 5] }), {});
  const find = async () => (await me.c.call('devices')).find((d: any) => d.code === a.code);
  assert.equal((await find()).wake, false);
  a.c.close();
  const off = await find();
  assert.equal(off.wake, true);
  assert.equal(await stranger.c.call('wake', { id: off.id }), 'invalid');
  assert.deepEqual(await me.c.call('wake', { id: off.id }), { asked: 1 });
  assert.deepEqual((await b.c.next('wake')).macs, ['aa:bb:cc:dd:ee:ff']);
  assert.ok(!other.c.got.some((m: any) => m.t === 'wake'));
  b.c.close();
  assert.equal((await find()).wake, false);
});

test('what the administrator does is recorded, without secrets, and only the administrator can read it', async () => {
  const w = await world(), setup = createSetup(w.dir), c0 = client(w.hub), { token } = await c0.call('claim', { invite: setup, pass: PASS, device: { name: 'Admin PC', os: 'win32', kind: 'web' } });
  const { c: admin } = await signedIn(w, 'admin', 'web', token), read = async () => (await admin.call('audit')).list as any[];
  const { id, invite } = await admin.call('addUser', { name: 'carol', ...LIM, label: 'Shop', maxDevices: 3 });
  const second = (await admin.call('invite', { id })).invite;
  await client(w.hub).call('claim', { invite: second, pass: PASS, device: { name: 'Phone', os: 'iPhone', kind: 'web' } });
  const { c: carol } = await signedIn(w, 'carol'), old = (await carol.call('devices')).find((d: any) => !d.self);
  await carol.call('removeDevice', { id: old.id });
  assert.equal(await carol.call('audit'), 'forbidden');
  await admin.call('editUser', { id, ...LIM, label: 'Shop', maxDevices: 3 }); // nothing changed, nothing to record
  assert.equal(await admin.call('editUser', { id, ...LIM, maxDevices: -1 }), 'invalid');
  await admin.call('editUser', { id, ...LIM, label: 'Shop', maxDevices: 5, disabled: true });
  await admin.call('signOutUser', { id }); await admin.call('removeUser', { id }); assert.equal(await admin.call('removeUser', { id }), 'invalid');
  const l = await read();
  assert.deepEqual(l.map((e) => [e.op, e.who, e.target, e.item]).reverse(), [
    ['claim', 'admin', undefined, undefined], ['add', 'admin', 'carol', undefined], ['invite', 'admin', 'carol', undefined], ['claim', 'carol', undefined, undefined], ['device', 'carol', undefined, 'Phone'],
    ['edit', 'admin', 'carol', undefined], ['signout', 'admin', 'carol', '1'], ['remove', 'admin', 'carol', undefined],
  ]);
  assert.deepEqual(l.find((e) => e.op === 'edit').changes, { maxDevices: [3, 5], disabled: [false, true] }); assert.deepEqual(l.find((e) => e.op === 'add').changes, { label: [null, 'Shop'], expires: [null, 0], maxDevices: [null, 3], quota: [null, 0] });
  assert.equal(l[0].device, 'Admin PC'); assert.equal(l[0].ip, admin.ip);
  const raw = readFileSync(join(w.dir, Audit.FILE), 'utf8'); for (const s of [PASS, token, token.split('.')[1], setup, invite, second]) assert.ok(!raw.includes(s));
  assert.equal(await client(w.hub).call('audit'), 'forbidden');
  await login(w, 'admin', 'web'); assert.equal((await read())[0].op, 'login');
});

test('failed sign-ins reach the record, without what was typed', async () => {
  const w = await world(), { token } = await client(w.hub).call('claim', { invite: createSetup(w.dir), pass: PASS, device: { name: 'Admin PC', os: 'win32', kind: 'web' } }), { c: admin } = await signedIn(w, 'admin', 'web', token);
  await w.user('dora'); const off = await w.user('erik'); w.accounts.edit(off, { ...LIM, disabled: true });
  const s = client(w.hub), device = { name: 'Some phone', os: 'x', kind: 'web' }, go = (user: string, pass: string) => s.call('login', { user, pass, device });
  assert.equal(await go('dora', 'wrong-one-1'), 'bad-login'); assert.equal(await go('Dora', 'wrong-one-2'), 'bad-login');
  assert.equal(await go('my-secret-pw', 'wrong-one-3'), 'bad-login'); assert.equal(await go('erik', PASS), 'disabled'); assert.ok((await go('dora', PASS)).token);
  for (let i = 0; i < 5; i++) await go('dora', 'wrong-one-1');
  assert.equal(await go('dora', PASS), 'rate-limited');
  w.hub.flush();
  const l = (await admin.call('audit', { failed: true })).list as any[];
  assert.deepEqual(l.map((e) => [e.target, e.reason, e.more]).reverse(), [['dora', 'password', undefined], [undefined, 'unknown', undefined], ['erik', 'disabled', undefined], ['dora', 'limited', undefined], ['dora', 'password', 6]]);
  assert.equal(l[0].ip, s.ip); assert.equal(l[0].device, 'Some phone'); assert.equal((await admin.call('users')).failed, 10);
  const raw = readFileSync(join(w.dir, Audit.FILE), 'utf8'); for (const x of ['wrong-one', 'my-secret-pw', PASS]) assert.ok(!raw.includes(x));
  assert.equal(await (await signedIn(w, 'dora', 'web', (await client(w.hub).call('login', { user: 'dora', pass: PASS, device })).token)).c.call('audit', { failed: true }), 'forbidden');
});

test('strangers cannot keep the owner of an account from signing in', async () => {
  const w = await world(), device = { name: 'x', os: 'x', kind: 'web' }; await w.user('ann');
  const home = client(w.hub), first = await home.call('login', { user: 'ann', pass: PASS, device }); assert.ok(first.token);
  // Two addresses are not in anybody's way any more.
  for (let k = 0; k < 2; k++) { const s = client(w.hub); for (let i = 0; i < 10; i++) assert.equal(await s.call('login', { user: 'ann', pass: 'wrong-1', device }), 'bad-login'); assert.equal(await s.call('login', { user: 'ann', pass: 'wrong-1', device }), 'rate-limited'); }
  assert.ok((await client(w.hub).call('login', { user: 'ann', pass: PASS, device })).token, 'also from a new place');
  // Very many of them do use up what strangers get together, however the name is written, but never what the owner gets at home.
  const names = ['ann', 'Ann', ' ANN ', 'ａｎｎ']; let left = 0;
  for (let k = 0; k < 20; k++) { const s = client(w.hub); for (let i = 0; i < 10; i++) if (await s.call('login', { user: names[i % 4], pass: 'wrong-1', device }) === 'bad-login') left++; }
  assert.ok(left > 100 && left < 135, `${left} more guesses`);
  assert.equal(await client(w.hub).call('login', { user: 'ann', pass: PASS, device }), 'rate-limited');
  assert.ok((await client(w.hub, home.ip).call('login', { user: 'ann', pass: PASS, device })).token, 'the usual place always works');
  // Asking for the password again has its own limit, which strangers do not touch.
  const { c } = await signedIn(w, 'ann', 'web', first.token); assert.deepEqual(await c.call('password', { old: PASS, pass: 'goodpass13' }), {});
  for (let i = 0; i < 9; i++) assert.equal(await c.call('password', { old: 'nope', pass: 'goodpass14' }), 'bad-login'); assert.equal(await c.call('password', { old: 'goodpass13', pass: 'goodpass14' }), 'rate-limited');
});
test('silent connections are closed, hanging computers go offline', async () => {
  const clock = { t: Date.now() }, w = await world(() => clock.t); await w.user('ann');
  const idle = client(w.hub), h = await host(w, 'ann'), { c: web } = await signedIn(w, 'ann'), pass = (ms: number) => { clock.t += ms; w.hub.sweep(); };
  pass(45_000); assert.ok(!idle.closed); h.c.send({ t: 'ping' });
  pass(30_000); assert.ok(idle.closed, 'never signed in'); assert.ok(!h.c.closed); assert.ok(!web.closed);
  pass(45_000); assert.ok(!h.c.closed, 'within its time'); assert.equal(w.hub.stats.hosts, 1);
  pass(30_000); assert.ok(h.c.closed, 'has not said anything for too long'); assert.equal(w.hub.stats.hosts, 0); assert.ok(!web.closed, 'browsers may sleep in the background');
  web.send({ t: 'connect', target: h.code }); assert.equal((await web.next('error')).code, 'unavailable');
  const many = Array.from({ length: 2001 }, () => client(w.hub, '203.0.113.7')); assert.ok(many[0].closed, 'the oldest makes room'); assert.ok(!many[1].closed && !many[2000].closed && !web.closed);
});
test('nonsense never ends the service', async () => {
  const w = await world(); await w.user('ann'); const { c } = await signedIn(w, 'ann');
  const odd = [null, 1, 'x', [], {}, { t: 1 }, { t: 'hello' }, { t: 'register', pub: 1 }, { t: 'connect', target: {} }, { t: 'relay', sid: {}, d: 1 }, { t: 'grant' }, { t: 'close', sid: [] }, { t: 'ice', sid: null }, { t: 'call' }, { t: 'call', n: 1, op: '__proto__', a: null }, { t: 'call', n: 2, op: 'login', a: { user: {}, pass: [], device: 5 } }, { t: 'call', n: 3, op: 'removeDevice', a: { id: {} } }, { t: 'call', n: 4, op: 'macs', a: { macs: {} } }];
  for (const m of odd) { client(w.hub).send(m); c.send(m); }
  await new Promise((r) => setTimeout(r, 300)); assert.ok((await signedIn(w, 'ann')).c);
});
