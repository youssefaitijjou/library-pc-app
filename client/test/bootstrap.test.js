'use strict';
// Unattended setup with a fake registry/server – nothing on this machine is changed (temp folder only).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBootstrap, parseReg } = require('../src/service/bootstrap');

const quiet = { info() {}, warn() {} };

function fakeWindows({ gpo = {}, msi = {}, winlogon = {} } = {}) {
  const reg = {
    'HKLM\\SOFTWARE\\Policies\\LibraryPC': { ...gpo },
    'HKLM\\SOFTWARE\\LibraryPC': { ...msi },
    'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon': { ...winlogon },
  };
  const calls = [];
  const run = async (file, args, opts) => {
    calls.push([file, args, opts]);
    if (file === 'reg.exe' && args[0] === 'query') {
      const vals = reg[args[1]] || {};
      const lines = Object.entries(vals).map(([k, v]) => (typeof v === 'number' ? `    ${k}    REG_DWORD    0x${v.toString(16)}` : `    ${k}    REG_SZ    ${v}`));
      return { ok: true, stdout: `\r\n${args[1]}\r\n${lines.join('\r\n')}\r\n` };
    }
    if (file === 'reg.exe' && args[0] === 'delete' && args[2] === '/f') { delete reg[args[1]]; return { ok: true, stdout: '' }; } // whole key
    if (file === 'reg.exe' && args[0] === 'delete') { delete (reg[args[1]] || {})[args[3]]; return { ok: true, stdout: '' }; }
    if (file === 'reg.exe' && args[0] === 'add') { (reg[args[1]] ||= {})[args[3]] = args[7]; return { ok: true, stdout: '' }; }
    return { ok: true, stdout: '' };
  };
  return { reg, calls, run };
}

test('reg query output is parsed (strings and DWORDs)', () => {
  const r = parseReg('\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\LibraryPC\r\n    ServerUrl    REG_SZ    https://pc.example.org\r\n    ManagePatronAccount    REG_DWORD    0x0\r\n');
  assert.deepEqual(r, { ServerUrl: 'https://pc.example.org', ManagePatronAccount: 0 });
});

test('first start: config from MSI/GPO settings, enrollment, then patron sign-in; GPO wins over MSI', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-boot-'));
  const w = fakeWindows({ msi: { ServerUrl: 'https://old.example.org', EnrollmentCode: 'ABCD-EFGH-JKLM' }, gpo: { ServerUrl: 'https://pc.example.org', StaffPasswordHash: 'pbkdf2-sha256$1$a$b' } });
  const posts = [];
  const post = async (url, body) => { posts.push([url, body]); return { status: 200, body: { pcId: 'PC-047', number: 47, deviceToken: 'lpc_token' } }; };
  const boot = createBootstrap({ run: w.run, post, log: quiet, dataDir, hostname: () => 'LIB-PC-047' });

  const r = await boot.apply();
  assert.equal(r.configured, true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0][0], 'https://pc.example.org/api/devices/enroll', 'Group Policy server URL wins');
  assert.deepEqual(posts[0][1], { code: 'ABCD-EFGH-JKLM', pcNumber: 47, pcName: 'PC 47' }, 'PC number from the computer name');
  const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  assert.equal(cfg.serverUrl, 'https://pc.example.org');
  assert.equal(cfg.pcId, 'PC-047');
  assert.equal(cfg.mode, 'service');
  const secrets = JSON.parse(fs.readFileSync(path.join(dataDir, 'secrets.json'), 'utf8'));
  assert.equal(secrets.deviceToken, 'lpc_token');
  assert.equal(secrets.staffPasswordHash, 'pbkdf2-sha256$1$a$b');
  assert.equal(w.reg['HKLM\\SOFTWARE\\LibraryPC'].EnrollmentCode, undefined, 'MSI copy of the code deleted');
  // Patron account + automatic sign-in configured after enrolling.
  assert.ok(w.calls.some(([f, a]) => f === 'powershell.exe' && /New-LocalUser/.test(a.join(' '))));
  const wl = w.reg['HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon'];
  assert.equal(wl.AutoAdminLogon, '1', 'the PC signs in to the guest account by default');
  assert.equal(wl.DefaultUserName, 'Patron');
  // secrets.json locked down to SYSTEM + Administrators.
  assert.ok(w.calls.some(([f, a]) => f === 'icacls.exe' && a[0].endsWith('secrets.json') && a.includes('*S-1-5-18:F')));

  // Second start: nothing to do, no second enrollment.
  await boot.apply();
  assert.equal(posts.length, 1);
});

test('not enrolled: automatic patron sign-in stays off (no open desktop)', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-boot-'));
  const w = fakeWindows({ msi: { ServerUrl: 'https://pc.example.org', EnrollmentCode: 'BAD' }, winlogon: { AutoAdminLogon: '1', DefaultUserName: 'Patron', DefaultPassword: 'x' } });
  const post = async () => ({ status: 403, body: { message: 'Invalid or expired enrollment code.' } });
  const boot = createBootstrap({ run: w.run, post, log: quiet, dataDir, hostname: () => 'LIB-PC-012' });
  const r = await boot.apply();
  assert.equal(r.configured, false);
  assert.equal(w.reg['HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon'].AutoAdminLogon, '0');
  assert.ok(!w.calls.some(([f]) => f === 'powershell.exe'), 'no account created');
});

