import { createSocket } from 'node:dgram';
import http from 'node:http';
import { randomInt } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { isPublicV4 } from '../server/limits.ts';

/**
 * Asks the home router (UPnP) to let one UDP port in for as long as a connection lasts, so the other side can reach
 * this computer directly even from networks where hole punching is impossible. Everything here stays on the local network.
 */
export interface Gateway { url: URL; service: string; external: string }
interface Mapping { gw: Gateway; ext: number; ip: string; port: number; timer: NodeJS.Timeout }
const LEASE_S = 3600, SERVICES = /urn:schemas-upnp-org:service:(?:WANIPConnection:[12]|WANPPPConnection:1)/;

function request(url: URL, body?: string, action?: string): Promise<{ status: number; text: string }> {
  return new Promise((res, rej) => {
    const r = http.request(url, { method: body ? 'POST' : 'GET', timeout: 3000, agent: false, headers: body ? { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${action}"`, 'Content-Length': Buffer.byteLength(body) } : {} }, (m) => {
      let text = '';
      m.setEncoding('utf8');
      m.on('data', (d) => { text += d; if (text.length > 200_000) r.destroy(new Error('too large')); });
      m.on('end', () => res({ status: m.statusCode ?? 0, text })); m.on('error', rej);
    });
    r.on('timeout', () => r.destroy(new Error('timeout'))); r.on('error', rej);
    r.end(body);
  });
}
const esc = (s: string) => s.replace(/[<>&]/g, (c) => `&#${c.charCodeAt(0)};`);
async function soap(gw: Pick<Gateway, 'url' | 'service'>, name: string, args: [string, string | number][]): Promise<{ ok: boolean; code: number; text: string }> {
  const r = await request(gw.url, `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${name} xmlns:u="${gw.service}">${args.map(([k, v]) => `<${k}>${esc(String(v))}</${k}>`).join('')}</u:${name}></s:Body></s:Envelope>`, `${gw.service}#${name}`);
  return { ok: r.status === 200, code: Number(/<errorCode>\s*(\d+)/.exec(r.text)?.[1] ?? 0), text: r.text };
}

/** The address a device announces must be its own: nothing on the network may point us at some other machine. */
export function descriptionUrl(reply: string, from: string): URL | null {
  const raw = /^location:\s*(\S+)/im.exec(reply)?.[1];
  try { const u = new URL(raw!); return u.protocol === 'http:' && u.hostname === from && isIPv4(from) && !isPublicV4(from) ? u : null; } catch { return null; }
}
export function controlUrl(xml: string, base: URL): { url: URL; service: string } | null {
  for (const [, s] of xml.matchAll(/<service>([\s\S]*?)<\/service>/gi)) {
    const service = SERVICES.exec(s)?.[0], path = /<controlURL>\s*([^<\s]+)/i.exec(s)?.[1];
    if (!service || !path) continue;
    try { const url = new URL(path.replaceAll('&amp;', '&'), base); if (url.protocol === 'http:' && url.hostname === base.hostname) return { url, service }; } catch {}
  }
  return null;
}

function discover(ip: string): Promise<URL[]> {
  return new Promise((res) => {
    const found = new Map<string, URL>(), s = createSocket('udp4');
    let end: NodeJS.Timeout | undefined;
    const stop = () => { clearTimeout(end); try { s.close(); } catch {} res([...found.values()]); };
    end = setTimeout(stop, 2000);
    s.on('error', stop);
    s.on('message', (m, from) => {
      const u = descriptionUrl(m.toString(), from.address);
      if (u && found.size < 4 && !found.has(u.href)) { found.set(u.href, u); clearTimeout(end); end = setTimeout(stop, 300); }
    });
    s.bind(0, ip, () => {
      try { s.setMulticastInterface(ip); } catch {}
      for (const st of ['urn:schemas-upnp-org:device:InternetGatewayDevice:1', 'urn:schemas-upnp-org:device:InternetGatewayDevice:2', 'urn:schemas-upnp-org:service:WANIPConnection:1'])
        for (const at of [0, 400]) setTimeout(() => { try { s.send(`M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: ${st}\r\n\r\n`, 1900, '239.255.255.250', () => {}); } catch {} }, at);
    });
  });
}
const note = (s: string) => console.error(`router: ${s}`);

async function findGateway(ip: string): Promise<Gateway | null> {
  const list = await discover(ip);
  if (!list.length) note('no answer to UPnP');
  for (const u of list) {
    try {
      const c = controlUrl((await request(u)).text, u);
      if (!c) continue;
      const external = /<NewExternalIPAddress>\s*([\d.]+)/.exec((await soap(c, 'GetExternalIPAddress', [])).text)?.[1] ?? '';
      // Behind another NAT of the provider an open port on this router leads nowhere.
      if (isIPv4(external) && isPublicV4(external)) return { ...c, external };
      note(`has no public address itself (${external || 'unknown'})`);
    } catch (e) { note((e as Error).message); }
  }
  return null;
}

const gateways = new Map<string, { at: number; gw: Promise<Gateway | null> }>(), open = new Map<string, Promise<Mapping | null>>();

async function add(gw: Gateway, ip: string, port: number, ext: number): Promise<{ ok: boolean; code: number }> {
  const args = (lease: number): [string, string | number][] => [['NewRemoteHost', ''], ['NewExternalPort', ext], ['NewProtocol', 'UDP'], ['NewInternalPort', port], ['NewInternalClient', ip], ['NewEnabled', 1], ['NewPortMappingDescription', 'SuiDesk'], ['NewLeaseDuration', lease]];
  const r = await soap(gw, 'AddPortMapping', args(LEASE_S));
  return r.code === 725 ? soap(gw, 'AddPortMapping', args(0)) : r; // some routers only know permanent entries; it is removed at the end
}

/** Opens a port for `ip:port` of this computer and tells how it is reached from outside; null when the router does not help. */
export async function mapPort(ip: string, port: number): Promise<{ ip: string; port: number } | null> {
  const mine = Object.values(networkInterfaces()).flat().some((i) => i && !i.internal && i.address === ip);
  if (!isIPv4(ip) || isPublicV4(ip) || !mine || !Number.isInteger(port) || port < 1024 || port > 65535) return null;
  const key = `${ip}:${port}`;
  let m = open.get(key);
  if (!m) {
    if (open.size >= 24) return null;
    open.set(key, m = (async () => {
      let g = gateways.get(ip);
      if (!g || Date.now() - g.at > 10 * 60_000) gateways.set(ip, g = { at: Date.now(), gw: findGateway(ip) });
      const gw = await g.gw;
      if (!gw) return null;
      for (const ext of [port, randomInt(20_000, 60_000), randomInt(20_000, 60_000)]) {
        const r = await add(gw, ip, port, ext);
        if (!r.ok) { note(`refused to open a port (${r.code})`); continue; }
        const timer = setInterval(() => void add(gw, ip, port, ext).catch(() => {}), (LEASE_S / 2) * 1000);
        return { gw, ext, ip, port, timer };
      }
      return null;
    })().catch(() => null));
    m.then((v) => { if (!v) open.delete(key); });
  }
  const v = await m;
  return v && { ip: v.gw.external, port: v.ext };
}
export async function unmapPort(ip: string, port: number): Promise<void> {
  const key = `${ip}:${port}`, m = await open.get(key);
  if (!m) return;
  open.delete(key); clearInterval(m.timer);
  await soap(m.gw, 'DeletePortMapping', [['NewRemoteHost', ''], ['NewExternalPort', m.ext], ['NewProtocol', 'UDP']]).catch(() => {});
}
export const unmapAll = async (): Promise<void> => { await Promise.all([...open.keys()].map((k) => unmapPort(k.slice(0, k.lastIndexOf(':')), Number(k.slice(k.lastIndexOf(':') + 1))))); };
