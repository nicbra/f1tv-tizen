const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

/**
 * Loads api.js with a fetch that answers from `route(url, init)`, which returns
 * { status, body } (objects are sent as JSON). Every request is recorded.
 */
function api(route, globals) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init: init || {} });
    const r = (route && await route(url, init || {})) || { status: 404, body: { message: 'not found' } };
    if (r === HANG) return new Promise(() => {});
    const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return { ok: (r.status || 200) < 400, status: r.status || 200, text: async () => text, url: r.url || url,
      headers: { get: (k) => (r.headers || {})[k] || null } };
  };
  const context = vm.createContext({ fetch, URL, encodeURIComponent, Date, setTimeout, clearTimeout, ...globals });
  vm.runInContext(readFileSync('app/js/api.js', 'utf8'), context);
  return { F1Api: context.F1Api, calls };
}

// A route answer for a request that never completes.
const HANG = Symbol('hang');

// The vm has its own Object/Array prototypes; compare plain copies.
const plain = (v) => JSON.parse(JSON.stringify(v));

test('http returns parsed JSON and an empty body as null', async () => {
  const { F1Api } = api((url) => url.endsWith('/a') ? { body: { x: 1 } } : { body: '' });
  assert.deepEqual(plain(await F1Api.http('https://f1tv.formula1.com/a')), { x: 1 });
  assert.equal(await F1Api.http('https://f1tv.formula1.com/b'), null);
});

test('http turns error answers into errors with the API message and status', async () => {
  const { F1Api } = api(() => ({ status: 403, body: { resultObj: { message: 'Not entitled' } } }));
  await assert.rejects(F1Api.http('https://f1tv.formula1.com/x'), (e) => e.message === 'Not entitled' && e.status === 403);
  const { F1Api: other } = api(() => ({ status: 502, body: '<html>bad gateway</html>' }));
  await assert.rejects(other.http('https://f1tv.formula1.com/x'), /HTTP 502/);
});

test('an F1 TV request that never answers fails after 20 s as a network problem (it held the app\'s start)', async () => {
  const timers = [];
  const { F1Api } = api(() => HANG, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {} });
  const asked = F1Api.page(395).then(() => 'answered', (e) => e);
  await new Promise((r) => setImmediate(r));
  const deadline = timers.find((t) => t.ms >= 15000 && t.ms <= 30000);
  assert.ok(deadline, 'a deadline is set');
  deadline.fn();
  const e = await asked;
  assert.match(String(e && e.message), /no answer/);
  assert.equal(e.failure, 'transient');
  assert.equal(e.diag.code, 'NETWORK_ERROR');
});

test('refreshConfig takes the API versions from the config, ignoring malformed ones', async () => {
  const { F1Api } = api(() => ({ body: { apiConfig: { playAPIVersion: '3.1', videoAPIVersion: '4/../evil' } } }));
  await F1Api.refreshConfig();
  assert.equal(F1Api.state.playApi, '3.1');
  assert.equal(F1Api.state.videoApi, '4.0');
});

test('login fetches the entitlement and location with the subscription token', async () => {
  const { F1Api, calls } = api((url) => {
    if (url.includes('/USER/ENTITLEMENT')) return { body: { resultObj: { entitlementToken: 'ENT' } } };
    if (url.includes('/USER/LOCATION')) return { body: { resultObj: { userLocation: [{ entitlement: 'PRO', groupId: 7 }] } } };
  });
  await F1Api.login('ASC');
  assert.equal(F1Api.state.ascendon, 'ASC');
  assert.equal(F1Api.state.entitlement, 'ENT');
  assert.equal(F1Api.state.location.groupId, 7);
  assert.equal(calls[0].init.headers.ascendontoken, 'ASC');
  assert.match(calls[1].url, /\/1\.0\/R\/ENG\/WEB_DASH\/ALL\/USER\/LOCATION$/);
  assert.equal(calls[1].init.headers.entitlementtoken, 'ENT');
});

test('F1\'s own refusals may be shown on the TV (forViewer), also inside a 200 answer; bare HTTP statuses may not', async () => {
  const shown = async (h, call) => { try { await call(h.F1Api); } catch (e) { return [e.message, e.forViewer]; } return null; };
  const auth = (h) => { h.F1Api.state.ascendon = 'ASC'; h.F1Api.state.entitlement = 'ENT'; return h; };
  assert.deepEqual(await shown(api(() => ({ status: 403, body: { resultObj: { message: 'Not entitled' } } })), (F) => F.http('https://f1tv.formula1.com/x')),
    ['Not entitled', true]);
  assert.deepEqual(await shown(api(() => ({ status: 502, body: '<html>bad gateway</html>' })), (F) => F.http('https://f1tv.formula1.com/x')),
    ['HTTP 502', false]);
  // F1's internal texts are no refusal: a 500's stream rule, a 400 (2026-12-02: they reached the screen).
  assert.deepEqual(await shown(api(() => ({ status: 500, body: { message: 'Failed to evaluate stream rule' } })), (F) => F.http('https://f1tv.formula1.com/x')),
    ['Failed to evaluate stream rule', false]);
  assert.deepEqual(await shown(api(() => ({ status: 400, body: { message: 'Invalid request' } })), (F) => F.http('https://f1tv.formula1.com/x')),
    ['Invalid request', false]);
  // PLAY answering 200 with F1's message and no stream, on every platform.
  assert.deepEqual(await shown(auth(api(() => ({ body: { message: 'Not available in your region' } }))), (F) => F.play('1000010403')),
    ['Not available in your region', true]);
  assert.deepEqual(await shown(auth(api(() => ({ body: {} }))), (F) => F.play('1000010403')), ['No stream returned', false]);
  assert.deepEqual(await shown(api(() => ({ body: { resultObj: { message: 'Device limit reached' } } })), (F) => F.login('ASC')),
    ['Device limit reached', true]);
});

test('a 200 answer without an entitlement token fails sign-in with the API message, not a TypeError', async () => {
  const fault = api(() => ({ body: { resultObj: { message: 'Device limit reached' } } }));
  await assert.rejects(fault.F1Api.login('ASC'), /Device limit reached/);
  const empty = api(() => ({ body: {} }));
  await assert.rejects(empty.F1Api.login('ASC'), /no entitlement token/);
  for (const h of [fault.F1Api, empty.F1Api]) assert.ok(!h.state.entitlement, 'no entitlement was stored');
});

test('pages use the location entitlement and group, and anonymous access before sign-in', async () => {
  const { F1Api, calls } = api(() => ({ body: { resultObj: { containers: [{ id: 1 }] } } }));
  assert.equal((await F1Api.page(395)).length, 1);
  assert.match(calls[0].url, /\/2\.0\/A\/ENG\/WEB_DASH\/ALL\/PAGE\/395\/F1_TV_Pro_Annual\/2$/);
  F1Api.state.ascendon = 'ASC';
  F1Api.state.location = { entitlement: 'PRO', groupId: 0 };
  await F1Api.page(493);
  assert.match(calls[1].url, /\/2\.0\/R\/ENG\/WEB_DASH\/ALL\/PAGE\/493\/PRO\/0$/);
  assert.equal(calls[1].init.headers.ascendontoken, 'ASC');
});

test('pageByUri accepts both API paths and full URLs', async () => {
  const { F1Api, calls } = api(() => ({ body: { resultObj: {} } }));
  assert.deepEqual(plain(await F1Api.pageByUri('/2.0/R/ENG/WEB_DASH/ALL/PAGE/1/x/2')), []);
  await F1Api.pageByUri('https://f1tv.formula1.com/2.0/R/ENG/WEB_DASH/ALL/PAGE/2/x/2');
  assert.equal(calls[0].url, 'https://f1tv.formula1.com/2.0/R/ENG/WEB_DASH/ALL/PAGE/1/x/2');
  assert.equal(calls[1].url, 'https://f1tv.formula1.com/2.0/R/ENG/WEB_DASH/ALL/PAGE/2/x/2');
});

test('video rejects when the content is not found', async () => {
  const { F1Api } = api(() => ({ body: { resultObj: { containers: [] } } }));
  await assert.rejects(F1Api.video(123), /Video not found/);
});

test('play tries the TV platform first and falls back to the web platform', async () => {
  const { F1Api, calls } = api((url) => url.includes('/BIG_SCREEN_DASH/')
    ? { status: 400, body: { message: 'Platform not allowed' } }
    : { body: { resultObj: { url: 'https://cdn/x.mpd', streamType: 'DASHWV', laURL: 'https://lic/wv' } } });
  F1Api.state.ascendon = 'ASC';
  F1Api.state.entitlement = 'ENT';
  const s = await F1Api.play('1000010403', 'ch1');
  assert.equal(s.url, 'https://cdn/x.mpd');
  assert.equal(s.platform, 'WEB_DASH');
  assert.equal(s.licenseUrl, 'https://lic/wv');
  assert.match(calls[0].url, /\/3\.0\/R\/ENG\/BIG_SCREEN_DASH\/ALL\/CONTENT\/PLAY\?contentId=1000010403&player=player_bm&channelId=ch1$/);
  assert.match(calls[0].init.headers['x-f1-device-info'], /os=tizen/);
});

test('play builds the license URL when the answer has none, and passes the DRM token', async () => {
  const { F1Api } = api(() => ({ body: { resultObj: { url: 'https://cdn/x.mpd', streamType: 'SDR_HD_DASHWV', entitlementToken: 'STREAM_ENT', drmToken: 'DRM' } } }));
  F1Api.state.ascendon = 'ASC';
  F1Api.state.entitlement = 'ENT';
  const s = await F1Api.play('42');
  assert.equal(s.licenseUrl, 'https://f1tv.formula1.com/2.0/R/ENG/BIG_SCREEN_DASH/ALL/CONTENT/LA/widevine?contentId=42');
  assert.equal(s.licenseHeaders.entitlementtoken, 'STREAM_ENT');
  assert.equal(s.licenseHeaders.customdata, 'DRM');
  assert.equal(s.licenseHeaders.ascendontoken, 'ASC');
});

