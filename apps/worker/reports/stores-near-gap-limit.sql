-- Read-only report: stores whose run of issued, unconfirmed addresses is at or
-- past 50% of their wallet gap limit (ADR 0005, REV-25, REV-30). Run it once
-- after migrating to 0011, and again whenever an alert fires:
--   wrangler d1 execute opentill --remote --file=reports/stores-near-gap-limit.sql
--
-- run = next_index - (last confirmed index + 1): the addresses the merchant's
-- wallet has to scan. Released and abandoned addresses count, because addresses
-- are never reused. `over_limit` stores were above their limit before the limit
-- was enforced (migration 0007); they issue nothing until a payment confirms
-- past the run or the limit is raised (in the wallet first, then wallet_gap_limit).
-- `suggested_limit` is what the merchant is told to raise it to.
SELECT store_id, store_name, wallet_id, wallet_gap_limit, next_index, last_used_index, run, abandoned,
       MAX(0, wallet_gap_limit - run) AS headroom,
       run * 100 / wallet_gap_limit AS used_percent,
       CASE WHEN run > wallet_gap_limit THEN 'over_limit'
            WHEN run = wallet_gap_limit THEN 'at_limit'
            WHEN run * 100 >= 80 * wallet_gap_limit THEN 'above_80'
            ELSE 'above_50' END AS state,
       MIN(1000, MAX(100, wallet_gap_limit * 2)) AS suggested_limit
  FROM (
    SELECT s.id AS store_id, s.name AS store_name, w.id AS wallet_id, s.wallet_gap_limit, w.next_index,
           lu.last_used_index,
           MAX(0, MAX(w.next_index, COALESCE(mx.max_index + 1, 0)) - (lu.last_used_index + 1)) AS run,
           (SELECT COUNT(*) FROM (
              SELECT i.derivation_index FROM invoices i
               WHERE i.wallet_id = w.id AND i.derivation_index > lu.last_used_index
               GROUP BY i.derivation_index
              HAVING SUM(CASE WHEN i.address_released_at IS NULL THEN 1 ELSE 0 END) = 0)) AS abandoned
      FROM stores s
      JOIN wallets w ON w.store_id = s.id AND w.kind = 'onchain' AND w.retired_at IS NULL
      JOIN (SELECT w2.id AS wid,
                   COALESCE((SELECT MAX(i.derivation_index) FROM invoices i WHERE i.wallet_id = w2.id AND i.seen_on_chain = 1), -1) AS last_used_index
              FROM wallets w2) lu ON lu.wid = w.id
      LEFT JOIN (SELECT wallet_id, MAX(derivation_index) AS max_index FROM invoices GROUP BY wallet_id) mx ON mx.wallet_id = w.id
  )
 WHERE run * 100 >= 50 * wallet_gap_limit
 ORDER BY run * 1.0 / wallet_gap_limit DESC, store_id;
