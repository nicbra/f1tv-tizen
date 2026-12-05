/* Finds the session's timing archive and queries timing-worker.js at the video's timestamp. */
var Timing = (function () {
  var BASE = 'https://livetiming.formula1.com/static/';
  var SESSIONS = ['Practice 1', 'Practice 2', 'Practice 3', 'Qualifying', 'Sprint Qualifying', 'Sprint Shootout', 'Sprint', 'Race'];
  var worker = null;
  var loadedKey = null;
  var ready = false;
  var seq = 0;
  var waiting = {};
  var marks = null;     // the seek bar's marks from the worker: { starts: [{ t, label }], events: [{ kind, label, from, to }] }

  var incidents = {};   // timing incidents sent this session, per category (at most five each)

  /**
   * A timing failure or a recovered live feed, for the diagnostics upload (since: when it began, if it began earlier;
   * status: the HTTP status F1's server refused with).
   */
  function diagnose(category, reconnect, since, status) {
    if (typeof DiagUpload === 'undefined' || !DiagUpload.enabled()) return;
    if (since && !DiagUpload.covers(since)) return;   // it began before the viewer said yes
    var cats = ['network', 'timeout', 'http', 'parse', 'worker', 'archive_unavailable', 'disconnected', 'other', 'unknown'];
    if (cats.indexOf(category) < 0) category = 'other';
    incidents[category] = (incidents[category] || 0) + 1;
    if (incidents[category] > 5) return;
    var f = { error_category: category, reconnect_outcome: reconnect };
    if (category === 'http' && status >= 100 && status <= 599 && status === Math.floor(status)) f.http_status = status;
    DiagUpload.event('timing.feed_error', f, 'warn');
  }

  function onMessage(e) {
    var m = e.data;
    if (m.type === 'loaded') ready = true;
    else if (m.type === 'markers') marks = m.markers || null;
    else if (m.type === 'diag') diagnose(m.category, m.reconnect === 'reconnected' ? 'reconnected' : 'failed', m.since, m.status);
    else if (m.type === 'error') { diagnose(m.category || 'unknown', 'not_attempted', null, m.status); failed(loadedKey); }
    else if (m.type === 'state' && waiting[m.id]) { waiting[m.id](m.state); delete waiting[m.id]; }
  }

  /**
   * The timing archive's name for a session video's title, or the title if it names none. Besides
   * "Qualifying", F1 TV has "F1 Qualifying", "Qualifying Replay", "Sprint shootout",
   * "2018 Monaco Grand Prix - Full Race" and "2018 Australian GP - F1 FP2".
   */
  function sessionName(title) {
    var t = String(title || '').split(' - ').pop().replace(/^(F1|Full) /i, '').replace(/ Replay$/i, '')
      .replace(/^FP([123])$/i, 'Practice $1');
    return SESSIONS.filter(function (s) { return s.toLowerCase() === t.toLowerCase(); })[0] || t;
  }

  function supported(meta) {
    return !!meta && /FORMULA 1/i.test(meta.series || '') && SESSIONS.indexOf(sessionName(meta.title)) >= 0;
  }

  function isoDate(ms) { return new Date(ms).toISOString().slice(0, 10); }

  /** "2026-10-23T13:45:00-05:00" -> offset in ms (-5 h). */
  function trackOffset(iso) {
    var m = /([+-])(\d{2}):(\d{2})$/.exec(iso || '');
    return m ? (m[1] === '-' ? -1 : 1) * ((+m[2]) * 60 + (+m[3])) * 60000 : 0;
  }

  /**
   * Archive folder for a session: from the season index (by session key, then name), or built from the
   * meeting name and dates. Replays before 2021 have no start date, only the year.
   */
  function resolvePath(meta, token) {
    var year = +meta.year || new Date(meta.start).getUTCFullYear();
    var name = sessionName(meta.title);
    var auth = { headers: { Authorization: 'Bearer ' + token } };
    return fetch(BASE + year + '/Index.json', auth)
      .then(function (r) { return r.ok ? r.text() : ''; })
      .then(function (text) {
        var idx = text ? JSON.parse(text.replace(/^\uFEFF/, '')) : { Meetings: [] };
        var mt = idx.Meetings.filter(function (x) { return String(x.Key) === String(meta.meetingKey); })[0];
        var sessions = (mt ? mt.Sessions : []).filter(function (x) { return x.Path; });
        var s = sessions.filter(function (x) { return meta.sessionKey && String(x.Key) === String(meta.sessionKey); })[0] ||
          sessions.filter(function (x) { return x.Name.toLowerCase() === name.toLowerCase(); })[0];
        if (s) return s.Path;
        if (!meta.start) throw new Error('No timing archive for this session');
        // Not indexed (the current weekend, 2022, early 2024): folders are named after local session and race dates.
        var sessionDay = isoDate(meta.start + trackOffset(meta.endIso));
        var folder = function (raceDay) {
          // F1 TV says "Emilia-Romagna Grand Prix" (2024); the archive, Emilia_Romagna_Grand_Prix.
          return year + '/' + raceDay + '_' + meta.meeting.replace(/[ -]/g, '_') + '/' + sessionDay + '_' + name.replace(/ /g, '_') + '/';
        };
        if (meta.meetingEnd) return folder(isoDate(meta.meetingEnd));
        if (name === 'Race') return folder(sessionDay);
        // The race is on Sunday, or on Saturday (Bahrain and Saudi Arabia 2024, Las Vegas): take the folder that exists.
        var sunday = nextSunday(sessionDay), saturday = isoDate(Date.parse(sunday + 'T12:00:00Z') - 86400000);
        if (saturday < sessionDay) return folder(sunday);
        var exists = function (path) {
          return fetch(BASE + path + 'SessionInfo.jsonStream', auth).then(function (r) { return r.ok; }, function () { return false; });
        };
        return exists(folder(sunday)).then(function (ok) {
          return ok ? folder(sunday) : exists(folder(saturday)).then(function (sat) { return folder(sat ? saturday : sunday); });
        });
      });
  }

  function nextSunday(day) {
    var d = new Date(day + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + (7 - d.getUTCDay()) % 7);
    return isoDate(d.getTime());
  }

  /** Starts loading timing for a session. meta: { title, series, meeting, meetingKey, start, endIso, meetingEnd } */
  var failure = { key: null, at: 0 };

  /**
   * No timing for this session (2022 and others have none), or a network error: a load a minute
   * later tries again, not every feed switch.
   */
  function failed(key) {
    if (key == null || loadedKey !== key) return;
    loadedKey = null;
    failure = { key: key, at: Date.now() };
  }

  function load(meta, token, live) {
    if (!supported(meta)) { stop(); return; }
    var key = meta.meetingKey + '/' + meta.title;
    if (key === loadedKey || (key === failure.key && Date.now() - failure.at < 60000)) return;
    stop();
    loadedKey = key;
    if (!worker) {
      worker = (typeof Launcher !== 'undefined' ? Launcher.worker('js/timing-worker.js') : new Worker('js/timing-worker.js'));
      worker.onmessage = onMessage;
      worker.onerror = function () { diagnose('worker', 'not_attempted'); };
    }
    resolvePath(meta, token).then(function (path) {
      if (loadedKey === key) worker.postMessage({ cmd: 'load', path: path, token: token, live: !!live, start: +meta.start || 0 });
    }).catch(function () {
      // The real-time feed needs no archive path: a live session still gets its tower.
      if (live && loadedKey === key) worker.postMessage({ cmd: 'load', path: '', token: token, live: true });
      else failed(key);
    });
  }

  /**
   * Resolves with the timing state at UTC ms t, or null; clockT (optional): the session clock, its part and the start
   * as at that moment instead (the tower asks four times a second: one answer for both).
   */
  function query(t, clockT) {
    if (!ready || !worker) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var id = ++seq;
      var timer = setTimeout(function () { if (waiting[id]) { delete waiting[id]; resolve(null); } }, 2000);
      waiting[id] = function (state) { clearTimeout(timer); resolve(state); };
      worker.postMessage({ cmd: 'query', id: id, t: t, clockT: clockT == null ? null : clockT });
    });
  }

  function stop() {
    ready = false;
    marks = null;
    loadedKey = null;
    if (worker) worker.postMessage({ cmd: 'stop' });
  }

  var TRACK = { '2': 'Yellow flag', '4': 'Safety car', '5': 'Red flag', '6': 'Virtual safety car', '7': 'VSC ending' };

  /** short: without the total laps ("Lap 34"), for the seek bubble. */
  function label(s, short) {
    if (!s) return '';
    var parts = [];
    var mmss = function (sec) { var m = Math.floor(sec / 60), r = sec % 60; return (m < 10 ? '0' : '') + m + ':' + (r < 10 ? '0' : '') + r; };
    if (s.type === 'Race' && s.beforeStart) parts.push('Not started');
    else if (s.type === 'Race' && s.lap) parts.push('Lap ' + s.lap + (s.totalLaps && !short ? '/' + s.totalLaps : ''));
    else if (s.type === 'Qualifying') {
      var sprint = /sprint/i.test(s.name);
      parts.push((sprint ? 'SQ' : 'Q') + (s.part || 1) + (s.remaining != null ? ' · ' + mmss(s.remaining) + ' left' : ''));
    } else if (s.type === 'Practice') {
      parts.push((s.name || 'Practice').replace(/^Practice /, 'FP') + (s.remaining != null ? ' · ' + mmss(s.remaining) + ' left' : ''));
    }
    if (s.track && TRACK[s.track]) parts.push(TRACK[s.track]);
    return parts.join(' · ');
  }

  /** The loaded session's starts and flag stretches (UTC ms) for the seek bar, or null when no timing is loaded. */
  function markers() { return ready && marks ? marks : null; }

  return { load: load, query: query, stop: stop, label: label, supported: supported, sessionName: sessionName, markers: markers,
    isReady: function () { return ready; } };
})();
