const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

/**
 * Loads api.js + auth.js. `route(path, body, headers)` answers account API calls; timers run
 * right away so pairing polls without waiting 5 s.
 */
function auth(route, stored) {
  const store = { 'f1tv.session': stored ? JSON.stringify(stored) : null };
  const calls = [];
  const fetch = async (url, init) => {
    const path = url.replace('https://api.formula1.com', '');
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, body, headers: init.headers });
    const r = route ? await route(path, body, init.headers) : null;
    const text = JSON.stringify(r && r.body !== undefined ? r.body : r);
    return { ok: !(r && r.status >= 400), status: (r && r.status) || 200, text: async () => text };
  };
  const context = vm.createContext({
    fetch, URL, atob, encodeURIComponent, decodeURIComponent, Date, JSON, Math,
    localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } },
    setTimeout: (fn) => { setImmediate(fn); return 1; }, clearTimeout: () => {}
  });
  vm.runInContext(readFileSync('app/js/api.js', 'utf8'), context);
  vm.runInContext(readFileSync('app/js/auth.js', 'utf8'), context);
  return { Auth: context.Auth, calls, saved: () => JSON.parse(store['f1tv.session'] || '{}') };
}

const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jwt = (payload) => b64url({ alg: 'RS256' }) + '.' + b64url(payload) + '.sig';
const inSeconds = (s) => Math.floor(Date.now() / 1000) + s;

test('token returns the stored subscription token while it is valid', () => {
  const t = jwt({ exp: inSeconds(3600) });
  assert.equal(auth(null, { subscriptionToken: t }).Auth.token(), t);
});

test('token treats a token with less than a minute left as expired', () => {
  assert.equal(auth(null, { subscriptionToken: jwt({ exp: inSeconds(30) }) }).Auth.token(), null);
  assert.equal(auth(null, { subscriptionToken: jwt({ exp: inSeconds(-10) }) }).Auth.token(), null);
});

test('token keeps a token without a readable expiry, and is null when signed out', () => {
  const t = jwt({ FirstName: 'Alex' });
  assert.equal(auth(null, { subscriptionToken: t }).Auth.token(), t);
  assert.equal(auth(null, {}).Auth.token(), null);
});

test('profile reads the name and plan from the token, also with URL-safe base64', () => {
  // '?' and '>' encode to '/' and '+' in standard base64, '_' and '-' in base64url.
  const t = jwt({ FirstName: 'Zoë', LastName: '?>?>', SubscribedProduct: 'F1 TV Pro Monthly', exp: inSeconds(3600) });
  assert.match(t.split('.')[1], /[-_]/);
  const p = auth(null, { subscriptionToken: t }).Auth.profile();
  assert.deepEqual({ ...p }, { firstName: 'Zoë', lastName: '?>?>', product: 'F1 TV Pro Monthly' });
  assert.deepEqual({ ...auth(null, {}).Auth.profile() }, { firstName: '', lastName: '', product: '' });
});

test('pairUrl links to F1 confirmation page with the code pre-filled', () => {
  assert.equal(auth().Auth.pairUrl('AB12CD'), 'https://f1tv.formula1.com/tv?pin=ab12cd');
});

test('clear signs out but keeps the device id', () => {
  const { Auth, saved } = auth(null, { subscriptionToken: jwt({}), authKey: 'K', deviceId: 'tizen-1' });
  Auth.clear();
  assert.deepEqual(saved(), { deviceId: 'tizen-1' });
});

/** An account API that confirms the code after `pending` polls. */
function account({ pending = 1, expireFirst = false } = {}) {
  let codes = 0, polls = 0;
  return (path, body) => {
    if (path.endsWith('/GenerateDeviceRendezvousCode')) { codes++; return { RendezvousCode: 'code' + codes, AuthenticationKey: 'KEY' + codes }; }
    if (path.endsWith('/RetrieveDeviceRendezvousStatus')) {
      if (expireFirst && body.RendezvousCode === 'code1') return { Status: '3' };
      return { Status: ++polls > pending ? '1' : '2' };
    }
    if (path.endsWith('/authenticate/by-device')) return { data: { subscriptionToken: jwt({ exp: inSeconds(3600), FirstName: 'Alex' }) }, AuthenticationKey: 'ROTATED' };
  };
}

