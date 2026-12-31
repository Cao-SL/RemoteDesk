import http from 'node:http';
import https from 'node:https';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { basename, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isIPv4 } from 'node:net';
import { generate } from 'selfsigned';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { MAX_WS_MESSAGE } from '../shared/protocol.ts';
import type { IceServer } from '../shared/protocol.ts';
import { writeSafe } from '../shared/safefile.ts';
import { UPDATE_FILE } from '../shared/update.ts';
import { Accounts, createSetup } from './accounts.ts';
import { Audit } from './audit.ts';
import { Backups } from './backup.ts';
import { DeviceStore } from './devices.ts';
import { Hub } from './hub.ts';
import { ipBucket, isPublicV4, plainIp } from './limits.ts';
import { turnCredentials, TurnServer } from './turn.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const env = process.env;
const flag = (n: string, d = false) => env[n] === undefined || env[n] === '' ? d : /^(1|true|yes|on)$/i.test(env[n]!);
const int = (n: string, d: number) => {
  if (!env[n]) return d;
  const v = Number(env[n]);
  if (!Number.isInteger(v) || v < 0) throw new Error(`环境变量 ${n} 不是有效的整数: ${env[n]}`);
  return v;
};
const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);

const dataDir = resolve(env.DATA_DIR ?? 'data');
mkdirSync(dataDir, { recursive: true });

const audit = new Audit(dataDir);
/** For what is done on the server itself: whoever can do that needs no account, but the administrator should see it. */
const record = (op: 'setup' | 'restore', item?: string) => { try { audit.add({ op, who: '', item }, true); } catch (e) { console.error(`操作记录没有写入: ${(e as Error).message}`); } };

const plainHttp = env.TLS === 'off', port = int('PORT', 8443);

if (process.argv.includes('--setup-link')) {
  // Behind a proxy (TLS=off) the public address is plain https; override with PUBLIC_URL when it is not.
  const base = env.PUBLIC_URL?.replace(/\/+$/, '') || (plainHttp && env.PUBLIC_HOST ? `https://${env.PUBLIC_HOST}` : `https://${env.PUBLIC_HOST || 'localhost'}:${port}`);
  console.log(`管理员密码设置链接（24 小时内有效，只能用一次，请勿转发）：\n${base}/#join=${createSetup(dataDir)}.admin`);
  record('setup');
  process.exit(0);
}

const backupDir = resolve(env.BACKUP_DIR || join(dataDir, 'backups'));
const restore = process.argv.indexOf('--restore');
if (restore > 0) {
  // Only while the service is stopped: a running one would write its own data over it.
  const from = new Backups(dataDir, backupDir, () => {}).restore(process.argv[restore + 1] ?? 'latest');
  record('restore', basename(from));
  console.log(`已从备份恢复: ${from}\n恢复前的数据也已另存在 ${backupDir}`);
  process.exit(0);
}

// ---------- TLS ----------

if (!!env.TLS_CERT !== !!env.TLS_KEY) throw new Error('TLS_CERT 和 TLS_KEY 需要同时设置');
const realCert = !!(env.TLS_CERT && env.TLS_KEY);

function lanAddresses(): string[] {
  return Object.values(networkInterfaces()).flat().filter((i) => i && !i.internal && isIPv4(i.address)).map((i) => i!.address);
}

