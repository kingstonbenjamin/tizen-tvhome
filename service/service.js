// TV Home service (TizenBrew "serviceFile").
// TizenBrew evaluates this file on the TV with an old Node (4.x) inside a vm that
// has the `tizen` object. The page (served by TizenBrew on 127.0.0.1:8081) has no
// `tizen`, so it calls this service for everything that needs the TV or a
// token: apps, Samsung's Continue Watching feed, Home Assistant, Jellyfin,
// live TV lists and stream checks. ES5 only, built-in modules only.
//
// Security:
// - Everything except the phone setup page answers 127.0.0.1 only, and only
//   requests with the X-TVHome header (browsers allow that header only from
//   the launcher page, after a CORS preflight).
// - The page never sends URLs or payloads to open: it sends a key, and this
//   service looks up what that key stands for from data it fetched itself.
// - Home Assistant actions are limited to the one entity set as "control".
// - The phone setup page needs the 6-digit code shown on the TV; 5 wrong codes
//   lock saving until the service restarts. Tokens are never sent back out.
// - Every outgoing request has a timeout and a response size cap.

var http = require('http');
var https = require('https');
var url = require('url');
var qs = require('querystring');
var os = require('os');

var PORT = 8197; // TizenBrew uses 8081, TizenTube 8085/8095
var PAGE_ORIGINS = ['http://127.0.0.1:8081'];
// WHY: lets the page be tried on a computer against this service; never set on the TV
if (typeof process !== 'undefined' && process.env && process.env.TVHOME_DEV_ORIGIN) PAGE_ORIGINS.push(process.env.TVHOME_DEV_ORIGIN);
var MAX_BODY = 32768;
var MAX_RESPONSE = 3000000;
var CODE = String(Math.floor(100000 + Math.random() * 900000));
var badCodes = 0;
var config = {};
var configVersion = 0;
var targets = {}; // key -> what it stands for; see remember()
var targetCount = 0;

// Store IDs key Samsung's feed; app IDs are what we launch. 2018-era TVs carry
// older store IDs, so each app lists both.
var APPS = {
  // The built-in apps come first: the store copies on a 2018 TV are older and
  // either aren't signed in (YouTube) or crash (Netflix).
  youtube: { name: 'YouTube', ids: ['com.samsung.tv.cobalt-yt', '9Ur5IzDKqV.TizenYouTube'], store: ['111299001912'] },
  netflix: { name: 'Netflix', ids: ['org.tizen.netflix-app', 'RN1MCdNq8t.Netflix'], store: ['3201907018807', '11101200001'] },
  prime: { name: 'Prime Video', ids: ['evKhCgZelL.AmazonIgnitionLauncher2', 'org.tizen.primevideo'], store: ['3201512006785', '3201910019365'] }
};
var FEED = 'http://127.0.0.1:9013/?module=EBHelper&func=GetItems';
var PLAYLISTS = { tam: 'https://raw.githubusercontent.com/iptv-org/iptv/gh-pages/languages/tam.m3u', eng: 'https://raw.githubusercontent.com/iptv-org/iptv/gh-pages/languages/eng.m3u' };
var LANG_NAME = { tam: 'Tamil', eng: 'English' };

// --- helpers ----------------------------------------------------------------

function rand() { return Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10); }

function remember(value) {
  // Keys are random and the map is capped, so stale keys simply expire.
  if (++targetCount > 20000) { targets = {}; targetCount = 1; }
  var key = rand();
  targets[key] = value;
  return key;
}

var BASE_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

function send(res, status, body, origin) {
  var h = { 'Content-Type': 'application/json; charset=utf-8' };
  for (var k in BASE_HEADERS) h[k] = BASE_HEADERS[k];
  if (origin) h['Access-Control-Allow-Origin'] = origin;
  res.writeHead(status, h);
  res.end(JSON.stringify(body));
}

