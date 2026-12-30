// Viewer UI against a mock session, on desktop and phone sizes. No network: pages come from an in-process protocol.
const { app, BrowserWindow, protocol } = require('electron');
const path = require('path'), os = require('os'), fs = require('fs');
const root = path.join(__dirname, '../..'), shots = path.join(root, 'dist/test/shots'), web = path.join(root, 'dist/web');
fs.mkdirSync(shots, { recursive: true });
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'suidesk-viewer-')));
protocol.registerSchemesAsPrivileged([{ scheme: 'mock', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
const ASSIST = `#a=123456789.${'T'.repeat(24)}.abcd2345`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${extra}`); };
const near = (a, b, e = 0.003) => Math.abs(a - b) <= e;

app.whenReady().then(async () => {
  const mocked = (await require('esbuild').build({ entryPoints: [path.join(root, 'src/client/ui/app.tsx')], bundle: true, write: false, format: 'esm', jsx: 'automatic', jsxImportSource: 'preact', outdir: 'x',
    plugins: [{ name: 'mock', setup(b) { b.onResolve({ filter: /core\/viewer\.ts$/ }, () => ({ path: path.join(__dirname, 'mock-viewer.ts') })); } }] })).outputFiles[0].text;
  const css = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'";
  protocol.handle('mock', (r) => {
    const p = new URL(r.url).pathname, f = p === '/' ? '/index.html' : p, type = { js: 'text/javascript', css: 'text/css', html: 'text/html', svg: 'image/svg+xml', png: 'image/png' }[f.split('.').pop()] ?? 'application/json';
    if (f === '/sw.js') return new Response('', { status: 404 });
    return new Response(f === '/app.js' ? mocked : fs.readFileSync(path.join(web, path.basename(f))), { headers: { 'Content-Type': type, 'Content-Security-Policy': css } });
  });
  const mk = async (width, height, hash, mobile) => {
    const w = new BrowserWindow({ width, height, useContentSize: true, webPreferences: { backgroundThrottling: false, preload: path.join(__dirname, 'stub-server.js'), contextIsolation: false } });
    w.webContents.on('console-message', (e) => { if (e.level !== 'info' && e.level !== 'debug') console.log('  [page]', e.message.slice(0, 300)); });
    if (mobile) { await w.loadURL('mock://app/icon.svg'); w.webContents.debugger.attach(); const c = (m, p) => w.webContents.debugger.sendCommand(m, p); await c('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 3, mobile: true }); await c('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }); }
    await w.loadURL('mock://app/' + hash); await sleep(900);
    return w;
  };
  const J = (w, c) => w.webContents.executeJavaScript(c, true), take = async (w) => { await sleep(120); return J(w, 'LOG.splice(0)'); };
  const shot = async (w, n) => { await sleep(300); fs.writeFileSync(path.join(shots, n + '.png'), (await w.webContents.capturePage()).toPNG()); };

  // ---------- desktop ----------
  let w = await mk(1280, 800, ASSIST);
  w.focus();
  check('password link leaves the address bar', (await J(w, 'location.href')) === 'mock://app/' && !(await J(w, 'document.body.innerText')).includes('abcd2345'));
  await take(w); const E = (o) => w.webContents.sendInputEvent(o);
  // 1920x1080 in 1280x800 -> 1280x720, 40 px bars top and bottom
  E({ type: 'mouseMove', x: 640, y: 400 }); let l = await take(w), m = l.filter((e) => e.t === 'm').pop();
  check('centre maps to centre', m && near(m.x, .5) && near(m.y, .5), JSON.stringify(m));
  E({ type: 'mouseMove', x: 320, y: 220 }); m = (await take(w)).filter((e) => e.t === 'm').pop(); check('letterbox accounted for', m && near(m.x, .25) && near(m.y, .25), JSON.stringify(m));
  E({ type: 'mouseMove', x: 5, y: 790 }); m = (await take(w)).filter((e) => e.t === 'm').pop(); check('bars clamp to the edge', m && m.y === 1, JSON.stringify(m));
  E({ type: 'mouseDown', x: 640, y: 400, button: 'left', clickCount: 1 }); E({ type: 'mouseMove', x: 700, y: 400, button: 'left', modifiers: ['leftButtonDown'] }); E({ type: 'mouseUp', x: 700, y: 400, button: 'left', clickCount: 1 });
  l = await take(w); check('drag: press, move, release', JSON.stringify(l.filter((e) => e.t === 'b').map((e) => [e.b, e.d])) === '[[0,true],[0,false]]' && l.some((e) => e.t === 'm'), JSON.stringify(l.map((e) => e.t)));
  E({ type: 'mouseDown', x: 640, y: 400, button: 'right', clickCount: 1 }); E({ type: 'mouseUp', x: 640, y: 400, button: 'right', clickCount: 1 });
  check('right button', JSON.stringify((await take(w)).filter((e) => e.t === 'b').map((e) => [e.b, e.d])) === '[[2,true],[2,false]]');
  E({ type: 'mouseWheel', x: 640, y: 400, deltaX: 0, deltaY: -120, canScroll: true }); l = await take(w); check('wheel down is positive', l.some((e) => e.t === 'w' && e.dy > 0), JSON.stringify(l));
  const key = (t, k, mod) => E({ type: t, keyCode: k, modifiers: mod });
  key('keyDown', 'Tab'); key('keyUp', 'Tab'); key('keyDown', 'F5'); key('keyUp', 'F5'); key('keyDown', 'W', ['control']); key('keyUp', 'W', ['control']);
  l = (await take(w)).filter((e) => e.t === 'k'); check('Tab, F5, Ctrl+W go to the remote side', ['Tab', 'F5', 'KeyW'].every((c) => l.some((e) => e.c === c && e.d) && l.some((e) => e.c === c && !e.d)) && !w.isDestroyed(), JSON.stringify(l.map((e) => e.c + (e.d ? '+' : '-'))));
  key('keyDown', 'A'); await take(w); await J(w, 'window.dispatchEvent(new Event("blur"))'); check('losing focus releases keys', (await take(w)).some((e) => e.t === 'up'));
  await shot(w, 'viewer');
  for (const [t, n] of [['快捷操作', 'shortcuts'], ['文件传输', 'files'], ['更多', 'more']]) { await J(w, `document.querySelector('[aria-label="${t}"]').click()`); await shot(w, 'viewer-' + n); }
  await take(w); await J(w, '[...document.querySelectorAll(".seg button")].find(b=>b.textContent=="原画").click()'); await sleep(400);
  check('quality change is sent', (await take(w)).some((e) => e.t === 'view' && e.a[0] === 'original'));
  const hide = '[...document.querySelectorAll("label.row")].find(b=>b.textContent.includes("隐藏对方屏幕内容")).querySelector("input")';
  await J(w, hide + '.click()'); check('blacking out the other monitors can be switched on', (await take(w)).some((e) => e.t === 'hide' && e.on) && await J(w, hide + '.checked'));
  await J(w, `(async()=>{const c=new OffscreenCanvas(40,30);c.getContext('2d').fillRect(0,0,9,9);const d=new DataTransfer();d.items.add(new File([await c.convertToBlob({type:'image/jpeg'})],'x.jpg',{type:'image/jpeg'}));document.body.dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true}))})()`);
  await sleep(300); check('a pasted picture is sent', (await take(w)).some((e) => e.t === 'image' && e.n > 60));
  await J(w, 'document.querySelector("[aria-label=更多]").click()'); w.destroy();

  // ---------- phone ----------

  w = await mk(390, 780, ASSIST, true); await take(w);
  const T = (type, pts) => w.webContents.debugger.sendCommand('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
  const tap = async (...p) => { await T('touchStart', p); await sleep(50); await T('touchEnd', []); };
  const B = (l) => JSON.stringify(l.filter((e) => e.t === 'b').map((e) => [e.b, e.d]));
  check('sound off until asked for', await J(w, 'document.querySelector("video").muted'));
  await tap([200, 400]); l = await take(w); check('pad: tap = left click at the cursor, not at the finger', B(l) === '[[0,true],[0,false]]' && near(l.find((e) => e.t === 'b').x, .5), JSON.stringify(l)); await sleep(350);
  await T('touchStart', [[200, 400]]); for (let i = 1; i <= 10; i++) { await T('touchMove', [[200 + i * 6, 400]]); await sleep(12); } await T('touchEnd', []);
  l = await take(w); m = l.filter((e) => e.t === 'm').pop(); check('pad: slide moves the cursor, no click', m && m.x > .52 && B(l) === '[]', JSON.stringify(m)); await sleep(350);
  await tap([150, 400], [230, 400]); check('two-finger tap = right click', B(await take(w)) === '[[2,true],[2,false]]'); await sleep(350);
  await tap([200, 400]); await sleep(60); await T('touchStart', [[200, 400]]); for (let i = 1; i <= 8; i++) { await T('touchMove', [[200 + i * 6, 400]]); await sleep(12); } await T('touchEnd', []);
  check('tap, hold and slide = drag', B(await take(w)) === '[[0,true],[0,false],[0,true],[0,false]]'); await sleep(350);
  await T('touchStart', [[150, 400], [230, 400]]); for (let i = 1; i <= 10; i++) { await T('touchMove', [[150, 400 - i * 8], [230, 400 - i * 8]]); await sleep(12); } await T('touchEnd', []);
  l = await take(w); check('two-finger slide = scroll', l.some((e) => e.t === 'w' && e.dy > 0) && B(l) === '[]'); await sleep(900); await take(w);
  await T('touchStart', [[180, 400], [210, 400]]); for (let i = 1; i <= 10; i++) { await T('touchMove', [[180 - i * 6, 400], [210 + i * 6, 400]]); await sleep(12); } await T('touchEnd', []);
  await sleep(400); check('pinch zooms and asks for more detail', await J(w, '!!document.querySelector(".unzoom")') && (await take(w)).some((e) => e.t === 'view')); await shot(w, 'phone-zoom');
  await J(w, 'document.querySelector(".unzoom").click(); document.querySelector("[aria-label=切换触控方式]").click()'); await sleep(200); await take(w);
  await tap([98, 390 + 0]); l = await take(w); const b0 = l.find((e) => e.t === 'b'); check('direct: tap lands under the finger', b0 && near(b0.x, .25, .01) && near(b0.y, .5, .02), JSON.stringify(b0)); await sleep(350);
  await J(w, 'document.querySelector("[aria-label=键盘]").click()'); await sleep(300); await take(w);
  await w.webContents.debugger.sendCommand('Input.insertText', { text: '你好' }); check('on-screen keyboard text', (await take(w)).some((e) => e.t === 'x' && e.s === '你好'));
  await J(w, '(()=>{const t=document.querySelector(".kb");t.value="";t.dispatchEvent(new InputEvent("input",{inputType:"deleteContentBackward",bubbles:true}))})()'); check('backspace on empty field', (await take(w)).some((e) => e.t === 'k' && e.c === 'Backspace'));
  await J(w, '[...document.querySelectorAll(".keys button")].find(b=>b.textContent=="Ctrl").click()'); await sleep(100); await w.webContents.debugger.sendCommand('Input.insertText', { text: 'c' });
  l = (await take(w)).filter((e) => e.t === 'k'); check('sticky Ctrl + c', JSON.stringify(l.map((e) => e.c + (e.d ? '+' : '-'))) === '["ControlLeft+","KeyC+","KeyC-","ControlLeft-"]', JSON.stringify(l)); await shot(w, 'phone-keys');
  await J(w, 'document.querySelector(".kb").blur()'); await J(w, 'document.querySelector("[aria-label=更多]").click()'); await shot(w, 'phone-more'); await J(w, '[...document.querySelectorAll(".sheet button")].find(b=>b.textContent=="文件传输").click()'); await shot(w, 'phone-files');
  check('no overflow on phone', await J(w, 'document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll(".bar button")].every(b=>{const r=b.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth}) && !!document.querySelector(".bar [aria-label=断开连接]")')); w.destroy();
  w = await mk(844, 390, ASSIST, true); await shot(w, 'phone-landscape'); w.destroy();

  // ---------- account, phone ----------
  const fill = (w, v) => J(w, `(()=>{ for (const [n,x] of Object.entries(${JSON.stringify(v)})) { const i=document.querySelector('[name="'+n+'"]'); i.value=x; i.dispatchEvent(new Event('input',{bubbles:true})); } })()`);
  const click = async (w, t) => { await J(w, `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(t)}).click()`); await sleep(350); };
  const text = (w) => J(w, 'document.body.innerText'), fits = (w) => J(w, 'document.documentElement.scrollWidth <= innerWidth');
  w = await mk(390, 780, '#join=' + 'J'.repeat(32) + '.' + encodeURIComponent('laowang'), true); await shot(w, 'phone-join');
  check('invitation leaves the address bar', (await J(w, 'location.href')) === 'mock://app/');
  await fill(w, { 'new-password': 'goodpass12', 'repeat-password': 'different12' }); await click(w, '保存并登录'); check('passwords must match', /不一致/.test(await text(w)));
  await fill(w, { 'repeat-password': 'goodpass12' }); await click(w, '保存并登录'); await sleep(500);
  check('choosing a password signs in', /我的电脑/.test(await text(w)) && /办公室台式机/.test(await text(w)));
  await sleep(4200); await shot(w, 'phone-home'); check('no overflow on the phone home page', await fits(w));
  await J(w, 'document.querySelector("[aria-label=账号和设置]").click()'); await sleep(300); await shot(w, 'phone-account'); check('no overflow on the account page', await fits(w)); await click(w, '完成');
  await J(w, '[...document.querySelectorAll("button.item")].find(b=>!b.disabled).click()'); await sleep(500); check('own computer still asks for its password', (await text(w)).includes('输入密码')); await shot(w, 'phone-password'); await click(w, '返回');
  await fill(w, {}); check('offline computers cannot be opened', await J(w, '[...document.querySelectorAll("button.item")].filter(b=>b.disabled).length===1'));
  await click(w, '账号管理'); await sleep(300); await shot(w, 'phone-admin'); check('no overflow on the phone admin page', await fits(w));
  await click(w, '操作记录'); await sleep(300); await shot(w, 'phone-records'); check('no overflow on the phone record page', await fits(w) && /停用账号/.test(await text(w))); w.destroy();
  // ---------- account, desktop browser ----------
  w = await mk(1280, 800, ''); check('stays signed in', /我的电脑/.test(await text(w)));
  await click(w, '账号管理'); await sleep(300); await shot(w, 'admin'); check('admin list', /明达贸易[\s\S]*已停用[\s\S]*未设密码/.test(await text(w)) && await fits(w));
  check('last backup is shown', /最近备份/.test(await text(w))); await click(w, '下载备份'); await sleep(300); await shot(w, 'admin-backup'); await click(w, '取消');
  await click(w, '操作记录'); await sleep(300); await shot(w, 'admin-records'); let rec = await text(w);
  check('records say what was done, to whom, by whom', /停用账号\s+studio-9/.test(rec) && /电脑数 3 → 5/.test(rec) && /每月中转 50\.00 GB → 100\.00 GB/.test(rec) && /有效期 长期 → /.test(rec) && /移除设备\s+dr\.chen\s+诊所前台/.test(rec) && /203\.0\.113\.9/.test(rec) && await fits(w), rec.slice(0, 300));
  await click(w, '更早的记录'); rec = await text(w); check('older records can be loaded', /服务器上直接操作/.test(rec) && /停用账号/.test(rec) && !/更早的记录/.test(rec));
  await J(w, `(()=>{const i=document.querySelector('[aria-label=搜索操作记录]'); i.value='dr.chen'; i.dispatchEvent(new Event('input',{bubbles:true}));})()`); await sleep(600); check('records can be searched', !/studio-9/.test(await text(w)) && /诊所前台/.test(await text(w)));
  await J(w, 'document.querySelector("[aria-label=返回账号管理]").click()'); await sleep(400); await J(w, '[...document.querySelectorAll("button")].find(b=>b.textContent.startsWith("24 小时内登录失败")).click()'); await sleep(400); rec = await text(w); await shot(w, 'admin-failed');
  check('failed sign-ins are listed on their own', /登录失败\s+admin\s+密码不正确\s+10 分钟内又试了 14 次\s+未登录\s+Linux 浏览器 · 198\.51\.100\.77/.test(rec) && /没有这个账号/.test(rec) && !/停用账号/.test(rec), rec.slice(0, 300));
  await J(w, 'document.querySelector("[aria-label=返回账号管理]").click()'); await sleep(300);
  await click(w, '新建账号'); await fill(w, { name: '王 五' }); await click(w, '创建'); check('bad user name is explained', /用户名为 2 到 40/.test(await text(w)));
  await fill(w, { name: 'WangWu', label: '王五', until: '2027-06-30' }); await shot(w, 'admin-new'); await click(w, '创建'); await sleep(300);
  const sent = await J(w, 'CALLS.find(c=>c[0]==="addUser")[1]'); check('new account limits', sent.maxDevices === 5 && sent.quota === 100 * 2 ** 30 && new Date(sent.expires).getDate() === 30 && sent.disabled === false, JSON.stringify(sent));
  check('invitation link', (await J(w, 'document.querySelector("[aria-label=设置链接]").value')).endsWith('/#join=' + 'N'.repeat(32) + '.wangwu')); await shot(w, 'admin-invite'); await click(w, '关闭');
  await J(w, '[...document.querySelectorAll("tr")].find(r=>r.innerText.includes("明达")).querySelector(".do button").click()'); await sleep(300); await shot(w, 'admin-edit'); await click(w, '取消');
  await J(w, 'localStorage.setItem("suidesk.token", JSON.stringify("d0.revoked")); location.reload()'); await sleep(1200); check('a revoked login returns to the sign-in page', /登录已失效/.test(await text(w)) && !(await J(w, 'localStorage.getItem("suidesk.token")')).includes('revoked')); await shot(w, 'web-login'); w.destroy();
  w = await mk(390, 780, '#join=used' + 'J'.repeat(32) + '.x', true); await fill(w, { 'new-password': 'goodpass12', 'repeat-password': 'goodpass12' }); await click(w, '保存并登录'); check('used invitation is explained', /链接已失效/.test(await text(w)));
  console.log(failed ? `${failed} FAILED` : 'ALL PASSED'); app.exit(failed ? 1 : 0);
}).catch((e) => { console.error('ABORT', e); app.exit(2); });
app.on('window-all-closed', () => {});
