'use strict';
// SYSTEM agent behaviour with fake Windows helpers (no real log-off, launch or wipe happens).
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { Agent } = require('../src/service/agent');
const { hashPassword } = require('../src/maintenance');
const { createUiServer, UiClient } = require('../src/service/ipc');

const quiet = { info() {}, warn() {} };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 2000) {
  const t = Date.now();
  while (Date.now() - t < ms) { if (await fn()) return; await wait(10); }
  throw new Error('timeout');
}

class FakeClient extends EventEmitter {
  constructor() { super(); this.session = null; this.sent = []; this.warnMinutes = [10, 5, 1]; }
  start() {} stop() {}
  view() { return { state: this.session ? 'in_use' : 'free', connection: 'online', pc: { number: 7 }, session: this.session }; }
  remainingMs() { return 60_000; }
  async confirmCode(code) { return code === '123456' ? { ok: true } : { ok: false, error: 'bad' }; }
  async requestExtend() { return { ok: true, minutes: 30 }; }
  requestEnd() { this.session = null; this.emit('session-end', { reason: 'user' }); }
  send(m) { this.sent.push(m); return true; }
}

function makeWin() {
  const w = {
    current: { id: 1, user: 'Patron' }, launches: [], logoffs: [], paths: {},
    async consoleSession() { return { ...w.current }; },
    launchUi(id, onExit) { const l = { id, onExit }; w.launches.push(l); return l; },
    async logoff(id) { w.logoffs.push(id); w.current = { id: -1, user: '' }; return true; },
    async processPath(pid) { return w.paths[pid] || ''; },
  };
  return w;
}

// Stop every agent after each test, even when an assertion failed (otherwise its timers keep node alive).
const running = [];
test.afterEach(() => { while (running.length) running.pop().stop(); });

function makeAgent(over = {}) {
  const win = makeWin();
  const client = new FakeClient();
  const cleaner = { wipes: 0, refusal: () => null, async wipeAll() { this.wipes++; return true; } };
  let t = Date.now();
  const cfg = { patronAccount: 'Patron', pcNumber: 7, staffPasswordHash: hashPassword('correct horse', 10_000), ...over.cfg };
  const agent = new Agent({ cfg, client, cleaner, win, serviceMode: true, uiExe: 'C:\\Program Files\\Library PC\\Library PC.exe', log: quiet, superviseMs: 20, uiGraceMs: 80, now: () => t, ...over.agent });
  running.push(agent);
  return { agent, win, client, cleaner, advance: (ms) => { t += ms; }, now: () => t };
}

function fakeConn(agent, pid = 1234) {
  const c = new EventEmitter();
  c.out = []; c.closed = false;
  c.send = (m) => c.out.push(m);
  c.close = () => { c.closed = true; c.emit('close'); };
  agent.attachUi(c);
  c.emit('message', { type: 'hello', pid });
  return c;
}

test('patron signs in: lock UI is started, profile wiped, then ready', async () => {
  const { agent, win, cleaner } = makeAgent();
  agent.start();
  await until(() => agent.phase === 'ready');
  assert.equal(win.launches.length, 1);
  assert.equal(win.launches[0].id, 1);
  assert.equal(cleaner.wipes, 1);
  agent.stop();
});

test('UI killed: the service starts it again right away', async () => {
  const { agent, win } = makeAgent();
  win.paths[1234] = 'C:\\Program Files\\Library PC\\Library PC.exe';
  agent.start();
  await until(() => agent.phase === 'ready');
  const conn = fakeConn(agent);
  await until(() => agent.ui === conn);
  // Kill: connection drops and the launcher process exits.
  conn.emit('close');
  win.launches[0].onExit(1);
  await until(() => win.launches.length === 2, 500);
  assert.equal(win.logoffs.length, 0);
  agent.stop();
});

test('lock UI cannot be kept running while locked: the patron is logged off', async () => {
  const { agent, win, advance } = makeAgent();
  agent.start();
  await until(() => agent.phase === 'ready');
  win.launches[0].onExit(1); // UI never connected and died
  advance(200);              // past the grace period
  await until(() => win.logoffs.length === 1);
  assert.deepEqual(win.logoffs, [1]);
  agent.stop();
});

test('a connection from another program is not accepted as the lock UI', async () => {
  const { agent, win } = makeAgent();
  win.paths[999] = 'C:\\Users\\Patron\\Downloads\\fake.exe';
  agent.start();
  const conn = fakeConn(agent, 999);
  await until(() => conn.closed);
  assert.equal(agent.ui, null);
  agent.stop();
});

