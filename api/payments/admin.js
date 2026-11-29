// Jiro — admin actions (Vercel Serverless Function)
// POST /api/payments/admin   { "action": "verify-seller"|"unverify-seller", "uid": "<36-char Pi uid>" }
//   + Authorization: Bearer <Pi accessToken of the admin>
//
// F7 (instinct audit 2026-11-28, H2): seller verification used to be
// localStorage-only — the admin's approve button flipped a local flag and
// the 200 Pi cap stayed on for everyone, because the server never saw the
// approval. This endpoint lets the admin add/remove a seller uid from the
// KV verified set (setVerifiedSeller), after verifying the caller IS the
// admin via /v2/me and the env-driven admin list (ADMIN_PI_USERNAMES in
// _lib.js). Without KV the endpoint answers 503 — verification is a
// server-side record and cannot be faked in memory.
const lib = require('./_lib.js');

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
    if ((action !== 'verify-seller' && action !== 'unverify-seller') || !lib.isValidPiUid(uid)) {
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
    const isOwner = lib.isAdminUsername(me.username);
    const isStaff = !isOwner && lib.dbEnabled() && (await lib.hasStaffPermission(me.uid, 'users'));
    if (!isOwner && !isStaff) {
      return lib.genericError(res, 403, 'admin_only', reqId);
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
    return lib.genericError(res, 500, 'server_error', reqId);
  }
};
