import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { forget, pref, recents } from '../core/recents.ts';
import type { AppState, LogEntry, Settings, ViewerLaunch } from '../../shared/desk.ts';
import { APP_NAME, formatId, ID_RE, normalizeId } from '../../shared/protocol.ts';
import { copy, Modal, Qr, toast, Toasts, Toggle, when } from './common.tsx';
import { Icon } from './icons.tsx';
import { osLabel, platformName } from './platform.ts';
import { Viewer } from './viewer.tsx';

const desk = window.desk;

// ---------- remote control form, shared by desktop and web ----------

function Connect({ open, initial }: { open: (id: string, password?: string) => void; initial?: string }) {
  const [id, setId] = useState(initial ? formatId(initial) : ''), [pw, setPw] = useState('');
  const [list, setList] = useState(recents);
  useEffect(() => { const f = () => setList(recents()); addEventListener('storage', f); addEventListener('focus', f); return () => { removeEventListener('storage', f); removeEventListener('focus', f); }; }, []);
  const clean = normalizeId(id), ok = ID_RE.test(clean);
  const known = list.find((r) => r.id === clean)?.hostPub;
  return (
    <>
      <form class="card connect" onSubmit={(e) => { e.preventDefault(); if (!ok) { toast('设备码是 9 位数字'); return; } open(clean, pw.trim() || undefined); setPw(''); }}>
        <h2>控制远程设备</h2>
        <label>对方设备码<input class="field big" inputMode="numeric" autocomplete="off" placeholder="000 000 000" value={id} onInput={(e) => setId(formatId(normalizeId(e.currentTarget.value).replace(/\D/g, '').slice(0, 9)))} /></label>
        <label>密码<input class="field" type="password" autocomplete="off" placeholder={known ? '已信任，可留空' : '临时密码或永久密码'} value={pw} onInput={(e) => setPw(e.currentTarget.value)} /></label>
        <button class="primary wide" disabled={!ok}>连接</button>
      </form>
      {list.length > 0 && (
        <section class="card">
          <h2>最近连接</h2>
          <ul class="list">{list.map((r) => (
            <li key={r.id} class="recent">
              <button class="item" onClick={() => open(r.id)}><Icon n="pc" /><span class="grow">{r.name || formatId(r.id)}<small>{formatId(r.id)} · {osLabel(r.os)} · {when(r.at)}</small></span>{r.hostPub && <span class="tag">免密</span>}</button>
              <button class="quiet" aria-label={`移除 ${r.name || r.id}`} onClick={() => { forget(r.id); setList(recents()); }}><Icon n="trash" size={16} /></button>
            </li>
          ))}</ul>
        </section>
      )}
    </>
  );
}

// ---------- desktop ----------

const LINK: Record<string, [string, string]> = {
  online: ['ok', '在线，可被连接'], connecting: ['warn', '正在连接服务器'], off: ['', '已关闭远程访问'], 'no-server': ['bad', '尚未设置服务器'],
  'need-key': ['bad', '服务器访问密钥不正确'], error: ['bad', '服务器版本不兼容'], replaced: ['bad', '本机身份已在别处登录'],
};

