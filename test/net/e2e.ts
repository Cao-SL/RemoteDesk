/** Full path on one machine: server + desktop host + browser viewer, from the first setup link to disabling an account. */
import './guard.ts';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron, chromium } from 'playwright-core';
import type { Page } from 'playwright-core';
import { createAccounts, setupLink, signInDesktop } from './signin.ts';

const tmp = (n: string) => mkdtempSync(join(tmpdir(), `suidesk-${n}-`));
const until = async <T>(what: string, fn: () => Promise<T | false | null | undefined>, ms = 25_000): Promise<T> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) { const v = await fn().catch(() => null); if (v) return v; }
  throw new Error(`timeout: ${what}`);
};
const PORT = 18443, url = `http://localhost:${PORT}`, srvEnv = { TLS: 'off', PORT: String(PORT), TURN_PORT: '13478', PUBLIC_HOST: 'localhost', DATA_DIR: tmp('srv') };
let at = 'start';
const pass = (s: string) => { at = s; console.log(`${process.env.GITHUB_ACTIONS ? '::notice::' : ''}PASS ${s}`); };
setTimeout(() => { console.log(`::error::STUCK after: ${at}`); process.exit(2); }, 6 * 60_000).unref();
const server = spawn(process.execPath, ['dist/server/server.mjs'], { env: { ...process.env, ...srvEnv }, stdio: 'inherit' });
const host = await _electron.launch({ args: ['.'], env: { ...process.env, SUIDESK_SERVER: url, SUIDESK_PROFILE: tmp('host') } as Record<string, string> });
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : 'chrome') });
let code = 0;
try {
  await until('server', async () => (await fetch(`${url}/healthz`)).ok);
  const app = await until('home window', async () => host.windows().find((w) => w.url().includes('index.html')));
  const state = () => app.evaluate(() => window.desk!.app!.state());
  const { admin, user } = await createAccounts(browser, setupLink(srvEnv, url), 'alice');
  pass('setup link, new account, invitation');
  if ((await state()).link !== 'need-login') throw new Error('host must not be online before signing in');
  await signInDesktop(app, 'alice');
  await until('host online', async () => (await state()).link === 'online');
  const watch = (p: Page) => { p.on('console', (m) => { if (m.type() === 'error') console.log('[viewer]', m.text()); }); p.on('dialog', (d) => void d.accept()); };
  watch(user); watch(admin);
  const picture = (p: Page) => until('picture', () => p.evaluate(() => (document.querySelector('video')?.videoWidth ?? 0) > 0));
  const row = user.locator('button.item:not([disabled])').first();

  for (const relay of [false, true]) {
    await app.evaluate((v) => window.desk!.app!.update({ forceRelay: v, rotateAfterSession: false }), relay);
    const s = await until('host online', async () => { const x = await state(); return x.link === 'online' && x.id ? x : null; });
    await user.evaluate((v) => { localStorage.setItem('suidesk.relay', String(v)); localStorage.setItem('suidesk.stats', 'true'); }, relay);
    await user.reload();
    await row.click();
    if (!relay) {
      await user.getByLabel('密码', { exact: true }).fill('wrongpass'); await user.getByRole('button', { name: '连接', exact: true }).click();
      await until('wrong password refused', async () => (await user.innerText('body')).includes('密码不正确'));
    }
    await user.getByLabel('密码', { exact: true }).fill(s.tempPassword); await user.getByRole('button', { name: '连接', exact: true }).click();
    await picture(user);
    const want = relay ? '服务器中转' : '直连';
    const stats = await until('route', async () => { const t = await user.innerText('.stats'); return t.includes(want) ? t : null; });
    pass(`${relay ? 'relay' : 'direct'}: ${stats.replace(/\s+/g, ' ')}`);
    if ((await state()).sessions.length !== 1) throw new Error('host does not list the session');
    if (relay) await user.waitForTimeout(3000);
    await user.getByLabel('断开连接').click();
    await until('session gone', async () => (await state()).sessions.length === 0);
  }
  await app.evaluate(() => window.desk!.app!.update({ forceRelay: false }));

  // Both sides can explain afterwards how the connections went, without giving anything away.
  const s0 = await state(), folder = await host.evaluate(({ app: a }) => a.getPath('downloads')), file = await app.evaluate(() => window.desk!.app!.exportDiag());
  if (!file) throw new Error('no report');
  const theirs = readFileSync(join(folder, file), 'utf8');
  await user.getByLabel('账号和设置').click();
  const [down] = await Promise.all([user.waitForEvent('download'), user.getByRole('button', { name: '导出', exact: true }).click()]);
  const ours = readFileSync(await down.path(), 'utf8');
  await user.getByRole('button', { name: '完成' }).click();
  for (const [who, text, want] of [['controlled side', theirs, ['来访 线路 直连', '来访 线路 中转', '来访 验证没有通过：bad-password', '采集 ', '编码 ', '受限于 ']], ['browser', ours, ['连接 线路 中转', '解码 ', '丢包 ', '始终中转']]] as const) {
    for (const w of want) if (!text.includes(w)) throw new Error(`report of the ${who} lacks “${w}”:\n${text.slice(-1500)}`);
    for (const [n, v] of Object.entries({ 'temporary password': s0.tempPassword, login: s0.settings.token, 'browser login': await user.evaluate(() => JSON.parse(localStorage.getItem('suidesk.token') ?? 'null') as string), 'device code': s0.id, 'relay password': '"credential"' })) if (v && text.includes(v)) throw new Error(`report of the ${who} contains the ${n}`);
    pass(`report of the ${who}: ${text.split(/\r?\n/).filter((l) => l.includes(' 线路 ')).at(-1)}`);
  }

  const used = await until('relay traffic is counted', async () => { await admin.reload(); await admin.getByRole('button', { name: '账号管理', exact: true }).click(); const t = await admin.locator('tr', { hasText: 'alice' }).locator('[data-l=本月中转]').innerText(); return /^0 B/.test(t) ? null : t; }, 40_000);
  pass(`relay traffic counted: ${used.replace(/\s+/g, ' ')}`);

  // A helper without an account: the link works once, for one person.
  await app.evaluate(() => { navigator.clipboard.writeText = async (t) => { (window as any).copied = t; }; });
  await app.getByRole('button', { name: '扫码协助', exact: true }).click(); await app.getByRole('button', { name: '复制协助链接' }).click();
  const link = await until('assist link', async () => { const t = await app.evaluate(() => (window as any).copied as string | undefined); return t?.includes('/#a=') ? t : null; });
  await app.getByRole('button', { name: '关闭', exact: true }).click();
  const helper = await (await browser.newContext()).newPage(); watch(helper);
  await helper.goto(link); await picture(helper);
  if (helper.url().includes('#')) throw new Error('the secret stays in the address bar');
  const second = await (await browser.newContext()).newPage(); await second.goto(link);
  await until('second helper refused', async () => (await second.innerText('body')).includes('协助链接已失效'));
  await helper.getByLabel('断开连接').click(); await until('helper gone', async () => (await state()).sessions.length === 0);
  await helper.goto('about:blank'); await helper.goto(link);
  await until('link used up', async () => (await helper.innerText('body')).includes('协助链接已失效'));
  pass('assistance link: works without an account, once');

  // Removing a lost phone ends its direct connection too, which the server has no part in.
  const lost = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage(); watch(lost);
  await lost.goto(url); await signInDesktop(lost, 'alice');
  await lost.locator('button.item:not([disabled])').first().click(); await lost.getByLabel('密码', { exact: true }).fill((await state()).tempPassword); await lost.getByRole('button', { name: '连接', exact: true }).click(); await picture(lost);
  await user.getByLabel('账号和设置').click(); await user.locator('li', { hasText: '网页' }).getByRole('button').first().click();
  await until('removed device is cut off', async () => (await state()).sessions.length === 0);
  await until('removed device has to sign in', () => lost.evaluate(() => !JSON.parse(localStorage.getItem('suidesk.token') ?? '""')), 90_000);
  await user.getByRole('button', { name: '完成', exact: true }).click();
  pass('removing a device ends its session and its login');

  // Disabling the account cuts a running session.
  await row.click(); await user.getByLabel('密码', { exact: true }).fill((await state()).tempPassword); await user.getByRole('button', { name: '连接', exact: true }).click(); await picture(user);
  await admin.locator('tr', { hasText: 'alice' }).getByRole('button', { name: '编辑', exact: true }).click();
  await admin.locator('.row', { hasText: '停用账号' }).locator('input').check(); await admin.getByRole('button', { name: '保存', exact: true }).click();
  await until('session cut', async () => { const x = await state(); return x.link === 'disabled' && x.sessions.length === 0; });
  pass('disabling an account disconnects it');
  await admin.locator('tr', { hasText: 'alice' }).getByRole('button', { name: '编辑', exact: true }).click();
  await admin.getByRole('button', { name: '删除账号' }).click();
  await until('account gone', async () => !(await admin.locator('tr', { hasText: 'alice' }).count()));
  await admin.getByRole('button', { name: '操作记录' }).click();
  const done = await until('records', async () => { const t = (await admin.innerText('.records')).replace(/\s+/g, ' '); return t.includes('删除账号') ? t : null; });
  for (const w of ['删除账号 alice', '停用账号 alice', '新建账号 alice', '移除设备 alice', '生成管理员设置链接', '通过链接设置密码', '服务器上直接操作']) if (!done.includes(w)) throw new Error(`records lack “${w}”: ${done.slice(0, 1200)}`);
  pass('everything the administrator did is on record');
  console.log('ALL PASSED');
} catch (e) { console.error('FAIL', e); if (process.env.GITHUB_ACTIONS) console.log('::error::FAIL ' + String((e as Error).stack).replace(/%/g, '%25').replace(/\n/g, '%0A').slice(0, 1500)); code = 1; }
await browser.close(); await host.close().catch(() => {}); server.kill();
process.exit(code);
