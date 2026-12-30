import { app, screen, shell } from 'electron';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { cpus, freemem, homedir, networkInterfaces, release, totalmem, version } from 'node:os';
import { join } from 'node:path';
import type { AppState, LogEntry } from '../shared/desk.ts';
import { scrub } from '../shared/scrub.ts';

const LIMIT = 512 * 1024, KEEP = 4000;
const two = (n: number) => String(n).padStart(2, '0');
const stamp = (t = new Date()) => `${two(t.getMonth() + 1)}-${two(t.getDate())} ${two(t.getHours())}:${two(t.getMinutes())}:${two(t.getSeconds())}`;
const yes = (v: unknown) => (v ? '是' : '否');
const within = <T>(p: Promise<T>, ms: number, other: T): Promise<T> => Promise.race([p.catch(() => other), new Promise<T>((r) => setTimeout(() => r(other), ms))]);
/** Errors only by their message; other objects could hold anything. */
const say = (v: unknown): string => (v instanceof Error ? `${v.name}: ${v.message}` : typeof v === 'object' && v ? '[对象]' : String(v));

/** Keeps a short running record of what happens, already cleaned when it is written, and turns it into a report on request. */
export class Diag {
  #file: string | null; #mem: string[] = []; #hide = new Map<string, string>([[homedir(), '[用户目录]']]);
  #last = ''; #same = 0; #minute = 0; #count = 0;

  /** `keep`: also on disk, so that a restart does not lose what led to it. */
  constructor(keep: boolean) {
    this.#file = keep ? join(app.getPath('userData'), 'diagnostic.log') : null;
    for (const k of ['error', 'warn'] as const) { const out = console[k].bind(console); console[k] = (...a: unknown[]) => { out(...a); this.note('程序', a.map(say).join(' ')); }; }
    process.on('uncaughtExceptionMonitor', (e) => this.note('程序', `崩溃 ${say(e)}`));
    app.on('child-process-gone', (_e, d) => this.note('程序', `子进程退出 ${d.type} ${d.reason} ${d.exitCode}`));
  }

