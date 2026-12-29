import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { Auth } from '../../shared/account.ts';
import { b64, random } from '../../shared/bytes.ts';
import { pref, recents } from '../core/recents.ts';
import type { AppState, LogEntry, Settings, ViewerLaunch } from '../../shared/desk.ts';
import { APP_NAME, formatId, ID_RE, normalizeId } from '../../shared/protocol.ts';
import { AccountCard, errText, Join, Login, MyComputers, thisDevice, useAccount } from './account.tsx';
import type { Account } from './account.tsx';
import { Admin } from './admin.tsx';
import { copy, DiagRow, Modal, Qr, toast, Toasts, Toggle, when } from './common.tsx';
import { Icon } from './icons.tsx';
import { platformName } from './platform.ts';
import { Viewer } from './viewer.tsx';

const desk = window.desk;

// ---------- remote control form, shared by desktop and web ----------

/** What an assistance QR code or link carries, all of it after the #, which browsers never send to the server. */
interface AssistLink { id: string; ticket: string; password?: string }
const parseAssist = (hash: string): AssistLink | null => {
  const m = /^#a=(\d{9})\.([\w-]{16,64})(?:\.([a-z0-9]{4,32}))?$/.exec(hash);
  return m && { id: m[1], ticket: m[2], password: m[3] };
};
type Open = (id: string, password?: string, ticket?: string) => void;

function Connect({ open, server }: { open: Open; server: string }) {
  const [id, setId] = useState(''), [pw, setPw] = useState('');
  const link = /[a-z]/i.test(id), clean = normalizeId(id), ok = link || ID_RE.test(clean);
  const known = recents().some((r) => r.id === clean && r.hostPub);
  const submit = (e: Event) => {
    e.preventDefault();
    if (link) {
      let u: URL;
      try { u = new URL(id.trim()); } catch { toast('链接不完整，请重新复制'); return; }
      const a = parseAssist(u.hash);
      if (!a) { toast('这不是协助链接'); return; }
      if (u.origin !== server) { toast('这个链接来自别的服务器，请用浏览器打开'); return; }
      open(a.id, a.password, a.ticket);
    } else if (ok) open(clean, pw.trim() || undefined);
    setId(''); setPw('');
  };
  return (
    <form class="card connect" onSubmit={submit}>
      <h2>用设备码或协助链接连接</h2>
      <label>设备码或链接<input class="field" autocomplete="off" autocapitalize="off" spellcheck={false} placeholder="000 000 000" value={id} onInput={(e) => { const v = e.currentTarget.value; setId(/[a-z]/i.test(v) ? v : formatId(normalizeId(v).replace(/\D/g, '').slice(0, 9))); }} /></label>
      {!link && <label>密码<input class="field" type="password" autocomplete="off" placeholder={known ? '已信任，可留空' : '临时密码或永久密码'} value={pw} onInput={(e) => setPw(e.currentTarget.value)} /></label>}
      <p class="hint">设备码只能连接本账号的电脑。要帮别人，请让对方在随控里点“扫码协助”，把链接发给你。</p>
      <div class="actions"><button class="primary" disabled={!ok}>连接</button></div>
    </form>
  );
}

// ---------- desktop ----------

const LINK: Record<string, [string, string]> = {
  online: ['ok', '在线，可被连接'], connecting: ['warn', '正在连接服务器'], off: ['', '已关闭远程访问'], 'no-server': ['bad', '尚未设置服务器'],
  'need-login': ['bad', '尚未登录'], disabled: ['bad', '账号已停用或到期'], error: ['bad', '服务器版本不兼容'], replaced: ['bad', '本机身份已在别处登录'],
};

/** Asks for a fresh one-time ticket each time it opens. */
function Assist({ s, acc, close }: { s: AppState; acc: Account; close: () => void }) {
  const [t, setT] = useState<{ ticket: string; until: number } | null>(null), [err, setErr] = useState(''), [left, setLeft] = useState(0);
  const load = () => { setErr(''); acc.call('assist', {}).then(setT, (e) => setErr(errText(e))); };
  useEffect(load, []);
  useEffect(() => { if (!t) return; const f = () => setLeft(Math.max(0, Math.ceil((t.until - Date.now()) / 60_000))); f(); const i = setInterval(f, 5000); return () => clearInterval(i); }, [t]);
  const link = t && `${s.settings.server}/#a=${s.id}.${t.ticket}${s.settings.tempPassword ? '.' + s.tempPassword : ''}`;
  return (
    <Modal title="扫码协助" close={close}>
      {err ? <p class="error">{err}</p> : link && left > 0 ? <Qr text={link} /> : <p class="empty center">{t ? '二维码已过期' : '正在生成'}</p>}
      <p>用手机扫码，或把链接发给帮你的人，打开就能控制这台电脑，不用注册账号。</p>
      <p class="hint">{left > 0 ? `${left} 分钟内有效，` : ''}只能给一个人用一次。{s.settings.tempPassword ? '里面包含临时密码，不要发到公开的地方。' : '对方还需要输入这台电脑的永久密码。'}</p>
      <div class="actions"><button onClick={close}>关闭</button>{link && left > 0 ? <button class="primary" onClick={() => void copy(link, '协助链接')}>复制协助链接</button> : t && <button class="primary" onClick={load}>重新生成</button>}</div>
    </Modal>
  );
}

