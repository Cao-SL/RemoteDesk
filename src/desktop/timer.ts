import koffi from 'koffi';

let set: ((on: boolean) => void) | null = null;
/**
 * Windows wakes sleeping programs every 15.6 ms unless asked otherwise. Screen capture waits 16.7 ms between two pictures, so it
 * would miss every other tick and deliver about 34 a second instead of 60 (test/local/capture.cjs).
 * Costs some battery, so only while somebody watches.
 */
export function fineTimers(on = true): void {
  if (process.platform !== 'win32') return;
  try {
    if (!set) {
      const winmm = koffi.load('winmm.dll'), k32 = koffi.load('kernel32.dll');
      const begin = winmm.func('uint32 __stdcall timeBeginPeriod(uint32 ms)'), end = winmm.func('uint32 __stdcall timeEndPeriod(uint32 ms)');
      koffi.struct('POWER_THROTTLING', { Version: 'uint32', ControlMask: 'uint32', StateMask: 'uint32' });
      const self = k32.func('void * __stdcall GetCurrentProcess()'), info = k32.func('bool __stdcall SetProcessInformation(void *p, int cls, _In_ POWER_THROTTLING *i, uint32 size)');
      // Windows 11 ignores the request of programs whose windows are hidden, unless told not to.
      set = (v) => { info(self(), 4, { Version: 1, ControlMask: v ? 4 : 0, StateMask: 0 }, 12); v ? begin(1) : end(1); };
    }
    set(on);
  } catch (e) { console.error('timer', e); }
}