test('session ends: lock, log the patron off, wipe the profile', async () => {
  const { agent, win, client, cleaner } = makeAgent();
  win.paths[1234] = 'C:\\Program Files\\Library PC\\Library PC.exe';
  agent.start();
  await until(() => agent.phase === 'ready');
  const conn = fakeConn(agent);
  await until(() => agent.ui === conn);
  client.session = { id: 5, displayName: 'Sam' };
  client.emit('update');
  client.session = null;
  client.emit('session-end', { reason: 'time_up' });
  assert.equal(agent.phase, 'ending');
  assert.ok(conn.out.some((m) => m.type === 'view' && m.view.phase === 'ending'), 'UI told to lock');
  await until(() => agent.phase === 'ready');
  assert.deepEqual(win.logoffs, [1]);
  assert.equal(cleaner.wipes, 2); // at sign-in and after log-off
  agent.stop();
});

test('staff password: wrong attempts are rate-limited; correct one starts maintenance; it ends with log-off + wipe', async () => {
  const { agent, win, client, advance } = makeAgent();
  agent.start();
  await until(() => agent.phase === 'ready');
  for (let i = 0; i < 5; i++) assert.equal((await agent.handleUi({ type: 'staff_unlock', password: 'nope' })).ok, false);
  const locked = await agent.handleUi({ type: 'staff_unlock', password: 'correct horse' });
  assert.match(locked.error, /Too many wrong passwords/);
  advance(5 * 60_000 + 1);
  const ok = await agent.handleUi({ type: 'staff_unlock', password: 'correct horse', minutes: 15 });
  assert.equal(ok.ok, true);
  assert.ok(agent.view().maintenance);
  assert.ok(client.sent.some((m) => m.type === 'maintenance_started'), 'reported to the server');
  assert.deepEqual(agent.helloExtra().maintenanceBy, 'staff password');
  // Time runs out.
  advance(15 * 60_000 + 1);
  agent.tick();
  await until(() => win.logoffs.length === 1 && agent.phase === 'ready');
  assert.equal(agent.view().maintenance, null);
  assert.ok(client.sent.some((m) => m.type === 'maintenance_ended'));
  agent.stop();
});

test('maintenance started from the server (admin QR / dashboard) unlocks; ended remotely logs off', async () => {
  const { agent, win, client, now } = makeAgent();
  agent.start();
  await until(() => agent.phase === 'ready');
  client.emit('maintenance', { until: now() + 30 * 60_000, by: 'admin QR (a@b.c)' });
  assert.equal(agent.view().maintenance.by, 'admin QR (a@b.c)');
  client.emit('maintenance-end', {});
  await until(() => win.logoffs.length === 1);
  agent.stop();
});

test('staff account signed in instead of the patron: no lock UI, nothing enforced', async () => {
  const { agent, win } = makeAgent();
  win.current = { id: 2, user: 'LibraryAdmin' };
  agent.start();
  await wait(100);
  assert.equal(win.launches.length, 0);
  assert.equal(win.logoffs.length, 0);
  agent.stop();
});

test('local link: UI requests reach the agent and get answers', async () => {
  const { agent } = makeAgent({ agent: { serviceMode: false } });
  agent.phase = 'ready';
  const server = createUiServer({ port: 0 });
  server.on('connection', (c) => agent.attachUi(c));
  const port = await server.listen();
  const ui = new UiClient({ port });
  const msgs = [];
  ui.on('message', (m) => msgs.push(m));
  ui.on('up', () => ui.send({ type: 'hello', pid: process.pid }));
  ui.start();
  await until(() => msgs.some((m) => m.type === 'hello'));
  assert.ok(msgs.some((m) => m.type === 'view'));
  assert.deepEqual(await ui.request('confirm_code', { code: '123456' }), { ok: true });
  assert.equal((await ui.request('confirm_code', { code: 'abc' })).ok, false);
  assert.equal((await ui.request('extend')).minutes, 30);
  ui.stop();
  server.close();
});

