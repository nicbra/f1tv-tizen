/* Starts the app's background service (launcher/service.js; service/service.js does the work) and builds URLs through it. */
var StreamProxy = (function () {
  var BASE = 'http://127.0.0.1:18765';
  var vodSequence = 0;

  // A helper that accepts the connection but never answers (a wedged delegate) must not hang the player or the app's
  // start. Chromium 47 has no AbortController: each step races a timer, and a late answer is ignored.
  var PING_MS = 8000, LAUNCH_MS = 10000, ENSURE_MS = 20000, WRT_AFTER_MS = 8000, LAN_PORT = 18768;
  // The helper's own failures, with their cause for the recovery (js/failure.js): busy or not started is transient; a
  // manifest it refused is this video's.
  function helperError(message, cause) {
    var e = new Error(message);
    e.failure = cause;
    e.diag = { code: 'HELPER_ERROR', platform: null };
    return e;
  }

  function within(promise, ms, late) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { if (late) late(resolve, reject); else reject(helperError('helper did not answer', 'transient')); }, ms);
      promise.then(function (v) { clearTimeout(timer); resolve(v); }, function (e) { clearTimeout(timer); reject(e); });
    });
  }

  /*
   * A helper running from another install of the app (its shell's `package`; one without it predates this check): a
   * wrt:service copy outlives reinstalls, and ran 3 Dec code for two days on the QE55Q77A (2026-12-05). Asked once a run,
   * at the app's first ensure(), to end; the start that follows brings this install's. Only where the page's shell
   * knows its install (Launcher.package), so TVs with older installs ask nothing; only from the first ping of the run
   * (never once the app may be using the helper: the helper also refuses while it serves video). Resolves whether it
   * ended, within 8 s of its own.
   */
  var retireAsked = false, RETIRED = {};
  function retire(info) {
    if (typeof Launcher === 'undefined' || typeof Launcher.package !== 'string' || info.package === Launcher.package) return Promise.resolve(false);
    return within(fetch(BASE + '/helper/exit', { method: 'POST' }).then(function (r) { return r.ok ? r.json() : null; }), 3000)
      .then(function (said) {
        if (!said || !said.exiting) return false;
        // Gone once its port no longer answers (a few seconds at most), whatever it said.
        var until = Date.now() + 5000;
        return (function gone() {
          return fetch(BASE + '/ping', { cache: 'no-store' }).then(function () {
            if (Date.now() > until) return false;
            return new Promise(function (resolve) { setTimeout(resolve, 250); }).then(gone);
          }, function () { return true; });
        })();
      })
      .then(function (ended) {
        try { if (typeof Diag !== 'undefined' && Diag.note) Diag.note('helper.retired', { from: String(info.package || 'older'), to: Launcher.package, ended: ended }, 'info'); } catch (e) { /* no log */ }
        return ended;
      }, function () { return false; });
  }

  /**
   * Whether the helper answers, with this bundle's service code; each exchange within `ms`. mayRetire: the first ping
   * of the app's first ensure(), which then resolves RETIRED when it ended a helper from another install (see retire).
   */
  function ping(ms, mayRetire) {
    ms = ms || PING_MS;
    return within(fetch(BASE + '/ping', { cache: 'no-store' }).then(function (r) {
      if (!r.ok) return false;
      if (typeof Launcher === 'undefined') return true;
      return r.json();
    }), ms).catch(function () { return false; }).then(function (info) {
      if (!info || info === true) return info;
      // A late answer of a ping that timed out never gets here (within ignores it): nothing ends a helper in use.
      return (mayRetire ? retire(info) : Promise.resolve(false)).then(function (ended) {
        return ended ? RETIRED : within(Promise.resolve(current(info)), ms).catch(function () { return false; });
      });
    });
  }
  function current(info) {
    if (info.version === Launcher.version && info.ok) return true;
    // The fixed listener reloads the service delegate in place, preserving recovery routes.
    return fetch(BASE + '/launcher/restart?version=' + encodeURIComponent(Launcher.version), { method: 'POST' })
      .then(function (r) { if (!r.ok) return false; return r.json().then(function (info) { return info.version === Launcher.version; }); });
  }

  function helperId() {
    try { return tizen.application.getCurrentApplication().appInfo.packageId + '.Helper'; } catch (e) { return null; }
  }

  // The TV's error names (WebAPIException and the JS engine's) the diagnostics keep; any other is 'other'.
  var ERROR_NAMES = ['NotFoundError', 'SecurityError', 'InvalidValuesError', 'TypeMismatchError', 'UnknownError',
    'ServiceNotAvailableError', 'NotSupportedError', 'AbortError', 'TypeError', 'ReferenceError', 'SyntaxError'];
  function errorName(e) { var n = e && e.name; return ERROR_NAMES.indexOf(n) >= 0 ? n : 'other'; }

  /**
   * The usual start: launchAppControl with the service operation (Tizen 3 to the 2025 TVs). `seen` records what the TV
   * said: 'ok', 'refused' (+ launch_error), 'unavailable'; the caller sets 'no_answer' when it never calls back.
   */
  function launch(seen) {
    return new Promise(function (resolve) {
      var id = helperId();
      if (!id) { seen.launch = 'unavailable'; return resolve(); }
      try {
        tizen.application.launchAppControl(new tizen.ApplicationControl('http://tizen.org/appcontrol/operation/service'), id,
          function () { seen.launch = 'ok'; resolve(); },
          function (e) { seen.launch = 'refused'; seen.launch_error = errorName(e); resolve(); });
      } catch (e) { seen.launch = 'refused'; seen.launch_error = errorName(e); resolve(); }
    });
  }

  /*
   * Samsung's documented way for a web app to start its own service: wrt:service, startService(id), or the Service class
   * newer runtimes export instead. Reports from 2026 TVs (Tizen 10: TU43U8005H, M73H) and later 2025 firmware: the
   * launch above answers "ok" and nothing starts; this did (#7 is a 2026 M80H). Tried only when the usual launch hasn't
   * brought the helper up within WRT_AFTER_MS, so TVs where it works see no change. Older engines can't parse import():
   * it is compiled at run time (the app's CSP allows that), and any failure just means "not there".
   */
  function wrtStart(seen, needed) {
    var id = helperId(), loading;
    if (!id) { seen.wrt = 'no_api'; return Promise.resolve(); }
    seen.wrt = 'pending';   // until it says otherwise (a start that never settles stays this)
    try { loading = new Function('return import("wrt:service")')(); } catch (e) { seen.wrt = 'no_api'; return Promise.resolve(); }
    return Promise.resolve(loading).then(function (m) {
      var hasStart = !!m && typeof m.startService === 'function', hasClass = !!m && typeof m.Service === 'function';
      seen.wrt_exports = hasStart && hasClass ? 'both' : hasStart ? 'startService' : hasClass ? 'Service' : 'none';
      if (!hasStart && !hasClass) { seen.wrt = 'no_api'; return; }
      // The helper may have answered while the module loaded: then nothing is started (Codex review).
      if (!needed()) { seen.wrt = 'not_tried'; return; }
      var started = hasStart ? m.startService(id) : new m.Service(id).start();
      // Its promise may never settle (an M73H, Tizen 10): the pings decide; this notes what it said within 4 s.
      return within(Promise.resolve(started).then(function () { seen.wrt = 'started'; },
        function (e) { seen.wrt = 'start_failed'; seen.wrt_error = errorName(e); }), 4000, function (resolve) { seen.wrt = 'pending'; resolve(); });
    }).catch(function (e) {
      if (seen.wrt === 'pending') { seen.wrt = seen.wrt_exports ? 'start_failed' : 'no_api'; seen.wrt_error = errorName(e); }
    });
  }

  /*
   * What can be learned when the helper never answered (helper.unreachable in the diagnostics, Settings → About): how
   * 127.0.0.1 fails (refused: nothing listens; timeout; an answer not ours; ours but not ready, or its setup failed),
   * whether the helper process runs, and whether it answers on the TV's own network address (the shell's second
   * listener, /ping only: reports of loopback blocked per app on Tizen 9/10).
   */
  var diagnosis = null;
  function settleIn(promise, ms, fallback) { return within(promise, ms, function (resolve) { resolve(fallback); }); }
  function probeLoopback() {
    var t0 = Date.now();
    return settleIn(fetch(BASE + '/ping', { cache: 'no-store' }).then(function (r) {
      return r.text().then(function (text) {
        var info = null;
        try { info = JSON.parse(text); } catch (e) { /* not ours */ }
        if (!info || typeof info.ok !== 'boolean') return { outcome: 'other_answer' };
        return { outcome: info.ok ? 'answered' : 'not_ready', setupFailed: !!info.error };
      });
    }, function () { return { outcome: Date.now() - t0 < 2500 ? 'refused' : 'timeout' }; }).catch(function () { return { outcome: 'other_answer' }; }),
    4000, { outcome: 'timeout' });
  }
  function tvAddress() {
    return new Promise(function (resolve) {
      var ok = function (ip) { return typeof ip === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(ip) && ip !== '0.0.0.0' ? ip : null; };
      try { var ip = ok(webapis.network.getIp()); if (ip) return resolve(ip); } catch (e) { /* not there */ }
      function wired() {
        try { tizen.systeminfo.getPropertyValue('ETHERNET_NETWORK', function (n) { resolve(ok(n && n.ipAddress)); }, function () { resolve(null); }); }
        catch (e) { resolve(null); }
      }
      try {
        tizen.systeminfo.getPropertyValue('WIFI_NETWORK', function (w) { if (ok(w && w.ipAddress)) resolve(w.ipAddress); else wired(); }, wired);
      } catch (e) { wired(); }
    });
  }
  function probeLan() {
    return settleIn(tvAddress(), 3000, null).then(function (ip) {
      if (!ip) return 'no_address';
      var t0 = Date.now();
      return settleIn(fetch('http://' + ip + ':' + LAN_PORT + '/ping', { cache: 'no-store' }).then(function (r) { return r.ok ? 'answered' : 'other_answer'; },
        function () { return Date.now() - t0 < 2500 ? 'refused' : 'timeout'; }), 4000, 'timeout');
    });
  }
  function running() {
    var id = helperId();
    if (!id) return Promise.resolve('unknown');
    return settleIn(new Promise(function (resolve) {
      try {
        tizen.application.getAppsContext(function (list) {
          resolve((list || []).some(function (c) { return c && c.appId === id; }) ? 'yes' : 'no');
        }, function () { resolve('unknown'); });
      } catch (e) { resolve('unknown'); }
    }), 3000, 'unknown');
  }
  function diagnose(seen, waited) {
    var at = health;
    var safe = function (p, fallback) { return p.catch(function () { return fallback; }); };
    return Promise.all([safe(probeLoopback(), { outcome: 'other_answer' }), safe(probeLan(), 'timeout'), safe(running(), 'unknown')]).then(function (r) {
      // The helper answered meanwhile (an ask or a background check): nothing to report (Codex review).
      if (health !== at || !down) return null;
      var out = { launch: seen.launch, wrt_service: seen.wrt, waited_ms: Math.max(0, Math.min(120000, Math.round(waited))) };
      if (seen.launch_error) out.launch_error = seen.launch_error;
      if (seen.wrt_exports) out.wrt_exports = seen.wrt_exports;
      if (seen.wrt_error) out.wrt_error = seen.wrt_error;
      out.loopback = r[0].outcome;
      if (r[0].setupFailed) out.helper_setup = 'failed';
      out.lan = r[1];
      // A helper wrt:service started is not in the TV's list of running apps (one the usual launch started is; Q77A,
      // Tizen 6, 2026-12-03): after that start, "not listed" says nothing about it.
      out.running = r[2] === 'no' && (seen.wrt === 'started' || seen.wrt === 'pending') ? 'unknown' : r[2];
      diagnosis = out;
      try { if (typeof Diag !== 'undefined' && Diag.note) Diag.note('helper.unreachable', out, 'warn'); } catch (e) { /* no log */ }
      try { if (typeof DiagUpload !== 'undefined' && DiagUpload.helperUnreachable) DiagUpload.helperUnreachable(out); } catch (e) { /* none */ }
      return out;
    });
  }

  /*
   * A helper that didn't answer for a whole ensure() is down: the app plays on without it (only the ways that need it are
   * left out, js/ways.js `helper`; #7, a 2026 M80H whose helper never answered, looped on "Startup problem"). While down,
   * a call asks once, briefly, instead of waiting ENSURE_MS again, and the helper is asked again now and then in the
   * background (30 s, 1, 2, then every 5 min) so the ways come back when it does.
   */
  var down = false, recheck = null, rechecks = 0, RECHECK_MS = [30000, 60000, 120000, 300000];
  var health = 0;          // bumped by each ask and each answer: a failure seen by an older ask doesn't overrule a newer answer
  var asking = null;       // the full ensure() under way, shared by everyone who asks meanwhile
  function markDown(asked) {
    if (asked !== health) return;
    down = true;
    clearTimeout(recheck);
    recheck = setTimeout(function () {
      var mine = ++health;
      ping(2000).then(function (up) {
        if (mine !== health) return;
        if (up) return markUp();
        rechecks++;
        markDown(mine);
      });
    }, RECHECK_MS[Math.min(rechecks, RECHECK_MS.length - 1)]);
  }
  var ups = 0;   // answers found so far (any ensure or background check)
  function markUp() { health++; ups++; down = false; rechecks = 0; clearTimeout(recheck); }

  /**
   * Resolves once the helper answers. A start can take a while (a cold Node start, or an update being installed),
   * so it keeps asking for ENSURE_MS from the call, whether the pings are refused or hang. Known down: one brief ask.
   */
  function ensure() {
    if (down) {
      return ping(2000).then(function (up) {
        if (!up) throw helperError('Stream helper service did not start', 'transient');
        markUp();   // an answer is the news: what older asks still find out no longer counts
        return true;
      });
    }
    if (asking) return asking;
    var since = Date.now(), asked = ++health, seen = { launch: 'not_tried', wrt: 'not_tried' }, wrtTried = false, launched = 0, upsAt = ups;
    // Whether the helper answered anywhere since this ask began (this wait, a later ask or a background check).
    function answeredSince() { return ups !== upsAt; }
    function left() { return ENSURE_MS - (Date.now() - since); }
    // The first ask of a run may also retire a helper from another install (see retire): this wait then starts over.
    var first = !retireAsked;
    retireAsked = true;
    var p = asking = ping(PING_MS, first).then(function (up) {
      if (up === RETIRED) { since = Date.now(); up = false; }
      if (up) return true;
      // A launch that never calls back, or one refused, is not an answer either way: the pings decide.
      return within(launch(seen), LAUNCH_MS, function (resolve) { if (seen.launch === 'not_tried') seen.launch = 'no_answer'; resolve(); }).then(function () {
        launched = Date.now();
        return new Promise(function (resolve, reject) {
          (function wait() {
            if (left() <= 0) {
              diagnose(seen, Date.now() - since);
              return reject(helperError('Stream helper service did not start', 'transient'));
            }
            ping(Math.max(1000, Math.min(PING_MS, left()))).then(function (ok) {
              if (ok) return resolve(true);
              // The usual launch had WRT_AFTER_MS and this ping found nothing: the documented start, once, unless the TV
              // lists the helper as running. wrt:service beside a running helper starts a second copy (Q77A, 2026-12-03:
              // it waited for the port and took it over after a reinstall); a listed helper that doesn't answer is slow,
              // cut off from 127.0.0.1 or hung on the port, and a copy helps with none of these. Still started after
              // this wait gave up (a launch that never called back leaves little of it): the background checks find it.
              if (!wrtTried && Date.now() - launched >= WRT_AFTER_MS) {
                wrtTried = true;
                running().then(function (r) { if (r !== 'yes' && !answeredSince()) wrtStart(seen, function () { return !answeredSince(); }); });
              }
              setTimeout(wait, 250);
            });
          })();
        });
      });
    }).then(function (v) {
      if (asking === p) asking = null;
      markUp();
      return v;
    }, function (e) {
      if (asking === p) asking = null;
      markDown(asked);
      throw e;
    });
    return p;
  }

  /** shift: seconds behind live. langs: preferred { audio, text } language codes. */
  function manifest(url, shift, langs) {
    langs = langs || {};
    return BASE + '/mpd?u=' + encodeURIComponent(url) + (shift > 0 ? '&shift=' + Math.round(shift) : '') +
      (langs.audio ? '&audio=' + encodeURIComponent(langs.audio) : '') +
      (langs.text ? '&text=' + encodeURIComponent(langs.text) : '');
  }

  /**
   * Resolves { url, subtitles, surround }: the local manifest for AVPlay, the subtitles the app shows itself, and how
   * many 5.1 commentaries it has (langs.surround false: none).
   */
  function hdrManifest(stream, langs) {
    return ensure().then(function () { return HdrStream.build(stream, langs); }).then(function (built) {
      var target = BASE + '/vod/' + Date.now().toString(36) + '-' + (++vodSequence) + '.mpd';
      return fetch(target, { method: 'POST', body: built.mpd }).then(function (r) {
        if (!r.ok) throw helperError('Could not prepare HDR manifest', 'content');
        return { url: target, subtitles: built.subtitles, surround: built.surround || 0 };
      });
    });
  }

  /**
   * Live HDR: the official live manifest through the helper as usual (time shift, audio fix, languages),
   * with the HLG video in place of the SDR one, the 5.1 commentary where there is one (langs.surround false: none),
   * and without subtitle sets (the app shows those). Resolves { url, subtitles, surround }.
   */
  function hdrLive(stream, shift, langs) {
    return ensure().then(function () { return HdrStream.live(stream, { surround: !langs || langs.surround !== false }); }).then(function (built) {
      var id = Date.now().toString(36) + '-' + (++vodSequence);
      return fetch(BASE + '/hdr/' + id, { method: 'POST', body: built.adaptation }).then(function (r) {
        if (!r.ok) throw helperError('Could not prepare HDR manifest', 'content');
        var url = manifest(stream.widevineManifestUrl, shift, { audio: langs && langs.audio }) + '&hdr=' + id + '&notext=1';
        // A first pass through the helper, as AVPlay will make it: it checks the HLG swap, and warms the
        // helper's connection to the CDN (AVPlay gives up after ~5 s; 2026-10-31 Qualifying, right after
        // the helper restarted). A failure here is a temporary one: the app tries HDR once more.
        return fetch(url, { cache: 'no-store' }).then(function (check) {
          if (!check.ok) throw new Error('HDR live manifest answered ' + check.status);
          // The 5.1 the helper served (it leaves it out when the official audio can't carry it): a start counted
          // against the 5.1 must have had it.
          return check.text().then(function (mpd) {
            var served = (mpd.match(/<AdaptationSet\b[^>]*contentType="audio"[\s\S]*?<\/AdaptationSet>/g) || [])
              .filter(function (set) { return /codecs="(?:ac-3|ec-3)"/.test(set); }).length;
            return { url: url, subtitles: built.subtitles, surround: Math.min(built.surround || 0, served) };
          });
        });
      });
    });
  }

  /**
   * Multiview (experiment): the feeds' offers arranged in a layout by the helper (HdrStream.grid).
   * `at`: the start position in seconds, so the helper reads that segment first. `audio`: the place of the feed
   * whose commentary and subtitles play. Resolves { url, subtitles }.
   */
  function gridManifest(streams, layout, langs, at, audio) {
    var id = 'mv' + Date.now().toString(36) + '-' + (++vodSequence);
    return ensure().then(function () { return HdrStream.grid(streams, layout, { id: id, langs: langs, at: at, audio: audio || 0 }); }).then(function (built) {
      var target = BASE + '/vod/' + id + '.mpd';
      return fetch(target, { method: 'POST', body: built.mpd }).then(function (r) {
        if (!r.ok) throw helperError('Could not prepare multiview', 'content');
        return { url: target, subtitles: built.subtitles, id: id, surround: built.surround || 0 };
      });
    });
  }

  /**
   * Live multiview (experiment): the official live manifest through the helper, as for live HDR, with the
   * helper's grid as its video (HdrStream.liveGrid) and the sound feed's 5.1 where it fits. Resolves { url, subtitles, id, surround }.
   */
  function gridLive(stream, shift, langs) {
    var id = 'mv' + Date.now().toString(36) + '-' + (++vodSequence);
    var lead = stream.grid.audioPos || 0;
    return ensure().then(function () { return HdrStream.liveGrid(stream.grid.streams, stream.grid.layout, { id: id, langs: langs, audio: lead }); }).then(function (built) {
      return fetch(BASE + '/hdr/' + id, { method: 'POST', body: built.adaptation }).then(function (r) {
        if (!r.ok) throw helperError('Could not prepare multiview', 'content');
        // The sound feed's official live manifest: the grid follows its clock and numbering (all feeds share them).
        var url = manifest(stream.grid.streams[lead].widevineManifestUrl, shift, { audio: langs && langs.audio }) + '&hdr=' + id + '&notext=1';
        return fetch(url, { cache: 'no-store' }).then(function (check) {
          if (!check.ok) throw new Error('Multiview live manifest answered ' + check.status);
          return check.text().then(function (mpd) {
            var served = (mpd.match(/<AdaptationSet\b[^>]*contentType="audio"[\s\S]*?<\/AdaptationSet>/g) || [])
              .filter(function (set) { return /codecs="(?:ac-3|ec-3)"/.test(set); }).length;
            return { url: url, subtitles: built.subtitles, id: id, surround: Math.min(built.surround || 0, served) };
          });
        });
      });
    });
  }

  /** Multiview: the playing grid rearranged in the helper (HdrStream.regrid); the player keeps its manifest. */
  function regrid(stream, streams, layout, at, prepareOnly) {
    return HdrStream.regrid(streams, layout, { id: stream.grid.id, at: at, prepareOnly: prepareOnly });
  }

  /** How the helper keeps up with grid `id` (service.js gridStats), or null: for the diagnostics only. */
  function gridStats(id) {
    var ask = fetch(BASE + '/stitch/' + encodeURIComponent(id) + '/stats', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; });
    return within(ask, 2000).catch(function () { return null; });
  }

  return { ensure: ensure, isDown: function () { return down; }, diagnosis: function () { return diagnosis; }, manifest: manifest, hdrManifest: hdrManifest, hdrLive: hdrLive, gridManifest: gridManifest, gridLive: gridLive, regrid: regrid, gridStats: gridStats };
})();

// The helper's recent requests (CDN host, status, ms; no paths or tokens), added to warnings and errors.
if (typeof Diag !== 'undefined') {
  Diag.provideAsync('helper', function () {
    var ask = fetch('http://127.0.0.1:18765/log').then(function (r) { return r.ok ? r.json() : null; })
      .then(function (list) { return Array.isArray(list) ? list.slice(-15) : null; });
    return Promise.race([ask, new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 2000); })]);
  });
}
