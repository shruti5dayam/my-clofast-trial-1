const driver = require('./neo4j');
const { clearGraph, buildGraph, runCypher } = require('./graph');
const RULES = require('./queries');

function detectMatchType(row) {
  const status = String(row.Status || '').toLowerCase();
  if (status.includes('match') && !status.includes('fuzzy')) return { matchType: 'exact', confidence: 0.97 };
  if (status.includes('fuzzy')) return { matchType: 'fuzzy', confidence: 0.75 };
  return { matchType: 'semantic', confidence: 0.60 };
}

function getAmount(row, idAliases) {
  for (const [key, value] of Object.entries(row)) {
    if (key in idAliases) continue;
    if (typeof value === 'number' && /amount|payout|total|net|gross/i.test(key)) return value;
  }
  return null;
}

async function reconcile({ profileId, sources }) {
  const session = driver.session();
  const warnings = [];

  try {
    await driver.verifyConnectivity();
    await clearGraph(session, profileId);
    await buildGraph(session, sources, profileId);

    const sourceNames = Object.keys(sources);
    const matchedIdSets = {};
    const matchedGroups = [];
    let groupCounter = 1;

    for (const rule of RULES) {
      const hasSources = rule.sources.every(source => sourceNames.includes(source));
      if (!hasSources) continue;

      let rows = [];
      try {
        rows = await runCypher(session, rule.cypher, { profileId: String(profileId) });
      } catch (error) {
        warnings.push(`${rule.name} failed: ${error.message}`);
        continue;
      }

      for (const row of rows) {
        const members = {};

        for (const [alias, sourceName] of Object.entries(rule.idAliases || {})) {
          const id = row[alias];
          if (!id) continue;

          if (!matchedIdSets[sourceName]) matchedIdSets[sourceName] = new Set();
          matchedIdSets[sourceName].add(String(id));

          if (!members[sourceName]) members[sourceName] = [];
          members[sourceName].push(String(id));
        }

        const { matchType, confidence } = detectMatchType(row);
        matchedGroups.push({
          groupId: `G${groupCounter++}`,
          rule: rule.name,
          members,
          matchType,
          confidence,
          amount: getAmount(row, rule.idAliases || {}),
          details: row,
        });
      }
    }

    const unmatchedInsights = {};

    for (const [sourceName, rows] of Object.entries(sources)) {
      const matchedIds = matchedIdSets[sourceName] || new Set();
      const unmatchedRows = rows.filter(row => !matchedIds.has(String(row._id)));
      if (unmatchedRows.length === 0) continue;

      const rule = RULES.find(r => r.sources.includes(sourceName) && r.nearMiss);
      if (!rule) {
        unmatchedInsights[sourceName] = unmatchedRows.map(row => ({
          _id: String(row._id),
          nearestCandidate: null,
          reason: 'No near-miss rule available for this source',
        }));
        continue;
      }

      let nearRows = [];
      try {
        nearRows = await runCypher(session, rule.nearMiss, {
          profileId: String(profileId),
          unmatchedIds: unmatchedRows.map(row => String(row._id)),
        });
      } catch (error) {
        warnings.push(`Near-miss failed for ${sourceName}: ${error.message}`);
      }

      const nearMap = new Map(nearRows.map(row => [String(row.unmatchedId), row]));
      unmatchedInsights[sourceName] = unmatchedRows.map(row => {
        const near = nearMap.get(String(row._id));
        return {
          _id: String(row._id),
          nearestCandidate: near?.nearestId ? { source: near.nearestSource, _id: near.nearestId } : null,
          reason: near?.reason || 'No similar record found',
        };
      });
    }

    const matchedRecordIds = {};
    for (const [source, ids] of Object.entries(matchedIdSets)) {
      matchedRecordIds[source] = [...ids];
    }

    const totalSent = Object.values(sources).reduce((sum, rows) => sum + (Array.isArray(rows) ? rows.length : 0), 0);
    const totalMatched = Object.values(matchedRecordIds).reduce((sum, ids) => sum + ids.length, 0);
    const totalMatchedAmount = matchedGroups.reduce((sum, group) => sum + (typeof group.amount === 'number' ? group.amount : 0), 0);

    return {
      matchedGroups,
      matchedRecordIds,
      unmatchedInsights,
      metrics: {
        totalMatched,
        totalUnmatched: totalSent - totalMatched,
        totalMatchedAmount,
      },
      notes: warnings,
    };
  } finally {
    await session.close();
  }
}

module.exports = { reconcile };
