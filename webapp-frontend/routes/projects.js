// routes/projects.js - a project groups related diagrams and the reports about them.
//
// Three things live here that nothing else does:
//   * membership: a diagram belongs to at most one project (the field is on the
//     Diagram, so moving one is a single write);
//   * the combined report, which is a chapter per diagram plus a cross-cutting
//     overview that only the API can write;
//   * export/import, so a whole project moves between accounts as one file.

const express = require('express');
const fetch = require('node-fetch');
const { ensureAuthenticated } = require('../middleware/auth');
const Project = require('../models/Project');
const Diagram = require('../models/Diagram');
const Report = require('../models/Report');
const { reconcileAll } = require('../services/diagramStatus');

const router = express.Router();

// A project file is ours, versioned, and large (it carries PNGs and graphs).
const FILE_FORMAT = 'diagram-generator/project';
const FILE_VERSION = 1;
const MAX_IMPORT_BYTES = 64 * 1024 * 1024;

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

function safeFilename(name) {
  return String(name || 'project')
    .replace(/[^a-z0-9\-_ ]/gi, '')
    .trim().replace(/\s+/g, '-')
    .slice(0, 60) || 'project';
}

/* ---------------------------------------------------------------- listing */

router.get('/', ensureAuthenticated, async (req, res) => {
  try {
    const projects = await Project.find({ user: req.user._id }).sort({ createdAt: -1 });

    // One count query per project would be N+1; the diagram list is small
    // enough per user that a single pass is both simpler and faster.
    const diagrams = await Diagram.find({ user: req.user._id });
    const counts = {};
    diagrams.forEach(d => {
      if (d.project) counts[d.project] = (counts[d.project] || 0) + 1;
    });
    const reports = await Report.find({ user: req.user._id, scope: 'project' });
    const reportCounts = {};
    reports.forEach(r => {
      if (r.project) reportCounts[r.project] = (reportCounts[r.project] || 0) + 1;
    });

    res.render('projects', {
      title: `${req.t('nav.projects')} - ${req.t('nav.brand')}`,
      user: req.user,
      projects: projects.map(p => ({
        id: p._id,
        name: p.name,
        description: p.description,
        client: p.client,
        diagramCount: counts[p._id] || 0,
        reportCount: reportCounts[p._id] || 0,
        createdAt: p.createdAt
      })),
      unassignedCount: diagrams.filter(d => !d.project).length
    });
  } catch (error) {
    console.error('Projects list error:', error);
    req.flash('error_msg', 'Could not load your projects');
    res.redirect('/dashboard');
  }
});

router.post('/', ensureAuthenticated, async (req, res) => {
  try {
    const name = (req.body.name || '').trim();
    if (!name) {
      req.flash('error_msg', 'A project needs a name');
      return res.redirect('/projects');
    }
    const project = await Project.create({
      user: req.user._id,
      name: name.slice(0, 200),
      description: (req.body.description || '').trim().slice(0, 2000),
      client: (req.body.client || '').trim().slice(0, 200)
    });
    res.redirect(`/projects/${project._id}`);
  } catch (error) {
    console.error('Project create error:', error);
    req.flash('error_msg', 'Could not create the project');
    res.redirect('/projects');
  }
});

/* ------------------------------------------------------------ one project */

/* Reports proposed when this project was imported from a document. Stored as
 * JSON text; bad JSON means the project simply has no plan, never a 500. */
function parsePlanned(raw) {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list)
      ? list.filter(r => r && r.type).map(r => ({
          type: String(r.type).slice(0, 40),
          title: String(r.title || r.type).slice(0, 120)
        })).slice(0, 3)
      : [];
  } catch (err) {
    return [];
  }
}

