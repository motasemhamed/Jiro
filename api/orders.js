// Jiro — server order actions for DB orders (Plan B).
// POST /api/orders {action, ...} + Authorization: Bearer <Pi accessToken>
//   action "ship" / "deliver" — see below (unchanged since the Plan B
//     ship/deliver build).
//   action "open-dispute" {orderId, reason, description, photos[], video, diag?}
//     Buyer (or admin) opens a dispute with the mandatory evidence gate:
//     4-6 photos AND 1 video (else 409 missing_dispute_evidence); at most
//     one open dispute per order (409 dispute_exists); the dispute row +
//     evidence rows + transition to dispute_open + orders.dispute_id all
//     in one transaction; deadline = now + 72h. Moved here verbatim from
//     api/disputes.js (Vercel Hobby 12-function consolidation, 2026-11-29).
//     PR #47 (K4): each evidence item is a legacy base64 data URL or a
//     Vercel Blob URL in this order's dispute folder (anything else is
//     400 bad_evidence_ref); summed legacy base64 above 4M chars is 400
//     evidence_too_large (the platform 413 has no readable message).
//   action "dispute-upload-token" {orderId, kind, contentType} — buyer
//     (or admin) of an order with no open dispute yet. Returns a
//     short-lived Blob client-upload token (30 min) constrained to one
//     pathname in the order's dispute folder, one content type, and the
//     per-kind byte cap. The browser PUTs the file directly to Blob;
//     missing BLOB_READ_WRITE_TOKEN is 500 blob_not_configured.
//     PR #47 (K4). Rate key 'disputes'.
//   action "extension-request" {orderId, days, reason} — seller only,
//     shipped only, days 1-30; one open request per order.
//   action "extension-decide" {requestId, approve} — buyer only.
//   action "extension-escalate" {requestId, courierProofRef, courierProofKind}
//     — seller only, after a buyer rejection, with courier proof.
//   action "extension-support-decide" {requestId, approve, note} — admin only.
//     An approval extends ship_deadline_at by exactly the requested days
//     in the same transaction. All four moved here verbatim from
//     api/extensions.js (same consolidation).
// GET  /api/orders + Authorization: Bearer <Pi accessToken>
//   The caller's orders (buyer OR seller), latest first, cap 50 (unchanged).
// GET  /api/orders?extensions=1 + Authorization: Bearer <Pi accessToken>
//   The caller's extension requests (as seller or buyer); admins also see
//   every escalated request (the support queue). Cap 50, latest first.
//   (Moved here verbatim from the former extensions endpoint, same
//   consolidation.)
//   action "ai-start" {disputeId, force?, lang?} — admin only. Starts one stepped
//     AI comparison run for an open dispute (Gemini free tier, model
//     gemini-3.8-flash); returns 202 with the run state. lang is the
//     starter's UI language ('ar' or 'en'; anything else falls back to
//     English, a missing lang defaults to 'ar') — the AI output follows
//     it in ONE language per call (Plan A, owner decision 2026-12-01).
//     At most one completed run per evidence version; force=true is an
//     explicit admin re-run (max 2 extra attempts per dispute). The 72h
//     dispute deadline is never touched, and the AI never moves money —
//     the owner's decision buttons remain the only payout path.
//   action "ai-status" {disputeId | runId, advance?} — admin only. Returns
//     the run state; advances AT MOST one step per call (the 4-step job:
//     prepare -> analyze_seller -> analyze_buyer -> compare). With
//     advance:false it only reads the stored state (staleness check).
//   Rate key 'ai' (30/min) for both actions.
//   action "dispute-decide" {disputeId, decision, releasePi, refundPi} —
//     admin only. Records a MANUAL dispute decision on the server row
//     (status 'decided', decision 'refund' | 'release' | 'partial', the
//     two amounts, decided_by_uid, decided_at). §8 (2026-12-01): before
//     this action the decision buttons only moved money and set the
//     dispute decided in localStorage — the Neon row stayed 'open' with
//     decision NULL (proven on dispute #3). This action moves NO money:
//     the client calls it AFTER the payout succeeds (F2 order: payout
//     first, decide second). Idempotent: re-deciding with the same
//     decision and amounts returns 200 alreadyRecorded; a different
//     decision is 409 already_decided. The note stays local-only —
//     disputes has no decision_note column. Rate key 'disputes'.
//   action "order-fetch" {orderId} — admin only (PR #44, K1/H1). Returns
//     ONE order by its server id, mapped like the GET list. GET /api/orders
//     returns orders only to buyer/seller, so the admin's device has no
//     local order for the other party's order; without this action the
//     dispute decide and insurance approve&pay handlers silently did
//     nothing when the local order was missing. Moves no money, changes
//     no state; 404 order_not_found when missing. Rate key 'disputes'.
//   GET /api/orders?dispute=<uuid> — one dispute with its FULL evidence
//     (PR #44, K5). The list carries evidence metadata only (counts +
//     flags); this read returns the photos/video/diag for one dispute on
//     demand. Same access rule as the list; AI recommendation admin-only.
//     Rate key 'disputes'.
//
// Rate limits (api/payments/_lib.js RATE_LIMITS — keys unchanged):
//   ship/deliver/pickup-delivered + the orders list use 'orders'; 'open-dispute' uses
//   'disputes' (30/min); extension actions + the extensions list use
//   'extensions' (30/min). The key is picked per action in module.exports.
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
//     An optional trackingUrl (http(s), max 500 chars) may be supplied
//     with the ship call; it is stored on the row and shown to the buyer
//     as a "Track shipment" link. It never blocks shipping when empty.
//   action "deliver": shipped -> delivered. Caller must be the order's
//     seller or an admin. The state machine sets delivered_at and
//     release_at (delivery + 5 days); the buyer confirm and the cron
//     release can then run. The seller taps this when the carrier's app
//     shows delivered. PR #49 (H7): the row must already carry carrier +
//     tracking (recorded at ship) — without them the state machine
//     raises missing_tracking (migration 010), so the 5-day timer can
//     never start on an order with zero shipping proof.
//   action "pickup-delivered": escrow_paid -> delivered, PICKUP only
//     (migration 002, 2026-12-01). Caller must be the order's BUYER or
//     an admin — never the seller. A pickup order has no carrier/tracking
//     so it can never ship; the buyer confirms the in-person handover and
//     the state machine sets delivered_at and release_at (delivery + 5
//     days), exactly like "deliver". The order's delivery_method column
//     (persisted from the checkout payload by dbCreateOrderRecord) gates
//     the transition server-side.
//   orderId is the order's server_order_id (what the frontend knows from
//     complete.js).
//
// Plan B: orders live in Postgres only. Without DATABASE_URL the endpoint
// answers 500 server_not_configured.
const lib = require('./payments/_lib.js');
const db = require('./payments/_db.js');
const ai = require('./payments/_ai.js');
// PR #47 (K4): the Blob client token is generated here (local HMAC
// signing, no network). The browser PUTs the file bytes directly to
// the Blob control plane with it; the dispute submit then carries tiny
// Blob URLs instead of base64. Only the token generator is imported —
// the browser never loads the SDK (the app's CSP forbids it).
const { generateClientTokenFromReadWriteToken } = require('@vercel/blob/client');

const MAX_TRACKING_LEN = 200;
const MAX_TRACKING_URL_LEN = 500;

// F11 dispute evidence gate (moved verbatim from api/disputes.js).
// 2026-11-30: 3,000,000 -> 4,200,000 chars so one evidence item may be
// a ~3 MB video as base64 (+ data-URL prefix). Per-item cap for
// photos/video/diag in handleOpenDispute.
const MAX_EVIDENCE_CHARS = 4200000;
const MIN_PHOTOS = 4;
const MAX_PHOTOS = 6;
const DISPUTE_DEADLINE_HOURS = 72;
// PR #45 (M7): cap on APPROVED extensions per order. Each approval
// pushes the ship deadline by up to 30 days, so without a cap a seller
// could extend forever by being rejected and re-requesting. Rejected
// requests do not move the deadline and do not count; 'support_approved'
// counts the same as 'approved' (both extend the deadline).
const MAX_APPROVED_EXTENSIONS_PER_ORDER = 2;

