// The program finds its settings damaged, and its connection window hangs: it has to come back by itself from both. No network.
const { app, BrowserWindow, session } = require('electron');
const path = require('path'), os = require('os'), fs = require('fs');
const root = path.join(__dirname, '../..'), profile = fs.mkdtempSync(path.join(os.tmpdir(), 'suidesk-hang-')), file = path.join(profile, 'config.json');
process.env.SUIDESK_PROFILE = profile; process.env.SUIDESK_SERVER = 'https://stub.invalid';
// What a power cut leaves behind: the right length, but only zeros.
fs.writeFileSync(file, Buffer.alloc(900)); fs.writeFileSync(file + '.bak', JSON.stringify({ settings: { deviceName: 'kept-name', allowRemote: false }, id: '123456789', trusted: [{ pub: 'p', name: 'phone', os: 'x', added: 1 }] }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${extra}`); };
require(path.join(root, 'dist/desktop/main.cjs'));
app.whenReady().then(async () => {
  await sleep(200); session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !/^(app|file|devtools|data|blob):/.test(d.url) }));
  const find = (p) => BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.getURL().includes(p)), until = async (f, ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) { const v = await f(); if (v) return v; } };
  const home = await until(() => find('index.html'), 30_000), host = await until(() => find('host.html'), 30_000); await sleep(2000);
  const st = await home.webContents.executeJavaScript('desk.app.state()');
  check('settings come from the second copy', st.settings.deviceName === 'kept-name' && st.settings.allowRemote === false && st.trusted.length === 1, st.settings.deviceName);
  check('both copies are good again', [file, file + '.bak'].every((f) => JSON.parse(fs.readFileSync(f, 'utf8')).settings.deviceName === 'kept-name') && fs.readFileSync(file + '.broken').length === 900);
  fs.mkdirSync(file + '.tmp');
  const st2 = await home.webContents.executeJavaScript('desk.app.update({deviceName:"no-disk"}).then(()=>desk.app.state())');
  check('a full disk does not stop the program', st2.settings.deviceName === 'no-disk' && JSON.parse(fs.readFileSync(file, 'utf8')).settings.deviceName === 'kept-name'); fs.rmdirSync(file + '.tmp');
  const pid = host.webContents.getOSProcessId(), began = Date.now();
  host.webContents.executeJavaScript('for(;;);').catch(() => {});
  const next = await until(() => { const w = find('host.html'); return w && w !== host && w; }, 100_000), took = Math.round((Date.now() - began) / 1000);
  check('a hanging connection window is replaced', !!next && next.webContents.getOSProcessId() !== pid && took >= 50, `after ${took} s`);
  check('settings are saved once there is room again', JSON.parse(fs.readFileSync(file, 'utf8')).settings.deviceName === 'no-disk');
  if (next) check('the new one works', await Promise.race([next.webContents.executeJavaScript('desk.host.displays().then(d=>d.length>0)'), sleep(10_000)]));
  console.log(failed ? `${failed} FAILED` : 'ALL PASSED'); app.exit(failed ? 1 : 0);
}).catch((e) => { console.error('ABORT', e); app.exit(2); });
