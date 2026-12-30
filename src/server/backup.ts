import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Audit } from './audit.ts';

const FILES = ['accounts.json', 'devices.json', 'turn-secret'];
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
  /** Time of the newest usable copy, 0 if there is none. */
  last(): number {
    const f = this.list().at(-1);
    if (!f) return 0;
    try { return parse(readFileSync(join(this.#dir, f), 'utf8')).at; } catch { return 0; }
  }
  save(now = Date.now(), exact = false): string {
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const iso = new Date(now).toISOString(), name = `suidesk-${iso.slice(0, 10)}${exact ? '-' + iso.slice(11, 19).replaceAll(':', '') : ''}.json`, to = join(this.#dir, name);
    writeFileSync(to + '.tmp', this.text(now), { mode: 0o600 });
    renameSync(to + '.tmp', to);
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
    const file = which === 'latest' ? this.list().at(-1) && join(this.#dir, this.list().at(-1)!) : resolve(which);
    if (!file || !existsSync(file)) throw new Error('没有找到备份文件');
    const s = parse(readFileSync(file, 'utf8'));
    if (FILES.some((f) => existsSync(join(this.#data, f)))) this.save(Date.now(), true);
    // The record of what was done goes on; the older copy is only of use when there is none.
    for (const f of existsSync(join(this.#data, Audit.FILE)) ? FILES : [...FILES, Audit.FILE]) if (typeof s.files[f] === 'string') { writeFileSync(join(this.#data, f + '.tmp'), s.files[f], { mode: 0o600 }); renameSync(join(this.#data, f + '.tmp'), join(this.#data, f)); }
    return file;
  }
}
function parse(raw: string): Snapshot {
  const s = JSON.parse(raw) as Snapshot;
  if (s?.suidesk !== 1 || typeof s.files?.['accounts.json'] !== 'string') throw new Error('不是有效的备份文件');
  JSON.parse(s.files['accounts.json']);
  return s;
}
