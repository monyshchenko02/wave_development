(function () {
  var $ = function (s) { return document.querySelector(s); };
  var DEVICE = (function () { try { var d = localStorage.getItem('wv_device'); if (!d) { d = 'тел-' + Math.random().toString(36).slice(2, 6); localStorage.setItem('wv_device', d); } return d; } catch (e) { return 'тел'; } })();
  var eventId = null, cache = {}, queue = [], last = { code: null, at: 0 }, stream = null, track = null;
  var MSG = { already: 'Вже пройшов', not_found: 'Квиток не знайдено', void: 'Квиток повернено, не дійсний', wrong_event: 'Квиток на іншу подію' };

  // A hanging network must not stop the queue at the door: after `limit` ms the request counts as failed.
  function api(path, body, limit) {
    var ctl = window.AbortController && limit ? new AbortController() : null, timer = ctl && setTimeout(function () { ctl.abort(); }, limit);
    var done = function (x) { clearTimeout(timer); return x; };
    return fetch(path, { signal: ctl ? ctl.signal : undefined, method: body ? 'POST' : 'GET', credentials: 'same-origin', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { if (r.status === 401) { showLogin(); throw new Error('auth'); } if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then(done, function (e) { done(); throw e; });
  }
  function save() { try { localStorage.setItem('wv_scan_' + eventId, JSON.stringify({ cache: cache, queue: queue, at: $('#synced').textContent })); } catch (e) { /* full */ } }
  function restore() { try { var s = JSON.parse(localStorage.getItem('wv_scan_' + eventId) || 'null'); if (s) { cache = s.cache || {}; queue = s.queue || []; $('#synced').textContent = s.at || '—'; } else { cache = {}; queue = []; } } catch (e) { cache = {}; queue = []; } }
  function counts() {
    var vals = Object.keys(cache).map(function (k) { return cache[k]; }).filter(function (t) { return !t.link; });
    // A WayForPay ticket may hold several people; a site ticket is always one.
    $('#total').textContent = vals.reduce(function (n, t) { return n + (t.void ? 0 : (t.people || 1)); }, 0);
    $('#inside').textContent = vals.reduce(function (n, t) { return n + (t.people ? t.used : (t.in ? 1 : 0)); }, 0);
    $('#queue').textContent = queue.length;
  }
  function online(on) { $('#net').textContent = on ? 'онлайн' : 'без інтернету'; $('#net').classList.toggle('off', !on); }

  function showLogin() { $('#login').hidden = false; $('#app').hidden = true; }
  $('#login').addEventListener('submit', function (e) {
    e.preventDefault();
    api('/api/staff/login', { email: $('#lemail').value, password: $('#lpass').value }).then(start).catch(function () { $('#lerr').textContent = 'Невірна пошта або пароль'; $('#lerr').hidden = false; });
  });

  function start() {
    $('#login').hidden = true; $('#app').hidden = false;
    api('/api/scan/events').then(function (j) {
      $('#ev').innerHTML = j.events.map(function (e) { return '<option value="' + e.id + '">' + e.title.replace(/[<>&]/g, '') + ' · ' + new Date(e.starts_at).toLocaleDateString('uk-UA') + '</option>'; }).join('') || '<option>Подій немає</option>';
      var saved = Number(localStorage.getItem('wv_scan_event'));
      eventId = j.events.some(function (e) { return e.id === saved; }) ? saved : (j.events[0] && j.events[0].id);
      if (eventId) { $('#ev').value = eventId; restore(); counts(); refresh(); }
    }).catch(function () {
      // Offline start: use the last event and its cached list.
      eventId = Number(localStorage.getItem('wv_scan_event')) || null; if (eventId) { restore(); counts(); } online(false);
    });
  }
  $('#ev').onchange = function () { eventId = Number(this.value); try { localStorage.setItem('wv_scan_event', eventId); } catch (e) { /* ignore */ } restore(); counts(); refresh(); };

  // Pull the ticket list (for offline checks) and push offline scans.
  function refresh() {
    if (!eventId) return Promise.resolve();
    try { localStorage.setItem('wv_scan_event', eventId); } catch (e) { /* ignore */ }
    return flush().then(function () { return api('/api/scan/events/' + eventId + '/tickets', null, 15000); }).then(function (j) {
      var next = {};
      j.tickets.forEach(function (t) { next[t.code] = { type: t.type, of: t.of_group, order: t.order_code, void: t.void, in: !!t.checked_in_at, at: t.checked_in_at }; });
      // Ticket page links: one entry per order, works like a group ticket offline.
      j.tickets.forEach(function (t) { if (!t.order_token) return; var k = 'T:' + t.order_token, g = next[k] || (next[k] = { type: t.type, people: 0, used: 0, void: false, link: true });
        if (!t.void) { g.people++; if (t.checked_in_at) g.used++; } });
      (j.external || []).forEach(function (t) { next[t.code] = { type: (t.type ? t.type + ' · ' : '') + 'WayForPay', people: t.people, used: t.used, void: t.void, at: t.last_at }; });
      queue.forEach(function (q) { var t = next[q.code]; if (t) { if (t.people) t.used = Math.min(t.people, t.used + 1); else t.in = true; } });
      cache = next; $('#synced').textContent = new Date().toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' }); save(); counts(); online(true);
    }).catch(function (e) { if (e.message !== 'auth') online(false); });
  }
  var flushing = null;
  function flush() {
    if (!queue.length) return Promise.resolve();
    if (flushing) return flushing; // two at once would send the same passes twice
    var batch = queue.slice();
    flushing = api('/api/scan/sync', { eventId: eventId, device: DEVICE, scans: batch }, 15000).then(function (j) {
      queue = queue.slice(batch.length); save(); counts();
      var dup = j.results.filter(function (r) { return r.result === 'already'; });
      if (dup.length) result('warn', 'Синхронізовано. Увага: ' + dup.length + ' з офлайн-проходів уже були використані на іншому телефоні');
    }).then(function () { flushing = null; }, function (e) { flushing = null; throw e; });
    return flushing;
  }
  setInterval(refresh, 30000);
  window.addEventListener('online', refresh);

  function result(kind, text) { var r = $('#res'); r.className = 'res ' + kind; r.textContent = text; if (kind !== 'wait' && navigator.vibrate) navigator.vibrate(kind === 'ok' ? 80 : [60, 60, 60]); }
  function parse(raw) {
    // WayForPay: the QR holds WFPT00000000-0000, the ticket prints it without WFPT.
    var w = String(raw).trim().match(/^(?:WFPT)?(\d{8}-\d{4})$/i); if (w) return 'WFPT' + w[1];
    // Ticket page link (/t/<token>, as in the email): stands for the whole order, one person per scan.
    var t = String(raw).trim().match(/\/t\/([A-Za-z0-9_-]{16,40})\/?(?:[?#].*)?$/); if (t) return 'T:' + t[1];
    var m = String(raw).trim().toUpperCase().match(/([A-Z2-9]{14})\/?$/); return m ? m[1] : null;
  }
  // One QR for several people: each tap lets in one more, so friends who came together need no second scan.
  function more(code, left) { var b = $('#more'); b.hidden = !(left > 0); b.dataset.code = code || ''; b.textContent = 'Пустити ще одного (лишилось ' + left + ')'; }
  $('#more').onclick = function () { var c = this.dataset.code; this.hidden = true; check(c, true); };

  var scanNo = 0;
  function check(raw, again) {
    var code = parse(raw);
    // Say what the QR holds, so the door can tell a wrong code from a different kind of QR.
    if (!code) { scanNo++; more('', 0); result('bad', 'Це не квиток Wave: ' + String(raw).trim().slice(0, 60)); return; }
    // While the same QR stays in the frame it is one scan: otherwise "ok" turns into "already" and a ticket for three loses passes.
    if (!again && code === last.code && Date.now() - last.at < 2500) { last.at = Date.now(); return; }
    last = { code: code, at: Date.now() };
    more('', 0);
    // Clear the previous guest's answer at once; an answer that comes after the next scan must not cover the new one.
    result('wait', 'Перевіряю…');
    var mine = ++scanNo, pass = DEVICE + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    var show = function (kind, text, left) { if (mine !== scanNo) return; result(kind, text); more(code, left || 0); };
    api('/api/scan/checkin', { eventId: eventId, code: code, device: DEVICE, pass: pass }, 4000).then(function (r) {
      online(true);
      if (r.result === 'ok') { var c = cache[code]; if (c) { if (c.people) c.used = c.people - (r.left || 0); else c.in = true; } save(); show('ok', 'Можна заходити · ' + r.type + (r.group ? ' · ' + r.group : ''), r.left); }
      else if (r.result === 'not_found' && /^WFPT/.test(code)) show('bad', 'Цього квитка WayForPay немає в списку. Перевір у кабінеті WayForPay');
      else show('bad', (MSG[r.result] || r.result) + (r.group ? ' · ' + r.group : '') + (r.at ? ' о ' + new Date(r.at).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' }) : ''));
      if (typeof r.inside === 'number') $('#inside').textContent = r.inside;
    }).catch(function (e) {
      if (e.message === 'auth') return;
      online(false);
      var t = cache[code];
      if (!t) { show('bad', 'Немає в списку на телефоні. Перевір, коли буде інтернет'); return; }
      if (t.void) { show('bad', MSG.void); return; }
      if (t.people ? t.used >= t.people : t.in) { show('bad', MSG.already + ' (за даними телефона)'); return; }
      if (t.people) t.used++; else t.in = true;
      queue.push({ code: code, at: new Date().toISOString(), pass: pass }); save(); counts();
      show('ok', 'Можна заходити · ' + t.type + (t.people > 1 ? ' · ' + t.used + ' з ' + t.people : '') + ' · без інтернету', t.people ? t.people - t.used : 0);
    });
  }
  $('#manual').addEventListener('submit', function (e) { e.preventDefault(); check($('#code').value, true); $('#code').value = ''; });

  // Camera + jsQR (works in Safari on iPhone too, unlike BarcodeDetector).
  var video = $('#video'), canvas = $('#canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
  function tick() {
    if (!stream) return;
    if (video.readyState === video.HAVE_ENOUGH_DATA) {
      var w = Math.min(640, video.videoWidth), h = Math.round(video.videoHeight * w / video.videoWidth);
      canvas.width = w; canvas.height = h; ctx.drawImage(video, 0, 0, w, h);
      var img = ctx.getImageData(0, 0, w, h);
      var qr = window.jsQR && window.jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' });
      if (qr && qr.data) check(qr.data);
    }
    setTimeout(function () { requestAnimationFrame(tick); }, 120);
  }
  $('#startcam').onclick = function () {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { result('bad', 'Камера недоступна в цьому браузері. Введи код вручну'); return; }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }).then(function (s) {
      stream = s; track = s.getVideoTracks()[0]; video.srcObject = s; video.play(); $('#startcam').hidden = true; result('wait', 'Наведи камеру на QR');
      // iPhone stops the camera when the screen locks: bring the button back instead of a frozen picture.
      track.onended = function () { stream = null; $('#startcam').hidden = false; result('warn', 'Камера зупинилась. Увімкни її ще раз'); };
      var caps = track.getCapabilities ? track.getCapabilities() : {}; $('#torch').hidden = !caps.torch;
      tick();
    }).catch(function () { result('bad', 'Немає доступу до камери. Дозволь його в налаштуваннях браузера'); });
  };
  document.addEventListener('visibilitychange', function () {
    if (document.hidden || !stream) return;
    if (track.readyState === 'ended') track.onended(); else { var pl = video.play(); if (pl) pl.catch(function () { /* the button is there */ }); }
  });
  var torchOn = false;
  $('#torch').onclick = function () { torchOn = !torchOn; track && track.applyConstraints({ advanced: [{ torch: torchOn }] }).catch(function () { /* ignore */ }); };

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/scan/sw.js', { scope: '/scan/' }).catch(function () { /* ignore */ });
  api('/api/staff/me').then(start).catch(function (e) { if (e.message === 'auth') return; start(); });
})();
