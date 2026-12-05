const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const SOURCE = readFileSync('app/js/timing-worker.js', 'utf8');
const PATH = '2024/test-gp/Race/';
const T0 = Date.parse('2024-05-05T12:00:00.000Z');
const at = (sec) => T0 + sec * 1000;
const iso = (sec) => new Date(at(sec)).toISOString();

// One archive line: HH:MM:SS.mmm followed by the JSON patch; from a day on D.HH:MM:SS.mmm, as F1 writes it.
function line(sec, data) {
  const ms = Math.round(sec * 1000);
  const p = (n, w) => String(n).padStart(w, '0');
  const days = Math.floor(ms / 86400000);
  const ts = (days ? days + '.' : '') + p(Math.floor(ms / 3600000) % 24, 2) + ':' + p(Math.floor(ms / 60000) % 60, 2) + ':' +
    p(Math.floor(ms / 1000) % 60, 2) + '.' + p(ms % 1000, 3);
  return ts + JSON.stringify(data);
}
const stream = (...lines) => lines.join('\n') + '\n';

// feeds: { FeedName: text }. Anything else is a 404. status overrides: { FeedName: httpStatus }.
// timers: an array that collects setTimeout callbacks ({ fn, ms }) instead of dropping them.
function harness(feeds, status, path = PATH, timers, now) {
  const messages = [];
  const urls = [];
  const sockets = [];
  const self = { postMessage: (m) => messages.push(JSON.parse(JSON.stringify(m))) };
  // F1's SignalR Core endpoint: negotiate answers a token; the test drives the socket.
  class WebSocket {
    constructor(url) { this.url = url; this.sent = []; this.closed = false; sockets.push(this); }
    send(text) { this.sent.push(text); }
    close() { this.closed = true; if (this.onclose) this.onclose(); }
  }
  const fetch = async (url) => {
    urls.push(url);
    if (/\/negotiate/.test(url)) return { ok: true, status: 200, text: async () => JSON.stringify({ connectionToken: 'c1' }) };
    const m = /([A-Za-z]+)\.jsonStream$/.exec(url);
    const feed = m && m[1];
    if (status && status[feed]) return { ok: false, status: status[feed], text: async () => '' };
    if (feed && feeds[feed] != null) return { ok: true, status: 200, text: async () => feeds[feed] };
    return { ok: false, status: 404, text: async () => '' };
  };
  const context = vm.createContext({
    self, fetch, WebSocket,
    // The worker stamps live state with Date.now(); `now` puts that next to the test's data.
    Date: now ? class extends Date { static now() { return now(); } } : Date,
    setTimeout: (fn, ms) => { if (timers) timers.push({ fn, ms }); return {}; }, clearTimeout: () => {},
    setInterval: () => ({}), clearInterval: () => {}
  });
  vm.runInContext(SOURCE, context);

  const waitFor = async (pred) => {
    for (let i = 0; i < 200; i++) {
      const hit = messages.find(pred);
      if (hit) return hit;
      await new Promise((r) => setImmediate(r));
    }
    throw new Error('timed out; messages: ' + JSON.stringify(messages));
  };
  let nextId = 1;
  const api = {
    messages, urls, sockets, self,
    load: (live, start) => self.onmessage({ data: { cmd: 'load', path, token: 'tok', live: !!live, start } }),
    loaded: () => waitFor((m) => m.type === 'loaded' || m.type === 'error'),
    stop: () => self.onmessage({ data: { cmd: 'stop' } }),
    ask: (t) => {
      const id = nextId++;
      self.onmessage({ data: { cmd: 'query', id, t } });
      return messages.filter((m) => m.type === 'state' && m.id === id)[0].state;
    }
  };
  return api;
}

async function loadedWorker(feeds, path) {
  const w = harness(feeds, null, path);
  w.load();
  const res = await w.loaded();
  assert.equal(res.type, 'loaded', JSON.stringify(res));
  return w;
}

const base = () => ({
  Heartbeat: stream(line(5, { Utc: iso(5) })),
  SessionInfo: stream(line(0, { Type: 'Race', Name: 'Test Grand Prix' })),
  DriverList: stream(line(1, {
    1: { Tla: 'VER', TeamColour: '3671C6' },
    44: { Tla: 'HAM', TeamColour: '27F4D2' },
    16: { Tla: 'LEC' }
  }))
});

const row = (state, num) => state.standings.find((r) => r.num === num);

test('load posts loaded with session type, name and driver count', async () => {
  const w = harness(base());
  w.load();
  const res = await w.loaded();
  assert.deepEqual(res, { type: 'loaded', info: { type: 'Race', name: 'Test Grand Prix', drivers: 3 } });
});

test('missing archive with live false posts an error and never touches SignalR', async () => {
  const w = harness({});
  w.load(false);
  const res = await w.loaded();
  assert.equal(res.type, 'error');
  assert.match(res.message, /No timing data/);
  assert.ok(w.urls.every((u) => u.includes('.jsonStream')), w.urls.join());
});

test('a server error on a feed posts an error naming the feed', async () => {
  const w = harness(base(), { SessionInfo: 500 });
  w.load();
  const res = await w.loaded();
  assert.equal(res.type, 'error');
  assert.match(res.message, /SessionInfo: HTTP 500/);
});

test('feeds are fetched from BASE + path + Feed.jsonStream', async () => {
  const w = await loadedWorker(base());
  assert.ok(w.urls.includes('https://livetiming.formula1.com/static/' + PATH + 'Heartbeat.jsonStream'));
  assert.ok(w.urls.includes('https://livetiming.formula1.com/static/' + PATH + 'TimingData.jsonStream'));
});

test('query before anything is loaded returns null state', () => {
  const w = harness(base());
  assert.equal(w.ask(at(10)), null);
});

test('before the first timing data there are no standings and started is false', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(line(10, { Lines: { 1: { Position: '1' } } }))
  });
  const s = w.ask(at(9));
  assert.equal(s.type, 'Race');
  assert.equal(s.name, 'Test Grand Prix');
  assert.equal(s.standings, undefined);
  assert.equal(s.started, false);
  assert.equal(w.ask(at(10)).started, true);
});

test('a heartbeat fixes the UTC base: offsets map to heartbeat Utc minus its offset', async () => {
  // Heartbeat at offset 5s says it is 12:00:05, so offset 0 is 12:00:00.
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(line(20, { Lines: { 1: { Position: '1' } } }))
  });
  assert.equal(w.ask(at(20) - 1).standings, undefined);
  assert.equal(w.ask(at(20)).standings.length, 1);
});

test('buffered heartbeats with old Utc times at the start and end do not shift the UTC base', async () => {
  // Like Bahrain 2023: a burst written at one offset with Utc times minutes old, then steady heartbeats.
  const w = await loadedWorker({
    ...base(),
    Heartbeat: stream(
      line(300, { Utc: iso(-15) }), line(300, { Utc: iso(0) }), line(300, { Utc: iso(15) }),
      line(310, { Utc: iso(310) }), line(325, { Utc: iso(325) }), line(340, { Utc: iso(340) }),
      line(355, { Utc: iso(355) }), line(370, { Utc: iso(370) }), line(380, { Utc: iso(9000) })),
    TimingData: stream(line(320, { Lines: { 1: { Position: '1' } } }))
  });
  assert.equal(w.ask(at(320) - 1).standings, undefined);
  assert.equal(w.ask(at(320)).standings.length, 1);
});

