/**
 * Auth middleware — delegate 100% of token validation to auth-service
 *
 * We do NOT query our own DB to validate this token.
 * We delegate 100% of auth logic to auth-service.
 * This service only cares about the identity payload
 * returned after verification — not how it was verified.
 *
 * Flow: extract Bearer token → GET /auth/verify (auth-service) with
 * X-Internal-API-Key → attach response to req.identity; on failure return 401.
 */
const axios = require('axios');

const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL;
const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY;

async function requireAuth(req, res, next) {
  const authHeader = req.get('Authorization');
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'Missing Authorization header (Bearer token)' });
  }

  if (!AUTH_SERVICE_URL || !INTERNAL_API_KEY) {
    return res.status(500).json({ error: 'Server misconfiguration: AUTH_SERVICE_URL or INTERNAL_API_KEY not set' });
  }

  try {
    const response = await axios.get(`${AUTH_SERVICE_URL}/auth/verify`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Internal-API-Key': INTERNAL_API_KEY,
      },
      timeout: 5000,
    });
    req.identity = response.data;
    next();
  } catch (err) {
    const status = err.response?.status ?? 401;
    const message = err.response?.data?.error ?? 'Invalid or expired token';
    return res.status(status).json({ error: message });
  }
}

module.exports = { requireAuth };
