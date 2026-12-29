import { screen } from 'electron';
import type { Display } from 'electron';
import type { DisplayInfo, InputMsg, Shortcut } from '../../shared/protocol.ts';
import type { Injector, Rect } from './types.ts';

const YIELD_MS = 600;

/** Physical-pixel rectangle on Windows/Linux; points on macOS, which is what Quartz wants. */
export function displayRect(d: Display): Rect {
  if (process.platform === 'win32') return screen.dipToScreenRect(null, d.bounds);
  if (process.platform === 'linux') {
    const { x, y } = d.nativeOrigin ?? d.bounds;
    return { x, y, width: Math.round(d.bounds.width * d.scaleFactor), height: Math.round(d.bounds.height * d.scaleFactor) };
  }
  return d.bounds;
}

export function listDisplays(): DisplayInfo[] {
  const primary = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d, i) => ({
    id: String(d.id), name: `显示器 ${i + 1}`, primary: d.id === primary,
    width: Math.round(d.bounds.width * d.scaleFactor), height: Math.round(d.bounds.height * d.scaleFactor),
  }));
}

export interface Placed extends Rect { id: string }
export const placedDisplays = (): Placed[] => screen.getAllDisplays().map((d) => ({ id: String(d.id), ...displayRect(d) }));

const CHORDS: Partial<Record<Shortcut, string[]>> = {
  'task-manager': ['ControlLeft', 'ShiftLeft', 'Escape'], desktop: ['MetaLeft', 'KeyD'], 'alt-tab': ['AltLeft', 'Tab'],
  'alt-f4': ['AltLeft', 'F4'], win: ['MetaLeft'], explorer: ['MetaLeft', 'KeyE'], run: ['MetaLeft', 'KeyR'],
};

/**
 * Applies remote input next to the person sitting at the machine. Both can work at the same time; when they
 * collide and `localPriority` is on, the local user wins and remote input pauses for a moment.
 */
export class InputController {
  #os: Injector;
  #held = new Map<string, { keys: Set<string>; buttons: Set<number> }>();
  #localUntil = 0; #expect: { x: number; y: number } | null = null; #seen: { x: number; y: number } | null = null;
  #timer?: NodeJS.Timeout; #wasActive = false; #ticks = 0; #lastBlocked: string | null = null; #known = 0;
  localPriority = true;
  onLocalActive: (on: boolean) => void = () => {};
  onCursor: (c: { display: string; x: number; y: number }) => void = () => {};
  onCad: () => void = () => {};
  onBlocked: (b: 'elevated' | 'secure-desktop' | null) => void = () => {};

