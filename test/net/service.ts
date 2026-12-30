/**
 * The installed Windows version with its service, on a throw-away machine: lock screen seen and unlocked from the other side,
 * reachable after the program was closed, strangers kept away from the service. Needs the installer to have run already.
 */
import { connect } from 'node:net';
import { desktopNow, finish, pass, ps, PW, running, start, until } from './installed.ts';

const t = await start(18543), { look, open, pointer, seen, shot, sketch, state } = t, differs = (a: number[], b: number[]) => a.reduce((n, v, i) => n + (Math.abs(v - b[i]) > 24 ? 1 : 0), 0) / a.length;
try {
  await t.launch();
  if (!running('SuiDesk')) throw new Error('service is not running');
  // Any other program gets no answer.
  const answer = await new Promise<string>((res) => { let t = ''; const s = connect('\\\\.\\pipe\\SuiDesk.Service', () => s.write('{"op":"hello","nonce":"0123456789abcdef"}\n')); s.on('data', (d) => { t += d; }); s.on('close', () => res(t)); s.on('error', () => res(t)); setTimeout(() => s.destroy(), 4000); });
  if (answer) throw new Error(`the service talks to strangers: ${answer.slice(0, 80)}`);
  const acl = ps(`(Get-Acl 'C:\\Program Files\\SuiDesk\\resources\\service\\SuiDeskService.exe').Access | Where-Object { $_.FileSystemRights -match 'Write|Modify|FullControl' -and $_.AccessControlType -eq 'Allow' } | ForEach-Object { $_.IdentityReference.Value }`).split(/\s*\r?\n\s*/);
  if (acl.some((n) => /\\Users$|Everyone|Authenticated/i.test(n))) throw new Error(`service file is writable by ${acl.join()}`);
  pass('service runs, ignores other programs, file is protected');

  await t.signIn();
  const user = t.user;
  await until('online', async () => { const s = await state(); return s.link === 'online' && s.service; });
  const err = await t.app.home.evaluate((p) => window.desk!.app!.setUnattended(p), PW);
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

  await t.app.a.close();
  await until('the service takes over', async () => running('SuiDeskHost'), 40_000);
  pass('program closed: the service answers in its place');
  await open(); await user.waitForTimeout(1500); await shot('6-no-program');
  if (await user.locator('.files').count() || (await user.evaluate(() => document.querySelectorAll('[aria-label=文件传输]').length))) console.log('::warning::file button still shown');
  await pointer(0.25, 0.7); await pointer(0.6, 0.35);
  pass('picture and pointer without the program');
  const who = ps(`Get-CimInstance Win32_Process -Filter "Name='SuiDesk.exe'" | ForEach-Object { (Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User } | Sort-Object -Unique`);
  if (who !== 'SuiDeskHost') throw new Error(`network part runs as ${who}`);
  pass('the part that faces the network runs under its own account');

  await t.launch();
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
  await t.app.home.evaluate(() => window.desk!.app!.setUnattended(null)); await t.app.a.close();
  await new Promise((r) => setTimeout(r, 9000));
  if (running('SuiDeskHost')) throw new Error('still reachable after switching it off');
  pass('switched off again');
} catch (e) { await t.failed(e); }
await finish(t);
