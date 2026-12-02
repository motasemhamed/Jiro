-- ============================================================================
-- Jiro — Plan B migration 006: server-side listing review (PR #43)
-- Date: 2026-12-02 — his tap 11:53 EET: real server review (option A),
-- reversing the option-C relabel (PR #37).
--
-- Why this exists: until now a listing went public the moment it was
-- published/synced — the server had no review field at all, and the
-- admin's approve/reject only flipped a local flag on the admin's own
-- phone. PR #43 adds a review state on listings: a new publish is
-- pending (hidden from the public feed) until an admin approves it;
-- a rejection hides it with an optional reason.
--
-- Grandfathering: listings ALREADY live on the server (status='active')
-- are marked approved by this migration — buyers keep seeing what they
-- already see; nothing live disappears. Sold/removed rows keep the
-- 'pending' default (they are not in the feed either way, and a
-- re-publish moves them back to pending for re-review unless they were
-- approved before).
--
-- APPLY IN THE NEON SQL EDITOR (project jiro-testnet, database neondb),
-- SEPARATELY from the GitHub push — a push does NOT apply migrations.
-- Apply FIRST, before the code deploys. If the code deploys first, it
-- behaves exactly as today (no review gate — the feed, the single-
-- listing read and the publish paths fall back to the pre-review
-- queries when the columns are absent), and no data is lost: this
-- migration backfills live rows to 'approved' when it lands. The code
-- never 500s on a missing review column; the only endpoint that refuses
-- without the columns is the admin review action itself (500
-- review_not_configured), because there is nothing to approve against.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS + CREATE INDEX IF NOT EXISTS +
-- a guarded UPDATE, so applying it twice is safe.
-- ============================================================================

ALTER TABLE listings ADD COLUMN IF NOT EXISTS review_status TEXT NOT NULL DEFAULT 'pending'
  CHECK (review_status IN ('pending', 'approved', 'rejected'));
ALTER TABLE listings ADD COLUMN IF NOT EXISTS reviewed_by_uid TEXT;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS review_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_listings_review_status ON listings (review_status, created_at);

-- Grandfather live listings as approved (see header).
UPDATE listings SET review_status = 'approved' WHERE status = 'active' AND review_status = 'pending';
