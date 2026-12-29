import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const serverOnly = process.argv.includes('--server');
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/web', { recursive: true });

const web = { bundle: true, format: 'esm', target: ['chrome110', 'safari16.4', 'firefox115'], minify: true, legalComments: 'none', jsx: 'automatic', jsxImportSource: 'preact', outdir: 'dist/web' };
await build({ ...web, entryPoints: { app: 'src/client/ui/app.tsx', sw: 'src/client/sw.ts' } });
await build({ entryPoints: ['src/client/app.css'], bundle: true, minify: true, target: ['chrome123', 'safari17.5', 'firefox120'], outdir: 'dist/web' });
for (const f of ['index.html', 'app.webmanifest']) cpSync(`src/client/${f}`, `dist/web/${f}`);
for (const f of ['icon.svg', 'icon-192.png', 'icon-512.png']) cpSync(`assets/${f}`, `dist/web/${f}`);

// One self-contained file: deploying the server needs Node and nothing else.
await build({
  entryPoints: { server: 'src/server/main.ts' }, bundle: true, platform: 'node', target: 'node22', format: 'esm', outdir: 'dist/server', outExtension: { '.js': '.mjs' },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" }, external: ['bufferutil', 'utf-8-validate'],
});

if (!serverOnly) {
  // Server address the desktop app starts with. Kept out of the repository: put it in build.local.json or the environment.
  const local = existsSync('build.local.json') ? JSON.parse(readFileSync('build.local.json', 'utf8')) : {};
  const server = process.env.SUIDESK_DEFAULT_SERVER ?? local.server ?? '';
  if (server && new URL(server).origin !== server) throw new Error(`默认服务器地址应形如 https://remote.example.com，当前为 ${server}`);
  // Updates must be signed with the matching private key, which only the publisher has (scripts/release.mjs).
  const updateKey = (process.env.SUIDESK_UPDATE_KEY ?? readFileSync('native/update-key.pub', 'utf8')).trim();
  // The desktop app carries its own copy of the UI, so a compromised server cannot swap the client code.
  cpSync('dist/web', 'dist/desk-web', { recursive: true });
  rmSync('dist/desk-web/sw.js');
  await build({ ...web, target: 'chrome140', entryPoints: { host: 'src/client/host-main.ts', bar: 'src/client/bar-main.ts' }, outdir: 'dist/desk-web' });
  for (const f of ['host.html', 'bar.html', 'curtain.html', 'bar.css']) cpSync(`src/client/${f}`, `dist/desk-web/${f}`);
  cpSync('assets/tray.png', 'dist/desk-web/tray.png');
  await build({
    entryPoints: { main: 'src/desktop/main.ts', preload: 'src/desktop/preload.ts' }, bundle: true, platform: 'node', target: 'node22', format: 'cjs',
    outdir: 'dist/desktop', outExtension: { '.js': '.cjs' }, external: ['electron', 'koffi'], define: { __DEFAULT_SERVER__: JSON.stringify(server), __UPDATE_KEY__: JSON.stringify(updateKey) },
  });
  if (process.platform === 'win32') {
    // Compiler and runtime are part of Windows, so nothing extra has to be installed or shipped.
    mkdirSync('dist/service');
    const { version } = JSON.parse(readFileSync('package.json', 'utf8')), fw = `${process.env.SystemRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`;
    writeFileSync('dist/build.cs', `[assembly: System.Reflection.AssemblyVersion("${version}")] [assembly: System.Reflection.AssemblyTitle("SuiDesk")] [assembly: System.Reflection.AssemblyProduct("SuiDesk")]\nstatic class Build { public const string Version = "${version}", UpdateKey = "${updateKey}"; }\n`);
    execFileSync(fw, ['/nologo', '/codepage:65001', '/unsafe', '/optimize', '/warnaserror', '/platform:x64', '/target:winexe', '/out:dist\\service\\SuiDeskService.exe',
      ...['System.ServiceProcess', 'System.Web.Extensions', 'System.Core', 'System.Drawing', 'System.Windows.Forms'].map((r) => `/r:${r}.dll`), 'dist\\build.cs', 'native\\service.cs'], { stdio: 'inherit' });
  }
}
console.log('build ok');
