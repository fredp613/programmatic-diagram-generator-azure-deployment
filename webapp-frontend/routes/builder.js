// routes/builder.js - the custom report builder.
//
// A custom report is a Report with scope 'custom' whose content is
// { blocks: [...] }. It reuses the Report record so that listing, deleting
// and downloading stay in one place rather than growing a parallel set.
//
// Everything here is scoped to req.user._id. A block can name a diagram or a
// dataset by id, so each of those is re-fetched BY OWNER when the document is
// rendered - a block that names someone else's dataset resolves to nothing
// rather than to their data.
const express = require('express');
const router = express.Router();
const { ensureAuthenticated } = require('../middleware/auth');
const Report = require('../models/Report');
const Diagram = require('../models/Diagram');
const Dataset = require('../models/Dataset');
const Project = require('../models/Project');
const sheetReader = require('../services/sheetReader');
const { buildCustomReport } = require('../services/customReportBuilder');
const { buildCustomDocx } = require('../services/docxBuilder');

const MAX_BLOCKS = 300;
const MAX_UPLOAD = 24 * 1024 * 1024;
const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_TEXT = 40000;

const BLOCK_TYPES = new Set([
  'cover', 'toc', 'heading', 'text', 'callout',
  'diagram', 'chart', 'table', 'image', 'pagebreak'
]);
const CHART_TYPES = new Set(['bar', 'stacked-bar', 'line', 'area', 'pie', 'donut']);

function parseJson(value, fallback) {
  if (!value) return fallback;
  try { const v = JSON.parse(value); return v == null ? fallback : v; }
  catch (err) { return fallback; }
}

function clip(value, max) {
  return String(value == null ? '' : value).slice(0, max || 400);
}

/* ------------------------------------------------------------ sanitise --- */

// A block arriving from the browser is shaped here and nowhere else. Unknown
// types and unknown fields are dropped rather than stored, so a stored
// document can only contain what the renderer knows how to draw.
function cleanBlock(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '');
  if (!BLOCK_TYPES.has(type)) return null;
  const id = clip(raw.id || Math.random().toString(36).slice(2), 40);
  const b = { id, type };

  switch (type) {
    case 'cover':
      b.eyebrow = clip(raw.eyebrow, 80);
      b.title = clip(raw.title, 200);
      b.subtitle = clip(raw.subtitle, 300);
      b.client = clip(raw.client, 120);
      b.author = clip(raw.author, 120);
      b.date = clip(raw.date, 60);
      b.version = clip(raw.version, 40);
      break;
    case 'toc':
      b.title = clip(raw.title, 120) || 'Contents';
      break;
    case 'heading':
      b.text = clip(raw.text, 200);
      b.level = Number(raw.level) === 2 ? 2 : 1;
      break;
    case 'text':
      b.body = clip(raw.body, MAX_TEXT);
      break;
    case 'callout':
      b.tone = ['info', 'good', 'warn', 'bad'].includes(raw.tone) ? raw.tone : 'info';
      b.title = clip(raw.title, 160);
      b.body = clip(raw.body, 4000);
      break;
    case 'diagram':
      b.diagramId = clip(raw.diagramId, 64);
      b.caption = clip(raw.caption, 300);
      b.mode = raw.mode === 'image' ? 'image' : 'interactive';
      break;
    case 'chart':
      b.datasetId = clip(raw.datasetId, 64);
      b.chartType = CHART_TYPES.has(raw.chartType) ? raw.chartType : 'bar';
      b.labelColumn = clip(raw.labelColumn, 160);
      b.valueColumns = Array.isArray(raw.valueColumns)
        ? raw.valueColumns.slice(0, 12).map(c => clip(c, 160)) : [];
      b.title = clip(raw.title, 200);
      b.caption = clip(raw.caption, 300);
      b.height = Math.min(900, Math.max(180, Number(raw.height) || 320));
      b.maxRows = Math.min(400, Math.max(1, Number(raw.maxRows) || 60));
      break;
    case 'table':
      b.datasetId = clip(raw.datasetId, 64);
      b.columns = Array.isArray(raw.columns)
        ? raw.columns.slice(0, 40).map(c => clip(c, 160)) : [];
      b.caption = clip(raw.caption, 300);
      b.maxRows = Math.min(500, Math.max(1, Number(raw.maxRows) || 50));
      break;
    case 'image':
      // Only an image data URI is stored. Anything else - including an http
      // URL - would make the finished document fetch something when opened.
      if (typeof raw.dataUri === 'string' &&
          /^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(raw.dataUri) &&
          raw.dataUri.length <= MAX_IMAGE) {
        b.dataUri = raw.dataUri;
      } else {
        b.dataUri = '';
      }
      b.alt = clip(raw.alt, 300);
      b.caption = clip(raw.caption, 300);
      b.width = Math.min(100, Math.max(10, Number(raw.width) || 100));
      break;
    case 'pagebreak':
      break;
    default:
      return null;
  }
  return b;
}

