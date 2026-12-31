import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DeviceKind, Limits, Me, NewDevice } from '../shared/account.ts';
import { NAME_RE, normalizeName, passwordProblem } from '../shared/account.ts';
import { safeLabel } from '../shared/protocol.ts';
import type { ServerError } from '../shared/protocol.ts';
import { Saved } from './saved.ts';
import { check, newSecret } from './totp.ts';

const DAY = 86_400_000;
const INVITE_MS = 7 * DAY, SETUP_MS = DAY;
const IDLE_MS: Record<DeviceKind, number> = { desktop: 400 * DAY, web: 60 * DAY };
const MAX_WEB = 20;

export class OpError extends Error {
  code: ServerError; retryAfter?: number;
  constructor(code: ServerError, retryAfter?: number) { super(code); this.code = code; this.retryAfter = retryAfter; }
}

export interface User extends Limits {
  id: string; name: string; admin: boolean; created: number;
  pw?: { s: string; h: string };
  invite?: { h: string; until: number };
  /** `on`: confirmed with a code. `used`: last time step accepted, so a code cannot be replayed. */
  totp?: { s: string; on: boolean; used: number };
  used: { m: string; b: number };
}
/** One signed-in installation. Only a hash of its token is kept, so a leaked file does not let anyone in. */
export interface Device { id: string; user: string; h: string; name: string; os: string; kind: DeviceKind; code: string; seen: number; created: number; macs?: string[]; /** Network it last connected from. */ net?: string }

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const month = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };

let hashing = 0;
/** Each hash takes 32 MB, so a login flood must not run many at once. */
async function hash(pass: string, salt: string): Promise<string> {
  if (hashing >= 4) throw new OpError('rate-limited', 5);
  hashing++;
  try {
    return await new Promise((res, rej) => scrypt(pass.normalize('NFKC'), Buffer.from(salt, 'hex'), 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 << 20 }, (e, k) => (e ? rej(e) : res(k.toString('hex')))));
  } finally { hashing--; }
}
const NOBODY = { s: '00'.repeat(16), h: '' };

function limits(l: Limits): Limits {
  const n = (v: unknown, max: number) => { if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) throw new OpError('invalid'); return v; };
  if (typeof l.disabled !== 'boolean') throw new OpError('invalid');
  const label = String(l.label ?? '').trim();
  return { label: label && safeLabel(label), expires: n(l.expires, 8.64e15), maxDevices: n(l.maxDevices, 10_000), quota: n(l.quota, Number.MAX_SAFE_INTEGER), disabled: l.disabled };
}

/** One-time link that lets whoever controls the server's files choose the administrator password, also when it was forgotten. */
export function createSetup(dir: string): string {
  const token = randomBytes(24).toString('base64url');
  writeFileSync(join(dir, 'setup.json'), JSON.stringify({ h: sha(token), until: Date.now() + SETUP_MS }), { mode: 0o600 });
  return token;
}

/** Users and their signed-in devices, kept in memory and mirrored to one JSON file. */
export class Accounts {
  #file: string; #now: () => number;
  #users = new Map<string, User>();
  #devices = new Map<string, Device>();
  #saved: Saved;

