const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

// A video's text track: cues sorted by start time, as the browser keeps them.
const { textTrack, el, fakeAvPlay, player } = require('./helpers/player-harness.js');

const LIVE = { url: 'https://ott-video-cf.formula1.com/v2/x/Main/index.mpd?start=1&end=2', licenseUrl: 'https://f1tv.formula1.com/lic',
  licenseHeaders: {}, live: true, multiFeed: true,
  info: { dynamic: true, windowStart: 88794000, windowEnd: 88795000, epochAtZero: 1704067200, delay: 25, segDur: 5.76 } };
const REPLAY = { url: 'https://ott-video-cf.formula1.com/v2/x/vod/index.mpd', licenseUrl: 'https://f1tv.formula1.com/lic',
  licenseHeaders: {}, live: false, multiFeed: false, info: { dynamic: false, windowStart: 0, windowEnd: 6163, epochAtZero: 1792867000, segDur: 5.76 } };
const names = (av) => av.calls.map((c) => c[0]);

test('encrypted DASH plays on AVPlay through the stream helper, with the preferred commentary', async () => {
  const av = fakeAvPlay();
  const P = await player(av, { 'f1tv.settings': JSON.stringify({ audio: 'deu' }) });
  await P.load(LIVE, null);
  assert.equal(P.engineName(), 'avplay');
  const url = av.calls.find((c) => c[0] === 'open')[1];
  assert.equal(url, 'http://127.0.0.1:18765/mpd?u=' + encodeURIComponent(LIVE.url) + '&audio=deu');
  assert.deepEqual(av.calls.find((c) => c[0] === 'setDrm'), ['setDrm', 'WIDEVINE_CDM', 'SetProperties']);
  assert.ok(names(av).indexOf('play') > names(av).indexOf('prepareAsync'));
  assert.equal(P.isLive(), true);
});

test('a time-shifted live start asks the helper for the shifted manifest', async () => {
  const av = fakeAvPlay();
  const P = await player(av);
  await P.load(Object.assign({}, LIVE, { startDelay: 600.4 }), null);
  assert.match(av.calls.find((c) => c[0] === 'open')[1], /&shift=600&audio=eng$/);
});

test('streams start at the top quality by default, and a lower level after stalls', async () => {
  const av = fakeAvPlay();
  await (await player(av)).load(LIVE, null);
  assert.deepEqual(av.calls.find((c) => c[0] === 'setStreamingProperty'), ['setStreamingProperty', 'ADAPTIVE_INFO', 'STARTBITRATE=HIGHEST']);
  const lower = fakeAvPlay();
  await (await player(lower, { 'f1tv.startLevel': '2' })).load(LIVE, null);
  assert.deepEqual(lower.calls.find((c) => c[0] === 'setStreamingProperty'), ['setStreamingProperty', 'ADAPTIVE_INFO', 'STARTBITRATE=LOWEST']);
});

test('a replay with a resume point seeks before preparing, so the start is never shown', async () => {
  const av = fakeAvPlay({ duration: 6163000 });
  const P = await player(av);
  await P.load(REPLAY, 2723);
  const order = names(av);
  assert.ok(order.indexOf('seekTo') < order.indexOf('prepareAsync'), order.join());
  assert.deepEqual(av.calls.find((c) => c[0] === 'seekTo'), ['seekTo', 2723000]);
  assert.equal(P.isLive(), false);
  assert.equal(P.position(), 2723);
});

test('a live stream is never seeked before preparing', async () => {
  const av = fakeAvPlay();
  await (await player(av)).load(LIVE, 88794500);
  assert.equal(names(av).indexOf('seekTo'), -1);
});

test('live seeks stay inside the window AVPlay can play', async () => {
  const av = fakeAvPlay({ liveWindow: '88794000000|88795000000' });
  const P = await player(av);
  await P.load(LIVE, null);
  P.seekTo(88700000); // far before the window
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(av.calls.filter((c) => c[0] === 'seekTo').at(-1), ['seekTo', 88794010000]);
});

test('long-segment replays expose their 30 s seek grid; live streams do not', async () => {
  const av = fakeAvPlay({ duration: 7200000 });
  const P = await player(av);
  await P.load(Object.assign({}, REPLAY, { info: Object.assign({}, REPLAY.info, { segDur: 30, windowStart: 0 }) }), null);
  assert.deepEqual({ ...P.seekGrid() }, { size: 30, origin: 0 });
  const live = await player(fakeAvPlay());
  await live.load(LIVE, null);
  assert.equal(live.seekGrid(), null);
});

test('clear multi-feed replays play on Shaka; clear single-feed videos on AVPlay without the helper', async () => {
  const P = await player(fakeAvPlay());
  const clear = { url: 'https://ott-video-fer-cf.formula1.com/x/index.m3u8', licenseUrl: '', multiFeed: true, info: { dynamic: false } };
  await P.load(clear, null).catch(() => {});
  assert.equal(P.engineName(), 'shaka');
  const av = fakeAvPlay();
  const single = await player(av);
  await single.load(Object.assign({}, clear, { multiFeed: false }), null);
  assert.equal(single.engineName(), 'avplay');
  assert.equal(av.calls.find((c) => c[0] === 'open')[1], clear.url);
});

test('HDR uses Shaka even for a single feed, selecting HLG and resetting to AUTO for SDR', async () => {
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve());
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); v.paused = false; });
  const stream = { url: 'https://cdn/hdr.m3u8', hdr: true, multiFeed: false, info: { dynamic: false } };
  await P.load(stream, null);
  assert.equal(P.engineName(), 'shaka');
  assert.equal(P.configs.at(-1).preferredVideoHdrLevel, 'HLG');
  await P.load({ ...stream, hdr: undefined, multiFeed: true }, null);
  assert.equal(P.configs.at(-1).preferredVideoHdrLevel, 'AUTO');
  P.forceEngine = 'avplay';
  await P.load(stream, null);
  assert.equal(P.engineName(), 'avplay');
});

test("Shaka ignores the MPD's minBufferTime (F1's PT30S held live starts at playbackRate 0 for ~10 s)", async () => {
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve());
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); v.paused = false; });
  await P.load({ url: 'https://cdn/live.mpd', cenc: true, licenseUrl: 'https://lic', multiFeed: true, live: true, info: { dynamic: true } }, null);
  assert.equal(P.engineName(), 'shaka');
  assert.equal(P.configs.at(-1).manifest.dash.ignoreMinBufferTime, true);
  assert.ok(P.configs.at(-1).streaming.rebufferingGoal <= 2);
});

test('Shaka never downloads a segment to look for captions a master does not declare (every F1 master but 2018-2020)', async () => {
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve());
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); v.paused = false; });
  await P.load({ url: 'https://cdn/tm.m3u8', hlsAes: true, hdr: true, licenseUrl: '', multiFeed: true, live: true, info: { dynamic: true } }, null);
  assert.equal(P.configs.at(-1).manifest.hls.disableClosedCaptionsDetection, true);
});

test('a live start at the live point begins at its first segment\'s start; a named moment, a replay, a seek or a far range keep theirs', async () => {
  // Live Qatar 2026, player_tm 2160p: Shaka's start seek to 1497.118 while its first segment (from 1491.839) was
  // still going in.
  const LIVE_TM = { url: 'https://cdn/tm.m3u8', hlsAes: true, hdr: true, licenseUrl: '', multiFeed: true, live: true, info: { dynamic: true } };
  for (const [name, stream, start, live, from, viewerSeek, want] of [
    ['live point', LIVE_TM, null, true, 1491.839, false, 1491.859],
    ['named moment', LIVE_TM, 1497.118, true, 1491.839, false, 1497.118],
    ['replay', Object.assign({}, LIVE_TM, { live: false, info: { dynamic: false } }), null, false, 1491.839, false, 1497.118],
    ['Shaka says not live', LIVE_TM, null, false, 1491.839, false, 1497.118],
    ['range too far back', LIVE_TM, null, true, 1480, false, 1497.118],
    ['viewer seek first', LIVE_TM, null, true, 1491.839, true, 1497.118]]) {
    const P = await player(fakeAvPlay(), undefined, () => Promise.resolve(),
      { live, buffered: { video: [{ start: from, end: from + 0.2 }], audio: [{ start: from, end: from + 11.5 }] } });
    P.forceEngine = 'shaka';
    const v = P.videos[0];
    Object.assign(v, { readyState: 1, paused: false, currentTime: 0, play: () => Promise.resolve(), getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
    await P.load(stream, start);
    if (viewerSeek) P.seekTo(1497.118);
    v.currentTime = 1497.118;   // Shaka's start seek, at loadedmetadata
    v.fire('seeking');
    assert.ok(Math.abs(v.currentTime - want) < 1e-6, name + ': ' + v.currentTime);
    v.currentTime = 1500;       // a later seek is the viewer's
    v.fire('seeking');
    assert.equal(v.currentTime, 1500, name + ': once');
  }
});

test('a live feed switch made at LIVE begins at its first segment\'s start too; one at a moment keeps it', async () => {
  for (const [start, want] of [[null, 1491.859], [1497.118, 1497.118]]) {
    const P = await player(fakeAvPlay(), undefined, () => Promise.resolve(), { live: true, buffered: { video: [{ start: 1491.839, end: 1492.1 }] },
      setTimeout: (fn, ms) => (ms < 500 ? setTimeout(fn, 0) : 0) });
    P.forceEngine = 'shaka';
    const [a, b] = P.videos;
    videoFake(a, () => 30);
    videoFake(b, () => 0);   // the incoming feed's own MediaSource: no frame of it yet
    const live = Object.assign({}, FEED, { live: true, info: { dynamic: true } });
    await P.load(live, null);
    P.videos[0].currentTime = 1490;
    P.switchTo(Object.assign({}, live, { url: live.url.replace('x', 'y') }), start).catch(() => {});
    await new Promise(setImmediate);
    b.currentTime = 1497.118;
    b.fire('seeking');
    assert.ok(Math.abs(b.currentTime - want) < 1e-6, String(b.currentTime));
  }
});

test('a live start whose start seek comes before any video data (an init segment) still begins at its segment start', async () => {
  const timers = [];
  const ctx = { live: true, buffered: { video: [] } };
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve(),
    Object.assign(ctx, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {} }));
  P.forceEngine = 'shaka';
  const v = P.videos[0];
  Object.assign(v, { readyState: 1, paused: false, currentTime: 0, play: () => Promise.resolve(), getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
  await P.load({ url: 'https://cdn/live.mpd', cenc: true, licenseUrl: 'https://lic', multiFeed: true, live: true, info: { dynamic: true } }, null);
  v.currentTime = 1497.118;
  v.fire('seeking');
  const run = () => { const t = timers.filter((x) => x.ms === 100 && !x.ran); t.forEach((x) => { x.ran = true; x.fn(); }); };
  run(); run();
  assert.equal(v.currentTime, 1497.118, 'no video yet');
  P.context.buffered = { video: [{ start: 1491.839, end: 1492.5 }] };
  run();
  assert.ok(Math.abs(v.currentTime - 1491.859) < 1e-6, String(v.currentTime));
});

test('a live start waiting for its first video data gives up on another seek, on unload, and snaps on a reused element', async () => {
  const setup = async (frames) => {
    const timers = [];
    const P = await player(fakeAvPlay(), undefined, () => Promise.resolve(),
      { live: true, buffered: { video: [] }, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {} });
    P.forceEngine = 'shaka';
    const v = P.videos[0];
    Object.assign(v, { readyState: 1, paused: false, currentTime: 0, play: () => Promise.resolve(), getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }) });
    await P.load({ url: 'https://cdn/live.mpd', cenc: true, licenseUrl: 'https://lic', multiFeed: true, live: true, info: { dynamic: true } }, null);
    v.currentTime = 1497.118;
    v.fire('seeking');   // Shaka's start seek, before any video data
    const run = () => timers.filter((x) => x.ms === 100 && !x.ran).forEach((x) => { x.ran = true; x.fn(); });
    const data = () => { P.context.buffered = { video: [{ start: 1491.839, end: 1492.5 }] }; };
    return { P, v, run, data };
  };
  // Another seek meanwhile (even a small one): no snap.
  let t = await setup(0);
  t.v.currentTime = 1497.14;
  t.v.fire('seeking');
  t.data(); t.run();
  assert.equal(t.v.currentTime, 1497.14);
  // Unloaded meanwhile: no snap.
  t = await setup(0);
  await t.P.unload();
  t.data(); t.run();
  assert.equal(t.v.currentTime, 1497.118);
  // A frame count carried over from the element's last video (200, unchanged): still this load's start seek.
  t = await setup(200);
  t.data(); t.run();
  assert.ok(Math.abs(t.v.currentTime - 1491.859) < 1e-6, String(t.v.currentTime));
});

test('a live start with no start seek of Shaka\'s (already there) never rewinds a later automatic seek', async () => {
  let frames = 0;
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve(), { live: true, buffered: { video: [{ start: 0, end: 8 }] } });
  P.forceEngine = 'shaka';
  const v = P.videos[0];
  Object.assign(v, { readyState: 4, paused: false, currentTime: 0, play: () => Promise.resolve(), getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }) });
  await P.load({ url: 'https://cdn/tm.m3u8', hlsAes: true, hdr: true, licenseUrl: '', multiFeed: true, live: true, info: { dynamic: true } }, null);
  frames = 150;              // it plays from 0 (a short live window): no seek of Shaka's
  v.currentTime = 3.1;       // a gap jump 3 s in
  v.fire('seeking');
  assert.equal(v.currentTime, 3.1);
  // Also disarmed by 'playing' itself.
  frames = 0;
  const Q = await player(fakeAvPlay(), undefined, () => Promise.resolve(), { live: true, buffered: { video: [{ start: 0, end: 8 }] } });
  Q.forceEngine = 'shaka';
  const w = Q.videos[0];
  Object.assign(w, { readyState: 4, paused: false, currentTime: 0, play: () => Promise.resolve(), getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
  await Q.load({ url: 'https://cdn/tm.m3u8', hlsAes: true, hdr: true, licenseUrl: '', multiFeed: true, live: true, info: { dynamic: true } }, null);
  w.fire('playing');
  w.currentTime = 3.1;
  w.fire('seeking');
  assert.equal(w.currentTime, 3.1);
});

