const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

/** js/failure.js in a page of its own: { F: Failure, listeners: the window's event listeners }. */
function load() {
  const listeners = {};
  const context = vm.createContext({ window: { addEventListener: (type, fn) => { listeners[type] = fn; } } });
  vm.runInContext(readFileSync('app/js/failure.js', 'utf8'), context);
  return { F: context.Failure, listeners };
}

test('an exception of the app\'s own is a bug, never the way; the network\'s and the engines\' stay theirs', () => {
  const { F } = load();
  assert.equal(F.cause(new TypeError("Cannot read properties of undefined (reading 'catch')")), 'bug');
  assert.equal(F.cause(new ReferenceError('x is not defined')), 'bug');
  assert.equal(F.cause(new TypeError('Failed to fetch')), 'transient', 'fetch failing is the network');
  assert.equal(F.cause(new Error('Could not open stream: PLAYER_ERROR_NOT_SUPPORTED_FILE')), 'way', 'an engine refusing the stream');
  assert.equal(F.cause(Object.assign(new TypeError('x'), { failure: 'content' })), 'content', 'a cause given where it was thrown wins');
});

test('uncaught script errors are counted for the start watch; a failed image (no message) is not', () => {
  const { F, listeners } = load();
  assert.equal(F.uncaught(), 0);
  listeners.error({ message: 'boom', error: { name: 'TypeError' } });
  listeners.error({});
  assert.equal(F.uncaught(), 1);
});
