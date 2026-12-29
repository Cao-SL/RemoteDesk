import type { DeskHost, FeedFrame } from '../../shared/desk.ts';

/** Turns the pictures from the Windows service into a video track. Only changes arrive; the full picture is kept here. */
export class Feed {
  #desk: DeskHost; #px: Uint8ClampedArray<ArrayBuffer> | null = null; #w = 0; #h = 0; #last = 0;
  #out: { track: MediaStreamTrack; writer: WritableStreamDefaultWriter<VideoFrame>; timer: ReturnType<typeof setInterval> } | null = null;

  constructor(desk: DeskHost) {
    this.#desk = desk;
    desk.on('feed', (f) => { try { this.#patch(f); } finally { desk.drawn(); } });
  }
  /** One stream at a time; Capture shares it between viewers. Ends when its track is stopped. */
  open(fps: number): MediaStream {
    this.close();
    const G = (globalThis as any).MediaStreamTrackGenerator as new (o: { kind: 'video' }) => MediaStreamTrack & { writable: WritableStream<VideoFrame> };
    const track = new G({ kind: 'video' }), stop = track.stop.bind(track);
    // A still picture is repeated, so a viewer who joins late or lost a frame gets it too.
    const timer = setInterval(() => { if (performance.now() - this.#last > 400) this.#emit(); }, 200);
    const out = this.#out = { track, writer: track.writable.getWriter(), timer };
    track.stop = () => { stop(); if (this.#out === out) this.close(); };
    this.#desk.capture(true, fps);
    return new MediaStream([track]);
  }
  close(): void {
    if (!this.#out) return;
    clearInterval(this.#out.timer);
    void this.#out.writer.close().catch(() => {});
    this.#out = null; this.#px = null;
    this.#desk.capture(false, 1);
  }
  #patch(f: FeedFrame): void {
    if (!this.#out || f.data.length !== f.rw * f.rh * 4 || f.x + f.rw > f.w || f.y + f.rh > f.h) return;
    if (!this.#px || f.w !== this.#w || f.h !== this.#h) { this.#w = f.w; this.#h = f.h; this.#px = new Uint8ClampedArray(f.w * f.h * 4); }
    if (f.rw === f.w) this.#px.set(f.data, f.y * f.w * 4);
    else for (let y = 0; y < f.rh; y++) this.#px.set(f.data.subarray(y * f.rw * 4, (y + 1) * f.rw * 4), ((f.y + y) * f.w + f.x) * 4);
    this.#emit();
  }
  #emit(): void {
    if (!this.#px || !this.#out || (this.#out.writer.desiredSize ?? 1) <= 0) return;
    this.#last = performance.now();
    const v = new VideoFrame(this.#px, { format: 'RGBA', codedWidth: this.#w, codedHeight: this.#h, timestamp: Math.round(this.#last * 1000) });
    this.#out.writer.write(v).catch(() => v.close());
  }
}
