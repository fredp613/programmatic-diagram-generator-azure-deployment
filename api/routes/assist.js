/* The AI helper behind the chat panels.
 *
 * Every endpoint here PROPOSES. None of them changes a diagram or a report -
 * the webapp shows the proposal, the user accepts or declines, and only then
 * does anything get written. Keeping that boundary in the routing layer means
 * "preview before it happens" is structural rather than a convention the UI is
 * trusted to follow.
 *
 * The payload is written to a temp file rather than passed as an argument: it
 * carries user text and, for a report edit, a whole document. The script is
 * spawned with execFile and an argv array - never a shell string.
 */

const express = require('express');
const crypto = require('crypto');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const util = require('util');
const execFile = util.promisify(require('child_process').execFile);

const { authenticateServiceAccount } = require('../middleware/auth');

const router = express.Router();

const ASSIST_TIMEOUT_MS = parseInt(process.env.ASSIST_TIMEOUT_MS || '120000', 10);
const MAX_INSTRUCTION = 4000;

async function runAssist(payload, mode) {
  const tmpFile = path.join(
    os.tmpdir(), `assist-${crypto.randomBytes(8).toString('hex')}.json`
  );
  try {
    await fs.writeFile(tmpFile, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    const scriptPath = path.join(__dirname, '..', 'scripts', 'assist.py');
    const args = [scriptPath, '--input-file', tmpFile, '--mode', mode];

    const started = Date.now();
    let stdout;
    let stderr;
    try {
      ({ stdout, stderr } = await execFile('python3.11', args, {
        timeout: ASSIST_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        env: process.env
      }));
    } catch (spawnError) {
      // The script exits non-zero when it fails, so execFile rejects before its
      // output is read — and the rejection's message is "Command failed:" and
      // the whole command line. That is what reached users in place of the
      // explanation the script had already written to stdout for them: a rate
      // limit was shown as a python invocation. Read its answer first; fall
      // back to the spawn error only when there is nothing to read.
      if (spawnError.stderr) {
        console.log(`assist(${mode}) stderr:`, String(spawnError.stderr).trim());
      }
      let envelope = null;
      try {
        envelope = JSON.parse(String(spawnError.stdout || ''));
      } catch {
        envelope = null;              // it died before writing its answer
      }
      if (envelope && envelope.error) {
        console.log(`assist(${mode}) refused:`, envelope.error);
        throw new Error(envelope.error);
      }
      throw spawnError;
    }
    if (stderr) console.log(`assist(${mode}) stderr:`, stderr.trim());

    const parsed = JSON.parse(stdout);
    if (!parsed.success) throw new Error(parsed.error || 'Assistant failed');
    console.log(`✓ assist(${mode}) in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    return parsed.result;
  } finally {
    fs.unlink(tmpFile).catch(() => {});
  }
}

function badRequest(res, message) {
  return res.status(400).json({ success: false, error: message });
}

function failed(res, error, what) {
  console.error(`❌ ${what} failed:`, error.message);
  return res.status(500).json({
    success: false,
    error: error.killed ? 'The assistant timed out' : error.message
  });
}

/* Plain English in, the generator's settings out. */
router.post('/diagram-options', authenticateServiceAccount, async (req, res) => {
  const { description = '', history = [] } = req.body || {};
  if (typeof description !== 'string' || !description.trim()) {
    return badRequest(res, 'Describe what you want to see.');
  }
  try {
    // The script reads the style and theme lists straight out of the renderer,
    // so a suggestion can never name something this build cannot draw.
    const result = await runAssist({
      description: description.slice(0, 8000),
      history: Array.isArray(history) ? history.slice(-8) : []
    }, 'diagram-options');
    res.json({ success: true, result });
  } catch (error) {
    failed(res, error, 'diagram-options');
  }
});

/* An instruction in, a rewritten diagram prompt out. Draws nothing. */
router.post('/diagram-revise', authenticateServiceAccount, async (req, res) => {
  const { currentPrompt = '', graph = null, instruction = '', history = [] } = req.body || {};
  if (typeof instruction !== 'string' || !instruction.trim()) {
    return badRequest(res, 'Say what you would like to change.');
  }
  if (instruction.length > MAX_INSTRUCTION) {
    return badRequest(res, `Keep it under ${MAX_INSTRUCTION} characters.`);
  }
  try {
    // Icons never reach the model and are megabytes of base64.
    const lean = graph ? {
      nodes: (graph.nodes || []).map(n => ({ id: n.id, label: n.label, kind: n.kind })),
      clusters: (graph.clusters || []).map(c => ({ id: c.id, label: c.label })),
      edges: graph.edges || []
    } : null;

    const result = await runAssist({
      currentPrompt: String(currentPrompt).slice(0, 8000),
      graph: lean,
      instruction: instruction.trim(),
      history: Array.isArray(history) ? history.slice(-8) : []
    }, 'diagram-revise');
    res.json({ success: true, result });
  } catch (error) {
    failed(res, error, 'diagram-revise');
  }
});

/* An instruction in, proposed text edits out. Saves nothing. */
router.post('/report-edit', authenticateServiceAccount, async (req, res) => {
  const { content = null, instruction = '', history = [] } = req.body || {};
  if (!content || typeof content !== 'object') {
    return badRequest(res, 'The report content is required.');
  }
  if (typeof instruction !== 'string' || !instruction.trim()) {
    return badRequest(res, 'Say what you would like changed.');
  }
  if (instruction.length > MAX_INSTRUCTION) {
    return badRequest(res, `Keep it under ${MAX_INSTRUCTION} characters.`);
  }
  try {
    // Strip the inlined icons: the assistant works on words.
    const lean = JSON.parse(JSON.stringify(content));
    const stripIcons = (obj) => {
      if (Array.isArray(obj)) return obj.forEach(stripIcons);
      if (obj && typeof obj === 'object') {
        delete obj.icon;
        Object.values(obj).forEach(stripIcons);
      }
    };
    stripIcons(lean);

    const result = await runAssist({
      content: lean,
      instruction: instruction.trim(),
      history: Array.isArray(history) ? history.slice(-8) : []
    }, 'report-edit');
    res.json({ success: true, result });
  } catch (error) {
    failed(res, error, 'report-edit');
  }
});

/* Suggest figures for a table the user just imported.
 *
 * The rows are sampled, not sent whole: a 20,000-row import would be mostly
 * tokens and would tell the model nothing the first dozen rows do not. */
router.post('/data-suggest', authenticateServiceAccount, async (req, res) => {
  const { columns = [], rows = [], rowCount = 0, instruction = '' } = req.body || {};
  if (!Array.isArray(columns) || !columns.length) {
    return badRequest(res, 'The columns are required.');
  }
  if (instruction && instruction.length > MAX_INSTRUCTION) {
    return badRequest(res, `Keep it under ${MAX_INSTRUCTION} characters.`);
  }
  try {
    const result = await runAssist({
      columns: columns.slice(0, 60),
      rows: Array.isArray(rows) ? rows.slice(0, 12) : [],
      rowCount: Number(rowCount) || 0,
      instruction: String(instruction || '').trim()
    }, 'data-suggest');
    res.json({ success: true, result });
  } catch (error) {
    failed(res, error, 'data-suggest');
  }
});

/* Draft a whole custom report from a description. Returns blocks to review -
 * the builder puts them on the canvas only once the user accepts. */
router.post('/report-compose', authenticateServiceAccount, async (req, res) => {
  const { instruction = '', existing = [], history = [] } = req.body || {};
  if (typeof instruction !== 'string' || !instruction.trim()) {
    return badRequest(res, 'Describe the report you want.');
  }
  if (instruction.length > MAX_INSTRUCTION) {
    return badRequest(res, `Keep it under ${MAX_INSTRUCTION} characters.`);
  }
  try {
    const result = await runAssist({
      instruction: instruction.trim(),
      existing: Array.isArray(existing) ? existing.slice(0, 40) : [],
      history: Array.isArray(history) ? history.slice(-8) : []
    }, 'report-compose');
    res.json({ success: true, result });
  } catch (error) {
    failed(res, error, 'report-compose');
  }
});

/* Read a design document — from a URL or from uploaded bytes — and propose a
 * project: N diagrams and the reports worth writing.
 *
 * Nothing is generated here. The plan is one cheap model call; the user accepts,
 * refines or dismisses it, and only an accept queues any rendering. Pre-rendering
 * N diagrams for a proposal that might be thrown away would bill the
 * subscription for work nobody asked to keep.
 *
 * The URL case fetches an address the user supplied, from a container holding a
 * managed identity that Azure's metadata endpoint will hand a token for. The
 * guard that makes that safe lives in scripts/read_document.py, where it checks
 * the address the socket actually connected to, on every redirect hop. It is
 * not re-implemented here; this route only passes the URL through.
 */
const DOC_TIMEOUT_MS = parseInt(process.env.DOC_TIMEOUT_MS || '45000', 10);

/* How much document the planner can be handed in one request.
 *
 * This is NOT a context-window limit — it is a share of the model deployment's
 * tokens per minute, which a request spends on the document AND the completion
 * budget together. At the old capacity (10 = 10k TPM) the ceiling was brutal:
 * 36,000 characters planned in 7 seconds and 42,000 came back 429. The
 * deployment is now capacity 150 (150k TPM), where even 200,000 characters
 * plans in 9 seconds, so the binding constraint is no longer one request but
 * several at once: 120,000 characters is about 30k tokens, a fifth of the
 * minute, so four or five people can plan together without anyone seeing a 429.
 *
 * Three numbers have to agree, or a document is accepted and then silently
 * truncated somewhere behind this one:
 *   MAX_PLAN_CHARS   here           - what is refused outright
 *   DOC_BUDGET       assist.py      - what the prompt actually carries
 *   MAX_KEPT_CHARS   webapp intake  - what a later refine re-reads
 */
const MAX_PLAN_CHARS = parseInt(process.env.MAX_PLAN_CHARS || '120000', 10);
const MAX_DOC_BYTES = parseInt(process.env.SDD_MAX_BYTES || String(12 * 1024 * 1024), 10);

async function readDocument(args) {
  const scriptPath = path.join(__dirname, '..', 'scripts', 'read_document.py');
  const { stdout, stderr } = await execFile(
    'python3.11', [scriptPath, ...args],
    { timeout: DOC_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, env: process.env }
  );
  if (stderr) console.log('read_document stderr:', stderr.trim());
  return JSON.parse(stdout);
}

router.post('/project-plan', authenticateServiceAccount, async (req, res) => {
  const { url = '', text = '', filename = '', contentBase64 = '',
          instruction = '', previous = null } = req.body || {};

  let doc = null;
  let tmpFile = null;
  try {
    if (contentBase64) {
      const bytes = Buffer.from(String(contentBase64), 'base64');
      if (!bytes.length) return badRequest(res, 'That upload was empty.');
      if (bytes.length > MAX_DOC_BYTES) {
        return badRequest(res,
          `That document is larger than the ${Math.floor(MAX_DOC_BYTES / 1048576)} MB limit.`);
      }
      // A temp file, not argv and not stdin: the bytes are a user document and
      // the filename is user text. The script only ever sees a path we chose.
      tmpFile = path.join(os.tmpdir(), `doc-${crypto.randomBytes(8).toString('hex')}`);
      await fs.writeFile(tmpFile, bytes, { mode: 0o600 });
      doc = await readDocument(['--file', tmpFile, '--name', String(filename || '')]);
    } else if (url) {
      if (typeof url !== 'string' || url.length > 2048) {
        return badRequest(res, 'That address is not one this can fetch.');
      }
      doc = await readDocument(['--url', url]);
    } else if (text) {
      if (typeof text !== 'string') return badRequest(res, 'Paste the document text.');
      doc = { ok: true, text: String(text).slice(0, 400000), kind: 'text', source: 'pasted' };
    } else {
      return badRequest(res, 'Give a URL, upload a document, or paste its text.');
    }
  } catch (error) {
    return failed(res, error, 'read-document');
  } finally {
    if (tmpFile) fs.unlink(tmpFile).catch(() => {});
  }

  if (!doc || !doc.ok) {
    // The reader's refusals are written to be shown to a person, and they are
    // the useful half of this feature when something is wrong.
    return badRequest(res, (doc && doc.error) || 'That document could not be read.');
  }

  // Say plainly that the document is too long, here, before the model is called.
  //
  // A document past this length does not fail slowly, it fails as a timeout: the
  // whole request exceeds the deployment's per-minute token allowance, the SDK
  // retries with backoff for about two minutes, and the caller's own timeout
  // fires first. The user is left with "timeout" for what is really "too long".
  // Extraction takes under a second, so checking the length here turns that into
  // an immediate, specific answer naming the size, the limit and what to do.
  const chars = (doc.text || '').length;
  if (chars > MAX_PLAN_CHARS) {
    return badRequest(res,
      `That document is ${chars.toLocaleString('en')} characters and the planner ` +
      `can read ${MAX_PLAN_CHARS.toLocaleString('en')} at a time. ` +
      'Upload the part you want diagrammed, or split it into shorter documents.');
  }

  try {
    const result = await runAssist({
      text: doc.text,
      instruction: String(instruction || '').slice(0, MAX_INSTRUCTION),
      previous: previous && typeof previous === 'object' ? previous : null
    }, 'project-plan');
    res.json({
      success: true,
      result,
      document: {
        kind: doc.kind,
        chars: doc.chars,
        truncated: !!doc.truncated,
        source: doc.source || '',
        note: doc.note || ''
      }
    });
  } catch (error) {
    failed(res, error, 'project-plan');
  }
});

module.exports = router;
