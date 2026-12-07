-- ============================================================================
-- Jiro — Plan B migration 016: 30-day purge support (PR #68)
-- Date: 2026-12-07 — the verification consent (xVerifyConsent, all 10
-- languages) promises the identity documents "are deleted 30 days after
-- the decision", and dispute evidence carries the same promise — but no
-- automated purge existed yet. The purge step (sweepPurgeExpiredEvidence
-- in api/payments/_release.js, wired into api/cron/auto-release.js)
-- deletes the Vercel Blob objects and marks the rows; this migration
-- gives it the tables and columns it needs.
--
--   purge_runs — one row per daily purge run. It is BOTH the daily guard
--     (the sweep runs at most once per UTC day: a finished row for today
--     means "already ran") AND the verifiable log the owner reads (counts
--     per category + blob failures). run_date is UNIQUE so two cron
--     invocations in the same minute cannot double-run.
--   verifications.purged_at — set when the row's Blob refs were deleted
--     and NULLed. The decision record itself (status, decided_by_uid,
--     decided_at, note) is NEVER touched by the purge.
--   dispute_evidence.purged_at — set when the row's Blob object was
--     deleted and storage_ref cleared. The row itself stays as the
--     record that evidence was submitted.
--
-- APPLY IN THE NEON SQL EDITOR (project jiro-testnet, database neondb),
-- on BOTH branches (Testnet main + Mainnet), SEPARATELY from the GitHub
-- push — a push does NOT apply migrations. Apply BEFORE the PR #68
-- publish (the sweep degrades to { skipped: 1, reason:
-- 'migration_pending' } while this is unapplied, so applying early is
-- safe; applying late only delays the first purge).
--
-- Idempotent (CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS /
-- CREATE INDEX IF NOT EXISTS). No data is touched. Folded into
-- plan-b/schema.sql (PR #61 fold pattern) so a fresh DB built from
-- schema.sql alone has the same columns.
-- ============================================================================

CREATE TABLE IF NOT EXISTS purge_runs (
  id                    SERIAL PRIMARY KEY,
  run_date              DATE NOT NULL,
  started_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at           TIMESTAMPTZ,
  verifications_checked INT NOT NULL DEFAULT 0,
  verifications_purged  INT NOT NULL DEFAULT 0,
  verifications_skipped INT NOT NULL DEFAULT 0,
  evidence_checked      INT NOT NULL DEFAULT 0,
  evidence_purged       INT NOT NULL DEFAULT 0,
  evidence_skipped      INT NOT NULL DEFAULT 0,
  blob_failures         INT NOT NULL DEFAULT 0,
  error                 TEXT,
  CONSTRAINT purge_runs_one_per_day UNIQUE (run_date)
);

ALTER TABLE IF EXISTS verifications
  ADD COLUMN IF NOT EXISTS purged_at TIMESTAMPTZ;
ALTER TABLE IF EXISTS dispute_evidence
  ADD COLUMN IF NOT EXISTS purged_at TIMESTAMPTZ;

-- The purge SELECTs: verifications by (status, decided_at) with
-- purged_at IS NULL; dispute evidence joins disputes on
-- idx_disputes_status (status, decided_at) and filters purged_at.
CREATE INDEX IF NOT EXISTS idx_verif_purge
  ON verifications (status, decided_at) WHERE purged_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_dispute_evidence_purge
  ON dispute_evidence (purged_at) WHERE purged_at IS NULL;

COMMENT ON TABLE purge_runs IS
  'One row per daily 30-day purge run (PR #68): the daily guard (a finished row for today means the sweep already ran) and the verifiable log (counts per category + blob failures). Written by sweepPurgeExpiredEvidence in api/payments/_release.js.';
COMMENT ON COLUMN verifications.purged_at IS
  'When the 30-day purge (PR #68) deleted this verification''s Blob documents and NULLed id_photo_ref / selfie_ref / video_ref. The decision record (status, decided_by_uid, decided_at) is never touched.';
COMMENT ON COLUMN dispute_evidence.purged_at IS
  'When the 30-day purge (PR #68) deleted this evidence item''s Blob object and cleared storage_ref. The row stays as the record that the evidence was submitted.';
