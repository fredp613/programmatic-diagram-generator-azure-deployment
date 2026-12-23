// db/SqliteSessionStore.js — express-session store on the app's own SQLite handle.
//
// WHY NOT connect-sqlite3: it depends on `sqlite3`, a second native module that
// builds through node-gyp and has no prebuild for Node 22, so the container image
// failed to build (gyp ERR! find Python). This store reuses the better-sqlite3
// handle the app already opens — one SQLite library, one database file, no build
// toolchain, and ~300 fewer packages in the image.
//
// Sessions are EPHEMERAL here: the database lives on the container filesystem,
// which App Service wipes on restart. Everyone is simply signed out.

const session = require('express-session');

const ONE_DAY_MS = 86400000;

module.exports = class SqliteSessionStore extends session.Store {
  /**
   * @param {object}  options
   * @param {object}  options.db        SqliteDb (from db/sqlite.js)
   * @param {string} [options.table]    Table name (default 'sessions')
   * @param {number} [options.ttl]      Fallback lifetime in ms when a session has
   *                                    no cookie.expires (default 1 day)
   * @param {number} [options.pruneIntervalMs] How often to delete expired rows
   */
  constructor(options = {}) {
    super(options);
    if (!options.db) throw new Error('SqliteSessionStore requires a `db` handle');

    this.db = options.db;
    this.table = options.table || 'sessions';
    this.ttl = options.ttl || ONE_DAY_MS;

    this.db.exec(
      `CREATE TABLE IF NOT EXISTS "${this.table}" (
         sid     TEXT PRIMARY KEY,
         expires INTEGER NOT NULL,
         data    TEXT NOT NULL
       )`
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS "idx_${this.table}_expires" ON "${this.table}" (expires)`
    );

    this._stmts = {
      get: this.db.prepare(`SELECT data, expires FROM "${this.table}" WHERE sid = ?`),
      set: this.db.prepare(
        `INSERT INTO "${this.table}" (sid, expires, data) VALUES (?, ?, ?)
           ON CONFLICT(sid) DO UPDATE SET expires = excluded.expires, data = excluded.data`
      ),
      touch: this.db.prepare(`UPDATE "${this.table}" SET expires = ? WHERE sid = ?`),
      destroy: this.db.prepare(`DELETE FROM "${this.table}" WHERE sid = ?`),
      prune: this.db.prepare(`DELETE FROM "${this.table}" WHERE expires <= ?`),
      all: this.db.prepare(`SELECT sid, data FROM "${this.table}" WHERE expires > ?`),
      length: this.db.prepare(`SELECT COUNT(*) AS n FROM "${this.table}" WHERE expires > ?`),
      clear: this.db.prepare(`DELETE FROM "${this.table}"`)
    };

    const every = options.pruneIntervalMs || 15 * 60 * 1000;
    this._pruneTimer = setInterval(() => {
      try { this._stmts.prune.run(Date.now()); } catch (err) { this.emit('error', err); }
    }, every);
    // Never hold the event loop open just to prune.
    if (this._pruneTimer.unref) this._pruneTimer.unref();
  }

  /** Expiry timestamp (ms) for a session, from its cookie or the fallback ttl. */
  _expiresAt(sess) {
    const expires = sess && sess.cookie && sess.cookie.expires;
    if (expires) {
      const t = new Date(expires).getTime();
      if (!Number.isNaN(t)) return t;
    }
    return Date.now() + this.ttl;
  }

  get(sid, callback) {
    let result;
    try {
      const row = this._stmts.get.get(sid);
      if (!row) result = [null, undefined];
      else if (row.expires <= Date.now()) {
        this._stmts.destroy.run(sid);         // lazily drop an expired session
        result = [null, undefined];
      } else {
        result = [null, JSON.parse(row.data)];
      }
    } catch (err) {
      result = [err];
    }
    setImmediate(() => callback(...result));
  }

  set(sid, sess, callback) {
    let err = null;
    try {
      this._stmts.set.run(sid, this._expiresAt(sess), JSON.stringify(sess));
    } catch (e) { err = e; }
    if (callback) setImmediate(() => callback(err));
  }

  touch(sid, sess, callback) {
    let err = null;
    try {
      this._stmts.touch.run(this._expiresAt(sess), sid);
    } catch (e) { err = e; }
    if (callback) setImmediate(() => callback(err));
  }

  destroy(sid, callback) {
    let err = null;
    try { this._stmts.destroy.run(sid); } catch (e) { err = e; }
    if (callback) setImmediate(() => callback(err));
  }

  all(callback) {
    let result;
    try {
      const rows = this._stmts.all.all(Date.now());
      const out = {};
      for (const r of rows) out[r.sid] = JSON.parse(r.data);
      result = [null, out];
    } catch (err) { result = [err]; }
    setImmediate(() => callback(...result));
  }

  length(callback) {
    let result;
    try { result = [null, this._stmts.length.get(Date.now()).n]; }
    catch (err) { result = [err]; }
    setImmediate(() => callback(...result));
  }

  clear(callback) {
    let err = null;
    try { this._stmts.clear.run(); } catch (e) { err = e; }
    if (callback) setImmediate(() => callback(err));
  }

  /** Stop the prune timer (used on shutdown / in tests). */
  close() { if (this._pruneTimer) clearInterval(this._pruneTimer); }
};
