/* Turn a design document into a proposed project.
 *
 * The flow is deliberately propose-then-accept, like every other assistant path
 * in this app: nothing is created, and no diagram is rendered, until the user
 * presses accept. A plan is one cheap model call. Rendering five diagrams for a
 * proposal that gets dismissed would bill the subscription for work nobody
 * asked to keep, so /propose never generates and /accept always does.
 *
 *   POST /intake/propose   url | pasted text | uploaded bytes  -> a plan
 *   POST /intake/refine    an instruction + the current plan   -> a new plan
 *   POST /intake/accept    the plan the user is looking at     -> project + queue
 *
 * The extracted text is kept in the session between propose and refine, capped,
 * so refining re-reads the document instead of working from the plan's own
 * titles — and so a 12 MB upload is not shipped back down to the browser and up
 * again on every refinement.
 */
const express = require('express');
const fetch = require('node-fetch');
const { v4: uuidv4 } = require('uuid');

const { ensureAuthenticated } = require('../middleware/auth');
const Project = require('../models/Project');
const Diagram = require('../models/Diagram');
const { enqueueDiagram } = require('../services/enqueueDiagram');

const router = express.Router();

const MAX_UPLOAD = 12 * 1024 * 1024;
// What a refine re-reads for pasted text (an upload keeps its bytes instead).
// Below MAX_PLAN_CHARS in api/routes/assist.js and the first plan sees the
// whole document while every refine after it works from a truncated copy,
// without saying so.
const MAX_KEPT_CHARS = 120000;
const MAX_PASTE = 400000;
const MAX_DIAGRAMS = 8;

function apiConfig() {
  const apiUrl = process.env.API_URL || 'http://localhost:3000';
  const serviceKey = process.env.SERVICE_ACCOUNT_KEY;
  if (!serviceKey) throw new Error('SERVICE_ACCOUNT_KEY is not configured');
  return { apiUrl, serviceKey };
}