test('live screen view: relayed between server and lock UI; no UI = unavailable; frames only for the open view', async () => {
  const { agent, win, client } = makeAgent();
  agent.start();
  await until(() => agent.phase === 'ready');
  // Nobody signed in / no lock UI yet.
  client.emit('remote', { type: 'remote_start', id: 'r1', by: 'Ada', ask: false });
  assert.deepEqual(client.sent.pop(), { type: 'remote_status', id: 'r1', status: 'unavailable', reason: 'Nobody is signed in on this PC yet (the lock screen app is not running).' });

  win.paths[1234] = 'C:\\Program Files\\Library PC\\Library PC.exe';
  const conn = fakeConn(agent);
  await until(() => agent.ui === conn);
  client.emit('remote', { type: 'remote_start', id: 'r2', by: 'Ada', ask: true });
  assert.ok(conn.out.some((m) => m.type === 'remote' && m.msg.type === 'remote_start' && m.msg.id === 'r2' && m.msg.ask === true), 'UI is told (and asks the patron)');
  const reply = async (msg) => { const id = Math.random(); conn.emit('message', { ...msg, id }); await until(() => conn.out.some((m) => m.type === 'reply' && m.id === id)); return conn.out.find((m) => m.type === 'reply' && m.id === id).result; };

  assert.deepEqual(await reply({ type: 'remote_status', viewId: 'r2', status: 'live', control: false }), { ok: true });
  assert.equal(client.sent.at(-1).status, 'live');
  assert.equal((await reply({ type: 'remote_frame', viewId: 'r2', w: 1, h: 1, data: 'QUJD' })).ok, true);
  assert.deepEqual(client.sent.at(-1), { type: 'remote_frame', id: 'r2', w: 1, h: 1, data: 'QUJD' });
  assert.equal((await reply({ type: 'remote_frame', viewId: 'old', data: 'x' })).stop, true, 'frames of another view are refused');

  // Input for another view is not passed on.
  conn.out.length = 0;
  client.emit('remote', { type: 'remote_input', id: 'nope', ev: { t: 'move', x: 0, y: 0 } });
  client.emit('remote', { type: 'remote_input', id: 'r2', ev: { t: 'move', x: 0.5, y: 0.5 } });
  assert.deepEqual(conn.out.filter((m) => m.type === 'remote').map((m) => m.msg.id), ['r2']);

  // The lock UI goes away (log-off): the server is told the view ended.
  conn.emit('close');
  assert.equal(client.sent.at(-1).status, 'ended');
  assert.equal(agent.remote, null);
  agent.stop();
});

test('power commands: shut down warns then runs; wake broadcasts for a neighbour', async () => {
  const { agent, client } = makeAgent();
  const shut = []; const woke = [];
  agent.shutdownFn = (s) => shut.push(s); agent.wakeFn = (mac, b) => woke.push([mac, b]);
  agent.start();
  client.emit('command', { type: 'shutdown', delaySeconds: 30 });
  assert.deepEqual(shut, process.platform === 'win32' ? [30] : []);
  client.emit('command', { type: 'wake', mac: 'aa:bb:cc:dd:ee:ff', broadcast: '10.0.4.255' });
  assert.deepEqual(woke, [['aa:bb:cc:dd:ee:ff', '10.0.4.255']]);
  agent.stop();
});

test('peripherals: registration only when free; afterwards only missing registered devices are reported', async () => {
  const { agent, client } = makeAgent();
  let present = [
    { key: 'Keyboard|HID\\VID_1', cls: 'Keyboard', name: 'K120' },
    { key: 'Monitor|DISPLAY\\DEL1', cls: 'Monitor', name: 'Dell' },
    { key: 'Monitor|DISPLAY\\DEL1', cls: 'Monitor', name: 'Dell' },
  ];
  agent.listDevicesFn = async () => present;
  agent.start();
  // During a session the PC refuses to send its device list (it would include the patron's devices).
  client.session = { id: 1 };
  await agent.registerDevices();
  assert.equal(client.sent.some((m) => m.type === 'devices_list'), false);
  client.session = null;
  await agent.registerDevices();
  assert.equal(client.sent.find((m) => m.type === 'devices_list').devices.length, 3);

  client.server = { devices: present.map((d) => d.key) };
  client.sent.length = 0;
  // A patron plugs in their own headset and USB stick, and unplugs one library monitor.
  present = [present[0], present[1], { key: 'Media|USB\\VID_9', cls: 'Media', name: 'My headset' }];
  await agent.checkDevices();
  assert.deepEqual(client.sent.at(-1), { type: 'devices_status', missing: ['Monitor|DISPLAY\\DEL1'] });
  assert.doesNotMatch(JSON.stringify(client.sent), /headset|VID_9/, 'patron devices never leave the PC');
  // Same state: nothing new to report. Can't read devices: never "everything missing".
  const n = client.sent.length;
  await agent.checkDevices();
  assert.equal(client.sent.length, n);
  agent.listDevicesFn = async () => null;
  await agent.checkDevices();
  assert.equal(client.sent.length, n);
  agent.stop();
});

