// Jiro — shared DB-backed payout routine (Plan B, integration).
// api/payments/_release.js — NEW FILE (not in the F1–F10 push list).
//
// The ONE routine that moves escrow money on the DB path. Used by:
//   - api/payments/release.js — every payout kind (release / refund /
//     partial / insurance / a2u). The legacy single-leg partial kinds
//     (partial_seller / partial_buyer) are refused, PR #72 (V8-P1).
//   - api/cron/auto-release.js — the 5-day sweep (via releaseOrderFromDb).
// It never touches KV: the payouts row IS the release registry and
// transition_order() IS the state gate (C2). The F10 KV gate in release.js
// is skipped on the DB path.
//
// Flow (claim -> pay -> finalize), mirroring the Phase 1 cron routine:
//   1. Claim (one transaction, order row locked FOR UPDATE): the order must
//      exist, be on this network, pass the caller's status/window/dispute
//      requirements, pass the transition probe (can_transition — the edge
//      table of transition_order, checked BEFORE money moves), have no
//      in-flight or completed payout for this (kind, listing) scope, and
//      the ledger cap must hold. Then the payouts row is inserted as
//      'processing' with the caller's idempotency key.
//   2. Pay with Pi (outside any transaction; Pi calls are slow): the
//      shared payViaPi (create -> submit -> complete, 5s per call, a stuck
//      ongoing payment is resumed instead of failing). On failure the
//      payout row is marked 'failed' — unless a Pi paymentId is known
//      (the pay call failed after Pi may have completed), in which case
//      the ids are recorded and the row stays 'processing' with its key,
//      so the retry resolves the SAME payment via Pi instead of paying
//      twice (PR #40, B2-02).
//   3. Finalize (one transaction): the payout row -> 'completed' with the
//      Pi ids + the full result (JSONB, so a replay returns exactly what
//      the first call returned), transition_order() moves the order, and
//      an escrow_events row is written. If the finalize fails after the
//      money moved, the Pi ids are recorded on the row (status stays
//      'processing') and the next run's stale-row path resolves the SAME
//      payment via Pi (completed -> finish it; ongoing -> resume it) —
//      the money is NEVER paid twice.
//
// Outcomes (never throws for expected business outcomes; throws only on
// unexpected DB errors): { outcome: 'released', paymentId, txid, result }
// on success; { outcome: 'skipped', reason } when nothing was paid
// (not_delivered / too_early / dispute_open / wrong_network /
// invalid_transition / already_paid / in_flight); { outcome: 'failed',
// reason } when the payout was refused or failed (order_not_found /
// payout_exceeds_remaining / pi_payment_failed /
// finalize_failed: ... / bad_payout_request).
//
// A2U (no order): the claim writes orig_payment_id as
// 'a2u-pending:<attemptId>' (the column is NOT NULL and an A2U payout has
// no original escrow); the finalize rewrites it to the A2U payment's own
// Pi identifier. The ledger cap does not apply (the admin-only endpoint
// caps the amount per call instead).
//
// Plan B seed (test orders, 2026-11-29): an order whose pi_payment_id
// starts 'test-seed:' has no Pi payment behind it. executeDbPayout
// still claims + finalizes it (transition + escrow event + payout
// row), but Step 2 is a DRY RUN — payViaPi is never called, the result
// carries dryRun:true, and the row is marked migrated_from='test-seed'
// so the ledger function excludes it. selectDueOrders never picks a
// test order up, so the cron never releases one.
'use strict';

const crypto = require('crypto');
const db = require('./_db');
const lib = require('./_lib');

const STALE_PROCESSING_MINUTES = 10;
const BATCH_LIMIT = 10;
const TIME_BUDGET_MS = 8000; // stop starting new orders after 8s of a 10s budget

// --- batch selection (the cron's query, moved here) ---------------------------
// Runs inside withTx so FOR UPDATE SKIP LOCKED applies. The locks are held
// only for the selection transaction; the real guard against two runs
// paying the same order is the claim in executeDbPayout + idempotency.
// Plan B seed: TEST orders are EXCLUDED here — the cron never releases
// them. A test order is released only when the owner taps confirm in the
// UI (a dry run through the same executeDbPayout routine), so the
// 5-day sweep's real-money path never touches test data. (Even if a
// test order ever reached the routine, the dry-run branch below would
// still move no Pi — the exclusion is the explicit decision, the
// dry run is the backstop.)
async function selectDueOrders(tx, networkName, limit) {
  return tx.query(
    `SELECT id, server_order_id, seller_uid, amount_seller_pi,
            amount_total_pi, pi_payment_id
       FROM orders
      WHERE status = 'delivered'
        AND network = $1
        AND release_at <= now()
        AND pi_payment_id NOT LIKE 'test-seed:%'
        AND NOT EXISTS (
          SELECT 1 FROM disputes
           WHERE order_id = orders.id AND status = 'open')
      ORDER BY release_at ASC
      LIMIT $2
      FOR UPDATE SKIP LOCKED`,
    [networkName, limit]
  );
}

// --- Pi payout -----------------------------------------------------------------
// payViaPi(spec) — create -> submit -> complete, 5s timeout per Pi call.
// spec: { amount, memo, metadata, uid, kind, serverOrderId, origPaymentId,
//   listingId, orderId, attemptId, order? } — when spec.order (an orders
// row) is present and amount/memo/metadata/uid are absent, they are taken
// from the order (the cron's shape: the whole seller share to the seller).
// A stuck ongoing payment is resumed (submit + complete) instead of
// failing the call; the resumed payment is returned only when its metadata
// matches this call (lib.resumeIncompletePayment).
async function payViaPi(spec) {
  const apiKey = process.env.PI_API_KEY;
  const seed = process.env.APP_WALLET_SEED;
  if (!apiKey || !seed) throw new Error('pi_credentials_missing');
  // PR #40 (B2-02): resume a known payment BEFORE creating a new one.
  // spec.resumePaymentId/resumeTxid come from a stale payout row that
  // already recorded Pi ids — the earlier pay call failed after Pi may
  // have completed (e.g. completePayment timed out). Re-read it from
  // Pi: completed -> return it (no new payment); cancelled -> fall
  // through to create; ongoing -> resume THIS payment (submit if
  // needed, then complete). If Pi cannot be read at all, throw — never
  // create a second payment blind. Runs before the SDK is constructed,
  // so the completed case needs no SDK.
  if (spec.resumePaymentId) {
    let prev;
    try {
      prev = await lib.piGetPayment(apiKey, spec.resumePaymentId);
    } catch (e) {
      if (e && typeof e === 'object') e.paymentId = spec.resumePaymentId;
      throw e;
    }
    if (prev) {
      const pst = prev.status || {};
      if (pst.developer_completed && pst.transaction_verified) {
        return { paymentId: spec.resumePaymentId, txid: (prev.transaction && prev.transaction.txid) || spec.resumeTxid || null };
      }
      if (!pst.cancelled && !pst.user_cancelled) {
        let rtxid = spec.resumeTxid || (prev.transaction && prev.transaction.txid) || await lib.findSubmittedA2uTxid(prev).catch(() => null);
        // eslint-disable-next-line global-require
        const rmod = require('pi-backend');
        const RPiNetwork = rmod.Pi || rmod.default || rmod;
        const rpi = new RPiNetwork(apiKey, seed);
        try {
          if (!rtxid) rtxid = await lib.withTimeout(rpi.submitPayment(spec.resumePaymentId), 30000, 'pi-submit');
        } catch (se) {
          const m = String((se && se.message) || '');
          if (m.indexOf('already has a linked txid') !== -1) rtxid = lib.extractTxid(se);
          if (!rtxid) {
            if (se && typeof se === 'object') se.paymentId = spec.resumePaymentId;
            throw se;
          }
        }
        const done = await lib.withTimeout(rpi.completePayment(spec.resumePaymentId, rtxid), 15000, 'pi-complete');
        const dst = (done && done.status) || {};
        if (!dst.transaction_verified || !dst.developer_completed) {
          const e = new Error('payout_not_verified');
          e.paymentId = spec.resumePaymentId;
          e.txid = rtxid;
          throw e;
        }
        return { paymentId: spec.resumePaymentId, txid: rtxid };
      }
      // Cancelled: fall through and create a fresh payment below.
    }
    // Pi reports no such payment (null): fall through to create.
  }
  // eslint-disable-next-line global-require
  const mod = require('pi-backend');
  const PiNetwork = mod.Pi || mod.default || mod;
  const pi = new PiNetwork(apiKey, seed);

  const order = spec.order || null;
  const amount = (spec.amount != null)
    ? Number(spec.amount)
    : (order ? Number(order.amount_seller_pi) : NaN);
  const memo = spec.memo || (order ? ('Jiro escrow release ' + order.server_order_id) : '');
  const uid = spec.uid || (order ? order.seller_uid : null);
  const metadata = spec.metadata || (order ? {
    kind: 'release',
    orderId: order.id,
    serverOrderId: order.server_order_id,
    origPaymentId: order.pi_payment_id,
  } : { kind: spec.kind || 'release' });
  // UID validation (2026-12-01, item 7): a malformed recipient uid is a
  // bad request, never a Pi call.
  if (!Number.isFinite(amount) || amount <= 0 || !uid || !lib.isValidPiUid(uid) || !memo) {
    throw new Error('bad_payout_request');
  }

  let paymentId;
  try {
    paymentId = await lib.withTimeout(
      pi.createPayment({ amount, memo, metadata, uid }),
      5000,
      'pi-create'
    );
  } catch (createErr) {
    const respData = createErr && createErr.response && createErr.response.data;
    if (!respData || respData.error !== 'ongoing_payment_found') throw createErr;
    const resumed = await lib.resumeIncompletePayment(pi, {
      kind: spec.kind || 'release',
      serverOrderId: spec.serverOrderId || (order ? order.server_order_id : null),
      origPaymentId: spec.origPaymentId || (order ? order.pi_payment_id : null),
      listingId: spec.listingId || null,
      uid: uid,
      amount: amount,
      memo: memo,
      orderId: spec.orderId || (order ? order.id : null),
      attemptId: spec.attemptId,
    });
    if (resumed.matched) {
      return { paymentId: resumed.payment.identifier, txid: resumed.txid };
    }
    paymentId = await lib.withTimeout(
      pi.createPayment({ amount, memo, metadata, uid }),
      5000,
      'pi-create'
    );
  }
  // PR #40 (B2-02): every error past this point carries the paymentId
  // (and the txid when known) — the payment may already have moved
  // money when submit/complete fails, and the caller must record it on
  // the payout row instead of losing it.
  let txid;
  try {
    txid = await lib.withTimeout(pi.submitPayment(paymentId), 30000, 'pi-submit');
    const completed = await lib.withTimeout(
      pi.completePayment(paymentId, txid), 15000, 'pi-complete'
    );
    const st = (completed && completed.status) || {};
    if (!st.transaction_verified || !st.developer_completed) {
      throw new Error('payout_not_verified');
    }
  } catch (e) {
    if (e && typeof e === 'object') {
      e.paymentId = paymentId;
      if (txid) e.txid = txid;
    }
    throw e;
  }
  return { paymentId, txid };
}

// --- the shared payout ---------------------------------------------------------
// executeDbPayout(opts):
//   orderId | serverOrderId — the order (one of them; ignored for kind a2u)
//   kind — 'release' | 'refund' | 'insurance' | 'a2u'
//     ('partial' is routed to executeAtomicPartial by release.js; the
//     legacy 'partial_seller' / 'partial_buyer' kinds are refused
//     outright, PR #72 — they paid one leg and finalised the order.)
//   amount — Pi to move (null for a release: the whole seller share)
//   recipientUid — who gets it (null for a release: the order's seller)
//   memo — the Pi memo (null for a release: 'Jiro escrow release <server id>')
//   listingId — per-listing payouts (release/partial/refund of one cart line)
//   attemptId — optional nonce (a2u)
//   idemKey — optional explicit idempotency key (release.js passes its own)
//   toStatus — the orders status after finalize (null = no transition:
//     insurance, a2u, and a refund that only cancels escrow_paid — the
//     caller picks 'cancelled' vs 'refunded' from the order's status)
//   actorUid / actorRole — recorded in the escrow event + transition
//   requireStatus — e.g. 'delivered' (the sweep only)
//   requireReleaseAt — the 5-day window must have passed (mode 'auto' only)
//   requireNoOpenDispute — no open dispute (the sweep + release.js for
//     release/refund without a disputeId; a payout that IS a dispute
//     decision carries disputeId instead — the open dispute it decides
//     is exempted from this check, see hasOpenDispute)
//   disputeId — the disputes row this payout decides (release/refund
//     only, PR #74 V8-P6). The decision (derived from kind + amounts,
//     like executeAtomicPartial) is recorded in the SAME finalize
//     transaction as the payout + transition, so the money can never
//     move while the dispute row stays 'open'.
//   pay — optional pay stub: (paySpec) => { paymentId, txid } (tests)
// PR #74 (V8-P4): a whole-order release must move EXACTLY the seller
// share (amount_seller_pi) and a whole-order refund EXACTLY the buyer
// total (amount_total_pi), tolerance 0.001 — enforced in the claim
// below (defence in depth behind release.js, which enforces the same
// rule against the per-listing seller share / original total). Any
// split goes through the atomic kind 'partial'.
// PR #45 (H3): the dispute re-check. The claim-time guard
// (requireNoOpenDispute, below) can be outrun by a dispute opened
// between the claim and the Pi payment, so the guard is re-checked
// twice with a fresh one-shot read: immediately before Step 2 (the Pi
// payment) and again at the start of the finalize transaction. Both
// re-checks use the same requireNoOpenDispute flag as the claim, so
// dispute-decision payouts are unaffected — by payout time their
// dispute is already 'decided', never 'open'. The residual window is
// only the Pi call itself (a dispute opened during the seconds-long
// call is caught by the finalize check, which fails loudly instead of
// silently releasing); it cannot be closed without holding a DB lock
// across a slow Pi call.
async function hasOpenDispute(orderId, exceptDisputeId) {
  // PR #74 (V8-P6): exceptDisputeId is the dispute THIS payout is
  // deciding in its finalize — it is 'open' until the finalize
  // records it, so it must not trip its own guard.
  const params = [orderId, 'open'];
  let sql = 'SELECT id FROM disputes WHERE order_id = $1 AND status = $2';
  if (exceptDisputeId) { sql += ' AND id <> $3'; params.push(exceptDisputeId); }
  sql += ' LIMIT 1';
  const row = await db.queryOne(sql, params);
  return !!row;
}

