import type { ViewerSession } from './viewer.ts';

export type TouchMode = 'pad' | 'direct';
export type Fit = 'fit' | 'actual';

export interface StageOptions {
  root: HTMLElement; video: HTMLVideoElement; dot: HTMLElement;
  session: () => ViewerSession | null;
  onLayout(zoom: number): void;
  onKeyboard(): void;
  /** Called on Ctrl/Cmd+V; the key is held back until the local clipboard has reached the other side. */
  beforePaste(): Promise<void>;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const buzz = () => { try { navigator.vibrate?.(12); } catch {} };

/** Turns pointer, touch, wheel and key events into remote input, and owns zoom and pan of the picture. */
export class Stage {
  touchMode: TouchMode = 'pad';
  fit: Fit = 'fit';
  viewOnly = false;
  /** Mac keyboard driving Windows/Linux: make Cmd behave as Ctrl. */
  cmdAsCtrl = false;
  zoom = 1;
  #o: StageOptions;
  #box = { x: 0, y: 0, w: 1, h: 1 }; #pan = { x: 0, y: 0 };
  #cur = { x: 0.5, y: 0.5 };
  #keys = new Map<string, string>(); #buttons = new Set<number>();
  #touch = new Map<number, { x: number; y: number; sx: number; sy: number }>();
  #g = { mode: '' as '' | 'one' | 'drag' | 'scroll' | 'pinch' | 'pan', t0: 0, moved: false, max: 0, dist: 0, cx: 0, cy: 0, lastTap: 0, zoom: 1 };
  #pasting: Promise<void> | null = null;
  #hold?: ReturnType<typeof setTimeout>;
  #off: (() => void)[] = []; #lastMove = 0; #pendingMove?: ReturnType<typeof setTimeout>;
  #locked = false; #vx = 0; #vy = 0; #glide = 0; #rtt = 0; #lastTouch = 0;

