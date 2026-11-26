'use strict';
/**
 * Domain logic: PCs, device tokens, reservations, sessions, waiting queue, rules and settings.
 * Everything that changes state goes through here so the rules live in one place.
 *
 * Concurrency: every state change runs under one in-process lock and inside one database
 * transaction; unique indexes in PostgreSQL enforce the core invariants as a second line of defence.
 * Events are emitted only after the transaction commits:
 *   'pc'          (pcId)                 – state of one PC changed (push new state to that PC + admins)
 *   'end'         (pcId, sessionId, why) – a session ended; the PC must log out and wipe
 *   'notify'      (userId, payload)      – phone notification { title, body, url, tag }
 *   'maintenance' (pcId, until, by) / 'maintenance-end' (pcId)
 *   'pc-revoked'  (pcId)                 – device token changed/revoked: drop that PC's connection
 *   'changed'     ()                     – anything changed (admin dashboards refresh)
 */
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { AsyncLocalStorage } = require('async_hooks');

const MIN = 60_000;
const DAY = 86400_000;

const DEFAULT_SETTINGS = {
  session_minutes: '60',        // maximum length of a session
  arrival_minutes: '10',        // how long a reservation waits for the patron
  warn_minutes: '10,5,1',       // warnings shown on the PC
  walkup_enabled: '1',          // scanning a free PC's lock-screen QR without a reservation books that PC
  daily_limit_minutes: '0',     // per account per day; 0 = unlimited
  daily_max_sessions: '0',      // per account per day; 0 = unlimited
  extension_enabled: '1',       // patrons may extend when nobody is waiting
  extension_minutes: '30',      // minutes added per extension
  max_extensions: '1',          // extensions per session
  extend_window_minutes: '15',  // extension is offered in the last N minutes of a session
  queue_enabled: '1',           // waiting line when all PCs are busy
  opening_time: '',             // "09:00" – blank = no restriction
  closing_time: '',             // "20:45" – every PC locks at this time
  min_session_minutes: '10',    // refuse a booking if less than this is left before closing
  history_days: '365',          // delete session history, logs and inactive accounts older than this; 0 = keep
  lock_message: 'Scan the QR code with your phone to get a computer.',
  auto_update: '1',             // PCs update the app themselves to the newest installer when they are free
  security_level: 'high',       // 'high' = full lockdown; 'low' = patrons may use Task Manager/Settings/etc. (still can't install apps or remove the app)
};

const SETTING_KEYS = {
  sessionMinutes: 'session_minutes', arrivalMinutes: 'arrival_minutes', warnMinutes: 'warn_minutes',
  walkupEnabled: 'walkup_enabled', dailyLimitMinutes: 'daily_limit_minutes', dailyMaxSessions: 'daily_max_sessions',
  extensionEnabled: 'extension_enabled', extensionMinutes: 'extension_minutes', maxExtensions: 'max_extensions',
  extendWindowMinutes: 'extend_window_minutes', queueEnabled: 'queue_enabled', historyDays: 'history_days',
  openingTime: 'opening_time', closingTime: 'closing_time', minSessionMinutes: 'min_session_minutes', lockMessage: 'lock_message',
  remoteView: 'remote_view', installPage: 'install_page',
  activityTracking: 'activity_tracking', activityDays: 'activity_days',
  manageAdminPassword: 'manage_admin_password', adminAccount: 'admin_account',
  taskManager: 'task_manager', autoUpdate: 'auto_update', securityLevel: 'security_level',
};
// Live screen view / remote control from the dashboard:
//   ask    – during a patron's session the patron must allow it on the PC (default)
//   notify – no question, but the PC always shows a red "staff can see this screen" bar
//   silent – no question and no bar: the person at the PC is not told (disclose this in your posted policy)
//   off    – disabled
const REMOTE_VIEW = ['ask', 'notify', 'silent', 'off'];
const BOOLEAN_SETTINGS = new Set(['walkupEnabled', 'extensionEnabled', 'queueEnabled', 'installPage', 'activityTracking', 'manageAdminPassword', 'taskManager', 'autoUpdate']);

class AppError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

class Library extends EventEmitter {
  constructor(db, { secret, publicUrl, now = () => Date.now() }) {
    super();
    this.db = db;
    this.secret = secret;
    this.publicUrl = publicUrl;
    this.now = now;
    this.online = new Map();      // pcId -> true while its WebSocket is connected
    this.codeFails = new Map();   // pcId -> { fails, lockedUntil }
    this.raw = { ...DEFAULT_SETTINGS };
    this.lastWaiting = null;
    this.wasOpen = null;
    this.lastPurge = 0;
    this.lockAls = new AsyncLocalStorage();
    this.lockChain = Promise.resolve();
  }

