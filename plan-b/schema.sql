-- ============================================================================
-- Jiro — Plan B (Postgres) schema — PHASE 1
-- Date: 2026-11-28 — Status: schema + new files only (no migration of the
-- 19 F1–F10 push files yet; integration happens AFTER the 16:40 EET push).
--
-- Source of truth: workspace/goals/jiro-used-items-marketplace/files/
--   jiro-postgres-plan-2026-11-28.md  (Arabic design doc — follow it)
--   + F11 requirements (jiro-open-items-fix-later-2026-11-28.md §6):
--     (a) AI-assisted arbitration: disputes store an AI comparison result /
--         recommendation; the HUMAN arbitrator makes the final decision.
--     (b) Mandatory uploads, ALL categories: seller video+photos to list,
--         buyer unboxing video+photos to confirm receipt — enforced here
--         with deferred constraint-trigger gates + media tables + triggers.
--     (c) Extra-deadline requests when shipping is late: extension_requests.
--
-- Database: Neon (Lakebase Postgres), project "jiro-testnet", Frankfurt.
-- This phase targets the TESTNET database only. Every money/order/payment
-- row carries network ('testnet' | 'mainnet'); the server sets it from
-- APP_NETWORK, never from the client. Mainnet rows are never created here.
--
-- Apply (never paste the URL anywhere — pass it via the environment):
--   psql "$DATABASE_URL" -f schema.sql
-- The file is re-runnable on an empty/dev database (IF NOT EXISTS guards).
-- gen_random_uuid() is core Postgres since v13 — no extension needed.
-- Money is ALWAYS NUMERIC(12,2) — never FLOAT.
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1) users — Pi identity only. No passwords (Sign in with Pi only).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  pi_uid            TEXT PRIMARY KEY CHECK (char_length(pi_uid) = 36),
  pi_username       TEXT UNIQUE,
  display_name      TEXT,
  country           TEXT,
  city              TEXT,
  is_verified_seller BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 2) listings — ads. Replaces localStorage content + jiro:listing:*.
-- F11 (b): photo_count + has_video are maintained by triggers from
-- listing_media; a listing may only be 'active' with >= 1 photo AND a video.
-- The gate is DEFERRABLE so the API can insert the listing + its media in
-- one transaction in any order — it is enforced at COMMIT.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS listings (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_uid        TEXT NOT NULL REFERENCES users (pi_uid) ON DELETE RESTRICT,
  title             TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',
  category          TEXT,
  subcategory       TEXT,
  brand             TEXT,
  condition         TEXT NOT NULL DEFAULT 'used' CHECK (condition IN ('used', 'new')),
  price_pi          NUMERIC(12,2) NOT NULL CHECK (price_pi > 0),
  display_price_pi  NUMERIC(12,2) NOT NULL CHECK (display_price_pi >= price_pi),
  defects           TEXT NOT NULL DEFAULT '',
  grade             TEXT,
  has_video         BOOLEAN NOT NULL DEFAULT FALSE,
  has_diagnostic    BOOLEAN NOT NULL DEFAULT FALSE,
  photo_count       INT NOT NULL DEFAULT 0 CHECK (photo_count >= 0),
  country           TEXT,
  city              TEXT,
  status            TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'reserved', 'sold', 'removed')),
  is_demo           BOOLEAN NOT NULL DEFAULT FALSE,
  legacy_stub       BOOLEAN NOT NULL DEFAULT FALSE,
  boosted_until     TIMESTAMPTZ,
  view_count        INT NOT NULL DEFAULT 0 CHECK (view_count >= 0),
  network           TEXT NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  migrated_from     TEXT,
  migrated_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
  -- F11 (b) mandatory-upload gate lives in a DEFERRABLE constraint trigger
  -- (check_listing_media_gate, below): CHECK constraints cannot be deferred
  -- in Postgres, so the gate is a constraint trigger evaluated at COMMIT.
);
CREATE INDEX IF NOT EXISTS idx_listings_seller   ON listings (seller_uid);
CREATE INDEX IF NOT EXISTS idx_listings_status   ON listings (status);
CREATE INDEX IF NOT EXISTS idx_listings_category ON listings (category);
CREATE INDEX IF NOT EXISTS idx_listings_network  ON listings (network, status);
CREATE INDEX IF NOT EXISTS idx_listings_created  ON listings (created_at DESC);

-- ---------------------------------------------------------------------------
-- 3) listing_media (F11 NEW) — seller's listing evidence refs.
-- kind 'photo' | 'video' | 'diagnostic'. storage_ref is a data: URL now
-- (2 MB cap stands this round); a Blob URL in a later round (design §7.3.4).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS listing_media (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id      UUID NOT NULL REFERENCES listings (id) ON DELETE RESTRICT,
  kind            TEXT NOT NULL CHECK (kind IN ('photo', 'video', 'diagnostic')),
  storage_ref     TEXT NOT NULL,
  uploaded_by_uid TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_listing_media_listing ON listing_media (listing_id, kind);

-- ---------------------------------------------------------------------------
-- 4) orders — the heart of the system. Replaces jiro:order:*.
-- ship_deadline_at: set at ship (shipped_at + 14 days, the proposed default
-- for the still-open policy question) — extended by approved extension
-- requests (F11 (c)). receipt_* columns: F11 (b) — the buyer MAY attach
-- receipt evidence (unboxing video + photos) but it is OPTIONAL: the
-- owner decided 2026-11-28 that a button tap confirms receipt, so the
-- receipt gate was REMOVED at integration (see the removal note below).
-- Evidence on file is still used by AI arbitration.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS orders (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  server_order_id   UUID UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  buyer_uid         TEXT NOT NULL REFERENCES users (pi_uid) ON DELETE RESTRICT,
  seller_uid        TEXT NOT NULL REFERENCES users (pi_uid) ON DELETE RESTRICT,
  listing_id        UUID NOT NULL REFERENCES listings (id) ON DELETE RESTRICT,
  status            TEXT NOT NULL DEFAULT 'escrow_paid' CHECK (status IN (
                      'escrow_paid', 'shipped', 'delivered', 'dispute_open',
                      'released', 'refunded', 'resolved_partial', 'cancelled')),
  delivery_method   TEXT NOT NULL DEFAULT 'ship' CHECK (delivery_method IN ('ship', 'pickup')),
  network           TEXT NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  pi_payment_id     TEXT UNIQUE NOT NULL,
  amount_total_pi   NUMERIC(12,2) NOT NULL CHECK (amount_total_pi > 0),
  amount_seller_pi  NUMERIC(12,2) NOT NULL CHECK (amount_seller_pi >= 0),
  shipping_pi       NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (shipping_pi >= 0),
  buyer_fee_pi      NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (buyer_fee_pi >= 0),
  insurance_pi      NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (insurance_pi >= 0),
  discount_pi       NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (discount_pi >= 0),
  coupon_code       TEXT,
  tracking_carrier  TEXT,
  tracking_number   TEXT,
  tracking_recorded_by_uid TEXT,
  tracking_recorded_at TIMESTAMPTZ,
  tracking_url        TEXT,
  ship_deadline_at  TIMESTAMPTZ,
  shipped_at        TIMESTAMPTZ,
  delivered_at      TIMESTAMPTZ,
  confirmed_at      TIMESTAMPTZ,
  release_at        TIMESTAMPTZ,
  dispute_id        UUID,
  -- F11 (b) receipt evidence (maintained by trigger from
  -- order_receipt_evidence). OPTIONAL since 2026-11-28: no gate.
  receipt_video_ref   TEXT,
  receipt_photo_count INT NOT NULL DEFAULT 0 CHECK (receipt_photo_count >= 0),
  receipt_evidence_at TIMESTAMPTZ,
  migrated_from     TEXT,
  migrated_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT orders_seller_le_total
    CHECK (amount_seller_pi <= amount_total_pi)
  -- F11 (b) receipt gate REMOVED 2026-11-28 (owner decision: buyer
  -- confirms receipt with a button tap; evidence is optional).
);
CREATE INDEX IF NOT EXISTS idx_orders_buyer    ON orders (buyer_uid);
CREATE INDEX IF NOT EXISTS idx_orders_seller   ON orders (seller_uid);
CREATE INDEX IF NOT EXISTS idx_orders_listing  ON orders (listing_id);
CREATE INDEX IF NOT EXISTS idx_orders_status   ON orders (status);
CREATE INDEX IF NOT EXISTS idx_orders_release  ON orders (release_at);
CREATE INDEX IF NOT EXISTS idx_orders_network  ON orders (network, status);
CREATE INDEX IF NOT EXISTS idx_orders_ship_dl  ON orders (ship_deadline_at);

