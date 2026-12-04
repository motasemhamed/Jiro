// Jiro — server-side listing price signing (Vercel Serverless Function)
// POST /api/payments/sign   { "kind": "listing"|"agreed"|"bid", "listingId": <n>, "pricePi": <display price> }
//   + Authorization: Bearer <Pi accessToken>
//
// F1 (reviewer report 2026-11-27, missed gap): the backend used to verify a
// payment against the client's own claimed price. Now the price is signed
// here, at publish / offer-accept / bid time, with HMAC-SHA256 keyed by
// PRICE_SIGN_SECRET (required — PR #55, no fallback), bound to the kind,
// the listing id, the display price and the
// caller's Pi uid (from /v2/me — the caller can only sign as themselves).
// approve.js/complete.js verify that signature before approving a payment,
// and reject any order whose sellerUid equals the payer's uid, so a buyer
// cannot re-sign a lower price as themselves.
// The signature is recorded in the listing registry (KV, same pattern as
// the payments maps); note the in-memory part is per warm instance AND per
// function isolate, so it is advisory — the HMAC in the order payload is
// what actually crosses from this function to the payment functions.
// F10 (P8): the registry key is the canonical listing id (UUID, or the
// numeric id for listings published before F10).
const lib = require('./_lib.js');

module.exports = async (req, res) => {
  if (lib.applyCors(req, res)) return;
  // F7 (M1/L4): one id per request, carried by every error response.
  const reqId = lib.newRequestId();
  if (req.method !== 'POST') {
    return lib.genericError(res, 405, 'method_not_allowed', reqId);
  }
  // F9 (P6): fail hard on Vercel without KV env — unless the DB is
  // enabled (Plan B): then the listing registry lives in Postgres
  // (persistListingRecord upserts the listings stub for UUID ids) and KV
  // is needed only for the rate-limit counters (which fail open).
  if (!lib.dbEnabled() && lib.kvRequired(res, reqId)) return;
  // F5: rate limiting (per endpoint + client IP; 429 + Retry-After).
  if (await lib.checkRateLimit(req, res, 'sign')) return;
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
    const kind = body.kind;
    // F10 (P8): the listing id is a UUID (minted at publish) or, for
    // listings published before F10, a positive integer. A fractional
    // id still fails (F9 C9) — it matches neither form.
    const listingId = body.listingId;
    const price = lib.round2(Number(body.pricePi));
    if ((kind !== 'listing' && kind !== 'agreed' && kind !== 'bid') || !lib.isValidListingId(listingId) || !(price > 0) || price > 10000) {
      return lib.genericError(res, 400, 'bad_sign_request', reqId);
    }
    const me = await lib.piGetMe(accessToken);
    if (!me) {
      return lib.genericError(res, 401, 'invalid_access_token', reqId);
    }
    // F4 (C2): a listing may be signed only by its owner. The first sign
    // for a listingId records its owner in KV; any later sign by another
    // uid is refused. Bids are exempt — the signer is the bidder, not the
    // seller (the listing-ownership check still applies to the order's
    // sellerUid at payment time, in verifyUserPayment).
    // F10 (P8): listing ids are UUIDs minted at publish, so two sellers
    // can no longer share an id and collide on the first signer. Older
    // numeric ids are still accepted (backward compatibility) — a
    // numeric id shared by two sellers still collides, first signer wins.
    if (kind === 'listing' || kind === 'agreed') {
      const rec = await lib.getListingRecord('listing', listingId);
      if (rec && rec.uid && String(rec.uid) !== String(me.uid)) {
        return lib.genericError(res, 403, 'listing_owned_by_other', reqId);
      }
    }
    // F4 (H6): the 200 Pi total-sales cap is enforced server-side for
    // every unverified seller — the old code trusted the client's
    // unverified flag (omitting it skipped the check). Exempt: the admin,
    // and sellers in the KV verified set (populated when the admin
    // approves a verification — see setVerifiedSeller; until that
    // wire-up exists every seller is treated as unverified, which is
    // the safe default on Testnet).
    if (kind === 'listing') {
      const isAdmin = lib.isAdminUid(me.uid);
      const verified = isAdmin || (await lib.isVerifiedSeller(me.uid));
      if (!verified) {
        const total = await lib.sellerTotalSales(me.uid);
        if (total + lib.round2(price / 1.02) > 200) {
          return lib.genericError(res, 422, 'cap_exceeded', reqId);
        }
      }
    }
    const sig = lib.signListingPrice(apiKey, kind, listingId, price, me.uid);
    await lib.persistListingRecord(kind, listingId); // F4 (C2): ownership record (DB stub for UUID ids, KV otherwise)
    return res.status(200).json({ ok: true, sig, uid: me.uid, kind, listingId, price });
  } catch (err) {
    // PR #55 (M-5): a missing PRICE_SIGN_SECRET is a configuration
    // failure, not a generic error — answer with the named code so
    // the operator sees it immediately (the secret is set on
    // Production + Preview; Development intentionally has none).
    if (err && err.code === 'price_sign_secret_missing') {
      try { console.error('sign error [' + reqId + ']: price_sign_secret_missing'); } catch (e) {}
      return lib.genericError(res, 500, 'price_sign_secret_missing', reqId);
    }
    try { console.error('sign error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    return lib.genericError(res, 500, 'server_error', reqId);
  }
};
