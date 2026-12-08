// Jiro — admin actions (Vercel Serverless Function)
// POST /api/payments/admin   { "action": "verify-seller"|"unverify-seller", "uid": "<36-char Pi uid>" }
// POST /api/payments/admin   { "action": "list-users" }  (Phase 2: admin users tab reads the server user list)
// POST /api/payments/admin   { "action": "seed-test-order" }  (Plan B seed: owner-only, Testnet-only —
//   creates a 100 Pi TEST order in escrow with no Pi payment, so the owner can exercise the full
//   lifecycle from the phone; a seeded release is always a dry run — see _release.js)
//   + Authorization: Bearer <Pi accessToken of the admin>
//
// PR #64 (F4, v6 audit, owner decision (a) 2026-12-04): server-side
// verification storage, same pattern as dispute evidence (PR #47):
//   action "verification-upload-token" {kind, contentType} — the SELLER
//     themself, for their OWN uid only (the uid comes from the Pi token,
//     never the body). Returns a short-lived Blob client-upload token
//     (30 min) constrained to one pathname in verifications/<uid>/, one
//     content type, and the per-kind byte cap. The browser PUTs the file
//     directly to Blob; missing BLOB_READ_WRITE_TOKEN is 500
//     blob_not_configured. kinds: id-photo | selfie | video.
//   action "verification-submit" {idName, idNumberLast4, idPhotoRef,
//     selfieRef, videoRef?, consent} — the seller themself. consent must
//     be true or the submit is 409 verification_consent_required (PR #56
//     shape). The refs must be Blob URLs in the caller's own
//     verifications/<uid>/ folder (anything else is 400
//     bad_verification_ref); one pending request per user (409
//     verification_pending). Writes the pending verifications row
//     (id_name, last4, refs, consent_at) in one transaction. Without a
//     DB the endpoint answers 500 server_not_configured — fail-closed,
//     never a silent local queue.
//   action "verification-queue" — admin only. The pending requests
//     first, then decided history (cap 50), WITH the document refs —
//     this is the admin review path: the admin can finally SEE the
//     documents from another device before approving/rejecting.
//   action "verification-status" — the caller themself. Their latest
//     verification row (status + own refs), or null when they never
//     submitted. A caller sees only their own row, never another's.
const lib = require('./_lib.js');
// PR #64 (F4): the Blob client token is generated here (local HMAC
// signing, no network) — same import and same control-plane URL as the
// dispute-evidence token in api/orders.js (PR #47). No new secret: the
// existing BLOB_READ_WRITE_TOKEN is the only credential involved.
const { generateClientTokenFromReadWriteToken } = require('@vercel/blob/client');
const BLOB_API_URL = 'https://vercel.com/api/blob';
const BLOB_API_VERSION = '13';
const BLOB_TOKEN_TTL_MS = 30 * 60 * 1000; // client tokens live 30 min
const BLOB_MAX_URL_CHARS = 2000;
// Per-kind byte caps mirror the dispute-evidence caps (PR #47): photos
// are downscaled JPEGs, video is the 3 MB shrunk webm/mp4.
const VERIF_BLOB_MAX_BYTES = { 'id-photo': 3200000, selfie: 3200000, video: 3145728 };
// Photos: JPEG (the downscaler's output) or PNG (a small phone photo
// passes downscalePhotoFile through as-is, so it may stay PNG —
// accepting it here avoids a second client-side conversion; the size
// cap still applies). Video: webm (MediaRecorder on Android) or mp4.
const VERIF_BLOB_ALLOWED_TYPES = {
  'id-photo': ['image/jpeg', 'image/png'],
  selfie: ['image/jpeg', 'image/png'],
  video: ['video/webm', 'video/mp4'],
};
const VERIF_BLOB_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'video/webm': 'webm', 'video/mp4': 'mp4' };

// A verification Blob URL is only accepted when it lives in the
// caller's own verifications/<uid>/ folder on a Blob store host — an
// arbitrary external URL, or another user's folder, is never accepted
// as verification material (same shape as isBlobUrl in api/orders.js).
function isVerificationBlobUrl(ref, uid) {
  if (typeof ref !== 'string' || ref.length > BLOB_MAX_URL_CHARS) return false;
  let u;
  try { u = new URL(ref); } catch (_) { return false; }
  if (u.protocol !== 'https:') return false;
  if (!u.hostname.endsWith('.blob.vercel-storage.com')) return false;
  return u.pathname.indexOf('/verifications/' + uid + '/') === 0;
}

