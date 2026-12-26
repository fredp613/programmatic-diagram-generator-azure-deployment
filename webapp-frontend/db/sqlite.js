// db/sqlite.js — minimal MongoDB-compatible document store backed by SQLite.
//
// (Shared design with api/db/sqlite.js. The two packages are independently
// runnable with separate package.json files — see AGENTS.md — so the file is
// duplicated rather than imported across package boundaries.)
//
// WHY A SHIM: the API only ever used a narrow slice of the Mongo driver —
// equality / $gte / $lte / $in filters, $set updates with { upsert: true },
// .find().sort().toArray(), insertOne and createIndex. Reproducing exactly that
// surface lets services/generationWindow.js and services/queueManager.js keep
// their original call sites, so the subtle business-hours / DST logic is not
// rewritten (and therefore not re-broken) as part of a storage swap.
//
// STORAGE MODEL: one table per collection, each row { _id TEXT PK, data TEXT }
// where `data` is the JSON document. Fields are queried with json_extract(), and
// createIndex() builds real expression indexes over them.
//
// DATES: Date instances are serialised to ISO-8601 strings on write. ISO strings
// compare lexicographically in the same order as chronologically, so $gte/$lte
// range filters and .sort() on a date field behave exactly as they did on Mongo.
// Readers that do `new Date(doc.someField)` are unaffected.
//
// NOT IMPLEMENTED: aggregate(). Nothing in the webapp used it. Calling it throws
// a clear error rather than silently returning nothing.
//
// In the webapp this store sits underneath db/model.js, which re-creates the
// small slice of the Mongoose Model/Document API that the routes already call.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Recursively convert Date -> ISO string so documents are JSON-round-trippable. */
function serialise(value) {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(serialise);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = serialise(v);
    }
    return out;
  }
  return value;
}

/** SQLite has no boolean type; json_extract yields 1/0. Normalise comparands. */
function bindable(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return JSON.stringify(serialise(value));
  return value;
}

/** A field reference becomes either the _id column or a json_extract() expression. */
function fieldExpr(field) {
  if (field === '_id') return '_id';
  // Guard against injection via field names: only allow safe identifier chars.
  if (!/^[A-Za-z0-9_.]+$/.test(field)) {
    throw new Error(`Unsupported field name in filter: ${field}`);
  }
  return `json_extract(data, '$.${field}')`;
}

/**
 * Translate a Mongo-style filter into a SQL WHERE clause + bind params.
 * Supported: implicit equality, $eq, $ne, $gt, $gte, $lt, $lte, $in, $nin, $exists.
 */
function buildWhere(filter = {}) {
  const clauses = [];
  const params = [];

  for (const [field, condition] of Object.entries(filter)) {
    if (field === '$or' || field === '$and') {
      const parts = (condition || []).map((sub) => {
        const built = buildWhere(sub);
        params.push(...built.params);
        return `(${built.sql})`;
      });
      if (parts.length) clauses.push(`(${parts.join(field === '$or' ? ' OR ' : ' AND ')})`);
      continue;
    }

    const expr = fieldExpr(field);

    if (condition !== null && typeof condition === 'object' && !Array.isArray(condition)
        && !(condition instanceof Date)
        && Object.keys(condition).some((k) => k.startsWith('$'))) {
      for (const [op, operand] of Object.entries(condition)) {
        switch (op) {
          case '$eq':  clauses.push(`${expr} = ?`);  params.push(bindable(operand)); break;
          case '$ne':  clauses.push(`(${expr} IS NULL OR ${expr} != ?)`); params.push(bindable(operand)); break;
          case '$gt':  clauses.push(`${expr} >  ?`); params.push(bindable(operand)); break;
          case '$gte': clauses.push(`${expr} >= ?`); params.push(bindable(operand)); break;
          case '$lt':  clauses.push(`${expr} <  ?`); params.push(bindable(operand)); break;
          case '$lte': clauses.push(`${expr} <= ?`); params.push(bindable(operand)); break;
          case '$in': {
            const list = Array.isArray(operand) ? operand : [operand];
            if (!list.length) { clauses.push('0 = 1'); break; }
            clauses.push(`${expr} IN (${list.map(() => '?').join(', ')})`);
            params.push(...list.map(bindable));
            break;
          }
          case '$nin': {
            const list = Array.isArray(operand) ? operand : [operand];
            if (!list.length) break;
            clauses.push(`(${expr} IS NULL OR ${expr} NOT IN (${list.map(() => '?').join(', ')}))`);
            params.push(...list.map(bindable));
            break;
          }
          case '$exists':
            clauses.push(operand ? `${expr} IS NOT NULL` : `${expr} IS NULL`);
            break;
          default:
            throw new Error(`Unsupported query operator: ${op}`);
        }
      }
    } else {
      if (condition === null) clauses.push(`${expr} IS NULL`);
      else { clauses.push(`${expr} = ?`); params.push(bindable(condition)); }
    }
  }

  return { sql: clauses.length ? clauses.join(' AND ') : '1 = 1', params };
}

