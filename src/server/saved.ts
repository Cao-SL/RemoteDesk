import { writeTwice } from '../shared/safefile.ts';

const RETRY_MS = 10_000;

/**
 * Data that lives in memory and is mirrored to a file. When the disk is full or broken the service goes on with what it has in
 * memory and keeps trying, instead of ending and taking everybody's connection with it.
 */
export class Saved {
  #file: string; #text: () => string; #log: (m: string) => void; #retry: number;
  #timer?: NodeJS.Timeout; #due = Infinity; #failing = false;
  constructor(file: string, text: () => string, log: (m: string) => void = () => {}, retry = RETRY_MS) { this.#file = file; this.#text = text; this.#log = log; this.#retry = retry; }

  soon(ms: number): void {
    const due = Date.now() + ms;
    if (due >= this.#due) return;
    clearTimeout(this.#timer);
    this.#due = due;
    this.#timer = setTimeout(() => this.flush(), ms).unref();
  }
  /** False when it could not be written; it is tried again by itself. */
  flush(): boolean {
    clearTimeout(this.#timer); this.#timer = undefined; this.#due = Infinity;
    try { writeTwice(this.#file, this.#text()); }
    catch (e) {
      if (!this.#failing) this.#log(`数据没有写入磁盘，服务继续运行并会重试: ${(e as Error).message}`);
      this.#failing = true; this.soon(this.#retry);
      return false;
    }
    if (this.#failing) { this.#failing = false; this.#log('数据已重新写入磁盘'); }
    return true;
  }
}
