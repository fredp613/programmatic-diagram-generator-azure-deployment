/* Report prose generation.
 *
 * Takes a diagram's structured graph and returns the written content for a
 * report. Rendering the document is the webapp's job; this route only produces
 * the words.
 *
 * The graph is written to a temp file rather than passed as an argument: with
 * icons inlined it is comfortably past any argv limit, and it carries the
 * user's prompt, which is attacker-controlled. The script is spawned with
 * execFile and an argv array for the same reason - never a shell string.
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

/* The reader's language, from the webapp. Validated against what the narrator
 * knows rather than forwarded blindly: an unknown tag would silently produce a
 * report in whatever language the model felt like. */
const REPORT_LOCALES = ['en', 'fr'];
function localeArg(body) {
  const asked = String((body && body.locale) || 'en').slice(0, 5).toLowerCase();
  const base = asked.split('-')[0];
  return REPORT_LOCALES.includes(base) ? base : 'en';
}

// One source of truth, shared with describe_diagram.py and (over /types) the webapp.
const REPORT_TYPE_DEFS = require('../config/report-types.json').types;
const REPORT_TYPES = REPORT_TYPE_DEFS.map(t => t.id);

// Prose for a large diagram is a slow call; the renderer's own timeout is not
// a good fit for it.
const NARRATE_TIMEOUT_MS = parseInt(process.env.REPORT_TIMEOUT_MS || '240000', 10);
const MAX_NODES = parseInt(process.env.REPORT_MAX_NODES || '120', 10);
const MAX_PROJECT_DIAGRAMS = parseInt(process.env.REPORT_MAX_PROJECT_DIAGRAMS || '25', 10);

/* Icons are megabytes of base64 and the model never sees them; stripping them
 * keeps the temp file small and the script's job obvious. */
function leanGraph(graph) {
  return {
    title: graph.title,
    rankdir: graph.rankdir,
    nodes: (graph.nodes || []).map(n => ({
      id: n.id, label: n.label, kind: n.kind, kindLabel: n.kindLabel,
      provider: n.provider, category: n.category, cluster: n.cluster
    })),
    clusters: (graph.clusters || []).map(c => ({ id: c.id, label: c.label })),
    edges: graph.edges || []
  };
}

/* Both narration routes do the same dance: write the payload to a private temp
 * file, run the script over it, parse one JSON object from stdout, and make
 * sure the temp file goes away whatever happens. */
async function runNarrator(payload, args, label) {
  const tmpFile = path.join(
    os.tmpdir(), `narrate-${crypto.randomBytes(8).toString('hex')}.json`
  );
  try {
    await fs.writeFile(tmpFile, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    const scriptPath = path.join(__dirname, '..', 'scripts', 'describe_diagram.py');
    const argv = [scriptPath, '--graph-file', tmpFile, ...args];

    console.log(`📝 ${label}`);
    const started = Date.now();
    const { stdout, stderr } = await execFile('python3.11', argv, {
      timeout: NARRATE_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
      env: process.env
    });
    if (stderr) console.log('describe_diagram stderr:', stderr.trim());

    const parsed = JSON.parse(stdout);
    if (!parsed.success) throw new Error(parsed.error || 'Narration failed');
    console.log(`✓ ${label} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    return parsed.report;
  } finally {
    fs.unlink(tmpFile).catch(() => {});
  }
}

router.post('/narrate', authenticateServiceAccount, async (req, res) => {
  const { graph, reportType = 'architecture', instructions = '' } = req.body || {};

  if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
    return res.status(400).json({
      success: false,
      error: 'A graph with at least one node is required. Older diagrams were ' +
             'generated before structured graphs existed - regenerate the diagram first.'
    });
  }
  if (graph.nodes.length > MAX_NODES) {
    return res.status(400).json({
      success: false,
      error: `This diagram has ${graph.nodes.length} components; the limit is ${MAX_NODES}.`
    });
  }
  if (!REPORT_TYPES.includes(reportType)) {
    return res.status(400).json({
      success: false,
      error: `Unknown report type. Choose one of: ${REPORT_TYPES.join(', ')}`
    });
  }
  if (typeof instructions !== 'string' || instructions.length > 4000) {
    return res.status(400).json({
      success: false, error: 'instructions must be a string of at most 4000 characters'
    });
  }

  const lean = leanGraph(graph);
  const args = ['--report-type', reportType, '--locale', localeArg(req.body)];
  if (instructions.trim()) args.push('--instructions', instructions.trim());

  try {
    const report = await runNarrator(
      lean, args, `Narrating ${reportType} for ${lean.nodes.length} components`);
    res.json({ success: true, report });
  } catch (error) {
    console.error('❌ Narration failed:', error.message);
    res.status(500).json({
      success: false,
      error: error.killed ? 'Report generation timed out' : error.message
    });
  }
});

/* The cross-cutting opening of a report that spans several diagrams. The
 * per-diagram chapters come from /narrate, one call each; this only writes what
 * cannot be derived from a single diagram. */
router.post('/narrate-project', authenticateServiceAccount, async (req, res) => {
  const {
    project = {}, diagrams = [], reportType = 'architecture', instructions = ''
  } = req.body || {};

  if (!Array.isArray(diagrams) || diagrams.length === 0) {
    return res.status(400).json({
      success: false, error: 'At least one diagram with a graph is required.'
    });
  }
  if (diagrams.length > MAX_PROJECT_DIAGRAMS) {
    return res.status(400).json({
      success: false,
      error: `A project report covers at most ${MAX_PROJECT_DIAGRAMS} diagrams; ` +
             `this project has ${diagrams.length}.`
    });
  }
  if (!REPORT_TYPES.includes(reportType)) {
    return res.status(400).json({
      success: false, error: `Unknown report type "${reportType}".`
    });
  }
  if (typeof instructions !== 'string' || instructions.length > 4000) {
    return res.status(400).json({
      success: false, error: 'Instructions must be text of at most 4000 characters.'
    });
  }

  const payload = {
    project: {
      name: String(project.name || 'Untitled project').slice(0, 300),
      description: String(project.description || '').slice(0, 2000),
      client: String(project.client || '').slice(0, 200)
    },
    diagrams: diagrams
      .filter(d => d && d.graph && Array.isArray(d.graph.nodes))
      .map(d => ({ title: String(d.title || 'Untitled'), graph: leanGraph(d.graph) }))
  };

  if (!payload.diagrams.length) {
    return res.status(400).json({
      success: false,
      error: 'None of the diagrams in this project has a structured graph. ' +
             'Regenerate them to include one.'
    });
  }

  const args = ['--mode', 'project', '--report-type', reportType,
                '--locale', localeArg(req.body)];
  if (instructions.trim()) args.push('--instructions', instructions.trim());

  try {
    const report = await runNarrator(
      payload, args,
      `Narrating ${reportType} overview across ${payload.diagrams.length} diagrams`);
    res.json({ success: true, report });
  } catch (error) {
    console.error('❌ Project narration failed:', error.message);
    res.status(500).json({
      success: false,
      error: error.killed ? 'Report generation timed out' : error.message
    });
  }
});

router.get('/types', authenticateServiceAccount, (req, res) => {
  res.json({
    success: true,
    types: REPORT_TYPE_DEFS.map(t => ({ id: t.id, name: t.name, blurb: t.blurb }))
  });
});

module.exports = router;
