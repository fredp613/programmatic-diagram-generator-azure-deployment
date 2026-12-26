/* The AI chat panel.
 *
 * One widget, three jobs, because the shape is the same every time: the user
 * says what they want, the assistant comes back with a PROPOSAL, and nothing
 * happens until they accept it. Declining leaves the document untouched; asking
 * again carries the conversation so "shorter than that" means something.
 *
 * The panel never writes anything itself. It hands an accepted proposal to a
 * callback the host page supplies, which goes through the same save path a hand
 * edit uses.
 *
 *   window.AIChat.mount({
 *     container, endpoint, payload(), intro, placeholder,
 *     renderProposal(result) -> HTML,          // what the user is agreeing to
 *     onAccept(result, card) -> Promise        // apply it; `card` is the
 *                                              // proposal element, so a
 *                                              // proposal can carry its own
 *                                              // controls (which items to
 *                                              // take, replace vs append)
 *     autoAsk: '...'                           // ask this as soon as it mounts
 *   });
 */
(function (global) {
  'use strict';

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function el(html) {
    var d = document.createElement('div');
    d.innerHTML = html.trim();
    return d.firstElementChild;
  }

  function mount(options) {
    var host = typeof options.container === 'string'
      ? document.querySelector(options.container) : options.container;
    if (!host) return null;

    var history = [];
    var busy = false;

    host.innerHTML =
      '<div class="aic">' +
      '  <div class="aic-head">' +
      '    <span class="aic-dot"></span>' +
      '    <strong>' + esc(options.title || 'Ask for a change') + '</strong>' +
      '  </div>' +
      '  <div class="aic-log" role="log" aria-live="polite"></div>' +
      '  <form class="aic-form">' +
      '    <textarea class="aic-input" rows="2" placeholder="' +
             esc(options.placeholder || 'Describe what you want…') + '"></textarea>' +
      '    <button class="aic-send" type="submit">Ask</button>' +
      '  </form>' +
      '</div>';

    var log = host.querySelector('.aic-log');
    var form = host.querySelector('.aic-form');
    var input = host.querySelector('.aic-input');
    var send = host.querySelector('.aic-send');

    function scroll() { log.scrollTop = log.scrollHeight; }

    function bubble(role, html) {
      var node = el('<div class="aic-msg aic-' + role + '">' + html + '</div>');
      log.appendChild(node);
      scroll();
      return node;
    }

    function say(text) { return bubble('user', esc(text)); }

    function reply(html) { return bubble('bot', html); }

    if (options.intro) reply(esc(options.intro));

    function setBusy(state) {
      busy = state;
      send.disabled = state;
      input.disabled = state;
      send.textContent = state ? 'Thinking…' : 'Ask';
    }

    /* A proposal the user can accept, decline, or push back on. */
    function proposal(result) {
      var card = el(
        '<div class="aic-proposal">' +
        '  <div class="aic-proposal-body">' + options.renderProposal(result) + '</div>' +
        '  <div class="aic-actions">' +
        '    <button class="aic-btn aic-btn-accept" type="button">Apply this</button>' +
        '    <button class="aic-btn" type="button" data-decline>No thanks</button>' +
        '    <button class="aic-btn" type="button" data-more>Suggest something else</button>' +
        '  </div>' +
        '  <div class="aic-status" hidden></div>' +
        '</div>');
      log.appendChild(card);
      scroll();

      var status = card.querySelector('.aic-status');
      var actions = card.querySelector('.aic-actions');

      card.querySelector('.aic-btn-accept').onclick = function () {
        actions.hidden = true;
        status.hidden = false;
        status.textContent = 'Applying…';
        Promise.resolve(options.onAccept(result, card))
          .then(function (message) {
            status.className = 'aic-status aic-ok';
            status.textContent = message || 'Applied.';
            history.push({ role: 'assistant', text: 'The user accepted that change.' });
          })
          .catch(function (err) {
            status.className = 'aic-status aic-err';
            status.textContent = 'Could not apply it: ' + err.message;
            actions.hidden = false;
          });
      };

      card.querySelector('[data-decline]').onclick = function () {
        actions.hidden = true;
        status.hidden = false;
        status.textContent = 'Left as it was.';
        history.push({ role: 'assistant', text: 'The user declined that change.' });
      };

      card.querySelector('[data-more]').onclick = function () {
        actions.hidden = true;
        status.hidden = false;
        status.textContent = 'Asked for another suggestion.';
        history.push({ role: 'assistant', text: 'The user declined that change.' });
        ask('That is not quite what I meant - suggest a different approach.');
      };
    }

    function ask(text) {
      if (busy || !text.trim()) return;
      say(text);
      history.push({ role: 'user', text: text });
      setBusy(true);
      var thinking = reply('<span class="aic-wait">Thinking…</span>');

      var body = Object.assign({}, options.payload ? options.payload() : {}, {
        instruction: text,
        description: text,
        history: history.slice(-8)
      });

      fetch(options.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
        .then(function (r) { return r.json(); })
        .then(function (data) {
          thinking.remove();
          if (!data.success) throw new Error(data.error || 'The assistant failed');
          var result = data.result;
          var summary = result.summary || result.reasoning || '';
          if (summary) {
            reply(esc(summary));
            history.push({ role: 'assistant', text: summary });
          }
          // A question answered, or nothing worth changing: no card to accept.
          if (result.unchanged || result.noChange) {
            if (!summary) reply('Nothing to change there.');
          } else {
            proposal(result);
          }
        })
        .catch(function (err) {
          thinking.remove();
          reply('<span class="aic-err">' + esc(err.message) + '</span>');
        })
        .then(function () { setBusy(false); input.focus(); });
    }

    form.onsubmit = function (e) {
      e.preventDefault();
      var text = input.value;
      input.value = '';
      ask(text);
    };

    // Enter sends, Shift+Enter makes a new line - what a chat box should do.
    input.onkeydown = function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        form.requestSubmit ? form.requestSubmit() : form.onsubmit(e);
      }
    };

    // Open with a question the user did not have to type. Used where the
    // panel appears in response to something they just did - importing a
    // table, say - and waiting for them to ask "well?" helps nobody.
    if (options.autoAsk) setTimeout(function () { ask(options.autoAsk); }, 60);

    return { ask: ask, reply: reply, history: history };
  }

  global.AIChat = { mount: mount, esc: esc };
})(window);