-- ---------------------------------------------------------------------------
-- 4b) order_items (ADDED at integration 2026-11-28) — per-listing breakdown
-- of an order. The KV order record carried sellersByListing/sellerAmounts
-- (one entry per cart line); the 23-table schema had no place for them, and
-- orders.listing_id is a single FK. A cart order sets orders.listing_id
-- NULL and lists every line here; a single-listing order sets both.
-- The release routine reads the seller share per listing from here.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_items (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id          UUID NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  listing_id        UUID NOT NULL REFERENCES listings (id) ON DELETE RESTRICT,
  seller_uid        TEXT NOT NULL,
  display_price_pi  NUMERIC(12,2) NOT NULL CHECK (display_price_pi > 0),
  qty               INT NOT NULL DEFAULT 1 CHECK (qty >= 1),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One line per listing per order (a cart with the same listing twice is
-- one line with qty 2). The UNIQUE index is also what ON CONFLICT in the
-- order-creation routine targets. Added at Plan B integration, 2026-11-28.
CREATE UNIQUE INDEX IF NOT EXISTS idx_order_items_unique
  ON order_items (order_id, listing_id);
CREATE INDEX IF NOT EXISTS idx_order_items_order   ON order_items (order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_listing ON order_items (listing_id);
-- A cart order has no single listing: allow NULL (single-listing orders
-- still set it). Idempotent: a no-op when already nullable.
ALTER TABLE orders ALTER COLUMN listing_id DROP NOT NULL;

-- ---------------------------------------------------------------------------
-- 5) order_receipt_evidence (F11 NEW) — buyer's receipt evidence refs
-- (unboxing video + photos + optional Device Care screenshot).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_receipt_evidence (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id        UUID NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  kind            TEXT NOT NULL CHECK (kind IN ('photo', 'video', 'device_care')),
  storage_ref     TEXT NOT NULL,
  uploaded_by_uid TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_receipt_evidence_order ON order_receipt_evidence (order_id, kind);

-- ---------------------------------------------------------------------------
-- 6) payments — server copy of the Pi record. Replaces jiro:approved:*,
--    jiro:completed:* and jiro:mine:* (mine becomes a query by payer_uid).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payments (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pi_payment_id TEXT UNIQUE NOT NULL,
  order_id      UUID REFERENCES orders (id) ON DELETE RESTRICT,
  network       TEXT NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  payer_uid     TEXT NOT NULL,
  amount_pi     NUMERIC(12,2) NOT NULL CHECK (amount_pi > 0),
  status        TEXT NOT NULL CHECK (status IN ('approved', 'completed', 'incomplete', 'cancelled')),
  txid          TEXT,
  completed_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payments_payer   ON payments (payer_uid);
CREATE INDEX IF NOT EXISTS idx_payments_order   ON payments (order_id);
CREATE INDEX IF NOT EXISTS idx_payments_network ON payments (network, payer_uid);
CREATE INDEX IF NOT EXISTS idx_payments_status  ON payments (status);
-- Order payload (ADDED at integration 2026-11-28): the approve-time order
-- JSON, needed by incomplete.js to re-verify the amount when resuming an
-- interrupted payment (F4 C3). NULL for payments recorded before this.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS order_payload JSONB;

-- ---------------------------------------------------------------------------
-- 7) payouts — every outgoing payment from the app wallet. Replaces
--    jiro:release:* + jiro:ledger:*. The ledger is NOT a stored counter:
--    it is always SUM(amount_pi) over payouts for (orig_payment_id, network)
--    with status IN ('completed','processing') — see payout_ledger_total().
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payouts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id        UUID REFERENCES orders (id) ON DELETE RESTRICT,
  orig_payment_id TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN (
                    'release', 'refund', 'partial_buyer', 'partial_seller',
                    'insurance', 'a2u')),
  amount_pi       NUMERIC(12,2) NOT NULL CHECK (amount_pi > 0),
  recipient_uid   TEXT NOT NULL CHECK (char_length(recipient_uid) = 36),
  idempotency_key TEXT UNIQUE NOT NULL,
  pi_payment_id   TEXT,
  txid            TEXT,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  attempt_id      UUID,
  network         TEXT NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  migrated_from   TEXT,
  migrated_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payouts_order   ON payouts (order_id);
CREATE INDEX IF NOT EXISTS idx_payouts_orig    ON payouts (orig_payment_id);
CREATE INDEX IF NOT EXISTS idx_payouts_network ON payouts (network, orig_payment_id);
CREATE INDEX IF NOT EXISTS idx_payouts_recip   ON payouts (recipient_uid);
CREATE INDEX IF NOT EXISTS idx_payouts_status  ON payouts (status);
-- result JSONB (ADDED at integration 2026-11-28): the full payout result
-- object ({kind, orderId, serverOrderId, paymentId, txid, amount, uid,
-- memo}) as returned to the caller, so a replay returns exactly what the
-- first call returned. The payouts row IS the release registry now.
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS result JSONB;

