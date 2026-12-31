import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readEither, writeSafe, writeTwice } from '../shared/safefile.ts';
import { Audit } from './audit.ts';

const FILES = ['accounts.json', 'devices.json', 'turn-secret'];
/** What a file must look like to be of use. The service would not start with anything else. */
const READ: Record<string, (text: string) => unknown> = {
  'accounts.json': (t) => { const j = JSON.parse(t); if (!Array.isArray(j?.users) || !Array.isArray(j.devices)) throw new Error('accounts'); return j; },
  'devices.json': (t) => { const j = JSON.parse(t); if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('devices'); return j; },
};
const NAME = /^suidesk-\d{4}-\d\d-\d\d(-\d{6})?\.json$/;
const KEEP = 30, DAY = 86_400_000;
interface Snapshot { suidesk: 1; at: number; files: Record<string, string> }

/** One file per day with everything needed to bring the service back. Contains password hashes, so it is as private as the data itself. */
export class Backups {
  #data: string; #dir: string; #flush: () => void;
  constructor(data: string, dir: string, flush: () => void) { this.#data = data; this.#dir = dir; this.#flush = flush; }

  text(now = Date.now()): string {
    this.#flush();
    const files: Record<string, string> = {};
    for (const f of [...FILES, Audit.FILE]) if (existsSync(join(this.#data, f))) files[f] = readFileSync(join(this.#data, f), 'utf8');
    return JSON.stringify({ suidesk: 1, at: now, files } satisfies Snapshot);
  }
  list(): string[] { return existsSync(this.#dir) ? readdirSync(this.#dir).filter((f) => NAME.test(f)).sort() : []; }
  #newest(): { file: string; s: Snapshot } | null {
    for (const f of this.list().reverse()) try { return { file: join(this.#dir, f), s: parse(readFileSync(join(this.#dir, f), 'utf8')) }; } catch { /* an older one, then */ }
    return null;
  }
  /** Time of the newest usable copy, 0 if there is none. */
  last(): number { return this.#newest()?.s.at ?? 0; }

  /**
   * Before anything is read at start: a damaged file is replaced by its second copy or, failing that, by the newest daily backup.
   * The damaged one is kept next to it. Returns what was done; throws when nothing usable is left, rather than starting empty.
   */
  repair(): { file: string; from: string }[] {
    const done: { file: string; from: string }[] = [];
    for (const [name, read] of Object.entries(READ)) {
      const file = join(this.#data, name), good = readEither(file, read);
      if (good?.from === file || (!existsSync(file) && !existsSync(file + '.bak'))) continue;
      const old = good ? null : this.#newest(), text = good ? readFileSync(good.from, 'utf8') : old?.s.files[name];
      if (text === undefined) throw new Error(`${file} 已损坏，也没有可用的备份`);
      read(text);
      if (existsSync(file)) copyFileSync(file, file + '.damaged');
      writeTwice(file, text);
      done.push({ file: name, from: good?.from ?? old!.file });
    }
    return done;
  }
  save(now = Date.now(), exact = false): string {
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const iso = new Date(now).toISOString(), name = `suidesk-${iso.slice(0, 10)}${exact ? '-' + iso.slice(11, 19).replaceAll(':', '') : ''}.json`, to = join(this.#dir, name);
    writeSafe(to, this.text(now));
    for (const old of this.list().slice(0, -KEEP)) if (old !== name) rmSync(join(this.#dir, old));
    return name;
  }
  start(log: (m: string) => void): void {
    const tick = () => {
      if (Date.now() - this.last() < DAY - 3600_000) return;
      try { log(`已备份账号数据: ${this.save()}`); } catch (e) { log(`备份失败: ${(e as Error).message}`); }
    };
    setTimeout(tick, 60_000).unref();
    setInterval(tick, 3600_000).unref();
  }
  /** Run while the server is stopped. What is there now is saved first, so a wrong choice can be undone. */
  restore(which: string): string {
    const file = which === 'latest' ? this.#newest()?.file : resolve(which);
    if (!file || !existsSync(file)) throw new Error('没有找到备份文件');
    const s = parse(readFileSync(file, 'utf8'));
    if (FILES.some((f) => existsSync(join(this.#data, f)))) this.save(Date.now(), true);
    // The record of what was done goes on; the older copy is only of use when there is none.
    for (const f of existsSync(join(this.#data, Audit.FILE)) ? FILES : [...FILES, Audit.FILE]) if (typeof s.files[f] === 'string') (f in READ ? writeTwice : writeSafe)(join(this.#data, f), s.files[f]);
    return file;
  }
}
function parse(raw: string): Snapshot {
  const s = JSON.parse(raw) as Snapshot;
  if (s?.suidesk !== 1 || typeof s.files?.['accounts.json'] !== 'string') throw new Error('不是有效的备份文件');
  READ['accounts.json'](s.files['accounts.json']);
  return s;
}
