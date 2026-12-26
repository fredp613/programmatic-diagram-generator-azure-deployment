/* report-builder.js - assemble a document out of blocks.
 *
 * Three panes: what you can add, the document itself, and a live preview.
 *
 * The preview is an iframe pointed at the server's own renderer, NOT a second
 * implementation of the blocks in the browser. That is the whole reason the
 * preview can be trusted: there is one renderer, so what is arranged here is
 * exactly what downloads. The cost is a save-then-reload per refresh, which is
 * cheap and is debounced.
 */
(function (global) {
  'use strict';

  var state = {
    reportId: null,
    blocks: [],
    diagrams: [],
    datasets: [],
    dirty: false,
    saving: false,
    openId: null          // which block's editor is expanded
  };

  var els = {};
  var saveTimer = null;
  var previewTimer = null;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c];
    });
  }

  function uid() {
    return 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function dataset(id) {
    for (var i = 0; i < state.datasets.length; i++) {
      if (state.datasets[i].id === id) return state.datasets[i];
    }
    return null;
  }

  /* ------------------------------------------------------------ saving -- */

  function markDirty() {
    state.dirty = true;
    els.saved.textContent = 'Unsaved changes';
    els.saved.classList.add('is-dirty');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 1200);       // autosave, so nothing is lost
  }

  function save(thenPreview) {
    if (state.saving) return Promise.resolve();
    state.saving = true;
    els.saved.textContent = 'Saving...';
    return fetch('/builder/' + state.reportId, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blocks: state.blocks })
    })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        state.saving = false;
        if (data.error) throw new Error(data.error);
        state.dirty = false;
        els.saved.textContent = 'Saved';
        els.saved.classList.remove('is-dirty');
        var cover = state.blocks.filter(function (b) { return b.type === 'cover'; })[0];
        if (cover && cover.title) els.title.textContent = cover.title;
        if (thenPreview !== false) refreshPreview();
      })
      .catch(function (err) {
        state.saving = false;
        els.saved.textContent = 'Could not save: ' + err.message;
        els.saved.classList.add('is-dirty');
      });
  }

  // The preview is the saved document, so it is always refreshed after a save.
  function refreshPreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(function () {
      els.frame.src = '/builder/' + state.reportId + '/preview?t=' + Date.now();
    }, 180);
  }

  /* ------------------------------------------------------------ blocks -- */

  var LABEL = {
    cover: 'Title page', toc: 'Contents', heading: 'Heading', text: 'Text',
    callout: 'Callout', diagram: 'Diagram', chart: 'Chart', table: 'Table',
    image: 'Image', pagebreak: 'Page break'
  };
  var ICON = {
    cover: 'file-earmark-text', toc: 'list-ol', heading: 'type-h1', text: 'text-paragraph',
    callout: 'info-square', diagram: 'diagram-3', chart: 'bar-chart', table: 'table',
    image: 'image', pagebreak: 'scissors'
  };

  function blank(type) {
    var b = { id: uid(), type: type };
    if (type === 'cover') { b.title = 'Untitled report'; b.eyebrow = ''; b.subtitle = ''; }
    if (type === 'toc') b.title = 'Contents';
    if (type === 'heading') { b.text = 'New section'; b.level = 1; }
    if (type === 'heading2') { b.type = 'heading'; b.text = 'New subsection'; b.level = 2; }
    if (type === 'text') b.body = '';
    if (type === 'callout') { b.tone = 'info'; b.title = ''; b.body = ''; }
    if (type === 'diagram') { b.diagramId = ''; b.caption = ''; b.mode = 'interactive'; }
    if (type === 'chart') {
      b.datasetId = ''; b.chartType = 'bar'; b.labelColumn = '';
      b.valueColumns = []; b.title = ''; b.caption = ''; b.height = 320; b.maxRows = 60;
    }
    if (type === 'table') { b.datasetId = ''; b.columns = []; b.caption = ''; b.maxRows = 50; }
    if (type === 'image') { b.dataUri = ''; b.caption = ''; b.alt = ''; b.width = 100; }
    return b;
  }

  function summary(b) {
    switch (b.type) {
      case 'cover':   return b.title || 'Untitled';
      case 'toc':     return b.title || 'Contents';
      case 'heading': return (b.level === 2 ? '— ' : '') + (b.text || '(no text)');
      case 'text':    return b.body ? b.body.slice(0, 90).replace(/\n/g, ' ') : '(empty)';
      case 'callout': return b.title || b.body.slice(0, 60) || '(empty)';
      case 'diagram': {
        var d = state.diagrams.filter(function (x) { return x.id === b.diagramId; })[0];
        return d ? d.title : 'Pick a diagram';
      }
      case 'chart': {
        var ds = dataset(b.datasetId);
        return ds ? (b.title || (b.chartType + ' of ' + ds.name)) : 'Pick some data';
      }
      case 'table': {
        var t = dataset(b.datasetId);
        return t ? t.name : 'Pick some data';
      }
      case 'image':   return b.dataUri ? (b.caption || 'Image') : 'Choose an image';
      case 'pagebreak': return 'The next block starts a new page';
      default: return '';
    }
  }

  /* ----------------------------------------------------------- editors -- */

  function field(label, html, hint) {
    return '<label class="rb-f"><span class="rb-f-label">' + esc(label) + '</span>' +
      html + (hint ? '<span class="rb-f-hint">' + esc(hint) + '</span>' : '') + '</label>';
  }
  function input(key, value, placeholder) {
    return '<input class="rb-input" data-k="' + key + '" value="' + esc(value || '') +
      '" placeholder="' + esc(placeholder || '') + '">';
  }
  function area(key, value, rows, placeholder) {
    return '<textarea class="rb-input rb-area" data-k="' + key + '" rows="' + (rows || 5) +
      '" placeholder="' + esc(placeholder || '') + '">' + esc(value || '') + '</textarea>';
  }
  function select(key, value, options) {
    return '<select class="rb-input" data-k="' + key + '">' + options.map(function (o) {
      return '<option value="' + esc(o.value) + '"' +
        (String(o.value) === String(value) ? ' selected' : '') + '>' + esc(o.label) + '</option>';
    }).join('') + '</select>';
  }

  function editor(b) {
    switch (b.type) {
      case 'cover':
        return field('Eyebrow', input('eyebrow', b.eyebrow, 'ARCHITECTURE'),
                     'The small line above the title.') +
               field('Title', input('title', b.title, 'Payments Platform')) +
               field('Subtitle', input('subtitle', b.subtitle, 'Target state, 2027')) +
               '<div class="rb-f-row">' +
               field('Prepared for', input('client', b.client)) +
               field('Prepared by', input('author', b.author)) +
               field('Date', input('date', b.date)) +
               field('Version', input('version', b.version)) + '</div>';

      case 'toc':
        return field('Heading', input('title', b.title, 'Contents'),
                     'Every numbered section is listed automatically.');

      case 'heading':
        return field('Text', input('text', b.text)) +
               field('Level', select('level', b.level, [
                 { value: 1, label: 'Section (numbered, appears in contents)' },
                 { value: 2, label: 'Subsection' }]));

      case 'text':
        return field('Body', area('body', b.body, 8,
                     'Leave a blank line between paragraphs.'));

      case 'callout':
        return field('Tone', select('tone', b.tone, [
                 { value: 'info', label: 'Note' }, { value: 'good', label: 'Good' },
                 { value: 'warn', label: 'Warning' }, { value: 'bad', label: 'Problem' }])) +
               field('Title', input('title', b.title)) +
               field('Body', area('body', b.body, 3));

      case 'diagram': {
        if (!state.diagrams.length) {
          return '<p class="rb-note">You have no finished diagrams yet. ' +
                 '<a href="/diagrams/generator">Make one</a> and it will appear here.</p>';
        }
        return field('Diagram', select('diagramId', b.diagramId,
                 [{ value: '', label: 'Choose...' }].concat(state.diagrams.map(function (d) {
                   return { value: d.id, label: d.title + (d.hasGraph ? '' : ' (image only)') };
                 })))) +
               field('How to show it', select('mode', b.mode, [
                 { value: 'interactive', label: 'Interactive - the reader can drag and zoom' },
                 { value: 'image', label: 'A picture' }])) +
               field('Caption', input('caption', b.caption));
      }

      case 'chart': {
        if (!state.datasets.length) {
          return '<p class="rb-note">Import a CSV or spreadsheet on the left, ' +
                 'then choose it here.</p>';
        }
        var ds = dataset(b.datasetId);
        var cols = ds ? ds.columns : [];
        var numeric = cols.filter(function (c) { return c.kind === 'number'; });
        var html = field('Data', select('datasetId', b.datasetId,
                     [{ value: '', label: 'Choose...' }].concat(state.datasets.map(function (d) {
                       return { value: d.id, label: d.name + ' (' + d.rowCount + ' rows)' };
                     }))));
        if (!ds) return html;
        html += field('Chart', select('chartType', b.chartType, [
          { value: 'bar', label: 'Bar' }, { value: 'stacked-bar', label: 'Stacked bar' },
          { value: 'line', label: 'Line' }, { value: 'area', label: 'Area' },
          { value: 'pie', label: 'Pie' }, { value: 'donut', label: 'Donut' }]));
        html += field('Labels from', select('labelColumn', b.labelColumn,
          [{ value: '', label: 'Choose...' }].concat(cols.map(function (c) {
            return { value: c.name, label: c.name + ' (' + c.kind + ')' }; }))));
        html += '<div class="rb-f"><span class="rb-f-label">Values from</span>' +
          (numeric.length
            ? '<div class="rb-checks">' + numeric.map(function (c) {
                var on = (b.valueColumns || []).indexOf(c.name) >= 0;
                return '<label class="rb-check"><input type="checkbox" data-vc="' +
                  esc(c.name) + '"' + (on ? ' checked' : '') + '> ' + esc(c.name) + '</label>';
              }).join('') + '</div>'
            : '<span class="rb-f-hint">This data has no numeric columns to chart.</span>') +
          '</div>';
        html += field('Title', input('title', b.title));
        html += field('Caption', input('caption', b.caption));
        return html;
      }

      case 'table': {
        if (!state.datasets.length) {
          return '<p class="rb-note">Import a CSV or spreadsheet on the left, ' +
                 'then choose it here.</p>';
        }
        var td = dataset(b.datasetId);
        var out = field('Data', select('datasetId', b.datasetId,
          [{ value: '', label: 'Choose...' }].concat(state.datasets.map(function (d) {
            return { value: d.id, label: d.name + ' (' + d.rowCount + ' rows)' }; }))));
        if (!td) return out;
        out += '<div class="rb-f"><span class="rb-f-label">Columns</span><div class="rb-checks">' +
          td.columns.map(function (c) {
            var on = !b.columns.length || b.columns.indexOf(c.name) >= 0;
            return '<label class="rb-check"><input type="checkbox" data-tc="' +
              esc(c.name) + '"' + (on ? ' checked' : '') + '> ' + esc(c.name) + '</label>';
          }).join('') + '</div><span class="rb-f-hint">All of them, if none are ticked.</span></div>';
        out += field('Rows to show', input('maxRows', b.maxRows));
        out += field('Caption', input('caption', b.caption));
        return out;
      }

      case 'image':
        return '<div class="rb-f"><span class="rb-f-label">Picture</span>' +
               '<label class="rb-upload rb-upload-sm"><i class="bi bi-upload"></i> ' +
               '<span>' + (b.dataUri ? 'Replace it' : 'Choose a file') + '</span>' +
               '<input type="file" accept="image/*" data-img hidden></label>' +
               (b.dataUri ? '<img class="rb-thumb" src="' + b.dataUri + '" alt="">' : '') +
               '</div>' +
               field('Width', select('width', b.width, [
                 { value: 100, label: 'Full width' }, { value: 75, label: 'Three quarters' },
                 { value: 50, label: 'Half' }, { value: 33, label: 'A third' }])) +
               field('Caption', input('caption', b.caption)) +
               field('Describe it', input('alt', b.alt),
                     'Read aloud to anyone who cannot see the image.');

      case 'pagebreak':
        return '<p class="rb-note">Nothing to set. Everything after this starts ' +
               'on a new page when the report is printed or saved as PDF.</p>';

      default:
        return '';
    }
  }

  /* ------------------------------------------------------------ render -- */

  function render() {
    els.blocks.innerHTML = state.blocks.map(function (b, i) {
      var open = b.id === state.openId;
      return '<li class="rb-block' + (open ? ' is-open' : '') + '" data-id="' + b.id +
        '" draggable="true">' +
        '<div class="rb-block-head">' +
          '<span class="rb-grip" title="Drag to reorder"><i class="bi bi-grip-vertical"></i></span>' +
          '<i class="bi bi-' + ICON[b.type] + ' rb-block-icon"></i>' +
          '<span class="rb-block-type">' + esc(LABEL[b.type] || b.type) + '</span>' +
          '<span class="rb-block-sum">' + esc(summary(b)) + '</span>' +
          '<span class="rb-block-btns">' +
            '<button class="rb-ico" data-act="up" title="Move up"' +
              (i === 0 ? ' disabled' : '') + '><i class="bi bi-chevron-up"></i></button>' +
            '<button class="rb-ico" data-act="down" title="Move down"' +
              (i === state.blocks.length - 1 ? ' disabled' : '') +
              '><i class="bi bi-chevron-down"></i></button>' +
            '<button class="rb-ico" data-act="dup" title="Duplicate"><i class="bi bi-files"></i></button>' +
            '<button class="rb-ico rb-ico-del" data-act="del" title="Remove"><i class="bi bi-trash"></i></button>' +
          '</span>' +
        '</div>' +
        (open ? '<div class="rb-block-edit">' + editor(b) + '</div>' : '') +
        '</li>';
    }).join('');
    els.empty.hidden = state.blocks.length > 0;
  }

  function renderDatasets() {
    els.datasets.innerHTML = state.datasets.length
      ? state.datasets.map(function (d) {
          return '<li class="rb-ds" data-ds="' + d.id + '">' +
            '<button class="rb-ds-open" type="button">' +
              '<strong>' + esc(d.name) + '</strong>' +
              '<span>' + d.rowCount + ' rows &middot; ' + d.columns.length + ' columns</span>' +
            '</button>' +
            '<button class="rb-ico rb-ico-del" data-ds-del title="Remove this data">' +
              '<i class="bi bi-trash"></i></button>' +
          '</li>';
        }).join('')
      : '<li class="rb-ds-empty">Nothing imported yet.</li>';
  }

  /* ------------------------------------------------------------ events -- */

  function blockAt(id) {
    for (var i = 0; i < state.blocks.length; i++) {
      if (state.blocks[i].id === id) return { block: state.blocks[i], index: i };
    }
    return null;
  }

  function wire() {
    // Add a block
    document.querySelectorAll('[data-add]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var b = blank(btn.dataset.add);
        state.blocks.push(b);
        state.openId = b.id;
        render(); markDirty();
        var el = els.blocks.querySelector('[data-id="' + b.id + '"]');
        if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      });
    });

    // Open, reorder, duplicate, delete
    els.blocks.addEventListener('click', function (ev) {
      var li = ev.target.closest('.rb-block');
      if (!li) return;
      var found = blockAt(li.dataset.id);
      if (!found) return;
      var act = ev.target.closest('[data-act]');
      if (act) {
        ev.stopPropagation();
        var i = found.index;
        if (act.dataset.act === 'up' && i > 0) {
          state.blocks.splice(i - 1, 0, state.blocks.splice(i, 1)[0]);
        } else if (act.dataset.act === 'down' && i < state.blocks.length - 1) {
          state.blocks.splice(i + 1, 0, state.blocks.splice(i, 1)[0]);
        } else if (act.dataset.act === 'dup') {
          var copy = JSON.parse(JSON.stringify(found.block));
          copy.id = uid();
          state.blocks.splice(i + 1, 0, copy);
        } else if (act.dataset.act === 'del') {
          state.blocks.splice(i, 1);
          if (state.openId === li.dataset.id) state.openId = null;
        }
        render(); markDirty();
        return;
      }
      if (ev.target.closest('.rb-block-edit')) return;      // clicks inside the editor
      state.openId = state.openId === li.dataset.id ? null : li.dataset.id;
      render();
    });

    // Edit a field
    function onEdit(ev) {
      var li = ev.target.closest('.rb-block');
      if (!li) return;
      var found = blockAt(li.dataset.id);
      if (!found) return;
      var b = found.block;
      var k = ev.target.dataset.k;

      if (k) {
        var v = ev.target.value;
        if (k === 'level' || k === 'width' || k === 'maxRows' || k === 'height') v = Number(v);
        b[k] = v;
        // Changing which data a chart or table reads invalidates the columns
        // chosen from the old one.
        if (k === 'datasetId') { b.labelColumn = ''; b.valueColumns = []; b.columns = []; }
        if (k === 'datasetId' || k === 'chartType') render();
      } else if (ev.target.dataset.vc !== undefined) {
        var name = ev.target.dataset.vc;
        var at = b.valueColumns.indexOf(name);
        if (ev.target.checked && at < 0) b.valueColumns.push(name);
        if (!ev.target.checked && at >= 0) b.valueColumns.splice(at, 1);
      } else if (ev.target.dataset.tc !== undefined) {
        var ds = dataset(b.datasetId);
        var ticked = [];
        li.querySelectorAll('[data-tc]').forEach(function (cb) {
          if (cb.checked) ticked.push(cb.dataset.tc);
        });
        b.columns = (ds && ticked.length === ds.columns.length) ? [] : ticked;
      } else {
        return;
      }
      // Keep the collapsed summary honest while typing.
      var sum = li.querySelector('.rb-block-sum');
      if (sum) sum.textContent = summary(b);
      markDirty();
    }
    els.blocks.addEventListener('input', onEdit);
    els.blocks.addEventListener('change', onEdit);

    // An image becomes a data URI here, so the finished document carries it.
    els.blocks.addEventListener('change', function (ev) {
      if (ev.target.dataset.img === undefined) return;
      var li = ev.target.closest('.rb-block');
      var found = blockAt(li.dataset.id);
      var file = ev.target.files && ev.target.files[0];
      if (!found || !file) return;
      if (file.size > 6 * 1024 * 1024) {
        alert('That image is over 6 MB. Please use a smaller one - it has to fit inside the report file.');
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        found.block.dataUri = reader.result;
        if (!found.block.alt) found.block.alt = file.name.replace(/\.[^.]+$/, '');
        render(); markDirty();
      };
      reader.readAsDataURL(file);
    });

    // Drag to reorder
    var dragId = null;
    els.blocks.addEventListener('dragstart', function (ev) {
      var li = ev.target.closest('.rb-block');
      if (!li) return;
      dragId = li.dataset.id;
      li.classList.add('is-dragging');
      ev.dataTransfer.effectAllowed = 'move';
      try { ev.dataTransfer.setData('text/plain', dragId); } catch (e) {}
    });
    els.blocks.addEventListener('dragend', function () {
      dragId = null;
      els.blocks.querySelectorAll('.is-dragging,.is-over').forEach(function (el) {
        el.classList.remove('is-dragging', 'is-over');
      });
    });
    els.blocks.addEventListener('dragover', function (ev) {
      if (!dragId) return;
      ev.preventDefault();
      var li = ev.target.closest('.rb-block');
      els.blocks.querySelectorAll('.is-over').forEach(function (el) {
        el.classList.remove('is-over');
      });
      if (li && li.dataset.id !== dragId) li.classList.add('is-over');
    });
    els.blocks.addEventListener('drop', function (ev) {
      if (!dragId) return;
      ev.preventDefault();
      var li = ev.target.closest('.rb-block');
      if (!li || li.dataset.id === dragId) return;
      var from = blockAt(dragId).index;
      var to = blockAt(li.dataset.id).index;
      state.blocks.splice(to, 0, state.blocks.splice(from, 1)[0]);
      dragId = null;
      render(); markDirty();
    });

    els.save.addEventListener('click', function () { clearTimeout(saveTimer); save(); });
    els.refresh.addEventListener('click', function () { clearTimeout(saveTimer); save(); });
    document.getElementById('rb-print').addEventListener('click', function (ev) {
      ev.preventDefault();
      // Print the preview, not this page: the preview IS the document.
      els.frame.contentWindow.focus();
      els.frame.contentWindow.print();
    });

    // Leaving with unsaved work
    global.addEventListener('beforeunload', function (ev) {
      if (!state.dirty) return;
      ev.preventDefault();
      ev.returnValue = '';
    });

    wireData();
    wireCompose();
  }

  /* -------------------------------------------------------------- data -- */

  function wireData() {
    els.file.addEventListener('change', function () {
      var file = els.file.files && els.file.files[0];
      if (!file) return;
      els.file.value = '';
      importFile(file);
    });

    els.datasets.addEventListener('click', function (ev) {
      var li = ev.target.closest('[data-ds]');
      if (!li) return;
      if (ev.target.closest('[data-ds-del]')) {
        if (!confirm('Remove this data? Any chart or table using it will say so.')) return;
        fetch('/builder/data/' + li.dataset.ds, { method: 'DELETE' })
          .then(function () {
            state.datasets = state.datasets.filter(function (d) { return d.id !== li.dataset.ds; });
            renderDatasets(); render();
          });
        return;
      }
      openData(li.dataset.ds);
    });
  }

  function importFile(file) {
    els.saved.textContent = 'Reading ' + file.name + '...';
    // Sent as raw bytes with the name in a header: a JSON body parser would
    // reject a real spreadsheet long before this route saw it.
    return fetch('/builder/data/import?name=' +
                 encodeURIComponent(file.name.replace(/\.[^.]+$/, '')), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': file.name },
      body: file
    })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.error) throw new Error(data.error);
        state.datasets.unshift({
          id: data.dataset.id, name: data.dataset.name,
          rowCount: data.dataset.rowCount, columns: data.dataset.columns
        });
        renderDatasets(); render();
        els.saved.textContent = 'Saved';
        openData(data.dataset.id);
      })
      .catch(function (err) {
        els.saved.textContent = 'Saved';
        alert('That file could not be read.\n\n' + err.message);
      });
  }

  function openData(id) {
    var modal = global.bootstrap && global.bootstrap.Modal
      ? global.bootstrap.Modal.getOrCreateInstance(document.getElementById('rb-data-modal'))
      : null;
    fetch('/builder/data/' + id + '?limit=25')
      .then(function (r) { return r.json(); })
      .then(function (d) {
        document.getElementById('rb-data-name').textContent = d.name;
        document.getElementById('rb-data-summary').innerHTML =
          '<span>' + d.rowCount + ' rows</span><span>' + d.columns.length + ' columns</span>' +
          (d.sheet ? '<span>sheet: ' + esc(d.sheet) + '</span>' : '') +
          '<span>' + esc(d.source.toUpperCase()) + '</span>';

        var grid = document.getElementById('rb-data-grid');
        grid.innerHTML =
          '<thead><tr>' + d.columns.map(function (c) {
            return '<th>' + esc(c.name) + '<span class="rb-kind">' + esc(c.kind) + '</span></th>';
          }).join('') + '</tr></thead><tbody>' +
          d.rows.map(function (r) {
            return '<tr>' + d.columns.map(function (c, i) {
              return '<td>' + esc(r[i] == null ? '' : r[i]) + '</td>';
            }).join('') + '</tr>';
          }).join('') + '</tbody>';
        if (d.rowCount > d.rows.length) {
          grid.insertAdjacentHTML('afterend',
            '<p class="rb-f-hint">Showing the first ' + d.rows.length + ' of ' +
            d.rowCount + ' rows.</p>');
        }
        mountSuggest(d);
        if (modal) modal.show();
      });
  }

  // Ask what is worth charting, and put what the user accepts on the canvas.
  function mountSuggest(d) {
    var host = document.getElementById('rb-data-suggest');
    host.innerHTML = '';
    if (!global.AIChat) return;

    global.AIChat.mount({
      container: host,
      endpoint: '/assist/data-suggest',
      title: 'Figures from this data',
      intro: 'Ask for what you want - "revenue by region as a bar chart", or ' +
             'just "what is worth showing here?"',
      placeholder: 'What should I make from this?',
      payload: function () { return { datasetId: d.id }; },
      autoAsk: 'What is worth showing from this data?',

      renderProposal: function (r) {
        var html = '';
        if (r.readout) html += '<p class="rb-readout">' + esc(r.readout) + '</p>';
        if (!r.suggestions || !r.suggestions.length) {
          return html + '<p>Nothing I would chart from this.</p>';
        }
        html += '<h4>' + r.suggestions.length + ' suggestion' +
                (r.suggestions.length === 1 ? '' : 's') + '</h4><ul class="rb-sugg">';
        html += r.suggestions.map(function (s, i) {
          return '<li><label><input type="checkbox" data-sugg="' + i + '" checked> ' +
            '<strong>' + esc(s.title) + '</strong></label>' +
            '<span class="rb-sugg-why">' + esc(s.why) + '</span>' +
            '<span class="rb-sugg-spec">' + esc(s.chartType) + ' &middot; ' +
            esc(s.labelColumn) + ' vs ' + esc(s.valueColumns.join(', ')) + '</span></li>';
        }).join('') + '</ul>';
        return html;
      },

      onAccept: function (r, card) {
        var picked = [];
        (card ? card.querySelectorAll('[data-sugg]') : []).forEach(function (cb) {
          if (cb.checked) picked.push(r.suggestions[Number(cb.dataset.sugg)]);
        });
        if (!picked.length) picked = r.suggestions || [];
        picked.forEach(function (s) {
          var b = blank('chart');
          b.datasetId = r.datasetId || d.id;
          b.chartType = s.chartType;
          b.labelColumn = s.labelColumn;
          b.valueColumns = s.valueColumns.slice();
          b.title = s.title;
          b.caption = s.why;
          state.blocks.push(b);
        });
        render(); markDirty();
        return 'Added ' + picked.length + ' chart' + (picked.length === 1 ? '' : 's') +
               ' to the end of the report.';
      }
    });
  }

  /* ----------------------------------------------------------- compose -- */

  function wireCompose() {
    if (!global.AIChat) return;
    global.AIChat.mount({
      container: '#rb-compose',
      endpoint: '/assist/report-compose',
      title: 'Lay it out for me',
      intro: 'Describe the report and I will draft the sections and the words, ' +
             'with placeholders where a diagram or a chart belongs.',
      placeholder: 'e.g. a build book for our payments platform, for the client\'s ops team',
      payload: function () {
        return {
          existing: state.blocks.map(function (b) {
            return b.type + ': ' + summary(b);
          })
        };
      },
      renderProposal: function (r) {
        if (!r.blocks || !r.blocks.length) return '<p>I could not draft that.</p>';
        return '<h4>' + r.blocks.length + ' blocks</h4>' +
          (r.summary ? '<p>' + esc(r.summary) + '</p>' : '') +
          '<ol class="rb-plan">' + r.blocks.map(function (b) {
            var t = b.text || b.title || (b.body || '').slice(0, 70) || b.caption || '';
            return '<li><span class="rb-plan-type">' + esc(LABEL[b.type] || b.type) +
                   '</span>' + esc(t) + '</li>';
          }).join('') + '</ol>' +
          '<label class="rb-replace"><input type="checkbox" data-replace> ' +
          'Replace what is there now (otherwise this is added at the end)</label>';
      },
      onAccept: function (r, card) {
        var replace = card && card.querySelector('[data-replace]') &&
                      card.querySelector('[data-replace]').checked;
        var fresh = (r.blocks || []).map(function (raw) {
          var b = blank(raw.type === 'heading' && raw.level === 2 ? 'heading2' : raw.type);
          Object.keys(raw).forEach(function (k) {
            if (k !== 'type' && k !== 'id') b[k] = raw[k];
          });
          b.id = uid();
          b.type = raw.type;
          return b;
        });
        state.blocks = replace ? fresh : state.blocks.concat(fresh);
        state.openId = null;
        render(); markDirty();
        return replace
          ? 'Replaced the document with ' + fresh.length + ' blocks.'
          : 'Added ' + fresh.length + ' blocks to the end.';
      }
    });
  }

  /* -------------------------------------------------------------- init -- */

  function init(opts) {
    state.reportId = opts.reportId;
    state.blocks = (opts.blocks || []).map(function (b) {
      if (!b.id) b.id = uid();
      if (b.type === 'chart' && !b.valueColumns) b.valueColumns = [];
      if (b.type === 'table' && !b.columns) b.columns = [];
      return b;
    });
    state.diagrams = opts.diagrams || [];
    state.datasets = opts.datasets || [];

    els = {
      blocks: document.getElementById('rb-blocks'),
      empty: document.getElementById('rb-empty'),
      datasets: document.getElementById('rb-datasets'),
      frame: document.getElementById('rb-frame'),
      saved: document.getElementById('rb-saved'),
      save: document.getElementById('rb-save'),
      refresh: document.getElementById('rb-refresh'),
      title: document.getElementById('rb-title'),
      file: document.getElementById('rb-file')
    };

    render();
    renderDatasets();
    wire();
    fitBelowNavbar();
  }

  // The builder is a full-height three-pane app under a fixed navbar, so it
  // needs that navbar's real height - which changes when it wraps on a narrow
  // window, and when the browser's font size differs from ours. Measuring
  // beats hardcoding a number that is right on one machine.
  function fitBelowNavbar() {
    var nav = document.querySelector('.ag-header');
    if (!nav) return;
    var apply = function () {
      document.documentElement.style.setProperty(
        '--ag-nav-h', Math.round(nav.getBoundingClientRect().height) + 'px');
    };
    apply();
    global.addEventListener('resize', apply);
    if (global.ResizeObserver) new ResizeObserver(apply).observe(nav);
    // Web fonts land after first paint and can change the navbar's height.
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(apply);
  }

  global.ReportBuilder = { init: init };
})(window);
