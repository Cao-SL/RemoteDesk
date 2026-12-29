/**
 * The installed Windows version with its service, on a throw-away machine: lock screen seen and unlocked from the other side,
 * reachable after the program was closed, strangers kept away from the service. Needs the installer to have run already.
 */
import './guard.ts';
import { execFileSync, spawn } from 'node:child_process';
import { connect } from 'node:net';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron, chromium } from 'playwright-core';
import type { Page } from 'playwright-core';
import { createAccounts, setupLink, signInDesktop } from './signin.ts';

const APP = process.env.SUIDESK_APP ?? 'C:\\Program Files\\SuiDesk\\SuiDesk.exe', PW = 'Unattended-77', shots = 'test-output';
mkdirSync(shots, { recursive: true });
const tmp = (n: string) => mkdtempSync(join(tmpdir(), `suidesk-${n}-`));
/** Never hang without a word: tells the last thing that was waited for. */
let at = 'start';
setTimeout(() => { console.log(`::error::STUCK after: ${at}`); process.exit(2); }, 7 * 60_000).unref();
const until = async <T>(what: string, fn: () => Promise<T | false | null | undefined>, ms = 30_000): Promise<T> => {
  at = what;
  let last: unknown;
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } }
  throw new Error(`timeout: ${what}${last ? ` (${last})` : ''}`);
};
const pass = (s: string) => { at = `PASS ${s}`; console.log(`::notice::PASS ${s}`); };
// PowerShell 7, which starts this test, leaves its own module folders behind; Windows PowerShell cannot load those.
const PS_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'));
const ps = (c: string) => execFileSync('powershell.exe', ['-NoProfile', '-Command', c], { encoding: 'utf8', timeout: 40_000, env: PS_ENV }).trim();
const running = (s: string) => ps(`(Get-Service ${s}).Status`) === 'Running';
const desktopNow = () => ps(`Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32")] public static extern IntPtr OpenInputDesktop(uint f, bool i, uint a); [DllImport("user32", CharSet=CharSet.Unicode)] public static extern bool GetUserObjectInformationW(IntPtr h, int i, System.Text.StringBuilder b, int n, out int l);'; $d=[W.U]::OpenInputDesktop(0,$false,1); $b=New-Object Text.StringBuilder 200; $l=0; [void][W.U]::GetUserObjectInformationW($d,2,$b,400,[ref]$l); "$b"`);

