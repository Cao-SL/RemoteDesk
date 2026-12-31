import { app, safeStorage } from 'electron';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { LogEntry, Settings, TrustedDevice } from '../shared/desk.ts';
import { readEither, writeTwice } from '../shared/safefile.ts';

export interface Persisted {
  settings: Settings;
  id: string;
  /** scrypt-stretched permanent password, valid only for the device ID it was derived with. */
  perm: { id: string; hash: string } | null;
  trusted: TrustedDevice[];
  /** host -> SHA-256 fingerprint of a self-signed server certificate the user has approved. */
  pins: Record<string, string>;
  /** Private device key when it is shared with the Windows service; otherwise the host window keeps a key of its own that cannot be exported. */
  key: JsonWebKey | null;
}

/** Address built into this copy of the app (see scripts/build.mjs), so users never have to type one. */
declare const __DEFAULT_SERVER__: string;
export const builtIn = () => process.env.SUIDESK_SERVER ?? __DEFAULT_SERVER__;

const defaults = (): Persisted => ({
  settings: {
    server: builtIn(), token: '', user: '', deviceName: hostname().slice(0, 40), allowRemote: true, tempPassword: true,
    rotateAfterSession: true, confirm: false, localPriority: true, forceRelay: false, upnp: true, autoStart: false, autoUpdate: true, allowHide: true,
    perms: { control: true, clipboard: true, files: true, audio: true },
  },
  id: '', perm: null, trusted: [], pins: {}, key: null,
});

/** Secrets are wrapped with DPAPI / Keychain / libsecret, so copying the config file elsewhere is not enough. */
const wrap = (s: string) => (s && safeStorage.isEncryptionAvailable() ? 'enc:' + safeStorage.encryptString(s).toString('base64') : s);
function unwrap(s: unknown): string {
  if (typeof s !== 'string') return '';
  if (!s.startsWith('enc:')) return s;
  try { return safeStorage.decryptString(Buffer.from(s.slice(4), 'base64')); } catch { return ''; }
}

export class Store {
  data: Persisted;
  /** First start of this installation. */
  fresh = true;
  onSave: () => void = () => {};
  #memory = false; #again?: NodeJS.Timeout;
  #file = join(app.getPath('userData'), 'config.json');
  #log = join(app.getPath('userData'), 'connections.jsonl');

  /** `machine`: settings handed over by the Windows service; nothing of them is written to disk here. */
  constructor(machine?: string) {
    const d = defaults();
    this.data = d;
    if (machine !== undefined) {
      const j = JSON.parse(machine) as Persisted;
      this.data = { ...d, ...j, settings: { ...d.settings, ...j.settings } };
      this.fresh = false; this.#memory = true;
      return;
    }
    if (!existsSync(this.#file) && !existsSync(this.#file + '.bak')) return;
    this.fresh = false;
    // A power cut can damage the file; losing it means nobody reaches this computer until somebody signs in here again.
    const good = readEither(this.#file, (t) => { const j = JSON.parse(t); if (!j || typeof j !== 'object' || !j.settings) throw new Error('config'); return j; });
    if (good?.from !== this.#file) {
      console.error(good ? 'config damaged, using the second copy' : 'config unreadable, starting fresh');
      try { if (existsSync(this.#file)) renameSync(this.#file, this.#file + '.broken'); } catch (e) { console.error('config', e); }
    }
    if (!good) { this.fresh = true; return; }
    try {
      const j = good.data;
      const s = { ...d.settings, ...j.settings, perms: { ...d.settings.perms, ...j.settings?.perms } };
      const hash = unwrap(j.perm?.hash);
      this.data = {
        settings: { ...s, accessKey: undefined, server: s.server || builtIn(), token: unwrap(j.settings?.token) }, id: String(j.id ?? ''),
        perm: hash ? { id: String(j.perm.id), hash } : null, trusted: Array.isArray(j.trusted) ? j.trusted : [], pins: j.pins ?? {}, key: j.key ? JSON.parse(unwrap(j.key) || 'null') : null,
      };
    } catch (e) { console.error('config unreadable, starting fresh', e); this.fresh = true; return; }
    if (good.from !== this.#file) this.save();
  }
  /** A full disk must not stop anything: it is tried again later. */
  save(): void {
    if (this.#memory) return;
    const d = this.data;
    const out = { ...d, key: d.key && wrap(JSON.stringify(d.key)), settings: { ...d.settings, token: wrap(d.settings.token) }, perm: d.perm && { id: d.perm.id, hash: wrap(d.perm.hash) } };
    clearTimeout(this.#again);
    try { mkdirSync(app.getPath('userData'), { recursive: true }); writeTwice(this.#file, JSON.stringify(out, null, 1)); }
    catch (e) { console.error('config not saved, trying again', e); this.#again = setTimeout(() => this.save(), 30_000); }
    this.onSave();
  }
  log(e: LogEntry): void {
    try {
      mkdirSync(app.getPath('userData'), { recursive: true });
      if (existsSync(this.#log) && statSync(this.#log).size > 1 << 20) renameSync(this.#log, this.#log + '.1');
      appendFileSync(this.#log, JSON.stringify(e) + '\n', { mode: 0o600 });
    } catch (err) { console.error('log', err); }
  }
  logs(): LogEntry[] {
    try {
      return readFileSync(this.#log, 'utf8').trim().split('\n').slice(-200).reverse()
        .flatMap((l) => { try { return [JSON.parse(l) as LogEntry]; } catch { return []; } });
    } catch { return []; }
  }
}