function ThisDevice({ s, acc }: { s: AppState; acc: Account }) {
  const a = desk!.app!, [show, setShow] = useState(true), [assist, setAssist] = useState(false);
  const [cls, text] = LINK[s.link] ?? LINK.connecting;
  return (
    <section class="card me">
      <header><h2>本机</h2><span class={`status ${cls}`}><i class={`led ${cls}`} />{text}</span></header>
      {s.id ? <>
        <div class="code"><span>设备码</span><b>{formatId(s.id)}</b><button class="quiet" onClick={() => copy(s.id, '设备码')} aria-label="复制设备码"><Icon n="copy" size={18} /></button></div>
        {s.settings.tempPassword && <div class="code"><span>临时密码</span><b class="pw">{show ? s.tempPassword : '••••••••'}</b>
          <button class="quiet" onClick={() => setShow(!show)} aria-label={show ? '隐藏密码' : '显示密码'}><Icon n="eye" size={18} /></button>
          <button class="quiet" onClick={() => copy(s.tempPassword, '临时密码')} aria-label="复制临时密码"><Icon n="copy" size={18} /></button>
          <button class="quiet" onClick={() => a.rotate()} aria-label="更换临时密码"><Icon n="refresh" size={18} /></button></div>}
        <p class="hint">用你自己的其他设备连接时，登录同一账号，再输入上面的密码。</p>
        <div class="actions"><button onClick={() => setAssist(true)}><Icon n="qr" size={16} />扫码协助</button></div>
      </> : <div class="empty"><p>{text}</p>{s.link === 'off' && <button class="primary" onClick={() => a.update({ allowRemote: true })}>开启远程访问</button>}</div>}
      {s.sessions.length > 0 && <ul class="list live">{s.sessions.map((x) => <li key={x.sid} class="recent"><span class="item"><i class="led ok" /><span class="grow">{x.name}<small>{x.os} · {x.ip} · {when(x.since)} 起</small></span></span><button class="danger" onClick={() => a.kick(x.sid)}>断开</button></li>)}</ul>}
      {assist && <Assist s={s} acc={acc} close={() => setAssist(false)} />}
    </section>
  );
}

