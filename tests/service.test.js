const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const url = require('node:url');
const vm = require('node:vm');

/** Loads service.js with fake http/https modules that answer from `routes` (url -> response); opts.globals: timers etc. */
function service(routes, opts = {}) {
  const requested = [];
  const lib = {
    Agent: function Agent() {},   // as Node's: the helper keeps its connections in one
    get(opts, cb) {
      requested.push(opts.href);
      const r = (routes || {})[opts.href] || { status: 404, body: 'missing' };
      const res = new EventEmitter();
      res.statusCode = r.status || 200;
      res.headers = r.headers || {};
      res.resume = () => {};
      setImmediate(() => {
        cb(res);
        if (r.body != null) res.emit('data', Buffer.isBuffer(r.body) ? r.body : Buffer.from(r.body));
        res.emit('end');
      });
      return { setTimeout() {}, on() {}, abort() {} };
    },
    ...(opts.http || {})
  };
  const module = { exports: {} };
  const context = vm.createContext({
    require: (name) => ({ http: lib, https: lib, url })[name],
    module, Buffer, Uint8Array, console, Date, setInterval, clearInterval, ...(opts.globals || {})
  });
  vm.runInContext(readFileSync('app/service/service.js', 'utf8'), context);
  return { s: context, requested, module };
}

/** Calls the request handler and resolves with { status, headers, body }. */
function get(s, path) {
  return new Promise((resolve) => {
    const res = Object.assign(new EventEmitter(), { writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(body) { resolve({ status: this.status, headers: this.headers, body }); } });
    s.handle({ url: path }, res);
  });
}

const box = (type, payload) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.length, 0);
  head.write(type, 4, 'ascii');
  return Buffer.concat([head, payload]);
};
const u32 = (...values) => Buffer.concat(values.map((v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; }));

/** A media segment: moof(mfhd, traf(tfhd, trun, senc)) followed by mdat. */
function segment({ trunCount = 300, sencFlags = 0, sencCount = 0 } = {}) {
  const traf = box('traf', Buffer.concat([
    box('tfhd', u32(0, 1)),
    box('trun', u32(0, trunCount)),
    box('senc', u32(sencFlags, sencCount))
  ]));
  return Buffer.concat([box('moof', Buffer.concat([box('mfhd', u32(0, 7)), traf])), box('mdat', Buffer.from('media'))]);
}
const sencCount = (buf) => buf.readUInt32BE(buf.indexOf('senc') + 8);

const b64url = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

test('patchSenc sets an empty senc sample count to the trun sample count', () => {
  const { s } = service();
  assert.equal(sencCount(s.patchSenc(segment({ trunCount: 345 }))), 345);
});

test('patchSenc leaves a senc that already has a sample count alone', () => {
  const { s } = service();
  assert.equal(sencCount(s.patchSenc(segment({ trunCount: 345, sencCount: 12 }))), 12);
});

test('patchSenc leaves a senc with flags (subsample entries) alone', () => {
  const { s } = service();
  assert.equal(sencCount(s.patchSenc(segment({ trunCount: 345, sencFlags: 2 }))), 0);
});

test('patchSenc returns other data unchanged', () => {
  const { s } = service();
  const init = box('ftyp', Buffer.from('iso6cmfc'));
  assert.deepEqual(s.patchSenc(Buffer.from(init)), init);
  const truncated = segment().subarray(0, 20);
  assert.deepEqual(s.patchSenc(Buffer.from(truncated)), truncated);
});

test('patchSenc leaves intact boxes that are too short for their fields alone', () => {
  const { s } = service();
  // Well-formed enclosing boxes, but a senc (or trun) too small to hold its sample count, at the very end of the
  // buffer: reading the count would run past it (an exception in the helper's fetch callback).
  const short = (sencBody, trunBody) => box('moof', Buffer.concat([box('mfhd', u32(0, 7)), box('traf', Buffer.concat([
    box('tfhd', u32(0, 1)), box('trun', trunBody), box('senc', sencBody)]))]));
  for (const seg of [short(u32(0, 0).subarray(0, 4), u32(0, 300)), short(u32(0, 0), u32(0, 300).subarray(0, 4))]) {
    assert.equal(s.patchSenc(seg), seg);
  }
  const whole = segment({ trunCount: 345 });
  assert.equal(sencCount(s.patchSenc(whole)), 345, 'whole segments are still patched');
});

test('isoSeconds parses manifest durations', () => {
  const { s } = service();
  assert.equal(s.isoSeconds('PT25S'), 25);
  assert.equal(s.isoSeconds('PT1H2M3.5S'), 3723.5);
  assert.equal(s.isoSeconds('P1DT2H'), 93600);
  assert.equal(s.isoSeconds('PT24663H2M24S'), 88786944);
  assert.equal(s.isoSeconds(''), 0);
  assert.equal(s.isoSeconds(null), 0);
});

test('base64url round-trips CDN base URLs', () => {
  const { s } = service();
  const base = 'https://ott-video-cf.formula1.com/v2/pa_abc~x/out/v1/Main/?a=1&b=2/';
  const encoded = s.b64urlEncode(base);
  assert.doesNotMatch(encoded, /[+/=]/);
  assert.equal(s.b64urlDecode(encoded), base);
});

const AST = Date.parse('2024-01-01T00:00:00Z');
const LIVE_MPD = `<?xml version="1.0"?>
<MPD type="dynamic" availabilityStartTime="2024-01-01T00:00:00Z" minimumUpdatePeriod="PT6S">
<Period id="1" start="PT0S">
<AdaptationSet contentType="video"><SegmentTemplate timescale="1000" presentationTimeOffset="0"><SegmentTimeline><S t="0" d="6000" r="99"/></SegmentTimeline></SegmentTemplate></AdaptationSet>
<AdaptationSet contentType="text"><SegmentTemplate timescale="1000"><SegmentTimeline><S t="590000" d="6000" r="1"/></SegmentTimeline></SegmentTemplate></AdaptationSet>
</Period></MPD>`;

