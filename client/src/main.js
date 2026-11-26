'use strict';
/**
 * Library PC – lock UI (Electron main process).
 *
 * Normal install: started on the patron's desktop by the LibraryPC Windows service (with --from-service),
 * which restarts it at once if it is killed. All decisions (server connection, session time, log-off,
 * wipe, maintenance) are made by the service; this process only shows them:
 *  - full-screen lock screen on every monitor while no session is active, with Alt+Tab, Alt+F4 and the
 *    Windows key blocked by LibraryPCService.exe --keyblock,
 *  - small always-on-top timer during a session (or an orange bar in maintenance mode),
 *  - warnings and staff messages.
 * Without the service (development / simple installs) the same agent runs inside this process.
 */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { app, BrowserWindow, ipcMain, screen, powerSaveBlocker, shell } = require('electron');
const { loadConfig } = require('./config');
const { UiClient } = require('./service/ipc');
const { RemoteView } = require('./remote');

const UI = path.join(__dirname, 'ui');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let cfg;
try {
  cfg = loadConfig(process.argv, path.join(__dirname, '..'), { allowNoToken: true }); // new PC: setup QR until staff place it
} catch (e) {
  cfg = null;
  app.whenReady().then(() => showFatal(e.message));
}

const log = {
  info: (...a) => console.log(new Date().toISOString(), ...a),
  warn: (...a) => console.warn(new Date().toISOString(), ...a),
};

const serviceMode = process.argv.includes('--from-service') || (cfg && cfg.mode === 'service');
let link;                         // UiClient (service) or in-process link (standalone)
let serviceExe = null;            // for --keyblock
let lockWins = []; let timerWin = null; let noticeWin = null;
let examWin = null; let examMoveTimer = null; let examUrlOpened = null; // online exam: locked browser (locked/sites) or the URL opened in free mode
let allowQuit = false;
let lastView = null;
let keyblock = null;
let remote = null;                // RemoteView: live screen view / remote control from the dashboard
const helperExe = () => serviceExe || cfg.serviceExe || [path.join(process.resourcesPath || '', 'LibraryPCService.exe'), path.join(__dirname, '..', 'service', 'bin', 'LibraryPCService.exe')].find((p) => fs.existsSync(p));
let appTracker = null;            // app names + time in front, only during a session and only when the library turned it on

// ------------------------------------------------------------------ link to the agent
function createLink() {
  if (serviceMode) {
    const c = new UiClient({ port: cfg.uiPort || undefined });
    c.on('up', () => c.send({ type: 'hello', pid: process.pid }));
    c.on('down', () => applyView(serviceDownView()));
    c.start();
    return c;
  }
  // Standalone: run the agent in this process.
  const WebSocket = require('ws');
  const { PcClient } = require('./core');
  const { Cleaner } = require('./cleanup');
  const { Agent } = require('./service/agent');
  let agent;
  let client;
  if (cfg.needsSetup) {
    // Standalone first start: register with the server and show the setup QR until staff place this PC.
    const { SetupClient, httpPoll } = require('./setup');
    const { postJson } = require('./service/bootstrap');
    client = new SetupClient({ log, poll: httpPoll({ base: cfg.serverUrl, stateFile: path.join(cfg.stateDir, 'setup.json'), hostname: require('os').hostname(), pcNumber: cfg.pcNumber || null, post: postJson, ca: cfg.ca }) });
    client.on('enrolled', (r) => {
      // Keep the device token next to config.json (secrets.json), then start again in normal mode.
      const sf = path.join(path.dirname(cfg.file), 'secrets.json');
      let sec = {}; try { sec = JSON.parse(fs.readFileSync(sf, 'utf8')); } catch { /* new */ }
      Object.assign(sec, { deviceToken: r.deviceToken, pcId: r.pcId, pcNumber: r.number, pcName: r.name });
      fs.writeFileSync(sf, JSON.stringify(sec, null, 2));
      log.info(`[setup] placed by staff as ${r.name} - restarting`);
      allowQuit = true; app.relaunch(); app.exit(0);
    });
  } else {
    client = new PcClient(cfg, { WebSocket, stateFile: path.join(cfg.stateDir, 'session.json'), version: app.getVersion(), helloExtra: () => agent.helloExtra() });
  }
  agent = new Agent({ cfg, client, cleaner: new Cleaner(cfg, log), serviceMode: false, log });
  const l = new EventEmitter();
  const conn = new EventEmitter();
  conn.send = (msg) => setImmediate(() => l.emit('message', msg));
  conn.close = () => {};
  l.request = async (type, payload = {}) => agent.handleUi({ type, ...payload });
  agent.attachUi(conn);
  conn.emit('message', { type: 'hello', pid: process.pid });
  agent.start();
  return l;
}