const PORT = 18543, url = `http://localhost:${PORT}`, srvEnv = { TLS: 'off', PORT: String(PORT), TURN_PORT: '13578', PUBLIC_HOST: 'localhost', DATA_DIR: tmp('srv') };
const server = spawn(process.execPath, ['dist/server/server.mjs'], { env: { ...process.env, ...srvEnv }, stdio: 'inherit' });
const profile = tmp('user');
const said: string[] = [];
const launch = async () => {
  const a = await _electron.launch({ executablePath: APP, args: [], env: { ...process.env, SUIDESK_SERVER: url, SUIDESK_PROFILE: profile } as Record<string, string> });
  a.process().stderr?.on('data', (d) => { for (const l of String(d).split('\n')) if (l.trim()) { said.push(l.slice(0, 200)); if (said.length > 25) said.shift(); } });
  return { a, home: await until('home window', async () => a.windows().find((w) => w.url().includes('index.html'))) };
};
const browser = await chromium.launch({ channel: 'msedge' });
let code = 0, user!: Page, app = await launch();
const state = () => app.home.evaluate(() => window.desk!.app!.state());
const shot = (n: string) => user.screenshot({ path: join(shots, `${n}.png`) });
/** Coarse look at the remote picture, to tell whether it changed. */
const look = () => user.evaluate(() => { const v = document.querySelector('video')!, c = document.createElement('canvas'); c.width = 64; c.height = 36; const x = c.getContext('2d')!; x.drawImage(v, 0, 0, 64, 36); return [...x.getImageData(0, 0, 64, 36).data].filter((_, i) => i % 4 !== 3); });
/** The remote picture in letters: the only way to see it from outside when a test fails in the cloud. */
const seen: string[] = [];
const sketch = () => user.evaluate(() => { const v = document.querySelector('video')!, W = 100, H = 28, c = document.createElement('canvas'); c.width = W; c.height = H; const x = c.getContext('2d')!; x.drawImage(v, 0, 0, W, H); const d = x.getImageData(0, 0, W, H).data, g = Array.from({ length: W * H }, (_, i) => (d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3), lo = Math.min(...g), hi = Math.max(...g) - lo || 1; return Array.from({ length: H }, (_, y) => g.slice(y * W, y * W + W).map((b) => '_.:-=+*#%@'[Math.floor((b - lo) / hi * 9.99)]).join('')).join('\n'); });
const differs = (a: number[], b: number[]) => a.reduce((n, v, i) => n + (Math.abs(v - b[i]) > 24 ? 1 : 0), 0) / a.length;
const open = async () => {
  await user.reload();
  await until('computer listed', () => user.locator('button.item:not([disabled])').count(), 60_000);
  await user.locator('button.item:not([disabled])').first().click();
  await user.getByLabel('密码', { exact: true }).fill(PW); await user.getByRole('button', { name: '连接', exact: true }).click();
  await until('picture', () => user.evaluate(() => (document.querySelector('video')?.videoWidth ?? 0) > 0));
};
const pointer = async (fx: number, fy: number) => {
  const b = (await user.locator('video').boundingBox())!;
  await until('remote pointer', async () => {
    await user.mouse.move(b.x + fx * b.width + Math.random() * 2, b.y + fy * b.height);
    const [x, y, w, h] = ps('Add-Type -AssemblyName System.Windows.Forms; $p=[Windows.Forms.Cursor]::Position; $s=[Windows.Forms.Screen]::PrimaryScreen.Bounds; "$($p.X) $($p.Y) $($s.Width) $($s.Height)"').split(' ').map(Number);
    return Math.abs(x / w - fx) < 0.02 && Math.abs(y / h - fy) < 0.02;
  });
};

try {
  await until('server', async () => (await fetch(`${url}/healthz`)).ok);
  if (!running('SuiDesk')) throw new Error('service is not running');
  // Any other program gets no answer.
  const answer = await new Promise<string>((res) => { let t = ''; const s = connect('\\\\.\\pipe\\SuiDesk.Service', () => s.write('{"op":"hello","nonce":"0123456789abcdef"}\n')); s.on('data', (d) => { t += d; }); s.on('close', () => res(t)); s.on('error', () => res(t)); setTimeout(() => s.destroy(), 4000); });
  if (answer) throw new Error(`the service talks to strangers: ${answer.slice(0, 80)}`);
  const acl = ps(`(Get-Acl 'C:\\Program Files\\SuiDesk\\resources\\service\\SuiDeskService.exe').Access | Where-Object { $_.FileSystemRights -match 'Write|Modify|FullControl' -and $_.AccessControlType -eq 'Allow' } | ForEach-Object { $_.IdentityReference.Value }`).split(/\s*\r?\n\s*/);
  if (acl.some((n) => /\\Users$|Everyone|Authenticated/i.test(n))) throw new Error(`service file is writable by ${acl.join()}`);
  pass('service runs, ignores other programs, file is protected');

  ({ user } = await createAccounts(browser, setupLink(srvEnv, url), 'alice'));
  await signInDesktop(app.home, 'alice');
  await until('online', async () => { const s = await state(); return s.link === 'online' && s.service; });
  const err = await app.home.evaluate((p) => window.desk!.app!.setUnattended(p), PW);
  if (err) throw new Error(`setUnattended: ${err}`);
  const id = (await state()).id;
  pass('reachable before sign-in switched on');

  await open(); await pointer(0.3, 0.3); await pointer(0.7, 0.6); await shot('1-desktop');
  pass('normal desktop: picture and pointer through the service');
  const before = await look();

  // Pictures on the clipboard, both ways.
  const dark = (l: number[]) => l.reduce((a, b) => a + b, 0) / l.length;
  await user.evaluate(async () => {
    (window as any).got = 0; navigator.clipboard.write = async (i) => { (window as any).got = (await createImageBitmap(await i[0].getType('image/png'))).width; };
    const c = new OffscreenCanvas(321, 123); c.getContext('2d')!.fillRect(0, 0, 200, 100);
    const d = new DataTransfer(); d.items.add(new File([await c.convertToBlob()], 'x.png', { type: 'image/png' }));
    document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true }));
  });
  await until('picture in the remote clipboard', async () => ps('Add-Type -AssemblyName System.Windows.Forms; $i=[Windows.Forms.Clipboard]::GetImage(); if($i){"$($i.Width)x$($i.Height)"}') === '321x123');
  ps('Add-Type -AssemblyName System.Windows.Forms,System.Drawing; [Windows.Forms.Clipboard]::SetImage((New-Object Drawing.Bitmap 234,99))');
  await until('picture from the remote clipboard', async () => (await user.evaluate(() => (window as any).got)) === 234);
  pass('clipboard pictures in both directions');

  // Black monitors there, normal picture here.
  const curtains = () => ps(`Add-Type -Namespace W -Name C -MemberDefinition '[DllImport("user32", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowW(string c, string t); [DllImport("user32")] public static extern bool GetWindowDisplayAffinity(IntPtr h, out uint a); [DllImport("user32")] public static extern bool IsWindowVisible(IntPtr h);'; $h=[W.C]::FindWindowW([NullString]::Value, [string]::new([char[]](0x5C4F,0x5E55,0x5185,0x5BB9,0x5DF2,0x9690,0x85CF))); $a=0; if($h -ne 0 -and [W.C]::IsWindowVisible($h)){[void][W.C]::GetWindowDisplayAffinity($h,[ref]$a); "$a"} else {'none'}`);
  await user.getByLabel('更多').click(); const sw = user.locator('.row', { hasText: '隐藏对方屏幕内容' }).locator('input');
  await sw.click();
  await until('black window that is left out of the picture', async () => curtains() === '17');
  await user.waitForTimeout(1500); await shot('1b-hidden');
  if (dark(await look()) < dark(before) * 0.6) throw new Error('the picture that is sent went dark too');
  await sw.click(); await until('monitors are back', async () => curtains() === 'none');
  await user.getByLabel('更多').click();
  pass('monitors can be blacked out while the picture stays');
  await user.getByLabel('断开连接').click();

  await app.a.close();
  await until('the service takes over', async () => running('SuiDeskHost'), 40_000);
  pass('program closed: the service answers in its place');
  await open(); await user.waitForTimeout(1500); await shot('6-no-program');
  if (await user.locator('.files').count() || (await user.evaluate(() => document.querySelectorAll('[aria-label=文件传输]').length))) console.log('::warning::file button still shown');
  await pointer(0.25, 0.7); await pointer(0.6, 0.35);
  pass('picture and pointer without the program');
  const who = ps(`Get-CimInstance Win32_Process -Filter "Name='SuiDesk.exe'" | ForEach-Object { (Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User } | Sort-Object -Unique`);
  if (who !== 'SuiDeskHost') throw new Error(`network part runs as ${who}`);
  pass('the part that faces the network runs under its own account');

  app = await launch();
  await until('program takes over again', async () => { const l = (await state()).link, h = running('SuiDeskHost'); if (l === 'online' && !h) return true; throw new Error(`link ${l}, stand-in ${h ? 'still running' : 'stopped'}`); }, 40_000);
  if ((await state()).id !== id) throw new Error('device code changed');
  pass('program started again: same device code, service steps back');
  // Last, because this machine's password was set by force: signing in with it makes Windows forget the keys that protect stored logins.
  await open(); await user.waitForTimeout(1500); const normal = await look();
  ps('rundll32.exe user32.dll,LockWorkStation');
  await until('locked', async () => desktopNow() !== 'Default').catch((e) => { console.log('::warning::this machine cannot be locked: ' + e); });
  const lockable = desktopNow() !== 'Default';
  if (lockable) {
    await until('lock screen in the picture', async () => differs(normal, await look()) > 0.2);
    await user.waitForTimeout(1500); await shot('2-locked');
    pass('lock screen is visible');
    const v = (await user.locator('video').boundingBox())!; await user.mouse.click(v.x + v.width / 2, v.y + v.height / 2); 
    // Windows Server wants Ctrl+Alt+Del before it asks for the password; elsewhere it does no harm.
    await user.getByLabel('快捷操作').click(); await user.getByRole('button', { name: 'Ctrl+Alt+Del' }).click();
    await user.waitForTimeout(3500); await shot('3-prompt'); seen.push(await sketch());
    if (process.env.WIN_PASSWORD) {
      await user.keyboard.type(process.env.WIN_PASSWORD, { delay: 40 }); await user.waitForTimeout(500); await shot('4-typed'); seen.push(await sketch()); await user.keyboard.press('Enter');
      await until('unlocked by typing the password remotely', async () => desktopNow() === 'Default');
      await user.waitForTimeout(2500); await shot('5-unlocked'); await pointer(0.4, 0.4);
      pass('unlocked from the other side; normal picture is back');
    }
  }
  await user.getByLabel('断开连接').click();
  await app.home.evaluate(() => window.desk!.app!.setUnattended(null)); await app.a.close();
  await new Promise((r) => setTimeout(r, 9000));
  if (running('SuiDeskHost')) throw new Error('still reachable after switching it off');
  pass('switched off again');
} catch (e) {
  code = 1;
  console.log('::error::FAIL ' + String((e as Error).stack).replace(/%/g, '%25').replace(/\n/g, '%0A').slice(0, 1500));
  const log = (() => { try { return ps(`Get-WinEvent -FilterHashtable @{LogName='Application';ProviderName='SuiDesk'} -MaxEvents 25 -ErrorAction SilentlyContinue | ForEach-Object { $_.TimeCreated.ToString('HH:mm:ss') + ' ' + $_.Message.Substring(0,[Math]::Min(300,$_.Message.Length)) }`); } catch (x) { return String(x); } })();
  console.log('::error::service log ' + log.replace(/%/g, '%25').replace(/\r?\n/g, '%0A').slice(0, 3000));
  console.log('::error::app log ' + said.join('%0A').slice(0, 3000));
  if (user) seen.push(await sketch().catch(() => ''));
  for (const s of seen) console.log('::error::page picture%0A' + s.replace(/%/g, '%25').replace(/\n/g, '%0A'));
  if (user) { await shot('fail').catch(() => {}); console.log('::error::page ' + (await user.innerText('body').catch(() => '')).replace(/\n/g, ' ').slice(0, 400)); }
}
await Promise.race([Promise.all([browser.close(), app.a.close().catch(() => {})]), new Promise((r) => setTimeout(r, 15_000))]); server.kill();
process.exit(code);
