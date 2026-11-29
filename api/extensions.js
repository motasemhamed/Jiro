// Jiro — extra-shipping-time (extension) requests (F11, design
// workspace/goals/jiro-used-items-marketplace/files/jiro-mandatory-uploads-extension-design-2026-11-29.md §4)
//
// The carrier's tracking proves DELAY only — it never proves delivery
// or inspection. Flow: the seller of a shipped order asks for extra
// days (1-30) with a reason -> the buyer approves or rejects -> if the
// buyer rejects and the seller proves the delay is the courier's fault
// (tracking number / receipt), the seller escalates to support and an
// admin decides finally. An approval extends ship_deadline_at in the
// SAME transaction that records the decision, so the deadline and the
// decision can never disagree. No request is possible from escrow_paid
// or delivered states — only from shipped.
//
// POST /api/extensions  {action, ...} + Authorization: Bearer <Pi accessToken>
//   action=request       {orderId, days, reason}          seller only, order shipped only
//   action=decide        {requestId, approve}             buyer only, request pending
//   action=escalate      {requestId, courierProofRef, courierProofKind}  seller only, request rejected
//   action=support-decide {requestId, approve, note}      admin only, request escalated
// GET  /api/extensions + Authorization: Bearer <Pi accessToken>
//   The caller's requests (as seller or buyer); admins also see every
//   escalated request (the support queue). Cap 50, latest first.
const lib = require('./payments/_lib.js');
const db = require('./payments/_db.js');

const DAY_MS = 24 * 3600 * 1000;
const PROOF_KINDS = ['tracking', 'receipt', 'other'];

async function loadOrderByServerId(client, serverOrderId) {
  return client.queryOne(
    'SELECT o.id, o.server_order_id, o.buyer_uid, o.seller_uid, o.status, o.network, o.ship_deadline_at ' +
    'FROM orders o WHERE o.server_order_id = $1',
    [serverOrderId]);
}

async function loadRequest(client, requestId) {
  return client.queryOne(
    'SELECT er.id, er.order_id, er.requested_by_uid, er.buyer_uid, er.requested_days, ' +
    'er.reason, er.status, er.courier_proof_ref, er.courier_proof_kind, ' +
    'er.new_ship_deadline_at, er.created_at, o.server_order_id, o.buyer_uid AS order_buyer_uid, ' +
    'o.seller_uid AS order_seller_uid, o.status AS order_status, o.ship_deadline_at ' +
    'FROM extension_requests er JOIN orders o ON o.id = er.order_id WHERE er.id = $1',
    [requestId]);
}

function extendDeadline(order, days) {
  const base = order.ship_deadline_at ? new Date(order.ship_deadline_at).getTime() : Date.now();
  return new Date(base + days * DAY_MS);
}

function mapRequest(r) {
  return {
    id: r.id,
    orderId: r.server_order_id,
    requestedByUid: r.requested_by_uid,
    buyerUid: r.buyer_uid,
    days: r.requested_days,
    reason: r.reason,
    status: r.status,
    courierProofRef: r.courier_proof_ref || null,
    courierProofKind: r.courier_proof_kind || null,
    newShipDeadlineAt: r.new_ship_deadline_at ? new Date(r.new_ship_deadline_at).toISOString() : null,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
  };
}

async function handleRequest(req, res, reqId, me) {
  const body = req.body || {};
  const orderId = body.orderId;
  const days = body.days;
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!lib.isValidPiUid(orderId)) {
    return lib.genericError(res, 400, 'bad_order_id', reqId);
  }
  if (!Number.isInteger(days) || days < 1 || days > 30) {
    return lib.genericError(res, 400, 'invalid_days', reqId);
  }
  if (!reason || [...reason].length > 300) {
    return lib.genericError(res, 400, 'invalid_reason', reqId);
  }
  const result = await db.withTx(async (tx) => {
    const order = await loadOrderByServerId(tx, orderId);
    if (!order) return { error: [404, 'order_not_found'] };
    if (order.network !== db.network()) return { error: [422, 'wrong_network'] };
    if (order.seller_uid !== me.uid) return { error: [403, 'not_a_party'] };
    if (order.status !== 'shipped') return { error: [409, 'invalid_transition'] };
    const open = await tx.queryOne(
      'SELECT id FROM extension_requests WHERE order_id = $1 AND status IN (\'pending\', \'escalated\')',
      [order.id]);
    if (open) return { error: [409, 'extension_open_exists'] };
    const inserted = await tx.queryOne(
      'INSERT INTO extension_requests (order_id, requested_by_uid, buyer_uid, requested_days, reason, status) ' +
      'VALUES ($1, $2, $3, $4, $5, \'pending\') RETURNING id, requested_days, reason, status, created_at',
      [order.id, me.uid, order.buyer_uid, days, reason]);
    return { request: { id: inserted.id, orderId: orderId, requestedByUid: me.uid, buyerUid: order.buyer_uid, days: inserted.requested_days, reason: inserted.reason, status: inserted.status, courierProofRef: null, courierProofKind: null, newShipDeadlineAt: null, createdAt: inserted.created_at ? new Date(inserted.created_at).toISOString() : null } };
  });
  if (result.error) {
    return lib.genericError(res, result.error[0], result.error[1], reqId);
  }
  return res.status(200).json({ ok: true, request: result.request, requestId: reqId });
}

