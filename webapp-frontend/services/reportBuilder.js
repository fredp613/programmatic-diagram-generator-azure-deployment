/* Builds the standalone HTML report.
 *
 * The output is ONE file with nothing fetched at runtime: D3, the diagram
 * renderer, the graph and every service icon are inlined. A report mailed to
 * someone, dropped on a share or opened from a USB stick behaves the same as
 * one served from here — which is the point of a report, as opposed to a link.
 *
 * It is also the PDF path: @media print turns the interactive page into a
 * paginated document, so the browser's own "Save as PDF" produces the report
 * without a headless browser on the server.
 */

const fs = require('fs');
const path = require('path');

const PUBLIC = path.join(__dirname, '..', 'public');

// Read once at require time: these are shipped assets, not user content.
function readAsset(rel) {
  try {
    return fs.readFileSync(path.join(PUBLIC, rel), 'utf8');
  } catch (err) {
    return '';
  }
}

function readAssetBase64(rel) {
  try {
    return fs.readFileSync(path.join(PUBLIC, rel)).toString('base64');
  } catch (err) {
    return '';
  }
}

// The renderer sources are picked per report by diagramEngines: a report
// inlines the engine(s) its own diagrams were drawn with, not both.
const ENGINES = require('./diagramEngines');

/* The brand type, as data: URIs.
 *
 * A generated report has to open from a memory stick with no network, so the
 * stylesheet cannot link /fonts/... and cannot keep the @import that the token
 * file uses in the app. The faces are embedded instead, and the @import is
 * stripped from the inlined tokens - leaving it in would make a document that
 * claims to be self-contained fire a request for a file that is not there.
 *
 * Cost: about 330 KB on a report that is already ~600 KB. Worth it, because a
 * build book is the thing that gets emailed to a client and printed, and
 * system-font fallback is exactly where a document stops looking like yours.
 */
function embedFont(file, family, weight) {
  const b64 = readAssetBase64('fonts/' + file);
  if (!b64) return '';
  return `@font-face{font-family:'${family}';font-style:normal;font-weight:${weight};` +
         `font-display:swap;src:url(data:font/woff2;base64,${b64}) format('woff2')}`;
}

const FONTS_CSS = [
  embedFont('inter-latin.woff2', 'Inter', '400 700'),
  embedFont('inter-latin-ext.woff2', 'Inter', '400 700'),
  embedFont('saira-latin.woff2', 'Saira', '400 700'),
  embedFont('saira-latin-ext.woff2', 'Saira', '400 700'),
  embedFont('jetbrains-mono-latin.woff2', 'JetBrains Mono', '400 500'),
].join('\n');

const TOKENS_CSS = FONTS_CSS + '\n' +
  readAsset('css/aegis-tokens.css').replace(/@import[^;]+;/g, '');

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/* A <script> block ends at the first literal "</script>" anywhere inside it,
 * including inside a JSON string, so that sequence has to be broken up. */
