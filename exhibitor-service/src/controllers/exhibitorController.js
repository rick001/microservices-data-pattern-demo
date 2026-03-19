/**
 * Exhibitor controller — profile CRUD + cross-service data enrichment
 *
 * createProfile is called by auth-service (internal) with identity_id and profile fields.
 * We create the record in OUR database and return actor_id so auth-service can
 * update Identity.actor_id. No DB-level link between the two DBs — only logical refs.
 *
 * getExhibitorFull and getDirectory demonstrate the pattern that REPLACES
 * SQL JOINs across services: query your own DB → collect identity_ids →
 * batch-fetch from auth-service → merge in application code.
 */
const axios = require('axios');
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL;
const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY;

/**
 * POST /exhibitors/profile (internal)
 * Body: { identity_id, first_name, last_name, phone?, company_id? }
 * Called by auth-service after it creates the Identity. We create the profile
 * and return { actor_id } so auth-service can store the logical reference.
 */
async function createProfile(req, res) {
  try {
    const { identity_id, first_name, last_name, phone, company_id } = req.body;
    if (!identity_id || !first_name || !last_name) {
      return res.status(400).json({
        error: 'Missing required fields: identity_id, first_name, last_name',
      });
    }

    const full_name = [first_name, last_name].filter(Boolean).join(' ');
    const profile = await prisma.exhibitorProfile.create({
      data: {
        identity_id: Number(identity_id),
        first_name,
        last_name,
        full_name: full_name || null,
        phone: phone || null,
        company_id: company_id ? Number(company_id) : null,
        status: true,
      },
    });

    return res.status(201).json({ actor_id: profile.id });
  } catch (err) {
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'Profile already exists for this identity_id' });
    }
    console.error('Create profile error:', err);
    return res.status(500).json({ error: 'Failed to create profile' });
  }
}

/**
 * GET /exhibitors/profile/me (protected)
 * req.identity is set by auth middleware (payload from auth-service verify).
 * We use identity.actor_id as the exhibitor profile ID in OUR database.
 */
async function getMyProfile(req, res) {
  try {
    const { actor_id, actor_type } = req.identity;
    if (actor_type !== 'exhibitor') {
      return res.status(403).json({ error: 'Not an exhibitor profile' });
    }

    const profile = await prisma.exhibitorProfile.findFirst({
      where: { id: actor_id, deleted_at: null },
      include: { company: true },
    });
    if (!profile) {
      return res.status(404).json({ error: 'Profile not found' });
    }
    return res.json(profile);
  } catch (err) {
    console.error('Get my profile error:', err);
    return res.status(500).json({ error: 'Failed to fetch profile' });
  }
}

/**
 * PUT /exhibitors/profile/me (protected)
 */
async function updateMyProfile(req, res) {
  try {
    const { actor_id, actor_type } = req.identity;
    if (actor_type !== 'exhibitor') {
      return res.status(403).json({ error: 'Not an exhibitor profile' });
    }

    const { first_name, last_name, phone, company_id } = req.body;
    const current = await prisma.exhibitorProfile.findFirst({
      where: { id: actor_id, deleted_at: null },
    });
    if (!current) {
      return res.status(404).json({ error: 'Profile not found' });
    }

    const updates = {};
    if (first_name !== undefined) updates.first_name = first_name;
    if (last_name !== undefined) updates.last_name = last_name;
    if (phone !== undefined) updates.phone = phone;
    if (company_id !== undefined) updates.company_id = company_id ? Number(company_id) : null;
    const fn = updates.first_name ?? current.first_name;
    const ln = updates.last_name ?? current.last_name;
    updates.full_name = [fn, ln].filter(Boolean).join(' ');

    const updated = await prisma.exhibitorProfile.update({
      where: { id: actor_id },
      data: updates,
      include: { company: true },
    });
    return res.json(updated);
  } catch (err) {
    console.error('Update my profile error:', err);
    return res.status(500).json({ error: 'Failed to update profile' });
  }
}

/**
 * GET /exhibitors/:id (protected)
 * Fetch any exhibitor by ID (e.g. for admin or peer lookup).
 */
async function getExhibitorById(req, res) {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (Number.isNaN(id)) {
      return res.status(400).json({ error: 'Invalid exhibitor id' });
    }

    const profile = await prisma.exhibitorProfile.findFirst({
      where: { id, deleted_at: null },
      include: { company: true },
    });
    if (!profile) {
      return res.status(404).json({ error: 'Exhibitor not found' });
    }
    return res.json(profile);
  } catch (err) {
    console.error('Get exhibitor error:', err);
    return res.status(500).json({ error: 'Failed to fetch exhibitor' });
  }
}

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * REPLACING SQL JOINs ACROSS MICROSERVICES
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * In a MONOLITH you'd write ONE query:
 *
 *   SELECT
 *     ep.id, ep.first_name, ep.last_name, ep.phone,
 *     c.name  AS company_name,
 *     u.email, u.last_login_at
 *   FROM exhibitor_profiles ep
 *   LEFT JOIN companies c ON ep.company_id = c.id
 *   JOIN users u ON ep.user_id = u.id
 *   WHERE ep.id = 1;
 *
 * That's fast — one query, one database, done.
 *
 * In MICROSERVICES you CAN'T do that because:
 *   - exhibitor_profiles and companies are in exhibitor_db
 *   - users (Identity) is in auth_db
 *   - You cannot JOIN across databases
 *
 * Instead you do the "Fetch → Collect → Batch → Merge" pattern:
 *
 *   Step 1: Query YOUR DB (exhibitor_db) for the profile + company (local JOIN is fine)
 *   Step 2: Collect the identity_id(s) from the results
 *   Step 3: Batch-fetch from auth-service: POST /auth/identities/batch { identity_ids: [...] }
 *   Step 4: Merge the two datasets in application code
 *
 * The two endpoints below (getExhibitorFull, getDirectory) demonstrate this.
 * ═══════════════════════════════════════════════════════════════════════════
 */

