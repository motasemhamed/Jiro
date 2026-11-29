// Jiro — dispute opening with the mandatory evidence gate (F11, design
// workspace/goals/jiro-used-items-marketplace/files/jiro-mandatory-uploads-extension-design-2026-11-29.md §5)
//
// POST /api/disputes/open  {orderId, reason, description, photos[], video, diag?}
//   + Authorization: Bearer <Pi accessToken>
//   orderId is the order's server_order_id. Enforced server-side:
//   caller is the order's buyer (or admin); the order exists and is on
//   the right network; evidence is present: 4-6 photos AND 1 video
//   (else 409 missing_dispute_evidence); at most one open dispute per
//   order (UNIQUE partial index is the backstop, 409 dispute_exists).
//   The server checks presence/count only — it never reads video
//   duration from a data: URL; duration (10-15s) is enforced in the
//   browser at attach time. The state transition runs through
//   transitionOrder() so the SQL gate decides: a dispute from shipped
//   is allowed only after ship_deadline_at (ship_timeout_not_reached),
//   from delivered only inside the 5-day inspection window
//   (inspection_window_over), never from escrow_paid for a buyer.
//   The dispute deadline is now + 72h (the arbitration deadline).
//   Dispute evidence rows are written in the same transaction as the
//   dispute row and the status move, so a dispute never exists without
//   its evidence. The AI arbitration build (next piece) reads these
//   rows; it never moves money — the arbitrator decision still goes
//   through /api/payments/release.
const lib = require('./payments/_lib.js');
const db = require('./payments/_db.js');

const MAX_EVIDENCE_CHARS = 3000000; // same data-URL cap as /api/listings media
const MIN_PHOTOS = 4;
const MAX_PHOTOS = 6;
const DISPUTE_DEADLINE_HOURS = 72;

async function handleOpen(req, res, reqId) {
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const body = req.body || {};
  const orderId = body.orderId;
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  const photos = Array.isArray(body.photos) ? body.photos : [];
  const video = typeof body.video === 'string' ? body.video : '';
  const diag = typeof body.diag === 'string' ? body.diag : '';
  if (!lib.isValidPiUid(orderId)) {
    return lib.genericError(res, 400, 'bad_order_id', reqId);
  }
  if (!reason || [...reason].length > 200) {
    return lib.genericError(res, 400, 'invalid_reason', reqId);
  }
  if ([...description].length > 1000) {
    return lib.genericError(res, 400, 'description_too_long', reqId);
  }
  // Evidence gate (presence/count only): 4-6 photos AND 1 video.
  if (photos.length < MIN_PHOTOS || photos.length > MAX_PHOTOS || !video) {
    return lib.genericError(res, 409, 'missing_dispute_evidence', reqId);
  }
  for (const p of photos) {
    if (typeof p !== 'string' || p.length > MAX_EVIDENCE_CHARS) {
      return lib.genericError(res, 400, 'evidence_too_large', reqId);
    }
  }
  if (video.length > MAX_EVIDENCE_CHARS) {
    return lib.genericError(res, 400, 'evidence_too_large', reqId);
  }
  if (diag && diag.length > MAX_EVIDENCE_CHARS) {
    return lib.genericError(res, 400, 'evidence_too_large', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  const callerUid = me.uid;
  const isAdmin = lib.isAdminUsername(me.username);
  const result = await db.withTx(async (tx) => {
    const order = await tx.queryOne(
      'SELECT o.id, o.server_order_id, o.buyer_uid, o.seller_uid, o.status, o.network ' +
      'FROM orders o WHERE o.server_order_id = $1',
      [orderId]);
    if (!order) return { error: [404, 'order_not_found'] };
    if (order.network !== db.network()) return { error: [422, 'wrong_network'] };
    const isBuyer = order.buyer_uid === callerUid;
    if (!isBuyer && !isAdmin) return { error: [403, 'not_a_party'] };
    const existing = await tx.queryOne(
      'SELECT id FROM disputes WHERE order_id = $1 AND status = \'open\'',
      [order.id]);
    if (existing) return { error: [409, 'dispute_exists'] };
    const deadlineAt = new Date(Date.now() + DISPUTE_DEADLINE_HOURS * 3600 * 1000);
    const dispute = await tx.queryOne(
      'INSERT INTO disputes (order_id, opened_by_uid, reason, description, status, deadline_at) ' +
      'VALUES ($1, $2, $3, $4, \'open\', $5) RETURNING id, deadline_at',
      [order.id, callerUid, reason, description, deadlineAt]);
    await tx.query(
      'INSERT INTO dispute_evidence (dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1, \'video\', $2, $3)',
      [dispute.id, video, callerUid]);
    for (const photo of photos) {
      await tx.query(
        'INSERT INTO dispute_evidence (dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1, \'photo\', $2, $3)',
        [dispute.id, photo, callerUid]);
    }
    if (diag) {
      await tx.query(
        'INSERT INTO dispute_evidence (dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1, \'device_care\', $2, $3)',
        [dispute.id, diag, callerUid]);
    }
    // The SQL state machine decides whether this move is legal from
    // the current status (ship deadline / inspection window / actor).
    // _db.js transitionOrder(db, opts) takes an opts object and returns
    // the new status string; an illegal move RAISES P0001, which the
    // outer catch maps via db.transitionCode (same as api/orders.js).
    await db.transitionOrder(tx, {
      orderId: order.id,
      toStatus: 'dispute_open',
      actorUid: callerUid,
      actorRole: isAdmin ? 'admin' : 'buyer',
      detail: { reason: reason },
    });
    await tx.query('UPDATE orders SET dispute_id = $1 WHERE id = $2', [dispute.id, order.id]);
    return { disputeId: dispute.id, deadlineAt: dispute.deadline_at };
  });
  if (result.error) {
    return lib.genericError(res, result.error[0], result.error[1], reqId);
  }
  return res.status(200).json({
    ok: true,
    disputeId: result.disputeId,
    deadlineAt: result.deadlineAt ? new Date(result.deadlineAt).toISOString() : null,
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
  if (await lib.checkRateLimit(req, res, 'disputes')) return;
  try {
    if (req.method === 'POST') {
      return await handleOpen(req, res, reqId);
    }
    return lib.genericError(res, 405, 'method_not_allowed', reqId);
  } catch (err) {
    // UNIQUE one-open-dispute-per-order backstop: a race between two
    // submits is a duplicate, not a server error.
    if (err && err.code === '23505') {
      return lib.genericError(res, 409, 'dispute_exists', reqId);
    }
    // The state machine raises P0001 with a coded message (see _db.js
    // transitionCode): surface the code, never the raw SQL text.
    const code = db.transitionCode(err);
    if (code === 'ship_timeout_not_reached' || code === 'inspection_window_over' ||
        code === 'invalid_transition' || code === 'invalid_actor') {
      return lib.genericError(res, 409, code, reqId);
    }
    if (code === 'order_not_found') {
      return lib.genericError(res, 404, 'order_not_found', reqId);
    }
    try { console.error('disputes error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    return lib.genericError(res, 500, 'server_error', reqId);
  }
};
