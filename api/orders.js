// Jiro — server ship / deliver for DB orders (Plan B).
// POST /api/orders {action, orderId, carrier, trackingNumber}
//   + Authorization: Bearer <Pi accessToken>
// GET  /api/orders + Authorization: Bearer <Pi accessToken>
//   The caller's orders (buyer OR seller), latest first, cap 50.
//   READ ONLY: moves no money and changes no state. Lets the seller's
//   device see an incoming order and the buyer's device learn the
//   delivered status, so the order-card buttons appear on the right
//   device at the right time (Phase 2 catalog + order sync).
//
// The missing path the Plan B cutover left open: no endpoint ever called
// transitionOrder() for ship or deliver, so a DB order stayed escrow_paid
// forever — buyer confirm-receipt hit invalid_transition, the cron never
// found due orders, and the ratings form never showed on real orders.
//
//   action "ship": escrow_paid -> shipped. Caller must be the order's
//     seller or an admin. carrier + trackingNumber are required and are
//     written to the order row BEFORE transition_order() runs — the state
//     machine reads them from the row and raises missing_tracking without
//     them (same transaction, so a refused transition rolls the write back).
//   action "deliver": shipped -> delivered. Caller must be the order's
//     seller or an admin. The state machine sets delivered_at and
//     release_at (delivery + 5 days); the buyer confirm and the cron
//     release can then run. The seller taps this when the carrier's app
//     shows delivered.
//   orderId is the order's server_order_id (what the frontend knows from
//     complete.js). The dispute-open server path is NOT here — it belongs
//     to the F11 AI arbitration build.
//
// Plan B: orders live in Postgres only. Without DATABASE_URL the endpoint
// answers 500 server_not_configured.
const lib = require('./payments/_lib.js');
const db = require('./payments/_db.js');

const MAX_TRACKING_LEN = 200;

async function handleGet(req, res, reqId) {
  // GET /api/orders — the caller's orders (buyer OR seller), latest
  // first, cap 50. READ ONLY: moves no money and changes no state.
  // The frontend merges these into its local orders by serverOrderId so
  // the seller's device sees the incoming order (with its ship button)
  // and the buyer's device learns the delivered status (with its
  // confirm button). buyerFee is derived from the server amounts
  // (total = display + buyerFee + shipping + insurance - discount).
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  // Phase 2: any authenticated caller is a real user — keep the admin
  // users list fresh (buyers who never publish a listing count too).
  if (lib.dbEnabled()) {
    await lib.dbUpsertUser(me.uid, me.username || null);
  }
  const rows = await db.query(
    'SELECT o.*, l.title AS listing_title, ' +
    'bu.pi_username AS buyer_username, su.pi_username AS seller_username ' +
    'FROM orders o LEFT JOIN listings l ON l.id = o.listing_id ' +
    'LEFT JOIN users bu ON bu.pi_uid = o.buyer_uid ' +
    'LEFT JOIN users su ON su.pi_uid = o.seller_uid ' +
    'WHERE o.buyer_uid = $1 OR o.seller_uid = $1 ' +
    'ORDER BY o.created_at DESC LIMIT 50',
    [String(me.uid)]);
  const out = rows.map((o) => {
    const total = lib.round2(Number(o.amount_total_pi));
    const sellerShare = lib.round2(Number(o.amount_seller_pi));
    const shipping = lib.round2(Number(o.shipping_pi) || 0);
    const insurance = lib.round2(Number(o.insurance_pi) || 0);
    const discount = lib.round2(Number(o.discount_pi) || 0);
    const pricePi = sellerShare > 0 ? lib.round2(sellerShare / 0.95) : 0;
    const displayPrice = lib.round2(pricePi * 1.05);
    const buyerFee = lib.round2(total - displayPrice - shipping - insurance + discount);
    return {
      serverOrderId: String(o.server_order_id),
      status: o.status,
      amountTotal: total,
      amountSeller: sellerShare,
      shipping: shipping,
      buyerFee: buyerFee < 0 ? 0 : buyerFee,
      insurance: insurance,
      discount: discount,
      listingId: String(o.listing_id),
      listingTitle: o.listing_title || null,
      buyerUid: String(o.buyer_uid),
      buyerName: o.buyer_username || null,
      sellerUid: String(o.seller_uid),
      sellerName: o.seller_username || null,
      trackingCarrier: o.tracking_carrier || null,
      trackingNumber: o.tracking_number || null,
      trackingRecordedAt: o.tracking_recorded_at ? new Date(o.tracking_recorded_at).toISOString() : null,
      shippedAt: o.shipped_at ? new Date(o.shipped_at).toISOString() : null,
      shipDeadlineAt: o.ship_deadline_at ? new Date(o.ship_deadline_at).toISOString() : null,
      deliveredAt: o.delivered_at ? new Date(o.delivered_at).toISOString() : null,
      releaseAt: o.release_at ? new Date(o.release_at).toISOString() : null,
      createdAt: o.created_at ? new Date(o.created_at).toISOString() : null,
      paymentId: o.pi_payment_id || null,
    };
  });
  return res.status(200).json({ ok: true, orders: out, requestId: reqId });
}

