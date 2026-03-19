# Microservices Auth Demo — Sharing Data Without Copying Tables

A **hands-on teaching demo** that answers the most common question developers ask when moving from a monolith to microservices:

> "If each service has its own database, how do I share users/auth without copying the table everywhere?"

This project shows the industry-standard answer: **one service owns each piece of data; every other service stores only a reference and asks the owner when it needs something.**

---

## Table of Contents

1. [The Problem This Demo Solves](#the-problem-this-demo-solves)
2. [The Golden Rule: One Owner Per Data Domain](#the-golden-rule-one-owner-per-data-domain)
3. [Database Schema Diagram](#database-schema-diagram)
4. [How the Two Databases Relate (Without Copying)](#how-the-two-databases-relate-without-copying)
5. [DB-Level FK vs Logical Reference](#db-level-fk-vs-logical-reference)
6. [Three Patterns for Sharing Data Between Services](#three-patterns-for-sharing-data-between-services)
7. [How Auth Flows Work in This Demo](#how-auth-flows-work-in-this-demo)
8. [Replacing SQL JOINs Across Services (The Real-World Scenario)](#replacing-sql-joins-across-services-the-real-world-scenario)
9. [What Would Go Wrong if You Copied Auth Tables?](#what-would-go-wrong-if-you-copied-auth-tables)
10. [When to Use What Pattern (Decision Guide)](#when-to-use-what-pattern-decision-guide)
11. [Protecting Internal Endpoints](#protecting-internal-endpoints)
12. [How to Run the Demo](#how-to-run-the-demo)
13. [API Reference](#api-reference)
14. [Project Structure](#project-structure)
15. [Tech Stack](#tech-stack)
16. [Common Questions](#common-questions)

---

## The Problem This Demo Solves

In a monolith, everything is in one database. You might have:

```
┌──────────────────────────────────────────────────┐
│  monolith_db                                     │
│                                                  │
│  users            exhibitor_profiles   companies │
│  ─────            ──────────────────   ───────── │
│  id (PK)          id (PK)              id (PK)   │
│  email            user_id (FK→users)   name      │
│  password_hash    first_name                     │
│  ...              last_name                      │
│                   company_id (FK→companies)      │
└──────────────────────────────────────────────────┘
```

This works fine — `user_id` is a real foreign key, the DB enforces it, JOINs are fast.

Now you split into microservices. Each service gets **its own database** (so it can deploy, scale, and change independently). The question becomes:

> "Where does the `users` table go? Do I copy it into every service's DB?"

**No. You don't.** Here's what you do instead.

---

## The Golden Rule: One Owner Per Data Domain

Every piece of data in a microservices system has exactly **one owning service**. That service is the **single source of truth** — the only place that data is created, updated, and deleted.

| Data | Owner | Everyone Else |
|------|-------|---------------|
| Identity, passwords, sessions, tokens | **auth-service** | Stores `identity_id` (an integer). Calls auth-service to verify tokens. |
| Exhibitor profiles, companies | **exhibitor-service** | Auth-service stores `actor_id` (an integer pointing to the profile). |
| Orders (hypothetical) | **order-service** | Stores `identity_id` and `exhibitor_id` as integers. Calls other services if it needs names/emails. |

If a service needs data it doesn't own, it does one of two things:
1. **Asks the owner** at runtime (synchronous HTTP call)
2. **Listens for changes** the owner publishes (async events)

It does **not** copy the table into its own DB.

---

## Database Schema Diagram

![Microservices Auth DB Schema](docs/microservices-auth-db-schema-diagram.png)

---

## How the Two Databases Relate (Without Copying)

Here's what each database actually contains:

```
 auth_db (owned by auth-service)          exhibitor_db (owned by exhibitor-service)
 ──────────────────────────────          ──────────────────────────────────────────

 ┌─────────────────────┐                 ┌──────────────────────────┐
 │ Identity             │                 │ ExhibitorProfile          │
 │─────────────────────│                 │──────────────────────────│
 │ id              (PK)│◄── ─ ─ ─ ─ ─ ─ │ identity_id  (logical ref)│
 │ email               │                 │ id                   (PK)│◄─ ─ ─ ┐
 │ password (hashed)   │  logical ref    │ first_name               │       │
 │ actor_type          │ ─ ─ ─ ─ ─ ─ ─►│ last_name                │       │
 │ actor_id  (logical) │                 │ company_id          (FK) │       │
 │ status              │                 └──────────────────────────┘       │
 │ failed_login_attempts│                                                    │
 │ lockout_until        │                 ┌──────────────────────────┐       │
 └─────────────────────┘                 │ Company                   │       │
        │ DB FK                           │──────────────────────────│       │
 ┌──────┴──────────────┐                 │ id                   (PK)│       │
 │ Session              │                 │ name                     │       │
 │─────────────────────│                 └──────────────────────────┘       │
 │ identity_id    (FK) │                                                    │
 │ access_token        │                   No Identity, Session, or Token   │
 │ refresh_token       │                   tables here — THAT'S THE POINT   │
 └─────────────────────┘                                                    │
 ┌─────────────────────┐                  ─ ─ ─  = logical reference        │
 │ Token                │                  ─────  = real DB foreign key      │
 │─────────────────────│                                                    │
 │ identity_id    (FK) │                  actor_id in auth_db points here ──┘
 │ token               │
 │ token_type          │
 └─────────────────────┘
```

Notice:
- **auth_db** has Identity, Session, Token. Passwords live here and **only** here.
- **exhibitor_db** has ExhibitorProfile and Company. No auth tables.
- The two databases are connected by **integers** (`identity_id` and `actor_id`), not by database-level foreign keys.

---

## DB-Level FK vs Logical Reference

This is the concept that trips up most developers coming from monolith land.

### DB-Level Foreign Key (within one database)

```sql
-- Both tables are in the SAME database, so this works:
ALTER TABLE "Session"
  ADD CONSTRAINT "Session_identity_id_fkey"
  FOREIGN KEY ("identity_id") REFERENCES "Identity"("id");
```

The database **enforces** this: you can't insert a Session pointing to a non-existent Identity. Deletes can cascade. JOINs are fast. This is what you're used to.

### Logical Reference (across databases)

```sql
-- ExhibitorProfile.identity_id in exhibitor_db
-- "points to" Identity.id in auth_db
-- But there is NO CONSTRAINT — different databases can't reference each other

-- This column is just an integer:
"identity_id" INTEGER NOT NULL UNIQUE
-- The meaning ("this is Identity #7 in auth_db") is enforced by APPLICATION CODE,
-- not by the database.
```

The database does **not** enforce this. If Identity #7 is deleted in auth_db, exhibitor_db won't know or stop it. Your application code (or event system) is responsible for keeping things consistent.

### When is a logical reference OK?

Always, in microservices. It's the standard approach. You maintain consistency through:
- **Sync calls** at write time (this demo: auth-service calls exhibitor-service to create the profile before responding to the client)
- **Events** (production: auth-service publishes `identity.deleted`, exhibitor-service listens and soft-deletes the profile)
- **Reconciliation jobs** (periodic checks that find orphaned records)

---

## Three Patterns for Sharing Data Between Services

In microservices, you have three tools for getting data across service boundaries. This demo uses Pattern 1; Pattern 2 is shown in code comments; Pattern 3 is described here.

### Pattern 1: Synchronous HTTP (Request → Response)

```
Client                auth-service              exhibitor-service
  │                        │                           │
  │  POST /auth/register   │                           │
  │───────────────────────►│                           │
  │                        │  POST /exhibitors/profile │
  │                        │──────────────────────────►│
  │                        │     { actor_id: 1 }       │
  │                        │◄──────────────────────────│
  │   { access_token }     │                           │
  │◄───────────────────────│                           │
```

**Used in this demo for:**
- Registration (auth creates identity, calls exhibitor to create profile)
- Token verification (exhibitor calls auth to verify JWT on every request)

**Pros:** Simple, immediate consistency, easy to debug.
**Cons:** Tight coupling (exhibitor-service must be up for registration to work), added latency.

### Pattern 2: Event-Driven (Publish → Subscribe)

```
Client                auth-service       Message Broker      exhibitor-service
  │                        │                   │                     │
  │  POST /auth/register   │                   │                     │
  │───────────────────────►│                   │                     │
  │                        │  publish event    │                     │
  │   { access_token }     │  "identity.       │                     │
  │◄───────────────────────│   registered"     │                     │
  │                        │──────────────────►│                     │
  │                        │                   │  deliver event      │
  │                        │                   │────────────────────►│
  │                        │                   │                     │ creates profile
  │                        │                   │                     │ asynchronously
```

**Used in production for:**
- Registration (auth publishes event, exhibitor subscribes and creates profile)
- Account deletion, status changes, password resets

**Pros:** Services are decoupled (exhibitor can be down; it'll process events when back). Better scalability.
**Cons:** Eventual consistency (profile may not exist for a few seconds after registration). More infrastructure (message broker).

**Message broker options:** RabbitMQ (`amqplib`), Kafka (`kafkajs`), AWS SNS/SQS (`@aws-sdk/client-sns`), Redis Streams.

### Pattern 3: Data Enrichment at the API Gateway / BFF

```
Client               API Gateway          auth-service       exhibitor-service
  │                      │                     │                     │
  │  GET /me             │                     │                     │
  │─────────────────────►│  GET /auth/verify   │                     │
  │                      │────────────────────►│                     │
  │                      │  { identity_id,     │                     │
  │                      │    email, ... }     │                     │
  │                      │◄────────────────────│                     │
  │                      │                     │                     │
  │                      │  GET /exhibitors/me │                     │
  │                      │────────────────────────────────────────── ►│
  │                      │  { first_name,      │                     │
  │                      │    company, ... }   │                     │
  │                      │◄──────────────────────────────────────────│
  │                      │                     │                     │
  │  { email, first_name,│                     │                     │
  │    company, ... }    │                     │                     │
  │◄─────────────────────│                     │                     │
```

**Used when:** The client needs data from multiple services in one response (e.g. "show me my email AND my profile AND my orders"). Instead of the client calling three services, an API gateway or BFF (Backend For Frontend) aggregates the calls.

**Pros:** Clean client API, single request.
**Cons:** Gateway becomes a bottleneck, needs careful timeout handling.

---

## How Auth Flows Work in This Demo

### Registration (writing data across services)

```
1. Client sends POST /auth/register to auth-service
   Body: { email, password, firstName, lastName }

2. auth-service:
   a. Hash password with bcrypt
   b. Create Identity record in auth_db (actor_id = 0 temporarily)
   c. HTTP call: POST exhibitor-service/exhibitors/profile
      with { identity_id, first_name, last_name }
   d. exhibitor-service creates ExhibitorProfile in exhibitor_db,
      returns { actor_id: <profile.id> }
   e. Update Identity.actor_id = returned actor_id
   f. Generate JWT + refresh token, create Session
   g. Return tokens to client

If step (c) fails, auth-service DELETES the Identity (rollback).
This is the "saga" pattern in its simplest form.
```

### Authenticated Request (reading data across services)

```
1. Client sends GET /exhibitors/profile/me to exhibitor-service
   Header: Authorization: Bearer <access_token>

2. exhibitor-service auth middleware:
   a. Extract token from Authorization header
   b. HTTP call: GET auth-service/auth/verify
      with Bearer token + X-Internal-API-Key header
   c. auth-service validates JWT, checks Identity is active,
      returns { identity_id, actor_type, actor_id, email, roles }
   d. Middleware attaches this payload to req.identity

3. exhibitor-service controller:
   a. Read req.identity.actor_id (this is the ExhibitorProfile.id in OUR db)
   b. Query exhibitor_db: SELECT * FROM ExhibitorProfile WHERE id = actor_id
   c. Return profile to client

The exhibitor-service NEVER validates the JWT itself.
It NEVER queries auth_db. It asks auth-service and trusts the answer.
```

### Token Refresh

```
1. Client sends POST /auth/refresh with { refresh_token }
2. auth-service verifies the refresh token JWT
3. Looks up the Identity, generates a new access_token
4. Returns the new access_token (client uses this for subsequent requests)
```

### Logout

```
1. Client sends POST /auth/logout with Bearer token
2. auth-service marks the Session as inactive (is_active = false)
3. Subsequent calls with that token will still pass JWT verification
   (the token is cryptographically valid) but you could add a session
   check in /auth/verify for strict logout enforcement.
```

---

## Replacing SQL JOINs Across Services (The Real-World Scenario)

This is the question every developer asks once the basics click:

> "OK, auth is in one DB and profiles are in another — but I used to just JOIN them. How do I get a combined result now?"

### The Monolith Query You're Used To

Imagine you need a "Company Directory" page showing every exhibitor with their name, company, email, and last login time. In a monolith:

```sql
SELECT
  ep.id,
  ep.first_name,
  ep.last_name,
  c.name         AS company,
  u.email,                        -- comes from users table
  u.last_login_at                 -- comes from users table
FROM exhibitor_profiles ep
LEFT JOIN companies c ON ep.company_id = c.id
JOIN users u ON ep.user_id = u.id
ORDER BY ep.first_name;
```

One query, three tables, instant result. Beautiful.

But now `users` (Identity) is in **auth_db** and exhibitor_profiles + companies are in **exhibitor_db**. You literally cannot write that JOIN.

### The Microservices Replacement: Fetch → Collect → Batch → Merge

Instead of one SQL query, you do four steps in application code:

```
┌─────────────────────────────────────────────────────────────────────┐
│ STEP 1 — FETCH: Query your own DB                                   │
│                                                                     │
│  exhibitor_db:                                                      │
│  SELECT ep.*, c.name FROM exhibitor_profiles ep                     │
│  LEFT JOIN companies c ON ep.company_id = c.id                      │
│                                                                     │
│  This JOIN is fine — both tables are in the same database.          │
│  Result: [ { id:1, first_name:"Alice", identity_id:1, ... },       │
│            { id:2, first_name:"Bob",   identity_id:2, ... } ]      │
└────────────────────────────────────┬────────────────────────────────┘
                                     │
                                     ▼
┌─────────────────────────────────────────────────────────────────────┐
│ STEP 2 — COLLECT: Gather identity_ids from the results              │
│                                                                     │
│  identityIds = [1, 2]  (extracted from each profile row)            │
│                                                                     │
│  This is like collecting the user_ids you would have passed          │
│  to "WHERE id IN (...)" in a monolith.                              │
└────────────────────────────────────┬────────────────────────────────┘
                                     │
                                     ▼
┌─────────────────────────────────────────────────────────────────────┐
│ STEP 3 — BATCH: One HTTP call to auth-service                       │
│                                                                     │
│  POST http://auth-service:3001/auth/identities/batch                │
│  Body: { "identity_ids": [1, 2] }                                   │
│  Headers: { "X-Internal-API-Key": "..." }                           │
│                                                                     │
│  Response: {                                                        │
│    "1": { "email": "alice@x.com", "last_login_at": "..." },        │
│    "2": { "email": "bob@x.com",   "last_login_at": "..." }         │
│  }                                                                  │
│                                                                     │
│  ⚠ WHY BATCH? If you have 100 exhibitors and fetch each identity   │
│    individually (GET /identities/1, GET /identities/2, ...) that's  │
│    100 HTTP round-trips. With one batch call, it's 1.               │
│    This is the microservices equivalent of WHERE id IN (1,2,...100). │
└────────────────────────────────────┬────────────────────────────────┘
                                     │
                                     ▼
┌─────────────────────────────────────────────────────────────────────┐
│ STEP 4 — MERGE: Combine the two datasets in application code        │
│                                                                     │
│  directory = profiles.map(profile => ({                             │
│    ...profile,                                                      │
│    email:        identityMap[profile.identity_id]?.email,           │
│    last_login_at: identityMap[profile.identity_id]?.last_login_at,  │
│  }));                                                               │
│                                                                     │
│  This is the "JOIN" — it just happens in JavaScript instead of SQL. │
└─────────────────────────────────────────────────────────────────────┘
```

### Try It Yourself

This demo implements both scenarios as real endpoints you can call.

**Single exhibitor with enriched identity data** (replaces a single-row JOIN):

```bash
# Get exhibitor #1 with their email + login info from auth-service
curl http://localhost:3002/exhibitors/1/full \
  -H "Authorization: Bearer $TOKEN"
```

Response:

```json
{
  "id": 1,
  "identity_id": 1,
  "first_name": "Alice",
  "last_name": "Smith",
  "full_name": "Alice Smith",
  "phone": null,
  "company": null,
  "identity": {
    "email": "alice@example.com",
    "status": true,
    "last_login_at": "2026-03-19T...",
    "account_created_at": "2026-03-19T..."
  }
}
```

**Company directory listing** (replaces a multi-row JOIN):

```bash
# List all exhibitors with email + login info merged from auth-service
curl http://localhost:3002/exhibitors/directory \
  -H "Authorization: Bearer $TOKEN"
```

Response:

```json
[
  {
    "id": 1,
    "first_name": "Alice",
    "last_name": "Smith",
    "full_name": "Alice Smith",
    "phone": null,
    "company": null,
    "email": "alice@example.com",
    "last_login_at": "2026-03-19T...",
    "account_active": true
  }
]
```

### Side-by-Side Comparison

| | Monolith | Microservices |
|---|---------|---------------|
| **Query** | `SELECT ... FROM ep JOIN users u ...` | Step 1: Query own DB. Step 3: HTTP batch call. Step 4: Merge. |
| **Performance** | Single DB round-trip | 2 round-trips (own DB + HTTP to auth-service) |
| **JOINs within same service** | N/A (everything is one DB) | Still works fine — `exhibitor_profiles JOIN companies` is a normal local JOIN |
| **JOINs across services** | Normal SQL JOIN | HTTP call + app-level merge |
| **N+1 problem** | Solved with JOIN | Solved with batch endpoint (`POST /auth/identities/batch`) |
| **Coupling** | Tables are coupled in one schema | Services are independent; only share integer IDs + HTTP contracts |

### The N+1 Problem in Microservices (and How to Avoid It)

The biggest trap developers fall into:

```
❌ BAD: N+1 pattern (one HTTP call per exhibitor)

for each profile in profiles:
    identity = HTTP GET /auth/identities/{profile.identity_id}   // 💀 100 profiles = 100 calls
    profile.email = identity.email
```

```
✅ GOOD: Batch pattern (one HTTP call for all exhibitors)

identityIds = profiles.map(p => p.identity_id)                  // collect all IDs
identityMap = HTTP POST /auth/identities/batch { identityIds }   // 1 call, get all
for each profile in profiles:
    profile.email = identityMap[profile.identity_id].email       // instant lookup
```

This is exactly what `GET /exhibitors/directory` does in this demo. Check the code in `exhibitor-service/src/controllers/exhibitorController.js` — every step is commented.

### What About Pagination?

When the directory grows to thousands of rows, you paginate the local query and only batch-fetch identities for the current page:

```
Page 1: SELECT ... FROM exhibitor_profiles LIMIT 20 OFFSET 0
         → collect 20 identity_ids
         → batch-fetch 20 identities
         → merge and return

Page 2: SELECT ... FROM exhibitor_profiles LIMIT 20 OFFSET 20
         → collect 20 identity_ids
         → batch-fetch 20 identities
         → merge and return
```

The batch call stays small regardless of total data size.

### When This Pattern Isn't Enough

For complex reporting (e.g. "show me all exhibitors grouped by company with total logins per month"), doing HTTP calls per page gets slow. At that point you move to:

- **CQRS / Read Models**: Maintain a denormalized read-only copy (e.g. `exhibitor_directory` table) in a reporting DB, kept in sync by events.
- **Data Warehouse**: ETL data from both services into a warehouse (e.g. BigQuery, Redshift) and run analytical queries there.

The principle stays the same: the **source of truth** lives in each service's DB; the read model is a **derived, disposable copy** for query convenience.

---

## What Would Go Wrong if You Copied Auth Tables?

Here's a concrete scenario to understand why this matters:

### Scenario: 5 services, each with their own `users` table

```
auth_db.users         exhibitor_db.users     order_db.users
───────────           ──────────────────     ──────────────
id, email, password   id, email, password    id, email, password

vendor_db.users       notification_db.users
───────────────       ────────────────────
id, email, password   id, email, password
```

Now a user changes their password. What happens?
- You update `auth_db.users.password` — but the other 4 copies are stale.
- Or you update all 5... but what if `order_db` is down? Now you have inconsistency.
- Or you build a sync system to keep all 5 in sync... congratulations, you've built a distributed database, poorly.

**With the correct pattern (this demo):**

```
auth_db (auth-service)            exhibitor_db            order_db
──────────────────────            ────────────            ────────
Identity: id, email, password     identity_id (int)       identity_id (int)
Session, Token                    (no password)           (no password)
```

Password changed? Update it once in auth_db. Done. Every other service doesn't store passwords — they verify tokens with auth-service. Zero sync needed.

User locked out? Set `Identity.status = false` in auth_db. Next time any service calls `/auth/verify`, the response is 401. Instant, consistent, zero copies to update.

---

## When to Use What Pattern (Decision Guide)

| Situation | Pattern | Why |
|-----------|---------|-----|
| Verifying a JWT on every request | Sync HTTP → `/auth/verify` | Must be real-time; can't serve stale auth |
| Creating a profile during registration | Sync HTTP (this demo) or Events (production) | Sync is simpler; events are more resilient |
| User changes email in auth-service; exhibitor-service caches name | Event: `identity.email_changed` | Not urgent; eventual consistency is fine |
| User deletes account | Event: `identity.deleted` | Each service cleans up its own data async |
| Client needs data from 3 services in one API call | API Gateway / BFF aggregation | Don't make the client call 3 endpoints |
| Service needs a count or aggregate from another service | Sync HTTP with caching | Ask the owner, cache the result briefly |
| Reporting across all services | Dedicated reporting DB (CQRS) | ETL/replicate read-only copies to a data warehouse |

### Rule of thumb

- **Need an answer RIGHT NOW to serve this request?** → Sync HTTP
- **Something happened; other services should react eventually?** → Events
- **Need to combine data from multiple owners?** → API Gateway / BFF
- **Need analytics across all services?** → Data warehouse / CQRS read model

---

## Protecting Internal Endpoints

Not all endpoints are for external clients. Some are service-to-service only:

| Endpoint | Who Calls It | Protection |
|----------|-------------|------------|
| `POST /auth/register` | External client | Public (no auth needed) |
| `POST /auth/login` | External client | Public |
| `GET /auth/verify` | exhibitor-service (internal) | `X-Internal-API-Key` header |
| `POST /auth/identities/batch` | exhibitor-service (internal) | `X-Internal-API-Key` header |
| `POST /exhibitors/profile` | auth-service (internal) | `X-Internal-API-Key` header |
| `GET /exhibitors/profile/me` | External client | Bearer JWT token |
| `GET /exhibitors/directory` | External client | Bearer JWT token |
| `GET /exhibitors/:id/full` | External client | Bearer JWT token |

The `X-Internal-API-Key` is a shared secret between services. In production, you'd use:
- **Mutual TLS (mTLS)** — services authenticate each other with certificates
- **Service mesh** (Istio, Linkerd) — handles auth between services at the infrastructure level
- **OAuth2 client credentials** — services get their own tokens

For this teaching demo, a simple API key in the header is enough to demonstrate the concept.

---

## How to Run the Demo

### Prerequisites

- Docker and Docker Compose
- (Optional) Node 20+ and npm if you want to run services locally without Docker

### Start Everything

```bash
cd microservices-data-pattern-demo
sudo docker-compose up --build -d
```

This starts:
- **postgres-auth** — auth_db on port 5432
- **postgres-exhibitor** — exhibitor_db on port 5433
- **auth-service** — on port 3001 (runs Prisma migrations, then starts Express)
- **exhibitor-service** — on port 3002 (runs Prisma migrations, then starts Express)

### Verify Services Are Running

```bash
sudo docker ps
# All 4 containers should show "Up"

curl http://localhost:3001/health
# → {"status":"ok","service":"auth-service"}

curl http://localhost:3002/health
# → {"status":"ok","service":"exhibitor-service"}
```

### Tear Down

```bash
sudo docker-compose down       # stop containers
sudo docker-compose down -v    # stop and delete volumes (wipes DB data)
```

---

## API Reference

### Step 1: Register

```bash
curl -X POST http://localhost:3001/auth/register \
  -H "Content-Type: application/json" \
  -d '{
    "email": "alice@example.com",
    "password": "secret123",
    "firstName": "Alice",
    "lastName": "Smith"
  }'
```

Response:

```json
{
  "message": "Registered successfully",
  "access_token": "eyJhbGci...",
  "refresh_token": "eyJhbGci...",
  "expires_in": "15m",
  "identity": {
    "identity_id": 1,
    "actor_type": "exhibitor",
    "actor_id": 1,
    "email": "alice@example.com",
    "roles": []
  }
}
```

### Step 2: Use the Access Token

Copy **only** the `access_token` value (not the refresh token, not the quotes):

```bash
# Save token to a variable for convenience
TOKEN="eyJhbGci..."

# Get your own profile
curl http://localhost:3002/exhibitors/profile/me \
  -H "Authorization: Bearer $TOKEN"
```

Response:

```json
{
  "id": 1,
  "identity_id": 1,
  "first_name": "Alice",
  "last_name": "Smith",
  "full_name": "Alice Smith",
  "phone": null,
  "company_id": null,
  "status": true,
  "company": null
}
```

### Step 3: Update Profile

```bash
curl -X PUT http://localhost:3002/exhibitors/profile/me \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"phone": "+1-555-1234"}'
```

### Step 4: Login (returning user)

```bash
curl -X POST http://localhost:3001/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email": "alice@example.com", "password": "secret123"}'
```

### Step 5: Refresh a Token

```bash
curl -X POST http://localhost:3001/auth/refresh \
  -H "Content-Type: application/json" \
  -d '{"refresh_token": "eyJhbGci..."}'
```

### Step 6: Logout

```bash
curl -X POST http://localhost:3001/auth/logout \
  -H "Authorization: Bearer $TOKEN"
```

### Step 7: Cross-Service Data (the JOIN replacement)

These are the endpoints that demonstrate what you'd do instead of a SQL JOIN across databases.

**Single exhibitor with enriched identity data:**

```bash
# In a monolith this would be: SELECT ep.*, u.email FROM ... JOIN users u ...
curl http://localhost:3002/exhibitors/1/full \
  -H "Authorization: Bearer $TOKEN"
```

**Full directory listing (all exhibitors + their emails from auth-service):**

```bash
# In a monolith this would be: SELECT ep.*, c.name, u.email FROM ... JOIN ... JOIN ...
curl http://localhost:3002/exhibitors/directory \
  -H "Authorization: Bearer $TOKEN"
```

---

## Project Structure

```
microservices-data-pattern-demo/
│
├── docker-compose.yml              # 4 containers: 2 Postgres DBs + 2 Node services
│
├── auth-service/                   # Port 3001 — SOLE OWNER of identity/auth
│   ├── Dockerfile
│   ├── package.json
│   ├── .env
│   ├── prisma/
│   │   ├── schema.prisma           # Identity, Session, Token
│   │   └── migrations/
│   └── src/
│       ├── index.js                # Express app entry point
│       ├── routes/auth.js          # Route definitions
│       ├── controllers/
│       │   └── authController.js   # register, login, refresh, logout, verify, batchGetIdentities
│       ├── middleware/
│       │   └── internalApiKey.js   # Protects /auth/verify from external access
│       └── models/                 # (Prisma handles models via schema)
│
├── exhibitor-service/              # Port 3002 — domain logic only, NO auth tables
│   ├── Dockerfile
│   ├── package.json
│   ├── .env
│   ├── prisma/
│   │   ├── schema.prisma           # ExhibitorProfile, Company (no passwords!)
│   │   └── migrations/
│   └── src/
│       ├── index.js
│       ├── routes/exhibitor.js
│       ├── controllers/
│       │   └── exhibitorController.js  # CRUD + getDirectory, getExhibitorFull (JOIN replacement)
│       ├── middleware/
│       │   ├── authMiddleware.js    # Calls auth-service /auth/verify
│       │   └── internalApiKey.js    # Protects POST /exhibitors/profile
│       └── models/
│
└── docs/
    └── microservices-auth-db-schema-diagram.png
```

---

## Tech Stack

| Tool | Purpose |
|------|---------|
| **Node.js + Express** | HTTP server for both services |
| **Prisma ORM** | Database access and migrations |
| **PostgreSQL** | Two separate databases (auth_db, exhibitor_db) |
| **JWT (jsonwebtoken)** | Token issuance (auth-service) and payload transport |
| **bcrypt** | Password hashing (auth-service only) |
| **axios** | HTTP client for service-to-service calls |
| **Docker + docker-compose** | Run everything with one command |

---

## Common Questions

### "Why not just use one shared database?"

You can — and for small teams it's often fine. But a shared database means:
- All services are coupled to one schema (change a column, redeploy everything)
- One service's heavy queries affect another's performance
- You can't scale or deploy services independently
- Ownership is ambiguous (who is responsible for the `users` table?)

Database-per-service is the standard for teams that want true independence between services.

### "Can I verify the JWT locally instead of calling auth-service?"

Yes. If you embed the user's roles and status in the JWT and share the `JWT_SECRET`, the exhibitor-service can verify the token locally with `jwt.verify()`. This is faster (no HTTP call) but has a trade-off: if you disable a user in auth-service, the JWT is still valid until it expires. The approach in this demo (verify via HTTP) gives you **real-time** revocation — the moment you flip `Identity.status = false`, the next verify call returns 401.

**Hybrid approach (common in production):** Verify JWT signature locally for speed, but call auth-service periodically or on sensitive operations to check if the user is still active.

### "What if exhibitor-service is down when I register?"

With synchronous HTTP (this demo): registration fails. Auth-service rolls back (deletes the Identity) and returns a 502 error.

With events (production pattern): auth-service publishes the event and succeeds immediately. When exhibitor-service comes back online, it processes the event and creates the profile. The user can log in right away; their profile appears shortly after.

### "How do I add a third service (e.g. order-service)?"

1. Create `order-service/` with its own Prisma schema and DB (`order_db`)
2. Store `identity_id` (integer) in your Order model — logical reference, no FK
3. Copy the `authMiddleware.js` from exhibitor-service (it calls `/auth/verify`)
4. Add the service to `docker-compose.yml` with a new Postgres container
5. That's it. Order-service doesn't need auth tables; it trusts auth-service

### "Is this the same as OAuth2 / OpenID Connect?"

The pattern is the same idea. In this demo, auth-service is a simplified identity provider. In production, you might use:
- **Keycloak** or **Auth0** as the identity provider
- **OpenID Connect** for standardized token issuance and verification
- Your domain services still store only `identity_id` and verify tokens against the provider

The architectural principle — one owner for identity, everyone else just holds a reference — is identical.

---

## Key Takeaways

1. **Never copy auth tables** across services. One service owns identity; others store only an ID.
2. **Logical references** (plain integer columns) replace database foreign keys across service boundaries.
3. **Synchronous HTTP** is the simplest way to share data at runtime. Move to **events** for resilience at scale.
4. **Internal API keys** (or mTLS in production) protect service-to-service endpoints from external access.
5. **Each service's database is private.** No service should read another service's database directly — always go through the API.
