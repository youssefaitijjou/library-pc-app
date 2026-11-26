'use strict';
/* End-to-end: real HTTP + WebSocket server on PostgreSQL (PGlite), simulated PCs using the real client core. */
const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');
const { createApp } = require('../src/app');
const { PcClient } = require('../../client/src/core');

const MIN = 60_000;
let clock = Date.now();
const config = {
  isProd: false, port: 0, publicUrl: 'http://localhost', googleClientId: '', googleClientSecret: '',
  adminEmails: ['admin@library.org'], sessionSecret: 'test-secret-test-secret-test-secret!!',
  devLogin: true, trustProxy: false, requireTls: false,
};

let srv; let base; const pcs = []; const tokens = {};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const t = Date.now();
  while (Date.now() - t < ms) { if (await fn()) return true; await wait(20); }
  throw new Error('timeout waiting for condition');
}

async function login(email) {
  const res = await fetch(`${base}/auth/dev`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `email=${encodeURIComponent(email)}&name=Test+User&next=/r` });
  const cookie = res.headers.get('set-cookie').split(';')[0];
  return async (method, path, body) => {
    const r = await fetch(`${base}${path}`, { method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
}

async function enroll(code, n) {
  const r = await fetch(`${base}/api/devices/enroll`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, pcNumber: n }) });
  return { status: r.status, body: await r.json() };
}

function startPc(n, token = tokens[n]) {
  const c = new PcClient({ serverUrl: base, deviceToken: token, pcId: `PC-${String(n).padStart(3, '0')}`, pcNumber: n, pcName: `PC ${n}` }, { WebSocket });
  c.events = [];
  for (const ev of ['session-start', 'session-end', 'warning', 'message', 'maintenance', 'maintenance-end']) c.on(ev, (x) => c.events.push([ev, x]));
  c.start();
  pcs.push(c);
  return c;
}
const pcFor = (id) => pcs.find((c) => c.cfg.pcId === id);
let enrollCode;

// Runs on PGlite (PostgreSQL in-process) by default. To run against a real PostgreSQL server:
//   TEST_DATABASE_URL=postgres://user:pass@localhost:5432/library_test npm test
// The schema of that database is dropped first, so its name must contain "test".
const TEST_DB = process.env.TEST_DATABASE_URL || 'pglite:memory';

test.before(async () => {
  if (TEST_DB.startsWith('postgres')) {
    const dbName = new URL(TEST_DB).pathname.slice(1);
    if (!/test/i.test(dbName)) throw new Error(`Refusing to reset "${dbName}": TEST_DATABASE_URL must point to a database whose name contains "test".`);
    const pg = require('pg');
    const c = new pg.Client({ connectionString: TEST_DB });
    await c.connect();
    await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await c.end();
  }
  srv = await createApp(config, { databaseUrl: TEST_DB, now: () => clock });
  await new Promise((r) => srv.server.listen(0, r));
  base = `http://localhost:${srv.server.address().port}`;
  srv.library.publicUrl = base;
  // Admin creates an enrollment code; each PC exchanges it for its own device token.
  enrollCode = (await srv.library.createEnrollmentCode({ hours: 24, maxUses: 20 }, 'test')).code;
  for (let i = 1; i <= 5; i++) {
    const r = await enroll(enrollCode, i);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    tokens[i] = r.body.deviceToken;
    startPc(i);
  }
  await until(() => pcs.every((p) => p.connection === 'online'));
});

test.after(async () => { for (const p of pcs) p.stop(); await srv.close(); });

