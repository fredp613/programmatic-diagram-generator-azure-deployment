// routes/reports.js - written reports generated from a diagram.
//
// A report is the diagram plus the words that explain it. The API writes the
// words (it owns the model credentials); this layer stores them, lets the user
// edit them, and renders the document in three shapes: a self-contained HTML
// file, a .docx, and the same HTML printed to PDF by the browser.

const express = require('express');
const fetch = require('node-fetch');
const { ensureAuthenticated } = require('../middleware/auth');
const Diagram = require('../models/Diagram');
const Report = require('../models/Report');
const { buildReport } = require('../services/reportBuilder');
const { buildDocx } = require('../services/docxBuilder');

const router = express.Router();

const REPORT_TYPES = [
  { id: 'architecture',   name: 'Architecture Overview', blurb: 'Components, responsibilities, interfaces and data flow.' },
  { id: 'build-book',     name: 'Build Book',            blurb: 'How it gets built and stood up, in order, with dependencies.' },
  { id: 'system-design',  name: 'System Design Guide',   blurb: 'Scaling, failure behaviour, the data path and the trade-offs.' },
  { id: 'security-review', name: 'Security Review',      blurb: 'Trust boundaries, auth points and the exposure each part carries.' },
  { id: 'operations',     name: 'Operations Runbook',    blurb: 'What each part does in production, how it fails, what to watch.' }
];

function apiConfig() {
  const apiUrl = process.env.API_URL || 'http://localhost:3000';
  const serviceKey = process.env.SERVICE_ACCOUNT_KEY;
  if (!serviceKey) throw new Error('SERVICE_ACCOUNT_KEY is not configured');
  return { apiUrl, serviceKey };
}

function parseJson(value, fallback) {
  if (!value) return fallback;
  try {
    return typeof value === 'string' ? JSON.parse(value) : value;
  } catch (err) {
    return fallback;
  }
}

/** A filename that is safe in a Content-Disposition header on any platform. */
function safeFilename(title, extension) {
  const base = String(title || 'report')
    .replace(/[^A-Za-z0-9 _-]/g, '')
    .trim().replace(/\s+/g, '-').slice(0, 60) || 'report';
  return `${base}.${extension}`;
}

async function loadOwnedReport(req) {
  const report = await Report.findOne({ _id: req.params.id, user: req.user._id });
  if (!report) return null;
  return report;
}

/** Everything the builders need: the content, the graph and the source diagram. */
async function assemble(report) {
  const content = parseJson(report.content, {});
  const graph = parseJson(report.graphSnapshot, null);
  let diagram = null;
  if (report.diagram) {
    try {
      diagram = await Diagram.findById(report.diagram);
    } catch (err) {
      diagram = null;
    }
  }
  return { content, graph, diagram: diagram || {} };
}

// ---------------------------------------------------------------- list ----
router.get('/', ensureAuthenticated, async (req, res) => {
  try {
    const reports = await Report.find({ user: req.user._id }).sort({ createdAt: -1 });
    const diagrams = await Diagram.find({ user: req.user._id, status: 'completed' })
      .sort({ createdAt: -1 });

    res.render('reports', {
      title: 'Reports - CloudStrucc Diagrams',
      layout: 'main',
      reports: reports.map(r => ({
        _id: r._id,
        title: r.title,
        reportType: r.reportType,
        typeName: (REPORT_TYPES.find(t => t.id === r.reportType) || {}).name || r.reportType,
        status: r.status,
        error: r.error,
        createdAt: r.createdAt,
        createdAtText: new Date(r.createdAt).toLocaleDateString('en-GB',
          { day: 'numeric', month: 'short', year: 'numeric' })
      })),
      // Only diagrams with a structured graph can be narrated; the rest were
      // generated before graphs existed and would produce an empty report.
      diagrams: diagrams.map(d => ({
        _id: d._id, title: d.title, style: d.style, hasGraph: !!d.graphData
      })),
      reportTypes: REPORT_TYPES,
      hasEligible: diagrams.some(d => !!d.graphData)
    });
  } catch (error) {
    console.error('Reports list error:', error);
    req.flash('error_msg', 'Could not load your reports');
    res.redirect('/dashboard');
  }
});

// ------------------------------------------------------------ generate ----
router.post('/generate', ensureAuthenticated, async (req, res) => {
  const { diagramId, reportType = 'architecture', instructions = '' } = req.body || {};

  try {
    if (!diagramId) {
      req.flash('error_msg', 'Choose a diagram to report on');
      return res.redirect('/reports');
    }
    const diagram = await Diagram.findOne({ _id: diagramId, user: req.user._id });
    if (!diagram) {
      req.flash('error_msg', 'Diagram not found');
      return res.redirect('/reports');
    }
    const graph = parseJson(diagram.graphData, null);
    if (!graph || !Array.isArray(graph.nodes) || !graph.nodes.length) {
      req.flash('error_msg',
        'That diagram has no structured graph - it was generated before interactive ' +
        'diagrams existed. Regenerate it and the report option will appear.');
      return res.redirect('/reports');
    }

    const report = await Report.create({
      user: req.user._id,
      diagram: diagram._id,
      title: diagram.title || 'Architecture Report',
      reportType,
      graphSnapshot: JSON.stringify(graph),
      instructions: String(instructions || '').slice(0, 4000),
      status: 'generating'
    });

    // Narration is a model call measured in tens of seconds, so it runs
    // detached and the page polls, exactly as diagram generation does.
    narrate(report._id, graph, reportType, instructions).catch(err => {
      console.error('Narration failed:', err.message);
    });

    res.redirect(`/reports/${report._id}`);
  } catch (error) {
    console.error('Report generate error:', error);
    req.flash('error_msg', error.message || 'Could not start the report');
    res.redirect('/reports');
  }
});

