// Jiro — App-to-User payout: escrow release / refund (Vercel Serverless Function)
// POST /api/payments/release
//   { "orderId": "...", "serverOrderId": "...", "listingId": "...",
//     "kind": "release"|"refund"|"partial"|"a2u"|"insurance",
//     "amount": <Pi>, "memo": "...",
//     "origPaymentId": "<original buyer U2A payment id>",
//     "uid": "<a2u recipient Pi uid — admin only>" }
//   + Authorization: Bearer <Pi accessToken of the admin, or of the buyer>
//
// This is the fix for review 2026-11-26 B4: until now "release" only flipped a
// local status flag and the seller was never actually paid. This endpoint
// performs the real A2U transfer with the official `pi-backend` package:
//   createPayment -> submitPayment (signs with the app-wallet seed) ->
//   completePayment. The seed comes from the Vercel env var APP_WALLET_SEED
// (the user adds it himself in Vercel; it is NEVER in code, chat or files).
//
// Authorisation (F4):
//   - kind "a2u" (direct payout, e.g. the 5 Testnet wallets): admin only,
//     Testnet only (PR #72 network gate — 422 wrong_network off-testnet).
//   - release/refund/partial: the admin (Pi uid, env ADMIN_PI_UIDS), OR the
//     buyer of the original completed U2A payment (verified against Pi's own
//     record). A seller can never release their own escrow (they are neither
//     admin nor the buyer of the original payment).
//   - Refunds are admin- or dispute-only in practice: a non-admin buyer may
//     trigger a refund only to themselves (the original payer, taken from
//     Pi's record) — e.g. cancelling their own order.
//   - The recipient of release NEVER comes from the request
//     body: it is read from the server order record (written at approve /
//     complete time). Orders with no server record (paid before F4) are
//     refused here — support pays them via the admin A2U tab instead.
//
// Safety (F4 — code audit C1/H4):
//   - Payout ledger per origPaymentId (KV, atomic INCRBYFLOAT): every
//     release/refund/partial_* debits the ledger; the cumulative payout can
//     never exceed the original payment. A buyer who paid once can no
//     longer drain the wallet by replaying with fresh orderIds.
//   - One A2U payment at a time (Pi sequence-number requirement) — calls are
//     serialised with a module-level promise chain.
//   - Idempotent per kind + server order id (or kind + origPaymentId +
//     listingId for legacy orders): a retry resumes the stored paymentId
//     (submit + complete) instead of creating a second payment. The
//     client-supplied orderId is a reference only, never the key.
//   - The ledger reservation stands once a Pi payment exists for the key
//     (it will move when resumed); it is released only when no payment was
//     created. The registries live in KV (jiro-kv) with in-memory fallback.
//
// F7 (instinct audit 2026-11-28, M7): resumeIncompletePayment matches the
// stuck payment to THIS call by its Pi metadata (lib.matchIncompletePayment)
// and records a non-matching resumed payment under ITS OWN key — it is
// returned as this call's result only when the metadata matches. The old
// arr[0] + 'a2u:a2u:' dead key is gone. Admin check now uses
// lib.isAdminUid (env ADMIN_PI_UIDS). Errors carry requestId.
//
// F8 (2026-11-28): the stepped A2U endpoint (api/payments/a2u.js) is now
// the primary A2U path — the frontend drives create -> submit -> complete
// as separate invocations so no single 10s Hobby call must cover the
// whole cycle. This single-call kind:"a2u" path is KEPT as a legacy
// fallback; it shares the same KV registry key, so the two paths
// interoperate. resumeIncompletePayment now lives in _lib.js (shared).
// PR #72 (V8-P2): the legacy path is now gated to Testnet exactly like
// the stepped endpoint (a2uNetworkAllowed below + the same gate inside
// executeDbPayout), and its daily cap fails closed without a DB.

const lib = require('./_lib.js');
const releaseDb = require('./_release.js'); // Plan B: the shared DB payout routine

// PR #72 (v7 H-2 remainder / V8-P1): the legacy single-leg partial kinds
// are REMOVED. Either one alone paid a single leg and finalised the order
// to terminal resolved_partial, trapping the other party's money in
// escrow with no exit (the H-02 trap). The only partial settlement is
// now the atomic kind 'partial' (executeAtomicPartial), which pays BOTH
// legs before any finalisation. A call with an old kind is refused with
// 400 bad_payout_request before any money moves. The client already
// calls only 'partial' (index.html:6377).
const KINDS = ['release', 'refund', 'partial', 'a2u', 'insurance'];

// F9 (C3): the server-computed seller share for a release — 98% of the
// seller's list price (display / 1.02 x 0.98). From the order record's
// sellerAmounts when present; else the listing registry price for a
// single-listing order; null when neither is available (the payout is
// then refused with seller_share_unknown).
async function sellerShareFor(origPaymentId, sellerUid, listingId) {
  const rec = await lib.getOrderRecord(origPaymentId);
  if (rec && rec.sellerAmounts && Number.isFinite(Number(rec.sellerAmounts[sellerUid]))) {
    return lib.round2(Number(rec.sellerAmounts[sellerUid]) * 0.98 / 1.02);
  }
  if (listingId) {
    const lr = (await lib.getListingRecord('listing', listingId)) || (await lib.getListingRecord('agreed', listingId));
    if (lr && Number(lr.price) > 0) return lib.round2(Number(lr.price) * 0.98 / 1.02);
  }
  return null;
}