function serviceDownView() {
  return { phase: 'ready', connection: 'service', state: 'free', pc: { number: cfg.pcNumber }, session: null, maintenance: null };
}

function onAgentMessage(msg) {
  switch (msg.type) {
    case 'hello':
      serviceExe = msg.serviceExe || serviceExe;
      if (lockWins[0]) lockWins[0].webContents.send('config', { staffPassword: !!msg.staffPassword });
      break;
    case 'view': applyView(msg.view); break;
    case 'timer': if (timerWin) timerWin.webContents.send('timer', msg); break;
    case 'notice': showNotice(msg); break;
    case 'remote': if (remote && msg.msg) remote.handle(msg.msg); break;
    default:
  }
}

// ------------------------------------------------------------------ windows
function lockWindowOptions(display, primary) {
  const { x, y, width, height } = display.bounds;
  // Test mode (devMode) is full screen too, but not always on top and not kiosk, so you can still reach other
  // windows with Alt+Tab. Leave it with Ctrl+Shift+Q; F11 switches between full screen and a window.
  const dev = cfg.devMode;
  return {
    x, y, width, height,
    show: false, frame: false, kiosk: !dev && primary, fullscreen: true, alwaysOnTop: !dev,
    skipTaskbar: !dev, resizable: dev, minimizable: dev, closable: dev, movable: dev,
    backgroundColor: '#0f2233', title: 'Library PC',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: !!dev, autoplayPolicy: 'no-user-gesture-required' },
  };
}

function createLockWindows() {
  for (const w of lockWins) { w.removeAllListeners('close'); w.destroy(); }
  lockWins = [];
  const primary = screen.getPrimaryDisplay();
  const displays = cfg.devMode ? [primary] : screen.getAllDisplays();
  for (const d of displays) {
    const isPrimary = d.id === primary.id;
    const w = new BrowserWindow(lockWindowOptions(d, isPrimary));
    if (!cfg.devMode) w.setAlwaysOnTop(true, 'screen-saver');
    w.loadFile(path.join(UI, isPrimary ? 'lock.html' : 'blank.html'));
    w.on('close', (e) => { if (!allowQuit) e.preventDefault(); });
    hardenWebContents(w, true);
    w.webContents.on('did-finish-load', () => {
      sendLockState();
      if (cfg.devMode && isPrimary) w.webContents.executeJavaScript(`(() => { const d = document.createElement('div'); d.textContent = 'Test mode - Ctrl+Shift+Q to quit, F11 for a window'; d.style.cssText = 'position:fixed;left:12px;bottom:10px;font:12px system-ui;color:#fff;opacity:.55;z-index:99999;pointer-events:none'; document.body.appendChild(d); })()`).catch(() => {});
    });
    lockWins.push(w);
  }
}

function hardenWebContents(w, isLock) {
  // If a window's page process is ended (Task Manager, crash), load the page again at once.
  w.webContents.on('render-process-gone', (_e, d) => {
    log.warn(`[ui] page process gone (${d.reason}) - reloading`);
    setTimeout(() => { if (!w.isDestroyed()) w.webContents.reload(); }, 300);
  });
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.on('before-input-event', (e, input) => {
    const k = String(input.key).toLowerCase();
    // Staff shortcut on the lock screen: Ctrl+Alt+Shift+F12 opens the maintenance password box.
    if (isLock && input.type === 'keyDown' && input.control && input.alt && input.shift && k === 'f12') {
      w.webContents.send('staff');
      e.preventDefault();
      return;
    }
    if (cfg.devMode) {
      // Test mode only: Ctrl+Shift+Q quits, F11 toggles full screen.
      if (input.type === 'keyDown' && input.control && input.shift && k === 'q') { e.preventDefault(); allowQuit = true; app.quit(); }
      else if (isLock && input.type === 'keyDown' && k === 'f11') { e.preventDefault(); w.setFullScreen(!w.isFullScreen()); }
      return;
    }
    if ((input.alt && k === 'f4') || (input.control && ['w', 'r', 'q', 'n', 't', 'p'].includes(k)) || ['f5', 'f11', 'f12'].includes(k)) e.preventDefault();
  });
}