test('play leaves clear streams without a license URL and reports the first error when all fail', async () => {
  const { F1Api } = api(() => ({ body: { resultObj: { url: 'https://cdn/x.m3u8', streamType: 'HLS' } } }));
  assert.equal((await F1Api.play('1')).licenseUrl, '');
  const { F1Api: failing } = api((url) => ({ status: 403, body: { message: url.includes('BIG_SCREEN') ? 'first' : 'second' } }));
  await assert.rejects(failing.play('1'), /first/);
});

const HDR = { url: 'https://cdn/hdr.m3u8?token=1', streamType: 'HDR_UHD_CMAF' };
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=20000000,VIDEO-RANGE=HLG\n2160p.m3u8\n';
const SDR = { url: 'https://cdn/sdr.m3u8', streamType: 'SDR_HD_CMAF' };

function signedIn(route) {
  const result = api(route);
  Object.assign(result.F1Api.state, { ascendon: 'ASC', entitlement: 'ENT', location: { entitlement: 'PREMIUM' } });
  return result;
}

for (const opts of [undefined, { hdr: false }]) {
  test('play keeps the normal requests and result with ' + JSON.stringify(opts), async () => {
    const route = (url) => url.includes('/BIG_SCREEN_DASH/')
      ? { status: 400, body: { message: 'Platform not allowed' } } : { body: { resultObj: SDR } };
    const normal = signedIn(route);
    const expected = await normal.F1Api.play('42', 'ch1');
    const actual = signedIn(route);
    assert.deepEqual(plain(await actual.F1Api.play('42', 'ch1', opts)), plain(expected));
    assert.deepEqual(plain(actual.calls), plain(normal.calls));
    assert.equal(actual.calls.length, 2);
    assert.ok(actual.calls.every((c) => c.init.headers['x-f1-device-info'].startsWith('device=web;')));
  });
}

for (const key of ['', '#EXT-X-KEY:METHOD=NONE\n']) {
  test('play accepts clear Premium HDR after checking the master' + (key ? ' with METHOD=NONE' : ''), async () => {
    const { F1Api, calls } = signedIn((url) => ({ body: url === HDR.url ? MASTER + key : { resultObj: HDR } }));
    const stream = await F1Api.play('42', 'ch1', { hdr: true });
    assert.equal(stream.hdr, true);
    assert.equal(stream.url, HDR.url);
    assert.equal(stream.streamType, 'HDR_UHD_CMAF');
    assert.equal(stream.platform, 'BIG_SCREEN_DASH');
    assert.equal(stream.licenseUrl, '');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://f1tv.formula1.com/3.0/R/ENG/BIG_SCREEN_DASH/ALL/CONTENT/PLAY?contentId=42&player=player_bm&channelId=ch1');
    assert.deepEqual(plain(calls[0].init.headers), {
      ascendontoken: 'ASC', entitlementtoken: 'ENT', 'x-f1-device-info': 'device=tvos;'
    });
    assert.equal(calls[1].url, HDR.url);
    assert.deepEqual(plain(calls[1].init), {}); // CDN requests need no account tokens.
  });
}

for (const [name, answer, master] of [
  ['SDR answer', { body: { resultObj: SDR } }],
  ['license URL', { body: { resultObj: { ...HDR, laURL: 'https://lic/fairplay' } } }],
  ['alternate license URL', { body: { resultObj: { ...HDR, laUrl: 'https://lic/fairplay' } } }],
  ['non-HLS URL', { body: { resultObj: { ...HDR, url: 'https://cdn/hdr.mpd' } } }],
  ['encrypted master', { body: { resultObj: HDR } }, { body: MASTER + '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key"\n' }],
  ['session key', { body: { resultObj: HDR } }, { body: MASTER + '#EXT-X-SESSION-KEY:URI="skd://key",METHOD=SAMPLE-AES\n' }],
  ['key URI containing NONE', { body: { resultObj: HDR } }, { body: MASTER + '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key,METHOD=NONE,token"\n' }],
  ['mixed keys', { body: { resultObj: HDR } }, { body: MASTER + '#EXT-X-KEY:METHOD=NONE\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n' }],
  ['HTTP error', { status: 403, body: { message: 'Not entitled' } }],
  ['network error', new Error('offline')],
  ['malformed answer', { body: '{invalid' }],
  ['missing stream', { body: { resultObj: {} } }],
  ['master HTTP error', { body: { resultObj: HDR } }, { status: 403, body: MASTER }],
  ['master network error', { body: { resultObj: HDR } }, new Error('offline')],
  ['malformed master', { body: { resultObj: HDR } }, { body: '<html>error</html>' }]
]) {
  test('play falls back to the unchanged platform sequence after HDR ' + name, async () => {
    const route = (url) => url.includes('/BIG_SCREEN_DASH/')
      ? { status: 400, body: { message: 'Platform not allowed' } } : { body: { resultObj: SDR } };
    const normal = signedIn(route);
    const expected = await normal.F1Api.play('42', 'ch1');
    const { F1Api, calls } = signedIn((url, init) => {
      const response = url === HDR.url ? master : init.headers['x-f1-device-info'] === 'device=tvos;' ? answer : route(url);
      if (response instanceof Error) throw response;
      return response;
    });
    assert.deepEqual(plain(await F1Api.play('42', 'ch1', { hdr: true })), plain(expected));
    assert.equal(calls[0].init.headers['x-f1-device-info'], 'device=tvos;');
    assert.deepEqual(plain(calls.slice(master ? 2 : 1)), plain(normal.calls));
  });
}

// The app doesn't decide what an account may play: F1's answer does, whatever tier the location names.
for (const location of [{ entitlement: 'PRO' }, null, {}, { entitlement: '' }]) {
  test('play asks for HDR and uses F1\'s answer whatever the account tier: ' + JSON.stringify(location), async () => {
    const { F1Api, calls } = signedIn((url) => ({ body: url === HDR.url ? MASTER : { resultObj: HDR } }));
    F1Api.state.location = location;
    const stream = await F1Api.play('42', null, { hdr: true });
    assert.equal(calls[0].init.headers['x-f1-device-info'], 'device=tvos;');
    assert.equal(stream.hdr, true);
  });
}

test('a Premium HDR request that hangs gives way to the normal request after 8 s', async () => {
  const timers = [];
  const { F1Api, calls } = api((url, init) => (init.headers || {})['x-f1-device-info'] === 'device=tvos;'
    ? HANG : { body: { resultObj: SDR } }, { setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout() {} });
  Object.assign(F1Api.state, { ascendon: 'ASC', entitlement: 'ENT', location: { entitlement: 'PREMIUM' } });
  const playing = F1Api.play('42', null, { hdr: true });
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  timers.find((t) => t.ms === 8000).fn();
  const stream = await playing;
  assert.equal(stream.url, SDR.url);
  assert.equal(stream.hdr, undefined);
  assert.equal(calls[1].init.headers['x-f1-device-info'].startsWith('device=web;'), true);
});

test('menu collects every entry that links to a page, however deeply nested', async () => {
  const { F1Api } = api(() => ({ body: { resultObj: { containers: [
    { metadata: { label: 'Home' }, actions: [{ uri: '/2.0/A/ENG/WEB_DASH/ALL/PAGE/395/x/2' }] },
    { items: [{ metadata: { title: '2026 Season' }, actions: [{ uri: '/2.0/A/ENG/WEB_DASH/ALL/PAGE/9000/x/2' }] },
      { metadata: { label: 'Search' }, actions: [{ uri: '/search' }] }] }
  ] } } }));
  assert.deepEqual(plain(await F1Api.menu()), [
    { title: 'Home', uri: '/2.0/A/ENG/WEB_DASH/ALL/PAGE/395/x/2' },
    { title: '2026 Season', uri: '/2.0/A/ENG/WEB_DASH/ALL/PAGE/9000/x/2' }
  ]);
});

// additionalStreams as the video API sends them (2023-2026 replays; before 2023 WIF is the default feed and there is no PRES).
const stream = (title, identifier, channelId, extra) => Object.assign({ title, identifier, type: 'additional', channelId,
  playbackUrl: 'CONTENT/PLAY?' + (identifier === 'WIF' ? '' : 'channelId=' + channelId + '&') + 'contentId=1000006399' }, extra);

test('feedsFrom plays INTERNATIONAL as the main stream instead of by its channel, which F1 rejects', () => {
  const { F1Api } = api();
  const feeds = F1Api.feedsFrom({ additionalStreams: [
    stream('F1 LIVE', 'PRES', 1033, { default: true }), stream('INTERNATIONAL', 'WIF', 1025), stream('TRACKER', 'TRACKER', 1003),
    stream('VER', 'OBC', 1009, { type: 'obc', racingNumber: 1, teamName: 'Red Bull Racing', hex: '#3671C6',
      driverFirstName: 'Max', driverLastName: 'Verstappen' })
  ] });
  assert.deepEqual(plain(feeds.map((f) => [f.title, f.type, f.channelId])), [
    ['INTERNATIONAL', 'Broadcast', null], ['F1 LIVE', '', '1033'], ['TRACKER', '', '1003'], ['VER', 'Red Bull Racing', '1009']]);
  assert.deepEqual(plain(feeds[3]), { title: 'VER', type: 'Red Bull Racing', onboard: true, channelId: '1009', hex: '#3671C6',
    langs: [], full: 'Max Verstappen', num: '1' });
});