// F7 (instinct audit 2026-11-28, H2): seller verification used to be
// localStorage-only — the admin's approve button flipped a local flag and
// the 200 Pi cap stayed on for everyone, because the server never saw the
// approval. This endpoint lets the admin add/remove a seller uid from the
// KV verified set (setVerifiedSeller), after verifying the caller IS the
// admin via /v2/me and the env-driven admin list (ADMIN_PI_UIDS in
// _lib.js). Without KV the endpoint answers 503 — verification is a
// server-side record and cannot be faked in memory.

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
    // PR #64 (F4): verification-submit / -upload-token / -status are
    // own-uid user actions (the uid comes from the Pi token, never the
    // body); verification-queue is admin-only like verify-seller.
    const VERIF_USER_ACTIONS = ['verification-upload-token', 'verification-submit', 'verification-status'];
    const KNOWN_ACTIONS = ['list-users', 'seed-test-order', 'verify-seller', 'unverify-seller', 'verification-queue'].concat(VERIF_USER_ACTIONS);
    if (KNOWN_ACTIONS.indexOf(action) < 0) {
      return lib.genericError(res, 400, 'bad_admin_request', reqId);
    }
    if ((action === 'verify-seller' || action === 'unverify-seller') && !lib.isValidPiUid(uid)) {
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
    // PR #64 (F4): the three user actions are own-uid only (enforced
    // per-action below); every other action on this endpoint stays
    // admin-only.
    if (VERIF_USER_ACTIONS.indexOf(action) < 0 && !isOwner && !isStaff) {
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
    // PR #64 (F4): server-side verification storage — the submitter's
    // own actions (upload token, submit, own status) and the admin
    // review queue. The document URLs are handed out ONLY here: to the
    // owning user, or to an admin via the queue. Nothing in this file
    // ever returns another user's documents to a non-admin.
    if (action === 'verification-upload-token') {
      // Mirror of handleDisputeUploadToken (api/orders.js, PR #47):
      // the caller is checked against their OWN uid (from the Pi
      // token), and the token constrains the upload to one pathname in
      // verifications/<uid>/, one content type, and the per-kind byte
      // cap; it expires in 30 min. No pending-request check here — an
      // upload is harmless; the submit enforces one-pending.
      const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
      const contentType = typeof body.contentType === 'string' ? body.contentType.trim().toLowerCase() : '';
      if (kind !== 'id-photo' && kind !== 'selfie' && kind !== 'video') {
        return lib.genericError(res, 400, 'bad_verification_kind', reqId);
      }
      if (VERIF_BLOB_ALLOWED_TYPES[kind].indexOf(contentType) < 0) {
        return lib.genericError(res, 400, 'bad_content_type', reqId);
      }
      const rwToken = process.env.BLOB_READ_WRITE_TOKEN || '';
      if (!rwToken) {
        return lib.genericError(res, 500, 'blob_not_configured', reqId);
      }
      const pathname = 'verifications/' + me.uid + '/' + kind + '.' + VERIF_BLOB_EXT[contentType];
      let token;
      try {
        token = await generateClientTokenFromReadWriteToken({
          token: rwToken,
          pathname: pathname,
          allowedContentTypes: VERIF_BLOB_ALLOWED_TYPES[kind],
          maximumSizeInBytes: VERIF_BLOB_MAX_BYTES[kind],
          validUntil: Date.now() + BLOB_TOKEN_TTL_MS,
          addRandomSuffix: true,
        });
      } catch (err) {
        try { console.error('verification blob token error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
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
    if (action === 'verification-submit') {
      // PR #56 shape: explicit consent is the gate — without it the
      // documents must never reach the server.
      if (body.consent !== true) {
        return lib.genericError(res, 409, 'verification_consent_required', reqId);
      }
      const idName = typeof body.idName === 'string' ? body.idName.trim() : '';
      const idNumberLast4 = typeof body.idNumberLast4 === 'string' ? body.idNumberLast4.trim() : '';
      const idPhotoRef = typeof body.idPhotoRef === 'string' ? body.idPhotoRef : '';
      const selfieRef = typeof body.selfieRef === 'string' ? body.selfieRef : '';
      const videoRef = typeof body.videoRef === 'string' ? body.videoRef : '';
      if (!idName || [...idName].length > 100) {
        return lib.genericError(res, 400, 'invalid_verification_name', reqId);
      }
      if (!/^[0-9]{4}$/.test(idNumberLast4)) {
        return lib.genericError(res, 400, 'invalid_id_last4', reqId);
      }
      if (!isVerificationBlobUrl(idPhotoRef, me.uid) || !isVerificationBlobUrl(selfieRef, me.uid) ||
          (videoRef && !isVerificationBlobUrl(videoRef, me.uid))) {
        return lib.genericError(res, 400, 'bad_verification_ref', reqId);
      }
      if (!lib.dbEnabled()) {
        return lib.genericError(res, 500, 'server_not_configured', reqId);
      }
      const dbm = require('./_db.js');
      const submitted = await dbm.withTx(async (tx) => {
        await tx.query(
          'INSERT INTO users (pi_uid, pi_username, last_seen_at) VALUES ($1, $2, now()) ' +
          'ON CONFLICT (pi_uid) DO UPDATE SET pi_username = COALESCE(EXCLUDED.pi_username, users.pi_username), last_seen_at = now()',
          [me.uid, me.username || null]);
        const existing = await tx.queryOne(
          "SELECT id FROM verifications WHERE user_uid = $1 AND status = 'pending' LIMIT 1",
          [me.uid]);
        if (existing) return { error: [409, 'verification_pending'] };
        const row = await tx.queryOne(
          'INSERT INTO verifications (user_uid, status, national_id_last4, id_name, id_photo_ref, selfie_ref, video_ref, consent_at) ' +
          'VALUES ($1, \'pending\', $2, $3, $4, $5, $6, now()) RETURNING id, submitted_at',
          [me.uid, idNumberLast4, idName, idPhotoRef, selfieRef, videoRef || null]);
        return { row: row };
      });
      if (submitted.error) {
        return lib.genericError(res, submitted.error[0], submitted.error[1], reqId);
      }
      return res.status(200).json({
        ok: true,
        action: action,
        status: 'pending',
        verificationId: String(submitted.row.id),
        submittedAt: submitted.row.submitted_at ? new Date(submitted.row.submitted_at).toISOString() : null,
        requestId: reqId,
      });
    }
    if (action === 'verification-queue') {
      // Admin only (the gate above already enforced it). Pending
      // requests first, then decided history — WITH the document refs,
      // so the admin can SEE the evidence from another device before
      // deciding. Cap 50, latest first within each group.
      if (!lib.dbEnabled()) {
        return lib.genericError(res, 500, 'server_not_configured', reqId);
      }
      const rows = await require('./_db.js').query(
        'SELECT v.id, v.user_uid, u.pi_username, v.id_name, v.national_id_last4, v.id_photo_ref, v.selfie_ref, v.video_ref, ' +
        "v.status, v.submitted_at, v.decided_by_uid, v.decided_at FROM verifications v LEFT JOIN users u ON u.pi_uid = v.user_uid " +
        "ORDER BY CASE WHEN v.status = 'pending' THEN 0 ELSE 1 END, v.submitted_at DESC LIMIT 50"
      );
      return res.status(200).json({
        ok: true,
        action: action,
        // PR #74 (H-03): the document refs are PRIVATE Blob URLs now —
        // the admin gets signed proxy URLs, never the raw Blob URL.
        // A ref that maps to null (no Blob token to sign with) renders
        // as no image, never as a bare private URL.
        verifications: rows.map((r) => ({
          id: String(r.id),
          uid: String(r.user_uid),
          username: r.pi_username || null,
          idName: r.id_name || null,
          idNumberLast4: r.national_id_last4 || null,
          idPhotoRef: lib.blobMediaProxyUrl(r.id_photo_ref),
          selfieRef: lib.blobMediaProxyUrl(r.selfie_ref),
          videoRef: lib.blobMediaProxyUrl(r.video_ref),
          status: r.status,
          submittedAt: r.submitted_at ? new Date(r.submitted_at).toISOString() : null,
          decidedByUid: r.decided_by_uid || null,
          decidedAt: r.decided_at ? new Date(r.decided_at).toISOString() : null,
        })),
        requestId: reqId,
      });
    }
    if (action === 'verification-status') {
      // The caller themself: their latest verification row, or null.
      // A caller sees only their own row — the query is keyed by the
      // uid from the Pi token, never by a body parameter.
      if (!lib.dbEnabled()) {
        return lib.genericError(res, 500, 'server_not_configured', reqId);
      }
      const row = await require('./_db.js').queryOne(
        'SELECT id, user_uid, id_name, national_id_last4, id_photo_ref, selfie_ref, video_ref, status, submitted_at, decided_at ' +
        'FROM verifications WHERE user_uid = $1 ORDER BY submitted_at DESC LIMIT 1',
        [me.uid]);
      return res.status(200).json({
        ok: true,
        action: action,
        // PR #74 (H-03): same signed proxy URLs as the queue — the
        // owner sees their own documents through the proxy, never as
        // bare private Blob URLs.
        verification: row ? {
          id: String(row.id),
          status: row.status,
          idName: row.id_name || null,
          idNumberLast4: row.national_id_last4 || null,
          idPhotoRef: lib.blobMediaProxyUrl(row.id_photo_ref),
          selfieRef: lib.blobMediaProxyUrl(row.selfie_ref),
          videoRef: lib.blobMediaProxyUrl(row.video_ref),
          submittedAt: row.submitted_at ? new Date(row.submitted_at).toISOString() : null,
          decidedAt: row.decided_at ? new Date(row.decided_at).toISOString() : null,
        } : null,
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
