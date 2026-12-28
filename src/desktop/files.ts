import { app } from 'electron';
import { constants } from 'node:fs';
import { access, open, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import type { FsEntry, FsListing } from '../shared/desk.ts';
import { safeFileName } from './filename.ts';

interface Open { fh: FileHandle; tmp?: string; dest?: string }
const handles = new Map<number, Open>();
let next = 1;

const exists = (p: string) => access(p, constants.F_OK).then(() => true, () => false);
const explain = (e: any): never => {
  const t: Record<string, string> = { ENOENT: '路径不存在', EACCES: '没有访问权限', EPERM: '没有访问权限', ENOSPC: '磁盘空间不足', EBUSY: '文件正被占用', ENOTDIR: '不是文件夹' };
  throw new Error(t[e?.code] ?? e?.message ?? '操作失败');
};

/** Linux without xdg-user-dirs reports the home folder for every one of these. */
async function downloads(): Promise<string> {
  const p = app.getPath('downloads'), home = app.getPath('home');
  if (resolve(p) !== resolve(home)) return p;
  const usual = join(home, 'Downloads');
  return (await exists(usual)) ? usual : p;
}

async function roots(): Promise<FsListing> {
  const [desktop, ...rest] = (['desktop', 'documents', 'pictures', 'videos', 'home'] as const).map((n) => app.getPath(n));
  const dirs = new Set([desktop, await downloads(), ...rest]);
  const entries: FsEntry[] = [];
  for (const d of dirs) if (await exists(d)) entries.push({ n: d, d: true, s: 0, m: 0 });
  if (process.platform === 'win32') {
    const found = await Promise.all([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(async (c) => ((await exists(`${c}:\\`)) ? `${c}:\\` : '')));
    for (const n of found) if (n) entries.push({ n, d: true, s: 0, m: 0 });
  } else entries.push({ n: '/', d: true, s: 0, m: 0 });
  return { path: '', parent: null, entries };
}

/** `''` lists shortcuts and drives. Those entries carry absolute paths, everything else plain names. */
export async function list(path: string): Promise<FsListing> {
  if (!path) return roots();
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) throw new Error('路径无效'); // no UNC: it would leak credentials to other hosts
  const dir = resolve(path);
  try {
    const items = (await readdir(dir, { withFileTypes: true })).slice(0, 5000);
    const entries = (await Promise.all(items.map(async (i): Promise<FsEntry | null> => {
      try { const s = await stat(join(dir, i.name)); return s.isDirectory() || s.isFile() ? { n: i.name, d: s.isDirectory(), s: s.size, m: s.mtimeMs } : null; } catch { return null; }
    }))).filter((e): e is FsEntry => !!e);
    entries.sort((a, b) => Number(b.d) - Number(a.d) || a.n.localeCompare(b.n, 'zh'));
    return { path: dir, parent: parse(dir).root === dir ? '' : dirname(dir), entries };
  } catch (e) { return explain(e); }
}

export async function openRead(path: string): Promise<{ h: number; name: string; size: number }> {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) throw new Error('路径无效');
  try {
    const fh = await open(path, 'r'), s = await fh.stat();
    if (!s.isFile()) { await fh.close(); throw new Error('只能传输普通文件'); }
    handles.set(next, { fh });
    return { h: next++, name: basename(path), size: s.size };
  } catch (e) { return explain(e); }
}

export async function read(h: number): Promise<Uint8Array> {
  const o = handles.get(h);
  if (!o || o.tmp) throw new Error('句柄无效');
  const b = Buffer.allocUnsafeSlow(256 * 1024), { bytesRead } = await o.fh.read(b, 0, b.length);
  return new Uint8Array(b.buffer, 0, bytesRead).slice();
}

export async function openWrite(dir: string, name: string, size: number): Promise<{ h: number; path: string }> {
  const target = dir || (await downloads());
  if (!isAbsolute(target) || /^[\\/]{2}/.test(target)) throw new Error('路径无效');
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('文件大小无效');
  try {
    if (!(await stat(target)).isDirectory()) throw new Error('目标不是文件夹');
    const clean = safeFileName(name), { name: base, ext } = parse(clean);
    let dest = join(target, clean);
    for (let i = 1; await exists(dest); i++) dest = join(target, `${base} (${i})${ext}`); // never overwrite
    const tmp = `${dest}.${process.pid}-${next}.part`;
    const fh = await open(tmp, 'wx', 0o600);
    handles.set(next, { fh, tmp, dest });
    return { h: next++, path: dest };
  } catch (e) { return explain(e); }
}

export async function write(h: number, d: Uint8Array): Promise<void> {
  const o = handles.get(h);
  if (!o?.tmp) throw new Error('句柄无效');
  let off = 0;
  try { while (off < d.length) off += (await o.fh.write(d, off, d.length - off)).bytesWritten; } catch (e) { explain(e); }
}

export async function close(h: number, commit: boolean): Promise<void> {
  const o = handles.get(h);
  if (!o) return;
  handles.delete(h);
  await o.fh.close();
  if (!o.tmp || !o.dest) return;
  if (!commit) { await unlink(o.tmp).catch(() => {}); return; }
  let dest = o.dest;
  const { dir, name, ext } = parse(dest);
  for (let i = 1; await exists(dest); i++) dest = join(dir, `${name} (${i})${ext}`);
  try { await rename(o.tmp, dest); } catch (e) { explain(e); }
  // Mark as "from the internet" so Windows warns before running it, as with any browser download.
  if (process.platform === 'win32') await writeFile(`${dest}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n').catch(() => {});
}
