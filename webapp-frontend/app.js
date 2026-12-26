// app.js - Express Application Configuration
const express = require('express');
const { engine } = require('express-handlebars');
const session = require('express-session');
const SqliteSessionStore = require('./db/SqliteSessionStore');
const passport = require('passport');
const flash = require('connect-flash');
const methodOverride = require('method-override');
const morgan = require('morgan');
const helmet = require('helmet');
const compression = require('compression');
const path = require('path');

const app = express();

// App Service (and any reverse proxy) terminates TLS and forwards over HTTP with
// X-Forwarded-*. Without this, req.ip is the proxy's address for every visitor, so
// express-rate-limit buckets all users together and one busy client can rate-limit
// everyone. Also required if the session cookie is ever switched to secure: true.
app.set('trust proxy', 1);

// Security & Compression
app.use(helmet({
  contentSecurityPolicy: false // Allow CDN resources
}));
app.use(compression());

// Logging
if (process.env.NODE_ENV !== 'production') {
  app.use(morgan('dev'));
}

// Body Parser
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Method Override for PUT/DELETE
app.use(methodOverride('_method'));

// Static Files
app.use(express.static(path.join(__dirname, 'public')));

// Handlebars Configuration
app.engine('hbs', engine({
  extname: 'hbs',
  defaultLayout: 'main',
  layoutsDir: path.join(__dirname, 'views/layouts'),
  partialsDir: path.join(__dirname, 'views/partials'),
  runtimeOptions: {
    allowProtoPropertiesByDefault: true,
    allowProtoMethodsByDefault: true
  },
  helpers: {
    /* {{t 'nav.dashboard'}} — the interface string for this request's locale.
     * The locale rides on the render context (res.locals.locale), set by the
     * i18n middleware, so a helper needs no request of its own. Returns a plain
     * string, never a SafeString: an interpolated value is escaped by
     * Handlebars like any other, so a name carrying markup stays text. */
    /* {{tier user.tier}} — a plan name ('free', 'standard', 'pro') as a word
     * in the reader's language. It is a stored value, not an interface string,
     * so it cannot be a plain {{t}} call with a literal key; an unknown plan
     * renders as it is stored rather than disappearing. */
    tier: function (value, options) {
      const raw = String(value == null ? '' : value);
      if (!raw) return '';
      const locale = (options && options.data && options.data.root && options.data.root.locale) || 'en';
      const key = 'common.plan' + raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
      const out = require('./services/i18n').translate(locale, key);
      return out === key ? raw : out;
    },

    t: function (key, options) {
      const i18n = require('./services/i18n');
      const root = (options && options.data && options.data.root) || {};
      const vars = (options && options.hash && Object.keys(options.hash).length)
        ? options.hash : null;
      return i18n.translate(root.locale || i18n.DEFAULT, key, vars);
    },
    // Format date helper. The locale decides the month name and the order:
    // "26 décembre 2026", not "December 26, 2026", for a French reader.
    formatDate: function (date, options) {
      const root = (options && options.data && options.data.root) || {};
      const tag = root.locale === 'fr' ? 'fr-CA' : 'en-US';
      const d = new Date(date);
      if (isNaN(d.getTime())) return '';
      return d.toLocaleDateString(tag, {
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      });
    },
    // Truncate text helper
    truncate: (str, length) => {
      if (!str || typeof str !== 'string') return '';
      if (str.length > length) {
        return str.substring(0, length) + '...';
      }
      return str;
    },
    // JSON stringify helper
    json: (context) => {
      return JSON.stringify(context);
    },
    // Equality helper
    eq: (a, b) => a === b,
    // The footer's year, so it does not go stale in January.
    currentYear: () => new Date().getFullYear(),
    // Add helper for pagination
    add: (a, b) => a + b,
    // Conditional helper
    ifCond: (v1, operator, v2, options) => {
      switch (operator) {
        case '==':
          return (v1 == v2) ? options.fn(this) : options.inverse(this);
        case '===':
          return (v1 === v2) ? options.fn(this) : options.inverse(this);
        case '!=':
          return (v1 != v2) ? options.fn(this) : options.inverse(this);
        case '<':
          return (v1 < v2) ? options.fn(this) : options.inverse(this);
        case '<=':
          return (v1 <= v2) ? options.fn(this) : options.inverse(this);
        case '>':
          return (v1 > v2) ? options.fn(this) : options.inverse(this);
        case '>=':
          return (v1 >= v2) ? options.fn(this) : options.inverse(this);
        default:
          return options.inverse(this);
      }
    }
  }
}));

app.set('view engine', 'hbs');
app.set('views', path.join(__dirname, 'views'));

// SQLite session store, sharing the application's own database handle.
// Replaces the previous Mongo store, which could not work as written: app.js
// required `connect-mongodb-session` (never a dependency) as MongoDBStore but
// then called the undefined `MongoStore.create(...)`.
//
// On Azure App Service the container filesystem is ephemeral, so sessions do not
// survive a restart — users are simply signed out and log in again.
const { getDb, DB_FILE } = require('./db');
console.log('📦 Creating SQLite session store in', DB_FILE);

const store = new SqliteSessionStore({
  db: getDb(),
  table: 'sessions',
  ttl: 7 * 24 * 60 * 60 * 1000   // 7 days, matching the cookie maxAge below
});

store.on('error', function(error) {
  console.error('❌ Session store error:', error);
});

// Session Configuration with SQLite Store
console.log('🔐 Configuring session middleware...');
app.use(session({
  secret: process.env.SESSION_SECRET || 'cloudstrucc-diagram-generator-secret',
  resave: false,
  saveUninitialized: false,
  store: store,
  cookie: {
    maxAge: 1000 * 60 * 60 * 24 * 7, // 7 days
    httpOnly: true,
    secure: false, // process.env.NODE_ENV === 'production',
    sameSite: 'lax'
  },
  name: 'sessionId' // Custom name instead of default connect.sid
}));

console.log('✓ Session middleware configured');
console.log('Session config:', {
  secure: false,            // matches the cookie config above; App Service forwards
  sameSite: 'lax',          // plain HTTP to the container, so a secure cookie would
  name: 'sessionId',        // never be set without trust proxy + secure handling
  maxAge: '7 days'
});

// Passport Configuration
require('./config/passport')(passport);
app.use(passport.initialize());
app.use(passport.session());

// Language for the interface. After the session, because the choice is kept
// there; before the routes, so every render has `locale` and `t`.
app.use(require('./services/i18n').middleware);

// Flash Messages
app.use(flash());

// Global Variables
app.use((req, res, next) => {
  res.locals.success_msg = req.flash('success_msg');
  res.locals.error_msg = req.flash('error_msg');
  res.locals.error = req.flash('error');
  res.locals.user = req.user || null;
  next();
});

// Routes
app.use('/', require('./routes/index'));
app.use('/auth', require('./routes/auth'));
app.use('/diagrams', require('./routes/diagrams'));
app.use('/reports', require('./routes/reports'));
app.use('/projects', require('./routes/projects'));
app.use('/assist', require('./routes/assist'));
app.use('/builder', require('./routes/builder'));
app.use('/intake', require('./routes/intake'));

// 404 Handler
app.use((req, res) => {
  res.status(404).render('404', {
    title: `${req.t('errors.notFoundTitle')} - ${req.t('nav.brand')}`,
    layout: 'main'
  });
});

// Error Handler
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).render('error', {
    title: 'Error',
    error: process.env.NODE_ENV === 'development' ? err : {},
    layout: 'main'
  });
});

module.exports = app;