function cleanBlocks(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_BLOCKS).map(cleanBlock).filter(Boolean);
}

/* -------------------------------------------------------------- resolve -- */

// Re-fetch every diagram and dataset a document references, BY OWNER. This is
// the only place the ids in a block become data, and it is why a block that
// names another account's record renders as "no longer available".
async function resolve(blocks, userId) {
  const diagramIds = [...new Set(blocks.filter(b => b.type === 'diagram')
    .map(b => b.diagramId).filter(Boolean))];
  const datasetIds = [...new Set(blocks.filter(b => b.type === 'chart' || b.type === 'table')
    .map(b => b.datasetId).filter(Boolean))];

  const diagrams = {};
  for (const id of diagramIds) {
    const d = await Diagram.findOne({ _id: id, user: userId });
    if (!d || d.status !== 'completed') continue;
    diagrams[id] = {
      title: d.title,
      imageData: d.imageData,
      graph: parseJson(d.graphData, null)
    };
  }

  const datasets = {};
  for (const id of datasetIds) {
    const ds = await Dataset.findOne({ _id: id, user: userId });
    if (!ds) continue;
    datasets[id] = {
      name: ds.name,
      columns: parseJson(ds.columns, []),
      rows: parseJson(ds.rows, [])
    };
  }
  return { diagrams, datasets };
}

async function loadOwned(req) {
  const report = await Report.findOne({ _id: req.params.id, user: req.user._id });
  if (!report || report.scope !== 'custom') return null;
  return report;
}

function safeFilename(title, ext) {
  const base = String(title || 'report').replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-|-$/g, '').slice(0, 60).toLowerCase() || 'report';
  return `${base}.${ext}`;
}

/* --------------------------------------------------------------- pages --- */

router.get('/', ensureAuthenticated, async (req, res) => {
  const reports = await Report.find({ user: req.user._id, scope: 'custom' })
    .sort({ updatedAt: -1 });
  const datasets = await Dataset.find({ user: req.user._id }).sort({ createdAt: -1 });
  res.render('builder-list', {
    title: `${req.t('builder.title')} - ${req.t('nav.brand')}`,
    layout: 'main',
    // The page's own script needs the one string it shows on a validation
    // failure. An island, not {{t}} in the script: Handlebars escapes the
    // apostrophe French puts in nearly every phrase.
    builderStrings: { needName: req.t('builder.needName') },
    user: req.user,
    reports: reports.map(r => ({
      id: r._id, title: r.title,
      blocks: (parseJson(r.content, { blocks: [] }).blocks || []).length,
      updatedAt: r.updatedAt
    })),
    datasets: datasets.map(d => ({
      id: d._id, name: d.name, rowCount: d.rowCount,
      columns: parseJson(d.columns, []).length, source: d.source
    }))
  });
});

router.post('/', ensureAuthenticated, async (req, res) => {
  const title = clip(req.body.title, 200).trim();
  if (!title) return res.status(400).json({ error: 'Give the report a name.' });

  // A new document starts with a cover and a contents page, because an empty
  // canvas is the hardest place to begin.
  const blocks = cleanBlocks([
    { type: 'cover', title, eyebrow: clip(req.body.eyebrow, 80),
      author: req.user.name, date: new Date().toLocaleDateString('en-CA') },
    { type: 'toc', title: 'Contents' },
    { type: 'heading', level: 1, text: 'Introduction' },
    { type: 'text', body: 'Replace this with your opening paragraph, or ask the assistant to draft it.' }
  ]);

  const report = await Report.create({
    user: req.user._id,
    scope: 'custom',
    title,
    reportType: 'custom',
    status: 'completed',
    content: JSON.stringify({ blocks }),
    createdAt: new Date(),
    updatedAt: new Date()
  });
  res.json({ success: true, id: report._id });
});

router.get('/:id', ensureAuthenticated, async (req, res) => {
  const report = await loadOwned(req);
  if (!report) return res.status(404).render('error', { title: req.t('errors.notFoundTitle'), layout: 'main',
    message: 'That report does not exist.' });

  const blocks = parseJson(report.content, { blocks: [] }).blocks || [];
  const diagrams = await Diagram.find({ user: req.user._id, status: 'completed' })
    .sort({ createdAt: -1 });
  const datasets = await Dataset.find({ user: req.user._id }).sort({ createdAt: -1 });

  res.render('report-builder', {
    title: `${report.title} - builder`,
    layout: 'main',
    user: req.user,
    report: { id: report._id, title: report.title },
    blocksJson: JSON.stringify(blocks),
    diagramsJson: JSON.stringify(diagrams.map(d => ({
      id: d._id, title: d.title, hasGraph: !!d.graphData
    }))),
    datasetsJson: JSON.stringify(datasets.map(d => ({
      id: d._id, name: d.name, rowCount: d.rowCount,
      columns: parseJson(d.columns, [])
    })))
  });
});