async function handlePost(req, res, reqId) {
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const body = req.body || {};
  const action = body.action;
  const orderId = body.orderId;
  if (action !== 'ship' && action !== 'deliver') {
    return lib.genericError(res, 400, 'bad_action', reqId);
  }
  if (!lib.isValidPiUid(orderId)) {
    return lib.genericError(res, 400, 'bad_order_id', reqId);
  }
  const carrier = typeof body.carrier === 'string' ? body.carrier.trim() : '';
  const trackingNumber = typeof body.trackingNumber === 'string' ? body.trackingNumber.trim() : '';
  if (action === 'ship') {
    if (!carrier || !trackingNumber) {
      return lib.genericError(res, 400, 'missing_tracking', reqId);
    }
    if (carrier.length > MAX_TRACKING_LEN || trackingNumber.length > MAX_TRACKING_LEN) {
      return lib.genericError(res, 400, 'bad_tracking', reqId);
    }
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  let result;
  try {
    result = await db.withTx(async (tx) => {
      const order = await tx.queryOne(
        'SELECT id, server_order_id, buyer_uid, seller_uid, status, network ' +
        'FROM orders WHERE server_order_id = $1',
        [orderId]);
      if (!order) return { error: [404, 'order_not_found'] };
      if (order.network !== db.network()) return { error: [422, 'wrong_network'] };
      const isSeller = order.seller_uid === me.uid;
      const isAdmin = lib.isAdminUsername(me.username);
      if (!isSeller && !isAdmin) return { error: [403, 'not_a_party'] };
      const actorRole = isAdmin ? 'admin' : 'seller';
      if (action === 'ship') {
        // Write the tracking FIRST: transition_order() reads it from the
        // row. Same transaction — a refused transition rolls this back.
        await tx.query(
          'UPDATE orders SET tracking_carrier = $1, tracking_number = $2, ' +
          'tracking_recorded_by_uid = $3, tracking_recorded_at = now() WHERE id = $4',
          [carrier, trackingNumber, me.uid, order.id]);
        const status = await db.transitionOrder(tx, {
          orderId: order.id,
          toStatus: 'shipped',
          actorUid: me.uid,
          actorRole: actorRole,
          detail: { carrier: carrier, trackingNumber: trackingNumber },
        });
        const after = await tx.queryOne(
          'SELECT status, shipped_at, ship_deadline_at, tracking_carrier, tracking_number ' +
          'FROM orders WHERE id = $1',
          [order.id]);
        return { status: status, row: after };
      }
      const status = await db.transitionOrder(tx, {
        orderId: order.id,
        toStatus: 'delivered',
        actorUid: me.uid,
        actorRole: actorRole,
        detail: {},
      });
      const after = await tx.queryOne(
        'SELECT status, delivered_at, release_at FROM orders WHERE id = $1',
        [order.id]);
      return { status: status, row: after };
    });
  } catch (err) {
    // The state machine raises P0001 with a coded message (see _db.js
    // transitionCode): surface the code, never the raw SQL text.
    const code = db.transitionCode(err);
    if (code === 'missing_tracking') {
      return lib.genericError(res, 400, 'missing_tracking', reqId);
    }
    if (code === 'invalid_transition' || code === 'invalid_actor') {
      return lib.genericError(res, 409, code, reqId);
    }
    if (code === 'order_not_found') {
      return lib.genericError(res, 404, 'order_not_found', reqId);
    }
    try { console.error('orders error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    return lib.genericError(res, 500, 'server_error', reqId);
  }
  if (result.error) {
    return lib.genericError(res, result.error[0], result.error[1], reqId);
  }
  const row = result.row || {};
  const out = {
    ok: true,
    orderId: orderId,
    status: result.status,
    carrier: row.tracking_carrier || null,
    trackingNumber: row.tracking_number || null,
    shippedAt: row.shipped_at ? new Date(row.shipped_at).toISOString() : null,
    shipDeadlineAt: row.ship_deadline_at ? new Date(row.ship_deadline_at).toISOString() : null,
    deliveredAt: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
    releaseAt: row.release_at ? new Date(row.release_at).toISOString() : null,
    requestId: reqId,
  };
  return res.status(200).json(out);
}

module.exports = async (req, res) => {
  if (lib.applyCors(req, res)) return;
  const reqId = lib.newRequestId();
  if (!lib.dbEnabled()) {
    return lib.genericError(res, 500, 'server_not_configured', reqId);
  }
  // F5: rate limiting (per endpoint + client IP; 429 + Retry-After).
  if (await lib.checkRateLimit(req, res, 'orders')) return;
  try {
    if (req.method === 'POST') {
      return handlePost(req, res, reqId);
    }
    if (req.method === 'GET') {
      return handleGet(req, res, reqId);
    }
    return lib.genericError(res, 405, 'method_not_allowed', reqId);
  } catch (err) {
    try { console.error('orders error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    return lib.genericError(res, 500, 'server_error', reqId);
  }
};
