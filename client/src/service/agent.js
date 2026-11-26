'use strict';
/**
 * The PC's "brain". In a normal install it runs inside the LibraryPC Windows service as LocalSystem
 * (started at boot, before anyone signs in) and:
 *   - keeps the connection to the server (heartbeat every 30 s) and enforces session time locally when offline,
 *   - starts the full-screen lock UI on the patron's desktop and restarts it at once if it is killed,
 *   - logs the patron off if the lock UI can't be kept running while the PC should be locked,
 *   - at session end: tells the UI to lock, logs the patron off and wipes the profile as SYSTEM,
 *   - handles maintenance mode (staff password on the PC, admin QR scan, or the dashboard).
 * Without the service (development / simple installs) the same class runs inside the UI process
 * ("standalone"): no supervision, and cleanup runs as the patron.
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { verifyPassword, AttemptLimiter } = require('../maintenance');

const MIN = 60_000;

class Agent extends EventEmitter {
  /**
   * @param o.cfg       client config
   * @param o.client    PcClient (server connection + session timer)
   * @param o.cleaner   Cleaner
   * @param o.win       Windows helpers (service mode) – see winsession.js
   * @param o.serviceMode
   * @param o.uiExe     expected path of the UI executable (connections from other processes are refused)
   */
  constructor({ cfg, client, cleaner, win = null, serviceMode = false, uiExe = null, log = console, now = () => Date.now(), uiGraceMs = 10_000, superviseMs = 2000 }) {
    super();
    Object.assign(this, { cfg, client, cleaner, win, serviceMode, uiExe, log, now, uiGraceMs, superviseMs });
    this.phase = 'preparing';         // preparing | ready | ending
    this.patronSession = null;        // Windows session id of the signed-in patron
    this.ui = null;                   // the verified UI connection
    this.uiLaunch = null;             // running launcher child
    this.uiLaunchTimes = [];
    this.uiDeadSince = null;
    this.ending = false;
    this.maintenance = null;          // { until, by }
    this.limiter = new AttemptLimiter({ now });
    this.maintFile = cfg.stateDir ? path.join(cfg.stateDir, 'maintenance.json') : null;
    this.uninstallFile = cfg.stateDir ? path.join(cfg.stateDir, 'uninstall.json') : null; // hash of the uninstall code (works offline)
    this.guestCodeFile = cfg.stateDir ? path.join(cfg.stateDir, 'guest-code.json') : null; // hash of the guest code
    this.adminCodeFile = cfg.stateDir ? path.join(cfg.stateDir, 'admin-code.json') : null; // hash of the admin code
    this.sessionMinutesFile = cfg.stateDir ? path.join(cfg.stateDir, 'session-minutes.json') : null;
    this.offlineLogFile = cfg.stateDir ? path.join(cfg.stateDir, 'offline-sessions.json') : null; // guest sessions run while offline, until synced
    this.guestFile = cfg.stateDir ? path.join(cfg.stateDir, 'guest-session.json') : null;
    this.updateDir = cfg.stateDir ? path.join(cfg.stateDir, 'update') : null; // downloaded installer for self-update
    const readHash = (f) => { try { return f ? (fs.readFileSync(f, 'utf8').trim() || null) : null; } catch { return null; } };
    this.uninstallHash = readHash(this.uninstallFile);
    this.guestHash = readHash(this.guestCodeFile);
    this.adminHash = readHash(this.adminCodeFile);
    this.sessionMinutes = (() => { try { return Math.max(5, parseInt(fs.readFileSync(this.sessionMinutesFile, 'utf8'), 10)) || 60; } catch { return 60; } })();
    this.guestSession = null;          // { ref, name, startedAt, endsAt } while a guest-code session runs
    this.offlineLog = (() => { try { return JSON.parse(fs.readFileSync(this.offlineLogFile, 'utf8')); } catch { return []; } })();
    this.restoreMaintenance();
    this.restoreGuestSession();
  }

  // ------------------------------------------------------------------ lifecycle
  start() {
    const c = this.client;
    c.on('update', () => { this.syncUninstallCode(); this.syncOfflineSessions(); this.pushView(); });
    c.on('offline_sessions_ack', (refs) => this.onOfflineAck(refs));
    c.on('session-start', (s) => { this.sessionInfo = { id: s.id, startedAt: this.now() }; });
    c.on('session-end', (e) => this.endFlow(e.reason, e));
    c.on('warning', (m) => this.sendUi({ type: 'notice', ...this.warningNotice(m) }));
    c.on('message', (text) => this.sendUi({ type: 'notice', title: 'Message from library staff', text, level: 'info' }));
    c.on('maintenance', (m) => this.startMaintenance(m.until, m.by, false, m.install));
    c.on('maintenance-end', () => this.endMaintenance('staff (remote)', false));
    c.on('command', (cmd) => this.runCommand(cmd));
    c.on('remote', (m) => this.onRemote(m));
    c.start();
    this.timers = [setInterval(() => this.tick(), 1000)];
    // Peripherals: checked the moment Windows reports a device change, and every 15 s in case an event is missed.
    this.timers.push(setInterval(() => this.checkDevices().catch(() => {}), this.deviceCheckMs || 15_000));
    this.timers.push(setInterval(() => this.maybeUpdate(), this.updateCheckMs || 2 * MIN));
    if (!this.listDevicesFn) this.stopDeviceWatch = require('../devices').watchDevices(this.helperExe(), () => this.onDeviceChange(), this.log);
    c.on('update', () => { // new watch list from the server (registration) -> check soon
      const w = JSON.stringify((c.server && c.server.devices) || null);
      if (w !== this.lastWatch) { this.lastWatch = w; this.lastMissing = null; setTimeout(() => this.checkDevices().catch(() => {}), 500); }
    });
    if (this.serviceMode) {
      this.timers.push(setInterval(() => this.supervise(), this.superviseMs));
      this.supervise();
    } else {
      this.prepareStandalone();
    }
  }

  stop() {
    for (const t of this.timers || []) clearInterval(t);
    if (this.stopDeviceWatch) this.stopDeviceWatch();
    this.client.stop();
  }

  async prepareStandalone() {
    // Wipe anything left from a previous session before anyone can unlock.
    if (!this.client.session) { try { await this.cleaner.wipeAll(); } catch (e) { this.log.warn('[cleanup] startup wipe failed', e); } }
    this.phase = 'ready';
    this.pushView();
  }

  // ------------------------------------------------------------------ supervision (service mode)
  isPatron(s) {
    return s && s.id >= 0 && s.user && s.user.toLowerCase() === String(this.cfg.patronAccount).toLowerCase();
  }

  async supervise() {
    if (this.supervising || this.ending) return;
    this.supervising = true;
    try {
      // A guest is signed in: the automatic sign-in after an app log-off has done its job, so turn it off again.
      { const cur = await this.win.consoleSession().catch(() => null); if (this.forceAutoLogonOn && cur && this.isPatron(cur) && this.boot && this.boot.setForceAutoLogon) { this.forceAutoLogonOn = false; await this.boot.setForceAutoLogon(false).catch(() => {}); } }
      const s = await this.win.consoleSession();
      if (this.adminSwitch) {
        // Staff are switching to the admin account. Restore guest auto-sign-in once someone signs in (so the
        // guest returns when the admin signs out), or after the 10-minute deadline if nobody does.
        const signedIn = s && s.id >= 0 && s.user;
        if ((signedIn && !this.isPatron(s)) || this.isPatron(s) || this.now() > this.adminSwitch.deadline) {
          this.log.info(`[admin-switch] restoring guest auto-sign-in (${this.isPatron(s) ? 'guest is back' : signedIn ? 'admin signed in' : 'timed out'})`);
          await this.endAdminSwitch();
        }
      }
      if (!this.isPatron(s)) {
        // Logon screen, or a staff/admin account is signed in: no lock UI.
        this.patronSession = null;
        this.uiDeadSince = null;
        return;
      }
      if (this.patronSession !== s.id) {
        // A patron just signed in (automatic sign-in after boot or after the last session's log-off).
        this.patronSession = s.id;
        this.phase = 'preparing';
        this.pushView();
        this.ensureUi(s.id);
        if (this.onPatronSignIn) { try { await this.onPatronSignIn(s); } catch (e) { this.log.warn('[supervise] sign-in hook', e.message); } }
        if (!this.client.session && !this.maintenance) {
          try { await this.cleaner.wipeAll(); } catch (e) { this.log.warn('[cleanup] sign-in wipe failed', e); }
        }
        this.phase = 'ready';
        this.pushView();
      }
      this.ensureUi(s.id);
      if (this.ui) { this.uiDeadSince = null; return; }
      // The lock UI is not running. If the PC should be locked, don't leave the desktop open.
      if (this.uiDeadSince === null) this.uiDeadSince = this.now();
      const locked = !this.client.session && !this.maintenance;
      if (locked && this.now() - this.uiDeadSince > this.uiGraceMs) {
        this.log.warn('[supervise] lock UI not running – logging the patron off');
        this.uiDeadSince = null;
        await this.win.logoff(s.id);
        this.patronSession = null;
      }
    } catch (e) {
      this.log.warn('[supervise]', e.message);
    } finally {
      this.supervising = false;
    }
  }

  ensureUi(sessionId) {
    if (this.ui || this.uiLaunch) return;
    const t = this.now();
    this.uiLaunchTimes = this.uiLaunchTimes.filter((x) => t - x < 30_000);
    if (this.uiLaunchTimes.length >= 10) return; // crash loop: the fail-safe log-off will handle it
    this.uiLaunchTimes.push(t);
    this.log.info(`[supervise] starting lock UI in session ${sessionId}`);
    this.uiLaunch = this.win.launchUi(sessionId, () => {
      this.uiLaunch = null;
      if (!this.ui) setImmediate(() => this.supervise()); // killed or crashed -> restart now
    });
  }

  // ------------------------------------------------------------------ UI link
  /** A UI connected over the local link. It must say hello with its pid; we verify the executable. */
  attachUi(conn) {
    let verified = false;
    const timer = setTimeout(() => { if (!verified) conn.close(); }, 10_000);
    conn.on('message', async (msg) => {
      if (!verified) {
        if (msg.type !== 'hello') return conn.close();
        if (this.serviceMode && this.uiExe && !this.cfg.devMode) {
          const p = await this.win.processPath(msg.pid);
          if (!p || path.resolve(p).toLowerCase() !== path.resolve(this.uiExe).toLowerCase()) {
            this.log.warn(`[ui] refused connection from pid ${msg.pid} (${p || 'unknown'})`);
            return conn.close();
          }
        }
        verified = true;
        clearTimeout(timer);
        if (this.ui && this.ui !== conn) this.ui.close();
        this.ui = conn;
        this.uiDeadSince = null;
        conn.send({ type: 'hello', pcNumber: this.cfg.pcNumber, serviceExe: process.env.LIBRARYPC_SERVICE_EXE || null, staffPassword: !!this.cfg.staffPasswordHash });
        this.pushView();
        return;
      }
      const reply = (result) => conn.send({ type: 'reply', id: msg.id, result });
      try {
        reply(await this.handleUi(msg));
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    });
    conn.on('close', () => {
      clearTimeout(timer);
      if (this.ui === conn) {
        this.ui = null;
        if (this.remote) { // the screen is captured by the UI: no UI, no view
          this.client.send({ type: 'remote_status', id: this.remote.id, status: 'ended', reason: 'The lock screen app restarted (for example after a log-off).' });
          this.remote = null;
        }
        if (this.serviceMode) setImmediate(() => this.supervise()); // UI killed -> restart right away
      }
    });
  }

  async handleUi(msg) {
    switch (msg.type) {
      case 'confirm_code':
        if (this.phase !== 'ready') return { ok: false, error: 'Please wait a moment…' };
        if (!/^\d{6}$/.test(String(msg.code))) return { ok: false, error: 'Enter the 6-digit code from your phone.' };
        return this.client.confirmCode(String(msg.code));
      case 'extend':
        return this.client.requestExtend();
      case 'end':
        this.client.requestEnd();
        return { ok: true };
      case 'staff_unlock':
        return this.staffUnlock(msg.password, msg.minutes);
      case 'admin_switch':
        return this.requestAdminSwitch(msg.password);
      case 'guest_start':
        return this.startGuestSession(msg.name);
      case 'end_maintenance':
        this.endMaintenance('staff', true);
        return { ok: true };
      case 'remote_status': {
        if (!this.remote || msg.viewId !== this.remote.id) return { ok: false }; // msg.id is the request number on the local link
        const status = ['live', 'denied', 'ended'].includes(msg.status) ? msg.status : 'ended';
        this.client.send({ type: 'remote_status', id: msg.viewId, status, control: !!msg.control, reason: String(msg.reason || '').slice(0, 200) });
        if (status !== 'live') this.remote = null;
        return { ok: true };
      }
      case 'activity_apps': {
        // App names + time in front, counted by the lock UI during the session (only when the library turned it on).
        const s = this.client.session;
        if (!this.tracking() || !s || !Array.isArray(msg.apps)) return { ok: false };
        return { ok: this.client.send({ type: 'activity', sessionId: s.id, apps: msg.apps.slice(0, 50) }) };
      }
      case 'remote_frame': {
        // Screen frames from the UI to the server. The answer is the UI's cue to capture the next one,
        // so a slow connection lowers the frame rate instead of piling frames up.
        if (!this.remote || msg.viewId !== this.remote.id || typeof msg.data !== 'string') return { ok: false, stop: true };
        const ws = this.client.ws;
        if (ws && ws.bufferedAmount > 1024 * 1024) return { ok: true, slow: true };
        return { ok: this.client.send({ type: 'remote_frame', id: msg.viewId, w: msg.w, h: msg.h, data: msg.data }) };
      }
      default:
        return { ok: false, error: 'unknown request' };
    }
  }

  sendUi(msg) { if (this.ui) this.ui.send(msg); }

  view() {
    const m = this.maintenance;
    const cv = this.client.view();
    const g = this.guestSession;
    // An offline guest-code session shows like a normal session (name + countdown) and unlocks the desktop.
    const session = cv.session || (g ? { id: 'offline', displayName: g.name, remainingMs: Math.max(0, g.endsAt - this.now()), offline: true } : null);
    return {
      ...cv,
      session,
      phase: this.phase,
      maintenance: m ? { until: m.until, by: m.by, install: !!m.install, remainingMs: Math.max(0, m.until - this.now()) } : null,
      staffLockedMs: this.limiter.lockedForMs(),
    };
  }

  pushView() { this.sendUi({ type: 'view', view: this.view() }); this.emit('view', this.view()); }

  tick() {
    if (this.maintenance && this.now() >= this.maintenance.until) this.endMaintenance('time up', true);
    if (this.guestSession && this.now() >= this.guestSession.endsAt) { this.endGuestSession('time up'); return; }
    const s = this.client.session;
    if (!s && !this.maintenance && !this.guestSession) return;
    this.sendUi({
      type: 'timer',
      pcNumber: this.cfg.pcNumber,
      pcName: (this.client.server && this.client.server.pc && this.client.server.pc.name) || this.cfg.pcName || `PC ${this.cfg.pcNumber}`,
      remainingMs: s ? this.client.remainingMs() : (this.guestSession ? Math.max(0, this.guestSession.endsAt - this.now()) : 0),
      displayName: s ? s.displayName : (this.guestSession ? this.guestSession.name : ''),
      extend: s ? s.extend || null : null,
      maintenance: this.maintenance ? { until: this.maintenance.until, by: this.maintenance.by, remainingMs: Math.max(0, this.maintenance.until - this.now()) } : null,
    });
  }

  warningNotice(m) {
    const ext = this.client.session && this.client.session.extend;
    return {
      title: m === 1 ? '1 minute left' : `${m} minutes left`,
      text: (m === 1
        ? 'Your session ends in 1 minute. Save your work now – you will be logged out and everything on this PC will be erased.'
        : `Your session ends in ${m} minutes. Save your work to a USB stick, email or cloud storage – files left on this PC are erased.`)
        + (ext && ext.canExtend ? ` Need more time? Press “+${ext.minutes} min” on the timer.` : ''),
      level: m <= 1 ? 'danger' : m <= 5 ? 'warn' : 'info',
      autoCloseMs: m <= 1 ? 0 : 30_000,
    };
  }

  // ------------------------------------------------------------------ session end
  async endFlow(reason, ended = {}) {
    // Website names of the session that just ended (only when the library turned it on) – read after log-off, before the wipe.
    const info = this.sessionInfo && (!ended.sessionId || ended.sessionId === this.sessionInfo.id) ? { ...this.sessionInfo, endedAt: this.now() } : null;
    this.sessionInfo = null;
    if (this.ending) return;
    this.ending = true;
    this.phase = 'ending';
    this.pushView();
    this.log.info(`[session] ended (${reason})`);
    try {
      if (this.serviceMode) {
        const why = this.cleaner.refusal();
        if (why) {
          this.log.info(`[session] log-off and wipe skipped: ${why}`);
        } else {
          const sid = this.patronSession;
          if (sid !== null) {
            // The app ends this session itself: sign the guest back in automatically after the log-off.
            if (this.boot && this.boot.setForceAutoLogon) await this.boot.setForceAutoLogon(true).catch(() => {});
            this.forceAutoLogonOn = true;
            await this.win.logoff(sid);
            // Wait until the session is gone (the automatic sign-in will start a fresh one).
            const t0 = this.now();
            while (this.now() - t0 < 30_000) {
              const s = await this.win.consoleSession();
              if (!this.isPatron(s) || s.id !== sid) break;
              await new Promise((r) => setTimeout(r, 500));
            }
            this.patronSession = null;
          }
          if (info) await this.reportSites(info);
          // Apps staff installed during maintenance belong to the PC: remember them so the wipe keeps them.
          if (reason === 'maintenance ended' && this.cleaner.saveAppBaseline) await this.cleaner.saveAppBaseline().catch(() => {});
          if (reason === 'maintenance ended' && ended.install) {
            this.log.info('[cleanup] install mode ended: keeping everything on this PC (no wipe)');
          } else {
            await this.cleaner.wipeAll(); // nothing is locked now; the next sign-in wipes again
          }
        }
      } else {
        const r = await this.cleaner.endOfSession();
        if (r === 'logoff') return; // Windows is logging off; the app restarts at the next sign-in
      }
    } catch (e) {
      this.log.warn('[session] cleanup failed', e);
    } finally {
      this.ending = false;
    }
    this.phase = 'ready';
    this.pushView();
  }

  // ------------------------------------------------------------------ remote commands
  /** Commands from staff (dashboard): restart, shut down, wake a neighbour PC, register peripherals. */
  runCommand(cmd) {
    switch (cmd.type) {
      case 'restart':
      case 'shutdown': {
        const off = cmd.type === 'shutdown';
        const secs = cmd.delaySeconds ?? (off ? 30 : 15);
        this.log.info(`[command] ${cmd.type} in ${secs} s (requested by staff)`);
        this.sendUi({ type: 'notice', title: off ? 'This computer is shutting down' : 'This computer is restarting',
          text: `Library staff ${off ? 'switched this computer off' : 'restarted this computer'}. It ${off ? 'shuts down' : 'restarts'} in ${secs} seconds.`, level: 'warn' });
        if (this.cfg.devMode || process.platform !== 'win32') { this.log.info(`[command] devMode/non-Windows: not doing ${cmd.type}`); this.emit(cmd.type, secs); return; }
        const fn = off ? this.shutdownFn : this.restartFn;
        (fn || ((s) => require('child_process').execFile('shutdown.exe', [off ? '/s' : '/r', '/f', '/t', String(s), '/c', `${off ? 'Shut down' : 'Restart'} requested by library staff`], { windowsHide: true }, (e) => { if (e) this.log.warn(`[command] ${cmd.type} failed`, e.message); })))(secs);
        return;
      }
      case 'wake':
        this.log.info(`[command] sending Wake-on-LAN for ${cmd.mac}`);
        (this.wakeFn || require('../netinfo').sendWake)(cmd.mac, cmd.broadcast);
        return;
      case 'devices_scan':
        this.registerDevices();
        return;
      case 'apps_scan':
        this.reportApps().catch((e) => this.log.warn('[apps] scan', e.message));
        return;
      case 'app_remove':
        (async () => {
          const r = await this.cleaner.removeApp(cmd.name).catch((e) => ({ ok: false, result: e.message }));
          this.client.send({ type: 'app_result', name: cmd.name, ok: !!r.ok, result: r.result || '' });
          await this.reportApps().catch(() => {});
        })();
        return;
      case 'uninstall':
        this.uninstallSelf('dashboard');
        return;
      case 'admin_account':
        this.doAdminSwitch(`admin QR${cmd.by ? ` (${cmd.by})` : ''}`).then((r) => {
          if (!r.ok) this.log.warn('[admin-switch] admin QR refused:', r.error);
        }).catch((e) => this.log.warn('[admin-switch] admin QR', e.message));
        return;
      case 'admin_password_rotate':
        if (this.accountWatcher) this.accountWatcher.rotateNow();
        return;
      case 'admin_password_ack':
        if (this.accountWatcher) this.accountWatcher.acknowledged(cmd.account);
        return;
      default:
    }
  }

  // ------------------------------------------------------------------ apps & website names
  tracking() { return !!(this.client.server && this.client.server.tracking); }

  async reportSites(info) {
    if (!this.tracking()) return;
    const home = this.cleaner && this.cleaner.home;
    if (!home || !this.serviceMode) return; // only the patron profile of an installed PC, never a staff/dev profile
    try {
      const read = this.readSitesFn || ((o) => require('../activity').readBrowserSites(o));
      const sites = await read({ home, from: info.startedAt, to: info.endedAt, log: this.log });
      if (sites.length) this.client.send({ type: 'activity', sessionId: info.id, sites });
      this.log.info(`[activity] ${sites.length} website names reported for session ${info.id}`);
    } catch (e) { this.log.warn('[activity] reading browser history failed', e.message); }
  }

  // ------------------------------------------------------------------ peripherals
  /**
   * Registration (staff request, PC not in use): send the current watched devices once.
   * Watching: every 30 s compare with the registered keys and report only which of THOSE are missing.
   * A patron's own devices never leave the PC.
   */
  /** Send the guest account's installed apps to the dashboard (with a removable flag). */
  async reportApps() {
    if (!this.serviceMode || !this.cleaner || !this.cleaner.listAppsDetailed) return;
    const apps = await this.cleaner.listAppsDetailed();
    if (apps) this.client.send({ type: 'apps_list', apps });
  }

  async registerDevices() {
    if (this.client.session) { this.log.info('[devices] registration refused: a session is running'); return; }
    const list = await this.listDevices();
    if (!list) { this.log.warn('[devices] could not read the devices'); return; }
    this.client.send({ type: 'devices_list', devices: list });
    this.lastMissing = null;
  }

  async checkDevices() {
    const watch = this.client.server && this.client.server.devices;
    if (!Array.isArray(watch) || this.checkingDevices) return;
    this.checkingDevices = true;
    try {
      const present = await this.listDevices();
      if (!present) return; // can't read: never report everything as missing
      const miss = require('../devices').missing(watch, present).sort();
      const key = miss.join('\n');
      if (key !== this.lastMissing || this.now() - (this.lastDeviceReport || 0) > 5 * MIN) {
        if (this.client.send({ type: 'devices_status', missing: miss })) { this.lastMissing = key; this.lastDeviceReport = this.now(); }
      }
    } finally {
      this.checkingDevices = false;
    }
  }

  helperExe() {
    return process.env.LIBRARYPC_SERVICE_EXE || this.cfg.serviceExe
      || [path.join(process.resourcesPath || '', 'LibraryPCService.exe'), path.join(__dirname, '..', '..', 'service', 'bin', 'LibraryPCService.exe')].find((p) => fs.existsSync(p));
  }

  /** A device was plugged in or out: check right away, and once more a moment later (Windows updates its list in steps). */
  onDeviceChange() {
    clearTimeout(this.devTimerA); clearTimeout(this.devTimerB);
    this.devTimerA = setTimeout(() => this.checkDevices().catch(() => {}), 700);
    this.devTimerB = setTimeout(() => this.checkDevices().catch(() => {}), 3000);
  }

  listDevices() {
    if (this.listDevicesFn) return this.listDevicesFn();
    return require('../devices').listDevices(this.helperExe());
  }

  // ------------------------------------------------------------------ live screen view / remote control
  /**
   * The screen is captured and input is replayed by the lock UI on the patron's desktop; the agent only relays.
   * The UI asks the patron first when the server says so (ask: true) and always shows a red bar while staff watch.
   */
  onRemote(m) {
    if (m.type === 'remote_start') {
      if (!this.ui) {
        this.client.send({ type: 'remote_status', id: m.id, status: 'unavailable', reason: 'Nobody is signed in on this PC yet (the lock screen app is not running).' });
        return;
      }
      this.remote = { id: m.id, by: m.by };
      this.log.info(`[remote] ${m.by} opened the live screen view${m.ask ? ' (asking the patron)' : ''}`);
      this.sendUi({ type: 'remote', msg: m });
      return;
    }
    if (!this.remote || m.id !== this.remote.id) return;
    if (m.type === 'remote_stop') { this.log.info('[remote] view closed by staff'); this.remote = null; }
    this.sendUi({ type: 'remote', msg: m });
  }

  // ------------------------------------------------------------------ maintenance mode
  staffUnlock(password, minutes) {
    if (this.isUninstallCode(password)) { this.uninstallSelf('uninstall code at the PC'); return { ok: true, uninstall: true }; }
    if (this.isAdminCode(password)) return this.doAdminSwitch('admin code at the PC');
    if (this.isGuestCode(password)) return { ok: true, guestForm: true }; // the lock screen then asks for a name
    const locked = this.limiter.lockedForMs();
    if (locked) return { ok: false, error: `Too many wrong passwords. Try again in ${Math.ceil(locked / MIN)} min.` };
    if (!this.cfg.staffPasswordHash) return { ok: false, error: 'No staff password is set on this PC (staffPasswordHash in config.json).' };
    if (!verifyPassword(password, this.cfg.staffPasswordHash)) {
      this.limiter.fail();
      this.log.warn('[maintenance] wrong staff password');
      return { ok: false, error: 'Wrong password.' };
    }
    this.limiter.success();
    if (this.client.session) return { ok: false, error: 'A patron session is running. End it from the dashboard first.' };
    const m = Math.min(240, Math.max(5, parseInt(minutes, 10) || 30));
    this.startMaintenance(this.now() + m * MIN, 'staff password', true);
    return { ok: true, until: this.maintenance.until };
  }

  /**
   * Staff switch from the guest account to the admin account (staff password on the lock screen):
   * turn the guest auto-sign-in off and log the guest off so Windows shows the sign-in screen, where staff
   * sign in as the PC's admin account. Auto-sign-in is restored as soon as someone signs in (so the guest
   * comes back when the admin signs out), or after 10 minutes if nobody does.
   */
  async requestAdminSwitch(password) {
    if (this.isUninstallCode(password)) { this.uninstallSelf('uninstall code at the PC'); return { ok: true, uninstall: true }; }
    // The admin code (set in the dashboard) works here too, without a staff password.
    if (this.isAdminCode(password)) return this.doAdminSwitch('admin code at the PC');
    const locked = this.limiter.lockedForMs();
    if (locked) return { ok: false, error: `Too many wrong passwords. Try again in ${Math.ceil(locked / MIN)} min.` };
    if (!this.cfg.staffPasswordHash) return { ok: false, error: 'No staff password is set on this PC (staffPasswordHash in config.json).' };
    if (!verifyPassword(password, this.cfg.staffPasswordHash)) { this.limiter.fail(); this.log.warn('[admin-switch] wrong staff password'); return { ok: false, error: 'Wrong password.' }; }
    this.limiter.success();
    return this.doAdminSwitch('staff password');
  }

  /**
   * Sign the guest out and turn auto-sign-in off so staff can sign in to the Windows admin account; the guest
   * comes back when they sign out. Shared by the lock-screen staff dialog (staff password) and the admin QR
   * scan (authorised by the admin's own Google account – `by` names which).
   */
  async doAdminSwitch(by) {
    if (this.cfg.devMode) {
      // Test mode (npm run demo): nothing is signed out, but the staff can see the switch happen.
      this.log.info(`[admin-switch] test mode (${by}): would sign the guest out and show the admin account sign-in`);
      this.sendUi({ type: 'notice', title: 'Test mode: admin account', text: 'On an installed PC the guest is signed out now and the Windows sign-in for the admin account appears. Nothing is signed out in test mode.', level: 'info', autoCloseMs: 12000 });
      return { ok: true, simulated: true };
    }
    if (!this.serviceMode || process.platform !== 'win32' || !this.boot || !this.boot.setAutoLogon) return { ok: false, error: 'Switching to the admin account only works on an installed PC.' };
    if (this.client.session) return { ok: false, error: 'A patron session is running. End it from the dashboard first.' };
    const s = await this.win.consoleSession().catch(() => null);
    this.adminSwitch = { phase: 'waiting', deadline: this.now() + 10 * MIN };
    await this.boot.setAutoLogon(false);
    this.log.info(`[admin-switch] admin account requested (${by}): auto-sign-in off, logging the guest off`);
    if (s && s.id >= 0) await this.win.logoff(s.id).catch((e) => this.log.warn('[admin-switch] logoff', e.message));
    return { ok: true };
  }

  async endAdminSwitch() {
    if (!this.adminSwitch) return;
    this.adminSwitch = null;
    if (this.boot && this.boot.setAutoLogon) await this.boot.setAutoLogon(false).catch(() => {}); // no automatic sign-in: the account list shows
  }

  /** The app's own version ("1.14.0"), or null. */
  myVersion() { return require('../updater').parseVersion((this.client && this.client.version) || ''); }

  /** When the PC is free and the server offers a newer installer, download and install it (silent upgrade). */
  maybeUpdate() {
    if (!this.serviceMode || this.cfg.devMode || process.platform !== 'win32' || !this.updateDir) return;
    const u = this.client.server && this.client.server.update;
    if (!u || !u.version || !u.url) return;
    const mine = this.myVersion();
    const { cmpVersion, runUpdate } = require('../updater');
    if (!mine || cmpVersion(u.version, mine) <= 0) return; // nothing newer
    if (this.client.session || this.maintenance || (this.client.server && this.client.server.exam) || this.phase !== 'ready') return; // only when free
    if (this._updating) return;
    if (this._updateFailVer === u.version && this._updateFailAt && this.now() - this._updateFailAt < 30 * MIN) return; // back off after a failure
    this._updating = true;
    this.log.info(`[update] ${mine} -> ${u.version}`);
    runUpdate(u, { dir: this.updateDir, ca: this.cfg.ca, log: this.log })
      .catch((e) => { this._updating = false; this._updateFailAt = this.now(); this._updateFailVer = u.version; this.log.warn('[update] failed', e.message); });
  }

  /** Keep local hashes of the uninstall / guest / admin codes, so typing them at the PC works even offline. */
  syncUninstallCode() {
    const srv = this.client.server || {};
    this._syncCode('uninstall', srv.uninstallCode, this.uninstallFile, (h) => { this.uninstallHash = h; });
    this._syncCode('guest', srv.guestCode, this.guestCodeFile, (h) => { this.guestHash = h; });
    this._syncCode('admin', srv.adminCode, this.adminCodeFile, (h) => { this.adminHash = h; });
    // Remember the session length for guest-code sessions started while the server is unreachable.
    const mins = Number(srv.sessionMinutes);
    if (Number.isFinite(mins) && mins > 0 && mins !== this.sessionMinutes) {
      this.sessionMinutes = mins;
      try { if (this.sessionMinutesFile) fs.writeFileSync(this.sessionMinutesFile, String(mins)); } catch { /* next time */ }
    }
  }

  _syncCode(name, code, file, set) {
    const sig = code || '';
    if (sig === this[`_${name}Sig`]) return;
    this[`_${name}Sig`] = sig;
    const { hashPassword } = require('../maintenance');
    const hash = code ? hashPassword(code, 100_000) : null;
    set(hash);
    try { if (file) { if (hash) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, hash); } else fs.rmSync(file, { force: true }); } } catch { /* keep in memory */ }
  }

  /** Did staff type the uninstall code in the staff-password box? (Checked offline against the stored hash.) */
  isUninstallCode(entered) {
    return !!(this.uninstallHash && verifyPassword(String(entered || ''), this.uninstallHash));
  }
  isGuestCode(entered) { return !!(this.guestHash && verifyPassword(String(entered || ''), this.guestHash)); }
  isAdminCode(entered) { return !!(this.adminHash && verifyPassword(String(entered || ''), this.adminHash)); }

  // ---------------------------------------------------------------- guest-code sessions (work offline)
  /** Someone typed the guest code and their name: open a local session (works with no server) and log it. */
  startGuestSession(name) {
    const nm = String(name || '').trim().slice(0, 40);
    if (!nm) return { ok: false, error: 'Please enter a name.' };
    if (this.client.session) return { ok: false, error: 'This computer is already in use.' };
    if (this.maintenance) return { ok: false, error: 'This computer is in maintenance mode.' };
    if (this.guestSession) return { ok: false, error: 'A session is already running on this computer.' };
    const startedAt = this.now();
    const endsAt = startedAt + Math.max(5, this.sessionMinutes || 60) * MIN;
    const ref = `${this.cfg.pcId || 'pc'}-${startedAt}-${Math.random().toString(36).slice(2, 8)}`;
    this.guestSession = { ref, name: nm, startedAt, endsAt };
    this.persistGuestSession();
    this.appendOffline({ ref, name: nm, startedAt, endsAt, endedAt: null });
    this.log.info(`[guest] session for "${nm}" until ${new Date(endsAt).toISOString()}`);
    this.pushView();
    return { ok: true, endsAt };
  }

  async endGuestSession(reason) {
    const g = this.guestSession;
    if (!g) return;
    this.guestSession = null;
    this.persistGuestSession();
    this.finalizeOffline(g.ref, Math.min(this.now(), g.endsAt));
    this.log.info(`[guest] session ended (${reason})`);
    this.syncOfflineSessions();
    await this.endFlow('guest session ended'); // logs the guest off and wipes, like a normal session
  }

  persistGuestSession() {
    try { if (this.guestFile) { if (this.guestSession) fs.writeFileSync(this.guestFile, JSON.stringify(this.guestSession)); else fs.rmSync(this.guestFile, { force: true }); } } catch { /* keep in memory */ }
  }
  restoreGuestSession() {
    try {
      const g = JSON.parse(fs.readFileSync(this.guestFile, 'utf8'));
      if (g && g.endsAt > this.now()) this.guestSession = g;
      else if (g && g.ref) this.finalizeOffline(g.ref, g.endsAt); // ended while the PC was off
    } catch { /* none */ }
  }

  // The local log of guest sessions, uploaded to the server's history once it is reachable.
  appendOffline(entry) { this.offlineLog.push(entry); this.saveOffline(); }
  finalizeOffline(ref, endedAt) {
    const e = this.offlineLog.find((x) => x.ref === ref);
    if (e && e.endedAt == null) { e.endedAt = endedAt; this.saveOffline(); }
  }
  saveOffline() { try { if (this.offlineLogFile) fs.writeFileSync(this.offlineLogFile, JSON.stringify(this.offlineLog)); } catch { /* next time */ } }
  syncOfflineSessions() {
    if (!this.client || this.client.connection !== 'online') return;
    const ready = this.offlineLog.filter((e) => e.endedAt != null && !e.synced);
    if (ready.length) this.client.send({ type: 'offline_sessions', sessions: ready.map((e) => ({ ref: e.ref, name: e.name, startedAt: e.startedAt, endsAt: e.endsAt, endedAt: e.endedAt })) });
  }
  onOfflineAck(refs) {
    const set = new Set(refs || []);
    const before = this.offlineLog.length;
    this.offlineLog = this.offlineLog.filter((e) => !set.has(e.ref)); // saved on the server now: drop locally
    if (this.offlineLog.length !== before) this.saveOffline();
  }

  /** Remove the Library PC software from this computer. */
  uninstallSelf(by) {
    if (this._uninstalling) return;
    this._uninstalling = true;
    this.log.warn(`[uninstall] removing Library PC (${by})`);
    try { this.client.send({ type: 'uninstall_attempt', by: String(by || '') }); } catch { /* offline: can't notify */ }
    this.sendUi({ type: 'notice', title: 'Removing Library PC', text: 'Library staff are removing this software from this computer. It will restart to a normal Windows sign-in.', level: 'warn' });
    if (this.cfg.devMode || process.platform !== 'win32') { this.log.info('[uninstall] devMode/non-Windows: not actually uninstalling'); this.emit('uninstall', by); return; }
    (async () => {
      try { if (this.boot && this.boot.setAutoLogon) await this.boot.setAutoLogon(false); } catch { /* best effort */ }
      // Find the MSI product by name and uninstall it silently (this also stops and removes the service).
      const ps = `$ErrorActionPreference = 'SilentlyContinue'
        $k = Get-ChildItem 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall' |
          ForEach-Object { Get-ItemProperty $_.PSPath } | Where-Object { $_.DisplayName -eq 'Library PC' } | Select-Object -First 1
        if ($k -and $k.PSChildName -match '^\\{.+\\}$') { Start-Process msiexec.exe -ArgumentList '/x', $k.PSChildName, '/qn', '/norestart' -Wait }`;
      require('child_process').spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
    })();
  }

  startMaintenance(until, by, report, install = false) {
    if (!(until > this.now())) return;
    this.maintenance = { until, by, install: !!install };
    this.persistMaintenance();
    this.log.info(`[maintenance] ${install ? 'install mode ' : ''}on until ${new Date(until).toISOString()} (${by})`);
    if (report) this.client.send({ type: 'maintenance_started', until, by });
    this.pushView();
  }

  endMaintenance(reason, report) {
    if (!this.maintenance) return;
    const install = !!this.maintenance.install;
    this.maintenance = null;
    this.persistMaintenance();
    this.log.info(`[maintenance] off (${reason})`);
    if (report) this.client.send({ type: 'maintenance_ended', reason });
    // Normal maintenance: the account is logged off and wiped. Install mode: keep everything (the apps/changes stay).
    this.endFlow('maintenance ended', { install });
  }

  persistMaintenance() {
    if (!this.maintFile) return;
    try {
      if (this.maintenance) { fs.mkdirSync(path.dirname(this.maintFile), { recursive: true }); fs.writeFileSync(this.maintFile, JSON.stringify(this.maintenance)); } else fs.rmSync(this.maintFile, { force: true });
    } catch { /* best effort */ }
  }

  restoreMaintenance() {
    if (!this.maintFile) return;
    try {
      const m = JSON.parse(fs.readFileSync(this.maintFile, 'utf8'));
      if (m.until > this.now()) this.maintenance = m;
    } catch { /* none */ }
  }

  /** Sent with the server hello, so maintenance started while offline shows on the dashboard. */
  helloExtra() {
    return this.maintenance ? { maintenanceUntil: this.maintenance.until, maintenanceBy: this.maintenance.by } : {};
  }
}

