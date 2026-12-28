/**
 * How long the picture takes over a long, slightly lossy path. Started by `nat.sh far`, in GitHub Actions only.
 * Both ends share one clock: the page being watched paints the time of its last change as black and white squares,
 * and the viewer reads them back from the video.
 */
import './guard.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron, chromium } from 'playwright-core';
import type { Page } from 'playwright-core';
import { createAccounts, signInDesktop } from './signin.ts';

const { NAT_DIR: dir, NAT_URL: url } = process.env as Record<string, string>;
const [W, H] = (process.env.SCREEN || '1280x800').split('x').map(Number);
const trials = (t?: string) => (t ? [`--force-fieldtrials=${t}`] : []);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | false | null | undefined> | T | false | null | undefined, ms = 40_000): Promise<T> {
  let last: unknown;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } }
  throw new Error(`timeout: ${what}${last ? ` (${last})` : ''}`);
}
const put = (name: string, v: unknown) => { writeFileSync(join(dir, name + '.tmp'), JSON.stringify(v)); renameSync(join(dir, name + '.tmp'), join(dir, name)); };
const read = (name: string) => JSON.parse(readFileSync(join(dir, name), 'utf8'));

/** Overrides tried against the current build; empty means the product as it is. */
interface Variant { name: string; quality?: string; loss?: number; rate?: number; hint?: string; codec?: string; mode?: string; start?: number; max?: number }
const all: Variant[] = process.env.PICTURE_LAB ? JSON.parse(process.env.PICTURE_LAB) : [{ name: 'clean' }, { name: 'loss 1%', loss: 1 }, { name: '3 Mbit/s', rate: 3 }];

const CONTENT = `<!doctype html><meta charset=utf8><style>*{margin:0}body{font:14px/19px monospace;background:#fff;color:#222;overflow:hidden;width:100vw;height:100vh}canvas{position:fixed;left:0;top:0;z-index:2}pre{position:absolute;top:30px;left:10px}i{font-style:normal;color:#0a5}b{color:#a05}</style><canvas id=c width=420 height=24></canvas><pre id=p></pre><script>
const W='const function return import export await async if else for while value index result buffer stream session device window capture encode picture network relay'.split(' ');let seed=7;const r=()=>(seed=(seed*1103515245+12345)&0x7fffffff)/0x7fffffff;
const line=(n)=>{let s=String(n).padStart(5)+'  '+' '.repeat(Math.floor(r()*5)*2);const k=4+Math.floor(r()*${Math.round(W / 105)});for(let i=0;i<k;i++){const w=W[Math.floor(r()*W.length)];s+=(r()<.2?'<i>'+w+'</i>':r()<.2?'<b>'+w+'</b>':w)+(r()<.3?'(':r()<.3?'); ':' ')}return s};
let top_=0;const lines=Array.from({length:6000},(_,i)=>line(i));const g=c.getContext('2d');
function mark(){const t=Date.now()&0xffff,k=(t^(t>>4)^(t>>8)^(t>>12))&15,v=t|(k<<16);g.fillStyle='#fff';g.fillRect(0,0,420,24);for(let i=0;i<20;i++){g.fillStyle=v>>i&1?'#000':'#fff';g.fillRect(i*20,0,20,24)}g.fillStyle='#000';g.fillRect(400,0,20,24)}
function draw(){p.innerHTML=lines.slice(top_,top_+${Math.floor((H - 40) / 19)}).join('\\n');mark()}draw();
let typed='';const act={type(){typed+=W[Math.floor(r()*W.length)][0];lines[top_+20]=typed;draw()},page(){top_=(top_+55)%5900;draw()},scroll(){const e=performance.now()+3000;const f=()=>{top_=(top_+1)%5900;draw();if(performance.now()<e)requestAnimationFrame(f)};f()}};
</script>`;