test('pair shows the code, polls until it is confirmed and saves the session', async () => {
  const { Auth, calls, saved } = auth(account({ pending: 2 }));
  const shown = [];
  const token = await Auth.pair((code) => shown.push(code));
  assert.deepEqual(shown, ['CODE1']);
  assert.equal(Auth.token(), token);
  assert.equal(Auth.profile().firstName, 'Alex');
  assert.equal(saved().authKey, 'ROTATED');
  assert.equal(calls.filter((c) => c.path.endsWith('Status')).length, 3);
});

test('pair sends the device profile, and the same device id every time', async () => {
  const { Auth, calls, saved } = auth(account());
  await Auth.pair(() => {});
  const gen = calls[0];
  assert.equal(gen.headers.apikey.length > 10, true);
  assert.equal(gen.headers['CD-DeviceType'], '17');
  assert.ok(gen.headers['CD-SystemID']);
  assert.equal(gen.body.DeviceId, saved().deviceId);
  const byDevice = calls.find((c) => c.path.endsWith('/by-device'));
  assert.equal(byDevice.headers['CD-SystemID'], undefined);
  assert.equal(byDevice.body.DeviceId, saved().deviceId);
  assert.equal(byDevice.body.AuthenticationKey, 'KEY1');
});

test('pair gets a new code when the shown one expires', async () => {
  const { Auth } = auth(account({ expireFirst: true }));
  const shown = [];
  await Auth.pair((code) => shown.push(code));
  assert.deepEqual(shown, ['CODE1', 'CODE2']);
});

test('pair keeps polling through network errors', async () => {
  let failures = 2;
  const ok = account();
  const { Auth } = auth((path, body) => path.endsWith('Status') && failures-- > 0 ? { status: 503, body: {} } : ok(path, body));
  assert.ok(await Auth.pair(() => {}));
});

test('pair asks again for a code the network kept from coming, and says so meanwhile', async () => {
  // It gave up at the first failure ("Could not get a code: Failed to fetch"): a TV whose Wi-Fi came late stayed there.
  let failures = 2;
  const ok = account();
  const { Auth } = auth((path, body) => path.endsWith('Code') && failures-- > 0 ? { status: 503, body: {} } : ok(path, body));
  const shown = [], trouble = [];
  assert.ok(await Auth.pair((code) => shown.push(code), () => trouble.push(1)));
  assert.equal(trouble.length, 2);
  assert.deepEqual(shown, ['CODE1']);
});

test('pair stops on a refused status poll (F1\'s Fault, a 4xx) instead of polling for ever', async () => {
  const { Auth } = auth((path) => path.endsWith('Code') ? { RendezvousCode: 'c', AuthenticationKey: 'k' }
    : path.endsWith('Status') ? { Fault: { Code: 7, Message: 'Rendezvous code refused' } } : null);
  await assert.rejects(Auth.pair(() => {}), /Rendezvous code refused/);
});

test('pair rejects with the account API fault message when no code can be made', async () => {
  const { Auth } = auth(() => ({ Fault: { Code: 1, Message: 'Device limit reached' } }));
  await assert.rejects(Auth.pair(() => {}), /Device limit reached/);
});

test('cancel stops pairing', async () => {
  let polls = 0;
  const { Auth } = auth((path) => path.endsWith('Code') ? { RendezvousCode: 'c', AuthenticationKey: 'k' } : (polls++, { Status: '2' }));
  const job = Auth.pair(() => {});
  await new Promise((r) => setImmediate(r));
  job.cancel();
  const seen = polls;
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(polls <= seen + 1);
});

