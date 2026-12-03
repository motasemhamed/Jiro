-- ============================================================================
-- Jiro — Plan B migration 010: deliver requires recorded tracking (PR #49, H7)
-- Date: 2026-12-03 — remaining-fixes work after PR #45.
--
-- Why this exists: the 5-day inspection window (release_at) starts at the
-- DELIVER mark (shipped -> delivered), not at ship. The ship step already
-- requires carrier + tracking (endpoint + this state machine, triple
-- enforced), but the deliver branch never checked that the row actually
-- HAS tracking — it trusted the invariant "every shipped order has
-- tracking", which holds only because the ship endpoint is the sole path
-- to 'shipped'. Any order that reached 'shipped' another way (legacy row,
-- direct write) could be marked delivered and start the auto-release
-- timer with zero shipping proof. This closes that hole at the lowest
-- layer: the state machine now raises missing_tracking on shipped ->
-- delivered when tracking_carrier or tracking_number is NULL.
--
-- Owner decision (2026-12-03, option A): KEEP the 2026-11-28 decision —
-- the carrier is NOT a party to proving delivery/inspection, no carrier
-- API verification, no delivery-status requirement. This migration checks
-- only that carrier + number were RECORDED at ship time. The buyer still
-- proves receipt by pressing the receive button; release still requires
-- buyer confirmation or the 5-day window expiry — never the ship/deliver
-- mark alone.
--
-- The function below is transition_order() copied VERBATIM from
-- plan-b/schema.sql (lines 779-980) with ONLY the missing_tracking check
-- added in the shipped -> delivered branch. Verified: the live function
-- in the test DB (built from schema.sql + migrations 001-009) is
-- byte-identical to schema.sql, and no PR #41-#48 redefined it.
--
-- APPLY IN THE NEON SQL EDITOR (project jiro-testnet, database neondb),
-- SEPARATELY from the GitHub push — a push does NOT apply migrations.
-- Apply FIRST, before the code deploys. Publish-time check (read-only):
--   SELECT count(*) FROM orders WHERE status='shipped'
--     AND (tracking_carrier IS NULL OR tracking_number IS NULL);
-- If that count is > 0, a legacy shipped-without-tracking order exists:
-- do NOT merge until it is resolved (record its tracking by direct DB
-- correction, or let the buyer open a dispute and decide it) — after
-- this migration lands, deliver on such an order is refused with
-- missing_tracking and the order cannot gain tracking via the ship
-- endpoint (ship only runs from escrow_paid).
-- Idempotent: CREATE OR REPLACE FUNCTION, so applying it twice is safe.
-- ============================================================================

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
