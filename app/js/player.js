/*
 * AVPlay handles CBCS streams; Shaka handles clear replays with background feed switching.
 * License requests include F1's required headers.
 */
var Player = (function () {
  var engine = null;
  var engineName = null;
  var listeners = {};
  var els = { video: null, av: null };

  /** Diagnostics log (js/diag.js), when it is loaded. */
  function diag(kind, data, level) { if (typeof Diag !== 'undefined') Diag.note(kind, data, level); }
  function diagTrail(kind, data) { if (typeof Diag !== 'undefined') Diag.trail(kind, data); }
  function kbps(bps) { return bps > 0 ? Math.round(bps / 1000) : null; }

  function emit(name, arg, extra) { if (listeners[name]) listeners[name](arg, extra); }

  /** A stable code for a failure (js/failure.js): kept here for the diagnostics and older callers. */
  function errorInfo(e) { return Failure.info(e); }

  // Shaka reports two-letter languages, AVPlay three-letter ones; settings may hold either. Team radio
  // is "tea" in the replays' HLS and "teamradio" on AVPlay. The archive's 2001-2009 races (two-letter codes there too)
  // call the track sound "zxx" ("FX", "No linguistic content") in HLS and "cfx" ("FX") in DASH (25 of 69 races of
  // 2001/2007/2008/2009, e.g. 2007 Australia: "eng" and "cfx"), the newer streams "fx" (#8).
  var LANG3 = { en: 'eng', de: 'deu', fr: 'fra', nl: 'nld', pt: 'por', ja: 'jpn', es: 'spa', it: 'ita', tea: 'teamradio', zxx: 'fx', cfx: 'fx' };
  function lang3(l) { return LANG3[l] || l; }
  function sameLang(a, b) { return !!a && !!b && lang3(a) === lang3(b); }
  /**
   * The sound wanted for a stream. F1 puts F1 LIVE's commentary on every onboard besides its team radio, so an onboard
   * (alone, or the multiview's "Sound from" feed: app.js sets onboardSound) plays its own team radio unless the viewer
   * picked something else on an onboard (setting onboardAudio, kept apart from the commentary language).
   */
  function wantedAudio(s) { return Settings.get(s && s.onboardSound ? 'onboardAudio' : 'audio'); }
  /** The same as a manifest language code, for the helper's ordering (team radio is "tea" in F1's DASH and 2026 HLS). */
  function audioPref(s) { var l = lang3(wantedAudio(s)); return l === 'teamradio' ? 'tea' : l; }

  // Shaka (MSE/EME)

  var ShakaEngine = (function () {
    // Preload on the idle player, paused: the TV can only decode one video at a time.
    var slots = [];
    var cur = 0;
    var reloadedAt = 0;   // when reloadIfFrozen last loaded a frozen start again
    var licenseHeaders = {};
    var userPaused = false;
    var swapping = 0;   // the generation of a feed switch under way (the outgoing feed stays current until it is done)
    var generation = 0;     // bumped by every load, swap and unload, so late callbacks can tell they are stale

    /**
     * 4K HDR starts at the bandwidth this TV last measured on Shaka (70 %, 10-30 Mbit/s), so it can open at 2160p
     * rather than climbing from 1080p (the default 10 Mbit/s); SDR keeps the default.
     */
    var BW_KEY = 'f1tv.bandwidth';
    function startEstimate(slot, hdr) {
      var seen = 0;
      try { seen = +localStorage.getItem(BW_KEY) || 0; } catch (e) { /* no storage */ }
      slot.startedAt = hdr ? Math.max(10000000, Math.min(30000000, Math.round(seen * 0.7))) : 10000000;
      return slot.startedAt;
    }
    /** A slot's last measurement, slow ones too (the clamp applies when read); not Shaka's untouched start estimate. */
    function rememberBandwidth(slot) {
      try {
        var bw = slot && slot.p.getStats().estimatedBandwidth;
        if (bw > 0 && isFinite(bw) && Math.round(bw) !== slot.startedAt) localStorage.setItem(BW_KEY, String(Math.round(bw)));
      } catch (e) { /* no stats or storage */ }
    }
    function P() { return slots[cur].p; }
    function V() { return slots[cur].v; }

    /*
     * A multiview's picture area on screen ([x, y, w, h], set by the app, as AVPlay's display rect), used while a
     * stitched grid plays here (F1's player_tm feeds); other streams fill the screen.
     */
    var gridRect = null;
    /** Places a slot's video: in the grid rect while it holds a grid (slot.grid), else the whole screen. */
    function placeSlot(slot) {
      var r = slot.grid && gridRect;
      slot.v.style.left = r ? r[0] + 'px' : '';
      slot.v.style.top = r ? r[1] + 'px' : '';
      slot.v.style.width = r ? r[2] + 'px' : '';
      slot.v.style.height = r ? r[3] + 'px' : '';
    }
    function setGridRect(rect) { gridRect = rect; slots.forEach(placeSlot); }

    /*
     * Instant feed switches (js/combo.js): one master holds every feed, so a switch is a variant switch in this player.
     * Ahead: Shaka's own segment downloads in flight, so a switch can cancel the outgoing feed's (abortFor). Installed the
     * first time a combined master plays, as Shaka's https scheme. It held prefetched segments of other feeds too until
     * 2026-11-29: fetched beside a 4K feed they slowed its downloads, which its ABR measures, and the quality went up and
     * down (user); switches now download what they show.
     */
    var Ahead = (function () {
      var installed = false, inflight = [], aborted = [];
      function install() {
        if (installed) return;
        installed = true;
        var NE = shaka.net.NetworkingEngine, F = shaka.net.HttpFetchPlugin, X = shaka.net.HttpXHRPlugin;
        var net = F && F.isSupported && F.isSupported() ? F.parse : X.parse;
        NE.registerScheme('https', function (uri, request, type, progress, headersReceived, config) {
          var op = net(uri, request, type, progress, headersReceived, config);
          // Shaka's segment downloads in flight, with the stream they are for (the slot's request filter marks
          // them), so a feed switch can cancel the outgoing stream's (see abortFor).
          if (type === NE.RequestType.SEGMENT && op && op.promise && op.abort && request.f1Owner) {
            var entry = { uri: uri, owner: request.f1Owner, op: op, at: Date.now() };
            inflight.push(entry);
            var gone = function () { var i = inflight.indexOf(entry); if (i >= 0) inflight.splice(i, 1); };
            op.promise.then(gone, gone);
          }
          return op;
        }, NE.PluginPriority.APPLICATION, true);
      }
      /**
       * Cancels this slot's downloads for the outgoing streams (`streams`): Shaka flushes for a switch only once what it
       * is fetching for that type has arrived, and on a slow line a 2160p segment of the old feed (~12 MB), or a sound
       * segment, held switches for seconds (2026-11-23). Shaka takes an aborted download as it does its own.
       */
      function abortFor(slot, streams) {
        inflight.slice().forEach(function (e) {
          if (e.owner.slot !== slot || streams.indexOf(e.owner.stream) < 0) return;
          try { e.op.abort(); } catch (x) { /* done already */ }
          aborted.push({ uri: e.uri.replace(/^.*\//, ''), type: e.owner.type, ms: Date.now() - e.at });
          if (aborted.length > 10) aborted.shift();
        });
      }
      return { install: install, abortFor: abortFor,
        size: function () { return { inflight: inflight.length, aborted: aborted.slice() }; } };
    })();

    /** Feed number of a Shaka variant (track) of a combined master; -1 for other streams. */
    function feedOf(t) { return typeof FeedCombo !== 'undefined' && t && t.bandwidth != null ? t.bandwidth % FeedCombo.TAG : -1; }

    /**
     * ABR inside one feed of a combined master: Shaka's own manager, given only the playing feed's variants (the other
     * feeds' variants would look like qualities of the same video to it).
     */
    function FeedAbr(k, slot) { this.inner = new shaka.abr.SimpleAbrManager(); this.all = []; this.k = k; this.slot = slot; this.audio = null; this.cap = 0; }
    ['init', 'stop', 'release', 'enable', 'disable', 'segmentDownloaded', 'trySuggestStreams', 'getBandwidthEstimate',
      'playbackRateChanged', 'setMediaElement', 'setCmsdManager', 'configure', 'chooseVariant'].forEach(function (m) {
      FeedAbr.prototype[m] = function () { var f = this.inner[m]; return typeof f === 'function' ? f.apply(this.inner, arguments) : undefined; };
    });
    FeedAbr.prototype.mine = function () {
      // Never another feed's. Shaka hands ABR the variants of one sound (the DEFAULT one at a load, the selected one's
      // after a switch): when those hold none of this feed's, this feed's own from the manifest, with the sound it plays
      // (or its first), playable ones only.
      var k = this.k, audio = this.audio, own = this.all.filter(function (v) { return feedOf(v) === k; });
      if (own.length) return own;
      var m = null;
      try { m = this.slot && this.slot.p.getManifest(); } catch (e) { m = null; }
      // Playable as Shaka counts it (StreamUtils): allowed, and not disabled for a while after a failed download.
      var mine = ((m && m.variants) || []).filter(function (v) {
        return feedOf(v) === k && v.allowedByApplication !== false && v.allowedByKeySystem !== false && !(v.disabledUntilTime > 0);
      });
      var withSound = mine.filter(function (v) { return v.audio === (audio || (mine[0] && mine[0].audio)); });
      return withSound.length ? withSound : mine;
    };
    FeedAbr.prototype.setVariants = function (v) { this.all = v || []; return this.inner.setVariants(this.capped(this.mine())); };
    /** At most `cap` rows high while set (0: no cap), but never nothing. */
    FeedAbr.prototype.capped = function (list) {
      var cap = this.cap, low = cap ? list.filter(function (v) { return !v.video || (v.video.height || 0) <= cap; }) : list;
      return low.length ? low : list;
    };
    FeedAbr.prototype.setCap = function (h) { this.cap = h || 0; this.inner.setVariants(this.capped(this.mine())); };
    /** The feed (and the sound stream it plays: Shaka's variant.audio) ABR chooses within from now on. */
    FeedAbr.prototype.setFeed = function (k, audio) { this.k = k; this.audio = audio || null; this.inner.setVariants(this.capped(this.mine())); };

    /** What a slot loads: a combined master (its copy that starts at the stream's feed), or the stream's own URL. */
    function srcOf(stream) {
      if (stream.gridUrl && stream.grid && stream.grid.player === 'shaka') return stream.gridUrl;
      if (!stream.combo) return stream.url;
      return typeof FeedCombo !== 'undefined' && FeedCombo.startAt && stream.combo.info ? FeedCombo.startAt(stream.combo.info, stream.combo.k) : stream.combo.uri;
    }
    function mimeOf(stream) { return stream.combo ? 'application/x-mpegurl' : undefined; }

    /**
     * HLG must be a constraint, not just a preference: Shaka can otherwise select an SDR variant
     * from F1's mixed master after a seek or an adaptation, making the TV change picture modes.
     * Leave media playlists, audio, subtitles, clocks and signed URIs as supplied by F1.
     */
    function hlgMaster(master) {
      if (!/^#EXTM3U\s/.test(master) || !/^#EXT-X-STREAM-INF:/m.test(master)) return master;
      var lines = master.split(/\r?\n/), out = [], keep = true, variants = 0;
      lines.forEach(function (line) {
        if (/^#EXT-X-STREAM-INF:/.test(line)) {
          var range = '', re = /(?:^|,)\s*([\w-]+)=("[^"]*"|[^,]*)/g, m;
          while ((m = re.exec(line.slice(18)))) {
            if (m[1] === 'VIDEO-RANGE') range = m[2].replace(/^"|"$/g, '').trim();
          }
          keep = range === 'HLG';
          if (keep) { variants++; out.push(line); }
        } else if (/^#EXT-X-I-FRAME-STREAM-INF:/.test(line)) {
          // Trick-play renditions do not always declare their colour range.
        } else if (line.trim() && line.trim().charAt(0) !== '#') {
          if (keep) out.push(line);
          keep = true;
        } else {
          out.push(line);
        }
      });
      if (!variants) throw new Error('HDR playlist has no HLG variants');
      return out.join('\n');
    }

    function makeSlot(video) {
      var player = new shaka.Player();
      var slot = { p: player, v: video, hdr: false };
      return player.attach(video).then(function () {
        // The licence of the load under way is in (reloadIfFrozen): it can come before load() resolves, so the latch is
        // the slot's, cleared before each load (Codex review 2026-11-29).
        player.addEventListener('drmsessionupdate', function () { slot.licensed = true; });
        player.getNetworkingEngine().registerRequestFilter(function (type, request, context) {
          var types = shaka.net.NetworkingEngine.RequestType;
          // Which slot and stream a segment download is for (Ahead.abortFor cancels the outgoing stream's at a switch).
          if (type === types.SEGMENT && context && context.stream) request.f1Owner = { slot: slot, stream: context.stream, type: context.type || '' };
          // Key requests get the tokens only from F1's own server, whatever address a playlist names.
          var add = type === types.LICENSE ? licenseHeaders :
            type === types.KEY && /^https:\/\/f1tv\.formula1\.com\//.test(request.uris[0] || '') ? slot.keyHeaders : null;
          if (add) Object.keys(add).forEach(function (k) { if (add[k]) request.headers[k] = add[k]; });
        });
        player.getNetworkingEngine().registerResponseFilter(function (type, response) {
          if (!slot.hdr || type !== shaka.net.NetworkingEngine.RequestType.MANIFEST) return;
          var text = shaka.util.StringUtils.fromUTF8(response.data);
          response.data = shaka.util.StringUtils.toUTF8(hlgMaster(text));
        });
        // Only what stops playback is an error for the app: a recoverable one (Shaka switches variant or retries) is
        // noted, or a working stream would be given up and counted as failed.
        player.addEventListener('error', function (ev) {
          if (slots[cur] !== slot) return;
          var d = ev.detail || {};
          if (d.severity === 1) return diag('player.recoverable', { code: d.code, category: d.category }, 'info');
          // Not one of Shaka's own errors (an exception inside it or a hook): what and where, for the log.
          if (d.code == null) diag('player.error-unknown', { name: String(d.name || ''), message: String(d.message || d).slice(0, 200),
            stack: String(d.stack || '').slice(0, 700), combo: !!slot.combo }, 'error');
          emit('error', describe(d), errorInfo(d));
        });
        player.addEventListener('buffering', function (ev) { if (slots[cur] === slot) emit('buffering', ev.buffering); });
        video.addEventListener('ended', function () { if (slots[cur] === slot && !(swapping && swapping === generation)) emit('ended'); });
        return slot;
      });
    }

    /**
     * F1's WebVTT cuts a subtitle at a segment's end and repeats it whole in the next segment, and
     * Shaka keeps both copies, so the line showed twice. Some subtitles are cut to 1 ms and never
     * showed. Merges the repeats and shows the cut ones for up to 3 s, until the next subtitle.
     */
    function tidyCues(track) {
      if (track.kind !== 'subtitles' && track.kind !== 'captions') return;   // not metadata tracks
      var list = function () { return Array.prototype.slice.call(track.cues || []); };
      var seen = {};
      list().forEach(function (c) {
        var key = Math.round(c.startTime * 1000) + '|' + c.text, first = seen[key];
        if (!first) { seen[key] = c; return; }
        if (c.endTime > first.endTime) first.endTime = c.endTime;
        track.removeCue(c);
      });
      // F1's live subtitles sometimes come twice, the second copy 0.5 s later (Pre-Qualifying Show, Abu Dhabi
      // 2026-12-05: 13 of 1123 changes): the line twice, then the old and the new one together, on two lines far apart
      // (user). The later copy of a line still showing goes; the first keeps its end (it would overlap the next line).
      var byText = {};
      list().forEach(function (c) {
        var before = byText[c.text];
        if (before && c.startTime > before.startTime && c.startTime - before.startTime < 1 && c.startTime < before.endTime) {
          track.removeCue(c);
          return;
        }
        byText[c.text] = c;
      });
      var cues = list();
      cues.forEach(function (c, i) {
        if (!c.f1Cut && c.endTime - c.startTime >= 0.1) return;
        c.f1Cut = true;   // rechecked as later subtitles arrive
        var next = cues.slice(i + 1).filter(function (n) { return n.startTime > c.startTime; })[0];
        c.endTime = Math.min(c.startTime + 3, next ? next.startTime : Infinity);
      });
    }

    function init() {
      shaka.polyfill.installAll();
      var Simple = shaka.text && shaka.text.SimpleTextDisplayer;
      if (Simple && !Simple.prototype.append.f1Tidy) {
        var append = Simple.prototype.append;
        Simple.prototype.append = function (cues) {
          append.call(this, cues);
          slots.forEach(function (s) { Array.prototype.forEach.call(s.v.textTracks || [], tidyCues); });
        };
        Simple.prototype.append.f1Tidy = true;
      }
      // No autoplay: an element that starts by itself grabs the TV's single video decoder.
      els.video.autoplay = false;
      var second = els.video.cloneNode(false);
      second.id = 'video2';
      second.classList.add('hidden');
      els.video.parentNode.insertBefore(second, els.video.nextSibling);
      return Promise.all([makeSlot(els.video), makeSlot(second)]).then(function (s) { slots = s; });
    }

    function describe(err) {
      if (!err) return 'Unknown playback error';
      if (err.category === shaka.util.Error.Category.DRM) return 'DRM error ' + err.code;
      // An exception rather than a Shaka error: its message ("Playback error undefined" said nothing).
      if (err.code == null && err.message) return 'Playback error: ' + String(err.message).slice(0, 120);
      return 'Playback error ' + err.code + (err.data && err.data[0] ? ': ' + String(err.data[0]).slice(0, 120) : '');
    }

    var SURROUND = 6;
    // Live HLS (F1's Tiledmedia offer): Shaka starts this many segments (each rounded up: 6 s for F1's 5.76 s) behind
    // the playlist's end, unless the playlist says HOLD-BACK. Shaka's default, 3, played ~46 s behind real time
    // (F1 Academy, 2026-11-22; AVPlay's live DASH ~30 s). Fewer may stall when F1 publishes a segment late: to be
    // measured at a live session (Player.setHlsLiveSegments in DevTools; the next load uses it).
    var hlsLiveSegments = 3, comboCodecSwitch = null;

    function configure(slot, stream) {
      var player = slot.p;
      slot.hdr = stream.hdr === true;
      licenseHeaders = stream.licenseHeaders || {};
      // AES-128 HLS key requests (F1's Tiledmedia offer): the account's tokens, per slot (a feed switch configures the
      // incoming slot while the outgoing one may still fetch a key).
      slot.keyHeaders = (stream.hlsAes && stream.keyHeaders) || {};
      var drm = stream.licenseUrl ? { servers: { 'com.widevine.alpha': stream.licenseUrl } } : {};
      player.resetConfiguration();
      slot.combo = stream.combo || null;
      slot.abr = null;
      if (slot.combo) {
        Ahead.install();
        player.configure('abrFactory', function () { return (slot.abr = new FeedAbr(slot.combo.k, slot)); });
        // Shaka's default on Tizen is 'reload' (a MediaSource reset when the sound codec changes: F1 LIVE's AC-3 5.1
        // <-> another feed's AAC): such switches took 1.7-2.5 s; with 'smooth' (SourceBuffer.changeType) 0.5-1.4 s
        // (QE55Q77A, 2026-11-23). The default stays: Dolby Digital takes the TV's own audio path (a muted element still
        // played it), and whether 'smooth' keeps its sound is unheard; a reset starts the 5.1 alone, like a fresh load,
        // which played with sound. Settable for listening tests (Player.setComboCodecSwitch('smooth')).
        if (comboCodecSwitch) player.configure('mediaSource.codecSwitchingStrategy', comboCodecSwitch);
      }
      player.configure({
        drm: drm,
        preferredVideoHdrLevel: stream.hdr ? 'HLG' : 'AUTO',
        // 5.1 where the offer has it: F1's own shows and the F1 LIVE feed of sessions carry AC-3 5.1 (English, F1 LIVE
        // also Spanish) beside the stereo AAC in the Apple TV HDR offer; other feeds and offers are stereo (2026-11-21).
        // Shaka takes the most channels up to this, and stereo where nothing else exists; codecs the TV can't decode
        // are left out by Shaka itself.
        preferredAudioChannelCount: SURROUND,
        // Keep recent video for backward seeks. A 10 Mbit/s estimate starts F1 streams at 1080p.
        // 4K HDR keeps less: 30 s ahead at 2160p (~17 Mbit/s) filled the TV's video buffer, and Shaka then dropped 2160p
        // for 30 s at a time (LV Qualifying, 2026-11-21: 2160p ~27 s, 1620p ~30 s, over and over); 15 + 10 s held 2160p.
        // alwaysStreamText: a multiview's subtitles stay hidden in the video (the app draws them, relayCues) but load.
        streaming: { alwaysStreamText: !!stream.grid, bufferingGoal: stream.hdr ? 15 : 30, rebufferingGoal: 1, bufferBehind: stream.hdr ? 10 : 90,
          retryParameters: { maxAttempts: 4, baseDelay: 1000, backoffFactor: 2 } },
        abr: { enabled: true, defaultBandwidthEstimate: startEstimate(slot, stream.hdr), useNetworkInformation: false, switchInterval: 4 },
        // F1's DASH says minBufferTime PT30S, and Shaka waits for max(that, rebufferingGoal) at playbackRate 0 before
        // playing: a live start ~25 s from the edge can't buffer 30 s, so it sat frozen ~10 s (Las Vegas FP1, 2026-11-20).
        // disableClosedCaptionsDetection: a master that declares no CLOSED-CAPTIONS made Shaka download the first
        // segment of the video playlist and parse it for CEA-608 before anything else: every F1 master but the
        // 2018-2020 TS ones, which declare theirs (still read). Live Qatar 2026, player_tm 2160p: an 11 MB segment from
        // the window's start (~1.9 s), ~1 s parsing it, then the live segment: picture 7.8 s after the request, 4.7 s
        // without. No F1 video in the stream library carries undeclared captions (GA94 scan, 2026-11-29).
        manifest: { hls: { ignoreManifestProgramDateTime: false, liveSegmentsDelay: hlsLiveSegments, disableClosedCaptionsDetection: true },
          dash: { ignoreMinBufferTime: true } }
      });
    }

    function slotOf(player) { return slots.filter(function (x) { return x.p === player; })[0] || null; }

    function codecFamily(c) { return String(c || '').split('.')[0]; }

    /*
     * The sound codec playing, which a feed switch keeps between versions of the same channel count. A change between
     * Dolby Digital 5.1 (F1 LIVE, and TRACKER/DATA on its sound) and AAC stereo needs a new MediaSource on this TV
     * (Shaka's 'reload'; 'smooth' showed the new feed, then stuck): ~3 s and another freeze from the segment start, where
     * a switch keeping the codec takes 0.4-0.9 s (2026-11-24). F1 LIVE after a stereo feed still plays its 5.1: the user
     * chose 5.1 over the faster switch (2026-12-05; it kept stereo until the video started again before).
     */
    function keptCodec(player) { var a = activeTrack(player); return a ? a.audioCodec || null : null; }

    /** A combined master's variant tracks of feed k (all its qualities and sounds). */
    function feedTracks(player, k) { return player.getVariantTracks().filter(function (t) { return feedOf(t) === k; }); }

    /**
     * In a combined master, feed k's variant with sound `want` (its most channels up to SURROUND) at the height `h`
     * (else the nearest): selectAudioLanguage would pick any feed's variant with that language. `codec`: the sound
     * codec playing, kept among the feed's versions with that many channels (see keptCodec).
     */
    function comboPick(player, k, want, h, codec) {
      var mine = feedTracks(player, k), lang = mine.filter(function (t) { return sameLang(t.language, want); });
      var pool = lang.length ? lang : mine;
      if (!pool.length) return null;
      var ch = Math.max.apply(Math, pool.map(function (t) { return Math.min(t.channelsCount || 2, SURROUND); }));
      pool = pool.filter(function (t) { return Math.min(t.channelsCount || 2, SURROUND) === ch; });
      var same = codec ? pool.filter(function (t) { return codecFamily(t.audioCodec) === codecFamily(codec); }) : [];
      if (same.length) pool = same;
      return pool.slice().sort(function (a, b) { return Math.abs((a.height || 0) - h) - Math.abs((b.height || 0) - h); })[0];
    }

    /** Shaka matches languages loosely but not "tea" to "teamradio" (2024 HLS): use the stream's own code. */
    function selectAudio(player, want) {
      var slot = slotOf(player);
      if (slot && slot.combo) {
        var active = player.getVariantTracks().filter(function (t) { return t.active; })[0];
        var t = comboPick(player, slot.combo.k, want, active ? active.height : 1080);
        if (t && !t.active) try {
          if (slot.abr) slot.abr.audio = (variantOf(player, t) || {}).audio || null;   // its ABR stays with this sound
          player.selectVariantTrack(t, true, 0.5);
        } catch (e) { /* not loaded */ }
        return;
      }
      var have = [];
      try { have = player.getAudioLanguages(); } catch (e) { /* not loaded */ }
      var code = have.filter(function (l) { return sameLang(l, want); })[0] || langOf(want);
      try { player.selectAudioLanguage(code, '', SURROUND); } catch (e) { /* single track */ }
    }

    function applyPrefs(player, stream) {
      selectAudio(player, wantedAudio(stream));
      textTrack(player, Settings.get('subtitles'), !!(stream && stream.grid));
    }

    /*
     * A multiview's subtitles: the video shows the grid under the app's frames, so Shaka's own rendering would sit behind
     * them, at the bottom of the whole picture. As from AVPlay, the app draws them (its box, under the big feed): Shaka's
     * track stays hidden (its cues still turn active) and each change of what shows goes to the app.
     */
    function relayCues(slot) {
      if (slot.cueRelay) { slot.cueRelay.track.removeEventListener('cuechange', slot.cueRelay.fn); slot.cueRelay = null; }
      if (!slot.grid) return;
      var track = Array.prototype.filter.call(slot.v.textTracks || [], function (t) { return t.label === 'Shaka Player TextTrack'; })[0];
      if (!track) return;
      var fn = function () {
        if (slots[cur] !== slot) return;
        var cues = Array.prototype.slice.call(track.activeCues || []);
        var text = cues.map(function (c) { return c.text; }).filter(Boolean).join('\n');
        var end = Math.max.apply(Math, cues.map(function (c) { return c.endTime; }).concat([0]));
        emit('subtitle', text ? { text: text, ms: Math.max(500, Math.round((end - slot.v.currentTime) * 1000)) } : { text: '' });
      };
      track.addEventListener('cuechange', fn);
      slot.cueRelay = { track: track, fn: fn };
    }

    function load(stream, startTime) {
      return renewStuck().then(function () { return loadSlot(stream, startTime); });
    }

    /*
     * The stream helper's clear multiview on Shaka (app.js gridPlayer): the helper builds the grid's DASH manifest for
     * this start, as for AVPlay (StreamProxy.gridManifest: the helper's stitched picture and F1's own commentary), and the
     * app draws its subtitles from the WebVTT playlists of the sound feed (ttml.js, on this video's clock), as from AVPlay.
     * player_tm's grid comes ready from the app (mvTmPrepare).
     */
    function gridReady(stream, startTime) {
      if (!stream.grid || stream.grid.player !== 'shaka') return Promise.resolve();
      var prefs = { audio: audioPref(stream), text: lang3(Settings.get('subtitles')), surround: !stream.noSurround };
      return StreamProxy.gridManifest(stream.grid.streams, stream.grid.layout, prefs, startTime, stream.grid.audioPos || 0).then(function (prepared) {
        stream.gridUrl = prepared.url;
        stream.grid.id = prepared.id;
        stream.surround = prepared.surround || 0;
        stream.gridSubtitles = prepared.subtitles || [];
      });
    }

    function stopCaptions(slot) {
      if (slot && slot.captions) { slot.captions.stop(); slot.captions = null; }
    }

    /** The app's own subtitles for a slot that plays the helper's grid (gridReady), in the language set. */
    function startCaptions(slot, stream) {
      stopCaptions(slot);
      var list = stream.grid && stream.grid.player === 'shaka' ? stream.gridSubtitles : null;
      if (!list || !list.length || typeof Ttml === 'undefined') return;
      slot.captions = Ttml.reader(list, {
        position: function () { var t = slot.v.currentTime; return slots[cur] === slot && t > 0 ? t : null; },
        show: function (cue) { if (slots[cur] === slot) emit('subtitle', cue); },
        same: sameLang
      });
      slot.captions.select(Settings.get('subtitles') || null);
    }

    function loadSlot(stream, startTime) {
      var slot = slots[cur], gen = ++generation;
      slots.forEach(stopCaptions);
      if (!stream.grid || stream.grid.player !== 'shaka') return loadPrepared(slot, gen, stream, startTime);
      return gridReady(stream, startTime).then(function () {
        if (gen !== generation) throw new Error('cancelled');
        return loadPrepared(slot, gen, stream, startTime);
      });
    }

    function loadPrepared(slot, gen, stream, startTime) {
      slot.grid = !!stream.grid;
      placeSlot(slot);
      configure(slot, stream);
      slot.v.muted = false;
      slot.v.classList.remove('hidden');
      userPaused = false;
      slot.moved = false;   // a seek or pause since this load (seekTo, pause): a frozen reload keeps that moment
      slot.licensed = false;
      startAtSegment(slot, stream, startTime);
      return slot.p.load(srcOf(stream), startTime == null ? null : startTime, mimeOf(stream)).then(function () {
        applyPrefs(slot.p, stream);
        relayCues(slot);
        startCaptions(slot, stream);
        // Resetting another video element can cancel play(); keepPlaying retries it.
        var started = playVideo(slot.v);
        keepPlaying(slot.v, 5000);
        if (stream.hdr || stream.cenc) reloadIfFrozen(slot, stream, startTime, gen);
        // play() resolves only once the video plays: a start that never gets there (no decodable data) must still end
        // the load, so the app's start watch runs and falls back (Codex review 2026-11-22).
        return started && Promise.race([started.catch(function () {}), new Promise(function (r) { setTimeout(r, 3000); })]);
      });
    }

    /*
     * A live start at the live point begins where its first segment begins. Shaka starts liveSegmentsDelay segments from
     * the end, anywhere inside a segment, often seconds in: the TV then decoded those seconds before the first picture,
     * showed it with ~1-2 s ahead and decoded nothing more until the next segment was in (live Qatar 2026, player_tm
     * 2160p: the start 0.8 s before its segment's end; no frame decoded for 1.7 s after the first picture while the
     * clock ran on). Shaka's own startAtSegmentBoundary started live HLS at the window's start instead (it snaps from
     * position 0 when no start is given). So at Shaka's start seek the start moves back to the first video segment's
     * start (0-5.76 s further from the edge; a key frame and a whole segment ahead): picture 4.5-5.3 s after the
     * request, frames decoded throughout (same evening). Every live load at the live point: first loads, frozen reloads
     * at LIVE and feed switches made at LIVE (ownLive).
     */
    var SNAP_WAIT_MS = 5000;   // startAtSegment: how long a start seek waits for the first video data

    function startAtSegment(slot, stream, startTime) {
      if (slot.snapOff) slot.snapOff();
      if (startTime != null || !(stream.info && stream.info.dynamic)) return;
      var v = slot.v, p = slot.p, until = Date.now() + 30000, timer = null, base = framesOf(v), started = false;
      // Only Shaka's start seek: before this load's first decoded frame (a count that restarts with the load, or one
      // that carries on: Codex review 2026-11-29), never once it plays (Shaka makes no start seek when the playhead is
      // already there, and a later automatic seek, a gap jump say, must not rewind what showed).
      function decoded() { var n = framesOf(v); return n < base ? n : n - base; }
      function armed() { return slot.snapOff === off && !slot.moved && Date.now() <= until && decoded() === 0; }
      function on() {
        // Any seek after Shaka's start seek, while it waits for the video data, ends it.
        if (started) return off();
        started = true;
        if (!armed() || !p.isLive()) return off();
        var t = v.currentTime, waited = 0;
        (function look() {
          timer = null;
          if (!armed()) return off();
          // The video buffer's own ranges: the element's can read empty while the TV takes in a large append (2160p
          // TS). Its first range starts at the first segment's start even while only part of the segment is in.
          var r = null;
          try { r = (p.getBufferedInfo().video || []).filter(function (x) { return x.start <= t && t - x.start < 10; })[0]; } catch (e) { /* none */ }
          if (!r) {
            // An init segment (DASH, CMAF) can bring the start seek before the first video data: wait for it a while.
            if ((waited += 100) <= SNAP_WAIT_MS) timer = setTimeout(look, 100);
            else off();
            return;
          }
          off();
          if (t - r.start < 0.2) return;   // at its start already
          diag('player.live_start', { from: Math.round(t * 10) / 10, back: Math.round((t - r.start) * 10) / 10 }, 'info');
          v.currentTime = r.start + 0.02;
        })();
      }
      function off() {
        v.removeEventListener('seeking', on);
        v.removeEventListener('playing', off);
        if (timer) clearTimeout(timer);
        timer = null;
        if (slot.snapOff === off) slot.snapOff = null;
      }
      slot.snapOff = off;
      v.addEventListener('seeking', on);
      v.addEventListener('playing', off);
    }

    // reloadIfFrozen: checked every FROZEN_STEP until the first frame (at most FROZEN_UNTIL_MS); frozen once seen for
    // FROZEN_MS in a row, or as long as a seek's decode-ahead up to FROZEN_MAX_MS (counted in steps, so a late timer
    // only makes it later). Until the first frame, not 15 s: on a slow line the first segment came 14.5 s after the
    // request and froze at 15.5 s, after the checks had stopped; the start watch gave up at 29 s and fell back to SDR
    // (live Post-Race Show, 2026-11-29).
    var FROZEN_STEP = 500, FROZEN_MS = 1500, FROZEN_MAX_MS = 4500, FROZEN_UNTIL_MS = 30000;

    /**
     * The first HDR video after the app starts can stay frozen on this TV (the screen switching to
     * HDR, presumably): data buffered, not one frame decoded. Loading it again starts it. The first
     * encrypted (cenc) video after the start stalls earlier, at readyState 1 (the browser's DRM
     * starting up, presumably); loading it again plays it too (Mexico FP3 replay, 2026-10-31). Still seen on
     * 2026-11-29: the app's own resume at launch froze 3 of 4 times (player_tm, readyState 1, seeking, 5-11 s
     * buffered, 0 frames), starts the viewer made right after launch 0 of 5.
     */
    function reloadIfFrozen(slot, stream, startTime, gen) {
      var done = false, ms = 0, since = -1;
      function frozen(ms) {
        var q = slot.v.getVideoPlaybackQuality ? slot.v.getVideoPlaybackQuality() : null;
        if (!q || q.totalVideoFrames > 0) return false;
        // Seconds of data, ready to play, playing, and not one frame (the first player_tm start after launch,
        // 2026-11-22: readyState 4, 5.8 s buffered, 0 frames; its reload then took 12 s, which the app's 25 s start
        // watch only just allowed), or a seek stuck with data under the playhead (the TS start of 2026-11-19 and
        // player_tm resumes, 2026-11-22 and 2026-11-29: readyState 1, seeking, 5-23 s buffered around it, 0 frames for
        // 26 s; seeking to the segment's start didn't help, loading again did; the data can come seconds after the
        // start). cenc only once its licence is in: before, the data waits for the key.
        // How long it must stay so (ms): a seek first decodes from its range's key frame up to the playhead, unshown,
        // which a TV that doesn't count those frames (or a slower one) spends with 0 frames: at least that long, as
        // video seconds at real time (this TV counts them: 3.9 s of 2160p in 1.2 s), but never past the old 5 s.
        // A seek first, whatever readyState says while it decodes (Codex review 2026-11-29).
        var licensed = !stream.cenc || slot.licensed;
        var into = licensed ? stuckSeeking(slot.v) : -1;
        if (into >= 0) return Math.max(FROZEN_MS, Math.min(FROZEN_MAX_MS, Math.ceil(into * 1000)));
        if (licensed && !slot.v.seeking && slot.v.readyState >= 4 && !slot.v.paused && bufferedAhead(slot.v) >= 4) return FROZEN_MS;
        // At 5 s, as before: frozen unless still waiting for data (below readyState 3), except cenc (its DRM start-up).
        if (ms < 5000 || fiveDone) return 0;
        fiveDone = true;
        return !(slot.v.readyState < 3 && !stream.cenc) ? 'now' : 0;
      }
      // Frozen for that long in a row: a healthy start decodes its first frames within ~0.4 s of having data (the TV,
      // 2026-11-29), a frozen one never did (it waited 2.5-5 s for two checks before). The 5 s rule as before. Paused by
      // the viewer: nothing counts until it plays.
      var fiveDone = false;
      setTimeout(function check() {
        if (done || gen !== generation || framesOf(slot.v) > 0) return;
        ms += FROZEN_STEP;
        var need = userPaused ? 0 : frozen(ms);
        if (need === 'now') return reload();
        since = need ? (since < 0 ? ms : since) : -1;
        if (since >= 0 && ms - since >= need) return reload();
        if (ms < FROZEN_UNTIL_MS) setTimeout(check, FROZEN_STEP);
      }, FROZEN_STEP);
      function reload() {
        done = true;
        reloadedAt = Date.now();
        // From where it is now, which includes a seek made meanwhile. A live start at the live point (no moment asked,
        // not moved since) goes to the live point again: the frozen position is 7-15 s old by now (FP1 Qatar 2026: the
        // reload at the old position played 17 s from the edge, ~10 s later than a start at LIVE, for the whole session).
        var atLive = startTime == null && !slot.moved && !!(stream.info && stream.info.dynamic);
        var at = atLive ? null : slot.v.currentTime > 0 ? slot.v.currentTime : startTime;
        diag('player.frozen-reload', { hdr: !!stream.hdr, cenc: !!stream.cenc, readyState: slot.v.readyState, at: at, atLive: atLive, ms: ms });
        startAtSegment(slot, stream, at);
        slot.p.load(srcOf(stream), at == null ? null : at, mimeOf(stream)).then(function () {
          if (gen !== generation) return;
          // A new load starts on the stream's default tracks (French subtitles on F1's replays).
          applyPrefs(slot.p, stream);
          if (userPaused) return;
          playVideo(slot.v).catch(function () {});
          keepPlaying(slot.v, 5000);
        }).catch(function () { /* the start watch in app.js falls back to SDR */ });
      }
    }

    /** Seeking with ≥2 s of data from the playhead on: how far into that range the playhead lies (s); else -1. */
    function stuckSeeking(v) {
      var b = v.buffered;
      if (!v.seeking || !b) return -1;
      for (var i = 0; i < b.length; i++) if (b.start(i) <= v.currentTime && b.end(i) - v.currentTime >= 2) return v.currentTime - b.start(i);
      return -1;
    }

    /** Seconds buffered from the playhead on, in the range that holds it (a later range past a gap doesn't count). */
    function bufferedAhead(v) {
      var b = v.buffered;
      if (b) for (var i = 0; i < b.length; i++) if (b.start(i) <= v.currentTime && v.currentTime < b.end(i)) return b.end(i) - v.currentTime;
      return 0;
    }

    /**
     * Frames decoded since the video was loaded (Shaka's polyfill gives older Tizen the count too), or null without
     * a count. Trusted at 0 like reloadIfFrozen and showFrame do: the frozen TS start (TV, 2026-11-19) sat seeking
     * at 2.13 s with readyState 3 and 1080p known, so readyState doesn't tell it from a playing video.
     */
    function decodedFrames() {
      var v = V(), q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
      return q ? q.totalVideoFrames : null;
    }

    /** Resolves once `seconds` of video are buffered ahead of the playhead (or after a timeout). */
    function whenBuffered(slot, seconds, ms) {
      return new Promise(function (resolve) {
        var t0 = Date.now();
        (function check() {
          var info = slot.p.getBufferedInfo(), v = info && info.video && info.video[0];
          var ahead = v ? v.end - Math.max(v.start, slot.v.currentTime) : 0;
          if (ahead >= seconds || Date.now() - t0 > ms) return resolve();
          setTimeout(check, 100);
        })();
      });
    }

    /** Resolves when the video shows frames (its 'playing' event), or after a timeout. */
    function whenPlaying(v, ms) {
      return new Promise(function (resolve) {
        if (!v.paused && v.readyState >= 3) return resolve();
        var done = function () { v.removeEventListener('playing', done); clearTimeout(timer); resolve(); };
        var timer = setTimeout(done, ms);
        v.addEventListener('playing', done);
      });
    }

    /**
     * video.play() as a promise: before Chromium 50 (Tizen 3, 2017 TVs) it returns nothing, and `.play().catch` threw
     * (UN55MU6100, 2026-11-29: keepPlaying's first retry threw, so a cancelled play() was never retried; its live
     * start took 20 s).
     */
    function playVideo(v) {
      var r;
      try { r = v.play(); } catch (e) { return Promise.reject(e); }
      return r && typeof r.then === 'function' ? r : Promise.resolve();
    }

    /** Unloading the old player can pause the new one. Resume unless the viewer paused it. */
    function keepPlaying(v, ms, beforeSwap) {
      var until = Date.now() + (ms || 2500);
      (function check() {
        if ((!beforeSwap && V() !== v) || userPaused || Date.now() > until) return;
        if (v.paused) playVideo(v).catch(function () {});
        setTimeout(check, 150);
      })();
    }

    /**
     * The TV decodes only one video, and no frame of a paused one: a feed switched to while paused
     * plays, muted, from when the old feed has let go of the decoder until it shows a frame.
     */
    /** Plays a paused video muted until it shows a frame past `base` (decoded frames before; 0 for a fresh load). */
    function showFrame(v, base) {
      var t0 = Date.now(), last = base || 0;
      (function check() {
        if (V() !== v) return;
        var q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null, n = q ? q.totalVideoFrames : 0;
        // A count that went back: a new MediaSource (a sound codec change); every frame from here is the new one's.
        if (n < last) base = 0;
        last = n;
        // Shown (or given up on), or the viewer pressed play meanwhile.
        if (!userPaused || (q && n > (base || 0)) || Date.now() - t0 > 5000) {
          if (userPaused) v.pause();
          v.muted = false;
          return;
        }
        if (v.paused) playVideo(v).catch(function () {});
        setTimeout(check, 100);
      })();
    }

    function swap(stream, startTime) {
      var old = slots[cur], next = slots[1 - cur], gen = ++generation;
      // Superseded (a newer switch or load, an unload): it goes no further, and never touches the slot again, which
      // the newer one may be loading (a combined master's own-master fallback reused it while this one still ran).
      var mine = function () { if (gen !== generation) throw new Error('cancelled'); };
      rememberBandwidth(old);   // before the incoming slot reads it for its start
      var start = function () {
        configure(next, stream);
        next.grid = !!stream.grid;   // its own place (the outgoing one keeps its own until it is hidden)
        placeSlot(next);
        next.v.muted = true;
        next.moved = false;
        next.licensed = false;
        startAtSegment(next, stream, startTime);
        return next.p.load(srcOf(stream), startTime == null ? null : startTime, mimeOf(stream));
      };
      // Compared with the generation, so a switch that BACK or a newer load cancelled no longer hides the end of the
      // video (it was a flag, left set until the next switch finished: no up-next, no "broadcast ended").
      swapping = gen;
      var started = stream.grid && stream.grid.player === 'shaka' ? gridReady(stream, startTime).then(function () { mine(); return start(); }) : start();
      return started.then(function () {
        mine();
        return whenBuffered(next, 4, 6000);
      }).then(function () {
        mine();
        applyPrefs(next.p, stream);
        relayCues(next);
        old.v.style.zIndex = '2';           // keep the old picture on top until the new one runs
        next.v.style.zIndex = '1';
        next.v.classList.remove('hidden');
        // Bounded like loadSlot's: whenPlaying below decides.
        return Promise.race([playVideo(next.v).catch(function () { /* paused by the TV; whenPlaying retries below */ }),
          new Promise(function (r) { setTimeout(r, 3000); })]);
      }).then(function () {
        mine();
        keepPlaying(next.v, 3000, true);
        return whenPlaying(next.v, 3000);
      }).then(function () {
        mine();
        var paused = userPaused;   // paused before or during the switch: the new feed stays paused
        next.v.muted = paused;
        cur = 1 - cur;
        swapping = 0;
        stopCaptions(old);
        startCaptions(next, stream);
        old.v.classList.add('hidden');
        old.v.style.zIndex = '';
        next.v.style.zIndex = '';
        old.p.unload().then(function () { if (paused) showFrame(next.v); else keepPlaying(next.v); });
        if (!paused) keepPlaying(next.v);
      }, function (err) {
        if (gen === generation) {
          swapping = 0;
          next.v.classList.add('hidden');
          next.p.unload();
          old.v.style.zIndex = '';
        }
        throw err;
      });
    }

    var LANG2 = { eng: 'en', deu: 'de', fra: 'fr', nld: 'nl', por: 'pt', jpn: 'ja', spa: 'es', ita: 'it', teamradio: 'tea' };
    function langOf(l) { return LANG2[l] || l; }

    /** Subtitles in language l ('' off); `drawn`: the app draws them (a multiview), so the video's own stay hidden. */
    function textTrack(player, l, drawn) {
      var slot = slotOf(player);
      if (slot && slot.combo) {
        // The playing feed's own subtitles (their names start with its number), or none.
        var prefix = slot.combo.k + '|';
        var t = l ? player.getTextTracks().filter(function (x) { return String(x.label || '').indexOf(prefix) === 0 && sameLang(x.language, langOf(l)); })[0] : null;
        try {
          if (t) player.selectTextTrack(t);
          player.setTextTrackVisibility(!!t && !drawn);
        } catch (e) { /* no text tracks */ }
        return;
      }
      try {
        if (l) player.selectTextLanguage(langOf(l));
        player.setTextTrackVisibility(!!l && !drawn);
      } catch (e) { /* no text tracks */ }
    }

    function tracks() {
      var lang = function (l) { return { lang: lang3(l) }; }, slot = slots[cur];
      if (slot && slot.combo) {
        // The playing feed's languages only.
        var k = slot.combo.k, uniq = function (a, x) { if (a.indexOf(x) < 0) a.push(x); return a; };
        return { audio: feedTracks(P(), k).map(function (t) { return t.language; }).reduce(uniq, []).map(lang),
          text: P().getTextTracks().filter(function (t) { return String(t.label || '').indexOf(k + '|') === 0; })
            .map(function (t) { return t.language; }).reduce(uniq, []).map(lang) };
      }
      if (slot && slot.captions) return { audio: P().getAudioLanguages().map(lang), text: slot.captions.langs().map(lang) };
      return { audio: P().getAudioLanguages().map(lang), text: P().getTextLanguages().map(lang) };
    }

    function framesOf(v) { var q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null; return q ? q.totalVideoFrames : 0; }

    /*
     * The quality a switch shows the new feed in first, before ABR's choice for it (firstPick). 540p started fastest
     * (~1.5 MB a segment) but looked bad on a 4K TV for the seconds until the step up (user, 2026-11-23): 1080p
     * (~4.3 MB a 5.76 s HLG segment) when the line fetches it in FIRST_WITHIN seconds; that took
     * ~3.5 s at 10 Mbit/s (the same evening), so a slower line starts lower, 540p at the lowest.
     */
    var FIRST_HEIGHT = 1080, FIRST_WITHIN = 1.5;

    /** The segment reference a track's video would play at the playhead, if its playlist is parsed. */
    function segmentAt(slot, track) {
      var variant = variantOf(slot.p, track), idx = variant && variant.video && variant.video.segmentIndex;
      var pos = idx ? idx.find(slot.v.currentTime) : null;
      return pos != null ? idx.get(pos) : null;
    }

    function firstPick(slot, k, want) {
      var p = slot.p, codec = keptCodec(p), top = comboPick(p, k, want, FIRST_HEIGHT, codec);
      var ref = top && segmentAt(slot, top);
      if (!top) return top;
      var est = 0;
      try { est = p.getStats().estimatedBandwidth || 0; } catch (e) { est = 0; }
      // The segment's own length when known (F1's: 5.76 s).
      var seconds = ref ? ref.getEndTime() - ref.getStartTime() : 5.76;
      var fits = function (t) { return !(est > 0) || (t.bandwidth || 0) * seconds / est <= FIRST_WITHIN; };
      if (fits(top)) return top;
      var lower = [720, 540].map(function (h) { return comboPick(p, k, want, h, codec); })
        .filter(function (t) { return t && (t.height || 0) < (top.height || 0); });
      return lower.filter(fits)[0] || lower[lower.length - 1] || top;
    }

    /**
     * A feed switch inside a combined master (stream.combo.k: the new feed). Shows the new feed first in firstPick's
     * quality (from Ahead when comboPrepare fetched it: the feed just left) with the sound the viewer wants, then hands
     * quality to Shaka's ABR within the feed (finish). Resolves once the new feed's first picture shows; rejects (code
     * COMBO) when it doesn't within 8 s, and the app switches the usual way.
     */
    function comboSwitch(stream) {
      var slot = slots[cur], p = slot.p, v = slot.v, k = stream.combo.k, gen = ++generation;
      if (!slot.combo || !slot.abr || slot.combo.uri !== stream.combo.uri) return Promise.reject(comboError('no combined master'));
      var low = firstPick(slot, k, wantedAudio(stream));
      if (!low) return Promise.reject(comboError('feed ' + k + ' not in the master'));
      var t0 = Date.now(), left = prep.left = slot.combo.k, sawSeek = false, w0 = v.videoWidth, f0 = framesOf(v);
      // The sound the feed left played (an onboard's team radio): what preparing it again for the way back fetches.
      prep.leftAudio = (activeTrack(p) || {}).language || null;
      var onSeeked = function () { sawSeek = true; };
      v.addEventListener('seeked', onSeeked);
      // Shown = the old feed's video left the buffer (Shaka clears it all: the end of what is buffered at the playhead
      // drops, or nothing is), the new feed's arrived at the playhead, and a frame of it was decoded after that. Seeked
      // alone isn't enough (a sound flush seeks too), nor a frame count (the old feed's frames count).
      var oldEnd = videoEnd(p, v), gone = false, fRefill = null, ended = false, lastF = f0;   // ended: ABR back on (finish)
      // The streams that change (Shaka keeps a stream that stays, e.g. a sound two feeds share): their downloads in
      // flight are cancelled.
      var was = variantOf(p, activeTrack(p)), next = variantOf(p, low), outgoing = [];
      if (was && next && was.video !== next.video) outgoing.push(was.video);
      if (was && next && was.audio && was.audio !== next.audio) outgoing.push(was.audio);
      var before = slot.combo;
      try {
        slot.combo = { uri: before.uri, k: k, info: before.info };
        Ahead.abortFor(slot, outgoing);
        p.configure('abr.enabled', false);
        slot.abr.setFeed(k, next && next.audio);
        // Capped from the start: a sound codec change sets up a new MediaSource, where Shaka chooses the quality again
        // (it took 2160p, a 13 MB segment: no picture for 10 s, 2026-11-24). finish() keeps it until 8 s are buffered.
        slot.abr.setCap(low.height);
        p.selectVariantTrack(low, true, 0);
        textTrack(p, Settings.get('subtitles'), false);
      } catch (e) {
        v.removeEventListener('seeked', onSeeked);
        slot.combo = before;
        try { slot.abr.setFeed(before.k); slot.abr.setCap(0); p.configure('abr.enabled', true); } catch (x) { /* unloaded */ }
        return Promise.reject(comboError(e && e.message || String(e)));
      }
      return new Promise(function (resolve, reject) {
        (function check() {
          if (gen !== generation) { v.removeEventListener('seeked', onSeeked); return reject(new Error('cancelled')); }
          var end = videoEnd(p, v), f = framesOf(v);
          // A count that went back: Shaka set up a new MediaSource (a sound codec change, 'reload'), so the old feed is
          // gone and every frame from here on is the new feed's (comparing with the count before missed the picture
          // until the 8 s timeout: F1 LIVE -> INTERNATIONAL, 2026-11-24).
          if (f < lastF) { gone = true; fRefill = fRefill != null ? 0 : null; }
          lastF = f;
          // Little was buffered before: the drop can't be seen, Shaka's flush (seeked) stands for it.
          if (!gone && (end < 0 || end < oldEnd - 0.5 || (oldEnd - v.currentTime < 1.5 && sawSeek))) gone = true;
          if (gone && fRefill == null && end > v.currentTime) {
            fRefill = framesOf(v);
            if (userPaused) { v.muted = true; showFrame(v, fRefill); }   // the TV shows no frame of a paused video
          }
          var moved = (fRefill != null && framesOf(v) > fRefill + (userPaused ? 0 : 1)) ||
            // Another size than the old feed's picture, decoding: the new feed shows.
            (low.width && v.videoWidth === low.width && w0 !== low.width && framesOf(v) > f0 + 1);
          if (moved) {
            v.removeEventListener('seeked', onSeeked);
            diag('player.combo-switch', { k: k, ms: Date.now() - t0, height: low.height, codec: low.audioCodec || '', left: left }, 'info');
            finish();
            return resolve();
          }
          if (Date.now() - t0 > 8000) {
            v.removeEventListener('seeked', onSeeked);
            try { p.configure('abr.enabled', true); } catch (e) { /* unloaded */ }
            return reject(comboError('the new feed did not show'));
          }
          setTimeout(check, 40);
        })();
      });
      /*
       * Quality from here is Shaka's ABR within the feed, one segment at a time from the end of the buffer, kept at
       * the first quality until 8 s are buffered (a switch starts with next to nothing; a 2160p segment is ~13 MB).
       * An own step to the top quality (its segment fetched into Ahead, then selected with a margin) competed with the
       * buffer's own downloads right after the switch and froze the picture 2-3 s on a 15-30 Mbit/s line (2026-11-23).
       */
      function finish() {
        if (ended) return;
        ended = true;
        try { slot.abr.setCap(low.height); p.configure('abr.enabled', true); } catch (e) { /* unloaded meanwhile */ }
        var capAt = Date.now();
        (function lift() {
          if (gen !== generation) return;   // another switch (it sets its own cap) or an unload
          if (bufferedAhead(v) >= 8 || Date.now() - capAt > 30000) { try { slot.abr.setCap(0); } catch (e) { /* unloaded */ } return; }
          setTimeout(lift, 1000);
        })();
        setTimeout(function () { if (gen === generation) comboPrepare(prep.items); }, 1000);
      }
    }

    function comboError(why) { var e = new Error('COMBO: ' + why); e.code = 'COMBO'; return e; }
    /** End of the video buffered at the playhead (Shaka's video buffer, not the sound's), or -1 if none. */
    function videoEnd(p, v) {
      var info = null;
      try { info = p.getBufferedInfo(); } catch (e) { info = null; }
      var list = (info && info.video) || [], t = v.currentTime;
      for (var i = 0; i < list.length; i++) if (list[i].start <= t + 0.1 && list[i].end > t) return list[i].end;
      return -1;
    }
    function activeTrack(p) { return p.getVariantTracks().filter(function (t) { return t.active; })[0] || null; }
    function variantOf(p, track) { return track ? p.getManifest().variants.filter(function (x) { return x.id === track.id; })[0] || null : null; }
    /*
     * Feeds made ready for an instant switch: exactly what a switch to them would play first (comboPick with the sound
     * the app says that feed plays: team radio on an onboard), its playlists parsed (Shaka parses a playlist only when
     * first chosen: 0.4-0.7 s each here, and drops it when it switches away from a stream). Playlists only, one at a time:
     * no segments of other feeds (see Ahead).
     */
    var prep = { items: [], gen: 0, timer: null, parses: [], left: null, leftAudio: null };
    function comboPrepare(items) {
      var slot = slots[cur];
      if (!slot || !slot.combo) return;
      // Items: { k, audio } (or bare numbers: the viewer's commentary). The feed just left first: the likeliest way back.
      var list = (items || []).map(function (x) { return typeof x === 'number' ? { k: x, audio: null } : x; });
      if (prep.left != null && !list.some(function (x) { return x.k === prep.left; })) {
        list.unshift({ k: prep.left, audio: prep.leftAudio || null });
      } else if (prep.left != null) list.sort(function (a, b) { return (b.k === prep.left) - (a.k === prep.left); });
      var seen = {};
      // Two at most: the feed left and one more.
      prep.items = list.filter(function (x) { if (x.k < 0 || x.k === slot.combo.k || seen[x.k]) return false; seen[x.k] = true; return true; }).slice(0, 2);
      var g = ++prep.gen;
      clearTimeout(prep.timer);
      var queue = prep.items.slice();
      (function next() {
        if (g !== prep.gen || slots[cur] !== slot || !slot.combo) return;
        var item = queue.shift();
        if (!item) return refreshLater(g, slot);
        readyFeed(slot, item, g).then(function () { setTimeout(next, 300); }, function () { setTimeout(next, 300); });
      })();
    }
    function refreshLater(g, slot) {
      if (!prep.items.length) return;   // nothing to keep ready
      prep.timer = setTimeout(function () {
        if (g !== prep.gen || slots[cur] !== slot || !slot.combo) return;
        // Not while paused: nothing moves (and a seek re-asks). Playlists Shaka dropped meanwhile are read again.
        if (slot.v.paused) return refreshLater(g, slot);
        prep.items.reduce(function (c, item) { return c.then(function () { return readyFeed(slot, item, g).catch(function () {}); }); }, Promise.resolve())
          .then(function () { refreshLater(g, slot); });
      }, 4000);
    }

    /** What a switch to feed item.k would play first: { track, video, audio } (Shaka's manifest streams). */
    // The same choice a switch makes (firstPick: 1080p, or lower when the line can't fetch it in time), so what is
    // parsed ahead is what the switch then plays (Codex review 2026-11-29).
    function firstStreams(slot, item) {
      var t = firstPick(slot, item.k, item.audio || Settings.get('audio'));
      var variant = variantOf(slot.p, t);
      return variant ? { track: t, video: variant.video, audio: variant.audio } : null;
    }

    /** Makes feed item.k ready (see above): its playlists; stops once `g` is no longer the current preparation. */
    function readyFeed(slot, item, g) {
      var alive = function () { return g === prep.gen && slots[cur] === slot && !!slot.combo; };
      var first = firstStreams(slot, item);
      if (!first || !alive()) return Promise.resolve();
      return [first.video, first.audio].reduce(function (chain, stream) {
        return chain.then(function () {
          if (!stream || stream.segmentIndex || !alive()) return null;
          // Parsed again when Shaka dropped it (after switching away from it).
          var t0 = Date.now();
          return stream.createSegmentIndex().then(function () {
            prep.parses.push(Date.now() - t0);
            if (prep.parses.length > 8) prep.parses.shift();
          });
        });
      }, Promise.resolve());
    }

    // Slots whose Shaka player didn't finish unloading in time (see unload): replaced before the next load.
    var stuckSlots = [];

    function unload() {
      rememberBandwidth(slots[cur]);
      licenseHeaders = {};
      generation++;
      prep.gen++;
      prep.items = [];
      prep.left = null;
      prep.leftAudio = null;
      clearTimeout(prep.timer);
      slots.forEach(function (s) { s.combo = null; stopCaptions(s); if (s.snapOff) s.snapOff(); });
      slots.forEach(function (s) { s.v.classList.add('hidden'); s.v.style.zIndex = ''; });
      // Shaka's unload has been seen never to finish on the TV (2026-11-11, switching to a multiview): the next load
      // waits for it (Player.unload's teardown), so it gets 10 s; then the next load goes on, and a Shaka load first
      // gets fresh players for the slots still unloading (renewStuck).
      var pending = slots.slice(), timer;
      var done = Promise.all(slots.map(function (s) {
        return s.p.unload().then(function () { pending.splice(pending.indexOf(s), 1); });
      })).then(function () { clearTimeout(timer); });
      return Promise.race([done, new Promise(function (ok) {
        timer = setTimeout(function () { stuckSlots = stuckSlots.concat(pending); ok(); }, 10000);
      })]);
    }

    /** New Shaka players on the same video elements for the slots whose old player never finished unloading. */
    function renewStuck() {
      var old = stuckSlots;
      stuckSlots = [];
      return Promise.all(old.map(function (s) {
        try { s.p.destroy(); } catch (e) { /* stuck already: it is dropped either way */ }
        return makeSlot(s.v).then(function (fresh) {
          var k = slots.indexOf(s);
          if (k >= 0) slots[k] = fresh;
        });
      }));
    }

    return {
      init: init,
      load: load,
      swap: swap,
      setGridRect: setGridRect,
      tracks: tracks,
      setAudio: function (l) { selectAudio(P(), l); },
      /** The language of the sound playing: the active variant's (null before one plays). */
      playingAudio: function () {
        try {
          var t = P().getVariantTracks().filter(function (x) { return x.active; })[0];
          return t && t.language ? lang3(t.language) : null;
        } catch (e) { return null; }
      },
      /** Channels of the audio playing (2, or 6 for F1's 5.1 AC-3), or null before a variant is chosen. */
      audioChannels: function () {
        var a = P().getVariantTracks().filter(function (t) { return t.active; })[0];
        return a && a.channelsCount ? a.channelsCount : null;
      },
      /** Whether the playing slot plays Dolby Digital (AC-3/E-AC-3) or more than two channels. */
      surroundPlaying: function () {
        var a = null;
        try { a = P().getVariantTracks().filter(function (t) { return t.active; })[0]; } catch (e) { a = null; }
        return !!a && ((a.channelsCount || 0) > 2 || /^(ac-3|ec-3)/.test(String(a.audioCodec || '')));
      },
      setSubtitles: function (l) {
        if (slots[cur].captions) return slots[cur].captions.select(l || null);
        textTrack(P(), l, !!slots[cur].grid);
      },
      comboSwitch: comboSwitch,
      comboPrepare: comboPrepare,
      comboStatus: function () {
        var s = slots[cur], parsed = {};
        if (s && s.combo) prep.items.forEach(function (item) { var f = firstStreams(s, item); parsed[item.k] = f ? [!!(f.video && f.video.segmentIndex), !!(f.audio && f.audio.segmentIndex)] : null; });
        return { combo: !!(s && s.combo), k: s && s.combo ? s.combo.k : null, prepared: prep.items.map(function (x) { return x.k; }), parsed: parsed,
          parseMs: prep.parses.slice(), ahead: Ahead.size() };
      },
      setHlsLiveSegments: function (n) { hlsLiveSegments = Math.max(1, Math.min(6, Math.round(+n) || 3)); return hlsLiveSegments; },
      setComboCodecSwitch: function (x) { comboCodecSwitch = x === 'smooth' || x === 'reload' ? x : null; return comboCodecSwitch; },
      unload: unload,
      isLive: function () { return P().isLive(); },
      range: function () { return P().seekRange(); },
      position: function () { return V().currentTime; },
      exactPosition: function () { return V().currentTime; },
      decodedFrames: decodedFrames,
      reloadedAt: function () { return reloadedAt; },
      bufferedEnd: function () { var b = V().buffered; return b.length ? b.end(b.length - 1) : 0; },
      seekTo: function (t, done) { slots[cur].moved = true; V().currentTime = t; if (done) done(); },
      // The viewer's pause counts even while showFrame plays a switched-to feed until it has a picture.
      paused: function () { return userPaused || V().paused; },
      viewerPaused: function () { return userPaused; },
      play: function () { userPaused = false; playVideo(V()).catch(function () { /* refused: still paused, as the OSD shows */ }); },
      pause: function () { userPaused = true; slots[cur].moved = true; V().pause(); },
      snapshot: snapshot
    };

    /** The playing slot's state for the diagnostics log. */
    function snapshot() {
      var p = P(), v = V(), o = { slots: slots.length, readyState: v.readyState, networkState: v.networkState,
        videoPaused: v.paused, userPaused: userPaused, hdrSlot: !!slots[cur].hdr };
      if (v.error) o.mediaError = { code: v.error.code, message: v.error.message };
      try {
        var q = v.getVideoPlaybackQuality();
        o.frames = { total: q.totalVideoFrames, dropped: q.droppedVideoFrames };
      } catch (e) { /* not available */ }
      try {
        var st = p.getStats();
        o.stats = { width: st.width, height: st.height, streamKbps: kbps(st.streamBandwidth), estimatedKbps: kbps(st.estimatedBandwidth),
          bufferingTime: st.bufferingTime, playTime: st.playTime, loadLatency: st.loadLatency };
      } catch (e) { /* not loaded */ }
      try {
        var tracks = p.getVariantTracks(), t = tracks.filter(function (x) { return x.active; })[0];
        o.variants = tracks.length;
        if (t) o.variant = { height: t.height, kbps: kbps(t.bandwidth), video: t.videoCodec, audio: t.audioCodec, hdr: t.hdr,
          fps: t.frameRate, lang: t.language };
      } catch (e) { /* not loaded */ }
      try { o.text = p.isTextTrackVisible() ? (p.getTextTracks().filter(function (x) { return x.active; })[0] || {}).language : null; } catch (e) { /* none */ }
      return o;
    }
  })();

  // Samsung AVPlay

  var AvEngine = (function () {
    var av = null;
    var stream = null;
    var gridRect = null;   // where a multiview's picture goes on screen (set by the app), else the whole screen

    /** A multiview's picture area on screen ([x, y, w, h]), or null for the whole screen. */
    function setGridRect(rect) {
      var key = rect ? rect.join() : '';
      if (key === (gridRect ? gridRect.join() : '')) return;
      gridRect = rect;
      var r = rect || [0, 0, 1920, 1080];
      if (av && stream && stream.grid) try { av.setDisplayRect(r[0], r[1], r[2], r[3]); } catch (e) { /* not open */ }
    }
    var live = false;
    var isPaused = false;
    var posMs = 0;
    var startAt = null;

    /*
     * AVPlay's preparation can hang: no callback for minutes (Mexico 2026 multiview, twice as the first video
     * after the app started, once after another video). It can't be cancelled, and stopping or closing AVPlay
     * while it prepares has crashed or frozen the player, so a preparation that takes longer than this is left
     * alone (`stuck`): its open fails with code PREPARE_TIMEOUT, and the next open goes over it, as BACK and trying
     * again did. Each open has its own generation, so a late answer from an earlier one changes nothing.
     * A hung preparation goes quiet: in every one logged (2026-11-24/26) AVPlay's events stopped 1-2 s after the open
     * and nothing came until the timeout. So one that has heard nothing from AVPlay (events, buffering and its
     * progress, the clock, the answer to the seek before preparing) for PREPARE_SILENT_MS after it spoke at all is given
     * up as hung too, without waiting for the full time; one that never said anything waits for the full time (a
     * second hang closes AVPlay until restart: the early end is only for the silence seen in real hangs).
     * Not for a live multiview: AVPlay waits without a word while the helper stitches the first live segments of every
     * feed (FP1 Qatar 2026: 1.1 s of events, then 8.9 s silent, READY after ~14 s), so it gets the full single-feed time.
     * A preparation given up that answers later leaves AVPlay prepared: the next open closes it first (closeLeftover).
     */
    var PREPARE_MS = { grid: 20000, other: 30000 }, PREPARE_SILENT_MS = 8000;
    // drmGen: licence work of an open AVPlay left since (unload) must not report into whatever plays now (Shaka too).
    var openGen = 0, stuck = null, drmGen = 0;

    function b64ToBytes(b64) {
      var bin = atob(b64), out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }

    function bytesToB64(buf) {
      var bytes = new Uint8Array(buf), bin = '';
      for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return btoa(bin);
    }

    function onDrm(type, data) {
      if (!data) return;
      if (data.name === 'Challenge') {
        var g = openGen, s = stream, d = drmGen;
        if (!s) return;   // unloaded meanwhile
        fetch(s.licenseUrl, {
          method: 'POST',
          headers: s.licenseHeaders || {},
          body: b64ToBytes(data.challenge)
        }).then(function (res) {
          if (!res.ok) {
            var refused = new Error('License server answered ' + res.status);
            refused.diag = { code: 'DRM_ERROR', platform: null };
            refused.status = res.status;
            throw refused;
          }
          return res.arrayBuffer();
        }).then(function (lic) {
          if (g !== openGen || d !== drmGen) return;   // a newer open has the player now, or AVPlay was left
          var param = data.session_id + 'PARAM_START_POSITION' + bytesToB64(lic) + 'PARAM_START_POSITION';
          // The TV refusing the licence it got is the TV's (app.js counts it against the path); 'License: ' below is the
          // download only (the network or the licence server).
          try { av.setDrm('WIDEVINE_CDM', 'widevine_license_data', param); }
          catch (e) { emit('error', 'Licence install: ' + (e && e.message || e), { code: 'DRM_ERROR', platform: null }); }
        }).catch(function (e) {
          // The licence of a stream that was left: the error belongs to it, not to whatever plays now.
          if (g !== openGen || d !== drmGen) return;
          if (typeof DiagUpload !== 'undefined') DiagUpload.apiFailed('playback_license', e.status || null, 0);
          emit('error', 'License: ' + e.message, { code: 'DRM_ERROR', platform: null });
        });
      } else if (data.name === 'DrmError') {
        emit('error', 'DRM error ' + (data.code || '') + ' ' + (data.message || ''), { code: 'DRM_ERROR', platform: null });
      }
    }

    var captions = null;   // native HDR: the app's own subtitles (ttml.js), not AVPlay's

    function subtitleReader(list) {
      if (!list || !list.length || typeof Ttml === 'undefined') return null;
      return Ttml.reader(list, {
        position: function () {
          try { var ms = av.getCurrentTime(); return ms > 0 ? ms / 1000 : null; } catch (e) { return null; }
        },
        show: function (cue) { emit('subtitle', cue); },
        same: sameLang
      });
    }

    function trackList() {
      var out = { audio: [], text: [] };
      try {
        av.getTotalTrackInfo().forEach(function (t) {
          var info = {};
          try { info = JSON.parse(t.extra_info || '{}'); } catch (e) { /* keep empty */ }
          if (t.type === 'AUDIO') out.audio.push({ index: t.index, lang: info.language || '', channels: +info.channels || 0, bitrate: +info.bit_rate || 0 });
          if (t.type === 'TEXT') out.text.push({ index: t.index, lang: info.track_lang || '' });
        });
      } catch (e) { /* not prepared yet */ }
      if (captions) out.text = captions.langs().map(function (lang, i) { return { index: i, lang: lang }; });
      return out;
    }

    /**
     * 5.1 before stereo where a language has both (encrypted 4K HDR on F1 LIVE and the shows, hdr.js). AVPlay names
     * the channels of the playing track only; the others show their manifest bitrate: 384k for the 5.1 AC-3 tracks,
     * 192k for F1's stereo commentary.
     */
    function surroundish(a) { return a.channels > 2 || (!a.channels && a.bitrate >= 384000); }

    function selectAudio(lang) {
      var t = trackList().audio.filter(function (a) { return sameLang(a.lang, lang); })
        .sort(function (x, y) { return surroundish(y) - surroundish(x) || x.index - y.index; })[0];
      if (t) try { av.setSelectTrack('AUDIO', t.index); } catch (e) { /* keep current */ }
    }

    function selectText(lang) {
      if (captions) return captions.select(lang || null);
      var t = lang && trackList().text.filter(function (x) { return sameLang(x.lang, lang); })[0];
      try {
        if (!t) { av.setSilentSubtitle(true); emit('subtitle', null); return; }
        av.setSelectTrack('TEXT', t.index);
        av.setSilentSubtitle(false);
      } catch (e) { /* subtitles unavailable in this state */ }
    }

    function load(s, startTime) {
      stream = s;
      av = webapis.avplay;
      startAt = startTime;
      if (captions) { captions.stop(); captions = null; }
      // An H.264 multiview (grid.engine 'h264') plays the big feed's own stream here, in the grid rect; its small
      // feeds are the app's (js/mvsoft.js).
      // The helper's manifest for a grid or encrypted 4K HDR: opened unless the stream changed meanwhile, with the 5.1
      // commentaries in it (the app learns per TV whether they play) and the subtitles the app shows itself.
      function openPrepared(ready) {
        return ready.then(function (prepared) {
          if (stream !== s) throw new Error('cancelled');
          if (s.grid) s.grid.id = prepared.id;   // for rearranging it later without reloading
          s.surround = prepared.surround || 0;
          captions = subtitleReader(prepared.subtitles);
          return open(s, prepared.url);
        });
      }
      var dynamic = s.info && s.info.dynamic, text = lang3(Settings.get('subtitles'));
      if (s.grid && s.grid.engine !== 'h264') {
        return openPrepared(dynamic ? StreamProxy.gridLive(s, s.startDelay, { audio: audioPref(s), text: text, surround: !s.noSurround }) :
          StreamProxy.gridManifest(s.grid.streams, s.grid.layout, { audio: audioPref(s), text: text, surround: !s.noSurround },
            startTime, s.grid.audioPos || 0));
      }
      if (s.hdrEncrypted) {
        var prefs = { audio: audioPref(s), text: text, surround: !s.noSurround };
        return openPrepared(dynamic ? StreamProxy.hdrLive(s, s.startDelay, prefs) : StreamProxy.hdrManifest(s, prefs));
      }
      // Encrypted live DASH goes through the local service, which fixes the audio segments.
      if (s.licenseUrl && /\.mpd(\?|$)/.test(s.url)) {
        var langs = { audio: audioPref(s), text: lang3(Settings.get('subtitles')) };
        return StreamProxy.ensure().then(function () {
          // Stopped while the helper started: opening now would leave AVPlay open over the next video.
          if (stream !== s) throw new Error('cancelled');
          return open(s, StreamProxy.manifest(s.url, s.startDelay, langs));
        });
      }
      return open(s, s.url);
    }

    var preparing = null;   // settles when the current prepareAsync has finished either way

    var recentLines = {};   // subtitle text -> when AVPlay last sent it

    /**
     * A preparation given up as hung that answered after all leaves AVPlay prepared (READY), and opening over that is
     * refused (PLAYER_ERROR_INVALID_STATE, FP1 Qatar 2026: counted against the way). Closed first when it has answered;
     * one still preparing (`stuck`) is left alone, as unload() does.
     */
    function closeLeftover() {
      if (stuck) return;
      var state = null;
      try { state = av.getState(); } catch (e) { return; }
      if (state !== 'READY' && state !== 'PLAYING' && state !== 'PAUSED') return;
      diagTrail('avplay.leftover', { state: state });
      try { av.stop(); } catch (e) { /* not started */ }
      try { av.close(); } catch (e) { /* already closed */ }
    }

    /*
     * AVPlay's own exceptions while it opens and prepares (a WebAPIException, maybe a native TypeError) are AVPlay's:
     * tagged here, so js/failure.js never takes one for an exception of the app's own ('bug', which Caps doesn't learn).
     */
    function open(s, url) {
      return openNow(s, url).catch(function (e) {
        if (e && typeof e === 'object' && !e.diag && !e.failure && e.code == null && e.message !== 'cancelled') {
          e.diag = Failure.avError(e.name || e.message || e);
        }
        throw e;
      });
    }
    function openNow(s, url) {
      clearTimeout(stallTimer);
      isPaused = false;
      posMs = 0;
      recentLines = {};
      openedUrl = url;
      started = false;
      els.av.classList.remove('hidden');
      document.body.classList.add('avplay');
      var g = ++openGen;
      return new Promise(function (resolve, reject) {
        closeLeftover();
        try { av.open(url); } catch (e) {
          // Over a stuck preparation, AVPlay may refuse to open again: only restarting the app helps then.
          if (!stuck) throw e;
          var refused = new Error('The TV\'s video player is stuck');
          refused.code = 'PLAYER_STUCK';
          throw refused;
        }
        openedAt = Date.now();
        quietUntil = openedAt + 6000;
        // When AVPlay last said anything (the hung preparation's sign is silence), and its longest silence so far.
        var heardAt = openedAt, silence = 0, spoke = false;
        function heard() { var t = Date.now(); silence = Math.max(silence, t - heardAt); heardAt = t; spoke = true; }
        av.setListener({
          onbufferingstart: function () { heard(); emit('buffering', true); bufferingStarted(s); },
          onbufferingprogress: function () { heard(); },
          onbufferingcomplete: function () { heard(); emit('buffering', false); clearTimeout(stallTimer); },
          oncurrentplaytime: function (ms) { heard(); posMs = ms; noteSmooth(s); },
          onstreamcompleted: function () { emit('ended'); },
          // Not after another engine took over (a preparation that hung and was given up still reports, seconds later,
          // over a Shaka feed playing fine: "Player error: PLAYER_ERROR_GENEREIC", 2026-11-24).
          onerror: function (e) {
            heard();
            if (engine !== AvEngine) return diagTrail('avplay.late-error', { error: String(e).slice(0, 60) });
            emit('error', 'Player error: ' + e, Failure.avError(e));
          },
          // The type only: its data is often binary (Tizen 6) and could carry anything.
          onevent: function (type) { heard(); diagTrail('avplay.event', { type: type }); },
          onsubtitlechange: function (duration, text) {
            heard();
            text = String(text || '').replace(/\u0000/g, '').trim();
            // At each segment boundary AVPlay sends the new segment's earlier lines again (F1 repeats
            // cues across segments), which flashed old lines: show a line once.
            var now = Date.now();
            Object.keys(recentLines).forEach(function (t) { if (now - recentLines[t] > 15000) delete recentLines[t]; });
            if (text && recentLines[text]) return;
            if (text) recentLines[text] = now;
            emit('subtitle', { text: text, ms: +duration || 3000 });
          },
          ondrmevent: function () { heard(); return onDrm.apply(this, arguments); }
        });
        if (s.licenseUrl) {
          var properties = { AppSession: 'f1tv-' + Date.now() };
          if (s.hdrEncrypted) properties.DataType = 'MPEG-DASH';
          av.setDrm('WIDEVINE_CDM', 'SetProperties', JSON.stringify(properties));
        }
        tune(s);
        var rect = s.grid && gridRect ? gridRect : [0, 0, 1920, 1080];
        av.setDisplayRect(rect[0], rect[1], rect[2], rect[3]);
        av.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX');
        var settle, finished = false;
        var mine = preparing = new Promise(function (r) { settle = r; });
        // AVPlay has answered (the seek before preparing, or the preparation): it may be stopped and closed again.
        function answered() {
          settle();
          if (stuck && stuck.gen === g) stuck = null;
        }
        // This open's outcome, once: false if it has already failed (timed out).
        function finish() {
          if (finished) return false;
          finished = true;
          clearTimeout(timer);
          clearInterval(quiet);
          return true;
        }
        function hung(silent) {
          if (!finish()) return;
          stuck = { gen: g };
          // Whoever waits for this preparation goes on (unload() then leaves AVPlay alone: see `stuck`).
          settle();
          if (preparing === mine) preparing = null;
          diagTrail('avplay.hung', { afterMs: Date.now() - openedAt, silent: silent });
          var e = new Error('The video player did not start');
          e.code = 'PREPARE_TIMEOUT';
          reject(e);
        }
        var liveGrid = !!s.grid && !!(s.info ? s.info.dynamic : s.live);
        var timer = setTimeout(function () { hung(false); }, s.grid && !liveGrid ? PREPARE_MS.grid : PREPARE_MS.other);
        var quiet = setInterval(function () { if (!liveGrid && spoke && Date.now() - heardAt >= PREPARE_SILENT_MS) hung(true); }, 1000);
        function prepare() {
          if (finished) return answered();   // the seek answered after this open gave up: don't prepare now
          if (stream !== s) { answered(); finish(); return reject(new Error('cancelled')); }
          heardAt = Date.now();   // its own time from here (after the seek)
          av.prepareAsync(function () {
            answered();
            if (!finish()) return;   // too late: this open has failed, and a retry may have the player
            // Unloaded or replaced while preparing: don't start (unload() closes the player).
            if (stream !== s) return reject(new Error('cancelled'));
            stuck = null;   // AVPlay prepares again: an earlier stuck preparation no longer holds it
            started = true;
            heard();
            diagTrail('avplay.prepared', { ms: Date.now() - openedAt, silence: silence, grid: !!s.grid });
            // AVPlay throws on a state it doesn't like (Tizen 9 refused a track choice while READY). Thrown here, in its
            // callback, it reached nobody and the load never settled: the watchdog above was already cleared.
            try {
              var d = av.getDuration();
              live = s.info ? s.info.dynamic : (!!s.live || !d || d <= 0);
              selectAudio(wantedAudio(s));
              // Live streams start where the manifest's presentation delay puts them (see StreamProxy.manifest).
              av.play();
            } catch (e) {
              var failed = new Error('Could not start stream: ' + ((e && (e.name || e.message)) || e));
              failed.diag = Failure.avError(e && typeof e === 'object' && e.name ? e.name : e);
              return reject(failed);
            }
            ensurePlaying(s);
            applyAudioWhenPlaying(s);
            applyTextWhenPlaying(s);
            if (startAt != null && !live && !seekFirst) seek(startAt * 1000, null, 16);
            resolve();
          }, function (e) {
            answered();
            if (!finish()) return;
            var failure = new Error(stream !== s ? 'cancelled' : 'Could not open stream: ' + e);
            failure.diag = Failure.avError(e && typeof e === 'object' && e.name ? e.name : e);
            reject(failure);
          });
        }
        // Seek before preparation to avoid briefly showing the beginning of a resumed replay.
        var seekFirst = startAt != null && !(s.info ? s.info.dynamic : s.live);
        if (!seekFirst) return prepare();
        posMs = startAt * 1000;
        try {
          av.seekTo(Math.round(startAt * 1000), function () { heard(); prepare(); }, function () { heard(); seekFirst = false; prepare(); });
        } catch (e) { seekFirst = false; prepare(); }
      });
    }

    // Samsung requires at least 4 s of buffering after a seek.
    var tuning = { resumeBuffer: 4, gridResumeBuffer: 2 };

    /*
     * AVPlay's own choice on F1's SDR DASH replays drops from 1080p to 720p, 540p and even 270p every
     * minute or two with a fast connection (80 Mbit/s measured, no buffering); the HDR stream holds
     * 2160p. So an SDR replay is locked to its top quality, as long as starts at the top have been
     * smooth (start level 0). A stall while locked reopens it at the same moment with AVPlay choosing.
     */
    var pinned = 0, openedUrl = null, started = false;

    function pinFor(s) {
      var rates = s.info && !s.info.dynamic && !s.hdr && !s.unpinned && s.info.videoBitrates;
      return rates && rates.length > 1 && startLevel() === 0 ? rates[rates.length - 1] : 0;
    }

    function release(s) {
      if (stream !== s || !pinned || !started) return;
      diag('player.unpin', { bitrate: pinned, position: posMs / 1000 }, 'info');
      pinned = 0;
      s.unpinned = true;
      setStartLevel(Math.max(1, startLevel()));
      startAt = posMs / 1000;
      try { av.stop(); } catch (e) { /* not playing */ }
      try { av.close(); } catch (e) { /* already closed */ }
      open(s, openedUrl).catch(function (e) { if (stream === s) emit('error', 'Could not reopen: ' + e.message, errorInfo(e)); });
    }

    function tune(s) {
      pinned = pinFor(s);
      var adaptive = 'STARTBITRATE=' + START_LEVELS[startLevel()];
      if (pinned) adaptive = 'BITRATES=' + pinned + '~' + pinned * 2 + '|' + adaptive;
      try { av.setStreamingProperty('ADAPTIVE_INFO', adaptive); } catch (e) { /* keep default */ }
      // A multiview changes by a seek to the same moment: it plays on sooner with less buffer (its segments are
      // built ahead by the stream helper).
      var resume = s.grid && s.grid.engine !== 'h264' ? tuning.gridResumeBuffer : tuning.resumeBuffer;
      try {
        if (resume) av.setBufferingParam('PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND', resume);
      } catch (e) {
        try { if (tuning.resumeBuffer) av.setBufferingParam('PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND', tuning.resumeBuffer); } catch (e2) { /* keep defaults */ }
      }
    }

    /*
     * AVPlay's default starts blurry for 25-30 s. The highest bitrate (6 Mbit/s) starts just as
     * fast in testing. Lower the next start's quality after an early stall; raise it after
     * several minutes of smooth playback.
     */
    var START_LEVELS = ['HIGHEST', 'AVERAGE', 'LOWEST'];
    var LEVEL_KEY = 'f1tv.startLevel';
    var openedAt = 0, quietUntil = 0, levelNoted = null;

    function startLevel() {
      try { return Math.min(2, Math.max(0, +localStorage.getItem(LEVEL_KEY) || 0)); } catch (e) { return 0; }
    }

    function setStartLevel(l) {
      try { localStorage.setItem(LEVEL_KEY, String(l)); } catch (e) { /* storage unavailable */ }
    }

    /*
     * A stall is buffering that lasts STALL_MS, not right after opening or a seek. AVPlay also reports
     * blips of 50-150 ms (live HDR, between segments); counting those pushed every start down to the
     * lowest quality, so each feed switch or seek began at 270p (Qualifying, 2026-10-31).
     */
    var STALL_MS = 2000, stallTimer = null;

    function bufferingStarted(s) {
      var at = Date.now();
      clearTimeout(stallTimer);
      stallTimer = setTimeout(function () {
        if (stream !== s || isPaused || at < quietUntil) return;
        noteBuffering(s, at);
        // A stall at the locked top quality: hand the choice back to AVPlay.
        if (pinned && started) release(s);
      }, STALL_MS);
    }

    /** A stall soon after the start lowers the next start's quality. */
    function noteBuffering(s, at) {
      if (levelNoted === s || at - openedAt > 90000) return;
      levelNoted = s;
      setStartLevel(Math.min(2, startLevel() + 1));
    }

    function noteSmooth(s) {
      if (levelNoted === s || Date.now() - openedAt < 180000) return;
      levelNoted = s;
      if (startLevel() > 0) setStartLevel(startLevel() - 1);
    }

    /** AVPlay's own DVR window for live streams in seconds ({ start, end }), or null. */
    function liveWindow() {
      try {
        var parts = String(av.getStreamingProperty('GET_LIVE_DURATION')).split('|');
        var a = +parts[0] / 1000, b = +parts[1] / 1000;
        return a > 0 && b > a ? { start: a, end: b } : null;
      } catch (e) { return null; }
    }

    /** AVPlay silently ignores out-of-window seeks; leave a margin at each end. */
    function clampLive(t) {
      var w = live && liveWindow();
      return w ? Math.max(w.start + 10, Math.min(w.end - 5, t)) : t;
    }

    /**
     * The proxy puts preferred subtitles first. Check other streams after playback starts;
     * AVPlay ignores track changes before then.
     */
    function applyTextWhenPlaying(s) {
      var want = Settings.get('subtitles');
      if (captions) return captions.select(want || null);
      try { av.setSilentSubtitle(!want); } catch (e) { /* not ready */ }
      setTimeout(function () {
        if (stream !== s || !want) return;
        var cur = null;
        try { cur = av.getCurrentStreamInfo().filter(function (t) { return t.type === 'TEXT'; })[0]; } catch (e) { return; }
        var info = {};
        try { info = JSON.parse((cur && cur.extra_info) || '{}'); } catch (e) { /* unknown */ }
        if (!sameLang(info.track_lang, want)) selectText(want);
      }, 1200);
    }

    /**
     * Tizen 9 refuses setSelectTrack('AUDIO') in READY with
     * PLAYER_ERROR_INVALID_STATE, so the choice made before play() is lost there. Once playing,
     * select the commentary again if the current track isn't it.
     */
    function applyAudioWhenPlaying(s) {
      var tries = 0;
      (function check() {
        if (stream !== s || ++tries > 20) return;
        var st = '';
        try { st = av.getState(); } catch (e) { return; }
        if (st !== 'PLAYING' && st !== 'PAUSED') return setTimeout(check, 400);
        var want = wantedAudio(s), cur = null;
        if (!want) return;
        try { cur = av.getCurrentStreamInfo().filter(function (t) { return t.type === 'AUDIO'; })[0]; } catch (e) { /* unknown */ }
        var info = {};
        try { info = JSON.parse((cur && cur.extra_info) || '{}'); } catch (e) { /* unknown */ }
        if (!sameLang(info.language, want)) selectAudio(want);
      })();
    }

    /** Re-issues play() if AVPlay stays READY/PAUSED after starting (and the viewer didn't pause). */
    function ensurePlaying(s) {
      var tries = 0;
      (function check() {
        if (stream !== s || isPaused || ++tries > 8) return;
        var st = '';
        try { st = av.getState(); } catch (e) { return; }
        if (st === 'READY' || st === 'PAUSED') { try { av.play(); } catch (e) { /* retry */ } }
        if (st !== 'PLAYING') setTimeout(check, 700);
      })();
    }

    var seekGen = 0;

    /**
     * AVPlay briefly rejects seeks after starting. Retry InvalidValuesError until superseded
     * by a newer seek or stream; report completion through done(ok).
     */
    function seek(ms, done, maxTries) {
      var gen = ++seekGen, s = stream, tries = 0;
      quietUntil = Date.now() + 6000;
      recentLines = {};   // lines heard before the seek may come again
      // Its own target: playback reports overwrite posMs while a retry waits.
      var target = posMs = Math.max(0, clampLive(ms / 1000) * 1000);
      (function attempt() {
        if (gen !== seekGen || s !== stream) return;
        try {
          av.seekTo(Math.round(target), function () { if (gen === seekGen && done) done(true); }, function (e) {
            if (gen !== seekGen || s !== stream) return;
            if (e && e.name === 'InvalidValuesError' && ++tries < (maxTries || 8)) return setTimeout(attempt, 500);
            if (done) done(false);
          });
        } catch (e) {
          if (done) done(false);
        }
      })();
    }

    // Closing AVPlay during prepareAsync can crash the native player; wait for it to finish.
    function unload() {
      var wait = preparing || Promise.resolve(), g = openGen;
      stream = null;
      drmGen++;
      clearTimeout(stallTimer);
      if (captions) { captions.stop(); captions = null; }
      els.av.classList.add('hidden');
      document.body.classList.remove('avplay');
      return wait.then(function () {
        // A newer open has the player by now (this waited for a slow preparation), or one is stuck: leave it.
        if (g !== openGen || stuck) return;
        try { if (av) av.stop(); } catch (e) { /* not started */ }
        try { if (av) av.close(); } catch (e) { /* already closed */ }
        preparing = null;
      });
    }

    function range() {
      var info = stream && stream.info;
      var w = live && liveWindow();
      // The real live edge (wall clock minus the presentation delay), also when the stream is
      // time-shifted behind it.
      var edge = live && info ? Date.now() / 1000 - info.epochAtZero - info.delay : null;
      // One live edge for both ends of the bar: where a fresh open would start (wall clock minus the delay), not
      // AVPlay's window end, which is ~18 s further on when the stream was not time-shifted and behind it when it was.
      if (w) return { start: w.start + 10, end: edge != null ? Math.max(edge, posMs / 1000) : Math.max(w.end, posMs / 1000) };
      if (edge != null) return { start: info.windowStart, end: Math.max(edge, posMs / 1000) };
      if (live) return { start: Math.max(0, posMs / 1000 - 3600), end: posMs / 1000 };
      return { start: 0, end: av.getDuration() / 1000 };
    }

    return {
      init: function () { return Promise.resolve(); },
      load: load,
      unload: unload,
      isLive: function () { return live; },
      range: range,
      position: function () { return posMs / 1000; },
      // AVPlay's own clock (position() follows its time callbacks, up to ~0.3 s behind): costs a few ms per call.
      exactPosition: function () { try { var ms = av.getCurrentTime(); return ms > 0 ? ms / 1000 : posMs / 1000; } catch (e) { return posMs / 1000; } },
      decodedFrames: function () { return null; },   // AVPlay counts none (and reports no position until it plays)
      bufferedEnd: function () { return posMs / 1000; },
      seekTo: function (t, done) { seek(t * 1000, done); },
      paused: function () { return isPaused; },
      play: function () { try { av.play(); } catch (e) { /* not ready: ensurePlaying retries */ } isPaused = false; },
      pause: function () { try { av.pause(); } catch (e) { /* not ready yet */ } isPaused = true; },
      // One entry per language (a 5.1 and a stereo commentary in one language are one choice, as on Shaka), in the
      // app's codes like Shaka's: AVPlay passes the stream's own ("en", "zxx" in the archive's old races, #8).
      tracks: function () {
        var list = trackList(), seen = {};
        list.audio = list.audio.filter(function (a) { var k = lang3(a.lang); if (seen[k]) return false; seen[k] = true; return true; })
          .map(function (a) { return { index: a.index, lang: lang3(a.lang), channels: a.channels, bitrate: a.bitrate }; });
        list.text = list.text.map(function (t) { return { index: t.index, lang: lang3(t.lang) }; });
        return list;
      },
      /** The language of the sound playing, as AVPlay reports it (null where it doesn't). */
      playingAudio: function () {
        try {
          var t = av.getCurrentStreamInfo().filter(function (x) { return x.type === 'AUDIO'; })[0];
          var l = t && JSON.parse(t.extra_info || '{}').language;
          return l ? lang3(l) : null;
        } catch (e) { return null; }
      },
      setGridRect: setGridRect,
      setAudio: selectAudio,
      /** Channels of the audio playing (6 for F1's 5.1 AC-3), or null where AVPlay doesn't say. */
      audioChannels: function () {
        var a = null;
        try { a = av.getCurrentStreamInfo().filter(function (t) { return t.type === 'AUDIO'; })[0]; } catch (e) { return null; }
        var n = 0;
        try { n = +JSON.parse((a && a.extra_info) || '{}').channels || 0; } catch (e) { /* unknown */ }
        return n > 0 ? n : null;
      },
      setSubtitles: selectText,
      grid: function () {
        var i = stream && stream.info;
        return !live && i && i.segDur >= 10 ? { size: i.segDur, origin: i.windowStart || 0 } : null;
      },
      tuning: tuning,
      snapshot: snapshot
    };

    /** AVPlay's state for the diagnostics log. */
    function snapshot() {
      var o = { started: started, paused: isPaused, live: live, positionS: posMs / 1000, pinnedKbps: kbps(pinned),
        startLevel: START_LEVELS[startLevel()], sinceOpenS: openedAt ? Math.round((Date.now() - openedAt) / 100) / 10 : null };
      if (!av) return o;
      try { o.state = av.getState(); } catch (e) { /* not open */ }
      try { o.durationS = av.getDuration() / 1000; } catch (e) { /* not prepared */ }
      try { o.bandwidthKbps = kbps(+av.getStreamingProperty('CURRENT_BANDWIDTH')); } catch (e) { /* not available */ }
      try {
        av.getCurrentStreamInfo().forEach(function (t) {
          var x = {};
          try { x = JSON.parse(t.extra_info || '{}'); } catch (e) { /* unknown */ }
          o[String(t.type).toLowerCase()] = t.type === 'VIDEO'
            ? { width: x.Width, height: x.Height, kbps: kbps(+x.Bit_rate), fourCC: x.fourCC }
            : { lang: x.language || x.track_lang, fourCC: x.fourCC };
        });
      } catch (e) { /* not prepared */ }
      if (live) o.liveWindow = liveWindow();
      return o;
    }
  })();

  // public interface

  var engines = { shaka: ShakaEngine, avplay: AvEngine };

  function hasAvPlay() {
    return typeof webapis !== 'undefined' && !!webapis.avplay;
  }

  /*
   * Engines that can't play again until the app restarts: the app leaves their ways out (app.js wayOpen) and learns
   * nothing from them meanwhile. AVPlay: its preparation hung twice (app.js recover). Held for this page only.
   */
  var lost = {};
  function engineLost(name) { lost[name] = true; }
  function engineOpen(name) { return !lost[name]; }

  function init(videoEl, avEl) {
    els.video = videoEl;
    els.av = avEl;
    setInterval(screenSaver, SAVER_MS);
    document.addEventListener('visibilitychange', screenSaver);
    return ShakaEngine.init();
  }

  var hdrSupport = null;

  function hdrCapable() {
    if (hdrSupport !== null) return hdrSupport;
    try {
      hdrSupport = webapis.avinfo.isHdrTvSupport() === true &&
        MediaSource.isTypeSupported('video/mp4; codecs="hvc1.2.4.L153.B0"') === true;
    } catch (e) { hdrSupport = false; }
    return hdrSupport;
  }

  /**
   * Whether the TV decodes an HEVC picture of this size at 50 fps (Main 10 with `hdr`, else Main). The level in
   * the codec string is ignored here (a QE55Q77A says yes to 8K levels), but the size is honoured: 3840x2160 yes,
   * 3840x2176 and 7680x4320 no. AVPlay uses the same decoder; a picture it refuses anyway falls back when played.
   */
  var hevcSizes = {};
  function hevcDecodes(width, height, hdr) {
    var key = width + 'x' + height + (hdr ? ' hdr' : '');
    if (!(key in hevcSizes)) {
      try {
        hevcSizes[key] = MediaSource.isTypeSupported('video/mp4; codecs="' + (hdr ? 'hvc1.2.4.L153.B0' : 'hvc1.1.6.L153.B0') + '"; width=' +
          width + '; height=' + height + '; framerate=50') === true;
      } catch (e) { hevcSizes[key] = false; }
    }
    return hevcSizes[key];
  }

  /**
   * AVPlay starts long-segment videos in ~2 s; Shaka needs the whole first segment but can
   * preload feed switches. Use Shaka for clear multi-feed replays.
   */
  function choose(stream) {
    if (Player.forceEngine) return engines[Player.forceEngine];
    // The way the app chose (stream.capsPath), else the stream's own (js/ways.js preferred): its engine, Shaka where
    // there is no AVPlay (a browser).
    var way = stream.capsPath || Ways.preferred(stream);
    return Ways.engine(way) === 'avplay' && hasAvPlay() ? AvEngine : ShakaEngine;
  }

  var current = null;
  var channelsSeen = { stream: null, at: 0, n: null };   // Player.audioChannels(), kept 2 s

  // Each load, and each unload from outside, takes a number: a load still waiting for the previous player to close
  // goes no further once the viewer left (BACK during a 'reopen' switch started the new feed after leaving).
  var loadGen = 0;

  function load(stream, startTime) {
    current = stream;
    channelsSeen = { stream: null, at: 0, n: null };
    var gen = ++loadGen;
    return stopEngine().then(function () {
      if (gen !== loadGen) throw new Error('cancelled');
      engine = choose(stream);
      engineName = engine === AvEngine ? 'avplay' : 'shaka';
      return engine.load(stream, startTime);
    });
  }

  /*
   * The TV's screensaver, as Samsung asks of apps that play video (webapis.appcommon.setScreenSaver): held off while
   * the picture moves, allowed once it stood still for a check (paused, ended, failed, stopped, loading) and at once
   * when the app goes to the background (its scripts are paused there). Judged by that outcome every SAVER_MS rather
   * than by play/pause/error events, which stuck or flickered (Codex review). The TV's own timer (its "Auto Protection
   * Time" setting) is far longer than a check, so a feed switch that allows it for a moment is never seen. The TV is
   * told only when the wish changes.
   */
  var SAVER_MS = 10000, saverOff = false, saverPos = null;
  function screenSaver() {
    var pos = null;
    try { if (engine && !document.hidden && !engine.paused()) pos = engine.position(); } catch (e) { pos = null; }
    var off = pos != null && saverPos != null && pos !== saverPos;
    saverPos = pos;
    if (off === saverOff) return;
    saverOff = off;
    try {
      var ac = webapis.appcommon, st = ac.AppCommonScreenSaverState;
      ac.setScreenSaver(off ? st.SCREEN_SAVER_OFF : st.SCREEN_SAVER_ON, null,
        function (e) { diag('player.screensaver', { off: off, failed: String(e && (e.name || e.code) || e) }, 'warn'); });
    } catch (e) { /* not on this TV (or a browser) */ }
  }

  // The engine's unload still under way: a second unload (or the next load) waits for it too, so a player still
  // finishing a preparation is not opened again under it.
  var teardown = null;

  function unload() {
    loadGen++;
    return stopEngine();
  }

  function stopEngine() {
    if (typeof Caps !== 'undefined') Caps.crashEnd();
    var e = engine;
    engine = null;
    if (!e) return teardown || Promise.resolve();
    var t = teardown = e.unload().then(function () { if (teardown === t) teardown = null; });
    return t;
  }

  /** Seeks to an absolute position (player seconds), clamped to the seekable range. */
  function seekTo(sec, done) {
    if (!engine) return;
    var r = engine.range();
    engine.seekTo(Math.max(r.start, Math.min(r.end - 1, sec)), done);
  }

  function seekBy(sec) {
    if (engine) seekTo(engine.position() + sec);
  }

  /** Unix seconds shown at a player position, when the stream's timeline is wall-clock based. */
  function wallClock(pos, info) {
    info = info || (current && current.info);
    if (!info) return null;
    var marks = info.marks;
    if (marks && marks.length) {
      var m = marks[0];
      for (var i = 1; i < marks.length && marks[i].pos <= pos; i++) m = marks[i];
      return m.wall + (pos - m.pos);
    }
    return info.epochAtZero > 1e9 ? info.epochAtZero + pos : null;
  }

  /** Inverse of wallClock: the player position of a Unix time in a stream, or null. */
  function positionAt(wall, info) {
    if (!info) return null;
    var marks = info.marks;
    if (marks && marks.length) {
      var m = marks[0];
      for (var i = 1; i < marks.length && marks[i].wall <= wall; i++) m = marks[i];
      return m.pos + (wall - m.wall);
    }
    return info.epochAtZero > 1e9 ? wall - info.epochAtZero : null;
  }

  /**
   * Whether what a switch loads offers Dolby Digital (AC-3/E-AC-3), which Shaka picks (preferredAudioChannelCount):
   * the stream's own master (api.js hlsInfo `surround`), or, for a combined master, the feed it starts at. Unknown
   * (no facts read): yes, the safe way.
   */
  function offersSurround(stream) {
    var c = stream && stream.combo;
    if (c && c.info) {
      var f = (c.info.feeds || []).filter(function (x) { return x.k === c.k; })[0];
      return !f || !!f.surround;
    }
    var info = stream && stream.info;
    if (!info) return true;
    return !!info.surround || (!!info.offer && (info.offer.variants || []).some(function (v) { return /(^|,)\s*(ac-3|ec-3)/.test(String(v.codecs || '')); }));
  }

  /**
   * How a switch to `stream` plays: 'combo' (a variant switch in the playing combined master, js/combo.js), 'swap'
   * (Shaka loads it beside the playing feed and shows it once it runs) or 'reopen' (the playing feed stops first).
   * Only one Dolby Digital stream at a time: a 5.1 stream loaded beside a playing one stayed silent, and a feed loaded
   * beside a playing 5.1 one froze until that one was gone, then the switch failed (QE55Q77A with a Dolby soundbar,
   * São Paulo race on v1.2.0, 2026-11-23). Encrypted feeds can't be preloaded either: the TV has one secure decoder,
   * and the preloaded cenc feed barely moves (164 frames in 9 s, Mexico FP3).
   */
  function switchKind(stream) {
    if (stream.combo && stream.comboSwitch && engine === ShakaEngine && current && current.combo && current.combo.uri === stream.combo.uri) return 'combo';
    if (engine !== ShakaEngine || choose(stream) !== ShakaEngine || stream.cenc || (current && current.cenc)) return 'reopen';
    var surround = false;
    try { surround = ShakaEngine.surroundPlaying(); } catch (e) { surround = false; }
    return surround || offersSurround(stream) ? 'reopen' : 'swap';
  }

  function switchTo(stream, startTime) {
    var kind = switchKind(stream);
    if (kind === 'combo') {
      var was = current;
      current = stream;
      return ShakaEngine.comboSwitch(stream).catch(function (e) {
        if (current === stream) current = was;
        throw e;
      });
    }
    if (kind === 'swap') {
      var prev = current;
      current = stream;
      // A failed switch leaves the previous feed playing, on its own clock.
      return ShakaEngine.swap(stream, startTime).catch(function (e) {
        if (current === stream) current = prev;
        throw e;
      });
    }
    return load(stream, startTime);
  }

  function togglePause() {
    if (!engine) return;
    if (engine.paused()) engine.play(); else engine.pause();
  }

  function proxy(fn, fallback) {
    return function () { return engine ? engine[fn]() : fallback; };
  }

  /** Calls `fn`, first leaving a step in the diagnostics trail (`what` gives its details from the arguments). */
  function traced(kind, fn, what) {
    return function () {
      try {
        if (typeof Diag !== 'undefined' && Diag.recording()) Diag.trail(kind, what ? what.apply(null, arguments) : undefined);
      } catch (e) { /* never in the way */ }
      return fn.apply(null, arguments);
    };
  }

  /** The player's state for the diagnostics log. */
  function snapshot() {
    var o = { engine: engineName, hdrCapable: hdrSupport };
    if (!engine) return o;
    try {
      o.position = engine.position();
      o.paused = engine.paused();
      o.live = engine.isLive();
      var r = engine.range();
      o.range = { start: r.start, end: r.end };
      // AVPlay doesn't tell how much it has buffered (its bufferedEnd is the position).
      if (engine === ShakaEngine) o.bufferedAheadS = Math.max(0, engine.bufferedEnd() - o.position);
    } catch (e) { /* not loaded */ }
    try { if (engine.snapshot) o[engineName] = engine.snapshot(); } catch (e) { o[engineName] = { failed: String(e && e.message) }; }
    return o;
  }

  return {
    init: init,
    /** Whether an engine ('avplay' / 'shaka') can still play in this app run (see engineLost). */
    engineOpen: engineOpen,
    /** An engine can't play until the app restarts; overReload: a page reload doesn't help either (kept for it). */
    engineLost: engineLost,
    hdrCapable: hdrCapable,
    hevcDecodes: hevcDecodes,
    cencCapable: function () { return typeof Caps !== 'undefined' && Caps.browser('cenc') !== false; },
    load: traced('player.load', load, function (s, t) { return { start: t, cenc: !!(s && s.cenc), hdr: !!(s && s.hdr) }; }),
    unload: traced('player.unload', unload),
    seekBy: traced('player.seekBy', seekBy, function (d) { return { by: d }; }),
    seekTo: traced('player.seekTo', seekTo, function (t) { return { to: t }; }),
    switchTo: traced('player.switchTo', switchTo, function (s, t) { return { start: t, cenc: !!(s && s.cenc), hdr: !!(s && s.hdr), kind: switchKind(s) }; }),
    /** 'combo', 'swap' or 'reopen': how a switch to the stream would play (the app learns a lead for swap and reopen). */
    switchKind: switchKind,
    /** Combined master (js/combo.js): makes feeds (their numbers k in the master) ready for an instant switch. */
    comboPrepare: function (ks) { if (engine === ShakaEngine && current && current.combo) ShakaEngine.comboPrepare(ks); },
    comboStatus: function () { return engine === ShakaEngine ? ShakaEngine.comboStatus() : null; },
    snapshot: snapshot,
    errorInfo: errorInfo,
    avTuning: AvEngine.tuning,
    wallClock: wallClock,
    positionAt: positionAt,
    /** DevTools: how many segments behind a live HLS playlist's end Shaka starts (3 = Shaka's default). */
    setHlsLiveSegments: function (n) { return ShakaEngine.setHlsLiveSegments(n); },
    /** DevTools: Shaka's codec-switching strategy for combined masters ('smooth' | 'reload' | null: Shaka's default). */
    setComboCodecSwitch: function (x) { return ShakaEngine.setComboCodecSwitch(x); },
    stream: function () { return current; },
    togglePause: traced('player.togglePause', togglePause, function () { return { wasPaused: !!(engine && engine.paused()) }; }),
    isLive: proxy('isLive', false),
    isPaused: proxy('paused', false),
    range: proxy('range', { start: 0, end: 0 }),
    position: proxy('position', 0),
    /** The position from the engine's own clock (for keeping other pictures in step: the H.264 multiview's small feeds). */
    exactPosition: proxy('exactPosition', 0),
    /** Frames decoded since the load (a new load restarts the count), or null where the engine doesn't tell (AVPlay). */
    decodedFrames: proxy('decodedFrames', null),
    bufferedEnd: proxy('bufferedEnd', 0),
    /** Whether Shaka loaded a frozen start again (reloadIfFrozen) at or after `since` (ms): that start is still loading. */
    reloadedSince: function (since) { return engine === ShakaEngine && ShakaEngine.reloadedAt() >= since; },
    /** When that reload began (ms), or 0. */
    reloadedAt: function () { return engine === ShakaEngine ? ShakaEngine.reloadedAt() : 0; },
    /** Paused by the viewer (Shaka's element is also paused while a frozen start loads again). */
    isViewerPaused: function () { return engine === ShakaEngine ? ShakaEngine.viewerPaused() : !!(engine && engine.paused()); },
    engineName: function () { return engineName; },
    /**
     * Long-segment replays on AVPlay (30 s segments): { size, origin } of the segment grid. A seek
     * to a segment start plays in ~3 s; one deep inside a segment can take 10 s.
     */
    seekGrid: function () { return engine === AvEngine ? AvEngine.grid() : null; },
    tracks: function () { return engine ? engine.tracks() : { audio: [], text: [] }; },
    /** The setting the Commentary choice belongs to for what plays now, and its value. */
    audioSetting: function () { return current && current.onboardSound ? 'onboardAudio' : 'audio'; },
    wantedAudio: function () { return wantedAudio(current); },
    /** The language of the sound actually playing, where the engine tells (the Commentary row shows it), else null. */
    playingAudio: proxy('playingAudio', null),
    sameLang: sameLang,
    /** Audio channels playing, where the engine tells: 2, 6, ...; null otherwise. Asked every 500 ms by the player bar: kept 2 s. */
    audioChannels: function () {
      var now = Date.now();
      if (channelsSeen.stream === current && now - channelsSeen.at < 2000) return channelsSeen.n;
      var n = null;
      try { n = engine && engine.audioChannels ? engine.audioChannels() : null; } catch (e) { n = null; }
      channelsSeen = { stream: current, at: now, n: n };
      return n;
    },
    setAudio: traced('player.setAudio', function (l) { channelsSeen.at = 0; if (engine) engine.setAudio(l); }, function (l) { return { lang: l }; }),
    setSubtitles: traced('player.setSubtitles', function (l) { if (engine) engine.setSubtitles(l); }, function (l) { return { lang: l }; }),
    forceEngine: null,
    /** Multiview: where AVPlay draws the grid's picture ([x, y, w, h] on the 1920x1080 screen, null: all of it). */
    setGridRect: function (rect) { AvEngine.setGridRect(rect); ShakaEngine.setGridRect(rect); },
    on: function (name, fn) { listeners[name] = fn; }
  };
})();

if (typeof Diag !== 'undefined') Diag.provide('player', function () { return Player.snapshot(); });