async function narrate(reportId, graph, reportType, instructions) {
  try {
    const { apiUrl, serviceKey } = apiConfig();
    const response = await fetch(`${apiUrl}/api/report/narrate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Service-Key': serviceKey },
      body: JSON.stringify({ graph, reportType, instructions }),
      timeout: 300000
    });
    const payload = await response.json();
    if (!response.ok || !payload.success) {
      throw new Error(payload.error || `API returned ${response.status}`);
    }
    await Report.findByIdAndUpdate(reportId, {
      content: JSON.stringify(payload.report),
      title: payload.report.title || 'Architecture Report',
      status: 'completed',
      error: null,
      updatedAt: new Date()
    });
    console.log(`✓ Report ${reportId} narrated`);
  } catch (error) {
    await Report.findByIdAndUpdate(reportId, {
      status: 'failed', error: error.message, updatedAt: new Date()
    });
    throw error;
  }
}

// ---------------------------------------------------------- poll status ----
router.get('/:id/status', ensureAuthenticated, async (req, res) => {
  try {
    const report = await loadOwnedReport(req);
    if (!report) return res.status(404).json({ success: false, error: 'Not found' });
    res.json({ success: true, status: report.status, error: report.error });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ----------------------------------------------------------------- view ----
router.get('/:id', ensureAuthenticated, async (req, res) => {
  try {
    const report = await loadOwnedReport(req);
    if (!report) {
      req.flash('error_msg', 'Report not found');
      return res.redirect('/reports');
    }
    const { content, graph, diagram } = await assemble(report);

    res.render('report-view', {
      title: `${report.title} - CloudStrucc Diagrams`,
      layout: 'main',
      report: {
        _id: report._id,
        title: report.title,
        reportType: report.reportType,
        typeName: (REPORT_TYPES.find(t => t.id === report.reportType) || {}).name
                  || report.reportType,
        status: report.status,
        error: report.error,
        isGenerating: report.status === 'generating',
        isFailed: report.status === 'failed',
        isReady: report.status === 'completed'
      },
      content,
      contentJson: JSON.stringify(content),
      graphJson: graph ? JSON.stringify(graph) : null,
      diagramId: report.diagram,
      diagramTitle: diagram.title || '',
      artifactCount: (content.artifacts || []).length
    });
  } catch (error) {
    console.error('Report view error:', error);
    req.flash('error_msg', 'Could not open that report');
    res.redirect('/reports');
  }
});

// ----------------------------------------------------------------- edit ----
// The whole content object is replaced: the editor sends back what it holds,
// which is the same shape it was given.
router.put('/:id', ensureAuthenticated, async (req, res) => {
  try {
    const report = await loadOwnedReport(req);
    if (!report) return res.status(404).json({ success: false, error: 'Not found' });

    const incoming = req.body && req.body.content;
    if (!incoming || typeof incoming !== 'object') {
      return res.status(400).json({ success: false, error: 'content object required' });
    }
    const existing = parseJson(report.content, {});
    // Keep keys the editor does not manage (reportType, icons on artifacts).
    const merged = Object.assign({}, existing, incoming);

    await Report.findByIdAndUpdate(report._id, {
      content: JSON.stringify(merged),
      title: String(incoming.title || report.title).slice(0, 300),
      updatedAt: new Date()
    });
    res.json({ success: true });
  } catch (error) {
    console.error('Report save error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ------------------------------------------------------------- download ----
router.get('/:id/download.html', ensureAuthenticated, async (req, res) => {
  try {
    const report = await loadOwnedReport(req);
    if (!report) return res.status(404).send('Not found');
    const { content, graph, diagram } = await assemble(report);

    const html = buildReport({
      report: content, graph, diagram,
      author: req.user.name || req.user.email || '',
      generatedAt: report.createdAt
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition',
      `attachment; filename="${safeFilename(report.title, 'html')}"`);
    res.send(html);
  } catch (error) {
    console.error('HTML download error:', error);
    res.status(500).send('Could not build the report');
  }
});

// The same document served inline, for the in-app preview and for printing.
router.get('/:id/preview', ensureAuthenticated, async (req, res) => {
  try {
    const report = await loadOwnedReport(req);
    if (!report) return res.status(404).send('Not found');
    const { content, graph, diagram } = await assemble(report);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(buildReport({
      report: content, graph, diagram,
      author: req.user.name || req.user.email || '',
      generatedAt: report.createdAt
    }));
  } catch (error) {
    console.error('Preview error:', error);
    res.status(500).send('Could not build the report');
  }
});

router.get('/:id/download.docx', ensureAuthenticated, async (req, res) => {
  try {
    const report = await loadOwnedReport(req);
    if (!report) return res.status(404).send('Not found');
    const { content, graph, diagram } = await assemble(report);

    const buffer = await buildDocx({
      report: content, graph, diagram,
      author: req.user.name || req.user.email || '',
      generatedAt: report.createdAt
    });
    res.setHeader('Content-Type',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition',
      `attachment; filename="${safeFilename(report.title, 'docx')}"`);
    res.send(buffer);
  } catch (error) {
    console.error('DOCX download error:', error);
    res.status(500).send('Could not build the Word document');
  }
});

// --------------------------------------------------------------- delete ----
router.delete('/:id', ensureAuthenticated, async (req, res) => {
  try {
    const report = await loadOwnedReport(req);
    if (!report) {
      req.flash('error_msg', 'Report not found');
      return res.redirect('/reports');
    }
    await Report.findByIdAndDelete(report._id);
    req.flash('success_msg', 'Report deleted');
    res.redirect('/reports');
  } catch (error) {
    console.error('Report delete error:', error);
    req.flash('error_msg', 'Could not delete that report');
    res.redirect('/reports');
  }
});

module.exports = router;
