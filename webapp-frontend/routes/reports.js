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
const Project = require('../models/Project');
const { buildReport, buildProjectReport } = require('../services/reportBuilder');
const { buildDocx, buildProjectDocx } = require('../services/docxBuilder');

const router = express.Router();

// The API owns the list (it is what validates the request and briefs the model),
// so it is fetched rather than copied. The fallback only covers the API being
// unreachable while the page renders - a stale copy here would offer the user a
// type the API would then reject.
const FALLBACK_REPORT_TYPES = [
  { id: 'architecture', name: 'Architecture Overview', blurb: 'Components, responsibilities, interfaces and data flow.' }
];
let typeCache = null;
let typeCacheAt = 0;
const TYPE_CACHE_MS = 5 * 60 * 1000;

async function reportTypes() {
  if (typeCache && Date.now() - typeCacheAt < TYPE_CACHE_MS) return typeCache;
  try {
    const { apiUrl, serviceKey } = apiConfig();
    const response = await fetch(`${apiUrl}/api/report/types`, {
      headers: { 'X-Service-Key': serviceKey }, timeout: 10000
    });
    const payload = await response.json();
    if (payload && payload.success && Array.isArray(payload.types) && payload.types.length) {
      typeCache = payload.types;
      typeCacheAt = Date.now();
      return typeCache;
    }
  } catch (err) {
    console.log('   ⚠️ Could not fetch report types from the API:', err.message);
  }
  return typeCache || FALLBACK_REPORT_TYPES;
}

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

/* A project report's pieces: the overview content, and one chapter per diagram
 * carrying that diagram's graph (from the snapshot taken when the report was
 * written) and its PNG (read live, so the file is not doubled in the database).
 */
async function assembleProject(report) {
  const content = parseJson(report.content, {});
  const snapshots = parseJson(report.graphSnapshot, []) || [];
  const byId = {};
  snapshots.forEach(s => { if (s && s.diagramId) byId[s.diagramId] = s.graph; });

  const chapters = [];
  for (const c of (content.chapters || [])) {
    let imageData = null;
    if (c.diagramId) {
      try {
        const d = await Diagram.findById(c.diagramId);
        imageData = d ? d.imageData : null;
      } catch (err) {
        imageData = null;
      }
    }
    chapters.push({
      diagramId: c.diagramId,
      title: c.title,
      intro: c.intro,
      content: c.content || {},
      graph: byId[c.diagramId] || null,
      imageData
    });
  }

  let project = null;
  if (report.project) {
    try {
      project = await Project.findById(report.project);
    } catch (err) {
      project = null;
    }
  }
  return { content, chapters, project: project || content.project || {} };
}

/* Both download routes and the preview build the same document; only the
 * wrapper differs. Keeping the branch in one place means a project report can
 * never render as a diagram report in one route and not another. */
async function renderHtml(report, user) {
  if (report.scope === 'project') {
    const { content, chapters, project } = await assembleProject(report);
    return buildProjectReport({
      report: content, chapters, project,
      author: user.name || user.email || '',
      generatedAt: report.createdAt
    });
  }
  const { content, graph, diagram } = await assemble(report);
  return buildReport({
    report: content, graph, diagram,
    author: user.name || user.email || '',
    generatedAt: report.createdAt
  });
}

async function renderDocx(report, user) {
  if (report.scope === 'project') {
    const { content, chapters, project } = await assembleProject(report);
    return buildProjectDocx({
      report: content, chapters, project,
      author: user.name || user.email || '',
      generatedAt: report.createdAt
    });
  }
  const { content, graph, diagram } = await assemble(report);
  return buildDocx({
    report: content, graph, diagram,
    author: user.name || user.email || '',
    generatedAt: report.createdAt
  });
}

