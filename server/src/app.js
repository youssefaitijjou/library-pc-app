'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const express = require('express');
const QRCode = require('qrcode');
const { open } = require('./db');
const { Library, AppError } = require('./library');
const { PERMISSIONS, REASONS } = require('./library-staff');
const { createAuth } = require('./auth');
const { createRealtime } = require('./realtime');
const { createPush } = require('./push');

const STATUS = {
  bad_request: 400, bad_code: 400, qr_expired: 400, forbidden: 403, not_found: 404, conflict: 409, pc_busy: 409, wrong_pc: 409,
  other_session: 409, no_reservation: 409, queue_active: 409, extend_denied: 409, pc_offline: 409, full: 503, closed: 403,
  limit: 403, banned: 403, locked: 429, rate_limited: 429,
};

const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Counts failures per key in a fixed window; blocked(key) once max is reached (brute-force protection). */
function failureLimiter({ max, windowMs }) {
  const hits = new Map();
  return {
    blocked(key) { const h = hits.get(key); return !!h && h.reset > Date.now() && h.n >= max; },
    fail(key) {
      const t = Date.now();
      const h = hits.get(key);
      if (!h || h.reset < t) hits.set(key, { n: 1, reset: t + windowMs }); else h.n++;
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.reset < t) hits.delete(k);
    },
  };
}

