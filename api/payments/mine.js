// Jiro — list my completed Pi payments (Vercel Serverless Function, Node.js)
// POST /api/payments/mine   {}  +  Authorization: Bearer <Pi accessToken>
//
// Recovery endpoint for review 2026-11-26 B2/B3: when the app was killed
// mid-payment (or the resume finished server-side), the device never created
// the escrow order. The frontend calls this after sign-in and rebuilds a
// local order for every server-completed payment that has none.
//
// Returns only the caller's own completed payments, from the server's
// in-memory record (per warm instance — a real DB is needed for production).
// No secrets are involved; the caller authenticates with their Pi token.

const lib = require('./_lib.js');

module.exports = async (req, res) => {
  if (lib.applyCors(req, res)) return;
  // F7 (M1/L4): one id per request, carried by every error response.
  const reqId = lib.newRequestId();
  if (req.method !== 'POST') {
    return lib.genericError(res, 405, 'method_not_allowed', reqId);
  }
  // F9 (P6): fail hard on Vercel without KV env — unless the DB is
  // enabled (Plan B): the completed payments live in the payments table
  // (listMyCompletedPaymentIds/getCompletedRecord are DB-backed) and KV
  // is needed only for the rate-limit counters (which fail open).
  if (!lib.dbEnabled() && lib.kvRequired(res, reqId)) return;
  // F5: rate limiting (per endpoint + client IP; 429 + Retry-After).
  if (await lib.checkRateLimit(req, res, 'mine')) return;
  try {
    const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!accessToken) {
      return lib.genericError(res, 401, 'missing_access_token', reqId);
    }
    const me = await lib.piGetMe(accessToken);
    if (!me) {
      return lib.genericError(res, 401, 'invalid_access_token', reqId);
    }
    // F4: completed payments live in KV (per-user index), not only in
    // the warm instance's memory — a cold start used to lose them.
    // F9 (C8): cap the recovery list at 200 payments — an unbounded
    // list is a slow, heavy response for a long-lived account.
    // Plan B seed: a test payment is not a real Pi payment — the
    // seeded order reaches the phone through GET /api/orders (full
    // amounts), so it must never be "recovered" here as a stub order
    // (no seller, no listing, no payout — the confirm flow cannot
    // work from a stub).
    const ids = (await lib.listMyCompletedPaymentIds(me.uid))
      .filter((id) => !lib.isTestPaymentId(id)).slice(0, 200);
    const list = [];
    for (const id of ids) {
      const v = await lib.getCompletedRecord(id);
      if (v && v.user_uid === me.uid) list.push(v);
    }
    return res.status(200).json({ ok: true, payments: list.slice(0, 200) });
  } catch (err) {
    try { console.error('mine error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    return lib.genericError(res, 500, 'server_error', reqId);
  }
};