/**
 * Helper: batch-fetch identity data from auth-service.
 * Accepts an array of identity_ids, returns a map { id → { email, status, ... } }.
 *
 * This is the equivalent of the "JOIN users" part of the monolith query,
 * except it happens over HTTP instead of SQL.
 */
async function fetchIdentitiesByIds(identityIds) {
  if (!identityIds.length) return {};
  try {
    const response = await axios.post(
      `${AUTH_SERVICE_URL}/auth/identities/batch`,
      { identity_ids: identityIds },
      {
        headers: { 'X-Internal-API-Key': INTERNAL_API_KEY },
        timeout: 5000,
      }
    );
    return response.data; // { "1": { email, status, ... }, "2": { ... } }
  } catch (err) {
    console.error('Failed to fetch identities from auth-service:', err.message);
    return {};
  }
}

/**
 * GET /exhibitors/:id/full (protected)
 *
 * ─── SINGLE-ROW ENRICHMENT (replaces a single-row JOIN) ───
 *
 * Monolith equivalent:
 *   SELECT ep.*, c.name, u.email, u.last_login_at
 *   FROM exhibitor_profiles ep
 *   LEFT JOIN companies c ON ep.company_id = c.id
 *   JOIN users u ON ep.user_id = u.id
 *   WHERE ep.id = :id
 *
 * Microservices approach:
 *   1. Query exhibitor_db for the profile + company (local JOIN — fine, same DB)
 *   2. Call auth-service for the identity data (cross-service — HTTP)
 *   3. Merge and return
 */
async function getExhibitorFull(req, res) {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (Number.isNaN(id)) {
      return res.status(400).json({ error: 'Invalid exhibitor id' });
    }

    // Step 1: local query (this is the JOIN we CAN still do — both tables are in exhibitor_db)
    const profile = await prisma.exhibitorProfile.findFirst({
      where: { id, deleted_at: null },
      include: { company: true },
    });
    if (!profile) {
      return res.status(404).json({ error: 'Exhibitor not found' });
    }

    // Step 2–3: fetch identity data from auth-service (replaces "JOIN users")
    const identityMap = await fetchIdentitiesByIds([profile.identity_id]);
    const identity = identityMap[profile.identity_id] || null;

    // Step 4: merge into one response (the app-level "JOIN")
    return res.json({
      ...profile,
      identity: identity
        ? {
            email: identity.email,
            status: identity.status,
            last_login_at: identity.last_login_at,
            account_created_at: identity.created_at,
          }
        : null,
    });
  } catch (err) {
    console.error('Get exhibitor full error:', err);
    return res.status(500).json({ error: 'Failed to fetch exhibitor details' });
  }
}

/**
 * GET /exhibitors/directory (protected)
 *
 * ─── MULTI-ROW ENRICHMENT (replaces a list query with JOIN) ───
 *
 * Monolith equivalent:
 *   SELECT ep.id, ep.first_name, ep.last_name, c.name AS company,
 *          u.email, u.last_login_at
 *   FROM exhibitor_profiles ep
 *   LEFT JOIN companies c ON ep.company_id = c.id
 *   JOIN users u ON ep.user_id = u.id
 *   ORDER BY ep.first_name
 *
 * Microservices approach (the "Fetch → Collect → Batch → Merge" pattern):
 *   1. FETCH: Query exhibitor_db for all profiles + companies
 *   2. COLLECT: Gather all unique identity_ids from the results
 *   3. BATCH: One HTTP call to auth-service with all IDs (avoids N+1 calls)
 *   4. MERGE: Loop through profiles, attach identity data from the map
 */
async function getDirectory(req, res) {
  try {
    // Step 1 — FETCH: query our own DB (exhibitor_db)
    const profiles = await prisma.exhibitorProfile.findMany({
      where: { deleted_at: null, status: true },
      include: { company: true },
      orderBy: { first_name: 'asc' },
    });

    if (profiles.length === 0) {
      return res.json([]);
    }

    // Step 2 — COLLECT: gather identity_ids (like collecting user_ids for a JOIN)
    const identityIds = [...new Set(profiles.map((p) => p.identity_id))];

    // Step 3 — BATCH: one HTTP call replaces "JOIN users ON ..."
    //
    // WHY BATCH instead of N individual calls?
    // If we have 100 exhibitors and call GET /auth/identities/:id for each,
    // that's 100 HTTP round-trips. With POST /auth/identities/batch we make 1.
    // This is the microservices equivalent of "WHERE id IN (1, 2, 3, ...)".
    const identityMap = await fetchIdentitiesByIds(identityIds);

    // Step 4 — MERGE: combine the two datasets (the app-level JOIN)
    const directory = profiles.map((profile) => {
      const identity = identityMap[profile.identity_id];
      return {
        id: profile.id,
        first_name: profile.first_name,
        last_name: profile.last_name,
        full_name: profile.full_name,
        phone: profile.phone,
        company: profile.company?.name || null,
        email: identity?.email || null,
        last_login_at: identity?.last_login_at || null,
        account_active: identity?.status ?? null,
      };
    });

    return res.json(directory);
  } catch (err) {
    console.error('Get directory error:', err);
    return res.status(500).json({ error: 'Failed to fetch directory' });
  }
}

module.exports = {
  createProfile,
  getMyProfile,
  updateMyProfile,
  getExhibitorById,
  getExhibitorFull,
  getDirectory,
};
