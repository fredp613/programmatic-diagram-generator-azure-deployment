// services/sheetReader.js - read CSV and XLSX uploads into rows.
//
// WHY THIS IS NOT A LIBRARY
// -------------------------
// Both maintained npm readers reach this app through a dependency with an
// open advisory: `xlsx` carries an unfixed prototype-pollution report, and
// `exceljs` pulls in `unzipper`, whose Zip Slip bug is about archive entry
// names being used as paths. This parser is the whole job of this feature -
// it eats files that arrive from outside - so it does not take either.
//
// The entry names in the archive are never used as paths here. They are
// matched against a fixed list of the four parts an .xlsx keeps its data in,
// everything else is skipped, and nothing is ever written to disk: the bytes
// stay in a Buffer. That removes Zip Slip by construction rather than by
// patch level.
//
// Zip bombs are handled by three caps, below. A deflate stream that claims to
// expand past them is rejected rather than inflated.
const zlib = require('zlib');

const MAX_ENTRY_BYTES = 64 * 1024 * 1024;   // one part, uncompressed
const MAX_TOTAL_BYTES = 96 * 1024 * 1024;   // all parts together
const MAX_ENTRIES     = 2048;               // central directory records
const MAX_ROWS        = 20000;
const MAX_COLS        = 256;

// The only parts we read. An entry not on this list is skipped unopened.
const WANTED = {
  workbook:  'xl/workbook.xml',
  strings:   'xl/sharedStrings.xml',
  styles:    'xl/styles.xml'
  // worksheets are matched by prefix, below
};
const SHEET_PREFIX = 'xl/worksheets/';

/* ---------------------------------------------------------------- ZIP ---- */

function findEndOfCentralDirectory(buf) {
  // The EOCD is last, but a comment may follow it, so scan back from the end.
  const MIN = 22;
  const from = Math.max(0, buf.length - 65557);   // 64K comment + EOCD
  for (let i = buf.length - MIN; i >= from; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

function readEntries(buf) {
  const eocd = findEndOfCentralDirectory(buf);
  if (eocd < 0) throw new Error('That does not look like a spreadsheet file.');

  let count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  if (count > MAX_ENTRIES) throw new Error('That spreadsheet has too many parts to read safely.');

  const entries = [];
  for (let i = 0; i < count; i++) {
    if (offset + 46 > buf.length) break;
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method   = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const rawSize  = buf.readUInt32LE(offset + 24);
    const nameLen  = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const cmtLen   = buf.readUInt16LE(offset + 32);
    const localAt  = buf.readUInt32LE(offset + 42);
    const name     = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
    entries.push({ name, method, compSize, rawSize, localAt });
    offset += 46 + nameLen + extraLen + cmtLen;
  }
  return entries;
}

function inflateEntry(buf, entry, budget) {
  if (entry.rawSize > MAX_ENTRY_BYTES || entry.rawSize > budget.left) {
    throw new Error('That spreadsheet expands to more data than this tool will read.');
  }
  const at = entry.localAt;
  if (at + 30 > buf.length || buf.readUInt32LE(at) !== 0x04034b50) {
    throw new Error('That spreadsheet file is damaged.');
  }
  const nameLen = buf.readUInt16LE(at + 26);
  const extraLen = buf.readUInt16LE(at + 28);
  const start = at + 30 + nameLen + extraLen;
  const slice = buf.subarray(start, start + entry.compSize);

  let out;
  if (entry.method === 0) out = Buffer.from(slice);
  else if (entry.method === 8) {
    out = zlib.inflateRawSync(slice, { maxOutputLength: Math.min(MAX_ENTRY_BYTES, budget.left) });
  } else {
    throw new Error('That spreadsheet uses a compression this tool cannot read.');
  }
  budget.left -= out.length;
  if (budget.left < 0) throw new Error('That spreadsheet is larger than this tool will read.');
  return out.toString('utf8');
}

/* ---------------------------------------------------------------- XML ---- */

function decodeXmlText(s) {
  return s.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
          .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
          .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
          .replace(/&amp;/g, '&');
}

// <si> may be one <t>, or several <r><t> runs that join into one string.
function parseSharedStrings(xml) {
  if (!xml) return [];
  const out = [];
  const si = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = si.exec(xml)) !== null) {
    let text = '';
    const t = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = t.exec(m[1])) !== null) text += decodeXmlText(tm[1]);
    out.push(text);
  }
  return out;
}

// Built-in numeric formats that mean "a date", plus any custom format whose
// code contains a date token. Without this every date reads as 45678.
const BUILTIN_DATE_IDS = new Set([14,15,16,17,18,19,20,21,22,27,30,36,45,46,47,50,57]);