function sendHtml(res, status, html) {
  var h = { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" };
  for (var k in BASE_HEADERS) h[k] = BASE_HEADERS[k];
  res.writeHead(status, h);
  res.end(html);
}

function isLocal(req) {
  var a = (req.socket && req.socket.remoteAddress) || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function lanIp() {
  var ifs = os.networkInterfaces();
  for (var name in ifs) for (var i = 0; i < ifs[name].length; i++) {
    var a = ifs[name][i];
    if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return null;
}

function str(v, max) { return typeof v === 'string' ? v.slice(0, max) : ''; }
function num(v) { v = typeof v === 'string' ? parseFloat(v) : v; return typeof v === 'number' && isFinite(v) && v >= 0 ? v : 0; }
function webUrl(v) { return typeof v === 'string' && /^https?:\/\/[^\s"'<>\\]+$/i.test(v) && v.length < 2000 ? v : ''; }
function baseUrl(v) { v = String(v || '').replace(/\s+/g, '').replace(/\/+$/, ''); return /^https?:\/\/[A-Za-z0-9.\-:\[\]]+$/.test(v) ? v : ''; }
function isId(v) { return /^[0-9a-fA-F-]{32,36}$/.test(String(v || '')); }

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function readBody(req, cb) {
  var d = '', over = false;
  req.on('data', function (c) { if (over) return; d += c; if (d.length > MAX_BODY) { over = true; req.destroy(); } });
  req.on('end', function () { if (!over) cb(d); });
}

// GET/POST with timeout, redirect following and a size cap. raw=true returns text.
// insecure=true skips certificate checks: only for public, credential-free data
// (channel lists, stream checks, Internet Archive), because the TV's 2018 Node
// doesn't trust today's certificate authorities.
function request(method, target, headers, body, cb, opts) {
  opts = opts || {};
  var done = false, redirects = opts.redirects || 0;
  function finish(err, data, status) { if (!done) { done = true; cb(err, data, status); } }
  var u = url.parse(target);
  var mod = u.protocol === 'https:' ? https : http;
  var h = { 'User-Agent': 'Mozilla/5.0 (SMART-TV; Tizen 4.0) TVHome' };
  for (var k in (headers || {})) h[k] = headers[k];
  var payload = body == null ? null : JSON.stringify(body);
  if (payload) { h['Content-Type'] = 'application/json'; h['Content-Length'] = Buffer.byteLength(payload); }
  var r = mod.request({ hostname: u.hostname, port: u.port, path: u.path, method: method, headers: h, rejectUnauthorized: !opts.insecure }, function (res) {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 4) {
      res.resume(); done = true;
      return request(method, url.resolve(target, res.headers.location), headers, body, cb, { raw: opts.raw, peek: opts.peek, timeout: opts.timeout, insecure: opts.insecure, redirects: redirects + 1 });
    }
    var d = '';
    res.setEncoding('utf8');
    res.on('data', function (c) {
      d += c;
      if (opts.peek && d.length >= opts.peek) { r.abort(); return finish(null, d, res.statusCode); }
      if (d.length > MAX_RESPONSE) { r.abort(); finish(new Error('response too large')); }
    });
    res.on('end', function () {
      if (res.statusCode >= 400) return finish(new Error('HTTP ' + res.statusCode), null, res.statusCode);
      if (opts.raw) return finish(null, d, res.statusCode);
      if (!d) return finish(null, null, res.statusCode);
      try { finish(null, JSON.parse(d), res.statusCode); } catch (e) { finish(new Error('bad JSON')); }
    });
  });
  r.on('error', function (e) { finish(e); });
  r.setTimeout(opts.timeout || 7000, function () { r.abort(); finish(new Error('timeout')); });
  if (payload) r.write(payload);
  r.end();
}

function getJson(target, headers, cb) { request('GET', target, headers, null, cb); }

// Runs fn(item, done) for every item, at most `limit` at a time, then all(results).
function pool(items, limit, fn, all) {
  var out = [], next = 0, running = 0, finished = 0;
  if (!items.length) return all(out);
  function launch() {
    while (running < limit && next < items.length) {
      (function (i) {
        running++;
        fn(items[i], function (v) { out[i] = v; running--; finished++; if (finished === items.length) all(out); else launch(); });
      })(next++);
    }
  }
  launch();
}

function hasTizen() { return typeof tizen !== 'undefined' && tizen && tizen.application; }

// --- Home Assistant ---------------------------------------------------------

var haCache = null, haAt = 0;

function haHeaders() { return { Authorization: 'Bearer ' + config.haToken }; }
function round1(v) { return String(Math.round(parseFloat(v) * 10) / 10); }

function haValues(cb) {
  if (config.haOff || !config.haUrl || !config.haToken) return cb(null, { values: [], control: null, notice: null });
  if (haCache && Date.now() - haAt < 20000) return cb(null, haCache);
  getJson(config.haUrl + '/api/states', haHeaders(), function (err, list) {
    if (err) return cb(err);
    if (!Array.isArray(list)) return cb(new Error('unexpected reply'));
    var byId = {};
    list.forEach(function (s) { if (s && s.entity_id) byId[s.entity_id] = s; });
    var values = (config.haEntities || []).map(function (e) {
      var s = byId[e.id];
      if (!s) return { label: e.label, value: '?', sub: 'not found' };
      var a = s.attributes || {};
      if (e.id.indexOf('climate.') === 0) {
        return { label: e.label, value: a.current_temperature != null ? round1(a.current_temperature) + '°' : s.state, sub: s.state };
      }
      var v = s.state;
      if (!isNaN(parseFloat(v)) && isFinite(v)) v = round1(v);
      return { label: e.label, value: v, unit: a.unit_of_measurement || '' };
    });
    var control = null, c = config.haControl && byId[config.haControl];
    if (c) {
      var ca = c.attributes || {};
      control = { name: config.haControlLabel || ca.friendly_name || 'AC', on: c.state !== 'off' && c.state !== 'unavailable', mode: c.state,
        target: ca.temperature != null ? num(ca.temperature) : null, now: ca.current_temperature != null ? num(ca.current_temperature) : null,
        min: num(ca.min_temp) || 16, max: num(ca.max_temp) || 30, step: num(ca.target_temp_step) || 1 };
    }
    var notice = null, n = config.haNotice && byId[config.haNotice];
    if (n && n.state && n.state !== 'unknown' && n.state !== 'unavailable') notice = { text: str(n.state, 255), at: str(n.last_changed, 40) };
    haCache = { values: values, control: control, notice: notice };
    haAt = Date.now();
    cb(null, haCache);
  });
}

// Only the control entity, only these actions.
function haAction(what, value, cb) {
  if (config.haOff || !config.haControl || !/^climate\.[a-z0-9_]+$/.test(config.haControl)) return cb(new Error('no control entity set'));
  var body = { entity_id: config.haControl }, service;
  if (what === 'on') service = 'turn_on';
  else if (what === 'off') service = 'turn_off';
  else if (what === 'temp') {
    var t = parseFloat(value);
    if (!isFinite(t) || t < 16 || t > 30) return cb(new Error('temperature out of range'));
    service = 'set_temperature'; body.temperature = t;
  } else return cb(new Error('unknown action'));
  request('POST', config.haUrl + '/api/services/climate/' + service, haHeaders(), body, function (err) { haAt = 0; cb(err); });
}

// --- Samsung Continue Watching feed ------------------------------------------
// Apps that support it publish records to a TV-local helper on port 9013. One
// request per app store ID with an `app_id` header. Each record carries a
// `payload` the app understands when opened with a PAYLOAD app-control.
// Method learned from AeroTizen (MIT), createSamsungContinueWatchingProvider.ts.

var feedDiag = {};

function samsungFeed(appKey, cb) {
  var app = APPS[appKey], tried = 0;
  function next() {
    if (tried >= app.store.length) return cb([]);
    var storeId = app.store[tried++];
    request('GET', FEED + '&_k=' + rand(), { app_id: storeId }, null, function (err, records) {
      feedDiag[app.name + ' ' + storeId] = err ? err.message : Array.isArray(records) ? records.length + ' records' : 'not a list';
      if (err || !Array.isArray(records)) return next();
      var seen = {}, out = [];
      records.slice(0, 100).forEach(function (r) {
        if (!r || typeof r !== 'object' || String(r.app_id) !== storeId) return;
        var title = str(r.content_title, 200), cid = str(r.content_id, 300), payload = str(r.payload, 16000);
        if (!title || !cid || !payload || seen[cid]) return;
        seen[cid] = true;
        var dur = num(r.duration), pos = num(r.playback), ts = num(r.timestamp);
        if (ts > 1e11) ts = ts / 1000;
        out.push({
          key: remember({ kind: 'samsung', app: appKey, payload: payload }), source: app.name, title: title,
          sub: num(r.season) && num(r.episode) ? 'Season ' + num(r.season) + ' · Episode ' + num(r.episode) : '',
          pct: dur > 0 ? Math.min(100, Math.round(pos / dur * 100)) : 0,
          left: dur > pos ? Math.round((dur - pos) / (dur > 100000 ? 60000 : 60)) : 0,
          ts: ts, img: webUrl(r.background_url) || webUrl(r.thumbnail_url) || webUrl(r.image_url), action: 'open'
        });
      });
      if (!out.length && tried < app.store.length) return next();
      cb(out);
    }, { timeout: 4000 });
  }
  next();
}

// --- Jellyfin ---------------------------------------------------------------

var jfUserId = null;
var LIBS = { tamil: 'Tamil Movies', english: 'English Movies', hindi: 'Hindi Movies', shows: 'Shows' };
var libIds = null;

// Jellyfin 10.11+ only accepts this header (X-Emby-Token and api_key are refused).
function jfHeaders() { return { Authorization: 'MediaBrowser Client="TV Home", Device="Samsung TV", DeviceId="tvhome", Version="0.1.0", Token="' + config.jfKey + '"' }; }
function jfOn() { return config.jfUrl && config.jfKey; }

function jfUser(cb) {
  if (jfUserId) return cb(null, jfUserId);
  getJson(config.jfUrl + '/Users', jfHeaders(), function (err, users) {
    if (err) return cb(err);
    if (!Array.isArray(users)) return cb(new Error('unexpected reply'));
    var want = String(config.jfUser || '').toLowerCase();
    var u = users.filter(function (x) { return String(x.Name).toLowerCase() === want; })[0] || users[0];
    if (!u || !isId(u.Id)) return cb(new Error('no Jellyfin user'));
    jfUserId = u.Id;
    cb(null, jfUserId);
  });
}

// File names like "www.Site.com - Film (2015)[720p HD - AVC]" -> "Film (2015)"
function cleanTitle(t) {
  t = String(t || '').replace(/^www\.[^\s]+\s*-\s*/i, '').replace(/\[[^\]]*\]/g, '').replace(/\b(720p|1080p|480p|HDRip|WEB-?DL|BluRay|x264|x265|HEVC|AAC|ESubs|Untouched)\b.*$/i, '');
  return t.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Untitled';
}

function jfImage(it, wide) {
  var tag = it.ImageTags || {};
  if (wide) {
    if (it.BackdropImageTags && it.BackdropImageTags.length) return it.Id + '/Images/Backdrop';
    if (it.ParentBackdropItemId) return it.ParentBackdropItemId + '/Images/Backdrop';
    if (tag.Thumb) return it.Id + '/Images/Thumb';
  }
  if (tag.Primary) return it.Id + '/Images/Primary';
  if (it.SeriesId && it.SeriesPrimaryImageTag) return it.SeriesId + '/Images/Primary';
  return null;
}

function jfCard(it, forget) {
  if (!it || !isId(it.Id)) return null;
  var ep = it.Type === 'Episode', ud = it.UserData || {};
  var ticks = num(it.RunTimeTicks), pos = num(ud.PlaybackPositionTicks);
  var wide = jfImage(it, true), poster = jfImage(it, false);
  return {
    key: remember({ kind: 'jf', id: it.Id, type: it.Type, pos: pos, runtime: ticks }), source: 'Jellyfin',
    title: cleanTitle(ep ? it.SeriesName : it.Name),
    sub: ep ? 'Season ' + (it.ParentIndexNumber || '?') + ' · Episode ' + (it.IndexNumber || '?') : String(it.ProductionYear || ''),
    pct: ud.PlayedPercentage ? Math.round(ud.PlayedPercentage) : 0,
    left: ticks > pos && pos > 0 ? Math.round((ticks - pos) / 600000000) : 0,
    ts: ud.LastPlayedDate ? Date.parse(ud.LastPlayedDate) / 1000 : 0,
    img: wide ? config.jfUrl + '/Items/' + wide + '?maxWidth=640&quality=70' : '',
    poster: poster ? config.jfUrl + '/Items/' + poster + '?maxHeight=360&quality=70' : '',
    backdrop: wide ? config.jfUrl + '/Items/' + wide + '?maxWidth=1280&quality=60' : '',
    action: it.Type === 'Series' ? 'browse' : 'play', forget: !!forget
  };
}

var FIELDS = '&Fields=PrimaryImageAspectRatio,ProductionYear&EnableImageTypes=Primary,Backdrop,Thumb&ImageTypeLimit=1';

function jfLists(cb) {
  if (!jfOn()) return cb({ resume: [], next: [], latest: [] });
  jfUser(function (err, uid) {
    if (err) return cb({ resume: [], next: [], latest: [], error: err.message });
    getJson(config.jfUrl + '/UserItems/Resume?userId=' + uid + '&MediaTypes=Video&Limit=12' + FIELDS, jfHeaders(), function (e1, resume) {
      getJson(config.jfUrl + '/Shows/NextUp?userId=' + uid + '&Limit=12' + FIELDS, jfHeaders(), function (e2, next) {
        getJson(config.jfUrl + '/Items/Latest?userId=' + uid + '&Limit=16' + FIELDS, jfHeaders(), function (e3, latest) {
          cb({
            resume: (resume && resume.Items || []).map(function (it) { return jfCard(it, true); }).filter(Boolean),
            next: (next && next.Items || []).map(function (it) { return jfCard(it); }).filter(Boolean),
            latest: (Array.isArray(latest) ? latest : []).map(function (it) { return jfCard(it); }).filter(Boolean),
            error: e1 && e2 && e3 ? e1.message : ''
          });
        });
      });
    });
  });
}

function jfLibraryIds(uid, cb) {
  if (libIds) return cb(null, libIds);
  getJson(config.jfUrl + '/UserViews?userId=' + uid, jfHeaders(), function (err, v) {
    if (err) return cb(err);
    var out = {};
    (v && v.Items || []).forEach(function (lib) {
      for (var k in LIBS) if (LIBS[k].toLowerCase() === String(lib.Name).toLowerCase()) out[k] = lib.Id;
      if (!out[lib.Id]) out['lib:' + lib.Id] = lib.Name;
    });
    libIds = out;
    cb(null, out);
  });
}

// One page of a library, or the episodes of a series.
function jfBrowse(cat, start, cb) {
  if (!jfOn()) return cb(new Error('Jellyfin not set up'));
  jfUser(function (err, uid) {
    if (err) return cb(err);
    var parent = null;
    if (cat.indexOf('series:') === 0) {
      var t = targets[cat.slice(7)];
      if (!t || t.kind !== 'jf') return cb(new Error('series expired'));
      return getJson(config.jfUrl + '/Shows/' + t.id + '/Episodes?userId=' + uid + FIELDS, jfHeaders(), function (e, eps) {
        if (e) return cb(e);
        cb(null, { total: eps.TotalRecordCount || 0, items: (eps.Items || []).map(function (it) { return jfCard(it); }).filter(Boolean) });
      });
    }
    jfLibraryIds(uid, function (e, ids) {
      if (e) return cb(e);
      parent = ids[cat];
      if (!parent) return cb(new Error('library not found: ' + (LIBS[cat] || cat)));
      var type = cat === 'shows' ? 'Series' : 'Movie';
      getJson(config.jfUrl + '/Items?userId=' + uid + '&ParentId=' + parent + '&IncludeItemTypes=' + type + '&Recursive=true&SortBy=DateCreated&SortOrder=Descending&StartIndex=' + (start | 0) + '&Limit=60' + FIELDS,
        jfHeaders(), function (e2, page) {
          if (e2) return cb(e2);
          cb(null, { total: page.TotalRecordCount || 0, items: (page.Items || []).map(function (it) { return jfCard(it); }).filter(Boolean) });
        });
    });
  });
}

var sessions = {}; // key -> { id, sid }

function jfPlay(t, cb) {
  jfUser(function (err, uid) {
    if (err) return cb(err);
    var sid = rand();
    var src = config.jfUrl + '/Videos/' + t.id + '/master.m3u8?MediaSourceId=' + t.id + '&VideoCodec=h264&AudioCodec=aac,mp3,ac3&MaxStreamingBitrate=40000000&AllowVideoStreamCopy=true&AllowAudioStreamCopy=true&EnableAutoStreamCopy=true' +
      '&PlaySessionId=' + sid + '&DeviceId=tvhome&ApiKey=' + encodeURIComponent(config.jfKey) + (t.pos ? '&StartTimeTicks=' + t.pos : '');
    var key = remember({ kind: 'jfsession', id: t.id, sid: sid, runtime: t.runtime || 0 });
    request('POST', config.jfUrl + '/Sessions/Playing', jfHeaders(), { ItemId: t.id, MediaSourceId: t.id, PlaySessionId: sid, PositionTicks: t.pos || 0, CanSeek: true, PlayMethod: 'Transcode' }, function () {});
    cb(null, { url: src, live: false, start: t.pos ? t.pos / 1e7 : 0, session: key, uid: uid });
  });
}

// Progress goes two ways: the session report (so Jellyfin shows "now playing")
// and the user's own item data, because a session opened with an API key
// belongs to no user and Jellyfin would otherwise save no resume position.
function jfReport(key, event, seconds, paused, cb) {
  var s = targets[key];
  if (!s || s.kind !== 'jfsession') return cb(new Error('no session'));
  var ticks = Math.round(num(seconds) * 1e7);
  request('POST', config.jfUrl + (event === 'stop' ? '/Sessions/Playing/Stopped' : '/Sessions/Playing/Progress'), jfHeaders(),
    { ItemId: s.id, MediaSourceId: s.id, PlaySessionId: s.sid, PositionTicks: ticks, IsPaused: !!paused }, function () {});
  jfUser(function (err, uid) {
    if (err) return cb(err);
    var body = { PlaybackPositionTicks: ticks, LastPlayedDate: new Date().toISOString() };
    if (s.runtime && ticks > s.runtime * 0.92) { body.Played = true; body.PlaybackPositionTicks = 0; }
    if (ticks < 600000000 && !body.Played) return cb(null); // under a minute: don't add it to Continue
    request('POST', config.jfUrl + '/UserItems/' + s.id + '/UserData?userId=' + uid, jfHeaders(), body, function (e) {
      if (event === 'stop') mediaAt = 0;
      cb(e);
    });
  });
}

// "Remove from Continue watching": reset the saved position (item stays unwatched).
function jfForget(t, cb) {
  jfUser(function (err, uid) {
    if (err) return cb(err);
    request('POST', config.jfUrl + '/UserItems/' + t.id + '/UserData?userId=' + uid, jfHeaders(), { PlaybackPositionTicks: 0 }, function (e) { mediaAt = 0; cb(e); });
  });
}

// --- Free classics (Internet Archive, public domain) -------------------------

function archiveBrowse(start, cb) {
  var page = Math.floor((start | 0) / 60) + 1;
  request('GET', 'https://archive.org/advancedsearch.php?q=collection%3Afeature_films+AND+mediatype%3Amovies&fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=year&sort%5B%5D=downloads+desc&rows=60&page=' + page + '&output=json', {}, null, function (err, j) {
    if (err) return cb(err);
    var docs = j && j.response && j.response.docs || [];
    cb(null, { total: Math.min(600, j.response.numFound || 0), items: docs.filter(function (d) { return /^[A-Za-z0-9._-]{1,120}$/.test(d.identifier); }).map(function (d) {
      return { key: remember({ kind: 'archive', id: d.identifier }), source: 'Free classic', title: str(String(d.title || d.identifier), 120), sub: d.year ? String(d.year) : 'Public domain',
        poster: 'https://archive.org/services/img/' + d.identifier, img: 'https://archive.org/services/img/' + d.identifier, action: 'play' };
    }) });
  }, { insecure: true });
}

function archivePlay(t, cb) {
  request('GET', 'https://archive.org/metadata/' + t.id + '/files', {}, null, function (err, j) {
    if (err) return cb(err);
    var files = j && j.result || [];
    // The largest MP4 is the best copy; "_512kb.mp4" is the archive's small preview.
    var mp4 = files.filter(function (f) { return /\.mp4$/i.test(f.name); }).sort(function (a, b) { return num(b.size) - num(a.size); })[0];
    if (!mp4) return cb(new Error('no playable file'));
    cb(null, { url: 'https://archive.org/download/' + t.id + '/' + encodeURIComponent(mp4.name), live: false, start: 0 });
  }, { insecure: true });
}

// --- Live TV ----------------------------------------------------------------

var live = {};          // lang -> { at, channels: [{ name, logo, group, url, id }] }
var health = {};        // stream url -> { ok, at }
var HEALTH_TTL = 6 * 3600 * 1000;
var checking = {};      // category id -> true while checking

function parseM3u(text, lang) {
  var out = [], lines = text.split(/\r?\n/), meta = null;
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i].trim();
    if (l.indexOf('#EXTINF') === 0) {
      var title = l.slice(l.lastIndexOf(',') + 1);
      var res = parseInt((title.match(/\((\d{3,4})p\)/) || [])[1], 10) || 0;
      var name = title.replace(/\s*\(\d+p\)/g, '').replace(/\s*\[[^\]]*\]/g, '').trim();
      var logo = (l.match(/tvg-logo="([^"]*)"/) || [])[1] || '';
      var groups = ((l.match(/group-title="([^"]*)"/) || [])[1] || 'General').split(';').map(function (g) { g = g.trim(); return !g || g === 'Undefined' ? 'General' : str(g, 40); });
      meta = { name: str(name, 80) || 'Channel', logo: webUrl(logo), group: groups[0], groups: groups, lang: lang, res: res };
    } else if (meta && /^https?:\/\//i.test(l)) {
      meta.url = l; meta.id = lang + out.length; out.push(meta); meta = null;
    } else if (l && l.charAt(0) !== '#') meta = null;
  }
  return out;
}

function liveList(lang, cb) {
  var c = live[lang];
  if (c && Date.now() - c.at < HEALTH_TTL) return cb(null, c.channels);
  request('GET', PLAYLISTS[lang], {}, null, function (err, text) {
    if (err) return c ? cb(null, c.channels) : cb(err);
    live[lang] = { at: Date.now(), channels: parseM3u(text, lang) };
    cb(null, live[lang].channels);
  }, { raw: true, timeout: 20000, insecure: true });
}

function liveCategories(cb) {
  var cats = [], left = 2, failed = '';
  ['tam', 'eng'].forEach(function (lang) {
    liveList(lang, function (err, chs) {
      if (err) failed = err.message;
      else {
        var counts = {};
        chs.forEach(function (ch) { ch.groups.forEach(function (g) { counts[g] = (counts[g] || 0) + 1; }); });
        var groups = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; });
        if (lang === 'tam') cats.push({ id: 'tam:*', lang: 'Tamil', name: 'All Tamil', count: chs.length });
        groups.forEach(function (g) { cats.push({ id: lang + ':' + g, lang: LANG_NAME[lang], name: g, count: counts[g] }); });
      }
      if (--left === 0) {
        cats.sort(function (a, b) { return a.lang === b.lang ? 0 : a.lang === 'Tamil' ? -1 : 1; });
        cb(cats.length ? null : new Error(failed || 'no channels'), cats);
      }
    });
  });
}

