import koffi from 'koffi';
import { KEYS } from './keymap.ts';
import type { Injector } from './types.ts';

const MOVE = 0x1, ABSOLUTE = 0x8000, VIRTUALDESK = 0x4000, WHEEL = 0x800, HWHEEL = 0x1000;
const BTN: readonly [number, number, number][] = [[0x2, 0x4, 0], [0x20, 0x40, 0], [0x8, 0x10, 0], [0x80, 0x100, 1], [0x80, 0x100, 2]];
const KEYUP = 0x2, UNICODE = 0x4, SCANCODE = 0x8, EXTENDED = 0x1;

/** `via`: the helper of the Windows service, which also reaches administrator windows and the protected desktop. False when it is not there. */
export function createWindowsInjector(via: (events: number[][]) => boolean = () => false): Injector {
  const user32 = koffi.load('user32.dll'), kernel32 = koffi.load('kernel32.dll'), shell32 = koffi.load('shell32.dll'), advapi32 = koffi.load('advapi32.dll');
  const MOUSEINPUT = koffi.struct('MOUSEINPUT', { dx: 'int32', dy: 'int32', mouseData: 'int32', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t' });
  const KEYBDINPUT = koffi.struct('KEYBDINPUT', { wVk: 'uint16', wScan: 'uint16', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t' });
  const U = koffi.union('INPUT_U', { mi: MOUSEINPUT, ki: KEYBDINPUT });
  const INPUT = koffi.struct('INPUT', { type: 'uint32', u: U });
  koffi.struct('POINT', { x: 'int32', y: 'int32' });
  koffi.struct('LASTINPUTINFO', { cbSize: 'uint32', dwTime: 'uint32' });
  const SendInput = user32.func('uint32 __stdcall SendInput(uint32 n, _In_ INPUT *in, int size)');
  const GetSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int i)');
  const GetCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ POINT *p)');
  const GetLastInputInfo = user32.func('bool __stdcall GetLastInputInfo(_Inout_ LASTINPUTINFO *p)');
  const LockWorkStation = user32.func('bool __stdcall LockWorkStation()');
  const GetForegroundWindow = user32.func('void * __stdcall GetForegroundWindow()');
  const GetWindowThreadProcessId = user32.func('uint32 __stdcall GetWindowThreadProcessId(void *h, _Out_ uint32 *pid)');
  const OpenInputDesktop = user32.func('void * __stdcall OpenInputDesktop(uint32 f, bool inherit, uint32 access)');
  const CloseDesktop = user32.func('bool __stdcall CloseDesktop(void *h)');
  const GetTickCount = kernel32.func('uint32 __stdcall GetTickCount()');
  const OpenProcess = kernel32.func('void * __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)');
  const CloseHandle = kernel32.func('bool __stdcall CloseHandle(void *h)');
  const OpenProcessToken = advapi32.func('bool __stdcall OpenProcessToken(void *p, uint32 access, _Out_ void **tok)');
  const GetTokenInformation = advapi32.func('bool __stdcall GetTokenInformation(void *tok, int cls, _Out_ uint32 *out, uint32 len, _Out_ uint32 *ret)');
  const isAdmin = !!shell32.func('bool __stdcall IsUserAnAdmin()')();
  const SIZE = koffi.sizeof(INPUT);
  let lastInjected = 0;

  const send = (list: number[][]) => {
    if (!via(list)) {
      const real = list.map(([k, a, b, c, f]) => (k === 2 ? { type: 1, u: { ki: { wVk: 0, wScan: a, dwFlags: b, time: 0, dwExtraInfo: 0 } } } : { type: 0, u: { mi: { ...(k === 0 ? absolute(a, b) : { dx: a, dy: b }), mouseData: c, dwFlags: f, time: 0, dwExtraInfo: 0 } } }));
      SendInput(real.length, real, SIZE);
    }
    lastInjected = GetTickCount();
  };
  const absolute = (x: number, y: number) => {
    const vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    // Aim at the pixel centre: the OS truncates when mapping 0..65535 back to pixels.
    return { dx: Math.floor(((x - vx + 0.5) * 65536) / vw), dy: Math.floor(((y - vy + 0.5) * 65536) / vh) };
  };
  const mouse = (dx: number, dy: number, data: number, flags: number) => [1, dx, dy, data, flags];
  const kbd = (scan: number, flags: number) => [2, scan, flags, 0, 0];
  // Trackpads send many tiny deltas; carry the remainder so slow scrolling is not rounded away.
  let restX = 0, restY = 0;

  return {
    moveTo(x, y) { send([[0, x, y, 0, MOVE | ABSOLUTE | VIRTUALDESK]]); },
    moveBy(dx, dy) { send([mouse(Math.round(dx), Math.round(dy), 0, MOVE)]); },
    button(b, down) { const [d, u, data] = BTN[b]; send([mouse(0, 0, data, down ? d : u)]); },
    wheel(dx, dy) {
      restY += -dy * 1.2; restX += dx * 1.2; // 100 px of browser delta = one 120-unit notch
      const wy = Math.trunc(restY), wx = Math.trunc(restX);
      restY -= wy; restX -= wx;
      const out = [];
      if (wy) out.push(mouse(0, 0, wy, WHEEL));
      if (wx) out.push(mouse(0, 0, wx, HWHEEL));
      if (out.length) send(out);
    },
    key(code, down) {
      const sc = KEYS[code]?.[0] ?? -1;
      if (sc < 0) return;
      send([kbd(sc & 0xff, SCANCODE | (sc > 0xff ? EXTENDED : 0) | (down ? 0 : KEYUP))]);
    },
    text(s) {
      const out: number[][] = [];
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c === 10 || c === 13) { if (c === 13 && s.charCodeAt(i + 1) === 10) continue; out.push(kbd(0x1c, SCANCODE), kbd(0x1c, SCANCODE | KEYUP)); }
        else out.push(kbd(c, UNICODE), kbd(c, UNICODE | KEYUP));
      }
      for (let i = 0; i < out.length; i += 64) send(out.slice(i, i + 64));
    },
    lock() { LockWorkStation(); },
    cursor() { const p = {} as { x: number; y: number }; return GetCursorPos(p) ? { x: p.x, y: p.y } : null; },
    idle() {
      const i = { cbSize: 8, dwTime: 0 };
      GetLastInputInfo(i);
      return { lastInput: i.dwTime, lastInjected };
    },
    elevated: () => isAdmin,
    blocked() {
      if (via([])) return null;
      const desk = OpenInputDesktop(0, false, 0x1);
      if (!desk) return 'secure-desktop';
      CloseDesktop(desk);
      if (isAdmin) return null;
      const w = GetForegroundWindow();
      if (!w) return null;
      const pid = [0];
      GetWindowThreadProcessId(w, pid);
      const p = OpenProcess(0x1000, false, pid[0]);
      if (!p) return null;
      try {
        const tok = [null];
        if (!OpenProcessToken(p, 0x8, tok)) return 'elevated'; // tokens of higher-integrity processes are not readable
        const out = [0], ret = [0];
        const ok = GetTokenInformation(tok[0], 20, out, 4, ret);
        CloseHandle(tok[0]);
        return ok && out[0] ? 'elevated' : null;
      } finally { CloseHandle(p); }
    },
  };
}