function ThisDevice({ s, setup }: { s: AppState; setup: () => void }) {
  const a = desk!.app!, [show, setShow] = useState(true), [qr, setQr] = useState(false);
  const [cls, text] = LINK[s.link] ?? LINK.connecting;
  const link = `${s.settings.server}/#c=${s.id}${s.settings.tempPassword ? '.' + s.tempPassword : ''}`;
  return (
    <section class="card me">
      <header><h2>本机</h2><span class={`status ${cls}`}><i class={`led ${cls}`} />{text}</span></header>
      {s.id ? <>
        <div class="code"><span>设备码</span><b>{formatId(s.id)}</b><button class="quiet" onClick={() => copy(s.id, '设备码')} aria-label="复制设备码"><Icon n="copy" size={18} /></button></div>
        {s.settings.tempPassword && <div class="code"><span>临时密码</span><b class="pw">{show ? s.tempPassword : '••••••••'}</b>
          <button class="quiet" onClick={() => setShow(!show)} aria-label={show ? '隐藏密码' : '显示密码'}><Icon n="eye" size={18} /></button>
          <button class="quiet" onClick={() => a.rotate()} aria-label="更换临时密码"><Icon n="refresh" size={18} /></button></div>}
        <div class="actions">
          <button onClick={() => copy(`设备码：${formatId(s.id)}${s.settings.tempPassword ? `\n临时密码：${s.tempPassword}` : ''}\n网页控制：${s.settings.server}`, '连接信息')}><Icon n="copy" size={16} />复制连接信息</button>
          <button onClick={() => setQr(true)}><Icon n="qr" size={16} />手机扫码控制</button>
        </div>
      </> : <div class="empty"><p>{s.link === 'no-server' ? '填写你部署的服务器地址后，这台电脑就能获得设备码。' : text}</p>{s.link !== 'connecting' && s.link !== 'off' && <button class="primary" onClick={setup}>设置服务器</button>}{s.link === 'off' && <button class="primary" onClick={() => a.update({ allowRemote: true })}>开启远程访问</button>}</div>}
      {s.sessions.length > 0 && <ul class="list live">{s.sessions.map((x) => <li key={x.sid} class="recent"><span class="item"><i class="led ok" /><span class="grow">{x.name}<small>{x.os} · {x.ip} · {when(x.since)} 起</small></span></span><button class="danger" onClick={() => a.kick(x.sid)}>断开</button></li>)}</ul>}
      {qr && <Modal title="手机扫码控制" close={() => setQr(false)}><Qr text={link} /><p class="hint">二维码包含临时密码，扫码即可控制这台电脑，请勿转发截图。</p><div class="actions"><button onClick={() => setQr(false)}>关闭</button></div></Modal>}
    </section>
  );
}

function Server({ s }: { s: AppState }) {
  const [url, setUrl] = useState(s.settings.server), [key, setKey] = useState(s.settings.accessKey), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  return (
    <form class="card" onSubmit={async (e) => { e.preventDefault(); setBusy(true); setErr(''); const r = await desk!.app!.setServer(url, key); setBusy(false); r ? setErr(r) : toast('服务器设置已保存'); }}>
      <h2>服务器</h2>
      <label>地址<input class="field" placeholder="https://remote.example.com" value={url} onInput={(e) => setUrl(e.currentTarget.value)} spellcheck={false} /></label>
      <label>访问密钥<input class="field" type="password" placeholder="服务器未设置则留空" value={key} onInput={(e) => setKey(e.currentTarget.value)} /></label>
      {err && <p class="error">{err}</p>}
      <div class="actions"><button class="primary" disabled={busy}>{busy ? '正在检查…' : '保存'}</button></div>
    </form>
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
          <Toggle label="同步剪贴板文字" on={p.clipboard} set={(v) => set({ perms: { ...p, clipboard: v } })} />
          <Toggle label="浏览和传输文件" on={p.files} set={(v) => set({ perms: { ...p, files: v } })} />
          <Toggle label="收听系统声音" on={p.audio} set={(v) => set({ perms: { ...p, audio: v } })} />
        </section>
      </div>
    </div>
  );
}

