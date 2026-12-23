// services/generationWindow.js
// Business-hours gate for diagram generation.
//
// Generation is heavy (spawns Python + Graphviz, calls the paid Anthropic API), so it is
// PAUSED during business hours to protect the day-to-day site, and runs overnight instead.
// An admin can temporarily re-open generation with a timed override.
//
// Times are evaluated in an IANA timezone (default America/Toronto = Ottawa/Ontario Eastern),
// so DST transitions in 2026 (EDT until Nov 1, EST after) are handled automatically — never a
// hardcoded UTC offset. The override is stored in the `settings` collection so it is shared
// across API instances, and it auto-expires.
//
// NOTE: the store is now SQLite on an ephemeral container filesystem, so an active override does
// NOT survive a container restart — it reverts to the default (paused during business hours),
// which fails safe.

const OVERRIDE_ID = 'generationOverride';

function parseHHMM(value, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) return fallback;
  const h = Math.min(23, parseInt(m[1], 10));
  const min = Math.min(59, parseInt(m[2], 10));
  return h * 60 + min;
}

class GenerationWindow {
  /**
   * @param {import('../db/sqlite').SqliteDb} db
   * @param {object} cfg  config.generation
   */
  constructor(db, cfg = {}) {
    this.db = db;
    this.timezone = cfg.timezone || 'America/Toronto';
    this.businessStart = parseHHMM(cfg.businessStart, 7 * 60);   // 07:00
    this.businessEnd = parseHHMM(cfg.businessEnd, 19 * 60);      // 19:00
    this.settingsCollection = cfg.settingsCollection || 'settings';
    this.maxOverrideMinutes = cfg.maxOverrideMinutes || 720;
  }

  col() {
    return this.db.collection(this.settingsCollection);
  }

  /** Minutes-since-midnight in the configured timezone. */
  _minutesNow(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: this.timezone, hour12: false, hour: '2-digit', minute: '2-digit'
    }).formatToParts(date);
    const hh = parseInt(parts.find(p => p.type === 'hour').value, 10) % 24; // guard 24:00
    const mm = parseInt(parts.find(p => p.type === 'minute').value, 10);
    return hh * 60 + mm;
  }

  /** Local wall-clock "HH:mm" in the configured timezone (for display). */
  localTime(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: this.timezone, hour12: false, hour: '2-digit', minute: '2-digit'
    }).format(date);
  }

  /** True while inside the protected business-hours band. Handles windows that cross midnight. */
  isBusinessHours(date = new Date()) {
    const cur = this._minutesNow(date);
    const s = this.businessStart;
    const e = this.businessEnd;
    if (s === e) return false;             // zero-length window => never paused
    if (s < e) return cur >= s && cur < e; // same-day band (e.g. 07:00–19:00)
    return cur >= s || cur < e;            // crosses midnight (e.g. 19:00–07:00)
  }

  async isOverrideActive() {
    if (!this.db) return false;
    const doc = await this.col().findOne({ _id: OVERRIDE_ID });
    if (!doc || !doc.active) return false;
    if (doc.expiresAt && new Date(doc.expiresAt) <= new Date()) {
      // Lazily deactivate an expired override.
      await this.col().updateOne({ _id: OVERRIDE_ID }, { $set: { active: false } });
      return false;
    }
    return true;
  }

  /**
   * Whether the queue may process right now.
   * Outside business hours: always allowed (no DB needed).
   * Inside business hours: allowed only if a live admin override exists.
   * Fails CLOSED on a DB error during business hours, to protect the live site.
   */
  async isProcessingAllowed(date = new Date()) {
    if (!this.isBusinessHours(date)) return true;
    try {
      return await this.isOverrideActive();
    } catch (err) {
      console.error('⚠️  Override check failed during business hours; pausing generation:', err.message);
      return false;
    }
  }

  async enableOverride(minutes, setBy) {
    const mins = Math.max(1, Math.min(this.maxOverrideMinutes, parseInt(minutes, 10) || 60));
    const expiresAt = new Date(Date.now() + mins * 60000);
    await this.col().updateOne(
      { _id: OVERRIDE_ID },
      { $set: { active: true, minutes: mins, expiresAt, setBy: setBy || 'admin', setAt: new Date() } },
      { upsert: true }
    );
    return { active: true, minutes: mins, expiresAt, setBy: setBy || 'admin' };
  }

  async clearOverride() {
    await this.col().updateOne(
      { _id: OVERRIDE_ID },
      { $set: { active: false, clearedAt: new Date() } },
      { upsert: true }
    );
    return { active: false };
  }

  /** Human-readable reason shown to end users when a request is deferred. */
  deferMessage() {
    const s = this._fmt(this.businessStart);
    const e = this._fmt(this.businessEnd);
    return `Diagram generation is paused during business hours (${s}–${e} ${this.timezone}) `
      + `to keep the live site responsive. Your request is queued and will run automatically `
      + `after ${e}.`;
  }

  _fmt(mins) {
    const h = String(Math.floor(mins / 60)).padStart(2, '0');
    const m = String(mins % 60).padStart(2, '0');
    return `${h}:${m}`;
  }

  async getStatus(date = new Date()) {
    const businessHours = this.isBusinessHours(date);
    let override = { active: false };
    try {
      const doc = this.db ? await this.col().findOne({ _id: OVERRIDE_ID }) : null;
      if (doc) {
        const live = !!doc.active && (!doc.expiresAt || new Date(doc.expiresAt) > new Date());
        override = {
          active: live,
          expiresAt: doc.expiresAt || null,
          minutes: doc.minutes || null,
          setBy: doc.setBy || null,
          setAt: doc.setAt || null
        };
      }
    } catch (err) {
      override = { active: false, error: err.message };
    }
    return {
      timezone: this.timezone,
      localTime: this.localTime(date),
      businessWindow: `${this._fmt(this.businessStart)}–${this._fmt(this.businessEnd)}`,
      businessHours,                                   // true => site-protection band
      override,
      processingAllowed: !businessHours || override.active
    };
  }
}

module.exports = GenerationWindow;
