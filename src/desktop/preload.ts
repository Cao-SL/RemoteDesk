import { contextBridge, ipcRenderer } from 'electron';
import type { Desk } from '../shared/desk.ts';

const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? '';
const role = arg('desk-role') as Desk['role'];
const call = (ch: string, ...a: unknown[]) => ipcRenderer.invoke(ch, ...a);
const tell = (ch: string, ...a: unknown[]) => ipcRenderer.send(ch, ...a);
const on = (ch: string, fn: (v: any) => void) => { ipcRenderer.on(ch, (_e, v) => fn(v)); };

const ports = (r: string) => ({ map: (ip: string, port: number) => call(`${r}:map-port`, ip, port), unmap: (ip: string, port: number) => tell(`${r}:unmap-port`, ip, port) });

// Each window only receives the functions of its own role; the main process checks the role again.
const desk: Desk = { role, platform: arg('desk-platform') };
if (role === 'app' || role === 'host' || role === 'viewer') desk.note = (t) => tell(`${role}:note`, t);
if (role === 'host') desk.host = {
  ports: ports('host'),
  ready: () => call('host:ready'), on: (k, fn) => on(`host:${k}`, fn),
  status: (l, id) => tell('host:status', l, id), sessions: (l) => tell('host:sessions', l),
  passwordFailed: (n) => tell('host:password-failed', n), sessionEnded: (k) => tell('host:session-ended', k), log: (e) => tell('host:log', e),
  askConnect: (n, o, ip) => call('host:ask-connect', n, o, ip), askTrust: (n, o) => call('host:ask-trust', n, o), trust: (d) => tell('host:trust', d),
  displays: () => call('host:displays'), selectDisplay: (id) => call('host:select-display', id),
  input: (sid, d, m) => tell('host:input', sid, d, m), shortcut: (k) => tell('host:shortcut', k), releaseInput: (sid) => tell('host:release-input', sid),
  setClipboard: (t) => tell('host:set-clipboard', t), setImage: (d) => tell('host:set-image', d), hide: (v) => tell('host:hide', v), macs: () => call('host:macs'), wake: (m) => tell('host:wake', m),
  key: () => call('host:key'), alive: () => tell('host:alive'), capture: (v, fps) => tell('host:capture', v, fps), drawn: () => tell('host:drawn'),
  fs: {
    list: (p) => call('fs:list', p), openRead: (p) => call('fs:open-read', p), read: (h) => call('fs:read', h),
    openWrite: (d, n, s) => call('fs:open-write', d, n, s), write: (h, d) => call('fs:write', h, d), close: (h, c) => call('fs:close', h, c),
  },
};
if (role === 'app') desk.app = {
  state: () => call('app:state'), onState: (fn) => on('app:state', fn), update: (s) => call('app:update', s), setServer: (u) => call('app:set-server', u), setLogin: (t, u) => call('app:set-login', t, u),
  setPermanent: (p) => call('app:set-permanent', p), checkUpdate: () => call('app:check-update'), installUpdate: () => tell('app:install-update'), setUnattended: (p) => call('app:set-unattended', p), rotate: () => tell('app:rotate'), kick: (s) => tell('app:kick', s), untrust: (p) => tell('app:untrust', p),
  logs: () => call('app:logs'), exportDiag: () => call('app:export-diag'), openViewer: (id, p, t) => tell('app:open-viewer', id, p, t), relaunchElevated: () => tell('app:elevate'),
};
if (role === 'viewer') desk.viewer = {
  ports: ports('viewer'),
  launch: () => call('viewer:launch'), setTitle: (t) => tell('viewer:title', t), readClipboard: () => call('viewer:read-clipboard'),
  writeClipboard: (t) => tell('viewer:write-clipboard', t), onClipboard: (fn) => on('viewer:clipboard', fn),
  readImage: () => call('viewer:read-image'), writeImage: (d) => tell('viewer:write-image', d), onImage: (fn) => on('viewer:image', fn),
};
if (role === 'bar') desk.bar = { onSessions: (fn) => on('bar:sessions', fn), kickAll: () => tell('bar:kick-all'), resize: (w, h) => tell('bar:resize', w, h) };
contextBridge.exposeInMainWorld('desk', desk);