const TIMER_SIZE = { normal: [350, 92], collapsed: [150, 48] };
function placeTimer(collapsed) {
  const wa = screen.getPrimaryDisplay().workArea;
  const [W, H] = collapsed ? TIMER_SIZE.collapsed : TIMER_SIZE.normal;
  timerWin.setBounds({ width: W, height: H, x: wa.x + wa.width - W - 16, y: wa.y + 16 });
}

function createTimerWindow() {
  timerWin = new BrowserWindow({
    width: TIMER_SIZE.normal[0], height: TIMER_SIZE.normal[1],
    show: false, frame: false, transparent: true, resizable: false, maximizable: false, minimizable: false,
    fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false, focusable: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, devTools: !!cfg.devMode },
  });
  placeTimer(false);
  timerWin.setAlwaysOnTop(true, 'screen-saver');
  timerWin.setVisibleOnAllWorkspaces(true);
  timerWin.loadFile(path.join(UI, 'timer.html'));
  timerWin.on('close', (e) => { if (!allowQuit) e.preventDefault(); });
  hardenWebContents(timerWin, false);
}

function createNoticeWindow() {
  const wa = screen.getPrimaryDisplay().workArea;
  const W = 520; const H = 280;
  noticeWin = new BrowserWindow({
    width: W, height: H, x: Math.round(wa.x + (wa.width - W) / 2), y: Math.round(wa.y + (wa.height - H) / 3),
    show: false, frame: false, resizable: false, skipTaskbar: true, alwaysOnTop: true, minimizable: false, maximizable: false,
    fullscreenable: false, backgroundColor: '#ffffff',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, devTools: !!cfg.devMode },
  });
  noticeWin.setAlwaysOnTop(true, 'screen-saver');
  noticeWin.loadFile(path.join(UI, 'notice.html'));
  noticeWin.on('close', (e) => { if (!allowQuit) { e.preventDefault(); noticeWin.hide(); } });
  hardenWebContents(noticeWin, false);
}

let noticeTimer = null;
function showNotice({ title, text, level = 'info', autoCloseMs = 0 }) {
  if (!noticeWin) return;
  const send = () => { noticeWin.webContents.send('notice', { title, text, level }); noticeWin.showInactive(); noticeWin.moveTop(); };
  if (noticeWin.webContents.isLoading()) noticeWin.webContents.once('did-finish-load', send); else send();
  clearTimeout(noticeTimer);
  if (autoCloseMs) noticeTimer = setTimeout(() => noticeWin && noticeWin.hide(), autoCloseMs);
}

function showFatal(message) {
  const w = new BrowserWindow({ width: 760, height: 360, backgroundColor: '#0f2233', webPreferences: { sandbox: true } });
  w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<body style="font:18px system-ui;color:#fff;background:#0f2233;padding:32px"><h2>Library PC cannot start</h2><p>${message.replace(/</g, '&lt;')}</p><p style="color:#9fb3c8">Please tell library staff.</p></body>`)}`);
}

// ------------------------------------------------------------------ lock / unlock
function isLocked() { return lockWins.length > 0 && lockWins[0].isVisible(); }

function lock() {
  if (timerWin) timerWin.hide();
  for (const w of lockWins) {
    if (!w.isVisible()) w.show();
    // Windows often ignores fullscreen set on a hidden window, so ask for it again once it is shown.
    if (!w.isFullScreen() && !w.isDestroyed()) w.setFullScreen(true);
    if (!cfg.devMode) { w.setAlwaysOnTop(true, 'screen-saver'); w.setKiosk(w === lockWins[0]); }
  }
  if (lockWins[0]) lockWins[0].focus();
  setKeyblock(true);
}

function unlock() {
  setKeyblock(false);
  for (const w of lockWins) { if (!cfg.devMode) w.setKiosk(false); w.hide(); }
  if (noticeWin && lastView && lastView.maintenance) noticeWin.hide();
  if (timerWin) { timerWin.showInactive(); timerWin.moveTop(); }
}

