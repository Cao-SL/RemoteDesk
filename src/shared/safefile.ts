import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

/** A power cut or a full disk leaves either the old content or the new one, never half of it. */
export function writeSafe(file: string, text: string): void {
  const tmp = file + '.tmp', fd = openSync(tmp, 'w', 0o600);
  // Without fsync the new name can reach the disk before the content does: a file full of zeros after a power cut.
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  for (let i = 0; ; i++) {
    try { renameSync(tmp, file); return; }
    catch (e) {
      // Virus scanners hold new files open for a moment.
      if (process.platform !== 'win32' || i >= 10 || !['EPERM', 'EBUSY', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
    }
  }
}

/** The same content twice, so that one damaged file is not the end. The second copy is never older than the last save. */
export function writeTwice(file: string, text: string): void { writeSafe(file, text); writeSafe(file + '.bak', text); }

/** The first of the two copies that `parse` accepts; null when there is none. `parse` throws on damage. */
export function readEither<T>(file: string, parse: (text: string) => T): { data: T; from: string } | null {
  for (const from of [file, file + '.bak']) if (existsSync(from)) try { return { data: parse(readFileSync(from, 'utf8')), from }; } catch { /* the other one, then */ }
  return null;
}
