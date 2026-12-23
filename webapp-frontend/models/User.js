// models/User.js - User Model (SQLite-backed; previously Mongoose)
//
// The schema shape, defaults, enums and instance methods are unchanged from the
// Mongoose version — only the storage engine underneath differs, so every call
// site (config/passport.js, routes/auth.js, routes/index.js) is untouched.
const { defineModel } = require('../db/model');

const User = defineModel({
  name: 'User',
  collectionName: 'users',
  schema: {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, required: true },
    tier: { type: String, enum: ['free', 'standard', 'pro'], default: 'free' },
    diagramsCreated: { type: Number, default: 0 },
    diagramsToday: { type: Number, default: 0 },
    lastDiagramDate: { type: Date, default: null },
    jwtToken: { type: String, default: null },
    createdAt: { type: Date, default: () => new Date() },
    updatedAt: { type: Date, default: () => new Date() }
  },
  indexes: [
    { fields: { email: 1 }, unique: true }
  ],
  methods: {
    // Reset daily diagram count
    resetDailyCount() {
      const today = new Date().toDateString();
      const lastDate = this.lastDiagramDate
        ? new Date(this.lastDiagramDate).toDateString()
        : null;

      if (today !== lastDate) {
        this.diagramsToday = 0;
        this.lastDiagramDate = new Date();
      }
    },

    // Get tier limits
    getTierLimits() {
      const limits = {
        free: { diagramsPerDay: 10, quality: 'standard', apiAccess: false },
        standard: { diagramsPerDay: 100, quality: 'enterprise', apiAccess: true },
        pro: { diagramsPerDay: 500, quality: 'enterprise', apiAccess: true }
      };
      return limits[this.tier];
    },

    // Check if user can create diagram
    canCreateDiagram() {
      this.resetDailyCount();
      const limits = this.getTierLimits();
      return this.diagramsToday < limits.diagramsPerDay;
    }
  }
});

module.exports = User;
