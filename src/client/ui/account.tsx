import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { passwordProblem } from '../../shared/account.ts';
import type { DeviceInfo, DeviceKind, Me, NewDevice, Op, Ops } from '../../shared/account.ts';
import { APP_NAME } from '../../shared/protocol.ts';
import { recents } from '../core/recents.ts';
import { callOnce, SignalError, Signaling } from '../core/signaling.ts';
import type { SigState } from '../core/signaling.ts';
import { bytes, Code, copy, day, DiagButton, Modal, Qr, toast, when } from './common.tsx';
import { Icon } from './icons.tsx';
import { osLabel } from './platform.ts';

const ERR: Record<string, string> = {
  offline: '无法连接服务器，请检查网络', 'bad-login': '用户名或密码不正确', disabled: '账号已停用或到期，请联系管理员', 'rate-limited': '尝试太频繁，请稍后再试',
  code: '请输入验证码', 'bad-code': '验证码不正确或已用过，请等下一个再试',
  invite: '链接已失效或已被使用，请向管理员要一个新的', 'device-limit': '电脑数已达上限，请先在“账号”里移除不用的电脑', version: '版本不一致，请刷新网页或更新随控',
  invalid: '填写的内容不符合要求', exists: '用户名已存在', forbidden: '没有权限执行此操作', unavailable: '本机还没有上线，请稍后再试', login: '登录已失效，请重新登录',
};
export const errText = (e: unknown): string => (e instanceof SignalError && ERR[e.code]) || '操作失败，请重试';

// ---------- live connection to the account ----------

export interface Account { state: SigState; me: Me | null; devices: DeviceInfo[] | null; call<K extends Op>(op: K, a: Ops[K]['in']): Promise<Ops[K]['out']> }