test('heartbeats rewritten weeks later give way to the session clock for the UTC base', async () => {
  // Like Germany 2018: every heartbeat says 2018-08-23, a month after the race; the clock has the real time.
  const later = (sec) => new Date(at(sec) + 31 * 86400000).toISOString();
  const feeds = {
    ...base(),
    Heartbeat: stream(line(15, { Utc: later(15) }), line(3000, { Utc: later(300) })),
    ExtrapolatedClock: stream(line(1, { Utc: iso(1), Remaining: '02:00:00', Extrapolating: false }),
      line(400, { Utc: iso(400), Remaining: '01:59:59', Extrapolating: true })),
    TimingData: stream(line(320, { Lines: { 1: { Position: '1' } } }))
  };
  const w = await loadedWorker(feeds, '2024/2024-05-05_Test_Grand_Prix/2024-05-05_Race/');
  // The clock's base runs 2 s before the heartbeats' in sound archives; the tower keeps the heartbeat timeline.
  assert.equal(w.ask(at(322) - 1).standings, undefined);
  assert.equal(w.ask(at(322)).standings.length, 1);
});

test('heartbeats on the session date are kept even when the session clock disagrees', async () => {
  // Like Spain 2025 FP3: the clock is 6 minutes off, the heartbeats are right.
  const w = await loadedWorker({
    ...base(),
    ExtrapolatedClock: stream(line(1, { Utc: iso(-359), Remaining: '01:00:00', Extrapolating: false })),
    TimingData: stream(line(20, { Lines: { 1: { Position: '1' } } }))
  }, '2024/2024-05-05_Test_Grand_Prix/2024-05-05_Race/');
  assert.equal(w.ask(at(20) - 1).standings, undefined);
  assert.equal(w.ask(at(20)).standings.length, 1);
});

test('a query returns state as of that time, not later data', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(
      line(10, { Lines: { 1: { Position: '1', NumberOfLaps: 1 }, 44: { Position: '2' } } }),
      line(20, { Lines: { 1: { Position: '2', NumberOfLaps: 2 }, 44: { Position: '1' } } })),
    LapCount: stream(line(10, { CurrentLap: 1, TotalLaps: 50 }), line(20, { CurrentLap: 2 })),
    TrackStatus: stream(line(10, { Status: '1', Message: 'AllClear' }), line(20, { Status: '2', Message: 'Yellow' }))
  });
  const s = w.ask(at(15));
  assert.deepEqual(s.standings.map((r) => r.num), ['1', '44']);
  assert.equal(row(s, '1').laps, 1);
  assert.equal(s.lap, 1);
  assert.equal(s.track, '1');
});

test('standings are ordered by position and use TLA and team colour from DriverList', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(line(10, { Lines: {
      16: { Position: '3' }, 1: { Position: '1' }, 44: { Position: '2' }
    } }))
  });
  const s = w.ask(at(10));
  assert.deepEqual(s.standings.map((r) => [r.pos, r.tla]), [[1, 'VER'], [2, 'HAM'], [3, 'LEC']]);
  assert.equal(row(s, '1').colour, '#3671C6');
  assert.equal(row(s, '16').colour, '#77777d');
});

test('a later TimingData patch reorders standings', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(
      line(10, { Lines: { 1: { Position: '1' }, 44: { Position: '2' }, 16: { Position: '3' } } }),
      line(20, { Lines: { 1: { Position: '3' }, 16: { Position: '1' }, 44: { Position: '2' } } }))
  });
  assert.deepEqual(w.ask(at(10)).standings.map((r) => r.tla), ['VER', 'HAM', 'LEC']);
  assert.deepEqual(w.ask(at(20)).standings.map((r) => r.tla), ['LEC', 'HAM', 'VER']);
});

test('sector times come with their colours: overall fastest, personal best, or neither', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(
      // The full array at first, then patches by index as each sector is done.
      line(10, { Lines: { 1: { Position: '1', Sectors: [{ Value: '21.034', PersonalFastest: true }, { Value: '33.415' }, { Value: '' }] } } }),
      line(20, { Lines: { 1: { Sectors: { 2: { Value: '25.900', OverallFastest: true, PersonalFastest: true } } } } }))
  });
  assert.deepEqual(Array.from(row(w.ask(at(10)), '1').sectors), ['p21.034', '33.415', '']);
  assert.deepEqual(Array.from(row(w.ask(at(20)), '1').sectors), ['p21.034', '33.415', 'o25.900']);
});

test('drivers without a Position are left out of standings', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(line(10, { Lines: { 1: { Position: '1' }, 44: { NumberOfLaps: 0 } } }))
  });
  assert.deepEqual(w.ask(at(10)).standings.map((r) => r.num), ['1']);
});

test('gap and interval handle the leader and plain or {Value} formats', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(line(10, { Lines: {
      1: { Position: '1', GapToLeader: '', IntervalToPositionAhead: { Value: '' } },
      44: { Position: '2', GapToLeader: '+1.500', IntervalToPositionAhead: { Value: '+1.500' } },
      16: { Position: '3', GapToLeader: { Value: '+4.000' }, IntervalToPositionAhead: '+2.500' }
    } }))
  });
  const s = w.ask(at(10));
  assert.deepEqual([row(s, '1').gap, row(s, '1').interval], ['', '']);
  assert.deepEqual([row(s, '44').gap, row(s, '44').interval], ['+1.500', '+1.500']);
  assert.deepEqual([row(s, '16').gap, row(s, '16').interval], ['+4.000', '+2.500']);
});

test('gap updates merge into the existing line without wiping other fields', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(
      line(10, { Lines: { 44: { Position: '2', GapToLeader: '+1.500', BestLapTime: { Value: '1:31.000' } } } }),
      line(20, { Lines: { 44: { GapToLeader: '+2.250' } } }))
  });
  const r = row(w.ask(at(20)), '44');
  assert.equal(r.gap, '+2.250');
  assert.equal(r.best, '1:31.000');
  assert.equal(r.pos, 2);
});

test('best and last lap times are reported and update', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(
      line(10, { Lines: { 1: { Position: '1', BestLapTime: { Value: '1:30.500' }, LastLapTime: { Value: '1:31.200' } } } }),
      line(20, { Lines: { 1: { LastLapTime: { Value: '1:30.100' }, BestLapTime: { Value: '1:30.100' } } } }))
  });
  assert.deepEqual([row(w.ask(at(10)), '1').best, row(w.ask(at(10)), '1').last], ['1:30.500', '1:31.200']);
  assert.deepEqual([row(w.ask(at(20)), '1').best, row(w.ask(at(20)), '1').last], ['1:30.100', '1:30.100']);
});

test('pit flag follows InPit and PitOut and clears when both are false', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(
      line(10, { Lines: { 1: { Position: '1', InPit: false }, 44: { Position: '2' } } }),
      line(20, { Lines: { 1: { InPit: true } } }),
      line(30, { Lines: { 1: { InPit: false, PitOut: true } } }),
      line(40, { Lines: { 1: { PitOut: false } } }))
  });
  assert.equal(row(w.ask(at(10)), '1').pit, false);
  assert.equal(row(w.ask(at(20)), '1').pit, true);
  assert.equal(row(w.ask(at(30)), '1').pit, true);
  assert.equal(row(w.ask(at(40)), '1').pit, false);
  assert.equal(row(w.ask(at(40)), '44').pit, false);
});