async function tlsFiles(): Promise<{ cert: string; key: string }> {
  if (realCert) return { cert: readFileSync(env.TLS_CERT!, 'utf8'), key: readFileSync(env.TLS_KEY!, 'utf8') };
  const c = join(dataDir, 'selfsigned.crt'), k = join(dataDir, 'selfsigned.key');
  if (!existsSync(c) || !existsSync(k) || new Date(new X509Certificate(readFileSync(c)).validTo).getTime() < Date.now() + 86_400_000) {
    const names = ['localhost', ...(env.PUBLIC_HOST ? [env.PUBLIC_HOST] : [])].filter((n) => !isIPv4(n));
    const ips = ['127.0.0.1', ...lanAddresses(), ...(env.PUBLIC_HOST && isIPv4(env.PUBLIC_HOST) ? [env.PUBLIC_HOST] : [])];
    const pems = await generate([{ name: 'commonName', value: 'SuiDesk self-signed' }], {
      keyType: 'ec', curve: 'P-256', algorithm: 'sha256', notAfterDate: new Date(Date.now() + 820 * 86_400_000),
      extensions: [
        { name: 'basicConstraints', cA: false, critical: true },
        { name: 'keyUsage', digitalSignature: true, critical: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: [...names.map((value) => ({ type: 2 as const, value })), ...ips.map((ip) => ({ type: 7 as const, ip }))] },
      ],
    });
    writeFileSync(k, pems.private, { mode: 0o600 });
    writeFileSync(c, pems.cert);
  }
  return { cert: readFileSync(c, 'utf8'), key: readFileSync(k, 'utf8') };
}

// ---------- relay ----------

function persistedSecret(name: string): string {
  const f = join(dataDir, name), old = existsSync(f) ? readFileSync(f, 'utf8').trim() : '';
  if (/^[\x21-\x7e]{32,}$/.test(old)) return old;
  // Missing, or damaged: an empty secret would let anyone use the relay. Clients simply get new credentials.
  const secret = randomBytes(32).toString('hex');
  writeSafe(f, secret);
  return secret;
}

const turnPort = int('TURN_PORT', 3478), turnsPort = realCert ? int('TURNS_PORT', 5349) : 0;
const externalTurn = (env.EXTERNAL_TURN_URLS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
if (externalTurn.length && !env.TURN_SECRET) throw new Error('使用外部 TURN 时必须设置 TURN_SECRET');
const relayOn = flag('RELAY', true) && !externalTurn.length;
const turnSecret = env.TURN_SECRET || persistedSecret('turn-secret');
const extraStun = (env.EXTRA_STUN ?? '').split(',').map((s) => s.trim()).filter(Boolean);

function externalIp(): string {
  if (env.EXTERNAL_IP) {
    if (!isIPv4(env.EXTERNAL_IP)) throw new Error('EXTERNAL_IP 必须是 IPv4 地址');
    return env.EXTERNAL_IP;
  }
  const all = lanAddresses();
  return all.find(isPublicV4) ?? all[0] ?? '127.0.0.1';
}

function iceServers(host: string, sid: string, account: string | null): IceServer[] {
  const out: IceServer[] = extraStun.length ? [{ urls: extraStun }] : [];
  const cred = () => turnCredentials(turnSecret, `${account}.${createHash('sha256').update(sid).digest('hex').slice(0, 16)}`, 12 * 3600);
  if (externalTurn.length) return !account ? out : [...out, { urls: externalTurn, ...cred() }];
  const h = env.PUBLIC_HOST || host;
  if (!relayOn) return out;
  out.push({ urls: [`stun:${h}:${turnPort}`] });
  if (!account) return out;
  const urls = [`turn:${h}:${turnPort}?transport=udp`, `turn:${h}:${turnPort}?transport=tcp`];
  if (turnsPort) urls.push(`turns:${h}:${turnsPort}?transport=tcp`);
  out.push({ urls, ...cred() });
  return out;
}

// ---------- static web client: read once at start, so request paths never touch the disk ----------

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
};
const webDir = env.WEB_DIR ? resolve(env.WEB_DIR) : join(here, '../web');
const files = new Map<string, { body: Buffer; type: string; etag: string }>();
if (existsSync(webDir)) {
  for (const e of readdirSync(webDir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !TYPES[extname(e.name)]) continue;
    const full = join(e.parentPath, e.name), body = readFileSync(full);
    files.set('/' + relative(webDir, full).replaceAll('\\', '/'), { body, type: TYPES[extname(e.name)], etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 20)}"` });
  }
} else log(`未找到网页客户端目录 ${webDir}，仅提供信令服务`);

const trustProxy = flag('TRUST_PROXY');
const HOST_RE = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:\d+)?$/i;

