// db/model.js — the slice of the Mongoose Model/Document API that this app uses,
// reimplemented over the SQLite document store in db/sqlite.js.
//
// WHY: the routes already call Mongoose idioms in 31 places —
//   Model.find(f).sort().skip().limit()      (chained, awaited)
//   Model.findOne(f) / Model.findById(id)
//   Model.findByIdAndUpdate(id, patch, { new: true })
//   Model.countDocuments(f)
//   new Model(doc); await doc.save()         (also re-saving a loaded doc)
//   plus schema defaults, required/enum validation and instance methods.
// Recreating that surface means the routes, controllers and passport config are
// untouched by the storage swap, so only this file has to be right.
//
// DELIBERATE DIFFERENCES FROM MONGOOSE:
//   * _id is a UUID string, not an ObjectId. Route code compares with ===, and
//     `user: req.user._id` filters still match, so this is transparent. Anything
//     relying on ObjectId methods (getTimestamp(), 12-byte buffers) would not.
//   * .populate() is NOT implemented — nothing in this app calls it.
//   * Validation covers `required` and `enum` only, which is all the schemas use.

const { getDb } = require('./index');

class ValidationError extends Error {
  constructor(message, errors) {
    super(message);
    this.name = 'ValidationError';
    this.errors = errors || {};
  }
}

/** Apply declared defaults to a document being created. */
function applyDefaults(schema, doc) {
  const out = { ...doc };
  for (const [field, def] of Object.entries(schema)) {
    if (out[field] !== undefined && out[field] !== null) continue;
    if (!Object.prototype.hasOwnProperty.call(def, 'default')) continue;
    const d = def.default;
    out[field] = typeof d === 'function' ? d() : d;
  }
  return out;
}

/** Mongoose-style `lowercase` / `trim` string casting. */
function castValue(def, value) {
  if (value === null || value === undefined) return value;
  if (def.type === String || def.type === 'String') {
    let v = String(value);
    if (def.trim) v = v.trim();
    if (def.lowercase) v = v.toLowerCase();
    return v;
  }
  if (def.type === Number || def.type === 'Number') {
    const n = Number(value);
    return Number.isNaN(n) ? value : n;
  }
  if (def.type === Boolean || def.type === 'Boolean') return !!value;
  if (def.type === Date || def.type === 'Date') {
    return value instanceof Date ? value : new Date(value);
  }
  return value;
}

function castDocument(schema, doc) {
  const out = { ...doc };
  for (const [field, def] of Object.entries(schema)) {
    if (out[field] !== undefined) out[field] = castValue(def, out[field]);
  }
  return out;
}

function validate(modelName, schema, doc) {
  const errors = {};
  for (const [field, def] of Object.entries(schema)) {
    const value = doc[field];
    if (def.required && (value === undefined || value === null || value === '')) {
      errors[field] = { message: `Path \`${field}\` is required.` };
      continue;
    }
    if (def.enum && value !== undefined && value !== null && !def.enum.includes(value)) {
      errors[field] = {
        message: `\`${value}\` is not a valid enum value for path \`${field}\`.`
      };
    }
  }
  if (Object.keys(errors).length) {
    throw new ValidationError(
      `${modelName} validation failed: ${Object.keys(errors).join(', ')}`,
      errors
    );
  }
}

/**
 * Chainable, awaitable query — mirrors Mongoose's thenable Query so
 * `await Model.find(f).sort({...}).skip(n).limit(m)` keeps working verbatim.
 */
class Query {
  constructor(model, kind, filter, options = {}) {
    this.model = model;
    this.kind = kind;            // 'find' | 'findOne' | 'count'
    this.filter = filter || {};
    this.options = options;
    this._sort = null;
    this._skip = 0;
    this._limit = null;
    this._lean = false;
  }

  sort(spec) { this._sort = spec; return this; }
  skip(n) { this._skip = n || 0; return this; }
  limit(n) { this._limit = n; return this; }
  lean() { this._lean = true; return this; }
  select() { return this; }         // no-op: callers never rely on projection
  populate() { return this; }       // no-op: unused, kept so a stray call is not fatal
  exec() { return this._run(); }

  async _run() {
    const col = this.model._collection();

    if (this.kind === 'count') return col.countDocuments(this.filter);

    if (this.kind === 'findOne') {
      const doc = await col.findOne(this.filter);
      return doc ? (this._lean ? doc : this.model._hydrate(doc)) : null;
    }

    let cursor = col.find(this.filter);
    if (this._sort) cursor = cursor.sort(this._sort);
    if (this._skip) cursor = cursor.skip(this._skip);
    if (this._limit != null) cursor = cursor.limit(this._limit);
    const docs = await cursor.toArray();
    return this._lean ? docs : docs.map((d) => this.model._hydrate(d));
  }

  then(resolve, reject) { return this._run().then(resolve, reject); }
  catch(reject) { return this._run().catch(reject); }
  finally(fn) { return this._run().finally(fn); }
}

