// Regression: rotating the temporary password after failed guesses must not clear the lockout.
// Uses the real host engine and the real handshake over in-memory pipes; no sockets and no WebRTC.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { b64 } from '../src/shared/bytes.ts';
import { AuthError, authenticateViewer, stretchPassword } from '../src/shared/auth.ts';
import { createKeyPair, identityFrom } from '../src/shared/identity.ts';

const ID = '123456789';
after(() => { setTimeout(() => process.exit(), 100); }); // signaling keeps timers alive, also when the test fails
test('five wrong guesses lock the host even though the temporary password rotates', async () => {
  (globalThis as any).window = { addEventListener() {} };
  const { HostEngine } = await import('../src/client/core/host.ts');
  const perm = b64(await stretchPassword('the real one 42', ID));
  let temp = b64(await stretchPassword('temp2345', ID)), rotations = 0;
  const on: Record<string, (v: any) => void> = {};
  const settings = { server: '', token: 'stub', user: '', allowRemote: true, tempPassword: true, confirm: false, perms: {} };
  const cfg = () => ({ settings, secrets: { temp, perm }, trusted: [] });
  const desk: any = {
    ready: async () => cfg(), displays: async () => [], on: (k: string, f: any) => { on[k] = f; }, status() {}, log() {}, sessions() {}, macs: async () => [],
    passwordFailed: (n: number) => { if (n % 5 === 0) { rotations++; temp = b64(new Uint8Array(32).fill(rotations)); on.config(cfg()); } },
  };
  const e: any = new HostEngine(desk, await identityFrom(await createKeyPair()));
  await e.start();
  e.id = ID;
  // A stubbed WebSocket class feeds the engine; nothing is ever opened.
  (globalThis as any).WebSocket = class { static OPEN = 1; readyState = 1; onmessage: any; constructor() { (globalThis as any).sock = this; } send(s: string) { this.out?.(JSON.parse(s)); } close() {} out?: (m: any) => void; };
  settings.server = 'https://stub.invalid'; on.config({ ...cfg(), settings: { ...settings } });
  const sock = (globalThis as any).sock, feed = (m: any) => sock.onmessage({ data: JSON.stringify(m) });
  const boxes = new Map<string, (d: string) => void>();
  sock.out = (m: any) => { if (m.t === 'register') feed({ t: 'registered', id: ID }); if (m.t === 'relay') boxes.get(m.sid)?.(m.d); };
  feed({ t: 'challenge', v: 2, nonce: 'n' }); feed({ t: 'ready' });
  await new Promise((r) => setTimeout(r, 50));
  const guess = async (sid: string, password: string) => {
    const q: string[] = []; let w: ((s: string) => void) | null = null;
    boxes.set(sid, (d) => { if (w) { const f = w; w = null; f(d); } else q.push(d); });
    feed({ t: 'incoming', sid, ip: '' });
    try {
      await authenticateViewer({ send: (d) => feed({ t: 'relay', sid, d }), recv: () => (q.length ? Promise.resolve(q.shift()!) : new Promise((r) => { w = r; })) }, sid, ID, { type: 'password', password }, { name: 't', os: 't' });
      return 'ok';
    } catch (err) { return (err as AuthError).code; }
  };
  for (let i = 0; i < 5; i++) assert.equal(await guess(`s${i}`, 'wrong' + i), 'bad-password');
  assert.equal(rotations, 1);
  assert.equal(await guess('s5', 'the real one 42'), 'locked');
});
