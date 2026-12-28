// Renders assets/icon.svg to the PNG sizes we ship. Run with: npx electron scripts/icons.cjs
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path');
const dir = path.join(__dirname, '../assets'), svg = fs.readFileSync(path.join(dir, 'icon.svg'), 'utf8');
app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: false });
  await w.loadURL('about:blank');
  for (const [name, size] of [['icon-512', 512], ['icon-192', 192], ['tray', 64]]) {
    const url = await w.webContents.executeJavaScript(`new Promise((ok, no) => { const i = new Image(); i.onload = () => { const c = document.createElement('canvas'); c.width = c.height = ${size}; c.getContext('2d').drawImage(i, 0, 0, ${size}, ${size}); ok(c.toDataURL()); }; i.onerror = no; i.src = 'data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}'; })`);
    fs.writeFileSync(path.join(dir, name + '.png'), Buffer.from(url.split(',')[1], 'base64'));
  }
  app.quit();
});
