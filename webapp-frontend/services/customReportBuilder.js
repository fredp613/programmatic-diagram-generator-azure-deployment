// services/customReportBuilder.js - render a document the user assembled.
//
// A custom report is an ordered list of blocks. This turns that list into the
// same kind of standalone HTML the generated reports produce: one file, no
// network, D3 and the chart and diagram renderers inlined, fonts embedded.
//
// Every block type is rendered here and NOWHERE else. The builder's live
// preview loads this same output in an iframe rather than reimplementing the
// blocks in the browser, so what the user arranges is what they download.
const { escapeHtml } = require('./reportBuilder');
const fs = require('fs');
const path = require('path');

const PUBLIC = path.join(__dirname, '..', 'public');

function readAsset(rel) {
  try { return fs.readFileSync(path.join(PUBLIC, rel), 'utf8'); } catch (e) { return ''; }
}
function readAssetBase64(rel) {
  try { return fs.readFileSync(path.join(PUBLIC, rel)).toString('base64'); } catch (e) { return ''; }
}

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
  embedFont('jetbrains-mono-latin.woff2', 'JetBrains Mono', '400 500')
].join('\n');

const TOKENS_CSS  = readAsset('css/aegis-tokens.css').replace(/@import[^;]+;/g, '');
const CHART_CSS   = readAsset('css/chart-view.css');
// Renderer sources are chosen per report by diagramEngines, from the diagrams
// the blocks actually reference — a report of D3 diagrams must not carry
// JointJS, and a report with no diagram block carries neither.
const ENGINES    = require('./diagramEngines');
const CHART_JS    = readAsset('js/chart-view.js');


/* ------------------------------------------------------------- blocks --- */

