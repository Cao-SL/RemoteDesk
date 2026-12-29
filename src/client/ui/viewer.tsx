import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { FileClient } from '../core/files.ts';
import { asPng } from '../core/images.ts';
import { pref, recents, remember, unpin } from '../core/recents.ts';
import { Stage } from '../core/stage.ts';
import type { TouchMode } from '../core/stage.ts';
import { canUseIdentity } from '../core/keystore.ts';
import { ViewerSession } from '../core/viewer.ts';
import type { FailCode, Phase, Stats } from '../core/viewer.ts';
import type { ViewerLaunch } from '../../shared/desk.ts';
import { formatId } from '../../shared/protocol.ts';
import type { HostInfo, Quality, Shortcut } from '../../shared/protocol.ts';
import { toast } from './common.tsx';
import { Files } from './files.tsx';
import { Icon } from './icons.tsx';
import { platformName } from './platform.ts';

const FAIL: Record<string, string> = {
  'need-password': '请输入对方电脑上显示的临时密码，或已设置的永久密码', 'bad-password': '密码不正确', locked: '密码错误次数过多，对方已临时锁定', 'not-trusted': '对方已取消对本设备的信任，请输入密码',
  'host-unverified': '无法验证对方身份，连接已中止。服务器或网络可能被篡改', protocol: '对方版本不兼容或连接被干扰', timeout: '对方没有及时响应', busy: '对方连接数已满，请稍后再试',
  unavailable: '设备不在线，或设备码有误', 'rate-limited': '操作太频繁，请稍后再试', version: '版本过旧，请更新客户端', login: '登录已失效，请重新登录', disabled: '账号已停用或到期，请联系管理员', ticket: '协助链接已失效或已被使用，请让对方重新生成', quota: '无法直连，而本月的中转流量已用完',
  offline: '无法连接服务器', denied: '对方拒绝了连接请求', unreachable: '无法建立连接，请检查双方网络', ended: '连接已结束', 'bad-request': '请求无效', replaced: '连接已被取代',
};
const PHASE: Record<string, string> = { connecting: '正在连接服务器', auth: '正在验证身份', waiting: '等待对方确认', linking: '正在建立直连通道', reconnecting: '网络中断，正在重新连接' };
const QUALITY: [Quality, string, string][] = [['smooth', '流畅', '优先帧率，适合弱网和视频'], ['balanced', '均衡', '按窗口大小自动缩放'], ['sharp', '清晰', '文字更锐利，占用更多带宽'], ['original', '原画', '原始分辨率，适合局域网']];
const SHORTCUTS: [Shortcut, string][] = [['win', 'Win 键'], ['desktop', '显示桌面'], ['alt-tab', '切换窗口'], ['task-manager', '任务管理器'], ['explorer', '资源管理器'], ['run', '运行'], ['alt-f4', '关闭窗口'], ['lock', '锁定电脑'], ['cad', 'Ctrl+Alt+Del']];
const ROUTE: Record<string, string> = { lan: '局域网直连', p2p: 'P2P 直连', relay: '服务器中转', '': '' };

type Panel = '' | 'display' | 'shortcuts' | 'more' | 'files';