router.get('/:id', ensureAuthenticated, async (req, res) => {
  try {
    const project = await Project.findOne({ _id: req.params.id, user: req.user._id });
    if (!project) {
      req.flash('error_msg', 'Project not found');
      return res.redirect('/projects');
    }

    const mine = await Diagram.find({ user: req.user._id }).sort({ createdAt: -1 });
    const available = mine.filter(d => !d.project);

    // Catch the project's diagrams up with the API before rendering. Generation
    // is asynchronous and this page is where someone lands after importing a
    // document, so without this the diagrams would read 'generating' however
    // long ago the render actually finished.
    const inProject = await reconcileAll(mine.filter(d => d.project === project._id));

    const reports = await Report.find({ user: req.user._id, project: project._id })
      .sort({ createdAt: -1 });

    const types = await projectReportTypes();

    res.render('project-view', {
      title: project.name,
      user: req.user,
      project: {
        id: project._id,
        name: project.name,
        description: project.description,
        client: project.client,
        createdAt: project.createdAt,
        plannedReports: parsePlanned(project.plannedReports)
      },
      diagrams: inProject.map(d => ({
        id: d._id,
        title: d.title,
        style: d.style,
        hasGraph: !!d.graphData,
        imageUrl: d.imageUrl,
        status: d.status,
        pending: d.status === 'generating' || d.status === 'deferred',
        failed: d.status === 'failed',
        statusMessage: d.statusMessage || d.error || '',
        createdAt: d.createdAt
      })),
      // True while any diagram is still rendering, so the page can refresh
      // itself instead of leaving a stale list on screen.
      anyPending: inProject.some(d => d.status === 'generating' || d.status === 'deferred'),
      available: available.map(d => ({
        id: d._id, title: d.title, hasGraph: !!d.graphData
      })),
      reports: reports.map(r => ({
        id: r._id,
        title: r.title,
        scope: r.scope,
        status: r.status,
        typeName: (types.find(t => t.id === r.reportType) || {}).name || r.reportType,
        createdAt: r.createdAt
      })),
      reportTypes: types,
      readyCount: inProject.filter(d => !!d.graphData).length
    });
  } catch (error) {
    console.error('Project view error:', error);
    req.flash('error_msg', 'Could not open that project');
    res.redirect('/projects');
  }
});

// Shared with routes/reports.js via the API; kept here so a project page can
// render its own type menu without reaching across modules.
let typeCache = null;
let typeCacheAt = 0;
async function projectReportTypes() {
  if (typeCache && Date.now() - typeCacheAt < 5 * 60 * 1000) return typeCache;
  try {
    const { apiUrl, serviceKey } = apiConfig();
    const response = await fetch(`${apiUrl}/api/report/types`, {
      headers: { 'X-Service-Key': serviceKey }, timeout: 10000
    });
    const payload = await response.json();
    if (payload && payload.success && payload.types && payload.types.length) {
      typeCache = payload.types;
      typeCacheAt = Date.now();
      return typeCache;
    }
  } catch (err) {
    console.log('   ⚠️ Could not fetch report types:', err.message);
  }
  return typeCache || [{ id: 'architecture', name: 'Architecture Overview', blurb: '' }];
}

router.put('/:id', ensureAuthenticated, async (req, res) => {
  try {
    const project = await Project.findOne({ _id: req.params.id, user: req.user._id });
    if (!project) return res.status(404).json({ success: false, error: 'Not found' });

    const updates = { updatedAt: new Date() };
    if (typeof req.body.name === 'string' && req.body.name.trim()) {
      updates.name = req.body.name.trim().slice(0, 200);
    }
    if (typeof req.body.description === 'string') {
      updates.description = req.body.description.trim().slice(0, 2000);
    }
    if (typeof req.body.client === 'string') {
      updates.client = req.body.client.trim().slice(0, 200);
    }
    await Project.findByIdAndUpdate(project._id, updates);
    res.json({ success: true });
  } catch (error) {
    console.error('Project update error:', error);
    res.status(500).json({ success: false, error: 'Could not save' });
  }
});

/* ------------------------------------------------------------- membership */

