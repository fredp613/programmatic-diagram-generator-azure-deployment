/* The report editor.
 *
 * The repeating parts of a report - groups, flows, the per-artifact entries,
 * risks - are built from the stored content rather than written into the
 * template, because their number comes from the diagram. Saving walks the same
 * structure back out of the DOM, so what you see is exactly what is stored.
 */
(function (global) {
  'use strict';

  var state = {
    reportId: null,
    content: null,
    diagram: null,
    dirty: false
  };

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function markDirty() {
    if (state.dirty) return;
    state.dirty = true;
    var bar = document.getElementById('save-bar');
    if (bar) bar.hidden = false;
  }

  function block(id, titleText, innerHtml) {
    var el = document.getElementById(id);
    if (!el) return null;
    if (!innerHtml) { el.hidden = true; return null; }
    el.innerHTML = '<h2 class="edit-h2">' + esc(titleText) + '</h2>' + innerHtml;
    return el;
  }

  function field(labelText, value, path, rows) {
    var id = 'f-' + path.replace(/[^a-z0-9]+/gi, '-');
    if (rows) {
      return '<label class="edit-label" for="' + id + '">' + esc(labelText) + '</label>' +
        '<textarea class="edit-input edit-area" id="' + id + '" data-path="' + esc(path) +
        '" rows="' + rows + '">' + esc(value) + '</textarea>';
    }
    return '<label class="edit-label" for="' + id + '">' + esc(labelText) + '</label>' +
      '<input class="edit-input" id="' + id + '" data-path="' + esc(path) +
      '" value="' + esc(value) + '">';
  }

  /** Multi-line text where each line is one list item. */
  function lines(labelText, items, path, placeholder) {
    var id = 'f-' + path.replace(/[^a-z0-9]+/gi, '-');
    return '<label class="edit-label" for="' + id + '">' + esc(labelText) +
      ' <span class="edit-hint-inline">one per line</span></label>' +
      '<textarea class="edit-input edit-area edit-lines" id="' + id +
      '" data-path="' + esc(path) + '" data-list="1" rows="' +
      Math.max(3, (items || []).length + 1) + '" placeholder="' + esc(placeholder || '') +
      '">' + esc((items || []).join('\n')) + '</textarea>';
  }

  function renderGroups() {
    var groups = state.content.groups || [];
    if (!groups.length) { block('groups-block', '', ''); return; }
    var html = groups.map(function (g, i) {
      return '<div class="edit-card">' +
        field('Zone name', g.name, 'groups.' + i + '.name') +
        field('What it represents', g.purpose, 'groups.' + i + '.purpose', 3) +
        '</div>';
    }).join('');
    block('groups-block', 'Zones and groupings', html);
  }

  function renderFlows() {
    var flows = state.content.flows || [];
    if (!flows.length) { block('flows-block', '', ''); return; }
    var html = flows.map(function (f, i) {
      return '<div class="edit-card">' +
        field('Flow name', f.name, 'flows.' + i + '.name') +
        lines('Steps', f.steps, 'flows.' + i + '.steps', 'One step per line') +
        '</div>';
    }).join('');
    block('flows-block', 'Key flows', html);
  }

  function renderArtifacts() {
    var artifacts = state.content.artifacts || [];
    if (!artifacts.length) { block('artifacts-block', '', ''); return; }
    var html =
      '<p class="edit-hint">Every component in the diagram. The icon and type come ' +
      'from the drawing and are not editable; the words are.</p>' +
      artifacts.map(function (a, i) {
        return '<div class="edit-card artifact-card" id="artifact-' + i + '">' +
          '<div class="artifact-head">' +
            (a.icon ? '<img class="artifact-icon" src="' + esc(a.icon) + '" alt="">' : '') +
            '<div class="artifact-ident">' +
              '<strong>' + esc(a.label) + '</strong>' +
              (a.kindLabel ? '<span class="kind-tag">' + esc(a.kindLabel) + '</span>' : '') +
            '</div>' +
          '</div>' +
          field('Role', a.role, 'artifacts.' + i + '.role') +
          field('Description', a.detail, 'artifacts.' + i + '.detail', 4) +
          lines('Responsibilities', a.responsibilities, 'artifacts.' + i + '.responsibilities',
                'One responsibility per line') +
          field('What to watch', a.considerations, 'artifacts.' + i + '.considerations', 2) +
        '</div>';
      }).join('');
    block('artifacts-block', 'Artifact reference', html);
  }

  function renderRisks() {
    var risks = state.content.risks || [];
    if (!risks.length) { block('risks-block', '', ''); return; }
    block('risks-block', 'Risks and observations',
      '<div class="edit-card">' +
      lines('Observations', risks, 'risks', 'One observation per line') +
      '</div>');
  }

  /** Write a dotted path back into the content object. */
  function setPath(path, value) {
    var parts = path.split('.');
    var target = state.content;
    for (var i = 0; i < parts.length - 1; i++) {
      var key = parts[i];
      var next = /^\d+$/.test(parts[i + 1]) ? [] : {};
      if (target[key] == null) target[key] = next;
      target = target[key];
    }
    target[parts[parts.length - 1]] = value;
  }

  function collect() {
    var inputs = document.querySelectorAll('[data-field], [data-path]');
    Array.prototype.forEach.call(inputs, function (el) {
      var path = el.getAttribute('data-path') || el.getAttribute('data-field');
      if (!path) return;
      var value = el.value;
      if (el.getAttribute('data-list')) {
        value = value.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
      }
      setPath(path, value);
    });
    return state.content;
  }

  function save(button) {
    var original = button ? button.innerHTML : null;
    if (button) { button.disabled = true; button.innerHTML = 'Saving…'; }

    return fetch('/reports/' + state.reportId, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: collect() })
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d.success) throw new Error(d.error || 'Save failed');
        state.dirty = false;
        var bar = document.getElementById('save-bar');
        if (bar) bar.hidden = true;
        if (button) { button.disabled = false; button.innerHTML = '<i class="bi bi-check2"></i> Saved'; }
        setTimeout(function () {
          if (button && original) button.innerHTML = original;
        }, 1800);
      })
      .catch(function (err) {
        if (button) { button.disabled = false; button.innerHTML = original; }
        alert('Could not save: ' + err.message);
      });
  }

  function mountDiagram() {
    var holder = document.getElementById('report-graph');
    if (!holder || !global.CSDiagram || !global.d3) return;
    var graph;
    try {
      graph = JSON.parse(holder.textContent);
    } catch (err) {
      return;
    }
    var ctrl = global.CSDiagram.render('#diagram-canvas', graph, { legend: '#legend' });
    if (!ctrl) return;
    state.diagram = ctrl;

    var zin = document.getElementById('z-in');
    var zout = document.getElementById('z-out');
    var zreset = document.getElementById('z-reset');
    if (zin) zin.onclick = function () { ctrl.zoomBy(1.3); };
    if (zout) zout.onclick = function () { ctrl.zoomBy(1 / 1.3); };
    if (zreset) zreset.onclick = function () { ctrl.reset(); };
  }

  function init(options) {
    state.reportId = options.reportId;
    var holder = document.getElementById('report-content');
    try {
      state.content = JSON.parse(holder.textContent);
    } catch (err) {
      state.content = {};
    }

    renderGroups();
    renderFlows();
    renderArtifacts();
    renderRisks();
    mountDiagram();

    document.addEventListener('input', function (event) {
      if (event.target.matches('[data-field], [data-path]')) markDirty();
    });

    var save1 = document.getElementById('btn-save');
    var save2 = document.getElementById('btn-save-2');
    if (save1) save1.onclick = function () { save(save1); };
    if (save2) save2.onclick = function () { save(save2); };

    var pdf = document.getElementById('btn-pdf');
    if (pdf) {
      pdf.onclick = function () {
        // Print the report document itself, not this editor: it carries the
        // print stylesheet that turns it into a paginated document.
        var go = function () {
          var w = window.open('/reports/' + state.reportId + '/preview', '_blank');
          if (w) {
            w.addEventListener('load', function () { w.print(); });
          }
        };
        if (state.dirty) save(pdf).then(go); else go();
      };
    }

    window.addEventListener('beforeunload', function (event) {
      if (!state.dirty) return;
      event.preventDefault();
      event.returnValue = '';
    });
  }

  global.ReportEditor = { init: init };
})(window);
