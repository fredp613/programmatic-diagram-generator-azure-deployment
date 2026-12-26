// routes/index.js - Main Routes
const express = require('express');
const router = express.Router();
const { ensureAuthenticated } = require('../middleware/auth');

// Landing Page. Signed-in visitors go straight to their dashboard rather than
// the marketing page, which only offers them "Get Started".
router.get('/', (req, res) => {
  if (req.isAuthenticated && req.isAuthenticated()) {
    return res.redirect('/dashboard');
  }

  res.render('home', {
    title: `${req.t('nav.brand')} - ${req.t('home.heroEyebrow')}`,
    layout: 'main',
    hideNavAuth: true // Show "Get Started" instead of user menu
  });
});

// Features Page
router.get('/features', (req, res) => {
  res.render('features', {
    title: `${req.t('features.eyebrow')} - ${req.t('nav.brand')}`,
    layout: 'main'
  });
});

// Examples Page
router.get('/examples', (req, res) => {
  res.render('examples', {
    title: `${req.t('nav.examples')} - ${req.t('nav.brand')}`,
    layout: 'main'
  });
});

// Pricing Page
router.get('/pricing', (req, res) => {
  res.render('pricing', {
    title: `${req.t('pricing.eyebrow')} - ${req.t('nav.brand')}`,
    layout: 'main'
  });
});

// Dashboard (Protected)
router.get('/dashboard', ensureAuthenticated, async (req, res) => {
  try {
    const Diagram = require('../models/Diagram');
    
    // Get user's recent diagrams, with their statuses brought up to date:
    // see the note in routes/diagrams.js on why a list page has to reconcile.
    const { reconcileAll } = require('../services/diagramStatus');
    const recentDiagrams = await reconcileAll(
      await Diagram.find({ user: req.user._id }).sort({ createdAt: -1 }).limit(6)
    );

    // Get statistics
    const totalDiagrams = await Diagram.countDocuments({ user: req.user._id });
    const completedDiagrams = await Diagram.countDocuments({ 
      user: req.user._id, 
      status: 'completed' 
    });

    // Reset daily count if needed
    req.user.resetDailyCount();
    await req.user.save();

    const limits = req.user.getTierLimits();

    res.render('dashboard', {
      title: `${req.t('nav.dashboard')} - ${req.t('nav.brand')}`,
      layout: 'main',
      user: req.user,
      recentDiagrams,
      stats: {
        total: totalDiagrams,
        completed: completedDiagrams,
        today: req.user.diagramsToday,
        limit: limits.diagramsPerDay,
        remaining: limits.diagramsPerDay - req.user.diagramsToday
      }
    });
  } catch (err) {
    console.error(err);
    req.flash('error_msg', 'Error loading dashboard');
    res.redirect('/');
  }
});

// Documentation
router.get('/docs', (req, res) => {
  res.render('docs', {
    title: `${req.t('docs.eyebrow')} - ${req.t('nav.brand')}`,
    layout: 'main'
  });
});

module.exports = router;