-- ---------------------------------------------------------------------------
-- 8) escrow_events — money-only audit log (profit/escrow reports = 1 query).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS escrow_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  event_type  TEXT NOT NULL CHECK (event_type IN (
                'paid', 'released', 'refunded', 'partial',
                'dispute_opened', 'dispute_decided', 'cancelled')),
  amount_pi   NUMERIC(12,2) NOT NULL DEFAULT 0,
  actor_uid   TEXT,
  actor_role  TEXT,
  network     TEXT NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_escrow_events_order ON escrow_events (order_id, created_at);

-- ---------------------------------------------------------------------------
-- 9) order_events — append-only audit log of EVERY status transition.
--    Never deleted, never updated. Written by transition_order() only.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  from_status TEXT CHECK (from_status IS NULL OR from_status IN (
                'escrow_paid', 'shipped', 'delivered', 'dispute_open',
                'released', 'refunded', 'resolved_partial', 'cancelled')),
  to_status   TEXT NOT NULL CHECK (to_status IN (
                'escrow_paid', 'shipped', 'delivered', 'dispute_open',
                'released', 'refunded', 'resolved_partial', 'cancelled')),
  actor_uid   TEXT,
  actor_role  TEXT CHECK (actor_role IS NULL OR actor_role IN (
                'buyer', 'seller', 'admin', 'arbitrator', 'cron', 'system')),
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events (order_id, created_at);

-- ---------------------------------------------------------------------------
-- 10) disputes — one OPEN dispute per order (partial unique index).
-- F11 (a): ai_* columns hold the AI comparison result / recommendation.
-- The AI recommendation is ADVISORY ONLY: the human decision is recorded
-- separately in decision/decided_by_uid, and the CHECK below requires a
-- human decider whenever a decision exists. The AI never writes `decision`.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS disputes (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id                    UUID NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  opened_by_uid               TEXT NOT NULL,
  reason                      TEXT NOT NULL,
  description                 TEXT NOT NULL DEFAULT '',
  status                      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'decided')),
  decision                    TEXT CHECK (decision IN ('release', 'refund', 'partial')),
  decision_release_pi         NUMERIC(12,2) CHECK (decision_release_pi IS NULL OR decision_release_pi >= 0),
  decision_refund_pi          NUMERIC(12,2) CHECK (decision_refund_pi IS NULL OR decision_refund_pi >= 0),
  decided_by_uid              TEXT,
  deadline_at                 TIMESTAMPTZ NOT NULL,
  decided_at                  TIMESTAMPTZ,
  -- F11 (a) AI comparison (advisory only).
  ai_recommendation           TEXT CHECK (ai_recommendation IN ('release', 'refund', 'partial')),
  ai_recommendation_release_pi NUMERIC(12,2) CHECK (ai_recommendation_release_pi IS NULL OR ai_recommendation_release_pi >= 0),
  ai_recommendation_refund_pi  NUMERIC(12,2) CHECK (ai_recommendation_refund_pi IS NULL OR ai_recommendation_refund_pi >= 0),
  ai_reason                   TEXT,
  ai_summary                  JSONB,
  ai_compared_at              TIMESTAMPTZ,
  ai_model                    TEXT,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT disputes_decision_needs_human
    CHECK (decision IS NULL OR
           (decided_by_uid IS NOT NULL AND status = 'decided' AND decided_at IS NOT NULL)),
  CONSTRAINT disputes_partial_needs_amounts
    CHECK (decision <> 'partial' OR
           (decision_release_pi IS NOT NULL AND decision_refund_pi IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_disputes_one_open
  ON disputes (order_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_disputes_order  ON disputes (order_id);
CREATE INDEX IF NOT EXISTS idx_disputes_status ON disputes (status, deadline_at);

-- orders.dispute_id FK (added here to avoid the orders<->disputes circle).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'fk_orders_dispute' AND table_name = 'orders'
  ) THEN
    ALTER TABLE orders ADD CONSTRAINT fk_orders_dispute
      FOREIGN KEY (dispute_id) REFERENCES disputes (id) ON DELETE RESTRICT;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 11) dispute_evidence — evidence items of a dispute. ai_analysis holds the
--     per-item AI note (F11 (a)); storage_ref is a data: URL now, Blob later.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dispute_evidence (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id      UUID NOT NULL REFERENCES disputes (id) ON DELETE RESTRICT,
  kind            TEXT NOT NULL CHECK (kind IN ('photo', 'video', 'device_care', 'text')),
  storage_ref     TEXT NOT NULL,
  uploaded_by_uid TEXT NOT NULL,
  ai_analysis     JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- PR #68 (migration 016, folded): set when the 30-day purge deleted
  -- this item's Blob object and cleared storage_ref.
  purged_at       TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_dispute_evidence_dispute ON dispute_evidence (dispute_id, kind);

-- ---------------------------------------------------------------------------
-- 12) extension_requests (F11 NEW) — extra-deadline requests when shipping
--     is late. Flow decided 2026-11-28:
--       seller requests (days + reason) -> buyer approves/rejects ->
--       if rejected AND the seller proves the delay is the courier's fault
--       (tracking proof), support intervenes and approves.
--     One open (pending/escalated) request per order (partial unique index).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS extension_requests (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id            UUID NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  requested_by_uid    TEXT NOT NULL,
  buyer_uid           TEXT NOT NULL,
  requested_days      INT NOT NULL CHECK (requested_days > 0 AND requested_days <= 30),
  reason              TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
                        'pending', 'approved', 'rejected', 'escalated',
                        'support_approved', 'support_rejected')),
  buyer_decided_at    TIMESTAMPTZ,
  courier_proof_ref   TEXT,
  courier_proof_kind  TEXT CHECK (courier_proof_kind IS NULL OR
                        courier_proof_kind IN ('tracking', 'receipt', 'other')),
  support_decided_by_uid TEXT,
  support_decided_at  TIMESTAMPTZ,
  support_note        TEXT,
  new_ship_deadline_at TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ext_approved_needs_buyer
    CHECK (status <> 'approved' OR buyer_decided_at IS NOT NULL),
  CONSTRAINT ext_escalated_needs_proof
    CHECK (status <> 'escalated' OR courier_proof_ref IS NOT NULL),
  CONSTRAINT ext_support_needs_decider
    CHECK (status NOT IN ('support_approved', 'support_rejected') OR
           (support_decided_by_uid IS NOT NULL AND support_decided_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ext_one_open
  ON extension_requests (order_id) WHERE status IN ('pending', 'escalated');
CREATE INDEX IF NOT EXISTS idx_ext_order  ON extension_requests (order_id);
CREATE INDEX IF NOT EXISTS idx_ext_status ON extension_requests (status, created_at);

-- ---------------------------------------------------------------------------
-- 13) messages — per-order conversation. Read is restricted by the API to
--     buyer / seller / staff on the dispute — enforced in code, not here.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS messages (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   UUID NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  sender_uid TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_messages_order ON messages (order_id, created_at);

-- ---------------------------------------------------------------------------
-- 14) ratings — two-way ratings. One rating per rater per order.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ratings (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   UUID NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  rater_uid  TEXT NOT NULL,
  ratee_uid  TEXT NOT NULL,
  role       TEXT NOT NULL CHECK (role IN ('buyer_rates_seller', 'seller_rates_buyer')),
  stars      INT NOT NULL CHECK (stars BETWEEN 1 AND 5),
  comment    TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ratings_rater_ne_ratee CHECK (rater_uid <> ratee_uid),
  CONSTRAINT ratings_one_per_rater UNIQUE (order_id, rater_uid)
);
CREATE INDEX IF NOT EXISTS idx_ratings_ratee ON ratings (ratee_uid);

-- ---------------------------------------------------------------------------
-- 15) verifications — verification queue. Replaces verifiedUsers-by-name +
--     jiro:verified:sellers. Approval sets users.is_verified_seller in the
--     SAME transaction (API-level; see integration plan).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS verifications (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_uid         TEXT NOT NULL REFERENCES users (pi_uid) ON DELETE RESTRICT,
  status           TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'approved', 'rejected')),
  national_id_last4 CHAR(4) CHECK (national_id_last4 IS NULL OR national_id_last4 ~ '^[0-9]{4}$'),
  id_photo_ref     TEXT,
  selfie_ref       TEXT,
  submitted_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by_uid   TEXT,
  decided_at       TIMESTAMPTZ,
  note             TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- PR #64 (F4, migration 015, folded): appended here, in migration
  -- order, so a fresh DB from this file is byte-identical to
  -- pre-015 schema + migration 015 (PR #61 fold pattern).
  id_name          TEXT,
  video_ref        TEXT,
  consent_at       TIMESTAMPTZ,
  -- PR #68 (migration 016, folded): set when the 30-day purge deleted
  -- this verification's Blob documents and NULLed the three refs.
  purged_at        TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_verif_one_pending
  ON verifications (user_uid) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_verif_status ON verifications (status, submitted_at);
-- PR #64 (F4, migration 015, folded): the column comments, same text.
COMMENT ON COLUMN verifications.id_photo_ref IS
  'Vercel Blob URL of the national-ID photo in verifications/<uid>/ — set by verification-submit (PR #64, F4). Returned only to the owning user and to admins via the verification queue.';
COMMENT ON COLUMN verifications.selfie_ref IS
  'Vercel Blob URL of the selfie holding the ID in verifications/<uid>/ — set by verification-submit (PR #64, F4). Returned only to the owning user and to admins via the verification queue.';
COMMENT ON COLUMN verifications.video_ref IS
  'Vercel Blob URL of the optional verification video in verifications/<uid>/ — set by verification-submit (PR #64, F4).';
COMMENT ON COLUMN verifications.consent_at IS
  'When the submitter explicitly consented to server storage + admin review of the documents (PR #64, F4). A submit without consent is refused with 409 verification_consent_required.';

-- ---------------------------------------------------------------------------
-- 16) staff + 17) staff_permissions — C16 fix: permissions enforced on the
--     server, tied to a Pi identity (staff.pi_uid), not to a local record.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staff (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pi_uid         TEXT UNIQUE NOT NULL REFERENCES users (pi_uid) ON DELETE RESTRICT,
  name           TEXT NOT NULL,
  job            TEXT,
  hourly_rate_pi NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (hourly_rate_pi >= 0),
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS staff_permissions (
  staff_id   UUID NOT NULL REFERENCES staff (id) ON DELETE RESTRICT,
  permission TEXT NOT NULL CHECK (permission IN (
               'dashboard', 'products', 'deleteProducts', 'discounts', 'orders',
               'disputes', 'users', 'staff', 'payroll', 'reports', 'settings', 'log')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (staff_id, permission)
);

-- ---------------------------------------------------------------------------
-- 18) attendance — salary = SUM(hours) x hourly_rate (a query, no table).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS attendance (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id   UUID NOT NULL REFERENCES staff (id) ON DELETE RESTRICT,
  login_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  logout_at  TIMESTAMPTZ,
  hours      NUMERIC(12,2) CHECK (hours IS NULL OR hours >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT attendance_logout_after_login
    CHECK (logout_at IS NULL OR logout_at >= login_at)
);
CREATE INDEX IF NOT EXISTS idx_attendance_staff ON attendance (staff_id, login_at);

-- ---------------------------------------------------------------------------
-- 19) coupons + 20) coupon_redemptions — one use per user enforced by the
--     composite key (replaces KV SET NX).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS coupons (
  code          TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('percent', 'fixed')),
  value         NUMERIC(12,2) NOT NULL CHECK (value > 0),
  max_uses      INT CHECK (max_uses IS NULL OR max_uses > 0),
  uses_count    INT NOT NULL DEFAULT 0 CHECK (uses_count >= 0),
  expires_at    TIMESTAMPTZ,
  created_by_uid TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT coupons_percent_le_100
    CHECK (kind <> 'percent' OR value <= 100)
);