function clientIp(req: http.IncomingMessage): string {
  if (trustProxy) {
    const fwd = String(req.headers['x-forwarded-for'] ?? '').split(',').pop()!.trim();
    if (fwd) return plainIp(fwd);
  }
  return plainIp(req.socket.remoteAddress ?? '');
}

/** Installers for signed-in devices only: each one is over 100 MB of traffic. What they may install is decided by the signature, not by this server. */
const updateDir = resolve(env.UPDATE_DIR || join(dataDir, 'updates'));
function sendUpdate(req: http.IncomingMessage, res: http.ServerResponse, name: string): void {
  const file = join(updateDir, name);
  if (!accounts.auth(/^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1])) { res.writeHead(401).end(); return; }
  if ((name !== 'win.json' && !UPDATE_FILE.test(name)) || !existsSync(file)) { res.writeHead(404).end(); return; }
  const size = statSync(file).size, from = Number(/^bytes=(\d{1,12})-$/.exec(req.headers.range ?? '')?.[1] ?? 0);
  if (from >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return; }
  res.writeHead(from ? 206 : 200, { 'Content-Type': name.endsWith('.json') ? 'application/json' : 'application/octet-stream', 'Content-Length': size - from, 'Cache-Control': 'private, no-store', ...(from ? { 'Content-Range': `bytes ${from}-${size - 1}/${size}` } : {}) });
  if (req.method === 'HEAD') { res.end(); return; }
  const s = createReadStream(file, { start: from });
  s.on('error', () => res.destroy()); res.on('close', () => s.destroy());
  s.pipe(res);
}

/** The browser is on HTTPS, with us or with the proxy in front of us. */
const viaTls = (req: http.IncomingMessage): boolean => realCert || (trustProxy && req.headers['x-forwarded-proto'] === 'https');

function onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  const host = HOST_RE.test(req.headers.host ?? '') ? req.headers.host! : '';
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', [
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data: blob:", 'media-src blob:',
    `connect-src 'self'${host ? ` wss://${host}${plainHttp && !viaTls(req) ? ` ws://${host}` : ''}` : ''}`,
    "manifest-src 'self'", "worker-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ].join('; '));
  if (viaTls(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
  const path = (req.url ?? '/').split('?')[0];
  if (path === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok'); return; }
  if (path.startsWith('/update/')) { sendUpdate(req, res, path.slice(8)); return; }
  const f = files.get(path === '/' ? '/index.html' : path);
  if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404'); return; }
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('ETag', f.etag);
  if (req.headers['if-none-match'] === f.etag) { res.writeHead(304).end(); return; }
  res.writeHead(200, { 'Content-Type': f.type, 'Content-Length': f.body.length });
  res.end(req.method === 'HEAD' ? undefined : f.body);
}

// ---------- wiring ----------

const backups = new Backups(dataDir, backupDir, () => { const a = devices.flush(), b = accounts.flush(); if (!a || !b) throw new Error('数据没有写入磁盘'); });
for (const r of backups.repair()) { log(`警告: ${r.file} 已损坏，已改用 ${r.from}。损坏的文件另存为 ${r.file}.damaged`); record('restore', `${r.file} ← ${basename(r.from)}`); }
const devices = new DeviceStore(join(dataDir, 'devices.json'), log);
const accounts = new Accounts(join(dataDir, 'accounts.json'), Date.now, log);
backups.start(log);
let turn: TurnServer | undefined;
const hub = new Hub({ accounts, devices, backups, audit, iceServers, stopRelay: (id) => turn?.stopAccount(id), log });

const tlsOpts = plainHttp ? null : await tlsFiles();
const server = tlsOpts ? https.createServer({ ...tlsOpts, minVersion: 'TLSv1.2' }, onRequest) : http.createServer(onRequest);
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE, perMessageDeflate: false });
const perIp = new Map<string, number>();
const alive = new WeakMap<WebSocket, boolean>();
const allowedOrigins = new Set(['app://suidesk', ...(env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean)]);