test('device keys ignore the USB port; built-in sound chips are not watched', () => {
  const { normalize, missing } = require('../src/devices');
  const n = normalize([
    { cls: 'Keyboard', name: 'K120', id: 'HID\\VID_046D&PID_C31C&MI_00\\7&2A9E&0&0000' },
    { cls: 'MEDIA', name: 'Realtek Audio', id: 'HDAUDIO\\FUNC_01&VEN_10EC' },
    { cls: 'MEDIA', name: 'USB headset', id: 'USB\\VID_1B3F&PID_2008&MI_00\\8&1' },
    { cls: 'DiskDrive', name: 'USB stick', id: 'USBSTOR\\DISK' },
  ]);
  assert.deepEqual(n.map((d) => d.key), ['Keyboard|HID\\VID_046D&PID_C31C&MI_00', 'Media|USB\\VID_1B3F&PID_2008&MI_00']);
  const samePortMoved = normalize([{ cls: 'Keyboard', name: 'K120', id: 'HID\\VID_046D&PID_C31C&MI_00\\9&FFFF&0&0000' }]);
  assert.deepEqual(missing([n[0].key], samePortMoved), []);
});

test('setup client: shows the QR, never unlocks, reports when staff placed the PC', async () => {
  const { SetupClient } = require('../src/setup');
  let n = 0;
  const poll = async () => { n++; if (n === 1) return { setup: { code: 'ABC-234', url: 'https://x/setup/ABC-234', qrSvg: '<svg/>' }, online: true }; return { enrolled: { deviceToken: 'lpc_z', pcId: 'PC-030', number: 30, name: 'B-02-R' } }; };
  const c = new SetupClient({ poll, intervalMs: 20, log: quiet });
  const views = []; let enrolled = null;
  c.on('update', (v) => views.push(v)); c.on('enrolled', (e) => { enrolled = e; });
  c.start();
  await until(() => enrolled);
  assert.equal(views[0].state, 'setup');
  assert.equal(views[0].setup.code, 'ABC-234');
  assert.equal(views[0].session, null);
  assert.equal((await c.confirmCode('123456')).ok, false, 'a code can never unlock a PC that is not set up');
  assert.equal(enrolled.name, 'B-02-R');
  c.stop();

  // With the agent: the PC stays locked in "setup" and the UI gets the setup view.
  const { agent, win } = makeAgent({ agent: {} });
  agent.client = new SetupClient({ poll: async () => ({ setup: { code: 'QQQ-222', url: 'u', qrSvg: '<svg/>' } }), intervalMs: 20, log: quiet });
  win.paths[1234] = 'C:\\Program Files\\Library PC\\Library PC.exe';
  agent.start();
  const conn = fakeConn(agent);
  await until(() => conn.out.some((m) => m.type === 'view' && m.view.state === 'setup' && m.view.setup && m.view.setup.code === 'QQQ-222'));
  assert.equal(agent.view().session, null);
  agent.stop();
});

