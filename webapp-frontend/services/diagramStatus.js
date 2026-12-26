/* Reconcile a webapp Diagram record against the API's queue record.
 *
 * Generation is asynchronous: the API finishes the render and holds the result,
 * and the webapp's own record only catches up when something asks. That used to
 * be the generator page alone, polling while it stayed open — so a diagram whose
 * page was closed, or one created by the document import (which lands the user on
 * the project, not the generator), stayed on 'generating' for ever even though
 * the render had finished minutes earlier.
 *
 * Extracted from routes/diagrams.js so the project page can reconcile its own
 * diagrams on load, which is the moment a person actually looks at them.
 */
const fetch = require('node-fetch');
const Diagram = require('../models/Diagram');

async function fetchApiStatus(apiRequestId) {
  const apiUrl = process.env.API_URL || 'http://localhost:3000';
  const serviceKey = process.env.SERVICE_ACCOUNT_KEY;
  const resp = await fetch(`${apiUrl}/api/diagram/status/${apiRequestId}`, {
    method: 'GET',
    headers: serviceKey ? { 'X-Service-Key': serviceKey } : {},
    timeout: 30000
  });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`API status ${resp.status}`);
  return resp.json();
}

async function reconcileDiagram(diagram) {
  if (!diagram || !diagram.apiRequestId) return diagram;
  if (diagram.status === 'completed' || diagram.status === 'failed') return diagram;

  let apiStatus;
  try {
    apiStatus = await fetchApiStatus(diagram.apiRequestId);
  } catch (err) {
    console.log('   ⚠️ API status fetch failed (will retry next poll):', err.message);
    return diagram;
  }
  if (!apiStatus) return diagram;   // not persisted on the API yet

  if (apiStatus.status === 'completed') {
    return Diagram.findByIdAndUpdate(diagram._id, {
      imageData: apiStatus.result,
      graphData: apiStatus.graph ? JSON.stringify(apiStatus.graph) : null,
      drawioXml: apiStatus.drawioXml,
      svgData: apiStatus.svgData,
      code: apiStatus.code,
      status: 'completed',
      progress: 100,
      statusMessage: null
    }, { new: true });
  }

  if (apiStatus.status === 'failed') {
    return Diagram.findByIdAndUpdate(diagram._id,
      { status: 'failed', error: apiStatus.error || 'Generation failed' }, { new: true });
  }

  const mappedStatus = apiStatus.status === 'deferred' ? 'deferred' : 'generating';
  return Diagram.findByIdAndUpdate(diagram._id, {
    status: mappedStatus,
    progress: (typeof apiStatus.progress === 'number') ? apiStatus.progress : diagram.progress,
    statusMessage: apiStatus.message || diagram.statusMessage
  }, { new: true });
}

/* Reconcile a list, in parallel but bounded: a project can hold eight diagrams
 * and eight simultaneous status calls to the API is fine, eighty would not be. */
async function reconcileAll(diagrams, limit = 8) {
  const list = (diagrams || []).filter(
    (d) => d && d.apiRequestId && d.status !== 'completed' && d.status !== 'failed'
  );
  if (!list.length) return diagrams;

  const byId = new Map();
  for (let i = 0; i < list.length; i += limit) {
    const batch = await Promise.all(
      list.slice(i, i + limit).map((d) => reconcileDiagram(d).catch(() => d))
    );
    batch.forEach((d) => { if (d) byId.set(String(d._id), d); });
  }
  return (diagrams || []).map((d) => byId.get(String(d && d._id)) || d);
}

module.exports = { reconcileDiagram, reconcileAll, fetchApiStatus };