test('timeShift trims every timeline to the segments that existed shift seconds ago', () => {
  const { s } = service();
  const out = s.timeShift(LIVE_MPD, 60, AST + 600000);
  assert.match(out, /<SegmentTimeline><S t="0" d="6000" r="89"\/><\/SegmentTimeline>/);
});

test('timeShift moves availabilityStartTime forward by the shift', () => {
  const { s } = service();
  const out = s.timeShift(LIVE_MPD, 60, AST + 600000);
  assert.match(out, /availabilityStartTime="2024-01-01T00:01:00.000Z"/);
});

test('timeShift drops adaptation sets that have no segments yet at the shifted time', () => {
  const { s } = service();
  const out = s.timeShift(LIVE_MPD, 60, AST + 600000);
  assert.doesNotMatch(out, /contentType="text"/);
  assert.match(out, /contentType="video"/);
});

test('timeShift splits a repeated run at the cut and keeps later runs out', () => {
  const { s } = service();
  const mpd = LIVE_MPD.replace('<S t="0" d="6000" r="99"/>', '<S t="0" d="6000" r="9"/><S d="5000" r="99"/>');
  const out = s.timeShift(mpd, 60, AST + 140000); // edge 80 s: ten 6 s segments, then four 5 s ones
  assert.match(out, /<S t="0" d="6000" r="9"\/><S t="60000" d="5000" r="3"\/><\/SegmentTimeline>/);
});

test('timeShift keeps what lies before the cut of an open-ended run (r="-1")', () => {
  const { s } = service();
  // r="-1" (repeat to the period's end, a sliding live window) has no finite span to cap by: the same
  // 90 segments as with an explicit r="99" must survive the shift, not none at all.
  const mpd = LIVE_MPD.replace('<S t="0" d="6000" r="99"/>', '<S t="0" d="6000" r="-1"/>');
  const out = s.timeShift(mpd, 60, AST + 600000);
  assert.match(out, /<SegmentTimeline><S t="0" d="6000" r="89"\/><\/SegmentTimeline>/);
  assert.match(out, /contentType="video"/, 'the adaptation set is not dropped');
});

test('timeShift leaves static manifests and manifests without a start time alone', () => {
  const { s } = service();
  const vod = LIVE_MPD.replace('type="dynamic"', 'type="static"');
  assert.equal(s.timeShift(vod, 60, AST + 600000), vod);
  const noAst = LIVE_MPD.replace(' availabilityStartTime="2024-01-01T00:00:00Z"', '');
  assert.equal(s.timeShift(noAst, 60, AST + 600000), noAst);
});

const LANG_MPD = `<MPD><Period>
<AdaptationSet contentType="video" id="v"></AdaptationSet>
<AdaptationSet contentType="audio" lang="eng" id="a1"></AdaptationSet>
<AdaptationSet contentType="audio" lang="deu" id="a2"></AdaptationSet>
<AdaptationSet contentType="audio" lang="fra-FR" id="a3"></AdaptationSet>
<AdaptationSet mimeType="application/mp4" lang="eng" id="t1"><Representation codecs="stpp"/></AdaptationSet>
<AdaptationSet contentType="text" lang="fra" id="t2"></AdaptationSet>
</Period></MPD>`;
const order = (mpd) => (mpd.match(/id="\w+"/g) || []).map((m) => m.slice(4, -1)).join(' ');

test('preferLanguages moves the preferred audio track first, keeping the others in order', () => {
  const { s } = service();
  assert.equal(order(s.preferLanguages(LANG_MPD, { audio: 'fra' })), 'v a3 a1 a2 t1 t2');
});

test('preferLanguages moves the preferred subtitles first, recognising stpp subtitles', () => {
  const { s } = service();
  assert.equal(order(s.preferLanguages(LANG_MPD, { text: 'fra' })), 'v a1 a2 a3 t2 t1');
  assert.equal(order(s.preferLanguages(LANG_MPD, { audio: 'deu', text: 'fra' })), 'v a2 a1 a3 t2 t1');
});

test('preferLanguages leaves the manifest alone for languages it does not have', () => {
  const { s } = service();
  assert.equal(s.preferLanguages(LANG_MPD, { audio: 'jpn', text: 'nld' }), LANG_MPD);
  assert.equal(s.preferLanguages(LANG_MPD, {}), LANG_MPD);
});

test('rewriteManifest points the period at the CDN and only audio at the local proxy', () => {
  const { s } = service();
  const mpd = '<MPD><Period id="1"><AdaptationSet contentType="video"></AdaptationSet><AdaptationSet contentType="audio" lang="eng"></AdaptationSet></Period></MPD>';
  const out = s.rewriteManifest(mpd, 'https://cdn.formula1.com/live/main/index.mpd?start=1&end=2');
  assert.match(out, /<Period id="1"><BaseURL>https:\/\/cdn\.formula1\.com\/live\/main\/<\/BaseURL>/);
  const proxied = /<AdaptationSet contentType="audio" lang="eng"><BaseURL>http:\/\/127\.0\.0\.1:18765\/s\/([^/]+)\/<\/BaseURL>/.exec(out);
  assert.ok(proxied, out);
  assert.equal(s.b64urlDecode(proxied[1]), 'https://cdn.formula1.com/live/main/');
  assert.doesNotMatch(out, /<AdaptationSet contentType="video"><BaseURL>/);
});

