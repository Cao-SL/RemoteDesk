/** Wire types shared by the server, the host (controlled side) and the viewer (controlling side). */

import type { Auth, DeviceInfo, Me, Op } from './account.ts';

export const APP_NAME = '随控';
export const PROTOCOL = 2;
export const MAX_WS_MESSAGE = 96 * 1024;
export const ID_RE = /^[1-9]\d{8}$/;

export const normalizeId = (s: string): string => s.replace(/[\s-]/g, '');
export const formatId = (id: string): string => id.replace(/(\d{3})(?=\d)/g, '$1 ');

// ---------- client <-> signaling server ----------

export interface IceServer { urls: string[]; username?: string; credential?: string }

export type ClientMsg =
  | ({ t: 'hello'; v: number } & Auth)
  | { t: 'call'; n: number; op: Op; a: unknown }
  | { t: 'register'; pub: string; sig: string }
  | { t: 'connect'; target: string }
  | { t: 'relay'; sid: string; d: string }
  | { t: 'grant'; sid: string }
  | { t: 'ice'; sid: string }
  /** `final`: the host ended the session on purpose, so an assistance ticket is used up. */
  | { t: 'close'; sid: string; final?: boolean }
  | { t: 'ping' };

export type ServerError =
  | 'version' | 'unavailable' | 'rate-limited' | 'bad-request' | 'busy' | 'replaced'
  | 'login' | 'bad-login' | 'code' | 'bad-code' | 'disabled' | 'ticket' | 'invite' | 'device-limit' | 'forbidden' | 'exists' | 'invalid';

export type ServerMsg =
  | { t: 'challenge'; v: number; nonce: string }
  | { t: 'ready'; me?: Me }
  | { t: 'result'; n: number; d: unknown }
  | { t: 'refused'; n: number; code: ServerError; retryAfter?: number }
  | { t: 'devices'; list: DeviceInfo[] }
  | { t: 'registered'; id: string }
  /** `device`: which device of the account is connecting; absent for a helper with a ticket. */
  | { t: 'incoming'; sid: string; ip: string; guest: boolean; device?: string }
  | { t: 'connected'; sid: string }
  | { t: 'relay'; sid: string; d: string }
  /** `quota`: no relay offered because the account used up its monthly traffic. */
  | { t: 'ice'; sid: string; servers: IceServer[]; quota?: boolean }
  | { t: 'closed'; sid: string }
  /** To computers of the same account: one of these may be asleep on your network. */
  | { t: 'wake'; macs: string[] }
  | { t: 'pong' }
  | { t: 'error'; code: ServerError; retryAfter?: number };

// ---------- end-to-end encrypted signals (inside `relay`, server cannot read them) ----------

export type Signal =
  | { t: 'waiting' }
  | { t: 'accepted' }
  | { t: 'denied' }
  | { t: 'sdp'; type: 'offer' | 'answer'; sdp: string }
  | { t: 'cand'; c: RTCIceCandidateInit | null }
  | { t: 'restart' }
  | { t: 'bye'; reason?: string };

// ---------- peer <-> peer control channel ----------

export interface Permissions { control: boolean; clipboard: boolean; files: boolean; audio: boolean }

export interface DisplayInfo { id: string; name: string; width: number; height: number; primary: boolean }

export type Quality = 'smooth' | 'balanced' | 'sharp' | 'original';

export interface HostInfo {
  name: string; platform: string; displays: DisplayInfo[]; display: string;
  perms: Permissions; elevated: boolean;
  /** Ctrl+Alt+Del is available (Windows with the installed service). */
  cad?: boolean;
  /** This viewer may black out the monitors of the controlled computer. */
  hide?: boolean;
}

export type Shortcut = 'task-manager' | 'lock' | 'desktop' | 'alt-tab' | 'alt-f4' | 'win' | 'explorer' | 'run' | 'cad';

/** viewer -> host, reliable */
export type ToHost =
  | { t: 'view'; quality: Quality; fps: number; maxW: number; maxH: number }
  | { t: 'display'; id: string }
  | { t: 'clip'; text: string }
  | { t: 'trust'; pub: string }
  | { t: 'shortcut'; k: Shortcut }
  | { t: 'audio'; on: boolean }
  | { t: 'hide'; on: boolean }
  | { t: 'ping'; n: number };

