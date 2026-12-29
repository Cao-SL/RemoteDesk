/** What the publisher signs. Only a newer version for the right system counts, whoever delivers it. */
export interface Release { product: string; version: string; file: string; size: number; sha256: string }
export interface SignedRelease { manifest: string; sig: string }
export const UPDATE_FILE = /^SuiDesk-Setup-\d+\.\d+\.\d+\.exe$/;

export function newer(a: string, b: string): boolean {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}
/** `key`: raw P-256 point in base64. Throws unless the signature and every field are right. */
export async function openRelease(s: SignedRelease, key: string): Promise<Release> {
  const raw = (b: string) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0)), alg = { name: 'ECDSA', namedCurve: 'P-256' };
  const pub = await crypto.subtle.importKey('raw', raw(key), alg, false, ['verify']);
  if (typeof s?.manifest !== 'string' || !(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, raw(s.sig), new TextEncoder().encode(s.manifest)))) throw new Error('更新签名不正确');
  const r = JSON.parse(s.manifest) as Release;
  if (r.product !== 'suidesk-win' || !/^\d+\.\d+\.\d+$/.test(r.version) || !UPDATE_FILE.test(r.file) || !/^[0-9a-f]{64}$/.test(r.sha256) || !(r.size > 0 && r.size < 1e9)) throw new Error('更新信息不正确');
  return r;
}