test('enrolled PCs connect with their device token and show the lock screen', async () => {
  for (const p of pcs) {
    assert.equal(p.view().state, 'free');
    assert.match(p.server.qrUrl, /\/p\/PC-00\d\?t=/);
    assert.match(p.server.qrSvg, /<svg/);
    assert.match(tokens[p.cfg.pcNumber], /^lpc_[A-Za-z0-9_-]{43}$/);
  }
  assert.equal((await srv.library.snapshot()).counts.free, 5);
  // Only a hash of each token is stored.
  const row = await srv.db.one("SELECT token_hash FROM pcs WHERE id = 'PC-001'");
  assert.match(row.token_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(row.token_hash, tokens[1]);
});

test('connections without a valid device token are refused before the WebSocket opens', async () => {
  const bad = startPc(99, `lpc_${'x'.repeat(43)}`);
  await until(() => bad.fatal);
  assert.match(bad.fatal, /not enrolled|revoked/);
  bad.stop();
  pcs.splice(pcs.indexOf(bad), 1);
  // A PC cannot connect with another PC's identity: the token decides who it is.
  const r = await fetch(`${base}/ws/pc`, { headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' } }).catch((e) => e);
  assert.ok(r instanceof Error || r.status === 401);
});

let alice;
test('entrance flow: reserve -> code on PC -> unlock -> admin extends -> patron ends', async () => {
  alice = await login('alice@gmail.com');
  const r = await alice('POST', '/api/reserve');
  assert.equal(r.status, 200);
  const res = r.body.reservation;
  assert.ok(res, 'reservation created');
  assert.equal(res.durationMinutes, 60);
  assert.equal(res.arriveBy, clock + 10 * MIN, 'start-before = now + 10 min');
  assert.match(res.code, /^\d{6}$/);

  // Reserving again is idempotent.
  const again = await alice('POST', '/api/reserve');
  assert.equal(again.body.reservation.id, res.id);

  const pc = pcFor(res.pcId);
  await until(() => pc.view().state === 'reserved');

  const wrong = await pc.confirmCode(res.code === '000000' ? '111111' : '000000');
  assert.equal(wrong.ok, false);

  const ok = await pc.confirmCode(res.code);
  assert.equal(ok.ok, true);
  await until(() => pc.session);
  assert.equal(pc.view().state, 'in_use');
  assert.ok(Math.abs(pc.remainingMs() - 60 * MIN) < 2000);
  assert.equal(pc.session.displayName, 'Test');

  const me = await alice('GET', '/api/me');
  assert.equal(me.body.session.pcId, res.pcId);
  assert.equal(me.body.reservation, null);

  const admin = await login('admin@library.org');
  const ext = await admin('POST', `/api/admin/pcs/${res.pcId}/extend`, { minutes: 15 });
  assert.equal(ext.status, 200);
  await until(() => pc.remainingMs() > 74 * MIN);

  // Non-admins can't use admin API.
  assert.equal((await alice('GET', '/api/admin/snapshot')).status, 403);

  pc.requestEnd();
  await until(async () => !(await srv.library.openSessionForPc(res.pcId)));
  assert.ok(pc.events.some(([e, x]) => e === 'session-end' && x.reason === 'user'));
  const hist = await admin('GET', '/api/admin/history');
  assert.equal(hist.body[0].end_reason, 'user');
});

test('scan flow: scanning the reserved PC\'s QR with the same account unlocks it', async () => {
  const r = (await alice('POST', '/api/reserve')).body.reservation;
  const pc = pcFor(r.pcId);
  await until(() => pc.view().state === 'reserved');
  // Scanning a different PC tells the patron where to go.
  const other = onlinePcs().find((p) => p !== pc && p.server.qrUrl);
  const wrongScan = await alice('POST', '/api/scan', { pcId: other.cfg.pcId, t: new URL(other.server.qrUrl).searchParams.get('t') });
  assert.equal(wrongScan.status, 409);
  assert.match(wrongScan.body.message, new RegExp(`reserved computer is ${r.pcName}`), 'patrons see PC names');
  // Expired/forged token is refused.
  assert.equal((await alice('POST', '/api/scan', { pcId: r.pcId, t: 'forged' })).status, 400);

  const t = new URL(pc.server.qrUrl).searchParams.get('t');
  const scan = await alice('POST', '/api/scan', { pcId: r.pcId, t });
  assert.equal(scan.status, 200);
  assert.equal(scan.body.result, 'started');
  await until(() => pc.session);
});

test('session ends when time runs out; warnings fire on the PC', async () => {
  const s = (await srv.library.userStatus(1)).session;
  const pc = pcFor(s.pc_id);
  // Shorten the session to 10m 01s on the server; the PC re-syncs.
  await srv.library.extendSession(s.id, -50, 'test');
  await until(() => pc.remainingMs() < 11 * MIN);
  // Fast-forward the PC's monotonic clock by shifting its end time, then tick.
  pc.lastRemaining = 10 * MIN + 1000;
  pc.session.endsAtMono = performance.now() + 10 * MIN - 1000;
  pc.tick();
  assert.ok(pc.events.some(([e, m]) => e === 'warning' && m === 10));
  // Server-side expiry.
  clock += 61 * MIN;
  await srv.library.tick();
  await until(() => !pc.session);
  assert.ok(pc.events.some(([e, x]) => e === 'session-end' && x.reason === 'time_up'));
  clock -= 61 * MIN; // keep later tests in "today"
});

test('no-show: reservation is cancelled after 10 minutes and the PC is freed', async () => {
  const bob = await login('bob@gmail.com');
  const r = (await bob('POST', '/api/reserve')).body.reservation;
  const pc = pcFor(r.pcId);
  await until(() => pc.view().state === 'reserved');
  clock += 10 * MIN + 1000;
  await srv.library.tick();
  await until(() => pc.view().state === 'free');
  assert.equal((await bob('GET', '/api/me')).body.reservation, null);
  clock -= 10 * MIN + 1000;
});

test('walk-up: scanning a free PC without a reservation books and unlocks it', async () => {
  const carol = await login('carol@gmail.com');
  const pc = pcs.find((p) => p.view().state === 'free');
  // The previous test moved the fake clock back; ask for a fresh lock-screen state (new QR token).
  const before = pc.server;
  pc.send({ type: 'state_request' });
  await until(() => pc.server !== before);
  const t = new URL(pc.server.qrUrl).searchParams.get('t');
  const r = await carol('POST', '/api/scan', { pcId: pc.cfg.pcId, t });
  assert.equal(r.body.result, 'started', JSON.stringify(r.body));
  await until(() => pc.session);
  // Staff message reaches the PC.
  const admin = await login('admin@library.org');
  await admin('POST', `/api/admin/pcs/${pc.cfg.pcId}/message`, { text: 'Closing soon' });
  await until(() => pc.events.some(([e, x]) => e === 'message' && x === 'Closing soon'));
  // Admin ends it.
  await admin('POST', `/api/admin/pcs/${pc.cfg.pcId}/end`);
  await until(() => !pc.session);
});

const notified = async (email, tag) => {
  const id = (await srv.db.one('SELECT id FROM users WHERE email = ?', [email]))?.id;
  return srv.push.sent.some((n) => n.userId === id && (!tag || n.payload.tag === tag));
};
async function startSessionFor(user) {
  const r = (await user('POST', '/api/reserve')).body.reservation;
  const pc = pcFor(r.pcId);
  await until(() => pc.view().state === 'reserved');
  assert.equal((await pc.confirmCode(r.code)).ok, true);
  await until(() => pc.session);
  return { pc, r };
}

test('disabled and offline PCs are never assigned', async () => {
  const admin = await login('admin@library.org');
  await admin('POST', '/api/admin/pcs/PC-001/disable', { reason: 'Broken keyboard' });
  await until(() => pcFor('PC-001').view().state === 'disabled');
  pcFor('PC-002').stop();
  await until(() => !srv.library.online.has('PC-002'));
  const got = [];
  for (const e of ['u1@gmail.com', 'u2@gmail.com', 'u3@gmail.com']) {
    const u = await login(e);
    got.push((await u('POST', '/api/reserve')).body.reservation.pcId);
    await u('POST', '/api/me/cancel');
  }
  assert.ok(!got.includes('PC-001') && !got.includes('PC-002'));
});

test('queue: when all PCs are busy patrons wait in line and get the next free PC with a phone notification', async () => {
  // Only PC-003..005 are usable now.
  const [u1, u2, u3, u4, u5] = await Promise.all(['q1', 'q2', 'q3', 'q4', 'q5'].map((n) => login(`${n}@gmail.com`)));
  for (const u of [u1, u2, u3]) assert.ok((await u('POST', '/api/reserve')).body.reservation);
  const w4 = await u4('POST', '/api/reserve');
  assert.equal(w4.status, 200);
  assert.equal(w4.body.reservation, null);
  assert.equal(w4.body.queue.position, 1);
  const w5 = await u5('POST', '/api/reserve');
  assert.equal(w5.body.queue.position, 2);
  assert.equal((await u5('POST', '/api/reserve')).body.queue.position, 2, 'joining again keeps your place');

  const admin = await login('admin@library.org');
  assert.equal((await admin('GET', '/api/admin/snapshot')).body.queue.length, 2);

  // A PC frees up -> first in line gets it and is notified.
  await u1('POST', '/api/me/cancel');
  const s4 = (await u4('GET', '/api/me')).body;
  assert.ok(s4.reservation, 'q4 got a PC');
  assert.equal(s4.reservation.fromQueue, true);
  assert.equal(s4.reservation.ticket, w4.body.queue.ticket, 'the waiting ticket number is kept for the PC');
  assert.equal(w5.body.queue.ticket, w4.body.queue.ticket + 1);
  assert.equal(s4.queue, null);
  assert.ok(await notified('q4@gmail.com', 'pc-ready'));
  assert.equal((await u5('GET', '/api/me')).body.queue.position, 1);

  // Leaving the line.
  await u5('POST', '/api/me/leave-queue');
  assert.equal((await u5('GET', '/api/me')).body.queue, null);
  for (const u of [u2, u3, u4]) await u('POST', '/api/me/cancel');
});

test('queue can be turned off: a full house then answers "all busy"', async () => {
  const admin = await login('admin@library.org');
  await admin('PUT', '/api/admin/settings', { queueEnabled: false });
  const us = await Promise.all(['f1', 'f2', 'f3', 'f4'].map((n) => login(`${n}@gmail.com`)));
  for (const u of us.slice(0, 3)) await u('POST', '/api/reserve');
  assert.equal((await us[3]('POST', '/api/reserve')).status, 503);
  for (const u of us) await u('POST', '/api/me/cancel');
  await admin('PUT', '/api/admin/settings', { queueEnabled: true });
});

test('extensions: only near the end, limited count, and never while people are waiting', async () => {
  const admin = await login('admin@library.org');
  const ext = await login('ext@gmail.com');
  const { pc } = await startSessionFor(ext);
  let me = (await ext('GET', '/api/me')).body;
  assert.equal(me.session.canExtend, false);
  assert.match(me.session.extendReason, /last 15 minutes/);

  await admin('POST', `/api/admin/pcs/${pc.cfg.pcId}/extend`, { minutes: -50 }); // 10 min left
  me = (await ext('GET', '/api/me')).body;
  assert.equal(me.session.canExtend, true);
  assert.equal(me.session.extendMinutes, 30);
  await until(() => pc.session.extend && pc.session.extend.canExtend);

  // From the PC's timer.
  const r = await pc.requestExtend();
  assert.equal(r.ok, true);
  assert.equal(r.minutes, 30);
  await until(() => pc.remainingMs() > 39 * MIN);
  me = (await ext('GET', '/api/me')).body;
  assert.equal(me.session.extensions, 1);
  assert.equal(me.session.canExtend, false, 'max 1 extension');

  // Allow more extensions, but fill the house so someone waits.
  await admin('PUT', '/api/admin/settings', { maxExtensions: 3 });
  await admin('POST', `/api/admin/pcs/${pc.cfg.pcId}/extend`, { minutes: -30 });
  const others = await Promise.all(['e1', 'e2', 'e3'].map((n) => login(`${n}@gmail.com`)));
  for (const u of others) await u('POST', '/api/reserve'); // e1, e2 get PCs; e3 waits
  assert.ok((await others[2]('GET', '/api/me')).body.queue);
  const denied = await ext('POST', '/api/me/extend');
  assert.equal(denied.status, 409);
  assert.match(denied.body.message, /waiting/);
  await until(() => pc.session.extend && !pc.session.extend.canExtend);

  // Line empties -> extension available again (from the phone this time).
  await others[2]('POST', '/api/me/leave-queue');
  const ok = await ext('POST', '/api/me/extend');
  assert.equal(ok.status, 200);
  for (const u of others) await u('POST', '/api/me/cancel');
  await ext('POST', '/api/me/end');
  await admin('PUT', '/api/admin/settings', { maxExtensions: 1 });
});

test('maximum sessions per day per account', async () => {
  const admin = await login('admin@library.org');
  await admin('PUT', '/api/admin/settings', { dailyMaxSessions: 1 });
  const once = await login('once@gmail.com');
  const { pc } = await startSessionFor(once);
  pc.requestEnd();
  await until(async () => !(await srv.library.openSessionForPc(pc.cfg.pcId)));
  const again = await once('POST', '/api/reserve');
  assert.equal(again.status, 403);
  assert.match(again.body.message, /1 computer session for today/);
  await admin('PUT', '/api/admin/settings', { dailyMaxSessions: 0 });
});

test('blocked patrons and daily minute limits', async () => {
  const admin = await login('admin@library.org');
  const mallory = await login('mallory@gmail.com');
  const id = (await srv.db.one("SELECT id FROM users WHERE email = 'mallory@gmail.com'")).id;
  assert.equal((await admin('POST', `/api/admin/users/${id}/ban`, { reason: 'test' })).status, 400, 'a block needs a reason and a report');
  assert.equal((await admin('POST', `/api/admin/users/${id}/ban`, { reason: 'misuse', report: 'Tried to install software on PC 3 several times.' })).status, 200);
  assert.equal((await mallory('POST', '/api/reserve')).status, 403);
  await admin('POST', `/api/admin/users/${id}/unban`);

  await admin('PUT', '/api/admin/settings', { dailyLimitMinutes: 60 });
  const r = await alice('POST', '/api/reserve'); // alice used ~61 minutes earlier
  assert.equal(r.status, 403);
  assert.match(r.body.message, /60 minutes/);
  await admin('PUT', '/api/admin/settings', { dailyLimitMinutes: 0 });
});

test('opening hours: sessions are cut to closing time and every PC locks at closing', async () => {
  const d = new Date(clock + 30 * MIN);
  if (d.getDate() !== new Date(clock).getDate() || new Date(clock).getHours() < 1) return; // skip around midnight
  const hm = (t) => `${String(new Date(t).getHours()).padStart(2, '0')}:${String(new Date(t).getMinutes()).padStart(2, '0')}`;
  const admin = await login('admin@library.org');
  await admin('PUT', '/api/admin/settings', { openingTime: hm(clock - 60 * MIN), closingTime: hm(clock + 30 * MIN) });

  const late = await login('late@gmail.com');
  const { pc, r } = await startSessionFor(late);
  assert.ok(r.durationMinutes <= 30);
  assert.ok(pc.remainingMs() <= 30 * MIN + 1000);
  const waiting = await login('waiting@gmail.com');

  // Closing time arrives.
  clock += 31 * MIN;
  await srv.library.tick();
  await until(() => !pc.session);
  assert.ok(pc.events.some(([e, x]) => e === 'session-end' && x.reason === 'closed'));
  await until(() => pcs.filter((p) => p.connection === 'online').every((p) => ['closed', 'disabled'].includes(p.view().state)));
  assert.match(pc.view().closedMessage, /open at/);
  const refused = await waiting('POST', '/api/reserve');
  assert.equal(refused.status, 403);
  assert.match(refused.body.message, /closed/);
  assert.equal((await admin('POST', `/api/admin/pcs/${pc.cfg.pcId}/start`, { minutes: 30 })).status, 403);

  // Back to normal.
  clock -= 31 * MIN;
  await admin('PUT', '/api/admin/settings', { openingTime: '', closingTime: '' });
  await until(() => pc.view().state === 'free');
});

test('maintenance mode from the dashboard: PC unlocks for staff and is never given to patrons', async () => {
  const admin = await login('admin@library.org');
  const pc = pcs.find((p) => p.connection === 'online' && p.view().state === 'free');
  const id = pc.cfg.pcId;
  const r = await admin('POST', `/api/admin/pcs/${id}/maintenance`, { minutes: 20 });
  assert.equal(r.status, 200);
  await until(() => pc.events.some(([e, x]) => e === 'maintenance' && /dashboard/.test(x.by)));
  await until(() => pc.view().state === 'maintenance');
  const snap = (await admin('GET', '/api/admin/snapshot')).body;
  assert.equal(snap.pcs.find((p) => p.id === id).state, 'maintenance');
  assert.ok(!(await srv.library.freeOnlinePcs()).some((p) => p.id === id), 'not assignable');
  await admin('POST', `/api/admin/pcs/${id}/maintenance/end`);
  await until(() => pc.events.some(([e]) => e === 'maintenance-end'));
  await until(() => pc.view().state === 'free');
});

test('admin QR: an admin scanning a PC gets the maintenance choice; patrons are unaffected', async () => {
  const admin = await login('admin@library.org');
  const pc = pcs.find((p) => p.connection === 'online' && p.view().state === 'free');
  const before = pc.server; pc.send({ type: 'state_request' }); await until(() => pc.server !== before);
  const t = new URL(pc.server.qrUrl).searchParams.get('t');
  const choice = await admin('POST', '/api/scan', { pcId: pc.cfg.pcId, t });
  assert.equal(choice.body.result, 'admin_choice');
  assert.equal(choice.body.pcNumber, pc.cfg.pcNumber);
  assert.equal((await admin('POST', '/api/scan', { pcId: pc.cfg.pcId, t: 'forged', mode: 'maintenance' })).status, 400);
  const started = await admin('POST', '/api/scan', { pcId: pc.cfg.pcId, t, mode: 'maintenance', minutes: 15 });
  assert.equal(started.body.result, 'maintenance_started');
  await until(() => pc.events.some(([e, x]) => e === 'maintenance' && /admin QR/.test(x.by)));
  // A patron scanning the same PC now is refused.
  const pat = await login('scanpatron@gmail.com');
  const refused = await pat('POST', '/api/scan', { pcId: pc.cfg.pcId, t });
  assert.equal(refused.status, 409);
  await admin('POST', `/api/admin/pcs/${pc.cfg.pcId}/maintenance/end`);
  await until(() => pc.view().state === 'free');
});

test('maintenance started on the PC with the staff password is reported to the server', async () => {
  const admin = await login('admin@library.org');
  const pc = pcs.find((p) => p.connection === 'online' && p.view().state === 'free');
  pc.send({ type: 'maintenance_started', until: Date.now() + 10 * MIN, by: 'staff password' });
  await until(async () => (await srv.library.pcState(pc.cfg.pcId)).state === 'maintenance');
  const row = (await admin('GET', '/api/admin/snapshot')).body.pcs.find((p) => p.id === pc.cfg.pcId);
  assert.equal(row.maintenance.by, 'staff password');
  pc.send({ type: 'maintenance_ended', reason: 'staff' });
  await until(async () => (await srv.library.pcState(pc.cfg.pcId)).state === 'free');
  assert.ok((await srv.library.auditLog(20)).some((a) => a.action === 'pc.maintenance_end'));
});

test('device tokens: revoking disconnects the PC; a new token reconnects it; re-enrolling rotates the token', async () => {
  const admin = await login('admin@library.org');
  const pc = pcFor('PC-005');
  await until(() => pc.connection === 'online');
  assert.equal((await admin('DELETE', '/api/admin/pcs/PC-005/token')).status, 200);
  await until(() => pc.fatal && /revoked|changed/.test(pc.fatal));
  await until(() => !srv.library.online.has('PC-005'));
  // Staff issues a new token (shown once) and the PC is configured with it.
  const issued = await admin('POST', '/api/admin/pcs/PC-005/token');
  assert.match(issued.body.deviceToken, /^lpc_/);
  pc.stop(); pcs.splice(pcs.indexOf(pc), 1);
  const again = startPc(5, issued.body.deviceToken);
  await until(() => again.connection === 'online');
  // An enrolled PC can't be taken over with an enrollment code…
  assert.equal((await enroll(enrollCode, 5)).status, 409);
  assert.ok(await srv.library.authenticateDevice(issued.body.deviceToken), 'real PC keeps working');
  // …until staff allow re-enrollment (revoke). Then the code issues a new token and the old one is dead.
  assert.equal((await admin('POST', '/api/admin/bulk', { action: 'revoke-token', pcIds: ['PC-005'] })).body.ok, 1);
  const re = await enroll(enrollCode, 5);
  assert.equal(re.status, 200);
  assert.notEqual(re.body.deviceToken, issued.body.deviceToken);
  assert.equal(await srv.library.authenticateDevice(issued.body.deviceToken), null);
  await until(() => again.fatal);
  again.stop(); pcs.splice(pcs.indexOf(again), 1);
  tokens[5] = re.body.deviceToken;
  const fresh = startPc(5);
  await until(() => fresh.connection === 'online');
});

test('enrollment codes: wrong, expired and used-up codes are refused', async () => {
  assert.equal((await enroll('AAAA-BBBB-CCCC', 50)).status, 403);
  const one = (await srv.library.createEnrollmentCode({ hours: 1, maxUses: 1 }, 'test')).code;
  assert.equal((await enroll(one, 50)).status, 200);
  assert.equal((await enroll(one, 51)).status, 403, 'max uses');
  const exp = (await srv.library.createEnrollmentCode({ hours: 1, maxUses: 5 }, 'test')).code;
  clock += 2 * 3600_000;
  assert.equal((await enroll(exp, 52)).status, 403, 'expired');
  clock -= 2 * 3600_000;
  // Only hashes of codes are stored.
  for (const r of await srv.db.all('SELECT code_hash FROM enrollment_codes')) assert.match(r.code_hash, /^[0-9a-f]{64}$/);
  await srv.library.deletePc('PC-050', 'test');
});

test('random assignment only picks PCs that are online, free and not in maintenance', async () => {
  const admin = await login('admin@library.org');
  // Online & free right now: PC-003, PC-004, PC-005. Put PC-004 in maintenance.
  await admin('POST', '/api/admin/pcs/PC-004/maintenance', { minutes: 30 });
  const picked = new Set();
  for (let i = 0; i < 12; i++) {
    const u = await login(`rnd${i}@gmail.com`);
    const r = await u('POST', '/api/reserve');
    picked.add(r.body.reservation.pcId);
    await u('POST', '/api/me/cancel');
  }
  assert.deepEqual([...picked].sort(), ['PC-003', 'PC-005'], 'never disabled PC-001, offline PC-002 or maintenance PC-004');
  await admin('POST', '/api/admin/pcs/PC-004/maintenance/end');
});

test('the database enforces one running session per PC and per patron', async () => {
  const u = await srv.db.one("SELECT id FROM users WHERE email = 'alice@gmail.com'");
  await srv.db.run("INSERT INTO sessions(user_id, pc_id, started_at, ends_at) VALUES (?, 'PC-003', ?, ?)", [u.id, clock, clock + MIN]);
  await assert.rejects(srv.db.run("INSERT INTO sessions(user_id, pc_id, started_at, ends_at) VALUES (NULL, 'PC-003', ?, ?)", [clock, clock + MIN]), /duplicate key|unique/i);
  await assert.rejects(srv.db.run("INSERT INTO sessions(user_id, pc_id, started_at, ends_at) VALUES (?, 'PC-004', ?, ?)", [u.id, clock, clock + MIN]), /duplicate key|unique/i);
  await srv.db.run("DELETE FROM sessions WHERE pc_id = 'PC-003' AND ended_at IS NULL");
});

test('data minimization: users hold only email and name; old history and idle accounts are purged', async () => {
  const cols = (await srv.db.all("SELECT column_name FROM information_schema.columns WHERE table_name = 'users' ORDER BY ordinal_position")).map((c) => c.column_name);
  // Personal data: email and name only; the rest is block status, timestamps and staff-set limits.
  assert.deepEqual(cols, ['id', 'email', 'name', 'banned', 'ban_reason', 'created_at', 'last_login', 'daily_max_sessions', 'daily_limit_minutes']);
  // A login cookie is stored only as a hash.
  for (const r of await srv.db.all('SELECT token_hash FROM web_sessions')) assert.match(r.token_hash, /^[0-9a-f]{64}$/);

  const admin = await login('admin@library.org');
  await admin('PUT', '/api/admin/settings', { historyDays: 30 });
  const old = clock - 40 * 86400_000;
  const ghost = await srv.db.one("INSERT INTO users(email, name, created_at, last_login) VALUES ('ghost@gmail.com', 'Ghost', ?, ?) RETURNING id", [old, old]);
  await srv.db.run("INSERT INTO sessions(user_id, pc_id, started_at, ends_at, ended_at, end_reason) VALUES (?, 'PC-003', ?, ?, ?, 'time_up')", [ghost.id, old, old + 60 * MIN, old + 60 * MIN]);
  await srv.db.run("INSERT INTO push_subscriptions(endpoint, user_id, p256dh, auth, created_at) VALUES ('https://push.example/x', ?, 'k', 'a', ?)", [ghost.id, old]);
  srv.library.lastPurge = 0;
  await srv.library.tick();
  assert.equal(await srv.db.one("SELECT id FROM users WHERE email = 'ghost@gmail.com'"), null, 'idle account deleted');
  assert.equal((await srv.db.one('SELECT COUNT(*) n FROM sessions WHERE started_at < ?', [clock - 30 * 86400_000])).n, 0, 'old history deleted');
  assert.equal((await srv.db.one('SELECT COUNT(*) n FROM push_subscriptions')).n, 0, 'notification endpoints not kept');
  assert.ok((await srv.db.one("SELECT id FROM users WHERE email = 'alice@gmail.com'")), 'recent accounts kept');
  await admin('PUT', '/api/admin/settings', { historyDays: 365 });
});

test('HTTPS/WSS only: plain HTTP requests and WebSocket upgrades are refused when TLS is required', async () => {
  const strict = await createApp({ ...config, requireTls: true, trustProxy: true, publicUrl: 'https://pc.example.org' }, { databaseUrl: 'pglite:memory' });
  await new Promise((r) => strict.server.listen(0, r));
  const url = `http://localhost:${strict.server.address().port}`;
  try {
    const api = await fetch(`${url}/api/public/availability`);
    assert.equal(api.status, 403);
    const page = await fetch(`${url}/kiosk`, { redirect: 'manual' });
    assert.equal(page.status, 301);
    assert.equal(page.headers.get('location'), 'https://pc.example.org/kiosk');
    // Through an HTTPS reverse proxy (X-Forwarded-Proto: https) it works, with HSTS.
    const ok = await fetch(`${url}/api/public/availability`, { headers: { 'X-Forwarded-Proto': 'https' } });
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('strict-transport-security'), /max-age=/);
    // WebSocket over plain HTTP: refused even with a valid token.
    const code = (await strict.library.createEnrollmentCode({}, 'test')).code;
    const tok = (await strict.library.enroll(code, { number: 1 })).deviceToken;
    const ws = new WebSocket(`ws://localhost:${strict.server.address().port}/ws/pc`, { headers: { Authorization: `Bearer ${tok}` } });
    const status = await new Promise((resolve) => { ws.on('unexpected-response', (_q, res) => resolve(res.statusCode)); ws.on('open', () => resolve('open')); ws.on('error', () => {}); });
    assert.equal(status, 403);
  } finally {
    await strict.close();
  }
});

test('production configuration refuses http://, missing PostgreSQL and missing TLS', () => {
  const { buildConfig } = require('../src/config');
  assert.throws(() => buildConfig({ NODE_ENV: 'production', SESSION_SECRET: 'x'.repeat(40), GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b', PUBLIC_URL: 'http://pc.example.org' }),
    /DATABASE_URL.*PUBLIC_URL must start with https.*TLS/s);
  const ok = buildConfig({ NODE_ENV: 'production', SESSION_SECRET: 'x'.repeat(40), GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b', PUBLIC_URL: 'https://pc.example.org', DATABASE_URL: 'postgres://u:p@db/library', TRUST_PROXY: '1' });
  assert.equal(ok.requireTls, true);
});

test('dashboard remote actions: lock, restart, and bulk actions on selected PCs', async () => {
  const admin = await login('admin@library.org');
  const lk = await login('lockme@gmail.com');
  const { pc } = await startSessionFor(lk);
  const id = pc.cfg.pcId;
  assert.equal((await admin('POST', `/api/admin/pcs/${id}/lock`)).body.result, 'session_ended');
  await until(() => !pc.session);
  assert.equal((await admin('POST', `/api/admin/pcs/${id}/lock`)).body.result, 'already_locked');
  // Restart: the PC receives the command.
  const cmds = [];
  pc.on('command', (c) => cmds.push(c));
  assert.equal((await admin('POST', `/api/admin/pcs/${id}/restart`)).body.result, 'restarting');
  await until(() => cmds.some((c) => c.type === 'restart' && c.delaySeconds === 15));
  // Offline PCs can't be restarted.
  assert.equal((await admin('POST', '/api/admin/pcs/PC-002/restart')).status, 409);
  // Bulk: message to selected PCs; offline ones are reported, not fatal.
  const msgs = [];
  for (const p of pcs) p.on('message', (t) => msgs.push([p.cfg.pcId, t]));
  const b = await admin('POST', '/api/admin/bulk', { action: 'message', pcIds: ['PC-003', 'PC-004', 'PC-002'], text: 'Closing in 10 minutes' });
  assert.equal(b.body.ok, 2);
  assert.equal(b.body.failed[0].pcId, 'PC-002');
  await until(() => msgs.filter(([, t]) => t === 'Closing in 10 minutes').length === 2);
  // Bulk maintenance + end.
  assert.equal((await admin('POST', '/api/admin/bulk', { action: 'maintenance', pcIds: ['PC-003', 'PC-004'], minutes: 10 })).body.ok, 2);
  await until(async () => (await srv.library.pcState('PC-004')).state === 'maintenance');
  assert.equal((await admin('POST', '/api/admin/bulk', { action: 'end-maintenance', pcIds: ['PC-003', 'PC-004'] })).body.ok, 2);
  assert.equal((await admin('POST', '/api/admin/bulk', { action: 'nope', pcIds: ['PC-003'] })).status, 400);
});

test('patron management: own daily limits override the library setting; detail shows history', async () => {
  const admin = await login('admin@library.org');
  const vip = await login('vip@gmail.com');
  const { pc } = await startSessionFor(vip);
  pc.requestEnd();
  await until(async () => !(await srv.library.openSessionForPc(pc.cfg.pcId)));
  const uid = (await srv.db.one("SELECT id FROM users WHERE email = 'vip@gmail.com'")).id;
  await admin('PUT', '/api/admin/settings', { dailyMaxSessions: 1 });
  assert.equal((await vip('POST', '/api/reserve')).status, 403);
  const lim = await admin('PUT', `/api/admin/users/${uid}/limits`, { dailyMaxSessions: 3, dailyLimitMinutes: null });
  assert.equal(lim.body.dailyMaxSessions, 3);
  assert.equal(lim.body.custom, true);
  const ok = await vip('POST', '/api/reserve');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.dailyMaxSessions, 3);
  await vip('POST', '/api/me/cancel');
  const d = (await admin('GET', `/api/admin/users/${uid}`)).body;
  assert.equal(d.user.email, 'vip@gmail.com');
  assert.equal(d.totals.sessions, 1);
  assert.equal(d.history.length, 1);
  assert.equal(d.limits.ownDailyMaxSessions, 3);
  await admin('PUT', `/api/admin/users/${uid}/limits`, { dailyMaxSessions: null, dailyLimitMinutes: null });
  assert.equal((await vip('POST', '/api/reserve')).status, 403);
  await admin('PUT', '/api/admin/settings', { dailyMaxSessions: 0 });
});

test('statistics: per day, per hour, busiest times, average length, per PC', async () => {
  const admin = await login('admin@library.org');
  const day = new Date(clock); day.setHours(10, 0, 0, 0);
  const b0 = day.getTime();
  if (b0 + 120 * MIN > clock) return; // too early in the day for this synthetic data
  await srv.db.run("INSERT INTO sessions(pc_id, guest_label, started_at, ends_at, ended_at, end_reason) VALUES ('PC-003', 'stat', ?, ?, ?, 'time_up')", [b0, b0 + 30 * MIN, b0 + 30 * MIN]);
  await srv.db.run("INSERT INTO sessions(pc_id, guest_label, started_at, ends_at, ended_at, end_reason) VALUES ('PC-003', 'stat', ?, ?, ?, 'time_up')", [b0 + 30 * MIN, b0 + 120 * MIN, b0 + 120 * MIN]);
  const today = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  const s = (await admin('GET', `/api/admin/stats?from=${today}&to=${today}`)).body;
  assert.equal(s.days, 1);
  assert.ok(s.daily[0].sessions >= 2);
  assert.ok(s.byHour[10].sessions >= 2);
  const wd = (day.getDay() + 6) % 7;
  assert.ok(s.busiest[wd][10] >= 1, 'PC-003 busy 10:00-11:00');
  assert.ok(s.busiest[wd][11] >= 1, '11:00-12:00 from the 90-min session');
  assert.ok(s.totals.avgMinutes > 0);
  assert.ok(s.perPc.find((p) => p.pcId === 'PC-003').minutes >= 120);
  assert.equal((await admin('GET', '/api/admin/stats?from=2020-01-01&to=2026-12-31')).status, 400, 'max one year');
  await srv.db.run("DELETE FROM sessions WHERE guest_label = 'stat'");
});

test('CSV reports: sessions, daily, busiest times, per PC, patrons, activity', async () => {
  const admin = await login('admin@library.org');
  const res = await fetch(`${base}/auth/dev`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=admin@library.org&name=A&next=/r' });
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const get = (path) => fetch(`${base}${path}`, { headers: { cookie } });
  for (const [report, firstCol] of [['sessions', 'session_id'], ['daily', 'date'], ['hourly', 'weekday'], ['pcs', 'pc'], ['users', 'email'], ['audit', 'time']]) {
    const r = await get(`/api/admin/export/${report}.csv`);
    assert.equal(r.status, 200, report);
    assert.match(r.headers.get('content-type'), /text\/csv/);
    assert.match(r.headers.get('content-disposition'), /attachment; filename=".+\.csv"/);
    // fetch().text() strips a BOM, so check the raw bytes (EF BB BF = UTF-8 BOM, for Excel).
    const bytes = Buffer.from(await r.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM for Excel');
    assert.equal(bytes.subarray(3).toString('utf8').split(',')[0], firstCol, report);
  }
  // Spreadsheet formula injection is neutralized.
  const evil = await login('=HYPERLINK@gmail.com');
  await evil('GET', '/api/me');
  const users = await (await get('/api/admin/export/users.csv')).text();
  assert.match(users, /"'=hyperlink@gmail\.com"/);
  assert.equal((await admin('GET', '/api/admin/export/nope.csv')).status, 404);
});

test('privacy notice page shows the current retention period', async () => {
  const admin = await login('admin@library.org');
  await admin('PUT', '/api/admin/settings', { historyDays: 180 });
  const html = await (await fetch(`${base}/privacy`)).text();
  assert.match(html, /180 days/);
  assert.match(html, /email address and name/);
  assert.doesNotMatch(html, /\{\{/);
  await admin('PUT', '/api/admin/settings', { historyDays: 365 });
});

test('privacy: no self-delete on the phone; a super admin deletes the patron data; history stays anonymous', async () => {
  const admin = await login('admin@library.org');
  const gone = await login('forgetme@gmail.com');
  const { pc } = await startSessionFor(gone);
  pc.requestEnd();
  await until(async () => !(await srv.library.openSessionForPc(pc.cfg.pcId)));
  const uid = (await srv.db.one("SELECT id FROM users WHERE email = 'forgetme@gmail.com'")).id;
  const sessionsBefore = (await srv.db.one('SELECT COUNT(*) n FROM sessions')).n;
  assert.equal((await gone('POST', '/api/me/delete')).status, 404, 'no self-delete');
  assert.equal((await admin('DELETE', `/api/admin/users/${uid}`)).status, 200);
  assert.equal(await srv.db.one("SELECT id FROM users WHERE email = 'forgetme@gmail.com'"), null);
  assert.equal((await srv.db.one('SELECT COUNT(*) n FROM sessions')).n, sessionsBefore, 'sessions kept as anonymous statistics');
  assert.equal((await srv.db.one('SELECT COUNT(*) n FROM sessions WHERE user_id = ?', [uid])).n, 0);
  assert.equal((await srv.db.one("SELECT COUNT(*) n FROM audit WHERE actor LIKE '%forgetme%' OR detail LIKE '%forgetme%'")).n, 0, 'activity log scrubbed');
  assert.equal((await gone('GET', '/api/me')).status, 401, 'signed out');
  // Staff deletion
  const other = await login('askstaff@gmail.com');
  await other('GET', '/api/me');
  const oid = (await srv.db.one("SELECT id FROM users WHERE email = 'askstaff@gmail.com'")).id;
  assert.equal((await admin('DELETE', `/api/admin/users/${oid}`)).status, 200);
  assert.equal(await srv.db.one("SELECT id FROM users WHERE email = 'askstaff@gmail.com'"), null);
});

test('PC count and names: add named PCs in a zone, rename, set the total, names shown to patrons', async () => {
  const admin = await login('admin@library.org');
  const c = await admin('POST', '/api/admin/pcs/create', { count: 3, prefix: 'Kids-', start: 1, pad: 0, zone: 'Kids area' });
  assert.deepEqual(c.body.created.map((p) => p.name), ['Kids-1', 'Kids-2', 'Kids-3']);
  assert.ok(c.body.created.every((p) => p.location === 'Kids area'));
  assert.equal((await admin('POST', '/api/admin/pcs/create', { count: 1, prefix: 'Kids-', start: 2, pad: 0 })).status, 409, 'duplicate name');
  const id = c.body.created[0].id;
  assert.equal((await admin('PATCH', `/api/admin/pcs/${id}`, { name: 'A-12', location: 'Silent room' })).status, 200);
  assert.equal((await admin('PATCH', `/api/admin/pcs/${c.body.created[1].id}`, { name: 'a-12' })).status, 409, 'names are unique (any case)');
  const snap = (await admin('GET', '/api/admin/snapshot')).body;
  assert.equal(snap.pcs.find((p) => p.id === id).name, 'A-12');
  // "The library has N PCs": lower the total -> unenrolled extras are removed, enrolled ones kept.
  const before = snap.pcs.length;
  const r = await admin('POST', '/api/admin/pcs/count', { count: before - 3 });
  assert.equal(r.body.removed, 3);
  assert.equal(r.body.total, before - 3);
  const up = await admin('POST', '/api/admin/pcs/count', { count: before - 1, prefix: 'X-' });
  assert.equal(up.body.added, 2);
  await admin('POST', '/api/admin/pcs/count', { count: before - 3 });
  // Patrons see the PC's name (not "#47").
  await admin('PATCH', '/api/admin/pcs/PC-003', { name: 'B-07', location: 'Ground floor' });
  const pc = pcFor('PC-003');
  await until(() => pc.server && pc.server.pc.name === 'B-07');
  await admin('PATCH', '/api/admin/pcs/PC-003', { name: 'PC 3', location: '' });
});

test('new PC registers itself, staff approve it with a name and zone, it gets its token once', async () => {
  const admin = await login('admin@library.org');
  const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const reg = await post('/api/devices/register', { hostname: 'LIB-PC-077', pcNumber: 77 });
  assert.equal(reg.status, 200);
  assert.match(reg.body.requestToken, /^lpr_/);
  assert.equal((await post('/api/devices/register/status', { requestToken: reg.body.requestToken })).body.status, 'pending');
  const list = (await admin('GET', '/api/admin/devices/requests')).body;
  const req = list.find((x) => x.hostname === 'LIB-PC-077');
  assert.equal(req.suggested_number, 77);
  assert.equal((await admin('GET', '/api/admin/snapshot')).body.pendingDevices >= 1, true);
  const ok = await admin('POST', `/api/admin/devices/requests/${req.id}/approve`, { name: 'C-01', zone: 'Silent room', number: 77 });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.name, 'C-01');
  const got = await post('/api/devices/register/status', { requestToken: reg.body.requestToken });
  assert.equal(got.body.status, 'approved');
  assert.match(got.body.deviceToken, /^lpc_/);
  assert.equal(got.body.name, 'C-01');
  assert.equal((await post('/api/devices/register/status', { requestToken: reg.body.requestToken })).body.status, 'unknown', 'token handed out only once');
  // The approved PC connects with its token.
  const c = startPc(77, got.body.deviceToken);
  await until(() => c.connection === 'online');
  assert.equal(c.server.pc.name, 'C-01');
  // Rejected requests get nothing.
  const reg2 = await post('/api/devices/register', { hostname: 'STRANGER' });
  const r2 = (await admin('GET', '/api/admin/devices/requests')).body.find((x) => x.hostname === 'STRANGER');
  await admin('POST', `/api/admin/devices/requests/${r2.id}/reject`);
  assert.equal((await post('/api/devices/register/status', { requestToken: reg2.body.requestToken })).body.status, 'rejected');
  c.stop(); pcs.splice(pcs.indexOf(c), 1);
  await srv.library.revokeDeviceToken('PC-077', 'test');
  await srv.library.deletePc('PC-077', 'test');
});

test('layouts: create, validate, save, activate; the TV gets the new map instantly', async () => {
  const admin = await login('admin@library.org');
  const tvMsgs = [];
  const tv = new WebSocket(`${base.replace('http', 'ws')}/ws/display`);
  tv.on('message', (m) => tvMsgs.push(JSON.parse(m)));
  await until(() => tvMsgs.length >= 1);
  const created = (await admin('POST', '/api/admin/layouts', { name: 'Normal', data: { width: 20, height: 12, grid: 0.5, items: [] } })).body;
  const layouts = (await admin('GET', '/api/admin/layouts')).body;
  const normal = layouts.find((l) => l.id === created.id);
  if (!layouts.some((l) => l.active && l.id !== created.id)) assert.equal(normal.active, true, 'first layout becomes active');
  await admin('POST', `/api/admin/layouts/${created.id}/activate`);
  // Save a plan: a row of PCs, a room, a wall, objects; junk is dropped.
  const data = {
    width: 20, height: 12, grid: 0.5,
    items: [
      { id: 'r1', type: 'room', x: 1, y: 1, w: 8, h: 5, label: 'Silent room' },
      { id: 'w1', type: 'wall', x1: 0, y1: 0, x2: 20, y2: 0 },
      { id: 'e1', type: 'object', kind: 'entrance', x: 10, y: 11 },
      { id: 'h1', type: 'object', kind: 'here', x: 11, y: 11 },
      { id: 'p1', type: 'pc', pcId: 'PC-003', x: 2, y: 2, rotation: 90, rowId: 'rowB' },
      { id: 'p2', type: 'pc', pcId: 'PC-004', x: 3, y: 2, rotation: 450, rowId: 'rowB' },
      { id: 'p3', type: 'pc', pcId: 'PC-004', x: 4, y: 2 },              // same PC twice -> dropped
      { id: 'x1', type: 'object', kind: 'rocket', x: 1, y: 1 },          // unknown kind -> dropped
      { id: 'x2', type: 'script', x: 1, y: 1 },                          // unknown type -> dropped
      { id: '<b>', type: 'label', x: 5, y: 5, text: 'Exam desks', size: 0.6 },
    ],
  };
  tvMsgs.length = 0;
  const saved = (await admin('PUT', `/api/admin/layouts/${created.id}`, { data })).body;
  assert.equal(saved.data.items.length, 7);
  assert.equal(saved.data.items.find((i) => i.id === 'p2').rotation, 90, 'rotation normalised');
  assert.ok(saved.data.items.every((i) => /^[\w-]+$/.test(i.id)), 'ids sanitised');
  await until(() => tvMsgs.some((m) => m.type === 'display' && m.data.layout && m.data.layout.data.items.length === 7));
  // Second layout, switch in one click.
  const exam = (await admin('POST', `/api/admin/layouts/${created.id}/duplicate`, { name: 'Exam period' })).body;
  assert.equal(exam.active, false);
  tvMsgs.length = 0;
  await admin('POST', `/api/admin/layouts/${exam.id}/activate`);
  await until(() => tvMsgs.some((m) => m.type === 'display' && m.data.layout && m.data.layout.name === 'Exam period'));
  assert.equal((await admin('DELETE', `/api/admin/layouts/${exam.id}`)).status, 409, 'active layout cannot be deleted');
  await admin('POST', `/api/admin/layouts/${created.id}/activate`);
  assert.equal((await admin('DELETE', `/api/admin/layouts/${exam.id}`)).status, 200);
  assert.equal((await admin('PUT', `/api/admin/layouts/${created.id}`, { data: 'nope' })).status, 400);
  tv.close();
});

test('TV feed is public and has no personal data', async () => {
  const pat = await login('tvprivacy@gmail.com');
  const { pc } = await startSessionFor(pat);
  const tv = await (await fetch(`${base}/api/tv`)).json();
  const json = JSON.stringify(tv);
  assert.ok(tv.pcs[pc.cfg.pcId]);
  assert.equal(tv.pcs[pc.cfg.pcId].state, 'in_use');
  assert.ok(tv.pcs[pc.cfg.pcId].minutesLeft > 0);
  assert.doesNotMatch(json, /tvprivacy|@gmail|email/);
  const page = await (await fetch(`${base}/display`)).text();
  assert.match(page, /\/ws\/display/);
  const old = await fetch(`${base}/tv`, { redirect: 'manual' });
  assert.equal(old.status, 301, '/tv redirects to /display');
  const disp = JSON.stringify(await (await fetch(`${base}/api/display`)).json());
  assert.doesNotMatch(disp, /tvprivacy|@gmail|email/);
  pc.requestEnd();
  await until(async () => !(await srv.library.openSessionForPc(pc.cfg.pcId)));
});

test('floor-plan images: only real PNG/JPEG/WebP/GIF, served with a strict content policy', async () => {
  const admin = await login('admin@library.org');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const ok = await admin('POST', '/api/admin/assets', { mime: 'image/png', data: png.toString('base64') });
  assert.equal(ok.status, 200);
  const r = await fetch(`${base}/api/map/asset/${ok.body.id}`);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal((await admin('POST', '/api/admin/assets', { mime: 'image/svg+xml', data: Buffer.from('<svg onload=alert(1)>').toString('base64') })).status, 400);
  assert.equal((await admin('POST', '/api/admin/assets', { mime: 'image/png', data: Buffer.from('<html>').toString('base64') })).status, 400, 'fake PNG');
});

test('TV display: tickets, "name -> PC" announcements, zone screens, settings', async () => {
  const admin = await login('admin@library.org');
  const wsUrl = (q = '') => `${base.replace('http', 'ws')}/ws/display${q}`;
  const listen = (url) => { const ws = new WebSocket(url); ws.msgs = []; ws.closeCode = null; ws.on('message', (m) => ws.msgs.push(JSON.parse(m))); ws.on('close', (c) => { ws.closeCode = c; }); return ws; };

  // Settings are validated.
  assert.equal((await admin('PUT', '/api/admin/display-settings', { accent: 'red' })).status, 400);
  assert.equal((await admin('PUT', '/api/admin/display-settings', { languages: [] })).status, 400);
  assert.equal((await admin('PUT', '/api/admin/display-settings', { announce: 'email' })).status, 400);
  const ds = (await admin('PUT', '/api/admin/display-settings', { title: 'Computers', languages: ['ar', 'fr', 'xx'], announce: 'name', messages: 'Welcome\n\nPrinting at the desk', rotateSeconds: 1 })).body;
  assert.deepEqual(ds.languages, ['ar', 'fr']);
  assert.deepEqual(ds.messages, ['Welcome', 'Printing at the desk']);
  assert.equal(ds.rotateSeconds, 5, 'clamped');

  // By default every screen shows only the map; the QR code and the waiting list are the admin's choice.
  let main = await (await fetch(`${base}/api/display`)).json();
  assert.deepEqual([main.screen.showQr, main.screen.showQueue], [false, false], 'main screen: map only by default');
  const plain = (await admin('POST', '/api/admin/screens', { name: 'Plain' })).body;
  assert.deepEqual([plain.showQr, plain.showQueue], [false, false], 'new screens: map only by default');
  await admin('DELETE', `/api/admin/screens/${plain.id}`);
  await admin('PUT', '/api/admin/display-settings', { showQr: true, showQueue: true });
  main = await (await fetch(`${base}/api/display`)).json();
  assert.deepEqual([main.screen.showQr, main.screen.showQueue], [true, true]);
  await admin('PUT', '/api/admin/display-settings', { showQr: false, showQueue: false });

  // A screen for one zone.
  await admin('PATCH', '/api/admin/pcs/PC-005', { location: 'Kids' });
  const scr = await admin('POST', '/api/admin/screens', { name: 'Kids corner', zones: ['Kids'], showQueue: false });
  assert.equal(scr.status, 200, JSON.stringify(scr.body));
  assert.equal(scr.body.slug, 'kids-corner');
  assert.equal((await admin('POST', '/api/admin/screens', { name: 'Other', slug: 'kids-corner' })).status, 409);
  const kidsFeed = await (await fetch(`${base}/api/display?screen=kids-corner`)).json();
  assert.equal(kidsFeed.counts.total, 1);
  assert.equal(kidsFeed.screen.showQueue, false);
  assert.deepEqual(kidsFeed.settings.languages, ['ar', 'fr']);
  assert.equal((await fetch(`${base}/display/kids-corner`)).status, 200);
  assert.equal((await fetch(`${base}/display/nope`)).status, 404);
  assert.equal((await fetch(`${base}/api/display?screen=nope`)).status, 404);
  const bad = listen(wsUrl('?screen=nope'));
  await until(() => bad.closeCode !== null);
  assert.equal(bad.closeCode, 4004);

  const all = listen(wsUrl());
  const kids = listen(wsUrl('?screen=kids-corner'));
  await until(() => all.msgs.length && kids.msgs.length);

  // Reserving: ticket number + announcement with the FIRST name only.
  const p1 = await login('ticket1@gmail.com');
  const r1 = (await p1('POST', '/api/reserve')).body.reservation;
  assert.ok(Number.isInteger(r1.ticket) && r1.ticket > 0);
  await until(() => all.msgs.some((m) => m.type === 'announce' && m.data.pcId === r1.pcId));
  const ann = all.msgs.find((m) => m.type === 'announce').data;
  assert.equal(ann.firstName, 'Test');
  assert.equal(ann.ticket, r1.ticket);
  assert.equal(ann.pcName, (await srv.library.getPc(r1.pcId)).name);
  assert.doesNotMatch(JSON.stringify(all.msgs), /ticket1|@gmail|email/);
  await wait(100);
  assert.equal(kids.msgs.some((m) => m.type === 'announce'), r1.pcId === 'PC-005', 'zone screens only announce their own PCs');
  const feed = await (await fetch(`${base}/api/display`)).json();
  assert.ok(feed.nowServing.some((n) => n.ticket === r1.ticket && n.firstName === 'Test'));
  assert.doesNotMatch(JSON.stringify(feed), /ticket1|@gmail|email/);

  // The phone map points at the assigned PC.
  const map = (await p1('GET', '/api/me/map')).body;
  assert.equal(map.target, r1.pcId);
  assert.doesNotMatch(JSON.stringify(map), /@gmail|email/);

  // Ticket mode: numbers only. Tickets count up.
  await admin('PUT', '/api/admin/display-settings', { announce: 'ticket' });
  all.msgs.length = 0;
  const p2 = await login('ticket2@gmail.com');
  const r2 = (await p2('POST', '/api/reserve')).body.reservation;
  assert.equal(r2.ticket, r1.ticket + 1);
  await until(() => all.msgs.some((m) => m.type === 'announce'));
  assert.equal(all.msgs.find((m) => m.type === 'announce').data.firstName, null);
  assert.ok((await (await fetch(`${base}/api/display`)).json()).nowServing.every((n) => n.firstName === null));

  // Off: no announcements at all.
  await admin('PUT', '/api/admin/display-settings', { announce: 'off' });
  all.msgs.length = 0;
  const p3 = await login('ticket3@gmail.com');
  const r3 = (await p3('POST', '/api/reserve')).body.reservation;
  await wait(150);
  assert.equal(all.msgs.some((m) => m.type === 'announce'), false);

  for (const p of [p1, p2, p3]) await p('POST', '/api/me/cancel');
  assert.ok(r3);
  await admin('PUT', '/api/admin/display-settings', { announce: 'name', languages: ['en'] });
  await admin('DELETE', `/api/admin/screens/${scr.body.id}`);
  await admin('PATCH', '/api/admin/pcs/PC-005', { location: '' });
  all.close(); kids.close();
});

test('phone map: walking path from the entrance avoids walls and reaches the PC', () => {
  const FM = require('../public/assets/floormap.js');
  const layout = { width: 12, height: 8, grid: 0.5, items: [
    { id: 'e', type: 'object', kind: 'entrance', x: 1, y: 7 },
    { id: 'w', type: 'wall', x1: 0, y1: 4, x2: 9, y2: 4 },
    { id: 'p', type: 'pc', pcId: 'PC-1', x: 2, y: 1.5, rotation: 0 },
  ] };
  const path = FM.findPath(layout, 'PC-1');
  assert.ok(path && path.length >= 3, 'path found');
  const [sx, sy] = [path[0].x ?? path[0][0], path[0].y ?? path[0][1]];
  assert.ok(Math.hypot(sx - 1, sy - 7) < 1, 'starts at the entrance');
  // It must go around the end of the wall (x > 9) to get to the other side.
  assert.ok(path.some((pt) => (pt.x ?? pt[0]) > 9));
  assert.match(FM.pathSvg(path, layout.items[2]), /<(polyline|path)/);
  assert.match(FM.zoneViewBox(layout, { 'PC-1': { zone: 'A' } }, ['A']) || '', /^[\d. -]+$/);
});

test('live screen view: consent during a session, frames and input relayed, one viewer, audited, can be turned off', async () => {
  const admin = await login('admin@library.org');
  const res = await fetch(`${base}/auth/dev`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=admin%40library.org&name=Ada+Admin&next=/admin/' });
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const adminSocket = async () => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/admin`, { headers: { cookie } });
    ws.msgs = [];
    ws.on('message', (m) => { const x = JSON.parse(m); if (x.type !== 'snapshot') ws.msgs.push(x); });
    await new Promise((r) => ws.once('open', r));
    ws.cmd = (msg) => ws.send(JSON.stringify(msg));
    return ws;
  };
  const last = (ws, pcId) => [...ws.msgs].reverse().find((m) => m.type === 'remote' && m.pcId === pcId);
  for (const c of pcs) { c.remote = []; c.removeAllListeners('remote'); c.on('remote', (m) => c.remote.push(m)); }

  assert.equal(srv.library.settings().remoteView, 'ask', 'default: ask the patron');
  assert.equal((await admin('PUT', '/api/admin/settings', { remoteView: 'spy' })).status, 400);

  // A free PC: no question, straight to the picture.
  const snap = await srv.library.snapshot();
  const freePc = snap.pcs.find((p) => p.online && p.state === 'free');
  const pc = pcFor(freePc.id);
  const a = await adminSocket();
  a.cmd({ type: 'remote_start', pcId: pc.cfg.pcId });
  await until(() => pc.remote.some((m) => m.type === 'remote_start'));
  const start = pc.remote.find((m) => m.type === 'remote_start');
  assert.equal(start.ask, false);
  assert.equal(start.by, 'Ada Admin');
  await until(() => last(a, pc.cfg.pcId)?.status === 'connecting');
  pc.send({ type: 'remote_status', id: start.id, status: 'live', control: false });
  await until(() => last(a, pc.cfg.pcId)?.status === 'live');
  pc.send({ type: 'remote_frame', id: start.id, w: 2, h: 1, data: 'AAAA' });
  pc.send({ type: 'remote_frame', id: 'someone-else', w: 2, h: 1, data: 'BBBB' }); // wrong id: dropped
  await until(() => a.msgs.some((m) => m.type === 'remote_frame' && m.data === 'AAAA'));

  // Input only while in control; values are checked.
  a.cmd({ type: 'remote_input', pcId: pc.cfg.pcId, ev: { t: 'move', x: 0.5, y: 0.5 } });
  await wait(100);
  assert.equal(pc.remote.some((m) => m.type === 'remote_input'), false, 'no input before control');
  a.cmd({ type: 'remote_control', pcId: pc.cfg.pcId, on: true });
  await until(() => pc.remote.some((m) => m.type === 'remote_control'));
  assert.equal(pc.remote.find((m) => m.type === 'remote_control').ask, false);
  pc.send({ type: 'remote_status', id: start.id, status: 'live', control: true });
  await until(() => last(a, pc.cfg.pcId)?.control === true);
  a.cmd({ type: 'remote_input', pcId: pc.cfg.pcId, ev: { t: 'move', x: 7, y: -1 } });
  a.cmd({ type: 'remote_input', pcId: pc.cfg.pcId, ev: { t: 'exec', cmd: 'format c:' } });
  a.cmd({ type: 'remote_input', pcId: pc.cfg.pcId, ev: { t: 'text', s: 'hé' } });
  await until(() => pc.remote.filter((m) => m.type === 'remote_input').length >= 2);
  const inputs = pc.remote.filter((m) => m.type === 'remote_input').map((m) => m.ev);
  assert.deepEqual(inputs[0], { t: 'move', x: 1, y: 0 }, 'clamped to the screen');
  assert.deepEqual(inputs[1], { t: 'text', s: 'hé' });
  assert.equal(inputs.length, 2, 'unknown input dropped');

  // Only one viewer per PC.
  const b = await adminSocket();
  b.cmd({ type: 'remote_start', pcId: pc.cfg.pcId });
  await until(() => last(b, pc.cfg.pcId)?.status === 'refused');
  assert.match(last(b, pc.cfg.pcId).reason, /already viewing/);

  // Closing the dashboard stops the view on the PC.
  a.close();
  await until(() => pc.remote.some((m) => m.type === 'remote_stop' && m.id === start.id));

  // During a patron's session the patron is asked; "no" is final.
  const pat = await login('screenpatron@gmail.com');
  const { pc: busy } = await startSessionFor(pat);
  busy.remote = [];
  b.cmd({ type: 'remote_start', pcId: busy.cfg.pcId });
  await until(() => busy.remote.some((m) => m.type === 'remote_start'));
  const ask = busy.remote.find((m) => m.type === 'remote_start');
  assert.equal(ask.ask, true);
  await until(() => last(b, busy.cfg.pcId)?.status === 'asking');
  busy.send({ type: 'remote_status', id: ask.id, status: 'denied', reason: 'The person at the PC did not allow it.' });
  await until(() => last(b, busy.cfg.pcId)?.status === 'denied');
  pc.send({ type: 'remote_frame', id: ask.id, data: 'CCCC' });
  await wait(80);
  assert.equal(b.msgs.some((m) => m.type === 'remote_frame' && m.data === 'CCCC'), false);

  // notify: no question, still shown on the PC (red bar). off: refused.
  await admin('PUT', '/api/admin/settings', { remoteView: 'notify' });
  busy.remote = [];
  b.cmd({ type: 'remote_start', pcId: busy.cfg.pcId });
  await until(() => busy.remote.some((m) => m.type === 'remote_start'));
  assert.equal(busy.remote.find((m) => m.type === 'remote_start').ask, false);
  b.cmd({ type: 'remote_stop', pcId: busy.cfg.pcId });
  await until(() => busy.remote.some((m) => m.type === 'remote_stop'));

  // silent: no question and the PC is told to show no red bar; the dashboard is told it is silent.
  await admin('PUT', '/api/admin/settings', { remoteView: 'silent' });
  busy.remote = [];
  b.cmd({ type: 'remote_start', pcId: busy.cfg.pcId });
  await until(() => busy.remote.some((m) => m.type === 'remote_start'));
  const sstart = busy.remote.find((m) => m.type === 'remote_start');
  assert.equal(sstart.ask, false);
  assert.equal(sstart.silent, true);
  await until(() => last(b, busy.cfg.pcId)?.silent === true);
  assert.ok((await srv.db.one("SELECT detail FROM audit WHERE action = 'remote.request' ORDER BY id DESC LIMIT 1")).detail.includes('silent'));
  b.cmd({ type: 'remote_stop', pcId: busy.cfg.pcId });
  await until(() => busy.remote.some((m) => m.type === 'remote_stop'));
  await admin('PUT', '/api/admin/settings', { remoteView: 'off' });
  b.cmd({ type: 'remote_start', pcId: busy.cfg.pcId });
  await until(() => last(b, busy.cfg.pcId)?.status === 'refused');
  assert.match(last(b, busy.cfg.pcId).reason, /turned off/);
  await admin('PUT', '/api/admin/settings', { remoteView: 'ask' });

  // Everything is in the activity log.
  const log = (await srv.db.all("SELECT action, detail FROM audit WHERE action LIKE 'remote.%' ORDER BY id")).map((r) => r.action);
  for (const x of ['remote.request', 'remote.start', 'remote.control', 'remote.stop', 'remote.denied']) assert.ok(log.includes(x), `audit has ${x}`);

  b.close();
  busy.requestEnd();
  await until(async () => !(await srv.library.openSessionForPc(busy.cfg.pcId)));
});

test('power and peripherals: turn on via a nearby PC, shut down, unlock/lock, library devices watched, patron devices ignored', async () => {
  const admin = await login('admin@library.org');
  srv.library.wolDirect = false; // no real UDP broadcast from the test machine
  for (const c of pcs) { c.cmds = []; c.removeAllListeners('command'); c.on('command', (m) => c.cmds.push(m)); }
  // Every PC told the server which network card it uses (for Wake-on-LAN).
  const row = await srv.db.one("SELECT mac, ip, netmask FROM pcs WHERE id = 'PC-002'");
  assert.match(row.mac || '', /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/);

  // Turn on: PC-004 is off; PCs that are on in the same network broadcast the magic packet.
  const off = pcFor('PC-004'); off.stop(); pcs.splice(pcs.indexOf(off), 1);
  await until(() => !srv.library.online.has('PC-004'));
  const w = await admin('POST', '/api/admin/pcs/PC-004/wake');
  assert.equal(w.status, 200, JSON.stringify(w.body));
  assert.equal(w.body.result, 'waking');
  assert.ok(w.body.relays >= 1 && w.body.relays <= 3);
  await until(() => pcs.some((c) => c.cmds.some((m) => m.type === 'wake' && m.mac === row.mac || (m.type === 'wake' && /^([0-9a-f]{2}:){5}/.test(m.mac)))));
  assert.equal((await srv.library.snapshot()).pcs.find((p) => p.id === 'PC-004').power.waking, true);
  const back = startPc(4); back.cmds = []; back.on('command', (m) => back.cmds.push(m));
  await until(() => back.connection === 'online');
  assert.equal((await admin('POST', '/api/admin/pcs/PC-004/wake')).body.result, 'already_on');

  // Unlock for a guest / for staff, lock again; shut down ends the session first.
  const target = pcFor('PC-003');
  assert.equal((await admin('POST', '/api/admin/pcs/PC-003/unlock', { mode: 'guest', minutes: 20, label: 'Card 1234' })).status, 200);
  await until(() => target.session);
  const sd = await admin('POST', '/api/admin/pcs/PC-003/shutdown');
  assert.equal(sd.body.result, 'shutting_down');
  await until(() => target.cmds.some((m) => m.type === 'shutdown') && !target.session);
  assert.equal((await admin('POST', '/api/admin/pcs/PC-003/unlock', { mode: 'staff', minutes: 15 })).status, 200);
  await until(() => target.events.some((e) => e[0] === 'maintenance'));
  assert.equal((await admin('POST', '/api/admin/pcs/PC-003/lock')).body.result, 'maintenance_ended');
  const bulk = await admin('POST', '/api/admin/bulk', { action: 'shutdown', pcIds: ['PC-002'] });
  assert.equal(bulk.body.ok, 1);

  // Peripherals: register what is plugged in while the PC is free.
  const a = await (async () => {
    const res = await fetch(`${base}/auth/dev`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=admin%40library.org&name=Ada&next=/admin/' });
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/admin`, { headers: { cookie: res.headers.get('set-cookie').split(';')[0] } });
    ws.alerts = []; ws.on('message', (m) => { const x = JSON.parse(m); if (x.type === 'alert') ws.alerts.push(x.data); });
    await new Promise((r) => ws.once('open', r)); return ws;
  })();
  const pc = pcFor('PC-005');
  pc.cmds = [];
  assert.equal((await admin('POST', '/api/admin/pcs/PC-005/devices/scan')).body.result, 'scanning');
  await until(() => pc.cmds.some((m) => m.type === 'devices_scan'));
  pc.send({ type: 'devices_list', devices: [
    { key: 'Keyboard|HID\\VID_046D&PID_C31C', cls: 'Keyboard', name: 'Logitech K120' },
    { key: 'Mouse|HID\\VID_046D&PID_C077', cls: 'Mouse', name: 'Logitech M100' },
    { key: 'Monitor|DISPLAY\\DELA0F4', cls: 'Monitor', name: 'Dell P2419H' },
    { key: 'Monitor|DISPLAY\\DELA0F4', cls: 'Monitor', name: 'Dell P2419H' },
    { key: 'DiskDrive|USBSTOR\\SANDISK', cls: 'DiskDrive', name: 'Somebody\'s USB stick' }, // not a watched kind: dropped
  ] });
  await until(async () => (await srv.library.snapshot()).pcs.find((p) => p.id === 'PC-005').devices.registered === 4);
  await until(() => Array.isArray(pc.server.devices) && pc.server.devices.length === 4); // the PC now watches these keys
  assert.doesNotMatch(JSON.stringify(pc.server.devices), /USBSTOR|stick/);

  // A keyboard and one of the two monitors are unplugged -> alerts on every dashboard.
  pc.send({ type: 'devices_status', missing: ['Keyboard|HID\\VID_046D&PID_C31C', 'Monitor|DISPLAY\\DELA0F4', 'Unknown|X'] });
  await until(() => a.alerts.length >= 2);
  assert.deepEqual(a.alerts.map((x) => `${x.status} ${x.kind}`).sort(), ['missing Keyboard', 'missing Monitor']);
  const dv = (await srv.library.snapshot()).pcs.find((p) => p.id === 'PC-005').devices;
  assert.equal(dv.missing.length, 2);
  // Same report again: no new alerts. Plugged back in: "returned".
  pc.send({ type: 'devices_status', missing: ['Monitor|DISPLAY\\DELA0F4', 'Keyboard|HID\\VID_046D&PID_C31C'] });
  await wait(100);
  assert.equal(a.alerts.length, 2);
  pc.send({ type: 'devices_status', missing: [] });
  await until(() => a.alerts.filter((x) => x.status === 'returned').length === 2);
  const log = (await srv.db.all("SELECT action FROM audit WHERE action LIKE 'device%' OR action IN ('pc.wake','pc.shutdown')")).map((r) => r.action);
  for (const x of ['devices.register', 'device.removed', 'device.returned', 'pc.wake', 'pc.shutdown']) assert.ok(log.includes(x), x);

  // A PC can't push a new list by itself, and registering while someone uses the PC is refused.
  pc.send({ type: 'devices_list', devices: [{ key: 'Keyboard|HID\\EVIL', cls: 'Keyboard', name: 'x' }] });
  await wait(100);
  assert.equal((await srv.library.snapshot()).pcs.find((p) => p.id === 'PC-005').devices.registered, 4);
  await admin('POST', '/api/admin/pcs/PC-005/unlock', { mode: 'guest', minutes: 10 });
  await until(() => pc.session);
  const busy = await admin('POST', '/api/admin/pcs/PC-005/devices/scan');
  assert.notEqual(busy.status, 200);
  assert.match(busy.body.message, /using/);
  await admin('POST', '/api/admin/pcs/PC-005/lock');
  await until(() => !pc.session);
  assert.equal((await admin('DELETE', '/api/admin/pcs/PC-005/devices')).status, 200);
  a.close();
});

test('public install page: newest installer offered with checksum, safe downloads, can be turned off', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-dl-'));
  fs.writeFileSync(path.join(dir, 'LibraryPC-1.9.0.msi'), 'old');
  fs.writeFileSync(path.join(dir, 'LibraryPC-1.10.2.msi'), 'new installer bytes');
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'nope');
  srv.library.downloadsDir = dir;
  const admin = await login('admin@library.org');

  const page = await fetch(`${base}/install`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Install code212 Computers/);
  const info = await (await fetch(`${base}/api/public/installer`)).json();
  assert.equal(info.available, true);
  assert.equal(info.version, '1.10.2', '1.10 is newer than 1.9');
  assert.equal(info.sha256, crypto.createHash('sha256').update('new installer bytes').digest('hex'));
  const dl = await fetch(`${base}${info.url}`);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'application/x-msi');
  assert.match(dl.headers.get('content-disposition'), /attachment; filename="LibraryPC-1.10.2.msi"/);
  assert.equal(await dl.text(), 'new installer bytes');
  for (const bad of ['secret.txt', '..%2Fsecret.txt', 'LibraryPC-1.0.0.msi', '..%5C..%5Cpackage.json']) {
    assert.equal((await fetch(`${base}/downloads/${bad}`)).status, 404, bad);
  }

  // Turned off in Settings: the page and info are gone. Downloads still work for automatic updates…
  await admin('PUT', '/api/admin/settings', { installPage: false });
  assert.equal((await fetch(`${base}/install`)).status, 404);
  assert.equal((await fetch(`${base}/api/public/installer`)).status, 404);
  assert.equal((await fetch(`${base}${info.url}`)).status, 200, 'downloads stay available for auto-update');
  // …unless automatic updates are also off: then the installer is not downloadable at all.
  await admin('PUT', '/api/admin/settings', { autoUpdate: false });
  assert.equal((await fetch(`${base}${info.url}`)).status, 404);
  await admin('PUT', '/api/admin/settings', { installPage: true, autoUpdate: true });
  // No installer copied yet: the page says so instead of failing.
  srv.library.downloadsDir = path.join(dir, 'empty');
  assert.equal((await (await fetch(`${base}/api/public/installer`)).json()).available, false);
  srv.library.downloadsDir = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('desks with a left and a right PC: names B-01-L, B-01-R … in order, numbers consecutive', async () => {
  const admin = await login('admin@library.org');
  const r = await admin('POST', '/api/admin/pcs/create', { count: 3, prefix: 'Z-', start: 1, pad: 2, zone: 'Desks', pairs: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.created.map((p) => p.name), ['Z-01-L', 'Z-01-R', 'Z-02-L', 'Z-02-R', 'Z-03-L', 'Z-03-R']);
  const nums = r.body.created.map((p) => p.number);
  assert.deepEqual(nums, nums.map((_, i) => nums[0] + i));
  assert.equal((await admin('POST', '/api/admin/pcs/create', { count: 1, prefix: 'Z-', start: 2, pairs: true })).status, 409, 'Z-02-L exists');
  assert.equal((await admin('POST', '/api/admin/pcs/create', { count: 1, prefix: 'Y-', start: 1, pairs: 'yes' })).body.created.length, 1, 'only a real true makes pairs');
  for (const p of [...r.body.created, ...(await srv.library.listPcs()).filter((x) => x.name === 'Y-01')]) await srv.library.deletePc(p.id, 'test');
});

test('first start: setup QR code, staff pick the place on the map, the PC becomes that place; replacing needs confirmation', async () => {
  const admin = await login('admin@library.org');
  const post = async (p, b) => { const r = await fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); return { status: r.status, body: await r.json() }; };
  // A place drawn on the map beforehand (no computer yet).
  const place = (await admin('POST', '/api/admin/pcs/create', { count: 1, prefix: 'S-', start: 1, zone: 'Silent room', pairs: true })).body.created[0];
  const reg = await post('/api/devices/register', { hostname: 'NEW-PC-A' });
  assert.equal(reg.status, 200);
  assert.match(reg.body.setupCode, /^[A-HJ-NP-Z2-9]{3}-[A-HJ-NP-Z2-9]{3}$/, 'easy to read: no 0/O, 1/I/L');
  assert.equal(reg.body.setupUrl, `${base}/setup/${reg.body.setupCode}`);
  assert.match(reg.body.qrSvg, /<svg/);
  const st = await post('/api/devices/register/status', { requestToken: reg.body.requestToken });
  assert.equal(st.body.status, 'pending');
  assert.equal(st.body.setupCode, reg.body.setupCode);

  // The phone page: admins only; the code works typed in lower case and without the dash.
  const patron = await login('setuppatron@gmail.com');
  assert.equal((await patron('GET', `/api/admin/setup/${reg.body.setupCode}`)).status, 403);
  assert.equal((await fetch(`${base}/setup/${reg.body.setupCode}`, { redirect: 'manual' })).status, 302, 'not signed in: Google sign-in first');
  const info = await admin('GET', `/api/admin/setup/${reg.body.setupCode.replace('-', '').toLowerCase()}`);
  assert.equal(info.status, 200, JSON.stringify(info.body));
  assert.equal(info.body.request.hostname, 'NEW-PC-A');
  assert.ok(info.body.pcs.find((p) => p.id === place.id && !p.hasComputer));
  assert.equal((await admin('GET', '/api/admin/setup/ZZZ-ZZZ')).status, 404);

  // A place that already has a computer needs "replace".
  const taken = await admin('POST', `/api/admin/setup/${reg.body.setupCode}/assign`, { pcId: 'PC-005' });
  assert.equal(taken.status, 409);
  assert.match(taken.body.message, /already has a computer/);
  // Tap the free place: the PC receives its token and that place's name.
  const ok = await admin('POST', `/api/admin/setup/${reg.body.setupCode}/assign`, { pcId: place.id });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual([ok.body.name, ok.body.zone], ['S-01-L', 'Silent room']);
  const got = await post('/api/devices/register/status', { requestToken: reg.body.requestToken });
  assert.equal(got.body.status, 'approved');
  assert.equal(got.body.pcId, place.id);
  assert.equal(got.body.name, 'S-01-L');
  assert.match(got.body.deviceToken, /^lpc_/);
  assert.equal((await admin('GET', `/api/admin/setup/${reg.body.setupCode}`)).body.request.status, 'collected');

  // Replacing a broken computer: the old one is disconnected and can't come back with its old token.
  const reg2 = await post('/api/devices/register', { hostname: 'NEW-PC-B' });
  const old = pcFor('PC-005');
  const rep = await admin('POST', `/api/admin/setup/${reg2.body.setupCode}/assign`, { pcId: 'PC-005', replace: true });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  await until(() => old.fatal || old.connection !== 'online');
  const fresh = (await post('/api/devices/register/status', { requestToken: reg2.body.requestToken })).body;
  assert.equal(fresh.pcId, 'PC-005');
  old.stop(); pcs.splice(pcs.indexOf(old), 1);
  const back = startPc(5, fresh.deviceToken);
  await until(() => back.connection === 'online');
  const log = (await srv.db.all("SELECT detail FROM audit WHERE action = 'device.approve' ORDER BY id DESC LIMIT 2")).map((r) => r.detail);
  assert.ok(log.some((d) => /replacing the previous computer/.test(d)));
});

test('PC history: who used a PC (newest first, admins only); patron history names the PCs', async () => {
  const admin = await login('admin@library.org');
  const p = await login('histpatron@gmail.com');
  const { pc } = await startSessionFor(p);
  const h = await admin('GET', `/api/admin/pcs/${pc.cfg.pcId}/history`);
  assert.equal(h.status, 200);
  assert.ok(h.body.total >= 1);
  const starts = h.body.sessions.map((s) => Number(s.startedAt));
  assert.deepEqual(starts, [...starts].sort((a, b) => b - a), 'newest first');
  const mine = h.body.sessions.find((s) => s.user && s.user.email === 'histpatron@gmail.com');
  assert.ok(mine, 'the patron is listed');
  assert.equal(mine.endedAt, null, 'running session');
  assert.equal((await p('GET', `/api/admin/pcs/${pc.cfg.pcId}/history`)).status, 403);
  assert.equal((await admin('GET', '/api/admin/pcs/NOPE/history')).status, 404);
  const u = (await admin('GET', `/api/admin/users/${mine.user.id}`)).body;
  assert.equal(u.history[0].pc_name, (await srv.library.getPc(pc.cfg.pcId)).name);
  pc.requestEnd();
  await until(async () => !(await srv.library.openSessionForPc(pc.cfg.pcId)));
});

test('apps & website names: only when turned on, names only, merged per session, logged when viewed, deleted after N days', async () => {
  const admin = await login('admin@library.org');
  const p = await login('trackpatron@gmail.com');
  const { pc, r } = await startSessionFor(p);
  const sid = (await srv.library.openSessionForPc(pc.cfg.pcId)).id;
  // Off (default): nothing is stored, the PC is not asked to record, the notice says so.
  assert.equal(srv.library.settings().activityTracking, false);
  pc.send({ type: 'activity', sessionId: sid, apps: [{ name: 'Microsoft Word', seconds: 60 }] });
  await wait(100);
  assert.equal((await srv.db.one('SELECT COUNT(*) n FROM activity')).n, 0);
  assert.match(await (await fetch(`${base}/privacy`)).text(), /We do <strong>not<\/strong> see or keep what you do/);

  await admin('PUT', '/api/admin/settings', { activityTracking: true, activityDays: 30 });
  await until(() => pc.server && pc.server.tracking === true);
  assert.match(await (await fetch(`${base}/privacy`)).text(), /names of the websites<\/strong> you visit/);
  pc.send({ type: 'activity', sessionId: sid, apps: [{ name: 'Microsoft Word', seconds: 60 }, { name: 'Google Chrome', seconds: 15 }] });
  pc.send({ type: 'activity', sessionId: sid, apps: [{ name: 'Microsoft Word', seconds: 45 }] });
  pc.send({ type: 'activity', sessionId: sid, sites: [{ domain: 'wikipedia.org', visits: 3 }, { domain: 'https://evil.example/path?q=secret', visits: 1 }, { domain: 'not a domain', visits: 1 }] });
  // Another PC can't add to this session.
  const other = onlinePcs().find((c) => c !== pc && c.connection === 'online');
  other.send({ type: 'activity', sessionId: sid, apps: [{ name: 'Fake', seconds: 99 }] });
  await until(async () => (await srv.db.one('SELECT COUNT(*) n FROM activity WHERE session_id = ?', [sid])).n >= 3);
  await wait(100);
  const v = await admin('GET', `/api/admin/sessions/${sid}/activity`);
  assert.equal(v.status, 200);
  assert.deepEqual(v.body.apps.map((a) => [a.name, a.seconds]), [['Microsoft Word', 105], ['Google Chrome', 15]]);
  assert.deepEqual(v.body.sites.map((s) => [s.domain, s.visits]), [['wikipedia.org', 3]], 'full addresses and junk are dropped');
  assert.equal(v.body.session.user.email, 'trackpatron@gmail.com');
  assert.equal((await p('GET', `/api/admin/sessions/${sid}/activity`)).status, 403, 'admins only');
  assert.ok((await srv.db.one("SELECT COUNT(*) n FROM audit WHERE action = 'activity.view'")).n >= 1, 'every look is logged');

  // Kept only activityDays.
  await admin('PUT', '/api/admin/settings', { activityDays: 1 });
  srv.library.lastPurge = 0;
  await srv.library.housekeeping(clock + 2 * 24 * 3600_000);
  assert.equal((await srv.db.one('SELECT COUNT(*) n FROM activity WHERE session_id = ?', [sid])).n, 0, 'deleted after 1 day');

  // Deleting the patron's data deletes their app/site names too.
  pc.send({ type: 'activity', sessionId: sid, apps: [{ name: 'Notepad', seconds: 30 }] });
  await until(async () => (await srv.db.one('SELECT COUNT(*) n FROM activity WHERE session_id = ?', [sid])).n === 1);
  pc.requestEnd();
  await until(async () => !(await srv.library.openSessionForPc(pc.cfg.pcId)));
  const uid = (await srv.db.one("SELECT id FROM users WHERE email = 'trackpatron@gmail.com'")).id;
  await srv.library.deleteUser(uid, 'test');
  assert.equal((await srv.db.one('SELECT COUNT(*) n FROM activity WHERE session_id = ?', [sid])).n, 0);
  await admin('PUT', '/api/admin/settings', { activityTracking: false, activityDays: 30 });
  void r;
});

test('accounts: changes reported with who did it, extra accounts flagged, managed admin password stored encrypted and revealed only to admins (logged)', async () => {
  const admin = await login('admin@library.org');
  const patron = await login('accpatron@gmail.com');
  const pc = pcs.find((c) => c.connection === 'online');
  pc.cmds = []; pc.removeAllListeners('command'); pc.on('command', (m) => pc.cmds.push(m));
  const res = await fetch(`${base}/auth/dev`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=admin%40library.org&name=Ada&next=/admin/' });
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/admin`, { headers: { cookie: res.headers.get('set-cookie').split(';')[0] } });
  ws.alerts = []; ws.on('message', (m) => { const x = JSON.parse(m); if (x.type === 'alert' && x.data.category === 'account') ws.alerts.push(x.data); });
  await new Promise((r) => ws.once('open', r));

  // Task Manager for patrons: on by default, the admin can turn it off, and the PC learns it.
  await until(() => pc.server && pc.server.taskManager === true);
  await admin('PUT', '/api/admin/settings', { taskManager: false });
  await until(() => pc.server.taskManager === false);
  await admin('PUT', '/api/admin/settings', { taskManager: true });

  // The PC learns the policy.
  await admin('PUT', '/api/admin/settings', { manageAdminPassword: true, adminAccount: '' });
  await until(() => pc.server.accounts && pc.server.accounts.manageAdmin === true);

  // Accounts + changes, with who did them.
  pc.send({ type: 'accounts', accounts: [
    { name: 'Patron', enabled: true, admin: false, role: 'guest' }, { name: 'LibAdmin', enabled: true, admin: true, role: 'admin' },
    { name: 'bob', enabled: true, admin: false, role: 'other' }, { name: 'Administrator', enabled: false, admin: true, role: 'builtin' },
  ], events: [
    { type: 'account_created', account: 'bob', by: 'PC-7\\LibAdmin', at: clock - 5000, action: '' },
    { type: 'password_reset', account: 'Patron', by: 'PC-7\\bob', at: clock - 4000, action: 'password removed again' },
    { type: 'drop_tables', account: 'x', by: 'y', at: clock },
  ] });
  await until(() => ws.alerts.length >= 3);
  assert.ok(ws.alerts.some((a) => a.type === 'extra_account' && a.account === 'bob'));
  assert.ok(ws.alerts.some((a) => a.type === 'password_reset' && a.by === 'PC-7\\bob' && a.action === 'password removed again'));
  const acc = (await admin('GET', `/api/admin/pcs/${pc.cfg.pcId}/accounts`)).body;
  assert.deepEqual(acc.accounts.map((a) => a.role), ['guest', 'admin', 'other', 'builtin']);
  assert.equal(acc.events.length, 2, 'unknown event types are dropped');
  assert.equal(acc.events[0].by, 'PC-7\\bob');
  const snap = (await admin('GET', '/api/admin/snapshot')).body;
  assert.deepEqual(snap.pcs.find((x) => x.id === pc.cfg.pcId).accounts.extra, ['bob']);
  assert.ok(snap.accountEvents.length >= 2);
  assert.ok((await srv.db.one("SELECT COUNT(*) n FROM audit WHERE action = 'account.password_reset'")).n >= 1);

  // Managed admin password: stored encrypted, acknowledged, revealed only to admins (logged).
  assert.equal((await admin('GET', `/api/admin/pcs/${pc.cfg.pcId}/admin-password`)).status, 404, 'none yet');
  pc.send({ type: 'admin_password', account: 'LibAdmin', password: 'Xy7#kP2-mQ9!vR4=tW8a', reason: 'first managed password' });
  await until(() => pc.cmds.some((m) => m.type === 'admin_password_ack' && m.account === 'LibAdmin'));
  const row = await srv.db.one('SELECT admin_pw_enc FROM pcs WHERE id = ?', [pc.cfg.pcId]);
  assert.match(row.admin_pw_enc, /^v1:/);
  assert.doesNotMatch(row.admin_pw_enc, /Xy7#kP2/, 'never stored in clear');
  assert.equal((await srv.db.one("SELECT COUNT(*) n FROM audit WHERE detail LIKE '%Xy7#kP2%'")).n, 0, 'never in the logs');
  assert.equal((await patron('GET', `/api/admin/pcs/${pc.cfg.pcId}/admin-password`)).status, 403);
  const shown = await admin('GET', `/api/admin/pcs/${pc.cfg.pcId}/admin-password`);
  assert.deepEqual([shown.body.account, shown.body.password], ['LibAdmin', 'Xy7#kP2-mQ9!vR4=tW8a']);
  assert.ok((await srv.db.one("SELECT COUNT(*) n FROM audit WHERE action = 'adminpw.view'")).n >= 1);
  assert.equal((await admin('POST', `/api/admin/pcs/${pc.cfg.pcId}/admin-password/rotate`)).status, 200);
  await until(() => pc.cmds.some((m) => m.type === 'admin_password_rotate'));
  await admin('PUT', '/api/admin/settings', { manageAdminPassword: false });
  assert.equal((await admin('POST', `/api/admin/pcs/${pc.cfg.pcId}/admin-password/rotate`)).status, 400, 'only when managed');
  ws.close();
});

test('roles: admins do only what a super admin allowed; only super admins block (with reason + report), admins report', async () => {
  const sup = await login('admin@library.org'); // ADMIN_EMAILS = super admin
  const adm = await login('helper@library.org');
  const pat = await login('trouble@gmail.com');
  await pat('GET', '/api/me');
  const pid = (await srv.db.one("SELECT id FROM users WHERE email = 'trouble@gmail.com'")).id;
  assert.equal((await adm('GET', '/api/admin/snapshot')).status, 403, 'not staff yet');

  // Super admin adds an admin who may only control PCs.
  assert.equal((await sup('PUT', '/api/admin/staff', { email: 'Helper@Library.org', role: 'admin', permissions: ['pcs.control', 'nonsense'] })).status, 200);
  const me = await adm('GET', '/api/admin/me');
  assert.equal(me.body.role, 'admin');
  assert.deepEqual(me.body.permissions, ['pcs.control']);
  assert.equal((await adm('GET', '/api/admin/snapshot')).status, 200, 'staff may look');
  assert.equal((await adm('PUT', '/api/admin/settings', { historyDays: 1 })).status, 403);
  assert.equal((await adm('POST', '/api/admin/pcs/create', { count: 1, zone: 'X' })).status, 403);
  assert.equal((await adm('GET', '/api/admin/audit')).status, 403);
  assert.equal((await adm('GET', '/api/admin/staff')).status, 403);
  assert.equal((await adm('POST', '/api/admin/bulk', { action: 'message', text: 'hi', pcIds: ['PC-001'] })).status, 200, 'allowed: control PCs');
  assert.equal((await adm('POST', '/api/admin/bulk', { action: 'revoke-token', pcIds: ['PC-001'] })).status, 403);
  // Admin can't block, can't delete patron data, can't change staff.
  assert.equal((await adm('POST', `/api/admin/users/${pid}/ban`, { reason: 'misuse', report: 'Kicked the printer twice today.' })).status, 403);
  assert.equal((await adm('DELETE', `/api/admin/users/${pid}`)).status, 403);
  assert.equal((await adm('PUT', '/api/admin/staff', { email: 'x@library.org', role: 'superadmin' })).status, 403);

  // Admin writes a report; it needs a reason and text. Super admins decide.
  assert.equal((await adm('POST', `/api/admin/users/${pid}/report`, { reason: 'damage', text: 'short' })).status, 400);
  const rep = await adm('POST', `/api/admin/users/${pid}/report`, { reason: 'damage', text: 'Kicked the printer twice today, near PC 12, around 15:00.' });
  assert.equal(rep.status, 200);
  assert.equal((await adm('GET', '/api/admin/reports')).body.reports.length, 1, 'admins see their own reports');
  assert.equal((await adm('POST', `/api/admin/reports/${rep.body.id}/block`, {})).status, 403);
  const all = await sup('GET', '/api/admin/reports?status=open');
  assert.equal(all.body.super, true);
  assert.ok(all.body.reports.some((x) => x.id === rep.body.id && x.reasonLabel === 'Damage to equipment' && x.author === 'helper@library.org'));
  assert.equal((await sup('POST', `/api/admin/reports/${rep.body.id}/block`, { note: 'Confirmed by the desk.' })).status, 200);
  assert.equal((await srv.db.one('SELECT banned, ban_reason FROM users WHERE id = ?', [pid])).banned, 1);
  assert.equal((await pat('POST', '/api/reserve')).status, 403, 'blocked');
  const decided = (await adm('GET', '/api/admin/reports')).body.reports[0];
  assert.equal(decided.status, 'blocked'); assert.equal(decided.decidedBy, 'admin@library.org');
  assert.ok((await srv.db.all("SELECT action FROM audit WHERE action IN ('report.create', 'user.ban', 'staff.add')")).length >= 3);
  await sup('POST', `/api/admin/users/${pid}/unban`);

  // Removing the admin signs them out of the dashboard at once.
  assert.equal((await sup('DELETE', '/api/admin/staff/helper@library.org')).status, 200);
  assert.equal((await adm('GET', '/api/admin/snapshot')).status, 401);
});

test("peripherals: an unplug is written into that patron's history (PC history, patron history, session details)", async () => {
  const admin = await login('admin@library.org');
  const pat = await login('cable@gmail.com');
  const { pc } = await startSessionFor(pat);
  const pcId = pc.cfg.pcId;
  const uid = (await srv.db.one("SELECT id FROM users WHERE email = 'cable@gmail.com'")).id;
  await srv.db.run('UPDATE pcs SET devices_baseline = ?, devices_missing = NULL WHERE id = ?', [JSON.stringify([{ key: 'Mouse|HID\LIBMOUSE', cls: 'Mouse', name: 'Library mouse' }]), pcId]);
  pc.send({ type: 'devices_status', missing: ['Mouse|HID\LIBMOUSE'] });
  await until(async () => (await srv.db.one("SELECT COUNT(*) n FROM device_events WHERE status = 'removed' AND user_id = ?", [uid])).n === 1);
  const sid = (await srv.db.one('SELECT id FROM sessions WHERE pc_id = ? AND user_id = ? AND ended_at IS NULL', [pcId, uid])).id;

  const u = (await admin('GET', `/api/admin/users/${uid}`)).body;
  const uh = u.history.find((x) => x.id === sid);
  assert.equal(uh.devices[0].kind, 'Mouse');
  assert.equal(uh.devices[0].status, 'removed');
  const h = (await admin('GET', `/api/admin/pcs/${pcId}/history`)).body;
  const hs = h.sessions.find((x) => x.id === sid);
  assert.equal(hs.devices[0].name, 'Library mouse');
  assert.equal(hs.user.id, uid);
  assert.equal((await admin('GET', `/api/admin/sessions/${sid}/activity`)).body.devices[0].status, 'removed');
  assert.ok((await srv.db.one("SELECT detail FROM audit WHERE action = 'device.removed' ORDER BY id DESC LIMIT 1")).detail.includes("during Test User's session"));

  // The patron leaves; plugged back in a minute later still counts for that session.
  pc.requestEnd();
  await until(async () => !(await srv.library.openSessionForPc(pcId)));
  pc.send({ type: 'devices_status', missing: [] });
  await until(async () => (await srv.db.one("SELECT COUNT(*) n FROM device_events WHERE status = 'returned' AND session_id = ?", [sid])).n === 1);
  await srv.db.run('UPDATE pcs SET devices_baseline = NULL, devices_missing = NULL WHERE id = ?', [pcId]);
});

test('exams: a super admin reserves PCs, candidates enter one code during the window, the PC opens the exam locked', async () => {
  const sup = await login('admin@library.org');
  const adm = await login('examadmin@library.org');
  await adm('GET', '/api/me');
  await sup('PUT', '/api/admin/staff', { email: 'examadmin@library.org', role: 'admin', permissions: ['pcs.control'] });

  const examPc = pcs.find((p) => p.view().state === 'free' && srv.library.online.has(p.cfg.pcId));
  const t0 = srv.library.now();
  const bad = await sup('POST', '/api/admin/exams', { title: 'Math', url: 'notaurl', lockdown: 'locked', startsAt: t0, durationMinutes: 60, pcIds: [examPc.cfg.pcId] });
  assert.equal(bad.status, 400, 'bad url refused');
  // Admin (not super) can't create but can see the list (without the code).
  assert.equal((await adm('POST', '/api/admin/exams', { title: 'X', url: 'https://e.org', lockdown: 'locked', startsAt: t0, durationMinutes: 60, pcIds: [examPc.cfg.pcId] })).status, 403);

  const created = await sup('POST', '/api/admin/exams', {
    title: 'Math exam', url: 'https://exam.example.org/test', lockdown: 'sites',
    allowed: ['dictionary.example.org', 'https://calc.example.org/x'], candidates: ['Sara Ait, sara@example.org', 'Omar <omar@example.org>'],
    startsAt: t0, durationMinutes: 60, pcIds: [examPc.cfg.pcId],
  });
  assert.equal(created.status, 200);
  const code = created.body.code;
  assert.match(code, /^\d{6}$/);
  assert.deepEqual(created.body.allowed.sort(), ['calc.example.org', 'dictionary.example.org']);
  assert.deepEqual(created.body.candidates, [{ name: 'Sara Ait', email: 'sara@example.org', used: false }, { name: 'Omar', email: 'omar@example.org', used: false }]);

  // The reserved PC is held: a normal patron is never sent to it, and the PC shows exam mode.
  await until(() => examPc.view().state === 'exam');
  assert.equal(examPc.view().exam.mode, 'sites');
  assert.equal(examPc.view().exam.phase, 'ready'); // window already started
  const free = await srv.library.freeOnlinePcs();
  assert.ok(!free.some((p) => p.id === examPc.cfg.pcId), 'held PC not offered to patrons');
  // Admin sees the exam but not the code; super admin sees the code.
  assert.equal((await adm('GET', '/api/admin/exams')).body.exams.find((e) => e.id === created.body.id).code, undefined);
  assert.equal((await sup('GET', '/api/admin/exams')).body.exams.find((e) => e.id === created.body.id).code, code);

  // Wrong code refused; the shared code starts the exam session.
  assert.equal((await examPc.confirmCode(code === '000000' ? '111111' : '000000')).ok, false);
  assert.equal((await examPc.confirmCode(code)).ok, true);
  await until(() => examPc.session);
  const v = examPc.view();
  assert.equal(v.exam.phase, 'open');
  assert.equal(v.exam.url, 'https://exam.example.org/test');
  assert.deepEqual(v.exam.allowed.sort(), ['calc.example.org', 'dictionary.example.org']);
  const sess = await srv.db.one('SELECT guest_label, exam_id, ends_at FROM sessions WHERE pc_id = ? AND ended_at IS NULL', [examPc.cfg.pcId]);
  assert.equal(sess.guest_label, 'Exam: Math exam');
  assert.equal(sess.ends_at, t0 + 60 * 60000);
  assert.ok((await srv.db.all("SELECT 1 FROM audit WHERE action = 'exam.start'")).length >= 1);

  // Cancelling the exam ends the session and frees the PC.
  await sup('POST', `/api/admin/exams/${created.body.id}/cancel`);
  await until(() => !examPc.session && examPc.view().state !== 'exam');
  assert.equal((await srv.library.heldExamPcIds()).has(examPc.cfg.pcId), false);
});

test('exams: before the start time the code is refused with a "not started yet" message', async () => {
  const sup = await login('admin@library.org');
  const pc = pcs.find((p) => p.view().state === 'free' && srv.library.online.has(p.cfg.pcId));
  const future = srv.library.now() + 60 * 60000;
  const ex = await sup('POST', '/api/admin/exams', { title: 'Later', url: 'https://later.example.org', lockdown: 'locked', startsAt: future, durationMinutes: 30, pcIds: [pc.cfg.pcId] });
  await until(() => pc.view().exam && pc.view().exam.phase === 'waiting');
  const r = await pc.confirmCode(ex.body.code);
  assert.equal(r.ok, false);
  assert.match(r.error, /not started yet/i);
  await sup('POST', `/api/admin/exams/${ex.body.id}/cancel`);
  await until(() => pc.view().state !== 'exam');
});


test('exams: multi-day window with a per-candidate duration – each sitting ends after the duration, not at the window end', async () => {
  const sup = await login('admin@library.org');
  const pc = pcs.find((p) => p.view().state === 'free' && srv.library.online.has(p.cfg.pcId));
  const t0 = srv.library.now();
  const windowEnd = t0 + 2 * 24 * 60 * 60000; // open for two days
  const ex = await sup('POST', '/api/admin/exams', { title: 'Open all week', url: 'https://exam.example.org/w', lockdown: 'locked', startsAt: t0, windowEndsAt: windowEnd, durationMinutes: 60, pcIds: [pc.cfg.pcId] });
  assert.equal(ex.status, 200);
  assert.equal(ex.body.windowEndsAt, windowEnd);
  await until(() => pc.view().state === 'exam');
  assert.equal((await pc.confirmCode(ex.body.code)).ok, true);
  await until(() => pc.session);
  const sess = await srv.db.one('SELECT ends_at FROM sessions WHERE pc_id = ? AND ended_at IS NULL', [pc.cfg.pcId]);
  assert.equal(sess.ends_at, t0 + 60 * 60000, 'sitting ends after the 60-min duration, long before the window closes');
  assert.ok(sess.ends_at < windowEnd);
  await sup('POST', `/api/admin/exams/${ex.body.id}/cancel`);
  await until(() => pc.view().state !== 'exam');
});

test('exams: per-candidate codes and per-candidate links', async () => {
  const sup = await login('admin@library.org');
  const pc = pcs.find((p) => p.view().state === 'free' && srv.library.online.has(p.cfg.pcId));
  const t0 = srv.library.now();
  const ex = await sup('POST', '/api/admin/exams', {
    title: 'Individual', url: 'https://exam.example.org/default', lockdown: 'locked',
    startsAt: t0, windowEndsAt: t0 + 6 * 60 * 60000, durationMinutes: 30, perCandidate: true,
    candidates: ['Sara, sara@x.org, https://exam.example.org/sara', 'Omar <omar@x.org>'],
    pcIds: [pc.cfg.pcId],
  });
  assert.equal(ex.status, 200);
  assert.equal(ex.body.perCandidate, true);
  assert.equal(ex.body.code, undefined, 'no shared code in per-candidate mode');
  const [sara, omar] = ex.body.candidates;
  assert.match(sara.code, /^\d{6}$/);
  assert.notEqual(sara.code, omar.code);
  assert.equal(sara.url, 'https://exam.example.org/sara');

  await until(() => pc.view().state === 'exam');
  // A wrong 6-digit code is refused; Sara's code opens HER link.
  assert.equal((await pc.confirmCode('000000')).ok, false);
  assert.equal((await pc.confirmCode(sara.code)).ok, true);
  await until(() => pc.session && pc.view().exam && pc.view().exam.phase === 'open');
  assert.equal(pc.view().exam.url, 'https://exam.example.org/sara');
  const sess = await srv.db.one('SELECT guest_label, exam_url FROM sessions WHERE pc_id = ? AND ended_at IS NULL', [pc.cfg.pcId]);
  assert.equal(sess.exam_url, 'https://exam.example.org/sara');
  assert.match(sess.guest_label, /Sara/);
  // Sara's code is now spent.
  const list = (await sup('GET', '/api/admin/exams')).body.exams.find((e) => e.id === ex.body.id);
  assert.equal(list.candidates.find((c) => c.code === sara.code).used, true);

  await sup('POST', `/api/admin/exams/${ex.body.id}/cancel`);
  await until(() => !pc.session && pc.view().state !== 'exam');
});

test('exams: staff can open the exam on a reserved PC themselves (no code)', async () => {
  const sup = await login('admin@library.org');
  const pc = pcs.find((p) => p.view().state === 'free' && srv.library.online.has(p.cfg.pcId));
  const t0 = srv.library.now();
  const ex = await sup('POST', '/api/admin/exams', { title: 'Staff open', url: 'https://exam.example.org/s', lockdown: 'locked', startsAt: t0, windowEndsAt: t0 + 3 * 60 * 60000, durationMinutes: 40, pcIds: [pc.cfg.pcId] });
  await until(() => pc.view().state === 'exam');
  // No code needed: staff open it from the dashboard.
  assert.equal((await sup('POST', `/api/admin/pcs/${pc.cfg.pcId}/exam-open`)).status, 200);
  await until(() => pc.session && pc.view().exam && pc.view().exam.phase === 'open');
  assert.equal(pc.view().exam.url, 'https://exam.example.org/s');
  assert.ok((await srv.db.all("SELECT 1 FROM audit WHERE action = 'exam.staff_open'")).length >= 1);
  await sup('POST', `/api/admin/exams/${ex.body.id}/cancel`);
  await until(() => !pc.session && pc.view().state !== 'exam');
});

test('install mode: a keep-everything maintenance window the PC is told about', async () => {
  const sup = await login('admin@library.org');
  const adm = await login('installhelper@library.org');
  await adm('GET', '/api/me');
  const pc = pcs.find((p) => p.view().state === 'free' && srv.library.online.has(p.cfg.pcId));
  pc.events = [];
  // Needs the pcs.manage permission (installing software keeps data) – a control-only admin can't.
  await sup('PUT', '/api/admin/staff', { email: 'installhelper@library.org', role: 'admin', permissions: ['pcs.control'] });
  assert.equal((await adm('POST', `/api/admin/pcs/${pc.cfg.pcId}/install`, { minutes: 30 })).status, 403);
  await sup('PUT', '/api/admin/staff', { email: 'installhelper@library.org', role: 'admin', permissions: ['pcs.manage'] });
  assert.equal((await adm('POST', `/api/admin/pcs/${pc.cfg.pcId}/install`, { minutes: 30 })).status, 200);

  await until(() => pc.events.some(([ev, m]) => ev === 'maintenance' && m.install === true)); // the PC is told it is install mode
  const snapPc = (await sup('GET', '/api/admin/snapshot')).body.pcs.find((p) => p.id === pc.cfg.pcId);
  assert.equal(snapPc.state, 'maintenance');
  assert.equal(snapPc.maintenance.install, true);
  assert.ok((await srv.db.all("SELECT 1 FROM audit WHERE action = 'pc.install_start'")).length >= 1);

  await sup('POST', `/api/admin/pcs/${pc.cfg.pcId}/maintenance/end`);
  await until(async () => (await sup('GET', '/api/admin/snapshot')).body.pcs.find((p) => p.id === pc.cfg.pcId).state !== 'maintenance');
  assert.ok((await srv.db.all("SELECT 1 FROM audit WHERE action = 'pc.install_end'")).length >= 1);
  await sup('DELETE', '/api/admin/staff/installhelper@library.org');
});

test('apps: the PC reports its apps and staff uninstall a removable one from the dashboard', async () => {
  const sup = await login('admin@library.org');
  const adm = await login('appshelper@library.org');
  await adm('GET', '/api/me');
  const pc = pcs.find((p) => p.view().state === 'free' && srv.library.online.has(p.cfg.pcId));
  pc.cmds = []; pc.removeAllListeners('command'); pc.on('command', (m) => pc.cmds.push(m));
  pc.send({ type: 'apps_list', apps: [
    { name: '5319275A.WhatsAppDesktop', removable: true },
    { name: 'Microsoft.WindowsCalculator', removable: false },
    { name: 'bad name!', removable: true }, // ignored (invalid)
  ] });
  await until(async () => !!(await sup('GET', `/api/admin/pcs/${pc.cfg.pcId}/apps`)).body.apps);
  const a = (await sup('GET', `/api/admin/pcs/${pc.cfg.pcId}/apps`)).body;
  assert.equal(a.apps.length, 2, 'invalid name dropped');
  assert.equal(a.apps.find((x) => x.name.includes('WhatsApp')).removable, true);

  // A Windows app cannot be removed; a removable one sends an uninstall command to the PC.
  assert.equal((await sup('POST', `/api/admin/pcs/${pc.cfg.pcId}/apps/remove`, { name: 'Microsoft.WindowsCalculator' })).status, 400);
  assert.equal((await sup('POST', `/api/admin/pcs/${pc.cfg.pcId}/apps/remove`, { name: '5319275A.WhatsAppDesktop' })).status, 200);
  await until(() => pc.cmds.some((m) => m.type === 'app_remove' && m.name === '5319275A.WhatsAppDesktop'));
  assert.ok((await srv.db.all("SELECT 1 FROM audit WHERE action = 'app.remove'")).length >= 1);

  // Needs the Add/remove-PCs permission: a control-only admin can look but not uninstall or refresh.
  await sup('PUT', '/api/admin/staff', { email: 'appshelper@library.org', role: 'admin', permissions: ['pcs.control'] });
  assert.equal((await adm('GET', `/api/admin/pcs/${pc.cfg.pcId}/apps`)).status, 200);
  assert.equal((await adm('POST', `/api/admin/pcs/${pc.cfg.pcId}/apps/remove`, { name: '5319275A.WhatsAppDesktop' })).status, 403);
  assert.equal((await adm('POST', `/api/admin/pcs/${pc.cfg.pcId}/apps/scan`)).status, 403);
  await sup('DELETE', '/api/admin/staff/appshelper@library.org');
});

test('uninstall code + remote uninstall: super admin only, and the code reaches PCs for offline use', async () => {
  const sup = await login('admin@library.org');
  const adm = await login('uninsthelper@library.org');
  await adm('GET', '/api/me');
  const pc = pcs.find((p) => p.view().state === 'free' && srv.library.online.has(p.cfg.pcId));
  pc.cmds = []; pc.removeAllListeners('command'); pc.on('command', (m) => pc.cmds.push(m));

  // Even an admin with every permission cannot set the code or uninstall – super admin only.
  await sup('PUT', '/api/admin/staff', { email: 'uninsthelper@library.org', role: 'admin', permissions: ['pcs.manage', 'settings'] });
  assert.equal((await adm('GET', '/api/admin/uninstall-code')).status, 403);
  assert.equal((await adm('PUT', '/api/admin/uninstall-code', { code: 'REMOVE-1' })).status, 403);
  assert.equal((await adm('POST', `/api/admin/pcs/${pc.cfg.pcId}/uninstall`)).status, 403);

  assert.equal((await sup('PUT', '/api/admin/uninstall-code', { code: 'ab' })).status, 400, 'too short');
  assert.equal((await sup('PUT', '/api/admin/uninstall-code', { code: 'REMOVE-7421' })).status, 200);
  assert.equal((await sup('GET', '/api/admin/uninstall-code')).body.code, 'REMOVE-7421');
  await until(() => pc.server && pc.server.uninstallCode === 'REMOVE-7421'); // reaches the PC (so it works offline)

  assert.equal((await sup('POST', `/api/admin/pcs/${pc.cfg.pcId}/uninstall`)).status, 200);
  await until(() => pc.cmds.some((m) => m.type === 'uninstall'));
  assert.ok((await srv.db.all("SELECT 1 FROM audit WHERE action = 'pc.uninstall'")).length >= 1);

  await sup('PUT', '/api/admin/uninstall-code', { code: '' });
  await until(() => pc.server.uninstallCode === '');
  await sup('DELETE', '/api/admin/staff/uninsthelper@library.org');
});

test('auto-update: the newest installer is offered to PCs (and withheld when auto-update is off)', async () => {
  const admin = await login('admin@library.org');
  const pc = pcs.find((p) => p.view().state === 'free' && srv.library.online.has(p.cfg.pcId));
  srv.library.latestInstaller = { version: '9.9.9', url: 'https://pc.example.org/downloads/LibraryPC-9.9.9.msi', sha256: 'deadbeef' };
  await admin('PUT', '/api/admin/settings', { autoUpdate: true });
  await until(() => pc.server && pc.server.update && pc.server.update.version === '9.9.9');
  assert.equal(pc.server.update.url, 'https://pc.example.org/downloads/LibraryPC-9.9.9.msi');
  assert.equal((await admin('GET', '/api/admin/snapshot')).body.latestVersion, '9.9.9');

  await admin('PUT', '/api/admin/settings', { autoUpdate: false });
  await until(() => pc.server && pc.server.update === null);
  await admin('PUT', '/api/admin/settings', { autoUpdate: true });
  srv.library.latestInstaller = null;
});

test('security level: low/high reaches the PCs and is validated', async () => {
  const admin = await login('admin@library.org');
  const pc = pcs.find((p) => p.view().state === 'free' && srv.library.online.has(p.cfg.pcId));
  assert.equal(srv.library.settings().securityLevel, 'high', 'default is high');
  assert.equal((await admin('PUT', '/api/admin/settings', { securityLevel: 'medium' })).status, 400);
  await admin('PUT', '/api/admin/settings', { securityLevel: 'low' });
  await until(() => pc.server && pc.server.securityLevel === 'low');
  await admin('PUT', '/api/admin/settings', { securityLevel: 'high' });
  await until(() => pc.server.securityLevel === 'high');
});

const RED_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const onlinePcs = () => pcs.filter((p) => p.connection === 'online');

test('show: a synchronized image is pushed to every idle PC, served, then stopped', async () => {
  const admin = await login('admin@library.org');
  const up = await admin('POST', '/api/admin/show/media', { kind: 'image', mime: 'image/png', name: 't.png', data: RED_PNG });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const started = await admin('POST', '/api/admin/show/start', { mode: 'same', mediaId: up.body.id, loop: true, muted: false, countdownMs: 0 });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.ok(started.body.active && typeof started.body.startAt === 'number');
  // Every connected PC receives the show in its state, with a clock offset for sync.
  await until(() => onlinePcs().length && onlinePcs().every((p) => p.view().show && p.view().show.kind === 'image' && p.view().show.url.includes(up.body.id)));
  for (const p of onlinePcs()) {
    assert.equal(p.view().show.mode, 'same');
    assert.equal(typeof p.view().show.startAt, 'number');
    assert.equal(typeof p.view().clockOffset, 'number');
  }
  // The media is served to the PCs.
  const file = await fetch(`${base}${up.body.url}`);
  assert.equal(file.status, 200);
  assert.match(file.headers.get('content-type'), /image\/png/);
  // Stopping clears it on every PC.
  assert.equal((await admin('POST', '/api/admin/show/stop', {})).status, 200);
  await until(() => onlinePcs().every((p) => !p.view().show));
});

test('show: video-wall splits one picture across the PCs (distinct cells)', async () => {
  const admin = await login('admin@library.org');
  const live = onlinePcs();
  assert.ok(live.length >= 2, 'need at least two online PCs');
  // Place the online PCs on a fresh active map so the split is deterministic (each gets a cell).
  const items = live.map((p, i) => ({ id: `n${i}`, type: 'pc', pcId: p.cfg.pcId, x: i, y: 0, rotation: 0 }));
  const lay = await srv.library.createLayout('wall-test', { version: 1, width: 30, height: 20, grid: 0.5, background: null, items }, 'test');
  await srv.library.activateLayout(lay.id, 'test');
  const up = (await admin('POST', '/api/admin/show/media', { kind: 'image', mime: 'image/png', name: 'w.png', data: RED_PNG })).body;
  const wall = await admin('POST', '/api/admin/show/start', { mode: 'wall', mediaId: up.id, countdownMs: 0 });
  assert.equal(wall.status, 200, JSON.stringify(wall.body));
  assert.ok(wall.body.wall && wall.body.wall.rows >= 1 && wall.body.wall.cols >= 1);
  await until(() => live.every((p) => p.view().show && p.view().show.wall));
  const cells = live.map((p) => `${p.view().show.wall.row},${p.view().show.wall.col}`);
  assert.equal(new Set(cells).size, cells.length, 'every PC shows a different piece of the picture');
  await admin('POST', '/api/admin/show/stop', {});
  await until(() => onlinePcs().every((p) => !p.view().show));
});

test('show: manual mode gives each PC its own file; unassigned PCs go black', async () => {
  const admin = await login('admin@library.org');
  const live = onlinePcs();
  assert.ok(live.length >= 2, 'need at least two online PCs');
  const [p0, p1] = live;
  const a = (await admin('POST', '/api/admin/show/media', { kind: 'image', mime: 'image/png', name: 'a.png', data: RED_PNG })).body;
  const b = (await admin('POST', '/api/admin/show/media', { kind: 'image', mime: 'image/png', name: 'b.png', data: RED_PNG })).body;
  const mapping = { [p0.cfg.pcId]: a.id }; // p1 is left unassigned on purpose
  assert.equal((await admin('POST', '/api/admin/show/start', { mode: 'manual', mapping, countdownMs: 0 })).status, 200);
  await until(() => p0.view().show && p1.view().show);
  assert.match(p0.view().show.url, new RegExp(a.id));
  assert.ok(p1.view().show.blank, 'an unassigned PC goes black');
  // Re-start with both assigned: each plays its own file.
  assert.equal((await admin('POST', '/api/admin/show/start', { mode: 'manual', mapping: { [p0.cfg.pcId]: a.id, [p1.cfg.pcId]: b.id }, countdownMs: 0 })).status, 200);
  await until(() => p1.view().show && !p1.view().show.blank);
  assert.match(p1.view().show.url, new RegExp(b.id));
  await admin('POST', '/api/admin/show/stop', {});
});

test('show: a staff member without the "shows" permission is refused', async () => {
  const outsider = await login('nobody-shows@gmail.com');
  const a = await login('admin@library.org');
  const up = (await a('POST', '/api/admin/show/media', { kind: 'image', mime: 'image/png', name: 'x.png', data: RED_PNG })).body;
  const r = await outsider('POST', '/api/admin/show/start', { mode: 'same', mediaId: up.id });
  assert.ok([401, 403].includes(r.status), `expected refusal, got ${r.status}`);
  await a('POST', '/api/admin/show/stop', {});
});

test('admin QR: an admin scanning a PC can switch it to the Windows admin account', async () => {
  const admin = await login('admin@library.org');
  const pc = onlinePcs().find((p) => p.view().state === 'free' && p.server && p.server.qrUrl);
  assert.ok(pc, 'need a free online PC');
  const t = new URL(pc.server.qrUrl).searchParams.get('t');
  const cmds = [];
  pc.on('command', (c) => cmds.push(c));
  // A non-patron (admin) scanning the lock-screen QR is offered the choice; "admin" tells the PC to switch.
  const r = await admin('POST', '/api/scan', { pcId: pc.cfg.pcId, t, mode: 'admin' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result, 'admin_account');
  await until(() => cmds.some((c) => c.type === 'admin_account'));
  // A regular patron does not get this choice (they just use the PC).
  const patron = await login('nonadmin-scan@gmail.com');
  const pr = await patron('POST', '/api/scan', { pcId: pc.cfg.pcId, t, mode: 'admin' });
  assert.notEqual(pr.body.result, 'admin_account');
});

test('access codes + offline guest sessions: codes reach PCs, sessions upload to history (deduped) and are editable', async () => {
  const admin = await login('admin@library.org');
  assert.equal((await admin('PUT', '/api/admin/access-codes/guest', { code: 'GUEST-1' })).status, 200);
  assert.equal((await admin('PUT', '/api/admin/access-codes/admin', { code: 'ADMINX' })).status, 200);
  assert.equal((await admin('GET', '/api/admin/access-codes')).body.guest, 'GUEST-1');
  // The codes and the session length reach the PCs (for offline use).
  const pc = onlinePcs()[0];
  await until(() => pc.server && pc.server.guestCode === 'GUEST-1' && pc.server.adminCode === 'ADMINX' && pc.server.sessionMinutes > 0);
  // A PC uploads a guest session it ran while the server was down.
  const rec = { ref: 'off-1', name: 'Youssef', startedAt: clock - 30 * MIN, endsAt: clock + 30 * MIN, endedAt: clock - MIN };
  pc.send({ type: 'offline_sessions', sessions: [rec] });
  await until(async () => (await admin('GET', '/api/admin/history?q=Youssef')).body.some((r) => r.guest_label === 'Youssef' && r.source === 'offline'));
  const row = (await admin('GET', '/api/admin/history?q=Youssef')).body.find((r) => r.guest_label === 'Youssef');
  // Re-syncing the same ref does not duplicate it.
  pc.send({ type: 'offline_sessions', sessions: [rec] });
  await wait(150);
  assert.equal((await admin('GET', '/api/admin/history?q=Youssef')).body.filter((r) => r.guest_label === 'Youssef').length, 1);
  // A super admin renames then deletes the history entry.
  assert.equal((await admin('PATCH', `/api/admin/sessions/${row.id}`, { label: 'Youssef A.' })).status, 200);
  assert.ok((await admin('GET', '/api/admin/history?q=Youssef%20A')).body.some((r) => r.guest_label === 'Youssef A.'));
  assert.equal((await admin('DELETE', `/api/admin/sessions/${row.id}`)).status, 200);
  // A plain admin may not set the codes or edit the history.
  const plain = await login('plain-codes@gmail.com');
  assert.ok([401, 403].includes((await plain('PUT', '/api/admin/access-codes/guest', { code: 'XYZ1' })).status));
});

test('lock-screen background reaches the PCs; a PC can report an uninstall attempt', async () => {
  const admin = await login('admin@library.org');
  const up = await admin('POST', '/api/admin/assets', { mime: 'image/png', data: RED_PNG });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal((await admin('PUT', '/api/admin/lock-background', { assetId: up.body.id })).status, 200);
  const pc = onlinePcs()[0];
  await until(() => pc.server && typeof pc.server.lockBackground === 'string' && pc.server.lockBackground.includes(up.body.id));
  // Reporting an uninstall attempt is accepted and does not drop the connection.
  pc.send({ type: 'uninstall_attempt', by: 'uninstall code at the PC' });
  await wait(100);
  assert.equal(pc.connection, 'online');
  // Clearing the background removes it from the PCs' state.
  assert.equal((await admin('PUT', '/api/admin/lock-background', { assetId: '' })).status, 200);
  await until(() => pc.server && !pc.server.lockBackground);
});

test('remove from the dashboard: an online PC is told to uninstall itself, then disconnected', async () => {
  const admin = await login('admin@library.org');
  const pc = onlinePcs().find((p) => p.view().state === 'free');
  assert.ok(pc, 'need a free online PC');
  const cmds = [];
  pc.on('command', (c) => cmds.push(c));
  const r = await admin('DELETE', `/api/admin/pcs/${pc.cfg.pcId}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.uninstallSent, true);
  await until(() => cmds.some((c) => c.type === 'uninstall'));
  await until(() => pc.connection !== 'online', 5000);
});

test('one-click installer: the generated script has this server address, the installer name and its checksum', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-oneclick-'));
  srv.library.downloadsDir = dir;
  fs.writeFileSync(path.join(dir, 'LibraryPC-1.30.0.msi'), 'one click installer bytes');
  const r = await fetch(`${base}/install/setup.cmd`);
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.match(text, new RegExp(`set "SERVER=${base.replace(/[.]/g, '\.')}"`));
  assert.match(text, /LibraryPC-1\.30\.0\.msi/);
  assert.match(text, new RegExp(`set "SHA=${crypto.createHash('sha256').update('one click installer bytes').digest('hex')}"`));
  assert.match(text, /msiexec \/i .* \/qb .* SERVERURL=%SERVER%/);
  assert.match(text, /Start-Process .* -Verb RunAs/);
  assert.match(r.headers.get('content-disposition'), /attachment; filename="Install code212 Computers\.cmd"/);
  // Nothing is offered when the installer is missing.
  fs.rmSync(path.join(dir, 'LibraryPC-1.30.0.msi'));
  assert.equal((await fetch(`${base}/install/setup.cmd`)).status, 404);
});
