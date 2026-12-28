import { b64, unb64 } from './bytes.ts';

/** Device identity: ECDSA P-256. In browsers/Electron the private key is generated non-extractable. */
export interface Identity { pub: string; sign(data: Uint8Array<ArrayBuffer>): Promise<string> }

const ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIG = { name: 'ECDSA', hash: 'SHA-256' } as const;

export async function createKeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(ALG, false, ['sign', 'verify']) as Promise<CryptoKeyPair>;
}

export async function identityFrom(pair: CryptoKeyPair): Promise<Identity> {
  const pub = b64(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  return { pub, sign: async (d) => b64(new Uint8Array(await crypto.subtle.sign(SIG, pair.privateKey, d))) };
}

export async function verifySig(pub: string, data: Uint8Array<ArrayBuffer>, sig: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('raw', unb64(pub, 65), ALG, false, ['verify']);
    return await crypto.subtle.verify(SIG, key, unb64(sig, 64), data);
  } catch { return false; }
}