// PR #47 (K4): Vercel Blob upload for dispute evidence. The dispute
// submit used to carry a video (<=3 MB) + 4-6 photos as base64 in ONE
// JSON body, which can exceed Vercel's 4.5 MB request ceiling — the
// per-item cap (4.2M chars) never bounded the total. Evidence files
// now upload directly to Blob (one file per PUT, each within the old
// per-file caps); the submit carries only Blob URLs. The Blob control
// plane URL is the one the @vercel/blob 2.x client put() uses
// (x-api-version 13); the browser replicates that PUT with plain fetch
// (the app's CSP forbids loading the SDK from a CDN).
const BLOB_API_URL = 'https://vercel.com/api/blob';
const BLOB_API_VERSION = '13';
const BLOB_TOKEN_TTL_MS = 30 * 60 * 1000; // client tokens live 30 min
const BLOB_MAX_URL_CHARS = 2000;
// Per-kind byte caps mirror the old 4.2M-char base64 cap (~3.15 MB of
// bytes): photos/diag are downscaled JPEGs, video is the 3 MB shrunk
// webm (MediaRecorder on Android records video/webm; mp4 allowed too).
const BLOB_MAX_BYTES = { photo: 3200000, video: 3145728, device_care: 3200000 };
const BLOB_ALLOWED_TYPES = {
  photo: ['image/jpeg'],
  video: ['video/webm', 'video/mp4'],
  device_care: ['image/jpeg'],
};
const BLOB_EXT = { 'image/jpeg': 'jpg', 'video/webm': 'webm', 'video/mp4': 'mp4' };
// Total base64 guard for LEGACY submits (old app versions / queued
// disputes that still carry data URLs): the platform 413 for an
// oversize body carries no understandable message, so a summed base64
// above this is refused here with evidence_too_large instead. Blob
// URLs are tiny and never count toward the total — that is the point.
const MAX_EVIDENCE_TOTAL_CHARS = 4000000;

// A Blob URL is only accepted as dispute evidence when it lives in
// this order's dispute folder on a Blob store host — an arbitrary
// external URL (tracking pixel, huge file, another order's evidence)
// is never accepted as evidence.
function isBlobUrl(ref, orderId) {
  if (typeof ref !== 'string' || ref.length > BLOB_MAX_URL_CHARS) return false;
  let u;
  try { u = new URL(ref); } catch (_) { return false; }
  if (u.protocol !== 'https:') return false;
  if (!u.hostname.endsWith('.blob.vercel-storage.com')) return false;
  return u.pathname.indexOf('/disputes/' + orderId + '/') === 0;
}
function isEvidenceRef(ref, orderId) {
  if (typeof ref !== 'string' || !ref) return false;
  if (ref.indexOf('data:') === 0) return true; // legacy base64
  return isBlobUrl(ref, orderId);
}
// Stage proof photos (2026-12-27): shipped/received photos live in the
// existing private Blob store; their refs live in the existing
// user_state table (collection orderStagePhotos, key = server order id,
// one row per party). No new endpoint, table or paid storage. Both
// parties' rows merge on read; the dispute detail carries them too.
const STAGE_PHOTO_STAGES = ['shipped', 'received'];
const STAGE_PHOTO_MAX_PER_STAGE = 6;
function isStagePhotoRef(ref, orderId, stage) {
  if (typeof ref !== 'string' || ref.length > BLOB_MAX_URL_CHARS) return false;
  let u; try { u = new URL(ref); } catch (_) { return false; }
  return u.protocol === 'https:' && u.hostname.endsWith('.blob.vercel-storage.com') &&
    u.pathname.indexOf('/stage-photos/' + orderId + '/' + stage + '-photo') === 0;
}
async function stagePhotosForOrders(orderIds) {
  const byOrder = {};
  if (!orderIds.length) return byOrder;
  let rows = [];
  try {
    rows = await db.query(
      "SELECT user_uid, item_key, payload FROM user_state WHERE collection = 'orderStagePhotos' AND item_key = ANY($1::text[])",
      [orderIds]);
  } catch (_) { return byOrder; }
  for (const row of rows || []) {
    const list = row.payload && Array.isArray(row.payload.photos) ? row.payload.photos : [];
    for (const ph of list) {
      if (!ph || STAGE_PHOTO_STAGES.indexOf(ph.stage) < 0 || !isStagePhotoRef(ph.ref, row.item_key, ph.stage)) continue;
      const proxied = lib.blobMediaProxyUrl(ph.ref);
      if (!proxied) continue;
      (byOrder[row.item_key] = byOrder[row.item_key] || []).push(
        { stage: ph.stage, ref: proxied, by: String(row.user_uid), at: ph.at || null });
    }
  }
  for (const k of Object.keys(byOrder)) {
    byOrder[k].sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
    byOrder[k] = byOrder[k].slice(0, STAGE_PHOTO_MAX_PER_STAGE * 2);
  }
  return byOrder;
}
async function stagePhotoOrder(req, res, reqId, stage) {
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) { lib.genericError(res, 401, 'missing_access_token', reqId); return null; }
  const body = req.body || {};
  const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : '';
  if (!lib.isValidPiUid(orderId) || STAGE_PHOTO_STAGES.indexOf(stage) < 0) {
    lib.genericError(res, 400, 'bad_stage_photo', reqId); return null;
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) { lib.genericError(res, 401, 'invalid_access_token', reqId); return null; }
  const order = await db.queryOne(
    'SELECT id, server_order_id, buyer_uid, seller_uid, status, network FROM orders WHERE server_order_id = $1', [orderId]);
  if (!order) { lib.genericError(res, 404, 'order_not_found', reqId); return null; }
  if (order.network !== db.network()) { lib.genericError(res, 422, 'wrong_network', reqId); return null; }
  const isAdmin = lib.isAdminUid(me.uid);
  const allowed = isAdmin || (stage === 'shipped' ? order.seller_uid === me.uid : order.buyer_uid === me.uid);
  if (!allowed) { lib.genericError(res, 403, 'not_a_party', reqId); return null; }
  if (['escrow_paid', 'shipped', 'delivered', 'dispute_open'].indexOf(order.status) < 0) {
    lib.genericError(res, 409, 'stage_photo_closed', reqId); return null;
  }
  return { me, order, orderId };
}
async function handleStagePhotoToken(req, res, reqId) {
  const stage = typeof (req.body || {}).stage === 'string' ? req.body.stage.trim() : '';
  const contentType = typeof (req.body || {}).contentType === 'string' ? req.body.contentType.trim().toLowerCase() : '';
  if (contentType !== 'image/jpeg') return lib.genericError(res, 400, 'bad_content_type', reqId);
  const ctx = await stagePhotoOrder(req, res, reqId, stage);
  if (!ctx) return;
  const rwToken = process.env.BLOB_READ_WRITE_TOKEN || '';
  if (!rwToken) return lib.genericError(res, 500, 'blob_not_configured', reqId);
  const pathname = 'stage-photos/' + ctx.orderId + '/' + stage + '-photo.jpg';
  let token;
  try {
    token = await generateClientTokenFromReadWriteToken({
      token: rwToken, pathname: pathname, allowedContentTypes: ['image/jpeg'],
      maximumSizeInBytes: BLOB_MAX_BYTES.photo,
      validUntil: Date.now() + BLOB_TOKEN_TTL_MS, addRandomSuffix: true,
    });
  } catch (err) {
    try { console.error('blob token error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    return lib.genericError(res, 500, 'blob_token_failed', reqId);
  }
  return res.status(200).json({ ok: true, token: token, pathname: pathname,
    uploadUrl: BLOB_API_URL + '/?pathname=' + encodeURIComponent(pathname),
    apiVersion: BLOB_API_VERSION,
    expiresAt: new Date(Date.now() + BLOB_TOKEN_TTL_MS).toISOString(), requestId: reqId });
}
async function handleStagePhotoSave(req, res, reqId) {
  const stage = typeof (req.body || {}).stage === 'string' ? req.body.stage.trim() : '';
  const ref = typeof (req.body || {}).ref === 'string' ? req.body.ref.trim() : '';
  const ctx = await stagePhotoOrder(req, res, reqId, stage);
  if (!ctx) return;
  if (!isStagePhotoRef(ref, ctx.orderId, stage)) return lib.genericError(res, 400, 'bad_stage_photo_ref', reqId);
  const existing = await db.queryOne(
    "SELECT payload FROM user_state WHERE user_uid = $1 AND collection = 'orderStagePhotos' AND item_key = $2",
    [String(ctx.me.uid), ctx.orderId]);
  const photos = existing && existing.payload && Array.isArray(existing.payload.photos)
    ? existing.payload.photos.filter((x) => x && STAGE_PHOTO_STAGES.indexOf(x.stage) >= 0 && isStagePhotoRef(x.ref, ctx.orderId, x.stage)) : [];
  if (photos.some((x) => x.ref === ref)) return res.status(200).json({ ok: true, duplicate: true, requestId: reqId });
  if (photos.filter((x) => x.stage === stage).length >= STAGE_PHOTO_MAX_PER_STAGE) {
    return lib.genericError(res, 409, 'stage_photo_limit', reqId);
  }
  photos.push({ stage: stage, ref: ref, at: new Date().toISOString() });
  await db.query(
    'INSERT INTO user_state (user_uid, collection, item_key, payload, updated_at) VALUES ($1, $2, $3, $4::jsonb, now()) ' +
    'ON CONFLICT (user_uid, collection, item_key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()',
    [String(ctx.me.uid), 'orderStagePhotos', ctx.orderId, JSON.stringify({ photos: photos })]);
  return res.status(200).json({ ok: true, stage: stage, count: photos.filter((x) => x.stage === stage).length, requestId: reqId });
}

// F11 extension requests (moved verbatim from api/extensions.js).
const DAY_MS = 24 * 3600 * 1000;
const PROOF_KINDS = ['tracking', 'receipt', 'other'];

// PR #44 (K1/H1): one order row, mapped exactly like the GET /api/orders
// list. Shared by the list and by the admin-only order-fetch action, so
// the client can reuse serverOrderToLocal on the fetched row unchanged.
function mapOrderRow(o) {
  const total = lib.round2(Number(o.amount_total_pi));
  const sellerShare = lib.round2(Number(o.amount_seller_pi));
  const shipping = lib.round2(Number(o.shipping_pi) || 0);
  const insurance = lib.round2(Number(o.insurance_pi) || 0);
  const discount = lib.round2(Number(o.discount_pi) || 0);
  const pricePi = sellerShare > 0 ? lib.round2(sellerShare / 0.98) : 0;
  const displayPrice = lib.round2(pricePi * 1.02);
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
    trackingUrl: o.tracking_url || null,
    deliveryMethod: o.delivery_method || 'ship',
    trackingRecordedAt: o.tracking_recorded_at ? new Date(o.tracking_recorded_at).toISOString() : null,
    shippedAt: o.shipped_at ? new Date(o.shipped_at).toISOString() : null,
    shipDeadlineAt: o.ship_deadline_at ? new Date(o.ship_deadline_at).toISOString() : null,
    deliveredAt: o.delivered_at ? new Date(o.delivered_at).toISOString() : null,
    releaseAt: o.release_at ? new Date(o.release_at).toISOString() : null,
    createdAt: o.created_at ? new Date(o.created_at).toISOString() : null,
    paymentId: o.pi_payment_id || null,
  };
}

async function handleGet(req, res, reqId) {
  // PR #74 (H-03): GET /api/orders?action=blob-media&token=...&u=...
  // — the authenticated proxy for PRIVATE Blob media (verification
  // documents + dispute evidence). The HMAC token IS the authorisation:
  // it is minted server-side only for a viewer the queue/detail
  // endpoints already authorised (admin, or a dispute's own party),
  // and it expires after 15 minutes. No Pi token ever travels in an
  // <img> URL (it would leak into logs). The fetch runs server-side
  // with BLOB_READ_WRITE_TOKEN, so a private Blob object loads; only
  // image/video content is ever served back.
  const q = req.query || {};
  if (q.action === 'blob-media') {
    return await handleBlobMedia(req, res, reqId);
  }
  // GET /api/orders?extensions=1 — the caller's extension requests
  // (moved verbatim from the former extensions endpoint, same consolidation).
  if (q.extensions === '1' || q.extensions === 1) {
    const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!accessToken) {
      return lib.genericError(res, 401, 'missing_access_token', reqId);
    }
    const me = await lib.piGetMe(accessToken);
    if (!me) {
      return lib.genericError(res, 401, 'invalid_access_token', reqId);
    }
    return await handleExtensionList(req, res, reqId, me);
  }
  // WAVE 3 (cluster Z, D8-14): GET /api/orders?disputes=1 — the caller's
  // disputes. Disputes were never pulled: a dispute opened on one phone
  // was invisible and undecidable on another, and the 72 h deadline was
  // display-only. Admin sees all disputes (latest first, cap 50);
  // anyone else sees disputes on orders where they are the buyer or
  // the seller.
  if (q.disputes === '1' || q.disputes === 1) {
    const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!accessToken) {
      return lib.genericError(res, 401, 'missing_access_token', reqId);
    }
    const me = await lib.piGetMe(accessToken);
    if (!me) {
      return lib.genericError(res, 401, 'invalid_access_token', reqId);
    }
    return await handleDisputeList(req, res, reqId, me);
  }
  // PR #44 (K5): GET /api/orders?dispute=<uuid> — one dispute with its
  // full evidence, on demand (see handleDisputeDetail).
  if (q.dispute) {
    const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!accessToken) {
      return lib.genericError(res, 401, 'missing_access_token', reqId);
    }
    const me = await lib.piGetMe(accessToken);
    if (!me) {
      return lib.genericError(res, 401, 'invalid_access_token', reqId);
    }
    return await handleDisputeDetail(req, res, reqId, me);
  }
  // PR #45 (L3): GET /api/orders?audit=1 — the admin audit log
  // (see handleAuditList). Admin-only.
  if (q.audit === '1' || q.audit === 1) {
    const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!accessToken) {
      return lib.genericError(res, 401, 'missing_access_token', reqId);
    }
    const me = await lib.piGetMe(accessToken);
    if (!me) {
      return lib.genericError(res, 401, 'invalid_access_token', reqId);
    }
    return await handleAuditList(req, res, reqId, me);
  }
  // PR #57 (M-6): GET /api/orders?health=1 — the latest daily health
  // report + the last 7 days' summaries (see handleHealthRead).
  // Admin-only.
  if (q.health === '1' || q.health === 1) {
    const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!accessToken) {
      return lib.genericError(res, 401, 'missing_access_token', reqId);
    }
    const me = await lib.piGetMe(accessToken);
    if (!me) {
      return lib.genericError(res, 401, 'invalid_access_token', reqId);
    }
    return await handleHealthRead(req, res, reqId, me);
  }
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
  const out = rows.map(mapOrderRow);
  const stagePhotos = await stagePhotosForOrders(out.map((o) => o.serverOrderId));
  for (const o of out) o.stagePhotos = stagePhotos[o.serverOrderId] || [];
  return res.status(200).json({ ok: true, orders: out, requestId: reqId });
}