server.on('upgrade', (req, socket, head) => {
  const deny = (code: string) => { socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`); };
  socket.on('error', () => {});
  if ((req.url ?? '').split('?')[0] !== '/ws') return deny('404 Not Found');
  const host = HOST_RE.exec(req.headers.host ?? ''), origin = req.headers.origin;
  if (!host) return deny('400 Bad Request');
  if (origin && !allowedOrigins.has(origin)) {
    let same = false;
    try { same = new URL(origin).host === new URL(`${origin.split(':')[0]}://${host[0]}`).host; } catch {}
    if (!same) return deny('403 Forbidden');
  }
  const ip = clientIp(req), bucket = ipBucket(ip), open = perIp.get(bucket) ?? 0;
  if (open >= int('MAX_CONN_PER_IP', 60)) return deny('429 Too Many Requests');
  wss.handleUpgrade(req, socket, head, (ws) => {
    perIp.set(bucket, (perIp.get(bucket) ?? 0) + 1);
    alive.set(ws, true);
    const conn = hub.connect({ send: (s) => { if (ws.readyState === ws.OPEN) ws.send(s); }, close: () => ws.close() }, ip, host[1]);
    ws.on('pong', () => alive.set(ws, true));
    ws.on('message', (d, binary) => { if (binary) ws.close(); else conn.message(d.toString()); });
    ws.on('error', () => {});
    ws.on('close', () => {
      const n = (perIp.get(bucket) ?? 1) - 1;
      n > 0 ? perIp.set(bucket, n) : perIp.delete(bucket);
      conn.close();
    });
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!alive.get(ws)) { ws.terminate(); continue; }
    alive.set(ws, false);
    ws.ping();
  }
}, 25_000).unref();

const bind = env.BIND || undefined;
if (relayOn) {
  const ip = externalIp();
  turn = new TurnServer({
    port: turnPort, tlsPort: turnsPort || undefined, tls: tlsOpts ? () => tlsOpts : undefined,
    secret: turnSecret, externalIp: ip, minPort: int('RELAY_MIN_PORT', 49160), maxPort: int('RELAY_MAX_PORT', 49659),
    allowPrivatePeers: flag('RELAY_ALLOW_PRIVATE'), maxAllocations: int('RELAY_MAX_ALLOCATIONS', 400),
    maxPerUser: 32, maxMbps: int('RELAY_MAX_MBPS', 50), onUsage: (id, n) => hub.usage(id, n), mayRelay: (id) => hub.mayRelay(id), log,
  });
  await turn.start();
  log(`STUN/TURN: 端口 ${turnPort} (UDP+TCP)${turnsPort ? `, ${turnsPort} (TLS)` : ''}，中转地址 ${ip}`);
  if (!isPublicV4(ip)) log(`提示: 中转地址是内网 IP，只适合局域网。公网部署请设置 EXTERNAL_IP=<服务器公网 IP>`);
}

server.listen(port, bind, () => {
  log(`信令与网页: ${plainHttp ? 'http' : 'https'}://${env.PUBLIC_HOST || lanAddresses()[0] || 'localhost'}:${port}`);
  if (plainHttp) log('警告: TLS=off，只能放在 HTTPS 反向代理后面使用');
  if (tlsOpts && !realCert) log(`自签名证书 SHA-256 指纹（首次连接时请核对）:\n  ${new X509Certificate(tlsOpts.cert).fingerprint256}`);
  if (!accounts.hasAdmin) log('还没有管理员。用同样的环境变量加 --setup-link 参数再运行一次，获取设置链接');
  if (env.ACCESS_KEY) log('提示: ACCESS_KEY 已不再使用，改为账号登录');
});

if (realCert) {
  let last = tlsOpts!.cert;
  setInterval(async () => {
    try {
      const next = await tlsFiles();
      if (next.cert === last) return;
      last = next.cert;
      (server as https.Server).setSecureContext(next);
      turn?.setTlsContext(next);
      log('已重新加载 TLS 证书');
    } catch (e) { log(`重新加载证书失败: ${(e as Error).message}`); }
  }, 3600_000).unref();
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { hub.flush(); devices.flush(); accounts.flush(); process.exit(0); });
