// Local-only check of real input injection: everything goes into a window this script opens. No network.
const { app, BrowserWindow, screen } = require('electron');
const path = require('path'), os = require('os'), fs = require('fs');
require('esbuild').buildSync({ entryPoints: [path.join(__dirname, 'input-entry.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'koffi'], outfile: path.join(__dirname, '../../dist/test/input.cjs') });
const { createWindowsInjector, InputController, displayRect, listDisplays } = require('../../dist/test/input.cjs');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'suidesk-input-')));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${extra}`); };

app.whenReady().then(async () => {
  const wa = screen.getPrimaryDisplay().workArea;
  const w = new BrowserWindow({ x: wa.x + 300, y: wa.y + 200, width: 700, height: 420, alwaysOnTop: true, title: 'SuiDesk input test' });
  await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<body style="margin:0"><textarea id=t style="position:absolute;left:100px;top:100px;width:400px;height:200px"></textarea><script>window.L=[];for(const k of ['mousedown','mouseup','click','dblclick','contextmenu','wheel','keydown','keyup','mousemove'])addEventListener(k,e=>{if(k=='contextmenu')e.preventDefault();L.push({k,x:e.clientX,y:e.clientY,b:e.button,c:e.code,dy:e.deltaY})},{capture:true,passive:false})</script>`));
  w.show(); w.focus(); await sleep(600);
  const os_ = createWindowsInjector(), ic = new InputController(os_), saved = os_.cursor();
  ic.localPriority = false; // the harness itself decides when it is safe to type
  const js = (c) => w.webContents.executeJavaScript(c), take = async () => { await sleep(150); const l = await js('L.splice(0)'); return l; };
  const d = screen.getPrimaryDisplay(), id = String(d.id), r = displayRect(d), b = w.getContentBounds();
  console.log('displays', JSON.stringify(listDisplays()), 'rect', JSON.stringify(r), 'elevated', ic.elevated, 'blocked', os_.blocked());
  // content px (DIP) -> normalised display position
  const at = (x, y) => ({ x: (b.x + x - d.bounds.x) / d.bounds.width, y: (b.y + y - d.bounds.y) / d.bounds.height });
  const p = at(200, 150), go = (m) => { if (!w.isFocused()) throw new Error('test window lost focus, stopping'); ic.apply('s', id, m); };

  for (const [x, y] of [[0, 0], [0.5, 0.5], [0.99999, 0.99999], [p.x, p.y]]) {
    ic.apply('s', id, { t: 'm', x, y, s: 1 }); await sleep(30);
    const c = os_.cursor(), wx = r.x + Math.min(r.width - 1, Math.floor(x * r.width)), wy = r.y + Math.min(r.height - 1, Math.floor(y * r.height));
    check(`move ${x.toFixed(3)},${y.toFixed(3)}`, c.x === wx && c.y === wy, `got ${c.x},${c.y} want ${wx},${wy}`);
  }
  await take();
  go({ t: 'b', b: 0, d: true, ...p }); go({ t: 'b', b: 0, d: false, ...p }); go({ t: 'b', b: 0, d: true, ...p }); go({ t: 'b', b: 0, d: false, ...p });
  let l = await take();
  check('double click at the right spot', l.some((e) => e.k === 'dblclick' && Math.abs(e.x - 200) <= 1 && Math.abs(e.y - 150) <= 1), JSON.stringify(l.filter((e) => e.k === 'dblclick')));
  go({ t: 'b', b: 2, d: true, ...p }); go({ t: 'b', b: 2, d: false, ...p });
  check('right click', (await take()).some((e) => e.k === 'contextmenu'));
  go({ t: 'w', dx: 0, dy: 100 }); l = await take();
  check('wheel down', l.some((e) => e.k === 'wheel' && e.dy > 0), JSON.stringify(l.filter((e) => e.k === 'wheel').map((e) => e.dy)));
  for (let i = 0; i < 20; i++) go({ t: 'w', dx: 0, dy: -5 });
  check('small wheel deltas add up', (await take()).filter((e) => e.k === 'wheel').reduce((n, e) => n + e.dy, 0) < 0);

  const text = '你好，SuiDesk 😀 ñ\n第二行';
  go({ t: 'x', s: text }); await sleep(300);
  check('unicode text', (await js('t.value')) === text, JSON.stringify(await js('t.value')));
  await take();
  const down = (c) => go({ t: 'k', c, d: true }), up = (c) => go({ t: 'k', c, d: false });
  down('ControlLeft'); down('KeyA'); up('KeyA'); up('ControlLeft'); down('Delete'); up('Delete'); await sleep(150);
  check('Ctrl+A, Delete', (await js('t.value')) === '');
  l = await take();
  check('scancodes map to codes', ['ControlLeft', 'KeyA', 'Delete'].every((c) => l.some((e) => e.k === 'keydown' && e.c === c)));
  for (const c of ['ArrowLeft', 'Home', 'End', 'NumpadAdd', 'ControlRight', 'PageUp', 'F8', 'Backslash']) { down(c); up(c); }
  l = await take();
  const miss = ['ArrowLeft', 'Home', 'End', 'NumpadAdd', 'ControlRight', 'PageUp', 'F8', 'Backslash'].filter((c) => !l.some((e) => e.k === 'keydown' && e.c === c));
  check('extended keys', !miss.length, miss.join());

  // Some sessions report an empty `code` for right Shift, so check what it does instead.
  await js("t.value=''"); down('ShiftRight'); down('Digit1'); up('Digit1'); up('ShiftRight'); await sleep(150);
  check('right shift shifts', /^[!！]$/.test(await js('t.value')), await js('t.value')); await take();

  down('ShiftLeft'); go({ t: 'b', b: 0, d: true, ...p }); await take(); ic.release('s'); l = await take();
  check('release on disconnect lets go of keys and buttons', l.some((e) => e.k === 'keyup' && e.c === 'ShiftLeft') && l.some((e) => e.k === 'mouseup'));

  // local priority: our own injected input must never be mistaken for the person at the machine
  ic.localPriority = true; let local = 0; ic.onLocalActive = (v) => { if (v) local++; }; await sleep(300); ic.watch(true);
  const before = os_.idle();
  for (let i = 0; i < 60; i++) { ic.apply('s', id, { t: 'm', ...at(200 + i, 150), s: i }); await sleep(16); }
  const after = os_.idle();
  console.log('idle clock: lastInput-lastInjected =', after.lastInput - after.lastInjected, 'before', before.lastInput - before.lastInjected);
  check('own injection is not treated as local activity', local === 0, `events ${local} (a real mouse move during the test would also trigger this)`);
  // a second injector stands in for the local user: same OS path, unknown to the controller
  await sleep(300); const other = createSecond(); other.moveBy(3, 0); await sleep(80); const c0 = os_.cursor();
  ic.apply('s', id, { t: 'm', x: 0.5, y: 0.5, s: 999 }); await sleep(60); const c1 = os_.cursor();
  check('remote input pauses while the local user moves', local === 1 && c0.x === c1.x && c0.y === c1.y, `events ${local}`);
  await sleep(700); ic.apply('s', id, { t: 'm', ...p, s: 1000 }); await sleep(40);
  check('and resumes afterwards', Math.abs(os_.cursor().x - (r.x + p.x * r.width)) <= 1);
  ic.watch(false); if (saved) os_.moveTo(saved.x, saved.y);
  console.log(failed ? `${failed} FAILED` : 'ALL PASSED'); app.exit(failed ? 1 : 0);
}).catch((e) => { console.error('ABORT', e); app.exit(2); });

function createSecond() {
  const koffi = require('koffi'), u = koffi.load('user32.dll'), f = u.func('void __stdcall mouse_event(uint32 f, int32 dx, int32 dy, uint32 d, uintptr_t e)');
  return { moveBy: (x, y) => f(1, x, y, 0, 0) };
}
