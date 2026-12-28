/**
 * End-to-end authentication between viewer and host.
 *
 * The signaling server is treated as hostile: it only forwards opaque strings. A password-authenticated key
 * exchange (CPace over ristretto255) turns the short device password into a strong session key without giving
 * the server - or anyone recording traffic - anything they could brute-force offline. SDP (with the DTLS
 * fingerprints) and ICE candidates then travel under that key, so the WebRTC media itself cannot be MITM'd.
 *
 *   A1  viewer -> host   shares / trusted-device key, nonce
 *   B1  host -> viewer   shares, nonce
 *   A2  viewer -> host   proof of key          (host counts a failed attempt here)
 *   B2  host -> viewer   proof of key          (viewer refuses a server pretending to be the host)
 */
import { ristretto255, ristretto255_hasher, x25519 } from '@noble/curves/ed25519.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { expand, extract } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { b64, concat, equal, fromUtf8, lv, random, unb64, utf8 } from './bytes.ts';
import { safeLabel } from './protocol.ts';
import type { Identity } from './identity.ts';
import { verifySig } from './identity.ts';

const Point = ristretto255.Point;
const ORDER: bigint = Point.Fn.ORDER;

export type PasswordKind = 'temp' | 'perm';
export type AuthKind = PasswordKind | 'resume' | 'trust';
export type AuthFailure = 'bad-password' | 'locked' | 'not-trusted' | 'host-unverified' | 'protocol' | 'timeout' | 'busy';

export class AuthError extends Error {
  code: AuthFailure;
  retryAfter?: number;
  constructor(code: AuthFailure, retryAfter?: number) { super(code); this.code = code; this.retryAfter = retryAfter; }
}

/** Case-insensitive for the generated temp password; whitespace is never significant. */
export const normalizePassword = (s: string): string => s.normalize('NFKC').replace(/\s/g, '');

/** Memory-hard so that a leaked host config does not directly reveal the password. */
export function stretchPassword(password: string, deviceId: string): Promise<Uint8Array> {
  return scryptAsync(utf8(normalizePassword(password)), utf8(`suidesk/pw/${deviceId}`), { N: 2 ** 15, r: 8, p: 1, dkLen: 32, asyncTick: 20 });
}

// ---------- CPace ----------

function generator(secret: Uint8Array, kind: string, deviceId: string, sid: string) {
  // Zero padding puts the secret in its own hash block, as in draft-irtf-cfrg-cpace.
  const head = lv('CPace-suidesk-v1', secret);
  const pad = new Uint8Array(Math.max(0, 128 - head.length));
  const h = sha512(concat(head, pad, lv(kind, deviceId, sid)));
  return ristretto255_hasher.deriveToCurve!(h);
}

function randomScalar(): bigint {
  for (;;) {
    let n = 0n;
    for (const b of random(64)) n = (n << 8n) | BigInt(b);
    n %= ORDER;
    if (n !== 0n) return n;
  }
}

interface Share { y: bigint; Y: Uint8Array }

function makeShare(secret: Uint8Array, kind: string, deviceId: string, sid: string): Share {
  const y = randomScalar();
  return { y, Y: generator(secret, kind, deviceId, sid).multiply(y).toBytes() };
}

function sharedPoint(y: bigint, peer: Uint8Array): Uint8Array {
  const P = Point.fromBytes(peer); // rejects non-canonical encodings
  if (P.equals(Point.ZERO)) throw new AuthError('protocol');
  const K = P.multiply(y);
  if (K.equals(Point.ZERO)) throw new AuthError('protocol');
  return K.toBytes();
}

interface Keys { confA: Uint8Array; confB: Uint8Array; aToB: Uint8Array; bToA: Uint8Array }

function deriveKeys(shared: Uint8Array, kind: string, transcript: Uint8Array): Keys {
  const prk = extract(sha256, lv('suidesk-isk', kind, shared), transcript);
  const k = (info: string) => expand(sha256, prk, utf8(info), 32);
  return { confA: k('confirm-viewer'), confB: k('confirm-host'), aToB: k('viewer-to-host'), bToA: k('host-to-viewer') };
}

