// Jiro — Pi payment approval (Vercel Serverless Function, Node.js)
// POST /api/payments/approve   { "paymentId": "...", "order": {...}? }
//   + Authorization: Bearer <Pi accessToken>
//
// Fixes (review 2026-11-26, B5): the old version only checked that /v2/me
// answered 200 and then approved whatever paymentId it was given — a tampered
// client could pay 0.01 Pi for a 100 Pi item. This version fetches the payment
// from Pi and verifies, before approving:
//   - the caller is the payment's payer (payment.user_uid === /v2/me uid)
//   - direction is user_to_app, amount > 0, not cancelled/approved/completed
//   - when the client sends an order payload, the Pi-recorded amount matches
//     the server-recomputed expected total (seeded catalog + server coupons)
// The verified payment summary is returned; the frontend must use it.
//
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
  if (await lib.checkRateLimit(req, res, 'approve')) return;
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
    if (!paymentId || typeof paymentId !== 'string') {
      return lib.genericError(res, 400, 'missing_payment_id', reqId);
    }
    // F1: a payment without an order payload cannot have its amount verified
    // — a tampered client could otherwise omit the order and pay anything.
    if (!body.order || typeof body.order !== 'object') {
      return lib.genericError(res, 400, 'missing_order', reqId);
    }

    // 1) Who is calling?
    const me = await lib.piGetMe(accessToken);
    if (!me) {
      return lib.genericError(res, 401, 'invalid_access_token', reqId);
    }

    // 2) Verify the payment against Pi's own record (B5).
    const v = await lib.verifyUserPayment(apiKey, me, paymentId, {
      requireNotApproved: true,
      requireNotCompleted: true,
      order: body.order || null,
    });
    if (!v.ok) {
      // PR #59: a demo listing is never for sale — 409 with the named
      // code, before the Pi approve call, so no escrow ever starts.
      if (v.code === 'demo_not_for_sale') return lib.genericError(res, 409, 'demo_not_for_sale', reqId);
      const status = v.code === 'payment_not_found' ? 404 : 422;
      return lib.genericError(res, status, v.code, reqId);
    }

    // F9 (P3): reserve the coupon at approve time (SET NX EX 3600, value =
    // paymentId) so two concurrent completions cannot both spend it. The
    // reservation is owned by THIS paymentId — verifyUserPayment knows
    // that and does not count it as used.
    const _coupon = lib.orderCouponOf(body.order);
    if (_coupon && !(await lib.couponReserve(_coupon, me.uid, paymentId))) {
      return lib.genericError(res, 422, 'coupon_already_used', reqId);
    }

    // 3) Approve with Pi using the Server API Key.
    const approval = await lib.withTimeout(fetch(
      lib.PI_API_BASE + '/payments/' + encodeURIComponent(paymentId) + '/approve',
      { method: 'POST', headers: lib.keyHeaders(apiKey) }
    ), 5000, 'pi-approve');
    if (!approval.ok) {
      return lib.genericError(res, 502, 'pi_approve_failed', reqId);
    }
    // F4 (C1/C3): store the verified payment + the server order record
    // in KV, so complete.js can create the escrow order from it and
    // incomplete.js can resume ONLY a payment this server already
    // verified (with its order, so the amount can be re-checked).
    const orderRec = lib.orderRecordFrom(paymentId, me.uid, body.order, v.payment.amount);
    await lib.storeApprovedRecord(paymentId, { paymentId, amount: v.payment.amount, order: body.order || null, buyerUid: me.uid, approvedAt: Date.now() });
    await lib.storeOrderRecord(paymentId, Object.assign({}, orderRec, { status: 'approved', approvedAt: Date.now() }));
    const fresh = await lib.piGetPayment(apiKey, paymentId);
    return res.status(200).json({
      ok: true,
      verified: fresh ? lib.verifiedView(fresh) : lib.verifiedView(v.payment),
    });
  } catch (err) {
    try { console.error('approve error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    // F9 (C6): a Pi timeout is retryable — answer 504 so the client
    // retries / resumes instead of treating it as a hard failure.
    if (err && err.code === 'pi_timeout') return lib.genericError(res, 504, 'pi_timeout', reqId);
    return lib.genericError(res, 500, 'server_error', reqId);
  }
};
