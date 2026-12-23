#!/usr/bin/env node
// api/scripts/generation-override.js
// Admin command to inspect / override the generation business-hours window.
// Talks to the SQLite store directly, so it works whether or not the API server is
// running, and the change is picked up within ~60s (or instantly on the next request /
// override endpoint call).
//
// IMPORTANT: run this INSIDE the container that serves the API (e.g. the App Service
// SSH console). The database is a local file on an ephemeral container filesystem, so
// running it anywhere else just creates a new, unrelated database.
//
// Usage:
//   node scripts/generation-override.js status
//   node scripts/generation-override.js enable 60      # allow generation for 60 minutes
//   node scripts/generation-override.js clear          # end the override now
//
// npm shortcuts: npm run gen:status | npm run gen:override -- 60 | npm run gen:clear

require('dotenv').config();
const { openDatabase } = require('../db/sqlite');
const config = require('../config');
const GenerationWindow = require('../services/generationWindow');

async function main() {
  const cmd = (process.argv[2] || 'status').toLowerCase();
  const arg = process.argv[3];

  const db = openDatabase(config.database.file);
  db.collection(config.generation.settingsCollection || 'settings'); // ensure table
  const gw = new GenerationWindow(db, config.generation);

  try {
    if (cmd === 'status') {
      console.log(JSON.stringify(await gw.getStatus(), null, 2));

    } else if (cmd === 'enable' || cmd === 'override') {
      const minutes = parseInt(arg, 10) || 60;
      const r = await gw.enableOverride(minutes, 'admin-cli');
      console.log(`✓ Generation override ENABLED for ${r.minutes} min (until ${r.expiresAt.toISOString()}).`);
      console.log(JSON.stringify(await gw.getStatus(), null, 2));

    } else if (cmd === 'clear' || cmd === 'disable' || cmd === 'off') {
      await gw.clearOverride();
      console.log('✓ Generation override CLEARED.');
      console.log(JSON.stringify(await gw.getStatus(), null, 2));

    } else {
      console.log('Usage: node scripts/generation-override.js [status | enable <minutes> | clear]');
      process.exitCode = 2;
    }
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
