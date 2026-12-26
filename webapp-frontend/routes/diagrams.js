// routes/diagrams.js - Diagram Routes - FIXED FOR DRAW.IO
const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const { ensureAuthenticated } = require('../middleware/auth');
const Diagram = require('../models/Diagram');
const DiagramAPIClient = require('../services/diagramApiClient');
const fetch = require('node-fetch'); 


// webapp/routes/diagrams.js - Updated with Service Account Auth

/* The generator page's script rebuilds the style select, so it needs the same
 * strings the markup has. Keys only - the values come from the catalogue. */
const GENERATOR_STRING_KEYS = [
  'sOci', 'sIbm', 'sAlibaba', 'sDigitalOcean', 'sSaas', 'sElastic', 'sFirebase',
  'sOnPrem', 'sDevOps', 'sC4', 'sProgramming', 'sOrg',
  'grpMajor', 'grpOther', 'grpSaas', 'grpOnPrem', 'gNonInfra',
  'lSaas', 'lElastic', 'lFirebase', 'lDataPlatform', 'lObservability',
  'lGeneric', 'lFlowchart', 'lGis', 'lNetwork', 'lGenericShapes',
  'helpFormatCloud', 'helpStyleCloud', 'helpFormatDot', 'helpStyleDot'
];

function generatorStrings(req) {
  const out = {};
  for (const key of GENERATOR_STRING_KEYS) out[key] = req.t(`generator.${key}`);
  return out;
}

// Enqueueing lives in services/enqueueDiagram.js so the document-import flow
// uses exactly this path; see the note there.
const callPythonAPI = require('../services/enqueueDiagram').enqueueDiagram;


// Generator Page
router.get('/generator', ensureAuthenticated, async (req, res) => {
  try {
    // Check if user can create diagram
    req.user.resetDailyCount();
    await req.user.save();

    const canCreate = req.user.canCreateDiagram();
    const limits = req.user.getTierLimits();

    // Get available templates and styles
    const templates = [];
    const styles = ['azure', 'aws', 'gcp', 'kubernetes', 'generic'];
    
    // try {
    //   const templatesData = await DiagramAPIClient.getPythonTemplates(req.user);
    //   templates = templatesData.templates || [];
      
    //   const stylesData = await DiagramAPIClient.getPythonStyles(req.user);
    //   styles = stylesData.styles || [];
    // } catch (err) {
    //   console.error('Error fetching templates/styles:', err);
    // }

    res.render('generator', {
      title: `${req.t('generator.eyebrow')} - ${req.t('nav.brand')}`,
      layout: 'main',
      canCreate,
      remaining: limits.diagramsPerDay - req.user.diagramsToday,
      limit: limits.diagramsPerDay,
      templates,
      styles,
      // Every label the page's own script uses to rebuild the style select.
      // Sent whole rather than key by key so a new style needs one edit, and
      // as JSON rather than {{t}} inside the script, which would escape the
      // apostrophe in nearly every French phrase.
      generatorStrings: generatorStrings(req)
    });
  } catch (err) {
    console.error(err);
    req.flash('error_msg', 'Error loading generator');
    res.redirect('/dashboard');
  }
});
 
