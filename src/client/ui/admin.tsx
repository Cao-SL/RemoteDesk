import { useEffect, useState } from 'preact/hooks';
import { NAME_RE, normalizeName } from '../../shared/account.ts';
import type { Limits, UserInfo } from '../../shared/account.ts';
import { APP_NAME } from '../../shared/protocol.ts';
import { errText } from './account.tsx';
import { SignalError } from '../core/signaling.ts';
import type { Account } from './account.tsx';
import { bytes, Code, copy, day, Modal, toast, Toggle, when } from './common.tsx';
import { Icon } from './icons.tsx';
import { Records } from './records.tsx';

const GB = 2 ** 30;
const isoDay = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
/** The account works through the end of the chosen day. */
const endOf = (iso: string) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d, 23, 59, 59).getTime(); };

function status(u: UserInfo): [string, string] {
  if (u.disabled) return ['bad', '已停用'];
  if (u.expires && u.expires <= Date.now()) return ['bad', '已到期'];
  return u.active ? ['ok', '正常'] : ['warn', '未设密码'];
}

function Edit({ acc, u, close, invited }: { acc: Account; u: UserInfo | null; close: () => void; invited: (name: string, token: string) => void }) {
  const [name, setName] = useState(u?.name ?? ''), [label, setLabel] = useState(u?.label ?? ''), [max, setMax] = useState(String(u ? u.maxDevices : 5));
  const [quota, setQuota] = useState(String(u ? +(u.quota / GB).toFixed(2) : 100)), [until, setUntil] = useState(u?.expires ? isoDay(u.expires) : ''), [off, setOff] = useState(u?.disabled ?? false);
  const [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const run = async (fn: () => Promise<void>) => { setBusy(true); setErr(''); try { await fn(); } catch (e) { setErr(errText(e)); } finally { setBusy(false); } };
  const save = (e: Event) => {
    e.preventDefault();
    if (!u && !NAME_RE.test(normalizeName(name))) { setErr('用户名为 2 到 40 个字，可用中文、字母、数字和 @ . _ -'); return; }
    const n = Number(max), q = Number(quota);
    if (!Number.isInteger(n) || n < 0 || !(q >= 0)) { setErr('数量和流量请填 0 或正数'); return; }
    const l: Limits = { label, maxDevices: n, quota: Math.round(q * GB), expires: until ? endOf(until) : 0, disabled: off };
    void run(async () => {
      if (u) { await acc.call('editUser', { id: u.id, ...l }); toast('已保存'); close(); }
      else { const r = await acc.call('addUser', { name, ...l }); invited(normalizeName(name), r.invite); }
    });
  };
  return (
    <Modal title={u ? `编辑 ${u.name}` : '新建账号'} close={close}>
      <form class="stack" onSubmit={save}>
        {!u && <label>用户名<input class="field" name="name" autocomplete="off" autocapitalize="off" spellcheck={false} value={name} onInput={(e) => setName(e.currentTarget.value)} /></label>}
        <label>备注<input class="field" name="label" autocomplete="off" maxLength={40} placeholder="例如客户名称" value={label} onInput={(e) => setLabel(e.currentTarget.value)} /></label>
        <div class="pair">
          <label>最多几台电脑<input class="field" name="max" type="number" min="0" step="1" value={max} onInput={(e) => setMax(e.currentTarget.value)} /></label>
          <label>每月中转流量（GB）<input class="field" name="quota" type="number" min="0" step="any" value={quota} onInput={(e) => setQuota(e.currentTarget.value)} /></label>
        </div>
        <p class="hint">填 0 表示不限。流量用完后仍可直连，下月自动恢复。</p>
        {!u?.admin && <label>有效期至<input class="field" name="until" type="date" value={until} onInput={(e) => setUntil(e.currentTarget.value)} /></label>}
        {u && !u.admin && <Toggle label="停用账号" hint="立即断开这个账号的所有设备" on={off} set={setOff} />}
        {err && <p class="error" role="alert">{err}</p>}
        <div class="actions"><button type="button" onClick={close}>取消</button><button class="primary" disabled={busy}>{u ? '保存' : '创建'}</button></div>
      </form>
      {u && <div class="more">
        <button onClick={() => { if (confirm(`让 ${u.name} 的所有设备退出登录？`)) void run(async () => { await acc.call('signOutUser', { id: u.id }); toast('已全部退出'); close(); }); }}>退出所有设备</button>
        {!u.admin && <button class="danger" onClick={() => { if (confirm(`永久删除账号 ${u.name}？此操作无法撤销。`)) void run(async () => { await acc.call('removeUser', { id: u.id }); toast('账号已删除'); close(); }); }}>删除账号</button>}
      </div>}
    </Modal>
  );
}

function Invite({ name, token, close }: { name: string; token: string; close: () => void }) {
  const url = `${location.origin}/#join=${token}.${encodeURIComponent(name)}`;
  return (
    <Modal title={`${name} 的设置链接`} close={close}>
      <p>把链接私下发给对方，打开后就能设置自己的密码。你不会知道这个密码。</p>
      <input class="field" readOnly aria-label="设置链接" value={url} onFocus={(e) => e.currentTarget.select()} />
      <p class="hint">7 天内有效，只能用一次。重新生成后，旧链接作废。</p>
      <div class="actions"><button onClick={close}>关闭</button><button class="primary" onClick={() => void copy(`你的${APP_NAME}账号：${name}\n打开链接设置密码：${url}\n设置好以后，在电脑上安装${APP_NAME}并登录。`, '邀请信息')}>复制邀请信息</button></div>
    </Modal>
  );
}

function Backup({ acc, close }: { acc: Account; close: () => void }) {
  const [pass, setPass] = useState(''), [code, setCode] = useState(''), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const get = async (e: Event) => {
    e.preventDefault(); setBusy(true); setErr('');
    try {
      const r = await acc.call('backup', { pass, code: code || undefined }), url = URL.createObjectURL(new Blob([r.text], { type: 'application/json' }));
      const a = document.createElement('a'); a.href = url; a.download = r.name; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      toast('备份已下载'); close();
    } catch (x) { setCode(''); setErr(x instanceof SignalError && x.code === 'bad-login' ? '密码不正确' : errText(x)); } finally { setBusy(false); }
  };
  return (
    <Modal title="下载备份" close={close}>
      <form class="stack" onSubmit={get}>
        <p>服务器每天自动备份一次，但备份和数据在同一台机器上。偶尔下载一份放到别处，服务器坏了也能恢复。</p>
        <p class="hint">文件里有所有账号的资料和加密后的密码，请像密码一样保管。</p>
        <input hidden autocomplete="username" value={acc.me?.name} readOnly />
        <label>账号密码<input class="field" type="password" autocomplete="current-password" value={pass} onInput={(e) => setPass(e.currentTarget.value)} /></label>
        {acc.me?.totp && <Code value={code} set={setCode} />}
        {err && <p class="error" role="alert">{err}</p>}
        <div class="actions"><button type="button" onClick={close}>取消</button><button class="primary" disabled={busy || !pass || (!!acc.me?.totp && !code)}>下载</button></div>
      </form>
    </Modal>
  );
}

export function Admin({ acc, back }: { acc: Account; back: () => void }) {
  const [data, setData] = useState<{ users: UserInfo[]; online: number; sessions: number; backup: number; failed: number } | null>(null), [save, setSave] = useState(false), [log, setLog] = useState<'all' | 'failed' | null>(null), [err, setErr] = useState(''), [find, setFind] = useState('');
  const [edit, setEdit] = useState<UserInfo | 'new' | null>(null), [invite, setInvite] = useState<{ name: string; token: string } | null>(null);
  const load = () => acc.call('users', {}).then((d) => { setData(d); setErr(''); }, (e) => setErr(errText(e)));
  useEffect(() => { if (acc.state !== 'ready') return; void load(); const t = setInterval(() => { if (!document.hidden) void load(); }, 15_000); return () => clearInterval(t); }, [acc.state]);
  const done = () => { setEdit(null); void load(); };
  const users = data?.users.filter((u) => `${u.name} ${u.label}`.toLowerCase().includes(find.trim().toLowerCase())).sort((a, b) => Number(b.admin) - Number(a.admin) || b.created - a.created);
  const again = async (u: UserInfo) => {
    if (u.active && !confirm(`为 ${u.name} 生成重设密码的链接？原密码在对方设置新密码前仍然有效。`)) return;
    try { setInvite({ name: u.name, token: (await acc.call('invite', { id: u.id })).invite }); } catch (e) { toast(errText(e)); }
  };
  if (log) return <Records acc={acc} failed={log === 'failed'} back={() => setLog(null)} />;
  return (
    <div class="admin">
      <header class="brand"><button class="quiet" onClick={back} aria-label="返回"><Icon n="back" /></button><b>账号管理</b><span class="grow" /><button class="primary" onClick={() => setEdit('new')}>新建账号</button></header>
      {err && <p class="error card">{err}</p>}
      {data && <p class="totals"><span>账号 <b>{data.users.length}</b></span><span>在线电脑 <b>{data.online}</b></span><span>正在连接 <b>{data.sessions}</b></span><span>本月中转 <b>{bytes(data.users.reduce((n, u) => n + u.used, 0))}</b></span></p>}
      {data && <p class="totals"><span>最近备份 <b>{data.backup ? when(data.backup) : '还没有'}</b></span><button class="quiet" onClick={() => setSave(true)}>下载备份</button><button class="quiet" onClick={() => setLog('all')}>操作记录</button>{data.failed > 0 && <button class="quiet" onClick={() => setLog('failed')}>24 小时内登录失败 <b>{data.failed}</b> 次</button>}</p>}
      {save && <Backup acc={acc} close={() => setSave(false)} />}
      {data && data.users.length > 8 && <input class="field" type="search" placeholder="搜索用户名或备注" aria-label="搜索账号" value={find} onInput={(e) => setFind(e.currentTarget.value)} />}
      {users && <section class="card table"><table class="users">
        <thead><tr><th>账号</th><th>状态</th><th>电脑（在线 / 已登录 / 上限）</th><th>本月中转</th><th>有效期至</th><th>最近使用</th><th /></tr></thead>
        <tbody>{users.map((u) => { const [cls, text] = status(u); return (
          <tr key={u.id}>
            <td data-l="账号"><b>{u.name}</b>{(u.label || u.totp) && <small>{[u.label, u.totp && '两步验证'].filter(Boolean).join(' · ')}</small>}</td>
            <td data-l="状态"><span class={`status ${cls}`}><i class={`led ${cls}`} />{text}</span></td>
            <td data-l="电脑">{u.online} / {u.computers} / {u.maxDevices || '不限'}</td>
            <td data-l="本月中转">{bytes(u.used)} / {u.quota ? bytes(u.quota) : '不限'}{u.quota > 0 && <progress max={u.quota} value={Math.min(u.used, u.quota)} />}</td>
            <td data-l="有效期至">{u.expires ? day(u.expires) : '长期'}</td>
            <td data-l="最近使用">{u.seen ? when(u.seen) : '-'}</td>
            <td class="do"><button onClick={() => setEdit(u)}>编辑</button><button onClick={() => void again(u)}>{u.active ? '重设密码' : '邀请链接'}</button></td>
          </tr>); })}</tbody>
      </table>{!users.length && <p class="empty">没有匹配的账号</p>}</section>}
      {data && data.users.length === 1 && <p class="hint center">还没有客户账号。点“新建账号”，然后把生成的链接发给对方。</p>}
      {!data && !err && <p class="empty center">正在加载</p>}
      {edit && <Edit acc={acc} u={edit === 'new' ? null : edit} close={done} invited={(name, token) => { done(); setInvite({ name, token }); }} />}
      {invite && <Invite {...invite} close={() => setInvite(null)} />}
    </div>
  );
}
