/* chart-view.js - the charts a custom report can contain.
 *
 * Inlined into a generated report alongside D3, like diagram-view.js, so a
 * saved document draws its own charts with no network.
 *
 * The palette is not improvised. Slot 1 is the brand blue; the rest are a
 * fixed categorical order, validated for colour-vision deficiency separation,
 * chroma and lightness in BOTH modes against this app's own chart surfaces.
 * Hues are assigned in order and never cycled: a ninth series folds into
 * "Other" rather than inventing a colour.
 *
 * The light palette sits below 3:1 contrast on white - which is normal for
 * categorical fills and is why every chart here ships a legend AND a table
 * view. Identity is never carried by colour alone.
 */
(function (global) {
  'use strict';

  var LIGHT = ['#0F75BC','#f47230','#00b894','#f2a600','#ee7fac','#008a17','#6a4ce2'];
  var DARK  = ['#3B9FE0','#e76624','#00a888','#d28e05','#e24d8b','#0aac23','#9887ef'];
  var MAX_SERIES = 7;

  function isDark() {
    var attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'dark') return true;
    if (attr === 'light') return false;
    return !!(global.matchMedia && global.matchMedia('(prefers-color-scheme: dark)').matches);
  }
  function palette() { return isDark() ? DARK : LIGHT; }

  function cssVar(name, fallback) {
    var v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  }

  /* The table view is the relief for everything a drawn chart cannot carry:
   * it is read by someone who needs the number, not the impression. So it
   * prints the value in full, with separators - never the axis's abbreviated
   * "14k", which would make the relief less precise than the picture. */
  function exact(v) {
    if (v == null) return '';
    if (typeof v !== 'number' || !isFinite(v)) return String(v);
    var decimals = (String(v).split('.')[1] || '').length;
    if (decimals > 4) return String(v);
    return v.toLocaleString('en-CA', {
      minimumFractionDigits: decimals, maximumFractionDigits: decimals
    });
  }

  function fmt(v) {
    if (v == null) return '';
    if (typeof v !== 'number') return String(v);
    var a = Math.abs(v);
    if (a >= 1e9) return (v / 1e9).toFixed(a >= 1e10 ? 0 : 1) + 'B';
    if (a >= 1e6) return (v / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
    if (a >= 1e4) return (v / 1e3).toFixed(0) + 'k';
    if (Number.isInteger(v)) return String(v);
    return String(Math.round(v * 100) / 100);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c];
    });
  }

  /* ---------------------------------------------------------- tooltip --- */

  function tooltip(root) {
    var el = document.createElement('div');
    el.className = 'cv-tip';
    el.setAttribute('role', 'status');
    el.hidden = true;
    root.appendChild(el);
    return {
      show: function (html, x, y) {
        el.innerHTML = html;
        el.hidden = false;
        var b = root.getBoundingClientRect();
        var w = el.offsetWidth, h = el.offsetHeight;
        var left = Math.min(Math.max(x + 12, 4), b.width - w - 4);
        var top = Math.max(y - h - 12, 4);
        el.style.left = left + 'px';
        el.style.top = top + 'px';
      },
      hide: function () { el.hidden = true; }
    };
  }

  /* ------------------------------------------------------------ parts --- */

  function legend(root, names, colors) {
    if (names.length < 2) return;            // one series needs no legend

    var ul = document.createElement('ul');
    ul.className = 'cv-legend';
    names.forEach(function (n, i) {
      var li = document.createElement('li');
      li.innerHTML = '<span class="cv-swatch" style="background:' + colors[i % colors.length] +
                     '"></span>' + esc(n);
      ul.appendChild(li);
    });
    root.appendChild(ul);
  }

  // The table view is not optional: it is how a reader who cannot separate
  // two fills, or who is using a screen reader, gets the numbers.
  function tableView(root, labelName, names, labels, series) {
    var wrap = document.createElement('div');
    wrap.className = 'cv-table-wrap';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cv-table-toggle';
    btn.textContent = 'Show the numbers';
    btn.setAttribute('aria-expanded', 'false');

    var tbl = document.createElement('table');
    tbl.className = 'cv-table';
    tbl.hidden = true;
    var head = '<thead><tr><th scope="col">' + esc(labelName) + '</th>' +
      names.map(function (n) { return '<th scope="col">' + esc(n) + '</th>'; }).join('') +
      '</tr></thead>';
    var body = '<tbody>' + labels.map(function (l, r) {
      return '<tr><th scope="row">' + esc(l) + '</th>' +
        series.map(function (s) { return '<td>' + esc(exact(s.values[r])) + '</td>'; }).join('') +
        '</tr>';
    }).join('') + '</tbody>';
    tbl.innerHTML = head + body;

    btn.addEventListener('click', function () {
      tbl.hidden = !tbl.hidden;
      btn.textContent = tbl.hidden ? 'Show the numbers' : 'Hide the numbers';
      btn.setAttribute('aria-expanded', String(!tbl.hidden));
    });
    wrap.appendChild(btn);
    wrap.appendChild(tbl);
    root.appendChild(wrap);
  }

  /* ----------------------------------------------------------- shapes --- */

  function layout(root, height) {
    var width = Math.max(260, root.clientWidth || 640);
    return { width: width, height: height || 320,
             m: { top: 16, right: 18, bottom: 46, left: 56 } };
  }

  function axes(g, x, y, L, opts) {
    var line = cssVar('--ag-line', '#e4e4e7');
    var sub = cssVar('--ag-subtle', '#65656e');
    var iw = L.width - L.m.left - L.m.right;
    var ih = L.height - L.m.top - L.m.bottom;

    // Horizontal grid only, recessive.
    g.append('g').attr('class', 'cv-grid')
      .selectAll('line').data(y.ticks(5)).enter().append('line')
      .attr('x1', 0).attr('x2', iw)
      .attr('y1', function (d) { return y(d); })
      .attr('y2', function (d) { return y(d); })
      .attr('stroke', line);

    var yAxis = g.append('g').attr('class', 'cv-axis');
    yAxis.selectAll('text').data(y.ticks(5)).enter().append('text')
      .attr('x', -10).attr('y', function (d) { return y(d) + 4; })
      .attr('text-anchor', 'end').attr('fill', sub)
      .text(function (d) { return fmt(d); });

    // A band scale (bars) and a point scale (lines) both label their domain;
    // only a continuous scale has .ticks(). Calling it on a point scale threw
    // and took the whole chart with it.
    var xAxis = g.append('g').attr('class', 'cv-axis');
    var categorical = typeof x.ticks !== 'function';
    var ticks = categorical ? x.domain() : x.ticks(Math.min(8, Math.floor(iw / 80)));
    var half = typeof x.bandwidth === 'function' ? x.bandwidth() / 2 : 0;
    var every = Math.ceil(ticks.length / Math.max(2, Math.floor(iw / 72)));
    xAxis.selectAll('text').data(ticks.filter(function (_, i) { return i % every === 0; }))
      .enter().append('text')
      .attr('x', function (d) { return x(d) + half; })
      .attr('y', ih + 20)
      .attr('text-anchor', 'middle').attr('fill', sub)
      .text(function (d) { return categorical ? String(d).slice(0, 18) : fmt(d); });

    g.append('line').attr('x1', 0).attr('x2', iw).attr('y1', ih).attr('y2', ih)
      .attr('stroke', cssVar('--ag-line-strong', '#d4d4d8'));
  }

  function drawBar(root, data, opts) {
    var L = layout(root, opts.height);
    var iw = L.width - L.m.left - L.m.right;
    var ih = L.height - L.m.top - L.m.bottom;
    var colors = palette();
    var tip = tooltip(root);

    var svg = d3.select(root).append('svg')
      .attr('viewBox', '0 0 ' + L.width + ' ' + L.height)
      .attr('class', 'cv-svg').attr('role', 'img');
    var g = svg.append('g').attr('transform', 'translate(' + L.m.left + ',' + L.m.top + ')');

    var x = d3.scaleBand().domain(data.labels).range([0, iw]).padding(0.28);
    var stacked = opts.stacked && data.series.length > 1;
    var maxV = stacked
      ? d3.max(data.labels.map(function (_, i) {
          return d3.sum(data.series, function (s) { return Math.max(0, s.values[i] || 0); }); }))
      : d3.max(data.series, function (s) { return d3.max(s.values); });
    var minV = Math.min(0, d3.min(data.series, function (s) { return d3.min(s.values); }) || 0);
    var y = d3.scaleLinear().domain([minV, (maxV || 1) * 1.08]).nice().range([ih, 0]);

    axes(g, x, y, L, {});

    var inner = stacked ? null : d3.scaleBand()
      .domain(data.series.map(function (_, i) { return i; }))
      .range([0, x.bandwidth()]).padding(0.08);

    data.series.forEach(function (s, si) {
      var color = colors[si % colors.length];
      var running = [];
      g.append('g').selectAll('rect').data(s.values).enter().append('rect')
        .attr('class', 'cv-bar')
        .attr('x', function (_, i) { return stacked ? x(data.labels[i]) : x(data.labels[i]) + inner(si); })
        .attr('width', stacked ? x.bandwidth() : inner.bandwidth())
        .attr('y', function (v, i) {
          if (!stacked) return y(Math.max(0, v || 0));
          var base = running[i] || 0; running[i] = base + Math.max(0, v || 0);
          return y(running[i]);
        })
        .attr('height', function (v) {
          var h = Math.abs(y(0) - y(Math.max(0, v || 0)));
          // A 2px surface gap keeps adjacent fills from reading as one block.
          return Math.max(0, stacked ? Math.max(0, h - 2) : h);
        })
        .attr('rx', 4).attr('ry', 4)
        .attr('fill', color)
        .on('mousemove', function (ev, v) {
          var i = s.values.indexOf(v);
          var p = d3.pointer(ev, root);
          tip.show('<strong>' + esc(data.labels[i]) + '</strong><br>' +
                   esc(s.name) + ': ' + esc(fmt(v)), p[0], p[1]);
        })
        .on('mouseleave', tip.hide);
    });

    // One series, few bars: label them directly instead of making the reader
    // trace a value back to an axis.
    if (data.series.length === 1 && data.labels.length <= 12) {
      g.append('g').selectAll('text').data(data.series[0].values).enter().append('text')
        .attr('x', function (_, i) { return x(data.labels[i]) + x.bandwidth() / 2; })
        .attr('y', function (v) { return y(Math.max(0, v || 0)) - 6; })
        .attr('text-anchor', 'middle').attr('class', 'cv-value')
        .attr('fill', cssVar('--ag-muted', '#5f5f6a'))
        .text(function (v) { return fmt(v); });
    }
  }

  function drawLine(root, data, opts) {
    var L = layout(root, opts.height);
    var iw = L.width - L.m.left - L.m.right;
    var ih = L.height - L.m.top - L.m.bottom;
    var colors = palette();
    var tip = tooltip(root);

    var svg = d3.select(root).append('svg')
      .attr('viewBox', '0 0 ' + L.width + ' ' + L.height)
      .attr('class', 'cv-svg').attr('role', 'img');
    var g = svg.append('g').attr('transform', 'translate(' + L.m.left + ',' + L.m.top + ')');

    var x = d3.scalePoint().domain(data.labels).range([0, iw]);
    var lo = d3.min(data.series, function (s) { return d3.min(s.values); });
    var hi = d3.max(data.series, function (s) { return d3.max(s.values); });
    var pad = ((hi - lo) || 1) * 0.1;
    var y = d3.scaleLinear().domain([Math.min(0, lo - pad), hi + pad]).nice().range([ih, 0]);

    axes(g, x, y, L, {});

    var area = opts.area && d3.area()
      .x(function (_, i) { return x(data.labels[i]); })
      .y0(y(Math.max(0, y.domain()[0])))
      .y1(function (v) { return y(v); })
      .defined(function (v) { return v != null; });

    var line = d3.line()
      .x(function (_, i) { return x(data.labels[i]); })
      .y(function (v) { return y(v); })
      .defined(function (v) { return v != null; });

    data.series.forEach(function (s, si) {
      var color = colors[si % colors.length];
      if (area) {
        g.append('path').datum(s.values).attr('d', area)
          .attr('fill', color).attr('opacity', 0.14);
      }
      g.append('path').datum(s.values).attr('d', line)
        .attr('fill', 'none').attr('stroke', color).attr('stroke-width', 2)
        .attr('stroke-linejoin', 'round').attr('stroke-linecap', 'round');
      g.append('g').selectAll('circle').data(s.values).enter().append('circle')
        .filter(function (v) { return v != null; })
        .attr('cx', function (_, i) { return x(data.labels[i]); })
        .attr('cy', function (v) { return y(v); })
        .attr('r', 4).attr('fill', color)
        .attr('stroke', cssVar('--ag-card', '#fff')).attr('stroke-width', 2);
    });

    // A crosshair that reads every series at once beats per-point hovering.
    var hit = g.append('rect').attr('width', iw).attr('height', ih)
      .attr('fill', 'transparent');
    var rule = g.append('line').attr('y1', 0).attr('y2', ih)
      .attr('stroke', cssVar('--ag-line-strong', '#d4d4d8')).attr('opacity', 0);
    hit.on('mousemove', function (ev) {
      var p = d3.pointer(ev, this);
      var step = iw / Math.max(1, data.labels.length - 1);
      var i = Math.max(0, Math.min(data.labels.length - 1, Math.round(p[0] / step)));
      rule.attr('x1', x(data.labels[i])).attr('x2', x(data.labels[i])).attr('opacity', 1);
      var rows = data.series.map(function (s, si) {
        return '<span class="cv-swatch" style="background:' + colors[si % colors.length] +
               '"></span>' + esc(s.name) + ': ' + esc(fmt(s.values[i]));
      }).join('<br>');
      var q = d3.pointer(ev, root);
      tip.show('<strong>' + esc(data.labels[i]) + '</strong><br>' + rows, q[0], q[1]);
    }).on('mouseleave', function () { rule.attr('opacity', 0); tip.hide(); });
  }

  function drawPie(root, data, opts) {
    var L = layout(root, opts.height);
    var colors = palette();
    var tip = tooltip(root);
    var s = data.series[0];
    var total = d3.sum(s.values, function (v) { return Math.max(0, v || 0); }) || 1;
    var size = Math.min(L.width, L.height);
    var r = size / 2 - 8;

    var svg = d3.select(root).append('svg')
      .attr('viewBox', '0 0 ' + L.width + ' ' + L.height)
      .attr('class', 'cv-svg').attr('role', 'img');
    var g = svg.append('g')
      .attr('transform', 'translate(' + (L.width / 2) + ',' + (L.height / 2) + ')');

    var arcs = d3.pie().sort(null).value(function (v) { return Math.max(0, v || 0); })(s.values);
    var arc = d3.arc().innerRadius(opts.donut ? r * 0.58 : 0).outerRadius(r)
                 .padAngle(0.012).cornerRadius(3);

    g.selectAll('path').data(arcs).enter().append('path')
      .attr('d', arc)
      .attr('fill', function (_, i) { return colors[i % colors.length]; })
      .attr('stroke', cssVar('--ag-card', '#fff')).attr('stroke-width', 2)
      .on('mousemove', function (ev, d) {
        var p = d3.pointer(ev, root);
        var pct = (d.value / total * 100).toFixed(1);
        tip.show('<strong>' + esc(data.labels[d.index]) + '</strong><br>' +
                 esc(fmt(d.value)) + ' (' + pct + '%)', p[0], p[1]);
      })
      .on('mouseleave', tip.hide);

    if (opts.donut) {
      g.append('text').attr('class', 'cv-donut-total').attr('text-anchor', 'middle')
        .attr('dy', '0.35em').attr('fill', cssVar('--ag-text', '#09090b'))
        .text(fmt(total));
    }
  }

  /* ------------------------------------------------------------ shape --- */

  // Fold anything past slot 7 into "Other" rather than reusing a hue.
  function capSeries(series) {
    if (series.length <= MAX_SERIES) return series;
    var kept = series.slice(0, MAX_SERIES - 1);
    var rest = series.slice(MAX_SERIES - 1);
    kept.push({
      name: 'Other (' + rest.length + ')',
      values: rest[0].values.map(function (_, i) {
        return rest.reduce(function (sum, s) { return sum + (s.values[i] || 0); }, 0);
      })
    });
    return kept;
  }

  function render(target, spec) {
    var root = typeof target === 'string' ? document.querySelector(target) : target;
    if (!root) return;
    root.innerHTML = '';
    root.classList.add('cv-root');

    var data = { labels: spec.labels || [], series: capSeries(spec.series || []) };
    if (!data.labels.length || !data.series.length) {
      root.innerHTML = '<p class="cv-empty">This chart has no data to show yet.</p>';
      return;
    }
    var opts = {
      height: spec.height || 320,
      stacked: spec.type === 'stacked-bar',
      area: spec.type === 'area',
      donut: spec.type === 'donut'
    };

    var plot = document.createElement('div');
    plot.className = 'cv-plot';
    root.appendChild(plot);

    if (spec.type === 'pie' || spec.type === 'donut') drawPie(plot, data, opts);
    else if (spec.type === 'line' || spec.type === 'area') drawLine(plot, data, opts);
    else drawBar(plot, data, opts);

    // In a pie or donut the colours separate SLICES, not series, so the
    // legend has to name the slices. Listing the one series name instead
    // left every slice identified by colour alone.
    var sliced = spec.type === 'pie' || spec.type === 'donut';
    legend(root, sliced ? data.labels : data.series.map(function (s) { return s.name; }),
           palette());
    tableView(root, spec.labelName || 'Item',
              data.series.map(function (s) { return s.name; }),
              data.labels, data.series);
  }

  // Turn a dataset plus a choice of columns into a chart spec.
  function fromDataset(dataset, config) {
    var cols = (dataset.columns || []).map(function (c) { return c.name; });
    var li = cols.indexOf(config.labelColumn);
    var picks = (config.valueColumns || []).map(function (n) { return cols.indexOf(n); })
                   .filter(function (i) { return i >= 0; });
    if (li < 0 || !picks.length) return { labels: [], series: [] };

    var rows = (dataset.rows || []).slice(0, config.maxRows || 60);
    return {
      type: config.chartType || 'bar',
      labelName: config.labelColumn,
      labels: rows.map(function (r) { return r[li] == null ? '' : String(r[li]); }),
      series: picks.map(function (ci) {
        return {
          name: cols[ci],
          values: rows.map(function (r) {
            var v = r[ci];
            return typeof v === 'number' ? v : (v == null || v === '' ? null : Number(v) || 0);
          })
        };
      })
    };
  }

  global.CSChart = { render: render, fromDataset: fromDataset,
                     LIGHT: LIGHT, DARK: DARK, MAX_SERIES: MAX_SERIES };
})(window);
