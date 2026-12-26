#!/usr/bin/env node
/* Translation coverage: walk every page in French and fail on English.
 *
 * The earlier sweep only looked for leaking keys ("nav.dashboard" rendered
 * literally), so a page that was simply never translated passed it clean. This
 * checks the opposite thing: text that IS English.
 *
 * Two independent checks, because each misses what the other catches:
 *
 *   1. CATALOGUE. Any rendered string equal to an en.json value whose fr.json
 *      value differs is untranslated - the key exists, the template is not
 *      using it. Exact, no false positives.
 *   2. STOPWORDS. English function words that are not also French words. This
 *      catches English that was never added to the catalogue at all, which the
 *      first check cannot see.
 *
 * User-generated text (a diagram the test account named "System Overview
 * Diagram", the user's own name) is legitimately English and is skipped by
 * selector, not by guessing.
 *
 * Usage: node test/i18n-coverage.js [baseUrl]
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const BASE = process.argv[2] || 'http://localhost:3012';
const EMAIL = process.env.I18N_TEST_EMAIL || 'proj@example.com';
const PASSWORD = process.env.I18N_TEST_PASSWORD || 'UiTest!2026x';

const PUBLIC_PAGES = ['/', '/features', '/examples', '/pricing', '/docs',
                      '/auth/login', '/auth/register', '/no-such-page-404'];
const PRIVATE_PAGES = ['/dashboard', '/diagrams/generator', '/diagrams/my-diagrams',
                       '/projects', '/reports', '/intake', '/builder'];

/* Where the app renders text the USER wrote. Skipped wholesale: a project
 * called "Target architecture" is not a translation bug. */
const USER_CONTENT = [
  '[data-user-content]', '.rp-diagram-title', '.diagram-title', '.project-title',
  '.report-title', '.card-title a', 'code', 'pre', '.ag-lang', '.badge-cloud',
  '[data-testid="user-name"]'
];

/* English function words with no French homograph. "section", "page", "format",
 * "options", "contact", "message", "simple", "service" and the like are words in
 * both languages and are deliberately absent -- as are "file" and "files",
 * which are French for a queue and flagged the correct translation of
 * "Queued". */
const STOPWORDS = [
  'the','your','yours','and','with','from','about','into','that','this','these','those',
  'what','which','when','where','here','there','every','each','both','more','most','very',
  'you','our','their','its','has','have','had','been','being','will','would','should',
  'could','can','cannot','must','make','makes','made','get','gets','got','give','gives',
  'take','takes','want','wants','need','needs','know','knows','see','sees','show','shows',
  'add','adds','new','old','any','all','some','none','other','another','same','own',
  'then','than','also','just','only','even','still','never','always','again','back',
  'download','upload','settings','remember','create','created','generate','generated',
  'delete','deleted','export','exported','import','imported','save','saved','search',
  'start','started','starting','choose','chosen','write','written','read','built','build',
  'ready','coming','soon','free','paid','month','monthly','annual','yearly','day','days',
  'week','weeks','year','years','today','yesterday','tomorrow','first','last','next',
  'previous','sign','login','logout','password','email','name','names',
  'folder','open','close','cancel','submit','continue','learn','view','views','help'
];
const STOP_RE = new RegExp('\\b(' + STOPWORDS.join('|') + ')\\b', 'i');

function flatten(obj, prefix = '') {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object') Object.assign(out, flatten(v, prefix + k + '.'));
    else out[prefix + k] = String(v);
  }
  return out;
}

