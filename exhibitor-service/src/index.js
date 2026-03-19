/**
 * Exhibitor Service — Entry Point
 *
 * This service owns only exhibitor domain data (profiles, companies).
 * It does NOT store passwords, sessions, or tokens. For every protected
 * request, we call auth-service GET /auth/verify with the Bearer token
 * and attach the returned identity payload to req.identity.
 */
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const exhibitorRoutes = require('./routes/exhibitor');

const app = express();
const PORT = process.env.PORT || 3002;

app.use(cors());
app.use(express.json());

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'exhibitor-service' });
});

app.use('/exhibitors', exhibitorRoutes);

app.listen(PORT, () => {
  console.log(`Exhibitor service running on port ${PORT}`);
});