CREATE TABLE IF NOT EXISTS coupon_redemptions (
  code        TEXT NOT NULL REFERENCES coupons (code) ON DELETE RESTRICT,
  user_uid    TEXT NOT NULL,
  payment_id  UUID REFERENCES payments (id) ON DELETE RESTRICT,
  redeemed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (code, user_uid)
);
CREATE INDEX IF NOT EXISTS idx_coupon_redemp_user ON coupon_redemptions (user_uid);
-- Seed the two app coupons (same codes + percents as _lib.js COUPONS).
-- coupon_redemptions.code is a FK to coupons(code), so a redemption can
-- only be recorded for a seeded code. Idempotent: re-runs change nothing.
INSERT INTO coupons (code, kind, value) VALUES ('JIRO10', 'percent', 10)
  ON CONFLICT (code) DO NOTHING;
INSERT INTO coupons (code, kind, value) VALUES ('WELCOME5', 'percent', 5)
  ON CONFLICT (code) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 21) discounts — listing / category / global.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS discounts (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope          TEXT NOT NULL CHECK (scope IN ('listing', 'category', 'global')),
  target_id      TEXT,
  value_pi       NUMERIC(12,2) CHECK (value_pi IS NULL OR value_pi >= 0),
  value_pct      NUMERIC(12,2) CHECK (value_pct IS NULL OR (value_pct >= 0 AND value_pct <= 100)),
  starts_at      TIMESTAMPTZ,
  ends_at        TIMESTAMPTZ,
  created_by_uid TEXT,
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT discounts_one_value
    CHECK (value_pi IS NOT NULL OR value_pct IS NOT NULL),
  CONSTRAINT discounts_target_for_scope
    CHECK (scope = 'global' OR target_id IS NOT NULL),
  CONSTRAINT discounts_dates_ordered
    CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at >= starts_at)
);
CREATE INDEX IF NOT EXISTS idx_discounts_scope ON discounts (scope, target_id, is_active);

