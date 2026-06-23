// Hand-written Cypher rules. This file is the manual baseline that you can later compare with LLM-generated Cypher.

const RULES = [
  {
    name: 'Rule 1 - POS to DoorDash order match',
    sources: ['POS', 'DoorDash'],
    idAliases: {
      POS_id: 'POS',
      DoorDash_id: 'DoorDash',
    },
    cypher: `
      MATCH (p:\`POS\` {profileId: $profileId})
      MATCH (d:\`DoorDash\` {profileId: $profileId})
      WHERE p.orderId = d.orderId
        AND abs(toFloat(p.amount) - toFloat(d.orderAmount)) <= 2.0
      RETURN
        p.mongoId AS POS_id,
        d.mongoId AS DoorDash_id,
        p.orderId AS orderId,
        toFloat(p.amount) AS POS_amount,
        toFloat(d.orderAmount) AS DoorDash_amount,
        toFloat(d.payout) AS DoorDash_payout,
        p.date AS date,
        CASE
          WHEN abs(toFloat(p.amount) - toFloat(d.orderAmount)) = 0 THEN 'MATCH'
          ELSE 'FUZZY'
        END AS Status
      ORDER BY p.orderId
    `,
    nearMiss: `
      MATCH (u:\`POS\` {profileId: $profileId})
      WHERE u.mongoId IN $unmatchedIds
      MATCH (d:\`DoorDash\` {profileId: $profileId})
      WITH u, d,
           abs(toFloat(u.amount) - toFloat(d.orderAmount)) AS amountDiff,
           CASE WHEN u.orderId = d.orderId THEN 0 ELSE 1 END AS idMismatch
      ORDER BY idMismatch ASC, amountDiff ASC
      WITH u, collect(d)[0] AS best, collect(amountDiff)[0] AS diff
      RETURN
        u.mongoId AS unmatchedId,
        CASE WHEN best IS NULL THEN '' ELSE best.mongoId END AS nearestId,
        'DoorDash' AS nearestSource,
        CASE
          WHEN best IS NULL THEN 'No DoorDash order found'
          WHEN u.orderId <> best.orderId THEN 'Order ID mismatch. POS orderId=' + u.orderId + ', closest DoorDash orderId=' + best.orderId
          ELSE 'Order ID matches but amount differs by $' + toString(round(diff, 2))
        END AS reason
    `,
  },
  {
    name: 'Rule 2 - DoorDash payout to weekly bank deposit',
    sources: ['DoorDash', 'BankStatement'],
    idAliases: {
      Bank_id: 'BankStatement',
    },
    cypher: `
      MATCH (d:\`DoorDash\` {profileId: $profileId})
      MATCH (b:\`BankStatement\` {profileId: $profileId})
      WHERE b.description CONTAINS 'DOORDASH'
      WITH b, collect(d) AS orders, sum(toFloat(d.payout)) AS totalPayout
      WHERE abs(totalPayout - toFloat(b.amount)) <= 75.0
      RETURN
        b.mongoId AS Bank_id,
        b.date AS Bank_date,
        toFloat(b.amount) AS Bank_amount,
        round(totalPayout, 2) AS DoorDash_total_payout,
        size(orders) AS DoorDash_order_count,
        abs(round(totalPayout - toFloat(b.amount), 2)) AS difference,
        CASE
          WHEN abs(totalPayout - toFloat(b.amount)) <= 1.0 THEN 'MATCH'
          ELSE 'FUZZY'
        END AS Status
      ORDER BY b.date
    `,
    nearMiss: `
      MATCH (u:\`BankStatement\` {profileId: $profileId})
      WHERE u.mongoId IN $unmatchedIds
      MATCH (d:\`DoorDash\` {profileId: $profileId})
      WITH u, sum(toFloat(d.payout)) AS totalPayout
      RETURN
        u.mongoId AS unmatchedId,
        '' AS nearestId,
        'DoorDash' AS nearestSource,
        'Bank deposit=$' + toString(toFloat(u.amount)) + ', total DoorDash payout=$' + toString(round(totalPayout, 2)) AS reason
    `,
  },
];

module.exports = RULES;
