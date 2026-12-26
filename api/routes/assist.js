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
    const { stdout, stderr } = await execFile('python3.11', args, {
      timeout: ASSIST_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      env: process.env
    });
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

module.exports = router;
