-- ============================================================================
-- Jiro — Plan B migration 011: daily health reports table (PR #57, M-6)
-- Date: 2026-12-04 — Claude-audit follow-up after PR #56.
--
-- Why this exists: the audit (M-6, confirmed) found zero observability —
-- no error tracking and no alerts on payouts, paid_without_order, dispute
-- age or AI failures. A silent payout failure was only ever found by
-- chance. The owner decision (2026-12-03, option (ب)) is a LIGHT daily
-- report now (from the existing cron) and full Sentry before Mainnet.
-- This table is the report's durable store: one row per UTC day, written
-- by the first cron run after 06:00 UTC (see maybeComputeDailyHealthReport
-- in api/payments/_release.js) and read by the admin-only
-- GET /api/orders?health=1 (see handleHealthRead in api/orders.js) and
-- the admin-room overview section in index.html.
--
-- APPLY IN THE NEON SQL EDITOR (project jiro-testnet, database neondb),
-- SEPARATELY from the GitHub push — a push does NOT apply migrations.
-- Apply FIRST, before the code deploys. Until it is applied the health
-- step degrades to { skipped: 1, reason: 'db_error' } and the read path
-- answers 500 health_not_configured — the cron never fails because of it.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS, so applying it twice is safe.
-- ============================================================================

CREATE TABLE IF NOT EXISTS daily_health_reports (
  report_date DATE PRIMARY KEY,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