test('a confirmation that arrives after cancelling does not sign in', async () => {
  let answer;
  const ok = account({ pending: 0 });
  const { Auth, saved } = auth((path, body) => path.endsWith('Status') ? new Promise((r) => { answer = () => r(ok(path, body)); }) : ok(path, body));
  let signedIn = false;
  const job = Auth.pair(() => {});
  job.then(() => { signedIn = true; });
  for (let i = 0; i < 5 && !answer; i++) await new Promise((r) => setImmediate(r));
  job.cancel();     // "Browse without signing in" while the status request is out
  answer();         // which then says the code was confirmed
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(signedIn, false);
  assert.equal(saved().authKey, undefined);
  assert.equal(Auth.token(), null);
});

test('renew trades the device key for a fresh token, and gives null when it cannot', async () => {
  const { Auth } = auth(account(), { authKey: 'KEY1', deviceId: 'tizen-1' });
  assert.ok(await Auth.renew());
  assert.equal(await auth(account(), {}).Auth.renew(), null);
  const { Auth: revoked } = auth(() => ({ status: 401, body: { message: 'revoked' } }), { authKey: 'K', deviceId: 'd' });
  assert.equal(await revoked.renew(), null);
});

test('renew rejects on a network or server error, so a blip does not look like being signed out', async () => {
  const { Auth: offline } = auth(() => { throw new TypeError('Failed to fetch'); }, { authKey: 'K', deviceId: 'd' });
  await assert.rejects(offline.renew(), /Failed to fetch/);
  const { Auth: down } = auth(() => ({ status: 503, body: { message: 'unavailable' } }), { authKey: 'K', deviceId: 'd' });
  await assert.rejects(down.renew(), /unavailable/);
  const { Auth: fault } = auth(() => ({ Fault: { Code: 1, Message: 'Device not found' } }), { authKey: 'K', deviceId: 'd' });
  assert.equal(await fault.renew(), null);
});

test('a pairing cancelled while its token is being fetched does not sign in, also when the token comes (Codex review)', async () => {
  let answer;
  const ok = account({ pending: 0 });
  const { Auth, saved } = auth((path, body) => path.endsWith('by-device') ? new Promise((r) => { answer = () => r(ok(path, body)); }) : ok(path, body));
  let settled = false;
  const job = Auth.pair(() => {});
  job.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 10 && !answer; i++) await new Promise((r) => setImmediate(r));
  job.cancel();   // "Browse without signing in" while the token is on its way
  answer();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(settled, false);
  assert.equal(Auth.token(), null);
  assert.equal(saved().authKey, undefined);
  assert.equal(Auth.isPaired(), false);
});

test('a renewal answered after signing out leaves the TV signed out (Codex review)', async () => {
  let answer;
  const ok = account();
  const { Auth, saved } = auth((path, body) => new Promise((r) => { answer = () => r(ok(path, body)); }), { authKey: 'KEY1', deviceId: 'tizen-1' });
  const renewing = Auth.renew();
  for (let i = 0; i < 5 && !answer; i++) await new Promise((r) => setImmediate(r));
  Auth.clear();   // signed out meanwhile
  answer();
  assert.equal(await renewing, null);
  assert.equal(Auth.token(), null);
  assert.equal(saved().authKey, undefined);
});

test('cancelling a pairing that already signed in keeps the sign-in', async () => {
  const { Auth } = auth(account({ pending: 0 }));
  const job = Auth.pair(() => {});
  assert.ok(await job);
  job.cancel();
  assert.ok(Auth.token());
});

test('cancelling a pairing before its code was confirmed leaves an existing device key alone', async () => {
  const { Auth, saved } = auth((path) => path.endsWith('Code') ? { RendezvousCode: 'c', AuthenticationKey: 'NEW' } : { Status: '2' },
    { authKey: 'OLD', deviceId: 'tizen-1' });
  const job = Auth.pair(() => {});
  await new Promise((r) => setImmediate(r));
  job.cancel();
  assert.equal(saved().authKey, 'OLD');
});
