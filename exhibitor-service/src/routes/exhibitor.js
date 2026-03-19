/**
 * Exhibitor routes
 * - POST /exhibitors/profile — internal only (called by auth-service on register)
 * - GET/PUT /exhibitors/profile/me — protected (require valid JWT via auth-service verify)
 * - GET /exhibitors/:id — protected
 */
const express = require('express');
const router = express.Router();
const exhibitorController = require('../controllers/exhibitorController');
const { requireAuth } = require('../middleware/authMiddleware');
const { requireInternalApiKey } = require('../middleware/internalApiKey');

// Internal: called by auth-service when creating an identity (synchronous HTTP pattern)
router.post('/profile', requireInternalApiKey, exhibitorController.createProfile);

// Protected: require Bearer token; middleware calls auth-service /auth/verify
router.get('/profile/me', requireAuth, exhibitorController.getMyProfile);
router.put('/profile/me', requireAuth, exhibitorController.updateMyProfile);

// ─── Cross-service enrichment (the "JOIN replacement" endpoints) ──────────
// These demonstrate how to combine data from two services' DBs,
// which in a monolith would be a simple SQL JOIN.
router.get('/directory', requireAuth, exhibitorController.getDirectory);
router.get('/:id/full', requireAuth, exhibitorController.getExhibitorFull);

// Basic single-service lookup (no enrichment)
router.get('/:id', requireAuth, exhibitorController.getExhibitorById);

module.exports = router;
