import { useEffect, useRef, useState } from 'preact/hooks';
import type { AuditEntry, FailReason } from '../../shared/account.ts';
import { errText } from './account.tsx';
import type { Account } from './account.tsx';
import { bytes, day, Toggle } from './common.tsx';
import { Icon } from './icons.tsx';

const OP: Record<AuditEntry['op'], string> = {
  add: '新建账号', edit: '修改账号', invite: '生成设置密码的链接', signout: '退出所有设备', remove: '删除账号', backup: '下载数据备份', device: '移除设备', claim: '通过链接设置密码',
  login: '管理员登录', password: '修改密码', 'totp-on': '开启两步验证', 'totp-off': '关闭两步验证', setup: '生成管理员设置链接', restore: '从备份恢复数据', 'login-failed': '登录失败',
};
const WHY: Record<FailReason, string> = {
  password: '密码不正确', unknown: '没有这个账号', code: '密码正确，两步验证码不正确', disabled: '密码正确，但账号已停用或到期', limited: '尝试太频繁，已拦下', many: '同时来自很多地址，不再逐条列出',
};
const full = (t: number) => new Date(t).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Switching an account off or on is what people look for, so it is the headline, not one detail among others. */
function title(e: AuditEntry): string {
  const d = e.changes?.disabled;
  return e.op === 'edit' && d ? (d[1] ? '停用账号' : '恢复账号') : OP[e.op] ?? e.op;
}
function details(e: AuditEntry): string[] {
  const c = e.changes ?? {}, out: string[] = [];
  const say = <T,>(name: string, v: [T | null, T] | undefined, show: (x: T) => string) => { if (v) out.push(v[0] === null ? `${name} ${show(v[1])}` : `${name} ${show(v[0])} → ${show(v[1])}`); };
  say('备注', c.label?.[0] === null && !c.label[1] ? undefined : c.label, (x) => x || '空');
  say('电脑数', c.maxDevices, (x) => (x ? String(x) : '不限'));
  say('每月中转', c.quota, (x) => (x ? bytes(x) : '不限'));
  say('有效期', c.expires, (x) => (x ? day(x) : '长期'));
  if (e.reason) out.push(WHY[e.reason] ?? e.reason);
  if (e.more) out.push(`10 分钟内又试了 ${e.more} 次`);
  if (e.op === 'signout') out.push(`${e.item} 台设备`); else if (e.item) out.push(e.item);
  return out;
}

export function Records({ acc, back, failed }: { acc: Account; back: () => void; failed: boolean }) {
  const [only, setOnly] = useState(failed);
  const [list, setList] = useState<AuditEntry[] | null>(null), [more, setMore] = useState(false), [find, setFind] = useState(''), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const turn = useRef(0);
  /** Answers to an older question are dropped, so fast typing never shows the wrong list. */
  const load = async (before?: number) => {
    const mine = ++turn.current;
    setBusy(true);
    try { const r = await acc.call('audit', { before, find, failed: only }); if (mine !== turn.current) return; setList((l) => (before && l ? [...l, ...r.list] : r.list)); setMore(r.more); setErr(''); }
    catch (e) { if (mine === turn.current) setErr(errText(e)); }
    finally { if (mine === turn.current) setBusy(false); }
  };
  useEffect(() => { if (acc.state !== 'ready') return; const t = setTimeout(() => void load(), find ? 300 : 0); return () => clearTimeout(t); }, [acc.state, find, only]);
  return (
    <div class="admin">
      <header class="brand"><button class="quiet" onClick={back} aria-label="返回账号管理"><Icon n="back" /></button><b>操作记录</b></header>
      {err && <p class="error card">{err}</p>}
      <input class="field" type="search" placeholder="搜索账号、设备或 IP" aria-label="搜索操作记录" value={find} onInput={(e) => setFind(e.currentTarget.value)} />
      <Toggle label="只看登录失败" on={only} set={setOnly} />
      {list && list.length > 0 && <section class="card table"><table class="users records">
        <thead><tr><th>时间</th><th>操作</th><th>对象</th><th>说明</th><th>操作者</th></tr></thead>
        <tbody>{list.map((e) => (
          <tr key={e.at}>
            <td data-l="时间">{full(e.at)}</td>
            <td data-l="操作"><b>{title(e)}</b></td>
            <td data-l="对象">{e.target ?? (e.who || '-')}</td>
            <td data-l="说明">{details(e).map((d) => <div key={d}>{d}</div>)}{!details(e).length && '-'}</td>
            <td data-l="操作者">{e.who || (e.op === 'login-failed' ? '未登录' : '服务器上直接操作')}{(e.device || e.ip) && <small>{[e.device, e.ip].filter(Boolean).join(' · ')}</small>}</td>
          </tr>))}</tbody>
      </table></section>}
      {list && !list.length && <p class="empty center">{find.trim() ? '没有匹配的记录' : only ? '没有登录失败的记录' : '还没有记录。从这个版本开始，新的操作会记在这里'}</p>}
      {!list && !err && <p class="empty center">正在加载</p>}
      {more && <button class="wide" disabled={busy} onClick={() => void load(list!.at(-1)!.at)}>{busy ? '正在加载' : '更早的记录'}</button>}
    </div>
  );
}