// Does the stream answer with a playlist or media right now?
function probe(ch, done) {
  var h = health[ch.url];
  if (h && Date.now() - h.at < HEALTH_TTL) return done(h.ok);
  request('GET', ch.url, {}, null, function (err, text, status) {
    var ok = !err && status < 400 && (/#EXTM3U/.test(text || '') || !/^\s*</.test(text || ''));
    health[ch.url] = { ok: ok, at: Date.now() };
    done(ok);
  }, { raw: true, peek: 512, timeout: 5000, insecure: true });
}

function cardForChannel(ch) {
  // One key per channel, so repeated guide polls don't grow the key map.
  if (!ch.key || !targets[ch.key]) ch.key = remember({ kind: 'live', url: ch.url, name: ch.name, group: ch.group, lang: ch.lang });
  return { key: ch.key, title: ch.name, res: ch.res ? (ch.res >= 2000 ? '4K' : ch.res >= 1000 ? '1080p' : ch.res + 'p') : '',
    sub: LANG_NAME[ch.lang] + ' · ' + ch.group, logo: ch.logo, source: 'Live', action: 'play', live: true };
}

// Channels in a category that answered. Starts checks in the background and
// reports progress, so the guide can fill in while the rest are still checked.
function liveCategory(id, cb) {
  var lang = id.slice(0, 3), group = id.slice(4);
  if (!PLAYLISTS[lang]) return cb(new Error('unknown category'));
  liveList(lang, function (err, chs) {
    if (err) return cb(err);
    var list = chs.filter(function (ch) { return group === '*' || ch.groups.indexOf(group) >= 0; }).slice(0, 400);
    var pending = list.filter(function (ch) { var h = health[ch.url]; return !h || Date.now() - h.at >= HEALTH_TTL; });
    if (pending.length && !checking[id]) {
      checking[id] = true;
      pool(pending, 12, probe, function () { checking[id] = false; });
    }
    var ok = list.filter(function (ch) { var h = health[ch.url]; return h && h.ok && Date.now() - h.at < HEALTH_TTL; });
    // Sharpest first; channels without a label sit with the 720p ones.
    ok.sort(function (a, b) { return (b.res || 720) - (a.res || 720) || (a.id < b.id ? -1 : 1); });
    cb(null, { total: list.length, checked: list.length - pending.length, done: !pending.length, items: ok.map(cardForChannel) });
  });
}

function markDead(t) { if (t && t.kind === 'live') health[t.url] = { ok: false, at: Date.now() }; }

// --- media rows ------------------------------------------------------------

var mediaCache = null, mediaAt = 0;

function media(force, cb) {
  if (!force && mediaCache && Date.now() - mediaAt < 60000) return cb(mediaCache);
  var feeds = config.samsungFeed === false ? ['', '', ''] : ['netflix', 'prime', 'youtube'];
  pool(feeds, 3, function (k, done) { k ? samsungFeed(k, done) : done([]); }, function (fs) {
    jfLists(function (jf) {
      var cw = [].concat(fs[0], fs[1], fs[2], jf.resume);
      cw.sort(function (a, b) { return b.ts - a.ts; });
      mediaCache = { cw: cw.slice(0, 12), next: jf.next.slice(0, 12), latest: jf.latest, samsung: fs[0].length + fs[1].length + fs[2].length, jfError: jf.error || '' };
      mediaAt = Date.now();
      cb(mediaCache);
    });
  });
}

// --- the TV: apps, inputs ---------------------------------------------------

function launchFirst(ids, control, cb) {
  var i = 0;
  function next() {
    if (i >= ids.length) return cb(new Error('app not installed or did not open'));
    var id = ids[i++];
    try {
      if (control) tizen.application.launchAppControl(control, id, function () { cb(null); }, next);
      else tizen.application.launch(id, function () { cb(null); }, next);
    } catch (e) { next(); }
  }
  next();
}

function openSamsung(t, cb) {
  var data = [new tizen.ApplicationControlData('PAYLOAD', [JSON.stringify({ values: t.payload })])];
  var control = new tizen.ApplicationControl('http://tizen.org/appcontrol/operation/view', null, null, null, data);
  launchFirst(APPS[t.app].ids, control, cb);
}

function inputs(cb) {
  var out = [1, 2, 3].map(function (n) { return { name: 'HDMI ' + n, connected: null }; });
  try {
    tizen.systeminfo.getPropertyValue('VIDEOSOURCE', function (vs) {
      (vs.connected || []).forEach(function (s) { if (s.type === 'HDMI' && out[s.number - 1]) out[s.number - 1].connected = true; });
      (vs.disconnected || []).forEach(function (s) { if (s.type === 'HDMI' && out[s.number - 1]) out[s.number - 1].connected = false; });
      cb(out);
    }, function () { cb(out); });
  } catch (e) { cb(out); }
}

// --- phone setup page -------------------------------------------------------

function setupPage(msg) {
  var ents = (config.haEntities || []).map(function (e) { return e.id + ' | ' + e.label; }).join('\n');
  function field(name, label, value, type, hint) {
    return '<label>' + label + '<input name="' + name + '" type="' + (type || 'text') + '" value="' + esc(value) + '"' +
      (hint ? ' placeholder="' + esc(hint) + '"' : '') + ' autocomplete="off" autocapitalize="off" spellcheck="false"></label>';
  }
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>TV Home setup</title><style>body{font-family:-apple-system,sans-serif;max-width:560px;margin:0 auto;padding:16px;background:#07080c;color:#f4f5f8}' +
    'label{display:block;margin:14px 0 4px;font-size:15px}input,textarea{width:100%;box-sizing:border-box;padding:10px;font-size:16px;border-radius:8px;border:1px solid #2a2f3d;background:#121520;color:#f4f5f8}' +
    'textarea{height:110px}h2{margin-top:28px;font-size:13px;letter-spacing:.16em;text-transform:uppercase;color:#ff5a3c}button{margin-top:22px;width:100%;padding:14px;font-size:17px;border:0;border-radius:10px;background:#ff5a3c;color:#fff;font-weight:700}' +
    '.msg{padding:10px;border-radius:8px;background:#1b2030;margin:10px 0}small{color:#8c93a3}</style></head><body>' +
    '<h1>TV Home</h1>' + (msg ? '<div class="msg">' + esc(msg) + '</div>' : '') +
    '<form method="post" action="/setup">' +
    field('code', 'Code shown on the TV (Settings)', '', 'tel', '6 digits') +
    '<h2>Home Assistant</h2>' +
    field('haUrl', 'Address', config.haUrl, 'url', 'http://192.168.1.x:8123') +
    field('haToken', 'Long-lived access token', '', 'password', config.haToken ? 'saved (leave empty to keep)' : 'paste token') +
    '<label>Values to show (up to 6), one per line: entity_id | label<textarea name="haEntities" placeholder="sensor.bedroom_humidity | Humidity">' + esc(ents) + '</textarea></label>' +
    field('haControl', 'AC the TV may control (climate entity, optional)', config.haControl, 'text', 'climate.bedroom') +
    field('haControlLabel', 'Its name on screen', config.haControlLabel, 'text', 'Guest room') +
    field('haNotice', 'Notification entity (optional, e.g. an input_text)', config.haNotice, 'text', 'input_text.tv_home_notice') +
    '<h2>Jellyfin</h2>' +
    field('jfUrl', 'Address', config.jfUrl, 'url', 'http://192.168.1.x:8096') +
    field('jfKey', 'API key', '', 'password', config.jfKey ? 'saved (leave empty to keep)' : 'paste API key') +
    field('jfUser', 'User name', config.jfUser, 'text', 'your Jellyfin user') +
    '<h2>Weather</h2>' +
    field('city', 'Place name shown on screen', config.city, 'text', 'Dubai') +
    field('lat', 'Latitude', config.lat, 'text', '25.2') +
    field('lon', 'Longitude', config.lon, 'text', '55.27') +
    '<button type="submit">Save to TV</button></form>' +
    '<p><small>Sent over your home Wi-Fi without encryption. Tokens are stored on the TV only and never shown again here.</small></p></body></html>';
}

function coord(v, max) { var n = parseFloat(v); return isFinite(n) && Math.abs(n) <= max ? String(Math.round(n * 1000) / 1000) : ''; }
function entityId(v, domain) { v = String(v || '').trim(); return (domain ? new RegExp('^' + domain + '\\.[a-z0-9_]+$') : /^[a-z_]+\.[a-z0-9_]+$/).test(v) ? v : ''; }

function saveSetup(body, res) {
  var f = qs.parse(body);
  if (badCodes >= 5) return sendHtml(res, 429, setupPage('Too many wrong codes. Restart TV Home on the TV.'));
  if (String(f.code || '').replace(/\s+/g, '') !== CODE) { badCodes++; return sendHtml(res, 403, setupPage('Wrong code. Check Settings on the TV.')); }
  var next = {};
  for (var k in config) next[k] = config[k];
  next.haUrl = baseUrl(f.haUrl);
  if (f.haToken) next.haToken = String(f.haToken).trim().slice(0, 1000);
  next.haEntities = String(f.haEntities || '').split(/\r?\n/).map(function (line) {
    var p = line.split('|'), id = entityId(p[0]);
    return id ? { id: id, label: String(p[1] || id).trim().slice(0, 40) } : null;
  }).filter(Boolean).slice(0, 6);
  next.haControl = entityId(f.haControl, 'climate');
  next.haControlLabel = String(f.haControlLabel || '').trim().slice(0, 30);
  next.haNotice = entityId(f.haNotice);
  next.jfUrl = baseUrl(f.jfUrl);
  if (f.jfKey) next.jfKey = String(f.jfKey).trim().slice(0, 200);
  next.jfUser = String(f.jfUser || '').trim().slice(0, 100);
  next.city = String(f.city || '').trim().slice(0, 40);
  next.lat = coord(f.lat, 90);
  next.lon = coord(f.lon, 180);
  if (next.jfUrl !== config.jfUrl || f.jfKey || next.jfUser !== config.jfUser) { jfUserId = null; libIds = null; }
  config = next;
  // WHY: a timestamp, not a counter, so a service restart can't make an older
  // copy saved on the TV look newer than a fresh phone save
  configVersion = Date.now();
  haCache = null; mediaAt = 0;
  sendHtml(res, 200, setupPage('Saved. The TV picks it up within a few seconds.'));
}

// --- server -----------------------------------------------------------------

var serviceError = '';

var server = http.createServer(function (req, res) {
  // WHY: this code runs inside TizenBrew's own background process, so an
  // uncaught error here would take TizenBrew down with it ("unable to load page")
  try { handle(req, res); } catch (e) {
    serviceError = e && e.message || String(e);
    try { send(res, 500, { error: 'internal error' }); } catch (e2) { /* response already sent */ }
  }
});
server.on('error', function (e) { serviceError = e && (e.code || e.message) || 'server error'; });
server.listen(PORT, '0.0.0.0');

function handle(req, res) {
  var u = url.parse(req.url, true), p = u.pathname, q = u.query;

  if (p === '/setup' && req.method === 'GET') return sendHtml(res, 200, setupPage(''));
  if (p === '/setup' && req.method === 'POST') return readBody(req, function (b) { saveSetup(b, res); });

  if (!isLocal(req)) return send(res, 403, { error: 'local only' });
  var origin = PAGE_ORIGINS.indexOf(req.headers.origin) >= 0 ? req.headers.origin : null;
  // WHY: a custom header can only be sent cross-origin after a CORS preflight,
  // and the preflight is only approved for the launcher page's origin. That
  // stops other web pages on the TV from firing blind requests at this service.
  if (req.method === 'OPTIONS') {
    if (!origin) { res.writeHead(403); return res.end(); }
    res.writeHead(204, { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'X-TVHome, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Max-Age': '600' });
    return res.end();
  }
  if (req.headers['x-tvhome'] !== '1') return send(res, 403, { error: 'missing header' });
  function ok(v) { send(res, 200, v || { ok: true }, origin); }
  function fail(e) { send(res, 502, { error: e && e.message || String(e) }, origin); }
  function reply(err, v) { err ? fail(err) : ok(v); }
  var t = q.key ? targets[String(q.key)] : null;

  if (p === '/ping') return ok({ ok: true, code: CODE, ip: lanIp(), port: PORT, version: configVersion, tizen: !!hasTizen() });
  if (p === '/config' && req.method === 'GET') return ok({ version: configVersion, config: config });
  if (p === '/config' && req.method === 'POST') {
    // The page restores its saved copy after a TV restart (this service keeps config in memory only).
    return readBody(req, function (b) {
      try {
        var saved = JSON.parse(b);
        if (saved && typeof saved.config === 'object' && saved.version >= configVersion) {
          var keep = { samsungFeed: config.samsungFeed, haOff: config.haOff };
          config = saved.config; configVersion = saved.version;
          if (keep.samsungFeed === false) config.samsungFeed = false;
          if (keep.haOff) config.haOff = true;
          haCache = null; mediaAt = 0; jfUserId = null; libIds = null;
        }
        ok({ ok: true, version: configVersion });
      } catch (e) { send(res, 400, { error: 'bad json' }, origin); }
    });
  }
  if (p === '/switches') { config.samsungFeed = q.feed !== '0'; config.haOff = q.ha === '0'; mediaAt = 0; haCache = null; return ok(); }
  if (p === '/diag') return ok({ error: serviceError, feed: feedDiag, node: typeof process !== 'undefined' ? process.version : '', tizen: !!hasTizen() });
  if (p === '/ha') return haValues(reply);
  if (p === '/ha/action') return haAction(String(q.do || ''), q.value, reply);
  if (p === '/media') return media(q.force === '1', ok);
  if (p === '/browse') {
    var cat = String(q.cat || '');
    if (cat === 'archive') return archiveBrowse(q.start, reply);
    if (cat.indexOf('live:') === 0) return liveCategory(cat.slice(5), reply);
    return jfBrowse(cat, q.start, reply);
  }
  if (p === '/live/categories') return liveCategories(reply);
  if (p === '/live/find') {
    var want = String(q.url || ''), lang = String(q.lang || '');
    if (!PLAYLISTS[lang]) return fail(new Error('unknown list'));
    return liveList(lang, function (err, chs) {
      if (err) return fail(err);
      var ch = chs.filter(function (c) { return c.url === want; })[0];
      ch ? ok(cardForChannel(ch)) : fail(new Error('channel no longer listed'));
    });
  }
  if (p === '/play') {
    if (!t) return fail(new Error('item expired, try again'));
    if (t.kind === 'live') return ok({ url: t.url, live: true, lang: t.lang, title: t.name, sub: LANG_NAME[t.lang] + ' · ' + t.group });
    if (t.kind === 'jf') return jfPlay(t, reply);
    if (t.kind === 'archive') return archivePlay(t, reply);
    return fail(new Error('not playable here'));
  }
  if (p === '/report') return jfReport(String(q.key || ''), String(q.event || ''), q.pos, q.paused === '1', reply);
  if (p === '/dead') { markDead(t); return ok(); }
  if (p === '/forget') return t && t.kind === 'jf' ? jfForget(t, reply) : fail(new Error('only Jellyfin items can be removed here'));
  if (!hasTizen() && /^\/(launch|open|inputs)$/.test(p)) return send(res, 503, { error: 'tizen API not available' }, origin);
  if (p === '/launch') { var app = APPS[q.app]; return app ? launchFirst(app.ids, null, reply) : fail(new Error('unknown app')); }
  if (p === '/open') return t && t.kind === 'samsung' ? openSamsung(t, reply) : fail(new Error('item expired, try again'));
  if (p === '/inputs') return inputs(ok);
  send(res, 404, { error: 'not found' }, origin);
}
