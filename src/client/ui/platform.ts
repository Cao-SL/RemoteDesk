export function platformName(): string {
  const u = navigator.userAgent;
  if (/iPad/.test(u) || (/Macintosh/.test(u) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/iPhone/.test(u)) return 'iPhone';
  if (/Android/.test(u)) return 'Android';
  if (/Windows/.test(u)) return 'Windows';
  if (/Mac/.test(u)) return 'macOS';
  return /Linux/.test(u) ? 'Linux' : '浏览器';
}
export const osLabel = (p: string): string => ({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' })[p] ?? p;
