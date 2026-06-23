// server.js
// HTTP server with two endpoints:
//   GET  /health     — returns { status: 'ok' }
//   POST /reconcile  — runs reconciliation, returns results

require('dotenv').config();

const express = require('express');
const cors    = require('cors');
const { reconcile } = require('./reconcile');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// Optional Bearer token protection
const SERVICE_TOKEN = process.env.GRAPH_SERVICE_TOKEN;
if (SERVICE_TOKEN) {
    app.use((req, res, next) => {
        if (req.path === '/health') return next();
        const auth = req.headers.authorization;
        if (!auth || auth !== `Bearer ${SERVICE_TOKEN}`) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        next();
    });
}

app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
});

app.post('/reconcile', async (req, res) => {
    const startTime = Date.now();
    const { profileId, sources } = req.body;

    console.log('\n========================================');
    console.log(`[REQUEST] POST /reconcile — profileId: ${profileId}`);
    if (sources) {
        for (const [name, rows] of Object.entries(sources)) {
            console.log(`[REQUEST] "${name}": ${Array.isArray(rows) ? rows.length : 0} rows`);
        }
    }

    if (!sources || typeof sources !== 'object') {
        return res.status(400).json({ error: '"sources" is required' });
    }

    try {
        const result = await reconcile({
            profileId: profileId || 'unknown',
            sources,
        });

        const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
        console.log(`[RESPONSE] matched=${result.metrics?.totalMatched} unmatched=${result.metrics?.totalUnmatched} time=${elapsed}s`);
        console.log('========================================\n');

        res.json(result);

    } catch (err) {
        console.error(`[ERROR] ${err.message}`);
        res.status(500).json({ error: err.message });
    }
});

app.listen(3001, () => {
    console.log('✅ Graph service running on http://localhost:3001');
    console.log('   POST /reconcile — run reconciliation');
    console.log('   GET  /health    — check service\n');
});
