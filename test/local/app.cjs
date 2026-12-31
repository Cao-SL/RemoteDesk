// Boots the real desktop app with an empty profile and a pretend server inside its pages, then checks everything that is local. No network.
const { app, BrowserWindow, session } = require('electron');
const path = require('path'), os = require('os'), fs = require('fs');
const root = path.join(__dirname, '../..'), shots = path.join(root, 'dist/test/shots'), profile = fs.mkdtempSync(path.join(os.tmpdir(), 'suidesk-app-'));
fs.mkdirSync(shots, { recursive: true });
process.env.SUIDESK_PROFILE = profile; process.env.SUIDESK_SERVER = 'https://stub.invalid';
const stub = fs.readFileSync(path.join(__dirname, 'stub-server.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0; const net = [];
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${extra}`); };
app.on('web-contents-created', (_e, wc) => wc.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning') console.log('  [page]', e.message, e.sourceId?.split('/').pop(), e.lineNumber); }));
// Windows behind others are slowed down to one step a second, which says nothing about the program.
for (const s of ['disable-background-timer-throttling', 'disable-renderer-backgrounding', 'disable-backgrounding-occluded-windows']) app.commandLine.appendSwitch(s);
const shown = []; require('electron').shell.showItemInFolder = (p) => shown.push(p);
require(path.join(root, 'dist/desktop/main.cjs'));
const downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'suidesk-dl-')); app.setPath('downloads', downloads);

app.whenReady().then(async () => {
  await sleep(200);
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => { if (!/^(app|file|devtools|data|blob):/.test(d.url)) { net.push(d.url); cb({ cancel: true }); } else cb({}); });
  for (let i = 0; i < 60 && !['index.html', 'host.html'].every((p) => BrowserWindow.getAllWindows().some((w) => w.webContents.getURL().includes(p))); i++) await sleep(500);
  await sleep(2500);
  const find = (p) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes(p));
  const home = find('index.html'), host = find('host.html');
  check('home and host windows exist', !!home && !!host);
  const J = (w, c) => w.webContents.executeJavaScript(c, true);
  const shot = async (w, n) => { await sleep(350); fs.writeFileSync(path.join(shots, n + '.png'), (await w.webContents.capturePage()).toPNG()); };

  const st = await J(home, 'desk.app.state()');
  check('state', st.link === 'need-login' && st.settings.server === 'https://stub.invalid' && /^[a-z2-9]{8}$/.test(st.tempPassword) && !st.id, `${st.link}`);
  check('each window only gets its own bridge', await J(home, '!desk.host && !desk.viewer && typeof require === "undefined"') && await J(host, '!!desk.host && !desk.app'));
  check('external navigation blocked', await J(home, 'new Promise(r=>{location.href="https://example.invalid/";setTimeout(()=>r(location.origin==="app://suidesk"),500)})'));
  check('protocol handler blocks traversal', await J(home, 'fetch("app://suidesk/..%2f..%2fpackage.json").then(r=>!r.ok,()=>true)'));
  check('home window cannot capture the screen', await J(home, 'navigator.mediaDevices.getDisplayMedia({video:true}).then(()=>false,()=>true)'));

  // capture through the same path the host engine uses
  const cap = await J(host, `(async()=>{ const ds=await desk.host.displays(); await desk.host.selectDisplay(ds[0].id);
    const s=await navigator.mediaDevices.getDisplayMedia({video:{frameRate:{ideal:60}},audio:true}); const t=s.getVideoTracks()[0], c=t.clone(), g=t.getSettings();
    const v=document.createElement('video'); v.muted=true; v.srcObject=new MediaStream([c]); await v.play(); await new Promise(r=>setTimeout(r,500));
    const k=document.createElement('canvas'); k.width=64;k.height=36; const x=k.getContext('2d'); x.drawImage(v,0,0,64,36); const d=x.getImageData(0,0,64,36).data; const set=new Set(); for(let i=0;i<d.length;i+=4) set.add(d[i]+','+d[i+1]+','+d[i+2]);
    const r={w:g.width,h:g.height,ds,audio:s.getAudioTracks().length,colors:set.size}; s.getTracks().forEach(t=>t.stop()); c.stop(); return r; })()`);
  check('screen capture at native size with system audio', cap.w === cap.ds[0].width && cap.h === cap.ds[0].height && cap.colors > 3 && (cap.audio === 1 || !!process.env.CI), JSON.stringify(cap));

  // file bridge
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suidesk-files-'));
  const f = await J(host, `(async()=>{ const F=desk.host.fs, dir=${JSON.stringify(dir)}, out={};
    const put=async(n,s)=>{const o=await F.openWrite(dir,n,s.length); await F.write(o.h,new TextEncoder().encode(s)); await F.close(o.h,true); return o.path;};
    out.a=await put('报告.txt','hello'); out.b=await put('报告.txt','again'); out.evil=await put('..\\\\..\\\\x/../con.txt','z'); out.ads=await put('a.txt:evil','z');
    const o=await F.openWrite(dir,'half.bin',10); await F.write(o.h,new Uint8Array(3)); await F.close(o.h,false);
    const r=await F.openRead(out.a); let t=''; for(;;){const b=await F.read(r.h); if(!b.length)break; t+=new TextDecoder().decode(b);} await F.close(r.h,false); out.read=t;
    out.unc=await F.list('\\\\\\\\server\\\\share').then(()=>'listed',e=>'refused'); out.rel=await F.openRead('package.json').then(()=>'opened',()=>'refused');
    out.roots=(await F.list('')).entries.length; out.list=(await F.list(dir)).entries.map(e=>e.n); return out; })()`);
  const inside = (p) => path.dirname(p) === dir;
  check('files: no overwrite, read back', f.read === 'hello' && f.b.endsWith('报告 (1).txt') && fs.readFileSync(f.b, 'utf8') === 'again');
  check('files: hostile names stay inside', inside(f.evil) && inside(f.ads) && !path.basename(f.ads).includes(':'), `${path.basename(f.evil)} | ${path.basename(f.ads)}`);
  check('files: aborted upload leaves nothing', !f.list.some((n) => /half|part/.test(n)), f.list.join(' | '));
  check('files: UNC and relative paths refused', f.unc === 'refused' && f.rel === 'refused' && f.roots > 2);
  if (process.platform === 'win32') check('files: marked as downloaded', fs.readFileSync(f.a + ':Zone.Identifier', 'utf8').includes('ZoneId=3'));

  // settings
  await J(home, 'desk.app.update({confirm:true,deviceName:"会议室\\u202e电脑",bogus:1,perms:{files:false,evil:true}})');
  const s2 = (await J(home, 'desk.app.state()')).settings;
  check('settings are filtered', s2.confirm === true && s2.deviceName === '会议室电脑' && s2.perms.files === false && !('evil' in s2.perms) && !('bogus' in s2));
  check('permanent password needs an ID first', /设备码/.test(await J(home, 'desk.app.setPermanent("goodpass123")')));
  check('weak passwords refused', !!(await J(home, 'desk.app.setPermanent("12345678")')) && !!(await J(home, 'desk.app.setPermanent("abc")')));
  check('plain http servers refused', /https/.test(await J(home, 'desk.app.setServer("http://remote.example.com")')));

  // The report can be had before signing in too: that is when connecting to the server may be the problem.
  const report = async (n) => { await J(home, "[...document.querySelectorAll('button')].find(b=>/^导出(诊断信息)?$/.test(b.textContent.trim())).click()"); for (let i = 0; i < 60 && shown.length < n; i++) await sleep(250); return shown[n - 1] ? fs.readFileSync(shown[n - 1], 'utf8') : ''; };
  const r1 = await report(1);
  check('diagnostics before signing in', r1.includes('服务器连接 need-login') && r1.includes('== 运行记录 ==') && path.dirname(shown[0]) === downloads);

  // signing in
  await sleep(300); await shot(home, 'login');
  await J(host, stub + ';0'); await J(home, stub + ';0');
  const fill = (w, v) => J(w, `(()=>{ for (const [n,x] of Object.entries(${JSON.stringify(v)})) { const i=document.querySelector('[name='+n+']'); i.value=x; i.dispatchEvent(new Event('input',{bubbles:true})); } })()`);
  /** True as soon as it is so, false when it does not come true in time. */
  const soon = async (f, ms = 8000) => { for (const end = Date.now() + ms; ; await sleep(100)) { try { if (await f()) return true; } catch {} if (Date.now() > end) return false; } };
  const press = (w, all, t) => soon(() => J(w, `(b=>!!b&&!b.disabled&&(b.click(),true))([...document.querySelectorAll(${JSON.stringify(all)})].find(b=>b.textContent.trim()===${JSON.stringify(t)}))`)), click = (w, t) => press(w, 'button', t);
  const says = (w, t) => soon(() => J(w, `document.body.innerText.includes(${JSON.stringify(t)})`));
  await fill(home, { username: 'admin', password: 'wrong one' }); await sleep(100); await click(home, '登录');
  check('wrong account password is reported', await says(home, '用户名或密码不正确') && !(await J(home, 'desk.app.state()')).settings.token);
  await fill(home, { password: 'twostep12' }); await sleep(100); await click(home, '登录');
  check('two-step code is asked for', await soon(() => J(home, '!!document.querySelector("[name=code]") && !document.querySelector(".error")')));
  await fill(home, { code: '000000' }); await sleep(100); await click(home, '登录');
  check('wrong code is reported', await says(home, '验证码不正确')); await shot(home, 'login-code');
  await fill(home, { password: 'goodpass12', code: '1' }); await sleep(100); await click(home, '登录'); await soon(async () => (await J(home, 'desk.app.state()')).link === 'online'); await says(home, '办公室台式机'); await sleep(500);
  const s3 = await J(home, 'desk.app.state()');
  check('signed in and online', s3.link === 'online' && s3.id === '123456789' && s3.settings.user === 'admin', s3.link);
  check('own computers are listed, this one is not', await J(home, '(t=>t.includes("办公室台式机")&&t.includes("MacBook")&&!document.querySelector(".list").innerText.includes("会议室电脑"))(document.body.innerText)'));
  check('the login tells the server only what it needs', await J(home, 'JSON.stringify(CALLS.find(c=>c[0]==="login")[1].device)') === '{"name":"会议室电脑","os":"win32","kind":"desktop"}');
  await J(home, 'navigator.clipboard.writeText=async t=>{window.copied=t};0'); await click(home, '扫码协助'); await sleep(500); await shot(home, 'assist'); await click(home, '复制协助链接'); await sleep(100);
  const pw = (await J(home, 'desk.app.state()')).tempPassword, copied = await J(home, 'window.copied');
  check('assistance link', copied === `https://stub.invalid/#a=123456789.${'T'.repeat(24)}.${pw}`); await click(home, '关闭');

  // the banner the person at the machine sees
  await J(host, `desk.host.sessions([{sid:'x',name:'小林的 iPhone',os:'iPhone',ip:'203.0.113.9',since:Date.now(),kind:'temp'}])`);
  for (let i = 0; i < 40 && !find('bar.html')?.isVisible(); i++) await sleep(250);
  const bar = find('bar.html');
  check('banner shows while controlled', !!bar && bar.isVisible() && !bar.isFocused(), JSON.stringify(bar?.getBounds()));
  if (bar) await shot(bar, 'bar');
  await shot(home, 'home-session');
  await J(host, 'desk.host.sessions([])');
  check('banner goes away', await soon(() => !find('bar.html')));

  // pages
  await shot(home, 'home');
  for (const [i, n] of [[1, 'security'], [2, 'logs'], [3, 'settings']]) { await J(home, `document.querySelectorAll('nav button')[${i}].click()`); await shot(home, n); }
  const dlg = (v) => J(home, `(()=>{ const i=document.querySelector('dialog input:not([hidden])'); i.value=${JSON.stringify(v)}; i.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await press(home, 'dd button', '开启'); await soon(() => J(home, '!!document.querySelector("dialog input:not([hidden])")')); await dlg('goodpass12'); await sleep(100); await click(home, '下一步');
  check('two-step setup shows a code to scan', await soon(() => J(home, '!!document.querySelector("dialog svg.qr") && /JBSW Y3DP/.test(document.querySelector("dialog").innerText)'))); await shot(home, 'two-step');
  await dlg('123456'); await sleep(100); await press(home, 'dialog button', '开启');
  check('two-step setup is confirmed with a code', await soon(() => J(home, 'CALLS.some(c=>c[0]==="totpOn"&&c[1].code==="123456") && !document.querySelector("dialog")')));
  await J(host, `desk.note('连接 测试 '+${JSON.stringify(pw)}+' token=abc123 203.0.113.9')`); await J(host, `desk.host.log({event:'connect',name:'小林',ip:'203.0.113.9',detail:'下载了 工资表.xlsx'})`); await sleep(200);
  const r2 = await report(2), keep = JSON.parse(fs.readFileSync(path.join(profile, 'config.json'), 'utf8'));
  for (const s of ['== 系统 ==', '== 设置 ==', '小林', '文件传输', '203.0.x.x', '已登录 是', '被控 连接 测试 [已去除] token=[已去除]']) check('diagnostics contain ' + s, r2.includes(s));
  const priv = await J(host, 'desk.host.key()');
  for (const [n, s] of Object.entries({ 'temporary password': pw, 'first temporary password': st.tempPassword, login: 'stub-token', 'encrypted login': keep.settings.token.slice(4, 40), key: priv?.d ?? 'no key', 'file name': '工资表', server: 'stub.invalid', address: '203.0.113', 'device code': '123456789', 'account password': 'goodpass12' })) check(`diagnostics do not contain the ${n}`, r2.length > 500 && !r2.includes(s) && !fs.readFileSync(path.join(profile, 'diagnostic.log'), 'utf8').includes(s));
  fs.writeFileSync(path.join(shots, 'diagnostic.txt'), r2); await sleep(300); await shot(home, 'settings-diag');
  const over = await J(home, 'document.documentElement.scrollWidth > innerWidth'); check('no horizontal overflow', !over);
  check('no network requests', net.length === 0, net.join());
  const text = fs.readFileSync(path.join(profile, 'config.json'), 'utf8');
  check('login token is encrypted on disk', !text.includes('stub-token') && JSON.parse(text).settings.token.startsWith('enc:'));
  await J(home, 'window.confirm=()=>true;0'); await click(home, '退出登录');
  check('signing out takes this computer offline', await soon(async () => await J(home, '!!document.querySelector("[name=password]")') && (await J(home, 'desk.app.state()')).link === 'need-login'));
  const cfg = fs.readFileSync(path.join(profile, 'config.json'), 'utf8');
  check('temp password never hits the disk', ![st.tempPassword, pw].some((p) => cfg.includes(p) || text.includes(p)));
  console.log(failed ? `${failed} FAILED` : 'ALL PASSED'); app.exit(failed ? 1 : 0);
}).catch((e) => { console.error('ABORT', e); app.exit(2); });