function parseStyles(xml) {
  if (!xml) return [];
  const dateFmtIds = new Set(BUILTIN_DATE_IDS);
  const numFmt = /<numFmt\b[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g;
  let m;
  while ((m = numFmt.exec(xml)) !== null) {
    const code = decodeXmlText(m[2]).replace(/\[[^\]]*\]/g, '').replace(/"[^"]*"/g, '');
    if (/[dmyh]/i.test(code) && /[dy]/i.test(code)) dateFmtIds.add(Number(m[1]));
  }
  const cellXfs = xml.match(/<cellXfs\b[\s\S]*?<\/cellXfs>/);
  if (!cellXfs) return [];
  const ids = [];
  const xf = /<xf\b[^>]*numFmtId="(\d+)"[^>]*>/g;
  while ((m = xf.exec(cellXfs[0])) !== null) ids.push(dateFmtIds.has(Number(m[1])));
  return ids;
}

// Excel's day 0 is 1899-12-30 (its 1900 leap-year bug is already baked in).
function serialToDate(n) {
  const ms = Math.round((n - 25569) * 86400 * 1000);
  const d = new Date(ms);
  if (!isFinite(d.getTime())) return null;
  return n % 1 === 0 ? d.toISOString().slice(0, 10) : d.toISOString().slice(0, 19).replace('T', ' ');
}

function colIndex(ref) {           // "BC12" -> 54
  let n = 0;
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}

function parseSheet(xml, strings, dateFlags) {
  const rows = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml)) !== null && rows.length < MAX_ROWS) {
    const cells = [];
    const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(rm[1])) !== null) {
      const attrs = cm[1] || '';
      const body = cm[2] || '';
      const refM = /r="([A-Z]+\d+)"/.exec(attrs);
      const idx = refM ? colIndex(refM[1]) : cells.length;
      if (idx >= MAX_COLS) continue;
      const type = (/t="([^"]+)"/.exec(attrs) || [])[1] || 'n';
      const styleId = Number((/s="(\d+)"/.exec(attrs) || [])[1] || -1);

      let value = null;
      if (type === 'inlineStr') {
        const t = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(body);
        value = t ? decodeXmlText(t[1]) : '';
      } else {
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body);
        const raw = v ? decodeXmlText(v[1]) : '';
        if (raw === '') value = null;
        else if (type === 's') value = strings[Number(raw)] != null ? strings[Number(raw)] : '';
        else if (type === 'b') value = raw === '1';
        else if (type === 'e') value = null;                  // an error cell is empty data
        else if (type === 'str') value = raw;
        else {
          const num = Number(raw);
          value = Number.isFinite(num)
            ? (dateFlags[styleId] ? serialToDate(num) : num)
            : raw;
        }
      }
      while (cells.length < idx) cells.push(null);
      cells[idx] = value;
    }
    rows.push(cells);
  }
  return rows;
}

/* --------------------------------------------------------------- CSV ----- */

// A real CSV reader: quoted fields, embedded commas, newlines and "" escapes.
// A split(',') here would quietly corrupt every address column it ever met.
function parseCsv(text, delimiter) {
  const d = delimiter || sniffDelimiter(text);
  const rows = [];
  let row = [], field = '', quoted = false, i = 0;
  if (text.charCodeAt(0) === 0xFEFF) i = 1;               // strip the BOM
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"') { quoted = true; i++; continue; }
    if (ch === d)   { row.push(field); field = ''; i++; continue; }
    if (ch === '\r') { i++; continue; }
    if (ch === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
      if (rows.length >= MAX_ROWS) return rows;
      i++; continue;
    }
    field += ch; i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function sniffDelimiter(text) {
  const line = text.split(/\r?\n/).find(l => l.trim()) || '';
  const counts = [[',', 0], [';', 0], ['\t', 0], ['|', 0]].map(([c]) => {
    let n = 0, q = false;
    for (const ch of line) {
      if (ch === '"') q = !q;
      else if (ch === c && !q) n++;
    }
    return [c, n];
  });
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ',';
}

/* ------------------------------------------------------------- shape ----- */

function coerce(value) {
  if (value == null) return null;
  if (typeof value !== 'string') return value;
  const s = value.trim();
  if (s === '') return null;
  // A spreadsheet gives a real boolean; a CSV gives the word. Without this a
  // column exported as CSV types as text and prints "true" in a document,
  // while the same column from XLSX prints "Yes". Only the unambiguous
  // spellings count - "Y", "T" and "0" are too often something else.
  if (/^(true|false)$/i.test(s)) return s.toLowerCase() === 'true';
  if (/^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n) && String(n).length <= s.length + 1) return n;
  }
  // Grouped numbers, both conventions. "1,234.56" and "1.234,56" are the same
  // amount written by different countries, and guessing from the file's
  // delimiter is not enough - the shape says which separator is the decimal
  // one. Reading "1 234,56" as 123456 is a hundredfold error in a column of
  // money, so this is decided by rule rather than by stripping punctuation.
  if (/^-?[\d][\d\s.,\u00a0']*$/.test(s)) {
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    let decimal = null;
    if (lastComma >= 0 && lastDot >= 0) {
      decimal = lastComma > lastDot ? ',' : '.';           // the rightmost wins
    } else if (lastComma >= 0) {
      // Exactly three digits after the only comma, in a grouped shape, is
      // thousands ("1,234"); anything else is a decimal comma ("1,5").
      decimal = /^-?\d{1,3}(,\d{3})+$/.test(s) ? null : ',';
    } else if (lastDot >= 0) {
      decimal = /^-?\d{1,3}(\.\d{3})+$/.test(s) ? null : '.';
    }
    let digits = s.replace(/[\s\u00a0']/g, '');
    digits = decimal === ','
      ? digits.replace(/\./g, '').replace(',', '.')
      : digits.replace(/,/g, '');
    const n = Number(digits);
    if (Number.isFinite(n)) return n;
  }
  if (/^-?\d+(\.\d+)?%$/.test(s)) {
    const n = Number(s.slice(0, -1));
    if (Number.isFinite(n)) return n / 100;
  }
  return s;
}

function kindOf(values) {
  const seen = values.filter(v => v !== null && v !== '');
  if (!seen.length) return 'empty';
  if (seen.every(v => typeof v === 'number')) return 'number';
  if (seen.every(v => typeof v === 'boolean')) return 'boolean';
  if (seen.every(v => typeof v === 'string' &&
      /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2})?/.test(v))) return 'date';
  return 'text';
}