async function host(): Promise<void> {
  const app = await _electron.launch({ args: [...trials(process.env.HOST_TRIALS), '.'], env: { ...process.env, SUIDESK_PROFILE: mkdtempSync(join(tmpdir(), 'suidesk-pic-')) } as Record<string, string> });
  const home = await until('home window', () => app.windows().find((w) => w.url().includes('index.html')));
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as typeof dialog.showMessageBox; });
  const err = await home.evaluate(async (u) => { await window.desk!.app!.update({ rotateAfterSession: false }); return window.desk!.app!.setServer(u); }, url);
  if (err) throw new Error(err);
  const engine = await until('host window', async () => { for (const w of app.windows()) if (await w.evaluate(() => window.desk?.role === 'host').catch(() => false)) return w; return null; });
  await engine.evaluate(() => {
    const g = globalThis as any; g.lab = {};
    const PC = RTCPeerConnection; g.RTCPeerConnection = class extends PC { constructor(c?: RTCConfiguration) { super(c); g.pc = this; } };
    const cp = RTCRtpTransceiver.prototype.setCodecPreferences;
    RTCRtpTransceiver.prototype.setCodecPreferences = function (l) { const k = g.lab.codec; return cp.call(this, k ? [...l].sort((a: any, b: any) => Number(b.mimeType.toLowerCase() === k) - Number(a.mimeType.toLowerCase() === k)) : l); };
    const sp = RTCRtpSender.prototype.setParameters;
    RTCRtpSender.prototype.setParameters = function (p: any) { if (this.track?.kind === 'video') { if (g.lab.mode) p.encodings[0].scalabilityMode = g.lab.mode; if (g.lab.max) p.encodings[0].maxBitrate = g.lab.max * 1e6; } return (sp as any).call(this, p); };
    const hint = Object.getOwnPropertyDescriptor(MediaStreamTrack.prototype, 'contentHint')!;
    Object.defineProperty(MediaStreamTrack.prototype, 'contentHint', { get: hint.get, set(v) { hint.set!.call(this, this.kind === 'video' && g.lab.hint ? g.lab.hint : v); } });
    const sr = PC.prototype.setRemoteDescription;
    PC.prototype.setRemoteDescription = function (d: any) { return (sr as any).call(this, g.lab.start ? { ...d, sdp: d.sdp.replace(/x-google-start-bitrate=\d+/g, `x-google-start-bitrate=${g.lab.start}`) } : d) as any; };
  });
  const [content] = await Promise.all([app.waitForEvent('window'), app.evaluate(({ BrowserWindow }, { html, W, H }) => {
    const w = new BrowserWindow({ x: 0, y: 0, width: W, height: H, frame: false, alwaysOnTop: true, webPreferences: { partition: 'content', backgroundThrottling: false } });
    void w.loadURL('data:text/html;base64,' + Buffer.from(html).toString('base64'));
  }, { html: CONTENT, W, H })]);
  await until('account', () => existsSync(join(dir, 'account')), 60_000);
  await signInDesktop(home, 'nat');
  let done = '', n = 0;
  while (!existsSync(join(dir, 'done'))) {
    const s = await home.evaluate(() => window.desk!.app!.state());
    if (s.link === 'online' && s.id) put('host.json', { password: s.tempPassword, sessions: s.sessions.length });
    if (existsSync(join(dir, 'ask.json'))) {
      const q = read('ask.json') as { n: number; what: string; v?: Variant };
      if (q.n !== n) {
        n = q.n; let a: unknown = null;
        if (q.what === 'variant') await engine.evaluate((v) => { (globalThis as any).lab = v; }, q.v!);
        else if (q.what === 'stats') a = await engine.evaluate(async () => {
          const l = [...(await (globalThis as any).pc.getStats()).values()] as any[], o = l.find((x) => x.type === 'outbound-rtp' && x.kind === 'video'), p = l.find((x) => x.type === 'candidate-pair' && x.nominated);
          return { pts: (globalThis as any).pc.localDescription.sdp.match(/a=rtpmap:12[23] .*/g)?.join(' '), enc: o?.encoderImplementation, mode: o?.scalabilityMode, frames: o?.framesEncoded, time: o?.totalEncodeTime, qp: o?.qpSum, bytes: o?.bytesSent, resent: o?.retransmittedBytesSent, target: o?.targetBitrate, can: p?.availableOutgoingBitrate, limit: o?.qualityLimitationReason, w: o?.frameWidth, delay: o?.totalPacketSendDelay, packets: o?.packetsSent };
        });
        else await content.evaluate((k) => { (0, eval)(`act.${k}()`); }, q.what);
        put('answer.json', { n, a });
      }
    }
    await sleep(5);
  }
  await app.close().catch(() => {}); void done;
}

