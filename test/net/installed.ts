/** What every test of the really installed Windows version needs: our own server, the program, and somebody watching from outside. */
import './guard.ts';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron, chromium } from 'playwright-core';
import type { ElectronApplication, Page } from 'playwright-core';
import { createAccounts, setupLink, signInDesktop } from './signin.ts';

export const DIR = 'C:\\Program Files\\SuiDesk', APP = process.env.SUIDESK_APP ?? `${DIR}\\SuiDesk.exe`, PW = 'Unattended-77';
const shots = 'test-output';
mkdirSync(shots, { recursive: true });
export const tmp = (n: string) => mkdtempSync(join(tmpdir(), `suidesk-${n}-`));
/** Never hang without a word: tells the last thing that was waited for. */
let at = 'start';
setTimeout(() => { console.log(`::error::STUCK after: ${at}`); process.exit(2); }, 9 * 60_000).unref();
export const until = async <T>(what: string, fn: () => Promise<T | false | null | undefined>, ms = 30_000): Promise<T> => {
  at = what;
  let last: unknown;
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } }
  throw new Error(`timeout: ${what}${last ? ` (${last})` : ''}`);
};
export const pass = (s: string) => { at = `PASS ${s}`; console.log(`::notice::PASS ${s}`); };
export const esc = (s: string) => s.replace(/%/g, '%25').replace(/\r?\n/g, '%0A');
// PowerShell 7, which starts this test, leaves its own module folders behind; Windows PowerShell cannot load those.
export const PS_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'));
export const ps = (c: string, timeout = 40_000) => execFileSync('powershell.exe', ['-NoProfile', '-Command', c], { encoding: 'utf8', timeout, env: PS_ENV, maxBuffer: 64 << 20 }).trim();
export const running = (s: string) => ps(`(Get-Service ${s}).Status`) === 'Running';
/** Empty while a protected desktop is in front: programs of the user may not even ask for its name. */
export const desktopNow = () => ps(`Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32")] public static extern IntPtr OpenInputDesktop(uint f, bool i, uint a); [DllImport("user32", CharSet=CharSet.Unicode)] public static extern bool GetUserObjectInformationW(IntPtr h, int i, System.Text.StringBuilder b, int n, out int l);'; $d=[W.U]::OpenInputDesktop(0,$false,1); $b=New-Object Text.StringBuilder 200; $l=0; [void][W.U]::GetUserObjectInformationW($d,2,$b,400,[ref]$l); "$b"`);

/** Also works after uninstalling, when Windows no longer knows who wrote these. */
export const serviceLog = () => { try { return ps(`Get-EventLog -LogName Application -Source SuiDesk -Newest 25 -ErrorAction SilentlyContinue | ForEach-Object { $s = $_.ReplacementStrings -join ' '; $_.TimeGenerated.ToString('HH:mm:ss') + ' ' + $s.Substring(0,[Math]::Min(300,$s.Length)) }`); } catch (x) { return String(x); } };
/** Why the stand-in runs or does not: both services, what was handed over (only whether it is there) and the programs. */
export const standIn = () => { try { return ps(`$c=$null; try { $m=Get-ItemProperty 'HKLM:\\SOFTWARE\\SuiDesk\\Machine' -ErrorAction Stop; if($m.Config){ $c=$m.Config | ConvertFrom-Json } } catch {}
  (Get-CimInstance Win32_Service -Filter "Name LIKE 'SuiDesk%'" | ForEach-Object { "$($_.Name)=$($_.State)/$($_.ProcessId)/$($_.ExitCode)" }) -join ' '
  "owner=$([bool]$m.Owner) config=$([bool]$c) on=$($c.on) token=$([bool]$c.settings.token) key=$([bool]$c.key) perm=$([bool]$c.perm) samecode=$($c.perm.id -eq $c.id)"
  (Get-CimInstance Win32_Process -Filter "Name LIKE 'SuiDesk%'" | Where-Object { $_.CommandLine -notmatch '--type=' } | ForEach-Object { "$($_.ProcessId):$($_.Name)@$($_.CreationDate.ToString('HH:mm:ss')) $(if($_.CommandLine -match '--machine-host| service| host| agent'){$Matches[0]})" }) -join ' | '`).replace(/\r?\n/g, ' ; '); } catch (e) { return String(e).slice(0, 300); } };
