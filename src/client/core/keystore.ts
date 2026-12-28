import { createKeyPair, identityFrom } from '../../shared/identity.ts';
import type { Identity } from '../../shared/identity.ts';

function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open('suidesk', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('keys');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const wrap = <T>(r: IDBRequest<T>) => new Promise<T>((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

/** Keys are non-extractable: page script can use them but never read or export the private part. */
export async function loadIdentity(name: 'host' | 'viewer'): Promise<Identity> {
  const db = await open();
  let pair = await wrap(db.transaction('keys').objectStore('keys').get(name)) as CryptoKeyPair | undefined;
  if (!pair) {
    const fresh = await createKeyPair();
    const store = db.transaction('keys', 'readwrite').objectStore('keys');
    // Another window may have created it meanwhile; the first one wins.
    pair = (await wrap(store.get(name))) as CryptoKeyPair | undefined;
    if (!pair) { await wrap(store.put(fresh, name)); pair = fresh; }
  }
  db.close();
  return identityFrom(pair);
}

export const canUseIdentity = (): boolean => !!globalThis.crypto?.subtle && 'indexedDB' in globalThis;
