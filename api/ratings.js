// Jiro — two-way star ratings + public reputation (F11 / M7, design
// workspace/goals/jiro-used-items-marketplace/files/jiro-ratings-reputation-design-2026-11-28.md)
//
// POST /api/ratings  {orderId, stars, comment} + Authorization: Bearer <Pi accessToken>
//   orderId is the order's server_order_id (what the frontend knows from complete.js).
//   Enforced server-side: caller is a party (buyer or seller) of the order,
//   order status is released or resolved_partial, stars is an integer 1-5,
//   comment is at most 300 characters, at most one rating per order per
//   side (UNIQUE(order_id, rater_uid) is the backstop), and the rating
//   deadline has not passed.
//   Deadline (design §2.4, edge settled 2026-11-29): the dispute window
//   ends at release_at (delivery + 5 days). When a deal completes by
//   auto-release at the very end of the window there would be no rating
//   time left, so the deadline is max(release_at, completed_at + 24h):
//   a short grace that applies ONLY when completion lands at/after the
//   window end; it never extends a window that still has time left.
//   completed_at is the order_events row that moved the order to
//   released/resolved_partial (orders.updated_at as fallback).
//
// GET  /api/ratings?uid=<36-char Pi uid>
//   Public reputation profile, no auth (design Appendix A + §3.1):
//   stars overall / as seller / as buyer, deals total + successful,
//   seriousness %, tier, disputes total / won / lost / open, latest 10
//   ratings with rater name + role + listing title. "In their favour"
//   is literal from the arbitration decision: release = for the seller,
//   refund = for the buyer, partial = shared fault (counts for neither).
//   A uid with no history returns empty aggregates — the frontend shows
//   "No trading history yet" and never invents a score.
//
// GET  /api/ratings?listingId=<36-char listing uuid>
//   Public buyer reviews for one listing, no auth (PR #32, Amazon-style
//   product page): the buyer-side ratings (role buyer_rates_seller)
//   left on completed orders of that listing, newest first, with the
//   average + count. A listing with no completed orders / no reviews
//   returns an empty list — the frontend shows "No reviews for this
//   product yet" and never invents a score. Seed test orders excluded.
//
// GET  /api/ratings?orderId=<server order uuid> + Authorization: Bearer <Pi accessToken>
//   The caller's rating state for one order: {canRate, reason,
//   deadlineAt, completedAt, myRating}. Drives the rating form's
//   visibility server-side; fail-closed (any error hides the form).
//   reason is one of: not_completed | already_rated | window_closed
//   | test_order (a Plan B seed test order — never rateable).
//
// Plan B seed (2026-11-29): a test order (pi_payment_id 'test-seed:…')
// is not a real deal. POST refuses it (422 test_order), the order-state
// read answers canRate false, and the public profile aggregates (deals
// + disputes) exclude test orders — a seeded lifecycle test must never
// touch anyone's reputation.
//
// Plan B: ratings live in Postgres only. Without DATABASE_URL the
// endpoint answers 500 server_not_configured (the local fallback in
// index.html stays read-only and never invents ratings).
const lib = require('./payments/_lib.js');
const db = require('./payments/_db.js');

const COMPLETED = ['released', 'resolved_partial'];
const GRACE_MS = 24 * 3600 * 1000; // §2.4 grace, only when completion lands at/after the window end

function ratingDeadline(order) {
  // order.release_at (window end) and order.completed_at are Date
  // objects or null (the pg driver returns TIMESTAMPTZ as Date).
  const completedMs = order.completed_at ? new Date(order.completed_at).getTime()
    : (order.updated_at ? new Date(order.updated_at).getTime() : Date.now());
  const graceEnd = completedMs + GRACE_MS;
  if (order.release_at) {
    return new Date(Math.max(new Date(order.release_at).getTime(), graceEnd));
  }
  return new Date(graceEnd);
}

function ratingTier(deals, successful, disputed) {
  // Same thresholds as classifyUser() in index.html; stars are NOT in
  // the tier formula in v1 (design §11, settled 2026-11-29).
  const rate = deals > 0 ? Math.round((successful / deals) * 100) : 100;
  if (disputed >= 3 || rate < 50) return 'dispute_history';
  if (rate >= 97 && deals >= 10) return 'distinguished';
  if (rate >= 90) return 'excellent';
  if (rate >= 75) return 'good';
  return 'hesitant';
}