test('Retired and Stopped mark a driver out; KnockedOut is separate', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(
      line(10, { Lines: { 1: { Position: '1' }, 44: { Position: '2' }, 16: { Position: '3' } } }),
      line(20, { Lines: { 44: { Retired: true }, 16: { Stopped: true, KnockedOut: true } } }))
  });
  const before = w.ask(at(10));
  assert.deepEqual(before.standings.map((r) => r.out), [false, false, false]);
  const s = w.ask(at(20));
  assert.equal(row(s, '1').out, false);
  assert.equal(row(s, '44').out, true);
  assert.equal(row(s, '44').knockedOut, false);
  assert.equal(row(s, '16').out, true);
  assert.equal(row(s, '16').knockedOut, true);
});

test('tyre compound, age and new-tyre come from the latest stint', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingAppData: stream(line(2, { Lines: {
      1: { GridPos: '2', Stints: { 0: { Compound: 'SOFT', New: 'true', TotalLaps: 0 } } },
      44: { Stints: { 0: { Compound: 'MEDIUM', New: 'false', TotalLaps: 4 } } }
    } })),
    TimingData: stream(line(10, { Lines: { 1: { Position: '1' }, 44: { Position: '2' } } }))
  });
  const s = w.ask(at(10));
  assert.deepEqual([row(s, '1').tyre, row(s, '1').tyreAge, row(s, '1').tyreNew], ['S', 0, true]);
  assert.deepEqual([row(s, '44').tyre, row(s, '44').tyreAge, row(s, '44').tyreNew], ['M', 4, false]);
});

test('stint updates keyed by index merge into the right stint and count stops', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingAppData: stream(
      line(2, { Lines: { 1: { Stints: { 0: { Compound: 'SOFT', New: 'true', TotalLaps: 0 } } } } }),
      line(15, { Lines: { 1: { Stints: { 0: { TotalLaps: 12 } } } } }),
      line(25, { Lines: { 1: { Stints: { 1: { Compound: 'HARD', New: 'true', TotalLaps: 0 } } } } })),
    TimingData: stream(
      line(10, { Lines: { 1: { Position: '1' } } }),
      line(20, { Lines: { 1: { Position: '1' } } }),
      line(30, { Lines: { 1: { Position: '1' } } }))
  });
  const a = row(w.ask(at(10)), '1');
  assert.deepEqual([a.tyre, a.tyreAge, a.stops], ['S', 0, 0]);
  const b = row(w.ask(at(20)), '1');
  assert.deepEqual([b.tyre, b.tyreAge, b.stops], ['S', 12, 0]);
  const c = row(w.ask(at(30)), '1');
  assert.deepEqual([c.tyre, c.tyreAge, c.stops], ['H', 0, 1]);
});

test('stint patches sent as real arrays also merge', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingAppData: stream(line(2, { Lines: { 1: { Stints: [{ Compound: 'WET', New: 'false', TotalLaps: 7 }] } } })),
    TimingData: stream(line(10, { Lines: { 1: { Position: '1' } } }))
  });
  const r = row(w.ask(at(10)), '1');
  assert.deepEqual([r.tyre, r.tyreAge, r.tyreNew], ['W', 7, false]);
});

test('NumberOfPitStops overrides the stint-derived stop count; grid comes from GridPos', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingAppData: stream(line(2, { Lines: {
      44: { GridPos: '5', Stints: { 0: { Compound: 'HARD', New: 'true', TotalLaps: 0 } } },
      1: { GridPos: '1' }
    } })),
    TimingData: stream(line(10, { Lines: { 44: { Position: '1', NumberOfPitStops: 2 }, 1: { Position: '2' } } }))
  });
  const s = w.ask(at(10));
  assert.equal(row(s, '44').stops, 2);
  assert.equal(row(s, '44').grid, 5);
  assert.equal(row(s, '1').grid, 1);
  assert.equal(row(s, '1').stops, null);
  assert.equal(row(s, '1').tyre, '');
});

test('lines from different feeds apply in time order even though feeds load one after another', async () => {
  // TimingAppData is fetched before TimingData, but its update at 25s must not appear in the 20s snapshot.
  const w = await loadedWorker({
    ...base(),
    TimingAppData: stream(
      line(2, { Lines: { 1: { Stints: { 0: { Compound: 'SOFT', New: 'true', TotalLaps: 0 } } } } }),
      line(25, { Lines: { 1: { Stints: { 1: { Compound: 'HARD', New: 'true', TotalLaps: 0 } } } } })),
    TimingData: stream(
      line(20, { Lines: { 1: { Position: '1' } } }),
      line(30, { Lines: { 1: { Position: '1' } } }))
  });
  assert.equal(row(w.ask(at(20)), '1').tyre, 'S');
  assert.equal(row(w.ask(at(30)), '1').tyre, 'H');
});

test('lap count reports current and total laps and keeps the total across partial updates', async () => {
  const w = await loadedWorker({
    ...base(),
    LapCount: stream(
      line(8, { CurrentLap: 1, TotalLaps: 57 }),
      line(40, { CurrentLap: 2 }))
  });
  assert.equal(w.ask(at(7)).lap, undefined);
  assert.deepEqual([w.ask(at(8)).lap, w.ask(at(8)).totalLaps], [1, 57]);
  assert.deepEqual([w.ask(at(41)).lap, w.ask(at(41)).totalLaps], [2, 57]);
});

test('remaining clock holds while not extrapolating and counts down while extrapolating', async () => {
  const w = await loadedWorker({
    ...base(),
    ExtrapolatedClock: stream(
      line(10, { Remaining: '00:10:00', Extrapolating: false, Utc: iso(10) }),
      line(20, { Remaining: '00:09:50', Extrapolating: true, Utc: iso(20) }),
      line(40, { Extrapolating: false }))
  });
  assert.equal(w.ask(at(9)).remaining, undefined);
  assert.equal(w.ask(at(15)).remaining, 600);
  assert.equal(w.ask(at(20)).remaining, 590);
  assert.equal(w.ask(at(30)).remaining, 580);
  assert.equal(w.ask(at(30) + 500).remaining, 580);   // rounded up
  assert.equal(w.ask(at(30) + 1000).remaining, 579);
  // Pausing freezes the clock at what it showed at 40s (570) and keeps it there.
  assert.equal(w.ask(at(40)).remaining, 570);
  assert.equal(w.ask(at(90)).remaining, 570);
});

test('remaining clock never goes below zero', async () => {
  const w = await loadedWorker({
    ...base(),
    ExtrapolatedClock: stream(line(10, { Remaining: '00:00:05', Extrapolating: true, Utc: iso(10) }))
  });
  assert.equal(w.ask(at(12)).remaining, 3);
  assert.equal(w.ask(at(100)).remaining, 0);
});

test('track status and message follow TrackStatus updates', async () => {
  const w = await loadedWorker({
    ...base(),
    TrackStatus: stream(
      line(10, { Status: '1', Message: 'AllClear' }),
      line(20, { Status: '2', Message: 'Yellow' }),
      line(30, { Status: '4', Message: 'SCDeployed' }),
      line(40, { Status: '5', Message: 'Red' }))
  });
  assert.equal(w.ask(at(9)).track, undefined);
  assert.deepEqual([w.ask(at(10)).track, w.ask(at(10)).trackMessage], ['1', 'AllClear']);
  assert.deepEqual([w.ask(at(25)).track, w.ask(at(25)).trackMessage], ['2', 'Yellow']);
  assert.deepEqual([w.ask(at(35)).track, w.ask(at(35)).trackMessage], ['4', 'SCDeployed']);
  assert.deepEqual([w.ask(at(45)).track, w.ask(at(45)).trackMessage], ['5', 'Red']);
});

