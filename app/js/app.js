/* Screens, navigation and wiring between the API, auth and player. */
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var K = Keys.codes;

  var screen = null;       // 'login' | 'browse' | 'list' | 'feeds' | 'player'
  var grid = null;         // focus grid of the current screen
  var backStack = [];      // functions that restore the previous screen
  var navTabs = [];
  var currentTab = 0;      // the page tab shown last (Schedule, Standings and the account return to it)
  var currentPage = null;  // { title, load, kind } shown on the browse screen
  var feedsCtx = null;     // { contentId, title, image, feeds, index, live, start }
  var osdTimer = null;
  var lastKeyAt = 0;       // when a key was last pressed in the player
  var loginJob = null;
  var dialog = null;       // { grid, resolve } while a dialog is open
  var scrub = null;        // { pos, n, last, dir, info } while choosing a jump with the arrows (OK jumps)
  var pending = null;      // { pos, info, since } after a jump until playback runs there
  var liveFocus = false;   // the LIVE button in the time bar is highlighted (▼ in live streams)
  var panel = null;        // { grid, timer } while the watch-options panel is open
  var timingState = null;  // latest timing state for the playing position
  var towerHold = false;   // a fresh load is running: the player's clock still belongs to the last stream
  var subtitleTimer = null;
  var versionGrid = null;
  var checkingUpdate = false;
  var playbackFeedbackTimer = null;
  var seasonUri = null;    // the season page, which links every race weekend's page
  var seasonTitle = '';    // its menu title, such as "2026 Season"
  var upNext = null;       // { ctx, ev, timer, left } while the "Up next" card is shown
  var navSeq = 0;          // bumped by every screen change, so a load that finishes after the viewer moved on is dropped
  var listTab = null;      // the menu's list on the list screen ('schedule', 'standings', 'account'), else null
  var navHold = false;     // the viewer glides along the top bar: a tab that loads keeps the focus up there
  var navSwitchTimer = null;
  var NAV_SWITCH_MS = 220; // a highlighted tab opens once the presses stop (quick presses skip the tabs between)
  var navCursor = -1;      // the tab the focus is on while it is in the top bar, else -1

  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var LANG_NAMES = { eng: 'English', deu: 'Deutsch', fra: 'Français', nld: 'Nederlands', por: 'Português',
    jpn: '日本語', spa: 'Español', ita: 'Italiano', fx: 'Track sound only', tea: 'Team radio', teamradio: 'Team radio' };
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // helpers

  function show(name) {
    var leftPlayer = screen === 'player' && name !== 'player';
    if (typeof Launcher !== 'undefined' && Launcher.playback) Launcher.playback(name === 'player');
    navSeq++;
    // A feed asked for while another loaded is dropped once the viewer goes anywhere but the player.
    if (name !== 'player') queuedFeed = null;
    // Out of the session (not its feed list): its timing goes too, a live race's socket and history with it (they
    // went on in the menus until the next video: Codex review 2026-12-05). Its feeds keep the archive loaded.
    if (name !== 'player' && name !== 'feeds') Timing.stop();
    hidePlaybackFeedback();
    // Leaving the screen drops a tab the top bar was about to open. A list drawn on the same screen (Schedule's
    // calendar arriving while the viewer glided on to Standings) keeps it, or that tab would never open.
    if (name !== screen) {
      clearTimeout(navSwitchTimer);
      navSwitchTimer = null;
    }
    ['start', 'login', 'browse', 'list', 'chart', 'feeds', 'player'].forEach(function (n) {
      $('screen-' + n).classList.toggle('hidden', n !== name);
    });
    screen = name;
    listTab = null;   // renderList and tabLoading name the menu's list again
    syncTopbar();
    if (name === 'player' && dialog && updateNoticeOpen) dialog.close(false);
    if (name !== 'player') setTimeout(function () { showUpdateNotices(); applyDownloadedUpdate(); }, 100);
    if (leftPlayer) setTimeout(checkForUpdate, 100);
  }

  /** kind 'notice': stands out, for things the viewer should act on (a new version). */
  function toast(msg, ms, kind) {
    var t = $('toast');
    t.textContent = msg;
    t.className = 'toast' + (kind ? ' ' + kind : '');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(function () { t.classList.add('hidden'); }, ms || 5000);
  }

  /** Diagnostics log (js/diag.js), when it is loaded. */
  function diag(kind, data, level) { if (typeof Diag !== 'undefined') Diag.note(kind, data, level); }
  function diagStream(s) { return typeof Diag !== 'undefined' && Diag.recording() ? Diag.stream(s) : null; }
  function diagTrail(kind, data) { if (typeof Diag !== 'undefined') Diag.trail(kind, data); }
  /** Playback attempts for the diagnostics upload (js/diag-play.js), when it is loaded: DiagPlay[method](...). */
  function dplay(method) {
    if (typeof DiagPlay === 'undefined') return null;
    try { return DiagPlay[method].apply(null, Array.prototype.slice.call(arguments, 1)); } catch (e) { return null; }
  }
  function uploading() { return typeof DiagUpload !== 'undefined' && DiagUpload.enabled(); }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  /** A vertical shift on the element's own GPU layer. */
  function shiftY(e, y) { e.style.transform = 'translate3d(0, ' + y + 'px, 0)'; }

  /**
   * Where a list's rows sit, read once after it is drawn and shown: reading offsetTop right after the focus class
   * moved makes the TV lay the page out again on every key press. cache: { view: 0 } per list; box: the list's
   * viewport. Measured again while it reads 0 (the list was hidden then). Returns the viewport's height.
   */
  function measureRows(cache, rows, box) {
    if (cache.view) return cache.view;
    var view = box.clientHeight;
    if (!view) return 0;
    rows.forEach(function (row) {
      row.forEach(function (e) {
        var at = e._anchor || e;
        e._top = at.offsetTop;
        e._h = at.offsetHeight;
      });
    });
    cache.view = view;
    return view;
  }
  function rowTop(e) { return e._top != null ? e._top : (e._anchor || e).offsetTop; }
  function rowHeight(e) { return e._h != null ? e._h : (e._anchor || e).offsetHeight; }

  /*
   * Held arrow keys: while a direction repeats (the TV's key repeat, or presses under 140 ms apart), the body has
   * .fast-scroll, which takes the lists' slide off so they follow at once; it goes 160 ms after the last press.
   * heldRun counts the key's repeats in one direction (watch options' feed list steps two rows after five).
   */
  var lastArrow = { key: null, at: 0 }, heldRun = 0, fastScrollTimer = null;
  function noteArrow(key, repeat) {
    var arrow = key === K.UP || key === K.DOWN || key === K.LEFT || key === K.RIGHT, now = Date.now();
    var dt = now - lastArrow.at;
    var same = arrow && key === lastArrow.key;
    // Some Tizen remotes emit held keys ~60-120 ms apart with repeat=false; dt>=20 avoids synchronous test loops.
    var repeated = repeat || (dt >= 20 && dt < 150);
    heldRun = same && repeated ? heldRun + 1 : 0;
    var held = same && (repeat || dt < 140);
    lastArrow = { key: arrow ? key : null, at: now };
    if (!held) return;
    document.body.classList.add('fast-scroll');
    clearTimeout(fastScrollTimer);
    fastScrollTimer = setTimeout(function () { document.body.classList.remove('fast-scroll'); }, 160);
  }

  /*
   * Remote keys and small marks as inline SVG with rounded strokes (no Unicode arrows or "BACK", which TVs draw
   * differently or as colour emoji). 18x18 grid; drawn in the text colour.
   */
  var ICONS = {
    back: 'M7 3.5L3.5 7L7 10.5M3.5 7H11a3.75 3.75 0 0 1 0 7.5H7.5',   // Samsung's return key: a U-turn arrow
    up: 'M4.5 11.5L9 7l4.5 4.5',
    down: 'M4.5 6.5L9 11l4.5-4.5',
    left: 'M11.5 4.5L7 9l4.5 4.5',
    right: 'M6.5 4.5L11 9l-4.5 4.5',
    ud: 'M5 7l4-3.5L13 7M5 11l4 3.5 4-3.5',
    lr: 'M7 5L3.5 9 7 13M11 5l3.5 4-3.5 4',
    pause: 'M6.5 4.5v9M11.5 4.5v9',
    chart: 'M3 3.5v11h12M5.5 11.5l3-3.5 2.5 2 3.5-5',
    tv: 'M3 4.5h12a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1zM6.5 15.5h5',
    person: 'M9 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM3.5 15.5c.8-2.8 3-4.2 5.5-4.2s4.7 1.4 5.5 4.2',
    update: 'M14.5 8.5A5.5 5.5 0 1 1 12.8 4.6M14.5 3v3.5H11',
    info: 'M9 15.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM9 8.5v4M9 5.75v.01',
    pulse: 'M2.5 9.5h3l2-4.5 3 8 2-3.5h3'
  };
  /** An icon by name, or several in one ('ud lr'). */
  function iconSvg(name) {
    return String(name).split(' ').map(function (n) {
      return '<svg class="kbd-ico" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" ' +
        'stroke-linejoin="round" aria-hidden="true"><path d="' + ICONS[n] + '"/></svg>';
    }).join('');
  }
  function isIcon(keys) { return String(keys).split(' ').every(function (n) { return !!ICONS[n]; }); }

  /** Text for innerHTML. */
  function esc(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /**
   * Remote hints as keycaps: pairs of [keys, what they do] (the app's own fixed words, never data), or a plain
   * string. Keys are icon names ('back', 'lr', 'ud lr', ...) or a word ('OK'). Set only when changed (the player's
   * hint is redrawn four times a second).
   */
  function setHints(e, pairs) {
    var html = typeof pairs === 'string' ? pairs : pairs.filter(Boolean).map(function (p) {
      return '<span class="hint-item"><span class="kbd">' + (isIcon(p[0]) ? iconSvg(p[0]) : p[0]) + '</span> ' + p[1] + '</span>';
    }).join('<span class="hint-sep">·</span>');
    if (e._hint === html) return;
    e._hint = html;
    if (typeof pairs === 'string') e.textContent = html;
    else e.innerHTML = html;
  }

  /** "#3671c6" as rgba() with the given alpha (no 8-digit hex on older TVs); null for anything else. */
  function rgbaOf(hex, a) {
    var m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return null;
    var n = parseInt(m[1], 16);
    return 'rgba(' + (n >> 16) + ', ' + ((n >> 8) & 255) + ', ' + (n & 255) + ', ' + a + ')';
  }

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    sec = Math.floor(sec);
    var h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
    return (h ? h + ':' + pad(m) : m) + ':' + pad(s);
  }

  function hhmm(ms) { var d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function hhmmss(ms) { var d = new Date(ms); return hhmm(ms) + ':' + pad(d.getSeconds()); }
  function dayDate(ms) { var d = new Date(ms); return DAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()]; }

  function sameDay(a, b) { return new Date(a).toDateString() === new Date(b).toDateString(); }

  /** "today 23:00", "tomorrow 19:00", "Sat 25 Oct 19:00". */
  function when(ms) {
    var now = Date.now();
    if (sameDay(ms, now)) return 'today ' + hhmm(ms);
    var tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);   // not +24 h, which misses a day when the clocks change
    if (sameDay(ms, tomorrow.getTime())) return 'tomorrow ' + hhmm(ms);
    return dayDate(ms) + ' ' + hhmm(ms);
  }

  function capitalise(text) { return text.charAt(0).toUpperCase() + text.slice(1); }

  /** "In 5 min", "In 1 hour", "In 14 hours" (whole hours, rounded down), "In 3 days". */
  function until(ms) {
    var min = Math.max(1, Math.round((ms - Date.now()) / 60000));
    if (min < 60) return 'In ' + min + ' min';
    var h = Math.floor(min / 60);
    if (min < 48 * 60) return 'In ' + h + (h === 1 ? ' hour' : ' hours');
    return 'In ' + Math.round(min / 1440) + ' days';
  }

  /** A planned length in seconds: "45 min", "2 h", "1 h 10 min". */
  function lengthText(sec) {
    var min = Math.round((+sec || 0) / 60), h = Math.floor(min / 60);
    if (!min) return '';
    return h ? h + ' h' + (min % 60 ? ' ' + (min % 60) + ' min' : '') : min + ' min';
  }

  /** How far a broadcast is between its scheduled start and end, 0-100 (0 while F1 is on air before the start). */
  function progressPct(ev) {
    var end = ev.end || ev.start + 2 * 3600000;
    return Math.max(0, Math.min(100, 100 * (Date.now() - ev.start) / Math.max(1, end - ev.start)));
  }

  /** F1's LIVE flag takes precedence over scheduled times: coverage can start before the session. */
  function status(ev) {
    if (ev.subtype === 'LIVE') return 'live';
    if (ev.subtype === 'REPLAY') return 'done';
    var now = Date.now(), end = ev.end || ev.start + 2 * 3600000;
    if (ev.subtype === 'LIVE_EVENT') return now < end ? 'upcoming' : 'done';
    if (now < ev.start) return 'upcoming';
    return now < end ? 'live' : 'done';
  }

  function tickClock() { $('clock').textContent = hhmm(Date.now()); }

  /*
   * The top bar shows on the menu's pages: the root browse pages (Home, Archive, ...) and the menu's lists (Schedule,
   * Standings, the account). Pages opened from them (a weekend, a driver, a tile's page) have their own header.
   */
  function topbarShown() {
    return (screen === 'browse' && !!currentPage && !!currentPage.root) || (screen === 'list' && listTab != null);
  }

  function syncTopbar() {
    $('topbar').classList.toggle('hidden', !topbarShown());
    $('screen-list').classList.toggle('has-topbar', screen === 'list' && listTab != null);
    $('screen-browse').classList.toggle('root-page', !!currentPage && !!currentPage.root);
  }

  /** The top bar's items, row 0 of the menu pages' focus grids. */
  function navRow() { return Array.prototype.slice.call($('topnav').children); }

  function tabIndex(key) {
    for (var i = 0; i < navTabs.length; i++) if (navTabs[i].key === key) return i;
    return -1;
  }

  /** The tab whose page shows now, or -1. */
  function shownTab() {
    if (screen === 'list') return listTab != null ? tabIndex(listTab) : -1;
    return screen === 'browse' && currentPage && currentPage.root ? currentTab : -1;
  }

  function inNav() { var cur = grid && grid.current(); return !!cur && cur._tab != null; }

  /**
   * A page or list drawn while the focus is in the top bar keeps it on the tab the viewer is on: a tab that finishes
   * loading after the viewer glided past it must not pull the focus back to itself. g: the new grid (row 0 the bar).
   */
  function keepNavCursor(g) {
    if (navCursor < 0 || navCursor >= g.rows[0].length) return false;
    if (!navHold && navSwitchTimer == null && g.r !== 0) return false;
    g.r = 0;
    g.c[0] = navCursor;
    return true;
  }

  /** BACK in a menu page's content: the focus goes up to the top bar (BACK there goes back or exits). */
  function backToNav() {
    if (!topbarShown() || !grid || inNav()) return false;
    var bar = grid.rows[0], tab = shownTab();
    if (!bar || !bar[0] || bar[0]._tab == null || tab < 0) return false;
    grid.r = 0;
    grid.c[0] = tab;
    navHold = true;
    navCursor = tab;
    grid.apply();
    return true;
  }

  /**
   * Keys on the top bar. ◀ ▶ highlight the next tab, which opens by itself once the presses stop (the focus stays in
   * the bar). ▼ goes into the page (opening a highlighted tab at once); OK opens the highlighted tab with the focus in
   * its page, or goes into the page shown. Signing in is never opened by gliding past it.
   */
  function navKey(key) {
    var i = grid.current()._tab, pending = navSwitchTimer != null;
    if (key === K.LEFT || key === K.RIGHT) {
      if (!grid.handle(key)) return true;
      var next = navCursor = grid.current()._tab;
      clearTimeout(navSwitchTimer);
      navSwitchTimer = null;
      if (navTabs[next] && navTabs[next].glide !== false && next !== shownTab()) {
        navSwitchTimer = setTimeout(function () {
          navSwitchTimer = null;
          var now = grid && grid.current();
          if (!now || now._tab !== next || dialog) return;
          openTab(next, { keepNavFocus: true });
        }, NAV_SWITCH_MS);
      }
      return true;
    }
    if (key !== K.DOWN && key !== K.ENTER) return false;
    clearTimeout(navSwitchTimer);
    navSwitchTimer = null;
    navHold = false;
    navCursor = -1;
    if (pending || (key === K.ENTER && (i !== shownTab() || grid.rows.length < 2))) { openTab(i); return true; }
    if (grid.rows.length > 1) {
      grid.r = grid.home || 1;
      grid.apply();
    }
    return true;
  }

  function exitApp() {
    Caps.crashEnd();
    try { tizen.application.getCurrentApplication().exit(); } catch (e) { /* desktop */ }
  }

  /** Remembers the current screen (its DOM stays intact) so BACK can return to it. */
  function snapshot() {
    var s = screen, g = grid, tab = listTab;
    return function () {
      show(s);
      listTab = tab;
      syncTopbar();
      grid = g;
      // Its page finished loading while another screen was up (a video resumed at start-up): load it now.
      if (s === 'browse' && currentPage && currentPage.dropped) return renderPage(currentPage);
      if (grid) grid.apply();
    };
  }

  function goBack() {
    var fn = backStack.pop();
    if (fn) fn(); else exitApp();
  }

  // dialog

  /**
   * Shows a choice dialog; resolves with the chosen option's value, or null on BACK. text: a string, or elements (a
   * Markdown document). options: one row of buttons, or rows of them ([[Yes, No], [Read more]]); the first button has
   * the focus. textClass: e.g. 'notes' for long text read line by line (left-aligned), 'doc' for a document.
   * focusText: a text that scrolls starts with the focus (UP/DOWN scroll it at once).
   */
  function ask(title, text, options, textClass, focusText) {
    $('dialog-title').textContent = title;
    var content = $('dialog-text');
    content.className = 'muted' + (textClass ? ' ' + textClass : '');   // index.html's class, plus the kind
    content.textContent = '';
    if (text && typeof text === 'object') content.appendChild(text);
    else content.textContent = text || '';
    var box = $('dialog-actions');
    box.innerHTML = '';
    var rows = (Array.isArray(options[0]) ? options : [options]).map(function (list) {
      var line = box.appendChild(el('div', 'dialog-row'));
      return list.map(function (o) {
        var b = el('div', 'btn', o.label);
        b._value = o.value;
        line.appendChild(b);
        return b;
      });
    });
    $('dialog').classList.remove('hidden');
    content.scrollTop = 0;
    return new Promise(function (resolve) {
      // A few pixels over are line-height rounding (35.1 px lines: 175 vs 177 on the TV), nothing to scroll to.
      var scrollable = content.scrollHeight > content.clientHeight + 4;
      var g = new Focus.Grid(scrollable ? [[content]].concat(rows) : rows, {
        onSelect: function (b) { if (b !== content) close(b._value); }
      });
      g.r = scrollable && !focusText ? 1 : 0;
      function close(v) { $('dialog').classList.add('hidden'); dialog = null; setTimeout(applyDownloadedUpdate, 0); if (grid) grid.apply(); resolve(v); }
      dialog = { grid: g, close: close };
      g.apply();
    });
  }

  // login

  /** back: where BACK goes (a viewer who was browsing); without it, BACK exits (signing in is required). */
  function showLogin(reason, back) {
    show('login');
    backStack = back ? [function () {
      if (loginJob && loginJob.cancel) loginJob.cancel();
      loginJob = null;
      back();
    }] : [];
    if (loginJob && loginJob.cancel) loginJob.cancel();
    $('login-title').textContent = 'Sign in to F1 TV';
    $('login-text').textContent = 'Scan the QR code, or visit ' +
      Auth.PAIR_PAGE.replace('https://', '') + ' and enter this code to sign in.';
    $('login-code').textContent = '';
    $('login-hint').textContent = '';
    $('login-qr').classList.add('hidden');
    $('login-status').textContent = reason || 'Getting a code…';

    var actions = $('login-actions');
    actions.innerHTML = '';
    var browse = el('div', 'btn', 'Browse without signing in');
    actions.appendChild(browse);
    grid = new Focus.Grid([[browse]], { onSelect: function () { enterBrowse(); } });
    grid.apply();

    loginJob = Auth.pair(function (code) {
      $('login-code').textContent = code;
      $('login-hint').textContent = 'Expired codes refresh automatically.';
      showQr(Auth.pairUrl(code));
      $('login-status').textContent = (reason ? reason + ' ' : '') + 'Waiting for confirmation…';
    }, function () {
      $('login-status').textContent = 'Can\'t reach F1 TV. Check the TV\'s internet connection. Trying again…';
    });
    loginJob.then(onToken).catch(function (e) {
      $('login-status').textContent = 'Could not get a sign-in code. ' + plainReason(e);
    });
  }

  /**
   * Plain words after "Could not …" for a failed request: F1's own refusal where it wrote one for the viewer, else what
   * the viewer can do. Never the error's own text (the cause goes to the diagnostics: api.js failed()).
   */
  function plainReason(e) {
    if (e && e.forViewer && e.message) return String(e.message);
    return networkTrouble(e) ? 'Check the TV\'s internet connection and try again.' : 'Try again in a moment.';
  }

  /**
   * Settings → About, only while the app's background helper doesn't answer: in plain words what is off, and what the
   * app found out (for a viewer who reports it; js/proxy.js diagnose).
   */
  function helperRow() {
    if (typeof StreamProxy === 'undefined' || !StreamProxy.isDown || !StreamProxy.isDown()) return [];
    var d = StreamProxy.diagnosis && StreamProxy.diagnosis(), found = '';
    if (d) {
      found = d.running === 'yes' || d.lan === 'answered' ? ' It runs, but the app can\'t reach it.' : d.running === 'no' ? ' It did not start.' : '';
    }
    return [{ info: true, what: 'Background helper not running',
      sub: 'Multiview and app updates are off on this TV for now, and some videos play in lower quality.' + found }];
  }

  function showQr(url) {
    var qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    var box = $('login-qr');
    box.innerHTML = qr.createImgTag(6, 0);
    box.classList.remove('hidden');
  }

  function onToken(token) {
    loginJob = null;
    $('login-status').textContent = 'Signing in…';
    return F1Api.login(token).then(function () {
      toast('Signed in as ' + (Auth.profile().firstName || 'you'));
      enterBrowse(function () { askDiagnosticsOnce(); });
    }).catch(function (e) {
      Auth.clear();
      showLogin('Sign-in failed. ' + plainReason(e));
    });
  }

  function ensureSession() {
    var t = Auth.token();
    if (t && t === F1Api.state.ascendon && F1Api.state.entitlement) return Promise.resolve(true);
    function renewAndLogin() {
      return Auth.renew().then(function (fresh) {
        if (!fresh) return false;
        return F1Api.login(fresh).then(function () { return true; });
      });
    }
    if (t) return F1Api.login(t).then(function () { return true; }, renewAndLogin);
    return renewAndLogin();
  }

  // navigation tabs

  /** then: run once Home has opened (resuming a video must come after it, or Home takes the screen back). */
  function enterBrowse(then) {
    if (loginJob && loginJob.cancel) loginJob.cancel();
    loginJob = null;
    show('browse');
    checkForUpdate();
    var page = function (uri) { return function () { return F1Api.pageByUri(uri); }; };
    var byId = function (id) { return function () { return F1Api.page(id); }; };
    F1Api.menu().catch(function () { return []; }).then(function (menu) {
      var find = function (re) { return menu.filter(function (m) { return re.test(m.title); })[0]; };
      var home = find(/^home$/i), season = find(/season/i);
      seasonUri = season ? season.uri : null;
      seasonTitle = season ? season.title : '';
      navTabs = [{ title: 'Home', key: 'home', kind: 'home', load: home ? page(home.uri) : byId(F1Api.HOME_PAGE_ID) }];
      if (season) navTabs.push({ title: 'Schedule', key: 'schedule', run: function () { openCalendar(season.uri); } });
      navTabs.push({ title: 'Standings', key: 'standings', run: function () { openStandings(); } });
      menu.forEach(function (m) {
        if (m === home || m === season || /search/i.test(m.title)) return;
        navTabs.push({ title: m.title, load: page(m.uri) });
      });
      if (!menu.length) navTabs.push({ title: 'Archive', load: byId(F1Api.ARCHIVE_PAGE_ID) });
      var who = Auth.profile();
      navTabs.push(Auth.token()
        ? { title: who.firstName || 'Account', key: 'account', account: true, run: function () { openAccount(); } }
        : { title: 'Sign in', account: true, glide: false, run: function () { showLogin(null, function () { show('browse'); openTab(0); }); } });

      var nav = $('topnav');
      nav.innerHTML = '';
      navTabs.forEach(function (t, i) {
        var e = el('div', 'nav-item' + (t.account ? ' account' : ''), t.title);
        if (t.account) e.setAttribute('data-initial', (Auth.token() && t.title.charAt(0)) || '');
        e._tab = i;
        nav.appendChild(e);
      });
      openTab(0);
      if (then) then();
    });
  }

  function markLive(on) {
    Array.prototype.forEach.call($('topnav').children, function (e) {
      if (e.textContent === 'Home') e.classList.toggle('has-live', !!on);   // Schedule has no dot: Home leads to what is live
    });
  }

  function markTab(i) {
    var items = $('topnav').children;
    for (var j = 0; j < items.length; j++) items[j].classList.toggle('active', j === i);
  }

  /** opts.keepNavFocus: opened by gliding along the top bar, which keeps the focus. */
  function openTab(i, opts) {
    var t = navTabs[i], from = currentTab;
    clearTimeout(navSwitchTimer);
    navSwitchTimer = null;
    navHold = !!(opts && opts.keepNavFocus);
    if (!navHold) navCursor = -1;
    // BACK from a tab goes to the tab it was opened from, or Home; BACK on Home exits.
    backStack = [];
    markTab(i);
    if (t.run) {
      backStack.push(function () { show('browse'); openTab(from); });
      return t.run();
    }
    if (i !== 0) backStack.push(function () { show('browse'); openTab(0); });
    currentTab = i;
    markTab(i);
    show('browse');
    currentPage = { title: t.title, load: t.load, kind: t.kind, root: true };
    renderPage(currentPage);
  }

  // browse (rails)

  function openPage(title, load) {
    navCursor = -1;
    var prev = currentPage, focus = grid ? { r: grid.r, c: grid.c.slice() } : null;
    backStack.push(function () { show('browse'); currentPage = prev; renderPage(prev, focus); });
    currentPage = { title: title, load: load };
    renderPage(currentPage);
  }

  function renderPage(pg, focus) {
    syncTopbar();
    $('page-title').textContent = pg.root ? '' : pg.title;
    var rails = $('rails');
    rails.innerHTML = '';
    rails.appendChild(el('div', 'empty', 'Loading…'));
    // The last page's tiles are gone; until this one loads only the top nav works.
    buildBrowseGrid([]);
    var seq = navSeq, gen = pg.gen = (pg.gen || 0) + 1;
    pg.dropped = false;
    pg.layout = null;   // nothing drawn: a refresh meanwhile draws its rails
    // Dropped if the viewer is elsewhere now; drawn if they came back to this page meanwhile. Only the page's latest
    // load draws: a slow first one must not replace what a later render or refresh has drawn since.
    var gone = function () {
      if (currentPage !== pg || pg.gen !== gen) return true;
      if (seq !== navSeq && screen !== 'browse') { pg.dropped = true; return true; }
      return false;
    };
    pg.load().then(function (containers) {
      if (gone()) return;
      var list = pageRails(pg, containers);
      pg.layout = railsLayout(list);
      drawRails(list, focus);
    }).catch(function (e) {
      if (gone()) return;
      rails.innerHTML = '';
      rails.appendChild(el('div', 'empty', 'Could not load this page. ' + plainReason(e)));
      buildBrowseGrid([], focus);
    });
  }

  function pageRails(pg, containers) {
    var list = railsFromContainers(containers);
    var weekend = F1Api.scheduleFrom(containers);
    if (weekend && weekend.events.length) list.unshift(weekendRail(weekend));
    if (pg.kind === 'home') markLive(weekend && weekend.events.some(function (ev) { return status(ev) === 'live'; }));
    preferHeroArt(list);
    return list;
  }

  /**
   * The same video in two rails often has two pictures (a session card, and a clean landscape photo). The showcase
   * takes the other one when its tile's own picture is the card, so it doesn't repeat the thumbnail.
   */
  function preferHeroArt(list) {
    var seen = {};
    list.forEach(function (r) {
      r.tiles.forEach(function (t) {
        if (!t.contentId || !t.image) return;
        (seen[t.contentId] = seen[t.contentId] || []).push(t);
      });
    });
    Object.keys(seen).forEach(function (id) {
      var tiles = seen[id];
      tiles.forEach(function (t) {
        t.heroImage = null;
        for (var i = 0; i < tiles.length; i++) {
          var o = tiles[i].image;
          if (o !== t.image && /landscape_hero/.test(o) && !/landscape_hero/.test(t.image)) t.heroImage = o;
        }
      });
    });
  }

  /** Compare rail contents separately from their live/upcoming badges. */
  function railsLayout(list) {
    return JSON.stringify(list.map(function (r) {
      return [r.title, r.tiles.map(function (t) { return [t.contentId || t.uri, t.title, t.sub, t.image]; })];
    }));
  }

  /** Refresh badges in place; redraw rails only when their contents change. */
  function refreshPage(pg) {
    pg.load().then(function (containers) {
      if (currentPage !== pg || screen !== 'browse' || dialog || !grid) return;
      var list = pageRails(pg, containers), layout = railsLayout(list);
      if (layout !== pg.layout) {
        pg.layout = layout;
        pg.gen = (pg.gen || 0) + 1;   // a load still under way would draw older rails
        pg.dropped = false;
        return drawRails(list, sameTileFocus(list));
      }
      var fresh = [];
      list.forEach(function (r) { fresh = fresh.concat(r.tiles); });
      Array.prototype.forEach.call($('rails').querySelectorAll('.tile'), function (e, i) { if (fresh[i]) updateTile(e, fresh[i]); });
      var cur = grid.current();
      if (cur && cur._tile) updateBrowseHero(cur._tile, cur._rail);
    }).catch(function () { /* keep what is shown */ });
  }

  /** After a refresh: the focus on the tile it was on, wherever that has moved; else the same place. */
  function sameTileFocus(list) {
    var focus = { r: grid.r, c: grid.c.slice() }, cur = grid.current(), t = cur && cur._tile;
    var key = t && (t.contentId || t.uri), top = railTop();
    if (!key) return focus;
    // Its rail's title, to prefer the same tile in the same rail when a video is in two rails.
    var oldRail = cur.parentNode && cur.parentNode.parentNode, oldTitle = oldRail && oldRail.querySelector('.rail-title');
    var railTitle = oldTitle ? oldTitle.textContent : '';
    var best = null;
    list.forEach(function (rail, r) {
      rail.tiles.forEach(function (tile, c) {
        if ((tile.contentId || tile.uri) !== key) return;
        if (!best || (rail.title === railTitle && best.title !== railTitle)) best = { r: r + top, c: c, title: rail.title };
      });
    });
    if (best) { focus.r = best.r; focus.c[best.r] = best.c; }
    return focus;
  }

  function updateTile(e, t) {
    e._tile = t;
    e.classList.toggle('upcoming', !!t.upcoming);
    var img = e.querySelector('.tile-img'), badge = img.querySelector('.tile-badge');
    var art = img.querySelector('.tile-art'), spoiler = !spoilerSafe(t);
    if (art.classList.contains('spoiler') !== spoiler) {
      art.classList.toggle('spoiler', spoiler);
      var src = artUrl(t, 384, 216);
      art.style.backgroundImage = src ? 'url("' + src + '")' : '';
    }
    if (!t.badge) { if (badge) img.removeChild(badge); return; }
    if (!badge) { badge = el('div'); img.appendChild(badge); }
    badge.className = 'tile-badge ' + t.badge.cls;
    badge.textContent = t.badge.text;
  }

  function railsFromContainers(containers) {
    var out = [];
    (containers || []).forEach(function (c) {
      if (c.layout === 'interactive_schedule') return;
      var inner = c.retrieveItems && c.retrieveItems.resultObj && c.retrieveItems.resultObj.containers;
      var items = inner || (c.metadata && c.metadata.contentType ? [c] : []);
      var label = (c.metadata && (c.metadata.label || c.metadata.title)) || '';
      var tiles = items.map(toTile).filter(function (t) { return t && (t.contentId || t.uri); });
      // F1's CMS names its top rail after the component: "Home Super Hero Carousel", since Qatar 2026 "Home Hero - All
      // platforms Carousel QAT" (it showed on Home again, user 2026-12-03). Any such component name is "Featured".
      if (/^Home\s+(?:Super\s+)?Hero\b|\bCarousel\b|\bAll\s+platforms\b/i.test(label)) label = 'Featured';
      if (tiles.length) out.push({ title: inner ? label : '', tiles: tiles });
    });
    // A page of bare items (no rails) becomes one rail.
    if (out.length > 1 && out.every(function (r) { return !r.title && r.tiles.length === 1; })) {
      out = [{ title: '', tiles: out.map(function (r) { return r.tiles[0]; }) }];
    }
    return out;
  }

  function toTile(item) {
    var m = item.metadata || {};
    var action = (item.actions && item.actions[0]) || {};
    var emf = m.emfAttributes || {};
    var sub = [emf.Meeting_Name || emf.Global_Title, m.contentSubtype].filter(Boolean).join(' · ');
    var title = m.titleBrief || m.title || '';
    return {
      title: title,
      sub: sub,
      desc: distinctText([m.longDescription, m.shortDescription], title),
      duration: m.uiDuration || '',
      image: m.pictureUrl,
      contentId: m.contentType === 'VIDEO' ? (m.contentId || item.id) : null,
      uri: action.uri && /\/PAGE\//.test(action.uri) ? action.uri : null,
      badge: m.contentSubtype === 'LIVE' ? { text: 'LIVE', cls: 'live' } : null,
      raw: item
    };
  }

  /** The first of texts that says more than the title (F1 describes "Practice 2" as "Practice 2"), or ''. */
  function distinctText(texts, title) {
    var same = String(title || '').trim().toLowerCase();
    for (var i = 0; i < texts.length; i++) {
      var t = String(texts[i] || '').trim();
      if (t && t.toLowerCase() !== same) return t;
    }
    return '';
  }

  /** "This weekend" rail from the page's broadcast schedule; focus lands on live/next. */
  function weekendRail(weekend) {
    var focus = 0, found = false;
    var tiles = weekend.events.map(function (ev, i) {
      var st = status(ev);
      if (!found && st !== 'done') { focus = i; found = true; }
      return scheduleTile(ev);
    });
    if (!found) focus = tiles.length - 1;
    // An archived weekend's page has the same schedule: "This weekend" only while it is (or just was) on.
    var last = weekend.events[weekend.events.length - 1];
    var current = found || (last && Date.now() - (last.end || last.start + 2 * 3600000) < 3 * 86400000);
    return { title: (current ? 'This weekend' : 'Broadcasts') + (weekend.meeting ? ' · ' + weekend.meeting : ''), tiles: tiles, focus: focus };
  }

  function scheduleTile(ev) {
    var st = status(ev);
    var badge = st === 'live' ? { text: 'LIVE', cls: 'live' }
      : st === 'upcoming' ? { text: capitalise(when(ev.start)), cls: 'soon' } : { text: 'Replay', cls: 'done' };
    return {
      title: ev.title,
      sub: [ev.series, dayDate(ev.start) + ' ' + hhmm(ev.start)].filter(Boolean).join(' · '),
      desc: ev.desc || '',
      image: ev.pictureUrl,
      contentId: ev.contentId,
      badge: badge,
      event: ev,
      upcoming: st === 'upcoming'
    };
  }

  function drawRails(rails, focus) {
    var root = $('rails');
    root.innerHTML = '';
    if (!rails.length) {
      root.appendChild(el('div', 'empty', 'Nothing here right now.'));
      return buildBrowseGrid([], focus);
    }
    var inner = el('div', 'rails-inner');
    root.appendChild(inner);
    var rows = rails.map(function (rail) {
      var r = el('div', 'rail');
      if (rail.title) r.appendChild(el('div', 'rail-title', rail.title));
      var track = el('div', 'rail-track');
      r.appendChild(track);
      inner.appendChild(r);
      return rail.tiles.map(function (t) {
        var tile = el('div', 'tile' + (t.upcoming ? ' upcoming' : ''));
        var img = el('div', 'tile-img');
        var art = el('div', 'tile-art' + (spoilerSafe(t) ? '' : ' spoiler'));
        var src = artUrl(t, 384, 216);
        if (src) art.style.backgroundImage = 'url("' + src + '")';
        img.appendChild(art);
        if (t.badge) img.appendChild(el('div', 'tile-badge ' + t.badge.cls, t.badge.text));
        tile.appendChild(img);
        tile.appendChild(el('div', 'tile-title', t.title));
        if (t.sub) tile.appendChild(el('div', 'tile-sub', t.sub));
        tile._tile = t;
        tile._rail = rail.title;
        track.appendChild(tile);
        return tile;
      });
    });
    if (!focus && rails[0].focus != null) {
      focus = { r: railTop(), c: [] };
      focus.c[focus.r] = rails[0].focus;
    }
    buildBrowseGrid(rows, focus);
  }

  /** The first rail's row in the browse grid: 1 under the top bar (row 0) on the menu's pages, else 0. */
  function railTop() { return currentPage && currentPage.root ? 1 : 0; }

  /** On the menu's pages row 0 is the top bar; rails follow. Pages opened from a tile have only their rails. */
  function buildBrowseGrid(railRows, focus) {
    var top = railTop();
    grid = new Focus.Grid(top ? [navRow()].concat(railRows) : railRows, {
      onSelect: function (e) {
        if (e._tab != null) return openTab(e._tab);
        selectTile(e._tile);
      },
      onMove: function (r, c, e) {
        if (e._tab != null) { navCursor = e._tab; return; }
        navHold = false;
        navCursor = -1;
        updateBrowseHero(e._tile, e._rail);
        var track = e.parentNode;
        track.style.transform = 'translate3d(' + (-Math.max(0, c - 1) * 408) + 'px, 0, 0)';
        if (inner) shiftY(inner, -Math.max(0, track.parentNode._top - 20));
      }
    });
    // Each rail's place, read once now rather than after every focus change.
    var inner = document.querySelector('.rails-inner');
    railRows.forEach(function (row) { var rail = row[0] && row[0].parentNode.parentNode; if (rail) rail._top = rail.offsetTop; });
    grid.home = railRows.length ? top : 0;   // where ▼ from the top bar goes
    grid.r = grid.home;
    if (focus) {
      grid.r = Math.max(0, Math.min(focus.r, grid.rows.length - 1));
      for (var i = 0; i < grid.rows.length; i++) {
        if (focus.c[i] != null) grid.c[i] = Math.min(focus.c[i], grid.rows[i].length - 1);
      }
    }
    if (top && !keepNavCursor(grid)) {
      if (navHold) grid.r = 0;   // gliding along the top bar: the focus stays there while the pages change
      var active = navTabs.indexOf(navTabs.filter(function (t) { return t.title === (currentPage && currentPage.title); })[0]);
      if (active >= 0) grid.c[0] = active;
    }
    // On the top nav the showcase has the tile the rails would focus (grid.apply calls no onMove there).
    var first = railRows.length && railRows[0][grid.c[top] || 0];
    if (!railRows.length || (top && grid.r === 0)) updateBrowseHero(first && first._tile, first && first._rail);
    grid.apply();
  }

  /**
   * The showcase over the top of a root page (Home, the menu's pages): the focused tile's artwork (blurred as its
   * tile is in spoiler-free mode), badge, rail, title and line. Pages opened from a tile keep their title instead.
   */
  function updateBrowseHero(tile, railTitle) {
    var on = !!tile && !!(currentPage && currentPage.root);
    $('screen-browse').classList.toggle('has-hero', on);
    $('browse-hero').classList.toggle('hidden', !on);
    if (!on) return;
    var art = $('browse-hero-art'), src = artUrl(tile, 1280, 720, tile.heroImage), bg = src ? 'url("' + src + '")' : '';
    art.classList.toggle('spoiler', !spoilerSafe(tile));
    if (art._src !== bg) { art._src = bg; art.style.backgroundImage = bg; }
    var meta = $('browse-hero-meta');
    meta.innerHTML = '';
    if (tile.badge) meta.appendChild(el('span', 'badge ' + tile.badge.cls, tile.badge.text));
    if (railTitle) meta.appendChild(el('span', 'browse-hero-rail', railTitle));
    $('browse-hero-title').textContent = tile.title;
    var sub = tile.sub || '';
    if (tile.duration && sub.indexOf(tile.duration) < 0) sub = sub ? sub + ' · ' + tile.duration : tile.duration;
    $('browse-hero-sub').textContent = sub;
    // F1's words can give the result away ("Verstappen wins in Abu Dhabi"): spoiler-free mode keeps them for what is safe.
    var desc = $('browse-hero-desc'), text = spoilerSafe(tile) && tile.desc || '';
    desc.textContent = text;
    desc.classList.toggle('hidden', !text);
  }

  /** Tiny thumbnails hide spoilers even if the TV draws a frame before applying the CSS blur. */
  function artUrl(t, w, h, image) {
    image = image || t.image;
    return spoilerSafe(t) ? F1Api.imageUrl(image, w, h) : F1Api.imageUrl(image, 32, 18);
  }

  function spoilerSafe(t) {
    return !Settings.get('spoilerFree') || t.upcoming || (t.badge && t.badge.text === 'LIVE') || !t.contentId;
  }

  function selectTile(t) {
    if (t.contentId) return openFeeds(t.contentId, t);
    if (t.uri) return openPage(t.title, function () { return F1Api.pageByUri(t.uri); });
    toast('This item can\'t be opened yet.');
  }

  // lists: calendar, weekend, account

  /** The list screen while its list loads. tab: the menu's list it is (its top bar works meanwhile). */
  function listLoading(title, sub, tab) {
    show('list');
    $('list-title').textContent = title;
    $('list-sub').textContent = sub;
    $('list-inner').innerHTML = '';
    setListSide(false);
    grid = null;
    if (tab) tabLoading(tab);
  }

  /** A menu list that is loading: the top bar shows, with the focus on its tab (◀ ▶ glide on; nothing below yet). */
  function tabLoading(key) {
    listTab = key;
    syncTopbar();
    var i = Math.max(0, tabIndex(key));
    markTab(i);
    grid = new Focus.Grid([navRow()]);
    grid.c[0] = i;
    keepNavCursor(grid);
    grid.apply();
  }

  /** The card beside the list (on: the list narrows to make room), emptied. */
  function setListSide(on) {
    var side = $('list-side');
    side.innerHTML = '';
    side._card = null;
    side.classList.toggle('hidden', !on);
    $('screen-list').classList.toggle('list-split', !!on);
    clearTimeout(sideImageTimer);
  }

  /** The side card's parts, built once per list: a 16:9 picture (or a settings preview), then its words. */
  function sideCard() {
    var side = $('list-side');
    if (side._card) return side._card;
    var card = el('div', 'side-card'), art = card.appendChild(el('div', 'side-art empty')), body = el('div', 'side-body');
    var c = { art: art, img: art.appendChild(el('div', 'side-img')), pv: art.appendChild(el('div', 'side-preview')),
      eyebrow: body.appendChild(el('div', 'side-eyebrow')), title: body.appendChild(el('div', 'side-title')),
      sub: body.appendChild(el('div', 'side-sub')), facts: body.appendChild(el('div', 'side-facts')),
      note: body.appendChild(el('div', 'side-note')), foot: body.appendChild(el('div', 'side-foot')), card: card };
    // The foot: the status pill and time left on the left, the series' logos on the right (never over the words).
    c.badge = c.foot.appendChild(el('span', 'side-badge hidden'));
    c.left = c.foot.appendChild(el('span', 'side-left'));
    c.marks = c.foot.appendChild(el('div', 'card-marks'));
    card.appendChild(body);
    c.bar = card.appendChild(el('div', 'side-progress hidden'));
    side.innerHTML = '';
    side.appendChild(card);
    side._card = c;
    return c;
  }

  /**
   * The side card's picture: blanked at once, the new one asked for after the focus rests 120 ms (quick presses
   * through the list fetch nothing), then faded in.
   */
  var sideImageTimer = null;
  function sideImage(c, url, blur) {
    var bg = url ? 'url("' + url + '")' : '';
    c.pv.innerHTML = '';
    // Blurred at once (a spoiler never shows sharp, even for a moment); sharp again only with the next picture.
    if (blur) c.img.classList.add('spoiler');
    if (c.img._bg === bg) return;
    c.img._bg = bg;
    c.art.classList.toggle('empty', !url);
    c.img.classList.add('fading');
    clearTimeout(sideImageTimer);
    sideImageTimer = setTimeout(function () {
      c.img.style.backgroundImage = bg;
      c.img.classList.toggle('spoiler', !!blur);
      c.img.classList.remove('fading');
    }, 120);
  }

  /** The side card's words; badge: [text, 'live' or ''] or null. */
  function sideText(c, eyebrow, title, sub, badge, note) {
    c.eyebrow.textContent = eyebrow || '';
    c.title.textContent = title || '';
    c.sub.textContent = sub || '';
    c.badge.textContent = badge ? badge[0] : '';
    c.badge.className = 'side-badge' + (badge && badge[1] ? ' ' + badge[1] : '') + (badge && badge[0] ? '' : ' hidden');
    c.note.textContent = note || '';
    c.facts.innerHTML = '';
    c.left.textContent = '';
    c.bar.classList.add('hidden');
    c.marks.innerHTML = '';
  }

  /**
   * A series' logo (bundled in img/), else a small pill with F1's short name (F1, F2, F3, F1A) if the picture can't
   * load (or for a series without a bundled logo). cls sizes it: 'card' (the cards' lower right corner).
   */
  var SERIES_LOGOS = { F1: 'img/logo.png', F2: 'img/series/f2.svg', F3: 'img/series/f3.svg', F1A: 'img/series/f1a.svg',
    PSC: 'img/series/psc.svg' };
  function seriesLogo(code, cls) {
    code = String(code || '').toUpperCase();
    var pill = el('span', 'series-pill', code);
    if (!SERIES_LOGOS[code]) return pill;
    var img = document.createElement('img');
    img.className = 'series-logo ' + cls + ' series-' + code.toLowerCase();
    img.alt = code;
    img.onerror = function () { if (img.parentNode) img.parentNode.replaceChild(pill, img); };
    img.src = SERIES_LOGOS[code];
    return img;
  }

  /** The series logos in a card's lower right corner (a weekend: every series racing there; a broadcast: its own). */
  function cardMarks(target, codes) {
    target.innerHTML = '';
    (codes || []).forEach(function (code) { if (code) target.appendChild(seriesLogo(code, 'card')); });
  }

  /**
   * Which support series race at each weekend ({ meetingKey: ['F2', 'F3'] }), kept in localStorage: F1 TV's search
   * for the season (asked again after 6 hours), plus what an opened weekend's own schedule says.
   */
  var SERIES_STORE = 'f1tv.series', SERIES_FRESH_MS = 6 * 3600000;
  function storedSeries() {
    try { return JSON.parse(localStorage.getItem(SERIES_STORE)) || {}; } catch (e) { return {}; }
  }
  function saveSeries(st) { try { localStorage.setItem(SERIES_STORE, JSON.stringify(st)); } catch (e) { /* full: next time */ } }
  function knownSeries(key) { var map = storedSeries().map || {}; return map[key] || null; }
  /** The weekend's series for its card: F1 (every weekend), then the support series known for it. */
  function weekendSeries(mt) { return ['F1'].concat(knownSeries(mt.key) || []); }
  function refreshSeries(year) {
    var st = storedSeries();
    if (st.year === year && Date.now() - (st.at || 0) < SERIES_FRESH_MS) return Promise.resolve(false);
    return F1Api.seriesOfMeetings(year).then(function (found) {
      var map = st.year === year ? st.map || {} : {};
      Object.keys(found).forEach(function (k) { map[k] = found[k]; });
      saveSeries({ year: year, at: Date.now(), map: map });
      return true;
    }, function (e) { diag('schedule.series_failed', { status: e.status || null, error: e }); return false; });
  }
  /** A weekend's own schedule names its series: kept for Schedule's rows and card. */
  function learnSeries(mt, events) {
    if (!mt.key || !events.length) return;
    var codes = [];
    events.forEach(function (ev) { if (ev.seriesCode && ev.seriesCode !== 'F1' && codes.indexOf(ev.seriesCode) < 0) codes.push(ev.seriesCode); });
    var st = storedSeries(), year = mt.start ? new Date(mt.start).getFullYear() : st.year;
    if (st.year !== year) st = { year: year, at: 0, map: {} };
    st.map = st.map || {};
    st.map[mt.key] = codes;
    saveSeries(st);
  }

  /** "Sun 29 Nov, 13:00–14:10 · 1 h 10 min" for a broadcast. */
  function broadcastTime(ev) {
    var end = ev.end ? '–' + hhmm(ev.end) : '';
    var len = lengthText(ev.duration || (ev.end ? (ev.end - ev.start) / 1000 : 0));
    return dayDate(ev.start) + ', ' + hhmm(ev.start) + end + (len ? ' · ' + len : '');
  }

  /** F1's own sessions (not shows) get the track's facts; the race also its laps. */
  var F1_SESSION = /^(Practice \d|Qualifying|Sprint Qualifying|Sprint|Race)$/;

  /**
   * The highlighted broadcast in the weekend's side card: series and round, its name, the weekend and circuit, when
   * and how long, and how it stands (live: time left and a bar of how far it is).
   */
  function broadcastSide(mt, ev) {
    var c = sideCard(), st = status(ev);
    c.card.classList.add('steady');
    var eyebrow = [ev.round || mt.round ? 'Round ' + (ev.round || mt.round) : '', mt.country || ''].filter(Boolean).join(' · ');
    var where = ev.circuit || (mt.circuit ? mt.circuit + (mt.near && mt.near !== mt.circuit && mt.near !== mt.country ? ', near ' + mt.near : '') : '');
    var badge = st === 'live' ? ['LIVE', 'live'] : st === 'upcoming' ? [until(ev.start), ''] : null;
    sideText(c, eyebrow, ev.title, [mt.name || ev.meeting, where].filter(Boolean).join(' · '), badge, ev.desc);
    cardMarks(c.marks, [ev.seriesCode]);
    var f1 = /^(F1|FORMULA 1)$/i.test(ev.seriesCode || ev.series) && F1_SESSION.test(ev.title);
    sideFacts(c, [['', broadcastTime(ev)], ['Race laps', f1 && ev.title === 'Race' ? mt.laps : ''],
      ['Track length', f1 && mt.trackKm ? mt.trackKm + ' km' : '']]);
    if (st === 'live') {
      var end = ev.end || ev.start + 2 * 3600000, left = Math.round((end - Date.now()) / 60000);
      if (left > 0 && Date.now() >= ev.start) c.left.textContent = (left < 60 ? left + ' min' : lengthText(left * 60)) + ' left';
      c.bar.style.width = progressPct(ev) + '%';
      c.bar.classList.remove('hidden');
    }
  }

  /** A small flag image before an element's words (a country's weekend); it goes away if the picture can't load. */
  function prependFlag(target, url, cls) {
    if (!url) return;
    var img = document.createElement('img');
    img.className = 'flag ' + (cls || '');
    img.alt = '';
    img.onerror = function () { if (img.parentNode) img.parentNode.removeChild(img); };
    img.src = url;
    target.insertBefore(img, target.firstChild);
  }

  /** Lines under the card's words: [label, value] (label '' for a plain line); missing values are left out. */
  function sideFacts(c, lines) {
    c.facts.innerHTML = '';
    lines.forEach(function (l) {
      if (!l[1]) return;
      var row = el('div', 'side-fact');
      if (l[0]) row.appendChild(el('span', 'side-fact-label', l[0] + ': '));
      row.appendChild(document.createTextNode(l[1]));
      c.facts.appendChild(row);
    });
  }

  /**
   * Renders a vertical list. rows: [{ day } | { when, what, sub, badge, badgeCls, past, info, run }], and for
   * standings and results: colour (team), img (headshot; code shows without one), pct (points as a share of the
   * leader's), delta (gap to the leader), featured, icon (an iconSvg name), cls.
   * spec.tab: the menu's list this is ('schedule', 'standings', 'account'): the top bar shows and is row 0 of the
   * grid. spec.side(row): fills the card beside the list for the focused row (the list narrows for it).
   * focusIndex is the index into the focusable rows.
   */
  var listSerial = 0;   // which list shows (a late answer must not redraw another one)
  function renderList(spec, focusIndex) {
    listSerial++;
    show('list');
    listTab = spec.tab || null;
    syncTopbar();
    $('list-title').textContent = spec.title;
    prependFlag($('list-title'), spec.flag, 'title-flag');
    $('list-sub').textContent = spec.sub || '';
    setListSide(!!spec.side);
    var inner = $('list-inner'), body = $('list-body');
    inner.innerHTML = '';
    inner.style.transform = '';
    body.classList.remove('scrolled');
    if (spec.header) inner.appendChild(spec.header);
    var rows = [];
    spec.rows.forEach(function (row) {
      if (row.day) return inner.appendChild(el('div', 'list-day', row.day));
      // A switch between views of the list (Standings: Drivers | Constructors): one focus row, its choices side by side.
      if (row.choices) {
        var sw = el('div', 'list-switch'), cells = [];
        row.choices.forEach(function (ch) {
          var b = el('div', 'list-choice' + (ch.on ? ' on' : ''), ch.label);
          b._row = ch;
          b._anchor = sw;
          sw.appendChild(b);
          cells.push(b);
        });
        inner.appendChild(sw);
        return rows.push(cells);
      }
      var compact = row.colour !== undefined || row.img !== undefined;
      var e = el('div', 'list-row' + (row.past ? ' past' : '') + (row.info ? ' info' : '') + (compact ? ' compact' : '') +
        (row.featured ? ' featured' : '') + (row.cls ? ' ' + row.cls : ''));
      if (row.icon) {
        var icon = el('div', 'row-icon');
        icon.innerHTML = iconSvg(row.icon);
        e.appendChild(icon);
      } else {
        e.appendChild(el('div', 'when', row.when || ''));
      }
      if (row.colour !== undefined) {
        var bar = el('div', 'row-colour');
        if (row.colour) bar.style.background = row.colour;
        e.appendChild(bar);
      }
      if (row.img !== undefined) {
        var face = el('div', 'row-face');
        if (row.img) face.style.backgroundImage = 'url("' + row.img + '")';
        else if (row.code) monogram(face, row.code, row.colour);
        e.appendChild(face);
      }
      var what = el('div', 'what', row.what);
      if (row.flag) prependFlag(what, row.flag, 'row-flag');
      if (row.sub) what.appendChild(el('small', '', row.sub));
      e.appendChild(what);
      if (row.delta) e.appendChild(el('div', 'row-delta', row.delta));
      if (row.badge) e.appendChild(el('div', 'badge ' + (row.badgeCls || ''), row.badge));
      if (row.pct != null) {
        var progress = el('div', 'row-progress' + (row.barCls ? ' ' + row.barCls : ''));
        progress.style.width = Math.max(0, Math.min(100, row.pct)) + '%';
        if (!row.barCls) progress.style.background = row.colour || '#8e90a0';
        e.appendChild(progress);
      }
      inner.appendChild(e);
      if (row.run) { e._row = row; rows.push([e]); }
    });
    var tabRow = spec.tab ? navRow() : null, first = tabRow ? 1 : 0, sizes = { view: 0 };
    measureRows(sizes, rows, body);
    grid = new Focus.Grid(tabRow ? [tabRow].concat(rows) : rows, {
      onSelect: function (e) {
        if (e._tab != null) return openTab(e._tab);
        for (var i = 0; i < rows.length; i++) if (rows[i].indexOf(e) >= 0) return e._row.run(i);
      },
      onMove: function (r, c, e) {
        if (e._tab != null) { navCursor = e._tab; return; }   // the top bar: the list stays as it is
        navHold = false;
        navCursor = -1;
        var top = rowTop(e), view = measureRows(sizes, rows, body) || body.clientHeight;
        var y = Math.max(0, spec.header ? top + rowHeight(e) - view + 40 : top - view / 2 + 60);
        shiftY(inner, -y);
        body.classList.toggle('scrolled', y > 0);
        if (e._row && e._row.choose && !e._row.on) return e._row.choose();   // ◀ ▶ on a switch: that view at once
        if (spec.onFocus) spec.onFocus(e._row);
        if (spec.side) spec.side(e._row);
      }
    });
    // A switch row's column is its chosen view.
    rows.forEach(function (row, i) {
      row.forEach(function (e, j) { if (e._row && e._row.choose && e._row.on) grid.c[i + first] = j; });
    });
    var at = Math.max(0, Math.min(focusIndex || 0, rows.length - 1));
    grid.home = rows.length ? at + first : 0;   // where ▼ from the top bar goes
    grid.r = tabRow && navHold ? 0 : grid.home;
    if (tabRow) {
      grid.c[0] = Math.max(0, tabIndex(spec.tab));
      markTab(grid.c[0]);
      keepNavCursor(grid);
    }
    grid.apply();
    // The card is for the row the list would focus, also while the focus is on the top bar.
    var cur = grid.current();
    if (spec.side && !(cur && cur._row)) spec.side(rows.length ? rows[at][0]._row : null);
  }

  function openCalendar(seasonUri) {
    listLoading('Schedule', 'Loading the calendar…', 'schedule');
    var seq = navSeq;
    F1Api.pageByUri(seasonUri).then(function (containers) {
      if (seq !== navSeq) return;   // the viewer went back meanwhile
      showCalendar(F1Api.seasonFrom(containers));
    }).catch(function (e) { if (seq === navSeq) $('list-sub').textContent = 'Could not load the calendar. ' + plainReason(e); });
  }

  /** "2026 season": the season the menu lists (in January that can be the past year). */
  function seasonLabel() {
    var y = /^\d{4}/.exec(seasonTitle);
    return (y ? y[0] : new Date().getFullYear()) + ' season';
  }

  /** "5–7 Dec", "30 Oct – 1 Nov" or "5 Dec". Meeting dates are whole UTC days (end at 23:59:59Z): read in UTC. */
  function dateRange(start, end) {
    var a = new Date(start), b = new Date(end || start);
    var d1 = a.getUTCDate(), m1 = MONTHS[a.getUTCMonth()], d2 = b.getUTCDate(), m2 = MONTHS[b.getUTCMonth()];
    if (d1 === d2 && m1 === m2) return d2 + ' ' + m2;
    return m1 === m2 ? d1 + '–' + d2 + ' ' + m2 : d1 + ' ' + m1 + ' – ' + d2 + ' ' + m2;
  }

  /**
   * The season's meetings. Built each time it is shown, so BACK to it shows today's badges. A meeting
   * without dates comes last, with no badge.
   */
  function showCalendar(meetings, focusIndex) {
    var now = Date.now(), focus = -1, rows = [];
    var ordered = meetings.filter(function (m) { return m.start; }).concat(meetings.filter(function (m) { return !m.start; }));
    ordered.forEach(function (mt) {
      var dated = !!mt.start, endDay = (mt.end || mt.start) + 86400000;
      var current = dated && mt.start <= now && now < endDay;
      var past = dated && !current && endDay <= now;
      if (focus < 0 && dated && !past) focus = rows.length;
      rows.push({
        when: mt.test ? 'Testing' : (mt.round ? 'Round ' + mt.round : ''),
        what: mt.country || mt.name,
        flag: F1Api.flagUrl(mt.countryKey),
        sub: mt.name + (dated ? ' · ' + dateRange(mt.start, mt.end) : ''),
        // Past weekends get no pill: the dimmed row says it.
        badge: !dated || past ? '' : current ? 'This weekend' : until(mt.start),
        badgeCls: 'status' + (current ? ' on' : ''),   // highlighted, not red: red means a broadcast is live
        past: past,
        mt: mt,
        run: function (idx) {
          backStack.push(function () { showCalendar(meetings, idx); });
          openWeekend(mt);
        }
      });
    });
    var sub = rows.length ? seasonLabel() : 'No race weekends listed yet', focused = null;
    renderList({ title: 'Schedule', sub: sub, rows: rows, tab: 'schedule', side: function (row) {
      focused = row;
      if (row && row.mt) meetingSide(row.mt, row.badge ? [row.badge, row.badgeCls] : null);
    } }, focusIndex != null ? focusIndex : focus < 0 ? rows.length - 1 : focus);
    // Which series race at each weekend comes from F1 TV's search (kept 6 h): the card shows them once known.
    var year = ordered.length && ordered[0].start ? new Date(ordered[ordered.length - 1].start || ordered[0].start).getFullYear() : 0;
    var serial = listSerial;
    if (year) refreshSeries(year).then(function (changed) {
      if (changed && serial === listSerial && focused && focused.mt) meetingSide(focused.mt, focused.badge ? [focused.badge, focused.badgeCls] : null);
    });
  }

  /** A race weekend in the side card: its artwork, round, country, name and dates, and how it stands. */
  function meetingSide(mt, badge, note) {
    var c = sideCard();
    c.card.classList.add('steady');   // one height while scrolling through weekends and broadcasts
    sideImage(c, F1Api.imageUrl(mt.pictureUrl, 960, 540));
    sideText(c, mt.test ? 'Testing' : mt.round ? 'Round ' + mt.round : seasonLabel(), mt.country || mt.name,
      mt.officialName || mt.name, badge, note);
    prependFlag(c.title, F1Api.flagUrl(mt.countryKey), 'side-flag');
    // "Lusail, near Doha"; no "near" when it only repeats the place or the country.
    var near = mt.near && mt.near !== mt.circuit && mt.near !== mt.country ? ', near ' + mt.near : '';
    sideFacts(c, [['', mt.start ? dateRange(mt.start, mt.end) : ''], ['Place', mt.circuit ? mt.circuit + near : ''],
      ['Track length', mt.trackKm ? mt.trackKm + ' km' : ''], ['Race laps', mt.laps]]);
    cardMarks(c.marks, weekendSeries(mt));
  }

  /** How a weekend stands: [badge text, class], as the calendar shows it. */
  function meetingStatus(mt) {
    if (!mt.start) return null;
    var now = Date.now(), endDay = (mt.end || mt.start) + 86400000;
    if (mt.start <= now && now < endDay) return ['This weekend', 'on'];
    return endDay <= now ? null : [until(mt.start), ''];
  }

  function openWeekend(mt) {
    listLoading(mt.country || mt.name, 'Loading…');
    prependFlag($('list-title'), F1Api.flagUrl(mt.countryKey), 'title-flag');
    setListSide(true);
    meetingSide(mt, meetingStatus(mt));
    var seq = navSeq;
    F1Api.pageByUri(mt.uri).then(function (containers) {
      if (seq !== navSeq) return;
      var sched = F1Api.scheduleFrom(containers);
      if (sched) learnSeries(mt, sched.events);
      showWeekend(mt, sched);
    }).catch(function (e) { if (seq === navSeq) $('list-sub').textContent = 'Could not load this page. ' + plainReason(e); });
  }

  /** A weekend list row's pill and live bar, as the broadcast stands now (drawn and redrawn by the weekend ticker). */
  function weekendBadge(ev) {
    var st = status(ev);
    // Past broadcasts get no pill: the dimmed row says it.
    return { st: st, badge: st === 'live' ? 'LIVE' : st === 'upcoming' ? until(ev.start) : '',
      badgeCls: 'status' + (st === 'live' ? ' live' : ''), pct: st === 'live' ? progressPct(ev) : null };
  }

  /** A weekend's broadcasts. Built each time it is shown, so BACK to it shows the badges as they are now. */
  function showWeekend(mt, sched, focusIndex) {
      var rows = [], lastDay = null, focus = -1, count = 0, events = sched ? sched.events : [];
      events.forEach(function (ev) {
        var d = dayDate(ev.start);
        if (d !== lastDay) { rows.push({ day: d }); lastDay = d; }
        var b = weekendBadge(ev);
        if (focus < 0 && b.st !== 'done') focus = count;
        count++;
        rows.push({
          when: hhmm(ev.start),
          what: ev.title,
          sub: ev.series,
          badge: b.badge,
          badgeCls: b.badgeCls,
          pct: b.pct, barCls: 'live-bar',
          past: b.st === 'done',
          ev: ev,
          run: function (idx) {
            openFeeds(ev.contentId, scheduleTile(ev), function () { showWeekend(mt, sched, idx); });
          }
        });
      });
      rows.push({ what: 'All videos from this weekend', sub: 'Shows, press conferences and more', run: function (idx) {
        backStack.push(function () { showWeekend(mt, sched, idx); });
        show('browse');
        markTab(-1);
        currentPage = { title: mt.country || mt.name, load: function () { return F1Api.pageByUri(mt.uri); } };
        renderPage(currentPage);
      } });
      var focused = null;
      var spec = { title: mt.country || mt.name, flag: F1Api.flagUrl(mt.countryKey), sub: mt.name, rows: rows,
        side: function (row) {
          focused = row;
          if (row && row.ev) {
            broadcastSide(mt, row.ev);
            // The highlighted broadcast's own picture (blurred in spoiler-free mode, as its tile is); else the weekend's.
            var t = row.ev.pictureUrl ? scheduleTile(row.ev) : null;
            if (t) sideImage(sideCard(), artUrl(t, 960, 540), !spoilerSafe(t));
            return;
          }
          var live = events.filter(function (ev) { return status(ev) === 'live'; }).length;
          var summary = events.length ? events.length + (events.length === 1 ? ' broadcast' : ' broadcasts') + (live ? ' · ' + live + ' live now' : '') : '';
          meetingSide(mt, live ? ['LIVE', 'live'] : meetingStatus(mt), summary);
        } };
      if (!events.length) spec.sub = 'No broadcast schedule published yet';
      renderList(spec, focusIndex != null ? focusIndex : focus < 0 ? 0 : focus);
      weekendTicker(mt, sched, function () { return focused; });
  }

  /**
   * While a weekend list shows: every 30 s its pills, live bars and the card follow the clock, and around a broadcast's
   * start (20 min before, or while one is live) F1's schedule is asked again, since only F1 says when one is on air
   * (F2 Feature Race, Qatar 2026: on air 14 min before its scheduled start)
   * (the page isn't rate-limited; play requests are, and none is made here).
   */
  var weekendTimer = null;
  function weekendTicker(mt, sched, focusedRow) {
    clearInterval(weekendTimer);
    var serial = listSerial, ticks = 0;
    weekendTimer = setInterval(function () {
      if (serial !== listSerial || screen !== 'list') { clearInterval(weekendTimer); weekendTimer = null; return; }
      ticks++;
      var soon = sched && sched.events.some(function (ev) {
        var st = status(ev);
        return st === 'live' || (st === 'upcoming' && ev.start - Date.now() < 20 * 60000);
      });
      if (soon && ticks % 2 === 0) {
        F1Api.pageByUri(mt.uri).then(function (containers) {
          var fresh = F1Api.scheduleFrom(containers), byId = {};
          if (!fresh || serial !== listSerial) return;
          fresh.events.forEach(function (ev) { byId[ev.contentId] = ev; });
          // Same events, F1's newer word on each: the rows keep their objects (and the focus stays put).
          sched.events.forEach(function (ev) {
            var f = byId[ev.contentId];
            if (f) { ev.subtype = f.subtype; ev.start = f.start; ev.end = f.end; }
          });
          redrawWeekendRows(mt, focusedRow());
        }).catch(function () { /* the next tick asks again */ });
      }
      redrawWeekendRows(mt, focusedRow());
    }, 30000);
  }

  function redrawWeekendRows(mt, focused) {
    var kids = $('list-inner').children;
    for (var i = 0; i < kids.length; i++) {
      var e = kids[i], row = e._row;
      if (!row || !row.ev) continue;
      var b = weekendBadge(row.ev), badge = e.querySelector('.badge'), bar = e.querySelector('.row-progress');
      e.classList.toggle('past', b.st === 'done');
      if (b.badge) {
        if (!badge) badge = e.insertBefore(el('div', 'badge'), bar);
        badge.className = 'badge ' + b.badgeCls;
        badge.textContent = b.badge;
      } else if (badge) e.removeChild(badge);
      if (b.pct != null) {
        if (!bar) bar = e.appendChild(el('div', 'row-progress live-bar'));
        bar.style.width = b.pct + '%';
      } else if (bar) e.removeChild(bar);
    }
    if (focused && focused.ev) broadcastSide(mt, focused.ev);
  }

  // standings and driver pages

  function place(n) { return 'P' + n; }

  /** Points against the leader's: the share for the bar along a row, and the gap ("−98") from P2 on. */
  function pointsShare(points, leader) {
    var p = +points || 0, top = +leader || 0;
    return { pct: top > 0 ? Math.round(100 * p / top) : 0, delta: top > p ? '−' + (Math.round((top - p) * 10) / 10) : '' };
  }

  /*
   * The championship standings: the graph, a Drivers | Constructors switch (◀ ▶ change the list at once, the data is
   * loaded) and the chosen list. kind: 'drivers' or 'teams' (default: the one shown last). BACK from a driver or team
   * returns to the same list and row.
   */
  var standingsKind = 'drivers';
  function openStandings(focus, kind) {
    if (kind) standingsKind = kind;
    listLoading('Standings', 'Loading…', 'standings');
    var seq = navSeq;
    // Headshots and team colours only decorate: the standings show without them after 3 s (a slow timing server held
    // the whole screen on Loading…; Codex review 2026-12-05). They are kept for a day when they come.
    var decoration = Promise.race([Stats.driverInfo(F1Api.state.ascendon), new Promise(function (r) { setTimeout(function () { r({}); }, 3000); })]);
    Promise.all([Stats.driverStandings(), Stats.constructorStandings(), Stats.lastRace(), decoration])
      .then(function (all) {
        if (seq !== navSeq) return;
        var ds = all[0], cs = all[1], last = all[2], info = all[3];
        var teamColour = {};
        ds.drivers.forEach(function (d) { var i = info[d.code]; if (i && i.colour) teamColour[d.teamId] = i.colour; });
        var SWITCH = 1;   // the switch's place among the focusable rows (after the graph)
        var reopen = function (idx) { var k = standingsKind; return function () { openStandings(idx, k); }; };
        var choice = function (k, label) {
          var go = function () { standingsKind = k; draw(SWITCH); };
          return { label: label, on: standingsKind === k, choose: go, run: go };
        };
        var draw = function (at) {
          var teams = standingsKind === 'teams';
          var rows = [{
            what: 'Championship battle', sub: 'How the points built up, round by round', badge: 'Graph', featured: true, icon: 'chart',
            run: function (idx) { backStack.push(reopen(idx)); openBattle(teams ? 'teams' : 'drivers'); }
          }, { choices: [choice('drivers', 'Drivers'), choice('teams', 'Constructors')] }];
          if (!teams) {
            var leader = ds.drivers.length ? ds.drivers[0].points : 0;
            ds.drivers.forEach(function (d) {
              var i = info[d.code] || {}, share = pointsShare(d.points, leader);
              rows.push({
                when: place(d.pos), colour: i.colour || '', img: i.headshot || '', code: d.code,
                what: d.first + ' ' + d.last, sub: d.team + (d.wins ? ' · ' + d.wins + (d.wins === 1 ? ' win' : ' wins') : ''),
                badge: d.points + ' pts', pct: share.pct, delta: share.delta,
                run: function (idx) { backStack.push(reopen(idx)); openDriver(d, i); }
              });
            });
          } else {
            var teamLeader = cs.length ? cs[0].points : 0;
            cs.forEach(function (c) {
              var share = pointsShare(c.points, teamLeader);
              rows.push({
                when: place(c.pos), colour: teamColour[c.id] || '', what: c.name,
                sub: c.wins ? c.wins + (c.wins === 1 ? ' win' : ' wins') : '', badge: c.points + ' pts', pct: share.pct, delta: share.delta,
                run: function (idx) { backStack.push(reopen(idx)); openTeam(c, ds.drivers, info); }
              });
            });
          }
          renderList({ title: 'Standings', sub: seasonLabel() + (last ? ' · after round ' + last.round + ' (' + last.name + ')' : ''), rows: rows,
            tab: 'standings' }, at);
        };
        draw(focus || 0);
      })
      .catch(function (e) { if (seq === navSeq) $('list-sub').textContent = 'Could not load the standings. ' + plainReason(e); });
  }

  function openTeam(team, drivers, info, focus) {
    var rows = drivers.filter(function (d) { return d.teamId === team.id; }).map(function (d) {
      var i = info[d.code] || {};
      return { when: place(d.pos), colour: i.colour || '', img: i.headshot || '', code: d.code, what: d.first + ' ' + d.last,
        sub: d.wins ? d.wins + (d.wins === 1 ? ' win' : ' wins') : '', badge: d.points + ' pts',
        run: function (idx) { backStack.push(function () { openTeam(team, drivers, info, idx); }); openDriver(d, i); } };
    });
    renderList({ title: team.name, sub: place(team.pos) + ' in the constructors\' championship · ' + team.points + ' pts', rows: rows }, focus || 0);
  }

  function svgEl(tag, attrs) {
    var e = document.createElementNS('http://www.w3.org/2000/svg', tag);
    Object.keys(attrs).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    return e;
  }

  /** Points per round (race + sprint) as bars in the team colour, best round labelled. Returns { node, highlight(round) }. */
  function pointsChart(races, colour) {
    var W = 1640, H = 230, top = 34, base = 196, gap = 4;
    var max = Math.max(25, Math.max.apply(null, races.map(function (r) { return r.points + (r.sprint ? r.sprint.points : 0); })));
    var n = Math.max(races.length, 1), slot = W / n, bw = Math.min(56, slot - gap);
    var svg = svgEl('svg', { width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, 'class': 'points-chart' });
    svg.appendChild(svgEl('line', { x1: 0, x2: W, y1: base + 0.5, y2: base + 0.5, 'class': 'axis' }));
    var bars = {}, best = null;
    races.forEach(function (r, i) {
      var pts = r.points + (r.sprint ? r.sprint.points : 0);
      if (!best || pts > best.pts) best = { pts: pts, i: i };
      var h = Math.round((base - top) * pts / max), x = Math.round(i * slot + (slot - bw) / 2);
      if (h > 0) {
        var rad = Math.min(4, h, bw / 2), y = base - h;
        var d = 'M' + x + ',' + base + 'V' + (y + rad) + 'Q' + x + ',' + y + ' ' + (x + rad) + ',' + y +
          'H' + (x + bw - rad) + 'Q' + (x + bw) + ',' + y + ' ' + (x + bw) + ',' + (y + rad) + 'V' + base + 'Z';
        var bar = svgEl('path', { d: d, fill: colour || '#adadb1', 'class': 'bar' });
        svg.appendChild(bar);
        bars[r.round] = bar;
      } else {
        bars[r.round] = svg.appendChild(svgEl('rect', { x: x, y: base - 2, width: bw, height: 2, 'class': 'bar zero' }));
      }
      var lbl = svgEl('text', { x: x + bw / 2, y: H - 8, 'class': 'tick' });
      lbl.textContent = r.round;
      svg.appendChild(lbl);
    });
    if (best && best.pts > 0) {
      var bx = Math.round(best.i * slot + slot / 2), by = base - Math.round((base - top) * best.pts / max) - 10;
      var v = svgEl('text', { x: bx, y: by, 'class': 'value' });
      v.textContent = best.pts;
      svg.appendChild(v);
    }
    return {
      node: svg,
      highlight: function (round) {
        Object.keys(bars).forEach(function (k) { bars[k].setAttribute('class', bars[k].getAttribute('class').replace(/ dim/g, '') + (round && +k !== round ? ' dim' : '')); });
      }
    };
  }

  // championship battle graph

  var battle = null;   // { data, info, ds, cs, mode: 'drivers' | 'teams', idx }

  function openBattle(mode) {
    show('chart');
    grid = null;
    battle = null;   // the last chart's keys must not redraw it while this one loads
    var seq = navSeq;
    $('chart-sub').textContent = 'Loading…';
    $('chart-plot').innerHTML = '';
    $('chart-legend').innerHTML = '';
    $('chart-readout').innerHTML = '';
    Promise.all([Stats.seasonProgress(), Stats.driverInfo(F1Api.state.ascendon), Stats.driverStandings(), Stats.constructorStandings()])
      .then(function (all) {
        if (seq !== navSeq) return;
        if (!all[0].rounds.length) { $('chart-sub').textContent = 'No races yet this season.'; return; }
        battle = { data: all[0], info: all[1], ds: all[2], cs: all[3], mode: mode, idx: all[0].rounds.length - 1 };
        drawBattle();
      })
      .catch(function (e) { if (seq === navSeq) $('chart-sub').textContent = 'Could not load the season. ' + plainReason(e); });
  }

  // Short labels for the chart's line ends and readout (jolpica constructor ids).
  var TEAM_CODES = { mercedes: 'MER', ferrari: 'FER', mclaren: 'MCL', red_bull: 'RBR', rb: 'RB', alpine: 'ALP', haas: 'HAA',
    williams: 'WIL', aston_martin: 'AMR', sauber: 'SAU', audi: 'AUD', cadillac: 'CAD' };

  /** The plotted series: top 6 drivers or teams, cumulative points per round, in team colours. */
  function battleSeries() {
    var b = battle, rounds = b.data.rounds, teamColour = {}, teamName = {};
    b.ds.drivers.forEach(function (d) {
      var i = b.info[d.code];
      if (i && i.colour && !teamColour[d.teamId]) teamColour[d.teamId] = i.colour;
      if (i && i.team && !teamName[d.teamId]) teamName[d.teamId] = i.team;   // F1's own name, e.g. "Racing Bulls"
    });
    function cumulative(perRound) {
      var sum = 0;
      return rounds.map(function (r) { sum += perRound[r.round] || 0; return sum; });
    }
    if (b.mode === 'teams') {
      return assignDashes(b.cs.slice(0, 6).map(function (c) {
        var src = b.data.teams[c.id] || { perRound: {} };
        var name = teamName[c.id] || c.name.replace(/ F1 Team$/, '');
        return { label: TEAM_CODES[c.id] || name.slice(0, 3).toUpperCase(), name: name, colour: teamColour[c.id] || '#adadb1',
          values: cumulative(src.perRound) };
      }));
    }
    return assignDashes(b.ds.drivers.slice(0, 6).map(function (d) {
      var src = b.data.drivers[d.id] || { perRound: {} };
      return { label: d.code, name: d.first + ' ' + d.last, colour: (b.info[d.code] || {}).colour || teamColour[d.teamId] || '#adadb1',
        values: cumulative(src.perRound) };
    }));
  }

  /** OKLab distance (x100) between two #rrggbb colours; below ~12 two lines read as the same colour. */
  function colourDistance(a, b) {
    function lab(hex) {
      var n = parseInt(hex.slice(1), 16);
      var c = [n >> 16, (n >> 8) & 255, n & 255].map(function (v) { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
      var l = Math.cbrt(0.4122214708 * c[0] + 0.5363325363 * c[1] + 0.0514459929 * c[2]);
      var m = Math.cbrt(0.2119034982 * c[0] + 0.6806995451 * c[1] + 0.1073969566 * c[2]);
      var q = Math.cbrt(0.0883024619 * c[0] + 0.2817188376 * c[1] + 0.6299787005 * c[2]);
      return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * q, 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * q,
        0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * q];
    }
    var x = lab(a), y = lab(b);
    return 100 * Math.sqrt(Math.pow(x[0] - y[0], 2) + Math.pow(x[1] - y[1], 2) + Math.pow(x[2] - y[2], 2));
  }

  /** Distinguish similar team colours: dash 0 = solid, 1 = dashed, 2 = dotted. */
  function assignDashes(series) {
    series.forEach(function (s, i) {
      var used = {};
      for (var j = 0; j < i; j++) if (colourDistance(s.colour, series[j].colour) < 12) used[series[j].dash] = true;
      s.dash = 0;
      while (used[s.dash] && s.dash < 2) s.dash++;
    });
    return series;
  }

  function niceStep(max) {
    var steps = [25, 50, 100, 200, 250, 500];
    for (var i = 0; i < steps.length; i++) if (max / steps[i] <= 7) return steps[i];
    return 1000;
  }

  function drawBattle() {
    var b = battle, rounds = b.data.rounds, series = battleSeries();
    var W = 1400, H = 640, L = 70, R = 90, T = 16, B = 44;
    var max = Math.max.apply(null, series.map(function (s) { return s.values[s.values.length - 1] || 0; }).concat([10]));
    var step = niceStep(max), top = Math.ceil(max / step) * step;
    var n = rounds.length;
    var x = function (i) { return L + (n > 1 ? i * (W - L - R) / (n - 1) : 0); };
    var y = function (v) { return T + (H - T - B) * (1 - v / top); };

    $('chart-title').textContent = 'Championship battle';
    $('chart-sub').textContent = (b.mode === 'teams' ? 'Top 6 constructors' : 'Top 6 drivers') + ' · points after each round, sprints included';

    var svg = svgEl('svg', { width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, 'class': 'battle-chart' });
    for (var v = 0; v <= top; v += step) {
      svg.appendChild(svgEl('line', { x1: L, x2: W - R, y1: Math.round(y(v)) + 0.5, y2: Math.round(y(v)) + 0.5, 'class': v ? 'grid' : 'axis' }));
      var t = svgEl('text', { x: L - 14, y: y(v) + 6, 'class': 'ytick' });
      t.textContent = v;
      svg.appendChild(t);
    }
    rounds.forEach(function (r, i) {
      var t = svgEl('text', { x: x(i), y: H - 12, 'class': 'xtick' });
      t.textContent = r.round;
      svg.appendChild(t);
    });
    // crosshair behind the lines
    svg.appendChild(svgEl('line', { x1: x(b.idx), x2: x(b.idx), y1: T, y2: H - B, 'class': 'crosshair' }));
    series.forEach(function (s) {
      var d = s.values.map(function (val, i) { return (i ? 'L' : 'M') + x(i).toFixed(1) + ',' + y(val).toFixed(1); }).join('');
      var attrs = { d: d, stroke: s.colour, 'class': 'line' };
      if (s.dash) attrs['stroke-dasharray'] = s.dash === 1 ? '10 7' : '0.1 8';
      svg.appendChild(svgEl('path', attrs));
    });
    // markers at the selected round, with a surface ring so overlaps stay readable
    series.forEach(function (s) {
      svg.appendChild(svgEl('circle', { cx: x(b.idx), cy: y(s.values[b.idx] || 0), r: 7, fill: s.colour, 'class': 'marker' }));
    });
    // direct labels at the line ends, nudged apart so they never collide
    var ends = series.map(function (s) { return { s: s, y: y(s.values[n - 1] || 0) }; }).sort(function (a, c) { return a.y - c.y; });
    for (var k = 1; k < ends.length; k++) if (ends[k].y - ends[k - 1].y < 26) ends[k].y = ends[k - 1].y + 26;
    ends.forEach(function (e) {
      var lbl = svgEl('text', { x: W - R + 14, y: e.y + 7, 'class': 'endlabel' });
      lbl.textContent = e.s.label;
      svg.appendChild(lbl);
    });
    $('chart-plot').innerHTML = '';
    $('chart-plot').appendChild(svg);

    var legend = $('chart-legend');
    legend.innerHTML = '';
    series.forEach(function (s) {
      var item = el('span', 'legend-item');
      var sw = svgEl('svg', { width: 34, height: 12 });
      var ln = svgEl('line', { x1: 2, x2: 32, y1: 6, y2: 6, stroke: s.colour, 'stroke-width': 4, 'stroke-linecap': 'round' });
      if (s.dash) ln.setAttribute('stroke-dasharray', s.dash === 1 ? '7 5' : '0.1 7');
      sw.appendChild(ln);
      item.appendChild(sw);
      item.appendChild(document.createTextNode(s.name));
      legend.appendChild(item);
    });

    var r = rounds[b.idx], out = $('chart-readout');
    out.innerHTML = '';
    out.appendChild(el('div', 'readout-round', 'Round ' + r.round));
    out.appendChild(el('div', 'readout-name', r.name));
    series.slice().sort(function (a, c) { return (c.values[b.idx] || 0) - (a.values[b.idx] || 0); }).forEach(function (s, i) {
      var row = el('div', 'readout-row');
      var sw = el('span', 'readout-swatch' + ['', ' dashed', ' dotted'][s.dash]);
      sw.style.borderColor = s.colour;
      row.appendChild(el('span', 'readout-pos', i + 1));
      row.appendChild(sw);
      row.appendChild(el('span', 'readout-label', s.label));
      row.appendChild(el('span', 'readout-pts', s.values[b.idx] || 0));
      var gain = (s.values[b.idx] || 0) - (b.idx ? s.values[b.idx - 1] || 0 : 0);
      row.appendChild(el('span', 'readout-gain', gain ? '+' + gain : '–'));
      out.appendChild(row);
    });
  }

  function chartKey(key) {
    if (!battle) return key === K.BACK ? goBack() : null;
    var n = battle.data.rounds.length;
    if (key === K.LEFT && battle.idx > 0) { battle.idx--; return drawBattle(); }
    if (key === K.RIGHT && battle.idx < n - 1) { battle.idx++; return drawBattle(); }
    if (key === K.UP || key === K.DOWN) { battle.mode = battle.mode === 'teams' ? 'drivers' : 'teams'; return drawBattle(); }
    if (key === K.BACK) return goBack();
  }

  /** No headshot: the driver's three-letter code (drawn from data-code, so it adds no text) in a ring of the team colour. */
  function monogram(face, code, colour) {
    face.classList.add('mono');
    face.setAttribute('data-code', code);
    if (colour) face.style.borderColor = colour;
  }

  function statTile(value, label) {
    var t = el('div', 'stat-tile');
    t.appendChild(el('div', 'stat-value', value));
    t.appendChild(el('div', 'stat-label', label));
    return t;
  }

  /** focus: the race row to focus (BACK from its weekend). */
  function openDriver(d, info, focus) {
    info = info || {};
    listLoading(d.first + ' ' + d.last, 'Loading the season…');
    var seq = navSeq;
    Stats.driverSeason(d.id).then(function (races) {
      if (seq !== navSeq) return;
      var sum = Stats.summary(races);
      var card = el('div', 'driver-card');
      var face = el('div', 'driver-face');
      if (info.headshot) face.style.backgroundImage = 'url("' + info.headshot + '")';
      else if (d.code) monogram(face, d.code, info.colour);
      card.appendChild(face);
      var numberEl = el('div', 'driver-number', d.number || d.code);
      if (info.colour) numberEl.style.color = info.colour;
      card.appendChild(numberEl);
      var tiles = el('div', 'stat-tiles');
      tiles.appendChild(statTile(place(d.pos), d.points + ' pts'));
      tiles.appendChild(statTile(sum.wins, sum.wins === 1 ? 'Win' : 'Wins'));
      tiles.appendChild(statTile(sum.podiums, 'Podiums'));
      tiles.appendChild(statTile(sum.poles, 'Poles'));
      tiles.appendChild(statTile(sum.fastestLaps, 'Fastest laps'));
      tiles.appendChild(statTile(sum.best ? place(sum.best) : '–', 'Best finish'));
      tiles.appendChild(statTile(sum.avg ? sum.avg.toFixed(1) : '–', 'Avg finish'));
      tiles.appendChild(statTile(sum.dnfs, 'DNFs'));
      card.appendChild(tiles);
      var header = el('div', 'driver-header');
      var glow = rgbaOf(info.colour, 0.22);   // the team colour, faint, behind the card
      if (glow) header.style.setProperty('--team-glow', glow);
      header.appendChild(card);
      header.appendChild(el('div', 'chart-title', 'Points per round'));
      var chart = pointsChart(races, info.colour);
      header.appendChild(chart.node);

      var rows = [{ day: 'Races' }];
      races.slice().reverse().forEach(function (r) {
        var bits = [];
        if (r.grid) bits.push('from ' + place(r.grid));
        if (r.quali === 1) bits.push('pole');
        if (r.fastest) bits.push('fastest lap');
        if (r.sprint) bits.push('sprint ' + (r.sprint.pos ? place(r.sprint.pos) : 'DNF') + (r.sprint.points ? ' (+' + r.sprint.points + ')' : ''));
        var pts = r.points + (r.sprint ? r.sprint.points : 0);
        rows.push({
          when: 'R' + r.round, what: r.name + '  ·  ' + (r.pending ? 'Grand Prix to come' : r.pos ? place(r.pos) : (r.posText === 'D' ? 'DSQ' : 'DNF')),
          sub: bits.concat(r.pos || r.pending ? [] : [r.status]).filter(Boolean).join(' · '),
          badge: pts ? '+' + pts + ' pts' : '0 pts',
          cls: r.pos >= 1 && r.pos <= 3 ? 'podium-' + r.pos : '',
          round: r.round, run: function (idx) { raceWeekend(r.round, function () { openDriver(d, info, idx); }); }
        });
      });
      renderList({
        title: d.first + ' ' + d.last,
        sub: d.team + ' · #' + (d.number || '') + ' · ' + (d.nationality || ''),
        header: header, rows: rows,
        onFocus: function (row) { chart.highlight(row && row.round); }
      }, focus || 0);
      chart.highlight(races.length ? races[races.length - 1].round : null);
    }).catch(function (e) { if (seq === navSeq) $('list-sub').textContent = 'Could not load the season. ' + plainReason(e); });
  }

  /**
   * A race of the season on a driver's page: its weekend from the season's page (the round), with BACK (back) to the
   * driver. A round F1 TV doesn't list (yet) says so.
   */
  function raceWeekend(round, back) {
    var seq = navSeq, here = listSerial, y = /^\d{4}/.exec(seasonTitle);
    seasonPage(y ? +y[0] : null).then(function (uri) {
      return uri ? F1Api.pageByUri(uri).then(F1Api.seasonFrom) : [];
    }).then(function (meetings) {
      if (seq !== navSeq || here !== listSerial || dialog) return;   // the viewer moved on meanwhile
      var mt = meetings.filter(function (m) { return !m.test && String(m.round) === String(round); })[0];
      if (!mt) return toast('No videos for this weekend yet.', 4000);
      backStack.push(back);
      openWeekend(mt);
    }).catch(function () {
      if (seq === navSeq && here === listSerial) toast('No videos for this weekend yet.', 4000);
    });
  }

  // Checks are silent. The page asks every 5 minutes from boot: with the launcher that is a local question (the
  // bundle's helper checks hourly, the shell at each start), without it updates.js keeps its own hourly limit to
  // GitHub. A download applies outside the player.
  var updateTimer = null, updateStatus = null, applyingUpdate = false, updateNoticeOpen = false, launcherUiReady = false;

  function launcherReady() {
    if (typeof Launcher !== 'undefined' && !launcherUiReady) { launcherUiReady = true; Launcher.ready(); rememberUpdate(Updates.status()); }
  }

  function updateInstruction(u) {
    return Updates.installedBy() === 'installer'
      ? 'Run the installer from ' + u.page.replace(/^https:\/\//, '') + ' on your computer again.' : 'Update from Apps2Samsung.';
  }

  function showUpdateNotices() {
    if ((typeof Launcher !== 'undefined' && !launcherUiReady) || screen === 'player' || screen === 'start' || !screen || dialog || !updateStatus) return;
    var u = updateStatus, release;
    if (u.needsReinstall && Updates.once && Updates.once('reinstall', u.needsReinstall)) {
      release = (u.releases || []).filter(function (r) { return r.version === u.needsReinstall; })[0];
      updateNoticeOpen = true;
      ask('F1 TV ' + u.needsReinstall + ' needs a reinstall', updateInstruction(u) + '\n\n' + (release && release.notes || ''),
        [{ label: 'Close', value: true }], 'notes').then(function () { updateNoticeOpen = false; showUpdateNotices(); });
      return;
    }
  }

  /*
   * A downloaded update is used as soon as no video plays: in the menus it applies at once, with a message. Not while
   * a dialog or text entry is open (the one-second timer retries). The reload waits for the player to finish shutting
   * down: a reload while it still holds the TV's one video decoder left the new page without any video pipeline,
   * hanging on Starting until the app restarted (QE55Q77A, 2026-11-16). 10 s at most, as the player itself waits.
   */
  function applyDownloadedUpdate() {
    if (typeof Launcher === 'undefined' || !Launcher.updates || !launcherUiReady || applyingUpdate || screen === 'player' || dialog) return;
    // Not under a viewer waiting for a broadcast to go on air (it would land on Home), nor while a video loads.
    if (loadingFeed || (screen === 'feeds' && $('screen-feeds').classList.contains('waiting'))) return;
    var entry = document.activeElement, tag = entry && entry.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (entry && entry.isContentEditable)) return;
    var u = updateStatus;
    if (!u || !u.downloaded || !Updates.newer(u.downloaded, Launcher.version) || (Launcher.blockedUpdates || []).indexOf(u.downloaded) >= 0) return;
    if (!Updates.attemptApply(u.downloaded)) return;
    applyingUpdate = true;
    toast('Applying new app update…', 15000);
    var restarted = false;
    // A full app restart where the shell offers it and it has worked on this TV (a page reload kept the video
    // hardware's state: the first HDR video after it fell back to SDR); otherwise a page reload.
    function restart() {
      if (restarted) return; restarted = true;
      setTimeout(function () {
        if (!Launcher.relaunch || !relaunchWorks()) return Launcher.restart();
        try { localStorage.setItem(RELAUNCH, JSON.stringify({ pending: Date.now() })); } catch (e) { /* learned next time */ }
        Launcher.relaunch();
      }, 500);
    }
    setTimeout(restart, 10000);
    Promise.resolve().then(function () { return Player.unload(); }).then(restart, restart);
  }

  /*
   * Versions that failed a start (the shell keeps them, docs/LAUNCHER.md): into the diagnostics log and the upload (an
   * event with diagnostics on; nothing with them off), once each, then acknowledged. Without either they stay with the shell (the
   * latest twenty).
   */
  function reportFailedStarts() {
    var local = typeof Diag !== 'undefined' && Diag.recording(), upload = typeof DiagUpload !== 'undefined';
    // Nothing keeps them in this build: the shell holds on to them (the latest twenty).
    if (typeof Launcher === 'undefined' || (!local && !upload)) return;
    fetch('http://127.0.0.1:18765/launcher/info').then(function (r) { return r.json(); }).then(function (info) {
      var events = ((info && info.state && info.state.events) || []).filter(function (e) { return e && typeof e.id === 'number'; });
      // Each one once: the last id taken is kept before acknowledging, so a lost acknowledgement repeats nothing.
      var seen = +localStorage.getItem('f1tv.launcher.seen') || 0, fresh = events.filter(function (e) { return e.id > seen; });
      if (!events.length) return;
      fresh.forEach(function (e) {
        if (local) Diag.note('launcher.failed-start', { version: e.version, reason: e.reason, at: e.at }, 'warn');
        if (upload) DiagUpload.launcherFailed(e);
      });
      var last = events[events.length - 1].id;
      try { localStorage.setItem('f1tv.launcher.seen', String(Math.max(seen, last))); } catch (e) { return; }
      return fetch('http://127.0.0.1:18765/launcher/ack?through=' + last, { method: 'POST' });
    }).catch(function () { /* next start */ });
  }

  /*
   * Whether the full restart works on this TV, learned: it needs the helper service to outlive the closed app, which
   * Samsung doesn't promise. A restart that brought the app back within a minute worked; if the next start came
   * later (the viewer reopened it), it didn't, and updates use a page reload from then on.
   */
  var RELAUNCH = 'f1tv.relaunch';
  function relaunchWorks() {
    try { var r = JSON.parse(localStorage.getItem(RELAUNCH) || 'null'); return !(r && r.failed); } catch (e) { return true; }
  }
  function noteRelaunch() {
    try {
      var r = JSON.parse(localStorage.getItem(RELAUNCH) || 'null');
      if (r && r.pending) localStorage.setItem(RELAUNCH, JSON.stringify(Math.abs(Date.now() - r.pending) < 60000 ? { ok: true } : { failed: true }));
    } catch (e) { /* storage unavailable */ }
  }

  function rememberUpdate(u) { updateStatus = u; showUpdateNotices(); applyDownloadedUpdate(); }

  function checkForUpdate() {
    if (!updateTimer) updateTimer = setInterval(checkForUpdate, 300000);
    if (Settings.get('updates') === 'off' || screen === 'player') return;
    Updates.check().then(rememberUpdate);
  }

  function checkForUpdateNow(focus) {
    if (checkingUpdate) return;
    checkingUpdate = true;
    openVersion(focus);
    toast('Checking for updates…', 16000);
    Updates.check(true).then(function (u) {
      checkingUpdate = false;
      rememberUpdate(u);
      if (screen === 'list' && grid === versionGrid) {
        openVersion(grid.r);
        if (dialog) dialog.grid.apply();
      }
      if (u.error) {
        toast('Could not check for updates.', 8000);
      } else if (u.downloaded) {
        toast(applyingUpdate ? 'Applying new app update…' : 'Downloaded v' + u.downloaded + ' will be used next start.', applyingUpdate ? 15000 : undefined);
      } else if (u.available) {
        toast('App update available: v' + u.latest +
          (Auth.token() ? '\nDetails in the settings' : ''), 12000, 'notice');
      } else if (u.current) {
        toast('F1 TV ' + u.current + ' is up to date.');
      } else {
        toast('Latest release: F1 TV ' + u.latest + '. Could not read the installed version.', 8000);
      }
    });
  }

  // What the app has learned about playing video on this TV (js/caps.js), in words: every way js/ways.js lists.

  function capsSummary() {
    var paths = Caps.report().paths, n = 0;
    // The 5.1 sound is part of a 4K HDR start, not a start of its own.
    Object.keys(paths).forEach(function (k) { if (k !== SURROUND) n += paths[k].ok + paths[k].failed + paths[k].crashed; });
    return n ? 'Learned from ' + n + ' video start' + (n === 1 ? '' : 's') : 'Nothing learned yet';
  }

  function capsText() {
    var r = Caps.report(), yes = function (v) { return v === true ? 'yes' : v === false ? 'no' : v === null ? 'unknown (older browser)' : 'not checked yet'; };
    var lines = ['The app tries different ways of playing video and remembers what works on this TV.',
      '', 'Browser copy protection', '• cenc: ' + yes(r.browser.cenc), '• cbcs: ' + yes(r.browser.cbcs), '',
      'Ways of playing'];
    Ways.list().forEach(function (k) {
      var p = r.paths[k];
      var counts = p ? p.ok + ' played, ' + p.failed + ' failed, ' + p.crashed + ' crashed' : 'not tried yet';
      lines.push('• ' + Ways.get(k).label + ': ' + counts + (Caps.avoided(k) ? ' (avoided)' : ''));
    });
    lines.push('', 'Firmware ' + r.firmware);
    return lines.join('\n');
  }

  function showCaps(idx) {
    ask('Playback on this TV', capsText(), [{ label: 'Close', value: false }, { label: 'Forget', value: true }], 'notes')
      .then(function (forget) {
        if (!forget) return;
        Caps.reset();
        toast('Forgotten. The app learns again from the next videos.', 4000);
        openAccount(idx);
      });
  }

  /*
   * Test versions (prereleases) on this TV: a row on the Version page, hidden until the remote's number keys type
   * TEST_CODE there, and shown while test versions are on. Wherever the launcher updates this app: the choice is the
   * bundle's own (js/updates.js, app/service/updates.js), so no shell is too old for it.
   */
  var TEST_CODE = '12345', typed = '', typedAt = 0, testRow = false;
  function testVersionsOffered() { return typeof Launcher !== 'undefined' && !!Launcher.updates && !!Updates.setChannel; }
  function versionDigit(key) {
    if (key < K.DIGIT0 || key > K.DIGIT0 + 9) return false;
    if (Date.now() - typedAt > 3000) typed = '';
    typedAt = Date.now();
    typed = (typed + String(key - K.DIGIT0)).slice(-TEST_CODE.length);
    if (typed === TEST_CODE && testVersionsOffered() && !testRow) {
      typed = '';
      testRow = true;
      openVersion(grid ? grid.r : 0);
    }
    return true;
  }
  function setTestVersions(on, idx) {
    if (Updates.status().channelFixed) {
      return ask('Test versions', 'This TV was installed with the test-version package, so it always gets test versions. ' +
        'To stop, install F1 TV again with the normal installer (without --staging).', [{ label: 'OK', value: true }], 'notes');
    }
    Updates.setChannel(on ? 'prerelease' : 'stable');
    testRow = true;   // still shown on this visit (switched off: gone on the next)
    if (screen === 'list' && grid === versionGrid) openVersion(idx);
    toast(on ? 'Test versions on: this TV also gets versions before their release.' :
      'Test versions off. A test version already on this TV stays until the next release.', 6000);
    if (on) checkForUpdateNow();
  }

  function openVersion(focus) {
    var u = Updates.status();
    var instruction = updateInstruction(u);
    var testing = (u.channel || (typeof Launcher !== 'undefined' && Launcher.channel)) === 'prerelease';   // (stubs without a channel)
    // Shown while on (also with updates off, so it can always be turned off), or once the code was typed on this visit
    // to the page; switched off, it hides on the next visit.
    var showTest = (testing && typeof Launcher !== 'undefined' && !!Updates.setChannel) || (testVersionsOffered() && testRow);
    renderList({
      title: 'F1 TV ' + (u.current || '?') + (testing ? ' · Test versions' : ''),
      sub: u.available ? 'Update available: v' + u.latest + ' · ' + instruction : 'Up to date',
      rows: [
        { what: checkingUpdate ? 'Checking for updates…' : 'Check for updates now', run: checkForUpdateNow }
      ].concat(showTest ? [{ what: 'Test versions', sub: 'Get new versions before they are released to everyone.',
        badge: u.channelFixed ? 'Always' : testing ? 'On' : 'Off', badgeCls: testing ? 'on' : '',
        run: function (idx) { setTestVersions(!testing, idx); } }] : []).concat([
        { day: 'Release notes' }
      ]).concat((u.releases || []).map(function (release) {
        return { what: 'v' + release.version,
          sub: release.minShell && typeof Launcher !== 'undefined' && release.minShell > Launcher.shellLevel ? 'Needs reinstall' :
            release.version === u.downloaded ? 'Downloaded' : release.version === u.current ? 'Installed' : Updates.newer(release.version, u.current) ? 'New' : '',
          run: function () {
            ask('F1 TV ' + release.version, release.notes || 'No release notes provided.', [{ label: 'Close', value: true }], 'notes');
          } };
      }))
    }, focus || 0);
    versionGrid = grid;
  }

  function openAccount(focus) {
    var p = Auth.profile();
    var u = Updates.status(), site = u.page.replace(/^https:\/\//, '');
    var toggle = function (key, name, help) {
      return { what: name, sub: help, preview: key, badge: Settings.get(key) ? 'On' : 'Off', badgeCls: Settings.get(key) ? 'on' : '',
        run: function (idx) { Settings.set(key, !Settings.get(key)); openAccount(idx); } };
    };
    var marks = markerMode();
    renderList({
      title: (p.firstName + ' ' + p.lastName).trim() || 'Account',
      sub: p.product || 'F1 TV',
      tab: 'account',
      side: function (row) { settingsPreview(row ? row.preview : null); },
      rows: [
        { day: 'Settings' },
        toggle('spoilerFree', 'Spoiler-free mode', 'Blur replay and highlight artwork.'),
        { what: 'Seek bar markers', preview: 'timelineMarkers',
          sub: 'Show Lights Out, Safety Cars and flags on the seek bar. Hide spoilers without blurring menus.',
          badge: MARKER_NAMES[marks], badgeCls: marks !== 'off' ? 'on' : '',
          run: function (idx) { Settings.set('timelineMarkers', cycleValue(MARKER_MODES, marks, 1)); openAccount(idx); } },
        toggle('timing', 'Live timing overlay', 'Show the timing tower. Change its view in the player\'s Watch options.')
      ].concat(Player.hdrCapable() ? [
        toggle('hdr', '4K HDR', 'Play in 4K HDR where F1 offers it. Off: always SDR.')
      ] : []).concat([
        { day: 'Account' },
        { what: 'Sign out of this TV', preview: 'account', run: function () {
          ask('Sign out?', 'You\'ll need to sign in again to watch.', [
            { label: 'Cancel', value: false }, { label: 'Sign out', value: true }
          ]).then(function (yes) {
            if (!yes) return;
            Auth.clear();
            F1Api.logout().catch(function () {});
            showLogin();
          });
        } },
        { day: 'About' },
        { what: 'Version ' + (u.current || '?'), preview: 'version',
          sub: u.available ? 'Update is available to v' + u.latest : (u.latest ? 'Up to date · ' : '') + site,
          run: function (idx) {
            backStack.push(function () { openAccount(idx); });
            testRow = false;   // a fresh visit: the test versions row only while they are on, or once typed again
            openVersion();
          } },
        { what: 'Updates', sub: 'Automatic update checks and installation preferences.', preview: 'updates',
          badge: Settings.get('updates') === 'off' ? 'Off' : 'Automatic',
          run: function (idx) {
            var modes = ['automatic', 'off'];
            Settings.set('updates', modes[(modes.indexOf(Settings.get('updates')) + 1) % modes.length]);
            syncUpdateSetting();
            openAccount(idx);
          } }
      ]).concat(helperRow()).concat([
        { what: 'Playback on this TV', sub: capsSummary(), preview: 'caps', run: function (idx) { showCaps(idx); } }
      ]).concat(diagRows(openAccount)).concat([
        { info: true, what: 'Unofficial F1 TV app', sub: 'Not affiliated with Formula 1.' }
      ])
    }, focus || 0);
  }

  // The seek bar's marks (Settings timelineMarkers).
  var MARKER_MODES = ['all', 'starts', 'off'];
  var MARKER_NAMES = { all: 'All events', starts: 'Starts only', off: 'Off' };
  function markerMode() { var m = Settings.get('timelineMarkers'); return MARKER_NAMES[m] ? m : 'all'; }

  // A replay tile's artwork for the spoiler-free preview: a podium, drawn (no picture to fetch).
  var PREVIEW_ART = '<svg class="pv-art{spoiler}" viewBox="0 0 360 203" preserveAspectRatio="xMidYMid slice" aria-hidden="true">' +
    '<rect width="360" height="203" fill="#27304a"/><rect y="100" width="360" height="103" fill="#171b27"/>' +
    '<circle cx="64" cy="40" r="3" fill="#f5c542"/><circle cx="300" cy="30" r="3" fill="#f5c542"/><circle cx="240" cy="58" r="2.5" fill="#ffffff"/>' +
    '<circle cx="120" cy="24" r="2.5" fill="#ffffff"/><circle cx="196" cy="16" r="3" fill="#e10600"/>' +
    '<circle cx="180" cy="70" r="15" fill="#ff8000"/><rect x="164" y="84" width="32" height="34" rx="8" fill="#ff8000"/>' +
    '<circle cx="90" cy="96" r="13" fill="#3671c6"/><rect x="76" y="108" width="28" height="30" rx="7" fill="#3671c6"/>' +
    '<circle cx="270" cy="104" r="13" fill="#e8002d"/><rect x="256" y="116" width="28" height="28" rx="7" fill="#e8002d"/>' +
    '<rect x="132" y="118" width="96" height="85" rx="4" fill="#e6e9f0"/><rect x="42" y="138" width="90" height="65" rx="4" fill="#b7bdca"/>' +
    '<rect x="228" y="144" width="90" height="59" rx="4" fill="#b7bdca"/>' +
    '<text x="180" y="170" font-size="40" font-weight="700" text-anchor="middle" fill="#0f1117">1</text>' +
    '<text x="87" y="180" font-size="30" font-weight="700" text-anchor="middle" fill="#0f1117">2</text>' +
    '<text x="273" y="184" font-size="30" font-weight="700" text-anchor="middle" fill="#0f1117">3</text></svg>';

  function previewSummary(icon, main, sub) {
    return '<div class="pv-summary"><div class="row-icon">' + iconSvg(icon) + '</div><div class="pv-summary-main">' + esc(main) +
      '</div><div class="pv-summary-sub">' + esc(sub) + '</div></div>';
  }

  /** The account page's side card for the focused row: what that setting changes, drawn as it is set now. */
  function settingsPreview(kind) {
    var c = sideCard(), html = '', words = ['', '', ''];
    var p = Auth.profile(), u = Updates.status();
    if (kind === 'spoilerFree') {
      var blur = !!Settings.get('spoilerFree');
      html = '<div class="pv-tile">' + PREVIEW_ART.replace('{spoiler}', blur ? ' spoiler' : '') + '<span class="pv-badge">Replay</span></div>' +
        '<div class="pv-caption">United States GP · Race</div>';
      words = ['Spoiler-free mode', blur ? 'Artwork blurred' : 'Artwork as published',
        blur ? 'Replays and highlights show their pictures blurred, so a podium photo gives nothing away. Live and upcoming sessions stay sharp.'
          : 'Replay and highlight pictures show as F1 publishes them, podiums included.'];
    } else if (kind === 'timelineMarkers') {
      var mode = markerMode(), marks = '', keys = '';
      if (mode !== 'off') {
        marks += '<div class="osd-mark mark-start" style="left:18%"></div>';
        keys += '<span class="pv-key tick">Lights Out</span>';
      }
      if (mode === 'starts') keys += '<span class="pv-key tick">Q1, Q2, Q3</span>';
      if (mode === 'all') {
        marks += '<div class="osd-mark mark-vsc" style="left:31%;width:3%"></div><div class="osd-mark mark-sc" style="left:52%;width:7%"></div>' +
          '<div class="osd-mark mark-red" style="left:74%;width:4%"></div>';
        keys += '<span class="pv-key" style="--pv-key:#ff9d00">Safety car</span><span class="pv-key" style="--pv-key:#f5c542">VSC</span>' +
          '<span class="pv-key" style="--pv-key:#e10600">Red flag</span>';
      }
      html = '<div class="pv-seek"><div class="pv-time">1:12:40</div><div class="pv-bar"><div class="pv-played"></div>' + marks + '</div>' +
        '<div class="pv-dot" style="left:46%"></div></div><div class="pv-legend">' + (keys || 'A plain bar: nothing marked.') + '</div>';
      words = ['Seek bar markers', MARKER_NAMES[mode], mode === 'all' ? 'Lights out, each qualifying part, safety cars, VSCs and red flags, where timing data has them.'
        : mode === 'starts' ? 'Only where sessions start: lights out and Q1 to Q3. Nothing about what happens in the race.'
          : 'The seek bar shows only the time.'];
    } else if (kind === 'timing') {
      var on = !!Settings.get('timing'), rows = [['1', '#ff8000', 'NOR', 'Leader'], ['2', '#ff8000', 'PIA', '+1.234'], ['3', '#3671c6', 'VER', '+3.502'],
        ['4', '#e8002d', 'LEC', '+5.871'], ['5', '#27f4d2', 'RUS', '+8.115']];
      html = '<div class="pv-tower' + (on ? '' : ' off') + '">' + rows.map(function (r) {
        return '<div class="pv-row"><span class="tw-pos">' + r[0] + '</span><span class="tw-bar" style="background:' + r[1] + '"></span>' +
          '<span class="tw-tla">' + r[2] + '</span><span class="tw-val">' + r[3] + '</span></div>';
      }).join('') + '</div><div class="pv-aside"><strong>' + (on ? 'On' : 'Off') + '</strong>' +
        (on ? 'Along the left of the picture, like F1\'s broadcast tower.' : 'The picture stays clear; laps still show in the bar.') + '</div>';
      words = ['Live timing overlay', on ? 'Tower shown' : 'Tower hidden', 'Positions and gaps for Formula 1 sessions, in step with the video.'];
    } else if (kind === 'hdr') {
      var hdr = !!Settings.get('hdr');
      html = '<div class="pv-formats"><div class="pv-format ' + (hdr ? 'on' : 'dim') + '"><div class="pv-format-name">4K HDR</div>' +
        '<div class="pv-format-note">2160p, 50 Hz, HLG where F1 offers it</div></div><div class="pv-format' + (hdr ? '' : ' on') + '">' +
        '<div class="pv-format-name">SDR</div><div class="pv-format-note">Up to 1080p, 50 Hz</div></div></div>';
      words = ['4K HDR', hdr ? '4K 50 Hz HLG' : 'SDR', hdr ? 'Full sessions and F1\'s shows play in 4K HDR where your subscription and this TV allow it; others in SDR.'
        : 'Every video plays in SDR.'];
    } else if (kind === 'account') {
      html = previewSummary('person', (p.firstName + ' ' + (p.lastName || '')).trim() || 'Signed in', p.product || 'F1 TV');
      words = ['Account', 'Signed in on this TV', 'Signing out asks for the code again before the next video.'];
    } else if (kind === 'version') {
      html = previewSummary('info', 'F1 TV ' + (u.current || '?'), u.available ? 'Update available: v' + u.latest : 'Up to date');
      words = ['About', 'Version and release notes', 'What changed in each version, and a check for a new one.'];
    } else if (kind === 'updates') {
      var auto = Settings.get('updates') !== 'off';
      html = previewSummary('update', auto ? 'Automatic' : 'Off', auto ? 'New versions download by themselves.' : 'Checks only when you ask.');
      words = ['Updates', auto ? 'Automatic' : 'Off', auto ? 'A downloaded version is used when no video plays.' : 'Check for a new version under Version.'];
    } else if (kind === 'caps') {
      html = previewSummary('tv', capsSummary(), 'The ways of playing video this TV has managed.');
      words = ['Playback on this TV', 'What the app has learned', 'Open to see each way of playing, or to forget and learn again.'];
    } else if (kind === 'diag') {
      var diagOn = typeof DiagUpload !== 'undefined' && DiagUpload.enabled();
      html = previewSummary('pulse', diagOn ? 'Diagnostics on' : 'Diagnostics off', diagOn ? 'Diagnostics ID ' + DiagUpload.id() : 'Nothing is sent.');
      words = ['Diagnostics', diagOn ? 'Sending' : 'Not sending', 'Playback and error data help fix problems on more TVs. No account details or titles.'];
    }
    c.img._bg = '';
    c.img.style.backgroundImage = '';
    c.art.classList.toggle('empty', !html);
    c.pv.innerHTML = html;
    sideText(c, words[0], words[1], '', null, words[2]);
  }

  // diagnostics (js/diag-upload.js): opt-in, explained before it starts

  var REPORT_NAMES = { playback_fails: 'Videos don\'t play', buffering: 'Buffering or low quality', picture_or_sound: 'Picture or sound',
    multiview: 'Multiview', sign_in: 'Signing in', timing: 'Live timing', app_crash: 'The app closes or freezes', other: 'Something else' };

  /**
   * The Diagnostics rows in Account. reopen(idx): shows the list these rows are in again, at that row.
   */
  function diagRows(reopen) {
    if (typeof DiagUpload === 'undefined' || !DiagUpload.available()) return [];
    var on = DiagUpload.enabled(), stopped = DiagUpload.stopped(), id = DiagUpload.id(), last = DiagUpload.lastReference();
    var rows = [{ day: 'Diagnostics' },
      { what: 'Send diagnostics', preview: 'diag', sub: stopped ? 'Stopped: the server didn\'t accept this TV. Turn on to start again with a new ID.'
        : on ? 'Playback and error data under an hashed ID. Diagnostics ID ' + id : 'Help fix problems on more TVs. See what is sent.',
        badge: on ? 'On' : stopped ? 'Stopped' : 'Off', badgeCls: on ? 'on' : '',
        run: function (idx) {
          askDiagnostics(on ? 'Diagnostics are on' : 'Send diagnostics?',
            on ? [{ label: 'Keep on', value: null }, { label: 'Turn off', value: false }] : [{ label: 'Not now', value: null }, { label: 'Turn on', value: true }])
            .then(function (v) { if (v != null) DiagUpload.setEnabled(v); reopen(idx); });
        } }];
    if (on) {
      rows.push({ what: 'Send a problem report', preview: 'diag', sub: last ? 'Last reference: ' + last : 'With a reference to mention when you tell about it.',
        run: function (idx) { openReport(function () { reopen(idx); }); } });
    }
    if (on || DiagUpload.hasData()) {
      rows.push({ what: 'Delete my diagnostics data', preview: 'diag', sub: DiagUpload.deletionPending() ? 'Deletion pending: tries again until the server confirms.' : 'Everything this TV sent; turns diagnostics off.',
        run: function (idx) {
          ask('Delete diagnostics data?', 'Deletes everything this TV has sent and turns diagnostics off.', [
            { label: 'Cancel', value: false }, { label: 'Delete', value: true }
          ]).then(function (yes) {
            if (!yes) return;
            var here = listSerial;
            DiagUpload.deleteMyData().then(function (r) {
              toast(r === 'deleted' ? 'Deleted.' : 'The server can\'t be reached. The app tries again until it is deleted.', 6000);
              // Only while this list still shows (the answer can take seconds).
              if (screen === 'list' && listSerial === here && !dialog) reopen(idx);
            });
          });
        } });
    }
    return rows;
  }

  function openReport(back) {
    backStack.push(back);
    renderList({ title: 'Send a problem report', sub: 'What is the problem?',
      rows: DiagUpload.categories.map(function (c) {
        return { what: REPORT_NAMES[c], run: function () {
          ask('Send a problem report?', 'Sends the kind of problem (' + REPORT_NAMES[c] + '), a few settings (HDR, multiview, timing, '
            + 'commentary language), what this TV can play, and this session\'s diagnostics. No account details or titles.', [
            { label: 'Send', value: true }, { label: 'Cancel', value: false }
          ]).then(function (yes) {
            if (!yes) return;
            toast('Sending…', 10000);
            var here = listSerial;
            DiagUpload.report(c).then(function (ref) {
              var text = 'Reference: ' + ref + '\n\nMention it when you tell about the problem (GitHub issues).';
              // The answer can come after the viewer moved on: then a toast (Diagnostics keeps the reference).
              if (screen === 'list' && listSerial === here && !dialog) ask('Report sent', text, [{ label: 'Close', value: true }]);
              else toast('Report sent. Reference: ' + ref, 15000);
            }, function () { toast('The report could not be sent. Try again later.', 6000); });
          });
        } };
      }) }, 0);
  }

  /** The one-time question, a moment after Home first shows (never over playback, a dialog or an update). */
  function askDiagnosticsOnce() {
    if (typeof DiagUpload === 'undefined' || !DiagUpload.available() || Settings.get('diagnosticsAsked') || DiagUpload.enabled()) return;
    setTimeout(function () {
      if (screen !== 'browse' || dialog || applyingUpdate || loadingFeed || Settings.get('diagnosticsAsked')) return;
      Settings.set('diagnosticsAsked', true);
      // Yes has the focus; No and BACK say no.
      askDiagnostics('Help improve this app?', [{ label: 'Yes', value: true }, { label: 'No', value: false }])
        .then(function (yes) { DiagUpload.setEnabled(!!yes); });
    }, 4000);
  }

  var READ_MORE = {};

  /**
   * The diagnostics question: the short explanation, the answers, and Read more below them, which shows app/PRIVACY.md
   * (the README links to the same file) and then asks again. Resolves with the chosen answer's value (null on BACK).
   */
  function askDiagnostics(title, answers) {
    var doc = privacyDoc();   // loading while the question shows, so Read more opens at once
    return ask(title, DiagUpload.explanation, [answers, [{ label: 'Read more', value: READ_MORE }]], 'notes')
      .then(function (v) {
        if (v !== READ_MORE) return v;
        return doc.then(function (d) { return ask(d.title, d.body, [{ label: 'Back', value: null }], 'doc', true); })
          .then(function () { return askDiagnostics(title, answers); });
      });
  }

  var privacyText = null;

  /** app/PRIVACY.md as { title, body } (Markdown.render), or a note that it couldn't be read. */
  function privacyDoc() {
    if (!privacyText) privacyText = appFile('PRIVACY.md');
    return privacyText.then(function (text) {
      var d = Markdown.render(text);
      return { title: d.title || 'What the app sends', body: d.body };
    }).catch(function () {
      privacyText = null;   // tried again next time
      return { title: 'What the app sends', body: 'The text could not be loaded. It is also on GitHub: github.com/nicbra/f1tv-tizen (app/PRIVACY.md).' };
    });
  }

  /** A text file of the running app: through the launcher (checked against its signed manifest) or next to index.html. */
  function appFile(relative) {
    return new Promise(function (resolve, reject) {
      if (typeof Launcher !== 'undefined' && Launcher.file) {
        return Launcher.file(relative, function (err, bytes) {
          if (err) return reject(err);
          try { resolve(new TextDecoder('utf-8').decode(bytes)); } catch (e) { reject(e); }
        });
      }
      var x = new XMLHttpRequest();
      x.open('GET', relative);
      x.onload = function () { if (x.status === 200 || (x.status === 0 && x.responseText)) resolve(x.responseText); else reject(new Error('HTTP ' + x.status)); };
      x.onerror = function () { reject(new Error('Not readable')); };
      x.send();
    });
  }

  // feeds

  /** auto: play the main feed straight away, from the real moment auto.at (Unix seconds) if given. */
  function openFeeds(contentId, tile, restore, auto) {
    backStack.push(restore || snapshot());
    show('feeds');
    $('feeds-title').textContent = tile.title;
    $('feeds-sub').textContent = 'Loading…';
    $('feeds-list').innerHTML = '';
    $('feeds-list').style.transform = '';
    $('feeds-wrap').classList.remove('scrolled');
    $('feeds-hint').classList.add('hidden');
    $('screen-feeds').classList.remove('waiting');
    var hero = artUrl(tile, 1920, 1080);
    $('feeds-hero').style.backgroundImage = hero ? 'url("' + hero + '")' : '';
    $('feeds-hero').classList.toggle('spoiler', !spoilerSafe(tile));
    grid = new Focus.Grid([]);
    var seq = navSeq;

    F1Api.video(contentId).then(function (v) {
      if (seq !== navSeq) return;   // the viewer went back before the video's details arrived
      var m = v.metadata || {};
      var feeds = F1Api.feedsFrom(m);
      var ev = tile.event;
      // The video's own subtype is newer than a weekend list that has stayed open since it was live.
      var live = m.contentSubtype === 'LIVE' ? true : m.contentSubtype === 'REPLAY' ? false
        : ev ? status(ev) === 'live' : !!(tile.badge && tile.badge.text === 'LIVE');
      feedsCtx = { contentId: contentId, title: tile.title, image: tile.image, feeds: feeds, index: 0,
        live: live, start: ev ? ev.start : null,
        // Not on air yet: played as live once its start has come (the play API says if it is too early).
        upcoming: !live && m.contentSubtype !== 'REPLAY' && !!ev && status(ev) === 'upcoming' };
      // The Tiledmedia answer covers every feed: asked now, a replay starts without waiting for F1's play API.
      if (F1Api.prefetchTm && !feedsCtx.upcoming && tmWanted()) F1Api.prefetchTm(contentId, feeds[0].tmChannel);
      if (!feedsCtx.upcoming) comboReady();   // every feed in one master: instant feed switches (js/combo.js)
      var emf = m.emfAttributes || {};
      feedsCtx.timingMeta = {
        title: Timing.sessionName(m.titleBrief || tile.title), series: emf.Series || (ev && ev.series) || '',
        year: m.year, sessionKey: emf.MeetingSessionKey,
        meeting: emf.Meeting_Name || (ev && ev.meeting) || '', meetingKey: emf.MeetingKey || (ev && ev.meetingKey),
        start: +emf.sessionStartDate || (ev && ev.start), endIso: emf.sessionEndTime || (ev && ev.endIso) || '',
        meetingEnd: ev && ev.meetingEnd
      };
      // The last video's timing must not be applied to this one while its stream loads.
      Timing.stop();
      timingState = null;
      feedsCtx.subtype = m.contentSubtype;
      // A weekend's broadcasts name their series in the player ("FORMULA 2 – Feature Race"); other videos don't.
      feedsCtx.series = emf.MeetingKey ? emf.Series || (ev && ev.series) || '' : '';
      // The race weekend for the line under the title in the player, such as "United States Grand Prix 2026".
      var weekend = emf.Meeting_Name || emf.Global_Meeting_Name;
      feedsCtx.event = weekend ? weekend + ' ' + (m.year || new Date(+emf.sessionStartDate || Date.now()).getFullYear()) : '';
      // A pre-show, its session and the post-show are parts of one event, each naming the next.
      // houseId is null for the last part and for videos that are not part of one.
      var next = emf.multipartEvent === 'true' && emf.multipartEventNextHouseId;
      feedsCtx.nextPart = { houseId: next && next !== m.externalId ? next : null, end: +emf.sessionEndDate || 0 };
      feedsCtx.duration = m.duration;
      var resumeReady = feedsCtx.resumeReady = Promise.resolve();
      if (!feedsCtx.live) {
        resumeReady = F1Api.resumePosition(contentId, m.duration).then(function (pos) {
          if (!feedsCtx || feedsCtx.contentId !== contentId || !resumable(pos, m.duration)) return;
          feedsCtx.resume = pos;
          $('feeds-sub').textContent += ' · Watched to ' + fmtTime(pos);
        });
        feedsCtx.resumeReady = resumeReady;
      }
      var subParts = [emf.Meeting_Name];
      if (feedsCtx.live) subParts.push('LIVE now');
      else if (ev && status(ev) === 'upcoming') subParts.push('Starts ' + when(ev.start));
      else if (m.uiDuration) subParts.push(m.uiDuration);
      $('feeds-sub').textContent = subParts.filter(Boolean).join(' · ');
      var list = $('feeds-list'), wrap = $('feeds-wrap');
      feedsCtx.single = feeds.length === 1;
      // Skip the feed picker for single-feed videos. Broadcast feeds and onboards under headings of their own (drawn
      // from data-section above the feed, so the list holds only feeds).
      var firstOnboard = -1;
      feeds.forEach(function (f, i) { if (firstOnboard < 0 && isOnboard(f)) firstOnboard = i; });
      var rows = feedsCtx.single ? [] : feeds.map(function (f, i) {
        var e = el('div', 'feed');
        var section = i === 0 && firstOnboard !== 0 ? 'Broadcast' : i === firstOnboard ? 'Driver onboards' : '';
        if (section) { e.classList.add('section'); e.setAttribute('data-section', section); }
        e.appendChild(feedNumber(f));
        var name = el('span', 'feed-name', f.title);
        if (f.full) name.appendChild(el('small', '', f.full));
        e.appendChild(name);
        e.appendChild(el('span', 'feed-type', f.type));
        e._i = i;
        list.appendChild(e);
        return [e];
      });
      var sizes = { view: 0 };
      measureRows(sizes, rows, wrap);
      grid = new Focus.Grid(rows, {
        onSelect: function (e) { chooseStart(e._i); },
        onMove: function (r, c, e) {
          var view = measureRows(sizes, rows, wrap) || wrap.clientHeight;
          var y = Math.max(0, rowTop(e) + rowHeight(e) / 2 - view / 2);
          shiftY(list, -y);
          wrap.classList.toggle('scrolled', y > 0);
        }
      });
      $('feeds-hint').classList.toggle('hidden', !rows.length);
      grid.apply();
      if (auto) {
        var feed = auto.feed > 0 && auto.feed < feeds.length ? auto.feed : 0;
        // Resuming a multiview: only with feeds this video still has. The big feed plays first, alone, then the
        // multiview takes over at the same moment: a multiview as the first video after the app starts has
        // stalled in AVPlay's preparation (twice, Mexico 2026), as Samsung's first native HDR start can.
        var mv = auto.multiview, heights = mv && mvHeights(mv.layout), then = null;
        if (heights && mv.slots && mv.slots.length === heights.length && mv.slots.every(function (i) { return i >= 0 && i < feeds.length; })) {
          feed = mv.slots[0];
          then = { layout: mv.layout, slots: mv.slots.slice(), audio: mv.audio };
        }
        playFeed(feed, auto.at ? { liveAt: auto.at } : auto.startAt != null ? { startAt: auto.startAt } : feedsCtx.live ? {} : { fromStart: true });
        if (then) mvAfterStart(feedsCtx, then);
        return;
      }
      // A single-feed video starts at once, with the same 3 s for its saved position as an OK on a feed (chooseStart):
      // it waited for the answer itself, up to the request's 20 s (Codex review 2026-12-05).
      if (feedsCtx.single && screen === 'feeds') chooseStart(0);
    }).catch(function (e) {
      if (seq !== navSeq) return;
      if (F1Api.preLive(e) && tile.event) return waitForAir(contentId, tile, auto);
      diag('feeds.load_failed', { contentId: contentId, status: e.status || null, error: e });
      // Only words written for the viewer (F1's own refusal) are shown; the cause goes to the diagnostics.
      $('feeds-sub').textContent = F1Api.preLive(e) ? 'Not on air yet.'
        : e.forViewer ? e.message : 'This video could not be loaded. Try again in a moment.';
    });
  }

  /**
   * A broadcast opened before F1 has put it on air: its artwork across the screen, a card with what it is and a clock
   * to the scheduled start. F1 is asked again (every minute, every 15 s from 20 min before) and the broadcast opens as
   * soon as F1 has it on air, early or late, not when the clock runs out. Video details aren't rate-limited; the play
   * request only comes once it is on air.
   */
  function waitForAir(contentId, tile, auto) {
    var ev = tile.event, seq = navSeq, scr = $('screen-feeds'), clockTimer = null, pollTimer = null;
    scr.classList.add('waiting');
    $('wait-eyebrow').textContent = ev.round ? 'Round ' + ev.round : '';
    cardMarks($('wait-marks'), [ev.seriesCode]);
    $('wait-title').textContent = ev.title || tile.title;
    $('wait-sub').textContent = [ev.meeting, ev.circuit].filter(Boolean).join(' · ');
    $('wait-time').textContent = broadcastTime(ev);
    function gone() { return seq !== navSeq; }
    function stop() { clearInterval(clockTimer); clearTimeout(pollTimer); }
    function tick() {
      if (gone()) return stop();
      var left = ev.start - Date.now();
      $('wait-clock').textContent = left > 3600000 ? until(ev.start) : left > 0 ? fmtTime(Math.ceil(left / 1000)) : 'Starting soon';
      $('wait-label').textContent = left > 0 ? 'until the scheduled start' : 'It opens as soon as F1 puts it on air';
    }
    function poll() {
      if (gone()) return stop();
      var left = ev.start - Date.now();
      pollTimer = setTimeout(function () {
        if (gone()) return stop();
        F1Api.video(contentId).then(function () {
          if (gone()) return stop();
          stop();
          diag('feeds.on_air', { contentId: contentId, early: Math.round((ev.start - Date.now()) / 1000) });
          // The feeds page takes over; BACK still leads where it did.
          openFeeds(contentId, tile, backStack.pop(), auto);
        }, function (e) {
          if (!F1Api.preLive(e)) diag('feeds.wait_failed', { contentId: contentId, status: e.status || null, error: e });
          poll();
        });
      }, left > 20 * 60000 ? 60000 : 15000);
    }
    tick();
    clockTimer = setInterval(tick, 1000);
    poll();
  }

  function isOnboard(f) { return !!(f && (f.onboard || f.num)); }

  /** The player's title: the series before a weekend broadcast's name, unless the name already says it ("F2 …"). */
  function playerTitle(ctx) {
    var title = ctx.title || '', series = String(ctx.series || '');
    var code = { 'FORMULA 1': 'F1', 'FORMULA 2': 'F2', 'FORMULA 3': 'F3', 'F1 ACADEMY': 'F1A', PORSCHE: 'PSC' }[series.toUpperCase()];
    if (!series || new RegExp('^(' + series + (code ? '|' + code : '') + ')\\b', 'i').test(title)) return title;
    return series + ' – ' + title;
  }

  /** Driver's racing number in the team colour (empty slot for non-driver feeds). */
  function feedNumber(f) {
    var n = el('span', 'feed-num', f.num || '');
    if (f.hex) n.style.color = f.hex;
    return n;
  }

  /** A saved position worth offering to continue from: not within the first minute or the last two. */
  function resumable(pos, duration) {
    return pos >= 60 && !(duration && pos > duration - 120);
  }

  function chooseStart(i) {
    var ctx = feedsCtx;
    if (ctx.starting) return;   // OK pressed again while the saved position is on its way
    ctx.starting = true;
    // A quick OK must not miss the saved position, but a slow answer is not worth waiting long for.
    Promise.race([ctx.resumeReady, new Promise(function (r) { setTimeout(r, 3000); })]).then(function () {
      ctx.starting = false;
      if (feedsCtx === ctx && screen === 'feeds' && !dialog) startFrom(i);
    });
  }

  function startFrom(i) {
    if (feedsCtx.upcoming && Date.now() >= feedsCtx.start) feedsCtx.live = true;
    // Whichever feed is picked: a replay's feeds share one timeline, so the saved moment is the same in each (only
    // the first feed asked before, and F1 LIVE, the feed many pick, started over).
    if (!feedsCtx.live && feedsCtx.resume) {
      return ask('Continue watching?', 'You stopped at ' + fmtTime(feedsCtx.resume) + '.', [
        { label: 'Continue from ' + fmtTime(feedsCtx.resume), value: 'resume' }, { label: 'Start over', value: 'start' }
      ]).then(function (v) {
        if (v) playFeed(i, v === 'resume' ? { startAt: feedsCtx.resume } : { fromStart: true });
        else if (feedsCtx.single) goBack();
      });
    }
    if (!feedsCtx.live) return playFeed(i, { fromStart: true });
    ask(feedsCtx.title + ' is live', 'Join the live broadcast, or start from the beginning?', [
      { label: 'Watch live', value: 'live' }, { label: 'From the start', value: 'start' }
    ]).then(function (v) {
      if (v) playFeed(i, { fromStart: v === 'start' });
      else if (feedsCtx.single) goBack();
    });
  }

  // player

  var loadingFeed = false;   // a playFeed load is running
  var feedTarget = null;     // the feed that load is for (set at once: feedsCtx.index follows only after the session check)
  var feedLoadSeq = 0;       // only the current load may release the queue
  var feedLoads = 0;         // every loadFeed call: only the newest may go on to play or to recover
  var feedLoadTimer = null;  // bounds how long a load can hold the queue
  var playerExits = 0;       // counts leavePlayer calls: a load that outlives one was abandoned by the viewer
  var queuedFeed = null;     // the latest request made meanwhile: [i, opts]
  var switchPause = null;    // during a feed switch: whether the viewer wants it paused (keys pressed meanwhile count)

  /**
   * opts: fromStart (broadcast start), startAt (player seconds), switching (same moment).
   * Serialize loads: overlapping requests crash Samsung's player. The latest request wins.
   */
  function playFeed(i, opts) {
    if (applyingUpdate) return;
    if (loadingFeed) { queuedFeed = [i, opts]; return; }
    loadingFeed = true;
    feedTarget = i;
    var seq = ++feedLoadSeq, finished = false;
    function done() {
      if (finished || seq !== feedLoadSeq) return;
      finished = true;
      clearTimeout(feedLoadTimer);
      feedLoadTimer = null;
      loadingFeed = false;
      feedTarget = null;
      holdWhileAway();   // (finished behind another app: paused until the app is back)
      if (queuedFeed) { var q = queuedFeed; queuedFeed = null; playFeed(q[0], q[1]); }
    }
    feedLoadTimer = setTimeout(done, WAIT.feedLoad);
    loadFeed(i, opts).then(done, done);
  }

  /*
   * How long a step of playing may take before the app moves on (ms), in one place. The player's own limits (AVPlay's
   * preparation, Shaka's play(), the frozen-start reload) are in player.js.
   *   feedLoad    a feed load that never settles frees the queue for the next request (playFeed)
   *   comboBuild  building the combined master before the feed's own master plays instead (loadFeed)
   *   comboLoad   a combined master's load (comboBound), then the feed's own master
   *   start       a start without a moving picture (watchStart); 4K HDR's first segments took ~20 s when the CDN
   *   startHdr    had to fetch them
   */
  var WAIT = { feedLoad: 30000, comboBuild: 2000, comboLoad: 20000, start: 15000, startHdr: 25000 };

  function pathUsable(path) { return Caps.usable(path); }

  /*
   * What failed for this video (feedsCtx.off): ways of playing (js/ways.js names, the 5.1 sound as 'avplay:ac3') and
   * 'combo' (the combined master). A way that failed isn't tried again in this video, unless it plays after all (a
   * retry). feedsCtx.again: ways that had their one more try after a transient failure (recover).
   */
  var SURROUND = 'avplay:ac3';   // the 5.1 sound in encrypted 4K HDR, learned as a way of its own (js/ways.js)
  // A 4K HDR multiview on Shaka whose start with the 5.1 failed: the same multiview once more in stereo, for this video
  // only (Shaka's AC-3 is not AVPlay's: nothing learned on the TV).
  var GRID51 = 'grid-shaka-51';
  /** Whether the 5.1 of `stream` is AVPlay's (single-feed encrypted HDR, a multiview on AVPlay), else Shaka's. */
  function surroundOnAvplay(stream) {
    if (stream.grid && stream.grid.engine === 'tm') return false;   // player_tm multiviews play on Shaka
    if (stream.grid && !stream.hdrEncrypted && stream.grid.player) return stream.grid.player === 'avplay';
    return stream.capsPath ? Ways.engine(stream.capsPath) === 'avplay' : true;
  }
  function isOff(key) { return !!(feedsCtx && feedsCtx.off && feedsCtx.off[key]); }
  function setOff(key) { if (!key) return; feedsCtx.off = feedsCtx.off || {}; feedsCtx.off[key] = true; }

  /**
   * A way this video may still try: not off for it, not ruled out on this TV, its engine able to play in this app run
   * (Player.engineOpen: AVPlay after two hung preparations).
   */
  function wayOpen(way) { return engineUp(way) && !isOff(way) && pathUsable(way); }

  /**
   * The way's engine can still play until the app restarts (H.264 multiview's big feed plays on AVPlay: js/ways.js), and
   * the stream helper answers where the way needs it (StreamProxy.isDown: asked again in the background).
   */
  function engineUp(way) {
    var w = Ways.get(way);
    return Player.engineOpen(Ways.engine(way)) && !(w && w.helper && typeof StreamProxy !== 'undefined' && StreamProxy.isDown && StreamProxy.isDown());
  }

  var RESTART_STUCK = 'The TV\'s video player is stuck. Restart the app to continue where you were.';

  /**
   * Tizen 6/QE55Q77A: browser cenc works, browser cbcs doesn't, AVPlay cbcs works. Tizen 5 (PR #3):
   * AVPlay cbcs fails after the live licence or hangs preparing replays, but cenc works. Tizen 9/S90C
   * (issue #1): native Widevine kills the app after 8-45 s; Shaka cenc works. Learn these per firmware.
   */
  function sdrPath() {
    var paths = ['shaka:cenc', 'avplay:cbcs', 'avplay:cenc'];
    if (!Player.cencCapable()) paths.shift();
    for (var i = 0; i < paths.length; i++) {
      if (wayOpen(paths[i])) return paths[i];
    }
    // Exhausted the preferred paths: still try an untried one, even if old evidence was bad.
    for (var j = 0; j < paths.length; j++) if (!isOff(paths[j]) && engineUp(paths[j])) return paths[j];
    return paths[paths.length - 1];
  }

  /**
   * The way a stream plays (js/ways.js): what Player.choose runs and Caps learns. Its own kind's way (Ways.preferred:
   * F1's Chromecast cenc by the route asked for, F1 may answer cbcs to a cenc request), a multiview by its kind
   * (MV_WAYS), unprotected video by the engines still open (clearWay; `played`: a failed switch going back to its old
   * feed keeps the way that feed played on).
   */
  function wayFor(stream, route, played) {
    if (stream.grid) return mvWayOf(stream);
    var way = Ways.preferred(stream);
    return Ways.get(way).group === 'clear' ? clearWay(stream, played) : way;
  }

  /**
   * Unprotected video (highlights, Race in 30, older replays): its preferred engine first, then the other; a combined
   * master is Shaka's alone. The way the feed just played on (`played`, while its engine is open), else the first way
   * still open, else the first not failed for this video, else null: none left.
   */
  function clearWay(stream, played) {
    var first = Ways.preferred(stream);
    var order = stream.combo ? [first] : [first].concat(Ways.group('clear').filter(function (w) { return w !== first; }));
    if (played && order.indexOf(played) >= 0 && engineUp(played)) return played;
    var open = order.filter(wayOpen);
    if (open.length) return open[0];
    var left = order.filter(function (w) { return !isOff(w) && engineUp(w); });
    return left[0] || null;
  }

  /** After a failure was held against a single feed's way: whether another way of playing that feed is left. */
  function hasNextWay(stream) {
    if (stream.hlsAes || stream.hdr) return true;   // the usual 4K HDR, else SDR
    var way = Ways.get(stream.capsPath);
    if (way && way.group === 'sdr') return !isOff(sdrPath()) && engineUp(sdrPath());
    if (way && way.group === 'clear') return !!clearWay(stream);
    return false;
  }

  /** Native 4K HDR (encrypted, on AVPlay): open for this video and on this TV, and its CBCS too. */
  function nativeHdrUsable() { return wayOpen('avplay:hdr') && pathUsable('avplay:cbcs'); }

  /** Clear 4K HDR on Shaka (F1's clear Apple TV answer). */
  function clearHdrUsable() { return wayOpen('shaka:hdr'); }

  /** 4K HDR at all: the viewer's setting and the TV; each way of it is decided on its own (tmWanted, nativeHdrUsable…). */
  function hdrAllowed() { return Settings.get('hdr') && Player.hdrCapable(); }

  /**
   * F1's Tiledmedia offer first (api.js playTm: every feed's 4K HDR in one answer, AES-128 HLS on Shaka) for one feed,
   * replays and live alike (multiview keeps its routes), until it failed for this video or on this TV. It needs no DRM,
   * so it plays where AVPlay's Widevine doesn't (Tizen 5 can't decrypt cbcs, Tizen 9's AVPlay + Widevine crashed), and
   * the TS work runs in a worker (ts-offload.js). Live on Shaka sits further behind real time than AVPlay (~46 s against
   * ~30 s, F1 Academy 2026-11-22): compatibility first (user's choice, 2026-11-22).
   */
  function tmWanted() {
    return hdrAllowed() && wayOpen('shaka:hlsaes');
  }

  /**
   * Instant feed switches (js/combo.js, research local/docs/INSTANT-SWITCHING.md): the feeds of the video in one HLS
   * master, so a feed switch is a variant switch in the playing Shaka player. Two ways, by what F1 answers (any tier):
   * 4K HDR from F1's Tiledmedia answer (every feed at once, no PLAY request of its own; player_tm or clear HDR), and
   * SDR from the web answers of the feeds visited so far (webCombo). For replays (live: unchecked whether every feed's
   * live playlist grows in step), until it fails for this video (isOff('combo')). Everything else switches as before.
   */
  function comboWanted() {
    return typeof FeedCombo !== 'undefined' && !!feedsCtx && !feedsCtx.live && feedsCtx.feeds.length > 1 && !isOff('combo');
  }

  /**
   * Whether the playing stream's combined master may switch feeds: while its own way is open (shaka:clear, shaka:hdr or
   * shaka:hlsaes: what plays it), and for an SDR one while its web addresses are signed.
   */
  function comboUsable(cur) {
    if (!cur || !cur.combo || cur.grid || !comboWanted() || !wayOpen(cur.capsPath)) return false;
    // The web addresses in an SDR master are signed for a day: switches in it stop well before.
    if (cur.combo.info.range === 'SDR') return cur.combo.info.at == null || Date.now() - cur.combo.info.at < WEB_KEEP;
    return !!F1Api.tmAnswer && hdrAllowed();
  }

  /** The video's 4K HDR combined master from F1's Tiledmedia answer (built once per video), or null. */
  function comboReady() {
    if (!comboWanted() || !F1Api.tmAnswer || !tmWanted()) return Promise.resolve(null);
    if (feedsCtx.combo$) return feedsCtx.combo$;
    var feeds = feedsCtx.feeds;
    feedsCtx.combo$ = F1Api.tmAnswer(feedsCtx.contentId, feeds[0].tmChannel).then(function (t) {
      if (!t) return null;
      var main = t.main || feeds[0].tmChannel || null;
      var list = feeds.map(function (f, index) {
        var ch = f.channelId != null ? String(f.channelId) : main;
        return { index: index, channel: ch, url: ch ? t.feeds[ch] : null };
      }).filter(function (x) { return x.url; });
      return FeedCombo.build(list, { soundFrom: ['1033', main], ms: 4000 });
    }).catch(function () { return null; });
    return feedsCtx.combo$;
  }

  /*
   * The SDR way (Pro, SDR TVs, 4K HDR off): F1's web answer is clear CMAF HLS for every tier (2025 on), each feed's
   * address signed for its own folder, so each feed needs its own PLAY request. Those the viewer's switches asked are
   * kept (feedsCtx.webOffers), and the master holds every feed visited: the first visit loads as before, every later one
   * is instant. No request of its own (F1's PLAY limit, CLAUDE.local.md).
   */
  var WEB_KEEP = 6 * 60 * 60 * 1000;   // F1 signs them for 24 h
  function webComboable(s) {
    return !!s && !s.hdr && !s.licenseUrl && !s.cenc && !s.hlsAes && !s.grid && /\.m3u8(\?|$)/.test(String(s.url || '')) &&
      /CMAF/i.test(String(s.streamType || ''));
  }

  /**
   * Keeps feed i's web address in `ctx` (the video it was asked for: a late answer of another video's is dropped), for
   * the SDR combined master (webCombo).
   */
  function noteWebOffer(ctx, i, s) {
    if (!webComboable(s) || feedsCtx !== ctx) return;
    ctx.webOffers = ctx.webOffers || {};
    var had = ctx.webOffers[i];
    if (had && had.url === s.url) return;   // the same answer again (a fallback's): its age stays
    ctx.webOffers[i] = { url: s.url, at: Date.now(), who: F1Api.state.ascendon };
  }

  /** What F1Api.play answered, without what loadFeed adds to the stream afterwards. */
  function plainOffer(s) {
    var o = {};
    ['url', 'streamType', 'platform', 'licenseUrl', 'licenseHeaders', 'hdr', 'cenc', 'hlsAes', 'keyHeaders', 'hdrEncrypted',
      'widevineManifestUrl', 'offers'].forEach(function (k) { if (s[k] !== undefined) o[k] = s[k]; });
    return o;
  }

  /**
   * Feed i's own answer from its last load (any kind: web, 4K HDR, DRM), a fresh copy, for a fallback from a combined
   * master: within 30 min and for this sign-in (as multiview reuses offers), so the fallback asks F1 nothing again.
   */
  function ownAnswer(ctx, i) {
    var o = ctx && ctx.ownOffers && ctx.ownOffers[i];
    return o && o.who === F1Api.state.ascendon && Date.now() - o.at < 30 * 60 * 1000 ? Object.assign({}, o.answer) : null;
  }
  function noteOwnOffer(ctx, i, s) {
    if (feedsCtx !== ctx) return;
    ctx.ownOffers = ctx.ownOffers || {};
    ctx.ownOffers[i] = { answer: plainOffer(s), at: Date.now(), who: F1Api.state.ascendon };
  }

  /** The SDR combined master of the feeds visited (feed `i` among them) in `ctx`, or null with fewer than two. */
  function webCombo(ctx, i) {
    var known = ctx.webOffers || {}, now = Date.now(), who = F1Api.state.ascendon;
    var list = ctx.feeds.map(function (f, index) {
      var o = known[index];
      return o && o.who === who && now - o.at < WEB_KEEP ? { index: index, channel: f.channelId != null ? String(f.channelId) : 'main', url: o.url } : null;
    }).filter(Boolean);
    if (list.length < 2 || !list.some(function (x) { return x.index === i; })) return Promise.resolve(null);
    // By the addresses themselves: a new answer for a feed builds anew; a build that didn't come is tried again.
    var key = list.map(function (x) { return x.url; }).join('|');
    if (ctx.webCombo && ctx.webCombo.key === key) return ctx.webCombo.promise;
    var entry = { key: key };
    entry.promise = FeedCombo.build(list, { range: 'SDR', soundFrom: ['1033', 'main'], ms: 4000 }).catch(function () { return null; }).then(function (c) {
      if (ctx.webCombo === entry && (!c || c.feeds.length < list.length)) ctx.webCombo = null;
      return c;
    });
    ctx.webCombo = entry;
    return entry.promise;
  }

  /** Feed `index`'s place in a combined master (stream.combo), or null. */
  function comboFeed(stream, index) {
    var c = stream && stream.combo;
    return c ? c.info.feeds.filter(function (x) { return x.index === index; })[0] || null : null;
  }

  /** The stream of feed `index` in the combined master `cur` plays: switched to in the same player (Player.switchTo). */
  function comboStream(cur, mine) {
    return { url: mine.url, streamType: cur.streamType, platform: cur.platform, licenseUrl: '', licenseHeaders: cur.licenseHeaders,
      hdr: cur.hdr, hlsAes: cur.hlsAes, keyHeaders: cur.keyHeaders, offers: cur.offers, info: cur.info,
      combo: { uri: cur.combo.uri, k: mine.k, info: cur.combo.info }, comboSwitch: true };
  }

  /** Makes the feeds next to the playing one (CH+ / CH-), and `also`, ready for an instant switch. */
  var comboFocusTimer = null;
  function comboNeighbours(also, wait) {
    clearTimeout(comboFocusTimer);
    var ctx = feedsCtx, armed = Player.stream();
    comboFocusTimer = setTimeout(function () {
      var s = Player.stream(), n = feedsCtx && feedsCtx.feeds.length;
      // Only for the video (and combined master) it was asked for.
      if (feedsCtx !== ctx || !s || !s.combo || !n || screen !== 'player') return;
      if (armed && armed.combo && armed.combo.uri !== s.combo.uri) return;
      if (loadingFeed) return comboNeighbours(also, 500);   // a switch still settling: shortly after it
      var want = [also, (feedsCtx.index + 1) % n, (feedsCtx.index - 1 + n) % n].filter(function (x) { return x != null; });
      // With the sound each feed would play (an onboard: its team radio), so what is fetched is what the switch takes.
      Player.comboPrepare(want.map(function (idx) {
        var m = comboFeed(s, idx), feed = feedsCtx.feeds[idx];
        return { k: m ? m.k : -1, audio: Settings.get(feed && feed.onboard ? 'onboardAudio' : 'audio') };
      }));
    }, wait == null ? 5000 : wait);
  }

  /**
   * 4K HDR asked for. Live HDR otherwise needs native cbcs (AVPlay); `oneFeed` (not multiview) also takes F1's
   * Tiledmedia offer. Replays can also take a clear Apple TV HLS offer (api.js).
   */
  function hdrWanted(oneFeed) {
    if (!hdrAllowed()) return false;
    if (feedsCtx.live) return nativeHdrUsable() || (!!oneFeed && tmWanted());
    // A replay's one feed while some way of 4K HDR is still open; a multiview decides by its own ways (MV_WAYS).
    return !oneFeed || tmWanted() || nativeHdrUsable() || clearHdrUsable();
  }

  /*
   * Multiview, every kind by one rule. A kind plays one or more ways, each a Caps path learned per TV on its own, never
   * mixed with a single feed's (a multiview that fails says nothing about one feed: AVPlay refused every clear multiview
   * with NOT_SUPPORTED on a Tizen 5.5 Q95T, issue #6, v1.2.0):
   *   tm         F1's player_tm feeds, unpacked and stitched by the helper, on Shaka    shaka:tmgrid
   *   clear      the helper's grid from clear HDR or SDR offers (a DASH manifest of    avplay:grid, shaka:grid
   *              the grid and F1's own commentary)
   *   protected  the helper's grid from encrypted 4K HDR (cbcs replays, live)          avplay:drmgrid (no cbcs on Shaka)
   *   h264       2018-2024: the big feed on AVPlay, the small ones decoded in software  mvsoft:h264
   * A way that failed for this video isn't tried again in it until it plays (feedsCtx.off); one ruled out on this TV
   * isn't either until Caps gives it its next try (3 days, doubling to 60; a new app version forgets failures, a new
   * firmware all). A kind with no way left isn't offered (mvEngineFor), like 4K HDR once ruled out: the big feed alone
   * plays, and each try would cost a failed start. A multiview that fails plays another way (mvAgain: its kind's next
   * one; after player_tm's, the helper's usual grid), else its big feed alone. One that fails before a player has it
   * (the helper can't build it, its offers don't match) is the feeds' fault: its kind is off for this video (another
   * way would build the same), nothing learned on the TV.
   * Clear grids: AVPlay first where both play (QE55Q77A, Las Vegas replay, 2026-11-24): it changes a feed in place
   * without a gap (regrid) and started a grid with F1 LIVE's 5.1 in ~3 s after the offers (Shaka ~6.5 s, a reopen for
   * the Dolby rule). Shaka was quicker only with stereo sound (~1 s, loaded beside the playing feed: no black screen);
   * with 5.1 its feed changes went black ~4 s. Both played 2x2 HD / Big + 3 without dropped frames.
   */
  var GRID_FIRST = 'avplay';
  var MV_WAYS = { tm: ['shaka:tmgrid'], clear: GRID_FIRST === 'avplay' ? ['avplay:grid', 'shaka:grid'] : ['shaka:grid', 'avplay:grid'],
    protected: ['avplay:drmgrid'], h264: ['mvsoft:h264'] };

  /** A multiview's kind, by its engine (mvEngine) and the stream it is built from (the playing feed, or its own grid). */
  function mvKindFor(engine, s) {
    if (engine !== 'hevc') return engine || null;
    // Copy-protected by the same rule the way is chosen by (js/ways.js preferred); an unknown feed counts as protected.
    if (!s) return 'protected';
    var grid = { grid: { engine: 'hevc' }, hdrEncrypted: s.hdrEncrypted, licenseUrl: s.licenseUrl, live: feedsCtx.live };
    return Ways.preferred(grid) === 'avplay:drmgrid' ? 'protected' : 'clear';
  }

  /** The ways a kind may still try, in order (wayOpen). */
  function mvWays(kind) { return (MV_WAYS[kind] || []).filter(wayOpen); }

  /** The way a built multiview (playFeed's stream with `grid`) plays: its Caps path. */
  function mvWayOf(s) {
    var kind = s && s.grid ? mvKindFor(s.grid.engine, s) : null;
    if (!kind) return null;
    return kind === 'clear' ? (s.grid.player || GRID_FIRST) + ':grid' : MV_WAYS[kind][0];
  }

  /** Where a clear grid plays: 'avplay' or 'shaka' (Player.choose), its first way still open. */
  function gridPlayer() {
    var way = mvWays('clear')[0];
    if (way) return way.split(':')[0];
    // None, and the multiview comes anyway (a resumed one: mvEngine unread): one that didn't fail for this video.
    var order = GRID_FIRST === 'shaka' ? ['shaka', 'avplay'] : ['avplay', 'shaka'];
    var left = order.filter(function (e) { return !isOff(e + ':grid'); });
    return left.filter(Player.engineOpen)[0] || left[0] || GRID_FIRST;
  }

  /** The feeds failed, not a way (see above): the kind is off for this video, nothing learned on the TV. */
  function mvKindOff(kind) { (MV_WAYS[kind] || []).forEach(setOff); }

  /**
   * After a multiview failed (noteFailure held it against its way): whether the same multiview plays another way now
   * (else its big feed alone). If so, its retry chooses the engine again.
   */
  function mvAgain() {
    var mv = feedsCtx.multiview;
    if (!mv || !mvEngine(mv.layout)) return false;
    mv.engine = null;
    return true;
  }

  /** What a failure means for the recovery (js/failure.js), with F1's "not started yet" answer. */
  function failureCause(e, known, message) {
    if (e && typeof F1Api !== 'undefined' && F1Api.isNotStarted && F1Api.isNotStarted(e)) return 'notStarted';
    return Failure.cause(e, known, message);
  }

  /**
   * Holds a failure against what failed (recover's bookkeeping), the same for every stream. In order: the combined
   * master (js/combo.js; nothing learned: the feed's own master tells), the 5.1 sound ('avplay:ac3': the retry plays the
   * same in stereo), then the way the stream played (stream.capsPath, js/ways.js). A transient or unsure failure, or
   * AVPlay's first hang, gives the way one more try ('again'), counted as unclear on this TV. Otherwise the way is off
   * for this video and counts against it on this TV, unless the cause says nothing about it (transient, a hang) or was
   * the video's own ('content'); a multiview the helper couldn't build takes its whole kind off. Returns what was
   * blamed: 'combo', 'again', a way, or null (nothing to blame).
   */
  function noteFailure(stream, cause) {
    if (!stream || stream.capsFailed || cause === 'cancelled') return null;
    stream.capsFailed = true;
    if (stream.combo && !stream.grid) { setOff('combo'); return 'combo'; }
    // A grid on Shaka with its 5.1: stereo once before anything is held against the grid (GRID51), nothing learned.
    var ours = cause === 'content' || cause === 'bug';   // the video's or the app's: nothing learned about the TV
    if (stream.surround && stream.grid && !surroundOnAvplay(stream) && !isOff(GRID51) && cause !== 'transient' && !ours && cause !== 'stuck') {
      setOff(GRID51);
      return GRID51;
    }
    // (the 5.1 is AVPlay's way only where AVPlay plays it)
    var way = stream.surround && surroundOnAvplay(stream) ? SURROUND : stream.capsPath;
    if (!way) return null;
    if (Player.stream() === stream) Caps.crashEnd(true);
    var unclear = cause === 'transient' || cause === 'stuck';
    feedsCtx.again = feedsCtx.again || {};
    if ((unclear || cause === 'unsure') && !feedsCtx.again[way] && !(cause === 'stuck' && !engineUp(way))) {
      feedsCtx.again[way] = true;
      Caps.failed(way, true);
      return 'again';
    }
    // Its engine can't play in this app run (Player.engineLost): that says nothing about the way on this TV.
    if (!ours && (engineUp(way) || cause === 'stuck')) Caps.failed(way, unclear);
    setOff(way);
    if (ours && stream.grid) mvKindOff(mvKindFor(stream.grid.engine, stream));
    // A protected SDR way: the server may decline the cenc offer and return cbcs, so the route asked for is off too
    // (that same dead end isn't asked for again). Unprotected and 4K HDR failures say nothing about it.
    var failed = Ways.get(way), route = Ways.get(stream.capsRoute);
    if (failed && failed.group === 'sdr' && route && route.group === 'sdr') setOff(stream.capsRoute);
    return way;
  }

  /** Position advancing, rather than load/prepare succeeding, is evidence that the path plays. */
  function playbackProgress() {
    var s = Player.stream();
    if (!s || !s.capsPath) return;
    // Where the engine counts frames (Shaka), a decoded one too: a frozen start can move its position (0 -> 2.13 s).
    // An H.264 multiview plays once its small feeds show too (mvSoftShown), not when its big feed alone does.
    var whole = !(s.grid && s.grid.engine === 'h264') || mvSoftShown;
    if (whole && !s.capsOk && !s.capsFailed && !Player.isPaused() && s.capsPosition != null && Player.position() > s.capsPosition + 0.5 &&
      Player.decodedFrames() !== 0) {
      s.capsOk = true;
      s.okAt = Date.now();
      s.okPos = Player.position();
      Caps.ok(s.capsPath);
      // It plays (after one more try, say): open again for this video, and a later transient failure gets its try.
      feedsCtx.recoveries = 0;
      if (feedsCtx.off) delete feedsCtx.off[s.capsPath];
      if (feedsCtx.again) delete feedsCtx.again[s.capsPath];
      if (s.surround && Player.audioChannels() > 2 && surroundOnAvplay(s)) Caps.ok(SURROUND);   // only when AVPlay's 5.1 is what plays
    }
    // Where its own live point lies, 8 s after it plays from there (the viewer hasn't moved it: seeks and pauses end
    // ownLive): a player_tm multiview sits ~17 s from its range's end (FP1 Qatar 2026), a single feed 5-8 s.
    // From 8 s of playback that ran all along: after a stall it measures again from there. A gap past LIVE_GAP_MAX is
    // a viewer behind, never a stream's own live point (a pause of the app's own while hidden ends ownLive too:
    // holdWhileAway; Codex review 2026-11-27).
    if (s.ownLive && s.liveGap == null && s.okAt && Player.isLive() && !Player.isPaused()) {
      var ran = Player.position() - s.okPos, since = (Date.now() - s.okAt) / 1000;
      if (ran < since - 1.5) { s.okAt = Date.now(); s.okPos = Player.position(); }
      else if (since > 8) {
        var gap = Math.max(0, Player.range().end - Player.position());
        if (gap > LIVE_GAP_MAX) s.ownLive = false;
        else s.liveGap = gap;
        diag('play.live_gap', { gap: Math.round(gap * 10) / 10, kept: gap <= LIVE_GAP_MAX, engine: Player.engineName(), grid: s.grid ? s.grid.engine : null }, 'info');
      }
    }
    // A crash while the 5.1 plays counts against the 5.1 first (as a failed start does): the next start leaves it out.
    // Protected video only: native crashes were seen with Widevine (issue #1); on clear video a power cut or the TV's
    // own kill counted as a crash too (an S95D's clear AVPlay, 2026-11-29).
    if (s.capsOk && !s.capsFailed && !s.capsEnded && Player.engineName() === 'avplay' && !Player.isPaused() && (s.licenseUrl || s.hdrEncrypted)) {
      Caps.crashStart(s.surround && Player.audioChannels() > 2 ? SURROUND : s.capsPath);
    }
    else Caps.crashEnd();
  }

  /*
   * Multiview (experiment): several feeds of a replay stitched into one HEVC picture by the stream helper
   * (service/stitch-hevc.js), from the HEVC in the feeds' offers (mvKind). feedsCtx.multiview = { layout, slots }
   * while it plays; slots are feed indexes in the layout's order (the big one first).
   */
  // Names for the player bar and screen readers; the multiview page shows the layouts as diagrams.
  var MV_NAMES = { off: 'One feed', grid2x2: '2×2', grid2x2hd: '2×2 HD', pip: 'Picture in picture ½', pip3: 'Picture in picture ⅓',
    pip4: 'Picture in picture ¼', side2: 'Big + 2', big3: 'Big + 3', side5: 'Big + 5' };

  function mvLayouts() { return typeof MultiviewLayouts !== 'undefined' ? MultiviewLayouts : null; }

  function mvHeights(layout) { var L = mvLayouts(), l = L && L.layouts[layout]; return l ? l.feeds : null; }

  /*
   * What the playing video offers a multiview: the HEVC heights in its stream's master playlist, of the range a
   * multiview of it uses (HLG from an HDR offer, else SDR). { url, hdr, heights } (heights null while read).
   */
  var mvSource = null;

  /** Reads the playing offer's HEVC heights (once per stream); resolves the source once known (null: unread). */
  function mvReadSource() {
    var s = Player.stream();
    // A player_tm multiview plays the helper's master (one variant, the grid): its big feed's own master has the heights.
    var url = s && s.grid && s.grid.engine === 'tm' ? s.grid.streams[0].url : s && s.url;
    if (!url) return Promise.resolve(null);
    if (mvSource && mvSource.url === url) return mvSource.ready;
    var src = mvSource = { url: url, hdr: !!s.hdr, heights: null };
    // A failed read is asked again the next time (all layouts are shown meanwhile; a missing size fails when played).
    src.ready = HdrStream.heights(url, src.hdr ? 'HLG' : 'SDR').then(function (h) { src.heights = h; return src; },
      function () { if (mvSource === src) mvSource = null; return null; });
    return src.ready;
  }

  /**
   * How a layout plays, or null if it can't. 'hevc': the helper's tiled HEVC picture, when the offer has its feeds'
   * heights (once known) and the TV decodes the picture (F1 codes 270p-720p HEVC inside the same 960x544 cells, so
   * smaller feeds don't make it lighter). 'h264': the offer has no HEVC at all (2018-2024 replays): the big feed plays
   * on AVPlay and up to three small ones are decoded in software (MvSoftware, js/mvsoft.js: our own decoder, one core
   * per feed).
   */
  function mvEngine(layout) { return mvEngineFor(layout, mvSource, Player.stream()); }

  /** mvEngine for a given source ({ hdr, heights }, heights null while unread) and stream. */
  function mvEngineFor(layout, src, s) {
    var L = mvLayouts(), l = L.layouts[layout], sh = L.shape(layout);
    if (!l || l.feeds.length > feedsCtx.feeds.length) return null;
    if (mvTmFits(layout)) return 'tm';
    // Each kind only with a way left to play it (mvWays).
    var missing = src && src.heights && l.feeds.some(function (h) { return src.heights.indexOf(h) < 0; });
    // No inset in a tiled picture: F1's tiles aren't motion-constrained, so the big feed smears around it (#6, a photo
    // from a Q95T; offline 9-16 dB). The H.264 multiview draws its inset over the big feed instead: it keeps them.
    if (!missing) {
      if (mvHasInset(L.onScreen(layout, 1920, 1080, 'center'))) return null;
      return mvWays(mvKindFor('hevc', s)).length && Player.hevcDecodes(sh.width, sh.height, src ? src.hdr : hdrWanted()) ? 'hevc' : null;
    }
    return src.heights.length === 0 && mvSoftLayout(l) && !feedsCtx.live && s && mvKind(s) === 'sdr' && mvWays('h264').length &&
      typeof MvSoftware !== 'undefined' && MvSoftware.supported() ? 'h264' : null;
  }

  /**
   * 'tm': multiview from F1's player_tm feeds (HdrStream.tmGrid), played on Shaka: first wherever F1's Tiledmedia answer
   * for this video is kept and is HDR, until it failed for this video (then the usual way) or on this TV (Caps). It
   * needs no DRM, live and replays alike, and one PLAY answer has every feed. Layouts that cover part of a feed are
   * left out: F1's tiles aren't motion-constrained, so the covered feed would smear around the inset.
   */
  function mvTmFits(layout) {
    var L = mvLayouts(), l = L.layouts[layout], sh = L.shape(layout);
    if (!l || l.feeds.length > feedsCtx.feeds.length || !hdrAllowed() || !mvWays('tm').length) return false;
    // Only F1's TS kind (HDR_UHD_HLSCK), which the helper unpacks (service/tm-ts.js). A CMAF answer (weeks-old replays,
    // São Paulo 2026) failed there every time and counted against the way of playing: the usual multiview plays it.
    var known = F1Api.tmKnown && F1Api.tmKnown(feedsCtx.contentId);
    if (!known || !/HLSCK/.test(known.streamType || '')) return false;
    // player_tm: up to 2160p on the broadcast feeds, 1080p on the rest (onboards, TRACKER, DATA).
    if (l.feeds.slice(1).some(function (h) { return h > 1080; }) || mvHasInset(L.onScreen(layout, 1920, 1080, 'center'))) return false;
    return Player.hevcDecodes(sh.width, sh.height, true);
  }

  /** Layouts the H.264 multiview plays: one big feed (AVPlay) and up to three small ones (software). */
  function mvSoftLayout(l) {
    return l.feeds[0] > 540 && l.feeds.length - 1 <= 3 && l.feeds.slice(1).every(function (h) { return h === 540; });
  }

  function mvFits(layout) { return !!mvEngine(layout); }

  /** F1's Tiledmedia answer for this video, where a player_tm multiview could use it (kept 30 min: asked again after). */
  function mvTmReady() {
    if (!hdrAllowed() || !mvWays('tm').length || !F1Api.tmAnswer || (F1Api.tmKnown && F1Api.tmKnown(feedsCtx.contentId))) return Promise.resolve();
    return F1Api.tmAnswer(feedsCtx.contentId, feedsCtx.feeds[0].tmChannel).catch(function () { return null; });
  }

  function multiviewAvailable() {
    if (!feedsCtx || feedsCtx.feeds.length < 2 || !mvLayouts()) return false;
    mvReadSource();
    mvTmReady();
    return mvLayouts().order.some(mvFits);
  }

  /**
   * What a feed's offer gives a multiview: 'hdr' or 'hdr-encrypted' (the HLG variants), 'sdr' (clear HLS: its SDR
   * HEVC variants), or null (DRM DASH: nothing to stitch). Live multiview is built on the encrypted HDR offer
   * only (HdrStream.liveGrid). Feeds of one multiview must match: a frame decrypts with one key, one grid is one range.
   */
  function mvKind(s) {
    if (s.hdr) return s.hdrEncrypted ? 'hdr-encrypted' : feedsCtx.live ? null : 'hdr';
    return !feedsCtx.live && !s.licenseUrl && /\.m3u8(\?|$)/.test(s.url || '') ? 'sdr' : null;
  }

  function mvCheck(s, first, idx) {
    if (s.hdrEncrypted && !nativeHdrUsable()) throw new Error('HDR playback is unavailable on this TV');
    if (!mvKind(s) || (first && mvKind(s) !== mvKind(first))) throw new Error('no matching multiview stream for ' + feedsCtx.feeds[idx].title);
  }

  /**
   * A layout's diagram as the TV shows it: the picture letterboxed on a 16:9 screen, a cell per feed
   * (in feed order, an inset after the feed it covers). Returns { box, cells }.
   */
  function mvDiagram(layout, cls) {
    var box = el('div', 'mv-screen ' + cls), pic = el('div', 'mv-picture'), cells = [];
    var sh = layout === 'off' ? { width: 1920, height: 1080, cols: 1, rows: 1, rects: [{ x: 0, y: 0, w: 1, h: 1 }] } : mvLayouts().shape(layout);
    var aspect = (sh.width / sh.height) / (16 / 9);
    if (aspect >= 1) { pic.style.width = '100%'; pic.style.height = (100 / aspect) + '%'; pic.style.left = '0'; pic.style.top = (50 - 50 / aspect) + '%'; }
    else { pic.style.height = '100%'; pic.style.width = (100 * aspect) + '%'; pic.style.top = '0'; pic.style.left = (50 - 50 * aspect) + '%'; }
    sh.rects.forEach(function (r) {
      var c = el('div', 'mv-cell');
      c.style.left = (100 * r.x / sh.cols) + '%';
      c.style.top = (100 * r.y / sh.rows) + '%';
      c.style.width = (100 * r.w / sh.cols) + '%';
      c.style.height = (100 * r.h / sh.rows) + '%';
      pic.appendChild(c);
      cells.push(c);
    });
    box.appendChild(pic);
    // 4K: the HEVC grid's picture (an H.264 multiview's big feed is the feed itself).
    if (sh.width >= 3840 && mvEngine(layout) !== 'h264') box.appendChild(el('span', 'mv-badge', '4K'));
    return { box: box, cells: cells };
  }

  /** A layout's feeds: those chosen so far, else the current feed, then the next unused ones. */
  function mvSlots(layout, chosen) {
    var n = mvHeights(layout).length, out = [], used = {};
    (chosen || []).slice(0, n).forEach(function (i) { if (!used[i]) { out.push(i); used[i] = true; } });
    if (!out.length) { out.push(feedsCtx.index); used[feedsCtx.index] = true; }
    for (var i = 0; out.length < n && i < feedsCtx.feeds.length; i++) if (!used[i]) { out.push(i); used[i] = true; }
    return out;
  }

  /**
   * The slots' offers, one PLAY request at a time (F1 rate-limits them). F1 also limits how many
   * streams an account plays at once (HTTP 402 from the CDN, Mexico 2026 race): the other feeds ask for the
   * HDR stream alone, and a reload of the same multiview (a seek, live) keeps the sessions it has.
   */
  /** The feed a multiview's commentary and subtitles come from: its chosen one while shown, else the big feed. */
  function mvSound(mv) {
    // H.264: only the big feed has sound (AVPlay plays it; the small ones are pictures).
    if (mv.engine === 'h264') return mv.slots[0];
    return mv.audio != null && mv.slots.indexOf(mv.audio) >= 0 ? mv.audio : mv.slots[0];
  }

  /**
   * A player_tm multiview's places, from F1's one Tiledmedia answer for the video (every feed's master; no PLAY request
   * per feed). Each carries the answer's feeds (tmAll), for the sound when the sound feed has none (TRACKER, DATA).
   */
  function mvTmStreams(mv) {
    var feeds = feedsCtx.feeds;
    return F1Api.tmAnswer(feedsCtx.contentId, feeds[0].tmChannel).then(function (t) {
      if (!t) throw new Error('no player_tm offer');
      var main = t.main || feeds[0].tmChannel || null;
      return mv.slots.map(function (idx) {
        var f = feeds[idx], ch = f.channelId != null ? String(f.channelId) : main, url = ch && t.feeds[ch];
        if (!url) throw new Error('no player_tm offer for ' + f.title);
        return { url: url, streamType: t.streamType, platform: 'BIG_SCREEN_HLS', licenseUrl: '', hdr: true, hlsAes: true,
          keyHeaders: t.keyHeaders, tmChannel: ch, tmAll: t.feeds, tmMain: main, offeredAt: Date.now(), offeredWho: t.who };
      });
    });
  }

  /**
   * Has the stream helper build a player_tm multiview (HdrStream.tmGrid); the stream then plays the helper's master on
   * Shaka. The sound comes from the sound feed, else F1 LIVE, else the main feed (TRACKER and DATA have none there).
   */
  function mvTmPrepare(s, opts, from) {
    var g = s.grid, all = s.tmAll || {};
    // Where it starts, to prepare that segment first: a position asked for, else a moment by the clock (a resume, a
    // switch from one feed: the same moment), else a switch's position (replays share a timeline).
    var at = opts.startAt != null ? opts.startAt : null, wall = null;
    if (at == null && opts.liveAt) wall = opts.liveAt;
    else if (at == null && from && !from.atLive) {
      if (from.wall) wall = from.wall + (from.paused ? 0 : (Date.now() - from.at) / 1000);
      else at = from.pos;
    }
    g.id = 'tm' + Date.now().toString(36);
    // The stream helper running (and current) first, as for the other grids.
    return (typeof StreamProxy !== 'undefined' && StreamProxy.ensure ? StreamProxy.ensure() : Promise.resolve()).then(function () {
      return HdrStream.tmGrid(g.streams.map(function (x) { return x.url; }), g.layout,
        { id: g.id, sound: [s.url, all['1033'], s.tmMain && all[s.tmMain]], at: at || 0, wall: wall, keyHeaders: s.keyHeaders });
    }).then(function (made) {
      s.url = made.url;
      g.width = made.width;
      g.height = made.height;
      return s;
    });
  }

  function mvStreams(mv) {
    if (mv.engine === 'tm') return mvTmStreams(mv);
    // A player_tm multiview's places are player_tm masters: nothing the usual way can use (its fallback asks anew).
    var prev = Player.stream() && Player.stream().grid;
    if (prev && prev.engine === 'tm') prev = null;
    if (prev && prev.layout === mv.layout && prev.slots.join() === mv.slots.join() && prev.audio === mvSound(mv) &&
        prev.streams.every(function (o) { return o.offeredWho === F1Api.state.ascendon; })) return Promise.resolve(prev.streams);
    var list = [], sound = mvSound(mv), asked = 0;
    // The feeds of the multiview playing keep their offers (another sound, say): only what's missing is asked for, and
    // the new sound's feed if encrypted HDR needs its full offer (licence, commentary, the clock), not the video alone.
    // Only for the same video and arrangement (just another sound), and offers under 30 min old (signed addresses).
    var have = {}, playing = Player.stream();
    if (prev && !mv.fresh && mv.engine !== 'h264' && prev.engine !== 'h264' && playing.contentId === feedsCtx.contentId &&
        prev.layout === mv.layout && prev.slots.join() === mv.slots.join()) {
      prev.slots.forEach(function (idx, k) { have[idx] = prev.streams[k]; });
    }
    // Offers carry the sign-in they were asked with (licence headers): a renewed sign-in asks again.
    var reusable = function (idx) {
      var o = have[idx];
      return !!o && Date.now() - (o.offeredAt || 0) < 30 * 60 * 1000 && o.offeredWho === F1Api.state.ascendon &&
        (idx !== sound || ((!o.hdrEncrypted || !!o.widevineManifestUrl) && !o.fromTm));   // (its full offer: commentary, licence)
    };
    var reused = 0;
    return mv.slots.reduce(function (chain, idx) {
      return chain.then(function () {
        if (reusable(idx)) { reused++; return have[idx]; }
        // Feeds whose sound isn't used: from F1's Tiledmedia answer when it is clear 4K HDR (no PLAY: a grid of four took
        // ~9 s asking them one by one). It counts as kept: offers that don't match are asked anew (below).
        var kept = idx !== sound && !mv.fresh && mv.engine !== 'h264' && hdrWanted() && F1Api.tmClearOffer ?
          F1Api.tmClearOffer(feedsCtx.contentId, feedsCtx.feeds[idx].channelId) : Promise.resolve(null);
        return kept.then(function (o) {
          if (o) { reused++; o.offeredAt = Date.now(); o.offeredWho = F1Api.state.ascendon; return o; }
          return ask();
        });
        function ask() { return (asked++ ? new Promise(function (r) { setTimeout(r, 800); }) : Promise.resolve()).then(function () {
          // The sound's feed gets the full offer (licence, commentary, the clock); the others their HDR video alone.
          // H.264: the usual offers (there is no HDR or HEVC to ask for).
          return F1Api.play(feedsCtx.contentId, feedsCtx.feeds[idx].channelId, mv.engine === 'h264' ? {} : { hdr: hdrWanted(), hdrOnly: idx !== sound, cbcs: nativeHdrUsable() })
            .then(function (s) { s.offeredAt = Date.now(); s.offeredWho = F1Api.state.ascendon; return s; });
        }); }
      }).then(function (s) {
        mvCheck(s, list[0], idx);
        list.push(s);
      });
    }, Promise.resolve()).then(function () { return list; }, function (e) {
      // A kept offer that no longer fits (F1 republished the replay as clear HDR, say): every feed asked anew, once.
      if (!reused || mv.fresh) throw e;
      return mvStreams(Object.assign({}, mv, { fresh: true }));
    });
  }

  var mvStall = null, mvDrawn = '';

  /**
   * A playing multiview changed (another layout, other feeds): the stream helper rearranges it while it plays,
   * then a seek to the same moment makes the player drop what it buffered in the old arrangement, so the
   * picture does not go black. Feeds that stay keep their sessions. Falls back to loading it anew.
   */
  // { key, content, list, at }: a multiview prepared while the viewer chooses (this video's, until the player is left)
  var SETTLE_MS = 2000;   // a sound choice applies this long after the last ◀ ▶ press (or on OK)
  var mvAhead = null, MV_CHANGING = 'Changing the multiview…';

  function mvCanRearrange() {
    var s = Player.stream();
    return !!(s && s.grid && s.grid.id && Player.engineName() === 'avplay' && !loadingFeed && typeof StreamProxy !== 'undefined' && StreamProxy.regrid);
  }

  /** The offers for a multiview's feeds: those playing (or prepared) keep their sessions, the rest are asked for. */
  function mvOffers(g, mv) {
    var have = {}, list = [];
    if (g.engine !== 'tm') g.slots.forEach(function (idx, k) { have[idx] = g.streams[k]; });
    if (mvAhead && mvAhead.list && mvAhead.content === feedsCtx.contentId && Date.now() - mvAhead.at < 60000) mvAhead.slots.forEach(function (idx, k) { if (!have[idx]) have[idx] = mvAhead.list[k]; });
    return mv.slots.reduce(function (chain, idx) {
      return chain.then(function () {
        if (have[idx]) { list.push(have[idx]); return null; }
        // Clear 4K HDR: from F1's Tiledmedia answer where it has it (no PLAY, as mvStreams); else one PLAY each.
        var clear = g.streams[0].hdr && !g.streams[0].hdrEncrypted && F1Api.tmClearOffer;
        return (clear ? F1Api.tmClearOffer(feedsCtx.contentId, feedsCtx.feeds[idx].channelId) : Promise.resolve(null)).then(function (o) {
          return o || new Promise(function (r) { setTimeout(r, 800); }).then(function () {
            return F1Api.play(feedsCtx.contentId, feedsCtx.feeds[idx].channelId, { hdr: !!g.streams[0].hdr, hdrOnly: true, cbcs: nativeHdrUsable() });
          });
        }).then(function (x) {
          mvCheck(x, g.streams[0], idx);
          have[idx] = x;
          list.push(x);
        });
      });
    }, Promise.resolve()).then(function () { return list; });
  }

  /**
   * The viewer is about to show another multiview (focus on Show): get its offers and have the helper fetch
   * what it needs, so the change starts at once. Once per arrangement.
   */
  function mvPrepare(mv) {
    if (!mvCanRearrange() || !mv || mv.layout === 'off') return;
    var s = Player.stream(), g = s.grid, key = mv.layout + '|' + mv.slots.join();
    if (key === g.layout + '|' + g.slots.join() || (mvAhead && mvAhead.key === key && mvAhead.content === feedsCtx.contentId &&
      Date.now() - mvAhead.at < 30000)) return;
    // Without the feed the sound comes from, the change loads the multiview anew (mvRearrange): nothing to prepare.
    if (mv.slots.indexOf(g.audio) < 0) return;
    var ahead = mvAhead = { key: key, content: feedsCtx.contentId, slots: mv.slots.slice(), list: null, at: Date.now() };
    // Settles with the offers once the helper has what it needs (or failed: then the change starts afresh).
    ahead.ready = mvOffers(g, mv).then(function (list) {
      ahead.list = list;
      if (Player.stream() !== s) return list;
      return StreamProxy.regrid(s, list, mv.layout, Player.position() + 4, true).then(function () { return list; });
    });
    ahead.ready.catch(function () { if (mvAhead === ahead) mvAhead = null; });
  }

  function mvRearrange(mv) {
    var s = Player.stream(), g = s && s.grid, ctx = feedsCtx, exits = playerExits;
    // The sound stays with its feed while that feed is shown (mvSound: else the new big feed's).
    mv = { layout: mv.layout, slots: mv.slots.slice(), audio: mv.audio != null ? mv.audio : g && g.audio };
    function reload(recover) {
      // Not after the viewer has left the player or gone to another video meanwhile.
      if (feedsCtx !== ctx || exits !== playerExits || screen !== 'player') return;
      feedsCtx.multiview = mv;
      playFeed(mv.slots[0], recover ? recovering({ switching: true }) : { switching: true });
    }
    // The commentary and subtitles come from one feed's manifest (Sound from in watch options). Without that
    // feed, the multiview loads anew with the big feed's sound (also so the old feed's stream ends: F1 allows
    // four at once).
    if (!mvCanRearrange() || mv.slots.indexOf(g.audio) < 0) return reload();
    toast(MV_CHANGING, 120000);   // until the new arrangement shows
    // For the diagnostics upload: a new layout is a new attempt, other feeds in the same layout a switch.
    var trial = uploading() ? dplay('request', { layout: mv.layout, switching: true, feeds: feedsCtx.feeds.length,
      content: diagContent(), tier: DiagUpload.currentTier() }) : null;
    dplay('loading', trial, s);
    // Prepared while the viewer chose (focus on Show): wait for that rather than start over.
    var key = mv.layout + '|' + mv.slots.join(), ahead = mvAhead;
    var offers = ahead && ahead.key === key && ahead.content === feedsCtx.contentId && ahead.ready && Date.now() - ahead.at < 60000
      ? ahead.ready.catch(function () { return mvOffers(g, mv); }) : mvOffers(g, mv);
    offers.then(function (list) {
      if (Player.stream() !== s) throw new Error('cancelled');
      // A few seconds ahead: the helper prepares from there, and the player goes there once it is ready.
      return StreamProxy.regrid(s, list, mv.layout, Player.position() + 4).then(function (info) { info = info || {}; info.list = list; return info; });
    }).then(function (info) {
      var list = info.list;
      if (Player.stream() !== s) return;
      // The frames over the video stay as they are until the new arrangement shows: after the seek, once
      // the position moves on.
      g.shown = { layout: g.layout, slots: g.slots.slice() };
      g.layout = mv.layout;
      g.slots = mv.slots.slice();
      g.streams = list;
      feedsCtx.multiview = { layout: mv.layout, slots: mv.slots.slice(), audio: g.audio };
      feedsCtx.index = mv.slots[0];
      $('osd-feed').textContent = feedLabel(s);
      // To where the new arrangement is ready (at most a few seconds ahead), or here if playback got past it.
      var target = Math.max(Player.position(), info && info.start != null ? info.start + 0.1 : 0), since = Date.now();
      dplay('loaded', trial, s, target);   // it plays once the position moves on from the target
      Player.seekTo(target, function () {
        (function shows() {
          if (Player.stream() !== s || g.shown == null) return;
          if (Player.position() > target + 0.3 || Date.now() - since > 30000) {
            delete g.shown;
            if ($('toast').textContent === MV_CHANGING) $('toast').classList.add('hidden');
            return mvFrames();
          }
          setTimeout(shows, 200);
        })();
      });
    }).catch(function (e) {
      if (e && e.message === 'cancelled') return;
      if (Player.stream() !== s || feedsCtx !== ctx || exits !== playerExits || screen !== 'player') return;
      dplay('failed', trial, e);
      toast('Reloading the multiview…', 4000);
      reload(true);
    });
  }

  /** A rounded rectangle path (no ctx.roundRect in this browser; r 0: square corners). */
  function roundedRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  /** Whether a layout's places put a feed over the big one (picture in picture). */
  function mvHasInset(rects) {
    var areas = rects.map(function (r) { return r.width * r.height; }), most = Math.max.apply(Math, areas);
    var big = areas.filter(function (a) { return a === most; }).length === 1 ? rects[areas.indexOf(most)] : null;
    return !!big && rects.some(function (r) {
      return r !== big && r.left < big.left + big.width && r.left + r.width > big.left && r.top < big.top + big.height && r.top + r.height > big.top;
    });
  }

  /**
   * Over a playing multiview: everything black but a rounded hole per feed (margins between them, and the
   * encoder's padding lines and the seams covered), and each feed's name unless switched off. The frames
   * follow the picture: during a change, the arrangement still shown (grid.shown).
   */
  /**
   * Where a multiview's picture goes: in the middle, or at the top when it is wider than the screen and timing
   * data shows, so the data gets the space below in one piece instead of two bands.
   */
  function mvAlign(layout) {
    var a = mvLayouts().area(layout, 1920, 1080, 'top');
    var timing = Settings.get('timing') && timingState && timingState.standings && timingState.standings.length;
    return timing && 1080 - a.height >= 200 ? 'top' : 'center';
  }

  /** Where a layout's feeds show on the screen (the timing data's room left free): [{ left, top, width, height }]. */
  function mvPlaces(layout) { return mvLayouts().onScreen(layout, 1920, 1080, mvAlign(layout)); }

  function mvBigRect(layout) {
    var r = mvPlaces(layout)[0];
    return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
  }

  /**
   * H.264 multiview: its small feeds, once the big one plays (MvSoftware draws them under the frames' mask). If they
   * fail they start once more; failing again, the big feed plays alone (as when a multiview doesn't start).
   */
  function mvSoftStart(stream, retried) {
    var g = stream.grid;
    mvSoftShown = false;
    mvFrames();
    dplay('supplementaryStart');
    MvSoftware.start({ streams: g.streams.slice(1), rects: mvPlaces(g.layout).slice(1), canvas: $('mv-soft'),
      onShown: function () {
        if (Player.stream() !== stream) return;
        if (!mvSoftShown) dplay('supplementary', 'playing');
        mvSoftShown = true;
        mvFrames();
      },
      clock: { position: function () { return Player.exactPosition(); }, playing: function () { return Player.stream() === stream && !Player.isPaused(); } },
      onError: function (e) {
        if (Player.stream() !== stream || screen !== 'player') return;
        dplay('supplementary', 'failed', e, { final: !!retried });
        if (!retried) {
          toast('The small feeds stopped, starting them again…', 3000);
          return setTimeout(function () { if (Player.stream() === stream && screen === 'player') mvSoftStart(stream, true); }, 2000);
        }
        // As any failure (recover): the helper refusing these feeds (segments that aren't aligned, Sakhir 2020) is this
        // video's; anything else counts against 'mvsoft:h264'. Its big feed plays alone.
        recover({ phase: 'play', stream: stream, error: e, opts: {}, index: feedsCtx.index, multiview: feedsCtx.multiview });
      } });
  }

  var mvSoftShown = false;   // the H.264 multiview's small feeds have their first picture

  function mvSoftStop() { mvSoftShown = false; if (typeof MvSoftware !== 'undefined') MvSoftware.stop(); }

  function mvFrames() {
    var s = screen === 'player' && Player.stream(), grid = s && s.grid, box = $('mv-frames');
    var shown = grid && mvLayouts() && (grid.shown || grid), labels = Settings.get('mvLabels') !== false;
    var align = shown ? mvAlign(shown.layout) : '';
    // H.264: until the small feeds' first picture, only the big feed gets its frame and name (mvSoftShown).
    var waiting = !!shown && grid.engine === 'h264' && !mvSoftShown;
    var key = shown ? shown.layout + '|' + shown.slots.join() + '|' + labels + '|' + align + '|' + (grid.engine || '') + '|' + waiting : '';
    if (key === mvDrawn) return;
    mvDrawn = key;
    box.innerHTML = '';
    box.classList.toggle('hidden', !key);
    var places = key && mvPlaces(shown.layout), soft = !!key && grid.engine === 'h264';
    if (Player.setGridRect) {
      var a = shown && mvLayouts().area(shown.layout, 1920, 1080, align);
      // H.264: AVPlay shows the big feed alone, in its place; the small ones are drawn there (MvSoftware).
      Player.setGridRect(soft ? mvBigRect(shown.layout) : a && align === 'top' ? [0, 0, 1920, Math.round(a.height)] : null);
    }
    if (soft) MvSoftware.place(places.slice(1));
    if (!key) return placeSubtitles(null);
    var M = 6, R = 16;   // margin from the feed's edge, corner radius (screen pixels)
    // Picture in picture: square corners, and no margin on the screen's edges (the big feed none at all); only
    // where the inset meets the big feed is there a margin.
    var pip = mvHasInset(places), radius = pip ? 0 : R;
    var rects = places.map(function (p) {
      var e = pip ? { l: p.left <= 1, t: p.top <= 1, r: p.left + p.width >= 1919, b: p.top + p.height >= 1079 } : {};
      var l = e.l ? p.left : p.left + M, t = e.t ? p.top : p.top + M;
      var r = e.r ? p.left + p.width : p.left + p.width - M, b = e.b ? p.top + p.height : p.top + p.height - M;
      return { left: l, top: t, width: r - l, height: b - t };
    });
    placeSubtitles(rects);
    if (waiting) {
      rects = rects.slice(0, 1);
      var names = shown.slots.slice(1).map(function (i) { var fd = feedsCtx && feedsCtx.feeds[i]; return fd ? fd.title : ''; });
      box.appendChild(el('div', 'mv-loading', 'Loading ' + names.filter(Boolean).join(', ') + '…'));
    }
    var canvas = el('canvas', 'mv-mask'), ctx = canvas.getContext && canvas.getContext('2d');
    canvas.width = 1920;
    canvas.height = 1080;
    box.appendChild(canvas);
    if (ctx) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, 1920, 1080);
      rects.forEach(function (r) {
        // An inset over an earlier feed gets its black margin back, then its own hole.
        ctx.globalCompositeOperation = 'source-over';
        roundedRect(ctx, r.left - 2 * M, r.top - 2 * M, r.width + 4 * M, r.height + 4 * M, radius && radius + 2 * M);
        ctx.fill();
        ctx.globalCompositeOperation = 'destination-out';
        roundedRect(ctx, r.left, r.top, r.width, r.height, radius);
        ctx.fill();
      });
      ctx.globalCompositeOperation = 'source-over';
    }
    if (!labels) return;
    rects.forEach(function (r, k) {
      var fd = feedsCtx && feedsCtx.feeds[shown.slots[k]];
      if (!fd) return;
      var label = el('div', 'mv-label');
      label.style.left = (r.left + 10) + 'px';
      label.style.top = (r.top + 10) + 'px';
      if (fd.num) label.appendChild(feedNumber(fd));
      label.appendChild(el('span', '', fd.full || fd.title));
      box.appendChild(label);
    });
  }

  /**
   * Where subtitles go in a multiview (`rects`: the feeds on screen; null: one feed, the usual place): at the
   * bottom of the big feed when the layout has one, else across the whole picture, above the player bar when it
   * shows. Picture in picture (an inset over the big feed) keeps the usual place, as with one feed.
   */
  function placeSubtitles(rects) {
    var box = $('subtitle'), inset = !!rects && mvHasInset(rects);
    box.classList.toggle('mv', !!rects && !inset);
    if (!rects || inset) return;
    var areas = rects.map(function (r) { return r.width * r.height; }), most = Math.max.apply(Math, areas);
    var big = areas.filter(function (a) { return a === most; }).length === 1 ? rects[areas.indexOf(most)] : null;
    var t = big || rects.reduce(function (u, r) {
      var left = Math.min(u.left, r.left), top = Math.min(u.top, r.top);
      return { left: left, top: top, width: Math.max(u.left + u.width, r.left + r.width) - left,
        height: Math.max(u.top + u.height, r.top + r.height) - top };
    });
    var cx = t.left + t.width / 2, bottomY = t.top + t.height, half = t.width / 2 - 24;
    var bottom = 1080 - bottomY + 28;
    box.style.setProperty('--sub-x', Math.round(cx) + 'px');
    box.style.setProperty('--sub-width', Math.max(400, Math.round(half * 2)) + 'px');
    box.style.setProperty('--sub-bottom', Math.round(bottom) + 'px');
    box.style.setProperty('--sub-bottom-osd', Math.round(Math.max(bottom, 270)) + 'px');
    box.style.setProperty('--sub-size', Math.round(Math.min(38, Math.max(28, t.width / 36))) + 'px');
  }

  function feedLabel(stream) {
    var grid = stream ? stream.grid : feedsCtx.multiview;
    // What plays: HDR, and 5.1 when the playing stream's audio has more than two channels.
    var ch = stream && Player.stream() === stream ? Player.audioChannels() : null;
    var tags = [stream && stream.hdr ? 'HDR' : '', ch > 2 ? (ch === 6 ? '5.1' : ch === 8 ? '7.1' : 'Surround') : ''].filter(Boolean);
    if (grid) return ['Multiview · ' + (mvHeights(grid.layout) || []).length + ' feeds'].concat(tags).join(' · ');
    var title = feedsCtx.feeds.length > 1 ? feedsCtx.feeds[feedsCtx.index].title : '';
    return [title].concat(tags).filter(Boolean).join(' · ');
  }

  function loadFeed(i, opts) {
    opts = opts || {};
    // The feed's own answer a fallback brought (opts.reuse): for this load only, so no later retry built from opts
    // plays it again (a failing own master was loaded over and over).
    var reuse = opts.reuse || null;
    if (reuse) { opts = Object.assign({}, opts); delete opts.reuse; }
    var ctx = feedsCtx, exits = playerExits, seq = navSeq;
    // A load that outlived its 30 s (playFeed then lets the queued feed play) must neither play nor recover: its late
    // failure once loaded the old feed again over the one the viewer asked for (Codex, 2026-12-02).
    var mine = ++feedLoads;
    function stale() { return mine !== feedLoads; }
    if (!opts.recover) feedsCtx.recoveries = 0;   // the viewer's own request: retries count from here
    var f = feedsCtx.feeds[i], mv = feedsCtx.multiview;
    mvSoftStop();   // an H.264 multiview's small feeds belong to what played
    var playing = screen === 'player' && Player.engineName();
    var from = opts.switching && playing ? { wall: Player.wallClock(Player.position()), at: Date.now(),
      pos: Player.position(), paused: Player.isPaused(), index: feedsCtx.index, stream: Player.stream(), keyAt: lastKeyAt } : null;
    // Playing at LIVE (paused, the viewer keeps the moment). A retry keeps the first attempt's answer: the failed
    // native player it replaces reports position 0.
    var atLive = opts.atLive != null ? !!opts.atLive :
      !!from && !from.paused && Player.isLive() && nearLive(from.pos);
    if (from) from.atLive = atLive;
    switchPause = from ? (opts.switchPaused != null ? opts.switchPaused : from.paused) : null;
    var askedAt = Date.now();
    diagTrail('play.request', { feed: f && f.title, switching: !!from, retry: !!opts.retry,
      startAt: opts.startAt, liveAt: opts.liveAt, fromStart: !!opts.fromStart });
    var trial = uploading() ? dplay('request', { layout: mv ? mv.layout : null, switching: !!from, jump: !!opts.jump,
      recover: !!(opts.recover || opts.retry || opts.retrying), feeds: feedsCtx.feeds.length,
      content: diagContent(), tier: DiagUpload.currentTier() }) : null;
    if (trial) DiagUpload.quiet();
    return ensureSession().then(function (ok) {
      // Gone back meanwhile (renewing the session can take a while).
      if (feedsCtx !== ctx || exits !== playerExits || seq !== navSeq || applyingUpdate) return;
      if (!ok) {
        // Signed out (the device key was refused): stop what plays, and let BACK return to browsing.
        dplay('gaveUp', null, { cancelled: true }, trial);
        if (screen === 'player') stopPlayer();
        return showLogin('Sign in to watch.', snapshot());
      }
      feedsCtx.index = i;   // only now: a failed session check leaves the current feed as it is
      show('player');
      scrub = null;
      $('osd-title').textContent = playerTitle(feedsCtx);
      $('osd-event').textContent = feedsCtx.event;
      $('osd-feed').textContent = feedLabel();
      if (from) {
        if (!opts.retrying) toast(mv ? 'Starting multiview…' : 'Switching to ' + (f.full || f.title) + '…', 2500);
      } else {
        $('spinner').classList.remove('hidden');
        towerHold = true;
        timingState = null;
        renderTower();
      }
      showOsd();
      var stream, answer = null, route = sdrPath();
      return (from || playing ? Promise.resolve() : Player.unload())
        .then(function () {
          if (!mv) {
            // A feed of the combined master playing: switched to in the same player, no request (js/combo.js).
            var cur = Player.stream(), mine = from && !opts.noCombo && comboUsable(cur) ? comboFeed(cur, i) : null;
            if (mine) return comboStream(cur, mine);
            // A fallback from a combined master: the feed's own answer, already had (no second PLAY).
            if (reuse) return Object.assign({}, reuse);
            return F1Api.play(feedsCtx.contentId, f.channelId, { hdr: hdrWanted(true), tm: tmWanted(), langs: f.langs, mainChannel: f.tmChannel,
              cenc: route !== 'avplay:cbcs', cbcs: nativeHdrUsable(), clearHdr: clearHdrUsable() });
          }
          // Multiview: the first feed's offer gives the clock, licence and commentary; the player builds the grid.
          // How it plays (mvEngine) needs the playing offer's HEVC heights: a resumed multiview hasn't read them yet.
          return (mv.engine ? Promise.resolve() : Promise.all([mvReadSource(), mvTmReady()])).then(function () {
            if (!mv.engine) mv.engine = mvEngine(mv.layout) || 'hevc';
            return mvStreams(mv);
          }).then(function (list) {
            // audio: the feed whose commentary and subtitles play (mvSound), audioPos: its place in the layout.
            var lead = mv.slots.indexOf(mvSound(mv)), s = Object.assign({}, list[lead]);
            s.grid = { streams: list, layout: mv.layout, slots: mv.slots.slice(), audio: mv.slots[lead], audioPos: lead, engine: mv.engine };
            if (mvKindFor(mv.engine, s) === 'clear') s.grid.player = gridPlayer();   // Player.choose: Shaka or AVPlay
            return mv.engine === 'tm' ? mvTmPrepare(s, opts, from) : s;
          });
        })
        .then(function (s) {
          stream = s;
          if (!mv && !s.comboSwitch) { answer = plainOffer(s); noteWebOffer(ctx, i, s); if (!reuse) noteOwnOffer(ctx, i, s); }
          // For the diagnostics log: which video and feed this stream is.
          stream.contentId = feedsCtx.contentId;
          stream.channelId = f.channelId;
          stream.feed = f.title;
          // Sound from an onboard: its team radio, not the F1 LIVE commentary F1 also puts on it (Player wantedAudio).
          var soundFeed = s.grid ? feedsCtx.feeds[s.grid.audio] : f;
          stream.onboardSound = !!(soundFeed && soundFeed.onboard);
          diagTrail('play.offer', { streamType: s.streamType, hdr: !!s.hdr, cenc: !!s.cenc, ms: Date.now() - askedAt });
          stream.live = feedsCtx.live;
          stream.multiFeed = feedsCtx.feeds.length > 1;
          stream.capsRoute = route;
          stream.cencAvplay = !!stream.cenc && route === 'avplay:cenc';
          // Encrypted HDR and 4K HDR multiviews (clear too) add the 5.1 commentary where there is one (hdr.js), unless this
          // video's start with it failed or this TV has learned that it doesn't play it ('avplay:ac3').
          if (stream.hdrEncrypted || (stream.grid && stream.hdr)) {
            stream.noSurround = surroundOnAvplay(stream) ? isOff(SURROUND) || Caps.avoided(SURROUND) : isOff(GRID51);
          }
          // Live HDR plays on the official live DASH timeline (the helper swaps in the HLG video).
          var timeline = stream.hdrEncrypted && stream.live ? stream.widevineManifestUrl : stream.url;
          // A start or a switch that loads: the feeds in one master, if built within 2 s (the feed list started the
          // 4K HDR one); otherwise this feed's own master, as before.
          // 4K HDR on Shaka: player_tm (AES-128) or clear HDR (F1's weeks-old replays: the player_tm answer is clear
          // CMAF then, and the usual offer plays). SDR: F1's web answer (clear CMAF HLS) with the feeds visited so far.
          // Encrypted HDR (AVPlay), DRM and older replays switch as before.
          // A combined master plays on Shaka, the way its feeds' kind has there (js/ways.js): F1's Tiledmedia offer or
          // clear 4K HDR (from the Tiledmedia answer), unprotected SDR (the web answers). Only while that way is open:
          // a feed that Shaka failed and AVPlay took over doesn't come back to Shaka through it.
          var kindWay = Ways.preferred(Object.assign({}, stream, { multiFeed: true }));
          var hdrComboable = kindWay === 'shaka:hlsaes' || kindWay === 'shaka:hdr';
          var comboWay = hdrComboable || kindWay === 'shaka:clear' ? kindWay : null;
          var built$ = mv || stream.comboSwitch || opts.noCombo || !comboWanted() || !comboWay || !wayOpen(comboWay) ? null :
            hdrComboable ? comboReady() : webComboable(stream) && stream.multiFeed && feedsCtx === ctx ? webCombo(ctx, i) : null;
          var combo$ = built$ ? Promise.race([built$, new Promise(function (r) { setTimeout(function () { r(null); }, WAIT.comboBuild); })]) : Promise.resolve(null);
          // An instant switch keeps the clock it has: every feed of the master shares it.
          var info$ = stream.comboSwitch && stream.info ? Promise.resolve(stream.info) : F1Api.streamInfo(timeline);
          return Promise.all([info$.then(function (info) { stream.info = info; }, function () {}), combo$.then(function (c) {
            var mine = c ? comboFeed({ combo: { info: c } }, i) : null;
            if (mine) stream.combo = { uri: c.uri, k: mine.k, info: c };
          })]).then(function () {
            // What F1 offered for the main broadcast (the first feed), once per attempt.
            if (trial && !mv && i === 0 && dplay('wantsOffer', trial)) dplay('offered', trial, { offer: diagOffer(stream) });
          });
        })
        .then(function () {
          // Superseded by a newer request, or the viewer left the player while it loaded.
          if (feedsCtx !== ctx || exits !== playerExits || feedsCtx.index !== i || queuedFeed || screen !== 'player' || stale()) return;
          // The way it plays (js/ways.js): what Player.choose runs and Caps learns, once the combined master is known.
          stream.capsPath = wayFor(stream, route, opts.played);
          // No way left for this video (each failed already), or its engine can't play until the app restarts: no
          // player opens (Player.choose would run the stream's default engine); recovery decides what follows.
          if (!stream.capsPath || !engineUp(stream.capsPath)) {
            if (Player.engineOpen('avplay') && Player.engineOpen('shaka')) throw new Error('no way left to play it on this TV');
            throw Object.assign(new Error('restart the app to play it'), { forViewer: true });   // shown on the TV
          }
          // Keys in the variant playlist: not playable here; the catch below falls back to SDR.
          if (stream.capsPath === 'shaka:hdr' && stream.info && stream.info.encrypted) throw new Error('encrypted HDR stream');
          // Live HDR plays natively on the official live timeline (HdrStream.live), or as F1's Tiledmedia HLS on Shaka.
          if (stream.capsPath === 'shaka:hdr' && stream.live) throw new Error('HDR: live needs the native path');
          $('osd-feed').textContent = feedLabel(stream);
          if (from) from.kind = Player.switchKind(stream);
          var start = startPosition(stream.info, opts, from);
          stream.askedStart = start;   // a retry of a start that never played (AVPlay reports 0) asks for it again
          // A live start at LIVE (the stream's own live point, or a switch made at LIVE, which starts where the old feed's
          // live point was: FP2 Qatar 2026, into a player_tm multiview): how far that lies from the end of its range is
          // learned once it plays (playbackProgress: liveGap), and counts as LIVE (nearLive).
          stream.ownLive = (start == null || atLive) && !!(stream.info && stream.info.dynamic);
          // Where the lead decided the start (not a requested moment, a live point or the stream's own edge).
          var leadPlaced = !!from && !from.paused && !atLive && opts.startAt == null && !opts.liveAt && start != null;
          // Live (dynamic) streams on AVPlay can't seek at start-up; instead the local service
          // time-shifts the manifest so the player's own live edge lies at the chosen moment
          // (it starts `delay` before its edge, hence the extra info.delay). Shaka cenc keeps the
          // requested position and seeks the DVR window itself (shaka_SDR, ba4275d).
          var info = stream.info;
          if (start != null && info && info.dynamic && info.epochAtZero > 1e9 && stream.licenseUrl && Ways.engine(stream.capsPath) === 'avplay') {
            var shift = Date.now() / 1000 - (info.epochAtZero + start) - info.delay;
            // A viewer at LIVE stays there: AVPlay's own live point (~33 s behind real time, ~8 s behind the edge) is
            // where the old feed was. Shifting by the lead instead started each switch a segment-rounded 2-9 s later,
            // and live drifted ~1 s further per switch (Las Vegas FP2, 2026-11-20).
            if (shift > 5 && !atLive) stream.startDelay = shift;
            else leadPlaced = false;   // AVPlay's own live point: nothing to learn from it
            start = null;
          }
          // H.264 multiview: AVPlay shows the big feed in its place from the start.
          if (stream.grid && stream.grid.engine === 'h264') Player.setGridRect(mvBigRect(stream.grid.layout));
          dplay('loading', trial, stream);
          if (!from) return comboBound(Player.load(stream, start), stream).then(function () {
            feedsCtx.playing = i;
            // A retry of what the viewer had paused: paused again (it reopened playing; Codex review 2026-12-05).
            if (opts.paused && !stale() && Player.stream() === stream && !Player.isPaused()) Player.togglePause();
          });
          return comboBound(Player.switchTo(stream, start), stream).then(function () {
            feedsCtx.playing = i;
            // An instant switch has no lead to learn from: it plays on from where the player was.
            if (leadPlaced && !stream.comboSwitch) learnSwitchLead(stream, from);
            // Paused or playing as the viewer last chose, also with a key pressed during the switch
            // (AVPlay reopens playing; Shaka carries the pause over).
            var want = switchPause;
            switchPause = null;
            if (want != null && want !== Player.isPaused()) Player.togglePause();
          });
        })
        .then(function () {
          if (stale()) return;
          $('spinner').classList.add('hidden');
          towerHold = false;
          if (Player.stream() === stream) {
            feedsCtx.prepareRetried = false;
            stream.capsPosition = Player.position();
            dplay('loaded', trial, stream, Player.position());
          }
          if (stream && stream.grid && stream.grid.engine === 'h264' && Player.stream() === stream) mvSoftStart(stream);
          Timing.load(feedsCtx.timingMeta, F1Api.state.ascendon, feedsCtx.live);
          if (stream && Player.stream() === stream && typeof Diag !== 'undefined') Diag.playing(stream);
          if (stream && Player.stream() === stream) watchStart(stream, opts);
          if (stream && stream.combo && Player.stream() === stream) comboNeighbours(null, stream.comboSwitch ? 1500 : 5000);
        })
        .catch(function (e) {
          $('spinner').classList.add('hidden');
          towerHold = false;
          // Stopped by the viewer while it loaded (Shaka rejects the interrupted load): no error, and no
          // reason to give up on HDR for this video.
          if (feedsCtx !== ctx || exits !== playerExits || (e && e.message === 'cancelled') || stale()) return;
          diag('play.failed', { error: e, stream: diagStream(stream), switching: !!from, retry: !!opts.retry,
            afterMs: Date.now() - askedAt }, 'error');
          // That trial failed (an engine row only if an engine was asked to load); whether the attempt does follows below.
          dplay('failed', trial, e);
          // A failed switch leaves the previous feed playing: it is still the current one (not
          // feedsCtx.index, which a superseded switch may have moved on).
          if (from && Player.stream() === from.stream) {
            feedsCtx.index = feedsCtx.playing != null ? feedsCtx.playing : from.index;
            $('osd-feed').textContent = feedLabel(from.stream);
          }
          recover({ phase: 'load', stream: stream, error: e, opts: opts, from: from, index: i, multiview: mv, trial: trial,
            answer: answer, unclear: !!(stream && stream.unclearCause) || backRecently() });
        });
    }, function (e) {
      // The session could not be checked (no network): say so instead of doing nothing.
      if (feedsCtx === ctx && exits === playerExits && seq === navSeq) {
        dplay('gaveUp', { diag: { code: 'NETWORK_ERROR', platform: null } }, null, trial);
        toast('Could not reach F1 TV. Check the TV\'s internet connection.', 8000);
      }
      diag('play.session-check-failed', { error: e });
    });
  }

  /**
   * Options for loading a feed again after a failed load: at the moment the viewer was at when a switch failed
   * (`from`, paused as they were), or at the one the failed load asked for (`opts`).
   */
  /** Options for one of the app's own retries or fallbacks: part of the same attempt for the diagnostics upload. */
  function recovering(o) { o.recover = true; return o; }

  /** The kind of video, from F1's content subtype (live only once it actually plays live). */
  function diagContent() {
    var sub = String(feedsCtx.subtype || '').trim().toUpperCase();
    if (sub === 'LIVE' || (sub === 'LIVE_EVENT' && feedsCtx.live)) return 'live';
    if (sub === 'REPLAY') return 'replay';
    if (sub === 'HIGHLIGHT' || sub === 'HIGHLIGHTS') return 'highlights';
    if (!sub) return feedsCtx.live ? 'live' : 'unknown';
    return 'other';
  }

  /**
   * What F1 offered for this video (the diagnostics upload's offer): each request's answer family, the video chosen,
   * its highest resolution and whether it has HEVC (from the manifest already read), and whether multiview could
   * play here, worked out from that same manifest (no extra request).
   */
  function diagOffer(stream) {
    try { return offerOf(stream); } catch (e) { return null; }   // a diagnostics slip must never fail playback
  }

  function offerOf(stream) {
    var o = stream.offers || {}, fam = ['not_asked', 'no_answer', 'hls', 'dash', 'wv_dash', 'wv_cenc_dash', 'hdr_hls', 'hdr_cmaffp_hls', 'other'];
    var pick = function (v) { return fam.indexOf(v) >= 0 ? v : 'not_asked'; };
    var out = { web: pick(o.web), hdr: pick(o.hdr), cenc: pick(o.cenc), multiview: 'unknown' };
    if (o.chosen === 'web' || o.chosen === 'hdr' || o.chosen === 'cenc') out.chosen = o.chosen;
    // Live HDR's info is the SDR live timeline's (the helper swaps in the HDR video): no facts about the HDR video there.
    var offer = !(stream.hdrEncrypted && stream.live) && stream.info && stream.info.offer;
    var video = offer ? (offer.kind === 'hls' ? offer.variants : offer.video) : null;
    if (video && video.length) {
      var heights = [], codecs = true, hevc = false;
      video.forEach(function (v) {
        var h = /x(\d+)$/.exec(v.res || '');
        if (h && +h[1] > 0) heights.push(+h[1]);
        if (!v.codecs) codecs = false;
        if (/\b(hvc1|hev1)\./.test(v.codecs || '')) hevc = true;
      });
      if (heights.length) out.max_height = Math.min(8192, Math.max.apply(null, heights));
      if (hevc || codecs) out.hevc = hevc;
      out.multiview = mvPossible(stream, offer);
    }
    return out;
  }

  /** Whether some multiview layout could play this video on this TV: 'hevc', 'h264', 'none' or 'unknown'. */
  function mvPossible(stream, offer) {
    if (!mvLayouts() || feedsCtx.feeds.length < 2) return 'none';
    if (stream.hdrEncrypted && feedsCtx.live) return 'unknown';   // live multiview: decided on the HDR offer's own grid
    if (!mvKind(stream)) return 'none';
    if (offer.kind !== 'hls') return 'unknown';
    var range = stream.hdr ? 'HLG' : null, heights = [], unread = false;
    offer.variants.forEach(function (v) {
      var h = /x(\d+)$/.exec(v.res || '');
      if (!h || !v.codecs) unread = true;
      var isRange = range ? v.range === range : !v.range || v.range === 'SDR';
      if (h && /\b(hvc1|hev1)\./.test(v.codecs || '') && isRange && heights.indexOf(+h[1]) < 0) heights.push(+h[1]);
    });
    // Without codecs or sizes the playlist doesn't say: unknown rather than a definite no.
    if (!heights.length && unread) return 'unknown';
    var engines = mvLayouts().order.map(function (layout) { return mvEngineFor(layout, { hdr: !!stream.hdr, heights: heights }, stream); });
    return engines.indexOf('hevc') >= 0 ? 'hevc' : engines.indexOf('h264') >= 0 ? 'h264' : 'none';
  }

  /** A combined master's load (not an instant switch) that doesn't settle in time fails: the feed's own master then. */
  function comboBound(loading, stream) {
    if (!stream || !stream.combo || stream.comboSwitch) return loading;
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        var e = new Error('COMBO: the combined master did not load in ' + WAIT.comboLoad / 1000 + ' s');
        e.code = 'COMBO_LOAD';
        reject(e);
      }, WAIT.comboLoad);
      loading.then(function (x) { clearTimeout(timer); resolve(x); }, function (e) { clearTimeout(timer); reject(e); });
    });
  }

  /**
   * Retry once if playback hasn't started after 15 s; an HDR stream gets 25 s, since its first
   * segments have taken ~20 s when the CDN had to fetch them, and its retry falls back to SDR.
   * Playing takes a position that moved and, where the engine counts them (Shaka), decoded frames: Shaka's first
   * load of a 2024 TS replay after AVPlay jumped from 0 to 2.13 s and stayed there without a picture (0 frames, stuck
   * seeking; TV, 2026-11-19). AVPlay reports no position until it plays, so there the position is enough.
   */
  function watchStart(stream, opts, wait) {
    var from = Player.position(), frames = Player.decodedFrames(), ctx = feedsCtx, armed = Date.now(), errors = Failure.uncaught();
    var budget = stream.hdr ? WAIT.startHdr : WAIT.start;
    setTimeout(function () {
      // A newer load or another video has taken over; it has its own watch.
      if (feedsCtx !== ctx || loadingFeed) return;
      if (screen !== 'player' || Player.stream() !== stream || stream.retried) return;
      // Paused by the viewer (not the element's own pause while a frozen start loads again, which must still be watched).
      if (Player.isViewerPaused()) return;
      // Moved either way (the viewer may have jumped back), with pictures decoded meanwhile: it plays.
      if (Math.abs(Player.position() - from) > 0.5 && decodedSince(frames) !== 0) return;
      // The player loaded a frozen start again meanwhile (player.js reloadIfFrozen): that load gets the usual time from
      // when it began (at least 5 s more), once, before the start counts as failed.
      if (!stream.reloadWatched && Player.reloadedSince(armed)) {
        stream.reloadWatched = true;
        return watchStart(stream, opts, Math.max(5000, Player.reloadedAt() + budget - Date.now()));
      }
      diag('play.no-start', { stream: diagStream(stream), waitedMs: wait || budget, position: from, retry: !!opts.retry });
      // On Shaka, nothing buffered means no data arrived (the network or the CDN): that says nothing about the way.
      // Data without a picture does (the first-HDR freeze, a decoder that refuses). AVPlay doesn't tell: it counts.
      var noData = Player.engineName() === 'shaka' && Player.bufferedEnd() - Player.position() < 1;
      // An exception of the app's own meanwhile: the start may have failed on our code, not on the way.
      var bug = Failure.uncaught() > errors;
      recover({ phase: 'start', stream: stream, opts: opts, index: feedsCtx.index, multiview: feedsCtx.multiview,
        cause: noData || stream.unclearCause || Failure.cause(null, null, '') === 'transient' ? 'transient' : bug ? 'bug' : 'way' });
    }, wait || budget);
  }

  /**
   * After a failed attempt, the same for every stream and every moment it can fail (phase 'load': the load failed,
   * 'start': it never started playing, 'play': it failed while playing): what failed is held against it (noteFailure),
   * then the same feed plays the next way at the same moment (retryFrom), or, with no way left, the viewer is told.
   * The next way is whatever the request then picks: everything that failed for this video is off (feedsCtx.off).
   *   c: { phase, stream (missing when the offer request failed), error, or known (the engine's { code, platform }) and
   *        message, or cause; unclear (a network error seen while it loaded); opts (the failed load's), from (its
   *        switch snapshot), index (its feed), multiview (the one it played), trial (diagnostics), answer (this load's
   *        own offer: a combined master's fallback plays it without a second request) }
   */
  var RECOVERIES = 6;
  function recover(c) {
    var stream = c.stream, opts = c.opts || {}, from = c.from || null, i = c.index;
    var cause = c.cause || failureCause(c.error, c.known || (c.error ? Player.errorInfo(c.error) : null), c.message);
    if (cause === 'cancelled') return;
    if (c.unclear && (cause === 'way' || cause === 'unsure')) cause = 'transient';
    var mv = c.multiview, mvOn = !!(mv && feedsCtx.multiview === mv);
    if (stream) stream.failed = true;   // gone: never the "old feed" a later switch goes on from (oldFeedPlays)
    var oldPlays = oldFeedPlays(from);
    var what = String((c.error && (c.error.message || c.error)) || c.message || '');
    // On the TV only what was written for the viewer (F1's own refusal, the request limit: api.js forViewer); the
    // technical cause goes to the diagnostics (play.fallback here, the upload's error fields), never on screen.
    var told = c.error && c.error.forViewer ? ': ' + String(c.error.message) : '';
    var final = function (yes) {
      if (c.phase === 'start') dplay('failed', null, null, { noProgress: true, final: yes });
      else if (c.phase === 'play') dplay('failed', null, c.known ? { diag: c.known } : null, { runtime: true, final: yes });
      if (yes) dplay('gaveUp', c.error, null, c.trial);
    };
    // F1: this session hasn't started yet.
    if (cause === 'notStarted' && feedsCtx.playing == null) {
      dplay('gaveUp', c.error, { cancelled: true }, c.trial);
      stopPlayer();
      return toast(feedsCtx.title + (feedsCtx.start ? ' starts ' + when(feedsCtx.start) + '.' : ' hasn\'t started yet.'), 8000);
    }
    // AVPlay's preparation hung: one more try opens over it (as BACK and trying again did, Mexico 2026). Another hang, or
    // a player that won't open again, leaves AVPlay stuck until the app restarts: its ways are closed (wayOpen), and what
    // played last is saved (saveWatching), so it comes back at that moment.
    var stuckNow = false;
    if (cause === 'stuck') {
      if ((c.error && c.error.code === 'PLAYER_STUCK') || feedsCtx.prepareRetried) { stuckNow = true; Player.engineLost('avplay'); }
      feedsCtx.prepareRetried = true;
    }
    // A multiview that failed before a player had it (its offers, player_tm's preparation): no way to hold it against;
    // its kind is off for this video, unless the cause was transient (then one more try, as for a way).
    var blamed;
    if (mvOn && (!stream || !stream.grid || !stream.capsPath)) {
      var kind = stream && stream.grid ? mvKindFor(stream.grid.engine, stream) : mvKindFor(mv.engine, Player.stream());
      feedsCtx.again = feedsCtx.again || {};
      if ((cause === 'transient' || cause === 'unsure' || (cause === 'stuck' && !stuckNow)) && !feedsCtx.again['mv:' + kind]) {
        feedsCtx.again['mv:' + kind] = true;
        blamed = 'again';
      } else { mvKindOff(kind); blamed = kind; }
    } else blamed = noteFailure(stream, cause);
    // What follows: 'retry' (this feed, the next way, or the same once more), 'alone' (a multiview's big feed),
    // 'stay' (a failed switch: the old feed plays on), 'back' (a failed switch whose old feed native preparation
    // replaced: that feed again, at the moment), 'stop' (nothing left).
    var same = blamed === 'again' || blamed === SURROUND || blamed === GRID51 || blamed === 'combo';
    var next = mvOn ? (same || mvAgain() ? 'retry' : oldPlays ? 'stay' : 'alone') :
      same || (blamed && hasNextWay(stream)) ? 'retry' : oldPlays ? 'stay' : 'stop';
    // However F1 answers, retries end: after RECOVERIES in a row without anything playing, the viewer is told.
    feedsCtx.recoveries = (feedsCtx.recoveries || 0) + 1;
    if (next !== 'stop' && next !== 'stay' && feedsCtx.recoveries > RECOVERIES) next = oldPlays ? 'stay' : mvOn ? 'alone' : 'stop';
    if (next === 'alone' && feedsCtx.recoveries > RECOVERIES + 1) next = 'stop';
    if (next === 'stop' && from && from.index != null && from.index !== i && from.stream && !from.stream.failed &&
        feedsCtx.recoveries <= RECOVERIES) next = 'back';
    diag('play.fallback', { phase: c.phase, cause: cause, blamed: blamed || null, to: next, why: what.slice(0, 120) });
    final(next === 'stop' || next === 'stay' || next === 'back');
    var verb = c.phase === 'play' ? ' stopped' : ' didn\'t start';
    // Told only when the viewer saw something go wrong: playback that stopped, a start that showed nothing for 15-25 s,
    // a hung preparation (20-30 s). A load that fails at once is retried quietly: "Switching to…" (or the spinner) is up,
    // and during a switch the old feed plays on.
    var noticed = c.phase !== 'load' || cause === 'stuck';
    if (next === 'stop' || next === 'stay') {
      if (mvOn) feedsCtx.multiview = null;
      if (stuckNow && !mvOn) return toast(RESTART_STUCK, 20000);
      if (mvOn) return toast('Multiview didn\'t work' + (told || '.'), 8000);
      return toast(c.phase === 'start' ? 'The video didn\'t start.' : 'Could not play' + (told || '.'), 8000);
    }
    if (next === 'back') {
      if (mvOn) feedsCtx.multiview = null;
      var gone = feedsCtx.feeds[i];
      toast((mvOn ? 'Multiview didn\'t work' : 'Could not play ' + (gone ? gone.full || gone.title : 'that feed')) + (told || '.'), 8000);
      // The switch gave up (above); playing the old feed again is an attempt of its own for the diagnostics.
      var back = retryFrom('load', null, {}, from);
      delete back.recover; delete back.retry;
      back.played = from.stream && from.stream.capsPath;   // the way it played on, though the switch failed on it too
      if (!queuedFeed && screen === 'player') playFeed(from.index, back);
      return;
    }
    if (next === 'alone') {
      feedsCtx.multiview = null;
      toast(stuckNow ? 'Multiview didn\'t start: the TV\'s video player is stuck. Playing one feed (restart the app for multiview).' :
        'Multiview didn\'t work' + (told || '.'), stuckNow ? 10000 : 8000);
    } else if (noticed) toast((mvOn ? 'Multiview' : 'The video') + verb + ', trying again…', 4000);
    var again = retryFrom(c.phase, stream, opts, from);
    again.retrying = true;   // the message above stays (no "Switching to…")
    if (blamed === 'combo') {
      // The feed's own master, already had (no second PLAY); the usual switches for the rest of this video.
      again.noCombo = true;
      var kept = c.answer || ownAnswer(feedsCtx, i);
      if (kept) again.reuse = kept;
    }
    if (!queuedFeed && screen === 'player') playFeed(i, again);
  }

  /** Whether a failed switch's old feed still plays: Shaka switches beside it; a stream that failed doesn't count. */
  function oldFeedPlays(from) {
    var s = from && from.stream;
    return !!(s && !s.failed && Player.stream() === s && Player.engineName());
  }

  /**
   * Where a retry starts, the same for every failure, paused as the viewer last chose:
   *  - after a failed start or playback, the moment the stream reached, by the wall clock (every package of a video
   *    shares it, live too), by its position where there is none; at LIVE, LIVE;
   *  - else the moment the failed load asked for, if it named one;
   *  - else, for a failed switch, from its old feed: while that plays, as any switch (loadFeed: its moment and the
   *    switch lead); when native preparation replaced it, the moment it would be at now, with the lead;
   *  - else where the failed load started (its askedStart: a resume position, say), by the clock where it has one.
   * Only a failed load retries as a switch; after a start or playback failure it is a fresh load.
   */
  function retryFrom(phase, stream, opts, from) {
    var o = { recover: true, retry: true };
    if (phase === 'load' && opts.switching) o.switching = true;
    var pause = switchPause != null ? switchPause : from ? from.paused : null;
    // A failure while it played: the viewer's own pause at that moment (not the element's, which a failure may stop).
    if (pause == null && phase !== 'load' && stream && Player.stream() === stream && Player.engineName()) pause = Player.isViewerPaused();
    if (pause == null && opts.paused) pause = true;   // a retry of a paused retry that failed while loading
    if (pause != null && o.switching) o.switchPaused = pause;
    else if (pause) o.paused = true;   // a fresh load opens playing: paused again once it has loaded
    var pos = phase !== 'load' && stream && Player.stream() === stream ? Player.position() : 0;
    if (pos > 0) {
      // At LIVE, playing: LIVE again. Paused there, the moment it is paused at (the edge moves on meanwhile).
      if (Player.isLive() && !Player.isPaused() && nearLive(pos)) { o.atLive = true; return o; }
      var wall = Player.wallClock(pos);
      if (wall) { o.liveAt = wall; if (!Player.isLive()) o.fallbackAt = pos; }
      else if (!Player.isLive()) o.startAt = pos;
      return o;   // live without a clock: its live point
    }
    var named = false;
    ['startAt', 'liveAt', 'fallbackAt', 'fromStart', 'atLive'].forEach(function (k) { if (opts[k] != null) { o[k] = opts[k]; named = true; } });
    if (named) return o;
    if (oldFeedPlays(from)) return o;
    if (from) {
      if (from.atLive) { o.atLive = true; return o; }
      var ahead = from.paused ? 0 : (Date.now() - from.at) / 1000 + leadOf(from);
      if (from.wall) o.liveAt = from.wall + ahead; else o.startAt = from.pos + ahead;
      return o;
    }
    var asked = stream && stream.askedStart;
    if (asked > 0) {
      var at = Player.wallClock(asked, stream.info);
      if (at) { o.liveAt = at; o.fallbackAt = asked; } else o.startAt = asked;
    }
    return o;
  }

  /**
   * Frames decoded since an earlier Player.decodedFrames() count, or null when either is unknown. A reload in
   * between (Shaka's frozen-start reload, a new MediaSource) restarts the count.
   */
  function decodedSince(before) {
    var now = Player.decodedFrames();
    if (now == null || before == null) return null;
    return now >= before ? now - before : now;
  }

  // Seconds a feed switch takes; the new feed starts this far ahead so it lines up. Learned per switch, apart for the
  // two ways a switch plays (Player.switchKind): beside the playing feed ('swap'), or after it stopped ('reopen').
  var switchLeads = { swap: 3, reopen: 3 };
  function leadOf(from) { return switchLeads[(from && from.kind) || 'swap'] || 3; }

  /**
   * A few seconds into a switched feed, compares the moment it shows with the moment the old feed would show now,
   * and corrects the lead by that. The time switchTo takes is not it: Shaka's picture starts moving ~1-2 s after
   * the load resolves, and from a keyframe ~0.7 s before the target, so live viewers drifted 1-3 s further from
   * the edge with every switch (Las Vegas FP1, 2026-11-20).
   */
  function learnSwitchLead(stream, from) {
    var loaded = Player.position();
    setTimeout(function () {
      // Not after the viewer's own keys since the switch began (a pause, a seek): that is no switch error.
      if (Player.stream() !== stream || lastKeyAt !== from.keyAt || Player.isPaused() || scrub || switchPause != null) return;
      var elapsed = (Date.now() - from.at) / 1000, now = Player.position(), err;
      // Not a picture that hasn't moved since the load (a frozen start the start watch will retry).
      if (!(now > loaded + 0.2) || Player.decodedFrames() === 0) return;
      if (from.wall) {
        var wall = Player.wallClock(now);
        if (wall == null) return;
        err = from.wall + elapsed - wall;
      } else if (!(stream.info && stream.info.dynamic) && from.pos > 0) {
        err = from.pos + elapsed - now;   // replays without a clock share one timeline
      } else return;
      var kind = from.kind || 'swap', was = leadOf(from);
      // Further off than a switch can be: the viewer seeked or it stalled meanwhile.
      if (Math.abs(err) <= 6) switchLeads[kind] = Math.max(0.5, Math.min(12, was + 0.75 * err));
      diag('play.switch_lead', { engine: Player.engineName(), kind: kind, feed: stream.feed, err: +err.toFixed(2),
        was: +was.toFixed(2), lead: +leadOf(from).toFixed(2), skipped: Math.abs(err) > 6 });
    }, 6000);
  }

  function startPosition(info, opts, from) {
    if (opts.startAt != null) return opts.startAt;
    if (opts.atLive && !opts.liveAt) return null;   // a retry of a switch made at LIVE
    if (opts.liveAt) {
      var at = Player.positionAt(opts.liveAt, info);
      // A moment from before this stream began (a next part that starts later) plays from its start;
      // one at or past its end, at live.
      if (at != null && info) at = Math.max(at, info.windowStart + (info.dynamic ? 15 : 0));
      if (at != null && (!info || at < info.windowEnd)) return at;
      // A replay whose clock can't place the moment: the position it had (replays share a timeline).
      if (opts.fallbackAt > 0 && !(info && info.dynamic)) return opts.fallbackAt;
    }
    if (from) {
      var ahead = from.paused ? 0 : (Date.now() - from.at) / 1000 + leadOf(from);
      var p = from.wall ? Player.positionAt(from.wall + ahead, info) : null;
      if (p != null && p >= info.windowStart && p <= info.windowEnd) return p;
      // No clock to line the feeds up (or no manifest facts): replays share a timeline, so the same position.
      if (p == null && !(info && info.dynamic) && !feedsCtx.live && from.pos > 0) return from.pos + ahead;
    }
    // A little after the window start: the player's own DVR window begins a few seconds later.
    if (opts.fromStart && info && info.dynamic) return info.windowStart + 15;
    return null;
  }

  var osdShown = false;   // the bar is up (the paused pill shows only without it)

  function showOsd() {
    var was = osdShown;
    osdShown = true;
    $('paused-pill').classList.add('hidden');
    $('osd').classList.remove('hidden');
    $('screen-player').classList.add('osd-visible');
    clearTimeout(osdTimer);
    osdTimer = setTimeout(osdTimeout, 4000);
    if (!was && screen === 'player') drawOsd();   // up to date the moment it appears, not at the next tick
  }

  /**
   * The bar hides 4 s after the last key. A jump preview or the highlighted LIVE button stays 5 s
   * after the last key and is then dropped unconfirmed; a jump in progress keeps the bar up.
   */
  function osdTimeout() {
    if (pending) return showOsd();
    var idle = Date.now() - lastKeyAt;
    if ((scrub || liveFocus) && idle < 5000) { osdTimer = setTimeout(osdTimeout, 5000 - idle); return; }
    if (scrub) scrubCancel();
    liveFocus = false;
    hideOsd();
  }

  // The live player itself runs ~25-50 s behind real time; within this margin counts as live.
  var LIVE_GAP_MAX = 30;   // a live point further back than this from the range's end is a viewer behind (nearLive)
  var LIVE_MARGIN = 12;   // live plays ~29 s behind real time: 4 s behind the edge (wall clock minus the 25 s delay)
  /** A live position "at LIVE": within LIVE_MARGIN of the window's end (`r`: the range, the player's by default). */
  /** At LIVE: within LIVE_MARGIN of the live end, or of the stream's own live point where that lies further back (liveGap). */
  function nearLive(pos, r) {
    var s = Player.stream(), gap = s && s.liveGap > 0 ? s.liveGap + 4 : 0;
    return (r || Player.range()).end - pos < Math.max(LIVE_MARGIN, gap);
  }

  /** Label for a position: offset or behind-live time, plus the real clock time when known. */
  function posLabel(pos, r, live) {
    var wall = Player.wallClock(pos);
    var main;
    if (live) main = nearLive(pos, r) ? 'LIVE' : '−' + fmtTime(r.end - pos);
    else main = fmtTime(pos - r.start);
    return { main: main, clock: wall ? hhmmss(wall * 1000) : '' };
  }

  function updateOsd() {
    mvFrames();
    if (screen !== 'player') return;
    updatePausedPill();
    if (!loadingFeed) playbackProgress();
    if (!loadingFeed && !pending && uploading()) dplay('tick', Player.position(), Player.isPaused(), !!document.hidden);
    // The bar's text, marks and hints only while it shows (showOsd draws it at once): hidden, this ran twice a second
    // through a whole race, track lists and all (Codex review 2026-12-05).
    if (osdShown) drawOsd();
  }

  function drawOsd() {
    var pos = Player.position();
    var r = Player.range();
    // While a stream (re)loads it has no position yet.
    if (loadingFeed || (Player.isLive() && pos < r.start - 3600)) {
      $('osd-pos').textContent = 'Loading…';
      $('osd-dur').textContent = '';
      $('osd-live').classList.add('hidden');
      // A video that hasn't played yet starts with an empty bar (not where the previous video was); a feed switch keeps
      // its place: the same moment of the same video.
      if (!feedsCtx || feedsCtx.playing == null) {
        $('osd-progress').style.width = '0%';
        $('osd-buffer').style.width = '0%';
        $('osd-thumb').style.left = '0%';
      }
      $('osd-preview').classList.add('hidden');
      renderMarkers(null);
      return;
    }
    var live = Player.isLive();
    var span = Math.max(1, r.end - r.start);
    var share = function (p) { return Math.max(0, Math.min(100, 100 * (p - r.start) / span)); };
    var pct = function (p) { return share(p) + '%'; };
    renderMarkers(r);
    $('osd-progress').style.width = pct(pos);
    $('osd-buffer').style.width = pct(Player.bufferedEnd());
    $('osd-thumb').style.left = pct(pos);
    var behind = live && !nearLive(pos, r);
    $('osd-live').classList.toggle('hidden', !live);
    $('osd-live').classList.toggle('behind', behind);
    $('osd-live').classList.toggle('focused', liveFocus);
    $('osd-live').textContent = behind ? 'Watch live' : 'Live';
    var cur = posLabel(pos, r, live);
    // Replays: the time into the video first, mirroring the duration on the right; then the time of day.
    $('osd-pos').textContent = live ? (cur.clock || cur.main) : cur.main + (cur.clock ? '  ·  ' + cur.clock : '');
    $('osd-dur').textContent = live ? (behind ? cur.main + ' behind live' : '') : fmtTime(span);

    var info = Timing.label(timingState);
    $('osd-feed').textContent = [feedsCtx ? feedLabel(Player.stream()) : '', info].filter(Boolean).join('  ·  ');

    var marker = $('osd-marker'), bubble = $('osd-bubble'), preview = $('osd-preview'), hint = $('osd-hint');
    var shown = scrub || pending;
    if (shown) {
      var lbl = posLabel(shown.pos, r, live), at = share(shown.pos), from = share(pos);
      marker.style.left = at + '%';
      // The stretch the jump covers, from the playhead to the chosen moment.
      preview.style.left = Math.min(at, from) + '%';
      preview.style.width = Math.abs(at - from) + '%';
      preview.classList.remove('hidden');
      bubble.innerHTML = '';
      bubble.appendChild(el('div', 'bubble-main', lbl.main));   // first: the time the jump goes to
      if (shown.info) bubble.appendChild(el('div', 'bubble-info' + flagClass(shown.info), shown.info));
      if (lbl.clock) bubble.appendChild(el('div', 'bubble-clock', lbl.clock));
      marker.classList.remove('hidden');
      bubble.classList.remove('hidden');
      bubble.style.left = bubbleLeft(at) + '%';   // once filled and shown: it is kept whole by its width
      setHints(hint, scrub ? [['OK', 'Jump'], ['lr', 'Adjust'], ['back', 'Cancel']] : 'Jumping…');
    } else {
      marker.classList.add('hidden');
      bubble.classList.add('hidden');
      preview.classList.add('hidden');
      setHints(hint, liveFocus ? [['OK', 'Watch live'], ['left', 'Back']]
        : [['lr', 'Seek'], ['OK', Player.isPaused() ? 'Play' : 'Pause'], optionsHint(), ['back', 'Exit']]);
    }
  }

  /**
   * The seek bar's marks (Settings timelineMarkers, Timing.markers): white ticks where sessions start (lights out,
   * Q1-Q3), and for 'all' also bands for safety cars, VSCs and red flags (at least 0.4 % wide, so short ones show).
   * Placed on the picture's clock with the lags the tower uses. Redrawn only when they change. r: the player's range,
   * or null to clear.
   */
  var markersHtml = '';
  function renderMarkers(r) {
    var mode = markerMode(), html = '';
    var m = r && mode !== 'off' && Timing.markers ? Timing.markers() : null, info = m && Player.stream() && Player.stream().info;
    if (m && info && Player.positionAt) {
      var span = Math.max(1, r.end - r.start);
      var at = function (utc, lag) {
        var p = Player.positionAt(utc / 1000 + lag, info);
        return p == null ? null : 100 * (p - r.start) / span;
      };
      (m.starts || []).forEach(function (s) {
        var x = at(s.t, CLOCK_LAG);
        if (x != null && x >= 0 && x <= 100) html += '<div class="osd-mark mark-start" style="left:' + x.toFixed(2) + '%"></div>';
      });
      if (mode === 'all') (m.events || []).forEach(function (ev) {
        var from = at(ev.from, TIMING_LAG), to = ev.to != null ? at(ev.to, TIMING_LAG) : 100;
        if (from == null || to == null || to < 0 || from > 100) return;
        from = Math.max(0, from);
        var w = Math.max(0.4, Math.min(100, to) - from);
        html += '<div class="osd-mark mark-' + ev.kind + '" style="left:' + from.toFixed(2) + '%;width:' + w.toFixed(2) + '%"></div>';
      });
    }
    if (html === markersHtml) return;
    markersHtml = html;
    $('osd-markers').innerHTML = html;
  }

  /**
   * Paused with the bar hidden (and nothing over the picture): a quiet pill with the lap or the time, so a still
   * picture never looks stuck.
   */
  var pausedHtml = null;
  function updatePausedPill() {
    var on = !!Player.engineName() && Player.isPaused() && !osdShown && !panel && !loadingFeed && !upNext && !dialog && !pending;
    var pill = $('paused-pill');
    pill.classList.toggle('hidden', !on);
    if (!on) return;
    var r = Player.range(), pos = Player.position(), info = Timing.label(timingState);
    // The lap or qualifying part (without a flag); else the time into the video, or behind live.
    var session = info.split(' · ').filter(function (part) { return !/flag|safety|vsc/i.test(part); }).join(' · ');
    var where = /^(Lap|Q|SQ|FP)/.test(session) ? session : Player.isLive() ? posLabel(pos, r, true).main : fmtTime(pos - r.start);
    var html = iconSvg('pause') + '<span class="paused-word">Paused</span>' + (where ? '<span class="paused-info">' + esc(where) + '</span>' : '');
    if (html === pausedHtml) return;
    pausedHtml = html;
    pill.innerHTML = html;
  }

  /**
   * Where the jump preview stands, in % of the bar: over the chosen moment, but kept whole on the bar (it is
   * centred on its left), so it never runs off the screen or under the tower beside the bar.
   */
  function bubbleLeft(at) {
    var bar = document.querySelector('.osd-track'), bubble = $('osd-bubble');
    var w = bar && bar.clientWidth, half = bubble.offsetWidth / 2;
    if (w > 0 && half > 0 && half * 2 < w) {
      var lo = 100 * (half + 8) / w;
      return Math.max(lo, Math.min(100 - lo, at));
    }
    return Math.max(10, Math.min(90, at));
  }

  /** The bubble's lap/flag line coloured by the flag it names. */
  function flagClass(info) {
    if (/red flag/i.test(info)) return ' flag-red';
    if (/safety car|\bvsc\b|\bsc\b/i.test(info)) return ' flag-sc';
    if (/yellow/i.test(info)) return ' flag-yellow';
    return '';
  }

  var SCRUB_STEPS = [10, 10, 15, 30, 30, 60, 60, 120];

  function scrubMove(dir, big) {
    var now = Date.now();
    if (!scrub) scrub = { pos: pending ? pending.pos : Player.position(), n: -1, last: 0, dir: dir };
    // Steps grow while pressing quickly in one direction; turning around starts small again.
    if (scrub.dir !== dir) scrub.n = -1;
    scrub.dir = dir;
    scrub.n = now - scrub.last < 600 ? Math.min(scrub.n + 1, SCRUB_STEPS.length - 1) : 0;
    scrub.last = now;
    var r = Player.range(), g = Player.seekGrid();
    var step = big ? 60 : SCRUB_STEPS[scrub.n], next = scrub.pos + dir * step;
    // Long-segment replays move on their segment grid, where seeks play in ~3 s (see Player.seekGrid).
    if (g) {
      step = Math.max(g.size, Math.round(step / g.size) * g.size);
      var k = (scrub.pos - g.origin) / g.size;
      next = g.origin + g.size * (dir > 0 ? Math.floor(k + 1e-6) : Math.ceil(k - 1e-6)) + dir * step;
    }
    scrub.pos = Math.max(r.start, Math.min(r.end - 1, next));
    scrub.atEnd = dir > 0 && next >= r.end - 1;
    var wall = Player.wallClock(scrub.pos), target = scrub.pos, s = scrub;
    if (wall) timingAt(wall).then(function (st) {
      if (scrub === s && s.pos === target) { s.info = Timing.label(st, true); updateOsd(); }
    });
    showOsd();
    updateOsd();
  }

  /**
   * ▶ can't move on in a live stream: the seek preview already stopped at the end, or (not seeking) the picture is at
   * live. The next ▶ goes over to the live button beside the bar (▼ reaches it too).
   */
  function atBarEnd() {
    if (!Player.isLive()) return false;
    if (scrub) return !!scrub.atEnd;
    return !pending && nearLive(Player.position());
  }

  /** Keep the seek preview visible until playback reaches it; delay the spinner to avoid flashes. */
  function scrubCommit() {
    if (!scrub) return;
    var p = scrub.pos;
    // Live streams on AVPlay are reopened at the chosen moment instead (time-shifted by the
    // service, see playFeed): that plays in ~3 s, a seek within the live window in ~5 s.
    if (Player.isLive() && Player.engineName() === 'avplay') {
      scrub = null;
      // Only a jump forward can land "at live"; a jump back from live is a real rewind.
      var back = p < Player.position() - 3;
      var toLive = !back && nearLive(p);
      if (toLive && nearLive(Player.position())) return updateOsd(); // already live: nothing to do
      return goLive(toLive ? null : Player.wallClock(p));
    }
    pending = { pos: p, info: scrub.info, since: Date.now() };
    scrub = null;
    if (Player.stream()) Player.stream().ownLive = false;   // moved by the viewer: not its own live point to learn
    var mine = pending;
    setTimeout(function () { if (pending === mine) $('spinner').classList.remove('hidden'); }, 450);
    Player.seekTo(p);
    showOsd();
    updateOsd();
  }

  /** Reopens the current live feed at live, or (wall = unix seconds) time-shifted to that moment. */
  function goLive(wall) {
    closePanel();
    playFeed(feedsCtx.index, wall ? { liveAt: wall, jump: true } : { jump: true });
  }

  function behindLive() {
    if (!Player.isLive()) return 0;
    return Math.max(0, Player.range().end - Player.position());
  }

  /** Clears the pending jump once playback runs near its destination (or gives up after 10 s). */
  function checkPending() {
    if (!pending) return;
    var pos = Player.position();
    // Playing, it has arrived once it moves on from there; paused, once it is there.
    var arrived = Math.abs(pos - pending.pos) < 4 && Date.now() - pending.since > 150 &&
      pending.lastPos != null && (pos > pending.lastPos || Player.isPaused());
    pending.lastPos = pos;
    if (arrived || Date.now() - pending.since > 10000) {
      pending = null;
      $('spinner').classList.add('hidden');
      updateOsd();
    }
  }

  function scrubCancel() {
    scrub = null;
    updateOsd();
  }

  function saveProgress() {
    // Not mid-switch: the position would be the other feed's. Any feed (a replay's feeds share one timeline, and
    // "Continue watching?" is asked for each), a multiview only from its first feed as before.
    if (screen !== 'player' || !feedsCtx || feedsCtx.live || !Player.engineName() || loadingFeed) return;
    if (feedsCtx.multiview ? feedsCtx.index !== 0 : feedsCtx.playing !== feedsCtx.index) return;
    var pos = Player.position() - Player.range().start;
    if (pos > 30) {
      F1Api.savePosition(feedsCtx.contentId, pos, feedsCtx.subtype);
      feedsCtx.resume = resumable(pos, feedsCtx.duration) ? pos : null;
    }
  }

  /*
   * What plays now, saved every few seconds: after the app is restarted (a new version installed, the TV's
   * app switcher) it opens the same video at the same moment, with its multiview, without jumping ahead.
   * Leaving the player clears it.
   */
  var WATCHING = 'f1tv.watching', RESUME_WITHIN = 10 * 60000;

  function saveWatching() {
    if (screen !== 'player' || !feedsCtx || !Player.engineName() || loadingFeed || queuedFeed) return;
    var pos = Player.position(), wall = pos > 0 ? Player.wallClock(pos) : null;
    if (!(pos > 0)) return;
    var state = { contentId: feedsCtx.contentId, title: feedsCtx.title, image: feedsCtx.image, feed: feedsCtx.index,
      multiview: feedsCtx.multiview || feedsCtx.resumeMv || null, wall: wall || null, pos: wall ? null : pos, at: Date.now() };
    try { localStorage.setItem(WATCHING, JSON.stringify(state)); } catch (e) { /* storage unavailable */ }
  }

  function clearWatching() {
    try { localStorage.setItem(WATCHING, ''); } catch (e) { /* storage unavailable */ }
  }

  /** Once `ctx`'s first feed plays (its position moves), its multiview takes over at the same moment. */
  function mvAfterStart(ctx, mv) {
    var since = Date.now(), first = null, exits = playerExits;
    ctx.resumeMv = mv;   // saved meanwhile (saveWatching): a restart before it takes over still comes back to it
    (function wait() {
      // Not once the viewer has left the player or chosen another feed (or multiview) meanwhile.
      if (feedsCtx !== ctx || exits !== playerExits || Date.now() - since > 60000 || ctx.multiview ||
        (first != null && ctx.index !== mv.slots[0])) { ctx.resumeMv = null; return; }
      var p = screen === 'player' && Player.engineName() && !loadingFeed ? Player.position() : null;
      if (p != null && first == null) first = p;
      if (p != null && p > first + 1) {
        ctx.resumeMv = null;
        ctx.multiview = mv;
        return playFeed(mv.slots[0], { switching: true });
      }
      setTimeout(wait, 500);
    })();
  }

  /** At start-up: back to what played before the app was restarted, if that was a moment ago. */
  function resumeWatching() {
    var state = null;
    try { state = JSON.parse(localStorage.getItem(WATCHING) || 'null'); } catch (e) { state = null; }
    // Kept until the video plays again (saveWatching then saves anew), so a restart before that still comes back
    // here; twice at most, should resuming be what fails.
    if (!state || !state.contentId || !(Date.now() - state.at < RESUME_WITHIN) || (state.tries || 0) >= 2) {
      clearWatching();
      return false;
    }
    state.tries = (state.tries || 0) + 1;
    try { localStorage.setItem(WATCHING, JSON.stringify(state)); } catch (e) { /* storage unavailable */ }
    toast('Continuing where you were…', 4000);
    openFeeds(state.contentId, { title: state.title || '', image: state.image }, null,
      { at: state.wall, startAt: state.pos, feed: state.feed, multiview: state.multiview });
    return true;
  }

  /** Stops playback and clears the player's overlays, staying on the player screen. */
  function leavePlayer() {
    Caps.crashEnd();
    playerExits++;
    feedLoadSeq++;
    clearTimeout(feedLoadTimer);
    feedLoadTimer = null;
    mvAhead = null;   // prepared for this video only
    clearWatching();
    queuedFeed = null;   // a feed switch asked for while loading must not restart playback
    if (typeof Diag !== 'undefined') Diag.playing(null);
    dplay('leave');
    liveFocus = false;
    saveProgress();
    loadingFeed = false;
    if (scrub) scrubCancel();
    pending = null;
    closePanel();
    dismissUpNext();
    timingState = null;
    $('tower').classList.add('hidden');
    $('paused-pill').classList.add('hidden');
    $('screen-player').classList.remove('tower-on');
    showSubtitle(null);
    mvSoftStop();
    Player.unload();
    $('spinner').classList.add('hidden');
  }

  function stopPlayer() {
    leavePlayer();
    // Single-feed videos never showed the feed list, so go straight back to where we came from.
    if (feedsCtx && feedsCtx.single) return goBack();
    show('feeds');
    if (grid) grid.apply();
  }

  function hideOsd() {
    osdShown = false;
    clearTimeout(osdTimer);
    $('osd').classList.add('hidden');
    $('screen-player').classList.remove('osd-visible');
    if (screen === 'player') updatePausedPill();
  }

  function hidePlaybackFeedback() {
    clearTimeout(playbackFeedbackTimer);
    playbackFeedbackTimer = null;
    $('playback-feedback').classList.remove('visible');
  }

  /*
   * The app hidden (another app in front, the TV's standby or its own auto-off): what plays is paused (its sound went
   * on behind the other app); the H.264 multiview's small feeds stop with its clock. Back within AWAY_RELOAD_MS it plays
   * on, unless the viewer had paused it. Away longer, the player's old session may not go on (2026-11-26: AVPlay after
   * 2 h, PLAYER_ERROR_NOT_SUPPORTED_FORMAT, counted against the multiview): the feed (or multiview) loads again at its
   * moment (at LIVE if it was there); one the viewer had paused loads when it plays again. A load or feed switch that
   * finishes while away is paused too (holdWhileAway). Failures in the first BACK_UNCLEAR_MS back are unclear (not held
   * against the way of playing), for the video that was away only.
   */
  var AWAY_RELOAD_MS = 10 * 60000, BACK_UNCLEAR_MS = 20000, away = null, backAt = 0, backCtx = null;
  function onVisibility() {
    if (document.hidden) {
      if (away || screen !== 'player' || !feedsCtx) return;
      var on = !!Player.engineName();
      away = { at: Date.now(), ctx: feedsCtx, paused: on && Player.isPaused(), atLive: on && Player.isLive() && nearLive(Player.position()) };
      holdWhileAway();
      saveWatching();
      return;
    }
    var a = away;
    away = null;
    if (!a || screen !== 'player' || feedsCtx !== a.ctx || !Player.engineName()) return;
    backAt = Date.now();
    backCtx = a.ctx;
    if (Date.now() - a.at >= AWAY_RELOAD_MS) {
      if (a.paused) { feedsCtx.stale = a; return; }
      return reloadHere(a);
    }
    if (!a.paused && Player.isPaused()) Player.togglePause();
  }
  /** While away: what plays (a load that finished meanwhile too) is paused; the viewer's own choice is kept in `away`. */
  function holdWhileAway() {
    if (!away || !Player.engineName() || Player.isPaused()) return;
    if (Player.stream()) Player.stream().ownLive = false;   // held here, it falls behind its live point
    Player.togglePause();
  }
  function backRecently() { return backAt > 0 && backCtx === feedsCtx && Date.now() - backAt < BACK_UNCLEAR_MS; }

  /** The playing feed (or multiview) loaded again where it is (at LIVE if it was there), not as a retry of a failure. */
  function reloadHere(a) {
    var o = a.atLive ? { atLive: true } : retryFrom('play', Player.stream(), {}, null);
    delete o.recover; delete o.retry; delete o.paused;   // it plays: not paused, or the viewer just pressed play
    feedsCtx.stale = null;
    diag('app.back-reload', { awayMin: Math.round((Date.now() - a.at) / 60000), atLive: !!a.atLive, multiview: !!feedsCtx.multiview });
    if (!queuedFeed && screen === 'player') playFeed(feedsCtx.index, o);
  }

  function togglePause() {
    if (!Player.engineName()) return;
    // Paused before the app was away a long time: its session is loaded again instead (onVisibility).
    if (feedsCtx && feedsCtx.stale && Player.isPaused()) return reloadHere(feedsCtx.stale);
    if (Player.stream()) Player.stream().ownLive = false;
    Player.togglePause();
    var feedback = $('playback-feedback');
    hidePlaybackFeedback();
    feedback.classList.toggle('paused', Player.isPaused());
    // Restart the animation even when the remote is pressed again before it finishes.
    void feedback.offsetWidth;
    feedback.classList.add('visible');
    playbackFeedbackTimer = setTimeout(hidePlaybackFeedback, 1000);
  }

  function playerKey(key) {
    lastKeyAt = Date.now();
    if (panel) return panelKey(key);
    if (upNext && key === K.ENTER && upNext.left != null) return playNextPart();
    if (upNext && key === K.BACK) return dismissUpNext();
    // While a stream (re)loads it has no position yet: seeking now would start from 0.
    if (loadingFeed && (key === K.LEFT || key === K.RIGHT || key === K.RW || key === K.FF)) {
      return toast('Loading…', 1200);
    }
    // BACK first closes whatever is open (preview, LIVE focus, the bar); only then the video.
    var barVisible = !$('osd').classList.contains('hidden');
    if (key === K.BACK && !scrub && !liveFocus && barVisible) return hideOsd();
    showOsd();
    if (liveFocus) {
      liveFocus = false;
      if (key === K.ENTER) {
        if (Player.isLive() && !nearLive(Player.position())) return goLive(null);
        if (Player.isPaused()) togglePause();
        updateOsd();
        return toast('You\'re watching live.', 2000);
      }
      if (key === K.RIGHT) liveFocus = true;   // the button is the bar's right end: nothing further
      updateOsd();
      if (key === K.BACK) return hideOsd();
      if (key === K.UP || key === K.DOWN || key === K.LEFT || key === K.RIGHT) return;   // ◀ back on the bar
    }
    if (scrub) {
      if (key === K.ENTER) return scrubCommit();
      if (key === K.BACK) { scrubCancel(); return hideOsd(); }
    }
    if (key === K.LEFT) return scrubMove(-1);
    if (key === K.RIGHT && atBarEnd()) { scrub = null; liveFocus = true; return updateOsd(); }
    if (key === K.RIGHT) return scrubMove(1);
    if (key === K.RW) return scrubMove(-1, true);
    if (key === K.FF) return scrubMove(1, true);
    if (switchPause != null && (key === K.PLAY || key === K.PAUSE || key === K.ENTER || key === K.PLAY_PAUSE)) {
      switchPause = key === K.PLAY ? false : key === K.PAUSE ? true : !switchPause;
    }
    if (key === K.PLAY) return Player.isPaused() ? togglePause() : null;
    if (key === K.PAUSE) return Player.isPaused() ? null : togglePause();
    if (key === K.ENTER || key === K.PLAY_PAUSE) return togglePause();
    if (key === K.DOWN && Player.isLive()) { liveFocus = true; return updateOsd(); }
    if (key === K.UP || key === K.DOWN) return openPanel();
    if (key === K.CH_UP) return switchFeed(-1);
    if (key === K.CH_DOWN) return switchFeed(1);
    if (key === K.STOP || key === K.BACK) return stopPlayer();
  }

  function switchFeed(d) {
    var n = feedsCtx.feeds.length;
    if (n < 2) return;
    if (scrub) scrubCancel();
    // From the feed already asked for while a switch is under way (quick presses add up: three CH+ go three feeds on).
    var from = queuedFeed && queuedFeed[1] && queuedFeed[1].switching ? queuedFeed[0] :
      loadingFeed && feedTarget != null ? feedTarget : feedsCtx.index;
    var i = (from + d + n) % n;
    grid.r = i;
    playFeed(i, { switching: true });
  }

  // up next: the following part of a pre-show / session / post-show event

  /** The broadcast schedule of the race weekend with this MeetingKey. */
  function weekendSchedule(meetingKey, year) {
    return seasonPage(year).then(function (uri) {
      return uri && F1Api.pageByUri(uri).then(function (containers) {
        var mt = F1Api.seasonFrom(containers).filter(function (x) { return String(x.key) === String(meetingKey); })[0];
        return mt ? F1Api.pageByUri(mt.uri).then(F1Api.scheduleFrom) : null;
      });
    }).then(function (sched) { return sched || null; });
  }

  /** A season's page: the menu's current season, or the archive's "2025 Season" and so on. */
  function seasonPage(year) {
    if (!year || seasonTitle.indexOf(String(year)) === 0) return Promise.resolve(seasonUri);
    return F1Api.page(F1Api.ARCHIVE_PAGE_ID).then(function (containers) {
      var uri = null;
      (containers || []).forEach(function (c) {
        ((c.retrieveItems && c.retrieveItems.resultObj && c.retrieveItems.resultObj.containers) || []).forEach(function (it) {
          var a = (it.actions || [])[0] || {};
          if (!uri && (it.metadata || {}).title === year + ' Season' && /\/PAGE\//.test(a.uri || '')) uri = a.uri;
        });
      });
      return uri;
    });
  }

  /**
   * Live broadcasts end on F1's "coverage has concluded" screen while the next part runs as a
   * separate stream. Once the moment being watched passes the scheduled end (behind live as well)
   * and F1 no longer lists the broadcast as live, so an overrunning session is not cut off, offer
   * the next part, or close the player after the last part. Replays offer it when the video ends.
   */
  function checkNextPart() {
    var ctx = feedsCtx, n = ctx && ctx.nextPart;
    if (screen !== 'player' || !n || n.offered || !n.end || loadingFeed || !Player.isLive()) return;
    if (n.over == null) {
      // Real time is past the scheduled end: find out when F1 stops listing the broadcast as live.
      if (Date.now() < n.end || Date.now() < (n.checkAt || 0)) return;
      n.checkAt = Date.now() + 30000;
      F1Api.video(ctx.contentId).then(function (v) {
        if (feedsCtx === ctx && n.over == null && (v.metadata || {}).contentSubtype !== 'LIVE') n.over = Date.now();
      }).catch(function () { /* try again later */ });
      return;
    }
    // The broadcast is over (about when F1 said so; the poll can be 30 s late). A viewer behind live
    // still has its last minutes ahead: offer the next part when their moment gets there, not before.
    var wall = Player.wallClock(Player.position());
    if (wall && wall * 1000 >= n.end && wall * 1000 >= n.over - 35000) offerNextPart();
  }

  /**
   * Looks up the next part and shows the "Up next" card. Without one, onMissing runs, or without
   * that the "Broadcast ended" card. False when this was handled already.
   */
  function offerNextPart(onMissing) {
    var ctx = feedsCtx, n = ctx && ctx.nextPart;
    if (!n || n.offered || n.dismissed) return false;
    n.offered = true;
    var missing = function () { if (onMissing) onMissing(); else showEnded(ctx); };
    if (!n.houseId) { missing(); return true; }
    (function lookUp() {
      weekendSchedule(ctx.timingMeta.meetingKey, ctx.timingMeta.year).then(function (sched) {
        if (feedsCtx !== ctx || screen !== 'player' || n.dismissed) return;
        var ev = sched && sched.events.filter(function (e) { return e.houseId === n.houseId; })[0];
        if (!ev) return missing();
        showUpNext(ctx, ev);
        // Not on air yet: look again until it is.
        if (status(ev) === 'upcoming') n.retry = setTimeout(lookUp, 30000);
      }).catch(function () { if (feedsCtx === ctx && screen === 'player') missing(); });
    })();
    return true;
  }

  /** The card counts down from 10 s and then plays the next part; one not yet on air shows its start time. */
  function showUpNext(ctx, ev) {
    var first = !upNext;   // later calls only refresh a part not on air yet, every 30 s
    clearUpNext();
    if (first) closePanel();   // it would take BACK and OK from the card
    var st = status(ev), u = upNext = { ctx: ctx, ev: ev, left: st === 'upcoming' ? null : 10 };
    $('upnext-label').textContent = 'Next';
    $('upnext').classList.remove('hidden');
    (function tick() {
      if (upNext !== u) return;
      if (u.left === 0) return playNextPart();
      var text = UpNext.lines(ev.title, st, u.left, when(ev.start));
      $('upnext-title').textContent = text.title;
      $('upnext-sub').textContent = text.sub;
      if (u.left != null) { u.left--; u.timer = setTimeout(tick, 1000); }
    })();
  }

  /** After the last part of a live broadcast: counts down from 10 s, then closes the player. */
  function showEnded(ctx) {
    clearUpNext();
    closePanel();   // it would take the keys, and BACK would not stop the countdown
    var u = upNext = { ctx: ctx, ev: null, left: 10 };
    $('upnext-label').textContent = 'Broadcast ended';
    $('upnext-title').textContent = ctx.title;
    $('upnext').classList.remove('hidden');
    (function tick() {
      if (upNext !== u) return;
      if (u.left === 0) return playNextPart();
      $('upnext-sub').textContent = 'Closing in ' + u.left + ' s';
      u.left--;
      u.timer = setTimeout(tick, 1000);
    })();
  }

  function clearUpNext() {
    if (upNext) clearTimeout(upNext.timer);
    upNext = null;
    $('upnext').classList.add('hidden');
  }

  /** Hides the card for good for this video. */
  function dismissUpNext() {
    var n = upNext && upNext.ctx.nextPart;
    if (n) { n.dismissed = true; clearTimeout(n.retry); }
    clearUpNext();
  }

  /**
   * Plays the next part from the real moment reached in this one: seamless where the two overlap,
   * from its start after a gap, and at live for a viewer who was watching live.
   */
  function playNextPart() {
    if (!upNext) return;
    if (!upNext.ev) return stopPlayer();   // the "Broadcast ended" card
    var ev = upNext.ev, wall = Player.wallClock(Player.position());
    clearUpNext();
    leavePlayer();
    // BACK from the next part returns to wherever the previous part was opened from.
    openFeeds(ev.contentId, scheduleTile(ev), backStack.pop(), { at: wall });
  }

  // watch options panel (feeds, timing, commentary, subtitles)

  function cycleValue(list, current, dir) {
    var i = list.indexOf(current);
    return list[(i + dir + list.length) % list.length];
  }

  function panelOptions() {
    var tracks = Player.tracks();
    return {
      goLive: Player.isLive() && !nearLive(Player.position()),
      timing: !!feedsCtx && Timing.supported(feedsCtx.timingMeta),
      audio: tracks.audio.map(function (a) { return a.lang; }).filter(Boolean),
      text: tracks.text.map(function (t) { return t.lang; }).filter(Boolean),
      // Single-feed videos (documentaries, shows) only get the settings.
      feeds: feedsCtx && feedsCtx.feeds.length > 1 ? feedsCtx.feeds : []
    };
  }

  /** The ▲ part of the player hint: feeds, options, or nothing when the panel would be empty. */
  function optionsHint() {
    var o = panelOptions();
    if (o.feeds.length) return ['up', 'Feeds &amp; options'];
    return o.goLive || o.timing || o.audio.length > 1 || o.text.length ? ['up', 'Options'] : null;
  }

  var mvDraft = null;   // the multiview being set up in the open panel: { layout, slots }

  /** focus: the key of the row to focus (the panel is rebuilt when the multiview layout changes). */
  function openPanel(focus) {
    var box = $('panel-list');
    box.innerHTML = '';
    panelScroll(0);
    $('panel').classList.remove('wide');
    $('panel-title').textContent = 'Watch options';
    setHints($('panel-hint'), [['ud', 'Choose'], ['OK', 'Select'], ['lr', 'Change'], ['back', 'Close']]);
    var rows = [], focusRow = -1;
    var opts = panelOptions();

    function setting(label, value, cycle, key) {
      var e = el('div', 'panel-row setting');
      var v = el('span', 'panel-value');
      e.appendChild(el('span', 'panel-label', label));
      e.appendChild(v);
      e._refresh = function () { v.textContent = '‹ ' + value() + ' ›'; };
      e._cycle = function (dir) { cycle(dir); e._refresh(); };
      e._refresh();
      if (key && key === focus) focusRow = rows.length;
      box.appendChild(e);
      rows.push([e]);
    }

    /*
     * A choice that changes what you hear: ◀ ▶ only show the next value, so browsing doesn't switch the sound at
     * every press. It applies on OK, after SETTLE_MS without another press, or when the panel closes.
     */
    var commits = [];
    function deferredSetting(label, values, current, name, apply, key) {
      var pending = null, timer = null;
      function commit() {
        clearTimeout(timer);
        timer = null;
        if (pending == null) return;
        var v = pending;
        pending = null;
        if (v !== current()) apply(v);
        e._refresh();
      }
      setting(label, function () { return name(pending != null ? pending : current()); }, function (dir) {
        pending = cycleValue(values, pending != null ? pending : current(), dir);
        clearTimeout(timer);
        timer = setTimeout(commit, SETTLE_MS);
      }, key);
      var e = rows[rows.length - 1][0];
      e._commit = function () { var had = pending != null; commit(); return had; };
      commits.push(commit);
    }

    function action(label, run) {
      var e = el('div', 'panel-row setting go-live');
      e.appendChild(el('span', 'panel-label', label));
      e._action = run;
      box.appendChild(e);
      rows.push([e]);
    }

    if (opts.goLive) {
      var go = el('div', 'panel-row setting go-live');
      go.appendChild(el('span', 'panel-label', 'Go to live'));
      go.appendChild(el('span', 'panel-value', '−' + fmtTime(behindLive())));
      go._action = function () { goLive(null); };
      box.appendChild(go);
      rows.push([go]);
    }

    if (opts.timing) {
      // Off, or what the tower shows - the views F1's own tower cycles through.
      setting('Live timing', function () { return Settings.get('timing') ? viewLabel(towerView()) : 'Off'; },
        function (dir) {
          var next = cycleValue(['off'].concat(towerViews()), Settings.get('timing') ? towerView() : 'off', dir);
          Settings.set('timing', next !== 'off');
          if (next !== 'off') Settings.set('tower', next);
          renderTower();
        });
    }

    // In a multiview: which feed the commentary and subtitles come from (it loads the multiview anew).
    var mvNow = feedsCtx.multiview, grid0 = Player.stream() && Player.stream().grid;
    if (mvNow && grid0 && mvNow.slots.length > 1 && grid0.engine !== 'h264') {
      deferredSetting('Sound from', mvNow.slots, function () { return grid0.audio; }, function (idx) {
        var f = feedsCtx.feeds[idx];
        return f ? (f.full || f.title) : '';
      }, function (idx) {
        closePanel();
        feedsCtx.multiview = { layout: mvNow.layout, slots: mvNow.slots.slice(), audio: idx };
        toast('Sound from ' + (feedsCtx.feeds[idx].full || feedsCtx.feeds[idx].title) + '…', 3000);
        playFeed(mvNow.slots[0], { switching: true });
      }, 'sound');
    }

    var audio = opts.audio;
    if (audio.length > 1) {
      // On an onboard (alone or as the multiview's sound) the choice is the onboard's own (team radio by default).
      // What plays, where the player can tell: a choice the TV didn't take shows as what it plays instead (#8: "En"
      // shown while German played), and the viewer can choose again.
      deferredSetting('Commentary', audio, function () {
        var on = Player.playingAudio(), want = Player.wantedAudio();
        return (on && audio.filter(function (l) { return Player.sameLang(l, on); })[0]) ||
          audio.filter(function (l) { return Player.sameLang(l, want); })[0] || audio[0];
      }, function (cur) { return LANG_NAMES[cur] || cur; }, function (next) {
        Settings.set(Player.audioSetting(), next);
        Player.setAudio(next);
      }, 'audio');
    }

    var text = [''].concat(opts.text);
    if (text.length > 1) {
      setting('Subtitles', function () { var cur = Settings.get('subtitles'); return cur ? (LANG_NAMES[cur] || cur) : 'Off'; },
        function (dir) {
          var next = cycleValue(text, Settings.get('subtitles'), dir);
          Settings.set('subtitles', next);
          Player.setSubtitles(next);
          if (!next) showSubtitle(null);
        });
    }

    if (multiviewAvailable()) {
      // One row here; the layouts and their feeds have a page of their own.
      var mvRow = el('div', 'panel-row setting');
      var mvValue = el('span', 'panel-value');
      mvRow.appendChild(el('span', 'panel-label', 'Multiview'));
      if (feedsCtx.multiview) mvValue.appendChild(mvDiagram(feedsCtx.multiview.layout, 'mv-mini').box);
      else mvValue.textContent = 'Off ›';
      mvRow.appendChild(mvValue);
      mvRow._action = function () { openMultiview(); };
      if (focus === 'multiview') focusRow = rows.length;
      box.appendChild(mvRow);
      rows.push([mvRow]);
    }

    var feeds = opts.feeds;
    if (feeds.length) box.appendChild(el('div', 'panel-head', 'Feeds'));
    var current = feeds.length ? rows.length : 0, onboards = false;
    feeds.forEach(function (f, i) {
      if (!onboards && isOnboard(f) && i > 0) { onboards = true; box.appendChild(el('div', 'panel-head', 'Onboards')); }
      var e = el('div', 'panel-row feed-row' + (i === feedsCtx.index ? ' current' : ''));
      e.appendChild(feedNumber(f));
      var name = el('span', 'panel-label', f.title);
      if (f.full) name.appendChild(el('small', '', f.full));
      e.appendChild(name);
      e.appendChild(el('span', 'panel-value', f.type));
      e._feed = i;
      box.appendChild(e);
      if (i === feedsCtx.index) current = rows.length;
      rows.push([e]);
    });

    if (!rows.length) { showOsd(); return; } // nothing to choose for this video

    var sizes = { view: 0 };   // the rows' places, read once shown (measureRows)
    var g = new Focus.Grid(rows, {
      onSelect: function (e) {
        if (e._action) return e._action();
        if (e._commit && e._commit()) return;   // OK takes the value shown
        if (e._cycle) return e._cycle(1);
        closePanel();
        // A feed from the list: that feed alone (also leaving multiview).
        if (e._feed !== feedsCtx.index || feedsCtx.multiview) {
          feedsCtx.multiview = null;
          grid.r = e._feed;
          playFeed(e._feed, { switching: true });
        }
      },
      onMove: function (r, c, e) {
        panelScroll(rowTop(e) - panelView(sizes, rows) / 2);
        // A feed in focus in the combined master: made ready, so OK switches at once.
        if (e._feed != null && e._feed !== feedsCtx.index) comboNeighbours(e._feed, 400);
      }
    });
    g.r = focusRow >= 0 ? focusRow : current;
    if (panel) clearTimeout(panel.timer);   // rebuilt while open
    panel = { grid: g, timer: null, page: 'main', commits: commits };
    $('panel').classList.remove('hidden');
    $('osd').classList.add('hidden');
    $('screen-player').classList.remove('osd-visible');
    panelView(sizes, rows);
    g.apply();
    armPanel();
  }

  /** Remembered multiview feeds per layout, by feed title (feed indexes differ between videos). */
  function mvRemember(layout, slots) {
    var all = Settings.get('mvFeeds') || {};
    all[layout] = slots.map(function (i) { return feedsCtx.feeds[i].title; });
    Settings.set('mvFeeds', all);
  }

  function mvRemembered(layout) {
    var titles = (Settings.get('mvFeeds') || {})[layout];
    if (!titles) return null;
    var idx = titles.map(function (t) { var i = -1; feedsCtx.feeds.forEach(function (f, j) { if (i < 0 && f.title === t) i = j; }); return i; });
    return idx.every(function (i) { return i >= 0; }) ? idx : null;
  }

  /**
   * The multiview page of watch options: the layouts as diagrams (OK chooses one), the chosen layout larger
   * with each feed in its place (the arrows move between places, OK opens the feed list for that place),
   * feed names on the video, and Show. focus: 'layout:<name>', 'slot<k>' or a row key.
   */
  /**
   * Watch options left for another page (the multiview editor): its choices still shown apply now, as when it closes.
   * A pending one (Sound from) applied 2 s later instead, closing the editor and loading anew (Codex review 2026-12-05).
   */
  function settleChoices() {
    var commits = panel && panel.commits;
    if (!commits) return;
    panel.commits = null;
    commits.forEach(function (c) { c(); });
  }

  function openMultiview(focus) {
    settleChoices();
    var box = $('panel-list');
    box.innerHTML = '';
    panelScroll(0);
    $('panel').classList.add('wide');
    $('panel-title').textContent = 'Multiview';
    setHints($('panel-hint'), [['lr ud', 'Move'], ['OK', 'Choose'], ['back', 'Watch options']]);
    var active = feedsCtx.multiview, rows = [], focusRow = -1, focusCol = 0;
    if (!mvDraft) mvDraft = { layout: active ? active.layout : 'off', slots: active ? active.slots.slice() : null };
    var draft = mvDraft;
    if (!focus) focus = 'layout:' + draft.layout;
    var names = ['off'].concat(mvLayouts().order.filter(mvFits));

    // H.264 streams (no HEVC to tile): the small feeds come from our own software decoder (js/mvsoft.js).
    if (names.some(function (n) { return n !== 'off' && mvEngine(n) === 'h264'; })) {
      box.appendChild(el('div', 'panel-note', 'Multiview for H.264 streams is experimental. HEVC was not introduced in F1TV until 2025.'));
    }
    box.appendChild(el('div', 'panel-head', 'Layout'));
    var strip = el('div', 'mv-thumbs'), row = null;
    box.appendChild(strip);
    names.forEach(function (n, i) {
      if (i % 4 === 0) { row = []; rows.push(row); }
      var t = mvDiagram(n, 'mv-thumb' + (n === draft.layout ? ' chosen' : '')).box;
      t.appendChild(el('span', 'mv-name', MV_NAMES[n]));
      t._layout = n;
      t._anchor = strip;
      if (focus === 'layout:' + n) { focusRow = rows.length - 1; focusCol = row.length; }
      strip.appendChild(t);
      row.push(t);
    });

    function action(label, run, key) {
      var e = el('div', 'panel-row setting go-live');
      e.appendChild(el('span', 'panel-label', label));
      e._action = run;
      if (key && key === focus) focusRow = rows.length;
      box.appendChild(e);
      rows.push([e]);
      return e;
    }

    if (draft.layout !== 'off') {
      draft.slots = mvSlots(draft.layout, draft.slots || mvRemembered(draft.layout));
      box.appendChild(el('div', 'panel-head', 'Feeds'));
      var d = mvDiagram(draft.layout, 'mv-preview'), places = mvLayouts().shape(draft.layout).rects;
      box.appendChild(d.box);
      d.cells.forEach(function (c, k) {
        var fd = feedsCtx.feeds[draft.slots[k]], label = el('span', 'mv-feed');
        if (fd.num) label.appendChild(feedNumber(fd));
        label.appendChild(el('span', '', fd.title));
        c.appendChild(label);
        c._anchor = d.box;
        c._place = places[k];
        c._slot = k;
        if (focus === 'slot' + k) focusRow = rows.length;
        rows.push([c]);
      });
      var labels = el('div', 'panel-row setting');
      var lv = el('span', 'panel-value');
      labels.appendChild(el('span', 'panel-label', 'Feed names on the video'));
      labels.appendChild(lv);
      labels._refresh = function () { lv.textContent = '‹ ' + (Settings.get('mvLabels') !== false ? 'On' : 'Off') + ' ›'; };
      labels._cycle = function () { Settings.set('mvLabels', Settings.get('mvLabels') === false); labels._refresh(); };
      labels._refresh();
      if (focus === 'labels') focusRow = rows.length;
      box.appendChild(labels);
      rows.push([labels]);
      var show = action(active ? 'Show this multiview' : 'Show multiview', function () {
        closePanel();
        mvRemember(draft.layout, draft.slots);
        var mv = { layout: draft.layout, slots: draft.slots.slice() };
        // A multiview already playing changes in place; otherwise it loads.
        if (active && Player.stream() && Player.stream().grid) return mvRearrange(mv);
        feedsCtx.multiview = mv;
        playFeed(mv.slots[0], { switching: true });
      }, 'show');
      // Focus on Show: prepare it already.
      show._prepare = function () { mvPrepare({ layout: draft.layout, slots: draft.slots.slice() }); };
    } else if (active) {
      action('Back to one feed', function () {
        closePanel();
        feedsCtx.multiview = null;
        playFeed(active.slots[0], { switching: true });
      });
    }

    var sizes = { view: 0 };   // the rows' places, read once shown (measureRows)
    var g = new Focus.Grid(rows, {
      onSelect: function (e) {
        if (e._layout) {
          if (e._layout !== draft.layout) {
            draft.layout = e._layout;
            draft.slots = null;   // that layout's remembered feeds, or the current one and the next
            if (e._layout !== 'off') Settings.set('multiview', e._layout);
          }
          return openMultiview(e._layout === 'off' ? 'layout:off' : 'slot0');
        }
        if (e._slot != null) return openMvFeeds(e._slot);
        if (e._action) return e._action();
        if (e._cycle) return e._cycle(1);
      },
      onMove: function (r, c, e) {
        panelScroll(rowTop(e) - panelView(sizes, rows) / 3);
        if (e._prepare) e._prepare();
      }
    });
    g.r = focusRow >= 0 ? focusRow : 0;
    g.c[g.r] = focusRow >= 0 ? focusCol : 0;
    if (panel) clearTimeout(panel.timer);
    panel = { grid: g, timer: null, page: 'multiview' };
    $('panel').classList.remove('hidden');
    $('osd').classList.add('hidden');
    $('screen-player').classList.remove('osd-visible');
    panelView(sizes, rows);
    g.apply();
    armPanel();
  }

  /**
   * The arrows between the places of the layout drawing: to the nearest place in that direction, from the
   * top ones up to the layouts, from the bottom ones down to the rows below. Returns false if not on a place.
   */
  function mvMove(key) {
    if (key !== K.LEFT && key !== K.RIGHT && key !== K.UP && key !== K.DOWN) return false;
    var g = panel.grid, cur = g.current(), p = cur && cur._place;
    if (!p) return false;
    var dx = key === K.LEFT ? -1 : key === K.RIGHT ? 1 : 0, dy = key === K.UP ? -1 : key === K.DOWN ? 1 : 0;
    var cx = p.x + p.w / 2, cy = p.y + p.h / 2, best = null, bestCost = Infinity;
    g.rows.forEach(function (row, r) {
      var q = row[0]._place;
      if (!q || row[0] === cur) return;
      var qx = q.x + q.w / 2, qy = q.y + q.h / 2, along = (qx - cx) * dx + (qy - cy) * dy;
      if (along <= 0) return;
      var cost = along + 2 * Math.abs(dx ? qy - cy : qx - cx);
      if (cost < bestCost) { bestCost = cost; best = r; }
    });
    if (best == null) {
      if (dx) return true;   // nothing that way: stay
      var first = -1, last = -1;
      g.rows.forEach(function (row, r) { if (row[0]._place) { if (first < 0) first = r; last = r; } });
      best = dy < 0 ? first - 1 : last + 1;
      if (best < 0 || best >= g.rows.length) return true;
    }
    g.r = best;
    g.apply();
    return true;
  }

  /** The feed list for one place of the multiview being set up; a feed shown elsewhere swaps places. */
  function openMvFeeds(k) {
    var box = $('panel-list'), draft = mvDraft, rows = [], current = 0;
    box.innerHTML = '';
    panelScroll(0);
    $('panel-title').textContent = 'Feed for this place';
    setHints($('panel-hint'), [['ud', 'Choose'], ['OK', 'Select'], ['back', 'Multiview']]);
    var onboards = false;
    feedsCtx.feeds.forEach(function (f, i) {
      if (!onboards && isOnboard(f) && i > 0) { onboards = true; box.appendChild(el('div', 'panel-head', 'Onboards')); }
      var e = el('div', 'panel-row feed-row' + (i === draft.slots[k] ? ' current' : ''));
      e.appendChild(feedNumber(f));
      var name = el('span', 'panel-label', f.title);
      if (f.full) name.appendChild(el('small', '', f.full));
      e.appendChild(name);
      var elsewhere = draft.slots.indexOf(i);
      if (elsewhere >= 0 && elsewhere !== k) e.appendChild(el('span', 'panel-value', 'in multiview'));
      e._feed = i;
      if (i === draft.slots[k]) current = rows.length;
      box.appendChild(e);
      rows.push([e]);
    });
    var sizes = { view: 0 };   // the rows' places, read once shown (measureRows)
    var g = new Focus.Grid(rows, {
      onSelect: function (e) {
        var other = draft.slots.indexOf(e._feed);
        if (other >= 0) draft.slots[other] = draft.slots[k];
        draft.slots[k] = e._feed;
        openMultiview('slot' + k);
      },
      onMove: function (r, c, e) {
        panelScroll(rowTop(e) - panelView(sizes, rows) / 2);
      }
    });
    g.r = current;
    if (panel) clearTimeout(panel.timer);
    panel = { grid: g, timer: null, page: 'mvfeeds', slot: k };
    panelView(sizes, rows);
    g.apply();
    armPanel();
  }

  /** The panel's viewport height, with its rows' places read once (measureRows). */
  function panelView(sizes, rows) {
    var wrap = $('panel-list').parentNode;
    return measureRows(sizes, rows, wrap) || wrap.clientHeight;
  }

  /** Scrolls the panel's list y px down (none above its top), fading the top edge once scrolled. */
  function panelScroll(y) {
    var box = $('panel-list');
    y = Math.max(0, y);
    shiftY(box, -y);
    box.parentNode.classList.toggle('scrolled', y > 0);
  }

  function armPanel() {
    clearTimeout(panel.timer);
    // Choosing a multiview takes longer than switching a setting.
    panel.timer = setTimeout(closePanel, panel.page === 'main' ? 7000 : 30000);
  }

  function closePanel() {
    if (!panel) return;
    clearTimeout(panel.timer);
    var commits = panel.commits || [];
    panel = null;
    commits.forEach(function (c) { c(); });   // a choice still shown applies
    mvDraft = null;
    $('panel').classList.add('hidden');
  }

  function panelKey(key) {
    armPanel();
    var row = panel.grid.current();
    if (key === K.BACK && panel.page === 'multiview') return openPanel('multiview');
    if (key === K.BACK && panel.page === 'mvfeeds') return openMultiview('slot' + panel.slot);
    if (key === K.BACK || key === K.STOP) return closePanel();
    if ((key === K.LEFT || key === K.RIGHT) && row && row._cycle) return row._cycle(key === K.LEFT ? -1 : 1);
    if (panel.page === 'multiview' && mvMove(key)) return;
    if ((key === K.LEFT || key === K.RIGHT) && panel.page !== 'main') return panel.grid.handle(key);
    if (key === K.LEFT || key === K.RIGHT) { closePanel(); return playerKey(key); }
    // ▲ ▼ held in a feed list: two feeds a step after five repeats (single presses always one), within the feeds.
    if ((key === K.UP || key === K.DOWN) && heldRun > 5 && row && row._feed != null) {
      var g = panel.grid, to = g.r + (key === K.UP ? -2 : 2);
      if (to >= 0 && to < g.rows.length && g.rows[to][0]._feed != null) {
        g.r = to;
        g.apply();
        return;
      }
    }
    panel.grid.handle(key);
  }

  // timing tower and subtitles

  /*
   * F1's video is stamped with the encoder's timecode (the DASH timeline and HLS program date-time
   * both come from it), which runs behind the timing data: the picture stamped T shows the graphics
   * for about T - 5.3 s. Measured by finding the frame where F1's on-screen lap counter changes
   * (5.1-5.6 s over six laps of the 2025 US and 2026 Singapore races). F1's session clock graphic
   * runs another 2 s behind (7.3-7.4 s in Singapore Q1 and Q2), so the countdown uses its own lag.
   */
  var TIMING_LAG = 5.3;   // tower, lap counter, flags
  var CLOCK_LAG = 7.4;    // session clock, Q1/Q2/Q3 and the race start

  /** Timing state matching the picture stamped `wall` (Unix seconds): the session clock with its own lag. */
  function timingAt(wall) {
    return Timing.query((wall - TIMING_LAG) * 1000, (wall - CLOCK_LAG) * 1000);
  }

  function timingTick() {
    if (screen !== 'player' || towerHold) return;
    // Only while something shows it: the tower (and a multiview's data space), the bar's lap and clock, or the paused
    // pill's. Skipped, it is dropped (not left old for the bar to show when it appears; review 2026-12-05).
    if (!Settings.get('timing') && !osdShown && !Player.isPaused()) { timingState = null; return; }
    // No timing for this video, or not loaded yet: clear the tower rather than leave it frozen.
    if (!Timing.isReady()) {
      if (timingState) { timingState = null; renderTower(); }
      return;
    }
    var wall = Player.wallClock(Player.position()), ctx = feedsCtx;
    if (!wall) return;
    timingAt(wall).then(function (st) {
      // Answered after the viewer moved on to another video or load.
      if (feedsCtx !== ctx || towerHold) return;
      timingState = st;
      renderTower();
    });
  }

  var towerSig = '';

  var TOWER_VIEWS = { interval: 'Interval', leader: 'Gap to leader', last: 'Last lap', best: 'Best lap',
    tyres: 'Tyres', pits: 'Pit stops', positions: 'Positions' };

  function raceSession() {
    return timingState ? timingState.type === 'Race' : /^(Race|Sprint)$/.test((feedsCtx && feedsCtx.timingMeta.title) || '');
  }

  /** The views that make sense for this session; the first is its default. */
  function towerViews() {
    return raceSession() ? ['interval', 'leader', 'last', 'best', 'tyres', 'pits', 'positions']
      : ['leader', 'interval', 'best', 'last', 'tyres'];
  }

  function towerView() {
    var list = towerViews();
    return list.indexOf(Settings.get('tower')) >= 0 ? Settings.get('tower') : list[0];
  }

  function viewLabel(view) {
    return view === 'leader' && !raceSession() ? 'Gap to fastest' : TOWER_VIEWS[view];
  }

  /**
   * One driver's value in the chosen view: [text, extra class]. A driver in the pits shows
   * "In pit" in races; in practice and qualifying they keep their time, dimmed. So do times from an
   * earlier qualifying part (no lap yet in this one, or knocked out).
   */
  function towerCell(d, view, race) {
    if (d.out) return ['OUT'];
    var gapView = view === 'interval' || view === 'leader', cell = viewCell(d, view, race);
    if (d.old && cell[0] && (gapView || view === 'best')) cell = [cell[0], 'old'];
    if (!d.pit || !gapView) return cell;
    var time = race ? '' : cell[0];
    return time ? [time, 'pit'] : ['In pit'];
  }

  function viewCell(d, view, race) {
    switch (view) {
      case 'interval': return [d.pos === 1 ? (race ? 'Leader' : d.best) : (d.interval || d.gap)];
      case 'leader': return [d.pos === 1 ? (race ? 'Leader' : d.best) : d.gap];
      case 'last': return [d.last];
      case 'best': return [d.best];
      case 'tyres': return [d.tyreAge == null ? '' : (d.tyreNew && d.tyreAge === 0 ? 'New' : d.tyreAge + (d.tyreAge === 1 ? ' lap' : ' laps'))];
      case 'pits': return [d.stops == null ? '' : d.stops === 0 ? '–' : d.stops + (d.stops === 1 ? ' stop' : ' stops')];
      case 'positions':
        if (!d.grid) return [''];
        var g = d.grid - d.pos;
        return g > 0 ? ['▲ ' + g, 'up'] : g < 0 ? ['▼ ' + (-g), 'down'] : ['–'];
    }
    return [''];
  }

  /** The tower's headline, as F1 shows it: "Lap 24 / 62", "Q1 13:10", or the practice clock. */
  function towerValue(st) {
    var clock = st.remaining != null ? Math.floor(st.remaining / 60) + ':' + pad(st.remaining % 60) : '';
    if (st.type === 'Race') {
      if (st.beforeStart) return 'Not started';
      return st.lap ? 'Lap ' + st.lap + (st.totalLaps ? ' / ' + st.totalLaps : '') : clock;
    }
    if (st.type === 'Qualifying') return (/sprint/i.test(st.name) ? 'SQ' : 'Q') + (st.part || 1) + ' ' + clock;
    return clock;
  }

  /**
   * Multiview: the screen space the playing layout leaves free, if there is room for timing data there:
   * { rect, mode: 'field' (rows in two columns) or 'band' (a strip) }, else null.
   */
  function mvDataSpace() {
    var s = screen === 'player' && Player.stream(), grid = s && s.grid, L = mvLayouts();
    if (!grid || !L || !L.freeSpace) return null;
    var layout = (grid.shown || grid).layout;
    var free = L.freeSpace(layout, 1920, 1080, mvAlign(layout)).filter(function (r) { return r.height >= 120 && r.width >= 600; });
    if (!free.length) return null;
    // Of two alike (the bands above and below), the lower one.
    var best = free.filter(function (r) { return r.width * r.height >= free[0].width * free[0].height - 1; })
      .sort(function (a, b) { return b.top - a.top; })[0];
    return { rect: best, mode: best.height >= 280 ? 'field' : 'band' };
  }

  var mvDataSig = '';

  /** The timing data in a multiview's free space (instead of the tower over the video). */
  function renderMvData(st, space) {
    var box = $('mv-data');
    box.classList.toggle('hidden', !st || !space);
    if (!st || !space) { mvDataSig = ''; return; }
    var r = space.rect, view = towerView(), race = st.type === 'Race';
    box.className = 'mv-data ' + space.mode;
    box.style.left = Math.round(r.left) + 'px';
    box.style.top = Math.round(r.top) + 'px';
    box.style.width = Math.round(r.width) + 'px';
    box.style.height = Math.round(r.height) + 'px';
    var t = st.track, flag = { '2': 'YELLOW', '4': 'SC', '5': 'RED', '6': 'VSC', '7': 'VSC' }[t] || '';
    var head = st.name + '|' + towerValue(st) + '|' + flag + '|' + view;
    var sig = head + JSON.stringify(st.standings) + '|' + space.mode + JSON.stringify(r);
    if (sig === mvDataSig) return;
    mvDataSig = sig;
    box.innerHTML = '';
    var top = el('div', 'mv-data-head');
    top.appendChild(el('span', 'mv-data-name', st.name));
    top.appendChild(el('span', 'mv-data-value', towerValue(st)));
    if (flag) top.appendChild(el('span', 'tower-flag ' + ({ '2': 'yellow', '4': 'sc', '5': 'red', '6': 'vsc', '7': 'vsc' }[t]), flag));
    top.appendChild(el('span', 'mv-data-view', viewLabel(view)));
    box.appendChild(top);
    // As few columns as the rows fit in (at least 26 px each), so each column has room for the sector times
    // too; where it hasn't, they are left out.
    var n = st.standings.length, availH = r.height - 28 - 34, availW = r.width - 48, field = space.mode === 'field';
    var cols = 1;
    while (Math.ceil(n / cols) * 26 > availH && cols < n) cols++;
    var sectors = field && cols * 470 <= availW, minW = sectors ? 470 : field ? 290 : 170;
    while (cols * minW > availW && cols > 1) cols--;
    var rowH = Math.max(20, Math.min(30, Math.floor(availH / Math.ceil(n / cols))));
    box.classList.toggle('sectors', sectors);
    var rows = el('div', 'mv-data-rows'), perCol = Math.ceil(n / cols);
    st.standings.forEach(function (d, i) {
      // Every other row a shade lighter, counted within its column (the columns fill top to bottom; a band's
      // lines fill left to right).
      var alt = (field ? i % perCol : Math.floor(i / cols)) % 2 === 1;
      var row = el('div', 'tower-row' + (d.out || d.knockedOut ? ' out' : '') + (alt ? ' alt' : ''));
      row.style.height = rowH + 'px';
      row.style.width = (100 / cols) + '%';
      row.appendChild(el('span', 'tw-pos', d.pos));
      var bar = el('span', 'tw-bar');
      bar.style.background = d.colour;
      row.appendChild(bar);
      row.appendChild(el('span', 'tw-tla', d.tla));
      var cell = towerCell(d, view, race);
      row.appendChild(el('span', 'tw-val' + (cell[1] ? ' ' + cell[1] : ''), cell[0] || ''));
      // Sector times, coloured as on F1's timing screens: purple overall fastest, green personal best.
      if (sectors) (d.sectors || ['', '', '']).forEach(function (t) {
        var mark = /^[op]/.test(t) ? t.charAt(0) : '';
        row.appendChild(el('span', 'tw-sec' + (mark ? ' ' + mark : ''), mark ? t.slice(1) : t));
      });
      if (d.tyre) row.appendChild(el('span', 'tw-tyre tyre-' + d.tyre, d.tyre));
      rows.appendChild(row);
    });
    box.appendChild(rows);
  }

  /** The onboard playing on its own (a multiview has several), else null. */
  function watchedOnboard() {
    var f = feedsCtx && !feedsCtx.multiview && feedsCtx.feeds[feedsCtx.index];
    return isOnboard(f) ? f : null;
  }

  function renderTower() {
    var visible = screen === 'player' && Settings.get('timing') && timingState && timingState.standings && timingState.standings.length;
    // In a multiview with room to spare, the timing data goes there instead of over the video.
    var mvSpace = visible ? mvDataSpace() : null;
    renderMvData(mvSpace ? timingState : null, mvSpace);
    if (mvSpace) visible = false;
    $('tower').classList.toggle('hidden', !visible);
    $('screen-player').classList.toggle('tower-on', !!visible);   // moves the player title clear of it
    if (!visible) return;
    var st = timingState, race = st.type === 'Race';
    var view = towerView();
    $('tower-name').textContent = st.name;
    $('tower-label').textContent = towerValue(st);
    $('tower-view').textContent = viewLabel(view);
    var flag = $('tower-flag'), t = st.track;
    flag.className = 'tower-flag ' + ({ '2': 'yellow', '4': 'sc', '5': 'red', '6': 'vsc', '7': 'vsc' }[t] || 'hidden');
    flag.textContent = { '2': 'YELLOW', '4': 'SC', '5': 'RED', '6': 'VSC', '7': 'VSC' }[t] || '';
    // Redrawn four times a second for the clock; the rows only when they (or the feed watched) changed.
    var watched = watchedOnboard();
    var sig = view + (watched ? watched.num + watched.title : '') + JSON.stringify(st.standings);
    if (sig === towerSig) return;
    towerSig = sig;
    var rows = $('tower-rows');
    rows.innerHTML = '';
    st.standings.forEach(function (d) {
      var mine = !!watched && ((watched.num && String(d.num) === watched.num) || (!!d.tla && d.tla === watched.title));
      var row = el('div', 'tower-row' + (d.out || d.knockedOut ? ' out' : '') + (mine ? ' watching' : ''));
      row.appendChild(el('span', 'tw-pos', d.pos));
      var bar = el('span', 'tw-bar');
      bar.style.background = d.colour;
      row.appendChild(bar);
      row.appendChild(el('span', 'tw-tla', d.tla));
      var cell = towerCell(d, view, race);
      row.appendChild(el('span', 'tw-val' + (cell[1] ? ' ' + cell[1] : ''), cell[0] || ''));
      if (d.tyre) row.appendChild(el('span', 'tw-tyre tyre-' + d.tyre, d.tyre));
      rows.appendChild(row);
    });
  }

  /**
   * Lines often follow each other back to back, or with an empty "clear" in between. Hiding waits a
   * moment so the box changes text instead of blinking off and on; null (subtitles off, player
   * closed) hides it at once.
   */
  function showSubtitle(s) {
    var box = $('subtitle');
    var hide = function () { box.classList.add('hidden'); };
    clearTimeout(subtitleTimer);
    if (!s || !Settings.get('subtitles')) return hide();
    if (!s.text) { subtitleTimer = setTimeout(hide, 300); return; }
    // A box behind each line, NRK style.
    if (box._text !== s.text) {
      box._text = s.text;
      box.innerHTML = '';
      s.text.split('\n').forEach(function (line, k) {
        if (k) box.appendChild(document.createElement('br'));
        box.appendChild(el('span', 'sub-line', line));
      });
    }
    box.classList.remove('hidden');
    subtitleTimer = setTimeout(hide, Math.max(1500, s.ms) + 300);
  }

  // long OK on a video: its menu (My List)

  var LONG_PRESS_MS = 600;
  var keyupSeen = false;   // long presses only once the remote has reported a key release (else OK acts at once)
  var okHeld = null;       // { video, long, last, timer } while OK is down on a video

  /** The video under the focus that a long OK acts on (a page's tile, a weekend's broadcast): { contentId, title, el }. */
  function heldVideo() {
    if ((screen !== 'browse' && screen !== 'list') || inNav() || !grid) return null;
    var cur = grid.current(), t = cur && cur._tile, row = cur && cur._row;
    if (t && t.contentId) return { contentId: t.contentId, title: t.title, el: cur };
    if (row && row.ev && row.ev.contentId) return { contentId: row.ev.contentId, title: row.ev.title, el: cur };
    return null;
  }

  /** OK pressed: on a video it waits for the release (short: as always) or LONG_PRESS_MS (the menu). */
  function okDown(e) {
    var now = Date.now();
    if (okHeld) {
      if (now - okHeld.last < 400) { okHeld.last = now; e.preventDefault(); return true; }   // the remote's repeats
      clearTimeout(okHeld.timer);   // a new press: the last release never came
      okHeld = null;
    }
    var v = keyupSeen && !dialog && heldVideo();
    if (!v) return false;
    e.preventDefault();
    var held = okHeld = { video: v, long: false, last: now };
    held.timer = setTimeout(function () {
      if (okHeld !== held) return;
      held.long = true;
      videoMenu(v);
    }, LONG_PRESS_MS);
    return true;
  }

  function onKeyUp(e) {
    keyupSeen = true;
    if (!okHeld || Keys.normalize(e) !== K.ENTER) return;
    var held = okHeld;
    okHeld = null;
    clearTimeout(held.timer);
    // A short press does what OK always did, on the same element.
    if (!held.long && !dialog && grid && grid.current() === held.video.el) grid.handle(K.ENTER);
  }

  /** The video's menu: add it to My List, or take it off (as F1 TV says it stands now). */
  function videoMenu(v) {
    var seq = navSeq;
    F1Api.inMyList(v.contentId).catch(function (e) {
      diag('mylist.state_failed', { contentId: v.contentId, status: e.status || null, error: e });
      return false;   // unknown: offer to add (adding twice changes nothing)
    }).then(function (inList) {
      if (seq !== navSeq || dialog) return null;
      return ask(v.title, '', [{ label: inList ? 'Remove from My List' : 'Add to My List', value: inList ? 'remove' : 'add' },
        { label: 'Cancel', value: null }]);
    }).then(function (choice) {
      if (!choice) return;
      F1Api.setMyList(v.contentId, choice === 'add').then(function () {
        toast(choice === 'add' ? 'Added to My List' : 'Removed from My List', 2500);
        // The My List page shows the change at once.
        if (screen === 'browse' && currentPage && /^my list$/i.test(currentPage.title || '')) renderPage(currentPage);
      }, function (e) {
        diag('mylist.change_failed', { contentId: v.contentId, status: e.status || null, error: e });
        toast(e.forViewer ? e.message : 'My List could not be changed. Try again in a moment.', 4000);
      });
    });
  }

  // keys

  function onKey(e) {
    // Applying an update: nothing may start (a player opened now would be cut off by the reload).
    if (applyingUpdate) { e.preventDefault(); return; }
    var key = Keys.normalize(e);
    noteArrow(key, !!e.repeat);
    // OK held on a video: its repeats never reach a dialog or a list (the menu opens on its own).
    if (key === K.ENTER && okDown(e)) return;
    if (dialog) {
      e.preventDefault();
      if (key === K.BACK) return dialog.close(null);
      var content = $('dialog-text');
      if (dialog.grid.current() === content && (key === K.UP || key === K.DOWN)) {
        var end = Math.max(0, content.scrollHeight - content.clientHeight);
        if (key === K.UP || content.scrollTop < end) {
          content.scrollTop = Math.max(0, Math.min(end, content.scrollTop + (key === K.UP ? -100 : 100)));
          return;
        }
      }
      return dialog.grid.handle(key);
    }
    if (screen === 'player') { e.preventDefault(); return playerKey(key); }
    if (screen === 'chart') { e.preventDefault(); return chartKey(key); }
    if (key === K.BACK) {
      e.preventDefault();
      if (backToNav()) return;
      if (!backStack.length) return exitApp();
      return goBack();
    }
    if (key === K.EXIT) return exitApp();
    if (screen === 'list' && grid === versionGrid && versionDigit(key)) { e.preventDefault(); return; }
    if ((screen === 'browse' || screen === 'list') && inNav() && navKey(key)) { e.preventDefault(); return; }
    if (grid && grid.handle(key)) e.preventDefault();
  }

  // boot

  function useLogo() {
    var img = new Image();
    img.onload = function () {
      Array.prototype.forEach.call(document.querySelectorAll('.brand'), function (b) {
        b.innerHTML = '';
        var logo = el('img', 'brand-logo');
        logo.src = 'img/logo.png';
        b.appendChild(logo);
        b.appendChild(el('span', 'brand-tv', 'TV'));
      });
    };
    img.src = 'img/logo.png';
  }

  function syncUpdateSetting() {
    if (typeof Launcher !== 'undefined' && Launcher.setUpdates) Launcher.setUpdates(Settings.get('updates') !== 'off');
  }

  /** The app's state for the diagnostics log. */
  function diagState() {
    var o = { screen: screen, loadingFeed: loadingFeed, queuedFeed: !!queuedFeed, seeking: !!pending,
      settings: { hdr: Settings.get('hdr'), audio: Settings.get('audio'), subtitles: Settings.get('subtitles'), timing: Settings.get('timing') } };
    if (feedsCtx) {
      o.video = { contentId: feedsCtx.contentId, live: !!feedsCtx.live, feeds: feedsCtx.feeds.length, index: feedsCtx.index,
        playing: feedsCtx.playing, off: Object.keys(feedsCtx.off || {}) };
    }
    return o;
  }

  /** Start-up's result for the diagnostics upload, with the time since the launch began. */
  /*
   * F1 TV's config and the sign-in at start, tried again while the network isn't there: a TV that woke before its Wi-Fi
   * went to the sign-in screen with "Startup problem: Failed to fetch" and a pairing code, also with its device key
   * saved, and only a restart got it out. Again after 2, 4, 8, 15, then every 30 s, saying so on the start screen.
   */
  var CONNECT_WAITS = [2000, 4000, 8000, 15000, 30000];
  function connect(n) {
    return F1Api.refreshConfig().then(function () { return ensureSession(); }).then(function (ok) {
      $('start-status').textContent = '';
      return ok;
    }, function (e) {
      if (!networkTrouble(e)) throw e;
      diag('app.startup-waits', { error: e, attempt: n + 1 }, 'warn');
      $('start-status').textContent = 'Can\'t reach F1 TV. Check the TV\'s internet connection. Trying again…';
      return new Promise(function (resolve) { setTimeout(resolve, CONNECT_WAITS[Math.min(n, CONNECT_WAITS.length - 1)]); })
        .then(function () { return connect(n + 1); });
    });
  }

  /** The network's trouble, not an answer: offline, no answer (in time), or a server failure. */
  function networkTrouble(e) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
    var code = typeof Failure !== 'undefined' ? Failure.info(e).code : null;
    return code === 'NETWORK_ERROR' || !!(e && e.timedOut);
  }

  function diagStarted(outcome, noHome) {
    if (typeof DiagUpload === 'undefined') return;
    var t0 = 0;
    try { t0 = performance.timing.navigationStart; } catch (e) { /* unknown */ }
    DiagUpload.started(outcome, t0 && !noHome ? Date.now() - t0 : null);
  }

  function boot() {
    syncUpdateSetting();
    useLogo();
    setHints($('feeds-hint'), [['ud', 'Choose'], ['OK', 'Watch'], ['back', 'Back']]);
    setHints($('chart-hint'), [['lr', 'Round'], ['ud', 'Drivers / constructors'], ['back', 'Back']]);
    Keys.register();
    document.addEventListener('keydown', onKey);
    document.addEventListener('keyup', onKeyUp);
    document.addEventListener('visibilitychange', applyDownloadedUpdate);
    document.addEventListener('visibilitychange', onVisibility);
    setInterval(applyDownloadedUpdate, 1000);
    tickClock();
    setInterval(tickClock, 15000);
    setInterval(updateOsd, 500);

    Player.on('error', function (msg, info) {
      diag('player.error', { message: msg, code: info, stream: diagStream(Player.stream()) }, 'error');
      $('spinner').classList.add('hidden');
      // A network or licence-server error while loading: remembered for the load catch/start watch, which count the
      // failure once native preparation settles (its timeout or open error would otherwise take the blame).
      var cur = Player.stream();
      if (cur && failureCause(null, info, msg) === 'transient') cur.unclearCause = true;
      // Loading errors are handled (and told) by the load catch/start watch, once native preparation settles.
      if (screen !== 'player' || loadingFeed) return;
      recover({ phase: 'play', stream: cur, known: info, message: msg, opts: {}, index: feedsCtx.index, multiview: feedsCtx.multiview,
        unclear: backRecently() });
    });
    // During a jump the pending-seek logic owns the spinner (it waits a moment before showing it).
    var stallSince = 0;   // buffering while playing (not while loading or jumping), for the diagnostics log
    Player.on('buffering', function (b) {
      if (!pending) $('spinner').classList.toggle('hidden', !b);
      dplay('buffering', b, !!pending || loadingFeed);
      if (b && !stallSince && !pending && !loadingFeed) stallSince = Date.now();
      if (!b && stallSince) {
        var ms = Date.now() - stallSince;
        stallSince = 0;
        if (ms >= 2000) diag('player.stall', { ms: ms, position: Player.position(), stream: diagStream(Player.stream()) });
        else if (ms >= 500) diagTrail('player.buffering', { ms: ms });
      }
    });
    if (typeof Diag !== 'undefined') Diag.provide('app', diagState);
    setInterval(checkPending, 100);
    Player.on('ended', function () {
      var s = Player.stream();
      if (s) s.capsEnded = true;
      Caps.crashEnd();
      if (screen !== 'player' || upNext) return;   // the "Next" / "Broadcast ended" card is counting down already
      if (!offerNextPart(stopPlayer)) stopPlayer();
    });
    Player.on('subtitle', showSubtitle);
    setInterval(timingTick, 250);   // often, so the session clock ticks with the on-screen one
    setInterval(saveProgress, 30000);
    setInterval(saveWatching, 3000);
    setInterval(checkNextPart, 2000);
    setInterval(function () {
      if (screen === 'browse' && currentPage && currentPage.kind === 'home' && grid && !dialog) refreshPage(currentPage);
    }, 120000);

    show('start');
    noteRelaunch();
    // Update checks from the start, also while sign-in or the network still holds the app (a fix may be waiting).
    checkForUpdate();
    // Confirmed once the boot screen is up, before any network-dependent startup (an offline TV must not roll back a good
    // version). The helper is not waited for: one that never answers (#7, a 2026 M80H) kept the app on "Startup
    // problem" and the launcher reloading it every 30 s. Without it the app plays what needs no helper (js/ways.js).
    if (typeof Launcher !== 'undefined') {
      // What failed is diagnosed and reported by StreamProxy (helper.unreachable).
      StreamProxy.ensure().catch(function (e) { diag('helper.down', { error: e }, 'warn'); });
    }
    Promise.resolve()
      .then(function () { launcherReady(); reportFailedStarts(); return Player.init($('video'), $('av-player')); })
      .then(function () { return connect(0); })
      .then(function (ok) {
        // Sign-in has no time to Home.
        if (!ok) return F1Api.refreshLocation().then(function () { showLogin(); diagStarted('ok', true); });
        enterBrowse(function () {
          diagStarted('ok');
          // Not over a resumed video: the question waits for a start that shows Home.
          if (!resumeWatching()) askDiagnosticsOnce();
        });
      })
      .catch(function (e) {
        diag('app.startup-failed', { error: e }, 'error');
        showLogin('The app could not start. ' + plainReason(e));
        diagStarted('failed');
      });
  }

  if (typeof Launcher !== 'undefined') boot();
  else window.addEventListener('load', boot);
})();