// Sync Center (PR #33, Plan A — owner decision 2026-12-01): the generic
// personal-state sync. One table (user_state, migration 004) holds every
// per-user collection the app keeps in localStorage (cart, wishlist, chat,
// drafts, settings, ...). Merge rule: last-write-wins by the client's
// updated_at — a push only overwrites a row when its updated_at is NEWER
// than the stored one (the upsert's WHERE clause), so a replayed or stale
// push can never roll the server back. Payloads are capped at 1,000,000
// chars (media is stripped client-side before sync); collections are
// allowlisted. Shared data (listings/orders/ratings/disputes) keeps its own
// endpoints — the outbox calls those where they already exist.
const SYNC_COLLECTIONS = ['cart', 'wishlist', 'saved', 'compare', 'history', 'messages', 'notifications', 'drafts', 'templates', 'savedSearches', 'offers', 'reports', 'claims', 'qa', 'listingViews', 'settings', 'verification', 'blockedSellers', 'sellDraft'];
const SYNC_MAX_ITEMS = 50;
const SYNC_MAX_PAYLOAD_CHARS = 1000000;
const SYNC_MAX_KEY_LEN = 200;

async function handleSyncPost(req, res, reqId) {
  const body = req.body || {};
  const action = body.action;
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  if (lib.dbEnabled()) {
    await lib.dbUpsertUser(me.uid, me.username || null);
  }
  if (action === 'sync-push') {
    return await handleSyncPush(req, res, reqId, me);
  }
  if (action === 'sync-pull') {
    return await handleSyncPull(req, res, reqId, me);
  }
  return lib.genericError(res, 400, 'bad_action', reqId);
}

