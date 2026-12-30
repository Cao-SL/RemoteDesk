/** Installs, uses everything that leaves traces, uninstalls while it is running, and looks for what stayed behind. Then installs again. */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DIR, esc, finish, pass, ps, PS_ENV, PW, running, start, until } from './installed.ts';

const DATA = join(process.env.APPDATA!, 'SuiDesk'), SETUP = resolve('release', readdirSync('release').find((f) => /^SuiDesk-Setup-.*\.exe$/.test(f))!);
const run = (exe: string, ...args: string[]) => execFileSync(exe, args, { timeout: 180_000, env: PS_ENV });
const lines = (s: string) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const services = () => lines(ps(`Get-CimInstance Win32_Service | ForEach-Object Name`)).filter((n) => /suidesk/i.test(n));
const sas = () => ps(`(Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System').SoftwareSASGeneration`);
/** What Windows itself notes down about every program that ever ran. */
const WINDOWS_OWN = /MuiCache|UserAssist|AppCompatFlags|\\bam\\|\\dam\\|FeatureUsage|HeapLeakDetection|AppSwitched|TaskFlow|\\Search\\|CloudStore|Notifications\\(Settings|Data)|Prefetch|\\WER\\|\\Recent\\|CrashDumps|DirectX\\UserGpu|\\Windows Defender\\|PushNotifications|CapabilityAccessManager|\\Diagnosis\\|Compatibility Assistant|\\INetCache\\|ActivitiesCache|SrumDB|\\Caches\\/i;
function traces(): string[] {
  const script = `$ErrorActionPreference='SilentlyContinue'
foreach ($r in 'C:\\Program Files','C:\\Program Files (x86)','C:\\ProgramData','C:\\Users') { cmd /c "dir /s /b /a \`"$r\\*suidesk*\`" 2>nul" | % { 'file ' + $_ } }
Get-ChildItem C:\\Users -Force | ? Name -match '随控' | % { 'file ' + $_.FullName }
foreach ($r in 'HKLM\\SOFTWARE','HKLM\\SYSTEM\\CurrentControlSet','HKU') { $k=''; reg query $r /f suidesk /s | % { if ($_ -match '^HKEY') { $k=$_; "reg $_" } elseif ($_ -match '^\\s') { "reg $k ::$_" } } }
Get-ScheduledTask | ? { $_.TaskName -match 'suidesk' } | % { 'task ' + $_.TaskName }
Get-CimInstance Win32_Process | ? { $_.Path -match 'suidesk' } | % { 'process ' + $_.Path }`;
  const l = lines(ps(`[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`, 170_000)).filter((x) => !WINDOWS_OWN.test(x) && !/\\Temp\\suidesk-/i.test(x));
  // Below a folder or key that is reported itself, the rest is noise.
  return l.filter((x) => !l.some((y) => y !== x && x.startsWith(y + '\\')));
}
const gone = () => until('uninstalled', async () => !existsSync(DIR) && ps(`@(Get-Process | Where-Object { $_.Name -match '^Un_|^Au_|SuiDesk' }).Count`) === '0', 120_000);
const shortcuts = () => [join(process.env.PUBLIC!, 'Desktop'), join(process.env.ProgramData!, 'Microsoft\\Windows\\Start Menu\\Programs')].flatMap((d) => readdirSync(d, { recursive: true }).map((f) => join(d, String(f)))).filter((f) => f.includes('随控'));

const t = await start(18843, null);
const online = () => until('online', async () => { const s = await t.state(); return s.link === 'online' && s.service; }, 60_000);
try {
  const sas0 = sas(), before = traces();
  if (before.length) throw new Error(`not a clean machine: ${before.join(' | ')}`);
  run(SETUP, '/S');
  if (!running('SuiDesk') || shortcuts().length !== 2) throw new Error(`installation incomplete: ${shortcuts().join()}`);
  await t.launch(); await t.signIn(); await online();
  await t.app.home.evaluate(() => window.desk!.app!.update({ autoStart: true }));
  const err = await t.app.home.evaluate((p) => window.desk!.app!.setUnattended(p), PW);
  if (err) throw new Error(`setUnattended: ${err}`);
  const id = (await t.state()).id;
  await t.app.a.close(); await until('stand-in runs', async () => running('SuiDeskHost'), 40_000); await new Promise((r) => setTimeout(r, 5000));
  await t.launch(); await online();
  // What Windows adds when somebody answers its firewall question.
  ps(`New-NetFirewallRule -DisplayName 'suidesk.exe' -Direction Inbound -Program '${DIR}\\SuiDesk.exe' -Action Allow | Out-Null`);
  pass(`in use before: ${traces().length} traces, starts with Windows, reachable before sign-in`);

  run(`${DIR}\\Uninstall SuiDesk.exe`, '/S'); await gone();
  pass('uninstalled while it was running');
  const left = traces().filter((x) => x !== `file ${DATA}`);
  if (left.length || services().length || shortcuts().length || sas() !== sas0) {
    for (let i = 0; i < left.length; i += 12) console.log('::error::left behind%0A' + esc(left.slice(i, i + 12).join('\n')).slice(0, 3500));
    t.code = 1; console.log(`::error::services ${services().join()}; shortcuts ${shortcuts().join()}; Ctrl+Alt+Del policy ${sas0 || 'unset'} -> ${sas() || 'unset'}`);
  } else pass('nothing left behind except the settings');
  if (!existsSync(join(DATA, 'config.json'))) throw new Error('settings were deleted without asking');

  run(SETUP, '/S');
  if (!running('SuiDesk')) throw new Error('service missing after installing again');
  await t.launch(); await online();
  if ((await t.state()).id !== id) throw new Error('another device code after installing again');
  pass('installed again: still signed in, same device code');

  run(`${DIR}\\Uninstall SuiDesk.exe`, '/S', '--delete-app-data'); await gone();
  if (existsSync(DATA)) throw new Error('settings are still there');
  pass('uninstalled together with the settings');
} catch (e) { await t.failed(e); }
await finish(t);
