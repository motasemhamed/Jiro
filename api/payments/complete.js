// Jiro — Pi payment completion (Vercel Serverless Function, Node.js)
// POST /api/payments/complete   { "paymentId": "...", "txid": "...", "order": {...}? }
//   + Authorization: Bearer <Pi accessToken>
//
// Fixes (review 2026-11-26):
// - B5: same verification as approve.js — the payment is fetched from Pi and
//   checked (payer, direction, amount, status, optional order-amount match)
//   before completing. The verified record is returned, and the frontend MUST
//   build the escrow order from verified.amount, never from its own total.
// - B10: idempotency — a replayed complete with the same paymentId returns
//   the stored verified record instead of completing twice. (In-memory per
//   warm instance; a real DB is still needed for production.)
//
// The escrow order is created ONLY after this endpoint returns success.
// The Server API Key lives in the Vercel env var PI_API_KEY — never in code,
// never in the frontend, never in chat.

const lib = require('./_lib.js');

module.exports = async (req, res) => {
  if (lib.applyCors(req, res)) return;
  // F7 (M1/L4): one id per request, carried by every error response.
  const reqId = lib.newRequestId();
  if (req.method !== 'POST') {
    return lib.genericError(res, 405, 'method_not_allowed', reqId);
  }
  // F9 (P6): fail hard on Vercel without KV env — unless the DB is
  // enabled (Plan B): then the registries live in Postgres and KV is
  // needed only for the rate-limit counters (which fail open).
  if (!lib.dbEnabled() && lib.kvRequired(res, reqId)) return;
  // F5: rate limiting (per endpoint + client IP; 429 + Retry-After).
  if (await lib.checkRateLimit(req, res, 'complete')) return;
  try {
    const apiKey = process.env.PI_API_KEY;
    if (!apiKey) {
      return lib.genericError(res, 500, 'server_not_configured', reqId);
    }
    const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!accessToken) {
      return lib.genericError(res, 401, 'missing_access_token', reqId);
    }
    const body = req.body || {};
    const paymentId = body.paymentId;
    const txid = body.txid;
    if (!paymentId || typeof paymentId !== 'string' || !txid || typeof txid !== 'string') {
      return lib.genericError(res, 400, 'missing_payment_id_or_txid', reqId);
    }
    // F1: a completion without an order payload cannot have its amount
    // verified — see approve.js.
    if (!body.order || typeof body.order !== 'object') {
      return lib.genericError(res, 400, 'missing_order', reqId);
    }

    // 1) Who is calling? (F4 H7: the replay branch below used to answer
    // BEFORE authentication — any non-empty bearer + a known paymentId
    // leaked the stored record. It now runs after piGetMe and only for
    // the payment's own payer.)
    const me = await lib.piGetMe(accessToken);
    if (!me) {
      return lib.genericError(res, 401, 'invalid_access_token', reqId);
    }

    // B10: replay returns the stored record, no second completion.
    const stored = await lib.getCompletedRecord(paymentId);
    if (stored) {
      if (stored.user_uid && stored.user_uid !== me.uid) {
        return lib.genericError(res, 403, 'payment_not_mine', reqId);
      }
      // F9 (C27): a replay must be for the SAME order — a replayed
      // complete with a different listingId / amount is a tampered
      // retry, not a retry. Pre-F4 payments have no order record and
      // skip this check.
      const _rec = await lib.getOrderRecord(paymentId);
      if (_rec && body.order && typeof body.order === 'object') {
        const _exp = lib.expectedOrderTotal(body.order, me.uid, apiKey);
        const _ids = Array.isArray(body.order.items)
          ? body.order.items.map(function (it) { return String(it.id); }).sort().join(',')
          : (body.order.listingId ? String(body.order.listingId) : '');
        const _recIds = _rec.sellersByListing && Object.keys(_rec.sellersByListing).length
          ? Object.keys(_rec.sellersByListing).sort().join(',')
          : (_rec.sellerUid ? '' : '');
        const _amountOk = !_exp || _exp.expected === null || Math.abs(lib.round2(_exp.expected) - lib.round2(_rec.amount)) <= 0.001;
        const _idsOk = !_rec.sellersByListing || !Object.keys(_rec.sellersByListing).length || _ids === _recIds;
        if (!_amountOk || !_idsOk) {
          return lib.genericError(res, 409, 'order_mismatch', reqId);
        }
      }
      return res.status(200).json({ ok: true, replayed: true, verified: stored, serverOrderId: stored.serverOrderId || null });
    }

    // 2) Verify the payment against Pi's own record (B5).
    const v = await lib.verifyUserPayment(apiKey, me, paymentId, {
      requireApproved: true,
      requireNotCompleted: true,
      order: body.order || null,
    });
    if (!v.ok) {
      const status = v.code === 'payment_not_found' ? 404 : 422;
      return lib.genericError(res, status, v.code, reqId);
    }
    // The txid the client reports must be the one Pi recorded (when present).
    if (v.payment.transaction && v.payment.transaction.txid && v.payment.transaction.txid !== txid) {
      return lib.genericError(res, 422, 'payment_txid_mismatch', reqId);
    }

    // F9 (P3): persist the coupon BEFORE the Pi complete call — the
    // reservation is checked here, while a rejection still means
    // something (after the payment completes, rejecting would leave
    // money moved with an error answer).
    const _couponPre = lib.orderCouponOf(body.order);
    if (_couponPre && !(await lib.markCouponUsed(_couponPre, me.uid, paymentId))) {
      return lib.genericError(res, 422, 'coupon_already_used', reqId);
    }

    // 3) Complete with Pi using the Server API Key.
    const completion = await lib.withTimeout(fetch(
      lib.PI_API_BASE + '/payments/' + encodeURIComponent(paymentId) + '/complete',
      {
        method: 'POST',
        headers: lib.keyHeaders(apiKey, true),
        body: JSON.stringify({ txid }),
      }
    ), 5000, 'pi-complete');
    if (!completion.ok) {
      return lib.genericError(res, 502, 'pi_complete_failed', reqId);
    }
    const fresh = await lib.piGetPayment(apiKey, paymentId);
    const verified = lib.verifiedView(fresh || v.payment);
    // F4 (H4): the server mints the canonical order id; the frontend
    // stores it on the order and sends it back with every release call.
    let serverOrderId = lib.newServerOrderId();
    verified.serverOrderId = serverOrderId;
    await lib.storeCompletedRecord(paymentId, verified);
    // Plan B: the orders row (+ order_items + the 'paid' escrow event)
    // is created here, in one transaction, idempotent on pi_payment_id.
    // A replayed complete returns the ORIGINAL server order id. If the
    // DB write fails after Pi completed, the payment is completed at Pi
    // with no server order — the 502 names it (the buyer still recovers
    // locally via mine.js; no backfill endpoint exists yet).
    if (lib.dbEnabled()) {
      // PR #40 (B2-01): a listing sold between approve and complete
      // aborts the order inside dbCreateOrderRecord ('listing_sold').
      // Answer 409 so the client shows "already sold" (zAlreadySold)
      // instead of a generic 500/502. The Pi payment itself is already
      // complete — the money sits in escrow with no order behind it
      // (the D3-12/B2-03 paid-without-order gap, next PR); the 409
      // names the cause instead of inviting a second payment.
      let created;
      try {
        created = await lib.dbCreateOrderRecord(paymentId, me.uid, body.order, verified.amount, serverOrderId);
      } catch (e) {
        if (e && e.message === 'listing_sold') {
          return lib.genericError(res, 409, 'listing_sold', reqId);
        }
        throw e;
      }
      if (!created) {
        return lib.genericError(res, 502, 'db_order_create_failed', reqId);
      }
      if (created.serverOrderId !== serverOrderId) {
        serverOrderId = created.serverOrderId;
        verified.serverOrderId = serverOrderId;
      }
    }
    const orderRec = lib.orderRecordFrom(paymentId, me.uid, body.order, verified.amount);
    await lib.storeOrderRecord(paymentId, Object.assign({}, orderRec, { status: 'completed', serverOrderId, completedAt: Date.now() }));
    await lib.recordSellerSale(paymentId, body.order); // F3 (#12): count the seller's total sales
    // F9 (P3): the coupon was already persisted (checked) before the Pi
    // complete call above — no post-complete mark here.
    return res.status(200).json({ ok: true, verified, serverOrderId });
  } catch (err) {
    try { console.error('complete error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    // F9 (C6): a Pi timeout is retryable — answer 504 so the client
    // retries / resumes instead of treating it as a hard failure.
    if (err && err.code === 'pi_timeout') return lib.genericError(res, 504, 'pi_timeout', reqId);
    return lib.genericError(res, 500, 'server_error', reqId);
  }
};
