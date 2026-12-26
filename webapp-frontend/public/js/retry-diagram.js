/* Try a diagram again.
 *
 * A render that failed, or one left stranded by a restart that dropped the
 * API's in-memory queue, is recoverable: the prompt is still on the record.
 * This posts to the retry route, which re-enqueues that same record, and then
 * reloads so the card comes back with its new status.
 *
 * The button is disabled while the request is in flight, because a second
 * click would queue a second render of the same diagram and bill for it.
 */
(function () {
  'use strict';

  var strings = {};
  try {
    var island = document.getElementById('retry-strings');
    if (island) strings = JSON.parse(island.textContent) || {};
  } catch (error) {
    strings = {};
  }

  document.addEventListener('click', function (event) {
    var button = event.target.closest('.js-retry');
    if (!button) return;
    event.preventDefault();

    var url = button.getAttribute('data-retry-url');
    if (!url || button.disabled) return;

    var original = button.textContent;
    button.disabled = true;
    button.textContent = strings.working || 'Starting…';

    fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } })
      .then(function (response) {
        return response.json().catch(function () { return {}; })
          .then(function (body) { return { ok: response.ok, body: body }; });
      })
      .then(function (result) {
        if (!result.ok || !result.body.success) {
          throw new Error(result.body.message || strings.failed || 'Could not start it again.');
        }
        window.location.reload();
      })
      .catch(function (error) {
        button.disabled = false;
        button.textContent = original;
        var note = document.createElement('p');
        note.className = 'rp-error';
        note.setAttribute('role', 'alert');
        note.textContent = error.message;
        var holder = button.parentNode;
        var existing = holder.parentNode.querySelector('.rp-error');
        if (existing) existing.remove();
        holder.parentNode.appendChild(note);
      });
  });
}());
