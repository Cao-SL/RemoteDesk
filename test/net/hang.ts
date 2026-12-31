/**
 * The installed Windows version with its program closed: the part that answers in its place hangs. Nobody sits there to notice,
 * so the service has to end it, and the computer has to be reachable again. Needs the installer to have run already.
 */
import { finish, pass, ps, PW, running, start, until } from './installed.ts';

const t = await start(18943), { open, pointer, state } = t;
const main = () => ps(`Get-CimInstance Win32_Process -Filter "Name='SuiDesk.exe'" | Where-Object { $_.CommandLine -match '--machine-host' -and $_.CommandLine -notmatch '--type=' } | ForEach-Object { $_.ProcessId }`);
try {
  await t.launch(); await t.signIn();
  await until('online', async () => { const s = await state(); return s.link === 'online' && s.service; });
  const err = await t.app.home.evaluate((p) => window.desk!.app!.setUnattended(p), PW); if (err) throw new Error(`setUnattended: ${err}`);
  await until('settings handed over', async () => ps("(Get-ItemProperty 'HKLM:\\SOFTWARE\\SuiDesk\\Machine' -ErrorAction SilentlyContinue).Config.Length") > '0');
  await t.app.a.close();
  await until('the service takes over', async () => running('SuiDeskHost'), 40_000);
  await open(); await pointer(0.3, 0.4); await t.user.getByLabel('断开连接').click();
  const pid = await until('its main process', async () => main());
  pass(`stand-in answers, process ${pid}`);
  ps(`Add-Type -Namespace W -Name N -MemberDefinition '[DllImport("ntdll")] public static extern int NtSuspendProcess(IntPtr h);'; $p=Get-Process -Id ${pid}; [W.N]::NtSuspendProcess($p.Handle)`);
  const began = Date.now(), next = await until('the service replaces it', async () => { const p = main(); return p && p !== pid && p; }, 180_000);
  pass(`a hanging stand-in is replaced after ${Math.round((Date.now() - began) / 1000)} s, process ${next}`);
  await open(); await pointer(0.6, 0.5);
  pass('reachable again');
} catch (e) { await t.failed(e); }
await finish(t);