const confirm = (key: Uint8Array, role: string, transcript: Uint8Array) => hmac(sha256, key, lv(role, transcript));
const hashTranscript = (sid: string, id: string, a1: string, b1: string) => sha256(lv('suidesk-transcript', sid, id, a1, b1));

// ---------- encrypted signaling ----------

/** Ordered AEAD channel. Counter nonces make replay, reordering and dropping detectable. */
export class SecureChannel {
  #tx: Uint8Array; #rx: Uint8Array; #txN = 0; #rxN = 0;
  constructor(tx: Uint8Array, rx: Uint8Array) { this.#tx = tx; this.#rx = rx; }

  static #nonce(n: number): Uint8Array {
    const b = new Uint8Array(24);
    new DataView(b.buffer).setBigUint64(16, BigInt(n));
    return b;
  }
  seal(obj: unknown): string {
    return 'e.' + b64(xchacha20poly1305(this.#tx, SecureChannel.#nonce(this.#txN++)).encrypt(utf8(JSON.stringify(obj))));
  }
  open<T>(msg: string): T {
    if (!msg.startsWith('e.')) throw new AuthError('protocol');
    const plain = xchacha20poly1305(this.#rx, SecureChannel.#nonce(this.#rxN)).decrypt(unb64(msg.slice(2)));
    this.#rxN++;
    return JSON.parse(fromUtf8(plain)) as T;
  }
}

// ---------- messages ----------

interface A1 {
  t: 'a1'; n: string; name: string; os: string;
  pw?: { temp: string; perm: string };
  resume?: { rid: string; Y: string };
  trust?: { pub: string; eph: string };
}
interface B1 { t: 'b1'; n: string; pw?: { temp: string; perm: string }; resume?: string; trust?: string }
interface A2 { t: 'a2'; mac: Record<string, string>; sig?: string }
interface B2 { t: 'b2'; kind: AuthKind; mac: string; sig?: string }
interface Fail { t: 'fail'; code: AuthFailure; retryAfter?: number }

function parse<T extends { t: string }>(raw: string, t: T['t']): T {
  let m: any;
  try { m = JSON.parse(raw); } catch { throw new AuthError('protocol'); }
  if (m?.t === 'fail') {
    const f = m as Fail;
    const known: AuthFailure[] = ['bad-password', 'locked', 'not-trusted', 'busy', 'timeout'];
    throw new AuthError(known.includes(f.code) ? f.code : 'protocol', Number(f.retryAfter) || undefined);
  }
  if (m?.t !== t) throw new AuthError('protocol');
  return m as T;
}

export interface Io { send(msg: string): void; recv(): Promise<string> }

// ---------- viewer side ----------

export type Credential =
  | { type: 'password'; password: string }
  | { type: 'resume'; rid: string; secret: Uint8Array }
  | { type: 'trust'; identity: Identity; hostPub: string };

export interface ViewerAuth { kind: AuthKind; channel: SecureChannel }

export async function authenticateViewer(
  io: Io, sid: string, deviceId: string, cred: Credential, me: { name: string; os: string },
): Promise<ViewerAuth> {
  const a1: A1 = { t: 'a1', n: b64(random(16)), name: me.name, os: me.os };
  const shares: Partial<Record<AuthKind, Share>> = {};
  let eph: Uint8Array | undefined;

  if (cred.type === 'password') {
    const secret = await stretchPassword(cred.password, deviceId);
    shares.temp = makeShare(secret, 'temp', deviceId, sid);
    shares.perm = makeShare(secret, 'perm', deviceId, sid);
    a1.pw = { temp: b64(shares.temp.Y), perm: b64(shares.perm.Y) };
  } else if (cred.type === 'resume') {
    shares.resume = makeShare(cred.secret, 'resume', deviceId, sid);
    a1.resume = { rid: cred.rid, Y: b64(shares.resume.Y) };
  } else {
    eph = x25519.utils.randomSecretKey();
    a1.trust = { pub: cred.identity.pub, eph: b64(x25519.getPublicKey(eph)) };
  }

  const a1raw = JSON.stringify(a1);
  io.send(a1raw);
  const b1raw = await io.recv();
  const b1 = parse<B1>(b1raw, 'b1');
  const T = hashTranscript(sid, deviceId, a1raw, b1raw);

  const keys: Partial<Record<AuthKind, Keys>> = {};
  try {
    if (b1.pw && shares.temp && shares.perm) {
      keys.temp = deriveKeys(sharedPoint(shares.temp.y, unb64(b1.pw.temp, 32)), 'temp', T);
      keys.perm = deriveKeys(sharedPoint(shares.perm.y, unb64(b1.pw.perm, 32)), 'perm', T);
    } else if (b1.resume && shares.resume) {
      keys.resume = deriveKeys(sharedPoint(shares.resume.y, unb64(b1.resume, 32)), 'resume', T);
    } else if (b1.trust && eph) {
      keys.trust = deriveKeys(x25519.getSharedSecret(eph, unb64(b1.trust, 32)), 'trust', T);
    } else throw new AuthError('protocol');
  } catch (e) { throw e instanceof AuthError ? e : new AuthError('protocol'); }

  const a2: A2 = { t: 'a2', mac: {} };
  for (const [k, v] of Object.entries(keys)) a2.mac[k] = b64(confirm(v.confA, 'viewer', T));
  if (cred.type === 'trust') a2.sig = await cred.identity.sign(lv('suidesk-trust-viewer', T));
  io.send(JSON.stringify(a2));

  const b2 = parse<B2>(await io.recv(), 'b2');
  const k = Object.hasOwn(keys, b2.kind) ? keys[b2.kind] : undefined;
  if (!k || !equal(confirm(k.confB, 'host', T), unb64(b2.mac))) throw new AuthError('host-unverified');
  if (cred.type === 'trust') {
    if (!b2.sig || !(await verifySig(cred.hostPub, lv('suidesk-trust-host', T), b2.sig))) throw new AuthError('host-unverified');
  }
  return { kind: b2.kind, channel: new SecureChannel(k.aToB, k.bToA) };
}

// ---------- host side ----------

export interface HostAuthPolicy {
  deviceId: string;
  identity: Identity;
  /** Stretched secrets; null when that password is disabled. */
  secrets(): { temp: Uint8Array | null; perm: Uint8Array | null };
  resumeSecret(rid: string): Uint8Array | null;
  isTrusted(pub: string): boolean;
  lockedFor(): number;
  onFailure(kind: 'password' | 'resume' | 'trust'): void;
  onSuccess(kind: AuthKind): void;
}

export interface HostAuth { kind: AuthKind; channel: SecureChannel; peer: { name: string; os: string; pub?: string; rid?: string } }

export async function authenticateHost(io: Io, sid: string, policy: HostAuthPolicy): Promise<HostAuth> {
  const fail = (code: AuthFailure, retryAfter?: number): never => {
    io.send(JSON.stringify({ t: 'fail', code, retryAfter } satisfies Fail));
    throw new AuthError(code, retryAfter);
  };

  const a1raw = await io.recv();
  const a1 = parse<A1>(a1raw, 'a1');
  const peer: HostAuth['peer'] = { name: safeLabel(a1.name), os: safeLabel(a1.os, 20) };
  const b1: B1 = { t: 'b1', n: b64(random(16)) };
  const id = policy.deviceId;
  const derive: Partial<Record<AuthKind, (T: Uint8Array) => Keys>> = {};
  let enabled: Partial<Record<AuthKind, boolean>> = {};

  try {
    if (a1.pw) {
      // A valid permanent-password holder and an attacker are indistinguishable while locked; trusted devices still get in.
      const locked = policy.lockedFor();
      if (locked > 0) fail('locked', locked);
      const s = policy.secrets();
      const pw = { temp: '', perm: '' };
      for (const kind of ['temp', 'perm'] as const) {
        // A disabled password is answered with a random secret, so probing cannot tell which kinds are enabled.
        const share = makeShare(s[kind] ?? random(32), kind, id, sid);
        const theirs = unb64(a1.pw[kind], 32);
        pw[kind] = b64(share.Y);
        derive[kind] = (T) => deriveKeys(sharedPoint(share.y, theirs), kind, T);
        enabled[kind] = !!s[kind];
      }
      b1.pw = pw;
    } else if (a1.resume) {
      const secret = policy.resumeSecret(String(a1.resume.rid));
      const share = makeShare(secret ?? random(32), 'resume', id, sid);
      const theirs = unb64(a1.resume.Y, 32);
      b1.resume = b64(share.Y);
      peer.rid = String(a1.resume.rid);
      derive.resume = (T) => deriveKeys(sharedPoint(share.y, theirs), 'resume', T);
      enabled.resume = !!secret;
    } else if (a1.trust) {
      const eph = x25519.utils.randomSecretKey();
      const theirs = unb64(a1.trust.eph, 32);
      peer.pub = String(a1.trust.pub);
      b1.trust = b64(x25519.getPublicKey(eph));
      derive.trust = (T) => deriveKeys(x25519.getSharedSecret(eph, theirs), 'trust', T);
      enabled.trust = policy.isTrusted(peer.pub);
    } else fail('protocol');
  } catch (e) { throw e instanceof AuthError ? e : new AuthError('protocol'); }

  const b1raw = JSON.stringify(b1);
  io.send(b1raw);
  const T = hashTranscript(sid, id, a1raw, b1raw);
  const a2 = parse<A2>(await io.recv(), 'a2');

  // Re-check: parallel handshakes must not outrun the lockout.
  if (a1.pw) { const locked = policy.lockedFor(); if (locked > 0) fail('locked', locked); }

  for (const kind of Object.keys(derive) as AuthKind[]) {
    let keys: Keys;
    try { keys = derive[kind]!(T); } catch { continue; }
    let given: Uint8Array;
    try { given = unb64(String(a2.mac?.[kind] ?? '')); } catch { continue; }
    if (!equal(confirm(keys.confA, 'viewer', T), given) || !enabled[kind]) continue;
    const b2: B2 = { t: 'b2', kind, mac: b64(confirm(keys.confB, 'host', T)) };
    if (kind === 'trust') {
      if (!a2.sig || !(await verifySig(peer.pub!, lv('suidesk-trust-viewer', T), a2.sig))) continue;
      b2.sig = await policy.identity.sign(lv('suidesk-trust-host', T));
    }
    policy.onSuccess(kind);
    io.send(JSON.stringify(b2));
    return { kind, peer, channel: new SecureChannel(keys.bToA, keys.aToB) };
  }
  const how = a1.pw ? 'password' : a1.resume ? 'resume' : 'trust';
  policy.onFailure(how);
  return fail(how === 'password' ? 'bad-password' : 'not-trusted');
}

/** Exponential lockout after repeated wrong passwords. */
export class Lockout {
  #fails = 0; #until = 0; #now: () => number;
  constructor(now: () => number = Date.now) { this.#now = now; }
  get failures(): number { return this.#fails; }
  remaining(): number { return Math.max(0, Math.ceil((this.#until - this.#now()) / 1000)); }
  fail(): void {
    this.#fails++;
    if (this.#fails >= 5) this.#until = this.#now() + Math.min(3600, 30 * 2 ** (this.#fails - 5)) * 1000;
  }
  reset(): void { this.#fails = 0; this.#until = 0; }
}

/** 32-symbol alphabet without look-alikes: 8 symbols = 40 bits, only guessable online and rate-limited. */
export function generatePassword(len = 8): string {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789w'.slice(0, 31);
  let out = '';
  while (out.length < len) for (const b of random(16)) if (b < 248 && out.length < len) out += abc[b % 31];
  return out;
}
