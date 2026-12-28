const P: Record<string, string> = {
  monitor: 'M3 5h18v11H3zM8 20h8M12 16v4', keyboard: 'M3 7h18v10H3zM7 10h.01M11 10h.01M15 10h.01M7 13.5h10', mouse: 'M8 3h8a3 3 0 0 1 3 3v9a6 6 0 0 1-14 0V6a3 3 0 0 1 3-3zM12 3v6',
  touch: 'M9 11V5.5a1.5 1.5 0 0 1 3 0V11m0-1.5a1.5 1.5 0 0 1 3 0V12m0-1a1.5 1.5 0 0 1 3 0v4a6 6 0 0 1-6 6h-.5a6 6 0 0 1-4.6-2.2L4.4 15a1.6 1.6 0 0 1 2.4-2.1L9 15',
  bolt: 'M13 3 5 14h6l-1 7 8-11h-6z', folder: 'M3 6h6l2 2h10v11H3z', file: 'M6 3h8l4 4v14H6zM14 3v4h4', full: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  more: 'M5 12h.01M12 12h.01M19 12h.01', close: 'M6 6l12 12M18 6 6 18', copy: 'M9 9h11v11H9zM5 15H4V4h11v1', eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  refresh: 'M20 11a8 8 0 0 0-14.5-4L3 9.5M3 4v5.5h5.5M4 13a8 8 0 0 0 14.5 4l2.5-2.5M21 20v-5.5h-5.5', qr: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 18h2v2h-2zM18 14h2M14 18v2',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z', gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19 12l2-1-2-4-2 .7-2-1.2L14.500 4h-5L9 6.500 7 7.700 5 7 3 11l2 1-2 1 2 4 2-.7 2 1.200.5 2.500h5l.5-2.500 2-1.200 2 .7 2-4z',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01', home: 'M4 11l8-7 8 7v9h-5v-6H9v6H4z', trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13', up: 'M12 19V5M6 11l6-6 6 6', down: 'M12 5v14M6 13l6 6 6-6',
  sound: 'M4 9v6h4l5 4V5L8 9zM16 9a4 4 0 0 1 0 6', mute: 'M4 9v6h4l5 4V5L8 9zM17 10l4 4M21 10l-4 4', chevron: 'M6 9l6 6 6-6', back: 'M15 5l-7 7 7 7', check: 'M5 12l5 5 9-10', pc: 'M4 5h16v11H4zM2 20h20',
};
export function Icon({ n, size = 20 }: { n: string; size?: number }) {
  return <svg class="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width={n === 'more' ? 3 : 1.7} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={P[n]} /></svg>;
}
