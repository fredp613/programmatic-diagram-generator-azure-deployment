// models/Report.js - a written report generated from a diagram.
//
// `content` holds the whole report body as JSON (summary, narrative, groups,
// flows, per-artifact text, risks) rather than a column per section: the user
// edits that text freely, and the shape grows as report types are added.
// `graphSnapshot` is the diagram as it stood when the report was written, so a
// report keeps depicting what it describes even if the diagram is regenerated.
const { defineModel } = require('../db/model');

const Report = defineModel({
  name: 'Report',
  collectionName: 'reports',
  schema: {
    user: { type: String, required: true },
    diagram: { type: String, default: null },        // source Diagram _id (scope 'diagram')
    project: { type: String, default: null },        // owning Project _id
    // 'custom' is a document the user assembled in the builder: its content is
    // { blocks: [...] } rather than the narrative shape the model writes.
    scope: { type: String, enum: ['diagram', 'project', 'custom'], default: 'diagram' },
    title: { type: String, required: true, trim: true },
    reportType: { type: String, default: 'architecture' },
    content: { type: String, default: null },        // JSON
    graphSnapshot: { type: String, default: null },  // JSON
    instructions: { type: String, default: null },   // what the user asked for
    status: {
      type: String,
      enum: ['generating', 'completed', 'failed'],
      default: 'generating'
    },
    error: { type: String, default: null },
    createdAt: { type: Date, default: () => new Date() },
    updatedAt: { type: Date, default: () => new Date() }
  },
  indexes: [
    { fields: { user: 1, createdAt: -1 } },
    { fields: { diagram: 1 } },
    { fields: { project: 1 } }
  ]
});

module.exports = Report;
