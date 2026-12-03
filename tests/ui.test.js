const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

/** Loads app modules into one context with the given globals. */
function load(files, globals) {
  const context = vm.createContext(Object.assign({ Date, JSON, Math }, globals));
  files.forEach((f) => vm.runInContext(readFileSync('app/js/' + f, 'utf8'), context));
  return context;
}

// ---------- settings ----------

function settings(saved, { failWrites } = {}) {
  const store = { 'f1tv.settings': saved };
  const ctx = load(['settings.js'], { localStorage: {
    getItem: (k) => store[k] == null ? null : store[k],
    setItem: (k, v) => { if (failWrites) throw new Error('QuotaExceededError'); store[k] = v; }
  } });
  return { Settings: ctx.Settings, store };
}

test('settings start from the defaults', () => {
  const { Settings } = settings(null);
  assert.equal(Settings.get('timing'), true);
  assert.equal(Settings.get('audio'), 'eng');
  assert.equal(Settings.get('subtitles'), '');
  assert.equal(Settings.get('spoilerFree'), false);
  assert.equal(Settings.get('updates'), 'automatic');
  assert.equal(Settings.get('timelineMarkers'), 'all');
});

test('settings are saved and read back, including false and empty values', () => {
  const { Settings, store } = settings(null);
  Settings.set('timing', false);
  Settings.set('audio', 'nld');
  assert.deepEqual(JSON.parse(store['f1tv.settings']), { timing: false, audio: 'nld' });
  const again = settings(store['f1tv.settings']).Settings;
  assert.equal(again.get('timing'), false);
  assert.equal(again.get('audio'), 'nld');
});

test('settings survive corrupt or unwritable storage', () => {
  assert.equal(settings('{not json').Settings.get('audio'), 'eng');
  const { Settings } = settings(null, { failWrites: true });
  Settings.set('audio', 'fx');
  assert.equal(Settings.get('audio'), 'fx'); // kept for this session
});

test('update preferences migrate booleans and notify to Automatic or Off', () => {
  assert.equal(settings('{"updates":true}').Settings.get('updates'), 'automatic');
  assert.equal(settings('{"updates":false}').Settings.get('updates'), 'off');
  assert.equal(settings('{"updates":"notify"}').Settings.get('updates'), 'automatic');
  for (const mode of ['automatic', 'off']) {
    const { Settings, store } = settings(null);
    Settings.set('updates', mode);
    assert.equal(settings(store['f1tv.settings']).Settings.get('updates'), mode);
  }
});

// ---------- keys ----------

test('keys map the keyboard to the remote for trying the app in a browser', () => {
  const { Keys } = load(['keys.js'], {});
  assert.equal(Keys.normalize({ keyCode: 8 }), Keys.codes.BACK);
  assert.equal(Keys.normalize({ keyCode: 27 }), Keys.codes.BACK);
  assert.equal(Keys.normalize({ keyCode: 32 }), Keys.codes.PLAY_PAUSE);
  assert.equal(Keys.normalize({ keyCode: 10009 }), Keys.codes.BACK);
  assert.equal(Keys.normalize({ keyCode: 37 }), Keys.codes.LEFT);
});

test('keys register the media keys, skipping ones the TV model lacks', () => {
  const registered = [];
  const { Keys } = load(['keys.js'], { tizen: { tvinputdevice: { registerKey: (name) => {
    if (name === 'ColorF3Blue') throw new Error('not supported');
    registered.push(name);
  } } } });
  Keys.register();
  assert.ok(registered.includes('MediaPlayPause'));
  assert.ok(registered.includes('ChannelDown'));
  assert.ok(!registered.includes('ColorF3Blue'));
  load(['keys.js'], {}).Keys.register(); // no tizen: nothing to do
});

// ---------- focus ----------

/** Minimal DOM: elements with a class list, and document.querySelectorAll('.focused'). */
function dom() {
  const all = [];
  const el = (name) => {
    const classes = new Set();
    const e = { name, classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) } };
    all.push(e);
    return e;
  };
  const document = { querySelectorAll: (sel) => all.filter((e) => e.classList.contains(sel.slice(1))) };
  const ctx = load(['keys.js', 'focus.js'], { document });
  return { el, ctx, focused: () => all.filter((e) => e.classList.contains('focused')).map((e) => e.name) };
}

