/* Light / dark / follow-the-OS.
 *
 * Two attributes are set, always together: data-theme drives the brand
 * tokens, data-bs-theme drives Bootstrap's own components. If they ever
 * disagreed the page would be half dark, which is worse than either.
 *
 * "auto" removes both, which is what the token file treats as "follow the
 * operating system" - so the OS preference needs no JavaScript at all.
 */
(function (w, d) {
  var KEY = 'ag-theme';
  var ORDER = ['auto', 'light', 'dark'];
  var ICON = { auto: 'bi-circle-half', light: 'bi-sun', dark: 'bi-moon-stars' };
  var LABEL = { auto: 'Theme: match my system', light: 'Theme: light', dark: 'Theme: dark' };

  function stored() {
    try { var v = w.localStorage.getItem(KEY); return ORDER.indexOf(v) >= 0 ? v : 'auto'; }
    catch (e) { return 'auto'; }          // private mode, or storage disabled
  }

  function apply(mode) {
    var root = d.documentElement;
    if (mode === 'auto') {
      root.removeAttribute('data-theme');
      root.removeAttribute('data-bs-theme');
    } else {
      root.setAttribute('data-theme', mode);
      root.setAttribute('data-bs-theme', mode);
    }
    var btn = d.getElementById('ag-theme-toggle');
    if (btn) {
      btn.querySelector('i').className = 'bi ' + ICON[mode];
      btn.setAttribute('aria-label', LABEL[mode]);
      btn.setAttribute('title', LABEL[mode] + ' (click to change)');
    }
  }

  // Runs in <head>, before anything paints, so there is no flash of the
  // wrong theme on a dark-mode machine.
  apply(stored());
  w.AGTheme = { apply: apply, current: stored };

  d.addEventListener('DOMContentLoaded', function () {
    apply(stored());
    var btn = d.getElementById('ag-theme-toggle');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var next = ORDER[(ORDER.indexOf(stored()) + 1) % ORDER.length];
      try { w.localStorage.setItem(KEY, next); } catch (e) {}
      apply(next);
    });
  });
})(window, document);
