// api/routes/admin.js - Admin controls for the generation window.
// Guarded by the `x-admin-key` header (must equal process.env.ADMIN_KEY).
// If ADMIN_KEY is not configured, the admin API is disabled (503).
const express = require('express');
const router = express.Router();

function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_KEY;
  if (!expected) {
    return res.status(503).json({
      error: 'ADMIN_DISABLED',
      message: 'Admin API is disabled. Set ADMIN_KEY in the server environment to enable it.'
    });
  }
  const provided = req.headers['x-admin-key'];
  if (!provided || provided !== expected) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Valid x-admin-key header required.' });
  }
  next();
}

function getWindow(req, res) {
  const gw = req.app.locals.generationWindow;
  if (!gw) {
    res.status(503).json({ error: 'NO_WINDOW', message: 'Generation window is not enabled on this server.' });
    return null;
  }
  return gw;
}

// GET /api/admin/generation/status — current window + override state.
router.get('/generation/status', requireAdmin, async (req, res) => {
  const gw = getWindow(req, res);
  if (!gw) return;
  res.json(await gw.getStatus());
});

// POST /api/admin/generation/override  { minutes }
// Temporarily re-open generation during business hours, then auto-revert.
router.post('/generation/override', requireAdmin, async (req, res) => {
  const gw = getWindow(req, res);
  if (!gw) return;
  const minutes = parseInt(req.body && req.body.minutes, 10) || 60;
  const override = await gw.enableOverride(minutes, (req.body && req.body.setBy) || 'admin-api');
  // Wake the queue so deferred requests start immediately.
  if (req.app.locals.queueManager) req.app.locals.queueManager.processQueue();
  res.json({ success: true, override, status: await gw.getStatus() });
});

// DELETE /api/admin/generation/override — end the override now (re-pause if in business hours).
router.delete('/generation/override', requireAdmin, async (req, res) => {
  const gw = getWindow(req, res);
  if (!gw) return;
  await gw.clearOverride();
  res.json({ success: true, status: await gw.getStatus() });
});

module.exports = router;
