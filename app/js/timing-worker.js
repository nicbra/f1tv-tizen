/*
 * Replays timing data on a UTC timeline. Uses the archive when available; otherwise records
 * SignalR updates from connection time so delayed viewers see timing that matches the video.
 *
 * Messages in:  { cmd: 'load', path, token, live, start }  |  { cmd: 'query', id, t }  |  { cmd: 'stop' }
 * Messages out: { type: 'loaded', info } | { type: 'markers', markers } | { type: 'error', message, category, status } |
 *   { type: 'diag', category, status, reconnect, since } | { type: 'state', id, state }
 */
'use strict';

var BASE = 'https://livetiming.formula1.com/static/';
var FEEDS = ['Heartbeat', 'SessionInfo', 'LapCount', 'ExtrapolatedClock', 'SessionData',
  'TrackStatus', 'DriverList', 'TimingAppData', 'TimingData'];
var SNAPSHOT_MS = 3000;

var job = null;

function emptyJob(path, token) {
  return {
    path: path, token: token, stopped: false,
    collect: [],                           // initial load: [offset, feed, raw line] applied in time order
    base: null,                            // UTC ms of offset 0
    info: {},                              // SessionInfo
    lap: [], clock: [], part: [], track: [], sessionPart: 0,   // sessionPart: the qualifying part (1-3) TimingData is on
    from: null,                            // UTC ms the session's data starts, when the archive holds an earlier one too
    hasStatus: false, startedAt: null,     // startedAt: UTC ms of the first SessionStatus 'Started' (a race's lights out)
    clockStartedAt: null,                  // UTC ms the session clock first ran: lights out where there is no status (2018-2019)
    drivers: {}, timing: {}, stints: {},
    snaps: [], lastSnap: -1, changed: -1   // changed: time of the newest change not yet in a snapshot
  };
}

/**
 * A line's offset from the archive's start, in ms. F1 writes it as a .NET TimeSpan: "01:46:26.209", and from a day
 * in "1.01:46:26.209" (Mexico 2026: a Saturday rehearsal in the race's folder, the race appended a day later).
 */
function offsetMs(ts) {
  var m = /^(?:(\d+)\.)?(\d{2}):(\d{2}):(\d{2})\.(\d{3})/.exec(ts);
  return m ? ((((+m[1] || 0) * 24 + +m[2]) * 60 + +m[3]) * 60 + +m[4]) * 1000 + +m[5] : null;
}

/** A line's JSON, after its offset (which is 12 characters, or more with days). */
function lineData(line) {
  return JSON.parse(line.slice(line.indexOf('{')));
}

/** Deep-merges a timing patch. F1 sends array updates as objects keyed by index. */
function merge(target, patch) {
  Object.keys(patch).forEach(function (k) {
    var v = patch[k];
    if (v && typeof v === 'object') {
      if (!target[k] || typeof target[k] !== 'object') target[k] = Array.isArray(v) ? [] : {};
      merge(target[k], v);
    } else {
      target[k] = v;
    }
  });
  return target;
}

function last(arr) { return arr.length ? arr[arr.length - 1] : null; }