test('the launcher shell contract: the delegate exports handle and never owns the socket when external', () => {
  const servers = [];
  const http = {
    createServer(handler) {
      const server = { handler, on() {}, listen(port, addr) { this.port = port; this.addr = addr; } };
      servers.push(server);
      return server;
    }
  };
  const { module } = service(null, { http });
  // shell/service.js requires delegate.handle or the bundle cannot start on the TV.
  assert.equal(typeof module.exports.handle, 'function', 'module.exports.handle must exist');
  assert.equal(typeof module.exports.onStart, 'function', 'module.exports.onStart must exist');
  module.exports.onStart({ externalServer: true });
  module.exports.onRequest({ externalServer: true });
  assert.equal(servers.length, 0, 'the shell owns port 18765; a delegated start must not listen again');
  // Standalone use (packages without the shell) still creates its own server.
  module.exports.onStart();
  assert.equal(servers.length, 1);
  assert.equal(servers[0].port, 18765);
  assert.equal(servers[0].addr, '127.0.0.1');
});

test('GET /ping answers ok', async () => {
  const { s } = service();
  const r = await get(s, '/ping');
  assert.equal(r.status, 200);
  assert.equal(String(r.body), 'ok');
});

test('GET /mpd answers a malformed language preference with the unsorted manifest, not a crash', async () => {
  const src = 'https://cdn.formula1.com/live/main/index.mpd';
  const { s } = service({ [src]: { body: LANG_MPD } });
  const r = await get(s, '/mpd?u=' + encodeURIComponent(src) + '&audio=a(');
  assert.equal(r.status, 200);
  assert.equal(String(r.body), String((await get(s, '/mpd?u=' + encodeURIComponent(src))).body),
    'the manifest is served as if no preference was given');
});

test('GET /mpd only fetches from F1 CDNs: no files, no home-network or other hosts', async () => {
  const { s, requested } = service();
  for (const target of ['file:///opt/usr/home/owner/secret.txt', 'http://192.168.1.1/', 'https://example.com/x.mpd',
    'http://cdn.formula1.com/x.mpd', 'https://formula1.com.evil.test/x.mpd']) {
    const r = await get(s, '/mpd?u=' + encodeURIComponent(target));
    assert.equal(r.status, 403, target);
  }
  assert.equal(requested.length, 0);
});

test('GET /mpd serves the rewritten manifest with the preferred audio first', async () => {
  const src = 'https://cdn.formula1.com/live/main/index.mpd';
  const { s } = service({ [src]: { body: LANG_MPD } });
  const r = await get(s, '/mpd?u=' + encodeURIComponent(src) + '&audio=deu');
  assert.equal(r.status, 200);
  assert.equal(r.headers['Content-Type'], 'application/dash+xml');
  assert.equal(r.headers['Access-Control-Allow-Origin'], '*');
  const body = String(r.body);
  assert.match(body, /<BaseURL>https:\/\/cdn\.formula1\.com\/live\/main\/<\/BaseURL>/);
  assert.equal(order(body), 'v a2 a1 a3 t1 t2');
});

test('GET /mpd follows redirects and passes upstream errors through', async () => {
  const src = 'https://cdn.formula1.com/a.mpd';
  const { s, requested } = service({
    [src]: { status: 302, headers: { location: '/b.mpd' } },
    'https://cdn.formula1.com/b.mpd': { status: 403, body: 'geo' }
  });
  const r = await get(s, '/mpd?u=' + encodeURIComponent(src));
  assert.deepEqual(requested, [src, 'https://cdn.formula1.com/b.mpd']);
  assert.equal(r.status, 403);
  assert.equal(String(r.body), 'geo');
});

