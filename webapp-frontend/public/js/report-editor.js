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

  /* The four content renderers take a path prefix so they work both on the
   * report itself and on a chapter of a project report, where the same shapes
   * live under chapters.<n>.content.* - one implementation, one set of markup. */
  function groupsHtml(groups, prefix) {
    return (groups || []).map(function (g, i) {
      return '<div class="edit-card">' +
        field('Zone name', g.name, prefix + 'groups.' + i + '.name') +
        field('What it represents', g.purpose, prefix + 'groups.' + i + '.purpose', 3) +
        '</div>';
    }).join('');
  }

  function flowsHtml(flows, prefix) {
    return (flows || []).map(function (f, i) {
      return '<div class="edit-card">' +
        field('Flow name', f.name, prefix + 'flows.' + i + '.name') +
        lines('Steps', f.steps, prefix + 'flows.' + i + '.steps', 'One step per line') +
        '</div>';
    }).join('');
  }

  function risksHtml(risks, prefix, labelText) {
    if (!(risks || []).length) return '';
    return '<div class="edit-card">' +
      lines(labelText || 'Observations', risks, prefix + 'risks',
            'One observation per line') +
      '</div>';
  }

  function renderGroups() {
    var groups = state.content.groups || [];
    if (!groups.length) { block('groups-block', '', ''); return; }
    block('groups-block', 'Zones and groupings', groupsHtml(groups, ''));
  }

  function renderFlows() {
    var flows = state.content.flows || [];
    if (!flows.length) { block('flows-block', '', ''); return; }
    block('flows-block', 'Key flows', flowsHtml(flows, ''));
  }

  function artifactsHtml(artifacts, prefix, idPrefix) {
    return (artifacts || []).map(function (a, i) {
        return '<div class="edit-card artifact-card" id="' + idPrefix + 'artifact-' + i + '">' +
          '<div class="artifact-head">' +
            (a.icon ? '<img class="artifact-icon" src="' + esc(a.icon) + '" alt="">' : '') +
            '<div class="artifact-ident">' +
              '<strong>' + esc(a.label) + '</strong>' +
              (a.kindLabel ? '<span class="kind-tag">' + esc(a.kindLabel) + '</span>' : '') +
            '</div>' +
          '</div>' +
          field('Role', a.role, prefix + 'artifacts.' + i + '.role') +
          field('Description', a.detail, prefix + 'artifacts.' + i + '.detail', 4) +
          lines('Responsibilities', a.responsibilities,
                prefix + 'artifacts.' + i + '.responsibilities',
                'One responsibility per line') +
          field('What to watch', a.considerations,
                prefix + 'artifacts.' + i + '.considerations', 2) +
        '</div>';
      }).join('');
  }

  function renderArtifacts() {
    var artifacts = state.content.artifacts || [];
    if (!artifacts.length) { block('artifacts-block', '', ''); return; }
    block('artifacts-block', 'Artifact reference',
      '<p class="edit-hint">Every component in the diagram. The icon and type come ' +
      'from the drawing and are not editable; the words are.</p>' +
      artifactsHtml(artifacts, '', ''));
  }

  function renderRisks() {
    var risks = state.content.risks || [];
    if (!risks.length) { block('risks-block', '', ''); return; }
    block('risks-block',
      state.isProject ? 'Cross-cutting observations' : 'Risks and observations',
      risksHtml(risks, '', 'Observations'));
  }

  /* A project report's chapters. Each is the full write-up of one diagram, so
   * every field a single-diagram report offers is here too, just one level
   * deeper in the content object. */
  function renderChapters() {
    var chapters = state.content.chapters || [];
    if (!chapters.length) { block('chapters-block', '', ''); return; }

    var html = '<p class="edit-hint">One chapter per diagram in this project. ' +
      'Every chapter is edited here and the whole document is saved together.</p>' +
      chapters.map(function (c, i) {
        var p = 'chapters.' + i + '.content.';
        var body = c.content || {};
        var parts = [
          '<details class="edit-chapter"' + (i === 0 ? ' open' : '') + '>',
          '<summary><span class="chapter-num">' + (i + 1) + '</span>' +
            esc(c.title || ('Diagram ' + (i + 1))) + '</summary>',
          '<div class="edit-card">',
          field('Chapter title', c.title, 'chapters.' + i + '.title'),
          field('Why this diagram is in the project', c.intro,
                'chapters.' + i + '.intro', 3),
          field('What this diagram depicts', body.narrative, p + 'narrative', 8),
          '</div>'
        ];
        if ((body.groups || []).length) {
          parts.push('<h3 class="edit-h3">Zones and groupings</h3>' +
                     groupsHtml(body.groups, p));
        }
        if ((body.flows || []).length) {
          parts.push('<h3 class="edit-h3">Key flows</h3>' + flowsHtml(body.flows, p));
        }
        if ((body.artifacts || []).length) {
          parts.push('<h3 class="edit-h3">Components</h3>' +
                     artifactsHtml(body.artifacts, p, 'c' + i + '-'));
        }
        if ((body.risks || []).length) {
          parts.push('<h3 class="edit-h3">Notes on this diagram</h3>' +
                     risksHtml(body.risks, p, 'Notes'));
        }
        parts.push('</details>');
        return parts.join('');
      }).join('');

    block('chapters-block', 'Chapters', html);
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
    // Either engine will do; CSDiagram.render dispatches on the graph. Asking
    // for d3 specifically used to leave a JointJS report with a blank figure.
    if (!holder || !global.CSDiagram || !(global.d3 || global.joint)) return;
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

    state.isProject = !!options.isProject;

    renderGroups();
    renderFlows();
    renderArtifacts();
    renderChapters();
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

  /* Apply edits the assistant proposed.
   *
   * Deliberately the same path a hand edit takes: read what is on screen into
   * state, write the new values in, re-render, mark dirty. It does NOT save -
   * the user reviews the result in the real editor and presses Save, or
   * navigates away and loses nothing.
   */
  function applyEdits(edits) {
    if (!edits || !edits.length) return 0;

    // Pull in anything typed but not yet collected, so an edit does not
    // silently revert the user's own unsaved typing elsewhere on the page.
    collect();

    var applied = 0;
    edits.forEach(function (edit) {
      if (!edit || typeof edit.path !== 'string') return;
      setPath(edit.path, edit.after);
      applied++;
    });

    // Fields the browser rendered from state need rebuilding; the plain
    // data-field inputs are written back directly.
    renderGroups();
    renderFlows();
    renderArtifacts();
    renderChapters();
    renderRisks();

    document.querySelectorAll('[data-field]').forEach(function (el) {
      var key = el.getAttribute('data-field');
      if (state.content[key] != null && typeof state.content[key] !== 'object') {
        el.value = state.content[key];
      }
    });

    if (applied) markDirty();
    return applied;
  }

  global.ReportEditor = { init: init, applyEdits: applyEdits };
})(window);