test('qualifying part comes from SessionData series', async () => {
  const w = await loadedWorker({
    ...base(),
    SessionData: stream(
      line(10, { Series: { 0: { Utc: iso(10), QualifyingPart: 1 } } }),
      line(30, { Series: { 1: { Utc: iso(30), QualifyingPart: 2 } } }))
  });
  assert.equal(w.ask(at(9)).part, undefined);
  assert.equal(w.ask(at(20)).part, 1);
  assert.equal(w.ask(at(30)).part, 2);
});

test('a race has not started until its first Started status, though LapCount already says lap 1', async () => {
  // Like Bahrain 2023: lap 1 from the session's opening, lights out much later, the last lap kept after the flag.
  const w = await loadedWorker({
    ...base(),
    LapCount: stream(line(10, { CurrentLap: 1, TotalLaps: 57 }), line(200, { CurrentLap: 2 }), line(300, { CurrentLap: 57 })),
    SessionData: stream(
      line(10, { Series: [], StatusSeries: [{ Utc: iso(10), TrackStatus: 'AllClear' }] }),
      line(100, { StatusSeries: { 1: { Utc: iso(100), SessionStatus: 'Started' } } }),
      line(150, { StatusSeries: { 2: { Utc: iso(150), SessionStatus: 'Aborted' } } }),
      line(160, { StatusSeries: { 3: { Utc: iso(160), SessionStatus: 'Started' } } }),
      line(400, { StatusSeries: { 4: { Utc: iso(400), SessionStatus: 'Finished' } } }))
  });
  assert.equal(w.ask(at(50)).beforeStart, true);
  assert.equal(w.ask(at(50)).lap, 1);
  assert.equal(w.ask(at(100)).beforeStart, false);
  assert.equal(w.ask(at(155)).beforeStart, false);   // a red flag does not undo the start
  assert.deepEqual([w.ask(at(500)).beforeStart, w.ask(at(500)).lap], [false, 57]);
});

test('an archive running past a day: the race after the pause, not the rehearsal before it (Mexico 2026)', async () => {
  // F1 left a 20-minute Saturday rehearsal in the race's folder and appended the race a day later: its lines are
  // "1.01:46:26.209", and its SessionData repeats the whole status history, the rehearsal's 'Started' included.
  const DAY = 86400;
  const w = await loadedWorker({
    Heartbeat: stream(line(600, { Utc: iso(600) }), line(1200, { Utc: iso(1200) }),
      ...[0, 1, 2, 3, 4].map((k) => line(DAY + 6000 + k * 600, { Utc: iso(DAY + 6000 + k * 600) }))),
    SessionInfo: stream(line(0, { Type: 'Race', Name: 'Race' })),
    DriverList: stream(line(600, { 1: { Tla: 'VER' }, 16: { Tla: 'LEC' } }), line(DAY + 6000, { 1: { Tla: 'VER' }, 16: { Tla: 'LEC' } })),
    LapCount: stream(line(DAY + 6000, { CurrentLap: 1, TotalLaps: 71 }), line(DAY + 7000, { CurrentLap: 2 })),
    SessionData: stream(
      line(610, { StatusSeries: { 1: { Utc: iso(610), SessionStatus: 'Started' } } }),
      line(DAY + 6000, { StatusSeries: [{ Utc: iso(610), SessionStatus: 'Started' }, { Utc: iso(DAY + 6000), SessionStatus: 'Inactive' }] }),
      line(DAY + 6500, { StatusSeries: { 2: { Utc: iso(DAY + 6500), SessionStatus: 'Started' } } })),
    TimingData: stream(line(620, { Lines: {} }),
      line(DAY + 6100, { Lines: { 16: { Position: '2' }, 1: { Position: '1' } } }),
      line(DAY + 7000, { Lines: { 16: { Position: '1' }, 1: { Position: '2' } } }))
  });
  const before = w.ask(at(DAY + 6200)), after = w.ask(at(DAY + 7100));
  assert.equal(before.beforeStart, true, 'lights out is the race\'s Started, not the rehearsal\'s');
  assert.deepEqual(before.standings.map((r) => r.tla), ['VER', 'LEC']);
  assert.equal(w.ask(at(DAY + 6600)).beforeStart, false);
  assert.deepEqual([after.lap, after.standings.map((r) => r.tla)], [2, ['LEC', 'VER']]);
  assert.equal(w.ask(at(900)).standings, undefined, 'nothing from the rehearsal');
});

test('a long pause before a last metadata line keeps the session (only a new broadcast after a pause replaces it)', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(line(10, { Lines: { 1: { Position: '1' }, 44: { Position: '2' } } })),
    SessionInfo: stream(line(0, { Type: 'Race', Name: 'Test Grand Prix' }), line(5 * 3600, { ArchiveStatus: { Status: 'Complete' } }))
  });
  assert.deepEqual(w.ask(at(20)).standings.map((r) => r.tla), ['VER', 'HAM']);
});

test('without heartbeats the session clock gives the UTC base', async () => {
  const w = await loadedWorker({
    SessionInfo: stream(line(0, { Type: 'Race', Name: 'Test Grand Prix' })),
    DriverList: base().DriverList,
    ExtrapolatedClock: stream(line(5, { Utc: new Date(at(5) - 2000).toISOString(), Remaining: '01:00:00', Extrapolating: false })),
    TimingData: stream(line(10, { Lines: { 1: { Position: '1' } } }))
  });
  assert.deepEqual(w.ask(at(10)).standings.map((r) => r.tla), ['VER']);
  assert.equal(w.ask(at(9)).standings, undefined);
});

test('the last line of a finished archive counts even without a line break after it', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: line(10, { Lines: { 1: { Position: '1' }, 44: { Position: '2' } } })   // no '\n' at the end
  });
  assert.deepEqual(w.ask(at(10)).standings.map((r) => r.tla), ['VER', 'HAM']);
});

test('without status data a race counts as started', async () => {
  const w = await loadedWorker({
    ...base(),
    LapCount: stream(line(10, { CurrentLap: 1, TotalLaps: 57 }))
  });
  assert.equal(w.ask(at(20)).beforeStart, false);
});

test('without status data (2018-2019) a race starts when its session clock starts to run', async () => {
  const w = await loadedWorker({
    ...base(),
    LapCount: stream(line(10, { CurrentLap: 1, TotalLaps: 58 })),
    ExtrapolatedClock: stream(line(5, { Utc: iso(5), Remaining: '02:00:00', Extrapolating: false }),
      line(420, { Utc: iso(420), Remaining: '01:59:59', Extrapolating: true }))
  });
  assert.equal(w.ask(at(300)).beforeStart, true);
  assert.equal(w.ask(at(420)).beforeStart, false);
});

test('a race without a Started status counts as started from lap 2', async () => {
  const w = await loadedWorker({
    ...base(),
    LapCount: stream(line(10, { CurrentLap: 1, TotalLaps: 57 }), line(200, { CurrentLap: 2 })),
    SessionData: stream(line(10, { StatusSeries: [{ Utc: iso(10), TrackStatus: 'AllClear' }] }))
  });
  assert.equal(w.ask(at(100)).beforeStart, true);
  assert.equal(w.ask(at(200)).beforeStart, false);
});

