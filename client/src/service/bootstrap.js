'use strict';
/**
 * Unattended setup, run by the SYSTEM agent at every start – this is what makes "install the MSI on
 * 200 PCs" enough. Deployment settings come from the registry:
 *   HKLM\SOFTWARE\Policies\LibraryPC   – Group Policy (ADMX template in client/installer/admx); wins
 *   HKLM\SOFTWARE\LibraryPC            – MSI properties (msiexec … SERVERURL=… ENROLLMENTCODE=…)
 * Values: ServerUrl, EnrollmentCode, PcNumber, PatronAccount, StaffPasswordHash, CaFile,
 *         ManagePatronAccount (1/0, default 1), ApplyPatronPolicies (1/0, default 1)
 *
 * Steps (all idempotent):
 *   1. %ProgramData%\LibraryPC with safe permissions; config.json from the deployment settings.
 *   2. No device token yet + an enrollment code -> enroll this PC (number from PcNumber or the computer
 *      name) and store the token in secrets.json (SYSTEM/Administrators only). The MSI copy of the code
 *      is deleted afterwards.
 *      No code -> the PC registers itself and waits; staff approve it in the dashboard (PCs > New PCs),
 *      giving it a name and zone, and the PC picks up its own device token within a minute.
 *   3. Patron account (standard user) + automatic sign-in – only once the PC is enrolled, so an
 *      unconfigured PC stays at the Windows sign-in screen instead of showing an open desktop.
 *   4. applyPatronPolicies(sid): the account restrictions, written into the patron's registry hive at
 *      every sign-in (works for local accounts, which domain Group Policy user settings don't reach).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const POLICY_KEY = 'HKLM\\SOFTWARE\\Policies\\LibraryPC';
const MSI_KEY = 'HKLM\\SOFTWARE\\LibraryPC';
const WINLOGON = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon';

// Restrictions for the patron account (same list as deploy/setup-pc.ps1 and the setup guide).
const PATRON_POLICIES = [
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\System', 'DisableTaskMgr', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\System', 'DisableLockWorkstation', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\System', 'DisableChangePassword', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\System', 'DisableRegistryTools', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoLogoff', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoControlPanel', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoRun', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoWinKeys', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoClose', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoDriveTypeAutoRun', 255],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'DisallowRun', 1],
  ['Policies\\Microsoft\\Windows\\System', 'DisableCMD', 1],
];
const DISALLOW_RUN = ['powershell.exe', 'powershell_ise.exe', 'pwsh.exe', 'cmd.exe', 'wt.exe', 'regedit.exe', 'regedt32.exe', 'mmc.exe',
  'taskmgr.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe', 'msconfig.exe', 'control.exe'];

function defaultRun(file, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 60_000, ...opts }, (err, stdout, stderr) =>
      resolve({ ok: !err, code: err ? err.code : 0, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}

/** Parse `reg query KEY` output into { name: value } (REG_DWORD -> number). */
function parseReg(stdout) {
  const out = {};
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^\s{2,}(\S+)\s+(REG_\w+)\s+(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2] === 'REG_DWORD' ? parseInt(m[3], 16) : m[3].trim();
  }
  return out;
}

function postJson(url, body, { ca } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? require('https') : require('http');
    const data = Buffer.from(JSON.stringify(body));
    const req = mod.request(u, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length }, timeout: 20_000, ...(ca ? { ca } : {}) }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => { let json = {}; try { json = JSON.parse(buf); } catch { /* ignore */ } resolve({ status: res.statusCode, body: json }); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(data);
  });
}

