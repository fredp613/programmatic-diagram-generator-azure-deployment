/* Interactive diagram view.
 *
 * Renders the structured graph produced by api/scripts/graph_export.py as SVG
 * with D3: drag a node and its edges follow, scroll to zoom, and the legend
 * filters the drawing. Graphviz has already produced a good layout, so this does
 * not run a force simulation — a force layout would throw that away and settle
 * somewhere worse. Positions come in laid out; the user moves things from there.
 *
 * Self-contained on purpose: the same file is inlined into the standalone HTML
 * report, which has to work from a local disk with no network and no server.
 * window.CSDiagram.render(container, graph, options) -> controller
 */
(function (global) {
  'use strict';

  var THEME_INK = {
    dark: '#e6e6e6', midnight: '#c9d1d9', blueprint: '#dce9f5',
    neon: '#eaffea', contrast: '#000000'
  };
  var THEME_CANVAS = {
    dark: '#1e1e2e', midnight: '#0d1117', blueprint: '#12395b', neon: '#07070d',
    mono: '#ffffff', light: '#ffffff', contrast: '#ffffff', minimal: 'transparent',
    pastel: '#fff7f0', solarized: '#fdf6e3', corporate: '#ffffff',
    ocean: '#e8f4f8', forest: '#f1f7f0', sunset: '#fff4e6'
  };

  function render(container, graph, options) {
    options = options || {};

    /* Two engines take the same graph and return the same controller. The
     * choice travels on the graph, so a saved diagram reopens the way it was
     * drawn and a report renders the way its diagram was authored; options wins
     * when a caller is previewing the other engine. Asking for an engine that
     * is not on the page falls back rather than failing — a report inlines one
     * engine, not both. */
    var want = options.renderer || graph.renderer || 'd3';
    if (want === 'joint' && global.CSDiagramJoint && global.joint) {
      return global.CSDiagramJoint.render(container, graph, options);
    }

    var d3lib = global.d3;
    if (!d3lib || !graph || !graph.nodes) return null;

    var el = typeof container === 'string' ? document.querySelector(container) : container;
    if (!el) return null;
    el.innerHTML = '';

    var theme = graph.theme || 'default';
    var ink = THEME_INK[theme] || '#1f2933';
    var canvas = THEME_CANVAS[theme] || '#ffffff';
    var padding = 24;
    var width = (graph.width || 800) + padding * 2;
    var height = (graph.height || 600) + padding * 2;

    var nodeById = {};
    graph.nodes.forEach(function (n) { nodeById[n.id] = n; });

    var root = d3lib.select(el).append('svg')
      .attr('class', 'csd-svg')
      .attr('viewBox', '0 0 ' + width + ' ' + height)
      .attr('preserveAspectRatio', 'xMidYMid meet')
      .style('width', '100%')
      .style('height', '100%')
      .style('background', canvas === 'transparent' ? 'none' : canvas)
      .style('display', 'block')
      .style('touch-action', 'none');

    var defs = root.append('defs');
    defs.append('marker')
      .attr('id', 'csd-arrow').attr('viewBox', '0 -5 10 10')
      .attr('refX', 10).attr('refY', 0)
      .attr('markerWidth', 6).attr('markerHeight', 6).attr('orient', 'auto')
      .append('path').attr('d', 'M0,-5L10,0L0,5').attr('fill', ink).attr('opacity', 0.65);

    var viewport = root.append('g').attr('class', 'csd-viewport');
    var scene = viewport.append('g').attr('transform', 'translate(' + padding + ',' + padding + ')');

    // ---- clusters (drawn first, behind everything) -------------------------
    var clusterLayer = scene.append('g').attr('class', 'csd-clusters');
    var clusters = clusterLayer.selectAll('g').data(graph.clusters || []).enter()
      .append('g').attr('class', 'csd-cluster');
    clusters.append('rect')
      .attr('x', function (d) { return d.x; })
      .attr('y', function (d) { return d.y; })
      .attr('width', function (d) { return d.width; })
      .attr('height', function (d) { return d.height; })
      .attr('rx', 10)
      .attr('fill', function (d) { return d.fill || 'rgba(127,127,127,0.07)'; })
      .attr('stroke', function (d) { return d.stroke || 'rgba(127,127,127,0.35)'; })
      .attr('stroke-width', 1);
    clusters.append('text')
      .attr('x', function (d) { return d.x + 12; })
      .attr('y', function (d) { return d.y + 20; })
      .attr('fill', ink).attr('font-size', 13).attr('font-weight', 600)
      .attr('font-family', 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif')
      .style('pointer-events', 'none')
      .text(function (d) { return d.label; });

    // ---- edges -------------------------------------------------------------
    var edgeLayer = scene.append('g').attr('class', 'csd-edges');
    var edges = (graph.edges || []).filter(function (e) {
      return nodeById[e.source] && nodeById[e.target];
    });
    var edgeGroups = edgeLayer.selectAll('g').data(edges).enter().append('g')
      .style('opacity', 1);
    var edgePaths = edgeGroups.append('path')
      .attr('fill', 'none')
      .attr('stroke', function (d) { return d.color || ink; })
      .attr('stroke-opacity', 0.55)
      .attr('stroke-width', 1.6)
      .attr('stroke-dasharray', function (d) {
        return (d.style || '').indexOf('dash') >= 0 ? '6,4' : null;
      })
      .attr('marker-end', 'url(#csd-arrow)');
    var edgeLabels = edgeGroups.filter(function (d) { return d.label; }).append('text')
      .attr('font-size', 11).attr('fill', ink).attr('opacity', 0.85)
      .attr('text-anchor', 'middle')
      .attr('font-family', 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif')
      .style('pointer-events', 'none')
      .text(function (d) { return d.label; });

    // ---- nodes -------------------------------------------------------------
    var nodeLayer = scene.append('g').attr('class', 'csd-nodes');
    var nodes = nodeLayer.selectAll('g').data(graph.nodes, function (d) { return d.id; })
      .enter().append('g')
      .attr('class', 'csd-node')
      .style('opacity', 1)
      .style('cursor', 'grab');

    var ICON = 54;
    nodes.append('rect')          // generous hit area, invisible
      .attr('x', -ICON / 2 - 10).attr('y', -ICON / 2 - 10)
      .attr('width', ICON + 20).attr('height', ICON + 34)
      .attr('fill', 'transparent');
    nodes.filter(function (d) { return d.icon; }).append('image')
      .attr('href', function (d) { return d.icon; })
      .attr('x', -ICON / 2).attr('y', -ICON / 2)
      .attr('width', ICON).attr('height', ICON)
      .attr('preserveAspectRatio', 'xMidYMid meet');
    nodes.filter(function (d) { return !d.icon; }).append('circle')
      .attr('r', ICON / 2.4).attr('fill', 'rgba(127,127,127,0.25)')
      .attr('stroke', ink).attr('stroke-opacity', 0.4);
    nodes.append('text')
      .attr('y', ICON / 2 + 16).attr('text-anchor', 'middle')
      .attr('font-size', 12).attr('fill', ink)
      .attr('font-family', 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif')
      .style('pointer-events', 'none')
      .text(function (d) { return d.label; });
    nodes.append('title').text(function (d) {
      return d.label + (d.kindLabel ? ' — ' + d.kindLabel : '') +
        (d.provider ? ' (' + d.provider + ')' : '');
    });

    function place() {
      nodes.attr('transform', function (d) { return 'translate(' + d.x + ',' + d.y + ')'; });
      edgePaths.attr('d', function (d) {
        var s = nodeById[d.source], t = nodeById[d.target];
        var dx = t.x - s.x, dy = t.y - s.y;
        var dist = Math.sqrt(dx * dx + dy * dy) || 1;
        // Stop short of the target so the arrowhead sits outside the icon.
        var gap = ICON / 2 + 6;
        var ex = t.x - (dx / dist) * gap, ey = t.y - (dy / dist) * gap;
        var sx = s.x + (dx / dist) * gap, sy = s.y + (dy / dist) * gap;
        var mx = (sx + ex) / 2, my = (sy + ey) / 2;
        var curve = Math.min(dist * 0.12, 26);
        var nx = -(ey - sy) / dist, ny = (ex - sx) / dist;
        return 'M' + sx + ',' + sy + 'Q' + (mx + nx * curve) + ',' + (my + ny * curve) +
          ' ' + ex + ',' + ey;
      });
      edgeLabels.attr('x', function (d) {
        return (nodeById[d.source].x + nodeById[d.target].x) / 2;
      }).attr('y', function (d) {
        return (nodeById[d.source].y + nodeById[d.target].y) / 2 - 6;
      });
    }
    place();

    // ---- drag --------------------------------------------------------------
    var moved = false;
    nodes.call(d3lib.drag()
      .on('start', function () { d3lib.select(this).style('cursor', 'grabbing').raise(); })
      .on('drag', function (event, d) {
        d.x = event.x; d.y = event.y; moved = true; place();
        if (options.onChange) options.onChange(graph);
      })
      .on('end', function () { d3lib.select(this).style('cursor', 'grab'); }));

    // ---- zoom / pan --------------------------------------------------------
    var zoom = d3lib.zoom().scaleExtent([0.2, 5]).on('zoom', function (event) {
      viewport.attr('transform', event.transform);
    });
    root.call(zoom);

    // ---- legend filtering --------------------------------------------------
    function highlight(kind) {
      nodes.transition().duration(140).style('opacity', function (d) {
        return !kind || d.kind === kind ? 1 : 0.15;
      });
      edgeGroups.transition().duration(140).style('opacity', function (d) {
        if (!kind) return 1;
        return (nodeById[d.source].kind === kind || nodeById[d.target].kind === kind) ? 1 : 0.1;
      });
    }

    var original = graph.nodes.map(function (n) { return { id: n.id, x: n.x, y: n.y }; });

    var controller = {
      graph: graph,
      engine: 'd3',
      highlight: highlight,
      reset: function () {
        original.forEach(function (o) {
          var n = nodeById[o.id]; if (n) { n.x = o.x; n.y = o.y; }
        });
        moved = false;
        place();
        root.transition().duration(250).call(zoom.transform, d3lib.zoomIdentity);
      },
      zoomBy: function (k) { root.transition().duration(200).call(zoom.scaleBy, k); },
      fit: function () { root.transition().duration(250).call(zoom.transform, d3lib.zoomIdentity); },
      wasMoved: function () { return moved; },
      svgElement: function () { return root.node(); },
      toSVGString: function () {
        var clone = root.node().cloneNode(true);
        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
        return '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(clone);
      }
    };

    if (options.legend) {
      buildLegend(options.legend, graph, controller, ink);
    }
    return controller;
  }

  function buildLegend(target, graph, controller, ink) {
    var el = typeof target === 'string' ? document.querySelector(target) : target;
    if (!el) return;
    el.innerHTML = '';
    var active = null;
    (graph.legend || []).forEach(function (entry) {
      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'csd-legend-item';
      item.setAttribute('aria-pressed', 'false');
      item.innerHTML =
        (entry.icon ? '<img src="' + entry.icon + '" alt="" width="22" height="22">'
                    : '<span class="csd-legend-dot"></span>') +
        '<span class="csd-legend-label">' + escapeHtml(entry.label || entry.kind) + '</span>' +
        '<span class="csd-legend-count">' + entry.count + '</span>';
      item.addEventListener('click', function () {
        active = (active === entry.kind) ? null : entry.kind;
        controller.highlight(active);
        Array.prototype.forEach.call(el.children, function (c) {
          c.classList.remove('is-active'); c.setAttribute('aria-pressed', 'false');
        });
        if (active) { item.classList.add('is-active'); item.setAttribute('aria-pressed', 'true'); }
      });
      el.appendChild(item);
    });
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  global.CSDiagram = {
    render: render,
    escapeHtml: escapeHtml,
    engines: function () {
      var out = ['d3'];
      if (global.CSDiagramJoint && global.joint) out.push('joint');
      return out;
    }
  };
})(typeof window !== 'undefined' ? window : this);
