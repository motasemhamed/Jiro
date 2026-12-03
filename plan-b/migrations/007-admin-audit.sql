-- ============================================================================
-- Jiro — Plan B migration 007: admin audit log (PR #45, L3)
-- Date: 2026-12-02 — deep-audit hardening follow-up.
--
-- Why this exists: until now admin decisions left no server record at
-- all. A dispute decide recorded the decision on the dispute row
-- itself (status/decision/decided_by_uid), but NOT who did what or the
-- amounts in a queryable log; a listing review approve/reject left NO
-- server record whatsoever (only the listing's review_status changed);
-- an insurance approve&pay left only a money row in escrow_events,
-- with no decision context. PR #45 adds one minimal table, admin_audit,
-- and logs the three admin decision points from the server:
--   dispute_decide        (api/orders.js handleDisputeDecide)
--   listing_review_approve / listing_review_reject
--                         (api/listings.js handleReviewAction)
--   insurance_pay         (api/payments/release.js, kind='insurance')
-- Each row: actor uid, action, target type/id, decision, detail (JSONB),
-- created_at. Callers log only REAL state changes (a fresh decision /
-- a review flip), never idempotent replays, so one decision is one row.
-- The read path is GET /api/orders?audit=1 (admin-only, latest first,
-- cap 50); the client need not show it in this PR.
--
-- APPLY IN THE NEON SQL EDITOR (project jiro-testnet, database neondb),
-- SEPARATELY from the GitHub push — a push does NOT apply migrations.
-- Apply FIRST, before the code deploys. If the code deploys first it
-- is harmless: the audit helper is best-effort (a missing table never
-- fails a decision), but NOTHING is logged until this lands; the only
-- visible symptom is GET /api/orders?audit=1 answering 500
-- audit_not_configured. No data is lost either way.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS + CREATE INDEX IF NOT EXISTS,
-- so applying it twice is safe.
-- ============================================================================

CREATE TABLE IF NOT EXISTS admin_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_uid TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  decision TEXT,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_actor_created
  ON admin_audit (actor_uid, created_at);
CREATE INDEX IF NOT EXISTS idx_admin_audit_target_created
  ON admin_audit (target_type, target_id, created_at);
