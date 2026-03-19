/**
 * Internal API Key — used to protect endpoints that are only for auth-service
 * (e.g. POST /exhibitors/profile called during registration).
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
