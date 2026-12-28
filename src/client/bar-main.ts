const bar = window.desk!.bar!, el = document.getElementById('bar')!, text = document.getElementById('text')!;
bar.onSessions((l) => {
  text.textContent = l.length === 1 ? `${l[0].name} 正在远程控制` : `${l.length} 台设备正在远程控制`;
  requestAnimationFrame(() => { const r = el.getBoundingClientRect(); bar.resize(r.width + 8, r.height + 8); });
});
document.getElementById('kick')!.onclick = () => bar.kickAll();