/** Alt+Tab, Alt+F4, Alt+Esc, Ctrl+Esc and the Windows key are blocked by a low-level keyboard hook while locked. */
function setKeyblock(on) {
  if (cfg.devMode || process.platform !== 'win32') return;
  const exe = helperExe();
  if (on && !keyblock && fs.existsSync(exe)) {
    keyblock = spawn(exe, ['--keyblock', '--parent', String(process.pid)], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    keyblock.on('exit', () => {
      keyblock = null;
      if (isLocked()) setTimeout(() => { if (isLocked()) setKeyblock(true); }, 500); // keep it running while locked
    });
  } else if (!on && keyblock) {
    const k = keyblock; keyblock = null;
    k.removeAllListeners('exit');
    k.kill();
  }
}

function sendLockState() {
  if (!lastView || !lockWins[0]) return;
  lockWins[0].webContents.send('state', lastView);
}

/** Count app names during a session when the library records them (the lock screen says so). */
function updateAppTracking(view) {
  const on = !!(view.session && view.tracking);
  if (on && !appTracker) {
    const { AppTracker, listAppsFromHelper } = require('./activity');
    appTracker = new AppTracker({ log, listApps: () => listAppsFromHelper(helperExe()), report: (apps) => link.request('activity_apps', { apps }) });
    appTracker.start();
  } else if (!on && appTracker) {
    const t = appTracker; appTracker = null;
    t.stop().catch(() => {});
  }
}

// ------------------------------------------------------------------ online exam
/** Which hosts the exam browser may reach: the exam page's own host, plus any allowed sites (and sub-domains). */
function examAllowed(exam) {
  const hosts = [];
  try { hosts.push(new URL(exam.url).hostname.toLowerCase()); } catch { /* bad url */ }
  for (const d of exam.allowed || []) hosts.push(String(d).toLowerCase());
  return (host) => { host = String(host || '').toLowerCase(); return hosts.some((h) => host === h || host.endsWith(`.${h}`)); };
}

/** Full-screen locked browser for the exam (modes 'locked' and 'sites'). The desktop is never exposed. */
function showExam(exam) {
  if (examWin && examWin._url === exam.url) { keepExamOnTop(); return; }
  closeExam();
  const d = screen.getPrimaryDisplay();
  const allowed = examAllowed(exam);
  examWin = new BrowserWindow({
    x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
    show: false, frame: false, kiosk: !cfg.devMode, fullscreen: true, alwaysOnTop: true,
    skipTaskbar: true, minimizable: false, closable: false, autoHideMenuBar: true,
    backgroundColor: '#0f2233', title: 'Exam',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'exam', spellcheck: false },
  });
  examWin._url = exam.url;
  examWin.setAlwaysOnTop(true, 'screen-saver', 2); // above the lock screen
  examWin.setVisibleOnAllWorkspaces(true);
  // Stay on the exam page / allowed sites; block everything else and all pop-ups.
  examWin.webContents.on('will-navigate', (e, url) => { try { if (!allowed(new URL(url).hostname)) e.preventDefault(); } catch { e.preventDefault(); } });
  examWin.webContents.setWindowOpenHandler(({ url }) => {
    try { if (allowed(new URL(url).hostname)) examWin.webContents.loadURL(url); } catch { /* blocked */ }
    return { action: 'deny' };
  });
  examWin.webContents.on('before-input-event', (e, input) => {
    const k = String(input.key).toLowerCase();
    if (cfg.devMode && input.control && input.shift && k === 'q') { e.preventDefault(); allowQuit = true; app.quit(); return; }
    // No reload/devtools/print/new-window shortcuts during an exam.
    if ((input.control && ['r', 'n', 't', 'p', 'w'].includes(k)) || ['f5', 'f11', 'f12'].includes(k) || (input.alt && k === 'f4')) e.preventDefault();
  });
  examWin.webContents.on('render-process-gone', () => { if (examWin && !examWin.isDestroyed()) examWin.webContents.reload(); });
  examWin.on('close', (e) => { if (!allowQuit) e.preventDefault(); });
  examWin.loadURL(exam.url);
  examWin.webContents.once('did-finish-load', () => { if (examWin) { examWin.show(); examWin.focus(); keepExamOnTop(); } });
  clearInterval(examMoveTimer);
  examMoveTimer = setInterval(keepExamOnTop, 1000);
}

function keepExamOnTop() {
  if (examWin && !examWin.isDestroyed()) { examWin.setAlwaysOnTop(true, 'screen-saver', 2); examWin.moveTop(); }
}

function closeExam() {
  clearInterval(examMoveTimer); examMoveTimer = null;
  if (examWin) { examWin.removeAllListeners('close'); examWin.destroy(); examWin = null; }
}

