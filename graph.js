function escapeLabel(name) {
  return String(name).replace(/`/g, '');
}

function cleanValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return JSON.stringify(value);
  return value;
}

function cleanRow(row, profileId) {
  const { _id, ...fields } = row;
  const out = {
    mongoId: String(_id),
    profileId: String(profileId),
  };

  for (const [key, value] of Object.entries(fields)) {
    out[key] = cleanValue(value);
  }
  return out;
}

function neo4jToJs(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && typeof value.toNumber === 'function') return value.toNumber();
  return value;
}

async function clearGraph(session, profileId) {
  await session.run(
    'MATCH (n {profileId: $profileId}) DETACH DELETE n',
    { profileId: String(profileId) }
  );
}

async function buildGraph(session, sources, profileId) {
  for (const [sourceName, rows] of Object.entries(sources)) {
    if (!Array.isArray(rows) || rows.length === 0) continue;

    const label = escapeLabel(sourceName);
    const batch = rows.map(row => cleanRow(row, profileId));

    await session.run(
      `UNWIND $batch AS props CREATE (n:\`${label}\`) SET n = props`,
      { batch }
    );
  }
}

async function runCypher(session, cypher, params = {}) {
  const result = await session.run(cypher, params);
  return result.records.map(record => {
    const row = {};
    for (const key of record.keys) row[key] = neo4jToJs(record.get(key));
    return row;
  });
}

module.exports = { clearGraph, buildGraph, runCypher };