async function executeDbPayout(opts) {
  const kind = opts.kind;
  // PR #72 (V8-P1): the legacy single-leg partial kinds are refused
  // here as well as in release.js — no caller may pay one leg of a
  // dispute settlement and finalise the order (the H-02 trap). The
  // atomic settlement is executeAtomicPartial (kind 'partial'); its
  // per-leg payout rows are written directly, never via this routine.
  if (kind === 'partial_seller' || kind === 'partial_buyer') {
    return { outcome: 'failed', reason: 'bad_payout_request' };
  }
  const network = db.network();
  // PR #72 (V8-P2): the legacy kind:"a2u" path pays Test-Pi only —
  // the same fail-closed gate as a2u.js, re-checked here so no caller
  // can reach the Pi payment off-testnet.
  if (kind === 'a2u' && network !== 'testnet') {
    return { outcome: 'skipped', reason: 'wrong_network' };
  }
  // PR #74 (V8-P6): a disputeId rides only on a dispute-decision
  // payout (release/refund). Anything else carrying one is a caller
  // bug — refuse it before any money moves. A malformed id is
  // refused the same way, never silently ignored.
  const disputeId = (opts.disputeId != null && String(opts.disputeId).trim()) ? String(opts.disputeId).trim() : null;
  if (disputeId && !lib.isValidPiUid(disputeId)) {
    return { outcome: 'failed', reason: 'bad_dispute_id' };
  }
  if (disputeId && kind !== 'release' && kind !== 'refund') {
    return { outcome: 'failed', reason: 'bad_payout_request' };
  }
  const attemptId = opts.attemptId || crypto.randomUUID();
  const payFn = opts.pay || payViaPi;
  const actorUid = opts.actorUid || 'system';
  const actorRole = opts.actorRole || 'system';
  const listingId = opts.listingId ? String(opts.listingId) : null;

  // Step 1 — claim.
  let claim;
  try {
    claim = await db.withTx(async (tx) => {
      let order = null;
      if (opts.serverOrderId) {
        order = await tx.queryOne('SELECT * FROM orders WHERE server_order_id = $1 FOR UPDATE', [opts.serverOrderId]);
      } else if (opts.orderId) {
        order = await tx.queryOne('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [opts.orderId]);
      }
      if (kind !== 'a2u' && !order) return { outcome: 'failed', reason: 'order_not_found' };

      // PR #40 (B2-02): Pi ids of a stale 'processing' row that the
      // retry must resolve via Pi (set in the dedup below; null when
      // there is no such row).
      let resumePaymentId = null;
      let resumeTxid = null;
      // PR #74 (V8-P6): the dispute this payout decides (resolved
      // below, inside the order block); declared here so the claim
      // return below can carry it.
      let claimDispute = null;

      let amount = (opts.amount != null) ? lib.round2(Number(opts.amount)) : null;
      let recipientUid = opts.recipientUid || null;
      let memo = opts.memo || null;
      if (order) {
        if (order.network !== network) {
          return { outcome: 'skipped', reason: 'wrong_network', status: order.status };
        }
        if (opts.requireStatus && order.status !== opts.requireStatus) {
          return { outcome: 'skipped', reason: 'not_delivered', status: order.status };
        }
        if (opts.requireReleaseAt && order.release_at && new Date(order.release_at).getTime() > Date.now()) {
          return { outcome: 'skipped', reason: 'too_early' };
        }
        if (opts.requireNoOpenDispute) {
          // PR #74 (V8-P6): the dispute THIS payout is deciding is
          // exempt — it is 'open' until the finalize records it.
          const qParams = [order.id, 'open'];
          let qSql = 'SELECT id FROM disputes WHERE order_id = $1 AND status = $2';
          if (disputeId) { qSql += ' AND id <> $3'; qParams.push(disputeId); }
          qSql += ' LIMIT 1';
          const openDispute = await tx.queryOne(qSql, qParams);
          if (openDispute) return { outcome: 'skipped', reason: 'dispute_open' };
        }
        // Defaults from the order (a release: the whole seller share).
        if (amount == null) amount = lib.round2(Number(order.amount_seller_pi));
        if (!recipientUid) recipientUid = order.seller_uid;
        if (!memo) memo = 'Jiro escrow release ' + order.server_order_id;
        // PR #74 (V8-P4): exact amounts for whole-order payouts (see
        // header) — a short release/refund finalises the order
        // terminal and strands the remainder in escrow forever.
        // Per-listing payouts carry a line share release.js already
        // bound, so this layer checks whole-order calls only.
        if (!listingId) {
          if (kind === 'release' && Math.abs(amount - lib.round2(Number(order.amount_seller_pi))) > 0.001) {
            return { outcome: 'failed', reason: 'amount_not_exact' };
          }
          if (kind === 'refund' && Math.abs(amount - lib.round2(Number(order.amount_total_pi))) > 0.001) {
            return { outcome: 'failed', reason: 'amount_not_exact' };
          }
        }
        // PR #74 (V8-P6): the dispute this payout decides. Loaded
        // FOR UPDATE with the order, so two deciders serialize here.
        // The decision is derived from the kind + amounts, exactly as
        // executeAtomicPartial derives its 'partial' decision — and,
        // like handleDisputeDecide, only the deciding side's amount
        // is stored (the other stays NULL).
        if (disputeId) {
          const drow = await tx.queryOne(
            'SELECT id, order_id, status, decision, decision_release_pi, decision_refund_pi FROM disputes WHERE id = $1 FOR UPDATE',
            [disputeId]);
          if (!drow) return { outcome: 'failed', reason: 'dispute_not_found' };
          if (String(drow.order_id) !== String(order.id)) return { outcome: 'failed', reason: 'dispute_order_mismatch' };
          if (drow.status === 'decided') {
            // Already decided (a previous attempt's finalize, or the
            // admin's separate dispute-decide call): proceed with the
            // payout ONLY when the recorded decision is THIS one.
            const dec = kind === 'release' ? 'release' : 'refund';
            const relPi = kind === 'release' ? amount : null;
            const refPi = kind === 'refund' ? amount : null;
            if (drow.decision !== dec ||
                Math.abs(Number(drow.decision_release_pi || 0) - (relPi || 0)) > 0.001 ||
                Math.abs(Number(drow.decision_refund_pi || 0) - (refPi || 0)) > 0.001) {
              return { outcome: 'failed', reason: 'already_decided' };
            }
            claimDispute = null; // decided already: pay only
          } else if (drow.status !== 'open') {
            return { outcome: 'failed', reason: 'dispute_not_open' };
          } else {
            claimDispute = {
              id: String(drow.id),
              decision: kind === 'release' ? 'release' : 'refund',
              releasePi: kind === 'release' ? amount : null,
              refundPi: kind === 'refund' ? amount : null,
            };
          }
        }
        // The C2 gate, probed BEFORE money moves: can_transition() is the
        // edge table of transition_order(). The full gate (actor, window,
        // dispute) runs again in the finalize — a race there leaves the
        // payout row 'processing' with the Pi ids recorded, and the next
        // run resolves the SAME payment via Pi, never a second payment.
        if (opts.toStatus) {
          const can = await db.canTransition(tx, order.status, opts.toStatus);
          if (!can) {
            return { outcome: 'skipped', reason: 'invalid_transition', status: order.status, detail: order.status + ' -> ' + opts.toStatus };
          }
        }
        // Dedup: the latest processing/completed payout for this (order,
        // kind) in this listing's scope (whole-order when no listingId —
        // the sweep's key carries no listing, and a stale row written
        // under any key must still be found).
        const keyPattern = listingId ? (kind + ':' + order.server_order_id + ':' + listingId + '%') : null;
        const existing = keyPattern
          ? await tx.queryOne(
            'SELECT id, status, created_at, pi_payment_id, txid FROM payouts WHERE order_id = $1 AND kind = $2 AND status IN ($3, $4) AND idempotency_key LIKE $5 ORDER BY created_at DESC LIMIT 1',
            [order.id, kind, 'processing', 'completed', keyPattern])
          : await tx.queryOne(
            'SELECT id, status, created_at, pi_payment_id, txid FROM payouts WHERE order_id = $1 AND kind = $2 AND status IN ($3, $4) ORDER BY created_at DESC LIMIT 1',
            [order.id, kind, 'processing', 'completed']);
        if (existing) {
          if (existing.status === 'completed') {
            return { outcome: 'skipped', reason: 'already_paid', paymentId: existing.pi_payment_id, txid: existing.txid };
          }
          const ageMs = Date.now() - new Date(existing.created_at).getTime();
          if (ageMs < STALE_PROCESSING_MINUTES * 60 * 1000) {
            return { outcome: 'skipped', reason: 'in_flight' };
          }
          // Stale 'processing' row (e.g. an invocation killed mid-Pi-call).
          // PR #40 (B2-02): when Pi ids ARE recorded, the payment may
          // have completed at Pi while the pay call's response was lost
          // (or the finalize never committed). Do NOT pay twice and do
          // NOT stall forever on payout_needs_review: remember the Pi
          // ids — Step 2 resolves the SAME payment via Pi (payViaPi:
          // completed -> finish it; ongoing -> resume it; gone ->
          // create a fresh one). The row is marked failed below either
          // way (it stays as the audit trail, ids intact) and its key
          // is freed so the retry INSERTs cleanly.
          if (existing.pi_payment_id || existing.txid) {
            resumePaymentId = existing.pi_payment_id;
            resumeTxid = existing.txid;
          }
          // No Pi ids recorded: the Pi call never returned. Mark this
          // attempt failed and proceed — payViaPi resumes any stuck Pi
          // payment via ongoing_payment_found instead of creating a
          // second one.
          // FIX 2026-12-01 (dispute #4 retry trap): payouts.
          // idempotency_key is UNIQUE, and the retry INSERTs the same
          // deterministic key — the failed row would still hold it, so
          // the INSERT raised a duplicate-key error and the claim
          // reported a false 'already_paid', and the retry could NEVER
          // succeed. Free the key by renaming it on the failed row
          // (the row stays for audit); the retry then INSERTs cleanly.
          await tx.query(
            "UPDATE payouts SET status = 'failed', idempotency_key = idempotency_key || ':stale-failed:' || id::text WHERE id = $1 AND status = 'processing'",
            [existing.id]
          );
        }
        // Ledger cap: the payouts for this original payment must never
        // exceed what the buyer paid.
        const ledger = await tx.queryOne('SELECT payout_ledger_total($1, $2) AS total', [order.pi_payment_id, network]);
        if (Number(ledger.total || 0) + amount > Number(order.amount_total_pi) + 0.001) {
          return { outcome: 'failed', reason: 'payout_exceeds_remaining' };
        }
      }
      if (amount == null || !(amount > 0) || !recipientUid) {
        return { outcome: 'failed', reason: 'bad_payout_request' };
      }
      // UID validation (2026-12-01, item 7): a malformed recipient uid
      // must never reach Pi or write a payout row. Trim first, then
      // reject BEFORE the idempotency key is built and the row is
      // INSERTed — so a bad stored seller uid fails cleanly here and the
      // cron sweep cannot write a new failed row every 15 minutes.
      recipientUid = String(recipientUid).trim();
      if (!lib.isValidPiUid(recipientUid)) {
        return { outcome: 'failed', reason: 'bad_recipient_uid' };
      }
      // PR #46 (DB3-01/B2-07): the ACTOR gate — BEFORE the payout row
      // is claimed. It used to run AFTER the INSERT: a refused attempt
      // left a 'processing' row behind, and payout_ledger_total counts
      // processing rows, so the wedge blocked a legitimate retry with
      // payout_exceeds_remaining until the stale-row path cleared it
      // (10 min). Now a refused attempt writes nothing and the retry
      // proceeds immediately.
      // WAVE 3 (cluster S, D6-01): the gate itself — BEFORE Step 2 pays
      // Pi. transition_order() enforces the same rules in the finalize,
      // but the finalize runs AFTER Step 2 already completed the Pi
      // payment, so a buyer could move escrow during an open dispute
      // (the gate in release.js lets any original payer call
      // refund/release/partial). Mirror the payout-relevant branches of
      // transition_order() here: dispute decisions are arbitrator/admin
      // only; delivered -> released is buyer/cron only; escrow_paid ->
      // cancelled is buyer/admin only. Any other (from, to) the claim
      // already edge-checked stays the finalize's job. The handler
      // still answers 502 payout_failed, so the client sees the same
      // failure it saw before — only now no money moved and no row
      // was written.
      if (order && opts.toStatus) {
        let actorOk = true;
        if (order.status === 'dispute_open' && (opts.toStatus === 'released' || opts.toStatus === 'refunded' || opts.toStatus === 'resolved_partial')) {
          actorOk = (actorRole === 'admin' || actorRole === 'arbitrator');
        } else if (order.status === 'delivered' && opts.toStatus === 'released') {
          actorOk = (actorRole === 'buyer' || actorRole === 'cron');
        } else if (order.status === 'escrow_paid' && opts.toStatus === 'cancelled') {
          actorOk = (actorRole === 'buyer' || actorRole === 'admin');
        }
        if (!actorOk) {
          return { outcome: 'failed', reason: 'invalid_actor', status: order.status, detail: actorRole + ' cannot move ' + order.status + ' -> ' + opts.toStatus };
        }
      }
      const idemKey = opts.idemKey || (kind === 'a2u'
        ? ('a2u:' + recipientUid + ':' + amount + ':' + (memo || '') + (opts.attemptId ? ':' + opts.attemptId : ''))
        : (kind + ':' + (order ? order.server_order_id : '') + ':' + (listingId || '') + (opts.attemptId ? ':' + opts.attemptId : '')));
      const metadata = opts.metadata || (order ? {
        kind: kind,
        orderId: order.id,
        serverOrderId: order.server_order_id,
        origPaymentId: order.pi_payment_id,
        listingId: listingId,
      } : { kind: kind });
      const inserted = await tx.query(
        'INSERT INTO payouts (order_id, orig_payment_id, kind, amount_pi, recipient_uid, idempotency_key, status, attempt_id, network, migrated_from) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id',
        [
          order ? order.id : null,
          order ? order.pi_payment_id : ('a2u-pending:' + attemptId),
          kind, amount, recipientUid, idemKey, 'processing', attemptId, network,
          order && lib.isTestOrder(order) ? 'test-seed' : null,
        ]
      );
      return {
        outcome: 'claimed', order: order, payoutId: inserted[0].id, attemptId: attemptId,
        amount: amount, recipientUid: recipientUid, memo: memo, metadata: metadata, idemKey: idemKey,
        resumePaymentId: resumePaymentId, resumeTxid: resumeTxid, dispute: claimDispute,
      };
    });
  } catch (e) {
    // A duplicate idempotency key racing the claim: the other attempt owns
    // this payout — report it as already paid, never as a 500.
    if (String((e && e.message) || '').indexOf('duplicate key') !== -1) {
      return { outcome: 'skipped', reason: 'already_paid' };
    }
    throw e;
  }

  if (claim.outcome !== 'claimed') return claim;

  // PR #45 (H3): re-check immediately before the Pi payment. A dispute
  // opened after the claim is refused here — the claimed payout row is
  // failed (same key-freeing as the stale-row path) so no later retry
  // can resume it, and the caller gets the claim-time vocabulary
  // { outcome: 'skipped', reason: 'dispute_open' } (release.js maps it
  // to 422). Dispute-decision payouts never reach this branch: their
  // dispute is 'decided' by payout time.
  if (opts.requireNoOpenDispute && claim.order) {
    // PR #74 (V8-P6): the dispute this payout is deciding is exempt
    // — the finalize records it; any OTHER open dispute still refuses.
    if (await hasOpenDispute(claim.order.id, claim.dispute ? claim.dispute.id : null)) {
      await db.withTx(async (tx) => {
        await tx.query(
          "UPDATE payouts SET status = 'failed', idempotency_key = idempotency_key || ':stale-failed:' || id::text WHERE id = $1 AND status = 'processing'",
          [claim.payoutId]
        );
      });
      return { outcome: 'skipped', reason: 'dispute_open' };
    }
  }

  // Step 2 — pay with Pi (outside any transaction; Pi calls are slow).
  const paySpec = {
    order: claim.order, attemptId: claim.attemptId,
    amount: claim.amount, memo: claim.memo, metadata: claim.metadata,
    uid: claim.recipientUid, kind: kind,
    serverOrderId: claim.order ? claim.order.server_order_id : (opts.serverOrderId || null),
    origPaymentId: claim.order ? claim.order.pi_payment_id : null,
    listingId: listingId, orderId: claim.order ? claim.order.id : null,
    resumePaymentId: claim.resumePaymentId || null, resumeTxid: claim.resumeTxid || null,
  };
  // Plan B seed (test orders): NO Pi payment exists behind this order,
  // so there is nothing to pay out — and paying the 98 Pi seller share
  // from the app wallet for a test would drain it (98 out with no
  // 102.6 in). A test payout is a DRY RUN: payViaPi is NEVER called
  // (no paymentId, no txid), the order still transitions and the
  // payout decision is still recorded (status 'completed', result
  // dryRun:true, migrated_from='test-seed' at claim time so the ledger
  // function excludes it). The finalize below runs unchanged.
  const isTest = claim.order && lib.isTestOrder(claim.order);
  let paid;
  if (isTest) {
    paid = { paymentId: null, txid: null, dryRun: true };
  } else {
    try {
      paid = await payFn(paySpec);
    } catch (payErr) {
      // PR #40 (B2-02): the Pi payment may already have moved money
      // (e.g. completePayment timed out AFTER Pi completed it). Never
      // lose the paymentId and never free the idempotency key on that
      // path: record the ids on the row and KEEP it 'processing' with
      // its key, so the next retry resolves the SAME payment via Pi
      // (claim step) instead of creating a second one. Only a failure
      // with no payment at all (create failed) frees the key.
      const pid = (payErr && payErr.paymentId) || paySpec.resumePaymentId || null;
      const ptx = (payErr && payErr.txid) || paySpec.resumeTxid || null;
      await db.withTx(async (tx) => {
        if (pid) {
          await tx.query(
            'UPDATE payouts SET pi_payment_id = $2, txid = $3 WHERE id = $1 AND status = $4',
            [claim.payoutId, pid, ptx, 'processing']
          );
        } else {
          // Same key-freeing as the stale-row path above: the retry
          // INSERTs the same deterministic key, so a failed row that
          // keeps it would raise a duplicate-key error and report a
          // false 'already_paid' forever. Rename it; the row stays.
          await tx.query(
            "UPDATE payouts SET status = 'failed', idempotency_key = idempotency_key || ':stale-failed:' || id::text WHERE id = $1 AND status = 'processing'",
            [claim.payoutId]
          );
        }
      });
      return { outcome: 'failed', reason: (payErr && payErr.message) || 'pi_payment_failed', paymentId: pid, txid: ptx };
    }
  }

  // Step 3 — finalize: mark the payout completed + transition the order +
  // write the escrow event, all in ONE transaction.
  const result = {
    kind: kind,
    orderId: claim.order ? String(claim.order.id) : null,
    serverOrderId: claim.order ? claim.order.server_order_id : null,
    paymentId: paid.paymentId,
    txid: paid.txid,
    amount: claim.amount,
    uid: claim.recipientUid,
    memo: claim.memo,
    attemptId: claim.attemptId,
  };
  if (isTest) {
    result.dryRun = true;
    result.test = true;
  }
  if (claim.dispute) {
    result.disputeId = claim.dispute.id;
    result.decision = claim.dispute.decision;
  }
  try {
    await db.withTx(async (tx) => {
      // PR #45 (H3): re-check inside the finalize — a dispute opened
      // during the Pi call itself must not be finalised as a clean
      // release. Throwing rolls the whole tx back (the payout stays
      // 'processing' with the Pi ids, the existing finalize-failure
      // mode) and the caller gets 'finalize_failed: dispute_open'.
      // PR #74 (V8-P6): the dispute this payout is deciding is exempt.
      if (opts.requireNoOpenDispute && claim.order) {
        const fParams = [claim.order.id, 'open'];
        let fSql = 'SELECT id FROM disputes WHERE order_id = $1 AND status = $2';
        if (claim.dispute) { fSql += ' AND id <> $3'; fParams.push(claim.dispute.id); }
        fSql += ' LIMIT 1';
        const openDispute = await tx.queryOne(fSql, fParams);
        if (openDispute) throw new Error('dispute_open');
      }
      const updated = await tx.query(
        'UPDATE payouts SET status = $1, pi_payment_id = $2, txid = $3, result = $4::jsonb WHERE id = $5 AND status = $6 RETURNING id',
        ['completed', paid.paymentId, paid.txid, JSON.stringify(result), claim.payoutId, 'processing']
      );
      if (!updated.length) throw new Error('payout_already_finalized');
      if (kind === 'a2u') {
        // The claim wrote a placeholder orig_payment_id (the column is
        // NOT NULL and an A2U payout has no original escrow); the A2U
        // payment's own Pi identifier is the honest value.
        await tx.query(
          'UPDATE payouts SET orig_payment_id = $1 WHERE id = $2',
          [paid.paymentId, claim.payoutId]
        );
      }
      // PR #74 (V8-P6): record the dispute decision in THIS
      // transaction — the payout row, the decision, the transition
      // and the escrow event commit together, so the money can never
      // move while the dispute row stays 'open' (the V8-P6 hole: the
      // decision used to be a separate client call AFTER the payout).
      // A lost race with another decide proceeds only when the
      // recorded decision is THIS one, else the whole finalize rolls
      // back — same shape as executeAtomicPartial.
      if (claim.dispute) {
        const decided = await tx.queryOne(
          'UPDATE disputes SET status = $1, decision = $2, decision_release_pi = $3, decision_refund_pi = $4, decided_by_uid = $5, decided_at = now() ' +
          'WHERE id = $6 AND status = $7 RETURNING decided_at',
          ['decided', claim.dispute.decision, claim.dispute.releasePi, claim.dispute.refundPi, actorUid, claim.dispute.id, 'open']);
        if (decided) {
          await lib.recordAdminAuditTx(tx, {
            actorUid: actorUid, action: 'dispute_decide', targetType: 'dispute',
            targetId: String(claim.dispute.id), decision: claim.dispute.decision,
            detail: { releasePi: claim.dispute.releasePi, refundPi: claim.dispute.refundPi },
          });
        } else {
          const again = await tx.queryOne('SELECT status, decision, decision_release_pi, decision_refund_pi FROM disputes WHERE id = $1', [claim.dispute.id]);
          if (!(again && again.status === 'decided' && again.decision === claim.dispute.decision &&
              Math.abs(Number(again.decision_release_pi || 0) - (claim.dispute.releasePi || 0)) <= 0.001 &&
              Math.abs(Number(again.decision_refund_pi || 0) - (claim.dispute.refundPi || 0)) <= 0.001)) {
            throw new Error('already_decided');
          }
        }
      }
      if (claim.order && opts.toStatus) {
        await db.transitionOrder(tx, {
          orderId: claim.order.id,
          toStatus: opts.toStatus,
          actorUid: actorUid,
          actorRole: actorRole,
          detail: { payoutId: claim.payoutId, paymentId: paid.paymentId },
        });
        // WAVE 3 (cluster X, D8-01 adjunct): a pre-ship buyer cancel
        // (escrow_paid -> cancelled, refund-first) puts the item back on
        // the market — listings marked sold at order creation return to
        // active (the order's listing_id, plus every order_items line
        // for a cart). A dispute refund does NOT restore: the item's
        // disposition is not a re-list (toStatus 'refunded' never
        // lands here).
        // PR #41: a refund shell's listing was sold to ANOTHER buyer —
        // it must never come back on the market. (is_refund_shell is
        // undefined before migration 005, so old orders behave as before.)
        if (opts.toStatus === 'cancelled' && !(claim.order && claim.order.is_refund_shell)) {
          await tx.query(
            "UPDATE listings SET status = 'active', updated_at = now() WHERE status = 'sold' AND (id = $2 OR id IN (SELECT listing_id FROM order_items WHERE order_id = $1))",
            [claim.order.id, claim.order.listing_id]
          );
        }
      }
      if (claim.order && kind !== 'a2u') {
        const evType = kind === 'release' ? 'released'
          : (kind === 'refund' || kind === 'insurance') ? 'refunded' : 'partial';
        await tx.query(
          'INSERT INTO escrow_events (order_id, event_type, amount_pi, actor_uid, actor_role, network) VALUES ($1, $2, $3, $4, $5, $6)',
          [claim.order.id, evType, claim.amount, actorUid, actorRole, network]
        );
      }
    });
  } catch (finalErr) {
    // The money moved at Pi but the DB finalize failed: record the Pi ids
    // on the row (status stays 'processing') so the next run's stale-row
    // path resolves the SAME payment via Pi (PR #40, B2-02) instead of
    // paying twice.
    try {
      await db.withTx(async (tx) => {
        await tx.query(
          'UPDATE payouts SET pi_payment_id = $1, txid = $2, result = $3::jsonb WHERE id = $4 AND status = $5',
          [paid.paymentId, paid.txid, JSON.stringify(result), claim.payoutId, 'processing']
        );
      });
    } catch (_) { /* the row may already be finalized; ignore */ }
    return {
      outcome: 'failed',
      reason: 'finalize_failed: ' + ((finalErr && finalErr.message) || 'unknown'),
      paymentId: paid.paymentId,
      txid: paid.txid,
    };
  }

  return { outcome: 'released', paymentId: paid.paymentId, txid: paid.txid, result: result };
}

// --- the atomic partial settlement (PR #70, v7 H-2, P0) ----------------------
// executeAtomicPartial(opts) — ONE call settles a dispute partially:
//   both legs (buyer refund + seller share) are computed on the server,
//   claimed in ONE transaction, paid, and finalised in ONE transaction
//   (both payout rows -> 'completed' + ONE dispute_open ->
//   resolved_partial transition + the dispute decision + audit + escrow
//   events). The H-2 trap this closes: the old client flow called
//   partial_buyer and partial_seller as TWO release calls, and the first
//   leg's finalize already moved the order to terminal resolved_partial —
//   a failed second leg then left the seller's share in escrow with no
//   exit (resolved_partial -> resolved_partial is not an edge). Here the
//   order moves ONLY in the finalize, after BOTH legs paid: a failed leg
//   leaves the order dispute_open and the dispute open, so the admin
//   retries the SAME call and the resume logic pays the missing leg
//   (the paid leg's Pi ids are recorded on its row and resolved via Pi,
//   never paid twice).
//
// opts:
//   orderId | serverOrderId — the order (one of them)
//   refundPi — the buyer's refund, in list-price Pi (0 < refundPi <=
//     seller list price). The seller leg is computed server-side:
//     sellerLeg = round2(amount_seller_pi - refundPi * 0.98), i.e.
//     (listPrice - refundPi) * 0.98 — the seller's share after the 2%
//     commission. A zero seller leg (refundPi == list price) is skipped:
//     no seller payout row, the decision still records releasePi 0.
//   disputeId — the disputes row to decide in the finalize tx (optional:
//     when absent, the open dispute for the order is found and decided;
//     a dispute already decided with THESE amounts is resumed, not
//     re-decided).
//   listingId, attemptId, memo — as executeDbPayout.
//   actorUid / actorRole — admin (dispute_open -> resolved_partial is
//     arbitrator-or-admin only).
//   pay — optional pay stub: (paySpec) => { paymentId, txid } (tests).
// Outcomes: the executeDbPayout vocabulary, plus
//   'dispute_not_found' / 'dispute_not_open' / 'already_decided' /
//   'dispute_order_mismatch' / 'bad_dispute_id' (failed).
// A full replay (both legs completed) returns { outcome: 'released',
// result } with result.replayed = true — never a second payment.
function atomicResult(o) {
  const buyer = o.buyerPaid ? { paymentId: o.buyerPaid.paymentId, txid: o.buyerPaid.txid, amount: o.buyerLeg, uid: o.order.buyer_uid } : null;
  const seller = o.sellerPaid ? { paymentId: o.sellerPaid.paymentId, txid: o.sellerPaid.txid, amount: o.sellerLeg, uid: o.order.seller_uid } : null;
  const result = {
    kind: 'partial',
    orderId: String(o.order.id),
    serverOrderId: o.order.server_order_id,
    buyer: buyer,
    seller: seller,
    releasePi: o.sellerLeg,
    refundPi: o.buyerLeg,
    disputeId: o.disputeId || null,
    attemptId: o.attemptId || null,
  };
  if (o.isTest) { result.dryRun = true; result.test = true; }
  if (o.replayed) result.replayed = true;
  return result;
}

async function executeAtomicPartial(opts) {
  const network = db.network();
  const attemptId = opts.attemptId || crypto.randomUUID();
  const payFn = opts.pay || payViaPi;
  const actorUid = opts.actorUid || 'system';
  const actorRole = opts.actorRole || 'system';
  const listingId = opts.listingId ? String(opts.listingId) : null;
  const disputeId = opts.disputeId ? String(opts.disputeId).trim() : null;
  if (disputeId && !lib.isValidPiUid(disputeId)) {
    return { outcome: 'failed', reason: 'bad_dispute_id' };
  }
  const refundPi = (opts.refundPi != null) ? lib.round2(Number(opts.refundPi)) : NaN;

  const legs = [
    { kind: 'partial_buyer', role: 'buyer' },
    { kind: 'partial_seller', role: 'seller' },
  ];

  // Step 1 — claim (ONE transaction, order row locked FOR UPDATE).
  let claim;
  try {
    claim = await db.withTx(async (tx) => {
      let order = null;
      if (opts.serverOrderId) {
        order = await tx.queryOne('SELECT * FROM orders WHERE server_order_id = $1 FOR UPDATE', [opts.serverOrderId]);
      } else if (opts.orderId) {
        order = await tx.queryOne('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [opts.orderId]);
      }
      if (!order) return { outcome: 'failed', reason: 'order_not_found' };
      if (order.network !== network) {
        return { outcome: 'skipped', reason: 'wrong_network', status: order.status };
      }
      // Amounts, computed on the server from the order row (never from
      // the client): the seller's list price is the stored seller share
      // grossed back up (amount_seller_pi is listPrice * 0.98).
      const sellerShare = lib.round2(Number(order.amount_seller_pi));
      const sellerPrice = lib.round2(sellerShare / 0.98);
      if (!Number.isFinite(refundPi) || !(refundPi > 0) || refundPi > sellerPrice + 0.001) {
        return { outcome: 'failed', reason: 'bad_payout_request' };
      }
      const buyerLeg = refundPi;
      let sellerLeg = lib.round2(sellerShare - buyerLeg * 0.98);
      if (sellerLeg < 0) sellerLeg = 0; // rounding dust at refundPi == sellerPrice
      const buyerUid = order.buyer_uid;
      const sellerUid = order.seller_uid;
      if (!lib.isValidPiUid(buyerUid) || !lib.isValidPiUid(sellerUid)) {
        return { outcome: 'failed', reason: 'bad_recipient_uid' };
      }
      // The ACTOR gate — BEFORE any payout row is claimed: dispute
      // decisions are arbitrator/admin only.
      if (actorRole !== 'admin' && actorRole !== 'arbitrator') {
        return { outcome: 'failed', reason: 'invalid_actor', status: order.status, detail: actorRole + ' cannot move ' + order.status + ' -> resolved_partial' };
      }
      // Per-leg dedup (same shape as executeDbPayout): the latest
      // processing/completed payout for this (order, kind) in this
      // listing's scope. Completed legs are remembered for the replay;
      // fresh processing legs block the retry (in_flight); stale
      // processing legs are marked failed (key freed) and their Pi ids
      // remembered so Step 2 resolves the SAME payment via Pi.
      const amounts = { partial_buyer: buyerLeg, partial_seller: sellerLeg };
      const recipients = { partial_buyer: buyerUid, partial_seller: sellerUid };
      for (const leg of legs) {
        if (leg.kind === 'partial_seller' && sellerLeg <= 0) { leg.skipped = true; continue; }
        // Set before the dedup: the replay branch below compares the
        // completed row's amount against THIS call's leg amount.
        leg.amount = amounts[leg.kind];
        leg.recipientUid = recipients[leg.kind];
        const keyPattern = listingId ? (leg.kind + ':' + order.server_order_id + ':' + listingId + '%') : null;
        const existing = keyPattern
          ? await tx.queryOne(
            'SELECT id, status, created_at, pi_payment_id, txid, amount_pi FROM payouts WHERE order_id = $1 AND kind = $2 AND status IN ($3, $4) AND idempotency_key LIKE $5 ORDER BY created_at DESC LIMIT 1',
            [order.id, leg.kind, 'processing', 'completed', keyPattern])
          : await tx.queryOne(
            'SELECT id, status, created_at, pi_payment_id, txid, amount_pi FROM payouts WHERE order_id = $1 AND kind = $2 AND status IN ($3, $4) ORDER BY created_at DESC LIMIT 1',
            [order.id, leg.kind, 'processing', 'completed']);
        if (existing) {
          if (existing.status === 'completed') {
            leg.completed = { payoutId: existing.id, paymentId: existing.pi_payment_id, txid: existing.txid, amount: Number(existing.amount_pi) };
            continue;
          }
          const ageMs = Date.now() - new Date(existing.created_at).getTime();
          if (ageMs < STALE_PROCESSING_MINUTES * 60 * 1000) {
            return { outcome: 'skipped', reason: 'in_flight' };
          }
          if (existing.pi_payment_id || existing.txid) {
            leg.resumePaymentId = existing.pi_payment_id;
            leg.resumeTxid = existing.txid;
          }
          await tx.query(
            "UPDATE payouts SET status = 'failed', idempotency_key = idempotency_key || ':stale-failed:' || id::text WHERE id = $1 AND status = 'processing'",
            [existing.id]
          );
        }
      }
      // Full replay: every payable leg already completed. The amounts
      // must match this call's legs — a different split is a re-decide,
      // refused (the dispute row is the authority when disputeId is
      // given; without it the legs themselves are).
      const payable = legs.filter((l) => !l.skipped);
      if (payable.length && payable.every((l) => l.completed)) {
        const mismatch = payable.some((l) => Math.abs(l.completed.amount - l.amount) > 0.001);
        if (mismatch) return { outcome: 'failed', reason: 'already_decided' };
        if (disputeId) {
          const drow = await tx.queryOne('SELECT status, decision, decision_release_pi, decision_refund_pi FROM disputes WHERE id = $1', [disputeId]);
          if (!drow) return { outcome: 'failed', reason: 'dispute_not_found' };
          if (drow.status === 'decided') {
            if (drow.decision !== 'partial' ||
                Math.abs(Number(drow.decision_release_pi || 0) - sellerLeg) > 0.001 ||
                Math.abs(Number(drow.decision_refund_pi || 0) - buyerLeg) > 0.001) {
              return { outcome: 'failed', reason: 'already_decided' };
            }
          }
        }
        return {
          outcome: 'released',
          result: atomicResult({ order: order, buyerLeg: buyerLeg, sellerLeg: sellerLeg, buyerPaid: legs[0].completed, sellerPaid: (legs[1].completed || null), disputeId: disputeId, attemptId: attemptId, replayed: true, isTest: lib.isTestOrder(order) }),
        };
      }
      // The C2 gate, probed BEFORE money moves (same as executeDbPayout):
      // dispute_open -> resolved_partial must be an edge. It runs AFTER
      // the replay branch above: a full replay (both legs completed,
      // order already terminal) must return the stored result, never
      // an invalid_transition.
      const can = await db.canTransition(tx, order.status, 'resolved_partial');
      if (!can) {
        return { outcome: 'skipped', reason: 'invalid_transition', status: order.status, detail: order.status + ' -> resolved_partial' };
      }
      // The dispute to decide in the finalize. When disputeId is given
      // it must belong to this order and be open (or already decided
      // with THESE amounts — the old flow recorded the decision after
      // paying, so a resume must not re-decide it). Without a disputeId
      // the open dispute for the order is found and decided.
      let dispute = null;
      if (disputeId) {
        dispute = await tx.queryOne('SELECT id, order_id, status, decision, decision_release_pi, decision_refund_pi FROM disputes WHERE id = $1', [disputeId]);
        if (!dispute) return { outcome: 'failed', reason: 'dispute_not_found' };
        if (String(dispute.order_id) !== String(order.id)) return { outcome: 'failed', reason: 'dispute_order_mismatch' };
        if (dispute.status === 'decided') {
          if (dispute.decision !== 'partial' ||
              Math.abs(Number(dispute.decision_release_pi || 0) - sellerLeg) > 0.001 ||
              Math.abs(Number(dispute.decision_refund_pi || 0) - buyerLeg) > 0.001) {
            return { outcome: 'failed', reason: 'already_decided' };
          }
          dispute = null; // decided already, with these amounts: resume the legs only
        } else if (dispute.status !== 'open') {
          return { outcome: 'failed', reason: 'dispute_not_open' };
        }
      } else {
        dispute = await tx.queryOne('SELECT id FROM disputes WHERE order_id = $1 AND status = $2 LIMIT 1', [order.id, 'open']);
        if (!dispute) return { outcome: 'failed', reason: 'dispute_not_open' };
      }
      // Ledger cap: both legs together must never exceed what the buyer paid.
      const ledger = await tx.queryOne('SELECT payout_ledger_total($1, $2) AS total', [order.pi_payment_id, network]);
      if (Number(ledger.total || 0) + buyerLeg + sellerLeg > Number(order.amount_total_pi) + 0.001) {
        return { outcome: 'failed', reason: 'payout_exceeds_remaining' };
      }
      // Claim both legs as 'processing' in THIS transaction. The keys
      // reuse the old per-leg scheme (kind:serverOrderId:listingId) so
      // a retry finds rows the old two-call flow left behind.
      const memo = opts.memo || ('Jiro partial: ' + order.server_order_id);
      const keyAttempt = opts.attemptId ? ':' + opts.attemptId : '';
      for (const leg of payable) {
        if (leg.completed) continue; // a completed leg is reused, not re-claimed
        const idemKey = leg.kind + ':' + order.server_order_id + ':' + (listingId || '') + keyAttempt;
        const inserted = await tx.query(
          'INSERT INTO payouts (order_id, orig_payment_id, kind, amount_pi, recipient_uid, idempotency_key, status, attempt_id, network, migrated_from) ' +
          'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id',
          [order.id, order.pi_payment_id, leg.kind, leg.amount, leg.recipientUid, idemKey, 'processing', attemptId, network, lib.isTestOrder(order) ? 'test-seed' : null]
        );
        leg.payoutId = inserted[0].id;
        leg.idemKey = idemKey;
      }
      return {
        outcome: 'claimed', order: order, dispute: dispute,
        buyerLeg: buyerLeg, sellerLeg: sellerLeg,
        legs: legs, attemptId: attemptId, memo: memo,
      };
    });
  } catch (e) {
    // A duplicate idempotency key racing the claim: the other attempt owns
    // this payout — report it as already paid, never as a 500.
    if (String((e && e.message) || '').indexOf('duplicate key') !== -1) {
      return { outcome: 'skipped', reason: 'already_paid' };
    }
    throw e;
  }

  if (claim.outcome !== 'claimed') return claim;

  // Step 2 — pay each leg with Pi (outside any transaction; Pi calls
  // are slow). A test order is a DRY RUN for both legs (no Pi call).
  const isTest = claim.order && lib.isTestOrder(claim.order);
  const paid = {};
  let payFailed = null;
  for (const leg of claim.legs) {
    if (leg.skipped) continue;
    if (leg.completed) { paid[leg.kind] = { paymentId: leg.completed.paymentId, txid: leg.completed.txid, resumed: true }; continue; }
    const paySpec = {
      order: claim.order, attemptId: claim.attemptId,
      amount: leg.amount, memo: claim.memo,
      metadata: { kind: leg.kind, orderId: claim.order.id, serverOrderId: claim.order.server_order_id, origPaymentId: claim.order.pi_payment_id, listingId: listingId },
      uid: leg.recipientUid, kind: leg.kind,
      serverOrderId: claim.order.server_order_id,
      origPaymentId: claim.order.pi_payment_id,
      listingId: listingId, orderId: claim.order.id,
      resumePaymentId: leg.resumePaymentId || null, resumeTxid: leg.resumeTxid || null,
    };
    if (isTest) { paid[leg.kind] = { paymentId: null, txid: null, dryRun: true }; continue; }
    try {
      paid[leg.kind] = await payFn(paySpec);
    } catch (payErr) {
      payFailed = { leg: leg, error: payErr };
      break;
    }
  }
  if (payFailed) {
    // A leg failed: the money for the other leg may already have moved.
    // Record Pi ids on any leg that paid (its row stays 'processing'
    // with its key, so the retry resolves the SAME payment via Pi);
    // mark every other claimed leg 'failed' with its key freed (it
    // never moved money). The order stays dispute_open and the dispute
    // stays open — the retry pays the missing leg. This is the H-2
    // fix: the old flow had already finalised the first leg (order
    // terminal) before the second leg was even attempted.
    const failedLeg = payFailed.leg;
    const err = payFailed.error;
    await db.withTx(async (tx) => {
      for (const leg of claim.legs) {
        if (leg.skipped || leg.completed) continue;
        if (leg === failedLeg) {
          const pid = (err && err.paymentId) || leg.resumePaymentId || null;
          const ptx = (err && err.txid) || leg.resumeTxid || null;
          if (pid) {
            await tx.query(
              'UPDATE payouts SET pi_payment_id = $2, txid = $3 WHERE id = $1 AND status = $4',
              [leg.payoutId, pid, ptx, 'processing']
            );
          } else {
            await tx.query(
              "UPDATE payouts SET status = 'failed', idempotency_key = idempotency_key || ':stale-failed:' || id::text WHERE id = $1 AND status = 'processing'",
              [leg.payoutId]
            );
          }
        } else {
          const p = paid[leg.kind];
          if (p && p.paymentId) {
            // This leg paid before the failure: keep its row
            // 'processing' with the Pi ids (the retry resumes it).
            await tx.query(
              'UPDATE payouts SET pi_payment_id = $2, txid = $3 WHERE id = $1 AND status = $4',
              [leg.payoutId, p.paymentId, p.txid || null, 'processing']
            );
          } else {
            // Never attempted (the failure came first): free the key so
            // the retry claims it fresh.
            await tx.query(
              "UPDATE payouts SET status = 'failed', idempotency_key = idempotency_key || ':stale-failed:' || id::text WHERE id = $1 AND status = 'processing'",
              [leg.payoutId]
            );
          }
        }
      }
    });
    const pid = (err && err.paymentId) || failedLeg.resumePaymentId || null;
    const ptx = (err && err.txid) || failedLeg.resumeTxid || null;
    return { outcome: 'failed', reason: (err && err.message) || 'pi_payment_failed', paymentId: pid, txid: ptx, leg: failedLeg.kind };
  }

  // Step 3 — finalize: both payout rows -> 'completed' + the dispute
  // decision + ONE transition + audit + escrow events, all in ONE
  // transaction.
  const buyerPaid = paid['partial_buyer'];
  const sellerPaid = paid['partial_seller'] || null;
  const result = atomicResult({ order: claim.order, buyerLeg: claim.buyerLeg, sellerLeg: claim.sellerLeg, buyerPaid: buyerPaid, sellerPaid: sellerPaid, disputeId: claim.dispute ? String(claim.dispute.id) : (disputeId || null), attemptId: claim.attemptId, isTest: isTest });
  try {
    const decidedAt = await db.withTx(async (tx) => {
      for (const leg of claim.legs) {
        if (leg.skipped || leg.completed) continue;
        const p = paid[leg.kind];
        const updated = await tx.query(
          'UPDATE payouts SET status = $1, pi_payment_id = $2, txid = $3, result = $4::jsonb WHERE id = $5 AND status = $6 RETURNING id',
          ['completed', p.paymentId, p.txid || null, JSON.stringify(result), leg.payoutId, 'processing']
        );
        if (!updated.length) throw new Error('payout_already_finalized');
      }
      let decidedAt = null;
      if (claim.dispute) {
        const updated = await tx.queryOne(
          'UPDATE disputes SET status = $1, decision = $2, decision_release_pi = $3, decision_refund_pi = $4, decided_by_uid = $5, decided_at = now() ' +
          'WHERE id = $6 AND status = $7 RETURNING decided_at',
          ['decided', 'partial', claim.sellerLeg, claim.buyerLeg, actorUid, claim.dispute.id, 'open']);
        if (updated) {
          decidedAt = updated.decided_at;
          // PR #61 (F2): the decision and its audit row commit together.
          await lib.recordAdminAuditTx(tx, {
            actorUid: actorUid, action: 'dispute_decide', targetType: 'dispute',
            targetId: String(claim.dispute.id), decision: 'partial',
            detail: { releasePi: claim.sellerLeg, refundPi: claim.buyerLeg },
          });
        } else {
          // Lost a race with another decide: proceed only when the
          // recorded decision is THIS split, else roll everything back.
          const again = await tx.queryOne('SELECT status, decision, decision_release_pi, decision_refund_pi FROM disputes WHERE id = $1', [claim.dispute.id]);
          if (!(again && again.status === 'decided' && again.decision === 'partial' &&
              Math.abs(Number(again.decision_release_pi || 0) - claim.sellerLeg) <= 0.001 &&
              Math.abs(Number(again.decision_refund_pi || 0) - claim.buyerLeg) <= 0.001)) {
            throw new Error('already_decided');
          }
        }
      }
      await db.transitionOrder(tx, {
        orderId: claim.order.id,
        toStatus: 'resolved_partial',
        actorUid: actorUid,
        actorRole: actorRole,
        detail: { payoutIds: claim.legs.filter((l) => !l.skipped && !l.completed).map((l) => l.payoutId), paymentIds: [buyerPaid && buyerPaid.paymentId, sellerPaid && sellerPaid.paymentId].filter(Boolean) },
      });
      for (const leg of claim.legs) {
        if (leg.skipped || leg.completed) continue;
        await tx.query(
          'INSERT INTO escrow_events (order_id, event_type, amount_pi, actor_uid, actor_role, network) VALUES ($1, $2, $3, $4, $5, $6)',
          [claim.order.id, 'partial', leg.amount, actorUid, actorRole, network]
        );
      }
      return decidedAt;
    });
    if (decidedAt) result.decidedAt = new Date(decidedAt).toISOString();
    return { outcome: 'released', paymentId: (buyerPaid && buyerPaid.paymentId) || (sellerPaid && sellerPaid.paymentId) || null, txid: (buyerPaid && buyerPaid.txid) || (sellerPaid && sellerPaid.txid) || null, result: result };
  } catch (finalErr) {
    // The money moved at Pi but the DB finalize failed: record the Pi ids
    // on the rows (status stays 'processing') so the next run's stale-row
    // path resolves the SAME payment via Pi instead of paying twice.
    try {
      await db.withTx(async (tx) => {
        for (const leg of claim.legs) {
          if (leg.skipped || leg.completed) continue;
          const p = paid[leg.kind];
          await tx.query(
            'UPDATE payouts SET pi_payment_id = $1, txid = $2, result = $3::jsonb WHERE id = $4 AND status = $5',
            [p.paymentId, p.txid || null, JSON.stringify(result), leg.payoutId, 'processing']
          );
        }
      });
    } catch (_) { /* the row may already be finalized; ignore */ }
    return {
      outcome: 'failed',
      reason: 'finalize_failed: ' + ((finalErr && finalErr.message) || 'unknown'),
      paymentId: (buyerPaid && buyerPaid.paymentId) || null,
      txid: (buyerPaid && buyerPaid.txid) || null,
    };
  }
}

// --- the 5-day sweep's release (the cron's shape) ------------------------------
// Whole-order, single seller, only from 'delivered' after the window, no
// open dispute. Kept so api/cron/auto-release.js (and the test suite) keep
// calling releaseOrderFromDb({ orderId, pay? }).
async function releaseOrderFromDb(opts) {
  const r = await executeDbPayout({
    orderId: opts.orderId,
    kind: 'release',
    toStatus: 'released',
    actorUid: 'cron',
    actorRole: 'cron',
    requireStatus: 'delivered',
    requireReleaseAt: true,
    requireNoOpenDispute: true,
    pay: opts.pay,
  });
  // The sweep's vocabulary: a completed payout for this order is
  // 'already_released' (the test accepts it or 'not_delivered').
  if (r.outcome === 'skipped' && r.reason === 'already_paid') {
    return { outcome: 'skipped', reason: 'already_released', paymentId: r.paymentId, txid: r.txid };
  }
  return r;
}


// ============================================================================
// PR #41 (D3-12/B2-03): paid-without-order recovery.
// ============================================================================
// A Pi payment completed (money taken) but no server order row exists:
// either the order write failed after Pi completed (502
// db_order_create_failed), or the listing was sold to another buyer in
// the same instant (409 listing_sold — the boundary PR #40 left open).
// The recovery below finds such a payment and heals it: create the
// order, or refund when the listing is gone. The paid_without_order
// ledger (migration 005) makes every case visible and retryable.
//
// Ledger helpers are best-effort: the table may not exist yet (the
// migration is applied separately in the Neon SQL editor), so every
// write is try/catch and a missing table never breaks the request —
// the recovery still runs, it just is not logged.
async function ledgerUpsert(paymentId, patch) {
  if (!lib.dbEnabled()) return;
  try {
    const vals = [paymentId, patch.payer_uid || null, patch.amount_pi != null ? Number(patch.amount_pi) : 0, patch.reason || 'db_order_create_failed', patch.status || 'pending'];
    const sets = ['payer_uid = $2', 'amount_pi = $3', 'reason = $4', 'status = $5', 'attempts = paid_without_order.attempts + 1'];
    let n = 6;
    if (patch.server_order_id !== undefined) { sets.push('server_order_id = $' + n); vals.push(patch.server_order_id); n += 1; }
    if (patch.last_error !== undefined) { sets.push('last_error = $' + n); vals.push(patch.last_error); n += 1; }
    await db.query(
      'INSERT INTO paid_without_order (pi_payment_id, payer_uid, amount_pi, reason, status) VALUES ($1, $2, $3, $4, $5) ' +
      'ON CONFLICT (pi_payment_id) DO UPDATE SET ' + sets.join(', '),
      vals
    );
  } catch (_) { /* ledger unavailable — ignore */ }
}
async function ledgerGet(paymentId) {
  if (!lib.dbEnabled()) return null;
  try {
    return await db.queryOne('SELECT pi_payment_id, payer_uid, amount_pi, reason, status, server_order_id, attempts, last_error FROM paid_without_order WHERE pi_payment_id = $1', [paymentId]);
  } catch (_) { return null; }
}

// Refund an existing refund shell order (or one just created by
// refundForSoldListing). Whole paid amount back to the buyer.
// Returns { recovered: 'refunded', serverOrderId, refundPaymentId } or
// { recovered: 'failed', reason: 'refund_failed', serverOrderId }.
// The payout is fail-closed (B2-02): on failure the payouts row stays
// 'processing' with the Pi ids, so the next retry/cron resolves the
// SAME payment instead of paying twice.
// PR #59: reason is 'listing_sold' by default; a demo-listing refund
// passes 'demo_not_for_sale' so the ledger and the caller's 409 carry
// the real cause instead of mislabelling it as a sold listing.
async function refundShellOrder(paymentId, buyerUid, serverOrderId, amount, pay, reason) {
  const _reason = (reason === 'demo_not_for_sale') ? 'demo_not_for_sale' : 'listing_sold';
  const _memo = (_reason === 'demo_not_for_sale') ? 'Jiro refund — demo listing not for sale' : 'Jiro refund — listing sold';
  const out = await executeDbPayout({
    serverOrderId: serverOrderId, kind: 'refund', amount: amount,
    recipientUid: buyerUid, memo: _memo,
    toStatus: 'cancelled', actorUid: buyerUid, actorRole: 'buyer',
    pay: pay || undefined,
  });
  if (out && out.outcome === 'released') {
    await ledgerUpsert(paymentId, { payer_uid: buyerUid, amount_pi: amount, reason: _reason, status: 'refunded', server_order_id: serverOrderId });
    return { recovered: 'refunded', serverOrderId: serverOrderId, refundPaymentId: out.paymentId || null, reason: _reason };
  }
  await ledgerUpsert(paymentId, { payer_uid: buyerUid, amount_pi: amount, reason: _reason, status: 'refund_failed', server_order_id: serverOrderId, last_error: String((out && (out.reason || out.outcome)) || 'refund payout failed') });
  return { recovered: 'failed', reason: 'refund_failed', serverOrderId: serverOrderId };
}

// Build the refund shell for a sold listing, then refund it.
async function refundForSoldListing(paymentId, buyerUid, order, amount, pay) {
  await ledgerUpsert(paymentId, { payer_uid: buyerUid, amount_pi: amount, reason: 'listing_sold', status: 'pending', last_error: 'listing sold between approve and complete' });
  let shell = null;
  try {
    shell = await lib.dbCreateRefundOrderRecord(paymentId, buyerUid, order, amount, lib.newServerOrderId());
  } catch (e) {
    await ledgerUpsert(paymentId, { payer_uid: buyerUid, amount_pi: amount, reason: 'listing_sold', status: 'refund_failed', last_error: 'refund shell failed: ' + String((e && e.message) || e) });
    return { recovered: 'failed', reason: 'refund_failed' };
  }
  if (!shell) {
    await ledgerUpsert(paymentId, { payer_uid: buyerUid, amount_pi: amount, reason: 'listing_sold', status: 'refund_failed', last_error: 'refund shell failed: no seller/listing in payload' });
    return { recovered: 'failed', reason: 'refund_failed' };
  }
  return refundShellOrder(paymentId, buyerUid, shell.serverOrderId, amount, pay);
}
// PR #59: the demo parallel of refundForSoldListing — money already
// moved at Pi for a listing that can never be sold, so refund the whole
// paid amount via a refund shell, labelled demo_not_for_sale.
async function refundForDemoListing(paymentId, buyerUid, order, amount, pay) {
  await ledgerUpsert(paymentId, { payer_uid: buyerUid, amount_pi: amount, reason: 'demo_not_for_sale', status: 'pending', last_error: 'demo listing cannot be bought' });
  let shell = null;
  try {
    shell = await lib.dbCreateRefundOrderRecord(paymentId, buyerUid, order, amount, lib.newServerOrderId());
  } catch (e) {
    await ledgerUpsert(paymentId, { payer_uid: buyerUid, amount_pi: amount, reason: 'demo_not_for_sale', status: 'refund_failed', last_error: 'refund shell failed: ' + String((e && e.message) || e) });
    return { recovered: 'failed', reason: 'refund_failed' };
  }
  if (!shell) {
    await ledgerUpsert(paymentId, { payer_uid: buyerUid, amount_pi: amount, reason: 'demo_not_for_sale', status: 'refund_failed', last_error: 'refund shell failed: no seller/listing in payload' });
    return { recovered: 'failed', reason: 'refund_failed' };
  }
  return refundShellOrder(paymentId, buyerUid, shell.serverOrderId, amount, pay, 'demo_not_for_sale');
}

// recoverPaidWithoutOrder({ paymentId, buyerUid, apiKey, pay? }):
//   - payments row missing -> { recovered: 'payment_not_found' };
//     payer mismatch -> { recovered: 'payment_not_mine' }.
//   - an orders row already exists -> { recovered: 'already',
//     serverOrderId } (NO Pi call — the common case is cheap).
//     EXCEPTION: an escrow_paid shell with a listing_sold ledger row
//     still pending/refund_failed is a half-finished refund — continue
//     to the refund attempt instead of returning 'already'.
//   - else prove Pi completion: a completed record proves it; otherwise
//     piGetPayment — completed -> storeCompletedRecord (heals W1, the
//     completed record that never landed); anything else ->
//     { recovered: 'payment_not_completed' } (no-op).
//   - order payload from the payments row's order_payload (approve-time
//     truth); none -> ledger + { recovered: 'no_order_payload' }.
//   - boost payload -> { recovered: 'no_order' } (no order by design).
//   - dbCreateOrderRecord (fresh minted serverOrderId) -> success:
//     storeOrderRecord + recordSellerSale (mirror the normal flow),
//     ledger order_created, return { recovered: 'order_created',
//     serverOrderId }. Throws 'listing_sold' -> refund path. Returns
//     null / other throw -> ledger + { recovered: 'failed' }.
// Recovery uses the paid amount + approved payload as authority, not
// the current listing price — the money already moved at the signed
// price, so price/cap checks are bypassed here by design.
// Never throws for expected outcomes; throws only on unexpected DB errors.
async function recoverPaidWithoutOrder(opts) {
  const paymentId = String((opts && opts.paymentId) || '');
  const buyerUid = String((opts && opts.buyerUid) || '');
  const apiKey = (opts && opts.apiKey) || null;
  const pay = (opts && opts.pay) || null;
  if (!paymentId || !buyerUid) return { recovered: 'failed', reason: 'bad_request' };
  if (!lib.dbEnabled()) return { recovered: 'failed', reason: 'db_disabled' };

  const payRow = await lib.dbGetPaymentRow(paymentId);
  if (!payRow) return { recovered: 'payment_not_found' };
  if (String(payRow.payer_uid || '') !== buyerUid) return { recovered: 'payment_not_mine' };
  const amount = Number(payRow.amount_pi) || 0;

  const existing = await lib.dbOrderRecord(paymentId);
  if (existing && existing.serverOrderId) {
    const led = await ledgerGet(paymentId);
    const resumeRefund = led && (led.reason === 'listing_sold' || led.reason === 'demo_not_for_sale') && (led.status === 'pending' || led.status === 'refund_failed');
    if (!resumeRefund) return { recovered: 'already', serverOrderId: existing.serverOrderId };
    return refundShellOrder(paymentId, buyerUid, existing.serverOrderId, amount, pay, led.reason);
  }

  let completed = null;
  try { completed = await lib.getCompletedRecord(paymentId); } catch (_) { completed = null; }
  if (!completed) {
    const piPay = apiKey ? await lib.piGetPayment(apiKey, paymentId) : null;
    if (!piPay || !piPay.status || !piPay.status.developer_completed) {
      return { recovered: 'payment_not_completed' };
    }
    if (String(piPay.user_uid || '') !== buyerUid) return { recovered: 'payment_not_mine' };
    if (Math.abs(Number(piPay.amount) - amount) > 0.001) {
      return { recovered: 'failed', reason: 'payment_amount_mismatch' };
    }
    let storedOk = false;
    try { storedOk = await lib.storeCompletedRecord(paymentId, lib.verifiedView(piPay)); } catch (_) { storedOk = false; }
    if (!storedOk) {
      await ledgerUpsert(paymentId, { payer_uid: buyerUid, amount_pi: amount, reason: 'completed_record_failed', status: 'pending', last_error: 'storeCompletedRecord failed' });
      return { recovered: 'failed', reason: 'db_completed_record_failed' };
    }
  }

  let order = null;
  if (payRow.order_payload) {
    try { order = (typeof payRow.order_payload === 'string') ? JSON.parse(payRow.order_payload) : payRow.order_payload; } catch (_) { order = null; }
  }
  if (!order || typeof order !== 'object') {
    await ledgerUpsert(paymentId, { payer_uid: buyerUid, amount_pi: amount, reason: 'no_order_payload', status: 'pending', last_error: 'payments row has no order_payload' });
    return { recovered: 'no_order_payload' };
  }
  if (order.boost === true) {
    await ledgerUpsert(paymentId, { payer_uid: buyerUid, amount_pi: amount, reason: 'db_order_create_failed', status: 'no_action', last_error: 'boost payment: no order by design' });
    return { recovered: 'no_order' };
  }

  const serverOrderId = lib.newServerOrderId();
  let created = null;
  try {
    created = await lib.dbCreateOrderRecord(paymentId, buyerUid, order, amount, serverOrderId);
  } catch (e) {
    if (e && e.message === 'listing_sold') {
      return refundForSoldListing(paymentId, buyerUid, order, amount, pay);
    }
    // PR #59: a demo listing reached the order write (approve-time
    // verify was bypassed) — refund it the same way, labelled demo.
    if (e && e.message === 'demo_not_for_sale') {
      return refundForDemoListing(paymentId, buyerUid, order, amount, pay);
    }
    await ledgerUpsert(paymentId, { payer_uid: buyerUid, amount_pi: amount, reason: 'db_order_create_failed', status: 'pending', last_error: String((e && e.message) || e) });
    return { recovered: 'failed', reason: 'db_order_create_failed' };
  }
  if (!created) {
    await ledgerUpsert(paymentId, { payer_uid: buyerUid, amount_pi: amount, reason: 'db_order_create_failed', status: 'pending', last_error: 'dbCreateOrderRecord returned null' });
    return { recovered: 'failed', reason: 'db_order_create_failed' };
  }
  const finalId = created.serverOrderId || serverOrderId;
  try { await lib.storeOrderRecord(paymentId, Object.assign({}, lib.orderRecordFrom(paymentId, buyerUid, order, amount), { status: 'completed', serverOrderId: finalId, completedAt: Date.now() })); } catch (_) {}
  try { await lib.recordSellerSale(paymentId, order); } catch (_) {}
  await ledgerUpsert(paymentId, { payer_uid: buyerUid, amount_pi: amount, reason: 'db_order_create_failed', status: 'order_created', server_order_id: finalId });
  return { recovered: 'order_created', serverOrderId: finalId };
}

// Cron sweep (Layer 4) for api/cron/auto-release.js: finds completed Pi
// payments with no server order (payments status='completed' with no
// orders row, plus ledger rows still pending/refund_failed) and runs
// recoverPaidWithoutOrder on each. Bounded: maxRows items (default 3),
// stops when the remaining time budget gets tight; each item is
// try/catch — one bad payment never aborts the sweep. Skipped entirely
// when there is no PI_API_KEY (the sweep cannot prove Pi completion
// without it). W1 cases (completed at Pi, record never stored —
// payments row still 'approved') are NOT swept: proving them needs a
// Pi call per approved payment, and they heal on retry/replay instead.
async function sweepPaidWithoutOrder(opts) {
  const maxRows = (opts && opts.maxRows) || 3;
  const apiKey = (opts && opts.apiKey) || process.env.PI_API_KEY || null;
  const pay = (opts && opts.pay) || null;
  const budgetMs = (opts && opts.budgetMs) || TIME_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  const out = { checked: 0, order_created: 0, refunded: 0, already: 0, failed: 0, skipped: 0 };
  if (!lib.dbEnabled() || !apiKey) return Object.assign(out, { skipped: 1, reason: !apiKey ? 'no_api_key' : 'db_disabled' });
  let rows = [];
  try {
    rows = await db.query(
      "SELECT p.pi_payment_id AS payment_id, p.payer_uid AS payer_uid FROM payments p " +
      "WHERE p.status = 'completed' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.pi_payment_id = p.pi_payment_id) " +
      "UNION SELECT pi_payment_id AS payment_id, payer_uid FROM paid_without_order WHERE status IN ('pending', 'refund_failed') " +
      "ORDER BY payment_id LIMIT $1",
      [maxRows]
    );
  } catch (_) {
    try {
      rows = await db.query(
        "SELECT p.pi_payment_id AS payment_id, p.payer_uid AS payer_uid FROM payments p " +
        "WHERE p.status = 'completed' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.pi_payment_id = p.pi_payment_id) " +
        "ORDER BY p.created_at LIMIT $1",
        [maxRows]
      );
    } catch (_) { return Object.assign(out, { skipped: 1, reason: 'db_error' }); }
  }
  for (const r of rows) {
    if (Date.now() > deadline - 1500) { out.skipped += 1; break; }
    out.checked += 1;
    try {
      const rec = await recoverPaidWithoutOrder({ paymentId: r.payment_id, buyerUid: r.payer_uid, apiKey, pay });
      if (rec.recovered === 'order_created') out.order_created += 1;
      else if (rec.recovered === 'refunded') out.refunded += 1;
      else if (rec.recovered === 'already' || rec.recovered === 'no_order') out.already += 1;
      else out.failed += 1;
    } catch (_) { out.failed += 1; }
  }
  return out;
}

// PR #46 (DB3-15): sweeper for stale 'processing' payout rows. A
// processing row with NO Pi ids older than STALE_PROCESSING_MINUTES
// is an orphaned attempt (the invocation died before/during the Pi
// call — a live invocation lasts at most ~10s). The stale-row path
// clears it after 10 min (STALE_PROCESSING_MINUTES): it is marked
// failed and its idempotency key freed (same ':stale-failed:' rename
// as the claim path), so the ledger stops counting it and a retry can
// proceed. Rows WITH Pi ids are never touched here — they may have
// completed at Pi and are resolved by the claim's resume path.
// Returns { checked, swept, ids, payments } — the ids surface as
// payout_needs_review for support.
async function sweepStalePayouts(opts) {
  const maxRows = (opts && opts.maxRows) || 10;
  const budgetMs = (opts && opts.budgetMs) || TIME_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  const out = { checked: 0, swept: 0, ids: [], payments: [] };
  if (!lib.dbEnabled()) return Object.assign(out, { skipped: 1, reason: 'db_disabled' });
  const cutoff = new Date(Date.now() - STALE_PROCESSING_MINUTES * 60 * 1000).toISOString();
  let rows = [];
  try {
    rows = await db.query(
      "SELECT id, orig_payment_id FROM payouts WHERE status = 'processing' AND pi_payment_id IS NULL AND txid IS NULL AND created_at < $1 ORDER BY created_at ASC LIMIT $2",
      [cutoff, maxRows]
    );
  } catch (_) {
    return Object.assign(out, { skipped: 1, reason: 'db_error' });
  }
  for (const r of rows) {
    if (Date.now() > deadline - 500) { out.skipped = (out.skipped || 0) + 1; break; }
    out.checked += 1;
    try {
      const done = await db.query(
        "UPDATE payouts SET status = 'failed', idempotency_key = idempotency_key || ':stale-failed:' || id::text WHERE id = $1 AND status = 'processing' AND pi_payment_id IS NULL AND txid IS NULL RETURNING id",
        [r.id]
      );
      if (done && done.length) {
        out.swept += 1;
        out.ids.push(String(r.id));
        if (r.orig_payment_id) out.payments.push(String(r.orig_payment_id));
      }
    } catch (_) {
      out.failed = (out.failed || 0) + 1;
    }
  }
  return out;
}

// PR #48 (DB3-02): sweeper for overdue open disputes. The 72h deadline
// was display-only: an undecided dispute froze escrow forever and nobody
// noticed, because nothing on the server ever recorded that the deadline
// had passed. The decided policy is ESCALATION to the admin — never an
// auto-decision (no auto-release, no auto-refund, no AI-final call).
// This sweep marks open disputes past deadline_at as escalated
// (escalated_at, migration 009) and logs one admin_audit row per dispute
// (actor 'system', action 'dispute_escalated_overdue', best-effort).
// Idempotent: the SELECT takes only escalated_at IS NULL rows and the
// UPDATE re-checks the same guard, so two runs never log the same
// dispute twice. A missing escalated_at column (migration not applied
// yet) degrades to { skipped: 1, reason: 'db_error' } — the cron never
// fails because of it. Returns { checked, escalated, ids, orderIds }.
async function sweepOverdueDisputes(opts) {
  const maxRows = (opts && opts.maxRows) || 10;
  const budgetMs = (opts && opts.budgetMs) || TIME_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  const out = { checked: 0, escalated: 0, ids: [], orderIds: [] };
  if (!lib.dbEnabled()) return Object.assign(out, { skipped: 1, reason: 'db_disabled' });
  let rows = [];
  try {
    rows = await db.query(
      "SELECT id, order_id, deadline_at FROM disputes WHERE status = 'open' AND deadline_at < now() AND escalated_at IS NULL ORDER BY deadline_at ASC LIMIT $1",
      [maxRows]
    );
  } catch (_) {
    return Object.assign(out, { skipped: 1, reason: 'db_error' });
  }
  for (const r of rows) {
    if (Date.now() > deadline - 500) { out.skipped = (out.skipped || 0) + 1; break; }
    out.checked += 1;
    try {
      // PR #61 (F2) — DELIBERATE EXCEPTION to the transactional rule:
      // the escalation stamp is the PRIMARY outcome (it makes the
      // overdue dispute visible to the admin); the audit row is
      // secondary. PR #48 requires the stamp to land even when the
      // audit table is missing — a broken audit table must not hide
      // overdue disputes. So the stamp commits on its own, and the
      // audit write is best-effort BUT LOUD: a failed write is logged
      // and counted in out.failed, so the gap is visible, never silent.
      // (Admin decisions — review, decide, verify, seed — are different:
      // there the record IS the accountability, so those stay fail-closed.)
      const done = await db.query(
        "UPDATE disputes SET escalated_at = now(), updated_at = now() WHERE id = $1 AND status = 'open' AND escalated_at IS NULL RETURNING id",
        [r.id]
      );
      if (done && done.length) {
        out.escalated += 1;
        out.ids.push(String(r.id));
        if (r.order_id) out.orderIds.push(String(r.order_id));
        const auditOk = await lib.recordAdminAudit({
          actorUid: 'system', action: 'dispute_escalated_overdue', targetType: 'dispute',
          targetId: String(r.id), decision: null,
          detail: { orderId: String(r.order_id || ''), deadlineAt: r.deadline_at ? new Date(r.deadline_at).toISOString() : null },
        });
        if (!auditOk) {
          out.failed = (out.failed || 0) + 1;
          try { console.error('[audit] dispute_escalated_overdue audit write failed for dispute ' + String(r.id)); } catch (_) {}
        }
      }
    } catch (_) {
      out.failed = (out.failed || 0) + 1;
    }
  }
  return out;
}

// PR #68: 30-day purge of verification documents + dispute evidence.
// The verification consent (xVerifyConsent, all 10 languages) promises
// the identity documents "are deleted 30 days after the decision", and
// dispute evidence carries the same promise — but no automated purge
// existed yet. This sweep deletes the Vercel Blob objects and marks the
// rows; the decision records themselves are NEVER touched.
//
// What is purged (fail-closed — a row is purged only when ALL of these
// hold):
//   verifications — status approved/rejected, decided_at NOT NULL and
//     30+ days ago, purged_at IS NULL. The three Blob refs are deleted
//     first; only when every delete succeeds are the refs NULLed and
//     purged_at stamped. A row with a non-Blob ref is SKIPPED (left for
//     a human): the purge only ever deletes Blob objects.
//   dispute_evidence — its dispute is status 'decided', decided_at NOT
//     NULL and 30+ days ago, purged_at IS NULL, and storage_ref is a
//     Blob URL. kind 'text' rows (the text IS the evidence) are
//     SKIPPED: there is no Blob object to delete and the row itself is
//     the record.
//   PR #74 (V8-A2, migration 017): verifications STILL pending 30+
//     days after submitted_at — their Blob documents are deleted and
//     the ROW itself is deleted (no decision to preserve; the user can
//     re-submit). And legacy base64 dispute_evidence (storage_ref a
//     data: URL) on a decided 30+ day dispute — the bytes live in the
//     DB, so the ref is wiped to '' (tombstone) and purged_at stamped.
//     Both counts land in purge_runs (verifications_pending_purged,
//     evidence_base64_purged) and in the returned out object.
//   Rows with a final decision but a MISSING decided_at are counted as
//     skipped and never purged: no clock start, no purge.
// Runs at most once per UTC day, guarded by purge_runs (migration 016):
// a finished row for today means "already ran"; a crashed run (row
// with finished_at NULL) is resumed, and purged_at IS NULL on the
// SELECTs makes the whole sweep idempotent. Every purged item gets one
// admin_audit row (actor 'system'), so the owner sees it in the admin
// activity log; the purge_runs row carries the counts. A missing
// migration degrades to { skipped: 1, reason: 'migration_pending' } —
// the cron never fails because of this step. The Blob delete is
// injectable (opts.delBlob) so tests run with a stub; the real deleter
// is @vercel/blob del() with BLOB_READ_WRITE_TOKEN (same store/token
// as the verification + dispute uploads). Returns { ran, runDate,
// verifications: {checked, purged, skipped}, evidence: {checked,
// purged, skipped}, verificationsPending: {checked, purged, skipped},
// evidenceBase64: {checked, purged, skipped}, blobFailures,
// auditFailures }.
const PURGE_RETENTION_DAYS = 30;
const PURGE_MAX_ROWS = 20;

function isBlobHostUrl(ref) {
  if (typeof ref !== 'string' || !ref || ref.length > 2000) return false;
  let u;
  try { u = new URL(ref); } catch (_) { return false; }
  if (u.protocol !== 'https:') return false;
  return u.hostname.endsWith('.blob.vercel-storage.com');
}

async function defaultDelBlob(url) {
  const token = process.env.BLOB_READ_WRITE_TOKEN || '';
  if (!token) throw new Error('blob_not_configured');
  // eslint-disable-next-line global-require
  const { del } = require('@vercel/blob');
  await del(url, { token });
}

async function sweepPurgeExpiredEvidence(opts) {
  const maxRows = (opts && opts.maxRows) || PURGE_MAX_ROWS;
  const budgetMs = (opts && opts.budgetMs) || TIME_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  const delBlob = (opts && opts.delBlob) || defaultDelBlob;
  const now = (opts && opts.now) || new Date();
  const runDate = now.toISOString().slice(0, 10); // UTC date
  const out = {
    ran: false, skipped: 0, runDate,
    verifications: { checked: 0, purged: 0, skipped: 0 },
    evidence: { checked: 0, purged: 0, skipped: 0 },
    // PR #74 (V8-A2): pending verifications + legacy base64 evidence.
    verificationsPending: { checked: 0, purged: 0, skipped: 0 },
    evidenceBase64: { checked: 0, purged: 0, skipped: 0 },
    blobFailures: 0, auditFailures: 0,
  };
  if (!lib.dbEnabled()) return Object.assign(out, { skipped: 1, reason: 'db_disabled' });
  // Migration 016 present? Probe the table + both columns; a missing
  // migration is the expected pre-publish state, not an error.
  // PR #74 (V8-A2): migration 017 adds the two new purge_runs
  // counters — when it is not applied yet the new sections are
  // skipped (the legacy sections still run) and the finish UPDATE
  // omits the new columns.
  let has017 = false;
  try {
    const probe = await db.query(
      "SELECT (SELECT to_regclass('public.purge_runs') IS NOT NULL) AS has_runs, " +
      "(SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'verifications' AND column_name = 'purged_at') AS has_verif, " +
      "(SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'dispute_evidence' AND column_name = 'purged_at') AS has_evidence, " +
      "(SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'purge_runs' AND column_name IN ('verifications_pending_purged', 'evidence_base64_purged')) AS has_017"
    );
    const p = (probe && probe[0]) || {};
    if (!p.has_runs || Number(p.has_verif) !== 1 || Number(p.has_evidence) !== 1) {
      return Object.assign(out, { skipped: 1, reason: 'migration_pending' });
    }
    has017 = Number(p.has_017) === 2;
  } catch (_) {
    return Object.assign(out, { skipped: 1, reason: 'db_error' });
  }
  // Daily guard: a finished row for today means this already ran.
  let runId = null;
  try {
    const existing = await db.queryOne(
      'SELECT id, finished_at FROM purge_runs WHERE run_date = $1::date',
      [runDate]
    );
    if (existing && existing.finished_at) {
      return Object.assign(out, { skipped: 1, reason: 'already' });
    }
    if (existing) {
      runId = existing.id;
    } else {
      const ins = await db.query(
        'INSERT INTO purge_runs (run_date) VALUES ($1::date) ON CONFLICT (run_date) DO NOTHING RETURNING id',
        [runDate]
      );
      if (ins && ins.length) {
        runId = ins[0].id;
      } else {
        const again = await db.queryOne(
          'SELECT id, finished_at FROM purge_runs WHERE run_date = $1::date',
          [runDate]
        );
        if (again && again.finished_at) return Object.assign(out, { skipped: 1, reason: 'already' });
        if (!again) return Object.assign(out, { skipped: 1, reason: 'db_error' });
        runId = again.id;
      }
    }
  } catch (_) {
    return Object.assign(out, { skipped: 1, reason: 'db_error' });
  }
  // No Blob token (and no injected deleter): nothing can be deleted —
  // skip without marking the run finished, so a later run retries once
  // the token is set. Tests pass a stub deleter and never hit this.
  if (!opts.delBlob && !process.env.BLOB_READ_WRITE_TOKEN) {
    return Object.assign(out, { skipped: 1, reason: 'blob_not_configured' });
  }
  const iso = (v) => (v ? new Date(v).toISOString() : null);
  const audit = async (fields) => {
    let ok = false;
    try { ok = await lib.recordAdminAudit(fields); } catch (_) { ok = false; }
    if (!ok) out.auditFailures += 1;
    return ok;
  };
  // Fail-closed counts: a final decision with NO decided_at can never
  // be purged (no clock start) — counted, never deleted.
  try {
    const vSkip = await db.queryOne(
      "SELECT count(*)::int AS n FROM verifications WHERE status IN ('approved','rejected') AND decided_at IS NULL AND purged_at IS NULL"
    );
    out.verifications.skipped += Number((vSkip && vSkip.n) || 0);
    const eSkip = await db.queryOne(
      "SELECT count(*)::int AS n FROM dispute_evidence de JOIN disputes d ON d.id = de.dispute_id " +
      "WHERE d.status = 'decided' AND d.decided_at IS NULL AND de.purged_at IS NULL"
    );
    out.evidence.skipped += Number((eSkip && eSkip.n) || 0);
  } catch (_) {
    return Object.assign(out, { skipped: 1, reason: 'db_error' });
  }
  let verifRows = [];
  let evRows = [];
  let pendingRows = [];
  try {
    verifRows = await db.query(
      "SELECT id, user_uid, id_photo_ref, selfie_ref, video_ref, status, decided_at FROM verifications " +
      "WHERE status IN ('approved','rejected') AND decided_at IS NOT NULL AND decided_at < (now() - interval '" + PURGE_RETENTION_DAYS + " days') " +
      'AND purged_at IS NULL ORDER BY decided_at ASC LIMIT $1',
      [maxRows]
    );
    evRows = await db.query(
      'SELECT de.id, de.dispute_id, de.kind, de.storage_ref, d.decided_at FROM dispute_evidence de ' +
      'JOIN disputes d ON d.id = de.dispute_id ' +
      "WHERE d.status = 'decided' AND d.decided_at IS NOT NULL AND d.decided_at < (now() - interval '" + PURGE_RETENTION_DAYS + " days') " +
      'AND de.purged_at IS NULL ORDER BY d.decided_at ASC LIMIT $1',
      [maxRows]
    );
    // PR #74 (V8-A2): pending verifications, 30+ days after
    // submission — fetched only with migration 017 applied.
    if (has017) {
      pendingRows = await db.query(
        "SELECT id, user_uid, id_photo_ref, selfie_ref, video_ref, submitted_at FROM verifications " +
        "WHERE status = 'pending' AND submitted_at < (now() - interval '" + PURGE_RETENTION_DAYS + " days') " +
        'AND purged_at IS NULL ORDER BY submitted_at ASC LIMIT $1',
        [maxRows]
      );
    }
  } catch (_) {
    return Object.assign(out, { skipped: 1, reason: 'db_error' });
  }
  // --- verifications -------------------------------------------------
  for (const r of verifRows) {
    if (Date.now() > deadline - 500) break;
    out.verifications.checked += 1;
    const refs = [r.id_photo_ref, r.selfie_ref, r.video_ref].filter((x) => x);
    if (refs.some((x) => !isBlobHostUrl(x))) {
      // A non-Blob ref is never deleted by this sweep — leave the row
      // for a human. (Post-PR #64 rows are always Blob URLs.)
      out.verifications.skipped += 1;
      continue;
    }
    let failed = false;
    for (const ref of refs) {
      try {
        await delBlob(ref);
      } catch (e) {
        failed = true;
        out.blobFailures += 1;
        try { console.error('[purge] blob delete failed for verification ' + String(r.id) + ': ' + String((e && e.message) || e)); } catch (_) {}
        break;
      }
    }
    if (failed) continue; // refs stay: the next daily run retries.
    try {
      const done = await db.query(
        'UPDATE verifications SET id_photo_ref = NULL, selfie_ref = NULL, video_ref = NULL, purged_at = now() ' +
        'WHERE id = $1 AND purged_at IS NULL RETURNING id',
        [r.id]
      );
      if (done && done.length) {
        out.verifications.purged += 1;
        await audit({
          actorUid: 'system', action: 'purge_verification_docs', targetType: 'verification',
          targetId: String(r.id), decision: String(r.status || ''),
          detail: { userUid: String(r.user_uid || ''), refs, decidedAt: iso(r.decided_at), purgedAt: new Date().toISOString() },
        });
      }
    } catch (_) {
      // Row-level failure (transient): the Blob objects are already
      // gone but the row is unmarked — the next daily run retries
      // (purged_at IS NULL) and the audit row is only written when
      // the UPDATE lands, so no false "purged" record is ever made.
    }
  }
  // --- pending verifications (PR #74, V8-A2) --------------------------
  // A verification that is STILL pending 30 days after submission is
  // deleted: its Blob documents are deleted first, then the ROW itself
  // is deleted — there is no decision to preserve, and a doc-less
  // pending row would sit in the admin queue forever. The user can
  // re-submit afterwards. A row with a non-Blob ref is skipped for a
  // human, like the decided rows above. Runs only with migration 017
  // applied (pendingRows is empty without it).
  for (const r of pendingRows) {
    if (Date.now() > deadline - 500) break;
    out.verificationsPending.checked += 1;
    const refs = [r.id_photo_ref, r.selfie_ref, r.video_ref].filter((x) => x);
    if (refs.some((x) => !isBlobHostUrl(x))) {
      out.verificationsPending.skipped += 1;
      continue;
    }
    let failed = false;
    for (const ref of refs) {
      try {
        await delBlob(ref);
      } catch (e) {
        failed = true;
        out.blobFailures += 1;
        try { console.error('[purge] blob delete failed for pending verification ' + String(r.id) + ': ' + String((e && e.message) || e)); } catch (_) {}
        break;
      }
    }
    if (failed) continue; // row stays: the next daily run retries.
    try {
      const done = await db.query(
        'DELETE FROM verifications WHERE id = $1 AND status = $2 AND purged_at IS NULL RETURNING id',
        [r.id, 'pending']
      );
      if (done && done.length) {
        out.verificationsPending.purged += 1;
        await audit({
          actorUid: 'system', action: 'purge_pending_verification', targetType: 'verification',
          targetId: String(r.id), decision: 'pending_expired',
          detail: { userUid: String(r.user_uid || ''), refs, submittedAt: iso(r.submitted_at), purgedAt: new Date().toISOString() },
        });
      }
    } catch (_) {
      // Row-level failure (transient): the Blob objects are already
      // gone but the row is unmarked — the next daily run retries.
    }
  }
  // --- dispute evidence ----------------------------------------------
  for (const r of evRows) {
    if (Date.now() > deadline - 500) break;
    if (has017 && typeof r.storage_ref === 'string' && r.storage_ref.indexOf('data:') === 0) {
      // PR #74 (V8-A2): legacy base64 evidence — the bytes live IN
      // the DB, so there is no Blob object to delete. Wipe the ref
      // (a tombstone: the row stays as the record that evidence was
      // submitted) and stamp purged_at, like the Blob rows. The bytes
      // themselves are never written to the audit log. 'text' rows
      // never reach here: their storage_ref is prose, not data:.
      out.evidenceBase64.checked += 1;
      try {
        const done = await db.query(
          "UPDATE dispute_evidence SET storage_ref = '', purged_at = now() WHERE id = $1 AND purged_at IS NULL RETURNING id",
          [r.id]
        );
        if (done && done.length) {
          out.evidenceBase64.purged += 1;
          await audit({
            actorUid: 'system', action: 'purge_dispute_evidence_base64', targetType: 'dispute_evidence',
            targetId: String(r.id), decision: null,
            detail: { disputeId: String(r.dispute_id || ''), kind: String(r.kind || ''), decidedAt: iso(r.decided_at), purgedAt: new Date().toISOString() },
          });
        }
      } catch (_) {
        // Row already purged by a concurrent run, or a transient
        // error: the purged_at guard makes a retry safe.
      }
      continue;
    }
    out.evidence.checked += 1;
    if (r.kind === 'text' || !isBlobHostUrl(r.storage_ref)) {
      // 'text' evidence lives in the row itself; legacy data: URLs
      // live in the DB, not in Blob — nothing to delete, row stays.
      out.evidence.skipped += 1;
      continue;
    }
    try {
      await delBlob(r.storage_ref);
    } catch (e) {
      out.blobFailures += 1;
      try { console.error('[purge] blob delete failed for dispute_evidence ' + String(r.id) + ': ' + String((e && e.message) || e)); } catch (_) {}
      continue;
    }
    try {
      const done = await db.query(
        "UPDATE dispute_evidence SET storage_ref = '', purged_at = now() WHERE id = $1 AND purged_at IS NULL RETURNING id",
        [r.id]
      );
      if (done && done.length) {
        out.evidence.purged += 1;
        await audit({
          actorUid: 'system', action: 'purge_dispute_evidence', targetType: 'dispute_evidence',
          targetId: String(r.id), decision: null,
          detail: { disputeId: String(r.dispute_id || ''), kind: String(r.kind || ''), ref: String(r.storage_ref || ''), decidedAt: iso(r.decided_at), purgedAt: new Date().toISOString() },
        });
      }
    } catch (_) {
      // Row already purged by a concurrent run, or a transient error:
      // the purged_at guard makes a retry safe; leave it for tomorrow.
    }
  }
  // Finish the run row (best-effort: a failed finish leaves
  // finished_at NULL and the next run resumes idempotently).
  // PR #74 (V8-A2): the two new counters are written only when
  // migration 017 applied — without it the columns do not exist.
  try {
    const finishSets = ['finished_at = now()', 'verifications_checked = $2', 'verifications_purged = $3',
      'verifications_skipped = $4', 'evidence_checked = $5', 'evidence_purged = $6', 'evidence_skipped = $7',
      'blob_failures = $8'];
    const finishParams = [runId, out.verifications.checked, out.verifications.purged, out.verifications.skipped,
      out.evidence.checked, out.evidence.purged, out.evidence.skipped, out.blobFailures];
    if (has017) {
      finishSets.push('verifications_pending_purged = $9', 'evidence_base64_purged = $10');
      finishParams.push(out.verificationsPending.purged, out.evidenceBase64.purged);
    }
    await db.query(
      'UPDATE purge_runs SET ' + finishSets.join(', ') + ' WHERE id = $1',
      finishParams
    );
  } catch (e) {
    out.error = 'finish_failed: ' + String((e && e.message) || e);
  }
  out.ran = true;
  return out;
}

// PR #57 (M-6): light daily health report — the audit found zero
// observability: a silent payout failure was only ever found by chance.
// The existing 15-min cron now ALSO computes one small report per day
// (first run after 06:00 UTC, guarded by the latest row's date) and
// stores it in daily_health_reports (migration 011). No Sentry, no
// external service, no new env vars in this PR (Sentry is deferred to
// before Mainnet, owner decision (ب)).
//
// The five classes, each a count + the oldest item (counts only — no
// PII, no amounts, no evidence):
//   stuckPayouts     — payouts in a non-terminal state (pending /
//     processing) older than 1h. A live attempt lasts seconds and the
//     stale sweep (above) clears no-Pi-id processing rows after 10 min,
//     so anything still pending/processing after an hour is stuck: an
//     orphaned attempt the sweep could not clear (it HAS Pi ids, so it
//     waits for claim/resume) or a pending row whose invocation died
//     before the Pi call.
//   paidWithoutOrder — paid_without_order rows still unresolved
//     (pending / refund_failed): money taken, no server order yet.
//   overdueDisputes  — open disputes past their 72h deadline_at.
//     The escalated sub-count reuses the PR #48 escalation state
//     (escalated_at IS NOT NULL); this report never escalates anything
//     itself, it only counts.
//   aiFailures24h    — ai_runs failed in the last 24h, broken down by
//     the fail code in summary.error (provider_error / provider_timeout
//     / provider_rate_limited / step_failed_max_attempts).
//   staleEscrow      — orders whose money should have moved but has
//     not: delivered with release_at past (the 5-day inspection window
//     expired, the cron should have released it) and escrow_paid with
//     ship_deadline_at past (the 14-day ship timeout expired, the seller
//     never shipped). dispute_open orders are frozen by design and are
//     NOT counted here.
// Query plan (all cheap, indexed counts — the cron's 10s budget is
// untouched in practice): payouts filters on idx_payouts_status;
// disputes on idx_disputes_status (status, deadline_at); orders on
// idx_orders_release / idx_orders_ship_dl; ai_runs and
// paid_without_order are small tables (one row per run / incident).
// computeDailyHealthReport takes an optional { now } Date used ONLY for
// the report date and generatedAt — every age/window comparison uses
// SQL now(), so the counts are stable under a simulated date in tests.
const HEALTH_REPORT_HOUR_UTC = 6;
// Env/API config presence for the daily health report (2026-12-20 audit):
// NAMES + booleans only — never values. Required vars only; optional
// ones with code fallbacks (ADMIN_PI_UIDS, DATABASE_URL_UNPOOLED, the
// AI_* tuning knobs) are deliberately excluded so `missing` means a
// real gap (e.g. APP_WALLET_SEED on Mainnet until the app wallet is
// resolved), not noise.
const REQUIRED_ENV_VARS = [
  'PI_API_KEY', 'APP_WALLET_SEED', 'APP_NETWORK', 'DATABASE_URL',
  'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'PRICE_SIGN_SECRET',
  'CRON_SECRET', 'AI_API_KEY', 'BLOB_READ_WRITE_TOKEN',
];
function envPresence() {
  const present = {};
  const missing = [];
  for (const name of REQUIRED_ENV_VARS) {
    present[name] = !!(process.env[name] && String(process.env[name]).trim());
    if (!present[name]) missing.push(name);
  }
  return { present, missing };
}
const HEALTH_STUCK_PAYOUT_AGE = "interval '1 hour'";
const HEALTH_AI_FAILURE_WINDOW = "interval '24 hours'";

async function computeDailyHealthReport(opts) {
  const now = (opts && opts.now) || new Date();
  const reportDate = now.toISOString().slice(0, 10); // UTC date
  const stuck = await db.queryOne(
    "SELECT count(*)::int AS n, min(created_at) AS oldest FROM payouts " +
    "WHERE status IN ('pending','processing') AND created_at < (now() - " + HEALTH_STUCK_PAYOUT_AGE + ")"
  );
  const pwo = await db.queryOne(
    "SELECT count(*)::int AS n, min(created_at) AS oldest FROM paid_without_order " +
    "WHERE status IN ('pending','refund_failed')"
  );
  const overdue = await db.queryOne(
    "SELECT count(*)::int AS n, " +
    "count(*) FILTER (WHERE escalated_at IS NOT NULL)::int AS escalated, " +
    "min(deadline_at) AS oldest_deadline FROM disputes " +
    "WHERE status = 'open' AND deadline_at < now()"
  );
  const aiRows = await db.query(
    "SELECT count(*)::int AS n, summary->>'error' AS err, min(created_at) AS oldest " +
    "FROM ai_runs WHERE status = 'failed' AND created_at >= (now() - " + HEALTH_AI_FAILURE_WINDOW + ") " +
    "GROUP BY summary->>'error'"
  );
  const staleDelivered = await db.queryOne(
    "SELECT count(*)::int AS n, min(release_at) AS oldest FROM orders " +
    "WHERE status = 'delivered' AND release_at IS NOT NULL AND release_at < now()"
  );
  const staleEscrowPaid = await db.queryOne(
    "SELECT count(*)::int AS n, min(ship_deadline_at) AS oldest FROM orders " +
    "WHERE status = 'escrow_paid' AND ship_deadline_at IS NOT NULL AND ship_deadline_at < now()"
  );
  // PR #61 (F2 + A2U daily cap): completed A2U payouts in the last
  // 24h — the same ledger the cap reads. totalPi is the sum the cap
  // compares against 10 Pi.
  const a2u = await db.queryOne(
    "SELECT count(*)::int AS n, COALESCE(SUM(amount_pi), 0) AS total, min(created_at) AS oldest FROM payouts " +
    "WHERE kind = 'a2u' AND status = 'completed' AND created_at >= (now() - interval '24 hours')"
  );
  const aiTotal = aiRows.reduce((s, r) => s + (Number(r.n) || 0), 0);
  const aiByError = {};
  let aiOldest = null;
  for (const r of aiRows) {
    aiByError[String(r.err || 'unknown')] = Number(r.n) || 0;
    if (r.oldest && (!aiOldest || new Date(r.oldest) < new Date(aiOldest))) aiOldest = r.oldest;
  }
  const iso = (v) => (v ? new Date(v).toISOString() : null);
  const staleCount = (Number(staleDelivered.n) || 0) + (Number(staleEscrowPaid.n) || 0);
  // PR #68: today's 30-day purge run, if it happened (the purge step
  // runs before this report in the same cron cycle, so the row is
  // already there when both run the same day). Defensive: a missing
  // purge_runs table (migration 016 unapplied) yields null, never a
  // failed report.
  let purgeToday = null;
  try {
    const pr = await db.queryOne(
      'SELECT finished_at, verifications_purged, evidence_purged, blob_failures FROM purge_runs WHERE run_date = $1::date',
      [reportDate]
    );
    if (pr) {
      purgeToday = {
        ran: !!pr.finished_at,
        finishedAt: iso(pr.finished_at),
        verificationsPurged: Number(pr.verifications_purged) || 0,
        evidencePurged: Number(pr.evidence_purged) || 0,
        blobFailures: Number(pr.blob_failures) || 0,
      };
    }
  } catch (_) {
    purgeToday = null;
  }
  return {
    reportDate,
    generatedAt: now.toISOString(),
    stuckPayouts: { count: Number(stuck.n) || 0, oldestAt: iso(stuck.oldest) },
    paidWithoutOrder: { count: Number(pwo.n) || 0, oldestAt: iso(pwo.oldest) },
    overdueDisputes: {
      count: Number(overdue.n) || 0,
      escalated: Number(overdue.escalated) || 0,
      oldestDeadlineAt: iso(overdue.oldest_deadline),
    },
    aiFailures24h: { count: aiTotal, byError: aiByError, oldestAt: iso(aiOldest) },
    a2uPayouts24h: { count: Number(a2u.n) || 0, totalPi: Number(a2u.total) || 0, oldestAt: iso(a2u.oldest) },
    staleEscrow: {
      count: staleCount,
      deliveredPastRelease: { count: Number(staleDelivered.n) || 0, oldestAt: iso(staleDelivered.oldest) },
      escrowPastShipDeadline: { count: Number(staleEscrowPaid.n) || 0, oldestAt: iso(staleEscrowPaid.oldest) },
    },
    purge: purgeToday,
    env: envPresence(),
  };
}

// Cron-facing wrapper: compute at most once per day. Runs only on the
// first cron run after 06:00 UTC (the overnight window settles first;
// 06:00 UTC is 08:00 EET, the owner's morning) and only when no report
// exists for today's UTC date. A second run the same day is a no-op
// (reason 'already'); a failed compute or a missing table degrades to
// { skipped: 1, reason: 'db_error' } — the cron never fails because of
// this step. The INSERT re-checks the date (ON CONFLICT DO NOTHING),
// so two cron invocations in the same minute cannot double-insert.
// Returns { computed, skipped, reportDate, reason?, payload? }.
async function maybeComputeDailyHealthReport(opts) {
  const budgetMs = (opts && opts.budgetMs) || TIME_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  const out = { computed: false, skipped: 0, reportDate: null };
  if (!lib.dbEnabled()) return Object.assign(out, { skipped: 1, reason: 'db_disabled' });
  const now = (opts && opts.now) || new Date();
  if (now.getUTCHours() < HEALTH_REPORT_HOUR_UTC) {
    return Object.assign(out, { skipped: 1, reason: 'before_06_utc' });
  }
  const reportDate = now.toISOString().slice(0, 10);
  out.reportDate = reportDate;
  let latest = null;
  try {
    latest = await db.queryOne(
      "SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date FROM daily_health_reports ORDER BY report_date DESC LIMIT 1"
    );
  } catch (_) {
    return Object.assign(out, { skipped: 1, reason: 'db_error' });
  }
  if (latest && latest.report_date === reportDate) {
    return Object.assign(out, { skipped: 1, reason: 'already' });
  }
  if (Date.now() > deadline - 500) {
    return Object.assign(out, { skipped: 1, reason: 'budget' });
  }
  let payload;
  try {
    payload = await computeDailyHealthReport({ now });
  } catch (_) {
    return Object.assign(out, { skipped: 1, reason: 'db_error' });
  }
  try {
    const done = await db.query(
      'INSERT INTO daily_health_reports (report_date, payload) VALUES ($1, $2::jsonb) ' +
      'ON CONFLICT (report_date) DO NOTHING RETURNING report_date',
      [reportDate, JSON.stringify(payload)]
    );
    if (!done || !done.length) return Object.assign(out, { skipped: 1, reason: 'already' });
  } catch (_) {
    return Object.assign(out, { skipped: 1, reason: 'db_error' });
  }
  return { computed: true, skipped: 0, reportDate, payload };
}

module.exports = {
  executeDbPayout,
  executeAtomicPartial,
  recoverPaidWithoutOrder,
  sweepPaidWithoutOrder,
  sweepStalePayouts,
  sweepOverdueDisputes,
  sweepPurgeExpiredEvidence,
  computeDailyHealthReport,
  envPresence,
  maybeComputeDailyHealthReport,
  ledgerUpsert,
  ledgerGet,
  releaseOrderFromDb,
  selectDueOrders,
  payViaPi,
  BATCH_LIMIT,
  TIME_BUDGET_MS,
  STALE_PROCESSING_MINUTES,
};
