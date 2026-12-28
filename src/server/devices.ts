import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomInt } from 'node:crypto';
import { ID_RE } from '../shared/protocol.ts';

/** Device ID <-> public key. IDs are only handed to whoever proves possession of the key. */
export class DeviceStore {
  #file: string;
  #byPub = new Map<string, { id: string; seen: number }>();
  #ids = new Set<string>();
  #timer?: NodeJS.Timeout;

  constructor(file: string) {
    this.#file = file;
    mkdirSync(dirname(file), { recursive: true });
    let raw: string;
    try { raw = readFileSync(file, 'utf8'); } catch (e: any) { if (e.code === 'ENOENT') return; throw e; }
    const stale = Date.now() - 400 * 86_400_000;
    for (const [pub, v] of Object.entries(JSON.parse(raw) as Record<string, { id: string; seen: number }>)) {
      if (!ID_RE.test(v.id) || v.seen < stale) continue;
      this.#byPub.set(pub, v); this.#ids.add(v.id);
    }
  }
  has(pub: string): boolean { return this.#byPub.has(pub); }
  touch(pub: string): string {
    let d = this.#byPub.get(pub);
    if (!d) {
      let id: string;
      do id = String(randomInt(100_000_000, 1_000_000_000)); while (this.#ids.has(id));
      d = { id, seen: 0 };
      this.#byPub.set(pub, d); this.#ids.add(id);
    }
    d.seen = Date.now();
    this.#timer ??= setTimeout(() => this.flush(), 2000);
    return d.id;
  }
  flush(): void {
    clearTimeout(this.#timer); this.#timer = undefined;
    writeFileSync(this.#file + '.tmp', JSON.stringify(Object.fromEntries(this.#byPub)), { mode: 0o600 });
    renameSync(this.#file + '.tmp', this.#file);
  }
}
