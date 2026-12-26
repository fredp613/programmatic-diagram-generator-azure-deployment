/* The document-import page.
 *
 * Propose, look, refine or dismiss, then accept. Nothing is created and no
 * diagram is rendered until accept, which is why the proposal can be thrown
 * away freely — the page says so, because the cost of a plan versus the cost of
 * eight renders is the thing a person needs to know before pressing anything.
 *
 * Every string from the model goes in through textContent, never innerHTML: a
 * proposal is derived from a document the user supplied, which may itself have
 * come off the web.
 */
(function () {
  'use strict';

  var el = function (id) { return document.getElementById(id); };
  var plan = null;
  var busy = false;

  /* Interface strings, already translated, from the data island the route
     renders. A key with no string falls back to the key itself rather than
     "undefined", so a missed translation is obvious instead of silent. */
  var S = (function () {
    var node = document.getElementById('intake-strings');
    try { return node ? JSON.parse(node.textContent) : {}; }
    catch (e) { return {}; }
  })();
  function t(key, vars) {
    var s = S[key];
    if (typeof s !== 'string') return key;
    return vars ? s.replace(/\{(\w+)\}/g, function (m, n) {
      return Object.prototype.hasOwnProperty.call(vars, n) ? String(vars[n]) : m;
    }) : s;
  }

  // ---- tabs ---------------------------------------------------------------
  Array.prototype.forEach.call(document.querySelectorAll('.sdd-tab'), function (tab) {
    tab.addEventListener('click', function () {
      Array.prototype.forEach.call(document.querySelectorAll('.sdd-tab'), function (t) {
        t.classList.toggle('is-active', t === tab);
        t.setAttribute('aria-selected', t === tab ? 'true' : 'false');
      });
      Array.prototype.forEach.call(document.querySelectorAll('.sdd-pane'), function (p) {
        p.hidden = p.dataset.pane !== tab.dataset.src;
      });
      showError('');
    });
  });

  function activeSource() {
    var on = document.querySelector('.sdd-tab.is-active');
    return on ? on.dataset.src : 'url';
  }

  function showError(message) {
    var box = el('sdd-error');
    box.textContent = message || '';
    box.hidden = !message;
  }

  function setBusy(on, message) {
    busy = on;
    el('sdd-go').disabled = on;
    el('sdd-status').textContent = on ? (message || t('reading')) : '';
    var accept = el('sdd-accept'), refine = el('sdd-refine');
    if (accept) accept.disabled = on;
    if (refine) refine.disabled = on;
  }

  // ---- propose ------------------------------------------------------------
  el('sdd-go').addEventListener('click', function () {
    if (busy) return;
    showError('');
    var src = activeSource();

    if (src === 'file') {
      var file = el('sdd-file').files && el('sdd-file').files[0];
      if (!file) return showError(t('errNoFile'));
      if (file.size > 12 * 1024 * 1024) {
        return showError(t('errTooBig'));
      }
      setBusy(true, t('readingFile', { name: file.name }));
      // Raw bytes with the name in a header: the server's JSON body parser has
      // a 100 kB limit and would refuse a real PDF before the route ran.
      file.arrayBuffer().then(function (buf) {
        return fetch('/intake/propose/upload', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Filename': encodeURIComponent(file.name).replace(/%20/g, ' ')
          },
          body: buf
        });
      }).then(handle).catch(fail);
      return;
    }

    var body = {};
    if (src === 'url') {
      body.url = el('sdd-url').value.trim();
      if (!body.url) return showError(t('errNoUrl'));
    } else {
      body.text = el('sdd-text').value;
      if (!body.text.trim()) return showError(t('errNoText'));
    }
    setBusy(true, t('reading'));
    fetch('/intake/propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(handle).catch(fail);
  });

  function handle(response) {
    return response.json().catch(function () { return {}; }).then(function (data) {
      setBusy(false);
      if (!data || !data.success) {
        return showError((data && data.error) || t('errRead'));
      }
      plan = data.plan;
      render(data.document);
    });
  }

  function fail(error) {
    setBusy(false);
    showError(error && error.message ? error.message : t('errGeneric'));
  }

  // ---- render the proposal ------------------------------------------------
  function render(doc) {
    el('sdd-name').textContent = plan.name || t('defaultName');
    el('sdd-summary').textContent = plan.summary || '';

    var bits = [];
    if (doc && doc.kind) bits.push(t('readAs', { kind: doc.kind }));
    if (doc && doc.chars) bits.push(t('chars', { n: doc.chars.toLocaleString() }));
    if (doc && doc.truncated) bits.push(t('partial'));
    if (doc && doc.note) bits.push(doc.note);
    if (plan.note) bits.push(plan.note);
    el('sdd-docnote').textContent = bits.join(' \u00b7 ');

    var grid = el('sdd-diagrams');
    grid.textContent = '';
    plan.diagrams.forEach(function (d, i) {
      grid.appendChild(card(d, i));
    });

    var list = el('sdd-reports');
    list.textContent = '';
    plan.reports.forEach(function (r) {
      var li = document.createElement('li');
      var name = document.createElement('strong');
      name.textContent = r.title;
      var kind = document.createElement('span');
      kind.className = 'sdd-chip';
      kind.textContent = r.type;
      li.appendChild(name);
      li.appendChild(kind);
      list.appendChild(li);
    });
    el('sdd-reports-card').hidden = !plan.reports.length;

    var n = plan.diagrams.length;
    el('sdd-cost').textContent = !n ? t('nothing')
      : (n === 1 ? t('costOne') : t('cost', { n: n }));
    el('sdd-accept').disabled = !n;

    el('sdd-plan').hidden = false;
    el('sdd-plan').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function card(d, index) {
    var box = document.createElement('div');
    box.className = 'ag-card sdd-item';

    var head = document.createElement('div');
    head.className = 'sdd-item__head';
    var num = document.createElement('span');
    num.className = 'sdd-item__n';
    num.textContent = String(index + 1);
    var title = document.createElement('h3');
    title.className = 'sdd-item__title';
    title.textContent = d.title;
    head.appendChild(num);
    head.appendChild(title);

    var style = document.createElement('span');
    style.className = 'sdd-chip';
    style.textContent = d.style;

    var why = document.createElement('p');
    why.className = 'sdd-item__why';
    why.textContent = d.why || '';

    // The prompt is what the generator will actually receive, so it is shown
    // rather than hidden: it is the part worth correcting before accepting.
    var details = document.createElement('details');
    details.className = 'sdd-item__prompt';
    var sum = document.createElement('summary');
    sum.textContent = t('promptSummary');
    var pre = document.createElement('p');
    pre.textContent = d.prompt;
    details.appendChild(sum);
    details.appendChild(pre);

    var drop = document.createElement('button');
    drop.type = 'button';
    drop.className = 'sdd-item__drop';
    drop.textContent = t('remove');
    drop.addEventListener('click', function () {
      plan.diagrams.splice(index, 1);
      render();
    });

    box.appendChild(head);
    box.appendChild(style);
    box.appendChild(why);
    box.appendChild(details);
    box.appendChild(drop);
    return box;
  }

  // ---- refine / dismiss / accept -------------------------------------------
  el('sdd-refine').addEventListener('click', function () {
    if (busy) return;
    var instruction = el('sdd-instruction').value.trim();
    if (!instruction) return showError(t('errNoChange'));
    showError('');
    setBusy(true, t('rethinking'));
    fetch('/intake/refine', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instruction: instruction, plan: plan })
    }).then(function (r) {
      return handle(r).then(function () { el('sdd-instruction').value = ''; });
    }).catch(fail);
  });

  el('sdd-dismiss').addEventListener('click', function () {
    plan = null;
    el('sdd-plan').hidden = true;
    showError('');
    el('intake-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  el('sdd-accept').addEventListener('click', function () {
    if (busy || !plan || !plan.diagrams.length) return;
    showError('');
    setBusy(true, t('creating'));
    fetch('/intake/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: plan })
    }).then(function (r) { return r.json(); }).then(function (data) {
      setBusy(false);
      if (!data || !data.success) {
        return showError((data && data.error) || t('errCreate'));
      }
      if (data.failures && data.failures.length) {
        // Say what did not make it rather than landing on a project that is
        // quietly short of diagrams.
        showError(t('someFailed', {
          n: data.failures.length,
          total: plan.diagrams.length,
          titles: data.failures.map(function (f) { return f.title; }).join(', ')
        }));
        setTimeout(function () { window.location.href = data.redirect; }, 2600);
        return;
      }
      window.location.href = data.redirect;
    }).catch(fail);
  });
})();