test('GET /mpd resolves segments against the address a redirect led to', async () => {
  const src = 'https://cdn.formula1.com/entry/index.mpd';
  const { s } = service({
    [src]: { status: 302, headers: { location: '/actual/main/index.mpd' } },
    'https://cdn.formula1.com/actual/main/index.mpd': { body: LIVE_MPD }
  });
  const body = String((await get(s, '/mpd?u=' + encodeURIComponent(src))).body);
  assert.match(body, /<BaseURL>https:\/\/cdn\.formula1\.com\/actual\/main\/<\/BaseURL>/);
  assert.doesNotMatch(body, /\/entry\//);
});

test('GET /mpd keeps the requested base when a redirect leaves formula1.com, which the audio proxy refuses', async () => {
  const src = 'https://ott.formula1.com/live/index.mpd';
  const { s } = service({
    [src]: { status: 302, headers: { location: 'https://cdn.example.net/x/index.mpd' } },
    'https://cdn.example.net/x/index.mpd': { body: LIVE_MPD }
  });
  const body = String((await get(s, '/mpd?u=' + encodeURIComponent(src))).body);
  assert.match(body, /<BaseURL>https:\/\/ott\.formula1\.com\/live\/<\/BaseURL>/);
});

test('GET /mpd with shift time-shifts a live manifest', async () => {
  const src = 'https://cdn.formula1.com/live/index.mpd';
  const { s } = service({ [src]: { body: LIVE_MPD } });
  const r = await get(s, '/mpd?u=' + encodeURIComponent(src) + '&shift=60');
  assert.match(String(r.body), /availabilityStartTime="2024-01-01T00:01:00.000Z"/);
});

test('GET /s/ fetches the segment from the CDN and fixes its sample count', async () => {
  const base = 'https://ott-video-cf.formula1.com/out/v1/Main/';
  const { s, requested } = service({ [base + 'audio_eng_42.mp4']: { body: segment({ trunCount: 280 }), headers: { 'content-type': 'video/iso.segment' } } });
  const r = await get(s, '/s/' + b64url(base) + '/audio_eng_42.mp4');
  assert.deepEqual(requested, [base + 'audio_eng_42.mp4']);
  assert.equal(r.status, 200);
  assert.equal(r.headers['Content-Type'], 'video/iso.segment');
  assert.equal(sencCount(r.body), 280);
});

test('GET /s/ keeps the segment\'s query string', async () => {
  const base = 'https://ott-video-cf.formula1.com/out/v1/Main/';
  const { s, requested } = service({ [base + 'audio_eng_42.mp4?token=abc&n=1']: { body: segment() } });
  const r = await get(s, '/s/' + b64url(base) + '/audio_eng_42.mp4?token=abc&n=1');
  assert.deepEqual(requested, [base + 'audio_eng_42.mp4?token=abc&n=1']);
  assert.equal(r.status, 200);
});

test('GET /s/ refuses hosts other than F1\'s CDNs', async () => {
  const { s, requested } = service();
  for (const base of ['https://evil.example/', 'http://ott.formula1.com/', 'https://formula1.com.evil.example/',
    'https://someone.akamaized.net/', 'https://f1prodlive.akamaized.net.evil.example/']) {
    const r = await get(s, '/s/' + b64url(base) + '/x.mp4');
    assert.equal(r.status, 403, base);
  }
  assert.deepEqual(requested, []);
});

test('unknown paths, and /mpd without a URL, are 404', async () => {
  const { s } = service();
  assert.equal((await get(s, '/nope')).status, 404);
  assert.equal((await get(s, '/mpd')).status, 404);
});

function post(s, path, body) {
  return new Promise(resolve => {
    const req = new EventEmitter(); req.url=path; req.method='POST';
    const res={writeHead(status, headers){this.status=status;this.headers=headers;},end(body){resolve({status:this.status,headers:this.headers,body});}};
    s.handle(req,res);
    req.emit('data',Buffer.from(body)); req.emit('end');
  });
}
test('prepared VOD manifests have distinct bounded loopback URLs', async () => {
  const {s}=service();
  const one='<MPD type="static"><Period id="one"/></MPD>', two='<MPD type="static"><Period id="two"/></MPD>';
  assert.equal((await post(s,'/vod/one.mpd',one)).status,201);
  assert.equal((await post(s,'/vod/two.mpd',two)).status,201);
  assert.equal((await get(s,'/vod/one.mpd')).body.toString(),one);
  assert.equal((await get(s,'/vod/two.mpd')).body.toString(),two);
  assert.equal((await get(s,'/vod/missing.mpd')).status,404);
  assert.equal((await post(s,'/vod/bad.mpd','not a manifest')).status,400);
  assert.equal((await post(s,'/vod/big.mpd','x'.repeat(2*1024*1024+1))).status,413);
  for(let i=0;i<5;i++)await post(s,'/vod/new'+i+'.mpd',one);
  assert.equal((await get(s,'/vod/one.mpd')).status,404);
});

// Live HDR: a live manifest as F1 sends it (FP3, Mexico 2026), and the app's HLG set for it.
const LIVE_HDR_MPD = '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="dynamic" availabilityStartTime="2024-01-01T00:00:00Z" minimumUpdatePeriod="PT6S">' +
  '<Period id="1" start="PT24830H49M49.440S">' +
  '<AdaptationSet contentType="video" mimeType="video/mp4"><SegmentTemplate timescale="50000" media="v_$RepresentationID$_$Number$.mp4" initialization="v_init.mp4" startNumber="311365738" presentationTimeOffset="89672909472000">' +
  '<SegmentTimeline><S t="89673332256000" d="288000" r="738"/></SegmentTimeline></SegmentTemplate><Representation id="SDR_5" bandwidth="6144000" height="1080"/></AdaptationSet>' +
  '<AdaptationSet contentType="audio" lang="eng"><SegmentTemplate timescale="48000" media="a_$Number$.mp4" startNumber="311365738"><SegmentTimeline><S t="86086398965760" d="276480" r="738"/></SegmentTimeline></SegmentTemplate><Representation id="A" bandwidth="128000"/></AdaptationSet>' +
  '<AdaptationSet contentType="application" codecs="stpp" lang="eng"><SegmentTemplate timescale="50000" media="t_$Number$.mp4" startNumber="311365738"><SegmentTimeline><S t="89673332256000" d="288000" r="738"/></SegmentTimeline></SegmentTemplate><Representation id="T" bandwidth="256"/></AdaptationSet>' +
  '<AdaptationSet contentType="video" mimeType="video/mp4"><EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="1"/><Representation id="TRICK" bandwidth="33333"/></AdaptationSet>' +
  '</Period></MPD>';
const HLG_SET = '<AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="hlg0" bandwidth="18000000">' +
  '<SegmentTemplate timescale="50000" presentationTimeOffset="89672909472000" startNumber="311365738" media="https://ott-video-cf.formula1.com/hdr/seg_$Number$.mp4"><!--timeline--></SegmentTemplate></Representation></AdaptationSet>';

test('live HDR: the stored HLG set replaces the official video, on the official timeline of each refresh', async () => {
  const live = 'https://ott-video-cf.formula1.com/v2/x/Main/index.mpd';
  const { s } = service({ [live]: { body: LIVE_HDR_MPD } });
  assert.equal((await post(s, '/hdr/abc-1', HLG_SET)).status, 201);
  assert.equal((await post(s, '/hdr/bad', '<AdaptationSet>no timeline</AdaptationSet>')).status, 400);
  assert.equal((await get(s, '/hdr/abc-1')).status, 404, 'stored sets are for the manifest only');
  const r = await get(s, '/mpd?u=' + encodeURIComponent(live) + '&audio=eng&hdr=abc-1&notext=1');
  assert.equal(r.status, 200);
  const mpd = r.body.toString();
  assert.ok(mpd.includes('<Representation id="hlg0" bandwidth="18000000"><SegmentTemplate timescale="50000" presentationTimeOffset="89672909472000" startNumber="311365738" media="https://ott-video-cf.formula1.com/hdr/seg_$Number$.mp4"><SegmentTimeline><S t="89673332256000" d="288000" r="738"/></SegmentTimeline></SegmentTemplate>'));
  assert.ok(!mpd.includes('SDR_5'), 'the SDR video is gone');
  assert.ok(mpd.includes('TRICK'), 'other video sets (trick play) stay');
  assert.ok(!mpd.includes('codecs="stpp"'), 'subtitles are the app\'s');
  assert.match(mpd, /contentType="audio" lang="eng"><BaseURL>http:\/\/127\.0\.0\.1:18765\/s\//);
  // Without the stored set (e.g. after the helper restarted) the manifest fails, and the app falls back.
  assert.equal((await get(s, '/mpd?u=' + encodeURIComponent(live) + '&hdr=gone')).status, 502);
});

test('live HDR: a refresh that moves the window start renumbers the swapped-in video like the official one', async () => {
  const live = 'https://ott-video-cf.formula1.com/v2/x/Main/index.mpd';
  const moved = LIVE_HDR_MPD.replace('startNumber="311365738" presentationTimeOffset="89672909472000"', 'startNumber="311365800" presentationTimeOffset="89672927328000"');
  const { s } = service({ [live]: { body: moved } });
  await post(s, '/hdr/abc-9', HLG_SET);
  const mpd = (await get(s, '/mpd?u=' + encodeURIComponent(live) + '&hdr=abc-9&notext=1')).body.toString();
  assert.ok(mpd.includes('<Representation id="hlg0" bandwidth="18000000"><SegmentTemplate timescale="50000" presentationTimeOffset="89672927328000" startNumber="311365800"'));
});

test('live HDR: a time-shifted start trims the HLG timeline like the rest', async () => {
  const live = 'https://ott-video-cf.formula1.com/v2/x/Main/index.mpd';
  const { s } = service({ [live]: { body: LIVE_HDR_MPD } });
  await post(s, '/hdr/abc-2', HLG_SET);
  const realNow = Date.now;
  // The timeline's end: 739 segments from 1793466645.12 (Unix seconds); ask for 10 minutes behind it.
  const end = (89673332256000 + 739 * 288000) / 50000 - 1793458189.44 + Date.parse('2024-01-01T00:00:00Z') / 1000 + 89390989.44;
  try {
    Date.now = () => end * 1000;
    const mpd = (await get(s, '/mpd?u=' + encodeURIComponent(live) + '&shift=600&hdr=abc-2')).body.toString();
    const hlg = /<Representation id="hlg0"[\s\S]*?<S t="89673332256000" d="288000" r="(\d+)"\/>/.exec(mpd);
    assert.ok(hlg, 'the HLG video is still there');
    assert.ok(Math.abs(+hlg[1] - (738 - 600 / 5.76)) <= 1, 'trimmed to 10 minutes behind: r=' + hlg[1]);
  } finally { Date.now = realNow; }
});

// Live 5.1: the app's AC-3 sets follow the HLG set after <!--audio-->, each waiting for the official audio's timeline.
const AC3_SET = (lang) => '<AdaptationSet xmlns:cenc="urn:mpeg:cenc:2013" contentType="audio" mimeType="audio/mp4" lang="' + lang + '"><Representation id="mc0" bandwidth="384000" codecs="ac-3">' +
  '<SegmentTemplate timescale="48000" presentationTimeOffset="1" startNumber="1" media="http://127.0.0.1:18765/s/x/a51_$Number$.mp4"><!--timeline--></SegmentTemplate></Representation></AdaptationSet>';

test('live HDR 5.1: the AC-3 sets go on the official audio timeline, before the stereo, and follow the language order', async () => {
  const live = 'https://ott-video-cf.formula1.com/v2/x/Main/index.mpd';
  const { s } = service({ [live]: { body: LIVE_HDR_MPD } });
  assert.equal((await post(s, '/hdr/mc-1', HLG_SET + '<!--audio-->' + AC3_SET('eng') + AC3_SET('spa'))).status, 201);
  const mpd = (await get(s, '/mpd?u=' + encodeURIComponent(live) + '&audio=eng&hdr=mc-1&notext=1')).body.toString();
  const sets = mpd.match(/<AdaptationSet\b[^>]*>/g);
  assert.deepEqual(sets.map((h) => (/contentType="(\w+)"/.exec(h) || [])[1] + ':' + ((/lang="(\w+)"/.exec(h) || [])[1] || '')),
    ['video:', 'audio:eng', 'audio:spa', 'audio:eng', 'video:']);
  assert.ok(mpd.indexOf('codecs="ac-3"') < mpd.indexOf('<Representation id="A"'), 'the 5.1 comes first');
  // The audio's own timeline and addressing (its startNumber; the official audio has no offset: the DASH default 0, not the stored one).
  assert.ok(mpd.includes('<SegmentTemplate timescale="48000" presentationTimeOffset="0" startNumber="311365738" media="http://127.0.0.1:18765/s/x/a51_$Number$.mp4"><SegmentTimeline><S t="86086398965760" d="276480" r="738"/></SegmentTimeline>'));
  assert.ok(mpd.includes('<S t="89673332256000" d="288000" r="738"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet>'), 'the HLG video keeps the video timeline');
  // Spanish chosen: the Spanish 5.1 first.
  const spa = (await get(s, '/mpd?u=' + encodeURIComponent(live) + '&audio=spa&hdr=mc-1&notext=1')).body.toString();
  assert.ok(spa.indexOf('lang="spa"') < spa.indexOf('lang="eng"'));
});

test('live HDR 5.1: without the official audio timeline the 5.1 is left out and the video still plays', async () => {
  const live = 'https://ott-video-cf.formula1.com/v2/x/Main/index.mpd';
  const noAudio = LIVE_HDR_MPD.replace(/<AdaptationSet contentType="audio"[\s\S]*?<\/AdaptationSet>/, '');
  const { s } = service({ [live]: { body: noAudio } });
  await post(s, '/hdr/mc-2', HLG_SET + '<!--audio-->' + AC3_SET('eng'));
  const r = await get(s, '/mpd?u=' + encodeURIComponent(live) + '&hdr=mc-2&notext=1');
  assert.equal(r.status, 200);
  assert.ok(!r.body.toString().includes('ac-3') && r.body.toString().includes('hlg0'));
});

test('GET /log lists recent requests by kind and CDN host, without paths or tokens', async () => {
  const live = 'https://ott-video-cf.formula1.com/v2/pa_TOKEN/Main/index.mpd?secret=1';
  const { s } = service({ [live]: { body: LIVE_HDR_MPD } });
  await post(s, '/hdr/abc-3', HLG_SET);
  await get(s, '/mpd?u=' + encodeURIComponent(live) + '&hdr=abc-3');
  await get(s, '/mpd?u=' + encodeURIComponent(live) + '&hdr=missing');
  await get(s, '/ping');
  const log = JSON.parse((await get(s, '/log')).body.toString());
  assert.deepEqual(log.map((r) => [r.kind, r.status, r.host]), [['hdr-set', 201, ''], ['live-hdr-mpd', 200, 'ott-video-cf.formula1.com'], ['live-hdr-mpd', 502, 'ott-video-cf.formula1.com']]);
  assert.ok(!JSON.stringify(log).includes('TOKEN') && !JSON.stringify(log).includes('secret'));
  assert.ok(log.every((r) => typeof r.ms === 'number'));
});

test('F1\'s Akamai CDN is served like its own: audio segments and live manifests', async () => {
  const live = 'https://f1prodlive.akamaized.net/v2/x/Main/index.mpd';
  const seg = 'https://f1prodlive.akamaized.net/v2/x/Main/a_1.mp4';
  const { s } = service({ [live]: { body: LIVE_HDR_MPD }, [seg]: { body: segment({ trunCount: 4 }) } });
  await post(s, '/hdr/akamai', HLG_SET);
  const mpd = await get(s, '/mpd?u=' + encodeURIComponent(live) + '&hdr=akamai&notext=1');
  assert.equal(mpd.status, 200);
  assert.ok(mpd.body.toString().includes('/s/' + b64url('https://f1prodlive.akamaized.net/v2/x/Main/') + '/'));
  assert.equal((await get(s, '/s/' + b64url('https://f1prodlive.akamaized.net/v2/x/Main/') + '/a_1.mp4')).status, 200);
});

test('timeShift: an open run (r="-1") ends at the next S@t, and a timeline without a first t starts at 0', () => {
  const { s } = service();
  const runs = LIVE_MPD.replace('<S t="0" d="6000" r="99"/>', '<S t="0" d="6000" r="-1"/><S t="60000" d="5000" r="99"/>');
  const out = s.timeShift(runs, 60, AST + 600000);   // cut at 540 s
  assert.match(out, /<SegmentTimeline><S t="0" d="6000" r="9"\/><S t="60000" d="5000" r="95"\/><\/SegmentTimeline>/);
  const untimed = s.timeShift(LIVE_MPD.replace('<S t="0" d="6000" r="99"/>', '<S d="6000" r="99"/>'), 60, AST + 600000);
  assert.match(untimed, /<SegmentTimeline><S t="0" d="6000" r="89"\/><\/SegmentTimeline>/);
});

test('fetchBuffer always answers once: timeouts, cut-off responses and unusable redirects', async () => {
  const calls = (fn) => new Promise((resolve) => { const got = []; fn((...a) => { got.push(a); setImmediate(() => resolve(got)); }); });
  let onTimeout;
  const hung = service(null, { http: { get() { return { setTimeout(ms, fn) { onTimeout = fn; }, on() {}, abort() {} }; } } }).s;
  const p1 = calls((cb) => hung.fetchBuffer('https://cdn.formula1.com/a', 0, cb));
  onTimeout();
  const t = await p1; assert.equal(t.length, 1); assert.match(String(t[0][0]), /timeout/);
  const cut = service(null, { http: { get(opts, cb) {
    const res = new EventEmitter(); res.statusCode = 200; res.headers = {};
    setImmediate(() => { cb(res); res.emit('data', Buffer.from('par')); res.emit('aborted'); });
    return { setTimeout() {}, on() {}, abort() {} };
  } } }).s;
  const c = await calls((cb) => cut.fetchBuffer('https://cdn.formula1.com/a', 0, cb));
  assert.equal(c.length, 1); assert.match(String(c[0][0]), /cut off/);
  const odd = service(null, { http: { get(opts, cb) {
    const res = new EventEmitter(); res.statusCode = 302; res.headers = { location: 'https://[' }; res.resume = () => {};
    setImmediate(() => cb(res));
    return { setTimeout() {}, on() {}, abort() {} };
  } } }).s;
  const r = await calls((cb) => odd.fetchBuffer('https://cdn.formula1.com/a', 3, cb));
  assert.equal(r.length, 1); assert.ok(r[0][0] instanceof Error || r[0][1] >= 300);
});

test('requests to one CDN host share one connection, also on the TVs\' Node, which opens one per request by default', async () => {
  const realHttp = require('node:http');
  let connections = 0;
  const server = realHttp.createServer((req, res) => res.end('segment'));
  server.on('connection', () => { connections++; });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  // Node before 19 (every TV but Tizen 10's): a request without an agent of its own gets a new connection.
  const oldDefault = new realHttp.Agent({ keepAlive: false });
  const tvHttp = { Agent: realHttp.Agent,
    get: (opts, cb) => realHttp.get(Object.assign({}, opts, { agent: opts.agent === undefined ? oldDefault : opts.agent }), cb) };
  const { s } = service(null, { http: tvHttp });
  const at = 'http://127.0.0.1:' + server.address().port + '/seg';
  try {
    for (let i = 0; i < 3; i++) {
      const body = await new Promise((resolve, reject) => s.fetchBuffer(at, 0, (err, status, b) => (err ? reject(err) : resolve(String(b)))));
      assert.equal(body, 'segment');
    }
    assert.equal(connections, 1, 'three segments, one connection');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a kept connection the CDN closed while it waited costs the request nothing: it goes again on a new one', async () => {
  let gets = 0;
  const http = { get(opts, cb) {
    gets++;
    const req = new EventEmitter();
    req.setTimeout = () => {}; req.abort = () => {};
    if (gets === 1) setImmediate(() => req.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })));
    else setImmediate(() => { const res = new EventEmitter(); res.statusCode = 200; res.headers = {}; cb(res); res.emit('data', Buffer.from('seg')); res.emit('end'); });
    return req;
  } };
  const { s } = service(null, { http });
  const got = await new Promise((resolve) => s.fetchBuffer('https://cdn.formula1.com/a', 0, (err, status, body) => resolve({ err, status, body })));
  assert.equal(got.err, null);
  assert.equal(String(got.body), 'seg');
  assert.equal(gets, 2);
});

