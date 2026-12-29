/** One end of the two-router test; started by nat.sh inside its own network. The ends talk through files only. */
import './guard.ts';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron, chromium } from 'playwright-core';
import { createAccounts, signInDesktop } from './signin.ts';

const { NAT_MODE: mode, NAT_DIR: dir, NAT_URL: url, NAT_SHOTS: shots } = process.env as Record<string, string>;
interface HostStatus { id: string; password: string; sessions: number; cursor: { x: number; y: number }; screen: { width: number; height: number } }
const statusFile = join(dir, 'host.json');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | false | null | undefined> | T | false | null | undefined, ms = 40_000): Promise<T> {
  let last: unknown;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
  }
  throw new Error(`timeout: ${what}${last ? ` (${last})` : ''}`);
}

/** The desktop app on this end, connected to our server like a user would do it. */
async function desktop(tag: string) {
  const app = await _electron.launch({ args: ['.'], env: { ...process.env, SUIDESK_PROFILE: mkdtempSync(join(tmpdir(), 'suidesk-nat-')) } as Record<string, string> });
  app.process().stderr?.on('data', (d) => { for (const l of String(d).split('\n')) if (l.trim() && !l.includes('dbus')) console.log(`[${tag}]`, l); });
  const home = await until('home window', () => app.windows().find((w) => w.url().includes('index.html')));
  // Accept the self-signed certificate the way a user would, through the real prompt.
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as typeof dialog.showMessageBox; });
  const err = await home.evaluate(async (u) => { await window.desk!.app!.update({ rotateAfterSession: false }); return window.desk!.app!.setServer(u); }, url);
  if (err) throw new Error(err);
  return { app, home };
}

async function host(): Promise<void> {
  const { app, home } = await desktop('host');
  await until('account', () => existsSync(join(dir, 'account')), 60_000);
  await signInDesktop(home, 'nat');
  while (!existsSync(join(dir, 'done'))) {
    const s = await home.evaluate(() => window.desk!.app!.state());
    const at = await app.evaluate(({ screen }) => ({ cursor: screen.getCursorScreenPoint(), screen: screen.getPrimaryDisplay().size }));
    if (s.link === 'online' && s.id) {
      const out: HostStatus = { id: s.id, password: s.tempPassword, sessions: s.sessions.length, ...at };
      writeFileSync(statusFile + '.tmp', JSON.stringify(out)); renameSync(statusFile + '.tmp', statusFile);
    }
    await sleep(150);
  }
  await app.close().catch(() => {});
}

