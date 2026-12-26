/* Interactive diagram view — JointJS engine.
 *
 * The second renderer, beside the D3 one in diagram-view.js. Both take the same
 * graph from api/scripts/graph_export.py and expose the same controller, so the
 * page, the report and the builder can swap engines without knowing which is in
 * use. CSDiagram.render() dispatches on graph.renderer / options.renderer.
 *
 * It is NOT a reskin of the D3 view. The two answer different needs:
 *
 *   D3      straight edges, free dragging, the drawing exactly as graphviz laid
 *           it out. Light (D3 is 274 KB) and best for *reading* a diagram.
 *   JointJS orthogonal edges that route AROUND the boxes, clusters that are real
 *           containers (drag one and its contents follow), links you can bend by
 *           dragging a waypoint, and artifacts you can add on the canvas. 465 KB,
 *           and best for *working on* a diagram.
 *
 * Self-contained on purpose: the same file is inlined into the standalone HTML
 * report, which has to work from a local disk with no network and no server.
 * That is also why the legend is built here rather than imported from the D3
 * file — a JointJS report inlines this engine alone.
 *
 * window.CSDiagramJoint.render(container, graph, options) -> controller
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

  var ICON = 54;              // icon box, matching the D3 view so the two agree
  var NODE_W = ICON + 20;
  var NODE_H = ICON + 34;     // icon plus one line of label
  var FONT = 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif';

  var defined = false;

  /* Shapes are defined once per page. joint.dia.Element.define writes into the
   * joint.shapes namespace, so calling it twice for the same name throws. */
  function defineShapes(joint) {
    if (defined) return;
    defined = true;

    joint.dia.Element.define('csd.Node', {
      size: { width: NODE_W, height: NODE_H },
      attrs: {
        body: {
          width: 'calc(w)', height: 'calc(h)', x: 0, y: 0, rx: 8, ry: 8,
          fill: 'transparent', stroke: 'none', cursor: 'grab'
        },
        image: {
          width: ICON, height: ICON, x: (NODE_W - ICON) / 2, y: 0,
          preserveAspectRatio: 'xMidYMid meet', cursor: 'grab'
        },
        fallback: {
          r: ICON / 2.4, cx: NODE_W / 2, cy: ICON / 2,
          fill: 'rgba(127,127,127,0.25)', strokeOpacity: 0.4, display: 'none'
        },
        label: {
          x: 'calc(w/2)', y: ICON + 16, textAnchor: 'middle',
          textVerticalAnchor: 'middle', fontSize: 12, fontFamily: FONT,
          pointerEvents: 'none'
        }
      }
    }, {
      markup: [
        { tagName: 'rect', selector: 'body' },
        { tagName: 'circle', selector: 'fallback' },
        { tagName: 'image', selector: 'image' },
        { tagName: 'text', selector: 'label' }
      ]
    });

    /* A cluster is a container, not a decoration: nodes are embedded in it, so
     * moving it moves what it holds. */
    joint.dia.Element.define('csd.Cluster', {
      attrs: {
        body: {
          width: 'calc(w)', height: 'calc(h)', x: 0, y: 0, rx: 10, ry: 10,
          strokeWidth: 1, cursor: 'move'
        },
        label: {
          x: 12, y: 18, textAnchor: 'start', textVerticalAnchor: 'middle',
          fontSize: 13, fontWeight: 600, fontFamily: FONT, pointerEvents: 'none'
        }
      }
    }, {
      markup: [
        { tagName: 'rect', selector: 'body' },
        { tagName: 'text', selector: 'label' }
      ]
    });
  }

  function render(container, graph, options) {
    options = options || {};
    var joint = global.joint;
    if (!joint || !graph || !graph.nodes) return null;

    var el = typeof container === 'string' ? document.querySelector(container) : container;
    if (!el) return null;
    el.innerHTML = '';

    defineShapes(joint);

    var theme = graph.theme || 'default';
    var ink = THEME_INK[theme] || '#1f2933';
    var canvas = THEME_CANVAS[theme] || '#ffffff';
    var padding = 24;
    var width = (graph.width || 800) + padding * 2;
    var height = (graph.height || 600) + padding * 2;

    /* The Paper takes ownership of the element it is given, and paper.remove()
     * deletes that element — not just its contents. Handing it the caller's
     * container meant destroy() removed #diagram-canvas from the page, so
     * switching back to D3 afterwards found nothing to draw into. It gets its
     * own child to own instead. */
    var host = document.createElement('div');
    host.className = 'csd-joint-host';
    host.style.width = '100%';
    host.style.height = '100%';
    el.appendChild(host);

    var model = new joint.dia.Graph({}, { cellNamespace: joint.shapes });
    var paper = new joint.dia.Paper({
      el: host,
      model: model,
      width: width,
      height: height,
      gridSize: 1,
      cellViewNamespace: joint.shapes,
      background: { color: canvas === 'transparent' ? 'none' : canvas },
      // The generator decided what sits in which cluster. Dragging must not
      // silently re-parent a node and change the drawing's meaning.
      embeddingMode: false,
      interactive: { linkMove: false, labelMove: false },
      defaultRouter: routerFor(graph),
      defaultConnector: { name: 'rounded', args: { radius: 6 } },
      // Clicking the paper must not deselect-and-swallow; we want blank drag to pan.
      preventDefaultBlankAction: false
    });
    paper.svg.setAttribute('class', 'csd-svg csd-svg--joint');
    paper.svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    paper.svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    paper.svg.style.width = '100%';
    paper.svg.style.height = '100%';
    paper.svg.style.display = 'block';
    paper.svg.style.touchAction = 'none';

    // ---- clusters first, so they sit behind ---------------------------------
    var clusterCells = {};
    (graph.clusters || []).forEach(function (c) {
      var cell = new joint.shapes.csd.Cluster({
        position: { x: c.x + padding, y: c.y + padding },
        size: { width: c.width, height: c.height },
        z: 1,
        attrs: {
          body: {
            fill: c.fill || 'rgba(127,127,127,0.07)',
            stroke: c.stroke || 'rgba(127,127,127,0.35)'
          },
          label: { text: c.label || '', fill: ink }
        }
      });
      cell.addTo(model);
      clusterCells[c.id] = cell;
    });

    // ---- nodes ---------------------------------------------------------------
    var nodeCells = {};
    var nodeById = {};
    graph.nodes.forEach(function (n) {
      nodeById[n.id] = n;
      // graph_export gives a node's CENTRE; JointJS positions by top-left.
      var cell = new joint.shapes.csd.Node({
        id: 'n-' + n.id,
        position: { x: n.x - NODE_W / 2 + padding, y: n.y - ICON / 2 + padding },
        z: 10,
        attrs: {
          image: n.icon ? { href: n.icon, display: 'inline' } : { display: 'none' },
          fallback: n.icon ? { display: 'none' } : { display: 'inline', stroke: ink },
          label: { text: n.label || '', fill: ink },
          body: {
            title: (n.label || '') +
              (n.kindLabel ? ' \u2014 ' + n.kindLabel : '') +
              (n.provider ? ' (' + n.provider + ')' : '')
          }
        }
      });
      cell.addTo(model);
      nodeCells[n.id] = cell;
      var parent = n.cluster && clusterCells[n.cluster];
      if (parent) parent.embed(cell);
    });

    // ---- edges ---------------------------------------------------------------
    var linkCells = [];
    (graph.edges || []).forEach(function (e) {
      if (!nodeCells[e.source] || !nodeCells[e.target]) return;
      var dashed = (e.style || '').indexOf('dash') >= 0;
      var link = new joint.shapes.standard.Link({
        source: { id: nodeCells[e.source].id },
        target: { id: nodeCells[e.target].id },
        z: 5,
        attrs: {
          line: {
            stroke: e.color || ink,
            strokeOpacity: 0.55,
            strokeWidth: 1.6,
            strokeDasharray: dashed ? '6,4' : null,
            targetMarker: {
              type: 'path', d: 'M 10 -5 0 0 10 5 z',
              fill: ink, stroke: 'none', fillOpacity: 0.65
            }
          }
        },
        labels: e.label ? [{
          position: 0.5,
          attrs: {
            text: {
              text: e.label, fontSize: 11, fill: ink, fontFamily: FONT,
              pointerEvents: 'none'
            },
            rect: { fill: canvas === 'transparent' ? '#ffffff' : canvas, stroke: 'none' }
          }
        }] : []
      });
      link.addTo(model);
      link.set('csdSource', e.source);
      link.set('csdTarget', e.target);
      linkCells.push(link);
    });

    // ---- link tools: bend a link by dragging a waypoint ----------------------
    // Shown on hover rather than always, or a busy diagram is unreadable.
    var toolsByLink = {};
    function toolsFor(linkView) {
      var id = linkView.model.id;
      if (!toolsByLink[id]) {
        toolsByLink[id] = new joint.dia.ToolsView({
          tools: [
            new joint.linkTools.Vertices({ snapRadius: 6 }),
            new joint.linkTools.Segments({ snapRadius: 6 })
          ]
        });
      }
      return toolsByLink[id];
    }
    paper.on('link:mouseenter', function (linkView) {
      if (readOnly) return;
      linkView.addTools(toolsFor(linkView));
    });
    paper.on('link:mouseleave', function (linkView) { linkView.removeTools(); });

    // ---- pan on blank drag, zoom on wheel ------------------------------------
    var scale = 1, tx = 0, ty = 0;
    function apply() { paper.scale(scale, scale); paper.translate(tx, ty); }
    function zoomTo(next, cx, cy) {
      next = Math.max(0.2, Math.min(4, next));
      if (next === scale) return;
      if (cx == null) { cx = width / 2; cy = height / 2; }
      // Keep the point under the cursor fixed while the scale changes.
      tx = cx - (cx - tx) * (next / scale);
      ty = cy - (cy - ty) * (next / scale);
      scale = next;
      apply();
    }

    var panning = null;
    paper.on('blank:pointerdown', function (evt, x, y) {
      panning = { x: evt.clientX, y: evt.clientY, tx: tx, ty: ty };
      paper.el.style.cursor = 'grabbing';
    });
    function endPan() { panning = null; paper.el.style.cursor = ''; }
    document.addEventListener('pointermove', function (evt) {
      if (!panning) return;
      tx = panning.tx + (evt.clientX - panning.x);
      ty = panning.ty + (evt.clientY - panning.y);
      apply();
    });
    document.addEventListener('pointerup', endPan);
    paper.el.addEventListener('wheel', function (evt) {
      evt.preventDefault();
      var r = paper.el.getBoundingClientRect();
      zoomTo(scale * (evt.deltaY < 0 ? 1.1 : 1 / 1.1),
             evt.clientX - r.left, evt.clientY - r.top);
    }, { passive: false });

    var moved = false;
    model.on('change:position', function (cell, _pos, opt) {
      if (opt && opt.csdProgrammatic) return;
      moved = true;
    });
    model.on('change:vertices', function (_l, _v, opt) {
      if (opt && opt.csdProgrammatic) return;
      moved = true;
    });

    var readOnly = !!options.readOnly;
    if (readOnly) paper.setInteractivity(false);

    // ---- legend filtering ----------------------------------------------------
    function highlight(kind) {
      graph.nodes.forEach(function (n) {
        var v = nodeCells[n.id] && paper.findViewByModel(nodeCells[n.id]);
        if (v) v.el.style.opacity = (!kind || n.kind === kind) ? 1 : 0.15;
      });
      (graph.clusters || []).forEach(function (c) {
        var v = clusterCells[c.id] && paper.findViewByModel(clusterCells[c.id]);
        if (v) v.el.style.opacity = kind ? 0.35 : 1;
      });
      linkCells.forEach(function (l) {
        var v = paper.findViewByModel(l);
        if (!v) return;
        if (!kind) { v.el.style.opacity = 1; return; }
        var s = nodeById[l.get('csdSource')], t = nodeById[l.get('csdTarget')];
        v.el.style.opacity = ((s && s.kind === kind) || (t && t.kind === kind)) ? 1 : 0.1;
      });
    }

    // ---- adding an artifact --------------------------------------------------
    var added = 0;
    function addArtifact(text, at) {
      var cell = new joint.shapes.csd.Node({
        position: at || { x: padding + 20, y: padding + 20 + (added++ % 6) * 24 },
        z: 20,
        attrs: {
          image: { display: 'none' },
          fallback: { display: 'inline', stroke: ink, fill: 'rgba(15,117,188,0.22)' },
          label: { text: text || 'Note', fill: ink },
          body: { title: 'Added artifact' }
        }
      });
      cell.addTo(model);
      moved = true;
      return cell;
    }

    var original = graph.nodes.map(function (n) {
      var c = nodeCells[n.id];
      return { cell: c, x: c.position().x, y: c.position().y };
    });
    var originalClusters = (graph.clusters || []).map(function (c) {
      var cell = clusterCells[c.id];
      return { cell: cell, x: cell.position().x, y: cell.position().y };
    });

    var controller = {
      graph: graph,
      engine: 'joint',
      paper: paper,
      model: model,
      highlight: highlight,
      addArtifact: addArtifact,
      reset: function () {
        // Clusters first: moving a container drags what it holds, so restoring a
        // node before its cluster would just have the cluster shove it again.
        originalClusters.forEach(function (o) {
          o.cell.position(o.x, o.y, { deep: false, csdProgrammatic: true });
        });
        original.forEach(function (o) {
          o.cell.position(o.x, o.y, { csdProgrammatic: true });
        });
        linkCells.forEach(function (l) { l.vertices([], { csdProgrammatic: true }); });
        moved = false;
        scale = 1; tx = 0; ty = 0; apply();
      },
      zoomBy: function (k) { zoomTo(scale * k); },
      fit: function () { scale = 1; tx = 0; ty = 0; apply(); },
      wasMoved: function () { return moved; },
      svgElement: function () { return paper.svg; },
      toSVGString: function () {
        var clone = paper.svg.cloneNode(true);
        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
        // Editing chrome is not drawing. This has to catch the tools LAYER as
        // well as the handles: the paper always creates <g class=
        // "joint-tools-layer">, so a class selector for the handles alone left
        // an empty group in every exported file.
        Array.prototype.slice.call(
          clone.querySelectorAll('[class*="joint-tool"]')
        ).forEach(function (n) { if (n.parentNode) n.parentNode.removeChild(n); });
        return '<?xml version="1.0" encoding="UTF-8"?>\n' +
          new XMLSerializer().serializeToString(clone);
      },
      destroy: function () {
        document.removeEventListener('pointerup', endPan);
        paper.remove();              // removes `host`, not the caller's element
        if (host.parentNode) host.parentNode.removeChild(host);
      }
    };

    if (options.legend) buildLegend(options.legend, graph, controller, ink);
    return controller;
  }

  /* manhattan routes around the boxes, which is the point of this engine — but
   * it is a pathfinder per link, so on a big drawing it is the slow part. Past a
   * threshold the orthogonal look is kept without the search. */
  function routerFor(graph) {
    var n = (graph.nodes || []).length;
    var e = (graph.edges || []).length;
    if (n > 60 || e > 90) return { name: 'orthogonal' };
    return {
      name: 'manhattan',
      args: {
        padding: 14,
        step: 10,
        maximumLoops: 1500,
        fallbackRouter: { name: 'orthogonal' }
      }
    };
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

  global.CSDiagramJoint = { render: render, escapeHtml: escapeHtml, engine: 'joint' };

  /* A JointJS-only report inlines this file and nothing else, and its page still
   * calls window.CSDiagram.render. Stand in only when the D3 engine is absent. */
  if (!global.CSDiagram) global.CSDiagram = global.CSDiagramJoint;
})(typeof window !== 'undefined' ? window : this);