test('timeShift: a last open run (r="-1") stops at the end of a Period with a duration', () => {
  const { s } = service();
  const mpd = LIVE_MPD.replace('<Period id="1" start="PT0S">', '<Period id="1" start="PT0S" duration="PT60S">')
    .replace('<S t="0" d="6000" r="99"/>', '<S t="0" d="6000" r="-1"/>');
  assert.match(s.timeShift(mpd, 60, AST + 600000), /<SegmentTimeline><S t="0" d="6000" r="9"\/><\/SegmentTimeline>/);
  // Two Periods (not something F1 sends): a first Period's length must not cap the open run at 60 s.
  const two = mpd.replace('</Period></MPD>', '</Period><Period id="2" start="PT60S"></Period></MPD>');
  assert.match(s.timeShift(two, 60, AST + 600000), /<S t="0" d="6000" r="89"\/>/);
});

test('GET /mpd follows redirects only to public https hosts', async () => {
  const src = 'https://cdn.formula1.com/live/main/index.mpd';
  for (const [to, ok] of [['http://192.168.1.1/private', false], ['https://192.168.1.1/x', false], ['https://router.local/x', false],
    ['https://f1-other.example.net/live/index.mpd', true]]) {
    const { s, requested } = service({ [src]: { status: 302, headers: { location: to } }, [to]: { body: LANG_MPD } });
    const r = await get(s, '/mpd?u=' + encodeURIComponent(src));
    assert.equal(r.status, ok ? 200 : 502, to);
    assert.equal(requested.includes(to), ok, to);
  }
});

