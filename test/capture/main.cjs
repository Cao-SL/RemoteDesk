// Local only: how many frames per second the screen capture delivers. No peer connection, no network.
const { app, BrowserWindow, desktopCapturer, session } = require('electron');
app.setPath('userData', require('path').join(require('os').tmpdir(), 'suidesk-cap-' + process.pid));
for (const a of (process.env.SW || '').split(' ').filter(Boolean)) { const [k, v] = a.split('='); v === undefined ? app.commandLine.appendSwitch(k) : app.commandLine.appendSwitch(k, a.slice(k.length + 1)); }
if (process.env.HIRES) console.log('timer', require('koffi').load('winmm.dll').func('uint timeBeginPeriod(uint)')(1));
app.whenReady().then(async () => {
  session.defaultSession.setDisplayMediaRequestHandler(async (_r, cb) => cb({ video: (await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }))[0] }));
  const m = new BrowserWindow({ x: 100, y: 100, width: 700, height: 500, focusable: false, alwaysOnTop: true, webPreferences: { backgroundThrottling: false } });
  await m.loadURL('data:text/html,<body style="margin:0;font:20px monospace"><pre id=p></pre><script>let n=0;window.c=0;const f=()=>{n++;c++;p.textContent=Array.from({length:20},(_,i)=>"line "+(n+i)+" "+"abc ".repeat((n+i)%2512)).join("\\n");requestAnimationFrame(f)};f()</script>');
  const w = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  await w.loadFile(__dirname + '/i.html');
  const r = await w.webContents.executeJavaScript(`(async()=>{const s=await navigator.mediaDevices.getDisplayMedia({video:{frameRate:{ideal:${+(process.env.FR || 60)},max:144}},audio:false});const t=s.getVideoTracks()[0];const rd=new MediaStreamTrackProcessor({track:t}).readable.getReader();const g=[];const e=performance.now()+7000;let l=0;while(performance.now()<e){const {value,done}=await rd.read();if(done)break;const n=performance.now();if(l)g.push(n-l);l=n;value.close()}g.sort((a,b)=>a-b);const st=t.getSettings();return {fps:+(1000*g.length/g.reduce((a,b)=>a+b,0)).toFixed(1),median:+g[g.length>>1].toFixed(1),p90:+g[Math.floor(g.length*.9)].toFixed(1),set:st.frameRate,size:st.width+'x'+st.height}})()`, true);
  const drawn = await m.webContents.executeJavaScript('c');
  console.log(`${process.env.GITHUB_ACTIONS ? '::notice::' : ''}CAPTURE ${process.env.SW || 'default'} ask ${process.env.FR || 60} fine timer ${process.env.HIRES ? 'yes' : 'no'} ${JSON.stringify(r)} drawn ${drawn}`);
  app.exit(0);
}).catch((e) => { console.log('ERR', e); app.exit(1); });
setTimeout(() => { console.log('timeout'); app.exit(1); }, 20000);
