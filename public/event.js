(function () {
  var $ = function (s) { return document.querySelector(s); };
  var uah = function (n) { return n.toLocaleString('uk-UA') + ' ₴'; };
  var slug = location.pathname.split('/')[2] || '';
  var data = null, st = { typeId: null, qty: 1, promo: null }, viewed = false;
  var track = function (name, props) { if (window.waveTrack) window.waveTrack(name, slug, props); };

  var show = function (id) { ['loading', 'event', 'checkout', 'missing'].forEach(function (x) { $('#' + x).hidden = x !== id; }); $('#buybar').hidden = id !== 'event' || !current(); document.body.classList.toggle('hasbar', !$('#buybar').hidden); $('#foot').hidden = id === 'loading'; window.scrollTo(0, 0); };
  // How many tickets each wave has in total (not what is left), for the wave cards. Display only: the API does not send totals.
  var WAVE_TOTALS = { 'wave-1812': { 'Early Birds': 30, 'Хвиля 1': 40, 'Хвиля 2': 40, 'Last Call': 40 } };

  var items = function () { var o = data.offer; return (o.wave ? [o.wave] : []).concat(o.extras); };
  var current = function () { return data && items().find(function (i) { return i.id === st.typeId; }); };

  function el(tag, attrs, text) { var e = document.createElement(tag); for (var k in attrs || {}) e.setAttribute(k, attrs[k]); if (text != null) e.textContent = text; return e; }

  function renderEvent() {
    var e = data.event, o = data.offer;
    document.title = e.title + ' · квитки';
    $('#brand').textContent = e.brand;
    $('#title').textContent = e.title;
    $('#when').textContent = e.when;
    $('#venue').textContent = e.venue; $('#address').textContent = e.address;
    $('#desc').textContent = e.description; $('#notes').textContent = e.notes;
    $('#poster').src = e.poster || '/img/poster.webp';
    var map = e.mapUrl || ('https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(e.venue + ', ' + e.address));
    $('#maplink').href = map;
    setupMap(e, map);
    // The seller's legal name is in the offer and contacts pages; here only how to reach us.
    var sel = $('#seller'); sel.textContent = data.seller.contact;
    if (data.seller.email) { sel.appendChild(document.createTextNode(' · ')); sel.appendChild(el('a', { href: 'mailto:' + data.seller.email }, data.seller.email)); }
    // Online sales closed: no tickets to choose, no buy button; the page says why (e.g. tickets at the door).
    var list = e.onSale ? items() : [];
    if (!e.onSale) st.typeId = null;
    else if (!list.find(function (i) { return i.id === st.typeId; })) { st.typeId = list.length ? list[0].id : null; st.qty = 1; }
    var tiers = $('#tiers'); tiers.textContent = '';
    list.forEach(function (i) {
      var b = el('button', { type: 'button', role: 'radio', 'aria-checked': String(i.id === st.typeId), class: 'tier' + (i.id === st.typeId ? ' sel' : '') });
      var n = el('div', { style: 'font-weight:600' }, i.name);
      if (i.low) n.appendChild(el('span', { class: 'hot' }, 'залишилось мало'));
      b.appendChild(n); b.appendChild(el('div', { class: 'price' }, uah(i.price)));
      b.appendChild(el('div', { class: 'note' }, i.info || (i.people > 1 ? 'Вхід для ' + i.people + ' людей' : 'Вхід для однієї людини')));
      b.onclick = function () { if (st.typeId !== i.id) track('ticket_select', { type: i.name, price: i.price }); st.typeId = i.id; st.qty = 1; renderEvent(); };
      tiers.appendChild(b);
    });
    var lad = $('#ladder'); lad.textContent = '';
    o.ladder.forEach(function (w) { var d = el('div', { class: w.state === 'now' ? 'now' : w.state === 'gone' ? 'gone' : '' }); d.appendChild(el('div', null, w.name));
      var row = el('div', { class: 'wrow' }); row.appendChild(el('b', { class: 'mono' }, w.price + ' ₴'));
      var total = (WAVE_TOTALS[slug] || {})[w.name]; if (total) row.appendChild(el('span', { class: 'wqty' }, total + ' квитків'));
      d.appendChild(row); lad.appendChild(d); });
    lad.hidden = !e.onSale || o.ladder.length < 2;
    $('#soldout').hidden = list.length > 0 || !e.onSale ? list.length > 0 : false;
    $('#soldout').classList.toggle('closed', !e.onSale);
    if (!e.onSale) { $('#soldout').hidden = false; $('#soldout').textContent = e.closedNote || 'Продаж квитків закрито.'; }
    $('#qtybox').hidden = !current();
    var c = current();
    if (c) {
      st.qty = Math.min(st.qty, c.max);
      $('#qty').textContent = st.qty;
      $('#qtyhint').textContent = c.people > 1 ? 'входів: ' + st.qty * c.people : 'квитків у замовленні';
      $('#minus').disabled = st.qty <= 1; $('#plus').disabled = st.qty >= c.max;
      $('#bbsum').textContent = uah(c.price * st.qty);
      $('#bbdesc').textContent = c.name + ' × ' + st.qty;
    }
  }

  // Venue map: a light picture first; the zoomable map (Leaflet + OpenStreetMap) loads only when asked for.
  var liveMap = null;
  function setupMap(e, mapUrl) {
    var box = $('#mapbox'), pt = e.mapPoint;
    box.hidden = !e.mapImage && !pt;
    if (box.hidden || liveMap) return;
    var img = $('#mapimg');
    img.href = mapUrl;
    if (e.mapImage) img.querySelector('img').src = e.mapImage; else img.hidden = true;
    $('#mapzoom').hidden = !pt;
    if (!pt) return;
    var open = function (ev) { if (ev) ev.preventDefault(); openLiveMap(pt, e.venue); };
    img.onclick = open; $('#mapzoom').onclick = open;
    if (!e.mapImage) open();
  }
  function loadLeaflet() {
    if (window.L) return Promise.resolve();
    var css = el('link', { rel: 'stylesheet', href: '/vendor/leaflet.css' }); document.head.appendChild(css);
    return new Promise(function (ok, fail) { var s = el('script', { src: '/vendor/leaflet.js' }); s.onload = ok; s.onerror = fail; document.head.appendChild(s); });
  }
  function openLiveMap(pt, venue) {
    var btn = $('#mapzoom'); btn.disabled = true; btn.textContent = 'Завантажую мапу…';
    loadLeaflet().then(function () {
      $('#mapimg').hidden = true; btn.hidden = true;
      var box = $('#livemap'); box.hidden = false;
      liveMap = L.map(box, { center: pt, zoom: 17, minZoom: 11, maxZoom: 19, scrollWheelZoom: true, attributionControl: true });
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19, referrerPolicy: 'strict-origin-when-cross-origin',
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
      }).addTo(liveMap);
      liveMap.attributionControl.setPrefix(false);
      L.marker(pt, { icon: L.divIcon({ className: 'pin', html: '<span></span>', iconSize: [26, 26], iconAnchor: [13, 13] }), keyboard: false })
        .addTo(liveMap).bindTooltip(venue, { permanent: true, direction: 'top', offset: [0, -16], className: 'pintip' });
    }).catch(function () { btn.disabled = false; btn.textContent = 'Не вдалося завантажити мапу. Спробувати ще'; });
  }

  function renderCheckout() {
    var c = current(); if (!c) { show('event'); return; }
    // A promo was checked for another ticket or quantity: check it again for this order.
    if (c.promo !== false && st.promo && (st.promo.typeId !== c.id || st.promo.qty !== st.qty)) { var again = st.promo.code; st.promo = null; applyPromo(again); }
    // No promo on extras (the ticket for three is already a deal): hide the field and drop a code applied to a wave.
    $('#promobox').hidden = c.promo === false;
    if (c.promo === false && st.promo) { st.promo = null; promoMsg(''); }
    var sub = c.price * st.qty, p = st.promo, total = p ? p.total : sub;
    var s = $('#summary'); s.textContent = '';
    var row = function (a, b, big, cls) { var d = el('div', { class: 'line' + (cls ? ' ' + cls : '') }); d.appendChild(el('span', null, a)); var v = el('b', big ? { class: 'disp', style: 'font-size:20px' } : null, b); d.appendChild(v); s.appendChild(d); };
    row(c.name + ' × ' + st.qty, uah(sub));
    row('Входів', String(c.people * st.qty));
    if (p) row('Промокод ' + p.code, '−' + uah(p.discount), false, 'disc');
    row('Разом', uah(total), true);
    var pay = $('#pay'); pay.disabled = false; pay.textContent = total === 0 ? 'Отримати квиток' : 'Оплатити ' + uah(total);
  }

  // Promo code: checked on the server for this ticket and quantity; the order is checked again when paying.
  var promoMsg = function (text, ok) { var m = $('#promomsg'); m.hidden = !text; m.textContent = text || ''; m.className = 'small ' + (ok ? 'ok' : 'err'); };
  function applyPromo(raw) {
    var c = current(), code = String(raw || '').trim();
    if (!c) return;
    if (!code) { promoMsg('Введи промокод'); return; }
    var b = $('#promoapply'); b.disabled = true;
    fetch('/api/promo/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ eventSlug: slug, code: code, typeId: c.id, qty: st.qty }) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (x) {
        b.disabled = false;
        if (!x.ok) { st.promo = null; promoMsg(x.j.error || 'Промокод не підійшов'); renderCheckout(); return; }
        st.promo = { code: x.j.code, discount: x.j.discount, total: x.j.total, typeId: c.id, qty: st.qty, kind: x.j.kind, value: x.j.value };
        $('#promo').value = x.j.code; $('#promobox').open = true;
        promoMsg('Промокод застосовано: ' + (x.j.kind === 'percent' ? '−' + x.j.value + '%' : '−' + uah(x.j.value)) + '. Прибрати можна, стерши код.', true);
        renderCheckout();
      })
      .catch(function () { b.disabled = false; promoMsg('Немає зв\'язку. Спробуй ще раз.'); });
  }
  $('#promoapply').onclick = function () { applyPromo($('#promo').value); };
  $('#promo').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); applyPromo(this.value); } });
  $('#promo').addEventListener('input', function () { if (st.promo && this.value.trim().toUpperCase() !== st.promo.code) { st.promo = null; promoMsg(''); renderCheckout(); } });

  $('#minus').onclick = function () { st.qty = Math.max(1, st.qty - 1); renderEvent(); };
  $('#plus').onclick = function () { var c = current(); st.qty = Math.min(c ? c.max : 1, st.qty + 1); renderEvent(); };
  $('#buy').onclick = function () { var c = current(); if (c) track('checkout_open', { type: c.name, qty: st.qty, sum: c.price * st.qty }); renderCheckout(); show('checkout'); try { history.pushState({ step: 'checkout' }, ''); } catch (e) { /* ignore */ } };
  $('#back').onclick = function () { history.back(); };
  window.addEventListener('popstate', function () { show(history.state && history.state.step === 'checkout' ? 'checkout' : 'event'); });

  // Remember contact details on this device only, to make a second purchase faster.
  try { var saved = JSON.parse(localStorage.getItem('wv_contact') || 'null'); if (saved) { $('#name').value = saved.name || ''; $('#email').value = saved.email || ''; $('#phone').value = saved.phone || ''; } } catch (e) { /* ignore */ }

  $('#form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var err = $('#formerr'); err.hidden = true;
    var fail = function (msg, field) { err.textContent = msg; err.hidden = false; if (field) { var f = document.getElementById(field); if (f) f.focus(); } };
    var name = $('#name').value.trim(), email = $('#email').value.trim(), phone = $('#phone').value.trim();
    if (name.length < 2) return fail('Вкажи ім\'я', 'name');
    if (!/^\S+@\S+\.\S+$/.test(email)) return fail('Перевір пошту', 'email');
    if (!/^\+?[\d\s()-]{9,20}$/.test(phone)) return fail('Перевір телефон', 'phone');
    if (!$('#agree').checked) return fail('Потрібна згода з офертою', 'agree');
    var c = current(); if (!c) return;
    var btn = $('#pay'); btn.disabled = true; btn.textContent = 'Переходимо до оплати…';
    try { localStorage.setItem('wv_contact', JSON.stringify({ name: name, email: email, phone: phone })); } catch (e) { /* ignore */ }
    fetch('/api/orders', { method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ eventSlug: slug, typeId: c.id, qty: st.qty, name: name, email: email, phone: phone, agree: true, promo: current() && current().promo === false ? undefined : (st.promo ? st.promo.code : ($('#promo').value.trim() || undefined)),
        source: window.waveSource && window.waveSource(), visitor: window.waveVisitor && window.waveVisitor() }) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (x) {
        if (!x.ok) { btn.disabled = false; if (x.j.field === 'promo') { st.promo = null; $('#promobox').open = true; } renderCheckout(); fail(x.j.error || 'Не вдалося оформити. Спробуй ще раз.', x.j.field); load(); return; }
        try { var mine = JSON.parse(localStorage.getItem('wv_orders') || '[]'); mine.unshift({ url: x.j.ticketUrl, at: Date.now() }); localStorage.setItem('wv_orders', JSON.stringify(mine.slice(0, 20))); } catch (e) { /* ignore */ }
        location.href = x.j.payUrl;
      })
      .catch(function () { btn.disabled = false; renderCheckout(); fail('Немає зв\'язку. Перевір інтернет і спробуй ще раз.'); });
  });

  // Back from the payment page: the browser may restore this page as it was, with the pay button still
  // disabled ("Переходимо до оплати…"). Bring it back to life and refresh prices.
  window.addEventListener('pageshow', function (ev) { if (ev.persisted && data) { if (!$('#checkout').hidden) renderCheckout(); load(); } });

  function load() {
    return fetch('/api/events/' + encodeURIComponent(slug), { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then(function (j) {
        data = j; renderEvent(); if ($('#loading').hidden === false) show('event');
        if (!viewed) { viewed = true; var w = j.offer.wave; track('page_view', { wave: w ? w.name : null, price: w ? w.price : null }); }
      })
      .catch(function () { if (!data) show('missing'); });
  }
  load();
  // Prices and waves can change while the page is open (a wave sells out): refresh every minute.
  setInterval(function () { if (!$('#event').hidden) load(); }, 60000);
})();
