import {
  app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, nativeImage, net, powerMonitor, powerSaveBlocker, protocol, screen, session, systemPreferences, Tray,
} from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import { spawn } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { release } from 'node:os';
import { join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import tls from 'node:tls';
import { passwordProblem } from '../shared/account.ts';
import { generatePassword, stretchPassword } from '../shared/auth.ts';
import { createSharedKey } from '../shared/identity.ts';
import { b64 } from '../shared/bytes.ts';
import type { AppState, Desk, HostConfig, HostLink, HostSessionInfo, Settings, ViewerLaunch } from '../shared/desk.ts';
import { APP_NAME, formatId, ID_RE, MAX_CLIP, normalizeId, safeLabel } from '../shared/protocol.ts';
import type { DisplayInfo, InputMsg, Shortcut } from '../shared/protocol.ts';
import { Clip } from './clip.ts';
import { Diag } from './diag.ts';
import * as files from './files.ts';
import { InputController, listDisplays as ownDisplays, placedDisplays } from './input/controller.ts';
import type { Placed } from './input/controller.ts';
import type { Injector } from './input/types.ts';
import { mapPort, unmapAll, unmapPort } from './portmap.ts';
import { SystemService } from './service.ts';
import { Updater } from './updater.ts';
import { builtIn, Store } from './store.ts';
import { ownMacs, wake } from './wake.ts';
import { Watch } from './watch.ts';

if (process.env.SUIDESK_PROFILE) app.setPath('userData', process.env.SUIDESK_PROFILE);
app.setAppUserModelId('com.suidesk.app');
app.enableSandbox();
// Peers exchange candidates end-to-end encrypted after authentication, so real LAN addresses are safe to use and connect faster.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

/** Started by the Windows service under its own account while nobody is signed in: no windows, only the connection. */
const MACHINE = process.argv.includes('--machine-host');
if (MACHINE) app.disableHardwareAcceleration();

const diag = new Diag(!MACHINE);
const ORIGIN = 'app://suidesk';
const webRoot = join(__dirname, '../desk-web');
type Role = Desk['role'] | 'curtain';
const roles = new Map<number, Role>();
const launches = new Map<number, ViewerLaunch>();

let store: Store;
let service: SystemService | null = null;
let updater: Updater | null = null;
let input: InputController;
let main: BrowserWindow | null = null, host: BrowserWindow | null = null, bar: BrowserWindow | null = null, tray: Tray | null = null;
let link: HostLink = 'connecting', sessions: HostSessionInfo[] = [];
let tempPlain = '', tempHash: string | null = null;
let nextDisplay = '', quitting = false, blocker = -1;
const clip = new Clip();
let curtains: BrowserWindow[] = [], curtainTimer: NodeJS.Timeout | undefined;
const rejectedCerts = new Map<string, string>();

// ---------- windows ----------

const WHO: Partial<Record<Role, string>> = { app: '主界面', host: '被控', viewer: '控制' };
function createWindow(role: Role, page: string, o: Electron.BrowserWindowConstructorOptions): BrowserWindow {
  const w = new BrowserWindow({
    show: false, backgroundColor: '#0f1218', autoHideMenuBar: true, icon: join(__dirname, '../desk-web/icon-512.png'), ...o,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false,
      backgroundThrottling: role === 'app', devTools: !app.isPackaged,
      additionalArguments: [`--desk-role=${role}`, `--desk-platform=${process.platform}`],
    },
  });
  const wcId = w.webContents.id;
  w.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning') diag.note(WHO[role] ?? role, e.message); });
  roles.set(wcId, role);
  w.on('closed', () => { roles.delete(wcId); launches.delete(wcId); });
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.on('will-attach-webview', (e) => e.preventDefault());
  void w.loadURL(`${ORIGIN}/${page}`);
  return w;
}

function showMain(): void {
  if (main) { if (main.isMinimized()) main.restore(); main.show(); main.focus(); return; }
  main = createWindow('app', 'index.html', { width: 980, height: 680, minWidth: 420, minHeight: 560, title: APP_NAME });
  main.once('ready-to-show', () => main?.show());
  main.on('close', (e) => { if (!quitting && process.platform !== 'linux') { e.preventDefault(); main?.hide(); } });
  main.on('closed', () => { main = null; });
}