-- ---------------------------------------------------------------------------
-- 22) carts — the cart in the DB survives across devices.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS carts (
  user_uid   TEXT NOT NULL REFERENCES users (pi_uid) ON DELETE RESTRICT,
  listing_id UUID NOT NULL REFERENCES listings (id) ON DELETE RESTRICT,
  qty        INT NOT NULL DEFAULT 1 CHECK (qty > 0),
  added_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_uid, listing_id)
);

-- ---------------------------------------------------------------------------
-- 23) order_tracking (OPTIONAL round 1 — informational stages only; they
--     never move money). The money state lives in orders.status alone.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_tracking (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id        UUID NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  stage           INT NOT NULL CHECK (stage >= 0),
  label           TEXT NOT NULL,
  recorded_by_uid TEXT,
  recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_order_tracking_order ON order_tracking (order_id, stage);

-- ============================================================================
-- Triggers + functions
-- ============================================================================

-- updated_at maintenance.
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users', 'listings', 'orders', 'payments', 'payouts', 'disputes',
    'extension_requests', 'verifications', 'staff', 'attendance',
    'coupons', 'discounts'
  ] LOOP
    EXECUTE format(
      'DROP TRIGGER IF EXISTS trg_%s_updated_at ON %s;
       CREATE TRIGGER trg_%s_updated_at
         BEFORE UPDATE ON %s
         FOR EACH ROW EXECUTE FUNCTION set_updated_at();',
      t, t, t, t);
  END LOOP;
END $$;

-- F11 (b): keep listings.photo_count / has_video in sync with listing_media.
CREATE OR REPLACE FUNCTION sync_listing_media_counts() RETURNS TRIGGER AS $$
DECLARE
  lid UUID;
BEGIN
  lid := COALESCE(NEW.listing_id, OLD.listing_id);
  UPDATE listings
     SET photo_count = (SELECT COUNT(*) FROM listing_media
                         WHERE listing_id = lid AND kind = 'photo'),
         has_video   = EXISTS (SELECT 1 FROM listing_media
                         WHERE listing_id = lid AND kind = 'video')
   WHERE id = lid;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_listing_media_sync ON listing_media;
CREATE TRIGGER trg_listing_media_sync
  AFTER INSERT OR UPDATE OR DELETE ON listing_media
  FOR EACH ROW EXECUTE FUNCTION sync_listing_media_counts();

-- F11 (b): keep orders.receipt_* in sync with order_receipt_evidence.
CREATE OR REPLACE FUNCTION sync_order_receipt_evidence() RETURNS TRIGGER AS $$
DECLARE
  oid UUID;
BEGIN
  oid := COALESCE(NEW.order_id, OLD.order_id);
  UPDATE orders
     SET receipt_photo_count = (SELECT COUNT(*) FROM order_receipt_evidence
                                 WHERE order_id = oid AND kind = 'photo'),
         receipt_video_ref   = (SELECT storage_ref FROM order_receipt_evidence
                                 WHERE order_id = oid AND kind = 'video'
                                 ORDER BY created_at DESC LIMIT 1),
         receipt_evidence_at = (SELECT MAX(created_at) FROM order_receipt_evidence
                                 WHERE order_id = oid)
   WHERE id = oid;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_receipt_evidence_sync ON order_receipt_evidence;
CREATE TRIGGER trg_receipt_evidence_sync
  AFTER INSERT OR UPDATE OR DELETE ON order_receipt_evidence
  FOR EACH ROW EXECUTE FUNCTION sync_order_receipt_evidence();

-- F11 (b) mandatory-upload gates as DEFERRABLE constraint triggers.
-- (Postgres CHECK constraints cannot be deferred; constraint triggers can.)
-- The API inserts the listing/order + its media rows in ONE transaction in
-- any order; the gate is evaluated at COMMIT, when counts are final.
-- NOTE: the function re-reads the CURRENT row (not NEW) because a deferred
-- row trigger receives the row version from event time; by COMMIT the
-- sync triggers may have updated the counts, and the re-read sees them.
CREATE OR REPLACE FUNCTION check_listing_media_gate() RETURNS TRIGGER AS $$
DECLARE
  v_photo  INT;
  v_video  BOOLEAN;
  v_status TEXT;
  v_demo   BOOLEAN;
BEGIN
  SELECT photo_count, has_video, status, is_demo INTO v_photo, v_video, v_status, v_demo
    FROM listings WHERE id = NEW.id;
  -- PR #59: demo rows are showcase products, never sold — exempt.
  IF v_demo THEN
    RETURN NEW;
  END IF;
  IF v_status = 'active' AND (v_photo < 1 OR NOT v_video) THEN
    RAISE EXCEPTION 'missing_listing_media: an active listing needs >= 1 photo and a video'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_listings_media_gate ON listings;
CREATE CONSTRAINT TRIGGER trg_listings_media_gate
  AFTER INSERT OR UPDATE ON listings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_listing_media_gate();

-- RELAXED 2026-11-28 (owner decision): the receipt-evidence gate is GONE.
-- The buyer confirms receipt with a button tap; filming at receipt is
-- OPTIONAL. The order_receipt_evidence table + sync trigger stay: evidence
-- attached voluntarily is recorded and used by AI arbitration, and a
-- missing video is NOT evidence against the buyer. The DROPs below remove
-- the gate from databases where the pre-integration schema was applied.
DROP TRIGGER IF EXISTS trg_orders_receipt_gate ON orders;
DROP FUNCTION IF EXISTS check_order_receipt_gate();

-- Ledger as a computed SUM (never a stored counter — design §2.2 payouts).
-- Only 'completed' + 'processing' payouts count against the original payment.
-- Plan B seed (2026-11-29): a dry-run payout moves no Pi — its
-- orig_payment_id starts 'test-seed:' and it is excluded here.
CREATE OR REPLACE FUNCTION payout_ledger_total(
  p_orig_payment_id TEXT, p_network TEXT
) RETURNS NUMERIC(12,2) AS $$
  SELECT COALESCE(SUM(amount_pi), 0)::NUMERIC(12,2)
    FROM payouts
   WHERE orig_payment_id = p_orig_payment_id
     AND network = p_network
     AND orig_payment_id NOT LIKE 'test-seed:%'
     AND status IN ('completed', 'processing');
$$ LANGUAGE sql STABLE;

-- Seller total sales for the 200 Pi unverified-seller cap: the seller's
-- share over orders whose money is held or paid (not refunded/cancelled).
-- Plan B seed (2026-11-29): a seeded test order must NOT count toward
-- the cap totals — its pi_payment_id starts 'test-seed:'.
CREATE OR REPLACE FUNCTION seller_total_sales(
  p_seller_uid TEXT, p_network TEXT
) RETURNS NUMERIC(12,2) AS $$
  SELECT COALESCE(SUM(amount_seller_pi), 0)::NUMERIC(12,2)
    FROM orders
   WHERE seller_uid = p_seller_uid
     AND network = p_network
     AND pi_payment_id NOT LIKE 'test-seed:%'
     AND status IN ('escrow_paid', 'shipped', 'delivered',
                    'dispute_open', 'released', 'resolved_partial');
