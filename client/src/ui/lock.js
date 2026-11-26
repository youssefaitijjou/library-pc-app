/* Lock screen renderer. Talks to the main process only through window.lpc (preload). */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const lpc = window.lpc || demoBridge();
  let code = '';
  let busy = false;
  let view = null;
  let revealed = false; // a free PC shows only the corner button until it is pressed
  let resTimerBase = null; // { ms, at }
  let idleTimer = null;
  let examTick = null;

  const mmss = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

  function setMessage(title, text, { spinner = false, danger = false } = {}) {
    $('qrPanel').hidden = true; $('codePanel').hidden = true; $('setupPanel').hidden = true;
    $('message').hidden = false;
    $('message').classList.toggle('danger', danger);
    $('msgSpinner').hidden = !spinner;
    $('msgTitle').textContent = title;
    $('msgText').textContent = text || '';
  }

  function render() {
    if (!view) return;
    // A show only runs on an idle / locked PC – never over someone's session (no surprise audio).
    const showOn = view.show && !view.session && view.state !== 'in_use' && view.state !== 'exam';
    applyShow(showOn ? view.show : null, view.clockOffset || 0);
    clearInterval(examTick); examTick = null;
    applyBackground();
    if (view.state !== 'free') revealed = false; // reset the corner-button reveal once the PC is used / reserved
    $('useBtn').hidden = true; $('chooser').hidden = true; document.body.classList.remove('idle-hidden'); // the free/reserved view re-sets these
    $('trackNote').hidden = !view.tracking;
    $('pcNumber').textContent = view.pc.name || `#${view.pc.number}`;
    const ready = view.phase === 'ready';
    if (view.phase === 'preparing') return setMessage('Preparing this computer…', 'One moment please.', { spinner: true });
    if (view.phase === 'ending') return setMessage('Session ended', 'Logging out and erasing files. Thank you for visiting the library!', { spinner: true });
    if (view.connection === 'service') return setMessage('Starting…', 'Waiting for the Library PC service. If this lasts more than a minute, please tell staff.', { spinner: true });
    if (view.fatal) return setMessage('This computer is not available', view.fatal, { danger: true });
    if (view.state === 'setup') return renderSetup();
    if (view.state === 'closed') return setMessage('The library is closed', view.closedMessage || 'Computers are closed for today.');
    if (view.state === 'disabled') return setMessage('Out of service', view.disabledReason || 'Please use another computer.', { danger: true });
    if (view.connection !== 'online') return setMessage('Connecting…', 'This computer cannot reach the library server right now. If this lasts, please ask staff.', { spinner: true });
    // Online exam: this PC is reserved. Candidates type the shared exam code to begin (open exam is shown by the exam window).
    if (view.exam && view.exam.phase !== 'open' && !view.session) return renderExamWait();

    $('message').hidden = true;
    $('setupPanel').hidden = true;
    $('qrPanel').hidden = !view.qrSvg;
    $('codePanel').hidden = false;
    if (view.qrSvg) {
      // Rendered as an <img> data URI so the SVG can never run script.
      $('qrImg').src = `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(view.qrSvg)))}`;
    }
    // The "free PC shows only a corner button" behaviour (background was applied above).
    const reserved = view.state === 'reserved';
    const showPanels = reserved || revealed; // reserved PCs show the QR + code place automatically
    document.body.classList.toggle('idle-hidden', !showPanels);
    $('useBtn').hidden = showPanels;
    $('lockMessage').textContent = view.lockMessage || '';
    const badge = $('statusBadge');
    if (view.state === 'reserved') {
      badge.className = 'status reserved';
      resTimerBase = { ms: view.reservationRemainingMs, at: Date.now() };
      updateReservationBadge();
      $('qrTitle').textContent = 'Reserved? Scan with the same account';
    } else {
      badge.className = 'status';
      badge.textContent = 'Available';
      resTimerBase = null;
      $('qrTitle').textContent = 'Scan to use this computer';
    }
    document.querySelectorAll('#keypad button').forEach((b) => { b.disabled = !ready || busy; });
  }

  // ------------------------------------------------------------ show mode (synchronized image / audio / video)
  let curShowId = null;
  let showTimer = null;
  const clearShowTimer = () => { if (showTimer) { clearTimeout(showTimer); showTimer = null; } };

  function stopShow() {
    clearShowTimer();
    curShowId = null;
    const w = $('show'); if (!w) return;
    w.hidden = true; w.className = '';
    const v = $('showVid'); const a = $('showSnd');
    try { v.pause(); v.onloadedmetadata = null; v.removeAttribute('src'); v.load(); } catch { /* ignore */ }
    try { a.pause(); a.onloadedmetadata = null; a.removeAttribute('src'); a.load(); } catch { /* ignore */ }
    $('showImg').removeAttribute('src'); $('showImg').style.cssText = '';
    $('showVid').style.cssText = '';
    $('showAudio').hidden = true; $('showWait').hidden = true;
  }

  function applyShow(sh, offset) {
    if (!sh) { if (curShowId) stopShow(); return; }
    if (sh.id === curShowId) return; // this show is already running
    startShow(sh, offset || 0);
  }

  // Each screen is one window into the whole picture: size the media to the full wall and shift it to this cell.
  function cropStyle(el, wall) {
    if (!wall) { el.style.cssText = ''; return; }
    el.style.position = 'absolute';
    el.style.width = `${wall.cols * 100}%`;
    el.style.height = `${wall.rows * 100}%`;
    el.style.left = `${-wall.col * 100}%`;
    el.style.top = `${-wall.row * 100}%`;
    el.style.objectFit = 'cover';
  }

  function startShow(sh, offset) {
    stopShow();
    curShowId = sh.id;
    const wrap = $('show');
    wrap.hidden = false;
    const startLocal = (sh.startAt || 0) - offset; // server time -> our clock
    const wait = startLocal - Date.now();

    if (sh.blank) { wrap.className = ''; return; } // this PC sits this one out: black screen

    if (sh.kind === 'image') {
      wrap.className = 'kind-image';
      const img = $('showImg');
      cropStyle(img, sh.wall);
      img.style.visibility = wait > 0 ? 'hidden' : 'visible';
      $('showWait').hidden = !(wait > 0);
      img.src = sh.url;
      if (wait > 0) showTimer = setTimeout(() => { $('showWait').hidden = true; img.style.visibility = 'visible'; }, Math.min(wait, 60000));
      return;
    }
    if (sh.kind === 'video') {
      wrap.className = 'kind-video';
      const v = $('showVid');
      cropStyle(v, sh.wall);
      v.loop = !!sh.loop; v.muted = !!sh.muted; v.playsInline = true;
      const begin = () => playMedia(v, startLocal, sh.loop);
      v.onloadedmetadata = begin;
      v.src = sh.url;
      if (v.readyState >= 1) begin();
      return;
    }
    if (sh.kind === 'audio') {
      wrap.className = ''; $('showAudio').hidden = false;
      const a = $('showSnd');
      a.loop = !!sh.loop; a.muted = !!sh.muted;
      const begin = () => playMedia(a, startLocal, sh.loop);
      a.onloadedmetadata = begin;
      a.src = sh.url;
      if (a.readyState >= 1) begin();
    }
  }

  // Start the clip at the right instant; a PC that joined late seeks to where the show already is.
  function playMedia(el, startLocal, loop) {
    clearShowTimer();
    const go = () => {
      const elapsed = (Date.now() - startLocal) / 1000;
      const dur = el.duration || 0;
      if (elapsed <= 0) { try { el.currentTime = 0; } catch { /* ignore */ } el.play().catch(() => {}); return; }
      if (loop && dur > 0) { try { el.currentTime = elapsed % dur; } catch { /* ignore */ } }
      else if (dur > 0 && elapsed >= dur) return; // one-shot show already finished
      else { try { el.currentTime = elapsed; } catch { /* ignore */ } }
      el.play().catch(() => {});
    };
    const wait = startLocal - Date.now();
    $('showWait').hidden = !(wait > 0);
    if (wait > 0) showTimer = setTimeout(() => { $('showWait').hidden = true; go(); }, Math.min(wait, 60000));
    else { $('showWait').hidden = true; go(); }
  }

  /** New PC: QR code for staff, who tap its place on the map; the PC is locked meanwhile. */
  function renderSetup() {
    if (view.setupRejected) return setMessage('Not accepted', 'Library staff turned this computer down. It asks again in a few minutes.', { danger: true });
    if (!view.setup) {
      return setMessage('Setting up…', view.connection === 'online' ? 'Contacting the library server…' : 'This computer cannot reach the library server. Check the network cable, or tell staff.', { spinner: true });
    }
    $('message').hidden = true; $('codePanel').hidden = true;
    $('qrPanel').hidden = false; $('setupPanel').hidden = false;
    if (view.setup.qrSvg) $('qrImg').src = `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(view.setup.qrSvg)))}`;
    $('qrTitle').textContent = 'Staff: scan to place this computer';
    $('lockMessage').textContent = '';
    $('setupCode').textContent = view.setup.code || '';
    $('setupUrl').textContent = String(view.setup.url || '').replace(/\/setup\/.*$/, '/setup');
  }

  function updateReservationBadge() {
    if (!resTimerBase) return;
    const left = resTimerBase.ms - (Date.now() - resTimerBase.at);
    $('statusBadge').textContent = `Reserved – waiting ${mmss(left)}`;
  }

  function renderExamWait() {
    const ex = view.exam;
    $('message').hidden = true; $('setupPanel').hidden = true; $('qrPanel').hidden = true;
    $('codePanel').hidden = false;
    $('trackNote').hidden = true;
    const badge = $('statusBadge'); badge.className = 'status reserved'; badge.textContent = 'Exam';
    const ready = ex.phase === 'ready' || Date.now() >= ex.startsAt;
    const at = new Date(ex.startsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (ready) {
      $('codeHint').textContent = `${ex.title} — enter your exam code to begin.`;
      if (!busy) setResult('');
    } else {
      $('codeHint').textContent = `${ex.title} — starts at ${at}.`;
      setResult(`Starts in ${mmss(ex.startsAt - Date.now())}`, true);
      examTick = setInterval(render, 1000);
    }
    document.querySelectorAll('#keypad button').forEach((b) => { b.disabled = !ready || busy; });
  }

  function drawDigits() {
    const cells = $('digits').children;
    for (let i = 0; i < 6; i++) { cells[i].textContent = code[i] || ''; cells[i].classList.toggle('filled', i < code.length); }
  }

  function setResult(text, ok) { $('result').textContent = text || ''; $('result').classList.toggle('ok', !!ok); }

  async function submit() {
    busy = true; render();
    setResult('Checking…', true);
    const r = await lpc.confirmCode(code);
    busy = false;
    if (r.ok) {
      setResult('Unlocked – welcome!', true);
    } else {
      setResult(r.error || 'That code did not work.');
      $('digits').classList.remove('shake'); void $('digits').offsetWidth; $('digits').classList.add('shake');
    }
    code = ''; drawDigits(); render();
  }

  function press(k) {
    if (busy || !view || view.phase !== 'ready') return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { code = ''; drawDigits(); setResult(''); }, 30_000);
    if (k === 'back') code = code.slice(0, -1);
    else if (k === 'clear') code = '';
    else if (/^\d$/.test(k) && code.length < 6) code += k;
    if (code.length > 0 && k !== 'back' && k !== 'clear') setResult('');
    drawDigits();
    if (code.length === 6) submit();
  }

  $('keypad').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) press(b.dataset.k); });
  document.addEventListener('keydown', (e) => {
    if ($('staff').open) return;
    if (e.ctrlKey && e.altKey && e.shiftKey && e.key === 'F12') { openStaff(); return; }
    if (/^\d$/.test(e.key)) press(e.key);
    else if (e.key === 'Backspace') press('back');
    else if (e.key === 'Escape') press('clear');
  });

  // Staff maintenance mode (button in the footer, or Ctrl+Alt+Shift+F12)
  function openStaff() {
    if (!view || view.phase !== 'ready') return;
    $('staffErr').textContent = view.staffLockedMs ? `Locked for ${Math.ceil(view.staffLockedMs / 60000)} min after wrong passwords.` : '';
    $('staffPw').value = '';
    $('staff').showModal();
    $('staffPw').focus();
  }
  lpc.on('staff', openStaff);
  $('staffBtn').onclick = openStaff;
  $('staffCancel').onclick = () => $('staff').close();
  $('staffForm').onsubmit = async (e) => {
    e.preventDefault();
    $('staffErr').textContent = 'Checking…';
    const r = await lpc.staffUnlock($('staffPw').value, Number($('staffMin').value));
    $('staffPw').value = '';
    if (r && r.uninstall) $('staffErr').textContent = 'Removing Library PC from this computer…';
    else if (r && r.guestForm) { $('staff').close(); openGuestForm(); }
    else if (r && r.ok) $('staff').close();
    else $('staffErr').textContent = (r && r.error) || 'Wrong password.';
  };

  // Guest code: ask for a name, then start a local session (works even with no server).
  function openGuestForm() {
    $('guestName').value = ''; $('guestErr').textContent = '';
    $('guest').showModal(); setTimeout(() => $('guestName').focus(), 50);
  }
  if (lpc.guestStart) {
    $('guestCancel').onclick = () => $('guest').close();
    $('guestForm').onsubmit = async (e) => {
      e.preventDefault();
      const name = $('guestName').value.trim();
      if (!name) { $('guestErr').textContent = 'Please enter your name.'; return; }
      $('guestErr').textContent = 'Starting…';
      const r = await lpc.guestStart(name);
      if (r && r.ok) $('guest').close();
      else $('guestErr').textContent = (r && r.error) || 'Could not start.';
    };
  }
  $('staffAdmin').onclick = async () => {
    if (!$('staffPw').value) { $('staffErr').textContent = 'Enter the staff password first.'; $('staffPw').focus(); return; }
    $('staffErr').textContent = 'Signing out the guest…';
    const r = await lpc.adminSwitch($('staffPw').value);
    $('staffPw').value = '';
    if (r && r.uninstall) $('staffErr').textContent = 'Removing Library PC from this computer…';
    else if (r && r.ok) { $('staff').close(); }
    else $('staffErr').textContent = (r && r.error) || 'Could not switch.';
  };

  function applyBackground() {
    if (view && view.lockBackground) { document.body.style.setProperty('--lock-bg', `url("${view.lockBackground}")`); document.body.classList.add('has-bg'); }
    else document.body.classList.remove('has-bg');
  }
  // "Use this computer" asks who is using it. Guest shows the QR code and code entry as before; Admin asks for the
  // admin code in the Staff box (no admin code, no admin account).
  $('useBtn').onclick = () => { $('useBtn').hidden = true; $('chooser').hidden = false; };
  $('chooseGuest').onclick = () => { $('chooser').hidden = true; revealed = true; render(); };
  $('chooseAdmin').onclick = () => {
    $('chooser').hidden = true;
    $('staffErr').textContent = 'Enter the admin code.';
    $('staff').showModal(); setTimeout(() => $('staffPw').focus(), 50);
  };

  lpc.on('state', (v) => { view = v; render(); });

  function tickClock() { $('clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  tickClock(); setInterval(tickClock, 5000);
  setInterval(updateReservationBadge, 1000);
  drawDigits();

  // Browser preview without Electron: open lock.html?demo=free|reserved|offline|ending|disabled|preparing
  function demoBridge() {
    const mode = new URLSearchParams(location.search).get('demo') || 'free';
    const qr = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29"><rect width="29" height="29" fill="#fff"/><path d="M1 1h7v7H1zM21 1h7v7h-7zM1 21h7v7H1z" fill="none" stroke="#000" stroke-width="1.6"/><path d="M3 3h3v3H3zM23 3h3v3h-3zM3 23h3v3H3zM11 2h2v2h-2zM14 5h2v3h-2zM10 10h3v2h-3zM15 11h4v2h-4zM20 14h3v3h-3zM11 15h2v4h-2zM16 17h3v2h-3zM22 20h3v2h-3zM13 22h4v2h-4zM19 24h2v3h-2zM24 24h3v3h-3z"/></svg>';
    const handlers = {};
    // Demo show overlay: ?demo=show (image) | showwall (one cell of a 2×3 wall) | showaudio
    let show = null;
    if (mode.startsWith('show')) {
      const sampleImg = 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800"><defs><linearGradient id="a" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4a3a9e"/><stop offset="1" stop-color="#d44fa8"/></linearGradient></defs><rect width="1200" height="800" fill="url(#a)"/><text x="600" y="430" font-family="Segoe UI,sans-serif" font-size="150" font-weight="800" fill="#fff" text-anchor="middle">code212</text></svg>');
      show = { id: 'demo', mode: 'same', kind: 'image', url: sampleImg, startAt: Date.now() + 1500, loop: true, muted: false };
      if (mode === 'showwall') show.wall = { rows: 2, cols: 3, row: 0, col: 1 };
      if (mode === 'showaudio') { show.kind = 'audio'; show.url = ''; }
    }
    setTimeout(() => handlers.state && handlers.state({
      phase: ['ending', 'preparing'].includes(mode) ? mode : 'ready',
      connection: mode === 'offline' ? 'offline' : 'online',
      state: ['reserved', 'disabled', 'closed'].includes(mode) ? mode : 'free',
      closedMessage: 'Computers open at 09:00.',
      pc: { number: 47, name: 'PC 47' }, qrSvg: qr, lockMessage: 'Scan the QR code with your phone to get a computer.',
      disabledReason: 'Out of order – sorry!', reservationRemainingMs: 8 * 60_000 + 42_000,
      show, clockOffset: 0,
    }), 50);
    return {
      on: (ch, cb) => { handlers[ch] = cb; },
      confirmCode: async (c) => (c === '123456' ? { ok: true } : { ok: false, error: 'That code is not right. Check the code on your phone.' }),
      staffUnlock: async () => ({ ok: false, error: 'Wrong password.' }),
    };
  }
})();