function getPi() {
  const apiKey = process.env.PI_API_KEY;
  const seed = process.env.APP_WALLET_SEED;
  if (!apiKey || !seed) return null;
  const mod = require('pi-backend');
  const PiNetwork = mod && mod.default ? mod.default : mod;
  return new PiNetwork(apiKey, seed);
}

// PR #72 (v7 M-4 remainder / V8-P2): A2U pays Test-Pi only — the same
// fail-closed gate as the stepped endpoint (a2u.js a2uNetworkAllowed):
// unless the server network PROVES testnet, the legacy single-call
// kind:"a2u" path is refused. A bad APP_NETWORK or any error fails
// closed too — it must never open a Mainnet A2U pay.
function dbm() { return require('./_db.js'); }
function a2uNetworkAllowed() {
  try { return dbm().network() === 'testnet'; } catch (e) { return false; }
}

// Pi allows only ONE ongoing payment per app: if an earlier press created a
// payment but never completed it (e.g. submit failed), every later
// createPayment fails with ongoing_payment_found. This resumes that stuck
// payment (submit + complete) so it pays its rightful recipient, instead of
// failing forever. Throws a detailed error (with the stuck payment's
// identifier, from_address, recipient uid and the resume failure) when it
// cannot resume — e.g. "You should use a private seed of your app wallet!"
// proves the seed belongs to a different wallet than the app's.
// F7 (M7): resume a stuck A2U payment, matched to THIS call by its Pi
// metadata (see lib.matchIncompletePayment) — never blindly arr[0].
// A stuck payment is resumed (submit + complete) because it blocks every
// later createPayment, but it is returned as THIS call's result only
// when its metadata matches this call (matched:true). A non-matching
// stuck payment is recorded under ITS OWN idempotency key (from its
// metadata, same scheme as section 3) and labelled with ITS kind/order
// — the old code stored it under the dead key 'a2u:a2u:uid:amount:memo'
// and labelled it with the current call's kind/orderId, so a stuck
// release for another order to the same seller could be returned as
// this order's payout.

