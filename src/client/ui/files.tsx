import { useEffect, useReducer, useRef, useState } from 'preact/hooks';
import type { FsListing } from '../../shared/desk.ts';
import type { FileClient } from '../core/files.ts';
import { bytes } from './common.tsx';
import { Icon } from './icons.tsx';

const LABELS: Record<string, string> = { desktop: '桌面', downloads: '下载', documents: '文档', pictures: '图片', videos: '视频' };
const label = (p: string) => LABELS[p.split(/[\\/]/).pop()!.toLowerCase()] ?? p;

export function Files({ client, close }: { client: FileClient; close: () => void }) {
  const [dir, setDir] = useState<FsListing | null>(null);
  const [err, setErr] = useState('');
  const [over, setOver] = useState(false);
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const pick = useRef<HTMLInputElement>(null);
  const go = (p: string) => { setErr(''); client.list(p).then(setDir, (e) => setErr(e.message)); };
  useEffect(() => { client.onChange = () => tick(0 as never); go(''); return () => { client.onChange = () => {}; }; }, [client]);

  const send = (l: FileList | null | undefined) => { for (const f of l ?? []) client.upload(dir?.path ?? '', f); };
  const join = (n: string) => (!dir?.path ? n : dir.path + (/[\\/]$/.test(dir.path) ? '' : dir.path.includes('\\') ? '\\' : '/') + n);

  return (
    <section class={`sheet files${over ? ' over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={(e) => { e.preventDefault(); setOver(false); send(e.dataTransfer?.files); }}>
      <header>
        <button disabled={dir?.parent == null} onClick={() => go(dir!.parent!)} aria-label="上一级"><Icon n="back" /></button>
        <span class="grow path" title={dir?.path}>{dir?.path || '对方的电脑'}</span>
        <button class="primary" onClick={() => pick.current?.click()}><Icon n="up" size={16} />发送文件</button>
        <button onClick={close} aria-label="关闭"><Icon n="close" /></button>
      </header>
      <input ref={pick} type="file" multiple hidden onChange={(e) => { send(e.currentTarget.files); e.currentTarget.value = ''; }} />
      <p class="hint">{matchMedia('(pointer: coarse)').matches ? '发送的文件' : '拖入文件即可发送，'}保存到{dir?.path ? '当前文件夹' : '对方的“下载”文件夹'}。点按文件可取回本机。</p>
      {err && <p class="error">{err}</p>}
      <ul class="list">
        {dir?.entries.map((e) => (
          <li key={e.n}><button class="item" onClick={() => (e.d ? go(join(e.n)) : client.download(join(e.n), e.n))}>
            <Icon n={e.d ? 'folder' : 'file'} /><span class="grow">{dir.path ? e.n : label(e.n)}</span>{!e.d && <small>{bytes(e.s)}</small>}
          </button></li>
        ))}
        {dir && !dir.entries.length && <li class="empty">空文件夹</li>}
      </ul>
      {client.transfers.length > 0 && (
        <ul class="transfers">
          {client.transfers.map((t) => (
            <li key={t.id} class={t.state}>
              <Icon n={t.state === 'ok' ? 'check' : t.dir === 'up' ? 'up' : 'down'} size={16} />
              <span class="grow">{t.name}<small>{t.state === 'fail' ? t.error : t.state === 'ok' ? `已完成 ${bytes(t.size)}` : `${bytes(t.done)} / ${bytes(t.size)}`}</small><progress max={t.size || 1} value={t.state === 'ok' ? t.size || 1 : t.done} /></span>
              {t.state === 'run' && <button onClick={() => client.cancel(t.id)} aria-label="取消"><Icon n="close" size={16} /></button>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