test('POST /updates/check is only for the app\'s own pages, like the shell\'s launcher routes', async () => {
  const { s } = service();
  const call = (origin) => new Promise((resolve) => {
    const req = new EventEmitter();
    req.url = '/updates/check'; req.method = 'POST';
    if (origin !== undefined) req.headers = { origin };
    const res = Object.assign(new EventEmitter(), { writeHead(status) { this.status = status; }, end(body) { resolve({ status: this.status, body: String(body) }); } });
    s.handle(req, res);
  });
  assert.deepEqual(await call('https://evil.test'), { status: 403, body: 'local page required' },
    'a foreign origin never reaches the downloader');
  assert.equal((await call('null')).status, 404, 'file:// pages reach the route (404: no launcher in this harness)');
  assert.equal((await call()).status, 404, 'and so do requests without an Origin header');
});

test('POST /updates/channel (test versions) is only for the app\'s own pages and only takes stable or prerelease', async () => {
  const { s } = service();
  const call = (url, origin) => new Promise((resolve) => {
    const req = new EventEmitter();
    req.url = url; req.method = 'POST';
    if (origin !== undefined) req.headers = { origin };
    const res = Object.assign(new EventEmitter(), { writeHead(status) { this.status = status; }, end(body) { resolve({ status: this.status, body: String(body) }); } });
    s.handle(req, res);
  });
  assert.deepEqual(await call('/updates/channel?name=prerelease', 'https://evil.test'), { status: 403, body: 'local page required' });
  assert.equal((await call('/updates/channel?name=prerelease', 'null')).status, 404, 'no launcher in this harness');
});