test('feedsFrom keeps an onboard whose playbackUrl names no channel, by its channelId', () => {
  const { F1Api } = api();
  const feeds = F1Api.feedsFrom({ additionalStreams: [stream('INTERNATIONAL', 'WIF', 1025),
    { title: 'VER', identifier: 'OBC', type: 'obc', channelId: 1009, racingNumber: 1, playbackUrl: 'CONTENT/PLAY?contentId=1' }] });
  assert.deepEqual(plain(feeds.map((f) => [f.title, f.channelId])), [['INTERNATIONAL', null], ['VER', 1009]]);
});

test('feedsFrom keeps the main feed alone for single-feed videos, and falls back to channelId without a playbackUrl', () => {
  const { F1Api } = api();
  assert.deepEqual(plain(F1Api.feedsFrom({})), [{ title: 'Main feed', type: 'Broadcast', channelId: null, langs: [] }]);
  const feeds = F1Api.feedsFrom({ additionalStreams: [{ title: 'MAIN', channelId: null }, { title: 'PIT LANE', channelId: 1002 }] });
  assert.deepEqual(plain(feeds.map((f) => [f.title, f.channelId])), [['Main feed', null], ['PIT LANE', 1002]]);
});

const event = (id, title, start, extra) => ({ id, metadata: Object.assign({ contentId: id, titleBrief: title, contentSubtype: 'REPLAY',
  emfAttributes: { Series: 'FORMULA 1', sessionStartDate: String(start), Meeting_Name: 'United States Grand Prix', MeetingKey: '1300' } }, extra) });

test('scheduleFrom reads the weekend schedule from the ALL group, sorted by start time', () => {
  const { F1Api } = api();
  const containers = [{ layout: 'hero' }, { layout: 'interactive_schedule', retrieveItems: { resultObj: { containers: [
    { eventName: 'F1', events: [event(9, 'Wrong group', 1)] },
    { eventName: 'ALL', events: [event(2, 'Qualifying', 2000, { contentSubtype: 'LIVE_EVENT', externalId: 'FOM_SESSION_11392' }), event(1, 'Practice 3', 1000, { contentSubtype: 'LIVE' }), { id: 3, metadata: { title: 'No time' } }] }
  ] } } }];
  const s = F1Api.scheduleFrom(containers);
  assert.equal(s.meeting, 'United States Grand Prix');
  assert.deepEqual(plain(s.events.map((e) => [e.contentId, e.title, e.start, e.subtype, e.series])), [
    [1, 'Practice 3', 1000, 'LIVE', 'FORMULA 1'], [2, 'Qualifying', 2000, 'LIVE_EVENT', 'FORMULA 1']]);
  assert.equal(s.events[1].houseId, 'FOM_SESSION_11392'); // links the parts of a pre-show / session / post-show
});

test('scheduleFrom keeps F1\'s description of an event only when it says more than the title', () => {
  const { F1Api } = api();
  const containers = [{ layout: 'interactive_schedule', retrieveItems: { resultObj: { containers: [{ eventName: 'ALL', events: [
    event(1, 'Practice 2', 1000, { longDescription: ' practice 2 ', shortDescription: 'Second practice under the lights' }),
    event(2, 'Qualifying', 2000, { longDescription: 'Qualifying' }),
    event(3, 'Race', 3000, { longDescription: '  The 58-lap season finale  ' })] }] } } }];
  assert.deepEqual(plain(F1Api.scheduleFrom(containers).events.map((e) => e.desc)), ['Second practice under the lights', '', 'The 58-lap season finale']);
});

test('scheduleFrom returns null for pages without a schedule', () => {
  const { F1Api } = api();
  assert.equal(F1Api.scheduleFrom([{ layout: 'hero' }]), null);
  assert.equal(F1Api.scheduleFrom(null), null);
});

const meeting = (key, name, start, extra) => ({ metadata: { title: name, emfAttributes: Object.assign({ MeetingKey: key, Meeting_Name: name,
  Meeting_Country_Name: 'Country ' + key, Championship_Meeting_Ordinal: key, Meeting_Start_Date: start }, extra) },
  actions: [{ uri: '/2.0/A/ENG/WEB_DASH/ALL/PAGE/' + key + '/x/2' }] });

test('seasonFrom lists each meeting once, in calendar order, with round and dates', () => {
  const { F1Api } = api();
  const list = (items) => ({ retrieveItems: { resultObj: { containers: items } } });
  const season = F1Api.seasonFrom([
    list([meeting('18', 'United States Grand Prix', '2026-10-23T00:00:00Z'), meeting('17', 'Singapore Grand Prix', '2026-10-09T00:00:00Z')]),
    list([meeting('18', 'United States Grand Prix', '2026-10-23T00:00:00Z'), { metadata: { emfAttributes: { MeetingKey: '99' } }, actions: [{ uri: '/video/1' }] }])
  ]);
  assert.deepEqual(plain(season.map((m) => [m.key, m.round, m.country])), [['17', '17', 'Country 17'], ['18', '18', 'Country 18']]);
  assert.equal(season[0].start, Date.parse('2026-10-09T00:00:00Z'));
});

test('seasonFrom carries the calendar card\'s facts: official name, circuit, track length, race laps', () => {
  const { F1Api } = api();
  const items = [meeting('22', 'Qatar Grand Prix', '2026-11-27T00:00:00+00:00', { Meeting_Official_Name: 'FORMULA 1 QATAR AIRWAYS QATAR GRAND PRIX 2026',
    Circuit_Short_Name: 'Lusail', Circuit_Location: 'Doha', Track_Length: '5.419', Scheduled_Lap_Count: '57' })];
  const m = F1Api.seasonFrom([{ retrieveItems: { resultObj: { containers: items } } }])[0];
  assert.deepEqual(plain([m.officialName, m.circuit, m.near, m.trackKm, m.laps]),
    ['Formula 1 Qatar Airways Qatar Grand Prix 2026', 'Lusail', 'Doha', '5.419', '57']);
});

test('flagUrl: F1\'s flag address from its config, the known one without; nothing without a numeric key', () => {
  const { F1Api } = api();
  assert.equal(F1Api.flagUrl('149'), 'https://ott-img.formula1.com/countries/149.png');
  F1Api.state.config = { imgCDNFlags: 'https://img.example/' };
  assert.equal(F1Api.flagUrl(149), 'https://img.example/countries/149.png');
  F1Api.state.config = { imgCDNFlags: 'javascript:alert(1)/' };
  assert.equal(F1Api.flagUrl('149'), 'https://ott-img.formula1.com/countries/149.png');
  assert.equal(F1Api.flagUrl(''), '');
  assert.equal(F1Api.flagUrl('../x'), '');
});

test('official meeting names are written like F1\'s site: sponsor acronyms kept, linking words small', () => {
  const { F1Api } = api();
  assert.equal(F1Api.officialName("FORMULA 1 MSC CRUISES GRAN PREMIO DEL MADE IN ITALY E DELL'EMILIA-ROMAGNA 2026"),
    "Formula 1 MSC Cruises Gran Premio del Made in Italy e dell'Emilia-Romagna 2026");
  assert.equal(F1Api.officialName('FORMULA 1 AWS GRAN PREMIO DE ESPAÑA 2026'), 'Formula 1 AWS Gran Premio de España 2026');
  assert.equal(F1Api.officialName('FORMULA 1 GRANDE PRÊMIO DE SÃO PAULO 2026'), 'Formula 1 Grande Prêmio de São Paulo 2026');
  assert.equal(F1Api.officialName(''), '');
});

test('seasonFrom marks testing events', () => {
  const { F1Api } = api();
  const items = [meeting('1', 'Pre-Season Testing', '2026-02-11', { IsTestEvent: 'True' }), meeting('2', 'Australian Grand Prix', '2026-03-06')];
  const season = F1Api.seasonFrom([{ retrieveItems: { resultObj: { containers: items } } }]);
  assert.deepEqual(plain(season.map((m) => m.test)), [true, false]);
});

const LIVE_MPD = `<MPD type="dynamic" availabilityStartTime="2024-01-01T00:00:00Z" suggestedPresentationDelay="PT25S">
<Period start="PT0S"><AdaptationSet><SegmentTemplate timescale="50000" presentationTimeOffset="0">
<SegmentTimeline><S t="4439700000000" d="288000" r="9"/></SegmentTimeline></SegmentTemplate></AdaptationSet></Period></MPD>`;

test('streamInfo reads a live DASH manifest: its window, delay and Unix time base', async () => {
  const { F1Api } = api(() => ({ body: LIVE_MPD }));
  const info = await F1Api.streamInfo('https://cdn/live/index.mpd?start=1');
  assert.equal(info.dynamic, true);
  assert.equal(info.windowStart, 88794000);
  assert.ok(Math.abs(info.windowEnd - 88794057.6) < 1e-6);
  assert.equal(info.segDur, 5.76);
  assert.equal(info.epochAtZero, Date.parse('2024-01-01T00:00:00Z') / 1000);
  assert.equal(info.delay, 25);
});

test('streamInfo maps a replay DASH manifest to real clock time through its presentation offset', async () => {
  const vod = `<MPD type="static"><Period start="PT0S"><AdaptationSet><SegmentTemplate timescale="1000" presentationTimeOffset="1792000000000" duration="30000">
<SegmentTimeline><S t="1792000000000" d="30000" r="3"/></SegmentTimeline></SegmentTemplate></AdaptationSet></Period></MPD>`;
  const { F1Api } = api(() => ({ body: vod }));
  const info = await F1Api.streamInfo('https://cdn/vod/index.mpd');
  assert.equal(info.dynamic, false);
  assert.equal(info.windowStart, 0);
  assert.equal(info.windowEnd, 120);
  assert.equal(info.epochAtZero, 1792000000);
  assert.equal(info.segDur, 30);
});