test('lines with a byte order mark, CRLF endings or bad JSON do not break loading', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: '﻿' + [
      line(10, { Lines: { 1: { Position: '1' } } }),
      '00:00:15.000{not json',
      line(20, { Lines: { 1: { Position: '2' } } })
    ].join('\r\n') + '\r\n'
  });
  assert.equal(row(w.ask(at(10)), '1').pos, 1);
  assert.equal(row(w.ask(at(20)), '1').pos, 2);
});

test('stop makes later queries return a null state', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(line(10, { Lines: { 1: { Position: '1' } } }))
  });
  assert.equal(w.ask(at(10)).standings.length, 1);
  w.stop();
  assert.equal(w.ask(at(10)), null);
});

test('a change less than 3 s after the previous snapshot still shows once the data ends', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(
      line(10, { Lines: { 1: { Position: '1' }, 44: { Position: '2' } } }),
      line(11, { Lines: { 1: { Position: '2' }, 44: { Position: '1' } } }) // last update, 1 s later
    )
  });
  assert.equal(w.ask(at(10.5)).standings[0].tla, 'VER');
  assert.equal(w.ask(at(11)).standings[0].tla, 'HAM');
});

test('a tyre change after the last timing update still shows once the data ends', async () => {
  const w = await loadedWorker({
    ...base(),
    TimingData: stream(line(10, { Lines: { 1: { Position: '1' } } })),
    TimingAppData: stream(
      line(9, { Lines: { 1: { Stints: [{ Compound: 'MEDIUM', TotalLaps: 10, New: 'false' }] } } }),
      line(12, { Lines: { 1: { Stints: { 1: { Compound: 'HARD', TotalLaps: 0, New: 'true' } } } } })
    )
  });
  assert.equal(row(w.ask(at(11)), '1').tyre, 'M');
  assert.equal(row(w.ask(at(12)), '1').tyre, 'H');
});

// ---- qualifying: per-part gaps and best laps ----

const q1Lap = (best, gap, int) => ({ BestLapTime: { Value: best }, BestLapTimes: { 0: { Value: best } },
  Stats: { 0: { TimeDiffToFastest: gap, TimeDifftoPositionAhead: int } } });
const qualifying = (...timing) => ({
  ...base(),
  SessionInfo: stream(line(0, { Type: 'Qualifying', Name: 'Qualifying' })),
  TimingData: stream(
    line(10, { SessionPart: 1, Lines: {
      1: { Position: '1', BestLapTimes: [{ Value: '' }, {}, {}], Stats: [{ TimeDiffToFastest: '', TimeDifftoPositionAhead: '' }, {}, {}] },
      44: { Position: '2', BestLapTimes: [{ Value: '' }, {}, {}], Stats: [{ TimeDiffToFastest: '', TimeDifftoPositionAhead: '' }, {}, {}] },
      16: { Position: '3', BestLapTimes: [{ Value: '' }, {}, {}], Stats: [{ TimeDiffToFastest: '', TimeDifftoPositionAhead: '' }, {}, {}] } } }),
    line(20, { Lines: { 1: q1Lap('1:32.000', '', ''), 44: q1Lap('1:32.300', '+0.300', '+0.300'), 16: q1Lap('1:33.000', '+1.000', '+0.700') } }),
    ...timing)
});

test('qualifying gaps and intervals come from the current part', async () => {
  const w = await loadedWorker(qualifying());
  const s = w.ask(at(21));
  assert.deepEqual([row(s, '44').gap, row(s, '44').interval, row(s, '44').best, row(s, '44').old], ['+0.300', '+0.300', '1:32.300', false]);
  assert.equal(row(s, '1').best, '1:32.000');
});

test('when a new qualifying part starts, earlier times stay, marked old', async () => {
  const w = await loadedWorker(qualifying(
    line(40, { SessionPart: 2, Lines: { 1: { BestLapTime: { Value: '' }, BestLapTimes: { 1: { Value: '' } } },
      44: { BestLapTime: { Value: '' }, BestLapTimes: { 1: { Value: '' } } }, 16: { KnockedOut: true } } })
  ));
  const s = w.ask(at(41));
  assert.deepEqual([row(s, '44').gap, row(s, '44').best, row(s, '44').old], ['+0.300', '1:32.300', true]);
  assert.deepEqual([row(s, '1').best, row(s, '1').old], ['1:32.000', true]);
  // Knocked out: F1 keeps the best lap but the gap is in the earlier part's stats.
  assert.deepEqual([row(s, '16').gap, row(s, '16').interval, row(s, '16').old], ['+1.000', '+0.700', true]);
});

test('a lap in the new qualifying part replaces the old times', async () => {
  const w = await loadedWorker(qualifying(
    line(40, { SessionPart: 2, Lines: { 44: { BestLapTime: { Value: '' }, BestLapTimes: { 1: { Value: '' } } } } }),
    line(50, { Lines: { 44: { BestLapTime: { Value: '1:31.900' }, BestLapTimes: { 1: { Value: '1:31.900' } },
      Stats: { 1: { TimeDiffToFastest: '+0.100', TimeDifftoPositionAhead: '+0.100' } } } } })
  ));
  const s = w.ask(at(51));
  assert.deepEqual([row(s, '44').gap, row(s, '44').best, row(s, '44').old], ['+0.100', '1:31.900', false]);
});

// ---------- live sessions whose archive is already readable ----------

const RS = '\x1e';
const frame = (...msgs) => msgs.map((m) => JSON.stringify(m)).join(RS) + RS;

async function liveAfterArchive(livePath = PATH, timers) {
  const w = harness({ ...base(), TimingData: stream(line(20, { Lines: { 1: { Position: '1', NumberOfLaps: 3 } } })),
    LapCount: stream(line(20, { CurrentLap: 3, TotalLaps: 50 })) }, null, PATH, timers, () => at(590));
  w.load(true);
  assert.equal((await w.loaded()).type, 'loaded');
  for (let i = 0; i < 50 && !w.sockets.length; i++) await new Promise(setImmediate);
  const ws = w.sockets[0];
  assert.ok(ws, 'the live feed was not joined after the archive');
  ws.onopen();
  ws.onmessage({ data: '{}' + RS });   // handshake answer
  ws.onmessage({ data: frame({ type: 3, invocationId: '1', result: { SessionInfo: { Path: livePath } } }) });
  return { w, ws };
}

test('a live session whose archive is readable goes on with the real-time feed after it', async () => {
  const { w, ws } = await liveAfterArchive();
  assert.match(ws.sent.join(''), /"target":"Subscribe"/);
  ws.onmessage({ data: frame({ type: 1, target: 'feed', arguments: ['LapCount', { CurrentLap: 7 }, iso(600)] },
    { type: 1, target: 'feed', arguments: ['TimingData', { Lines: { 1: { NumberOfLaps: 7 } } }, iso(600)] }) });
  assert.equal(w.ask(at(30)).lap, 3);     // the archive
  const later = w.ask(at(601));
  assert.equal(later.lap, 7);             // the real-time feed
  assert.equal(row(later, '1').laps, 7);
});

test('the real-time feed is left alone when it carries another session than the archive', async () => {
  const { w, ws } = await liveAfterArchive('2024/other-gp/Race/');
  assert.equal(ws.closed, true);
  assert.equal(w.ask(at(30)).lap, 3);
});

