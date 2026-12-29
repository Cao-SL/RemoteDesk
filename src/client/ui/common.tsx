import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import qrcode from 'qrcode-generator';

export function Toggle({ on, set, label, hint, disabled }: { on: boolean; set: (v: boolean) => void; label: string; hint?: string; disabled?: boolean }) {
  return (
    <label class={`row${disabled ? ' off' : ''}`}>
      <span class="grow"><span>{label}</span>{hint && <small>{hint}</small>}</span>
      <input type="checkbox" class="switch" checked={on} disabled={disabled} onChange={(e) => set(e.currentTarget.checked)} />
    </label>
  );
}

export function Modal({ title, close, children }: { title: string; close: () => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return (
    <dialog ref={ref} aria-label={title} onCancel={(e) => { e.preventDefault(); close(); }} onClick={(e) => { if (e.target === ref.current) close(); }}>
      <div class="modal"><header><h2>{title}</h2></header>{children}</div>
    </dialog>
  );
}

let show: (m: string) => void = () => {};
export const toast = (m: string) => show(m);
export function Toasts() {
  const [list, set] = useState<{ id: number; m: string }[]>([]);
  useEffect(() => {
    let n = 0;
    show = (m) => { const id = ++n; set((l) => [...l.slice(-2), { id, m }]); setTimeout(() => set((l) => l.filter((x) => x.id !== id)), 4000); };
  }, []);
  return <div class="toasts" role="status">{list.map((t) => <div key={t.id}>{t.m}</div>)}</div>;
}

export async function copy(text: string, what: string): Promise<void> {
  try { await navigator.clipboard.writeText(text); toast(`已复制${what}`); } catch { toast('复制失败，请手动选择'); }
}

export function Qr({ text, label = '连接二维码' }: { text: string; label?: string }) {
  const q = qrcode(0, 'M');
  q.addData(text); q.make();
  const n = q.getModuleCount();
  let d = '';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) d += `M${x + 3} ${y + 3}h1v1h-1z`;
  return <svg class="qr" viewBox={`0 0 ${n + 6} ${n + 6}`} role="img" aria-label={label}><rect width="100%" height="100%" fill="#fff" /><path d={d} fill="#000" /></svg>;
}

/** Six digits from an authenticator app. */
export function Code({ value, set, label = '验证码' }: { value: string; set: (v: string) => void; label?: string }) {
  return <label>{label}<input class="field" name="code" autocomplete="one-time-code" inputMode="numeric" maxLength={7} placeholder="验证器应用里的 6 位数字" value={value} onInput={(e) => set(e.currentTarget.value)} /></label>;
}

export const bytes = (n: number): string => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
export const day = (t: number): string => new Date(t).toLocaleDateString('zh-CN');
export const when = (t: number): string => new Date(t).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