function apply(feed, t, d) {
  var j = job;
  switch (feed) {
    case 'SessionInfo': merge(j.info, d); break;
    case 'LapCount':
      var prev = last(j.lap);
      j.lap.push([t, d.CurrentLap != null ? d.CurrentLap : (prev ? prev[1] : 0), d.TotalLaps != null ? d.TotalLaps : (prev ? prev[2] : 0)]);
      break;
    case 'ExtrapolatedClock':
      if (d.Extrapolating === true && j.clockStartedAt == null) j.clockStartedAt = Date.parse(d.Utc) || t;
      if (d.Remaining != null) {
        var p = d.Remaining.split(':');
        var prevC = last(j.clock);
        j.clock.push([t, (+p[0]) * 3600 + (+p[1]) * 60 + (+p[2]),
          d.Extrapolating != null ? !!d.Extrapolating : (prevC ? prevC[2] : false), Date.parse(d.Utc) || t]);
      } else if (d.Extrapolating != null && j.clock.length) {
        var c = last(j.clock);
        j.clock.push([t, c[1] - (c[2] ? (t - c[3]) / 1000 : 0), !!d.Extrapolating, t]);
      }
      break;
    case 'SessionData':
      var series = d.Series, status = d.StatusSeries;
      if (series) Object.keys(series).forEach(function (k) {
        var s = series[k];
        if (s && s.QualifyingPart != null) { j.part.push([Date.parse(s.Utc) || t, s.QualifyingPart]); j.marksChanged = true; }
      });
      if (status) Object.keys(status).forEach(function (k) {
        var s = status[k];
        if (!s) return;
        j.hasStatus = true;
        var u = Date.parse(s.Utc) || t;
        if (j.from != null && u < j.from) return;
        if (s.SessionStatus === 'Started' && (j.startedAt == null || u < j.startedAt)) { j.startedAt = u; j.marksChanged = true; }
      });
      break;
    case 'TrackStatus': if (d.Status != null) { j.track.push([t, String(d.Status), d.Message || '']); j.marksChanged = true; } break;
    case 'DriverList': merge(j.drivers, d); break;
    case 'TimingAppData': if (d.Lines) { merge(j.stints, d.Lines); j.changed = t; } break;
    case 'TimingData':
      if (d.SessionPart != null) j.sessionPart = +d.SessionPart;
      if (d.Lines) merge(j.timing, d.Lines);
      j.changed = t;
      if (t - j.lastSnap >= SNAPSHOT_MS) snapshot(t);
      break;
  }
}

/** Snapshots changes that came after the last snapshot: at the end of the data, or when live updates pause. */
function flush(j) {
  if (job === j && j.changed > j.lastSnap) snapshot(j.changed);
}

function val(x) { return x && typeof x === 'object' ? x.Value : x; }

/** The latest qualifying part, at or before `part`, with a value for key: { value, part }, or null. */
function latestPart(list, part, key) {
  for (var p = part; list && p >= 0; p--) {
    var v = list[p] && val(list[p][key]);
    if (v) return { value: v, part: p };
  }
  return null;
}

/**
 * The three sector times as F1's timing shows them: 'o' (overall fastest, purple), 'p' (personal best, green)
 * or '' before the time, e.g. ['p21.034', '33.415', '']. TimingData sends them as an array, then patches by index.
 */
function sectorsOf(sectors) {
  var out = [];
  for (var i = 0; i < 3; i++) {
    var s = sectors && (sectors[i] || sectors[String(i)]), v = s && val(s);
    out.push(v ? (s.OverallFastest ? 'o' : s.PersonalFastest ? 'p' : '') + v : '');
  }
  return out;
}

function snapshot(t) {
  var j = job, rows = [];
  Object.keys(j.timing).forEach(function (num) {
    var l = j.timing[num];
    if (!l || !l.Position) return;
    var app = j.stints[num] || {}, stints = app.Stints, keys = [], compound = '', age = null, fresh = false;
    if (stints) {
      keys = Object.keys(stints).map(Number).sort(function (a, b) { return a - b; });
      var s = stints[keys[keys.length - 1]];
      compound = s && s.Compound ? s.Compound.charAt(0) : '';
      if (s && s.TotalLaps != null) age = +s.TotalLaps;
      fresh = !!s && String(s.New) === 'true';
    }
    var stops = l.NumberOfPitStops != null ? +l.NumberOfPitStops : (keys.length ? keys.length - 1 : null);
    // Qualifying keeps gaps (Stats) and best laps (BestLapTimes) per part and clears the current ones
    // when a part starts. A driver without a lap in this part yet, or knocked out, keeps their latest
    // earlier part's times, marked old.
    var part = Math.max(0, j.sessionPart - 1), stats = l.Stats || {}, laps = l.BestLapTimes;
    var cur = stats[part] || {}, old = false;
    var best = val(l.BestLapTime) || (laps && laps[part] ? val(laps[part].Value) : '');
    var gap = val(l.GapToLeader) || val(l.TimeDiffToFastest) || val(cur.TimeDiffToFastest);
    var interval = val(l.IntervalToPositionAhead) || val(l.TimeDiffToPositionAhead) || val(cur.TimeDifftoPositionAhead);
    var prev = laps && !(laps[part] && val(laps[part].Value)) && latestPart(laps, part - 1, 'Value');
    if (prev) {
      var s = stats[prev.part] || {};
      old = true;
      best = prev.value;
      gap = val(s.TimeDiffToFastest);
      interval = val(s.TimeDifftoPositionAhead);
    }
    rows.push([num, +l.Position, gap || '', interval || '', best || '', val(l.LastLapTime) || '', l.NumberOfLaps || 0,
      !!(l.InPit || l.PitOut), !!(l.Retired || l.Stopped), !!l.KnockedOut, compound,
      stops, age, fresh, +app.GridPos || null, old, sectorsOf(l.Sectors)]);
  });
  rows.sort(function (a, b) { return a[1] - b[1]; });
  j.snaps.push([t, rows]);
  j.lastSnap = t;
}

