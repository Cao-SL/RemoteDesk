/** The installed version replaces itself with a newer signed one and comes back; a package that was tampered with is refused. */
import './guard.ts';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron, chromium } from 'playwright-core';
import { createAccounts, setupLink, signInDesktop } from './signin.ts';

const APP = 'C:\\Program Files\\SuiDesk\\SuiDesk.exe', NEXT = '9.9.9', PORT = 18643, url = `http://localhost:${PORT}`;
const tmp = (n: string) => mkdtempSync(join(tmpdir(), `suidesk-${n}-`)), pass = (s: string) => console.log(`::notice::PASS ${s}`);
const PS_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'));
const ps = (c: string) => execFileSync('powershell.exe', ['-NoProfile', '-Command', c], { encoding: 'utf8', timeout: 40_000, env: PS_ENV }).trim();
/** Never hang without a word: tells the last thing that was waited for. */
let at = 'start';
setTimeout(() => { console.log(`::error::STUCK after: ${at}`); process.exit(2); }, 7 * 60_000).unref();
const until = async <T>(what: string, fn: () => Promise<T | false | null | undefined>, ms = 40_000): Promise<T> => {
  at = what;
  let last: unknown;
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } }
  throw new Error(`timeout: ${what}${last ? ` (${last})` : ''}`);
};
const env = { TLS: 'off', PORT: String(PORT), TURN_PORT: '13678', PUBLIC_HOST: 'localhost', DATA_DIR: tmp('srv'), UPDATE_DIR: resolve('release/update') };
const server = spawn(process.execPath, ['dist/server/server.mjs'], { env: { ...process.env, ...env }, stdio: 'inherit' });
const version = () => ps(`(Get-Item '${APP}').VersionInfo.ProductVersion`), profile = tmp('user');
const app = await _electron.launch({ executablePath: APP, args: [], env: { ...process.env, SUIDESK_SERVER: url, SUIDESK_PROFILE: profile } as Record<string, string> });
const browser = await chromium.launch({ channel: 'msedge' });
let code = 0;
try {
  await until('server', async () => (await fetch(`${url}/healthz`)).ok);
  if ((await fetch(`${url}/update/win.json`)).status !== 401) throw new Error('updates are open to anyone');
  const home = await until('home window', async () => app.windows().find((w) => w.url().includes('index.html')));
  await createAccounts(browser, setupLink(env, url), 'alice'); await signInDesktop(home, 'alice');
  const state = () => home.evaluate(() => window.desk!.app!.state());
  await until('online', async () => { const s = await state(); return s.link === 'online' && s.service; });
  const old = version();
  const fetchIt = async () => { await home.evaluate(() => window.desk!.app!.checkUpdate()); const u = (await state()).update; if (u.step !== 'ready' || u.version !== NEXT) throw new Error(`update: ${JSON.stringify(u)}`); };
  await fetchIt(); pass(`found and downloaded ${NEXT}`);
  const dir = join(profile, 'update'), file = join(dir, readdirSync(dir).find((f) => f.endsWith('.exe'))!);
  writeFileSync(file, 'not what was signed');
  await home.evaluate(() => window.desk!.app!.installUpdate());
  await until('tampered package refused', async () => (await state()).update.step === 'failed');
  if (version() !== old) throw new Error('a tampered package changed the program');
  pass('tampered package refused by the service');
  await fetchIt();
  await home.evaluate(() => window.desk!.app!.installUpdate()).catch(() => {});
  await until('new version installed', async () => version().startsWith(NEXT), 180_000);
  await until('service is back', async () => ps('(Get-Service SuiDesk).Status') === 'Running', 60_000);
  const owner = await until('program is back for the user', async () => ps(`Get-CimInstance Win32_Process -Filter "Name='SuiDesk.exe'" | ForEach-Object { (Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User } | Sort-Object -Unique`), 60_000);
  if (owner.toLowerCase() !== process.env.USERNAME!.toLowerCase()) throw new Error(`came back as ${owner}`);
  pass(`updated ${old} -> ${version()}, service and program are running again`);
} catch (e) {
  code = 1;
  console.log('::error::FAIL ' + String((e as Error).stack).replace(/%/g, '%25').replace(/\n/g, '%0A').slice(0, 1500));
  const log = (() => { try { return ps(`Get-WinEvent -FilterHashtable @{LogName='Application';ProviderName='SuiDesk'} -MaxEvents 25 -ErrorAction SilentlyContinue | ForEach-Object { $_.TimeCreated.ToString('HH:mm:ss') + ' ' + $_.Message.Substring(0,[Math]::Min(300,$_.Message.Length)) }`); } catch (x) { return String(x); } })();
  console.log('::error::service log ' + log.replace(/%/g, '%25').replace(/\r?\n/g, '%0A').slice(0, 3000));
}
await browser.close(); await app.close().catch(() => {}); server.kill();
process.exit(code);
