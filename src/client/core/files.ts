import type { DeskHost, FsListing } from '../../shared/desk.ts';

/**
 * File channel. Control messages are JSON strings; data frames are `u32 transferId | bytes`.
 * The receiver acknowledges what it has stored, and the sender keeps at most WINDOW bytes in flight,
 * so a slow disk never turns into unbounded memory use.
 */
const CHUNK = 64 * 1024, WINDOW = 1 << 20, ACK_EVERY = 256 * 1024;

type Msg =
  | { t: 'ls'; rid: number; path: string }
  | { t: 'list'; rid: number; list?: FsListing; error?: string }
  | { t: 'get'; id: number; path: string }
  | { t: 'put'; id: number; dir: string; name: string; size: number }
  | { t: 'go'; id: number; name?: string; size?: number; path?: string }
  | { t: 'ack'; id: number; n: number }
  | { t: 'end'; id: number }
  | { t: 'err'; id: number; error: string };

const isId = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 0xffffffff;

function frame(id: number, d: Uint8Array): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(4 + d.length);
  new DataView(b.buffer).setUint32(0, id);
  b.set(d, 4);
  return b;
}

class Flow {
  sent = 0; acked = 0; dead = false;
  #wake: (() => void) | null = null;
  ack(n: number): void { if (Number.isFinite(n)) this.acked = Math.min(this.sent, Math.max(this.acked, n)); this.#wake?.(); }
  kill(): void { this.dead = true; this.#wake?.(); }
  async room(): Promise<void> {
    while (!this.dead && this.sent - this.acked >= WINDOW) await new Promise<void>((r) => { this.#wake = r; });
    if (this.dead) throw new Error('cancelled');
  }
}

async function pump(ch: RTCDataChannel, id: number, flow: Flow, next: () => Promise<Uint8Array | null>, progress?: (n: number) => void): Promise<void> {
  for (;;) {
    const block = await next();
    if (!block) break;
    for (let o = 0; o < block.length; o += CHUNK) {
      await flow.room();
      const part = block.subarray(o, o + CHUNK);
      ch.send(frame(id, part));
      flow.sent += part.length;
      progress?.(flow.acked);
    }
  }
  // `end` only counts once everything is stored on the other side.
  ch.send(JSON.stringify({ t: 'end', id } satisfies Msg));
}

// ---------- host side ----------

export function serveFiles(ch: RTCDataChannel, fs: DeskHost['fs'], allowed: () => boolean, onEvent: (what: string) => void): () => void {
  const reads = new Map<number, Flow>();
  const writes = new Map<number, { h: number; size: number; got: number; acked: number; chain: Promise<void>; name: string }>();
  const send = (m: Msg) => { if (ch.readyState === 'open') ch.send(JSON.stringify(m)); };
  const text = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']*': (Error: )?/, '').slice(0, 200);

  const failWrite = (id: number, error: string) => {
    const w = writes.get(id);
    if (!w) return;
    writes.delete(id);
    void w.chain.catch(() => {}).then(() => fs.close(w.h, false)).catch(() => {});
    send({ t: 'err', id, error });
  };

  ch.onmessage = async (e) => {
    if (e.data instanceof ArrayBuffer) {
      if (e.data.byteLength < 4) return;
      const id = new DataView(e.data).getUint32(0), w = writes.get(id), d = new Uint8Array(e.data, 4);
      if (!w) return;
      if (!allowed()) return failWrite(id, '对方已关闭文件传输');
      w.got += d.length;
      if (w.got > w.size) return failWrite(id, '数据超出声明的大小');
      const got = w.got;
      w.chain = w.chain.then(() => fs.write(w.h, d)).then(() => {
        if (got - w.acked >= ACK_EVERY || got === w.size) { w.acked = got; send({ t: 'ack', id, n: got }); }
      });
      w.chain.catch((err) => failWrite(id, text(err)));
      return;
    }
    let m: Msg;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === 'ls') {
      if (!isId(m.rid)) return;
      if (!allowed()) return send({ t: 'list', rid: m.rid, error: '对方未允许文件传输' });
      try { send({ t: 'list', rid: m.rid, list: await fs.list(String(m.path)) }); } catch (err) { send({ t: 'list', rid: m.rid, error: text(err) }); }
      return;
    }
    if (m.t === 'list' || !isId(m.id)) return;
    const id = m.id;
    if (m.t === 'ack') { reads.get(id)?.ack(m.n); return; }
    if (m.t === 'err') {
      reads.get(id)?.kill();
      const w = writes.get(id);
      if (w) { writes.delete(id); void w.chain.catch(() => {}).then(() => fs.close(w.h, false)).catch(() => {}); }
      return;
    }
    if (m.t === 'end') {
      const w = writes.get(id);
      if (!w) return;
      try {
        await w.chain;
        if (w.got !== w.size) return failWrite(id, '文件不完整');
        writes.delete(id);
        await fs.close(w.h, true);
        onEvent(`接收文件 ${w.name}`);
        send({ t: 'end', id });
      } catch (err) { failWrite(id, text(err)); }
      return;
    }
    if (m.t !== 'get' && m.t !== 'put') return;
    if (!allowed()) return send({ t: 'err', id, error: '对方未允许文件传输' });
    if (reads.has(id) || writes.has(id) || reads.size + writes.size >= 8) return send({ t: 'err', id, error: '同时传输的文件过多' });
    if (m.t === 'get') {
      const flow = new Flow();
      reads.set(id, flow);
      let h = -1;
      try {
        const f = await fs.openRead(String(m.path));
        h = f.h;
        send({ t: 'go', id, name: f.name, size: f.size });
        onEvent(`发送文件 ${f.name}`);
        await pump(ch, id, flow, async () => {
          if (!allowed()) throw new Error('对方已关闭文件传输');
          const b = await fs.read(h);
          return b.length ? b : null;
        });
      } catch (err) { if (!flow.dead) send({ t: 'err', id, error: text(err) }); }
      reads.delete(id);
      if (h >= 0) await fs.close(h, false).catch(() => {});
    } else {
      if (!Number.isSafeInteger(m.size) || m.size < 0) return send({ t: 'err', id, error: '文件大小无效' });
      try {
        const f = await fs.openWrite(String(m.dir), String(m.name), m.size);
        writes.set(id, { h: f.h, size: m.size, got: 0, acked: 0, chain: Promise.resolve(), name: String(m.name) });
        send({ t: 'go', id, path: f.path });
      } catch (err) { send({ t: 'err', id, error: text(err) }); }
    }
  };
  return () => {
    for (const f of reads.values()) f.kill();
    for (const w of writes.values()) void w.chain.catch(() => {}).then(() => fs.close(w.h, false)).catch(() => {});
    reads.clear(); writes.clear();
  };
}

// ---------- viewer side ----------

export interface Transfer { id: number; name: string; dir: 'up' | 'down'; size: number; done: number; state: 'run' | 'ok' | 'fail'; error?: string }

interface Down { tr: Transfer; parts: Blob[]; buf: Uint8Array<ArrayBuffer>[]; buffered: number; acked: number }

export class FileClient {
  transfers: Transfer[] = [];
  onChange: () => void = () => {};
  #ch: RTCDataChannel; #next = 1;
  #lists = new Map<number, { res: (l: FsListing) => void; rej: (e: Error) => void }>();
  #ups = new Map<number, { tr: Transfer; flow: Flow; file: File }>();
  #downs = new Map<number, Down>();
  #last = 0;

  constructor(ch: RTCDataChannel) {
    this.#ch = ch;
    ch.addEventListener('message', (e) => this.#on(e.data));
    ch.addEventListener('close', () => {
      for (const t of this.transfers) if (t.state === 'run') { t.state = 'fail'; t.error = '连接已断开'; }
      for (const u of this.#ups.values()) u.flow.kill();
      for (const l of this.#lists.values()) l.rej(new Error('连接已断开'));
      this.#ups.clear(); this.#downs.clear(); this.#lists.clear();
      this.onChange();
    });
  }

  #send(m: Msg): void {
    if (this.#ch.readyState !== 'open') throw new Error('连接尚未就绪');
    this.#ch.send(JSON.stringify(m));
  }

  list(path: string): Promise<FsListing> {
    const rid = this.#next++;
    return new Promise((res, rej) => {
      this.#lists.set(rid, { res, rej });
      setTimeout(() => { if (this.#lists.delete(rid)) rej(new Error('读取目录超时')); }, 20_000);
      try { this.#send({ t: 'ls', rid, path }); } catch (e) { this.#lists.delete(rid); rej(e as Error); }
    });
  }
  upload(dir: string, file: File): void {
    const tr: Transfer = { id: this.#next++, name: file.name, dir: 'up', size: file.size, done: 0, state: 'run' };
    this.transfers = [tr, ...this.transfers].slice(0, 50);
    this.#ups.set(tr.id, { tr, flow: new Flow(), file });
    try { this.#send({ t: 'put', id: tr.id, dir, name: file.name, size: file.size }); } catch (e) { this.#fail(tr.id, (e as Error).message); }
    this.onChange();
  }
  download(path: string, name: string): void {
    const tr: Transfer = { id: this.#next++, name, dir: 'down', size: 0, done: 0, state: 'run' };
    this.transfers = [tr, ...this.transfers].slice(0, 50);
    this.#downs.set(tr.id, { tr, parts: [], buf: [], buffered: 0, acked: 0 });
    try { this.#send({ t: 'get', id: tr.id, path }); } catch (e) { this.#fail(tr.id, (e as Error).message); }
    this.onChange();
  }
  cancel(id: number): void {
    try { this.#send({ t: 'err', id, error: 'cancelled' }); } catch {}
    this.#fail(id, '已取消');
  }

  #fail(id: number, error: string): void {
    const u = this.#ups.get(id), tr = u?.tr ?? this.#downs.get(id)?.tr;
    u?.flow.kill();
    this.#ups.delete(id); this.#downs.delete(id);
    if (tr && tr.state === 'run') { tr.state = 'fail'; tr.error = error; }
    this.onChange();
  }
  #tick(): void { const n = performance.now(); if (n - this.#last > 100) { this.#last = n; this.onChange(); } }

  #on(data: unknown): void {
    if (data instanceof ArrayBuffer) {
      if (data.byteLength < 4) return;
      const id = new DataView(data).getUint32(0), d = this.#downs.get(id);
      if (!d) return;
      const b = new Uint8Array(data, 4);
      d.buf.push(b); d.buffered += b.length; d.tr.done += b.length;
      // Folding into Blobs lets the browser move large downloads out of memory.
      if (d.buffered >= 8 << 20) { d.parts.push(new Blob(d.buf)); d.buf = []; d.buffered = 0; }
      if (d.tr.done - d.acked >= ACK_EVERY) { d.acked = d.tr.done; try { this.#send({ t: 'ack', id, n: d.tr.done }); } catch {} }
      this.#tick();
      return;
    }
    let m: Msg;
    try { m = JSON.parse(String(data)); } catch { return; }
    if (m.t === 'list') {
      const w = this.#lists.get(m.rid);
      this.#lists.delete(m.rid);
      m.list ? w?.res(m.list) : w?.rej(new Error(m.error || '读取失败'));
      return;
    }
    if (m.t === 'err') return this.#fail(m.id, m.error);
    if (m.t === 'ack') {
      const u = this.#ups.get(m.id);
      if (u) { u.flow.ack(m.n); u.tr.done = u.flow.acked; this.#tick(); }
      return;
    }
    if (m.t === 'go') {
      const d = this.#downs.get(m.id);
      if (d) { d.tr.size = Number(m.size) || 0; this.onChange(); return; }
      const u = this.#ups.get(m.id);
      if (!u) return;
      let off = 0;
      const id = m.id;
      pump(this.#ch, id, u.flow, async () => {
        if (off >= u.file.size) return null;
        const b = new Uint8Array(await u.file.slice(off, off + (1 << 20)).arrayBuffer());
        off += b.length;
        return b;
      }).catch((e) => { if (!u.flow.dead) { try { this.#send({ t: 'err', id, error: 'read' }); } catch {} this.#fail(id, `读取失败: ${(e as Error).message}`); } });
      return;
    }
    if (m.t === 'end') {
      const u = this.#ups.get(m.id);
      if (u) { this.#ups.delete(m.id); u.tr.state = 'ok'; u.tr.done = u.tr.size; this.onChange(); return; }
      const d = this.#downs.get(m.id);
      if (!d) return;
      if (d.tr.done !== d.tr.size) return this.#fail(m.id, '文件不完整');
      this.#downs.delete(m.id);
      d.tr.state = 'ok';
      const url = URL.createObjectURL(new Blob([...d.parts, ...d.buf], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url; a.download = d.tr.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      this.onChange();
    }
  }
}
