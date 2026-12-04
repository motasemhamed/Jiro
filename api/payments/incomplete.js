// Jiro — resume an incomplete Pi payment (Vercel Serverless Function, Node.js)
// POST /api/payments/incomplete   { "identifier": "...", "txid": "..." | null }
//   or { "paymentId": "...", "txid": ... }  +  Authorization: Bearer <Pi accessToken>
//
// Called by the frontend's onIncompletePaymentFound handler (Pi docs: "Send
// payment.identifier to your backend so it can complete the interrupted
// payment"). The Pi SDK calls that handler during Pi.authenticate when a
// previous payment never finished.
//
// - If the interrupted payment already has a txid (user signed, /complete
//   never ran): complete it with the Server API Key.
// - If it has no txid yet (approved, never signed): approve it again so the
//   user can sign; the normal createPayment completion flow then finishes it.
//
// Fixes (review 2026-11-26, B3 backend half): the old version read only
// `identifier`, but the frontend sent `{paymentId}` — every resume call
// failed with 400. This version accepts both names, and verifies the caller
// owns the payment before resuming it (the old version never checked).
//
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
  if (await lib.checkRateLimit(req, res, 'incomplete')) return;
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
    // B3: accept both field names (frontend fix in Group 3 sends `identifier`).
    const identifier = body.identifier || body.paymentId;
    const txid = body.txid || null;
    if (!identifier || typeof identifier !== 'string') {
      return lib.genericError(res, 400, 'missing_payment_id', reqId);
    }

    // 1) Who is calling?
    const me = await lib.piGetMe(accessToken);
    if (!me) {
      return lib.genericError(res, 401, 'invalid_access_token', reqId);
    }

    // 2) The interrupted payment must belong to the caller.
    const payment = await lib.piGetPayment(apiKey, identifier);
    if (!payment) {
      return lib.genericError(res, 404, 'payment_not_found', reqId);
    }
    if (payment.user_uid !== me.uid) {
      return lib.genericError(res, 422, 'payment_user_mismatch', reqId);
    }
    if (payment.direction && payment.direction !== 'user_to_app') {
      return lib.genericError(res, 422, 'payment_wrong_direction', reqId);
    }
    // F4 (C3): a cancelled payment is never resumed.
    const pst = payment.status || {};
    if (pst.cancelled || pst.user_cancelled) {
      return lib.genericError(res, 422, 'payment_cancelled', reqId);
    }

    // PR #41 (W1 / D3-12): the payment already completed at Pi but
    // the server never recorded it (storeCompletedRecord / the order
    // write died mid-flight) — the verify below would refuse it with
    // payment_already_completed. Heal it now: recoverPaidWithoutOrder
    // stores the completed record and creates the order (or refunds
    // when the listing is gone). No txid needed — the Pi DTO proves
    // completion. A payment that already has its order answers
    // 'already' with the real server order id (idempotent resume).
    if (pst.developer_completed) {
      const rec = await release.recoverPaidWithoutOrder({ paymentId: identifier, buyerUid: me.uid, apiKey });
      if (rec.recovered === 'order_created' || rec.recovered === 'already') {
        const comp = await lib.getCompletedRecord(identifier);
        return res.status(200).json({ ok: true, resumed: 'complete', verified: comp || lib.verifiedView(payment), serverOrderId: rec.serverOrderId || (comp && comp.serverOrderId) || null });
      }
      if (rec.recovered === 'refunded') {
        // PR #59: a demo refund carries the demo code, not listing_sold.
        const _code = (rec.reason === 'demo_not_for_sale') ? 'demo_not_for_sale' : 'listing_sold';
        return res.status(409).json({ error: _code, requestId: reqId, refunded: true });
      }
      if (rec.recovered === 'no_order') {
        return res.status(200).json({ ok: true, resumed: 'complete', verified: lib.verifiedView(payment), serverOrderId: null });
      }
      return lib.genericError(res, 502, 'db_order_create_failed', reqId);
    }

    // 3) Resume: complete when a txid exists, approve when it does not.
    // F4 (C3): the complete path runs ONLY for a payment approve.js
    // already verified (its order is stored in KV). Without that record
    // the amount cannot be checked — the old code completed any txid and
    // two incomplete calls bypassed complete.js's amount check entirely.
    // The approve path (no txid yet) only lets the user sign; the money
    // still moves through /complete, which verifies the amount.
    if (!txid) {
      if (pst.developer_approved) {
        const fresh0 = await lib.piGetPayment(apiKey, identifier);
        return res.status(200).json({ ok: true, resumed: 'approved', verified: fresh0 ? lib.verifiedView(fresh0) : lib.verifiedView(payment) });
      }
      const upstream = await lib.withTimeout(fetch(
        lib.PI_API_BASE + '/payments/' + encodeURIComponent(identifier) + '/approve',
        { method: 'POST', headers: lib.keyHeaders(apiKey, true), body: JSON.stringify({}) }
      ), 5000, 'pi-approve');
      if (!upstream.ok) {
        return lib.genericError(res, 502, 'pi_resume_failed', reqId);
      }
      // Record the approval WITHOUT an order (amount unverified): a later
      // complete via this endpoint is refused — the order must go through
      // /complete, which verifies it. (approve.js stores the order.)
      await lib.storeApprovedRecord(identifier, { paymentId: identifier, amount: payment.amount, order: null, buyerUid: me.uid, approvedAt: Date.now(), viaIncomplete: true });
      const freshA = await lib.piGetPayment(apiKey, identifier);
      return res.status(200).json({ ok: true, resumed: 'approve', verified: freshA ? lib.verifiedView(freshA) : lib.verifiedView(payment) });
    }
    const apprRec = await lib.getApprovedRecord(identifier);
    if (!apprRec || !apprRec.order) {
      return lib.genericError(res, 422, 'payment_not_verified_for_resume', reqId);
    }
    const v = await lib.verifyUserPayment(apiKey, me, identifier, {
      requireApproved: true,
      requireNotCompleted: true,
      order: apprRec.order,
    });
    if (!v.ok) {
      // PR #59: verify refused a demo listing before the Pi /complete
      // call — no money moved yet, so no refundPending on this 409.
      if (v.code === 'demo_not_for_sale') return res.status(409).json({ error: 'demo_not_for_sale', requestId: reqId });
      const status = v.code === 'payment_not_found' ? 404 : 422;
      return lib.genericError(res, status, v.code, reqId);
    }
    if (v.payment.transaction && v.payment.transaction.txid && v.payment.transaction.txid !== txid) {
      return lib.genericError(res, 422, 'payment_txid_mismatch', reqId);
    }
    // F9 (P3): persist the coupon BEFORE the Pi complete call (same
    // reason as complete.js — a rejection after the payment completes
    // would leave money moved with an error answer).
    const _couponPre = lib.orderCouponOf(apprRec.order);
    if (_couponPre && !(await lib.markCouponUsed(_couponPre, me.uid, identifier))) {
      return lib.genericError(res, 422, 'coupon_already_used', reqId);
    }
    const upstream = await lib.withTimeout(fetch(
      lib.PI_API_BASE + '/payments/' + encodeURIComponent(identifier) + '/complete',
      { method: 'POST', headers: lib.keyHeaders(apiKey, true), body: JSON.stringify({ txid }) }
    ), 5000, 'pi-complete');
    if (!upstream.ok) {
      return lib.genericError(res, 502, 'pi_resume_failed', reqId);
    }
    const fresh = await lib.piGetPayment(apiKey, identifier);
    const verified = lib.verifiedView(fresh || v.payment);
    let serverOrderId = lib.newServerOrderId();
    verified.serverOrderId = serverOrderId;
    await lib.storeCompletedRecord(identifier, verified);
    // Plan B: the orders row (+ items + 'paid' event) — same as
    // complete.js. PR #41: a failure here after Pi completed is
    // ledgered (paid_without_order) and healed by the recover action
    // / replay backfill / cron sweep — the buyer no longer recovers
    // only locally via mine.js.
    if (lib.dbEnabled()) {
      // PR #40 (B2-01): same listing_sold mapping as complete.js — a
      // listing sold between approve and this resume aborts the order
      // and answers 409 + refundPending instead of a generic 500/502.
      // PR #41: retry the order write ONCE, then ledger + 502.
      let created = null;
      let _soldOut = false;
      let _demoOut = false;
      let _lastErr = null;
      for (let _a = 0; _a < 2 && !created && !_soldOut && !_demoOut; _a++) {
        try {
          created = await lib.dbCreateOrderRecord(identifier, me.uid, apprRec.order, verified.amount, serverOrderId);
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
        try { await release.ledgerUpsert(identifier, { payer_uid: me.uid, amount_pi: verified.amount, reason: 'listing_sold', status: 'pending', last_error: 'listing sold between approve and resume' }); } catch (_) {}
        return res.status(409).json({ error: 'listing_sold', requestId: reqId, refundPending: true });
      }
      if (_demoOut) {
        try { await release.ledgerUpsert(identifier, { payer_uid: me.uid, amount_pi: verified.amount, reason: 'demo_not_for_sale', status: 'pending', last_error: 'demo listing cannot be bought' }); } catch (_) {}
        return res.status(409).json({ error: 'demo_not_for_sale', requestId: reqId, refundPending: true });
      }
      if (!created) {
        try { await release.ledgerUpsert(identifier, { payer_uid: me.uid, amount_pi: verified.amount, reason: 'db_order_create_failed', status: 'pending', last_error: String((_lastErr && _lastErr.message) || 'dbCreateOrderRecord returned null') }); } catch (_) {}
        return lib.genericError(res, 502, 'db_order_create_failed', reqId);
      }
      if (created.serverOrderId !== serverOrderId) {
        serverOrderId = created.serverOrderId;
        verified.serverOrderId = serverOrderId;
      }
    }
    const orderRec = lib.orderRecordFrom(identifier, me.uid, apprRec.order, verified.amount);
    await lib.storeOrderRecord(identifier, Object.assign({}, orderRec, { status: 'completed', serverOrderId, completedAt: Date.now() }));
    await lib.recordSellerSale(identifier, apprRec.order);
    // F9 (P3): the coupon was already persisted (checked) before the Pi
    // complete call above — no post-complete mark here.
    return res.status(200).json({ ok: true, resumed: 'complete', verified, serverOrderId });
  } catch (err) {
    try { console.error('incomplete error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    // F9 (C6): a Pi timeout is retryable — answer 504 so the client
    // retries / resumes instead of treating it as a hard failure.
    if (err && err.code === 'pi_timeout') return lib.genericError(res, 504, 'pi_timeout', reqId);
    return lib.genericError(res, 500, 'server_error', reqId);
  }
};
