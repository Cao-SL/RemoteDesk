// Signs the finished installer for automatic updates: node scripts/release.mjs -> release/update/{win.json,SuiDesk-Setup-x.y.z.exe}
// Upload both files to the server's update folder. The private key never leaves the publisher's computer; without it no copy of the app can be updated.
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('package.json', 'utf8')), file = `SuiDesk-Setup-${version}.exe`, dir = process.env.OUT ?? 'release/update';
const key = createPrivateKey(readFileSync(process.env.SUIDESK_UPDATE_PRIVATE ?? 'update-key.local.pem')), j = createPublicKey(key).export({ format: 'jwk' });
const pub = Buffer.concat([Buffer.from([4]), Buffer.from(j.x, 'base64url'), Buffer.from(j.y, 'base64url')]).toString('base64');
if (pub !== (process.env.SUIDESK_UPDATE_KEY ?? readFileSync('native/update-key.pub', 'utf8')).trim()) throw new Error('私钥与程序内置的公钥不一致，签出来的更新装不上');
const body = readFileSync(`release/${file}`);
const manifest = JSON.stringify({ product: 'suidesk-win', version, file, size: body.length, sha256: createHash('sha256').update(body).digest('hex') });
rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
cpSync(`release/${file}`, `${dir}/${file}`);
writeFileSync(`${dir}/win.json`, JSON.stringify({ manifest, sig: sign('sha256', Buffer.from(manifest), { key, dsaEncoding: 'ieee-p1363' }).toString('base64') }));
console.log(`${dir}: ${version}, ${(body.length / 1e6).toFixed(0)} MB`);