test('a tyre change on the real-time feed shows within 3 s, however many heartbeats follow', async () => {
  const timers = [];
  const { w, ws } = await liveAfterArchive(PATH, timers);
  timers.splice(0).forEach((t) => t.fn());   // the flush of the subscribe answer
  ws.onmessage({ data: frame({ type: 1, target: 'feed', arguments: ['TimingAppData', { Lines: { 1: { Stints: { 0: { Compound: 'HARD' } } } } }, iso(700)] }) });
  for (let s = 1; s <= 5; s++) ws.onmessage({ data: frame({ type: 1, target: 'feed', arguments: ['Heartbeat', { Utc: iso(700 + s) }, iso(700 + s)] }) });
  const flushes = timers.filter((t) => t.ms === 3000);
  assert.equal(flushes.length, 1, 'the flush was postponed by each heartbeat');
  flushes[0].fn();
  assert.equal(row(w.ask(at(706)), '1').tyre, 'H');
});

test('a foreign real-time session is dropped for good: no reconnect', async () => {
  const timers = [];
  const { w, ws } = await liveAfterArchive('2024/other-gp/Race/', timers);
  assert.equal(ws.closed, true);
  timers.splice(0).forEach((t) => t.fn());
  for (let i = 0; i < 10; i++) await new Promise(setImmediate);
  assert.equal(w.sockets.length, 1, 'it joined the real-time feed again');
});

test('live before the archive exists: joins the real-time feed and answers from it', async () => {
  const w = harness({}, null, PATH, null, () => at(590));
  w.load(true);
  for (let i = 0; i < 50 && !w.sockets.length; i++) await new Promise(setImmediate);
  const ws = w.sockets[0];
  assert.ok(ws, 'no real-time feed');
  ws.onopen();
  ws.onmessage({ data: '{}' + RS });
  ws.onmessage({ data: frame({ type: 3, invocationId: '1', result: { SessionInfo: { Path: PATH, Type: 'Race', Name: 'Test GP' },
    LapCount: { CurrentLap: 4, TotalLaps: 50 } } }) });
  const loaded = await w.loaded();
  assert.equal(loaded.type, 'loaded');
  assert.equal(loaded.info.live, true);
  assert.equal(w.ask(at(590)).lap, 4);
});

test('live with a stale archive in the folder (a rehearsal the day before): the real-time feed alone', async () => {
  // Mexico 2026 race: the folder held Saturday's test data, lap 3 of 56, while the race ran at lap 46.
  const w = harness({ ...base(), LapCount: stream(line(20, { CurrentLap: 3, TotalLaps: 56 })) },
    null, PATH, null, () => at(30 * 3600));
  w.load(true);
  for (let i = 0; i < 50 && !w.sockets.length; i++) await new Promise(setImmediate);
  const ws = w.sockets[0];
  assert.ok(ws, 'no real-time feed');
  ws.onopen();
  ws.onmessage({ data: '{}' + RS });
  ws.onmessage({ data: frame({ type: 3, invocationId: '1', result: { SessionInfo: { Path: PATH, Type: 'Race', Name: 'Test GP' },
    LapCount: { CurrentLap: 46, TotalLaps: 71 } } }) });
  const loaded = await w.loaded();
  assert.equal(loaded.type, 'loaded');
  assert.equal(loaded.info.live, true);
  assert.equal(w.messages.filter((m) => m.type === 'loaded').length, 1);
  assert.deepEqual([w.ask(at(30 * 3600)).lap, w.ask(at(30 * 3600)).totalLaps], [46, 71]);
  // The picture is ~30 s behind the feed: until it gets to the join, the first live state, not the rehearsal.
  assert.equal(w.ask(at(30 * 3600) - 30000).lap, 46);
  // Rewound further back than that: nothing rather than the wrong lap.
  assert.equal(w.ask(at(30 * 3600) - 180000).lap, undefined);
});

test('live with the session start: a rehearsal archive that ends before it is dropped', async () => {
  const w = harness({ ...base(), LapCount: stream(line(20, { CurrentLap: 3, TotalLaps: 56 })) },
    null, PATH, null, () => at(30 * 3600));
  w.load(true, at(29 * 3600));
  for (let i = 0; i < 50 && !w.sockets.length; i++) await new Promise(setImmediate);
  assert.ok(w.sockets.length, 'no real-time feed');
  assert.equal(w.messages.filter((m) => m.type === 'loaded').length, 0, 'the rehearsal was loaded');
});

test('still listed as live after the session: its archive, written after the start, stays', async () => {
  // Session from 0 s to 2 h; watched 3 h after the start, the archive ends an hour ago.
  const w = harness({ ...base(), Heartbeat: stream(line(5, { Utc: iso(5) }), line(7200, { Utc: iso(7200) })),
    LapCount: stream(line(20, { CurrentLap: 1, TotalLaps: 71 }), line(7000, { CurrentLap: 71 })) },
  null, PATH, null, () => at(3 * 3600));
  w.load(true, at(0));
  assert.equal((await w.loaded()).info.live, undefined);
  assert.equal(w.ask(at(7100)).lap, 71);
});

test('heartbeats off by weeks stay when the session clock is off as well', async () => {
  const later = (sec) => new Date(at(sec) + 31 * 86400000).toISOString();
  const w = await loadedWorker({
    ...base(),
    Heartbeat: stream(line(15, { Utc: later(15) }), line(3000, { Utc: later(3000) })),
    ExtrapolatedClock: stream(line(1, { Utc: later(1), Remaining: '02:00:00', Extrapolating: false })),
    TimingData: stream(line(320, { Lines: { 1: { Position: '1' } } }))
  }, '2024/2024-05-05_Test_Grand_Prix/2024-05-05_Race/');
  assert.equal(w.ask(at(320) + 31 * 86400000 - 1).standings, undefined);
  assert.equal(w.ask(at(320) + 31 * 86400000).standings.length, 1);
});

test('the race starts at the first time the clock runs, not the last', async () => {
  const w = await loadedWorker({
    ...base(),
    LapCount: stream(line(10, { CurrentLap: 1, TotalLaps: 58 })),
    ExtrapolatedClock: stream(line(5, { Utc: iso(5), Remaining: '02:00:00', Extrapolating: false }),
      line(420, { Utc: iso(420), Remaining: '01:59:59', Extrapolating: true }),
      line(900, { Utc: iso(900), Remaining: '01:50:00', Extrapolating: false }),
      line(1500, { Utc: iso(1500), Remaining: '01:50:00', Extrapolating: true }))
  });
  assert.equal(w.ask(at(1000)).beforeStart, false);
});

test('where the archive has the status, the clock does not decide the start', async () => {
  const w = await loadedWorker({
    ...base(),
    LapCount: stream(line(10, { CurrentLap: 1, TotalLaps: 58 })),
    SessionStatus: stream(line(410, { Status: 'Started' })),
    SessionData: stream(line(410, { StatusSeries: { 1: { Utc: iso(410), SessionStatus: 'Started' } } })),
    ExtrapolatedClock: stream(line(5, { Utc: iso(5), Remaining: '02:00:00', Extrapolating: false }),
      line(422, { Utc: iso(422), Remaining: '01:59:59', Extrapolating: true }))
  });
  assert.equal(w.ask(at(415)).beforeStart, false);
});