test('focus highlights exactly one element and moves within rows', () => {
  const { el, ctx, focused } = dom();
  const K = ctx.Keys.codes;
  const g = new ctx.Focus.Grid([[el('a'), el('b'), el('c')], [el('d')]]);
  g.apply();
  assert.deepEqual(focused(), ['a']);
  assert.equal(g.handle(K.RIGHT), true);
  assert.equal(g.handle(K.RIGHT), true);
  assert.deepEqual(focused(), ['c']);
  assert.equal(g.handle(K.RIGHT), false); // end of the row
  assert.deepEqual(focused(), ['c']);
});

test('focus remembers the column of each row when moving up and down', () => {
  const { el, ctx, focused } = dom();
  const K = ctx.Keys.codes;
  const g = new ctx.Focus.Grid([[el('nav1'), el('nav2')], [el('t1'), el('t2'), el('t3')]]);
  g.apply();
  g.handle(K.RIGHT);           // nav2
  g.handle(K.DOWN);            // t1
  g.handle(K.RIGHT); g.handle(K.RIGHT); // t3
  g.handle(K.UP);
  assert.deepEqual(focused(), ['nav2']);
  g.handle(K.DOWN);
  assert.deepEqual(focused(), ['t3']);
  assert.equal(g.handle(K.DOWN), false);
});

test('focus reports moves and selections with the element and its place', () => {
  const { el, ctx } = dom();
  const K = ctx.Keys.codes;
  const moves = [], picks = [];
  const g = new ctx.Focus.Grid([[el('a')], [el('b'), el('c')]], {
    onMove: (r, c, e) => moves.push([r, c, e.name]),
    onSelect: (e, r, c) => picks.push([e.name, r, c])
  });
  g.apply();
  g.handle(K.DOWN);
  g.handle(K.RIGHT);
  g.handle(K.ENTER);
  assert.deepEqual(moves, [[0, 0, 'a'], [1, 0, 'b'], [1, 1, 'c']]);
  assert.deepEqual(picks, [['c', 1, 1]]);
  assert.equal(g.current().name, 'c');
});

test('focus on an empty grid does nothing and other keys are not handled', () => {
  const { ctx } = dom();
  const K = ctx.Keys.codes;
  const g = new ctx.Focus.Grid([]);
  g.apply();
  assert.equal(g.current(), null);
  assert.equal(g.handle(K.DOWN), false);
  assert.equal(new ctx.Focus.Grid([[{ classList: { add() {}, remove() {} } }]]).handle(K.RED), false);
});

// ---------- the service launcher ----------

/** Timers in due order on a virtual clock: each runs after pending promise work, and moves the clock to its time. */
function fakeClock() {
  let now = 0, seq = 0, pumping = false;
  const timers = new Map();
  function schedule() { if (!pumping && timers.size) { pumping = true; setImmediate(pump); } }
  function pump() {
    pumping = false;
    let next = null;
    for (const entry of timers) if (!next || entry[1].due < next[1].due) next = entry;
    if (!next) return;
    timers.delete(next[0]); now = Math.max(now, next[1].due); next[1].fn(); schedule();
  }
  return { now: () => now, setTimeout(fn, ms) { const id = ++seq; timers.set(id, { fn, due: now + (ms || 0) }); schedule(); return id; },
    clearTimeout(id) { timers.delete(id); }, Date: { now: () => now },
    /** Drops what is still pending (a helper known down keeps asking in the background). */
    stop() { timers.clear(); } };
}

// Waits (real time, 3 s at most) until cond() holds, the virtual clock passes `ms`, or nothing is left to run.
const until = (p, cond, ms = 200000) => new Promise((r) => {
  const started = Date.now();
  const t = setInterval(() => { if (cond() || p.clock.now() > ms || Date.now() - started > 3000) { clearInterval(t); r(); } }, 1);
});

