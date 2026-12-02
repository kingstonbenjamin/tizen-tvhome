// TV Home page. ES5 on purpose: the 2018 TV's browser engine is old.
// Everything that needs the TV or a token goes through the module's service on
// 127.0.0.1:8197. Opened on a computer without the service, the page shows
// sample data. Remote data is only written with textContent, never as HTML.
(function () {
  'use strict';
  var API = 'http://127.0.0.1:8197';
  var $ = function (id) { return document.getElementById(id); };
  var prefs = load('tvhome.prefs', {});
  var DEFAULTS = { theme: 'night', ha: true, notices: true, feed: true, live: true };
  for (var d in DEFAULTS) if (prefs[d] === undefined) prefs[d] = DEFAULTS[d];
  var recent = load('tvhome.recent', []);
  var preview = false, cfg = {}, cfgVersion = 0;
  var data = { cw: [], next: [], latest: [], ha: null, inputs: null };
  var lastJson = {};

  // --- small helpers --------------------------------------------------------

  function load(k, f) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : f; } catch (e) { return f; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage off */ } }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); return n; }
  function bgUrl(node, u) { if (u) node.style.backgroundImage = 'url("' + String(u).replace(/["\\\n]/g, '') + '")'; }
  function initials(s) { return String(s || '?').replace(/[^A-Za-z0-9஀-௿ ]/g, '').split(' ').filter(Boolean).slice(0, 2).map(function (w) { return w.charAt(0); }).join('').toUpperCase() || '•'; }
  // WHY: skip DOM work when a poll returns the same data as last time
  function changed(k, v) { var j = JSON.stringify(v); if (lastJson[k] === j) return false; lastJson[k] = j; return true; }
  function hue(s) { var h = 0; s = String(s || ''); for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360; return h; }

  function api(path, body) {
    var opts = { method: body ? 'POST' : 'GET', headers: { 'X-TVHome': '1' }, cache: 'no-store' };
    if (body) { opts.body = body; opts.headers['Content-Type'] = 'text/plain'; }
    return fetch(API + path, opts).then(function (res) {
      return res.json().then(function (j) { if (!res.ok) throw new Error(j.error || ('HTTP ' + res.status)); return j; });
    });
  }

  function toast(msg, label, ms) {
    var t = clear($('toast'));
    if (label) t.appendChild(el('b', null, label));
    t.appendChild(document.createTextNode(msg));
    t.className = 'on';
    clearTimeout(toast.h); toast.h = setTimeout(function () { t.className = ''; }, ms || 2600);
  }
  function fail(what) { return function (e) { toast(what + ': ' + e.message); }; }

  // --- clock and the digit field ------------------------------------------

  var lastMin = -1;
  function tick() {
    var n = new Date();
    if (n.getMinutes() === lastMin) return;
    lastMin = n.getMinutes();
    var h = n.getHours(), hm = ((h % 12) || 12) + ':' + pad(n.getMinutes());
    $('hm').textContent = hm;
    $('ampm').textContent = h < 12 ? 'AM' : 'PM';
    digits(hm);
  }

  // A faint grid of digits with the time hidden in it. Drawn once a minute.
  function digits(hm) {
    var cv = $('digits'), g = cv.getContext('2d'), W = cv.width, H = cv.height, step = 46, seed = 7 + lastMin;
    var rgb = prefs.theme === 'day' ? '18,20,26' : '244,245,248';
    function rnd() { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; }
    g.clearRect(0, 0, W, H);
    g.textAlign = 'center'; g.textBaseline = 'middle'; g.font = '300 20px "Helvetica Neue", sans-serif';
    for (var y = 30; y < H; y += step) for (var x = 30; x < W; x += step) {
      g.fillStyle = 'rgba(' + rgb + ',' + (0.04 + rnd() * 0.07).toFixed(3) + ')';
      g.fillText(String(Math.floor(rnd() * 10)), x, y);
    }
    var glyphs = hm.split(''), start = 18 - glyphs.length * 2;
    g.font = '300 54px "Helvetica Neue", sans-serif';
    for (var i = 0; i < glyphs.length; i++) {
      var gx = 30 + step * (start + i * 2), gy = 30 + step * 3;
      g.clearRect(gx - 40, gy - 34, 80, 68);
      g.fillStyle = glyphs[i] === ':' ? 'rgba(255,90,60,.85)' : 'rgba(' + rgb + ',.6)';
      g.fillText(glyphs[i], gx, gy);
    }
  }

  // --- weather: now and the rest of today -----------------------------------

  var WX = { 0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Fog', 51: 'Drizzle', 53: 'Drizzle', 55: 'Drizzle',
    61: 'Rain', 63: 'Rain', 65: 'Heavy rain', 80: 'Showers', 81: 'Showers', 82: 'Heavy showers', 95: 'Thunderstorm', 96: 'Thunderstorm', 99: 'Thunderstorm' };
  function hourLabel(iso) { var h = parseInt(iso.slice(11, 13), 10); return ((h % 12) || 12) + (h < 12 ? ' AM' : ' PM'); }

  function weather() {
    fetch('https://api.open-meteo.com/v1/forecast?latitude=' + encodeURIComponent(cfg.lat || '25.2') + '&longitude=' + encodeURIComponent(cfg.lon || '55.27') +
      '&current=temperature_2m,weather_code&hourly=temperature_2m&forecast_days=2&timezone=auto', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var w = clear($('weather')), cur = j.current, hr = j.hourly;
        w.appendChild(el('b', null, Math.round(cur.temperature_2m) + '° ' + (WX[cur.weather_code] || '')));
        w.appendChild(el('i'));
        var shown = 0;
        for (var i = 0; i < hr.time.length && shown < 5; i++) {
          if (hr.time[i] <= cur.time) continue;
          w.appendChild(el('em', null, hourLabel(hr.time[i]) + ' ' + Math.round(hr.temperature_2m[i]) + '°'));
          shown++;
        }
      })
      .catch(function () { $('weather').textContent = cfg.city || ''; });
  }

  // --- data -----------------------------------------------------------------

  var SAMPLE = {
    cw: [{ key: 's1', source: 'Netflix', title: 'The Long Harbour', sub: 'Season 2 · Episode 4', pct: 62, left: 38, action: 'open' },
      { key: 's2', source: 'Jellyfin', title: 'Paper Moons', sub: '2024', pct: 35, left: 72, action: 'play', forget: true },
      { key: 's3', source: 'Prime Video', title: 'Signal North', sub: 'Season 1 · Episode 8', pct: 18, left: 44, action: 'open' }],
    latest: [{ key: 's4', source: 'Jellyfin', title: 'Vaanam', sub: '2011', action: 'play' }, { key: 's5', source: 'Jellyfin', title: 'Blue Hour', sub: '2024', action: 'play' }],
    ha: { values: [{ label: 'Humidity', value: '51', unit: '%' }, { label: 'AC today', value: '1.1', unit: 'h' }],
      control: { name: 'Guest room', on: true, mode: 'cool', target: 24, now: 23.5, min: 16, max: 30, step: 1 }, notice: null },
    inputs: [{ name: 'HDMI 1', connected: true }, { name: 'HDMI 2', connected: false }, { name: 'HDMI 3', connected: false }]
  };

  function loadMedia(force) {
    if (preview) { data.cw = SAMPLE.cw; data.latest = SAMPLE.latest; return rebuild(); }
    api('/media' + (force ? '?force=1' : '')).then(function (m) { data.cw = m.cw; data.next = m.next; data.latest = m.latest; rebuild(); }).catch(function () { /* next poll */ });
  }

  var seenNotice = load('tvhome.notice', '');
  function loadHa() {
    if (!prefs.ha) { data.ha = null; guestLine(); return rebuild(); }
    if (preview) { data.ha = SAMPLE.ha; guestLine(); return rebuild(); }
    api('/ha').then(function (h) {
      data.ha = h; guestLine(); rebuild();
      if (prefs.notices && h.notice && h.notice.at !== seenNotice) {
        if (seenNotice) toast(h.notice.text, 'HOME ASSISTANT', 9000);
        seenNotice = h.notice.at; save('tvhome.notice', seenNotice);
      }
    }).catch(function () { data.ha = null; guestLine(); });
  }

  function guestLine() {
    var g = clear($('guestline')), h = data.ha;
    if (!h || (!h.control && !h.values.length)) return;
    var c = h.control;
    if (c) { g.appendChild(document.createTextNode(c.name + ' ')); if (c.now != null) g.appendChild(el('b', null, c.now + '°')); }
    h.values.slice(0, 3).forEach(function (v) { g.appendChild(document.createTextNode(' · ' + v.value + (v.unit === '%' ? '%' : v.unit ? ' ' + v.unit : ''))); });
    if (c) g.appendChild(document.createTextNode(' · AC ' + (c.on ? c.mode + (c.target != null ? ' to ' + c.target + '°' : '') : 'off')));
  }

  function loadInputs() {
    if (preview) { data.inputs = SAMPLE.inputs; return rebuild(); }
    api('/inputs').then(function (i) { data.inputs = i; rebuild(); }).catch(function () { data.inputs = null; });
  }

  // --- shelves --------------------------------------------------------------

  var APPS = [{ app: 'youtube', title: 'YouTube', mark: '▶ YouTube' }, { app: 'netflix', title: 'Netflix', mark: 'N' }, { app: 'prime', title: 'Prime Video', mark: 'prime' }];
  var MOVIE_CATS = [
    { cat: 'live:tam:Movies', title: 'Tamil movie channels', sub: 'Live · Tamil' },
    { cat: 'live:eng:Movies', title: 'English movie channels', sub: 'Live · English' },
    { cat: 'live:eng:Classic', title: 'Classic channels', sub: 'Live · English' },
    { cat: 'live:eng:Series', title: 'Series channels', sub: 'Live · English' },
    { cat: 'archive', title: 'Free classics', sub: 'On demand · English' }
  ];
  var JF_CATS = [
    { cat: 'tamil', title: 'Tamil Movies', sub: 'Jellyfin library' },
    { cat: 'english', title: 'English Movies', sub: 'Jellyfin library' },
    { cat: 'hindi', title: 'Hindi Movies', sub: 'Jellyfin library' },
    { cat: 'shows', title: 'Shows', sub: 'Jellyfin library' }
  ];
  var shelves = [], t = 0, c = 0, mem = {}, current = null, editing = null;

  function buildShelves() {
    var out = [];
    var cw = data.cw.concat(data.next).map(function (x) { var y = {}; for (var k in x) y[k] = x[k]; y.type = 'card'; y.shelf = 'Continue'; return y; });
    if (cw.length) out.push({ id: 'cw', name: 'CONTINUE', items: cw });
    var apps = APPS.map(function (a) { return { type: 'app', app: a.app, title: a.title, mark: a.mark, key: 'app:' + a.app }; });
    apps.push({ type: 'sep' });
    (data.inputs || [{ name: 'HDMI 1', connected: null }, { name: 'HDMI 2', connected: null }, { name: 'HDMI 3', connected: null }]).forEach(function (i) {
      apps.push({ type: 'input', title: i.name, connected: i.connected, key: 'in:' + i.name });
    });
    apps.push({ type: 'sep' });
    apps.push({ type: 'settings', title: 'Settings', mark: '⚙', key: 'settings' });
    out.push({ id: 'apps', name: 'APPS', items: apps });
    if (prefs.live) {
      var lv = recent.map(function (r) { return { type: 'recent', title: r.title, sub: r.sub, logo: r.logo, url: r.url, lang: r.lang, key: 'r:' + r.url }; });
      lv.push({ type: 'guide', mode: 'live', title: 'All channels', sub: 'Tamil · English', key: 'g:live' });
      out.push({ id: 'live', name: 'LIVE TV', items: lv });
      out.push({ id: 'movies', name: 'MOVIES', items: MOVIE_CATS.map(function (m) { return { type: 'guide', mode: 'movies', cat: m.cat, title: m.title, sub: m.sub, key: 'g:' + m.cat }; }) });
    }
    if (data.latest.length || cfg.jfUrl) {
      var jf = data.latest.map(function (x) { var y = {}; for (var k in x) y[k] = x[k]; y.type = 'card'; y.shelf = 'New on Jellyfin'; return y; });
      if (jf.length) jf.push({ type: 'sep' });
      JF_CATS.forEach(function (m) { jf.push({ type: 'guide', mode: 'jellyfin', cat: m.cat, title: m.title, sub: m.sub, key: 'g:jf:' + m.cat }); });
      out.push({ id: 'jellyfin', name: 'JELLYFIN', items: jf });
    }
    var h = data.ha;
    if (prefs.ha && h && (h.control || h.values.length)) {
      var home = [];
      if (h.control) {
        home.push({ type: 'power', title: h.control.on ? 'AC on' : 'AC off', sub: h.control.name, on: h.control.on, key: 'ha:power' });
        if (h.control.target != null) home.push({ type: 'setpoint', title: h.control.target + '°', sub: 'Set point', key: 'ha:set' });
        if (h.control.now != null) home.push({ type: 'reading', title: h.control.now + '°', sub: 'Room now', key: 'ha:now' });
      }
      h.values.forEach(function (v, i) { home.push({ type: 'reading', title: v.value + (v.unit === '%' ? '%' : v.unit ? ' ' + v.unit : ''), sub: v.label, key: 'ha:v' + i }); });
      out.push({ id: 'home', name: 'HOME', items: home });
    }
    return out;
  }

  function focusables() { return shelves[t] ? shelves[t].items.filter(function (i) { return i.type !== 'sep'; }) : []; }

  function rebuild() {
    var next = buildShelves();
    if (!changed('shelves', next) && shelves.length) return;
    var curShelf = shelves[t] && shelves[t].id, curKey = focusables()[c] && focusables()[c].key;
    shelves = next;
    var ti = 0;
    for (var i = 0; i < shelves.length; i++) if (shelves[i].id === curShelf) ti = i;
    t = ti;
    var f = focusables(), ci = 0;
    for (var j = 0; j < f.length; j++) if (f[j].key === curKey) ci = j;
    c = curShelf ? Math.min(ci || c, f.length - 1) : 0;
    renderShelf();
  }

  function tileFor(it) {
    var d, clip;
    if (it.type === 'sep') return el('div', 'sep');
    if (it.type === 'app' || it.type === 'settings') {
      d = el('div', 'tile app'); clip = el('div', 'clip', it.mark); d.appendChild(clip); d.appendChild(el('div', 'under', it.title)); return d;
    }
    if (it.type === 'input') {
      d = el('div', 'tile inp'); clip = el('div', 'clip'); clip.appendChild(el('b', null, it.title));
      clip.appendChild(el('span', it.connected ? 'on' : '', it.connected === true ? 'CONNECTED' : it.connected === false ? 'FREE' : 'INPUT'));
      d.appendChild(clip); return d;
    }
    if (it.type === 'recent' || it.live) return channelTile(it);
    if (it.type === 'guide') {
      d = el('div', 'tile cat-tile'); clip = el('div', 'clip'); clip.appendChild(el('i')); clip.appendChild(el('b', null, it.title)); clip.appendChild(el('span', null, it.sub)); d.appendChild(clip); return d;
    }
    if (it.type === 'power' || it.type === 'setpoint' || it.type === 'reading') {
      d = el('div', 'tile ctl' + (it.type === 'power' && it.on ? ' hot' : '')); clip = el('div', 'clip');
      clip.appendChild(el('b', null, it.title)); clip.appendChild(el('span', null, it.sub)); d.appendChild(clip);
      if (it.type === 'setpoint') d.appendChild(el('em', null, '◀▶'));
      return d;
    }
    d = el('div', 'tile'); clip = el('div', 'clip');
    bgUrl(clip, it.img || it.poster);
    if (!it.img && !it.poster) clip.style.backgroundColor = 'hsl(' + hue(it.title) + ',35%,26%)';
    if (it.source) clip.appendChild(el('span', 'sub', it.source));
    clip.appendChild(el('div', 'lbl', it.title));
    if (it.pct) { var b = el('div', 'bar'); b.style.width = it.pct + '%'; clip.appendChild(b); }
    d.appendChild(clip);
    return d;
  }

  function channelTile(it) {
    var d = el('div', 'tile'), clip = el('div', 'clip'), lg = el('div', 'logo');
    if (it.logo) bgUrl(lg, it.logo); else lg.textContent = initials(it.title);
    clip.appendChild(lg);
    clip.appendChild(el('span', 'chtag live', 'LIVE' + (it.res ? ' · ' + it.res : '')));
    clip.appendChild(el('div', 'chname', it.title));
    clip.appendChild(el('div', 'chsub', it.sub || ''));
    d.appendChild(clip);
    return d;
  }

  function renderShelf() {
    var tabs = clear($('tabs'));
    shelves.forEach(function (s, i) { tabs.appendChild(el('div', 'tab' + (i === t ? ' on' : ''), s.name)); });
    var track = clear($('track'));
    (shelves[t] ? shelves[t].items : []).forEach(function (it) { var n = tileFor(it); if (it.type !== 'sep') n.setAttribute('data-f', '1'); track.appendChild(n); });
    track.style.transform = ''; shift = 0;
    drawFocus();
  }

  var shift = 0;
  function drawFocus() {
    var tiles = $('track').querySelectorAll('[data-f]');
    if (current) current.className = current.className.replace(/ f\b/g, '');
    current = tiles[c] || null;
    if (current) {
      current.className += ' f';
      var x = current.offsetLeft, w = current.offsetWidth;
      if (x - shift > 1360) shift = x + w - 1700;
      else if (x < shift) shift = Math.max(0, x - 40);
      $('track').style.transform = shift ? 'translate3d(' + (-shift) + 'px,0,0)' : '';
    }
    hero(focusables()[c]);
  }

  // --- hero -------------------------------------------------------------------

  var backdropTimer = null;
  function hint(parts) {
    var h = clear($('hint'));
    for (var i = 0; i < parts.length; i += 2) { h.appendChild(el('b', null, parts[i])); h.appendChild(el('span', null, parts[i + 1])); }
  }

  function hero(it) {
    var kick = '', title = '', meta = '', pct = 0, img = '', keys = [];
    if (!it) { title = 'Welcome'; }
    else if (it.type === 'card') {
      kick = (it.source || '') + ' · ' + it.shelf; title = it.title;
      meta = [it.sub, it.left ? it.left + ' min left' : ''].filter(Boolean).join(' · ');
      pct = it.pct || 0; img = it.backdrop || it.img || it.poster;
      keys = ['OK', it.pct ? 'Resume' : 'Play'];
      if (it.forget) keys.push('HOLD OK', 'Remove from Continue');
    } else if (it.type === 'app') { kick = 'App'; title = it.title; meta = 'Open ' + it.title; keys = ['OK', 'Open']; }
    else if (it.type === 'settings') { kick = 'TV Home'; title = 'Settings'; meta = 'Phone setup · Home Assistant · Live TV · theme'; keys = ['OK', 'Open']; }
    else if (it.type === 'input') { kick = 'Input'; title = it.title; meta = (it.connected === true ? 'Something is connected' : it.connected === false ? 'Nothing connected' : 'Input') + ' · press SOURCE on the remote to switch'; }
    else if (it.type === 'recent') { kick = 'Live · ' + (it.sub || ''); title = it.title; meta = 'Watched recently'; keys = ['OK', 'Watch live']; }
    else if (it.type === 'guide') { kick = it.mode === 'live' ? 'Live TV' : it.mode === 'jellyfin' ? 'Jellyfin' : 'Movies'; title = it.title; meta = it.sub; keys = ['OK', 'Open']; }
    else if (it.type === 'power') { kick = 'Home Assistant · ' + it.sub; title = it.title; meta = data.ha && data.ha.control ? 'Mode ' + data.ha.control.mode : ''; keys = ['OK', it.on ? 'Turn off' : 'Turn on']; }
    else if (it.type === 'setpoint') { kick = 'Home Assistant · ' + (data.ha.control.name); title = (editing != null ? editing : data.ha.control.target) + '°'; meta = 'Set point'; keys = editing != null ? ['◀ ▶', 'Change', 'OK', 'Save', 'BACK', 'Cancel'] : ['OK', 'Change']; }
    else if (it.type === 'reading') { kick = 'Home Assistant'; title = it.title; meta = it.sub; }
    $('kick').textContent = kick;
    $('title').textContent = title;
    $('title').className = 'title' + (title.length > 14 ? ' long' : '');
    $('meta').textContent = meta;
    $('prog').style.display = pct ? 'block' : 'none';
    $('progi').style.width = pct + '%';
    hint(keys);
    var h = hue(title);
    $('bg').style.background = prefs.theme === 'day'
      ? 'radial-gradient(1100px 800px at 78% 30%, hsl(' + h + ',60%,82%), transparent 75%)'
      : 'radial-gradient(1100px 800px at 78% 30%, hsl(' + h + ',45%,26%), transparent 75%)';
    // WHY: wait until focus settles before decoding a large image
    clearTimeout(backdropTimer);
    $('backdrop').className = '';
    if (img) backdropTimer = setTimeout(function () { var b = $('backdrop'); bgUrl(b, img); b.className = 'on'; }, 280);
  }

  // --- actions on the home screen -------------------------------------------

  function select() {
    var it = focusables()[c];
    if (!it) return;
    if (it.type === 'setpoint') {
      if (editing == null) { editing = data.ha.control.target; return hero(it); }
      var v = editing; editing = null; hero(it);
      if (preview) return toast('Preview: would set ' + v + '°');
      return api('/ha/action?do=temp&value=' + v).then(function () { toast('Set to ' + v + '°'); setTimeout(loadHa, 1500); }).catch(fail('Could not set'));
    }
    if (it.type === 'guide') return openBrowse(it.mode, it.cat);
    if (it.type === 'settings') return openOverlay('settings');
    if (it.type === 'input') return toast('Press SOURCE on the remote to switch inputs');
    if (it.type === 'reading') return;
    if (preview) return toast('Preview: on the TV this opens ' + it.title);
    if (it.type === 'app') return api('/launch?app=' + it.app).catch(fail('Could not open ' + it.title));
    if (it.type === 'power') return api('/ha/action?do=' + (it.on ? 'off' : 'on')).then(function () { setTimeout(loadHa, 1500); }).catch(fail('Could not switch the AC'));
    if (it.type === 'recent') {
      return api('/live/find?lang=' + it.lang + '&url=' + encodeURIComponent(it.url)).then(function (card) { play(card, [card], 0); }).catch(fail('Channel unavailable'));
    }
    if (it.type === 'card') {
      if (it.action === 'open') return api('/open?key=' + encodeURIComponent(it.key)).catch(function (e) { toast('Could not open: ' + e.message); loadMedia(true); });
      if (it.action === 'browse') return openBrowse('series', 'series:' + it.key, it.title);
      return play(it, [it], 0);
    }
  }

  function longPress() {
    var it = focusables()[c];
    if (!it || it.type !== 'card' || !it.forget) return select();
    $('menutitle').textContent = it.title;
    menuFor = it;
    openOverlay('menu');
  }

  // --- channel guide and browse -------------------------------------------

  var B = null;

  function openBrowse(mode, catId, label) {
    B = { mode: mode, cats: [], ci: 0, sel: -1, items: [], area: 'grid', gi: 0, top: 0, total: 0, done: true, poll: null, req: 0 };
    $('btitle').textContent = mode === 'live' ? 'Live TV' : mode === 'movies' ? 'Movies' : mode === 'jellyfin' ? 'Jellyfin' : label || 'Episodes';
    $('bsub').textContent = mode === 'live' ? 'Free Tamil & English channels · only channels that answer' : mode === 'movies' ? 'Movie channels and free classics' : mode === 'jellyfin' ? 'Your library on the NAS' : '';
    clear($('bkeys'));
    [['OK', 'Watch'], ['◀', 'Categories'], ['BACK', 'Home']].forEach(function (k) { $('bkeys').appendChild(el('b', null, k[0])); $('bkeys').appendChild(document.createTextNode(k[1])); });
    openOverlay('browse');
    if (mode === 'series') { B.cats = [{ id: catId, name: label || 'Episodes', count: '' }]; renderCats(); return pickCat(0); }
    if (mode === 'movies' || mode === 'jellyfin') {
      B.cats = (mode === 'movies' ? MOVIE_CATS : JF_CATS).map(function (m) { return { id: m.cat, name: m.title, count: '' }; });
      renderCats();
      return pickCat(Math.max(0, indexOfCat(catId)));
    }
    B.cats = [{ id: 'recent', name: 'Recent', count: recent.length }];
    renderCats(); pickCat(0);
    if (preview) {
      B.cats = B.cats.concat([{ sec: 'TAMIL' }, { id: 'live:tam:*', name: 'All Tamil', count: 81 }, { id: 'live:tam:News', name: 'News', count: 15 }, { sec: 'ENGLISH' }, { id: 'live:eng:News', name: 'News', count: 120 }]);
      return renderCats();
    }
    api('/live/categories').then(function (cats) {
      if (!B || B.mode !== 'live') return;
      var lang = '';
      cats.forEach(function (k) {
        if (k.lang !== lang) { lang = k.lang; B.cats.push({ sec: lang.toUpperCase() }); }
        B.cats.push({ id: 'live:' + k.id, name: k.name, count: k.count });
      });
      renderCats();
    }).catch(fail('Channel list unavailable'));
  }

  function indexOfCat(id) { for (var i = 0; i < B.cats.length; i++) if (B.cats[i].id === id) return i; return -1; }

  function renderCats() {
    var box = clear($('cats')), inner = el('div', 'in');
    B.cats.forEach(function (k, i) {
      if (k.sec) return inner.appendChild(el('div', 'cat sec', k.sec));
      var row = el('div', 'cat' + (i === B.sel ? ' sel' : '') + (B.area === 'cats' && i === B.ci ? ' f' : ''));
      row.appendChild(el('span', null, k.name)); row.appendChild(el('span', null, k.count === '' ? '' : String(k.count)));
      inner.appendChild(row);
    });
    box.appendChild(inner);
    var y = Math.max(0, B.ci * 52 - 600);
    inner.style.transform = y ? 'translateY(' + (-y) + 'px)' : '';
  }

  var SAMPLE_CH = ['Kaveri News', 'Chennai Live', 'Marina Music', 'World Desk', 'Thamizh Kids', 'Global Now', 'Wild Planet', 'Retro Movies', 'Kids Planet', 'Docu Channel'];

  function pickCat(i) {
    if (!B.cats[i] || B.cats[i].sec) return;
    B.sel = i; B.ci = i; B.items = []; B.gi = 0; B.top = 0; B.done = true;
    clearTimeout(B.poll);
    var req = ++B.req, cat = B.cats[i].id;
    renderCats(); renderGrid();
    if (cat === 'recent') { B.items = recent.map(function (r) { return { type: 'recent', title: r.title, sub: r.sub, logo: r.logo, url: r.url, lang: r.lang, live: true }; }); return renderGrid(); }
    if (preview) { B.items = SAMPLE_CH.map(function (n) { return { key: n, title: n, sub: 'Sample', live: cat.indexOf('live:') === 0, action: 'play' }; }); return renderGrid(); }
    function fetchPage(start) {
      api('/browse?cat=' + encodeURIComponent(cat.indexOf('series:') === 0 ? cat : cat) + '&start=' + start).then(function (r) {
        if (!B || req !== B.req) return;
        if (cat.indexOf('live:') === 0) {
          B.items = r.items; B.done = r.done; B.total = r.total;
          $('bsub').textContent = r.done ? r.items.length + ' of ' + r.total + ' channels answering' : 'Checking channels… ' + r.checked + ' of ' + r.total;
          if (!r.done) B.poll = setTimeout(function () { fetchPage(0); }, 2000);
        } else {
          B.items = B.items.concat(r.items); B.total = r.total;
        }
        renderGrid();
      }).catch(function (e) { if (B && req === B.req) { B.err = e.message; renderGrid(); } });
    }
    B.more = function () { if (cat.indexOf('live:') !== 0 && B.items.length < B.total) fetchPage(B.items.length); };
    fetchPage(0);
  }

  var COLS = 5, CELL_W = 270, CELL_H = 162, ROWS = 5;
  function renderGrid() {
    var g = clear($('grid'));
    if (!B.items.length) {
      g.appendChild(el('div', 'empty', B.err ? 'Could not load: ' + B.err : B.done ? 'Nothing here yet.' : 'Checking which channels answer…'));
      B.err = null;
      // WHY: an empty grid has nothing to focus, so the remote would seem dead
      if (B.area === 'grid') { B.area = 'cats'; B.ci = B.sel; renderCats(); }
      return;
    }
    B.gi = Math.min(B.gi, B.items.length - 1);
    var row = Math.floor(B.gi / COLS);
    if (row < B.top) B.top = row; else if (row >= B.top + ROWS) B.top = row - ROWS + 1;
    for (var i = B.top * COLS; i < Math.min(B.items.length, (B.top + ROWS) * COLS); i++) {
      var it = B.items[i], n = it.live || it.type === 'recent' ? channelTile(it) : tileFor(it);
      n.style.left = ((i % COLS) * CELL_W) + 'px';
      n.style.top = ((Math.floor(i / COLS) - B.top) * CELL_H + 6) + 'px';
      if (B.area === 'grid' && i === B.gi) n.className += ' f';
      g.appendChild(n);
    }
    if (B.more && B.gi > B.items.length - COLS * 2) B.more();
  }

  function browseKey(k) {
    if (B.area === 'cats') {
      if (k === 38 || k === 40) { var i = B.ci + (k === 40 ? 1 : -1); while (B.cats[i] && B.cats[i].sec) i += (k === 40 ? 1 : -1); if (B.cats[i]) { B.ci = i; renderCats(); } }
      else if (k === 13 || k === 39) { if (B.ci !== B.sel) pickCat(B.ci); if (B.items.length) { B.area = 'grid'; renderCats(); renderGrid(); } }
      return;
    }
    if (k === 37) { if (B.gi % COLS === 0) { B.area = 'cats'; B.ci = B.sel; renderCats(); } else B.gi--; }
    else if (k === 39) B.gi = Math.min(B.items.length - 1, B.gi + 1);
    else if (k === 38) B.gi = Math.max(0, B.gi - COLS);
    else if (k === 40) B.gi = Math.min(B.items.length - 1, B.gi + COLS);
    else if (k === 13) {
      var it = B.items[B.gi];
      if (!it) return;
      if (it.action === 'browse') return openBrowse('series', 'series:' + it.key, it.title);
      return play(it, B.items, B.gi);
    }
    renderGrid();
  }

  // --- player ---------------------------------------------------------------

  var P = null;
  var V = function () { return $('video'); };

  function play(item, list, index) {
    if (preview) return toast('Preview: plays on the TV');
    if (item.type === 'recent' && !item.key) {
      return api('/live/find?lang=' + item.lang + '&url=' + encodeURIComponent(item.url)).then(function (card) { play(card, list, index); }).catch(fail('Channel unavailable'));
    }
    stopPlayback(true);
    P = { item: item, list: list, index: index, session: null, started: false };
    openOverlay('player');
    banner(item, 'Loading…');
    api('/play?key=' + encodeURIComponent(item.key)).then(function (r) {
      if (!P || P.item !== item) return;
      P.live = r.live; P.session = r.session || null; P.lang = r.lang; P.url = r.url;
      if (r.title) item.title = r.title;
      banner(item, r.live ? r.sub : '');
      var v = V();
      v.src = r.url;
      if (r.start) v.addEventListener('loadedmetadata', function once() { v.removeEventListener('loadedmetadata', once); try { v.currentTime = r.start; } catch (e) { /* seek later */ } });
      v.play();
      P.watchdog = setTimeout(function () { if (P && !P.started) playFailed(); }, 15000);
      if (P.session) P.report = setInterval(function () { report('progress'); }, 30000);
    }).catch(function (e) { playFailed(e.message); });
  }

  function banner(item, sub) {
    $('ptitle').textContent = item.title || '';
    $('psub').textContent = sub || item.sub || '';
    var lg = clear($('plogo')); lg.style.backgroundImage = '';
    if (item.logo) bgUrl(lg, item.logo); else lg.textContent = initials(item.title);
    var keys = clear($('pkeys'));
    var parts = P && P.live === false ? [['OK', 'Pause'], ['◀ ▶', 'Seek'], ['BACK', 'Stop']] : [['▲▼', 'Channel'], ['BACK', 'Home']];
    parts.forEach(function (p) { keys.appendChild(el('b', null, p[0])); keys.appendChild(document.createTextNode(p[1])); });
    $('pbar').style.display = P && P.live === false ? 'block' : 'none';
    $('pmsg').textContent = '';
    showBanner();
  }

  function showBanner() {
    $('banner').className = 'banner';
    clearTimeout(showBanner.h);
    showBanner.h = setTimeout(function () { if (P && P.started) $('banner').className = 'banner hide'; }, 4000);
  }

  function playFailed(msg) {
    if (!P) return;
    if (P.live !== false && P.item.key) {
      api('/dead?key=' + encodeURIComponent(P.item.key)).catch(function () {});
      recent = recent.filter(function (r) { return r.url !== P.url; }); save('tvhome.recent', recent);
    }
    $('pmsg').textContent = P.live === false ? 'Could not play this. ' + (msg || '') : "This channel isn't available right now. Press ▲ or ▼ for another.";
    showBanner();
  }

  function report(event) {
    if (!P || !P.session) return;
    var v = V();
    api('/report?key=' + encodeURIComponent(P.session) + '&event=' + event + '&pos=' + Math.floor(v.currentTime || 0) + '&paused=' + (v.paused ? 1 : 0)).catch(function () {});
  }

  function stopPlayback(keepOverlay) {
    if (!P) return;
    report('stop');
    clearTimeout(P.watchdog); clearInterval(P.report);
    var v = V();
    try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) { /* already stopped */ }
    P = null;
    if (!keepOverlay) { closeOverlay(); loadMedia(true); }
  }

  function surf(dir) {
    if (!P || !P.list || P.list.length < 2) return;
    var i = (P.index + dir + P.list.length) % P.list.length;
    var list = P.list;
    play(list[i], list, i);
  }

  function playerKey(k) {
    showBanner();
    var v = V();
    if (k === 10009 || k === 27 || k === 8 || k === 413) return stopPlayback();
    if (P && P.live === false) {
      if (k === 13 || k === 10252 || k === 415 || k === 19) { if (v.paused) v.play(); else v.pause(); }
      else if (k === 37 || k === 412) v.currentTime = Math.max(0, v.currentTime - 10);
      else if (k === 39 || k === 417) v.currentTime = v.currentTime + 30;
      return;
    }
    if (k === 38 || k === 427) surf(-1);
    else if (k === 40 || k === 428) surf(1);
  }

  (function wireVideo() {
    var v = V();
    v.addEventListener('playing', function () {
      if (!P) return;
      P.started = true; clearTimeout(P.watchdog); $('pmsg').textContent = '';
      showBanner();
      if (P.live !== false && P.url) {
        var it = P.item;
        recent = [{ title: it.title, sub: it.sub, logo: it.logo || '', url: P.url, lang: P.lang }].concat(recent.filter(function (r) { return r.url !== P.url; })).slice(0, 8);
        save('tvhome.recent', recent);
      }
    });
    v.addEventListener('error', function () { if (P) playFailed(); });
    v.addEventListener('timeupdate', function () { if (P && P.live === false && v.duration) $('pbari').style.width = (v.currentTime / v.duration * 100) + '%'; });
    v.addEventListener('ended', function () { stopPlayback(); });
  })();

  // --- overlays: settings, menu -------------------------------------------

  var overlay = null, sw = 0, menuFor = null;

  function openOverlay(id) {
    ['browse', 'player', 'settings', 'menu'].forEach(function (o) { $(o).className = $(o).className.replace(/ on\b/g, ''); });
    overlay = id; sw = 0;
    $(id).className += ' on';
    if (id === 'settings') { paintSwitches(); diag(); }
    if (id === 'menu') paintMenu();
  }

  function closeOverlay() {
    if (overlay) $(overlay).className = $(overlay).className.replace(/ on\b/g, '');
    if (overlay === 'browse' && B) { clearTimeout(B.poll); B = null; }
    overlay = null;
    rebuild(); drawFocus();
  }

  function paintSwitches() {
    $('v-ha').textContent = prefs.ha ? 'On' : 'Off';
    $('v-notices').textContent = prefs.notices ? 'On' : 'Off';
    $('v-feed').textContent = prefs.feed ? 'On' : 'Off';
    $('v-live').textContent = prefs.live ? 'On' : 'Off';
    $('v-theme').textContent = prefs.theme === 'day' ? 'Day' : 'Night';
    var b = $('switches').children;
    for (var i = 0; i < b.length; i++) b[i].className = i === sw ? 'f' : '';
  }

  function diag() {
    var screen = 'Screen ' + window.innerWidth + '×' + window.innerHeight + (window.devicePixelRatio && window.devicePixelRatio !== 1 ? ' @' + window.devicePixelRatio + 'x' : '');
    $('diag').textContent = screen;
    if (preview) return;
    api('/diag').then(function (d) {
      var feed = Object.keys(d.feed).map(function (k) { return k.split(' ')[0] + ': ' + d.feed[k]; }).join(' · ');
      $('diag').textContent = screen + ' · Samsung feed ' + (feed || 'not asked yet');
    }).catch(function () {});
  }

  function paintMenu() { var b = $('menubtns').children; for (var i = 0; i < b.length; i++) b[i].className = i === sw ? 'f' : ''; }

  function syncSwitches() { if (!preview) api('/switches?feed=' + (prefs.feed ? 1 : 0) + '&ha=' + (prefs.ha ? 1 : 0)).then(function () { loadMedia(true); loadHa(); }).catch(function () {}); }

  function settingsKey(k) {
    var b = $('switches').children;
    if (k === 37) sw = Math.max(0, sw - 1);
    else if (k === 39) sw = Math.min(b.length - 1, sw + 1);
    else if (k === 13) {
      var act = b[sw].getAttribute('data-act'), key = b[sw].getAttribute('data-key');
      if (act === 'close') return closeOverlay();
      if (act === 'theme') { prefs.theme = prefs.theme === 'day' ? 'night' : 'day'; document.body.className = prefs.theme; lastMin = -1; tick(); }
      if (act === 'toggle') { prefs[key] = !prefs[key]; if (key === 'ha' || key === 'feed') syncSwitches(); if (key === 'ha') loadHa(); }
      save('tvhome.prefs', prefs);
    }
    paintSwitches();
  }

  function menuKey(k) {
    var b = $('menubtns').children;
    if (k === 37) sw = 0; else if (k === 39) sw = 1;
    else if (k === 13) {
      var act = b[sw].getAttribute('data-act'), it = menuFor;
      closeOverlay();
      if (act === 'forget' && it) {
        if (preview) return toast('Preview: would remove ' + it.title);
        return api('/forget?key=' + encodeURIComponent(it.key)).then(function () { toast('Removed from Continue watching'); loadMedia(true); }).catch(fail('Could not remove'));
      }
      return;
    }
    paintMenu();
  }

  // --- the remote -----------------------------------------------------------

  function homeKey(k) {
    if (editing != null) {
      var ctl = data.ha.control;
      if (k === 37) editing = Math.max(ctl.min, editing - ctl.step);
      else if (k === 39) editing = Math.min(ctl.max, editing + ctl.step);
      else if (k === 10009 || k === 27 || k === 8) editing = null;
      else if (k === 13) return select();
      return hero(focusables()[c]);
    }
    if (k === 37) c = Math.max(0, c - 1);
    else if (k === 39) c = Math.min(focusables().length - 1, c + 1);
    else if (k === 38 || k === 40) {
      if (!shelves.length) return;
      mem[shelves[t].id] = c;
      t = (t + (k === 40 ? 1 : -1) + shelves.length) % shelves.length;
      c = Math.min(mem[shelves[t].id] || 0, focusables().length - 1);
      return renderShelf();
    }
    else if (k === 10009 || k === 27 || k === 8) { t = 0; c = 0; return renderShelf(); }
    else return;
    drawFocus();
  }

  var enterDown = false, longTimer = null, longFired = false;
  document.addEventListener('keydown', function (e) {
    var k = e.keyCode;
    if (k === 83 && !overlay) { openOverlay('settings'); return e.preventDefault(); } // S on a keyboard; on the remote it's the Settings tile in APPS
    if (k === 13 && !overlay && editing == null) {
      // WHY: press-and-hold OK opens "remove"; a short press acts on key up
      if (!enterDown) { enterDown = true; longFired = false; longTimer = setTimeout(function () { longFired = true; longPress(); }, 650); }
      return e.preventDefault();
    }
    if (overlay === 'player') playerKey(k);
    else if (overlay === 'browse') { if (k === 10009 || k === 27 || k === 8) closeOverlay(); else browseKey(k); }
    else if (overlay === 'settings') { if (k === 10009 || k === 27 || k === 8) closeOverlay(); else settingsKey(k); }
    else if (overlay === 'menu') { if (k === 10009 || k === 27 || k === 8) closeOverlay(); else menuKey(k); }
    else homeKey(k);
    if ([37, 38, 39, 40, 13, 8, 27, 10009].indexOf(k) >= 0) e.preventDefault();
  });
  document.addEventListener('keyup', function (e) {
    if (e.keyCode !== 13 || !enterDown) return;
    enterDown = false; clearTimeout(longTimer);
    if (!longFired) select();
  });

  // --- start-up and config sync ---------------------------------------------

  function applyConfig(s) { cfg = s.config || {}; cfgVersion = s.version || 0; weather(); loadHa(); loadMedia(true); loadInputs(); }

  function pollConfig() {
    api('/config').then(function (j) {
      if (j.version > cfgVersion) { save('tvhome.config', j); applyConfig(j); toast('Settings received from your phone'); }
    }).catch(function () { /* service restarting */ });
  }

  function every(ms, fn) { setInterval(function () { if (!document.hidden && overlay !== 'player') fn(); }, ms); }

  function start() {
    var stored = load('tvhome.config', null) || { version: 0, config: {} };
    api('/ping').then(function (info) {
      $('phone').textContent = info.ip ? 'http://' + info.ip + ':' + info.port + '/setup' : 'TV address not found';
      $('code').textContent = info.code.slice(0, 3) + ' ' + info.code.slice(3);
      var restore = stored.version > info.version ? api('/config', JSON.stringify(stored)) : Promise.resolve();
      return restore.then(function () { return api('/switches?feed=' + (prefs.feed ? 1 : 0) + '&ha=' + (prefs.ha ? 1 : 0)); }).then(function () {
        applyConfig(stored.version >= info.version ? stored : { version: 0, config: {} });
        pollConfig();
        every(5000, pollConfig);
      });
    }).catch(function () {
      if (location.port === '8081') {
        // On the TV: the service should be there; sample data would only mislead.
        $('kick').textContent = 'TV Home';
        $('title').textContent = 'Starting up';
        $('meta').textContent = "The launcher's service isn't answering. If this stays, unplug the TV for 15 seconds and open Home again.";
        return setTimeout(start, 5000);
      }
      preview = true;
      $('mode').textContent = 'PREVIEW · SAMPLE DATA · PRESS S FOR SETTINGS';
      $('phone').textContent = 'shown on the TV';
      applyConfig(stored);
    });
    if (start.once) return; // retries must not stack up the timers below
    start.once = true;
    every(60000, loadHa);
    every(120000, function () { loadMedia(false); });
    every(60000, loadInputs);
    every(1800000, weather);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) { lastMin = -1; tick(); loadHa(); loadMedia(true); } });
  }

  // WHY: on a computer the window is not 1920x1080, so scale the stage to fit
  function fit() {
    var s = Math.min(window.innerWidth / 1920, window.innerHeight / 1080), tf = s !== 1 ? 'scale(' + s + ')' : '';
    $('stage').style.transform = tf;
    $('playerui').style.transform = tf;
  }
  window.addEventListener('resize', fit);

  document.body.className = prefs.theme;
  fit(); tick(); setInterval(tick, 5000); rebuild(); start();
})();