async function handleDecide(req, res, reqId, me) {
  const body = req.body || {};
  const requestId = body.requestId;
  const approve = body.approve === true;
  if (!lib.isValidPiUid(requestId)) {
    return lib.genericError(res, 400, 'bad_request_id', reqId);
  }
  const result = await db.withTx(async (tx) => {
    const r = await loadRequest(tx, requestId);
    if (!r) return { error: [404, 'extension_not_found'] };
    if (r.buyer_uid !== me.uid) return { error: [403, 'not_a_party'] };
    if (r.status !== 'pending') return { error: [409, 'invalid_transition'] };
    if (!approve) {
      const updated = await tx.queryOne(
        'UPDATE extension_requests SET status = \'rejected\', buyer_decided_at = now() WHERE id = $1 RETURNING id, status',
        [requestId]);
      return { request: { id: updated.id, orderId: r.server_order_id, status: updated.status, newShipDeadlineAt: null } };
    }
    const newDeadline = extendDeadline(r, r.requested_days);
    await tx.query('UPDATE orders SET ship_deadline_at = $1 WHERE id = $2', [newDeadline, r.order_id]);
    const updated = await tx.queryOne(
      'UPDATE extension_requests SET status = \'approved\', buyer_decided_at = now(), new_ship_deadline_at = $1 WHERE id = $2 RETURNING id, status, new_ship_deadline_at',
      [newDeadline, requestId]);
    return { request: { id: updated.id, orderId: r.server_order_id, status: updated.status, newShipDeadlineAt: newDeadline.toISOString() } };
  });
  if (result.error) {
    return lib.genericError(res, result.error[0], result.error[1], reqId);
  }
  return res.status(200).json({ ok: true, request: result.request, requestId: reqId });
}

async function handleEscalate(req, res, reqId, me) {
  const body = req.body || {};
  const requestId = body.requestId;
  const courierProofRef = typeof body.courierProofRef === 'string' ? body.courierProofRef.trim() : '';
  const courierProofKind = body.courierProofKind;
  if (!lib.isValidPiUid(requestId)) {
    return lib.genericError(res, 400, 'bad_request_id', reqId);
  }
  if (!courierProofRef || [...courierProofRef].length > 300) {
    return lib.genericError(res, 400, 'invalid_courier_proof', reqId);
  }
  if (!PROOF_KINDS.includes(courierProofKind)) {
    return lib.genericError(res, 400, 'invalid_courier_proof', reqId);
  }
  const result = await db.withTx(async (tx) => {
    const r = await loadRequest(tx, requestId);
    if (!r) return { error: [404, 'extension_not_found'] };
    if (r.requested_by_uid !== me.uid) return { error: [403, 'not_a_party'] };
    if (r.status !== 'rejected') return { error: [409, 'invalid_transition'] };
    const updated = await tx.queryOne(
      'UPDATE extension_requests SET status = \'escalated\', courier_proof_ref = $1, courier_proof_kind = $2 WHERE id = $3 RETURNING id, status, courier_proof_ref, courier_proof_kind',
      [courierProofRef, courierProofKind, requestId]);
    return { request: { id: updated.id, orderId: r.server_order_id, status: updated.status, courierProofRef: updated.courier_proof_ref, courierProofKind: updated.courier_proof_kind } };
  });
  if (result.error) {
    return lib.genericError(res, result.error[0], result.error[1], reqId);
  }
  return res.status(200).json({ ok: true, request: result.request, requestId: reqId });
}