  async init() {
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      await this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', [k, v]);
    }
    for (const r of await this.db.all('SELECT key, value FROM settings')) this.raw[r.key] = r.value;
    await this.loadStaff();
    return this;
  }

  // ------------------------------------------------------------------ locking & events
  /** Run fn under the global lock, in one transaction. Re-entrant. */
  async locked(fn) {
    if (this.lockAls.getStore()) return this.db.tx(fn);
    const prev = this.lockChain;
    let release;
    this.lockChain = new Promise((r) => { release = r; });
    await prev;
    try {
      return await this.lockAls.run(true, () => this.db.tx(fn));
    } finally {
      release();
    }
  }

  /** Emit after the current transaction commits, outside the lock. */
  fire(event, ...args) {
    this.db.afterCommit(() => this.lockAls.exit(() => this.emit(event, ...args)));
  }

  // ---------------------------------------------------------------- settings (cached in memory)
  settings() {
    const s = this.raw;
    return {
      sessionMinutes: clampInt(s.session_minutes, 5, 600, 60),
      arrivalMinutes: clampInt(s.arrival_minutes, 1, 120, 10),
      warnMinutes: String(s.warn_minutes).split(',').map((x) => parseInt(x, 10)).filter((x) => x > 0).sort((a, b) => b - a),
      walkupEnabled: s.walkup_enabled === '1',
      dailyLimitMinutes: clampInt(s.daily_limit_minutes, 0, 1440, 0),
      dailyMaxSessions: clampInt(s.daily_max_sessions, 0, 100, 0),
      extensionEnabled: s.extension_enabled === '1',
      extensionMinutes: clampInt(s.extension_minutes, 5, 240, 30),
      maxExtensions: clampInt(s.max_extensions, 0, 10, 1),
      extendWindowMinutes: clampInt(s.extend_window_minutes, 1, 600, 15),
      queueEnabled: s.queue_enabled === '1',
      historyDays: clampInt(s.history_days, 0, 3650, 365),
      openingTime: validHHMM(s.opening_time) ? s.opening_time : '',
      closingTime: validHHMM(s.closing_time) ? s.closing_time : '',
      minSessionMinutes: clampInt(s.min_session_minutes, 1, 120, 10),
      lockMessage: String(s.lock_message || ''),
      remoteView: REMOTE_VIEW.includes(s.remote_view) ? s.remote_view : 'ask',
      installPage: s.install_page !== '0',
      activityTracking: s.activity_tracking === '1',       // record app + website names (off unless turned on)
      activityDays: clampInt(s.activity_days, 1, 365, 30),
      manageAdminPassword: s.manage_admin_password === '1', // the service sets + rotates the PCs' admin password (shown to admins)
      taskManager: s.task_manager !== '0',                 // patrons may open Task Manager (Library PC itself can't be ended)
      autoUpdate: s.auto_update !== '0',                   // PCs update the app themselves when free
      securityLevel: s.security_level === 'low' ? 'low' : 'high', // how locked down the patron desktop is
      adminAccount: String(s.admin_account || '').trim().slice(0, 20),  // '' = the PC's only enabled admin account // public /install page with the PC installer (on unless turned off)
    };
  }

  updateSettings(patch, actor) {
    return this.locked(async () => {
      const p = patch || {};
      const cur = this.settings();
      const open = p.openingTime ?? cur.openingTime;
      const close = p.closingTime ?? cur.closingTime;
      for (const k of ['openingTime', 'closingTime']) if (p[k] && !validHHMM(p[k])) throw new AppError('bad_request', `${k} must be HH:MM`);
      if (open && close && open >= close) throw new AppError('bad_request', 'Opening time must be before closing time.');
      if (p.remoteView !== undefined && !REMOTE_VIEW.includes(p.remoteView)) throw new AppError('bad_request', 'remoteView must be ask, notify, silent or off');
      if (p.securityLevel !== undefined && !['low', 'high'].includes(p.securityLevel)) throw new AppError('bad_request', 'securityLevel must be low or high');
      for (const [k, v] of Object.entries(p)) {
        if (!SETTING_KEYS[k]) continue;
        let val = v;
        if (BOOLEAN_SETTINGS.has(k)) val = v ? '1' : '0';
        else if (k === 'warnMinutes') val = Array.isArray(v) ? v.join(',') : String(v);
        val = String(val ?? '');
        await this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [SETTING_KEYS[k], val]);
        this.raw[SETTING_KEYS[k]] = val;
      }
      await this.audit(actor, 'settings.update', JSON.stringify(p));
      if (!this.settings().queueEnabled) await this.clearQueue('removed', 'The waiting line was turned off by staff. Please try again later.');
      await this.tick();
      for (const pc of await this.listPcs()) this.fire('pc', pc.id);
      this.fire('changed');
      return this.settings();
    });
  }

  // ---------------------------------------------------------------- uninstall code (super admin)
  // A code staff can type in the staff-password box at a PC to remove the Library PC software, even with no
  // connection to the server. The code is stored on each PC (as a hash) so it works offline.
  uninstallCode() { return String(this.raw.uninstall_code || ''); }
  setUninstallCode(code, actor) {
    return this.locked(async () => {
      const c = String(code ?? '').trim().slice(0, 40);
      if (c && c.length < 4) throw new AppError('bad_request', 'The uninstall code must be at least 4 characters (or empty to turn it off).');
      await this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', ['uninstall_code', c]);
      this.raw.uninstall_code = c;
      await this.audit(actor, 'uninstall_code.set', c ? 'set/changed' : 'cleared');
      for (const pc of await this.listPcs()) this.fire('pc', pc.id);
      this.fire('changed');
      return { code: c };
    });
  }

  // Two offline codes typed in the lock-screen Staff box. They never remove the app (unlike the uninstall code):
  //   guest code  -> a name form, then a local guest session (works while the server is down; logged and synced)
  //   admin code  -> switch to the Windows admin account
  // Synced to every PC (clientState) and kept as a local hash on the PC so they work with no connection.
  guestCode() { return String(this.raw.guest_code || ''); }
  adminCode() { return String(this.raw.admin_code || ''); }

  // A background image for the PC lock screen (asset id). Shown behind the corner button when a PC is free.
  lockBackground() { return String(this.raw.lock_background || ''); }
  setLockBackground(assetId, actor) {
    return this.locked(async () => {
      const id = String(assetId ?? '').trim();
      if (id && !/^[a-f0-9]{32}$/.test(id)) throw new AppError('bad_request', 'Bad image id.');
      await this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', ['lock_background', id]);
      this.raw.lock_background = id;
      await this.audit(actor, 'lock_background.set', id ? 'set' : 'cleared');
      for (const pc of await this.listPcs()) this.fire('pc', pc.id);
      this.fire('changed');
      return { assetId: id };
    });
  }

  /** A PC reports that someone is removing Library PC (dashboard, uninstall code, or the Windows uninstaller). */
  async reportUninstall(pcId, by) {
    const pc = await this.getPc(pcId).catch(() => null);
    await this.audit(`${pcId} (pc)`, 'app.uninstall_attempt', String(by || '').slice(0, 80));
    this.fire('app-alert', { pcId, pcName: pc ? pc.name : pcId, zone: pc ? pc.location || '' : '', by: String(by || '').slice(0, 80), at: this.now() });
  }
  setAccessCode(which, code, actor) {
    const key = which === 'admin' ? 'admin_code' : 'guest_code';
    return this.locked(async () => {
      const c = String(code ?? '').trim().slice(0, 40);
      if (c && c.length < 4) throw new AppError('bad_request', 'The code must be at least 4 characters (or empty to turn it off).');
      if (c && (c === this.uninstallCode() || c === (which === 'admin' ? this.guestCode() : this.adminCode()))) throw new AppError('bad_request', 'That code is already used for something else. Pick a different one.');
      await this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, c]);
      this.raw[key] = c;
      await this.audit(actor, `${key}.set`, c ? 'set/changed' : 'cleared');
      for (const pc of await this.listPcs()) this.fire('pc', pc.id);
      this.fire('changed');
      return { code: c };
    });
  }

  /** Remove the Library PC software from a PC from the dashboard. */
  removeLibraryPc(pcId, actor) {
    return this.locked(async () => {
      const pc = await this.mustPc(pcId);
      if (!this.online.has(pcId)) throw new AppError('pc_offline', 'This PC is offline. It can be removed when the PC is on, or with the uninstall code at the PC.');
      await this.audit(actor, 'pc.uninstall', pc.name);
      this.fire('command', pcId, { type: 'uninstall' });
      return { ok: true };
    });
  }

  // ---------------------------------------------------------------- opening hours
  hours(t = this.now()) {
    const s = this.settings();
    const openAt = s.openingTime ? atLocalTime(t, s.openingTime) : null;
    const closeAt = s.closingTime ? atLocalTime(t, s.closingTime) : null;
    let open = true;
    if (openAt !== null && t < openAt) open = false;
    if (closeAt !== null && t >= closeAt) open = false;
    let opensAt = null;
    if (!open && openAt !== null) opensAt = t < openAt ? openAt : openAt + DAY;
    return { open, openAt, closeAt, opensAt };
  }

  closedMessage(h = this.hours()) {
    return h.opensAt ? `Computers open at ${hhmm(h.opensAt)}.` : 'Computers are closed for today.';
  }

  async minutesFor(userId) {
    const s = this.settings();
    const t = this.now();
    const h = this.hours(t);
    if (!h.open) throw new AppError('closed', `The library is closed. ${this.closedMessage(h)}`);
    let minutes = s.sessionMinutes;
    if (h.closeAt !== null) {
      const left = Math.floor((h.closeAt - t) / MIN);
      if (left < s.minSessionMinutes) throw new AppError('closed', `The library closes at ${hhmm(h.closeAt)} – no more computer bookings today.`);
      minutes = Math.min(minutes, left);
    }
    if (userId) {
      const lim = this.limitsFor(await this.getUser(userId));
      if (lim.dailyLimitMinutes > 0) minutes = Math.min(minutes, lim.dailyLimitMinutes - await this.minutesUsedToday(userId));
    }
    return minutes;
  }

  /** Daily limits for one patron: their own override if staff set one, else the library-wide setting. */
  limitsFor(user) {
    const s = this.settings();
    const pick = (own, dflt) => (own === null || own === undefined ? dflt : own);
    return {
      dailyMaxSessions: pick(user && user.daily_max_sessions, s.dailyMaxSessions),
      dailyLimitMinutes: pick(user && user.daily_limit_minutes, s.dailyLimitMinutes),
      custom: !!user && (user.daily_max_sessions !== null || user.daily_limit_minutes !== null),
    };
  }

  // ---------------------------------------------------------------- PCs
  listPcs() { return this.db.all('SELECT * FROM pcs ORDER BY number'); }
  getPc(id) { return this.db.one('SELECT * FROM pcs WHERE id = ?', [id]); }

  async mustPc(id) {
    const pc = await this.getPc(id);
    if (!pc) throw new AppError('not_found', 'Unknown PC');
    return pc;
  }

  addPcs(list, actor) {
    return this.locked(async () => {
      let added = 0;
      for (const p of list) {
        const r = await this.db.run('INSERT INTO pcs(id, number, name, location, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
          [p.id, p.number, p.name || `PC ${p.number}`, p.location || '', this.now()]);
        added += r.rowCount;
      }
      await this.audit(actor, 'pc.add', `${added} PCs`);
      this.fire('changed');
      return added;
    });
  }

  updatePc(id, { name, location }, actor) {
    return this.locked(async () => {
      const pc = await this.mustPc(id);
      const nm = name !== undefined ? String(name).trim().slice(0, 30) : pc.name;
      if (!nm) throw new AppError('bad_request', 'The name cannot be empty.');
      if (nm.toLowerCase() !== pc.name.toLowerCase() && await this.db.one('SELECT 1 FROM pcs WHERE LOWER(name) = LOWER(?) AND id <> ?', [nm, id])) {
        throw new AppError('conflict', `Another PC is already called "${nm}".`);
      }
      await this.db.run('UPDATE pcs SET name = ?, location = ? WHERE id = ?', [nm, location !== undefined ? String(location).slice(0, 60) : pc.location, id]);
      await this.audit(actor, 'pc.update', id);
      this.fire('pc', id);
      this.fire('changed');
    });
  }

  deletePc(id, actor) {
    return this.locked(async () => {
      await this.mustPc(id);
      if (await this.openSessionForPc(id) || await this.pendingReservationForPc(id)) throw new AppError('conflict', 'PC is in use or reserved');
      const wasOnline = this.online.has(id);
      await this.db.run('DELETE FROM pcs WHERE id = ?', [id]);
      await this.audit(actor, 'pc.delete', id);
      // Online: the PC gets the uninstall command first, then its connection is closed (see realtime).
      // Offline: the record and token are gone, so the app stays on the machine until it is uninstalled there.
      if (wasOnline) this.fire('pc-removed', id); else this.fire('pc-revoked', id);
      this.fire('changed');
      return { uninstallSent: wasOnline };
    });
  }

  setDisabled(id, disabled, reason, actor) {
    return this.locked(async () => {
      await this.mustPc(id);
      await this.db.run('UPDATE pcs SET disabled = ?, disabled_reason = ? WHERE id = ?', [disabled ? 1 : 0, disabled ? (reason || '') : '', id]);
      if (disabled) {
        const r = await this.pendingReservationForPc(id);
        if (r) await this.closeReservation(r.id, 'cancelled', actor);
        const s = await this.openSessionForPc(id);
        if (s) await this.endSession(s.id, 'pc_disabled', actor);
      }
      await this.audit(actor, disabled ? 'pc.disable' : 'pc.enable', `${id} ${reason || ''}`.trim());
      this.fire('pc', id);
      this.fire('changed');
      if (!disabled) await this.processQueue();
    });
  }

  /** A PC's WebSocket connected (after device-token authentication) or disconnected. */
  async setOnline(id, online, version = null) {
    if (online) this.online.set(id, true);
    else this.online.delete(id);
    if (online && version) await this.db.run('UPDATE pcs SET last_seen = ?, client_version = ? WHERE id = ?', [this.now(), String(version).slice(0, 60), id]);
    else await this.db.run('UPDATE pcs SET last_seen = ? WHERE id = ?', [this.now(), id]);
    this.emit('changed');
    if (online) await this.processQueue();
  }

  touch(id) {
    return this.db.run('UPDATE pcs SET last_seen = ? WHERE id = ?', [this.now(), id]).catch(() => {});
  }

  async pcState(id) {
    const pc = await this.getPc(id);
    if (!pc) return null;
    const session = await this.openSessionForPc(id);
    const reservation = session ? null : await this.pendingReservationForPc(id);
    const exam = session && session.exam_id ? await this.getExam(session.exam_id) : (session ? null : await this.examForPc(id));
    let state = 'free';
    if (pc.disabled) state = 'disabled';
    else if (session) state = session.exam_id ? 'exam' : 'in_use';
    else if (exam) state = 'exam';
    else if (this.inMaintenance(pc)) state = 'maintenance';
    else if (reservation) state = 'reserved';
    else if (!this.hours().open) state = 'closed';
    return { pc, state, session, reservation, exam, online: this.online.has(id) };
  }

  /** Message pushed to a PC client describing what to display. */
  async clientState(id) {
    const st = await this.pcState(id);
    if (!st) return null;
    const s = this.settings();
    const t = this.now();
    const out = {
      type: 'state',
      state: st.state,
      pc: { id: st.pc.id, number: st.pc.number, name: st.pc.name },
      lockMessage: s.lockMessage,
      disabledReason: st.pc.disabled_reason || '',
      closedMessage: st.state === 'closed' ? this.closedMessage() : '',
      maintenance: st.state === 'maintenance' ? { until: st.pc.maintenance_until, by: st.pc.maintenance_by, install: !!st.pc.maintenance_install } : null,
      warnMinutes: s.warnMinutes,
      tracking: s.activityTracking,
      taskManager: s.taskManager,
      securityLevel: s.securityLevel,
      accounts: { manageAdmin: s.manageAdminPassword, adminAccount: s.adminAccount }, // guest + admin account policy // the PC records app + website names (and says so on the lock screen)
      uninstallCode: this.uninstallCode(), // typed in the staff box to remove Library PC (works offline)
      guestCode: this.guestCode(), // typed in the staff box: name form -> local guest session (works offline)
      adminCode: this.adminCode(), // typed in the staff box: switch to the Windows admin account (works offline)
      sessionMinutes: s.sessionMinutes, // how long a guest-code session lasts when the server is unreachable
      lockBackground: this.lockBackground() ? `${this.publicUrl}/api/map/asset/${this.lockBackground()}` : null, // admin-chosen lock-screen background
      update: (s.autoUpdate && this.latestInstaller) ? this.latestInstaller : null, // { version, url, sha256 } – the PC updates itself when free
      devices: this.deviceWatchList(st.pc), // the library's own peripherals this PC must watch
      serverTime: t,
      show: this.showFor(id), // a synchronized image / audio / video show, or null
      qrUrl: null,
      session: null,
      reservation: null,
      exam: null,
    };
    if (st.state === 'free' || st.state === 'reserved') out.qrUrl = this.pcQrUrl(id);
    if (st.exam) {
      // Held for an exam: before the window show a countdown + keypad; once a candidate has started, open the exam.
      const open = !!(st.session && st.session.exam_id);
      out.exam = this.examPayload(st.exam, open ? 'open' : (t >= st.exam.starts_at ? 'ready' : 'waiting'), { session: open ? st.session : null });
    }
    if (st.session) {
      const u = st.session.user_id ? await this.getUser(st.session.user_id) : null;
      const ext = await this.extendCheck(st.session);
      out.session = {
        id: st.session.id,
        displayName: u ? firstName(u.name || u.email) : (st.session.guest_label || 'Guest'),
        remainingMs: Math.max(0, st.session.ends_at - t),
        endsAt: st.session.ends_at,
        canExtend: ext.ok, extendMinutes: ext.minutes || 0, extendReason: ext.ok ? '' : ext.reason,
      };
    }
    if (st.reservation) out.reservation = { arriveByRemainingMs: Math.max(0, st.reservation.arrive_by - t) };
    return out;
  }

  // ---------------------------------------------------------------- device tokens & enrollment
  // Every PC has its own random device token. Only its SHA-256 is stored; the token is shown once.
  async authenticateDevice(token) {
    if (typeof token !== 'string' || !/^lpc_[A-Za-z0-9_-]{40,}$/.test(token)) return null;
    return this.db.one('SELECT * FROM pcs WHERE token_hash = ?', [sha256(token)]);
  }

  issueDeviceToken(pcId, actor) {
    return this.locked(async () => {
      await this.mustPc(pcId);
      const token = `lpc_${crypto.randomBytes(32).toString('base64url')}`;
      await this.db.run('UPDATE pcs SET token_hash = ?, token_created_at = ? WHERE id = ?', [sha256(token), this.now(), pcId]);
      await this.audit(actor, 'pc.token_issue', pcId);
      this.fire('pc-revoked', pcId); // the old token's connection is dropped
      this.fire('changed');
      return token;
    });
  }

  revokeDeviceToken(pcId, actor) {
    return this.locked(async () => {
      await this.mustPc(pcId);
      await this.db.run('UPDATE pcs SET token_hash = NULL, token_created_at = NULL WHERE id = ?', [pcId]);
      await this.audit(actor, 'pc.token_revoke', pcId);
      this.fire('pc-revoked', pcId);
      this.fire('changed');
    });
  }

  /** A code an admin gives to the PC setup script; it can enroll up to maxUses PCs before it expires. */
  createEnrollmentCode({ hours = 24, maxUses = 250 } = {}, actor) {
    return this.locked(async () => {
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let raw = '';
      for (let i = 0; i < 12; i++) raw += alphabet[crypto.randomInt(alphabet.length)];
      const code = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
      const t = this.now();
      const h = clampInt(hours, 1, 24 * 14, 24);
      const uses = clampInt(maxUses, 1, 5000, 250);
      await this.db.run('INSERT INTO enrollment_codes(code_hash, created_by, created_at, expires_at, max_uses) VALUES (?, ?, ?, ?, ?)',
        [sha256(code), actor, t, t + h * 3600_000, uses]);
      await this.audit(actor, 'enroll.code_create', `${h} h, ${uses} uses`);
      return { code, expiresAt: t + h * 3600_000, maxUses: uses };
    });
  }

  enrollmentCodes() {
    return this.db.all('SELECT id, created_by, created_at, expires_at, max_uses, uses FROM enrollment_codes WHERE expires_at > ? ORDER BY id DESC', [this.now()]);
  }

  revokeEnrollmentCode(id, actor) {
    return this.locked(async () => {
      await this.db.run('UPDATE enrollment_codes SET expires_at = ? WHERE id = ?', [this.now(), id]);
      await this.audit(actor, 'enroll.code_revoke', String(id));
    });
  }

  /** setup-pc.ps1: exchange an enrollment code for this PC's device token (re-enrolling rotates it). */
  enroll(code, { number, name, location }, from = '') {
    return this.locked(async () => {
      const t = this.now();
      const row = await this.db.one('SELECT * FROM enrollment_codes WHERE code_hash = ?', [sha256(String(code || '').trim().toUpperCase())]);
      if (!row || row.expires_at <= t || row.uses >= row.max_uses) throw new AppError('forbidden', 'Invalid or expired enrollment code.');
      const n = parseInt(number, 10);
      if (!(n > 0 && n < 100000)) throw new AppError('bad_request', 'Invalid PC number');
      await this.db.run('UPDATE enrollment_codes SET uses = uses + 1 WHERE id = ?', [row.id]);
      let pc = await this.db.one('SELECT * FROM pcs WHERE number = ?', [n]);
      // A PC that already has a token can't be taken over with a code (that would knock the real PC offline).
      // To re-install / re-image: staff first revoke its token ("Allow re-enrollment" in the dashboard).
      if (pc && pc.token_hash) throw new AppError('conflict', `${pc.name} (#${n}) is already enrolled. Revoke its device token in the dashboard first to enroll it again.`);
      if (!pc) {
        const id = `PC-${String(n).padStart(3, '0')}`;
        await this.db.run('INSERT INTO pcs(id, number, name, location, created_at) VALUES (?, ?, ?, ?, ?)',
          [id, n, String(name || `PC ${n}`).slice(0, 60), String(location || '').slice(0, 60), t]);
        pc = await this.getPc(id);
      }
      const token = `lpc_${crypto.randomBytes(32).toString('base64url')}`;
      await this.db.run('UPDATE pcs SET token_hash = ?, token_created_at = ? WHERE id = ?', [sha256(token), t, pc.id]);
      await this.audit(`enrollment (${from})`, 'pc.enroll', pc.id);
      this.fire('pc-revoked', pc.id);
      this.fire('changed');
      return { pcId: pc.id, number: pc.number, name: pc.name, deviceToken: token };
    });
  }

  // ------------------------------------------------------------ QR tokens
  qrToken(pcId, windowOffset = 0) {
    const w = Math.floor(this.now() / (2 * MIN)) - windowOffset;
    return crypto.createHmac('sha256', this.secret).update(`qr:${pcId}:${w}`).digest('base64url').slice(0, 12);
  }

  pcQrUrl(pcId) {
    return `${this.publicUrl}/p/${encodeURIComponent(pcId)}?t=${this.qrToken(pcId)}`;
  }

  verifyQrToken(pcId, token) {
    if (typeof token !== 'string') return false;
    for (let i = 0; i <= 2; i++) {
      const expect = this.qrToken(pcId, i);
      if (token.length === expect.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expect))) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- users (email + name only)
  getUser(id) { return this.db.one('SELECT * FROM users WHERE id = ?', [id]); }

  async upsertUser({ email, name }) {
    const e = String(email || '').trim().toLowerCase();
    if (!e.includes('@')) throw new AppError('bad_request', 'Invalid email');
    const t = this.now();
    return this.db.one(`INSERT INTO users(email, name, created_at, last_login) VALUES (?, ?, ?, ?)
                        ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name, last_login = EXCLUDED.last_login RETURNING *`,
    [e, String(name || '').slice(0, 100), t, t]);
  }

  setBanned(userId, banned, reason, actor) {
    return this.locked(async () => {
      const u = await this.getUser(userId);
      if (!u) throw new AppError('not_found', 'Unknown user');
      await this.db.run('UPDATE users SET banned = ?, ban_reason = ? WHERE id = ?', [banned ? 1 : 0, banned ? (reason || '') : '', userId]);
      if (banned) {
        const st = await this.userStatus(userId);
        if (st.reservation) await this.closeReservation(st.reservation.id, 'cancelled', actor);
        if (st.session) await this.endSession(st.session.id, 'admin', actor);
        const q = await this.queueEntry(userId);
        if (q) await this.closeQueueEntry(q.id, 'removed', 'blocked');
      }
      await this.audit(actor, banned ? 'user.ban' : 'user.unban', `${u.email} ${reason || ''}`.trim());
      this.fire('changed');
    });
  }

  /** Staff sets this patron's own daily limits; null = back to the library-wide setting. */
  setUserLimits(userId, { dailyMaxSessions = null, dailyLimitMinutes = null }, actor) {
    return this.locked(async () => {
      const u = await this.getUser(userId);
      if (!u) throw new AppError('not_found', 'Unknown user');
      const norm = (v, max) => (v === null || v === undefined || v === '' ? null : clampInt(v, 0, max, 0));
      const ms = norm(dailyMaxSessions, 100);
      const mm = norm(dailyLimitMinutes, 1440);
      await this.db.run('UPDATE users SET daily_max_sessions = ?, daily_limit_minutes = ? WHERE id = ?', [ms, mm, userId]);
      await this.audit(actor, 'user.limits', `${u.email}: sessions/day=${ms ?? 'default'}, minutes/day=${mm ?? 'default'}`);
      this.fire('changed');
      return this.limitsFor(await this.getUser(userId));
    });
  }

  /**
   * Delete a patron's personal data (privacy request, by the patron or by staff). The account (email, name),
   * login cookies, place in line and notification endpoints are deleted; past sessions stay only as anonymous
   * statistics (no link to a person).
   */
  deleteUser(userId, actor) {
    return this.locked(async () => {
      const u = await this.getUser(userId);
      if (!u) throw new AppError('not_found', 'Unknown user');
      const st = await this.userStatus(userId);
      if (st.session) await this.endSession(st.session.id, actor === u.email ? 'user' : 'admin', actor);
      if (st.reservation) await this.closeReservation(st.reservation.id, 'cancelled', actor);
      if (u.banned) throw new AppError('conflict', 'This account is blocked. Unblock it first if its data should be deleted (a block needs the email to work).');
      await this.db.run('DELETE FROM users WHERE id = ?', [userId]); // sessions/reservations keep no link (ON DELETE SET NULL)
      // The activity log mentions patrons by email; remove those mentions too.
      await this.db.run("UPDATE audit SET actor = 'deleted patron' WHERE actor = ?", [u.email]);
      await this.db.run("UPDATE audit SET detail = REPLACE(detail, ?, 'deleted patron') WHERE detail LIKE ?", [u.email, `%${u.email}%`]);
      await this.audit(actor === u.email ? 'patron (self)' : actor, 'user.delete', `account #${userId} deleted`);
      await this.afterQueueChange();
      this.fire('changed');
    });
  }

  /** Everything staff need about one patron: account, limits, totals and session history. */
  async userDetail(userId) {
    const u = await this.getUser(userId);
    if (!u) throw new AppError('not_found', 'Unknown user');
    const t = this.now();
    const one = (sql, a) => this.db.one(sql, a);
    const totals = await one(`SELECT COUNT(*) n, COALESCE(SUM(COALESCE(ended_at, LEAST(ends_at, ?)) - started_at), 0) ms
                              FROM sessions WHERE user_id = ?`, [t, userId]);
    const last30 = await one('SELECT COUNT(*) n FROM sessions WHERE user_id = ? AND started_at >= ?', [userId, t - 30 * DAY]);
    const noShows = await one("SELECT COUNT(*) n FROM reservations WHERE user_id = ? AND status = 'expired'", [userId]);
    const history = await this.db.all(`
      SELECT s.id, s.pc_id, p.number pc_number, p.name pc_name, p.location pc_zone, s.started_at, s.ends_at, s.ended_at, s.end_reason, s.extensions
      FROM sessions s LEFT JOIN pcs p ON p.id = s.pc_id WHERE s.user_id = ? ORDER BY s.started_at DESC LIMIT 200`, [userId]);
    const devs = await this.deviceEventsBySession(history.map((h) => h.id));
    for (const h of history) h.devices = devs.get(Number(h.id)) || [];
    const status = await this.userStatusView(userId);
    return {
      user: { id: u.id, email: u.email, name: u.name, banned: !!u.banned, banReason: u.ban_reason, createdAt: u.created_at, lastLogin: u.last_login },
      limits: { ...this.limitsFor(u), ownDailyMaxSessions: u.daily_max_sessions, ownDailyLimitMinutes: u.daily_limit_minutes, defaults: { dailyMaxSessions: this.settings().dailyMaxSessions, dailyLimitMinutes: this.settings().dailyLimitMinutes } },
      totals: { sessions: totals.n, minutes: Math.round(totals.ms / MIN), sessionsLast30Days: last30.n, noShows: noShows.n, sessionsToday: status.sessionsToday, minutesToday: status.usedTodayMinutes },
      now: { reservation: status.reservation, session: status.session, queue: status.queue },
      history,
    };
  }

  async checkEligible(user) {
    if (user.banned) throw new AppError('banned', 'Your account is not allowed to book computers. Please ask at the desk.');
    const s = this.limitsFor(user);
    if (s.dailyMaxSessions > 0 && await this.sessionsToday(user.id) >= s.dailyMaxSessions) {
      throw new AppError('limit', `You have had your ${s.dailyMaxSessions} computer session${s.dailyMaxSessions > 1 ? 's' : ''} for today. Come back tomorrow!`);
    }
    if (s.dailyLimitMinutes > 0 && await this.minutesUsedToday(user.id) >= s.dailyLimitMinutes - 1) {
      throw new AppError('limit', `You have used your ${s.dailyLimitMinutes} minutes for today. Come back tomorrow!`);
    }
  }

  // ---------------------------------------------------- reservations/sessions
  pendingReservationForPc(pcId) { return this.db.one("SELECT * FROM reservations WHERE pc_id = ? AND status = 'pending'", [pcId]); }
  openSessionForPc(pcId) { return this.db.one('SELECT * FROM sessions WHERE pc_id = ? AND ended_at IS NULL', [pcId]); }

  async userStatus(userId) {
    const reservation = await this.db.one("SELECT * FROM reservations WHERE user_id = ? AND status = 'pending'", [userId]);
    const session = await this.db.one('SELECT * FROM sessions WHERE user_id = ? AND ended_at IS NULL', [userId]);
    return { reservation, session };
  }

  async userStatusView(userId) {
    const { reservation, session } = await this.userStatus(userId);
    const t = this.now();
    const s = this.limitsFor(await this.getUser(userId));
    const h = this.hours(t);
    const out = {
      serverTime: t, reservation: null, session: null, queue: null,
      usedTodayMinutes: await this.minutesUsedToday(userId), sessionsToday: await this.sessionsToday(userId),
      dailyLimitMinutes: s.dailyLimitMinutes, dailyMaxSessions: s.dailyMaxSessions,
      hours: { open: h.open, closeAt: h.closeAt, opensAt: h.opensAt, message: h.open ? '' : this.closedMessage(h) },
    };
    if (reservation) {
      const pc = await this.getPc(reservation.pc_id);
      out.reservation = {
        id: reservation.id, pcId: pc.id, pcNumber: pc.number, pcName: pc.name, location: pc.location,
        code: reservation.code, durationMinutes: reservation.duration_min, fromQueue: reservation.source === 'queue', ticket: reservation.ticket,
        arriveBy: reservation.arrive_by, arriveByRemainingMs: Math.max(0, reservation.arrive_by - t),
      };
    }
    if (session) {
      const pc = await this.getPc(session.pc_id);
      const ext = await this.extendCheck(session);
      out.session = {
        id: session.id, pcId: pc.id, pcNumber: pc.number, pcName: pc.name,
        startedAt: session.started_at, endsAt: session.ends_at, remainingMs: Math.max(0, session.ends_at - t),
        extensions: session.extensions, canExtend: ext.ok, extendMinutes: ext.minutes || 0, extendReason: ext.ok ? '' : ext.reason,
      };
    }
    const q = await this.queueEntry(userId);
    if (q) out.queue = { id: q.id, joinedAt: q.created_at, ticket: q.ticket, ...await this.queuePosition(q) };
    return out;
  }

  async minutesUsedToday(userId) {
    const rows = await this.db.all('SELECT started_at, ends_at, ended_at FROM sessions WHERE user_id = ? AND started_at >= ?', [userId, startOfLocalDay(this.now())]);
    let ms = 0;
    for (const r of rows) ms += Math.max(0, (r.ended_at ?? r.ends_at) - r.started_at);
    return Math.round(ms / MIN);
  }

  async sessionsToday(userId) {
    return (await this.db.one('SELECT COUNT(*) n FROM sessions WHERE user_id = ? AND started_at >= ?', [userId, startOfLocalDay(this.now())])).n;
  }

  /** PCs a patron may be given: online, enabled, not in maintenance, no reservation, no session. */
  async freeOnlinePcs() {
    const rows = await this.db.all(`
      SELECT p.* FROM pcs p
      WHERE p.disabled = 0
        AND (p.maintenance_until IS NULL OR p.maintenance_until <= ?)
        AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.pc_id = p.id AND r.status = 'pending')
        AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.pc_id = p.id AND s.ended_at IS NULL)
      ORDER BY p.number`, [this.now()]);
    const held = await this.heldExamPcIds();
    return rows.filter((p) => this.online.has(p.id) && !held.has(p.id));
  }

  reserve(userId, { pcId = null, source = 'entrance' } = {}) {
    return this.locked(async () => {
      const user = await this.getUser(userId);
      if (!user) throw new AppError('not_found', 'Unknown user');
      const cur = await this.userStatus(userId);
      if (cur.session || cur.reservation) return { existing: true };
      const myQueue = await this.queueEntry(userId);
      const waiting = await this.waitingCount();
      const s = this.settings();

      if (pcId) {
        const head = await this.queueHead();
        if (waiting > 0 && !(head && head.user_id === userId)) {
          throw new AppError('queue_active', myQueue
            ? `Other people are ahead of you in the waiting line (you are #${(await this.queuePosition(myQueue)).position}). We'll notify you.`
            : 'People are waiting for a computer. Scan the QR code at the entrance to join the waiting line.');
        }
        await this.checkEligible(user);
        const pc = (await this.freeOnlinePcs()).find((p) => p.id === pcId);
        if (!pc) throw new AppError('pc_busy', 'This computer is not available right now.');
        const rid = await this.createReservation(user, pc, await this.minutesFor(userId), source);
        if (myQueue) await this.db.run("UPDATE queue SET status = 'assigned', closed_at = ?, reservation_id = ? WHERE id = ?", [this.now(), rid, myQueue.id]);
        this.fire('pc', pc.id);
        this.fire('changed');
        await this.afterQueueChange();
        return { existing: false, reservationId: rid, pcId: pc.id };
      }

      if (myQueue) return { existing: true, queued: true };
      await this.checkEligible(user);
      await this.minutesFor(userId); // throws when closed
      const free = await this.freeOnlinePcs();
      if (!free.length || waiting > 0) {
        if (!s.queueEnabled) throw new AppError('full', 'All computers are busy right now. Please try again in a few minutes.');
        await this.db.run("INSERT INTO queue(user_id, status, created_at, ticket) VALUES (?, 'waiting', ?, ?)", [userId, this.now(), await this.nextTicket()]);
        await this.audit(user.email, 'queue.join', `position ${waiting + 1}`);
        this.fire('changed');
        await this.afterQueueChange();
        await this.processQueue();
        return { existing: false, queued: true };
      }
      const pc = free[crypto.randomInt(free.length)];
      const rid = await this.createReservation(user, pc, await this.minutesFor(userId), source);
      this.fire('pc', pc.id);
      this.fire('changed');
      return { existing: false, reservationId: rid, pcId: pc.id };
    });
  }

  async createReservation(user, pc, minutes, source, ticket = null) {
    const t = this.now();
    const s = this.settings();
    const tk = ticket || await this.nextTicket();
    const r = await this.db.one(`INSERT INTO reservations(user_id, pc_id, code, status, duration_min, created_at, arrive_by, source, ticket)
                                 VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?) RETURNING id`,
    [user.id, pc.id, await this.newCode(), minutes, t, t + s.arrivalMinutes * MIN, source, tk]);
    await this.audit(user.email, 'reservation.create', `${pc.id} ${minutes}min (${source})`);
    // Announce on the TV screens: "Youssef -> B-07" (or the ticket number), so people find their PC.
    this.fire('assigned', { pcId: pc.id, pcName: pc.name, zone: pc.location || '', ticket: tk, firstName: firstName(user.name || ''), at: t });
    return r.id;
  }

  /** Daily ticket numbers, shared by reservations and the waiting line (1, 2, 3 … from midnight). */
  async nextTicket() {
    const start = startOfLocalDay(this.now());
    const r = await this.db.one(`SELECT COALESCE(MAX(t), 0) m FROM (
      SELECT ticket t FROM reservations WHERE created_at >= ? UNION ALL SELECT ticket FROM queue WHERE created_at >= ?) x`, [start, start]);
    return (r.m || 0) + 1;
  }

  async newCode() {
    for (let i = 0; i < 50; i++) {
      const c = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      if (!await this.db.one("SELECT 1 FROM reservations WHERE code = ? AND status = 'pending'", [c])) return c;
    }
    throw new Error('Could not generate a unique code');
  }

  async confirmCode(pcId, code) {
    const t = this.now();
    const f = this.codeFails.get(pcId);
    if (f && f.lockedUntil > t) throw new AppError('locked', `Too many wrong codes. Try again in ${Math.ceil((f.lockedUntil - t) / 1000)} s.`);
    const digits = typeof code === 'string' && /^\d{6}$/.test(code);
    const r = await this.pendingReservationForPc(pcId);
    // Exam PC (no normal reservation): accept the exam code once the window has started.
    const exam = r ? null : await this.examForPc(pcId, t);
    if (exam) {
      const open = t >= exam.starts_at && t < this.examWindowEnd(exam);
      const m = open ? this.examCodeMatch(exam, code) : { ok: false };
      if (!m.ok) {
        const nf = { fails: (f && f.lockedUntil > t - MIN ? f.fails : 0) + 1, lockedUntil: 0 };
        if (nf.fails >= 5) { nf.lockedUntil = t + MIN; nf.fails = 0; }
        this.codeFails.set(pcId, nf);
        const msg = !open ? `The exam has not started yet (opens ${new Date(exam.starts_at).toLocaleString()}).`
          : m.used ? 'This exam code has already been used.'
            : 'That exam code is not right. Ask the person running the exam.';
        throw new AppError('bad_code', msg);
      }
      this.codeFails.delete(pcId);
      return this.startExamSession(pcId, exam, m.candidate);
    }
    const ok = r && digits && crypto.timingSafeEqual(Buffer.from(code), Buffer.from(r.code));
    if (!ok) {
      const nf = { fails: (f && f.lockedUntil > t - MIN ? f.fails : 0) + 1, lockedUntil: 0 };
      if (nf.fails >= 5) { nf.lockedUntil = t + MIN; nf.fails = 0; }
      this.codeFails.set(pcId, nf);
      throw new AppError('bad_code', r ? 'That code is not right. Check the code on your phone.' : 'This computer has no reservation. Scan the QR code to get one.');
    }
    this.codeFails.delete(pcId);
    return this.startSession(r.id);
  }

  scanPc(userId, pcId, token) {
    return this.locked(async () => {
      const pc = await this.mustPc(pcId);
      if (!this.verifyQrToken(pcId, token)) throw new AppError('qr_expired', 'This QR code has expired. Please scan the code on the screen again.');
      const user = await this.getUser(userId);
      if (user.banned) throw new AppError('banned', 'Your account is not allowed to book computers. Please ask at the desk.');
      const cur = await this.userStatus(userId);
      if (cur.session) {
        if (cur.session.pc_id === pcId) return { result: 'already_in_session' };
        const other = await this.getPc(cur.session.pc_id);
        throw new AppError('other_session', `You already have a session on ${other.name}.`);
      }
      if (cur.reservation) {
        if (cur.reservation.pc_id === pcId) { await this.startSession(cur.reservation.id); return { result: 'started' }; }
        const other = await this.getPc(cur.reservation.pc_id);
        throw new AppError('wrong_pc', `This is ${pc.name}. Your reserved computer is ${other.name}.`, { pcNumber: other.number, pcName: other.name });
      }
      if (!this.settings().walkupEnabled) throw new AppError('no_reservation', 'Please scan the QR code at the entrance to get a computer.');
      const r = await this.reserve(userId, { pcId, source: 'walkup' });
      await this.startSession(r.reservationId);
      return { result: 'started' };
    });
  }

  startSession(reservationId) {
    return this.locked(async () => {
      const r = await this.db.one('SELECT * FROM reservations WHERE id = ?', [reservationId]);
      if (!r || r.status !== 'pending') throw new AppError('conflict', 'Reservation is no longer valid.');
      const pc = await this.getPc(r.pc_id);
      if (pc.disabled) throw new AppError('pc_busy', 'This computer is out of service.');
      if (await this.openSessionForPc(r.pc_id)) throw new AppError('pc_busy', 'This computer is already in use.');
      const t = this.now();
      const h = this.hours(t);
      if (!h.open) throw new AppError('closed', `The library is closed. ${this.closedMessage(h)}`);
      let minutes = r.duration_min;
      let endsAt = t + minutes * MIN;
      // Never past closing; a session cut short by closing runs right up to it.
      if (h.closeAt !== null && endsAt > h.closeAt - MIN) { endsAt = h.closeAt; minutes = Math.floor((endsAt - t) / MIN); }
      await this.db.run("UPDATE reservations SET status = 'started', closed_at = ? WHERE id = ?", [t, r.id]);
      const ins = await this.db.one('INSERT INTO sessions(reservation_id, user_id, pc_id, started_at, ends_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
        [r.id, r.user_id, r.pc_id, t, endsAt]);
      const u = r.user_id ? await this.getUser(r.user_id) : null;
      await this.audit(u ? u.email : 'staff', 'session.start', `${r.pc_id} ${minutes}min`);
      this.fire('pc', r.pc_id);
      this.fire('changed');
      return { sessionId: ins.id, pcId: r.pc_id };
    });
  }

  staffStartSession(pcId, minutes, label, actor) {
    return this.locked(async () => {
      const pc = await this.mustPc(pcId);
      if (pc.disabled) throw new AppError('pc_busy', 'PC is disabled');
      if (await this.openSessionForPc(pcId)) throw new AppError('pc_busy', 'PC is already in use');
      const h = this.hours();
      if (!h.open) throw new AppError('closed', `Outside opening hours. ${this.closedMessage(h)}`);
      const pending = await this.pendingReservationForPc(pcId);
      if (pending) await this.closeReservation(pending.id, 'cancelled', actor, { skipQueue: true });
      const m = clampInt(minutes, 1, 600, this.settings().sessionMinutes);
      const t = this.now();
      const endsAt = h.closeAt !== null ? Math.min(t + m * MIN, h.closeAt) : t + m * MIN;
      await this.db.run('INSERT INTO sessions(pc_id, guest_label, started_at, ends_at) VALUES (?, ?, ?, ?)', [pcId, String(label || 'Guest').slice(0, 40), t, endsAt]);
      await this.audit(actor, 'session.staff_start', `${pcId} ${m}min ${label || ''}`.trim());
      this.fire('pc', pcId);
      this.fire('changed');
    });
  }

  /**
   * A PC uploads the guest-code sessions it ran while the server was unreachable. They go straight into the
   * history (ended), deduped by the PC's own offline_ref so a re-sync never doubles them. Each: { ref, name,
   * startedAt, endsAt, endedAt }.
   */
  recordOfflineSessions(pcId, list) {
    return this.locked(async () => {
      await this.mustPc(pcId);
      let saved = 0;
      for (const s of (Array.isArray(list) ? list : []).slice(0, 200)) {
        const ref = String(s.ref || '').slice(0, 64);
        const startedAt = Number(s.startedAt);
        if (!ref || !Number.isFinite(startedAt)) continue;
        const name = String(s.name || 'Guest').slice(0, 40) || 'Guest';
        const endsAt = Number.isFinite(Number(s.endsAt)) ? Number(s.endsAt) : startedAt + 60 * MIN;
        const endedAt = Number.isFinite(Number(s.endedAt)) ? Number(s.endedAt) : endsAt;
        await this.db.run(
          `INSERT INTO sessions(pc_id, guest_label, started_at, ends_at, ended_at, end_reason, source, offline_ref)
           VALUES (?, ?, ?, ?, ?, 'offline', 'offline', ?)
           ON CONFLICT (pc_id, offline_ref) WHERE offline_ref IS NOT NULL
           DO UPDATE SET ended_at = EXCLUDED.ended_at, guest_label = EXCLUDED.guest_label`,
          [pcId, name, startedAt, endsAt, endedAt, ref]);
        saved += 1;
      }
      if (saved) { await this.audit(`${pcId} (pc)`, 'session.offline_sync', `${saved} offline session(s)`); this.fire('changed'); }
      return { saved };
    });
  }

  async renameSession(id, label, actor) {
    const r = await this.db.one('SELECT id FROM sessions WHERE id = ?', [Number(id)]);
    if (!r) throw new AppError('not_found', 'Session not found.');
    await this.db.run('UPDATE sessions SET guest_label = ? WHERE id = ?', [String(label || '').slice(0, 40), Number(id)]);
    await this.audit(actor, 'session.rename', `${id}: ${label}`);
    this.fire('changed');
    return { ok: true };
  }

  async deleteSession(id, actor) {
    await this.db.run('DELETE FROM sessions WHERE id = ?', [Number(id)]);
    await this.audit(actor, 'session.delete', String(id));
    this.fire('changed');
    return { ok: true };
  }

  closeReservation(id, status, actor, { skipQueue = false } = {}) {
    return this.locked(async () => {
      const r = await this.db.one('SELECT * FROM reservations WHERE id = ?', [id]);
      if (!r || r.status !== 'pending') return false;
      await this.db.run('UPDATE reservations SET status = ?, closed_at = ? WHERE id = ?', [status, this.now(), id]);
      await this.audit(actor, `reservation.${status}`, r.pc_id);
      if (status === 'expired' && r.user_id) {
        const pc = await this.getPc(r.pc_id);
        this.fire('notify', r.user_id, { title: 'Reservation expired', body: `${pc ? pc.name : 'Your PC'} was given to someone else because the session wasn't started in time.`, url: '/r', tag: 'reservation' });
      }
      this.fire('pc', r.pc_id);
      this.fire('changed');
      if (!skipQueue) await this.processQueue();
      return true;
    });
  }

  cancelReservationForUser(userId) {
    return this.locked(async () => {
      const { reservation } = await this.userStatus(userId);
      if (!reservation) throw new AppError('not_found', 'No reservation to cancel.');
      await this.closeReservation(reservation.id, 'cancelled', (await this.getUser(userId)).email);
    });
  }

  endSession(sessionId, reason, actor) {
    return this.locked(async () => {
      const s = await this.db.one('SELECT * FROM sessions WHERE id = ?', [sessionId]);
      if (!s || s.ended_at) return false;
      await this.db.run('UPDATE sessions SET ended_at = ?, end_reason = ? WHERE id = ?', [this.now(), reason, sessionId]);
      await this.audit(actor, 'session.end', `${s.pc_id} (${reason})`);
      this.fire('end', s.pc_id, sessionId, reason);
      this.fire('pc', s.pc_id);
      this.fire('changed');
      await this.processQueue();
      return true;
    });
  }

  endSessionForUser(userId) {
    return this.locked(async () => {
      const { session } = await this.userStatus(userId);
      if (!session) throw new AppError('not_found', 'No active session.');
      await this.endSession(session.id, 'user', (await this.getUser(userId)).email);
    });
  }

  extendSession(sessionId, minutes, actor) {
    return this.locked(async () => {
      const s = await this.db.one('SELECT * FROM sessions WHERE id = ? AND ended_at IS NULL', [sessionId]);
      if (!s) throw new AppError('not_found', 'Session not found');
      const m = clampInt(minutes, -600, 600, 0);
      let ends = Math.max(this.now() + 30_000, s.ends_at + m * MIN);
      const h = this.hours();
      if (h.closeAt !== null && ends > h.closeAt) ends = Math.max(this.now() + 30_000, h.closeAt);
      await this.db.run('UPDATE sessions SET ends_at = ? WHERE id = ?', [ends, sessionId]);
      await this.audit(actor, 'session.extend', `${s.pc_id} ${m >= 0 ? '+' : ''}${m}min`);
      this.fire('pc', s.pc_id);
      this.fire('changed');
    });
  }

  async extendCheck(session) {
    const s = this.settings();
    const t = this.now();
    if (!s.extensionEnabled || s.maxExtensions === 0) return { ok: false, reason: 'Sessions cannot be extended.' };
    if (!session.user_id) return { ok: false, reason: 'Ask staff if you need more time.' };
    if (session.extensions >= s.maxExtensions) {
      return { ok: false, reason: s.maxExtensions === 1 ? 'You have already extended this session once.' : `You have used all ${s.maxExtensions} extensions.` };
    }
    const rem = session.ends_at - t;
    if (rem > s.extendWindowMinutes * MIN) return { ok: false, reason: `You can extend in the last ${s.extendWindowMinutes} minutes of your session.`, later: true };
    if (await this.waitingCount() > 0) return { ok: false, reason: 'People are waiting for a computer, so this session can\'t be extended.' };
    let add = s.extensionMinutes;
    const h = this.hours(t);
    if (h.closeAt !== null) add = Math.min(add, Math.floor((h.closeAt - session.ends_at) / MIN));
    if (add < 5 && h.closeAt !== null && session.ends_at + 5 * MIN > h.closeAt) return { ok: false, reason: `The library closes at ${hhmm(h.closeAt)}.` };
    const lim = this.limitsFor(await this.getUser(session.user_id));
    if (lim.dailyLimitMinutes > 0) add = Math.min(add, lim.dailyLimitMinutes - await this.minutesUsedToday(session.user_id));
    if (add < 5) return { ok: false, reason: 'You have reached your daily time limit.' };
    return { ok: true, minutes: add };
  }

  patronExtend(sessionId, actor) {
    return this.locked(async () => {
      const fresh = await this.db.one('SELECT * FROM sessions WHERE id = ? AND ended_at IS NULL', [sessionId]);
      if (!fresh) throw new AppError('not_found', 'No active session.');
      const c = await this.extendCheck(fresh);
      if (!c.ok) throw new AppError('extend_denied', c.reason);
      await this.db.run('UPDATE sessions SET ends_at = ends_at + ?, extensions = extensions + 1 WHERE id = ?', [c.minutes * MIN, fresh.id]);
      await this.audit(actor, 'session.extend_patron', `${fresh.pc_id} +${c.minutes}min`);
      this.fire('pc', fresh.pc_id);
      this.fire('changed');
      return { minutes: c.minutes, pcId: fresh.pc_id };
    });
  }

  async extendForUser(userId) {
    const { session } = await this.userStatus(userId);
    if (!session) throw new AppError('not_found', 'No active session.');
    return this.patronExtend(session.id, (await this.getUser(userId)).email);
  }

  async extendForPc(pcId) {
    const session = await this.openSessionForPc(pcId);
    if (!session) throw new AppError('not_found', 'No active session.');
    return this.patronExtend(session.id, `${pcId} (pc)`);
  }

  // ---------------------------------------------------------------- maintenance mode
  inMaintenance(pc) { return !!(pc && pc.maintenance_until && pc.maintenance_until > this.now()); }

  startMaintenance(pcId, { minutes = 30, until = null, by = 'staff', notifyPc = true, install = false } = {}, actor = 'staff') {
    return this.locked(async () => {
      const pc = await this.mustPc(pcId);
      if (pc.disabled) throw new AppError('conflict', 'This PC is out of service. Put it back in service first.');
      if (notifyPc && !this.online.has(pcId)) throw new AppError('pc_offline', 'This PC is offline, so it cannot be unlocked remotely. Use the staff password on the PC.');
      if (await this.openSessionForPc(pcId)) throw new AppError('conflict', 'A patron session is running on this PC. End it first.');
      const t = this.now();
      const end = until || t + clampInt(minutes, 5, 240, 30) * MIN;
      if (!(end > t)) throw new AppError('bad_request', 'Maintenance end is in the past.');
      const r = await this.pendingReservationForPc(pcId);
      if (r) {
        await this.closeReservation(r.id, 'cancelled', actor, { skipQueue: true });
        if (r.user_id) this.fire('notify', r.user_id, { title: 'Your PC needs maintenance', body: `Sorry – ${pc.name} needs maintenance. Please scan the entrance QR code again for another computer.`, url: '/r', tag: 'reservation' });
      }
      await this.db.run('UPDATE pcs SET maintenance_until = ?, maintenance_by = ?, maintenance_install = ? WHERE id = ?', [end, String(by).slice(0, 60), install ? 1 : 0, pcId]);
      await this.audit(actor, install ? 'pc.install_start' : 'pc.maintenance_start', `${pcId} until ${new Date(end).toISOString()} (${by})`);
      if (notifyPc) this.fire('maintenance', pcId, end, by, !!install);
      this.fire('pc', pcId);
      this.fire('changed');
      return { until: end };
    });
  }

  endMaintenance(pcId, actor = 'staff', { notifyPc = true } = {}) {
    return this.locked(async () => {
      const pc = await this.mustPc(pcId);
      if (!pc.maintenance_until) return false;
      await this.db.run("UPDATE pcs SET maintenance_until = NULL, maintenance_by = '', maintenance_install = 0 WHERE id = ?", [pcId]);
      await this.audit(actor, pc.maintenance_install ? 'pc.install_end' : 'pc.maintenance_end', pcId);
      if (notifyPc) this.fire('maintenance-end', pcId);
      this.fire('pc', pcId);
      this.fire('changed');
      await this.processQueue();
      return true;
    });
  }

  // ---------------------------------------------------------------- remote actions
  /** Lock a PC now: ends its session or maintenance (the PC logs off and is wiped). */
  lockPc(pcId, actor) {
    return this.locked(async () => {
      const pc = await this.mustPc(pcId);
      const s = await this.openSessionForPc(pcId);
      if (s) { await this.endSession(s.id, 'admin', actor); return { result: 'session_ended' }; }
      if (this.inMaintenance(pc)) { await this.endMaintenance(pcId, actor); return { result: 'maintenance_ended' }; }
      return { result: 'already_locked' };
    });
  }

  /** Restart a PC (Windows reboot). Any session or maintenance ends first. */
  // An admin / super admin scanned this PC's QR and chose the admin account: tell the PC to sign the guest out
  // and turn auto-sign-in off, so the person can sign in to the Windows admin account. The guest returns when
  // they sign out. Authorised by the admin's own Google account (no staff password needed).
  async goToAdminAccount(pcId, actor) {
    const pc = await this.mustPc(pcId);
    if (!this.online.has(pcId)) throw new AppError('pc_offline', 'This PC is offline.');
    if (await this.openSessionForPc(pcId)) throw new AppError('pc_in_use', 'A patron is using this PC. End the session from the dashboard first.');
    await this.audit(actor, 'pc.admin_account', pcId);
    this.fire('command', pcId, { type: 'admin_account', by: actor });
    return { result: 'admin_account', pcNumber: pc.number, pcName: pc.name };
  }

  restartPc(pcId, actor) {
    return this.locked(async () => {
      const pc = await this.mustPc(pcId);
      if (!this.online.has(pcId)) throw new AppError('pc_offline', 'This PC is offline, so it cannot be restarted remotely.');
      const s = await this.openSessionForPc(pcId);
      if (s) await this.endSession(s.id, 'restart', actor);
      if (pc.maintenance_until) await this.endMaintenance(pcId, actor, { notifyPc: false });
      await this.audit(actor, 'pc.restart', pcId);
      this.fire('command', pcId, { type: 'restart', delaySeconds: 15 });
      return { result: 'restarting' };
    });
  }

  // ---------------------------------------------------------------- statistics
  /**
   * Usage statistics for [from, to) in the server's local time:
   * per day, per hour of day, busiest times (average PCs in use by weekday × hour), per PC, totals.
   */
  async statsRange({ from, to }) {
    const t = this.now();
    const start = startOfLocalDay(from);
    const end = Math.min(startOfLocalDay(to) + DAY, startOfLocalDay(t) + DAY);
    if (!(end > start)) throw new AppError('bad_request', 'Invalid date range');
    if (end - start > 400 * DAY) throw new AppError('bad_request', 'Choose a range of at most one year.');
    const sessions = await this.db.all('SELECT pc_id, user_id, started_at, ends_at, ended_at FROM sessions WHERE started_at >= ? AND started_at < ?', [start, end]);
    const reservations = await this.db.all('SELECT created_at, status FROM reservations WHERE created_at >= ? AND created_at < ?', [start, end]);
    const waits = await this.db.all("SELECT created_at, closed_at FROM queue WHERE status = 'assigned' AND created_at >= ? AND created_at < ?", [start, end]);
    const pcs = await this.listPcs();
    const enabled = pcs.filter((p) => !p.disabled).length || 1;
    const s = this.settings();

    const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
    const days = new Map();
    for (let d = start; d < end; d = startOfLocalDay(d + DAY + 3600_000)) {
      days.set(dayKey(d), { date: dayKey(d), sessions: 0, minutes: 0, patrons: new Set(), reservations: 0, noShows: 0, waitMs: 0, waits: 0, events: [] });
    }
    const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, sessions: 0 }));
    const occ = Array.from({ length: 7 }, () => new Array(24).fill(0)); // PC-minutes in use, Monday first
    const perPc = new Map(pcs.map((p) => [p.id, { pcId: p.id, number: p.number, sessions: 0, minutes: 0 }]));
    const lengths = [];
    const patrons = new Set();

    for (const r of sessions) {
      const stop = Math.min(r.ended_at ?? Math.min(r.ends_at, t), t);
      const len = Math.max(0, stop - r.started_at);
      const day = days.get(dayKey(r.started_at));
      if (day) {
        day.sessions++; day.minutes += len / MIN; if (r.user_id) day.patrons.add(r.user_id);
        day.events.push([r.started_at, 1], [stop, -1]);
      }
      if (r.user_id) patrons.add(r.user_id);
      byHour[new Date(r.started_at).getHours()].sessions++;
      const pc = perPc.get(r.pc_id);
      if (pc) { pc.sessions++; pc.minutes += len / MIN; }
      if (r.ended_at) lengths.push(len / MIN);
      // Spread the session over the hour buckets it covers.
      for (let a = r.started_at; a < stop;) {
        const d = new Date(a);
        const hourEnd = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1).getTime();
        const b = Math.min(stop, hourEnd);
        occ[(d.getDay() + 6) % 7][d.getHours()] += (b - a) / MIN;
        a = b;
      }
    }
    for (const r of reservations) {
      const day = days.get(dayKey(r.created_at));
      if (!day) continue;
      day.reservations++;
      if (r.status === 'expired') day.noShows++;
    }
    for (const w of waits) {
      const day = days.get(dayKey(w.created_at));
      if (day && w.closed_at) { day.waitMs += w.closed_at - w.created_at; day.waits++; }
    }

    // Weekday × hour: average number of PCs in use (PC-minutes / 60 / number of such weekdays in range).
    const weekdayCount = new Array(7).fill(0);
    for (const k of days.keys()) { const [y, m, d] = k.split('-').map(Number); weekdayCount[(new Date(y, m - 1, d).getDay() + 6) % 7]++; }
    const busiest = occ.map((row, wd) => row.map((pcMinutes) => (weekdayCount[wd] ? +(pcMinutes / 60 / weekdayCount[wd]).toFixed(2) : 0)));
    let peakSlot = { weekday: 0, hour: 0, avgInUse: 0 };
    busiest.forEach((row, wd) => row.forEach((v, h) => { if (v > peakSlot.avgInUse) peakSlot = { weekday: wd, hour: h, avgInUse: v }; }));

    const dayRows = [...days.values()].map((d) => {
      let cur = 0; let peak = 0;
      for (const [, delta] of d.events.sort((x, y) => x[0] - y[0] || x[1] - y[1])) { cur += delta; peak = Math.max(peak, cur); }
      return {
        date: d.date, sessions: d.sessions, hours: +(d.minutes / 60).toFixed(1), patrons: d.patrons.size,
        avgMinutes: d.sessions ? Math.round(d.minutes / d.sessions) : 0, peakInUse: peak,
        reservations: d.reservations, noShows: d.noShows, avgWaitMinutes: d.waits ? Math.round(d.waitMs / d.waits / MIN) : 0,
      };
    });
    const openMinutesPerDay = s.openingTime && s.closingTime
      ? (atLocalTime(start, s.closingTime) - atLocalTime(start, s.openingTime)) / MIN : 24 * 60;
    const totalMinutes = sessions.reduce((a, r) => a + Math.max(0, Math.min(r.ended_at ?? Math.min(r.ends_at, t), t) - r.started_at), 0) / MIN;
    lengths.sort((a, b) => a - b);
    const totalRes = reservations.length;
    const noShows = reservations.filter((r) => r.status === 'expired').length;
    const busiestDay = dayRows.reduce((a, d) => (d.sessions > (a ? a.sessions : -1) ? d : a), null);
    return {
      from: start, to: end, days: dayRows.length,
      totals: {
        sessions: sessions.length, patrons: patrons.size, hours: +(totalMinutes / 60).toFixed(1),
        avgMinutes: lengths.length ? Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length) : 0,
        medianMinutes: lengths.length ? Math.round(lengths[Math.floor(lengths.length / 2)]) : 0,
        utilization: +(totalMinutes / (enabled * openMinutesPerDay * dayRows.length) * 100).toFixed(1),
        reservations: totalRes, noShows, noShowRate: totalRes ? +(noShows / totalRes * 100).toFixed(1) : 0,
        avgWaitMinutes: waits.length ? Math.round(waits.reduce((a, w) => a + (w.closed_at - w.created_at), 0) / waits.length / MIN) : 0,
        peakInUse: Math.max(0, ...dayRows.map((d) => d.peakInUse)),
        busiestDay: busiestDay && busiestDay.sessions ? busiestDay.date : null,
        busiestSlot: peakSlot.avgInUse ? peakSlot : null,
        pcs: enabled,
      },
      daily: dayRows,
      byHour,
      busiest, // [weekday Mon..Sun][hour 0..23] = average PCs in use
      perPc: [...perPc.values()].map((p) => ({ ...p, minutes: Math.round(p.minutes), utilization: +(p.minutes / (openMinutesPerDay * dayRows.length) * 100).toFixed(1) })).sort((a, b) => a.number - b.number),
    };
  }

  // ---------------------------------------------------------------- waiting queue
  queueEntry(userId) { return this.db.one("SELECT * FROM queue WHERE user_id = ? AND status = 'waiting'", [userId]); }
  queueHead() { return this.db.one("SELECT * FROM queue WHERE status = 'waiting' ORDER BY id LIMIT 1"); }
  async waitingCount() { return (await this.db.one("SELECT COUNT(*) n FROM queue WHERE status = 'waiting'")).n; }

  async queuePosition(entry) {
    const position = (await this.db.one("SELECT COUNT(*) n FROM queue WHERE status = 'waiting' AND id <= ?", [entry.id])).n;
    const ends = (await this.db.all('SELECT ends_at FROM sessions WHERE ended_at IS NULL ORDER BY ends_at')).map((r) => r.ends_at);
    const estimateMinutes = position <= ends.length ? Math.max(1, Math.ceil((ends[position - 1] - this.now()) / MIN)) : null;
    return { position, waiting: await this.waitingCount(), estimateMinutes };
  }

  leaveQueue(userId) {
    return this.locked(async () => {
      const q = await this.queueEntry(userId);
      if (!q) throw new AppError('not_found', 'You are not in the waiting line.');
      await this.closeQueueEntry(q.id, 'left', '', (await this.getUser(userId)).email);
    });
  }

  removeFromQueue(id, actor) {
    return this.locked(async () => {
      const q = await this.db.one("SELECT * FROM queue WHERE id = ? AND status = 'waiting'", [id]);
      if (!q) throw new AppError('not_found', 'Not in the queue');
      await this.closeQueueEntry(id, 'removed', 'Staff removed you from the waiting line.', actor);
    });
  }

  closeQueueEntry(id, status, message, actor = 'system') {
    return this.locked(async () => {
      const q = await this.db.one('SELECT * FROM queue WHERE id = ?', [id]);
      if (!q || q.status !== 'waiting') return;
      await this.db.run('UPDATE queue SET status = ?, closed_at = ?, note = ? WHERE id = ?', [status, this.now(), message || '', id]);
      const u = await this.getUser(q.user_id);
      await this.audit(actor, `queue.${status}`, u ? u.email : '');
      if (message && status !== 'left') this.fire('notify', q.user_id, { title: 'Waiting line', body: message, url: '/r', tag: 'queue' });
      await this.afterQueueChange();
      this.fire('changed');
    });
  }

  clearQueue(status, message) {
    return this.locked(async () => {
      for (const q of await this.db.all("SELECT id FROM queue WHERE status = 'waiting'")) await this.closeQueueEntry(q.id, status, message);
    });
  }

  queueList() {
    return this.db.all(`SELECT q.id, q.created_at, u.id user_id, u.email, u.name FROM queue q JOIN users u ON u.id = q.user_id
                        WHERE q.status = 'waiting' ORDER BY q.id`);
  }

  /** Give free PCs to the people waiting, first come first served. */
  processQueue() {
    return this.locked(async () => {
      for (let guard = 0; guard < 1000; guard++) {
        const entry = await this.queueHead();
        if (!entry) break;
        const free = await this.freeOnlinePcs();
        if (!free.length) break;
        const user = await this.getUser(entry.user_id);
        const cur = await this.userStatus(user.id);
        if (cur.session || cur.reservation) {
          await this.db.run("UPDATE queue SET status = 'left', closed_at = ? WHERE id = ?", [this.now(), entry.id]);
          continue;
        }
        let minutes;
        try {
          await this.checkEligible(user);
          minutes = await this.minutesFor(user.id);
        } catch (e) {
          if (e.code === 'closed') break; // closing logic clears the line
          await this.closeQueueEntry(entry.id, 'removed', e.message);
          continue;
        }
        const pc = free[crypto.randomInt(free.length)];
        const rid = await this.createReservation(user, pc, minutes, 'queue', entry.ticket);
        await this.db.run("UPDATE queue SET status = 'assigned', closed_at = ?, reservation_id = ? WHERE id = ?", [this.now(), rid, entry.id]);
        const arriveBy = this.now() + this.settings().arrivalMinutes * MIN;
        this.fire('notify', user.id, {
          title: `${pc.name} is ready for you`,
          body: `Go to ${pc.name}${pc.location ? ` (${pc.location})` : ''} and start before ${hhmm(arriveBy)}. Open this notification to see your code.`,
          url: '/r', tag: 'pc-ready',
        });
        this.fire('pc', pc.id);
        await this.afterQueueChange();
        this.fire('changed');
      }
    });
  }

  /** "Extend" depends on whether anyone waits – refresh in-use PCs when that flips. */
  async afterQueueChange() {
    const n = await this.waitingCount();
    const flipped = this.lastWaiting === null || (this.lastWaiting === 0) !== (n === 0);
    this.lastWaiting = n;
    if (flipped) for (const s of await this.db.all('SELECT pc_id FROM sessions WHERE ended_at IS NULL')) this.fire('pc', s.pc_id);
  }

  // ---------------------------------------------------------------- scheduler
  /** Runs every few seconds: no-shows, finished sessions, maintenance, opening hours, queue, retention. */
  tick() {
    return this.locked(async () => {
      const t = this.now();
      for (const r of await this.db.all("SELECT id FROM reservations WHERE status = 'pending' AND arrive_by <= ?", [t])) {
        await this.closeReservation(r.id, 'expired', 'system');
      }
      for (const p of await this.db.all('SELECT id FROM pcs WHERE maintenance_until IS NOT NULL AND maintenance_until <= ?', [t])) {
        await this.endMaintenance(p.id, 'system', { notifyPc: false });
      }
      // Exams: when a window ends (or an exam is cancelled), refresh its PCs so they leave exam mode.
      const liveNow = new Map((await this.liveExams(t)).map((e) => [e.id, e]));
      for (const [id, pcIds] of (this.liveExamCache || new Map())) {
        if (!liveNow.has(id)) for (const pid of pcIds) this.fire('pc', pid);
      }
      this.liveExamCache = new Map([...liveNow].map(([id, e]) => { try { return [id, JSON.parse(e.pc_ids)]; } catch { return [id, []]; } }));
      const h = this.hours(t);
      for (const s of await this.db.all('SELECT id, ends_at FROM sessions WHERE ended_at IS NULL AND ends_at <= ?', [t])) {
        await this.endSession(s.id, h.closeAt !== null && s.ends_at >= h.closeAt ? 'closed' : 'time_up', 'system');
      }
      if (h.open && h.closeAt !== null) {
        const late = await this.db.all('SELECT id, pc_id FROM sessions WHERE ended_at IS NULL AND ends_at > ?', [h.closeAt]);
        if (late.length) {
          await this.db.run('UPDATE sessions SET ends_at = ? WHERE ended_at IS NULL AND ends_at > ?', [h.closeAt, h.closeAt]);
          for (const s of late) this.fire('pc', s.pc_id);
          this.fire('changed');
        }
      }
      if (!h.open) {
        for (const s of await this.db.all('SELECT id FROM sessions WHERE ended_at IS NULL')) await this.endSession(s.id, 'closed', 'system');
        for (const r of await this.db.all("SELECT id FROM reservations WHERE status = 'pending'")) await this.closeReservation(r.id, 'cancelled', 'system', { skipQueue: true });
        await this.clearQueue('closed', `The library is closing. ${this.closedMessage(h)}`);
      }
      if (this.wasOpen !== h.open) {
        if (this.wasOpen !== null) await this.audit('system', h.open ? 'hours.open' : 'hours.close', '');
        this.wasOpen = h.open;
        for (const pc of await this.listPcs()) this.fire('pc', pc.id);
        this.fire('changed');
      }
      if (h.open) await this.processQueue();
      await this.housekeeping(t);
    });
  }

  /** Data minimization: drop what is no longer needed. */
  async housekeeping(t) {
    await this.db.run('DELETE FROM web_sessions WHERE expires_at < ?', [t]);
    // Phone notification endpoints are only kept while the patron waits for / holds a reservation.
    await this.db.run(`DELETE FROM push_subscriptions ps WHERE ps.created_at < ?
      AND NOT EXISTS (SELECT 1 FROM queue q WHERE q.user_id = ps.user_id AND q.status = 'waiting')
      AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.user_id = ps.user_id AND r.status = 'pending')`, [t - 15 * MIN]);
    if (t - this.lastPurge < 6 * 3600_000) return;
    this.lastPurge = t;
    await this.db.run('DELETE FROM enrollment_codes WHERE expires_at < ?', [t - 30 * DAY]);
    // App and website names are kept only activityDays (30 by default), whatever the history setting.
    const act = await this.db.run('DELETE FROM activity WHERE created_at < ?', [t - this.settings().activityDays * DAY]);
    if (act.rowCount) await this.audit('system', 'activity.purge', `${act.rowCount} app/site records older than ${this.settings().activityDays} days`);
    const days = this.settings().historyDays;
    if (!days) return;
    const cutoff = t - days * DAY;
    const a = await this.db.run('DELETE FROM sessions WHERE ended_at IS NOT NULL AND started_at < ?', [cutoff]);
    await this.db.run("UPDATE queue SET reservation_id = NULL WHERE reservation_id IN (SELECT id FROM reservations WHERE status <> 'pending' AND created_at < ?)", [cutoff]);
    await this.db.run("DELETE FROM reservations WHERE status <> 'pending' AND created_at < ?", [cutoff]);
    await this.db.run("DELETE FROM queue WHERE status <> 'waiting' AND created_at < ?", [cutoff]);
    await this.db.run('DELETE FROM audit WHERE ts < ?', [cutoff]);
    await this.db.run('DELETE FROM account_events WHERE at < ?', [cutoff]);
    const u = await this.db.run(`DELETE FROM users u WHERE COALESCE(u.last_login, u.created_at) < ? AND u.banned = 0
      AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.user_id = u.id AND r.status = 'pending')
      AND NOT EXISTS (SELECT 1 FROM queue q WHERE q.user_id = u.id AND q.status = 'waiting')`, [cutoff]);
    if (a.rowCount || u.rowCount) await this.audit('system', 'retention.purge', `${a.rowCount} sessions, ${u.rowCount} accounts older than ${days} days`);
  }

  // ---------------------------------------------------------------- admin views
  async snapshot() {
    const t = this.now();
    const settings = this.settings();
    const h = this.hours(t);
    // A handful of set-based queries instead of several per PC (200 PCs).
    const [pcRows, sessions, reservations] = await Promise.all([
      this.listPcs(),
      this.db.all('SELECT s.*, u.email, u.name AS user_name FROM sessions s LEFT JOIN users u ON u.id = s.user_id WHERE s.ended_at IS NULL'),
      this.db.all("SELECT r.*, u.email, u.name AS user_name FROM reservations r LEFT JOIN users u ON u.id = r.user_id WHERE r.status = 'pending'"),
    ]);
    const sessBy = new Map(sessions.map((s) => [s.pc_id, s]));
    const resBy = new Map(reservations.map((r) => [r.pc_id, r]));
    const live = await this.liveExams(t);
    const examBy = new Map();
    for (const e of live) for (const id of (() => { try { return JSON.parse(e.pc_ids); } catch { return []; } })()) if (!examBy.has(id)) examBy.set(id, e);
    const pcs = pcRows.map((pc) => {
      const s = sessBy.get(pc.id);
      const r = s ? null : resBy.get(pc.id);
      const ex = (s && s.exam_id) ? live.find((e) => e.id === s.exam_id) : (s ? null : examBy.get(pc.id));
      let state = 'free';
      if (pc.disabled) state = 'disabled';
      else if (s) state = s.exam_id ? 'exam' : 'in_use';
      else if (ex) state = 'exam';
      else if (this.inMaintenance(pc)) state = 'maintenance';
      else if (r) state = 'reserved';
      else if (!h.open) state = 'closed';
      const online = this.online.has(pc.id);
      return {
        id: pc.id, number: pc.number, name: pc.name, location: pc.location,
        disabled: !!pc.disabled, disabledReason: pc.disabled_reason, online,
        lastSeen: pc.last_seen, version: pc.client_version, hostname: pc.hostname, enrolled: !!pc.token_hash, tokenCreatedAt: pc.token_created_at,
        state: online || ['disabled', 'in_use', 'maintenance', 'exam'].includes(state) ? state : 'offline',
        maintenance: state === 'maintenance' ? { until: pc.maintenance_until, by: pc.maintenance_by, install: !!pc.maintenance_install } : null,
        exam: ex ? { id: ex.id, title: ex.title, startsAt: Number(ex.starts_at), endsAt: this.examWindowEnd(ex), lockdown: ex.lockdown, status: this.examStatus(ex, t), inProgress: !!(s && s.exam_id) } : null,
        session: s ? { id: s.id, user: s.user_id ? { id: s.user_id, email: s.email, name: s.user_name } : null, guestLabel: s.guest_label, startedAt: s.started_at, endsAt: s.ends_at, remainingMs: Math.max(0, s.ends_at - t), extensions: s.extensions } : null,
        reservation: r ? { id: r.id, user: r.user_id ? { id: r.user_id, email: r.email, name: r.user_name } : null, arriveBy: r.arrive_by, createdAt: r.created_at, source: r.source } : null,
        devices: this.devicesView(pc), power: this.powerView(pc), accounts: this.accountsView(pc),
      };
    });
    const counts = { total: pcs.length, free: 0, reserved: 0, in_use: 0, disabled: 0, offline: 0, closed: 0, maintenance: 0, exam: 0 };
    for (const p of pcs) counts[p.state] = (counts[p.state] || 0) + 1;
    const layout = await this.db.one('SELECT id, updated_at FROM layouts WHERE active');
    const pendingDevices = (await this.db.one("SELECT COUNT(*) n FROM device_requests WHERE status = 'pending'")).n;
    return {
      serverTime: t, settings, counts, pcs, stats: await this.stats(),
      queue: await this.queueList(), hours: { ...h, message: h.open ? '' : this.closedMessage(h) },
      layout: layout ? { id: layout.id, updatedAt: layout.updated_at } : null, pendingDevices,
      accountEvents: await this.recentAccountEvents(),
      latestVersion: this.latestInstaller ? this.latestInstaller.version : null,
    };
  }

  async stats() {
    const start = startOfLocalDay(this.now());
    const one = (sql, a) => this.db.one(sql, a);
    const sessionsToday = (await one('SELECT COUNT(*) n FROM sessions WHERE started_at >= ?', [start])).n;
    const avg = (await one('SELECT AVG(ended_at - started_at) a FROM sessions WHERE started_at >= ? AND ended_at IS NOT NULL', [start])).a;
    const noShows = (await one("SELECT COUNT(*) n FROM reservations WHERE created_at >= ? AND status = 'expired'", [start])).n;
    const reservations = (await one('SELECT COUNT(*) n FROM reservations WHERE created_at >= ?', [start])).n;
    const uniqueUsers = (await one('SELECT COUNT(DISTINCT user_id) n FROM sessions WHERE started_at >= ? AND user_id IS NOT NULL', [start])).n;
    const queued = (await one('SELECT COUNT(*) n FROM queue WHERE created_at >= ?', [start])).n;
    const avgWait = (await one("SELECT AVG(closed_at - created_at) a FROM queue WHERE created_at >= ? AND status = 'assigned'", [start])).a;
    // Sessions started per hour, in the server's local time.
    const hours = new Map();
    for (const r of await this.db.all('SELECT started_at FROM sessions WHERE started_at >= ?', [start])) {
      const hr = new Date(r.started_at).getHours();
      hours.set(hr, (hours.get(hr) || 0) + 1);
    }
    const byHour = [...hours].map(([h, n]) => ({ h, n }));
    return { sessionsToday, avgMinutes: avg ? Math.round(avg / MIN) : 0, noShows, reservations, uniqueUsers, queued, avgWaitMinutes: avgWait ? Math.round(avgWait / MIN) : 0, byHour };
  }

  history({ limit = 200, offset = 0, q = '', from = 0, to = 0 } = {}) {
    const where = ['TRUE'];
    const args = [];
    if (q) { where.push('(u.email ILIKE ? OR s.pc_id ILIKE ? OR s.guest_label ILIKE ?)'); args.push(`%${q}%`, `%${q}%`, `%${q}%`); }
    if (from) { where.push('s.started_at >= ?'); args.push(from); }
    if (to) { where.push('s.started_at < ?'); args.push(to); }
    return this.db.all(`
      SELECT s.id, s.pc_id, p.number pc_number, s.started_at, s.ends_at, s.ended_at, s.end_reason, s.guest_label, s.extensions, s.source,
             u.id user_id, u.email, u.name
      FROM sessions s LEFT JOIN users u ON u.id = s.user_id LEFT JOIN pcs p ON p.id = s.pc_id
      WHERE ${where.join(' AND ')} ORDER BY s.started_at DESC LIMIT ? OFFSET ?`, [...args, limit, offset]);
  }

  /** Who used one PC, newest first (dashboard: PC dialog). Kept as long as the history retention allows. */
  async pcHistory(pcId, { limit = 50 } = {}) {
    await this.mustPc(pcId);
    const rows = await this.db.all(`
      SELECT s.id, s.started_at, s.ends_at, s.ended_at, s.end_reason, s.guest_label, s.extensions,
             u.id user_id, u.email, u.name
      FROM sessions s LEFT JOIN users u ON u.id = s.user_id
      WHERE s.pc_id = ? ORDER BY s.started_at DESC LIMIT ?`, [pcId, Math.min(500, Math.max(1, Number(limit) || 50))]);
    const total = (await this.db.one('SELECT COUNT(*) n FROM sessions WHERE pc_id = ?', [pcId])).n;
    const devs = await this.deviceEventsBySession(rows.map((r) => r.id));
    return { total: Number(total), sessions: rows.map((r) => ({
      devices: devs.get(Number(r.id)) || [],
      id: r.id, startedAt: r.started_at, endedAt: r.ended_at, endsAt: r.ends_at, endReason: r.end_reason, extensions: r.extensions,
      user: r.user_id ? { id: r.user_id, email: r.email, name: r.name } : null, guestLabel: r.guest_label,
    })) };
  }

  /** Peripherals unplugged / plugged back in during these sessions: Map(sessionId -> [{ kind, name, status, at }]). */
  async deviceEventsBySession(ids) {
    const out = new Map();
    const list = [...new Set(ids.map(Number).filter(Boolean))];
    if (!list.length) return out;
    const rows = await this.db.all(`SELECT session_id, kind, name, status, at FROM device_events WHERE session_id IN (${list.map(() => '?').join(',')}) ORDER BY at`, list);
    for (const r of rows) {
      const k = Number(r.session_id);
      if (!out.has(k)) out.set(k, []);
      out.get(k).push({ kind: r.kind, name: r.name, status: r.status, at: r.at });
    }
    return out;
  }

  users({ q = '', limit = 100 } = {}) {
    const start = startOfLocalDay(this.now());
    return this.db.all(`
      SELECT u.id, u.email, u.name, u.banned, u.ban_reason, u.created_at, u.last_login, u.daily_max_sessions, u.daily_limit_minutes,
             (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id) total_sessions,
             (SELECT COUNT(*) FROM reservations r WHERE r.user_id = u.id AND r.status = 'expired') no_shows,
             (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.started_at >= ?) sessions_today
      FROM users u WHERE (? = '' OR u.email ILIKE ? OR u.name ILIKE ?)
      ORDER BY u.last_login DESC NULLS LAST LIMIT ?`, [start, q, `%${q}%`, `%${q}%`, limit]);
  }

  auditLog(limit = 200) { return this.db.all('SELECT * FROM audit ORDER BY id DESC LIMIT ?', [limit]); }

  audit(actor, action, detail = '') {
    return this.db.run('INSERT INTO audit(ts, actor, action, detail) VALUES (?, ?, ?, ?)', [this.now(), String(actor), action, String(detail)]);
  }
}

// ---------------------------------------------------------------- helpers
function clampInt(v, min, max, dflt) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}
function validHHMM(s) { return typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s); }
function atLocalTime(t, hm) {
  const d = new Date(t);
  const [h, m] = hm.split(':').map(Number);
  d.setHours(h, m, 0, 0);
  return d.getTime();
}
function hhmm(t) { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }
function startOfLocalDay(t) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
function firstName(s) { return String(s || '').split(/[\s@]/)[0].slice(0, 30); }

require('./library-map')(Library, AppError);
require('./library-display')(Library, AppError);
require('./library-power')(Library, AppError);
require('./library-activity')(Library, AppError);
require('./library-accounts')(Library, AppError);
require('./library-staff')(Library, AppError);
require('./library-exams')(Library, AppError);
require('./library-apps')(Library, AppError);
require('./library-show')(Library, AppError);

module.exports = { Library, AppError, DEFAULT_SETTINGS, sha256 };
