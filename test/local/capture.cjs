// How many different pictures per second screen capture delivers while something moves on screen. No network.
//   npx electron test/local/capture.cjs [--name=x] [chromium switches]
const { app, BrowserWindow, desktopCapturer, screen, session } = require('electron');
const name = process.argv.find((a) => a.startsWith('--name='))?.slice(7) ?? 'default';
app.setPath('userData', require('node:path').join(require('node:os').tmpdir(), 'suidesk-capture'));
setTimeout(() => { console.log(name, 'TIMEOUT'); app.exit(1); }, 25000);
const ask = Number(process.argv.find((a) => a.startsWith('--ask='))?.slice(6) ?? 60);
if (process.argv.includes('--timer')) require('../../dist/test/timer.cjs').fineTimers();
app.whenReady().then(async () => {
  const d = screen.getPrimaryDisplay();
  session.defaultSession.setDisplayMediaRequestHandler(async (_r, cb) => { const s = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }); cb({ video: s.find((v) => v.display_id === String(d.id)) ?? s[0] }); });
  const show = new BrowserWindow({ x: d.bounds.x + 40, y: d.bounds.y + 40, width: 900, height: 600, frame: false, alwaysOnTop: true, focusable: false, webPreferences: { backgroundThrottling: false } });
  await show.loadURL('data:text/html,<body style="margin:0;background:white;overflow:hidden"><pre id=p style="font:14px monospace"></pre><script>let n=0;window.n=0;const l=Array.from({length:400},(_,i)=>i+" "+Math.random().toString(36).repeat(6));(function f(){n++;window.n=n;p.textContent=l.slice(n%25300,n%25300+40).join("\\n");requestAnimationFrame(f)})()</script>');
  const host = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  await host.loadFile(require('node:path').join(__dirname, '../../dist/desk-web/host.html'));
  process.getCPUUsage(); const shown0 = await show.webContents.executeJavaScript('n');
  const r = await host.webContents.executeJavaScript(`(async () => {
    const s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: ${ask}, max: 144 } } }), t = s.getVideoTracks()[0];
    const rd = new MediaStreamTrackProcessor({ track: t }).readable.getReader(), at = []; const end = performance.now() + 6000; let f0 = performance.now() + 1000;
    while (performance.now() < end) { const { value } = await rd.read(); if (!value) break; if (performance.now() > f0) at.push(performance.now()); value.close(); }
    const gaps = at.slice(1).map((v, i) => v - at[i]).sort((a, b) => a - b); const g = t.getSettings(); t.stop();
    return { fps: +(at.length / 5).toFixed(1), median: +gaps[gaps.length >> 1]?.toFixed(1), p90: +gaps[Math.floor(gaps.length * .9)]?.toFixed(1), size: g.width + 'x' + g.height, asked: g.frameRate };
  })()`, true);
  const cost = process.getCPUUsage().percentCPUUsage;
  const shown = (await show.webContents.executeJavaScript('n')) - shown0;
  console.log(name.padEnd(12), JSON.stringify(r), `painted ${(shown / 6.2).toFixed(0)}/s`, `${d.displayFrequency} Hz`, `main process ${cost.toFixed(0)}% cpu`);
  app.exit(0);
});