/** Collect before replaying so tyre and timing updates are applied in timestamp order (into its own job's). */
function handleLine(feed, line, j) {
  var off = offsetMs(line);
  if (off != null) j.collect.push([off, feed, line]);
}

/** One archive feed of job j (passed: a replaced job's remaining fetches must not take the new one's). */
function fetchFeed(feed, j) {
  return fetch(BASE + j.path + feed + '.jsonStream', { headers: { Authorization: 'Bearer ' + j.token }, cache: 'no-store' }).then(function (r) {
    // Missing feeds (e.g. LapCount in practice) come back as 403 from the archive's storage. SessionInfo is in every
    // archive: refused, the whole archive is (not yet public, or the token not accepted), and the diagnostics say so
    // instead of "archive_unavailable" (two Tizen 5.5 TVs, 2026-11-30: cause unknown).
    if (r.status === 403 && feed === 'SessionInfo') { var refused = new Error(feed + ': HTTP 403'); refused.status = 403; throw refused; }
    if (r.status === 404 || r.status === 403) return '';
    if (!r.ok) { var e = new Error(feed + ': HTTP ' + r.status); e.status = r.status; throw e; }
    return r.text();
  }).then(function (text) {
    if (!text || job !== j) return;
    var lines = text.replace(/^\uFEFF/, '').split('\n');
    // The last piece is empty, a line still being written (its JSON doesn't parse, so it is skipped), or a
    // finished archive's last line without a line break.
    lines.forEach(function (l) { handleLine(feed, l.replace(/\r$/, ''), j); });
  });
}

/** UTC ms of offset 0 by a line's Utc field, or NaN. */
function lineBase(l) {
  try { return Date.parse(lineData(l[2]).Utc) - l[0]; } catch (e) { return NaN; }
}

function median(a) {
  a.sort(function (x, y) { return x - y; });
  return a[a.length >> 1];
}

// The session clock's Utc gives a base this many ms before the heartbeats' (2.06-2.09 s from 2019;
// in 2018 0.1 s, but the 2018 videos line up with clock + 2 s too).
var CLOCK_LEAD = 2000;

/**
 * True if a live session's archive is not this session's: F1 left a rehearsal's data in the race's folder
 * (Mexico 2026: Saturday morning, lap 3 of 56, status Ends) and wrote nothing more during the race. Such
 * an archive ends before the session starts. Without a start time: it ends more than 15 min ago. An
 * archive written after the session (watched while F1 still lists it as live) ends after the start.
 */
function staleForLive(j, start) {
  return start ? j.end < start : Date.now() - j.end > 15 * 60000;
}

// Hours without a line from any feed after which the archive holds another broadcast (a session runs on without
// such a pause: red flags still have heartbeats).
var ARCHIVE_GAP_MS = 3 * 3600000;