async function createApp(config, { databaseUrl = config.databaseUrl, now } = {}) {
  const db = await open(databaseUrl);
  const library = await new Library(db, { secret: config.sessionSecret, publicUrl: config.publicUrl, now }).init();
  library.wolDirect = config.wolDirect !== false;
  const auth = createAuth({ config, library, db });
  const push = await createPush({ db, library, config });
  const app = express();
  if (config.trustProxy) app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // HTTPS: directly (TLS server) or via a reverse proxy that sets X-Forwarded-Proto (TRUST_PROXY=1).
  const isSecure = (req) => !!req.socket.encrypted || (config.trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');

  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'same-origin');
    res.set('X-Frame-Options', 'DENY');
    if (config.requireTls) {
      if (!isSecure(req)) {
        if (req.method === 'GET' && !req.path.startsWith('/api/')) return res.redirect(301, `${config.publicUrl}${req.originalUrl}`);
        return res.status(403).json({ error: 'https_required', message: 'HTTPS is required.' });
      }
      res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });
  // Small JSON bodies everywhere, except floor plans and plan images.
  const smallJson = express.json({ limit: '64kb' });
  const bigJson = express.json({ limit: '12mb' });
  const showJson = express.json({ limit: '96mb' }); // show media (audio / video) is uploaded base64
  app.use((req, res, next) => {
    if (/^\/api\/admin\/show\/media/.test(req.path)) return showJson(req, res, next);
    return (/^\/api\/admin\/(layouts|assets)/.test(req.path) ? bigJson : smallJson)(req, res, next);
  });

  const pub = path.join(__dirname, '..', 'public');
  // Revalidate on every load (ETag) so an update reaches phones immediately.
  app.use('/assets', express.static(path.join(pub, 'assets'), { maxAge: 0 }));
  app.use(auth.router);

  const h = (fn) => (req, res, next) => { Promise.resolve().then(() => fn(req, res, next)).catch(next); };
  const actor = (req) => req.user.email;

  // ------------------------------------------------------------ patron pages
  app.get('/', (req, res) => res.sendFile(path.join(pub, 'index.html')));
  app.get('/r', auth.requireUser, (req, res) => res.sendFile(path.join(pub, 'app.html')));
  app.get('/p/:pcId', auth.requireUser, (req, res) => res.sendFile(path.join(pub, 'app.html')));
  app.get('/kiosk', (req, res) => res.sendFile(path.join(pub, 'kiosk.html')));

  // Public install page for library staff: download the PC installer (it is useless without staff approval
  // or an enrollment code, so it can be public). Can be turned off in Settings.
  const { latestInstaller, NAME_RE } = require('./installer');
  const downloadsDir = () => library.downloadsDir || config.downloadsDir;
  const installOn = (req, res, next) => (library.settings().installPage ? next() : res.status(404).send('Not found'));
  // Keep the newest installer info on the library so PCs can update themselves (sent in their state).
  async function refreshLatestInstaller() {
    try {
      const i = await latestInstaller(downloadsDir());
      library.latestInstaller = i ? { version: i.version, url: new URL(`/downloads/${i.name}`, config.publicUrl || 'http://localhost').toString(), sha256: i.sha256 } : null;
    } catch { /* keep the last value */ }
  }
  refreshLatestInstaller();
  setInterval(refreshLatestInstaller, 5 * 60_000).unref?.();
  app.get('/install', installOn, (req, res) => res.sendFile(path.join(pub, 'install.html')));
  // One-click install: a small Windows script with this server's address already filled in. Double-click it, accept
  // the administrator prompt once, and it downloads the newest installer, checks it, installs it and reports the result.
  app.get('/install/setup.cmd', installOn, h(async (req, res) => {
    const i = await latestInstaller(downloadsDir());
    if (!i) return res.status(404).type('text/plain').send('The installer is not on the server yet. Ask your administrator.');
    const server = String(library.publicUrl || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    // The script is cmd text: only accept a plain web address so nothing can be injected into it.
    if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(server)) return res.status(500).type('text/plain').send('This server address cannot be used for the one-click installer. Ask your administrator.');
    const script = [
      '@echo off',
      'setlocal',
      'title code212 Computers - installer',
      'net session >nul 2>&1',
      'if %errorlevel% neq 0 (',
      '  echo Asking Windows for administrator permission...',
      '  powershell -NoProfile -Command "Start-Process -FilePath \'%~f0\' -Verb RunAs"',
      '  exit /b',
      ')',
      `set "SERVER=${server}"`,
      `set "MSI=%TEMP%\\code212-${i.version}.msi"`,
      `set "SHA=${i.sha256}"`,
      'echo.',
      `echo Installing code212 Computers ${i.version} for this server:`,
      'echo   %SERVER%',
      'echo.',
      'echo [1/3] Downloading the installer...',
      `curl.exe -L -f -sS -o "%MSI%" "%SERVER%/downloads/${i.name}"`,
      'if errorlevel 1 goto failed',
      'echo [2/3] Checking the download...',
      'for /f %%h in (\'powershell -NoProfile -Command "(Get-FileHash -Algorithm SHA256 \'%MSI%\').Hash"\') do set "GOT=%%h"',
      'if /i not "%GOT%"=="%SHA%" (',
      '  echo The download does not match the server. Try again, or ask your administrator.',
      '  goto failed',
      ')',
      'echo [3/3] Installing (this takes about a minute)...',
      'msiexec /i "%MSI%" /qb /L*v "%TEMP%\\code212-install.log" SERVERURL=%SERVER%',
      'if errorlevel 1 (',
      '  echo The installation did not finish. The log is at %TEMP%\\code212-install.log',
      '  goto failed',
      ')',
      'echo.',
      'echo Done. The computer now waits for library staff to approve it.',
      'pause',
      'exit /b 0',
      ':failed',
      'echo.',
      'echo Installation failed.',
      'pause',
      'exit /b 1',
      '',
    ].join('\r\n');
    res.set('Content-Type', 'application/octet-stream');
    res.set('Content-Disposition', 'attachment; filename="Install code212 Computers.cmd"');
    res.set('Cache-Control', 'no-store');
    res.send(script);
  }));
  app.get('/api/public/installer', installOn, h(async (req, res) => {
    const i = await latestInstaller(downloadsDir());
    res.json({
      available: !!i, serverUrl: config.publicUrl, libraryName: config.libraryName,
      ...(i ? { file: i.name, version: i.version, size: i.size, updatedAt: i.updatedAt, sha256: i.sha256, url: `/downloads/${i.name}` } : {}),
    });
  }));
  // The installer download is available for the public install page and for PCs' automatic updates.
  const downloadOn = (req, res, next) => (library.settings().installPage || library.settings().autoUpdate ? next() : res.status(404).send('Not found'));
  app.get('/downloads/:file', downloadOn, h(async (req, res) => {
    const name = String(req.params.file);
    if (!NAME_RE.test(name)) return res.status(404).send('Not found');
    const file = path.join(downloadsDir(), name);
    if (!fs.existsSync(file)) return res.status(404).send('Not found');
    res.set('Content-Type', 'application/x-msi');
    res.set('X-Content-Type-Options', 'nosniff');
    res.download(file, name);
  }));
  // Privacy notice, always showing the retention period currently set in the dashboard.
  app.get('/privacy', (req, res) => {
    const s = library.settings();
    const days = s.historyDays;
    const html = fs.readFileSync(path.join(pub, 'privacy.html'), 'utf8')
      .replaceAll('{{LIBRARY}}', escHtml(config.libraryName))
      .replaceAll('{{CONTACT}}', escHtml(config.privacyContact))
      .replaceAll('{{RETENTION}}', days ? `${days} days` : 'until staff delete it (no automatic deletion is set)')
      .replaceAll('{{UPDATED}}', escHtml(config.privacyUpdated))
      // Apps + website names: the notice always matches the setting in the dashboard.
      .replaceAll('{{ACTIVITY_SHORT}}', s.activityTracking
        ? `<li>While you use a computer we record the <strong>names of the programs</strong> you use and the <strong>names of the websites</strong> you visit (for example wikipedia.org), deleted after <strong>${s.activityDays} days</strong>. Nothing else of what you do is kept, and everything you save on the computer is <strong>erased</strong> when your session ends.</li>`
        : '<li>We do <strong>not</strong> see or keep what you do on the computer. Everything you save on it is <strong>erased</strong> when your session ends.</li>')
      .replaceAll('{{ACTIVITY_ROW}}', s.activityTracking
        ? `<tr><td>Names of the programs you use (and how long each was in front) and names of the websites you visit, during your session – <strong>not</strong> full web addresses, page titles, what you type, or your files</td><td>To keep the computers safe and used as the library rules allow, and to look into problems or misuse. Only library staff can see it, and every look is logged.</td><td>${s.activityDays} days, then deleted automatically; also deleted when you delete your account</td></tr>`
        : '')
      .replaceAll('{{ACTIVITY_NOT}}', s.activityTracking
        ? '<li>What you type, the content of documents, messages or files, full web addresses or page titles. The computers do not record your screen or keystrokes.</li>'
        : '<li>What you do on the computer: websites, documents, messages or files. The computers do not record your screen or keystrokes.</li>')
      // Live screen view: the notice always matches the "Live screen view" setting in the dashboard.
      .replaceAll('{{REMOTE_HELP}}', {
        ask: '<li><strong>Help from staff:</strong> library staff can look at a computer\'s screen live, and use its mouse and keyboard, to help you or to fix the computer. While you are using a computer, we <strong>ask you first</strong> on the screen and you can say no. While staff are connected, a <strong>red bar</strong> at the top of the screen says so, with a Stop button. Nothing is recorded or saved; we only note who looked at which computer and when.</li>',
        notify: '<li><strong>Help from staff:</strong> library staff can look at a computer\'s screen live, and use its mouse and keyboard, to help you or to fix the computer. While staff are connected, a <strong>red bar</strong> at the top of the screen says so, with a Stop button. Nothing is recorded or saved; we only note who looked at which computer and when.</li>',
        silent: '<li><strong>Help and supervision by staff:</strong> library staff can look at a computer\'s screen live, and use its mouse and keyboard, to help you, to fix the computer or to check the computers are used according to the library rules. This can happen <strong>without a notice on the screen</strong>. Nothing is recorded or saved; we only note who looked at which computer and when.</li>',
        off: '',
      }[s.remoteView] ?? '');
    res.type('html').send(html);
  });
  app.get('/sw.js', (req, res) => res.set('Cache-Control', 'no-cache').sendFile(path.join(pub, 'sw.js')));
  app.get('/manifest.webmanifest', (req, res) => res.type('application/manifest+json').sendFile(path.join(pub, 'manifest.webmanifest')));

  app.get('/qr/entrance.svg', h(async (req, res) => {
    res.type('image/svg+xml').set('Cache-Control', 'public, max-age=3600')
      .send(await QRCode.toString(`${config.publicUrl}/r`, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }));
  }));

  app.get('/api/public/availability', h(async (req, res) => {
    const free = (await library.freeOnlinePcs()).length;
    const total = (await library.listPcs()).filter((p) => !p.disabled).length;
    const hr = library.hours();
    const s = library.settings();
    res.json({
      free, total, waiting: await library.waitingCount(),
      open: hr.open, closedMessage: hr.open ? '' : library.closedMessage(hr), closeAt: hr.closeAt,
      settings: { sessionMinutes: s.sessionMinutes, queueEnabled: s.queueEnabled },
    });
  }));

  // ------------------------------------------------------------ TV display (public, read-only, no personal data)
  // Public TV screens: /display (full map) or /display/<screen> (zones / layout chosen in the dashboard).
  app.get('/tv', (req, res) => res.redirect(301, '/display'));
  app.get(['/display', '/display/:slug'], h(async (req, res) => {
    if (req.params.slug && !(await library.screenBySlug(req.params.slug))) return res.status(404).send('Unknown screen. Create it in the dashboard (Displays tab).');
    res.sendFile(path.join(pub, 'display.html'));
  }));
  app.get('/api/display', h(async (req, res) => res.json(await library.publicDisplay(req.query.screen ? String(req.query.screen) : null))));
  app.get('/api/tv', h(async (req, res) => res.json(await library.tvSnapshot())));
  app.get('/api/map/asset/:id', h(async (req, res) => {
    const a = await library.getAsset(req.params.id);
    if (!a) return res.status(404).end();
    res.type(a.mime).set('Cache-Control', 'public, max-age=31536000, immutable').set('Content-Security-Policy', "default-src 'none'").send(a.data);
  }));
  // Show media (image / audio / video) played on the PCs during a show. Served to the PC lock screens.
  app.get('/api/show/media/:id', h(async (req, res) => {
    const m = await library.getShowMedia(req.params.id);
    if (!m) return res.status(404).end();
    res.type(m.mime).set('Cache-Control', 'public, max-age=86400').set('Accept-Ranges', 'none').send(m.data);
  }));

  // ------------------------------------------------------------ new PCs: self-registration, waiting for approval
  const registerLimit = failureLimiter({ max: 30, windowMs: 10 * 60_000 });
  app.post('/api/devices/register', h(async (req, res) => {
    if (registerLimit.blocked(req.ip)) throw new AppError('rate_limited', 'Too many registrations from this address.');
    registerLimit.fail(req.ip); // every registration counts
    const r = await library.registerDevice({ hostname: req.body.hostname, pcNumber: req.body.pcNumber, ip: req.ip });
    r.qrSvg = await QRCode.toString(r.setupUrl, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }); // shown on the new PC's screen
    res.json(r);
  }));
  app.post('/api/devices/register/status', h(async (req, res) => {
    const r = await library.deviceRequestStatus(req.body.requestToken);
    if (r.status === 'pending' && r.setupUrl) r.qrSvg = await QRCode.toString(r.setupUrl, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.json(r);
  }));

  // Staff scan the QR on a new PC's screen: pick its place on the map (admins only; sign-in first if needed).
  app.get(['/setup', '/setup/:code'], auth.requireAdmin, (req, res) => res.sendFile(path.join(pub, 'setup.html')));

  // ------------------------------------------------------------ PC enrollment (setup-pc.ps1)
  // Wrong codes are limited per IP (10 per 10 min); valid ones aren't, so a whole fleet behind one NAT can enroll.
  const enrollFails = failureLimiter({ max: 10, windowMs: 10 * 60_000 });
  app.post('/api/devices/enroll', h(async (req, res) => {
    if (enrollFails.blocked(req.ip)) throw new AppError('rate_limited', 'Too many wrong enrollment codes. Wait 10 minutes.');
    try {
      const r = await library.enroll(req.body.code, { number: req.body.pcNumber, name: req.body.pcName, location: req.body.location }, req.ip);
      res.json(r); // the device token is returned only here, once
    } catch (e) {
      if (e.code === 'forbidden') enrollFails.fail(req.ip);
      throw e;
    }
  }));

  // ------------------------------------------------------------ patron API
  const me = express.Router();
  me.use(auth.requireUser);
  me.get('/me', h(async (req, res) => {
    const u = req.user;
    res.json({ user: { email: u.email, name: u.name, banned: !!u.banned }, isAdmin: auth.isAdmin(u), pushEnabled: await push.hasSubscription(u.id), ...await library.userStatusView(u.id) });
  }));
  me.post('/reserve', h(async (req, res) => {
    await library.reserve(req.user.id, { source: 'entrance' });
    res.json(await library.userStatusView(req.user.id));
  }));
  me.post('/scan', h(async (req, res) => {
    const pcId = String(req.body.pcId || '');
    // Admin QR: an administrator scanning a PC's lock-screen QR can put it in maintenance mode.
    if (auth.isAdmin(req.user) && req.body.mode !== 'patron') {
      const pc = await library.mustPc(pcId);
      if (!library.verifyQrToken(pcId, req.body.t)) throw new AppError('qr_expired', 'This QR code has expired. Please scan the code on the screen again.');
      if (req.body.mode === 'maintenance') {
        const r = await library.startMaintenance(pcId, { minutes: Number(req.body.minutes) || 30, by: `admin QR (${req.user.email})` }, req.user.email);
        return res.json({ result: 'maintenance_started', pcNumber: pc.number, pcName: pc.name, until: r.until, ...await library.userStatusView(req.user.id) });
      }
      if (req.body.mode === 'admin') {
        const r = await library.goToAdminAccount(pcId, req.user.email);
        return res.json({ ...r, ...await library.userStatusView(req.user.id) });
      }
      return res.json({ result: 'admin_choice', pcId, pcNumber: pc.number, pcName: pc.name, t: req.body.t, ...await library.userStatusView(req.user.id) });
    }
    const r = await library.scanPc(req.user.id, pcId, req.body.t);
    res.json({ ...r, ...await library.userStatusView(req.user.id) });
  }));
  me.post('/me/cancel', h(async (req, res) => { await library.cancelReservationForUser(req.user.id); res.json(await library.userStatusView(req.user.id)); }));
  me.post('/me/end', h(async (req, res) => { await library.endSessionForUser(req.user.id); res.json(await library.userStatusView(req.user.id)); }));
  me.post('/me/extend', h(async (req, res) => {
    const r = await library.extendForUser(req.user.id);
    res.json({ extendedMinutes: r.minutes, ...await library.userStatusView(req.user.id) });
  }));
  // Patron data is deleted by a super admin (Patrons → Delete data), or automatically after the account is unused for the
  // kept period. There is no self-delete button on the phone.
  me.get('/me/map', h(async (req, res) => res.json(await library.userMap(req.user.id))));
  me.post('/me/leave-queue', h(async (req, res) => { await library.leaveQueue(req.user.id); res.json(await library.userStatusView(req.user.id)); }));
  me.get('/push/key', (req, res) => res.json({ publicKey: push.publicKey }));
  me.post('/push/subscribe', h(async (req, res) => {
    try { await push.subscribe(req.user.id, req.body); } catch (e) { throw new AppError('bad_request', e.message); }
    res.json({ ok: true });
  }));
  me.post('/push/unsubscribe', h(async (req, res) => { await push.unsubscribe(req.body.endpoint); res.json({ ok: true }); }));
  app.use('/api', me);

  // ------------------------------------------------------------ admin
  app.use('/admin', auth.requireAdmin, express.static(path.join(pub, 'admin')));

  const admin = express.Router();
  admin.use(auth.requireAdmin);
  // Roles: super admins may do everything; admins only what a super admin allowed (Staff tab). Viewing is open
  // to all staff except the GET routes listed. A change that matches no rule needs a super admin.
  const BULK_PERM = { 'revoke-token': 'pcs.manage', install: 'pcs.manage' };
  const RULES = [
    ['GET', /^\/sessions\/[^/]+\/activity$/, 'activity'],
    ['GET', /^\/pcs\/[^/]+\/admin-password$/, 'passwords'],
    ['GET', /^\/(export\/|history\.csv)/, 'exports'],
    ['GET', /^\/audit$/, 'audit'],
    ['GET', /^\/staff$/, 'superadmin'],
    ['GET', /^\/uninstall-code$/, 'superadmin'],
    ['*', /^\/(uninstall-code|pcs\/[^/]+\/uninstall)$/, 'superadmin'],
    ['*', /^\/access-codes/, 'superadmin'], // the offline guest / admin codes
    ['*', /^\/lock-background/, 'settings'], // lock-screen background image
    ['*', /^\/sessions\/[^/]+$/, 'superadmin'], // edit / delete a history entry (GET activity is caught above)
    ['GET', /^\/(enrollment-codes|setup\/[^/]+)$/, 'pcs.manage'],
    ['GET', /./, null], // everything else: any staff member may look
    ['*', /^\/users\/[^/]+\/report$/, null], // any staff member may write a report
    ['*', /^\/(users\/[^/]+\/(ban|unban)|users\/[^/]+$|staff|reports\/[^/]+\/(block|dismiss))/, 'superadmin'],
    ['PUT', /^\/settings$/, 'settings'],
    ['*', /^\/pcs\/[^/]+\/admin-password\/rotate$/, 'passwords'],
    ['*', /^\/(pcs$|pcs\/(create|count)$|pcs\/[^/]+$|pcs\/[^/]+\/(token|install|devices|devices\/scan|apps\/scan|apps\/remove)$|enrollment-codes|devices\/requests|setup\/)/, 'pcs.manage'],
    ['*', /^\/layouts/, 'map'],
    ['*', /^\/(display-settings|screens|assets)/, 'displays'],
    ['*', /^\/show(\/|$)/, 'shows'], // upload / start / stop a show (GET is caught above: any staff may look)
    ['*', /^\/(users\/[^/]+\/limits|queue\/)/, 'patrons'],
    ['*', /^\/(pcs\/[^/]+\/[a-z-]+(\/end)?|broadcast)$/, 'pcs.control'],
    ['*', /^\/exams/, 'superadmin'], // only super admins create or cancel exams (GET is caught above: any staff may look)
  ];
  function permissionFor(req) {
    if (req.method === 'POST' && req.path === '/bulk') return BULK_PERM[req.body && req.body.action] || 'pcs.control';
    for (const [m, re, perm] of RULES) if ((m === '*' || m === req.method) && re.test(req.path)) return perm;
    return req.method === 'GET' ? null : 'superadmin';
  }
  admin.use((req, res, next) => {
    const perm = permissionFor(req);
    if (!perm || auth.can(req.user, perm)) return next();
    res.status(403).json({ error: 'no_permission', permission: perm, message: perm === 'superadmin' ? 'Only a super admin can do this.' : 'A super admin has not allowed you to do this.' });
  });
  admin.get('/me', (req, res) => {
    const r = auth.roleOf(req.user);
    res.json({ email: req.user.email, name: req.user.name, role: r.role, fixed: !!r.fixed, permissions: r.role === 'superadmin' ? Object.keys(PERMISSIONS) : r.permissions, allPermissions: PERMISSIONS, reasons: REASONS });
  });
  // Staff (super admins only, see the rules above)
  admin.get('/staff', h(async (req, res) => res.json({ fixed: config.adminEmails, staff: await library.staffList() })));
  admin.put('/staff', h(async (req, res) => {
    if (config.adminEmails.includes(String(req.body.email || '').toLowerCase())) throw new AppError('bad_request', 'This super admin is set in the server settings (ADMIN_EMAILS) and can only be changed there.');
    res.json(await library.saveStaff(req.body, actor(req)));
  }));
  admin.delete('/staff/:email', h(async (req, res) => { await library.removeStaff(req.params.email, actor(req)); res.json({ ok: true }); }));
  // Reports about patrons: every staff member may write one; super admins see all and decide.
  admin.get('/reports', h(async (req, res) => res.json({
    super: auth.isSuper(req.user),
    reports: await library.reports({ status: String(req.query.status || ''), userId: req.query.userId || null, author: auth.isSuper(req.user) ? null : req.user.email }),
  })));
  admin.post('/users/:id/report', h(async (req, res) => res.json(await library.createReport(Number(req.params.id), req.body, actor(req)))));
  admin.post('/reports/:id/block', h(async (req, res) => {
    const r = (await library.reports({ limit: 1000 })).find((x) => String(x.id) === String(req.params.id));
    if (!r) throw new AppError('not_found', 'Unknown report');
    await library.blockUser(r.userId, { reason: req.body.reason, text: req.body.note, reportId: r.id }, actor(req));
    res.json({ ok: true });
  }));
  admin.post('/reports/:id/dismiss', h(async (req, res) => { await library.dismissReport(Number(req.params.id), req.body.note, actor(req)); res.json({ ok: true }); }));
  // Exams (super admins). GET is open to any staff so they can see the schedule; the code is shown to super admins only.
  admin.get('/exams', h(async (req, res) => {
    res.json({ exams: await library.allExams({ withCode: auth.isSuper(req.user) }), super: auth.isSuper(req.user) });
  }));
  admin.post('/exams', h(async (req, res) => res.json(await library.createExam(req.body, actor(req)))));
  admin.post('/exams/:id/cancel', h(async (req, res) => { await library.cancelExam(Number(req.params.id), actor(req)); res.json({ ok: true }); }));
  admin.get('/snapshot', h(async (req, res) => res.json(await library.snapshot())));
  admin.get('/settings', (req, res) => res.json(library.settings()));
  admin.put('/settings', h(async (req, res) => res.json(await library.updateSettings(req.body, actor(req)))));

  admin.post('/pcs', h(async (req, res) => {
    let list = req.body.pcs;
    if (!list) {
      const from = parseInt(req.body.from, 10); const to = parseInt(req.body.to, 10);
      const prefix = String(req.body.prefix ?? 'PC-');
      if (!(from > 0 && to >= from && to - from < 1000)) throw new AppError('bad_request', 'Invalid range');
      list = [];
      for (let n = from; n <= to; n++) list.push({ id: `${prefix}${String(n).padStart(3, '0')}`, number: n, name: `PC ${n}`, location: req.body.location || '' });
    }
    for (const p of list) if (!/^[A-Za-z0-9_-]{1,32}$/.test(p.id) || !(p.number > 0)) throw new AppError('bad_request', `Invalid PC ${p.id}`);
    res.json({ added: await library.addPcs(list, actor(req)) });
  }));
  // Number / names / zones of PCs
  admin.post('/pcs/create', h(async (req, res) => res.json({ created: await library.createPcs(req.body, actor(req)) })));
  admin.post('/pcs/count', h(async (req, res) => res.json(await library.setPcCount(req.body.count, req.body, actor(req)))));
  // New PCs waiting for approval
  admin.get('/devices/requests', h(async (req, res) => res.json(await library.deviceRequests())));
  admin.post('/devices/requests/:id/approve', h(async (req, res) => res.json(await library.approveDevice(Number(req.params.id), req.body, actor(req)))));
  admin.get('/setup/:code', h(async (req, res) => res.json(await library.setupInfo(req.params.code))));
  admin.post('/setup/:code/assign', h(async (req, res) => {
    const info = await library.setupInfo(req.params.code);
    const pc = await library.approveDevice(info.request.id, { pcId: String(req.body.pcId || ''), replace: req.body.replace === true }, actor(req));
    res.json({ ok: true, pcId: pc.id, name: pc.name, zone: pc.location || '' });
  }));
  admin.post('/devices/requests/:id/reject', h(async (req, res) => { await library.rejectDevice(Number(req.params.id), actor(req)); res.json({ ok: true }); }));
  // Floor plans
  admin.get('/layouts', h(async (req, res) => res.json(await library.layouts())));
  admin.post('/layouts', h(async (req, res) => res.json(await library.createLayout(req.body.name, req.body.data, actor(req)))));
  admin.get('/layouts/active', h(async (req, res) => res.json(await library.activeLayout())));
  admin.get('/layouts/:id', h(async (req, res) => res.json(await library.getLayout(Number(req.params.id)))));
  admin.put('/layouts/:id', h(async (req, res) => res.json(await library.saveLayout(Number(req.params.id), req.body, actor(req)))));
  admin.delete('/layouts/:id', h(async (req, res) => { await library.deleteLayout(Number(req.params.id), actor(req)); res.json({ ok: true }); }));
  admin.post('/layouts/:id/activate', h(async (req, res) => res.json(await library.activateLayout(Number(req.params.id), actor(req)))));
  admin.post('/layouts/:id/duplicate', h(async (req, res) => res.json(await library.duplicateLayout(Number(req.params.id), req.body.name, actor(req)))));
  // TV screens & display settings
  admin.get('/display-settings', (req, res) => res.json(library.displaySettings()));
  admin.put('/display-settings', h(async (req, res) => res.json(await library.updateDisplaySettings(req.body, actor(req)))));
  admin.get('/screens', h(async (req, res) => res.json(await library.screens())));
  admin.post('/screens', h(async (req, res) => res.json(await library.saveScreen(null, req.body, actor(req)))));
  admin.put('/screens/:id', h(async (req, res) => res.json(await library.saveScreen(Number(req.params.id), req.body, actor(req)))));
  admin.delete('/screens/:id', h(async (req, res) => { await library.deleteScreen(Number(req.params.id), actor(req)); res.json({ ok: true }); }));
  admin.post('/assets', h(async (req, res) => res.json(await library.putAsset(String(req.body.mime || ''), req.body.data, actor(req)))));
  // Show mode: push an image / audio / video to every PC at once, synchronized.
  admin.get('/show', h(async (req, res) => res.json({ state: library.showState(), media: await library.showMediaList() })));
  admin.post('/show/media', h(async (req, res) => res.json(await library.addShowMedia(req.body.kind, req.body.mime, req.body.name, req.body.data, actor(req)))));
  admin.delete('/show/media/:id', h(async (req, res) => res.json(await library.deleteShowMedia(req.params.id, actor(req)))));
  admin.post('/show/start', h(async (req, res) => res.json(await library.startShow(req.body, actor(req)))));
  admin.post('/show/stop', h(async (req, res) => res.json(await library.stopShow(actor(req)))));

  admin.patch('/pcs/:id',h(async (req, res) => { await library.updatePc(req.params.id, req.body, actor(req)); res.json({ ok: true }); }));
  admin.delete('/pcs/:id', h(async (req, res) => { const r = await library.deletePc(req.params.id, actor(req)); res.json({ ok: true, uninstallSent: r.uninstallSent }); }));
  admin.post('/pcs/:id/disable', h(async (req, res) => { await library.setDisabled(req.params.id, true, req.body.reason, actor(req)); res.json({ ok: true }); }));
  admin.post('/pcs/:id/enable', h(async (req, res) => { await library.setDisabled(req.params.id, false, '', actor(req)); res.json({ ok: true }); }));
  // Device tokens: issue a new one (shown once; the old one stops working) or revoke.
  admin.post('/pcs/:id/token', h(async (req, res) => res.json({ deviceToken: await library.issueDeviceToken(req.params.id, actor(req)) })));
  admin.delete('/pcs/:id/token', h(async (req, res) => { await library.revokeDeviceToken(req.params.id, actor(req)); res.json({ ok: true }); }));
  admin.get('/enrollment-codes', h(async (req, res) => res.json(await library.enrollmentCodes())));
  admin.post('/enrollment-codes', h(async (req, res) => res.json(await library.createEnrollmentCode({ hours: req.body.hours, maxUses: req.body.maxUses }, actor(req)))));
  admin.delete('/enrollment-codes/:id', h(async (req, res) => { await library.revokeEnrollmentCode(Number(req.params.id), actor(req)); res.json({ ok: true }); }));
  admin.post('/pcs/:id/message', h(async (req, res) => {
    await library.mustPc(req.params.id);
    const ok = realtime.sendMessage(req.params.id, String(req.body.text || '').trim());
    await library.audit(actor(req), 'pc.message', `${req.params.id}: ${req.body.text}`);
    res.json({ ok });
  }));
  admin.post('/pcs/:id/start', h(async (req, res) => { await library.staffStartSession(req.params.id, req.body.minutes, req.body.label, actor(req)); res.json({ ok: true }); }));
  admin.post('/pcs/:id/end', h(async (req, res) => {
    const s = await library.openSessionForPc(req.params.id);
    if (!s) throw new AppError('not_found', 'No active session');
    await library.endSession(s.id, 'admin', actor(req));
    res.json({ ok: true });
  }));
  admin.post('/pcs/:id/extend', h(async (req, res) => {
    const s = await library.openSessionForPc(req.params.id);
    if (!s) throw new AppError('not_found', 'No active session');
    await library.extendSession(s.id, req.body.minutes, actor(req));
    res.json({ ok: true });
  }));
  admin.post('/pcs/:id/cancel-reservation', h(async (req, res) => {
    const r = await library.pendingReservationForPc(req.params.id);
    if (!r) throw new AppError('not_found', 'No reservation');
    await library.closeReservation(r.id, 'cancelled', actor(req));
    res.json({ ok: true });
  }));
  admin.post('/pcs/:id/maintenance', h(async (req, res) => {
    res.json(await library.startMaintenance(req.params.id, { minutes: Number(req.body.minutes) || 30, install: !!req.body.install, by: `dashboard (${actor(req)})` }, actor(req)));
  }));
  admin.post('/pcs/:id/maintenance/end', h(async (req, res) => { await library.endMaintenance(req.params.id, actor(req)); res.json({ ok: true }); }));
  // Staff open the exam on a reserved PC themselves (no code).
  admin.post('/pcs/:id/exam-open', h(async (req, res) => res.json(await library.staffOpenExam(req.params.id, actor(req)))));
  // Install/software mode: a maintenance window that keeps everything (no wipe) and keeps the apps installed.
  admin.post('/pcs/:id/install', h(async (req, res) => res.json(await library.startMaintenance(req.params.id, { minutes: Number(req.body.minutes) || 60, install: true, by: `install (${actor(req)})` }, actor(req)))));
  // Apps on a PC (guest account): list, refresh, uninstall a removable one.
  admin.get('/pcs/:id/apps', h(async (req, res) => res.json(await library.pcApps(req.params.id))));
  admin.post('/pcs/:id/apps/scan', h(async (req, res) => res.json(await library.requestPcAppScan(req.params.id, actor(req)))));
  admin.post('/pcs/:id/apps/remove', h(async (req, res) => res.json(await library.removePcApp(req.params.id, req.body.name, actor(req)))));
  // Remove the Library PC software from a PC (super admin). Also possible offline with the uninstall code at the PC.
  admin.post('/pcs/:id/uninstall', h(async (req, res) => res.json(await library.removeLibraryPc(req.params.id, actor(req)))));
  admin.get('/uninstall-code', h(async (req, res) => res.json({ code: library.uninstallCode() })));
  admin.put('/uninstall-code', h(async (req, res) => res.json(await library.setUninstallCode(req.body.code, actor(req)))));
  // Offline guest / admin codes typed at the PC's Staff box.
  admin.get('/access-codes', h(async (req, res) => res.json({ guest: library.guestCode(), admin: library.adminCode() })));
  admin.put('/access-codes/:which', h(async (req, res) => res.json(await library.setAccessCode(req.params.which === 'admin' ? 'admin' : 'guest', req.body.code, actor(req)))));
  // Lock-screen background image (shown behind the corner button when a PC is free). Upload via /assets, then set the id.
  admin.get('/lock-background', h(async (req, res) => res.json({ assetId: library.lockBackground(), url: library.lockBackground() ? `/api/map/asset/${library.lockBackground()}` : null })));
  admin.put('/lock-background', h(async (req, res) => res.json(await library.setLockBackground(req.body.assetId, actor(req)))));
  // Edit the history: rename or delete a session (handy for the names people type at the guest code).
  admin.patch('/sessions/:id', h(async (req, res) => res.json(await library.renameSession(req.params.id, req.body.label, actor(req)))));
  admin.delete('/sessions/:id', h(async (req, res) => res.json(await library.deleteSession(req.params.id, actor(req)))));
  admin.post('/broadcast', h(async (req, res) => {
    const text = String(req.body.text || '').trim();
    if (!text) throw new AppError('bad_request', 'Message is empty');
    let n = 0;
    for (const pc of await library.listPcs()) if (realtime.sendMessage(pc.id, text)) n++;
    await library.audit(actor(req), 'pc.broadcast', text);
    res.json({ sent: n });
  }));
  admin.post('/pcs/:id/lock', h(async (req, res) => res.json(await library.lockPc(req.params.id, actor(req)))));
  admin.post('/pcs/:id/restart', h(async (req, res) => res.json(await library.restartPc(req.params.id, actor(req)))));
  admin.post('/pcs/:id/wake', h(async (req, res) => res.json(await library.wakePc(req.params.id, actor(req)))));
  admin.post('/pcs/:id/shutdown', h(async (req, res) => res.json(await library.shutdownPc(req.params.id, actor(req)))));
  admin.post('/pcs/:id/unlock', h(async (req, res) => { await library.unlockPc(req.params.id, { mode: req.body.mode, minutes: req.body.minutes, label: req.body.label }, actor(req)); res.json({ ok: true }); }));
  admin.post('/pcs/:id/devices/scan', h(async (req, res) => res.json(await library.requestDeviceScan(req.params.id, actor(req)))));
  admin.delete('/pcs/:id/devices', h(async (req, res) => { await library.clearDeviceBaseline(req.params.id, actor(req)); res.json({ ok: true }); }));

  // One action on many PCs (selected on the floor map, or all). Each PC reports its own result.
  const BULK = {
    message: async (id, b) => { const ok = realtime.sendMessage(id, String(b.text || '').trim()); if (!ok) throw new AppError('pc_offline', 'offline'); },
    lock: (id, b, who) => library.lockPc(id, who),
    restart: (id, b, who) => library.restartPc(id, who),
    wake: (id, b, who) => library.wakePc(id, who),
    shutdown: (id, b, who) => library.shutdownPc(id, who),
    'unlock-guest': (id, b, who) => library.unlockPc(id, { mode: 'guest', minutes: b.minutes, label: b.label }, who),
    'devices-scan': (id, b, who) => library.requestDeviceScan(id, who),
    maintenance: (id, b, who) => library.startMaintenance(id, { minutes: Number(b.minutes) || 30, by: `dashboard (${who})` }, who),
    install: (id, b, who) => library.startMaintenance(id, { minutes: Number(b.minutes) || 60, install: true, by: `dashboard (${who})` }, who),
    'end-maintenance': (id, b, who) => library.endMaintenance(id, who),
    disable: (id, b, who) => library.setDisabled(id, true, b.reason || 'Out of order', who),
    enable: (id, b, who) => library.setDisabled(id, false, '', who),
    'revoke-token': (id, b, who) => library.revokeDeviceToken(id, who), // allows re-enrollment (re-imaging)
  };
  admin.post('/bulk', h(async (req, res) => {
    const fn = BULK[req.body.action];
    if (!fn) throw new AppError('bad_request', 'Unknown action');
    if (req.body.action === 'message' && !String(req.body.text || '').trim()) throw new AppError('bad_request', 'Message is empty');
    const ids = req.body.all ? (await library.listPcs()).map((p) => p.id) : [...new Set((req.body.pcIds || []).map(String))];
    if (!ids.length || ids.length > 1000) throw new AppError('bad_request', 'Select at least one PC');
    const results = [];
    for (const id of ids) {
      try { await fn(id, req.body, actor(req)); results.push({ pcId: id, ok: true }); } catch (e) { results.push({ pcId: id, ok: false, error: e.message }); }
    }
    await library.audit(actor(req), `bulk.${req.body.action}`, `${results.filter((r) => r.ok).length}/${ids.length} PCs${req.body.text ? `: ${req.body.text}` : ''}`);
    res.json({ ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok), total: ids.length });
  }));

  admin.get('/stats', h(async (req, res) => res.json(await library.statsRange(rangeQuery(req)))));
  admin.get('/users/:id', h(async (req, res) => res.json(await library.userDetail(Number(req.params.id)))));
  admin.get('/sessions/:id/activity', h(async (req, res) => res.json(await library.sessionActivity(req.params.id, actor(req)))));
  admin.get('/pcs/:id/accounts', h(async (req, res) => res.json(await library.pcAccounts(req.params.id))));
  admin.get('/pcs/:id/admin-password', h(async (req, res) => { res.set('Cache-Control', 'no-store'); res.json(await library.revealAdminPassword(req.params.id, actor(req))); }));
  admin.post('/pcs/:id/admin-password/rotate', h(async (req, res) => res.json(await library.rotateAdminPassword(req.params.id, actor(req)))));
  admin.get('/pcs/:id/history', h(async (req, res) => res.json(await library.pcHistory(req.params.id, { limit: req.query.limit }))));
  admin.delete('/users/:id', h(async (req, res) => { await library.deleteUser(Number(req.params.id), actor(req)); res.json({ ok: true }); }));
  admin.put('/users/:id/limits',h(async (req, res) => res.json(await library.setUserLimits(Number(req.params.id), req.body, actor(req)))));

  admin.delete('/queue/:id',h(async (req, res) => { await library.removeFromQueue(Number(req.params.id), actor(req)); res.json({ ok: true }); }));

  admin.get('/users', h(async (req, res) => res.json(await library.users({ q: String(req.query.q || '') }))));
  admin.post('/users/:id/ban', h(async (req, res) => { await library.blockUser(Number(req.params.id), { reason: req.body.reason, text: req.body.report }, actor(req)); res.json({ ok: true }); })); // reason + written report
  admin.post('/users/:id/unban', h(async (req, res) => { await library.setBanned(Number(req.params.id), false, '', actor(req)); res.json({ ok: true }); }));

  const histQuery = (req) => ({
    q: String(req.query.q || ''),
    from: req.query.from ? new Date(`${req.query.from}T00:00:00`).getTime() : 0,
    to: req.query.to ? new Date(`${req.query.to}T00:00:00`).getTime() + 86400_000 : 0,
  });
  admin.get('/history', h(async (req, res) => res.json(await library.history({ ...histQuery(req), limit: Math.min(1000, Number(req.query.limit) || 200), offset: Number(req.query.offset) || 0 }))));

  // ------------------------------------------------------------ CSV reports
  // Local date/time (the library's time), UTF-8 with BOM so Excel opens accents correctly.
  const localIso = (t) => {
    if (!t) return '';
    const d = new Date(t); const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const cell = (v) => { const s = String(v ?? ''); return /[",\r\n;]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"` : s; };
  const sendCsv = (res, name, header, rows) => {
    const body = [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n');
    res.type('text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="${name}"`).send(`﻿${body}\r\n`);
  };
  const stamp = (q) => `${q.from ? new Date(q.from).toISOString().slice(0, 10) : 'all'}_${q.to ? new Date(q.to - 1).toISOString().slice(0, 10) : 'now'}`;
  function rangeQuery(req) {
    const day = (s) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00`).getTime() : 0);
    const to = day(req.query.to) || Date.now();
    const from = day(req.query.from) || to - 29 * 86400_000;
    return { from, to };
  }
  const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const REPORTS = {
    // Every session (who, which PC, when, how long, why it ended)
    sessions: async (req, res) => {
      const q = histQuery(req);
      const rows = await library.history({ ...q, limit: 200000 });
      sendCsv(res, `pc-sessions_${stamp(q)}.csv`,
        ['session_id', 'pc', 'pc_number', 'email', 'name', 'guest', 'started', 'scheduled_end', 'ended', 'minutes', 'extensions', 'end_reason'],
        rows.map((r) => [r.id, r.pc_id, r.pc_number, r.email, r.name, r.guest_label, localIso(r.started_at), localIso(r.ends_at), localIso(r.ended_at),
          r.ended_at ? Math.round((r.ended_at - r.started_at) / 60000) : '', r.extensions, r.end_reason]));
    },
    // One row per day
    daily: async (req, res) => {
      const q = rangeQuery(req); const st = await library.statsRange(q);
      sendCsv(res, `pc-usage-daily_${stamp(st)}.csv`,
        ['date', 'sessions', 'hours_used', 'patrons', 'avg_session_minutes', 'peak_pcs_in_use', 'reservations', 'no_shows', 'avg_wait_minutes'],
        st.daily.map((d) => [d.date, d.sessions, d.hours, d.patrons, d.avgMinutes, d.peakInUse, d.reservations, d.noShows, d.avgWaitMinutes]));
    },
    // Busiest times: average PCs in use per weekday and hour
    hourly: async (req, res) => {
      const q = rangeQuery(req); const st = await library.statsRange(q);
      sendCsv(res, `pc-busiest-times_${stamp(st)}.csv`, ['weekday', ...Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}:00`)],
        st.busiest.map((row, i) => [WEEKDAYS[i], ...row]));
    },
    // Use of each PC
    pcs: async (req, res) => {
      const q = rangeQuery(req); const st = await library.statsRange(q);
      sendCsv(res, `pc-usage-per-pc_${stamp(st)}.csv`, ['pc', 'pc_number', 'sessions', 'minutes_used', 'utilization_percent'],
        st.perPc.map((p) => [p.pcId, p.number, p.sessions, p.minutes, p.utilization]));
    },
    // Patrons (email, name, limits, totals)
    users: async (req, res) => {
      const rows = await library.users({ q: String(req.query.q || ''), limit: 100000 });
      sendCsv(res, 'patrons.csv', ['email', 'name', 'blocked', 'block_reason', 'own_sessions_per_day', 'own_minutes_per_day', 'total_sessions', 'sessions_today', 'no_shows', 'first_seen', 'last_sign_in'],
        rows.map((u) => [u.email, u.name, u.banned ? 'yes' : 'no', u.ban_reason, u.daily_max_sessions ?? '', u.daily_limit_minutes ?? '', u.total_sessions, u.sessions_today, u.no_shows, localIso(u.created_at), localIso(u.last_login)]));
    },
    // Staff actions
    audit: async (req, res) => {
      const rows = await library.auditLog(100000);
      sendCsv(res, 'activity-log.csv', ['time', 'who', 'action', 'detail'], rows.map((a) => [localIso(a.ts), a.actor, a.action, a.detail]));
    },
  };
  admin.get('/export/:report.csv', h(async (req, res) => {
    const fn = REPORTS[req.params.report];
    if (!fn) throw new AppError('not_found', 'Unknown report');
    await library.audit(actor(req), 'report.export', req.params.report);
    await fn(req, res);
  }));
  admin.get('/history.csv', h(async (req, res) => REPORTS.sessions(req, res))); // old link
  admin.get('/audit', h(async (req, res) => res.json(await library.auditLog(Math.min(1000, Number(req.query.limit) || 200)))));
  app.use('/api/admin', admin);

  // ------------------------------------------------------------ errors
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof AppError) return res.status(STATUS[err.code] || 400).json({ error: err.code, message: err.message, ...(err.pcNumber ? { pcNumber: err.pcNumber } : {}) });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad_request', message: 'Invalid JSON' });
    console.error(err);
    res.status(500).json({ error: 'server_error', message: 'Something went wrong.' });
  });

  const server = config.tlsCertFile
    ? https.createServer({ cert: fs.readFileSync(config.tlsCertFile), key: fs.readFileSync(config.tlsKeyFile), minVersion: 'TLSv1.2' }, app)
    : http.createServer(app);
  const realtime = createRealtime({ server, library, config, auth, isSecure });
  let ticking = false;
  const ticker = setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try { await library.tick(); } catch (e) { console.error('[tick]', e); } finally { ticking = false; }
  }, 5000);

  return {
    app, server, library, db, realtime, push, isSecure,
    async close() { clearInterval(ticker); realtime.close(); server.close(); await library.lockChain; await db.close(); },
  };
}

module.exports = { createApp };
