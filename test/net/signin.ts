/** Signing in the way people do: through the pages, starting from the links they are given. */
import './guard.ts';
import { execFileSync } from 'node:child_process';
import type { Browser, Page } from 'playwright-core';

export const PASS = 'correct-horse-9';
const settle = (p: Page, text: string) => p.getByText(text).first().waitFor({ timeout: 20_000 });

export function setupLink(env: Record<string, string | undefined>, url: string): string {
  const out = execFileSync(process.execPath, ['dist/server/server.mjs', '--setup-link'], { env: { ...process.env, ...env }, encoding: 'utf8' });
  return url + /\/#join=\S+/.exec(out)![0].slice(0);
}
export async function choosePassword(p: Page, link: string): Promise<void> {
  await p.goto('about:blank');
  // The browser gives up a page load when an interface has just come up.
  await p.goto(link).catch(async (e) => { if (!/NETWORK_CHANGED/.test(String(e))) throw e; await p.waitForTimeout(1000); await p.goto('about:blank'); await p.goto(link); });
  await p.locator('[name=new-password]').fill(PASS); await p.locator('[name=repeat-password]').fill(PASS);
  await p.getByRole('button', { name: '保存并登录', exact: true }).click();
}
/** Creates the administrator and one customer; returns the administrator's page and the customer's signed-in page. */
export async function createAccounts(browser: Browser, setup: string, name: string): Promise<{ admin: Page; user: Page }> {
  const ctx = () => browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
  const admin = await (await ctx()).newPage();
  await choosePassword(admin, setup); await settle(admin, '账号管理');
  await admin.getByRole('button', { name: '新建账号' }).click();
  await admin.locator('[name=name]').fill(name);
  await admin.getByRole('button', { name: '创建', exact: true }).click();
  const invite = await admin.getByRole('textbox', { name: '设置链接' }).inputValue();
  await admin.getByRole('button', { name: '关闭', exact: true }).click();
  const user = await (await ctx()).newPage();
  await choosePassword(user, invite); await settle(user, '我的电脑');
  return { admin, user };
}
export async function signInDesktop(home: Page, name: string): Promise<void> {
  await home.locator('[name=username]').fill(name); await home.locator('[name=password]').fill(PASS);
  await home.getByRole('button', { name: '登录', exact: true }).click();
}
