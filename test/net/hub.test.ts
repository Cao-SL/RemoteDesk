import './guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeviceStore } from '../../src/server/devices.ts';
import { Hub } from '../../src/server/hub.ts';
import { createKeyPair, identityFrom } from '../../src/shared/identity.ts';
import { lv } from '../../src/shared/bytes.ts';
import { boostStartBitrate, planEncoding } from '../../src/client/core/rtc.ts';

const file = join(mkdtempSync(join(tmpdir(), 'suidesk-hub-')), 'devices.json');
const mkHub = (accessKey?: string) => new Hub({ devices: new DeviceStore(file), accessKey, log: () => {}, iceServers: (h, sid) => [{ urls: [`stun:${h}`], username: sid }] });
function client(hub: Hub, ip = '198.51.100.1') {
  const got: any[] = []; let closed = false;
  const c = hub.connect({ send: (s) => { got.push(JSON.parse(s)); }, close: () => { closed = true; } }, ip, 'relay.example');
  return { got, send: (m: unknown) => c.message(JSON.stringify(m)), close: c.close, get closed() { return closed; },
    async next(t: string) { for (let i = 0; i < 200; i++) { const k = got.findIndex((m) => m.t === t); if (k >= 0) return got.splice(k, 1)[0]; await new Promise((r) => setTimeout(r, 5)); } throw new Error(`no ${t}: ${JSON.stringify(got)}`); } };
}
async function host(hub: Hub, id?: Awaited<ReturnType<typeof identityFrom>>) {
  id ??= await identityFrom(await createKeyPair());
  const c = client(hub), { nonce } = await c.next('challenge');
  c.send({ t: 'hello', v: 1 }); await c.next('ready');
  c.send({ t: 'register', pub: id.pub, sig: await id.sign(lv('suidesk-register', nonce)) });
  return { c, id, code: (await c.next('registered')).id as string };
}

test('register, connect, relay, grant, close', async () => {
  const hub = mkHub(), h = await host(hub), v = client(hub, '198.51.100.2');
  assert.match(h.code, /^[1-9]\d{8}$/);
  v.send({ t: 'hello', v: 1 }); await v.next('ready');
  v.send({ t: 'connect', target: h.code });
  const { sid } = await v.next('connected'), inc = await h.c.next('incoming');
  assert.equal(inc.sid, sid); assert.equal(inc.ip, '198.51.100.2');
  v.send({ t: 'relay', sid, d: 'x' }); assert.equal((await h.c.next('relay')).d, 'x');
  v.send({ t: 'grant', sid }); v.send({ t: 'ice', sid }); await new Promise((r) => setTimeout(r, 20));
  assert.ok(!v.got.some((m) => m.t === 'ice'), 'a viewer cannot grant itself relay access');
  h.c.send({ t: 'grant', sid }); assert.equal((await v.next('ice')).servers[0].urls[0], 'stun:relay.example'); await h.c.next('ice');
  h.c.close(); await v.next('closed');
});
test('same key keeps its ID and replaces the old connection; forged signatures fail', async () => {
  const hub = mkHub(), a = await host(hub), b = await host(hub, a.id);
  assert.equal(a.code, b.code); assert.equal((await a.c.next('error')).code, 'replaced');
  const x = client(hub); await x.next('challenge'); x.send({ t: 'hello', v: 1 }); await x.next('ready');
  x.send({ t: 'register', pub: a.id.pub, sig: await a.id.sign(lv('suidesk-register', 'other-nonce')) });
  assert.equal((await x.next('error')).code, 'bad-request');
});
test('sessions are private to their two ends', async () => {
  const hub = mkHub(), h = await host(hub), v = client(hub), spy = client(hub, '198.51.100.9');
  for (const c of [v, spy]) { c.send({ t: 'hello', v: 1 }); await c.next('ready'); }
  v.send({ t: 'connect', target: h.code }); const { sid } = await v.next('connected');
  spy.send({ t: 'relay', sid, d: 'evil' }); spy.send({ t: 'close', sid }); v.send({ t: 'relay', sid, d: 'ok' });
  assert.equal((await h.c.next('relay')).d, 'ok');
});
test('unknown and offline look the same; access key; rate limit', async () => {
  const hub = mkHub('s3cret'), v = client(hub);
  assert.equal((await v.next('challenge')).keyRequired, true);
  v.send({ t: 'hello', v: 1, key: 'nope' }); assert.equal((await v.next('error')).code, 'access-key'); assert.ok(v.closed);
  const w = client(hub, '198.51.100.3'); w.send({ t: 'hello', v: 1, key: 's3cret' }); await w.next('ready');
  for (let i = 0; i < 20; i++) w.send({ t: 'connect', target: '123456789' });
  assert.equal((await w.next('error')).code, 'unavailable');
  w.send({ t: 'connect', target: '123456789' }); await new Promise((r) => setTimeout(r, 20));
  assert.ok(w.got.some((m) => m.code === 'rate-limited'));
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