/** Stays connected while the window is open, so devices show up and disappear by themselves. `lost`: this login is no longer valid. */
export function useAccount(server: string, token: string, lost: () => void): Account {
  const [state, setState] = useState<SigState>('connecting'), [me, setMe] = useState<Me | null>(null), [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const sig = useRef<Signaling | null>(null), gone = useRef(lost);
  gone.current = lost;
  useEffect(() => {
    setMe(null); setDevices(null); setState('connecting');
    if (!server || !token) return;
    const s = sig.current = new Signaling({
      server, auth: { token }, onMe: setMe, onDevices: setDevices,
      onState: (st) => { setState(st); if (st === 'ready') s.call('devices', {}).then(setDevices, () => {}); if (st === 'need-login') gone.current(); },
    });
    s.start();
    const wake = () => { if (!document.hidden) s.kick(); };
    addEventListener('online', wake); document.addEventListener('visibilitychange', wake);
    return () => { removeEventListener('online', wake); document.removeEventListener('visibilitychange', wake); if (sig.current === s) sig.current = null; s.stop(); };
  }, [server, token]);
  return { state, me, devices, call: (op, a) => sig.current?.call(op, a) ?? Promise.reject(new SignalError('offline')) };
}

// ---------- signing in ----------

function Gate({ title, children }: { title: string; children: ComponentChildren }) {
  return <div class="web gate"><header class="brand"><img src="icon.svg" alt="" /><b>{APP_NAME}</b></header>{children && <div class="card"><h2>{title}</h2>{children}</div>}</div>;
}

export interface LoginResult { token: string; name: string; admin?: boolean }

export function Login({ server, setServer, device, done, note }: {
  server: string; setServer?: (url: string) => Promise<string | null>; device: () => NewDevice; done: (r: LoginResult) => void; note?: string;
}) {
  const [user, setUser] = useState(''), [pass, setPass] = useState(''), [url, setUrl] = useState(server), [change, setEdit] = useState(false), [busy, setBusy] = useState(false), [err, setErr] = useState(''), [code, setCode] = useState(''), [ask, setAsk] = useState(false);
  const [reset, setReset] = useState(false), edit = change || !server;
  const submit = async (e: Event) => {
    e.preventDefault(); setBusy(true); setErr('');
    try {
      let at = server;
      if (setServer && edit) {
        if (!url.trim()) { setErr('请填写服务器地址'); return; }
        const bad = await setServer(url);
        if (bad) { setErr(bad); return; }
        at = (await window.desk!.app!.state()).settings.server;
        setUrl(at); setEdit(false);
      }
      done(await callOnce(at, 'login', { user, pass, code: code || undefined, device: device() }));
    } catch (x) {
      if (x instanceof SignalError && x.code === 'code') { setAsk(true); setErr(''); } else { setErr(errText(x)); setCode(''); }
    } finally { setBusy(false); }
  };
  return (
    <Gate title="登录">
      {note && <p class="hint">{note}</p>}
      <form class="stack" onSubmit={submit}>
        {setServer && edit && <label>服务器地址<input class="field" name="server" placeholder="https://remote.example.com" value={url} onInput={(e) => setUrl(e.currentTarget.value)} spellcheck={false} /></label>}
        <label>用户名<input class="field" name="username" autocomplete="username" autocapitalize="off" spellcheck={false} value={user} onInput={(e) => setUser(e.currentTarget.value)} /></label>
        <label>密码<input class="field" name="password" type="password" autocomplete="current-password" value={pass} onInput={(e) => setPass(e.currentTarget.value)} /></label>
        {ask && <Code value={code} set={setCode} />}
        {err && <p class="error" role="alert">{err}</p>}
        <button class="primary wide" disabled={busy || !user.trim() || !pass || (ask && !code)}>{busy ? '正在登录…' : '登录'}</button>
      </form>
      <div class="actions between">
        <button class="quiet" onClick={() => setReset(!reset)}>没有账号或忘记密码</button>
        {setServer && !edit && <button class="quiet" onClick={() => { setUrl(server); setEdit(true); }}>更换服务器</button>}
        <DiagButton quiet />
      </div>
      {reset && <p class="hint">账号由管理员创建。请联系管理员发给你一个链接，打开后就能设置密码。</p>}
    </Gate>
  );
}

/** Opened from an invitation. The administrator never learns the password chosen here. */
export function Join({ invite, name, device, done, cancel }: { invite: string; name: string; device: NewDevice; done: (r: LoginResult) => void; cancel: () => void }) {
  const [pass, setPass] = useState(''), [again, setAgain] = useState(''), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const submit = async (e: Event) => {
    e.preventDefault();
    const bad = passwordProblem(pass) ?? (pass !== again ? '两次输入的密码不一致' : null);
    if (bad) { setErr(bad); return; }
    setBusy(true); setErr('');
    try { done(await callOnce(location.origin, 'claim', { invite, pass, device })); } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  return (
    <Gate title="设置账号密码">
      <form class="stack" onSubmit={submit}>
        <label>用户名<input class="field" name="username" autocomplete="username" readOnly value={name} /></label>
        <label>新密码<input class="field" name="new-password" type="password" autocomplete="new-password" placeholder="至少 8 位" value={pass} onInput={(e) => setPass(e.currentTarget.value)} /></label>
        <label>再输入一次<input class="field" name="repeat-password" type="password" autocomplete="new-password" value={again} onInput={(e) => setAgain(e.currentTarget.value)} /></label>
        {err && <p class="error" role="alert">{err}</p>}
        <button class="primary wide" disabled={busy || !pass || !again}>{busy ? '正在保存…' : '保存并登录'}</button>
      </form>
      <div class="actions"><button class="quiet" onClick={cancel}>已有密码，去登录</button></div>
    </Gate>
  );
}

// ---------- my devices ----------

const byUse = (a: DeviceInfo, b: DeviceInfo) => Number(b.online) - Number(a.online) || b.seen - a.seen;

export function MyComputers({ acc, open }: { acc: Account; open: (code: string) => void }) {
  const list = acc.devices?.filter((d) => d.kind === 'desktop' && !d.self).sort(byUse);
  const pinned = new Set(recents().filter((r) => r.hostPub).map((r) => r.id));
  return (
    <section class="card">
      <h2>我的电脑</h2>
      {acc.state === 'disabled' ? <p class="error">账号已停用或到期，请联系管理员</p> : !list ? <p class="empty">{acc.state === 'offline' ? '无法连接服务器，正在重试' : '正在连接服务器'}</p> : list.length ? (
        <ul class="list">{list.map((d) => (
          <li key={d.id} class="recent">
            <button class="item" disabled={!d.online || !d.code} onClick={() => open(d.code)}>
              <Icon n="pc" /><span class="grow">{d.name}<small>{osLabel(d.os)} · {d.online ? '在线' : `离线，上次在线 ${when(d.seen)}`}</small></span>
              {pinned.has(d.code) && <span class="tag">免密</span>}<i class={`led ${d.online ? 'ok' : ''}`} />
            </button>
            {d.wake && <button onClick={async () => { try { await acc.call('wake', { id: d.id }); toast('已发送开机指令，约一分钟后上线'); } catch (e) { toast(errText(e)); } }}>开机</button>}
          </li>
        ))}</ul>
      ) : <p class="empty">在其他电脑上安装{APP_NAME}并登录这个账号，就会出现在这里。</p>}
    </section>
  );
}

// ---------- account ----------

function Password({ acc, close }: { acc: Account; close: () => void }) {
  const [old, setOld] = useState(''), [pass, setPass] = useState(''), [others, setOthers] = useState(false), [err, setErr] = useState('');
  return (
    <Modal title="修改账号密码" close={close}>
      <form class="stack" onSubmit={async (e) => {
        e.preventDefault();
        const bad = passwordProblem(pass, '新密码');
        if (bad) { setErr(bad); return; }
        try { await acc.call('password', { old, pass, others }); toast('账号密码已修改'); close(); } catch (x) { setErr(x instanceof SignalError && x.code === 'bad-login' ? '当前密码不正确' : errText(x)); }
      }}>
        <input hidden autocomplete="username" value={acc.me?.name} readOnly />
        <label>当前密码<input class="field" type="password" autocomplete="current-password" value={old} onInput={(e) => setOld(e.currentTarget.value)} /></label>
        <label>新密码<input class="field" type="password" autocomplete="new-password" placeholder="至少 8 位" value={pass} onInput={(e) => setPass(e.currentTarget.value)} /></label>
        <label class="row"><span class="grow"><span>同时退出其他设备</span><small>包括无人值守的电脑，它们要重新登录才能被连接</small></span><input type="checkbox" class="switch" checked={others} onChange={(e) => setOthers(e.currentTarget.checked)} /></label>
        {err && <p class="error" role="alert">{err}</p>}
        <div class="actions"><button type="button" onClick={close}>取消</button><button class="primary" disabled={!old || !pass}>修改</button></div>
      </form>
    </Modal>
  );
}

function TwoStep({ acc, close }: { acc: Account; close: () => void }) {
  const on = acc.me?.totp, [pass, setPass] = useState(''), [code, setCode] = useState(''), [set, setSet] = useState<{ secret: string; uri: string } | null>(null), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const submit = async (e: Event) => {
    e.preventDefault(); setBusy(true); setErr('');
    try {
      if (on) { await acc.call('totpOff', { pass, code }); toast('两步验证已关闭'); close(); }
      else if (!set) setSet(await acc.call('totp', { pass }));
      else { await acc.call('totpOn', { code }); toast('两步验证已开启'); close(); }
    } catch (x) { setCode(''); setErr(x instanceof SignalError && x.code === 'bad-login' ? '密码不正确' : errText(x)); } finally { setBusy(false); }
  };
  return (
    <Modal title={on ? '关闭两步验证' : '开启两步验证'} close={close}>
      <form class="stack" onSubmit={submit}>
        {!set && <>
          <p class="hint">{on ? '关闭后，只凭密码就能登录这个账号。' : '开启后，新设备登录时除了密码，还要输入手机验证器里的 6 位数字。已登录的设备不受影响。'}</p>
          <input hidden autocomplete="username" value={acc.me?.name} readOnly />
          <label>账号密码<input class="field" type="password" autocomplete="current-password" value={pass} onInput={(e) => setPass(e.currentTarget.value)} /></label>
        </>}
        {set && <>
          <p>用验证器应用（如 Microsoft Authenticator）扫描二维码，再填入显示的数字。</p>
          <Qr text={set.uri} label="两步验证二维码" />
          <div class="actions between"><code class="secret">{set.secret.match(/.{1,4}/g)!.join(' ')}</code><button type="button" class="quiet" onClick={() => void copy(set.secret, '密钥')}>复制密钥</button></div>
          <p class="hint">手机丢失后，需要重设密码才能登录，请妥善保管手机。</p>
        </>}
        {(on || set) && <Code value={code} set={setCode} />}
        {err && <p class="error" role="alert">{err}</p>}
        <div class="actions"><button type="button" onClick={close}>取消</button><button class="primary" disabled={busy || (!set && !pass) || ((!!set || !!on) && !code)}>{on ? '关闭' : set ? '开启' : '下一步'}</button></div>
      </form>
    </Modal>
  );
}

export function AccountCard({ acc, user, server, signOut }: { acc: Account; user: string; server: string; signOut: () => void }) {
  const [pw, setPw] = useState(false), [two, setTwo] = useState(false), me = acc.me;
  const drop = (d: DeviceInfo) => { if (confirm(`移除“${d.name}”？它会立即退出登录。`)) acc.call('removeDevice', { id: d.id }).catch((e) => toast(errText(e))); };
  const leave = async () => {
    if (!confirm(window.desk ? '退出登录后，其他设备将无法连接这台电脑。确定退出？' : '确定退出登录？')) return;
    await acc.call('logout', {}).catch(() => {});
    signOut();
  };
  const pcs = acc.devices?.filter((d) => d.kind === 'desktop').length ?? 0;
  return (
    <section class="card">
      <h2>账号</h2>
      <dl class="facts">
        <dt>用户名</dt><dd>{user}{me?.label ? `（${me.label}）` : ''}</dd>
        <dt>服务器</dt><dd>{server.replace(/^https:\/\//, '')}</dd>
        {me && <><dt>两步验证</dt><dd>{me.totp ? '已开启' : '未开启'} <button class="quiet" onClick={() => setTwo(true)}>{me.totp ? '关闭' : '开启'}</button></dd>
          <dt>本月中转</dt><dd>{bytes(me.used)}{me.quota ? ` / ${bytes(me.quota)}` : ''}</dd>
          <dt>电脑</dt><dd>{pcs}{me.maxDevices ? ` / ${me.maxDevices} 台` : ' 台'}</dd>
          {me.expires > 0 && <><dt>有效期至</dt><dd>{day(me.expires)}</dd></>}</>}
      </dl>
      {me && me.quota > 0 && me.used >= me.quota && <p class="hint">本月中转流量已用完，下月自动恢复。能直连的设备不受影响。</p>}
      {acc.devices && acc.devices.length > 0 && <div><h3>已登录的设备</h3><ul class="list">{[...acc.devices].sort(byUse).map((d) => (
        <li key={d.id} class="recent"><span class="item"><Icon n={d.kind === 'desktop' ? 'pc' : 'touch'} /><span class="grow">{d.name}<small>{osLabel(d.os)}{d.kind === 'web' ? ' 网页' : ''} · {d.self ? '当前设备' : d.online ? '在线' : when(d.seen)}</small></span></span>
          {!d.self && <button class="quiet" aria-label={`移除 ${d.name}`} title="移除" onClick={() => drop(d)}><Icon n="trash" size={16} /></button>}</li>
      ))}</ul></div>}
      {window.desk && me?.admin && <p class="hint">管理账号：用浏览器打开 {server.replace(/^https:\/\//, '')} 并登录。</p>}
      <div class="actions"><button onClick={() => setPw(true)} disabled={!me}>修改密码</button><button class="danger" onClick={() => void leave()}>退出登录</button></div>
      {me?.admin && !me.totp && <p class="hint">管理员账号能管理所有客户，建议开启两步验证。</p>}
      {two && <TwoStep acc={acc} close={() => setTwo(false)} />}
      {pw && <Password acc={acc} close={() => setPw(false)} />}
    </section>
  );
}

export const thisDevice = (name: string, os: string, kind: DeviceKind): NewDevice => ({ name, os, kind });