router.post('/generate', async (req, res) => {
    try {
        const { title, prompt, format, style, quality, drawioNative, theme } = req.body;

        console.log('🐛 Received request:', { title, format, style, theme, quality, drawioNative });

        // Local id for our own record (kept for backward compatibility with older links)
        const requestId = uuidv4();

        // Create initial diagram record
        const diagram = new Diagram({
            user: req.user._id,
            title,
            prompt,
            diagramFormat: format,
            diagramType: 'python',
            style,
            theme,
            quality,
            status: 'generating',
            progress: 0,
            requestId
        });

        await diagram.save();
        console.log('✅ Created diagram with ID:', diagram._id);

        // Enqueue on the diagram API. This returns quickly (the API is async + queued); the
        // heavy work runs in the API's queue. We record the API's request id and then let the
        // status endpoint reconcile results back into this record (works for overnight runs too).
        let api;
        try {
            api = await callPythonAPI({ prompt, format, style, theme, quality, drawioNative, requestId });
        } catch (error) {
            console.error('❌ Enqueue failed:', error.message);
            await Diagram.findByIdAndUpdate(diagram._id, { status: 'failed', error: error.message });
            return res.status(502).json({ success: false, message: error.message });
        }

        const deferred = !!(api.deferred || api.status === 'deferred');
        await Diagram.findByIdAndUpdate(diagram._id, {
            apiRequestId: api.requestId || null,
            status: deferred ? 'deferred' : 'generating',
            statusMessage: deferred ? (api.message || 'Queued — generation runs after business hours.') : null
        });

        console.log(deferred
            ? `⏸️  Deferred (business hours): ${api.message}`
            : `▶️  Queued on API as ${api.requestId}`);

        res.json({
            success: true,
            diagramId: diagram._id,
            requestId: api.requestId || requestId,
            status: deferred ? 'deferred' : 'generating',
            deferred,
            message: deferred ? api.message : null
        });

    } catch (error) {
        console.error('❌ Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Fetch a request's status from the diagram API (no auth required on that endpoint;
// service key is sent for consistency).
// Status reconciliation lives in services/diagramStatus.js so the project page
// can reconcile its own diagrams too; see the note there.
const { reconcileDiagram, reconcileAll } = require('../services/diagramStatus');


// Check Diagram Status (API) - FIXED VERSION
router.get('/status/:diagramId', ensureAuthenticated, async (req, res) => {
  try {
    const identifier = req.params.diagramId;
    let diagram;

    console.log('🔍 Status check for identifier:', identifier);

    // This endpoint accepts either a diagram _id or a generation requestId.
    // The old code told them apart with a 24-hex-char ObjectId test, which no
    // longer discriminates: _id is now a UUID, so both forms are UUID-shaped.
    // Match either field in one query instead — _id and requestId never collide.
    console.log('   → Querying by _id or requestId');
    diagram = await Diagram.findOne({
      $or: [
        { _id: identifier },
        { requestId: identifier }
      ],
      user: req.user._id
    });

    if (!diagram) {
      console.log('   ❌ Diagram not found');
      return res.status(404).json({
        success: false,
        message: 'Diagram not found'
      });
    }

    // Reconcile with the async API (pulls in completed/failed/progress, including overnight runs)
    diagram = await reconcileDiagram(diagram);

    console.log('   ✅ Diagram found:', diagram._id);
    console.log('   status:', diagram.status);
    console.log('   has imageData:', !!diagram.imageData);
    console.log('   has drawioXml:', !!diagram.drawioXml);

    // Return current diagram status from database
    res.json({
      success: true,
      status: diagram.status,
      deferred: diagram.status === 'deferred',
      progress: typeof diagram.progress === 'number' ? diagram.progress : 0,
      message: diagram.statusMessage || null,
      diagram: diagram.status === 'completed' ? {
        id: diagram._id,
        title: diagram.title,
        imageData: diagram.imageData,
        xmlData: diagram.xmlData,
        drawioXml: diagram.drawioXml,
        diagramType: diagram.diagramType
      } : null,
      error: diagram.error,
      position: 0
    });

  } catch (err) {
    console.error('❌ Error checking status:', err);
    console.error('   Stack:', err.stack);
    res.status(500).json({ 
      success: false, 
      message: err.message || 'Error checking status'
    });
  }
});

// My Diagrams Page
router.get('/my-diagrams', ensureAuthenticated, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = 12;
    const skip = (page - 1) * limit;

    const rows = await Diagram.find({ user: req.user._id })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    // This is the page people judge a diagram by, so it has to tell the truth.
    // Generation is async and a webapp record only catches up when something
    // asks the API; that was the generator's own poll and the project page, so
    // a diagram whose generator tab was closed kept whatever status it had at
    // that moment — for ever. Five diagrams the business-hours gate had queued
    // still read "deferred" here hours after the renders had finished.
    const reconciled = await reconcileAll(rows);

    // Who gets a "Try again" button. A failed render, always. A render still
    // waiting, only once it has been waiting far longer than one takes —
    // because a diagram that is genuinely in flight would otherwise invite a
    // second click, and a second click is a second render on the bill. The
    // stranded case is real though: the API's queue is in memory, so a restart
    // drops it and leaves a record waiting on a request id nobody holds any
    // more. Reconcile cannot rescue those — a status lookup for a forgotten id
    // 404s and it leaves the record alone — so without a stale window they
    // would wait for ever.
    const STALE_MS = 15 * 60 * 1000;
    const now = Date.now();
    const diagrams = reconciled.map(d => {
      const started = new Date(d.updatedAt || d.createdAt || 0).getTime();
      const waited = now - started;
      const plain = typeof d.toObject === 'function' ? d.toObject() : d;
      return Object.assign({}, plain, {
        canRetry: d.status === 'failed'
          || ((d.status === 'generating' || d.status === 'deferred') && waited > STALE_MS)
      });
    });

    const total = await Diagram.countDocuments({ user: req.user._id });
    const pages = Math.ceil(total / limit);

    res.render('my-diagrams', {
      title: `${req.t('nav.myDiagrams')} - ${req.t('nav.brand')}`,
      layout: 'main',
      diagrams,
      pagination: {
        page,
        pages,
        hasNext: page < pages,
        hasPrev: page > 1
      }
    });
  } catch (err) {
    console.error(err);
    req.flash('error_msg', 'Error loading diagrams');
    res.redirect('/dashboard');
  }
});

// View Single Diagram
router.get('/view/:id', ensureAuthenticated, async (req, res) => {
  try {
    const diagram = await Diagram.findOne({
      _id: req.params.id,
      user: req.user._id
    });

    if (!diagram) {
      req.flash('error_msg', 'Diagram not found');
      return res.redirect('/diagrams/my-diagrams');
    }

    res.render('view-diagram', {
      title: `${diagram.title} - Cloudstrucc`,
      layout: 'main',
      diagram
    });
  } catch (err) {
    console.error(err);
    req.flash('error_msg', 'Error loading diagram');
    res.redirect('/diagrams/my-diagrams');
  }
});

// Delete Diagram
router.delete('/:id', ensureAuthenticated, async (req, res) => {
  try {
    const diagram = await Diagram.findOne({
      _id: req.params.id,
      user: req.user._id
    });

    if (!diagram) {
      return res.status(404).json({ 
        success: false, 
        message: 'Diagram not found' 
      });
    }

    await diagram.deleteOne();

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ 
      success: false, 
      message: 'Error deleting diagram' 
    });
  }
});

// Toggle Favorite
// Try a diagram again.
//
// A render can fail for reasons that have nothing to do with the prompt — the
// model emitting a call that is wrong only at run time, a rate limit, a
// restart that dropped the API's in-memory queue and left a record waiting on
// a request id nobody is working on any more. Before this existed the only way
// to recover was to retype the prompt as a new diagram, which lost the title,
// the project it belonged to and its place in the list.
//
// It re-enqueues the SAME record rather than creating another, so a diagram
// that has been retried looks like one diagram, and a report pointing at it
// keeps pointing at it.
router.post('/:id/retry', ensureAuthenticated, async (req, res) => {
    try {
        const diagram = await Diagram.findOne({ _id: req.params.id, user: req.user._id });
        if (!diagram) {
            return res.status(404).json({ success: false, message: req.t('errors.notFoundTitle') });
        }
        if (diagram.status === 'completed') {
            return res.status(400).json({ success: false, message: req.t('diagrams.retryNotNeeded') });
        }
        if (!diagram.prompt) {
            return res.status(400).json({ success: false, message: req.t('diagrams.retryNoPrompt') });
        }

        const requestId = uuidv4();
        let api;
        try {
            api = await callPythonAPI({
                prompt: diagram.prompt,
                format: diagram.diagramFormat || diagram.diagramType || 'python',
                style: diagram.style,
                theme: diagram.theme,
                quality: diagram.quality,
                drawioNative: false,
                requestId
            });
        } catch (error) {
            console.error('❌ Retry enqueue failed:', error.message);
            return res.status(502).json({ success: false, message: error.message });
        }

        const deferred = !!(api.deferred || api.status === 'deferred');
        await Diagram.findOneAndUpdate(
            { _id: diagram._id, user: req.user._id },
            {
                requestId,
                apiRequestId: api.requestId || null,
                status: deferred ? 'deferred' : 'generating',
                statusMessage: deferred ? (api.message || null) : null,
                error: null,
                progress: 0
            },
            { new: true }
        );

        console.log(`🔁 Retrying ${diagram._id} as ${api.requestId}`);
        res.json({ success: true, status: deferred ? 'deferred' : 'generating' });
    } catch (error) {
        console.error('Retry error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/:id/favorite', ensureAuthenticated, async (req, res) => {
  try {
    const diagram = await Diagram.findOne({
      _id: req.params.id,
      user: req.user._id
    });

    if (!diagram) {
      return res.status(404).json({ 
        success: false, 
        message: 'Diagram not found' 
      });
    }

    diagram.favorite = !diagram.favorite;
    await diagram.save();

    res.json({ 
      success: true, 
      favorite: diagram.favorite 
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ 
      success: false, 
      message: 'Error updating favorite' 
    });
  }
});

// Remember which engine drew this diagram, so it reopens — and its report
// renders — the way it was last drawn. Scoped to the owner like every other
// write here: the filter carries user, so another account's id finds nothing.
router.post('/:id/renderer', ensureAuthenticated, async (req, res) => {
  const RENDERERS = ['d3', 'joint'];
  const renderer = String((req.body && req.body.renderer) || '');
  if (!RENDERERS.includes(renderer)) {
    return res.status(400).json({ success: false, message: 'Unknown renderer' });
  }
  try {
    const diagram = await Diagram.findOne({ _id: req.params.id, user: req.user._id });
    if (!diagram) {
      return res.status(404).json({ success: false, message: 'Diagram not found' });
    }

    // The choice belongs with the graph, because that is what both the report
    // builder and the standalone report read. graphData is stored as JSON text.
    let graph;
    try { graph = JSON.parse(diagram.graphData); } catch (e) { graph = null; }
    if (!graph || typeof graph !== 'object') {
      return res.status(409).json({
        success: false,
        message: 'This diagram has no interactive graph to render'
      });
    }
    graph.renderer = renderer;

    // findOneAndUpdate, not diagram.save(): save() revalidates the whole
    // record, so a diagram written before a field became required would 500
    // on a renderer toggle that has nothing to do with it. The owner stays in
    // the filter, so this is still scoped to them.
    const updated = await Diagram.findOneAndUpdate(
      { _id: req.params.id, user: req.user._id },
      { graphData: JSON.stringify(graph) },
      { new: true }
    );
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Diagram not found' });
    }

    res.json({ success: true, renderer });
  } catch (err) {
    console.error('renderer update failed:', err);
    res.status(500).json({ success: false, message: 'Error saving the renderer' });
  }
});

module.exports = router;