/**
 * The lines (sorted by offset) after the archive's last long pause: Mexico 2026's race folder starts with a Saturday
 * rehearsal (21 min, no positions), then the race a day later. Its first 'Started' would be lights out and its
 * status the race's before the start. The session's name and the drivers are kept from before (F1 sends them
 * again after the pause, but only SessionInfo's last line comes at the very end).
 */
function sinceLastGap(lines) {
  var cut = -1, beats = false;
  // The last pause that another broadcast (heartbeats) follows, not one before a late metadata line.
  for (var i = lines.length - 1; i > 0 && cut < 0; i--) {
    if (lines[i][1] === 'Heartbeat') beats = true;
    if (beats && lines[i][0] - lines[i - 1][0] > ARCHIVE_GAP_MS) cut = i;
  }
  if (cut < 0) return { lines: lines, from: null };
  return { lines: lines.filter(function (l, k) { return k >= cut || l[1] === 'SessionInfo' || l[1] === 'DriverList'; }),
    from: lines[cut][0] };
}

/** True if a base lies within two days of the session's date in the archive path (".../2018-07-22_Race/"). */
function plausible(path, base) {
  var m = /(\d{4}-\d{2}-\d{2})_[^/]*\/?$/.exec(path || '');
  return !m || Math.abs(base - Date.parse(m[1] + 'T12:00:00Z')) < 2 * 86400000;
}

/**
 * Applies the collected lines in time order. The heartbeats give the UTC time base: the median of
 * their Utc minus offset, because some archives start (and end) with a burst of buffered heartbeats
 * written at once with older Utc times, minutes off (Bahrain 2023 race: 5 min). The 2018 archives up
 * to Hungary have heartbeats rewritten a month later, and 2020 Austria FP1's are 3 days off; for those
 * the base comes from the session clock instead.
 */
function replayCollected() {
  var j = job, lines = j.collect, beats = [], clock = [];
  j.collect = null;
  lines.sort(function (a, b) { return a[0] - b[0]; });
  var kept = sinceLastGap(lines);
  lines = kept.lines;
  lines.forEach(function (l) {
    if (l[1] !== 'Heartbeat' && l[1] !== 'ExtrapolatedClock') return;
    var b = lineBase(l);
    if (!isNaN(b)) (l[1] === 'Heartbeat' ? beats : clock).push(b);
  });
  var fromClock = clock.length ? median(clock) + CLOCK_LEAD : null;
  // No heartbeats (missing feed): the session clock alone gives the base.
  if (!beats.length && fromClock == null) {
    var none = new Error('No timing data for this session yet');
    none.category = 'archive_unavailable';
    throw none;
  }
  j.base = beats.length ? median(beats) : fromClock;
  if (!plausible(j.path, j.base) && fromClock != null && plausible(j.path, fromClock)) j.base = fromClock;
  // SessionData after the pause repeats the whole status history, the earlier broadcast's 'Started' included.
  if (kept.from != null) j.from = j.base + kept.from;
  lines.forEach(function (l) {
    var data;
    try { data = lineData(l[2]); } catch (e) { return; }
    apply(l[1], j.base + l[0], data);
  });
  j.end = j.base + lines[lines.length - 1][0];
}

function loadAll() {
  var j = job;
  // A load replaced meanwhile (another session) fetches nothing more (Codex review 2026-12-05: it fetched the new one's).
  return FEEDS.reduce(function (p, f) { return p.then(function () { if (job === j) return fetchFeed(f, j); }); }, Promise.resolve())
    .then(function () {
      if (job !== j) return;
      replayCollected();
      flush(j);
      j.clock.sort(function (a, b) { return a[0] - b[0]; });
      j.part.sort(function (a, b) { return a[0] - b[0]; });
    });
}