test('a seeking start at readyState 4 still gets its decode-ahead before it counts as frozen', async () => {
  let loads = 0;
  const timers = [];
  const P = await player(fakeAvPlay(), undefined, () => { loads++; return Promise.resolve(); },
    { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
  P.forceEngine = 'shaka';
  Object.assign(P.videos[0], { readyState: 4, seeking: true, paused: false, currentTime: 724.1, play: () => Promise.resolve(),
    buffered: { length: 1, start: () => 720, end: () => 737 }, getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
  await P.load({ url: 'https://cdn/tm.m3u8', licenseUrl: '', multiFeed: true, hdr: true, hlsAes: true, info: { dynamic: false } }, 724.1);
  const run = freezeChecks(timers);
  run(4500);
  await new Promise(setImmediate);
  assert.equal(loads, 1, '4.1 s of decode-ahead');
  run(5000);
  await new Promise(setImmediate);
  assert.equal(loads, 2);
});

test('a licence that comes while the load is still under way counts', async () => {
  let loads = 0, done;
  const timers = [];
  const P = await player(fakeAvPlay(), undefined, () => { loads++; return loads > 1 ? Promise.resolve() : new Promise((r) => { done = r; }); },
    { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
  P.forceEngine = 'shaka';
  Object.assign(P.videos[0], { readyState: 1, seeking: true, currentTime: 720.3, play: () => Promise.resolve(),
    buffered: { length: 1, start: () => 720, end: () => 737 }, getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
  const loading = P.load({ url: 'https://cdn/sdr.mpd', licenseUrl: 'https://lic', multiFeed: true, cenc: true, info: { dynamic: false } }, 720.3);
  await new Promise(setImmediate);
  P.context.shakaPlayers[0].listeners.drmsessionupdate();   // during the load
  done();
  await loading;
  freezeChecks(timers)(2000);
  await new Promise(setImmediate);
  assert.equal(loads, 2);
});

test('Shaka prefers 5.1 audio where the offer has it (F1 shows: AC-3 beside AAC) and tells what plays', async () => {
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve());
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); v.paused = false; });
  const stream = { url: 'https://cdn/show/index.m3u8', hdr: true, multiFeed: false, info: { dynamic: false } };
  await P.load(stream, null);
  assert.equal(P.configs.at(-1).preferredAudioChannelCount, 6);
  assert.deepEqual(P.channels, [6]);     // the language from the settings, with the channels
  P.setAudio('deu');
  assert.deepEqual(P.channels, [6, 6]);  // a language chosen in the menu keeps them
  assert.equal(P.audioChannels(), null); // nothing chosen yet
  P.context.variants = [{ active: false, channelsCount: 2 }, { active: true, channelsCount: 6 }];
  assert.equal(P.audioChannels(), null); // the player bar asks every 500 ms: the answer is kept 2 s
  P.setAudio('eng');                     // ...unless the audio changes (or a new load)
  assert.equal(P.audioChannels(), 6);
  P.forceEngine = 'avplay';
  await P.load(stream, null);
  assert.equal(P.audioChannels(), null); // AVPlay says nothing before it plays
});

test('AVPlay takes the 5.1 commentary of a language where it also has stereo (encrypted 4K HDR on F1 LIVE)', async () => {
  const av = fakeAvPlay(), selected = [];
  const info = (lang, channels, rate) => JSON.stringify({ language: lang, channels: String(channels), sample_rate: channels ? '48000' : '0', bit_rate: String(rate), fourCC: '' });
  // As the TV reports them: the playing track has its channels and no bitrate, the others only their manifest bitrate.
  av.getTotalTrackInfo = () => [
    { type: 'AUDIO', index: 1, extra_info: info('eng', 2, 0) },
    { type: 'AUDIO', index: 2, extra_info: info('spa', 0, 192000) },
    { type: 'AUDIO', index: 3, extra_info: info('eng', 0, 384000) },
    { type: 'AUDIO', index: 4, extra_info: info('spa', 0, 384000) }
  ];
  av.setSelectTrack = (kind, i) => selected.push([kind, i]);
  const P = await player(av);
  P.forceEngine = 'avplay';
  await P.load({ url: 'https://cdn/live.mpd', info: { dynamic: false } }, null);
  P.setAudio('spa');
  P.setAudio('eng');
  assert.deepEqual(selected.slice(-2), [['AUDIO', 4], ['AUDIO', 3]]);
  assert.deepEqual([...P.tracks().audio].map((a) => a.lang), ['eng', 'spa']); // one choice per language
  av.getCurrentStreamInfo = () => [{ type: 'AUDIO', extra_info: JSON.stringify({ language: 'eng', channels: '6', fourCC: 'audio/x-ac3_tz' }) }];
  assert.equal(P.audioChannels(), 6);
});

test('4K HDR on Shaka buffers 15 s ahead and keeps 10 s behind (the TV\'s video buffer); SDR keeps 30 and 90', async () => {
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve());
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); v.paused = false; });
  await P.load({ url: 'https://cdn/hdr/master.m3u8', hdr: true, multiFeed: false, info: { dynamic: false } }, null);
  assert.deepEqual([P.configs.at(-1).streaming.bufferingGoal, P.configs.at(-1).streaming.bufferBehind], [15, 10]);
  await P.load({ url: 'https://cdn/sdr/master.m3u8', multiFeed: true, info: { dynamic: false } }, null);
  assert.deepEqual([P.configs.at(-1).streaming.bufferingGoal, P.configs.at(-1).streaming.bufferBehind], [30, 90]);
});

test('4K HDR starts at 70 % of the bandwidth this TV last measured (10-30 Mbit/s); SDR at 10 Mbit/s', async () => {
  const P = await player(fakeAvPlay(), { 'f1tv.bandwidth': '40000000' }, () => Promise.resolve());
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); v.paused = false; });
  const hdr = { url: 'https://cdn/hdr/master.m3u8', hdr: true, multiFeed: false, info: { dynamic: false } };
  await P.load(hdr, null);
  assert.equal(P.configs.at(-1).abr.defaultBandwidthEstimate, 28000000);
  await P.load({ url: 'https://cdn/sdr/master.m3u8', multiFeed: true, info: { dynamic: false } }, null);
  assert.equal(P.configs.at(-1).abr.defaultBandwidthEstimate, 10000000);
  P.context.bandwidth = 60000000;                // measured while playing: kept when the video ends
  await P.unload();
  await P.load(hdr, null);
  assert.equal(P.configs.at(-1).abr.defaultBandwidthEstimate, 30000000);   // capped
  P.context.bandwidth = 900000;                  // a slow network is remembered too
  await P.unload();
  await P.load(hdr, null);
  assert.equal(P.configs.at(-1).abr.defaultBandwidthEstimate, 10000000);
  P.context.bandwidth = 10000000;                // Shaka's untouched start estimate is no measurement
  await P.unload();
  assert.equal(P.context.localStorage.getItem('f1tv.bandwidth'), '900000');
});

test('a recoverable Shaka error is no playback error for the app; a critical one is', async () => {
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve());
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); v.paused = false; });
  await P.load({ url: 'https://cdn/hdr/master.m3u8', hdr: true, multiFeed: false, info: { dynamic: false } }, null);
  const errors = [];
  P.on('error', (msg) => errors.push(msg));
  P.context.shakaPlayers.forEach((p) => p.listeners && p.listeners.error && p.listeners.error({ detail: { severity: 1, category: 1, code: 1001, data: [] } }));
  assert.equal(errors.length, 0);
  P.context.shakaPlayers.forEach((p) => p.listeners && p.listeners.error && p.listeners.error({ detail: { severity: 2, category: 3, code: 3016, data: [3] } }));
  assert.equal(errors.length, 1);
});

test('AES-128 HLS key requests carry the account tokens to F1\'s key server only, from the slot that plays it', async () => {
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve());
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); v.paused = false; });
  await P.load({ url: 'https://cdn/tm/1033/master.m3u8', hdr: true, hlsAes: true, multiFeed: false, info: { dynamic: false },
    keyHeaders: { ascendontoken: 'ASC', entitlementtoken: 'ENT' } }, null);
  const keyRequest = (uri) => P.context.shakaPlayers.map((p) => {
    const request = { uris: [uri], headers: {} };
    (p.requestFilters || []).forEach((f) => f(6, request));
    return request.headers;
  });
  const f1 = keyRequest('https://f1tv.formula1.com/2.0/R/ENG/BIGSCREEN_HLS/ALL/CONTENT/LA/ck?c=x');
  assert.equal(f1.filter((h) => h.ascendontoken === 'ASC' && h.entitlementtoken === 'ENT').length, 1);   // the playing slot only
  assert.ok(keyRequest('https://elsewhere.example/key').every((h) => Object.keys(h).length === 0));
  assert.ok(keyRequest('http://f1tv.formula1.com/key').every((h) => Object.keys(h).length === 0));
});

