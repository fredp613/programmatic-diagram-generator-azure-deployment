/* Which renderer source a standalone report has to carry.
 *
 * A report is one file that must open from a disk with no network, so every
 * engine it uses is inlined. Inlining BOTH would add 465 KB of JointJS to every
 * D3 report that will never call it, so the report carries only the engines its
 * own diagrams were drawn with:
 *
 *   d3     d3.min.js (274 KB) + diagram-view.js
 *   joint  joint.min.js (465 KB) + diagram-view-joint.js
 *
 * diagram-view-joint.js installs itself as window.CSDiagram when the D3 engine
 * is absent, so a JointJS-only report still works through the same call the
 * page makes. When both are present the D3 file's dispatcher routes per graph.
 */
const fs = require('fs');
const path = require('path');

const PUBLIC = path.join(__dirname, '..', 'public');
const read = (rel) => {
  try { return fs.readFileSync(path.join(PUBLIC, rel), 'utf8'); }
  catch (e) { return ''; }
};

const SOURCES = {
  d3: () => read('vendor/d3.min.js') + '\n' + read('js/diagram-view.js'),
  joint: () => read('vendor/joint/joint.min.js') + '\n' + read('js/diagram-view-joint.js')
};

const cache = {};
function sourceFor(engine) {
  if (!(engine in cache)) cache[engine] = (SOURCES[engine] || SOURCES.d3)();
  return cache[engine];
}

/** The engine one graph asks for; anything unrecognised falls back to d3. */
function engineOf(graph) {
  return graph && graph.renderer === 'joint' ? 'joint' : 'd3';
}

/**
 * Script tags for every engine the given graphs need, in a fixed order so the
 * D3 dispatcher is defined before a graph can ask it for JointJS.
 * @param {Array} graphs  graphs (nulls and non-objects ignored)
 */
function scriptsFor(graphs) {
  const list = (Array.isArray(graphs) ? graphs : [graphs]).filter(Boolean);
  const want = new Set(list.map(engineOf));
  if (!want.size) return '';
  const ordered = ['d3', 'joint'].filter((e) => want.has(e));
  return ordered.map((e) => `<script>${sourceFor(e)}</script>`).join('\n');
}

module.exports = { engineOf, scriptsFor, sourceFor };