/** Everything the viewer shows, with the time encoded in it. Runs in the page. */
const watch = (page: Page) => page.evaluate(({ W, H }) => {
  const g = globalThis as any, v = document.querySelector('video')!, c = document.createElement('canvas'), x = c.getContext('2d', { willReadFrequently: true })!;
  c.width = W; c.height = H; g.seen = []; g.keep = false;
  const f = () => {
    const at = Date.now();
    x.drawImage(v, 0, 0, W, H);
    const m = x.getImageData(0, 12, 420, 1).data; let k = 0;
    for (let i = 0; i < 20; i++) if (m[(i * 20 + 10) * 4] < 128) k |= 1 << i;
    const t = k & 0xffff, ok = ((t ^ (t >> 4) ^ (t >> 8) ^ (t >> 12)) & 15) === k >> 16 && m[410 * 4] < 128;
    let px: Uint8Array | null = null;
    if (g.keep) { const d = x.getImageData(0, 60, 640, 360).data; px = new Uint8Array(640 * 360); for (let i = 0; i < px.length; i++) px[i] = d[i * 4 + 1]; }
    g.seen.push({ at, t: ok ? t : -1, px });
    v.requestVideoFrameCallback(f);
  };
  v.requestVideoFrameCallback(f);
}, { W, H });

