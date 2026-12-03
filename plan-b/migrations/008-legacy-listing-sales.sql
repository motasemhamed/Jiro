-- ============================================================================
-- Jiro — Plan B migration 008: sold-mark for legacy numeric listing ids
-- (PR #46, B2-05)
-- Date: 2026-12-03 — remaining-fixes work after PR #45.
--
-- Why this exists: legacy listings carry numeric per-device ids, and the
-- listings.id column is UUID, so a numeric listing has no server row to
-- mark sold. The sold check (listingIsSold) and the price check
-- (dbGetListingRow) both returned "not found" for non-UUID ids, so a
-- numeric listing could be bought twice and at a changed price — the
-- PR #40 double-sale guard never saw it. This table is the sold-mark
-- for those ids: dbCreateOrderRecord INSERTs the mark in the same
-- transaction as the order (INSERT ... ON CONFLICT DO NOTHING is the
-- atomic guard — the loser of a race re-reads and throws
-- listing_sold, exactly like the UUID UPDATE guard), and listingIsSold
-- reads it. A cancelled order's mark does not block (same rule as the
-- UUID path: the mark is reclaimable by the next buyer).
--
-- APPLY IN THE NEON SQL EDITOR (project jiro-testnet, database neondb),
-- SEPARATELY from the GitHub push — a push does NOT apply migrations.
-- Apply FIRST, before the code deploys. Code-first is harmless: the
-- sold-mark code catches the missing table (undefined_table) and
-- degrades to the old behaviour until this lands.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS, so applying it twice is safe.
-- ============================================================================

CREATE TABLE IF NOT EXISTS legacy_listing_sales (
  listing_id TEXT PRIMARY KEY,
  order_id   UUID REFERENCES orders (id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
