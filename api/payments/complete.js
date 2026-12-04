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
const release = require('./_release.js'); // PR #41: recoverPaidWithoutOrder + ledger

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
    // PR #41: the recover action needs only paymentId — no txid, no
    // order payload. It is authenticated below via piGetMe (payer-only).
    const _isRecover = body.action === 'recover';
    if (!_isRecover && (!paymentId || typeof paymentId !== 'string' || !txid || typeof txid !== 'string')) {
      return lib.genericError(res, 400, 'missing_payment_id_or_txid', reqId);
    }
    // F1: a completion without an order payload cannot have its amount
    // verified — see approve.js.
    if (!_isRecover && (!body.order || typeof body.order !== 'object')) {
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

    // PR #41 (D3-12/B2-03): recover action — backfill a completed Pi
    // payment that has no server order (create it), or refund it when
    // the listing is gone. Payer-only (me from piGetMe above).
    if (_isRecover) {
      if (!body.paymentId || typeof body.paymentId !== 'string') {
        return lib.genericError(res, 400, 'missing_payment_id_or_txid', reqId);
      }
      const rec = await release.recoverPaidWithoutOrder({ paymentId: body.paymentId, buyerUid: me.uid, apiKey });
      if (rec.recovered === 'order_created' || rec.recovered === 'already' || rec.recovered === 'no_order') {
        const comp = await lib.getCompletedRecord(body.paymentId);
        return res.status(200).json({ ok: true, recovered: rec.recovered, serverOrderId: rec.serverOrderId || (comp && comp.serverOrderId) || null, verified: comp || null });
      }
      if (rec.recovered === 'refunded') {
        return res.status(200).json({ ok: true, recovered: 'refunded', reason: rec.reason || 'listing_sold', serverOrderId: rec.serverOrderId || null, refundPaymentId: rec.refundPaymentId || null });
      }
      if (rec.recovered === 'payment_not_found') return lib.genericError(res, 404, 'payment_not_found', reqId);
      if (rec.recovered === 'payment_not_mine') return lib.genericError(res, 403, 'payment_not_mine', reqId);
      if (rec.recovered === 'payment_not_completed') return lib.genericError(res, 422, 'payment_not_completed', reqId);
      if (rec.recovered === 'no_order_payload') return lib.genericError(res, 502, 'no_order_payload', reqId);
      const _known = ['db_order_create_failed', 'refund_failed', 'db_completed_record_failed', 'payment_amount_mismatch'];
      return lib.genericError(res, 502, _known.indexOf(rec.reason) !== -1 ? rec.reason : 'db_order_create_failed', reqId);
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
      // PR #41: a replay whose completed record has NO server order id
      // is a paid-without-order case — backfill it now (create the
      // order, or refund when the listing is gone) instead of
      // answering ok:true with a null order id.
      if (lib.dbEnabled() && !stored.serverOrderId) {
        const rec = await release.recoverPaidWithoutOrder({ paymentId, buyerUid: me.uid, apiKey });
        if (rec.recovered === 'order_created' || rec.recovered === 'already') {
          const stored2 = await lib.getCompletedRecord(paymentId);
          return res.status(200).json({ ok: true, replayed: true, verified: stored2 || stored, serverOrderId: (stored2 && stored2.serverOrderId) || rec.serverOrderId || null });
        }
        if (rec.recovered === 'refunded') {
          // PR #59: a demo refund carries the demo code, not listing_sold.
          const _code = (rec.reason === 'demo_not_for_sale') ? 'demo_not_for_sale' : 'listing_sold';
          return res.status(409).json({ error: _code, requestId: reqId, refunded: true });
        }
        if (rec.recovered === 'no_order') {
          return res.status(200).json({ ok: true, replayed: true, verified: stored, serverOrderId: null });
        }
        return lib.genericError(res, 502, 'db_order_create_failed', reqId);
      }
      return res.status(200).json({ ok: true, replayed: true, verified: stored, serverOrderId: stored.serverOrderId || null });
    }

    // 2) Verify the payment against Pi's own record (B5).
    const v = await lib.verifyUserPayment(apiKey, me, paymentId, {
      requireApproved: true,
      requireNotCompleted: true,
      order: body.order || null,
    });
    // PR #41 (W1): the payment completed at Pi but storeCompletedRecord
    // never landed (an earlier attempt died between the Pi /complete
    // and the DB write) — verify with requireNotCompleted refuses it
    // (payment_already_completed). Re-verify WITHOUT that gate, store
    // the completed record, and continue to order creation — the Pi
    // /complete call is already done, never repeat it. A listing_sold
    // verdict here means the listing went while the payment was in
    // flight: ledger it and answer 409 + refundPending (the refund is
    // driven by the recover action / cron, not inline).
    let verified = null;
    let serverOrderId = null;
    let _w1Healed = false;
    let _v2 = null;
    if (!v.ok && v.code === 'payment_already_completed') {
      _v2 = await lib.verifyUserPayment(apiKey, me, paymentId, {
        requireApproved: true,
        requireNotCompleted: false,
        order: body.order || null,
      });
      if (!_v2.ok) {
        if (_v2.code === 'listing_sold') {
          let _amt = 0;
          try { const _pp = await lib.piGetPayment(apiKey, paymentId); _amt = (_pp && Number(_pp.amount)) || 0; } catch (_) {}
          try { await release.ledgerUpsert(paymentId, { payer_uid: me.uid, amount_pi: _amt, reason: 'listing_sold', status: 'pending', last_error: 'listing sold while payment was in flight (W1 heal)' }); } catch (_) {}
          return res.status(409).json({ error: 'listing_sold', requestId: reqId, refundPending: true });
        }
        // PR #59 (W1): the payment completed at Pi for a demo listing
        // — no order can ever be created; ledger it for the refund
        // path and answer the named 409 with refundPending.
        if (_v2.code === 'demo_not_for_sale') {
          let _amt = 0;
          try { const _pp = await lib.piGetPayment(apiKey, paymentId); _amt = (_pp && Number(_pp.amount)) || 0; } catch (_) {}
          try { await release.ledgerUpsert(paymentId, { payer_uid: me.uid, amount_pi: _amt, reason: 'demo_not_for_sale', status: 'pending', last_error: 'demo listing cannot be bought (W1 heal)' }); } catch (_) {}
          return res.status(409).json({ error: 'demo_not_for_sale', requestId: reqId, refundPending: true });
        }
        return lib.genericError(res, 422, _v2.code, reqId);
      }
      verified = lib.verifiedView(_v2.payment);
      serverOrderId = lib.newServerOrderId();
      verified.serverOrderId = serverOrderId;
      let _storedOk = false;
      try { _storedOk = await lib.storeCompletedRecord(paymentId, verified); } catch (_) { _storedOk = false; }
      if (!_storedOk) { try { _storedOk = await lib.storeCompletedRecord(paymentId, verified); } catch (_) { _storedOk = false; } }
      if (!_storedOk) {
        try { await release.ledgerUpsert(paymentId, { payer_uid: me.uid, amount_pi: verified.amount, reason: 'completed_record_failed', status: 'pending', last_error: 'storeCompletedRecord failed twice (W1 heal)' }); } catch (_) {}
        return lib.genericError(res, 502, 'db_completed_record_failed', reqId);
      }
      _w1Healed = true;
      // The money already moved: mark the coupon best-effort, never
      // fail the request on it (the recover path creates the order
      // without re-checking coupons — refusing here would strand the
      // buyer's money over a coupon).
      try { const _c = lib.orderCouponOf(body.order); if (_c) await lib.markCouponUsed(_c, me.uid, paymentId); } catch (_) {}
    } else if (!v.ok) {
      // PR #59: verify refused a demo listing before the Pi /complete
      // call — no money moved yet, so no refundPending on this 409.
      if (v.code === 'demo_not_for_sale') return res.status(409).json({ error: 'demo_not_for_sale', requestId: reqId });
      const status = v.code === 'payment_not_found' ? 404 : 422;
      return lib.genericError(res, status, v.code, reqId);
    }
    // The txid the client reports must be the one Pi recorded (when present).
    const _dto = _w1Healed ? _v2.payment : v.payment;
    if (_dto && _dto.transaction && _dto.transaction.txid && _dto.transaction.txid !== txid) {
      return lib.genericError(res, 422, 'payment_txid_mismatch', reqId);
    }
    if (!_w1Healed) {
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
      verified = lib.verifiedView(fresh || v.payment);
      // F4 (H4): the server mints the canonical order id; the frontend
      // stores it on the order and sends it back with every release call.
      serverOrderId = lib.newServerOrderId();
      verified.serverOrderId = serverOrderId;
      await lib.storeCompletedRecord(paymentId, verified);
    }
    // Plan B: the orders row (+ order_items + the 'paid' escrow event)
    // is created here, in one transaction, idempotent on pi_payment_id.
    // A replayed complete returns the ORIGINAL server order id. If the
    // DB write fails after Pi completed, the payment is completed at Pi
    // with no server order — PR #41 heals it: the failure is ledgers
    // (paid_without_order, migration 005) and the recover action /
    // replay backfill / cron sweep creates the order (or refunds).
    if (lib.dbEnabled()) {
      // PR #40 (B2-01): a listing sold between approve and complete
      // aborts the order inside dbCreateOrderRecord ('listing_sold').
      // Answer 409 + refundPending so the client shows "already sold"
      // (zAlreadySold) and knows a refund is coming — instead of a
      // generic 500/502. The Pi payment itself is already complete;
      // the refund is driven by the recover action / cron (never
      // inline — the 10s Hobby budget is already partly spent).
      // PR #41: retry the order write ONCE (idempotent — ON CONFLICT
      // DO NOTHING), then ledger the failure + answer 502 (not 500).
      let created = null;
      let _soldOut = false;
      let _demoOut = false;
      let _lastErr = null;
      for (let _a = 0; _a < 2 && !created && !_soldOut && !_demoOut; _a++) {
        try {
          created = await lib.dbCreateOrderRecord(paymentId, me.uid, body.order, verified.amount, serverOrderId);
        } catch (e) {
          _lastErr = e;
          if (e && e.message === 'listing_sold') _soldOut = true;
          // PR #59: the order write refused a demo listing (money
          // already moved at Pi) — ledger + 409 + refundPending, same
          // shape as the sold path.
          if (e && e.message === 'demo_not_for_sale') _demoOut = true;
        }
      }
      if (_soldOut) {
        try { await release.ledgerUpsert(paymentId, { payer_uid: me.uid, amount_pi: verified.amount, reason: 'listing_sold', status: 'pending', last_error: 'listing sold between approve and complete' }); } catch (_) {}
        return res.status(409).json({ error: 'listing_sold', requestId: reqId, refundPending: true });
      }
      if (_demoOut) {
        try { await release.ledgerUpsert(paymentId, { payer_uid: me.uid, amount_pi: verified.amount, reason: 'demo_not_for_sale', status: 'pending', last_error: 'demo listing cannot be bought' }); } catch (_) {}
        return res.status(409).json({ error: 'demo_not_for_sale', requestId: reqId, refundPending: true });
      }
      if (!created) {
        try { await release.ledgerUpsert(paymentId, { payer_uid: me.uid, amount_pi: verified.amount, reason: 'db_order_create_failed', status: 'pending', last_error: String((_lastErr && _lastErr.message) || 'dbCreateOrderRecord returned null') }); } catch (_) {}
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