  constructor(file: string, now: () => number = Date.now, log?: (m: string) => void) {
    this.#file = file; this.#now = now;
    this.#saved = new Saved(file, () => JSON.stringify({ users: [...this.#users.values()], devices: [...this.#devices.values()] }), log);
    if (existsSync(file)) {
      const j = JSON.parse(readFileSync(file, 'utf8')) as { users: User[]; devices: Device[] };
      for (const u of j.users) this.#users.set(u.id, u);
      for (const d of j.devices) if (this.#users.has(d.user)) this.#devices.set(d.id, d);
      this.prune();
    }
  }

  flush(): boolean { return this.#saved.flush(); }
  #dirty(ms = 200): void { this.#saved.soon(ms); }

  prune(): void {
    for (const d of [...this.#devices.values()]) if (d.seen < this.#now() - IDLE_MS[d.kind]) { this.#devices.delete(d.id); this.#dirty(); }
  }

  get hasAdmin(): boolean { return [...this.#users.values()].some((u) => u.admin && u.pw); }
  user(id: string): User | undefined { return this.#users.get(id); }
  named(name: unknown): User | undefined { const n = normalizeName(name); return [...this.#users.values()].find((u) => u.name === n); }
  users(): User[] { return [...this.#users.values()]; }
  device(id: string): Device | undefined { return this.#devices.get(id); }
  devices(user: string): Device[] { return [...this.#devices.values()].filter((d) => d.user === user); }
  blocked(u: User): boolean { return u.disabled || (u.expires > 0 && u.expires <= this.#now()); }

  me(u: User, device: string): Me {
    return { name: u.name, label: u.label, admin: u.admin, device, expires: u.expires, quota: u.quota, used: this.used(u), maxDevices: u.maxDevices, totp: !!u.totp?.on };
  }

  // ---------- signing in ----------

  #add(u: User, d: NewDevice): string {
    const kind: DeviceKind = d?.kind === 'desktop' ? 'desktop' : 'web';
    const mine = this.devices(u.id).filter((x) => x.kind === kind);
    if (kind === 'desktop' && u.maxDevices && mine.length >= u.maxDevices) throw new OpError('device-limit');
    // Browsers forget their token without telling us; keep only the ones used last.
    if (kind === 'web') for (const old of mine.sort((a, b) => b.seen - a.seen).slice(MAX_WEB - 1)) this.#devices.delete(old.id);
    const id = randomBytes(8).toString('hex'), secret = randomBytes(32).toString('base64url'), now = this.#now();
    this.#devices.set(id, { id, user: u.id, h: sha(secret), name: safeLabel(d?.name), os: safeLabel(d?.os, 20), kind, code: '', seen: now, created: now });
    this.#dirty();
    return `${id}.${secret}`;
  }

  async login(name: unknown, pass: unknown, d: NewDevice, code?: unknown): Promise<{ user: User; token: string }> {
    const n = normalizeName(name), u = [...this.#users.values()].find((x) => x.name === n), pw = u?.pw ?? NOBODY;
    // Unknown names cost the same time, so they cannot be told apart from wrong passwords.
    const h = await hash(typeof pass === 'string' ? pass.slice(0, 200) : '', pw.s);
    if (!u || this.#users.get(u.id) !== u || !same(h, pw.h)) throw new OpError('bad-login');
    if (this.blocked(u)) throw new OpError('disabled');
    this.#second(u, code);
    return { user: u, token: this.#add(u, d) };
  }

  #second(u: User, code: unknown): void {
    if (!u.totp?.on) return;
    if (!code) throw new OpError('code');
    const step = check(u.totp.s, code, this.#now(), u.totp.used);
    if (!step) throw new OpError('bad-code');
    u.totp.used = step;
    this.#dirty();
  }
  async #first(u: User, pass: unknown): Promise<void> {
    if (!u.pw || !same(await hash(typeof pass === 'string' ? pass.slice(0, 200) : '', u.pw.s), u.pw.h)) throw new OpError('bad-login');
  }
  /** Full proof of identity, for requests a stolen login must not be able to make. */
  async prove(u: User, pass: unknown, code: unknown): Promise<void> { await this.#first(u, pass); this.#second(u, code); }

  async totpBegin(u: User, pass: unknown): Promise<string> {
    await this.#first(u, pass);
    if (u.totp?.on) throw new OpError('exists');
    u.totp = { s: newSecret(), on: false, used: 0 };
    this.#dirty();
    return u.totp.s;
  }
  totpConfirm(u: User, code: unknown): void {
    const step = u.totp && !u.totp.on ? check(u.totp.s, code, this.#now()) : 0;
    if (!step) throw new OpError('bad-code');
    u.totp = { ...u.totp!, on: true, used: step };
    this.#dirty();
  }
  async totpEnd(u: User, pass: unknown, code: unknown): Promise<void> { await this.prove(u, pass, code); delete u.totp; this.#dirty(); }

  /** Returns the device behind a token, or null when it was removed, signed out or never existed. */
  auth(token: unknown): { user: User; device: Device } | null {
    const [id, secret] = String(token ?? '').split('.', 2);
    const device = this.#devices.get(id), user = device && this.#users.get(device.user);
    if (!device || !user || !secret || !same(sha(secret), device.h)) return null;
    this.touch(device);
    return { user, device };
  }
  /** Remembers where a signed-in device is, so that strangers cannot use up the sign-in attempts of its owner. */
  seenAt(d: Device, net: string): void { if (d.net !== net) { d.net = net; this.#dirty(); } }
  /** One of the account's own devices was last seen on this network. */
  knows(name: unknown, net: string): boolean { const u = this.named(name); return !!u && this.devices(u.id).some((d) => d.net === net); }
  touch(d: Device): void { d.seen = this.#now(); this.#dirty(30_000); }

  async claim(invite: unknown, pass: unknown, d: NewDevice): Promise<{ user: User; token: string }> {
    const h = sha(String(invite ?? '')), now = this.#now();
    const find = () => [...this.#users.values()].find((x) => x.invite && same(x.invite.h, h) && x.invite.until > now);
    const setup = join(dirname(this.#file), 'setup.json');
    const isSetup = () => { try { const j = JSON.parse(readFileSync(setup, 'utf8')); return same(String(j.h), h) && j.until > now; } catch { return false; } };
    if (!find() && !isSetup()) throw new OpError('invite');
    if (passwordProblem(pass)) throw new OpError('invalid');
    const s = randomBytes(16).toString('hex'), pw = { s, h: await hash(pass as string, s) };
    let u = find(); // again: only one of two simultaneous claims may win
    if (!u) {
      if (!isSetup()) throw new OpError('invite');
      u = [...this.#users.values()].find((x) => x.admin) ?? this.#create('admin', { label: '管理员', expires: 0, maxDevices: 0, quota: 0, disabled: false }, true);
      u.disabled = false; u.expires = 0;
      rmSync(setup);
    }
    if (this.blocked(u)) throw new OpError('disabled');
    delete u.invite;
    delete u.totp; // the link also helps whoever lost the phone with their codes
    u.pw = pw;
    this.#dirty();
    return { user: u, token: this.#add(u, d) };
  }

  async setPassword(u: User, old: unknown, pass: unknown): Promise<void> {
    if (passwordProblem(pass)) throw new OpError('invalid');
    await this.#first(u, old);
    const s = randomBytes(16).toString('hex');
    u.pw = { s, h: await hash(pass as string, s) };
    this.#dirty();
  }

  // ---------- devices ----------

  /** Called once the device has proved it owns the key behind `code`, so older entries for the same computer are leftovers. */
  bind(d: Device, code: string): string[] {
    const gone: string[] = [];
    for (const x of [...this.#devices.values()]) if (x !== d && x.code === code) { this.#devices.delete(x.id); gone.push(x.id); }
    if (d.code !== code || gone.length) { d.code = code; this.#dirty(); }
    return gone;
  }
  rename(d: Device, name: unknown): void { d.name = safeLabel(name); this.#dirty(); }
  setMacs(d: Device, l: unknown): void {
    const macs = Array.isArray(l) ? [...new Set(l.filter((m): m is string => typeof m === 'string' && /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(m)))].slice(0, 8) : [];
    if (macs.join() !== (d.macs ?? []).join()) { d.macs = macs; this.#dirty(); }
  }
  removeDevice(id: string): void { if (this.#devices.delete(id)) this.#dirty(); }

  // ---------- administration ----------

  #create(name: string, l: Limits, admin = false): User {
    if (!NAME_RE.test(name)) throw new OpError('invalid');
    if ([...this.#users.values()].some((u) => u.name === name)) throw new OpError('exists');
    const u: User = { id: randomBytes(6).toString('hex'), name, admin, created: this.#now(), used: { m: '', b: 0 }, ...limits(l) };
    this.#users.set(u.id, u);
    this.#dirty();
    return u;
  }
  add(name: unknown, l: Limits): User { return this.#create(normalizeName(name), l); }
  edit(u: User, l: Limits): void {
    const next = limits(l);
    if (u.admin && (next.disabled || next.expires)) throw new OpError('forbidden'); // never lock out the only administrator
    Object.assign(u, next);
    this.#dirty();
  }
  invite(u: User): string {
    const token = randomBytes(24).toString('base64url');
    u.invite = { h: sha(token), until: this.#now() + INVITE_MS };
    this.#dirty();
    return token;
  }
  remove(u: User): void {
    if (u.admin) throw new OpError('forbidden');
    this.#users.delete(u.id);
    for (const d of this.devices(u.id)) this.#devices.delete(d.id);
    this.#dirty();
  }

  // ---------- relay traffic ----------

  used(u: User): number { return u.used.m === month(this.#now()) ? u.used.b : 0; }
  overQuota(u: User): boolean { return u.quota > 0 && this.used(u) >= u.quota; }
  /** True when this traffic is what used up the monthly allowance. */
  addUsage(id: string, bytes: number): boolean {
    const u = this.#users.get(id);
    if (!u) return false;
    const before = this.overQuota(u);
    u.used = { m: month(this.#now()), b: this.used(u) + bytes };
    this.#dirty(30_000);
    return !before && this.overQuota(u);
  }
}
