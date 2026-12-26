/* Put a diagram on the API's generation queue.
 *
 * Extracted from routes/diagrams.js so the document-import flow enqueues by
 * exactly the same path a hand-made diagram does. Two copies would drift, and
 * the drift would show up as accepted diagrams that never reconcile: the status
 * endpoint matches on the request id set here.
 *
 * The API is async and queued, so this returns as soon as the work is accepted.
 */
const fetch = require('node-fetch');

async function enqueueDiagram(options) {
  const apiUrl = process.env.API_URL || 'http://localhost:3000';
  const serviceKey = process.env.SERVICE_ACCOUNT_KEY;
  if (!serviceKey) {
    throw new Error('SERVICE_ACCOUNT_KEY not configured. Please set it in Azure Portal.');
  }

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

  // No key material in the log line. The old copy of this printed the first ten
  // characters of SERVICE_ACCOUNT_KEY on every generation, and App Service logs
  // are not the place for any part of a credential.
  console.log(`📤 enqueue -> ${fullUrl} (style=${options.style || '-'})`);

  const response = await fetch(fullUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Service-Key': serviceKey },
    body: JSON.stringify(requestBody),
    timeout: 60000
  });

  if (!response.ok) {
    const errorText = await response.text();
    console.error(`❌ enqueue failed: ${response.status}`);
    throw new Error(`API returned ${response.status}: ${errorText}`);
  }

  const result = await response.json();
  console.log(`✅ enqueued, api requestId=${result.requestId || '(none)'}`);
  return result;
}

module.exports = { enqueueDiagram };
