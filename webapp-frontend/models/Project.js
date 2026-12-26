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
    createdAt: { type: Date, default: () => new Date() },
    updatedAt: { type: Date, default: () => new Date() }
  },
  indexes: [
    { fields: { user: 1, createdAt: -1 } }
  ]
});

module.exports = Project;
