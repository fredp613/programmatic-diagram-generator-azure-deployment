/* One deletion dialog for diagrams, projects and reports.
 *
 * Deleting is the only irreversible thing in the app, and it used to be a
 * browser confirm() on two pages and nothing at all on the lists. A confirm()
 * is dismissed by reflex: the mouse is already over OK before the sentence is
 * read. So this asks for the item's NAME to be typed. That cannot be answered
 * by reflex, and it names the thing being destroyed in the user's own hand,
 * which is the point — a mis-click on the wrong row is caught by the name not
 * matching rather than by the user noticing afterwards.
 *
 * Any element with data-delete-url and data-delete-name opens it:
 *
 *   <button data-delete-url="/diagrams/abc" data-delete-name="Checkout flow"
 *           data-delete-kind="diagram" data-delete-after="/diagrams/my-diagrams">
 *
 * data-delete-after is where to go on success; without it the row is removed
 * from the page (data-delete-row gives a selector for what to take out).
 */
(function () {
  'use strict';

  var S = {};                       // strings, from the JSON island
  try {
    var el = document.getElementById('confirm-delete-strings');
    if (el) S = JSON.parse(el.textContent || '{}');
  } catch (e) { S = {}; }

  function t(key, fallback) {
    return (S && S[key]) || fallback;
  }

  var modalEl = document.getElementById('confirm-delete-modal');
  if (!modalEl) return;

  var nameEl    = modalEl.querySelector('[data-cd-name]');
  var kindEl    = modalEl.querySelector('[data-cd-kind]');
  var inputEl   = modalEl.querySelector('[data-cd-input]');
  var errEl     = modalEl.querySelector('[data-cd-error]');
  var goEl      = modalEl.querySelector('[data-cd-go]');
  var formEl    = modalEl.querySelector('[data-cd-form]');
  var current   = null;
  var _modal    = null;
  // Built on first use rather than at load: a script-order change must not be
  // able to turn this into a page-wide "bootstrap is not defined".
  function modalFor() {
    if (!_modal) _modal = bootstrap.Modal.getOrCreateInstance(modalEl);
    return _modal;
  }

  // Comparing trimmed and case-folded: the user is confirming that they know
  // WHICH item this is, not transcribing it. A name with a stray capital or a
  // trailing space is still unmistakably the right answer, and refusing it
  // only teaches people to copy and paste, which defeats the check.
  function matches(typed, wanted) {
    return String(typed || '').trim().toLowerCase() ===
           String(wanted || '').trim().toLowerCase();
  }

  function sync() {
    var ok = current && matches(inputEl.value, current.name);
    goEl.disabled = !ok;
  }

  document.addEventListener('click', function (ev) {
    var trigger = ev.target.closest('[data-delete-url]');
    if (!trigger) return;
    ev.preventDefault();
    current = {
      url:   trigger.getAttribute('data-delete-url'),
      name:  trigger.getAttribute('data-delete-name') || '',
      kind:  trigger.getAttribute('data-delete-kind') || t('thing', 'item'),
      after: trigger.getAttribute('data-delete-after') || '',
      row:   trigger.getAttribute('data-delete-row') || ''
    };
    nameEl.textContent = current.name;
    if (kindEl) kindEl.textContent = current.kind;
    inputEl.value = '';
    inputEl.placeholder = current.name;
    errEl.textContent = '';
    goEl.disabled = true;
    modalFor().show();
  });

  inputEl.addEventListener('input', sync);

  formEl.addEventListener('submit', function (ev) {
    ev.preventDefault();
    if (!current || !matches(inputEl.value, current.name)) return;
    goEl.disabled = true;
    errEl.textContent = '';
    fetch(current.url, {
      method: 'DELETE',
      headers: { 'Accept': 'application/json' },
      credentials: 'same-origin'
    }).then(function (r) {
      // A delete that fails must not look like one that worked. The routes
      // answer JSON, but an expired session answers the login page as HTML,
      // so check the status rather than trusting the body to parse.
      if (!r.ok) {
        return r.json().catch(function () { return {}; }).then(function (b) {
          throw new Error(b.message || b.error || (t('failed', 'It could not be deleted.')));
        });
      }
      return r.json().catch(function () { return {}; });
    }).then(function () {
      modalFor().hide();
      if (current.after) { window.location.href = current.after; return; }
      var row = current.row && document.querySelector(current.row);
      if (row) { row.remove(); return; }
      window.location.reload();
    }).catch(function (err) {
      errEl.textContent = err.message || t('failed', 'It could not be deleted.');
      goEl.disabled = false;
    });
  });

  modalEl.addEventListener('shown.bs.modal', function () { inputEl.focus(); });
})();
