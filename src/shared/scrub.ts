/**
 * What a diagnostic report may say. The first line of defence is that nothing secret is ever noted; this is the second,
 * for texts we do not write ourselves, such as error messages. When in doubt it removes too much.
 */
const words = /^(?:[A-Z]+(?:_[A-Z]+)*|[a-z]+(?:[-_/][a-z]+)*|[a-z]{2,}(?:[A-Z][a-z]{2,})+)$/;

/** `hide`: values in use right now and what to print instead, e.g. the temporary password or the server's name. */
export function scrub(text: string, hide: Iterable<readonly [string, string]> = []): string {
  let s = String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/g, ' ');
  for (const [v, by] of [...hide].filter(([v]) => v.length >= 3).sort((a, b) => b[0].length - a[0].length)) s = s.replaceAll(v, by);
  return s
    .replace(/\ba=(ice-ufrag|ice-pwd|fingerprint|crypto|candidate)\b.*/gi, '[已去除]')
    .replace(/\bcandidate:.*/gi, '[已去除]')
    .replace(/\b([a-z][a-z0-9+.-]*):\/\/[^\s'"<>()，。]+/gi, '$1://[地址]')
    .replace(/((?:password|passwd|pwd|pass|token|ticket|secret|credential|authorization|bearer|key|密码|密钥|令牌)["']?\s*(?:[=:：]\s*|\s(?=bearer\s))["']?)(?:bearer\s+)?[^\s"',;，；]+/gi, '$1[已去除]')
    .replace(/([a-z]:[\\/]+users[\\/]+|\/(?:home|users)\/)[^\\/:'"]+/gi, '$1[用户]')
    .replace(/[\w+/=-]{20,}/g, (t) => (words.test(t) ? t : '[已去除]'))
    .replace(/\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi, '[MAC]')
    .replace(/(?<![\w:])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?![\w:])/gi, (t) => (/^\d{1,2}:\d\d:\d\d$/.test(t) ? t : `${t.split(':')[0]}:…`))
    .replace(/(?<![\d.])(\d{1,3}\.\d{1,3})\.\d{1,3}\.\d{1,3}(?![\d.])/g, '$1.x.x')
    .replace(/(?<!\d)\d{3} ?\d{3} ?(\d{3})(?!\d)/g, '…$1')
    .slice(0, 800);
}
