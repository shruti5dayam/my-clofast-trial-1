// queries.js
// All reconciliation rules written as hand-crafted Cypher queries.
// No LLM needed — rules are hardcoded here.
//
// Each rule has:
//   name       : human-readable label shown in logs
//   sources    : which source labels this rule needs in the graph
//   idAliases  : maps Cypher return column names → source names
//                (used by reconcile.js to track which mongoIds were matched)
//   cypher     : the MATCH query that finds matching pairs
//   nearMiss   : the query that finds the closest candidate for unmatched records

const RULES = [

    // ══════════════════════════════════════════════════════════════════════════
    // RULE 1: Match POS orders to DoorDash orders
    // ══════════════════════════════════════════════════════════════════════════
    //
    // A match requires:
    //   - Same orderId (e.g. "DD-1001")
    //   - Amount within $2.00 tolerance (POS.amount vs DoorDash.orderAmount)
    //
    // Known difference in our data:
    //   - pos_006 (DD-1006) = $39.00   vs  dd_006 (DD-1006) = $40.50
    //   - Difference = $1.50  → within $2.00 tolerance → MISMATCH label but still returned
    //
    // Expected unmatched:
    //   - pos_009 (DD-1009) = $44.50   → DoorDash has DD-1009 at $44.50 ✅ should match
    //   - But testdata has duplicate _id "dd_009" — one will be ignored by Neo4j
    // ══════════════════════════════════════════════════════════════════════════
    {
        name: 'Rule 1 — POS ↔ DoorDash: Match by orderId and amount',
        sources: ['POS', 'DoorDash'],

        // These tell reconcile.js which return columns hold the matched IDs
        idAliases: {
            POS_id:      'POS',
            DoorDash_id: 'DoorDash',
        },

        cypher: `
            MATCH (p:\`POS\`      {profileId: $profileId})
            MATCH (d:\`DoorDash\` {profileId: $profileId})

            WHERE p.orderId = d.orderId
              AND abs(toFloat(p.amount) - toFloat(d.orderAmount)) <= 2.0

            RETURN
                p.mongoId                    AS POS_id,
                d.mongoId                    AS DoorDash_id,
                p.orderId                    AS orderId,
                toFloat(p.amount)            AS POS_amount,
                toFloat(d.orderAmount)       AS DoorDash_amount,
                toFloat(d.payout)            AS DoorDash_payout,
                p.date                       AS date,
                CASE
                    WHEN toFloat(p.amount) = toFloat(d.orderAmount)
                    THEN '✅ MATCH'
                    ELSE '⚠️ MISMATCH'
                END AS Status
            ORDER BY p.orderId
        `,

        // Near-miss: for each unmatched POS record, find the closest DoorDash order
        // and explain why they didn't match (wrong orderId or amount too different)
        nearMiss: `
            MATCH (u:\`POS\` {profileId: $profileId})
            WHERE u.mongoId IN $unmatchedIds

            MATCH (d:\`DoorDash\` {profileId: $profileId})

            WITH u, d,
                 abs(toFloat(u.amount) - toFloat(d.orderAmount)) AS amountDiff,
                 CASE WHEN u.orderId = d.orderId THEN 0 ELSE 1 END AS idMismatch

            ORDER BY idMismatch ASC, amountDiff ASC

            WITH u,
                 collect(d)[0]          AS best,
                 collect(amountDiff)[0] AS diff

            RETURN
                u.mongoId AS unmatchedId,

                CASE WHEN best IS NULL THEN '' ELSE best.mongoId END
                    AS nearestId,

                'DoorDash' AS nearestSource,

                CASE
                    WHEN best IS NULL
                        THEN 'No DoorDash order found to compare'
                    WHEN u.orderId <> best.orderId
                        THEN 'Order ID mismatch. POS orderId=' + u.orderId +
                             ', closest DoorDash orderId=' + best.orderId
                    ELSE
                        'Order ID matches but amount too different. ' +
                        'POS=$' + toString(toFloat(u.amount)) +
                        ' DoorDash=$' + toString(toFloat(best.orderAmount)) +
                        ' difference=$' + toString(round(diff, 2))
                END AS reason
        `,
    },

    // ══════════════════════════════════════════════════════════════════════════
    // RULE 2: Match DoorDash individual payouts to Bank Statement deposits
    // ══════════════════════════════════════════════════════════════════════════
    //
    // DoorDash pays the restaurant in weekly batches — the bank deposit covers
    // multiple orders. We match each DoorDash payout to the closest bank deposit
    // where description contains 'DOORDASH' and amount is within $50 tolerance.
    //
    // Bank deposits in our data:
    //   bank_001: $133.62  (week of June 1–7 — covers dd_001 + dd_002 + dd_003)
    //   bank_002: $107.32  (week of June 1–7 — covers dd_004 + dd_005)
    //   bank_003: $68.21   (week of June 8–14 — covers dd_006 + dd_007 + dd_008)
    //
    // Note: this is a loose match (large tolerance) because DoorDash batches
    // multiple orders into one deposit. In production you'd sum payouts per week.
    // ══════════════════════════════════════════════════════════════════════════
    {
        name: 'Rule 2 — DoorDash payout ↔ Bank Statement: Match by amount proximity',
        sources: ['DoorDash', 'BankStatement'],

        idAliases: {
            DoorDash_id: 'DoorDash',
            Bank_id:     'BankStatement',
        },

        cypher: `
            MATCH (d:\`DoorDash\`      {profileId: $profileId})
            MATCH (b:\`BankStatement\` {profileId: $profileId})

            WHERE b.description CONTAINS 'DOORDASH'
              AND abs(toFloat(d.payout) - toFloat(b.amount)) <= 50.0

            RETURN
                d.mongoId              AS DoorDash_id,
                b.mongoId              AS Bank_id,
                d.orderId              AS orderId,
                toFloat(d.payout)      AS DoorDash_payout,
                toFloat(b.amount)      AS Bank_amount,
                d.date                 AS DoorDash_date,
                b.date                 AS Bank_date,
                CASE
                    WHEN abs(toFloat(d.payout) - toFloat(b.amount)) <= 1.0
                    THEN '✅ MATCH'
                    ELSE '⚠️ MISMATCH'
                END AS Status
            ORDER BY d.orderId
        `,

        // Near-miss: for unmatched DoorDash records, find the closest bank deposit
        nearMiss: `
            MATCH (u:\`DoorDash\` {profileId: $profileId})
            WHERE u.mongoId IN $unmatchedIds

            MATCH (b:\`BankStatement\` {profileId: $profileId})
            WHERE b.description CONTAINS 'DOORDASH'

            WITH u, b,
                 abs(toFloat(u.payout) - toFloat(b.amount)) AS amountDiff

            ORDER BY amountDiff ASC

            WITH u,
                 collect(b)[0]          AS best,
                 collect(amountDiff)[0] AS diff

            RETURN
                u.mongoId AS unmatchedId,

                CASE WHEN best IS NULL THEN '' ELSE best.mongoId END
                    AS nearestId,

                'BankStatement' AS nearestSource,

                CASE
                    WHEN best IS NULL
                        THEN 'No DOORDASH bank deposit found to compare'
                    ELSE
                        'Closest bank deposit differs by $' + toString(round(diff, 2)) +
                        '. DoorDash payout=$' + toString(toFloat(u.payout)) +
                        ', Bank deposit=$' + toString(toFloat(best.amount)) +
                        ' on ' + best.date
                END AS reason
        `,
    },

];

module.exports = RULES;
 