/** host -> viewer, reliable */
export type ToViewer =
  | ({ t: 'info'; resume: string } & HostInfo)
  | { t: 'perms'; perms: Permissions }
  | { t: 'displays'; displays: DisplayInfo[]; display: string }
  | { t: 'clip'; text: string }
  | { t: 'trusted'; hostPub: string }
  | { t: 'trust-denied' }
  /** The monitors of the controlled computer are black (or not any more). */
  | { t: 'hidden'; on: boolean }
  | { t: 'local-active'; on: boolean }
  /** The host user moved the cursor; keeps touch-pad style viewers in sync. */
  | { t: 'cur'; x: number; y: number }
  | { t: 'blocked'; reason: 'elevated' | 'secure-desktop' }
  | { t: 'capture-error'; message: string }
  /** Also sent peer to peer, so ending a session works while the signaling server is unreachable. */
  | { t: 'bye'; reason: string }
  | { t: 'pong'; n: number };

// ---------- input ----------

/** Mouse positions are normalised to the shared display (0..1). Moves carry a sequence so stale ones are dropped. */
export type InputMsg =
  | { t: 'm'; x: number; y: number; s: number }
  | { t: 'r'; dx: number; dy: number }
  | { t: 'b'; b: 0 | 1 | 2 | 3 | 4; d: boolean; x?: number; y?: number }
  | { t: 'w'; dx: number; dy: number }
  | { t: 'k'; c: string; d: boolean }
  | { t: 'x'; s: string }
  | { t: 'up' };

const num = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

/** Strict validation: whatever comes off the network is rebuilt field by field before it reaches the OS. */
export function parseInput(raw: unknown): InputMsg | null {
  if (typeof raw !== 'string' || raw.length > 4096) return null;
  let m: any;
  try { m = JSON.parse(raw); } catch { return null; }
  if (!m || typeof m !== 'object') return null;
  switch (m.t) {
    case 'm': return num(m.x, 0, 1) && num(m.y, 0, 1) && num(m.s, 0, Number.MAX_SAFE_INTEGER) ? { t: 'm', x: m.x, y: m.y, s: m.s } : null;
    case 'r': return num(m.dx, -4000, 4000) && num(m.dy, -4000, 4000) ? { t: 'r', dx: m.dx, dy: m.dy } : null;
    case 'b': {
      if (![0, 1, 2, 3, 4].includes(m.b) || typeof m.d !== 'boolean') return null;
      const pos = num(m.x, 0, 1) && num(m.y, 0, 1);
      return pos ? { t: 'b', b: m.b, d: m.d, x: m.x, y: m.y } : { t: 'b', b: m.b, d: m.d };
    }
    case 'w': return num(m.dx, -6000, 6000) && num(m.dy, -6000, 6000) ? { t: 'w', dx: m.dx, dy: m.dy } : null;
    case 'k': return typeof m.c === 'string' && /^[A-Za-z0-9]{1,24}$/.test(m.c) && typeof m.d === 'boolean' ? { t: 'k', c: m.c, d: m.d } : null;
    case 'x': return typeof m.s === 'string' && m.s.length > 0 && m.s.length <= 1000 ? { t: 'x', s: m.s } : null;
    case 'up': return { t: 'up' };
    default: return null;
  }
}

export const MAX_CLIP = 200_000;

export function parseToHost(raw: unknown): ToHost | null {
  if (typeof raw !== 'string' || raw.length > MAX_CLIP * 6 + 100) return null;
  let m: any;
  try { m = JSON.parse(raw); } catch { return null; }
  if (!m || typeof m !== 'object') return null;
  switch (m.t) {
    case 'view':
      return ['smooth', 'balanced', 'sharp', 'original'].includes(m.quality) && num(m.fps, 5, 144) && num(m.maxW, 100, 16384) && num(m.maxH, 100, 16384)
        ? { t: 'view', quality: m.quality, fps: m.fps, maxW: m.maxW, maxH: m.maxH } : null;
    case 'display': return typeof m.id === 'string' && m.id.length <= 64 ? { t: 'display', id: m.id } : null;
    case 'clip': return typeof m.text === 'string' && m.text.length <= MAX_CLIP ? { t: 'clip', text: m.text } : null;
    case 'trust': return typeof m.pub === 'string' && m.pub.length <= 200 ? { t: 'trust', pub: m.pub } : null;
    case 'shortcut':
      return ['task-manager', 'lock', 'desktop', 'alt-tab', 'alt-f4', 'win', 'explorer', 'run', 'cad'].includes(m.k) ? { t: 'shortcut', k: m.k } : null;
    case 'audio': return typeof m.on === 'boolean' ? { t: 'audio', on: m.on } : null;
    case 'hide': return typeof m.on === 'boolean' ? { t: 'hide', on: m.on } : null;
    case 'ping': return num(m.n, 0, Number.MAX_SAFE_INTEGER) ? { t: 'ping', n: m.n } : null;
    default: return null;
  }
}

/** Strips anything that could fake extra UI lines (control and bidi characters) from peer-supplied labels. */
export function safeLabel(v: unknown, max = 40): string {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '').trim().slice(0, max) || '未知设备';
}
