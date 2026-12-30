import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditEntry } from '../shared/account.ts';

const MAX_BYTES = 4 << 20, KEEP = 10_000, PAGE = 50;
type Stored = AuditEntry & { /** Done by the administrator or on the server itself. */ a?: 1 };

/**
 * Who changed what about accounts and devices. One line per entry, only ever added to; nothing on the website can change or
 * delete it. The file is read when somebody asks, because `--setup-link` and `--restore` add to it from another process.
 */
export class Audit {
  static FILE = 'audit.jsonl';
  #file: string; #last = 0; #now: () => number; #max: number; #keep: number;
  constructor(dir: string, now: () => number = Date.now, max = MAX_BYTES, keep = KEEP) { this.#file = join(dir, Audit.FILE); this.#now = now; this.#max = max; this.#keep = keep; }

  /** Throws when it cannot be written. */
  add(e: Omit<AuditEntry, 'at'>, admin: boolean): void {
    if (!this.#last) this.#last = this.#read().at(-1)?.at ?? 0;
    this.#last = Math.max(this.#now(), this.#last + 1); // the time also tells entries apart
    appendFileSync(this.#file, JSON.stringify({ at: this.#last, ...e, ...(admin ? { a: 1 } : {}) } satisfies Stored) + '\n', { mode: 0o600 });
    if (statSync(this.#file).size > this.#max) this.#trim();
  }

  #read(): Stored[] {
    if (!existsSync(this.#file)) return [];
    return readFileSync(this.#file, 'utf8').split('\n').flatMap((l) => { try { const e = l && JSON.parse(l); return e && typeof e.at === 'number' ? [e as Stored] : []; } catch { return []; } }); // a crash may leave half a line
  }
  /** Customers' own entries go first, so nobody can push the administrator's out by causing many. */
  #trim(): void {
    const all = this.#read(), admin = all.filter((e) => e.a).slice(-this.#keep), rest = this.#keep - admin.length, own = all.filter((e) => !e.a);
    const l = [...admin, ...(rest > 0 ? own.slice(-rest) : [])].sort((a, b) => a.at - b.at);
    writeFileSync(this.#file + '.tmp', l.map((e) => JSON.stringify(e) + '\n').join(''), { mode: 0o600 });
    renameSync(this.#file + '.tmp', this.#file);
  }

  /** Newest first, older than `before`. */
  list(before: unknown, find: unknown): { list: AuditEntry[]; more: boolean } {
    const q = String(find ?? '').trim().toLowerCase().slice(0, 80), b = typeof before === 'number' && before > 0 ? before : Infinity;
    const l = this.#read().filter((e) => e.at < b && (!q || [e.who, e.target, e.item, e.ip, e.device].some((x) => x?.toLowerCase().includes(q)))).sort((x, y) => y.at - x.at);
    return { list: l.slice(0, PAGE).map(({ a: _a, ...e }) => e), more: l.length > PAGE };
  }
}
