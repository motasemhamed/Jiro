-- ============================================================================
-- Jiro — Plan B migration 017: purge pending verifications + legacy base64
-- dispute evidence (PR #74, V8-A2 of the v8 audit)
-- Date: 2026-12-08 — the PR #68 purge (migration 016) only touched
-- decided verifications and Blob dispute evidence. Two holes stayed:
--   (a) a verification that is NEVER decided (still 'pending') kept
--       its ID documents forever, against the policy promise ("kept
--       until the verification decision, plus 30 days");
--   (b) legacy base64 dispute evidence (storage_ref a data: URL, still
--       accepted by handleOpenDispute) was skipped by the purge — the
--       bytes stayed in Neon forever.
-- The sweep (sweepPurgeExpiredEvidence in api/payments/_release.js)
-- now also, once a day:
--   (a) deletes the Blob documents of verifications still 'pending'
--       30+ days after submitted_at, then DELETES the row itself
--       (there is no decision to preserve; the user can re-submit);
--   (b) wipes storage_ref to '' (tombstone) on base64 dispute evidence
--       whose dispute is 'decided' 30+ days ago, stamping purged_at.
-- This migration gives it the reporting it needs:
--
--   purge_runs gains verifications_pending_purged +
--     evidence_base64_purged — the two new counts the sweep writes
--     (the legacy counts are untouched).
--   idx_verif_pending_purge — the pending-verification SELECT
--     (status, submitted_at) with purged_at IS NULL.
--
-- APPLY IN THE NEON SQL EDITOR (project jiro-testnet, database neondb),
-- on BOTH branches (Testnet main + Mainnet), SEPARATELY from the GitHub
-- push — a push does NOT apply migrations. Apply BEFORE the PR #74
-- publish (the sweep probes for these columns and skips the new
-- sections while they are unapplied, so applying early is safe;
-- applying late only delays the first pending/base64 purge).
--
-- Idempotent (ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS).
-- No data is touched. Folded into plan-b/schema.sql (PR #61 fold
-- pattern) so a fresh DB built from schema.sql alone has the same
-- columns.
-- ============================================================================

ALTER TABLE IF EXISTS purge_runs
  ADD COLUMN IF NOT EXISTS verifications_pending_purged INT NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS purge_runs
  ADD COLUMN IF NOT EXISTS evidence_base64_purged INT NOT NULL DEFAULT 0;

-- The pending-verification SELECT: verifications by (status,
-- submitted_at) with purged_at IS NULL.
CREATE INDEX IF NOT EXISTS idx_verif_pending_purge
  ON verifications (status, submitted_at) WHERE purged_at IS NULL;

COMMENT ON COLUMN purge_runs.verifications_pending_purged IS
  'Pending verifications deleted by the 30-day purge (PR #74): still ''pending'' 30+ days after submitted_at — Blob documents deleted, then the row itself. Written by sweepPurgeExpiredEvidence in api/payments/_release.js.';
COMMENT ON COLUMN purge_runs.evidence_base64_purged IS
  'Legacy base64 dispute evidence wiped by the 30-day purge (PR #74): storage_ref cleared to '''' (tombstone) on decided 30+ day disputes. Written by sweepPurgeExpiredEvidence in api/payments/_release.js.';