$$ LANGUAGE sql STABLE;

-- ---------------------------------------------------------------------------
-- Order state machine — the SINGLE transition function (design §2.3).
-- Every status change goes through here and writes one order_events row.
-- Anything else raises 'invalid_transition: <from> -> <to>' (SQLSTATE P0001);
-- the API maps that to HTTP 409. This function IS the C2 gate at the DB
-- level: there is no transition delivered->refunded or escrow_paid->released,
-- so a refund from 'delivered' or a release from 'escrow_paid' is impossible
-- through this function. Payouts themselves are created by the release
-- routine (api/cron/auto-release.js now; release.js after the push), which
-- must call this function in the same transaction as the payout row.
--
-- Ship timeout default: 14 days (design §7.3.2 — still an open owner
-- question; the value is a parameter default here, changeable in one place).
-- ---------------------------------------------------------------------------
-- can_transition(p_from, p_to) — the (from, to) EDGE TABLE of
-- transition_order(), as a pure probe (no actor / window / dispute checks
-- — transition_order() enforces those when it runs). Lets a payout claim
-- refuse an impossible transition BEFORE any money moves, instead of
-- failing at finalize after the Pi payment. MUST mirror transition_order()
-- below: escrow_paid -> delivered exists ONLY for pickup orders
-- (transition_order gates it on delivery_method = 'pickup'); the probe
-- has no order context, so it reports the edge as allowed.
-- delivered -> refunded is deliberately NOT an edge (a refund after
-- delivery goes through a dispute: delivered -> dispute_open -> refunded,
-- decided by the arbitrator). Added at Plan B integration, 2026-11-28.
CREATE OR REPLACE FUNCTION can_transition(p_from TEXT, p_to TEXT)
RETURNS BOOLEAN AS $$
  SELECT p_from IN ('escrow_paid', 'shipped', 'delivered', 'dispute_open') AND (
    (p_from = 'escrow_paid' AND p_to IN ('shipped', 'cancelled', 'dispute_open', 'delivered')) OR
    (p_from = 'shipped' AND p_to IN ('delivered', 'dispute_open')) OR
    (p_from = 'delivered' AND p_to IN ('released', 'dispute_open')) OR
    (p_from = 'dispute_open' AND p_to IN ('released', 'refunded', 'resolved_partial'))
  );
$$ LANGUAGE sql IMMUTABLE;

CREATE OR REPLACE FUNCTION transition_order(
  p_order_id   UUID,
  p_to_status  TEXT,
  p_actor_uid  TEXT,
  p_actor_role TEXT,
  p_detail     JSONB DEFAULT '{}'::jsonb,
  p_ship_timeout_days INT DEFAULT 14
) RETURNS TEXT AS $$
DECLARE
  v_from       TEXT;
  v_buyer      TEXT;
  v_seller     TEXT;
  v_shipped_at TIMESTAMPTZ;
  v_ship_dl    TIMESTAMPTZ;
  v_release_at TIMESTAMPTZ;
  v_delivered_at TIMESTAMPTZ;
  v_tracking_c TEXT;
  v_tracking_n TEXT;
  v_delivery_method TEXT;
  v_open_dispute BOOLEAN;