function Security({ s }: { s: AppState }) {
  const a = desk!.app!, set = (v: Partial<Settings>) => void a.update(v), p = s.settings.perms;
  const [pw, setPw] = useState(''), [err, setErr] = useState('');
  return (
    <div class="cols">
      <div>
        <form class="card" onSubmit={async (e) => { e.preventDefault(); const r = await a.setPermanent(pw); setErr(r ?? ''); if (!r) { setPw(''); toast('永久密码已设置，原有信任设备已清空'); } }}>
          <h2>永久密码</h2>
          <p class="hint">用于无人值守访问。{s.permanentStale ? '设备码已变化，原密码失效，请重新设置。' : s.hasPermanent ? '当前已设置。' : '当前未设置。'}</p>
          <label>新密码<input class="field" type="password" autocomplete="new-password" value={pw} onInput={(e) => setPw(e.currentTarget.value)} placeholder="至少 8 位" /></label>
          {err && <p class="error">{err}</p>}
          <div class="actions">{s.hasPermanent && <button type="button" onClick={() => { void a.setPermanent(null); toast('永久密码已删除'); }}>删除</button>}<button class="primary" disabled={!pw}>{s.hasPermanent ? '更换' : '设置'}</button></div>
        </form>
        {s.platform === 'win32' && <Unattended s={s} />}
        <section class="card"><h2>信任的设备</h2>
          {s.trusted.length ? <ul class="list">{s.trusted.map((t) => <li key={t.pub} class="recent"><span class="item"><Icon n="shield" /><span class="grow">{t.name}<small>{t.os} · {when(t.added)} 添加</small></span></span><button onClick={() => a.untrust(t.pub)}>取消信任</button></li>)}</ul> : <p class="empty">没有设备可以免密连接</p>}
        </section>
      </div>
      <div>
        <section class="card"><h2>连接方式</h2>
          <Toggle label="允许远程访问" on={s.settings.allowRemote} set={(v) => set({ allowRemote: v })} />
          <Toggle label="使用临时密码" on={s.settings.tempPassword} set={(v) => set({ tempPassword: v })} />
          <Toggle label="每次连接结束后更换临时密码" on={s.settings.rotateAfterSession} disabled={!s.settings.tempPassword} set={(v) => set({ rotateAfterSession: v })} />
          <Toggle label="连接前需要我确认" hint="受信任设备除外" on={s.settings.confirm} set={(v) => set({ confirm: v })} />
          <Toggle label="我操作时暂停远程输入" hint="避免双方抢鼠标" on={s.settings.localPriority} set={(v) => set({ localPriority: v })} />
        </section>
        <section class="card"><h2>允许对方</h2>
          <Toggle label="操作鼠标和键盘" on={p.control} set={(v) => set({ perms: { ...p, control: v } })} />
          <Toggle label="同步剪贴板文字和图片" on={p.clipboard} set={(v) => set({ perms: { ...p, clipboard: v } })} />
          <Toggle label="浏览和传输文件" on={p.files} set={(v) => set({ perms: { ...p, files: v } })} />
          <Toggle label="收听系统声音" on={p.audio} set={(v) => set({ perms: { ...p, audio: v } })} />
          {s.platform === 'win32' && <Toggle label="隐藏本机屏幕内容" hint="只限用永久密码或信任的设备连接时，临时密码和扫码协助不能使用" on={s.settings.allowHide} set={(v) => set({ allowHide: v })} />}
        </section>
      </div>
    </div>
  );
}

function updateText({ update: u, platform }: AppState): string {
  if (platform !== 'win32') return '这个系统暂不支持自动更新';
  switch (u.step) {
    case 'available': return `有新版本 ${u.version}，请向管理员要安装包`;
    case 'downloading': return `正在下载 ${u.version}：${Math.floor((u.progress ?? 0) * 100)}%`;
    case 'ready': return `${u.version} 已下载，空闲时自动安装`;
    case 'installing': return '正在更新，随控会自动重新打开';
    case 'failed': return `检查更新失败：${u.error}`;
    default: return u.checked ? '已是最新版本' : '';
  }
}

function Unattended({ s }: { s: AppState }) {
  const a = desk!.app!, [ask, setAsk] = useState(false), [pw, setPw] = useState(''), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  return (
    <section class="card"><h2>登录前也能连接</h2>
      <Toggle label="没人登录 Windows 时保持可连接" hint={s.service ? '重启、注销或退出随控后，仍可用永久密码连接' : '需要安装版随控'} on={s.unattended} disabled={!s.service} set={(v) => { if (v) { setErr(''); setPw(''); setAsk(true); } else void a.setUnattended(null); }} />
      {ask && <Modal title="登录前也能连接" close={() => { if (!busy) setAsk(false); }}>
        <form class="stack" onSubmit={async (e) => { e.preventDefault(); setBusy(true); setErr(''); const r = await a.setUnattended(pw); setBusy(false); if (r) setErr(r); else { setAsk(false); toast('已开启'); } }}>
          <p>请设一个永久密码，之后 Windows 会请你确认一次管理员权限。</p>
          {s.ownKey && <p class="hint">首次开启会更换本机的设备码，信任的设备需要重新添加。</p>}
          <label>永久密码<input class="field" type="password" autocomplete="new-password" placeholder="至少 8 位" value={pw} onInput={(e) => setPw(e.currentTarget.value)} /></label>
          {err && <p class="error" role="alert">{err}</p>}
          <div class="actions"><button type="button" disabled={busy} onClick={() => setAsk(false)}>取消</button><button class="primary" disabled={busy || !pw}>{busy ? '正在开启…' : '开启'}</button></div>
        </form>
      </Modal>}
    </section>
  );
}

