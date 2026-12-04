-- ============================================================================
-- Jiro — Plan B migration 014: admin_audit append-only (PR #61, F2)
-- Date: 2026-12-04 — audit-trail hardening (Claude v6 audit, finding F2).
--
-- Why this exists: the audit log is only trustworthy if rows can never be
-- rewritten or deleted after the fact. Until now admin_audit had no
-- protection at all — any SQL access could UPDATE or DELETE rows and
-- silently erase the record of a decision.
--
-- Why a TRIGGER and not a REVOKE: the app connects to Neon as the table
-- owner (the same role that creates the tables), and a REVOKE cannot bind
-- the owner role — the owner always keeps full rights on its own tables.
-- A trigger that RAISES on UPDATE/DELETE binds the TABLE, not the role,
-- so it blocks every writer including the app itself, while INSERTs keep
-- working unchanged. Verified: no GRANT/REVOKE in any plan-b SQL binds
-- the app role (see plan-b/VALIDATION.md — grants exist only as docs).
--
-- Residual risk (documented, not hidden): the table owner can still
-- TRUNCATE the table or DROP the trigger — a trigger cannot bind the
-- owner against DDL. Only a separate, non-owner app role would close
-- that; that is a bigger change (new Neon role + Vercel env rewire) and
-- is NOT in this PR. The trigger closes the realistic gap (an UPDATE /
-- DELETE through the app or a SQL session) and makes any tampering loud.
--
-- APPLY IN THE NEON SQL EDITOR (project jiro-testnet, database neondb),
-- SEPARATELY from the GitHub push — a push does NOT apply migrations.
-- Apply FIRST, before the code deploys (the code writes the audit rows;
-- the trigger only refuses UPDATE/DELETE, so applying it early is safe).
--
-- Idempotent: CREATE OR REPLACE FUNCTION + DROP TRIGGER IF EXISTS +
-- CREATE TRIGGER, so applying it twice is safe.
-- ============================================================================

CREATE OR REPLACE FUNCTION admin_audit_block_mutation()
RETURNS trigger AS $$
BEGIN
  -- PR #61 (F2): admin_audit is append-only. A row is written once, by
  -- the transaction that made the decision, and never changed or removed.
  RAISE EXCEPTION 'admin_audit is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_admin_audit_append_only ON admin_audit;
CREATE TRIGGER trg_admin_audit_append_only
  BEFORE UPDATE OR DELETE ON admin_audit
  FOR EACH ROW EXECUTE FUNCTION admin_audit_block_mutation();