// ---------------------------------------------------------------- list ----
router.get('/', ensureAuthenticated, async (req, res) => {
  try {
    const types = await reportTypes();
    const reports = await Report.find({ user: req.user._id }).sort({ createdAt: -1 });
    const diagrams = await Diagram.find({ user: req.user._id, status: 'completed' })
      .sort({ createdAt: -1 });

    res.render('reports', {
      title: `${req.t('nav.reports')} - ${req.t('nav.brand')}`,
      layout: 'main',
      reports: reports.map(r => ({
        _id: r._id,
        title: r.title,
        reportType: r.reportType,
        // Same translation-by-id as the menu: a report already written in
        // English still shows its TYPE in the reader's language, because
        // the type is an interface label, not part of the report's text.
        typeName: req.t(`reportTypes.${r.reportType}`) === `reportTypes.${r.reportType}`
          ? ((types.find(t => t.id === r.reportType) || {}).name || r.reportType)
          : req.t(`reportTypes.${r.reportType}`),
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
      // The API owns the list; the names and blurbs are translated here by id.
      // Localising them in the API would mean teaching the renderer about the
      // reader's language for text it only passes through. A type with no key
      // keeps the API's English rather than vanishing from the menu.
      reportTypes: types.map(t => ({
        ...t,
        name: req.t(`reportTypes.${t.id}`) === `reportTypes.${t.id}` ? t.name
              : req.t(`reportTypes.${t.id}`),
        blurb: req.t(`reportTypes.${t.id}__desc`) === `reportTypes.${t.id}__desc` ? t.blurb
               : req.t(`reportTypes.${t.id}__desc`)
      })),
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
  const {
    diagramId, projectId, reportType = 'architecture', instructions = ''
  } = req.body || {};

  // A project report is a different enough animal to have its own path: it
  // covers many diagrams and needs an overview no single diagram can give.
  if (projectId) return generateProjectReport(req, res, projectId, reportType, instructions);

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
    narrate(report._id, graph, reportType, instructions, req.locale).catch(err => {
      console.error('Narration failed:', err.message);
    });

    res.redirect(`/reports/${report._id}`);
  } catch (error) {
    console.error('Report generate error:', error);
    req.flash('error_msg', error.message || 'Could not start the report');
    res.redirect('/reports');
  }
});

/* The reader's language travels with the request: a French user gets a French
 * report, not a French interface wrapped around English prose. The narrator
 * validates it, so an unknown tag falls back to English rather than leaving the
 * model to choose. */
async function narrate(reportId, graph, reportType, instructions, locale) {
  try {
    const { apiUrl, serviceKey } = apiConfig();
    const response = await fetch(`${apiUrl}/api/report/narrate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Service-Key': serviceKey },
      body: JSON.stringify({ graph, reportType, instructions, locale }),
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

/* A report across every diagram in a project.
 *
 * Built as chapters: each diagram is narrated on its own (reusing a report
 * already written for it where one exists, so a second project report is far
 * cheaper), then one more call writes what only shows up across the whole set.
 */
async function generateProjectReport(req, res, projectId, reportType, instructions) {
  try {
    const project = await Project.findOne({ _id: projectId, user: req.user._id });
    if (!project) {
      req.flash('error_msg', 'Project not found');
      return res.redirect('/projects');
    }

    const all = await Diagram.find({ user: req.user._id, project: project._id });
    const withGraphs = all
      .map(d => ({ diagram: d, graph: parseJson(d.graphData, null) }))
      .filter(x => x.graph && Array.isArray(x.graph.nodes) && x.graph.nodes.length);

    if (!withGraphs.length) {
      req.flash('error_msg',
        'No diagram in this project has a structured graph yet. Add a diagram ' +
        'generated since interactive diagrams existed, or regenerate an older one.');
      return res.redirect(`/projects/${project._id}`);
    }

    const report = await Report.create({
      user: req.user._id,
      project: project._id,
      diagram: null,
      scope: 'project',
      title: project.name,
      reportType,
      graphSnapshot: null,
      instructions: String(instructions || '').slice(0, 4000),
      status: 'generating'
    });

    narrateProject(report._id, project, withGraphs, reportType, instructions)
      .catch(err => console.error('Project narration failed:', err.message));

    res.redirect(`/reports/${report._id}`);
  } catch (error) {
    console.error('Project report error:', error);
    req.flash('error_msg', error.message || 'Could not start the report');
    res.redirect(`/projects/${projectId}`);
  }
}

async function narrateProject(reportId, project, members, reportType, instructions) {
  try {
    const { apiUrl, serviceKey } = apiConfig();

    // Per-diagram chapters. Reuse an existing completed report of the same type
    // where there is one: the words would be the same and the call is not free.
    const chapters = [];
    for (const { diagram, graph } of members) {
      const existing = await Report.find({
        user: project.user, diagram: diagram._id, reportType, status: 'completed'
      }).sort({ createdAt: -1 });

      let content = existing.length ? parseJson(existing[0].content, null) : null;
      if (!content) {
        const response = await fetch(`${apiUrl}/api/report/narrate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Service-Key': serviceKey },
          body: JSON.stringify({ graph, reportType, instructions, locale: req.locale }),
          timeout: 300000
        });
        const payload = await response.json();
        if (!response.ok || !payload.success) {
          throw new Error(payload.error || `API returned ${response.status}`);
        }
        content = payload.report;
      }
      chapters.push({
        diagramId: diagram._id,
        title: diagram.title || content.title || 'Diagram',
        graph,
        content
      });
      console.log(`  ✓ chapter: ${diagram.title}`);
    }

    // The cross-cutting part.
    const response = await fetch(`${apiUrl}/api/report/narrate-project`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Service-Key': serviceKey },
      body: JSON.stringify({
        project: {
          name: project.name, description: project.description, client: project.client
        },
        diagrams: chapters.map(c => ({ title: c.title, graph: c.graph })),
        reportType,
        instructions,
        locale: req.locale
      }),
      timeout: 300000
    });
    const payload = await response.json();
    if (!response.ok || !payload.success) {
      throw new Error(payload.error || `API returned ${response.status}`);
    }

    const overview = payload.report;
    const intros = {};
    (overview.chapters || []).forEach(c => { intros[c.diagram] = c.intro; });

    const content = {
      ...overview,
      scope: 'project',
      project: {
        name: project.name, description: project.description, client: project.client
      },
      chapters: chapters.map(c => ({
        diagramId: c.diagramId,
        title: c.title,
        intro: intros[c.title] || '',
        content: c.content
      }))
    };

    await Report.findByIdAndUpdate(reportId, {
      content: JSON.stringify(content),
      // The graphs are stored with the report so the document still renders if
      // a diagram is later deleted - the same reason a diagram report keeps a
      // snapshot rather than reading the live record.
      graphSnapshot: JSON.stringify(chapters.map(c => ({
        diagramId: c.diagramId, title: c.title, graph: c.graph
      }))),
      title: overview.title || project.name,
      status: 'completed',
      error: null,
      updatedAt: new Date()
    });
    console.log(`✓ Project report ${reportId}: ${chapters.length} chapters`);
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
    const isProject = report.scope === 'project';
    const { content, graph, diagram } = isProject
      ? await (async () => {
          const p = await assembleProject(report);
          // The editor renders one diagram's figure; for a project report that
          // is the first chapter, and the chapter text is edited in place.
          return {
            content: p.content,
            graph: (p.chapters[0] || {}).graph || null,
            diagram: { title: (p.chapters[0] || {}).title || p.project.name || '' }
          };
        })()
      : await assemble(report);

    res.render('report-view', {
      title: `${report.title} - Cloudstrucc Diagrams`,
      layout: 'main',
      report: {
        _id: report._id,
        title: report.title,
        reportType: report.reportType,
        typeName: ((await reportTypes()).find(t => t.id === report.reportType) || {}).name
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
      projectId: report.project,
      isProject,
      chapterCount: (content.chapters || []).length,
      diagramTitle: diagram.title || '',
      artifactCount: isProject
        ? (content.chapters || []).reduce(
            (n, c) => n + (((c.content || {}).artifacts) || []).length, 0)
        : (content.artifacts || []).length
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
    const html = await renderHtml(report, req.user);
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
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(await renderHtml(report, req.user));
  } catch (error) {
    console.error('Preview error:', error);
    res.status(500).send('Could not build the report');
  }
});

router.get('/:id/download.docx', ensureAuthenticated, async (req, res) => {
  try {
    const report = await loadOwnedReport(req);
    if (!report) return res.status(404).send('Not found');
    const buffer = await renderDocx(report, req.user);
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
/* Answers JSON, like the diagram and project deletes.
 *
 * It used to redirect, because its only caller was a form POST with a method
 * override. The delete dialog calls it with fetch, which follows the redirect
 * and gets the reports page back as HTML — a 200, so the delete looked like it
 * worked, but nothing the caller could act on came back and the row stayed on
 * the page until the next reload. */
router.delete('/:id', ensureAuthenticated, async (req, res) => {
  try {
    const report = await loadOwnedReport(req);
    if (!report) {
      return res.status(404).json({ success: false, message: 'Report not found' });
    }
    await Report.findByIdAndDelete(report._id);
    res.json({ success: true });
  } catch (error) {
    console.error('Report delete error:', error);
    res.status(500).json({ success: false, message: 'Could not delete that report' });
  }
});

module.exports = router;
