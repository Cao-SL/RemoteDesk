// A pretend server inside the page: replaces WebSocket, so the sign-in, device and admin screens run without any network.
(() => {
  const now = Date.now(), H = 3600e3, GB = 2 ** 30, calls = (window.CALLS = []);
  const me = { name: 'admin', label: '管理员', admin: true, device: 'd0', expires: 0, quota: 0, used: 3.2 * GB, maxDevices: 0, totp: false };
  const devices = [
    { id: 'd0', name: '会议室电脑', os: 'win32', kind: 'desktop', code: '123456789', online: true, seen: now, self: true },
    { id: 'd1', name: '办公室台式机', os: 'win32', kind: 'desktop', code: '234567891', online: true, seen: now, self: false },
    { id: 'd2', name: '家里的 MacBook', os: 'darwin', kind: 'desktop', code: '345678912', online: false, seen: now - 26 * H, self: false },
    { id: 'd3', name: 'iPhone', os: 'iPhone', kind: 'web', code: '', online: false, seen: now - 2 * H, self: false },
  ];
  const u = (id, name, label, o) => ({ id, name, label, admin: false, disabled: false, expires: 0, maxDevices: 5, quota: 100 * GB, used: 0, created: now - 9e8, seen: now - H, active: true, totp: false, computers: 2, online: 1, ...o });
  const users = [
    u('u0', 'admin', '管理员', { admin: true, quota: 0, maxDevices: 0, used: 3.2 * GB }), u('u1', 'mingda', '明达贸易', { used: 41.7 * GB, computers: 4, online: 3, expires: now + 200 * 24 * H }),
    u('u2', 'dr.chen', '陈医生诊所', { quota: 20 * GB, used: 20 * GB }), u('u3', 'studio-9', '九号工作室', { disabled: true, online: 0 }), u('u4', 'laowang', '', { active: false, computers: 0, online: 0, seen: 0 }),
  ];
  const web = { who: 'admin', device: 'Windows 浏览器', ip: '203.0.113.9' }, log = [
    { at: now - 0.2 * H, op: 'edit', ...web, target: 'studio-9', changes: { disabled: [false, true] } }, { at: now - 1 * H, op: 'edit', ...web, target: 'mingda', changes: { quota: [50 * GB, 100 * GB], expires: [0, now + 200 * 24 * H], maxDevices: [3, 5] } },
    { at: now - 2 * H, op: 'device', who: 'dr.chen', device: 'iPhone', ip: '198.51.100.20', item: '诊所前台' }, { at: now - 3 * H, op: 'add', ...web, target: 'laowang', changes: { label: [null, ''], expires: [null, 0], maxDevices: [null, 5], quota: [null, 100 * GB] } },
    { at: now - 4 * H, op: 'signout', ...web, target: 'mingda', item: '3' },
    { at: now - 4.2 * H, op: 'login-failed', who: '', target: 'admin', device: 'Linux 浏览器', ip: '198.51.100.77', reason: 'password', more: 14 }, { at: now - 4.3 * H, op: 'login-failed', who: '', device: 'Linux 浏览器', ip: '198.51.100.77', reason: 'unknown' }, { at: now - 5 * H, op: 'login', ...web }, { at: now - 6 * H, op: 'setup', who: '' },
  ];
  const ops = {
    audit: (a) => { const l = log.filter((e) => e.at < (a.before ?? Infinity) && (!a.failed || e.op === 'login-failed') && JSON.stringify(e).includes(a.find || '')); return { list: a.before ? l : l.slice(0, 5), more: !a.before && l.length > 5 }; },
    login: (a) => (a.pass === 'twostep12' && !a.code ? 'code' : a.pass === 'twostep12' && a.code !== '123456' ? 'bad-code' : a.pass === 'goodpass12' || a.pass === 'twostep12' ? { token: 'd0.stub-token', name: a.user } : 'bad-login'),
    claim: (a) => (a.invite.startsWith('used') ? 'invite' : { token: 'd0.stub-token', name: 'laowang', admin: false }),
    devices: () => devices.map((d) => (window.desk ? d : { ...d, self: d.id === 'd3' })), users: () => ({ users, online: 4, sessions: 1, backup: now - 5 * H, failed: 16 }), addUser: () => ({ id: 'u9', invite: 'N'.repeat(32) }), invite: () => ({ invite: 'M'.repeat(32) }),
    totp: (a) => (a.pass === 'goodpass12' ? { secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', uri: 'otpauth://totp/SuiDesk:admin?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=SuiDesk' } : 'bad-login'),
    totpOn: (a) => (a.code === '123456' ? {} : 'bad-code'), backup: (a) => (a.pass === 'goodpass12' ? { name: 'suidesk-test.json', text: '{}' } : 'bad-login'),
    assist: () => ({ ticket: 'T'.repeat(24), until: Date.now() + 6e5 }),
  };
  window.WebSocket = class {
    static OPEN = 1; readyState = 1;
    constructor() { this.say({ t: 'challenge', v: 2, nonce: 'n' }); }
    say(m) { setTimeout(() => { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(m) }); }, 15); }
    close() { this.readyState = 3; setTimeout(() => this.onclose?.(), 5); }
    send(raw) {
      const m = JSON.parse(raw);
      if (m.t === 'hello') this.say(m.token === 'd0.stub-token' ? { t: 'ready', me } : { t: 'error', code: 'login' });
      if (m.t === 'register') this.say({ t: 'registered', id: '123456789' });
      if (m.t === 'call') { calls.push([m.op, m.a]); const r = (ops[m.op] ?? (() => ({})))(m.a); this.say(typeof r === 'string' ? { t: 'refused', n: m.n, code: r } : { t: 'result', n: m.n, d: r }); }
    }
  };
})();