test('the real-time feed is joined when its session path differs only in slashes, case or accents', async () => {
  const { ws } = await liveAfterArchive('/' + PATH.toUpperCase());
  assert.equal(ws.closed, false);
  // São Paulo: F1 may write the accent decomposed (S, a, combining tilde).
  const sao = '2024/2024-11-03_São_Paulo_Grand_Prix/2024-11-03_Race/';
  const w = harness({ ...base(), TimingData: stream(line(20, { Lines: { 1: { Position: '1' } } })) }, null, sao, null, () => at(590));
  w.load(true);
  await w.loaded();
  for (let i = 0; i < 50 && !w.sockets.length; i++) await new Promise(setImmediate);
  const s2 = w.sockets[0];
  s2.onopen();
  s2.onmessage({ data: '{}' + RS });
  s2.onmessage({ data: frame({ type: 3, invocationId: '1', result: { SessionInfo: { Path: sao.normalize('NFD') } } }) });
  assert.equal(s2.closed, false);
});

// ---------- the real-time feed on a fake clock (from the third review) ----------

// The worker on a fake clock with real timers semantics, a fake negotiate (negotiate(): its HTTP status) and a socket
// the test drives.
function liveWorker({ negotiate = () => 200 } = {}) {
  let now = Date.parse('2026-10-25T14:00:00Z'), seq = 0;
  const timers = [], sockets = [], messages = [];
  const add = (fn, ms, every) => { const t = { id: ++seq, fn, at: now + ms, every: every ? ms : 0 }; timers.push(t); return t.id; };
  const clear = (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); };
  class WebSocket {
    constructor(url) { this.url = url; this.sent = []; this.closed = false; sockets.push(this); }
    send(text) { this.sent.push(text); }
    close() { this.closed = true; if (this.onclose) this.onclose(); }
  }
  const self = { postMessage: (m) => messages.push(JSON.parse(JSON.stringify(m))) };
  const context = vm.createContext({
    self, WebSocket,
    fetch: async (url) => {
      const status = /negotiate/.test(url) ? negotiate() : 404;
      return { ok: status === 200, status, text: async () => JSON.stringify({ connectionToken: 'c' }) };
    },
    Date: class extends Date { static now() { return now; } },
    setTimeout: (fn, ms) => add(fn, ms, false), clearTimeout: clear, setInterval: (fn, ms) => add(fn, ms, true), clearInterval: clear
  });
  vm.runInContext(SOURCE, context);
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };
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
  return { self, sockets, messages, advance, settle,
    start: async () => {
      self.onmessage({ data: { cmd: 'load', path: '2026/x/', token: 't', live: true } });   // no archive: 404s -> real-time feed
      await settle();
      const ws = sockets[0];
      ws.onopen(); ws.onmessage({ data: '{}' + RS });
      ws.onmessage({ data: frame({ type: 3, invocationId: '1', result: { SessionInfo: { Path: '2026/x/', Type: 'Practice' } } }) });
      return ws;
    } };
}

test('the real-time feed is joined and pinged every 15 s', async () => {
  const w = liveWorker();
  const ws = await w.start();
  await w.advance(31000);
  assert.equal(ws.sent.filter((s) => s === '{"type":6}' + RS).length, 2);
});

test('a real-time connection that goes silent without closing (a half-open socket) is replaced', async () => {
  const w = liveWorker();
  const ws = await w.start();
  // The server (or the TV\'s network) stops delivering anything: no heartbeat for 10 minutes, and no close event.
  await w.advance(10 * 60000);
  assert.ok(w.sockets.length > 1 || ws.closed, 'still waiting on the dead socket after 10 min of silence (SignalR clients give up after 30 s without a server frame)');
});

test('a socket that opens but never answers the handshake is replaced', async () => {
  const w = liveWorker();
  w.self.onmessage({ data: { cmd: 'load', path: '2026/x/', token: 't', live: true } });
  await w.settle();
  w.sockets[0].onopen();
  await w.advance(5 * 60000);
  assert.ok(w.sockets.length > 1 || w.sockets[0].closed, 'waited 5 min for a handshake answer');
});

test('after the server closes the socket it reconnects after 5 s, subscribes again and keeps one keep-alive timer', async () => {
  const w = liveWorker();
  const ws = await w.start();
  ws.close();
  await w.advance(5100);
  assert.equal(w.sockets.length, 2);
  const ws2 = w.sockets[1];
  ws2.onopen(); ws2.onmessage({ data: '{}' + RS });
  assert.match(ws2.sent.join(''), /"target":"Subscribe"/);
  const before = ws.sent.length;
  await w.advance(31000);
  assert.equal(ws.sent.length, before, 'the old socket is still pinged');
  assert.equal(ws2.sent.filter((s) => s === '{"type":6}' + RS).length, 2);
});

test('the qualifying part is right after a reconnect (SessionData series sent again)', async () => {
  const w = liveWorker();
  const ws = await w.start();
  const series = (n) => { const o = {}; for (let i = 1; i <= n; i++) o[i - 1] = { Utc: new Date(Date.parse('2026-10-25T14:00:00Z') + i * 1200000).toISOString(), QualifyingPart: i }; return o; };
  ws.onmessage({ data: frame({ type: 3, invocationId: '1', result: { SessionInfo: { Path: '2026/x/', Type: 'Qualifying' }, SessionData: { Series: series(2) } } }) });
  ws.close();
  await w.advance(5100);
  const ws2 = w.sockets[1];
  ws2.onopen(); ws2.onmessage({ data: '{}' + RS });
  ws2.onmessage({ data: frame({ type: 3, invocationId: '1', result: { SessionInfo: { Path: '2026/x/', Type: 'Qualifying' }, SessionData: { Series: series(3) } } }) });
  const ask = (t) => { const id = Math.random(); w.self.onmessage({ data: { cmd: 'query', id, t } }); return w.messages.filter((m) => m.type === 'state' && m.id === id)[0].state; };
  // After the third part has started, everyone should see Q3; between part 1 and 2 it should be Q1.
  assert.equal(ask(Date.parse('2026-10-25T14:00:00Z') + 3 * 1200000 + 1000).part, 3);
  assert.equal(ask(Date.parse('2026-10-25T14:00:00Z') + 1.5 * 1200000).part, 1);
});

// ---------- seek bar markers ----------

test('markers: a race has lights out and its safety car, VSC and red flag stretches', async () => {
  const w = await loadedWorker({
    ...base(),
    SessionData: stream(line(10, { Series: [], StatusSeries: [{ Utc: iso(10), TrackStatus: 'AllClear' }] }),
      line(100, { StatusSeries: { 1: { Utc: iso(100), SessionStatus: 'Started' } } })),
    TrackStatus: stream(line(200, { Status: '4', Message: 'SCDeployed' }), line(300, { Status: '1', Message: 'AllClear' }),
      line(400, { Status: '6', Message: 'VSCDeployed' }), line(420, { Status: '7', Message: 'VSCEnding' }),
      line(430, { Status: '1', Message: 'AllClear' }), line(500, { Status: '5', Message: 'Red' }), line(560, { Status: '2', Message: 'Yellow' }),
      line(900, { Status: '4', Message: 'SCDeployed' })),
    Heartbeat: stream(line(5, { Utc: iso(5) }), line(1000, { Utc: iso(1000) }))
  });
  const m = w.messages.find((x) => x.type === 'markers').markers;
  assert.deepEqual(m.starts, [{ t: at(100), label: 'Lights Out' }]);
  assert.deepEqual(m.events, [
    { kind: 'sc', label: 'Safety car', from: at(200), to: at(300) },
    { kind: 'vsc', label: 'VSC', from: at(400), to: at(430) },     // deployed and ending: one stretch
    { kind: 'red', label: 'Red flag', from: at(500), to: at(560) },
    { kind: 'sc', label: 'Safety car', from: at(900), to: at(1000) }   // still out at the archive's end
  ]);
});