function safeJson(value) {
  return JSON.stringify(value == null ? null : value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function paragraphs(text) {
  if (!text) return '';
  return String(text)
    .split(/\n\s*\n/)
    .map(function (p) { return p.trim(); })
    .filter(Boolean)
    .map(function (p) { return '<p>' + escapeHtml(p).replace(/\n/g, '<br>') + '</p>'; })
    .join('\n');
}

function list(items) {
  if (!items || !items.length) return '';
  return '<ul>' + items.map(function (i) {
    return '<li>' + escapeHtml(i) + '</li>';
  }).join('') + '</ul>';
}

function slug(value, fallback) {
  const s = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || fallback;
}

const REPORT_CSS = `
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{
  margin:0;background:var(--ag-bg);color:var(--ag-text);
  font-family:var(--ag-sans);font-size:15px;line-height:1.65;
  -webkit-font-smoothing:antialiased;
}
.sheet{max-width:1080px;margin:0 auto;padding:0 28px 80px}
h1,h2,h3,h4{font-family:var(--ag-display);line-height:1.2;margin:0 0 .5em}
h1{font-size:2.6rem;letter-spacing:-.02em}
h2{font-size:1.65rem;margin-top:0}
h3{font-size:1.18rem}
h4{font-size:1rem}
p{margin:0 0 1em}
a{color:var(--ag-brand-text)}
code{font-family:var(--ag-mono);font-size:.9em;background:var(--ag-surface-3);
  padding:.1em .35em;border-radius:var(--ag-r-sm)}

/* ---- cover ---- */
.cover{
  min-height:100vh;display:flex;flex-direction:column;justify-content:center;
  padding:72px 28px;max-width:1080px;margin:0 auto;
}
.cover-rule{height:6px;width:120px;border-radius:var(--ag-r-pill);
  background:linear-gradient(90deg,var(--ag-brand) 0%,var(--ag-brand) 55%,var(--ag-brand-line) 100%);
  margin-bottom:36px}
.cover-kicker{font-family:var(--ag-display);text-transform:uppercase;
  letter-spacing:.14em;font-size:.78rem;font-weight:600;color:var(--ag-brand-text);
  margin-bottom:18px}
.cover h1{font-size:3.1rem;margin-bottom:.35em;max-width:18ch}
.cover-sub{font-size:1.2rem;color:var(--ag-muted);max-width:62ch;margin-bottom:48px}
.cover-meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));
  gap:20px;border-top:1px solid var(--ag-line);padding-top:24px;max-width:860px}
.cover-meta dt{font-size:.72rem;text-transform:uppercase;letter-spacing:.1em;
  color:var(--ag-subtle);font-weight:600;margin-bottom:5px}
.cover-meta dd{margin:0;font-size:.95rem;font-weight:500}

/* ---- contents ---- */
.toc{background:var(--ag-card);border:1px solid var(--ag-line);
  border-radius:var(--ag-r-lg);padding:26px 30px;box-shadow:var(--ag-sh);margin-bottom:48px}
.toc h2{font-size:1.1rem;text-transform:uppercase;letter-spacing:.1em;
  color:var(--ag-subtle);margin-bottom:16px}
.toc ol{margin:0;padding-left:1.3em}
.toc > ol > li{margin-bottom:.45em;font-weight:500}
.toc ol ol{padding-left:1.2em;margin-top:.3em;font-weight:400}
.toc ol ol li{font-size:.92rem;color:var(--ag-muted);margin-bottom:.2em}
.toc a{text-decoration:none;color:inherit}
.toc a:hover{color:var(--ag-brand-text);text-decoration:underline}

/* ---- sections ---- */
section{margin-bottom:56px;scroll-margin-top:20px}
.section-num{font-family:var(--ag-display);color:var(--ag-brand-text);
  margin-right:.5em;font-weight:600}
.lede{font-size:1.1rem;color:var(--ag-muted);max-width:70ch}

/* ---- the diagram ---- */
.figure{background:var(--ag-card);border:1px solid var(--ag-line);
  border-radius:var(--ag-r-lg);overflow:hidden;box-shadow:var(--ag-sh)}
.figure-bar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;
  padding:10px 14px;background:var(--ag-plate);border-bottom:1px solid var(--ag-plate-line);
  color:var(--ag-plate-ink)}
.figure-hint{font-size:.82rem;color:var(--ag-plate-ink);opacity:.8;margin-right:auto}
.btn{font:inherit;font-size:.84rem;font-weight:500;padding:5px 12px;cursor:pointer;
  border-radius:var(--ag-r-sm);border:1px solid var(--ag-line-strong);
  background:var(--ag-surface);color:var(--ag-text)}
.btn:hover{border-color:var(--ag-brand);color:var(--ag-brand-text)}
.figure-body{display:grid;grid-template-columns:1fr 240px;min-height:520px}
#diagram-canvas{min-width:0;min-height:520px}
.legend{border-left:1px solid var(--ag-line);padding:14px 12px;overflow:auto;
  background:var(--ag-surface)}
.legend h3{font-size:.72rem;text-transform:uppercase;letter-spacing:.1em;
  color:var(--ag-subtle);margin-bottom:10px;font-family:var(--ag-sans);font-weight:600}
.csd-legend-item{display:flex;align-items:center;gap:9px;width:100%;
  padding:6px 8px;margin-bottom:2px;border:1px solid transparent;background:none;
  border-radius:var(--ag-r-sm);cursor:pointer;text-align:left;font:inherit;
  font-size:.85rem;color:var(--ag-text)}
.csd-legend-item:hover{background:var(--ag-surface-2)}
.csd-legend-item.is-active{border-color:var(--ag-brand);background:var(--ag-brand-soft)}
.csd-legend-item img{flex:none;border-radius:3px}
.csd-legend-dot{width:22px;height:22px;border-radius:50%;background:var(--ag-line-strong);flex:none}
.csd-legend-label{flex:1;min-width:0;overflow-wrap:anywhere}
.csd-legend-count{color:var(--ag-subtle);font-size:.78rem;font-variant-numeric:tabular-nums}
.figcaption{font-size:.85rem;color:var(--ag-muted);margin-top:10px}

/* ---- artifacts ---- */
.artifact{background:var(--ag-card);border:1px solid var(--ag-line);
  border-radius:var(--ag-r-lg);padding:22px 24px;margin-bottom:18px;box-shadow:var(--ag-sh)}
.artifact-head{display:flex;align-items:flex-start;gap:14px;margin-bottom:12px}
.artifact-icon{width:44px;height:44px;flex:none;border-radius:var(--ag-r-sm);
  background:var(--ag-plate);padding:5px;object-fit:contain}
.artifact-title{flex:1;min-width:0}
.artifact-title h3{margin:0 0 3px}
.artifact-role{font-size:.85rem;color:var(--ag-brand-text);font-weight:600}
.tag{display:inline-block;font-size:.7rem;font-weight:600;letter-spacing:.06em;
  text-transform:uppercase;padding:3px 9px;border-radius:var(--ag-r-pill);
  background:var(--ag-brand-soft);color:var(--ag-brand-ink);
  border:1px solid var(--ag-brand-line);white-space:nowrap}
.artifact h4{font-size:.72rem;text-transform:uppercase;letter-spacing:.1em;
  color:var(--ag-subtle);margin:16px 0 6px;font-family:var(--ag-sans);font-weight:600}
.artifact ul{margin:0;padding-left:1.25em}
.artifact li{margin-bottom:.25em}
.note{border-left:3px solid var(--ag-brand-line);background:var(--ag-brand-soft);
  padding:10px 14px;border-radius:0 var(--ag-r-sm) var(--ag-r-sm) 0;
  color:var(--ag-plate-ink);font-size:.92rem;margin-top:12px}
[data-theme="dark"] .note{color:var(--ag-text)}

/* ---- flows & groups ---- */
.card{background:var(--ag-card);border:1px solid var(--ag-line);
  border-radius:var(--ag-r-lg);padding:20px 24px;margin-bottom:16px;box-shadow:var(--ag-sh)}
.card h3{margin-bottom:.4em}
.flow-steps{counter-reset:step;list-style:none;margin:0;padding:0}
.flow-steps li{counter-increment:step;position:relative;padding-left:38px;
  margin-bottom:.6em}
.flow-steps li::before{content:counter(step);position:absolute;left:0;top:1px;
  width:25px;height:25px;border-radius:50%;background:var(--ag-brand);
  color:var(--ag-brand-on);font-size:.78rem;font-weight:700;
  display:flex;align-items:center;justify-content:center;font-family:var(--ag-display)}
.risk-list li{margin-bottom:.5em}

.footer{border-top:1px solid var(--ag-line);padding-top:18px;margin-top:40px;
  font-size:.82rem;color:var(--ag-subtle)}

/* ---- print: turn the page into a document ---- */
@media print {
  :root{--ag-bg:#fff;--ag-card:#fff;--ag-surface:#fff}
  @page{margin:16mm 14mm}
  body{background:#fff;font-size:10.5pt}
  .no-print{display:none !important}
  .cover{min-height:auto;padding:0 0 24pt;page-break-after:always}
  .toc{page-break-after:always;box-shadow:none}
  section{page-break-inside:avoid;margin-bottom:22pt}
  h2{page-break-after:avoid}
  .artifact{page-break-inside:avoid;box-shadow:none;border-color:var(--ag-paper-rule)}
  .card{page-break-inside:avoid;box-shadow:none;border-color:var(--ag-paper-rule)}
  .figure{box-shadow:none;border-color:var(--ag-paper-rule);page-break-inside:avoid}
  .figure-body{grid-template-columns:1fr 200px}
  #diagram-canvas{min-height:400px}
  a{color:inherit;text-decoration:none}
}
`;

/* The per-artifact cards. Shared: a project report renders the same cards in
 * each chapter, and they must look identical in both documents. `prefix` keeps
 * anchors unique when several chapters sit in one file. */
function artifactCards(artifacts, prefix) {
  prefix = prefix || '';
  return (artifacts || []).map(function (a, i) {
    const anchor = prefix + 'artifact-' + slug(a.label, 'item-' + i);
    return [
      '<article class="artifact" id="' + anchor + '">',
      '  <div class="artifact-head">',
      a.icon ? '    <img class="artifact-icon" src="' + escapeHtml(a.icon) + '" alt="">' : '',
      '    <div class="artifact-title">',
      '      <h3>' + escapeHtml(a.label) + '</h3>',
      '      <div class="artifact-role">' + escapeHtml(a.role || '') + '</div>',
      '    </div>',
      a.kindLabel ? '    <span class="tag">' + escapeHtml(a.kindLabel) + '</span>' : '',
      '  </div>',
      paragraphs(a.detail),
      (a.responsibilities && a.responsibilities.length)
        ? '<h4>Responsibilities</h4>' + list(a.responsibilities) : '',
      a.considerations
        ? '<h4>What to watch</h4><div class="note">' + escapeHtml(a.considerations) + '</div>' : '',
      '</article>'
    ].filter(Boolean).join('\n');
  }).join('\n');
}

function groupCards(groups) {
  return (groups || []).map(function (g) {
    return '<div class="card"><h3>' + escapeHtml(g.name || '') + '</h3>' +
      paragraphs(g.purpose) + '</div>';
  }).join('\n');
}

function flowCards(flows) {
  return (flows || []).map(function (f) {
    return '<div class="card"><h3>' + escapeHtml(f.name || '') + '</h3>' +
      '<ol class="flow-steps">' +
      (f.steps || []).map(function (s) { return '<li>' + escapeHtml(s) + '</li>'; }).join('') +
      '</ol></div>';
  }).join('\n');
}

function riskCard(risks) {
  return '<div class="card"><ul class="risk-list">' +
    (risks || []).map(function (r) { return '<li>' + escapeHtml(r) + '</li>'; }).join('') +
    '</ul></div>';
}

/* The interactive figure. `n` makes the element ids unique per chapter. */
function figure(graph, caption, n, refNum) {
  const sfx = n == null ? '' : '-' + n;
  if (!graph) return '<p class="lede">The diagram could not be embedded in this report.</p>';
  return [
    '<div class="figure">',
    '  <div class="figure-bar no-print">',
    '    <span class="figure-hint">Drag any component to rearrange &middot; scroll to zoom &middot; click a legend entry to filter</span>',
    '    <button class="btn" type="button" data-act="in" data-fig="' + (n || 0) + '">Zoom in</button>',
    '    <button class="btn" type="button" data-act="out" data-fig="' + (n || 0) + '">Zoom out</button>',
    '    <button class="btn" type="button" data-act="reset" data-fig="' + (n || 0) + '">Reset layout</button>',
    '    <button class="btn" type="button" data-act="print" data-fig="' + (n || 0) + '">Print / Save as PDF</button>',
    '  </div>',
    '  <div class="figure-body">',
    '    <div id="diagram-canvas' + sfx + '"></div>',
    '    <aside class="legend"><h3>Legend</h3><div id="legend' + sfx + '"></div></aside>',
    '  </div>',
    '</div>',
    '<p class="figcaption">' + escapeHtml(caption) +
      (refNum ? ' Every component is described in section ' + refNum + '.' : '') +
    '</p>'
  ].join('\n');
}

/**
 * Build the complete standalone report document.
 *
 * @param {object} opts
 * @param {object} opts.report   content from describe_diagram.py
 * @param {object} opts.graph    structured graph from graph_export.py
 * @param {object} opts.diagram  the stored diagram record (title, prompt, style, theme)
 * @param {string} opts.author   display name for the cover
 * @returns {string} a complete HTML document
 */
function buildReport(opts) {
  const report = opts.report || {};
  const graph = opts.graph || null;
  const diagram = opts.diagram || {};
  const author = opts.author || '';
  const generatedAt = opts.generatedAt || new Date();

  const title = report.title || diagram.title || 'Architecture Report';
  const subtitle = report.subtitle || '';
  const artifacts = Array.isArray(report.artifacts) ? report.artifacts : [];
  const groups = Array.isArray(report.groups) ? report.groups : [];
  const flows = Array.isArray(report.flows) ? report.flows : [];
  const risks = Array.isArray(report.risks) ? report.risks : [];

  const dateText = new Date(generatedAt).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric'
  });

  // Some report types rename the generic headings - an org chart has "Roles and
  // responsibilities", not an "Artifact reference".
  const titles = report.sectionTitles || {};
  const heading_ = (key, fallback) => titles[key] || fallback;

  // Number the sections once; the contents table and the headings read from
  // the same list, so they cannot drift apart.
  const sections = [];
  sections.push({ id: 'summary', num: 1, title: heading_('summary', 'Executive summary') });
  sections.push({ id: 'diagram', num: 2, title: heading_('diagram', 'The diagram') });
  sections.push({ id: 'narrative', num: 3, title: heading_('narrative', 'What the diagram depicts') });
  let n = 4;
  if (groups.length) sections.push({ id: 'groups', num: n++, title: heading_('groups', 'Zones and groupings') });
  if (flows.length) sections.push({ id: 'flows', num: n++, title: heading_('flows', 'Key flows') });
  sections.push({
    id: 'artifacts', num: n++, title: heading_('artifacts', 'Artifact reference'),
    children: artifacts.map(function (a, i) {
      return { id: 'artifact-' + slug(a.label, 'item-' + i), title: a.label };
    })
  });
  if (risks.length) sections.push({ id: 'risks', num: n++, title: heading_('risks', 'Risks and observations') });

  const byId = {};
  sections.forEach(function (s) { byId[s.id] = s; });
  function heading(id) {
    const s = byId[id];
    return '<span class="section-num">' + s.num + '.</span>' + escapeHtml(s.title);
  }

  const tocHtml = sections.map(function (s) {
    let item = '<li><a href="#' + s.id + '">' + escapeHtml(s.title) + '</a>';
    if (s.children && s.children.length) {
      item += '<ol>' + s.children.map(function (c) {
        return '<li><a href="#' + c.id + '">' + escapeHtml(c.title) + '</a></li>';
      }).join('') + '</ol>';
    }
    return item + '</li>';
  }).join('');

  const artifactsHtml = artifactCards(artifacts, '');
  const groupsHtml = groupCards(groups);
  const flowsHtml = flowCards(flows);

  const diagramSection = graph
    ? figure(graph, 'Figure 1 \u2014 ' + title + '.', null, byId.artifacts.num)
    : (diagram.imageData
        ? '<div class="figure"><img style="width:100%;display:block" alt="' +
          escapeHtml(title) + '" src="data:image/png;base64,' +
          escapeHtml(diagram.imageData) + '"></div>'
        : '<p class="lede">The diagram could not be embedded in this report.</p>');

  return `<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="generator" content="Cloudstrucc Diagram Generator">
<style>${TOKENS_CSS}</style>
<style>${REPORT_CSS}</style>
</head>
<body>

<header class="cover">
  <div class="cover-rule"></div>
  <div class="cover-kicker">${escapeHtml(report.reportTypeTitle || 'Architecture Overview')}</div>
  <h1>${escapeHtml(title)}</h1>
  ${subtitle ? '<p class="cover-sub">' + escapeHtml(subtitle) + '</p>' : ''}
  <dl class="cover-meta">
    <div><dt>Date</dt><dd>${escapeHtml(dateText)}</dd></div>
    ${author ? '<div><dt>Prepared by</dt><dd>' + escapeHtml(author) + '</dd></div>' : ''}
    <div><dt>Components</dt><dd>${artifacts.length}</dd></div>
    ${diagram.style ? '<div><dt>Icon set</dt><dd>' + escapeHtml(diagram.style) + '</dd></div>' : ''}
  </dl>
</header>

<main class="sheet">

  <nav class="toc" aria-label="Contents">
    <h2>Contents</h2>
    <ol>${tocHtml}</ol>
  </nav>

  <section id="summary">
    <h2>${heading('summary')}</h2>
    <div class="lede">${paragraphs(report.executiveSummary) || '<p>No summary was produced.</p>'}</div>
  </section>

  <section id="diagram">
    <h2>${heading('diagram')}</h2>
    ${diagramSection}
  </section>

  <section id="narrative">
    <h2>${heading('narrative')}</h2>
    ${paragraphs(report.narrative) || '<p>No narrative was produced.</p>'}
  </section>

  ${groups.length ? `<section id="groups">
    <h2>${heading('groups')}</h2>
    ${groupsHtml}
  </section>` : ''}

  ${flows.length ? `<section id="flows">
    <h2>${heading('flows')}</h2>
    ${flowsHtml}
  </section>` : ''}

  <section id="artifacts">
    <h2>${heading('artifacts')}</h2>
    <p class="lede">Every component that appears in the diagram, in the order it was drawn.</p>
    ${artifactsHtml || '<p>No components were found in this diagram.</p>'}
  </section>

  ${risks.length ? `<section id="risks">
    <h2>${heading('risks')}</h2>
    ${riskCard(risks)}
  </section>` : ''}

  <footer class="footer">
    Generated from the prompt &ldquo;${escapeHtml(diagram.prompt || '')}&rdquo; on
    ${escapeHtml(dateText)}. This document is self-contained: the diagram above stays
    interactive with no network connection.
  </footer>

</main>

${graph ? `${ENGINES.scriptsFor([graph])}
<script id="graph-data" type="application/json">${safeJson(graph)}</script>
<script>
(function () {
  var graph = JSON.parse(document.getElementById('graph-data').textContent);
  var ctrl = window.CSDiagram.render('#diagram-canvas', graph, { legend: '#legend' });
  if (!ctrl) return;
  document.querySelectorAll('[data-act]').forEach(function (b) {
    b.onclick = function () {
      var a = b.getAttribute('data-act');
      if (a === 'in') ctrl.zoomBy(1.3);
      else if (a === 'out') ctrl.zoomBy(1 / 1.3);
      else if (a === 'reset') ctrl.reset();
      else window.print();
    };
  });
})();
</script>` : ''}

</body>
</html>`;
}