function General({ s, acc }: { s: AppState; acc: Account }) {
  const a = desk!.app!, [name, setName] = useState(s.settings.deviceName);
  return (
    <div class="cols">
      <div><AccountCard acc={acc} user={s.settings.user} server={s.settings.server} signOut={() => void a.setLogin('', '')} /></div>
      <div>
        <section class="card"><h2>本机</h2>
          <label>设备名称<input class="field" value={name} maxLength={40} onInput={(e) => setName(e.currentTarget.value)} onBlur={() => a.update({ deviceName: name })} /></label>
          <Toggle label="开机自动启动" on={s.settings.autoStart} set={(v) => a.update({ autoStart: v })} />
          <Toggle label="始终通过服务器中转" hint="不向对方暴露本机 IP，延迟会增加" on={s.settings.forceRelay} set={(v) => a.update({ forceRelay: v })} />
          <Toggle label="自动开放路由器端口" hint="连接期间让路由器临时放行一个端口，更容易直连，断开后收回" on={s.settings.upnp && !s.settings.forceRelay} disabled={s.settings.forceRelay} set={(v) => a.update({ upnp: v })} />
          {s.platform === 'win32' && <div class="row"><span class="grow"><span>管理员窗口和锁屏</span><small>{s.service ? '可以操作' : s.elevated ? '可操作管理员窗口，锁屏需要安装版' : '未启用，无法操作任务管理器等管理员窗口'}</small></span>{!s.elevated && <button onClick={() => a.relaunchElevated()}>以管理员身份重启</button>}</div>}
        </section>
        <section class="card"><h2>版本</h2>
          <div class="row"><span class="grow"><span>{APP_NAME} {s.version}</span><small role="status">{updateText(s)}</small></span>
            {s.update.step === 'ready' ? <button class="primary" onClick={() => { if (!s.sessions.length || confirm('更新会断开正在进行的远程连接，继续？')) a.installUpdate(); }}>立即更新</button>
              : <button disabled={['downloading', 'installing'].includes(s.update.step)} onClick={() => void a.checkUpdate()}>检查更新</button>}</div>
          {s.platform === 'win32' && <Toggle label="自动更新" hint="电脑空闲且没有远程连接时安装" on={s.settings.autoUpdate} disabled={!s.service} set={(v) => a.update({ autoUpdate: v })} />}
          <DiagRow where="" />
        </section>
      </div>
    </div>
  );
}

const EVENT: Record<string, string> = { connect: '连接', disconnect: '断开', denied: '已拒绝', failed: '验证失败' };
function Logs() {
  const [l, set] = useState<LogEntry[] | null>(null);
  useEffect(() => { void desk!.app!.logs().then(set); }, []);
  return <section class="card"><h2>连接记录</h2>{l?.length ? <div class="scroll"><table><thead><tr><th>时间</th><th>事件</th><th>设备</th><th>地址</th><th>说明</th></tr></thead><tbody>{l.map((e, i) => <tr key={i} class={e.event}><td>{when(e.at)}</td><td>{EVENT[e.event]}</td><td>{e.name ?? '-'}</td><td>{e.ip ?? '-'}</td><td>{e.detail ?? ''}</td></tr>)}</tbody></table></div> : <p class="empty">还没有人连接过这台电脑</p>}</section>;
}

const TABS = [['home', '远程控制', 'home'], ['security', '安全', 'shield'], ['logs', '记录', 'list'], ['settings', '设置', 'gear']] as const;
function Desktop() {
  const [s, set] = useState<AppState | null>(null), [tab, setTab] = useState<string>('home');
  useEffect(() => { desk!.app!.onState(set); void desk!.app!.state().then(set); }, []);
  const acc = useAccount(s?.settings.server ?? '', s?.settings.token ?? '', () => void desk!.app!.setLogin('', ''));
  if (!s) return null;
  const a = desk!.app!;
  if (!s.settings.token) return <Login server={s.settings.server} setServer={(u) => a.setServer(u)} device={() => thisDevice(s.settings.deviceName, s.platform, 'desktop')} done={(r) => void a.setLogin(r.token, r.name)} />;
  const open: Open = (id, pw, ticket) => { if (id === s.id) toast('这是本机的设备码'); else a.openViewer(id, pw, ticket); };
  return (
    <div class="shell">
      <nav aria-label="主导航"><div class="brand"><img src="icon.svg" alt="" /><b>{APP_NAME}</b></div>{TABS.map(([k, n, i]) => <button key={k} aria-current={tab === k ? 'page' : undefined} onClick={() => setTab(k)}><Icon n={i} /><span>{n}</span></button>)}</nav>
      <main>
        {tab === 'home' && <div class="cols"><div><ThisDevice s={s} acc={acc} /></div><div><MyComputers acc={acc} open={open} /><Connect open={open} server={s.settings.server} /></div></div>}
        {tab === 'security' && <Security s={s} />}
        {tab === 'logs' && <Logs />}
        {tab === 'settings' && <General s={s} acc={acc} />}
      </main>
    </div>
  );
}

// ---------- web and phone ----------

