// models/Diagram.js - Diagram Model (SQLite-backed; previously Mongoose)
//
// Schema shape, defaults and enums are unchanged from the Mongoose version.
// `user` holds the owning User's _id (a UUID string rather than an ObjectId);
// route filters such as { user: req.user._id } behave identically.
//
// NOTE: the original schema declared `requestId` twice (an acknowledged
// duplicate). The two declarations are merged here into the indexed variant.
const { defineModel } = require('../db/model');

const Diagram = defineModel({
  name: 'Diagram',
  collectionName: 'diagrams',
  schema: {
    user: { type: String, required: true },
    project: { type: String, default: null },       // owning Project _id, or null
    title: { type: String, required: true, trim: true },
    prompt: { type: String, required: true },
    diagramType: { type: String, enum: ['drawio', 'python'], required: true },
    diagramFormat: { type: String, default: null },   // graphviz, graphviz-dot, ...
    style: { type: String, default: 'azure' },
    theme: { type: String, default: 'default' },
    quality: { type: String, enum: ['simple', 'standard', 'enterprise'], default: 'standard' },
    template: { type: String, default: null },
    imageData: { type: String, default: null },       // base64 PNG for python diagrams
    xmlData: { type: String, default: null },         // XML for drawio diagrams
    drawioXml: { type: String, default: null },       // Draw.io native XML
    svgData: { type: String, default: null },
    graphData: { type: String, default: null },    // JSON: nodes/edges/clusters for the interactive view
    fileName: { type: String, default: null },
    requestId: { type: String, default: null },
    apiRequestId: { type: String, default: null },    // API's internal request id
    status: {
      type: String,
      enum: ['generating', 'deferred', 'completed', 'failed'],
      default: 'generating'
    },
    progress: { type: Number, default: 0 },
    error: { type: String, default: null },
    statusMessage: { type: String, default: null },
    tokensUsed: { type: Number, default: 0 },
    tags: { type: Array, default: () => [] },
    favorite: { type: Boolean, default: false },
    createdAt: { type: Date, default: () => new Date() },
    updatedAt: { type: Date, default: () => new Date() }
  },
  indexes: [
    { fields: { user: 1, createdAt: -1 } },
    { fields: { user: 1, favorite: 1 } },
    { fields: { project: 1 } },
    { fields: { requestId: 1 } }
  ]
});

module.exports = Diagram;
