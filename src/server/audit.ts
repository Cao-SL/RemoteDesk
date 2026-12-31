import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditEntry } from '../shared/account.ts';
import { writeSafe } from '../shared/safefile.ts';

const MAX_BYTES = 4 << 20, KEEP = 10_000, PAGE = 50;
type Stored = AuditEntry & { /** Done by the administrator or on the server itself. */ a?: 1 };

/**
 * Who changed what about accounts and devices. One line per entry, only ever added to; nothing on the website can change or
 * delete it. The file is read when somebody asks, because `--setup-link` and `--restore` add to it from another process.
 */
export class Audit {
  static FILE = 'audit.jsonl';
  #file: string; #last = 0; #torn = true; #now: () => number; #max: number; #keep: number;
  constructor(dir: string, now: () => number = Date.now, max = MAX_BYTES, keep = KEEP) { this.#file = join(dir, Audit.FILE); this.#now = now; this.#max = max; this.#keep = keep; }

  /** Throws when it cannot be written. */
  add(e: Omit<AuditEntry, 'at'>, admin: boolean): void {
    if (!this.#last) this.#last = this.#read().at(-1)?.at ?? 0;
    this.#last = Math.max(this.#now(), this.#last + 1); // the time also tells entries apart
    // A crash or a full disk may have left half a line, which must not swallow this one too.
    const gap = this.#torn && existsSync(this.#file) ? '\n' : '';
    this.#torn = true;
    appendFileSync(this.#file, gap + JSON.stringify({ at: this.#last, ...e, ...(admin ? { a: 1 } : {}) } satisfies Stored) + '\n', { mode: 0o600 });
    this.#torn = false;
    if (statSync(this.#file).size > this.#max) this.#trim();
  }

  #read(): Stored[] {
    if (!existsSync(this.#file)) return [];
    return readFileSync(this.#file, 'utf8').split('\n').flatMap((l) => { try { const e = l && JSON.parse(l); return e && typeof e.at === 'number' ? [e as Stored] : []; } catch { return []; } }); // a crash may leave half a line
  }
  /** What strangers can cause goes first, then what customers did themselves, so nobody can push the administrator's entries out. */
  #trim(): void {
    const last = (l: Stored[], n: number) => (n > 0 ? l.slice(-n) : []), all = this.#read(), failed = all.filter((e) => e.op === 'login-failed');
    const admin = last(all.filter((e) => e.a), this.#keep), some = Math.min(failed.length, Math.floor(this.#keep / 10));
    const own = last(all.filter((e) => !e.a && e.op !== 'login-failed'), this.#keep - admin.length - some);
    const l = [...admin, ...own, ...last(failed, this.#keep - admin.length - own.length)].sort((a, b) => a.at - b.at);
    writeSafe(this.#file, l.map((e) => JSON.stringify(e) + '\n').join(''));
  }

  /** Failed sign-ins since then, oldest first. */
  failed(since: number): AuditEntry[] { return this.#read().filter((e) => e.op === 'login-failed' && e.at >= since); }

  /** Newest first, older than `before`. */
  list(before: unknown, find: unknown, failed: unknown = false): { list: AuditEntry[]; more: boolean } {
    const q = String(find ?? '').trim().toLowerCase().slice(0, 80), b = typeof before === 'number' && before > 0 ? before : Infinity;
    const l = this.#read().filter((e) => e.at < b && (failed !== true || e.op === 'login-failed') && (!q || [e.who, e.target, e.item, e.ip, e.device].some((x) => x?.toLowerCase().includes(q)))).sort((x, y) => y.at - x.at);
    return { list: l.slice(0, PAGE).map(({ a: _a, ...e }) => e), more: l.length > PAGE };
  }
}