async function handleSupportDecide(req, res, reqId, me) {
  const body = req.body || {};
  const requestId = body.requestId;
  const approve = body.approve === true;
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (!lib.isValidPiUid(requestId)) {
    return lib.genericError(res, 400, 'bad_request_id', reqId);
  }
  if (!lib.isAdminUsername(me.username)) {
    return lib.genericError(res, 403, 'not_admin', reqId);
  }
  if ([...note].length > 300) {
    return lib.genericError(res, 400, 'invalid_note', reqId);
  }
  const result = await db.withTx(async (tx) => {
    const r = await loadRequest(tx, requestId);
    if (!r) return { error: [404, 'extension_not_found'] };
    if (r.status !== 'escalated') return { error: [409, 'invalid_transition'] };
    if (!approve) {
      const updated = await tx.queryOne(
        'UPDATE extension_requests SET status = \'support_rejected\', support_decided_by_uid = $1, support_decided_at = now(), support_note = $2 WHERE id = $3 RETURNING id, status',
        [me.uid, note, requestId]);
      return { request: { id: updated.id, orderId: r.server_order_id, status: updated.status, newShipDeadlineAt: null } };
    }
    const newDeadline = extendDeadline(r, r.requested_days);
    await tx.query('UPDATE orders SET ship_deadline_at = $1 WHERE id = $2', [newDeadline, r.order_id]);
    const updated = await tx.queryOne(
      'UPDATE extension_requests SET status = \'support_approved\', support_decided_by_uid = $1, support_decided_at = now(), support_note = $2, new_ship_deadline_at = $3 WHERE id = $4 RETURNING id, status, new_ship_deadline_at',
      [me.uid, note, newDeadline, requestId]);
    return { request: { id: updated.id, orderId: r.server_order_id, status: updated.status, newShipDeadlineAt: newDeadline.toISOString() } };
  });
  if (result.error) {
    return lib.genericError(res, result.error[0], result.error[1], reqId);
  }
  return res.status(200).json({ ok: true, request: result.request, requestId: reqId });
}

async function handleList(req, res, reqId, me) {
  const isAdmin = lib.isAdminUsername(me.username);
  const rows = await db.query(
    'SELECT er.id, er.order_id, er.requested_by_uid, er.buyer_uid, er.requested_days, ' +
    'er.reason, er.status, er.courier_proof_ref, er.courier_proof_kind, ' +
    'er.new_ship_deadline_at, er.created_at, o.server_order_id ' +
    'FROM extension_requests er JOIN orders o ON o.id = er.order_id ' +
    'WHERE er.requested_by_uid = $1 OR er.buyer_uid = $1 OR ($2::boolean AND er.status = \'escalated\') ' +
    'ORDER BY er.created_at DESC LIMIT 50',
    [me.uid, isAdmin]);
  return res.status(200).json({
    ok: true,
    requests: rows.map(mapRequest),
    requestId: reqId,
  });
}

async function handlePost(req, res, reqId) {
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  const action = (req.body || {}).action;
  if (action === 'request') return handleRequest(req, res, reqId, me);
  if (action === 'decide') return handleDecide(req, res, reqId, me);
  if (action === 'escalate') return handleEscalate(req, res, reqId, me);
  if (action === 'support-decide') return handleSupportDecide(req, res, reqId, me);
  return lib.genericError(res, 400, 'bad_action', reqId);
}

module.exports = async (req, res) => {
  if (lib.applyCors(req, res)) return;
  const reqId = lib.newRequestId();
  if (!lib.dbEnabled()) {
    return lib.genericError(res, 500, 'server_not_configured', reqId);
  }
  // F5: rate limiting (per endpoint + client IP; 429 + Retry-After).
  if (await lib.checkRateLimit(req, res, 'extensions')) return;
  try {
    if (req.method === 'POST') {
      return await handlePost(req, res, reqId);
    }
    if (req.method === 'GET') {
      const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!accessToken) {
        return lib.genericError(res, 401, 'missing_access_token', reqId);
      }
      const me = await lib.piGetMe(accessToken);
      if (!me) {
        return lib.genericError(res, 401, 'invalid_access_token', reqId);
      }
      return await handleList(req, res, reqId, me);
    }
    return lib.genericError(res, 405, 'method_not_allowed', reqId);
  } catch (err) {
    // UNIQUE one-open-request-per-order backstop: a race between two
    // submits is a duplicate, not a server error.
    if (err && err.code === '23505') {
      return lib.genericError(res, 409, 'extension_open_exists', reqId);
    }
    try { console.error('extensions error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    return lib.genericError(res, 500, 'server_error', reqId);
  }
};