function General({ s }: { s: AppState }) {
  const a = desk!.app!, [name, setName] = useState(s.settings.deviceName);
  return (
    <div class="cols">
      <div><Server s={s} /></div>
      <div>
        <section class="card"><h2>本机</h2>
          <label>设备名称<input class="field" value={name} maxLength={40} onInput={(e) => setName(e.currentTarget.value)} onBlur={() => a.update({ deviceName: name })} /></label>
          <Toggle label="开机自动启动" on={s.settings.autoStart} set={(v) => a.update({ autoStart: v })} />
          <Toggle label="始终通过服务器中转" hint="不向对方暴露本机 IP，延迟会增加" on={s.settings.forceRelay} set={(v) => a.update({ forceRelay: v })} />
          {s.platform === 'win32' && <div class="row"><span class="grow"><span>管理员权限</span><small>{s.elevated ? '已启用，可操作管理员窗口' : '未启用，无法操作任务管理器等管理员窗口'}</small></span>{!s.elevated && <button onClick={() => a.relaunchElevated()}>以管理员身份重启</button>}</div>}
        </section>
        <p class="hint center">{APP_NAME} {s.version}</p>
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
  if (!s) return null;
  const open = (id: string, pw?: string) => {
    if (!s.settings.server) { setTab('settings'); toast('请先设置服务器'); return; }
    if (id === s.id) { toast('这是本机的设备码'); return; }
    desk!.app!.openViewer(id, pw);
  };
  return (
    <div class="shell">
      <nav aria-label="主导航"><div class="brand"><img src="icon.svg" alt="" /><b>{APP_NAME}</b></div>{TABS.map(([k, n, i]) => <button key={k} aria-current={tab === k ? 'page' : undefined} onClick={() => setTab(k)}><Icon n={i} /><span>{n}</span></button>)}</nav>
      <main>
        {tab === 'home' && <div class="cols"><div><ThisDevice s={s} setup={() => setTab('settings')} /></div><div><Connect open={open} /></div></div>}
        {tab === 'security' && <Security s={s} />}
        {tab === 'logs' && <Logs />}
        {tab === 'settings' && <General s={s} />}
      </main>
    </div>
  );
}

// ---------- web and phone ----------

/** `#c=<id>.<password>` from the QR code. Fragments are never sent to the server; drop it from history as well. */
function takeLink(): { id: string; password?: string } | null {
  const m = /^#c=(\d{9})(?:\.([a-z0-9]{4,32}))?$/.exec(location.hash);
  if (location.hash) history.replaceState(null, '', location.pathname);
  return m ? { id: m[1], password: m[2] } : null;
}

function Web() {
  const [link] = useState(takeLink);
  const mk = (id: string, password?: string): ViewerLaunch => ({ id, password, server: location.origin, accessKey: pref.get('key', ''), name: pref.get('name', '') || platformName(), forceRelay: pref.get('relay', false) });
  const [view, setView] = useState<ViewerLaunch | null>(() => (link?.password ? mk(link.id, link.password) : null));
  const [set, setSet] = useState(false), [key, setKey] = useState(() => pref.get('key', '')), [name, setName] = useState(() => pref.get('name', '')), [relay, setRelay] = useState(() => pref.get('relay', false));
  useEffect(() => { document.title = APP_NAME; }, [view]);
  if (view) return <Viewer launch={view} exit={() => setView(null)} />;
  return (
    <div class="web">
      <header class="brand"><img src="icon.svg" alt="" /><b>{APP_NAME}</b><span class="grow" /><button class="quiet" onClick={() => setSet(true)} aria-label="设置"><Icon n="gear" /></button></header>
      {!isSecureContext && <p class="error card">当前不是 HTTPS 连接，免密和剪贴板不可用，页面也可能被篡改。请改用 https:// 访问。</p>}
      <Connect initial={link?.id} open={(id, pw) => setView(mk(id, pw))} />
      {set && <Modal title="设置" close={() => setSet(false)}>
        <label>本设备名称<input class="field" value={name} maxLength={40} placeholder={platformName()} onInput={(e) => { setName(e.currentTarget.value); pref.set('name', e.currentTarget.value); }} /></label>
        <label>服务器访问密钥<input class="field" type="password" value={key} placeholder="服务器未设置则留空" onInput={(e) => { setKey(e.currentTarget.value); pref.set('key', e.currentTarget.value.trim()); }} /></label>
        <Toggle label="始终通过服务器中转" on={relay} set={(v) => { setRelay(v); pref.set('relay', v); }} />
        <div class="actions"><button class="primary" onClick={() => setSet(false)}>完成</button></div>
      </Modal>}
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