test('apps & sites: counts only the app in front, skips Windows parts; site names from browser history in the session window', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { AppTracker, readBrowserSites, siteName } = require('../src/activity');
  const reports = [];
  let n = 0;
  const lists = [
    [{ exe: 'WINWORD.EXE', name: 'Microsoft Word', front: true }, { exe: 'chrome.exe', name: 'Google Chrome', front: false }, { exe: 'explorer.exe', name: 'Windows Explorer', front: false }, { exe: 'Library PC.exe', name: 'Library PC', front: false }],
    [{ exe: 'WINWORD.EXE', name: 'Microsoft Word', front: false }, { exe: 'chrome.exe', name: 'Google Chrome', front: true }],
  ];
  const t = new AppTracker({ listApps: async () => lists[Math.min(n++, 1)], report: async (a) => reports.push(a), intervalMs: 15000, flushMs: 1e9, log: quiet });
  await t.sample(); await t.sample();
  await t.flush();
  assert.deepEqual(reports[0].sort((a, b) => a.name.localeCompare(b.name)), [{ name: 'Google Chrome', seconds: 15 }, { name: 'Microsoft Word', seconds: 15 }]);

  assert.equal(siteName('fr.m.wikipedia.org'), 'wikipedia.org');
  assert.equal(siteName('www.bbc.co.uk'), 'bbc.co.uk');
  assert.equal(siteName('www.service-public.gov.ma'), 'service-public.gov.ma');
  assert.equal(siteName('192.168.1.10'), null);
  assert.equal(siteName('localhost'), null);

  // A fake patron profile with Chrome-style and Firefox-style history (never a real browser profile).
  const SQL = await require('sql.js')();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-home-'));
  const from = Date.UTC(2026, 10, 17, 10, 0); const to = from + 3600_000;
  const chromeDir = path.join(home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data', 'Default'); fs.mkdirSync(chromeDir, { recursive: true });
  const c = new SQL.Database();
  c.run('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT); CREATE TABLE visits (id INTEGER PRIMARY KEY, url INTEGER, visit_time INTEGER)');
  const ct = (ms) => (ms + 11644473600000) * 1000;
  c.run("INSERT INTO urls VALUES (1, 'https://fr.wikipedia.org/wiki/Maroc?secret=1'), (2, 'https://www.youtube.com/watch?v=abc'), (3, 'chrome://settings'), (4, 'https://old.example.com/')");
  c.run('INSERT INTO visits VALUES (1, 1, ?), (2, 1, ?), (3, 2, ?), (4, 3, ?), (5, 4, ?)', [ct(from + 60_000), ct(from + 120_000), ct(from + 300_000), ct(from + 400_000), ct(from - 3600_000)]);
  fs.writeFileSync(path.join(chromeDir, 'History'), Buffer.from(c.export()));
  const ffDir = path.join(home, 'AppData', 'Roaming', 'Mozilla', 'Firefox', 'Profiles', 'abc.default'); fs.mkdirSync(ffDir, { recursive: true });
  const f = new SQL.Database();
  f.run('CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT); CREATE TABLE moz_historyvisits (id INTEGER PRIMARY KEY, place_id INTEGER, visit_date INTEGER)');
  f.run("INSERT INTO moz_places VALUES (1, 'https://en.wikipedia.org/wiki/X'), (2, 'https://mail.example.org/inbox')");
  f.run('INSERT INTO moz_historyvisits VALUES (1, 1, ?), (2, 2, ?)', [(from + 900_000) * 1000, (from + 1_000_000) * 1000]);
  fs.writeFileSync(path.join(ffDir, 'places.sqlite'), Buffer.from(f.export()));
  const sites = await readBrowserSites({ home, from, to, SQL, log: quiet });
  assert.deepEqual(sites.map((s) => [s.domain, s.visits]), [['wikipedia.org', 3], ['youtube.com', 1], ['example.org', 1]], 'only this session; names only');
  assert.doesNotMatch(JSON.stringify(sites), /Maroc|secret|watch|inbox|old\.example/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('apps & sites in the agent: forwarded only during a session with recording on; site names read after log-off, on installed PCs only', async () => {
  const { agent, client, win, cleaner } = makeAgent();
  win.paths[1234] = 'C:\\Program Files\\Library PC\\Library PC.exe';
  agent.start();
  const conn = fakeConn(agent);
  await until(() => agent.ui === conn);
  const reply = async (msg) => { const id = Math.random(); conn.emit('message', { ...msg, id }); await until(() => conn.out.some((m) => m.type === 'reply' && m.id === id)); return conn.out.find((m) => m.type === 'reply' && m.id === id).result; };
  client.session = { id: 7 };
  assert.equal((await reply({ type: 'activity_apps', apps: [{ name: 'Word', seconds: 15 }] })).ok, false, 'recording off');
  client.server = { tracking: true };
  assert.equal((await reply({ type: 'activity_apps', apps: [{ name: 'Word', seconds: 15 }] })).ok, true);
  assert.deepEqual(client.sent.at(-1), { type: 'activity', sessionId: 7, apps: [{ name: 'Word', seconds: 15 }] });
  // Session ends: after log-off the agent reads the patron profile's browser history (fake here) and reports site names.
  cleaner.home = 'C:\\Users\\Patron';
  let asked = null;
  agent.readSitesFn = async (o) => { asked = o; return [{ domain: 'wikipedia.org', visits: 2, first: 1, last: 2 }]; };
  client.emit('session-start', { id: 7 });
  client.session = null;
  client.emit('session-end', { reason: 'time_up', sessionId: 7 });
  await until(() => client.sent.some((m) => m.type === 'activity' && m.sites));
  assert.equal(asked.home, 'C:\\Users\\Patron');
  assert.deepEqual(client.sent.find((m) => m.sites), { type: 'activity', sessionId: 7, sites: [{ domain: 'wikipedia.org', visits: 2, first: 1, last: 2 }] });
  agent.stop();
});

test('accounts on the PC: guest password removed again, admin password rotated and sent when changed by someone, SYSTEM ignored, nothing lost offline', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { AccountWatcher, randomPassword } = require('../src/accounts');
  for (let i = 0; i < 20; i++) { const p = randomPassword(); assert.ok(p.length === 20 && /[A-Z]/.test(p) && /[a-z]/.test(p) && /\d/.test(p) && /[!#%+\-=?@]/.test(p)); }
  const list = [
    { name: 'Patron', sid: 'S-1-5-21-1-2-3-1001', enabled: true, admin: false }, { name: 'LibAdmin', sid: 'S-1-5-21-1-2-3-1002', enabled: true, admin: true },
    { name: 'bob', sid: 'S-1-5-21-1-2-3-1003', enabled: true, admin: false }, { name: 'Administrator', sid: 'S-1-5-21-1-2-3-500', enabled: false, admin: true },
  ];
  let events = [];
  const calls = [];
  const run = async (args, input) => {
    calls.push([args, input]);
    if (args[0] === '--accounts') return { ok: true, stdout: JSON.stringify(list) };
    if (args[0] === '--account-events') return { ok: true, stdout: JSON.stringify(events) };
    if (args[0] === '--set-password') return { ok: true, stdout: 'ok' };
    return { ok: false, stdout: '' };
  };
  const cleared = [];
  const sent = [];
  const client = { connection: 'online', server: { accounts: { manageAdmin: true, adminAccount: '' } }, send: (m) => { if (client.connection !== 'online') return false; sent.push(m); return true; } };
  let t = 1_000_000;
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-acc-')), 'accounts.json');
  const w = new AccountWatcher({ run, clearGuestPassword: async (a) => { cleared.push(a); return true; }, client, cfg: { patronAccount: 'Patron' }, stateFile, log: quiet, now: () => t, makePassword: () => 'Aa1!aaaaaaaaaaaaaaaa' });

  // First check: the managed admin password is set and sent (and kept until the server confirms).
  await w.check();
  assert.deepEqual(calls.find((c) => c[0][0] === '--set-password'), [['--set-password', 'LibAdmin'], 'Aa1!aaaaaaaaaaaaaaaa'], 'password via stdin, not the command line');
  assert.ok(sent.some((m) => m.type === 'admin_password' && m.account === 'LibAdmin'));
  const rep = sent.find((m) => m.type === 'accounts');
  assert.deepEqual(rep.accounts.map((a) => a.role), ['guest', 'admin', 'other', 'builtin']);
  assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pending, 'kept until confirmed');
  w.acknowledged('LibAdmin');
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pending, undefined);

  // Someone (bob) puts a password on the guest and changes the admin password; SYSTEM's own change is ignored.
  sent.length = 0; calls.length = 0; t += 60_000;
  events = [
    { id: 4724, at: t - 3000, target: 'Patron', targetSid: list[0].sid, groupSid: '', by: 'PC\\bob', bySid: 'S-1-5-21-1-2-3-1003' },
    { id: 4723, at: t - 2000, target: 'LibAdmin', targetSid: list[1].sid, groupSid: '', by: 'PC\\bob', bySid: 'S-1-5-21-1-2-3-1003' },
    { id: 4724, at: t - 1000, target: 'Patron', targetSid: list[0].sid, groupSid: '', by: 'NT AUTHORITY\\SYSTEM', bySid: 'S-1-5-18' },
    { id: 4732, at: t - 500, target: 'bob', targetSid: list[2].sid, groupSid: 'S-1-5-32-545', by: 'PC\\LibAdmin', bySid: 'x' }, // added to Users: not reported
  ];
  await w.check();
  assert.deepEqual(cleared, ['Patron']);
  const ev = sent.find((m) => m.type === 'accounts').events;
  assert.deepEqual(ev.map((e) => [e.type, e.account, e.by, e.action]), [
    ['password_reset', 'Patron', 'PC\\bob', 'password removed again'],
    ['password_changed', 'LibAdmin', 'PC\\bob', 'new password set – see the dashboard'],
  ]);
  assert.ok(sent.some((m) => m.type === 'admin_password' && /changed on the PC by PC\\bob/.test(m.reason)));
  // Same events again: not reported twice.
  sent.length = 0; t += 60_000;
  await w.check();
  assert.equal((sent.find((m) => m.type === 'accounts') || { events: [] }).events.length, 0);

  // Offline: no new admin password is set; reports wait and are sent later.
  client.connection = 'offline'; calls.length = 0; t += 60_000;
  events = [{ id: 4720, at: t - 1000, target: 'eve', targetSid: 'S-1-5-21-1-2-3-1009', groupSid: '', by: 'PC\\bob', bySid: 'y' }];
  assert.equal(await w.rotateNow(), false);
  assert.equal(calls.some((c) => c[0][0] === '--set-password'), false);
  await w.check();
  client.connection = 'online'; sent.length = 0; t += 60_000;
  await w.check();
  assert.ok(sent.find((m) => m.type === 'accounts').events.some((e) => e.type === 'account_created' && e.account === 'eve' && e.by === 'PC\\bob'), 'sent once back online');
});

test('guest account is set up WITHOUT a password and the guest cannot change it', async () => {
  const fs = require('fs');
  const src = fs.readFileSync(require.resolve('../src/service/bootstrap.js'), 'utf8');
  assert.match(src, /New-LocalUser -Name \$name -NoPassword/);
  assert.match(src, /SetPassword\(''\)/);
  assert.match(src, /UserMayChangePassword \$false/);
  assert.doesNotMatch(src, /'DefaultPassword', password/, 'no random password for the automatic sign-in any more');
});

test('switch to admin account: wrong password refused; correct one turns off auto-login, logs the guest off, and keeps it off when the admin signs in (no automatic guest sign-in)', { skip: process.platform !== 'win32' }, async () => {
  const { agent, win } = makeAgent();
  const autologon = [];
  agent.boot = { setAutoLogon: async (on) => { autologon.push(on); return true; } };

  const bad = await agent.requestAdminSwitch('wrong');
  assert.equal(bad.ok, false);
  assert.equal(autologon.length, 0);
  assert.equal(win.logoffs.length, 0);

  const ok = await agent.requestAdminSwitch('correct horse');
  assert.equal(ok.ok, true);
  assert.deepEqual(autologon, [false], 'guest auto-login turned off');
  assert.equal(win.logoffs.length, 1, 'guest logged off');
  assert.ok(agent.adminSwitch);

  // The admin signs in -> auto-login is restored (so the guest returns when the admin signs out) and the switch ends.
  win.current = { id: 2, user: 'LibraryAdmin' };
  await agent.supervise();
  assert.deepEqual(autologon, [false, false]);
  assert.equal(agent.adminSwitch, null);
});

test('uninstall code at the PC: typing it removes Library PC (offline, from the stored hash)', async () => {
  const { agent, client } = makeAgent({ cfg: { devMode: true } });
  client.server = { uninstallCode: 'REMOVE-42' };
  agent.syncUninstallCode();
  assert.ok(agent.uninstallHash, 'code hashed and kept for offline use');
  assert.equal(agent.isUninstallCode('nope'), false);
  assert.equal(agent.isUninstallCode('REMOVE-42'), true);
  let by = null; agent.on('uninstall', (b) => { by = b; });
  const r = agent.staffUnlock('REMOVE-42', 30);
  assert.deepEqual(r, { ok: true, uninstall: true });
  assert.equal(by, 'uninstall code at the PC'); // devMode: it emits instead of really uninstalling
});

const { cmpVersion, parseVersion } = require('../src/updater');
test('auto-update: version compare/parse, and the update is skipped in dev mode (no real msiexec)', () => {
  assert.equal(cmpVersion('1.14.0', '1.13.9'), 1);
  assert.equal(cmpVersion('1.2.0', '1.2.0'), 0);
  assert.equal(cmpVersion('1.9.0', '1.10.0'), -1);
  assert.equal(parseVersion('1.14.0 (service)'), '1.14.0');
  const { agent, client } = makeAgent({ cfg: { devMode: true } });
  client.version = '1.13.0 (service)';
  client.server = { update: { version: '1.14.0', url: 'https://x/LibraryPC-1.14.0.msi', sha256: 'abc' } };
  agent.maybeUpdate(); // devMode: returns before touching msiexec
  assert.equal(agent._updating, undefined);
  assert.equal(agent.myVersion(), '1.13.0');
});

test('admin QR -> admin account: the guest is signed out and auto-sign-in is turned off', { skip: process.platform !== 'win32' }, async () => {
  const { agent, win } = makeAgent();
  const autologon = [];
  agent.boot = { setAutoLogon: async (on) => { autologon.push(on); return true; } };
  // The server forwards the admin's choice as a command (no staff password: the Google admin account authorised it).
  agent.runCommand({ type: 'admin_account', by: 'admin@code212.ma' });
  await until(() => win.logoffs.length === 1);
  assert.deepEqual(win.logoffs, [1]);
  assert.deepEqual(autologon, [false], 'auto-sign-in is turned off so staff can sign in to the admin account');
  assert.ok(agent.adminSwitch, 'the agent is waiting for the admin sign-in');
});

test('guest code -> name form -> local session, logged for later sync', () => {
  const { agent } = makeAgent();
  agent.client.server = { guestCode: 'GUEST-1', sessionMinutes: 45 };
  agent.syncUninstallCode(); // also syncs the guest/admin codes and the session length
  assert.ok(agent.isGuestCode('GUEST-1'));
  assert.equal(agent.isGuestCode('nope'), false);
  // Typing the guest code in the staff box asks the lock screen to show the name form.
  assert.deepEqual(agent.staffUnlock('GUEST-1', 30), { ok: true, guestForm: true });
  // Starting with a name opens a local session and logs it.
  assert.ok(agent.startGuestSession('  Youssef  ').ok);
  assert.equal(agent.guestSession.name, 'Youssef');
  assert.equal(agent.offlineLog.length, 1);
  assert.equal(agent.offlineLog[0].endedAt, null);
  // The view shows a session (so the desktop unlocks) with the name and a countdown.
  const v = agent.view();
  assert.equal(v.session.displayName, 'Youssef');
  assert.ok(v.session.offline && v.session.remainingMs > 44 * 60_000);
});

test('admin code switches to the Windows admin account, offline', { skip: process.platform !== 'win32' }, async () => {
  const { agent, win } = makeAgent();
  agent.client.server = { adminCode: 'ADMIN-1' };
  agent.syncUninstallCode();
  const autologon = [];
  agent.boot = { setAutoLogon: async (on) => { autologon.push(on); return true; } };
  assert.ok(agent.isAdminCode('ADMIN-1'));
  const r = await agent.staffUnlock('ADMIN-1', 30);
  assert.ok(r.ok);
  assert.deepEqual(autologon, [false]);
  assert.equal(win.logoffs.length, 1);
});

test('offline sessions upload only when ended, and are dropped once the server acks them', () => {
  const { agent } = makeAgent();
  agent.client.connection = 'online';
  const sent = [];
  agent.client.send = (m) => { sent.push(m); return true; };
  agent.offlineLog = [{ ref: 'r1', name: 'A', startedAt: 1, endsAt: 2, endedAt: 2 }, { ref: 'r2', name: 'B', startedAt: 3, endsAt: 4, endedAt: null }];
  agent.syncOfflineSessions();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'offline_sessions');
  assert.deepEqual(sent[0].sessions.map((s) => s.ref), ['r1']); // the still-open one waits
  agent.onOfflineAck(['r1']);
  assert.deepEqual(agent.offlineLog.map((e) => e.ref), ['r2']);
});

test('removing the app reports an uninstall attempt to the server', () => {
  const { agent } = makeAgent({ cfg: { devMode: true } }); // devMode: it does not really uninstall
  agent.uninstallSelf('uninstall code at the PC');
  assert.ok(agent.client.sent.some((m) => m.type === 'uninstall_attempt' && /uninstall code/.test(m.by)));
});

test('Go to admin account accepts the admin code even when no staff password is set', async () => {
  const { agent } = makeAgent({ cfg: { staffPasswordHash: undefined, devMode: true } });
  agent.client.server = { adminCode: '2020' };
  agent.syncUninstallCode();
  const r = await agent.requestAdminSwitch('2020');
  assert.equal(r.ok, true);
  assert.equal(await agent.requestAdminSwitch('nope').then((x) => x.ok), false);
});