function applyView(view) {
  updateAppTracking(view);
  lastView = view;
  const exam = view.phase === 'ready' && view.exam && view.exam.phase === 'open' ? view.exam : null;
  const lockedExam = exam && exam.mode !== 'free';
  if (lockedExam) {
    // Keep the lock screen as a backdrop (desktop stays hidden) and put the exam browser on top.
    lock();
    showExam(exam);
    if (timerWin) { timerWin.showInactive(); timerWin.moveTop(); } // show time left during the exam
    examUrlOpened = null;
    sendLockState();
    return;
  }
  closeExam();
  const freeExam = exam && exam.mode === 'free';
  const shouldUnlock = view.phase === 'ready' && (view.session || view.maintenance || freeExam);
  if (shouldUnlock) unlock(); else lock();
  if (freeExam && examUrlOpened !== exam.url) { examUrlOpened = exam.url; shell.openExternal(exam.url).catch(() => {}); }
  if (!exam) examUrlOpened = null;
  if (!view.session && !view.maintenance && !exam && noticeWin) noticeWin.hide();
  sendLockState();
}

// Re-assert the lock screen in case another window tries to come in front.
setInterval(() => {
  if (!cfg || cfg.devMode || !isLocked()) return;
  if (examWin && !examWin.isDestroyed()) { keepExamOnTop(); return; } // during an exam the exam window stays on top of the lock
  // Full screen is checked here too: Windows can drop it (taskbar, display change), so ask for it again.
  for (const d of lockWins) if (!d.isDestroyed() && d.isVisible() && !d.isFullScreen()) d.setFullScreen(true);
  const w = lockWins[0];
  if (!w.isFocused()) { w.setAlwaysOnTop(true, 'screen-saver'); w.moveTop(); w.focus(); }
}, 1500);

// ------------------------------------------------------------------ IPC from the windows
ipcMain.handle('confirm-code', (_e, code) => link.request('confirm_code', { code: String(code) }));
ipcMain.handle('end-session', () => link.request('end'));
ipcMain.handle('extend-session', async () => {
  const r = await link.request('extend');
  showNotice(r.ok
    ? { title: `${r.minutes} minutes added`, text: 'Your session has been extended. Enjoy!', level: 'info', autoCloseMs: 8000 }
    : { title: 'Cannot extend', text: r.error || 'Your session cannot be extended right now.', level: 'warn', autoCloseMs: 15000 });
  return r;
});
ipcMain.handle('staff-unlock', (_e, password, minutes) => link.request('staff_unlock', { password: String(password || ''), minutes: Number(minutes) || 30 }));
ipcMain.handle('admin-switch', (_e, password) => link.request('admin_switch', { password: String(password || '') }));
ipcMain.handle('guest-start', (_e, name) => link.request('guest_start', { name: String(name || '') }));
ipcMain.handle('end-maintenance', () => link.request('end_maintenance'));
ipcMain.handle('dismiss-notice', () => { if (noticeWin) noticeWin.hide(); return true; });
ipcMain.handle('timer-size', (_e, collapsed) => { if (timerWin) placeTimer(!!collapsed); });

// ------------------------------------------------------------------ boot
// Subscribing keeps Electron from quitting when windows close; the lock screen must never go away.
app.on('window-all-closed', () => { if (allowQuit) app.quit(); });

app.whenReady().then(() => {
  if (!cfg) return;
  powerSaveBlocker.start('prevent-display-sleep');
  createLockWindows();
  createTimerWindow();
  createNoticeWindow();
  lastView = serviceMode ? serviceDownView() : { phase: 'preparing', connection: 'connecting', state: 'free', pc: { number: cfg.pcNumber }, session: null, maintenance: null };
  lock();
  link = createLink();
  remote = new RemoteView({ link, cfg, uiDir: UI, preload: path.join(__dirname, 'preload.js'), serviceExe: helperExe, harden: (w) => hardenWebContents(w, false), log });
  link.on('message', onAgentMessage);
  if (link.on) link.on('down', () => remote.stop(null)); // service restarted: it ends the view on its side

  screen.on('display-added', () => { createLockWindows(); applyView(lastView); });
  screen.on('display-removed', () => { createLockWindows(); applyView(lastView); });
  log.info(`[ui] started (${serviceMode ? 'service' : 'standalone'} mode)`);
});
