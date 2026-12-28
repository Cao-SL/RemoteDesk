/** Full path on one machine: server + desktop host + browser viewer, once direct and once forced through the relay. */
import './guard.ts';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron, chromium } from 'playwright-core';

const tmp = (n: string) => mkdtempSync(join(tmpdir(), `suidesk-${n}-`));
const until = async <T>(what: string, fn: () => Promise<T | false | null | undefined>, ms = 25_000): Promise<T> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) { const v = await fn().catch(() => null); if (v) return v; }
  throw new Error(`timeout: ${what}`);
};
const PORT = 18443, url = `http://localhost:${PORT}`;
const server = spawn(process.execPath, ['dist/server/server.mjs'], { env: { ...process.env, TLS: 'off', PORT: String(PORT), TURN_PORT: '13478', PUBLIC_HOST: 'localhost', DATA_DIR: tmp('srv') }, stdio: 'inherit' });
const host = await _electron.launch({ args: ['.'], env: { ...process.env, SUIDESK_SERVER: url, SUIDESK_PROFILE: tmp('host') } as Record<string, string> });
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : 'chrome') });
let code = 0;
try {
  const app = await until('home window', async () => host.windows().find((w) => w.url().includes('index.html')));
  const state = () => app.evaluate(() => window.desk!.app!.state());
  for (const relay of [false, true]) {
    await app.evaluate((v) => window.desk!.app!.update({ forceRelay: v, rotateAfterSession: false }), relay);
    const s = await until('host online', async () => { const x = await state(); return x.link === 'online' && x.id ? x : null; });
    const page = await (await browser.newContext()).newPage();
    page.on('console', (m) => { if (m.type() === 'error') console.log('[viewer]', m.text()); });
    await page.goto(url);
    await page.evaluate((v) => { localStorage.setItem('suidesk.relay', String(v)); localStorage.setItem('suidesk.stats', 'true'); }, relay);
    if (!relay) {
      await page.goto(`${url}/#c=${s.id}.wrongpass`); await page.reload();
      await until('wrong password refused', async () => (await page.innerText('body')).includes('密码不正确'));
    }
    await page.goto('about:blank'); await page.goto(`${url}/#c=${s.id}.${s.tempPassword}`);
    await until('picture', () => page.evaluate(() => (document.querySelector('video')?.videoWidth ?? 0) > 0));
    const want = relay ? '服务器中转' : '直连';
    const stats = await until('route', async () => { const t = await page.innerText('.stats'); return t.includes(want) ? t : null; });
    console.log(`${process.env.GITHUB_ACTIONS ? '::notice::' : ''}PASS ${relay ? 'relay' : 'direct'}:`, stats.replace(/\s+/g, ' '));
    if ((await state()).sessions.length !== 1) throw new Error('host does not list the session');
    await page.getByLabel('断开连接').click();
    await until('session gone', async () => (await state()).sessions.length === 0);
    await page.close();
  }
  console.log('ALL PASSED');
} catch (e) { console.error('FAIL', e); code = 1; }
await browser.close(); await host.close().catch(() => {}); server.kill();
process.exit(code);