// ---------------------------------------------------------------------- service entry point
/**
 * Every 10 s, give the Library PC processes in the patron's session (the lock screen / timer app and the
 * keyboard-block helper) a security descriptor that lets the patron see them in Task Manager but not end
 * them: "End task" answers "Access is denied". Admins can still end them from an elevated Task Manager.
 * Turn off with "protectProcesses": false in config.json.
 */
function startProtection(serviceExe, uiExe, cfg, log) {
  if (process.platform !== 'win32' || !serviceExe || cfg.protectProcesses === false) return null;
  const { helperRunner } = require('../accounts');
  const run = helperRunner(serviceExe);
  const names = [...new Set([path.basename(uiExe), path.basename(serviceExe)])];
  let warned = false;
  const tick = async () => {
    const r = await run(['--protect', ...names]);
    if (!r.ok && !warned) { warned = true; log.warn('[protect] could not protect the app processes', r.stderr || ''); }
  };
  setTimeout(tick, 3000);
  return setInterval(tick, 10_000);
}

async function main() {
  const os = require('os');
  const WebSocket = require('ws');
  const { loadConfig } = require('../config');
  const { PcClient } = require('../core');
  const { Cleaner } = require('../cleanup');
  const { createWin } = require('./winsession');
  const { createUiServer } = require('./ipc');

  const log = {
    info: (...a) => console.log(new Date().toISOString(), ...a),
    warn: (...a) => console.warn(new Date().toISOString(), ...a),
  };
  const { createBootstrap } = require('./bootstrap');
  const serviceExe = process.env.LIBRARYPC_SERVICE_EXE;
  if (!serviceExe) throw new Error('LIBRARYPC_SERVICE_EXE not set – the agent must be started by LibraryPCService.exe');
  const boot = createBootstrap({ log });

  // Unattended setup (MSI properties / Group Policy): config, enrollment, patron account. Retry until configured.
  let cfg;
  for (let attempt = 0; ; attempt++) {
    let result = { configured: false };
    try { result = await boot.apply(); } catch (e) { log.warn('[agent] setup step failed', e.message); }
    try {
      cfg = loadConfig(process.argv, path.join(__dirname, '..', '..'));
      break;
    } catch (e) {
      // New PC waiting to be placed by staff: show the setup QR on the locked lock screen.
      if (result.setup) return runSetupMode();
      if (attempt % 10 === 0) log.warn(`[agent] not configured yet (${e.message}). Set ServerUrl + EnrollmentCode via the MSI or Group Policy. Retrying every 60 s.`);
      if (result.configured) log.warn('[agent] setup reported configured but config.json is invalid');
      // While unconfigured, never leave a patron desktop open.
      const tmpWin = createWin({ serviceExe, uiExe: process.execPath, log });
      const s = await tmpWin.consoleSession().catch(() => ({ id: -1 }));
      const patron = String((result.settings && result.settings.PatronAccount) || 'Patron').toLowerCase();
      if (s.id >= 0 && String(s.user || '').toLowerCase() === patron) await tmpWin.logoff(s.id);
      await new Promise((r) => setTimeout(r, 60_000));
    }
  }
  /**
   * Setup mode: the PC is locked and shows a QR code until staff place it on the map (phone) or approve it in
   * the dashboard. The bootstrap keeps polling the server; once the device token arrives the agent exits and
   * the service host starts it again in normal mode.
   */
  async function runSetupMode() {
    const { SetupClient } = require('../setup');
    const scfg = loadConfig(process.argv, path.join(__dirname, '..', '..'), { allowNoToken: true });
    const sUiExe = scfg.uiExe || process.execPath;
    const swin = createWin({ serviceExe, uiExe: sUiExe, log });
    const cleaner = new Cleaner(scfg, log, { serviceMode: true, home: os.homedir(), sid: null, patronIsAdmin: false }); // no wipe before setup
    const client = new SetupClient({
      log,
      intervalMs: 5000,
      poll: async () => { const r = await boot.apply(); return { setup: r.setup, rejected: r.rejected, online: r.online, enrolled: r.configured ? { configured: true } : null }; },
    });
    const sagent = new Agent({ cfg: scfg, client, cleaner, win: swin, serviceMode: true, uiExe: sUiExe, log });
    sagent.onPatronSignIn = async () => {
      const prof = scfg.patronAccount ? await swin.profileOf(scfg.patronAccount) : null;
      if (prof) await boot.applyPatronPolicies(prof.sid); // same restrictions as in normal mode
    };
    client.on('enrolled', () => { log.info('[setup] placed by staff - restarting in normal mode'); setTimeout(() => process.exit(0), 300); });
    const sserver = createUiServer({ port: scfg.uiPort || undefined });
    sserver.on('connection', (conn) => sagent.attachUi(conn));
    await sserver.listen();
    sagent.start();
    startProtection(serviceExe, sUiExe, scfg, log);
    // Not linked yet: keep the Windows "Uninstall" button enabled so a PC installed by mistake is easy to remove.
    boot.setUninstallLock(false).catch(() => {});
    log.info('[setup] waiting for staff to place this PC (QR code on the screen)');
  }

  const uiExe = cfg.uiExe || process.execPath; // the agent runs inside "Library PC.exe" in Node mode
  const win = createWin({ serviceExe, uiExe, log });

  const resolveProfile = async () => {
    const profile = cfg.patronAccount ? await win.profileOf(cfg.patronAccount) : null;
    const patronIsAdmin = cfg.patronAccount ? await win.isLocalAdmin(cfg.patronAccount) : false;
    if (!profile) log.warn(`[agent] no Windows profile yet for "${cfg.patronAccount}" – wipe waits until the first sign-in`);
    if (patronIsAdmin) log.warn(`[agent] "${cfg.patronAccount}" is a local administrator – wipe disabled. Make it a standard user!`);
    return { profile, patronIsAdmin };
  };
  const first = await resolveProfile();
  const cleaner = new Cleaner(cfg, log, { serviceMode: true, home: first.profile ? first.profile.path : os.homedir(), sid: first.profile ? first.profile.sid : null, patronIsAdmin: first.patronIsAdmin, appBaselineFile: path.join(cfg.stateDir, 'apps-baseline.json') });

  let agent;
  const version = (() => { try { return require('../../package.json').version; } catch { return 'unknown'; } })();
  const client = new PcClient(cfg, { WebSocket, stateFile: path.join(cfg.stateDir, 'session.json'), version: `${version} (service)`, helloExtra: () => agent.helloExtra() });
  agent = new Agent({ cfg, client, cleaner, win, serviceMode: true, uiExe, log });
  agent.boot = boot; // for the "switch to the admin account" action (toggles the guest auto-sign-in)
  // Only the guest (no password) and the admin account: watch account changes, undo/rotate passwords, report who did it.
  const { AccountWatcher, helperRunner } = require('../accounts');
  agent.accountWatcher = new AccountWatcher({ run: helperRunner(serviceExe), clearGuestPassword: (a) => boot.clearPatronPassword(a), client, cfg, stateFile: path.join(cfg.stateDir, 'accounts.json'), log });
  setTimeout(() => agent.accountWatcher.check(), 20_000);
  setInterval(() => agent.accountWatcher.check(), 60_000);
  // Task Manager for patrons is a dashboard setting; remember the last value for when the server can't be reached.
  const policyFile = path.join(cfg.stateDir, 'policy.json');
  const savedPolicy = (() => { try { return JSON.parse(fs.readFileSync(policyFile, 'utf8')); } catch { return {}; } })();
  let lastTaskManager = savedPolicy.taskManager !== undefined ? !!savedPolicy.taskManager : true;
  let lastSecurityLevel = savedPolicy.securityLevel === 'low' ? 'low' : 'high';
  // The current patron lockdown settings from the server, remembered locally so they survive an offline restart.
  const policyNow = () => {
    const s = client.server;
    if (s && typeof s.taskManager === 'boolean') lastTaskManager = s.taskManager;
    if (s && (s.securityLevel === 'low' || s.securityLevel === 'high')) lastSecurityLevel = s.securityLevel;
    try { fs.writeFileSync(policyFile, JSON.stringify({ taskManager: lastTaskManager, securityLevel: lastSecurityLevel })); } catch { /* next time */ }
    // In low security the Task Manager is allowed whatever the Task Manager sub-toggle says.
    return { taskManager: lastSecurityLevel === 'low' ? true : lastTaskManager, securityLevel: lastSecurityLevel };
  };
  let applied = null; // { sid, taskManager, securityLevel } last written into the patron's hive
  // At every patron sign-in: pick up the profile (it exists after the first sign-in) and re-apply the restrictions.
  agent.onPatronSignIn = async () => {
    const { profile, patronIsAdmin } = await resolveProfile();
    if (profile) { cleaner.home = path.resolve(profile.path); cleaner.sid = profile.sid; }
    cleaner.patronIsAdmin = patronIsAdmin;
    const deploy = await boot.deploySettings().catch(() => ({}));
    const apply = deploy.ApplyPatronPolicies === undefined ? true : Number(deploy.ApplyPatronPolicies) !== 0;
    if (apply && profile) {
      const pol = policyNow();
      await boot.applyPatronPolicies(profile.sid, pol);
      applied = { sid: profile.sid, ...pol };
    }
    if (profile) setTimeout(() => agent.reportApps().catch(() => {}), 25_000); // let the desktop settle, then list apps for the dashboard
  };
  // An admin changed the security level or the Task Manager setting: re-apply to the signed-in patron.
  setInterval(() => {
    const pol = policyNow();
    if (applied && (applied.taskManager !== pol.taskManager || applied.securityLevel !== pol.securityLevel)) {
      Object.assign(applied, pol);
      boot.applyPatronPolicies(applied.sid, pol).catch(() => {});
    }
  }, 30_000);
  startProtection(serviceExe, uiExe, cfg, log);
  // This PC is linked to the dashboard now: disable the Windows "Uninstall" button so Library PC can only be
  // removed the sanctioned ways (dashboard button or the offline uninstall code). Until a PC is linked, the
  // button stays enabled so a mistaken install is easy to remove.
  boot.setUninstallLock(true).catch(() => {});
  // Pick up Group Policy changes (new server URL, staff password, …) every 30 minutes.
  setInterval(() => { boot.apply().catch((e) => log.warn('[agent] periodic setup', e.message)); }, 30 * 60_000);

  const server = createUiServer({ port: cfg.uiPort || undefined });
  server.on('connection', (conn) => agent.attachUi(conn));
  await server.listen();
  agent.start();
  log.info(`[agent] running as ${os.userInfo().username}; PC #${cfg.pcNumber}; server ${cfg.serverUrl}`);

  const shutdown = () => { agent.stop(); server.close(); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('uncaughtException', (e) => { log.warn('[agent] uncaught', e); process.exit(1); }); // service host restarts us
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { Agent };