test('a replaced helper leaves no connection open behind it', async () => {
  const realHttp = require('node:http');
  const sockets = [];
  const server = realHttp.createServer((req, res) => res.end('segment'));
  server.on('connection', (c) => sockets.push(c));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { s, module } = service(null, { http: { Agent: realHttp.Agent, get: realHttp.get } });
  try {
    await new Promise((resolve, reject) => s.fetchBuffer('http://127.0.0.1:' + server.address().port + '/seg', 0, (err) => (err ? reject(err) : resolve())));
    assert.equal(sockets.length, 1);
    const closed = new Promise((resolve) => sockets[0].on('close', resolve));
    module.exports.onExit();
    await Promise.race([closed, new Promise((resolve, reject) => setTimeout(() => reject(new Error('still open after the helper was replaced')), 2000))]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a batch that already failed on one feed starts none of the other feeds\' retries', async () => {
  const busy = 'https://ott-video-cf.formula1.com/v2/x/f0/seg_9.mp4', gone = 'https://ott-video-cf.formula1.com/v2/x/f1/seg_9.mp4';
  const { s, requested } = service({ [busy]: { status: 500, body: 'busy' }, [gone]: { status: 404, body: 'missing' } }, { globals: { setTimeout } });
  const err = await new Promise((resolve) => s.fetchAll([busy, gone], (e) => resolve(e)));
  assert.match(String(err), /HTTP 404/);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(requested.filter((u) => u === busy).length, 1, 'the CDN was asked again for a segment nobody can use');
});

test('a media segment that redirects to the home network is refused, like a manifest', async () => {
  const base = 'https://ott-video-cf.formula1.com/v2/x/';
  const local = 'http://192.168.1.1/admin';
  const routes = { [base + 'f0/seg_9.mp4']: { status: 302, headers: { location: local } }, [base + 'audio_9.mp4']: { status: 302, headers: { location: local } } };
  const { s, requested } = service(routes, { globals: { setTimeout } });
  const err = await new Promise((resolve) => s.fetchAll([base + 'f0/seg_9.mp4'], (e) => resolve(e)));
  assert.ok(err, 'a grid segment from the home network');
  const audio = await get(s, '/s/' + Buffer.from(base).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') + '/audio_9.mp4');
  assert.notEqual(audio.status, 200, 'an audio segment from the home network');
  assert.ok(!requested.includes(local), 'the helper fetched from the home network');
});

test('a helper being replaced opens no new connection for the requests it had under way', async () => {
  const realHttp = require('node:http');
  let connections = 0;
  const server = realHttp.createServer(() => { /* never answers: the request is under way when the helper goes */ });
  server.on('connection', () => { connections++; });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { s, module } = service(null, { http: { Agent: realHttp.Agent, get: realHttp.get } });
  try {
    const failed = new Promise((resolve) => s.fetchBuffer('http://127.0.0.1:' + server.address().port + '/seg', 0, (err) => resolve(err)));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(connections, 1);
    module.exports.onExit();
    assert.ok(await failed, 'the request under way fails');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(connections, 1, 'the replaced helper connected again');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('the app can ask the helper to end: only its own pages, and only when the TV says this process is our helper', async () => {
  const post = (s, path, origin) => new Promise((resolve) => {
    const res = Object.assign(new EventEmitter(), { writeHead(status) { this.status = status; }, end(body) { resolve({ status: this.status, body: String(body) }); } });
    s.handle({ url: path, method: 'POST', headers: origin ? { origin } : {} }, res);
  });
  const helper = (id) => {
    const ended = { n: 0 };
    const tizen = { application: { getCurrentApplication: () => ({ appInfo: { id }, exit() { ended.n++; } }) } };
    return { ended, s: service(null, { globals: { setTimeout, tizen } }).s };
  };
  const ours = helper('F1TVtizen1.Helper');
  assert.equal((await post(ours.s, '/helper/exit', 'https://example.com')).status, 403, 'a web page elsewhere');
  const asked = await post(ours.s, '/helper/exit', 'file://');
  assert.deepEqual([asked.status, JSON.parse(asked.body).exiting], [200, true]);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(ours.ended.n, 1);
  // A process the TV says is another (a shared host of wrt:service copies): it says so, and goes on.
  const host = helper('com.samsung.tv.lightweight-node-service');
  assert.equal(JSON.parse((await post(host.s, '/helper/exit')).body).exiting, false);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(host.ended.n, 0);
  // While it serves video (a late or stray ask, a web page elsewhere): it goes on, the picture with it.
  const playing = helper('F1TVtizen1.Helper');
  await get(playing.s, '/s/' + Buffer.from('https://ott-video-cf.formula1.com/v2/x/').toString('base64').replace(/=+$/, '') + '/audio_9.mp4');
  assert.deepEqual(JSON.parse((await post(playing.s, '/helper/exit', 'file://')).body), { exiting: false, busy: true });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(playing.ended.n, 0);
});

test('a request that keeps failing is retried only in its batch\'s first 20 s (not ~62 s for one segment)', async () => {
  const seg = 'https://ott-video-cf.formula1.com/v2/x/f0/seg_9.mp4';
  let now = Date.now();
  // Each look at the clock: 25 s later (a request that hung for its whole timeout, then failed).
  const clock = class extends Date { static now() { now += 25000; return now; } };
  const { s, requested } = service({ [seg]: { status: 500, body: 'busy' } }, { globals: { setTimeout, Date: clock } });
  const err = await new Promise((resolve) => s.fetchAll([seg], (e) => resolve(e)));
  assert.match(String(err), /HTTP 500/);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(requested.filter((u) => u === seg).length, 1);
});

test('a retry whose wait ends after the 20 s window is not sent: the batch fails then', async () => {
  const seg = 'https://ott-video-cf.formula1.com/v2/x/f0/seg_9.mp4';
  const t0 = Date.now(), reads = [0, 19900, 20500];   // the batch starts; it fails at 19.9 s; the wait ends at 20.5 s
  const clock = class extends Date { static now() { return t0 + (reads.length > 1 ? reads.shift() : reads[0]); } };
  const { s, requested } = service({ [seg]: { status: 503, body: 'busy' } }, { globals: { setTimeout, Date: clock } });
  const err = await new Promise((resolve) => s.fetchAll([seg], (e) => resolve(e)));
  assert.match(String(err), /HTTP 503/);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(requested.filter((u) => u === seg).length, 1);
});
