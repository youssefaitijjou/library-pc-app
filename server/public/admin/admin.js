/* Admin dashboard: live floor view over WebSocket, plus history, patrons, settings, PCs, activity. */
(function () {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const dt = (t) => (t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–');
  const hm = (t) => (t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '–');
  const mins = (ms) => Math.max(0, Math.ceil(ms / 60000));
  const mmss = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const r = s % 60; return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(r).padStart(2, '0')}`; };
  const STATE_LABEL = { free: 'Free', reserved: 'Reserved', in_use: 'In use', offline: 'Offline', disabled: 'Disabled', closed: 'Closed', maintenance: 'Maintenance', exam: 'Exam' };
  const REASON = { time_up: 'Time up', user: 'Patron', admin: 'Staff', pc_disabled: 'PC disabled', pc_offline: 'PC offline', closed: 'Closing time' };

  let snap = null; let snapAt = 0; let filter = 'all'; let openPc = null; let openUser = null;
  let backToPc = null;                                            // patron opened from a PC's history: "←" goes back
  const pcHist = { id: null, at: 0, data: null, loading: false, expandedId: null }; // "Who used this PC" (cached, refreshed every 20 s)
  // "Show more" on any collapsed list reveals the rest; for the auto-refreshing PC history, remember it stays open.
  document.addEventListener('click', (e) => {
    const b = e.target.closest('.showmore'); if (!b) return;
    const box = b.closest('.collapsy'); if (box) box.classList.add('open');
    if (box && box.closest('#pcHist')) pcHist.expandedId = openPc;
  });
  const pcAcc = { id: null, at: 0, data: null, loading: false };  // accounts + account changes of the open PC
  const pcAppsC = { id: null, at: 0, data: null, loading: false }; // installed apps of the open PC
  let adminWs = null;
  const wsSend = (msg) => { if (adminWs && adminWs.readyState === 1) { adminWs.send(JSON.stringify(msg)); return true; } return false; };

  async function api(method, url, body) {
    const res = await fetch(url, { method, credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 || (res.status === 403 && data.error !== 'no_permission')) { location.href = '/auth/google?next=/admin/'; throw new Error('auth'); }
    if (!res.ok) throw new Error(data.message || `Error ${res.status}`);
    return data;
  }
  function toast(text, isErr) {
    const t = $('#toast'); t.textContent = text; t.className = `toast${isErr ? ' error' : ''}`; t.hidden = false;
    clearTimeout(toast.h); toast.h = setTimeout(() => { t.hidden = true; }, 3500);
  }
  async function act(fn, ok) { try { await fn(); if (ok) toast(ok); } catch (e) { if (e.message !== 'auth') toast(e.message, true); } }

  // Small promise-based dialog. fields: [{name,label,type,value}]
  function ask(title, fields, okText = 'OK') {
    return new Promise((resolve) => {
      const dlg = $('#dialog');
      $('#dlgTitle').textContent = title;
      $('#dlgOk').textContent = okText;
      $('#dlgBody').innerHTML = fields.map((f) => f.type === 'textarea'
        ? `<label>${esc(f.label)}<textarea name="${f.name}" rows="${f.rows || 3}" ${f.required ? `required minlength="${f.minlength || 1}"` : ''} ${f.placeholder ? `placeholder="${esc(f.placeholder)}"` : ''}>${esc(f.value || '')}</textarea></label>`
        : f.type === 'note' ? `<p>${esc(f.label)}</p>`
          : f.type === 'select' ? `<label>${esc(f.label)}<select name="${f.name}" ${f.required ? 'required' : ''}><option value="">Choose…</option>${Object.entries(f.options).map(([v, l]) => `<option value="${esc(v)}"${v === f.value ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`
          : `<label>${esc(f.label)}<input name="${f.name}" type="${f.type || 'text'}" value="${esc(f.value ?? '')}" ${f.min !== undefined ? `min="${f.min}"` : ''} ${f.type === 'number' ? 'step="any"' : ''}></label>`).join('');
      // Resolve on the submit itself (synchronous); the dialog's "close" event is not delivered in every view.
      let settled = false;
      const done = (ok) => {
        if (settled) return; settled = true;
        if (!ok) return resolve(null);
        const out = {}; $$('input,textarea,select', dlg).forEach((i) => { out[i.name] = i.value; }); resolve(out);
      };
      $('#dialogForm').onsubmit = (e) => done(!!e.submitter && e.submitter.value === 'ok');
      dlg.oncancel = () => done(false);
      dlg.onclose = () => done(dlg.returnValue === 'ok');
      dlg.returnValue = '';
      $('#dlgOk').className = 'btn';
      dlg.showModal();
      const first = $('input,textarea', dlg); if (first) first.focus();
    });
  }

  /**
   * Confirmation as a dialog (instead of the browser's plain box). "Lock PC #3 now? The session ends…" becomes
   * the title "Lock PC #3 now?" with the rest as text. Words like remove/delete/revoke/shut down get a red button.
   */
  async function confirmBox(message, okText) {
    const m = String(message).match(/^(.*?\?)\s*([\s\S]*)$/);
    const title = m ? m[1] : String(message);
    const text = m ? m[2] : '';
    const danger = /\b(remove|delete|revoke|reject|shut down|end|lock|discard|replace|restart|stop)\b/i.test(title);
    const ok = okText || (danger ? (title.match(/^(\w+(?: down)?)/) || ['', 'Yes'])[1] : 'Yes');
    const p = ask(title, text ? [{ type: 'note', label: text }] : [], ok.charAt(0).toUpperCase() + ok.slice(1));
    if (danger) $('#dlgOk').className = 'btn danger';
    $('#dlgOk').focus();
    return !!(await p);
  }
  window.LPC_confirm = confirmBox; // map editor, TV screens

  /** "⚠ Keyboard unplugged" tags for a session's history row (plugged back in: shown with ✓). */
  function devTags(list) {
    const removed = (list || []).filter((e) => e.status === 'removed');
    if (!removed.length) return '';
    return removed.map((e) => {
      const back = (list || []).some((x) => x.status === 'returned' && x.name === e.name && x.at >= e.at);
      return `<br><span class="tag ${back ? 'reserved' : 'disabled'}" title="${esc(e.name)} – ${hm(e.at)}${back ? ', plugged back in' : ''}">⚠ ${esc(e.kind)} unplugged${back ? ' (back)' : ''}</span>`;
    }).join(' ');
  }

  // ------------------------------------------------------------ peripheral alert dialog
  // Unplugged library peripherals pop up at once in a dialog (with a sound) that stays until someone closes it.
  // Several alerts collect in the same dialog; one plugged back in is marked so.
  const devAlerts = [];
  function showDeviceDialog() {
    const dlg = $('#devDialog');
    const open = devAlerts.filter((a) => !a.back).length;
    $('#devDlgTitle').textContent = open ? `⚠ ${open === 1 ? 'A peripheral was' : `${open} peripherals were`} unplugged` : '✓ All plugged back in';
    $('#devDlgList').innerHTML = devAlerts.map((a) => `<li class="${a.back ? 'back' : ''}">
      <div><strong>${esc(a.kind)}</strong> – ${esc(a.name)}<br><span class="muted small">${esc(a.pcName)}${a.zone ? ` · ${esc(a.zone)}` : ''} · ${hm(a.at)}${a.who ? ` · <strong>${a.userId ? `<button type="button" class="linkbtn" data-devuser="${a.userId}">${esc(a.who)}</button>` : esc(a.who)}</strong>'s session` : ' · nobody was using it'}${a.back ? ` · <span class="ok">plugged back in ${hm(a.backAt)}</span>` : ''}</span></div>
      <button type="button" class="btn secondary small" data-devpc="${esc(a.pcId)}">Show PC</button></li>`).join('');
    if (!dlg.open) dlg.showModal();
  }
  $('#devDialog').addEventListener('click', (e) => {
    const b = e.target.closest('[data-devpc]');
    if (b) { $('#devDialog').close(); devAlerts.length = 0; openUser = null; openPc = b.dataset.devpc; renderDrawer(); }
    const u = e.target.closest('[data-devuser]');
    if (u) { $('#devDialog').close(); devAlerts.length = 0; openUserDrawer(Number(u.dataset.devuser)); }
  });
  $('#devDialog').addEventListener('close', () => { devAlerts.length = 0; });

  // ------------------------------------------------------------ tabs
  function showTab(name) {
    $$('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
    $$('.tab').forEach((s) => { s.hidden = s.id !== `tab-${name}`; });
    if (name !== 'map' && window.MapEditor) window.MapEditor.hide();
    ({ map: () => window.MapEditor && window.MapEditor.show(), stats: loadStats, history: loadHistory, users: loadUsers, settings: loadSettings, pcs: renderPcTable, audit: loadAudit, reports: loadReports, exams: loadExams, staff: loadStaff, displays: () => window.Displays && window.Displays.show(), show: () => window.Show && window.Show.show() })[name]?.();
    try { localStorage.setItem('lpc-tab', name); } catch { /* ignore */ }
  }
  $$('.tabs button').forEach((b) => { b.onclick = () => showTab(b.dataset.tab); });
  document.addEventListener('click', (e) => { const g = e.target.closest('[data-goto]'); if (g) { e.preventDefault(); showTab(g.dataset.goto); } });

  // ------------------------------------------------------------ live data
  function connect() {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/admin`);
    adminWs = ws;
    ws.onopen = () => { $('#conn').textContent = 'live'; $('#conn').classList.add('live'); };
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if ((m.type === 'remote' || m.type === 'remote_frame') && window.RemoteViewer) { window.RemoteViewer.onMessage(m); return; } if (m.type === 'alert') { deviceAlert(m.data); return; } if (m.type === 'apps') { if (openPc === m.pcId) { pcAppsC.at = 0; loadPcApps(m.pcId); } return; } if (m.type === 'snapshot') { snap = m.data; snapAt = Date.now(); renderFloor(); if (!$('#tab-pcs').hidden) renderPcTable(); publishSnap(); } };
    ws.onclose = () => { if (window.RemoteViewer) window.RemoteViewer.onMessage({ type: 'remote', status: 'ended', reason: 'Connection to the server lost.' }); $('#conn').textContent = 'reconnecting…'; $('#conn').classList.remove('live'); setTimeout(connect, 3000); };
  }

  // A library peripheral was unplugged (or plugged back in): message + short beep for "unplugged".
  function say(text) {
    try {
      if (!('speechSynthesis' in window)) return;
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'en-US'; u.rate = 1; u.volume = 1;
      window.speechSynthesis.cancel(); window.speechSynthesis.speak(u);
    } catch { /* no speech available: the beep and the dialog still show */ }
  }
  function beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      for (const [i, f] of [[0, 880], [1, 660]]) { const o = ctx.createOscillator(); const g = ctx.createGain(); o.frequency.value = f; g.gain.value = 0.08; o.connect(g); g.connect(ctx.destination); o.start(ctx.currentTime + i * 0.18); o.stop(ctx.currentTime + i * 0.18 + 0.15); }
      setTimeout(() => ctx.close(), 800);
    } catch { /* no audio */ }
  }
  function deviceAlert(a) {
    if (a.category === 'app') { toast(`⚠ ${a.pcName}: someone is removing the Library PC app${a.by ? ` (${a.by})` : ''}`, true); beep(); return; }
    if (a.category === 'report') { toast(`⚑ ${a.title}: ${a.text}`, true); beep(); refreshReportBadge(); if (!$('#tab-reports').hidden) loadReports(); return; }
    if (a.category === 'account') {
      toast(a.type === 'extra_account' ? '⚠ ' + a.pcName + ': extra account "' + a.account + '" (not the guest or admin)' : '⚠ ' + a.pcName + ': ' + (a.label || a.type) + ' – ' + a.account + ', by ' + a.by + (a.action ? ' (' + a.action + ')' : ''), true);
      beep();
      if (openPc === a.pcId) { pcAcc.at = 0; renderDrawer(); }
      return;
    }
    if (a.status === 'missing') {
      devAlerts.push({ ...a });
      showDeviceDialog();
      beep();
      say(`${a.kind || 'Device'} ${a.name || ''} was unplugged from ${a.pcName || 'a computer'}${a.zone ? `, ${a.zone}` : ''}.`);
    } else {
      const open = devAlerts.find((x) => !x.back && x.pcId === a.pcId && x.name === a.name);
      if (open && $('#devDialog').open) { open.back = true; open.backAt = a.at; showDeviceDialog(); } else toast(`✓ ${a.kind} plugged back in on ${a.pcName}`);
    }
  }

  const remaining = (p) => (p.session ? p.session.endsAt - (snap.serverTime + (Date.now() - snapAt)) : 0);
  const visualState = (p) => (p.state === 'in_use' && remaining(p) < 10 * 60000 ? 'ending' : p.state);

  function renderFloor() {
    if (!snap) return;
    const c = snap.counts; const st = snap.stats;
    const hours = Array.from({ length: 24 }, (_, h) => (st.byHour.find((x) => x.h === h) || { n: 0 }).n);
    const lo = Math.max(0, Math.min(8, hours.findIndex((n) => n > 0) === -1 ? 8 : hours.findIndex((n) => n > 0)));
    const shown = hours.slice(lo, Math.max(lo + 12, 21));
    const max = Math.max(1, ...shown);
    const closed = snap.hours && !snap.hours.open;
    $('#closedBanner').hidden = !closed;
    if (closed) $('#closedBanner').textContent = `Closed – all PCs are locked. ${snap.hours.message}`;
    $('#conn').classList.toggle('closedpill', closed);
    const line = snap.queue || [];
    // Library peripherals that are unplugged right now.
    const missingAll = snap.pcs.flatMap((p) => (p.devices ? p.devices.missing : []).map((d) => ({ ...d, pc: p })));
    const accEv = snap.accountEvents || [];
    $('#deviceAlerts').hidden = missingAll.length === 0 && accEv.length === 0;
    $('#deviceAlerts').innerHTML = missingAll.length ? `<strong>⚠ ${missingAll.length} library peripheral${missingAll.length > 1 ? 's' : ''} unplugged</strong>
      <ul>${missingAll.slice(0, 12).map((d) => `<li><button class="linkbtn" data-openpc="${esc(d.pc.id)}">${esc(d.pc.name)}</button>${d.pc.location ? ` <span class="muted">(${esc(d.pc.location)})</span>` : ''}: ${esc(d.kind)} – ${esc(d.name)} <span class="muted">since ${hm(d.since)}</span></li>`).join('')}</ul>
      ${missingAll.length > 12 ? `<p class="muted small">… and ${missingAll.length - 12} more</p>` : ''}` : '';
    if (accEv.length) $('#deviceAlerts').innerHTML += '<strong>⚠ ' + accEv.length + ' account change' + (accEv.length > 1 ? 's' : '') + ' on the PCs (last 24 h)</strong><ul>' + accEv.slice(0, 8).map((e) => '<li><button class="linkbtn" data-openpc="' + esc(e.pc_id) + '">' + esc(e.pc_name || e.pc_id) + '</button>: ' + esc(String(e.type || '').replace(/_/g, ' ')) + ' – <b>' + esc(e.account) + '</b> by ' + esc(e.by_name) + ' <span class="muted">' + hm(e.at) + (e.action ? ' · ' + esc(e.action) : '') + '</span></li>').join('') + '</ul>';
    $('#queuePanel').hidden = line.length === 0;
    $('#queueCount').textContent = line.length ? `(${line.length})` : '';
    $('#queueList').innerHTML = line.map((e) => `<li><span class="who">${esc(e.name || e.email)} <span class="muted">${esc(e.email)}</span></span>
      <span class="muted">waiting ${mins(snap.serverTime - e.created_at)} min</span><button class="btn danger small" data-unqueue="${e.id}">Remove</button></li>`).join('');
    $('#kpis').innerHTML = `
      ${kpi(c.free || 0, 'Free')}${kpi(c.reserved || 0, 'Reserved')}${kpi(c.in_use || 0, 'In use')}${kpi(line.length, 'Waiting in line')}${kpi(c.offline || 0, 'Offline')}${kpi(c.disabled || 0, 'Disabled')}${c.exam ? kpi(`<span style="color:var(--exam)">${c.exam}</span>`, 'In exam') : ''}
      ${kpi(st.sessionsToday, 'Sessions today')}${kpi(st.uniqueUsers, 'Patrons today')}${kpi(`${st.avgMinutes}<small> min</small>`, 'Avg session')}${kpi(`${st.avgWaitMinutes}<small> min</small>`, 'Avg wait in line')}${kpi(st.noShows, 'No-shows today')}${kpi(missingAll.length ? `<span style="color:var(--danger)">${missingAll.length}</span>` : 0, 'Peripherals missing')}
      <div class="kpi hours"><div class="k">Sessions started by hour</div><div class="bars">${shown.map((n, i) => `<div style="height:${(n / max) * 100}%" title="${lo + i}:00 – ${n}"></div>`).join('')}</div>
      <div class="bars-x"><span>${lo}:00</span><span>${lo + shown.length - 1}:00</span></div></div>`;

    const q = $('#search').value.trim().toLowerCase();
    const list = snap.pcs.filter((p) => {
      const vs = visualState(p);
      if (filter !== 'all' && !(filter === vs || (filter === 'in_use' && vs === 'ending'))) return false;
      if (!q) return true;
      const who = p.session?.user?.email || p.reservation?.user?.email || p.session?.guestLabel || '';
      return String(p.number) === q.replace('#', '') || p.id.toLowerCase().includes(q) || p.name.toLowerCase().includes(q)
        || (p.location || '').toLowerCase().includes(q) || who.toLowerCase().includes(q);
    });
    $('#gridEmpty').hidden = snap.pcs.length > 0;
    $('#grid').innerHTML = list.map((p) => {
      const vs = visualState(p);
      let sub = STATE_LABEL[p.state];
      if (p.session) sub = `${mins(remaining(p))} min left`;
      else if (p.maintenance) sub = `staff until ${hm(p.maintenance.until)}`;
      else if (p.reservation) sub = `until ${hm(p.reservation.arriveBy)}`;
      else if (!p.online && p.power && p.power.waking) sub = 'Switching on…';
      const who = p.session?.user?.email || p.session?.guestLabel || p.reservation?.user?.email || '';
      const miss = [...(p.devices ? p.devices.missing : []), ...((p.accounts && p.accounts.extra) || []).map((n) => ({ kind: 'extra account ' + n }))];
      const alert = miss.length ? `<span class="pc-alert" title="${esc(`Missing: ${miss.map((d) => d.kind).join(', ')}`)}">⚠ ${miss.length}</span>` : '';
      return `<button class="pc ${vs}${selected.has(p.id) ? ' sel' : ''}${miss.length ? ' has-alert' : ''}" data-id="${esc(p.id)}" aria-pressed="${selectMode ? selected.has(p.id) : 'false'}" title="${esc(`${p.name} – ${STATE_LABEL[p.state]}${who ? ` – ${who}` : ''}${miss.length ? ` – missing: ${miss.map((d) => d.kind).join(', ')}` : ''}`)}"><div class="n">${esc(p.name)}</div><div class="s">${esc(sub)}</div>${alert}</button>`;
    }).join('');
    visibleIds = list.map((p) => p.id);
    if (floorView === 'map') renderFloorMap(new Set(visibleIds)).catch((e) => console.error('[floor map]', e));
    if (openPc) renderDrawer();
  }

  // ------------------------------------------------------------ floor: map view (active layout, live states)
  let floorView = 'grid'; let floorLayout = null; let floorLayoutKey = null;
  try { floorView = localStorage.getItem('lpc-floorview') || 'grid'; } catch { /* ignore */ }
  async function renderFloorMap(visible) {
    const key = snap.layout ? `${snap.layout.id}:${snap.layout.updatedAt}` : 'none';
    const pcs = {};
    for (const p of snap.pcs) pcs[p.id] = { name: p.name, number: p.number, zone: p.location, state: p.state, minutesLeft: p.session ? Math.ceil(remaining(p) / 60000) : null };
    if (key !== floorLayoutKey) {
      floorLayoutKey = key;
      const l = snap.layout ? await api('GET', '/api/admin/layouts/active').catch(() => null) : null;
      floorLayout = l ? l.data : null;
    }
    const layout = floorLayout || window.FloorMap.autoLayout(pcs);
    const dim = new Set(snap.pcs.filter((p) => !visible.has(p.id)).map((p) => p.id));
    const sel = new Set(snap.pcs.filter((p) => selected.has(p.id) || p.id === openPc).map((p) => p.id));
    $('#floorMap').innerHTML = window.FloorMap.render(layout, { pcs, assetUrl: (a) => `/api/map/asset/${a}`, showMinutes: true, tooltips: true, dim, selectedPcs: sel });
  }
  function applyFloorView() {
    $$('#viewToggle button').forEach((b) => b.classList.toggle('on', b.dataset.v === floorView));
    $('#grid').hidden = floorView !== 'grid';
    $('#floorMap').hidden = floorView !== 'map';
    renderFloor();
  }
  $('#viewToggle').onclick = (e) => {
    const b = e.target.closest('[data-v]'); if (!b) return;
    floorView = b.dataset.v; try { localStorage.setItem('lpc-floorview', floorView); } catch { /* ignore */ }
    applyFloorView();
  };
  $('#floorMap').onclick = (e) => {
    const g = e.target.closest('[data-pc]'); if (!g) return;
    const id = g.dataset.pc;
    if (selectMode) { if (selected.has(id)) selected.delete(id); else selected.add(id); return updateSelection(); }
    openUser = null; openPc = id; renderDrawer(); renderFloor();
  };

  // ------------------------------------------------------------ multi-select & bulk actions
  let selectMode = false; const selected = new Set(); let visibleIds = [];
  function updateSelection() {
    for (const id of [...selected]) if (!snap.pcs.some((p) => p.id === id)) selected.delete(id);
    $('#bulkbar').hidden = !selectMode;
    $('#selCount').textContent = `${selected.size} selected`;
    $('#tab-floor').classList.toggle('selecting', selectMode);
    $('#selectBtn').setAttribute('aria-pressed', String(selectMode));
    $('#selectBtn').textContent = selectMode ? 'Done selecting' : 'Select PCs';
    renderFloor();
  }
  $('#selectBtn').onclick = () => { selectMode = !selectMode; if (!selectMode) selected.clear(); updateSelection(); };
  $('#bulkbar').onclick = async (e) => {
    const b = e.target.closest('[data-bulk]'); if (!b) return;
    const action = b.dataset.bulk;
    if (action === 'select-visible') { visibleIds.forEach((id) => selected.add(id)); return updateSelection(); }
    if (action === 'clear') { selected.clear(); return updateSelection(); }
    if (!selected.size) return toast('Select PCs on the map first', true);
    const n = selected.size; const pcIds = [...selected];
    const payload = { action, pcIds };
    const label = `${n} PC${n > 1 ? 's' : ''}`;
    if (action === 'message') {
      const r = await ask(`Message to ${label}`, [{ name: 'text', label: 'Shown on the PC screens', type: 'textarea' }], 'Send');
      if (!r || !r.text.trim()) return; payload.text = r.text;
    } else if (action === 'maintenance') {
      const r = await ask(`Unlock ${label} for staff`, [{ type: 'note', label: 'Maintenance mode. PCs with a running session are skipped.' }, { name: 'minutes', label: 'Minutes', type: 'number', value: 30, min: 5 }], 'Unlock');
      if (!r) return; payload.minutes = Number(r.minutes);
    } else if (action === 'install') {
      const r = await ask(`Install apps on ${label}`, [{ type: 'note', label: 'The PCs unlock for staff so you can install software. Install apps for all users (use the PC\'s admin account). When you press End maintenance, nothing is wiped — the apps and changes are kept. PCs with a running session are skipped.' }, { name: 'minutes', label: 'Minutes to install', type: 'number', value: 60, min: 5 }], 'Start install mode');
      if (!r) return; payload.minutes = Number(r.minutes);
    } else if (action === 'unlock-guest') {
      const r = await ask(`Unlock ${label} for guests`, [{ type: 'note', label: 'Each PC starts a normal timed session. PCs that are busy, reserved or offline are skipped.' }, { name: 'label', label: 'Name for the log', value: 'Guest' }, { name: 'minutes', label: 'Minutes', type: 'number', value: snap.settings.sessionMinutes, min: 1 }], 'Unlock');
      if (!r) return; payload.minutes = Number(r.minutes); payload.label = r.label;
    } else if (action === 'disable') {
      const r = await ask(`Take ${label} out of service`, [{ type: 'note', label: 'Sessions end and reservations are cancelled.' }, { name: 'reason', label: 'Reason (shown on the PCs)', value: 'Out of order' }], 'Disable');
      if (!r) return; payload.reason = r.reason;
    } else {
      const what = { lock: 'Lock', restart: 'Restart', wake: 'Turn on', shutdown: 'Shut down', 'devices-scan': 'Register the peripherals of', 'end-maintenance': 'End maintenance on', enable: 'Put back in service', 'revoke-token': 'Revoke the device tokens of' }[action];
      const warn = action === 'lock' ? ' Running sessions end; patrons are logged off and the PCs wiped.'
        : action === 'restart' ? ' Running sessions end, then Windows restarts.'
        : action === 'shutdown' ? ' Running sessions end; patrons are logged off and the PCs wiped, then Windows shuts down.'
        : action === 'wake' ? ' A Wake-on-LAN signal is sent to each PC that is off.'
        : action === 'devices-scan' ? ' What is plugged into each free PC now becomes its watched equipment. PCs in use are skipped.'
          : action === 'revoke-token' ? ' They disconnect now and can be enrolled again with an enrollment code (use this before re-imaging).' : '';
      if (!await confirmBox(`${what} ${label}?${warn}`)) return;
    }
    act(async () => {
      const r = await api('POST', '/api/admin/bulk', payload);
      const failed = r.failed.length ? ` ${r.failed.length} skipped (${r.failed.slice(0, 3).map((f) => `${f.pcId}: ${f.error}`).join('; ')}${r.failed.length > 3 ? '…' : ''})` : '';
      toast(`Done on ${r.ok} of ${r.total} PCs.${failed}`, r.ok === 0);
    });
  };
  const kpi = (v, k) => `<div class="kpi"><div class="v">${v}</div><div class="k">${esc(k)}</div></div>`;

  $('#grid').onclick = (e) => {
    const b = e.target.closest('.pc'); if (!b) return;
    if (selectMode) {
      const id = b.dataset.id;
      if (selected.has(id)) selected.delete(id); else selected.add(id);
      return updateSelection();
    }
    openUser = null; openPc = b.dataset.id; renderDrawer();
  };
  $('#search').oninput = renderFloor;
  $('#deviceAlerts').onclick = (e) => { const b = e.target.closest('[data-openpc]'); if (b) { openUser = null; openPc = b.dataset.openpc; renderDrawer(); } };
  $('#queueList').onclick = async (e) => {
    const b = e.target.closest('[data-unqueue]');
    if (b && await confirmBox('Remove this patron from the waiting line? They will be notified.')) act(() => api('DELETE', `/api/admin/queue/${b.dataset.unqueue}`), 'Removed from the line');
  };
  $('#filters').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; filter = b.dataset.f; $$('#filters button').forEach((x) => x.classList.toggle('on', x === b)); renderFloor(); };
  setInterval(() => { if (snap && !$('#tab-floor').hidden) renderFloor(); }, 10000);
  setInterval(() => { const el = $('#dCountdown'); const p = openPc && snap?.pcs.find((x) => x.id === openPc); if (el && p?.session) el.textContent = mmss(remaining(p)); }, 1000);

  $('#broadcastBtn').onclick = async () => {
    const r = await ask('Message all PCs', [{ name: 'text', label: 'Shown on every PC screen', type: 'textarea', value: 'The library closes in 15 minutes. Please save your work.' }], 'Send');
    if (r && r.text.trim()) act(async () => { const x = await api('POST', '/api/admin/broadcast', { text: r.text }); toast(`Sent to ${x.sent} PCs`); });
  };

  // ------------------------------------------------------------ drawer
  function renderDrawer() {
    const p = snap.pcs.find((x) => x.id === openPc);
    if (!p) { closeDrawer(); return; }
    $('#drawer').hidden = false;
    $('#dTitle').innerHTML = `${esc(p.name)} <span class="tag ${visualState(p)}">${STATE_LABEL[p.state]}</span>`;
    const u = p.session?.user || p.reservation?.user;
    let html = `<dl class="dl">
      <dt>ID</dt><dd>${esc(p.id)}</dd>
      <dt>Name</dt><dd>${esc(p.name)}</dd>
      <dt>Zone / room</dt><dd>${esc(p.location || '–')}</dd>
      ${(() => { const m = String(p.name).match(/^(.+)-(L|R)$/i); return m ? `<dt>Desk</dt><dd>${m[2].toUpperCase() === 'L' ? 'Left' : 'Right'} PC of desk <b>${esc(m[1])}</b></dd>` : ''; })()}
      <dt>Number</dt><dd>#${p.number}</dd>
      <dt>Connection</dt><dd>${p.online ? 'Online' : `Offline (last seen ${dt(p.lastSeen)})`}</dd>
      <dt>Client</dt><dd>${esc(p.version || '–')}</dd>
      <dt>Device token</dt><dd>${p.enrolled ? `issued ${dt(p.tokenCreatedAt)}` : '<span class="muted">none – not enrolled</span>'}</dd>
      ${p.disabled ? `<dt>Disabled</dt><dd>${esc(p.disabledReason || 'yes')}</dd>` : ''}
    </dl>
    <div class="actions"><button class="btn small" data-a="screen" ${p.online ? '' : 'disabled title="The PC is offline"'}>🖥 Live screen &amp; control</button></div>`;
    if (p.session) {
      html += `<h3>Session</h3>
        <div class="countdown" id="dCountdown">${mmss(remaining(p))}</div>
        <dl class="dl"><dt>Patron</dt><dd>${u ? `${esc(u.name)}<br><span class="muted">${esc(u.email)}</span>` : esc(p.session.guestLabel || 'Guest')}</dd>
        <dt>Started</dt><dd>${hm(p.session.startedAt)}</dd><dt>Ends</dt><dd>${hm(p.session.endsAt)}</dd>
        <dt>Extended</dt><dd>${p.session.extensions || 0}×</dd></dl>
        <div class="actions">
          <button class="btn secondary small" data-a="extend" data-m="15">+15 min</button>
          <button class="btn secondary small" data-a="extend" data-m="30">+30 min</button>
          <button class="btn secondary small" data-a="extend" data-m="-10">−10 min</button>
          <button class="btn danger small" data-a="end">End session</button>
        </div>`;
    } else if (p.reservation) {
      html += `<h3>Reservation</h3><dl class="dl"><dt>Patron</dt><dd>${u ? `${esc(u.name)}<br><span class="muted">${esc(u.email)}</span>` : '–'}</dd>
        <dt>Booked</dt><dd>${hm(p.reservation.createdAt)}</dd><dt>Must start by</dt><dd>${hm(p.reservation.arriveBy)}</dd></dl>
        <div class="actions"><button class="btn danger small" data-a="cancel">Cancel reservation</button></div>`;
    } else if (p.maintenance) {
      html += `<h3>${p.maintenance.install ? 'Install mode' : 'Maintenance mode'}</h3><dl class="dl"><dt>By</dt><dd>${esc(p.maintenance.by)}</dd><dt>Until</dt><dd>${hm(p.maintenance.until)}</dd></dl>
        ${p.maintenance.install ? '<p class="muted small">Install apps for all users (the PC\'s admin account). Ending this keeps everything — nothing is wiped.</p>' : ''}
        <div class="actions"><button class="btn danger small" data-a="maint-end">${p.maintenance.install ? 'Finish install (keep everything)' : 'End maintenance (log off &amp; wipe)'}</button></div>`;
    } else if (p.exam) {
      const ex = p.exam;
      const lock = { locked: 'Locked to the exam page', sites: 'Exam page + allowed sites', free: 'Free desktop + exam' }[ex.lockdown];
      html += `<h3>⚠ Reserved for an exam</h3>
        <dl class="dl"><dt>Exam</dt><dd>${esc(ex.title)}</dd><dt>Window</dt><dd>${ex.status === 'scheduled' ? `opens ${dt(ex.startsAt)}` : `open until ${dt(ex.endsAt)}`}</dd><dt>On the PC</dt><dd>${esc(lock)}</dd></dl>
        <p class="muted small">Candidates open it with their exam code. You can still use this PC — unlocking below asks whether to open the exam or use it without.</p>
        ${ex.status === 'active' && p.online ? '<div class="actions"><button class="btn small" data-a="exam-open">▶ Open the exam now</button></div>' : ''}`;
    }
    // Who used this PC (near the top: click a person for their history, "Apps & sites" for what they used)
    html += `<h3>Who used this PC <span class="muted" id="pcHistCount">${pcHist.id === p.id && pcHist.data ? `(${pcHist.data.total})` : ''}</span></h3>
      <div class="hist" id="pcHist">${pcHistHtml(p.id)}</div>`;
    // Power
    const pw = p.power || {};
    html += `<h3>Power</h3><div class="actions">
      ${p.online
        ? '<button class="btn secondary small" data-a="shutdown">⏻ Shut down</button><button class="btn secondary small" data-a="restart">↻ Restart</button>'
        : `<button class="btn small" data-a="wake" ${pw.canWake ? '' : 'disabled title="This PC has not reported its network card yet (it must have been on once with client 1.2+)"'}>⏻ Turn on</button>`}
      </div>${!p.online && pw.waking ? '<p class="muted small">Switching on… a PC usually connects within 1–2 minutes. If it doesn\'t, check Wake-on-LAN in its BIOS (setup guide).</p>' : ''}`;
    // Lock / unlock
    const unlocked = p.session || p.maintenance;
    html += `<h3>Lock / unlock</h3><div class="actions">
      ${unlocked ? `<button class="btn danger small" data-a="lock">🔒 Lock now</button>` : `<span class="tag ${p.disabled ? 'disabled' : 'free'}">🔒 Locked</span>`}
      ${!unlocked && !p.disabled ? `<button class="btn small" data-a="start" ${p.online ? '' : 'disabled title="The PC is offline"'}>Unlock for a guest…</button>
        <button class="btn secondary small" data-a="maint" ${p.online ? '' : 'disabled title="The PC is offline"'}>Unlock for staff…</button>
        <button class="btn secondary small manage-only" data-a="install" ${p.online ? '' : 'disabled title="The PC is offline"'}>Install apps…</button>` : ''}
      </div>${!unlocked && !p.disabled ? '<p class="muted small">Guest: a normal timed session. Staff: maintenance (wiped when it ends). Install apps: keep everything you add (nothing wiped).</p>' : ''}`;
    // Peripherals (only the library's own, registered while the PC was free)
    const dv = p.devices || { registered: null, list: [], missing: [] };
    const missKinds = new Map(); for (const m of dv.missing) missKinds.set(`${m.kind}|${m.name}`, (missKinds.get(`${m.kind}|${m.name}`) || 0) + 1);
    html += `<h3>Peripherals</h3>`;
    if (dv.registered === null) {
      html += `<p class="muted small">Not registered yet. Register this PC's keyboard, mouse, monitor, webcam, USB headset… while nobody is using it; you are then alerted if one is unplugged. Devices patrons bring (USB sticks, their own headphones) are never reported.</p>`;
    } else {
      html += `<ul class="devlist">${dv.list.map((d) => { const k = `${d.kind}|${d.name}`; const gone = missKinds.get(k) > 0; if (gone) missKinds.set(k, missKinds.get(k) - 1); return `<li class="${gone ? 'gone' : 'ok'}"><span>${gone ? '⚠' : '✓'}</span><b>${esc(d.kind)}</b> <span class="muted">${esc(d.name)}</span>${gone ? ' <span class="tag ending">unplugged</span>' : ''}</li>`; }).join('') || '<li class="muted">No devices of the watched kinds.</li>'}</ul>
        <p class="muted small">Registered ${dt(dv.registeredAt)}${dv.checkedAt ? ` · last check ${hm(dv.checkedAt)}` : ''}${!p.online ? ' · the PC is offline, so this may be out of date' : ''}</p>`;
    }
    html += `<div class="actions"><button class="btn secondary small" data-a="devscan" ${p.online && !p.session ? '' : `disabled title="${p.online ? 'Wait until nobody is using the PC' : 'The PC is offline'}"`}>${dv.registered === null ? 'Register devices' : 'Register again'}</button>
      ${dv.registered !== null ? '<button class="btn secondary small" data-a="devclear">Stop watching</button>' : ''}</div>`;
    // Windows accounts: guest (no password) + admin only; changes with who did them
    html += `<h3>Accounts</h3><div id="pcAcc">${pcAccHtml(p.id)}</div>`;
    if (may('pcs.manage')) html += `<h3>Apps <span class="muted">(uninstall apps patrons added)</span></h3><div id="pcApps">${pcAppsHtml(p.id)}</div>`;
    html += `<h3>PC</h3><div class="actions">
      <button class="btn secondary small" data-a="message">Send message</button>
      ${p.disabled ? '<button class="btn secondary small" data-a="enable">Put back in service</button>' : '<button class="btn secondary small" data-a="disable">Out of service…</button>'}
      <button class="btn secondary small" data-a="rename">Rename / location</button>
      <button class="btn secondary small" data-a="token">New device token…</button>
      ${p.enrolled ? '<button class="btn danger small" data-a="revoke">Revoke token</button>' : ''}
      <button class="btn danger small" data-a="delete">Remove PC</button>
      ${isSuper() ? `<button class="btn danger small" data-a="uninstall" ${p.online ? '' : 'disabled title="The PC is offline. Use the uninstall code at the PC instead."'}>Uninstall Library PC…</button>` : ''}</div>`;
    $('#dBody').innerHTML = html;
  }
  const ROLE = { guest: ['Guest', 'free', 'no password'], admin: ['Admin', 'in_use', ''], other: ['Not allowed', 'ending', 'not the guest or admin account'], builtin: ['Built-in', 'offline', 'disabled'] };
  function pcAccHtml(pcId) {
    if (pcAcc.id !== pcId || Date.now() - pcAcc.at > 20_000) loadPcAcc(pcId);
    if (pcAcc.id !== pcId || !pcAcc.data) return '<p class="muted small">Loading…</p>';
    const d = pcAcc.data;
    if (!d.accounts) return '<p class="muted small">Not reported yet. Installed PCs (client 1.5+) report their accounts within a minute of starting.</p>';
    const shown = d.accounts.filter((a) => a.role !== 'builtin');
    const list = '<ul class="devlist">' + shown.map((a) => {
      const r = ROLE[a.role] || ROLE.other; const bad = a.role === 'other' && a.enabled;
      const notes = [a.admin ? 'administrator' : '', a.enabled ? '' : 'disabled', r[2]].filter(Boolean).join(' · ');
      return '<li class="' + (bad ? 'gone' : 'ok') + '"><span>' + (bad ? '⚠' : '✓') + '</span><b>' + esc(a.name) + '</b> <span class="tag ' + r[1] + '">' + r[0] + '</span><span class="muted">' + esc(notes) + '</span></li>';
    }).join('') + '</ul>';
    const m = d.managed;
    const pw = m.on
      ? '<div class="actions"><button class="btn small" data-a="showpw" ' + (m.hasPassword ? '' : 'disabled title="The PC has not set it yet"') + '>🔑 Show admin password</button><button class="btn secondary small" data-a="rotatepw">New password</button></div>'
        + '<p class="muted small">' + (m.hasPassword ? 'Managed password for <b>' + esc(m.account) + '</b>, set ' + dt(m.setAt) + '.' : 'The PC sets a managed password within a minute of connecting.') + ' Each look is written to the Activity log.</p><div id="pwBox"></div>'
      : '<p class="muted small">Admin password not managed (Settings → Privacy → Manage the PCs\' admin password).</p>';
    const ev = d.events.length
      ? '<div class="hist"><table><thead><tr><th>When</th><th>What</th><th>Account</th><th>By</th></tr></thead><tbody>' + d.events.slice(0, 15).map((e) => '<tr><td>' + dt(e.at) + '</td><td>' + esc(e.label) + (e.action ? '<br><span class="muted small">' + esc(e.action) + '</span>' : '') + '</td><td>' + esc(e.account) + '</td><td>' + esc(e.by) + '</td></tr>').join('') + '</tbody></table></div>'
      : '<p class="muted small">No account changes recorded.</p>';
    return list + pw + '<p class="muted small" style="margin:10px 0 4px"><b>Account changes</b></p>' + ev;
  }
  const appLabel = (name) => { let s = name.includes('.') ? name.split('.').slice(1).join('.') : name; s = s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[._]/g, ' ').trim(); return s || name; };
  // "1.13.0 (service)" older than "1.14.0"?
  const verOld = (v, latest) => { const p = (x) => String(x).match(/\d+/g)?.map(Number) || []; const a = p(v); const b = p(latest); for (let i = 0; i < 3; i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d < 0; } return false; };
  function pcAppsHtml(pcId) {
    if (pcAppsC.id !== pcId || Date.now() - pcAppsC.at > 30_000) loadPcApps(pcId);
    if (pcAppsC.id !== pcId || !pcAppsC.data) return '<p class="muted small">Loading…</p>';
    const d = pcAppsC.data;
    const refresh = `<div class="actions"><button class="btn secondary small" data-a="apps-scan" ${d.online ? '' : 'disabled title="The PC is offline"'}>Refresh list</button></div>`;
    if (!d.apps) return `<p class="muted small">Not reported yet. ${d.online ? 'Click Refresh to list the apps.' : 'The PC is offline.'}</p>${refresh}`;
    const removable = d.apps.filter((a) => a.removable);
    const rows = removable.map((a) => `<li class="ok"><span>▸</span><b>${esc(appLabel(a.name))}</b> <span class="muted small">${esc(a.name)}</span><button class="btn danger small" data-app-remove="${esc(a.name)}" ${d.online ? '' : 'disabled'}>Uninstall</button></li>`).join('');
    return `<ul class="applist">${rows || '<li class="muted">No apps that can be removed. Only apps patrons add (from the Microsoft Store) are listed here.</li>'}</ul>
      <p class="muted small">${removable.length} removable · ${d.apps.length - removable.length} Windows app(s) hidden · reported ${dt(d.at)}.</p>${refresh}`;
  }
  async function loadPcApps(pcId) {
    if (pcAppsC.loading === pcId) return;
    pcAppsC.loading = pcId;
    try {
      const data = await api('GET', '/api/admin/pcs/' + encodeURIComponent(pcId) + '/apps');
      Object.assign(pcAppsC, { id: pcId, at: Date.now(), data });
      if (openPc === pcId && $('#pcApps')) $('#pcApps').innerHTML = pcAppsHtml(pcId);
    } catch { /* retry next render */ } finally { pcAppsC.loading = false; }
  }
  async function loadPcAcc(pcId) {
    if (pcAcc.loading === pcId) return;
    pcAcc.loading = pcId;
    try {
      const data = await api('GET', '/api/admin/pcs/' + encodeURIComponent(pcId) + '/accounts');
      const pwOpen = $('#pwBox') && $('#pwBox').innerHTML;
      Object.assign(pcAcc, { id: pcId, at: Date.now(), data });
      if (openPc === pcId && $('#pcAcc') && !pwOpen) $('#pcAcc').innerHTML = pcAccHtml(pcId);
    } catch { /* retry next render */ } finally { pcAcc.loading = false; }
  }

  // Show only the first 10 rows of a table, with a "Show more" button that reveals the rest (CSS hides rows 11+).
  function collapsible(tableHtml, count, { open = false, noun = 'rows' } = {}) {
    if (count <= 10) return tableHtml;
    return `<div class="collapsy${open ? ' open' : ''}">${tableHtml}<button type="button" class="btn secondary small showmore">Show all ${count} ${noun}</button></div>`;
  }

  function pcHistHtml(pcId) {
    if (pcHist.id !== pcId || Date.now() - pcHist.at > 20_000) loadPcHist(pcId);
    if (pcHist.id !== pcId || !pcHist.data) return '<p class="muted small" style="padding:8px 10px;margin:0">Loading…</p>';
    const rows = pcHist.data.sessions;
    if (!rows.length) return '<p class="muted small" style="padding:8px 10px;margin:0">Nobody has used this PC yet.</p>';
    const day = (t) => new Date(Number(t)).toLocaleDateString([], { day: 'numeric', month: 'short' });
    const table = `<table><thead><tr><th>When</th><th>Who</th><th>Min</th><th>Ended by</th><th></th></tr></thead><tbody>${rows.map((r) => {
      const mins = r.endedAt ? Math.round((r.endedAt - r.startedAt) / 60000) : null;
      const who = r.user ? `<button class="linkbtn" data-openuser="${r.user.id}" title="${esc(r.user.email)}">${esc(r.user.name || r.user.email)}</button>`
        : `<button class="linkbtn muted" data-activity="${r.id}" title="Guest session (no Google account): open its apps and websites">${esc(r.guestLabel || 'Guest')}</button>`;
      return `<tr><td>${day(r.startedAt)} ${hm(r.startedAt)}</td><td>${who}${devTags(r.devices)}</td><td>${mins === null ? '<span class="tag in_use">now</span>' : mins}${r.extensions ? ` <span class="muted">+${r.extensions}×</span>` : ''}</td><td>${esc(REASON[r.endReason] || r.endReason || '')}</td><td><button class="linkbtn" data-activity="${r.id}">Apps &amp; sites</button></td></tr>`;
    }).join('')}</tbody></table>`;
    return collapsible(table, rows.length, { open: pcHist.expandedId === pcId, noun: 'sessions' })
      + (pcHist.data.total > rows.length ? `<p class="muted small" style="padding:6px 10px;margin:0">Last ${rows.length} of ${pcHist.data.total}. All sessions: Sessions tab or History CSV.</p>` : '');
  }
  async function loadPcHist(pcId) {
    if (pcHist.loading === pcId) return;
    pcHist.loading = pcId;
    try {
      const data = await api('GET', `/api/admin/pcs/${encodeURIComponent(pcId)}/history?limit=50`);
      Object.assign(pcHist, { id: pcId, at: Date.now(), data });
      if (openPc === pcId && $('#pcHist')) { $('#pcHist').innerHTML = pcHistHtml(pcId); $('#pcHistCount').textContent = `(${data.total})`; }
    } catch { /* shown as "Loading…" until the next try */ } finally { pcHist.loading = false; }
  }
  // From a PC's history to a patron (and back), and from a patron's history to a PC.
  /** One session's app and website names (admins only; every look is written to the activity log). */
  async function openActivity(sessionId, back) {
    let d;
    try { d = await api('GET', `/api/admin/sessions/${sessionId}/activity`); } catch (e) { toast(e.message, true); return; }
    const s = d.session;
    const backBtn = back.pc ? `<button class="icon back" data-openpc="${esc(back.pc)}" aria-label="Back">←</button>`
      : back.user ? `<button class="icon back" data-openuser="${back.user}" data-back-pc="${esc(back.fromPc || '')}" aria-label="Back">←</button>` : '';
    openPc = null; openUser = null; // live updates don't redraw this view
    $('#drawer').hidden = false;
    $('#dTitle').innerHTML = `${backBtn}Apps &amp; sites`;
    const who = s.user ? `${esc(s.user.name || s.user.email)} <span class="muted">${esc(s.user.email)}</span>` : esc(s.guestLabel || 'Guest');
    const appsTable = `<table><tbody>${d.apps.map((a) => `<tr><td>${esc(a.name)}</td><td style="text-align:right">${a.minutes ? `${a.minutes} min` : '<span class="muted">opened</span>'}</td></tr>`).join('') || '<tr><td class="muted">No apps recorded for this session.</td></tr>'}</tbody></table>`;
    const sitesTable = `<table><tbody>${d.sites.map((x) => `<tr><td>${esc(x.domain)}</td><td class="muted">${x.visits} visit${x.visits === 1 ? '' : 's'}</td><td class="muted" style="text-align:right">${hm(x.first)}${x.last && x.last !== x.first ? `–${hm(x.last)}` : ''}</td></tr>`).join('') || `<tr><td class="muted">${s.endedAt ? 'No websites recorded for this session.' : 'Website names are read when the session ends.'}</td></tr>`}</tbody></table>`;
    $('#dBody').innerHTML = `<dl class="dl"><dt>PC</dt><dd>${esc(s.pcName || s.pcId)}</dd><dt>Who</dt><dd>${who}</dd>
        <dt>Session</dt><dd>${dt(s.startedAt)} – ${s.endedAt ? hm(s.endedAt) : '<span class="tag in_use">now</span>'}</dd></dl>
      <h3>Apps <span class="muted">(time in front)</span></h3>
      <div class="hist">${collapsible(appsTable, d.apps.length, { noun: 'apps' })}</div>
      <h3>Peripherals <span class="muted">(library devices)</span></h3>
      <div class="hist"><table><tbody>${(d.devices || []).map((x) => `<tr><td>${x.status === 'removed' ? '⚠' : '✓'} ${esc(x.kind)} – ${esc(x.name)}</td><td class="${x.status === 'removed' ? '' : 'muted'}">${x.status === 'removed' ? 'unplugged' : 'plugged back in'}</td><td class="muted" style="text-align:right">${hm(x.at)}</td></tr>`).join('') || '<tr><td class="muted">Nothing was unplugged during this session.</td></tr>'}</tbody></table></div>
      <h3>Websites <span class="muted">(names only)</span></h3>
      <div class="hist">${collapsible(sitesTable, d.sites.length, { noun: 'websites' })}</div>
      <p class="muted small">${d.tracking ? `Names only – no full addresses, page titles or typing. Kept ${d.keptDays} days.` : 'Recording is turned off (Settings → Privacy). Older records are deleted after their retention period.'} This view was written to the Activity log.</p>`;
  }

  $('#drawer').addEventListener('click', (e) => {
    const act = e.target.closest('[data-activity]');
    if (act) { e.stopPropagation(); openActivity(Number(act.dataset.activity), openPc ? { pc: openPc } : openUser ? { user: openUser, fromPc: backToPc } : {}); return; }
    const u = e.target.closest('[data-openuser]');
    if (u) { e.stopPropagation(); openUserDrawer(Number(u.dataset.openuser), u.dataset.backPc !== undefined ? (u.dataset.backPc || null) : openPc); return; }
    const p = e.target.closest('[data-openpc]');
    if (p) { e.stopPropagation(); openUser = null; openPc = p.dataset.openpc; backToPc = null; pcHist.at = 0; renderDrawer(); }
  }, true);

  function closeDrawer() { openPc = null; openUser = null; backToPc = null; $('#drawer').hidden = true; }
  $('#dClose').onclick = closeDrawer;
  $('#drawerBackdrop').onclick = closeDrawer; // click outside the dialog closes it
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#dialog').open && $('#rv').hidden) closeDrawer(); });

  $('#dBody').onclick = async (e) => {
    const rm = e.target.closest('[data-app-remove]');
    if (rm) {
      const id = openPc; const name = rm.dataset.appRemove;
      if (await confirmBox(`Uninstall "${appLabel(name)}" from this PC? It is removed from the guest account now.`)) {
        act(async () => { await api('POST', `/api/admin/pcs/${encodeURIComponent(id)}/apps/remove`, { name }); pcAppsC.at = 0; setTimeout(() => { if (openPc === id) loadPcApps(id); }, 2500); }, 'Uninstalling…');
      }
      return;
    }
    const b = e.target.closest('[data-a]'); if (!b) return;
    if (openUser) return userAction(b);
    const id = openPc; const base = `/api/admin/pcs/${encodeURIComponent(id)}`;
    const p = snap.pcs.find((x) => x.id === id);
    switch (b.dataset.a) {
      case 'screen': if (window.RemoteViewer) window.RemoteViewer.open(p); return;
      case 'lock': if (await confirmBox(`Lock PC #${p.number} now? ${p.session ? 'The session ends; the patron is logged off and the PC wiped.' : 'Maintenance ends; the PC logs off and is wiped.'}`)) act(() => api('POST', `${base}/lock`), 'PC locked'); return;
      case 'restart': if (await confirmBox(`Restart PC #${p.number}?${p.session ? ' The running session ends first.' : ''} Windows restarts in about 15 seconds.`)) act(() => api('POST', `${base}/restart`), 'Restart sent'); return;
      case 'wake': return act(async () => { const r = await api('POST', `${base}/wake`); toast(r.result === 'already_on' ? 'This PC is already on' : `Switch-on signal sent${r.relays ? ` (via ${r.relays} PC${r.relays > 1 ? 's' : ''} nearby${r.direct ? ' and the server' : ''})` : r.direct ? ' (by the server)' : ''}. It should be online in 1–2 minutes.`); });
      case 'shutdown': if (await confirmBox(`Shut down ${p.name}?${p.session ? ' The running session ends first; the patron is logged off and the PC wiped.' : ''} Windows shuts down in about 30 seconds.`)) act(() => api('POST', `${base}/shutdown`), 'Shut down sent'); return;
      case 'devscan': return act(async () => { await api('POST', `${base}/devices/scan`); toast(`Reading ${p.name}'s devices…`); });
      case 'showpw': return act(async () => {
        const r = await api('GET', base + '/admin-password');
        $('#pwBox').innerHTML = '<div class="pwbox"><span class="muted small">' + esc(r.account) + '</span><code id="pwVal">' + esc(r.password) + '</code><button class="btn secondary small" data-a="copypw">Copy</button></div><p class="muted small">Hidden again in 60 seconds.</p>';
        clearTimeout(window.__pwT); window.__pwT = setTimeout(() => { if ($('#pwBox')) $('#pwBox').innerHTML = ''; }, 60_000);
      });
      case 'copypw': navigator.clipboard.writeText($('#pwVal').textContent).then(() => toast('Copied')).catch(() => {}); return;
      case 'rotatepw': if (await confirmBox('Set a new admin password on ' + p.name + '? The current one stops working.')) act(async () => { await api('POST', base + '/admin-password/rotate'); pcAcc.at = 0; toast('The PC sets a new password within a few seconds'); }); return;
      case 'devclear': if (await confirmBox(`Stop watching ${p.name}'s peripherals?`)) act(() => api('DELETE', `${base}/devices`), 'No longer watched'); return;
      case 'extend': return act(() => api('POST', `${base}/extend`, { minutes: Number(b.dataset.m) }), 'Time changed');
      case 'end': if (await confirmBox(`End the session on PC #${p.number}? The patron is logged out and the PC is wiped.`)) act(() => api('POST', `${base}/end`), 'Session ended'); return;
      case 'cancel': if (await confirmBox('Cancel this reservation?')) act(() => api('POST', `${base}/cancel-reservation`), 'Reservation cancelled'); return;
      case 'start': {
        if (p.exam && !await confirmBox(`This PC is reserved for the exam "${p.exam.title}". Open a normal guest session anyway (no exam)?`)) return;
        const r = await ask(`Unlock PC #${p.number}`, [{ name: 'label', label: 'Patron name or card number (for the log)', value: 'Guest' }, { name: 'minutes', label: 'Minutes', type: 'number', value: snap.settings.sessionMinutes, min: 1 }], 'Unlock');
        if (r) act(() => api('POST', `${base}/start`, { label: r.label, minutes: Number(r.minutes) }), 'PC unlocked');
        return;
      }
      case 'exam-open': if (await confirmBox(`Open the exam "${p.exam.title}" on PC #${p.number} now? It opens the exam page for the full per-candidate time.`)) act(() => api('POST', `${base}/exam-open`), 'Exam opened'); return;
      case 'apps-scan': return act(async () => { await api('POST', `${base}/apps/scan`); pcAppsC.at = 0; setTimeout(() => { if (openPc === id) loadPcApps(id); }, 2500); }, 'Refreshing the app list…');
      case 'uninstall': {
        const r = await ask(`Remove Library PC from ${p.name}?`, [{ type: 'note', label: 'This uninstalls the Library PC software from this computer. The PC stops being locked/managed and returns to a normal Windows sign-in. It cannot be undone from here — you would re-install the MSI to manage it again.' }, { name: 'confirm', label: `Type the PC name (${p.name}) to confirm` }], 'Uninstall');
        if (r && r.confirm.trim() === p.name) act(() => api('POST', `${base}/uninstall`), 'Removing Library PC from the PC…');
        else if (r) toast('Name did not match — not uninstalled.', true);
        return;
      }
      case 'install': {
        const r = await ask(`Install apps on PC #${p.number}`, [{ type: 'note', label: 'The PC unlocks for staff so you can install software. Install apps for all users (use the PC\'s admin account). When you finish, nothing is wiped — the apps and changes are kept.' }, { name: 'minutes', label: 'Minutes to install', type: 'number', value: 60, min: 5 }], 'Start install mode');
        if (r) act(() => api('POST', `${base}/install`, { minutes: Number(r.minutes) }), 'Install mode started');
        return;
      }
      case 'message': {
        const r = await ask(`Message to PC #${p.number}`, [{ name: 'text', label: 'Shown on the PC screen', type: 'textarea' }], 'Send');
        if (r && r.text.trim()) act(async () => { const x = await api('POST', `${base}/message`, { text: r.text }); toast(x.ok ? 'Message sent' : 'PC is offline', !x.ok); });
        return;
      }
      case 'disable': {
        const r = await ask(`Take PC #${p.number} out of service`, [{ type: 'note', label: 'Any reservation is cancelled and any session ends now.' }, { name: 'reason', label: 'Reason (shown on the PC)', value: 'Out of order' }], 'Disable');
        if (r) act(() => api('POST', `${base}/disable`, { reason: r.reason }), 'PC disabled');
        return;
      }
      case 'enable': return act(() => api('POST', `${base}/enable`), 'PC back in service');
      case 'token': return showToken(id, p.number);
      case 'revoke': if (await confirmBox(`Revoke PC #${p.number}'s device token? It disconnects and can't reconnect until it is enrolled again.`)) act(() => api('DELETE', `${base}/token`), 'Token revoked'); return;
      case 'maint': {
        if (p.exam && !await confirmBox(`This PC is reserved for the exam "${p.exam.title}". Open a staff session anyway (no exam)?`)) return;
        const r = await ask(`Maintenance mode on PC #${p.number}`, [{ type: 'note', label: 'The PC unlocks for staff now. When maintenance ends, it logs off and is wiped.' }, { name: 'minutes', label: 'Minutes', type: 'number', value: 30, min: 5 }], 'Start');
        if (r) act(() => api('POST', `${base}/maintenance`, { minutes: Number(r.minutes) }), 'Maintenance mode started');
        return;
      }
      case 'maint-end': if (await confirmBox(`End maintenance on PC #${p.number}? It logs off and is wiped.`)) act(() => api('POST', `${base}/maintenance/end`), 'Maintenance ended'); return;
      case 'rename': {
        const r = await ask(`PC #${p.number}`, [{ name: 'name', label: 'Name', value: p.name }, { name: 'location', label: 'Location (shown to patrons)', value: p.location }], 'Save');
        if (r) act(() => api('PATCH', base, r), 'Saved');
        return;
      }
      case 'delete': if (await confirmBox(`Remove ${p.id} from the system? If its client is still running it will register again.`)) act(async () => { await api('DELETE', base); closeDrawer(); }, 'PC removed'); return;
      default:
    }
  };

  // ------------------------------------------------------------ history
  async function loadHistory() {
    const params = new URLSearchParams({ q: $('#hq').value, from: $('#hfrom').value, to: $('#hto').value });
    $('#hcsv').href = `/api/admin/export/sessions.csv?${params}`;
    const rows = await api('GET', `/api/admin/history?${params}`).catch(() => []);
    $('#htable tbody').innerHTML = rows.map((r) => `<tr data-sess="${r.id}"><td>#${esc(r.pc_number ?? r.pc_id)}</td><td>${r.email ? `${esc(r.name)} <span class="muted">${esc(r.email)}</span>` : esc(r.guest_label || 'Guest')}${r.source === 'offline' ? ' <span class="tag reserved" title="Started with the guest code while the server was offline">offline</span>' : ''}</td>
      <td>${dt(r.started_at)}</td><td>${r.ended_at ? hm(r.ended_at) : '<span class="tag in_use">active</span>'}</td><td>${r.ended_at ? Math.round((r.ended_at - r.started_at) / 60000) : '–'}</td><td>${esc(REASON[r.end_reason] || r.end_reason || '')}</td>
      <td class="su-only">${isSuper() ? `<button class="linkbtn" data-rename="${r.id}" data-name="${esc(r.guest_label || '')}">Rename</button> · <button class="linkbtn" data-delsess="${r.id}">Delete</button>` : ''}</td></tr>`).join('')
      || '<tr><td colspan="7" class="muted">No sessions.</td></tr>';
  }
  $('#htable').onclick = async (e) => {
    const rn = e.target.closest('[data-rename]'); const del = e.target.closest('[data-delsess]');
    if (rn) {
      const name = window.prompt('Name for this session:', rn.dataset.name || '');
      if (name === null) return;
      act(async () => { await api('PATCH', `/api/admin/sessions/${rn.dataset.rename}`, { label: name }); loadHistory(); }, 'Session renamed');
    } else if (del) {
      if (!(await ask('Delete this session from the history?', 'Delete'))) return;
      act(async () => { await api('DELETE', `/api/admin/sessions/${del.dataset.delsess}`); loadHistory(); }, 'Session deleted');
    }
  };
  $('#hgo').onclick = loadHistory;
  $('#hq').onkeydown = (e) => { if (e.key === 'Enter') loadHistory(); };

  // ------------------------------------------------------------ users
  async function loadUsers() {
    const rows = await api('GET', `/api/admin/users?q=${encodeURIComponent($('#uq').value)}`).catch(() => []);
    const lim = (u) => (u.daily_max_sessions === null && u.daily_limit_minutes === null ? '<span class="muted">default</span>'
      : `<span class="tag reserved">${u.daily_max_sessions !== null ? `${u.daily_max_sessions}/day` : ''}${u.daily_max_sessions !== null && u.daily_limit_minutes !== null ? ' · ' : ''}${u.daily_limit_minutes !== null ? `${u.daily_limit_minutes} min` : ''}</span>`);
    $('#utable tbody').innerHTML = rows.map((u) => `<tr data-user="${u.id}"><td>${esc(u.name)} <span class="muted">${esc(u.email)}</span>${u.banned ? ` <span class="tag disabled" title="${esc(u.ban_reason)}">blocked</span>` : ''}</td>
      <td>${u.total_sessions}</td><td>${u.sessions_today}</td><td>${u.no_shows}</td><td>${lim(u)}</td><td>${dt(u.last_login)}</td>
      <td>${u.banned ? (isSuper() ? `<button class="btn secondary small" data-unban="${u.id}">Unblock</button>` : '') : `<button class="btn ${isSuper() ? 'danger' : 'secondary'} small" data-ban="${u.id}" data-email="${esc(u.email)}">${isSuper() ? 'Block…' : 'Report…'}</button>`}</td></tr>`).join('')
      || '<tr><td colspan="7" class="muted">No patrons yet.</td></tr>';
  }
  $('#ugo').onclick = loadUsers;
  $('#uq').onkeydown = (e) => { if (e.key === 'Enter') loadUsers(); };
  $('#utable').onclick = async (e) => {
    const ban = e.target.closest('[data-ban]'); const unban = e.target.closest('[data-unban]');
    if (!ban && !unban) { const row = e.target.closest('[data-user]'); if (row) openUserDrawer(Number(row.dataset.user)); return; }
    if (ban) await blockOrReport(Number(ban.dataset.ban), ban.dataset.email, loadUsers);
    if (unban) act(async () => { await api('POST', `/api/admin/users/${unban.dataset.unban}/unban`); loadUsers(); }, 'Patron unblocked');
  };

  // ------------------------------------------------------------ patron drawer (history, limits, block)
  async function openUserDrawer(id, fromPc = null) {
    backToPc = fromPc;
    openPc = null; openUser = id;
    let d;
    try { d = await api('GET', `/api/admin/users/${id}`); } catch (e) { toast(e.message, true); return; }
    if (openUser !== id) return;
    const u = d.user; const L = d.limits; const T = d.totals;
    $('#drawer').hidden = false;
    const backName = backToPc && snap ? (snap.pcs.find((x) => x.id === backToPc) || {}).name : null;
    $('#dTitle').innerHTML = `${backName ? `<button class="icon back" data-openpc="${esc(backToPc)}" title="Back to ${esc(backName)}" aria-label="Back to ${esc(backName)}">←</button>` : ''}${esc(u.name || u.email)} ${u.banned ? '<span class="tag disabled">blocked</span>' : ''}`;
    const now = d.now.session ? `On PC #${d.now.session.pcNumber} until ${hm(d.now.session.endsAt)}`
      : d.now.reservation ? `Reserved PC #${d.now.reservation.pcNumber}` : d.now.queue ? `#${d.now.queue.position} in the waiting line` : '–';
    const num = (v) => (v === null || v === undefined ? '' : v);
    const histTable = `<table><thead><tr><th>PC</th><th>Started</th><th>Min</th><th>Ended by</th><th></th></tr></thead><tbody>${d.history.map((r) => `<tr><td>${r.pc_name ? `<button class="linkbtn" data-openpc="${esc(r.pc_id)}" title="${esc(r.pc_zone || '')}">${esc(r.pc_name)}</button>` : `<span class="muted">${esc(r.pc_id)} (removed)</span>`}${devTags(r.devices)}</td><td>${dt(r.started_at)}</td><td>${r.ended_at ? Math.round((r.ended_at - r.started_at) / 60000) : '<span class="tag in_use">now</span>'}${r.extensions ? ` <span class="muted">+${r.extensions}×</span>` : ''}</td><td>${esc(REASON[r.end_reason] || r.end_reason || '')}</td><td><button class="linkbtn" data-activity="${r.id}">Apps &amp; sites</button></td></tr>`).join('') || '<tr><td colspan="5" class="muted">No sessions yet.</td></tr>'}</tbody></table>`;
    $('#dBody').innerHTML = `
      <dl class="dl">
        <dt>Email</dt><dd>${esc(u.email)}</dd>
        <dt>Right now</dt><dd>${esc(now)}</dd>
        <dt>First seen</dt><dd>${dt(u.createdAt)}</dd><dt>Last sign-in</dt><dd>${dt(u.lastLogin)}</dd>
        ${u.banned ? `<dt>Block reason</dt><dd>${esc(u.banReason || '–')}</dd>` : ''}
      </dl>
      <div class="kpis" style="grid-template-columns:repeat(3,1fr)">
        ${kpi(T.sessions, 'Sessions')}${kpi(`${Math.round(T.minutes / 60)}<small> h</small>`, 'Time used')}${kpi(T.noShows, 'No-shows')}
        ${kpi(`${T.sessionsToday}<small>/${L.dailyMaxSessions || '∞'}</small>`, 'Sessions today')}${kpi(`${T.minutesToday}<small>/${L.dailyLimitMinutes || '∞'}</small>`, 'Minutes today')}${kpi(T.sessionsLast30Days, 'Last 30 days')}
      </div>
      <h3>History <span class="muted">(last ${d.history.length})</span></h3>
      <div class="hist">${collapsible(histTable, d.history.length, { noun: 'sessions' })}</div>
      <h3>Daily limits for this patron</h3>
      <p class="muted">Leave empty to use the library-wide setting (${L.defaults.dailyMaxSessions || 'unlimited'} sessions, ${L.defaults.dailyLimitMinutes || 'unlimited'} minutes). 0 = unlimited for this patron.</p>
      <form class="limitform" id="limitForm">
        <label>Sessions per day<input type="number" min="0" max="100" name="dailyMaxSessions" value="${num(L.ownDailyMaxSessions)}" placeholder="default"></label>
        <label>Minutes per day<input type="number" min="0" max="1440" name="dailyLimitMinutes" value="${num(L.ownDailyLimitMinutes)}" placeholder="default"></label>
      </form>
      <div class="actions" style="margin-top:8px">
        <button class="btn small" data-a="u-limits">Save limits</button>
        ${L.custom ? '<button class="btn secondary small" data-a="u-reset">Use library defaults</button>' : ''}
        ${u.banned ? (isSuper() ? '<button class="btn secondary small" data-a="u-unban">Unblock</button>' : '') : (isSuper() ? '<button class="btn danger small" data-a="u-ban">Block…</button>' : '<button class="btn secondary small" data-a="u-ban">Report to a super admin…</button>')}
        <a class="btn secondary small" href="/api/admin/export/sessions.csv?q=${encodeURIComponent(u.email)}">History CSV</a>
        ${u.banned || !isSuper() ? '' : '<button class="btn danger small" data-a="u-delete">Delete data…</button>'}
      </div>
`;
  }

  async function userAction(b) {
    const id = openUser;
    const refresh = async () => { await openUserDrawer(id); if (!$('#tab-users').hidden) loadUsers(); };
    switch (b.dataset.a) {
      case 'u-limits': {
        const f = $('#limitForm');
        const val = (x) => (x.value.trim() === '' ? null : Number(x.value));
        return act(async () => { await api('PUT', `/api/admin/users/${id}/limits`, { dailyMaxSessions: val(f.dailyMaxSessions), dailyLimitMinutes: val(f.dailyLimitMinutes) }); await refresh(); }, 'Limits saved');
      }
      case 'u-reset': return act(async () => { await api('PUT', `/api/admin/users/${id}/limits`, { dailyMaxSessions: null, dailyLimitMinutes: null }); await refresh(); }, 'Back to library defaults');
      case 'u-ban': return blockOrReport(id, 'this patron', refresh);
      case 'u-unban': return act(async () => { await api('POST', `/api/admin/users/${id}/unban`); await refresh(); }, 'Patron unblocked');
      case 'u-delete':
        if (!await confirmBox('Delete this patron\'s data (privacy request)? Their email and name are deleted, any session or reservation ends, and their history stays only as anonymous numbers. This cannot be undone.')) return;
        return act(async () => { await api('DELETE', `/api/admin/users/${id}`); closeDrawer(); loadUsers(); }, 'Patron data deleted');
      default:
    }
  }

  // ------------------------------------------------------------ statistics
  const WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  let stats = null; let rangeDays = 30;
  function setRange(days) {
    const to = new Date(); const from = new Date(); from.setDate(to.getDate() - days + 1);
    $('#sfrom').value = iso(from); $('#sto').value = iso(to);
  }
  async function loadStats() {
    if (!$('#sfrom').value) setRange(rangeDays);
    const q = new URLSearchParams({ from: $('#sfrom').value, to: $('#sto').value });
    $$('#exportMenu a').forEach((a) => { a.href = `/api/admin/export/${a.dataset.report}.csv?${q}`; });
    try { stats = await api('GET', `/api/admin/stats?${q}`); } catch (e) { toast(e.message, true); return; }
    renderStats();
  }
  $('#rangeChips').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    rangeDays = Number(b.dataset.days); $$('#rangeChips button').forEach((x) => x.classList.toggle('on', x === b));
    setRange(rangeDays); loadStats();
  };
  $('#sgo').onclick = () => { $$('#rangeChips button').forEach((x) => x.classList.remove('on')); loadStats(); };
  $('#exportMenu').onclick = () => { $('.exportmenu').open = false; };
  let resizeT = null;
  window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (stats && !$('#tab-stats').hidden) renderStats(); }, 200); });

  const shortDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString([], { day: 'numeric', month: 'short' }); };
  function renderStats() {
    const s = stats; const T = s.totals;
    $('#statsRange').textContent = `${shortDate(s.daily[0].date)} – ${shortDate(s.daily[s.daily.length - 1].date)} · ${s.days} days · ${T.pcs} PCs in service`;
    const slot = T.busiestSlot ? `${WD[T.busiestSlot.weekday]} ${String(T.busiestSlot.hour).padStart(2, '0')}:00` : '–';
    const sk = (v, k, sub) => `<div class="kpi"><div class="v">${v}</div><div class="k">${esc(k)}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}</div>`;
    $('#statKpis').innerHTML = [
      sk(T.sessions.toLocaleString(), 'Sessions', `${(T.sessions / s.days).toFixed(1)} per day`),
      sk(T.patrons.toLocaleString(), 'Different patrons'),
      sk(`${T.avgMinutes}<small> min</small>`, 'Average session', `median ${T.medianMinutes} min`),
      sk(`${T.hours.toLocaleString()}<small> h</small>`, 'Total time used'),
      sk(`${T.utilization}<small>%</small>`, 'PCs in use', 'of opening hours'),
      sk(slot, 'Busiest time', T.busiestSlot ? `${T.busiestSlot.avgInUse} PCs in use on average` : ''),
      sk(T.busiestDay ? shortDate(T.busiestDay) : '–', 'Busiest day', T.busiestDay ? `${s.daily.find((d) => d.date === T.busiestDay).sessions} sessions` : ''),
      sk(T.peakInUse, 'Most PCs in use at once'),
      sk(`${T.noShowRate}<small>%</small>`, 'No-shows', `${T.noShows} of ${T.reservations} reservations`),
      sk(`${T.avgWaitMinutes}<small> min</small>`, 'Average wait in line'),
    ].join('');
    const fmtD = (r) => shortDate(r.date);
    drawChart('daily', () => barChart(s.daily.map((d) => ({ label: fmtD(d), value: d.sessions, tip: `<b>${fmtD(d)}</b><br>${d.sessions} sessions · ${d.patrons} patrons<br>${d.hours} h used · peak ${d.peakInUse} PCs` })), { unit: 'sessions' }),
      ['Date', 'Sessions', 'Patrons', 'Hours', 'Peak PCs'], s.daily.map((d) => [d.date, d.sessions, d.patrons, d.hours, d.peakInUse]));
    drawChart('avglen', () => lineChart(s.daily.map((d) => ({ label: fmtD(d), value: d.sessions ? d.avgMinutes : null, tip: `<b>${fmtD(d)}</b><br>${d.sessions ? `${d.avgMinutes} min on average` : 'no sessions'}` }))),
      ['Date', 'Average minutes', 'Sessions'], s.daily.map((d) => [d.date, d.avgMinutes, d.sessions]));
    drawChart('hours', () => barChart(s.byHour.map((h) => ({ label: `${h.hour}`, value: h.sessions, tip: `<b>${String(h.hour).padStart(2, '0')}:00–${String(h.hour + 1).padStart(2, '0')}:00</b><br>${h.sessions} sessions started` })), { unit: 'sessions', labelEvery: 3 }),
      ['Hour', 'Sessions started'], s.byHour.map((h) => [`${String(h.hour).padStart(2, '0')}:00`, h.sessions]));
    drawChart('heat', () => heatmap(s.busiest),
      ['Weekday', ...Array.from({ length: 24 }, (_, h) => `${h}h`)], s.busiest.map((row, i) => [WD[i], ...row]));
    drawChart('pcs', () => barChart(s.perPc.map((p) => ({ label: `${p.number}`, value: p.utilization, tip: `<b>PC #${p.number}</b><br>${p.utilization}% in use<br>${p.sessions} sessions · ${Math.round(p.minutes / 60)} h` })), { unit: '%', labelEvery: Math.max(1, Math.ceil(s.perPc.length / 25)), height: 180 }),
      ['PC', 'Sessions', 'Hours', '% in use'], s.perPc.map((p) => [`#${p.number}`, p.sessions, Math.round(p.minutes / 60), p.utilization]));
  }

  /** Render a chart card; the "Table" button swaps the chart for its data table (accessibility). */
  function drawChart(name, makeSvg, header, rows) {
    const card = $(`.chart-card[data-chart="${name}"]`);
    const box = $('.chart', card);
    const btn = $('[data-table]', card);
    const show = () => {
      if (card.dataset.view === 'table') {
        box.innerHTML = `<div class="tablewrap"><table><thead><tr>${header.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
        btn.textContent = 'Chart';
      } else {
        W = Math.max(300, Math.round(box.clientWidth || 800));
        box.innerHTML = makeSvg();
        btn.textContent = 'Table';
      }
    };
    btn.onclick = () => { card.dataset.view = card.dataset.view === 'table' ? 'chart' : 'table'; show(); };
    show();
  }

  // Shared hover tooltip for every chart mark (marks carry data-tip).
  document.addEventListener('mousemove', (e) => {
    const t = e.target.closest && e.target.closest('[data-tip]');
    const tip = $('#chartTip');
    if (!t) { tip.hidden = true; return; }
    tip.innerHTML = t.dataset.tip; tip.hidden = false;
    const r = tip.getBoundingClientRect();
    let x = e.clientX + 14; let y = e.clientY + 14;
    if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 14;
    if (y + r.height > innerHeight - 8) y = e.clientY - r.height - 14;
    tip.style.left = `${x}px`; tip.style.top = `${y}px`;
  });

  function niceMax(v) {
    if (v <= 0) return 4;
    const p = 10 ** Math.floor(Math.log10(v)); const n = v / p;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
  }
  let W = 800; // set to the card's real width before each chart, so text stays at its real size
  function axes(max, h, padL, padB, unit) {
    const ticks = 4; let g = '<g class="grid">';
    for (let i = 0; i <= ticks; i++) {
      const v = (max / ticks) * i; const y = h - padB - ((h - padB - 8) * i) / ticks;
      g += `<line x1="${padL}" x2="${W}" y1="${y}" y2="${y}"/><text x="${padL - 6}" y="${y + 4}" text-anchor="end">${Number.isInteger(v) ? v : v.toFixed(1)}</text>`;
    }
    return `${g}</g>`;
  }

  /** Single-series vertical bars: one hue, 4px rounded top anchored at the baseline, 2px gap, hover tooltip. */
  function barChart(data, { labelEvery = 0, height = 220 } = {}) {
    if (!data.length || data.every((d) => !d.value)) return '<div class="empty">No sessions in this period.</div>';
    const padL = 36; const padB = 22; const h = height;
    const max = niceMax(Math.max(...data.map((d) => d.value)));
    const every = labelEvery || Math.max(1, Math.ceil(data.length / 12));
    const slot = (W - padL) / data.length; const bw = Math.max(1, slot - 2);
    let out = `<svg viewBox="0 0 ${W} ${h}" role="img" aria-label="bar chart">${axes(max, h, padL, padB)}`;
    data.forEach((d, i) => {
      const x = padL + i * slot + 1; const bh = ((h - padB - 8) * d.value) / max; const y = h - padB - bh;
      const r = Math.min(4, bw / 2, bh);
      if (bh > 0) out += `<path class="bar" d="M${x},${h - padB} V${y + r} Q${x},${y} ${x + r},${y} H${x + bw - r} Q${x + bw},${y} ${x + bw},${y + r} V${h - padB} Z"/>`;
      out += `<rect class="hit" x="${x - 1}" y="8" width="${slot}" height="${h - padB - 8}" data-tip="${esc(d.tip)}"/>`;
      if (i % every === 0) out += `<text x="${x + bw / 2}" y="${h - 6}" text-anchor="middle">${esc(d.label)}</text>`;
    });
    return `${out}</svg>`;
  }

  /** Single-series line (2px), dot + tooltip per point; gaps where a day has no sessions. */
  function lineChart(data, { height = 200 } = {}) {
    const vals = data.filter((d) => d.value !== null);
    if (!vals.length) return '<div class="empty">No sessions in this period.</div>';
    const padL = 36; const padB = 22; const h = height;
    const max = niceMax(Math.max(...vals.map((d) => d.value)));
    const step = data.length > 1 ? (W - padL - 10) / (data.length - 1) : 0;
    const every = Math.max(1, Math.ceil(data.length / 12));
    const pt = (i, v) => [padL + 5 + i * step, h - padB - ((h - padB - 8) * v) / max];
    let path = ''; let pen = false;
    data.forEach((d, i) => { if (d.value === null) { pen = false; return; } const [x, y] = pt(i, d.value); path += `${pen ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)} `; pen = true; });
    let out = `<svg viewBox="0 0 ${W} ${h}" role="img" aria-label="line chart">${axes(max, h, padL, padB)}<path class="line" d="${path}"/>`;
    data.forEach((d, i) => {
      const x = padL + 5 + i * step;
      if (d.value !== null) { const [, y] = pt(i, d.value); out += `<circle class="dot" cx="${x}" cy="${y}" r="${data.length > 60 ? 0 : 3}"/>`; }
      out += `<rect class="hit" x="${x - step / 2}" y="8" width="${Math.max(step, 6)}" height="${h - padB - 8}" data-tip="${esc(d.tip)}"/>`;
      if (i % every === 0) out += `<text x="${x}" y="${h - 6}" text-anchor="middle">${esc(d.label)}</text>`;
    });
    return `${out}</svg>`;
  }

  /** Weekday × hour heatmap, one sequential hue (light → dark = fewer → more PCs in use). */
  function heatmap(m) {
    const max = Math.max(0, ...m.flat());
    if (!max) return '<div class="empty">No sessions in this period.</div>';
    const padL = 34; const padT = 4; const padB = 18; const cw = (W - padL) / 24; const ch = 24; const h = padT + ch * 7 + padB;
    let out = `<svg viewBox="0 0 ${W} ${h}" role="img" aria-label="busiest times heatmap">`;
    m.forEach((row, wd) => {
      out += `<text x="${padL - 6}" y="${padT + wd * ch + ch / 2 + 4}" text-anchor="end">${WD[wd]}</text>`;
      row.forEach((v, hr) => {
        const pct = v ? Math.round(8 + (92 * v) / max) : 3;
        out += `<rect class="cell" x="${padL + hr * cw}" y="${padT + wd * ch}" width="${cw}" height="${ch}" rx="3" style="fill:color-mix(in oklab, var(--series) ${pct}%, var(--chart-surface))" data-tip="<b>${WD[wd]} ${String(hr).padStart(2, '0')}:00</b><br>${v} PCs in use on average"/>`;
      });
    });
    for (let hr = 0; hr < 24; hr += 3) out += `<text x="${padL + hr * cw + cw / 2}" y="${h - 4}" text-anchor="middle">${hr}h</text>`;
    return `${out}</svg><div class="heatlegend"><span>0</span><span class="ramp"></span><span>${max} PCs in use</span></div>`;
  }

  // ------------------------------------------------------------ settings
  async function loadSettings() {
    const s = await api('GET', '/api/admin/settings');
    const f = $('#settingsForm');
    for (const [k, v] of Object.entries(s)) {
      const el = f.elements[k]; if (!el) continue;
      if (el.type === 'checkbox') el.checked = !!v; else el.value = Array.isArray(v) ? v.join(', ') : v;
    }
    toggleSilentWarn();
    if ($('#latestVer')) $('#latestVer').textContent = (snap && snap.latestVersion) || '—';
    try { const bg = await api('GET', '/api/admin/lock-background'); setLockBgPreview(bg.url); } catch { /* keep */ }
  }
  function setLockBgPreview(url) {
    const img = $('#lockBgPreview');
    if (url) { img.src = url; img.hidden = false; } else { img.removeAttribute('src'); img.hidden = true; }
  }
  if ($('#lockBgFile')) {
    $('#lockBgFile').addEventListener('change', (e) => {
      const file = e.target.files[0]; e.target.value = '';
      if (!file) return;
      const fr = new FileReader();
      fr.onload = () => act(async () => {
        const up = await api('POST', '/api/admin/assets', { mime: file.type, data: String(fr.result).split(',')[1] || '' });
        await api('PUT', '/api/admin/lock-background', { assetId: up.id });
        setLockBgPreview(`/api/map/asset/${up.id}`);
      }, 'Background saved');
      fr.readAsDataURL(file);
    });
    $('#lockBgClear').addEventListener('click', () => act(async () => { await api('PUT', '/api/admin/lock-background', { assetId: '' }); setLockBgPreview(null); }, 'Background removed'));
  }
  const toggleSilentWarn = () => { const el = $('#silentWarn'); if (el) el.hidden = $('#settingsForm').elements.remoteView.value !== 'silent'; };
  $('#settingsForm').elements.remoteView.addEventListener('change', toggleSilentWarn);
  $('#settingsForm').onsubmit = (e) => {
    e.preventDefault();
    const f = e.target; const body = {};
    for (const el of f.elements) { if (!el.name) continue; body[el.name] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value; }
    body.warnMinutes = body.warnMinutes.split(',').map((x) => parseInt(x, 10)).filter((x) => x > 0);
    act(async () => { await api('PUT', '/api/admin/settings', body); const m = $('#savedMsg'); m.hidden = false; setTimeout(() => { m.hidden = true; }, 2500); });
  };

  // ------------------------------------------------------------ PCs
  function renderPcTable() {
    if (!snap) return;
    if (document.activeElement !== $('#pcCount')) $('#pcCount').value = snap.pcs.length;
    $('#ptable tbody').innerHTML = snap.pcs.map((p) => `<tr data-pcrow="${esc(p.id)}"><td>${p.number}</td>
      <td><button class="linkbtn" data-edit="name">${esc(p.name)}</button></td><td><button class="linkbtn" data-edit="location">${esc(p.location || '+ zone')}</button></td>
      <td><span class="tag ${visualState(p)}">${STATE_LABEL[p.state]}</span></td>
      <td>${p.enrolled ? `<span class="tag free">issued ${dt(p.tokenCreatedAt)}</span>` : '<span class="tag disabled">not enrolled</span>'}</td>
      <td class="muted">${esc(p.hostname || '–')}</td><td>${esc(p.version || '–')}${snap.latestVersion && p.version && verOld(p.version, snap.latestVersion) ? ' <span class="tag reserved" title="A newer version is available; it updates itself when free">old</span>' : ''}</td><td>${p.online ? 'now' : dt(p.lastSeen)}</td>
      <td>${p.disabled ? '<button class="btn secondary small" data-row-a="enable">Enable</button>' : '<button class="btn secondary small" data-row-a="disable">Disable</button>'}
        <button class="btn danger small" data-row-a="delete">Remove</button></td></tr>`).join('')
      || '<tr><td colspan="9" class="muted">No PCs yet.</td></tr>';
    loadEnrollmentCodes();
    loadRequests();
  }

  // Rename / change zone / disable / remove straight from the table.
  $('#ptable').onclick = async (e) => {
    const row = e.target.closest('[data-pcrow]'); if (!row) return;
    const id = row.dataset.pcrow; const p = snap.pcs.find((x) => x.id === id); if (!p) return;
    const base = `/api/admin/pcs/${encodeURIComponent(id)}`;
    const ed = e.target.closest('[data-edit]');
    if (ed) {
      const r = await ask(ed.dataset.edit === 'name' ? `Rename ${p.name}` : `Zone / room of ${p.name}`, [{ name: 'v', label: ed.dataset.edit === 'name' ? 'Name (e.g. PC-01, A-12)' : 'Zone / room (e.g. Ground floor, Kids area)', value: ed.dataset.edit === 'name' ? p.name : p.location }], 'Save');
      if (r) act(() => api('PATCH', base, { [ed.dataset.edit]: r.v }), 'Saved');
      return;
    }
    const a = e.target.closest('[data-row-a]'); if (!a) return;
    if (a.dataset.rowA === 'disable') {
      const r = await ask(`Disable ${p.name} (maintenance)`, [{ type: 'note', label: 'The PC is kept but not given to patrons. Any session ends.' }, { name: 'reason', label: 'Reason (shown on the PC)', value: 'Out of order' }], 'Disable');
      if (r) act(() => api('POST', `${base}/disable`, { reason: r.reason }), 'PC disabled');
    } else if (a.dataset.rowA === 'enable') act(() => api('POST', `${base}/enable`), 'PC enabled');
    else if (a.dataset.rowA === 'delete' && await confirmBox(`Remove ${p.name}? The Library PC app is uninstalled from that computer (if it is online). It disappears from the maps too.`)) act(async () => { const r = await api('DELETE', base); toast(r.uninstallSent ? 'PC removed and the app is being uninstalled' : 'PC removed. It was offline, so uninstall the app on that computer with the offline code.', !r.uninstallSent); }, null);
  };

  $('#pcCountApply').onclick = () => act(async () => {
    const r = await api('POST', '/api/admin/pcs/count', { count: Number($('#pcCount').value), prefix: $('#pcCountPrefix').value, zone: $('#pcCountZone').value });
    const m = $('#pcCountMsg');
    m.textContent = `${r.total} PCs (+${r.added}, −${r.removed})${r.kept.length ? ` – kept ${r.kept.length} enrolled or in use: ${r.kept.slice(0, 5).join(', ')}${r.kept.length > 5 ? '…' : ''}` : ''}`;
    m.hidden = false;
  });

  // New PCs that registered themselves.
  async function loadRequests() {
    const rows = await api('GET', '/api/admin/devices/requests').catch(() => []);
    $('#reqCount').hidden = !rows.length; $('#reqCount').textContent = rows.length;
    $('#reqList').innerHTML = rows.map((r) => `<div class="req"><div><b>${esc(r.hostname)}</b>${r.suggested_number ? ` <span class="muted">· number ${r.suggested_number} from its computer name</span>` : ''}
      <div class="meta">Asked ${dt(r.created_at)} from ${esc(r.ip || '?')}${r.setup_code ? ` · code on its screen: <b>${esc(r.setup_code)}</b>` : ''}</div></div>
      <div class="actions" style="margin:0">${r.setup_code ? `<a class="btn small" href="/setup/${esc(r.setup_code)}" target="_blank">Place on map…</a>` : ''}<button class="btn secondary small" data-approve="${r.id}" data-host="${esc(r.hostname)}" data-num="${r.suggested_number || ''}">Approve…</button><button class="btn danger small" data-reject="${r.id}">Reject</button></div></div>`).join('')
      || '<p class="muted small">None right now.</p>';
  }
  $('#reqList').onclick = async (e) => {
    const ap = e.target.closest('[data-approve]'); const rj = e.target.closest('[data-reject]');
    if (rj && await confirmBox('Reject this PC? It can ask again in an hour.')) return act(async () => { await api('POST', `/api/admin/devices/requests/${rj.dataset.reject}/reject`); loadRequests(); }, 'Rejected');
    if (!ap) return;
    const next = Math.max(0, ...snap.pcs.map((p) => p.number)) + 1;
    const num = ap.dataset.num || next;
    const r = await ask(`Approve ${ap.dataset.host}`, [
      { type: 'note', label: 'Check that this is really one of the library\'s PCs (the computer name above). It then gets its own device token and starts showing the lock screen.' },
      { name: 'name', label: 'Name shown to patrons (e.g. PC-01, A-12)', value: `PC-${String(num).padStart(2, '0')}` },
      { name: 'zone', label: 'Zone / room', value: '' },
      { name: 'number', label: 'Internal number (unique)', type: 'number', value: num, min: 1 },
    ], 'Approve');
    if (r) act(async () => { await api('POST', `/api/admin/devices/requests/${ap.dataset.approve}/approve`, { name: r.name, zone: r.zone, number: Number(r.number) }); loadRequests(); }, 'Approved – place it on the map in the Map tab');
  };

  async function loadEnrollmentCodes() {
    const rows = await api('GET', '/api/admin/enrollment-codes').catch(() => []);
    $('#ectable tbody').innerHTML = rows.map((c) => `<tr><td>${dt(c.created_at)}</td><td>${esc(c.created_by)}</td><td>${dt(c.expires_at)}</td>
      <td>${c.uses} / ${c.max_uses}</td><td><button class="btn danger small" data-revoke-code="${c.id}">Revoke</button></td></tr>`).join('')
      || '<tr><td colspan="5" class="muted">No active enrollment codes.</td></tr>';
  }
  $('#ectable').onclick = async (e) => {
    const b = e.target.closest('[data-revoke-code]');
    if (b && await confirmBox('Revoke this enrollment code? PCs already enrolled keep working.')) act(async () => { await api('DELETE', `/api/admin/enrollment-codes/${b.dataset.revokeCode}`); loadEnrollmentCodes(); }, 'Code revoked');
  };
  $('#ecCreate').onclick = () => act(async () => {
    const r = await api('POST', '/api/admin/enrollment-codes', { hours: Number($('#ecHours').value), maxUses: Number($('#ecUses').value) });
    loadEnrollmentCodes();
    await ask('Enrollment code', [
      { type: 'note', label: 'Shown only now. Valid until ' + dt(r.expiresAt) + ' for up to ' + r.maxUses + ' PCs.' },
      { name: 'code', label: 'Code', value: r.code },
      { name: 'cmd', label: 'On each PC (as Administrator)', value: `.\\setup-pc.ps1 -ServerUrl ${location.origin} -EnrollmentCode ${r.code}` },
    ], 'Done');
  });

  async function showToken(pcId, number) {
    if (!await confirmBox(`Issue a new device token for PC #${number}? Its current token stops working immediately and the PC disconnects until it is configured with the new one.`)) return;
    await act(async () => {
      const r = await api('POST', `/api/admin/pcs/${encodeURIComponent(pcId)}/token`);
      await ask(`Device token for PC #${number}`, [
        { type: 'note', label: 'Shown only now. Put it in %ProgramData%\\LibraryPC\\secrets.json as "deviceToken" (or re-run setup-pc.ps1 with an enrollment code instead).' },
        { name: 'token', label: 'Device token', value: r.deviceToken },
      ], 'Done');
    });
  }
  $('#addForm').onsubmit = (e) => {
    e.preventDefault();
    const f = e.target;
    act(async () => {
      const r = await api('POST', '/api/admin/pcs/create', { count: Number(f.count.value), prefix: f.prefix.value, start: Number(f.start.value), pad: Number(f.pad.value), zone: f.zone.value, pairs: f.pairs.checked });
      const c = r.created;
      const m = $('#addMsg'); m.textContent = `Added ${c.length} PCs: ${c[0].name} … ${c[c.length - 1].name}. Place them on the map in the Map tab.`; m.hidden = false;
    });
  };

  // ------------------------------------------------------------ audit
  async function loadAudit() {
    const rows = await api('GET', '/api/admin/audit?limit=300').catch(() => []);
    $('#atable tbody').innerHTML = rows.map((a) => `<tr><td>${dt(a.ts)}</td><td>${esc(a.actor)}</td><td>${esc(a.action)}</td><td class="wrap">${esc(a.detail)}</td></tr>`).join('');
  }

  // ------------------------------------------------------------ shared with map-editor.js
  function publishSnap() {
    window.dispatchEvent(new CustomEvent('lpc-snapshot', { detail: snap }));
    const badge = $('#pendingBadge');
    if (badge) { badge.hidden = !snap.pendingDevices; badge.textContent = snap.pendingDevices || ''; }
  }
  window.LPC = {
    api, ask, toast, esc, act,
    may: (perm) => may(perm),
    getSnap: () => snap,
    remaining: (p) => remaining(p),
    openPc: (id) => { openUser = null; openPc = id; renderDrawer(); },
    showTab,
    wsSend,
  };

  // ------------------------------------------------------------ boot
  api('GET', '/api/admin/snapshot').then((s) => { snap = s; snapAt = Date.now(); applyFloorView(); publishSnap(); }).catch(() => {});
  // ------------------------------------------------------------ roles: super admin / admin
  // Super admins can do everything. Admins only what a super admin ticked (Staff tab); the server checks every
  // request, the page only hides what they can't use.
  let ME = { role: 'superadmin', permissions: [], allPermissions: {}, reasons: {} };
  const isSuper = () => ME.role === 'superadmin';
  const may = (perm) => isSuper() || ME.permissions.includes(perm);
  function applyRole() {
    document.body.classList.toggle('is-super', isSuper());
    document.body.classList.toggle('is-admin', !isSuper());
    for (const p of Object.keys(ME.allPermissions)) document.body.classList.toggle(`no-${p.replace('.', '-')}`, !may(p));
    const hideTab = (name, hide) => { const b = $(`.tabs button[data-tab="${name}"]`); if (b) b.hidden = hide; };
    hideTab('staff', !isSuper());
    hideTab('exams', !isSuper());
    hideTab('settings', !may('settings'));
    hideTab('audit', !may('audit'));
    hideTab('displays', !may('displays'));
    const pill = $('#rolePill');
    pill.hidden = false;
    pill.textContent = isSuper() ? 'Super admin' : 'Admin';
    pill.title = isSuper() ? 'You can do everything.' : `Allowed: ${ME.permissions.map((p) => ME.allPermissions[p]).join('; ') || 'looking only'}`;
    const cur = $('.tabs button[aria-selected="true"]');
    if (cur && cur.hidden) showTab('floor');
    refreshReportBadge();
  }
  async function loadMe() {
    try { ME = await api('GET', '/api/admin/me'); } catch { return; }
    applyRole();
  }

  /** Super admin: block with a reason and a written report. Admin: send a report to the super admins. */
  async function blockOrReport(userId, label, done) {
    if (isSuper()) {
      const r = await ask(`Block ${label}`, [
        { type: 'note', label: 'They can no longer book PCs, and any current session ends. The report is kept with the block.' },
        { type: 'select', name: 'reason', label: 'Why', options: ME.reasons, required: true },
        { type: 'textarea', name: 'report', label: 'Report: what happened, when and where', rows: 5, required: true, minlength: 10, placeholder: 'e.g. Tried to open the PC case at PC A-12 on Monday around 15:00. Asked to stop twice.' },
      ], 'Block');
      if (r) act(async () => { await api('POST', `/api/admin/users/${userId}/ban`, r); if (done) await done(); }, 'Patron blocked');
    } else {
      const r = await ask(`Report ${label} to a super admin`, [
        { type: 'note', label: "You can't block patrons yourself. A super admin reads your report and decides whether to block." },
        { type: 'select', name: 'reason', label: 'Why', options: ME.reasons, required: true },
        { type: 'textarea', name: 'text', label: 'Report: what happened, when and where', rows: 5, required: true, minlength: 10, placeholder: 'e.g. Tried to open the PC case at PC A-12 on Monday around 15:00. Asked to stop twice.' },
      ], 'Send report');
      if (r) act(async () => { await api('POST', `/api/admin/users/${userId}/report`, r); if (done) await done(); }, 'Report sent to the super admins');
    }
  }

  // ------------------------------------------------------------ reports tab
  async function refreshReportBadge() {
    const b = $('#reportBadge');
    if (!isSuper()) { b.hidden = true; return; }
    try {
      const d = await api('GET', '/api/admin/reports?status=open');
      b.textContent = d.reports.length; b.hidden = !d.reports.length;
    } catch { /* next time */ }
  }
  const STATUS_LABEL = { open: 'Waiting', blocked: 'Blocked', dismissed: 'Dismissed' };
  async function loadReports() {
    $('#rhelp').textContent = isSuper()
      ? 'Reports from admins about patrons. Block (the patron can no longer book PCs) or dismiss each one. Every decision is written to the Activity log.'
      : 'Your reports about patrons, and what a super admin decided.';
    let d;
    try { d = await api('GET', `/api/admin/reports?status=${encodeURIComponent($('#rstatus').value)}`); } catch (e) { toast(e.message, true); return; }
    $('#rtable tbody').innerHTML = d.reports.map((r) => `<tr>
      <td>${dt(r.createdAt)}</td>
      <td>${r.userEmail ? `<button class="linkbtn" data-openuser="${r.userId}">${esc(r.userName || r.userEmail)}</button><br><span class="muted small">${esc(r.userEmail)}</span>` : '<span class="muted">deleted patron</span>'}</td>
      <td>${esc(r.reasonLabel)}</td>
      <td class="report-text">${esc(r.text)}</td>
      <td>${esc(r.author)}</td>
      <td><span class="tag ${r.status === 'blocked' ? 'disabled' : r.status === 'open' ? 'reserved' : ''}">${STATUS_LABEL[r.status] || esc(r.status)}</span>${r.decidedBy ? `<br><span class="muted small">${esc(r.decidedBy)}, ${dt(r.decidedAt)}</span>` : ''}${r.decisionNote ? `<br><span class="small">${esc(r.decisionNote)}</span>` : ''}</td>
      <td>${isSuper() && r.status === 'open' ? `<button class="btn danger small" data-rblock="${r.id}">Block</button> <button class="btn secondary small" data-rdismiss="${r.id}">Dismiss</button>` : ''}</td></tr>`).join('')
      || `<tr><td colspan="7" class="muted">${$('#rstatus').value === 'open' ? 'No reports waiting.' : 'No reports.'}</td></tr>`;
  }
  $('#rstatus').onchange = loadReports;
  $('#rtable').onclick = async (e) => {
    const b = e.target.closest('[data-rblock]'); const x = e.target.closest('[data-rdismiss]');
    if (b) {
      const r = await ask('Block this patron', [{ type: 'note', label: "They can no longer book PCs, and any current session ends. The admin's report is kept with the block." }, { type: 'textarea', name: 'note', label: 'Your note (optional)' }], 'Block');
      if (r) act(async () => { await api('POST', `/api/admin/reports/${b.dataset.rblock}/block`, r); await loadReports(); refreshReportBadge(); }, 'Patron blocked');
    }
    if (x) {
      const r = await ask('Dismiss this report', [{ type: 'note', label: 'The patron is not blocked. The admin who wrote the report sees your decision.' }, { type: 'textarea', name: 'note', label: 'Why (optional)' }], 'Dismiss');
      if (r) act(async () => { await api('POST', `/api/admin/reports/${x.dataset.rdismiss}/dismiss`, r); await loadReports(); refreshReportBadge(); }, 'Report dismissed');
    }
  };

  // ------------------------------------------------------------ staff tab (super admins)
  async function loadStaff() {
    let d;
    try { d = await api('GET', '/api/admin/staff'); } catch (e) { toast(e.message, true); return; }
    const perms = ME.allPermissions;
    const fixed = d.fixed.map((e) => `<div class="staff-row"><div><strong>${esc(e)}</strong> <span class="tag in_use">Super admin</span><br><span class="muted small">Set in the server settings (ADMIN_EMAILS), can only be changed there.</span></div></div>`).join('');
    const rows = d.staff.map((s) => `<form class="staff-row" data-staff="${esc(s.email)}">
      <div><strong>${esc(s.email)}</strong>${s.email === ME.email ? ' <span class="muted">(you)</span>' : ''}<br><span class="muted small">added by ${esc(s.addedBy)}, ${dt(s.createdAt)}</span></div>
      <label>Role <select name="role"><option value="admin"${s.role === 'admin' ? ' selected' : ''}>Admin</option><option value="superadmin"${s.role === 'superadmin' ? ' selected' : ''}>Super admin</option></select></label>
      <fieldset class="perms" ${s.role === 'superadmin' ? 'hidden' : ''}><legend>Allowed</legend>${Object.entries(perms).map(([k, l]) => `<label class="check"><input type="checkbox" name="perm" value="${k}"${s.permissions.includes(k) ? ' checked' : ''}> ${esc(l)}</label>`).join('')}</fieldset>
      <div class="actions"><button class="btn small">Save</button><button type="button" class="btn danger small" data-remove="${esc(s.email)}">Remove</button></div>
    </form>`).join('');
    $('#staffList').innerHTML = fixed + (rows || '<p class="muted">No other staff yet. Add a Google account above.</p>');
    try { const u = await api('GET', '/api/admin/uninstall-code'); $('#uninstallCode').value = u.code || ''; } catch { /* keep */ }
    try { const a = await api('GET', '/api/admin/access-codes'); $('#guestCode').value = a.guest || ''; $('#adminCode').value = a.admin || ''; } catch { /* keep */ }
  }
  $('#uninstallForm').onsubmit = (e) => {
    e.preventDefault();
    act(async () => { await api('PUT', '/api/admin/uninstall-code', { code: $('#uninstallCode').value }); }, 'Uninstall code saved');
  };
  $('#guestCodeForm').onsubmit = (e) => {
    e.preventDefault();
    act(async () => { await api('PUT', '/api/admin/access-codes/guest', { code: $('#guestCode').value }); }, 'Guest code saved');
  };
  $('#adminCodeForm').onsubmit = (e) => {
    e.preventDefault();
    act(async () => { await api('PUT', '/api/admin/access-codes/admin', { code: $('#adminCode').value }); }, 'Admin code saved');
  };
  $('#staffAdd').onsubmit = (e) => {
    e.preventDefault();
    const f = e.target;
    act(async () => { await api('PUT', '/api/admin/staff', { email: f.email.value, role: f.role.value, permissions: [] }); f.reset(); await loadStaff(); }, 'Added. Tick what this admin may do, then Save.');
  };
  $('#staffList').addEventListener('change', (e) => {
    if (e.target.name === 'role') { const fs = e.target.closest('form').querySelector('.perms'); if (fs) fs.hidden = e.target.value === 'superadmin'; }
  });
  $('#staffList').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    const permissions = [...f.querySelectorAll('input[name="perm"]:checked')].map((i) => i.value);
    act(async () => { await api('PUT', '/api/admin/staff', { email: f.dataset.staff, role: f.role.value, permissions }); await loadStaff(); }, 'Saved');
  });
  $('#staffList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-remove]');
    if (!b) return;
    const r = await ask(`Remove ${b.dataset.remove}`, [{ type: 'note', label: 'They lose access to the dashboard at once.' }], 'Remove');
    if (r) act(async () => { await api('DELETE', `/api/admin/staff/${encodeURIComponent(b.dataset.remove)}`); await loadStaff(); }, 'Removed');
  });

  // ------------------------------------------------------------ exams (super admins)
  const examPcSel = new Set();
  let examPcViewMode = 'list'; let examLayout = null; let examLayoutKey = null;
  const EXAM_STATUS = { scheduled: 'Scheduled', active: 'In progress', done: 'Finished', cancelled: 'Cancelled' };
  const examDT = (ms) => new Date(ms).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

  function renderExamPcList() {
    const box = $('#examPcList'); if (!box) return;
    const q = ($('#examPcSearch').value || '').toLowerCase();
    const pcs = (snap ? snap.pcs : []).filter((p) => p.state !== 'disabled')
      .filter((p) => !q || p.name.toLowerCase().includes(q) || (p.location || '').toLowerCase().includes(q));
    box.innerHTML = pcs.map((p) => `<label class="exampc${examPcSel.has(p.id) ? ' on' : ''}"><input type="checkbox" value="${esc(p.id)}"${examPcSel.has(p.id) ? ' checked' : ''}>
      <span>${esc(p.name)}</span><span class="tag ${p.state}">${STATE_LABEL[p.state] || p.state}</span>${p.location ? `<span class="muted small">${esc(p.location)}</span>` : ''}${p.exam ? ' <span class="tag exam">exam</span>' : ''}</label>`).join('')
      || '<p class="muted small">No PCs match.</p>';
    $('#examPcCount').textContent = `${examPcSel.size} selected`;
  }
  async function renderExamMap() {
    const box = $('#examMap'); if (!box) return;
    if (!snap) { box.innerHTML = '<p class="muted small">Loading…</p>'; return; }
    const pcs = {};
    for (const p of snap.pcs) pcs[p.id] = { name: p.name, number: p.number, zone: p.location, state: p.state };
    const key = snap.layout ? `${snap.layout.id}:${snap.layout.updatedAt}` : 'none';
    if (key !== examLayoutKey) { examLayoutKey = key; const l = snap.layout ? await api('GET', '/api/admin/layouts/active').catch(() => null) : null; examLayout = l ? l.data : null; }
    const layout = examLayout || window.FloorMap.autoLayout(pcs);
    box.innerHTML = window.FloorMap.render(layout, { pcs, assetUrl: (a) => `/api/map/asset/${a}`, tooltips: true, selectedPcs: examPcSel });
  }
  // One candidate row: name, email, and (per-candidate only) their own link.
  function addExamCandRow(c = {}) {
    const row = document.createElement('div');
    row.className = 'examcand-row';
    row.innerHTML = `<input class="c-name" placeholder="Name" maxlength="80" value="${esc(c.name || '')}">
      <input class="c-email" type="email" placeholder="Email (optional)" value="${esc(c.email || '')}">
      <input class="c-url" type="url" placeholder="Their link (optional)" value="${esc(c.url || '')}">
      <button type="button" class="icon c-del" title="Remove" aria-label="Remove candidate">✕</button>`;
    $('#examCandRows').appendChild(row);
  }
  function examCandidates() {
    return [...document.querySelectorAll('#examCandRows .examcand-row')].map((r) => ({
      name: r.querySelector('.c-name').value.trim(),
      email: r.querySelector('.c-email').value.trim(),
      url: r.querySelector('.c-url').value.trim(),
    })).filter((c) => c.name || c.email || c.url);
  }
  function resetExamCands() { $('#examCandRows').innerHTML = ''; addExamCandRow(); }

  function bindExamForm() {
    const f = $('#examForm'); if (!f || f._bound) return; f._bound = true;
    resetExamCands();
    $('#examCandAdd').addEventListener('click', () => addExamCandRow());
    $('#examCandRows').addEventListener('click', (e) => {
      if (!e.target.closest('.c-del')) return;
      e.target.closest('.examcand-row').remove();
      if (!$('#examCandRows').children.length) addExamCandRow();
    });
    // Per-candidate on -> show the link column; off -> hide it.
    const syncPerc = () => { $('#examCandsEdit').classList.toggle('perc', f.elements.perCandidate.checked); };
    f.elements.perCandidate.addEventListener('change', syncPerc); syncPerc();
    f.elements.lockdown.addEventListener('change', () => { $('#allowedRow').hidden = f.elements.lockdown.value !== 'sites'; });
    $('#examPcSearch').addEventListener('input', renderExamPcList);
    $('#examPcView').addEventListener('click', (e) => {
      const b = e.target.closest('[data-v]'); if (!b) return;
      examPcViewMode = b.dataset.v;
      document.querySelectorAll('#examPcView button').forEach((x) => x.classList.toggle('on', x.dataset.v === examPcViewMode));
      $('#examPcList').hidden = examPcViewMode !== 'list';
      $('#examMap').hidden = examPcViewMode !== 'map';
      $('#examPcSearch').style.visibility = examPcViewMode === 'list' ? '' : 'hidden';
      if (examPcViewMode === 'map') renderExamMap(); else renderExamPcList();
    });
    $('#examMap').addEventListener('click', (e) => {
      const g = e.target.closest('[data-pc]'); if (!g) return;
      const id = g.dataset.pc; const p = snap && snap.pcs.find((x) => x.id === id);
      if (p && p.state === 'disabled') return;
      if (examPcSel.has(id)) examPcSel.delete(id); else examPcSel.add(id);
      renderExamMap(); $('#examPcCount').textContent = `${examPcSel.size} selected`;
    });
    $('#examPcList').addEventListener('change', (e) => {
      const cb = e.target.closest('input[type=checkbox]'); if (!cb) return;
      if (cb.checked) examPcSel.add(cb.value); else examPcSel.delete(cb.value);
      cb.closest('.exampc').classList.toggle('on', cb.checked);
      $('#examPcCount').textContent = `${examPcSel.size} selected`;
    });
    f.onsubmit = (e) => {
      e.preventDefault();
      const start = f.elements.start.value ? new Date(f.elements.start.value).getTime() : NaN;
      if (!Number.isFinite(start)) return toast('Choose a start time.', true);
      const until = f.elements.until.value ? new Date(f.elements.until.value).getTime() : null;
      if (until !== null && until <= start) return toast('"Open until" must be after the start time.', true);
      if (!examPcSel.size) return toast('Choose at least one PC.', true);
      const body = {
        title: f.elements.title.value, url: f.elements.url.value, lockdown: f.elements.lockdown.value,
        startsAt: start, windowEndsAt: until, durationMinutes: Number(f.elements.duration.value),
        perCandidate: f.elements.perCandidate.checked,
        allowed: f.elements.lockdown.value === 'sites' ? f.elements.allowed.value.split('\n').map((x) => x.trim()).filter(Boolean) : [],
        candidates: examCandidates(),
        pcIds: [...examPcSel],
      };
      act(async () => {
        const ex = await api('POST', '/api/admin/exams', body);
        f.reset(); examPcSel.clear(); $('#allowedRow').hidden = true; resetExamCands(); $('#examCandsEdit').classList.remove('perc'); if (examPcViewMode === 'map') renderExamMap(); else renderExamPcList();
        await loadExams();
        const note = ex.perCandidate
          ? `Each candidate has their own 6-digit code (shown in the list below). They type it at any of the ${ex.pcIds.length} reserved PC(s) to open "${ex.title}" for ${ex.durationMinutes} min.`
          : `Candidates type ${ex.code} at any of the ${ex.pcIds.length} reserved PC(s) to open "${ex.title}" for ${ex.durationMinutes} min each. The code is also shown in the list below.`;
        await ask(ex.perCandidate ? 'Exam created — per-candidate codes' : `Exam created — code ${ex.code}`, [{ type: 'note', label: note }], 'OK');
      }, 'Exam created');
    };
  }
  async function loadExams() {
    bindExamForm(); if (examPcViewMode === 'map') renderExamMap(); else renderExamPcList();
    let d;
    try { d = await api('GET', '/api/admin/exams'); } catch (e) { return toast(e.message, true); }
    const byName = (ids) => ids.map((id) => { const p = snap && snap.pcs.find((x) => x.id === id); return p ? p.name : id; });
    $('#examList').innerHTML = d.exams.map((e) => {
      const pcs = byName(e.pcIds);
      const live = e.status === 'scheduled' || e.status === 'active';
      const lock = { locked: 'Locked to the exam page', sites: 'Exam page + allowed sites', free: 'Free desktop' }[e.lockdown];
      const sameDay = new Date(e.startsAt).toDateString() === new Date(e.windowEndsAt).toDateString();
      const windowTxt = `${examDT(e.startsAt)} → ${sameDay ? hm(e.windowEndsAt) : examDT(e.windowEndsAt)}`;
      const cand = (c) => `${esc(c.name)}${c.email ? ` &lt;${esc(c.email)}&gt;` : ''}${e.perCandidate && c.code ? ` <b class="examcandcode">${esc(c.code)}</b>` : ''}${c.url ? ` <a href="${esc(c.url)}" target="_blank" rel="noopener">link</a>` : ''}${c.used ? ' <span class="muted">✓ used</span>' : ''}`;
      return `<div class="examrow ${e.status}">
        <div class="examrow-main">
          <div><strong>${esc(e.title)}</strong> <span class="tag ${e.status === 'active' ? 'exam' : e.status === 'cancelled' || e.status === 'done' ? 'offline' : 'reserved'}">${EXAM_STATUS[e.status]}</span></div>
          <div class="muted small">${windowTxt} · <strong>${e.durationMinutes} min</strong> each · ${esc(lock)}${e.perCandidate ? ' · own code per candidate' : ''} · <a href="${esc(e.url)}" target="_blank" rel="noopener">exam link</a></div>
          <div class="muted small">${pcs.length} PC(s): ${esc(pcs.join(', '))}</div>
          ${e.candidates.length ? `<div class="examcands">${e.candidates.map((c) => `<span class="examcand${c.used ? ' used' : ''}">${cand(c)}</span>`).join('')}</div>` : ''}
        </div>
        <div class="examrow-side">
          ${e.code ? `<div class="examcode" title="Candidates type this at the PC">${esc(e.code)}</div>` : ''}
          ${live ? `<button class="btn danger small" data-examcancel="${e.id}">Cancel</button>` : ''}
        </div></div>`;
    }).join('') || '<p class="muted">No exams yet.</p>';
  }
  $('#examList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-examcancel]'); if (!b) return;
    const r = await ask('Cancel this exam?', [{ type: 'note', label: 'The PCs are freed. Any candidate currently in the exam is signed out.' }], 'Cancel exam');
    if (r) act(async () => { await api('POST', `/api/admin/exams/${b.dataset.examcancel}/cancel`); await loadExams(); }, 'Exam cancelled');
  });

  connect();
  // Restore the last tab once the role is known (an admin may not have that tab).
  loadMe().finally(() => {
    let initial = 'floor'; try { initial = localStorage.getItem('lpc-tab') || 'floor'; } catch { /* ignore */ }
    const btn = $(`.tabs button[data-tab="${initial}"]`);
    showTab(btn && !btn.hidden ? initial : 'floor');
  });
})();
