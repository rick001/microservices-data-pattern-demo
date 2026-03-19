/**
 * Internal API Key middleware
 *
 * Service-to-service calls (e.g. exhibitor-service → GET /auth/verify) must
 * include X-Internal-API-Key. This prevents external clients from calling
 * internal-only endpoints and keeps the "verify" endpoint for trusted services.
 */
function requireInternalApiKey(req, res, next) {
  const key = req.get('X-Internal-API-Key');
  const expected = process.env.INTERNAL_API_KEY;

  if (!expected) {
    return res.status(500).json({ error: 'Server misconfiguration: INTERNAL_API_KEY not set' });
  }
  if (!key || key !== expected) {
    return res.status(403).json({ error: 'Forbidden: invalid or missing internal API key' });
  }
  next();
}

module.exports = { requireInternalApiKey };