router.put('/:id', ensureAuthenticated, async (req, res) => {
  const report = await loadOwned(req);
  if (!report) return res.status(404).json({ error: 'Not found' });

  const blocks = cleanBlocks(req.body.blocks);
  const cover = blocks.find(b => b.type === 'cover');
  const update = {
    content: JSON.stringify({ blocks }),
    updatedAt: new Date()
  };
  if (req.body.title) update.title = clip(req.body.title, 200);
  else if (cover && cover.title) update.title = cover.title;

  await Report.findByIdAndUpdate(report._id, update);
  res.json({ success: true, blocks: blocks.length });
});

router.delete('/:id', ensureAuthenticated, async (req, res) => {
  const report = await loadOwned(req);
  if (!report) return res.status(404).json({ error: 'Not found' });
  await Report.findByIdAndDelete(report._id);
  res.json({ success: true });
});

/* ------------------------------------------------------------- render ---- */

async function renderDocument(req, report) {
  const blocks = parseJson(report.content, { blocks: [] }).blocks || [];
  const resolved = await resolve(blocks, req.user._id);
  return buildCustomReport({
    title: report.title,
    blocks,
    diagrams: resolved.diagrams,
    datasets: resolved.datasets
  });
}

// The builder's live preview loads this in an iframe, so the preview is the
// real document rather than a second implementation of every block.
router.get('/:id/preview', ensureAuthenticated, async (req, res) => {
  const report = await loadOwned(req);
  if (!report) return res.status(404).send('Not found');
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(await renderDocument(req, report));
});

router.get('/:id/download.html', ensureAuthenticated, async (req, res) => {
  const report = await loadOwned(req);
  if (!report) return res.status(404).send('Not found');
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.set('Content-Disposition',
    `attachment; filename="${safeFilename(report.title, 'html')}"`);
  res.send(await renderDocument(req, report));
});

router.get('/:id/download.docx', ensureAuthenticated, async (req, res) => {
  const report = await loadOwned(req);
  if (!report) return res.status(404).send('Not found');
  const blocks = parseJson(report.content, { blocks: [] }).blocks || [];
  const resolved = await resolve(blocks, req.user._id);
  try {
    const buffer = await buildCustomDocx({
      report: { title: report.title },
      blocks,
      diagrams: resolved.diagrams,
      datasets: resolved.datasets,
      author: req.user.name
    });
    res.set('Content-Type',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.set('Content-Disposition',
      `attachment; filename="${safeFilename(report.title, 'docx')}"`);
    res.send(buffer);
  } catch (error) {
    res.status(500).send('That report could not be turned into a Word file: ' + error.message);
  }
});

/* ------------------------------------------------------------ datasets --- */

// The upload arrives as raw bytes with the filename in a header, so a large
// spreadsheet never goes through a 100 kB JSON body parser.
router.post('/data/import',
  ensureAuthenticated,
  express.raw({ type: ['application/octet-stream', 'text/csv'], limit: MAX_UPLOAD }),
  async (req, res) => {
    const filename = clip(req.get('X-Filename') || 'import.csv', 200);
    const name = clip(req.query.name || filename.replace(/\.[^.]+$/, ''), 160);
    if (!req.body || !req.body.length) {
      return res.status(400).json({ error: 'No file arrived.' });
    }
    let parsed;
    try {
      parsed = sheetReader.read(Buffer.from(req.body), filename,
                                { sheet: req.query.sheet });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    if (!parsed.columns.length) {
      return res.status(400).json({ error: 'That file has no readable columns.' });
    }

    const ds = await Dataset.create({
      user: req.user._id,
      name: name || 'Imported data',
      source: /\.xlsx?|\.xlsm$/i.test(filename) ? 'xlsx' : 'csv',
      sheet: parsed.sheet || null,
      columns: JSON.stringify(parsed.columns),
      rows: JSON.stringify(parsed.rows),
      rowCount: parsed.rows.length,
      createdAt: new Date()
    });

    res.json({
      success: true,
      dataset: {
        id: ds._id, name: ds.name, columns: parsed.columns,
        rowCount: parsed.rows.length,
        preview: parsed.rows.slice(0, 12),
        sheet: parsed.sheet || null,
        sheetNames: parsed.sheetNames || null
      }
    });
  });

router.get('/data/:id', ensureAuthenticated, async (req, res) => {
  const ds = await Dataset.findOne({ _id: req.params.id, user: req.user._id });
  if (!ds) return res.status(404).json({ error: 'Not found' });
  const rows = parseJson(ds.rows, []);
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 25));
  res.json({
    id: ds._id, name: ds.name, source: ds.source, sheet: ds.sheet,
    columns: parseJson(ds.columns, []),
    rowCount: rows.length,
    rows: rows.slice(0, limit)
  });
});

router.delete('/data/:id', ensureAuthenticated, async (req, res) => {
  const ds = await Dataset.findOne({ _id: req.params.id, user: req.user._id });
  if (!ds) return res.status(404).json({ error: 'Not found' });
  await Dataset.findByIdAndDelete(ds._id);
  res.json({ success: true });
});

module.exports = router;
