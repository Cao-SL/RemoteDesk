/** Accounts: who may use this server. Being signed in never grants control of a computer; that still takes its password. */

export const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}@._-]{1,39}$/u;
export const normalizeName = (s: unknown): string => String(s ?? '').normalize('NFKC').trim().toLowerCase();

/** null when acceptable; also used for the permanent device password. */
export function passwordProblem(p: unknown, what = '密码'): string | null {
  if (typeof p !== 'string' || p.length > 200 || p.replace(/\s/g, '').length < 8) return `${what}至少 8 位`;
  if (/^\d+$/.test(p.replace(/\s/g, '')) || new Set(p).size < 4) return '密码过于简单，请混合使用字母和数字';
  return null;
}

/** A signed-in device, or a helper holding a one-time ticket for a single computer. */
export type Auth = { token: string } | { ticket: string; guest: string };

export type DeviceKind = 'desktop' | 'web';
export interface NewDevice { name: string; os: string; kind: DeviceKind }

export interface Me {
  name: string; label: string; admin: boolean; device: string;
  /** Milliseconds since 1970; 0 means never. */
  expires: number;
  /** 0 means unlimited. Bytes relayed per calendar month. */
  quota: number; used: number;
  maxDevices: number;
  /** Two-step verification is on. */
  totp: boolean;
}

export interface DeviceInfo { id: string; name: string; os: string; kind: DeviceKind; code: string; online: boolean; seen: number; self: boolean;
  /** Off, but another computer of the account is on and could wake it. */
  wake: boolean }

export interface Limits { label: string; expires: number; maxDevices: number; quota: number; disabled: boolean }
export interface UserInfo extends Limits {
  id: string; name: string; admin: boolean; used: number; created: number; seen: number;
  /** False until the owner has opened the invitation and chosen a password. */
  active: boolean;
  totp: boolean;
  computers: number; online: number;
}

export type AuditOp = 'add' | 'edit' | 'invite' | 'signout' | 'remove' | 'backup' | 'device' | 'claim' | 'login' | 'password' | 'totp-on' | 'totp-off' | 'setup' | 'restore' | 'login-failed';
/** `code` and `disabled` mean that the password was right. `limited`: turned away before it was looked at. `many`: from too many addresses to list. */
export type FailReason = 'password' | 'unknown' | 'code' | 'disabled' | 'limited' | 'many';
/** Something that was done to an account or a device. Names are kept as they were, so it can still be read after they are gone. */
export interface AuditEntry {
  at: number; op: AuditOp;
  /** Account that did it, from which of its devices and address. Empty: on the server itself. */
  who: string; device?: string; ip?: string;
  /** Account it was done to. */
  target?: string;
  /** Name of the removed device, or how many were signed out. */
  item?: string;
  /** What was different before and after. */
  /** Of a failed sign-in, and how many more like it followed the first within ten minutes. */
  reason?: FailReason; more?: number;
  changes?: { [K in keyof Limits]?: [Limits[K] | null, Limits[K]] };
}

/** Requests over the signaling connection. Only `login` and `claim` work before signing in. */
export interface Ops {
  login: { in: { user: string; pass: string; code?: string; device: NewDevice }; out: { token: string; name: string } };
  /** Opens an invitation (or the administrator's setup link): choose a password and sign in. */
  claim: { in: { invite: string; pass: string; device: NewDevice }; out: { token: string; name: string; admin: boolean } };
  logout: { in: {}; out: {} };
  password: { in: { old: string; pass: string; others: boolean }; out: {} };
  /** Two-step verification: get a secret, confirm it with a first code, switch it off again. */
  totp: { in: { pass: string }; out: { secret: string; uri: string } };
  totpOn: { in: { code: string }; out: {} };
  totpOff: { in: { pass: string; code: string }; out: {} };
  /** Also subscribes to changes. */
  devices: { in: {}; out: DeviceInfo[] };
  removeDevice: { in: { id: string }; out: {} };
  rename: { in: { name: string }; out: {} };
  /** Tells the server how this computer can be woken. */
  macs: { in: { macs: string[] }; out: {} };
  /** Other computers of the account that are on send the wake-up call; resolves to how many were asked. */
  wake: { in: { id: string }; out: { asked: number } };
  assist: { in: {}; out: { ticket: string; until: number } };
  /** `failed`: sign-ins that failed within 24 hours. */
  users: { in: {}; out: { users: UserInfo[]; online: number; sessions: number; backup: number; failed: number } };
  /** Everything needed to restore the service. Asks for the password again, as it holds everyone's password hashes. */
  backup: { in: { pass: string; code?: string }; out: { name: string; text: string } };
  /** What was done to accounts and devices, newest first. `before`: time of the last entry already there. */
  audit: { in: { before?: number; find?: string; /** Only failed sign-ins. */ failed?: boolean }; out: { list: AuditEntry[]; more: boolean } };
  addUser: { in: { name: string } & Limits; out: { id: string; invite: string } };
  editUser: { in: { id: string } & Limits; out: {} };
  /** New invitation for an existing account; signed-in devices stay signed in. */
  invite: { in: { id: string }; out: { invite: string } };
  signOutUser: { in: { id: string }; out: {} };
  removeUser: { in: { id: string }; out: {} };
}
export type Op = keyof Ops;
