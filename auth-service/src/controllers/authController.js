/**
 * Auth Controller — register, login, refresh, logout, verify
 *
 * Key pattern: on register we create Identity first, then call exhibitor-service
 * to create the profile in ITS database, then update our Identity.actor_id.
 * We never store exhibitor-domain data; we only hold the logical reference.
 */
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '15m';
const REFRESH_EXPIRES_IN = process.env.REFRESH_TOKEN_EXPIRES_IN || '7d';
const EXHIBITOR_SERVICE_URL = process.env.EXHIBITOR_SERVICE_URL;
const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY;

/**
 * POST /auth/register
 * Body: { email, password, firstName, lastName, ... exhibitor profile fields }
 *
 * Flow: create Identity (with placeholder actor_id) → call exhibitor-service
 * to create profile → update Identity.actor_id → return JWT.
 */
async function register(req, res) {
  try {
    const { email, password, firstName, lastName, phone, companyId } = req.body;
    if (!email || !password || !firstName || !lastName) {
      return res.status(400).json({
        error: 'Missing required fields: email, password, firstName, lastName',
      });
    }

    const existing = await prisma.identity.findUnique({ where: { email } });
    if (existing) {
      return res.status(409).json({ error: 'Email already registered' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    // Create identity with actor_id = 0 temporarily; exhibitor-service will give us the real ID
    const identity = await prisma.identity.create({
      data: {
        email,
        password: hashedPassword,
        actor_type: 'exhibitor',
        actor_id: 0,
        status: true,
      },
    });

    /*
     * SCALING NOTE FOR DEVS:
     * For high-traffic scenarios, synchronous HTTP between services creates
     * tight coupling and latency. The production pattern is:
     *
     * - Use a message broker: RabbitMQ, Kafka, or AWS SNS/SQS
     * - Auth-service PUBLISHES an event: "identity.registered"
     *   with payload { identity_id, actor_type, email }
     * - Exhibitor-service SUBSCRIBES to "identity.registered"
     *   and creates the profile asynchronously
     *
     * This way services are fully decoupled and don't need to know
     * about each other's URLs or availability at the time of the event.
     *
     * Libraries: amqplib (RabbitMQ), kafkajs (Kafka), @aws-sdk/client-sns
     */

    // ─── Synchronous HTTP: call exhibitor-service to create profile ─────────
    // We use the same INTERNAL_API_KEY so exhibitor-service knows the call is from us.
    let actorId = 0;
    try {
      const response = await axios.post(
        `${EXHIBITOR_SERVICE_URL}/exhibitors/profile`,
        {
          identity_id: identity.id,
          first_name: firstName,
          last_name: lastName,
          phone: phone || null,
          company_id: companyId || null,
        },
        {
          headers: { 'X-Internal-API-Key': INTERNAL_API_KEY },
          timeout: 10000,
        }
      );
      actorId = response.data.actor_id;
    } catch (err) {
      // Rollback: delete the identity we just created so we don't leave orphan records
      await prisma.identity.delete({ where: { id: identity.id } });
      const msg = err.response?.data?.error || err.message;
      return res.status(502).json({
        error: 'Failed to create exhibitor profile',
        details: msg,
      });
    }

    // Tie identity to the profile in the other service (logical reference only)
    await prisma.identity.update({
      where: { id: identity.id },
      data: { actor_id: actorId },
    });

    // Issue tokens and create session
    const payload = {
      identity_id: identity.id,
      actor_type: 'exhibitor',
      actor_id: actorId,
      email: identity.email,
      roles: [],
    };
    const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
    const refreshToken = jwt.sign(
      { identity_id: identity.id, type: 'refresh' },
      JWT_SECRET,
      { expiresIn: REFRESH_EXPIRES_IN }
    );

    await prisma.session.create({
      data: {
        identity_id: identity.id,
        access_token: accessToken,
        refresh_token: refreshToken,
        is_active: true,
      },
    });

    return res.status(201).json({
      message: 'Registered successfully',
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: JWT_EXPIRES_IN,
      identity: payload,
    });
  } catch (err) {
    console.error('Register error:', err);
    return res.status(500).json({ error: 'Registration failed' });
  }
}

/**
 * POST /auth/login
 * Body: { email, password }
 */
async function login(req, res) {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password required' });
    }

    const identity = await prisma.identity.findUnique({
      where: { email },
      include: { sessions: { where: { is_active: true } } },
    });
    if (!identity) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    if (identity.deleted_at) {
      return res.status(401).json({ error: 'Account is disabled' });
    }
    if (identity.lockout_until && new Date() < identity.lockout_until) {
      return res.status(423).json({ error: 'Account temporarily locked' });
    }

    const valid = await bcrypt.compare(password, identity.password);
    if (!valid) {
      await prisma.identity.update({
        where: { id: identity.id },
        data: {
          failed_login_attempts: identity.failed_login_attempts + 1,
          // Optional: set lockout_until after N failures
        },
      });
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    // Reset failed attempts and set last login
    await prisma.identity.update({
      where: { id: identity.id },
      data: {
        failed_login_attempts: 0,
        lockout_until: null,
        last_login_at: new Date(),
      },
    });

    const payload = {
      identity_id: identity.id,
      actor_type: identity.actor_type,
      actor_id: identity.actor_id,
      email: identity.email,
      roles: [],
    };
    const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
    const refreshToken = jwt.sign(
      { identity_id: identity.id, type: 'refresh' },
      JWT_SECRET,
      { expiresIn: REFRESH_EXPIRES_IN }
    );

    await prisma.session.create({
      data: {
        identity_id: identity.id,
        access_token: accessToken,
        refresh_token: refreshToken,
        is_active: true,
      },
    });

    return res.json({
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: JWT_EXPIRES_IN,
      identity: payload,
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Login failed' });
  }
}

/**
 * POST /auth/refresh
 * Body: { refresh_token }
 */
async function refresh(req, res) {
  try {
    const { refresh_token } = req.body;
    if (!refresh_token) {
      return res.status(400).json({ error: 'refresh_token required' });
    }

    let decoded;
    try {
      decoded = jwt.verify(refresh_token, JWT_SECRET);
    } catch {
      return res.status(401).json({ error: 'Invalid or expired refresh token' });
    }
    if (decoded.type !== 'refresh') {
      return res.status(401).json({ error: 'Invalid refresh token' });
    }

    const identity = await prisma.identity.findUnique({
      where: { id: decoded.identity_id },
    });
    if (!identity || identity.deleted_at) {
      return res.status(401).json({ error: 'Identity not found or disabled' });
    }

    const payload = {
      identity_id: identity.id,
      actor_type: identity.actor_type,
      actor_id: identity.actor_id,
      email: identity.email,
      roles: [],
    };
    const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });

    return res.json({
      access_token: accessToken,
      expires_in: JWT_EXPIRES_IN,
      identity: payload,
    });
  } catch (err) {
    console.error('Refresh error:', err);
    return res.status(500).json({ error: 'Token refresh failed' });
  }
}

/**
 * POST /auth/logout
 * Body: { access_token } or send Bearer token in Authorization header.
 * Invalidates the session (marks is_active = false).
 */
async function logout(req, res) {
  try {
    const authHeader = req.get('Authorization');
    const token = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7)
      : req.body?.access_token;
    if (!token) {
      return res.status(400).json({ error: 'Token required (header or body)' });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    await prisma.session.updateMany({
      where: {
        identity_id: decoded.identity_id,
        access_token: token,
        is_active: true,
      },
      data: { is_active: false, logout_time: new Date() },
    });

    return res.json({ message: 'Logged out successfully' });
  } catch (err) {
    console.error('Logout error:', err);
    return res.status(500).json({ error: 'Logout failed' });
  }
}

/**
 * GET /auth/verify
 * Internal endpoint. Caller (e.g. exhibitor-service) sends:
 *   Authorization: Bearer <access_token>
 *   X-Internal-API-Key: <secret>
 *
 * We validate the JWT and return the identity payload. We do NOT return
 * sensitive data; only what downstream services need to authorize requests.
 */
async function verify(req, res) {
  try {
    const authHeader = req.get('Authorization');
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!token) {
      return res.status(401).json({ error: 'Missing Bearer token' });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    // Optional: ensure identity still exists and is active (stronger guarantee)
    const identity = await prisma.identity.findUnique({
      where: { id: decoded.identity_id },
    });
    if (!identity || identity.deleted_at || !identity.status) {
      return res.status(401).json({ error: 'Identity not found or disabled' });
    }

    // JWT payload shape returned to callers (e.g. exhibitor-service) — no secrets, only what's needed for authorization
    const payload = {
      identity_id: identity.id,
      actor_type: identity.actor_type,
      actor_id: identity.actor_id,
      email: identity.email,
      roles: decoded.roles || [],
    };
    return res.json(payload);
  } catch (err) {
    console.error('Verify error:', err);
    return res.status(500).json({ error: 'Verification failed' });
  }
}

/**
 * POST /auth/identities/batch (internal)
 * Body: { identity_ids: [1, 2, 3] }
 *
 * ─── THIS IS THE MICROSERVICES REPLACEMENT FOR A JOIN ───
 *
 * In a monolith you'd do:
 *   SELECT e.*, u.email, u.last_login_at
 *   FROM exhibitor_profiles e
 *   JOIN users u ON e.user_id = u.id
 *
 * In microservices, exhibitor-service can't JOIN auth_db.
 * So it does:
 *   1. Query its own DB: SELECT * FROM ExhibitorProfile
 *   2. Collect all identity_ids from the results
 *   3. Call this endpoint: POST /auth/identities/batch { identity_ids: [1,2,3] }
 *   4. Get back a map: { 1: { email, last_login_at }, 2: {...}, 3: {...} }
 *   5. Merge the two datasets in application code
 *
 * This is a BATCH call — one HTTP request for many IDs — to avoid
 * the N+1 problem (calling /auth/identities/1, /auth/identities/2, etc.)
 */
async function batchGetIdentities(req, res) {
  try {
    const { identity_ids } = req.body;
    if (!Array.isArray(identity_ids) || identity_ids.length === 0) {
      return res.status(400).json({ error: 'identity_ids must be a non-empty array' });
    }

    const ids = identity_ids.map(Number).filter((n) => !Number.isNaN(n));
    const identities = await prisma.identity.findMany({
      where: { id: { in: ids }, deleted_at: null },
      select: {
        id: true,
        email: true,
        actor_type: true,
        status: true,
        last_login_at: true,
        created_at: true,
      },
    });

    // Return a map keyed by identity_id for easy lookup by the caller
    const result = {};
    for (const identity of identities) {
      result[identity.id] = identity;
    }
    return res.json(result);
  } catch (err) {
    console.error('Batch get identities error:', err);
    return res.status(500).json({ error: 'Failed to fetch identities' });
  }
}

module.exports = {
  register,
  login,
  refresh,
  logout,
  verify,
  batchGetIdentities,
};
