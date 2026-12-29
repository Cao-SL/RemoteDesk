// What a device on the local network may make us do. No network involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { controlUrl, descriptionUrl } from '../src/desktop/portmap.ts';

test('only the answering device itself is asked', () => {
  const r = (l: string) => `HTTP/1.1 200 OK\r\nST: x\r\nLOCATION: ${l}\r\n\r\n`;
  assert.equal(descriptionUrl(r('http://192.168.1.1:5000/a.xml'), '192.168.1.1')?.href, 'http://192.168.1.1:5000/a.xml');
  for (const [l, from] of [['http://192.168.1.9/a', '192.168.1.1'], ['http://127.0.0.1/a', '192.168.1.1'], ['https://192.168.1.1/a', '192.168.1.1'], ['file:///etc/passwd', '192.168.1.1'], ['http://8.8.8.8/a', '8.8.8.8'], ['http://evil.example/a', '192.168.1.1'], ['', '192.168.1.1']]) assert.equal(descriptionUrl(r(l), from), null, l);
});
test('control address is taken from the right service and stays on the device', () => {
  const base = new URL('http://192.168.1.1:5000/desc/root.xml'), xml = (u: string, t = 'WANIPConnection:1') => `<root><service><serviceType>urn:schemas-upnp-org:service:Layer3Forwarding:1</serviceType><controlURL>/no</controlURL></service><service><serviceType>urn:schemas-upnp-org:service:${t}</serviceType><controlURL>${u}</controlURL></service></root>`;
  assert.equal(controlUrl(xml('/ctl/IPConn'), base)?.url.href, 'http://192.168.1.1:5000/ctl/IPConn');
  assert.equal(controlUrl(xml('/p', 'WANPPPConnection:1'), base)?.service, 'urn:schemas-upnp-org:service:WANPPPConnection:1');
  assert.equal(controlUrl(xml('http://10.0.0.5/ctl'), base), null);
  assert.equal(controlUrl('<root/>', base), null);
});