test('streamInfo lists a DASH manifest\'s video bitrates, lowest first, without the audio', async () => {
  const vod = `<MPD type="static"><Period start="PT0S">
<AdaptationSet contentType="audio"><Representation id="a" bandwidth="192000"/></AdaptationSet>
<AdaptationSet contentType="video" mimeType="video/mp4"><SegmentTemplate timescale="1000" presentationTimeOffset="0"><SegmentTimeline><S t="0" d="5760" r="3"/></SegmentTimeline></SegmentTemplate>
<Representation id="v5" bandwidth="6144000" width="1920" height="1080"/><Representation id="v1" bandwidth="512000" width="480" height="270"/>
<Representation id="v4" bandwidth="3645440" width="1280" height="720"/></AdaptationSet></Period></MPD>`;
  const { F1Api } = api(() => ({ body: vod }));
  assert.deepEqual(plain((await F1Api.streamInfo('https://cdn/vod/index.mpd')).videoBitrates), [512000, 3645440, 6144000]);
});

test('streamInfo finds the video bitrates of highlights, whose sets only give a mimeType', async () => {
  const vod = `<MPD type="static" minBufferTime="PT30S" profiles="urn:mpeg:dash:profile:isoff-main:2011" mediaPresentationDuration="PT9M26.378S"><Period>
<AdaptationSet mimeType="video/mp4" frameRate="50/1" segmentAlignment="true"><SegmentTemplate timescale="90000" duration="2700000" startNumber="1"/>
<Representation id="1" bandwidth="6000000" height="1080" codecs="avc1.4d402a"/><Representation id="2" bandwidth="256000" height="270" codecs="avc1.4d401e"/></AdaptationSet>
<AdaptationSet mimeType="audio/mp4" lang="eng"><Representation id="a" bandwidth="96000" codecs="mp4a.40.2"/></AdaptationSet></Period></MPD>`;
  const { F1Api } = api(() => ({ body: vod }));
  assert.deepEqual(plain((await F1Api.streamInfo('https://cdn/highlights/index.mpd')).videoBitrates), [256000, 6000000]);
});

test('streamInfo follows an HLS master playlist and maps positions to program date-times', async () => {
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8\n';
  const media = ['#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-PROGRAM-DATE-TIME:2026-10-11T11:55:00.000Z', '#EXTINF:6.0,', 'a.mp4',
    '#EXTINF:6.0,', 'b.mp4', '#EXT-X-PROGRAM-DATE-TIME:2026-10-11T11:55:30.000Z', '#EXTINF:5.5,', 'c.mp4', '#EXT-X-ENDLIST'].join('\n');
  const { F1Api, calls } = api((url) => ({ body: url.endsWith('/low/index.m3u8') ? media : master }));
  const info = await F1Api.streamInfo('https://cdn/race/index.m3u8');
  assert.equal(calls[1].url, 'https://cdn/race/low/index.m3u8');
  assert.equal(info.dynamic, false);
  assert.equal(info.windowEnd, 17.5);
  const t0 = Date.parse('2026-10-11T11:55:00Z') / 1000;
  assert.deepEqual(plain(info.marks), [{ pos: 0, wall: t0 }, { pos: 12, wall: t0 + 30 }]);
  assert.equal(info.epochAtZero, t0);
  assert.equal(info.encrypted, false);
});

test('streamInfo reports keys in the variant playlist, which a clear master does not show', async () => {
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8\n';
  const media = '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key"\n#EXTINF:6.0,\na.mp4\n#EXT-X-ENDLIST\n';
  const { F1Api } = api((url) => ({ body: url.endsWith('/low/index.m3u8') ? media : master }));
  assert.equal((await F1Api.streamInfo('https://cdn/race/index.m3u8')).encrypted, true);
});