/** The window that answers connections. When it hangs it is ended, and the handler below starts a new one. */
const hostWatch = new Watch(60_000, () => {
  if (quitting || !host) return;
  diag.note('被控', '60 秒没有反应，重新启动'); console.error('host window hangs, restarting it');
  host.webContents.forcefullyCrashRenderer();
});
function createHost(): void {
  hostWatch.alive();
  const w = host = createWindow('host', 'host.html', { width: 300, height: 200, skipTaskbar: true });
  w.on('closed', () => { if (host === w) host = null; });
  host.webContents.on('render-process-gone', (_e, d) => {
    console.error('host renderer gone', d.reason);
    for (const s of sessions) input.release(s.sid);
    setSessions([]);
    host?.destroy();
    if (!quitting) setTimeout(createHost, 1000);
  });
}

function openViewer(id: string, password?: string, ticket?: string): void {
  const s = store.data.settings;
  diag.hide(password); diag.hide(ticket);
  const { width, height } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workAreaSize;
  const w = createWindow('viewer', 'index.html', { width: Math.min(1440, Math.round(width * 0.85)), height: Math.min(900, Math.round(height * 0.85)), minWidth: 480, minHeight: 320, title: `${formatId(id)} - ${APP_NAME}` });
  launches.set(w.webContents.id, { id, password, server: s.server, auth: ticket ? { ticket, guest: randomBytes(18).toString('base64url') } : { token: s.token }, name: s.deviceName, forceRelay: s.forceRelay, upnp: s.upnp });
  w.once('ready-to-show', () => w.show());
}

/** Always visible to the person at the machine, and never part of the picture that is sent out. */
function updateBar(): void {
  if (MACHINE) { service!.note(sessions.length ? `正在被远程控制：${sessions.map((s) => s.name).join('、')}` : ''); return; }
  if (!sessions.length) { bar?.destroy(); bar = null; return; }
  if (bar) { bar.webContents.send('bar:sessions', sessions); return; }
  const a = screen.getPrimaryDisplay().workArea;
  bar = createWindow('bar', 'bar.html', {
    width: 300, height: 44, x: a.x + a.width - 316, y: a.y + a.height - 60, frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
    resizable: false, minimizable: false, maximizable: false, skipTaskbar: true, focusable: false, alwaysOnTop: true,
  });
  const w = bar;
  w.on('closed', () => { if (bar === w) bar = null; });
  bar.setAlwaysOnTop(true, 'screen-saver');
  bar.setContentProtection(true);
  bar.webContents.once('did-finish-load', () => { bar?.webContents.send('bar:sessions', sessions); bar?.showInactive(); });
}

/** Leaving a window out of the picture works since Windows 10 2004; before, the viewer would see black as well. */
const canHide = () => process.platform === 'win32' && !MACHINE && Number(release().split('.')[2]) >= 19041 && store.data.settings.allowHide;
/** Black windows over every monitor. Clicks pass through, or the remote side could not work either; the bar stays on top as the way out. */
function setCurtain(on: boolean): void {
  clearInterval(curtainTimer);
  for (const w of curtains.splice(0)) w.destroy();
  if (!on || !canHide()) return;
  curtains = screen.getAllDisplays().map(({ bounds }) => {
    const w = createWindow('curtain', 'curtain.html', { ...bounds, frame: false, thickFrame: false, roundedCorners: false, hasShadow: false, backgroundColor: '#000000', resizable: false, movable: false, minimizable: false, maximizable: false, skipTaskbar: true, focusable: false, alwaysOnTop: true, enableLargerThanScreen: true });
    w.setAlwaysOnTop(true, 'screen-saver'); w.setIgnoreMouseEvents(true); w.setContentProtection(true);
    w.setBounds(bounds); w.showInactive(); w.setBounds(bounds); // the second time in the scale of the monitor it is on now
    return w;
  });
  const top = () => { for (const w of curtains) w.moveTop(); bar?.moveTop(); };
  top(); curtainTimer = setInterval(top, 1000);
}