/** Index of the last entry with time <= t (entries sorted by time), or -1. */
function at(arr, t) {
  var lo = 0, hi = arr.length - 1, ans = -1;
  while (lo <= hi) {
    var mid = (lo + hi) >> 1;
    if (arr[mid][0] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

// Live without an archive, data starts when the feed joins, while the picture is ~30 s behind: until the
// picture gets there (and briefly after a rewind) show the first live state instead of nothing.
var LIVE_GAP_MS = 120000;

/** The state at t; clockOnly: just the session clock, its part and whether it started (no standings). */
function query(t, clockOnly) {
  var j = job;
  if (!j || j.base == null) return null;
  if (j.liveFrom != null && t < j.liveFrom && j.liveFrom - t <= LIVE_GAP_MS) t = j.liveFrom;
  var out = { type: j.info.Type || '', name: j.info.Name || '' };
  var li = at(j.lap, t);
  if (li >= 0) { out.lap = j.lap[li][1]; out.totalLaps = j.lap[li][2]; }
  var ci = at(j.clock, t);
  if (ci >= 0) {
    var c = j.clock[ci];
    // Rounded up, like F1's clock: it shows 0:01 until the time is up.
    out.remaining = Math.max(0, Math.ceil(c[1] - (c[2] ? (t - c[3]) / 1000 : 0) - 1e-6));
  }
  var pi = at(j.part, t);
  if (pi >= 0) out.part = j.part[pi][1];
  var ti = at(j.track, t);
  if (ti >= 0) { out.track = j.track[ti][1]; out.trackMessage = j.track[ti][2]; }
  var si = clockOnly ? -1 : at(j.snaps, t);
  if (si >= 0) {
    out.standings = j.snaps[si][1].map(function (r) {
      var d = j.drivers[r[0]] || {};
      return { num: r[0], pos: r[1], tla: d.Tla || r[0], colour: d.TeamColour ? '#' + d.TeamColour : '#77777d',
        gap: r[2], interval: r[3], best: r[4], last: r[5], laps: r[6], pit: r[7], out: r[8], knockedOut: r[9], tyre: r[10],
        stops: r[11], tyreAge: r[12], tyreNew: r[13], grid: r[14], old: r[15], sectors: r[16] };
    });
  }
  out.started = j.snaps.length ? t >= j.snaps[0][0] : false;
  // LapCount says lap 1 from the session's opening, an hour before the start; a race starts at its
  // first 'Started' status. The 2018-2019 archives have no status: there the session clock starts
  // 0.4-2 s after lights out (measured on 2020-2025 races). Once lap 2 is on, it has started.
  var startedAt = j.hasStatus ? j.startedAt : j.clockStartedAt;
  out.beforeStart = (j.hasStatus || j.clockStartedAt != null) && !(startedAt != null && t >= startedAt) && !(out.lap > 1);
  return out;
}

// Track statuses the seek bar marks as stretches: safety car, red flag, VSC (deployed and ending).
var TRACK_EVENTS = { '4': ['sc', 'Safety car'], '5': ['red', 'Red flag'], '6': ['vsc', 'VSC'], '7': ['vsc', 'VSC'] };

/**
 * The moments the seek bar marks, in UTC ms. starts: lights out (races and sprints), each qualifying part (Q1-Q3,
 * SQ1-SQ3). events: safety car, VSC and red flag stretches, from their status to the next other one (the session's
 * end, or null while it is still on live).
 */
function markers(j) {
  var starts = [], events = [], type = j.info.Type || '', sprint = /sprint/i.test(j.info.Name || '');
  if (type === 'Race') {
    var lightsOut = j.hasStatus ? j.startedAt : j.clockStartedAt;
    if (lightsOut != null) starts.push({ t: lightsOut, label: 'Lights Out' });
  } else if (type === 'Qualifying') {
    var lastPart = null;
    j.part.forEach(function (p) {
      if (!(p[1] > 0) || p[1] === lastPart || (j.from != null && p[0] < j.from)) return;
      lastPart = p[1];
      starts.push({ t: p[0], label: (sprint ? 'SQ' : 'Q') + p[1] });
    });
  }
  var open = null;
  j.track.forEach(function (tr) {
    var ev = TRACK_EVENTS[tr[1]];
    if (open && (!ev || ev[0] !== open.kind)) { open.to = tr[0]; events.push(open); open = null; }
    if (ev && !open && !(j.from != null && tr[0] < j.from)) open = { kind: ev[0], label: ev[1], from: tr[0], to: null };
  });
  if (open) { open.to = j.end != null && j.end > open.from ? j.end : null; events.push(open); }
  return { starts: starts, events: events };
}

/** Tells the page the markers when they changed (once loaded, and as live statuses arrive). */
function postMarkers(j) {
  j.marksChanged = false;
  var m = markers(j), sig = JSON.stringify(m);
  if (sig === j.marksSig) return;
  j.marksSig = sig;
  self.postMessage({ type: 'markers', markers: m });
}

function start(m) {
  job = emptyJob(m.path, m.token);
  var j = job;
  loadAll().then(function () {
    if (job !== j) return;
    if (m.live && staleForLive(j, m.start)) return startLive(m);
    self.postMessage({ type: 'loaded', info: { type: j.info.Type, name: j.info.Name, drivers: Object.keys(j.drivers).length } });
    postMarkers(j);
    // Live, with the archive already written as it goes: what comes after it arrives on the real-time feed.
    if (m.live) { j.afterArchive = true; connect(j); }
  }).catch(function (err) {
    if (job !== j) return;
    // No archive yet: a live session. Follow F1's real-time feed instead.
    if (m.live && !j.stopped) return startLive(m);
    // Each kind by what it is: 'archive_unavailable' was every other error, which hid a Tizen 5.5 failure (2026-11-30).
    var category = err && err.category ? err.category : err && err.status ? 'http' : err instanceof SyntaxError ? 'parse'
      : err instanceof TypeError ? 'network' : 'other';
    self.postMessage({ type: 'error', message: err.message, category: category, status: category === 'http' ? err.status : null });
  });
}

// live: F1's SignalR Core feed (anonymous)

var LIVE = 'https://livetiming.formula1.com/signalrcore';
var RS = '\x1e';

/** Archive folders compared as F1 might write them: slashes, case and accents (São Paulo). */
function samePath(a, b) {
  var n = function (p) {
    p = String(p || '').replace(/^\/+|\/+$/g, '').toLowerCase();
    return p.normalize ? p.normalize('NFC') : p;
  };
  return n(a) === n(b);
}

function startLive(m) {
  var j = job = emptyJob(m.path, m.token);
  j.base = 0;          // live records carry absolute UTC times
  connect(j);
}

/**
 * A live-feed incident for the diagnostics upload: the first cause is kept until the feed is back (reported as
 * reconnected) or given up (failed, when the job is replaced while still down).
 */
function trouble(j, category, status) {
  if (!j.incident) j.incident = { category: category, status: category === 'http' ? status : null, since: Date.now() };
}

function recovered(j) {
  if (!j.incident) return;
  self.postMessage({ type: 'diag', category: j.incident.category, status: j.incident.status, reconnect: 'reconnected', since: j.incident.since });
  j.incident = null;
}

/**
 * The job ended (the viewer left, another video) while the feed was down: a failed incident if it had been down a
 * minute already; a short gap at a normal stop is no failure.
 */
function gaveUp(j) {
  if (!j.incident) return;
  if (Date.now() - j.incident.since >= 60000) {
    self.postMessage({ type: 'diag', category: j.incident.category, status: j.incident.status, reconnect: 'failed', since: j.incident.since });
  }
  j.incident = null;
}

function connect(j) {
  if (job !== j || j.stopped) return;
  fetch(LIVE + '/negotiate?negotiateVersion=1', { method: 'POST', credentials: 'include' })
    .then(function (r) {
      // A refused negotiation is the server's answer, not the network's.
      if (!r.ok) { var e = new Error('negotiate: HTTP ' + r.status); e.category = 'http'; e.status = r.status; throw e; }
      return r.text();
    })
    .then(function (text) {
      var n;
      try { n = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) { e.category = 'parse'; throw e; }
      var ws = new WebSocket('wss://livetiming.formula1.com/signalrcore?id=' + encodeURIComponent(n.connectionToken || n.connectionId));
      var handshaken = false, announced = false;
      j.ws = ws;
      j.lastRx = Date.now();
      // SignalR clients drop a connection that has been silent for 30 s (the server pings every 15 s), and
      // one that never answers the handshake. A half-open socket never closes by itself.
      function reconnect() {
        trouble(j, 'timeout');
        ws.onclose = null;
        clearInterval(j.keepAlive);
        try { ws.close(); } catch (x) { /* closed */ }
        if (job === j && !j.stopped) setTimeout(function () { connect(j); }, 1000);
      }
      j.keepAlive = setInterval(function () {
        if (Date.now() - j.lastRx > 45000) return reconnect();
        if (handshaken) try { ws.send(JSON.stringify({ type: 6 }) + RS); } catch (x) { /* closed */ }
      }, 15000);
      ws.onopen = function () { ws.send(JSON.stringify({ protocol: 'json', version: 1 }) + RS); };
      ws.onmessage = function (e) {
        if (job !== j) return ws.close();
        j.lastRx = Date.now();
        var frames = String(e.data).split(RS).filter(Boolean).map(function (f) {
          try { return JSON.parse(f); } catch (x) { return null; }
        });
        if (!handshaken) {
          handshaken = true;
          frames.shift();
          ws.send(JSON.stringify({ type: 1, invocationId: '1', target: 'Subscribe', arguments: [FEEDS] }) + RS);
        }
        frames.forEach(function (msg) {
          if (!msg) return;
          if (msg.type === 3 && msg.result) {
            var live = msg.result.SessionInfo;
            // After an archive, only the same session's updates belong to it.
            if (j.afterArchive && live && live.Path && !samePath(live.Path, j.path)) { j.stopped = true; return ws.close(); }
            // Full state at subscribe time.
            var t = Date.now();
            FEEDS.forEach(function (f) { if (msg.result[f]) apply(f, t, msg.result[f]); });
            snapshot(t);
            recovered(j);
            if (!j.afterArchive && j.liveFrom == null) j.liveFrom = t;
            if (!announced) {
              announced = true;
              self.postMessage({ type: 'loaded', info: { type: j.info.Type, name: j.info.Name, live: true } });
              postMarkers(j);
            }
          } else if (msg.type === 1 && msg.target === 'feed' && msg.arguments) {
            var a = msg.arguments;
            apply(a[0], Date.parse(a[2]) || Date.now(), a[1]);
          }
        });
        // A live track status (or start) changes the seek bar's marks; after an archive, also before its own
        // 'loaded' (the archive's was sent).
        if (j.marksChanged && (announced || j.afterArchive)) postMarkers(j);
        // Within 3 s of the first unsnapshotted change; later messages (heartbeats) must not postpone it.
        if (!j.flushTimer) j.flushTimer = setTimeout(function () { j.flushTimer = null; flush(j); }, SNAPSHOT_MS);
      };
      ws.onclose = function () {
        clearInterval(j.keepAlive);
        if (job === j && !j.stopped) { trouble(j, 'disconnected'); setTimeout(function () { connect(j); }, 5000); }
      };
    })
    .catch(function (e) { trouble(j, (e && e.category) || 'network', e && e.status); setTimeout(function () { connect(j); }, 10000); });
}

self.onmessage = function (e) {
  var m = e.data;
  if (m.cmd === 'load') {
    if (job) { gaveUp(job); job.stopped = true; }
    start(m);
  } else if (m.cmd === 'query') {
    // clockT: the session clock is shown for another moment than the rest (it runs behind the tower on F1's graphics).
    var state = query(m.t), clock = m.clockT != null && state ? query(m.clockT, true) : null;
    if (clock) { state.remaining = clock.remaining; state.part = clock.part; state.beforeStart = clock.beforeStart; }
    self.postMessage({ type: 'state', id: m.id, state: state });
  } else if (m.cmd === 'stop') {
    if (job) { gaveUp(job); job.stopped = true; }
    if (job && job.ws) try { job.ws.close(); } catch (x) { /* closed */ }
    if (job) clearTimeout(job.flushTimer);
    job = null;
  }
};
