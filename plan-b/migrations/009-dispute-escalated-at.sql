-- ============================================================================
-- Jiro — Plan B migration 009: escalated_at marker for overdue disputes
-- (PR #48, DB3-02)
-- Date: 2026-12-03 — remaining-fixes work after PR #45.
--
-- Why this exists: the 72h dispute deadline was display-only. An
-- undecided dispute froze escrow forever and nobody noticed, because
-- nothing on the server ever recorded that the deadline had passed.
-- The owner decision (2026-12-03) is ESCALATION to the admin — never an
-- auto-decision (no auto-release, no auto-refund, no AI-final call).
-- The cron sweep (api/payments/_release.js sweepOverdueDisputes, called
-- from api/cron/auto-release.js) finds open disputes past deadline_at,
-- stamps escalated_at, and logs one admin_audit row per dispute
-- (actor 'system', action 'dispute_escalated_overdue'). Funds stay
-- frozen until a human decides.
--
-- Why a column (and not just the audit log): idempotency. The sweep
-- must never log the same dispute twice, and the audit log is
-- best-effort by design (a failed insert is swallowed), so it cannot
-- be the "already escalated" source of truth. escalated_at IS NULL is
-- both the sweep's filter and the atomic UPDATE guard (the UPDATE
-- re-checks it, so two runs racing on the same dispute escalate it
-- exactly once). The partial index keeps the sweep cheap.
--
-- APPLY IN THE NEON SQL EDITOR (project jiro-testnet, database neondb),
-- SEPARATELY from the GitHub push — a push does NOT apply migrations.
-- Apply FIRST, before the code deploys. If the code deploys first it
-- is harmless: the sweep catches the missing-column error and reports
-- { skipped: 1, reason: 'db_error' }, the cron never fails because of
-- it, and the disputes list still computes the overdue flag from
-- deadline_at (no column needed for the flag). Nothing is lost either
-- way — but nothing is escalated until this lands.
--
-- Idempotent: ALTER TABLE ... ADD COLUMN IF NOT EXISTS + CREATE INDEX
-- IF NOT EXISTS, so applying it twice is safe.
-- ============================================================================

ALTER TABLE disputes ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_disputes_overdue
  ON disputes (deadline_at) WHERE status = 'open' AND escalated_at IS NULL;