function proxy({ upAfter = 0, launchFails = false, upAt = null, fetch = null, launch = null, launcher = undefined, wrt = null, apps = [], appsAfter = 0, ip = null, reported = [], systeminfo = null } = {}) {
  let pings = 0;
  const launched = [], clock = fakeClock();
  // The page compiles import("wrt:service") at run time; here that import gives `wrt` (a module), or fails without it.
  const RealFunction = Function;
  function FakeFunction(...args) {
    if (args.length === 1 && /import\("wrt:service"\)/.test(args[0])) return () => (wrt ? Promise.resolve(wrt) : Promise.reject(new TypeError('no wrt:service')));
    return RealFunction(...args);
  }
  const ctx = load(['proxy.js'], {
    fetch: fetch || (async () => { pings++; if (upAt != null ? clock.now() >= upAt : pings > upAfter) return { ok: true }; throw new Error('refused'); }),
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, Date: clock.Date, Launcher: launcher, Function: FakeFunction,
    DiagUpload: { helperUnreachable: (f) => reported.push(f) },
    webapis: { network: { getIp: () => ip } },
    tizen: {
      application: { getCurrentApplication: () => ({ appInfo: { packageId: 'F1TVtizen1' } }),
        launchAppControl: (ctl, id, ok, fail) => { launched.push(id); if (launch) return launch(ok, fail); launchFails ? fail({ name: 'SecurityError', message: 'denied' }) : ok(); },
        getAppsContext: (ok) => { const answer = () => ok(apps.map((appId) => ({ appId }))); if (appsAfter) clock.setTimeout(answer, appsAfter); else answer(); } },
      ApplicationControl: function (op) { this.op = op; },
      systeminfo: systeminfo || { getPropertyValue: (k, ok, fail) => fail(new Error('no ' + k)) }
    }
  });
  return { StreamProxy: ctx.StreamProxy, launched, pings: () => pings, clock, reported };
}

test('the service is not launched when it already answers', async () => {
  const { StreamProxy, launched } = proxy();
  assert.equal(await StreamProxy.ensure(), true);
  assert.deepEqual(launched, []);
});

test('the service is launched by its id and awaited until it answers', async () => {
  const { StreamProxy, launched } = proxy({ upAfter: 3 });
  assert.equal(await StreamProxy.ensure(), true);
  assert.deepEqual(launched, ['F1TVtizen1.Helper']);
});

test('ensure gives a refusing helper 20 seconds, also when its launch was refused, then marks it down', async () => {
  // A refused launch is no answer either way (the helper may run anyway); after the wait the app plays on without it.
  const refused = proxy({ upAfter: 1e9, launchFails: true });
  await assert.rejects(refused.StreamProxy.ensure(), /did not start/);
  assert.equal(refused.StreamProxy.isDown(), true);
  refused.clock.stop();
  const never = proxy({ upAfter: 1e9 });
  await assert.rejects(never.StreamProxy.ensure(), /did not start/);
  never.clock.stop();
  assert.ok(never.clock.now() >= 20000 && never.clock.now() <= 21000, String(never.clock.now()));
});

test('a helper known down is asked briefly, comes back by itself, and asks made together share one wait', async () => {
  const p = proxy({ upAt: 40000 });
  const [a, b] = await Promise.allSettled([p.StreamProxy.ensure(), p.StreamProxy.ensure()]);
  assert.equal(a.status, 'rejected'); assert.equal(b.status, 'rejected');
  assert.equal(p.launched.length, 1, 'one launch for both');
  assert.equal(p.StreamProxy.isDown(), true);
  const before = p.clock.now();
  await assert.rejects(p.StreamProxy.ensure(), /did not start/);
  assert.ok(p.clock.now() - before <= 2500, 'a brief ask while down: ' + (p.clock.now() - before));
  // The background asks (30 s after going down, then 60 s) find it once it answers.
  await new Promise((r) => { const t = setInterval(() => { if (!p.StreamProxy.isDown() || p.clock.now() > 200000) { clearInterval(t); r(); } }, 1); });
  assert.equal(p.StreamProxy.isDown(), false);
  assert.equal(await p.StreamProxy.ensure(), true);
});