function createBootstrap({ run = defaultRun, post = postJson, log = console, dataDir = path.join(process.env.ProgramData || 'C:\\ProgramData', 'LibraryPC'), hostname = os.hostname } = {}) {
  const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } };
  const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));

  async function deploySettings() {
    const msi = parseReg((await run('reg.exe', ['query', MSI_KEY])).stdout);
    const gpo = parseReg((await run('reg.exe', ['query', POLICY_KEY])).stdout);
    return { ...msi, ...gpo, _sources: { msi: Object.keys(msi).length > 0, gpo: Object.keys(gpo).length > 0 } };
  }

  async function secureDirs() {
    const state = path.join(dataDir, 'state');
    const logs = path.join(dataDir, 'logs');
    const fresh = !fs.existsSync(dataDir);
    for (const d of [dataDir, state, logs]) fs.mkdirSync(d, { recursive: true });
    if (fresh || !fs.existsSync(path.join(dataDir, '.acl'))) {
      // Folder: SYSTEM + Administrators full, Users read (config.json). state\, logs\, secrets.json: SYSTEM + Administrators only.
      await run('icacls.exe', [dataDir, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-32-545:(OI)(CI)RX']);
      for (const d of [state, logs]) await run('icacls.exe', [d, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F']);
      fs.writeFileSync(path.join(dataDir, '.acl'), '1');
    }
  }

  async function writeSecrets(secrets) {
    const f = path.join(dataDir, 'secrets.json');
    writeJson(f, secrets);
    await run('icacls.exe', [f, '/inheritance:r', '/grant:r', '*S-1-5-18:F', '*S-1-5-32-544:F']);
  }

  /** Returns { configured, enrolled, settings } – configured = config.json + device token present. */
  async function apply() {
    if (process.platform !== 'win32' && run === defaultRun) return { configured: false, reason: 'not Windows' };
    const s = await deploySettings();
    await secureDirs();
    const cfgFile = path.join(dataDir, 'config.json');
    const cfg = readJson(cfgFile) || {};
    let changed = false;
    const set = (k, v) => { if (v !== undefined && v !== '' && cfg[k] !== v) { cfg[k] = v; changed = true; } };
    set('serverUrl', s.ServerUrl);
    set('patronAccount', s.PatronAccount || cfg.patronAccount || 'Patron');
    if (s.PcNumber) set('pcNumber', Number(s.PcNumber));
    if (s.CaFile) set('caFile', s.CaFile);
    if (s.ServerUrl || !cfg.mode) set('mode', 'service');
    if (!cfg.wipe) { cfg.wipe = { enabled: true }; changed = true; }
    if (!cfg.endAction) set('endAction', 'logoff');
    if (changed) writeJson(cfgFile, cfg);

    const secrets = readJson(path.join(dataDir, 'secrets.json')) || {};
    let secretsChanged = false;
    if (s.StaffPasswordHash && secrets.staffPasswordHash !== s.StaffPasswordHash) { secrets.staffPasswordHash = s.StaffPasswordHash; secretsChanged = true; }

    // Enroll when there is no token yet.
    if (!secrets.deviceToken && s.EnrollmentCode && cfg.serverUrl) {
      let number = cfg.pcNumber;
      if (!number) { const m = hostname().match(/(\d+)\s*$/); if (m) number = parseInt(m[1], 10); }
      if (!number) {
        log.warn('[bootstrap] cannot enroll: no PcNumber setting and the computer name does not end in a number');
      } else if (!/^https:\/\//.test(cfg.serverUrl) && !cfg.devMode) {
        log.warn('[bootstrap] cannot enroll: ServerUrl must start with https://');
      } else {
        try {
          const ca = cfg.caFile ? fs.readFileSync(cfg.caFile) : undefined;
          const r = await post(`${cfg.serverUrl.replace(/\/+$/, '')}/api/devices/enroll`, { code: s.EnrollmentCode, pcNumber: number, pcName: `PC ${number}` }, { ca });
          if (r.status === 200 && r.body.deviceToken) {
            secrets.deviceToken = r.body.deviceToken;
            secretsChanged = true;
            if (cfg.pcId !== r.body.pcId || cfg.pcNumber !== r.body.number) { cfg.pcId = r.body.pcId; cfg.pcNumber = r.body.number; writeJson(cfgFile, cfg); }
            log.info(`[bootstrap] enrolled as ${r.body.pcId}`);
            await run('reg.exe', ['delete', MSI_KEY, '/v', 'EnrollmentCode', '/f']); // the MSI copy is no longer needed
          } else {
            log.warn(`[bootstrap] enrollment refused (${r.status}): ${r.body.message || ''}`);
          }
        } catch (e) {
          log.warn(`[bootstrap] enrollment failed: ${e.message}`);
        }
      }
    }
    // No code: register and wait for staff – they scan the setup QR on the screen (or approve in PCs > New PCs).
    let offline = false;
    if (!secrets.deviceToken && !s.EnrollmentCode && cfg.serverUrl && (/^https:\/\//.test(cfg.serverUrl) || cfg.devMode)) {
      const base = cfg.serverUrl.replace(/\/+$/, '');
      const ca = cfg.caFile ? (() => { try { return fs.readFileSync(cfg.caFile); } catch { return undefined; } })() : undefined;
      const recentlyRejected = secrets.requestRejectedAt && Date.now() - secrets.requestRejectedAt < 3600_000;
      try {
        if (!secrets.requestToken && !recentlyRejected) {
          let number = cfg.pcNumber;
          if (!number) { const m = hostname().match(/(\d+)\s*$/); if (m) number = parseInt(m[1], 10); }
          const r = await post(`${base}/api/devices/register`, { hostname: hostname(), pcNumber: number || null }, { ca });
          if (r.status === 200 && r.body.requestToken) {
            secrets.requestToken = r.body.requestToken;
            // QR code + short code shown on the lock screen: staff scan it and tap the PC's place on the map.
            if (r.body.setupCode) secrets.setup = { code: r.body.setupCode, url: r.body.setupUrl, qrSvg: r.body.qrSvg || null };
            secretsChanged = true;
            log.info(`[bootstrap] registered – waiting for staff (setup code ${r.body.setupCode || '–'}; or PCs > New PCs in the dashboard)`);
          } else log.warn(`[bootstrap] registration refused (${r.status}): ${r.body.message || ''}`);
        } else if (secrets.requestToken) {
          const r = await post(`${base}/api/devices/register/status`, { requestToken: secrets.requestToken }, { ca });
          const st = r.body.status;
          if (st === 'approved' && r.body.deviceToken) {
            secrets.deviceToken = r.body.deviceToken;
            delete secrets.requestToken; delete secrets.requestRejectedAt; delete secrets.setup;
            secretsChanged = true;
            cfg.pcId = r.body.pcId; cfg.pcNumber = r.body.number; if (r.body.name) cfg.pcName = r.body.name;
            writeJson(cfgFile, cfg);
            log.info(`[bootstrap] approved by staff as ${r.body.name || r.body.pcId}`);
          } else if (st === 'rejected' || st === 'unknown') {
            delete secrets.requestToken; delete secrets.setup; secrets.requestRejectedAt = Date.now(); secretsChanged = true;
            log.warn('[bootstrap] registration was rejected or expired – asking again in an hour');
          } else if (r.body.setupCode && (!secrets.setup || secrets.setup.code !== r.body.setupCode)) {
            secrets.setup = { code: r.body.setupCode, url: r.body.setupUrl, qrSvg: r.body.qrSvg || null }; secretsChanged = true;
          }
        }
      } catch (e) {
        offline = true;
        log.warn(`[bootstrap] registration failed: ${e.message}`);
      }
    }
    if (secretsChanged) await writeSecrets(secrets);

    const enrolled = !!secrets.deviceToken;
    const configured = enrolled && !!cfg.serverUrl;
    // Waiting to be placed by staff: the service shows the setup QR on the (locked) lock screen.
    const setup = !enrolled && secrets.requestToken && secrets.setup ? secrets.setup : null;
    const manage = s.ManagePatronAccount === undefined ? true : Number(s.ManagePatronAccount) !== 0;
    // Automatic patron sign-in also while waiting for setup: the lock screen covers everything and the
    // service logs the patron off if it can't keep the lock screen running.
    if (manage) await ensurePatronSignIn(cfg.patronAccount || 'Patron', configured || !!setup);
    // The staff admin account, created once the PC is set up. Its password is then managed by the service.
    if (manage && configured) await ensureAdminAccount(cfg.adminAccount || 'LibraryAdmin');
    return { configured, enrolled, settings: s, setup, rejected: !enrolled && !secrets.requestToken && !!secrets.requestRejectedAt, online: !offline };
  }

  /**
   * Patron account + automatic sign-in. While the PC is not configured, automatic sign-in is turned
   * off, so nobody gets an unlocked desktop.
   */
  /**
   * The staff admin account (LibraryAdmin by default): a local administrator, created if it is missing. Its password
   * is set here to a random value and then managed by the service (AccountWatcher sends the real one to the server).
   * An existing account is never reset.
   */
  async function ensureAdminAccount(account) {
    if (!/^[A-Za-z0-9._-]{1,20}$/.test(account)) { log.warn(`[bootstrap] invalid admin account name "${account}"`); return false; }
    // Upper case, lower case, a digit and a symbol are always present, which Windows requires.
    const password = `Lib-Aa1-${crypto.randomBytes(12).toString('base64url')}`;
    const ps = `
      $ErrorActionPreference = 'Stop'
      $name = $env:LPC_ADMIN
      if (-not (Get-LocalUser -Name $name -ErrorAction SilentlyContinue)) {
        $pw = ConvertTo-SecureString $env:LPC_ADMIN_PW -AsPlainText -Force
        New-LocalUser -Name $name -Password $pw -FullName 'Library Admin' -Description 'Library PC staff account' -PasswordNeverExpires | Out-Null
      }
      $admins = Get-LocalGroup -SID 'S-1-5-32-544'
      if (-not (Get-LocalGroupMember -Group $admins -Member $name -ErrorAction SilentlyContinue)) { Add-LocalGroupMember -Group $admins -Member $name }`;
    const env = { ...process.env, LPC_ADMIN: account, LPC_ADMIN_PW: password };
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { env });
    if (!r.ok) { log.warn(`[bootstrap] admin account setup failed: ${r.stderr.trim()}`); return false; }
    log.info(`[bootstrap] admin account "${account}" ready (administrator; password managed by the service)`);
    return true;
  }

  async function ensurePatronSignIn(account, enable) {
    const wl = parseReg((await run('reg.exe', ['query', WINLOGON])).stdout);
    // The guest (patron) account has NO password (v2 marker); older installs had a random one and are converted once.
    const blankMarker = path.join(dataDir, 'state', 'patron-nopassword');
    const active = String(wl.AutoAdminLogon) === '1' && String(wl.DefaultUserName || '').toLowerCase() === account.toLowerCase() && fs.existsSync(blankMarker);
    if (!enable) {
      if (String(wl.AutoAdminLogon) === '1' && String(wl.DefaultUserName || '').toLowerCase() === account.toLowerCase()) {
        await run('reg.exe', ['add', WINLOGON, '/v', 'AutoAdminLogon', '/t', 'REG_SZ', '/d', '0', '/f']);
        log.warn('[bootstrap] PC not configured – automatic patron sign-in turned off');
      }
      return;
    }
    if (active) return;
    if (!/^[A-Za-z0-9._-]{1,20}$/.test(account)) { log.warn(`[bootstrap] invalid patron account name "${account}"`); return; }
    // No password: patrons never type one, and Windows only allows blank-password accounts at the PC itself
    // (not over the network). The account may not change its own password; any other change is undone by the service.
    const ps = `
      $ErrorActionPreference = 'Stop'
      $name = $env:LPC_ACCOUNT
      if (-not (Get-LocalUser -Name $name -ErrorAction SilentlyContinue)) {
        New-LocalUser -Name $name -NoPassword -FullName 'Library Guest' -Description 'Public PC account (Library PC) - no password' -UserMayNotChangePassword | Out-Null
      }
      ([ADSI]"WinNT://./$name,user").SetPassword('')
      Set-LocalUser -Name $name -PasswordNeverExpires $true -UserMayChangePassword $false`;
    const psGroups = `
      $ErrorActionPreference = 'Stop'
      $name = $env:LPC_ACCOUNT
      $users = Get-LocalGroup -SID 'S-1-5-32-545'; $admins = Get-LocalGroup -SID 'S-1-5-32-544'
      if (-not (Get-LocalGroupMember -Group $users -Member $name -ErrorAction SilentlyContinue)) { Add-LocalGroupMember -Group $users -Member $name }
      if (Get-LocalGroupMember -Group $admins -Member $name -ErrorAction SilentlyContinue) { Remove-LocalGroupMember -Group $admins -Member $name }`;
    const env = { ...process.env, LPC_ACCOUNT: account };
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { env });
    if (!r.ok) { log.warn(`[bootstrap] patron account setup failed: ${r.stderr.trim()}`); return; }
    const g = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psGroups], { env });
    if (!g.ok) log.warn(`[bootstrap] patron account groups: ${g.stderr.trim()}`);
    // No automatic sign-in: the PC waits at the Windows sign-in screen, and the guest account is used only when someone picks it.
    for (const [name, value] of [['AutoAdminLogon', '0'], ['DefaultUserName', account], ['DefaultDomainName', '.'], ['ForceAutoLogon', '0']]) {
      await run('reg.exe', ['add', WINLOGON, '/v', name, '/t', 'REG_SZ', '/d', value, '/f']);
    }
    // Empty password for the automatic sign-in (reg.exe can't write an empty string with /d "", so via PowerShell).
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Set-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon' -Name DefaultPassword -Value '' -Type String`]);
    await run('reg.exe', ['add', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System', '/v', 'HideFastUserSwitching', '/t', 'REG_DWORD', '/d', '1', '/f']);
    try { fs.mkdirSync(path.dirname(blankMarker), { recursive: true }); fs.writeFileSync(blankMarker, '1'); } catch { /* next time */ }
    log.info(`[bootstrap] guest account "${account}" ready: no password, automatic sign-in`);
  }

  /** Remove a password someone put on the guest account (the service undoes it at once). */
  async function clearPatronPassword(account) {
    if (!/^[A-Za-z0-9._-]{1,20}$/.test(account)) return false;
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '([ADSI]"WinNT://./$env:LPC_ACCOUNT,user").SetPassword(\'\')'], { env: { ...process.env, LPC_ACCOUNT: account } });
    return r.ok;
  }

  /**
   * Write the patron restrictions into the signed-in patron's hive (HKU\<SID>).
   * taskManager: true lets the patron open Task Manager; the service protects the Library PC processes,
   * so "End task" on them is refused.
   */
  async function applyPatronPolicies(sid, { taskManager = false, securityLevel = 'high' } = {}) {
    if (!/^S-1-5-21-[\d-]+$/.test(String(sid))) return false;
    const root = `HKU\\${sid}\\Software`;
    for (const [key, name, value] of patronPolicies({ taskManager, securityLevel })) {
      await run('reg.exe', ['add', `${root}\\${key}`, '/v', name, '/t', 'REG_DWORD', '/d', String(value), '/f']);
    }
    const listKey = `${root}\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer\\DisallowRun`;
    await run('reg.exe', ['delete', listKey, '/f']); // start the list fresh (an older list may still name taskmgr.exe)
    const list = disallowRun({ taskManager, securityLevel });
    for (let i = 0; i < list.length; i++) {
      await run('reg.exe', ['add', listKey, '/v', String(i + 1), '/t', 'REG_SZ', '/d', list[i], '/f']);
    }
    return true;
  }

  /** Turn the guest auto-sign-in on or off (used when staff switch to the admin account at the PC). */
  async function setAutoLogon(on) {
    const r = await run('reg.exe', ['add', WINLOGON, '/v', 'AutoAdminLogon', '/t', 'REG_SZ', '/d', on ? '1' : '0', '/f']);
    if (!r.ok) log.warn(`[autologon] could not set to ${on ? 'on' : 'off'}: ${r.stderr.trim()}`);
    return r.ok;
  }

  /**
   * Lock or unlock the Windows "Uninstall" button for Library PC. We do NOT bake this into the MSI, so a
   * freshly installed PC can still be removed the normal way (Settings / Control Panel) until staff link it
   * to the dashboard. Once the PC is enrolled, the service sets NoRemove/NoModify so the app can then only be
   * removed the sanctioned ways (dashboard button or the offline uninstall code). msiexec /x still works, so
   * both of those keep working. Found by DisplayName, like the sanctioned uninstall.
   */
  async function setUninstallLock(on) {
    if (process.platform !== 'win32' && run === defaultRun) return false;
    const val = on ? '1' : '0';
    const ps = `$ErrorActionPreference='SilentlyContinue'
      Get-ChildItem 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall' |
        ForEach-Object { $p=$_.PSPath; if ((Get-ItemProperty $p).DisplayName -eq 'Library PC') {
          New-ItemProperty -Path $p -Name NoRemove -PropertyType DWord -Value ${val} -Force | Out-Null
          New-ItemProperty -Path $p -Name NoModify -PropertyType DWord -Value ${val} -Force | Out-Null } }`;
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps]);
    if (!r.ok) log.warn(`[uninstall-lock] could not turn ${on ? 'on' : 'off'}: ${r.stderr.trim()}`);
    else log.info(`[uninstall-lock] Windows uninstall button ${on ? 'disabled (PC is linked)' : 'left enabled (not linked yet)'}`);
    return r.ok;
  }

  return { apply, deploySettings, applyPatronPolicies, ensurePatronSignIn, ensureAdminAccount, clearPatronPassword, setAutoLogon, setUninstallLock };
}

