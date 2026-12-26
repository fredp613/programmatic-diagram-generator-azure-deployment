// models/Dataset.js - a table the user imported from a CSV or spreadsheet.
//
// Kept as its own record rather than inside the block that uses it, because a
// table block and two charts usually read the SAME import: duplicating the
// rows into each would mean re-importing to correct a typo.
const { defineModel } = require('../db/model');

const Dataset = defineModel({
  name: 'Dataset',
  collectionName: 'datasets',
  schema: {
    user: { type: String, required: true },
    name: { type: String, required: true, trim: true },
    source: { type: String, default: 'csv' },        // csv | xlsx
    sheet: { type: String, default: null },          // which sheet it came from
    columns: { type: String, default: '[]' },        // JSON [{name, kind}]
    rows: { type: String, default: '[]' },           // JSON [[...]]
    rowCount: { type: Number, default: 0 },
    createdAt: { type: Date, default: () => new Date() }
  },
  indexes: [{ fields: { user: 1, createdAt: -1 } }]
});

module.exports = Dataset;
