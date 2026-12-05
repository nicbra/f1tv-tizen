const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

/*
 * Boots the whole app (app.js with the real api.js parsing, timing.js, focus.js, keys.js, settings.js
 * and upnext.js) on a small fake DOM with fake timers, and drives it with remote keys. The network,
 * sign-in, statistics and the video player are stubs the tests control.
 */

// ---------- a small DOM: what app.js uses ----------

// The classes index.html starts each element with ("spinner hidden", "dialog hidden", ...).
const INITIAL_CLASS = {};
for (const m of readFileSync('app/index.html', 'utf8').matchAll(/<\w+\b([^>]*)>/g)) {
  const id = /\sid="([^"]+)"/.exec(m[1]), cls = /\sclass="([^"]*)"/.exec(m[1]);
  if (id) INITIAL_CLASS[id[1]] = cls ? cls[1] : '';
}

function makeDom() {
  const byId = {};
  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = []; this.parentNode = null; this.style = { setProperty(k, v) { this[k] = String(v); } }; this.className = ''; this.ownText = '';
      this.attrs = {}; this.html = ''; this.listeners = {};
      this.offsetTop = 0; this.offsetHeight = 0; this.offsetWidth = 0; this.clientHeight = 1000;
      this.scrollHeight = 0; this.scrollTop = 0;
      // A <video> as far as the real player.js reads it (the options.av tests).
      if (this.tagName === 'VIDEO') {
        Object.assign(this, { currentTime: 0, paused: true, muted: false, readyState: 0, buffered: { length: 0, end: () => 0 }, textTracks: [],
          play() { this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; }, load() {},
          getVideoPlaybackQuality: () => ({ totalVideoFrames: 0, droppedVideoFrames: 0 }), removeAttribute() {} });
      }
    }
    get classList() {
      const e = this, list = () => e.className.split(/\s+/).filter(Boolean);
      return {
        contains: (c) => list().includes(c),
        add: (...cs) => { e.className = [...new Set(list().concat(cs))].join(' '); },
        remove: (...cs) => { e.className = list().filter((x) => !cs.includes(x)).join(' '); },
        toggle: (c, force) => {
          const on = force === undefined ? !list().includes(c) : !!force;
          if (on) e.classList.add(c); else e.classList.remove(c);
          return on;
        }
      };
    }
    get textContent() { return this.ownText + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) {
      this.children.forEach((c) => { c.parentNode = null; });
      this.children = [];
      this.ownText = v == null ? '' : String(v);
      this.html = '';
    }
    get innerHTML() { return this.html; }
    set innerHTML(v) { this.textContent = ''; this.html = String(v); }
    get id() { return this.attrs.id || ''; }
    set id(v) { this.attrs.id = v; byId[v] = this; }
    appendChild(c) {
      if (c.parentNode) c.parentNode.removeChild(c);
      c.parentNode = this;
      this.children.push(c);
      return c;
    }
    insertBefore(c, ref) {
      if (c.parentNode) c.parentNode.removeChild(c);
      c.parentNode = this;
      const i = ref ? this.children.indexOf(ref) : -1;
      if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
      return c;
    }
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      c.parentNode = null;
      return c;
    }
    get nextSibling() {
      const p = this.parentNode;
      return p ? p.children[p.children.indexOf(this) + 1] || null : null;
    }
    setAttribute(k, v) { if (k === 'class') this.className = String(v); else this.attrs[k] = String(v); }
    getAttribute(k) { return k === 'class' ? this.className : (k in this.attrs ? this.attrs[k] : null); }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    removeEventListener(t, fn) { const l = this.listeners[t] || []; if (l.includes(fn)) l.splice(l.indexOf(fn), 1); }
    cloneNode() { return new El(this.tagName); }
    descendants() { return this.children.flatMap((c) => [c, ...c.descendants()]); }
    querySelectorAll(sel) { const c = sel.replace(/^\./, ''); return this.descendants().filter((e) => e.classList.contains(c)); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }
  const body = new El('body');
  const listeners = {};
  const document = {
    body,
    getElementById: (id) => {
      if (!byId[id]) { const e = new El(id === 'video' ? 'video' : 'div'); e.id = id; e.className = INITIAL_CLASS[id] || ''; body.appendChild(e); }
      return byId[id];
    },
    createElement: (t) => new El(t),
    createElementNS: (ns, t) => new El(t),
    createTextNode: (t) => { const e = new El('#text'); e.ownText = String(t); return e; },
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    querySelector: (sel) => body.querySelector(sel),
    addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
    listeners
  };
  return { document, El };
}

// ---------- fake timers and clock ----------

const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(setImmediate); };

function makeClock(start) {
  let now = start, seq = 0;
  const timers = [];
  const add = (fn, ms, every) => {
    const t = { id: ++seq, fn, at: now + Math.max(0, +ms || 0), every: every ? Math.max(1, +ms || 1) : 0 };
    timers.push(t);
    return t.id;
  };
  const clear = (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); };
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(now); }
    static now() { return now; }
  }
  /** Runs every timer due within ms, in order, letting promises settle between them. */
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      await settle();
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      now = Math.max(now, due.at);
      if (due.every) due.at += due.every; else clear(due.id);
      due.fn();
    }
    now = end;
    await settle();
  }
  return { setTimeout: (fn, ms) => add(fn, ms, false), clearTimeout: clear,
    setInterval: (fn, ms) => add(fn, ms, true), clearInterval: clear, Date: FakeDate, advance, jump: (ms) => { now += ms; timers.forEach((t) => { t.at += ms; }); }, now: () => now };
}

/** A promise the test resolves or rejects later. */
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

// ---------- F1 TV data ----------

const NOW = Date.parse('2026-10-28T20:00:00Z');
const RACE_START = Date.parse('2025-12-07T13:00:00Z') / 1000;

const tileItem = (id, title, subtype, extra) => ({
  metadata: Object.assign({ contentId: id, contentType: 'VIDEO', title, titleBrief: title, contentSubtype: subtype || 'REPLAY', pictureUrl: 'art-' + id,
    emfAttributes: { Meeting_Name: 'Abu Dhabi Grand Prix' } }, extra),
  actions: [{ uri: '/2.0/R/ENG/WEB_DASH/ALL/CONTENT/VIDEO/' + id }]
});
const pageItem = (title, uri) => ({ metadata: { title, contentType: 'BUNDLE' }, actions: [{ uri }] });
const rail = (label, items) => ({ layout: 'horizontal_thumbnail', metadata: { label }, retrieveItems: { resultObj: { containers: items } } });

const meetingItem2 = (key, name, country, uri, start, end, round) => ({ metadata: { title: name, emfAttributes: { MeetingKey: key,
  Meeting_Name: name, Meeting_Country_Name: country, Meeting_Start_Date: start, Meeting_End_Date: end, Championship_Meeting_Ordinal: round } },
  actions: [{ uri }] });
const liveEvent = (id, title, house, start) => ({ id, metadata: { contentId: id, titleBrief: title, contentSubtype: 'LIVE', externalId: house,
  emfAttributes: { Series: 'FORMULA 1', sessionStartDate: String(start * 1000), sessionEndDate: String((start + 7200) * 1000),
    Meeting_Name: 'United States Grand Prix', MeetingKey: '1297' } } });
const meetingItem = (key, name, uri) => ({ metadata: { title: name, emfAttributes: { MeetingKey: key, Meeting_Name: name,
  Meeting_Start_Date: '2025-12-05T00:00:00Z', Meeting_End_Date: '2025-12-07T23:59:59Z' } }, actions: [{ uri }] });
const event = (id, title, house, start) => ({ id, metadata: { contentId: id, titleBrief: title, contentSubtype: 'REPLAY', externalId: house,
  emfAttributes: { Series: 'FORMULA 1', sessionStartDate: String(start * 1000), Meeting_Name: 'Abu Dhabi Grand Prix', MeetingKey: '1252' } } });
const PAGES = {
  '/home': [rail('Latest', [tileItem(101, 'Race'), tileItem(103, 'Qualifying'), tileItem(102, ' McLaren', 'SHOW'),
    tileItem(104, 'Pre-Race Show'), tileItem(106, 'Practice 1', 'LIVE')])],
  '/archive': [rail('Seasons', [pageItem('2025 Season', '/PAGE/2025')])],
  '/season': [rail('Season', [
    meetingItem2('1297', 'United States Grand Prix', 'United States', '/PAGE/1297', '2026-10-23T00:00:00Z', '2026-10-25T23:59:59Z', '19'),
    meetingItem2('1300', 'Mexico City Grand Prix', 'Mexico', '/PAGE/1300', '2026-10-30T00:00:00Z', '2026-11-01T23:59:59Z', '20')])],
  // The US weekend: its race was LIVE when the list was fetched (the list has stayed open since).
  '/PAGE/1297': [{ layout: 'interactive_schedule', retrieveItems: { resultObj: { containers: [{ eventName: 'ALL', events: [
    liveEvent(105, 'Race', 'FOM_SESSION_11396', Date.parse('2026-10-25T19:00:00Z') / 1000)] }] } } }],
  '/PAGE/2025': [rail('Meetings', [meetingItem('1252', 'Abu Dhabi Grand Prix', '/PAGE/1252')])],
  '/PAGE/1252': [{ layout: 'interactive_schedule', retrieveItems: { resultObj: { containers: [{ eventName: 'ALL', events: [
    event(104, 'Pre-Race Show', 'FOM_SESSION_9839001', RACE_START - 3600), event(101, 'Race', 'FOM_SESSION_9839', RACE_START - 300)] }] } } }]
};

const session = (key, title, start) => ({ Series: 'FORMULA 1', MeetingKey: '1252', MeetingSessionKey: key, Meeting_Name: 'Abu Dhabi Grand Prix',
  sessionStartDate: String(start * 1000), sessionEndTime: '2025-12-07T19:00:00+04:00' });
const feeds = [
  { title: 'F1 LIVE', identifier: 'PRES', type: 'additional', channelId: 1033, playbackUrl: 'CONTENT/PLAY?channelId=1033&contentId=101' },
  { title: 'INTERNATIONAL', identifier: 'WIF', type: 'additional', channelId: 1025, playbackUrl: 'CONTENT/PLAY?contentId=101' },
  { title: 'VER', identifier: 'OBC', type: 'obc', channelId: 1009, racingNumber: 1, teamName: 'Red Bull Racing', hex: '#3671C6',
    driverFirstName: 'Max', driverLastName: 'Verstappen', playbackUrl: 'CONTENT/PLAY?channelId=1009&contentId=101' }
];

const VIDEOS = {
  101: { contentId: 101, title: '2025 Abu Dhabi Grand Prix', titleBrief: 'Race', contentSubtype: 'REPLAY', year: '2025', duration: 7500,
    uiDuration: '02:05:00', emfAttributes: session('9662', 'Race', RACE_START), additionalStreams: feeds },
  103: { contentId: 103, title: '2025 Abu Dhabi GP - Qualifying', titleBrief: 'Qualifying', contentSubtype: 'REPLAY', year: '2025',
    duration: 4600, emfAttributes: session('9658', 'Qualifying', RACE_START - 86400), additionalStreams: feeds },
  // An archived pre-race show, whose next part is the race.
  104: { contentId: 104, title: 'Pre-Race Show - Abu Dhabi', titleBrief: 'Pre-Race Show', contentSubtype: 'REPLAY', year: '2025',
    duration: 3600, externalId: 'FOM_SESSION_9839001', emfAttributes: Object.assign(session('9661', 'Pre-Race Show', RACE_START - 3600),
      { multipartEvent: 'true', multipartEventNextHouseId: 'FOM_SESSION_9839' }) },
  // The US race, a replay by now.
  105: { contentId: 105, title: '2026 United States Grand Prix', titleBrief: 'Race', contentSubtype: 'REPLAY', year: '2026', duration: 7700,
    emfAttributes: Object.assign(session('11396', 'Race', 1792954800), { MeetingKey: '1297', Meeting_Name: 'United States Grand Prix' }),
    additionalStreams: feeds },
  // A live session (Mexico FP1), with the usual feeds.
  106: { contentId: 106, title: '2026 Mexico City GP - Practice 1', titleBrief: 'Practice 1', contentSubtype: 'LIVE', year: '2026',
    emfAttributes: Object.assign(session('11400', 'Practice 1', NOW / 1000 - 1800), { MeetingKey: '1300', Meeting_Name: 'Mexico City Grand Prix',
      sessionEndDate: String(NOW - 600000) }),   // scheduled to have ended 10 min ago: it overruns
    additionalStreams: feeds },
  // A show of the weekend: no session, no video clock (DASH).
  102: { contentId: 102, title: 'Lap of Luxury: McLaren', titleBrief: ' McLaren', contentSubtype: 'SHOW', year: '2026', duration: 600,
    emfAttributes: { Series: 'FORMULA 1', MeetingKey: '1294', Meeting_Name: 'Spanish Grand Prix', ContentCategory: 'EPISODIC' } }
};

// Where each video's picture starts in real time: the race video opens 15 min before the start.
const CLOCKS = { 101: RACE_START - 900, 103: RACE_START - 86400 - 900, 102: 0, 104: RACE_START - 3600, 105: 1792954800 - 900 };

const TIMING_INDEX = { Meetings: [{ Key: 1252, Sessions: [{ Key: 9658, Name: 'Qualifying', Path: '2025/q/' }, { Key: 9662, Name: 'Race', Path: '2025/race/' }] }] };

// ---------- the app ----------

async function boot(options = {}) {
  // options.mvSoftware: this TV decodes the H.264 multiview's small feeds in software (our own decoder).
  const mvSoft = { starts: [], stops: 0, places: [], supported: () => !!options.mvSoftware,
    start(o) { mvSoft.starts.push(o); return Promise.resolve(); }, stop() { mvSoft.stops++; return Promise.resolve(); },
    place(r) { mvSoft.places.push(r); }, running: () => false, status: () => null };
  const clock = makeClock(options.now || NOW);
  const pages = Object.assign({}, PAGES, options.pages);
  const { document } = makeDom();
  // options.store: what an earlier run left in localStorage (a restart).
  const store = Object.assign({ 'f1tv.settings': JSON.stringify(options.settings || {}) }, options.store);
  const windowListeners = {};
  const exits = [];
  const auth = { token: null, pairing: null, cancelled: 0 };
  const net = {
    // Each returns a promise; tests replace them to hold or fail requests.
    page: (uri) => Promise.resolve(pages[uri] || []),
    video: (id) => Promise.resolve({ metadata: JSON.parse(JSON.stringify(VIDEOS[id])) }),
    play: options.play || Object.assign((id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'HLS' }), { plain: true }),
    info: options.info || ((url) => {
      // The stream helper's player_tm multiview plays the race's timeline (101).
      const id = /^http:\/\/127\.0\.0\.1:18765\/stitch\//.test(url) ? '101' : /cdn\/(\d+)\//.exec(url)[1];
      // Live: a DVR window of the last hour, on the wall clock.
      if (id === '106') return Promise.resolve({ dynamic: true, windowStart: 1000, windowEnd: 4600, delay: 25, marks: [], epochAtZero: NOW / 1000 - 4600 });
      return Promise.resolve({ dynamic: false, windowStart: 0, windowEnd: 7200, delay: 25, marks: [], epochAtZero: CLOCKS[id] });
    }),
    resume: () => Promise.resolve(0),
    login: () => Promise.resolve(),
    standings: () => Promise.resolve({ round: 19, drivers: [
      { pos: 1, code: 'NOR', first: 'Lando', last: 'Norris', team: 'McLaren', teamId: 'mclaren', points: 323, wins: 6, id: 'norris', number: '4' },
      { pos: 2, code: 'PIA', first: 'Oscar', last: 'Piastri', team: 'McLaren', teamId: 'mclaren', points: 300, wins: 5, id: 'piastri', number: '81' }] }),
    season: () => Promise.resolve([])
  };
  const requests = [], saved = [], combos = [];
  // The timing worker: tests mark it loaded and answer its queries with timing.state(path, t).
  // timing.hold keeps the worker's answers in timing.held, to arrive whenever the test calls them.
  const timing = { workers: [], held: [], hold: false, state: () => null,
    loaded() { const w = timing.workers.at(-1); w.onmessage({ data: { type: 'loaded', info: {} } }); } };
  class Worker {
    constructor(src) { this.src = src; this.sent = []; timing.workers.push(this); }
    postMessage(m) {
      this.sent.push(m);
      if (m.cmd === 'load') this.path = m.path;
      if (m.cmd === 'stop') this.path = null;
      if (m.cmd === 'query') {
        const path = this.path;
        // As the worker: the state at t, its session clock as at clockT (the clock graphic runs further behind).
        const answer = () => {
          const s = path ? timing.state(path, m.t) : null, c = s && m.clockT != null ? timing.state(path, m.clockT) : null;
          if (c) Object.assign(s, { remaining: c.remaining, part: c.part, beforeStart: c.beforeStart });
          return s;
        };
        const reply = () => this.onmessage({ data: { type: 'state', id: m.id, state: answer() } });
        if (timing.hold) timing.held.push(reply); else Promise.resolve().then(reply);
      }
    }
  }
  const uploads = [];
  const fetch = async (url, init) => {
    requests.push(url);
    // The diagnostics server: down unless the test answers (it isn't deployed yet either).
    if (/^https:\/\/diag\.example\//.test(url)) {
      uploads.push({ url, method: init.method, headers: init.headers, body: init.body && JSON.parse(init.body) });
      if (!options.uploadAnswer) throw new TypeError('Failed to fetch');
      const r = options.uploadAnswer(url, init);
      return { status: r.status, headers: { get: () => null }, text: async () => JSON.stringify(r.body || {}) };
    }
    if (/127\.0\.0\.1:18765\/launcher\/check/.test(url) && options.launcherResult) return { ok: true, json: async () => options.launcherResult };
    if (/127\.0\.0\.1:18765\/launcher\/info/.test(url) && options.launcherInfo) return { ok: true, json: async () => options.launcherInfo };
    if (/127\.0\.0\.1:18765\/launcher\/ack/.test(url)) return { ok: true, json: async () => ({ ok: true }) };
    if (/api\.github\.com\/repos\/nicbra\/f1tv-tizen\/releases\?/.test(url) && options.releases) {
      return { ok: true, json: async () => options.releases };
    }
    if (/127\.0\.0\.1:18765\/ping/.test(url)) return { ok: true, status: 200, text: async () => 'ok' };   // the stream helper
    // options.fetch(url): an answer of the test's own, or null.
    const own = options.fetch && options.fetch(url, init);
    if (own) return Object.assign({ ok: true, status: 200, url }, own);
    if (/livetiming.*\/2025\/Index\.json$/.test(url)) return { ok: true, status: 200, text: async () => JSON.stringify(TIMING_INDEX) };
    return { ok: false, status: 404, text: async () => '' };
  };

  // The video player: loads resolve unless the test holds them; positions move only when the test says.
  // frames: decoded frames, as Shaka counts them (a number, from 0 at each load), or null (AVPlay counts none).
  const player = {
    current: null, engine: null, pos: 0, paused: false, loads: [], listeners: {}, hold: null, frames: null, comboSwitches: [], prepared: [],
    comboPrepare(ks) { player.prepared.push(Array.from(ks)); },
    init: async () => {},
    hdrCapable: () => !!options.hdrCapable,
    cencCapable: () => !!options.capsRouting && context.Caps.browser('cenc') !== false,
    // Which multiview pictures the TV decodes (all by default): (width, height, hdr) => boolean.
    hevcDecodes: (w, h, hdr) => (options.hevcDecodes ? options.hevcDecodes(w, h, hdr) : true),
    kind: 'shaka',   // or 'avplay': which engine the stub plays as, for a stream without a way (capsPath)
    // Engines that can't play until the app restarts (player.js engineLost): AVPlay's hangs.
    lost: {},
    engineOpen: (name) => !player.lost[name],
    engineLost: (name) => { player.lost[name] = true; },
    // As player.js choose(): the engine of the way the app chose (js/ways.js), else player.kind.
    engineFor: (s) => (s && s.capsPath && context.Ways.engine(s.capsPath)) || (options.capsRouting ? (s.cenc && !s.cencAvplay ? 'shaka' : 'avplay') : player.kind),
    load(s, start) {
      player.current = s;
      // As player.js: encrypted HDR and 4K HDR multiviews report the 5.1 commentaries they added (player.surround),
      // unless asked for none.
      if (s.hdrEncrypted || (s.grid && s.hdr)) s.surround = s.noSurround ? 0 : (player.surround || 0);
      player.engine = player.engineFor(s);
      player.pos = start || 0;
      player.paused = false;
      if (player.frames != null) player.frames = 0;
      player.loads.push({ url: s.url, start });
      return player.hold ? player.hold.promise : Promise.resolve();
    },
    // Shaka switches in the background: on failure the previous feed plays on as the current
    // stream, and a viewer's pause carries over. AVPlay reopens, playing.
    switchTo(s, start) {
      // A feed of the combined master (js/combo.js): a variant switch in the same player, from where it is.
      if (s.comboSwitch) {
        player.comboSwitches.push(s.combo.k);
        if (options.comboFails && options.comboFails(s)) return Promise.reject(Object.assign(new Error('COMBO: the new feed did not show'), { code: 'COMBO' }));
        player.current = s;
        return Promise.resolve();
      }
      // AVPlay reopens: the new stream replaces the old one (a failure leaves nothing playing).
      if (player.engineFor(s) === 'avplay') return player.load(s, start);
      // Shaka: the old feed (its position and pause) stays current until the new one runs.
      const prev = player.current;
      if (s.grid && s.hdr) s.surround = s.noSurround ? 0 : (player.surround || 0);   // (as load: a multiview's 5.1)
      player.current = s;
      player.loads.push({ url: s.url, start });
      return (player.hold ? player.hold.promise : Promise.resolve()).then(() => {
        player.pos = start || 0;
        if (player.frames != null) player.frames = 0;
      }, (e) => { player.current = prev; throw e; });
    },
    unload: () => { player.engine = null; return player.unloadHold ? player.unloadHold.promise : Promise.resolve(); },
    setGridRect(r) { player.gridRect = r; },
    stream: () => player.current,
    engineName: () => player.engine,
    audioChannels: () => (player.engine && player.channels) || null,
    exactPosition: () => player.pos,
    position: () => (player.engine ? player.pos : 0),
    decodedFrames: () => (player.engine ? player.frames : null),
    // player.live: a live stream with an hour of DVR window up to its live edge (window positions 1000-4600).
    range: () => (!player.engine ? { start: 0, end: 0 } : player.live ? { start: 1000, end: player.liveAhead != null ? player.pos + player.liveAhead : 4600 } : { start: 0, end: 7200 }),
    // player.buffered: seconds buffered ahead (10 by default; 0: no data arrived).
    bufferedEnd: () => player.pos + (player.buffered == null ? 10 : player.buffered),
    // player.reloadedMs: when the engine loaded a frozen start again (player.js reloadIfFrozen).
    reloadedSince: (t) => (player.reloadedMs || 0) >= t,
    reloadedAt: () => player.reloadedMs || 0,
    // How a feed switch plays (player.js switchKind): 'reopen' (the playing one stops first: the Dolby rule) when the
    // test says so (player.reopen(stream)), else 'swap' (beside the playing one).
    switchKind: (s) => (player.reopen && player.reopen(s) ? 'reopen' : 'swap'),
    // As player.js (js/failure.js), and an error's own `info` ({ code, platform }) for the errors tests make.
    errorInfo: (e) => (e && e.info) || context.Failure.info(e),
    isLive: () => !!player.engine && !!player.live,
    isPaused: () => !!player.engine && player.paused,
    // player.viewerPaused: the viewer's own pause where it differs from the element's (Shaka, while reloading).
    isViewerPaused: () => !!player.engine && (player.viewerPaused != null ? player.viewerPaused : player.paused),
    togglePause() { player.paused = !player.paused; },
    seekTo(p) { player.pos = p; },
    seekBy(d) { player.pos += d; },
    seekGrid: () => null,
    // Like the real player, the clock comes from the last stream loaded, even while the next one loads.
    wallClock(pos, info) {
      info = info || (player.current && player.current.info);
      return info && info.epochAtZero > 1e9 ? info.epochAtZero + pos : null;
    },
    positionAt: (wall, info) => (info && info.epochAtZero > 1e9 ? wall - info.epochAtZero : null),
    tracks: () => player.trackList || { audio: [], text: [] },
    chosen: [],
    setAudio(l) { player.chosen.push(['audio', l]); }, setSubtitles(l) { player.chosen.push(['subtitles', l]); },
    // As player.js: an onboard's sound has a setting of its own (team radio by default).
    audioSetting: () => (player.current && player.current.onboardSound ? 'onboardAudio' : 'audio'),
    wantedAudio: () => context.Settings.get(player.audioSetting()),
    // player.soundPlaying: the language the engine says plays (null: it doesn't say).
    playingAudio: () => (player.engine ? player.soundPlaying || null : null),
    sameLang(a, b) { const l3 = { en: 'eng', de: 'deu', fr: 'fra', tea: 'teamradio' }; return !!a && !!b && (l3[a] || a) === (l3[b] || b); },
    on(name, fn) { if (options.bootThrows) throw Error('broken synchronous boot'); player.listeners[name] = fn; }
  };

  const stats = {
    driverStandings: () => net.standings(), lastRace: async () => ({ round: 19, name: 'United States GP' }),
    constructorStandings: async () => [{ pos: 1, points: 623, wins: 11, id: 'mclaren', name: 'McLaren' }],
    driverInfo: async () => ({}), seasonProgress: async () => ({ rounds: [], drivers: {}, teams: {} }),
    driverSeason: () => net.season(), summary: () => ({ wins: 0, podiums: 0, poles: 0, fastestLaps: 0, best: null, avg: null, dnfs: 0 })
  };
  const localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; } };
  const context = vm.createContext({
    document,
    ...(options.launcher ? { Launcher: options.launcher, StreamProxy: { ensure: options.ensure || (async () => true), isDown: options.helperDown || (() => false), diagnosis: options.diagnosis || (() => null) } } : {}),
    ...(options.diag ? { Diag: options.diag } : {}),
    // js/combo.js: options.combo(list) answers a build (the combined master of a video's feeds).
    ...(options.combo ? { FeedCombo: { TAG: 100, feedOf: (t) => t.bandwidth % 100, build: async (list, o) => { combos.push({ list, o }); return options.combo(list, o); } } } : {}),
    window: { addEventListener: (t, fn) => { const prev = windowListeners[t]; windowListeners[t] = prev ? (...a) => { prev(...a); return fn(...a); } : fn; }, localStorage },
    localStorage,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, setInterval: clock.setInterval, clearInterval: clock.clearInterval,
    Date: clock.Date, Math, JSON, Promise, encodeURIComponent, decodeURIComponent, URL, Worker, fetch,
    Image: class { set src(v) { this._src = v; } },
    qrcode: () => ({ addData() {}, make() {}, createImgTag: () => '<img>' }),
    tizen: { application: { getCurrentApplication: () => ({ appInfo: { version: '1.0.0' }, exit: () => exits.push(clock.now()) }) } },
    XMLHttpRequest: class {
      open(method, url) { this.url = url; }
      // app/PRIVACY.md (Read more in the diagnostics question), else the install marker.
      send() {
        this.status = 200;
        this.responseText = this.url === 'PRIVACY.md' ? readFileSync('app/PRIVACY.md', 'utf8') : options.installMarker || '';
        this.onload();
      }
    },
    Auth: options.signedOut ? {
      // Not paired: pairing shows a code and waits; tests resolve auth.pairing to sign in.
      token: () => auth.token, profile: () => (auth.token ? { firstName: 'Nicholas', lastName: '' } : {}), renew: async () => null,
      clear() { auth.token = null; }, pairUrl: (c) => 'https://f1tv.formula1.com/tv?pin=' + c, PAIR_PAGE: 'https://f1tv.formula1.com/tv',
      pair(onCode) {
        auth.pairing = deferred();
        Promise.resolve().then(() => onCode('AB12CD'));
        return Object.assign(auth.pairing.promise.then((t) => { auth.token = t; return t; }), { cancel() { auth.cancelled++; } });
      }
    } : { token: () => 'TOKEN', profile: () => ({ firstName: 'Nicholas', lastName: '' }), renew: async () => 'TOKEN', clear() {},
      pair: () => Object.assign(new Promise(() => {}), { cancel() {} }), pairUrl: () => '', PAIR_PAGE: 'https://f1tv.formula1.com/tv' },
    Stats: stats,
    // The HEVC heights in a stream's master playlist (multiview layouts need theirs).
    HdrStream: { heights: async (url, range) => (options.heights ? options.heights(url, range) : [270, 360, 540, 720, 1080, 1620, 2160]),
      // A multiview from F1's player_tm feeds (options.tmGrid: what the helper answers).
      tmGrid: (...a) => (options.tmGrid ? options.tmGrid(...a) : Promise.reject(new Error('no player_tm grid'))) },
    Updates: { check: async () => ({}), status: () => ({ page: 'https://github.com/nicbra/f1tv-tizen', current: '1.0.0' }),
      installedBy: () => 'apps2samsung' },
    // options.av: the real player.js on that fake AVPlay instead of the Player stub.
    Player: options.av ? undefined : player,
    // The H.264 multiview's small feeds (js/mvsoft.js): what the app asks of them.
    MvSoftware: mvSoft
  });
  // What a failure means (js/failure.js): the app and the real player read it, the stub's errorInfo too.
  vm.runInContext(readFileSync('app/js/failure.js', 'utf8'), context, { filename: 'failure.js' });
  vm.runInContext(readFileSync('app/js/ways.js', 'utf8'), context, { filename: 'ways.js' });
  vm.runInContext(readFileSync('app/js/caps.js', 'utf8'), context, { filename: 'caps.js' });
  // options.realDiag: the real diagnostics log, recording as on personal TV builds, loaded before the other
  // scripts as in index.html (they register their state with it as they load).
  if (options.realDiag) {
    vm.runInContext('var DIAG_BUILD = { record: true, label: "test", server: "https://diag.example/diag/v1" };', context);
    vm.runInContext(readFileSync('app/js/diag.js', 'utf8'), context, { filename: 'diag.js' });
  }
  // options.uploads: the real diagnostics upload and attempt tracker (the viewer's answer is in options.settings).
  if (options.uploads) {
    // A build with a diagnostics server (options.noServer: one without, like a fork's).
    if (!options.realDiag) vm.runInContext(options.noServer ? 'var DIAG_BUILD = { record: false };' : 'var DIAG_BUILD = { record: false, server: "https://diag.example/diag/v1" };', context);
    context.window.crypto = { getRandomValues: (a) => require('node:crypto').randomFillSync(a) };
    // In index.html's order: settings.js first (loaded again below; harmless).
    for (const f of ['settings.js', 'diag-upload.js', 'diag-play.js']) vm.runInContext(readFileSync('app/js/' + f, 'utf8'), context, { filename: f });
  }
  if (options.av) {
    class SimpleTextDisplayer { append() {} }
    // Shaka as far as player.js asks while loading: options.shakaLoad(url, start) decides (none: it can't load).
    class ShakaPlayer {
      constructor() { (context.shakaLoads = context.shakaLoads || []); }
      attach() { return Promise.resolve(); } resetConfiguration() {} configure() {}
      load(url, start) {
        context.shakaLoads.push(url);
        return options.shakaLoad ? options.shakaLoad(url, start) : Promise.reject(new Error('no Shaka in this test'));
      }
      getNetworkingEngine() { return { registerRequestFilter() {}, registerResponseFilter() {} }; }
      getBufferedInfo() { return { video: [{ start: 0, end: 10 }] }; }
      getAudioLanguages() { return []; } getTextLanguages() { return []; } getTextTracks() { return []; } getVariantTracks() { return []; }
      getManifest() { return { variants: [] }; } getStats() { return { estimatedBandwidth: NaN }; }
      seekRange() { return { start: 0, end: 7200 }; } isLive() { return false; } getPlaybackRate() { return 1; } trickPlay() {} cancelTrickPlay() {}
      selectAudioLanguage() {} selectTextLanguage() {} setTextTrackVisibility() {} selectVariantTrack() {} selectTextTrack() {}
      addEventListener() {} unload() { return Promise.resolve(); }
    }
    Object.assign(context, { webapis: { avplay: options.av }, atob, btoa, Uint8Array, MediaSource: { isTypeSupported: () => false },
      shaka: { polyfill: { installAll() {} }, Player: ShakaPlayer, text: { SimpleTextDisplayer }, net: { NetworkingEngine: { RequestType: {} } },
        util: { Error: { Category: {} } } } });
    for (const f of ['proxy.js', 'player.js']) vm.runInContext(readFileSync('app/js/' + f, 'utf8'), context, { filename: f });
  }
  for (const f of ['settings.js', 'keys.js', 'focus.js', 'upnext.js', 'markdown.js', 'api.js', 'timing.js']) {
    vm.runInContext(readFileSync('app/js/' + f, 'utf8'), context, { filename: f });
  }
  const api = context.F1Api;
  if (!options.signedOut) Object.assign(api.state, { ascendon: 'TOKEN', locationFor: 'TOKEN', entitlement: 'ENT', location: { entitlement: options.tier || 'PRO', groupId: 2 } });
  // Multiview's layouts, loaded before app.js as in index.html.
  if (options.multiview) vm.runInContext(readFileSync('app/js/layouts.js', 'utf8'), context, { filename: 'layouts.js' });
  Object.assign(api, {
    refreshConfig: options.refreshConfig || (async () => ({})), refreshLocation: async () => null,
    login: () => net.login().then(() => { Object.assign(api.state, { ascendon: 'TOKEN', entitlement: 'ENT' }); }),
    menu: async () => [{ title: 'Home', uri: '/home' }, { title: '2026 Season', uri: '/season' }, { title: 'Archive', uri: '/archive' }],
    page: (id) => net.page(id === api.ARCHIVE_PAGE_ID ? '/archive' : '/home'),
    pageByUri: (uri) => net.page(uri),
    video: (id) => net.video(id),
    play: (id, channel, opts) => net.play(id, channel, opts),
    streamInfo: (url) => net.info(url),
    resumePosition: (id) => net.resume(id),
    savePosition: async (...a) => { saved.push(a); }
  });
  // F1's Tiledmedia answer for the video (options.tm), as api.js keeps it.
  if (options.tm) Object.assign(api, { tmKnown: () => options.tm, tmAnswer: async () => options.tm });
  // A feed's clear 4K HDR from that answer (api.js tmClearOffer): options.tmClear(id, channel) -> offer or null.
  if (options.tmClear) api.tmClearOffer = async (id, channel) => options.tmClear(id, channel);
  if (options.releases || options.launcherResult) vm.runInContext(readFileSync('app/js/updates.js', 'utf8'), context, { filename: 'updates.js' });
  vm.runInContext(readFileSync('app/js/app.js', 'utf8'), context, { filename: 'app.js' });
  if (windowListeners.load) windowListeners.load();
  // With player.progress on, the position moves on while it plays, as real playback does (and frames are decoded, at 50 fps).
  clock.setInterval(() => {
    if (!player.progress || !player.engine || player.paused) return;
    player.pos += 0.1;
    if (player.frames != null) player.frames += 5;
  }, 100);
  await clock.advance(100);

  const $ = (id) => document.getElementById(id);
  const KEYS = context.Keys.codes;
  const app = {
    mvSoft,
    context, clock, net, player, timing, requests, exits, saved, $, deferred, api, auth, stats, store, windowListeners, uploads, combos,
    document,
    advance: (ms) => clock.advance(ms),
    async press(...names) {
      for (const name of names) {
        document.listeners.keydown.forEach((fn) => fn({ keyCode: typeof name === 'number' ? name : KEYS[name], preventDefault() {} }));
        await clock.advance(50);
      }
    },
    screen: () => ['login', 'browse', 'list', 'chart', 'feeds', 'player'].find((n) => !$('screen-' + n).classList.contains('hidden')),
    focused: () => { const f = document.querySelectorAll('focused'.replace(/^/, '.')); return f.length ? f[0].textContent : null; },
    /** Moves the focus with the arrow keys until the focused element's text matches. */
    async moveTo(re, dirs) {
      for (const dir of dirs || ['DOWN', 'RIGHT', 'UP', 'LEFT']) {
        for (let i = 0; i < 25; i++) {
          if (re.test(app.focused() || '')) return;
          const before = app.focused();
          await app.press(dir);
          if (app.focused() === before) break;
        }
      }
      throw new Error('nothing focusable matches ' + re + '; focused: ' + app.focused());
    },
    /** Moves the focus with the arrow keys until the focused element's text matches, then presses OK. */
    async pick(re, dirs) {
      for (const dir of dirs || ['DOWN', 'RIGHT', 'UP', 'LEFT']) {
        for (let i = 0; i < 25; i++) {
          if (re.test(app.focused() || '')) { await app.press('ENTER'); return; }
          const before = app.focused();
          await app.press(dir);
          if (app.focused() === before) break;
        }
      }
      throw new Error('nothing focusable matches ' + re + '; focused: ' + app.focused());
    },
    /** Stops the video: BACK closes the bar first if it is up, then the player. */
    async stop() {
      for (let i = 0; i < 3 && app.screen() === 'player'; i++) await app.press('BACK');
    },
    towerShown: () => !$('tower').classList.contains('hidden'),
    toast: () => ($('toast').classList.contains('hidden') ? '' : $('toast').textContent)
  };
  return app;
}

/** Plays a video from Home's "Latest" rail, from the start. */
async function play(app, title, feed) {
  if (app.screen() !== 'browse') throw new Error('not on the browse screen');
  await app.pick(new RegExp('^' + title));
  await app.advance(100);
  if (app.screen() === 'feeds') await app.pick(feed || /^INTERNATIONAL/);
  await app.advance(300);
}

/** Timing answers for the race: lap 10 of 58 from lights out, with one driver. */
function raceTiming(path, t) {
  if (path !== '2025/race/') return path === '2025/q/' ? { type: 'Qualifying', name: 'Qualifying', part: 1, remaining: 1080,
    standings: [{ num: '4', pos: 1, tla: 'NOR', colour: '#ff8000', gap: '', interval: '', best: '1:23.000' }] } : null;
  const started = t >= RACE_START * 1000;
  return { type: 'Race', name: 'Race', lap: started ? 10 : 1, totalLaps: 58, beforeStart: !started,
    standings: [{ num: '1', pos: 1, tla: 'VER', colour: '#3671c6', gap: '', interval: '', laps: started ? 10 : 0 }] };
}

// ---------- tests ----------

test('F1\'s component names for its top rail ("Home Hero - All platforms Carousel QAT") show as "Featured"', async () => {
  for (const label of ['Home Hero - All platforms Carousel QAT', 'Home Super Hero Carousel']) {
    const app = await boot({ pages: { '/home': [rail(label, [tileItem(101, 'Race'), tileItem(103, 'Qualifying')]), rail('Latest', [tileItem(104, 'Pre-Race Show')])] } });
    const titles = app.$('rails').querySelectorAll('.rail-title').map((e) => e.textContent);
    assert.deepEqual(titles, ['Featured', 'Latest'], label);
  }
});

test('the app boots to Home with the top nav and the first rail focused', async () => {
  const app = await boot();
  assert.equal(app.screen(), 'browse');
  assert.match(app.$('topnav').textContent, /^HomeScheduleStandingsArchiveNicholas$/);
  assert.match(app.focused(), /^Race/);
});

test('the feed list starts with INTERNATIONAL, which plays the main stream', async () => {
  const app = await boot();
  await app.pick(/^Race/);
  await app.advance(100);
  assert.equal(app.screen(), 'feeds');
  const rows = app.$('feeds-list').children.map((e) => e.textContent);
  assert.deepEqual(rows, ['INTERNATIONALBroadcast', 'F1 LIVE', '1VERMax VerstappenRed Bull Racing']);
  await app.pick(/^INTERNATIONAL/);
  await app.advance(100);
  assert.equal(app.screen(), 'player');
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/main.m3u8');
});

test('a race\'s timing tower does not carry over to a show watched next', async () => {
  const app = await boot();
  app.timing.state = raceTiming;
  await play(app, 'Race');
  app.timing.loaded();
  app.player.pos = 1800;   // lap 10
  await app.advance(1000);
  assert.ok(app.towerShown());
  assert.match(app.$('tower-label').textContent, /10/);
  await app.press('BACK', 'BACK', 'BACK');
  assert.equal(app.screen(), 'browse');
  // The show's stream is slow to come; meanwhile the player's clock still belongs to the race.
  const stream = deferred();
  app.net.play = () => stream.promise;
  await app.pick(/^ McLaren/);
  for (let i = 0; i < 20; i++) {
    await app.advance(250);
    assert.equal(app.towerShown(), false, 'tower shown while the show loads');
  }
  stream.resolve({ url: 'https://cdn/102/main.m3u8', streamType: 'DASH' });
  await app.advance(5000);
  assert.equal(app.screen(), 'player');
  assert.equal(app.towerShown(), false, 'tower shown on the show');
  assert.doesNotMatch(app.$('osd-feed').textContent, /Lap/);
});

test('going from the race to qualifying shows qualifying\'s timing, never the race\'s', async () => {
  const app = await boot();
  app.timing.state = raceTiming;
  await play(app, 'Race');
  app.timing.loaded();
  app.player.pos = 1800;
  await app.advance(1000);
  assert.equal(app.$('tower-name').textContent, 'Race');
  await app.press('BACK', 'BACK', 'BACK');
  const stream = deferred();
  app.net.play = () => stream.promise;
  await app.pick(/^Qualifying/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  for (let i = 0; i < 12; i++) {
    await app.advance(250);
    assert.equal(app.towerShown(), false, 'tower shown while qualifying loads');
  }
  stream.resolve({ url: 'https://cdn/103/main.m3u8', streamType: 'HLS' });
  await app.advance(500);
  app.timing.loaded();
  await app.advance(1000);
  assert.ok(app.towerShown());
  assert.equal(app.$('tower-name').textContent, 'Qualifying');
});

test('reloading the same video does not flash the tower at the video\'s start', async () => {
  const app = await boot();
  app.timing.state = raceTiming;
  await play(app, 'Race');
  app.timing.loaded();
  app.player.pos = 1800;
  await app.advance(1000);
  await app.press('BACK', 'BACK');
  assert.equal(app.screen(), 'feeds');
  const stream = deferred();
  app.net.play = () => stream.promise;
  await app.pick(/^F1 LIVE/);
  for (let i = 0; i < 12; i++) {
    await app.advance(250);
    assert.ok(!app.towerShown() || !/Not started|^1/.test(app.$('tower-label').textContent), 'tower showed the race before its start');
  }
  stream.resolve({ url: 'https://cdn/101/1033.m3u8', streamType: 'HLS' });
});

test('BACK while a video\'s details load stays where the viewer went back to', async () => {
  const app = await boot();
  const details = deferred();
  app.net.video = () => details.promise;
  await app.pick(/^Race/);
  assert.equal(app.screen(), 'feeds');
  await app.press('BACK');
  assert.equal(app.screen(), 'browse');
  details.resolve({ metadata: JSON.parse(JSON.stringify(VIDEOS[101])) });
  await app.advance(500);
  assert.equal(app.screen(), 'browse');
  // The keys still work on Home's rails.
  await app.press('RIGHT');
  assert.match(app.focused(), /^Qualifying/);
});

for (const [tab, waitFor] of [['Schedule', 'page'], ['Standings', 'standings']]) {
  test(`BACK while ${tab} loads returns to Home, and the list does not pop up later`, async () => {
    const app = await boot();
    const held = deferred();
    if (waitFor === 'page') app.net.page = (uri) => (uri === '/season' ? held.promise : Promise.resolve(PAGES[uri] || []));
    else app.net.standings = () => held.promise;
    await app.press('UP');
    await app.pick(new RegExp('^' + tab + '$'), ['RIGHT']);
    assert.equal(app.screen(), 'list');
    // Keys pressed while it loads do nothing to the screen left behind.
    await app.press('DOWN', 'ENTER');
    assert.equal(app.screen(), 'list');
    await app.press('BACK');
    assert.equal(app.screen(), 'browse');
    held.resolve(waitFor === 'page' ? [] : { round: 1, drivers: [] });
    await app.advance(500);
    assert.equal(app.screen(), 'browse');
    assert.equal(app.exits.length, 0);
  });
}

test('a page that fails after the viewer moved on does not wipe the page shown now', async () => {
  const app = await boot();
  const held = deferred();
  app.net.page = (uri) => (uri === '/archive' ? held.promise : Promise.resolve(PAGES[uri] || []));
  await app.press('UP');
  await app.pick(/^Archive$/, ['RIGHT']);
  await app.pick(/^Home$/, ['LEFT']);
  await app.advance(100);
  assert.match(app.$('rails').textContent, /Latest/);
  held.reject(new Error('HTTP 503'));
  await app.advance(100);
  assert.match(app.$('rails').textContent, /Latest/);
  await app.press('DOWN');
  assert.match(app.focused(), /^Race/);
});

test('a page load that fails after a refresh has drawn the page leaves the refreshed rails', async () => {
  const app = await boot();
  const held = deferred();
  let first = true;
  app.net.page = (uri) => (uri === '/home' && first ? (first = false, held.promise) : Promise.resolve(PAGES[uri] || []));
  await app.press('UP');
  await app.pick(/^Archive$/, ['RIGHT']);
  await app.advance(100);
  await app.pick(/^Home$/, ['UP', 'LEFT']);
  await app.advance(100);
  assert.match(app.$('rails').textContent, /Loading/);
  await app.advance(120000);             // Home's periodic refresh draws it
  assert.match(app.$('rails').textContent, /Latest/);
  held.reject(new Error('HTTP 503'));
  await app.advance(100);
  assert.match(app.$('rails').textContent, /Latest/);
});

test('a jump while paused stops the spinner once it is there', async () => {
  const app = await boot();
  await play(app, 'Race');
  app.player.pos = 600;
  await app.press('ENTER');   // pause
  assert.equal(app.player.paused, true);
  await app.press('RIGHT', 'ENTER');
  await app.advance(2000);
  assert.ok(app.$('spinner').classList.contains('hidden'), 'spinner still shown');
});

test('stopping while a load runs drops a feed switch asked for meanwhile', async () => {
  const app = await boot();
  await play(app, 'Race');
  const stream = deferred();
  app.net.play = () => stream.promise;
  await app.press('CH_DOWN');           // switch to F1 LIVE: waits for its stream
  await app.press('CH_DOWN');           // and on to the onboard: queued behind it
  await app.press('BACK', 'BACK');      // bar, then stop
  assert.equal(app.screen(), 'feeds');
  stream.resolve({ url: 'https://cdn/101/1033.m3u8', streamType: 'HLS' });
  await app.advance(2000);
  assert.equal(app.screen(), 'feeds');
});

test('leaving the player frees a load that never settles for the next feed', async () => {
  const app = await boot();
  app.player.hold = deferred();
  await play(app, 'Race');
  await app.press('CH_DOWN');           // a queued switch must be dropped on exit
  await app.stop();
  assert.equal(app.screen(), 'feeds');
  app.player.hold = null;
  await app.pick(/^INTERNATIONAL/);
  assert.equal(app.screen(), 'player');
  assert.equal(app.player.loads.length, 2);
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/main.m3u8');
});

test('a load that never settles releases the queued feed after 30 seconds', async () => {
  const app = await boot();
  await app.pick(/^Race/);
  await app.advance(100);
  app.player.hold = deferred();
  const started = app.clock.now();
  await app.press('ENTER');             // INTERNATIONAL: held inside the player
  await app.press('CH_DOWN');           // F1 LIVE: queued
  app.player.hold = null;
  await app.advance(30000 - (app.clock.now() - started) - 1);
  assert.equal(app.player.loads.length, 1, 'keep serializing before the deadline');
  await app.advance(1);
  assert.equal(app.player.loads.length, 2, 'start the queued feed at the deadline');
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/1033.m3u8');
});

test('a load that failed after its 30 seconds does not load its feed again over the queued one', async () => {
  const app = await boot();
  await app.pick(/^Race/);
  await app.advance(100);
  const held = deferred();
  app.player.hold = held;
  await app.press('ENTER');             // INTERNATIONAL: held inside the player
  await app.press('CH_DOWN');           // F1 LIVE: queued
  app.player.hold = null;
  await app.advance(30000);             // F1 LIVE starts
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/1033.m3u8');
  held.reject(new Error('network'));    // the old load fails late
  await app.advance(5000);
  assert.equal(app.player.loads.length, 2, 'nothing loaded again');
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/1033.m3u8');
});

test('a late load completion cannot release a newer load or its queued feed', async () => {
  for (const abandoned of [true, false]) {
    const app = await boot();
    const old = deferred(), newer = deferred();
    app.player.hold = old;
    await play(app, 'Race');
    if (abandoned) {
      await app.stop();
      app.player.hold = newer;
      await app.pick(/^F1 LIVE/);
    } else {
      await app.press('CH_DOWN');
      app.player.hold = newer;
      await app.advance(30000);
    }
    assert.equal(app.player.loads.length, 2, abandoned ? 'restart after exit' : 'restart after timeout');
    await app.press('CH_DOWN');         // onboard: waits for the newer load
    old.resolve();
    await app.advance(0);
    assert.equal(app.player.loads.length, 2, 'the old completion must not start the onboard');
    await app.press('RIGHT');
    assert.match(app.toast(), /Loading/, 'the newer load must still count as loading');
    app.player.hold = null;
    newer.resolve();
    await app.advance(0);
    assert.equal(app.player.loads.length, 3, 'the newer completion releases its queue');
    assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/1009.m3u8');
  }
});

test('buffering shows the spinner and passes on without an error (the player\'s own stall handling runs after it)', async () => {
  const app = await boot();
  await play(app, 'Race');
  assert.doesNotThrow(() => app.player.listeners.buffering(true));
  assert.ok(!app.$('spinner').classList.contains('hidden'));
  assert.doesNotThrow(() => app.player.listeners.buffering(false));
  assert.ok(app.$('spinner').classList.contains('hidden'));
});

test('BACK on the feed list while the session renews does not start the video', async () => {
  const app = await boot();
  await app.pick(/^Race/);
  await app.advance(100);
  app.api.state.entitlement = null;     // expired: the next play renews the session first
  const login = deferred();
  app.net.login = () => login.promise;
  await app.pick(/^INTERNATIONAL/);
  await app.press('BACK');
  assert.equal(app.screen(), 'browse');
  login.resolve();
  await app.advance(1000);
  assert.equal(app.screen(), 'browse');
  assert.equal(app.player.loads.length, 0);
});

test('a new video starts with an empty progress bar while it loads, not where the previous video was', async () => {
  const app = await boot();
  app.player.progress = true;
  await play(app, 'Race');
  await app.advance(20000);
  await app.press('LEFT');   // shows the bar
  await app.advance(1500);
  assert.notEqual(app.$('osd-progress').style.width, '0%');
  await app.stop();
  for (let i = 0; i < 3 && app.screen() !== 'browse'; i++) await app.press('BACK');
  app.player.hold = deferred();
  await play(app, 'Qualifying');
  await app.advance(1000);
  assert.equal(app.$('osd-pos').textContent, 'Loading…');
  assert.equal(app.$('osd-progress').style.width, '0%');
  assert.equal(app.$('osd-buffer').style.width, '0%');
  app.player.hold.resolve();
  app.player.hold = null;
});

test('a feed switch without the new feed\'s clock keeps the position', async () => {
  const app = await boot();
  await play(app, 'Race');
  app.player.pos = 3000;
  app.net.info = () => Promise.reject(new Error('HTTP 503'));
  await app.press('CH_DOWN');
  await app.advance(500);
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/1033.m3u8');
  assert.ok(app.player.loads.at(-1).start >= 3000, 'started at ' + app.player.loads.at(-1).start);
});

for (const kind of ['shaka', 'avplay']) {
  test(`switching feeds while paused shows the same moment, paused (${kind})`, async () => {
    const app = await boot();
    app.player.kind = kind;
    await play(app, 'Race');
    app.player.pos = 3000;
    await app.press('ENTER');
    assert.equal(app.player.paused, true);
    await app.advance(10000);
    await app.press('CH_DOWN');
    await app.advance(500);
    const load = app.player.loads.at(-1);
    assert.equal(load.url, 'https://cdn/101/1033.m3u8');
    assert.equal(Math.round(load.start), 3000);
    assert.equal(app.player.paused, true);
  });

  test(`pressing play while a paused feed switch loads leaves it playing (${kind})`, async () => {
    const app = await boot();
    app.player.kind = kind;
    await play(app, 'Race');
    app.player.pos = 3000;
    await app.press('ENTER');
    app.player.hold = deferred();
    await app.press('CH_DOWN');
    await app.press('PLAY');   // changed their mind while it switched
    app.player.hold.resolve();
    app.player.hold = null;
    await app.advance(500);
    assert.equal(app.player.paused, false);
  });
}

test('a failed feed switch leaves the previous feed current', async () => {
  const app = await boot();
  await play(app, 'Race');
  app.player.pos = 3000;
  app.player.hold = deferred();
  await app.press('CH_DOWN');
  // Unprotected video: the other engine first (shaka:clear, then avplay:clear), then the viewer is told.
  let h = app.player.hold;
  app.player.hold = deferred();
  h.reject(new Error('Shaka Error 1001'));
  await app.advance(500);
  assert.doesNotMatch(app.toast() || '', /trying again/, 'retried quietly: the old feed plays on');
  assert.equal(app.player.current.capsPath, 'avplay:clear');
  h = app.player.hold;
  app.player.hold = null;
  h.reject(new Error('Shaka Error 1001'));
  await app.advance(500);
  assert.match(app.toast(), /Could not play/);
  assert.doesNotMatch(app.toast(), /Shaka|Error|1001/, 'no technical cause on the TV');
  assert.equal(app.player.current.url, 'https://cdn/101/main.m3u8');
  assert.match(app.$('osd-feed').textContent, /^INTERNATIONAL/);
  assert.equal(app.player.current.capsPath, 'shaka:clear', 'back on the way it played on, though the switch failed on it');
  // Once it plays again its way is open again: the next switch goes on from INTERNATIONAL, to F1 LIVE on it.
  app.player.progress = true;
  await app.advance(3000);
  await app.press('CH_DOWN');
  await app.advance(500);
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/1033.m3u8');
  assert.equal(app.player.current.capsPath, 'shaka:clear');
});

test('a start that hangs in AVPlay is tried once more at the same moment, then the viewer is told to restart', async () => {
  const hung = () => Object.assign(new Error('The video player did not start'), { code: 'PREPARE_TIMEOUT' });
  const app = await boot();
  app.net.resume = () => Promise.resolve(1800);
  await app.pick(/^Race/);
  await app.advance(100);
  app.player.hold = deferred();
  await app.pick(/^INTERNATIONAL/);
  await app.press('ENTER');   // continue from 30:00
  await app.advance(200);
  const first = app.player.hold;
  app.player.hold = deferred();
  first.reject(hung());
  await app.advance(200);
  assert.match(app.toast(), /didn't start, trying again/);
  assert.deepEqual(app.player.loads.map((l) => l.start), [1800, 1800]);
  app.player.hold.reject(hung());
  app.player.hold = null;
  await app.advance(200);
  assert.match(app.toast(), /video player is stuck\. Restart the app/);
  assert.equal(app.player.loads.length, 2, 'no third open over a stuck player');
});

test('a multiview whose AVPlay hangs twice plays its big feed alone (Shaka still plays), not a dead screen', async () => {
  const hung = () => Object.assign(new Error('The video player did not start'), { code: 'PREPARE_TIMEOUT' });
  // This TV: browser cenc plays on Shaka (the stub's probe would say no after 10 s).
  const app = await premiumHdr({ play: premiumOffer, capsRouting: true });
  app.context.Caps.browser = () => true;
  app.player.kind = 'avplay';
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  app.player.hold = deferred();
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(5000);
  assert.ok(app.player.current.grid, 'the multiview is loading');
  const first = app.player.hold;
  app.player.hold = deferred();
  first.reject(hung());
  await app.advance(500);
  assert.match(app.toast(), /didn't start, trying again/);
  await app.advance(5000);   // the retry asks for its feeds again, then loads
  const second = app.player.hold;
  app.player.hold = null;
  second.reject(hung());
  await app.advance(5000);
  assert.match(app.toast(), /Playing one feed/);
  assert.ok(app.player.current && !app.player.current.grid, 'one feed plays');
  assert.equal(app.player.current.feed, 'INTERNATIONAL');
  // Not native 4K HDR or cbcs: AVPlay is stuck until the app restarts; the protected SDR plays on Shaka.
  assert.equal(app.player.current.capsPath, 'shaka:cenc');
});

test('after a hung start that recovered, a later hang gets its retry again', async () => {
  const hung = () => Object.assign(new Error('The video player did not start'), { code: 'PREPARE_TIMEOUT' });
  const app = await boot();
  await play(app, 'Race');
  app.player.pos = 3000;
  for (const round of [1, 2]) {
    app.player.hold = deferred();
    await app.press('CH_DOWN');
    await app.advance(100);
    const h = app.player.hold;
    app.player.hold = null;
    h.reject(hung());
    await app.advance(500);
    assert.match(app.toast(), /didn't start, trying again/, 'round ' + round);
  }
});

test('OK on the feed list before the saved position arrives still offers to continue', async () => {
  const app = await boot();
  const resume = deferred();
  app.net.resume = () => resume.promise;
  await app.pick(/^Race/);
  await app.advance(100);
  await app.press('ENTER');   // INTERNATIONAL, at once
  assert.equal(app.screen(), 'feeds');
  resume.resolve(1800);
  await app.advance(100);
  assert.match(app.$('dialog-actions').textContent, /Continue from 30:00/);
  await app.press('ENTER');
  await app.advance(200);
  assert.equal(app.player.loads.at(-1).start, 1800);
});

test('quick CH presses during a switch add up: three presses go three feeds on', async () => {
  const app = await boot({ multiview: true });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  app.player.hold = deferred();
  await app.press('CH_DOWN');   // to F1 LIVE: held
  await app.advance(100);
  await app.press('CH_DOWN');
  await app.press('CH_DOWN');
  const hold = app.player.hold;
  app.player.hold = null;
  hold.resolve();
  await app.advance(6000);
  // Three feeds (INTERNATIONAL, F1 LIVE, an onboard): three on is INTERNATIONAL again.
  assert.equal(app.player.current.feed, 'INTERNATIONAL');
});

test('picking another feed than the first in the feed list offers to continue too, at the same moment', async () => {
  const app = await boot();
  app.net.resume = () => Promise.resolve(1800);
  await app.pick(/^Race/);
  await app.advance(100);
  await app.pick(/^F1 LIVE/);
  await app.advance(100);
  assert.match(app.$('dialog-actions').textContent, /Continue from 30:00/);
  await app.press('ENTER');
  await app.advance(300);
  assert.equal(app.player.loads.at(-1).start, 1800);
  assert.equal(app.player.current.feed, 'F1 LIVE');
});

test('jumping back soon after the start is not taken for a video that did not start', async () => {
  const app = await boot();
  app.net.resume = () => Promise.resolve(1800);
  await app.pick(/^Race/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  await app.press('ENTER');   // continue from 30:00
  await app.advance(200);
  assert.equal(app.player.pos, 1800);
  app.player.pos = 1500;      // the viewer went back five minutes, and it plays from there
  await app.advance(20000);
  assert.doesNotMatch(app.toast(), /didn't start/);
  assert.equal(app.player.loads.length, 1);
});

// TV, 2026-11-19 (twice, each the first Shaka load after AVPlay): a 2024 TS replay jumped from 0 to 2.13 s and froze
// there, 0 decoded frames (readyState 1 once, stuck seeking at readyState 3 once), a black picture until the viewer
// left. Reopening it played at once.
test('a Shaka start whose position jumps without a decoded frame is tried again; one that decodes is left alone', async () => {
  const app = await boot();
  app.player.frames = 0;      // Shaka counts decoded frames
  await play(app, 'Race');
  assert.equal(app.player.loads.length, 1);
  app.player.pos = 2.13;      // the position jumped, but not one frame came out
  await app.advance(15000);
  assert.match(app.toast(), /didn't start, trying again/);
  assert.equal(app.player.loads.length, 2);
  assert.equal(app.player.loads[1].url, app.player.loads[0].url, 'the same feed again');
  app.player.progress = true; // this time it plays
  await app.advance(20000);
  assert.equal(app.player.loads.length, 2, 'a start that decodes frames is not retried');
});

// The first clear HDR video after the app starts can freeze without a frame; player.js (reloadIfFrozen) loads it once
// more after 5 s, which restarts the frame count. The start watch gives HDR 25 s.
test('a frozen first HDR start that plays after the player\'s own reload stays HDR; one still frozen falls back to SDR', async () => {
  for (const helps of [true, false]) {
    const plays = [];
    const app = await boot({ hdrCapable: true, play: (id, channel, opts) => {
      // As api.js: the clear HDR answer only while that way is open (opts.clearHdr).
      const hdr = !!(opts && opts.hdr && opts.clearHdr !== false);
      plays.push(hdr);
      return Promise.resolve(hdr ? { url: 'https://cdn/' + id + '/hdr.m3u8', hdr: true } :
        { url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'HLS' });
    } });
    app.player.frames = 0;
    await play(app, 'Race');
    assert.match(app.player.current.url, /hdr\.m3u8$/);
    app.player.pos = 2.1;          // frozen: the position jumped, not one frame came out
    await app.advance(5000);
    app.player.frames = 0;         // player.js reloads it: a new count
    if (helps) { await app.advance(7000); app.player.progress = true; }   // plays ~12 s after the start
    await app.advance(helps ? 14000 : 21000);
    assert.equal(/didn't start/.test(app.toast()), !helps, 'helps: ' + helps);
    assert.deepEqual(plays, helps ? [true] : [true, false], 'helps: ' + helps);
    assert.match(app.player.current.url, helps ? /hdr\.m3u8$/ : /main\.m3u8$/);
  }
});

test('a start on AVPlay, which counts no frames, still plays once its position moves', async () => {
  const app = await boot();
  app.player.kind = 'avplay';
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(20000);
  assert.doesNotMatch(app.toast(), /didn't start/);
  assert.equal(app.player.loads.length, 1);
});

test('the Play and Pause keys only play or pause', async () => {
  const app = await boot();
  await play(app, 'Race');
  await app.press('PLAY');
  assert.equal(app.player.paused, false);
  await app.press('PAUSE');
  assert.equal(app.player.paused, true);
  await app.press('PAUSE');
  assert.equal(app.player.paused, true);
  await app.press('PLAY');
  assert.equal(app.player.paused, false);
  await app.press('PLAY_PAUSE');
  assert.equal(app.player.paused, true);
});

test('an archived pre-race show offers the race when it ends', async () => {
  const app = await boot();
  await play(app, 'Pre-Race Show');
  assert.equal(app.screen(), 'player');
  app.player.pos = 3590;
  app.player.listeners.ended();
  await app.advance(1000);
  assert.ok(!app.$('upnext').classList.contains('hidden'), 'no Up next card');
  assert.match(app.$('upnext-title').textContent, /^Race/);
  await app.advance(11000);
  assert.equal(app.screen(), 'player');
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/main.m3u8');
  // From the moment the show ended: 10 s before lights out, 890 s into the race video.
  assert.equal(Math.round(app.player.loads.at(-1).start), 890);
});

// ---------- lists, pages and settings ----------

test('Schedule focuses the next weekend, and BACK walks back through the lists to Home', async () => {
  const app = await boot();
  await app.press('UP');
  await app.pick(/^Schedule$/, ['RIGHT']);
  assert.equal(app.screen(), 'list');
  assert.match(app.focused(), /^Round 20Mexico/);
  // A past weekend has no pill (its row is dimmed); an upcoming one counts down.
  assert.match(app.$('list-inner').textContent, /Round 19United States/);
  assert.doesNotMatch(app.$('list-inner').textContent, /Replay/);
  await app.press('ENTER');
  assert.equal(app.$('list-title').textContent, 'Mexico');
  assert.match(app.$('list-sub').textContent, /No broadcast schedule/);
  await app.press('BACK');
  assert.equal(app.$('list-title').textContent, 'Schedule');
  assert.match(app.focused(), /^Round 20Mexico/);
  await app.press('BACK');
  assert.equal(app.focused(), 'Schedule', 'BACK in the list goes up to the top bar');
  await app.press('BACK');
  assert.equal(app.screen(), 'browse');
  assert.equal(app.exits.length, 0);
});

test('a session the open weekend list still shows as live plays as the replay it has become', async () => {
  const app = await boot();
  await app.press('UP');
  await app.pick(/^Schedule$/, ['RIGHT']);
  await app.pick(/^Round 19United States/, ['UP']);
  assert.match(app.focused(), /^\d\d:\d\dRace.*LIVE/);
  await app.press('ENTER');
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  await app.advance(300);
  assert.doesNotMatch(app.$('dialog-title').textContent, /is live/);
  assert.equal(app.screen(), 'player');
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/105/main.m3u8');
});

test('Standings opens a driver, and BACK returns to the same row', async () => {
  const app = await boot();
  await app.press('UP');
  await app.pick(/^Standings$/, ['RIGHT']);
  assert.match(app.$('list-sub').textContent, /after round 19 \(United States GP\)/);
  await app.pick(/^P2.*Oscar Piastri/, ['DOWN']);
  assert.equal(app.$('list-title').textContent, 'Oscar Piastri');
  await app.press('BACK');
  assert.match(app.focused(), /Oscar Piastri/);
  await app.press('BACK');
  assert.equal(app.focused(), 'Standings');
  await app.press('BACK');
  assert.equal(app.screen(), 'browse');
});

test('Standings show within 3 s when the headshots (F1\'s timing server) don\'t come (Codex review)', async () => {
  const app = await boot();
  app.stats.driverInfo = () => new Promise(() => {});   // the timing server never answers
  await app.press('UP');
  await app.pick(/^Standings$/, ['RIGHT']);
  await app.advance(3500);
  assert.match(app.$('list-sub').textContent, /after round 19/, 'still Loading…');
  await app.pick(/^P2.*Oscar Piastri/, ['DOWN']);   // the rows are there, without their headshots
  assert.equal(app.$('list-title').textContent, 'Oscar Piastri');
});

test('Standings switches between drivers and constructors with LEFT/RIGHT, and BACK keeps the chosen list', async () => {
  const app = await boot();
  await app.press('UP');
  await app.pick(/^Standings$/, ['RIGHT']);
  const rows = () => app.$('list-inner').querySelectorAll('.list-row').map((e) => e.textContent).join(' | ');
  assert.match(rows(), /Oscar Piastri/);
  assert.doesNotMatch(rows(), /P1McLaren/, 'constructors listed under the drivers');
  assert.match(app.focused(), /^Championship battle/);
  await app.press('DOWN');                          // the switch
  assert.equal(app.focused(), 'Drivers');
  await app.press('RIGHT');
  assert.equal(app.focused(), 'Constructors', 'the focus stays on the switch');
  assert.match(rows(), /P1McLaren/);
  assert.doesNotMatch(rows(), /Oscar Piastri/);
  await app.press('RIGHT');                         // nothing further right
  assert.equal(app.focused(), 'Constructors');
  await app.press('DOWN', 'ENTER');                 // McLaren
  await app.advance(100);
  assert.equal(app.$('list-title').textContent, 'McLaren');
  await app.press('BACK');
  assert.equal(app.$('list-title').textContent, 'Standings');
  assert.match(app.focused(), /^P1McLaren/, 'BACK went to another list: ' + app.focused());
  await app.press('UP', 'UP');                      // the switch, the graph: it opens on the constructors
  await app.press('ENTER');
  assert.equal(app.screen(), 'chart');
  await app.press('BACK');
  await app.press('DOWN', 'LEFT');                  // back to the drivers
  assert.equal(app.focused(), 'Drivers');
  assert.match(rows(), /Oscar Piastri/);
});

test('the championship chart before the first race says so, and its keys do nothing', async () => {
  const app = await boot();
  await app.press('UP');
  await app.pick(/^Standings$/, ['RIGHT']);
  await app.press('ENTER');   // Championship battle
  assert.equal(app.screen(), 'chart');
  assert.equal(app.$('chart-sub').textContent, 'No races yet this season.');
  await app.press('LEFT', 'UP', 'RIGHT');
  await app.press('BACK');
  assert.equal(app.screen(), 'list');
});

test('a single-feed video plays at once, and BACK returns to the tile it was opened from', async () => {
  const app = await boot();
  await app.pick(/^ McLaren/);
  await app.advance(300);
  assert.equal(app.screen(), 'player');
  await app.press('BACK', 'BACK');
  assert.equal(app.screen(), 'browse');
  assert.match(app.focused(), /^ McLaren/);
});

test('a single-feed video whose saved position is slow to come starts within 3 s anyway (Codex review)', async () => {
  const app = await boot();
  const resume = deferred();
  app.net.resume = () => resume.promise;
  await app.pick(/^ McLaren/);
  await app.advance(3500);
  assert.equal(app.screen(), 'player', 'still waiting for the saved position');
  assert.equal(app.player.loads.length, 1);
  resume.resolve(1800);
  await app.advance(500);
  assert.equal(app.player.loads.length, 1, 'the late answer started it again');
});

test('browsing commentary languages applies only the one chosen: on OK, or once the presses stop', async () => {
  const app = await boot();
  await play(app, 'Race');
  app.player.trackList = { audio: [{ lang: 'eng' }, { lang: 'deu' }, { lang: 'fra' }, { lang: 'fx' }], text: [] };
  await app.press('UP');
  await app.moveTo(/^Commentary/, ['UP']);
  await app.press('RIGHT');
  await app.advance(1000);
  await app.press('RIGHT');   // past Deutsch to Français, within 2 s
  await app.advance(1500);
  assert.deepEqual(app.player.chosen, [], 'nothing while browsing');
  await app.press('ENTER');   // OK takes it at once
  assert.deepEqual(app.player.chosen, [['audio', 'fra']]);
  await app.advance(3000);
  assert.deepEqual(app.player.chosen, [['audio', 'fra']], 'once');
  // A choice still shown when the panel closes applies.
  await app.press('RIGHT');
  await app.press('BACK');
  assert.deepEqual(app.player.chosen, [['audio', 'fra'], ['audio', 'fx']]);
});

test('holding DOWN in watch options steps two feeds a repeat after five repeats; single presses step one', async () => {
  const app = await boot();
  const onboards = Array.from({ length: 14 }, (_, k) => ({ title: 'D' + (k + 10), identifier: 'OBC', type: 'obc', channelId: 2000 + k,
    racingNumber: k + 10, driverFirstName: 'Driver', driverLastName: String(k + 10), playbackUrl: 'CONTENT/PLAY?channelId=' + (2000 + k) + '&contentId=101' }));
  app.net.video = (id) => Promise.resolve({ metadata: Object.assign(JSON.parse(JSON.stringify(VIDEOS[id])), { additionalStreams: feeds.concat(onboards) }) });
  await play(app, 'Race');
  await app.press('UP');
  assert.match(app.focused(), /^INTERNATIONAL/);
  const order = app.$('panel-list').children.filter((e) => /feed-row|panel-row/.test(e.className)).map((e) => e.textContent);
  const at = () => order.indexOf(app.focused());
  const hold = async (name, repeat) => {
    app.context.document.listeners.keydown.forEach((fn) => fn({ keyCode: app.context.Keys.codes[name], repeat, preventDefault() {} }));
    await app.advance(40);
  };
  let was = at();
  await app.press('DOWN');                            // single presses, apart
  await app.advance(200);
  await app.press('DOWN');
  assert.equal(at(), was + 2);
  assert.ok(!app.context.document.body.classList.contains('fast-scroll'), 'presses 250 ms apart are not a hold');
  await app.press('DOWN');                            // quick presses (under 140 ms) are
  assert.ok(app.context.document.body.classList.contains('fast-scroll'));
  assert.equal(at(), was + 3, 'quick presses still step one row');
  await app.advance(200);
  was = at();
  await hold('DOWN', false);
  for (let i = 0; i < 5; i++) await hold('DOWN', true);   // the first five repeats: one row each
  assert.equal(at(), was + 6);
  assert.ok(app.context.document.body.classList.contains('fast-scroll'), 'the lists follow a held key at once');
  await hold('DOWN', true);                           // then two
  assert.equal(at(), was + 8);
  await hold('DOWN', true);
  assert.equal(at(), was + 10);
  // Never past the last feed: one row when two would leave the list.
  for (let i = 0; i < 10; i++) await hold('DOWN', true);
  assert.match(app.focused(), /^\d*D23/);
  await app.advance(200);
  assert.ok(!app.context.document.body.classList.contains('fast-scroll'), 'gone once the key is let go');
  // A new press in the other direction starts again at one row.
  was = at();
  await hold('UP', false);
  await hold('UP', true);
  assert.equal(at(), was - 2);
});

test('the Commentary row shows the sound that plays, also when the TV didn\'t take the one chosen (#8)', async () => {
  const app = await boot();
  await play(app, 'Race');
  app.player.trackList = { audio: [{ lang: 'fx' }, { lang: 'deu' }, { lang: 'eng' }], text: [] };
  app.player.soundPlaying = 'deu';   // English chosen, German playing
  await app.press('UP');
  const rows = app.$('panel-list').children.map((e) => e.textContent);
  assert.ok(rows.includes('Commentary‹ Deutsch ›'), rows.join(' / '));
  await app.press('BACK');
  app.player.soundPlaying = 'fx';
  await app.press('UP');
  assert.ok(app.$('panel-list').children.map((e) => e.textContent).includes('Commentary‹ Track sound only ›'));
});

test('watch options change commentary and subtitles, and pick a feed', async () => {
  const app = await boot();
  await play(app, 'Race');
  app.player.trackList = { audio: [{ lang: 'eng' }, { lang: 'deu' }, { lang: 'fx' }], text: [{ lang: 'eng' }, { lang: 'fra' }] };
  await app.press('UP');
  assert.ok(!app.$('panel').classList.contains('hidden'));
  const rows = app.$('panel-list').children.map((e) => e.textContent);
  assert.deepEqual(rows.slice(0, 3), ['Live timing‹ Interval ›', 'Commentary‹ English ›', 'Subtitles‹ Off ›']);
  // The current feed is focused; up to the settings.
  assert.match(app.focused(), /^INTERNATIONAL/);
  await app.moveTo(/^Commentary/, ['UP']);
  await app.press('RIGHT');
  assert.match(app.focused(), /Deutsch/);
  // Browsing the commentary doesn't switch the sound at every press: it does once the choice settles.
  assert.deepEqual(app.player.chosen, []);
  await app.advance(2100);
  assert.deepEqual(app.player.chosen, [['audio', 'deu']]);
  await app.press('DOWN', 'LEFT');
  assert.match(app.focused(), /Français/);
  assert.deepEqual(app.player.chosen, [['audio', 'deu'], ['subtitles', 'fra']]);
  await app.pick(/^1VER/, ['DOWN']);
  await app.advance(300);
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/1009.m3u8');
  assert.ok(app.$('panel').classList.contains('hidden'));
});

// ---------- multiview (experiment) ----------

// An HDR TV unless options say otherwise; the account's tier plays no part.
const premiumHdr = (options) => boot(Object.assign({ multiview: true, hdrCapable: true }, options));

/**
 * The technical reasons of the app's fallbacks, from its own local log (realDiag): the TV shows none of them (only what
 * was written for the viewer); the diagnostics have them.
 */
const fallbackWhy = (app) => JSON.parse(app.context.localStorage.getItem('f1tv.diag') || '[]').filter((e) => e.k === 'play.fallback').map((e) => e.d.why);

// As api.js: the encrypted 4K HDR answer isn't used when its native way is closed (opts.cbcs false); the SDR one is.
const premiumOffer = (id, channel, opts) => Promise.resolve(opts && opts.cbcs === false ?
  { url: 'https://cdn/' + id + '/' + (channel || 'main') + (opts.cenc ? '.mpd' : '.m3u8'), licenseUrl: 'https://lic', cenc: !!opts.cenc } :
  { url: 'https://cdn/' + id + '/' + (channel || 'main') + '/hdr.m3u8', hdr: true, hdrEncrypted: true, licenseUrl: 'https://lic' });

test('the player bar says 5.1 while surround audio plays (F1 shows in 4K HDR), and nothing more for stereo', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  await play(app, 'Race');
  await app.advance(1000);
  assert.match(app.$('osd-feed').textContent, /HDR/);
  assert.doesNotMatch(app.$('osd-feed').textContent, /5\.1/);
  app.player.channels = 6;
  await app.press('UP');
  await app.advance(1000);
  assert.match(app.$('osd-feed').textContent, /HDR · 5\.1/);
});

// Encrypted 4K HDR with the 5.1 commentary (hdr.js): a TV whose native player can't play it must keep 4K HDR in stereo.
const caps51 = (app) => app.context.Caps.report().paths;
test('an encrypted HDR start with 5.1 that never plays retries the same HDR in stereo, held against the 5.1, not HDR', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  app.player.surround = 2;
  await play(app, 'Race');
  await app.advance(1000);
  assert.equal(app.player.current.surround, 2);
  await app.advance(26000);                      // the start watch: no progress
  const last = app.player.current;
  assert.ok(last.hdrEncrypted && last.noSurround && last.surround === 0);   // the same HDR, without the 5.1
  assert.match(app.player.loads.at(-1).url, /hdr\.m3u8/);
  assert.equal(caps51(app)['avplay:ac3'].failed, 1);
  assert.equal(caps51(app)['avplay:hdr'], undefined);
  app.player.progress = true;                   // stereo HDR plays
  await app.advance(3000);
  assert.equal(caps51(app)['avplay:hdr'].ok, 1);
  assert.equal(caps51(app)['avplay:ac3'].ok, 0);
});

test('an encrypted HDR load with 5.1 that fails retries the same HDR in stereo; a good 5.1 start is learned', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  app.player.surround = 1;
  app.player.hold = deferred();
  await play(app, 'Race');
  app.player.hold.reject(new Error('Could not open stream: PLAYER_ERROR_INVALID_PARAMETER'));
  app.player.hold = null;
  await app.advance(1000);
  assert.ok(app.player.current.noSurround);
  assert.ok(app.player.current.hdrEncrypted);
  assert.equal(caps51(app)['avplay:ac3'].failed, 1);
  assert.equal((caps51(app)['avplay:hdr'] || { failed: 0 }).failed, 0);
  // Another video on this TV still tries the 5.1 (one failure is no verdict); its good start clears it.
  const again = await premiumHdr({ store: app.store, play: premiumOffer });
  again.player.surround = 1;
  again.player.channels = 6;                     // the 5.1 is what plays
  await play(again, 'Race');
  await again.advance(1000);
  assert.ok(!again.player.current.noSurround);
  again.player.progress = true;
  await again.advance(3000);
  assert.equal(caps51(again)['avplay:ac3'].ok, 1);
});

test('a good start with the 5.1 in the stream but stereo playing teaches nothing about the 5.1', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  app.player.surround = 2;
  app.player.channels = 2;                       // German chosen: the official stereo plays
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(3000);
  assert.equal(caps51(app)['avplay:hdr'].ok, 1);
  assert.equal(caps51(app)['avplay:ac3'], undefined);
});

test('a feed switch with 5.1 that fails retries at the moment switched to, still paused if paused meanwhile', async () => {
  for (const pauseDuring of [false, true]) {
    const app = await premiumHdr({ play: premiumOffer });
    app.player.kind = 'avplay';
    await play(app, 'Race');
    app.player.pos = 1800;
    app.player.surround = 2;
    app.player.hold = deferred();
    await app.press('CH_DOWN');
    if (pauseDuring) await app.press('PAUSE');
    app.player.hold.reject(new Error('Could not open stream: PLAYER_ERROR_INVALID_PARAMETER'));
    app.player.hold = null;
    await app.advance(1000);
    const load = app.player.loads.at(-1);
    assert.ok(app.player.current.noSurround && app.player.current.hdrEncrypted);
    assert.ok(load.start >= 1800 && load.start < 1810, 'retried at ' + load.start);
    assert.equal(app.player.paused, pauseDuring);
  }
});

test('a start with 5.1 that never plays retries at the position it asked for, though AVPlay reported 0', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  app.player.kind = 'avplay';
  await play(app, 'Race');
  app.player.pos = 1800;
  app.player.surround = 2;
  const load = app.player.load;
  app.player.load = (s, start) => { const r = load(s, start); app.player.pos = 0; return r; };   // AVPlay: 0 until it plays
  await app.press('CH_DOWN');
  await app.advance(500);
  const asked = app.player.loads.at(-1).start;
  assert.ok(asked >= 1800);
  await app.advance(26000);
  assert.ok(app.player.current.noSurround);
  assert.equal(Math.round(app.player.loads.at(-1).start), Math.round(asked));
});

test('live 4K HDR with 5.1 that errors before its first position retries stereo at the live point, not position 0', async () => {
  const app = await premiumHdr({ play: (id, channel) => premiumOffer(id, channel).then((o) => Object.assign(o, { widevineManifestUrl: 'https://cdn/' + id + '/live.mpd' })) });
  app.player.surround = 1;
  await playLive(app, 'avplay');
  await app.advance(2000);
  assert.ok(app.player.current.hdrEncrypted && app.player.current.surround === 1);
  const first = app.player.loads.length;
  app.player.pos = 0;   // AVPlay: no position yet
  app.player.listeners.error('Player error: PLAYER_ERROR_GENEREIC', { code: 'OTHER', platform: null });
  await app.advance(1000);
  const load = app.player.loads.at(-1);
  assert.ok(app.player.loads.length > first, 'it tried again');
  assert.ok(app.player.current.noSurround && app.player.current.hdrEncrypted, 'the same HDR, in stereo');
  // Position 0 of the window would be over an hour behind live (a shift the helper can't serve).
  assert.ok(load.start == null && !(app.player.current.startDelay > 0), 'retried at the live point, not ' + app.player.current.startDelay + ' s behind');
});

test('a video the viewer paused stays paused through a retry after a failure (Codex review)', async () => {
  const app = await boot();
  await play(app, 'Race');
  app.player.pos = 600;
  await app.advance(2000);
  await app.press('PAUSE');
  assert.equal(app.context.Player.isPaused(), true);
  const loads = app.player.loads.length;
  app.player.listeners.error('Playback error 1002', { code: 'NETWORK_ERROR', platform: '1002' });
  await app.advance(3000);
  assert.ok(app.player.loads.length > loads, 'it tried again');
  assert.equal(app.context.Player.isPaused(), true, 'the retry played what the viewer had paused');
  // Its retry fails while loading: the next one still keeps the pause.
  const held = deferred();
  app.player.hold = held;
  app.player.listeners.error('Playback error 1002', { code: 'NETWORK_ERROR', platform: '1002' });
  await app.advance(1000);
  app.player.hold = null;
  held.reject(Object.assign(new Error('Playback error 1002'), { diag: { code: 'NETWORK_ERROR', platform: '1002' } }));
  await app.advance(3000);
  assert.equal(app.context.Player.isPaused(), true, 'the second retry played what the viewer had paused');
});

test('a video that plays goes on playing after a retry', async () => {
  const app = await boot();
  await play(app, 'Race');
  app.player.pos = 600;
  await app.advance(2000);
  const loads = app.player.loads.length;
  app.player.listeners.error('Playback error 1002', { code: 'NETWORK_ERROR', platform: '1002' });
  await app.advance(3000);
  assert.ok(app.player.loads.length > loads);
  assert.equal(app.context.Player.isPaused(), false);
});

test('a TV that has learned the 5.1 fails asks for encrypted HDR without it', async () => {
  const record = { version: 1, firmware: 'unknown', browser: { cenc: true, cbcs: false }, paths: { 'avplay:ac3': { ok: 0, failed: 2, crashed: 0, last: NOW, streak: 2 } }, appVersion: '1.0.0' };
  const app = await premiumHdr({ play: premiumOffer, store: { 'f1tv.caps': JSON.stringify(record) } });
  app.player.surround = 2;
  await play(app, 'Race');
  await app.advance(1000);
  assert.ok(app.player.current.hdrEncrypted && app.player.current.noSurround);
});

// F1's Tiledmedia offer (api.js playTm): AES-128 HLS in 4K HDR on Shaka, asked first for replays of one feed.
const tmOffers = (asked) => (id, channel, opts) => {
  asked.push(Object.assign({}, opts));
  if (opts && opts.tm) return Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '/tm.m3u8', streamType: 'HDR_UHD_HLSCK', hdr: true, hlsAes: true });
  // As api.js: encrypted 4K HDR only where native cbcs is usable, else the normal (SDR) offer.
  if (opts && opts.hdr && opts.cbcs !== false) return premiumOffer(id, channel).then((o) => Object.assign(o, { widevineManifestUrl: 'https://cdn/' + id + '/live.mpd' }));
  return Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'HLS' });
};
test('a replay asks F1\'s Tiledmedia offer first; if it never plays, today\'s 4K HDR route follows, held against that offer only', async () => {
  const asked = [];
  const app = await premiumHdr({ play: tmOffers(asked) });
  await play(app, 'Race');
  await app.advance(1000);
  assert.equal(asked[0].tm, true);
  assert.ok(app.player.current.hlsAes);
  await app.advance(26000);                      // the start watch: no progress
  assert.equal(asked.at(-1).tm, false);
  assert.equal(asked.at(-1).hdr, true);          // still 4K HDR, the usual way
  assert.ok(app.player.current.hdrEncrypted);
  assert.equal(caps51(app)['shaka:hlsaes'].failed, 1);
  assert.equal(caps51(app)['avplay:hdr'], undefined);
  app.player.progress = true;
  await app.advance(3000);
  assert.equal(caps51(app)['avplay:hdr'].ok, 1);
  await app.stop();
  // The next video tries it again (one failure is no verdict); a good start is learned.
  const again = await premiumHdr({ store: app.store, play: tmOffers(asked) });
  await play(again, 'Race');
  await again.advance(1000);
  assert.equal(asked.at(-1).tm, true);
  again.player.progress = true;
  await again.advance(3000);
  assert.equal(caps51(again)['shaka:hlsaes'].ok, 1);
});

test('F1\'s Tiledmedia offer is not asked where this TV learned it fails, for replays or live', async () => {
  const asked = [];
  const record = { version: 1, firmware: 'unknown', browser: { cenc: true, cbcs: false }, paths: { 'shaka:hlsaes': { ok: 0, failed: 2, crashed: 0, last: NOW, streak: 2 } }, appVersion: '1.0.0' };
  const app = await premiumHdr({ play: tmOffers(asked), store: { 'f1tv.caps': JSON.stringify(record) } });
  await play(app, 'Race');
  await app.advance(1000);
  assert.equal(asked.at(-1).tm, false);
  assert.equal(asked.at(-1).hdr, true);
  const live = await premiumHdr({ play: tmOffers(asked), store: { 'f1tv.caps': JSON.stringify(record) } });
  await playLive(live);
  assert.equal(asked.at(-1).tm, false);
  assert.equal(asked.at(-1).hdr, true);
  assert.ok(live.player.current.hdrEncrypted, 'native live HDR, as before');
});

// Live (2026-11-22, user: compatibility before latency): F1's Tiledmedia offer first, on Shaka; then native HDR; then SDR.
test('live asks F1\'s Tiledmedia offer first and plays it on Shaka; a start that never plays goes on to native HDR', async () => {
  const asked = [];
  const live = await premiumHdr({ play: tmOffers(asked) });
  await playLive(live);
  await live.advance(1000);
  assert.equal(asked[0].tm, true);
  assert.ok(live.player.current.hlsAes);
  assert.equal(live.player.current.live, true);
  assert.equal(live.player.engine, 'shaka');
  await live.advance(26000);                     // the start watch: no progress
  assert.equal(asked.at(-1).tm, false);
  assert.equal(asked.at(-1).hdr, true);
  assert.ok(live.player.current.hdrEncrypted, 'native live HDR next');
  assert.equal(caps51(live)['shaka:hlsaes'].failed, 1);
  assert.equal(caps51(live)['avplay:hdr'], undefined);
});

test('a TS worker that stopped under F1\'s Tiledmedia offer is not held against that offer', async () => {
  const asked = [];
  const app = await premiumHdr({ play: tmOffers(asked) });
  await play(app, 'Race');
  await app.advance(1000);
  assert.ok(app.player.current.hlsAes);
  app.player.listeners.error('Playback error 3018: TS worker stopped: segment timed out', { code: 'OTHER', platform: '3018' });
  await app.advance(1000);
  assert.ok(!caps51(app)['shaka:hlsaes'] || !caps51(app)['shaka:hlsaes'].failed, JSON.stringify(caps51(app)['shaka:hlsaes']));
});

test('a TV without native HDR (Tizen 5, 9) gets live 4K HDR from F1\'s Tiledmedia offer, and SDR if that fails', async () => {
  const asked = [];
  const live = await premiumHdr({ play: tmOffers(asked), store: learnedStore(['avplay:cbcs']) });
  await playLive(live);
  await live.advance(1000);
  assert.equal(asked[0].tm, true);
  assert.equal(asked[0].hdr, true);
  assert.equal(asked[0].cbcs, false);
  assert.ok(live.player.current.hlsAes && live.player.current.hdr);
  assert.equal(live.player.engine, 'shaka');
  await live.advance(26000);                     // never plays
  assert.equal(asked.at(-1).tm, false);
  assert.equal(asked.at(-1).hdr, false, 'no native HDR to try: SDR');
  assert.ok(!live.player.current.hdr);
});

test('watch options open a multiview page: layouts as pictures, then a feed for each place', async () => {
  const app = await premiumHdr();
  await play(app, 'Race');
  await app.press('UP');
  await app.moveTo(/^Multiview/, ['UP']);
  assert.match(app.focused(), /^MultiviewOff/);
  await app.press('ENTER');
  assert.equal(app.$('panel-title').textContent, 'Multiview');
  assert.ok(app.$('panel').classList.contains('wide'));
  assert.equal(app.focused(), 'One feed', 'the current choice is focused');
  // Layouts that need more feeds than the video has are left out (this race has three).
  assert.ok(!/2×2/.test(app.$('panel-list').textContent));
  assert.ok(!/experimental/.test(app.$('panel-list').textContent), 'the HEVC multiview has no H.264 note');
  await app.moveTo(/^Big \+ 2$/, ['RIGHT']);
  await app.press('ENTER');
  // The chosen layout, larger, with the current feed in the big place.
  assert.match(app.focused(), /INTERNATIONAL/);
  const places = () => app.$('panel-list').children.find((e) => /mv-preview/.test(e.className)).children[0].children.map((c) => c.textContent);
  await app.press('RIGHT');   // the arrows go by position: the small place beside the big one
  const small = app.focused();
  assert.equal(small, places()[1]);
  // OK opens the feeds for that place; one already shown elsewhere swaps places.
  await app.press('ENTER');
  assert.equal(app.$('panel-title').textContent, 'Feed for this place');
  assert.match(app.$('panel-list').textContent, /in multiview/);
  await app.pick(/^INTERNATIONAL/, ['UP']);
  assert.equal(app.$('panel-title').textContent, 'Multiview');
  assert.deepEqual(places().slice(0, 2), [small, 'INTERNATIONAL']);
  assert.equal(new Set(places()).size, 3);
  // BACK returns to watch options, OK there comes back with the choices kept.
  await app.press('BACK');
  assert.equal(app.$('panel-title').textContent, 'Watch options');
  await app.press('ENTER');
  assert.equal(app.focused(), 'Big + 2');
  app.net.play = premiumOffer;
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  const s = app.player.current;
  assert.equal(s.grid.layout, 'side2');
  assert.equal(s.grid.streams.length, 3);
  assert.equal(app.context.Settings.get('multiview'), 'side2');
  assert.equal(app.context.Settings.get('mvFeeds').side2[1], 'INTERNATIONAL', 'the feeds are remembered by name');
  assert.match(app.$('osd-feed').textContent, /^Multiview · 3 feeds · HDR/);
  // Over the video: a frame per feed (margins, rounded corners), with its name.
  await app.advance(600);
  const frames = app.$('mv-frames');
  assert.ok(!frames.classList.contains('hidden'));
  const labels = frames.children.filter((c) => /mv-label/.test(c.className));
  assert.equal(labels.length, 3);
  assert.match(labels[1].textContent, /INTERNATIONAL/);
  // A feed from the list plays alone again.
  await app.press('UP');
  await app.pick(/^1VER/, ['DOWN']);
  await app.advance(600);
  assert.ok(!app.player.current.grid);
  assert.ok(app.$('mv-frames').classList.contains('hidden'));
});

test('changing a playing multiview rearranges it in place: no new load, feeds that stay keep their sessions', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  app.player.kind = 'avplay';
  await play(app, 'Race');
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  const grid = app.player.current.grid;
  grid.id = 'g1';                                     // as the player sets it once the helper has the grid
  const asked = [], plays = [];
  app.context.StreamProxy = { regrid: async (s, list, layout, at, prepareOnly) => { asked.push({ list, layout, at, prepareOnly }); return prepareOnly ? null : {}; } };
  app.net.play = (id, channel) => { plays.push(channel); return premiumOffer(id, channel); };
  const loads = app.player.loads.length;
  app.player.pos = 1234;
  // The big feed and the second place swap (the race has three feeds, all shown).
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.moveTo(/INTERNATIONAL/, ['DOWN']);
  await app.press('RIGHT', 'ENTER');
  const before = grid.slots.slice(), sessions = grid.streams.slice();
  await app.pick(/^INTERNATIONAL/, ['UP']);
  await app.pick(/^Show this multiview/, ['DOWN']);
  await app.advance(3000);
  assert.equal(app.player.loads.length, loads, 'not loaded again');
  // Focus on Show had the helper prepare it; OK then changed it.
  assert.deepEqual(asked.map((a) => !!a.prepareOnly), [true, false]);
  assert.equal(asked[1].list[0], asked[0].list[0], 'the prepared offers are used');
  asked.shift();
  assert.equal(asked[0].layout, 'side2');
  assert.equal(asked[0].at, 1238, 'prepared from a few seconds ahead');
  assert.equal(plays.length, 0, 'no new streams from F1 for feeds that stay');
  assert.deepEqual(Array.from(grid.slots), [before[1], before[0], before[2]]);
  assert.ok(asked[0].list[0] === sessions[1] && asked[0].list[1] === sessions[0] && asked[0].list[2] === sessions[2], 'each feed keeps its session');
  assert.equal(app.player.pos, 1234, 'the same moment, fetched anew');
});

test('OK on Show while that multiview is still being prepared waits for it', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  await playingBig3(app);
  let release;
  const held = new Promise((r) => { release = r; });
  const asked = [], plays = [];
  app.context.StreamProxy = { regrid: (s, list, layout, at, prepareOnly) => { asked.push(!!prepareOnly); return prepareOnly ? held : Promise.resolve({}); } };
  app.net.play = (id, channel) => { plays.push(channel); return premiumOffer(id, channel); };
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^2×2$/, ['UP', 'LEFT', 'RIGHT']);
  await app.moveTo(/^Show this multiview/, ['DOWN']);   // starts preparing, which hangs on
  await app.advance(200);
  await app.press('ENTER');
  await app.advance(500);
  assert.deepEqual(asked, [true], 'the change waits for the preparation');
  release(null);
  await app.advance(1000);
  assert.deepEqual(asked, [true, false]);
  assert.equal(plays.length, 0, 'no second set of offers');
  assert.equal(app.player.current.grid.layout, 'grid2x2');
});

test('in a multiview, the timing data moves from the tower into the space the layout leaves free', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  app.timing.state = (path) => {
    const st = busyRace(path);
    if (st) st.standings[0].sectors = ['p21.034', 'o33.415', '25.900'];
    return st;
  };
  await play(app, 'Race');
  app.timing.loaded();
  app.player.pos = 1800;
  await app.advance(1000);
  assert.ok(!app.$('tower').classList.contains('hidden'), 'one feed: the tower');
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  const data = app.$('mv-data');
  assert.ok(app.$('tower').classList.contains('hidden'), 'not over the video');
  assert.ok(!data.classList.contains('hidden'));
  // Big + 2 is wider than the screen: with timing data, the picture goes to the top and the data below it.
  assert.deepEqual(Array.from(app.player.gridRect), [0, 0, 1920, 720]);
  assert.match(data.className, /field/);
  assert.equal(data.style.top, '720px');
  const frames = app.$('mv-frames').children.filter((c) => /mv-label/.test(c.className));
  assert.ok(frames.every((l) => parseInt(l.style.top, 10) < 720), 'the frames follow the picture up');
  assert.match(data.textContent, /Lap 10 \/ 58/);
  // With room to spare, the sector times: green personal best, purple overall fastest.
  const secs = data.children[1].children[0].children.filter((c) => /tw-sec/.test(c.className));
  assert.deepEqual(secs.map((c) => c.textContent + ':' + c.className), ['21.034:tw-sec p', '33.415:tw-sec o', '25.900:tw-sec']);
  assert.ok(!/21\.034/.test(app.$('tower').textContent), 'the tower stays as it was');
  // Every other row a shade lighter.
  assert.deepEqual(data.children[1].children.map((r) => /\balt\b/.test(r.className)), [false, true, false, true]);
  assert.match(data.textContent, /VER/);
  assert.match(data.textContent, /SC/);
  // Back to one feed: the tower again, and the picture on the whole screen.
  await app.press('UP');
  await app.pick(/^1VER/, ['DOWN']);
  await app.advance(1000);
  assert.ok(data.classList.contains('hidden'));
  assert.ok(!app.$('tower').classList.contains('hidden'));
  assert.equal(app.player.gridRect, null);
});

test('a multiview without HEVC offers to stitch falls back to the big feed alone', async () => {
  const app = await premiumHdr({ realDiag: true });
  await play(app, 'Race');
  // DRM DASH (as F1's normal offer for some replays and live): nothing the helper can stitch.
  app.net.play = (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.mpd', licenseUrl: 'https://lic' });
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  assert.ok(!app.player.current.grid);
  assert.match(app.player.current.url, /\/main\./);   // the big feed still plays
  assert.equal(app.$('toast').textContent, 'Multiview didn\'t work.', 'no technical reason on the TV');
  assert.ok(fallbackWhy(app).some((w) => /^no matching multiview stream for/.test(w)), 'the diagnostics have it');
});

test('a multiview from clear SDR offers (as Pro gets), also on a TV without HDR: the SDR HEVC, and no HDR asked for', async () => {
  const app = await premiumHdr({ hdrCapable: false });
  await play(app, 'Race');
  const asked = [];
  app.net.play = (id, channel, opts) => { asked.push(opts); return Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'SDR_HD_CMAF' }); };
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  const grid = app.player.current.grid;
  assert.ok(grid, 'the multiview plays');
  assert.equal(grid.streams.length, 3);
  assert.ok(grid.streams.every((s) => !s.hdr));
  assert.ok(!app.player.current.hdr);
  assert.ok(asked.length && asked.every((o) => !o.hdr));
  assert.doesNotMatch(app.$('osd-feed').textContent, /HDR/);
});

// H.264 replays (2018-2024) have no HEVC to tile: the big feed plays on AVPlay in its place and the small ones are
// decoded in software from one interleaved stream (js/mvsoft.js), under the same frames, names and timing data.
test('an H.264 replay (no HEVC) offers the layouts with a big feed: AVPlay shows it in its place, the small ones play in software', async () => {
  const app = await premiumHdr({ heights: () => [], mvSoftware: true });
  await play(app, 'Race');
  const asked = [];
  app.net.play = (id, channel, opts) => { asked.push(opts); return Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'HLS' }); };
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  // Layouts of one big feed and small 540p ones only (all four equal ones would all be software).
  assert.ok(!/2×2/.test(app.$('panel-list').textContent));
  assert.match(app.$('panel-list').textContent, /Multiview for H\.264 streams is experimental/);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  const s = app.player.current;
  assert.equal(s.grid.engine, 'h264');
  assert.equal(s.grid.layout, 'side2');
  assert.equal(s.grid.streams.length, 3);
  assert.match(s.url, /\/main\.m3u8$/, 'AVPlay plays the big feed itself');
  assert.equal(s.grid.audio, s.grid.slots[0], 'the sound comes from the big feed');
  assert.ok(asked.length === 3 && asked.every((o) => !o.hdr && !o.hdrOnly), 'the usual offers');
  // AVPlay's picture goes to the big feed's place (the left two thirds), not the whole screen.
  const r = app.player.gridRect;
  assert.ok(r && r[0] >= 0 && r[2] > 1000 && r[2] < 1400 && r[3] < 1080, 'big feed rect ' + r);
  // The small feeds start once the big one plays: two offers, their two places on the screen, the canvas.
  assert.equal(app.mvSoft.starts.length, 1);
  const o = app.mvSoft.starts[0];
  assert.equal(o.streams.length, 2);
  assert.deepEqual(o.streams.map((x) => x.url), s.grid.streams.slice(1).map((x) => x.url));
  assert.equal(o.rects.length, 2);
  assert.ok(o.rects.every((x) => x.left >= r[0] + r[2] - 1), 'the small places are right of the big one');
  assert.equal(o.canvas, app.$('mv-soft'));
  // Until the small feeds have a picture: only the big feed's frame and name, and a line saying they load.
  await app.advance(600);
  const frames = () => app.$('mv-frames').children;
  assert.equal(frames().filter((c) => /mv-label/.test(c.className)).length, 1);
  assert.match(frames().filter((c) => /mv-loading/.test(c.className))[0].textContent, /^Loading .+, .+…$/);
  // Then the same frames and names over them as for the HEVC grids.
  o.onShown();
  await app.advance(600);
  assert.equal(frames().filter((c) => /mv-label/.test(c.className)).length, 3);
  assert.equal(frames().filter((c) => /mv-loading/.test(c.className)).length, 0);
  // No sound choice: only the big feed has sound.
  await app.press('UP');
  assert.ok(!/Sound from/.test(app.$('panel-list').textContent));
  await app.press('BACK');
  // A feed from the list plays alone again: the small feeds stop.
  const stops = app.mvSoft.stops;
  await app.press('UP');
  await app.pick(/^1VER/, ['DOWN']);
  await app.advance(600);
  assert.ok(!app.player.current.grid);
  assert.ok(app.mvSoft.stops > stops);
  assert.ok(app.$('mv-frames').classList.contains('hidden'));
});

test('H.264 multiview: small feeds that fail start once more, then the big feed plays alone', async () => {
  const app = await premiumHdr({ heights: () => [], mvSoftware: true, realDiag: true });
  await play(app, 'Race');
  app.net.play = (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'HLS' });
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  assert.equal(app.mvSoft.starts.length, 1);
  app.mvSoft.starts[0].onError(new Error('helper: no such segment'));
  assert.match(app.$('toast').textContent, /starting them again/);
  await app.advance(2500);
  assert.equal(app.mvSoft.starts.length, 2, 'started once more');
  assert.ok(app.player.current.grid, 'still the multiview');
  app.mvSoft.starts[1].onError(new Error('helper: no such segment'));
  await app.advance(3000);
  assert.equal(app.$('toast').textContent, 'Multiview didn\'t work.');
  assert.ok(fallbackWhy(app).includes('helper: no such segment'));
  assert.ok(!app.player.current.grid, 'the big feed alone');
  assert.match(app.player.current.url, /\/main\.m3u8$/);
  assert.equal(app.mvSoft.starts.length, 2);
  assert.equal(app.context.Caps.report().paths['mvsoft:h264'].failed, 1, 'learned like every multiview way');
  await app.press('UP');
  assert.ok(!/Multiview/.test(app.$('panel-list').textContent), 'not offered again in this video');
});

test('H.264 multiview the helper refuses (feeds not aligned, Sakhir 2020): this video only, nothing learned on the TV', async () => {
  const app = await premiumHdr({ heights: () => [], mvSoftware: true });
  await play(app, 'Race');
  app.net.play = (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'HLS' });
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  const refused = () => Object.assign(new Error('helper: the feeds\' segments are not aligned'), { diag: { code: 'HELPER_ERROR', platform: null } });
  app.mvSoft.starts[0].onError(refused());
  await app.advance(2500);
  app.mvSoft.starts[1].onError(refused());
  await app.advance(3000);
  assert.ok(!app.player.current.grid, 'the big feed alone');
  const p = app.context.Caps.report().paths['mvsoft:h264'];
  assert.ok(!p || !p.failed, JSON.stringify(p));
  await app.press('UP');
  assert.ok(!/Multiview/.test(app.$('panel-list').textContent), 'not offered again in this video');
});

test('H.264 multiview counts as playing once its small feeds show, not when its big feed alone does', async () => {
  const app = await premiumHdr({ heights: () => [], mvSoftware: true });
  await play(app, 'Race');
  app.net.play = (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'HLS' });
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  app.player.progress = true;
  await app.advance(5000);
  assert.equal(app.player.current.capsPath, 'mvsoft:h264');
  assert.ok(!(app.context.Caps.report().paths['mvsoft:h264'] || {}).ok, 'the big feed alone plays: not yet');
  app.mvSoft.starts[0].onShown();
  await app.advance(3000);
  assert.equal(app.context.Caps.report().paths['mvsoft:h264'].ok, 1);
});

test('an H.264 replay offers no multiview on a TV without Samsung\'s software decoding', async () => {
  const app = await premiumHdr({ heights: () => [], mvSoftware: false });
  await play(app, 'Race');
  // The first opening reads the offer's HEVC heights (meanwhile every layout counts, as before); then none fits.
  await app.press('UP');
  await app.press('BACK');
  await app.advance(500);
  await app.press('UP');
  assert.equal(app.$('panel-title').textContent, 'Watch options');
  assert.ok(!/Multiview/.test(app.$('panel-list').textContent));
});

test('a multiview refused for a reason written for the viewer says it (the request limit); a technical one doesn\'t', async () => {
  for (const forViewer of [true, false]) {
    const app = await premiumHdr();
    await play(app, 'Race');
    const refusal = Object.assign(new Error(forViewer ? 'F1 TV is limiting video requests from this network for a few minutes. Try again in 3 min.'
      : 'HDR: grid helper: Cannot read property \'s\' of undefined'), { status: 429, forViewer });
    app.net.play = (id, channel) => (channel ? Promise.reject(refusal) : premiumOffer(id, channel));
    await app.press('UP');
    await app.pick(/^Multiview/, ['UP']);
    await app.pick(/^Big \+ 2$/, ['RIGHT']);
    await app.pick(/^Show multiview/, ['DOWN']);
    await app.advance(3000);
    assert.ok(!app.player.current.grid);
    if (forViewer) assert.match(app.toast(), /^Multiview didn't work: F1 TV is limiting video requests from this network for a few minutes\. Try again in 3 min\.$/);
    else assert.equal(app.toast(), 'Multiview didn\'t work.');
  }
});

test('a multiview mixing HDR and SDR offers falls back to the big feed alone', async () => {
  const app = await premiumHdr({ realDiag: true });
  await play(app, 'Race');
  app.net.play = (id, channel) => channel ? Promise.resolve({ url: 'https://cdn/' + id + '/' + channel + '.m3u8' }) : premiumOffer(id, channel);
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  assert.ok(!app.player.current.grid);
  assert.equal(app.$('toast').textContent, 'Multiview didn\'t work.');
  assert.ok(fallbackWhy(app).some((w) => /^no matching multiview stream for/.test(w)));
});

test('after a restart an H.264 multiview comes back as one (its engine waits for the offer\'s HEVC heights)', async () => {
  const sdr = (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'HLS' });
  const app = await premiumHdr({ heights: () => [], mvSoftware: true, play: sdr });
  app.net.info = async () => ({ epochAtZero: 1.7e9, windowStart: 0, windowEnd: 7200 });
  await play(app, 'Race');
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  assert.equal(app.player.current.grid.engine, 'h264');
  app.player.pos = 2345;
  await app.advance(3100);
  const again = await premiumHdr({ store: app.store, info: app.net.info, play: sdr, heights: () => [], mvSoftware: true });
  await again.advance(4000);
  assert.ok(!again.player.current.grid, 'the big feed first, alone');
  again.player.progress = true;
  await again.advance(5000);
  assert.equal(again.player.current.grid.layout, 'side2');
  assert.equal(again.player.current.grid.engine, 'h264');
  assert.equal(again.mvSoft.starts.length, 1);
});

test('after a restart the app continues the same video at the same moment, also a multiview', async () => {
  const app = await premiumHdr();
  app.net.info = async () => ({ epochAtZero: 1.7e9, windowStart: 0, windowEnd: 7200 });
  await play(app, 'Race');
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  app.net.play = premiumOffer;
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  app.player.pos = 2345;
  await app.advance(3100);
  const saved = JSON.parse(app.store['f1tv.watching']);
  assert.equal(saved.wall, 1.7e9 + 2345);
  assert.equal(saved.multiview.layout, 'side2');
  // The TV restarts the app (a new version): it opens that video again at that moment, as a multiview.
  const again = await premiumHdr({ store: app.store, info: app.net.info, play: premiumOffer });
  await again.advance(4000);
  assert.equal(again.screen(), 'player');
  // The big feed first, alone (a multiview as the first video has stalled in AVPlay), at that moment.
  assert.ok(!again.player.current.grid);
  assert.equal(again.player.loads.at(-1).start, 2345, 'not a second further: no spoilers');
  // Once it plays, the multiview takes over.
  again.player.progress = true;
  await again.advance(5000);
  assert.equal(again.player.current.grid.layout, 'side2');
  // Leaving the player forgets it.
  await again.press('BACK', 'BACK');
  assert.equal(again.store['f1tv.watching'], '');
});

test('BACK from a video resumed at start-up shows Home with its rails, not Loading… for good', async () => {
  const app = await boot();
  app.net.info = async () => ({ epochAtZero: 1.7e9, windowStart: 0, windowEnd: 7200 });
  await play(app, 'Race');
  app.player.pos = 2345;
  await app.advance(3100);
  assert.ok(app.store['f1tv.watching']);
  // The app restarts (a new version) and continues the video before Home's page has loaded.
  const again = await boot({ store: app.store });
  again.net.info = app.net.info;
  await again.advance(4000);
  assert.equal(again.screen(), 'player');
  for (let i = 0; i < 4 && again.screen() !== 'browse'; i++) { await again.press('BACK'); await again.advance(500); }
  assert.equal(again.screen(), 'browse');
  await again.advance(1000);
  assert.doesNotMatch(again.$('rails').textContent, /Loading…/);
  assert.ok(again.$('rails').querySelectorAll('.tile').length > 0, 'Home has its tiles');
});

/** A Big + 2 multiview playing on AVPlay, with its grid id set as the player sets it. */
/** The race with a fourth feed (an onboard), so one multiview can change to another of the same feeds. */
function fourFeeds(app) {
  const ham = { title: 'HAM', identifier: 'OBC', type: 'obc', channelId: 1044, racingNumber: 44, teamName: 'Ferrari', hex: '#E8002D',
    driverFirstName: 'Lewis', driverLastName: 'Hamilton', playbackUrl: 'CONTENT/PLAY?channelId=1044&contentId=101' };
  app.net.video = (id) => Promise.resolve({ metadata: Object.assign(JSON.parse(JSON.stringify(VIDEOS[id])), { additionalStreams: feeds.concat([ham]) }) });
}

/** Big + 3 playing (four feeds). */
async function playingBig3(app) {
  fourFeeds(app);
  app.player.kind = 'avplay';
  await play(app, 'Race');
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 3$/, ['RIGHT', 'DOWN', 'LEFT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  app.player.current.grid.id = 'g1';
  return app.player.current.grid;
}

async function playingBig2(app) {
  app.player.kind = 'avplay';
  await play(app, 'Race');
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  app.player.current.grid.id = 'g1';
  return app.player.current.grid;
}

test('a tiled (HEVC) multiview offers no picture in picture: the big feed would smear around the inset; H.264 keeps it', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  await play(app, 'Race');
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  assert.match(app.$('panel-list').textContent, /Big \+ 2/);
  assert.doesNotMatch(app.$('panel-list').textContent, /Picture in picture/);
  const h264 = await premiumHdr({ heights: () => [], mvSoftware: true });
  await play(h264, 'Race');
  h264.net.play = (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'HLS' });
  await h264.press('UP');
  await h264.pick(/^Multiview/, ['UP']);
  assert.match(h264.$('panel-list').textContent, /Picture in picture ½/);
});

test('subtitles in picture in picture keep the usual place, as with one feed', async () => {
  for (const name of ['Picture in picture ½', 'Picture in picture ⅓']) {
    const app = await premiumHdr({ heights: () => [], mvSoftware: true, settings: { subtitles: 'eng' } });
    app.net.play = (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'HLS' });
    app.player.kind = 'avplay';
    await play(app, 'Race');
    await app.press('UP');
    await app.pick(/^Multiview/, ['UP']);
    await app.pick(new RegExp('^' + name + '$'), ['RIGHT']);
    await app.pick(/^Show multiview/, ['DOWN']);
    await app.advance(3600);
    assert.equal(app.player.current.grid.layout.slice(0, 3), 'pip');
    app.player.listeners.subtitle({ text: 'Box, box', ms: 3000 });
    const box = app.$('subtitle');
    assert.ok(!box.classList.contains('hidden'));
    assert.ok(!box.classList.contains('mv'), name + ': the usual place');
  }
});

test('a failed rearrangement does not bring the viewer back to the player after they left', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  await playingBig3(app);
  let fail;
  app.context.StreamProxy = { regrid: (s, list, layout, at, prepareOnly) => (prepareOnly ? Promise.resolve(null) : new Promise((r, f) => { fail = f; })) };
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^2×2$/, ['UP', 'LEFT', 'RIGHT']);
  await app.pick(/^Show this multiview/, ['DOWN']);
  await app.advance(500);
  const loads = app.player.loads.length;
  await app.press('BACK', 'BACK');   // the toast says it changes; the viewer leaves meanwhile
  await app.advance(200);
  assert.notEqual(app.screen(), 'player');
  fail(new Error('HTTP 502'));
  await app.advance(3000);
  assert.notEqual(app.screen(), 'player');
  assert.equal(app.player.loads.length, loads, 'nothing loaded again');
});

test('a multiview without the feed the sound comes from loads anew, so the sound follows the new big feed', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  const grid = await playingBig3(app);
  const asked = [];
  app.context.StreamProxy = { regrid: async (s, list, layout, at, prepareOnly) => { asked.push(!!prepareOnly); return prepareOnly ? null : {}; } };
  const soundFrom = app.$('panel-list') && grid.audio;
  const loads = app.player.loads.length;
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['LEFT', 'UP', 'RIGHT']);
  // The big place (the feed the sound comes from) gets the feed that Big + 2 leaves out.
  const places = () => app.$('panel-list').children.find((e) => /mv-preview/.test(e.className)).children[0].children.map((c) => c.textContent);
  const shown = places();
  await app.press('ENTER');
  const other = app.$('panel-list').children.map((e) => e.textContent).find((t) => !/in multiview/.test(t) && !shown.includes(t.replace(/^\d+/, '')) && /^(INTERNATIONAL|F1 LIVE|1VER|44HAM)/.test(t));
  await app.pick(new RegExp('^' + other.slice(0, 5).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), ['DOWN', 'UP']);
  await app.pick(/^Show this multiview/, ['DOWN']);
  await app.advance(3000);
  assert.deepEqual(asked.filter((x) => !x), [], 'not rearranged in place');
  assert.equal(app.player.loads.length, loads + 1, 'loaded anew');
  const g = app.player.current.grid;
  assert.ok(!g.slots.includes(soundFrom));
  assert.equal(g.audio, g.slots[0], 'the sound from the new big feed');
});

test('a restart before the resumed video plays still comes back to it, twice at most', async () => {
  const state = { contentId: 101, title: 'Race', feed: 0, multiview: null, wall: null, pos: 1500 };
  const boot1 = await premiumHdr();
  const saved = (tries) => Object.assign({}, boot1.store, { 'f1tv.watching': JSON.stringify(Object.assign({}, state, { at: boot1.clock.now(), tries })) });
  // While it opens, the moment stays saved (a restart now comes back to it), counted as one try.
  const first = await premiumHdr({ store: saved(undefined) });
  assert.equal(JSON.parse(first.store['f1tv.watching']).tries, 1);
  await first.advance(4000);
  assert.equal(first.player.loads.at(-1).start, 1500);
  // Tried twice already (resuming may be what fails): not again.
  const third = await premiumHdr({ store: saved(2) });
  await third.advance(4000);
  assert.notEqual(third.screen(), 'player');
  assert.equal(third.store['f1tv.watching'], '');
});

test('a feed chosen while a resumed multiview waits for its big feed is not overridden', async () => {
  const app = await premiumHdr();
  app.net.info = async () => ({ epochAtZero: 1.7e9, windowStart: 0, windowEnd: 7200 });
  await play(app, 'Race');
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  app.net.play = premiumOffer;
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  app.player.pos = 2345;
  await app.advance(3100);
  const again = await premiumHdr({ store: app.store, info: app.net.info, play: premiumOffer });
  await again.advance(4000);
  assert.ok(!again.player.current.grid);
  await again.press('CH_DOWN');   // another feed, before the multiview takes over
  await again.advance(1000);
  again.player.progress = true;
  await again.advance(5000);
  assert.ok(!again.player.current.grid, 'the viewer\'s feed stays');
});

// ---------- multiview from F1's player_tm feeds ----------

const TM = { streamType: 'HDR_UHD_HLSCK', main: '1025', who: 'TOKEN', keyHeaders: { ascendontoken: 'TOKEN', entitlementtoken: 'ENT' },
  feeds: { 1025: 'https://cdn/101/1025/tm.m3u8', 1033: 'https://cdn/101/1033/tm.m3u8', 1009: 'https://cdn/101/1009/tm.m3u8' } };
const tmGridOf = (grids, fails) => async (masters, layout, opts) => {
  grids.push({ masters, layout, opts });
  if (fails && fails()) throw new Error('grid helper: refused');
  return { url: 'http://127.0.0.1:18765/stitch/' + opts.id + '/master.m3u8', width: 2880, height: 1624, start: 0 };
};
async function showLayout(app, name, dirs) {
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(name, dirs || ['RIGHT']);
  await app.pick(/^Show (this )?multiview/, ['DOWN']);
  await app.advance(3000);
}

// ---------- the helper's clear multiview: AVPlay or Shaka, learned per TV (app.js gridPlayer) ----------

const clearHdrOffer = (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '/hdr.m3u8', hdr: true, streamType: 'HDR_UHD_CMAF' });
const unsupported = () => Object.assign(new Error('Playback error: PLAYER_ERROR_NOT_SUPPORTED_FORMAT'), { info: { code: 'UNSUPPORTED', platform: 'avplay' } });
const gridPaths = (app) => app.context.Caps.report().paths;
const multiviewRow = (app) => app.$('panel-list').children.some((e) => /^Multiview/.test(e.textContent));

test('a clear multiview that AVPlay refuses (Tizen 5.5, issue #6) plays the same multiview on Shaka', async () => {
  const app = await premiumHdr({ play: clearHdrOffer });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  app.player.hold = deferred();
  await showLayout(app, /^Big \+ 2$/);
  const first = app.player.current;
  assert.equal(first.grid.engine, 'hevc');
  assert.equal(first.grid.player, 'avplay', 'AVPlay first, as before');
  assert.equal(first.capsPath, 'avplay:grid');
  const h = app.player.hold;
  app.player.hold = null;
  h.reject(unsupported());
  await app.advance(6000);
  const s = app.player.current;
  assert.notEqual(s, first);
  assert.ok(s.grid, 'still a multiview');
  assert.equal(s.grid.layout, 'side2');
  assert.equal(s.grid.player, 'shaka');
  assert.equal(s.capsPath, 'shaka:grid');
  assert.equal(gridPaths(app)['avplay:grid'].failed, 1);
  await app.advance(3000);
  assert.ok(gridPaths(app)['shaka:grid'].ok >= 1, 'Caps learns that Shaka plays it');
  assert.doesNotMatch(app.toast() || '', /Multiview didn't work/);
});

test('once AVPlay has refused clear multiviews twice on this TV, the next one starts on Shaka', async () => {
  const app = await premiumHdr({ play: clearHdrOffer });
  app.context.Caps.failed('avplay:grid');
  app.context.Caps.failed('avplay:grid');
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  await showLayout(app, /^Big \+ 2$/);
  assert.equal(app.player.current.grid.player, 'shaka');
  assert.equal(app.player.loads.filter((l) => /hdr\.m3u8/.test(l.url)).length >= 1, true);
});

test('a clear multiview that fails on both engines plays its big feed alone', async () => {
  const app = await premiumHdr({ play: clearHdrOffer });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  app.player.hold = deferred();
  await showLayout(app, /^Big \+ 2$/);
  let h = app.player.hold;
  app.player.hold = deferred();
  h.reject(unsupported());
  await app.advance(6000);
  assert.equal(app.player.current.grid.player, 'shaka');
  h = app.player.hold;
  app.player.hold = null;
  h.reject(Object.assign(new Error('Shaka error 4032'), { info: { code: 'UNSUPPORTED', platform: '4032' } }));
  await app.advance(6000);
  assert.ok(app.player.current && !app.player.current.grid, 'one feed plays');
  assert.equal(app.player.current.feed, 'INTERNATIONAL');
  assert.match(app.toast(), /Multiview didn't work/);
});

test('a clear SDR multiview that fails on both engines leaves the video\'s SDR route alone (single feeds keep Shaka cenc)', async () => {
  const asked = [];
  const app = await premiumHdr({ hdrCapable: false, capsRouting: true,
    play: (id, channel, opts) => { asked.push(Object.assign({ channel }, opts)); return Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'SDR_HD_CMAF' }); } });
  app.context.Caps.browser = () => true;   // the browser's cenc works (the stub's probe would say no after 10 s)
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  const singles = () => asked.filter((o) => 'langs' in o);   // one-feed requests (a multiview's carry no langs)
  const single = singles().at(-1), before = singles().length, route = app.player.current.capsRoute;
  assert.equal(route, 'shaka:cenc');
  app.player.hold = deferred();
  await showLayout(app, /^Big \+ 2$/);
  assert.equal(app.player.current.capsPath, 'avplay:grid');
  let h = app.player.hold;
  app.player.hold = deferred();
  h.reject(unsupported());
  await app.advance(6000);
  assert.equal(app.player.current.grid.player, 'shaka');
  h = app.player.hold;
  app.player.hold = null;
  h.reject(unsupported());
  await app.advance(6000);
  assert.ok(!app.player.current.grid, 'one feed after both engines failed');
  await app.press('CH_DOWN');   // another feed: its own PLAY request, by the video's SDR route
  await app.advance(6000);
  assert.ok(singles().length > before, 'the next feed asks for its offer');
  const after = singles().at(-1);
  assert.equal(after.cenc, single.cenc);
  assert.equal(app.player.current.capsRoute, route, 'the next feed takes the same SDR route');
});

test('a clear SDR multiview that never starts on AVPlay (the start watch) plays on Shaka', async () => {
  const app = await premiumHdr({ hdrCapable: false,
    play: (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'SDR_HD_CMAF' }) });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  app.player.progress = false;
  await showLayout(app, /^Big \+ 2$/);
  const first = app.player.current;
  assert.equal(first.grid.player, 'avplay');
  await app.advance(20000);
  app.player.progress = true;
  await app.advance(5000);
  assert.equal(app.player.current.grid && app.player.current.grid.player, 'shaka');
});

test('a clear multiview the helper can\'t build (feeds that differ) is no engine\'s fault: no Shaka retry, nothing learned', async () => {
  const app = await premiumHdr({ play: clearHdrOffer });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  app.player.hold = deferred();
  await showLayout(app, /^Big \+ 2$/);
  const h = app.player.hold;
  app.player.hold = null;
  h.reject(new Error('HDR: feeds differ in discontinuities'));
  await app.advance(6000);
  assert.ok(app.player.current && !app.player.current.grid, 'the big feed alone, as before');
  assert.match(app.toast(), /Multiview didn't work/);
  const paths = gridPaths(app);
  assert.ok(!paths['avplay:grid'] || paths['avplay:grid'].failed === 0, JSON.stringify(paths['avplay:grid']));
  assert.ok(!paths['shaka:grid'], 'Shaka never tried');
});

test('a clear multiview whose feeds can\'t be read (a CDN 503): the same multiview once more, nothing held against it', async () => {
  const app = await premiumHdr({ play: clearHdrOffer });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  app.player.hold = deferred();
  await showLayout(app, /^Big \+ 2$/);
  const h = app.player.hold;
  app.player.hold = null;
  h.reject(Object.assign(new Error('HDR: media request failed (503)'), { info: { code: 'NETWORK_ERROR', platform: null } }));
  await app.advance(6000);
  assert.ok(app.player.current.grid, 'still the multiview');
  assert.equal(app.player.current.grid.player, 'avplay', 'the same way once more');
  await app.advance(3000);
  const paths = gridPaths(app);
  assert.equal(paths['avplay:grid'].failed, 0, 'a transient failure is never held against the way');
  assert.ok(paths['avplay:grid'].ok >= 1);
});

test('a multiview whose feeds\' offers fail with a server error (503): asked once more, then it plays; nothing held against a way', async () => {
  let fails = 1;
  const app = await premiumHdr({ play: (id, channel, opts) => (channel && fails-- > 0 ?
    Promise.reject(Object.assign(new Error('F1 answered 503'), { status: 503 })) : clearHdrOffer(id, channel, opts)) });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  await showLayout(app, /^Big \+ 2$/);
  await app.advance(6000);
  assert.ok(app.player.current.grid, 'the multiview plays after one more try');
  const paths = gridPaths(app);
  assert.ok(!paths['avplay:grid'] || !paths['avplay:grid'].failed, JSON.stringify(paths['avplay:grid']));
});

test('a clear multiview that AVPlay\'s preparation hangs on: AVPlay once more (as one feed), a second hang goes to Shaka', async () => {
  const app = await premiumHdr({ play: clearHdrOffer });
  app.player.kind = 'avplay';
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  app.player.hold = deferred();
  await showLayout(app, /^Big \+ 2$/);
  const hang = () => Object.assign(new Error('The video player did not start'), { code: 'PREPARE_TIMEOUT' });
  let h = app.player.hold;
  app.player.hold = deferred();
  h.reject(hang());
  await app.advance(6000);
  assert.equal(app.player.current.grid.player, 'avplay', 'opened over the hung preparation once');
  h = app.player.hold;
  app.player.hold = null;
  h.reject(hang());
  await app.advance(6000);
  assert.equal(app.player.current.grid.player, 'shaka', 'AVPlay stuck: Shaka plays the multiview');
  assert.equal(app.player.current.grid.layout, 'side2');
});

test('an encrypted multiview stays on AVPlay: no Shaka route for cbcs', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  app.player.hold = deferred();
  await showLayout(app, /^Big \+ 2$/);
  assert.equal(app.player.current.grid.player, undefined);
  assert.equal(app.player.current.capsPath, 'avplay:drmgrid', 'its own way, not the single feed\'s 4K HDR');
  const h = app.player.hold;
  app.player.hold = null;
  h.reject(unsupported());
  await app.advance(6000);
  assert.ok(!app.player.current.grid, 'no other way: the big feed alone');
  assert.equal(gridPaths(app)['avplay:drmgrid'].failed, 1);
  assert.equal(gridPaths(app)['avplay:hdr'].failed || 0, 0, 'single-feed 4K HDR not blamed');
  assert.equal(app.player.current.capsPath, 'avplay:hdr', 'the big feed plays its 4K HDR');
  await app.press('UP');
  assert.ok(!multiviewRow(app), 'not offered again in this video');
});

test('encrypted multiviews that keep failing leave single-feed 4K HDR on (issue #6: a TV may refuse only multiviews)', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  app.context.Caps.failed('avplay:drmgrid');
  app.context.Caps.failed('avplay:drmgrid');   // ruled out on this TV
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(3000);
  assert.equal(app.player.current.capsPath, 'avplay:hdr');
  assert.ok(app.player.current.hdr);
  await app.press('UP');
  await app.press('BACK');
  await app.advance(500);
  await app.press('UP');
  assert.ok(!multiviewRow(app), 'no way left for the copy-protected multiview');
});

test('a clear multiview on Shaka that never starts, with AVPlay ruled out on this TV: the big feed, AVPlay not tried', async () => {
  const app = await premiumHdr({ play: clearHdrOffer });
  app.context.Caps.failed('avplay:grid');
  app.context.Caps.failed('avplay:grid');
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  app.player.progress = false;
  await showLayout(app, /^Big \+ 2$/);
  const shaka = app.player.current;
  assert.equal(shaka.grid.player, 'shaka');
  await app.advance(30000);
  app.player.progress = true;
  await app.advance(5000);
  assert.notEqual(app.player.current, shaka);
  assert.ok(!app.player.current.grid, 'the big feed alone');
  assert.equal(gridPaths(app)['shaka:grid'].failed, 1);
  assert.equal(gridPaths(app)['avplay:grid'].failed, 2, 'AVPlay not tried again');
});

test('with both engines ruled out on this TV, the helper\'s clear multiview isn\'t offered (no failed start per try)', async () => {
  const app = await premiumHdr({ play: clearHdrOffer });
  ['avplay:grid', 'shaka:grid'].forEach((p) => { app.context.Caps.failed(p); app.context.Caps.failed(p); });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  await app.press('UP');   // the first time, the playlist is read
  await app.press('BACK');
  await app.advance(500);
  await app.press('UP');
  assert.equal(app.$('panel-title').textContent, 'Watch options');
  assert.ok(!multiviewRow(app));
});

test('after both engines failed for a video, it offers no multiview; the next start does (one failure each is no verdict)', async () => {
  const app = await premiumHdr({ play: clearHdrOffer });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  app.player.hold = deferred();
  await showLayout(app, /^Big \+ 2$/);
  let h = app.player.hold;
  app.player.hold = deferred();
  h.reject(unsupported());
  await app.advance(6000);
  h = app.player.hold;
  app.player.hold = null;
  h.reject(unsupported());
  await app.advance(6000);
  assert.ok(!app.player.current.grid);
  await app.press('UP');
  assert.equal(app.$('panel-title').textContent, 'Watch options');
  assert.ok(!multiviewRow(app), 'not again in this video');
  assert.equal(gridPaths(app)['avplay:grid'].failed, 1);
  assert.equal(gridPaths(app)['shaka:grid'].failed, 1);
  const again = await premiumHdr({ store: app.store, play: clearHdrOffer });   // the next start, what Caps learned kept
  await again.advance(4000);   // resumes the video at the saved moment
  assert.ok(again.player.current && !again.player.current.grid);
  again.player.progress = true;
  await again.advance(1000);
  await again.press('UP');
  await again.press('BACK');
  await again.advance(500);
  await again.press('UP');
  assert.ok(multiviewRow(again), 'the next video tries again');
  assert.equal(gridPaths(again)['avplay:grid'].failed, 1, 'Caps kept');
});

test('a clear 4K HDR player_tm answer gives a multiview its feeds without a PLAY each: only the sound feed is asked', async () => {
  const asked = [];
  const tmClear = (id, channel) => ({ url: 'https://tm/' + id + '/' + (channel || 'main') + '/hdr.m3u8', hdr: true, streamType: 'HDR_UHD_CMAF', licenseUrl: '', fromTm: true });
  const app = await premiumHdr({ play: (id, channel, opts) => { asked.push({ channel, opts }); return clearHdrOffer(id, channel); }, tmClear });
  await play(app, 'Race');
  await app.advance(1000);
  const before = asked.length;
  await showLayout(app, /^Big \+ 2$/);
  const g = app.player.current.grid;
  assert.ok(g && g.engine === 'hevc', JSON.stringify(g && g.engine));
  const now = asked.slice(before);
  assert.equal(now.length, 1, 'one PLAY: ' + JSON.stringify(now));
  assert.ok(now[0].opts && !now[0].opts.hdrOnly, 'the sound feed with its full offer');
  assert.equal(g.streams.filter((x) => x.fromTm).length, 2);
});

test('player_tm feeds that don\'t match the sound feed\'s own offer (encrypted there): every feed asked the usual way', async () => {
  const asked = [];
  const tmClear = (id, channel) => ({ url: 'https://tm/' + id + '/' + (channel || 'main') + '/hdr.m3u8', hdr: true, streamType: 'HDR_UHD_CMAF', licenseUrl: '', fromTm: true });
  const encrypted = (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '/hdr.m3u8', hdr: true, hdrEncrypted: true,
    streamType: 'HDR_UHD_CMAFFP', licenseUrl: 'https://la/' + id, widevineManifestUrl: 'https://cdn/' + id + '/wv.mpd' });
  const app = await premiumHdr({ play: (id, channel, opts) => { asked.push({ channel, opts }); return encrypted(id, channel); }, tmClear });
  await play(app, 'Race');
  await app.advance(1000);
  const before = asked.length;
  await showLayout(app, /^Big \+ 2$/);
  await app.advance(2000);
  const g = app.player.current.grid;
  assert.ok(g, 'a multiview');
  assert.equal(g.streams.filter((x) => x.fromTm).length, 0);
  assert.ok(asked.length - before >= 3, 'asked anew: ' + (asked.length - before));
});

test('a player_tm answer in CMAF (weeks-old replays) makes no player_tm multiview: the usual one, nothing held against it', async () => {
  const asked = [], grids = [];
  const app = await premiumHdr({ play: tmOffers(asked), tm: Object.assign({}, TM, { streamType: 'HDR_UHD_CMAF' }), tmGrid: tmGridOf(grids) });
  await play(app, 'Race');
  await app.advance(1000);
  await showLayout(app, /^Big \+ 2$/);
  assert.equal(grids.length, 0, 'the helper never got a CMAF answer to unpack');
  assert.ok(app.player.current.grid && app.player.current.grid.engine !== 'tm', JSON.stringify(app.player.current.grid && app.player.current.grid.engine));
  const caps = app.context.Caps.report().paths['shaka:tmgrid'];
  assert.ok(!caps || !caps.failed);
});

test('a multiview from F1\'s player_tm answer: no PLAY request per feed, the helper\'s grid of their masters, on Shaka', async () => {
  const asked = [], grids = [];
  const app = await premiumHdr({ play: tmOffers(asked), tm: TM, tmGrid: tmGridOf(grids) });
  await play(app, 'Race');
  await app.advance(1000);
  const before = asked.length;
  await showLayout(app, /^Big \+ 2$/);
  const s = app.player.current;
  assert.equal(s.grid.engine, 'tm');
  assert.equal(asked.length, before, 'every feed is in the one answer');
  assert.deepEqual(Array.from(grids[0].masters), [TM.feeds[1025], TM.feeds[1033], TM.feeds[1009]]);
  assert.equal(grids[0].layout, 'side2');
  assert.match(s.url, /^http:\/\/127\.0\.0\.1:18765\/stitch\/tm[a-z0-9]+\/master\.m3u8$/);
  assert.ok(s.hdr && s.hlsAes && s.keyHeaders.ascendontoken === 'TOKEN', 'Shaka sends the tokens with the commentary\'s key requests');
  assert.equal(s.capsPath, 'shaka:tmgrid');
  // The sound: the sound feed's own, else F1 LIVE's, else the main feed's.
  assert.deepEqual(Array.from(grids[0].opts.sound), [TM.feeds[1025], TM.feeds[1033], TM.feeds[1025]]);
  assert.match(app.$('osd-feed').textContent, /^Multiview · 3 feeds · HDR/);
  // Sound from the onboard: its team radio (onboardSound), from its own master.
  await app.press('UP');
  await app.moveTo(/^Sound from/, ['UP', 'DOWN']);
  await app.press('RIGHT', 'RIGHT');
  await app.advance(6500);
  const g = app.player.current.grid;
  assert.equal(g.engine, 'tm');
  assert.equal(grids.at(-1).opts.sound[0], TM.feeds[1009]);
  assert.equal(app.player.current.onboardSound, true);
});

test('player_tm multiview: a layout the helper refuses plays the usual way, and this video does not try again', async () => {
  const asked = [], grids = [];
  let fail = true;
  const app = await premiumHdr({ play: tmOffers(asked), tm: TM, tmGrid: tmGridOf(grids, () => fail) });
  fourFeeds(app);
  await play(app, 'Race');
  await app.advance(1000);
  // Big + 2: the helper refuses it, so the same multiview plays the usual way, and this video doesn't try again.
  await showLayout(app, /^Big \+ 2$/, ['RIGHT', 'DOWN', 'LEFT']);
  await app.advance(3000);
  assert.equal(grids.length, 1);
  assert.equal(app.player.current.grid.layout, 'side2');
  assert.equal(app.player.current.grid.engine, 'hevc');
  fail = false;
  await showLayout(app, /^Big \+ 3$/, ['RIGHT', 'DOWN', 'LEFT', 'UP']);
  assert.equal(grids.length, 1, 'not again for this video');
  assert.equal(app.player.current.grid.engine, 'hevc');
});

test('a player_tm multiview that never plays: the same multiview the usual way, and Caps learns it', async () => {
  const asked = [], grids = [];
  const app = await premiumHdr({ play: tmOffers(asked), tm: TM, tmGrid: tmGridOf(grids) });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  app.player.progress = false;
  await showLayout(app, /^Big \+ 2$/);
  assert.equal(app.player.current.grid.engine, 'tm');
  const tmStream = app.player.current;
  await app.advance(40000);
  app.player.progress = true;
  await app.advance(5000);
  // The start watch gave up on it (no progress at first): the retry is the usual multiview.
  assert.notEqual(app.player.current, tmStream);
  assert.equal(app.player.current.grid.engine, 'hevc');
  assert.equal(app.player.current.grid.layout, 'side2');
  // Fresh offers the usual way, not the player_tm masters (AVPlay's grid needs CMAF).
  assert.ok(app.player.current.grid.streams.every((x) => !x.hlsAes && !/tm\.m3u8/.test(x.url)), JSON.stringify(app.player.current.grid.streams.map((x) => x.url)));
  assert.notEqual(app.player.current.capsPath, 'shaka:hlsaes');
  assert.equal(JSON.parse(app.store['f1tv.caps'] || '{"paths":{}}').paths['shaka:tmgrid'].failed > 0 ||
    app.context.Caps.report().paths['shaka:tmgrid'].failed > 0, true);
});

test('a player_tm multiview that fails while playing: the same multiview the usual way, not player_tm again', async () => {
  const asked = [], grids = [];
  const app = await premiumHdr({ play: tmOffers(asked), tm: TM, tmGrid: tmGridOf(grids) });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  await showLayout(app, /^Big \+ 2$/);
  await app.advance(5000);
  assert.equal(app.player.current.grid.engine, 'tm');
  app.player.listeners.error('Playback error 3016: media decode', { code: 'MEDIA_ERROR', platform: '3016' });
  await app.advance(8000);
  assert.equal(grids.length, 1, 'no second player_tm grid');
  assert.equal(app.player.current.grid.engine, 'hevc');
  assert.ok(app.player.current.grid.streams.every((x) => !x.hlsAes));
});

// ---------- instant feed switches: one master for every feed (js/combo.js) ----------

const comboOf = (list, o) => ({ uri: 'blob:combo-' + list.map((x) => x.index).join(''), master: '#EXTM3U', range: (o && o.range) || 'HLG',
  feeds: list.map((x, k) => ({ index: x.index, channel: x.channel, url: x.url, k, variants: [], audio: {} })) });

test('a 4K HDR replay plays every feed from one master: feed switches stay in the player, with no PLAY request', async () => {
  const asked = [];
  const app = await premiumHdr({ play: tmOffers(asked), tm: TM, combo: comboOf });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  const s = app.player.current;
  assert.equal(s.combo.uri, 'blob:combo-012', 'the start loads the combined master');
  assert.equal(s.combo.k, 0);
  assert.deepEqual(Array.from(app.combos[0].list, (x) => x.channel), ['1025', '1033', '1009']);
  assert.deepEqual(Array.from(app.combos[0].o.soundFrom), ['1033', '1025']);
  const before = asked.length;
  await app.press('CH_DOWN');
  await app.advance(1000);
  const t = app.player.current;
  assert.ok(t.comboSwitch && t.combo.k === 1 && t.feed === 'F1 LIVE');
  assert.equal(asked.length, before, 'no PLAY request for a feed of the master');
  assert.deepEqual(app.player.comboSwitches, [1]);
  assert.equal(t.url, TM.feeds[1033], 'the feed\'s own address, for what needs one');
  assert.match(app.$('osd-feed').textContent, /^F1 LIVE/);
  // Its neighbours are made ready for the next switch (feed numbers in the master).
  await app.advance(3000);
  const last = app.player.prepared.at(-1), ks = last.map((x) => x.k);
  assert.ok(ks.includes(0) && ks.includes(2), JSON.stringify(app.player.prepared));
  assert.equal(last.find((x) => x.k === 2).audio, 'teamradio', 'the onboard is prepared with its team radio');
  assert.equal(last.find((x) => x.k === 0).audio, 'eng');
  // And to the onboard: the same way; its sound is its team radio (onboardSound).
  await app.press('CH_DOWN');
  await app.advance(1000);
  assert.equal(app.player.current.combo.k, 2);
  assert.equal(app.player.current.onboardSound, true);
  assert.equal(asked.length, before);
});

test('an instant switch that doesn\'t show the new feed switches the usual way, and the video switches the usual way from then on', async () => {
  const asked = [];
  const app = await premiumHdr({ play: tmOffers(asked), tm: TM, combo: comboOf, comboFails: () => true });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  const before = asked.length;
  await app.press('CH_DOWN');
  await app.advance(3000);
  assert.deepEqual(app.player.comboSwitches, [1]);
  assert.equal(app.player.current.feed, 'F1 LIVE');
  assert.ok(!app.player.current.comboSwitch, 'the usual switch');
  assert.ok(asked.length > before, 'with its PLAY request');
  const caps = app.context.Caps.report().paths['shaka:hlsaes'];
  assert.ok(!caps || !caps.failed, 'not held against the way of playing');
  // From then on the usual switches, without the combined master.
  const built = app.combos.length;
  for (const key of ['CH_DOWN', 'CH_UP', 'CH_UP']) {
    await app.press(key);
    await app.advance(3000);
    assert.ok(!app.player.current.combo && !app.player.current.comboSwitch, key);
  }
  assert.deepEqual(app.player.comboSwitches, [1]);
  assert.equal(app.combos.length, built);
});

test('Pro and SDR with a web answer that isn\'t CMAF (replays before 2025): no combined master, feed switches as before', async () => {
  // A Pro-like account: F1 gives no 4K HDR, the web offer plays; no Tiledmedia answer is kept.
  const asked = [];
  const app = await boot({ multiview: true, hdrCapable: true, play: (id, ch, o) => { asked.push(o); return Promise.resolve({ url: 'https://cdn/' + id + '/' + (ch || 'main') + '.m3u8', streamType: 'HLS' }); },
    combo: comboOf });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  assert.ok(!app.player.current.combo);
  await app.press('CH_DOWN');
  await app.advance(1000);
  assert.ok(!app.player.current.combo && !app.player.current.comboSwitch);
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/1033.m3u8');
  assert.equal(app.combos.length, 0, 'never built');
  assert.deepEqual(app.player.comboSwitches, []);
});

/** A Pro-like account (no 4K HDR from F1): the web answer, clear CMAF HLS per feed (2025 on). */
const webCmaf = (asked) => (id, ch, o) => { asked.push({ ch, o }); return Promise.resolve({ url: 'https://cdn/' + id + '/' + (ch || 'main') + '/web.m3u8', streamType: 'SDR_HD_CMAF' }); };

test('Pro and SDR: the feeds visited go into one SDR master from their web answers, so going back to one is instant', async () => {
  const asked = [];
  const app = await boot({ multiview: true, hdrCapable: true, play: webCmaf(asked), combo: comboOf });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  assert.ok(!app.player.current.combo, 'one feed known: its own master');
  assert.equal(app.combos.length, 0);
  // A new feed: its PLAY request as always, then a master of both feeds, loaded at the new one.
  await app.press('CH_DOWN');
  await app.advance(3000);
  assert.equal(asked.length, 2);
  assert.deepEqual(Array.from(app.combos.at(-1).list, (x) => x.url), ['https://cdn/101/main/web.m3u8', 'https://cdn/101/1033/web.m3u8']);
  assert.equal(app.combos.at(-1).o.range, 'SDR');
  const s = app.player.current;
  assert.ok(s.combo && !s.comboSwitch && s.combo.k === 1 && s.feed === 'F1 LIVE', JSON.stringify(s.combo));
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/1033/web.m3u8');
  // Back to the first feed: in the same player, no request.
  await app.press('CH_UP');
  await app.advance(1000);
  assert.equal(asked.length, 2, 'no PLAY request for a feed already visited');
  assert.ok(app.player.current.comboSwitch && app.player.current.combo.k === 0);
  assert.deepEqual(app.player.comboSwitches, [0]);
  // On to F1 LIVE (instant) and the onboard (new: its request and a master of all three).
  await app.press('CH_DOWN');
  await app.advance(1000);
  assert.deepEqual(app.player.comboSwitches, [0, 1]);
  await app.press('CH_DOWN');
  await app.advance(3000);
  assert.equal(asked.length, 3);
  assert.deepEqual(Array.from(app.combos.at(-1).list, (x) => x.index), [0, 1, 2]);
  assert.ok(app.player.current.combo.k === 2 && !app.player.current.comboSwitch);
  assert.equal(app.player.current.onboardSound, true, 'the onboard plays its team radio');
});

test('a feed AVPlay took over from Shaka: the next switch builds no SDR combined master (it would be Shaka again)', async () => {
  const asked = [];
  const app = await boot({ multiview: true, hdrCapable: true, play: webCmaf(asked), combo: comboOf });
  app.player.hold = deferred();
  await play(app, 'Race');
  const h = app.player.hold; app.player.hold = null;
  h.reject(Object.assign(new Error('Shaka Error 4032'), { info: { code: 'UNSUPPORTED', platform: '4032' } }));
  await app.advance(1000);
  assert.equal(app.player.current.capsPath, 'avplay:clear', 'AVPlay took over');
  app.player.progress = true;
  await app.advance(1000);
  await app.press('CH_DOWN');
  await app.advance(3000);
  assert.equal(app.combos.length, 0, 'no combined master: Shaka is off for this video');
  assert.equal(app.player.current.capsPath, 'avplay:clear');
  assert.equal(app.player.current.feed, 'F1 LIVE');
});

test('a combined master that doesn\'t load: the feed\'s own master at once, and the usual switches for the video', async () => {
  const asked = [];
  const app = await boot({ multiview: true, hdrCapable: true, play: webCmaf(asked), combo: comboOf });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  app.player.switchTo = ((orig) => (s, start) => (s.combo && !s.comboSwitch ? Promise.reject(new Error('Playback error 4001')) : orig(s, start)))(app.player.switchTo);
  await app.press('CH_DOWN');
  await app.advance(4000);
  const s = app.player.current;
  assert.equal(s.feed, 'F1 LIVE');
  assert.ok(!s.combo, 'its own master');
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/1033/web.m3u8');
  assert.deepEqual(asked.map((x) => x.ch || 'main'), ['main', '1033'], 'its own answer again: no second PLAY');
  const built = app.combos.length;
  await app.press('CH_UP');
  await app.advance(3000);
  assert.ok(!app.player.current.combo && !app.player.current.comboSwitch);
  assert.equal(app.combos.length, built, 'no more combined masters for this video');
});

test('a PLAY answer that comes after the viewer moved to another video never joins that video\'s master', async () => {
  const asked = [], held = [];
  const answers = (id, ch) => {
    asked.push({ id, ch });
    const answer = { url: 'https://cdn/' + id + '/' + (ch || 'main') + '/web.m3u8', streamType: 'SDR_HD_CMAF' };
    if (id === 101 && ch === '1033') return new Promise((r) => held.push(() => r(answer)));   // the Race's F1 LIVE, late
    return Promise.resolve(answer);
  };
  const app = await boot({ multiview: true, hdrCapable: true, play: answers, combo: comboOf });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(1000);
  await app.press('CH_DOWN');   // asks for the Race's F1 LIVE: held
  await app.advance(500);
  await app.stop();
  for (let i = 0; i < 3 && app.screen() !== 'browse'; i++) await app.press('BACK');
  await play(app, 'Qualifying');
  await app.advance(1000);
  held.forEach((f) => f());   // the Race's answer arrives now
  await app.advance(1000);
  assert.equal(app.player.current.contentId, 103);
  // Another of Qualifying's feeds (round the list the other way, so the Race's F1 LIVE answer isn't replaced first):
  // a master of Qualifying's feeds only.
  await app.press('CH_UP');
  await app.advance(3000);
  assert.ok(app.combos.length > 0, 'a master was built');
  for (const c of app.combos) assert.ok(c.list.every((x) => /\/103\//.test(x.url)), JSON.stringify(c.list));
  assert.equal(app.player.current.contentId, 103);
});

test('a combined master and then the feed\'s own player_tm master failing: the next try asks F1 anew, never the same master again', async () => {
  const asked = [];
  const app = await premiumHdr({ play: tmOffers(asked), tm: TM, combo: comboOf });
  const load = app.player.load;
  app.player.load = (s, start) => {
    app.player.loads.push({ url: s.url, start, combo: !!s.combo, hlsAes: !!s.hlsAes });
    if (s.combo || s.hlsAes) { app.player.current = s; return Promise.reject(new Error('Playback error 4001')); }
    app.player.loads.pop();
    return load(s, start);
  };
  await play(app, 'Race');
  await app.advance(20000);
  const tmLoads = app.player.loads.filter((l) => l.hlsAes && !l.combo).length;
  assert.ok(tmLoads <= 1, 'the own player_tm master once: ' + JSON.stringify(app.player.loads));
  assert.ok(app.player.loads.length < 8, 'no loop');
  assert.ok(app.player.current && !app.player.current.hlsAes && !app.player.current.combo, 'today\'s other route plays');
});

test('a replay\'s progress is saved from any feed, not only the first (each is offered to continue)', async () => {
  const app = await boot();
  await app.pick(/^Race/);
  await app.advance(100);
  await app.pick(/^F1 LIVE/);
  app.player.progress = true;
  await app.advance(1000);
  app.player.pos = 1900;
  await app.advance(31000);
  assert.ok(app.saved.some((a) => a[0] === 101 && a[1] >= 1800), JSON.stringify(app.saved));
});

test('live: no combined master (whether every feed\'s live playlist grows in step is unchecked)', async () => {
  const asked = [];
  const app = await premiumHdr({ play: tmOffers(asked), tm: TM, combo: comboOf });
  await play(app, 'Race');
  await app.advance(1000);
  assert.ok(app.player.current.combo, 'the replay has one');
  await app.stop();
  for (let i = 0; i < 3 && app.screen() !== 'browse'; i++) await app.press('BACK');
  const built = app.combos.length;
  await playLive(app);
  await app.advance(3000);
  assert.ok(app.player.current && !app.player.current.combo, 'live plays its own master');
  assert.equal(app.combos.length, built, 'nothing built for live');
});

test('Sound from chosen just before opening the multiview editor applies then, and leaves the editor open (Codex review)', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  const grid = await playingBig2(app);
  const loads = app.player.loads.length;
  await app.press('UP');
  await app.moveTo(/^Sound from/, ['UP', 'DOWN']);
  await app.press('RIGHT');
  await app.moveTo(/^Multiview/, ['UP', 'DOWN']);
  await app.press('ENTER');   // within the 2 s the choice takes to settle
  await app.advance(500);
  assert.equal(app.$('panel-title').textContent, 'Multiview');
  await app.advance(4000);
  assert.ok(!app.$('panel').classList.contains('hidden'), 'the editor closed by itself');
  assert.equal(app.$('panel-title').textContent, 'Multiview');
  assert.equal(app.player.loads.length, loads + 1, 'the sound chosen applies once');
  assert.equal(app.player.current.grid.audio, grid.slots[1]);
});

test('in a multiview, Sound from picks the feed the commentary comes from, once the choice settles', async () => {
  const app = await premiumHdr({ play: premiumOffer });
  const grid = await playingBig2(app);
  assert.equal(grid.audio, grid.slots[0], 'at first the big feed\'s sound');
  const offers = [];
  app.net.play = (id, channel, opts) => { offers.push([channel, !!(opts && opts.hdrOnly)]); return premiumOffer(id, channel); };
  const loads = app.player.loads.length;
  await app.press('UP');
  await app.moveTo(/^Sound from/, ['UP', 'DOWN']);
  assert.match(app.focused(), /^Sound from‹ INTERNATIONAL/);
  await app.press('RIGHT');
  const shown = app.focused();
  await app.advance(1500);
  assert.equal(app.player.loads.length, loads, 'not while browsing');
  await app.advance(5000);
  assert.equal(app.player.loads.length, loads + 1, 'the multiview loads anew with that sound');
  const g = app.player.current.grid;
  assert.deepEqual(Array.from(g.slots), Array.from(grid.slots), 'the same feeds, in the same places');
  assert.equal(g.audio, grid.slots[1]);
  assert.equal(g.audioPos, 1);
  // An onboard's sound is its team radio, not the commentary F1 also puts on it.
  assert.equal(app.player.current.onboardSound, false, 'F1 LIVE: its commentary');
  assert.doesNotMatch(shown, /INTERNATIONAL/, 'the next feed shown while browsing');
  // The feeds keep their offers: only the new sound's feed is asked again, for its full offer (licence, commentary).
  assert.equal(offers.length, 1);
  assert.equal(offers[0][1], false);
  // The choice is saved for a restart.
  await app.advance(3100);
  assert.equal(JSON.parse(app.store['f1tv.watching']).multiview.audio, grid.slots[1]);
  // Sound from the onboard: its team radio, not the F1 LIVE commentary F1 also puts on it.
  await app.press('UP');
  await app.moveTo(/^Sound from/, ['UP', 'DOWN']);
  await app.press('RIGHT');
  await app.advance(6500);
  assert.equal(app.player.current.grid.audio, grid.slots[2]);
  assert.equal(app.player.current.onboardSound, true);
});

test('subtitles: a box behind each line, and in a multiview at the bottom of the big feed', async () => {
  const app = await premiumHdr({ play: premiumOffer, settings: { subtitles: 'eng' } });
  await playingBig2(app);
  await app.advance(600);
  app.player.listeners.subtitle({ text: 'Box, box\nfor softs', ms: 3000 });
  const box = app.$('subtitle');
  assert.ok(!box.classList.contains('hidden'));
  assert.deepEqual(box.children.filter((c) => /sub-line/.test(c.className)).map((c) => c.textContent), ['Box, box', 'for softs']);
  assert.ok(box.classList.contains('mv'));
  // Big + 2: the big feed is the left two thirds; the lines sit centred on it, as wide as it allows.
  const big = app.context.MultiviewLayouts.onScreen('side2', 1920, 1080, 'center')[0];
  assert.equal(+box.style['--sub-x'].replace('px', ''), Math.round(big.left + big.width / 2));
  assert.ok(+box.style['--sub-width'].replace('px', '') < big.width);
  assert.equal(+box.style['--sub-bottom'].replace('px', ''), Math.round(1080 - (big.top + big.height - 6) + 28));
  // One feed again: the usual place.
  await app.press('UP');
  await app.pick(/^1VER/, ['DOWN']);
  await app.advance(600);
  assert.ok(!box.classList.contains('mv'));
});

test('the multiview page shows only the layouts the TV decodes and the offer has the feed sizes for', async () => {
  const layoutsShown = async (options) => {
    const app = await premiumHdr(options);
    await play(app, 'Race');
    await app.press('UP');
    await app.pick(/^Multiview/, ['UP']);
    return app.$('panel-list').children[1].children.map((t) => t.children.find((c) => /mv-name/.test(c.className)).textContent);
  };
  // This race has three feeds: Big + 2 (no picture in picture in a tiled picture: it smears).
  assert.deepEqual(await layoutsShown({}), ['One feed', 'Big + 2']);
  // An SDR offer (HEVC to 1080p): no layout with a 1620p or 2160p feed.
  assert.deepEqual(await layoutsShown({ heights: () => [270, 360, 540, 720, 1080] }), ['One feed', 'Big + 2']);
  // A TV that decodes HEVC only as large as Big + 2's picture (2880 wide): that one.
  const asked = [];
  assert.deepEqual(await layoutsShown({ hevcDecodes: (w, h, hdr) => { asked.push(hdr); return w <= 2880; } }), ['One feed', 'Big + 2']);
  assert.ok(asked.length && asked.every((hdr) => hdr === false), 'the playing stream is SDR: the SDR picture is asked about');
});

test('no multiview row when the video has no HEVC to combine (older replays)', async () => {
  const app = await premiumHdr({ heights: () => [] });
  await play(app, 'Race');
  await app.press('UP');   // the first time, the playlist is read
  await app.press('BACK');
  assert.ok(app.$('panel').classList.contains('hidden'));
  await app.press('UP');
  assert.ok(!app.$('panel').classList.contains('hidden'));
  assert.ok(!app.$('panel-list').children.some((e) => /^Multiview/.test(e.textContent)));
});

test('a failed playlist read is tried again the next time watch options open', async () => {
  let reads = 0;
  const app = await premiumHdr({ heights: () => { reads++; if (reads === 1) throw new Error('offline'); return []; } });
  await play(app, 'Race');
  await app.press('UP');
  assert.ok(app.$('panel-list').children.some((e) => /^Multiview/.test(e.textContent)), 'unknown yet: offered');
  await app.press('BACK');
  await app.press('UP');   // read again: no HEVC
  await app.press('BACK');
  await app.press('UP');
  assert.equal(reads, 2);
  assert.ok(!app.$('panel-list').children.some((e) => /^Multiview/.test(e.textContent)));
});

test('multiview is offered whatever the account tier (F1\'s offers decide)', async () => {
  const app = await premiumHdr();
  app.api.state.location = { entitlement: 'PRO', groupId: 2 };
  await play(app, 'Race');
  await app.press('UP');
  assert.ok(app.$('panel-list').children.some((e) => /^Multiview/.test(e.textContent)));
});

test('the Up next card closes watch options, and BACK dismisses it', async () => {
  const app = await boot();
  await play(app, 'Pre-Race Show');
  app.player.trackList = { audio: [{ lang: 'eng' }, { lang: 'deu' }], text: [] };
  await app.press('UP');
  assert.ok(!app.$('panel').classList.contains('hidden'));
  app.player.listeners.ended();
  await app.advance(500);
  assert.ok(!app.$('upnext').classList.contains('hidden'));
  assert.ok(app.$('panel').classList.contains('hidden'), 'watch options still open over the card');
  await app.press('BACK');
  assert.ok(app.$('upnext').classList.contains('hidden'));
  await app.advance(12000);
  assert.equal(app.player.loads.length, 1, 'the next part started anyway');
});

test('spoiler-free mode shows replay artwork only as a tiny thumbnail, but live artwork in full', async () => {
  const app = await boot({ settings: { spoilerFree: true } });
  const tiles = app.$('rails').querySelectorAll('.tile');
  assert.equal(tiles.length, 5);
  for (const t of tiles) {
    const art = t.querySelector('.tile-art'), live = /^LIVE/.test(t.textContent);
    assert.equal(/spoiler/.test(art.className), !live, t.textContent);
    assert.equal(/w=384/.test(art.style.backgroundImage || ''), live, t.textContent);
  }
});

test('turning the timing overlay off in the account settings keeps the tower hidden', async () => {
  const app = await boot();
  await app.press('UP');
  await app.pick(/^Nicholas$/, ['RIGHT']);
  await app.pick(/^Live timing overlay/, ['DOWN']);
  assert.match(app.focused(), /Off$/);
  await app.press('BACK', 'BACK');   // the top bar, then Home
  app.timing.state = raceTiming;
  await play(app, 'Race');
  app.timing.loaded();
  app.player.pos = 1800;
  await app.advance(1000);
  assert.equal(app.towerShown(), false);
  assert.match(app.$('osd-feed').textContent, /Lap 10\/58/);   // the lap still shows in the bar
});

test('with the timing overlay off, timing is asked only while the bar shows the lap; leaving the session stops it', async () => {
  const app = await boot();
  app.context.Settings.set('timing', false);
  app.timing.state = raceTiming;
  await play(app, 'Race');
  app.timing.loaded();
  app.player.pos = 1800;
  await app.advance(6000);   // the bar has hidden
  const w = app.timing.workers.at(-1), queries = () => w.sent.filter((m) => m.cmd === 'query').length;
  const before = queries();
  await app.advance(5000);
  assert.equal(queries(), before, 'asked while nothing showed it');
  await app.press('LEFT');   // the bar again, with the lap
  await app.advance(1000);
  assert.ok(queries() > before);
  assert.match(app.$('osd-feed').textContent, /Lap 10\/58/);
  await app.press('BACK', 'BACK', 'BACK');
  assert.equal(app.screen(), 'browse');
  assert.equal(w.sent.at(-1).cmd, 'stop', 'a live race\'s timing went on in the menus');
});

test('with the timing overlay off, the paused pill still shows the lap it is paused at', async () => {
  const app = await boot();
  app.context.Settings.set('timing', false);
  app.timing.state = raceTiming;
  await play(app, 'Race');
  app.timing.loaded();
  app.player.pos = 0;        // before the start, while the bar shows
  await app.advance(6000);   // the bar has hidden
  app.player.pos = 1800;     // lap 10 by now
  app.player.paused = true;  // paused without a key (another app came in front, say)
  await app.advance(1000);
  assert.match(app.$('paused-pill').innerHTML, /paused-info">Lap 10\/58</);
});

test('the account settings offer 4K HDR on HDR TVs only, and switching it off is remembered', async () => {
  const plain = await boot();
  await plain.press('UP');
  await plain.pick(/^Nicholas$/, ['RIGHT']);
  assert.ok(!/4K HDR/.test(plain.$('screen-list').textContent), 'not on a TV without HDR');
  const app = await boot();
  app.player.hdrCapable = () => true;
  await app.press('UP');
  await app.pick(/^Nicholas$/, ['RIGHT']);
  await app.moveTo(/^4K HDR/, ['DOWN']);
  assert.match(app.focused(), /On$/);
  await app.press('ENTER');
  assert.match(app.focused(), /^4K HDR.*Off$/);
  assert.equal(app.context.Settings.get('hdr'), false);
});

// ---------- the timing tower ----------

const driverRow = (pos, tla, extra) => Object.assign({ num: String(pos), pos, tla, colour: '#123456', gap: '', interval: '', best: '',
  last: '', laps: 10 }, extra);

/** A race at lap 10 under the safety car: a leader, an interval, a car in the pits and one out. */
function busyRace(path) {
  if (path !== '2025/race/') return null;
  return { type: 'Race', name: 'Race', lap: 10, totalLaps: 58, track: '4', standings: [
    driverRow(1, 'VER', { gap: '', interval: '', tyre: 'M', tyreAge: 10, stops: 0, grid: 1 }),
    driverRow(2, 'NOR', { gap: '+1.234', interval: '+1.234', tyre: 'H', tyreAge: 0, tyreNew: true, stops: 1, grid: 4 }),
    driverRow(3, 'LEC', { gap: '+3.500', interval: '+2.266', pit: true, tyre: 'S', tyreAge: 3, stops: 1, grid: 2 }),
    driverRow(4, 'HAM', { out: true, grid: 3 })] };
}

/** Q2 with 8:00 left: P1 shows its best time, and a driver with only a Q1 time keeps it, dimmed. */
function quali(path) {
  if (path !== '2025/q/') return null;
  return { type: 'Qualifying', name: 'Qualifying', part: 2, remaining: 480, standings: [
    driverRow(1, 'PIA', { best: '1:22.800', gap: '', interval: '' }),
    driverRow(2, 'RUS', { best: '1:22.950', gap: '+0.150', interval: '+0.150' }),
    driverRow(3, 'ALO', { best: '1:23.400', gap: '+0.600', interval: '+0.450', old: true }),
    driverRow(4, 'SAI', { best: '1:23.500', gap: '+0.700', interval: '+0.100', pit: true })] };
}

const towerRows = (app) => app.$('tower-rows').children.map((r) => r.children.map((c) => c.textContent + (/(old|pit|up|down)$/.test(c.className) ? '(' + c.className.split(' ').pop() + ')' : '')).join(' '));

test('the race tower shows the lap, the safety car, intervals, a car in the pits and one out', async () => {
  const app = await boot();
  app.timing.state = busyRace;
  await play(app, 'Race');
  app.timing.loaded();
  app.player.pos = 1800;
  await app.advance(1000);
  assert.equal(app.$('tower-label').textContent, 'Lap 10 / 58');
  assert.equal(app.$('tower-view').textContent, 'Interval');
  assert.equal(app.$('tower-flag').textContent, 'SC');
  assert.deepEqual(towerRows(app), ['1  VER Leader M', '2  NOR +1.234 H', '3  LEC In pit S', '4  HAM OUT']);
});

test('the tower views cycle in watch options: gap, laps, tyres, stops and places gained', async () => {
  const app = await boot();
  app.timing.state = busyRace;
  await play(app, 'Race');
  app.timing.loaded();
  app.player.pos = 1800;
  await app.advance(1000);
  await app.press('UP');
  await app.moveTo(/^Live timing/, ['UP']);
  const seen = [];
  for (let i = 0; i < 7; i++) {
    await app.press('RIGHT');
    await app.advance(300);
    seen.push(app.towerShown() ? app.$('tower-view').textContent + ': ' + towerRows(app).slice(1, 3).join(' | ') : 'off');
  }
  assert.deepEqual(seen, [
    'Gap to leader: 2  NOR +1.234 H | 3  LEC In pit S',
    'Last lap: 2  NOR  H | 3  LEC  S',
    'Best lap: 2  NOR  H | 3  LEC  S',
    'Tyres: 2  NOR New H | 3  LEC 3 laps S',
    'Pit stops: 2  NOR 1 stop H | 3  LEC 1 stop S',
    'Positions: 2  NOR ▲ 2(up) H | 3  LEC ▼ 1(down) S',
    'off']);
});

test('the qualifying tower shows the part and clock, P1\'s time, and old times dimmed', async () => {
  const app = await boot();
  app.timing.state = quali;
  await play(app, 'Qualifying');
  app.timing.loaded();
  app.player.pos = 2400;
  await app.advance(1000);
  assert.equal(app.$('tower-label').textContent, 'Q2 8:00');
  assert.equal(app.$('tower-view').textContent, 'Gap to fastest');
  assert.deepEqual(towerRows(app), ['1  PIA 1:22.800', '2  RUS +0.150', '3  ALO +0.600(old)', '4  SAI +0.700(pit)']);
});

// ---------- seeking ----------

test('arrow presses preview a jump with growing steps, OK jumps there and BACK cancels', async () => {
  const app = await boot();
  app.timing.state = raceTiming;
  await play(app, 'Race');
  app.timing.loaded();
  app.player.pos = 1000;
  await app.advance(500);
  // Quick presses: 10, 10, 15 s.
  await app.press('RIGHT', 'RIGHT', 'RIGHT');
  assert.match(app.$('osd-bubble').textContent, /^17:15/);
  assert.match(app.$('osd-bubble').textContent, /Lap 10/);   // the lap at that moment
  assert.equal(app.player.pos, 1000);                         // only a preview so far
  await app.press('ENTER');
  assert.equal(app.player.pos, 1035);
  app.player.progress = true;   // it plays on from there
  await app.advance(3000);
  assert.ok(app.$('spinner').classList.contains('hidden'));
  assert.doesNotMatch(app.$('osd-hint').textContent, /Jumping/);
  app.player.progress = false;
  const at = app.player.pos;
  // A preview dropped with BACK leaves the position alone.
  await app.press('LEFT', 'LEFT');
  await app.press('BACK');
  assert.equal(app.player.pos, at);
  assert.ok(app.$('osd-bubble').classList.contains('hidden'));
  assert.equal(app.screen(), 'player');
});

test('arrows while a stream loads do not seek from position 0', async () => {
  const app = await boot();
  await play(app, 'Race');
  app.player.pos = 3000;
  const stream = deferred();
  app.net.play = () => stream.promise;
  await app.press('CH_DOWN');
  await app.press('RIGHT', 'RIGHT');
  assert.match(app.toast(), /Loading/);
  stream.resolve({ url: 'https://cdn/101/1033.m3u8', streamType: 'HLS' });
  await app.advance(500);
  assert.ok(app.player.pos > 2990, 'position ' + app.player.pos);
});

// ---------- live and signing in ----------

test('a live session asks whether to join live or start from the beginning', async () => {
  const app = await boot();
  await app.pick(/^LIVEPractice 1/);
  await app.advance(100);
  assert.match(app.$('feeds-sub').textContent, /LIVE now/);
  await app.pick(/^INTERNATIONAL/);
  assert.equal(app.$('dialog-title').textContent, 'Practice 1 is live');
  await app.press('ENTER');           // Watch live
  await app.advance(300);
  assert.equal(app.player.loads.at(-1).start, null);
  await app.press('BACK', 'BACK');
  await app.pick(/^INTERNATIONAL/);
  await app.press('RIGHT', 'ENTER');  // From the start
  await app.advance(300);
  assert.equal(app.player.loads.at(-1).start, 1015);   // just inside the DVR window
});

test('signed out, the app shows a pairing code and can browse; playing asks to sign in', async () => {
  const app = await boot({ signedOut: true });
  assert.equal(app.screen(), 'login');
  assert.equal(app.$('login-code').textContent, 'AB12CD');
  assert.match(app.focused(), /Browse without signing in/);
  await app.press('ENTER');
  await app.advance(500);
  assert.equal(app.screen(), 'browse');
  assert.equal(app.auth.cancelled, 1);
  assert.match(app.$('topnav').textContent, /Sign in$/);
  await app.pick(/^Race/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  await app.advance(300);
  assert.equal(app.screen(), 'login');
  assert.equal(app.$('login-code').textContent, 'AB12CD');   // a fresh pairing
});

test('confirming the code on the phone signs in and opens Home', async () => {
  const app = await boot({ signedOut: true });
  app.auth.pairing.resolve('TOKEN');
  await app.advance(500);
  assert.equal(app.screen(), 'browse');
  assert.match(app.toast(), /Signed in as Nicholas/);
  assert.match(app.$('topnav').textContent, /Nicholas$/);
});

test('going back to the feed list offers to continue only from a position worth it', async () => {
  const app = await boot();
  await play(app, 'Race');
  app.player.pos = 45;
  await app.advance(30000);   // saved every 30 s
  await app.stop();
  await app.pick(/^INTERNATIONAL/);
  await app.advance(300);
  assert.equal(app.screen(), 'player', 'asked to continue from 0:45');
  app.player.pos = 7450;      // the last two minutes: finished
  await app.advance(30000);
  await app.stop();
  await app.pick(/^INTERNATIONAL/);
  await app.advance(300);
  assert.equal(app.screen(), 'player', 'asked to continue a finished video');
  app.player.pos = 3600;
  await app.advance(30000);
  await app.stop();
  await app.pick(/^INTERNATIONAL/);
  assert.match(app.$('dialog-actions').textContent, /Continue from 1:00:00/);
});

// ---------- late answers (from the review) ----------

test('keys do nothing to the page left behind while the next tab loads', async () => {
  const app = await boot();
  const held = deferred();
  app.net.page = (uri) => (uri === '/archive' ? held.promise : Promise.resolve(PAGES[uri] || []));
  await app.press('UP');
  await app.pick(/^Archive$/, ['RIGHT']);
  let opened = 0;
  const video = app.net.video;
  app.net.video = (id) => { opened++; return video(id); };
  await app.press('DOWN', 'ENTER');
  await app.advance(300);
  assert.equal(opened, 0, 'opened a tile of the page that was replaced');
  assert.equal(app.screen(), 'browse');
});

test('BACK before the saved position arrives: nothing starts later', async () => {
  const app = await boot();
  const resume = deferred();
  app.net.resume = () => resume.promise;
  await app.pick(/^Race/);
  await app.advance(100);
  await app.press('ENTER');
  await app.press('BACK');
  assert.equal(app.screen(), 'browse');
  resume.resolve(1800);
  await app.advance(300);
  assert.equal(app.screen(), 'browse');
  assert.ok(app.$('dialog').classList.contains('hidden'), 'dialog over Home');
  assert.equal(app.player.loads.length, 0);
});

test('one video\'s late saved position does not start a feed of the video opened next', async () => {
  const app = await boot();
  const resume = deferred();
  app.net.resume = () => resume.promise;
  await app.pick(/^Race/);
  await app.advance(100);
  await app.press('ENTER');             // OK at once, on A's feed list
  await app.press('BACK');
  app.net.resume = () => Promise.resolve(0);
  await app.pick(/^Qualifying/);        // B's feed list
  await app.advance(100);
  assert.equal(app.screen(), 'feeds');
  resume.resolve(1800);
  await app.advance(300);
  assert.equal(app.screen(), 'feeds');
  assert.equal(app.player.loads.length, 0);
});

test('a timing answer for the video left behind is dropped once the next one plays', async () => {
  const app = await boot();
  app.timing.state = raceTiming;
  await play(app, 'Race');
  app.timing.loaded();
  app.player.pos = 1800;
  await app.advance(1000);
  assert.ok(app.towerShown());
  app.timing.hold = true;
  await app.advance(300);                // a tick asks the worker; the answer is held
  assert.ok(app.timing.held.length > 0);
  await app.press('BACK', 'BACK', 'BACK');
  app.timing.hold = false;
  const held = app.timing.held.splice(0);
  await app.pick(/^Qualifying/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  await app.advance(500);
  app.timing.hold = true;                // keep Qualifying's own answers out
  app.timing.loaded();
  held.forEach((f) => f());              // the race's answers arrive now
  await app.advance(0);
  assert.equal(app.towerShown(), false, 'the race tower shows on qualifying');
});

test('progress is saved as the position in the video, and not while a switch to the main feed loads', async () => {
  const app = await boot();
  await play(app, 'Race');
  app.player.pos = 3000;
  await app.advance(30000);
  assert.deepEqual(app.saved.map((a) => [a[0], a[1], a[2]]), [[101, 3000, 'REPLAY']]);
  app.saved.length = 0;
  await app.press('CH_DOWN');            // F1 LIVE
  await app.advance(500);
  const stream = deferred();
  app.net.play = () => stream.promise;
  await app.press('CH_UP');              // back to INTERNATIONAL (index 0), whose stream is slow
  await app.advance(30000);
  assert.deepEqual(app.saved, [], 'saved mid-switch');
});

test('BACK while a weekend page loads: it does not open over the calendar', async () => {
  const app = await boot();
  await app.press('UP');
  await app.pick(/^Schedule$/, ['RIGHT']);
  const held = deferred(), page = app.net.page;
  app.net.page = (uri) => (uri === '/PAGE/1300' ? held.promise : page(uri));
  await app.press('ENTER');
  await app.press('BACK');
  assert.equal(app.$('list-title').textContent, 'Schedule');
  held.resolve([]);
  await app.advance(300);
  assert.equal(app.$('list-title').textContent, 'Schedule');
});

test('BACK while a driver page loads: it does not open over the standings', async () => {
  const app = await boot();
  await app.press('UP');
  await app.pick(/^Standings$/, ['RIGHT']);
  const held = deferred();
  app.net.season = () => held.promise;
  await app.pick(/^P2.*Oscar Piastri/, ['DOWN']);
  await app.press('BACK');
  assert.equal(app.$('list-title').textContent, 'Standings');
  held.resolve([]);
  await app.advance(300);
  assert.equal(app.$('list-title').textContent, 'Standings');
});

test('a failure that arrives after the viewer moved on is not written on the list shown now', async () => {
  const app = await boot();
  await app.press('UP');
  const held = deferred();
  app.net.standings = () => held.promise;
  await app.pick(/^Standings$/, ['RIGHT']);
  await app.press('BACK');
  app.net.standings = () => Promise.resolve({ round: 1, drivers: [] });
  await app.press('UP');
  await app.pick(/^Schedule$/, ['RIGHT']);
  assert.equal(app.screen(), 'list');
  held.reject(new Error('HTTP 503'));
  await app.advance(300);
  assert.doesNotMatch(app.$('list-sub').textContent, /Could not load/);
});

// ---------- more from the review ----------

test('a feed asked for while an abandoned load finishes is dropped when the viewer goes back to Home', async () => {
  const app = await boot();
  await app.pick(/^Race/);
  await app.advance(100);
  const stream = deferred();
  app.net.play = () => stream.promise;
  await app.pick(/^INTERNATIONAL/);          // waits for its stream
  await app.press('BACK', 'BACK');           // bar, then stop: back on the feed list, the load still out
  assert.equal(app.screen(), 'feeds');
  await app.press('ENTER');                  // picked again: starts immediately despite the abandoned load
  await app.stop();
  await app.press('BACK');                   // and back to Home after all
  assert.equal(app.screen(), 'browse');
  stream.resolve({ url: 'https://cdn/101/main.m3u8', streamType: 'HLS' });
  app.net.play = (id, ch) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (ch || 'main') + '.m3u8', streamType: 'HLS' });
  await app.advance(2000);
  assert.equal(app.screen(), 'browse');
  assert.equal(app.player.loads.length, 0);
});

test('two quick switches where the second fails leave the playing feed current', async () => {
  const app = await boot();
  await play(app, 'Race');
  app.player.pos = 3000;
  const first = deferred();
  let n = 0;
  // F1's own refusal (api.js marks it forViewer) is shown; a technical failure isn't (below).
  app.net.play = (id, ch) => (++n === 1 ? first.promise : Promise.reject(Object.assign(new Error('Not available'), { forViewer: true })));
  await app.press('CH_DOWN');                // to F1 LIVE: waits
  await app.press('CH_DOWN');                // on to the onboard: queued, then fails
  first.resolve({ url: 'https://cdn/101/1033.m3u8', streamType: 'HLS' });
  await app.advance(1500);
  assert.match(app.toast(), /Could not play: Not available/);
  assert.equal(app.player.current.url, 'https://cdn/101/main.m3u8');
  assert.match(app.$('osd-feed').textContent, /^INTERNATIONAL/);
  app.net.play = (id, ch) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (ch || 'main') + '.m3u8', streamType: 'HLS' });
  await app.press('CH_DOWN');
  await app.advance(500);
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/1033.m3u8');
});

test('two OK presses before the saved position arrives start the video once', async () => {
  const app = await boot();
  const resume = deferred();
  app.net.resume = () => resume.promise;
  let plays = 0;
  const play0 = app.net.play;
  app.net.play = (...a) => { plays++; return play0(...a); };
  await app.pick(/^Race/);
  await app.advance(100);
  await app.press('ENTER', 'ENTER');
  resume.resolve(0);
  await app.advance(1000);
  assert.equal(app.screen(), 'player');
  assert.equal(plays, 1);
  assert.equal(app.player.loads.length, 1);
});

test('a saved-position lookup that never answers holds OK back for 3 s at most', async () => {
  const app = await boot();
  app.net.resume = () => new Promise(() => {});
  await app.pick(/^Race/);
  await app.advance(100);
  await app.press('ENTER');
  await app.advance(3100);
  assert.equal(app.screen(), 'player');
  assert.equal(app.player.loads.length, 1);
});

test('the Up next card for a part not on air yet does not keep closing watch options', async () => {
  const later = (NOW / 1000) + 3600;
  const upcoming = { ...event(101, 'Race', 'FOM_SESSION_9839', later) };
  upcoming.metadata = { ...upcoming.metadata, contentSubtype: 'LIVE_EVENT' };
  upcoming.metadata.emfAttributes = { ...upcoming.metadata.emfAttributes, sessionEndDate: String((later + 7200) * 1000) };
  const app = await boot({ pages: { '/PAGE/1252': [{ layout: 'interactive_schedule', retrieveItems: { resultObj: { containers: [{
    eventName: 'ALL', events: [event(104, 'Pre-Race Show', 'FOM_SESSION_9839001', RACE_START - 3600), upcoming] }] } } }] } });
  await play(app, 'Pre-Race Show');
  app.player.listeners.ended();
  await app.advance(500);
  assert.match(app.$('upnext-sub').textContent, /^Starts /);
  app.player.trackList = { audio: [{ lang: 'eng' }, { lang: 'deu' }], text: [] };
  await app.press('UP');
  assert.ok(!app.$('panel').classList.contains('hidden'));
  for (let i = 0; i < 7; i++) {   // in use for 35 s (a key every 5 s keeps it open)
    await app.advance(5000);
    assert.ok(!app.$('panel').classList.contains('hidden'), 'the 30 s refresh closed watch options');
    await app.press('DOWN');
  }
});

test('a live feed switch without the new feed\'s manifest facts goes to live, not to the old position', async () => {
  const app = await boot();
  await app.pick(/^LIVEPractice 1/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  await app.press('ENTER');              // Watch live
  await app.advance(300);
  app.player.pos = 4500;
  app.net.info = () => Promise.reject(new Error('HTTP 503'));
  await app.press('CH_DOWN');
  await app.advance(500);
  assert.equal(app.player.loads.at(-1).start, null);
});

test('a live feed switch that lands late starts the next switch further ahead (no drift from the live edge)', async () => {
  // The other feeds' timelines start 100 s later than the main feed's: only their wall clocks line them up.
  const app = await boot({ info: (url) => Promise.resolve({ dynamic: true, windowStart: 1000, windowEnd: 4600, delay: 25, marks: [],
    epochAtZero: NOW / 1000 - 4600 + (/\/main\./.test(url) ? 0 : 100) }) });
  app.player.live = true;
  await app.pick(/^LIVEPractice 1/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  await app.press('ENTER');              // Watch live
  await app.advance(300);
  app.player.pos = 4500;
  await app.press('CH_DOWN');
  await app.advance(500);
  const lead1 = app.player.loads.at(-1).start - 4400;
  // Shaka resolves the switch, but its picture moves later and from a keyframe before the target (Las Vegas FP1,
  // 2026-11-20): 6 s on, it shows a moment 2 s earlier than the old feed would have.
  app.player.pos = 4400 + 6 - 2;
  await app.advance(6000);
  await app.press('CH_DOWN');
  await app.advance(500);
  const lead2 = app.player.loads.at(-1).start - 4404;
  assert.ok(lead2 - lead1 > 1.2 && lead2 - lead1 < 1.8, 'lead ' + lead1 + ' then ' + lead2);
});

test('a native live switch at LIVE plays the new feed at its own live point; one behind live is time-shifted', async () => {
  const app = await boot({ play: (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.mpd',
    streamType: 'SDR_HD_DASHWV', licenseUrl: 'https://lic' }),
  // The edge (4600, the end of the range) is the wall clock minus the 25 s delay, as on the TV.
  info: () => Promise.resolve({ dynamic: true, windowStart: 1000, windowEnd: 4600, delay: 25, marks: [], epochAtZero: NOW / 1000 - 4625 }) });
  app.player.kind = 'avplay';
  app.player.live = true;
  await app.pick(/^LIVEPractice 1/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  await app.press('ENTER');              // Watch live
  await app.advance(300);
  // At LIVE (AVPlay's own live point: 35 s behind real time, 10 s from the edge): the new feed's own live point too, not a
  // shift by the lead that lands a segment-rounded few seconds later with every switch (Las Vegas FP2, 2026-11-20).
  app.player.pos = 4590;
  await app.press('CH_DOWN');
  await app.advance(500);
  assert.equal(app.player.loads.at(-1).start, null);
  assert.equal(app.player.current.startDelay, undefined);
  // Behind live: the helper shifts the manifest to the old feed's moment.
  app.player.pos = 4500;
  await app.advance(7000);
  await app.press('CH_DOWN');
  await app.advance(500);
  assert.ok(app.player.current.startDelay > 60, 'shift ' + app.player.current.startDelay);
});

// The lead the next live switch uses (3 s unless something was learned), measured from position 4500.
const nextLead = async (app) => {
  app.player.pos = 4500;
  await app.advance(7000);               // past any earlier sample's timer, no keys meanwhile
  await app.press('CH_DOWN');
  await app.advance(500);
  return app.player.loads.at(-1).start - 4500;
};

const shakaLive = async () => {
  const app = await boot();
  await app.pick(/^LIVEPractice 1/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  await app.press('ENTER');              // Watch live
  await app.advance(300);
  return app;
};

test('a switch the player plays as a reopen (the Dolby rule, player.js switchKind) learns its own lead; swaps keep theirs', async () => {
  const app = await shakaLive();
  app.player.reopen = () => true;        // the playing slot has 5.1, say: the new feed loads after it stopped
  app.player.pos = 4500;
  await app.press('CH_DOWN');
  await app.advance(500);
  app.player.pos = 4500 + 6.5 - 2.5;     // 6 s later the new feed shows 2.5 s behind where the old one would be
  await app.advance(6000);
  const reopen = await nextLead(app);
  assert.ok(reopen > 4 && reopen < 5.5, 'reopen lead ' + reopen);
  app.player.reopen = null;
  const swap = await nextLead(app);
  assert.ok(swap > 2.9 && swap < 3.6, 'swap lead ' + swap);
});

test('a switch the lead did not place teaches it nothing (the target lay past the live edge)', async () => {
  const app = await shakaLive();
  app.player.pos = 4598;                 // the lead puts the target past the window end: the stream's own edge
  await app.press('CH_DOWN');
  await app.advance(500);
  assert.equal(app.player.loads.at(-1).start, null);
  app.player.pos = 4602.5;               // 2 s behind where the old feed would be
  await app.advance(6000);
  const lead = await nextLead(app);
  assert.ok(lead > 2.9 && lead < 3.6, 'lead ' + lead);
});

test('keys pressed while a switch loads keep it from teaching the lead', async () => {
  const app = await shakaLive();
  app.player.pos = 4500;
  app.player.hold = deferred();
  await app.press('CH_DOWN');
  await app.advance(300);
  await app.press('PAUSE');
  await app.press('PLAY');
  const held = app.player.hold;
  app.player.hold = null;
  held.resolve();
  await app.advance(200);
  app.player.pos = 4500 + 6 - 2;
  await app.advance(6000);
  const lead = await nextLead(app);
  assert.ok(lead > 2.9 && lead < 3.6, 'lead ' + lead);
});

test('a switched feed frozen at its start teaches the lead nothing', async () => {
  const app = await shakaLive();
  app.player.pos = 4500;
  await app.press('CH_DOWN');
  await app.advance(500);
  await app.advance(6000);               // the position never moves from the requested start
  const lead = await nextLead(app);
  assert.ok(lead > 2.9 && lead < 3.6, 'lead ' + lead);
});

const nativeLive = async () => {
  const app = await boot({ play: (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.mpd',
    streamType: 'SDR_HD_DASHWV', licenseUrl: 'https://lic' }),
  info: () => Promise.resolve({ dynamic: true, windowStart: 1000, windowEnd: 4600, delay: 25, marks: [], epochAtZero: NOW / 1000 - 4625 }) });
  app.player.kind = 'avplay';
  app.player.live = true;
  await app.pick(/^LIVEPractice 1/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  await app.press('ENTER');              // Watch live
  await app.advance(300);
  return app;
};

test('a native switch made paused at LIVE keeps the paused moment (time-shifted), not the live point', async () => {
  const app = await nativeLive();
  app.player.pos = 4590;
  await app.press('PAUSE');
  await app.press('CH_DOWN');
  await app.advance(500);
  assert.ok(app.player.current.startDelay > 5, 'shift ' + app.player.current.startDelay);
});

test('the retry of a failed native switch at LIVE starts at the live point too', async () => {
  const app = await nativeLive();
  app.player.pos = 4590;
  app.player.hold = deferred();
  await app.press('CH_DOWN');
  await app.advance(500);
  const held = app.player.hold;
  app.player.hold = null;
  app.player.pos = 0;                    // the failed native player reports nothing
  held.reject(new Error('Could not open stream: PLAYER_ERROR_CONNECTION_FAILED'));
  await app.advance(5000);
  const urls = app.player.loads.map((l) => l.url);
  assert.ok(app.player.loads.length >= 3, urls.join());
  assert.equal(app.player.loads.at(-1).start, null);
  assert.equal(app.player.current.startDelay, undefined);
});

test('a driver\'s Grand Prix still to come shows its sprint without a trailing separator', async () => {
  const app = await boot();
  app.net.season = () => Promise.resolve([{ round: 20, name: 'Mexico City GP', pos: null, posText: '', grid: null, points: 0, status: '',
    fastest: false, quali: null, sprint: { pos: 2, points: 7 }, pending: true }]);
  await app.press('UP');
  await app.pick(/^Standings$/, ['RIGHT']);
  await app.pick(/^P1.*Lando Norris/, ['DOWN']);
  await app.advance(200);
  const row = app.$('list-inner').querySelectorAll('.list-row')[0];
  assert.equal(row.textContent, 'R20Mexico City GP  ·  Grand Prix to comesprint P2 (+7)+7 pts');
});

test('"tomorrow" is the next calendar day, also across the spring clock change', async () => {
  const tz = process.env.TZ;
  process.env.TZ = 'Europe/Oslo';
  try {
    // Saturday 28 March 2026, 23:30 in Oslo; the clocks go forward at 02:00.
    const at = (iso) => Date.parse(iso) / 1000;
    const app = await boot({ now: Date.parse('2026-03-28T22:30:00Z'), pages: { '/home': [{ layout: 'interactive_schedule', retrieveItems: {
      resultObj: { containers: [{ eventName: 'ALL', events: [
        { ...event(201, 'Race', 'R', at('2026-03-29T13:00:00Z')), metadata: { ...event(201, 'Race', 'R', at('2026-03-29T13:00:00Z')).metadata, contentSubtype: 'LIVE_EVENT' } },
        { ...event(202, 'F1 Show', 'S', at('2026-03-30T13:00:00Z')), metadata: { ...event(202, 'F1 Show', 'S', at('2026-03-30T13:00:00Z')).metadata, contentSubtype: 'LIVE_EVENT' } }] }] } } }] } });
    const badges = app.$('rails').querySelectorAll('.tile-badge').map((b) => b.textContent);
    assert.deepEqual(badges, ['Tomorrow 15:00', 'Mon 30 Mar 15:00']);
  } finally {
    if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
  }
});

// ---------- live playback ----------

/** Plays Practice 1 live (Watch live), on the given engine. */
async function playLive(app, kind) {
  app.player.kind = kind || 'shaka';
  app.player.live = true;
  // Live on AVPlay, as F1 sends live: protected DASH (the app plays it natively, 'avplay:cbcs'), unless the test answers.
  if (kind === 'avplay' && app.net.play.plain) {
    app.net.play = (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.mpd', streamType: 'DASH_WV', licenseUrl: 'https://lic' });
  }
  await app.pick(/^LIVEPractice 1/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  await app.press('ENTER');   // Watch live
  await app.advance(300);
  assert.equal(app.screen(), 'player');
}

test('the LIVE button goes back to live from behind it', async () => {
  const app = await boot();
  await playLive(app);
  app.player.pos = 3000;      // 26:40 behind live
  await app.advance(600);
  assert.equal(app.$('osd-live').textContent, 'Watch live');
  assert.match(app.$('osd-dur').textContent, /26:40 behind live/);
  await app.press('DOWN', 'ENTER');
  await app.advance(300);
  assert.equal(app.player.loads.length, 2);
  assert.equal(app.player.loads.at(-1).start, null);   // at live
});

test('RIGHT at the end of a live bar goes over to the live button; LEFT comes back without seeking', async () => {
  const app = await boot();
  await playLive(app);
  app.player.pos = 4596;                      // at live
  await app.advance(600);
  const loads = app.player.loads.length, seeks = app.player.seeks ? app.player.seeks.length : 0;
  await app.press('RIGHT');
  assert.ok(app.$('osd-live').classList.contains('focused'), 'RIGHT at live did not reach the button');
  assert.doesNotMatch(app.$('osd-hint').textContent, /LIVE button/);
  await app.press('RIGHT');                   // nothing further right
  assert.ok(app.$('osd-live').classList.contains('focused'));
  await app.press('LEFT');
  assert.ok(!app.$('osd-live').classList.contains('focused'));
  assert.ok(app.$('osd-bubble').classList.contains('hidden'), 'LEFT from the button started a seek');
  assert.equal(app.player.loads.length, loads);
  assert.equal(app.player.seeks ? app.player.seeks.length : 0, seeks);
  // Behind live, RIGHT seeks forward until the preview stops at the end; the next RIGHT reaches the button.
  app.player.pos = 4500;
  await app.advance(600);
  await app.press('RIGHT');
  assert.ok(!app.$('osd-live').classList.contains('focused'), 'behind live RIGHT seeks first');
  assert.ok(!app.$('osd-bubble').classList.contains('hidden'));
  for (let i = 0; i < 12 && !app.$('osd-live').classList.contains('focused'); i++) await app.press('RIGHT');
  assert.ok(app.$('osd-live').classList.contains('focused'), 'the preview at the end did not hand over to the button');
  assert.ok(app.$('osd-bubble').classList.contains('hidden'), 'the seek preview stayed');
  await app.press('ENTER');
  await app.advance(300);
  assert.equal(app.player.loads.at(-1).start, null);   // at live
});

test('a live stream whose own live point lies further back (player_tm multiview, ~17 s) counts as LIVE there', async () => {
  const app = await boot();
  await playLive(app);
  // Started at its own live point, it plays ~17 s from its range's end (FP1 Qatar 2026; the fake range stands still).
  app.player.pos = 4573;
  app.player.frames = 0;
  app.player.progress = true;
  await app.advance(10000);   // learned 8 s after it played, from playback that ran all along
  app.player.progress = false;
  app.player.pos = 4583;
  await app.press('GREEN');   // the bar, where LIVE shows (a key that does nothing else)
  await app.advance(600);
  assert.equal(app.$('osd-live').textContent, 'Live');
  await app.press('UP');
  assert.ok(!/^Go to live/.test(app.$('panel-list').children[0].textContent), 'no Go to live at its live point');
  await app.press('BACK');
  // Really behind it still offers the way back.
  app.player.pos = 3000;
  await app.press('GREEN');
  await app.advance(600);
  assert.equal(app.$('osd-live').textContent, 'Watch live');
});

test('a live start paused (or stalled) before its live point is learned teaches nothing: far behind stays behind', async () => {
  const app = await boot();
  await playLive(app);
  app.player.pos = 4583;
  app.player.frames = 0;
  app.player.progress = true;
  await app.advance(1000);
  app.player.progress = false;   // stalled (or held by the app while hidden) for two minutes
  await app.advance(120000);
  app.player.pos = 4583 - 120;
  await app.advance(600);
  assert.equal(app.$('osd-live').textContent, 'Watch live');
});

test('a live start playing two minutes behind its range\'s end is not taken for its live point', async () => {
  const app = await boot();
  await playLive(app);
  app.player.pos = 4470;          // ~2 min behind, playing all along
  app.player.frames = 0;
  app.player.progress = true;
  await app.advance(10000);
  app.player.progress = false;
  await app.advance(600);
  assert.equal(app.$('osd-live').textContent, 'Watch live');
});

test('a switch made at LIVE into a stream whose live point lies further back counts as LIVE there too', async () => {
  const app = await boot();
  await playLive(app);
  app.player.pos = 4596;                       // at LIVE on the first feed
  await app.advance(600);
  assert.equal(app.$('osd-live').textContent, 'Live');
  await app.press('UP');
  await app.moveTo(/^F1 LIVE/, ['DOWN']);
  await app.press('ENTER');                    // a switch at LIVE
  await app.advance(500);
  // The new feed plays 18 s from its range's end, which moves on with it (a player_tm multiview after a switch: 21-27 s).
  app.player.liveAhead = 18;
  app.player.frames = 0;
  app.player.progress = true;
  await app.advance(10000);
  app.player.progress = false;
  await app.press('GREEN');   // the bar, where LIVE shows
  await app.advance(600);
  assert.equal(app.$('osd-live').textContent, 'Live');
});

test('watch options offer Go to live while behind it', async () => {
  const app = await boot();
  await playLive(app);
  app.player.pos = 3000;
  await app.press('UP');
  assert.match(app.$('panel-list').children[0].textContent, /^Go to live−26:40$/);
  await app.moveTo(/^Go to live/, ['UP']);
  await app.press('ENTER');
  await app.advance(300);
  assert.equal(app.player.loads.length, 2);
  assert.equal(app.player.loads.at(-1).start, null);
});

test('a jump on a live stream played by AVPlay reopens the stream at that moment', async () => {
  const app = await boot();
  await playLive(app, 'avplay');
  app.player.pos = 4500;
  await app.press('LEFT', 'LEFT', 'ENTER');   // 20 s back
  await app.advance(300);
  assert.equal(app.player.loads.length, 2);
  // Live is protected DASH on AVPlay: the helper shifts the live manifest so its live point lies at 4480 (the edge,
  // 4600, is 25 s behind the clock): ~95 s, plus the seconds the test ran.
  const shift = app.player.current.startDelay;
  assert.ok(shift > 95 && shift < 110, 'shift ' + shift);
});

test('a live session that has not started yet says when it starts, and stays on the feed list', async () => {
  const app = await boot();
  app.net.play = () => Promise.reject(new Error('Content is pre-live'));
  await app.pick(/^LIVEPractice 1/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  await app.press('ENTER');
  await app.advance(300);
  assert.equal(app.screen(), 'feeds');
  assert.match(app.toast(), /^Practice 1 hasn't started yet\./);
});

test('a live broadcast that F1 no longer lists as live, past its scheduled end, closes with a countdown', async () => {
  const app = await boot();
  await playLive(app);
  app.player.pos = 4590;      // at live: past the scheduled end
  app.player.progress = true;
  await app.advance(5000);
  assert.ok(app.$('upnext').classList.contains('hidden'), 'closed while F1 still lists it as live (overrunning)');
  const replay = JSON.parse(JSON.stringify(VIDEOS[106]));
  replay.contentSubtype = 'REPLAY';
  app.net.video = () => Promise.resolve({ metadata: replay });
  await app.advance(31000);   // checked again every 30 s
  await app.advance(15000);   // and offered once the viewer's moment (29 s behind real time) reaches the end
  assert.equal(app.$('upnext-label').textContent, 'Broadcast ended');
  assert.match(app.$('upnext-sub').textContent, /^Closing in \d+ s$/);
  await app.advance(11000);
  assert.equal(app.screen(), 'feeds');
});

// ---------- signing in again, pages, charts ----------

test('an expired session is renewed with the device key before playing', async () => {
  const app = await boot();
  await app.pick(/^Race/);
  await app.advance(100);
  app.api.state.entitlement = null;           // the stored token no longer works
  let logins = 0;
  app.net.login = () => (++logins === 1 ? Promise.reject(new Error('HTTP 401')) : Promise.resolve());
  await app.pick(/^INTERNATIONAL/);
  await app.advance(300);
  assert.equal(logins, 2);                    // the stored token, then the renewed one
  assert.equal(app.screen(), 'player');
  assert.equal(app.player.loads.length, 1);
});

test('a session that cannot be renewed asks to sign in again', async () => {
  const app = await boot({ signedOut: true });
  await app.press('ENTER');                   // browse without signing in
  await app.advance(300);
  await app.pick(/^Race/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  await app.advance(300);
  assert.equal(app.screen(), 'login');
  assert.equal(app.player.loads.length, 0);
});

test('BACK through nested archive pages returns to the tile each was opened from', async () => {
  const app = await boot({ pages: { '/archive': [rail('Seasons', [pageItem('2026 Season', '/PAGE/2026'), pageItem('2025 Season', '/PAGE/2025')])],
    '/PAGE/2026': [rail('Meetings', [meetingItem('1297', 'United States Grand Prix', '/PAGE/1297')])] } });
  await app.press('UP');
  await app.pick(/^Archive$/, ['RIGHT']);
  await app.pick(/^2025 Season/, ['DOWN', 'RIGHT']);
  assert.equal(app.$('page-title').textContent, '2025 Season');
  await app.pick(/^Abu Dhabi Grand Prix/, ['DOWN']);
  assert.equal(app.$('page-title').textContent, 'Abu Dhabi Grand Prix');
  await app.press('BACK');
  assert.equal(app.$('page-title').textContent, '2025 Season');
  assert.match(app.focused(), /^Abu Dhabi Grand Prix/);
  await app.press('BACK');
  assert.equal(app.$('page-title').textContent, '');
  assert.match(app.focused(), /^2025 Season/);
});

test('the championship chart draws the rounds and steps through them', async () => {
  const app = await boot();
  const progress = { rounds: [{ round: 1, name: 'Australian GP' }, { round: 2, name: 'Chinese GP' }],
    drivers: { norris: { perRound: { 1: 25, 2: 18 } }, piastri: { perRound: { 1: 18, 2: 25 } } },
    teams: { mclaren: { perRound: { 1: 43, 2: 43 } } } };
  app.stats.seasonProgress = async () => progress;
  await app.press('UP');
  await app.pick(/^Standings$/, ['RIGHT']);
  await app.press('ENTER');
  assert.equal(app.screen(), 'chart');
  assert.match(app.$('chart-readout').textContent, /^Round 2Chinese GP1NOR43/);
  await app.press('LEFT');
  assert.match(app.$('chart-readout').textContent, /^Round 1Australian GP1NOR25\+25/);
  await app.press('DOWN');    // constructors
  assert.match(app.$('chart-sub').textContent, /^Top 6 constructors/);
  assert.match(app.$('chart-readout').textContent, /MCL43/);
});

test('commentary offered as team radio is named so', async () => {
  const app = await boot({ settings: { audio: 'teamradio' } });
  await play(app, 'Race');
  app.player.trackList = { audio: [{ lang: 'eng' }, { lang: 'teamradio' }], text: [] };
  await app.press('UP');
  assert.match(app.$('panel-list').textContent, /Commentary‹ Team radio ›/);
});

test('an onboard plays its team radio, and a commentary chosen there stays the onboards\' own', async () => {
  const app = await boot();
  await play(app, 'Race');
  assert.equal(app.player.current.onboardSound, false);
  await app.press('UP');
  await app.pick(/^1VER/, ['DOWN']);
  await app.advance(300);
  assert.equal(app.player.loads.at(-1).url, 'https://cdn/101/1009.m3u8');
  assert.equal(app.player.current.onboardSound, true);
  app.player.trackList = { audio: [{ lang: 'teamradio' }, { lang: 'eng' }, { lang: 'deu' }], text: [] };
  await app.press('UP');
  assert.match(app.$('panel-list').textContent, /Commentary‹ Team radio ›/);
  await app.moveTo(/^Commentary/, ['UP']);
  await app.press('RIGHT');
  await app.advance(2100);
  assert.deepEqual(app.player.chosen, [['audio', 'eng']]);
  assert.equal(app.context.Settings.get('onboardAudio'), 'eng');
  assert.equal(app.context.Settings.get('audio'), 'eng');   // the commentary language itself is untouched
});

test('a race titled "Race Replay" gets its timing', async () => {
  const replay = JSON.parse(JSON.stringify(VIDEOS[101]));
  replay.titleBrief = 'Race Replay';
  const app = await boot();
  app.net.video = (id) => Promise.resolve({ metadata: id === 101 ? replay : JSON.parse(JSON.stringify(VIDEOS[id])) });
  await play(app, 'Race');
  await app.advance(500);
  assert.equal(app.timing.workers.at(-1).path, '2025/race/');
  // A race's tower views, from the start (before the timing data says it is a race).
  await app.press('UP');
  assert.match(app.$('panel-list').textContent, /Live timing‹ Interval ›/);
});

test('a saved position from F1 in the first minute or the last two is not offered', async () => {
  for (const [saved, offered] of [[45, false], [7450, false], [1800, true]]) {
    const app = await boot();
    app.net.resume = () => Promise.resolve(saved);
    await app.pick(/^Race/);
    await app.advance(100);
    assert.equal(/Watched to/.test(app.$('feeds-sub').textContent), offered, String(saved));
    await app.press('ENTER');
    await app.advance(300);
    assert.equal(app.screen(), offered ? 'feeds' : 'player', String(saved));
  }
});

// ---------- menus, lists and sign-in (from the second review) ----------

// A replay event of a weekend's broadcast schedule, and a weekend page made of events.
const replay = (id, title, house, start) => {
  const e = event(id, title, house, start);
  e.metadata.pictureUrl = 'art-' + id;
  return e;
};
const weekendPage = (events) => [{ layout: 'interactive_schedule', retrieveItems: { resultObj: { containers: [{ eventName: 'ALL', events }] } } }];

test('the Home refresh keeps the focus on the same video when a tile is added before it', async () => {
  const app = await boot();
  await app.press('RIGHT');                       // Race -> Qualifying
  assert.match(app.focused(), /^Qualifying/);
  const before = PAGES['/home'];
  app.net.page = (uri) => Promise.resolve(uri === '/home'
    ? [rail('Latest', [tileItem(999, 'Race Highlights'), ...before[0].retrieveItems.resultObj.containers])] : []);
  await app.advance(125000);
  assert.match(app.focused(), /^Qualifying/, 'focus moved to: ' + app.focused());
});

test('the Home refresh keeps the focus on the same video when a rail appears above it', async () => {
  const app = await boot({ pages: { '/home': [rail('Latest', [tileItem(101, 'Race'), tileItem(103, 'Qualifying')]),
    rail('Shows', [tileItem(102, 'McLaren Show', 'SHOW'), tileItem(104, 'Pre-Race Show')])] } });
  await app.press('DOWN');                         // rail "Shows"
  assert.match(app.focused(), /^McLaren Show/);
  const old = await app.net.page('/home');
  app.net.page = (uri) => Promise.resolve(uri === '/home' ? [rail('Breaking', [tileItem(500, 'Breaking news')]), ...old] : []);
  await app.advance(125000);
  assert.match(app.focused(), /^McLaren Show/, 'focus moved to: ' + app.focused());
});

test('BACK on the sign-in screen opened from the Sign in tab returns to Home', async () => {
  const app = await boot({ signedOut: true });
  await app.press('ENTER');                        // Browse without signing in
  await app.advance(300);
  await app.press('UP');
  await app.pick(/^Sign in$/, ['RIGHT']);
  await app.advance(100);
  assert.equal(app.screen(), 'login');
  await app.press('BACK');
  assert.equal(app.exits.length, 0, 'BACK exited the app');
  assert.equal(app.screen(), 'browse');
});

test('"Sign in to watch." stays on the sign-in screen once the code arrives', async () => {
  const app = await boot({ signedOut: true });
  await app.press('ENTER');
  await app.advance(300);
  await app.pick(/^Race/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  await app.advance(300);
  assert.equal(app.screen(), 'login');
  assert.match(app.$('login-status').textContent, /Sign in to watch/);
});

test('BACK from Standings opened from the Archive tab returns to Archive', async () => {
  const app = await boot();
  await app.press('UP');
  await app.pick(/^Archive$/, ['RIGHT']);
  assert.match(app.$('rails').textContent, /2025 Season/);
  await app.press('UP');
  await app.pick(/^Standings$/, ['LEFT', 'RIGHT']);
  assert.equal(app.screen(), 'list');
  await app.press('BACK');
  assert.equal(app.focused(), 'Standings');
  await app.press('BACK');
  assert.equal(app.screen(), 'browse');
  assert.match(app.$('rails').textContent, /2025 Season/, 'back on: ' + app.$('rails').textContent.slice(0, 60));
});

test('a meeting without dates comes last in Schedule, with no badge', async () => {
  const app = await boot({ pages: { '/season': [rail('Season', [
    meetingItem2('1297', 'United States Grand Prix', 'United States', '/PAGE/1297', '2026-10-23T00:00:00Z', '2026-10-25T23:59:59Z', '19'),
    meetingItem2('1400', 'Brazilian Grand Prix', 'Brazil', '/PAGE/1400', undefined, undefined, '21'),
    meetingItem2('1300', 'Mexico City Grand Prix', 'Mexico', '/PAGE/1300', '2026-10-30T00:00:00Z', '2026-11-01T23:59:59Z', '20')])] } });
  await app.press('UP');
  await app.pick(/^Schedule$/, ['RIGHT']);
  const text = app.$('list-inner').textContent;
  assert.doesNotMatch(text, /Brazil.*Replays/, text);
});

test('Schedule shows each country\'s flag in its row, on the card and in the weekend page\'s title', async () => {
  const withKey = (item, key) => { item.metadata.emfAttributes.MeetingCountryKey = key; return item; };
  const app = await boot({ pages: { '/season': [rail('Season', [
    withKey(meetingItem2('1297', 'United States Grand Prix', 'United States', '/PAGE/1297', '2026-10-23T00:00:00Z', '2026-10-25T23:59:59Z', '19'), '22'),
    meetingItem2('1300', 'Mexico City Grand Prix', 'Mexico', '/PAGE/1300', '2026-10-30T00:00:00Z', '2026-11-01T23:59:59Z', '20')])] } });
  await app.press('UP');
  await app.pick(/^Schedule$/, ['RIGHT']);
  const flags = (root) => root.querySelectorAll('.flag').map((e) => e.src);
  assert.deepEqual(flags(app.$('list-inner')), ['https://ott-img.formula1.com/countries/22.png'], 'only the meeting with a country key');
  await app.press('UP');
  await app.advance(200);
  assert.match(app.focused(), /United States/);
  assert.deepEqual(flags(app.$('list-side')), ['https://ott-img.formula1.com/countries/22.png']);
  await app.press('ENTER');
  await app.advance(100);
  assert.deepEqual(flags(app.$('list-title')), ['https://ott-img.formula1.com/countries/22.png']);
});

test('Schedule\'s card shows the series racing at each weekend, from F1 TV\'s search', async () => {
  const asked = [];
  const app = await boot({ fetch: (url) => {
    if (!/\/PAGE\/SEARCH\/VOD\//.test(url)) return null;
    asked.push(decodeURIComponent(/filter_Series=([^&]+)/.exec(url)[1]));
    // F2 races at the United States weekend (1297) only; F3, F1 Academy and the Porsche Supercup nowhere.
    const items = /FORMULA 2/.test(decodeURIComponent(url))
      ? [{ metadata: { year: '2026', emfAttributes: { MeetingKey: '1297', Series: 'FORMULA 2' } } }] : [];
    return { text: async () => JSON.stringify({ resultObj: { total: items.length, containers: items } }) };
  } });
  await app.press('UP');
  await app.pick(/^Schedule$/, ['RIGHT']);
  await app.advance(100);
  assert.deepEqual(asked.sort(), ['F1 ACADEMY', 'FORMULA 2', 'FORMULA 3', 'PORSCHE'], 'one search per support series');
  assert.equal(app.$('list-inner').querySelectorAll('.series-logo').length, 0, 'no logos in the rows');
  await app.press('UP');
  await app.advance(200);
  assert.match(app.focused(), /United States/);
  assert.deepEqual(app.$('list-side').querySelectorAll('.series-logo').map((i) => i.alt), ['F1', 'F2'], 'the card: every series');
  // Kept for 6 hours: Schedule again asks nothing.
  await app.press('BACK');
  await app.pick(/^Schedule$/, ['RIGHT', 'LEFT']);
  await app.advance(100);
  assert.equal(asked.length, 4);
});

test('the player names a weekend broadcast\'s series before its title', async () => {
  const app = await boot();
  await play(app, 'Race');
  assert.equal(app.$('osd-title').textContent, 'FORMULA 1 – Race');
});

test('a long OK on a tile opens its menu, which adds it to My List or takes it off; a short OK opens it as always', async () => {
  const sent = [];
  let inList = false;
  const app = await boot({ fetch: (url, init) => {
    if (/\/CONTENT\/USERSELECTIONS\//.test(url) && init && init.method === 'POST') {
      const id = Object.keys(JSON.parse(init.body))[0];
      return { text: async () => JSON.stringify({ resultObj: { [id]: { user: { selections: { myList: { selected: inList } } } } } }) };
    }
    if (/\/USERS\/LISTS\/MYLIST$/.test(url)) {
      sent.push(init.method + ' ' + init.body);
      inList = init.method === 'PUT';
      return { text: async () => JSON.stringify({ resultCode: 'OK' }) };
    }
    return null;
  } });
  const release = (code) => (app.document.listeners.keyup || []).forEach((fn) => fn({ keyCode: code, preventDefault() {} }));
  await app.moveTo(/Race/);
  release(40);                                     // the remote reports releases: long presses are on
  const hold = async (ms) => {
    app.document.listeners.keydown.forEach((fn) => fn({ keyCode: 13, preventDefault() {} }));
    for (let t = 100; t < ms; t += 100) {          // the remote's repeats while OK is held
      await app.advance(100);
      app.document.listeners.keydown.forEach((fn) => fn({ keyCode: 13, repeat: true, preventDefault() {} }));
    }
    await app.advance(100);
    release(13);
    await app.advance(50);
  };
  await hold(800);
  assert.equal(app.screen(), 'browse', 'a long press does not open the video');
  assert.ok(!app.$('dialog').classList.contains('hidden'), 'the menu is open');
  assert.equal(app.focused(), 'Add to My List');
  await app.press('ENTER');
  await app.advance(100);
  assert.deepEqual(sent, ['PUT {"contentId":101}']);
  assert.equal(app.$('toast').textContent, 'Added to My List');
  await hold(800);
  assert.equal(app.focused(), 'Remove from My List');
  await app.press('ENTER');
  await app.advance(100);
  assert.deepEqual(sent, ['PUT {"contentId":101}', 'DELETE {"contentId":101}']);
  await hold(200);                                 // a short press opens the video
  assert.ok(app.$('dialog').classList.contains('hidden'));
  assert.notEqual(app.screen(), 'browse');
});

test('a meeting with only an end date does not take the focus as this weekend', async () => {
  const app = await boot({ pages: { '/season': [rail('Season', [
    meetingItem2('1400', 'Brazilian Grand Prix', 'Brazil', '/PAGE/1400', undefined, '2026-11-15T23:59:59Z', '21'),
    meetingItem2('1300', 'Mexico City Grand Prix', 'Mexico', '/PAGE/1300', '2026-10-30T00:00:00Z', '2026-11-01T23:59:59Z', '20')])] } });
  await app.press('UP');
  await app.pick(/^Schedule$/, ['RIGHT']);
  assert.doesNotMatch(app.$('list-inner').textContent, /Brazil.*This weekend/, app.$('list-inner').textContent);
});

test('spoiler-free: a replay opened from a weekend list shows its artwork blurred on the feed list', async () => {
  const app = await boot({ settings: { spoilerFree: true }, pages: { '/PAGE/1297': weekendPage([
    replay(105, 'Race', 'FOM_SESSION_11396', Date.parse('2026-10-25T19:00:00Z') / 1000)]) } });
  await app.press('UP');
  await app.pick(/^Schedule$/, ['RIGHT']);
  await app.pick(/^Round 19United States/, ['UP']);   // opens the weekend
  await app.advance(100);
  await app.pick(/^\d\d:\d\dRace/, ['DOWN']);       // the replay
  await app.advance(100);
  assert.equal(app.screen(), 'feeds');
  const hero = app.$('feeds-hero');
  assert.ok(/spoiler/.test(hero.className), 'feeds hero is not blurred: ' + hero.className);
  assert.doesNotMatch(hero.style.backgroundImage || '', /w=1920/, 'full size artwork: ' + hero.style.backgroundImage);
});

test('a weekend\'s card shows the highlighted broadcast\'s picture (blurred in spoiler-free mode), the weekend\'s for the rest', async () => {
  for (const spoilerFree of [false, true]) {
    const app = await boot({ settings: { spoilerFree }, pages: { '/PAGE/1297': weekendPage([
      replay(104, 'Qualifying', 'FOM_SESSION_11395', Date.parse('2026-10-24T21:00:00Z') / 1000),
      replay(105, 'Race', 'FOM_SESSION_11396', Date.parse('2026-10-25T19:00:00Z') / 1000)]) } });
    await app.press('UP');
    await app.pick(/^Schedule$/, ['RIGHT']);
    await app.pick(/^Round 19United States/, ['UP']);   // opens the weekend
    await app.advance(100);
    const img = () => app.$('list-side').querySelectorAll('.side-img')[0];
    await app.moveTo(/^\d\d:\d\dQualifying/, ['UP']);
    await app.advance(200);
    assert.match(img().style.backgroundImage, /art-104/);
    assert.equal(/spoiler/.test(img().className), spoilerFree);
    await app.moveTo(/^\d\d:\d\dRace/, ['DOWN']);
    await app.advance(200);
    assert.match(img().style.backgroundImage, /art-105/);
    await app.moveTo(/^All videos/, ['DOWN']);
    await app.advance(200);
    assert.doesNotMatch(img().style.backgroundImage, /art-10/, 'the weekend\'s own picture for the rest');
    assert.ok(!/spoiler/.test(img().className));
  }
});

test('spoiler-free: the next part that Up next opens shows its artwork blurred', async () => {
  const app = await boot({ settings: { spoilerFree: true }, pages: { '/PAGE/1252': weekendPage([
    replay(104, 'Pre-Race Show', 'FOM_SESSION_9839001', RACE_START - 3600), replay(101, 'Race', 'FOM_SESSION_9839', RACE_START - 300)]) } });
  await play(app, 'Pre-Race Show');
  app.player.pos = 3590;
  app.player.listeners.ended();
  await app.advance(11000);
  // The race is now loading or playing; its feed list screen state was built with the same hero.
  const hero = app.$('feeds-hero');
  assert.ok(/spoiler/.test(hero.className), 'feeds hero is not blurred: ' + hero.className + ' ' + hero.style.backgroundImage);
});

test('Standings > team > driver: BACK returns to the driver that was opened', async () => {
  const app = await boot();
  app.net.standings = () => Promise.resolve({ round: 19, drivers: [
    { pos: 1, code: 'NOR', first: 'Lando', last: 'Norris', team: 'McLaren', teamId: 'mclaren', points: 323, wins: 6, id: 'norris', number: '4' },
    { pos: 2, code: 'PIA', first: 'Oscar', last: 'Piastri', team: 'McLaren', teamId: 'mclaren', points: 300, wins: 5, id: 'piastri', number: '81' }] });
  await app.press('UP');
  await app.pick(/^Standings$/, ['RIGHT']);
  await app.pick(/^Drivers$/, ['DOWN']);
  await app.press('RIGHT');                         // Constructors
  await app.pick(/^P1McLaren/, ['DOWN']);           // the team
  await app.advance(100);
  assert.equal(app.$('list-title').textContent, 'McLaren');
  await app.press('DOWN');                          // Piastri
  assert.match(app.focused(), /Oscar Piastri/);
  await app.press('ENTER');
  await app.advance(100);
  assert.equal(app.$('list-title').textContent, 'Oscar Piastri');
  await app.press('BACK');
  assert.equal(app.$('list-title').textContent, 'McLaren');
  assert.match(app.focused(), /Oscar Piastri/, 'focus: ' + app.focused());
});

test('BACK on the Archive tab goes to Home, and BACK on Home exits', async () => {
  const app = await boot();
  await app.press('UP');
  await app.pick(/^Archive$/, ['RIGHT']);
  await app.press('BACK');
  assert.equal(app.focused(), 'Archive', 'BACK in the page goes up to the top bar');
  await app.press('BACK');
  assert.equal(app.exits.length, 0, 'BACK on Archive exited the app');
  assert.match(app.$('rails').textContent, /Latest/);
  await app.press('DOWN', 'BACK');
  assert.equal(app.focused(), 'Home');
  assert.equal(app.exits.length, 0, 'BACK in Home\'s rails exited the app');
  await app.press('BACK');
  assert.equal(app.exits.length, 1, 'BACK on Home\'s top bar exits');
});

test('BACK from the content of Home, Schedule, Standings and Archive puts the focus on their tab in the top bar', async () => {
  const app = await boot();
  assert.match(app.focused(), /^Race/);
  await app.press('RIGHT', 'BACK');
  assert.equal(app.focused(), 'Home');
  assert.equal(app.screen(), 'browse');
  for (const tab of ['Schedule', 'Standings', 'Archive']) {
    await app.pick(new RegExp('^' + tab + '$'), ['RIGHT']);
    assert.ok(!app.$('topnav').children.some((e) => e.classList.contains('focused')), tab + ': the focus is in the page');
    const title = app.screen() === 'list' ? app.$('list-title').textContent : app.$('rails').textContent;
    await app.press('BACK');
    assert.equal(app.focused(), tab, tab + ': BACK goes up to the top bar');
    assert.equal(app.screen() === 'list' ? app.$('list-title').textContent : app.$('rails').textContent, title, tab + ': the page stays');
    await app.advance(500);
    assert.equal(app.focused(), tab, tab + ': nothing opens by itself afterwards');
  }
  await app.press('BACK');   // from Archive's top bar: Home
  assert.match(app.$('rails').textContent, /Latest/);
  assert.equal(app.exits.length, 0);
});

test('a session refused during a feed switch stops the video before asking to sign in', async () => {
  const app = await boot();
  await app.pick(/^Race/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  await app.advance(300);
  assert.equal(app.screen(), 'player');
  assert.ok(app.player.engine);
  app.api.state.entitlement = null;
  app.net.login = () => Promise.reject(new Error('HTTP 401'));
  app.context.Auth.renew = async () => null;
  await app.press('CH_DOWN');
  await app.advance(500);
  assert.equal(app.screen(), 'login');
  assert.equal(app.player.engine, null, 'the old stream is still playing (audio) under the sign-in screen');
});

test('the feed list of a session that starts later says when, not LIVE now', async () => {
  const start = NOW / 1000 + 3 * 3600;
  const e = event(106, 'Practice 1', 'FOM_SESSION_11400', start);
  e.metadata.contentSubtype = 'LIVE_EVENT';
  e.metadata.emfAttributes.sessionEndDate = String((start + 3600) * 1000);
  const app = await boot({ pages: { '/home': [{ layout: 'interactive_schedule', retrieveItems: { resultObj: { containers: [{ eventName: 'ALL', events: [e] }] } } }] } });
  app.net.video = () => Promise.resolve({ metadata: { ...JSON.parse(JSON.stringify(VIDEOS[106])), contentSubtype: 'LIVE_EVENT',
    emfAttributes: { ...VIDEOS[106].emfAttributes, sessionStartDate: String(start * 1000) } } });
  await app.pick(/Practice 1/);
  await app.advance(200);
  assert.equal(app.screen(), 'feeds');
  assert.doesNotMatch(app.$('feeds-sub').textContent, /LIVE now/, app.$('feeds-sub').textContent);
  assert.match(app.$('feeds-sub').textContent, /Starts/, app.$('feeds-sub').textContent);
});

test('a weekend schedule without start times says that nothing is published', async () => {
  const app = await boot({ pages: { '/PAGE/1297': [{ layout: 'interactive_schedule', retrieveItems: { resultObj: { containers: [{ eventName: 'ALL', events: [
    { id: 5, metadata: { contentId: 5, titleBrief: 'Race', emfAttributes: {} } }] }] } } }] } });
  await app.press('UP');
  await app.pick(/^Schedule$/, ['RIGHT']);
  await app.pick(/^Round 19United States/, ['UP']);
  await app.advance(100);
  assert.match(app.$('list-sub').textContent, /No broadcast schedule/);
});

test('a This weekend tile without a series has no leading separator', async () => {
  const start = NOW / 1000 + 3 * 3600;
  const e = event(106, 'Practice 1', 'FOM_SESSION_11400', start);
  e.metadata.contentSubtype = 'LIVE_EVENT';
  delete e.metadata.emfAttributes.Series;
  const app = await boot({ pages: { '/home': [{ layout: 'interactive_schedule', retrieveItems: { resultObj: { containers: [{ eventName: 'ALL', events: [e] }] } } }] } });
  const sub = app.$('rails').querySelectorAll('.tile-sub')[0].textContent;
  assert.doesNotMatch(sub, /^ · /, JSON.stringify(sub));
});

test('the Schedule header names the season the menu lists', async () => {
  const app = await boot({ now: Date.parse('2027-01-05T12:00:00Z'), pages: { '/season': [rail('Season', [
    meetingItem2('1297', 'United States Grand Prix', 'United States', '/PAGE/1297', '2026-10-23T00:00:00Z', '2026-10-25T23:59:59Z', '19')])] } });
  await app.press('UP');
  await app.pick(/^Schedule$/, ['RIGHT']);
  assert.match(app.$('list-sub').textContent, /^2026 season/, app.$('list-sub').textContent);
});

test('automatic checks stay silent for a signed-out viewer', async () => {
  const app = await boot({ signedOut: true });
  app.context.Updates.check = async () => ({ available: true, latest: '1.3.0', current: '1.0.0', page: 'https://github.com/nicbra/f1tv-tizen' });
  await app.press('ENTER');            // Browse without signing in
  await app.advance(300);
  assert.match(app.$('topnav').textContent, /Sign in$/);
  assert.doesNotMatch(app.toast(), /update|Update/);
});

test('automatic checks are silent and manual results keep the notice style', async () => {
  const app = await boot({ releases: [{ tag_name: 'v1.3.0', body: 'New features' }] });
  assert.doesNotMatch(app.toast(), /update|Update/);
  await app.press('UP');
  await app.pick(/^Nicholas$/, ['RIGHT']);
  await app.pick(/^Version 1\.0\.0/, ['DOWN']);
  await app.pick(/^Check for updates now/, ['DOWN']);
  assert.equal(app.toast(), 'App update available: v1.3.0\nDetails in the settings');
  assert.ok(app.$('toast').classList.contains('notice'));
  assert.equal(app.requests.filter((url) => /api\.github\.com/.test(url)).length, 2);
  const css = readFileSync('app/css/style.css', 'utf8');
  assert.match(css, /\.toast\s*\{[^}]*white-space:\s*pre-line/);
});

test('version screen labels the staging channel and leaves stable unlabelled', async () => {
  for (const channel of [undefined, 'stable', 'prerelease']) {
    const app = await boot({ launcher: { version: '1.0.0', channel, updates: false, ready() {} } });
    await app.press('UP'); await app.pick(/^Nicholas$/, ['RIGHT']);
    await app.pick(/^Version 1\.0\.0/, ['DOWN']);
    assert.equal(app.$('list-title').textContent, 'F1 TV 1.0.0' + (channel === 'prerelease' ? ' · Test versions' : ''));
  }
});

/** The channels the app told its helper's downloader (POST /updates/channel), in order. */
function channelFetch(calls) {
  return (url) => {
    const m = /127\.0\.0\.1:18765\/updates\/channel\?name=(\w+)$/.exec(url);
    if (!m) return null;
    calls.push(m[1]);
    return { text: async () => '{"ok":true}', json: async () => ({ ok: true }) };
  };
}
const launcherFor = (channel, updates = true) => ({ version: '1.0.0', channel, updates, ready() {} });
const openVersionPage = async (app) => {
  await app.press('UP'); await app.pick(/^Nicholas$/, ['RIGHT']);
  await app.pick(/^Version 1\.0\.0/, ['DOWN']);
};
const rows = (app) => app.$('list-inner').textContent;
const DIGITS = (code) => code.split('').map((d) => 48 + +d);

test('test versions: hidden until 1 2 3 4 5 on the Version page; on, the downloader takes them; off, hidden on the next visit', async () => {
  const calls = [];
  const app = await boot({ launcher: launcherFor('stable'), fetch: channelFetch(calls), launcherResult: { releases: [{ version: '1.0.0' }] } });
  await app.advance(1000);
  await openVersionPage(app);
  assert.ok(!/Test versions/.test(rows(app)), 'hidden at first');
  await app.press(...DIGITS('1234'));
  assert.ok(!/Test versions/.test(rows(app)), 'not before the whole code');
  await app.press(...DIGITS('5'));
  assert.match(rows(app), /Test versions.*Off/);
  await app.moveTo(/^Test versions/, ['DOWN']);
  await app.press('ENTER');
  await app.advance(500);
  assert.equal(calls[calls.length - 1], 'prerelease', 'the downloader takes test versions: ' + calls.join());
  assert.match(rows(app), /Test versions.*On/);
  assert.equal(app.$('list-title').textContent, 'F1 TV 1.0.0 · Test versions');
  // On: shown on every visit, so it can be turned off.
  await app.press('BACK');
  await app.pick(/^Version 1\.0\.0/, ['DOWN']);
  assert.match(rows(app), /Test versions.*On/);
  await app.moveTo(/^Test versions/, ['DOWN']);
  await app.press('ENTER');
  await app.advance(500);
  assert.equal(calls[calls.length - 1], 'stable');
  // Off: still here on this visit, gone on the next.
  assert.match(rows(app), /Test versions.*Off/);
  await app.press('BACK');
  await app.pick(/^Version 1\.0\.0/, ['DOWN']);
  assert.ok(!/Test versions/.test(rows(app)));
});

test('test versions: not offered where the app doesn\'t update itself; slow typing doesn\'t count', async () => {
  const app = await boot({ launcher: launcherFor('stable', false), launcherResult: { releases: [{ version: '1.0.0' }] } });
  await app.advance(1000);
  await openVersionPage(app);
  await app.press(...DIGITS('12345'));
  assert.ok(!/Test versions/.test(rows(app)), 'updates off in this build: never offered');
  const two = await boot({ launcher: launcherFor('stable'), fetch: channelFetch([]), launcherResult: { releases: [{ version: '1.0.0' }] } });
  await two.advance(1000);
  await openVersionPage(two);
  await two.press(...DIGITS('12'));
  await two.advance(4000);
  await two.press(...DIGITS('345'));
  assert.ok(!/Test versions/.test(rows(two)), 'more than 3 s between keys starts over');
});

test('test versions: a test-version package always takes them (the row says so); on with updates off: still there', async () => {
  const app = await boot({ launcher: launcherFor('prerelease'), fetch: channelFetch([]), launcherResult: { releases: [{ version: '1.0.0' }] } });
  await app.advance(1000);
  await openVersionPage(app);
  assert.match(rows(app), /Test versions.*Always/);
  await app.moveTo(/^Test versions/, ['DOWN']);
  await app.press('ENTER');
  await app.advance(300);
  assert.match(app.$('dialog-text').textContent, /normal installer/);
  // Turned on, then automatic updates turned off: the row stays, so test versions can still be turned off.
  const two = await boot({ launcher: launcherFor('stable', false), store: { 'f1tv.channel': 'prerelease' }, launcherResult: { releases: [{ version: '1.0.0' }] } });
  await two.advance(1000);
  await openVersionPage(two);
  assert.match(rows(two), /Test versions.*On/);
});

test('About opens the version submenu with all releases, install instructions and BACK focus', async () => {
  for (const source of ['installer', 'apps2samsung']) {
    const app = await boot({
      installMarker: source === 'installer' ? JSON.stringify({ installedBy: source, version: '1.0.0' }) : '',
      releases: [
        { tag_name: 'v1.2.0', body: '## Playback\n\n- **Fixed** [audio](https://example.test/audio).' },
        { tag_name: 'v0.9.0', body: 'Older release' },
        { tag_name: 'v1.10.0', body: '## Features\n\n- Better `navigation`.\n- Fixed audio.' },
        { tag_name: 'v1.0.0', body: 'Running release' }
      ]
    });
    await app.press('UP');
    await app.pick(/^Nicholas$/, ['RIGHT']);
    const version = app.$('list-inner').querySelectorAll('.list-row').find((row) => /^Version /.test(row.textContent));
    assert.equal(version.textContent, 'Version 1.0.0Update is available to v1.10.0');
    assert.equal(version.querySelector('.badge'), null);
    assert.doesNotMatch(app.$('list-inner').textContent, /What's new|Check for updates now|Release notes|Run the installer|Update from Apps2Samsung/);
    assert.match(app.$('list-inner').textContent, /Automatic update checks/);
    await app.pick(/^Version 1\.0\.0/, ['DOWN']);
    assert.equal(app.$('list-title').textContent, 'F1 TV 1.0.0');
    assert.deepEqual(app.$('list-inner').children.map((row) => row.textContent), [
      'Check for updates now', 'Release notes', 'v1.10.0New', 'v1.2.0New', 'v1.0.0Installed', 'v0.9.0'
    ]);
    assert.doesNotMatch(app.$('list-inner').textContent, /Automatic update checks/);
    assert.equal(app.$('list-sub').textContent, 'Update available: v1.10.0 · ' + (source === 'installer'
      ? 'Run the installer from github.com/nicbra/f1tv-tizen on your computer again.' : 'Update from Apps2Samsung.'));
    await app.press('DOWN', 'ENTER');
    assert.equal(app.$('dialog-title').textContent, 'F1 TV 1.10.0');
    assert.equal(app.$('dialog-text').textContent, 'Features\n\n• Better navigation.\n• Fixed audio.');
    assert.equal(app.$('dialog-actions').textContent, 'Close');
    assert.equal(app.focused(), 'Close');
    await app.press('ENTER');
    assert.ok(app.$('dialog').classList.contains('hidden'));
    assert.equal(app.focused(), 'v1.10.0New');
    await app.pick(/^v1\.0\.0/, ['DOWN']);
    assert.equal(app.$('dialog-text').textContent, 'Running release');
    await app.press('BACK');
    assert.equal(app.$('list-title').textContent, 'F1 TV 1.0.0');
    assert.equal(app.focused(), 'v1.0.0Installed');
    await app.press('DOWN', 'ENTER');
    assert.equal(app.$('dialog-text').textContent, 'Older release');
    await app.press('BACK', 'BACK');
    assert.equal(app.$('list-title').textContent, 'Nicholas');
    assert.equal(app.focused(), 'Version 1.0.0Update is available to v1.10.0');
    assert.equal(app.requests.filter((url) => /api\.github\.com/.test(url)).length, 1, 'navigation uses cached releases');
    await app.press('BACK');
    assert.equal(app.focused(), 'Nicholas');
    await app.press('BACK');
    assert.equal(app.screen(), 'browse');
  }
});

test('the version row remains selectable when up to date, with installed and older notes', async () => {
  const app = await boot({ releases: [{ tag_name: 'v0.9.0' }, { tag_name: 'v1.0.0', body: 'Current notes' }] });
  await app.press('UP');
  await app.pick(/^Nicholas$/, ['RIGHT']);
  await app.moveTo(/^Version 1\.0\.0/, ['DOWN']);
  assert.equal(app.focused(), 'Version 1.0.0Up to date · github.com/nicbra/f1tv-tizen');
  await app.press('ENTER');
  assert.equal(app.$('list-sub').textContent, 'Up to date');
  assert.deepEqual(app.$('list-inner').children.map((row) => row.textContent), [
    'Check for updates now', 'Release notes', 'v1.0.0Installed', 'v0.9.0'
  ]);
  await app.pick(/^v0\.9\.0/, ['DOWN']);
  assert.equal(app.$('dialog-title').textContent, 'F1 TV 0.9.0');
  assert.equal(app.$('dialog-text').textContent, 'No release notes provided.');
});

test('check-now redraws the version submenu, preserves focus and keeps the existing result toasts', async () => {
  const app = await boot({ releases: [{ tag_name: 'v1.0.0' }] });
  await app.press('UP');
  await app.pick(/^Nicholas$/, ['RIGHT']);
  await app.pick(/^Version /, ['DOWN']);
  const pending = deferred();
  app.context.Updates.check = (force) => { assert.equal(force, true); return pending.promise; };
  await app.press('ENTER');
  assert.equal(app.focused(), 'Checking for updates…');
  assert.equal(app.toast(), 'Checking for updates…');
  await app.press('ENTER');          // no duplicate check while pending
  await app.press('DOWN');           // keep the viewer's focus if they move during the check
  app.context.Updates.status = () => ({ current: '1.0.0', latest: '1.2.0', available: true,
    releases: [{ version: '1.2.0', notes: 'New notes' }, { version: '1.0.0' }], page: 'https://github.com/nicbra/f1tv-tizen' });
  pending.resolve({ current: '1.0.0', latest: '1.2.0', available: true });
  await app.advance(100);
  assert.equal(app.$('list-title').textContent, 'F1 TV 1.0.0');
  assert.equal(app.focused(), 'v1.2.0New');
  assert.equal(app.toast(), 'App update available: v1.2.0\nDetails in the settings');
  await app.press('BACK');
  assert.equal(app.focused(), 'Version 1.0.0Update is available to v1.2.0');
  await app.press('ENTER');
  for (const [result, message] of [
    [{ error: true }, 'Could not check for updates.'],
    [{ current: '1.0.0' }, 'F1 TV 1.0.0 is up to date.'],
    [{ latest: '1.2.0' }, 'Latest release: F1 TV 1.2.0. Could not read the installed version.']
  ]) {
    app.context.Updates.check = async () => result;
    await app.press('ENTER');
    assert.equal(app.focused(), 'Check for updates now');
    assert.equal(app.$('list-title').textContent, 'F1 TV 1.0.0');
    assert.equal(app.toast(), message);
  }
});

test('a check completed after BACK does not reopen the version submenu', async () => {
  const app = await boot({ releases: [{ tag_name: 'v1.0.0' }] });
  await app.press('UP');
  await app.pick(/^Nicholas$/, ['RIGHT']);
  await app.pick(/^Version /, ['DOWN']);
  const pending = deferred();
  app.context.Updates.check = () => pending.promise;
  await app.press('ENTER', 'BACK');
  pending.resolve({ current: '1.0.0' });
  await app.advance(100);
  assert.equal(app.$('list-title').textContent, 'Nicholas');
  assert.match(app.focused(), /^Version /);
});

test('long release notes scroll with UP and DOWN and return to the Close button', async () => {
  const app = await boot({ releases: [{ tag_name: 'v1.3.0', body: ('- A release note.\n').repeat(100) }] });
  await app.press('UP');
  await app.pick(/^Nicholas$/, ['RIGHT']);
  await app.pick(/^Version /, ['DOWN']);
  const text = app.$('dialog-text');
  text.clientHeight = 560;
  text.scrollHeight = 1230;           // fake the constrained text box's layout
  await app.press('DOWN', 'ENTER');
  assert.equal(app.focused(), 'Close');
  assert.equal(text.scrollTop, 0);
  await app.press('UP', 'DOWN');
  assert.ok(text.classList.contains('focused'));
  assert.equal(text.scrollTop, 100);
  await app.press('UP', 'UP');
  assert.equal(text.scrollTop, 0);
  await app.press('ENTER');           // OK on the text does not close the dialog
  assert.ok(!app.$('dialog').classList.contains('hidden'));
  for (let i = 0; i < 7; i++) await app.press('DOWN');
  assert.equal(text.scrollTop, 670);
  assert.ok(text.classList.contains('focused'));
  await app.press('DOWN');
  assert.equal(app.focused(), 'Close');
  await app.press('ENTER');
  assert.equal(app.focused(), 'v1.3.0New');
  await app.press('ENTER');
  assert.equal(text.scrollTop, 0, 'reopening the notes resets scrolling');
  await app.press('BACK');
  assert.equal(app.focused(), 'v1.3.0New');
  const css = readFileSync('app/css/style.css', 'utf8');
  assert.match(css, /#dialog-text\s*\{[^}]*max-height:\s*560px/);
  assert.match(css, /#dialog-text\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(css, /#dialog-text\s*\{[^}]*white-space:\s*pre-wrap/);
});

test('BACK to a weekend list shows the badges as they are now', async () => {
  const start = NOW / 1000 + 2 * 3600;
  const later = event(106, 'Practice 2', 'FOM_SESSION_11401', start);
  later.metadata.contentSubtype = 'LIVE_EVENT';
  later.metadata.emfAttributes.sessionEndDate = String((start + 3600) * 1000);
  const done = event(105, 'Practice 1', 'FOM_SESSION_11400', NOW / 1000 - 7200);
  const app = await boot({ pages: { '/PAGE/1297': [{ layout: 'interactive_schedule', retrieveItems: { resultObj: { containers: [{ eventName: 'ALL', events: [done, later] }] } } }] } });
  await app.press('UP');
  await app.pick(/^Schedule$/, ['RIGHT']);
  await app.pick(/^Round 19United States/, ['UP']);
  await app.advance(100);
  assert.match(app.$('list-inner').textContent, /Practice 2.*In 2 hours/);
  await app.pick(/Practice 1/, ['UP', 'DOWN']);          // watch the replay of P1
  await app.advance(100);
  assert.equal(app.screen(), 'feeds');
  await app.advance(95 * 60000);                         // 95 minutes later P2 is 25 minutes away
  await app.press('BACK');
  assert.equal(app.screen(), 'list');
  assert.match(app.$('list-inner').textContent, /Practice 2.*In 25 min/, app.$('list-inner').textContent);
});

test('a broadcast opened before F1 has it on air waits on its artwork and opens by itself once it is on air', async () => {
  // The card shows the viewer's local time: here a viewer in Oslo (CI runs in UTC).
  const tz = process.env.TZ;
  process.env.TZ = 'Europe/Oslo';
  try {
    const start = NOW / 1000 + 30 * 60;
    const later = event(106, 'Practice 2', 'FOM_SESSION_11401', start);
    later.metadata.contentSubtype = 'LIVE_EVENT';
    later.metadata.uiSeries = 'F2';
    Object.assign(later.metadata.emfAttributes, { sessionEndDate: String((start + 3600) * 1000), Meeting_Number: '19',
      Circuit_Official_Name: 'Circuit of the Americas' });
    const app = await boot({ pages: { '/PAGE/1297': [{ layout: 'interactive_schedule', retrieveItems: { resultObj: { containers: [{ eventName: 'ALL', events: [later] }] } } }] } });
    let asked = 0;
    // F1's answer until the broadcast is on air (ACN_3001, HTTP 404).
    app.net.video = () => {
      asked++;
      return Promise.reject(Object.assign(new Error('Content is of type Pre-Live / Unavailable'),
        { status: 404, forViewer: true, data: { resultCode: 'KO', errorDescription: 'ACN_3001', message: 'Content is of type Pre-Live / Unavailable' } }));
    };
    const waiting = () => app.$('screen-feeds').classList.contains('waiting');
    await app.press('UP');
    await app.pick(/^Schedule$/, ['RIGHT']);
    await app.pick(/^Round 19United States/, ['UP']);
    await app.advance(100);
    // The weekend's card shows the highlighted broadcast: its series, name and when.
    const card = app.$('list-side');
    assert.equal(card.querySelector('.series-logo').src, 'img/series/f2.svg', 'the series\' logo');
    assert.match(card.textContent, /Round 19.*Practice 2.*Circuit of the Americas.*Wed 28 Oct, 21:30–22:30 · 1 h.*In 30 min/);
    await app.pick(/Practice 2/, ['DOWN', 'UP']);
    await app.advance(100);
    assert.equal(app.screen(), 'feeds');
    assert.ok(waiting(), 'the waiting card shows');
    assert.equal(app.$('wait-title').textContent, 'Practice 2');
    assert.match(app.$('wait-clock').textContent, /^(30:00|29:5\d)$/);
    assert.doesNotMatch(app.$('feeds-sub').textContent, /Pre-Live|Could not/, 'no technical text');
    await app.advance(15 * 60000);
    assert.ok(asked > 1, 'F1 was asked again');
    assert.ok(waiting(), 'still waiting while F1 says it is not on air');
    // On air 14 min early (as the F2 Feature Race in Qatar 2026): it opens without waiting for the clock.
    app.net.video = (id) => Promise.resolve({ metadata: JSON.parse(JSON.stringify(VIDEOS[id])) });
    await app.advance(16000);
    assert.ok(!waiting(), 'the broadcast opened');
    assert.ok(['feeds', 'player'].includes(app.screen()), app.screen());
  } finally {
    if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
  }
});

test('a downloaded update waits while the viewer waits for a broadcast to go on air', async () => {
  const start = NOW / 1000 + 30 * 60;
  const later = event(106, 'Practice 2', 'FOM_SESSION_11401', start);
  later.metadata.contentSubtype = 'LIVE_EVENT';
  Object.assign(later.metadata.emfAttributes, { sessionEndDate: String((start + 3600) * 1000), Meeting_Number: '19' });
  let restarts = 0;
  const app = await boot({ launcher: updateLauncher(() => restarts++), launcherResult: { releases: [{ version: '1.0.0' }] },
    pages: { '/PAGE/1297': [{ layout: 'interactive_schedule', retrieveItems: { resultObj: { containers: [{ eventName: 'ALL', events: [later] }] } } }] } });
  const pending = deferred(); app.context.Updates.check = () => pending.promise;
  await app.press('UP'); await app.pick(/^Nicholas$/, ['RIGHT']); await app.pick(/^Version /, ['DOWN']);
  await app.press('ENTER', 'BACK', 'BACK', 'BACK');
  app.net.video = () => Promise.reject(Object.assign(new Error('Content is of type Pre-Live / Unavailable'),
    { status: 404, data: { resultCode: 'KO', errorDescription: 'ACN_3001', message: 'Content is of type Pre-Live / Unavailable' } }));
  await app.press('UP');
  await app.pick(/^Schedule$/, ['RIGHT', 'LEFT']);
  await app.pick(/^Round 19/, ['UP', 'DOWN']);
  await app.advance(100);
  await app.pick(/Practice 2/, ['DOWN', 'UP']);
  await app.advance(100);
  assert.ok(app.$('screen-feeds').classList.contains('waiting'), 'waiting for air');
  pending.resolve({ current: '1.0.0', downloaded: '1.1.0', downloadedAt: NOW });
  await app.advance(3000);
  assert.equal(restarts, 0, 'not while waiting');
  await app.press('BACK');
  await app.advance(3000);
  assert.equal(restarts, 1, 'once the viewer left the waiting page');
});

test('OK on a feed says F1 TV could not be reached when signing in again fails', async () => {
  const app = await boot();
  await app.pick(/^Race/);
  await app.advance(100);
  app.api.state.entitlement = null;                       // the session must be set up again
  app.net.login = () => Promise.reject(new Error('Failed to fetch'));
  await app.pick(/^INTERNATIONAL/);
  await app.advance(500);
  assert.equal(app.player.loads.length, 0);
  assert.notEqual(app.toast(), '', 'the viewer got no message');
});

test('an archived weekend\'s broadcast rail is not called This weekend', async () => {
  const app = await boot({ pages: { '/archive': [rail('Seasons', [pageItem('2025 Season', '/PAGE/2025')])] } });
  await app.press('UP');
  await app.pick(/^Archive$/, ['RIGHT']);
  await app.pick(/^2025 Season/, ['DOWN', 'RIGHT']);
  await app.pick(/^Abu Dhabi Grand Prix/, ['DOWN']);
  const titles = app.$('rails').querySelectorAll('.rail-title').map((e) => e.textContent);
  assert.ok(!titles.some((t) => /^This weekend/.test(t)), JSON.stringify(titles) + ' (a December 2025 race, viewed in October 2026)');
});

test('a network error while renewing the session says so, and does not ask to sign in again', async () => {
  const app = await boot();
  await app.pick(/^Race/);
  await app.advance(100);
  app.api.state.entitlement = null;
  app.net.login = () => Promise.reject(new TypeError('Failed to fetch'));
  app.context.Auth.renew = () => Promise.reject(new TypeError('Failed to fetch'));   // auth.js rejects on network errors
  await app.pick(/^INTERNATIONAL/);
  await app.advance(300);
  assert.equal(app.screen(), 'feeds');
  assert.match(app.toast(), /Could not reach F1 TV/);
});

// ---------- live playback (from the third review) ----------

/** Samsung AVPlay as the real player.js uses it; tick(ms) reports a playing position. */
function fakeAvPlay({ liveWindow = '', duration = 0, tracks = [], current = [] } = {}) {
  const calls = [];
  let state = 'NONE';
  const av = {
    calls, listener: null, liveWindow, tracks, current, silent: null,
    open: (url) => { calls.push(['open', url]); state = 'IDLE'; },
    setListener: (l) => { av.listener = l; },
    setDrm: (...a) => calls.push(['setDrm', a[0], a[1]]),
    setStreamingProperty: (k, v) => calls.push(['setStreamingProperty', k, v]),
    getStreamingProperty: (k) => k === 'GET_LIVE_DURATION' ? av.liveWindow : '',
    setBufferingParam: () => {}, setDisplayRect() {}, setDisplayMethod() {},
    seekTo: (ms, ok) => { calls.push(['seekTo', ms]); setImmediate(ok); },
    prepareAsync: (ok) => { calls.push(['prepareAsync']); state = 'READY'; setImmediate(ok); },
    getDuration: () => duration,
    getTotalTrackInfo: () => av.tracks,
    getCurrentStreamInfo: () => av.current,
    setSelectTrack: (type, i) => calls.push(['setSelectTrack', type, i]),
    setSilentSubtitle: (on) => { av.silent = on; calls.push(['setSilentSubtitle', on]); },
    play: () => { calls.push(['play']); state = 'PLAYING'; },
    pause() { calls.push(['pause']); state = 'PAUSED'; },
    getState: () => state,
    stop: () => calls.push(['stop']),
    close: () => calls.push(['close']),
    tick: (ms) => av.listener.oncurrentplaytime(ms)
  };
  return av;
}

// Live Practice 1 on the real player.js + AvEngine (fake AVPlay), encrypted DASH through the helper service.
// ---------- the real player.js: unprotected video plays on the engine that works (ways avplay:clear, shaka:clear) ----------

test('with the real player: an unprotected replay Shaka refuses plays on AVPlay, and Shaka\'s failure is learned', async () => {
  const av = fakeAvPlay();
  const refused = () => Promise.reject(Object.assign(new Error('Shaka Error 4032'), { code: 4032, category: 4, data: [] }));
  const app = await boot({ av, shakaLoad: refused });
  app.net.play = (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'HLS' });
  await play(app, 'Race');
  await app.advance(3000);
  assert.ok(app.context.shakaLoads.length >= 1, 'several feeds: Shaka first');
  assert.equal(app.context.Player.stream().capsPath, 'avplay:clear');
  assert.equal(app.context.Player.engineName(), 'avplay');
  assert.ok(opens(av).some((u) => /main\.m3u8/.test(u)), 'AVPlay opened the same feed');
  assert.equal(app.context.Caps.report().paths['shaka:clear'].failed, 1);
});

test('with the real player: an unprotected replay AVPlay refuses (issue #6) plays on Shaka', async () => {
  const av = fakeAvPlay();
  av.prepareAsync = (ok, fail) => { av.calls.push(['prepareAsync']); setImmediate(() => fail('PLAYER_ERROR_NOT_SUPPORTED_FORMAT')); };
  const app = await boot({ av, shakaLoad: () => Promise.resolve() });
  app.context.Caps.failed('shaka:clear');
  app.context.Caps.failed('shaka:clear');   // ruled out on this TV: AVPlay first
  app.net.play = (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'HLS' });
  await play(app, 'Race');
  await app.advance(3000);
  assert.ok(av.calls.some((c) => c[0] === 'prepareAsync'), 'AVPlay first');
  assert.equal(app.context.Player.stream().capsPath, 'shaka:clear', 'the last way of unprotected video (Caps keeps one)');
  assert.equal(app.context.Player.engineName(), 'shaka');
  assert.equal(app.context.Caps.report().paths['avplay:clear'].failed, 1);
});

// ---------- one recovery for every stream (app.js recover): kind x when it fails x why ----------

// F1 as api.js answers: player_tm when asked (opts.tm), encrypted 4K HDR where native cbcs is open (opts.cbcs), clear 4K
// HDR where that way is open (opts.clearHdr), else SDR: Chromecast cenc when asked, else the web offer.
const f1Like = (kind) => (id, channel, opts = {}) => {
  const at = 'https://cdn/' + id + '/' + (channel || 'main');
  if (kind === 'tm' && opts.tm) return Promise.resolve({ url: at + '/tm.m3u8', streamType: 'HDR_UHD_HLSCK', hdr: true, hlsAes: true });
  if ((kind === 'tm' || kind === 'native') && opts.hdr && opts.cbcs !== false) {
    return Promise.resolve({ url: at + '/hdr.m3u8', hdr: true, hdrEncrypted: true, licenseUrl: 'https://lic', widevineManifestUrl: at + '.mpd' });
  }
  if (kind === 'clearHdr' && opts.hdr && opts.clearHdr !== false) return Promise.resolve({ url: at + '/hdr.m3u8', hdr: true, streamType: 'HDR_UHD_CMAF' });
  if (kind === 'cenc') return Promise.resolve({ url: at + (opts.cenc ? '.cenc' : '.cbcs') + '.mpd', streamType: 'DASH_WV', licenseUrl: 'https://lic', cenc: !!opts.cenc });
  return Promise.resolve({ url: at + '.m3u8', streamType: 'HLS' });
};
// Each kind: how it is booted, the way it plays, and the way after a failure held against that one.
const KINDS = {
  unprotected: { boot: {}, way: 'shaka:clear', next: 'avplay:clear' },
  cenc: { boot: { capsRouting: true, settings: { hdr: false } }, way: 'shaka:cenc', next: 'avplay:cbcs' },
  native: { boot: { hdrCapable: true }, way: 'avplay:hdr', next: 'shaka:clear' },
  clearHdr: { boot: { hdrCapable: true }, way: 'shaka:hdr', next: 'shaka:clear' },
  tm: { boot: { hdrCapable: true }, way: 'shaka:hlsaes', next: 'avplay:hdr' }
};
// Why it fails: what the load rejects with, or what the player reports while playing.
const CAUSES = {
  way: { error: () => Object.assign(new Error('Playback error: PLAYER_ERROR_NOT_SUPPORTED_FORMAT'), { info: { code: 'UNSUPPORTED', platform: 'PLAYER_ERROR_NOT_SUPPORTED_FORMAT' } }),
    event: ['Playback error 3016', { code: 'DECODE_ERROR', platform: '3016' }] },
  transient: { error: () => Object.assign(new Error('Shaka Error 1002'), { info: { code: 'NETWORK_ERROR', platform: '1002' } }),
    event: ['Playback error 1002', { code: 'NETWORK_ERROR', platform: '1002' }] },
  content: { error: () => Object.assign(new Error('HDR: unsupported media encryption'), { failure: 'content', diag: { code: 'UNSUPPORTED', platform: null } }) }
};

for (const kind of Object.keys(KINDS)) {
  for (const phase of ['load', 'start', 'play']) {
    for (const cause of ['way', 'transient', 'content']) {
      if (cause === 'content' && phase !== 'load') continue;   // an offer or feeds the app can't use fail at the load
      test('recovery: ' + kind + ', failing at ' + phase + ' (' + cause + ')', async () => {
        const k = KINDS[kind];
        const app = await boot(Object.assign({ play: f1Like(kind) }, k.boot));
        if (kind === 'cenc') app.context.Caps.browser = () => true;   // the browser's cenc works here
        if (phase === 'load') app.player.hold = deferred();
        await play(app, 'Race');
        await app.advance(100);
        const failed = app.player.current;
        assert.equal(failed.capsPath, k.way, 'plays ' + k.way);
        if (phase === 'load') {
          const h = app.player.hold; app.player.hold = null; h.reject(CAUSES[cause].error());
          await app.advance(1000);
        } else if (phase === 'start') {
          // No picture: data without frames is the way's; nothing buffered on Shaka is the network's.
          app.player.buffered = cause === 'transient' ? 0 : 10;
          if (cause === 'transient' && app.player.engine !== 'shaka') return;   // AVPlay doesn't tell the network apart
          await app.advance(failed.hdr ? 25500 : 15500);   // the start watch: 25 s for 4K HDR, else 15 s
          app.player.buffered = null;
        } else {
          app.player.progress = true;
          await app.advance(3000);
          app.player.listeners.error(...CAUSES[cause].event);
          await app.advance(1000);
        }
        const next = app.player.current, paths = app.context.Caps.report().paths, p = paths[k.way] || {};
        assert.notEqual(next, failed, 'something plays next');
        assert.equal(next.capsPath, cause === 'transient' ? k.way : k.next, 'then ' + next.capsPath);
        assert.equal(p.failed || 0, cause === 'way' ? 1 : 0, 'held against ' + k.way + ' on this TV: ' + JSON.stringify(p));
        assert.equal(p.unclear || 0, cause === 'transient' ? 1 : 0, 'unclear: ' + JSON.stringify(p));
        // Told only where the viewer saw something go wrong; a failed load is retried quietly.
        if (phase === 'load') assert.doesNotMatch(app.toast() || '', /trying again/);
        else assert.match(app.toast() || '', phase === 'play' ? /stopped, trying again/ : /didn't start, trying again/);
      });
    }
  }
}

test('a video that never starts on any way says so (it used to leave a black screen with no message)', async () => {
  const app = await boot({ play: f1Like('unprotected') });
  await play(app, 'Race');
  app.player.progress = false;
  await app.advance(15500);
  assert.match(app.toast(), /didn't start, trying again/);
  assert.equal(app.player.current.capsPath, 'avplay:clear');
  await app.advance(15500);
  assert.match(app.toast(), /^The video didn't start\.$/);
  assert.equal(app.player.loads.length, 2, 'no more tries: both ways failed for this video');
  await app.advance(60000);
  assert.equal(app.player.loads.length, 2);
});

test('a start that ended after an exception of the app\'s own is not held against the way on this TV', async () => {
  // UN55MU6100 (2026-11-29): our play() bug threw in a timer, the start watch blamed the way, and the TV lost its way.
  const app = await boot({ play: f1Like('unprotected') });
  await play(app, 'Race');
  const first = app.player.current.capsPath;
  app.player.progress = false;
  app.windowListeners.error({ message: 'v.play(...).catch is not a function', error: { name: 'TypeError' }, filename: 'js/player.js', lineno: 670 });
  await app.advance(15500);
  assert.match(app.toast(), /didn't start/);
  assert.notEqual(app.player.current.capsPath, first, 'the next way plays');
  assert.ok(!(app.context.Caps.report().paths[first] || {}).failed, 'nothing held against ' + first);
});

test('clear video on AVPlay keeps no crash heartbeat (a power cut there counted as a crash); protected video does', async () => {
  const app = await boot({ play: f1Like('unprotected') });
  await play(app, 'Race');
  app.player.progress = false;
  await app.advance(15500);
  assert.equal(app.player.current.capsPath, 'avplay:clear');
  app.player.progress = true;
  await app.advance(3000);
  assert.ok(app.context.Caps.report().paths['avplay:clear'].ok >= 1, 'it plays');
  assert.equal(app.context.Caps.report().playing, undefined);
});

test('retries end: however F1 answers, a chain of failures stops after a few tries with a message', async () => {
  // An answer that always comes back as the same unprotected stream whatever is asked, failing every time.
  const app = await boot({ play: (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'HLS' }) });
  app.player.hold = deferred();
  await play(app, 'Race');
  let n = 0;
  while (app.player.hold && n++ < 20) {
    const h = app.player.hold; app.player.hold = deferred();
    h.reject(Object.assign(new Error('Shaka Error 1002'), { info: { code: 'NETWORK_ERROR', platform: '1002' } }));
    await app.advance(1000);
    if (/^Could not play/.test(app.toast() || '')) break;
  }
  assert.ok(n < 10, 'stopped after ' + n + ' tries');
  assert.match(app.toast(), /^Could not play/);
});

async function liveReal(opts = {}) {
  const av = fakeAvPlay(opts.av);
  const app = await boot({ av, settings: opts.settings });
  app.net.play = (id, channel) => Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.mpd', streamType: 'DASH_WV',
    licenseUrl: 'https://lic', licenseHeaders: {} });
  await app.pick(/^LIVEPractice 1/);
  await app.advance(100);
  await app.pick(/^INTERNATIONAL/);
  return { app, av };
}
const opens = (av) => av.calls.filter((c) => c[0] === 'open').map((c) => c[1]);
const shiftOf = (url) => { const m = /[?&]shift=(\d+)/.exec(url); return m ? +m[1] : 0; };

const clone = (o) => JSON.parse(JSON.stringify(o));

// Practice 1 (106) is live and part of a multipart event whose next part is a live "Post-session show".
function multipart() {
  const v = clone(VIDEOS[106]);
  v.emfAttributes.multipartEvent = 'true';
  v.emfAttributes.multipartEventNextHouseId = 'FOM_NEXT';
  v.externalId = 'FOM_THIS';
  const next = event(107, 'Post-session show', 'FOM_NEXT', NOW / 1000 - 300);
  next.metadata.contentSubtype = 'LIVE';
  next.metadata.emfAttributes.MeetingKey = '1300';
  return { v, pages: { '/PAGE/1300': [{ layout: 'interactive_schedule', retrieveItems: { resultObj: { containers: [{ eventName: 'ALL', events: [next] }] } } }] } };
}

test('the stream ending while the Next card counts down leaves the countdown to play the next part', async () => {
  const { v, pages } = multipart();
  const app = await boot({ pages });
  app.net.video = (id) => Promise.resolve({ metadata: clone(id === 106 ? v : VIDEOS[id]) });
  await playLive(app, 'avplay');
  app.player.pos = 4590;
  app.player.progress = true;
  await app.advance(5000);                       // past the scheduled end, F1 still says LIVE: nothing yet
  assert.ok(app.$('upnext').classList.contains('hidden'));
  const done = clone(v); done.contentSubtype = 'REPLAY';
  app.net.video = (id) => Promise.resolve({ metadata: clone(id === 106 ? done : VIDEOS[id]) });
  await app.advance(31000);
  assert.ok(!app.$('upnext').classList.contains('hidden'), 'no Up next card');
  assert.match(app.$('upnext-title').textContent, /Post-session show/);
  await app.advance(3000);                       // counting down: 7 s left
  app.player.listeners.ended();                  // AVPlay's onstreamcompleted for the finished broadcast
  await app.advance(500);
  assert.equal(app.screen(), 'player', 'the player was closed, the countdown to the next part is gone');
});

test('a failed live reopen leaves the playing stream playing', async () => {
  const app = await boot();
  await playLive(app, 'avplay');
  app.player.pos = 4500;
  assert.ok(app.player.engine);
  app.net.play = () => Promise.reject(new Error('HTTP 500'));
  await app.press('LEFT', 'LEFT', 'ENTER');      // 20 s back -> reopen
  await app.advance(1000);
  assert.match(app.toast(), /Could not play/);
  assert.ok(app.player.engine, 'the live stream that was playing is gone (engine ' + app.player.engine + ')');
});

test('a Service Unavailable answer to a live reopen is not taken for "not started yet"', async () => {
  const app = await boot();
  await playLive(app, 'avplay');
  app.player.pos = 4500;
  app.net.play = () => Promise.reject(new Error('Service Unavailable'));
  await app.press('LEFT', 'LEFT', 'ENTER');
  await app.advance(1000);
  assert.equal(app.screen(), 'player', 'closed with: ' + app.toast());
});

test('a viewer behind live in an overrunning broadcast is not cut off when F1 stops listing it as live', async () => {
  const app = await boot();
  await playLive(app, 'avplay');
  // Live window is 1000..4600 (4600 = the live edge, i.e. real now). Scheduled end was 10 min ago (NOW - 600 s).
  // The viewer watches the moment 500 s ago: past the scheduled end (overrun), but 500 s of broadcast are still ahead of them.
  app.player.pos = 4100;
  const replay = JSON.parse(JSON.stringify(VIDEOS[106]));
  replay.contentSubtype = 'REPLAY';          // F1 flipped it: the broadcast is over in real time
  app.net.video = () => Promise.resolve({ metadata: replay });
  await app.advance(35000);
  assert.equal(app.screen(), 'player', 'the player was closed ("Broadcast ended") with ' + Math.round(4600 - app.player.pos) + ' s of the broadcast unwatched');
});

test('at live, a 10 s jump back is a real rewind, not "already live"', async () => {
  const app = await boot();
  await playLive(app, 'avplay');
  app.player.pos = 4596;                    // live: ~4 s behind the edge (the wall clock minus the 25 s delay)
  await app.advance(600);
  assert.match(app.$('osd-live').textContent, /^Live$/);
  await app.press('LEFT', 'ENTER');         // 10 s back
  await app.advance(500);
  assert.equal(app.player.loads.length, 2, 'the jump back was dropped as "already live"; toast: ' + app.toast());
});

test('live timing starts from the real-time feed when the archive index cannot be read', async () => {
  const app = await boot();
  app.context.fetch = async (url) => { throw new Error('network down'); };   // livetiming.formula1.com/static/2026/Index.json
  await playLive(app, 'avplay');
  await app.advance(2000);
  const loads = app.timing.workers.flatMap((w) => w.sent).filter((m) => m.cmd === 'load');
  assert.equal(loads.length, 1, 'the worker was never told to follow the real-time feed (it does not need the archive path)');
});

test('Watch live opens the stream at live through the stream helper (real player, AVPlay)', async () => {
  const { app, av } = await liveReal();
  await app.press('ENTER');   // Watch live
  await app.advance(500);
  assert.equal(app.screen(), 'player');
  assert.equal(opens(av).length, 1);
  assert.equal(shiftOf(opens(av)[0]), 0);
});

test('a live start that does not play is retried at live, not an hour back (real player, AVPlay)', async () => {
  const { app, av } = await liveReal();
  await app.press('ENTER');
  await app.advance(500);
  await app.advance(16000);
  assert.equal(opens(av).length, 2, 'no retry');
  assert.equal(shiftOf(opens(av)[1]), 0, 'retry opened ' + opens(av)[1]);
});

test('a 10 s jump back from live reopens the stream 10 s back (real player, AVPlay)', async () => {
  const { app, av } = await liveReal({ av: { liveWindow: '1010000|4600000' } });
  await app.press('ENTER');
  await app.advance(500);
  av.tick(4575000);                         // AVPlay at its normal live start: edge - presentation delay
  await app.advance(1000);
  assert.equal(opens(av).length, 1);
  await app.press('LEFT', 'ENTER');
  await app.advance(1500);
  assert.equal(opens(av).length, 2, '10 s back: nothing reopened');
});

test('after a 50 s rewind the bar says behind live and the LIVE button goes back (real player, AVPlay, TV-log numbers)', async () => {
  const { app, av } = await liveReal({ av: { liveWindow: '1010000|4593000' } });
  const edgeNow = () => 4575 + (app.clock.now() - NOW) / 1000;   // now - AST - 25 s (the helper's presentation delay)
  let pos = 0, behindWindow = 22;
  // AVPlay runs at 1x; its window ends ~22 s after the playing position (TV log: unshifted 21-24 s, shifted 21 s).
  app.clock.setInterval(() => { if (pos) { pos += 1; av.tick(pos * 1000); av.liveWindow = '1010000|' + Math.round((pos + behindWindow) * 1000); } }, 1000);
  await app.press('ENTER');
  await app.advance(500);
  pos = edgeNow() - 4;                       // ~29 s behind real time
  await app.advance(1000);
  assert.equal(app.$('osd-live').textContent, 'Live');
  for (let i = 0; i < 5; i++) { await app.press('LEFT'); await app.advance(700); }   // 5 x 10 s back
  await app.press('ENTER');
  await app.advance(2000);
  const shift = shiftOf(opens(av).at(-1));
  assert.ok(shift > 40 && shift < 70, 'shift ' + shift);
  pos = edgeNow() - shift;                   // AVPlay starts where it was asked to
  await app.advance(3000);
  const trueLag = 4600 + (app.clock.now() - NOW) / 1000 - pos;
  assert.ok(trueLag > 70, 'true lag ' + trueLag);
  const label = app.$('osd-live').textContent;
  const count = opens(av).length;
  await app.press('DOWN', 'ENTER');          // the LIVE button
  await app.advance(1500);
  assert.equal(opens(av).length, count + 1, 'LIVE button did nothing at ' + Math.round(trueLag) + ' s behind real time (bar: "' + label + '"); toast: ' + app.toast());
});

// Per-TV learning through the real app and Caps, with controlled offers and player progress.
function learnedStore(paths) {
  const record = { version: 1, firmware: 'unknown', browser: { cenc: true, cbcs: false }, paths: {} };
  for (const path of paths) record.paths[path] = { ok: 0, failed: 0, crashed: 2, last: NOW };
  return { 'f1tv.caps': JSON.stringify(record) };
}
function protectedOffers(offers) {
  return (id, channel, opts) => {
    offers.push(opts);
    return Promise.resolve({ url: 'https://cdn/' + id + '/' + (opts.cenc ? 'cenc' : 'cbcs') + '.mpd',
      streamType: 'DASH_WV', licenseUrl: 'https://lic', cenc: !!opts.cenc });
  };
}

test('a Shaka start whose position moves without a decoded frame is no good start for Caps', async () => {
  const offers = [];
  const app = await boot({ capsRouting: true, settings: { hdr: false }, play: protectedOffers(offers) });
  app.player.frames = 0;
  await playLive(app);
  assert.equal(app.player.engine, 'shaka');
  app.player.pos += 2.13;                // the frozen start's jump (TV, 2026-11-19), no picture
  await app.advance(2000);
  assert.equal((app.context.Caps.report().paths['shaka:cenc'] || { ok: 0 }).ok, 0);
  app.player.progress = true;            // now it plays
  await app.advance(2000);
  assert.equal(app.context.Caps.report().paths['shaka:cenc'].ok, 1);
});

test('live SDR starts on Shaka cenc; a start-watch failure falls back to native cbcs and learns when it plays', async () => {
  const offers = [];
  const app = await boot({ capsRouting: true, settings: { hdr: false }, play: protectedOffers(offers) });
  await playLive(app);
  assert.equal(app.player.engine, 'shaka');
  assert.equal(offers[0].cenc, true);
  assert.equal(app.context.Caps.report().paths['shaka:cenc'], undefined);
  await app.advance(16000);
  assert.equal(app.player.engine, 'avplay');
  assert.equal(offers[1].cenc, false);
  assert.equal(app.context.Caps.report().paths['shaka:cenc'].failed, 1);
  assert.equal(app.context.Caps.report().playing, undefined);
  app.player.progress = true;
  await app.advance(2000);
  assert.equal(app.context.Caps.report().paths['avplay:cbcs'].ok, 1);
  assert.equal(app.context.Caps.report().playing.path, 'avplay:cbcs');
  app.context.document.hidden = true;
  app.context.document.listeners.visibilitychange.forEach((fn) => fn());
  assert.equal(app.context.Caps.report().playing, undefined);
  assert.equal(app.context.Player.isPaused(), true, 'paused while another app is in front');
  await app.advance(1000);
  assert.equal(app.context.Caps.report().playing, undefined);
  app.context.document.hidden = false;
  app.context.document.listeners.visibilitychange.forEach((fn) => fn());
  await app.advance(1000);
  assert.equal(app.context.Player.isPaused(), false, 'plays on when back');
  assert.equal(app.context.Caps.report().playing.path, 'avplay:cbcs');
  app.windowListeners.beforeunload();
  assert.equal(app.context.Caps.report().playing, undefined);
});

test('remembered cbcs crashes skip native live HDR, request cenc for live and replays, and recover on native cenc', async () => {
  for (const live of [true, false]) {
    const offers = [];
    const app = await boot({ capsRouting: true, hdrCapable: true, store: learnedStore(['avplay:cbcs']), play: protectedOffers(offers) });
    if (live) await playLive(app);
    else { await app.pick(/^Race/); await app.advance(100); await app.pick(/^INTERNATIONAL/); await app.advance(500); }
    assert.equal(app.player.engine, 'shaka');
    assert.equal(offers[0].cenc, true);
    assert.equal(offers[0].cbcs, false);
    // Live HDR is still asked for, from F1's Tiledmedia offer only (no native cbcs here); none is offered in this test.
    if (live) assert.equal(offers[0].tm, true);
    assert.ok(!app.player.current.hdr);
    app.player.listeners.error('Shaka DRM error');
    await app.advance(1000);
    assert.equal(app.player.engine, 'avplay');
    assert.equal(app.player.current.cencAvplay, true);
    assert.ok(offers.every((o) => o.cenc && o.cbcs === false));
    assert.equal(app.context.Caps.report().paths['shaka:cenc'].failed, 1);
  }
});

test('native cbcs error learns a failure, clears the marker and falls back to cenc', async () => {
  const offers = [];
  const app = await boot({ capsRouting: true, settings: { hdr: false }, store: learnedStore(['shaka:cenc']), play: protectedOffers(offers) });
  await playLive(app);
  assert.equal(app.player.current.capsPath, 'avplay:cbcs');
  app.player.progress = true; await app.advance(2000);
  assert.ok(app.context.Caps.report().playing);
  app.player.listeners.error('Player error'); await app.advance(1000);
  assert.equal(app.context.Caps.report().paths['avplay:cbcs'].failed, 1);
  assert.equal(app.player.current.capsPath, 'avplay:cenc');
  assert.equal(app.player.current.cencAvplay, true);
});

test('network and licence-server failures get the same way once more, then fall back; never held against the way', async () => {
  const offers = [];
  const app = await boot({ capsRouting: true, settings: { hdr: false }, play: protectedOffers(offers) });
  await playLive(app);
  assert.equal(app.player.engine, 'shaka');
  const paths = () => app.context.Caps.report().paths;
  const fail = async (msg, info) => { app.player.listeners.error(msg, info); await app.advance(1000); };
  await fail('Playback error 1002', { code: 'NETWORK_ERROR', platform: '1002' });
  assert.equal(app.player.current.capsPath, 'shaka:cenc', 'one more try of the same way');
  assert.match(app.toast(), /trying again/);
  await fail('Playback error 1002', { code: 'NETWORK_ERROR', platform: '1002' });
  assert.equal(app.player.current.capsPath, 'avplay:cbcs', 'then the next way');
  assert.equal(paths()['shaka:cenc'].failed, 0);
  assert.equal(paths()['shaka:cenc'].unclear, 2);
  // AVPlay's licence request (player.js 'License: ...') failing is the licence server's, not the way's.
  app.player.progress = true; await app.advance(2000);
  app.player.progress = false;
  await fail('License: Failed to fetch', { code: 'DRM_ERROR', platform: null });
  await fail('License: Failed to fetch', { code: 'DRM_ERROR', platform: null });
  assert.equal(paths()['avplay:cbcs'].failed, 0);
  assert.equal(paths()['avplay:cbcs'].unclear, 2);
  assert.equal(app.context.Caps.report().playing, undefined);
  // AVPlay's CONNECTION_FAILED is a blip or segments it can't read: one more try, and that one failing counts.
  assert.equal(app.player.current.capsPath, 'avplay:cenc');
  const lost = ['Player error: PLAYER_ERROR_CONNECTION_FAILED', { code: 'NETWORK_ERROR', platform: 'PLAYER_ERROR_CONNECTION_FAILED' }];
  await fail(...lost);
  assert.equal(app.player.current.capsPath, 'avplay:cenc');
  assert.equal(paths()['avplay:cenc'].failed, 0);
  await fail(...lost);
  assert.equal(paths()['avplay:cenc'].failed, 1);
});

test('an unprotected stream that fails leaves the protected routes alone (Shaka cenc is asked for again)', async () => {
  const offers = [];
  // The first answer is unprotected (a highlights-like clear stream), the next ones protected.
  let n = 0;
  const app = await boot({ capsRouting: true, settings: { hdr: false }, play: (id, channel, opts) => (n++ === 0 ?
    Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8', streamType: 'HLS' }) : protectedOffers(offers)(id, channel, opts)) });
  app.context.Caps.browser = () => true;
  app.player.hold = deferred();
  await play(app, 'Race');
  assert.equal(app.player.current.capsPath, 'shaka:clear');
  const h = app.player.hold; app.player.hold = null;
  h.reject(Object.assign(new Error('Shaka Error 4032'), { info: { code: 'UNSUPPORTED', platform: '4032' } }));
  await app.advance(1000);
  assert.equal(app.player.current.capsPath, 'shaka:cenc', 'the cenc route was not turned off by the clear failure');
  assert.equal(offers.at(-1).cenc, true);
});

test('paused just behind LIVE, an error retries at the paused moment, not at LIVE (the edge moves on meanwhile)', async () => {
  const app = await boot();
  await playLive(app);                   // Shaka: it starts at the moment asked for
  app.player.progress = true;
  await app.advance(2000);
  app.player.progress = false;
  app.player.pos = 4596;                 // paused 4 s from the edge (4600)
  app.player.paused = true;
  app.player.listeners.error('Playback error 1002', { code: 'NETWORK_ERROR', platform: '1002' });
  await app.advance(1000);
  const start = app.player.loads.at(-1).start;
  assert.ok(start != null && Math.abs(start - 4596) < 1, 'the paused moment, not the live point: ' + start);
});

test('AVPlay licence errors: a download failure is unclear, a refusal (4xx) or a licence the TV will not install counts', async () => {
  for (const [message, counted] of [['License: License server answered 503', false], ['License: Failed to fetch', false],
    ['License: License server answered 403', true], ['Licence install: PLAYER_ERROR_INVALID_PARAMETER', true]]) {
    const app = await boot({ capsRouting: true, settings: { hdr: false }, store: learnedStore(['shaka:cenc']), play: protectedOffers([]) });
    await playLive(app);
    assert.equal(app.player.current.capsPath, 'avplay:cbcs');
    app.player.progress = true; await app.advance(2000);
    app.player.listeners.error(message, { code: 'DRM_ERROR', platform: null });
    await app.advance(1000);
    const p = app.context.Caps.report().paths['avplay:cbcs'];
    assert.equal(p.failed, counted ? 1 : 0, message);
    assert.equal(p.unclear || 0, counted ? 0 : 1, message);
  }
});

test('a licence download failure while AVPlay prepares is remembered when the preparation then times out', async () => {
  const app = await boot({ capsRouting: true, settings: { hdr: false }, store: learnedStore(['shaka:cenc']), play: protectedOffers([]) });
  app.player.hold = deferred();
  await playLive(app);
  assert.equal(app.player.current.capsPath, 'avplay:cbcs');
  app.player.listeners.error('License: Failed to fetch', { code: 'DRM_ERROR', platform: null });
  const held = app.player.hold;
  app.player.hold = null;
  held.reject(Object.assign(new Error('The video player did not start'), { code: 'PREPARE_TIMEOUT' }));
  await app.advance(1000);
  const p = app.context.Caps.report().paths['avplay:cbcs'];
  assert.equal(p.failed, 0);
  assert.equal(p.unclear, 1);
});

test('a start the player loaded again because it froze gets one more watch before it counts as failed', async () => {
  for (const plays of [true, false]) {
    const app = await boot({ capsRouting: true, settings: { hdr: false }, play: protectedOffers([]) });
    await playLive(app);
    assert.equal(app.player.engine, 'shaka');
    await app.advance(5000);
    app.player.reloadedMs = app.clock.now();   // frozen: reloaded
    await app.advance(11000);                  // the 15 s watch: re-armed, no fallback
    assert.equal(app.player.engine, 'shaka');
    assert.equal(app.context.Caps.report().paths['shaka:cenc'], undefined);
    if (plays) app.player.progress = true;
    await app.advance(16000);
    assert.equal(app.player.engine, plays ? 'shaka' : 'avplay');
    assert.equal((app.context.Caps.report().paths['shaka:cenc'] || {}).failed || 0, plays ? 0 : 1);
  }
});

test('a reloaded start whose element stays paused (the reload hung) is still watched, from the reload\'s start', async () => {
  const app = await boot({ capsRouting: true, settings: { hdr: false }, play: protectedOffers([]) });
  await playLive(app);
  await app.advance(5000);
  app.player.reloadedMs = app.clock.now();
  Object.assign(app.player, { paused: true, viewerPaused: false });   // the element, not the viewer
  await app.advance(11000);   // the first watch (15 s): one more round, until 15 s after the reload began
  assert.equal(app.player.engine, 'shaka');
  await app.advance(5500);    // 21.5 s: past it
  assert.equal(app.player.engine, 'avplay');
  assert.equal(app.context.Caps.report().paths['shaka:cenc'].failed, 1);
});

test('a Shaka start where no data arrived is not held against the path; data without a picture is', async () => {
  for (const buffered of [0, 10]) {
    const app = await boot({ capsRouting: true, settings: { hdr: false }, play: protectedOffers([]) });
    app.player.buffered = buffered;
    await playLive(app);
    await app.advance(16000);
    assert.equal(app.player.engine, 'avplay', 'the video falls back either way');
    const p = app.context.Caps.report().paths['shaka:cenc'];
    assert.equal(p.failed, buffered ? 1 : 0);
    assert.equal(p.unclear || 0, buffered ? 0 : 1);
  }
});

test('multiview offers also exclude encrypted HDR when native cbcs is avoided', async () => {
  const offers = [];
  const app = await premiumHdr({ store: learnedStore(['avplay:cbcs']), play: (id, channel, opts) => {
    offers.push(opts);
    return opts.cbcs === false ? Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8' }) : premiumOffer(id, channel);
  } });
  await play(app, 'Race');
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  assert.ok(app.player.current.grid);
  assert.ok(app.player.current.grid.streams.every((s) => !s.hdrEncrypted));
  assert.ok(offers.every((o) => o.cbcs === false));
});

test('About tells an unknown browser answer (older engines) apart from one not checked yet', async () => {
  const store = learnedStore(['avplay:cbcs']);
  const record = JSON.parse(store['f1tv.caps']);
  record.browser = { cenc: null };
  store['f1tv.caps'] = JSON.stringify(record);
  const app = await boot({ store });
  await app.press('UP');
  await app.pick(/^Nicholas$/, ['RIGHT']);
  await app.pick(/^Playback on this TV/, ['DOWN']);
  assert.match(app.$('dialog-text').textContent, /• cenc: unknown \(older browser\)\n• cbcs: not checked yet/);
});

test('About shows what the app learned about playback on this TV, in words, and can forget it', async () => {
  const store = learnedStore(['avplay:cbcs']);
  const record = JSON.parse(store['f1tv.caps']);
  record.paths['shaka:cenc'] = { ok: 3, failed: 1, crashed: 0, last: NOW };
  record.paths['shaka:tmgrid'] = { ok: 2, failed: 0, crashed: 0, last: NOW };
  store['f1tv.caps'] = JSON.stringify(record);
  const app = await boot({ store });
  await app.press('UP');
  await app.pick(/^Nicholas$/, ['RIGHT']);
  const row = app.$('list-inner').querySelectorAll('.list-row').find((r) => /^Playback on this TV/.test(r.textContent));
  assert.equal(row.textContent, 'Playback on this TVLearned from 8 video starts');
  await app.pick(/^Playback on this TV/, ['DOWN']);
  const text = app.$('dialog-text').textContent;
  assert.equal(app.$('dialog-title').textContent, 'Playback on this TV');
  assert.match(text, /• cenc: yes\n• cbcs: no/);
  assert.match(text, /• Shaka, CENC: 3 played, 1 failed, 0 crashed\n/);
  assert.match(text, /• AVPlay, CBCS: 0 played, 0 failed, 2 crashed \(avoided\)/);
  assert.match(text, /• AVPlay, 4K HDR: not tried yet/);
  assert.match(text, /• Shaka, 4K HDR multiview \(AES-128 HLS\): 2 played, 0 failed, 0 crashed/);
  // Forget: everything learned goes, the browser check stays.
  await app.pick(/^Forget$/, ['RIGHT']);
  assert.deepEqual(app.context.Caps.report().paths, {});
  assert.equal(app.context.Caps.report().browser.cenc, true);
  assert.match(app.toast(), /Forgotten/);
});

test('launcher confirms Home and sign-in rendering, and settings cycle through update modes', async () => {
  for (const signedOut of [false, true]) {
    let ready = 0;
    const launcher = { version: '1.1.0', updates: false, ready() { ready++; } };
    const app = await boot({ launcher, signedOut });
    assert.ok(ready > 0);
    if (signedOut) { assert.equal(app.screen(), 'login'); continue; }
    await app.press('UP'); await app.pick(/^Nicholas$/, ['RIGHT']);
    await app.moveTo(/^Updates/, ['DOWN']);
    assert.match(app.focused(), /Automatic$/);
    await app.press('ENTER'); assert.match(app.focused(), /Off$/);
    await app.press('ENTER'); assert.match(app.focused(), /Automatic$/);
  }
});

test('only reinstall pops up, once per version; a download applies once it closes; the version screen keeps both', async () => {
  let restarts = 0;
  const launcher = { version: '1.0.0', shellLevel: 1, updates: true, ready() {}, restart() { restarts++; } };
  const result = { needsReinstall: '2.0.0', downloaded: '1.1.0', downloadedAt: NOW, releases: [
    { version: '2.0.0', minShell: 2, notes: 'New shell' }, { version: '1.1.0', minShell: 1, notes: 'New bundle' }, { version: '1.0.0', notes: 'Current' }
  ] };
  const app = await boot({ launcher, launcherResult: result });
  assert.equal(app.$('dialog-title').textContent, 'F1 TV 2.0.0 needs a reinstall');
  assert.match(app.$('dialog-text').textContent, /Update from Apps2Samsung\.\n\nNew shell/);
  await app.advance(3000); assert.equal(restarts, 0, 'not while the popup is open');
  await app.press('ENTER'); await app.advance(700);
  assert.ok(app.$('dialog').classList.contains('hidden')); assert.equal(restarts, 1, 'applies once it closes');
  assert.equal(app.toast(), 'Applying new app update…');
  await app.press('UP'); assert.equal(app.screen(), 'browse', 'keys do nothing while it applies');
  // Came back on 1.0.0 (1.1.0 was tried once): no second reload, no second popup, the version screen tells.
  const other = await boot({ launcher, store: app.store, launcherResult: result });
  assert.ok(other.$('dialog').classList.contains('hidden'), 'reinstall is once per version across starts');
  await other.press('UP'); await other.pick(/^Nicholas$/, ['RIGHT']); await other.pick(/^Version /, ['DOWN']);
  assert.match(other.$('list-inner').textContent, /v2\.0\.0Needs reinstall/);
  assert.match(other.$('list-inner').textContent, /v1\.1\.0Downloaded/);
  assert.equal(restarts, 1);
});

test('release notes stay in the version screen after an update without a popup', async () => {
  const launcher = { version: '1.1.0', shellLevel: 1, updates: true, ready() {} };
  const app = await boot({ launcher, launcherResult: { releases: [{ version: '1.1.0', notes: 'Better playback' }] } });
  assert.ok(app.$('dialog').classList.contains('hidden'));
  await app.press('UP'); await app.pick(/^Nicholas$/, ['RIGHT']); await app.pick(/^Version /, ['DOWN']);
  await app.pick(/^v1.1.0/, ['DOWN']);
  assert.equal(app.$('dialog-text').textContent, 'Better playback');
});

function updateLauncher(onRestart) {
  return { version: '1.0.0', shellLevel: 1, updates: true, ready() {}, restart: onRestart };
}
function hideApp(app) {
  app.context.document.hidden = true;
  app.context.document.listeners.visibilitychange.forEach((fn) => fn());
}

test('a downloaded update applies at once in the menus, with a message, and asks for one reload', async () => {
  let restarts = 0;
  const app = await boot({ launcher: updateLauncher(() => restarts++), launcherResult: {
    downloaded: '1.1.0', downloadedAt: NOW, releases: [{ version: '1.1.0' }]
  } });
  await app.advance(700); assert.equal(restarts, 1);
  assert.equal(app.toast(), 'Applying new app update…');
  await app.advance(20000); assert.equal(restarts, 1, 'only one reload request');
});

test('a download found later applies within five minutes: the page asks the shell that often', async () => {
  let restarts = 0;
  const app = await boot({ launcher: updateLauncher(() => restarts++), launcherResult: { releases: [{ version: '1.0.0' }] } });
  await app.advance(1000); assert.equal(restarts, 0);
  app.context.Updates.check = () => Promise.resolve({ current: '1.0.0', downloaded: '1.1.0', downloadedAt: NOW });
  await app.advance(300000); await app.advance(700); assert.equal(restarts, 1);
});

test('never during playback, even in the background: it applies once the player has closed', async () => {
  let restarts = 0;
  const app = await boot({ launcher: updateLauncher(() => restarts++), launcherResult: { releases: [{ version: '1.0.0' }] } });
  await play(app, 'Race');
  app.context.Updates.check = () => Promise.resolve({ current: '1.0.0', downloaded: '1.1.0', downloadedAt: NOW });
  await app.advance(300000); hideApp(app); await app.advance(1100); assert.equal(restarts, 0);
  await app.stop(); await app.advance(800); assert.equal(restarts, 1);
});

test('after playback, the update reload waits for the player to shut down (10 s at most)', async () => {
  for (const finishes of [true, false]) {
    let restarts = 0;
    const app = await boot({ launcher: updateLauncher(() => restarts++), launcherResult: { releases: [{ version: '1.0.0' }] } });
    await play(app, 'Race'); await app.advance(5000);
    app.context.Updates.check = () => Promise.resolve({ current: '1.0.0', downloaded: '1.1.0', downloadedAt: NOW });
    await app.advance(300000); assert.equal(restarts, 0, 'never while playing');
    app.player.unloadHold = deferred();
    await app.press('BACK'); await app.advance(3000);
    assert.equal(app.screen(), 'feeds'); assert.equal(restarts, 0, 'not while the decoder may still be held');
    if (finishes) { app.player.unloadHold.resolve(); await app.advance(400); assert.equal(restarts, 0); await app.advance(200); }
    else await app.advance(7600);
    assert.equal(restarts, 1, finishes ? 'half a second after the unload' : 'a stuck unload waits 10 s, then goes on');
    await app.advance(20000); assert.equal(restarts, 1, 'once');
  }
});

test('dialogs and text entry hold the update until they close', async () => {
  for (const blocking of ['dialog', 'input', 'textarea', 'editable']) {
    let restarts = 0;
    const app = await boot({ launcher: updateLauncher(() => restarts++), launcherResult: { releases: [{ version: '1.1.0', notes: 'New' }] } });
    if (blocking === 'dialog') {
      await app.press('UP'); await app.pick(/^Nicholas$/, ['RIGHT']); await app.pick(/^Version /, ['DOWN']);
      await app.pick(/^v1.1.0/, ['DOWN']);
    } else app.context.document.activeElement = { tagName: blocking.toUpperCase(), isContentEditable: blocking === 'editable' };
    app.context.Updates.check = () => Promise.resolve({ current: '1.0.0', downloaded: '1.1.0', downloadedAt: NOW });
    await app.advance(300000); await app.advance(1100); assert.equal(restarts, 0);
    hideApp(app); await app.advance(1100); assert.equal(restarts, 0);
    if (blocking === 'dialog') await app.press('BACK');
    else app.context.document.activeElement = null;
    await app.advance(1700); assert.equal(restarts, 1, blocking);
  }
});

test('a download completing during playback remains silent and applies when the viewer leaves the player', async () => {
  let restarts = 0;
  const app = await boot({ launcher: updateLauncher(() => restarts++), launcherResult: { releases: [{ version: '1.0.0' }] } });
  const pending = deferred(); app.context.Updates.check = () => pending.promise;
  await app.press('UP'); await app.pick(/^Nicholas$/, ['RIGHT']); await app.pick(/^Version /, ['DOWN']);
  await app.press('ENTER', 'BACK', 'BACK', 'BACK'); await play(app, 'Race');
  pending.resolve({ current: '1.0.0', downloaded: '1.1.0', downloadedAt: NOW });
  await app.advance(500);
  assert.equal(app.screen(), 'player'); assert.ok(app.$('dialog').classList.contains('hidden')); assert.equal(restarts, 0);
  await app.stop(); await app.advance(800);
  assert.ok(app.$('dialog').classList.contains('hidden')); assert.equal(restarts, 1);
});

test('a page that fails to load says so in plain words, never the error\'s text', async () => {
  for (const [error, words] of [[new TypeError('Failed to fetch'), /internet connection/], [Object.assign(new Error('Stats unavailable (HTTP 502)'), { status: 502 }), /internet connection/],
    [Object.assign(new Error('HTTP 400'), { status: 400 }), /Try again in a moment/]]) {
    const app = await boot();
    app.net.standings = () => Promise.reject(error);
    await app.press('UP');
    await app.pick(/^Standings$/, ['RIGHT']);
    await app.advance(2000);
    const shown = app.$('list-sub').textContent;
    assert.match(shown, /^Could not load the standings\. /);
    assert.match(shown, words);
    assert.doesNotMatch(shown, /fetch|HTTP|Stats unavailable/, 'no technical text on the TV');
  }
});

test('a TV that starts before its network tries again on the start screen, never the sign-in screen', async () => {
  // It went to sign-in with "Startup problem: Failed to fetch" and a pairing code, also with a device key saved.
  let fails = 2;
  const app = await boot({ refreshConfig: () => (fails-- > 0 ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve()) });
  assert.match(app.$('start-status').textContent, /Can't reach F1 TV/);
  assert.ok(app.$('screen-login').classList.contains('hidden'), 'not the sign-in screen');
  await app.advance(2000);
  await app.advance(4000);
  assert.equal(app.screen(), 'browse');
  assert.equal(app.$('start-status').textContent, '');
});

test('readiness precedes pending or failed startup network; synchronous boot errors never confirm', async () => {
  for (const failure of [false, true]) {
    let ready = 0, asked = false;
    const app = await boot({ launcher: { ...updateLauncher(() => {}), ready() { ready++; } }, refreshConfig() {
      assert.equal(ready, 1); asked = true;
      return failure ? Promise.reject(Error('offline')) : new Promise(() => {});
    } });
    assert.ok(asked); assert.equal(ready, 1);
    if (failure) {
      assert.match(app.$('login-status').textContent, /could not start/);
      assert.doesNotMatch(app.$('login-status').textContent, /offline/, 'no technical text on the TV');
    }
    else assert.ok(!app.$('screen-start').classList.contains('hidden'));
  }
  let ready = 0;
  await assert.rejects(boot({ bootThrows: true, launcher: { ...updateLauncher(() => {}), ready() { ready++; } } }), /broken synchronous boot/);
  assert.equal(ready, 0);
});


test('stale cached downloads cannot trigger reload loops after rollback, bad marks or revocation', async () => {
  let restarts = 0;
  const app = await boot({ launcher: { ...updateLauncher(() => restarts++), blockedUpdates: ['1.1.0'] }, launcherResult: {
    downloaded: '1.1.0', downloadedAt: NOW - 86400000, releases: [{ version: '1.1.0' }]
  } });
  hideApp(app); app.clock.jump(86400000); await app.advance(1100);
  assert.equal(restarts, 0);
});

test('launcher receives automatic-update setting at boot and whenever it changes', async () => {
  const calls = [];
  const app = await boot({ launcher: { ...updateLauncher(() => {}), setUpdates: (value) => calls.push(value) } });
  assert.deepEqual(calls, [true]);
  await app.press('UP'); await app.pick(/^Nicholas$/, ['RIGHT']); await app.moveTo(/^Updates/, ['DOWN']);
  await app.press('ENTER'); assert.deepEqual(calls, [true, false]);
  await boot({ launcher: { ...updateLauncher(() => {}), setUpdates: (value) => calls.push(value) }, store: app.store });
  assert.deepEqual(calls, [true, false, false]);
  await app.press('ENTER'); assert.deepEqual(calls, [true, false, false, true]);
});

test('older pending downloads and disabled launcher updates never reload', async () => {
  for (const [version, enabled] of [['1.2.0', true], ['1.0.0', false]]) {
    let restarts = 0;
    const app = await boot({ launcher: { ...updateLauncher(() => restarts++), version, updates: enabled },
      store: { 'f1tv.update': JSON.stringify({ downloaded: '1.1.0', downloadedAt: NOW - 86400000 }) }, launcherResult: { releases: [{ version: '1.1.0' }] } });
    hideApp(app); app.clock.jump(86400000); await app.advance(1100); assert.equal(restarts, 0);
  }
});

test('failed apply does not loop on another start, but a new downloaded version can apply', async () => {
  let restarts = 0;
  const launcher = updateLauncher(() => restarts++);
  const result = { downloaded: '1.1.0', downloadedAt: NOW, releases: [{ version: '1.1.0' }] };
  const first = await boot({ launcher, launcherResult: result }); await first.advance(700); assert.equal(restarts, 1);
  // The reload came back on 1.0.0 (the new version failed): no second try of 1.1.0.
  const second = await boot({ launcher, launcherResult: result, store: first.store }); hideApp(second);
  await second.advance(300000); await second.advance(1100); assert.equal(restarts, 1);
  const third = await boot({ launcher, store: second.store, launcherResult: { ...result, downloaded: '1.2.0' } });
  await third.advance(700); assert.equal(restarts, 2);
});

test('while an update applies, keys and new playback do nothing, so the reload never cuts a video', async () => {
  let restarts = 0;
  const app = await boot({ launcher: updateLauncher(() => restarts++), launcherResult: { releases: [{ version: '1.0.0' }] } });
  await play(app, 'Race'); await app.advance(5000);
  app.context.Updates.check = () => Promise.resolve({ current: '1.0.0', downloaded: '1.1.0' });
  await app.advance(300000);
  app.player.unloadHold = deferred();
  await app.press('BACK'); await app.advance(300);
  assert.equal(app.screen(), 'feeds'); assert.equal(app.toast(), 'Applying new app update…');
  const loads = app.player.loads.length;
  await app.press('ENTER'); await app.advance(3000);
  app.player.unloadHold.resolve(); await app.advance(600); assert.equal(restarts, 1);
  await app.advance(3000);
  assert.equal(app.screen(), 'feeds'); assert.equal(app.player.loads.length, loads, 'no video started');
});

test('a player that throws while shutting down still lets the update reload, within 10 s', async () => {
  let restarts = 0;
  const app = await boot({ launcher: updateLauncher(() => restarts++), launcherResult: { releases: [{ version: '1.0.0' }] } });
  app.context.Player.unload = () => { throw new Error('stuck'); };
  app.context.Updates.check = () => Promise.resolve({ current: '1.0.0', downloaded: '1.1.0' });
  await app.advance(300000); await app.advance(600);
  assert.equal(restarts, 1);
});

test('update checks run from the start, also while the app waits for sign-in', async () => {
  let checks = 0;
  const app = await boot({ signedOut: true, launcher: updateLauncher(() => {}), launcherResult: { releases: [{ version: '1.0.0' }] } });
  assert.equal(app.screen(), 'login');
  app.context.Updates.check = () => { checks++; return Promise.resolve({ current: '1.0.0' }); };
  await app.advance(300000 * 3 + 1000);
  assert.equal(checks, 3);
});

test('a version confirms itself without waiting for its helper, and starts without one (#7)', async () => {
  // A helper that never answered kept the app on "Startup problem" while the launcher reloaded it every 30 s (2026 M80H).
  // A downloaded version whose helper fails is rolled back by the launcher page itself (boot.js: helper failure).
  let ready = 0, answer;
  const ensure = () => new Promise((resolve, reject) => { answer = { resolve, reject }; });
  const app = await boot({ launcher: { ...updateLauncher(() => {}), ready() { ready++; } }, ensure });
  assert.equal(ready, 1, 'confirmed before the helper answers');
  assert.equal(app.screen(), 'browse');
  answer.reject(new Error('helper down')); await app.advance(100);
  assert.equal(app.screen(), 'browse', 'Home stays');
  assert.ok(!/Startup problem/.test(app.$('login-status').textContent || ''));
});

test('Settings shows in plain words when the background helper is not running, and what the app found', async () => {
  const app = await boot({ launcher: { ...updateLauncher(() => {}), ready() {} }, ensure: () => Promise.reject(new Error('helper down')),
    helperDown: () => true, diagnosis: () => ({ launch: 'ok', wrt_service: 'pending', loopback: 'refused', lan: 'answered', running: 'yes' }) });
  await app.press('UP');
  await app.pick(/^Nicholas$/, ['RIGHT']);
  await app.advance(500);
  const text = app.$('list-inner').textContent;
  assert.match(text, /Background helper not running/);
  assert.match(text, /Multiview and app updates are off on this TV for now/);
  assert.match(text, /It runs, but the app can't reach it/);
  assert.doesNotMatch(text, /loopback|127\.0\.0\.1|wrt/, 'no technical text');
  const fine = await boot({ launcher: { ...updateLauncher(() => {}), ready() {} } });
  await fine.press('UP');
  await fine.pick(/^Nicholas$/, ['RIGHT']);
  await fine.advance(500);
  assert.doesNotMatch(fine.$('list-inner').textContent, /Background helper/);
});

test('while the helper is down, a video plays a way that needs no helper', async () => {
  // Encrypted 4K HDR plays through the helper (AVPlay); the clear SDR offer (replays, Nov 2026) needs none.
  const offer = (id, channel, opts) => (opts && opts.cbcs === false ? Promise.resolve({ url: 'https://cdn/' + id + '/' + (channel || 'main') + '.m3u8' })
    : premiumOffer(id, channel, opts));
  const app = await premiumHdr({ play: offer, launcher: { ...updateLauncher(() => {}), ready() {} },
    ensure: () => Promise.reject(new Error('helper down')), helperDown: () => true });
  await play(app, 'Race');
  await app.advance(3000);
  assert.equal(app.screen(), 'player');
  const way = app.player.current && app.player.current.capsPath;
  assert.ok(way && !app.context.Ways.get(way).helper, 'plays ' + way);
  assert.ok(app.player.loads.every((l) => !/hdr\.m3u8$/.test(l.url)), 'the helper\'s way is not tried');
  assert.ok(!(app.context.Caps.report().paths['avplay:hdr'] || {}).failed, 'nothing held against it on this TV');
});

test('failed starts the shell kept go into the diagnostics log once, then are acknowledged', async () => {
  const notes = [];
  const diag = { note: (kind, data, level) => notes.push([kind, data.version, data.reason, level]), provide() {}, provideAsync() {},
    trail() {}, playing() {}, stream: () => null, recording: () => true };
  const launcherInfo = { state: { events: [{ id: 4, at: 1, version: '1.2.0', reason: 'page: start timeout' }, { id: 5, at: 2, version: '1.2.0', reason: 'page: script error' }] } };
  const app = await boot({ launcher: updateLauncher(() => {}), diag, launcherInfo });
  await app.advance(100);
  assert.deepEqual(notes, [['launcher.failed-start', '1.2.0', 'page: start timeout', 'warn'], ['launcher.failed-start', '1.2.0', 'page: script error', 'warn']]);
  assert.ok(app.requests.some((u) => /\/launcher\/ack\?through=5$/.test(u)));
  const quiet = await boot({ launcher: updateLauncher(() => {}), launcherInfo });
  await quiet.advance(100);
  assert.ok(!quiet.requests.some((u) => /launcher\/(info|ack)/.test(u)), 'without a diagnostics log they stay with the shell');
});

test('an update applies with a full app restart where the shell offers one', async () => {
  let relaunches = 0, restarts = 0;
  const app = await boot({ launcher: { ...updateLauncher(() => restarts++), relaunch() { relaunches++; } },
    launcherResult: { downloaded: '1.1.0', releases: [{ version: '1.1.0' }] } });
  await app.advance(700);
  assert.equal(relaunches, 1); assert.equal(restarts, 0);
});

test('whether the full restart works is learned per TV: a late return means it did not, and reloads are used', async () => {
  let relaunches = 0, restarts = 0;
  const launcher = () => ({ ...updateLauncher(() => restarts++), relaunch() { relaunches++; } });
  const first = await boot({ launcher: launcher(), launcherResult: { downloaded: '1.1.0', releases: [{ version: '1.1.0' }] } });
  await first.advance(700);
  assert.equal(relaunches, 1); assert.ok(JSON.parse(first.store['f1tv.relaunch']).pending);
  // The app came back only five minutes later (the viewer reopened it): the restart doesn't work on this TV.
  first.store['f1tv.relaunch'] = JSON.stringify({ pending: NOW - 300000 });
  const second = await boot({ launcher: launcher(), store: first.store, launcherResult: { downloaded: '1.2.0', releases: [{ version: '1.2.0' }] } });
  assert.deepEqual(JSON.parse(second.store['f1tv.relaunch']), { failed: true });
  await second.advance(700);
  assert.equal(relaunches, 1); assert.equal(restarts, 1, 'a page reload instead');
  // Back within a minute: it works.
  const store = { 'f1tv.relaunch': JSON.stringify({ pending: NOW - 10000 }) };
  const quick = await boot({ launcher: launcher(), store });
  assert.deepEqual(JSON.parse(quick.store['f1tv.relaunch']), { ok: true });
});

test('the diagnostics log keeps a failed feed switch with its details, but no URL query or DRM data', async () => {
  const app = await boot({ realDiag: true });
  await play(app, 'Race');
  app.player.pos = 3000;
  app.net.play = (id, ch) => Promise.resolve({ url: 'https://cdn/' + id + '/' + ch + '/master.m3u8?token=URLSECRET',
    streamType: 'SDR_HD_DASHWV', licenseUrl: 'https://lic.example/la?auth=LASECRET',
    licenseHeaders: { ascendontoken: 'HDRSECRET', customdata: 'DRMSECRET' } });
  app.player.hold = deferred();
  await app.press('CH_DOWN');
  app.player.hold.reject(new Error('Load failed for https://cdn/101/1033/master.m3u8?token=URLSECRET'));
  app.player.hold = null;
  await app.advance(1500);
  const stored = app.context.localStorage.getItem('f1tv.diag');
  const log = JSON.parse(stored);
  const failed = log.find((e) => e.k === 'play.failed');
  assert.ok(failed, log.map((e) => e.k).join(' '));
  assert.match(failed.d.error.message, /^Load failed for https:\/\/cdn\/…\/master\.m3u8$/);
  assert.equal(failed.d.switching, true);
  assert.equal(failed.d.stream.streamType, 'SDR_HD_DASHWV');
  assert.equal(failed.d.stream.drm, 'cbcs');
  assert.equal(String(failed.d.stream.channelId), '1033');
  assert.ok(failed.trail.some((t) => t.k === 'play.request'));
  assert.ok(failed.trail.some((t) => t.k === 'play.offer' && t.d.streamType === 'SDR_HD_DASHWV'));
  assert.equal(failed.s.app.screen, 'player');
  assert.equal(failed.s.account.tier, 'PRO');
  assert.doesNotMatch(stored, /URLSECRET|LASECRET|HDRSECRET|DRMSECRET|TOKEN|ENT\b/);
});

test('the one-time diagnostics question: Yes has the focus, No and BACK say no, Read more shows app/PRIVACY.md; asked once', async () => {
  const buttons = (app) => app.$('dialog-actions').children.map((row) => row.children.map((b) => b.textContent + (b.classList.contains('focused') ? '*' : '')));
  for (const keys of [['RIGHT', 'ENTER'], ['BACK']]) {
    const no = await boot({ uploads: true });
    await no.advance(4500);
    await no.press(...keys);
    assert.equal(no.context.Settings.get('diagnostics'), 'off', keys.join(' '));
    assert.ok(no.$('dialog').classList.contains('hidden'));
  }
  const app = await boot({ uploads: true });
  await app.advance(4500);
  assert.equal(app.$('dialog-title').textContent, 'Help improve this app?');
  assert.match(app.$('dialog-text').textContent, /developer\.\nThe data will only be stored and handled in the EU\/EEA\.$/);
  assert.deepEqual(buttons(app), [['Yes*', 'No'], ['Read more']]);
  // Read more: the Markdown file as text (no Markdown syntax or comments left), then back to the question.
  await app.press('DOWN', 'ENTER');
  const md = readFileSync('app/PRIVACY.md', 'utf8');
  assert.equal(app.$('dialog-title').textContent, md.match(/^# (.+)$/m)[1]);
  const doc = app.$('dialog-text');
  assert.ok(doc.classList.contains('doc'));
  for (const h of md.match(/^#{2,6} .+$/gm)) assert.ok(doc.textContent.includes(h.replace(/^#+ /, '')), h);
  assert.doesNotMatch(doc.textContent, /\*\*|\]\(|<!--|^#/m);
  assert.deepEqual(buttons(app), [['Back*']]);
  await app.press('BACK');
  assert.equal(app.$('dialog-title').textContent, 'Help improve this app?');
  assert.deepEqual(buttons(app), [['Yes*', 'No'], ['Read more']]);
  assert.equal(app.context.Settings.get('diagnostics'), 'off', 'reading is no answer');
  await app.press('ENTER');
  assert.equal(app.context.Settings.get('diagnostics'), 'basic');
  assert.equal(app.context.DiagUpload.enabled(), true);
  const again = await boot({ uploads: true, store: app.store });
  await again.advance(10000);
  assert.ok(again.$('dialog').classList.contains('hidden'));
});

test('a build without a diagnostics server never asks, has no Diagnostics rows and sends nothing, even after a yes', async () => {
  const app = await boot({ uploads: true, noServer: true, settings: { diagnostics: 'basic', diagnosticsAsked: true } });
  await app.advance(10000);
  assert.ok(app.$('dialog').classList.contains('hidden'));
  assert.equal(app.context.DiagUpload.enabled(), false);
  app.context.DiagUpload.jsError('uncaught_error', null, null);
  await app.advance(120000);
  assert.deepEqual(app.uploads, []);
  await app.press('UP');
  await app.moveTo(/^Nicholas$/, ['RIGHT']);
  await app.press('ENTER');
  const rows = app.$('list-inner').querySelectorAll('.list-row').map((r) => r.textContent);
  assert.ok(rows.some((r) => /^Playback on this TV/.test(r)), rows.join(' | '));
  assert.ok(!rows.some((r) => /diagnostics/i.test(r)), rows.join(' | '));
  const fresh = await boot({ uploads: true, noServer: true });
  await fresh.advance(10000);
  assert.ok(fresh.$('dialog').classList.contains('hidden'), 'no question');
  assert.equal(fresh.context.Settings.get('diagnosticsAsked'), false);
});

test('diagnostics uploads: a played video is one attempt with its outcome and summary, without titles, ids or URLs', async () => {
  const batches = [];
  const app = await boot({ uploads: true, settings: { diagnostics: 'basic', diagnosticsAsked: true },
    uploadAnswer: (url, init) => {
      const body = JSON.parse(init.body);
      batches.push(body);
      return { status: 200, body: { stored: body.events.length, duplicates: 0, dropped: 0 } };
    } });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(3000);
  await app.press('CH_DOWN');
  await app.advance(3000);
  await app.stop();
  await app.advance(120000);
  const events = batches.flatMap((b) => b.events);
  const names = events.map((e) => e.name);
  assert.ok(names.includes('app.started'), names.join(' '));
  assert.ok(names.includes('account.status'));
  const outcome = events.find((e) => e.name === 'playback.attempt_outcome');
  assert.equal(outcome.fields.outcome, 'playing');
  assert.equal(outcome.fields.requested_layout, 'off');
  assert.equal(outcome.fields.tier, 'pro');
  const summary = events.find((e) => e.name === 'playback.summary');
  assert.equal(summary.fields.stream_switch_count, 1);
  assert.equal(summary.playback_attempt_id, outcome.playback_attempt_id);
  assert.equal(names.filter((n) => n === 'playback.attempt_outcome').length, 1, 'the feed switch is no new attempt');
  const text = JSON.stringify(batches);
  assert.doesNotMatch(text, /cdn\/|Race|INTERNATIONAL|TOKEN|"contentId"/);
  // The content id (101) in no value; random ids (UUIDs) may contain the digits.
  const strings = [];
  (function walk(v) { if (v && typeof v === 'object') Object.values(v).forEach(walk); else if (typeof v === 'string') strings.push(v); })(batches);
  assert.ok(!strings.some((v) => !/^[0-9a-f-]{36}$/.test(v) && /101/.test(v)), 'no content id');
});

test('the sign-in screen has no Diagnostics button, with diagnostics on or off', async () => {
  for (const diagnostics of ['basic', 'off']) {
    const app = await boot({ signedOut: true, uploads: true, settings: { diagnostics, diagnosticsAsked: true } });
    assert.equal(app.screen(), 'login');
    assert.doesNotMatch(app.$('login-actions').textContent, /Diagnostics/);
  }
});

test('an unreachable diagnostics server changes nothing for the viewer', async () => {
  const app = await boot({ uploads: true, settings: { diagnostics: 'basic', diagnosticsAsked: true } });
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(600000);
  assert.equal(app.screen(), 'player');
  assert.ok(app.uploads.length >= 1);
  assert.doesNotMatch(app.toast() || '', /diagnostic|server/i);
});

/* ---------------------------------------------------------------- the app hidden (another app, the TV's standby) */

async function awayApp() {
  const app = await boot({ capsRouting: true });
  app.player.kind = 'avplay';
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(3000);   // it plays: the way counts a good start
  app.player.progress = false;
  const hide = (h) => { app.context.document.hidden = h; app.context.document.listeners.visibilitychange.forEach((fn) => fn()); };
  const way = app.player.current.capsPath;
  return { app, hide, way, failed: () => (app.context.Caps.report().paths[way] || {}).failed || 0 };
}

test('another app in front pauses what plays (its sound went on behind it); back soon, it plays on', async () => {
  const { app, hide } = await awayApp();
  const loads = app.player.loads.length;
  hide(true);
  assert.equal(app.player.paused, true);
  await app.advance(60000);
  hide(false);
  await app.advance(200);
  assert.equal(app.player.paused, false);
  assert.equal(app.player.loads.length, loads, 'nothing loaded again');
});

test('away a long time (the TV switched itself off), the feed loads again at its moment, not counted as a failure', async () => {
  const { app, hide, way, failed } = await awayApp();
  const loads = app.player.loads.length, before = failed();
  app.player.pos = 2500;
  hide(true);
  await app.advance(2 * 3600 * 1000);
  hide(false);
  await app.advance(500);
  assert.equal(app.player.loads.length, loads + 1, 'loaded again');
  assert.equal(Math.round(app.player.loads.at(-1).start), 2500);
  assert.equal(app.player.current.capsPath, way, 'the same way of playing');
  assert.equal(app.player.paused, false);
  assert.equal(failed(), before);
});

test('paused by the viewer and away a long time: still paused when back, loaded again when it plays', async () => {
  const { app, hide } = await awayApp();
  await app.press('PAUSE');
  const loads = app.player.loads.length;
  app.player.pos = 2600;
  hide(true);
  await app.advance(3600 * 1000);
  hide(false);
  await app.advance(500);
  assert.equal(app.player.paused, true);
  assert.equal(app.player.loads.length, loads);
  await app.press('PLAY');
  await app.advance(500);
  assert.equal(app.player.loads.length, loads + 1);
  assert.equal(Math.round(app.player.loads.at(-1).start), 2600);
});

test('an error just after the app is back is not held against the way: the same way once more', async () => {
  const { app, hide, way, failed } = await awayApp();
  const loads = app.player.loads.length, before = failed();
  hide(true);
  await app.advance(5 * 60000);
  hide(false);
  await app.advance(1000);
  app.player.listeners.error('Player error: PLAYER_ERROR_NOT_SUPPORTED_FORMAT', { code: 'UNSUPPORTED', platform: 'PLAYER_ERROR_NOT_SUPPORTED_FORMAT' });
  await app.advance(1000);
  assert.ok(app.player.loads.length > loads, 'tried again');
  assert.equal(app.player.current.capsPath, way);
  assert.equal(failed(), before, 'not counted on the TV');
});

test('a feed switch that finishes while the app is hidden stays paused, and plays when the app is back', async () => {
  const { app, hide } = await awayApp();
  app.player.hold = deferred();
  await app.press('CH_DOWN');
  await app.advance(300);
  const held = app.player.hold;
  hide(true);
  app.player.hold = null;
  held.resolve();
  await app.advance(500);
  assert.equal(app.player.paused, true, 'not playing behind the other app');
  hide(false);
  await app.advance(300);
  assert.equal(app.player.paused, false);
});

test('away a long time from a live stream behind live: back at its moment, not at LIVE; at LIVE: LIVE', async () => {
  for (const [pos, atLive] of [[2000, false], [4598, true]]) {
    const app = await boot({ capsRouting: true });
    await playLive(app, 'avplay');
    app.player.progress = true;
    await app.advance(3000);
    app.player.progress = false;
    app.player.pos = pos;
    const hide = (h) => { app.context.document.hidden = h; app.context.document.listeners.visibilitychange.forEach((fn) => fn()); };
    const loads = app.player.loads.length;
    hide(true);
    await app.advance(3600 * 1000);
    hide(false);
    await app.advance(800);
    assert.equal(app.player.loads.length, loads + 1, 'loaded again');
    // (a live load's moment is its delay behind live: 2600 s behind + the hour away)
    const delay = app.player.current.startDelay || 0;
    if (atLive) assert.ok(!(delay > 0), 'at LIVE: ' + delay);
    else assert.ok(Math.abs(delay - 6200) < 60, 'its moment, not LIVE: ' + delay);
  }
});

test('the leeway after coming back is for the video that was away only', async () => {
  const { app, hide, failed } = await awayApp();
  hide(true);
  await app.advance(60000);
  hide(false);
  await app.advance(500);
  await app.press('BACK');
  await app.advance(500);
  if (app.screen() === 'feeds') await app.press('BACK');
  await app.advance(500);
  await play(app, 'Race');
  app.player.progress = true;
  await app.advance(3000);
  const before = failed();
  app.player.listeners.error('Player error: PLAYER_ERROR_NOT_SUPPORTED_FORMAT', { code: 'UNSUPPORTED', platform: 'PLAYER_ERROR_NOT_SUPPORTED_FORMAT' });
  await app.advance(1000);
  assert.ok(failed() > before, 'another video\'s failure counts as usual');
});

test('a sound change in a clear 4K HDR multiview asks the new sound feed\'s full offer, not the video-only player_tm one', async () => {
  const offers = [];
  const tmClear = (id, channel) => ({ url: 'https://tm/' + id + '/' + (channel || 'main') + '/hdr.m3u8', hdr: true, streamType: 'HDR_UHD_CMAF', licenseUrl: '', fromTm: true });
  const app = await premiumHdr({ play: (id, channel, opts) => { offers.push([channel, !!(opts && opts.hdrOnly)]); return clearHdrOffer(id, channel); }, tmClear });
  const grid = await playingBig2(app);
  assert.ok(grid.streams.some((x) => x.fromTm), 'the other feeds from the player_tm answer');
  offers.length = 0;
  await app.press('UP');
  await app.moveTo(/^Sound from/, ['UP', 'DOWN']);
  await app.press('RIGHT');
  await app.advance(7000);
  const g = app.player.current.grid;
  assert.equal(g.audio, grid.slots[1]);
  assert.ok(offers.some((o) => o[1] === false), 'the new sound feed\'s full offer: ' + JSON.stringify(offers));
  assert.ok(!g.streams[g.slots.indexOf(g.audio)].fromTm, 'its own offer leads');
});


test('a clear 4K HDR multiview whose start with 5.1 fails tries the same multiview in stereo (and AVPlay learns it)', async () => {
  const app = await premiumHdr({ play: clearHdrOffer });
  app.player.kind = 'avplay';
  app.player.surround = 2;
  await play(app, 'Race');
  await app.advance(1000);
  app.player.hold = deferred();
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  const first = app.player.current;
  assert.ok(first.grid && !first.hdrEncrypted && first.surround === 2, 'started with the 5.1: ' + JSON.stringify({ grid: !!first.grid, hdr: first.hdr, enc: first.hdrEncrypted, surround: first.surround, no: first.noSurround, path: first.capsPath }));
  app.player.hold.reject(new Error('Could not open stream: PLAYER_ERROR_INVALID_PARAMETER'));
  app.player.hold = null;
  await app.advance(3000);
  const again = app.player.current;
  assert.ok(again.grid && again !== first, 'the multiview again');
  assert.ok(again.noSurround && again.surround === 0, 'in stereo');
  assert.equal(app.context.Caps.report().paths['avplay:ac3'].failed, 1);
});

/** Caps with AVPlay's grid ruled out (two failures in a row): clear multiviews play on Shaka. */
const shakaGrids = (extra = {}) => JSON.stringify({ version: 1, firmware: 'unknown', browser: { cenc: true, cbcs: false }, appVersion: '1.0.0',
  paths: Object.assign({ 'avplay:grid': { ok: 0, failed: 2, crashed: 0, last: NOW, streak: 2, badAt: NOW } }, extra) });

test('a clear 4K HDR multiview on Shaka keeps its 5.1 though AVPlay learned not to play AC-3; a 5.1 failure there tries stereo, learning nothing', async () => {
  const avplay51 = { 'avplay:ac3': { ok: 0, failed: 2, crashed: 0, last: NOW, streak: 2, badAt: NOW } };
  const app = await premiumHdr({ play: clearHdrOffer, store: { 'f1tv.caps': shakaGrids(avplay51) } });
  app.player.surround = 2;
  await play(app, 'Race');
  await app.advance(1000);
  app.player.hold = deferred();
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  const first = app.player.current;
  assert.ok(first.grid && first.grid.player === 'shaka' && first.capsPath === 'shaka:grid', JSON.stringify(first.grid && first.grid.player));
  assert.ok(!first.noSurround && first.surround === 2, 'Shaka plays the 5.1: AVPlay\'s record says nothing about it');
  const before = JSON.stringify(app.context.Caps.report().paths['avplay:ac3']);
  app.player.hold.reject(new Error('Shaka: media decode'));
  app.player.hold = null;
  await app.advance(3000);
  const again = app.player.current;
  assert.ok(again.grid && again !== first && again.capsPath === 'shaka:grid', 'the same multiview on Shaka');
  assert.ok(again.noSurround && again.surround === 0, 'in stereo');
  assert.equal(JSON.stringify(app.context.Caps.report().paths['avplay:ac3']), before, 'AVPlay\'s 5.1 record untouched');
  assert.ok(!(app.context.Caps.report().paths['shaka:grid'] || {}).failed, 'the grid not blamed for the 5.1');
});

test('a clear 4K HDR multiview playing 5.1 on Shaka doesn\'t count as AVPlay\'s 5.1 working', async () => {
  const avplay51 = { 'avplay:ac3': { ok: 0, failed: 1, crashed: 0, last: NOW, streak: 1, badAt: NOW } };
  const app = await premiumHdr({ play: clearHdrOffer, store: { 'f1tv.caps': shakaGrids(avplay51) } });
  app.player.surround = 2;
  app.player.channels = 6;
  await play(app, 'Race');
  await app.advance(1000);
  await app.press('UP');
  await app.pick(/^Multiview/, ['UP']);
  await app.pick(/^Big \+ 2$/, ['RIGHT']);
  await app.pick(/^Show multiview/, ['DOWN']);
  await app.advance(3000);
  assert.equal(app.player.current.capsPath, 'shaka:grid');
  app.player.progress = true;
  await app.advance(3000);
  assert.equal(app.context.Caps.report().paths['avplay:ac3'].streak, 1, 'still one failure on AVPlay');
});

// ---------- the top bar, seek bar markers, the paused pill (NRK-style pass) ----------

test('gliding along the top bar opens each tab once the presses stop, with the focus kept in the bar', async () => {
  const app = await boot();
  await app.press('UP');
  assert.equal(app.focused(), 'Home');
  await app.press('RIGHT');                          // Schedule, highlighted
  assert.equal(app.screen(), 'browse', 'switched before the presses stopped');
  await app.advance(150);                            // 200 ms after the press
  assert.equal(app.screen(), 'browse', 'switched before 220 ms');
  await app.advance(50);
  assert.equal(app.screen(), 'list');
  assert.equal(app.$('list-title').textContent, 'Schedule');
  assert.equal(app.focused(), 'Schedule');
  assert.ok(!app.$('topbar').classList.contains('hidden'), 'no top bar on Schedule');
  // Quick presses skip the tabs between: Standings is never loaded on the way to Archive.
  let standings = 0;
  const loadStandings = app.net.standings;
  app.net.standings = () => { standings++; return loadStandings(); };
  await app.press('RIGHT', 'RIGHT');
  await app.advance(250);
  assert.equal(standings, 0);
  assert.equal(app.screen(), 'browse');
  assert.match(app.$('rails').textContent, /2025 Season/);
  assert.equal(app.focused(), 'Archive');
  await app.press('DOWN');
  assert.match(app.focused(), /^2025 Season/);
  await app.press('BACK');
  assert.equal(app.focused(), 'Archive');
  await app.press('BACK');
  assert.equal(app.screen(), 'browse');
  assert.match(app.$('rails').textContent, /Latest/);
  assert.equal(app.exits.length, 0);
});

test('a tab that finishes loading after the viewer glided past it never pulls the focus back', async () => {
  const app = await boot();
  const held = {}, page = app.net.page;
  app.net.page = (uri) => {
    if (uri !== '/season' && uri !== '/archive') return page(uri);
    const d = deferred();
    held[uri] = () => page(uri).then(d.resolve, d.reject);
    return d.promise;
  };
  const bar = () => app.$('topnav').children.map((e) => e.textContent);
  const at = () => bar().indexOf(app.focused());
  await app.press('UP');
  const seen = [at()];
  await app.press('RIGHT');
  await app.advance(250);                            // Schedule opens, its calendar still loading
  assert.equal(app.screen(), 'list');
  assert.ok(held['/season'], 'the calendar was asked for');
  await app.press('RIGHT');                          // Standings highlighted, not open yet
  seen.push(at());
  held['/season']();                                 // Schedule's calendar arrives now
  await app.advance(10);
  assert.equal(app.focused(), 'Standings', 'the calendar pulled the focus back');
  assert.equal(app.$('list-title').textContent, 'Schedule');
  seen.push(at());
  await app.press('RIGHT');                          // Archive
  await app.advance(250);
  assert.equal(app.screen(), 'browse');
  assert.equal(app.focused(), 'Archive');
  await app.press('RIGHT');                          // the account, while Archive's page loads
  seen.push(at());
  held['/archive']();
  await app.advance(10);
  assert.match(app.$('rails').textContent, /2025 Season/);
  assert.equal(app.focused(), 'Nicholas', 'Archive\'s page pulled the focus back');
  seen.push(at());
  await app.advance(250);
  assert.equal(app.$('list-title').textContent, 'Nicholas');
  assert.equal(app.focused(), 'Nicholas');
  seen.push(at());
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1], 'the focus went back: ' + seen.join(' '));
  await app.press('DOWN');
  assert.ok(!app.$('topnav').children.some((e) => e.classList.contains('focused')), 'DOWN goes into the account list');
});

test('a tab highlighted while the last one loads still opens when that one arrives first', async () => {
  const app = await boot();
  let release, page = app.net.page;
  app.net.page = (uri) => {
    if (uri !== '/season') return page(uri);
    const d = deferred();
    release = () => page(uri).then(d.resolve, d.reject);
    return d.promise;
  };
  await app.press('UP');
  await app.press('RIGHT');
  await app.advance(250);                            // Schedule opens, its calendar still loading
  await app.press('RIGHT');                          // Standings highlighted
  await app.advance(100);
  release();                                         // the calendar arrives before Standings opens
  await app.advance(10);
  assert.equal(app.$('list-title').textContent, 'Schedule');
  await app.advance(250);
  assert.equal(app.$('list-title').textContent, 'Standings', 'the calendar cancelled the switch to Standings');
  assert.equal(app.focused(), 'Standings');
});

test('Home\'s showcase shows F1\'s description and length, but no description that repeats the title or could spoil', async () => {
  const pages = { '/home': [rail('Latest', [
    tileItem(101, 'Race', 'REPLAY', { longDescription: 'Verstappen wins the title in Abu Dhabi', uiDuration: '02:05:00' }),
    tileItem(103, 'Practice 2', 'REPLAY', { longDescription: 'Practice 2', shortDescription: ' practice 2 ' }),
    tileItem(106, 'Practice 1', 'LIVE', { longDescription: 'First practice in Mexico City' })])] };
  for (const spoilerFree of [false, true]) {
    const app = await boot({ pages, settings: { spoilerFree } });
    const desc = () => (app.$('browse-hero-desc').classList.contains('hidden') ? '' : app.$('browse-hero-desc').textContent);
    assert.match(app.focused(), /^Race/);
    assert.equal(app.$('browse-hero-sub').textContent, 'Abu Dhabi Grand Prix · REPLAY · 02:05:00');
    assert.equal(desc(), spoilerFree ? '' : 'Verstappen wins the title in Abu Dhabi', 'spoiler-free mode hides a replay\'s words');
    await app.press('RIGHT');
    assert.equal(desc(), '', 'a description that only repeats the title');
    await app.press('RIGHT');
    assert.equal(desc(), 'First practice in Mexico City', 'live is safe');
  }
});

test('DOWN from a tab reached by gliding goes to the row the list would focus; the weekend below has no top bar', async () => {
  const app = await boot();
  await app.press('UP', 'RIGHT');
  await app.advance(200);
  assert.equal(app.focused(), 'Schedule');
  await app.press('DOWN');
  assert.match(app.focused(), /^Round 20Mexico/);
  // The card beside the list follows the focus.
  assert.equal(app.$('list-side').querySelector('side-title').textContent, 'Mexico');
  await app.press('UP');
  assert.equal(app.$('list-side').querySelector('side-title').textContent, 'United States');
  await app.press('UP');
  assert.equal(app.focused(), 'Schedule', 'UP from the first row goes to the top bar');
  await app.press('DOWN', 'DOWN', 'ENTER');
  assert.equal(app.$('list-title').textContent, 'Mexico');
  assert.ok(app.$('topbar').classList.contains('hidden'), 'the top bar shows on a weekend');
  await app.press('BACK');
  assert.ok(!app.$('topbar').classList.contains('hidden'));
  assert.match(app.focused(), /^Round 20Mexico/);
});

test('gliding past Sign in does not open the sign-in screen; OK does', async () => {
  const app = await boot({ signedOut: true });
  await app.press('ENTER');            // Browse without signing in
  await app.advance(300);
  await app.press('UP');
  await app.moveTo(/^Sign in$/, ['RIGHT']);
  await app.advance(300);
  assert.equal(app.screen(), 'browse');
  await app.press('ENTER');
  assert.equal(app.screen(), 'login');
});

const RACE_MARKERS = { starts: [{ t: RACE_START * 1000, label: 'Lights Out' }],
  events: [{ kind: 'sc', label: 'Safety car', from: RACE_START * 1000 + 600000, to: RACE_START * 1000 + 900000 },
    { kind: 'red', label: 'Red flag', from: RACE_START * 1000 + 1200000, to: RACE_START * 1000 + 1201000 }] };

test('the seek bar marks lights out and flags as the setting says: all events, starts only, or nothing', async () => {
  const app = await boot();
  app.timing.state = raceTiming;
  await play(app, 'Race');
  app.timing.loaded();
  app.timing.workers.at(-1).onmessage({ data: { type: 'markers', markers: RACE_MARKERS } });
  await app.advance(600);
  // The race video starts 15 min before lights out; the marks sit on the picture's clock (the tower's lags).
  const html = () => app.$('osd-markers').innerHTML;
  assert.match(html(), /mark-start" style="left:12\.60%"/);
  assert.match(html(), /mark-sc" style="left:20\.91%;width:4\.17%"/);
  assert.match(html(), /mark-red" style="left:29\.24%;width:0\.40%"/, 'a short red flag keeps a visible width');
  app.context.Settings.set('timelineMarkers', 'starts');
  await app.advance(600);
  assert.match(html(), /mark-start/);
  assert.doesNotMatch(html(), /mark-sc|mark-red/);
  app.context.Settings.set('timelineMarkers', 'off');
  await app.advance(600);
  assert.equal(html(), '');
});

test('paused with the bar hidden, a pill says so with the lap; playing again hides it', async () => {
  const app = await boot();
  app.timing.state = raceTiming;
  await play(app, 'Race');
  app.timing.loaded();
  app.player.pos = 1800;
  await app.advance(1000);
  await app.press('ENTER');            // pause: the bar shows, the pill not
  assert.equal(app.player.paused, true);
  assert.ok(app.$('paused-pill').classList.contains('hidden'));
  await app.advance(5000);             // the bar hides
  assert.ok(!app.$('paused-pill').classList.contains('hidden'));
  assert.match(app.$('paused-pill').innerHTML, /Paused<\/span><span class="paused-info">Lap 10\/58</);
  await app.press('ENTER');
  assert.ok(app.$('paused-pill').classList.contains('hidden'));
});

test('the seek bar markers setting cycles all events, starts only and off, and its preview follows', async () => {
  const app = await boot();
  await app.press('UP');
  await app.pick(/^Nicholas$/, ['RIGHT']);
  await app.moveTo(/^Seek bar markers/, ['DOWN']);
  assert.match(app.focused(), /All events$/);
  const preview = () => app.$('list-side').querySelector('side-preview').innerHTML;
  assert.match(preview(), /mark-sc/);
  await app.press('ENTER');
  assert.match(app.focused(), /^Seek bar markers.*Starts only$/);
  assert.equal(app.context.Settings.get('timelineMarkers'), 'starts');
  assert.doesNotMatch(preview(), /mark-sc/);
  assert.match(preview(), /mark-start/);
  await app.press('ENTER');
  assert.match(app.focused(), /Off$/);
  assert.doesNotMatch(preview(), /osd-mark/);
  await app.press('ENTER');
  assert.equal(app.context.Settings.get('timelineMarkers'), 'all');
  // The spoiler-free preview blurs with the setting.
  await app.press('UP');
  assert.doesNotMatch(preview(), /pv-art spoiler/);
  await app.press('ENTER');
  assert.match(preview(), /pv-art spoiler/);
});

test('a race on a driver\'s page opens its weekend, and BACK returns to that race; a round F1 TV lacks says so', async () => {
  const app = await boot();
  app.net.season = () => Promise.resolve([{ round: 19, name: 'United States GP', pos: 1, points: 25, grid: 1 },
    { round: 20, name: 'Mexico City GP', pos: 3, points: 15, grid: 2 }, { round: 21, name: 'Brazil GP', pending: true, points: 0 }]);
  await app.press('UP');
  await app.pick(/^Standings$/, ['RIGHT']);
  await app.pick(/^P1.*Lando Norris/, ['DOWN']);
  await app.advance(100);
  assert.equal(app.$('list-title').textContent, 'Lando Norris');
  await app.press('ENTER');            // R21: not on the season page
  await app.advance(100);
  assert.equal(app.toast(), 'No videos for this weekend yet.');
  assert.equal(app.$('list-title').textContent, 'Lando Norris');
  await app.pick(/^R19/, ['DOWN']);
  await app.advance(100);
  assert.equal(app.$('list-title').textContent, 'United States');
  await app.press('BACK');
  await app.advance(100);
  assert.equal(app.$('list-title').textContent, 'Lando Norris');
  assert.match(app.focused(), /^R19/);
  await app.press('BACK');
  assert.equal(app.$('list-title').textContent, 'Standings');
});

test('the hidden player bar is not redrawn twice a second; it is up to date the moment it shows (Codex review)', async () => {
  const app = await boot();
  await play(app, 'Race');
  app.player.pos = 600;
  await app.advance(6000);   // the bar has hidden
  let reads = 0;
  const tracks = app.context.Player.tracks;
  app.context.Player.tracks = function () { reads++; return tracks.apply(this, arguments); };
  const before = app.$('osd-pos').textContent;
  app.player.pos = 900;
  await app.advance(5000);
  assert.equal(reads, 0, 'track lists read for a hidden bar');
  assert.equal(app.$('osd-pos').textContent, before);
  await app.press('GREEN');
  assert.notEqual(app.$('osd-pos').textContent, before, 'shown with the old time');
});
