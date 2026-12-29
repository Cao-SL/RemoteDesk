import { app, safeStorage } from 'electron';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { LogEntry, Settings, TrustedDevice } from '../shared/desk.ts';

export interface Persisted {
  settings: Settings;
  id: string;
  /** scrypt-stretched permanent password, valid only for the device ID it was derived with. */
  perm: { id: string; hash: string } | null;
  trusted: TrustedDevice[];
  /** host -> SHA-256 fingerprint of a self-signed server certificate the user has approved. */
  pins: Record<string, string>;
}

/** Address built into this copy of the app (see scripts/build.mjs), so users never have to type one. */
declare const __DEFAULT_SERVER__: string;
const builtIn = () => process.env.SUIDESK_SERVER ?? __DEFAULT_SERVER__;

const defaults = (): Persisted => ({
  settings: {
    server: builtIn(), token: '', user: '', deviceName: hostname().slice(0, 40), allowRemote: true, tempPassword: true,
    rotateAfterSession: true, confirm: false, localPriority: true, forceRelay: false, upnp: true, autoStart: false,
    perms: { control: true, clipboard: true, files: true, audio: true },
  },
  id: '', perm: null, trusted: [], pins: {},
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
  #file = join(app.getPath('userData'), 'config.json');
  #log = join(app.getPath('userData'), 'connections.jsonl');

  constructor() {
    const d = defaults();
    this.data = d;
    if (!existsSync(this.#file)) return;
    try {
      const j = JSON.parse(readFileSync(this.#file, 'utf8'));
      const s = { ...d.settings, ...j.settings, perms: { ...d.settings.perms, ...j.settings?.perms } };
      const hash = unwrap(j.perm?.hash);
      this.data = {
        settings: { ...s, accessKey: undefined, server: s.server || builtIn(), token: unwrap(j.settings?.token) }, id: String(j.id ?? ''),
        perm: hash ? { id: String(j.perm.id), hash } : null, trusted: Array.isArray(j.trusted) ? j.trusted : [], pins: j.pins ?? {},
      };
    } catch (e) {
      console.error('config unreadable, starting fresh', e);
      renameSync(this.#file, this.#file + '.broken');
    }
  }
  save(): void {
    const d = this.data;
    const out = { ...d, settings: { ...d.settings, token: wrap(d.settings.token) }, perm: d.perm && { id: d.perm.id, hash: wrap(d.perm.hash) } };
    mkdirSync(app.getPath('userData'), { recursive: true });
    writeFileSync(this.#file + '.tmp', JSON.stringify(out, null, 1), { mode: 0o600 });
    renameSync(this.#file + '.tmp', this.#file);
  }
  log(e: LogEntry): void {
    try {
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