module.exports = async (req, res) => {
  if (lib.applyCors(req, res)) return;
  // F7 (M1/L4): one id per request, carried by every error response.
  const reqId = lib.newRequestId();
  if (req.method !== 'POST') {
    return lib.genericError(res, 405, 'method_not_allowed', reqId);
  }
  // F9 (P6): fail hard on Vercel without KV env — unless the DB is
  // enabled (Plan B): the registries live in Postgres (executeDbPayout)
  // and KV is needed only for the rate-limit counters (which fail open).
  if (!lib.dbEnabled() && lib.kvRequired(res, reqId)) return;
  // F5: rate limiting (per endpoint + client IP; 429 + Retry-After).
  if (await lib.checkRateLimit(req, res, 'release')) return;
  // F4: hoisted so the catch can gate Pi error detail to the admin only.
  let isAdmin = false;
  try {
    const apiKey = process.env.PI_API_KEY;
    if (!apiKey) {
      return lib.genericError(res, 500, 'server_not_configured', reqId);
    }
    if (!process.env.APP_WALLET_SEED) {
      return lib.genericError(res, 500, 'payout_not_configured', reqId);
    }
    const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!accessToken) {
      return lib.genericError(res, 401, 'missing_access_token', reqId);
    }
    const body = req.body || {};
    const kind = body.kind;
    const orderId = typeof body.orderId === 'string' ? body.orderId : '';
    // PR #74 (V8-P6): the dispute this payout decides (release/refund
    // dispute decisions, and the atomic 'partial' — which reads it in
    // its own branch below). A malformed id, or an id on a kind that
    // never decides a dispute, is refused before any money moves.
    const disputeId = (typeof body.disputeId === 'string' && body.disputeId.trim()) ? body.disputeId.trim() : null;
    if (disputeId && !lib.isValidPiUid(disputeId)) {
      return lib.genericError(res, 400, 'bad_dispute_id', reqId);
    }
    if (disputeId && kind !== 'release' && kind !== 'refund' && kind !== 'partial') {
      return lib.genericError(res, 400, 'bad_payout_request', reqId);
    }
    // F4 (H4): the client orderId is a reference only. The canonical id is
    // the server order id minted at payment completion; legacy orders (paid
    // before F4) have none and fall back to origPaymentId + listingId.
    const serverOrderId = typeof body.serverOrderId === 'string' ? body.serverOrderId : '';
    const listingId = (body.listingId !== undefined && body.listingId !== null) ? String(body.listingId) : '';
    // F4 (C1): NO caller-supplied recipient uid is accepted for
    // release/refund/partial — the recipient is resolved from the server
    // order record / Pi's own record in section 2. body.uid is ignored.
    // (kind "a2u" is the only exception: the admin types the uid by hand.)
    let uid = body.uid;
    const memo = typeof body.memo === 'string' ? body.memo.slice(0, 100) : '';
    // F9 (C5): one attemptId per admin row-press — validated as a UUID;
    // anything else falls back to the legacy key (pre-F9 clients).
    const attemptId = lib.isValidPiUid(body.attemptId) ? String(body.attemptId).trim() : null;
    // F10 (C2 partial gate): the release mode — "auto" for the 5-day
    // sweep, "confirm" (or absent) for the buyer's confirm-receipt or an
    // admin dispute decision. Only the sweep must wait out the window.
    const mode = typeof body.mode === 'string' ? body.mode : '';
    let amount = Number(body.amount);
    if (!KINDS.includes(kind) || !memo) {
      return lib.genericError(res, 400, 'bad_payout_request', reqId);
    }
    // F1 (skill): an a2u recipient uid must be a full 36-char UUID. A short
    // or mistyped uid used to reach Pi and fail there — reject it here.
    if (kind === 'a2u' && !lib.isValidPiUid(uid)) {
      return lib.genericError(res, 400, 'bad_recipient_uid', reqId);
    }
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10000) {
      return lib.genericError(res, 400, 'bad_payout_amount', reqId);
    }
    // F9 (C7): the legacy A2U branch is capped at 1000 Pi per call, like
    // the stepped endpoint. Release/refund/partial keep the 10000 bound
    // (a legitimate refund can be the whole original payment).
    if (kind === 'a2u' && amount > 1000) {
      return lib.genericError(res, 400, 'bad_payout_amount', reqId);
    }
    amount = lib.round2(amount);

    // 1) Who is calling?
    const me = await lib.piGetMe(accessToken);
    if (!me) {
      return lib.genericError(res, 401, 'invalid_access_token', reqId);
    }
    isAdmin = lib.isAdminUid(me.uid);

    // 2) Authorisation + amount binding + recipient resolution (F4).
    // A refund always goes back to the original payer: the
    // recipient is taken from Pi's own record of the original payment,
    // never from the caller's request body (a caller must not be able to
    // redirect a refund to another wallet). A release goes to the seller
    // recorded server-side (order record, else the listing-ownership
    // registry) — never to a caller-supplied uid. The
    // amount can never exceed the original payment (and the cumulative
    // ledger in section 4 enforces it across repeated calls).
    let orig = null;
    const origPaymentId = body.origPaymentId;
    if (kind !== 'a2u') {
      if (!origPaymentId || typeof origPaymentId !== 'string') {
        return lib.genericError(res, 400, 'missing_original_payment', reqId);
      }
      // Plan B seed (test orders): a test order has NO Pi payment
      // behind it, so Pi can never verify an original payment — and
      // must never be asked to. Detect it from the DB by the
      // 'test-seed:' origPaymentId prefix and validate the amount +
      // recipient against the DB order instead of Pi's record. The
      // payout itself is a dry run (executeDbPayout skips payViaPi
      // for test orders), so no Pi call happens anywhere on this path.
      // The caller must be the admin or the test order's buyer (the
      // check below uses the synthetic orig record, same as the real
      // one). A 'test-seed:' id that matches no order is refused.
      let testOrder = null;
      if (lib.isTestPaymentId(origPaymentId)) {
        testOrder = await lib.dbLoadOrderForPayout({ origPaymentId: origPaymentId });
        if (!testOrder) {
          return lib.genericError(res, 422, 'original_payment_not_found', reqId);
        }
        if (testOrder.network !== 'testnet') {
          return lib.genericError(res, 422, 'wrong_network', reqId);
        }
      }
      if (testOrder) {
        orig = { user_uid: testOrder.buyerUid, amount: testOrder.amountTotal, direction: 'user_to_app', status: { developer_completed: true } };
      } else {
        orig = await lib.piGetPayment(apiKey, origPaymentId);
        if (!orig || orig.direction !== 'user_to_app') {
          return lib.genericError(res, 422, 'original_payment_not_found', reqId);
        }
        if (!orig.status || !orig.status.developer_completed) {
          return lib.genericError(res, 422, 'original_payment_not_completed', reqId);
        }
      }
      if (amount > orig.amount + 0.001) {
        return lib.genericError(res, 422, 'payout_exceeds_original', reqId);
      }
      // PR #74 (V8-P4): a refund must return EXACTLY the original
      // total (tolerance 0.001) — a short refund finalises the order
      // terminal and strands the remainder in escrow with no exit.
      // Any split goes through the atomic kind 'partial'.
      if (kind === 'refund' && Math.abs(amount - lib.round2(Number(orig.amount))) > 0.001) {
        return lib.genericError(res, 422, 'amount_must_be_exact', reqId);
      }
      if (kind === 'insurance') {
        // F9 (C13): an insurance payout goes ONLY to the buyer of the
        // original payment, from the server order record — never to a
        // caller-chosen uid. Amount ≤ 50 (the cover cap); the ledger in
        // section 4 enforces the cumulative cap vs the original payment.
        const irec = await lib.getOrderRecord(origPaymentId);
        uid = irec ? irec.buyerUid : null;
        if (!uid) {
          return lib.genericError(res, 422, 'buyer_not_on_record', reqId);
        }
        if (amount > 50) {
          return lib.genericError(res, 422, 'insurance_exceeds_cap', reqId);
        }
      } else if (kind === 'refund') {
        uid = orig.user_uid;
      } else if (kind === 'partial') {
        // PR #70 (v7 H-2, P0): the atomic partial resolves BOTH
        // recipients server-side in _release.js (buyer from the order,
        // seller from the order) — no single caller- or record-derived
        // recipient applies here, and body.uid is ignored.
      } else {
        // release: resolve the seller server-side.
        uid = await lib.getOrderSellerUid(origPaymentId, listingId);
        if (!uid) {
          return lib.genericError(res, 422, 'seller_not_on_record', reqId);
        }
      }
      // UID validation (2026-12-01, item 7): the server-resolved
      // recipient (seller from the order record, buyer from Pi's record)
      // must be a full 36-char UUID before the idempotency key is built
      // or Pi is called — a malformed stored seller uid fails here with
      // a clear 400, never a 502 after a Pi round-trip.
      // PR #70 (H-2): kind 'partial' has no single recipient — both are
      // resolved inside executeAtomicPartial, so this check is skipped.
      if (kind !== 'partial' && !lib.isValidPiUid(uid)) {
        return lib.genericError(res, 400, 'bad_recipient_uid', reqId);
      }
      // A supplied serverOrderId must belong to this original payment.
      if (serverOrderId) {
        const rec = await lib.getOrderRecord(origPaymentId);
        if (!rec || rec.serverOrderId !== serverOrderId) {
          return lib.genericError(res, 422, 'server_order_mismatch', reqId);
        }
      }
      // F9 (C3): the release amount is bound to the SERVER-computed
      // seller share — 98% of the seller's list price (display / 1.02
      // x 0.98). The caller can no longer drain the whole pot (shipping
      // + buyer commission included) to one seller, or pay seller A the
      // cart's total while seller B gets nothing.
      // PR #74 (V8-P4): the bound is now EXACT, not an upper bound —
      // a short release finalises the order terminal and strands the
      // remainder in escrow with no exit (tolerance 0.001).
      if (kind === 'release') {
        const share = await sellerShareFor(origPaymentId, uid, listingId);
        if (share === null) {
          return lib.genericError(res, 422, 'seller_share_unknown', reqId);
        }
        if (Math.abs(amount - share) > 0.001) {
          return lib.genericError(res, 422, 'amount_must_be_exact', reqId);
        }
      }
    }
    if (kind === 'a2u' || kind === 'insurance' || kind === 'partial') {
      if (!isAdmin) return lib.genericError(res, 403, 'admin_only', reqId);
    } else {
      if (!isAdmin && (!orig || orig.user_uid !== me.uid)) {
        return lib.genericError(res, 403, 'not_authorised', reqId);
      }
      if (!orderId && !serverOrderId && !listingId) {
        return lib.genericError(res, 400, 'missing_order_id', reqId);
      }
    }

    // PR #72 (v7 M-4 remainder / V8-P2): the legacy single-call a2u
    // path pays Test-Pi only — the same fail-closed gate as the stepped
    // endpoint (a2u.js). Refused with 422 wrong_network before the
    // replay return below, so no stored result is served off-testnet
    // either; executeDbPayout re-checks the gate defensively before
    // any Pi call.
    if (kind === 'a2u' && !a2uNetworkAllowed()) {
      return lib.genericError(res, 422, 'wrong_network', reqId);
    }

    // 3) Idempotency key (F4 H4): one payout per kind + server order id
    // (or, for legacy orders, kind + original payment + listingId — the
    // listing disambiguates cart units that share one payment). The
    // client-supplied orderId is NEVER the key — it is a per-device
    // counter and two users with order #5 used to collide on it.
    const key = kind === 'a2u'
      ? 'a2u:' + uid + ':' + String(amount) + ':' + memo + (attemptId ? ':' + attemptId : '')
      : kind + ':' + (serverOrderId ? (serverOrderId + ':' + listingId) : (origPaymentId + ':' + (listingId || orderId)));
    const existing = await lib.getReleaseEntry(key);
    if (existing && existing.state === 'done') {
      return res.status(200).json({ ok: true, replayed: true, payout: existing.result });
    }

    // F10 (C2 partial gate): escrow state, from the KV order record —
    // the only server-verified signals (caller identity from /v2/me,
    // order + completion timestamp from approve/complete). A replay
    // above already returned, so this gates NEW money movement only.
    // Flags on the record: confirmedListings (per listing, set on a
    // successful release), confirmed (order-level, set on a release of
    // a single-listing order), refundedListings (per listing, set on a
    // successful refund), refundedFull (set when a refund returned the
    // whole original payment). Orders with no server record (paid
    // before F4) skip the gate — the ledger still caps every payout.
    // What this does NOT cover (still Plan B): a buyer refunding after
    // delivery but before confirming and before 5 days — no carrier
    // proof exists server-side to contradict them.
    let gateRec = null;
    if (kind !== 'a2u') {
      gateRec = await lib.getOrderRecord(origPaymentId);
    }
    // Plan B: on the DB path the F10 KV-flag gate is SKIPPED —
    // transition_order() is the C2 gate (state machine + actor + window),
    // probed in the payout claim before money moves and enforced again
    // in the finalize. Consequences (by design): a refund from
    // 'delivered' is refused (invalid_transition, 409) — the buyer opens
    // a dispute and the arbitrator decides the refund; a release after
    // confirmation/refund is refused the same way ('released'/'refunded'
    // are terminal). gateRec is still used below for the toStatus pick.
    if (!lib.dbEnabled() && gateRec) {
      // PR #45 (H4): this gate checked refunded/confirmed/early-release
      // but never disputes. A record that says dispute_open refuses
      // every money move with the same 422 the DB path returns — except
      // insurance, which IS the admin's dispute/cover decision.
      // Honest caveat: disputes are DB-only (handleOpenDispute uses
      // db.withTx unconditionally), so on the non-DB path no writer sets
      // this status today — the KV record's status is only ever
      // 'approved'/'completed'. The guard is correct-by-construction and
      // becomes live for any record that does carry dispute_open.
      if (kind !== 'insurance' && gateRec.status === 'dispute_open') {
        return lib.genericError(res, 422, 'dispute_open', reqId);
      }
      const lid = listingId ? lib.listingIdNorm(listingId) : '';
      const confirmedListings = gateRec.confirmedListings || {};
      const refundedListings = gateRec.refundedListings || {};
      const completedAt = gateRec.completedAt || gateRec.createdAt || 0;
      const windowElapsed = !completedAt || (Date.now() - completedAt >= 5 * 24 * 3600 * 1000);
      if (kind === 'release') {
        if ((lid && refundedListings[lid]) || gateRec.refundedFull) {
          return lib.genericError(res, 422, 'order_refunded', reqId);
        }
        if (mode === 'auto' && !windowElapsed) {
          return lib.genericError(res, 422, 'release_too_early', reqId);
        }
      } else if (kind === 'refund') {
        if (!isAdmin) {
          const wasConfirmed = (lid && confirmedListings[lid]) || gateRec.confirmed;
          if (wasConfirmed) {
            return lib.genericError(res, 422, 'refund_after_confirmation', reqId);
          }
          if ((lid && refundedListings[lid]) || gateRec.refundedFull) {
            return lib.genericError(res, 422, 'order_refunded', reqId);
          }
        }
      }
      // insurance is an admin dispute/cover decision: the ledger +
      // seller-share cap govern it, no state flag applies. (The atomic
      // kind 'partial' is admin-only and gated by the DB state machine.)
    }

    // PR #61 (F2 + A2U daily cap, owner decision Q3 = (أ)): rolling-24h
    // cap of 10 Test-Pi on completed A2U payouts. Checked here — after
    // the replay return above (a replay returns stored money, no new
    // movement) and after the admin gate — so it blocks NEW A2U money
    // only. A stuck payment resumed while the cap is full waits until
    // the window rolls; a cap-query failure fails closed (500) on the
    // DB path, because an unenforced cap would silently break the rule.
    if (kind === 'a2u') {
      let capCheck;
      try {
        capCheck = await lib.checkA2UDailyCap(amount);
      } catch (err) {
        return lib.genericError(res, 500, 'a2u_cap_check_failed', reqId);
      }
      if (!capCheck.ok) {
        try { console.error('[a2u] daily cap exceeded [' + reqId + ']: total ' + capCheck.total + ' Pi / cap ' + capCheck.cap + ' Pi'); } catch (_) {}
        // Fire-and-forget: recordAdminAudit never throws; a failed
        // rejection-log must not mask the 429 itself.
        lib.recordAdminAudit({
          actorUid: me.uid, action: 'a2u_cap_rejected', targetType: 'user',
          targetId: uid, decision: 'rejected',
          detail: { amount: amount, dailyTotal: capCheck.total, cap: capCheck.cap },
        });
        return res.status(429).json({ error: 'a2u_daily_cap_exceeded', dailyTotal: capCheck.total, cap: capCheck.cap, requestId: reqId });
      }
    }

    // PR #70 (v7 H-2, P0): the atomic partial settlement is DB-only —
    // the claim, the two payout rows, the single transition and the
    // decision record must commit in one transaction, which the KV path
    // cannot do.
    if (kind === 'partial' && !lib.dbEnabled()) {
      return lib.genericError(res, 500, 'db_required', reqId);
    }

    // 4) Execute, serialised (one A2U at a time).
    const payout = await lib.runA2UExclusive(async () => {
      // Plan B (DB path): one shared routine for every kind — the claim
      // (ledger + transition probe + dedup), the Pi pay, and the finalize
      // (payout row + transition_order + escrow event) live in _release.js.
      if (lib.dbEnabled()) {
        // PR #70 (v7 H-2, P0): the atomic partial settlement — ONE call
        // pays both legs, transitions once, and records the decision.
        // The client sends the buyer's refund only (body.amount); the
        // seller leg is computed on the server in _release.js.
        if (kind === 'partial') {
          const disputeId = (typeof body.disputeId === 'string' && body.disputeId.trim()) ? body.disputeId.trim() : null;
          const atomicOpts = {
            orderId: orderId || null,
            serverOrderId: serverOrderId || null,
            refundPi: amount,
            disputeId: disputeId,
            listingId: listingId || null,
            attemptId: attemptId,
            memo: memo,
            actorUid: me.uid,
            actorRole: 'admin',
          };
          let r = await releaseDb.executeAtomicPartial(atomicOpts);
          if (r.outcome === 'skipped' && r.reason === 'already_paid') {
            // A duplicate-key race with another attempt: re-read through
            // the dedup — the other attempt's rows are completed (replay)
            // or in flight (409) by now.
            r = await releaseDb.executeAtomicPartial(atomicOpts);
          }
          if (r.outcome === 'released') return r.result;
          const e = new Error(r.reason || 'payout_failed');
          e.dbOutcome = r;
          throw e;
        }
        // toStatus from the order's current status: a refund that cancels
        // an unshipped order ends 'cancelled' (refund-first is satisfied
        // by the payout row the finalize writes first); a dispute refund
        // ends 'refunded'. Insurance and a2u move no order state.
        let toStatus = null;
        if (kind === 'release') toStatus = 'released';
        else if (kind === 'refund') toStatus = (gateRec && gateRec.status === 'escrow_paid') ? 'cancelled' : 'refunded';
        // PR #72 (V8-P1): no legacy-partial toStatus — the old kinds are
        // refused at the KINDS gate above; only the atomic kind 'partial'
        // (handled above) moves an order to resolved_partial.
        // Actor role for the state machine: delivered -> released is
        // buyer-or-cron only (transition_order). The caller confirming
        // receipt IS the buyer — including when that buyer is also an
        // admin (the owner confirming his own seeded test order, or
        // buying as a normal customer). Deriving the role from isAdmin
        // alone sent 'admin' and the transition was refused
        // (invalid_actor: admin cannot release from delivered) — a
        // latent bug for the owner-as-buyer on real orders too, not
        // just test orders. So for a release, buyer-of-this-order wins;
        // dispute decisions (refund / partials) keep the admin role,
        // because dispute_open -> refunded/resolved_partial is
        // arbitrator-or-admin only.
        // FIX 2026-12-01 (dispute #4): the buyer-wins rule must NOT
        // apply from 'dispute_open' — that branch is arbitrator-or-
        // admin only, so a release decided by the admin (who is also
        // the buyer of the seeded test order) went in as 'buyer' and
        // the finalize raised 'invalid_actor: buyer cannot decide a
        // dispute', leaving the payout 'processing' and the dispute
        // open. From dispute_open the admin falls through to 'admin'.
        let dbOrderForRole = null;
        if (serverOrderId || origPaymentId) {
          try {
            dbOrderForRole = await lib.dbLoadOrderForPayout({
              serverOrderId: serverOrderId || undefined,
              origPaymentId: origPaymentId || undefined,
            });
          } catch (e) { dbOrderForRole = null; }
        }
        const releaseActorRole = (kind === 'release' && dbOrderForRole && dbOrderForRole.status !== 'dispute_open' && me.uid === dbOrderForRole.buyerUid)
          ? 'buyer'
          : (isAdmin ? 'admin' : 'buyer');
        const r = await releaseDb.executeDbPayout({
          orderId: orderId || null,
          serverOrderId: serverOrderId || null,
          kind: kind,
          amount: amount,
          recipientUid: uid,
          memo: memo,
          listingId: listingId || null,
          attemptId: attemptId,
          idemKey: key,
          toStatus: toStatus,
          actorUid: me.uid,
          actorRole: releaseActorRole,
          requireReleaseAt: mode === 'auto',
          // PR #74 (V8-P5): a release/refund with an open dispute is
          // refused BEFORE any Pi moves — the check used to run for
          // the cron sweep only. A payout that IS a dispute decision
          // carries disputeId instead: its dispute is decided in the
          // finalize (V8-P6) and must not trip its own guard.
          requireNoOpenDispute: (kind === 'release' || kind === 'refund') && !disputeId,
          disputeId: disputeId,
        });
        if (r.outcome === 'released') return r.result;
        if (r.outcome === 'skipped' && r.reason === 'already_paid') {
          // The replay check at the top should have caught this (the row
          // is 'done'); re-read it once before failing.
          const again = await lib.getReleaseEntry(key);
          if (again && again.state === 'done' && again.result) return again.result;
        }
        const e = new Error(r.reason || 'payout_failed');
        e.dbOutcome = r;
        throw e;
      }
      const entry = await lib.getReleaseEntry(key);
      const pi = getPi();
      if (!pi) throw new Error('payout_not_configured');
      // F4 (C1): reserve the amount in the per-payment ledger BEFORE
      // creating the Pi payment — only when no payment exists yet for
      // this key. The reservation stands once a payment exists (it will
      // move when resumed); it is released only if no payment was created.
      let reserved = false;
      let paymentId;
      if (entry && entry.paymentId) {
        paymentId = entry.paymentId; // resume a created payment, never recreate
      } else {
        if (kind !== 'a2u') {
          const r = await lib.ledgerReserve(origPaymentId, amount);
          if (r.total > orig.amount + 0.001) {
            await lib.ledgerRelease(origPaymentId, amount);
            const e = new Error('payout_exceeds_remaining');
            e.code = 'payout_exceeds_remaining';
            throw e;
          }
          reserved = true;
        }
        // Metadata carries only defined values (no nulls) — keeps the request
        // body exactly as Pi documents it.
        var payoutMeta = { kind: kind };
        if (orderId) payoutMeta.orderId = orderId;
        if (serverOrderId) payoutMeta.serverOrderId = serverOrderId;
        if (listingId) payoutMeta.listingId = listingId;
        if (body.origPaymentId) payoutMeta.origPaymentId = body.origPaymentId;
        if (kind === 'a2u' && attemptId) payoutMeta.attemptId = attemptId;
        try {
          paymentId = await lib.withTimeout(pi.createPayment({
            amount,
            memo,
            metadata: payoutMeta,
            uid,
          }), 5000, 'pi-create');
        } catch (createErr) {
          const respData = createErr && createErr.response && createErr.response.data;
          if (!respData || respData.error !== 'ongoing_payment_found') {
            if (reserved) await lib.ledgerRelease(origPaymentId, amount);
            throw createErr;
          }
          // One stuck payment from an earlier press blocks every new create.
          // Resume it: it pays its rightful recipient. Then this row either
          // IS paid (the stuck payment's metadata matches this call) or creates a fresh
          // payment now that the block is cleared.
          const resumed = await lib.resumeIncompletePayment(pi, { kind, serverOrderId, origPaymentId, listingId, uid, amount, memo, orderId, attemptId });
          if (resumed.matched) {
            // The resumed payment moved money for this payout: swap this
            // attempt's reservation for the amount that actually moved.
            if (reserved) {
              await lib.ledgerRelease(origPaymentId, amount);
              await lib.ledgerAdd(origPaymentId, Number(resumed.payment.amount) || amount);
            }
            return { kind, orderId: orderId || null, serverOrderId: serverOrderId || null, paymentId: resumed.payment.identifier, txid: resumed.txid, amount: resumed.payment.amount, uid, memo: resumed.payment.memo || memo };
          }
          // The stuck payment belonged to another order — it moved to its
          // rightful recipient under ITS OWN reservation and key (recorded
          // by resumeIncompletePayment). This attempt's reservation still
          // stands for the fresh payment below.
          try {
            paymentId = await lib.withTimeout(pi.createPayment({
              amount,
              memo,
              metadata: payoutMeta,
              uid,
            }), 5000, 'pi-create');
          } catch (e2) {
            if (reserved) await lib.ledgerRelease(origPaymentId, amount);
            throw e2;
          }
        }
        await lib.setReleaseEntry(key, { state: 'created', paymentId });
      }
      let txid = entry && entry.txid ? entry.txid : null;
      if (!txid) {
        txid = await pi.getPayment(paymentId).then((dto) => lib.findSubmittedA2uTxid(dto)).catch(() => null);
        if (!txid) txid = await lib.withTimeout(pi.submitPayment(paymentId), 30000, 'pi-submit');
        await lib.setReleaseEntry(key, { state: 'submitted', paymentId, txid });
      }
      const completed = await lib.withTimeout(pi.completePayment(paymentId, txid), 15000, 'pi-complete');
      const st = (completed && completed.status) || {};
      if (!st.transaction_verified || !st.developer_completed) {
        throw new Error('payout_not_verified');
      }
      const result = {
        kind,
        orderId: orderId || null,
        serverOrderId: serverOrderId || null,
        paymentId,
        txid,
        amount,
        uid,
        memo,
      };
      await lib.setReleaseEntry(key, { state: 'done', paymentId, txid, result });
      return result;
    });

    // PR #61 (F2): an insurance approve&pay and an A2U payout are admin
    // actions — log them. The money already moved, so the write cannot
    // roll it back; a failed write is now LOUD (logged) and flagged on
    // the response (auditFailed) instead of silent. On the non-DB path
    // recordAdminAudit returns false — there is no audit table without
    // the DB.
    let auditFailed = false;
    if (kind === 'insurance') {
      const auditOk = await lib.recordAdminAudit({
        actorUid: me.uid, action: 'insurance_pay', targetType: 'order',
        targetId: serverOrderId || origPaymentId, decision: 'approved',
        detail: { amount: amount, paymentId: payout && payout.paymentId },
      });
      if (!auditOk) auditFailed = true;
    }
    if (kind === 'a2u') {
      const auditOk = await lib.recordAdminAudit({
        actorUid: me.uid, action: 'a2u_pay', targetType: 'user',
        targetId: uid, decision: 'completed',
        detail: { amount: amount, paymentId: payout && payout.paymentId },
      });
      if (!auditOk) auditFailed = true;
    }

    // F10 (C2): record the outcome on the server order record so the
    // gate above can refuse a later refund/release for it. Best-effort:
    // a KV failure here must not fail a payout that already moved.
    // confirmedListings/refundedListings are per listing (a cart payment
    // covers several); confirmed is order-level and set only for
    // single-listing orders; refundedFull only when the refund returned
    // the whole original payment.
    // DB: the order state already moved via transition_order() in the
    // finalize — there are no KV flags to patch (markOrderState is a
    // no-op on the DB path).
    // WAVE 3 (cluster AT, D7-22): the order-state patch failure used to
    // be swallowed (catch(_){}) — the client was told ok:true while the
    // DB row could still say the old state. Log it with the payout id
    // and flag it on the response instead of hiding it.
    let statePatchFailed = false;
    if (!lib.dbEnabled()) try {
      if (kind !== 'a2u' && gateRec && orig) {
        if (kind === 'release') {
          const patch = { confirmedListings: Object.assign({}, gateRec.confirmedListings || {}) };
          if (listingId) patch.confirmedListings[lib.listingIdNorm(listingId)] = true;
          if (gateRec.sellersByListing && Object.keys(gateRec.sellersByListing).length <= 1) {
            patch.confirmed = true;
            patch.confirmedAt = Date.now();
          }
          await lib.markOrderState(origPaymentId, patch);
        } else if (kind === 'refund') {
          const patch = { refundedListings: Object.assign({}, gateRec.refundedListings || {}) };
          if (listingId) patch.refundedListings[lib.listingIdNorm(listingId)] = true;
          if (Number(amount) >= Number(orig.amount) - 0.001) {
            patch.refundedFull = true;
            patch.refundedAt = Date.now();
          }
          await lib.markOrderState(origPaymentId, patch);
        }
      }
    } catch (patchErr) {
      statePatchFailed = true;
      try { console.error('release state-patch failed [' + reqId + ']: payout ' + ((payout && (payout.paymentId || payout.id)) || '?') + ': ' + String((patchErr && patchErr.message) || patchErr)); } catch (e) {}
    }

    const respBody = { ok: true, payout: payout };
    if (statePatchFailed) respBody.statePatchFailed = true;
    if (auditFailed) respBody.auditFailed = true;
    return res.status(200).json(respBody);
  } catch (err) {
    // Plan B: the DB routine's business outcomes carry dbOutcome.
    if (err && err.dbOutcome) {
      const o = err.dbOutcome;
      if (o.reason === 'payout_exceeds_remaining') return lib.genericError(res, 422, 'payout_exceeds_remaining', reqId);
      if (o.reason === 'order_not_found') return lib.genericError(res, 422, 'order_not_found', reqId);
      if (o.reason === 'invalid_transition') return lib.genericError(res, 409, 'invalid_transition', reqId);
      if (o.reason === 'payout_needs_review') return lib.genericError(res, 409, 'payout_needs_review', reqId);
      if (o.reason === 'in_flight') return lib.genericError(res, 409, 'payout_in_flight', reqId);
      if (o.reason === 'too_early') return lib.genericError(res, 422, 'release_too_early', reqId);
      if (o.reason === 'wrong_network') return lib.genericError(res, 422, 'wrong_network', reqId);
      if (o.reason === 'not_delivered') return lib.genericError(res, 422, 'not_delivered', reqId);
      if (o.reason === 'dispute_open') return lib.genericError(res, 422, 'dispute_open', reqId);
      if (o.reason === 'bad_payout_request') return lib.genericError(res, 400, 'bad_payout_request', reqId);
      // PR #74 (V8-P4): the exact-amount refusal from the claim
      // (defence in depth behind the release.js checks above).
      if (o.reason === 'amount_not_exact') return lib.genericError(res, 422, 'amount_must_be_exact', reqId);
      // PR #70 (H-2): the atomic partial's dispute outcomes.
      if (o.reason === 'dispute_not_found') return lib.genericError(res, 404, 'dispute_not_found', reqId);
      if (o.reason === 'dispute_not_open') return lib.genericError(res, 409, 'dispute_not_open', reqId);
      if (o.reason === 'already_decided') return lib.genericError(res, 409, 'already_decided', reqId);
      if (o.reason === 'dispute_order_mismatch') return lib.genericError(res, 422, 'dispute_order_mismatch', reqId);
      if (o.reason === 'bad_dispute_id') return lib.genericError(res, 400, 'bad_dispute_id', reqId);
      // finalize_failed / pi_payment_failed / others: fall through to the 502 below.
    }
    // The ledger refused: the cumulative payout would exceed the original
    // payment. This is a client error, not a payout failure.
    if (err && err.code === 'payout_exceeds_remaining') {
      return lib.genericError(res, 422, 'payout_exceeds_remaining', reqId);
    }
    // A created-but-unfinished payment stays in the registry under its key;
    // retrying with the same key resumes it. Never retry with a new key.
    // F4 (M-leak): Pi's error body (wallet addresses, payment ids) used to
    // go back to ANY caller — the comment said "admin-only" but buyers call
    // this endpoint too. Full detail goes only to the admin; everyone else
    // gets the bare code. The detail is still logged server-side.
    var detail = '';
    try {
      var respData = err && err.response && err.response.data;
      if (respData) {
        detail = (typeof respData === 'string') ? respData : JSON.stringify(respData);
      }
      var respStatus = err && err.response && err.response.status;
      if (respStatus) detail = 'HTTP ' + respStatus + ': ' + detail;
    } catch (e) {}
    if (!detail) detail = String((err && err.message) || err || 'payout_failed');
    detail = detail.slice(0, 1500);
    try { console.error('release payout error [' + reqId + ']:', detail); } catch (e) {}
    if (isAdmin) return res.status(502).json({ error: 'payout_failed', detail: detail, requestId: reqId });
    return res.status(502).json({ error: 'payout_failed', requestId: reqId });
  }
};
