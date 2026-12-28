export interface Rect { x: number; y: number; width: number; height: number }

/** Thin OS layer. Coordinates are physical pixels of the virtual desktop. */
export interface Injector {
  moveTo(x: number, y: number): void;
  moveBy(dx: number, dy: number): void;
  button(b: number, down: boolean): void;
  /** Browser wheel deltas in pixels; positive = down / right. */
  wheel(dx: number, dy: number): void;
  key(code: string, down: boolean): void;
  text(s: string): void;
  lock?(): void;
  cursor(): { x: number; y: number } | null;
  /** Milliseconds timestamp of the last input of any origin and of our own last injection, on one clock. */
  idle?(): { lastInput: number; lastInjected: number };
  elevated(): boolean;
  blocked?(): 'elevated' | 'secure-desktop' | null;
}
