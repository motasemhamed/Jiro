// Jiro — admin actions (Vercel Serverless Function)
// POST /api/payments/admin   { "action": "verify-seller"|"unverify-seller", "uid": "<36-char Pi uid>" }
// POST /api/payments/admin   { "action": "list-users" }  (Phase 2: admin users tab reads the server user list)
// POST /api/payments/admin   { "action": "seed-test-order" }  (Plan B seed: owner-only, Testnet-only —
//   creates a 100 Pi TEST order in escrow with no Pi payment, so the owner can exercise the full
//   lifecycle from the phone; a seeded release is always a dry run — see _release.js)
//   + Authorization: Bearer <Pi accessToken of the admin>
//
// F7 (instinct audit 2026-11-28, H2): seller verification used to be
// localStorage-only — the admin's approve button flipped a local flag and
// the 200 Pi cap stayed on for everyone, because the server never saw the
// approval. This endpoint lets the admin add/remove a seller uid from the
// KV verified set (setVerifiedSeller), after verifying the caller IS the
// admin via /v2/me and the env-driven admin list (ADMIN_PI_UIDS in
// _lib.js). Without KV the endpoint answers 503 — verification is a
// server-side record and cannot be faked in memory.
const lib = require('./_lib.js');

module.exports = async (req, res) => {
  if (lib.applyCors(req, res)) return;
  // F7 (M1/L4): one id per request, carried by every error response.
  const reqId = lib.newRequestId();
  if (req.method !== 'POST') {
    return lib.genericError(res, 405, 'method_not_allowed', reqId);
  }
  // F9 (P6): fail hard on Vercel without KV env — unless the DB is
  // enabled (Plan B): verification lives in the verifications table +
  // the users flag (dbSetVerification) and KV is needed only for the
  // rate-limit counters (which fail open).
  if (!lib.dbEnabled() && lib.kvRequired(res, reqId)) return;
  // F5: rate limiting (per endpoint + client IP; 429 + Retry-After).
  if (await lib.checkRateLimit(req, res, 'admin')) return;
  try {
    const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!accessToken) {
      return lib.genericError(res, 401, 'missing_access_token', reqId);
    }
    const body = req.body || {};
    const action = body.action;
    const uid = body.uid;
    // Phase 2: list-users needs no uid; verify/unverify need a valid one;
    // seed-test-order needs no uid (buyer = seller = the calling admin).
    if (action !== 'list-users' && action !== 'seed-test-order' && (action !== 'verify-seller' && action !== 'unverify-seller')) {
      return lib.genericError(res, 400, 'bad_admin_request', reqId);
    }
    if (action !== 'list-users' && action !== 'seed-test-order' && !lib.isValidPiUid(uid)) {
      return lib.genericError(res, 400, 'bad_admin_request', reqId);
    }
    const me = await lib.piGetMe(accessToken);
    if (!me) {
      return lib.genericError(res, 401, 'invalid_access_token', reqId);
    }
    // Plan B (C16): the owner always authorizes; anyone else needs an
    // active staff row carrying the 'users' permission. The staff table
    // is empty today, so only the owner authorizes — no behaviour change
    // for the owner.
    const isOwner = lib.isAdminUid(me.uid);
    const isStaff = !isOwner && lib.dbEnabled() && (await lib.hasStaffPermission(me.uid, 'users'));
    if (!isOwner && !isStaff) {
      return lib.genericError(res, 403, 'admin_only', reqId);
    }
    if (action === 'seed-test-order') {
      // Plan B seed (live purchase test, 2026-11-29): create a TEST
      // order (100 Pi, buyer total 102.6, seller payout 98, shipping
      // 0.6) directly in the DB — no Pi payment, no second person —
      // so the owner can exercise the full lifecycle (ship -> deliver
      // -> confirm -> released, plus dispute / extension / rating
      // paths) from the phone UI. One transaction: test listing +
      // order + order_items + test payments row + escrow event.
      // Owner-only (stricter than verify-seller: staff with the
      // 'users' permission may verify sellers but may not seed test
      // orders). Testnet-only: the action refuses on any other
      // network — a test order must never exist on Mainnet.
      // The listing is status 'removed' + is_demo (never in the
      // public feed, never purchasable) with NO photo/video — the
      // media gate only fires for 'active' rows, so no trigger games
      // are needed. Honest limit: the seed proves the lifecycle +
      // DB wiring, NOT the real Pi payment -> order creation link
      // (proven separately by the first real Test-Pi payment 2026-11-25
      // + the 5 on-chain A2U payments). A seeded release is ALWAYS a
      // dry run (see _release.js): it never calls Pi and never moves
      // real Pi.
      if (!lib.dbEnabled()) {
        return lib.genericError(res, 500, 'server_not_configured', reqId);
      }
      if (!isOwner) {
        return lib.genericError(res, 403, 'admin_only', reqId);
      }
      const dbm = require('./_db.js');
      if (dbm.network() !== 'testnet') {
        return lib.genericError(res, 422, 'wrong_network', reqId);
      }
      const ownerUid = me.uid;
      const listingId = lib.newRequestId();
      const serverOrderId = lib.newRequestId();
      const paymentId = lib.TEST_SEED_PREFIX + lib.newRequestId();
      const created = await dbm.withTx(async (tx) => {
        await tx.query(
          'INSERT INTO users (pi_uid, pi_username, last_seen_at) VALUES ($1, $2, now()) ' +
          'ON CONFLICT (pi_uid) DO UPDATE SET pi_username = COALESCE(EXCLUDED.pi_username, users.pi_username), last_seen_at = now()',
          [ownerUid, me.username || null]);
        await tx.query(
          'INSERT INTO listings (id, seller_uid, title, description, category, condition, price_pi, display_price_pi, defects, has_video, has_diagnostic, photo_count, status, is_demo, legacy_stub, network, migrated_from, migrated_at) ' +
          "VALUES ($1, $2, $3, $4, 'other', 'used', 100, 102, $5, FALSE, FALSE, 0, 'removed', TRUE, FALSE, 'testnet', 'test-seed', now())",
          [listingId, ownerUid, 'TEST — Test order item (100 π)',
           'Test listing created by the admin seed action. Not a real item — never sold, never shown in the store.',
           'Test listing — not a real item.']);
        const orderRow = await tx.queryOne(
          'INSERT INTO orders (server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, shipping_pi, buyer_fee_pi, insurance_pi, discount_pi, migrated_from, migrated_at) ' +
          "VALUES ($1, $2, $3, $4, 'escrow_paid', 'testnet', $5, 102.60, 98.00, 0.60, 0, 0, 0, 'test-seed', now()) RETURNING id",
          [serverOrderId, ownerUid, ownerUid, listingId, paymentId]);
        await tx.query(
          'INSERT INTO order_items (order_id, listing_id, seller_uid, display_price_pi, qty) VALUES ($1, $2, $3, 102.00, 1)',
          [orderRow.id, listingId, ownerUid]);
        await tx.query(
          'INSERT INTO payments (pi_payment_id, order_id, network, payer_uid, amount_pi, status, txid, completed_at, order_payload) VALUES ($1, $2, $3, $4, 102.60, $5, NULL, now(), $6::jsonb)',
          [paymentId, orderRow.id, 'testnet', ownerUid, 'completed',
           JSON.stringify({ test: true, kind: 'seed-test-order', listingId: listingId, serverOrderId: serverOrderId, amounts: { display: 100, buyerTotal: 102.6, sellerPayout: 98, shipping: 0.6 } })]);
        await tx.query(
          "INSERT INTO escrow_events (order_id, event_type, amount_pi, actor_uid, actor_role, network) VALUES ($1, 'paid', 102.60, $2, 'buyer', 'testnet')",
          [orderRow.id, ownerUid]);
        // PR #61 (F2): the seed is an admin action — log it in the
        // SAME transaction as the seeded rows, so a failed audit
        // write rolls the seed back instead of completing with no
        // record.
        await lib.recordAdminAuditTx(tx, {
          actorUid: me.uid, action: 'seed_test_order', targetType: 'order',
          targetId: serverOrderId, decision: 'created',
          detail: { listingId: listingId, paymentId: paymentId },
        });
        return { orderId: orderRow.id };
      });
      return res.status(200).json({
        ok: true,
        action: action,
        test: true,
        serverOrderId: serverOrderId,
        orderId: String(created.orderId),
        listingId: listingId,
        paymentId: paymentId,
        amounts: { display: 100, buyerTotal: 102.6, sellerPayout: 98, shipping: 0.6 },
        requestId: reqId,
      });
    }
    if (action === 'list-users') {
      // Phase 2: users who have ever authenticated (last_seen_at is
      // refreshed by dbUpsertUser on every authenticated call). The
      // admin users tab shows this; local data stays as fallback.
      if (!lib.dbEnabled()) {
        return lib.genericError(res, 500, 'server_not_configured', reqId);
      }
      const rows = await require('./_db.js').query(
        'SELECT pi_uid, pi_username, last_seen_at FROM users ORDER BY last_seen_at DESC NULLS LAST LIMIT 100'
      );
      return res.status(200).json({
        ok: true,
        action: action,
        users: rows.map((r) => ({
          uid: String(r.pi_uid),
          username: r.pi_username || null,
          lastSeenAt: r.last_seen_at ? new Date(r.last_seen_at).toISOString() : null,
        })),
        requestId: reqId,
      });
    }
    if (lib.dbEnabled()) {
      // DB: the verifications audit row + the users flag, one transaction.
      await lib.dbSetVerification(uid, action === 'verify-seller', me.uid);
    } else {
      const ok = await lib.setVerifiedSeller(uid, action === 'verify-seller');
      if (!ok) {
        return lib.genericError(res, 503, 'kv_not_configured', reqId);
      }
    }
    return res.status(200).json({ ok: true, action: action, uid: uid, verified: action === 'verify-seller', requestId: reqId });
  } catch (err) {
    try { console.error('admin error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    // PR #61 (F2): a failed audit write fails the admin action —
    // surface it as its own code instead of a generic server error.
    if (String((err && err.message) || '').indexOf('audit_write_failed') === 0) {
      return lib.genericError(res, 500, 'audit_write_failed', reqId);
    }
    return lib.genericError(res, 500, 'server_error', reqId);
  }
};
