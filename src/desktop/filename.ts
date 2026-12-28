/** Turns a peer-supplied name into a plain file name: no paths, streams, reserved names or hidden tricks. */
export function safeFileName(name: string): string {
  let n = name.replace(/^.*[\\/]/s, '').replace(/[\u0000-\u001f\u007f<>:"|?*\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '_').replace(/[. ]+$/, '').trim();
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) n = '_' + n;
  if (!n || n === '.' || n === '..') n = '未命名文件';
  if (n.length > 180) { const dot = n.lastIndexOf('.'), ext = dot > 0 && n.length - dot <= 20 ? n.slice(dot) : ''; n = n.slice(0, 180 - ext.length) + ext; }
  return n;
}
