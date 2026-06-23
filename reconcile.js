// reconcile.js
// The main pipeline — no LLM, just hand-written Cypher queries from queries.js
//
//   Step 1 — Clear old Neo4j nodes for this profile
//   Step 2 — Load source data into Neo4j as nodes
//   Step 3 — For each rule: run the Cypher, collect matched pairs
//   Step 4 — Find which records were NOT matched
//   Step 5 — For each unmatched record: run near-miss Cypher
//   Step 6 — Return final results

const { clearGraph, buildGraph, runCypher } = require('./graph');
const driver = require('./neo4j');
const RULES  = require('./queries');

async function reconcile({ profileId, sources }) {
    const session  = driver.session();
    const warnings = [];

    console.log(`\n[RECONCILE] Starting — profileId="${profileId}"`);

    try {

        // ── Step 1: Clear old data ────────────────────────────────────────────
        await clearGraph(session, profileId);

        // ── Step 2: Load fresh data into Neo4j ───────────────────────────────
        await buildGraph(session, sources, profileId);

        const sourceNames    = Object.keys(sources);
        const matchedIdSets  = {};   // { "POS": Set("pos_001", ...), ... }
        const matchedGroups  = [];
        const displayRows    = [];
        let   summaryColumns = null;
        let   groupCounter   = 1;

        // ── Step 3: Run each rule ─────────────────────────────────────────────
        for (const rule of RULES) {

            // Skip this rule if the required sources aren't in the request
            const hasAllSources = rule.sources.every(s => sourceNames.includes(s));
            if (!hasAllSources) {
                console.log(`[RULE] "${rule.name}" — skipping, missing sources`);
                continue;
            }

            console.log(`\n[RULE] "${rule.name}"`);

            let records;
            try {
                records = await runCypher(session, rule.cypher, { profileId: String(profileId) });
            } catch (err) {
                const msg = `Rule "${rule.name}" failed: ${err.message}`;
                console.error(`[RECONCILE] ${msg}`);
                warnings.push(msg);
                continue;
            }

            if (records.length === 0) {
                console.log(`[RECONCILE] Rule "${rule.name}" — 0 matches found`);
                warnings.push(`Rule "${rule.name}" found 0 matches`);
                continue;
            }

            console.log(`[RECONCILE] Rule "${rule.name}" → ${records.length} match(es)`);

            // Set summary columns from the first rule that returns results
            if (!summaryColumns) {
                summaryColumns = Object.keys(records[0])
                    .filter(k => !(k in rule.idAliases))
                    .map(k => ({
                        name: k,
                        type: typeof records[0][k] === 'number' ? 'number' : 'string',
                    }));
            }

            // Process each matched pair
            for (const rec of records) {

                // Register matched IDs per source
                const members = {};
                for (const [alias, sourceName] of Object.entries(rule.idAliases)) {
                    const id = rec[alias];
                    if (id != null && id !== '') {
                        if (!matchedIdSets[sourceName]) matchedIdSets[sourceName] = new Set();
                        matchedIdSets[sourceName].add(String(id));
                        if (!members[sourceName]) members[sourceName] = [];
                        members[sourceName].push(String(id));
                    }
                }

                const { matchType, confidence } = getMatchType(rec);

                if (Object.keys(members).length > 0) {
                    matchedGroups.push({
                        groupId: `G${groupCounter++}`,
                        members,
                        matchType,
                        confidence,
                        amount: getAmount(rec, rule.idAliases),
                    });
                }

                const cells = (summaryColumns || []).map(col => ({ value: rec[col.name] ?? '' }));
                displayRows.push({ cells });
            }
        }

        // ── Step 4: Find unmatched records ────────────────────────────────────
        const unmatchedBySource = {};
        for (const [sourceName, rows] of Object.entries(sources)) {
            if (!Array.isArray(rows) || rows.length === 0) continue;
            const matchedIds = matchedIdSets[sourceName] || new Set();
            const unmatched  = rows.filter(row => !matchedIds.has(String(row._id)));
            if (unmatched.length > 0) {
                unmatchedBySource[sourceName] = unmatched;
                console.log(`[RECONCILE] "${sourceName}" — ${unmatched.length} unmatched`);
            }
        }

        // ── Step 5: Near-miss analysis ────────────────────────────────────────
        const unmatchedInsights = {};

        for (const [unmatchedSource, unmatchedRows] of Object.entries(unmatchedBySource)) {
            const unmatchedIds = unmatchedRows.map(r => String(r._id));

            // Find the rule that covers this source
            const rule = RULES.find(r => r.sources.includes(unmatchedSource) && r.nearMiss);

            if (!rule) {
                unmatchedInsights[unmatchedSource] = unmatchedRows.map(row => ({
                    _id: String(row._id), nearestCandidate: null, reason: 'No rule covers this source',
                }));
                continue;
            }

            console.log(`\n[NEAR-MISS] "${unmatchedSource}" — ${unmatchedIds.length} record(s)`);

            let nearMissRecords;
            try {
                nearMissRecords = await runCypher(session, rule.nearMiss, {
                    profileId:    String(profileId),
                    unmatchedIds,
                });
            } catch (err) {
                console.error(`[NEAR-MISS] Cypher error: ${err.message}`);
                warnings.push(`Near-miss for "${unmatchedSource}": ${err.message}`);
                unmatchedInsights[unmatchedSource] = unmatchedRows.map(row => ({
                    _id: String(row._id), nearestCandidate: null, reason: 'Near-miss query failed',
                }));
                continue;
            }

            // Index by unmatchedId
            const nearMissMap = {};
            for (const rec of nearMissRecords) {
                const uid = String(rec.unmatchedId || '');
                if (uid && !nearMissMap[uid]) nearMissMap[uid] = rec;
            }

            // Build insight for every unmatched record
            const otherSources = rule.sources.filter(s => s !== unmatchedSource);
            unmatchedInsights[unmatchedSource] = unmatchedRows.map(row => {
                const uid     = String(row._id);
                const nearest = nearMissMap[uid];
                if (nearest) {
                    const nid = String(nearest.nearestId || '');
                    return {
                        _id: uid,
                        nearestCandidate: nid
                            ? { source: String(nearest.nearestSource || otherSources[0]), _id: nid }
                            : null,
                        reason: String(nearest.reason || 'No close match found'),
                    };
                }
                return { _id: uid, nearestCandidate: null, reason: 'No similar record found' };
            });
        }

        // ── Step 6: Build final response ──────────────────────────────────────
        const matchedRecordIds = {};
        for (const [src, idSet] of Object.entries(matchedIdSets)) {
            matchedRecordIds[src] = [...idSet];
        }

        const totalMatched  = Object.values(matchedRecordIds).reduce((s, ids) => s + ids.length, 0);
        const totalSent     = Object.values(sources).reduce((s, rows) => s + (Array.isArray(rows) ? rows.length : 0), 0);
        const totalMatchedAmount = matchedGroups.reduce((s, g) => s + (typeof g.amount === 'number' ? g.amount : 0), 0);

        console.log(`\n[RECONCILE] Done — matched=${totalMatched}, unmatched=${totalSent - totalMatched}`);

        const response = {
            matchedGroups,
            matched: { columns: summaryColumns || [], rows: displayRows },
            matchedRecordIds,
            unmatchedInsights,
            metrics: { totalMatched, totalUnmatched: totalSent - totalMatched, totalMatchedAmount },
        };

        if (warnings.length > 0) response.notes = warnings.join(' | ');
        return response;

    } finally {
        await session.close();
        console.log(`[RECONCILE] Neo4j session closed`);
    }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function getMatchType(rec) {
    for (const [key, val] of Object.entries(rec)) {
        if (!/status/i.test(key)) continue;
        const s = String(val).toLowerCase();
        if (s.includes('✅') || (s.includes('match') && !s.includes('mismatch'))) {
            return { matchType: 'exact', confidence: 0.97 };
        }
        if (s.includes('⚠️') || s.includes('mismatch')) {
            return { matchType: 'fuzzy', confidence: 0.75 };
        }
    }
    return { matchType: 'semantic', confidence: 0.60 };
}

function getAmount(rec, idAliases) {
    for (const [key, val] of Object.entries(rec)) {
        if (key in idAliases) continue;
        if (typeof val === 'number' && /amount|payout|total|gross|net/i.test(key)) return val;
    }
    return null;
}

module.exports = { reconcile };