async function handleSyncPush(req, res, reqId, me) {
  const body = req.body || {};
  const items = Array.isArray(body.items) ? body.items : [];
  // A malformed envelope fails the batch; a bad ITEM is skipped (with its
  // reason) so one poison item can never block the other 49 or retry forever.
  if (!items.length || items.length > SYNC_MAX_ITEMS) {
    return lib.genericError(res, 400, 'bad_sync_items', reqId);
  }
  const now = Date.now();
  const clean = [];
  const skipped = [];
  for (const it of items) {
    const bad = (reason) => skipped.push({ collection: (it && typeof it.collection === 'string') ? it.collection : null, key: (it && typeof it.key === 'string') ? it.key : null, reason });
    if (!it || typeof it !== 'object') { bad('bad_item'); continue; }
    const collection = String(it.collection || '');
    const key = String(it.key || '');
    const updatedAt = Number(it.updatedAt);
    if (SYNC_COLLECTIONS.indexOf(collection) < 0 || !key || key.length > SYNC_MAX_KEY_LEN) { bad('bad_item'); continue; }
    if (!isFinite(updatedAt) || updatedAt <= 0 || updatedAt > now + 5 * 60 * 1000) { bad('bad_time'); continue; }
    if (it.payload === null || typeof it.payload !== 'object' || Array.isArray(it.payload)) { bad('bad_item'); continue; }
    if (JSON.stringify(it.payload).length > SYNC_MAX_PAYLOAD_CHARS) { bad('too_large'); continue; }
    clean.push({ collection, key, payload: it.payload, updatedAt: new Date(updatedAt).toISOString() });
  }
  const applied = [];
  if (clean.length) {
    await db.withTx(async (tx) => {
      for (const it of clean) {
        // ON CONFLICT ... WHERE: when the stored updated_at is newer, the
        // upsert touches nothing and RETURNING yields zero rows — the item
        // lands in `skipped` as 'stale' instead of rolling the server back.
        const r = await tx.query(
          'INSERT INTO user_state (user_uid, collection, item_key, payload, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5) ' +
          'ON CONFLICT (user_uid, collection, item_key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at ' +
          'WHERE EXCLUDED.updated_at > user_state.updated_at RETURNING item_key',
          [String(me.uid), it.collection, it.key, JSON.stringify(it.payload), it.updatedAt]);
        if (r && r.length) applied.push({ collection: it.collection, key: it.key });
        else skipped.push({ collection: it.collection, key: it.key, reason: 'stale' });
      }
    });
  }
  return res.status(200).json({ ok: true, applied, skipped, requestId: reqId });
}

async function handleSyncPull(req, res, reqId, me) {
  const body = req.body || {};
  const since = Number(body.since);
  const sinceIso = (isFinite(since) && since > 0) ? new Date(since).toISOString() : null;
  const rows = sinceIso
    ? await db.query('SELECT collection, item_key, payload, updated_at FROM user_state WHERE user_uid = $1 AND updated_at > $2 ORDER BY updated_at ASC LIMIT 500', [String(me.uid), sinceIso])
    : await db.query('SELECT collection, item_key, payload, updated_at FROM user_state WHERE user_uid = $1 ORDER BY updated_at ASC LIMIT 500', [String(me.uid)]);
  return res.status(200).json({
    ok: true,
    state: rows.map((r) => ({ collection: r.collection, key: r.item_key, payload: r.payload, updatedAt: new Date(r.updated_at).getTime() })),
    serverNow: Date.now(),
    requestId: reqId,
  });
}