/** Links are one-time secrets: take them out of the address bar and the history at once. */
function takeHash(): { assist?: AssistLink; join?: { invite: string; name: string } } {
  const h = location.hash;
  if (h) history.replaceState(null, '', location.pathname);
  const j = /^#join=([\w-]{20,64})\.(.+)$/.exec(h);
  let name = '';
  try { name = decodeURIComponent(j?.[2] ?? ''); } catch {}
  return { assist: parseAssist(h) ?? undefined, join: j && name ? { invite: j[1], name } : undefined };
}

function Web() {
  const [link] = useState(takeHash), [join, setJoin] = useState(link.join);
  const [token, setToken] = useState<string>(() => pref.get('token', '')), [user, setUser] = useState<string>(() => pref.get('user', '')), [note, setNote] = useState('');
  const [name, setName] = useState(() => pref.get('name', '')), [relay, setRelay] = useState(() => pref.get('relay', false));
  const mk = (id: string, auth: Auth, password?: string): ViewerLaunch => ({ id, password, server: location.origin, auth, name: name || platformName(), forceRelay: relay, upnp: false });
  const [view, setView] = useState<ViewerLaunch | null>(() => link.assist ? mk(link.assist.id, { ticket: link.assist.ticket, guest: b64(random(18)) }, link.assist.password) : null);
  const [set, setSet] = useState(false), [admin, setAdmin] = useState(false);
  const login = (t: string, u: string) => { pref.set('token', t); pref.set('user', u); setToken(t); setUser(u); };
  const acc = useAccount(location.origin, token, () => { login('', ''); setSet(false); setAdmin(false); setNote('登录已失效，请重新登录。'); });
  useEffect(() => { document.title = APP_NAME; }, [view]);
  // Opening another link in this tab only changes the part after #.
  useEffect(() => { const f = () => { if (location.hash.length > 1) location.reload(); }; addEventListener('hashchange', f); return () => removeEventListener('hashchange', f); }, []);
  if (view) return <Viewer launch={view} exit={() => setView(null)} />;
  const me = thisDevice(name || platformName(), platformName(), 'web');
  if (join) return <Join invite={join.invite} name={join.name} device={me} cancel={() => setJoin(undefined)} done={(r) => { login(r.token, r.name); setJoin(undefined); r.admin ? setAdmin(true) : toast('密码已设置。在电脑上安装随控并登录，就能在这里看到它'); }} />;
  if (!token) return <Login server={location.origin} note={note} device={() => me} done={(r) => { setNote(''); login(r.token, r.name); }} />;
  if (admin) return <Admin acc={acc} back={() => setAdmin(false)} />;
  return (
    <div class="web">
      <header class="brand"><img src="icon.svg" alt="" /><b>{APP_NAME}</b><span class="grow" />{acc.me?.admin && <button onClick={() => setAdmin(true)}>账号管理</button>}<button class="quiet" onClick={() => setSet(!set)} aria-pressed={set} aria-label="账号和设置"><Icon n="gear" /></button></header>
      {!isSecureContext && <p class="error card">当前不是 HTTPS 连接，免密和剪贴板不可用，页面也可能被篡改。请改用 https:// 访问。</p>}
      {set ? <>
        <AccountCard acc={acc} user={user} server={location.origin} signOut={() => { login('', ''); setSet(false); }} />
        <section class="card"><h2>本设备</h2>
          <label>名称<input class="field" value={name} maxLength={40} placeholder={platformName()} onInput={(e) => { setName(e.currentTarget.value); pref.set('name', e.currentTarget.value); }} onBlur={() => acc.call('rename', { name: name || platformName() }).catch(() => {})} /></label>
          <Toggle label="始终通过服务器中转" on={relay} set={(v) => { setRelay(v); pref.set('relay', v); }} />
          <DiagRow where="只含打开本页面以来的记录，" />
        </section>
        <button class="primary wide" onClick={() => setSet(false)}>完成</button>
      </> : <>
        <MyComputers acc={acc} open={(id) => setView(mk(id, { token }))} />
        <Connect server={location.origin} open={(id, pw, ticket) => setView(mk(id, ticket ? { ticket, guest: b64(random(18)) } : { token }, pw))} />
      </>}
    </div>
  );
}

function ViewerWindow() {
  const [l, set] = useState<ViewerLaunch | null>(null);
  useEffect(() => { void desk!.viewer!.launch().then(set); }, []);
  return l && <Viewer launch={l} exit={() => window.close()} />;
}

render(<>{desk?.role === 'app' ? <Desktop /> : desk?.role === 'viewer' ? <ViewerWindow /> : <Web />}<Toasts /></>, document.getElementById('app')!);
if (!desk && 'serviceWorker' in navigator && isSecureContext) void navigator.serviceWorker.register('sw.js').catch(() => {});