const scm = () => { try { return ps(`Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='Service Control Manager';StartTime=(Get-Date).AddMinutes(-6)} -ErrorAction SilentlyContinue | Where-Object { $_.Message -match 'SuiDesk|\u968F\u63A7|timeout|timed out' } | Select-Object -First 12 | ForEach-Object { $_.TimeCreated.ToString('HH:mm:ss') + ' ' + $_.Id + ' ' + ($_.Message -split "\n")[0] }`); } catch (e) { return String(e).slice(0, 300); } };
/** After the program was closed. Tells every change on the way. */
export async function takenOver(ms = 40_000): Promise<number> {
  const began = Date.now(), said: string[] = []; let last = '';
  try {
    await until('the service takes over', async () => { const s = standIn(); if (s !== last) { last = s; said.push(`${((Date.now() - began) / 1000).toFixed(1)} s ${s}`); } return /SuiDeskHost=Running/.test(s); }, ms);
  } catch (e) { console.log('::error::stand-in ' + esc(said.join('\n')).slice(0, 3500)); throw e; }
  return Math.round((Date.now() - began) / 1000);
}
/** What is on the screen of this computer, in words. */
const windows = () => { try { return `desktop “${desktopNow()}”\n` + ps(`Add-Type -TypeDefinition 'using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices; public class T { delegate bool P(IntPtr h, IntPtr l); [DllImport("user32")] static extern bool EnumWindows(P p, IntPtr l); [DllImport("user32")] static extern bool EnumChildWindows(IntPtr h, P p, IntPtr l); [DllImport("user32")] static extern bool IsWindowVisible(IntPtr h); [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder b, int n); [DllImport("user32")] static extern int GetWindowThreadProcessId(IntPtr h, out int p); public static List<string> All() { var l = new List<string>(); EnumWindows((h, x) => { var b = new StringBuilder(300); int p; GetWindowTextW(h, b, 300); GetWindowThreadProcessId(h, out p); if (IsWindowVisible(h) && b.Length > 0) { string s = p + " " + b + ": "; EnumChildWindows(h, (c, y) => { var d = new StringBuilder(200); GetWindowTextW(c, d, 200); if (d.Length > 0) s += "[" + d + "] "; return true; }, IntPtr.Zero); l.Add(s.Length > 400 ? s.Substring(0, 400) : s); } return true; }, IntPtr.Zero); return l; } }'; [T]::All() | ForEach-Object { $_ + ' ' + (Get-Process -Id ($_ -split ' ')[0]).Name }`); } catch (e) { return String(e).slice(0, 500); } };

