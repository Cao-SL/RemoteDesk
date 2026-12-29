import { app, net } from 'electron';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import type { UpdateState } from '../shared/desk.ts';
import { newer, openRelease } from '../shared/update.ts';
import type { Release, SignedRelease } from '../shared/update.ts';

declare const __UPDATE_KEY__: string;
const EVERY = 6 * 3600_000;

/** Looks for a newer version on our own server and fetches it. Installing is up to the caller, and the Windows service checks everything once more. */
export class Updater {
  state: UpdateState = { step: 'none' };
  onChange: () => void = () => {};
  #from: () => { server: string; token: string }; #can: () => boolean; #busy = false; #ready: { signed: SignedRelease; file: string } | null = null;
  #dir = join(app.getPath('userData'), 'update');

  /** `can`: whether this copy can install updates at all; otherwise it only tells about them. */
  constructor(from: () => { server: string; token: string }, can: () => boolean) { this.#from = from; this.#can = can; }
  start(): void { setTimeout(() => void this.check(), 90_000 + Math.random() * 300_000); setInterval(() => void this.check(), EVERY); }
  #set(s: UpdateState): void { this.state = s; this.onChange(); }

  async check(): Promise<void> {
    const { server, token } = this.#from();
    if (this.#busy || !server || !token || this.state.step === 'installing') return;
    this.#busy = true;
    const get = (p: string, h: Record<string, string> = {}) => net.fetch(`${server}/update/${p}`, { headers: { Authorization: `Bearer ${token}`, ...h }, cache: 'no-store', redirect: 'error' });
    try {
      const r = await get('win.json');
      if (r.status === 404) { this.#set({ step: 'none', checked: Date.now() }); return; }
      if (!r.ok) throw new Error(`服务器返回 ${r.status}`);
      const signed = JSON.parse((await r.text()).slice(0, 5000)) as SignedRelease, rel = await openRelease(signed, __UPDATE_KEY__);
      if (!newer(rel.version, app.getVersion())) { this.#set({ step: 'none', checked: Date.now() }); return; }
      if (!this.#can()) { this.#set({ step: 'available', version: rel.version }); return; }
      const file = await this.#fetch(rel, get);
      this.#ready = { signed, file };
      this.#set({ step: 'ready', version: rel.version });
    } catch (e) { console.error('update', e); this.#set({ step: 'failed', error: (e as Error).message, checked: Date.now() }); }
    finally { this.#busy = false; }
  }

  async #fetch(rel: Release, get: (p: string, h?: Record<string, string>) => Promise<Response>): Promise<string> {
    mkdirSync(this.#dir, { recursive: true });
    const file = join(this.#dir, rel.file), part = file + '.part';
    for (const f of readdirSync(this.#dir)) if (!f.startsWith(rel.file)) rmSync(join(this.#dir, f), { force: true });
    if (existsSync(file) && await hash(file) === rel.sha256) return file;
    for (let tries = 0; tries < 20; tries++) {
      let have = existsSync(part) ? statSync(part).size : 0;
      if (have > rel.size) { rmSync(part); have = 0; }
      if (have < rel.size) {
        this.#set({ step: 'downloading', version: rel.version, progress: have / rel.size });
        try {
          const r = await get(rel.file, have ? { Range: `bytes=${have}-` } : {});
          if (!r.ok || !r.body) throw new Error(`服务器返回 ${r.status}`);
          if (r.status !== 206) have = 0;
          let last = 0;
          const body = Readable.fromWeb(r.body as any);
          body.on('data', (d: Buffer) => { have += d.length; if (have > rel.size) body.destroy(new Error('文件过大')); if (Date.now() - last > 1000) { last = Date.now(); this.#set({ step: 'downloading', version: rel.version, progress: have / rel.size }); } });
          await pipeline(body, createWriteStream(part, { flags: r.status === 206 ? 'a' : 'w' }));
        } catch (e) { // long lines break; carry on where it stopped
          if (tries === 19) throw e;
          await new Promise((r) => setTimeout(r, Math.min(60_000, 2000 * 2 ** tries)));
          continue;
        }
      }
      if (statSync(part).size < rel.size) continue;
      if (await hash(part) === rel.sha256) { renameSync(part, file); return file; }
      rmSync(part);
    }
    throw new Error('下载的文件不完整');
  }

  /** Hands the package to the service, which closes this program and brings it back afterwards. */
  install(run: (s: SignedRelease, file: string) => void): void {
    if (this.state.step !== 'ready' || !this.#ready) return;
    this.#set({ step: 'installing', version: this.state.version });
    run(this.#ready.signed, this.#ready.file);
  }
  failed(why: string): void { this.#ready = null; this.#set({ step: 'failed', error: why, checked: Date.now() }); }
}
async function hash(file: string): Promise<string> { const h = createHash('sha256'); for await (const d of createReadStream(file)) h.update(d); return h.digest('hex'); }
