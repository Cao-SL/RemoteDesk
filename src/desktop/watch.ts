/**
 * Notices when something that should report every few seconds has stopped. A window that hangs does not end by itself, and from
 * outside it even looks connected. Only time during which this process ran itself counts, so waking up from sleep is no alarm.
 */
export class Watch {
  #quiet = 0; #limit: number; #hung: () => void;
  constructor(limitMs: number, hung: () => void) { this.#limit = limitMs; this.#hung = hung; }
  alive(): void { this.#quiet = 0; }
  /** Call regularly; `ms` is the planned interval, not what really went by. */
  tick(ms: number): void { this.#quiet += ms; if (this.#quiet >= this.#limit) { this.#quiet = 0; this.#hung(); } }
}