/** Apply $set / $unset / $inc (or a replacement document) to a plain object. */
function applyUpdate(existing, update) {
  const hasOperators = Object.keys(update).some((k) => k.startsWith('$'));
  if (!hasOperators) return { ...update };

  const next = { ...existing };
  for (const [op, payload] of Object.entries(update)) {
    switch (op) {
      case '$set':
        for (const [k, v] of Object.entries(payload)) next[k] = v;
        break;
      case '$unset':
        for (const k of Object.keys(payload)) delete next[k];
        break;
      case '$inc':
        for (const [k, v] of Object.entries(payload)) next[k] = (next[k] || 0) + v;
        break;
      case '$setOnInsert':
        break; // handled by the caller on the insert path
      default:
        throw new Error(`Unsupported update operator: ${op}`);
    }
  }
  return next;
}

/** Equality fields of a filter seed an upserted document (Mongo does the same). */
function seedFromFilter(filter = {}) {
  const seed = {};
  for (const [field, condition] of Object.entries(filter)) {
    if (field.startsWith('$')) continue;
    const isOperatorObject = condition !== null && typeof condition === 'object'
      && !Array.isArray(condition) && !(condition instanceof Date)
      && Object.keys(condition).some((k) => k.startsWith('$'));
    if (!isOperatorObject) seed[field] = condition;
  }
  return seed;
}

class Cursor {
  constructor(collection, filter) {
    this.collection = collection;
    this.filter = filter;
    this._sort = null;
    this._limit = null;
    this._skip = 0;
  }
  sort(spec) { this._sort = spec; return this; }
  limit(n) { this._limit = n; return this; }
  skip(n) { this._skip = n; return this; }

  async toArray() {
    const { sql: where, params } = buildWhere(this.filter);
    let sql = `SELECT _id, data FROM "${this.collection.name}" WHERE ${where}`;

    if (this._sort && Object.keys(this._sort).length) {
      const order = Object.entries(this._sort)
        .map(([field, dir]) => `${fieldExpr(field)} ${Number(dir) < 0 ? 'DESC' : 'ASC'}`);
      sql += ` ORDER BY ${order.join(', ')}`;
    }
    if (this._limit != null) sql += ` LIMIT ${Number(this._limit)}`;
    if (this._skip) sql += `${this._limit == null ? ' LIMIT -1' : ''} OFFSET ${Number(this._skip)}`;

    return this.collection.db.prepare(sql).all(...params).map(Collection.hydrate);
  }

  async forEach(fn) { (await this.toArray()).forEach(fn); }
}

