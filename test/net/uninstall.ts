/** Installs, uses everything that leaves traces, uninstalls while it is running, and looks for what stayed behind. Then installs again. */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DIR, esc, finish, pass, ps, PS_ENV, PW, running, serviceLog, start, until } from './installed.ts';

const DATA = join(process.env.APPDATA!, 'SuiDesk'), SETUP = resolve('release', readdirSync('release').find((f) => /^SuiDesk-Setup-.*\.exe$/.test(f))!);
const run = (exe: string, ...args: string[]) => execFileSync(exe, args, { timeout: 180_000, env: PS_ENV });
const lines = (s: string) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const services = () => lines(ps(`Get-CimInstance Win32_Service | ForEach-Object Name`)).filter((n) => /suidesk/i.test(n));
const sas = () => ps(`(Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System').SoftwareSASGeneration`);
/** What Windows itself notes down about every program that ever ran. */
const WINDOWS_OWN = /MuiCache|\\UFH\\ARP|NotifyIconSettings|RunNotification|UserAssist|AppCompatFlags|\\bam\\|\\dam\\|FeatureUsage|HeapLeakDetection|AppSwitched|TaskFlow|\\Search\\|CloudStore|Notifications\\(Settings|Data)|Prefetch|\\WER\\|\\Recent\\|CrashDumps|DirectX\\UserGpu|\\Windows Defender\\|PushNotifications|CapabilityAccessManager|\\Diagnosis\\|Compatibility Assistant|\\INetCache\\|ActivitiesCache|SrumDB|\\Caches\\/i;
const reg = (key: string, ...more: string[]) => promisify(execFile)('reg.exe', ['query', key, ...more], { maxBuffer: 64 << 20, timeout: 100_000 }).then((r) => lines(r.stdout), (e) => { if (e.killed) throw new Error(`registry search too slow: ${key}`); return lines(String(e.stdout ?? '')); });
/** Everything below a folder that carries our name, down to a depth where programs keep their things: whole disks take too long. */
function files(dir: string, depth: number): string[] {
  let l; try { l = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return l.flatMap((e) => { const p = join(dir, e.name); return /suidesk|随控/i.test(e.name) ? [`file ${p}`] : e.isDirectory() && depth > 1 ? files(p, depth - 1) : []; });
}
const HUGE = /\\(Classes|Microsoft|WOW6432Node|Component Based Servicing|SideBySide|Installer|WINEVT|AppModel|Appx)$/i, CV = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion';
async function traces(): Promise<string[]> {
  const began = Date.now(), roots = ['HKU', 'HKLM\\SYSTEM\\CurrentControlSet\\Services', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList', `${CV}\\Installer\\Folders`];
  for (const k of ['HKEY_LOCAL_MACHINE\\SOFTWARE', CV]) roots.push(...(await reg(k)).filter((x) => x.startsWith(k + '\\') && !HUGE.test(x)));
  const found: string[] = [];
  await Promise.all(Array.from({ length: 6 }, async () => { for (let r; (r = roots.pop());) { let key = ''; for (const x of await reg(r, '/f', 'suidesk', '/s')) { if (x.startsWith('HKEY')) { key = x; if (/suidesk/i.test(x)) found.push(`reg ${x}`); } else if (/suidesk/i.test(x)) found.push(`reg ${key} :: ${x}`); } } }));
  for (const d of ['C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\Users', 'C:\\Windows\\ServiceProfiles', 'C:\\Windows\\Temp']) found.push(...files(d, 2));
  found.push(...files('C:\\ProgramData', 6));
  for (const u of [...readdirSync('C:\\Users').map((n) => `C:\\Users\\${n}`), 'C:\\Windows\\System32\\config\\systemprofile']) found.push(...['Desktop', 'AppData\\Roaming', 'AppData\\Local', 'AppData\\LocalLow'].flatMap((d) => files(join(u, d), 4)));
  found.push(...lines(ps(`Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object TaskName -match 'suidesk' | ForEach-Object { 'task ' + $_.TaskName }; Get-Process | Where-Object Path -match 'suidesk' | ForEach-Object { 'process ' + $_.Path }`)));
  const l = [...new Set(found)].filter((x) => !WINDOWS_OWN.test(x) && !/\\Temp\\suidesk-/i.test(x));
  console.log(`looked everywhere in ${Math.round((Date.now() - began) / 1000)} s: ${l.length}`);
  // Below a folder or key that is reported itself, the rest is noise.
  return l.filter((x) => !l.some((y) => y !== x && x.startsWith(y + '\\')));
}
const gone = () => until('uninstalled', async () => !existsSync(DIR) && ps(`@(Get-Process | Where-Object { $_.Name -match '^Un_|^Au_|SuiDesk' }).Count`) === '0', 120_000);
const shortcuts = () => [join(process.env.PUBLIC!, 'Desktop'), join(process.env.ProgramData!, 'Microsoft\\Windows\\Start Menu\\Programs')].flatMap((d) => readdirSync(d, { recursive: true }).map((f) => join(d, String(f)))).filter((f) => f.includes('随控'));

const t = await start(18843, null);
const online = () => until('online', async () => { const s = await t.state(); return s.link === 'online' && s.service; }, 60_000);
try {
  const sas0 = sas(), before = await traces();
  if (before.length) throw new Error(`not a clean machine: ${before.join(' | ')}`);
  run(SETUP, '/S');
  if (!running('SuiDesk') || shortcuts().length !== 2) throw new Error(`installation incomplete: ${shortcuts().join()}`);
  await t.launch(); await t.signIn(); await online();
  await t.app.home.evaluate(() => window.desk!.app!.update({ autoStart: true }));
  const err = await t.app.home.evaluate((p) => window.desk!.app!.setUnattended(p), PW);
  if (err) throw new Error(`setUnattended: ${err}`);
  const id = (await t.state()).id;
  await until('settings handed to the service', async () => ps(`(Get-ItemProperty 'HKLM:\\SOFTWARE\\SuiDesk\\Machine').Config.Length`));
  await t.app.a.close(); await until('stand-in runs', async () => running('SuiDeskHost'), 40_000); await new Promise((r) => setTimeout(r, 5000));
  await t.launch(); await online();
  // What Windows adds when somebody answers its firewall question.
  ps(`New-NetFirewallRule -DisplayName 'suidesk.exe' -Direction Inbound -Program '${DIR}\\SuiDesk.exe' -Action Allow | Out-Null`);
  pass(`in use before: ${(await traces()).length} traces, starts with Windows, reachable before sign-in`);

  run(`${DIR}\\Uninstall SuiDesk.exe`, '/S'); await gone();
  pass('uninstalled while it was running');
  const left = (await traces()).filter((x) => x !== `file ${DATA}`);
  if (left.length || services().length || shortcuts().length || sas() !== sas0) {
    for (let i = 0; i < left.length; i += 12) console.log('::error::left behind%0A' + esc(left.slice(i, i + 12).join('\n')).slice(0, 3500));
    console.log('::error::service log ' + esc(serviceLog()).slice(0, 3000));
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
