import { clipboard, ClipboardItem } from 'electron';
import { createHash } from 'node:crypto';
import koffi from 'koffi';
import { MAX_CLIP } from '../shared/protocol.ts';

const MAX_IMAGE = 20 << 20;
type Bytes = Uint8Array<ArrayBuffer>;

/** The system clipboard: tells about new text and pictures, but not about what we put there ourselves. */
export class Clip {
  /** Counts changes, so nothing has to be read while nothing happened. Windows only. */
  #count: () => number | null = () => null;
  #seen: number | null = null; #armed = false; #text = ''; #own = ''; #img = ''; #turn = 0; #busy = false;
  #cache: { n: number; d: Bytes; h: string } | null = null;

  constructor() {
    if (process.platform === 'win32') try { const f = koffi.load('user32.dll').func('uint32 __stdcall GetClipboardSequenceNumber()'); this.#count = () => f() || null; } catch (e) { console.error('clipboard', e); }
  }
  async text(): Promise<string> { return (await clipboard.readText().catch(() => '')).slice(0, MAX_CLIP); }
  async setText(t: string): Promise<void> { this.#text = t; this.#img = ''; await clipboard.writeText(t).catch(() => {}); }
  async setImage(d: Bytes): Promise<void> {
    this.#text = '';
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([d], { type: 'image/png' }) })]);
    // The system stores it in its own way, so remember what reading it back gives.
    this.#own = this.#img = (await this.#read())?.h ?? '';
  }
  /** Picture on the clipboard, unless it came from the other computer or there is text as well. */
  async image(): Promise<Bytes | null> { const i = await this.#read(); return i && i.h !== this.#own ? i.d : null; }

  async #read(): Promise<{ n: number; d: Bytes; h: string } | null> {
    const n = this.#count();
    if (n !== null && this.#cache?.n === n) return this.#cache;
    this.#cache = null;
    try {
      if (!(await clipboard.has('image/png'))) return null;
      const it = (await clipboard.read()).find((x) => x.types.includes('image/png'));
      if (!it) return null;
      const d = new Uint8Array(await (await it.getType('image/png') as Blob).arrayBuffer());
      if (!d.length || d.length > MAX_IMAGE) return null;
      return this.#cache = { n: n ?? -1, d, h: createHash('sha256').update(d).digest('hex') };
    } catch (e) { console.error('clipboard', e); return null; }
  }

  idle(): void { this.#armed = false; this.#cache = null; }
  /** The first look after an idle period only sets the baseline: old clipboard contents are not shared. */
  async poll(onText: (t: string) => void, onImage: (d: Bytes) => void): Promise<void> {
    const n = this.#count();
    if (this.#busy || (this.#armed && n !== null && n === this.#seen)) return;
    this.#busy = true;
    try {
      const first = !this.#armed, t = await clipboard.readText().catch(() => '');
      if (t) {
        this.#img = '';
        if (t !== this.#text && t.length <= MAX_CLIP) { this.#text = t; if (!first) onText(t); }
      } else if (n !== null || first || ++this.#turn % 4 === 0) { // without a counter every look costs a full read
        this.#text = '';
        const i = await this.#read();
        if (i && i.h !== this.#img) { this.#img = i.h; if (!first && i.h !== this.#own) onImage(i.d); }
      }
      this.#seen = n; this.#armed = true;
    } finally { this.#busy = false; }
  }
}