async function plan(body) {
  const { apiUrl, serviceKey } = apiConfig();
  const response = await fetch(`${apiUrl}/api/assist/project-plan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Service-Key': serviceKey },
    body: JSON.stringify(body),
    timeout: 240000
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.success) {
    const err = new Error(payload.error || `The assistant returned ${response.status}`);
    err.status = response.status === 400 ? 400 : 502;
    throw err;
  }
  return payload;
}

/* Only the fields the rest of this file acts on, and only within the limits the
 * generator can take. The plan comes back from the browser on accept, so it is
 * user input by then however it started. */
function cleanPlan(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const diagrams = (Array.isArray(src.diagrams) ? src.diagrams : [])
    .slice(0, MAX_DIAGRAMS)
    .map((d) => ({
      title: String((d && d.title) || '').trim().slice(0, 120),
      prompt: String((d && d.prompt) || '').trim().slice(0, 1200),
      style: String((d && d.style) || '').trim().slice(0, 40),
      why: String((d && d.why) || '').trim().slice(0, 300)
    }))
    .filter((d) => d.title && d.prompt);
  const reports = (Array.isArray(src.reports) ? src.reports : [])
    .slice(0, 3)
    .map((r) => ({
      type: String((r && r.type) || '').trim().slice(0, 40),
      title: String((r && r.title) || '').trim().slice(0, 120)
    }))
    .filter((r) => r.type);
  return {
    name: String(src.name || '').trim().slice(0, 120),
    summary: String(src.summary || '').trim().slice(0, 1200),
    note: String(src.note || '').trim().slice(0, 300),
    diagrams,
    reports
  };
}

// ---------------------------------------------------------------- the page ---

/* The strings intake.js needs in the browser, already translated. Sending the
 * catalogue rather than letting the script hold English means one place to
 * change a wording, and a French user never sees a hard-coded English toast. */
const CLIENT_KEYS = [
  'reading', 'readingFile', 'rethinking', 'creating', 'cost', 'costOne',
  'nothing', 'readAs', 'chars', 'partial', 'defaultName', 'promptSummary',
  'errNoFile', 'errTooBig', 'errNoUrl', 'errNoText', 'errNoChange',
  'errRead', 'errCreate', 'errGeneric', 'someFailed'
];

router.get('/', ensureAuthenticated, (req, res) => {
  const strings = {};
  for (const key of CLIENT_KEYS) strings[key] = req.t(`intake.${key}`);
  strings.remove = req.t('common.remove');
  res.render('intake', {
    title: `${req.t('intake.eyebrow')} - ${req.t('nav.brand')}`,
    layout: 'main',
    intakeStrings: strings
  });
});

// ------------------------------------------------------------------ propose ---

/* The upload arrives as raw bytes with the name in a header, not as JSON:
 * express.json() is mounted globally with a 100 kB limit and would 413 a real
 * PDF before this route ever ran. Same reason as the builder's data import. */
router.post('/propose/upload',
  ensureAuthenticated,
  express.raw({ type: ['application/octet-stream'], limit: MAX_UPLOAD }),
  async (req, res) => {
    const filename = String(req.get('X-Filename') || '').slice(0, 260);
    if (!req.body || !req.body.length) {
      return res.status(400).json({ success: false, error: 'That upload was empty.' });
    }
    try {
      const bytes = Buffer.from(req.body).toString('base64');
      const payload = await plan({ contentBase64: bytes, filename });
      // Refining re-reads the document, so the bytes are kept rather than the
      // extracted text: the reader stays the single place that parses a file.
      req.session.sddUpload = { filename, bytes };
      req.session.sddSource = null;
      res.json({ success: true, plan: cleanPlan(payload.result), document: payload.document });
    } catch (error) {
      console.error('intake/propose/upload:', error.message);
      res.status(error.status || 500).json({ success: false, error: error.message });
    }
  });

router.post('/propose', ensureAuthenticated, async (req, res) => {
  const { url = '', text = '' } = req.body || {};
  if (!url && !text) {
    return res.status(400).json({
      success: false, error: 'Give a URL, upload a document, or paste its text.'
    });
  }
  try {
    const payload = await plan(url
      ? { url: String(url).slice(0, 2048) }
      : { text: String(text).slice(0, MAX_PASTE) });
    req.session.sddSource = url
      ? { url: String(url).slice(0, 2048) }
      : { text: String(text).slice(0, MAX_KEPT_CHARS) };
    req.session.sddUpload = null;
    res.json({ success: true, plan: cleanPlan(payload.result), document: payload.document });
  } catch (error) {
    console.error('intake/propose:', error.message);
    res.status(error.status || 500).json({ success: false, error: error.message });
  }
});

// ------------------------------------------------------------------- refine ---

router.post('/refine', ensureAuthenticated, async (req, res) => {
  const instruction = String((req.body || {}).instruction || '').trim();
  const previous = cleanPlan((req.body || {}).plan);
  if (!instruction) {
    return res.status(400).json({ success: false, error: 'Say what to change.' });
  }
  const src = req.session.sddSource;
  const up = req.session.sddUpload;
  if (!src && !up) {
    return res.status(409).json({
      success: false,
      error: 'The document this plan came from is no longer in this session. Import it again.'
    });
  }
  try {
    const base = up
      ? { contentBase64: up.bytes, filename: up.filename }
      : src;
    const payload = await plan({ ...base, instruction, previous });
    res.json({ success: true, plan: cleanPlan(payload.result), document: payload.document });
  } catch (error) {
    console.error('intake/refine:', error.message);
    res.status(error.status || 500).json({ success: false, error: error.message });
  }
});

// ------------------------------------------------------------------- accept ---

/* The only route here that writes. It creates the project, queues every
 * diagram, and records the reports to write once those diagrams exist. */
router.post('/accept', ensureAuthenticated, async (req, res) => {
  const incoming = cleanPlan((req.body || {}).plan);
  if (!incoming.diagrams.length) {
    return res.status(400).json({ success: false, error: 'There is nothing to create.' });
  }

  let project;
  try {
    project = await Project.create({
      user: req.user._id,
      name: incoming.name || 'Imported project',
      description: incoming.summary || ''
    });
  } catch (error) {
    console.error('intake/accept project:', error.message);
    return res.status(500).json({ success: false, error: 'The project could not be created.' });
  }

  const created = [];
  const failures = [];
  for (const spec of incoming.diagrams) {
    const requestId = uuidv4();
    let diagram;
    try {
      diagram = await Diagram.create({
        user: req.user._id,
        project: project._id,
        title: spec.title,
        prompt: spec.prompt,
        diagramFormat: 'python',
        diagramType: 'python',
        style: spec.style || 'aws',
        status: 'generating',
        progress: 0,
        requestId
      });
    } catch (error) {
      failures.push({ title: spec.title, error: 'could not be saved' });
      continue;
    }

    // One diagram failing to enqueue must not abandon the rest: the project is
    // already real and the others are worth having. The failure is recorded on
    // the record itself so it shows in the project rather than vanishing.
    try {
      const api = await enqueueDiagram({
        prompt: spec.prompt,
        format: 'python',
        style: spec.style || 'aws',
        requestId
      });
      const deferred = !!(api.deferred || api.status === 'deferred');
      await Diagram.findByIdAndUpdate(diagram._id, {
        apiRequestId: api.requestId || null,
        status: deferred ? 'deferred' : 'generating',
        statusMessage: deferred
          ? (api.message || 'Queued - generation runs after business hours.')
          : null
      });
      created.push({ id: diagram._id, title: spec.title, deferred });
    } catch (error) {
      console.error(`intake/accept enqueue "${spec.title}":`, error.message);
      await Diagram.findByIdAndUpdate(diagram._id, {
        status: 'failed', error: error.message
      }).catch(() => {});
      failures.push({ title: spec.title, error: 'could not be queued' });
    }
  }

  // The reports are recorded as a plan on the project, not as Report rows. A
  // report written now would describe diagrams that are still rendering, and a
  // Report row can only say 'generating', 'completed' or 'failed' - so a
  // placeholder would claim work was under way when none was. The project page
  // offers each one once its diagrams are done.
  const reports = incoming.reports;
  if (reports.length) {
    await Project.findByIdAndUpdate(project._id, {
      plannedReports: JSON.stringify(reports)
    }).catch((error) => {
      console.error('intake/accept planned reports:', error.message);
    });
  }

  req.session.sddSource = null;
  req.session.sddUpload = null;

  res.json({
    success: true,
    projectId: project._id,
    created,
    reports,
    failures,
    redirect: `/projects/${project._id}`
  });
});

module.exports = router;
