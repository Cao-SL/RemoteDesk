import type { Auth } from './account.ts';
import type { DisplayInfo, InputMsg, Permissions, Shortcut } from './protocol.ts';

/** Bridge between the Electron main process and its sandboxed windows. Absent in plain browsers. */

export interface Settings {
  server: string;
  /** Proves this installation is signed in; belongs to `user`. */
  token: string;
  user: string;
  deviceName: string;
  allowRemote: boolean;
  tempPassword: boolean;
  rotateAfterSession: boolean;
  confirm: boolean;
  localPriority: boolean;
  forceRelay: boolean;
  /** Ask the router to open a port while a connection lasts. */
  upnp: boolean;
  autoStart: boolean;
  /** Install new versions by itself while nobody uses the computer. */
  autoUpdate: boolean;
  /** Whoever connects with the permanent password or as a trusted device may black out the monitors here. */
  allowHide: boolean;
  perms: Permissions;
}

export interface TrustedDevice { pub: string; name: string; os: string; added: number }

export type HostLink = 'off' | 'no-server' | 'connecting' | 'online' | 'need-login' | 'disabled' | 'error' | 'replaced';

export interface HostSessionInfo { sid: string; name: string; os: string; ip: string; since: number; kind: string }

export interface LogEntry { at: number; event: 'connect' | 'disconnect' | 'denied' | 'failed'; name?: string; ip?: string; detail?: string }

export interface AppState {
  version: string; platform: string; elevated: boolean;
  settings: Settings;
  link: HostLink; id: string; tempPassword: string;
  hasPermanent: boolean; permanentStale: boolean;
  sessions: HostSessionInfo[]; trusted: TrustedDevice[];
  /** The Windows service is there; `unattended`: also reachable while nobody is signed in. */
  service: boolean; unattended: boolean; ownKey: boolean;
  update: UpdateState;
}
export interface UpdateState { step: 'none' | 'available' | 'downloading' | 'ready' | 'installing' | 'failed'; version?: string; progress?: number; error?: string; checked?: number }

export interface HostSecrets { temp: string | null; perm: string | null }

export interface ViewerLaunch { id: string; password?: string; server: string; auth: Auth; name: string; forceRelay: boolean; upnp: boolean }

export interface FsEntry { n: string; d: boolean; s: number; m: number }
export interface FsListing { path: string; parent: string | null; entries: FsEntry[] }

export interface HostEvents {
  config: HostConfig;
  clipboard: string;
  image: Uint8Array<ArrayBuffer>;
  kick: string;
  'local-active': boolean;
  cursor: { display: string; x: number; y: number };
  displays: DisplayInfo[];
  blocked: 'elevated' | 'secure-desktop' | null;
  untrusted: string;
  feed: FeedFrame;
}
export interface HostConfig {
  settings: Settings; secrets: HostSecrets; trusted: string[];
  /** The picture comes from the Windows service instead of the browser engine: lock screen, administrator prompt, nobody signed in. */
  feed: boolean;
  /** Nobody is signed in to Windows: no clipboard, files or sound, and nobody to ask. */
  machine: boolean;
  /** Ctrl+Alt+Del can be sent. */
  cad: boolean; elevated: boolean;
  /** Monitors can be blacked out without affecting the picture that is sent. */
  hide: boolean;
}
/** Part of the screen that changed, as RGBA. */
export interface FeedFrame { w: number; h: number; x: number; y: number; rw: number; rh: number; data: Uint8Array<ArrayBuffer> }

export interface DeskPorts { map(ip: string, port: number): Promise<{ ip: string; port: number } | null>; unmap(ip: string, port: number): void }

export interface DeskHost {
  /** Private key shared with the part that runs while nobody is signed in; null: this window keeps its own. */
  key(): Promise<JsonWebKey | null>;
  /** Says that this window still works. */
  alive(): void;
  capture(on: boolean, fps: number): void;
  drawn(): void;
  ports: DeskPorts;
  ready(): Promise<HostConfig>;
  on<K extends keyof HostEvents>(k: K, fn: (v: HostEvents[K]) => void): void;
  status(link: HostLink, id: string): void;
  sessions(list: HostSessionInfo[]): void;
  passwordFailed(count: number): void;
  sessionEnded(kind: string): void;
  log(e: Omit<LogEntry, 'at'>): void;
  askConnect(name: string, os: string, ip: string): Promise<boolean>;
  askTrust(name: string, os: string): Promise<boolean>;
  trust(d: Omit<TrustedDevice, 'added'>): void;
  displays(): Promise<DisplayInfo[]>;
  selectDisplay(id: string): Promise<void>;
  input(sid: string, display: string, m: InputMsg): void;
  shortcut(k: Shortcut): void;
  releaseInput(sid: string): void;
  setClipboard(text: string): void;
  setImage(png: Uint8Array): void;
  hide(on: boolean): void;
  macs(): Promise<string[]>;
  wake(macs: string[]): void;
  fs: {
    list(path: string): Promise<FsListing>;
    openRead(path: string): Promise<{ h: number; name: string; size: number }>;
    read(h: number): Promise<Uint8Array<ArrayBuffer>>;
    openWrite(dir: string, name: string, size: number): Promise<{ h: number; path: string }>;
    write(h: number, d: Uint8Array): Promise<void>;
    close(h: number, commit: boolean): Promise<void>;
  };
}

export interface DeskApp {
  state(): Promise<AppState>;
  onState(fn: (s: AppState) => void): void;
  update(s: Partial<Settings>): Promise<void>;
  /** Resolves to an error text, or null when saved. */
  setServer(url: string): Promise<string | null>;
  /** Empty strings sign out. */
  setLogin(token: string, user: string): Promise<void>;
  setPermanent(password: string | null): Promise<string | null>;
  checkUpdate(): Promise<void>;
  installUpdate(): void;
  /** Turns reachability before sign-in on (with a new permanent password) or off. Resolves to an error text or null. */
  setUnattended(password: string | null): Promise<string | null>;
  rotate(): void;
  kick(sid: string): void;
  untrust(pub: string): void;
  logs(): Promise<LogEntry[]>;
  /** Saves the diagnostic report and shows it in its folder. Resolves to the file name, or null when it could not be written. */
  exportDiag(): Promise<string | null>;
  openViewer(id: string, password?: string, ticket?: string): void;
  relaunchElevated(): void;
}

export interface DeskViewer {
  ports: DeskPorts;
  launch(): Promise<ViewerLaunch>;
  setTitle(t: string): void;
  readClipboard(): Promise<string>;
  writeClipboard(t: string): void;
  onClipboard(fn: (t: string) => void): void;
  readImage(): Promise<Uint8Array<ArrayBuffer> | null>;
  writeImage(png: Uint8Array): void;
  onImage(fn: (png: Uint8Array<ArrayBuffer>) => void): void;
}

export interface DeskBar { onSessions(fn: (l: HostSessionInfo[]) => void): void; kickAll(): void; resize(w: number, h: number): void }

export interface Desk { role: 'app' | 'host' | 'viewer' | 'bar'; platform: string; /** A line for the diagnostic report. */ note?(text: string): void; app?: DeskApp; host?: DeskHost; viewer?: DeskViewer; bar?: DeskBar }

declare global { interface Window { desk?: Desk } }
