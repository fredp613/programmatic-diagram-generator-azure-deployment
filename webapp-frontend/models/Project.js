// models/Project.js - a folder of related diagrams and the reports about them.
//
// Membership lives on the Diagram (`project`) rather than as an array here, so
// moving a diagram is one write and a project can never list a diagram that was
// deleted underneath it.
const { defineModel } = require('../db/model');

const Project = defineModel({
  name: 'Project',
  collectionName: 'projects',
  schema: {
    user: { type: String, required: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    client: { type: String, default: '' },      // who the work is for, shown on report covers
    // Reports proposed when this project was imported from a document, as JSON:
    // [{type, title}]. They are not Report rows yet, because a Report can only
    // be 'generating', 'completed' or 'failed' - and one that says it is
    // generating while nothing generates it spins for ever. The project page
    // offers these to produce once their diagrams have finished.
    plannedReports: { type: String, default: null },
    createdAt: { type: Date, default: () => new Date() },
    updatedAt: { type: Date, default: () => new Date() }
  },
  indexes: [
    { fields: { user: 1, createdAt: -1 } }
  ]
});

module.exports = Project;