test('refuses plain http and computers without a number', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-boot-'));
  let posted = 0;
  const post = async () => { posted++; return { status: 200, body: {} }; };
  await createBootstrap({ run: fakeWindows({ msi: { ServerUrl: 'http://pc.example.org', EnrollmentCode: 'X' } }).run, post, log: quiet, dataDir, hostname: () => 'LIB-PC-001' }).apply();
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-boot-'));
  await createBootstrap({ run: fakeWindows({ msi: { ServerUrl: 'https://pc.example.org', EnrollmentCode: 'X' } }).run, post, log: quiet, dataDir: d2, hostname: () => 'FRONTDESK' }).apply();
  assert.equal(posted, 0);
});

test('patron restrictions are written into the signed-in patron hive', async () => {
  const w = fakeWindows();
  const boot = createBootstrap({ run: w.run, log: quiet, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-boot-')) });
  assert.equal(await boot.applyPatronPolicies('S-1-5-21-1-2-3-1001'), true);
  const keys = w.reg;
  assert.equal(keys['HKU\\S-1-5-21-1-2-3-1001\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System'].DisableTaskMgr, '1');
  assert.equal(keys['HKU\\S-1-5-21-1-2-3-1001\\Software\\Policies\\Microsoft\\Windows\\System'].DisableCMD, '1');
  assert.ok(Object.values(keys['HKU\\S-1-5-21-1-2-3-1001\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer\\DisallowRun']).includes('powershell.exe'));
  assert.equal(await boot.applyPatronPolicies('S-1-5-18'), false, 'never the SYSTEM account');

  // Task Manager allowed (dashboard setting): DisableTaskMgr = 0 and taskmgr.exe no longer in the blocked list.
  const sys = 'HKU\\S-1-5-21-1-2-3-1001\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System';
  const list = 'HKU\\S-1-5-21-1-2-3-1001\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer\\DisallowRun';
  assert.ok(Object.values(keys[list]).includes('taskmgr.exe'));
  await boot.applyPatronPolicies('S-1-5-21-1-2-3-1001', { taskManager: true });
  assert.equal(w.reg[sys].DisableTaskMgr, '0');
  assert.ok(!Object.values(w.reg[list]).includes('taskmgr.exe'), 'old list entries are removed');
  assert.ok(Object.values(w.reg[list]).includes('cmd.exe'), 'the rest stays blocked');
  assert.equal(w.reg[sys].DisableRegistryTools, '1');
  // And back off again.
  await boot.applyPatronPolicies('S-1-5-21-1-2-3-1001', { taskManager: false });
  assert.equal(w.reg[sys].DisableTaskMgr, '1');
  assert.ok(Object.values(w.reg[list]).includes('taskmgr.exe'));
});

test('low security: the strict restrictions are cleared, but the Store stays blocked', async () => {
  const w = fakeWindows();
  const boot = createBootstrap({ run: w.run, log: quiet, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-boot-')) });
  await boot.applyPatronPolicies('S-1-5-21-1-2-3-1001', { securityLevel: 'high' });
  const sys = 'HKU\\S-1-5-21-1-2-3-1001\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System';
  const exp = 'HKU\\S-1-5-21-1-2-3-1001\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer';
  const list = exp + '\\DisallowRun';
  assert.equal(w.reg[sys].DisableTaskMgr, '1');
  await boot.applyPatronPolicies('S-1-5-21-1-2-3-1001', { securityLevel: 'low' });
  assert.equal(w.reg[sys].DisableTaskMgr, '0', 'Task Manager allowed');
  assert.equal(w.reg[exp].NoControlPanel, '0', 'Settings/Control Panel allowed');
  assert.equal(w.reg[exp].NoClose, '0', 'shutdown allowed');
  assert.equal(w.reg[exp].RemoveWindowsStore, '1', 'still cannot install Store apps');
  assert.deepEqual(Object.values(w.reg[list] || {}), [], 'no programs blocked in low security');
});


test('no enrollment code: the PC registers itself, waits, and picks up its token once approved', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-boot-'));
  const w = fakeWindows({ gpo: { ServerUrl: 'https://pc.example.org' } });
  let approved = false; const calls = [];
  const post = async (url, body) => {
    calls.push(url);
    if (url.endsWith('/api/devices/register')) return { status: 200, body: { requestToken: 'lpr_abc', status: 'pending' } };
    if (url.endsWith('/register/status')) return approved ? { status: 200, body: { status: 'approved', deviceToken: 'lpc_new', pcId: 'PC-012', number: 12, name: 'A-12' } } : { status: 200, body: { status: 'pending' } };
    return { status: 404, body: {} };
  };
  const boot = createBootstrap({ run: w.run, post, log: quiet, dataDir, hostname: () => 'LIB-PC-012' });
  let r = await boot.apply();
  assert.equal(r.configured, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'secrets.json'), 'utf8')).requestToken, 'lpr_abc');
  r = await boot.apply(); // still waiting
  assert.equal(r.configured, false);
  approved = true;
  r = await boot.apply();
  assert.equal(r.configured, true);
  const secrets = JSON.parse(fs.readFileSync(path.join(dataDir, 'secrets.json'), 'utf8'));
  assert.equal(secrets.deviceToken, 'lpc_new');
  assert.equal(secrets.requestToken, undefined);
  const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  assert.equal(cfg.pcName, 'A-12');
  assert.equal(calls.filter((u) => u.endsWith('/api/devices/register')).length, 1, 'registered once');
});

