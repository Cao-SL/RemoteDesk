import koffi from 'koffi';
import { KEYS } from './keymap.ts';
import type { Injector } from './types.ts';

/** Linux/X11 via XTest. Wayland compositors do not accept injected input from ordinary clients. */
export function createLinuxInjector(): Injector {
  const x11 = koffi.load('libX11.so.6'), xtst = koffi.load('libXtst.so.6');
  const dpy = x11.func('void *XOpenDisplay(const char *n)')(null);
  if (!dpy) throw new Error('无法连接 X11 显示（Wayland 会话请改用 X11 登录）');
  const flush = x11.func('int XFlush(void *d)');
  const sync = x11.func('int XSync(void *d, int discard)');
  const root = x11.func('unsigned long XDefaultRootWindow(void *d)')(dpy);
  const query = x11.func('int XQueryPointer(void *d, unsigned long w, _Out_ unsigned long *r, _Out_ unsigned long *c, _Out_ int *rx, _Out_ int *ry, _Out_ int *wx, _Out_ int *wy, _Out_ uint *m)');
  const range = x11.func('int XDisplayKeycodes(void *d, _Out_ int *min, _Out_ int *max)');
  const mapping = x11.func('unsigned long *XGetKeyboardMapping(void *d, uint8 first, int n, _Out_ int *per)');
  const change = x11.func('int XChangeKeyboardMapping(void *d, int first, int per, const unsigned long *syms, int n)');
  const free = x11.func('int XFree(void *p)');
  const motion = xtst.func('int XTestFakeMotionEvent(void *d, int s, int x, int y, unsigned long t)');
  const relative = xtst.func('int XTestFakeRelativeMotionEvent(void *d, int x, int y, unsigned long t)');
  const button = xtst.func('int XTestFakeButtonEvent(void *d, uint b, int down, unsigned long t)');
  const key = xtst.func('int XTestFakeKeyEvent(void *d, uint k, int down, unsigned long t)');
  let restX = 0, restY = 0;

  /** A keycode without symbols is remapped on the fly to type characters the layout does not have. */
  const spare = (() => {
    const min = [0], max = [0], per = [0];
    range(dpy, min, max);
    const n = max[0] - min[0] + 1, p = mapping(dpy, min[0], n, per);
    const syms = koffi.decode(p, koffi.array('unsigned long', n * per[0])) as ArrayLike<number | bigint>;
    free(p);
    for (let k = n - 1; k >= 0; k--) {
      let empty = true;
      for (let i = 0; i < per[0]; i++) if (Number(syms[k * per[0] + i])) empty = false;
      if (empty) return min[0] + k;
    }
    return 0;
  })();
  const click = (b: number, times: number) => { for (let i = 0; i < Math.min(20, times); i++) { button(dpy, b, 1, 0); button(dpy, b, 0, 0); } };

  return {
    moveTo(x, y) { motion(dpy, -1, Math.round(x), Math.round(y), 0); flush(dpy); },
    moveBy(dx, dy) { relative(dpy, Math.round(dx), Math.round(dy), 0); flush(dpy); },
    button(b, down) { button(dpy, [1, 2, 3, 8, 9][b], down ? 1 : 0, 0); flush(dpy); },
    wheel(dx, dy) {
      restX += dx / 100; restY += dy / 100;
      const x = Math.trunc(restX), y = Math.trunc(restY);
      restX -= x; restY -= y;
      if (y) click(y > 0 ? 5 : 4, Math.abs(y));
      if (x) click(x > 0 ? 7 : 6, Math.abs(x));
      flush(dpy);
    },
    key(code, down) { const k = KEYS[code]?.[2] ?? -1; if (k > 0) { key(dpy, k + 8, down ? 1 : 0, 0); flush(dpy); } },
    text(s) {
      if (!spare) return;
      for (const ch of s) {
        const cp = ch.codePointAt(0)!;
        const sym = cp === 10 ? 0xff0d : cp === 9 ? 0xff09 : cp < 0x100 ? cp : 0x01000000 | cp;
        change(dpy, spare, 2, [sym, sym], 1);
        sync(dpy, 0);
        key(dpy, spare, 1, 0); key(dpy, spare, 0, 0);
        sync(dpy, 0);
      }
      change(dpy, spare, 2, [0, 0], 1);
      flush(dpy);
    },
    cursor() { const r = [0], c = [0], x = [0], y = [0], a = [0], b = [0], m = [0]; return query(dpy, root, r, c, x, y, a, b, m) ? { x: x[0], y: y[0] } : null; },
    elevated: () => true,
  };
}
