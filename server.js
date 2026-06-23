require('dotenv').config();

const path = require('path');
const express = require('express');
const cors = require('cors');
const { reconcile } = require('./reconcile');

const app = express();
const PORT = Number(process.env.PORT || 3001);
const REQUIRE_TOKEN = String(process.env.REQUIRE_TOKEN || 'false').toLowerCase() === 'true';
const SERVICE_TOKEN = process.env.GRAPH_SERVICE_TOKEN || '';

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(__dirname));

app.use((req, res, next) => {
  if (!REQUIRE_TOKEN || req.path === '/health') return next();

  const expected = `Bearer ${SERVICE_TOKEN}`;
  const actual = req.headers.authorization || '';

  if (!SERVICE_TOKEN || actual !== expected) {
    return res.status(401).json({
      error: 'Unauthorized. Token mismatch. For local demo set REQUIRE_TOKEN=false in .env.',
    });
  }

  next();
});

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', port: PORT, tokenRequired: REQUIRE_TOKEN });
});

app.post('/reconcile', async (req, res) => {
  const { profileId, sources } = req.body || {};

  if (!sources || typeof sources !== 'object') {
    return res.status(400).json({ error: 'Request body must include sources object.' });
  }

  try {
    const result = await reconcile({ profileId: profileId || 'restaurant-demo-001', sources });
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`CLOFAST service running: http://localhost:${PORT}`);
  console.log(`Open UI: http://localhost:${PORT}/index.html`);
  console.log(`Token required: ${REQUIRE_TOKEN}`);
});
