/**
 * Auth routes — all identity/auth endpoints live here.
 * /auth/verify is internal (called by other services); protect with INTERNAL_API_KEY.
 */
const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const { requireInternalApiKey } = require('../middleware/internalApiKey');

// ─── Public (client-facing) ───────────────────────────────────────────────
router.post('/register', authController.register);
router.post('/login', authController.login);
router.post('/refresh', authController.refresh);
router.post('/logout', authController.logout);

// ─── Internal (service-to-service) ────────────────────────────────────────
// Other services call this with Bearer token + X-Internal-API-Key to validate JWTs.
// We do NOT expose this to the public without the internal key.
router.get('/verify', requireInternalApiKey, authController.verify);

// Batch lookup — the microservices replacement for a JOIN.
// Other services send an array of identity_ids and get back email, status, etc.
// This avoids the N+1 problem (one call per user).
router.post('/identities/batch', requireInternalApiKey, authController.batchGetIdentities);

module.exports = router;