// Plain text with blank-line paragraphs. Never innerHTML from user text: the
// escape happens here, once, for every block type.
function paragraphs(text) {
  return String(text == null ? '' : text)
    .split(/\n{2,}/)
    .map(p => p.trim())
    .filter(Boolean)
    .map(p => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

function slug(text, n) {
  return 'b' + n + '-' + String(text || 'section').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
}

// Which blocks are numbered sections and therefore appear in the contents.
function isSection(block) {
  return block.type === 'heading' && (block.level || 1) === 1;
}

function tocEntries(blocks) {
  const out = [];
  let n = 0;
  blocks.forEach((b, i) => {
    if (isSection(b)) { n++; out.push({ n, id: slug(b.text, i), text: b.text || `Section ${n}` }); }
    else if (b.type === 'heading') {
      out.push({ n: null, id: slug(b.text, i), text: b.text || 'Subsection', sub: true });
    }
  });
  return out;
}

function renderCover(b) {
  return `
<header class="cover">
  ${b.eyebrow ? `<div class="cover-kicker">${escapeHtml(b.eyebrow)}</div>` : ''}
  <h1 class="cover-title">${escapeHtml(b.title || 'Untitled report')}</h1>
  ${b.subtitle ? `<p class="cover-sub">${escapeHtml(b.subtitle)}</p>` : ''}
  <dl class="cover-meta">
    ${b.client ? `<div><dt>Prepared for</dt><dd>${escapeHtml(b.client)}</dd></div>` : ''}
    ${b.author ? `<div><dt>Prepared by</dt><dd>${escapeHtml(b.author)}</dd></div>` : ''}
    ${b.date   ? `<div><dt>Date</dt><dd>${escapeHtml(b.date)}</dd></div>` : ''}
    ${b.version ? `<div><dt>Version</dt><dd>${escapeHtml(b.version)}</dd></div>` : ''}
  </dl>
</header>`;
}

function renderToc(b, entries) {
  if (!entries.length) {
    return `<nav class="toc"><h2>${escapeHtml(b.title || 'Contents')}</h2>
      <p class="muted">Add a heading and it will be listed here.</p></nav>`;
  }
  return `
<nav class="toc">
  <h2>${escapeHtml(b.title || 'Contents')}</h2>
  <ol class="toc-list">
    ${entries.map(e => `<li class="${e.sub ? 'toc-sub' : ''}">
      <a href="#${e.id}">${e.n ? `<span class="toc-num">${e.n}</span>` : ''}${escapeHtml(e.text)}</a>
    </li>`).join('')}
  </ol>
</nav>`;
}

function renderHeading(b, i, num) {
  const id = slug(b.text, i);
  if ((b.level || 1) === 1) {
    return `<section id="${id}" class="chapter">
      <h2 class="section-h"><span class="section-num">${num}</span>${escapeHtml(b.text || '')}</h2>`;
  }
  return `<h3 id="${id}" class="sub-h">${escapeHtml(b.text || '')}</h3>`;
}

function renderText(b) {
  return `<div class="prose">${paragraphs(b.body)}</div>`;
}

function renderCallout(b) {
  const tone = ['info', 'good', 'warn', 'bad'].includes(b.tone) ? b.tone : 'info';
  return `<aside class="callout callout-${tone}">
    ${b.title ? `<h4>${escapeHtml(b.title)}</h4>` : ''}
    ${paragraphs(b.body)}
  </aside>`;
}

function renderImage(b, n) {
  if (!b.dataUri) return '';
  // Only ever an image data URI. A src taken from user input is otherwise a
  // way to make the document fetch something when it is opened.
  if (!/^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(b.dataUri)) {
    return `<p class="muted">An image here could not be shown.</p>`;
  }
  const w = Number(b.width) > 0 ? Math.min(100, Number(b.width)) : 100;
  return `<figure class="fig">
    <img src="${b.dataUri}" alt="${escapeHtml(b.alt || b.caption || 'Figure')}" style="width:${w}%">
    ${b.caption ? `<figcaption>Figure ${n} &mdash; ${escapeHtml(b.caption)}</figcaption>` : ''}
  </figure>`;
}

function renderDiagram(b, n, resolved) {
  const d = resolved.diagrams[b.diagramId];
  if (!d) {
    return `<p class="muted">A diagram was placed here but is no longer available.</p>`;
  }
  if (b.mode === 'image' || !d.graph) {
    return `<figure class="fig">
      <img src="data:image/png;base64,${d.imageData}" alt="${escapeHtml(d.title)}">
      <figcaption>Figure ${n} &mdash; ${escapeHtml(b.caption || d.title)}</figcaption>
    </figure>`;
  }
  const id = 'dgm-' + n;
  return `<figure class="fig figure-block">
    <div class="figure-grid">
      <div id="${id}" class="dgm-canvas"></div>
      <aside class="figure-legend"><h4>Legend</h4><div id="${id}-legend"></div></aside>
    </div>
    <figcaption>Figure ${n} &mdash; ${escapeHtml(b.caption || d.title)}</figcaption>
    <script type="application/json" class="dgm-data" data-target="${id}">${
      JSON.stringify(d.graph).replace(/</g, '\\u003c')}</script>
  </figure>`;
}

/* How a value reads in a document, which is not how it reads in JSON.
 *
 * A boolean column prints Yes/No, not true/false - a reader of a build book
 * is not reading a data structure. A number gets thousands separators, so
 * 1430 and 14300 are told apart at a glance in a right-aligned column. A
 * number is NOT reformatted if it has more than four decimals, because that
 * is a coordinate or an id, not a quantity. */
function cellText(value, kind) {
  if (value == null || value === '') return '';
  // Keyed off the VALUE, not only the declared kind: a column holding both
  // TRUE and 0 is typed text, and without this the word "true" would reach
  // the page in a document that elsewhere says Yes.
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (kind === 'boolean') {
    if (value === 'true') return 'Yes';
    if (value === 'false') return 'No';
    return String(value);
  }
  if (typeof value === 'number' && Number.isFinite(value) && kind !== 'text') {
    const decimals = (String(value).split('.')[1] || '').length;
    if (decimals > 4) return String(value);
    return value.toLocaleString('en-CA', {
      minimumFractionDigits: decimals, maximumFractionDigits: decimals
    });
  }
  return String(value);
}

function renderTable(b, n, resolved) {
  const ds = resolved.datasets[b.datasetId];
  if (!ds) return `<p class="muted">A table was placed here but its data is no longer available.</p>`;
  const names = ds.columns.map(c => c.name);
  const picked = (b.columns && b.columns.length)
    ? b.columns.filter(c => names.includes(c)) : names;
  const idx = picked.map(c => names.indexOf(c));
  const limit = Math.min(Number(b.maxRows) || 50, ds.rows.length);
  const kinds = picked.map(c => (ds.columns[names.indexOf(c)] || {}).kind);

  const body = ds.rows.slice(0, limit).map(r => `<tr>${
    idx.map((ci, k) => {
      const num = kinds[k] === 'number';
      return `<td class="${num ? 'num' : ''}">${escapeHtml(cellText(r[ci], kinds[k]))}</td>`;
    }).join('')}</tr>`).join('');

  const more = ds.rows.length > limit
    ? `<p class="table-note">Showing ${limit} of ${ds.rows.length} rows.</p>` : '';

  return `<figure class="fig">
    <table class="data-table">
      <thead><tr>${picked.map((c, k) =>
        `<th scope="col" class="${kinds[k] === 'number' ? 'num' : ''}">${escapeHtml(c)}</th>`).join('')}</tr></thead>
      <tbody>${body}</tbody>
    </table>
    ${more}
    ${b.caption ? `<figcaption>Table ${n} &mdash; ${escapeHtml(b.caption)}</figcaption>` : ''}
  </figure>`;
}

function renderChart(b, n, resolved) {
  const ds = resolved.datasets[b.datasetId];
  if (!ds) return `<p class="muted">A chart was placed here but its data is no longer available.</p>`;
  const id = 'cht-' + n;
  const spec = {
    type: b.chartType || 'bar',
    labelColumn: b.labelColumn,
    valueColumns: b.valueColumns || [],
    maxRows: Number(b.maxRows) || 60,
    height: Number(b.height) || 320
  };
  return `<figure class="fig">
    ${b.title ? `<h4 class="chart-title">${escapeHtml(b.title)}</h4>` : ''}
    <div id="${id}" class="cht-canvas"></div>
    ${b.caption ? `<figcaption>Figure ${n} &mdash; ${escapeHtml(b.caption)}</figcaption>` : ''}
    <script type="application/json" class="cht-data" data-target="${id}">${
      JSON.stringify({ dataset: ds, config: spec }).replace(/</g, '\\u003c')}</script>
  </figure>`;
}

/* -------------------------------------------------------------- build --- */

function renderBlocks(blocks, resolved) {
  const entries = tocEntries(blocks);
  const out = [];
  let open = false;        // a level-1 heading opens a <section> we must close
  let sectionNum = 0;
  // Figures and tables are numbered in separate sequences, as they are in
  // every document convention: sharing one counter made the first table
  // "Table 2" because a chart had already taken 1.
  let figure = 0;
  let table = 0;

  blocks.forEach((b, i) => {
    switch (b.type) {
      case 'cover':
        if (open) { out.push('</section>'); open = false; }
        out.push(renderCover(b));
        break;
      case 'toc':
        if (open) { out.push('</section>'); open = false; }
        out.push(renderToc(b, entries));
        break;
      case 'heading':
        if (isSection(b)) {
          if (open) out.push('</section>');
          sectionNum++;
          out.push(renderHeading(b, i, sectionNum));
          open = true;
        } else {
          out.push(renderHeading(b, i, null));
        }
        break;
      case 'text':      out.push(renderText(b)); break;
      case 'callout':   out.push(renderCallout(b)); break;
      case 'image':     out.push(renderImage(b, ++figure)); break;
      case 'diagram':   out.push(renderDiagram(b, ++figure, resolved)); break;
      case 'chart':     out.push(renderChart(b, ++figure, resolved)); break;
      case 'table':     out.push(renderTable(b, ++table, resolved)); break;
      case 'pagebreak': out.push('<div class="page-break"></div>'); break;
      default: break;                              // an unknown block renders nothing
    }
  });
  if (open) out.push('</section>');
  return out.join('\n');
}

const PAGE_CSS = `
*{box-sizing:border-box}
body{margin:0;background:var(--ag-bg);color:var(--ag-paper-ink);
  font-family:var(--ag-sans);font-size:15px;line-height:1.65}
.doc{max-width:860px;margin:0 auto;padding:40px 28px 80px;background:var(--ag-paper)}
h1,h2,h3,h4{font-family:var(--ag-display);line-height:1.2;margin:0 0 .5em;color:var(--ag-paper-ink)}
p{margin:0 0 1em}
a{color:var(--ag-brand-text)}
.muted{color:var(--ag-paper-mute);font-style:italic}

.cover{padding:48px 0 40px;border-bottom:3px solid var(--ag-brand);margin-bottom:36px}
.cover-kicker{font-family:var(--ag-display);text-transform:uppercase;letter-spacing:.14em;
  font-size:12px;font-weight:700;color:var(--ag-brand-text);margin-bottom:14px}
.cover-title{font-size:40px;letter-spacing:-.02em;margin:0 0 .25em}
.cover-sub{font-size:19px;color:var(--ag-paper-mute);margin:0 0 28px}
.cover-meta{display:flex;flex-wrap:wrap;gap:26px;margin:0}
.cover-meta dt{font-size:11px;text-transform:uppercase;letter-spacing:.08em;
  color:var(--ag-paper-mute);font-weight:650;margin-bottom:3px}
.cover-meta dd{margin:0;font-weight:600}

.toc{border:1px solid var(--ag-paper-rule);border-radius:var(--ag-r-lg);
  padding:24px 28px;margin:0 0 36px;background:var(--ag-surface-2)}
.toc h2{font-size:15px;text-transform:uppercase;letter-spacing:.08em;margin:0 0 14px}
.toc-list{list-style:none;margin:0;padding:0}
.toc-list li{margin:0 0 7px}
.toc-list a{text-decoration:none;color:var(--ag-paper-ink)}
.toc-list a:hover{color:var(--ag-brand-text);text-decoration:underline}
.toc-sub{padding-left:26px;font-size:14px;color:var(--ag-paper-mute)}
.toc-num{display:inline-block;min-width:24px;font-family:var(--ag-display);
  font-weight:700;color:var(--ag-brand-text)}

.chapter{margin:0 0 40px}
.section-h{font-size:25px;margin:34px 0 16px;padding-bottom:10px;
  border-bottom:1px solid var(--ag-paper-rule)}
.section-num{display:inline-block;min-width:34px;color:var(--ag-brand-text)}
.sub-h{font-size:17px;margin:26px 0 10px}
.prose{margin:0 0 4px}

.callout{border-left:3px solid var(--ag-info);background:var(--ag-info-soft);
  border-radius:0 var(--ag-r) var(--ag-r) 0;padding:14px 18px;margin:0 0 20px}
.callout h4{font-size:14px;margin:0 0 6px}
.callout p:last-child{margin-bottom:0}
.callout-good{border-left-color:var(--ag-good);background:var(--ag-good-soft)}
.callout-warn{border-left-color:var(--ag-warn);background:var(--ag-warn-soft)}
.callout-bad{border-left-color:var(--ag-bad);background:var(--ag-bad-soft)}

.fig{margin:0 0 28px}
.fig img{max-width:100%;height:auto;border:1px solid var(--ag-paper-rule);
  border-radius:var(--ag-r);display:block}
figcaption{font-size:13px;color:var(--ag-paper-mute);margin-top:9px;font-style:italic}
.chart-title{font-size:15px;margin:0 0 10px}
.figure-grid{display:grid;grid-template-columns:1fr 190px;gap:18px;
  border:1px solid var(--ag-paper-rule);border-radius:var(--ag-r-lg);padding:14px;
  background:var(--ag-surface-2)}
.dgm-canvas{min-height:300px}
.figure-legend h4{font-size:11px;text-transform:uppercase;letter-spacing:.07em;
  color:var(--ag-paper-mute);margin:0 0 8px}

.data-table{width:100%;border-collapse:collapse;font-size:13.5px}
.data-table th,.data-table td{border-bottom:1px solid var(--ag-paper-rule);
  padding:7px 10px;text-align:left}
.data-table thead th{font-size:11px;text-transform:uppercase;letter-spacing:.06em;
  color:var(--ag-paper-mute);font-weight:650;border-bottom:1px solid var(--ag-line-strong)}
.data-table .num{text-align:right;font-variant-numeric:tabular-nums}
.data-table tbody tr:nth-child(even){background:var(--ag-surface-2)}
.table-note{font-size:12px;color:var(--ag-paper-mute);margin:8px 0 0}

.page-break{height:0}
@media print{
  body{background:#fff}
  .doc{max-width:none;padding:0}
  @page{margin:16mm 14mm}
  .page-break{page-break-after:always}
  .cover{page-break-after:always;padding-top:0}
  .toc{page-break-after:always;border:0;background:none;padding-left:0}
  .chapter{page-break-inside:auto}
  .fig{page-break-inside:avoid}
  .data-table{page-break-inside:auto}
  .data-table tr{page-break-inside:avoid}
}`;

/* Every graph a diagram block actually resolved to. A block naming a diagram
 * the owner cannot see resolves to nothing and contributes no engine. */
function graphsIn(blocks, resolved) {
  return blocks
    .filter(b => b && b.type === 'diagram' && b.mode !== 'image')
    .map(b => resolved.diagrams[b.diagramId])
    .filter(d => d && d.graph)
    .map(d => d.graph);
}

function buildCustomReport(opts) {
  const blocks = Array.isArray(opts.blocks) ? opts.blocks : [];
  const resolved = { diagrams: opts.diagrams || {}, datasets: opts.datasets || {} };
  const body = renderBlocks(blocks, resolved);
  const cover = blocks.find(b => b.type === 'cover');
  const title = (cover && cover.title) || opts.title || 'Report';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${FONTS_CSS}</style>
<style>${TOKENS_CSS}</style>
<style>${CHART_CSS}</style>
<style>${PAGE_CSS}</style>
</head>
<body>
<main class="doc">
${body}
</main>
${ENGINES.scriptsFor(graphsIn(blocks, resolved))}
<script>${CHART_JS}</script>
<script>
(function () {
  // Each figure carries its own data next to it, so nothing here depends on a
  // global the builder happened to define.
  document.querySelectorAll('script.cht-data').forEach(function (tag) {
    try {
      var payload = JSON.parse(tag.textContent);
      var spec = window.CSChart.fromDataset(payload.dataset, payload.config);
      spec.type = payload.config.chartType || payload.config.type || spec.type;
      spec.height = payload.config.height;
      spec.labelName = payload.config.labelColumn;
      window.CSChart.render('#' + tag.dataset.target, spec);
    } catch (e) { /* one broken figure must not stop the rest */ }
  });
  document.querySelectorAll('script.dgm-data').forEach(function (tag) {
    try {
      var graph = JSON.parse(tag.textContent);
      window.CSDiagram.render('#' + tag.dataset.target, graph,
                              { legend: '#' + tag.dataset.target + '-legend' });
    } catch (e) {}
  });
})();
</script>
</body>
</html>`;
}

module.exports = { buildCustomReport, renderBlocks, tocEntries, paragraphs, cellText };