async function viewer(): Promise<void> {
  const status = () => JSON.parse(readFileSync(statusFile, 'utf8')) as HostStatus;
  const browser = await chromium.launch({ channel: 'chrome' });
  let { user: page } = await createAccounts(browser, url + readFileSync(join(dir, 'setup'), 'utf8').trim(), 'nat');
  writeFileSync(join(dir, 'account'), '');
  const h = await until('host online', status, 60_000);
  // Browsers hide their addresses from the other side; from the desktop app IPv6 has to work.
  const own = mode === 'v6' ? await desktop('viewer') : null;
  if (own) {
    await signInDesktop(own.home, 'nat');
    await until('viewer signed in', async () => (await own.home.evaluate(() => window.desk!.app!.state())).link === 'online');
    await own.home.evaluate((a) => { localStorage.setItem('suidesk.stats', 'true'); window.desk!.app!.openViewer(a.id, a.password); }, h);
    page = await until('viewer window', () => own.app.windows().find((w) => w !== own.home && w.url().includes('index.html')));
  }
  page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) console.log('[viewer]', m.text()); });
  const pass = (s: string) => console.log(`${process.env.GITHUB_ACTIONS ? '::notice::' : ''}PASS ${mode}: ${s}`);
  /** Moving the mouse here must move the real pointer over there: proves picture geometry, input channel and injection. */
  const pointer = async (fx: number, fy: number) => {
    const b = (await page.locator('video').boundingBox())!, want = { x: fx * h.screen.width, y: fy * h.screen.height };
    let n = 0;
    await until(`remote pointer at ${want.x},${want.y}`, async () => {
      await page.mouse.move(b.x + fx * b.width + (n++ % 2), b.y + fy * b.height);
      const c = status().cursor;
      return Math.abs(c.x - want.x) < 10 && Math.abs(c.y - want.y) < 10;
    }, 15_000);
  };
  try {
    if (!own) {
      await page.evaluate(() => localStorage.setItem('suidesk.stats', 'true'));
      await page.reload();
      await page.locator('button.item:not([disabled])').first().click();
      await page.getByLabel('密码', { exact: true }).fill(h.password); await page.getByRole('button', { name: '连接', exact: true }).click();
    }
    await until('picture', () => page.evaluate(() => (document.querySelector('video')?.videoWidth ?? 0) > 0));
    const want = ['cone', 'upnp', 'v6'].includes(mode) ? 'P2P 直连' : '服务器中转';
    const route = async () => { const t = (await page.innerText('.stats')).replace(/\s+/g, ' '); return t.includes(want) && (mode !== 'noudp' || t.includes('TCP')) ? t : null; };
    pass(`route: ${await until(`route ${want}`, route)}`);
    if (want !== 'P2P 直连') { await sleep(5000); if (!(await route())) throw new Error('route did not stay on the relay'); }
    await pointer(0.25, 0.75); await pointer(0.75, 0.4);
    pass('remote pointer follows');

    if (own) { await page.getByLabel('断开连接').click().catch((e) => { if (!/closed/.test(String(e))) throw e; }); await until('session gone on the host', () => status().sessions === 0); pass('disconnect'); return; }

    // There and back again, compared byte for byte.
    const name = `suidesk-${mode}.bin`, body = randomBytes(20_000_000), sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    const finished = (n: number) => async () => {
      const bad = await page.locator('.transfers li.fail').allInnerTexts();
      if (bad.length) console.log('[transfer]', bad.join(' | '));
      return (await page.locator('.transfers li.ok').count()) === n;
    };
    await page.getByLabel('文件传输').click();
    await until('remote folders', () => page.locator('.files .item').count());
    const t1 = Date.now();
    await page.locator('.files input[type=file]').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: body });
    await until('upload', finished(1), 60_000);
    const up = (Date.now() - t1) / 1000;
    await page.locator('.files .item', { hasText: '下载' }).click();
    const saved = page.waitForEvent('download', { timeout: 60_000 });
    await page.locator('.files .item', { hasText: name }).click();
    if (sha(readFileSync(await (await saved).path())) !== sha(body)) throw new Error('file came back different');
    await until('download', finished(2), 60_000);
    pass(`20 MB file sent (${up.toFixed(1)} s) and fetched back intact`);
    await page.locator('.files').getByLabel('关闭').click();

    const router = (...a: string[]) => execFileSync('sudo', ['ip', 'netns', 'exec', 'sd-rb', 'iptables', ...a]);
    router('-I', 'FORWARD', '-j', 'DROP');
    try { await until('outage noticed', () => page.locator('.cover.thin').count()); } finally { router('-D', 'FORWARD', '-j', 'DROP'); }
    const t0 = Date.now();
    await until('recovered', async () => (await page.locator('.cover').count()) === 0, 90_000);
    await pointer(0.3, 0.6);
    pass(`recovered ${((Date.now() - t0) / 1000).toFixed(1)} s after the network came back; route: ${await until(`route ${want} after recovery`, route)}`);

    await page.getByLabel('断开连接').click();
    await until('session gone on the host', () => status().sessions === 0);
    if (mode === 'upnp') await until('port closed again', () => !/\bdnat\b/.test(execFileSync('sudo', ['ip', 'netns', 'exec', 'sd-ra', 'nft', 'list', 'table', 'inet', 'filter']).toString()));
    pass('disconnect');
  } catch (e) {
    await page.screenshot({ path: join(shots, `${mode}.png`) }).catch(() => {});
    console.log('[viewer page]', (await page.innerText('body').catch(() => '')).slice(0, 500));
    console.log('[host status]', { ...status(), password: '***' });
    throw e;
  } finally { await browser.close(); await own?.app.close().catch(() => {}); }
}

(process.argv[2] === 'host' ? host() : viewer()).then(() => process.exit(0), (e) => { console.error('FAIL', process.argv[2], e); process.exit(1); });
