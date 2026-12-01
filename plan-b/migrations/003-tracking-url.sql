-- Jiro Plan B — migration 003: seller tracking link (2026-12-01).
--
-- APPLY IN THE NEON SQL EDITOR (project jiro-testnet, database neondb),
-- together with the code push (api/orders.js ship action accepts an
-- optional trackingUrl + index.html ship form / buyer card / dispute card).
-- The same change is already in plan-b/schema.sql (the canonical
-- schema) — this file is only the delta to apply to the live database.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS re-runs cleanly, so applying it
-- twice (or after a full schema.sql re-apply) is safe.
--
-- 1) orders.tracking_url: the carrier tracking-page link the seller
--    pastes at ship time (http(s), max 500 chars, validated in the
--    ship action). Nullable — shipping is never blocked when it is
--    empty; carrier + tracking number stay the required fields.
--    The buyer sees it as a "Track shipment" button on the order card;
--    the admin dispute card shows it with the recorded delivery proof.
--    No transition or function changes: the link is display-only, never
--    a gate and never a live map inside Jiro.

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS tracking_url TEXT;
