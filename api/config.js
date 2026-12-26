// config.js - API Server Configuration
require('dotenv').config();
const path = require('path');

module.exports = {
  server: {
    port: process.env.PORT || 3000,
    host: process.env.HOST || '0.0.0.0'
  },

  database: {
    // SQLite file path. NOTE: on Azure App Service the container filesystem is
    // EPHEMERAL — this database is wiped on every restart, redeploy and scale
    // event. That is a deliberate choice for this deployment (see
    // deployment/DEPLOYMENT-SQLITE.md); point SQLITE_PATH at a persistent volume
    // if you ever need the data to survive.
    file: process.env.SQLITE_PATH || path.join(__dirname, 'data', 'diagram-generator.db'),
    usageCollection: 'usage',
    queueCollection: 'queue',
    settingsCollection: 'settings'
  },

  jwt: {
    secret: process.env.JWT_SECRET || 'your-super-secret-jwt-key-change-this-in-production',
    expiresIn: '30d'
  },

  rateLimit: {
    free: 10,      // requests per day
    standard: 100,
    pro: 500,
    enterprise: 10000
  },

  queue: {
    maxSize: 1000,
    processingTimeout: 300000  // 5 minutes
  },

  // Model backend: Azure AI Foundry (Azure OpenAI), authenticated with Entra ID.
  // There is no API key — the container's managed identity holds the
  // "Cognitive Services OpenAI User" role on the Foundry account.
  azureOpenAI: {
    endpoint: process.env.AZURE_OPENAI_ENDPOINT,
    deployment: process.env.AZURE_OPENAI_DEPLOYMENT || 'gpt-5-nano',
    apiVersion: process.env.AZURE_OPENAI_API_VERSION || '2024-12-01-preview'
  },

  // Generation window: protect the day-to-day site during business hours.
  // Generation is paused between businessStart and businessEnd (local `timezone`)
  // and runs overnight; an admin override can temporarily re-open it.
  // Ottawa/Ontario => America/Toronto (Eastern; DST handled automatically).
  generation: {
    // Off unless asked for: see api/docs/GENERATION-WINDOW.md. Defaulting it
    // on meant every environment without the env var set — a local dev run,
    // a fresh deployment — silently queued afternoon work for the evening.
    enabled: (process.env.GENERATION_WINDOW_ENABLED || 'false') === 'true',
    businessStart: process.env.GENERATION_BUSINESS_START || '07:00',
    businessEnd: process.env.GENERATION_BUSINESS_END || '19:00',
    timezone: process.env.GENERATION_TZ || 'America/Toronto',
    settingsCollection: 'settings',
    maxOverrideMinutes: parseInt(process.env.GENERATION_MAX_OVERRIDE_MIN || '720', 10)
  },

  // Admin controls (override command / admin endpoints). No key set => admin API disabled.
  admin: {
    key: process.env.ADMIN_KEY || null
  }
};