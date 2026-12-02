-- ============================================================================
-- Jiro — Plan B migration 005: paid-without-order ledger (PR #41)
-- Date: 2026-12-02 — Audit #2 P0 (D3-12 / B2-03): paid-without-order.
--
-- Why this exists: api/payments/complete.js completes the Pi payment FIRST,
-- then creates the server order. If the DB write fails (or the listing was
-- sold to someone else in the same instant), the server returns 502/409 —
-- the money is taken, there is NO server order, escrow can neither release
-- nor refund, and the only record is local on the buyer's phone. PR #41
-- adds a recovery path (recoverPaidWithoutOrder in api/payments/_release.js)
-- that finds such payments and creates the order — or refunds when the
-- listing is gone — plus a client recover call and a cron sweep. This table
-- is the ledger that makes those payments VISIBLE and retryable: every
-- paid-without-order case gets one row, and the recovery path updates it
-- (pending -> order_created / refunded / refund_failed).
--
-- The refund path also needs one column on orders: is_refund_shell marks
-- the shell order built for a sold-listing refund (escrow_paid, no items,
-- no sold-marking). The payout finalize skips listing re-activation for
-- shells, so the other buyer's listing stays sold. Default FALSE: every
-- existing order behaves exactly as before.
--
-- APPLY IN THE NEON SQL EDITOR (project jiro-testnet, database neondb),
-- SEPARATELY from the GitHub push — a push does NOT apply migrations.
-- The code treats a missing table/column as "ledger unavailable"
-- (best-effort try/catch, and is_refund_shell reads as undefined ->
-- false): the recovery still runs without it, it just is not logged,
-- and a refund shell cannot be built until the column exists. So the
-- migration is safe to apply before OR after the code deploys.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS + ADD COLUMN IF NOT EXISTS +
-- DO blocks re-run cleanly, so applying it twice is safe.
-- ============================================================================

ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_refund_shell BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS paid_without_order (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pi_payment_id    TEXT NOT NULL UNIQUE,
  payer_uid        TEXT NOT NULL,
  amount_pi        NUMERIC(12,2) NOT NULL,
  reason           TEXT NOT NULL,  -- db_order_create_failed | listing_sold |
                                   -- completed_record_failed | no_order_payload
  status           TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','order_created','refunded',
                                     'refund_failed','no_action')),
  server_order_id  UUID,
  attempts         INT NOT NULL DEFAULT 0,
  last_error       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS paid_without_order_status_created_idx
  ON paid_without_order (status, created_at);

-- updated_at maintenance (same pattern as the other Plan B tables).
CREATE OR REPLACE FUNCTION paid_without_order_touch_updated_at()
RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS paid_without_order_updated_at ON paid_without_order;
CREATE TRIGGER paid_without_order_updated_at
  BEFORE UPDATE ON paid_without_order
  FOR EACH ROW EXECUTE FUNCTION paid_without_order_touch_updated_at();