  /** From now on this value never appears in the record or the report. */
  hide(value: string | null | undefined, by = '[已去除]'): void {
    if (!value || value.length < 3) return;
    this.#hide.delete(value); this.#hide.set(value, by);
    if (this.#hide.size > 200) for (const [k, v] of this.#hide) if (v === '[已去除]') { this.#hide.delete(k); break; }
  }

  note(who: string, text: string): void {
    const s = `${who} ${scrub(text, this.#hide)}`;
    if (s === this.#last) { this.#same++; return; }
    const m = Math.floor(Date.now() / 60_000);
    if (m !== this.#minute) { this.#minute = m; this.#count = 0; }
    if (++this.#count > 300) return; // something goes round in circles; the first 300 lines tell enough
    if (this.#same) this.#put(`（上一条又出现 ${this.#same} 次）`);
    this.#same = 0; this.#last = s;
    this.#put(s);
  }
  #put(s: string): void {
    const line = `${stamp()} ${s}`;
    if (!this.#file) { this.#mem.push(line); if (this.#mem.length > KEEP) this.#mem.shift(); return; }
    try {
      mkdirSync(app.getPath('userData'), { recursive: true });
      if (existsSync(this.#file) && statSync(this.#file).size > LIMIT) renameSync(this.#file, this.#file + '.1');
      appendFileSync(this.#file, line + '\n', { mode: 0o600 });
    } catch {}
  }
  #lines(): string[] {
    if (!this.#file) return this.#mem;
    const read = (f: string) => { try { return readFileSync(f, 'utf8').split('\n'); } catch { return []; } };
    return [...read(this.#file + '.1'), ...read(this.#file)].filter(Boolean).slice(-KEEP);
  }

  async #graphics(): Promise<string[]> {
    const g = await within(app.getGPUInfo('complete') as Promise<any>, 4000, null), f = app.getGPUFeatureStatus() as any;
    return [
      ...(g?.gpuDevice ?? []).map((d: any) => `显卡 ${Number(d.vendorId).toString(16)}:${Number(d.deviceId).toString(16)} 驱动 ${d.driverVersion || '?'}${d.active ? '（在用）' : ''}`),
      `渲染 ${g?.auxAttributes?.glRenderer ?? '未知'}`, `合成 ${f.gpu_compositing}，视频编码 ${f.video_encode}，视频解码 ${f.video_decode}`,
    ];
  }
  /** What the Windows service wrote about itself; it keeps its own log because it runs under another account. */
  #serviceLog(): Promise<string[]> {
    if (process.platform !== 'win32') return Promise.resolve([]);
    const cmd = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-WinEvent -FilterHashtable @{LogName='Application';ProviderName='SuiDesk'} -MaxEvents 40 -ErrorAction SilentlyContinue | ForEach-Object { $_.TimeCreated.ToString('MM-dd HH:mm:ss') + ' ' + ($_.Message -replace '\\s+',' ') }";
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k]; // set by PowerShell 7, breaks this one
    return new Promise((res) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { env, windowsHide: true, timeout: 8000, maxBuffer: 1 << 20 }, (_e, out) => res(String(out ?? '').split(/\r?\n/).filter(Boolean).reverse())));
  }

  async text(s: AppState, logs: LogEntry[], extra: { machineService: string; secure: boolean; builtIn: boolean }): Promise<string> {
    const c = s.settings, [gpu, events] = await Promise.all([this.#graphics(), this.#serviceLog()]);
    const event = { connect: '连接', disconnect: '断开', denied: '已拒绝', failed: '验证失败' } as const;
    // File names are nobody else's business; how somebody got in is worth knowing.
    const detail = (d = '') => (/^(临时密码|永久密码|受信任设备|断线重连|密码错误|尝试过多)/.test(d) ? d : d ? '文件传输' : '');
    // Settings are listed one by one: a new one, or the login next to them, does not get in by itself.
    const part = (title: string, l: string[]) => ['', `== ${title} ==`, ...(l.length ? l : ['无'])];
    const nets = Object.entries(networkInterfaces()).map(([n, l]) => `${n}: ${(l ?? []).filter((i) => !i.internal).map((i) => i.address).join(' ')}`).filter((l) => !/: $/.test(l));
    const out = [
      ...part('程序', [
        `随控 ${s.version} ${app.isPackaged ? (process.env.PORTABLE_EXECUTABLE_FILE ? '便携版' : s.service ? '安装版' : '安装版（没有连上系统服务）') : '开发版'}，已运行 ${Math.round(process.uptime() / 60)} 分钟`,
        `Electron ${process.versions.electron}，Chromium ${process.versions.chrome}`, `设备名称 ${c.deviceName}`,
      ]),
      ...part('系统', [
        `${version()} ${release()} ${process.arch}`, `处理器 ${cpus()[0]?.model.trim() ?? '?'} ×${cpus().length}`, `内存 可用 ${(freemem() / 2 ** 30).toFixed(1)} / ${(totalmem() / 2 ** 30).toFixed(1)} GB`,
        ...(process.env.SESSIONNAME ? [`Windows 会话 ${/^rdp/i.test(process.env.SESSIONNAME) ? '远程桌面' : '本机'}`] : []),
        ...screen.getAllDisplays().map((d) => `显示器 ${Math.round(d.size.width * d.scaleFactor)}×${Math.round(d.size.height * d.scaleFactor)} 缩放 ${Math.round(d.scaleFactor * 100)}% ${d.displayFrequency}Hz${d.id === screen.getPrimaryDisplay().id ? '（主）' : ''}`), ...gpu,
      ]),
      ...part('网络接口', nets),
      ...part('状态', [
        `服务器连接 ${s.link}，已登录 ${yes(c.token)}，服务器地址 ${extra.builtIn ? '内置' : '手动填写'}`, `正在被控 ${s.sessions.length} 个连接`,
        `系统服务 ${extra.machineService || '无'}，登录前可连接 ${yes(s.unattended)}，管理员权限 ${yes(s.elevated)}，锁屏或管理员弹窗 ${yes(extra.secure)}`,
        `更新 ${s.update.step} ${s.update.version ?? ''} ${s.update.error ?? ''}`, `已设永久密码 ${yes(s.hasPermanent)}，信任的设备 ${s.trusted.length} 台`,
      ]),
      ...part('设置', [
        `允许远程访问 ${yes(c.allowRemote)}，使用临时密码 ${yes(c.tempPassword)}，连接前确认 ${yes(c.confirm)}，本机优先 ${yes(c.localPriority)}`,
        `始终中转 ${yes(c.forceRelay)}，自动开放路由器端口 ${yes(c.upnp)}，开机启动 ${yes(c.autoStart)}，自动更新 ${yes(c.autoUpdate)}，允许隐藏屏幕 ${yes(c.allowHide)}`,
        `允许对方 操作 ${yes(c.perms.control)}，剪贴板 ${yes(c.perms.clipboard)}，文件 ${yes(c.perms.files)}，声音 ${yes(c.perms.audio)}`,
      ]),
      ...part('最近的连接（新的在前）', logs.slice(0, 60).map((l) => `${stamp(new Date(l.at))} ${event[l.event] ?? '?'} ${l.name ?? ''} ${l.ip ?? ''} ${detail(l.detail)}`)),
      ...part('系统服务日志', events), ...part('运行记录', this.#lines()),
    ];
    const t = new Date(), zone = -t.getTimezoneOffset() / 60;
    return ['随控诊断信息', `生成于 ${t.getFullYear()}-${stamp(t)}（UTC${zone < 0 ? '' : '+'}${zone}）`, '不含密码、密钥、服务器地址和传输的文件名；IP 地址和设备码只保留一部分。发出前可以先看一遍。', ...out.map((l) => l && scrub(l, this.#hide).trimEnd())].join('\r\n') + '\r\n';
  }

  /** Into the downloads folder, then shown there where that is safe. Returns the name of the file. */
  save(text: string): string {
    const t = new Date(), name = `随控诊断-${t.getFullYear()}${two(t.getMonth() + 1)}${two(t.getDate())}-${two(t.getHours())}${two(t.getMinutes())}${two(t.getSeconds())}.txt`;
    const dir = app.getPath('downloads'), path = join(dir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, '\ufeff' + text, { mode: 0o600 });
    // On Linux this waits for a program outside, and without a file manager it waits forever, with the whole app standing still.
    if (process.platform !== 'linux') shell.showItemInFolder(path);
    return name;
  }
}
