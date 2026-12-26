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

const REPORT_TYPES = [
  'architecture', 'build-book', 'system-design', 'security-review', 'operations'
];

// Prose for a large diagram is a slow call; the renderer's own timeout is not
// a good fit for it.
const NARRATE_TIMEOUT_MS = parseInt(process.env.REPORT_TIMEOUT_MS || '240000', 10);
const MAX_NODES = parseInt(process.env.REPORT_MAX_NODES || '120', 10);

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

  // Icons are megabytes of base64 and the model never sees them; stripping them
  // here keeps the temp file small and the script's job obvious.
  const lean = {
    title: graph.title,
    rankdir: graph.rankdir,
    nodes: (graph.nodes || []).map(n => ({
      id: n.id, label: n.label, kind: n.kind, kindLabel: n.kindLabel,
      provider: n.provider, category: n.category, cluster: n.cluster
    })),
    clusters: (graph.clusters || []).map(c => ({ id: c.id, label: c.label })),
    edges: graph.edges || []
  };

  const tmpFile = path.join(
    os.tmpdir(), `graph-${crypto.randomBytes(8).toString('hex')}.json`
  );

  try {
    await fs.writeFile(tmpFile, JSON.stringify(lean), { encoding: 'utf8', mode: 0o600 });

    const scriptPath = path.join(__dirname, '..', 'scripts', 'describe_diagram.py');
    const args = [scriptPath, '--graph-file', tmpFile, '--report-type', reportType];
    if (instructions.trim()) args.push('--instructions', instructions.trim());

    console.log(`📝 Narrating ${reportType} for ${lean.nodes.length} components`);
    const started = Date.now();

    const { stdout, stderr } = await execFile('python3.11', args, {
      timeout: NARRATE_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
      env: process.env
    });
    if (stderr) console.log('describe_diagram stderr:', stderr.trim());

    const parsed = JSON.parse(stdout);
    if (!parsed.success) throw new Error(parsed.error || 'Narration failed');

    console.log(`✓ Narrated in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    res.json({ success: true, report: parsed.report });

  } catch (error) {
    console.error('❌ Narration failed:', error.message);
    res.status(500).json({
      success: false,
      error: error.killed ? 'Report generation timed out' : error.message
    });
  } finally {
    fs.unlink(tmpFile).catch(() => {});
  }
});

router.get('/types', authenticateServiceAccount, (req, res) => {
  res.json({ success: true, types: REPORT_TYPES });
});

module.exports = router;
