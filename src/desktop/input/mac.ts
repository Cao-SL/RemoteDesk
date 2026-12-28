import koffi from 'koffi';
import { screen } from 'electron';
import { KEYS } from './keymap.ts';
import type { Injector } from './types.ts';

/** macOS via Quartz events. Needs the Accessibility permission. Note: Quartz uses points, as Electron does. */
export function createMacInjector(): Injector {
  const cg = koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices');
  const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  koffi.struct('CGPoint', { x: 'double', y: 'double' });
  const mouseEvent = cg.func('void *CGEventCreateMouseEvent(void *src, uint32 type, CGPoint pos, uint32 button)');
  const keyEvent = cg.func('void *CGEventCreateKeyboardEvent(void *src, uint16 key, bool down)');
  const scrollEvent = cg.func('void *CGEventCreateScrollWheelEvent2(void *src, uint32 units, uint32 count, int32 w1, int32 w2, int32 w3)');
  const setText = cg.func('void CGEventKeyboardSetUnicodeString(void *ev, unsigned long len, const uint16 *s)');
  const setInt = cg.func('void CGEventSetIntegerValueField(void *ev, uint32 field, int64 v)');
  const setFlags = cg.func('void CGEventSetFlags(void *ev, uint64 flags)');
  const post = cg.func('void CGEventPost(uint32 tap, void *ev)');
  const release = cf.func('void CFRelease(void *o)');

  let pos = screen.getCursorScreenPoint();
  const held = new Set<number>();
  let clicks = 0, lastClick = 0, lastPos = { x: -1, y: -1 };
  const FLAG: Record<string, number> = { ShiftLeft: 0x20000, ShiftRight: 0x20000, ControlLeft: 0x40000, ControlRight: 0x40000, AltLeft: 0x80000, AltRight: 0x80000, MetaLeft: 0x100000, MetaRight: 0x100000 };
  const mods = new Set<string>();
  const flags = () => [...mods].reduce((f, m) => f | FLAG[m], 0);
  const fire = (ev: unknown) => { if (ev) { post(0, ev); release(ev); } };
  const move = () => {
    const [type, btn] = held.has(0) ? [6, 0] : held.has(2) ? [7, 1] : held.size ? [27, 2] : [5, 0];
    fire(mouseEvent(null, type, pos, btn));
  };
  return {
    moveTo(x, y) { pos = { x, y }; move(); },
    moveBy(dx, dy) { const p = screen.getCursorScreenPoint(); pos = { x: p.x + dx, y: p.y + dy }; move(); },
    button(b, down) {
      down ? held.add(b) : held.delete(b);
      if (down) {
        const near = Math.hypot(pos.x - lastPos.x, pos.y - lastPos.y) < 5;
        clicks = near && Date.now() - lastClick < 450 ? clicks + 1 : 1;
        lastClick = Date.now(); lastPos = { ...pos };
      }
      const type = b === 0 ? (down ? 1 : 2) : b === 2 ? (down ? 3 : 4) : down ? 25 : 26;
      const ev = mouseEvent(null, type, pos, b === 0 ? 0 : b === 2 ? 1 : b === 1 ? 2 : b);
      if (!ev) return;
      setInt(ev, 1, clicks); // kCGMouseEventClickState, or double clicks are not recognised
      setFlags(ev, flags());
      fire(ev);
    },
    wheel(dx, dy) { fire(scrollEvent(null, 0, 2, Math.round(-dy), Math.round(-dx), 0)); },
    key(code, down) {
      const k = KEYS[code]?.[1] ?? -1;
      if (k < 0) return;
      if (FLAG[code]) down ? mods.add(code) : mods.delete(code);
      const ev = keyEvent(null, k, down);
      if (!ev) return;
      setFlags(ev, flags());
      fire(ev);
    },
    text(s) {
      for (let i = 0; i < s.length; i += 16) {
        const u = Uint16Array.from({ length: Math.min(16, s.length - i) }, (_, j) => s.charCodeAt(i + j));
        for (const down of [true, false]) { const ev = keyEvent(null, 0, down); if (ev) { setText(ev, u.length, u); fire(ev); } }
      }
    },
    cursor: () => screen.getCursorScreenPoint(),
    elevated: () => true,
  };
}
