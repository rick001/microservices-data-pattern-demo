/**
 * Auth Service — Entry Point
 *
 * This service is the SINGLE source of truth for identity and authentication.
 * No other microservice should store passwords, sessions, or tokens.
 * Other services only store identity_id as a logical reference and verify
 * incoming requests by calling our /auth/verify endpoint with the JWT.
 */
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const authRoutes = require('./routes/auth');

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

// Health check (no auth required)
app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'auth-service' });
});

app.use('/auth', authRoutes);

app.listen(PORT, () => {
  console.log(`Auth service running on port ${PORT}`);
});