async function main() {
  const dir = path.join(__dirname, '..', 'locales');
  const en = flatten(JSON.parse(fs.readFileSync(path.join(dir, 'en.json'), 'utf8')));
  const fr = flatten(JSON.parse(fs.readFileSync(path.join(dir, 'fr.json'), 'utf8')));

  const missing = Object.keys(en).filter(k => !(k in fr));
  const extra = Object.keys(fr).filter(k => !(k in en));
  if (missing.length || extra.length) {
    console.log(`✗ catalogue parity: ${missing.length} missing in fr, ${extra.length} extra`);
    if (missing.length) console.log('  missing:', missing.slice(0, 10).join(', '));
    if (extra.length) console.log('  extra:  ', extra.slice(0, 10).join(', '));
  } else {
    console.log(`✓ catalogue parity: ${Object.keys(en).length} keys`);
  }

  /* An English string that is deliberately identical in French - a brand name,
   * "Documentation", "Options" - is not a finding. Only keys whose two values
   * actually differ are evidence that the template should have translated. */
  const translated = new Map();
  for (const [k, v] of Object.entries(en)) {
    if (fr[k] && fr[k] !== v && v.length > 3) translated.set(v, { key: k, fr: fr[k] });
  }
  /* Every French string the catalogue defines. A rendered string equal to one
   * of these IS the French, so no word-level heuristic gets a say over it:
   * "En file d'attente" is the translation of "Queued" and contains the
   * English-looking "file", which is also an ordinary French noun. Checking
   * the catalogue first makes the stopword list's false positives harmless
   * instead of something to work around by rewording the French. */
  const french = new Set(Object.values(fr).filter(v => typeof v === 'string'));

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(e.message));

  const findings = [];
  let checked = 0;

  async function sweep(route) {
    const resp = await page.goto(`${BASE}${route}?lang=fr`, { waitUntil: 'domcontentloaded' })
      .catch(e => ({ status: () => 'ERR ' + e.message }));
    await page.waitForTimeout(600);
    checked++;

    const strings = await page.evaluate(sel => {
      const skip = new Set();
      for (const s of sel) {
        for (const el of document.querySelectorAll(s)) {
          skip.add(el);
          for (const d of el.querySelectorAll('*')) skip.add(d);
        }
      }
      const seen = new Map();
      const push = (text, where) => {
        const t = (text || '').replace(/\s+/g, ' ').trim();
        if (t.length > 3 && t.length < 200 && !seen.has(t)) seen.set(t, where);
      };
      for (const el of document.querySelectorAll('*')) {
        if (skip.has(el)) continue;
        if (el.tagName === 'OPTGROUP') { push(el.label, 'optgroup'); continue; }
        for (const attr of ['placeholder', 'title', 'aria-label', 'alt']) {
          if (el.hasAttribute(attr)) push(el.getAttribute(attr), attr);
        }
        // leaf text only: an ancestor would report its children's text again
        if (el.children.length === 0) push(el.textContent, el.tagName.toLowerCase());
      }
      return [...seen].map(([text, where]) => ({ text, where }));
    }, USER_CONTENT);

    const hits = [];
    for (const { text, where } of strings) {
      const cat = translated.get(text);
      if (cat) { hits.push({ text, where, why: `untranslated (${cat.key})` }); continue; }
      // a string the French catalogue defines is French by definition
      if (french.has(text)) continue;
      // accented characters mean it is already French
      if (/[éèêëàâçîïôûùœæÉÈÀÇ]/.test(text)) continue;
      const m = text.match(STOP_RE);
      if (m) hits.push({ text, where, why: `English word "${m[1]}"` });
    }

    const status = typeof resp.status === 'function' ? resp.status() : '?';
    if (hits.length) {
      findings.push({ route, hits });
      console.log(`✗ ${route} (${status}) — ${hits.length} English string(s)`);
      for (const h of hits.slice(0, 200)) {
        console.log(`    [${h.where}] ${JSON.stringify(h.text.slice(0, 72))}  ← ${h.why}`);
      }
      if (false) console.log(`    … and ${hits.length - 6} more`);
    } else {
      console.log(`✓ ${route} (${status})`);
    }
  }

  console.log('\n— public pages —');
  for (const r of PUBLIC_PAGES) await sweep(r);

  console.log('\n— signed in —');
  await page.goto(`${BASE}/auth/login?lang=fr`, { waitUntil: 'domcontentloaded' });
  await page.fill('#email', EMAIL);
  await page.fill('#password', PASSWORD);
  await page.click('button[type=submit]');
  await page.waitForTimeout(1800);
  for (const r of PRIVATE_PAGES) await sweep(r);

  await browser.close();

  const total = findings.reduce((n, f) => n + f.hits.length, 0);
  console.log(`\n=== ${checked} pages | ${findings.length} with English | ${total} strings | ` +
              `${pageErrors.length} page errors ===`);
  if (pageErrors.length) console.log(pageErrors.slice(0, 3));
  process.exit(total || pageErrors.length || missing.length || extra.length ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(2); });