// Turn a grid into named columns. The first non-empty row is the header when it
// is all text and the row under it is not - otherwise columns are named by
// position, because a sheet whose first row is already data is common.
function toDataset(grid) {
  const rows = grid.filter(r => r.some(c => c !== null && c !== ''));
  if (!rows.length) return { columns: [], rows: [] };

  const width = Math.min(MAX_COLS, Math.max(...rows.map(r => r.length)));
  const pad = r => Array.from({ length: width }, (_, i) => (i < r.length ? coerce(r[i]) : null));
  const body = rows.map(pad);

  const first = body[0];
  const second = body[1];
  const headerLooksLikeText = first.every(v => v === null || typeof v === 'string');
  const bodyHasNonText = !second || second.some(v => typeof v === 'number' || typeof v === 'boolean');
  const hasHeader = headerLooksLikeText && bodyHasNonText && first.some(v => v !== null);

  const names = hasHeader
    ? first.map((v, i) => (v == null || String(v).trim() === '' ? `Column ${i + 1}` : String(v).trim()))
    : first.map((_, i) => `Column ${i + 1}`);

  // Duplicate headers break every lookup downstream, so make them unique.
  const used = new Map();
  const unique = names.map(n => {
    const seen = used.get(n) || 0;
    used.set(n, seen + 1);
    return seen ? `${n} (${seen + 1})` : n;
  });

  const dataRows = hasHeader ? body.slice(1) : body;
  const columns = unique.map((name, i) => ({
    name,
    kind: kindOf(dataRows.map(r => r[i]))
  }));
  return { columns, rows: dataRows };
}

/* -------------------------------------------------------------- read ----- */

function readCsv(buffer, delimiter) {
  return toDataset(parseCsv(buffer.toString('utf8'), delimiter));
}

function readXlsx(buffer, sheetName) {
  const entries = readEntries(buffer);
  const budget = { left: MAX_TOTAL_BYTES };
  const byName = new Map(entries.map(e => [e.name, e]));

  const get = name => (byName.has(name) ? inflateEntry(buffer, byName.get(name), budget) : '');
  const strings = parseSharedStrings(get(WANTED.strings));
  const dateFlags = parseStyles(get(WANTED.styles));

  // Sheet order and names come from workbook.xml; the parts themselves are
  // matched by a fixed prefix, never by a path taken from the archive.
  const workbook = get(WANTED.workbook);
  const sheetMeta = [];
  const sre = /<sheet\b[^>]*name="([^"]*)"[^>]*r:id="rId(\d+)"/g;
  let sm;
  while ((sm = sre.exec(workbook)) !== null) {
    sheetMeta.push({ name: decodeXmlText(sm[1]), rid: Number(sm[2]) });
  }

  const sheetParts = entries
    .filter(e => e.name.startsWith(SHEET_PREFIX) && e.name.endsWith('.xml'))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  if (!sheetParts.length) throw new Error('That spreadsheet has no sheets this tool can read.');

  const names = sheetMeta.length === sheetParts.length
    ? sheetMeta.map(s => s.name)
    : sheetParts.map((_, i) => `Sheet ${i + 1}`);

  let pick = 0;
  if (sheetName) {
    const at = names.findIndex(n => n.toLowerCase() === String(sheetName).toLowerCase());
    if (at >= 0) pick = at;
  }
  const xml = inflateEntry(buffer, sheetParts[pick], budget);
  const data = toDataset(parseSheet(xml, strings, dateFlags));
  return Object.assign(data, { sheetNames: names, sheet: names[pick] });
}

function read(buffer, filename, options) {
  const opts = options || {};
  const name = String(filename || '').toLowerCase();
  const isZip = buffer.length > 4 && buffer.readUInt32LE(0) === 0x04034b50;
  if (name.endsWith('.xlsx') || name.endsWith('.xlsm') || isZip) {
    if (name.endsWith('.xls') && !isZip) {
      throw new Error('That is an old .xls file. Save it as .xlsx or .csv and try again.');
    }
    return readXlsx(buffer, opts.sheet);
  }
  return readCsv(buffer, opts.delimiter);
}

module.exports = { read, readCsv, readXlsx, parseCsv, toDataset, MAX_ROWS };