class Collection {
  constructor(db, name) {
    if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error(`Unsafe collection name: ${name}`);
    this.db = db;
    this.name = name;
    db.exec(`CREATE TABLE IF NOT EXISTS "${name}" (_id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
  }

  static hydrate(row) {
    if (!row) return null;
    const doc = JSON.parse(row.data);
    doc._id = row._id;
    return doc;
  }

  async insertOne(doc) {
    const _id = doc._id != null ? String(doc._id) : crypto.randomUUID();
    const body = serialise({ ...doc });
    delete body._id;
    this.db.prepare(`INSERT INTO "${this.name}" (_id, data) VALUES (?, ?)`)
      .run(_id, JSON.stringify(body));
    return { acknowledged: true, insertedId: _id };
  }

  async insertMany(docs) {
    const insertAll = this.db.transaction((items) => items.map((d) => {
      const _id = d._id != null ? String(d._id) : crypto.randomUUID();
      const body = serialise({ ...d });
      delete body._id;
      this.db.prepare(`INSERT INTO "${this.name}" (_id, data) VALUES (?, ?)`)
        .run(_id, JSON.stringify(body));
      return _id;
    }));
    const ids = insertAll(docs);
    return { acknowledged: true, insertedCount: ids.length, insertedIds: ids };
  }

  async findOne(filter = {}) {
    const { sql: where, params } = buildWhere(filter);
    const row = this.db
      .prepare(`SELECT _id, data FROM "${this.name}" WHERE ${where} LIMIT 1`)
      .get(...params);
    return Collection.hydrate(row);
  }

  find(filter = {}) { return new Cursor(this, filter); }

  async countDocuments(filter = {}) {
    const { sql: where, params } = buildWhere(filter);
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM "${this.name}" WHERE ${where}`)
      .get(...params);
    return row ? row.n : 0;
  }

  async updateOne(filter = {}, update = {}, options = {}) {
    const run = this.db.transaction(() => {
      const { sql: where, params } = buildWhere(filter);
      const row = this.db
        .prepare(`SELECT _id, data FROM "${this.name}" WHERE ${where} LIMIT 1`)
        .get(...params);

      if (row) {
        const current = JSON.parse(row.data);
        const next = serialise(applyUpdate(current, update));
        delete next._id;
        this.db.prepare(`UPDATE "${this.name}" SET data = ? WHERE _id = ?`)
          .run(JSON.stringify(next), row._id);
        return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedId: null };
      }

      if (!options.upsert) {
        return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedId: null };
      }

      const seed = seedFromFilter(filter);
      const onInsert = update.$setOnInsert || {};
      const merged = serialise({ ...seed, ...onInsert, ...applyUpdate(seed, update) });
      const _id = merged._id != null ? String(merged._id) : crypto.randomUUID();
      delete merged._id;
      this.db.prepare(`INSERT INTO "${this.name}" (_id, data) VALUES (?, ?)`)
        .run(_id, JSON.stringify(merged));
      return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedId: _id };
    });
    return run();
  }

  async updateMany(filter = {}, update = {}) {
    const run = this.db.transaction(() => {
      const { sql: where, params } = buildWhere(filter);
      const rows = this.db
        .prepare(`SELECT _id, data FROM "${this.name}" WHERE ${where}`)
        .all(...params);
      for (const row of rows) {
        const next = serialise(applyUpdate(JSON.parse(row.data), update));
        delete next._id;
        this.db.prepare(`UPDATE "${this.name}" SET data = ? WHERE _id = ?`)
          .run(JSON.stringify(next), row._id);
      }
      return { acknowledged: true, matchedCount: rows.length, modifiedCount: rows.length };
    });
    return run();
  }

  async deleteOne(filter = {}) {
    const { sql: where, params } = buildWhere(filter);
    const row = this.db
      .prepare(`SELECT _id FROM "${this.name}" WHERE ${where} LIMIT 1`)
      .get(...params);
    if (!row) return { acknowledged: true, deletedCount: 0 };
    this.db.prepare(`DELETE FROM "${this.name}" WHERE _id = ?`).run(row._id);
    return { acknowledged: true, deletedCount: 1 };
  }

  async deleteMany(filter = {}) {
    const { sql: where, params } = buildWhere(filter);
    const info = this.db.prepare(`DELETE FROM "${this.name}" WHERE ${where}`).run(...params);
    return { acknowledged: true, deletedCount: info.changes };
  }

  /** Mongo-compatible createIndex: builds a real SQLite expression index. */
  async createIndex(spec = {}, options = {}) {
    const fields = Object.keys(spec);
    if (!fields.length) return null;
    const safe = fields.map((f) => f.replace(/[^A-Za-z0-9_]/g, '_')).join('_');
    const idxName = `idx_${this.name}_${safe}${options.unique ? '_uniq' : ''}`;
    const cols = fields
      .map((f) => `${fieldExpr(f)}${Number(spec[f]) < 0 ? ' DESC' : ''}`)
      .join(', ');
    try {
      this.db.exec(
        `CREATE ${options.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS "${idxName}" ` +
        `ON "${this.name}" (${cols})`
      );
    } catch (err) {
      // A pre-existing table may hold duplicates that a new UNIQUE index rejects.
      // Index creation is an optimisation, never a correctness requirement.
      console.warn(`⚠️  Could not create index ${idxName}: ${err.message}`);
      return null;
    }
    return idxName;
  }

  aggregate() {
    throw new Error(
      `aggregate() is not supported by the SQLite store (collection "${this.name}"). ` +
      'Use a prepared SQL statement via db.prepare() instead.'
    );
  }
}

