// graph.js
// Handles all Neo4j database operations:
//   1. clearGraph  - delete old nodes for this profile
//   2. buildGraph  - create new nodes from source data
//   3. runCypher   - execute any Cypher query and return results

const driver = require('./neo4j');

// ── 1. Delete all nodes for this profileId ────────────────────────────────────
async function clearGraph(session, profileId) {
    console.log(`[NEO4J] Clearing old nodes for profileId="${profileId}"...`);
    const result = await session.run(
        'MATCH (n {profileId: $profileId}) DETACH DELETE n RETURN count(n) AS deleted',
        { profileId: String(profileId) }
    );
    const deleted = result.records[0]?.get('deleted');
    console.log(`[NEO4J] Deleted ${deleted ?? 0} old node(s)`);
}

// ── 2. Create nodes from source data ─────────────────────────────────────────
// Each source (e.g. "POS", "DoorDash") becomes a group of nodes.
// Each row becomes one node with label = source name.
async function buildGraph(session, sources, profileId) {
    console.log(`[NEO4J] Building graph...`);
    let totalNodes = 0;

    for (const [sourceName, rows] of Object.entries(sources)) {
        if (!Array.isArray(rows) || rows.length === 0) {
            console.log(`[NEO4J] "${sourceName}" has no rows, skipping`);
            continue;
        }

        const batch = rows.map(({ _id, ...fields }) => ({
            mongoId:   String(_id),
            profileId: String(profileId),
            ...flattenProps(fields),
        }));

        await session.run(
            `UNWIND $batch AS props CREATE (n:\`${escapeName(sourceName)}\`) SET n = props`,
            { batch }
        );

        totalNodes += batch.length;
        console.log(`[NEO4J] "${sourceName}" → ${batch.length} node(s) created`);
    }

    console.log(`[NEO4J] Done — ${totalNodes} total node(s) created`);
}

// ── 3. Run any Cypher query ───────────────────────────────────────────────────
async function runCypher(session, cypher, params = {}) {
    console.log(`\n[CYPHER] Running query...`);
    console.log(`[CYPHER] ${cypher}`);

    const result = await session.run(cypher, params);

    const records = result.records.map(record =>
        Object.fromEntries(
            record.keys.map(key => [key, convertValue(record.get(key))])
        )
    );

    console.log(`[CYPHER] Returned ${records.length} record(s)`);
    return records;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function escapeName(name) {
    return name.replace(/`/g, '\\`');
}

function flattenProps(fields) {
    const out = {};
    for (const [key, value] of Object.entries(fields)) {
        if (value === null || value === undefined) {
            out[key] = null;
        } else if (typeof value === 'object') {
            out[key] = JSON.stringify(value);
        } else {
            out[key] = value;
        }
    }
    return out;
}

function convertValue(val) {
    if (val === null || val === undefined) return null;
    if (typeof val === 'object' && 'low' in val && 'high' in val) {
        return val.toNumber ? val.toNumber() : val.low;
    }
    return val;
}

module.exports = { clearGraph, buildGraph, runCypher };