test('markers: qualifying marks each part once, a sprint shootout as SQ', async () => {
  for (const [name, prefix] of [['Qualifying', 'Q'], ['Sprint Qualifying', 'SQ']]) {
    const w = await loadedWorker({
      ...base(),
      SessionInfo: stream(line(0, { Type: 'Qualifying', Name: name })),
      SessionData: stream(line(10, { Series: { 0: { Utc: iso(10), QualifyingPart: 1 } } }),
        line(20, { Series: { 1: { Utc: iso(20), QualifyingPart: 1 } } }),
        line(600, { Series: { 2: { Utc: iso(600), QualifyingPart: 2 } } }), line(900, { Series: { 3: { Utc: iso(900), QualifyingPart: 3 } } }))
    });
    const m = w.messages.find((x) => x.type === 'markers').markers;
    assert.deepEqual(m.starts.map((s) => [s.t, s.label]), [[at(10), prefix + '1'], [at(600), prefix + '2'], [at(900), prefix + '3']]);
    assert.deepEqual(m.events, []);
  }
});

test('markers: a live safety car is told as it comes, and its end when it goes in', async () => {
  const w = harness({}, null, PATH, null, () => at(590));
  w.load(true);
  for (let i = 0; i < 50 && !w.sockets.length; i++) await new Promise(setImmediate);
  const ws = w.sockets[0];
  ws.onopen();
  ws.onmessage({ data: '{}' + RS });
  ws.onmessage({ data: frame({ type: 3, invocationId: '1', result: { SessionInfo: { Path: PATH, Type: 'Race', Name: 'Test GP' } } }) });
  await w.loaded();
  const latest = () => w.messages.filter((m) => m.type === 'markers').at(-1).markers;
  assert.deepEqual(latest(), { starts: [], events: [] });
  ws.onmessage({ data: frame({ type: 1, target: 'feed', arguments: ['TrackStatus', { Status: '4', Message: 'SCDeployed' }, iso(600)] }) });
  assert.deepEqual(latest().events, [{ kind: 'sc', label: 'Safety car', from: at(600), to: null }]);
  ws.onmessage({ data: frame({ type: 1, target: 'feed', arguments: ['TrackStatus', { Status: '1', Message: 'AllClear' }, iso(700)] }) });
  assert.deepEqual(latest().events, [{ kind: 'sc', label: 'Safety car', from: at(600), to: at(700) }]);
  const count = w.messages.filter((m) => m.type === 'markers').length;
  ws.onmessage({ data: frame({ type: 1, target: 'feed', arguments: ['Heartbeat', { Utc: iso(710) }, iso(710)] }) });
  assert.equal(w.messages.filter((m) => m.type === 'markers').length, count, 'told again without a change');
});

test('a replay archive without heartbeats or clock is "archive_unavailable"; other failures say what they are', async () => {
  // Every error but HTTP, parse and network was "archive_unavailable", which hid what failed on two Tizen 5.5 TVs.
  const empty = harness({ SessionInfo: stream(line(0, { Type: 'Race', Name: 'Test Grand Prix' })) });
  empty.load();
  const none = await empty.loaded();
  assert.equal(none.type, 'error');
  assert.equal(none.category, 'archive_unavailable');
  // A missing feed (403 from storage) is still just missing; a refused archive (SessionInfo 403) is 'http'.
  const missing = harness(base(), { LapCount: 403 });
  missing.load();
  assert.equal((await missing.loaded()).type, 'loaded');
  const refused = harness(base(), { SessionInfo: 403, Heartbeat: 403, DriverList: 403 });
  refused.load();
  const why = await refused.loaded();
  assert.equal(why.category, 'http');
  assert.equal(why.status, 403, 'the diagnostics say what F1 refused with');
  const broken = harness(base(), { SessionInfo: 500 });
  broken.load();
  assert.equal((await broken.loaded()).status, 500);
  assert.equal(none.status, null, 'no status where no server refused');
});

test('a live feed F1 refused for a while says with which HTTP status once it is back', async () => {
  const answers = [403, 403];
  const w = liveWorker({ negotiate: () => answers.shift() || 200 });
  w.self.onmessage({ data: { cmd: 'load', path: '2026/x/', token: 't', live: true } });
  await w.advance(25000);
  const ws = w.sockets[0];
  ws.onopen(); ws.onmessage({ data: '{}' + RS });
  ws.onmessage({ data: frame({ type: 3, invocationId: '1', result: { SessionInfo: { Path: '2026/x/', Type: 'Practice' } } }) });
  await w.settle();
  assert.deepEqual(w.messages.filter((m) => m.type === 'diag').map((m) => [m.category, m.status, m.reconnect]), [['http', 403, 'reconnected']]);
});

test('a session left while its archive loads fetches nothing more, and none of the next session\'s files (Codex review)', async () => {
  const messages = [], urls = [];
  let releaseFirst;
  const first = new Promise((r) => { releaseFirst = r; });
  const feeds = base();
  const fetch = async (url) => {
    urls.push(url);
    if (urls.length === 1) await first;   // session A's first file is slow
    const feed = (/([A-Za-z]+)\.jsonStream$/.exec(url) || [])[1];
    return feeds[feed] != null ? { ok: true, status: 200, text: async () => feeds[feed] } : { ok: false, status: 404, text: async () => '' };
  };
  const self = { postMessage: (m) => messages.push(JSON.parse(JSON.stringify(m))) };
  const context = vm.createContext({ self, fetch, WebSocket: class {}, Date, setTimeout: () => ({}), clearTimeout: () => {},
    setInterval: () => ({}), clearInterval: () => {} });
  vm.runInContext(SOURCE, context);
  self.onmessage({ data: { cmd: 'load', path: '2024/a/', token: 'tok', live: false } });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));   // A's first file is under way
  self.onmessage({ data: { cmd: 'load', path: '2024/b/', token: 'tok', live: false } });
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  const bFiles = urls.filter((u) => u.includes('/2024/b/')).length;
  releaseFirst();
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  assert.equal(urls.filter((u) => u.includes('/2024/a/')).length, 1, 'A went on fetching');
  assert.equal(urls.filter((u) => u.includes('/2024/b/')).length, bFiles, 'A\'s chain fetched B\'s files again');
  assert.equal(messages.filter((m) => m.type === 'loaded').length, 1);
});

test('one query answers the tower\'s moment and the session clock\'s (it runs behind)', async () => {
  const w = await loadedWorker({ ...base(),
    ExtrapolatedClock: stream(line(10, { Remaining: '00:10:00', Extrapolating: true, Utc: iso(10) })) });
  const both = (t, clockT) => {
    w.messages.length = 0;
    w.self.onmessage({ data: { cmd: 'query', id: 99, t, clockT } });
    return w.messages.filter((m) => m.type === 'state' && m.id === 99)[0].state;
  };
  const later = w.ask(at(300)), earlier = w.ask(at(290));
  assert.notEqual(later.remaining, earlier.remaining);
  const s = both(at(300), at(290));
  assert.deepEqual(s.standings, later.standings);
  assert.deepEqual([s.remaining, s.part, s.beforeStart], [earlier.remaining, earlier.part, earlier.beforeStart]);
});
