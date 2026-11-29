-- Jiro — F11 AI-assisted arbitration: additive migration (2026-11-29).
--
-- Applies ON TOP of plan-b/schema.sql (already live on Neon `neondb`).
-- It does NOT modify schema.sql. Idempotent: every statement is guarded
-- (IF NOT EXISTS), so re-running it is safe.
--
-- Provider: Google Gemini, free tier (Google AI Studio free key, $0, no
-- credit card). Model pinned in code: gemini-3.8-flash (AI_MODEL override).
-- The $5/month budget cap was DROPPED by owner decision 2026-11-29 — the
-- free tier costs $0, so there is no billing to cap. The free-tier guard
-- is a daily run cap + a per-run call gap, enforced in code
-- (api/payments/_ai.js), not a DB column. ai_runs.cost_usd_estimate is
-- kept at 0.00 (free tier) for the record.
--
-- Deviations from the design doc (jiro-ai-arbitration-design-2026-11-28.md
-- §5.4), recorded 2026-11-29 at build time:
--   * ai_runs gains updated_at (the §5.4 column list has only created_at)
--     — the 15-min cron sweeper needs a last-activity timestamp to find
--     stuck runs (running for > 10 min).
--   * No monthly-budget columns — see the $5-cap note above.
--   * ai_runs.run_id is UNIQUE (the design lists it without a constraint);
--     a second index on (status, updated_at) WHERE status='running' serves
--     the sweeper.
--
-- How to apply (separate step, owner or operator, Neon SQL Editor):
--   1. Open the Neon console (sign in with GitHub) -> project jiro-testnet
--      -> branch main -> SQL Editor -> database neondb.
--   2. Paste this whole file and run it. Expected: "Statement executed
--      successfully" (7 statements).
--   3. Sanity check: SELECT column_name FROM information_schema.columns
--      WHERE table_name='disputes' AND column_name LIKE 'ai_%';
--      -> ai_status, ai_error, ai_evidence_version, ai_attempts (+ the
--      ai_* columns already in schema.sql).
--      SELECT count(*) FROM ai_runs; -> 0.
-- Rollback: DROP TABLE ai_runs; ALTER TABLE disputes DROP COLUMN ai_status,
--   ai_error, ai_evidence_version, ai_attempts; (only before any run exists).

ALTER TABLE disputes
  ADD COLUMN IF NOT EXISTS ai_status TEXT NOT NULL DEFAULT 'not_run'
    CHECK (ai_status IN ('not_run', 'running', 'ready', 'failed', 'unsure'));
ALTER TABLE disputes
  ADD COLUMN IF NOT EXISTS ai_error TEXT;
ALTER TABLE disputes
  ADD COLUMN IF NOT EXISTS ai_evidence_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE disputes
  ADD COLUMN IF NOT EXISTS ai_attempts INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS ai_runs (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id          UUID NOT NULL REFERENCES disputes (id) ON DELETE RESTRICT,
  run_id              TEXT NOT NULL UNIQUE,
  model               TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'ready', 'failed', 'unsure')),
  summary             JSONB NOT NULL DEFAULT '{}'::jsonb,
  cost_usd_estimate   NUMERIC(10,6) NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ai_runs_dispute_created
  ON ai_runs (dispute_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_runs_running
  ON ai_runs (status, updated_at) WHERE status = 'running';
