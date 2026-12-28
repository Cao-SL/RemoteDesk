import './guard.ts';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { Attr, checkIntegrity, Class, decode, encode, get, longTermKey, Method, u32, unxorAddress, xorAddress } from '../../src/server/stun.ts';
import type { StunMessage } from '../../src/server/stun.ts';
import { turnCredentials, TurnServer } from '../../src/server/turn.ts';
import { isPublicV4 } from '../../src/server/limits.ts';

const PORT = 34780, SECRET = 'test-secret';
const srv = new TurnServer({ port: PORT, secret: SECRET, externalIp: '127.0.0.1', minPort: 34800, maxPort: 34899, allowPrivatePeers: false, maxAllocations: 10, maxPerUser: 2, maxMbps: 50, log: () => {} });
before(() => srv.start());
after(() => setTimeout(() => process.exit(), 50));

class Client {
  sock = dgram.createSocket('udp4'); cred = turnCredentials(SECRET, 'u' + randomBytes(3).toString('hex'), 600);
  realm = ''; nonce = ''; q: Buffer[] = []; w: ((b: Buffer) => void)[] = [];
  async open() { this.sock.on('message', (b) => { const f = this.w.shift(); f ? f(b) : this.q.push(b); }); this.sock.bind(0, '127.0.0.1'); await once(this.sock, 'listening'); return this; }
  recv(ms = 1000) { return this.q.length ? Promise.resolve(this.q.shift()!) : new Promise<Buffer>((res, rej) => { this.w.push(res); setTimeout(() => rej(new Error('timeout')), ms).unref(); }); }
  get key() { return longTermKey(this.cred.username, this.realm, this.cred.credential); }
  async req(method: number, attrs: [number, Buffer][], auth = true, tid = randomBytes(12)): Promise<StunMessage> {
    const full: [number, Buffer][] = auth ? [...attrs, [Attr.Username, Buffer.from(this.cred.username)], [Attr.Realm, Buffer.from(this.realm)], [Attr.Nonce, Buffer.from(this.nonce)]] : attrs;
    this.sock.send(encode(method, Class.Request, tid, full, auth ? this.key : undefined), PORT, '127.0.0.1');
    return decode(await this.recv())!;
  }
  async allocate() {
    const a: [number, Buffer][] = [[Attr.RequestedTransport, Buffer.from([17, 0, 0, 0])]];
    const c = await this.req(Method.Allocate, a, false);
    this.realm = get(c, Attr.Realm)!.toString(); this.nonce = get(c, Attr.Nonce)!.toString();
    const ok = await this.req(Method.Allocate, a);
    return { ok, addr: ok.cls === Class.Success ? unxorAddress(get(ok, Attr.XorRelayedAddress)!, ok.tid)! : null };
  }
}
const code = (m: StunMessage) => { const e = get(m, Attr.ErrorCode)!; return e[2] * 100 + e[3]; };
const peer = (ip: string, port: number, tid: Buffer): [number, Buffer] => [Attr.XorPeerAddress, xorAddress({ ip, port }, tid)];

test('binding returns our address', async () => {
  const c = await new Client().open(), m = await c.req(Method.Binding, [], false);
  assert.equal(unxorAddress(get(m, Attr.XorMappedAddress)!, m.tid)!.port, c.sock.address().port);
});
test('allocation needs valid credentials', async () => {
  const c = await new Client().open(), r = await c.req(Method.Allocate, [[Attr.RequestedTransport, Buffer.from([17, 0, 0, 0])]], false);
  assert.equal(code(r), 401);
  const d = await new Client().open(); d.cred.credential = 'wrong'; assert.equal(code((await d.allocate()).ok), 401);
  const e = await new Client().open(); e.cred = turnCredentials(SECRET, 'old', -10); assert.equal(code((await e.allocate()).ok), 401);
});
test('two clients exchange data through the relay, only after permission', async () => {
  const a = await new Client().open(), b = await new Client().open(), A = await a.allocate(), B = await b.allocate();
  assert.ok(checkIntegrity(A.ok, a.key)); assert.ok(A.addr && B.addr);
  const say = (c: Client, to: number, s: string) => { const tid = randomBytes(12); c.sock.send(encode(Method.Send, Class.Indication, tid, [peer('127.0.0.1', to, tid), [Attr.Data, Buffer.from(s)]]), PORT, '127.0.0.1'); };
  let tid = randomBytes(12);
  assert.equal((await a.req(Method.CreatePermission, [peer('127.0.0.1', B.addr!.port, tid)], true, tid)).cls, Class.Success);
  say(a, B.addr!.port, 'dropped'); await assert.rejects(b.recv(200));
  b.w.length = 0; tid = randomBytes(12);
  assert.equal((await b.req(Method.ChannelBind, [[Attr.ChannelNumber, Buffer.from([0x40, 1, 0, 0])], peer('127.0.0.1', A.addr!.port, tid)], true, tid)).cls, Class.Success);
  say(a, B.addr!.port, 'hello'); const got = await b.recv();
  assert.equal(got.readUInt16BE(0), 0x4001); assert.equal(got.subarray(4, 4 + got.readUInt16BE(2)).toString(), 'hello');
  b.sock.send(Buffer.concat([Buffer.from([0x40, 1, 0, 2]), Buffer.from('yo')]), PORT, '127.0.0.1');
  const ind = decode(await a.recv())!; assert.equal(get(ind, Attr.Data)!.toString(), 'yo');
  assert.equal((await a.req(Method.Refresh, [[Attr.Lifetime, u32(0)]])).cls, Class.Success);
});
test('internal networks are not reachable through the relay', async () => {
  const c = await new Client().open(); await c.allocate();
  for (const ip of ['10.0.0.5', '192.168.1.1', '169.254.169.254', '172.20.0.1', '100.64.0.1']) { const tid = randomBytes(12); assert.equal(code(await c.req(Method.CreatePermission, [peer(ip, 80, tid)], true, tid)), 403, ip); assert.equal(isPublicV4(ip), false); }
  assert.equal(isPublicV4('8.8.8.8'), true); assert.equal(isPublicV4('172.32.0.1'), true);
});
test('TCP framing survives fragmentation', async () => {
  const s = net.connect(PORT, '127.0.0.1'); await once(s, 'connect');
  const m = encode(Method.Binding, Class.Request, randomBytes(12), []);
  s.write(m.subarray(0, 7)); await new Promise((r) => setTimeout(r, 30)); s.write(Buffer.concat([m.subarray(7), m]));
  let b = Buffer.alloc(0); while (b.length < 64) b = Buffer.concat([b, (await once(s, 'data'))[0]]);
  assert.equal(decode(b)!.cls, Class.Success); s.destroy();
});
