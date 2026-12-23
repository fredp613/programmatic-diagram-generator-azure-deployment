// db/index.js — single shared SQLite handle for the webapp.
//
// EPHEMERAL BY DESIGN: on Azure App Service the container filesystem is wiped on
// every restart, redeploy and scale event, so user accounts, diagram history and
// sessions reset. Point SQLITE_PATH at a persistent volume if that ever needs to
// change. See deployment/DEPLOYMENT-SQLITE.md.

const path = require('path');
const { openDatabase } = require('./sqlite');

const DB_FILE = process.env.SQLITE_PATH
  || path.join(__dirname, '..', 'data', 'diagram-generator-web.db');

let handle = null;

/** Open the database on first use and reuse it thereafter. */
function getDb() {
  if (!handle) handle = openDatabase(DB_FILE);
  return handle;
}

async function closeDb() {
  if (handle) { await handle.close(); handle = null; }
}

module.exports = { getDb, closeDb, DB_FILE };
