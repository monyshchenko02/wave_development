(function () {
  var $ = function (s) { return document.querySelector(s); };
  var uah = function (n) { return Number(n || 0).toLocaleString('uk-UA') + ' ₴'; };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var me = null, events = [], evId = null, tab = 'stats', types = [];
  var STATUS = { paid: 'оплачено', pending: 'очікує', failed: 'не пройшла', expired: 'прострочено', refunded: 'повернено', review: 'перевірити суму' };

  function api(path, opts) {
    opts = opts || {};
    return fetch(path, { method: opts.method || 'GET', credentials: 'same-origin', headers: opts.body ? { 'content-type': 'application/json' } : {}, body: opts.body ? JSON.stringify(opts.body) : undefined })
      .then(function (r) {
        if (r.status === 401) { showLogin(); throw new Error('Потрібно увійти'); }
        return r.status === 204 ? {} : r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Помилка'); return j; });
      });
  }
  function showLogin() { $('#login').hidden = false; $('#app').hidden = true; }
  function msg(id, text, ok) { var e = $(id); e.textContent = text; e.className = 'small ' + (ok ? 'ok' : 'err'); }

  $('#login').addEventListener('submit', function (e) {
    e.preventDefault();
    api('/api/staff/login', { method: 'POST', body: { email: $('#lemail').value, password: $('#lpass').value } })
      .then(start).catch(function (er) { $('#lerr').textContent = er.message; $('#lerr').hidden = false; });
  });
  $('#logout').onclick = function () { api('/api/staff/logout', { method: 'POST' }).then(showLogin); };

  function start(u) {
    me = u;
    if (u.role === 'scanner') { location.href = '/scan'; return; }
    $('#login').hidden = true; $('#app').hidden = false;
    $('#me').textContent = u.email;
    document.querySelector('[data-t="team"]').hidden = u.role !== 'owner';
    loadEvents();
  }
  function loadEvents(selectId) {
    return api('/api/admin/events').then(function (j) {
      events = j.events;
      if (selectId) evId = selectId;
      if (!evId || !events.some(function (e) { return e.id === evId; })) evId = events.length ? events[0].id : null;
      $('#evsel').innerHTML = events.map(function (e) { return '<option value="' + e.id + '"' + (e.id === evId ? ' selected' : '') + '>' + esc(e.title) + ' · ' + new Date(e.starts_at).toLocaleDateString('uk-UA') + '</option>'; }).join('') || '<option>Подій ще немає</option>';
      if (!evId) { tab = 'event'; newEvent(); }
      show(tab);
    });
  }
  $('#evsel').onchange = function () { evId = Number(this.value); show(tab); };
  $('#tabs').onclick = function (e) { var b = e.target.closest('button'); if (b) show(b.dataset.t); };

  function show(t) {
    tab = t;
    document.querySelectorAll('#tabs button').forEach(function (b) { b.classList.toggle('on', b.dataset.t === t); });
    ['stats', 'analytics', 'orders', 'links', 'promos', 'mail', 'event', 'door', 'team'].forEach(function (x) { $('#t-' + x).hidden = x !== t; });
    if (t === 'stats' && evId) loadStats();
    if (t === 'analytics' && evId) loadAnalytics();
    if (t === 'orders') loadOrders();
    if (t === 'links') loadLinks();
    if (t === 'promos') loadPromos();
    if (t === 'mail') drawMailPreview();
    if (t === 'event' && evId) loadEvent();
    if (t === 'door' && evId) loadDoor();
    if (t === 'team') loadUsers();
  }

  // ── Продажі ──
  function loadStats() {
    api('/api/admin/events/' + evId + '/stats').then(function (s) {
      var clicks = s.sources.reduce(function (n, r) { return n + r.clicks; }, 0);
      var tt = s.totals;
      $('#kpis').innerHTML = [['Входів продано', tt.entries], ['Виручка', uah(tt.revenue)], ['Оплат', tt.paid], ['Кліки по посиланнях', clicks],
        ['Середній чек', tt.paid ? uah(Math.round(tt.revenue / tt.paid)) : '—'], ['Пройшли на вході', tt.inside]]
        .map(function (k) { return '<div class="panel kpi"><span class="muted small">' + k[0] + '</span><b>' + esc(k[1]) + '</b></div>'; }).join('');
      $('#src').innerHTML = s.sources.map(function (r) {
        var name = r.slug ? '<span class="badge ch-' + esc(r.channel || 'other') + '">' + chLabel(r.channel) + '</span> ' + (r.name ? esc(r.name) : '') + '<div class="mono small muted">/go/' + esc(r.slug) + '</div>' : '<span class="muted">Без посилання (напряму)</span>';
        return '<tr><td>' + name + '</td><td class="n">' + r.clicks + '</td><td class="n">' + r.orders + '</td><td class="n">' + r.paid + '</td><td class="n">' + (r.clicks ? (r.paid / r.clicks * 100).toFixed(1) + '%' : '—') +
          '</td><td class="n">' + uah(r.revenue) + '</td><td class="n">' + (r.paid ? uah(Math.round(r.revenue / r.paid)) : '—') + '</td><td class="n">' + r.first_paid + '</td></tr>';
      }).join('') || '<tr><td colspan="8" class="muted">Ще немає ні кліків, ні замовлень.</td></tr>';
      var byCh = {};
      s.sources.forEach(function (r) { var k = r.slug ? (r.channel || 'other') : 'direct'; var c = byCh[k] || (byCh[k] = { clicks: 0, paid: 0, revenue: 0 }); c.clicks += r.clicks; c.paid += r.paid; c.revenue += r.revenue; });
      var chRows = ['instagram', 'tiktok', 'telegram', 'other', 'direct'].filter(function (k) { return byCh[k]; }).map(function (k) {
        var c = byCh[k];
        return '<tr><td>' + (k === 'direct' ? 'Напряму' : chLabel(k)) + '</td><td class="n">' + c.clicks + '</td><td class="n">' + c.paid + '</td><td class="n">' + uah(c.revenue) + '</td></tr>';
      }).join('');
      $('#channels').innerHTML = chRows ? '<table class="mini"><thead><tr><th></th><th class="n">Кліки</th><th class="n">Оплати</th><th class="n">Виручка</th></tr></thead><tbody>' + chRows + '</tbody></table>' : '<span class="muted small">Даних ще немає</span>';
      var max = Math.max.apply(null, s.days.map(function (d) { return d.entries; }).concat([1]));
      $('#days').innerHTML = s.days.map(function (d) { return '<div title="' + d.orders + ' оплат"><b class="mono">' + d.entries + '</b><i style="height:' + Math.max(4, d.entries / max * 90) + 'px"></i><span class="muted">' + d.day.slice(8) + '.' + d.day.slice(5, 7) + '</span></div>'; }).join('') || '<span class="muted small">Оплат ще немає</span>';
      $('#wavestat').innerHTML = s.types.map(function (t) { return '<div class="line"><span>' + esc(t.name) + (t.people > 1 ? ' (×' + t.people + ')' : '') + '</span><span class="mono" style="white-space:nowrap">' + t.sold + ' / ' + t.total + ' · ' + uah(t.revenue) + '</span></div>'; }).join('');
      $('#browsers').innerHTML = s.browsers.map(function (b) { return '<div class="line"><span>' + esc(b.browser || '—') + '</span><span>' + b.paid + ' з ' + b.orders + '</span></div>'; }).join('') || '<span class="muted small">—</span>';
      $('#csv').href = '/api/admin/events/' + evId + '/orders.csv';
    }).catch(function () { /* shown via login */ });
  }

  // ── Аналітика ──
  var EV = { page_view: 'Зайшов на сторінку', ticket_select: 'Вибрав квиток', checkout_open: 'Відкрив оформлення', order_created: 'Перейшов до оплати', order_paid: 'Оплатив', payment_failed: 'Не оплатив', checked_in: 'Пройшов на вхід' };
  var SRC = { instagram: 'Instagram', tiktok: 'TikTok', telegram: 'Telegram', facebook: 'Facebook', google: 'Google', other: 'Інші посилання', referral: 'Інші сайти', direct: 'Напряму' };
  var REASON = { declined: 'банк відхилив', expired: 'рахунок сплив', not_paid: 'бронь сплила' };
  var srcLabel = function (s) { return SRC[s] || s || '—'; };
  var period = '', anChannel = null, anTimer = null, linkNames = {};
  $('#anname').innerHTML += Object.keys(EV).map(function (k) { return '<option value="' + k + '">' + EV[k] + '</option>'; }).join('');
  var pct = function (a, b) { return b ? Math.round(a / b * 1000) / 10 + '%' : '—'; };
  // A creative's human name: the description typed in the admin, else its tag as it came.
  var creativeName = function (source, content) {
    if (!content) return source === 'direct' ? 'Без посилання' : 'Без креативу';
    return linkNames[source + '|' + content] || linkNames['|' + content] || content;
  };
  function funRow(r, label) {
    return '<td class="n">' + r.visitors + '</td><td class="n">' + r.selected + '</td><td class="n">' + r.checkout + '</td><td class="n">' + r.payment +
      '</td><td class="n"><b>' + r.paid + '</b></td><td class="n">' + (r.came || 0) + '</td><td class="n">' + pct(r.paid, r.visitors) + '</td><td class="n">' + uah(r.revenue) + '</td>';
  }
  var lastFunnel = null;
  function drawFunnel() {
    var f = lastFunnel; if (!f) return;
    var t = f.total, steps = [['Зайшли на сторінку', t.visitors], ['Вибрали квиток', t.selected], ['Відкрили оформлення', t.checkout], ['Перейшли до оплати', t.payment], ['Оплатили', t.paid], ['Прийшли на вечірку', t.came || 0]];
    $('#funnel').innerHTML = steps.map(function (s, i) {
      var prev = i ? steps[i - 1][1] : null;
      return '<div class="panel step"><span class="muted small">' + s[0] + '</span><b>' + s[1] + '</b><i style="width:' + (t.visitors ? Math.max(2, s[1] / t.visitors * 100) : 0) + '%"></i>' +
        '<span class="small muted">' + (i ? pct(s[1], prev) + ' від попереднього кроку' : 'людей') + '</span></div>';
    }).join('') + '<div class="panel step"><span class="muted small">Виручка</span><b>' + uah(t.revenue) + '</b><span class="small muted">' + (t.paid ? 'чек ' + uah(Math.round(t.revenue / t.paid)) : '&nbsp;') + '</span></div>';
    $('#anch').innerHTML = f.channels.map(function (r) {
      return '<tr class="pick' + (anChannel === r.source ? ' on' : '') + '" data-src="' + esc(r.source) + '"><td><span class="badge ch-' + esc(r.source) + '">' + esc(srcLabel(r.source)) + '</span></td>' + funRow(r) + '</tr>';
    }).join('') || '<tr><td colspan="9" class="muted">Даних за цей період ще немає</td></tr>';
    var cr = f.creatives.filter(function (r) { return !anChannel || r.source === anChannel; });
    $('#ancrh').textContent = anChannel ? 'Креативи: ' + srcLabel(anChannel) : 'Креативи';
    $('#ancr').innerHTML = cr.map(function (r) {
      return '<tr><td><span class="badge ch-' + esc(r.source) + '">' + esc(srcLabel(r.source)) + '</span> ' + esc(creativeName(r.source, r.content)) +
        (r.content && creativeName(r.source, r.content) !== r.content ? '<div class="mono small muted">' + esc(r.content) + '</div>' : '') + '</td>' + funRow(r) + '</tr>';
    }).join('') || '<tr><td colspan="9" class="muted">Даних за цей період ще немає</td></tr>';
  }
  function loadFunnel() {
    var q = period ? '?days=' + period : '';
    return api('/api/admin/events/' + evId + '/funnel' + q).then(function (f) { lastFunnel = f; drawFunnel(); });
  }
  function loadLog() {
    var n = $('#anname').value;
    return api('/api/admin/events/' + evId + '/activity' + (n ? '?name=' + n : '')).then(function (j) {
      $('#anlog').innerHTML = j.events.map(function (e) {
        var p = e.props || {}, d = [];
        if (p.type) d.push(p.type + (p.qty > 1 ? ' × ' + p.qty : ''));
        if (p.price) d.push(uah(p.price));
        if (p.sum) d.push(uah(p.sum));
        if (p.order) d.push('№ ' + p.order + (p.total ? ', ' + uah(p.total) : ''));
        if (p.reason) d.push(REASON[p.reason] || p.reason);
        if (e.name === 'page_view' && p.wave) d.push('у продажу ' + p.wave);
        if (p.group) d.push(p.group);
        if (p.via) d.push(VIA[p.via] || p.via);
        var when = new Date(e.created_at);
        return '<tr><td class="mono small">' + when.toLocaleTimeString('uk-UA') + '<div class="muted">' + when.toLocaleDateString('uk-UA', { day: '2-digit', month: '2-digit' }) + '</div></td>' +
          '<td><span class="ev ev-' + esc(e.name) + '">' + esc(EV[e.name] || e.name) + '</span></td>' +
          '<td><span class="badge ch-' + esc(e.source) + '">' + esc(srcLabel(e.source)) + '</span>' + (e.content ? '<div class="small muted">' + esc(creativeName(e.source, e.content)) + '</div>' : '') + '</td>' +
          '<td class="small">' + esc(e.browser || '—') + '<div class="muted">' + (e.device === 'mobile' ? 'телефон' : e.device === 'desktop' ? "комп'ютер" : '') + '</div></td>' +
          '<td class="small">' + (e.email ? esc(e.email) + '<div class="mono muted">' + esc(e.visitor ? e.visitor.slice(0, 6) : '') + '</div>' : '<span class="mono muted">' + esc(e.visitor ? e.visitor.slice(0, 6) : '—') + '</span>') + '</td><td class="small">' + esc(d.join(' · ')) + '</td></tr>';
      }).join('') || '<tr><td colspan="6" class="muted">Подій ще немає. Відкрий сторінку події, і перша з\'явиться тут.</td></tr>';
    });
  }
  // ── Журнал входу ──
  var VIA = { camera: 'камерою', manual: 'код вручну', more: '«пустити ще одного»', offline: 'без інтернету', earlier: 'до появи журналу' };
  var DRES = { ok: ['Пройшов', 'ok'], already: ['Вже проходив', 'err'], not_found: ['Не знайдено', 'err'], void: ['Недійсний', 'err'], wrong_event: ['Інша подія', 'err'] };
  var doorFilter = '';
  function loadDoorLog() {
    return api('/api/admin/events/' + evId + '/doorlog' + (doorFilter ? '?filter=' + doorFilter : '')).then(function (j) {
      var s = j.summary, t = function (d) { return d ? new Date(d).toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit' }) : '—'; };
      drawDoorChart(j.timeline, s);
      if (document.activeElement !== $('#dextext')) $('#dextext').value = j.excludes.join('\n');
      $('#dexn').textContent = j.excludes.length ? '(' + j.excludes.length + (s.tests ? ', сховано сканувань: ' + s.tests : '') + ')' : '';
      $('#dsum').innerHTML = [['Всередині', s.inside + ' з ' + s.tickets], ['Проходів', s.passed + (s.passed_wfp ? ' (WayForPay ' + s.passed_wfp + ')' : '')], ['Відмов', s.refused],
        ['Без інтернету', s.offline], ['Вручну', s.manual], ['Перший / останній', t(s.first_at) + ' / ' + t(s.last_at)]]
        .map(function (k) { return '<div class="panel kpi"><span class="muted small">' + k[0] + '</span><b style="font-size:20px">' + esc(k[1]) + '</b></div>'; }).join('');
      $('#dlog').innerHTML = j.rows.map(function (r) {
        var res = DRES[r.result] || [r.result, 'err'], when = new Date(r.at);
        var who = r.name ? esc(r.name) + (r.order_code ? '<div class="small muted">№ ' + esc(r.order_code) + '</div>' : '')
          : r.wfp ? '<span class="mono small">' + esc(r.code) + '</span><div class="small muted">квиток WayForPay</div>' : '<span class="mono small muted" title="' + esc(r.code) + '">' + esc(String(r.code).slice(0, 40)) + '</span>';
        var mail = r.email ? '<a class="small" href="mailto:' + esc(r.email) + '">' + esc(r.email) + '</a>' : '<span class="muted small">невідома</span>';
        var src = r.source ? '<span class="badge ch-' + esc(r.source) + '">' + esc(srcLabel(r.source)) + '</span>' + (r.content || r.link_name ? '<div class="small muted">' + esc(r.link_name || creativeName(r.source, r.content)) + '</div>' : '') : '<span class="muted small">—</span>';
        return '<tr><td class="mono small">' + when.toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv' }) + '<div class="muted">' + when.toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit' }) + '</div></td>' +
          '<td><span class="' + res[1] + '">' + res[0] + '</span></td><td>' + mail + '</td><td>' + who + '</td>' +
          '<td class="small">' + esc(r.type || '—') + (r.grp ? '<div class="muted">' + esc(r.grp) + '</div>' : '') + '</td>' +
          '<td class="small">' + esc(VIA[r.via] || (r.via ? r.via : 'камерою')) + '</td>' +
          '<td class="small">' + esc(r.staff || '—') + '<div class="muted mono">' + esc(r.device || '') + '</div></td><td>' + src + '</td></tr>';
      }).join('') || '<tr><td colspan="8" class="muted">Сканувань ще немає.</td></tr>';
    });
  }
  // Chart: bars = people per minute, line = everyone inside so far. Plain SVG, hover shows the minute.
  // Chart step: 1, 5, 10, 15, 30 or 60 minutes per bar; the server sends minutes, they are grouped here.
  var doorStep = 1, doorData = null;
  try { doorStep = Number(localStorage.getItem('wv_door_step')) || 1; } catch (e) { /* ignore */ }
  var STEP_LEG = { 1: 'людей за хвилину', 5: 'людей за 5 хвилин', 10: 'людей за 10 хвилин', 15: 'людей за 15 хвилин', 30: 'людей за пів години', 60: 'людей за годину' };
  // 1 людина, 2–4 людини, 5+ людей (21 людина, 33 людини, 111 людей).
  var people = function (n) { var t = n % 10, h = n % 100; return t === 1 && h !== 11 ? 'людина' : t >= 2 && t <= 4 && (h < 12 || h > 14) ? 'людини' : 'людей'; };
  function bucket(tl, step) {
    if (step <= 1) return tl.map(function (d) { return { t: d.t, end: null, n: d.n, total: d.total }; });
    var out = [];
    for (var i = 0; i < tl.length; i += step) {
      var part = tl.slice(i, i + step), n = part.reduce(function (a, d) { return a + d.n; }, 0);
      out.push({ t: part[0].t, end: new Date(new Date(part[0].t).getTime() + step * 60000).toISOString(), n: n, total: part[part.length - 1].total });
    }
    return out;
  }
  function drawDoorChart(mins, s) {
    doorData = { mins: mins, s: s };
    $('#dstep').querySelectorAll('button').forEach(function (x) { var on = Number(x.dataset.s) === doorStep; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on); });
    $('#dlegn').textContent = STEP_LEG[doorStep] || STEP_LEG[1];
    var tl = bucket(mins, doorStep);
    var box = $('#dchart'), hm = function (iso) { return new Date(iso).toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit' }); };
    $('#dchartnote').textContent = tl.length ? 'з ' + hm(tl[0].t) + (s.before_start ? ' · до початку пройшло ще ' + s.before_start : '') : '';
    if (!tl.length || !tl[tl.length - 1].total) { box.innerHTML = '<p class="muted small">Після початку події ще ніхто не пройшов.</p>'; return; }
    var W = 960, H = 260, L = 34, R = 40, T = 12, B = 26, w = (W - L - R) / tl.length;
    var maxN = Math.max(1, Math.max.apply(null, tl.map(function (d) { return d.n; }))), maxT = Math.max(1, tl[tl.length - 1].total);
    var y = function (v, m) { return T + (H - T - B) * (1 - v / m); }, x = function (i) { return L + i * w; };
    // Round steps (1, 2, 5, 10, 20, 25, 50…) so the axis reads at a glance.
    var nice = function (m) { var raw = m / 4, p = Math.pow(10, Math.floor(Math.log10(Math.max(1, raw)))), st = [1, 2, 2.5, 5, 10].map(function (k) { return k * p; }).find(function (k) { return k >= raw && (k >= 1) && (k % 1 === 0); }) || Math.ceil(raw);
      var a = []; for (var v = 0; v <= m + 1e-9; v += st) a.push(v); return a; };
    var g = '';
    nice(maxN).forEach(function (v) { g += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(v, maxN) + '" y2="' + y(v, maxN) + '" class="grid"/><text x="' + (L - 6) + '" y="' + (y(v, maxN) + 4) + '" class="axl">' + v + '</text>'; });
    nice(maxT).forEach(function (v) { g += '<text x="' + (W - R + 6) + '" y="' + (y(v, maxT) + 4) + '" class="axr">' + v + '</text>'; });
    // About ten time labels whatever the step; per minute they fall on round minutes.
    var every = doorStep === 1 ? ([1, 5, 10, 15, 30, 60].find(function (k) { return tl.length / k <= 12; }) || 60)
      : ([1, 2, 3, 4, 6, 12, 24].find(function (k) { return tl.length / k <= 12; }) || Math.ceil(tl.length / 12));
    tl.forEach(function (d, i) { if (i % every === 0) g += '<text x="' + (x(i) + w / 2) + '" y="' + (H - 8) + '" class="axx">' + hm(d.t) + '</text>'; });
    var bars = tl.map(function (d, i) { return d.n ? '<rect x="' + (x(i) + w * 0.12) + '" y="' + y(d.n, maxN) + '" width="' + Math.max(1, w * 0.76) + '" height="' + (H - B - y(d.n, maxN)) + '" rx="1.5" class="bar"/>' : ''; }).join('');
    var line = tl.map(function (d, i) { return (i ? 'L' : 'M') + (x(i) + w / 2).toFixed(1) + ' ' + y(d.total, maxT).toFixed(1); }).join(' ');
    var hits = tl.map(function (d, i) { return '<rect x="' + x(i) + '" y="' + T + '" width="' + w + '" height="' + (H - T - B) + '" class="hit"><title>' + hm(d.t) + (d.end ? '–' + hm(d.end) : '') + ': ' + d.n + ' ' + people(d.n) + ', всього ' + d.total + '</title></rect>'; }).join('');
    box.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Проходи похвилинно: всього ' + maxT + ', найбільше за хвилину ' + maxN + '">' + g + bars + '<path d="' + line + '" class="cum"/>' + hits + '</svg>';
  }
  $('#dstep').addEventListener('click', function (e) {
    var b = e.target.closest('[data-s]'); if (!b) return; doorStep = Number(b.dataset.s);
    try { localStorage.setItem('wv_door_step', String(doorStep)); } catch (er) { /* ignore */ }
    if (doorData) drawDoorChart(doorData.mins, doorData.s);
  });
  $('#dexsave').onclick = function () {
    var b = this; b.disabled = true;
    api('/api/admin/events/' + evId + '/excludes', { method: 'PUT', body: { text: $('#dextext').value } })
      .then(function (j) { msg('#dexmsg', 'Збережено: ' + j.values.length, true); $('#dextext').blur(); return loadDoorLog(); })
      .catch(function (er) { msg('#dexmsg', er.message); }).then(function () { b.disabled = false; });
  };
  $('#dfilter').addEventListener('click', function (e) {
    var b = e.target.closest('[data-f]'); if (!b) return; doorFilter = b.dataset.f;
    $('#dfilter').querySelectorAll('button').forEach(function (x) { var on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on); });
    loadDoorLog();
  });

  function loadAnalytics() {
    clearInterval(anTimer);
    api('/api/admin/links').then(function (j) {
      linkNames = {};
      j.links.forEach(function (l) { linkNames[(l.channel || 'other') + '|' + (l.channel ? (l.utm_content || l.slug) : l.slug)] = l.name; linkNames['|' + l.slug] = l.name; });
    }).catch(function () { /* names are a nicety */ }).then(function () { loadFunnel(); loadLog(); loadDoorLog(); });
    anTimer = setInterval(function () { if (tab !== 'analytics' || document.hidden) return; loadLog(); loadFunnel(); loadDoorLog(); }, 10000);
  }
  $('#anper').addEventListener('click', function (e) {
    var b = e.target.closest('[data-d]'); if (!b) return;
    period = b.dataset.d;
    $('#anper').querySelectorAll('button').forEach(function (x) { var on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on); });
    loadFunnel();
  });
  $('#anch').addEventListener('click', function (e) { var r = e.target.closest('[data-src]'); if (!r) return; anChannel = anChannel === r.dataset.src ? null : r.dataset.src; drawFunnel(); });
  $('#anname').addEventListener('change', loadLog);

  // ── Замовлення ──
  var METHOD = { pan: 'картка', direct: 'картка', apple: 'Apple Pay', google: 'Google Pay', monobank: 'monobank', wallet: 'збережена картка' };
  var SYSTEM = { visa: 'Visa', mastercard: 'Mastercard', prostir: 'Простір' };
  var COUNTRY = { '804': 'Україна', '616': 'Польща', '276': 'Німеччина', '840': 'США', '826': 'Велика Британія' };
  var fmtDT = function (d) { return d ? new Date(d).toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—'; };
  // The creative as named in the admin when the order came through our link, else the tag as it came.
  var orderCreative = function (o) { return o.source_last && o.link_name && o.src !== 'direct' ? o.link_name : o.src_content; };
  var BANKF = { approvalCode: 'Код авторизації', rrn: 'RRN', tranId: 'ID транзакції', terminal: 'Термінал', fee: 'Комісія банку', agentFee: 'Комісія агента',
    finalAmount: 'Сума списання', amount: 'Сума рахунку', ccy: 'Валюта', createdDate: 'Рахунок створено', modifiedDate: 'Остання зміна', status: 'Статус у банку', errCode: 'Код помилки', failureReason: 'Причина відмови' };
  var bankVal = function (k, v) { return /fee|amount|Amount/i.test(k) && typeof v === 'number' ? uah(v / 100) : k === 'ccy' && v === 980 ? 'UAH' : /Date$/.test(k) ? fmtDT(v) : String(v); };
  var ordersById = {};
  function payCell(o) {
    if (o.card_last4) {
      return '<span class="mono">' + esc(o.card_mask || '•• ' + o.card_last4) + '</span><div class="small">' + esc(SYSTEM[o.card_system] || o.card_system || '') + '</div>' +
        '<div class="small muted">' + esc([METHOD[o.pay_method] || o.pay_method, o.card_bank].filter(Boolean).join(' · ')) + '</div>';
    }
    if (o.fail_reason) return '<span class="small err">' + esc(o.fail_reason) + '</span>';
    return '<span class="muted small">' + (o.provider === 'fake' ? 'тест' : '—') + '</span>';
  }
  function detailRow(o) {
    var f = [['Створено', fmtDT(o.created_at)], ['Оплачено', fmtDT(o.paid_at)], o.refunded_at ? ['Повернено', fmtDT(o.refunded_at)] : null,
      o.promo_code ? ['Промокод', o.promo_code + ': −' + uah(o.discount_uah) + ' (без знижки ' + uah(o.subtotal_uah) + ')'] : null,
      ['Канал (utm_source)', srcLabel(o.src)], ['Креатив (ad name)', orderCreative(o) || '—'], ['utm_content', o.src_content || '—'], ['Кампанія', o.src_campaign || '—'],
      ['Посилання', o.source_last ? '/go/' + o.source_last : '—'], ['Перший дотик', o.first_link_name || o.source_first || '—'],
      ['Браузер', (o.browser || '—') + (o.device ? ', ' + (o.device === 'mobile' ? 'телефон' : "комп'ютер") : '')],
      ['Картка', o.card_mask || (o.card_last4 ? '•• ' + o.card_last4 : '—')], ['Платіжна система', SYSTEM[o.card_system] || o.card_system || '—'], ['Спосіб оплати', METHOD[o.pay_method] || o.pay_method || '—'],
      ['Банк картки', o.card_bank || '—'], ['Країна картки', COUNTRY[o.card_country] || o.card_country || '—'],
      o.fail_reason ? ['Чому не пройшла', o.fail_reason] : null, ['Рахунок monobank', o.invoice_id || '—'],
      o.mail_error ? ['Лист: помилка', o.mail_error] : null, o.heard ? ['Звідки дізнався (старе)', o.heard] : null].filter(Boolean);
    // Everything else monobank said about the payment.
    var pi = o.payment_info || {};
    Object.keys(BANKF).forEach(function (k) { if (pi[k] != null && pi[k] !== '' && !(k === 'failureReason' && o.fail_reason)) f.push([BANKF[k], bankVal(k, pi[k])]); });
    Object.keys(pi).forEach(function (k) { if (!BANKF[k] && ['maskedPan', 'bank', 'country', 'paymentSystem', 'paymentMethod'].indexOf(k) < 0) f.push([k, String(pi[k])]); });
    return '<tr class="odetail"><td colspan="6"><dl>' + f.map(function (x) { return '<div><dt>' + esc(x[0]) + '</dt><dd>' + esc(x[1]) + '</dd></div>'; }).join('') + '</dl></td></tr>';
  }
  function loadOrders() {
    var q = new URLSearchParams({ q: $('#oq').value.trim(), status: $('#ost').value });
    if (evId) q.set('event', evId);
    api('/api/admin/orders?' + q).then(function (j) {
      ordersById = {};
      $('#orders').innerHTML = j.orders.map(function (o) {
        ordersById[o.id] = o;
        var mail = o.status !== 'paid' ? '' : o.mail_sent_at ? '<span class="ok">надіслано</span>' : '<span class="err" title="' + esc(o.mail_error) + '">не надіслано</span>';
        var act = o.status === 'paid' ? '<button class="link" data-resend="' + o.id + '">Надіслати ще раз</button>' + (me.role === 'owner' ? ' · <button class="link" data-refund="' + o.id + '" data-code="' + esc(o.code) + '" data-sum="' + o.total_uah + '">Повернути</button>' : '') : '';
        var cr = orderCreative(o);
        return '<tr class="orow" data-oid="' + o.id + '"><td><span class="mono">' + esc(o.code) + '</span> <span class="badge ' + o.status + '">' + (STATUS[o.status] || o.status) + '</span>' +
          '<div class="small muted">' + new Date(o.created_at).toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) + '</div>' + (mail ? '<div class="small">лист ' + mail + '</div>' : '') + '</td>' +
          '<td>' + esc(o.name) + '<div class="small muted">' + esc(o.email) + '</div><div class="small muted">' + esc(o.phone) + '</div></td>' +
          '<td class="wrapc">' + esc(o.items) + '<div><b>' + uah(o.total_uah) + '</b></div>' + (o.promo_code ? '<div class="small ok">' + esc(o.promo_code) + ' −' + uah(o.discount_uah) + '</div>' : '') + (o.checked_in ? '<div class="small ok">пройшли: ' + o.checked_in + '</div>' : '') + '</td>' +
          '<td class="wrapc"><span class="badge ch-' + esc(o.src) + '">' + esc(srcLabel(o.src)) + '</span>' + (cr ? '<div class="small">' + esc(cr) + '</div>' : '') + (o.src_campaign ? '<div class="small muted mono">' + esc(o.src_campaign) + '</div>' : '') + '</td>' +
          '<td class="pay">' + payCell(o) + '</td><td class="wrapc acts">' + act + '</td></tr>';
      }).join('') || '<tr><td colspan="6" class="muted">Замовлень немає</td></tr>';
    });
  }
  $('#orders').addEventListener('click', function (e) {
    if (e.target.closest('button, a')) return;
    var tr = e.target.closest('tr.orow'); if (!tr) return;
    var next = tr.nextElementSibling;
    if (next && next.classList.contains('odetail')) { next.remove(); tr.classList.remove('open'); return; }
    tr.insertAdjacentHTML('afterend', detailRow(ordersById[tr.dataset.oid])); tr.classList.add('open');
  });
  $('#ofind').addEventListener('submit', function (e) { e.preventDefault(); loadOrders(); });
  $('#orders').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    if (b.dataset.resend) { b.disabled = true; api('/api/admin/orders/' + b.dataset.resend + '/resend', { method: 'POST' }).then(function () { b.textContent = 'Надіслано'; }).catch(function (er) { b.disabled = false; b.textContent = er.message; }); }
    if (b.dataset.refund) {
      if (b.dataset.confirm !== '1') { b.dataset.confirm = '1'; b.textContent = 'Точно повернути ' + uah(b.dataset.sum) + '? Натисни ще раз'; return; }
      b.disabled = true;
      api('/api/admin/orders/' + b.dataset.refund + '/refund', { method: 'POST' }).then(loadOrders).catch(function (er) { b.disabled = false; b.textContent = er.message; });
    }
  });

  // ── Посилання ──
  var CH = { instagram: 'Instagram', tiktok: 'TikTok', telegram: 'Telegram' };
  var chLabel = function (c) { return CH[c] || 'Інше'; };
  var copyBtn = function (url) { return '<button class="link" data-copy="' + esc(url) + '">Копіювати</button>'; };
  var allLinks = [];
  function drawLinks() {
    var f = $('#lch').value;
    $('#links').innerHTML = allLinks.filter(function (l) {
      if (evId && l.event_slug && !events.some(function (e) { return e.id === evId && e.slug === l.event_slug; })) return false;
      return !f || (f === 'other' ? !l.channel : l.channel === f);
    }).map(function (l) {
      return '<tr><td><span class="badge ch-' + esc(l.channel || 'other') + '">' + chLabel(l.channel) + '</span></td><td>' + esc(l.name) + '<div class="small muted">' + esc(l.event_title || 'поточна подія') +
        '</div><div class="mono small url-in">' + esc(l.url) + '</div></td><td class="mono small url">' + esc(l.url) + '</td><td class="n">' + l.clicks + '</td><td>' + copyBtn(l.url) + '</td></tr>';
    }).join('') || '<tr><td colspan="5" class="muted">Посилань ще немає</td></tr>';
  }
  function loadLinks() { api('/api/admin/links').then(function (j) { allLinks = j.links; drawLinks(); }); }
  $('#lch').addEventListener('change', drawLinks);
  var copyHandler = function (e) { var b = e.target.closest('[data-copy]'); if (!b) return; (navigator.clipboard ? navigator.clipboard.writeText(b.dataset.copy) : Promise.reject()).then(function () { b.textContent = 'Скопійовано'; }).catch(function () { b.textContent = b.dataset.copy; }); };
  $('#links').addEventListener('click', copyHandler);
  $('#cmsg').addEventListener('click', copyHandler);

  var channel = 'instagram', prevTimer = null, prevSeq = 0;
  function preview() {
    clearTimeout(prevTimer);
    var name = $('#cname').value.trim();
    if (name.length < 2) { $('#cprev').hidden = true; return; }
    prevTimer = setTimeout(function () {
      var seq = ++prevSeq;
      var q = new URLSearchParams({ channel: channel, name: name }); if (evId) q.set('event', evId);
      api('/api/admin/links/preview?' + q).then(function (j) {
        if (seq !== prevSeq) return;
        $('#cprev').hidden = !j.url; $('#curl').textContent = j.url || '';
      }).catch(function () { /* preview is optional */ });
    }, 250);
  }
  $('#cch').addEventListener('click', function (e) {
    var b = e.target.closest('[data-ch]'); if (!b) return;
    channel = b.dataset.ch;
    $('#cch').querySelectorAll('button').forEach(function (x) { var on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on); });
    preview();
  });
  $('#cname').addEventListener('input', preview);
  $('#cform').addEventListener('submit', function (e) {
    e.preventDefault();
    api('/api/admin/links', { method: 'POST', body: { channel: channel, name: $('#cname').value.trim(), eventId: evId } })
      .then(function (j) {
        $('#cmsg').innerHTML = '<span class="ok">Готово.</span> <span class="mono">' + esc(j.url) + '</span> ' + copyBtn(j.url);
        $('#cname').value = ''; $('#cprev').hidden = true; loadLinks();
      })
      .catch(function (er) { msg('#cmsg', er.message); });
  });
  $('#lform').addEventListener('submit', function (e) {
    e.preventDefault();
    var slug = $('#lslug').value.trim().toLowerCase();
    api('/api/admin/links', { method: 'POST', body: { slug: slug, name: $('#lname').value.trim(), eventId: evId } })
      .then(function (j) { msg('#lmsg', 'Готово: ' + j.url, true); $('#lslug').value = ''; $('#lname').value = ''; loadLinks(); })
      .catch(function (er) { msg('#lmsg', er.message); });
  });

  // ── Промокоди ──
  var pMulti = false;
  $('#pmulti').addEventListener('click', function (e) {
    var b = e.target.closest('[data-m]'); if (!b) return;
    pMulti = b.dataset.m === '1';
    $('#pmulti').querySelectorAll('button').forEach(function (x) { var on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on); });
    $('#pmaxl').hidden = !pMulti;
  });
  var promoValue = function (p) { return p.kind === 'percent' ? '−' + p.value + '%' : '−' + uah(p.value); };
  function loadPromos() {
    api('/api/admin/promos' + (evId ? '?event=' + evId : '')).then(function (j) {
      $('#promos').innerHTML = j.promos.map(function (p) {
        var usedTxt = p.paid + (p.max_uses ? ' з ' + p.max_uses : '') + (p.pending ? '<div class="small muted">' + p.pending + ' зараз оплачують</div>' : '');
        var used = p.max_uses && p.paid >= p.max_uses, busy = p.max_uses && p.paid + p.pending >= p.max_uses, expired = p.valid_until && new Date(p.valid_until) <= new Date();
        var state = !p.active ? '<span class="badge failed">вимкнено</span>' : expired ? '<span class="badge">термін минув</span>' : used ? '<span class="badge">використано</span>'
          : busy ? '<span class="badge review" title="Звільниться, якщо людина не оплатить за 15 хвилин">зараз оплачують</span>' : '<span class="badge paid">діє</span>';
        return '<tr><td><span class="mono">' + esc(p.code) + '</span> <button class="link small" data-copy="' + esc(p.code) + '">копіювати</button>' + (p.note ? '<div class="small muted">' + esc(p.note) + '</div>' : '') + '</td>' +
          '<td>' + promoValue(p) + (p.event_title ? '' : '<div class="small muted">усі події</div>') + '</td>' +
          '<td>' + (p.max_uses === 1 ? 'одноразовий' : 'багаторазовий' + (p.max_uses ? '<div class="small muted">до ' + p.max_uses + ' разів</div>' : '')) + (p.valid_until ? '<div class="small muted">до ' + fmtDT(p.valid_until) + '</div>' : '') + '</td>' +
          '<td class="n">' + usedTxt + '</td><td class="n">' + uah(p.discount) + '</td><td class="n">' + uah(p.revenue) + '</td>' +
          '<td class="small">' + fmtDT(p.created_at) + '<div class="muted">' + esc(p.created_by || '') + '</div></td>' +
          '<td>' + state + ' <button class="link small" data-act="' + p.id + '" data-on="' + (p.active ? '0' : '1') + '">' + (p.active ? 'вимкнути' : 'увімкнути') + '</button></td></tr>';
      }).join('') || '<tr><td colspan="8" class="muted">Промокодів ще немає</td></tr>';
    });
  }
  $('#promos').addEventListener('click', function (e) {
    var c = e.target.closest('[data-copy]'); if (c) { copyHandler(e); return; }
    var b = e.target.closest('[data-act]'); if (!b) return;
    api('/api/admin/promos/' + b.dataset.act + '/active', { method: 'POST', body: { active: b.dataset.on === '1' } }).then(loadPromos);
  });
  $('#pform').addEventListener('submit', function (e) {
    e.preventDefault();
    var until = $('#puntil').value ? new Date($('#puntil').value).toISOString() : null;
    api('/api/admin/promos', { method: 'POST', body: { code: $('#pcode').value.trim() || undefined, kind: $('#pkind').value, value: Number($('#pvalue').value),
      multi: pMulti, maxUses: pMulti && $('#pmax').value ? Number($('#pmax').value) : null, validUntil: until, note: $('#pnote').value.trim(), eventId: $('#pevent').checked ? evId : null } })
      .then(function (j) { msg('#pmsg', 'Готово: промокод ' + j.code, true); $('#pcode').value = ''; $('#pvalue').value = ''; $('#pnote').value = ''; $('#pmax').value = ''; $('#puntil').value = ''; loadPromos(); })
      .catch(function (er) { msg('#pmsg', er.message); });
  });

  // ── Розсилка ──
  var mailChecked = null; // the list as it was checked: only that exact list can be sent
  var splitList = function (s) { return String(s || '').split(/[\s,;]+/).filter(Boolean); };
  function mailList() { return { list: splitList($('#mlist').value), buyers: $('#mbuyers').checked, exclude: splitList($('#mexcl').value) }; }
  function mailKey() { return JSON.stringify([evId, mailList()]); }
  function drawMailPreview() { $('#mprev').srcdoc = $('#mhtml').value.trim() || '<p style="font:14px sans-serif;color:#9DBFC4;padding:20px">Тут буде лист</p>'; }
  var plural = function (n, one, few, many) { var a = n % 10, b = n % 100; return n + ' ' + (a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many); };
  function sendLabel() { return 'Надіслати всім (' + mailChecked.count + ')'; }
  function resetSend() { mailChecked = null; var b = $('#msend'); b.disabled = true; b.textContent = 'Надіслати всім'; delete b.dataset.armed; $('#mto').innerHTML = ''; }
  $('#mhtml').addEventListener('input', drawMailPreview);
  ['#mlist', '#mexcl'].forEach(function (id) { $(id).addEventListener('input', resetSend); });
  $('#mbuyers').addEventListener('change', resetSend);
  $('#evsel').addEventListener('change', resetSend);
  $('#mtpl').onclick = function () {
    fetch('/admin/mail/new-venue-1812.html', { cache: 'no-store' }).then(function (r) { return r.text(); }).then(function (h) {
      $('#mhtml').value = h; if (!$('#mtitle').value.trim()) $('#mtitle').value = 'Локацію вечірки 18.12 перенесено'; drawMailPreview();
    });
  };
  $('#mfile').onchange = function () {
    var f = this.files[0]; this.value = '';
    if (f) f.text().then(function (h) { $('#mhtml').value = h; drawMailPreview(); });
  };
  function letter() { return { subject: $('#mtitle').value.trim(), html: $('#mhtml').value }; }
  $('#mtest').addEventListener('submit', function (e) {
    e.preventDefault();
    var b = this.querySelector('button'), body = letter();
    if (!body.subject || !body.html.trim()) { msg('#mtestmsg', 'Спершу тема й лист'); return; }
    body.to = $('#mtestto').value.trim(); b.disabled = true;
    api('/api/admin/events/' + evId + '/broadcast/test', { method: 'POST', body: body })
      .then(function (j) { msg('#mtestmsg', 'Тест надіслано тільки на ' + j.to, true); })
      .catch(function (er) { msg('#mtestmsg', er.message); })
      .then(function () { b.disabled = false; });
  });
  $('#mcheck').onclick = function () {
    var key = mailKey();
    resetSend();
    api('/api/admin/events/' + evId + '/broadcast/preview', { method: 'POST', body: mailList() }).then(function (j) {
      $('#mto').innerHTML = '<b>' + plural(j.count, 'адреса', 'адреси', 'адрес') + '</b>' + ($('#mbuyers').checked ? ' <span class="muted">(покупців із сайту: ' + j.buyers + ')</span>' : '') +
        (j.invalid.length ? '<div class="err">Не схожі на пошту, їх пропустимо: ' + j.invalid.map(esc).join(', ') + '</div>' : '') +
        '<div class="list mono small muted">' + j.to.map(esc).join('<br>') + '</div>';
      if (!j.count) return;
      mailChecked = { count: j.count, key: key };
      $('#msend').disabled = false; $('#msend').textContent = sendLabel();
    }).catch(function (er) { $('#mto').innerHTML = '<span class="err">' + esc(er.message) + '</span>'; });
  };
  $('#msend').onclick = function () {
    var b = this, body = letter();
    if (!mailChecked || mailChecked.key !== mailKey()) { resetSend(); msg('#msendmsg', 'Перелік змінився — натисни «Перевірити перелік» ще раз'); return; }
    if (!body.subject || !body.html.trim()) { msg('#msendmsg', 'Спершу тема й лист'); return; }
    if (!b.dataset.armed) {
      b.dataset.armed = '1'; b.textContent = 'Точно надіслати ' + plural(mailChecked.count, 'лист', 'листи', 'листів') + '? Натисни ще раз';
      setTimeout(function () { if (b.dataset.armed && mailChecked) { delete b.dataset.armed; b.textContent = sendLabel(); } }, 8000);
      return;
    }
    delete b.dataset.armed; b.disabled = true; b.textContent = 'Надсилаю…'; msg('#msendmsg', 'Не закривай сторінку, поки не з’явиться результат', true);
    var l = mailList(); body.list = l.list; body.buyers = l.buyers; body.exclude = l.exclude; body.count = mailChecked.count;
    api('/api/admin/events/' + evId + '/broadcast/send', { method: 'POST', body: body }).then(function (j) {
      mailChecked = null; b.textContent = 'Надіслано';
      msg('#msendmsg', 'Надіслано: ' + j.sent + (j.failed.length ? '. Не пішли (' + j.failed.length + '): ' + j.failed.map(function (f) { return f.to; }).join(', ') : ''), !j.failed.length);
    }).catch(function (er) { msg('#msendmsg', er.message); if (mailChecked) { b.disabled = false; b.textContent = sendLabel(); } });
  };

  // ── Подія ──
  // "50.461, 30.482" (as copied from Google Maps) → [lat, lon]; empty or invalid → no point.
  var mapPt = function () { var m = $('#e-mappt').value.match(/(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)/); return m ? [Number(m[1]), Number(m[2])] : [null, null]; };
  var toLocal = function (iso) { var d = new Date(iso); var p = function (n) { return String(n).padStart(2, '0'); }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes()); };
  var editing = null;
  function fillEvent(e) {
    $('#e-title').value = e.title || ''; $('#e-slug').value = e.slug || ''; $('#e-brand').value = e.brand || 'Next Wave Party';
    $('#e-start').value = e.starts_at ? toLocal(e.starts_at) : ''; $('#e-venue').value = e.venue || ''; $('#e-address').value = e.address || '';
    $('#e-desc').value = e.description || ''; $('#e-notes').value = e.notes || ''; $('#e-poster').value = e.poster_url || ''; $('#e-map').value = e.map_url || ''; $('#e-mapimg').value = e.map_image || ''; $('#e-mappt').value = e.map_lat != null ? e.map_lat + ', ' + e.map_lon : '';
    $('#e-limit').value = e.order_limit || ''; $('#e-capacity').value = e.capacity || ''; $('#e-status').value = e.status || 'draft'; $('#e-closed').value = e.closed_note || ''; $('#e-provider').value = e.provider || 'monobank';
  }
  function newEvent() { editing = null; types = []; fillEvent({}); renderTypes(); $('#emsg').textContent = 'Нова подія: збережи її, потім додай квитки.'; }
  $('#newev').onclick = function () { show('event'); newEvent(); };
  function loadEvent() {
    api('/api/admin/events/' + evId).then(function (j) { editing = j.event.id; fillEvent(j.event); types = j.types; renderTypes(); $('#emsg').textContent = ''; $('#tmsg').textContent = ''; });
  }
  $('#eform').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var num = function (id) { var v = $(id).value.trim(); return v ? Number(v) : null; };
    var body = { title: $('#e-title').value.trim(), slug: $('#e-slug').value.trim(), brand: $('#e-brand').value.trim(), startsAt: new Date($('#e-start').value).toISOString(),
      venue: $('#e-venue').value.trim(), address: $('#e-address').value.trim(), description: $('#e-desc').value, notes: $('#e-notes').value,
      posterUrl: $('#e-poster').value.trim() || null, mapUrl: $('#e-map').value.trim() || null, mapImage: $('#e-mapimg').value.trim() || null, mapLat: mapPt()[0], mapLon: mapPt()[1], orderLimit: num('#e-limit'), capacity: num('#e-capacity'),
      status: $('#e-status').value, provider: $('#e-provider').value, closedNote: $('#e-closed').value.trim() };
    api(editing ? '/api/admin/events/' + editing : '/api/admin/events', { method: editing ? 'PUT' : 'POST', body: body })
      .then(function (j) { msg('#emsg', 'Збережено', true); return loadEvents(j.id); })
      .catch(function (er) { msg('#emsg', er.message); });
  });

  var MODES = { fixed: 'Фіксована', plan: 'За датами', wave_multiple: '× ціна хвилі + N' };
  function renderTypes() {
    $('#types').innerHTML = types.map(function (t, i) {
      var plan = (t.price_plan || []).map(function (p) { return p.from + '=' + p.price; }).join(', ');
      return '<div class="type" data-i="' + i + '">' +
        '<label>' + (t.kind === 'wave' ? 'Хвиля' : 'Додатковий') + '<input data-k="name" value="' + esc(t.name) + '"></label>' +
        '<label>Порядок<input data-k="sort" type="number" value="' + (t.sort || 0) + '"></label>' +
        '<label>Всього<input data-k="total" type="number" min="0" value="' + (t.total || 0) + '"></label>' +
        '<label>Людей на квиток<input data-k="people" type="number" min="1" max="10" value="' + (t.people || 1) + '"></label>' +
        '<label>Ціна<select data-k="price_mode">' + Object.keys(MODES).filter(function (m) { return t.kind === 'extra' || m !== 'wave_multiple'; }).map(function (m) { return '<option value="' + m + '"' + (t.price_mode === m ? ' selected' : '') + '>' + MODES[m] + '</option>'; }).join('') + '</select></label>' +
        '<label>' + (t.price_mode === 'plan' ? 'Ціна до першої дати, грн' : 'Ціна, грн') + '<input data-k="price_uah" type="number" min="0" value="' + (t.price_uah || 0) + '"></label>' +
        '<label' + (t.price_mode === 'plan' ? '' : ' hidden') + ' data-show="plan">Ціни за датами (дата=ціна, через кому)<input data-k="plan" value="' + esc(plan) + '"></label>' +
        '<label' + (t.price_mode === 'wave_multiple' ? '' : ' hidden') + ' data-show="wave_multiple">× ціна хвилі + N, грн<input data-k="mult" value="' + (t.multiplier || 2) + '+' + (t.plus_uah == null ? 1 : t.plus_uah) + '"></label>' +
        '<label>Опис<input data-k="info" value="' + esc(t.info || '') + '"></label>' +
        '<label class="check"><input data-k="hidden" type="checkbox"' + (t.hidden ? ' checked' : '') + '> сховати</label>' +
        '<span class="small muted">Продано: ' + (t.sold || 0) + (t.sold ? '' : ' · <button type="button" class="link" data-del="' + i + '">видалити</button>') + '</span></div>';
    }).join('') || '<p class="muted small">Квитків ще немає.</p>';
  }
  function readTypes() {
    document.querySelectorAll('#types .type').forEach(function (row) {
      var t = types[Number(row.dataset.i)], v = function (k) { return row.querySelector('[data-k="' + k + '"]'); };
      t.name = v('name').value.trim(); t.sort = Number(v('sort').value) || 0; t.total = Number(v('total').value) || 0; t.people = Number(v('people').value) || 1;
      t.price_mode = v('price_mode').value; t.price_uah = Number(v('price_uah').value) || 0; t.info = v('info').value; t.hidden = v('hidden').checked;
      t.price_plan = v('plan').value.split(',').map(function (s) { var m = s.trim().match(/^(\d{4}-\d{2}-\d{2})\s*=\s*(\d+)$/); return m ? { from: m[1], price: Number(m[2]) } : null; }).filter(Boolean);
      var m = v('mult').value.match(/^(\d+)\s*\+\s*(\d+)$/); t.multiplier = m ? Number(m[1]) : 2; t.plus_uah = m ? Number(m[2]) : 1;
    });
  }
  // Show only the price fields of the chosen pricing mode.
  $('#types').addEventListener('change', function (e) {
    if (e.target.dataset.k !== 'price_mode') return;
    var row = e.target.closest('.type');
    row.querySelectorAll('[data-show]').forEach(function (l) { l.hidden = l.dataset.show !== e.target.value; });
    row.querySelector('[data-k="price_uah"]').closest('label').firstChild.textContent = e.target.value === 'plan' ? 'Ціна до першої дати, грн' : 'Ціна, грн';
  });
  $('#types').addEventListener('click', function (e) { var b = e.target.closest('[data-del]'); if (!b) return; readTypes(); types.splice(Number(b.dataset.del), 1); renderTypes(); });
  $('#addwave').onclick = function () { readTypes(); var n = types.filter(function (t) { return t.kind === 'wave'; }).length; types.push({ kind: 'wave', name: 'Хвиля ' + (n + 1), sort: n + 1, total: 40, people: 1, price_mode: 'fixed', price_uah: 0, price_plan: [] }); renderTypes(); };
  $('#addextra').onclick = function () { readTypes(); types.push({ kind: 'extra', name: 'Квиток на трьох', sort: 90, total: 20, people: 3, price_mode: 'plan', price_uah: 0, price_plan: [], info: 'Вхід для 3 людей' }); renderTypes(); };
  $('#savetypes').onclick = function () {
    if (!editing) { msg('#tmsg', 'Спершу збережи подію'); return; }
    readTypes();
    var body = types.map(function (t) { return { id: t.id, kind: t.kind, name: t.name, info: t.info || '', sort: t.sort, total: t.total, people: t.people, priceMode: t.price_mode, price: t.price_uah, plan: t.price_plan, multiplier: t.multiplier || 2, plus: t.plus_uah == null ? 1 : t.plus_uah, salesFrom: t.sales_from || null, salesUntil: t.sales_until || null, hidden: !!t.hidden }; });
    api('/api/admin/events/' + editing + '/types', { method: 'PUT', body: body }).then(function () { msg('#tmsg', 'Збережено', true); loadEvent(); }).catch(function (er) { msg('#tmsg', er.message); });
  };

  // ── Вхід: квитки WayForPay ──
  function loadDoor() {
    return api('/api/admin/events/' + evId + '/external').then(function (j) {
      var ok = j.tickets.filter(function (t) { return !t.void; }), sum = function (k) { return ok.reduce(function (n, t) { return n + t[k]; }, 0); };
      $('#xsum').textContent = 'У сканері квитків WayForPay: ' + ok.length + ', людей за ними: ' + sum('people') + ', пройшло: ' + sum('used');
      $('#xrows').innerHTML = j.tickets.map(function (t) {
        return '<tr><td class="mono">' + esc(t.code) + '</td><td>' + esc(t.type || '—') + '</td><td class="n">' + t.used + ' з ' + t.people + '</td><td>' + (t.void ? '<span class="muted">не дійсний</span> · ' : '') +
          '<button class="link" data-xid="' + t.id + '" data-void="' + (t.void ? '' : '1') + '">' + (t.void ? 'Повернути в дію' : 'Зробити недійсним') + '</button></td></tr>';
      }).join('') || '<tr><td colspan="4" class="muted">Квитків WayForPay ще не додано.</td></tr>';
    });
  }
  $('#xadd').onclick = function () {
    var b = this; b.disabled = true;
    api('/api/admin/events/' + evId + '/external', { method: 'POST', body: { text: $('#xlist').value } }).then(function (j) {
      msg('#xmsg', 'Знайдено квитків: ' + j.found + ', людей: ' + j.people + '. Нових: ' + j.added + (j.skipped ? '. Рядків без номера: ' + j.skipped : ''), true);
      $('#xlist').value = ''; return loadDoor();
    }).catch(function (er) { msg('#xmsg', er.message); }).then(function () { b.disabled = false; });
  };
  $('#xrows').addEventListener('click', function (e) { var b = e.target.closest('[data-xid]'); if (b) api('/api/admin/external/' + b.dataset.xid + '/void', { method: 'POST', body: { void: !!b.dataset.void } }).then(loadDoor).catch(function (er) { msg('#xmsg', er.message); }); });

  // ── Команда ──
  function loadUsers() {
    api('/api/admin/users').then(function (j) {
      $('#users').innerHTML = j.users.map(function (u) { return '<tr><td>' + esc(u.email) + '</td><td>' + ({ owner: 'власник', admin: 'адмін', scanner: 'сканер' }[u.role]) + '</td><td>' + (u.role === 'owner' ? '' : '<button class="link" data-uid="' + u.id + '">Видалити</button>') + '</td></tr>'; }).join('');
    }).catch(function () { /* not owner */ });
  }
  $('#users').addEventListener('click', function (e) { var b = e.target.closest('[data-uid]'); if (b) api('/api/admin/users/' + b.dataset.uid, { method: 'DELETE' }).then(loadUsers); });
  $('#uform').addEventListener('submit', function (e) {
    e.preventDefault();
    api('/api/admin/users', { method: 'POST', body: { email: $('#uemail').value.trim(), password: $('#upass').value, role: $('#urole').value } })
      .then(function () { msg('#umsg', 'Додано. Передай пароль цій людині особисто.', true); $('#uemail').value = ''; $('#upass').value = ''; loadUsers(); })
      .catch(function (er) { msg('#umsg', er.message); });
  });

  api('/api/staff/me').then(start).catch(showLogin);
  setInterval(function () { if (!$('#app').hidden && tab === 'stats' && evId && !document.hidden) loadStats(); }, 30000);
})();