/**
 * Build a report that covers every diagram in a project.
 *
 * The document is a book: an overview that only makes sense across the whole
 * set, then one chapter per diagram carrying that diagram's own live figure
 * and its full write-up.
 *
 * @param {object} opts
 * @param {object} opts.report    project-level content (summary, narrative, risks, chapters)
 * @param {Array}  opts.chapters  [{ title, intro, content, graph }]
 * @param {object} opts.project   the stored Project record
 * @param {string} opts.author    display name for the cover
 * @returns {string} a complete HTML document
 */
function buildProjectReport(opts) {
  const report = opts.report || {};
  const chapters = Array.isArray(opts.chapters) ? opts.chapters : [];
  const project = opts.project || {};
  const author = opts.author || '';
  const generatedAt = opts.generatedAt || new Date();

  const title = report.title || project.name || 'Project Report';
  const subtitle = report.subtitle || project.description || '';
  const risks = Array.isArray(report.risks) ? report.risks : [];

  const dateText = new Date(generatedAt).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric'
  });

  const titles = report.sectionTitles || {};
  const heading_ = (key, fallback) => titles[key] || fallback;

  // Numbered once, read by both the contents table and the headings.
  const sections = [];
  sections.push({ id: 'summary', num: 1, title: heading_('summary', 'Executive summary') });
  sections.push({ id: 'overview', num: 2, title: 'How these diagrams fit together' });
  let n = 3;
  chapters.forEach(function (c, i) {
    sections.push({
      id: 'chapter-' + i,
      num: n++,
      title: c.title || ('Diagram ' + (i + 1)),
      children: ((c.content || {}).artifacts || []).map(function (a, j) {
        return { id: 'c' + i + '-artifact-' + slug(a.label, 'item-' + j), title: a.label };
      })
    });
  });
  if (risks.length) {
    sections.push({
      id: 'cross', num: n++,
      title: heading_('risks', 'Cross-cutting observations')
    });
  }

  const byId = {};
  sections.forEach(function (s) { byId[s.id] = s; });
  function heading(id) {
    const s = byId[id];
    return '<span class="section-num">' + s.num + '.</span>' + escapeHtml(s.title);
  }

  const tocHtml = sections.map(function (s) {
    let item = '<li><a href="#' + s.id + '">' + escapeHtml(s.title) + '</a>';
    if (s.children && s.children.length) {
      item += '<ol>' + s.children.map(function (c) {
        return '<li><a href="#' + c.id + '">' + escapeHtml(c.title) + '</a></li>';
      }).join('') + '</ol>';
    }
    return item + '</li>';
  }).join('');

  const chaptersHtml = chapters.map(function (c, i) {
    const content = c.content || {};
    const groups = Array.isArray(content.groups) ? content.groups : [];
    const flows = Array.isArray(content.flows) ? content.flows : [];
    const artifacts = Array.isArray(content.artifacts) ? content.artifacts : [];
    const cRisks = Array.isArray(content.risks) ? content.risks : [];
    const num = byId['chapter-' + i].num;

    return [
      '<section id="chapter-' + i + '" class="chapter">',
      '  <h2>' + heading('chapter-' + i) + '</h2>',
      c.intro ? '  <div class="lede">' + paragraphs(c.intro) + '</div>' : '',
      '  ' + figure(c.graph,
                    'Figure ' + (i + 1) + ' \u2014 ' + (c.title || '') + '.',
                    i, null),
      content.narrative ? '  <h3>What this diagram depicts</h3>' +
                          paragraphs(content.narrative) : '',
      groups.length ? '  <h3>Zones and groupings</h3>' + groupCards(groups) : '',
      flows.length ? '  <h3>Key flows</h3>' + flowCards(flows) : '',
      artifacts.length
        ? '  <h3>Components in figure ' + (i + 1) + '</h3>' +
          artifactCards(artifacts, 'c' + i + '-')
        : '',
      cRisks.length ? '  <h3>Notes on this diagram</h3>' + riskCard(cRisks) : '',
      '</section>'
    ].filter(Boolean).join('\n');
  }).join('\n');

  // Each chapter gets its own renderer instance; one shared graph payload keeps
  // the file to a single JSON block rather than one script tag per chapter.
  const graphPayload = chapters.map(function (c) { return c.graph || null; });

  return `<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="generator" content="Cloudstrucc Diagram Generator">
<style>${TOKENS_CSS}</style>
<style>${REPORT_CSS}</style>
<style>
  .chapter { border-top: 2px solid var(--ag-brand); padding-top: 1.5rem; }
  .chapter + .chapter { margin-top: 3rem; }
  @media print { .chapter { break-before: page; } }
</style>
</head>
<body>

<header class="cover">
  <div class="cover-rule"></div>
  <div class="cover-kicker">${escapeHtml(report.reportTypeTitle || 'Project Report')}</div>
  <h1>${escapeHtml(title)}</h1>
  ${subtitle ? '<p class="cover-sub">' + escapeHtml(subtitle) + '</p>' : ''}
  <dl class="cover-meta">
    <div><dt>Date</dt><dd>${escapeHtml(dateText)}</dd></div>
    ${project.client ? '<div><dt>Prepared for</dt><dd>' + escapeHtml(project.client) + '</dd></div>' : ''}
    ${author ? '<div><dt>Prepared by</dt><dd>' + escapeHtml(author) + '</dd></div>' : ''}
    <div><dt>Diagrams</dt><dd>${chapters.length}</dd></div>
  </dl>
</header>

<main class="sheet">

  <nav class="toc" aria-label="Contents">
    <h2>Contents</h2>
    <ol>${tocHtml}</ol>
  </nav>

  <section id="summary">
    <h2>${heading('summary')}</h2>
    <div class="lede">${paragraphs(report.executiveSummary) || '<p>No summary was produced.</p>'}</div>
  </section>

  <section id="overview">
    <h2>${heading('overview')}</h2>
    ${paragraphs(report.narrative) || '<p>No overview was produced.</p>'}
  </section>

  ${chaptersHtml}

  ${risks.length ? `<section id="cross">
    <h2>${heading('cross')}</h2>
    <p class="lede">Observations that only become visible across the whole set.</p>
    ${riskCard(risks)}
  </section>` : ''}

  <footer class="footer">
    ${escapeHtml(chapters.length)} diagram${chapters.length === 1 ? '' : 's'} from the
    project &ldquo;${escapeHtml(project.name || '')}&rdquo;, generated on
    ${escapeHtml(dateText)}. This document is self-contained: every diagram above
    stays interactive with no network connection.
  </footer>

</main>

${ENGINES.scriptsFor(graphPayload)}
<script id="graph-data" type="application/json">${safeJson(graphPayload)}</script>
<script>
(function () {
  var graphs = JSON.parse(document.getElementById('graph-data').textContent);
  var ctrls = graphs.map(function (g, i) {
    if (!g) return null;
    return window.CSDiagram.render('#diagram-canvas-' + i, g, { legend: '#legend-' + i });
  });
  document.querySelectorAll('[data-act]').forEach(function (b) {
    b.onclick = function () {
      var ctrl = ctrls[parseInt(b.getAttribute('data-fig'), 10)];
      var a = b.getAttribute('data-act');
      if (a === 'print') return window.print();
      if (!ctrl) return;
      if (a === 'in') ctrl.zoomBy(1.3);
      else if (a === 'out') ctrl.zoomBy(1 / 1.3);
      else if (a === 'reset') ctrl.reset();
    };
  });
})();
</script>

</body>
</html>`;
}

module.exports = { buildReport, buildProjectReport, escapeHtml };
