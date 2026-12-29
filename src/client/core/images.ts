/** Clipboard pictures between the two computers, on a channel of their own so text, input and files never wait for them. */
export const MAX_IMAGE = 20 << 20;
const CHUNK = 64 * 1024, MAX_PIXELS = 50e6;

type Bytes = Uint8Array<ArrayBuffer>;
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const digest = async (d: Bytes) => hex(await crypto.subtle.digest('SHA-256', d));

/** Size announced by a PNG file, or null when it is none or absurdly large once unpacked. */
export function pngSize(d: Uint8Array): { w: number; h: number } | null {
  if (d.length < 33 || ![137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => d[i] === v) || String.fromCharCode(...d.subarray(12, 16)) !== 'IHDR') return null;
  const v = new DataView(d.buffer, d.byteOffset), w = v.getUint32(16), h = v.getUint32(20);
  return w > 0 && h > 0 && w <= 16384 && h <= 16384 && w * h <= MAX_PIXELS ? { w, h } : null;
}
/** Unpacks and packs again inside the sandbox: whatever else the file carried never reaches the clipboard. */
export async function asPng(b: Blob): Promise<Bytes> {
  const bmp = await createImageBitmap(b);
  try {
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    c.getContext('2d')!.drawImage(bmp, 0, 0);
    return new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
  } finally { bmp.close(); }
}

export class ImageLink {
  #ch: RTCDataChannel; #ok: () => boolean; #onImage: (d: Bytes) => void;
  /** Older versions do not know this channel; nothing is sent until the other side has said hello. */
  #peer = false; #last = ''; #n = 0; #job: Promise<unknown> = Promise.resolve();
  #in: { n: number; buf: Bytes; got: number } | null = null;
  #acks = new Map<number, (ok: boolean) => void>();

  constructor(ch: RTCDataChannel, allowed: () => boolean, onImage: (d: Bytes) => void) {
    this.#ch = ch; this.#ok = allowed; this.#onImage = onImage;
    ch.bufferedAmountLowThreshold = 256 * 1024;
    ch.onopen = () => this.#say({ t: 'hi' });
    if (ch.readyState === 'open') this.#say({ t: 'hi' });
    ch.onmessage = (e) => { try { this.#on(e.data); } catch (err) { console.warn('image', err); this.#in = null; } };
    ch.onclose = () => this.stop();
  }
  stop(): void { this.#peer = false; this.#in = null; for (const f of [...this.#acks.values()]) f(false); }
  /** The clipboard holds something else now, so the same picture may be sent again later. */
  forget(): void { this.#last = ''; }
  #say(m: object): void { if (this.#ch.readyState === 'open') this.#ch.send(JSON.stringify(m)); }

  /** Resolves once the picture is in the other clipboard (true) or will not get there (false). */
  send(d: Bytes): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      if (!this.#peer || !this.#ok() || d.length > MAX_IMAGE || !pngSize(d)) return false;
      const h = await digest(d);
      if (h === this.#last) return true;
      const n = ++this.#n;
      this.#say({ t: 'img', n, size: d.length });
      for (let o = 0; o < d.length; o += CHUNK) {
        while (this.#ch.readyState === 'open' && this.#ch.bufferedAmount > 1 << 20) await new Promise<void>((r) => { const t = setTimeout(r, 1000); this.#ch.addEventListener('bufferedamountlow', () => { clearTimeout(t); r(); }, { once: true }); });
        if (this.#ch.readyState !== 'open') return false;
        this.#ch.send(d.subarray(o, o + CHUNK));
      }
      const ok = await new Promise<boolean>((r) => { const t = setTimeout(() => done(false), 60_000), done = (v: boolean) => { clearTimeout(t); this.#acks.delete(n); r(v); }; this.#acks.set(n, done); });
      if (ok) this.#last = h;
      return ok;
    };
    const p = this.#job.then(run, run);
    this.#job = p.catch(() => {});
    return p;
  }

  #on(data: unknown): void {
    if (data instanceof ArrayBuffer) {
      const i = this.#in;
      if (!i) return;
      if (i.got + data.byteLength > i.buf.length) { this.#in = null; return; }
      i.buf.set(new Uint8Array(data), i.got); i.got += data.byteLength;
      if (i.got === i.buf.length) { this.#in = null; void this.#take(i.n, i.buf); }
      return;
    }
    if (typeof data !== 'string' || data.length > 200) return;
    const m = JSON.parse(data);
    if (m.t === 'hi') this.#peer = true;
    else if (m.t === 'got') this.#acks.get(m.n)?.(m.ok === true);
    else if (m.t === 'img' && Number.isSafeInteger(m.n)) {
      this.#in = null;
      if (!this.#ok() || !Number.isSafeInteger(m.size) || m.size < 33 || m.size > MAX_IMAGE) { this.#say({ t: 'got', n: m.n, ok: false }); return; }
      this.#in = { n: m.n, buf: new Uint8Array(m.size), got: 0 };
    }
  }
  async #take(n: number, d: Bytes): Promise<void> {
    let ok = false;
    try {
      if (pngSize(d) && this.#ok()) { const clean = await asPng(new Blob([d], { type: 'image/png' })); if (clean.length <= 2 * MAX_IMAGE) { this.#onImage(clean); ok = true; } }
    } catch (e) { console.warn('image', e); }
    this.#say({ t: 'got', n, ok });
  }
}
