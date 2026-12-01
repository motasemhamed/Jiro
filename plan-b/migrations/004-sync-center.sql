-- ============================================================================
-- Jiro — Plan B migration 004: Sync Center (PR #33, Plan A)
-- Date: 2026-12-01 — Owner decision: EVERYTHING syncs with the server,
-- fully automatically (never a manual "publish to server" button).
--
-- Why this exists: until now only shared data synced (listings / orders /
-- ratings / disputes / payments) and only at action time, while everything
-- personal lived only in the device's localStorage (cart, wishlist, chat,
-- notifications, drafts, settings, ...). A publish with a dead Pi token
-- silently stayed local-only — the owner's LED Drawing Board listing
-- published on his phone but never reached Neon (GET /api/listings
-- returned []), and nothing retried it.
--
-- Shape decision: ONE generic table (user_state) instead of one table per
-- collection. Reasons:
--   (a) the collections are many (19) and heterogeneous, but every one of
--       them is just "this user's latest value for a key, with a time";
--   (b) one upsert path (api/orders.js sync-push) serves all of them, so
--       adding a collection later is a client-side allowlist entry, never
--       a schema change;
--   (c) the merge rule lives in exactly one place: last-write-wins by the
--       client's updated_at — a push only overwrites a row when its
--       updated_at is NEWER than the stored one, so a replayed or stale
--       push can never roll the server back (the upsert's WHERE clause).
-- Shared data (listings, orders, ratings, disputes) keeps its own tables
-- and endpoints; user_state holds ONLY per-user personal state.
--
-- Notes:
--   - Media is stripped client-side before sync (photos/video stay on the
--     device; a listing's media reaches the server at publish via
--     POST /api/listings, a draft's media is re-attached at publish), and
--     the API caps each payload at 1,000,000 chars — so rows stay small.
--   - user_uid references users(pi_uid): sync-push upserts the user first,
--     exactly like the listings/orders handlers do.
--   - Apply: psql "$DATABASE_URL" -f 004-sync-center.sql (Neon SQL editor
--     for the live database; never paste the URL anywhere).
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS user_state (
  user_uid   TEXT NOT NULL REFERENCES users (pi_uid) ON DELETE CASCADE,
  collection TEXT NOT NULL,
  item_key   TEXT NOT NULL,
  payload    JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_uid, collection, item_key)
);

CREATE INDEX IF NOT EXISTS idx_user_state_user_updated
  ON user_state (user_uid, updated_at DESC);

COMMIT;
