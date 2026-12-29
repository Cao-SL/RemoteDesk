// Stand-in for ViewerSession: no sockets, no WebRTC. Records commands and plays a canvas as the remote screen.
import type { HostInfo, InputMsg } from '../../src/shared/protocol.ts';
const log: any[] = ((window as any).LOG = []);
export class ViewerSession {
  phase = 'connecting'; host: HostInfo | null = null; ev: any; o: any;
  constructor(o: any, ev: any) { this.o = o; this.ev = ev; (window as any).SES = this; }
  get canControl() { return this.phase === 'connected'; }
  async start() {
    if (!this.o.password) { this.phase = 'failed'; this.ev.phase('failed', 'need-password'); return; }
    this.ev.phase('connecting');
    const c = document.createElement('canvas'); c.width = 1920; c.height = 1080; const x = c.getContext('2d')!;
    const paint = () => { x.fillStyle = '#24506b'; x.fillRect(0, 0, 1920, 1080); x.fillStyle = '#f4f4f0'; x.fillRect(260, 140, 1200, 720); x.fillStyle = '#d8dcd8'; x.fillRect(260, 140, 1200, 44); x.fillStyle = '#222'; x.font = '30px sans-serif'; x.fillText('远程画面（模拟）', 290, 173); x.fillText('季度报告.docx', 300, 260); x.fillStyle = '#16323f'; x.fillRect(0, 1030, 1920, 50); };
    paint(); setInterval(paint, 200);
    this.ev.stream((c as any).captureStream(10));
    this.host = { name: '办公室台式机', platform: 'win32', display: '1', elevated: false, hide: true, perms: { control: true, clipboard: true, files: true, audio: true }, displays: [{ id: '1', name: '显示器 1', width: 1920, height: 1080, primary: true }, { id: '2', name: '显示器 2', width: 2560, height: 1440, primary: false }] };
    this.phase = 'connected'; this.ev.host(this.host); this.ev.phase('connected');
    this.ev.stats({ rtt: 42, fps: 58, kbps: 6400, loss: 0.002, width: 1920, height: 1080, codec: 'H264', route: 'p2p', proto: 'udp', hardware: true });
    const now = Date.now();
    this.ev.files({ transfers: [{ id: 1, name: '合同终稿.pdf', dir: 'up', size: 5e6, done: 3.1e6, state: 'run' }, { id: 2, name: '照片.zip', dir: 'down', size: 9e7, done: 9e7, state: 'ok' }], onChange() {}, upload() {}, download() {}, cancel() {},
      list: async (p: string) => p ? { path: 'C:\\Users\\me\\Documents', parent: 'C:\\Users\\me', entries: [{ n: '项目资料', d: true, s: 0, m: now }, { n: '季度报告.docx', d: false, s: 482133, m: now }] } : { path: '', parent: null, entries: ['C:\\Users\\me\\Desktop', 'C:\\Users\\me\\Downloads', 'C:\\'].map((n) => ({ n, d: true, s: 0, m: 0 })) } });
  }
  retryWith(p: string) { this.o.password = p; void this.start(); }
  input(m: InputMsg) { if (this.canControl) log.push(m); }
  move(x: number, y: number) { log.push({ t: 'm', x, y }); }
  setView(...a: any[]) { log.push({ t: 'view', a }); }
  setDisplay(id: string) { log.push({ t: 'display', id }); }
  setAudio(on: boolean) { log.push({ t: 'audio', on }); }
  shortcut(k: string) { log.push({ t: 'shortcut', k }); }
  async sendImage(d: Uint8Array) { log.push({ t: 'image', n: d.length }); return true; }
  setHide(on: boolean) { log.push({ t: 'hide', on }); this.ev.hidden(on); }
  sendClipboard(text: string) { log.push({ t: 'clip', text }); }
  async requestTrust() { log.push({ t: 'trust' }); this.ev.trusted('PUB'); }
  close() { this.phase = 'ended'; }
}