  constructor(o: StageOptions) {
    this.#o = o;
    const { root } = o;
    const on = <K extends keyof HTMLElementEventMap>(t: HTMLElement | Window | Document, k: K | string, fn: (e: any) => void, opt?: AddEventListenerOptions) => {
      t.addEventListener(k, fn, opt); this.#off.push(() => t.removeEventListener(k, fn, opt));
    };
    on(root, 'pointerdown', (e: PointerEvent) => this.#down(e));
    // Raw updates arrive before the next frame, which saves up to 16 ms of latency where supported.
    const raw = 'onpointerrawupdate' in window;
    if (raw) on(root, 'pointerrawupdate', (e: PointerEvent) => { if (e.pointerType === 'mouse') this.#mouseMove(e); });
    on(root, 'pointermove', (e: PointerEvent) => { if (e.pointerType === 'mouse') { if (!raw) this.#mouseMove(e); if (e.button !== -1) this.#syncButtons(e.buttons); } else this.#touchMove(e); });
    on(root, 'pointerup', (e: PointerEvent) => this.#up(e));
    on(root, 'pointercancel', (e: PointerEvent) => this.#up(e, true));
    on(root, 'wheel', (e: WheelEvent) => this.#wheel(e), { passive: false });
    on(root, 'contextmenu', (e: Event) => e.preventDefault());
    on(root, 'dragstart', (e: Event) => e.preventDefault());
    on(root, 'touchstart', (e: TouchEvent) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
    on(window, 'keydown', (e: KeyboardEvent) => this.#key(e, true));
    on(window, 'keyup', (e: KeyboardEvent) => this.#key(e, false));
    on(window, 'blur', () => this.releaseAll());
    on(document, 'visibilitychange', () => { if (document.hidden) this.releaseAll(); });
    on(document, 'pointerlockchange', () => { this.#locked = document.pointerLockElement === root; this.#showDot(); });
    on(o.video, 'resize', () => this.layout());
    const ro = new ResizeObserver(() => this.layout());
    ro.observe(root);
    this.#off.push(() => ro.disconnect());
  }

  destroy(): void {
    this.releaseAll();
    cancelAnimationFrame(this.#glide); clearTimeout(this.#hold); clearTimeout(this.#pendingMove);
    if (document.pointerLockElement === this.#o.root) document.exitPointerLock();
    for (const f of this.#off) f();
  }

  get #s(): ViewerSession | null { return this.viewOnly ? null : this.#o.session(); }

  // ---------- layout ----------

  layout(): void {
    const { root, video } = this.#o, cw = root.clientWidth, ch = root.clientHeight;
    const vw = video.videoWidth || 16, vh = video.videoHeight || 9;
    if (!cw || !ch) return;
    const base = this.fit === 'actual' ? 1 / devicePixelRatio : Math.min(cw / vw, ch / vh);
    const w = vw * base * this.zoom, h = vh * base * this.zoom;
    const lim = (size: number, view: number, p: number) => (size <= view ? 0 : clamp(p, -(size - view) / 2, (size - view) / 2));
    this.#pan = { x: lim(w, cw, this.#pan.x), y: lim(h, ch, this.#pan.y) };
    this.#box = { x: (cw - w) / 2 + this.#pan.x, y: (ch - h) / 2 + this.#pan.y, w, h };
    Object.assign(video.style, { width: `${w}px`, height: `${h}px`, transform: `translate(${this.#box.x}px,${this.#box.y}px)` });
    this.#showDot();
    this.#o.onLayout(this.zoom);
  }
  /** Size in device pixels at which the picture is shown: what the host needs to encode, and no more. */
  get wanted(): { w: number; h: number } { return { w: this.#box.w * devicePixelRatio, h: this.#box.h * devicePixelRatio }; }

  setFit(f: Fit): void { this.fit = f; this.zoom = 1; this.#pan = { x: 0, y: 0 }; this.layout(); }
  resetZoom(): void { this.zoom = 1; this.#pan = { x: 0, y: 0 }; this.layout(); }

  #zoomAt(z: number, cx: number, cy: number): void {
    z = clamp(z, 1, 6);
    const k = z / this.zoom, { root } = this.#o, ox = cx - root.clientWidth / 2, oy = cy - root.clientHeight / 2;
    this.#pan = { x: ox - (ox - this.#pan.x) * k, y: oy - (oy - this.#pan.y) * k };
    this.zoom = z;
    this.layout();
  }

  setRtt(ms: number): void { this.#rtt = ms; this.#showDot(); }

  /**
   * The remote picture already contains the real cursor. On a fast link that is all you need; on a slow one
   * a small dot marks where the local pointer is, so aiming never lags.
   */
  #showDot(): void {
    const { dot, root } = this.#o, touch = Date.now() - this.#lastTouch < 5000 || matchMedia('(pointer: coarse)').matches;
    const show = !this.viewOnly && !this.#locked && (touch ? this.touchMode === 'pad' : this.#rtt > 25);
    root.classList.toggle('see-cursor', this.viewOnly);
    dot.hidden = !show;
    if (show) dot.style.transform = `translate(${this.#box.x + this.#cur.x * this.#box.w}px,${this.#box.y + this.#cur.y * this.#box.h}px)`;
  }

  /** The person at the remote machine moved the mouse. */
  remoteCursor(x: number, y: number): void { this.#cur = { x: clamp(x, 0, 1), y: clamp(y, 0, 1) }; this.#follow(); this.#showDot(); }

  #norm(e: { clientX: number; clientY: number }): { x: number; y: number } {
    const r = this.#o.root.getBoundingClientRect();
    return { x: clamp((e.clientX - r.left - this.#box.x) / this.#box.w, 0, 1), y: clamp((e.clientY - r.top - this.#box.y) / this.#box.h, 0, 1) };
  }

  #sendMove(): void {
    const now = performance.now(), wait = 7 - (now - this.#lastMove);
    clearTimeout(this.#pendingMove);
    // Cap at ~140 Hz, but always deliver the final position.
    if (wait > 0) { this.#pendingMove = setTimeout(() => this.#sendMove(), wait); return; }
    this.#lastMove = now;
    this.#s?.move(this.#cur.x, this.#cur.y);
  }
  #press(b: number, d: boolean): void {
    d ? this.#buttons.add(b) : this.#buttons.delete(b);
    this.#s?.input(this.#locked ? { t: 'b', b: b as 0, d } : { t: 'b', b: b as 0, d, x: this.#cur.x, y: this.#cur.y });
  }
  #click(b: number): void { this.#press(b, true); this.#press(b, false); }

  // ---------- mouse ----------

  #mouseMove(e: PointerEvent): void {
    if (this.#locked) { this.#s?.input({ t: 'r', dx: clamp(e.movementX, -4000, 4000), dy: clamp(e.movementY, -4000, 4000) }); return; }
    this.#cur = this.#norm(e);
    this.#showDot();
    this.#sendMove();
  }

  #down(e: PointerEvent): void {
    this.#o.root.focus({ preventScroll: true });
    cancelAnimationFrame(this.#glide);
    if (e.pointerType !== 'mouse') { this.#touchDown(e); return; }
    e.preventDefault();
    if (!this.#locked) { this.#o.root.setPointerCapture(e.pointerId); this.#cur = this.#norm(e); }
    // While one button is held, further presses arrive as pointermove with `button` set, so track the mask.
    this.#syncButtons(e.buttons);
  }
  /** `buttons` bit order is left, right, middle, back, forward. */
  #syncButtons(mask: number): void {
    [0, 2, 1, 3, 4].forEach((b, i) => { const d = !!(mask & (1 << i)); if (d !== this.#buttons.has(b)) this.#press(b, d); });
  }

  #wheel(e: WheelEvent): void {
    e.preventDefault();
    // Ctrl+wheel is also what trackpad pinch reports; Ctrl really held means the remote app should zoom.
    if (e.ctrlKey && !this.#keys.has('ControlLeft') && !this.#keys.has('ControlRight')) {
      const r = this.#o.root.getBoundingClientRect();
      this.#zoomAt(this.zoom * Math.exp(-e.deltaY / 100), e.clientX - r.left, e.clientY - r.top);
      return;
    }
    const k = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 600 : 1;
    this.#s?.input({ t: 'w', dx: clamp(e.deltaX * k, -6000, 6000), dy: clamp(e.deltaY * k, -6000, 6000) });
  }

  lockPointer(): void { void this.#o.root.requestPointerLock(); }

  // ---------- touch ----------

  #touchDown(e: PointerEvent): void {
    this.#lastTouch = Date.now();
    this.#o.root.setPointerCapture(e.pointerId);
    this.#touch.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY });
    const g = this.#g, n = this.#touch.size;
    clearTimeout(this.#hold);
    if (n === 1) {
      Object.assign(g, { mode: 'one', t0: performance.now(), moved: false, max: 1 });
      this.#vx = this.#vy = 0;
      if (this.touchMode === 'direct') {
        this.#hold = setTimeout(() => { if (g.mode === 'one' && !g.moved) { buzz(); g.mode = 'drag'; this.#cur = this.#norm(e); } }, 380);
      } else if (performance.now() - g.lastTap < 280) {
        g.mode = 'drag'; // tap, then touch again and move: drag with the left button
      } else this.#hold = setTimeout(() => { if (g.mode === 'one' && !g.moved) { buzz(); g.mode = ''; this.#click(2); } }, 550);
      return;
    }
    if (this.#buttons.has(0)) this.#press(0, false);
    g.max = Math.max(g.max, n);
    if (n === 2) {
      const [a, b] = [...this.#touch.values()];
      Object.assign(g, { mode: '', moved: false, dist: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, zoom: this.zoom });
    }
  }

  #touchMove(e: PointerEvent): void {
    const t = this.#touch.get(e.pointerId), g = this.#g;
    if (!t) return;
    const dx = e.clientX - t.x, dy = e.clientY - t.y;
    t.x = e.clientX; t.y = e.clientY;
    if (this.#touch.size === 1) {
      if (!g.moved && Math.hypot(t.x - t.sx, t.y - t.sy) < 9) return;
      if (!g.moved) { g.moved = true; clearTimeout(this.#hold); if (g.mode === 'drag') { this.#press(0, true); } else if (this.touchMode === 'direct' && g.mode === 'one') g.mode = this.zoom > 1 ? 'pan' : 'scroll'; }
      if (this.touchMode === 'direct') {
        if (g.mode === 'drag') { this.#cur = this.#norm(e); this.#sendMove(); }
        else if (g.mode === 'pan') { this.#pan.x += dx; this.#pan.y += dy; this.layout(); }
        else if (g.mode === 'scroll') this.#scroll(-dx * 2, -dy * 2);
        return;
      }
      if (g.mode !== 'one' && g.mode !== 'drag') return;
      // Slow movements stay precise, fast ones cover the whole screen.
      const k = clamp(0.9 + Math.hypot(dx, dy) / 9, 0.9, 3.2);
      this.#cur = { x: clamp(this.#cur.x + (dx * k) / this.#box.w, 0, 1), y: clamp(this.#cur.y + (dy * k) / this.#box.h, 0, 1) };
      this.#follow(); this.#showDot(); this.#sendMove();
      return;
    }
    if (this.#touch.size !== 2) return;
    const [a, b] = [...this.#touch.values()], dist = Math.hypot(a.x - b.x, a.y - b.y), cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    if (g.mode !== 'pinch' && g.mode !== 'scroll') {
      const dd = Math.abs(dist - g.dist), dc = Math.hypot(cx - g.cx, cy - g.cy);
      if (dd < 14 && dc < 8) return;
      g.moved = true;
      g.mode = dd > dc * 1.3 ? 'pinch' : 'scroll';
      if (this.touchMode === 'direct' && g.mode === 'scroll') this.#cur = this.#norm({ clientX: cx, clientY: cy });
    }
    const r = this.#o.root.getBoundingClientRect();
    if (g.mode === 'pinch') {
      this.#pan.x += cx - g.cx; this.#pan.y += cy - g.cy;
      this.#zoomAt(this.zoom * (dist / g.dist), cx - r.left, cy - r.top);
      g.dist = dist;
    } else this.#scroll(-(cx - g.cx) * 2.2, -(cy - g.cy) * 2.2);
    g.cx = cx; g.cy = cy;
  }

  #scroll(dx: number, dy: number): void {
    if (Math.abs(dy) > Math.abs(dx) * 2) dx = 0;
    this.#vx = this.#vx * 0.6 + dx * 0.4; this.#vy = this.#vy * 0.6 + dy * 0.4;
    this.#s?.input({ t: 'w', dx, dy });
  }
  /** Momentum after lifting the fingers, as people expect on a phone. */
  #fling(): void {
    let vx = this.#vx, vy = this.#vy;
    const step = () => {
      vx *= 0.94; vy *= 0.94;
      if (Math.hypot(vx, vy) < 1) return;
      this.#s?.input({ t: 'w', dx: vx, dy: vy });
      this.#glide = requestAnimationFrame(step);
    };
    if (Math.hypot(vx, vy) > 6) this.#glide = requestAnimationFrame(step);
  }

  #up(e: PointerEvent, cancelled = false): void {
    if (e.pointerType === 'mouse') { this.#syncButtons(cancelled ? 0 : e.buttons); return; }
    if (!this.#touch.delete(e.pointerId)) return;
    clearTimeout(this.#hold);
    const g = this.#g, quick = performance.now() - g.t0 < 300;
    if (this.#touch.size) return; // wait for the last finger
    if (this.#buttons.has(0)) { this.#press(0, false); g.lastTap = 0; }
    else if (cancelled) { /* the system took the gesture over */ }
    else if (g.max >= 3) { if (!g.moved) this.#o.onKeyboard(); }
    else if (g.max === 2) { if (!g.moved && quick) { if (this.touchMode === 'direct') this.#cur = this.#norm(e); buzz(); this.#click(2); } }
    else if (!g.moved && this.touchMode === 'direct') { this.#cur = this.#norm(e); this.#click(g.mode === 'drag' ? 2 : 0); }
    else if (!g.moved && (g.mode === 'one' || g.mode === 'drag')) { this.#click(0); g.lastTap = performance.now(); }
    if (g.mode === 'scroll') this.#fling();
    g.mode = '';
  }

  /** Keeps the cursor on screen while zoomed in. */
  #follow(): void {
    if (this.zoom <= 1 && this.fit === 'fit') return;
    const { root } = this.#o, m = 0.18, cw = root.clientWidth, ch = root.clientHeight;
    const px = this.#box.x + this.#cur.x * this.#box.w, py = this.#box.y + this.#cur.y * this.#box.h;
    const ax = px < cw * m ? cw * m - px : px > cw * (1 - m) ? cw * (1 - m) - px : 0, ay = py < ch * m ? ch * m - py : py > ch * (1 - m) ? ch * (1 - m) - py : 0;
    if (ax || ay) { this.#pan.x += ax; this.#pan.y += ay; this.layout(); }
  }

  // ---------- keyboard ----------

  #key(e: KeyboardEvent, down: boolean): void {
    const el = e.target as HTMLElement | null;
    if (el && (el.closest('input,textarea,select,dialog,.sheet') || el.isContentEditable)) return;
    if (!e.code || this.viewOnly || !this.#o.session()?.canControl) return;
    const paste = e.code === 'KeyV' && (e.ctrlKey || e.metaKey) && !e.altKey;
    // Let the browser raise its paste event: that is the only clipboard access that needs no permission.
    if (!paste || window.desk) e.preventDefault();
    e.stopPropagation();
    let code = e.code;
    if (this.cmdAsCtrl) { if (code === 'MetaLeft') code = 'ControlLeft'; else if (code === 'MetaRight') code = 'ControlRight'; else if (code === 'ControlLeft') code = 'MetaLeft'; }
    if (down && paste && !e.repeat) {
      this.#keys.set(e.code, code);
      this.#pasting = this.#o.beforePaste().catch(() => {}).then(() => { this.#pasting = null; if (this.#keys.has('KeyV')) this.#s?.input({ t: 'k', c: code, d: true }); });
      return;
    }
    if (this.#pasting && !down) { void this.#pasting.then(() => this.#key(e, false)); return; }
    if (down) { this.#keys.set(e.code, code); this.#s?.input({ t: 'k', c: code, d: true }); return; }
    const sent = this.#keys.get(e.code);
    if (sent) { this.#keys.delete(e.code); this.#s?.input({ t: 'k', c: sent, d: false }); }
    // macOS never reports keyup for keys released while Cmd is held.
    if (e.code.startsWith('Meta')) { for (const c of this.#keys.values()) this.#s?.input({ t: 'k', c, d: false }); this.#keys.clear(); }
  }
  tapKey(code: string, mods: string[] = []): void {
    const s = this.#s;
    for (const m of mods) s?.input({ t: 'k', c: m, d: true });
    s?.input({ t: 'k', c: code, d: true }); s?.input({ t: 'k', c: code, d: false });
    for (const m of [...mods].reverse()) s?.input({ t: 'k', c: m, d: false });
  }
  releaseAll(): void {
    if (!this.#keys.size && !this.#buttons.size) return;
    this.#keys.clear(); this.#buttons.clear();
    this.#o.session()?.input({ t: 'up' });
  }
}