class SqliteDb {
  constructor(file) {
    this.file = file;
    if (file !== ':memory:') {
      const dir = path.dirname(file);
      if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
    }
    this.handle = new Database(file);

    // Journal mode depends on what the file actually sits on. WAL is much
    // better for concurrent read/write, but it needs a shared-memory mapping
    // (the -shm file) that SMB does not provide, and the database now lives on
    // /home, which on App Service is an Azure Files (SMB) mount. Asking for WAL
    // there either fails or appears to succeed and then errors on write, and
    // the pragma was wrapped in a bare catch, so the failure was invisible.
    //
    // So: ask, then READ BACK what the database is actually in, and fall back
    // to the rollback journal if WAL did not take. Checked rather than assumed
    // from the path, because the same code runs on a local disk in development
    // and the filesystem is what decides, not the prefix.
    const wanted = (process.env.SQLITE_JOURNAL_MODE || '').toLowerCase();
    const modes = wanted ? [wanted] : ['wal', 'delete'];
    let active = null;
    for (const mode of modes) {
      try {
        this.handle.pragma(`journal_mode = ${mode}`);
        const got = this.handle.pragma('journal_mode', { simple: true });
        if (String(got).toLowerCase() === mode) { active = mode; break; }
      } catch { /* try the next one */ }
    }
    if (!active) {
      throw new Error(
        `Could not put ${file} into any usable journal mode. On an SMB mount ` +
        'set SQLITE_JOURNAL_MODE=delete; WAL is not supported there.'
      );
    }
    this.journalMode = active;

    // A network mount is slower and likelier to drop a write mid-flight, so a
    // busier timeout and a full fsync: the point of moving to /home was not
    // losing data.
    const networked = active !== 'wal';
    this.handle.pragma(`busy_timeout = ${networked ? 15000 : 5000}`);
    this.handle.pragma(`synchronous = ${networked ? 'FULL' : 'NORMAL'}`);
    this.handle.pragma('foreign_keys = ON');
    this._collections = new Map();
  }

  collection(name) {
    if (!this._collections.has(name)) {
      this._collections.set(name, new Collection(this.handle, name));
    }
    return this._collections.get(name);
  }

  /** Escape hatch for real SQL (used by usageTracker's aggregation queries). */
  prepare(sql) { return this.handle.prepare(sql); }
  exec(sql) { return this.handle.exec(sql); }

  async close() { this.handle.close(); }
}

/** Open (and create, if needed) the SQLite database. */
function openDatabase(file) {
  return new SqliteDb(file);
}

module.exports = { openDatabase, SqliteDb, Collection, buildWhere, serialise };
