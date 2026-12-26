// routes/assist.js - the browser's door to the AI helper.
//
// Thin on purpose. It checks that the user owns what they are asking about,
// forwards to the API (which holds the model credentials), and returns the
// proposal. It never applies one: accepting a suggestion goes through the same
// save routes a hand edit does, so there is no path that writes without the
// user having seen exactly what changes.

const express = require('express');
const fetch = require('node-fetch');
const { ensureAuthenticated } = require('../middleware/auth');
const Diagram = require('../models/Diagram');
const Report = require('../models/Report');

const router = express.Router();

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

async function callApi(path, body) {
  const { apiUrl, serviceKey } = apiConfig();
  const response = await fetch(`${apiUrl}/api/assist/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Service-Key': serviceKey },
    body: JSON.stringify(body),
    timeout: 180000
  });
  const payload = await response.json();
  if (!response.ok || !payload.success) {
    throw new Error(payload.error || `The assistant returned ${response.status}`);
  }
  return payload.result;
}

/* "Describe it and I'll pick the settings." */
router.post('/diagram-options', ensureAuthenticated, async (req, res) => {
  try {
    const result = await callApi('diagram-options', {
      description: String((req.body || {}).description || ''),
      history: (req.body || {}).history || []
    });
    res.json({ success: true, result });
  } catch (error) {
    console.error('assist/diagram-options:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

/* "Change the diagram like this." Returns a new prompt; draws nothing. */
router.post('/diagram-revise', ensureAuthenticated, async (req, res) => {
  try {
    const { diagramId, instruction, history } = req.body || {};
    const diagram = await Diagram.findOne({ _id: diagramId, user: req.user._id });
    if (!diagram) {
      return res.status(404).json({ success: false, error: 'Diagram not found' });
    }
    const result = await callApi('diagram-revise', {
      currentPrompt: diagram.prompt || '',
      graph: parseJson(diagram.graphData, null),
      instruction: String(instruction || ''),
      history: history || []
    });
    // Carry the settings forward so accepting the suggestion regenerates with
    // the same icon set and theme the user is already looking at.
    res.json({
      success: true,
      result: Object.assign({}, result, {
        style: diagram.style,
        theme: diagram.theme,
        diagramType: diagram.diagramType,
        quality: diagram.quality
      })
    });
  } catch (error) {
    console.error('assist/diagram-revise:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

/* "Reword the report like this." Returns proposed edits; saves nothing. */
router.post('/report-edit', ensureAuthenticated, async (req, res) => {
  try {
    const { reportId, instruction, history } = req.body || {};
    const report = await Report.findOne({ _id: reportId, user: req.user._id });
    if (!report) {
      return res.status(404).json({ success: false, error: 'Report not found' });
    }
    const content = parseJson(report.content, null);
    if (!content) {
      return res.status(400).json({
        success: false, error: 'That report has no content yet.'
      });
    }
    const result = await callApi('report-edit', {
      content,
      instruction: String(instruction || ''),
      history: history || []
    });
    res.json({ success: true, result });
  } catch (error) {
    console.error('assist/report-edit:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

/* Figures for a dataset the user owns.
 *
 * The dataset is loaded here by owner rather than taken from the request, so
 * a crafted datasetId cannot read someone else's import. */
router.post('/data-suggest', ensureAuthenticated, async (req, res) => {
  try {
    const Dataset = require('../models/Dataset');
    const ds = await Dataset.findOne({ _id: req.body.datasetId, user: req.user._id });
    if (!ds) return res.status(404).json({ error: 'That data is not available.' });

    const columns = parseJson(ds.columns, []);
    const rows = parseJson(ds.rows, []);
    const result = await callApi('data-suggest', {
      columns,
      rows: rows.slice(0, 12),
      rowCount: rows.length,
      instruction: String(req.body.instruction || '')
    });
    // Carry the dataset forward so accepting a suggestion needs no second
    // lookup in the browser.
    result.datasetId = ds._id;
    res.json({ success: true, result });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

/* Draft a custom report's blocks from a description. */
router.post('/report-compose', ensureAuthenticated, async (req, res) => {
  try {
    const result = await callApi('report-compose', {
      instruction: String(req.body.instruction || ''),
      existing: Array.isArray(req.body.existing) ? req.body.existing : [],
      history: Array.isArray(req.body.history) ? req.body.history : []
    });
    res.json({ success: true, result });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

module.exports = router;