router.post('/:id/diagrams', ensureAuthenticated, async (req, res) => {
  try {
    const project = await Project.findOne({ _id: req.params.id, user: req.user._id });
    if (!project) return res.status(404).json({ success: false, error: 'Not found' });

    const ids = Array.isArray(req.body.diagramIds) ? req.body.diagramIds
              : (req.body.diagramId ? [req.body.diagramId] : []);
    let moved = 0;
    for (const id of ids.slice(0, 200)) {
      // Scoped to the owner: a diagram id from someone else simply matches nothing.
      const diagram = await Diagram.findOne({ _id: id, user: req.user._id });
      if (!diagram) continue;
      await Diagram.findByIdAndUpdate(diagram._id, { project: project._id });
      moved++;
    }
    res.json({ success: true, moved });
  } catch (error) {
    console.error('Project add-diagram error:', error);
    res.status(500).json({ success: false, error: 'Could not add those diagrams' });
  }
});

router.delete('/:id/diagrams/:diagramId', ensureAuthenticated, async (req, res) => {
  try {
    const project = await Project.findOne({ _id: req.params.id, user: req.user._id });
    if (!project) return res.status(404).json({ success: false, error: 'Not found' });

    const diagram = await Diagram.findOne({
      _id: req.params.diagramId, user: req.user._id
    });
    if (!diagram) return res.status(404).json({ success: false, error: 'Not found' });

    // Removing from a project does not delete the diagram.
    await Diagram.findByIdAndUpdate(diagram._id, { project: null });
    res.json({ success: true });
  } catch (error) {
    console.error('Project remove-diagram error:', error);
    res.status(500).json({ success: false, error: 'Could not remove it' });
  }
});

/* ----------------------------------------------------------------- delete */

router.delete('/:id', ensureAuthenticated, async (req, res) => {
  try {
    const project = await Project.findOne({ _id: req.params.id, user: req.user._id });
    if (!project) return res.status(404).json({ success: false, error: 'Not found' });

    // Deleting a project releases its diagrams rather than destroying them -
    // the diagrams are the expensive thing and the user did not ask to lose them.
    const members = await Diagram.find({ user: req.user._id, project: project._id });
    for (const d of members) {
      await Diagram.findByIdAndUpdate(d._id, { project: null });
    }
    const reports = await Report.find({ user: req.user._id, project: project._id });
    for (const r of reports) {
      if (r.scope === 'project') await Report.deleteOne({ _id: r._id });
      else await Report.findByIdAndUpdate(r._id, { project: null });
    }
    await Project.deleteOne({ _id: project._id });
    res.json({ success: true, released: members.length });
  } catch (error) {
    console.error('Project delete error:', error);
    res.status(500).json({ success: false, error: 'Could not delete it' });
  }
});

/* ---------------------------------------------------------------- export */

