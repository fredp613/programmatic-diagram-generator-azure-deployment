/* Language for the interface: English and French.
 *
 * The locale is decided once per request, in this order:
 *   1. ?lang=fr on the URL      — the switcher, and a shareable link
 *   2. the session              — what the person last chose
 *   3. Accept-Language          — the browser's own preference
 *   4. English
 *
 * A key with no French translation falls back to the English string rather than
 * rendering the key: a page half in French reads badly, but a page showing
 * `nav.dashboard` is broken. Missing keys are logged once each in development
 * so they get found without failing a request in front of a user.
 */
const fs = require('fs');
const path = require('path');

const SUPPORTED = ['en', 'fr'];
const DEFAULT = 'en';

const CATALOGUE = {};
for (const code of SUPPORTED) {
  const file = path.join(__dirname, '..', 'locales', `${code}.json`);
  try {
    CATALOGUE[code] = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`i18n: could not load ${code}.json — ${err.message}`);
    CATALOGUE[code] = {};
  }
}

const warned = new Set();

function fromHeader(header) {
  if (!header) return null;
  // "fr-CA,fr;q=0.9,en;q=0.8" -> the first supported tag by weight
  const tags = String(header).split(',')
    .map((part) => {
      const [tag, ...params] = part.trim().split(';');
      const q = params.map((p) => p.trim())
        .find((p) => p.startsWith('q='));
      return { tag: tag.toLowerCase(), q: q ? parseFloat(q.slice(2)) || 0 : 1 };
    })
    .sort((a, b) => b.q - a.q);
  for (const { tag } of tags) {
    const base = tag.split('-')[0];
    if (SUPPORTED.includes(base)) return base;
  }
  return null;
}

/* Look a dotted key up in a catalogue. */
function lookup(cat, key) {
  let node = cat;
  for (const part of String(key).split('.')) {
    if (!node || typeof node !== 'object') return undefined;
    node = node[part];
  }
  return typeof node === 'string' ? node : undefined;
}

/* `t('a.b', { name: 'x' })` — {name} is replaced. Values are inserted as text
 * by Handlebars (the helper returns a plain string, not a SafeString), so a
 * name carrying markup cannot become markup. */
function translate(locale, key, vars) {
  let s = lookup(CATALOGUE[locale], key);
  if (s === undefined) {
    s = lookup(CATALOGUE[DEFAULT], key);
    if (s === undefined) {
      if (!warned.has(key)) {
        warned.add(key);
        console.warn(`i18n: no string for "${key}"`);
      }
      return key;
    }
    if (locale !== DEFAULT && !warned.has(locale + ':' + key)) {
      warned.add(locale + ':' + key);
      console.warn(`i18n: "${key}" has no ${locale} translation`);
    }
  }
  if (vars && typeof vars === 'object') {
    s = s.replace(/\{(\w+)\}/g, (m, name) =>
      (Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : m));
  }
  return s;
}

function middleware(req, res, next) {
  let locale = null;
  const asked = req.query && req.query.lang;
  if (asked && SUPPORTED.includes(String(asked))) {
    locale = String(asked);
    if (req.session) req.session.locale = locale;
  } else if (req.session && SUPPORTED.includes(req.session.locale)) {
    locale = req.session.locale;
  } else {
    locale = fromHeader(req.get('Accept-Language')) || DEFAULT;
  }

  req.locale = locale;
  res.locals.locale = locale;
  res.locals.isFr = locale === 'fr';
  res.locals.htmlLang = locale;
  res.locals.supportedLocales = SUPPORTED;
  // Keep the current path when switching, so the switcher does not throw the
  // person back to the home page from wherever they were.
  const base = (req.originalUrl || '/').split('?')[0];
  res.locals.localeLinks = SUPPORTED.map((code) => ({
    code,
    label: code === 'fr' ? 'FR' : 'EN',
    name: code === 'fr' ? 'Français' : 'English',
    active: code === locale,
    href: `${base}?lang=${code}`
  }));
  req.t = (key, vars) => translate(locale, key, vars);
  // The delete dialog lives in the layout, so every page can open it and every
  // page needs its strings. Putting them here beats adding them to twelve
  // render calls and forgetting the thirteenth.
  res.locals.deleteStrings = {
    thing: translate(locale, 'del.thing'),
    failed: translate(locale, 'del.failed')
  };
  res.locals.retryStrings = {
    working: translate(locale, 'diagrams.retryWorking'),
    failed: translate(locale, 'diagrams.retryFailed')
  };
  next();
}

module.exports = { middleware, translate, SUPPORTED, DEFAULT, CATALOGUE };
