import type { AuditEntry, FailReason } from '../shared/account.ts';
import type { Audit } from './audit.ts';
import { ipBucket } from './limits.ts';

const WINDOW = 10 * 60_000, OPEN = 100, HOUR = 3600_000;
type Try = Pick<AuditEntry, 'target' | 'ip' | 'device'> & { reason: FailReason };

/**
 * Failed sign-ins for the administrator's record. The first one of a kind is written at once; the ones that follow within ten
 * minutes are only counted and become a single second entry, so guessing cannot fill the disk or bury everything else.
 */
export class Failures {
  #open = new Map<string, { t: Try; more: number; timer: NodeJS.Timeout }>();
  /** How many per minute, for the last day. */
  #day: { at: number; n: number }[] = [];
  #audit: Audit | undefined; #log: (m: string) => void; #now: () => number;

  constructor(audit: Audit | undefined, log: (m: string) => void, now: () => number = Date.now) {
    this.#audit = audit; this.#log = log; this.#now = now;
    for (const e of audit?.failed(now() - 24 * HOUR) ?? []) this.#count(e.at, e.more ?? 1);
  }

  #count(at: number, n: number): void {
    const last = this.#day.at(-1);
    if (last && at - last.at < 60_000) last.n += n; else this.#day.push({ at, n });
  }
  /** Within the last 24 hours. */
  get recent(): number {
    const since = this.#now() - 24 * HOUR;
    while (this.#day.length && this.#day[0].at < since) this.#day.shift();
    return this.#day.reduce((n, d) => n + d.n, 0);
  }

  add(t: Try): void {
    this.#count(this.#now(), 1);
    let key = `${t.reason}|${t.target ?? ''}|${ipBucket(t.ip ?? '')}`;
    // From very many addresses at once: no longer one by one.
    if (!this.#open.has(key) && this.#open.size >= OPEN) { key = 'many'; t = { reason: 'many' }; }
    const o = this.#open.get(key);
    if (o) { o.more++; return; }
    this.#write(t);
    this.#open.set(key, { t, more: 0, timer: setTimeout(() => this.#close(key), WINDOW).unref() });
  }
  #close(key: string): void {
    const o = this.#open.get(key);
    if (!o) return;
    this.#open.delete(key); clearTimeout(o.timer);
    if (o.more) this.#write({ ...o.t, more: o.more });
  }
  /** Before the service ends. */
  flush(): void { for (const k of [...this.#open.keys()]) this.#close(k); }

  #write(t: Try & { more?: number }): void {
    try { this.#audit?.add({ op: 'login-failed', who: '', ...t }, false); }
    catch (e) { this.#log(`登录失败的记录没有写入: ${(e as Error).message}`); }
  }
}
