const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

function load() {
  const context = vm.createContext({ URL });
  vm.runInContext(readFileSync('app/js/oldcss.js', 'utf8'), context);
  return context.OldCss;
}

test('for Tizen 3 (no CSS variables) the app\'s sheets get their :root values written in, fallbacks kept', () => {
  const O = load();
  assert.equal(O.inline(':root { --bg: #0c1220; /* page */ --line: rgba(1, 2, 3, 0.1); }\n.a { background: var(--bg); border: 1px solid var(--line); }'),
    ':root { --bg: #0c1220; /* page */ --line: rgba(1, 2, 3, 0.1); }\n.a { background: #0c1220; border: 1px solid rgba(1, 2, 3, 0.1); }');
  // A variable the app sets on an element: its default (nested parentheses); without one the declaration is left out,
  // so the rule underneath applies (not 'initial', which reset the subtitles' place and size).
  assert.equal(O.inline('.b { background: radial-gradient(var(--glow, rgba(255, 255, 255, 0.06)) 0%, red); left: var(--x); top: 4px; }'),
    '.b { background: radial-gradient(rgba(255, 255, 255, 0.06) 0%, red); top: 4px; }');
  assert.equal(O.inline('.c { bottom: var(--y) }'), '.c {}');
  // The fonts beside the sheet, not beside the page.
  assert.equal(O.absolute("@font-face { src: url('../fonts/a.woff2') format('woff2'); } .d { background: url(data:image/png;base64,AA) }",
    'file:///opt/app/builtin/css/style.css'),
  "@font-face { src: url('file:///opt/app/builtin/fonts/a.woff2') format('woff2'); } .d { background: url(data:image/png;base64,AA) }");
  for (const file of ['app/css/style.css', 'app/css/display.css']) {
    const out = O.inline(readFileSync(file, 'utf8'));
    assert.doesNotMatch(out, /var\(/, file + ': every variable written in');
    assert.equal((out.match(/\{/g) || []).length, (out.match(/\}/g) || []).length, file + ': braces balanced');
  }
});