test('a helper the usual launch does not start is started the documented way (wrt:service), as 2026 TVs need', async () => {
  // The launch answers "ok" and nothing starts (reports from Tizen 10 TVs; #7 is a 2026 M80H): after 8 s, wrt:service.
  let up = false;
  const started = [];
  for (const [name, wrt] of [['Service class (Tizen 10)', { Service: function (id) { this.start = () => { started.push(id); up = true; return new Promise(() => {}); }; } }],
    ['startService (documented)', { startService: (id) => { started.push(id); up = true; return Promise.resolve(); } }]]) {
    up = false;
    const p = proxy({ wrt, fetch: async () => { if (up) return { ok: true }; throw new TypeError('Failed to fetch'); } });
    assert.equal(await p.StreamProxy.ensure(), true, name);
    assert.ok(p.clock.now() >= 8000 && p.clock.now() < 10000, name + ': after the usual launch had its 8 s: ' + p.clock.now());
    assert.equal(p.StreamProxy.isDown(), false);
    p.clock.stop();
  }
  assert.deepEqual(started, ['F1TVtizen1.Helper', 'F1TVtizen1.Helper']);
  // A helper that answers at once is never started that way.
  const quick = proxy({ wrt: { startService: () => { throw new Error('not expected'); } } });
  assert.equal(await quick.StreamProxy.ensure(), true);
  // Nor is one the TV lists as running that is just slow: that would be a second copy of it.
  const second = [];
  const slow = proxy({ apps: ['F1TVtizen1.F1TV', 'F1TVtizen1.Helper'], upAt: 15000, wrt: { startService: (id) => { second.push(id); return Promise.resolve(); } } });
  assert.equal(await slow.StreamProxy.ensure(), true);
  slow.clock.stop();
  assert.deepEqual(second, [], 'no second helper started beside the running one');
  // A launch that never calls back and a TV slow to list its apps leave the documented start past the 20 s wait: it
  // still starts, and the helper is found afterwards.
  let lateUp = false;
  const late = proxy({ launch: () => {}, appsAfter: 2900, wrt: { startService: () => { lateUp = true; return Promise.resolve(); } },
    fetch: async () => { if (lateUp) return { ok: true }; throw new TypeError('Failed to fetch'); } });
  await assert.rejects(late.StreamProxy.ensure(), /did not start/);
  await until(late, () => !late.StreamProxy.isDown(), 200000);
  late.clock.stop();
  assert.equal(lateUp, true, 'started');
  assert.equal(late.StreamProxy.isDown(), false, 'found by the background checks');
  // One that answers by itself while the documented start is still loading is not started a second time.
  let release, starts = 0, backUp = false;
  const module = { startService: () => { starts++; return Promise.resolve(); } };
  const back = proxy({ launch: () => {}, wrt: { then: (resolve) => { release = () => resolve(module); } },
    fetch: async () => { if (backUp) return { ok: true }; throw new TypeError('Failed to fetch'); } });
  await assert.rejects(back.StreamProxy.ensure(), /did not start/);
  backUp = true;
  assert.equal(await back.StreamProxy.ensure(), true);
  release();
  await new Promise(setImmediate);
  back.clock.stop();
  assert.equal(starts, 0, 'no copy started beside the helper that came back');
});

test('a helper that never answers is diagnosed: what each start said, how 127.0.0.1 failed, its own address, its process', async () => {
  const p = proxy({ upAfter: 1e9, launchFails: true, ip: '192.168.1.5', apps: ['F1TVtizen1.F1TV'] });
  await assert.rejects(p.StreamProxy.ensure(), /did not start/);
  await new Promise((r) => { const t = setInterval(() => { if (p.reported.length || p.clock.now() > 60000) { clearInterval(t); r(); } }, 1); });
  p.clock.stop();
  assert.equal(p.reported.length, 1);
  const d = p.reported[0];
  assert.equal(d.launch, 'refused');
  assert.equal(d.launch_error, 'SecurityError');
  assert.equal(d.wrt_service, 'no_api', 'no wrt:service on this engine');
  assert.equal(d.loopback, 'refused');
  assert.equal(d.lan, 'refused');
  assert.equal(d.running, 'no');
  assert.ok(d.waited_ms >= 20000);
  assert.deepEqual(JSON.parse(JSON.stringify(p.StreamProxy.diagnosis())), JSON.parse(JSON.stringify(d)));
});

test('the diagnosis reports a documented start that never settled as pending, and finds a wired TV\'s address after a Wi-Fi error', async () => {
  const fetched = [];
  const p = proxy({ launch: () => {}, wrt: { Service: function () { this.start = () => new Promise(() => {}); } }, apps: ['F1TVtizen1.F1TV'],
    systeminfo: { getPropertyValue: (k, ok, fail) => (k === 'WIFI_NETWORK' ? fail(new Error('no wifi')) : ok({ ipAddress: '10.1.2.3' })) },
    fetch: async (url) => { fetched.push(url); throw new TypeError('Failed to fetch'); } });
  await assert.rejects(p.StreamProxy.ensure(), /did not start/);
  await until(p, () => p.reported.length);
  p.clock.stop();
  assert.equal(p.reported[0].launch, 'no_answer');
  assert.equal(p.reported[0].wrt_service, 'pending');
  assert.equal(p.reported[0].running, 'unknown', 'a helper wrt:service started is not in the TV\'s app list: "not listed" proves nothing');
  assert.ok(fetched.includes('http://10.1.2.3:18768/ping'), 'the wired address asked');
});