async function loadOrder(client, serverOrderId) {
  return client.queryOne(
    'SELECT o.id, o.server_order_id, o.buyer_uid, o.seller_uid, o.status, ' +
    'o.release_at, o.updated_at, o.pi_payment_id, ' +
    '(SELECT MAX(e.created_at) FROM order_events e ' +
    ' WHERE e.order_id = o.id AND e.to_status IN (\'released\', \'resolved_partial\')) AS completed_at ' +
    'FROM orders o WHERE o.server_order_id = $1',
    [serverOrderId]);
}

async function handlePost(req, res, reqId) {
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const body = req.body || {};
  const orderId = body.orderId;
  const stars = body.stars;
  const commentRaw = typeof body.comment === 'string' ? body.comment : '';
  if (!lib.isValidPiUid(orderId)) {
    return lib.genericError(res, 400, 'bad_order_id', reqId);
  }
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
    return lib.genericError(res, 400, 'invalid_stars', reqId);
  }
  const comment = commentRaw.trim();
  if ([...comment].length > 300) {
    return lib.genericError(res, 400, 'comment_too_long', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  const raterUid = me.uid;
  const result = await db.withTx(async (tx) => {
    const order = await loadOrder(tx, orderId);
    if (!order) return { error: [404, 'order_not_found'] };
    const isBuyer = order.buyer_uid === raterUid;
    const isSeller = order.seller_uid === raterUid;
    if (!isBuyer && !isSeller) return { error: [403, 'not_a_party'] };
    // Plan B seed: a test order is not a real deal — it must never
    // earn a rating (the form hides: handleGetOrderState answers
    // canRate false, reason 'test_order').
    if (lib.isTestPaymentId(order.pi_payment_id)) return { error: [422, 'test_order'] };
    if (!COMPLETED.includes(order.status)) return { error: [422, 'order_not_completed'] };
    const deadline = ratingDeadline(order);
    if (Date.now() > deadline.getTime()) return { error: [422, 'rating_window_closed'] };
    const existing = await tx.queryOne(
      'SELECT id FROM ratings WHERE order_id = $1 AND rater_uid = $2',
      [order.id, raterUid]);
    if (existing) return { error: [409, 'already_rated'] };
    const role = isBuyer ? 'buyer_rates_seller' : 'seller_rates_buyer';
    const rateeUid = isBuyer ? order.seller_uid : order.buyer_uid;
    const inserted = await tx.queryOne(
      'INSERT INTO ratings (order_id, rater_uid, ratee_uid, role, stars, comment) ' +
      'VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, stars, comment, created_at',
      [order.id, raterUid, rateeUid, role, stars, comment]);
    return { rating: inserted, role: role, rateeUid: rateeUid, deadlineAt: deadline };
  });
  if (result.error) {
    return lib.genericError(res, result.error[0], result.error[1], reqId);
  }
  return res.status(200).json({
    ok: true,
    rating: {
      orderId: orderId,
      stars: result.rating.stars,
      comment: result.rating.comment,
      role: result.role,
      rateeUid: result.rateeUid,
      createdAt: result.rating.created_at,
    },
    requestId: reqId,
  });
}

async function handleGetProfile(req, res, reqId) {
  const uid = req.query.uid;
  if (!lib.isValidPiUid(uid)) {
    return lib.genericError(res, 400, 'bad_uid', reqId);
  }
  const user = await db.queryOne(
    'SELECT pi_uid, pi_username, display_name, is_verified_seller, created_at FROM users WHERE pi_uid = $1',
    [uid]);
  const starRows = await db.query(
    'SELECT role, ROUND(AVG(stars)::numeric, 1) AS avg, COUNT(*)::int AS n ' +
    'FROM ratings WHERE ratee_uid = $1 GROUP BY role',
    [uid]);
  const overallRow = await db.queryOne(
    'SELECT ROUND(AVG(stars)::numeric, 1) AS avg, COUNT(*)::int AS n ' +
    'FROM ratings WHERE ratee_uid = $1',
    [uid]);
  const dealRow = await db.queryOne(
    'SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = \'released\')::int AS successful ' +
    "FROM orders WHERE (buyer_uid = $1 OR seller_uid = $1) AND status <> 'cancelled' " +
    "AND pi_payment_id NOT LIKE 'test-seed:%'",
    [uid]);
  // Midpoint feedback: seller-only fulfilment record (the deals count
  // above mixes buyer+seller). Completed = released to this seller.
  const sellerDealRow = await db.queryOne(
    'SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = \'released\')::int AS successful, ' +
    'COUNT(*) FILTER (WHERE status IN (\'disputed\', \'partial_refund\'))::int AS disputed ' +
    "FROM orders WHERE seller_uid = $1 AND status <> 'cancelled' " +
    "AND pi_payment_id NOT LIKE 'test-seed:%'",
    [uid]);
  const disputeRows = await db.query(
    'SELECT d.decision, d.status, (o.buyer_uid = $1) AS is_buyer ' +
    'FROM disputes d JOIN orders o ON o.id = d.order_id ' +
    "WHERE (o.buyer_uid = $1 OR o.seller_uid = $1) AND o.pi_payment_id NOT LIKE 'test-seed:%'",
    [uid]);
  const latest = await db.query(
    'SELECT r.stars, r.comment, r.role, r.created_at, ' +
    'u.pi_username AS rater_username, u.display_name AS rater_name, ' +
    'l.title AS listing_title ' +
    'FROM ratings r ' +
    'LEFT JOIN users u ON u.pi_uid = r.rater_uid ' +
    'JOIN orders o ON o.id = r.order_id ' +
    'LEFT JOIN listings l ON l.id = o.listing_id ' +
    'WHERE r.ratee_uid = $1 ORDER BY r.created_at DESC LIMIT 10',
    [uid]);
  let asSeller = { avg: null, count: 0 };
  let asBuyer = { avg: null, count: 0 };
  for (const row of starRows) {
    const avg = row.avg === null ? null : Number(row.avg);
    if (row.role === 'buyer_rates_seller') asSeller = { avg: avg, count: row.n };
    else if (row.role === 'seller_rates_buyer') asBuyer = { avg: avg, count: row.n };
  }
  const totalStars = asSeller.count + asBuyer.count;
  const overall = totalStars === 0 ? { avg: null, count: 0 }
    : { avg: overallRow && overallRow.avg !== null ? Number(overallRow.avg) : null, count: totalStars };
  let won = 0;
  let lost = 0;
  let open = 0;
  for (const row of disputeRows) {
    if (row.status === 'open') { open++; continue; }
    if (row.decision === 'partial') continue; // shared fault: counts for neither
    // Literal from the decision: release = for the seller, refund = for the buyer.
    const forSeller = row.decision === 'release';
    const wonByMe = forSeller ? !row.is_buyer : row.is_buyer;
    if (wonByMe) won++; else lost++;
  }
  const dealsTotal = dealRow ? dealRow.total : 0;
  const dealsSuccessful = dealRow ? dealRow.successful : 0;
  const seriousness = dealsTotal > 0 ? Math.round((dealsSuccessful / dealsTotal) * 100) : null;
  const disputesTotal = disputeRows.length;
  return res.status(200).json({
    ok: true,
    profile: {
      uid: uid,
      name: user ? (user.pi_username || user.display_name || null) : null,
      verified: user ? !!user.is_verified_seller : false,
      memberSince: user && user.created_at ? new Date(user.created_at).toISOString() : null,
      stars: { overall: overall, asSeller: asSeller, asBuyer: asBuyer },
      deals: { total: dealsTotal, successful: dealsSuccessful },
      sellerDeals: { total: sellerDealRow ? sellerDealRow.total : 0, successful: sellerDealRow ? sellerDealRow.successful : 0, disputed: sellerDealRow ? sellerDealRow.disputed : 0 },
      seriousness: seriousness,
      tier: ratingTier(dealsTotal, dealsSuccessful, disputesTotal),
      disputes: { total: disputesTotal, won: won, lost: lost, open: open },
      latest: latest.map((r) => ({
        stars: r.stars,
        comment: r.comment || '',
        role: r.role,
        raterRole: r.role === 'buyer_rates_seller' ? 'buyer' : 'seller',
        raterName: r.rater_username ? ('@' + r.rater_username) : (r.rater_name || null),
        listingTitle: r.listing_title || null,
        at: r.created_at ? new Date(r.created_at).toISOString() : null,
      })),
    },
    requestId: reqId,
  });
}

async function handleGetListingReviews(req, res, reqId) {
  // PR #32: public buyer reviews for ONE listing, no auth — the same
  // public reputation data as the profile, scoped to a listing id
  // instead of a seller uid. Only buyer-side ratings on completed
  // orders of that listing, newest first. The profile endpoint cannot
  // serve this: its latest list is capped at 10 seller-wide and
  // carries only the listing title, so same-title listings would
  // share reviews and a listing's reviews could be pushed out.
  const listingId = req.query.listingId;
  if (!lib.isValidPiUid(listingId)) {
    return lib.genericError(res, 400, 'bad_listing_id', reqId);
  }
  const rows = await db.query(
    'SELECT r.stars, r.comment, r.created_at, ' +
    'u.pi_username AS rater_username, u.display_name AS rater_name ' +
    'FROM ratings r JOIN orders o ON o.id = r.order_id ' +
    'LEFT JOIN users u ON u.pi_uid = r.rater_uid ' +
    "WHERE o.listing_id = $1 AND r.role = 'buyer_rates_seller' " +
    "AND o.status IN ('released', 'resolved_partial') " +
    "AND o.pi_payment_id NOT LIKE 'test-seed:%' ORDER BY r.created_at DESC LIMIT 50",
    [listingId]);
  const avgRow = await db.queryOne(
    'SELECT ROUND(AVG(r.stars)::numeric, 1) AS avg, COUNT(*)::int AS n ' +
    'FROM ratings r JOIN orders o ON o.id = r.order_id ' +
    "WHERE o.listing_id = $1 AND r.role = 'buyer_rates_seller' " +
    "AND o.status IN ('released', 'resolved_partial') " +
    "AND o.pi_payment_id NOT LIKE 'test-seed:%'",
    [listingId]);
  return res.status(200).json({
    ok: true,
    listingId: listingId,
    average: avgRow && avgRow.avg !== null ? Number(avgRow.avg) : null,
    count: avgRow ? avgRow.n : 0,
    reviews: rows.map((r) => ({
      stars: r.stars,
      comment: r.comment || '',
      raterName: r.rater_username ? ('@' + r.rater_username) : (r.rater_name || null),
      at: r.created_at ? new Date(r.created_at).toISOString() : null,
    })),
    requestId: reqId,
  });
}

async function handleGetOrderState(req, res, reqId) {
  const orderId = req.query.orderId;
  if (!lib.isValidPiUid(orderId)) {
    return lib.genericError(res, 400, 'bad_order_id', reqId);
  }
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  const order = await loadOrder(db, orderId);
  if (!order) {
    return lib.genericError(res, 404, 'order_not_found', reqId);
  }
  const isBuyer = order.buyer_uid === me.uid;
  const isSeller = order.seller_uid === me.uid;
  if (!isBuyer && !isSeller) {
    return lib.genericError(res, 403, 'not_a_party', reqId);
  }
  const myRating = await db.queryOne(
    'SELECT stars, comment, created_at FROM ratings WHERE order_id = $1 AND rater_uid = $2',
    [order.id, me.uid]);
  const deadline = ratingDeadline(order);
  let canRate = false;
  let reason = null;
  if (lib.isTestPaymentId(order.pi_payment_id)) {
    // Plan B seed: a test order is not a real deal — no rating form.
    // The frontend hides the form for any canRate false, so the new
    // reason needs no i18n string.
    reason = 'test_order';
  } else if (!COMPLETED.includes(order.status)) {
    reason = 'not_completed';
  } else if (myRating) {
    reason = 'already_rated';
  } else if (Date.now() > deadline.getTime()) {
    reason = 'window_closed';
  } else {
    canRate = true;
  }
  return res.status(200).json({
    ok: true,
    orderId: orderId,
    status: order.status,
    canRate: canRate,
    reason: reason,
    deadlineAt: deadline.toISOString(),
    completedAt: order.completed_at ? new Date(order.completed_at).toISOString() : null,
    myRating: myRating ? {
      stars: myRating.stars,
      comment: myRating.comment || '',
      createdAt: myRating.created_at ? new Date(myRating.created_at).toISOString() : null,
    } : null,
    requestId: reqId,
  });
}

module.exports = async (req, res) => {
  if (lib.applyCors(req, res)) return;
  const reqId = lib.newRequestId();
  if (!lib.dbEnabled()) {
    return lib.genericError(res, 500, 'server_not_configured', reqId);
  }
  // F5: rate limiting (per endpoint + client IP; 429 + Retry-After).
  if (await lib.checkRateLimit(req, res, 'ratings')) return;
  try {
    if (req.method === 'POST') {
      return await handlePost(req, res, reqId);
    }
    if (req.method === 'GET') {
      const q = req.query || {};
      if (q.orderId) return await handleGetOrderState(req, res, reqId);
      if (q.listingId) return await handleGetListingReviews(req, res, reqId);
      if (q.uid) return await handleGetProfile(req, res, reqId);
      return lib.genericError(res, 400, 'bad_request', reqId);
    }
    return lib.genericError(res, 405, 'method_not_allowed', reqId);
  } catch (err) {
    // UNIQUE(order_id, rater_uid) backstop: a race between two submits
    // is a duplicate, not a server error.
    if (err && err.code === '23505') {
      return lib.genericError(res, 409, 'already_rated', reqId);
    }
    try { console.error('ratings error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    return lib.genericError(res, 500, 'server_error', reqId);
  }
};