export function Viewer({ launch, exit }: { launch: ViewerLaunch; exit: () => void }) {
  const guest = 'ticket' in launch.auth;
  const root = useRef<HTMLDivElement>(null), video = useRef<HTMLVideoElement>(null), dot = useRef<HTMLDivElement>(null), kb = useRef<HTMLTextAreaElement>(null);
  const ses = useRef<ViewerSession | null>(null), stage = useRef<Stage | null>(null);
  const [phase, setPhase] = useState<Phase>('connecting');
  const [fail, setFail] = useState<{ code: FailCode; retry?: number; detail?: string } | null>(null);
  const [host, setHost] = useState<HostInfo | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [files, setFiles] = useState<FileClient | null>(null);
  const [panel, setPanel] = useState<Panel>('');
  const [open, setOpen] = useState(true);
  const [quality, setQuality] = useState<Quality>(() => pref.get('quality', 'balanced'));
  const [touch, setTouch] = useState<TouchMode>(() => pref.get('touch', 'pad'));
  const [viewOnly, setViewOnly] = useState(false);
  const [actual, setActual] = useState(false);
  const [muted, setMuted] = useState(true);
  const [showStats, setShowStats] = useState(() => pref.get('stats', false));
  const [full, setFull] = useState(false);
  const [keys, setKeys] = useState(false);
  const [mods, setMods] = useState<string[]>([]);
  const [zoomed, setZoomed] = useState(false);
  const [local, setLocal] = useState(false);
  const [trust, setTrust] = useState<'no' | 'asking' | 'yes'>(() => (recents().find((r) => r.id === launch.id)?.hostPub ? 'yes' : 'no'));
  const [narrow, setNarrow] = useState(() => innerWidth < 560);
  useEffect(() => { const f = () => setNarrow(innerWidth < 560); addEventListener('resize', f); return () => removeEventListener('resize', f); }, []);
  const coarse = useMemo(() => matchMedia('(pointer: coarse)').matches, []);
  const q = useRef(quality); q.current = quality;
  const [hidden, setHidden] = useState(false);
  const lateClip = useRef<string | Blob>(''), lastClip = useRef(''), pasted = useRef<((t: string | File) => void) | null>(null);
  /** Sends local clipboard text unless both sides already have it. */
  const shareClip = (t: string): boolean => {
    if (!t || t === lastClip.current) return false;
    lastClip.current = t;
    ses.current?.sendClipboard(t);
    return true;
  };

  /** Waits until the picture has arrived, so that a paste right after it gets it. */
  const shareImage = async (b: Blob | Uint8Array<ArrayBuffer>): Promise<boolean> => {
    const slow = setTimeout(() => toast('正在发送剪贴板里的图片…'), 700);
    try { lastClip.current = ''; return await ses.current!.sendImage(b instanceof Blob ? await asPng(b) : b); } catch { return false; } finally { clearTimeout(slow); }
  };
  const toClipboard = (v: string | Blob) => (typeof v === 'string' ? navigator.clipboard.writeText(v) : navigator.clipboard.write([new ClipboardItem({ 'image/png': v })]));

  const sync = () => {
    const st = stage.current;
    if (!st) return;
    const { w, h } = st.wanted;
    ses.current?.setView(q.current, q.current === 'original' ? 120 : 60, w, h);
  };

  useEffect(() => {
    const v = video.current!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const st = stage.current = new Stage({
      root: root.current!, video: v, dot: dot.current!, session: () => ses.current,
      onLayout: (z) => { setZoomed(z > 1.01); clearTimeout(timer); timer = setTimeout(sync, 250); },
      onKeyboard: () => setKeys((k) => !k),
      beforePaste: async () => {
        const d = window.desk?.viewer;
        const t = d ? await d.readClipboard() : await new Promise<string | File>((res) => { pasted.current = res; setTimeout(() => res(''), 120); });
        if (typeof t !== 'string') await shareImage(t);
        else if (!t && d) { const i = await d.readImage(); if (i) await shareImage(i); }
        else if (shareClip(t)) await new Promise((r) => setTimeout(r, 60)); // clipboard and keys use different channels
      },
    });
    st.touchMode = touch;
    const s = ses.current = new ViewerSession({
      server: launch.server, auth: launch.auth, id: launch.id, name: launch.name, os: platformName(), forceRelay: launch.forceRelay, ports: launch.upnp ? window.desk?.viewer?.ports : undefined,
      password: launch.password, hostPub: guest ? undefined : recents().find((r) => r.id === launch.id)?.hostPub,
    }, {
      phase: (p, code, retry, detail) => {
        setPhase(p);
        setFail(code ? { code, retry, detail } : null);
        if (code === 'not-trusted') { unpin(launch.id); setTrust('no'); }
        if (p !== 'connected') st.releaseAll();
      },
      stream: (m) => { if (v.srcObject !== m) v.srcObject = m; void v.play().catch(() => {}); },
      host: (h) => {
        setHost(h);
        if (!guest) remember({ id: launch.id, name: h.name, os: h.platform });
        window.desk?.viewer?.setTitle(h.name);
        document.title = h.name;
        st.cmdAsCtrl = /Mac/.test(navigator.platform) && h.platform !== 'darwin';
      },
      stats: (x) => { setStats(x); st.setRtt(x.rtt); },
      clipboard: (t) => {
        lastClip.current = t;
        const d = window.desk?.viewer;
        if (d) d.writeClipboard(t);
        // Browsers only allow writing from a focused page; keep it for the next tap otherwise.
        else navigator.clipboard && toClipboard(t).catch(() => { lateClip.current = t; });
      },
      image: (png) => {
        lastClip.current = '';
        const d = window.desk?.viewer, b = new Blob([png], { type: 'image/png' });
        if (d) d.writeImage(png); else navigator.clipboard && toClipboard(b).catch(() => { lateClip.current = b; });
      },
      hidden: setHidden,
      cursor: (x, y) => st.remoteCursor(x, y),
      localActive: setLocal, notice: toast, files: setFiles,
      trusted: (pub) => {
        if (pub) { remember({ id: launch.id, hostPub: pub }); setTrust('yes'); toast('以后可免密连接这台电脑'); }
        else { setTrust('no'); toast('对方没有同意信任本设备'); }
      },
    });
    void s.start();
    const late = () => { const t = lateClip.current; if (t) { lateClip.current = ''; if (navigator.clipboard) toClipboard(t).catch(() => {}); } };
    const focus = () => { if (!window.desk) navigator.permissions?.query({ name: 'clipboard-read' as PermissionName }).then((p) => { if (p.state === 'granted') navigator.clipboard.readText().then(shareClip).catch(() => {}); }, () => {}); };
    const paste = (e: ClipboardEvent) => {
      if (e.target === kb.current) return;
      const t = e.clipboardData?.getData('text/plain') || [...e.clipboardData?.files ?? []].find((f) => f.type.startsWith('image/')) || '';
      if (pasted.current) { pasted.current(t); pasted.current = null; } else if (typeof t !== 'string') void shareImage(t); else shareClip(t);
    };
    const fs = () => { const on = !!document.fullscreenElement; setFull(on); const k = (navigator as any).keyboard; on ? k?.lock?.().catch(() => {}) : k?.unlock?.(); };
    const leave = () => s.close();
    window.desk?.viewer?.onClipboard(shareClip);
    window.desk?.viewer?.onImage((d) => void shareImage(d));
    window.addEventListener('pointerup', late); window.addEventListener('focus', focus); window.addEventListener('paste', paste);
    document.addEventListener('fullscreenchange', fs); window.addEventListener('pagehide', leave);
    let wake: any;
    const hold = () => { if (!document.hidden) (navigator as any).wakeLock?.request('screen').then((w: any) => { wake = w; }, () => {}); };
    hold(); document.addEventListener('visibilitychange', hold);
    return () => {
      window.removeEventListener('pointerup', late); window.removeEventListener('focus', focus); window.removeEventListener('paste', paste);
      document.removeEventListener('fullscreenchange', fs); window.removeEventListener('pagehide', leave); document.removeEventListener('visibilitychange', hold);
      wake?.release?.(); clearTimeout(timer); st.destroy(); s.close();
    };
  }, []);

  useEffect(() => { pref.set('quality', quality); sync(); }, [quality]);
  useEffect(() => { pref.set('touch', touch); if (stage.current) { stage.current.touchMode = touch; stage.current.layout(); } }, [touch]);
  useEffect(() => { if (stage.current) { if (viewOnly) stage.current.releaseAll(); stage.current.viewOnly = viewOnly; stage.current.layout(); } }, [viewOnly]);
  useEffect(() => { stage.current?.setFit(actual ? 'actual' : 'fit'); }, [actual]);
  useEffect(() => { pref.set('stats', showStats); }, [showStats]);
  useEffect(() => { if (video.current) video.current.muted = muted; ses.current?.setAudio(!muted); }, [muted]);
  useEffect(() => { if (keys) kb.current?.focus(); else kb.current?.blur(); }, [keys]);
  // Keep the picture above the on-screen keyboard.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const fit = () => { root.current?.parentElement?.style.setProperty('--vh', `${vv.height}px`); };
    fit(); vv.addEventListener('resize', fit);
    return () => vv.removeEventListener('resize', fit);
  }, []);

  const toggle = (p: Panel) => setPanel(panel === p ? '' : p);
  const fullscreen = () => { document.fullscreenElement ? void document.exitFullscreen() : void document.documentElement.requestFullscreen?.().catch(() => toast('此浏览器不支持全屏')); };
  const hit = (code: string) => { stage.current?.tapKey(code, mods); setMods([]); };
  const mod = (m: string) => setMods(mods.includes(m) ? mods.filter((x) => x !== m) : [...mods, m]);

  /** The field always holds one placeholder character, so Backspace on an "empty" field is still observable. */
  const onType = (e: Event) => {
    const t = e.currentTarget as HTMLTextAreaElement, ie = e as InputEvent;
    if (ie.isComposing) return; // wait until the IME commits the word
    const v = t.value;
    t.value = '\u200b';
    if (!v.length) { hit('Backspace'); return; }
    const text = v.replace(/\u200b/g, '');
    if (!text) return;
    if (text === '\n') { hit('Enter'); return; }
    const ch = text.toLowerCase();
    if (mods.length && /^[a-z0-9]$/.test(ch)) { hit(/\d/.test(ch) ? `Digit${ch}` : `Key${ch.toUpperCase()}`); return; }
    for (let i = 0; i < text.length; i += 500) ses.current?.input({ t: 'x', s: text.slice(i, i + 500) });
  };
  const pasteHere = async () => {
    try {
      const t = window.desk?.viewer ? await window.desk.viewer.readClipboard() : await navigator.clipboard.readText();
      if (t) ses.current?.sendClipboard(t);
      else {
        const i = window.desk?.viewer ? await window.desk.viewer.readImage() : await (await navigator.clipboard.read()).find((x) => x.types.includes('image/png'))?.getType('image/png');
        if (!i) { toast('剪贴板里没有文字或图片'); return; }
        if (!(await shareImage(i))) { toast('图片没有送达，可能过大或对方版本较旧'); return; }
      }
      setTimeout(() => stage.current?.tapKey('KeyV', [host?.platform === 'darwin' ? 'MetaLeft' : 'ControlLeft']), 150);
    } catch { toast('浏览器不允许读取剪贴板'); }
  };
  const askTrust = () => { setTrust('asking'); void ses.current?.requestTrust(); };

  const live = phase === 'connected' || phase === 'reconnecting';
  const ctl = !!host?.perms.control;

  return (
    <div class={`viewer${coarse ? ' coarse' : ''}`}>
      <div class="stage" ref={root} tabIndex={0} aria-label="远程屏幕">
        <video ref={video} autoplay playsInline muted />
        <div class="dot" ref={dot} hidden />
      </div>

      {live && (
        <div class={`bar${open ? '' : ' shut'}`}>
          {open && <>
            <button class="who" onClick={() => setShowStats(!showStats)} title="连接信息">
              <i class={`led ${stats?.route === 'relay' ? 'warn' : 'ok'}`} /><span>{host?.name ?? formatId(launch.id)}</span>{stats && <small>{stats.rtt} ms</small>}
            </button>
            {host && host.displays.length > 1 && <button onClick={() => toggle('display')} aria-expanded={panel === 'display'} title="切换显示器" aria-label="切换显示器"><Icon n="monitor" /></button>}
            {coarse && ctl && <button onClick={() => setKeys(!keys)} aria-pressed={keys} title="键盘" aria-label="键盘"><Icon n="keyboard" /></button>}
            {coarse && ctl && <button onClick={() => { const n = touch === 'pad' ? 'direct' : 'pad'; setTouch(n); toast(n === 'pad' ? '触控板模式：滑动移动光标，轻点单击' : '触摸模式：直接点按画面'); }} title="触控方式" aria-label="切换触控方式"><Icon n={touch === 'pad' ? 'mouse' : 'touch'} /></button>}
            {ctl && <button onClick={() => toggle('shortcuts')} aria-expanded={panel === 'shortcuts'} title="快捷操作" aria-label="快捷操作"><Icon n="bolt" /></button>}
            {host?.perms.files && !narrow && <button onClick={() => toggle('files')} aria-expanded={panel === 'files'} title="文件传输" aria-label="文件传输"><Icon n="folder" /></button>}
            {host?.perms.audio && !narrow && <button onClick={() => setMuted(!muted)} aria-pressed={!muted} title={muted ? '打开声音' : '静音'} aria-label={muted ? '打开声音' : '静音'}><Icon n={muted ? 'mute' : 'sound'} /></button>}
            {!narrow && <button onClick={fullscreen} aria-pressed={full} title="全屏" aria-label="全屏"><Icon n="full" /></button>}
            <button onClick={() => toggle('more')} aria-expanded={panel === 'more'} title="更多" aria-label="更多"><Icon n="more" /></button>
            <button class="danger" onClick={() => { ses.current?.close(); exit(); }} title="断开连接" aria-label="断开连接"><Icon n="close" /></button>
          </>}
          <button class="fold" onClick={() => { setOpen(!open); setPanel(''); }} title={open ? '收起工具栏' : '展开工具栏'} aria-label={open ? '收起工具栏' : '展开工具栏'}><Icon n="chevron" size={16} /></button>
        </div>
      )}

      {live && panel === 'display' && host && <div class="sheet"><h3>显示器</h3>{host.displays.map((d) => <button key={d.id} class={`item${d.id === host.display ? ' on' : ''}`} onClick={() => { ses.current?.setDisplay(d.id); setPanel(''); }}><span class="grow">{d.name}{d.primary ? '（主）' : ''}</span><small>{d.width}×{d.height}</small></button>)}</div>}
      {live && panel === 'shortcuts' && <div class="sheet"><h3>快捷操作</h3><div class="grid">{SHORTCUTS.filter(([k]) => k !== 'cad' || host?.cad).map(([k, n]) => <button key={k} onClick={() => { ses.current?.shortcut(k); setPanel(''); }}>{n}</button>)}</div>{host?.perms.clipboard && <button class="item" onClick={() => { void pasteHere(); setPanel(''); }}><Icon n="copy" />粘贴本机剪贴板到对方</button>}</div>}
      {live && panel === 'more' && (
        <div class="sheet">
          {narrow && <div class="grid">
            {host?.perms.files && <button onClick={() => setPanel('files')}><Icon n="folder" />文件传输</button>}
            {host?.perms.audio && <button aria-pressed={!muted} onClick={() => setMuted(!muted)}><Icon n={muted ? 'mute' : 'sound'} />{muted ? '打开声音' : '静音'}</button>}
            <button onClick={() => { setPanel(''); fullscreen(); }}><Icon n="full" />{full ? '退出全屏' : '全屏'}</button>
          </div>}
          <h3>画质</h3>
          <div class="seg">{QUALITY.map(([k, n, h]) => <button key={k} title={h} aria-pressed={quality === k} onClick={() => setQuality(k)}>{n}</button>)}</div>
          <p class="hint">{QUALITY.find((x) => x[0] === quality)![2]}</p>
          <label class="row"><span class="grow">仅观看，不操作</span><input type="checkbox" class="switch" checked={viewOnly} onChange={(e) => setViewOnly(e.currentTarget.checked)} /></label>
          {host?.hide && ctl && <label class="row"><span class="grow">隐藏对方屏幕内容<small>对方显示器变黑，你仍能看到画面</small></span><input type="checkbox" class="switch" checked={hidden} onChange={(e) => ses.current?.setHide(e.currentTarget.checked)} /></label>}
          <label class="row"><span class="grow">按原始尺寸显示</span><input type="checkbox" class="switch" checked={actual} onChange={(e) => setActual(e.currentTarget.checked)} /></label>
          <label class="row"><span class="grow">显示连接信息</span><input type="checkbox" class="switch" checked={showStats} onChange={(e) => setShowStats(e.currentTarget.checked)} /></label>
          {!coarse && ctl && <button class="item" onClick={() => { setPanel(''); stage.current?.lockPointer(); toast('已锁定鼠标，按 Esc 退出'); }}><Icon n="mouse" /><span class="grow">游戏鼠标<small>锁定指针，发送相对移动</small></span></button>}
          {!guest && canUseIdentity() && <button class="item" disabled={trust !== 'no'} onClick={askTrust}><Icon n="shield" /><span class="grow">{trust === 'yes' ? '已信任，下次免密连接' : trust === 'asking' ? '等待对方确认…' : '信任本设备，下次免密'}</span></button>}
        </div>
      )}
      {live && panel === 'files' && files && <Files client={files} close={() => setPanel('')} />}
      {zoomed && live && <button class="unzoom" onClick={() => stage.current?.resetZoom()}>还原缩放</button>}

      {live && showStats && stats && (
        <dl class="stats">
          <dt>线路</dt><dd>{ROUTE[stats.route]} {stats.proto.toUpperCase()}</dd><dt>延迟</dt><dd>{stats.rtt} ms</dd><dt>帧率</dt><dd>{stats.fps} fps</dd>
          <dt>码率</dt><dd>{(stats.kbps / 1000).toFixed(1)} Mbps</dd><dt>丢包</dt><dd>{(stats.loss * 100).toFixed(1)}%</dd><dt>画面</dt><dd>{stats.width}×{stats.height} {stats.codec}{stats.hardware ? ' 硬解' : ''}</dd>
        </dl>
      )}
      {local && live && !viewOnly && <div class="local">对方正在操作，你的输入暂缓</div>}
      {live && host && !ctl && <div class="local">对方仅允许观看</div>}

      <textarea ref={kb} class="kb" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck={false} aria-label="键盘输入"
        onFocus={(e) => { e.currentTarget.value = '\u200b'; }} onBlur={() => setKeys(false)} onInput={onType} onCompositionEnd={onType} />
      {keys && (
        <div class="keys" onPointerDown={(e) => e.preventDefault()}>
          {([['ControlLeft', 'Ctrl'], ['AltLeft', 'Alt'], ['ShiftLeft', 'Shift'], ['MetaLeft', 'Win']] as const).map(([c, n]) => <button key={c} aria-pressed={mods.includes(c)} onClick={() => mod(c)}>{n}</button>)}
          {([['Escape', 'Esc'], ['Tab', 'Tab'], ['ArrowLeft', '←'], ['ArrowUp', '↑'], ['ArrowDown', '↓'], ['ArrowRight', '→'], ['Delete', 'Del'], ['Home', 'Home'], ['End', 'End'], ['PageUp', 'PgUp'], ['PageDown', 'PgDn']] as const).map(([c, n]) => <button key={c} onClick={() => hit(c)}>{n}</button>)}
          {Array.from({ length: 12 }, (_, i) => <button key={i} onClick={() => hit(`F${i + 1}`)}>F{i + 1}</button>)}
        </div>
      )}

      {phase !== 'connected' && (
        <div class={`cover${phase === 'reconnecting' ? ' thin' : ''}`}>
          <div class="state">
            {fail && phase !== 'reconnecting' ? <Failure f={fail} id={launch.id} retry={(pw) => { setFail(null); pw ? ses.current?.retryWith(pw) : void ses.current?.start(); }} exit={exit} /> : (
              <><div class="spin" /><h2>{PHASE[phase] ?? '连接已结束'}</h2><p>{host?.name ?? formatId(launch.id)}</p>{phase === 'waiting' && <p class="hint">请让对方在电脑上点击“允许”</p>}<button onClick={() => { ses.current?.close(); exit(); }}>取消</button></>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Failure({ f, id, retry, exit }: { f: { code: FailCode; retry?: number; detail?: string }; id: string; retry: (pw?: string) => void; exit: () => void }) {
  const [pw, setPw] = useState('');
  const ask = f.code === 'need-password' || f.code === 'bad-password' || f.code === 'not-trusted';
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (!ask) retry(); else if (pw.trim()) retry(pw); }}>
      <h2>{ask ? '输入密码' : f.code === 'ended' ? '连接已结束' : '连接失败'}</h2>
      <p>{f.detail || FAIL[f.code] || '未知错误'}{f.retry ? `，请 ${f.retry} 秒后再试` : ''}</p>
      {ask && <input class="field" type="password" autoFocus autocomplete="off" placeholder={`${formatId(id)} 的密码`} aria-label="密码" value={pw} onInput={(e) => setPw(e.currentTarget.value)} />}
      <div class="actions"><button type="button" onClick={exit}>返回</button><button class="primary">{ask ? '连接' : '重试'}</button></div>
    </form>
  );
}