test('a diagnosis that finishes after the helper came back is not reported', async () => {
  // Down for the whole ask; the diagnosis' probe of the TV's own address takes its time, and meanwhile the helper answers.
  let up = false;
  const p = proxy({ ip: '10.0.0.47', fetch: (url) => {
    if (/:18768\//.test(url)) return new Promise(() => {});
    return up ? Promise.resolve({ ok: true, text: async () => '{"ok":true}' }) : Promise.reject(new TypeError('Failed to fetch'));
  } });
  await assert.rejects(p.StreamProxy.ensure(), /did not start/);
  up = true;
  assert.equal(await p.StreamProxy.ensure(), true, 'answers now');
  await until(p, () => false, p.clock.now() + 15000);
  p.clock.stop();
  assert.deepEqual(p.reported, []);
  assert.equal(p.StreamProxy.diagnosis(), null);
});

test('a slow helper start (6 s) is waited for, not given up after twenty quick refusals', async () => {
  const slow = proxy({ upAt: 6000 });
  assert.equal(await slow.StreamProxy.ensure(), true);
  assert.ok(slow.clock.now() >= 6000 && slow.clock.now() < 7000);
});

test('a helper that accepts connections but never answers, or a launch that never calls back, end within the budget', async () => {
  const wedged = proxy({ fetch: () => new Promise(() => {}) });
  await assert.rejects(wedged.StreamProxy.ensure(), /did not start/);
  wedged.clock.stop();
  assert.ok(wedged.clock.now() >= 20000 && wedged.clock.now() <= 29000, String(wedged.clock.now()));
  // Headers arrive, the body never does: the whole exchange has the deadline.
  const stalled = proxy({ launcher: { version: '1.0.0' }, fetch: async () => ({ ok: true, json: () => new Promise(() => {}) }) });
  await assert.rejects(stalled.StreamProxy.ensure(), /did not start/);
  stalled.clock.stop();
  assert.ok(stalled.clock.now() <= 29000, String(stalled.clock.now()));
  const silent = proxy({ upAt: 12000, launch: () => {} });
  assert.equal(await silent.StreamProxy.ensure(), true);
  assert.deepEqual(silent.launched, ['F1TVtizen1.Helper']);
});

test('manifest URLs carry the stream, the time shift in whole seconds and the languages', () => {
  const { StreamProxy } = proxy();
  const src = 'https://cdn.formula1.com/v2/pa_x/index.mpd?start=1&end=2';
  assert.equal(StreamProxy.manifest(src), 'http://127.0.0.1:18765/mpd?u=' + encodeURIComponent(src));
  assert.equal(StreamProxy.manifest(src, 59.6, { audio: 'deu', text: 'fra' }),
    'http://127.0.0.1:18765/mpd?u=' + encodeURIComponent(src) + '&shift=60&audio=deu&text=fra');
  assert.doesNotMatch(StreamProxy.manifest(src, 0, { audio: '' }), /shift|audio/);
  assert.doesNotMatch(StreamProxy.manifest(src, -5), /shift/);
});

test('the app does not replace JavaScript built-ins such as Proxy', () => {
  const builtins = ['Proxy', 'Map', 'Set', 'Promise', 'URL', 'Worker', 'Image', 'Event', 'Element', 'Node', 'Option'];
  const { readdirSync } = require('node:fs');
  for (const f of readdirSync('app/js')) {
    const globals = [...readFileSync('app/js/' + f, 'utf8').matchAll(/^(?:var|function)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]);
    for (const name of globals) assert.ok(!builtins.includes(name), f + ' defines a global ' + name);
  }
});

// ---------- stylesheet ----------

test('every class index.html uses has a rule in the stylesheet (a truncated style.css loses them)', () => {
  const html = readFileSync('app/index.html', 'utf8'), css = readFileSync('app/css/style.css', 'utf8');
  const classes = new Set();
  html.replace(/class="([^"]+)"/g, (all, list) => { list.split(/\s+/).forEach((c) => classes.add(c)); return all; });
  // State classes the app toggles; they style other elements, not themselves.
  ['hidden', 'small', 'muted'].forEach((c) => classes.delete(c));
  const missing = [...classes].filter((c) => !new RegExp('\\.' + c.replace(/-/g, '\\-') + '(?![\\w-])').test(css));
  assert.deepEqual(missing, []);
  // And the end of the file is there.
  assert.ok(/\.tower \{/.test(css) && /\.brand-logo \{/.test(css) && /\.subtitle \{/.test(css));
});