/**
 * Build a Model class for a collection.
 * @param {string} name           Model name, used in validation messages.
 * @param {string} collectionName SQLite table name.
 * @param {object} schema         { field: { type, default, required, enum, ... } }
 * @param {object} methods        Instance methods mixed onto every document.
 * @param {Array}  indexes        [{ fields: {a:1}, unique: bool }]
 */
function defineModel({ name, collectionName, schema, methods = {}, indexes = [] }) {
  class Document {
    constructor(doc = {}, isNew = true) {
      const seeded = isNew ? applyDefaults(schema, doc) : { ...doc };
      Object.assign(this, castDocument(schema, seeded));
      Object.defineProperty(this, '__isNew', {
        value: isNew, writable: true, enumerable: false
      });
    }

    /** Plain object for Handlebars / JSON — strips methods and internals. */
    toObject() {
      const out = {};
      for (const [k, v] of Object.entries(this)) out[k] = v;
      return out;
    }
    toJSON() { return this.toObject(); }

    async save() {
      const col = Model._collection();
      const body = castDocument(schema, this.toObject());

      if ('updatedAt' in schema) body.updatedAt = new Date();
      validate(name, schema, body);

      if (this.__isNew) {
        const res = await col.insertOne(body);
        this._id = body._id != null ? body._id : res.insertedId;
        this.__isNew = false;
      } else {
        if (!this._id) throw new Error(`${name}.save(): document has no _id`);
        const patch = { ...body };
        delete patch._id;
        await col.updateOne({ _id: this._id }, { $set: patch });
      }
      Object.assign(this, castDocument(schema, body));
      return this;
    }

    async remove() {
      if (!this._id) return this;
      await Model._collection().deleteOne({ _id: this._id });
      return this;
    }
    async deleteOne() { return this.remove(); }
  }

  // Mongoose exposes a virtual `id` (the stringified _id) on every document, and
  // config/passport.js serialises the session with `user.id`. Without it passport
  // fails with "Failed to serialize user into session". Defined on the prototype
  // and non-enumerable so toObject()/toJSON() stay free of virtuals, matching
  // Mongoose's default behaviour.
  Object.defineProperty(Document.prototype, 'id', {
    get() { return this._id != null ? String(this._id) : undefined; },
    enumerable: false,
    configurable: true
  });

  // Mix the schema's instance methods onto the prototype.
  for (const [methodName, fn] of Object.entries(methods)) {
    Document.prototype[methodName] = fn;
  }

  class Model extends Document {
    static get modelName() { return name; }

    static _collection() {
      const col = getDb().collection(collectionName);
      if (!Model.__indexed) {
        for (const idx of indexes) {
          col.createIndex(idx.fields, { unique: !!idx.unique }).catch(() => {});
        }
        Model.__indexed = true;
      }
      return col;
    }

    /** Wrap a raw stored document as a (non-new) model instance. */
    static _hydrate(doc) { return new Model(doc, false); }

    static find(filter = {}) { return new Query(Model, 'find', filter); }
    static findOne(filter = {}) { return new Query(Model, 'findOne', filter); }
    static findById(id) { return new Query(Model, 'findOne', { _id: id }); }
    static countDocuments(filter = {}) { return new Query(Model, 'count', filter); }

    static async create(doc) {
      const instance = new Model(doc, true);
      return instance.save();
    }

    /** Mongoose semantics: a plain patch object means $set. */
    static async findByIdAndUpdate(id, update = {}, options = {}) {
      const col = Model._collection();
      const hasOperators = Object.keys(update).some((k) => k.startsWith('$'));
      const patch = hasOperators ? update : { $set: update };

      if ('updatedAt' in schema) {
        patch.$set = { ...(patch.$set || {}), updatedAt: new Date() };
      }

      const existing = await col.findOne({ _id: id });
      if (!existing) return null;

      await col.updateOne({ _id: id }, patch);
      if (!options.new) return Model._hydrate(existing);
      const fresh = await col.findOne({ _id: id });
      return fresh ? Model._hydrate(fresh) : null;
    }

    static async findOneAndUpdate(filter = {}, update = {}, options = {}) {
      const doc = await Model._collection().findOne(filter);
      if (!doc) return null;
      return Model.findByIdAndUpdate(doc._id, update, options);
    }

    static async findByIdAndDelete(id) {
      const col = Model._collection();
      const existing = await col.findOne({ _id: id });
      if (!existing) return null;
      await col.deleteOne({ _id: id });
      return Model._hydrate(existing);
    }

    static async deleteOne(filter = {}) { return Model._collection().deleteOne(filter); }
    static async deleteMany(filter = {}) { return Model._collection().deleteMany(filter); }
  }

  Object.defineProperty(Model, 'name', { value: name });
  return Model;
}

module.exports = { defineModel, ValidationError, Query };