async function handlePost(req, res, reqId) {
  const body = req.body || {};
  const action = body.action;
  // F11 consolidated actions (moved verbatim from api/disputes.js and
  // api/extensions.js — Vercel Hobby 12-function consolidation). Each
  // handler keeps its own auth + validation order. The `await` matters:
  // without it a handler rejection would skip the module-level catch
  // below (a bare `return promise` does not let try/catch see it).
  if (action === 'open-dispute') {
    return await handleOpenDispute(req, res, reqId);
  }
  if (action === 'dispute-upload-token') {
    return await handleDisputeUploadToken(req, res, reqId);
  }
  if (action === 'stage-photo-token') {
    return await handleStagePhotoToken(req, res, reqId);
  }
  if (action === 'stage-photo-save') {
    return await handleStagePhotoSave(req, res, reqId);
  }
  if (action === 'extension-request' || action === 'extension-decide' ||
      action === 'extension-escalate' || action === 'extension-support-decide') {
    return await handleExtensionPost(req, res, reqId);
  }
  if (action === 'ai-start' || action === 'ai-status') {
    return await handleAiPost(req, res, reqId);
  }
  if (action === 'dispute-decide') {
    return await handleDisputeDecide(req, res, reqId);
  }
  if (action === 'order-fetch') {
    return await handleOrderFetch(req, res, reqId);
  }
  if (action === 'sync-push' || action === 'sync-pull') {
    return await handleSyncPost(req, res, reqId);
  }
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const orderId = body.orderId;
  if (action !== 'ship' && action !== 'deliver' && action !== 'pickup-delivered') {
    return lib.genericError(res, 400, 'bad_action', reqId);
  }
  if (!lib.isValidPiUid(orderId)) {
    return lib.genericError(res, 400, 'bad_order_id', reqId);
  }
  const carrier = typeof body.carrier === 'string' ? body.carrier.trim() : '';
  const trackingNumber = typeof body.trackingNumber === 'string' ? body.trackingNumber.trim() : '';
  const trackingUrl = typeof body.trackingUrl === 'string' ? body.trackingUrl.trim() : '';
  if (action === 'ship') {
    if (!carrier || !trackingNumber) {
      return lib.genericError(res, 400, 'missing_tracking', reqId);
    }
    if (carrier.length > MAX_TRACKING_LEN || trackingNumber.length > MAX_TRACKING_LEN) {
      return lib.genericError(res, 400, 'bad_tracking', reqId);
    }
    if (trackingUrl && (trackingUrl.length > MAX_TRACKING_URL_LEN || !/^https?:\/\//i.test(trackingUrl))) {
      return lib.genericError(res, 400, 'bad_tracking_url', reqId);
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
        'SELECT id, server_order_id, buyer_uid, seller_uid, status, network, ' +
        'tracking_carrier, tracking_number FROM orders WHERE server_order_id = $1',
        [orderId]);
      if (!order) return { error: [404, 'order_not_found'] };
      if (order.network !== db.network()) return { error: [422, 'wrong_network'] };
      const isSeller = order.seller_uid === me.uid;
      const isBuyer = order.buyer_uid === me.uid;
      const isAdmin = lib.isAdminUid(me.uid);
      // Pickup handover: the BUYER confirms the handover (never the
      // seller — he must not release money to himself). Ship/deliver
      // stay seller-or-admin as before.
      if (action === 'pickup-delivered') {
        if (!isBuyer && !isAdmin) return { error: [403, 'not_a_party'] };
      } else if (!isSeller && !isAdmin) {
        return { error: [403, 'not_a_party'] };
      }
      const actorRole = isAdmin ? 'admin' : (action === 'pickup-delivered' ? 'buyer' : 'seller');
      if (action === 'ship') {
        // Write the tracking FIRST: transition_order() reads it from the
        // row. Same transaction — a refused transition rolls this back.
        await tx.query(
          'UPDATE orders SET tracking_carrier = $1, tracking_number = $2, ' +
          'tracking_url = $3, tracking_recorded_by_uid = $4, tracking_recorded_at = now() WHERE id = $5',
          [carrier, trackingNumber, trackingUrl || null, me.uid, order.id]);
        const status = await db.transitionOrder(tx, {
          orderId: order.id,
          toStatus: 'shipped',
          actorUid: me.uid,
          actorRole: actorRole,
          detail: { carrier: carrier, trackingNumber: trackingNumber, trackingUrl: trackingUrl || null },
        });
        const after = await tx.queryOne(
          'SELECT status, shipped_at, ship_deadline_at, tracking_carrier, tracking_number, tracking_url ' +
          'FROM orders WHERE id = $1',
          [order.id]);
        return { status: status, row: after };
      }
      if (action === 'pickup-delivered') {
        const status = await db.transitionOrder(tx, {
          orderId: order.id,
          toStatus: 'delivered',
          actorUid: me.uid,
          actorRole: actorRole,
          detail: { pickup: true },
        });
        const after = await tx.queryOne(
          'SELECT status, delivered_at, release_at FROM orders WHERE id = $1',
          [order.id]);
        return { status: status, row: after };
      }
      // PR #49 (H7): the deliver mark starts the 5-day inspection window
      // (release_at = delivery + 5 days), so it must never land on an
      // order with no carrier + tracking recorded. The ship step writes
      // them, but this is the check that the row actually HAS them —
      // a legacy shipped-without-tracking row is refused here (and by
      // transition_order itself, migration 010) instead of starting
      // the timer with zero shipping proof. Same 400 missing_tracking
      // code as the ship step, so the client treats it uniformly.
      if (!order.tracking_carrier || !order.tracking_number) {
        return { error: [400, 'missing_tracking'] };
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
    trackingUrl: row.tracking_url || null,
    shippedAt: row.shipped_at ? new Date(row.shipped_at).toISOString() : null,
    shipDeadlineAt: row.ship_deadline_at ? new Date(row.ship_deadline_at).toISOString() : null,
    deliveredAt: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
    releaseAt: row.release_at ? new Date(row.release_at).toISOString() : null,
    requestId: reqId,
  };
  return res.status(200).json(out);
}

// ---------------------------------------------------------------------------
// F11 consolidated handlers — moved VERBATIM from api/disputes.js and
// api/extensions.js (only the function names changed). Behavior, error
// codes, validation order and SQL are identical to the standalone files.
// ---------------------------------------------------------------------------

// PR #47 (K4): issue a short-lived Blob client-upload token for ONE
// dispute evidence file. The dispute does not exist yet at upload time,
// so the caller is checked against the ORDER (buyer or admin) and the
// order must have no open dispute. The token constrains the upload to
// one pathname in this order's folder, one content type, and the
// per-kind byte cap; it expires in 30 min. The browser PUTs the file
// directly to the Blob control plane with this token — no file bytes
// ever travel through a serverless function (10 s cap, 4.5 MB ceiling).
// Missing BLOB_READ_WRITE_TOKEN (the Blob store is not created yet) is
// 500 blob_not_configured — never a silent queue, never a base64
// fallback. Rate key 'disputes'.
async function handleDisputeUploadToken(req, res, reqId) {
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const body = req.body || {};
  const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : '';
  const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
  const contentType = typeof body.contentType === 'string' ? body.contentType.trim().toLowerCase() : '';
  if (!lib.isValidPiUid(orderId)) {
    return lib.genericError(res, 400, 'bad_order_id', reqId);
  }
  if (kind !== 'photo' && kind !== 'video' && kind !== 'device_care') {
    return lib.genericError(res, 400, 'bad_evidence_kind', reqId);
  }
  if (BLOB_ALLOWED_TYPES[kind].indexOf(contentType) < 0) {
    return lib.genericError(res, 400, 'bad_content_type', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  const rwToken = process.env.BLOB_READ_WRITE_TOKEN || '';
  if (!rwToken) {
    return lib.genericError(res, 500, 'blob_not_configured', reqId);
  }
  const order = await db.queryOne(
    'SELECT id, server_order_id, buyer_uid, seller_uid, status, network FROM orders WHERE server_order_id = $1',
    [orderId]);
  if (!order) return lib.genericError(res, 404, 'order_not_found', reqId);
  if (order.network !== db.network()) return lib.genericError(res, 422, 'wrong_network', reqId);
  const isBuyer = order.buyer_uid === me.uid;
  const isAdmin = lib.isAdminUid(me.uid);
  if (!isBuyer && !isAdmin) return lib.genericError(res, 403, 'not_a_party', reqId);
  const existing = await db.queryOne(
    'SELECT id FROM disputes WHERE order_id = $1 AND status = \'open\'',
    [order.id]);
  if (existing) return lib.genericError(res, 409, 'dispute_exists', reqId);
  const pathname = 'disputes/' + orderId + '/' + kind + '.' + BLOB_EXT[contentType];
  let token;
  try {
    token = await generateClientTokenFromReadWriteToken({
      token: rwToken,
      pathname: pathname,
      allowedContentTypes: BLOB_ALLOWED_TYPES[kind],
      maximumSizeInBytes: BLOB_MAX_BYTES[kind],
      validUntil: Date.now() + BLOB_TOKEN_TTL_MS,
      addRandomSuffix: true,
    });
  } catch (err) {
    try { console.error('blob token error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    return lib.genericError(res, 500, 'blob_token_failed', reqId);
  }
  return res.status(200).json({
    ok: true,
    token: token,
    pathname: pathname,
    uploadUrl: BLOB_API_URL + '/?pathname=' + encodeURIComponent(pathname),
    apiVersion: BLOB_API_VERSION,
    expiresAt: new Date(Date.now() + BLOB_TOKEN_TTL_MS).toISOString(),
    requestId: reqId,
  });
}

async function handleOpenDispute(req, res, reqId) {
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
  // PR #47 (K4): each evidence item is either a legacy base64 data URL
  // (per-item cap as before) or a Vercel Blob URL in this order's
  // dispute folder (length-capped; anything else is refused). A total
  // guard covers legacy base64 submits only: the platform 413 for an
  // oversize body carries no understandable message, so summed base64
  // above the total is refused here with evidence_too_large instead.
  // Blob URLs are tiny and never count toward the total — that is the
  // point of the change.
  const evidenceRefs = photos.concat([video]).concat(diag ? [diag] : []);
  let base64Total = 0;
  for (const r of evidenceRefs) {
    if (typeof r !== 'string' || !r) {
      return lib.genericError(res, 400, 'evidence_too_large', reqId);
    }
    if (r.indexOf('data:') === 0) {
      if (r.length > MAX_EVIDENCE_CHARS) {
        return lib.genericError(res, 400, 'evidence_too_large', reqId);
      }
      base64Total += r.length;
    } else if (!isBlobUrl(r, orderId)) {
      return lib.genericError(res, 400, 'bad_evidence_ref', reqId);
    }
  }
  if (base64Total > MAX_EVIDENCE_TOTAL_CHARS) {
    return lib.genericError(res, 400, 'evidence_too_large', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  const callerUid = me.uid;
  const isAdmin = lib.isAdminUid(me.uid);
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

async function handleExtensionRequest(req, res, reqId, me) {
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
    // PR #45 (M7): count cap on APPROVED extensions, enforced inside
    // the tx (after the open-request check, before the INSERT).
    const approvedCount = await tx.queryOne(
      'SELECT count(*)::int AS n FROM extension_requests WHERE order_id = $1 AND status IN (\'approved\', \'support_approved\')',
      [order.id]);
    if (approvedCount && Number(approvedCount.n || 0) >= MAX_APPROVED_EXTENSIONS_PER_ORDER) {
      return { error: [409, 'extension_limit_reached'] };
    }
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

async function handleExtensionDecide(req, res, reqId, me) {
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

async function handleExtensionEscalate(req, res, reqId, me) {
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

async function handleExtensionSupportDecide(req, res, reqId, me) {
  const body = req.body || {};
  const requestId = body.requestId;
  const approve = body.approve === true;
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (!lib.isValidPiUid(requestId)) {
    return lib.genericError(res, 400, 'bad_request_id', reqId);
  }
  if (!lib.isAdminUid(me.uid)) {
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

async function handleExtensionList(req, res, reqId, me) {
  const isAdmin = lib.isAdminUid(me.uid);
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

// WAVE 3 (cluster Z, D8-14): the dispute pull. Evidence rides inline
// (photos/video/diagnostic) so the admin on another phone can actually
// judge the dispute — the same full-media shape GET /api/listings?id=
// already returns for listings. The disputes table has no
// decision_note column (see the header note) and ai_runs carries no
// current_step/error/calls/step_attempts columns — the AI state lives
// in the summary JSONB, so aiSummary is returned as-is.
// PR #44 (K5 + H6): one dispute row, mapped for the list and the detail
// read. The LIST carries evidence metadata only (counts + flags) — the
// full base64 evidence used to ride the list response, and one video
// dispute (~4.2 MB) could break Vercel's 4.5 MB response ceiling when
// fifty rows list together. Full evidence comes from the per-dispute
// detail read (withEvidence). The AI recommendation (outcome + reasons)
// is admin-only: the list's WHERE clause lets buyers/sellers see their
// own disputes, and the recommendation must never reach a party before
// the decision. aiComparedAt/aiModel are neutral metadata and stay.
function mapDisputeRow(d, evs, isAdmin, withEvidence) {
  const photos = evs.filter((e) => e.kind === 'photo').map((e) => e.storage_ref);
  const videoRow = evs.find((e) => e.kind === 'video');
  const diagRow = evs.find((e) => e.kind === 'device_care');
  const out = {
    id: String(d.id),
    serverOrderId: String(d.server_order_id),
    listingId: d.listing_id ? String(d.listing_id) : null,
    listingTitle: d.listing_title || null,
    totalPi: lib.round2(Number(d.amount_total_pi) || 0),
    status: d.status,
    reason: d.reason,
    description: d.description || '',
    openedByUid: String(d.opened_by_uid),
    deadlineAt: d.deadline_at ? new Date(d.deadline_at).toISOString() : null,
    // PR #48 (DB3-02): the overdue flag is computed SERVER-side from the
    // stored deadline_at (never from the client's clock), so a dispute
    // pulled onto any phone carries its overdue state. escalatedAt is
    // null until the cron sweep stamps it (migration 009); before the
    // migration lands the column is undefined and reads as null.
    overdue: d.status === 'open' && !!d.deadline_at && new Date(d.deadline_at).getTime() < Date.now(),
    escalatedAt: d.escalated_at ? new Date(d.escalated_at).toISOString() : null,
    createdAt: d.created_at ? new Date(d.created_at).toISOString() : null,
    decision: d.decision || null,
    decisionReleasePi: d.decision_release_pi != null ? lib.round2(Number(d.decision_release_pi)) : null,
    decisionRefundPi: d.decision_refund_pi != null ? lib.round2(Number(d.decision_refund_pi)) : null,
    decidedByUid: d.decided_by_uid || null,
    decidedAt: d.decided_at ? new Date(d.decided_at).toISOString() : null,
    aiComparedAt: d.ai_compared_at ? new Date(d.ai_compared_at).toISOString() : null,
    aiModel: d.ai_model || null,
    evidencePhotoCount: photos.length,
    evidenceHasVideo: !!videoRow,
    evidenceHasDiag: !!diagRow,
  };
  if (isAdmin) {
    out.aiRecommendation = d.ai_recommendation || null;
    out.aiRecommendationReleasePi = d.ai_recommendation_release_pi != null ? lib.round2(Number(d.ai_recommendation_release_pi)) : null;
    out.aiRecommendationRefundPi = d.ai_recommendation_refund_pi != null ? lib.round2(Number(d.ai_recommendation_refund_pi)) : null;
    out.aiReason = d.ai_reason || null;
    out.aiSummary = d.ai_summary || null;
  }
  if (withEvidence) {
    out.evidencePhotos = photos;
    out.evidenceVideo = videoRow ? videoRow.storage_ref : null;
    out.evidenceDiag = diagRow ? diagRow.storage_ref : null;
  }
  return out;
}

// PR #74 (H-03): the private-Blob media proxy (see handleGet).
// Token verification is the whole authorisation — the token is minted
// only inside verification-queue / verification-status / dispute-detail
// responses, which already checked the viewer. The upstream fetch
// follows no redirect (a Blob URL that redirects elsewhere is not a
// Blob object any more) and sends the read-write token ONLY to the
// Blob host (the allowlist in verifyBlobMediaToken guarantees it).
async function handleBlobMedia(req, res, reqId) {
  const q = req.query || {};
  const token = typeof q.token === 'string' ? q.token : '';
  const url = typeof q.u === 'string' ? q.u : '';
  if (!token || !url || !lib.verifyBlobMediaToken(token, url)) {
    return lib.genericError(res, 403, 'bad_media_token', reqId);
  }
  const rwToken = process.env.BLOB_READ_WRITE_TOKEN || '';
  if (!rwToken) {
    return lib.genericError(res, 500, 'blob_not_configured', reqId);
  }
  let upstream;
  try {
    upstream = await lib.withTimeout(fetch(url, {
      headers: { Authorization: 'Bearer ' + rwToken },
      redirect: 'error',
    }), 5000, 'blob-media');
  } catch (_) { return lib.genericError(res, 502, 'media_unavailable', reqId); }
  if (!upstream || !upstream.ok) {
    return lib.genericError(res, 502, 'media_unavailable', reqId);
  }
  const ct = String((upstream.headers && upstream.headers.get) ? (upstream.headers.get('content-type') || '') : '').split(';')[0].trim().toLowerCase();
  if (ct.indexOf('image/') !== 0 && ct.indexOf('video/') !== 0) {
    return lib.genericError(res, 502, 'media_unavailable', reqId);
  }
  let buf;
  try { buf = Buffer.from(await upstream.arrayBuffer()); } catch (_) { return lib.genericError(res, 502, 'media_unavailable', reqId); }
  if (!buf.length || buf.length > 4500000) {
    return lib.genericError(res, 502, 'media_unavailable', reqId);
  }
  res.setHeader('Content-Type', ct);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Length', String(buf.length));
  return res.status(200).end(buf);
}

async function handleDisputeList(req, res, reqId, me) {
  const isAdmin = lib.isAdminUid(me.uid);
  const rows = await db.query(
    'SELECT d.*, o.server_order_id, o.listing_id, o.amount_total_pi, l.title AS listing_title ' +
    'FROM disputes d JOIN orders o ON o.id = d.order_id ' +
    'LEFT JOIN listings l ON l.id = o.listing_id ' +
    'WHERE $2::boolean OR o.buyer_uid = $1 OR o.seller_uid = $1 ' +
    'ORDER BY d.created_at DESC LIMIT 50',
    [String(me.uid), isAdmin]);
  const ids = rows.map((r) => r.id);
  const evByDispute = {};
  if (ids.length) {
    const ev = await db.query(
      'SELECT dispute_id, kind, storage_ref, uploaded_by_uid FROM dispute_evidence WHERE dispute_id = ANY($1::uuid[]) ORDER BY created_at ASC',
      [ids]);
    for (const row of ev) {
      const k = String(row.dispute_id);
      (evByDispute[k] = evByDispute[k] || []).push(row);
    }
  }
  const out = rows.map((d) => mapDisputeRow(d, evByDispute[String(d.id)] || [], isAdmin, false));
  return res.status(200).json({
    ok: true,
    disputes: out,
    requestId: reqId,
  });
}

// PR #45 (L3): admin audit read — GET /api/orders?audit=1. Admin-only,
// latest first, cap 50 (mirrors the disputes-list pattern). Answers 500
// audit_not_configured when the admin_audit table is missing
// (migration 007 not applied yet) — the same shape as PR #43's
// review_not_configured. The client need not show it in this PR.
async function handleAuditList(req, res, reqId, me) {
  if (!lib.isAdminUid(me.uid)) {
    return lib.genericError(res, 403, 'not_admin', reqId);
  }
  let rows;
  try {
    rows = await db.query(
      'SELECT id, actor_uid, action, target_type, target_id, decision, detail, created_at FROM admin_audit ORDER BY created_at DESC LIMIT 50'
    );
  } catch (_) {
    return lib.genericError(res, 500, 'audit_not_configured', reqId);
  }
  const out = rows.map((r) => ({
    id: r.id,
    actorUid: r.actor_uid,
    action: r.action,
    targetType: r.target_type,
    targetId: r.target_id,
    decision: r.decision,
    detail: r.detail || {},
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
  }));
  return res.status(200).json({ ok: true, audit: out, requestId: reqId });
}

// PR #57 (M-6): daily health read — GET /api/orders?health=1.
// Admin-only. Returns the latest daily_health_reports payload (or null
// when no report has been computed yet) plus the last 7 days' count
// summaries. Answers 500 health_not_configured when the
// daily_health_reports table is missing (migration 011 not applied
// yet) — the same shape as PR #45's audit_not_configured.
async function handleHealthRead(req, res, reqId, me) {
  if (!lib.isAdminUid(me.uid)) {
    return lib.genericError(res, 403, 'not_admin', reqId);
  }
  let rows;
  try {
    rows = await db.query(
      "SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, payload " +
      'FROM daily_health_reports ORDER BY report_date DESC LIMIT 7'
    );
  } catch (_) {
    return lib.genericError(res, 500, 'health_not_configured', reqId);
  }
  const countsOf = (p) => ({
    stuckPayouts: (p && p.stuckPayouts && p.stuckPayouts.count) || 0,
    paidWithoutOrder: (p && p.paidWithoutOrder && p.paidWithoutOrder.count) || 0,
    overdueDisputes: (p && p.overdueDisputes && p.overdueDisputes.count) || 0,
    aiFailures24h: (p && p.aiFailures24h && p.aiFailures24h.count) || 0,
    staleEscrow: (p && p.staleEscrow && p.staleEscrow.count) || 0,
  });
  const history = rows.map((r) => ({
    reportDate: r.report_date || null,
    counts: countsOf(r.payload),
  }));
  const latest = rows.length ? rows[0].payload : null;
  return res.status(200).json({ ok: true, health: { latest, history }, requestId: reqId });
}

// PR #44 (K5): per-dispute detail read — GET /api/orders?dispute=<uuid>.
// The list no longer carries evidence bytes, so the admin (or a party)
// fetches ONE dispute's full evidence here, on demand, when judging it.
// One dispute's evidence is bounded by the per-item 4.2M-char caps and
// stays under the 4.5 MB response ceiling. Same access rule as the list:
// admin sees any dispute; anyone else only their own. The AI
// recommendation is admin-only here too (see mapDisputeRow).
async function handleDisputeDetail(req, res, reqId, me) {
  const disputeId = typeof (req.query || {}).dispute === 'string' ? String(req.query.dispute).trim() : '';
  if (!AI_UUID_RE.test(disputeId)) {
    return lib.genericError(res, 400, 'bad_dispute_id', reqId);
  }
  const isAdmin = lib.isAdminUid(me.uid);
  const row = await db.queryOne(
    'SELECT d.*, o.server_order_id, o.listing_id, o.amount_total_pi, l.title AS listing_title ' +
    'FROM disputes d JOIN orders o ON o.id = d.order_id ' +
    'LEFT JOIN listings l ON l.id = o.listing_id ' +
    'WHERE d.id = $1 AND ($3::boolean OR o.buyer_uid = $2 OR o.seller_uid = $2)',
    [disputeId, String(me.uid), isAdmin]);
  if (!row) {
    return lib.genericError(res, 404, 'dispute_not_found', reqId);
  }
  const ev = await db.query(
    'SELECT dispute_id, kind, storage_ref, uploaded_by_uid FROM dispute_evidence WHERE dispute_id = $1 ORDER BY created_at ASC',
    [disputeId]);
  // PR #74 (H-03): evidence Blob URLs are PRIVATE now — the viewer
  // gets signed proxy URLs, never the raw Blob URL. data: URLs (legacy
  // local evidence) pass through unchanged; a ref that maps to null
  // (no Blob token to sign with) renders as no image, never as a bare
  // private URL.
  const evProxied = (ev || []).map((e) => Object.assign({}, e, { storage_ref: lib.blobMediaProxyUrl(e.storage_ref) }));
  const dispute = mapDisputeRow(row, evProxied, isAdmin, true);
  const stagePhotos = await stagePhotosForOrders([String(row.server_order_id)]);
  dispute.stagePhotos = stagePhotos[String(row.server_order_id)] || [];
  return res.status(200).json({ ok: true, dispute: dispute, requestId: reqId });
}

async function handleExtensionPost(req, res, reqId) {
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  const action = (req.body || {}).action;
  if (action === 'extension-request') return handleExtensionRequest(req, res, reqId, me);
  if (action === 'extension-decide') return handleExtensionDecide(req, res, reqId, me);
  if (action === 'extension-escalate') return handleExtensionEscalate(req, res, reqId, me);
  if (action === 'extension-support-decide') return handleExtensionSupportDecide(req, res, reqId, me);
  return lib.genericError(res, 400, 'bad_action', reqId);
}

// §8 (2026-12-01) — record a manual dispute decision on the server.
// Before this action the admin decision buttons moved money via
// /api/payments/release and then set the dispute decided in localStorage
// only, so the Neon row stayed 'open' with decision NULL (proven on
// dispute #3, 2026-12-01). This handler moves NO money and touches NO
// order row — the payout finalize already transitions the order, and the
// state machine accepts the payout while the dispute is 'open' OR after
// it is 'decided'. The client calls this AFTER the payout succeeds (F2
// order: payout first, decide second). Idempotent: a re-decide with the
// same decision and amounts returns 200 alreadyRecorded (a retry after
// a lost response must succeed); a different decision is 409
// already_decided. Amounts: 'refund' records refundPi only, 'release'
// records releasePi only, 'partial' records BOTH (the schema's
// disputes_partial_needs_amounts constraint requires both non-null).
async function handleDisputeDecide(req, res, reqId) {
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  if (!lib.isAdminUid(me.uid)) {
    return lib.genericError(res, 403, 'not_admin', reqId);
  }
  const body = req.body || {};
  const disputeId = typeof body.disputeId === 'string' ? body.disputeId.trim() : '';
  const decision = typeof body.decision === 'string' ? body.decision.trim() : '';
  if (!AI_UUID_RE.test(disputeId)) {
    return lib.genericError(res, 400, 'bad_dispute_id', reqId);
  }
  if (decision !== 'refund' && decision !== 'release' && decision !== 'partial') {
    return lib.genericError(res, 400, 'bad_decision', reqId);
  }
  const rawRelease = (body.releasePi === null || body.releasePi === undefined) ? null : Number(body.releasePi);
  const rawRefund = (body.refundPi === null || body.refundPi === undefined) ? null : Number(body.refundPi);
  const badAmount = (v) => v !== null && (!Number.isFinite(v) || v < 0 || v > 10000);
  if (badAmount(rawRelease) || badAmount(rawRefund)) {
    return lib.genericError(res, 400, 'bad_decision_amount', reqId);
  }
  if (decision === 'partial' && (rawRelease === null || rawRefund === null)) {
    return lib.genericError(res, 400, 'partial_needs_amounts', reqId);
  }
  // Only the deciding side's amount is stored; the other side stays NULL.
  // (round2(null) is 0, so the null must be preserved BEFORE rounding.)
  const rel = (decision === 'release' || decision === 'partial') && rawRelease !== null ? lib.round2(rawRelease) : null;
  const ref = (decision === 'refund' || decision === 'partial') && rawRefund !== null ? lib.round2(rawRefund) : null;
  if ((decision === 'refund' && ref === null) || (decision === 'release' && rel === null)) {
    return lib.genericError(res, 400, 'bad_decision_amount', reqId);
  }
  // The same-decision check, used both for the plain re-decide and for
  // the lost-race re-read after the UPDATE below finds no open row.
  const sameDecision = (row) => row.decision === decision &&
    lib.round2(Number(row.decision_release_pi) || 0) === lib.round2(rel || 0) &&
    lib.round2(Number(row.decision_refund_pi) || 0) === lib.round2(ref || 0);
  let decided;
  try {
    decided = await db.withTx(async (tx) => {
    const row = await tx.queryOne(
      'SELECT id, status, decision, decision_release_pi, decision_refund_pi, decided_at FROM disputes WHERE id = $1',
      [disputeId]);
    if (!row) return { error: [404, 'dispute_not_found'] };
    if (row.status === 'decided') {
      if (!sameDecision(row)) return { error: [409, 'already_decided'] };
      return { alreadyRecorded: true, decision: row.decision, releasePi: row.decision_release_pi, refundPi: row.decision_refund_pi, decidedAt: row.decided_at };
    }
    if (row.status !== 'open') return { error: [409, 'dispute_not_open'] };
    const updated = await tx.queryOne(
      'UPDATE disputes SET status = $1, decision = $2, decision_release_pi = $3, decision_refund_pi = $4, decided_by_uid = $5, decided_at = now() ' +
      'WHERE id = $6 AND status = $7 RETURNING decided_at',
      ['decided', decision, rel, ref, me.uid, disputeId, 'open']);
    if (!updated) {
      // Lost a race with another decide: re-read and apply the same
      // idempotency rule instead of failing the retry.
      const again = await tx.queryOne(
        'SELECT status, decision, decision_release_pi, decision_refund_pi, decided_at FROM disputes WHERE id = $1',
        [disputeId]);
      if (again && again.status === 'decided') {
        if (!sameDecision(again)) return { error: [409, 'already_decided'] };
        return { alreadyRecorded: true, decision: again.decision, releasePi: again.decision_release_pi, refundPi: again.decision_refund_pi, decidedAt: again.decided_at };
      }
      return { error: [409, 'dispute_not_open'] };
    }
    // PR #61 (F2): the decision and its audit row commit together —
    // a failed audit write rolls the decision back instead of
    // completing with no record. Idempotent replays (alreadyRecorded)
    // never reach this line, so one decision is still one row.
    await lib.recordAdminAuditTx(tx, {
      actorUid: me.uid, action: 'dispute_decide', targetType: 'dispute',
      targetId: disputeId, decision: decision,
      detail: { releasePi: rel, refundPi: ref },
    });
    return { alreadyRecorded: false, decision: decision, releasePi: rel, refundPi: ref, decidedAt: updated.decided_at };
  });
  } catch (err) {
    if (String((err && err.message) || '').indexOf('audit_write_failed') === 0) {
      return lib.genericError(res, 500, 'audit_write_failed', reqId);
    }
    throw err;
  }
  if (decided.error) {
    return lib.genericError(res, decided.error[0], decided.error[1], reqId);
  }
  return res.status(200).json({
    ok: true, requestId: reqId, disputeId: disputeId, decision: decided.decision,
    releasePi: decided.releasePi === null ? null : Number(decided.releasePi),
    refundPi: decided.refundPi === null ? null : Number(decided.refundPi),
    alreadyRecorded: !!decided.alreadyRecorded,
    decidedAt: decided.decidedAt ? new Date(decided.decidedAt).toISOString() : null,
  });
}


// PR #44 (K1 + H1): admin-only fetch of ONE order by its server id.
// GET /api/orders returns orders only to their buyer/seller, so the
// admin's device has no local order for the other party's order — and
// the dispute decide handler and the insurance approve&pay handler both
// silently did nothing (fake success) when the local order was missing.
// This action gives the admin the order's amounts, payment id and uids
// so the payout and the decision can actually reach the server. It
// returns the same row shape as the GET list (mapOrderRow), so the
// client reuses serverOrderToLocal unchanged. It moves no money and
// changes no state; a missing order is 404, never an empty success.
async function handleOrderFetch(req, res, reqId) {
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  if (!lib.isAdminUid(me.uid)) {
    return lib.genericError(res, 403, 'not_admin', reqId);
  }
  const body = req.body || {};
  const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : '';
  if (!AI_UUID_RE.test(orderId)) {
    return lib.genericError(res, 400, 'bad_order_id', reqId);
  }
  const row = await db.queryOne(
    'SELECT o.*, l.title AS listing_title, ' +
    'bu.pi_username AS buyer_username, su.pi_username AS seller_username ' +
    'FROM orders o LEFT JOIN listings l ON l.id = o.listing_id ' +
    'LEFT JOIN users bu ON bu.pi_uid = o.buyer_uid ' +
    'LEFT JOIN users su ON su.pi_uid = o.seller_uid ' +
    'WHERE o.server_order_id = $1',
    [orderId]);
  if (!row) {
    return lib.genericError(res, 404, 'order_not_found', reqId);
  }
  return res.status(200).json({ ok: true, order: mapOrderRow(row), requestId: reqId });
}

// F11 AI-assisted arbitration (api/payments/_ai.js). Admin only: the AI
// recommendation is advisory and arbitrator-only — it is never shown to
// the buyer or seller, and it never moves money. The handler maps the
// module's public error codes to HTTP statuses; anything else bubbles to
// the module-level catch (500 server_error).
const AI_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function handleAiPost(req, res, reqId) {
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  if (!lib.isAdminUid(me.uid)) {
    return lib.genericError(res, 403, 'not_admin', reqId);
  }
  const body = req.body || {};
  const action = body.action;
  try {
    if (action === 'ai-start') {
      // PR #56 (H-2, decision (ب)): no AI run starts without the explicit
      // consent confirmed in the admin dialog (body.consent === true).
      // Checked before startAiRun so a refused start creates no ai_runs
      // row and consumes no ai_attempt.
      if (body.consent !== true) {
        return lib.genericError(res, 409, 'ai_consent_required', reqId);
      }
      const st = await ai.startAiRun({ disputeId: body.disputeId, force: !!body.force, lang: body.lang, consentByUid: me.uid });
      return res.status(202).json({ ok: true, requestId: reqId, job: st });
    }
    if (action === 'ai-status') {
      if (body.advance === false) {
        const st = await ai.aiRunStatus({ disputeId: body.disputeId, runId: body.runId });
        return res.status(200).json({ ok: true, requestId: reqId, job: st });
      }
      // Advance at most one step per call (the stepped job). The caller may
      // name the dispute or the run; a terminal run returns its stored
      // state without advancing.
      let runId = body.runId;
      if (!runId && body.disputeId && AI_UUID_RE.test(String(body.disputeId))) {
        const st0 = await ai.aiRunStatus({ disputeId: body.disputeId });
        runId = st0 && st0.runId;
      }
      if (!runId) {
        return lib.genericError(res, 404, 'ai_job_not_found', reqId);
      }
      const st = await ai.advanceAiRun({ runId: runId });
      return res.status(200).json({ ok: true, requestId: reqId, job: st });
    }
    return lib.genericError(res, 400, 'bad_action', reqId);
  } catch (err) {
    if (err && err.code === 'ai_already_run' && err.existingRun) {
      // Return the existing completed run's state with the 409, so the
      // frontend can show it instead of failing blindly.
      const st = await ai.aiRunStatus({ runId: err.existingRun.run_id });
      return res.status(409).json({ ok: false, error: 'ai_already_run', requestId: reqId, job: st });
    }
    if (err && err.code) {
      return lib.genericError(res, err.status || 400, err.code, reqId);
    }
    throw err;
  }
}

module.exports = async (req, res) => {
  if (lib.applyCors(req, res)) return;
  const reqId = lib.newRequestId();
  if (!lib.dbEnabled()) {
    return lib.genericError(res, 500, 'server_not_configured', reqId);
  }
  // F5: rate limiting (per endpoint + client IP; 429 + Retry-After).
  // Consolidated F11 actions keep their own keys: 'disputes' and
  // 'extensions' at 30/min each (see RATE_LIMITS); ship/deliver/pickup-delivered and the
  // orders list stay on 'orders'. The key is picked per action, so the
  // consolidation changes no limit.
  let rateKey = 'orders';
  if (req.method === 'POST') {
    const a = (req.body || {}).action;
    if (a === 'open-dispute' || a === 'dispute-decide' || a === 'order-fetch' || a === 'dispute-upload-token') rateKey = 'disputes';
    else if (a === 'extension-request' || a === 'extension-decide' ||
             a === 'extension-escalate' || a === 'extension-support-decide') rateKey = 'extensions';
    else if (a === 'ai-start' || a === 'ai-status') rateKey = 'ai';
    else if (a === 'sync-push' || a === 'sync-pull') rateKey = 'sync';
  } else if (req.method === 'GET') {
    const q = req.query || {};
    if (q.extensions === '1' || q.extensions === 1) rateKey = 'extensions';
    // WAVE 3 (cluster Z, D8-14): the dispute pull keeps its own key.
    if (q.disputes === '1' || q.disputes === 1) rateKey = 'disputes';
    if (q.dispute) rateKey = 'disputes';
  }
  if (await lib.checkRateLimit(req, res, rateKey)) return;
  try {
    if (req.method === 'POST') {
      // `await` matters here too: the consolidated handlers raise P0001
      // (mapped in the catch below), and a bare `return promise` would
      // let the rejection skip this catch entirely.
      return await handlePost(req, res, reqId);
    }
    if (req.method === 'GET') {
      return await handleGet(req, res, reqId);
    }
    return lib.genericError(res, 405, 'method_not_allowed', reqId);
  } catch (err) {
    // UNIQUE backstops (moved here with the handlers): a race between two
    // submits is a duplicate, not a server error.
    const action = (req.body || {}).action;
    if (err && err.code === '23505') {
      if (action === 'open-dispute') {
        return lib.genericError(res, 409, 'dispute_exists', reqId);
      }
      if (action && action.indexOf('extension-') === 0) {
        return lib.genericError(res, 409, 'extension_open_exists', reqId);
      }
    }
    // The state machine raises P0001 with a coded message (see _db.js
    // transitionCode): surface the code, never the raw SQL text.
    const code = db.transitionCode(err);
    if (code === 'missing_tracking') {
      return lib.genericError(res, 400, 'missing_tracking', reqId);
    }
    if (code === 'ship_timeout_not_reached' || code === 'inspection_window_over' ||
        code === 'invalid_transition' || code === 'invalid_actor') {
      return lib.genericError(res, 409, code, reqId);
    }
    if (code === 'order_not_found') {
      return lib.genericError(res, 404, 'order_not_found', reqId);
    }
    try { console.error('orders error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    return lib.genericError(res, 500, 'server_error', reqId);
  }
};