async function viewer(): Promise<void> {
  const browser = await chromium.launch({ channel: 'chrome', args: trials(process.env.VIEWER_TRIALS) });
  const { user: page } = await createAccounts(browser, url + readFileSync(join(dir, 'setup'), 'utf8').trim(), 'nat');
  await page.setViewportSize({ width: W, height: H });
  writeFileSync(join(dir, 'account'), '');
  await until('host online', () => existsSync(join(dir, 'host.json')), 60_000);
  await page.addInitScript(() => { const PC = RTCPeerConnection; (window as any).RTCPeerConnection = class extends PC { constructor(c?: RTCConfiguration) { super(c); (window as any).pc = this; } }; });
  let n = 0;
  const ask = async (what: string, v?: Variant): Promise<any> => { put('ask.json', { n: ++n, what, v }); return (await until(what, () => { const a = read('answer.json'); return a.n === n ? a : null; }, 15_000)).a; };
  const line = (v: Variant) => { for (const [ns, dev] of [['sd-ra', 'wan'], ['sd-rb', 'wan'], ['sd-net', 'p-sd-ra'], ['sd-net', 'p-sd-rb']]) execFileSync('sudo', ['ip', 'netns', 'exec', ns, 'tc', 'qdisc', 'replace', 'dev', dev, 'root', 'netem', 'delay', '80ms', '3ms', '25%', 'limit', '2000', ...(v.loss ? ['loss', `${v.loss / 2}%`] : []), ...(dev === 'wan' && ns === 'sd-ra' ? ['rate', `${v.rate ?? 20}mbit`] : [])]); };
  const med = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? `${Math.round(s[s.length >> 1])}/${Math.round(s[Math.floor(s.length * 0.9)])}` : '-'; };
  const failed: string[] = [];
  for (const v of all) {
    try {
      line(v); await ask('variant', v);
      await page.evaluate((q) => { localStorage.setItem('suidesk.stats', 'true'); localStorage.setItem('suidesk.quality', JSON.stringify(q)); }, v.quality ?? 'balanced');
      await page.reload();
      await page.locator('button.item:not([disabled])').first().click();
      await page.getByLabel('密码', { exact: true }).fill(read('host.json').password); await page.getByRole('button', { name: '连接', exact: true }).click();
      await until('picture', () => page.evaluate(() => (document.querySelector('video')?.videoWidth ?? 0) > 0));
      await sleep(3000); await watch(page);
      const rx = () => page.evaluate(async () => { const pc = (window as any).pc as RTCPeerConnection | undefined; if (!pc) return null; const o = ([...(await pc.getStats()).values()] as any[]).find((q) => q.type === 'inbound-rtp' && q.kind === 'video'); return { jb: o.jitterBufferDelay, n: o.jitterBufferEmittedCount, dec: o.totalDecodeTime, fd: o.framesDecoded, lost: o.packetsLost, nack: o.nackCount }; });
      const r0 = await rx();
      const res: Record<string, { first: number[]; clear: number[] }> = {};
      const s0 = await ask('stats');
      for (const [kind, times] of [['type', 10], ['page', 8]] as const) {
        const r = res[kind] = { first: [], clear: [] } as { first: number[]; clear: number[] };
        for (let i = 0; i < times; i++) {
          await page.evaluate(() => { const g = globalThis as any; g.last = g.seen.at(-1)?.t; g.seen = []; g.keep = true; });
          await ask(kind); await sleep(kind === 'page' ? 2200 : 1000);
          const m = await page.evaluate(() => {
            const g = globalThis as any, s = g.seen.filter((x: any) => x.t >= 0 && x.t !== g.last); if (!s.length) return null;
            const e = s.at(-1).px as Uint8Array, near = (p: Uint8Array) => { let d = 0; for (let j = 0; j < p.length; j++) d += Math.abs(p[j] - e[j]); return d / p.length < 2.5; };
            let k = s.length - 1; while (k > 0 && near(s[k - 1].px)) k--;
            const lag = (x: any) => ((x.at & 0xffff) - s[0].t + 65536) & 0xffff; g.keep = false;
            return { first: lag(s[0]), clear: lag(s[k]) };
          });
          if (m) { r.first.push(m.first); r.clear.push(m.clear); } else r.first.push(9999);
        }
      }
      const s1 = await ask('stats');
      await page.evaluate(() => { const g = globalThis as any; g.keep = false; g.seen = []; });
      await ask('scroll'); await sleep(4200);
      const sc = await page.evaluate(() => { const s = (globalThis as any).seen.filter((x: any) => x.t >= 0); let gap = 0; for (let i = 1; i < s.length; i++) gap = Math.max(gap, s[i].at - s[i - 1].at); return { lag: s.map((x: any) => ((x.at & 0xffff) - x.t + 65536) & 0xffff), n: s.length, gap }; });
      const s2 = await ask('stats'), r2 = await rx();
      const kb = (a: any, b: any) => Math.round((b.bytes - a.bytes) / 1000), per = (a: any, b: any, k: string) => ((b[k] - a[k]) / Math.max(1, b.frames - a.frames));
      const codec = (await page.innerText('.stats')).match(/VP8|VP9|AV1|H264/)?.[0];
      const out = `PICTURE ${v.name} | ${codec} ${s1.enc} ${s1.mode ?? ''} | type ${med(res.type.first)} clear ${med(res.type.clear)} | page ${med(res.page.first)} clear ${med(res.page.clear)} ms, ${kb(s0, s1)} KB | scroll lag ${med(sc.lag)} ms ${(sc.n / 3).toFixed(0)} fps gap ${sc.gap} ms ${kb(s1, s2)} KB | qp ${per(s0, s1, 'qp').toFixed(0)}/${per(s1, s2, 'qp').toFixed(0)} encode ${(per(s1, s2, 'time') * 1000).toFixed(0)} ms, can send ${((s2.can ?? 0) / 1e6).toFixed(1)} Mbit/s, limit ${s2.limit} | buffer ${r0 && r2 ? Math.round(1000 * (r2.jb - r0.jb) / Math.max(1, r2.n - r0.n)) : '?'} ms decode ${r0 && r2 ? Math.round(1000 * (r2.dec - r0.dec) / Math.max(1, r2.fd - r0.fd)) : '?'} ms lost ${r2?.lost} nack ${r2?.nack} | ${s1.pts}`;
      console.log(`${process.env.GITHUB_ACTIONS ? '::notice::' : ''}${out}`);
    } catch (e) { failed.push(v.name); console.log('FAIL', v.name, e); }
    await page.getByLabel('断开连接').click().catch(() => {});
    await until('session gone', () => read('host.json').sessions === 0).catch(() => {});
  }
  await browser.close();
  if (failed.length) throw new Error('failed: ' + failed.join(', '));
}

(process.argv[2] === 'host' ? host() : viewer()).then(() => process.exit(0), (e) => { console.error('FAIL', process.argv[2], e); process.exit(1); });
