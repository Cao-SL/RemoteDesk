// A diagnostic report is sent to other people: nothing in it may let them in or show more than needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, describePaths } from '../src/client/core/notes.ts';
import { scrub } from '../src/shared/scrub.ts';

test('passwords, keys and logins are removed wherever they turn up', () => {
  const temp = 'k7m2p9xq', token = randomBytes(32).toString('base64url');
  const hide: [string, string][] = [[temp, '[已去除]'], ['remote.example.com', '[服务器]']];
  for (const [text, bad] of [
    [`login failed for ${temp}!`, temp], [`x ${token} y`, token], [`enc:${randomBytes(40).toString('base64')}`, 'enc:' + 'A'.repeat(99)],
    ['getaddrinfo ENOTFOUND remote.example.com', 'remote.example.com'], ['wss://other.example.org:8443/ws?token=abc failed', 'example.org'],
    ['https://x.test/#a=123456789.ABC.k2', 'ABC'], ['password=hunter2 next', 'hunter2'], ['密码：hunter2，', 'hunter2'], ['{"token":"short1"}', 'short1'], ['Authorization: Bearer abc.def', 'abc.def'],
    ['Failed to parse a=ice-ufrag:Ab3d a=ice-pwd:zz', 'Ab3d'], ['a=fingerprint:sha-256 AA:BB:CC', 'AA:BB'], ['candidate:1 1 udp 2122 192.168.1.7 5000 typ host', '5000'],
    ['ENOENT C:\\Users\\zhangsan\\AppData\\x', 'zhangsan'], ['/home/zhangsan/x', 'zhangsan'],
  ] as const) assert.ok(!scrub(text, hide).includes(bad), scrub(text, hide));
  // Random secrets of every length from 20 on, in both alphabets.
  for (let i = 0; i < 3000; i++) { const s = randomBytes(15 + (i % 40)).toString(i % 2 ? 'base64' : 'base64url'); assert.ok(!scrub(`error ${s} end`).includes(s.slice(0, 12)), s); }
});
test('addresses and device codes are shortened, the rest stays readable', () => {
  assert.equal(scrub('192.168.31.7 和 203.0.113.9'), '192.168.x.x 和 203.0.x.x');
  assert.equal(scrub('2408:8207:1234:5678::9 fe80::1'), '2408:… fe80:…');
  assert.equal(scrub('设备码 123456789 或 123 456 789'), '设备码 …789 或 …789');
  assert.equal(scrub('aa:bb:cc:dd:ee:ff 0A-0B-0C-0D-0E-0F'), '[MAC] [MAC]');
  for (const same of ['12-30 03:15:01 服务器 断开，代码 1006', 'net::ERR_NAME_NOT_RESOLVED_BY_ANYONE', 'safeStorage.isEncryptionAvailable', 'Chromium 144.0.7559.97', 'Windows 11 Pro 10.0.26300 x64', '编码 3.1ms OpenH264，受限于 bandwidth']) assert.equal(scrub(same), same);
  assert.equal(scrub('one\r\n== 设置 ==\u202e'), 'one == 设置 == '); // nobody can fake lines of the report
});

const stats = (t: number, k: number) => [
  { id: 'T', type: 'transport', timestamp: t, selectedCandidatePairId: 'P' }, { id: 'P', type: 'candidate-pair', state: 'succeeded', localCandidateId: 'L', remoteCandidateId: 'R', currentRoundTripTime: 0.042, bytesReceived: 1e6 * k, bytesSent: 0 },
  { id: 'L', type: 'local-candidate', candidateType: 'srflx', protocol: 'udp', address: '203.0.113.9', port: 5555, usernameFragment: 'uFrAg', networkType: 'wifi', url: 'stun:srv.example' }, { id: 'R', type: 'remote-candidate', candidateType: 'relay', protocol: 'udp', address: '2408::7' },
  { id: 'V', type: 'inbound-rtp', kind: 'video', codecId: 'C', framesPerSecond: 31, frameWidth: 1920, frameHeight: 1080, packetsLost: 10 * k, packetsReceived: 990 * k, totalDecodeTime: 0.2 * k, framesDecoded: 100 * k, freezeCount: k, decoderImplementation: 'D3D11' },
  { id: 'C', type: 'codec', mimeType: 'video/H264', sdpFmtpLine: 'secret-line' },
];
test('connection statistics say what matters and nothing else', () => {
  const a = describe(stats(1000, 1)), b = describe(stats(3000, 2), a.state).text;
  for (const s of ['中转', '本机 srflx/udp v4 wifi', '对方 relay/udp v6', '延迟 42ms', '收 4.00Mbps', '1920×1080 H264 31fps', '丢包 1.0%', '解码 2.0ms D3D11', '卡顿 1']) assert.ok(b.includes(s), `${s} in ${b}`);
  assert.ok(!/203\.|2408|5555|uFrAg|example|secret/.test(b + describePaths(stats(1, 1))));
  assert.match(describePaths(stats(1, 1)), /本机候选 srflx\/udp v4×1；对方候选 relay\/udp v6×1；尝试 succeeded×1/);
  assert.equal(describe([]).text, ''); assert.match(describePaths([]), /本机候选 无/);
});
