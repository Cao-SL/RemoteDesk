// Viewer UI against a mock session, on desktop and phone sizes. No network: pages come from an in-process protocol.
const { app, BrowserWindow, protocol } = require('electron');
const path = require('path'), os = require('os'), fs = require('fs');
const root = path.join(__dirname, '../..'), shots = path.join(root, 'dist/test/shots'), web = path.join(root, 'dist/web');
fs.mkdirSync(shots, { recursive: true });
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'suidesk-viewer-')));
protocol.registerSchemesAsPrivileged([{ scheme: 'mock', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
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
    const w = new BrowserWindow({ width, height, useContentSize: true, webPreferences: { backgroundThrottling: false } });
    w.webContents.on('console-message', (e) => { if (e.level !== 'info' && e.level !== 'debug') console.log('  [page]', e.message.slice(0, 300)); });
    if (mobile) { await w.loadURL('mock://app/icon.svg'); w.webContents.debugger.attach(); const c = (m, p) => w.webContents.debugger.sendCommand(m, p); await c('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 3, mobile: true }); await c('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }); }
    await w.loadURL('mock://app/' + hash); await sleep(900);
    return w;
  };
  const J = (w, c) => w.webContents.executeJavaScript(c, true), take = async (w) => { await sleep(120); return J(w, 'LOG.splice(0)'); };
  const shot = async (w, n) => { await sleep(300); fs.writeFileSync(path.join(shots, n + '.png'), (await w.webContents.capturePage()).toPNG()); };

  // ---------- desktop ----------
  let w = await mk(1280, 800, '#c=123456789.abcd2345');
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
  await J(w, 'document.querySelector("[aria-label=更多]").click()'); w.destroy();

  // ---------- phone ----------
  w = await mk(390, 780, '', true); await shot(w, 'phone-home'); w.destroy();
  w = await mk(390, 780, '#c=123456789.abcd2345', true); await take(w);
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
  w = await mk(844, 390, '#c=123456789.abcd2345', true); await shot(w, 'phone-landscape'); w.destroy();
  w = await mk(390, 780, '#c=123456789', true); await J(w, 'document.querySelector(".connect").requestSubmit()'); await sleep(500); check('asks for a password when none was given', await J(w, 'document.body.innerText.includes("输入密码")')); await shot(w, 'phone-password');
  console.log(failed ? `${failed} FAILED` : 'ALL PASSED'); app.exit(failed ? 1 : 0);
}).catch((e) => { console.error('ABORT', e); app.exit(2); });
app.on('window-all-closed', () => {});
