// server.js - Application Entry Point
require('dotenv').config();
const { getDb, closeDb, DB_FILE } = require('./db');
const app = require('./app');

// Environment Variables
const PORT = process.env.PORT || process.env.WEBSITES_PORT || 3001;

// SQLite Connection — opened eagerly so a bad path fails fast at boot rather
// than on the first request. NOTE: on Azure App Service the container
// filesystem is ephemeral, so accounts, diagram history and sessions are wiped
// on every restart and redeploy. See deployment/DEPLOYMENT-SQLITE.md.
try {
  getDb();
  console.log(`✓ SQLite connected (${DB_FILE})`);
  console.log('  ⚠️  Ephemeral store — accounts and history reset on container restart.');
} catch (err) {
  console.error('❌ SQLite connection error:', err);
  process.exit(1);
}

// Start Server
const server = app.listen(PORT, () => {
  console.log(`
╔════════════════════════════════════════════════════════════╗
║ Cloudstrucc Diagram Generator - Web Application           ║
╚════════════════════════════════════════════════════════════╝

✓ Server running on http://localhost:${PORT}
✓ API Server: ${process.env.API_URL || 'http://localhost:3000'}

Routes:
  GET    /              - Landing page
  GET    /login         - Login page
  GET    /register      - Registration page
  GET    /dashboard     - User dashboard
  GET    /generator     - Diagram generator
  GET    /my-diagrams   - User diagrams
`);
});

// Graceful Shutdown
process.on('SIGTERM', async () => {
  console.log('SIGTERM signal received: closing HTTP server');
  
  // Close HTTP server
  server.close(() => {
    console.log('HTTP server closed');
  });
  
  // Close the SQLite handle
  try {
    await closeDb();
    console.log('SQLite connection closed');
    process.exit(0);
  } catch (err) {
    console.error('Error closing SQLite connection:', err);
    process.exit(1);
  }
});

process.on('SIGINT', async () => {
  console.log('SIGINT signal received: closing HTTP server');
  
  // Close HTTP server
  server.close(() => {
    console.log('HTTP server closed');
  });
  
  // Close the SQLite handle
  try {
    await closeDb();
    console.log('SQLite connection closed');
    process.exit(0);
  } catch (err) {
    console.error('Error closing SQLite connection:', err);
    process.exit(1);
  }
});

// Handle uncaught exceptions
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  process.exit(1);
});

process.on('unhandledRejection', (err) => {
  console.error('Unhandled Rejection:', err);
  process.exit(1);
});

module.exports = server;