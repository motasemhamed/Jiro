-- Jiro Plan B — migration 001: test-order exclusions (seed test order, 2026-11-29).
--
-- APPLY FIRST, IN THE NEON SQL EDITOR (project jiro-testnet, database neondb),
-- BEFORE pushing the seed-test-order code: DATABASE_URL is already set, so the
-- new code enables the seed path the moment it deploys. The seed action +
-- dry-run release rely on these exclusions.
--
-- Idempotent: CREATE OR REPLACE FUNCTION re-runs cleanly, so applying it
-- twice (or after a full schema.sql re-apply) is safe. The same two
-- function bodies are already updated in plan-b/schema.sql (the canonical
-- schema) — this file is only the delta to apply to the live database.
--
-- 1) seller_total_sales: a seeded test order (pi_payment_id 'test-seed:…')
--    must NOT count toward the 200 Pi unverified-seller cap totals.
-- 2) payout_ledger_total: a dry-run payout moves no Pi — its orig_payment_id
--    starts 'test-seed:' and it must NOT count in any payment's ledger.

CREATE OR REPLACE FUNCTION seller_total_sales(
  p_seller_uid TEXT, p_network TEXT
) RETURNS NUMERIC(12,2) AS $$
  SELECT COALESCE(SUM(amount_seller_pi), 0)::NUMERIC(12,2)
    FROM orders
   WHERE seller_uid = p_seller_uid
     AND network = p_network
     AND pi_payment_id NOT LIKE 'test-seed:%'
     AND status IN ('escrow_paid', 'shipped', 'delivered',
                    'dispute_open', 'released', 'resolved_partial');
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION payout_ledger_total(
  p_orig_payment_id TEXT, p_network TEXT
) RETURNS NUMERIC(12,2) AS $$
  SELECT COALESCE(SUM(amount_pi), 0)::NUMERIC(12,2)
    FROM payouts
   WHERE orig_payment_id = p_orig_payment_id
     AND network = p_network
     AND orig_payment_id NOT LIKE 'test-seed:%'
     AND status IN ('completed', 'processing');
$$ LANGUAGE sql STABLE;