function buildTray(): void {
  const img = nativeImage.createFromPath(join(__dirname, '../desk-web/tray.png'));
  tray = new Tray(process.platform === 'darwin' ? img.resize({ width: 18, height: 18 }) : img);
  tray.on('click', showMain);
  refreshTray();
}
function refreshTray(): void {
  if (!tray) return;
  const id = store.data.id;
  tray.setToolTip(sessions.length ? `${APP_NAME} - ${sessions.length} 个连接正在控制本机` : `${APP_NAME}${id && link === 'online' ? ` ${formatId(id)}` : ''}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开主界面', click: showMain },
    { label: '允许远程访问', type: 'checkbox', checked: store.data.settings.allowRemote, click: (i) => update({ allowRemote: i.checked }) },
    ...(sessions.length ? [{ label: '断开所有连接', click: () => host?.webContents.send('host:kick', '*') }] : []),
    { type: 'separator' as const },
    { label: '导出诊断信息', click: () => void exportDiag().then((f) => { if (!f) dialog.showErrorBox(APP_NAME, '诊断信息没有保存成功，请检查“下载”文件夹是否可写。'); }) },
    { label: '退出', click: () => { quitting = true; app.quit(); } },
  ]));
}

// ---------- the Windows service ----------

const feed = () => MACHINE || !!service?.secure;
const elevated = () => input.elevated || !!service?.ready;
const listDisplays = (): DisplayInfo[] => {
  if (!MACHINE) return ownDisplays();
  const m = service!.primary;
  return m ? [{ id: 'console', name: '显示器', primary: true, width: m.w, height: m.h }] : [];
};
/** The protected desktop only appears on the main monitor, whichever one is being watched. */
function placed(): Placed[] {
  const m = feed() ? service!.primary : undefined, at = m && { x: m.x, y: m.y, width: m.w, height: m.h };
  if (MACHINE) return at ? [{ id: 'console', ...at }] : [];
  return at ? placedDisplays().map((d) => ({ id: d.id, ...at })) : placedDisplays();
}

let handing: NodeJS.Timeout | undefined;
/** What the service needs to answer in our place after sign-out. */
function handOver(): void {
  if (MACHINE || !service?.unattended) return;
  clearTimeout(handing);
  handing = setTimeout(() => void handNow(), 300);
}
/** False when the service did not confirm it. */
async function handNow(): Promise<boolean> {
  clearTimeout(handing); handing = undefined;
  if (MACHINE || !service?.unattended) return false;
  const { settings, id, trusted, pins, key } = store.data, perm = store.data.perm?.id === id ? store.data.perm : null;
  return service.setConfig(JSON.stringify({ on: settings.allowRemote && !!settings.token && !!key && !!(perm || trusted.length), settings, id, perm, trusted, pins, key }));
}
async function takeOver(): Promise<void> { if (!MACHINE && service?.unattended) { await service.hosting(true); handOver(); } }

const install = () => updater?.install((s, file) => service!.update(s.manifest, s.sig, file));
function startUpdater(): void {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  updater = new Updater(() => store.data.settings, () => !!service?.ready);
  updater.onChange = push;
  service!.onUpdate = (m) => { if (m.t === 'updating') { quitting = true; app.quit(); } else updater!.failed('更新包没有通过检查'); };
  updater.start();
  // Never while somebody is connected, controls another computer from here, or simply sits at this one.
  setInterval(() => { if (store.data.settings.autoUpdate && !sessions.length && ![...roles.values()].includes('viewer') && (MACHINE || powerMonitor.getSystemIdleTime() > 600)) install(); }, 60_000);
}

async function startService(): Promise<void> {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  service = new SystemService();
  let was = false;
  service.onChange = () => {
    if (store && service!.ready && !was) void takeOver();
    was = service!.ready;
    if (store) { pushHost(); push(); }
  };
  service.onSecure = () => pushHost();
  service.onMonitors = () => { if (MACHINE) host?.webContents.send('host:displays', listDisplays()); };
  service.onFrame = (f) => host?.webContents.send('host:feed', f);
  service.onKick = () => host?.webContents.send('host:kick', '*');
  service.start();
  setInterval(() => service?.alive(), 5000); // from the very start: getting ready may take a while
  for (let i = 0; i < (MACHINE ? 600 : 15) && !service.ready; i++) await new Promise((r) => setTimeout(r, 100));
  if (!MACHINE) return;
  if (!service.machine || !service.config) { app.exit(1); return; }
  service.agent(true);
  for (let i = 0; i < 200 && !service.primary; i++) await new Promise((r) => setTimeout(r, 100));
}

const online = async () => { for (let i = 0; i < 200; i++) { if (link === 'online' && store.data.id) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };

async function setUnattended(password: string | null): Promise<string | null> {
  diag.hide(password);
  if (!service?.ready) return '需要安装版随控，便携版不支持';
  if (password === null) { await service.off(); push(); return null; }
  const bad = passwordProblem(password, '永久密码');
  if (bad) return bad;
  if (store.data.settings.confirm) return '登录前没有人能点“允许”。请先关闭“连接前需要我确认”';
  if (!store.data.key) {
    // The old key cannot leave its window, so this computer gets a new one, and with it a new device code.
    Object.assign(store.data, { key: await createSharedKey(), id: '', perm: null, trusted: [] });
    store.save();
    link = 'connecting'; setSessions([]); host?.destroy(); createHost();
  }
  if (!(await online())) return '还没有连上服务器，请稍后再试';
  store.data.perm = { id: store.data.id, hash: b64(await stretchPassword(password, store.data.id)) };
  store.data.trusted = [];
  store.save(); pushHost();
  const code = await new Promise<number | null>((res) => {
    const c = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', 'exit (Start-Process -FilePath $env:SUIDESK_SVC -ArgumentList "enable",$env:SUIDESK_SID -Verb RunAs -Wait -PassThru).ExitCode'], { env: { ...process.env, SUIDESK_SVC: join(process.resourcesPath, 'service', 'SuiDeskService.exe'), SUIDESK_SID: service!.sid }, windowsHide: true });
    c.on('exit', res); c.on('error', () => res(null));
  });
  if (code !== 0 || !(await service.refresh())) { push(); return '没有获得管理员许可，未开启。永久密码已更新'; }
  await takeOver();
  // Only now is it true: without the settings nobody would answer once this program is closed.
  if (!(await handNow())) { await service.off(); push(); return '系统服务没有收到设置，未开启。请再试一次'; }
  push();
  return null;
}

const hideServer = (server: string) => { try { diag.hide(new URL(server).hostname, '[服务器]'); } catch {} };
/** One click: the report lands in the downloads folder. */
async function exportDiag(): Promise<string | null> {
  const s = store.data.settings;
  for (const v of [s.token, store.data.perm?.hash, tempPlain, tempHash, store.data.key?.d]) diag.hide(v);
  hideServer(s.server);
  try { return diag.save(await diag.text(appState(), store.logs(), { machineService: service?.version ?? '', secure: !!service?.secure, builtIn: s.server === builtIn() })); }
  catch (e) { console.error('diagnostics', e); return null; }
}

// ---------- state ----------

const permHash = () => (store.data.perm && store.data.perm.id === store.data.id ? store.data.perm.hash : null);

const hostConfig = (): HostConfig => ({ settings: store.data.settings, secrets: { temp: tempHash, perm: permHash() }, trusted: store.data.trusted.map((t) => t.pub), feed: feed(), machine: MACHINE, cad: !!service?.ready, elevated: elevated(), hide: canHide() });

const appState = (): AppState => ({
  version: app.getVersion(), platform: process.platform, elevated: elevated(), service: !!service?.ready, unattended: !!service?.unattended, ownKey: !store.data.key, update: updater?.state ?? { step: 'none' }, settings: store.data.settings, link, id: link === 'online' ? store.data.id : '',
  tempPassword: tempPlain, hasPermanent: !!permHash(), permanentStale: !!store.data.perm && !permHash(), sessions, trusted: store.data.trusted,
});

function push(): void { main?.webContents.send('app:state', appState()); refreshTray(); }
function pushHost(): void { host?.webContents.send('host:config', hostConfig()); }

async function rotateTemp(): Promise<void> {
  const pw = generatePassword(), id = store.data.id;
  tempPlain = pw; tempHash = null; diag.hide(pw);
  if (id) { const h = b64(await stretchPassword(pw, id)); if (tempPlain === pw && store.data.id === id) tempHash = h; }
  pushHost(); push();
}

function update(s: Partial<Settings>): void {
  const cur = store.data.settings, next = { ...cur };
  // Copy known keys with the right type only: this comes from a renderer.
  for (const k of ['allowRemote', 'tempPassword', 'rotateAfterSession', 'confirm', 'localPriority', 'forceRelay', 'upnp', 'autoStart', 'autoUpdate', 'allowHide'] as const) if (typeof s[k] === 'boolean') next[k] = s[k];
  if (typeof s.deviceName === 'string') next.deviceName = safeLabel(s.deviceName);
  if (s.perms) next.perms = { ...cur.perms, ...Object.fromEntries(Object.entries(s.perms).filter(([k, v]) => k in cur.perms && typeof v === 'boolean')) };
  store.data.settings = next;
  store.save();
  input.localPriority = next.localPriority;
  if (next.autoStart !== cur.autoStart && app.isPackaged) app.setLoginItemSettings({ openAtLogin: next.autoStart, args: ['--hidden'] });
  pushHost(); push();
}

function setSessions(l: HostSessionInfo[]): void {
  sessions = l;
  input.watch(l.length > 0);
  if (!l.length && curtains.length) setCurtain(false);
  if (!MACHINE) service?.agent(l.length > 0);
  if (l.length && blocker < 0) blocker = powerSaveBlocker.start('prevent-display-sleep');
  if (!l.length && blocker >= 0) { powerSaveBlocker.stop(blocker); blocker = -1; }
  updateBar(); push();
}

// ---------- server address and certificates ----------

const colonHex = (b64Fp: string) => Buffer.from(b64Fp.replace(/^sha256\//, ''), 'base64').toString('hex').toUpperCase().match(/../g)!.join(':');

function probeCert(u: URL): Promise<{ trusted: boolean; fp: string }> {
  return new Promise((res, rej) => {
    const s = tls.connect({ host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || 443, servername: /^[\d.]+$|:/.test(u.hostname) ? undefined : u.hostname, rejectUnauthorized: false, timeout: 8000 }, () => {
      const c = s.getPeerCertificate();
      res({ trusted: s.authorized, fp: c.raw ? new X509Certificate(c.raw).fingerprint256 : '' });
      s.destroy();
    });
    s.on('timeout', () => { s.destroy(); rej(new Error('连接超时')); });
    s.on('error', rej);
  });
}

/** A login is only valid on the server that issued it. */
function useServer(server: string): void {
  const s = store.data.settings;
  hideServer(server);
  if (server !== s.server) { store.data.id = ''; store.data.settings = { ...s, server, token: '', user: '' }; }
  store.save();
}
function setLogin(token: string, user: string): void {
  store.data.settings = { ...store.data.settings, token: String(token).slice(0, 200), user: safeLabel(user) };
  diag.hide(token);
  if (!token) store.data.settings.user = '';
  store.save();
  pushHost(); push();
}

async function setServer(raw: string): Promise<string | null> {
  raw = String(raw).trim();
  let server = '';
  if (raw) {
    let u: URL;
    try { u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { return '地址格式不正确'; }
    const local = ['localhost', '127.0.0.1'].includes(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return '出于安全考虑，只支持 https:// 地址';
    server = u.origin;
    if (u.protocol === 'https:') {
      let c: { trusted: boolean; fp: string };
      try { c = await probeCert(u); } catch (e) { return `无法连接服务器：${(e as Error).message}`; }
      const pinned = store.data.pins[u.hostname];
      if (c.trusted) delete store.data.pins[u.hostname];
      else if (pinned !== c.fp) {
        const r = await dialog.showMessageBox(main!, {
          type: 'warning', title: pinned ? '服务器证书已变更' : '服务器使用自签名证书', buttons: ['取消', '信任此证书'], defaultId: 0, cancelId: 0, noLink: true,
          message: pinned ? '服务器证书与之前信任的不一致，可能有人在冒充服务器。' : '无法自动验证服务器身份。',
          detail: `请与服务器启动日志中的 SHA-256 指纹核对，一致才可信任：\n\n${c.fp}`,
        });
        if (r.response !== 1) return '未信任服务器证书';
        store.data.pins[u.hostname] = c.fp;
        if (rejectedCerts.get(u.hostname) === c.fp) {
          // Chromium caches the earlier rejection for this certificate until restart.
          useServer(server);
          quitting = true; app.relaunch(); app.quit();
          return null;
        }
      }
    }
  }
  useServer(server);
  pushHost(); push();
  return null;
}

// ---------- ipc ----------

function guard<A extends unknown[], R>(role: Role, fn: (e: IpcMainInvokeEvent | IpcMainEvent, ...a: A) => R) {
  return (e: IpcMainInvokeEvent | IpcMainEvent, ...a: unknown[]): R => {
    if (roles.get(e.sender.id) !== role || e.senderFrame !== e.sender.mainFrame || !e.senderFrame?.url.startsWith(`${ORIGIN}/`)) throw new Error('forbidden');
    return fn(e, ...(a as A));
  };
}
const handle = <A extends unknown[]>(role: Role, ch: string, fn: (e: IpcMainInvokeEvent | IpcMainEvent, ...a: A) => unknown) => ipcMain.handle(ch, guard(role, fn));
const listen = <A extends unknown[]>(role: Role, ch: string, fn: (e: IpcMainInvokeEvent | IpcMainEvent, ...a: A) => void) => {
  const g = guard(role, fn);
  ipcMain.on(ch, (e, ...a) => { try { g(e, ...a); } catch (err) { console.error(ch, err); } });
};

async function ask(title: string, message: string, detail: string, ok: string): Promise<boolean> {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), 30_000);
  try {
    const r = await dialog.showMessageBox({ type: 'question', title, message, detail, buttons: ['拒绝', ok], defaultId: 0, cancelId: 0, noLink: true, signal: ac.signal });
    return r.response === 1 && !ac.signal.aborted;
  } finally { clearTimeout(t); }
}

function wireIpc(): void {
  handle('host', 'host:ready', () => hostConfig());
  handle('host', 'host:key', () => store.data.key);
  listen('host', 'host:alive', () => hostWatch.alive());
  listen('host', 'host:capture', (_e, on: boolean, fps: number) => service?.capture(!!on, Number(fps) || 15));
  listen('host', 'host:drawn', () => service?.drawn());
  listen('host', 'host:status', (_e, l: HostLink, id: string) => {
    link = l;
    if (l === 'need-login' && store.data.settings.token) { setLogin('', ''); return; } // removed or signed out elsewhere
    if (l === 'online' && ID_RE.test(id) && id !== store.data.id) { store.data.id = id; store.save(); void rotateTemp(); }
    else if (l === 'online' && !tempHash) void rotateTemp();
    push();
  });
  listen('host', 'host:sessions', (_e, l: HostSessionInfo[]) => setSessions(l));
  // Five misses burn the temporary password, so guessing never accumulates against the same one.
  listen('host', 'host:password-failed', (_e, n: number) => { if (n % 5 === 0) void rotateTemp(); });
  listen('host', 'host:session-ended', (_e, kind: string) => { if (kind === 'temp' && store.data.settings.rotateAfterSession) void rotateTemp(); });
  listen('host', 'host:log', (_e, l) => store.log({ at: Date.now(), ...(l as object) } as any));
  handle('host', 'host:ask-connect', (_e, n: string, os: string, ip: string) => !MACHINE && ask('远程连接请求', `“${safeLabel(n)}” 请求控制这台电脑`, `系统：${safeLabel(os, 20)}\n来源地址：${ip}\n\n30 秒内未处理将自动拒绝。`, '允许'));
  handle('host', 'host:ask-trust', (_e, n: string, os: string) => !MACHINE && ask('信任设备请求', `允许 “${safeLabel(n)}” 以后免密控制这台电脑？`, `系统：${safeLabel(os, 20)}\n\n可以随时在“安全”页取消信任。`, '信任'));
  listen('host', 'host:trust', (_e, d: { pub: string; name: string; os: string }) => {
    store.data.trusted = [...store.data.trusted.filter((t) => t.pub !== d.pub), { pub: String(d.pub), name: safeLabel(d.name), os: safeLabel(d.os, 20), added: Date.now() }];
    store.save(); pushHost(); push();
  });
  handle('host', 'host:displays', () => listDisplays());
  handle('host', 'host:select-display', (_e, id: string) => { nextDisplay = String(id); });
  listen('host', 'host:input', (_e, sid: string, d: string, m: InputMsg) => input.apply(sid, d, m));
  listen('host', 'host:shortcut', (_e, k: Shortcut) => input.shortcut(k));
  listen('host', 'host:release-input', (_e, sid: string) => input.release(sid));
  listen('host', 'host:set-clipboard', (_e, t: string) => { if (typeof t === 'string' && t.length <= MAX_CLIP) void clip.setText(t); });
  listen('host', 'host:set-image', (_e, d: Uint8Array<ArrayBuffer>) => { if (d instanceof Uint8Array) clip.setImage(d).catch((e) => console.error('clipboard', e)); });
  listen('host', 'host:hide', (_e, v: boolean) => setCurtain(v === true));
  handle('host', 'host:macs', () => ownMacs());
  listen('host', 'host:wake', (_e, m: string[]) => wake(m));
  handle('host', 'fs:list', (_e, p: string) => files.list(String(p)));
  handle('host', 'fs:open-read', (_e, p: string) => files.openRead(String(p)));
  handle('host', 'fs:read', (_e, h: number) => files.read(h));
  handle('host', 'fs:open-write', (_e, d: string, n: string, s: number) => files.openWrite(String(d), String(n), s));
  handle('host', 'fs:write', (_e, h: number, d: Uint8Array) => files.write(h, d));
  handle('host', 'fs:close', (_e, h: number, c: boolean) => files.close(h, c));

  for (const r of ['host', 'viewer'] as const) {
    handle(r, `${r}:map-port`, (_e, ip: string, port: number) => (store.data.settings.upnp && !store.data.settings.forceRelay ? mapPort(String(ip), port) : null));
    listen(r, `${r}:unmap-port`, (_e, ip: string, port: number) => void unmapPort(String(ip), port));
  }

  for (const r of ['app', 'host', 'viewer'] as const) listen(r, `${r}:note`, (_e, t: string) => { if (typeof t === 'string') diag.note(WHO[r]!, t.slice(0, 2000)); });

  handle('app', 'app:state', () => appState());
  handle('app', 'app:export-diag', () => exportDiag());
  handle('app', 'app:update', (_e, s: Partial<Settings>) => update(s));
  handle('app', 'app:set-server', (_e, u: string) => setServer(u));
  handle('app', 'app:set-login', (_e, t: string, u: string) => setLogin(t, u));
  handle('app', 'app:set-permanent', async (_e, p: string | null) => {
    diag.hide(p);
    if (p === null) store.data.perm = null;
    else {
      const bad = passwordProblem(p, '永久密码');
      if (bad) return bad;
      if (!store.data.id) return '请先连接服务器获取设备码';
      store.data.perm = { id: store.data.id, hash: b64(await stretchPassword(p, store.data.id)) };
      // Whoever was trusted under the old password has to earn it again.
      store.data.trusted = [];
    }
    store.save(); pushHost(); push();
    return null;
  });
  handle('app', 'app:check-update', () => updater?.check());
  listen('app', 'app:install-update', install);
  handle('app', 'app:set-unattended', (_e, p: string | null) => setUnattended(p === null ? null : String(p)));
  listen('app', 'app:rotate', () => void rotateTemp());
  listen('app', 'app:kick', (_e, sid: string) => host?.webContents.send('host:kick', String(sid)));
  listen('app', 'app:untrust', (_e, p: string) => { store.data.trusted = store.data.trusted.filter((t) => t.pub !== p); store.save(); pushHost(); push(); });
  handle('app', 'app:logs', () => store.logs());
  listen('app', 'app:open-viewer', (_e, id: string, p?: string, t?: string) => { const n = normalizeId(String(id)); if (ID_RE.test(n)) openViewer(n, p ? String(p) : undefined, t ? String(t) : undefined); });
  listen('app', 'app:elevate', () => {
    if (process.platform !== 'win32' || !app.isPackaged) return;
    app.releaseSingleInstanceLock();
    const c = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', 'Start-Process -FilePath $env:SUIDESK_EXE -Verb RunAs'], { env: { ...process.env, SUIDESK_EXE: process.execPath }, windowsHide: true });
    c.on('exit', (code) => { if (code === 0) { quitting = true; app.quit(); } else app.requestSingleInstanceLock(); });
  });

  handle('viewer', 'viewer:launch', (e) => launches.get(e.sender.id));
  listen('viewer', 'viewer:title', (e, t: string) => BrowserWindow.fromWebContents(e.sender)?.setTitle(`${safeLabel(t, 60)} - ${APP_NAME}`));
  handle('viewer', 'viewer:read-clipboard', () => clip.text());
  handle('viewer', 'viewer:read-image', () => clip.image());
  listen('viewer', 'viewer:write-image', (_e, d: Uint8Array<ArrayBuffer>) => { if (d instanceof Uint8Array) clip.setImage(d).catch((e) => console.error('clipboard', e)); });
  listen('viewer', 'viewer:write-clipboard', (_e, t: string) => { if (typeof t === 'string' && t.length <= MAX_CLIP) void clip.setText(t); });

  listen('bar', 'bar:kick-all', () => host?.webContents.send('host:kick', '*'));
  listen('bar', 'bar:resize', (_e, w: number, h: number) => {
    if (!bar || !(w > 0 && w < 900 && h > 0 && h < 300)) return;
    const b = bar.getBounds();
    bar.setBounds({ x: b.x + b.width - Math.ceil(w), y: b.y + b.height - Math.ceil(h), width: Math.ceil(w), height: Math.ceil(h) });
  });
}

// ---------- startup ----------

async function createInjector(): Promise<Injector> {
  try {
    if (process.platform === 'win32') {
      const i = (await import('./input/win.ts')).createWindowsInjector((l) => !!service?.input(l));
      return MACHINE ? { ...i, lock: () => service!.lock() } : i;
    }
    if (process.platform === 'darwin') { systemPreferences.isTrustedAccessibilityClient(true); return (await import('./input/mac.ts')).createMacInjector(); }
    return (await import('./input/linux.ts')).createLinuxInjector();
  } catch (e) {
    console.error('input injection unavailable', e);
    const no = () => {};
    return { moveTo: no, moveBy: no, button: no, wheel: no, key: no, text: no, cursor: () => null, elevated: () => false };
  }
}

function secureSession(): void {
  const s = session.defaultSession;
  protocol.handle('app', (req) => {
    const u = new URL(req.url);
    const file = normalize(join(webRoot, decodeURIComponent(u.pathname)));
    if (u.host !== 'suidesk' || !file.startsWith(webRoot + sep)) return new Response('forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
  s.webRequest.onHeadersReceived((d, cb) => cb({
    responseHeaders: d.url.startsWith(ORIGIN) ? {
      ...d.responseHeaders,
      'Content-Security-Policy': ["default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src blob:; connect-src 'self' wss: ws://localhost:* ws://127.0.0.1:*; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"],
    } : d.responseHeaders,
  }));
  const allow = (wc: Electron.WebContents | null, p: string) => {
    const role = wc ? roles.get(wc.id) : undefined;
    if (role === 'host') return p === 'media' || p === 'display-capture';
    if (role === 'viewer') return ['fullscreen', 'pointerLock', 'keyboardLock', 'clipboard-sanitized-write'].includes(p);
    return role === 'app' && p === 'clipboard-sanitized-write';
  };
  s.setPermissionRequestHandler((wc, p, cb) => cb(allow(wc, p)));
  s.setPermissionCheckHandler((wc, p) => allow(wc, p));
  s.setDisplayMediaRequestHandler(async (req, cb) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      const src = sources.find((v) => v.display_id === nextDisplay) ?? sources[0];
      if (!src || !req.frame || req.frame !== host?.webContents.mainFrame) { cb({}); return; }
      cb(req.audioRequested && process.platform === 'win32' ? { video: src, audio: 'loopback' } : { video: src });
    } catch (e) { console.error('capture', e); cb({}); }
  });
  s.setCertificateVerifyProc((r, cb) => {
    if (r.verificationResult === 'net::OK') { cb(-3); return; } // -3: keep Chromium's own verdict
    const fp = colonHex(r.certificate.fingerprint);
    if (store.data.pins[r.hostname] === fp) { cb(0); return; }
    rejectedCerts.set(r.hostname, fp);
    cb(-3);
  });
}

function watchClipboard(): void {
  setInterval(() => {
    const viewers = BrowserWindow.getAllWindows().filter((w) => roles.get(w.webContents.id) === 'viewer');
    if (!sessions.length && !viewers.length) { clip.idle(); return; }
    const tell = (what: string, v: unknown) => { if (sessions.length) host?.webContents.send(`host:${what}`, v); for (const w of viewers) if (!w.isDestroyed()) w.webContents.send(`viewer:${what}`, v); };
    void clip.poll((t) => tell('clipboard', t), (d) => tell('image', d));
  }, 700);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', showMain);
  app.on('activate', showMain);
  app.on('window-all-closed', () => { if (MACHINE) return; if (process.platform === 'linux' && !main) app.quit(); });
  app.on('before-quit', () => { quitting = true; host?.webContents.send('host:kick', '*'); });
  // Do not leave open ports behind on the router, nor keep the last changes from the service that takes over.
  let closed = false;
  app.on('will-quit', (e) => { if (closed) return; e.preventDefault(); closed = true; void Promise.race([Promise.all([unmapAll(), handing && handNow()]), new Promise((r) => setTimeout(r, 1500))]).finally(() => app.exit(0)); });
  void app.whenReady().then(async () => {
    await startService();
    store = new Store(MACHINE ? service!.config! : undefined);
    diag.hide(store.data.settings.token); hideServer(store.data.settings.server);
    diag.note('程序', `启动 ${app.getVersion()}${process.argv.includes('--hidden') ? '（后台）' : ''}`);
    powerMonitor.on('suspend', () => diag.note('程序', '电脑睡眠')); powerMonitor.on('resume', () => diag.note('程序', '电脑唤醒'));
    if (store.fresh && process.platform === 'win32') { store.data.key = await createSharedKey(); store.save(); }
    store.onSave = handOver;
    input = new InputController(await createInjector(), placed);
    input.onCad = () => service?.ctrlAltDel();
    await takeOver();
    input.localPriority = store.data.settings.localPriority;
    input.onLocalActive = (v) => host?.webContents.send('host:local-active', v);
    input.onCursor = (c) => host?.webContents.send('host:cursor', c);
    input.onBlocked = (b) => host?.webContents.send('host:blocked', b);
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
    secureSession();
    wireIpc();
    await rotateTemp();
    const displays = () => { host?.webContents.send('host:displays', listDisplays()); if (curtains.length) setCurtain(true); };
    screen.on('display-added', displays); screen.on('display-removed', displays); screen.on('display-metrics-changed', displays);
    createHost();
    setInterval(() => hostWatch.tick(5000), 5000);
    startUpdater();
    if (MACHINE) return;
    // The path changes when an installation moves, e.g. from the user's folder to Program Files.
    if (store.data.settings.autoStart && app.isPackaged) app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] });
    buildTray();
    watchClipboard();
    if (!process.argv.includes('--hidden')) showMain();
  });
}