  /** Where each display is, in the coordinates the injector uses. */
  #rects: () => Placed[];
  constructor(os: Injector, rects: () => Placed[] = placedDisplays) { this.#os = os; this.#rects = rects; }
  get elevated(): boolean { return this.#os.elevated(); }

  /** Only polls while somebody is connected. */
  watch(on: boolean): void {
    if (on === !!this.#timer) return;
    if (!on) { clearInterval(this.#timer); this.#timer = undefined; this.#localUntil = 0; this.#wasActive = false; return; }
    this.#seen = this.#os.cursor(); this.#expect = null;
    this.#known = this.#os.idle?.().lastInput ?? 0;
    this.#lastBlocked = null;
    this.#timer = setInterval(() => this.#tick(), 33);
  }

  #detectLocal(): void {
    const now = Date.now(), idle = this.#os.idle?.();
    if (idle) {
      // Injected input also updates "last input", so only an event clearly newer than ours is the local user.
      const newer = (idle.lastInput - this.#known) | 0, afterOurs = (idle.lastInput - idle.lastInjected) | 0;
      if (newer > 0) { this.#known = idle.lastInput; if (!idle.lastInjected || afterOurs > 60) this.#localUntil = now + YIELD_MS; }
      return;
    }
    const c = this.#os.cursor(), e = this.#expect;
    if (c && this.#seen && (c.x !== this.#seen.x || c.y !== this.#seen.y) && !(e && Math.abs(c.x - e.x) <= 2 && Math.abs(c.y - e.y) <= 2)) this.#localUntil = now + YIELD_MS;
  }

  #tick(): void {
    this.#detectLocal();
    const active = Date.now() < this.#localUntil;
    if (active !== this.#wasActive) { this.#wasActive = active; this.onLocalActive(active); }
    const c = this.#os.cursor();
    if (c && (!this.#seen || c.x !== this.#seen.x || c.y !== this.#seen.y)) {
      this.#seen = c;
      if (active) for (const r of this.#rects()) {
        if (c.x >= r.x && c.y >= r.y && c.x < r.x + r.width && c.y < r.y + r.height) {
          this.onCursor({ display: r.id, x: (c.x - r.x) / r.width, y: (c.y - r.y) / r.height });
          break;
        }
      }
    }
    if (++this.#ticks % 30 === 0 && this.#os.blocked) {
      const b = this.#os.blocked();
      if (b !== this.#lastBlocked) { this.#lastBlocked = b; this.onBlocked(b); }
    }
  }

  #point(display: string, x: number, y: number): { x: number; y: number } | null {
    const r = this.#rects().find((v) => v.id === display);
    if (!r) return null;
    return { x: r.x + Math.min(r.width - 1, Math.floor(x * r.width)), y: r.y + Math.min(r.height - 1, Math.floor(y * r.height)) };
  }
  #goto(display: string, x: number, y: number): void {
    const p = this.#point(display, x, y);
    if (p) { this.#expect = p; this.#os.moveTo(p.x, p.y); }
  }

  apply(sid: string, display: string, m: InputMsg): void {
    let h = this.#held.get(sid);
    if (!h) this.#held.set(sid, h = { keys: new Set(), buttons: new Set() });
    if (m.t === 'up') { this.release(sid); return; }
    if (this.localPriority) {
      this.#detectLocal();
      // Releases always pass, otherwise a key pressed just before the pause would stay stuck.
      const releasing = (m.t === 'b' || m.t === 'k') && !m.d;
      if (Date.now() < this.#localUntil && !releasing) return;
    }
    switch (m.t) {
      case 'm': this.#goto(display, m.x, m.y); return;
      case 'r': this.#os.moveBy(m.dx, m.dy); return;
      case 'b':
        if (!m.d && !h.buttons.has(m.b)) return;
        if (m.x !== undefined && m.y !== undefined) this.#goto(display, m.x, m.y);
        m.d ? h.buttons.add(m.b) : h.buttons.delete(m.b);
        this.#os.button(m.b, m.d);
        return;
      case 'w': this.#os.wheel(m.dx, m.dy); return;
      case 'k':
        if (!m.d && !h.keys.has(m.c)) return;
        m.d ? h.keys.add(m.c) : h.keys.delete(m.c);
        this.#os.key(m.c, m.d);
        return;
      case 'x': this.#os.text(m.s); return;
    }
  }

  /** Lets go of everything a session still holds down: on disconnect, blur or revoked control. */
  release(sid: string): void {
    const h = this.#held.get(sid);
    if (!h) return;
    this.#held.delete(sid);
    for (const k of h.keys) this.#os.key(k, false);
    for (const b of h.buttons) this.#os.button(b, false);
  }

  shortcut(k: Shortcut): void {
    if (k === 'cad') { this.onCad(); return; }
    if (k === 'lock') { this.#os.lock ? this.#os.lock() : this.#chord(process.platform === 'darwin' ? ['ControlLeft', 'MetaLeft', 'KeyQ'] : ['MetaLeft', 'KeyL']); return; }
    const c = CHORDS[k];
    if (c) this.#chord(c);
  }
  #chord(keys: string[]): void {
    for (const c of keys) this.#os.key(c, true);
    for (const c of [...keys].reverse()) this.#os.key(c, false);
  }
}