test('streamInfo rejects error pages instead of reading them as manifests', async () => {
  // A CDN 503 page would read as a live HLS playlist (no ENDLIST) or a static DASH one.
  const page = '<html><body>Service Unavailable</body></html>';
  const { F1Api } = api(() => ({ status: 503, body: page }));
  await assert.rejects(F1Api.streamInfo('https://cdn/race/index.m3u8'), /HTTP 503/);
  await assert.rejects(F1Api.streamInfo('https://cdn/live/index.mpd'), /HTTP 503/);
  const { F1Api: ok200 } = api(() => ({ body: page }));
  await assert.rejects(ok200.streamInfo('https://cdn/race/index.m3u8'), /Not a manifest/);
  // A failing variant playlist behind a good master.
  const { F1Api: variant } = api((url) => url.endsWith('index.m3u8')
    ? { body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv/1080.m3u8\n' } : { status: 503, body: page });
  await assert.rejects(variant.streamInfo('https://cdn/race/index.m3u8'), /HTTP 503/);
});

test('streamInfo treats an HLS playlist without an end as live', async () => {
  const { F1Api } = api(() => ({ body: '#EXTM3U\n#EXTINF:6.0,\na.ts\n' }));
  assert.equal((await F1Api.streamInfo('https://cdn/live.m3u8')).dynamic, true);
});

test('resumePosition reads the saved position and falls back to 0', async () => {
  const { F1Api, calls } = api(() => ({ body: { resultObj: { 42: { user: { resume: { playHeadPosition: 2723 } } } } } }));
  assert.equal(await F1Api.resumePosition('42', 8202), 0); // not signed in
  F1Api.state.entitlement = 'ENT';
  assert.equal(await F1Api.resumePosition('42', 8202), 2723);
  assert.deepEqual(JSON.parse(calls[0].init.body), { 42: { duration: 8202 } });
  const { F1Api: failing } = api(() => ({ status: 500, body: {} }));
  failing.state.entitlement = 'ENT';
  assert.equal(await failing.resumePosition('42', 1), 0);
});

test('savePosition posts whole seconds and never throws', async () => {
  const { F1Api, calls } = api(() => ({ status: 500, body: {} }));
  await F1Api.savePosition('42', 10); // not signed in: no request
  assert.equal(calls.length, 0);
  F1Api.state.ascendon = 'ASC';
  F1Api.state.entitlement = 'ENT';
  await F1Api.savePosition('42', 2722.6, 'REPLAY');
  assert.deepEqual(JSON.parse(calls[0].init.body), { contentId: 42, playHeadPosition: 2723, contentSubType: 'REPLAY' });
});

test('isNotStarted recognises the play API answers for sessions that have not begun', () => {
  const { F1Api } = api();
  assert.equal(F1Api.isNotStarted(new Error('Content is pre-live')), true);
  assert.equal(F1Api.isNotStarted(new Error('Prelive content')), true);
  assert.equal(F1Api.isNotStarted(new Error('Content unavailable')), true);
  assert.equal(F1Api.isNotStarted(new Error('Not entitled')), false);
  assert.equal(F1Api.isNotStarted(null), false);
});

test('imageUrl sizes F1 image ids through the image resizer and keeps full URLs', () => {
  const { F1Api } = api();
  assert.equal(F1Api.imageUrl('1000010403_abc', 384, 216), 'https://f1tv.formula1.com/image-resizer/image/1000010403_abc?w=384&h=216&q=100&o=L');
  assert.equal(F1Api.imageUrl('https://media.formula1.com/x.png', 1, 1), 'https://media.formula1.com/x.png');
  assert.equal(F1Api.imageUrl('', 1, 1), '');
});

test('Premium CBCS HDR uses the normal Widevine authorization and keeps its source manifest', async () => {
  const encrypted = { ...HDR, streamType: 'HDR_UHD_CMAFFP', entitlementToken: 'HDR_ENT', laURL:'https://lic/fairplay' };
  const { F1Api, calls } = signedIn((url, init) => ({ body: url === HDR.url
    ? MASTER + '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="skd://00112233-4455-6677-8899-aabbccddeeff"\n'
    : { resultObj: init.headers['x-f1-device-info'] === 'device=tvos;' ? encrypted
      : { url:'https://cdn/sdr.mpd', streamType:'SDR_HD_DASHWV_SINGLE', drmToken:'NORMAL_DRM' } } }));
  const s = await F1Api.play('42', '1033', { hdr:true });
  assert.equal(s.hdr, true);
  assert.equal(s.hdrEncrypted, true);
  assert.equal(s.url, HDR.url);
  assert.equal(s.widevineManifestUrl, 'https://cdn/sdr.mpd');
  assert.match(s.licenseUrl, /LA\/widevine\?contentId=42&channelId=1033$/);
  assert.equal(s.licenseHeaders.entitlementtoken, 'HDR_ENT');
  assert.equal(s.licenseHeaders.customdata, 'NORMAL_DRM');
  assert.equal(calls.filter(c=>c.url.includes('/CONTENT/PLAY')).length, 2);
});

test('a multiview feed asks for the Premium HDR stream alone: one PLAY session, no Apple licence URL', async () => {
  const encrypted = { ...HDR, streamType: 'HDR_UHD_CMAFFP', laURL: 'https://lic/fairplay' };
  const { F1Api, calls } = signedIn((url, init) => ({ body: url === HDR.url
    ? MASTER + '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="skd://00112233-4455-6677-8899-aabbccddeeff"\n'
    : { resultObj: init.headers['x-f1-device-info'] === 'device=tvos;' ? encrypted : { url: 'https://cdn/sdr.mpd', streamType: 'SDR_HD_DASHWV_SINGLE' } } }));
  const s = await F1Api.play('42', '1033', { hdr: true, hdrOnly: true });
  assert.equal(s.hdrEncrypted, true);
  assert.equal(s.url, HDR.url);
  assert.ok(!/fairplay/.test(s.licenseUrl));
  assert.equal(calls.filter((c) => c.url.includes('/CONTENT/PLAY')).length, 1);
});

// Chromecast's cenc stream: an extra request for replays whose usual stream is cbcs Widevine DASH.
const castRoute = (cast) => (url, init) => {
  if (!/\/CONTENT\/PLAY\?/.test(url)) return null;
  const device = init.headers['x-f1-device-info'];
  if (device === 'device=chromecast;') return typeof cast === 'function' ? cast() : { body: { resultObj: cast } };
  return { body: { resultObj: { url: 'https://cdn/web.mpd', streamType: 'SDR_HD_DASHWV_SINGLE', laURL: 'https://lic/web', entitlementToken: 'WEB_ENT' } } };
};
const CAST = { url: 'https://cdn/cast.mpd', streamType: 'SDR_HD_DASHWV_SINGLE_CENC', laURL: 'https://lic/cast', entitlementToken: 'CAST_ENT' };

test('play uses Chromecast\'s cenc stream when asked, with its own licence URL and token', async () => {
  const { F1Api, calls } = api(castRoute(CAST));
  const s = await F1Api.play('42', '1033', { cenc: true });
  assert.equal(s.cenc, true);
  assert.equal(s.url, 'https://cdn/cast.mpd');
  assert.equal(s.licenseUrl, 'https://lic/cast');
  assert.equal(s.licenseHeaders.entitlementtoken, 'CAST_ENT');
  assert.deepEqual(calls.map((c) => c.init.headers['x-f1-device-info'].split(';')[0]), ['device=web', 'device=chromecast']);
  assert.match(calls[1].url, /BIG_SCREEN_DASH\/ALL\/CONTENT\/PLAY\?contentId=42.*channelId=1033/);
});

for (const [name, cast] of [
  ['answers cbcs', Object.assign({}, CAST, { streamType: 'SDR_HD_DASHWV_SINGLE' })],
  ['answers HLS', Object.assign({}, CAST, { url: 'https://cdn/cast.m3u8' })],
  ['fails', () => ({ status: 500, body: { message: 'Failed to evaluate stream rule' } })]
]) {
  test('play keeps the usual stream when Chromecast ' + name, async () => {
    const { F1Api } = api(castRoute(cast));
    const s = await F1Api.play('42', null, { cenc: true });
    assert.equal(s.cenc, undefined);
    assert.equal(s.url, 'https://cdn/web.mpd');
    assert.equal(s.licenseUrl, 'https://lic/web');
  });
}

test('play makes no Chromecast request unless asked, or for clear streams', async () => {
  const { F1Api, calls } = api(castRoute(CAST));
  await F1Api.play('42');
  assert.equal(calls.length, 1);
  const clear = api((url) => /PLAY/.test(url) ? { body: { resultObj: { url: 'https://cdn/clear.mpd', streamType: 'DASH' } } } : null);
  assert.equal((await clear.F1Api.play('42', null, { cenc: true })).cenc, undefined);
  assert.equal(clear.calls.length, 1);
});

test('play asks for HDR first; the Chromecast cenc request only comes when HDR has nothing', async () => {
  // Premium with an HDR answer: the HDR stream, and no Chromecast request.
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=18000000,RESOLUTION=3840x2160,VIDEO-RANGE=HLG\nv.m3u8\n';
  const route = (hdrAnswer) => (url, init) => {
    if (url === 'https://cdn/hdr.m3u8') return { body: master };
    if (!/\/CONTENT\/PLAY\?/.test(url)) return null;
    const device = init.headers['x-f1-device-info'];
    if (device === 'device=tvos;') return { body: { resultObj: hdrAnswer } };
    return castRoute(CAST)(url, init);
  };
  const withHdr = signedIn(route({ url: 'https://cdn/hdr.m3u8', streamType: 'HDR_UHD_CMAF' }));
  const s = await withHdr.F1Api.play('42', null, { hdr: true, cenc: true });
  assert.equal(s.hdr, true);
  assert.equal(s.cenc, undefined);
  assert.ok(!withHdr.calls.some((c) => (c.init.headers || {})['x-f1-device-info'] === 'device=chromecast;'));
  // No HDR for this video (tvOS answers SDR): then the cenc stream.
  const noHdr = signedIn(route({ url: 'https://cdn/sdr.m3u8', streamType: 'SDR_HD_CMAF' }));
  assert.equal((await noHdr.F1Api.play('42', null, { hdr: true, cenc: true })).cenc, true);
  assert.equal(noHdr.calls.filter((c) => /PLAY/.test(c.url))[0].init.headers['x-f1-device-info'], 'device=tvos;');
});

test('learned native cbcs avoidance rejects encrypted HDR in favour of the cenc SDR offer', async () => {
  const encrypted = { ...HDR, streamType: 'HDR_UHD_CMAFFP', laURL: 'https://lic/fairplay' };
  const { F1Api, calls } = signedIn((url, init) => ({ body: url === HDR.url
    ? MASTER + '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="skd://00112233-4455-6677-8899-aabbccddeeff"\n'
    : { resultObj: init.headers['x-f1-device-info'] === 'device=tvos;' ? encrypted
      : init.headers['x-f1-device-info'] === 'device=chromecast;' ? CAST : { url: 'https://cdn/sdr.mpd', streamType: 'SDR_HD_DASHWV_SINGLE' } } }));
  const stream = await F1Api.play('42', '1033', { hdr: true, cenc: true, cbcs: false });
  assert.equal(stream.hdrEncrypted, undefined);
  assert.equal(stream.cenc, true);
  assert.equal(calls.filter((c) => c.url.includes('/CONTENT/PLAY')).length, 3);
});

test('learned native cbcs avoidance still accepts clear HDR replay offers', async () => {
  const { F1Api } = signedIn((url) => ({ body: url === HDR.url ? MASTER : { resultObj: HDR } }));
  const stream = await F1Api.play('42', null, { hdr: true, cenc: true, cbcs: false });
  assert.equal(stream.hdr, true);
  assert.equal(stream.hdrEncrypted, undefined);
});

// The diagnostics log (js/diag.js) recording: streamInfo then also sums up what a manifest offers.
const RECORDING = { Diag: { recording: () => true, provide() {} } };

test('streamInfo sums up what an HLS master offers, for the diagnostics log', async () => {
  const master = ['#EXTM3U',
    '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://abc",KEYFORMAT="com.apple.streamingkeydelivery"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="eng",NAME="English",URI="eng.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="deu",NAME="Deutsch",URI="deu.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",LANGUAGE="fra",NAME="Français",URI="fra.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=18000000,RESOLUTION=3840x2160,CODECS="hvc1.2.4.L153.B0,mp4a.40.2",VIDEO-RANGE=HLG,FRAME-RATE=50.000',
    'v2160.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=7000000,RESOLUTION=1920x1080,CODECS="hvc1.1.6.L120.B0,mp4a.40.2",VIDEO-RANGE=SDR',
    'v1080.m3u8'].join('\n');
  const variant = '#EXTM3U\n#EXT-X-PROGRAM-DATE-TIME:2026-10-25T20:00:00Z\n#EXTINF:6,\n1.mp4\n#EXT-X-ENDLIST\n';
  const { F1Api } = api((url) => ({ body: /master/.test(url) ? master : variant }), RECORDING);
  const info = await F1Api.streamInfo('https://cdn/vod/master.m3u8?sig=1');
  assert.deepEqual(plain(info.offer), {
    kind: 'hls',
    variants: [
      { kbps: 18000, res: '3840x2160', codecs: 'hvc1.2.4.L153.B0,mp4a.40.2', range: 'HLG', fps: 50 },
      { kbps: 7000, res: '1920x1080', codecs: 'hvc1.1.6.L120.B0,mp4a.40.2', range: 'SDR', fps: null }
    ],
    audio: ['eng', 'deu'], subtitles: ['fra'], keyFormats: ['SAMPLE-AES com.apple.streamingkeydelivery']
  });
});

test('streamInfo sums up what a DASH manifest offers: ladder, languages and DRM', async () => {
  const mpd = `<MPD type="static" xmlns="urn:mpeg:dash:schema:mpd:2011"><Period start="PT0S">
    <AdaptationSet contentType="video" codecs="avc1.640028" frameRate="50">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cbcs"/>
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"><cenc:pssh>AAAA</cenc:pssh></ContentProtection>
      <SegmentTemplate timescale="1000" duration="5760"/>
      <Representation id="1" bandwidth="6000000" width="1920" height="1080"/>
      <Representation id="2" bandwidth="800000" width="640" height="360"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" lang="eng" codecs="mp4a.40.2"><Representation id="a" bandwidth="128000"/></AdaptationSet>
    <AdaptationSet contentType="text" lang="spa" mimeType="application/mp4" codecs="stpp"><Representation id="t" bandwidth="1"/></AdaptationSet>
  </Period></MPD>`;
  const { F1Api } = api(() => ({ body: mpd }), RECORDING);
  const info = await F1Api.streamInfo('https://cdn/vod/index.mpd');
  assert.deepEqual(plain(info.offer), {
    kind: 'dash',
    video: [{ kbps: 6000, res: '1920x1080', codecs: 'avc1.640028', fps: '50' }, { kbps: 800, res: '640x360', codecs: 'avc1.640028', fps: '50' }],
    audio: ['eng mp4a.40.2'], subtitles: ['spa'], schemes: ['cbcs'], systems: ['widevine']
  });
  assert.doesNotMatch(JSON.stringify(info.offer), /AAAA/);
});

test('offer summaries read codecs and subtitle types given only on the Representations', async () => {
  const mpd = `<MPD type="static"><Period start="PT0S">
    <AdaptationSet contentType="video"><SegmentTemplate timescale="1" duration="6"/>
      <Representation id="v" bandwidth="5000000" width="1920" height="1080" codecs="hvc1.2.4.L123.B0"/></AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="eng"><Representation id="a" bandwidth="96000" codecs="mp4a.40.2"/></AdaptationSet>
    <AdaptationSet mimeType="application/mp4" lang="eng"><Representation id="t" codecs="stpp"/></AdaptationSet>
  </Period></MPD>`;
  const info = await api(() => ({ body: mpd }), RECORDING).F1Api.streamInfo('https://cdn/vod/index.mpd');
  assert.deepEqual(plain(info.offer.video), [{ kbps: 5000, res: '1920x1080', codecs: 'hvc1.2.4.L123.B0', fps: null }]);
  assert.deepEqual(plain(info.offer.audio), ['eng mp4a.40.2']);
  assert.deepEqual(plain(info.offer.subtitles), ['eng']);
});

test('without the diagnostics log recording, streamInfo parses no offer', async () => {
  const mpd = '<MPD type="static"><Period start="PT0S"><AdaptationSet contentType="video"><Representation bandwidth="1"/></AdaptationSet></Period></MPD>';
  const off = { Diag: { recording: () => false, provide() {} } };
  assert.equal((await api(() => ({ body: mpd }), off).F1Api.streamInfo('https://cdn/a.mpd')).offer, undefined);
  assert.equal((await api(() => ({ body: mpd })).F1Api.streamInfo('https://cdn/a.mpd')).offer, undefined);
});

// F1's Tiledmedia offer (player=player_tm, as F1's own Apple TV and Android TV players ask): every feed in one answer,
// 4K HLG as AES-128 HLS whose key address the playlist names.
const TM_KEY = '#EXT-X-SESSION-KEY:METHOD=AES-128,URI="https://f1tv.formula1.com/2.0/R/ENG/BIGSCREEN_HLS/ALL/CONTENT/LA/ck?c=x",KEYFORMAT="identity"\n';
const TM_MASTER = '#EXTM3U\n' + TM_KEY + '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="eng",NAME="eng",URI="eng.m3u8"\n' +
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="spa",NAME="spa",URI="spa.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=20000000,VIDEO-RANGE=HLG,AUDIO="a"\n2160p.m3u8\n';
const tmAnswer = (type) => ({ resultObj: { streamType: type, channelId: 1025, entitlementToken: 'TM_ENT',
  tme: { channel: 'MULTI', feeds: [1033, 1025, 1003].map((c) => ({ metadata: { channel_id: c }, url: 'https://cdn/tm/' + c + '/master.m3u8' })) } } });
function tmRoute({ type = 'HDR_UHD_HLSCK', master = TM_MASTER, answer, bm = HDR } = {}) {
  return (url, init) => {
    if (/player=player_tm/.test(url)) return { body: answer || tmAnswer(type) };
    if (url.startsWith('https://cdn/tm/')) return { body: master };
    if (url === HDR.url) return { body: MASTER };
    if ((init.headers || {})['x-f1-device-info'] === 'device=tvos;') return { body: { resultObj: bm } };
    return { body: { resultObj: SDR } };
  };
}
const plays = (calls) => calls.filter((c) => /CONTENT\/PLAY/.test(c.url));

test('play with tm takes F1\'s Tiledmedia offer for the feed asked: AES-128 HLS, its key fetched with the account\'s tokens', async () => {
  const { F1Api, calls } = signedIn(tmRoute());
  const stream = await F1Api.play('42', '1033', { hdr: true, tm: true });
  assert.equal(stream.url, 'https://cdn/tm/1033/master.m3u8');
  assert.equal(stream.hdr, true);
  assert.equal(stream.hlsAes, true);
  assert.equal(stream.streamType, 'HDR_UHD_HLSCK');
  assert.equal(stream.licenseUrl, '');
  assert.deepEqual(plain(stream.keyHeaders), { ascendontoken: 'ASC', entitlementtoken: 'TM_ENT' });
  assert.equal(plays(calls).length, 1);
  assert.equal(plays(calls)[0].url, 'https://f1tv.formula1.com/3.0/R/ENG/BIG_SCREEN_HLS/ALL/CONTENT/PLAY?contentId=42&player=player_tm&channelId=1033');
  assert.equal(plays(calls)[0].init.headers['x-f1-device-info'], 'device=tvos;');
});

test('one Tiledmedia answer serves the video\'s other feeds for 30 min; the main feed is the one it names', async () => {
  let now = 1e12;
  class Clock extends Date { static now() { return now; } }
  const { F1Api, calls } = api(tmRoute(), { Date: Clock });
  Object.assign(F1Api.state, { ascendon: 'ASC', entitlement: 'ENT' });
  assert.equal((await F1Api.play('42', null, { hdr: true, tm: true })).url, 'https://cdn/tm/1025/master.m3u8');
  assert.equal((await F1Api.play('42', '1003', { hdr: true, tm: true })).url, 'https://cdn/tm/1003/master.m3u8');
  assert.equal((await F1Api.play('42', '1033', { hdr: true, tm: true })).url, 'https://cdn/tm/1033/master.m3u8');
  assert.equal(plays(calls).length, 1);
  now += 31 * 60 * 1000;
  await F1Api.play('42', '1033', { hdr: true, tm: true });
  assert.equal(plays(calls).length, 2);
  await F1Api.play('43', '1033', { hdr: true, tm: true });   // another video
  assert.equal(plays(calls).length, 3);
});

for (const [name, opts] of [
  ['an SDR answer (as Pro may get)', { type: 'SDR_HD_HLSCK' }],
  ['FairPlay keys', { master: TM_MASTER.replace(TM_KEY, '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://abc",KEYFORMAT="com.apple.streamingkeydelivery"\n') }],
  ['a key without an address', { master: TM_MASTER.replace(/URI="[^"]*",/, '') }],
  ['no HLG', { master: TM_MASTER.replace('VIDEO-RANGE=HLG', 'VIDEO-RANGE=SDR') }],
  ['an answer without feeds', { answer: { resultObj: { streamType: 'HDR_UHD_HLSCK', channelId: 1025 } } }],
  ['a feed without its own sound (TRACKER, DATA)', { master: TM_MASTER.replace(/#EXT-X-MEDIA:[^\n]*\n/g, '') }],
  ['a refused request', { answer: { resultCode: 'OK', message: 'Failed to evaluate stream rule' } }]
]) {
  test('play with tm asks the usual way after ' + name, async () => {
    const { F1Api, calls } = signedIn(tmRoute(opts));
    const stream = await F1Api.play('42', '1033', { hdr: true, tm: true });
    assert.equal(stream.url, HDR.url);
    assert.equal(stream.hlsAes, undefined);
    assert.ok(plays(calls).some((c) => /player=player_bm/.test(c.url) && c.init.headers['x-f1-device-info'] === 'device=tvos;'));
  });
}

test('a Pro-like account (SDR from both 4K HDR requests) gets exactly the normal stream with tm asked', async () => {
  const route = tmRoute({ type: 'SDR_HD_HLSCK', bm: { url: 'https://cdn/sdr-cmaf.m3u8', streamType: 'SDR_HD_CMAF' } });
  const withTm = signedIn(route), normal = signedIn(route);
  const a = await withTm.F1Api.play('42', '1033', { hdr: true, tm: true });
  const b = await normal.F1Api.play('42', '1033');
  assert.deepEqual(plain(a), plain(b));
  assert.equal(a.url, SDR.url);
});

test('play with tm keeps the usual offer where the Tiledmedia feed lacks a commentary F1 names for it (onboards)', async () => {
  const teamRadioOnly = TM_MASTER.replace(/#EXT-X-MEDIA:[^\n]*\n/g, '').replace('#EXT-X-STREAM-INF', '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="tea",NAME="tea",URI="t.m3u8"\n#EXT-X-STREAM-INF');
  const onboard = signedIn(tmRoute({ master: teamRadioOnly }));
  assert.equal((await onboard.F1Api.play('42', '1033', { hdr: true, tm: true, langs: ['tea', 'eng', 'deu'] })).url, HDR.url);
  const main = signedIn(tmRoute());
  assert.equal((await main.F1Api.play('42', '1033', { hdr: true, tm: true, langs: ['eng', 'spa'] })).hlsAes, true);
});

test('feedsFrom names each feed\'s audio languages, the main feed\'s too', () => {
  const { F1Api } = api();
  const feeds = plain(F1Api.feedsFrom({ additionalStreams: [
    { title: 'F1 LIVE', channelId: 1033, type: 'additional', playbackUrl: 'CONTENT/PLAY?channelId=1033&contentId=1', audioTrackNames: { eng: 'English F1 Live', spa: 'Espanol' } },
    { title: 'INTERNATIONAL', channelId: 1025, type: 'additional', playbackUrl: 'CONTENT/PLAY?contentId=1', audioTrackNames: { eng: 'English', fx: 'Track FX' } },
    { title: 'TRACKER', channelId: 1003, type: 'additional', playbackUrl: 'CONTENT/PLAY?channelId=1003&contentId=1' }
  ] }));
  assert.deepEqual(feeds.map((f) => [f.title, f.langs]), [['INTERNATIONAL', ['eng', 'fx']], ['F1 LIVE', ['eng', 'spa']], ['TRACKER', []]]);
  assert.equal(feeds[0].tmChannel, '1025');
});

test('switching to the main feed needs no PLAY request when F1\'s video information names its channel', async () => {
  const { F1Api, calls } = signedIn(tmRoute());
  await F1Api.play('42', '1033', { hdr: true, tm: true });
  const main = await F1Api.play('42', null, { hdr: true, tm: true, mainChannel: '1025' });
  assert.equal(main.url, 'https://cdn/tm/1025/master.m3u8');
  assert.equal(plays(calls).length, 1);
  await F1Api.play('42', null, { hdr: true, tm: true, mainChannel: '9999' });   // a channel the answer lacks: ask
  assert.equal(plays(calls).length, 2);
});

test('a Tiledmedia answer is kept for one sign-in only', async () => {
  const { F1Api, calls } = signedIn(tmRoute());
  await F1Api.play('42', '1033', { hdr: true, tm: true });
  F1Api.state.ascendon = 'OTHER';   // signed in as someone else
  await F1Api.play('42', '1033', { hdr: true, tm: true });
  assert.equal(plays(calls).filter((c) => /player_tm/.test(c.url)).length, 2);
});

test('a refused Tiledmedia request, or a feed its answer lacks, asks no further Tiledmedia PLAY for that video', async () => {
  const refused = signedIn((url, init) => /player_tm/.test(url) ? { status: 500, body: { message: 'Failed to evaluate stream rule' } } : tmRoute()(url, init));
  for (const ch of ['1033', '1003', null]) await refused.F1Api.play('42', ch, { hdr: true, tm: true });
  assert.equal(plays(refused.calls).filter((c) => /player_tm/.test(c.url)).length, 1);
  const lacking = signedIn(tmRoute());
  await lacking.F1Api.play('42', '1033', { hdr: true, tm: true });
  assert.equal((await lacking.F1Api.play('42', '2001', { hdr: true, tm: true })).url, HDR.url);   // not in the answer: usual offer
  assert.equal(plays(lacking.calls).filter((c) => /player_tm/.test(c.url)).length, 1);
});

test('no HDR request goes out after the whole wait (5 s for the Tiledmedia offer + 8 s)', async () => {
  let release;
  const tmHeld = new Promise((r) => { release = r; });
  const route = (url, init) => /player_tm/.test(url) ? tmHeld : tmRoute()(url, init);
  const timers = {};
  const { F1Api, calls } = api(route, { setTimeout: (fn, ms) => { if (ms === 13000 || ms === 5000) { (timers[ms] = timers[ms] || []).push(fn); return 1; } return setTimeout(fn, ms); } });
  Object.assign(F1Api.state, { ascendon: 'ASC', entitlement: 'ENT' });
  const started = F1Api.play('42', '1033', { hdr: true, tm: true });
  await new Promise((r) => setImmediate(r));
  timers[13000].forEach((fn) => fn());           // the whole wait is over: SDR plays
  const stream = await started;
  assert.equal(stream.url, SDR.url);
  release({ status: 500, body: { message: 'Failed to evaluate stream rule' } });   // the Tiledmedia answer comes late
  (timers[5000] || []).forEach((fn) => fn());
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!plays(calls).some((c) => /player_bm/.test(c.url) && c.init.headers['x-f1-device-info'] === 'device=tvos;'));
});

test('a Tiledmedia offer that takes over 5 s gives way to the usual 4K HDR request, which still gets its 8 s', async () => {
  const tmHeld = new Promise(() => {});
  const route = (url, init) => /player_tm/.test(url) ? tmHeld : tmRoute()(url, init);
  const timers = {};
  const { F1Api, calls } = api(route, { setTimeout: (fn, ms) => { if (ms === 13000 || ms === 5000 || ms === 6000) { (timers[ms] = timers[ms] || []).push(fn); return 1; } return setTimeout(fn, ms); } });
  Object.assign(F1Api.state, { ascendon: 'ASC', entitlement: 'ENT' });
  const started = F1Api.play('42', '1033', { hdr: true, tm: true });
  await new Promise((r) => setImmediate(r));
  timers[5000].forEach((fn) => fn());            // TM_WAIT
  const stream = await started;
  assert.equal(stream.hdr, true);
  assert.ok(!stream.hlsAes);
  assert.ok(plays(calls).some((c) => /player_bm|PLAY\?contentId=42&channelId/.test(c.url) && c.init.headers['x-f1-device-info'] === 'device=tvos;'));
});

for (const [name, master] of [
  ['names no key', TM_MASTER.replace(TM_KEY, '')],
  ['has the commentaries only in a group no HLG variant uses', TM_MASTER.replace('AUDIO="a"', 'AUDIO="other"')]
]) {
  test('play with tm asks the usual way when the Tiledmedia master ' + name, async () => {
    const { F1Api } = signedIn(tmRoute({ master }));
    const stream = await F1Api.play('42', '1033', { hdr: true, tm: true });
    assert.equal(stream.url, HDR.url);
  });
}

test('play with tm asks the usual way when the Tiledmedia master lacks a subtitle F1\'s player offers on the feed', async () => {
  const answer = tmAnswer('HDR_UHD_HLSCK');
  answer.resultObj.tme.feeds.forEach((f) => { f.subtitle_track_names = { eng_subtitle: 'English', spa_subtitle: 'Espanol' }; });
  const withSubs = TM_MASTER.replace('#EXT-X-STREAM-INF:BANDWIDTH=20000000,VIDEO-RANGE=HLG,AUDIO="a"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",LANGUAGE="eng",NAME="eng_subtitle",URI="e.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=20000000,VIDEO-RANGE=HLG,AUDIO="a",SUBTITLES="s"');
  const lacking = signedIn(tmRoute({ answer, master: withSubs }));
  assert.equal((await lacking.F1Api.play('42', '1033', { hdr: true, tm: true })).url, HDR.url);   // no Spanish subtitles
  const full = signedIn(tmRoute({ answer, master: withSubs.replace('#EXT-X-STREAM-INF', '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",LANGUAGE="spa",NAME="spa_subtitle",URI="s.m3u8"\n#EXT-X-STREAM-INF') }));
  assert.equal((await full.F1Api.play('42', '1033', { hdr: true, tm: true })).hlsAes, true);
});

test('prefetchTm asks the Tiledmedia answer ahead, so the start and feed switches need no PLAY', async () => {
  const { F1Api, calls } = signedIn(tmRoute());
  await F1Api.prefetchTm('42', '1025');
  assert.equal(plays(calls).length, 1);
  assert.equal((await F1Api.play('42', null, { hdr: true, tm: true })).hlsAes, true);
  assert.equal((await F1Api.play('42', '1033', { hdr: true, tm: true })).hlsAes, true);
  assert.equal(plays(calls).length, 1);
});

test('tmClearOffer: a multiview feed\'s clear 4K HDR from the kept Tiledmedia answer, without a PLAY; else null', async () => {
  const clear = TM_MASTER.replace(TM_KEY, '');
  const { F1Api, calls } = signedIn(tmRoute({ type: 'HDR_UHD_CMAF', master: clear }));
  assert.equal(await F1Api.tmClearOffer('42', '1003'), null, 'nothing kept yet: the usual request');
  await F1Api.prefetchTm('42', '1025');
  const n = plays(calls).length;
  const o = await F1Api.tmClearOffer('42', '1003');
  assert.equal(o.url, 'https://cdn/tm/1003/master.m3u8');
  assert.equal(o.hdr, true); assert.equal(o.licenseUrl, ''); assert.equal(o.streamType, 'HDR_UHD_CMAF');
  assert.equal((await F1Api.tmClearOffer('42', null)).url, 'https://cdn/tm/1025/master.m3u8', 'no channel id: the main feed');
  assert.equal(plays(calls).length, n, 'no PLAY');
  assert.equal(await F1Api.tmClearOffer('42', '9999'), null, 'a feed not in the answer');
  // Another kind (AES-128 TS, or keys in the master), or no HLG: null.
  const ts = signedIn(tmRoute({ type: 'HDR_UHD_HLSCK', master: clear }));
  await ts.F1Api.prefetchTm('42', '1025');
  assert.equal(await ts.F1Api.tmClearOffer('42', '1003'), null);
  const keyed = signedIn(tmRoute({ type: 'HDR_UHD_CMAF' }));
  await keyed.F1Api.prefetchTm('42', '1025');
  assert.equal(await keyed.F1Api.tmClearOffer('42', '1003'), null);
  const sdr = signedIn(tmRoute({ type: 'HDR_UHD_CMAF', master: clear.replace('VIDEO-RANGE=HLG', 'VIDEO-RANGE=SDR') }));
  await sdr.F1Api.prefetchTm('42', '1025');
  assert.equal(await sdr.F1Api.tmClearOffer('42', '1003'), null);
});

test('tmClearOffer: a master that never comes gives up after 4 s (the usual request then)', async () => {
  const clear = TM_MASTER.replace(TM_KEY, '');
  const base = tmRoute({ type: 'HDR_UHD_CMAF', master: clear });
  const { F1Api } = signedIn((url, init) => url.startsWith('https://cdn/tm/1003/') ? new Promise(() => {}) : base(url, init));
  await F1Api.prefetchTm('42', '1025');
  const t0 = Date.now();
  assert.equal(await F1Api.tmClearOffer('42', '1003'), null);
  assert.ok(Date.now() - t0 >= 3900 && Date.now() - t0 < 6000, (Date.now() - t0) + ' ms');
});

test('a 4K HDR start reads its HLS master once: the HDR check\'s copy serves streamInfo', async () => {
  const { F1Api, calls } = signedIn(tmRoute());
  const stream = await F1Api.play('42', '1033', { hdr: true, tm: true });
  await F1Api.streamInfo(stream.url);
  assert.equal(calls.filter((c) => c.url === stream.url).length, 1);
});

test('after CloudFront blocks PLAY ("Request blocked"), no PLAY request goes out for 10 min; other requests still do', async () => {
  let now = 1e12, blocked = true;
  class Clock extends Date { static now() { return now; } }
  const route = (url) => /CONTENT\/PLAY/.test(url)
    ? (blocked ? { status: 403, body: '<html><h1>Request blocked.</h1></html>' } : { body: { resultObj: SDR } })
    : { body: { resultObj: { containers: [] } } };
  const { F1Api, calls } = api(route, { Date: Clock });
  Object.assign(F1Api.state, { ascendon: 'ASC', entitlement: 'ENT' });
  await assert.rejects(F1Api.play('42', '1033'));
  const first = plays(calls).length;
  await assert.rejects(F1Api.play('42', '1033', { hdr: true, tm: true }), (e) => e.blocked === true);
  assert.equal(plays(calls).length, first);            // nothing more asked while blocked
  await F1Api.http('https://f1tv.formula1.com/2.0/R/ENG/WEB_DASH/ALL/PAGE/395');
  assert.equal(calls.at(-1).url, 'https://f1tv.formula1.com/2.0/R/ENG/WEB_DASH/ALL/PAGE/395');
  blocked = false;
  now += 11 * 60 * 1000;
  assert.equal((await F1Api.play('42', '1033')).url, SDR.url);
});

test('an F1 answer such as "Not entitled" (JSON 403) starts no PLAY block', async () => {
  const { F1Api, calls } = signedIn((url) => ({ status: 403, body: { message: 'Not entitled' } }));
  await assert.rejects(F1Api.play('42', '1033'));
  const n = plays(calls).length;
  await assert.rejects(F1Api.play('42', '1033'));
  assert.ok(plays(calls).length > n);
});

test('a PLAY block honours Retry-After in seconds or as a date, keeps the longest, and a JSON 429 starts none', async () => {
  let now = 1e12;
  class Clock extends Date { static now() { return now; } }
  const answers = [];
  const { F1Api, calls } = api((url) => answers.shift() || { body: { resultObj: SDR } }, { Date: Clock });
  Object.assign(F1Api.state, { ascendon: 'ASC', entitlement: 'ENT' });
  answers.push({ status: 429, body: 'null' });   // F1's own JSON: no block (the next platform answers)
  assert.equal((await F1Api.play('42', '1')).url, SDR.url);
  answers.push({ status: 429, body: '<html>slow down</html>', headers: { 'Retry-After': '1200' } });
  await assert.rejects(F1Api.play('42', '1'), (e) => e.blocked);
  now += 11 * 60 * 1000;                         // past a 10 min default, not past the 20 min asked
  const n = plays(calls).length;
  await assert.rejects(F1Api.play('42', '1'), (e) => e.blocked);
  assert.equal(plays(calls).length, n);
  now += 10 * 60 * 1000;
  assert.equal((await F1Api.play('42', '1')).url, SDR.url);
  // As an HTTP date: 15 min from now.
  answers.push({ status: 403, body: '<html>Request blocked</html>', headers: { 'Retry-After': new Date(now + 15 * 60000).toUTCString() } });
  await assert.rejects(F1Api.play('42', '1'), (e) => e.blocked);
  now += 12 * 60 * 1000;
  await assert.rejects(F1Api.play('42', '1'), (e) => e.blocked);
  now += 4 * 60 * 1000;
  assert.equal((await F1Api.play('42', '1')).url, SDR.url);
});

test('a sign-in change while the Tiledmedia master is read gives no stream with mixed tokens', async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  const route = tmRoute();
  const { F1Api } = signedIn((url, init) => url.startsWith('https://cdn/tm/') ? held : route(url, init));
  const asked = F1Api.play('42', '1033', { hdr: true, tm: true });
  await new Promise((r) => setTimeout(r, 10));
  F1Api.state.ascendon = 'SOMEONE_ELSE';
  release({ body: TM_MASTER });
  const stream = await asked.catch((e) => e);
  assert.ok(!(stream && stream.hlsAes && stream.keyHeaders && stream.keyHeaders.ascendontoken === 'SOMEONE_ELSE'));
  assert.ok(!(stream && stream.hlsAes));
});

test('a prefetch and a start at the same time share one Tiledmedia PLAY; signed out, nothing is asked', async () => {
  const { F1Api, calls } = signedIn(tmRoute());
  const pre = F1Api.prefetchTm('42', '1025');
  const started = F1Api.play('42', null, { hdr: true, tm: true, mainChannel: '1025' });
  await pre;
  assert.equal((await started).hlsAes, true);
  assert.equal(plays(calls).filter((c) => /player_tm/.test(c.url)).length, 1);
  const out = api(tmRoute());
  await out.F1Api.prefetchTm('42', '1025');
  assert.equal(out.calls.length, 0);
});

test('a short block of the Tiledmedia request turns it off for a minute, not 30', async () => {
  let now = 1e12;
  class Clock extends Date { static now() { return now; } }
  let block = true;
  const route = tmRoute();
  const { F1Api, calls } = api((url, init) => /player_tm/.test(url) && block ? { status: 429, body: '<html>wait</html>', headers: { 'Retry-After': '1' } } : route(url, init), { Date: Clock });
  Object.assign(F1Api.state, { ascendon: 'ASC', entitlement: 'ENT' });
  await F1Api.prefetchTm('42', '1025');
  block = false;
  now += 2 * 60 * 1000;
  assert.equal((await F1Api.play('42', '1033', { hdr: true, tm: true })).hlsAes, true);
  assert.equal(plays(calls).filter((c) => /player_tm/.test(c.url)).length, 2);
});

test('subtitle and audio languages are read exactly: ASSOC-LANGUAGE is no LANGUAGE, and en is eng', async () => {
  const answer = tmAnswer('HDR_UHD_HLSCK');
  answer.resultObj.tme.feeds.forEach((f) => { f.subtitle_track_names = { eng_subtitle: 'English' }; });
  const sub = (attrs) => TM_MASTER.replace('#EXT-X-STREAM-INF:BANDWIDTH=20000000,VIDEO-RANGE=HLG,AUDIO="a"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",' + attrs + ',NAME="x",URI="x.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=20000000,VIDEO-RANGE=HLG,AUDIO="a",SUBTITLES="s"');
  const assoc = signedIn(tmRoute({ answer, master: sub('ASSOC-LANGUAGE="eng",LANGUAGE="spa"') }));
  assert.equal((await assoc.F1Api.play('42', '1033', { hdr: true, tm: true })).url, HDR.url);
  const twoLetter = signedIn(tmRoute({ answer, master: sub('LANGUAGE="en"') }));
  assert.equal((await twoLetter.F1Api.play('42', '1033', { hdr: true, tm: true, langs: ['eng', 'spa'] })).hlsAes, true);
});

test('the HDR check\'s master copy serves streamInfo only for the same sign-in, from where it was answered', async () => {
  const route = tmRoute();
  const { F1Api, calls } = signedIn((url, init) => url === 'https://cdn/tm/1033/master.m3u8' ? { body: TM_MASTER, url: 'https://cdn2/moved/master.m3u8' } : route(url, init));
  const stream = await F1Api.play('42', '1033', { hdr: true, tm: true });
  await F1Api.streamInfo(stream.url).catch(() => null);
  assert.ok(calls.some((c) => c.url === 'https://cdn2/moved/2160p.m3u8'));   // variants from the answering address
  F1Api.state.ascendon = 'OTHER';
  await F1Api.streamInfo(stream.url).catch(() => null);
  assert.equal(calls.filter((c) => c.url === stream.url).length, 2);         // another sign-in reads it again
});

test('a Tiledmedia request that never answers stops holding starts after 6 s: the usual HDR offer is asked', async () => {
  const timers = [];
  const route = tmRoute();
  const { F1Api, calls } = api((url, init) => /player_tm/.test(url) ? HANG : route(url, init),
    { setTimeout: (fn, ms) => { if (ms === 6000) { timers.push(fn); return 1; } return setTimeout(fn, ms); } });
  Object.assign(F1Api.state, { ascendon: 'ASC', entitlement: 'ENT' });
  F1Api.prefetchTm('42', '1025');                 // hangs
  const started = F1Api.play('42', '1033', { hdr: true, tm: true });
  await new Promise((r) => setImmediate(r));
  timers.forEach((fn) => fn());                  // its 6 s are up
  assert.equal((await started).url, HDR.url);    // the usual HDR offer, not SDR after 8 s
  const again = await F1Api.play('42', '1033', { hdr: true, tm: true });
  assert.equal(again.url, HDR.url);
  assert.equal(plays(calls).filter((c) => /player_tm/.test(c.url)).length, 1);   // the hung one is not joined again
});


test('F1\'s 4K offer unavailable for a moment (503) is asked again after a minute; its refusal (a 500) is kept 30 min', async () => {
  let now = Date.now();
  const clock = class extends Date { static now() { return now; } };
  const tmPlays = (calls) => plays(calls).filter((c) => /player_tm/.test(c.url)).length;
  for (const [status, again] of [[503, 2], [500, 1]]) {
    const route = (url, init) => /player_tm/.test(url) ? { status, body: { message: status === 500 ? 'Failed to evaluate stream rule' : 'Service Unavailable' } } : tmRoute()(url, init);
    const { F1Api, calls } = api(route, { Date: clock });
    Object.assign(F1Api.state, { ascendon: 'ASC', entitlement: 'ENT', location: { entitlement: 'PREMIUM' } });
    await F1Api.play('42', '1033', { hdr: true, tm: true });
    now += 2 * 60 * 1000;   // two minutes later, the same video
    await F1Api.play('42', '1033', { hdr: true, tm: true });
    assert.equal(tmPlays(calls), again, 'HTTP ' + status);
  }
});
