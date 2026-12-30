/**
 * Administrator prompts of the really installed Windows version: seen from the other side, refused with the keyboard, accepted with
 * the mouse, the window that opens can be used, and all of it also works while the program itself is closed.
 */
import { rmSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { desktopNow, finish, pass, ps, PS_ENV, PW, running, start, until } from './installed.ts';

const PUB = 'C:\\Users\\Public\\', ANSWER = `${PUB}sd-answer.txt`, TYPED = `${PUB}sd-typed.txt`, POLICY = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System';
const read = (f: string) => { try { return readFileSync(f, 'utf8').replace(/^\uFEFF/, '').trim(); } catch { return ''; } };
const t = await start(18743), { open, look, seen, shot, state } = t;
/** The dialog: everything else on the protected desktop is dimmed. In picture pixels. */
const box = () => t.user.evaluate(() => {
  const v = document.querySelector('video')!, W = v.videoWidth, H = v.videoHeight, c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d')!; x.drawImage(v, 0, 0); const d = x.getImageData(0, 0, W, H).data, cols = new Uint32Array(W), rows = new Uint32Array(H);
  for (let y = 0; y < H; y++) for (let i = 0; i < W; i++) { const o = (y * W + i) * 4; if (Math.min(d[o], d[o + 1], d[o + 2]) > 200) { cols[i]++; rows[y]++; } }
  const range = (a: Uint32Array, n: number) => { const l = [...a].map((k, i) => (k > n ? i : -1)).filter((i) => i >= 0); return [l[0] ?? -1, l.at(-1) ?? -1]; };
  const [l, r] = range(cols, 40), [u, b] = range(rows, 80);
  // The two buttons, close together: the lowest line of the dialog with two long pieces that are not bright.
  for (let y = b - 8; y > b - (b - u) * 0.35; y--) {
    const runs: number[][] = [];
    for (let i = l + 12; i < r - 12; i++) { const o = (y * W + i) * 4; if (Math.min(d[o], d[o + 1], d[o + 2]) > 200) continue; const e = runs.at(-1); if (e && i - e[1] < 3) e[1] = i; else runs.push([i, i]); }
    const long = runs.filter(([p, q]) => q - p > 50);
    if (long.length === 2) return { W, H, l, r, u, b, yes: { x: (long[0][0] + long[0][1]) / 2, y: y - 8 }, runs: long };
  }
  return { W, H, l, r, u, b, yes: null, runs: [] };
});
/** Part of the picture in letters, fine enough to read. */
const close = (x: number, y: number) => t.user.evaluate(([cx, cy]) => { const v = document.querySelector('video')!, W = 110, H = 26, c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d')!; g.drawImage(v, cx - 110, cy - 39, 220, 78, 0, 0, W, H); const d = g.getImageData(0, 0, W, H).data, l = Array.from({ length: W * H }, (_, i) => (d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3), lo = Math.min(...l), hi = Math.max(...l) - lo || 1; return Array.from({ length: H }, (_, r) => l.slice(r * W, r * W + W).map((b) => '_.:-=+*#%@'[Math.floor((b - lo) / hi * 9.99)]).join('')).join('\n'); }, [x, y]);
const ask = () => {
  for (const f of [ANSWER, TYPED]) rmSync(f, { force: true });
  // Another administrator, because Windows never asks the built-in one that cloud machines are signed in with.
  // Not waited for: it ends when the prompt has been answered.
  spawn('powershell.exe', ['-NoProfile', '-Command', `$c=New-Object Management.Automation.PSCredential('carol',(ConvertTo-SecureString '${pw}' -AsPlainText -Force)); Start-Process powershell.exe -Credential $c -WorkingDirectory '${PUB}' -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','${PUB}sd-ask.ps1'`], { stdio: 'ignore', env: PS_ENV });
};
const prompted = async (name: string, normal: number[]) => {
  await until('administrator prompt', async () => desktopNow() !== 'Default');
  await until('prompt in the picture', async () => { const n = await look(); return n.reduce((k, v, i) => k + (Math.abs(v - normal[i]) > 16 ? 1 : 0), 0) / n.length > 0.03; });
  await t.user.waitForTimeout(1500); await shot(name);
};
const closed = () => until('prompt gone', async () => desktopNow() === 'Default');
const use = async (text: string) => {
  await until('elevated window', async () => read(TYPED) === 'ready');
  await t.user.waitForTimeout(1500); await t.user.keyboard.type(text, { delay: 60 });
  await until('text typed into the elevated window', async () => read(TYPED) === text);
  await shot(`window-${text}`);
};
const pw = 'c-' + Array.from({ length: 9 }, () => 'abcdefghkmnpqrstuvwxyz23456789'[randomInt(30)]).join('') + '7';

try {
  console.log(`::add-mask::${pw}`);
  const lua = ps(`(Get-ItemProperty '${POLICY}').EnableLUA`);
  if (lua !== '1') throw new Error(`this machine has administrator prompts switched off for good (EnableLUA=${lua})`);
  // Cloud machines answer every prompt with yes; back to what a normal computer does.
  ps(`Set-ItemProperty '${POLICY}' ConsentPromptBehaviorAdmin 2 -Type DWord; Set-ItemProperty '${POLICY}' PromptOnSecureDesktop 1 -Type DWord; New-LocalUser carol -Password (ConvertTo-SecureString '${pw}' -AsPlainText -Force) | Out-Null; Add-LocalGroupMember -SID S-1-5-32-544 -Member carol`);
  writeFileSync(`${PUB}sd-ask.ps1`, `try { Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile','-STA','-ExecutionPolicy','Bypass','-File','${PUB}sd-up.ps1'; Set-Content '${ANSWER}' 'accepted' } catch { Set-Content '${ANSWER}' ('refused ' + $_.Exception.Message) }`);
  writeFileSync(`${PUB}sd-up.ps1`, `Add-Type -AssemblyName System.Windows.Forms
$high = (whoami /groups) -match 'S-1-16-12288'
$f = New-Object Windows.Forms.Form -Property @{ Text='Elevated'; TopMost=$true; Width=500; Height=200; StartPosition='CenterScreen' }
$b = New-Object Windows.Forms.TextBox -Property @{ Width=400; Left=30; Top=50 }
$t = New-Object Windows.Forms.Timer -Property @{ Interval=60000 }; $t.Add_Tick({ $f.Close() }); $t.Start()
$b.Add_TextChanged({ [IO.File]::WriteAllText('${TYPED}', $b.Text); if ($b.Text.Length -ge 6) { $t.Interval = 3000 } }); $f.Controls.Add($b)
$f.Add_Shown({ $f.Activate(); [void]$b.Focus(); [IO.File]::WriteAllText('${TYPED}', $(if ($high) {'ready'} else {'not elevated'})) })
[void]$f.ShowDialog()`);

  await t.launch(); await t.signIn();
  await until('online', async () => { const s = await state(); return s.link === 'online' && s.service; });
  const err = await t.app.home.evaluate((p) => window.desk!.app!.setUnattended(p), PW);
  if (err) throw new Error(`setUnattended: ${err}`);
  await open(); await t.user.waitForTimeout(1500);

  let normal = await look(); ask(); await prompted('uac-1', normal);
  pass('administrator prompt is visible');
  await t.user.keyboard.press('Escape');
  await closed(); await until('refused', async () => /^refused/.test(read(ANSWER)), 10_000); // by itself it stays for two minutes
  pass('prompt refused with the keyboard');

  await t.user.waitForTimeout(1500); normal = await look(); ask(); await prompted('uac-2', normal);
  const b = await box(), v = (await t.user.locator('video').boundingBox())!, s = Math.min(v.width / b.W, v.height / b.H);
  console.log(`::notice::prompt at ${JSON.stringify(b)}`);
  if (!b.yes) throw new Error('buttons not found in the picture');
  const x = v.x + (v.width - b.W * s) / 2 + b.yes.x * s, y = v.y + (v.height - b.H * s) / 2 + b.yes.y * s;
  seen.push(await close(b.yes.x + 50, b.yes.y));
  await t.user.mouse.move(x - 30, y - 20); await t.user.mouse.move(x, y, { steps: 5 }); await t.user.waitForTimeout(500); await shot('uac-2-pointing'); seen.push(await close(b.yes.x + 50, b.yes.y));
  await t.user.mouse.click(x, y);
  await until('answered', async () => read(ANSWER)); await closed();
  if (read(ANSWER) === 'accepted') { pass('prompt accepted with the mouse'); await use('mouse1'); pass('the administrator window that opened takes the keyboard'); }
  else await t.failed(new Error(`mouse on Yes, answer: ${read(ANSWER)}`));
  await t.user.getByLabel('断开连接').click();

  await t.app.a.close();
  await until('the service takes over', async () => running('SuiDeskHost'), 40_000);
  await open(); await t.user.waitForTimeout(3000); normal = await look(); ask(); await prompted('uac-3', normal);
  await t.user.keyboard.press('Alt+y');
  await until('answered', async () => read(ANSWER)); await closed();
  if (read(ANSWER) !== 'accepted') throw new Error(`Alt+Y, answer: ${read(ANSWER)}`);
  await use('keys22');
  pass('the same without the program running');
  await t.user.getByLabel('断开连接').click();
} catch (e) { console.log(`::error::answer “${read(ANSWER)}”, window “${read(TYPED)}”`); await t.failed(e); }
await finish(t);
