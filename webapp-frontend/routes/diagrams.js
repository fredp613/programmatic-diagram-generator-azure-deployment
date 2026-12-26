// routes/diagrams.js - Diagram Routes - FIXED FOR DRAW.IO
const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const { ensureAuthenticated } = require('../middleware/auth');
const Diagram = require('../models/Diagram');
const DiagramAPIClient = require('../services/diagramApiClient');
const fetch = require('node-fetch'); 


// webapp/routes/diagrams.js - Updated with Service Account Auth

async function callPythonAPI(options) {
    const apiUrl = process.env.API_URL || 'https://api-cloudstrucc-unique.azurewebsites.net';
    const serviceKey = process.env.SERVICE_ACCOUNT_KEY;
    
    // Validation
    if (!serviceKey) {
        throw new Error('SERVICE_ACCOUNT_KEY not configured. Please set it in Azure Portal.');
    }
    
    console.log('🔐 Preparing API call:', {
        url: apiUrl,
        hasServiceKey: !!serviceKey,
        serviceKeyLength: serviceKey?.length,
        serviceKeyPreview: serviceKey?.substring(0, 10) + '...',
        timestamp: new Date().toISOString()
    });
    
    const fullUrl = `${apiUrl}/api/diagram/generate`;
    
    const requestBody = {
        prompt: options.prompt,
        format: options.format,
        diagramType: 'python',
        style: options.style,
        theme: options.theme,
        quality: options.quality,
        drawioNative: options.drawioNative || false,
        request_id: options.requestId
    };
    
    console.log('📤 Request details:', {
        url: fullUrl,
        bodyKeys: Object.keys(requestBody),
        prompt: requestBody.prompt?.substring(0, 50) + '...'
    });
    
    try {
        const response = await fetch(fullUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Service-Key': serviceKey  // ⚠️ SERVICE ACCOUNT AUTH
            },
            body: JSON.stringify(requestBody)
        });
        
        console.log('📥 Response received:', {
            status: response.status,
            ok: response.ok,
            statusText: response.statusText
        });
        
        if (!response.ok) {
            const errorText = await response.text();
            console.error('❌ API Error:', {
                status: response.status,
                error: errorText
            });
            throw new Error(`API returned ${response.status}: ${errorText}`);
        }
        
        const result = await response.json();
        
        console.log('✅ API Response parsed:', {
            success: result.success,
            hasRequestId: !!result.requestId,
            requestId: result.requestId
        });
        
        return result;
        
    } catch (error) {
        console.error('❌ API call failed:', {
            message: error.message,
            stack: error.stack
        });
        throw error;
    }
}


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
      title: 'Generate Diagram - Cloudstrucc',
      layout: 'main',
      canCreate,
      remaining: limits.diagramsPerDay - req.user.diagramsToday,
      limit: limits.diagramsPerDay,
      templates,
      styles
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
async function callPythonAPIStatus(apiRequestId) {
    const apiUrl = process.env.API_URL || 'https://api-cloudstrucc-unique.azurewebsites.net';
    const serviceKey = process.env.SERVICE_ACCOUNT_KEY;
    const resp = await fetch(`${apiUrl}/api/diagram/status/${apiRequestId}`, {
        method: 'GET',
        headers: serviceKey ? { 'X-Service-Key': serviceKey } : {}
    });
    if (resp.status === 404) return null;
    if (!resp.ok) throw new Error(`API status ${resp.status}`);
    return resp.json();
}

// Reconcile a not-yet-terminal diagram against the API's queue record, persisting any
// completed / failed / progress state back into our Diagram document.
async function reconcileDiagram(diagram) {
    if (!diagram || !diagram.apiRequestId) return diagram;
    if (diagram.status === 'completed' || diagram.status === 'failed') return diagram;

    let apiStatus;
    try {
        apiStatus = await callPythonAPIStatus(diagram.apiRequestId);
    } catch (err) {
        console.log('   ⚠️ API status fetch failed (will retry next poll):', err.message);
        return diagram;
    }
    if (!apiStatus) return diagram; // not persisted on the API yet

    if (apiStatus.status === 'completed') {
        const update = {
            imageData: apiStatus.result,
            graphData: apiStatus.graph ? JSON.stringify(apiStatus.graph) : null,
            drawioXml: apiStatus.drawioXml,
            svgData: apiStatus.svgData,
            code: apiStatus.code,
            status: 'completed',
            progress: 100,
            statusMessage: null
        };
        return Diagram.findByIdAndUpdate(diagram._id, update, { new: true });
    }

    if (apiStatus.status === 'failed') {
        return Diagram.findByIdAndUpdate(diagram._id,
            { status: 'failed', error: apiStatus.error || 'Generation failed' }, { new: true });
    }

    // Still queued / deferred / generating — sync status + progress for the UI.
    const mappedStatus = apiStatus.status === 'deferred' ? 'deferred' : 'generating';
    return Diagram.findByIdAndUpdate(diagram._id, {
        status: mappedStatus,
        progress: (typeof apiStatus.progress === 'number') ? apiStatus.progress : diagram.progress,
        statusMessage: apiStatus.message || diagram.statusMessage
    }, { new: true });
}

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

    const diagrams = await Diagram.find({ user: req.user._id })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    const total = await Diagram.countDocuments({ user: req.user._id });
    const pages = Math.ceil(total / limit);

    res.render('my-diagrams', {
      title: 'My Diagrams - Cloudstrucc',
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