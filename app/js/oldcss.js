/*
 * Tizen 3 TVs (2017, Chromium 47) have no CSS variables (Chromium 49 brought them), and every colour and size of the
 * app's style sheets is one: there the page would come without its colours and backgrounds (unchecked on such a TV;
 * one played the app on 2026-11-29). On such an engine the sheets are loaded once more with the :root values written
 * in, after the originals. Newer TVs do nothing here. Variables set on elements by the app (--team-glow, --sub-x, ...)
 * fall back to their var() default; a declaration with neither is left out, so the original rule underneath applies
 * (Codex review 2026-12-03: 'initial' had reset the subtitles' place and size). Relative addresses (the fonts) are made
 * absolute from the sheet's own address, as they are not next to the page.
 */
var OldCss = (function () {
  'use strict';

  /** The :root custom properties of a style sheet: { '--name': 'value' }. */
  function rootValues(css) {
    var values = {}, block, re = /:root\s*\{([^}]*)\}/g;
    while ((block = re.exec(css))) {
      var decl, d = /(--[\w-]+)\s*:\s*([^;]+);/g;
      while ((decl = d.exec(block[1].replace(/\/\*[\s\S]*?\*\//g, '')))) values[decl[1]] = decl[2].trim();
    }
    return values;
  }

  var NONE = '\u0000none\u0000';

  /**
   * The css with every var(--name[, fallback]) replaced by its :root value, else its fallback; declarations with a
   * variable that has neither are left out.
   */
  function inline(css, values) {
    return resolve(css, values || rootValues(css)).replace(/[^;{}]*\u0000none\u0000[^;{}]*;?/g, '');
  }

  function resolve(css, values) {
    var out = '', i = 0;
    for (;;) {
      var at = css.indexOf('var(', i);
      if (at < 0) return out + css.slice(i);
      out += css.slice(i, at);
      // The closing parenthesis of this var(), past any nested ones (a fallback such as rgba(…)).
      var depth = 1, j = at + 4;
      while (j < css.length && depth) { if (css[j] === '(') depth++; else if (css[j] === ')') depth--; j++; }
      var inner = css.slice(at + 4, j - 1), comma = inner.indexOf(','), name = (comma < 0 ? inner : inner.slice(0, comma)).trim();
      var fallback = comma < 0 ? null : resolve(inner.slice(comma + 1).trim(), values);
      out += Object.prototype.hasOwnProperty.call(values, name) ? values[name] : fallback != null ? fallback : NONE;
      i = j;
    }
  }

  /** url(...) addresses relative to the sheet, made absolute (the copy sits in the page, not beside the sheet). */
  function absolute(css, base) {
    return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, function (all, q, href) {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(href)) return all;
      try { return 'url(' + q + new URL(href, base).href + q + ')'; } catch (e) { return all; }
    });
  }

  function supported() {
    try { return !!(window.CSS && CSS.supports && CSS.supports('--a', '0')); } catch (e) { return true; }
  }

  function apply() {
    if (supported() || typeof document === 'undefined' || !document.querySelectorAll) return;
    var links = document.querySelectorAll('link[rel="stylesheet"]');
    Array.prototype.forEach.call(links, function (link) {
      try {
        var x = new XMLHttpRequest();
        x.open('GET', link.href, true);
        x.onload = function () {
          if (!x.responseText) return;
          var style = document.createElement('style');
          style.textContent = absolute(inline(x.responseText), link.href);
          if (link.parentNode) link.parentNode.insertBefore(style, link.nextSibling);
        };
        x.send();
      } catch (e) { /* the sheet as it is */ }
    });
  }

  apply();
  return { inline: inline, absolute: absolute, rootValues: rootValues, supported: supported };
})();