test('setup QR: the waiting PC keeps its QR and code, and is signed in to the (locked) patron screen meanwhile', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-boot-'));
  const w = fakeWindows({ gpo: { ServerUrl: 'https://pc.example.org' } });
  let approved = false;
  const post = async (url) => {
    if (url.endsWith('/api/devices/register')) return { status: 200, body: { requestToken: 'lpr_x', status: 'pending', setupCode: 'K7M-Q3R', setupUrl: 'https://pc.example.org/setup/K7M-Q3R', qrSvg: '<svg/>' } };
    if (url.endsWith('/register/status')) return approved ? { status: 200, body: { status: 'approved', deviceToken: 'lpc_y', pcId: 'PC-020', number: 20, name: 'A03-L' } } : { status: 200, body: { status: 'pending', setupCode: 'K7M-Q3R', setupUrl: 'https://pc.example.org/setup/K7M-Q3R', qrSvg: '<svg/>' } };
    return { status: 404, body: {} };
  };
  const boot = createBootstrap({ run: w.run, post, log: quiet, dataDir, hostname: () => 'DESKTOP-ABC' });
  let r = await boot.apply();
  assert.equal(r.configured, false);
  assert.deepEqual(r.setup, { code: 'K7M-Q3R', url: 'https://pc.example.org/setup/K7M-Q3R', qrSvg: '<svg/>' });
  const winlogon = Object.entries(w.reg).find(([k]) => /Winlogon$/i.test(k));
  assert.equal(winlogon && String(winlogon[1].AutoAdminLogon), '1', 'patron signed in so the lock screen can show the QR');
  r = await boot.apply();
  assert.equal(r.setup.code, 'K7M-Q3R');
  approved = true;
  r = await boot.apply();
  assert.equal(r.configured, true);
  assert.equal(r.setup, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).pcName, 'A03-L');
});

test('uninstall lock: the Windows uninstall button is disabled only once the PC is linked', async () => {
  const w = fakeWindows();
  const boot = createBootstrap({ run: w.run, log: quiet, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-boot-')) });
  // Linked: NoRemove / NoModify are set to 1 on the product's uninstall key.
  await boot.setUninstallLock(true);
  const onCall = w.calls.find(([f, a]) => f === 'powershell.exe' && /NoRemove/.test(a.join(' ')));
  assert.ok(onCall, 'runs a powershell command touching NoRemove');
  assert.match(onCall[1].join(' '), /NoRemove .*-Value 1/);
  assert.match(onCall[1].join(' '), /NoModify .*-Value 1/);
  assert.match(onCall[1].join(' '), /DisplayName -eq 'Library PC'/);
  // Not linked: the button is left enabled (values set to 0).
  await boot.setUninstallLock(false);
  const offCall = w.calls.reverse().find(([f, a]) => f === 'powershell.exe' && /NoRemove/.test(a.join(' ')));
  assert.match(offCall[1].join(' '), /NoRemove .*-Value 0/);
});

test('ForceAutoLogon: off by default so a manual sign-out shows the account list; the app can turn it on for its own log-off', async () => {
  const w = fakeWindows();
  const boot = createBootstrap({ run: w.run, log: quiet, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-boot-')) });
  await boot.setForceAutoLogon(true);
  const key = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon';
  assert.equal(w.reg[key].ForceAutoLogon, '1');
  await boot.setForceAutoLogon(false);
  assert.equal(w.reg[key].ForceAutoLogon, '0');
});

test('an already signed-in PC from an older install: sign-out is no longer forced back to the guest', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-boot-'));
  fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'state', 'patron-nopassword'), '1'); // the guest is already set up
  const w = fakeWindows({ winlogon: { AutoAdminLogon: '1', DefaultUserName: 'Patron', ForceAutoLogon: '1' } });
  const boot = createBootstrap({ run: w.run, log: quiet, dataDir });
  await boot.ensurePatronSignIn('Patron', true);
  const key = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon';
  assert.equal(w.reg[key].ForceAutoLogon, '0');
  assert.equal(w.reg[key].AutoAdminLogon, '1', 'automatic sign-in at start-up stays on');
});