/** `profile`: folder for the program's settings; without it the program uses the one it really uses. */
export async function start(port: number, profile: string | null = tmp('user')) {
  const url = `http://localhost:${port}`, srvEnv = { TLS: 'off', PORT: String(port), TURN_PORT: String(port - 5000), PUBLIC_HOST: 'localhost', DATA_DIR: tmp('srv') };
  const server = spawn(process.execPath, ['dist/server/server.mjs'], { env: { ...process.env, ...srvEnv }, stdio: 'inherit' });
  const said: string[] = [], seen: string[] = [], browser = await chromium.launch({ channel: 'msedge' });
  await until('server', async () => (await fetch(`${url}/healthz`)).ok);
  const t = {
    url, browser, server, seen, code: 0, user: undefined as unknown as Page, app: undefined as unknown as { a: ElectronApplication; home: Page },
    async launch() {
      const a = await _electron.launch({ executablePath: APP, args: [], env: { ...process.env, SUIDESK_SERVER: url, ...(profile ? { SUIDESK_PROFILE: profile } : {}) } as Record<string, string> });
      a.process().stderr?.on('data', (d) => { for (const l of String(d).split('\n')) if (l.trim()) { said.push(l.slice(0, 200)); if (said.length > 25) said.shift(); } });
      t.app = { a, home: await until('home window', async () => a.windows().find((w) => w.url().includes('index.html'))) };
    },
    /** One customer, signed in on this computer and in a browser. */
    async signIn() { t.user = (await createAccounts(browser, setupLink(srvEnv, url), 'alice')).user; await signInDesktop(t.app.home, 'alice'); },
    state: () => t.app.home.evaluate(() => window.desk!.app!.state()),
    shot: (n: string) => t.user.screenshot({ path: join(shots, `${n}.png`) }),
    /** Coarse look at the remote picture, to tell whether it changed. */
    look: () => t.user.evaluate(() => { const v = document.querySelector('video')!, c = document.createElement('canvas'); c.width = 64; c.height = 36; const x = c.getContext('2d')!; x.drawImage(v, 0, 0, 64, 36); return [...x.getImageData(0, 0, 64, 36).data].filter((_, i) => i % 4 !== 3); }),
    /** The remote picture in letters: the only way to see it from outside when a test fails in the cloud. */
    sketch: () => t.user.evaluate(() => { const v = document.querySelector('video')!, W = 100, H = 28, c = document.createElement('canvas'); c.width = W; c.height = H; const x = c.getContext('2d')!; x.drawImage(v, 0, 0, W, H); const d = x.getImageData(0, 0, W, H).data, g = Array.from({ length: W * H }, (_, i) => (d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3), lo = Math.min(...g), hi = Math.max(...g) - lo || 1; return Array.from({ length: H }, (_, y) => g.slice(y * W, y * W + W).map((b) => '_.:-=+*#%@'[Math.floor((b - lo) / hi * 9.99)]).join('')).join('\n'); }),
    async open() {
      const { user } = t;
      await user.reload();
      await until('computer listed', () => user.locator('button.item:not([disabled])').count(), 60_000);
      await user.locator('button.item:not([disabled])').first().click();
      await user.getByLabel('密码', { exact: true }).fill(PW); await user.getByRole('button', { name: '连接', exact: true }).click();
      await until('picture', () => user.evaluate(() => (document.querySelector('video')?.videoWidth ?? 0) > 0));
    },
    /** Moves the remote pointer to this part of the screen and waits until it is there. */
    async pointer(fx: number, fy: number) {
      const b = (await t.user.locator('video').boundingBox())!;
      await until('remote pointer', async () => {
        await t.user.mouse.move(b.x + fx * b.width + Math.random() * 2, b.y + fy * b.height);
        const [x, y, w, h] = ps('Add-Type -AssemblyName System.Windows.Forms; $p=[Windows.Forms.Cursor]::Position; $s=[Windows.Forms.Screen]::PrimaryScreen.Bounds; "$($p.X) $($p.Y) $($s.Width) $($s.Height)"').split(' ').map(Number);
        return Math.abs(x / w - fx) < 0.02 && Math.abs(y / h - fy) < 0.02;
      });
    },
    async failed(e: unknown) {
      t.code = 1;
      console.log('::error::FAIL ' + esc(String((e as Error).stack)).slice(0, 1500));
      console.log('::error::service log ' + esc(serviceLog()).slice(0, 3000));
      console.log('::error::services ' + esc(`${standIn()}\n${scm()}`).slice(0, 3000));
      console.log('::error::app log ' + said.join('%0A').slice(0, 3000));
      console.log('::error::windows ' + esc(windows()).slice(0, 2500));
      if (t.user) seen.push(await t.sketch().catch(() => ''));
      for (const s of seen) console.log('::error::page picture%0A' + esc(s));
      if (t.user) { await t.shot('fail').catch(() => {}); console.log('::error::page ' + (await t.user.innerText('body').catch(() => '')).replace(/\n/g, ' ').slice(0, 400)); }
    },
  };
  return t;
}
export async function finish(t: Awaited<ReturnType<typeof start>>): Promise<never> {
  await Promise.race([Promise.all([t.browser.close(), t.app?.a.close().catch(() => {})]), new Promise((r) => setTimeout(r, 15_000))]); t.server.kill();
  process.exit(t.code);
}