router.get('/:id/export', ensureAuthenticated, async (req, res) => {
  try {
    const project = await Project.findOne({ _id: req.params.id, user: req.user._id });
    if (!project) {
      req.flash('error_msg', 'Project not found');
      return res.redirect('/projects');
    }

    const diagrams = await Diagram.find({ user: req.user._id, project: project._id });
    // Only finished reports travel: one that failed or is still being written
    // has no content and would arrive as an empty document.
    const allReports = await Report.find({ user: req.user._id, project: project._id });
    const reports = allReports.filter(r => r.status === 'completed' && r.content);

    // Everything needed to rebuild the project elsewhere, and nothing about
    // this account: no user ids, no internal ids beyond what links the two
    // lists together inside the file.
    const file = {
      format: FILE_FORMAT,
      version: FILE_VERSION,
      exportedAt: new Date().toISOString(),
      project: {
        name: project.name,
        description: project.description,
        client: project.client
      },
      diagrams: diagrams.map(d => ({
        ref: d._id,
        title: d.title,
        prompt: d.prompt,
        style: d.style,
        theme: d.theme,
        diagramType: d.diagramType,
        quality: d.quality,
        imageData: d.imageData || null,
        graphData: d.graphData || null,
        createdAt: d.createdAt
      })),
      reports: reports.map(r => ({
        title: r.title,
        reportType: r.reportType,
        scope: r.scope,
        diagramRef: r.diagram || null,
        content: r.content,
        graphSnapshot: r.graphSnapshot,
        instructions: r.instructions,
        createdAt: r.createdAt
      }))
    };

    const name = `${safeFilename(project.name)}.diagramproj.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(JSON.stringify(file));
  } catch (error) {
    console.error('Project export error:', error);
    req.flash('error_msg', 'Could not export that project');
    res.redirect('/projects');
  }
});

/* ---------------------------------------------------------------- import */

// The file is posted as a raw body rather than multipart: it is already JSON,
// it can be tens of megabytes, and this avoids a multipart dependency for one
// route.
//
// The client sends it as application/octet-stream, NOT application/json: the
// app's global express.json() runs first with a 100kb limit and would answer
// 413 before this route was reached. express.json() ignores octet-stream, so
// the body arrives here untouched and this parser - with its own limit - takes
// it. application/json is still accepted for a caller that keeps the body small.
router.post('/import',
  ensureAuthenticated,
  express.raw({ type: ['application/json', 'application/octet-stream'], limit: MAX_IMPORT_BYTES }),
  async (req, res) => {
    try {
      let file;
      try {
        file = JSON.parse(req.body.toString('utf8'));
      } catch (err) {
        return res.status(400).json({
          success: false, error: 'That file is not valid JSON.'
        });
      }

      if (!file || file.format !== FILE_FORMAT) {
        return res.status(400).json({
          success: false,
          error: 'That is not a project file exported from this tool.'
        });
      }
      if (Number(file.version) > FILE_VERSION) {
        return res.status(400).json({
          success: false,
          error: `That file was written by a newer version (v${file.version}).`
        });
      }

      const meta = file.project || {};
      const project = await Project.create({
        user: req.user._id,
        name: String(meta.name || 'Imported project').slice(0, 200),
        description: String(meta.description || '').slice(0, 2000),
        client: String(meta.client || '').slice(0, 200)
      });

      // The file's own refs only have to be consistent within the file; map
      // them to the ids this account actually gets.
      const refToId = {};
      let diagramCount = 0;
      for (const d of (file.diagrams || []).slice(0, 200)) {
        if (!d || !d.title) continue;
        const created = await Diagram.create({
          user: req.user._id,
          project: project._id,
          title: String(d.title).slice(0, 300),
          prompt: String(d.prompt || '').slice(0, 20000),
          style: d.style || 'generic',
          theme: d.theme || 'corporate',
          diagramType: d.diagramType || 'python',
          quality: d.quality || 'standard',
          status: 'completed',
          imageData: d.imageData || null,
          graphData: d.graphData || null
        });
        if (d.ref) refToId[d.ref] = created._id;
        diagramCount++;
      }

      let reportCount = 0;
      for (const r of (file.reports || []).slice(0, 200)) {
        if (!r || !r.content) continue;
        await Report.create({
          user: req.user._id,
          project: project._id,
          diagram: r.diagramRef ? (refToId[r.diagramRef] || null) : null,
          title: String(r.title || 'Imported report').slice(0, 300),
          reportType: r.reportType || 'architecture',
          scope: r.scope === 'project' ? 'project' : 'diagram',
          status: 'completed',
          content: r.content,
          graphSnapshot: r.graphSnapshot || null,
          instructions: r.instructions || ''
        });
        reportCount++;
      }

      console.log(`📥 Imported project "${project.name}": ` +
                  `${diagramCount} diagrams, ${reportCount} reports`);
      res.json({
        success: true,
        projectId: project._id,
        diagrams: diagramCount,
        reports: reportCount
      });
    } catch (error) {
      console.error('Project import error:', error);
      res.status(500).json({ success: false, error: 'Could not import that file' });
    }
  });

module.exports = router;