BEGIN
  SELECT status, buyer_uid, seller_uid, shipped_at, ship_deadline_at,
         release_at, delivered_at, tracking_carrier, tracking_number,
         delivery_method
    INTO v_from, v_buyer, v_seller, v_shipped_at, v_ship_dl,
         v_release_at, v_delivered_at, v_tracking_c, v_tracking_n,
         v_delivery_method
    FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'order_not_found: %', p_order_id USING ERRCODE = 'P0001';
  END IF;

  IF v_from IN ('released', 'refunded', 'resolved_partial', 'cancelled') THEN
    RAISE EXCEPTION 'invalid_transition: % -> % (terminal state)', v_from, p_to_status
      USING ERRCODE = 'P0001';
  END IF;

  v_open_dispute := EXISTS (
    SELECT 1 FROM disputes WHERE order_id = p_order_id AND status = 'open');

  -- -- -- allowed transitions (design §2.3) -- -- --
  IF v_from = 'escrow_paid' AND p_to_status = 'shipped' THEN
    IF p_actor_role NOT IN ('seller', 'admin', 'system') THEN
      RAISE EXCEPTION 'invalid_actor: % cannot ship', p_actor_role USING ERRCODE = 'P0001';
    END IF;
    IF v_tracking_c IS NULL OR v_tracking_n IS NULL THEN
      RAISE EXCEPTION 'missing_tracking: carrier + number required to ship'
        USING ERRCODE = 'P0001';
    END IF;
    UPDATE orders SET status = 'shipped',
      shipped_at = COALESCE(v_shipped_at, now()),
      ship_deadline_at = COALESCE(v_ship_dl, now() + (p_ship_timeout_days || ' days')::interval)
      WHERE id = p_order_id;

  ELSIF v_from = 'escrow_paid' AND p_to_status = 'cancelled' THEN
    IF p_actor_role NOT IN ('buyer', 'admin') THEN
      RAISE EXCEPTION 'invalid_actor: % cannot cancel', p_actor_role USING ERRCODE = 'P0001';
    END IF;
    IF v_shipped_at IS NOT NULL THEN
      RAISE EXCEPTION 'invalid_transition: escrow_paid -> cancelled after shipping'
        USING ERRCODE = 'P0001';
    END IF;
    -- Refund-first is the CALLER's job (F9 C24): the refund payout must
    -- already exist (status completed/processing) before this call.
    IF NOT EXISTS (
      SELECT 1 FROM payouts WHERE order_id = p_order_id AND kind = 'refund'
        AND status IN ('completed', 'processing')) THEN
      RAISE EXCEPTION 'refund_first: no refund payout before cancel'
        USING ERRCODE = 'P0001';
    END IF;
    UPDATE orders SET status = 'cancelled' WHERE id = p_order_id;

  ELSIF v_from = 'escrow_paid' AND p_to_status = 'dispute_open' THEN
    -- Exceptional: support opens on the buyer's behalf (e.g. seller silent).
    IF p_actor_role NOT IN ('admin', 'arbitrator') THEN
      RAISE EXCEPTION 'invalid_actor: % cannot open dispute from escrow_paid', p_actor_role
        USING ERRCODE = 'P0001';
    END IF;
    UPDATE orders SET status = 'dispute_open' WHERE id = p_order_id;

  ELSIF v_from = 'escrow_paid' AND p_to_status = 'delivered' THEN
    -- PICKUP handover (migration 002, 2026-12-01): a pickup order has no
    -- carrier/tracking, so it can never take escrow_paid -> shipped (the
    -- ship branch raises missing_tracking) and could never reach
    -- 'delivered' at all — the order deadlocked at escrow_paid, the cron
    -- never found it (release_at unset) and confirm-receipt hit
    -- invalid_transition. The buyer confirms the in-person handover; the
    -- order lands in 'delivered' with the same 5-day inspection window as
    -- a shipped order, so confirm-receipt, the dispute window and the
    -- auto-release cron all work unchanged.
    -- Actor: the BUYER only (or admin) — never the seller: the seller
    -- must not be able to release money to himself by marking his own
    -- handover. Gated on delivery_method = 'pickup'.
    -- Order of the two checks matters: the method check comes FIRST, so a
    -- shipping order reports invalid_transition (this transition does not
    -- exist for it) no matter who calls — that keeps the old 'deliver
    -- before ship' behaviour (409 invalid_transition) for shipped orders.
    -- The actor check comes second, so a seller on a pickup order reports
    -- invalid_actor (the transition exists, but not for him).
    IF v_delivery_method IS DISTINCT FROM 'pickup' THEN
      RAISE EXCEPTION 'invalid_transition: escrow_paid -> delivered is pickup-only'
        USING ERRCODE = 'P0001';
    END IF;
    IF p_actor_role NOT IN ('buyer', 'admin') THEN
      RAISE EXCEPTION 'invalid_actor: % cannot confirm pickup', p_actor_role
        USING ERRCODE = 'P0001';
    END IF;
    UPDATE orders SET status = 'delivered',
      delivered_at = COALESCE(v_delivered_at, now()),
      release_at = COALESCE(v_release_at, now() + interval '5 days')
      WHERE id = p_order_id;

  ELSIF v_from = 'shipped' AND p_to_status = 'delivered' THEN
    IF p_actor_role NOT IN ('seller', 'admin', 'system', 'cron') THEN
      RAISE EXCEPTION 'invalid_actor: % cannot mark delivered', p_actor_role
        USING ERRCODE = 'P0001';
    END IF;
    -- PR #49 (H7): the deliver mark starts the 5-day inspection window
    -- (release_at = now + 5 days), so it must never land on an order
    -- with no carrier + tracking recorded. The ship step enforces this
    -- already, but it is the only path — any order that reached
    -- 'shipped' another way (legacy row, direct write) could otherwise
    -- start the timer with zero shipping proof. The carrier is still
    -- not a party to proving delivery (owner decision 2026-11-28): this
    -- checks only that carrier + number were recorded at ship time.
    IF v_tracking_c IS NULL OR v_tracking_n IS NULL THEN
      RAISE EXCEPTION 'missing_tracking: carrier + number required to mark delivered'
        USING ERRCODE = 'P0001';
    END IF;
    UPDATE orders SET status = 'delivered',
      delivered_at = COALESCE(v_delivered_at, now()),
      release_at = COALESCE(v_release_at, now() + interval '5 days')
      WHERE id = p_order_id;

  ELSIF v_from = 'shipped' AND p_to_status = 'dispute_open' THEN
    IF p_actor_role NOT IN ('buyer', 'admin', 'arbitrator') THEN
      RAISE EXCEPTION 'invalid_actor: % cannot open dispute from shipped', p_actor_role
        USING ERRCODE = 'P0001';
    END IF;
    -- Buyer only after the ship timeout (unless no deadline was ever set —
    -- legacy tolerance). Admin/arbitrator are never deadline-gated.
    IF p_actor_role = 'buyer' AND v_ship_dl IS NOT NULL AND now() < v_ship_dl THEN
      RAISE EXCEPTION 'ship_timeout_not_reached: dispute opens after %', v_ship_dl
        USING ERRCODE = 'P0001';
    END IF;
    UPDATE orders SET status = 'dispute_open' WHERE id = p_order_id;

  ELSIF v_from = 'delivered' AND p_to_status = 'released' THEN
    IF p_actor_role NOT IN ('buyer', 'cron') THEN
      RAISE EXCEPTION 'invalid_actor: % cannot release from delivered', p_actor_role
        USING ERRCODE = 'P0001';
    END IF;
    IF v_open_dispute THEN
      RAISE EXCEPTION 'invalid_transition: delivered -> released with open dispute'
        USING ERRCODE = 'P0001';
    END IF;
    IF p_actor_role = 'buyer' THEN
      -- RELAXED 2026-11-28 (owner decision): a button tap confirms receipt;
      -- receipt evidence is optional and is never required to confirm.
      UPDATE orders SET status = 'released', confirmed_at = now()
        WHERE id = p_order_id;
    ELSE -- cron: only after release_at.
      IF v_release_at IS NULL OR now() < v_release_at THEN
        RAISE EXCEPTION 'release_too_early: release_at is %', v_release_at
          USING ERRCODE = 'P0001';
      END IF;
      UPDATE orders SET status = 'released' WHERE id = p_order_id;
    END IF;

  ELSIF v_from = 'delivered' AND p_to_status = 'dispute_open' THEN
    IF p_actor_role NOT IN ('buyer', 'admin', 'arbitrator') THEN
      RAISE EXCEPTION 'invalid_actor: % cannot open dispute from delivered', p_actor_role
        USING ERRCODE = 'P0001';
    END IF;
    -- Inside the 5-day window (buyer). Admin/arbitrator never window-gated.
    IF p_actor_role = 'buyer' AND v_release_at IS NOT NULL AND now() > v_release_at THEN
      RAISE EXCEPTION 'inspection_window_over: dispute window ended at %', v_release_at
        USING ERRCODE = 'P0001';
    END IF;
    UPDATE orders SET status = 'dispute_open' WHERE id = p_order_id;

  ELSIF v_from = 'dispute_open' AND p_to_status IN ('released', 'refunded', 'resolved_partial') THEN
    -- Arbitrator decision only (admin acts as arbitrator until dedicated
    -- arbitrators are appointed — design §7.3.3, still open).
    IF p_actor_role NOT IN ('arbitrator', 'admin') THEN
      RAISE EXCEPTION 'invalid_actor: % cannot decide a dispute', p_actor_role
        USING ERRCODE = 'P0001';
    END IF;
    -- Accepts EITHER order of operations in the caller's transaction:
    -- (a) transition first while the dispute is still 'open', or
    -- (b) the dispute row marked 'decided' (with a human decision) first.
    -- A stale decided dispute cannot be reused: the order is terminal
    -- after the first decision, and the terminal-state guard above blocks
    -- any further transition.
    IF NOT v_open_dispute AND NOT EXISTS (
      SELECT 1 FROM disputes WHERE order_id = p_order_id AND status = 'decided'
        AND decision IS NOT NULL AND decided_by_uid IS NOT NULL) THEN
      RAISE EXCEPTION 'invalid_transition: no open dispute to decide'
        USING ERRCODE = 'P0001';
    END IF;
    UPDATE orders SET status = p_to_status WHERE id = p_order_id;

  ELSE
    RAISE EXCEPTION 'invalid_transition: % -> %', v_from, p_to_status
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO order_events (order_id, from_status, to_status, actor_uid, actor_role, detail)
    VALUES (p_order_id, v_from, p_to_status, p_actor_uid, p_actor_role, p_detail);

  RETURN p_to_status;