const MIXED_HDR = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Norwegian",URI="subs/no.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=7000000,CODECS="hvc1.2.4.L123.B0,mp4a.40.2",RESOLUTION=1920x1080,VIDEO-RANGE=HLG,AUDIO="audio",SUBTITLES="subs"
hdr/hd.m3u8?signature=keep-this
#EXT-X-STREAM-INF:BANDWIDTH=18000000,CODECS="hvc1.2.4.L153.B0,mp4a.40.2",RESOLUTION=3840x2160,VIDEO-RANGE="HLG",AUDIO="audio",SUBTITLES="subs"
hdr/uhd.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=9000000,CODECS="hvc1.1.6.L150.B0,mp4a.40.2",RESOLUTION=2880x1620,VIDEO-RANGE=SDR
sdr/1620.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1000000,CODECS="fake,VIDEO-RANGE=HLG,codec",RESOLUTION=480x270
unknown/270.m3u8
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=500000,VIDEO-RANGE=SDR,URI="sdr/iframe.m3u8"
`;
const HLG_MASTER = MIXED_HDR.slice(0, MIXED_HDR.indexOf('#EXT-X-STREAM-INF:BANDWIDTH=9000000'));

test('HDR playback exposes only HLG qualities to adaptation, preserving signed URLs, audio and subtitles', async () => {
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve(), undefined, MIXED_HDR.replace(/\n/g, '\r\n'));
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); v.paused = false; });
  await P.load({ url: 'https://cdn/hdr.m3u8', hdr: true }, null);
  assert.equal(P.manifests[0].replace(/\r\n/g, '\n'), HLG_MASTER);
  // Reusing the same slot for normal playback must restore the entire original ladder.
  await P.load({ url: 'https://cdn/sdr.m3u8', multiFeed: true }, null);
  assert.equal(P.manifests[1], MIXED_HDR.replace(/\n/g, '\r\n'));
});

test('an HDR feed switch filters the idle slot as well as the initial load', async () => {
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve(), undefined, MIXED_HDR);
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); v.paused = false; v.readyState = 4; v.currentTime = 0; });
  const stream = { url: 'https://cdn/main.m3u8', hdr: true, multiFeed: true };
  await P.load(stream, 50);
  await P.switchTo({ ...stream, url: 'https://cdn/onboard.m3u8' }, 50);
  assert.deepEqual(P.manifests, [HLG_MASTER, HLG_MASTER]);
});

test('HDR masters without HLG fail for the existing SDR fallback instead of silently selecting SDR', async () => {
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,VIDEO-RANGE=SDR\nsdr.m3u8\n';
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve(), undefined, master);
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); v.paused = false; });
  await assert.rejects(P.load({ url: 'https://cdn/hdr.m3u8', hdr: true }, null), /HLG/);
});

test('HDR media playlists retain their timing, discontinuities and encryption tags', async () => {
  const media = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-KEY:METHOD=NONE\n' +
    '#EXT-X-PROGRAM-DATE-TIME:2026-10-29T18:00:00Z\n#EXTINF:5.76,\na.m4s\n#EXT-X-DISCONTINUITY\n#EXT-X-ENDLIST\n';
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve(), undefined, media);
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); v.paused = false; });
  await P.load({ url: 'https://cdn/hdr/2160.m3u8', hdr: true }, null);
  assert.equal(P.manifests[0], media);
});

test('HDR capability requires TV HDR and HEVC support and caches the result', async () => {
  let tvChecks = 0, codecChecks = 0;
  const P = await player(fakeAvPlay(), undefined, undefined, {
    webapis: { avinfo: { isHdrTvSupport: () => { tvChecks++; return true; } } },
    MediaSource: { isTypeSupported: (type) => { codecChecks++; assert.equal(type, 'video/mp4; codecs="hvc1.2.4.L153.B0"'); return true; } }
  });
  assert.equal(P.hdrCapable(), true);
  assert.equal(P.hdrCapable(), true);
  assert.equal(tvChecks, 1);
  assert.equal(codecChecks, 1);
});

for (const [name, webapis, MediaSource] of [
  ['missing webapis', undefined, { isTypeSupported: () => true }],
  ['missing avinfo', {}, { isTypeSupported: () => true }],
  ['throwing avinfo', { avinfo: { isHdrTvSupport() { throw new Error('unsupported'); } } }, { isTypeSupported: () => true }],
  ['SDR TV', { avinfo: { isHdrTvSupport: () => false } }, { isTypeSupported: () => true }],
  ['missing MediaSource', { avinfo: { isHdrTvSupport: () => true } }, undefined],
  ['unsupported HEVC', { avinfo: { isHdrTvSupport: () => true } }, { isTypeSupported: () => false }],
  ['throwing MediaSource', { avinfo: { isHdrTvSupport: () => true } }, { isTypeSupported() { throw new Error('unsupported'); } }]
]) {
  test('HDR capability is false for ' + name, async () => {
    const P = await player(fakeAvPlay(), undefined, undefined, { webapis, MediaSource });
    assert.equal(P.hdrCapable(), false);
    assert.equal(P.hdrCapable(), false);
  });
}

test('a Shaka video that plays to its end reports it; the idle preload slot does not', async () => {
  const P = await player(fakeAvPlay());
  let ended = 0;
  P.on('ended', () => ended++);
  P.forceEngine = 'shaka';
  await P.load({ url: 'https://ott-video-fer-cf.formula1.com/x/index.m3u8', licenseUrl: '', multiFeed: true, info: { dynamic: false } }, null).catch(() => {});
  P.videos[1].fire('ended');
  assert.equal(ended, 0);
  P.videos[0].fire('ended');
  assert.equal(ended, 1);
});

test('the outgoing Shaka feed reaching its end during a feed switch does not end playback', async () => {
  let loads = 0;
  // The first feed loads; the switch's load stays pending, so the old feed is still current.
  const P = await player(fakeAvPlay(), undefined, () => (loads++ ? new Promise(() => {}) : Promise.resolve()));
  let ended = 0;
  P.on('ended', () => ended++);
  P.forceEngine = 'shaka';
  const feed = { url: 'https://ott-video-fer-cf.formula1.com/x/index.m3u8', licenseUrl: '', multiFeed: true, info: { dynamic: false } };
  P.videos[0].play = P.videos[1].play = () => Promise.resolve();
  await P.load(feed, null);
  P.switchTo(Object.assign({}, feed, { url: feed.url.replace('x', 'y') }), null);
  await new Promise((r) => setImmediate(r));
  P.videos[0].fire('ended');
  assert.equal(ended, 0);
});

test('a native exception from AVPlay while it opens is AVPlay\'s, never taken for the app\'s own (Codex review)', async () => {
  const av = fakeAvPlay();
  av.open = () => { throw new TypeError('native'); };
  const P = await player(av);
  const e = await P.load({ url: 'https://ott-video-fer-cf.formula1.com/x/index.m3u8', licenseUrl: '', info: { dynamic: false } }, null).then(() => null, (x) => x);
  assert.ok(e, 'the load fails');
  assert.equal(e.diag && e.diag.code, 'AVPLAY_ERROR');
});

test('an AVPlay start whose play() throws fails its load instead of hanging (no watchdog left after prepare)', async () => {
  const av = fakeAvPlay();
  av.play = () => { throw Object.assign(new Error('bad state'), { name: 'InvalidStateError' }); };
  const P = await player(av);
  const outcome = await Promise.race([
    P.load({ url: 'https://ott-video-fer-cf.formula1.com/x/index.m3u8', licenseUrl: '', info: { dynamic: false } }, null).then(() => 'played', (e) => 'failed: ' + e.message),
    new Promise((r) => setTimeout(() => r('still pending'), 1000))]);
  assert.match(outcome, /^failed: Could not start stream/);
});

test('a licence download that fails after its stream was left does not fail the stream playing now', async () => {
  let failLicence;
  const av = fakeAvPlay();
  const P = await player(av, undefined, () => Promise.resolve(), { atob, btoa,
    fetch: async (url) => (url === 'https://lic/a' ? new Promise((resolve, reject) => { failLicence = reject; }) : { ok: true, text: async () => '', json: async () => ({}) })
  });
  const errors = [];
  P.on('error', (e) => errors.push(String(e)));
  await P.load({ url: 'https://cdn/a.m3u8', licenseUrl: 'https://lic/a', info: { dynamic: false } }, null).catch(() => {});
  av.listener.ondrmevent('WIDEVINE', { name: 'Challenge', challenge: '', session_id: 's' });
  await P.unload();
  await P.load({ url: 'https://cdn/b.m3u8', licenseUrl: '', info: { dynamic: false } }, null);
  failLicence(new Error('network'));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(errors, []);
});

test('a licence download that fails after AVPlay was left for a Shaka feed does not fail the Shaka feed (Codex review)', async () => {
  let failLicence;
  const av = fakeAvPlay();
  const P = await player(av, undefined, () => Promise.resolve(), { atob, btoa,
    fetch: async (url) => (url === 'https://lic/a' ? new Promise((resolve, reject) => { failLicence = reject; }) : { ok: true, text: async () => '', json: async () => ({}) })
  });
  const errors = [];
  P.on('error', (e) => errors.push(String(e)));
  await P.load({ url: 'https://cdn/a.m3u8', licenseUrl: 'https://lic/a', info: { dynamic: false } }, null).catch(() => {});
  av.listener.ondrmevent('WIDEVINE', { name: 'Challenge', challenge: '', session_id: 's' });
  await P.unload();
  P.forceEngine = 'shaka';
  P.videos[0].play = P.videos[1].play = () => Promise.resolve();
  await P.load({ url: 'https://ott-video-fer-cf.formula1.com/x/index.m3u8', licenseUrl: '', multiFeed: true, info: { dynamic: false } }, null);
  assert.equal(P.engineName(), 'shaka');
  failLicence(new Error('network'));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(errors, []);
});

test('a feed switch cancelled by BACK no longer hides the end of the next video', async () => {
  let loads = 0;
  // The switch's load stays pending; the viewer leaves; the next video then plays to its end.
  const P = await player(fakeAvPlay(), undefined, () => (++loads === 2 ? new Promise(() => {}) : Promise.resolve()));
  let ended = 0;
  P.on('ended', () => ended++);
  P.forceEngine = 'shaka';
  const feed = { url: 'https://ott-video-fer-cf.formula1.com/x/index.m3u8', licenseUrl: '', multiFeed: true, info: { dynamic: false } };
  P.videos[0].play = P.videos[1].play = () => Promise.resolve();
  await P.load(feed, null);
  P.switchTo(Object.assign({}, feed, { url: feed.url.replace('x', 'y') }), null).catch(() => {});
  await new Promise((r) => setImmediate(r));
  await P.unload();
  await P.load(Object.assign({}, feed, { url: feed.url.replace('x', 'z') }), null);
  P.videos[0].fire('ended');
  assert.equal(ended, 1);
});

test('a Shaka unload that never finishes holds the next load for 10 s at most', async () => {
  const av = fakeAvPlay();
  const timers = [];
  const P = await player(av, undefined, undefined, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {} });
  const clear = { url: 'https://ott-video-fer-cf.formula1.com/x/index.m3u8', licenseUrl: '', multiFeed: true, info: { dynamic: false } };
  await P.load(clear, null).catch(() => {});
  assert.equal(P.engineName(), 'shaka');
  P.context.shaka.Player.prototype.unload = () => new Promise(() => {});   // never finishes
  const next = P.load(Object.assign({}, clear, { multiFeed: false }), null);
  for (let k = 0; k < 5; k++) await new Promise(setImmediate);
  assert.ok(!names(av).includes('open'), 'waits for the unload first');
  const limit = timers.find((t) => t.ms === 10000);
  assert.ok(limit, 'a limit: ' + timers.map((t) => t.ms).join());
  limit.fn();
  await next;
  assert.equal(P.engineName(), 'avplay');
  assert.ok(names(av).includes('open'));
});

test('after a Shaka unload that never finished, the next Shaka load gets fresh players', async () => {
  const timers = [];
  const P = await player(fakeAvPlay(), undefined, undefined,
    { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {} });
  const clear = { url: 'https://ott-video-fer-cf.formula1.com/x/index.m3u8', licenseUrl: '', multiFeed: true, info: { dynamic: false } };
  await P.load(clear, null).catch(() => {});   // on Shaka (the fake stream fails to load, which is enough here)
  const Old = P.context.shaka.Player, destroyed = [], fresh = [];
  Old.prototype.unload = () => new Promise(() => {});   // the old players never finish unloading
  Old.prototype.destroy = function () { destroyed.push(this); return new Promise(() => {}); };
  P.context.shaka.Player = class extends Old {
    constructor() { super(); fresh.push(this); }
    unload() { return Promise.resolve(); }
    load(url) { this.loaded = url; return Promise.reject(new Error('recorded')); }   // the fake video can't play
  };
  const next = P.load(Object.assign({}, clear, { url: 'https://ott-video-fer-cf.formula1.com/y/index.m3u8' }), null);
  for (let k = 0; k < 5; k++) await new Promise(setImmediate);
  timers.find((t) => t.ms === 10000).fn();
  await next.catch(() => {});
  assert.equal(P.engineName(), 'shaka');
  assert.equal(destroyed.length, 2, 'both stuck players dropped');
  assert.equal(fresh.length, 2, 'a fresh player per slot');
  assert.ok(fresh.some((p) => p.loaded === 'https://ott-video-fer-cf.formula1.com/y/index.m3u8'), 'the new video loads on a fresh player');
});

test('unloading waits for preparation, then stops and closes the native player', async () => {
  const av = fakeAvPlay();
  const P = await player(av);
  const loading = P.load(LIVE, null);
  await new Promise((r) => setImmediate(r));
  await Promise.all([loading.catch(() => {}), P.unload()]);
  const order = names(av);
  assert.ok(order.indexOf('stop') > order.indexOf('prepareAsync'), order.join());
  assert.ok(order.indexOf('close') > order.indexOf('stop'));
});

test('a preparation that never answers fails the load in time, and AVPlay is never stopped or closed under it', async () => {
  const av = fakeAvPlay();
  const answers = [];
  // The first preparation hangs (keeps its callbacks); later ones answer at once.
  av.prepareAsync = (ok, fail) => { av.calls.push(['prepareAsync']); if (answers.length) return setImmediate(ok); answers.push({ ok, fail }); };
  const timers = [];
  const P = await player(av, undefined, undefined, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {} });
  const first = P.load(Object.assign({}, LIVE), null);
  for (let k = 0; k < 5; k++) await new Promise(setImmediate);
  const limit = timers.find((t) => t.ms === 30000);
  assert.ok(limit, 'a deadline: ' + timers.map((t) => t.ms).join());
  limit.fn();
  await assert.rejects(first, (e) => e.code === 'PREPARE_TIMEOUT');
  // BACK, then the viewer tries again: nothing stops or closes AVPlay under the stuck preparation; it opens over it.
  await P.unload();
  await P.load(Object.assign({}, LIVE), null);
  assert.deepEqual(names(av).filter((n) => n === 'stop' || n === 'close'), []);
  assert.equal(names(av).filter((n) => n === 'open').length, 2);
  assert.ok(names(av).includes('play'));
  // The stuck preparation answers at last: the playing session is not started again, stopped or closed.
  const plays = names(av).filter((n) => n === 'play').length;
  answers[0].ok();
  await new Promise(setImmediate);
  assert.equal(names(av).filter((n) => n === 'play').length, plays);
  assert.deepEqual(names(av).filter((n) => n === 'stop' || n === 'close'), []);
  // With the player working again, leaving stops and closes it as usual.
  await P.unload();
  assert.deepEqual(names(av).filter((n) => n === 'stop' || n === 'close'), ['stop', 'close']);
});

test('a preparation AVPlay has gone silent on is given up after 8 s; one still reporting its buffering is not', async () => {
  for (const talking of [false, true]) {
    const av = fakeAvPlay();
    av.prepareAsync = () => { av.calls.push(['prepareAsync']); };
    let now = 1e12;
    const ticks = [];
    class FakeDate extends Date { static now() { return now; } }
    const P = await player(av, undefined, undefined, { Date: FakeDate, setTimeout: () => 0, clearTimeout: () => {},
      setInterval: (fn, ms) => { ticks.push({ fn, ms }); return ticks.length; }, clearInterval: (id) => { if (ticks[id - 1]) ticks[id - 1].off = true; } });
    let failed = null;
    P.load(Object.assign({}, REPLAY), null).catch((e) => { failed = e; });
    for (let k = 0; k < 5; k++) await new Promise(setImmediate);
    const watch = ticks.find((t) => t.ms === 1000);
    assert.ok(watch, 'a watch while it prepares');
    av.listener.onevent('PLAYER_MSG_NONE');   // as on the TV: a few events right after the open, then quiet
    for (let sec = 1; sec <= 12 && !watch.off; sec++) {
      now += 1000;
      if (talking) av.listener.onbufferingprogress(sec * 8);
      watch.fn();
    }
    await new Promise(setImmediate);
    if (talking) assert.equal(failed, null, 'still preparing');
    else {
      assert.equal(failed && failed.code, 'PREPARE_TIMEOUT');
      assert.ok(watch.off, 'given up after 8 s of silence');
    }
  }
});

test('a live multiview AVPlay prepares in silence (the helper stitching) is not given up for it; a replay grid is', async () => {
  for (const live of [true, false]) {
    const av = fakeAvPlay();
    av.prepareAsync = () => { av.calls.push(['prepareAsync']); };
    let now = 1e12;
    const ticks = [], timers = [];
    class FakeDate extends Date { static now() { return now; } }
    const P = await player(av, undefined, undefined, { Date: FakeDate, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; }, clearTimeout: () => {},
      setInterval: (fn, ms) => { ticks.push({ fn, ms }); return ticks.length; }, clearInterval: (id) => { if (ticks[id - 1]) ticks[id - 1].off = true; } });
    P.context.StreamProxy.gridLive = async () => ({ id: 'mv1', url: 'http://127.0.0.1:18765/hdr/mv1.mpd', subtitles: [], surround: 1 });
    P.context.StreamProxy.gridManifest = async () => ({ id: 'mv1', url: 'http://127.0.0.1:18765/vod/mv1.mpd', subtitles: [], surround: 0 });
    let failed = null;
    const grid = { engine: 'hevc', player: 'avplay', layout: 'side2', streams: [] };
    P.load(live ? Object.assign({}, LIVE, { hdr: true, hdrEncrypted: true, grid }) : { url: 'https://cdn/main/hdr.m3u8', hdr: true, licenseUrl: '', info: { dynamic: false }, grid }, null)
      .catch((e) => { failed = e; });
    for (let k = 0; k < 5; k++) await new Promise(setImmediate);
    const watch = ticks.find((t) => t.ms === 1000);
    av.listener.onevent('PLAYER_MSG_NONE');   // FP1 Qatar 2026: events for 1.1 s, then 8.9 s of silence, READY at ~14 s
    for (let sec = 1; sec <= 12 && !watch.off; sec++) { now += 1000; watch.fn(); }
    await new Promise(setImmediate);
    if (live) {
      assert.equal(failed, null, 'still preparing');
      assert.ok(timers.some((t) => t.ms === 30000), 'the full single-feed time: ' + timers.map((t) => t.ms).join());
    } else assert.equal(failed && failed.code, 'PREPARE_TIMEOUT');
  }
});

test('a preparation given up that answers later leaves AVPlay prepared: the next open closes it first', async () => {
  const av = fakeAvPlay();
  const answers = [];
  av.prepareAsync = (ok) => { av.calls.push(['prepareAsync']); if (answers.length) return setImmediate(ok); answers.push(ok); };
  // As on the TV: a player that is not closed refuses to open again.
  let state = 'NONE';
  av.getState = () => state;
  av.open = (url) => { if (state !== 'NONE' && state !== 'IDLE') { const e = new Error('PLAYER_ERROR_INVALID_STATE'); e.name = 'InvalidStateError'; throw e; } av.calls.push(['open', url]); state = 'IDLE'; };
  av.close = () => { av.calls.push(['close']); state = 'NONE'; };
  const prepare = av.prepareAsync;
  av.prepareAsync = (ok) => prepare(() => { state = 'READY'; ok(); });
  const timers = [];
  const P = await player(av, undefined, undefined, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {} });
  // The retry's helper build (FP1: 7 s for the live grid) is when the old preparation answers: after the unload
  // (which left the stuck player alone), before the open.
  P.context.StreamProxy.gridLive = async () => { if (answers[0]) answers[0](); await new Promise(setImmediate); return { id: 'mv1', url: 'http://127.0.0.1:18765/hdr/mv1.mpd', subtitles: [], surround: 0 }; };
  const grid = () => Object.assign({}, LIVE, { hdr: true, hdrEncrypted: true, grid: { engine: 'hevc', player: 'avplay', layout: 'side2', streams: [] } });
  answers.push(null);   // the first build answers nothing
  const first = P.load(grid(), null);
  answers.length = 0;
  for (let k = 0; k < 5; k++) await new Promise(setImmediate);
  timers.find((t) => t.ms === 30000).fn();
  await assert.rejects(first, (e) => e.code === 'PREPARE_TIMEOUT');
  await P.unload();
  await P.load(grid(), null);
  const order = names(av);
  assert.deepEqual(order.slice(order.lastIndexOf('open') - 2, order.lastIndexOf('open') + 1), ['stop', 'close', 'open']);
  assert.equal(P.engineName(), 'avplay');
});

test('the silence watch: the seek before preparing counts as an answer; a player that never said anything waits the full time', async () => {
  // A slow seek (answered at 7.5 s), then a preparation that takes 2 s more: not hung.
  {
    const av = fakeAvPlay();
    let seekOk = null, prepOk = null;
    av.seekTo = (ms, ok) => { av.calls.push(['seekTo', ms]); seekOk = ok; };
    av.prepareAsync = (ok) => { av.calls.push(['prepareAsync']); prepOk = ok; };
    let now = 1e12;
    const ticks = [];
    class FakeDate extends Date { static now() { return now; } }
    const P = await player(av, undefined, undefined, { Date: FakeDate, setTimeout: () => 0, clearTimeout: () => {},
      setInterval: (fn, ms) => { ticks.push({ fn, ms }); return ticks.length; }, clearInterval: (id) => { if (ticks[id - 1]) ticks[id - 1].off = true; } });
    let failed = null;
    const done = P.load(Object.assign({}, REPLAY), 1800).catch((e) => { failed = e; });
    for (let k = 0; k < 5; k++) await new Promise(setImmediate);
    const watch = ticks.find((t) => t.ms === 1000);
    av.listener.onevent('PLAYER_MSG_NONE');
    for (let sec = 1; sec <= 7; sec++) { now += 1000; watch.fn(); }
    now += 500; seekOk();
    for (let k = 0; k < 3; k++) await new Promise(setImmediate);
    for (let sec = 1; sec <= 2; sec++) { now += 1000; watch.fn(); }
    assert.equal(failed, null, 'not given up while preparing after the seek');
    prepOk();
    await done;
    assert.equal(failed, null);
    assert.ok(names(av).includes('play'));
  }
  // Nothing at all from AVPlay: no early end (the full deadline decides).
  {
    const av = fakeAvPlay();
    av.prepareAsync = () => { av.calls.push(['prepareAsync']); };
    let now = 1e12;
    const ticks = [];
    class FakeDate extends Date { static now() { return now; } }
    const P = await player(av, undefined, undefined, { Date: FakeDate, setTimeout: () => 0, clearTimeout: () => {},
      setInterval: (fn, ms) => { ticks.push({ fn, ms }); return ticks.length; }, clearInterval: (id) => { if (ticks[id - 1]) ticks[id - 1].off = true; } });
    let failed = null;
    P.load(Object.assign({}, REPLAY), null).catch((e) => { failed = e; });
    for (let k = 0; k < 5; k++) await new Promise(setImmediate);
    const watch = ticks.find((t) => t.ms === 1000);
    for (let sec = 1; sec <= 15; sec++) { now += 1000; watch.fn(); }
    await new Promise(setImmediate);
    assert.equal(failed, null);
  }
});

test('a second unload while AVPlay still prepares waits for the first, and the player is closed once', async () => {
  const av = fakeAvPlay();
  let answer;
  av.prepareAsync = (ok) => { av.calls.push(['prepareAsync']); answer = ok; };
  const P = await player(av);
  P.load(Object.assign({}, LIVE), null).catch(() => {});
  for (let k = 0; k < 5; k++) await new Promise(setImmediate);
  let done = 0;
  P.unload().then(() => done++);
  const second = P.unload().then(() => done++);
  for (let k = 0; k < 5; k++) await new Promise(setImmediate);
  assert.equal(done, 0, 'neither returns while AVPlay prepares');
  answer();
  await second;
  await new Promise(setImmediate);
  assert.equal(done, 2);
  assert.deepEqual(names(av).filter((n) => n === 'stop' || n === 'close'), ['stop', 'close']);
});

test('a multiview gets 20 s to prepare, other streams 30 s', async () => {
  for (const [grid, ms] of [[false, 30000], [true, 20000]]) {
    const av = fakeAvPlay();
    av.prepareAsync = () => {};
    const timers = [];
    const P = await player(av, undefined, undefined, { setTimeout: (fn, t) => { timers.push(t); return 0; }, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {} });
    const s = Object.assign({}, REPLAY);
    if (grid) {
      s.grid = { streams: [], layout: 'grid2x2', slots: [0, 1, 2, 3] };
      P.context.StreamProxy.gridManifest = async () => ({ id: 'g1', url: 'http://127.0.0.1:18765/vod/g1.mpd', subtitles: [] });
    }
    P.load(s, null).catch(() => {});
    for (let k = 0; k < 5; k++) await new Promise(setImmediate);
    assert.ok(timers.includes(ms), (grid ? 'grid ' : '') + timers.join());
  }
});

/** Runs player.js's freeze checks (reloadIfFrozen: one every 500 ms after the load) until `ms` since the load. */
const freezeChecks = (timers) => {
  let at = 0;
  return (ms) => {
    while (at < ms) {
      const t = timers.find((x) => x.ms === 500 && !x.ran);
      if (!t) return;
      t.ran = true;
      at += 500;
      t.fn();
    }
  };
};

test('an HDR video frozen on its first frame is loaded once more; one that plays is left alone', async () => {
  for (const [frames, hdr, reloads] of [[0, true, 1], [25, true, 0], [0, false, 0]]) {
    let loads = 0;
    const timers = [];
    const P = await player(fakeAvPlay(), undefined, () => { loads++; return Promise.resolve(); },
      { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
    P.forceEngine = 'shaka';
    Object.assign(P.videos[0], { readyState: 4, play: () => Promise.resolve(), getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }) });
    await P.load({ url: 'https://cdn/hdr.m3u8', licenseUrl: '', multiFeed: true, hdr, info: { dynamic: false } }, 30);
    assert.equal(timers.some((t) => t.ms === 500), hdr);
    freezeChecks(timers)(5000);
    await new Promise(setImmediate);
    assert.equal(loads, 1 + reloads);
  }
});

test('a start with seconds of data, ready and playing but without a frame, is loaded again once frozen for 1.5 s; the rest at 5 s', async () => {
  for (const [ahead, paused, readyState, gap, at] of [[6, false, 4, false, 2000], [2, false, 4, false, 5000], [6, true, 4, false, 5000],
    [6, false, 3, false, 5000], [6, false, 4, true, 5000]]) {
    let loads = 0;
    const timers = [];
    const P = await player(fakeAvPlay(), undefined, () => { loads++; return Promise.resolve(); },
      { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
    P.forceEngine = 'shaka';
    // gap: the data lies in a later range, past a hole at the playhead.
    Object.assign(P.videos[0], { readyState, paused, currentTime: 30, play: () => Promise.resolve(),
      buffered: gap ? { length: 2, start: (i) => [30, 31][i], end: (i) => [30.5, 31 + ahead][i] } : { length: 1, start: () => 30, end: () => 30 + ahead },
      getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
    const before = Date.now();
    await P.load({ url: 'https://cdn/hdr.m3u8', licenseUrl: '', multiFeed: true, hdr: true, info: { dynamic: false } }, 30);
    const run = freezeChecks(timers);
    run(at - 500);
    await new Promise(setImmediate);
    assert.equal(loads, 1, 'not yet: the data may just have come ' + JSON.stringify({ ahead, paused, readyState, gap }));
    run(at);
    await new Promise(setImmediate);
    assert.equal(loads, 2, JSON.stringify({ ahead, paused, readyState, gap }));
    assert.equal(P.reloadedSince(before), true);
    run(15000);
    await new Promise(setImmediate);
    assert.equal(loads, 2, 'once');
  }
});

test('a freeze seen for 1 s only, then decoding, is not loaded again', async () => {
  let loads = 0, frames = 0;
  const timers = [];
  const P = await player(fakeAvPlay(), undefined, () => { loads++; return Promise.resolve(); },
    { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
  P.forceEngine = 'shaka';
  Object.assign(P.videos[0], { readyState: 1, seeking: true, currentTime: 297.9, play: () => Promise.resolve(),
    buffered: { length: 1, start: () => 293.8, end: () => 316.8 }, getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }) });
  await P.load({ url: 'https://cdn/tm.m3u8', licenseUrl: '', multiFeed: true, hdr: true, hlsAes: true, info: { dynamic: false } }, 297.9);
  const run = freezeChecks(timers);
  run(1500);   // seen at 0.5, 1 and 1.5 s: 1 s in a row
  frames = 3;
  run(15000);
  await new Promise(setImmediate);
  assert.equal(loads, 1);
});

test('a start stuck seeking with data under the playhead is loaded again once frozen as long as its decode-ahead; one still waiting for data is not', async () => {
  // at: when it reloads. 724.1 lies 4.1 s into the range from 720 (decoded up to it, unshown, before a frame), 720.3
  // only 0.3 s (1.5 s then), 731 lies 11 s in (never longer than 4.5 s: no later than the old 5 s).
  for (const [seeking, from, to, now, at] of [[true, 720, 737, 724.1, 5000], [true, 720, 737, 720.3, 2000], [true, 720, 737, 731, 5000],
    [true, 730, 737, 724.1, 0], [true, 720, 725.5, 724.1, 0], [false, 720, 737, 724.1, 0]]) {
    let loads = 0;
    const timers = [];
    const P = await player(fakeAvPlay(), undefined, () => { loads++; return Promise.resolve(); },
      { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
    P.forceEngine = 'shaka';
    Object.assign(P.videos[0], { readyState: 1, seeking, currentTime: now, play: () => Promise.resolve(),
      buffered: { length: 1, start: () => from, end: () => to }, getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
    await P.load({ url: 'https://cdn/tm.m3u8', licenseUrl: '', multiFeed: true, hdr: true, hlsAes: true, info: { dynamic: false } }, now);
    const run = freezeChecks(timers);
    const label = JSON.stringify({ seeking, from, to, now });
    if (at) {
      run(at - 500);
      await new Promise(setImmediate);
      assert.equal(loads, 1, 'not yet ' + label);
      run(at);
      await new Promise(setImmediate);
      assert.equal(loads, 2, label);
    } else {
      run(15000);
      await new Promise(setImmediate);
      assert.equal(loads, 1, 'readyState 1 without data under the playhead is still loading, at 5 s too ' + label);
    }
  }
});

test('a TV that shows no frame count while it decodes up to a seek is not loaded again for it', async () => {
  let loads = 0, frames = 0;
  const timers = [];
  const P = await player(fakeAvPlay(), undefined, () => { loads++; return Promise.resolve(); },
    { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
  P.forceEngine = 'shaka';
  // A resume 4.1 s into its segment: frames only once it gets there, after 3.5 s.
  Object.assign(P.videos[0], { readyState: 1, seeking: true, currentTime: 724.1, play: () => Promise.resolve(),
    buffered: { length: 1, start: () => 720, end: () => 737 }, getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }) });
  await P.load({ url: 'https://cdn/tm.m3u8', licenseUrl: '', multiFeed: true, hdr: true, hlsAes: true, info: { dynamic: false } }, 724.1);
  const run = freezeChecks(timers);
  run(3500);
  frames = 40;
  run(15000);
  await new Promise(setImmediate);
  assert.equal(loads, 1);
});

test('a cenc start counts as frozen only once its licence is in', async () => {
  let loads = 0;
  const timers = [];
  const P = await player(fakeAvPlay(), undefined, () => { loads++; return Promise.resolve(); },
    { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
  P.forceEngine = 'shaka';
  Object.assign(P.videos[0], { readyState: 1, seeking: true, currentTime: 720.3, play: () => Promise.resolve(),
    buffered: { length: 1, start: () => 720, end: () => 737 }, getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
  await P.load({ url: 'https://cdn/sdr.mpd', licenseUrl: 'https://lic', multiFeed: true, cenc: true, info: { dynamic: false } }, 720.3);
  const run = freezeChecks(timers);
  run(1000);
  P.context.shakaPlayers[0].listeners.drmsessionupdate();   // the licence is in after 1 s
  run(2500);
  await new Promise(setImmediate);
  assert.equal(loads, 1, 'seen from 1.5 s');
  run(3000);
  await new Promise(setImmediate);
  assert.equal(loads, 2);
});

test('the freeze checks repeat until 15 s: a seek whose data comes after the 5 s check is still loaded again, once', async () => {
  let loads = 0, end = 299.5;
  const timers = [];
  const P = await player(fakeAvPlay(), undefined, () => { loads++; return Promise.resolve(); },
    { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
  P.forceEngine = 'shaka';
  Object.assign(P.videos[0], { readyState: 1, seeking: true, currentTime: 297.9, play: () => Promise.resolve(),
    buffered: { length: 1, start: () => 293.8, end: () => end }, getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
  await P.load({ url: 'https://cdn/tm.m3u8', licenseUrl: '', multiFeed: true, hdr: true, hlsAes: true, info: { dynamic: false } }, 297.9);
  const run = freezeChecks(timers);
  run(6000);
  await new Promise(setImmediate);
  assert.equal(loads, 1, 'only 1.6 s of data yet');
  end = 316.8;
  run(10500);
  await new Promise(setImmediate);
  assert.equal(loads, 1, 'seen for 4 s: 4.1 s into the range');
  run(11000);
  await new Promise(setImmediate);
  assert.equal(loads, 2);
  run(15000);
  assert.equal(timers.filter((t) => t.ms === 500).length, 22, 'no checks after the reload');
  // A frame decoded: no more checks.
  const quiet = [];
  const Q = await player(fakeAvPlay(), undefined, () => Promise.resolve(), { setTimeout: (fn, ms) => { quiet.push({ fn, ms }); return 0; } });
  Q.forceEngine = 'shaka';
  Object.assign(Q.videos[0], { readyState: 4, paused: false, play: () => Promise.resolve(), getVideoPlaybackQuality: () => ({ totalVideoFrames: 9 }) });
  await Q.load({ url: 'https://cdn/hdr.m3u8', licenseUrl: '', multiFeed: true, hdr: true, info: { dynamic: false } }, 30);
  freezeChecks(quiet)(20000);
  assert.equal(quiet.filter((t) => t.ms === 500).length, 1);
});

test('a start whose data comes late on a slow line is still checked: a freeze at 16 s is loaded again; none after 30 s', async () => {
  // Live Post-Race Show 2026-11-29: the first 2160p segment took 13.3 s, data at 14.5 s, frozen from 15.5 s.
  for (const [dataAt, reloads] of [[15500, 1], [31000, 0]]) {
    let loads = 0, end = 69.12;
    const timers = [];
    const P = await player(fakeAvPlay(), undefined, () => { loads++; return Promise.resolve(); },
      { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
    P.forceEngine = 'shaka';
    Object.assign(P.videos[0], { readyState: 1, seeking: true, currentTime: 69.14, play: () => Promise.resolve(),
      buffered: { length: 1, start: () => 69.12, end: () => end }, getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
    await P.load({ url: 'https://cdn/tm.m3u8', licenseUrl: '', multiFeed: true, hdr: true, hlsAes: true, live: true, info: { dynamic: true } }, 69.14);
    const run = freezeChecks(timers);
    run(dataAt);
    end = 86.4;
    run(40000);
    await new Promise(setImmediate);
    assert.equal(loads, 1 + reloads, String(dataAt));
  }
});

test('the frozen-HDR reload stands down after a stop, starts from a seek, and does not undo a pause', async () => {
  const setup = async () => {
    const loads = [], timers = [];
    let release = null;
    const P = await player(fakeAvPlay(), undefined, (url, start) => {
      loads.push(start);
      return loads.length === 1 ? Promise.resolve() : new Promise((r) => { release = r; });
    }, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
    P.forceEngine = 'shaka';
    let plays = 0;
    Object.assign(P.videos[0], { readyState: 4, currentTime: 0, play: () => { plays++; return Promise.resolve(); },
      pause() {}, getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
    await P.load({ url: 'https://cdn/hdr.m3u8', licenseUrl: '', multiFeed: true, hdr: true, info: { dynamic: false } }, 30);
    return { P, loads, check: { fn: () => freezeChecks(timers)(5000) }, plays: () => plays, release: () => release && release() };
  };
  // Stopped just before the check: no reload.
  let t = await setup();
  await t.P.unload();
  t.check.fn();
  assert.deepEqual(t.loads, [30]);
  // Sought to 120 while frozen: the reload starts there.
  t = await setup();
  t.P.videos[0].currentTime = 120;
  t.check.fn();
  assert.deepEqual(t.loads, [30, 120]);
  // Paused while the reload loads: it stays paused.
  t = await setup();
  t.P.videos[0].currentTime = 30;
  t.check.fn();
  const before = t.plays();
  t.P.togglePause();
  t.release();
  await new Promise(setImmediate);
  assert.equal(t.plays(), before);
});

test('a frozen live start at the live point reloads at the live point; a named moment or a seek keeps where it is', async () => {
  for (const [start, seek, want] of [[undefined, false, null], [600, false, 1018.9], [undefined, true, 500], [undefined, 'pause', 1018.9]]) {
    const loads = [], timers = [];
    const P = await player(fakeAvPlay(), undefined, (url, at) => { loads.push(at); return Promise.resolve(); },
      { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; }, seekRange: { start: 0, end: 1040 } });
    P.forceEngine = 'shaka';
    Object.assign(P.videos[0], { readyState: 4, currentTime: 0, play: () => Promise.resolve(), pause() {},
      getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
    await P.load({ url: 'https://cdn/tm.m3u8', licenseUrl: '', multiFeed: true, hdr: true, live: true, info: { dynamic: true } }, start);
    // Frozen where Shaka put it (FP1 Qatar 2026: 1018.9 s); the viewer may have moved meanwhile.
    P.videos[0].currentTime = 1018.9;
    if (seek === true) P.seekTo(500);
    if (seek === 'pause') { P.togglePause(); P.togglePause(); }   // paused and played on (Codex review): not the live point
    freezeChecks(timers)(5000);
    await new Promise(setImmediate);
    assert.equal(loads.length, 2);
    assert.equal(loads[1], want);
  }
});

test('subtitles F1 repeats in the next segment show once, and ones cut to 1 ms show until the next', async () => {
  const P = await player(fakeAvPlay());
  const display = new P.SimpleTextDisplayer(P.videos[0]);
  const cue = (start, end, text) => ({ startTime: start, endTime: end, text });
  // Abu Dhabi 2025 qualifying: segments end at 80.64 and 86.4 s.
  display.append([cue(73.626, 79.196, 'FOR THE CHAMPIONSHIP'), cue(79.197, 80.64, 'SESSION OF THE SEASON')]);
  display.append([cue(79.197, 84.836, 'SESSION OF THE SEASON'), cue(84.836, 84.837, 'FINALE 58 LAPS')]);
  const shown = () => P.videos[0].textTracks[0].cues.map((c) => [c.startTime, c.endTime, c.text]);
  assert.deepEqual(shown(), [[73.626, 79.196, 'FOR THE CHAMPIONSHIP'], [79.197, 84.836, 'SESSION OF THE SEASON'],
    [84.836, 87.836, 'FINALE 58 LAPS']]);
  // The next subtitle cuts the 3 s short; an exact repeat of a whole cue is merged too.
  display.append([cue(86.5, 89, 'AND WHO IS GOING TO BE ON POLE'), cue(79.197, 84.836, 'SESSION OF THE SEASON')]);
  assert.deepEqual(shown().slice(1), [[79.197, 84.836, 'SESSION OF THE SEASON'], [84.836, 86.5, 'FINALE 58 LAPS'],
    [86.5, 89, 'AND WHO IS GOING TO BE ON POLE']]);
});

test('a live subtitle F1 sends twice, the copy 0.5 s later, shows once: one line at a time (user, 2026-12-05)', async () => {
  const P = await player(fakeAvPlay());
  const display = new P.SimpleTextDisplayer(P.videos[0]);
  const cue = (start, end, text) => ({ startTime: start, endTime: end, text });
  // As recorded on the TV (Pre-Qualifying Show, Abu Dhabi 2026): every line again 0.5 s later.
  display.append([cue(1414.925, 1417.365, 'to just give their rookie the best shot.'), cue(1415.425, 1417.865, 'to just give their rookie the best shot.'),
    cue(1417.365, 1418.685, 'That\'s why they went out on the green.'), cue(1417.865, 1419.185, 'That\'s why they went out on the green.'),
    cue(1418.685, 1420.525, 'So science here is already'), cue(1419.185, 1421.025, 'So science here is already')]);
  const cues = P.videos[0].textTracks[0].cues;
  assert.deepEqual(cues.map((c) => [c.startTime, c.endTime]), [[1414.925, 1417.365], [1417.365, 1418.685], [1418.685, 1420.525]]);
  const shownAt = (t) => cues.filter((c) => c.startTime <= t && t < c.endTime).length;
  for (let t = 1414.95; t < 1420.5; t += 0.1) assert.ok(shownAt(t) <= 1, 'two lines at ' + t.toFixed(2));
  // A line said again later is not a copy.
  display.append([cue(1440, 1441, 'Yes.'), cue(1443, 1444, 'Yes.')]);
  assert.equal(cues.filter((c) => c.text === 'Yes.').length, 2);
});

test('the frozen-HDR reload keeps the viewer\'s commentary and subtitles', async () => {
  // A new load starts on the stream's defaults; F1 marks French subtitles as the default.
  const timers = [];
  const P = await player(fakeAvPlay(), { 'f1tv.settings': JSON.stringify({ audio: 'deu', subtitles: 'eng' }) },
    () => Promise.resolve(), { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
  P.forceEngine = 'shaka';
  Object.assign(P.videos[0], { readyState: 4, currentTime: 0, play: () => Promise.resolve(), getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
  await P.load({ url: 'https://cdn/hdr.m3u8', licenseUrl: '', multiFeed: true, hdr: true, info: { dynamic: false } }, 30);
  const first = P.languages.splice(0);
  assert.deepEqual(first, [['audio', 'de'], ['text', 'en'], ['subtitles', true]]);
  freezeChecks(timers)(5000);
  await new Promise(setImmediate);
  assert.deepEqual(P.languages, first);
});

test('a live stream stopped while the stream helper starts never opens AVPlay', async () => {
  const av = fakeAvPlay();
  let answer;
  const P = await player(av, undefined, undefined, { fetch: () => new Promise((r) => { answer = r; }) });
  const loading = P.load(LIVE, null);
  await new Promise(setImmediate);
  await P.unload();
  answer({ ok: true });   // the helper's ping finally answers
  await assert.rejects(loading, /cancelled/);
  assert.equal(names(av).includes('open'), false);
});

test('an AVPlay seek retried after a refusal still goes to its target', async () => {
  const av = fakeAvPlay({ duration: 6163000 });
  let refusals = 1;
  av.seekTo = (ms, ok, fail) => {
    av.calls.push(['seekTo', ms]);
    if (refusals-- > 0) setImmediate(() => fail({ name: 'InvalidValuesError' }));
    else setImmediate(ok);
  };
  const P = await player(av);
  const clear = { url: 'https://ott-video-fer-cf.formula1.com/x/index.m3u8', licenseUrl: '', multiFeed: false, info: { dynamic: false } };
  await P.load(clear, null);
  P.seekTo(120);
  await new Promise(setImmediate);
  av.listener.oncurrentplaytime(11000);   // playback goes on at 11 s before the retry
  await new Promise((r) => setTimeout(r, 600));
  assert.deepEqual(av.calls.filter((c) => c[0] === 'seekTo').map((c) => c[1]), [120000, 120000]);
});

// ---------- Shaka feed switches (with videos that play, pause and count decoded frames) ----------

const FEED = { url: 'https://ott-video-fer-cf.formula1.com/x/index.m3u8', licenseUrl: '', multiFeed: true, info: { dynamic: false } };
const videoFake = (v, frames) => Object.assign(v, { paused: true, muted: false, readyState: 4, currentTime: 0,
  play() { v.paused = false; return Promise.resolve(); }, pause() { v.paused = true; }, removeEventListener() {},
  getVideoPlaybackQuality: () => ({ totalVideoFrames: frames() }) });

test('a failed Shaka feed switch leaves the previous feed as the current stream', async () => {
  let loads = 0, fail;
  const P = await player(fakeAvPlay(), undefined, () => (loads++ ? new Promise((_, rej) => { fail = rej; }) : Promise.resolve()));
  P.forceEngine = 'shaka';
  P.videos.forEach((v) => videoFake(v, () => 0));
  await P.load(FEED, null);
  const next = Object.assign({}, FEED, { url: FEED.url.replace('x', 'y') });
  const sw = P.switchTo(next, null);
  assert.equal(P.stream(), next);        // current while it loads, for the clock of what is about to show
  await new Promise(setImmediate);
  fail(new Error('Shaka Error 1001'));
  await assert.rejects(sw, /1001/);
  assert.equal(P.stream(), FEED);
});

test('a video whose play() returns nothing (Tizen 3, Chromium 47) starts, is kept playing and switches feeds', async () => {
  const timers = [];
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve(), { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
  P.forceEngine = 'shaka';
  const [a, b] = P.videos;
  let plays = 0;
  P.videos.forEach((v) => Object.assign(videoFake(v, () => 30), { play() { plays++; v.paused = false; } }));   // no promise
  await P.load(FEED, null);
  a.paused = true;                                   // cancelled by the TV: keepPlaying retries it
  assert.doesNotThrow(() => timers.splice(0).forEach((t) => t.fn()));
  assert.equal(a.paused, false);
  const switched = P.switchTo(Object.assign({}, FEED, { url: FEED.url.replace('x', 'y') }), null);
  for (let k = 0; k < 6; k++) { await new Promise(setImmediate); timers.splice(0).forEach((t) => t.fn()); b.fire('playing'); }
  await switched;
  assert.equal(P.videos[1].paused, false);
  assert.ok(plays >= 3);
  P.togglePause(); P.togglePause();
  assert.equal(a.paused || b.paused, false);
});

test('a Shaka feed switch made while paused stays paused, playing muted only until a frame shows', async () => {
  const timers = [];
  let frames = 0;
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve(), { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
  P.forceEngine = 'shaka';
  const [a, b] = P.videos;
  P.videos.forEach((v) => videoFake(v, () => frames));
  await P.load(FEED, null);
  P.togglePause();                       // the viewer pauses
  assert.equal(a.paused, true);
  await P.switchTo(Object.assign({}, FEED, { url: FEED.url.replace('x', 'y') }), null);
  await new Promise(setImmediate);
  assert.equal(b.muted, true, 'the new feed is audible while the viewer has paused');
  assert.equal(P.isPaused(), true, 'reported playing while the viewer has paused');
  timers.splice(0).forEach((t) => t.fn());
  assert.equal(b.paused, false, 'no frame to show yet: it plays on, muted');
  assert.equal(b.muted, true);
  frames = 1;
  timers.splice(0).forEach((t) => t.fn());
  assert.equal(b.paused, true);
  assert.equal(b.muted, false);
  P.togglePause();                       // play again
  assert.equal(b.paused, false);
});

test('pressing play while a paused Shaka switch is still finding a frame lets it play, with sound', async () => {
  const timers = [];
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve(), { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
  P.forceEngine = 'shaka';
  const [, b] = P.videos;
  P.videos.forEach((v) => videoFake(v, () => 0));
  await P.load(FEED, null);
  P.togglePause();
  await P.switchTo(Object.assign({}, FEED, { url: FEED.url.replace('x', 'y') }), null);
  await new Promise(setImmediate);
  P.togglePause();                       // play, before a frame was shown
  timers.splice(0).forEach((t) => t.fn());
  assert.equal(b.paused, false);
  assert.equal(b.muted, false);
  assert.equal(P.isPaused(), false);
});

test('the frozen-HDR reload keeps the viewer\'s subtitles also when they pause while it reloads', async () => {
  const timers = [];
  let loads = 0, release;
  const P = await player(fakeAvPlay(), { 'f1tv.settings': JSON.stringify({ subtitles: 'eng' }) },
    () => (loads++ ? new Promise((r) => { release = r; }) : Promise.resolve()),
    { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
  P.forceEngine = 'shaka';
  Object.assign(P.videos[0], { readyState: 4, currentTime: 0, paused: false, play: () => Promise.resolve(), pause() {},
    getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
  await P.load({ url: 'https://cdn/hdr.m3u8', licenseUrl: '', multiFeed: true, hdr: true, info: { dynamic: false } }, 30);
  P.languages.splice(0);
  freezeChecks(timers)(5000);   // frozen: it reloads
  P.togglePause();                          // and the viewer pauses before the reload is done
  release();
  await new Promise(setImmediate);
  assert.ok(P.languages.some((l) => l[0] === 'text' && l[1] === 'en'), 'the reload is left on the stream\'s default subtitles');
});

test('team radio chosen on one engine is found on the other ("tea" in HLS, "teamradio" on AVPlay)', async () => {
  // Shaka, with the choice made on AVPlay.
  const P = await player(fakeAvPlay(), { 'f1tv.settings': JSON.stringify({ audio: 'teamradio' }) }, () => Promise.resolve());
  P.forceEngine = 'shaka';
  Object.assign(P.videos[0], { play: () => Promise.resolve() });
  await P.load({ url: 'https://cdn/onboard.m3u8', licenseUrl: '', multiFeed: true, info: { dynamic: false } }, null);
  assert.deepEqual(P.languages[0], ['audio', 'tea']);
  // AVPlay, with the choice made on Shaka.
  const av = fakeAvPlay();
  av.getTotalTrackInfo = () => [{ type: 'AUDIO', index: 0, extra_info: '{"language":"eng"}' }, { type: 'AUDIO', index: 3, extra_info: '{"language":"teamradio"}' }];
  av.setSelectTrack = (type, i) => av.calls.push(['setSelectTrack', type, i]);
  const A = await player(av, { 'f1tv.settings': JSON.stringify({ audio: 'tea' }) });
  await A.load({ url: 'https://cdn/single.m3u8', licenseUrl: '', multiFeed: false, info: { dynamic: false } }, null);
  assert.deepEqual(av.calls.find((c) => c[0] === 'setSelectTrack'), ['setSelectTrack', 'AUDIO', 3]);
});

test('a player_tm multiview on Shaka: its subtitles go to the app (over the frames), the video\'s own stay hidden', async () => {
  const P = await player(fakeAvPlay(), { 'f1tv.settings': JSON.stringify({ subtitles: 'eng' }) }, async () => {});
  const video = P.videos[0];
  Object.assign(video, { play: () => Promise.resolve(), currentTime: 10 });
  // Shaka's displayer track, with the cue that shows now.
  const listeners = {};
  const track = { label: 'Shaka Player TextTrack', kind: 'subtitles', cues: [], activeCues: [],
    addEventListener: (t, fn) => { listeners[t] = fn; }, removeEventListener: (t, fn) => { if (listeners[t] === fn) delete listeners[t]; } };
  video.textTracks = [track];
  const shown = [];
  P.on('subtitle', (x) => shown.push(x));
  await P.load({ url: 'http://127.0.0.1:18765/stitch/tm1/master.m3u8', hdr: true, hlsAes: true, licenseUrl: '', info: { dynamic: false },
    grid: { engine: 'tm', layout: 'side2', streams: [] } }, null);
  assert.deepEqual(P.languages.filter((l) => l[0] !== 'audio'), [['text', 'en'], ['subtitles', false]]);
  assert.equal(P.configs.at(-1).streaming.alwaysStreamText, true, 'loaded though hidden');
  track.activeCues = [{ text: 'Box, box', endTime: 12 }];
  listeners.cuechange();
  track.activeCues = [];
  listeners.cuechange();
  assert.deepEqual(shown.map((x) => ({ ...x })), [{ text: 'Box, box', ms: 2000 }, { text: '' }]);
  // One feed again: Shaka shows them itself, and the app gets nothing from that track.
  await P.load({ url: 'https://cdn/main.m3u8', licenseUrl: '', multiFeed: true, info: { dynamic: false } }, null);
  assert.equal(listeners.cuechange, undefined);
  assert.deepEqual(P.languages.at(-1), ['subtitles', true]);
});

test('the helper\'s clear multiview on Shaka: the grid manifest built for that start, and the app draws its subtitles', async () => {
  const loads = [], built = [], vtt = 'WEBVTT\n\n00:00:09.000 --> 00:00:12.000\nBox, box\n';
  const P = await player(fakeAvPlay(), { 'f1tv.settings': JSON.stringify({ subtitles: 'eng', audio: 'eng' }) }, async (url, start) => { loads.push([url, start]); },
    { fetch: async (u) => (/\.vtt$/.test(u) ? { ok: true, arrayBuffer: async () => new TextEncoder().encode(vtt).buffer } : { ok: true }), TextEncoder });
  P.context.StreamProxy.gridManifest = async (streams, layout, langs, at, audio) => {
    built.push({ layout, langs: { ...langs }, at, audio });
    return { id: 'mv1', url: 'http://127.0.0.1:18765/vod/mv1.mpd', surround: 0,
      subtitles: [{ lang: 'eng', vtt: true, offset: 0, timescale: 1, list: [{ url: 'https://cdn/s/0.vtt', start: 0, end: 60 }] }] };
  };
  const video = P.videos[0];
  Object.assign(video, { play: () => Promise.resolve(), currentTime: 10 });
  const shown = [];
  P.on('subtitle', (x) => shown.push(x));
  const s = { url: 'https://cdn/main/hdr.m3u8', hdr: true, licenseUrl: '', info: { dynamic: false },
    grid: { engine: 'hevc', player: 'shaka', layout: 'side2', streams: [{}, {}, {}], audioPos: 1 } };
  await P.load(s, 42);
  assert.equal(P.engineName(), 'shaka');
  assert.deepEqual(built, [{ layout: 'side2', langs: { audio: 'eng', text: 'eng', surround: true }, at: 42, audio: 1 }]);
  assert.deepEqual(loads, [['http://127.0.0.1:18765/vod/mv1.mpd', 42]], 'Shaka plays the helper\'s manifest');
  assert.equal(s.grid.id, 'mv1');
  assert.equal(s.url, 'https://cdn/main/hdr.m3u8', 'the offer\'s own address stays (its clock, the layout list\'s heights)');
  for (let k = 0; k < 10; k++) await new Promise(setImmediate);
  assert.deepEqual(P.tracks().text.map((t) => t.lang), ['eng']);
  assert.ok(shown.some((x) => x && x.text === 'Box, box'), JSON.stringify(shown));
  P.setSubtitles('');
  assert.equal(shown.at(-1), null, 'off');
  await P.unload();
});

test('a clear multiview the app gives to AVPlay still plays there', async () => {
  const av = fakeAvPlay();
  const P = await player(av);
  P.context.StreamProxy.gridManifest = async () => ({ id: 'g1', url: 'http://127.0.0.1:18765/vod/g1.mpd', subtitles: [] });
  await P.load({ url: 'https://cdn/main/hdr.m3u8', hdr: true, licenseUrl: '', info: { dynamic: false },
    grid: { engine: 'hevc', player: 'avplay', layout: 'side2', streams: [] } }, null);
  assert.equal(P.engineName(), 'avplay');
  assert.equal(av.calls.find((c) => c[0] === 'open')[1], 'http://127.0.0.1:18765/vod/g1.mpd');
});

/** Shaka's pieces the combined master needs (js/combo.js), spied on: registerScheme counts the store's hook. */
function comboShaka(P) {
  const ctx = P.context, spy = { schemes: 0, factories: 0 };
  Object.assign(ctx.shaka.net.NetworkingEngine, { registerScheme: () => { spy.schemes++; }, PluginPriority: { APPLICATION: 3 },
    RequestType: Object.assign({ SEGMENT: 1 }, ctx.shaka.net.NetworkingEngine.RequestType) });
  ctx.shaka.net.HttpFetchPlugin = { isSupported: () => true, parse: () => null };
  ctx.shaka.abr = { SimpleAbrManager: function () { spy.factories++; this.setVariants = () => {}; this.chooseVariant = () => null; } };
  ctx.FeedCombo = { TAG: 100 };
  return spy;
}
const comboInfo = { feeds: [{ k: 0, variants: [{ height: 2160, uri: 'https://cdn/f0/v2160.m3u8' }] }, { k: 1, variants: [{ height: 540, uri: 'https://cdn/f1/v540.m3u8' }] }] };

test('a feed kept ready for an instant switch gets its playlists parsed, never segments, at any playing quality', async () => {
  // Segments of another feed fetched beside a 4K feed slowed its downloads and its ABR went up and down (user, 2026-11-29).
  for (const playing of [2160, 1080, 540]) {
    const fetched = [];
    const fetch = async (url) => { fetched.push(String(url)); return { ok: true, status: 200, text: async () => '#EXTM3U', arrayBuffer: async () => new ArrayBuffer(8) }; };
    const P = await player(fakeAvPlay(), { 'f1tv.settings': JSON.stringify({ audio: 'eng' }) }, async () => {}, { fetch });
    comboShaka(P);
    Object.assign(P.videos[0], { play: () => Promise.resolve(), paused: false, currentTime: 100,
      buffered: { length: 1, start: () => 100, end: () => 130 }, getVideoPlaybackQuality: () => ({ totalVideoFrames: 9 }) });
    P.context.variants = [
      { id: 1, bandwidth: 17000000, height: playing, width: 3840, language: 'en', channelsCount: 2, active: true },
      { id: 4, bandwidth: 7000001, height: 1080, width: 1920, language: 'en', channelsCount: 2 }];
    const info = { feeds: [{ k: 0, variants: [{ height: 2160, uri: 'https://cdn/f0/v2160.m3u8' }], audio: {} },
      { k: 1, variants: [{ height: 1080, uri: 'https://cdn/f1/v1080.m3u8' }], audio: {} }] };
    await P.load({ url: 'https://cdn/f0/master.m3u8', hdr: true, licenseUrl: '', multiFeed: true, info: { dynamic: false },
      combo: { uri: 'blob:combo', k: 0, info } }, null);
    let parsed = 0;
    const index = { find: () => 17, get: (n) => ({ getUris: () => ['https://cdn/f1/seg' + n + '.ts'], getStartByte: () => 0, getEndByte: () => null }) };
    const video = { segmentIndex: null, codecs: 'hvc1.2.4.L120.B0', createSegmentIndex() { parsed++; video.segmentIndex = index; return Promise.resolve(); } };
    P.context.shakaPlayers[0].getManifest = () => ({ variants: [{ id: 4, video, audio: null }] });
    P.comboPrepare([1]);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(parsed, 1, 'its playlist parsed');
    assert.deepEqual(fetched, [], playing + 'p playing: nothing downloaded beside the playing feed');
    await P.unload();
  }
});

test('a feed kept ready parses the quality a switch would pick on this line (720p at 20 Mbit/s, not 1080p)', async () => {
  const P = await player(fakeAvPlay(), { 'f1tv.settings': JSON.stringify({ audio: 'eng' }) }, async () => {});
  comboShaka(P);
  Object.assign(P.videos[0], { play: () => Promise.resolve(), paused: false, currentTime: 100, getVideoPlaybackQuality: () => ({ totalVideoFrames: 9 }) });
  P.context.bandwidth = 20000000;
  P.context.variants = [
    { id: 1, bandwidth: 17000000, height: 2160, width: 3840, language: 'en', channelsCount: 2, active: true },
    { id: 4, bandwidth: 7000001, height: 1080, width: 1920, language: 'en', channelsCount: 2 },
    { id: 5, bandwidth: 3000001, height: 720, width: 1280, language: 'en', channelsCount: 2 }];
  await P.load({ url: 'https://cdn/f0/master.m3u8', hdr: true, licenseUrl: '', multiFeed: true, info: { dynamic: false },
    combo: { uri: 'blob:combo', k: 0, info: comboInfo } }, null);
  const parsed = [];
  const stream = (h) => ({ segmentIndex: null, codecs: 'hvc1', createSegmentIndex() { parsed.push(h); return Promise.resolve(); } });
  const manifest = { variants: [{ id: 4, video: stream(1080), audio: null }, { id: 5, video: stream(720), audio: null }] };
  P.context.shakaPlayers[0].getManifest = () => manifest;
  P.comboPrepare([1]);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(parsed, [720]);
  await P.unload();
});

test('a normal Shaka stream (Pro, SDR, one feed) never gets the combined master\'s request hook or ABR', async () => {
  const P = await player(fakeAvPlay(), {}, async () => {});
  const spy = comboShaka(P);
  Object.assign(P.videos[0], { play: () => Promise.resolve() });
  await P.load({ url: 'https://cdn/main.m3u8', licenseUrl: '', multiFeed: true, info: { dynamic: false } }, null);
  assert.equal(spy.schemes, 0);
  assert.ok(!P.configs.some((c) => c === 'abrFactory'));
  assert.equal(P.comboStatus().combo, false);
});

test('a combined master loads from its blob address; a switch picks the new feed\'s 1080p in the wanted sound, in the same player', async () => {
  const P = await player(fakeAvPlay(), { 'f1tv.settings': JSON.stringify({ audio: 'eng' }) }, async () => {});
  const spy = comboShaka(P), v = P.videos[0];
  let frames = 0;
  Object.assign(v, { play: () => Promise.resolve(), currentTime: 100, getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }) });
  P.context.variants = [
    { id: 1, bandwidth: 17000000, height: 2160, width: 3840, language: 'en', channelsCount: 6, active: true },
    { id: 2, bandwidth: 2000001, height: 540, width: 960, language: 'en', channelsCount: 2 },
    { id: 3, bandwidth: 2000001, height: 540, width: 960, language: 'es', channelsCount: 2 },
    { id: 4, bandwidth: 7000001, height: 1080, width: 1920, language: 'en', channelsCount: 2 }];
  await P.load({ url: 'https://cdn/f0/master.m3u8', hdr: true, licenseUrl: '', multiFeed: true, info: { dynamic: false },
    combo: { uri: 'blob:combo', k: 0, info: comboInfo } }, null);
  assert.equal(spy.schemes, 1, 'the store\'s hook, once combined masters play');
  assert.ok(P.configs.includes('abrFactory'));
  assert.deepEqual(Array.from(P.tracks().audio, (t) => t.lang), ['eng'], 'the playing feed\'s sound only');
  P.context.selected = [];
  P.context.buffered = { video: [{ start: 90, end: 115 }] };   // the old feed, 15 s ahead
  const done = P.switchTo({ url: 'https://cdn/f1/master.m3u8', hdr: true, licenseUrl: '', multiFeed: true, info: { dynamic: false },
    combo: { uri: 'blob:combo', k: 1, info: comboInfo }, comboSwitch: true }, null);
  assert.deepEqual(Array.from(P.context.selected[0]), [4, true, 0], 'feed 1 at 1080p (not its 540p), English, the buffer cleared');
  // Shaka flushes (a seek) and the old feed's frames still count: not shown yet.
  v.fire('seeked');
  frames += 5;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let shown = false;
  done.then(() => { shown = true; });
  await wait(150);
  assert.equal(shown, false, 'the old feed\'s video is still buffered');
  // The old video leaves the buffer, the new feed's arrives, then its pictures decode.
  P.context.buffered = { video: [] };
  await wait(100);
  P.context.buffered = { video: [{ start: 97, end: 103.8 }] };
  await wait(100);
  assert.equal(shown, false, 'no new picture yet');
  frames += 3;
  await done;
  assert.equal(P.stream().combo.k, 1);
  assert.deepEqual(Array.from(P.tracks().audio, (t) => t.lang).sort(), ['eng', 'spa']);
  assert.equal(P.comboStatus().k, 1);
  await P.unload();   // no preparation timers left
});

test('a switch that changes the sound codec (a new MediaSource: the frame count starts again) shows as soon as the new feed decodes', async () => {
  const P = await player(fakeAvPlay(), { 'f1tv.settings': JSON.stringify({ audio: 'eng' }) }, async () => {});
  comboShaka(P);
  const v = P.videos[0];
  let frames = 27000;
  Object.assign(v, { play: () => Promise.resolve(), currentTime: 100, getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }) });
  P.context.variants = [
    { id: 1, bandwidth: 17000000, height: 2160, width: 3840, language: 'en', channelsCount: 6, audioCodec: 'ac-3', active: true },
    { id: 4, bandwidth: 7000001, height: 1080, width: 1920, language: 'en', channelsCount: 2, audioCodec: 'mp4a.40.2' }];
  await P.load({ url: 'https://cdn/f0/master.m3u8', hdr: true, licenseUrl: '', multiFeed: true, info: { dynamic: false },
    combo: { uri: 'blob:combo', k: 0, info: comboInfo } }, null);
  P.context.buffered = { video: [{ start: 90, end: 115 }] };
  const done = P.switchTo({ url: 'https://cdn/f1/master.m3u8', hdr: true, licenseUrl: '', multiFeed: true, info: { dynamic: false },
    combo: { uri: 'blob:combo', k: 1, info: comboInfo }, comboSwitch: true }, null);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // As on the TV: the video flush and the new feed's first data come first, while the count still runs on...
  P.context.buffered = { video: [] };
  await wait(100);
  P.context.buffered = { video: [{ start: 97, end: 103.8 }] };
  frames = 27001;
  await wait(100);
  // ...then Shaka's 'reload' sets up a new MediaSource for the sound codec (the count starts again) and it decodes.
  frames = 0;
  await wait(100);
  frames = 4;
  const t0 = Date.now();
  await done;
  assert.ok(Date.now() - t0 < 1000, 'well before the 8 s give-up');
  assert.equal(P.stream().combo.k, 1);
  await P.unload();
});

test('a feed switch plays the new feed\'s 5.1, also after a stereo feed (user, 2026-12-05: 5.1 over the faster switch)', async () => {
  const P = await player(fakeAvPlay(), { 'f1tv.settings': JSON.stringify({ audio: 'eng' }) }, async () => {});
  comboShaka(P);
  const v = P.videos[0];
  let frames = 100;
  Object.assign(v, { play: () => Promise.resolve(), currentTime: 100, getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }) });
  const stereoMain = { id: 1, bandwidth: 7000000, height: 1080, width: 1920, language: 'en', channelsCount: 2, audioCodec: 'mp4a.40.2', active: true };
  const liveStereo = { id: 2, bandwidth: 7000001, height: 1080, width: 1920, language: 'en', channelsCount: 2, audioCodec: 'mp4a.40.2' };
  const liveDolby = { id: 3, bandwidth: 7300001, height: 1080, width: 1920, language: 'en', channelsCount: 6, audioCodec: 'ac-3' };
  P.context.variants = [stereoMain, liveStereo, liveDolby];
  await P.load({ url: 'https://cdn/f0/master.m3u8', hdr: true, licenseUrl: '', multiFeed: true, info: { dynamic: false },
    combo: { uri: 'blob:combo', k: 0, info: comboInfo } }, null);
  P.context.selected = [];
  P.context.buffered = { video: [] };
  const done = P.switchTo({ url: 'https://cdn/f1/master.m3u8', hdr: true, licenseUrl: '', multiFeed: true, info: { dynamic: false },
    combo: { uri: 'blob:combo', k: 1, info: comboInfo }, comboSwitch: true }, null);
  assert.equal(P.context.selected[0][0], 3, 'F1 LIVE\'s 5.1 after a stereo feed, not its stereo');
  P.context.buffered = { video: [{ start: 97, end: 103.8 }] };
  await new Promise((r) => setTimeout(r, 100));
  frames = 0;   // Shaka's 'reload' for the new sound codec: a new MediaSource, the count starts again
  await new Promise((r) => setTimeout(r, 100));
  frames = 4;
  await done;
  assert.equal(P.stream().combo.k, 1);
  await P.unload();
});

test('between two versions with as many channels, a feed switch keeps the sound codec playing', async () => {
  const P = await player(fakeAvPlay(), { 'f1tv.settings': JSON.stringify({ audio: 'eng' }) }, async () => {});
  comboShaka(P);
  const v = P.videos[0];
  let frames = 100;
  Object.assign(v, { play: () => Promise.resolve(), currentTime: 100, getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }) });
  const mainAc3 = { id: 1, bandwidth: 7300000, height: 1080, width: 1920, language: 'en', channelsCount: 6, audioCodec: 'ac-3', active: true };
  const liveEc3 = { id: 2, bandwidth: 7300002, height: 1080, width: 1920, language: 'en', channelsCount: 6, audioCodec: 'ec-3' };
  const liveAc3 = { id: 3, bandwidth: 7300001, height: 1080, width: 1920, language: 'en', channelsCount: 6, audioCodec: 'ac-3' };
  P.context.variants = [mainAc3, liveEc3, liveAc3];
  await P.load({ url: 'https://cdn/f0/master.m3u8', hdr: true, licenseUrl: '', multiFeed: true, info: { dynamic: false },
    combo: { uri: 'blob:combo', k: 0, info: comboInfo } }, null);
  P.context.selected = [];
  P.context.buffered = { video: [] };
  const done = P.switchTo({ url: 'https://cdn/f1/master.m3u8', hdr: true, licenseUrl: '', multiFeed: true, info: { dynamic: false },
    combo: { uri: 'blob:combo', k: 1, info: comboInfo }, comboSwitch: true }, null);
  assert.equal(P.context.selected[0][0], 3, 'the same Dolby codec, no new MediaSource');
  P.context.buffered = { video: [{ start: 97, end: 103.8 }] };
  await new Promise((r) => setTimeout(r, 100));
  frames += 5;
  await done;
  await P.unload();
});

test('an onboard plays its team radio, whatever the commentary language (Shaka and AVPlay)', async () => {
  const P = await player(fakeAvPlay(), { 'f1tv.settings': JSON.stringify({ audio: 'eng' }) }, async () => {});
  Object.assign(P.videos[0], { play: () => Promise.resolve() });
  P.context.audioLanguages = ['en', 'teamradio'];   // 2024 HLS names it "teamradio", 2026 "tea"
  await P.load({ url: 'https://cdn/onboard.m3u8', licenseUrl: '', multiFeed: true, onboardSound: true, info: { dynamic: false } }, null);
  assert.deepEqual(P.languages[0], ['audio', 'teamradio']);
  assert.equal(P.audioSetting(), 'onboardAudio');
  await P.load({ url: 'https://cdn/main.m3u8', licenseUrl: '', multiFeed: true, info: { dynamic: false } }, null);
  assert.deepEqual(P.languages.filter((l) => l[0] === 'audio').at(-1), ['audio', 'en']);
  assert.equal(P.audioSetting(), 'audio');
  const av = fakeAvPlay();
  av.getTotalTrackInfo = () => [{ type: 'AUDIO', index: 0, extra_info: '{"language":"eng"}' }, { type: 'AUDIO', index: 3, extra_info: '{"language":"teamradio"}' }];
  av.setSelectTrack = (type, i) => av.calls.push(['setSelectTrack', type, i]);
  const A = await player(av, { 'f1tv.settings': JSON.stringify({ audio: 'eng' }) });
  await A.load({ url: 'https://cdn/onboard.m3u8', licenseUrl: '', multiFeed: false, onboardSound: true, info: { dynamic: false } }, null);
  assert.deepEqual(av.calls.find((c) => c[0] === 'setSelectTrack'), ['setSelectTrack', 'AUDIO', 3]);
});

test('commentary is selected again once playing when AVPlay refuses it in READY (Tizen 9)', async () => {
  const av = fakeAvPlay();
  let audio = 0;
  av.getTotalTrackInfo = () => [{ type: 'AUDIO', index: 0, extra_info: '{"language":"eng"}' }, { type: 'AUDIO', index: 2, extra_info: '{"language":"deu"}' }];
  av.getCurrentStreamInfo = () => [{ type: 'AUDIO', index: audio, extra_info: audio === 2 ? '{"language":"deu"}' : '{"language":"eng"}' }];
  av.setSelectTrack = (type, i) => {
    if (av.getState() !== 'PLAYING') throw new Error('PLAYER_ERROR_INVALID_STATE');
    av.calls.push(['setSelectTrack', type, i]);
    audio = i;
  };
  const P = await player(av, { 'f1tv.settings': JSON.stringify({ audio: 'deu' }) });
  await P.load({ url: 'https://cdn/single.m3u8', licenseUrl: '', multiFeed: false, info: { dynamic: false } }, null);
  await new Promise(setImmediate);
  assert.deepEqual(av.calls.filter((c) => c[0] === 'setSelectTrack'), [['setSelectTrack', 'AUDIO', 2]]);
});

test('commentary already applied in READY is not selected again once playing', async () => {
  const av = fakeAvPlay();
  let audio = 0;
  av.getTotalTrackInfo = () => [{ type: 'AUDIO', index: 0, extra_info: '{"language":"eng"}' }, { type: 'AUDIO', index: 2, extra_info: '{"language":"deu"}' }];
  av.getCurrentStreamInfo = () => [{ type: 'AUDIO', index: audio, extra_info: audio === 2 ? '{"language":"deu"}' : '{"language":"eng"}' }];
  av.setSelectTrack = (type, i) => { av.calls.push(['setSelectTrack', type, i]); audio = i; };
  const P = await player(av, { 'f1tv.settings': JSON.stringify({ audio: 'deu' }) });
  await P.load({ url: 'https://cdn/single.m3u8', licenseUrl: '', multiFeed: false, info: { dynamic: false } }, null);
  await new Promise(setImmediate);
  assert.equal(av.calls.filter((c) => c[0] === 'setSelectTrack').length, 1);
});

test('authorized encrypted HDR uses native playback and the prepared HLG manifest', async () => {
  const av=fakeAvPlay();
  const P=await player(av,undefined,()=>Promise.resolve());
  P.videos.forEach(v=>{v.play=()=>Promise.resolve();});
  let prepared;
  P.context.StreamProxy.hdrManifest=async s=>{prepared=s;return {url:'http://127.0.0.1:18765/vod/hlg.mpd',subtitles:[]};};
  const s={url:'https://cdn/hdr.m3u8',hdr:true,hdrEncrypted:true,widevineManifestUrl:'https://cdn/sdr.mpd',licenseUrl:'https://lic/wv',info:{dynamic:false}};
  await P.load(s,12);
  assert.equal(P.engineName(),'avplay');
  assert.equal(prepared,s);
  assert.equal(av.calls.find(c=>c[0]==='open')[1],'http://127.0.0.1:18765/vod/hlg.mpd');
});

test('native HDR shows its subtitles itself, at the player position, and switches them off', async () => {
  // AVPlay's own renderer loops over one segment's lines above 1080p: the app reads the segments.
  const doc = '<?xml version="1.0"?><tt xmlns="http://www.w3.org/ns/ttml" ttp:timeBase="media"><body><div>' +
    '<p begin="10:00:01.000" end="10:00:03.000">First line</p><p begin="10:00:04.000" end="10:00:05.500">Second<br/>line</p></div></body></tt>';
  const fetched = [];
  const av = fakeAvPlay();
  const P = await player(av, { 'f1tv.settings': JSON.stringify({ subtitles: 'en' }) }, () => Promise.resolve(), {
    fetch: async (url) => {
      fetched.push(url);
      return url.includes('/subs/') ? { ok: true, arrayBuffer: async () => Uint8Array.from(Buffer.from('\0\0mdat' + doc)).buffer } : { ok: true };
    }
  });
  const shown = [];
  P.on('subtitle', (s) => shown.push(s));
  const subtitles = [{ lang: 'eng', base: 'https://cdn/subs/', id: 'S1', media: 'seg_$RepresentationID$_$Number$.mp4',
    timescale: 1000, offset: 36000000, startNumber: 1, runs: [{ t: 36000000, d: 6000, r: 9 }] }];
  P.context.StreamProxy.hdrManifest = async () => ({ url: 'http://127.0.0.1:18765/vod/hlg.mpd', subtitles });
  av.time = 1500;
  await P.load({ url: 'https://cdn/hdr.m3u8', hdr: true, hdrEncrypted: true, licenseUrl: 'https://lic/wv', info: { dynamic: false } }, null);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(P.tracks().text.map((t) => t.lang), ['eng']);
  assert.equal(fetched.filter((u) => u.includes('/subs/'))[0], 'https://cdn/subs/seg_S1_1.mp4');
  assert.equal(shown.at(-1).text, 'First line');
  av.time = 4200;
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(shown.at(-1).text, 'Second\nline');
  P.setSubtitles('');
  assert.equal(shown.at(-1), null);
  await P.unload();
});

test('AVPlay subtitles: lines resent at a segment boundary are not flashed again, but come back after a seek', async () => {
  const av = fakeAvPlay();
  const P = await player(av);
  const shown = [];
  P.on('subtitle', (s) => shown.push(s.text));
  await P.load(REPLAY, null);
  const say = (text) => av.listener.onsubtitlechange(2000, text + '\u0000');
  say('one'); say('two');
  // The next segment repeats its earlier cues before the new one.
  say('one'); say('two'); say('three');
  assert.deepEqual(shown, ['one', 'two', 'three']);
  P.seekTo(100);
  say('two');
  assert.deepEqual(shown, ['one', 'two', 'three', 'two']);
});

test('SDR replays are locked to their top quality; live, HDR and stall-prone starts are not', async () => {
  const LADDER = [512000, 911360, 2048000, 3645440, 6144000];
  const replay = Object.assign({}, REPLAY, { info: Object.assign({}, REPLAY.info, { videoBitrates: LADDER }) });
  const adaptive = (av) => av.calls.find((c) => c[0] === 'setStreamingProperty')[2];
  const av = fakeAvPlay({ duration: 6163000 });
  await (await player(av)).load(replay, null);
  assert.equal(adaptive(av), 'BITRATES=6144000~12288000|STARTBITRATE=HIGHEST');
  const live = fakeAvPlay();
  await (await player(live)).load(Object.assign({}, LIVE, { info: Object.assign({}, LIVE.info, { videoBitrates: LADDER }) }), null);
  assert.equal(adaptive(live), 'STARTBITRATE=HIGHEST');
  const slow = fakeAvPlay({ duration: 6163000 });
  await (await player(slow, { 'f1tv.startLevel': '1' })).load(replay, null);
  assert.equal(adaptive(slow), 'STARTBITRATE=AVERAGE');
  const unknown = fakeAvPlay({ duration: 6163000 });
  await (await player(unknown)).load(REPLAY, null);   // no ladder known: as before
  assert.equal(adaptive(unknown), 'STARTBITRATE=HIGHEST');
});

test('a stall at the locked quality reopens the replay where it was, with AVPlay choosing again', async () => {
  const av = fakeAvPlay({ duration: 6163000 });
  const timers = [];
  const P = await player(av, {}, undefined, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
  const replay = Object.assign({}, REPLAY, { info: Object.assign({}, REPLAY.info, { videoBitrates: [2048000, 6144000] }) });
  await P.load(replay, null);
  const realNow = Date.now;
  const stall = async (offset) => {
    Date.now = () => realNow() + offset;   // well past the start's quiet period
    try {
      av.listener.onbufferingstart();
      timers.filter((t) => t.ms === 2000).at(-1).fn();   // still buffering 2 s later
      await new Promise((r) => setImmediate(r));
    } finally { Date.now = realNow; }
  };
  av.listener.oncurrentplaytime(754000);
  await stall(60000);
  const opens = av.calls.filter((c) => c[0] === 'open');
  assert.equal(opens.length, 2);
  assert.equal(opens[1][1], opens[0][1]);
  const props = av.calls.filter((c) => c[0] === 'setStreamingProperty').map((c) => c[2]);
  assert.equal(props.at(-1), 'STARTBITRATE=AVERAGE');
  assert.deepEqual(av.calls.filter((c) => c[0] === 'seekTo').at(-1), ['seekTo', 754000]);
  assert.ok(names(av).lastIndexOf('stop') < names(av).lastIndexOf('open'));
  // A stall once it is no longer locked does not reopen it again.
  await stall(120000);
  assert.equal(av.calls.filter((c) => c[0] === 'open').length, 2);
});

test('brief buffering is not a stall: the next start keeps the top quality and the lock stays', async () => {
  const av = fakeAvPlay({ duration: 6163000 });
  const timers = [], store = {};
  const P = await player(av, store, undefined, { setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; } });
  const replay = Object.assign({}, REPLAY, { info: Object.assign({}, REPLAY.info, { videoBitrates: [2048000, 6144000] }) });
  await P.load(replay, null);
  const realNow = Date.now;
  Date.now = () => realNow() + 30000;
  try {
    av.listener.onbufferingstart();
    av.listener.onbufferingcomplete();   // a 100 ms blip
  } finally { Date.now = realNow; }
  const check = timers.filter((t) => t.ms === 2000).at(-1);
  assert.equal(check.cleared, true);
  assert.equal(store['f1tv.startLevel'], undefined);
  assert.equal(av.calls.filter((c) => c[0] === 'open').length, 1);
});

test('live native HDR opens the helper\'s live manifest with the HLG video, time-shifted like SDR live', async () => {
  const av = fakeAvPlay({ liveWindow: '1000|2000' });
  const P = await player(av, { 'f1tv.settings': JSON.stringify({ audio: 'deu' }) });
  let asked = null;
  P.context.StreamProxy.hdrManifest = async () => { throw new Error('the replay builder is not for live'); };
  P.context.StreamProxy.hdrLive = async (s, shift, langs) => { asked = { shift, langs }; return { url: 'http://127.0.0.1:18765/mpd?u=x&hdr=1&notext=1', subtitles: [] }; };
  const s = Object.assign({}, LIVE, { url: 'https://cdn/live/master.m3u8', hdr: true, hdrEncrypted: true, widevineManifestUrl: LIVE.url, startDelay: 600 });
  await P.load(s, null);
  assert.equal(P.engineName(), 'avplay');
  assert.deepEqual(JSON.parse(JSON.stringify(asked)), { shift: 600, langs: { audio: 'deu', text: '', surround: true } });
  assert.equal(av.calls.find((c) => c[0] === 'open')[1], 'http://127.0.0.1:18765/mpd?u=x&hdr=1&notext=1');
  assert.equal(P.isLive(), true);
  assert.equal(av.calls.filter((c) => c[0] === 'setStreamingProperty')[0][2], 'STARTBITRATE=HIGHEST');   // never locked
});

test('Chromecast\'s cenc stream plays on Shaka, with its licence; the usual cbcs stream stays on AVPlay', async () => {
  const P = await player(fakeAvPlay({ duration: 6163000 }), undefined, () => Promise.resolve());
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); });
  await P.load(Object.assign({}, REPLAY, { cenc: true, multiFeed: true }), 600);
  assert.equal(P.engineName(), 'shaka');
  assert.deepEqual(JSON.parse(JSON.stringify(P.configs.at(-1).drm)), { servers: { 'com.widevine.alpha': REPLAY.licenseUrl } });
  await P.load(REPLAY, 600);
  assert.equal(P.engineName(), 'avplay');
});

test('the first cenc video, stalled before any data (readyState 1), is loaded once more; a clear one still buffering is not', async () => {
  for (const [cenc, readyState, reloads] of [[true, 1, 1], [false, 1, 0], [true, 4, 1]]) {
    let loads = 0;
    const timers = [];
    const P = await player(fakeAvPlay(), undefined, () => { loads++; return Promise.resolve(); },
      { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
    P.forceEngine = 'shaka';
    Object.assign(P.videos[0], { readyState, play: () => Promise.resolve(), getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
    await P.load({ url: 'https://cdn/x.mpd', licenseUrl: 'https://lic', multiFeed: true, cenc, hdr: !cenc, info: { dynamic: false } }, 600);
    freezeChecks(timers)(5000);
    await new Promise(setImmediate);
    assert.equal(loads, 1 + reloads, JSON.stringify({ cenc, readyState }));
  }
});

test('decoded frames for the start watch: Shaka\'s count (also 0 while seeking at readyState 3), none on AVPlay', async () => {
  const P = await player(fakeAvPlay({ duration: 6163000 }), undefined, () => Promise.resolve());
  assert.equal(P.decodedFrames(), null, 'nothing loaded');
  let frames = 0;
  // The frozen TS start on the TV: stuck seeking at 2.13 s, readyState 3, not one frame.
  P.videos.forEach((v) => Object.assign(v, { play: () => Promise.resolve(), readyState: 3, seeking: true, currentTime: 2.13,
    getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }) }));
  P.forceEngine = 'shaka';
  await P.load({ url: 'https://cdn/x.m3u8', multiFeed: true, info: { dynamic: false } }, null);
  assert.equal(P.decodedFrames(), 0);
  frames = 25;
  assert.equal(P.decodedFrames(), 25);
  delete P.videos[0].getVideoPlaybackQuality;
  assert.equal(P.decodedFrames(), null, 'no count at all');
  P.forceEngine = null;
  await P.load(REPLAY, 600);
  assert.equal(P.engineName(), 'avplay');
  assert.equal(P.decodedFrames(), null);
});

test('cenc feed switches load in place instead of preloading beside the playing feed', async () => {
  const urls = [];
  const P = await player(fakeAvPlay(), undefined, (url) => { urls.push(url); return Promise.resolve(); });
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); });
  const feed = (n) => Object.assign({}, REPLAY, { url: 'https://cdn/' + n + '.mpd', cenc: true, multiFeed: true });
  await P.load(feed('main'), 600);
  await P.switchTo(feed('onboard'), 610);
  assert.equal(P.engineName(), 'shaka');
  assert.deepEqual(urls, ['https://cdn/main.mpd', 'https://cdn/onboard.mpd']);
  assert.equal(P.stream().url, 'https://cdn/onboard.mpd');
  assert.notEqual(P.videos[1].muted, true, 'the second element (preloading) was never used');
});

test('live cenc uses Shaka DVR directly; an explicitly selected native cenc fallback uses the helper', async () => {
  const av = fakeAvPlay();
  const P = await player(av, undefined, () => Promise.resolve());
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); });
  await P.load(Object.assign({}, LIVE, { cenc: true }), 600);
  assert.equal(P.engineName(), 'shaka');
  assert.equal(names(av).includes('open'), false);
  await P.load(Object.assign({}, LIVE, { cenc: true, cencAvplay: true, startDelay: 600 }), null);
  assert.equal(P.engineName(), 'avplay');
  assert.match(av.calls.find((c) => c[0] === 'open')[1], /&shift=600&audio=eng$/);
  assert.ok(names(av).includes('setDrm'));
});

test('player uses saved browser EME evidence without issuing a launch probe, and clears native crash state on unload', async () => {
  let supported = null, ended = 0;
  const P = await player(fakeAvPlay(), undefined, undefined, {
    Caps: { browser: () => supported, crashEnd: () => { ended++; } },
    navigator: { requestMediaKeySystemAccess: () => { throw Error('player must not probe at launch'); } }
  });
  assert.equal(P.cencCapable(), true, 'unknown tries cenc optimistically until the delayed strict probe');
  supported = true; assert.equal(P.cencCapable(), true);
  supported = false; assert.equal(P.cencCapable(), false);
  await P.load(LIVE, null);
  const before = ended;
  await P.unload();
  assert.equal(ended, before + 1);
});

test('a Shaka start whose play() never resolves still finishes loading, so the app\'s start watch runs', async () => {
  const timers = [];
  const P = await player(fakeAvPlay(), undefined, () => Promise.resolve(),
    { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 0; } });
  P.forceEngine = 'shaka';
  Object.assign(P.videos[0], { readyState: 1, currentTime: 0, play: () => new Promise(() => {}),
    buffered: { length: 0 }, getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
  let done = false;
  const loading = P.load({ url: 'https://cdn/tm.m3u8', licenseUrl: '', multiFeed: true, hdr: true, hlsAes: true, info: { dynamic: true } }, null)
    .then(() => { done = true; });
  await new Promise(setImmediate);
  assert.equal(done, false);
  timers.filter((t) => t.ms === 3000).forEach((t) => t.fn());
  await loading;
  assert.equal(done, true);
});

test('Dolby Digital 5.1 never plays beside another stream: switches to or from it stop the playing feed first', async () => {
  const urls = [];
  const P = await player(fakeAvPlay(), undefined, (url) => { urls.push(url); return Promise.resolve(); });
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); });
  const hls = (n, codecs) => Object.assign({}, REPLAY, { url: 'https://cdn/' + n + '.m3u8', licenseUrl: '', multiFeed: true,
    info: { dynamic: false, offer: { kind: 'hls', variants: codecs.map((c) => ({ codecs: c + ',hvc1.2.4.L153.B0' })) } } });
  const stereo = hls('international', ['mp4a.40.2']), live = hls('f1live', ['mp4a.40.2', 'ac-3']), onboard = hls('onboard', ['mp4a.40.2']);
  P.context.variants = [{ id: 1, active: true, audioCodec: 'mp4a.40.2', channelsCount: 2 }];
  await P.load(stereo, 600);
  assert.equal(P.switchKind(onboard), 'swap', 'stereo to stereo: loaded beside the playing feed');
  // Release builds don't fill info.offer (diagnostics only): the master's own flag decides; no facts at all: reopen.
  assert.equal(P.switchKind(Object.assign({}, onboard, { info: { dynamic: false, surround: true } })), 'reopen');
  assert.equal(P.switchKind(Object.assign({}, onboard, { info: undefined })), 'reopen');
  assert.equal(P.switchKind(live), 'reopen', 'to a master offering 5.1');
  await P.switchTo(live, 610);
  assert.notEqual(P.videos[1].muted, true, 'the second element (preloading) was never used');
  // Playing the 5.1 now: away from it, the same.
  P.context.variants = [{ id: 2, active: true, audioCodec: 'ac-3', channelsCount: 6 }];
  assert.equal(P.switchKind(onboard), 'reopen', 'from a playing 5.1 stream');
  await P.switchTo(onboard, 620);
  assert.deepEqual(urls, ['https://cdn/international.m3u8', 'https://cdn/f1live.m3u8', 'https://cdn/onboard.m3u8']);
  assert.equal(P.stream().url, 'https://cdn/onboard.m3u8');
});

test('BACK while a reopening switch waits for the previous player to close: the new feed never starts', async () => {
  const urls = [];
  const P = await player(fakeAvPlay(), undefined, (url) => { urls.push(url); return Promise.resolve(); });
  P.videos.forEach((v) => { v.play = () => Promise.resolve(); });
  const live = Object.assign({}, REPLAY, { url: 'https://cdn/f1live.m3u8', licenseUrl: '', multiFeed: true, info: { dynamic: false, surround: true } });
  const intl = Object.assign({}, REPLAY, { url: 'https://cdn/intl.m3u8', licenseUrl: '', multiFeed: true, info: { dynamic: false } });
  await P.load(intl, 600);
  // The playing Shaka players take a while to unload.
  let release;
  P.context.shakaPlayers.forEach((p) => { p.unload = () => new Promise((r) => { release = r; }); });
  const sw = P.switchTo(live, 610).then(() => 'loaded', (e) => e.message);
  await new Promise((r) => setTimeout(r, 10));
  P.unload();   // the viewer leaves
  release();
  P.context.shakaPlayers.forEach((p) => { p.unload = () => Promise.resolve(); });
  assert.equal(await sw, 'cancelled');
  assert.deepEqual(urls, ['https://cdn/intl.m3u8'], 'the new feed was never opened');
});

/** Samsung's webapis.appcommon as far as the screensaver goes: what the app asked for ('off' / 'on'). */
function fakeAppCommon() {
  const asked = [];
  return { asked, last: () => asked[asked.length - 1],
    AppCommonScreenSaverState: { SCREEN_SAVER_OFF: 0, SCREEN_SAVER_ON: 1 },
    setScreenSaver: (state) => { asked.push(state === 0 ? 'off' : 'on'); } };
}

/** The player with its repeating timers in the test's hands: tick() is time passing, every running timer fires once. */
async function withTimers(av, shakaLoad, saver) {
  const intervals = new Map();
  let id = 0;
  const P = await player(av, undefined, shakaLoad, { webapis: { avplay: av, appcommon: saver },
    setInterval: (fn) => { intervals.set(++id, fn); return id; }, clearInterval: (i) => intervals.delete(i) });
  const tick = () => [...intervals.values()].forEach((fn) => fn());
  return { P, tick, aMinute: () => { for (let i = 0; i < 6; i++) tick(); } };
}

test('the TV\'s screensaver is held off while the picture moves, and allowed again once it stands still (AVPlay)', async () => {
  const av = fakeAvPlay(), saver = fakeAppCommon();
  const { P, tick, aMinute } = await withTimers(av, undefined, saver);
  let ms = 0;
  const plays = () => { ms += 10000; av.listener.oncurrentplaytime(ms); tick(); };   // ten seconds of playback
  aMinute();
  assert.equal(saver.last(), undefined, 'nothing asked before anything plays (the TV allows it by itself)');
  await P.load(LIVE, null);
  plays(); plays();
  assert.equal(saver.last(), 'off', 'playing');
  await P.switchTo(Object.assign({}, LIVE, { url: LIVE.url.replace('Main', 'OBC') }), null);
  plays(); plays();
  assert.equal(saver.last(), 'off', 'playing after a feed switch');
  P.togglePause(); aMinute();
  assert.equal(saver.last(), 'on', 'paused by the viewer');
  P.togglePause(); plays(); plays();
  assert.equal(saver.last(), 'off', 'playing again');
  av.listener.onerror('PLAYER_ERROR_CONNECTION_FAILED'); aMinute();
  assert.equal(saver.last(), 'on', 'playback stopped with an error');
  await P.load(LIVE, null); plays(); plays();
  assert.equal(saver.last(), 'off');
  P.context.document.hidden = true;
  P.context.document.fire('visibilitychange');
  assert.equal(saver.last(), 'on', 'the app went to the background (its timers stop there)');
  P.context.document.hidden = false; plays(); plays();
  assert.equal(saver.last(), 'off');
  await P.unload(); aMinute();
  assert.equal(saver.last(), 'on', 'the viewer left the player');
});

test('the screensaver follows the picture on Shaka too: a video the TV paused itself, a start that never moves', async () => {
  const saver = fakeAppCommon();
  const { P, tick, aMinute } = await withTimers(fakeAvPlay(), () => Promise.resolve(), saver);
  P.forceEngine = 'shaka';
  P.videos.forEach((v) => videoFake(v, () => 30));
  const [a] = P.videos;
  await P.load(FEED, null);
  await a.play();
  const plays = () => { a.currentTime += 10; tick(); };
  plays(); plays();
  assert.equal(saver.last(), 'off');
  a.paused = true; aMinute();                      // stopped without the viewer pausing (a play() the TV refused)
  assert.equal(saver.last(), 'on');
  a.paused = false; plays(); plays();
  assert.equal(saver.last(), 'off');
  await P.load(Object.assign({}, FEED, { url: FEED.url.replace('x', 'y') }), null);
  aMinute();
  assert.equal(saver.last(), 'on', 'a start whose picture never moves allows it');
});

test('the archive\'s old races on AVPlay: two-letter codes, "zxx" and "cfx" are the app\'s languages, each plays when chosen (#8)', async () => {
  // F1's 2008 Canadian GP: FX (track sound, the default), Spanish, German, English, as AVPlay lists them.
  const track = (index, language) => ({ type: 'AUDIO', index, extra_info: JSON.stringify({ language, channels: '2', bit_rate: '123686' }) });
  const av = fakeAvPlay();
  let playing = 1;
  av.getTotalTrackInfo = () => [track(1, 'zxx'), track(2, 'es'), track(3, 'de'), track(4, 'en')];
  av.getCurrentStreamInfo = () => [track(playing, ['', 'zxx', 'es', 'de', 'en'][playing])];
  av.setSelectTrack = (type, i) => { if (type === 'AUDIO') playing = i; };
  const P = await player(av);
  await P.load({ url: 'https://ott-video-fer-cf.formula1.com/archive/2008/index.m3u8', licenseUrl: '', multiFeed: false, info: { dynamic: false } }, null);
  assert.deepEqual(Array.from(P.tracks().audio, (a) => a.lang), ['fx', 'spa', 'deu', 'eng']);
  for (const [want, lang] of [['eng', 'eng'], ['fx', 'fx'], ['deu', 'deu'], ['spa', 'spa']]) {
    P.setAudio(want);
    assert.equal(P.playingAudio(), lang, want);
  }
  // The DASH ones (2007 Australia on the TV, 2026-12-05): English as "eng", the track sound as "cfx".
  const dash = fakeAvPlay();
  let on = 1;
  dash.getTotalTrackInfo = () => [track(1, 'eng'), track(2, 'cfx')];
  dash.getCurrentStreamInfo = () => [track(on, ['', 'eng', 'cfx'][on])];
  dash.setSelectTrack = (type, i) => { if (type === 'AUDIO') on = i; };
  const Q = await player(dash);
  await Q.load({ url: 'https://ott-video-fer-cf.formula1.com/archive/2007/index.mpd', licenseUrl: '', multiFeed: false, info: { dynamic: false } }, null);
  assert.deepEqual(Array.from(Q.tracks().audio, (a) => a.lang), ['eng', 'fx']);
  Q.setAudio('fx');
  assert.equal(Q.playingAudio(), 'fx');
});