// Always, at any security level: patrons can't install apps from the Microsoft Store (they are non-admins, so
// they can't install other software either), and USB auto-run is off. These never relax.
const BASE_POLICIES = [
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'RemoveWindowsStore', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoDriveTypeAutoRun', 255],
];
/**
 * Patron account restrictions by security level:
 *   high – full lockdown (no Task Manager, Settings, Run, cmd, shutdown…), the default
 *   low  – relaxed: the strict restrictions are cleared, so patrons may use Task Manager, Settings, etc.
 * Both levels still block installing apps and still protect the Library PC app (that protection is separate).
 */
const patronPolicies = ({ taskManager = false, securityLevel = 'high' } = {}) => {
  if (securityLevel === 'low') {
    const cleared = PATRON_POLICIES.filter(([, n]) => n !== 'NoDriveTypeAutoRun').map(([k, n]) => [k, n, 0]);
    return [...BASE_POLICIES, ...cleared];
  }
  const strict = PATRON_POLICIES.map(([k, n, v]) => [k, n, n === 'DisableTaskMgr' && taskManager ? 0 : v]);
  return [...BASE_POLICIES, ...strict];
};
const disallowRun = ({ taskManager = false, securityLevel = 'high' } = {}) => (securityLevel === 'low' ? [] : DISALLOW_RUN.filter((x) => !(taskManager && x === 'taskmgr.exe')));

module.exports = { createBootstrap, parseReg, postJson, PATRON_POLICIES, DISALLOW_RUN, patronPolicies, disallowRun, POLICY_KEY, MSI_KEY };