END;
$$ LANGUAGE plpgsql;


-- ============================================================================
-- -- PR #61 folded migrations (DB3-11): migrations folded into the canonical schema so a
-- fresh database built from schema.sql alone matches a database
-- built as schema.sql + AI migration + 001-013. Folded 2026-12-04.
--   Folded here: AI migration, 004, 005, 006, 007, 008, 009, 011, 014.
--   NOT folded: 010 and 012 (their functions — transition_order and
--     check_listing_media_gate — are replaced IN PLACE above, so the
--     folded schema carries the current versions); 001, 002, 003
--     were already in schema.sql; 013 is pure seed DATA (541 INSERTs
--     of demo products), not schema, and stays a separate file.
--   Every statement below is idempotent (IF NOT EXISTS / OR REPLACE /
--     ADD COLUMN IF NOT EXISTS), so re-applying the folded schema
--     over a migrated database is safe.
-- ============================================================================

-- --- folded from migration-ai-arbitration.sql (AI arbitration runs) ---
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

-- --- folded from 004-sync-center.sql (user_state — Sync Center outbox) ---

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

-- --- folded from 005-paid-without-order.sql ---
ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_refund_shell BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS paid_without_order (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pi_payment_id    TEXT NOT NULL UNIQUE,
  payer_uid        TEXT NOT NULL,
  amount_pi        NUMERIC(12,2) NOT NULL,
  reason           TEXT NOT NULL,  -- db_order_create_failed | listing_sold |
                                   -- completed_record_failed | no_order_payload
  status           TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','order_created','refunded',
                                     'refund_failed','no_action')),
  server_order_id  UUID,
  attempts         INT NOT NULL DEFAULT 0,
  last_error       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS paid_without_order_status_created_idx
  ON paid_without_order (status, created_at);

-- updated_at maintenance (same pattern as the other Plan B tables).
CREATE OR REPLACE FUNCTION paid_without_order_touch_updated_at()
RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS paid_without_order_updated_at ON paid_without_order;
CREATE TRIGGER paid_without_order_updated_at
  BEFORE UPDATE ON paid_without_order
  FOR EACH ROW EXECUTE FUNCTION paid_without_order_touch_updated_at();

-- --- folded from 006-listing-review.sql ---
ALTER TABLE listings ADD COLUMN IF NOT EXISTS review_status TEXT NOT NULL DEFAULT 'pending'
  CHECK (review_status IN ('pending', 'approved', 'rejected'));
ALTER TABLE listings ADD COLUMN IF NOT EXISTS reviewed_by_uid TEXT;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS review_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_listings_review_status ON listings (review_status, created_at);

-- Grandfather live listings as approved (see header).
UPDATE listings SET review_status = 'approved' WHERE status = 'active' AND review_status = 'pending';

-- --- folded from 007-admin-audit.sql (admin_audit — PR #45) ---
CREATE TABLE IF NOT EXISTS admin_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_uid TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  decision TEXT,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_actor_created
  ON admin_audit (actor_uid, created_at);
CREATE INDEX IF NOT EXISTS idx_admin_audit_target_created
  ON admin_audit (target_type, target_id, created_at);

-- --- folded from 008-legacy-listing-sales.sql ---
CREATE TABLE IF NOT EXISTS legacy_listing_sales (
  listing_id TEXT PRIMARY KEY,
  order_id   UUID REFERENCES orders (id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- --- folded from 009-dispute-escalated-at.sql ---
ALTER TABLE disputes ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_disputes_overdue
  ON disputes (deadline_at) WHERE status = 'open' AND escalated_at IS NULL;

-- --- folded from 011-daily-health-reports.sql ---
CREATE TABLE IF NOT EXISTS daily_health_reports (
  report_date DATE PRIMARY KEY,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- --- folded from 014-admin-audit-append-only.sql (PR #61, F2 — append-only trigger) ---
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

-- --- folded from 016-purge-expired-evidence.sql (PR #68: 30-day purge) ---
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
  -- PR #74 (migration 017, folded): the two new purge counts.
  verifications_pending_purged INT NOT NULL DEFAULT 0,
  evidence_base64_purged       INT NOT NULL DEFAULT 0,
  error                 TEXT,
  CONSTRAINT purge_runs_one_per_day UNIQUE (run_date)
);
CREATE INDEX IF NOT EXISTS idx_verif_purge
  ON verifications (status, decided_at) WHERE purged_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_dispute_evidence_purge
  ON dispute_evidence (purged_at) WHERE purged_at IS NULL;
-- PR #74 (migration 017, folded from 017-purge-pending-and-base64.sql):
-- the pending-verification purge SELECT.
CREATE INDEX IF NOT EXISTS idx_verif_pending_purge
  ON verifications (status, submitted_at) WHERE purged_at IS NULL;

COMMIT;

-- ============================================================================
-- Tables created (design §2.2 + F11 + integration additions):
--   users, listings, listing_media [F11], orders, order_items [integration],
--   order_receipt_evidence [F11], payments, payouts, escrow_events,
--   order_events, disputes, dispute_evidence, extension_requests [F11],
--   messages, ratings, verifications, staff, staff_permissions,
--   attendance, coupons, coupon_redemptions, discounts, carts,
--   order_tracking (optional). 24 tables.
-- Integration changes 2026-11-28: receipt-evidence gate REMOVED (owner
-- decision — button-tap confirmation); order_items added; orders.listing_id
-- nullable for carts; payments.order_payload JSONB added.
-- Functions: set_updated_at, sync_listing_media_counts [F11],
--   sync_order_receipt_evidence [F11], payout_ledger_total,
--   seller_total_sales, transition_order (state machine + C2 gate).
-- ============================================================================

-- PR #61 addendum (2026-12-04, folded migrations): the tables list
-- above grows by: ai_runs, user_state, paid_without_order,
-- admin_audit, legacy_listing_sales, daily_health_reports; the
-- functions list grows by: paid_without_order_touch_updated_at,
-- admin_audit_block_mutation (+ trigger trg_admin_audit_append_only).
-- PR #68 addendum (2026-12-07, folded migration 016): the tables
-- list grows by purge_runs; verifications + dispute_evidence gain
-- purged_at.
-- PR #74 addendum (2026-12-08, folded migration 017): purge_runs
-- gains verifications_pending_purged + evidence_base64_purged; the
-- pending-verification purge index idx_verif_pending_purge is added.
