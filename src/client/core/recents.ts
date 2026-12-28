export interface Recent { id: string; name: string; os: string; at: number; hostPub?: string }
const KEY = 'suidesk.recents';

/** No passwords in here: "remembering" a computer means pinning keys, not storing its password. */
export function recents(): Recent[] {
  try { const l = JSON.parse(localStorage.getItem(KEY) ?? '[]'); return Array.isArray(l) ? l : []; } catch { return []; }
}
const save = (l: Recent[]) => { try { localStorage.setItem(KEY, JSON.stringify(l.slice(0, 30))); } catch {} };
export function remember(r: Partial<Recent> & { id: string }): void {
  const old = recents().find((x) => x.id === r.id);
  save([{ name: '', os: '', ...old, ...r, at: Date.now() }, ...recents().filter((x) => x.id !== r.id)]);
}
export function forget(id: string): void { save(recents().filter((x) => x.id !== id)); }
export function unpin(id: string): void { save(recents().map((x) => (x.id === id ? { ...x, hostPub: undefined } : x))); }

export const pref = {
  get<T>(k: string, d: T): T { try { const v = localStorage.getItem('suidesk.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k: string, v: unknown): void { try { localStorage.setItem('suidesk.' + k, JSON.stringify(v)); } catch {} },
};
