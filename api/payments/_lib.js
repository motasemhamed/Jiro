// Jiro — shared backend helpers (Vercel Serverless Functions).
// Files in api/payments/ starting with "_" are NOT endpoints (Vercel ignores
// them as functions); they are required by approve.js / complete.js /
// incomplete.js / release.js. No secrets here: PI_API_KEY and APP_WALLET_SEED
// come from Vercel env vars only.
//
// What this fixes (review 2026-11-26):
// - B5: the backend now fetches every payment from Pi and verifies the payer,
//   direction, amount and status instead of trusting the client.
// - B10: in-memory idempotency registries (per warm instance; a real DB is
//   still needed for production — see the fix log).
// - M35: coupons are validated server-side from this table.
// F1 (reviewer report 2026-11-27):
// - #11: the buyer total no longer adds a second 2% — the display price
//   already includes it. A 100 Pi item now expects exactly 102.6 Pi
//   (102 + 0.6 shipping); the seller is paid 98 (see release.js / F2).
// - #7: demo (seeded) listings are NOT purchasable — any order for a catalog
//   id is rejected outright.
// - Missed gap: user-listing prices are verified by an HMAC signature
//   (POST /api/payments/sign, key = PRICE_SIGN_SECRET) bound to listing id +
//   display price + signer uid; the seller can never be the payer.
// - Boost: a flat 2.5 Pi service fee — the order must say boost:true and
//   the amount must match exactly.
// - A2U: recipient uids must be full 36-char UUIDs (see release.js).
// F2 (reviewer report 2026-11-27, #2): release.js now wires confirm-receipt,
// the 5-day auto-release sweep and dispute decisions to real A2U payouts
// (kind "release" / "refund" / "partial"); a refund payout with no
// caller uid takes its recipient from Pi's own record of the original
// payment. (PR #72: the legacy partial_seller / partial_buyer kinds
// are removed; the atomic 'partial' resolves both recipients server-side.)
// F3:
// - #13: CORS — applyCors() (origins below) answers OPTIONS preflights.
// - #12: per-seller total sales (recordSellerSale) backstop for the 200 Pi
//   unverified-seller cap; sign.js enforces it for kind "listing".
// - #18: expectedOrderTotal now honours a single-order coupon code (same
//   COUPONS table as the cart).
// F4 (code audit 2026-11-27, C1/C2/C3/H7/H4/H6 + mediums):
// - KV (Vercel KV / Upstash Redis, store "jiro-kv") is now the durable
//   store for the registries below (env KV_REST_API_URL /
//   KV_REST_API_TOKEN, auto-injected when the store is linked to the
//   project). Without those vars the code falls back to the in-memory
//   Maps (local dev only) and logs it once.
// - Payout ledger per origPaymentId (C1), server order records (C1),
//   listing-ownership registry (C2), approved-payment records for the
//   incomplete resume path (C3), server-generated order ids (H4),
//   server-enforced 200 Pi cap (H6), single-use coupons + bundle by
//   signed sellerUid, PRICE_SIGN_SECRET (M-key), exact amount
//   comparison (M-tolerance).

// F5 (code audit 2026-11-27, leftovers):
// - Rate limiting (M-limit/CSP): per-endpoint sliding window per
//   client IP (checkRateLimit, best-effort per warm instance).
// - CORS: localhost:3000 is allowed only outside Production
//   (VERCEL_ENV; a missing value means a local run).
// - CSP is enforced by the meta tag in index.html + vercel.json.
//
// F7 (instinct audit 2026-11-28, verified 2026-11-28):
// - H-6 (PR #54): ADMIN_PI_UIDS from env (isAdminUid), fallback owner uid.
// - H8-shipping: expectedOrderTotal enforces method vs shipping charge.
// - M1/L4: request ids (newRequestId, genericError reqId + X-Request-Id).
// - M7: matchIncompletePayment / incompletePaymentKey for the stuck
//   A2U resume (see release.js). No payout-flow or cap-logic change.
//
// F8 (2026-11-28):
// - resumeIncompletePayment moved here from release.js (shared by the
//   single-call path and the stepped POST /api/payments/a2u endpoint).
// - RATE_LIMITS gains 'a2u' (60/min): one A2U row costs 3 calls
//   (create/submit/complete), a 5-row batch 15, plus step retries.
const crypto = require('crypto');
const PI_API_BASE = 'https://api.minepi.com/v2';
const APP_SLUG = 'jiro-gzyr';

// Seeded (demo) listing catalog: id -> [pricePi, sellerName]. Extracted from
// the frontend SEED array (42 listings). Used ONLY to REJECT purchases of
// demo listings — they are not for sale (F1 #7). User-created listings are
// verified by price signature instead (see signListingPrice/verifyPriceSig).
const SEED_CATALOG = {1:[14.5,"Nile Tech Store"],2:[6.5,"Youssef K."],3:[7.8,"Style Hub"],4:[4.2,"Dina W."],5:[185,"Nile Tech Store"],6:[79,"Ahmed T."],7:[34.5,"Home Plus"],8:[23,"Mahmoud E."],9:[62,"Book Corner"],10:[42,"Mona R."],11:[18,"Book Corner"],12:[9.5,"Salma H."],13:[98.5,"Nile Phones"],14:[65,"Karim S."],15:[56,"Office Mart"],16:[28.5,"Tarek N."],17:[139,"Nile Tech Store"],18:[89,"Omar F."],19:[11.5,"Style Hub"],20:[6.8,"Nour E."],21:[21,"Sport Zone"],22:[9.5,"Peter G."],23:[6.2,"Kids Land"],24:[3.4,"Heba S."],25:[9.5,"Sara M."],26:[4.8,"Rania K."],27:[7.4,"Delta Market"],28:[3.9,"Delta Market"],29:[68,"Damietta Woodworks"],30:[49,"Wael D."],31:[169,"Home Plus"],32:[115,"Hassan A."],33:[39,"Kids Land"],34:[14.5,"Fady M."],35:[64,"Sport Zone"],36:[11.5,"Gym Outlet"],37:[7.2,"Book Corner"],38:[3.8,"Mostafa A."],39:[17.5,"Pixel Store"],40:[11,"Pixel Store"],41:[12.9,"Auto Care"],42:[8.7,"Samy R."]};

const COUPONS = { JIRO10: 10, WELCOME5: 5 };
const COMMISSION_RATE = 0.02; // flat 2% per side
const SHIPPING_PI = 0.6; // once per cart / per single order
const BUNDLE_RATE = 0.05; // 5% off a seller's items when buying 2+ from them
const BOOST_PRICE_PI = 2.5; // flat boost fee (F1): no commission, no shipping
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isValidPiUid(u) { return typeof u === 'string' && UUID_RE.test(u.trim()); }

// PR #54 (H-6): admin rights are keyed on the caller's Pi uid (immutable),
// never on the Pi username (usernames can change). The list comes from the
// env var ADMIN_PI_UIDS (comma-separated 36-char UUIDs) and falls back to
// the owner's uid when the var is absent, so nothing breaks. A malformed
// entry is ignored — never granted, never fails open. The frontend keeps
// its own copy as the UI gate only — this server list is authoritative for
// every money-moving admin check.
const OWNER_PI_UID = ''; /* owner's Pi uid in THIS (mainnet) app is not yet recorded (Pi uids differ per app; the old-app uid was removed 2026-12-31). Set it here + index.html, or via env ADMIN_PI_UIDS, to enable the sole admin. */
const ADMIN_PI_UIDS = (process.env.ADMIN_PI_UIDS || OWNER_PI_UID).split(',').map(function (s) { return s.trim().toLowerCase(); }).filter(function (s) { return isValidPiUid(s); });
function isAdminUid(uid) {
  if (!uid) return false;
  return ADMIN_PI_UIDS.indexOf(String(uid).trim().toLowerCase()) >= 0;
}
// Sole-owner bootstrap (2026-12-31): a Pi uid differs per app, so the
// owner's uid in a newly migrated app is unknown until he signs in there.
// The owner is therefore also recognised by his Pi username, but ONLY as
// returned by Pi itself from piGetMe() (/v2/me with the caller's access
// token) — never from any client-supplied field. That verified identity
// carries his real per-app uid with it, so he is the sole admin in every
// app (old, staging, mainnet) with no uid to record or paste anywhere.
const OWNER_PI_USERNAME = 'motasemhamed';
function isAdminUser(me) {
  if (!me) return false;
  if (isAdminUid(me.uid)) return true;
  return String(me.username || '').trim().toLowerCase() === OWNER_PI_USERNAME;
}

// PR #74 (H-03, v8 audit): private Blob media — signed proxy URLs.
// Verification documents and dispute evidence upload PRIVATE now
// (index.html sends x-access "private"), so a raw Blob URL no longer
// loads in any browser. The admin (and a dispute's own parties) read
// them through GET /api/orders?action=blob-media&token=...&u=...,
// where the token is a short-lived HMAC over the URL + expiry, keyed
// by the existing BLOB_READ_WRITE_TOKEN — no new secret, and the
// token itself is the authorisation (no Pi token in an <img> URL,
// which would leak into logs). blobMediaProxyUrl() maps a stored ref:
// data: URLs pass through unchanged (legacy local evidence), Blob
// URLs become signed proxy URLs, anything else becomes null (never
// served). Without BLOB_READ_WRITE_TOKEN no token can be minted and
// the ref maps to null — fail-closed, never a bare private URL in
// the UI.
const BLOB_MEDIA_TOKEN_TTL_MS = 15 * 60 * 1000; // signed media URLs live 15 min
const BLOB_MEDIA_MAX_URL_CHARS = 2000;
function isBlobHostUrl(ref) {
  if (typeof ref !== 'string' || !ref || ref.length > BLOB_MEDIA_MAX_URL_CHARS) return false;
  let u;
  try { u = new URL(ref); } catch (_) { return false; }
  if (u.protocol !== 'https:') return false;
  return u.hostname.endsWith('.blob.vercel-storage.com');
}
function signBlobMediaUrl(url) {
  const key = process.env.BLOB_READ_WRITE_TOKEN || '';
  if (!key || !isBlobHostUrl(url)) return null;
  const exp = Date.now() + BLOB_MEDIA_TOKEN_TTL_MS;
  const mac = crypto.createHmac('sha256', key).update(String(exp) + '\n' + url).digest('hex');
  return String(exp) + '.' + mac;
}
function verifyBlobMediaToken(token, url) {
  const key = process.env.BLOB_READ_WRITE_TOKEN || '';
  if (!key || typeof token !== 'string' || !isBlobHostUrl(url)) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const exp = Number(token.slice(0, dot));
  if (!Number.isFinite(exp) || exp <= Date.now()) return false;
  const mac = crypto.createHmac('sha256', key).update(String(exp) + '\n' + url).digest('hex');
  const given = token.slice(dot + 1);
  if (given.length !== mac.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(mac)); }
  catch (_) { return false; }
}
function blobMediaProxyUrl(ref) {
  if (typeof ref !== 'string' || !ref) return null;
  if (ref.indexOf('data:') === 0) return ref;
  if (!isBlobHostUrl(ref)) return null;
  const token = signBlobMediaUrl(ref);
  if (!token) return null;
  return '/api/orders?action=blob-media&token=' + encodeURIComponent(token) + '&u=' + encodeURIComponent(ref);
}

// Plan B seed (live purchase test, 2026-11-29): the canonical test
// marker is the 'test-seed:' prefix on an order's pi_payment_id
// (orders.pi_payment_id is UNIQUE NOT NULL, so the prefix can never
// collide with a real Pi payment id, which Pi itself issues).
// migrated_from='test-seed' is set on the same rows as a second,
// human-readable marker. A test order has NO Pi payment behind it:
// releasing it must be a dry run (see _release.js) and it must never
// count toward sales totals, the ledger, or ratings.
const TEST_SEED_PREFIX = 'test-seed:';
function isTestPaymentId(id) {
  return typeof id === 'string' && id.indexOf(TEST_SEED_PREFIX) === 0;
}
function isTestOrder(order) {
  if (!order) return false;
  if (isTestPaymentId(order.pi_payment_id || order.piPaymentId)) return true;
  if (order.migrated_from === 'test-seed' || order.migratedFrom === 'test-seed') return true;
  return false;
}

function round2(x) { return Math.round(x * 100) / 100; }
function displayPriceOf(pricePi) { return round2(pricePi * (1 + COMMISSION_RATE)); }

// ---- F1: listing price signatures -------------------------------------
// A listing's price is signed server-side at publish time (sign.js) with
// HMAC-SHA256 keyed by PRICE_SIGN_SECRET (required — see priceSignKey),
// over kind + listing id + display price +
// signer uid. The signature travels in the order payload, so it crosses
// Vercel's per-function isolates — unlike an in-memory registry, which
// cannot be shared between sign.js and approve.js/complete.js (each api
// file runs in its own isolate). The registry below IS still recorded at
// sign time (same pattern as the payments maps) and is consulted as an
// extra consistency check, but the HMAC is what enforces the price.
// The anti-forgery key: the backend rejects any order whose sellerUid
// equals the payer's uid, so a buyer cannot re-sign a lower price as
// themselves — only the seller's own signature verifies for their listing.
const listingPriceRegistry = new Map(); // kind:listingId -> {kind, listingId, price, uid, sig, at}
// F10 (P8): listing ids are UUIDs at publish (the frontend mints one per
// listing) but older listings carry numeric per-device ids, which the
// backend still accepts for backward compatibility. A listing id is
// valid when it is a positive integer OR a UUID string; the canonical
// form is the UUID itself, or String(Number(id)) for numeric ids, so
// 7 and "7" map to the same registry key.
function isValidListingId(v) {
  if (typeof v === 'number') return Number.isInteger(v) && v > 0;
  if (typeof v === 'string') {
    const s = v.trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return true;
    const n = Number(s);
    return s !== '' && Number.isInteger(n) && n > 0;
  }
  return false;
}
function listingIdNorm(v) {
  if (typeof v === 'number') return String(v);
  const s = String(v).trim();
  const n = Number(s);
  if (s !== '' && Number.isInteger(n) && n > 0) return String(n);
  return s;
}
function priceSigMessage(kind, listingId, price, uid) {
  return kind + ':' + listingIdNorm(listingId) + ':' + String(round2(Number(price))) + ':' + String(uid);
}
// F4 (M-key) / PR #55 (M-5): PRICE_SIGN_SECRET is REQUIRED — the dedicated
// signing secret (random 32+ char string, Vercel project jiro-site,
// Production + Preview). There is NO fallback: when it is unset, this
// throws price_sign_secret_missing instead of silently signing with
// PI_API_KEY (the old behaviour, removed 2026-12-03 — the two keys must
// never be the same key). apiKey is accepted for call compatibility only
// and is NEVER used as the signing key.
function priceSignKey(apiKey) {
  const secret = process.env.PRICE_SIGN_SECRET;
  if (!secret || secret.length === 0) {
    const err = new Error('price_sign_secret_missing: PRICE_SIGN_SECRET is not set');
    err.code = 'price_sign_secret_missing';
    throw err;
  }
  return secret;
}
// F9 (P1): a same-owner re-sign UPDATES the registry price (in-memory +
// KV via persistListingRecord in sign.js) — the newest signature is the
// price of record. checkOrderSellers enforces price vs the registry, so
// an order carrying an old price is rejected after a re-sign.
function signListingPrice(apiKey, kind, listingId, price, uid) {
  const msg = priceSigMessage(kind, listingId, price, uid);
  const sig = crypto.createHmac('sha256', priceSignKey()).update(msg).digest('hex');
  listingPriceRegistry.set(kind + ':' + listingIdNorm(listingId), { kind, listingId: listingIdNorm(listingId), price: round2(Number(price)), uid: String(uid), sig, at: Date.now() });
  return sig;
}
function verifyPriceSig(apiKey, kind, listingId, price, uid, sig) {
  if (!sig || typeof sig !== 'string') return false;
  const msg = priceSigMessage(kind, listingId, price, uid);
  // PR #55 (M-5): ONLY PRICE_SIGN_SECRET verifies — resolved by
  // priceSignKey(), which throws price_sign_secret_missing when the
  // secret is unset (fail loudly, never fall back to PI_API_KEY).
  // Signatures keyed by PI_API_KEY NEVER verify now, even ones made
  // before the secret existed (see api/README.md). The apiKey argument
  // is accepted for call compatibility only and is never used as the key.
  const expect = crypto.createHmac('sha256', priceSignKey()).update(msg).digest('hex');
  let ok = false;
  if (sig.length === expect.length) {
    try { ok = crypto.timingSafeEqual(Buffer.from(sig, 'utf8'), Buffer.from(expect, 'utf8')); } catch (_) {}
  }
  if (!ok) return false;
  // Registry consistency (advisory, per-isolate): a recorded entry with the
  // SAME signature but a different price would mean the price was swapped
  // after signing — reject. A stale entry (different signature) is ignored.
  const entry = listingPriceRegistry.get(kind + ':' + listingIdNorm(listingId));
  if (entry && entry.sig === sig && Math.abs(entry.price - round2(Number(price))) > 0.001) return false;
  return true;
}

// Replicates the frontend cart math exactly (same rounding order).
// items: [{id, qty, displayPrice, priceSig, sellerUid, sellerName?}].
// Seeded (demo) listings are NOT purchasable: any catalog id rejects the
// whole cart. A user listing must carry the server price signature for its
// display price, signed by a uid other than the payer's. The bundle
// discount groups by the SIGNED sellerUid (F4); the frontend's
// name-based grouping is display-only. Returns
// {grand, itemsTotal, buyerFee, shipping, bundleDisc, couponDisc},
// {invalid:true} when an item breaks the rules, or null when there is
// nothing to verify.
function expectedCartTotal(items, couponCode, payerUid, apiKey) {
  let itemsTotal = 0;
  const bySeller = {};
  for (const it of items) {
    const id = it.id;
    if (!isValidListingId(id)) return { invalid: true };
    if (SEED_CATALOG[id]) return { invalid: true }; // demo listing: not for sale
    const dp = round2(Number(it.displayPrice));
    if (!(dp > 0) || !it.priceSig || !it.sellerUid) return { invalid: true };
    if (!verifyPriceSig(apiKey, 'listing', id, dp, it.sellerUid, it.priceSig)) return { invalid: true };
    if (payerUid && String(it.sellerUid) === String(payerUid)) return { invalid: true };
    const qty = Math.max(1, Math.floor(Number(it.qty) || 1));
    const line = round2(dp * qty);
    itemsTotal = round2(itemsTotal + line);
    // F4 (M-bundle): group by the signed sellerUid, never by the
    // client-supplied sellerName — a buyer could otherwise claim the 5%
    // bundle discount across different sellers with one shared name.
    const s = String(it.sellerUid);
    if (!bySeller[s]) bySeller[s] = { qty: 0, sum: 0 };
    bySeller[s].qty += qty;
    bySeller[s].sum = round2(bySeller[s].sum + dp * qty);
  }
  let bundleDisc = 0;
  for (const k of Object.keys(bySeller)) {
    if (bySeller[k].qty >= 2) bundleDisc = round2(bundleDisc + round2(bySeller[k].sum * BUNDLE_RATE));
  }
  const pct = couponCode && COUPONS[String(couponCode).toUpperCase()] ? COUPONS[String(couponCode).toUpperCase()] : 0;
  const couponDisc = pct ? round2((itemsTotal - bundleDisc) * pct / 100) : 0;
  // F9 (C22): the combined bundle + coupon discount is capped at 10% of
  // the display subtotal — above that the platform loses money on the sale
  // (the seller is still paid price x 0.98). The frontend caps the same
  // way, so a legitimate checkout never hits this rejection.
  if (round2(bundleDisc + couponDisc) > round2(itemsTotal * 0.10) + 0.001) return { invalid: true, code: 'discount_exceeds_cap' };
  const buyerFee = 0; // F1 (#11): the 2% buyer commission is inside the display prices
  let grand = round2(itemsTotal - bundleDisc - couponDisc + SHIPPING_PI);
  if (grand < 0) grand = 0;
  return { grand, itemsTotal, buyerFee, shipping: SHIPPING_PI, bundleDisc, couponDisc };
}

// Single-item / agreed-price total (same math as frontend breakdown()).
function expectedSingleTotal(pricePi) {
  const dp = displayPriceOf(pricePi);
  return round2(dp + SHIPPING_PI); // F1 (#11): no second 2% — it is inside dp
}

// Expected total for an order payload. The payload must now PROVE its price:
//  - {boost:true, listingId, ...} — a flat 2.5 Pi boost fee, no commission.
//  - {items:[...]} — a cart; every item is signature-verified (see above).
//  - {listingId, displayPrice, priceSig, sellerUid, shipping?, tax?, insFee?}
//    — a single listing or an agreed price (priceSigKind "agreed"); an
//    auction win also carries bidSig/bidderUid/listingDisplayPrice.
// shipping must match the delivery method (pickup: 0, shipping: 0.6 — a
// missing method means shipping), tax must be 0, the insurance premium
// must be 0 or exactly 2% of the display price. A seeded (demo) listing is
// rejected outright. Returns {expected, catalogChecked} or
// {expected:null, invalid:true} when the payload breaks the app's rules or
// cannot be verified. Returns null only when there is no order at all.
// (The old pricePi-only and expectedAmount branches trusted the client's own
// claim — both are deleted: an unverifiable price is rejected, never trusted.)
function expectedOrderTotal(order, payerUid, apiKey) {
  if (!order || typeof order !== 'object') return null;
  if (order.boost === true) {
    if (!isValidListingId(order.listingId)) return { expected: null, invalid: true };
    return { expected: BOOST_PRICE_PI, catalogChecked: false };
  }
  if (Array.isArray(order.items) && order.items.length > 0) {
    const t = expectedCartTotal(order.items, order.coupon, payerUid, apiKey);
    if (!t) return null;
    if (t.invalid) return { expected: null, invalid: true, code: t.code };
    return { expected: t.grand, catalogChecked: true };
  }
  const ship = Number(order.shipping) || 0;
  const tax = Number(order.tax) || 0;
  const ins = Number(order.insFee) || 0;
  // F7 (H8-shipping): the delivery method must match the shipping charge —
  // pickup ships for 0, shipping for 0.6. A missing method means shipping
  // (the pre-F7 client never sent one); an unknown method is rejected.
  // A tampered client can no longer send shipping 0 for a shipped order
  // and underpay 0.6 Pi. Cart orders always charge 0.6 server-side
  // (expectedCartTotal) and carry no method.
  if (order.method !== undefined && order.method !== 'pickup' && order.method !== 'shipping') {
    return { expected: null, invalid: true };
  }
  const method = order.method === 'pickup' ? 'pickup' : 'shipping';
  if (method === 'pickup' ? Math.abs(ship) > 0.001 : Math.abs(ship - SHIPPING_PI) > 0.001) {
    return { expected: null, invalid: true };
  }
  if (tax !== 0) {
    return { expected: null, invalid: true };
  }
  const listingId = order.listingId;
  if (!isValidListingId(listingId)) return { expected: null, invalid: true };
  if (SEED_CATALOG[listingId]) return { expected: null, invalid: true }; // demo listing: not for sale
  const dp = round2(Number(order.displayPrice));
  if (!(dp > 0)) return { expected: null, invalid: true };
  if (!order.priceSig || !order.sellerUid) return { expected: null, invalid: true };
  // For an auction win the listing signature binds the LISTING's display
  // price (listingDisplayPrice), not the winning bid (dp).
  const sigPrice = order.bidSig ? round2(Number(order.listingDisplayPrice)) : dp;
  if (!(sigPrice > 0)) return { expected: null, invalid: true };
  const kind = order.priceSigKind === 'agreed' ? 'agreed' : 'listing';
  if (!verifyPriceSig(apiKey, kind, listingId, sigPrice, order.sellerUid, order.priceSig)) {
    return { expected: null, invalid: true };
  }
  if (payerUid && String(order.sellerUid) === String(payerUid)) {
    return { expected: null, invalid: true }; // the seller can never pay themselves
  }
  if (order.bidSig) {
    // Auction win: the winning bid must be signed by the bidder (who must be
    // the payer) and must be at least the listing's signed display price.
    if (!order.bidderUid || !order.listingDisplayPrice) return { expected: null, invalid: true };
    if (!verifyPriceSig(apiKey, 'bid', listingId, dp, order.bidderUid, order.bidSig)) {
      return { expected: null, invalid: true };
    }
    if (payerUid && String(order.bidderUid) !== String(payerUid)) {
      return { expected: null, invalid: true };
    }
    if (dp < sigPrice) {
      return { expected: null, invalid: true };
    }
  }
  if (ins !== 0 && Math.abs(ins - round2(dp * 0.02)) > 0.001) {
    return { expected: null, invalid: true };
  }
  const pct = order.coupon && COUPONS[String(order.coupon).toUpperCase()] ? COUPONS[String(order.coupon).toUpperCase()] : 0;
  const couponDisc = pct ? round2(dp * pct / 100) : 0;
  // F9 (C22): a single order's coupon discount is capped at 10% of the
  // display price, same as the cart.
  if (couponDisc > round2(dp * 0.10) + 0.001) return { expected: null, invalid: true, code: 'discount_exceeds_cap' };
  return { expected: round2(dp + ship + tax + ins - couponDisc), catalogChecked: true };
}
function keyHeaders(apiKey, json) {
  const h = { Authorization: 'Key ' + apiKey };
  if (json) h['Content-Type'] = 'application/json';
  return h;
}

// ---- F3 (#13): CORS — the browser only calls these endpoints from the
// Jiro origins (Testnet + Mainnet Vercel sites, PiNet, localhost Sandbox).
// Any other Origin gets no Access-Control-Allow-Origin header, so the
// browser blocks the call. OPTIONS (preflight) answers 204 with no body.
// F5: localhost:3000 is allowed only outside Production. Vercel sets
// VERCEL_ENV ('production' / 'preview' / 'development'); a missing value
// means a local run, i.e. development. The audit flagged localhost
// sitting in the production list.
const VERCEL_ENV = process.env.VERCEL_ENV || '';
const ALLOWED_ORIGINS = [
  'https://jiro-site-eta.vercel.app',
  'https://validation-key-sandy.vercel.app',
  'https://jirogzyr7499.pinet.com',
];
if (VERCEL_ENV !== 'production') ALLOWED_ORIGINS.push('http://localhost:3000');
function getAllowedOrigins() { return ALLOWED_ORIGINS.slice(); }
// ---- F5: rate limiting; F10: KV-backed counters ----
// Sliding window per (endpoint, client IP). F10 moved the counters to KV
// (Upstash REST INCR + EXPIRE, one key per endpoint+IP+minute) so the
// limit is shared across Vercel isolates instead of binding only the
// warm instance serving the call. When KV is unavailable or its env vars
// are absent the in-memory bucket below is the fallback (local dev), with
// identical limits and the same 429 + Retry-After answer. Limits are
// generous for ordinary use — a checkout is approve+complete (2 calls),
// a sign-in is mine (1 call), a sign is 1 call, an admin A2U batch is 5
// release calls. OPTIONS preflights are never limited (applyCors returns
// before this runs). The function is async (KV round-trip) — handlers
// MUST await it.
const RATE_LIMITS = {
  a2u: { windowMs: 60000, max: 60 },
  approve: { windowMs: 60000, max: 60 },
  admin: { windowMs: 60000, max: 30 },
  complete: { windowMs: 60000, max: 60 },
  incomplete: { windowMs: 60000, max: 30 },
  mine: { windowMs: 60000, max: 60 },
  listings: { windowMs: 60000, max: 30 },
  orders: { windowMs: 60000, max: 30 },
  release: { windowMs: 60000, max: 20 },
  ratings: { windowMs: 60000, max: 30 },
  disputes: { windowMs: 60000, max: 30 },
  extensions: { windowMs: 60000, max: 30 },
  ai: { windowMs: 60000, max: 30 },
  sign: { windowMs: 60000, max: 30 },
};
const rateBuckets = new Map(); // key -> {count, resetAt}
function clientIp(req) {
  // F9 (P5): prefer x-real-ip (set by Vercel's edge); else the LAST
  // x-forwarded-for entry — the first entry is client-controlled and
  // the last is the one the edge appended. A single-IP header behaves
  // exactly as before.
  const h = (req && req.headers) || {};
  const real = String(h['x-real-ip'] || '').trim();
  if (real) return real;
  const fwd = String(h['x-forwarded-for'] || '');
  const parts = fwd.split(',').map(function (s) { return s.trim(); }).filter(function (s) { return !!s; });
  if (parts.length) return parts[parts.length - 1];
  if (req && req.socket && req.socket.remoteAddress) return String(req.socket.remoteAddress);
  return 'unknown';
}
// F9 (P6): fail hard on Vercel without KV env — the payment handlers
// must never run there with in-memory-only registries (a cold start
// would lose the order/ledger state). Returns true when it answered.
function kvRequired(res, reqId) {
  if (process.env.VERCEL === '1' && (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN)) {
    genericError(res, 500, 'server_not_configured', reqId);
    return true;
  }
  return false;
}
// Returns true when the caller is over the limit (response already sent).
// Async: with KV enabled the count is a shared INCR (one key per
// endpoint+IP+minute, 120s expiry); the in-memory bucket is used when KV
// is absent or the KV call fails, so a KV outage degrades to per-instance
// limiting instead of failing the request.
async function checkRateLimit(req, res, endpoint) {
  const lim = RATE_LIMITS[endpoint] || RATE_LIMITS.approve;
  const key = endpoint + ':' + clientIp(req);
  const now = Date.now();
  if (kvEnabled()) {
    const bucket = Math.floor(now / lim.windowMs);
    const kvKey = 'jiro:rl:' + key + ':' + bucket;
    try {
      const count = await kvCmd('INCR', kvKey);
      if (Number(count) === 1) {
        try { await kvCmd('EXPIRE', kvKey, 120); } catch (_) {}
      }
      if (Number(count) > lim.max) {
        const retryAfter = Math.max(1, Math.ceil(((bucket + 1) * lim.windowMs - now) / 1000));
        res.setHeader('Retry-After', String(retryAfter));
        genericError(res, 429, 'rate_limited');
        return true;
      }
      return false;
    } catch (e) {
      kvWarn(e); // fall through to the in-memory bucket below
    }
  }
  let b = rateBuckets.get(key);
  if (!b || now >= b.resetAt) {
    b = { count: 0, resetAt: now + lim.windowMs };
    rateBuckets.set(key, b);
  }
  b.count += 1;
  if (rateBuckets.size > 5000) {
    rateBuckets.forEach(function (v, k) { if (now >= v.resetAt) rateBuckets.delete(k); });
  }
  if (b.count > lim.max) {
    const retryAfter = Math.max(1, Math.ceil((b.resetAt - now) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    genericError(res, 429, 'rate_limited');
    return true;
  }
  return false;
}

function applyCors(req, res) {
  const origin = req.headers && req.headers.origin;
  if (origin && ALLOWED_ORIGINS.indexOf(origin) >= 0) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return true;
  }
  return false;
}

// F9 (C6): race a Pi call against a ~5s timer so a hung Pi answer can
// never hold a Vercel Hobby invocation past its 10s cap. A timeout is
// retryable — the client retries / resumes the same step (KV state), and
// it never double-pays because no Pi payment is created before the call
// returns. The error carries code 'pi_timeout' so handlers can map it
// to 504.
function withTimeout(promise, ms, label) {
  const ms2 = (typeof ms === 'number' && ms > 0) ? ms : 5000;
  let timer = null;
  const timeout = new Promise(function (_, reject) {
    timer = setTimeout(function () {
      const e = new Error('timeout:' + (label || 'pi'));
      e.code = 'pi_timeout';
      reject(e);
    }, ms2);
  });
  return Promise.race([Promise.resolve(promise), timeout]).then(
    function (v) { clearTimeout(timer); return v; },
    function (e) { clearTimeout(timer); throw e; });
}
// F9 (C26): robust txid extraction — Pi's "already has a linked txid"
// error may carry the txid as a JSON body, as a "txid":"..." fragment
// inside plain text, or as an axios-style response.data. Returns null
// when no txid can be found.
function extractTxid(err) {
  if (!err) return null;
  const m = String((err && err.message) || '');
  try { const j = JSON.parse(m); if (j && j.txid) return String(j.txid); } catch (_) {}
  const mm = m.match(/"txid"\s*:\s*"([^"]+)"/);
  if (mm) return mm[1];
  const d = err && err.response && err.response.data;
  if (d && typeof d === 'object' && d.txid) return String(d.txid);
  if (typeof d === 'string') {
    const dm = d.match(/"txid"\s*:\s*"([^"]+)"/);
    if (dm) return dm[1];
  }
  return null;
}
async function piGetMe(accessToken) {
  const r = await withTimeout(fetch(PI_API_BASE + '/me', { headers: { Authorization: 'Bearer ' + accessToken } }), 5000, 'pi-me');
  if (!r.ok) return null;
  const d = await r.json().catch(() => null);
  if (!d || !d.uid) return null;
  return d; // {uid, username, ...}
}

async function piGetPayment(apiKey, paymentId) {
  const r = await withTimeout(fetch(PI_API_BASE + '/payments/' + encodeURIComponent(paymentId), { headers: keyHeaders(apiKey) }), 5000, 'pi-payment');
  if (!r.ok) return null;
  const d = await r.json().catch(() => null);
  if (!d || !d.identifier) return null;
  return d; // PaymentDTO
}

// F9 (P2): per-seller sale amounts for an order payload (list price /
// 1.02, qty-aware for carts) — the same math recordSellerSale uses, so
// the cap check at approve/complete matches what completion records.
function orderSellerAmounts(order) {
  const amounts = {};
  if (!order || typeof order !== 'object' || order.boost === true) return amounts;
  if (Array.isArray(order.items)) {
    for (const it of order.items) {
      const dp = round2(Number(it.displayPrice));
      if (it.sellerUid && dp > 0) {
        const k = String(it.sellerUid);
        amounts[k] = round2((amounts[k] || 0) + round2(dp / 1.02) * Math.max(1, Math.floor(Number(it.qty) || 1)));
      }
    }
  } else if (order.listingId && order.sellerUid) {
    const dp = round2(Number(order.displayPrice));
    if (dp > 0) amounts[String(order.sellerUid)] = round2(dp / 1.02);
  }
  return amounts;
}
// Verify a user_to_app payment belongs to the caller and is payable.
// Returns {ok, payment} or {ok:false, code} where code is a short public string.
async function verifyUserPayment(apiKey, me, paymentId, opts) {
  const o = opts || {};
  const payment = await piGetPayment(apiKey, paymentId);
  if (!payment) return { ok: false, code: 'payment_not_found' };
  if (payment.user_uid !== me.uid) return { ok: false, code: 'payment_user_mismatch' };
  if (payment.direction && payment.direction !== 'user_to_app') return { ok: false, code: 'payment_wrong_direction' };
  if (typeof payment.amount !== 'number' || !(payment.amount > 0)) return { ok: false, code: 'payment_bad_amount' };
  const st = payment.status || {};
  if (st.cancelled || st.user_cancelled) return { ok: false, code: 'payment_cancelled' };
  if (o.requireApproved && !st.developer_approved) return { ok: false, code: 'payment_not_approved' };
  if (o.requireNotApproved && st.developer_approved) return { ok: false, code: 'payment_already_approved' };
  if (o.requireNotCompleted && st.developer_completed) return { ok: false, code: 'payment_already_completed' };
  // Optional order-amount check: the Pi-recorded amount must match what the
  // order should cost (see expectedOrderTotal). A payload that breaks the
  // app's own pricing rules is rejected outright.
  if (o.order) {
    const t = expectedOrderTotal(o.order, me.uid, apiKey);
    if (t && t.invalid) {
      return { ok: false, code: t.code || 'payment_amount_mismatch' };
    }
    // F4 (M-tolerance): exact comparison after rounding — 0.05 let
    // every order underpay by up to 0.05 Pi.
    if (t && t.expected !== null && Math.abs(payment.amount - t.expected) > 0.001) {
      return { ok: false, code: 'payment_amount_mismatch', expected: t.expected, catalogChecked: t.catalogChecked };
    }
    // WAVE 3 (clusters X + Y, D8-01/D8-15): the listing itself must
    // still be buyable at the signed price. A sold listing (or one
    // with a paid order) is rejected as listing_sold, so the buyer
    // sees "just sold" instead of a generic payment error. A standard
    // purchase whose signed display price no longer matches the
    // server's current price is rejected as listing_price_changed —
    // the signature alone cannot prove the price is current. Agreed
    // offers (agreedSig) are negotiated prices, not the listing price,
    // and auction wins are bid-bound: both skip the price check (the
    // sold check still applies to them). Boosts skip both — they buy
    // a service, not the listing.
    if (dbEnabled() && !o.order.boost) {
      const soldIds = [];
      if (Array.isArray(o.order.items) && o.order.items.length) {
        for (const it of o.order.items) {
          if (it && it.id != null) soldIds.push({ id: String(it.id), displayPrice: round2(Number(it.displayPrice) || 0) });
        }
      } else if (o.order.listingId) {
        soldIds.push({ id: String(o.order.listingId), displayPrice: o.order.bidSig ? round2(Number(o.order.listingDisplayPrice) || 0) : round2(Number(o.order.displayPrice) || 0) });
      }
      for (const entry of soldIds) {
        if (await listingIsSold(entry.id)) return { ok: false, code: 'listing_sold' };
        // PR #59: a demo listing is never for sale — refuse with a named
        // code before the Pi approve call, so no escrow ever starts.
        // PR #65: Testnet only — on Testnet demo products ARE buyable
        // (Test-Pi); on Mainnet the refusal stands exactly as before.
        if (!demoPurchasesAllowed() && await listingIsDemo(entry.id)) return { ok: false, code: 'demo_not_for_sale' };
      }
      if (o.order.priceSigKind !== 'agreed' && !o.order.bidSig) {
        for (const entry of soldIds) {
          // PR #46 (B2-05): getListingRecord falls back to the sign-time
          // KV record, so the price check also applies to legacy numeric
          // ids (dbGetListingRow is UUID-only and returned null for them,
          // skipping the check entirely).
          const row = await getListingRecord('listing', entry.id);
          if (row && row.price != null && entry.displayPrice > 0 && Math.abs(row.price - entry.displayPrice) > 0.001) {
            return { ok: false, code: 'listing_price_changed' };
          }
        }
      }
    }
    // F9 (C4): a boost is paid by the listing's OWNER only — any payer
    // could otherwise boost any listing (even a demo one). The listing
    // record (KV, written at sign time) is the authority.
    if (o.order.boost === true) {
      const bid = o.order.listingId;
      if (!isValidListingId(bid) || SEED_CATALOG[bid]) return { ok: false, code: 'boost_not_owned' };
      const brec = await getListingRecord('listing', bid);
      if (!brec || !brec.uid || String(brec.uid) !== String(me.uid)) return { ok: false, code: 'boost_not_owned' };
    }
    // F4 (C2): the sellerUid in the order must be the listing's recorded
    // owner (KV registry, written at sign time). A signature alone no
    // longer proves ownership — anyone could sign any listing before F4.
    const sellerBad = await checkOrderSellers(o.order);
    if (sellerBad) return { ok: false, code: sellerBad };
    // F4 (M-coupon): a coupon code is single-use per user. A reused code
    // is rejected here (before any money moves) — retry without it.
    // F9 (P3): reservation-aware — a reservation owned by THIS paymentId
    // (made at approve) does not count as used.
    const coupon = orderCouponOf(o.order);
    if (coupon && (await couponUsed(coupon, me.uid, paymentId))) {
      return { ok: false, code: 'coupon_already_used' };
    }
    // F9 (P2): the 200 Pi total-sales cap is enforced at approve/complete
    // for EVERY kind (single / agreed / bid / cart), not just at sign
    // time. A seller who signs many cheap listings in parallel can no
    // longer sell past 200 Pi. Exempt: verified sellers (KV set). The
    // admin seller is covered by adding his own uid to that set via
    // /api/payments/admin — the server cannot map a seller uid to an
    // admin username at payment time (sign.js exempts the admin signer
    // by username, which is known there); see api/README.md.
    if (!o.order.boost) {
      const amounts = orderSellerAmounts(o.order);
      for (const suid of Object.keys(amounts)) {
        if (await isVerifiedSeller(suid)) continue;
        const total = await sellerTotalSales(suid);
        if (round2(total + amounts[suid]) > 200) return { ok: false, code: 'cap_exceeded' };
      }
    }
  }
  return { ok: true, payment };
}

// Public (safe) view of a verified payment — this is what the frontend must
// use to build the escrow order, never its own computed total.
function verifiedView(p) {
  return {
    identifier: p.identifier,
    amount: p.amount,
    user_uid: p.user_uid,
    memo: p.memo || '',
    direction: p.direction || 'user_to_app',
    network: p.network || '',
    txid: p.transaction && p.transaction.txid ? p.transaction.txid : null,
    status: {
      developer_approved: !!(p.status && p.status.developer_approved),
      transaction_verified: !!(p.status && p.status.transaction_verified),
      developer_completed: !!(p.status && p.status.developer_completed),
      cancelled: !!((p.status && (p.status.cancelled || p.status.user_cancelled))),
    },
  };
}

// ---- F4: Vercel KV (Upstash Redis) — durable store for the registries ----
// The KV store "jiro-kv" is linked to the Vercel project (Production +
// Preview); Vercel auto-injects KV_REST_API_URL / KV_REST_API_TOKEN.
// Every helper below reads KV first when the vars are present (KV is the
// source of truth across Vercel isolates and cold starts) and falls back
// to the in-memory Maps when they are absent (local dev only) or when a
// KV call fails (logged once). No KV credentials are ever in code — the
// token comes from process.env only.
// Key space (all prefixed "jiro:"):
//   order:<paymentId>         server order record (buyer, sellers by listing, amount)
//   approved:<paymentId>      verified approval record (order payload included)
//   completed:<paymentId>     verified completed record (+ serverOrderId)
//   mine:<uid>                SET of completed paymentIds for one user
//   listing:<kind>:<id>       listing sign record {uid, price, sig, at}
//   ledger:<origPaymentId>    cumulative Pi paid out of that original payment
//   release:<key>             payout idempotency entry {state, paymentId, txid, result}
//   sales:<sellerUid>         total Pi sold (for the 200 Pi cap)
//   sales:counted:<paymentId> NX marker — a payment counted once
//   coupon:<CODE>:<uid>       paymentId that consumed the coupon (single-use)
//   verified:sellers          SET of admin-verified seller uids
const KV_URL = (process.env.KV_REST_API_URL || '').replace(/\/$/, '');
const KV_TOKEN = process.env.KV_REST_API_TOKEN || '';
let kvWarned = false;
function kvEnabled() { return !!(KV_URL && KV_TOKEN); }
function kvWarn(e) {
  if (kvWarned) return;
  kvWarned = true;
  try { console.error('KV unavailable, using in-memory registries (local dev mode):', String((e && e.message) || e)); } catch (_) {}
}
async function kvCmd(cmd) {
  const args = Array.prototype.slice.call(arguments, 1);
  const r = await fetch(KV_URL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + KV_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify([cmd].concat(args)),
  });
  if (!r.ok) throw new Error('kv_http_' + r.status);
  const d = await r.json().catch(() => null);
  return d ? d.result : null;
}
async function kvJsonGet(key) {
  let raw;
  try { raw = await kvCmd('GET', key); } catch (e) { kvWarn(e); return undefined; }
  if (raw === null) return null;
  try { return JSON.parse(raw); } catch (_) { return null; }
}
async function kvJsonSet(key, obj) {
  try { await kvCmd('SET', key, JSON.stringify(obj)); return true; }
  catch (e) { kvWarn(e); return false; }
}
// Durable get/set for one JSON record. KV is the source of truth when
// enabled (the Map is a write-through cache, used as fallback only when a
// KV call fails); without KV the Map is the store (local dev only).
// Values must be JSON-safe.
async function storeGet(map, mapKey, kvKey) {
  if (kvEnabled()) {
    const v = await kvJsonGet(kvKey);
    if (v === undefined) return map.get(mapKey); // KV error -> memory fallback
    if (v !== null) map.set(mapKey, v);
    return v;
  }
  return map.get(mapKey);
}
async function storeSet(map, mapKey, kvKey, value) {
  map.set(mapKey, value);
  if (kvEnabled()) await kvJsonSet(kvKey, value);
  return true;
}

// ---- Plan B (Postgres): DB-backed registries --------------------------------
// When DATABASE_URL is set (Neon linked in Vercel), the registries below
// live in Postgres via ./_db.js. When it is absent, the KV behaviour above
// is unchanged; without KV either, the in-memory Maps. The cutover is
// flipping DATABASE_URL on: no code change. Removing it rolls back to KV
// (rows written to the DB stay there; the phase-2 KV import script covers
// pre-cutover KV rows). Rate-limit counters ALWAYS stay in KV (F10 P5).
// _db.js is required lazily — its driver loads only when a DB call runs,
// so this file stays loadable without the driver installed.
function dbEnabled() { return !!process.env.DATABASE_URL; }
function dbm() { return require('./_db.js'); }

// PR #61 (F2): expose the DB transaction helper so handlers can write
// a ledger row and its audit row in ONE transaction (a2u.js stepped
// complete). Throws when the DB is off — callers must guard with
// dbEnabled() first.
async function dbWithTx(fn) { return dbm().withTx(fn); }
function dbMs(v) {
  if (!v) return null;
  if (v instanceof Date) return v.getTime();
  const n = Date.parse(v);
  return Number.isFinite(n) ? n : null;
}

// Upsert a users row (FK target for orders/listings/payments). The username
// is optional (a seller's username may be unknown at payment time) — never
// overwrite a known username with NULL.
async function dbUpsertUser(uid, username) {
  if (!uid) return;
  await dbm().query(
    'INSERT INTO users (pi_uid, pi_username, last_seen_at) VALUES ($1, $2, now()) ' +
    'ON CONFLICT (pi_uid) DO UPDATE SET pi_username = COALESCE(EXCLUDED.pi_username, users.pi_username), last_seen_at = now()',
    [String(uid), username ? String(username) : null]
  );
}

// Map an orders row (+ its order_items) to the order-record shape the
// endpoints already use. Per-listing confirmed/refunded flags are derived
// from the order status for single-listing orders; for carts the payouts
// rows are the per-line truth and release.js uses transition_order (not
// these flags) on the DB path. Returns null when the payment has no order
// row and no approved payments row.
async function dbOrderRecord(paymentId) {
  const db = dbm();
  const o = await db.queryOne(
    'SELECT o.*, p.completed_at AS pay_completed_at FROM orders o ' +
    'LEFT JOIN payments p ON p.pi_payment_id = o.pi_payment_id ' +
    'WHERE o.pi_payment_id = $1',
    [paymentId]
  );
  if (o) {
    const items = await db.query(
      'SELECT listing_id, seller_uid, display_price_pi, qty FROM order_items WHERE order_id = $1',
      [o.id]
    );
    const sellersByListing = {};
    const sellerAmounts = {};
    for (const it of items) {
      sellersByListing[String(it.listing_id)] = String(it.seller_uid);
      const dp = round2(Number(it.display_price_pi) * Math.max(1, Number(it.qty) || 1));
      const k = String(it.seller_uid);
      sellerAmounts[k] = round2((sellerAmounts[k] || 0) + dp);
    }
    if (!items.length) {
      // No order_items (numeric legacy listing id, which cannot go in the
      // UUID order_items table): fall back to the approved payments row's
      // order payload — the approve-time truth.
      const pay0 = await db.queryOne('SELECT order_payload FROM payments WHERE pi_payment_id = $1', [paymentId]);
      if (pay0 && pay0.order_payload) {
        const ord0 = (typeof pay0.order_payload === 'string') ? JSON.parse(pay0.order_payload) : pay0.order_payload;
        const tmp = orderRecordFrom(paymentId, o.buyer_uid, ord0, Number(o.amount_total_pi));
        for (const k of Object.keys(tmp.sellersByListing || {})) sellersByListing[k] = tmp.sellersByListing[k];
        for (const k of Object.keys(tmp.sellerAmounts || {})) sellerAmounts[k] = tmp.sellerAmounts[k];
      }
    }
    if (!Object.keys(sellersByListing).length && o.listing_id) {
      sellersByListing[String(o.listing_id)] = String(o.seller_uid);
      sellerAmounts[String(o.seller_uid)] = round2(Number(o.amount_seller_pi) * 1.02 / 0.98);
    }
    const vals = Object.keys(sellersByListing).map(function (k) { return sellersByListing[k]; });
    const confirmedListings = {};
    const refundedListings = {};
    if (o.listing_id) {
      if (o.status === 'released') confirmedListings[listingIdNorm(o.listing_id)] = true;
      if (o.status === 'refunded') refundedListings[listingIdNorm(o.listing_id)] = true;
    }
    return {
      paymentId: paymentId,
      buyerUid: o.buyer_uid,
      sellerUid: vals.length === 1 ? vals[0] : (o.seller_uid || null),
      sellersByListing: sellersByListing,
      sellerAmounts: sellerAmounts,
      amount: round2(Number(o.amount_total_pi)),
      createdAt: dbMs(o.created_at) || Date.now(),
      completedAt: dbMs(o.pay_completed_at),
      status: o.status,
      serverOrderId: o.server_order_id,
      confirmed: o.status === 'released',
      confirmedListings: confirmedListings,
      refundedListings: refundedListings,
      refundedFull: o.status === 'refunded',
    };
  }
  // Pre-complete: the order lives in the approved payments row's payload.
  const pay = await db.queryOne(
    'SELECT pi_payment_id, payer_uid, amount_pi, status, order_payload, created_at FROM payments WHERE pi_payment_id = $1',
    [paymentId]
  );
  if (!pay || !pay.order_payload) return null;
  const ord = (typeof pay.order_payload === 'string') ? JSON.parse(pay.order_payload) : pay.order_payload;
  const rec = orderRecordFrom(paymentId, pay.payer_uid, ord, Number(pay.amount_pi));
  rec.status = pay.status;
  rec.createdAt = dbMs(pay.created_at) || Date.now();
  return rec;
}

// One payments row (+ the order's server id when it exists).
async function dbGetPaymentRow(paymentId) {
  return dbm().queryOne(
    'SELECT p.*, o.server_order_id AS ord_server_order_id FROM payments p ' +
    'LEFT JOIN orders o ON o.pi_payment_id = p.pi_payment_id WHERE p.pi_payment_id = $1',
    [paymentId]
  );
}

// Listing registry (UUID ids only — the listings.id column is UUID; legacy
// numeric ids keep the KV/memory path). A sign-time row is a REGISTRY STUB:
// title '' + legacy_stub + status 'removed', so the listing-media gate
// (active listings only) never fires and it never appears in any listing.
// The display cutover (real listings with media) is a later phase.
function dbIsUuidListingId(v) {
  return typeof v === 'string' && UUID_RE.test(String(v).trim());
}
// WAVE 3 (cluster X, D8-01): a listing is unsellable when the server row
// says sold, or when a paid order already exists for it (pre-fix orders
// never marked the listing sold, so the status alone cannot be trusted).
// Money-held states and terminal states both block — a released or
// refunded order means the item is gone; if the item comes back, the
// seller re-lists deliberately with a new listing. A cancelled order
// does NOT block: the pre-ship cancel restores the listing to active.
async function listingIsSold(listingId) {
  if (!dbEnabled()) return false;
  if (!dbIsUuidListingId(listingId)) {
    // PR #46 (B2-05): legacy numeric ids have no listings row — the
    // sold-mark lives in legacy_listing_sales (migration 008). A
    // cancelled order does not block, same rule as the UUID path.
    if (!isValidListingId(listingId)) return false;
    try {
      const row = await dbm().queryOne(
        'SELECT 1 AS x FROM legacy_listing_sales s LEFT JOIN orders o ON o.id = s.order_id WHERE s.listing_id = $1 AND (o.id IS NULL OR o.status <> $2) LIMIT 1',
        [listingIdNorm(listingId), 'cancelled']
      );
      return !!row;
    } catch (e) {
      // Code-first deploy (migration 008 not applied yet): no table
      // to read — degrade to the old behaviour rather than failing
      // the payment. Once 008 lands the check is live.
      if (String((e && e.message) || '').indexOf('does not exist') !== -1) return false;
      throw e;
    }
  }
  const db = dbm();
  const row = await db.queryOne('SELECT status FROM listings WHERE id = $1', [String(listingId).trim()]);
  if (row && row.status === 'sold') return true;
  const paid = await db.queryOne(
    "SELECT 1 AS x FROM orders WHERE listing_id = $1 AND status IN ('escrow_paid','shipped','delivered','dispute_open','released','resolved_partial','refunded') LIMIT 1",
    [String(listingId).trim()]
  );
  return !!paid;
}
// PR #59: demo listings are never for sale. A UUID row with is_demo
// set is a demo product (migration 013); non-UUID ids are never demo
// (legacy rows predate the demo flag). Errors fail CLOSED (throw) — a
// DB failure must not let a demo row be bought; verifyUserPayment and
// dbCreateOrderRecord both rely on this.
// PR #65: demo purchases are buyable on Testnet only. demoPurchasesAllowed
// reads the server network (APP_NETWORK via _db.network()) — never the
// client. On Mainnet it is false and the PR #59 refusal stands exactly
// as before. Any error (bad APP_NETWORK, no DB) fails CLOSED to false:
// a broken network value must never open a Mainnet demo sale.
function demoPurchasesAllowed() {
  try { return dbm().network() === 'testnet'; } catch (e) { return false; }
}
async function listingIsDemo(listingId) {
  if (!dbEnabled()) return false;
  if (!dbIsUuidListingId(listingId)) return false;
  const row = await dbm().queryOne('SELECT is_demo FROM listings WHERE id = $1', [String(listingId).trim()]);
  return !!(row && row.is_demo);
}
async function dbGetListingRow(kind, listingId) {
  if (!dbIsUuidListingId(listingId)) return null;
  const row = await dbm().queryOne(
    'SELECT id, seller_uid, price_pi, display_price_pi FROM listings WHERE id = $1',
    [String(listingId).trim()]
  );
  if (!row) return null;
  return { kind: kind, listingId: String(listingId).trim(), price: round2(Number(row.display_price_pi)), uid: String(row.seller_uid), sig: null, at: null };
}
async function dbUpsertListingStub(kind, listingId) {
  if (!dbIsUuidListingId(listingId)) return false;
  const mapKey = kind + ':' + listingIdNorm(listingId);
  const entry = listingPriceRegistry.get(mapKey);
  if (!entry) return false;
  await dbUpsertUser(entry.uid, null);
  const displayPrice = round2(Number(entry.price));
  const listPrice = round2(displayPrice / 1.02);
  await dbm().query(
    'INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network, legacy_stub, status) ' +
    'VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7) ' +
    'ON CONFLICT (id) DO UPDATE SET seller_uid = EXCLUDED.seller_uid, price_pi = EXCLUDED.price_pi, display_price_pi = EXCLUDED.display_price_pi',
    [String(listingId).trim(), String(entry.uid), '', listPrice, displayPrice, dbm().network(), 'removed']
  );
  return true;
}

// The payouts row IS the release registry on the DB path. State mapping:
// pending -> created, processing -> submitted (txid) / created (no txid),
// completed -> done, failed -> failed. The full result object is stored in
// payouts.result (JSONB) so a replay returns exactly what the first call
// returned; when it is absent the result is rebuilt from the row.
function dbReleaseState(status, hasTxid) {
  if (status === 'completed') return 'done';
  if (status === 'failed') return 'failed';
  if (status === 'processing') return hasTxid ? 'submitted' : 'created';
  return 'created';
}
function dbParseA2uKey(key) {
  // a2u:<uid>:<amount>:<memo>[:<attemptId>] — memo may itself contain ':'.
  const parts = String(key || '').split(':');
  if (parts[0] !== 'a2u' || parts.length < 4) return null;
  return { uid: parts[1], amount: Number(parts[2]), memo: parts.slice(3).join(':') };
}
async function dbGetReleaseEntry(key) {
  const row = await dbm().queryOne(
    'SELECT * FROM payouts WHERE idempotency_key = $1',
    [String(key)]
  );
  if (!row) return null;
  let result = row.result;
  if (typeof result === 'string') { try { result = JSON.parse(result); } catch (_) { result = null; } }
  if (!result) {
    result = {
      kind: row.kind,
      orderId: row.order_id ? String(row.order_id) : null,
      serverOrderId: null,
      paymentId: row.pi_payment_id || null,
      txid: row.txid || null,
      amount: Number(row.amount_pi),
      uid: String(row.recipient_uid),
      memo: '',
    };
    // The order-kind key embeds the server order id: kind:<serverOrderId>:<listingId>.
    const kp = String(key).split(':');
    if (kp.length >= 2 && kp[0] !== 'a2u' && UUID_RE.test(kp[1] || '')) result.serverOrderId = kp[1];
    if (kp[0] === 'a2u') { const a = dbParseA2uKey(key); if (a) result.memo = a.memo; }
  }
  return { state: dbReleaseState(row.status, !!row.txid), paymentId: row.pi_payment_id || null, txid: row.txid || null, result: result };
}
async function dbSetReleaseEntry(key, entry) {
  const db = dbm();
  const k = String(key);
  const state = entry.state || 'created';
  const status = state === 'done' ? 'completed' : state === 'failed' ? 'failed' : state === 'submitted' ? 'processing' : 'pending';
  if (entry.result) {
    // Full result: upsert the whole row. A2U keys carry everything; order
    // keys resolve the order via the server order id in the key/result.
    // Never regress a completed row (a stale retry must not reopen it).
    const r = entry.result;
    let orderId = null;
    let origPaymentId = r.paymentId || entry.paymentId || null;
    let kind = r.kind || (k.split(':')[0] || 'release');
    if (k.split(':')[0] === 'a2u') {
      kind = 'a2u';
    } else if (r.serverOrderId) {
      const o = await db.queryOne('SELECT id, pi_payment_id FROM orders WHERE server_order_id = $1', [r.serverOrderId]);
      if (o) { orderId = o.id; origPaymentId = o.pi_payment_id; }
    }
    const amount = Number(r.amount) || 0;
    const uid = r.uid || '';
    if (!uid || !(amount > 0) || !origPaymentId) return false;
    await db.query(
      'INSERT INTO payouts (order_id, orig_payment_id, kind, amount_pi, recipient_uid, idempotency_key, pi_payment_id, txid, status, attempt_id, network, result) ' +
      'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb) ' +
      'ON CONFLICT (idempotency_key) DO UPDATE SET status = EXCLUDED.status, pi_payment_id = COALESCE(EXCLUDED.pi_payment_id, payouts.pi_payment_id), txid = COALESCE(EXCLUDED.txid, payouts.txid), result = EXCLUDED.result WHERE payouts.status <> $13',
      [orderId, origPaymentId, kind, amount, uid, k, r.paymentId || entry.paymentId || null, r.txid || entry.txid || null, status, (r.attemptId || null), db.network(), JSON.stringify(r), 'completed']
    );
    return true;
  }
  const a = dbParseA2uKey(k);
  if (a) {
    // A2U step state: the key carries uid/amount/memo; the row is created
    // here (order_id NULL; orig_payment_id is the A2U payment itself —
    // an A2U payout has no original escrow to draw from).
    await db.query(
      'INSERT INTO payouts (order_id, orig_payment_id, kind, amount_pi, recipient_uid, idempotency_key, pi_payment_id, txid, status, network) ' +
      'VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, $9) ' +
      'ON CONFLICT (idempotency_key) DO UPDATE SET status = EXCLUDED.status, pi_payment_id = COALESCE(EXCLUDED.pi_payment_id, payouts.pi_payment_id), txid = COALESCE(EXCLUDED.txid, payouts.txid) WHERE payouts.status <> $10',
      [entry.paymentId || '', 'a2u', a.amount, a.uid, k, entry.paymentId || null, entry.txid || null, status, db.network(), 'completed']
    );
    return true;
  }
  // Order kinds, state-only: update the existing row (created by the payout
  // routine via recordPayout). No row yet = nothing to update.
  await db.query(
    'UPDATE payouts SET status = $2, pi_payment_id = COALESCE($3, pi_payment_id), txid = COALESCE($4, txid) WHERE idempotency_key = $1 AND status <> $5',
    [k, status, entry.paymentId || null, entry.txid || null, 'completed']
  );
  return true;
}

// Coupons (DB): the claim is atomic at complete time via the
// coupon_redemptions PK — no approve-time reservation row exists (the
// table has no TTL). Two concurrent approves both pass the reserve check
// and the loser is refused at complete, before any money moves.
async function dbCouponUsed(code, uid, ownPaymentId) {
  if (!code || !uid) return false;
  const row = await dbm().queryOne(
    'SELECT payment_id FROM coupon_redemptions WHERE code = $1 AND user_uid = $2',
    [String(code).toUpperCase(), String(uid)]
  );
  if (!row) return false;
  // payment_id is the payments ROW id (UUID); ownPaymentId is the Pi identifier.
  const pay = await dbm().queryOne('SELECT id FROM payments WHERE pi_payment_id = $1', [String(ownPaymentId || '')]);
  return !(pay && String(pay.id) === String(row.payment_id));
}
async function dbCouponReserve(code, uid, paymentId) {
  if (!code || !uid || !paymentId) return false;
  const row = await dbm().queryOne(
    'SELECT payment_id FROM coupon_redemptions WHERE code = $1 AND user_uid = $2',
    [String(code).toUpperCase(), String(uid)]
  );
  if (!row) return true;
  const pay = await dbm().queryOne('SELECT id FROM payments WHERE pi_payment_id = $1', [String(paymentId)]);
  return !!(pay && String(pay.id) === String(row.payment_id));
}
async function dbClaimCoupon(code, uid, paymentId) {
  if (!code || !uid || !paymentId) return false;
  const db = dbm();
  const pay = await db.queryOne('SELECT id FROM payments WHERE pi_payment_id = $1', [String(paymentId)]);
  if (!pay) return false;
  try {
    await db.query(
      'INSERT INTO coupon_redemptions (code, user_uid, payment_id) VALUES ($1, $2, $3)',
      [String(code).toUpperCase(), String(uid), pay.id]
    );
    return true;
  } catch (e) {
    // Duplicate key: claimed already — true only when it is OUR claim.
    const row = await db.queryOne(
      'SELECT payment_id FROM coupon_redemptions WHERE code = $1 AND user_uid = $2',
      [String(code).toUpperCase(), String(uid)]
    );
    return !!(row && String(row.payment_id) === String(pay.id));
  }
}

// Verified sellers (DB): the flag on users.is_verified_seller. admin.js
// writes the verifications row + the flag in one transaction; this is the
// plain flag read/write used everywhere else.
async function dbIsVerifiedSeller(uid) {
  if (!uid) return false;
  const row = await dbm().queryOne('SELECT is_verified_seller FROM users WHERE pi_uid = $1', [String(uid)]);
  return !!(row && row.is_verified_seller);
}
async function dbSetVerifiedSeller(uid, on) {
  if (!uid) return false;
  await dbUpsertUser(uid, null);
  await dbm().query('UPDATE users SET is_verified_seller = $2 WHERE pi_uid = $1', [String(uid), on !== false]);
  return true;
}

// Verify / unverify a seller (DB): writes the verifications audit row
// (status approved/rejected, decided_by_uid, decided_at) AND the users
// flag, in ONE transaction. The flag is the live state; the rows are the
// history. Returns true on success.
// PR #64 (F4): when a PENDING verification request exists for this uid,
// the decision closes THAT row (status + decided_by/at, refs kept) so the
// admin queue stops showing it as pending; without a pending row (e.g.
// the admin verifies a uid directly) a new decided row is inserted, as
// before. Either way exactly one decided row per decision lands.
async function dbSetVerification(uid, approved, decidedByUid) {
  if (!uid) return false;
  const db = dbm();
  await db.withTx(async (tx) => {
    await tx.query(
      'INSERT INTO users (pi_uid, last_seen_at) VALUES ($1, now()) ON CONFLICT (pi_uid) DO UPDATE SET last_seen_at = now()',
      [String(uid)]
    );
    const pending = await tx.queryOne(
      "SELECT id FROM verifications WHERE user_uid = $1 AND status = 'pending' ORDER BY submitted_at DESC LIMIT 1",
      [String(uid)]
    );
    if (pending) {
      await tx.query(
        'UPDATE verifications SET status = $2, decided_by_uid = $3, decided_at = now(), updated_at = now() WHERE id = $1',
        [pending.id, approved ? 'approved' : 'rejected', decidedByUid ? String(decidedByUid) : null]
      );
    } else {
      await tx.query(
        'INSERT INTO verifications (user_uid, status, decided_by_uid, decided_at) VALUES ($1, $2, $3, now())',
        [String(uid), approved ? 'approved' : 'rejected', decidedByUid ? String(decidedByUid) : null]
      );
    }
    await tx.query(
      'UPDATE users SET is_verified_seller = $2 WHERE pi_uid = $1',
      [String(uid), approved !== false]
    );
    // PR #61 (F2): the verification decision is an admin action — log it
    // in the SAME transaction, so a failed audit write rolls the whole
    // verification back instead of completing with no record.
    await recordAdminAuditTx(tx, {
      actorUid: decidedByUid ? String(decidedByUid) : '',
      action: approved ? 'verification_approve' : 'verification_reject',
      targetType: 'user', targetId: String(uid),
      decision: approved ? 'approved' : 'rejected',
      detail: {},
    });
  });
  return true;
}

// C16 (staff permissions, DB only): the owner (ADMIN_PI_UIDS) always
// passes via isAdminUid in the caller; anyone else needs an active
// staff row carrying the named permission. Without a DB there are no staff
// rows, so only the owner authorizes.
async function hasStaffPermission(uid, permission) {
  if (!uid || !permission || !dbEnabled()) return false;
  const row = await dbm().queryOne(
    'SELECT 1 AS x FROM staff_permissions sp JOIN staff s ON s.id = sp.staff_id ' +
    'WHERE s.pi_uid = $1 AND s.is_active AND sp.permission = $2 LIMIT 1',
    [String(uid), String(permission)]
  );
  return !!row;
}

// Load an order for a payout: by server order id or by original payment id.
// Returns the orders row + its items + the computed ledger total, or null.
async function dbLoadOrderForPayout(opts) {
  const db = dbm();
  const o = opts.serverOrderId
    ? await db.queryOne('SELECT * FROM orders WHERE server_order_id = $1', [opts.serverOrderId])
    : await db.queryOne('SELECT * FROM orders WHERE pi_payment_id = $1', [opts.origPaymentId]);
  if (!o) return null;
  const items = await db.query(
    'SELECT listing_id, seller_uid, display_price_pi, qty FROM order_items WHERE order_id = $1',
    [o.id]
  );
  const ledger = await db.payoutLedgerTotal(o.pi_payment_id);
  return {
    id: o.id, serverOrderId: o.server_order_id, piPaymentId: o.pi_payment_id,
    buyerUid: o.buyer_uid, sellerUid: o.seller_uid, listingId: o.listing_id,
    isRefundShell: !!o.is_refund_shell,
    status: o.status, network: o.network,
    amountTotal: Number(o.amount_total_pi), amountSeller: Number(o.amount_seller_pi),
    shippedAt: o.shipped_at, deliveredAt: o.delivered_at, releaseAt: o.release_at,
    items: items.map(function (it) {
      return { listingId: String(it.listing_id), sellerUid: String(it.seller_uid), displayPrice: Number(it.display_price_pi), qty: Number(it.qty) || 1 };
    }),
    ledgerTotal: ledger,
  };
}
// Seller share for one listing of a loaded order: 98% of the seller's list
// price (display / 1.02 x 0.98), from the order_items line; for a
// single-listing order without items, from amount_seller_pi.
function dbSellerShareForOrder(order, sellerUid, listingId) {
  if (!order) return null;
  const items = order.items || [];
  const lid = listingId ? String(listingId) : '';
  if (lid) {
    for (const it of items) {
      if (String(it.listingId) === lid) {
        if (String(it.sellerUid) !== String(sellerUid)) return null;
        return round2(round2(it.displayPrice * it.qty) * 0.98 / 1.02);
      }
    }
    if (!items.length && order.listingId && String(order.listingId) === lid && String(order.sellerUid) === String(sellerUid)) {
      return round2(Number(order.amountSeller));
    }
    return null;
  }
  if (!items.length) {
    return String(order.sellerUid) === String(sellerUid) ? round2(Number(order.amountSeller)) : null;
  }
  let sum = 0;
  let found = false;
  for (const it of items) {
    if (String(it.sellerUid) === String(sellerUid)) { found = true; sum = round2(sum + round2(it.displayPrice * it.qty) * 0.98 / 1.02); }
  }
  return found ? round2(sum) : null;
}
// Seller uid for one listing of a loaded order (cart-aware).
function dbOrderSellerUid(order, listingId) {
  if (!order) return null;
  const lid = listingId ? String(listingId) : '';
  if (lid) {
    for (const it of (order.items || [])) {
      if (String(it.listingId) === lid) return String(it.sellerUid);
    }
    if (order.listingId && String(order.listingId) === lid) return String(order.sellerUid);
    return null;
  }
  return String(order.sellerUid);
}


// Create the orders row (+ order_items + the 'paid' escrow event) for a
// payment that just completed at Pi — the DB path of complete.js. All in
// ONE transaction; idempotent on pi_payment_id (a replayed complete finds
// the existing row and returns its server order id). The listings stub is
// ensured first: orders.listing_id is a FK to listings(id), and a listing
// signed before the cutover (KV era) has no DB row yet — the stub is
// harmless (title '' + legacy_stub + status 'removed', never displayed).
// amount_total_pi is the Pi payment amount; amount_seller_pi is the sum
// of the per-seller shares (display x qty x 0.98 / 1.02). For a cart the
// orders row carries the FIRST seller (the column is NOT NULL) and
// listing_id NULL; order_items carries the per-line truth.
async function dbCreateOrderRecord(paymentId, buyerUid, order, amount, serverOrderId) {
  const db = dbm();
  const rec = orderRecordFrom(paymentId, buyerUid, order, amount);
  const total = round2(Number(amount) || 0);
  // PR #46 (B2-05): sellersByListing maps listing id -> seller uid, so
  // the SELLERS are its VALUES, not its keys. The old code took the
  // keys (listing ids): orders.seller_uid was written as the listing
  // id for every single-listing order, dbUpsertUser created bogus users
  // rows keyed by listing id, and a numeric listing id ('7') violated
  // users_pi_uid_check and failed the whole order. The cron's
  // auto-release (releaseOrderFromDb) passes no recipientUid, so it
  // would have paid that listing id too. Values fix all three at once.
  const sellers = [...new Set(Object.values(rec.sellersByListing || {}))];
  let sellerShare = 0;
  for (const su of Object.keys(rec.sellerAmounts || {})) {
    sellerShare = round2(sellerShare + round2(Number(rec.sellerAmounts[su]) * 0.98 / 1.02));
  }
  // order_items lines (UUID listing ids only — numeric legacy ids cannot
  // go in the UUID column; their seller info stays in the payments row's
  // order payload, which dbOrderRecord reads as a fallback).
  const lines = [];
  if (Array.isArray(order.items) && order.items.length) {
    for (const it of order.items) {
      if (!it || it.id == null || !it.sellerUid) continue;
      if (!dbIsUuidListingId(String(it.id))) continue;
      lines.push({
        listingId: String(it.id).trim(),
        sellerUid: String(it.sellerUid),
        displayPrice: round2(Number(it.displayPrice) || 0),
        qty: Math.max(1, Math.floor(Number(it.qty) || 1)),
      });
    }
  } else if (order.listingId && order.sellerUid && dbIsUuidListingId(String(order.listingId))) {
    lines.push({
      listingId: String(order.listingId).trim(),
      sellerUid: String(order.sellerUid),
      displayPrice: round2(Number(order.displayPrice) || 0),
      qty: 1,
    });
  }
  // PR #46 (B2-05): legacy numeric ids cannot go in the UUID
  // order_items column, so their sold-mark lives in
  // legacy_listing_sales (migration 008), written in the same tx
  // below. Their seller info stays in the payments row's order
  // payload, as before.
  const legacyLines = [];
  if (Array.isArray(order.items) && order.items.length) {
    for (const it of order.items) {
      if (!it || it.id == null || !it.sellerUid) continue;
      if (dbIsUuidListingId(String(it.id)) || !isValidListingId(it.id)) continue;
      legacyLines.push({
        listingId: listingIdNorm(it.id),
        sellerUid: String(it.sellerUid),
        displayPrice: round2(Number(it.displayPrice) || 0),
        qty: Math.max(1, Math.floor(Number(it.qty) || 1)),
      });
    }
  } else if (order.listingId && order.sellerUid && !dbIsUuidListingId(String(order.listingId)) && isValidListingId(order.listingId)) {
    legacyLines.push({
      listingId: listingIdNorm(order.listingId),
      sellerUid: String(order.sellerUid),
      displayPrice: round2(Number(order.displayPrice) || 0),
      qty: 1,
    });
  }
  const singleListingId = (lines.length === 1 && sellers.length <= 1) ? lines[0].listingId : null;
  const sellerUid = sellers.length === 1 ? sellers[0] : (lines.length ? lines[0].sellerUid : (rec.sellerUid || null));
  // WAVE 3 (cluster L, D3-12): a boost is a service fee, not an escrow
  // order — its payload carries no sellerUid, so this function returned
  // null and complete.js 502'd (db_order_create_failed) AFTER Pi had
  // already completed the payment. The piPay promise never resolved, the
  // boost handler never ran and boostUntil was never set — every paid
  // boost failed this way. Return a success marker instead: there is no
  // orders row by design, and the payment is already recorded via
  // storeCompletedRecord / the payments row.
  if (order && order.boost === true) {
    return { orderId: null, serverOrderId: serverOrderId, replayed: false, boost: true };
  }
  if (!sellerUid) return null;
  const shipping = round2(Number(order.shipping) || 0);
  const insurance = round2(Number(order.insFee) || 0);
  const couponCode = order.coupon ? String(order.coupon).toUpperCase() : null;
  // Pickup handover (migration 002): the checkout payload carries
  // method 'pickup' | 'shipping'; persist it so the pickup-delivered
  // transition can gate on it. Anything else defaults to 'ship'.
  const deliveryMethod = order.method === 'pickup' ? 'pickup' : 'ship';
  return db.withTx(async (tx) => {
    // PR #59: a demo listing is never for sale — refuse BEFORE any
    // write, so a crafted order for a demo row creates no order, no
    // items, no user rows. verifyUserPayment catches it earlier in the
    // normal flow; this is the last line of defence (recover / replay).
    // PR #65: Testnet only — same rule as verifyUserPayment.
    if (lines.length && !demoPurchasesAllowed()) {
      const demoRow = await tx.queryOne(
        'SELECT id FROM listings WHERE id = ANY($1::uuid[]) AND is_demo LIMIT 1',
        [lines.map((ln) => ln.listingId)]
      );
      if (demoRow) throw new Error('demo_not_for_sale');
    }
    await dbUpsertUser(buyerUid, null);
    for (const su of sellers) await dbUpsertUser(su, null);
    // Ensure the listings stub exists for the single listing (FK).
    if (singleListingId) {
      const line = lines[0];
      await tx.query(
        'INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network, legacy_stub, status) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7) ON CONFLICT (id) DO NOTHING',
        [singleListingId, line.sellerUid, '', round2(line.displayPrice / 1.02), line.displayPrice, db.network(), 'removed']
      );
    }
    const inserted = await tx.query(
      'INSERT INTO orders (buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, shipping_pi, insurance_pi, coupon_code, server_order_id, delivery_method) ' +
      'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ' +
      'ON CONFLICT (pi_payment_id) DO NOTHING RETURNING id, server_order_id',
      [buyerUid, sellerUid, singleListingId, 'escrow_paid', db.network(), paymentId, total, sellerShare, shipping, insurance, couponCode, serverOrderId, deliveryMethod]
    );
    let orderRow = inserted[0] || null;
    if (!orderRow) {
      orderRow = await tx.queryOne('SELECT id, server_order_id FROM orders WHERE pi_payment_id = $1', [paymentId]);
      if (!orderRow) return null;
      return { orderId: orderRow.id, serverOrderId: orderRow.server_order_id, replayed: true };
    }
    // WAVE 3 (cluster X, D8-01): a sold listing stayed for sale on the
    // server — nothing ever set status='sold', so a second buyer on
    // another phone could pay full price for the same one-of-a-kind
    // item. Mark every purchased listing sold in the same transaction
    // as the order insert. The status='active' guard leaves the
    // 'removed' stub above (a never-posted listing) untouched, and a
    // replay returns before this point so it never re-marks.
    // PR #40 (B2-01): the sold-marking is the atomic guard against a
    // double sale. Two buyers who both passed the approve-time check
    // race here: the second UPDATE blocks on the row lock, then sees
    // status='sold' and affects 0 rows. A 0-row result MUST abort the
    // order (throw -> the whole tx rolls back), never silently proceed.
    // A never-posted listing (the 'removed' stub above, or no row at
    // all) is not a sale — it proceeds exactly as before.
    for (const ln of lines) {
      const marked = await tx.query(
        "UPDATE listings SET status = 'sold', updated_at = now() WHERE id = $1 AND status = 'active' RETURNING id",
        [ln.listingId]
      );
      if (marked.length) continue;
      const row = await tx.queryOne('SELECT status, legacy_stub FROM listings WHERE id = $1', [ln.listingId]);
      if (row && (row.status === 'sold' || (row.status === 'removed' && !row.legacy_stub))) {
        throw new Error('listing_sold');
      }
      // No row, or the 'removed' stub: a never-posted listing — proceed.
    }
    // PR #46 (B2-05): the atomic sold-mark for legacy numeric ids.
    // INSERT ... ON CONFLICT DO NOTHING is the guard: the loser of a
    // race gets 0 rows and re-reads — a live (non-cancelled) mark
    // throws listing_sold and the whole tx rolls back, exactly like
    // the UUID UPDATE guard above. A cancelled order's mark is
    // reclaimable by the next buyer; the reclaim UPDATE is guarded by
    // the old order_id, and a 0-row result re-reads once (a concurrent
    // reclaim wins the row and the re-read sees its live order).
    for (const ln of legacyLines) {
      try {
        const marked = await tx.query(
          'INSERT INTO legacy_listing_sales (listing_id, order_id) VALUES ($1, $2) ON CONFLICT (listing_id) DO NOTHING RETURNING listing_id',
          [ln.listingId, orderRow.id]
        );
        if (marked.length) continue;
        // A mark exists. It blocks only when its order is live; a
        // cancelled order's mark is reclaimable by the next buyer. The
        // reclaim UPDATE carries RETURNING (an UPDATE without it always
        // reports 0 rows) and retries once after a lost race.
        for (let attempt = 0; attempt < 2; attempt++) {
          const ex = await tx.queryOne(
            'SELECT s.order_id, o.status FROM legacy_listing_sales s LEFT JOIN orders o ON o.id = s.order_id WHERE s.listing_id = $1',
            [ln.listingId]
          );
          if (ex && ex.order_id && String(ex.order_id) === String(orderRow.id)) break; // already ours
          if (ex && ex.status && ex.status !== 'cancelled') throw new Error('listing_sold');
          const reclaimed = await tx.query(
            'UPDATE legacy_listing_sales SET order_id = $2, created_at = now() WHERE listing_id = $1 AND order_id = $3 RETURNING listing_id',
            [ln.listingId, orderRow.id, ex ? ex.order_id : null]
          );
          if (reclaimed.length) break;
          if (attempt === 1) throw new Error('listing_sold');
        }
      } catch (e) {
        // Code-first deploy (migration 008 not applied yet): no table
        // to write — proceed as before rather than failing the order.
        // Once 008 lands the guard is live. The listing_sold throw
        // above must never be swallowed: it carries no 'does not exist'.
        if (e && e.message === 'listing_sold') throw e;
        if (String((e && e.message) || '').indexOf('does not exist') !== -1) continue;
        throw e;
      }
    }
    for (const ln of lines) {
      await tx.query(
        'INSERT INTO order_items (order_id, listing_id, seller_uid, display_price_pi, qty) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING',
        [orderRow.id, ln.listingId, ln.sellerUid, ln.displayPrice, ln.qty]
      );
    }
    await tx.query(
      "INSERT INTO escrow_events (order_id, event_type, amount_pi, actor_uid, actor_role, network) VALUES ($1, 'paid', $2, $3, 'buyer', $4)",
      [orderRow.id, total, buyerUid, db.network()]
    );
    return { orderId: orderRow.id, serverOrderId: orderRow.server_order_id, replayed: false };
  });
}

// PR #41 (D3-12/B2-03): refund shell for a completed Pi payment whose
// order could not be created — the listing was sold to someone else
// (listing_sold) or the order write failed. The order row exists ONLY
// so the refund payout has an order to finalize against
// (escrow_paid -> cancelled, buyer actor). It carries NO order_items
// and NO sold-marking: the listing is already gone, and the finalize
// skips listing re-activation for shells (is_refund_shell, _release.js),
// so the other buyer's listing stays sold. The whole paid amount
// refunds to the buyer (amount_seller_pi 0). Idempotent on
// pi_payment_id — a retry returns the existing row. The single listing
// + seller come from the approve-time order payload; a multi-seller
// cart uses its first line (the shell is only a refund vehicle).
// Returns null when no seller/listing can be determined (caller then
// ledgers no_order_payload instead of inventing an order).
async function dbCreateRefundOrderRecord(paymentId, buyerUid, order, amount, serverOrderId) {
  const db = dbm();
  const total = round2(Number(amount) || 0);
  const rec = orderRecordFrom(paymentId, buyerUid, order, amount);
  const sellerUid = rec.sellerUid;
  const listingIds = Object.keys(rec.sellersByListing || {});
  const listingId = listingIds.length ? listingIds[0] : null;
  if (!sellerUid || !listingId) return null;
  const firstLine = (order && Array.isArray(order.items) && order.items[0]) || order || {};
  const stubDisplay = round2(Number(firstLine.displayPrice)) || 0;
  return db.withTx(async (tx) => {
    await dbUpsertUser(buyerUid, null);
    await dbUpsertUser(sellerUid, null);
    // Ensure the listing row exists for the FK (same stub pattern as
    // dbCreateOrderRecord; ON CONFLICT leaves a real 'sold' row alone).
    await tx.query(
      'INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network, legacy_stub, status) ' +
      'VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7) ON CONFLICT (id) DO NOTHING',
      [listingId, sellerUid, '', round2(stubDisplay / 1.02), stubDisplay, db.network(), 'removed']
    );
    const inserted = await tx.query(
      'INSERT INTO orders (buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, server_order_id, is_refund_shell) ' +
      "VALUES ($1, $2, $3, 'escrow_paid', $4, $5, $6, 0, $7, TRUE) " +
      'ON CONFLICT (pi_payment_id) DO NOTHING RETURNING id, server_order_id',
      [buyerUid, sellerUid, listingId, db.network(), paymentId, total, serverOrderId]
    );
    let orderRow = inserted[0] || null;
    if (!orderRow) {
      orderRow = await tx.queryOne('SELECT id, server_order_id FROM orders WHERE pi_payment_id = $1', [paymentId]);
      if (!orderRow) return null;
      return { orderId: orderRow.id, serverOrderId: orderRow.server_order_id, replayed: true };
    }
    await tx.query(
      "INSERT INTO escrow_events (order_id, event_type, amount_pi, actor_uid, actor_role, network) VALUES ($1, 'paid', $2, $3, 'buyer', $4)",
      [orderRow.id, total, buyerUid, db.network()]
    );
    return { orderId: orderRow.id, serverOrderId: orderRow.server_order_id, replayed: false };
  });
}

const approvedPayments = new Map(); // paymentId -> approved record
const orderRecords = new Map(); // paymentId -> server order record
const payoutLedger = new Map(); // origPaymentId -> cumulative paid (fallback only)
const couponUsage = new Map(); // CODE:uid -> paymentId (fallback only)

function orderRecordFrom(paymentId, buyerUid, order, amount) {
  const sellersByListing = {};
  // F9 (C3): per-seller display-price subtotal (display price x qty) —
  // the release cap is computed from this, server-side, so a caller can
  // no longer drain the whole pot to one seller.
  const sellerAmounts = {};
  let sellerUid = null;
  if (order && typeof order === 'object') {
    if (Array.isArray(order.items)) {
      for (const it of order.items) {
        if (it && it.id && it.sellerUid) sellersByListing[String(it.id)] = String(it.sellerUid);
        const dp = round2(Number(it && it.displayPrice));
        if (it && it.sellerUid && dp > 0) {
          const k = String(it.sellerUid);
          sellerAmounts[k] = round2((sellerAmounts[k] || 0) + round2(dp * Math.max(1, Math.floor(Number(it.qty) || 1))));
        }
      }
      const vals = Object.keys(sellersByListing).map(function (k) { return sellersByListing[k]; });
      if (vals.length === 1) sellerUid = vals[0];
    } else if (order.listingId && order.sellerUid) {
      sellersByListing[String(order.listingId)] = String(order.sellerUid);
      sellerUid = String(order.sellerUid);
      const dp = round2(Number(order.displayPrice));
      if (dp > 0) sellerAmounts[sellerUid] = dp;
    }
  }
  return { paymentId, buyerUid: buyerUid || null, sellerUid, sellersByListing, sellerAmounts, amount: round2(Number(amount) || 0), createdAt: Date.now() };
}
async function storeOrderRecord(paymentId, rec) {
  // DB: the order record lives in the payments row (pre-complete, with the
  // order payload) or the orders row (post-complete) — see dbOrderRecord.
  // storeApprovedRecord already wrote the payments row at approve time, so
  // there is nothing more to store here.
  if (dbEnabled()) {
    const r = await dbOrderRecord(paymentId);
    return !!r;
  }
  return storeSet(orderRecords, paymentId, 'jiro:order:' + paymentId, rec);
}
async function getOrderRecord(paymentId) {
  if (dbEnabled()) return dbOrderRecord(paymentId);
  const v = await storeGet(orderRecords, paymentId, 'jiro:order:' + paymentId);
  return v === undefined ? null : v;
}
// F10 (C2 partial gate): patch the server order record's escrow-state
// flags (confirmed / confirmedListings / refundedListings / refundedFull).
// Returns false when there is no record (pre-F4 order) — the caller
// then skips the gate instead of inventing state.
async function markOrderState(paymentId, patch) {
  // DB: escrow state lives in orders.status (transition_order records every
  // change) — there are no KV flags to patch. True when the order exists.
  if (dbEnabled()) return !!(await dbOrderRecord(paymentId));
  const rec = await getOrderRecord(paymentId);
  if (!rec) return false;
  await storeOrderRecord(paymentId, Object.assign({}, rec, patch));
  return true;
}
async function storeApprovedRecord(paymentId, rec) {
  if (dbEnabled()) {
    if (!rec || !rec.buyerUid) return false;
    await dbUpsertUser(rec.buyerUid, null);
    await dbm().query(
      'INSERT INTO payments (pi_payment_id, payer_uid, amount_pi, status, network, order_payload) VALUES ($1, $2, $3, $4, $5, $6::jsonb) ' +
      'ON CONFLICT (pi_payment_id) DO UPDATE SET status = EXCLUDED.status, order_payload = EXCLUDED.order_payload, amount_pi = EXCLUDED.amount_pi WHERE payments.status <> $7',
      [paymentId, rec.buyerUid, round2(Number(rec.amount) || 0), 'approved', dbm().network(), rec.order ? JSON.stringify(rec.order) : null, 'completed']
    );
    return true;
  }
  return storeSet(approvedPayments, paymentId, 'jiro:approved:' + paymentId, rec);
}
async function getApprovedRecord(paymentId) {
  if (dbEnabled()) {
    const row = await dbGetPaymentRow(paymentId);
    if (!row || row.status !== 'approved') return null;
    const ord = row.order_payload ? ((typeof row.order_payload === 'string') ? JSON.parse(row.order_payload) : row.order_payload) : null;
    return { paymentId: paymentId, amount: Number(row.amount_pi), order: ord, buyerUid: row.payer_uid, approvedAt: dbMs(row.created_at) || Date.now() };
  }
  const v = await storeGet(approvedPayments, paymentId, 'jiro:approved:' + paymentId);
  return v === undefined ? null : v;
}
async function storeCompletedRecord(paymentId, verified) {
  if (dbEnabled()) {
    const v = verified || {};
    if (!v.user_uid) return false;
    await dbm().query(
      'INSERT INTO payments (pi_payment_id, payer_uid, amount_pi, status, network, txid, completed_at) VALUES ($1, $2, $3, $4, $5, $6, now()) ' +
      'ON CONFLICT (pi_payment_id) DO UPDATE SET status = EXCLUDED.status, txid = COALESCE(EXCLUDED.txid, payments.txid), completed_at = COALESCE(payments.completed_at, now())',
      [paymentId, v.user_uid, round2(Number(v.amount) || 0), 'completed', dbm().network(), v.txid || null]
    );
    return true;
  }
  await storeSet(completedPayments, paymentId, 'jiro:completed:' + paymentId, verified);
  if (kvEnabled() && verified && verified.user_uid) {
    try { await kvCmd('SADD', 'jiro:mine:' + verified.user_uid, paymentId); } catch (e) { kvWarn(e); }
  }
  return true;
}
async function getCompletedRecord(paymentId) {
  if (dbEnabled()) {
    const row = await dbGetPaymentRow(paymentId);
    if (!row || row.status !== 'completed') return null;
    return {
      identifier: paymentId, amount: Number(row.amount_pi), user_uid: row.payer_uid,
      memo: '', direction: 'user_to_app', network: row.network || dbm().network(),
      txid: row.txid || null,
      status: { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false },
      serverOrderId: row.ord_server_order_id || null,
    };
  }
  const v = await storeGet(completedPayments, paymentId, 'jiro:completed:' + paymentId);
  return v === undefined ? null : v;
}
async function listMyCompletedPaymentIds(uid) {
  if (dbEnabled()) {
    const rows = await dbm().query(
      'SELECT pi_payment_id FROM payments WHERE payer_uid = $1 AND status = $2 ORDER BY completed_at DESC NULLS LAST, created_at DESC LIMIT 200',
      [String(uid), 'completed']
    );
    return rows.map(function (r) { return r.pi_payment_id; });
  }
  if (kvEnabled()) {
    try {
      const members = await kvCmd('SMEMBERS', 'jiro:mine:' + uid);
      if (Array.isArray(members)) return members;
    } catch (e) { kvWarn(e); }
  }
  const ids = [];
  completedPayments.forEach(function (v, k) { if (v && v.user_uid === uid) ids.push(k); });
  return ids;
}
async function getReleaseEntry(key) {
  if (dbEnabled()) return dbGetReleaseEntry(key);
  const v = await storeGet(releaseRegistry, key, 'jiro:release:' + key);
  return v === undefined ? null : v;
}
async function setReleaseEntry(key, entry) {
  if (dbEnabled()) return dbSetReleaseEntry(key, entry);
  return storeSet(releaseRegistry, key, 'jiro:release:' + key, entry);
}
async function persistListingRecord(kind, listingId) {
  if (dbEnabled()) return dbUpsertListingStub(kind, listingId);
  const mapKey = kind + ':' + listingIdNorm(listingId);
  const entry = listingPriceRegistry.get(mapKey);
  if (!entry) return false;
  await storeSet(listingPriceRegistry, mapKey, 'jiro:listing:' + mapKey, entry);
  return true;
}
async function getListingRecord(kind, listingId) {
  if (dbEnabled()) {
    const row = await dbGetListingRow(kind, listingId);
    if (row) return row;
    // No DB row (numeric legacy id, or never signed): fall through to KV/memory.
  }
  const mapKey = kind + ':' + listingIdNorm(listingId);
  const v = await storeGet(listingPriceRegistry, mapKey, 'jiro:listing:' + mapKey);
  return v === undefined ? null : v;
}
// F4 (C1): payout ledger per original payment. KV INCRBYFLOAT is atomic
// across isolates; the Map is the fallback when KV is absent. The
// reservation stands once a Pi payment exists for the key (the money will
// move when the payment is resumed); it is released only when no payment
// was created at all. Never decide from the Map when KV is enabled —
// another isolate may have debited the ledger since this one cached it.
async function ledgerAdd(origPaymentId, delta) {
  // DB: the ledger is the computed SUM over payouts — there is no counter
  // to reserve/release. Returns the current total; the payout routines
  // own the payouts rows (the reservation IS the row).
  if (dbEnabled()) return round2(await dbm().payoutLedgerTotal(origPaymentId));
  const key = 'jiro:ledger:' + origPaymentId;
  if (kvEnabled()) {
    try {
      const v = await kvCmd('INCRBYFLOAT', key, String(delta));
      const n = Number(v);
      if (Number.isFinite(n)) return round2(n);
    } catch (e) { kvWarn(e); }
  }
  const cur = payoutLedger.get(origPaymentId) || 0;
  const next = round2(cur + delta);
  payoutLedger.set(origPaymentId, next);
  return next;
}
async function ledgerReserve(origPaymentId, amount) {
  return { total: await ledgerAdd(origPaymentId, amount) };
}
async function ledgerRelease(origPaymentId, amount) {
  return ledgerAdd(origPaymentId, -amount);
}
async function ledgerTotal(origPaymentId) {
  if (dbEnabled()) return round2(await dbm().payoutLedgerTotal(origPaymentId));
  const key = 'jiro:ledger:' + origPaymentId;
  if (kvEnabled()) {
    try { const v = await kvCmd('GET', key); const n = Number(v); if (Number.isFinite(n)) return n; } catch (e) { kvWarn(e); }
  }
  return payoutLedger.get(origPaymentId) || 0;
}
// F4 (C1): the release recipient comes from the server order record
// ONLY, never the body and never a caller-chosen listing lookup: the
// record (written at approve/complete time) knows the seller per
// listing. Null = no server record — the payout is refused and support
// pays via the admin A2U tab. (A listing-registry fallback was
// considered and rejected: with no order record the server cannot tell
// WHICH listing the payment was for, so a caller could name a listing
// they own and redirect a pre-F4 escrow to themselves.)
async function getOrderSellerUid(origPaymentId, listingId) {
  const rec = await getOrderRecord(origPaymentId);
  if (rec) {
    if (listingId && rec.sellersByListing && rec.sellersByListing[String(listingId)]) return rec.sellersByListing[String(listingId)];
    if (rec.sellerUid) return rec.sellerUid;
  }
  return null;
}
// F4 (C2): every (listingId, sellerUid) pair in the order must match the
// listing's recorded owner (when a record exists — pre-F4 listings have
// none and rely on the HMAC alone). For kind "listing" the recorded price
// must match too; an agreed price is checked by its own signature.
async function checkOrderSellers(order) {
  const pairs = [];
  if (order && Array.isArray(order.items)) {
    for (const it of order.items) {
      if (it && it.id && it.sellerUid) pairs.push({ listingId: it.id, sellerUid: it.sellerUid, price: Number(it.displayPrice), kind: 'listing' });
    }
  } else if (order && order.listingId && order.sellerUid) {
    const kind = order.priceSigKind === 'agreed' ? 'agreed' : 'listing';
    pairs.push({ listingId: order.listingId, sellerUid: order.sellerUid, price: Number(order.bidSig ? order.listingDisplayPrice : order.displayPrice), kind: kind });
  }
  for (const p of pairs) {
    const rec = await getListingRecord('listing', p.listingId);
    if (!rec || !rec.uid) continue; // no record (pre-F4 listing): HMAC still applies
    if (String(rec.uid) !== String(p.sellerUid)) return 'payment_seller_mismatch';
    if (p.kind === 'listing' && rec.price && Math.abs(round2(Number(rec.price)) - round2(p.price)) > 0.001) return 'payment_seller_mismatch';
  }
  return null;
}
function orderCouponOf(order) {
  if (!order || typeof order !== 'object') return null;
  const c = order.coupon;
  if (typeof c === 'string' && c.trim()) return c.trim().toUpperCase();
  return null;
}
// F4 (M-coupon): a coupon code is single-use per user (uid + code).
// F9 (P3): reservation-aware — a reservation owned by THIS paymentId
// (made at approve, SET NX EX 3600) does not count as used, so the
// approve -> complete flow does not reject its own coupon.
async function couponUsed(code, uid, ownPaymentId) {
  if (!code || !uid) return false;
  if (dbEnabled()) return dbCouponUsed(code, uid, ownPaymentId);
  const mapKey = String(code).toUpperCase() + ':' + String(uid);
  if (kvEnabled()) {
    try {
      const v = await kvCmd('GET', 'jiro:coupon:' + mapKey);
      return v !== null && v !== undefined && String(v) !== String(ownPaymentId || '');
    }
    catch (e) { kvWarn(e); }
  }
  const v = couponUsage.get(mapKey);
  return v !== undefined && String(v) !== String(ownPaymentId || '');
}
// F9 (P3): reserve the coupon at approve time (SET NX EX 3600, value =
// paymentId) so two concurrent completions cannot both spend it.
// Returns true when THIS paymentId holds the reservation (fresh or
// already-held), false when another paymentId holds it.
async function couponReserve(code, uid, paymentId) {
  if (!code || !uid || !paymentId) return false;
  // DB: no approve-time reservation row (the table has no TTL). The atomic
  // claim at complete time (PK) is the guarantee; the loser is refused at
  // complete, before any money moves.
  if (dbEnabled()) return dbCouponReserve(code, uid, paymentId);
  const mapKey = String(code).toUpperCase() + ':' + String(uid);
  if (kvEnabled()) {
    try {
      const existing = await kvCmd('GET', 'jiro:coupon:' + mapKey);
      if (existing !== null && existing !== undefined) return String(existing) === String(paymentId);
      const v = await kvCmd('SET', 'jiro:coupon:' + mapKey, paymentId, 'NX', 'EX', '3600');
      if (v === 'OK') { couponUsage.set(mapKey, paymentId); return true; }
      return false;
    } catch (e) { kvWarn(e); }
  }
  const ex = couponUsage.get(mapKey);
  if (ex !== undefined) return String(ex) === String(paymentId);
  couponUsage.set(mapKey, paymentId);
  return true;
}
async function markCouponUsed(code, uid, paymentId) {
  if (!code || !uid) return false;
  if (dbEnabled()) return dbClaimCoupon(code, uid, paymentId);
  const mapKey = String(code).toUpperCase() + ':' + String(uid);
  if (kvEnabled()) {
    try {
      const existing = await kvCmd('GET', 'jiro:coupon:' + mapKey);
      if (existing !== null && existing !== undefined) {
        // F9 (P3): our own approve-time reservation — persist it (drop
        // the 3600s TTL). Another paymentId's reservation: refuse.
        if (String(existing) !== String(paymentId)) return false;
        const v = await kvCmd('SET', 'jiro:coupon:' + mapKey, paymentId);
        if (v === 'OK') { couponUsage.set(mapKey, paymentId); return true; }
        return false;
      }
      const v = await kvCmd('SET', 'jiro:coupon:' + mapKey, paymentId, 'NX');
      if (v === 'OK') { couponUsage.set(mapKey, paymentId); return true; }
      return false;
    } catch (e) { kvWarn(e); }
  }
  const ex = couponUsage.get(mapKey);
  if (ex !== undefined) return String(ex) === String(paymentId);
  couponUsage.set(mapKey, paymentId);
  return true;
}
function newServerOrderId() { return crypto.randomUUID(); }
// F7 (M7): match a stuck A2U payment to the call that is resuming it.
// Pi's getIncompleteServerPayments returns payments created with the
// metadata this server attaches at create time (kind/serverOrderId/
// origPaymentId/listingId). A stuck payment is returned as THIS call's
// result only when its metadata matches this call; otherwise it is
// resumed (it blocks every later create) and recorded under ITS OWN
// key, and the caller creates a fresh payment. For kind "a2u" the
// match is uid + amount + memo (the a2u key scheme).
function incompletePaymentMeta(p) {
  var m = (p && p.metadata) || {};
  if (typeof m === 'string') { try { m = JSON.parse(m); } catch (_) { m = {}; } }
  return (m && typeof m === 'object') ? m : {};
}
function matchIncompletePayment(p, ctx) {
  if (!p || !ctx) return false;
  var m = incompletePaymentMeta(p);
  if (ctx.kind === 'a2u') {
    // F9 (C5): when BOTH sides carry an attemptId it must match — a
    // second press (new attemptId) is a different payout. When either
    // side lacks it (pre-F9 stuck payment), fall back to uid+amount+memo.
    if (ctx.attemptId && m.attemptId && String(m.attemptId) !== String(ctx.attemptId)) return false;
    return m.kind === 'a2u' && String(p.user_uid) === String(ctx.uid) && Math.abs(Number(p.amount) - Number(ctx.amount)) < 0.001 && String(p.memo || '') === String(ctx.memo || '');
  }
  if (!m.kind || m.kind !== ctx.kind) return false;
  if (String(p.user_uid) !== String(ctx.uid)) return false;
  if (ctx.serverOrderId && m.serverOrderId) return String(m.serverOrderId) === String(ctx.serverOrderId);
  if (ctx.origPaymentId && m.origPaymentId) return String(m.origPaymentId) === String(ctx.origPaymentId);
  return false;
}
function incompletePaymentKey(p) {
  var m = incompletePaymentMeta(p);
  if (m.kind === 'a2u') return 'a2u:' + p.user_uid + ':' + String(p.amount) + ':' + String(p.memo || '') + (m.attemptId ? ':' + String(m.attemptId) : '');
  if (m.kind && m.serverOrderId) return m.kind + ':' + m.serverOrderId + ':' + (m.listingId ? String(m.listingId) : '');
  if (m.kind && m.origPaymentId) return m.kind + ':' + m.origPaymentId + ':' + (m.listingId ? String(m.listingId) : (m.orderId ? String(m.orderId) : ''));
  return 'resumed:' + p.user_uid + ':' + String(p.amount) + ':' + String(p.memo || '');
}
async function isVerifiedSeller(uid) {
  if (!uid) return false;
  if (dbEnabled()) return dbIsVerifiedSeller(uid);
  if (kvEnabled()) {
    try { const v = await kvCmd('SISMEMBER', 'jiro:verified:sellers', String(uid)); return v === 1 || v === '1'; }
    catch (e) { kvWarn(e); return false; }
  }
  return false;
}
async function setVerifiedSeller(uid, on) {
  if (!uid) return false;
  if (dbEnabled()) return dbSetVerifiedSeller(uid, on);
  if (!kvEnabled()) return false;
  try { await kvCmd(on === false ? 'SREM' : 'SADD', 'jiro:verified:sellers', String(uid)); return true; }
  catch (e) { kvWarn(e); return false; }
}

// ---- Idempotency registries (in-memory, per warm instance) ----
// complete: paymentId -> verified record. release: key -> {state, paymentId, txid, result}.
// F4: these Maps are now the same-instance cache in front of KV (see above);
// KV is the source of truth whenever KV_REST_API_URL / KV_REST_API_TOKEN
// are set, so the registries survive cold starts and cross isolates.
const completedPayments = new Map();
const releaseRegistry = new Map();

// F8 (2026-11-28): moved here from release.js so the stepped A2U endpoint
// (api/payments/a2u.js) and the single-call path share one resume.
// Pi allows only ONE ongoing payment per app: if an earlier press created a
// payment but never completed it (e.g. submit failed), every later
// createPayment fails with ongoing_payment_found. This resumes that stuck
// payment (submit + complete) so it pays its rightful recipient, instead of
// failing forever. Throws a detailed error (with the stuck payment's
// identifier, from_address, recipient uid and the resume failure) when it
// cannot resume — e.g. "You should use a private seed of your app wallet!"
// proves the seed belongs to a different wallet than the app's.
// F7 (M7): resume a stuck A2U payment, matched to THIS call by its Pi
// metadata (matchIncompletePayment) — never blindly arr[0].
// A stuck payment is resumed (submit + complete) because it blocks every
// later createPayment, but it is returned as THIS call's result only
// when its metadata matches this call (matched:true). A non-matching
// stuck payment is recorded under ITS OWN idempotency key (from its
// metadata, same scheme as the caller) and labelled with ITS kind/order.

// 2026-12-18: pi-backend puts the payment identifier in the on-chain
// memo. A submit that times out locally may still land; before any
// re-submit of an existing payment, look for that memo on Horizon and
// complete with the existing txid instead of paying twice.
async function findSubmittedA2uTxid(payment) {
  if (!payment || !payment.identifier) return null;
  if (payment.transaction && payment.transaction.txid) return payment.transaction.txid;
  const from = payment.from_address;
  if (!from) return null;
  const base = payment.network === 'Pi Network'
    ? 'https://api.mainnet.minepi.com' : 'https://api.testnet.minepi.com';
  const r = await withTimeout(fetch(base + '/accounts/' + encodeURIComponent(from) +
    '/transactions?order=desc&limit=50'), 8000, 'pi-horizon');
  if (!r.ok) return null;
  const d = await r.json().catch(() => null);
  const recs = (d && d._embedded && d._embedded.records) || [];
  for (const rec of recs) {
    if (rec && rec.memo === payment.identifier && rec.successful !== false && rec.hash) return rec.hash;
  }
  return null;
}

async function resumeIncompletePayment(pi, ctx) {
  const list = await withTimeout(pi.getIncompleteServerPayments(), 5000, 'pi-incomplete');
  const arr = Array.isArray(list) ? list : ((list && (list.incomplete_server_payments || list.payments)) || []);
  if (!arr.length) throw new Error('ongoing_payment_found but Pi lists no incomplete payments');
  let p = null;
  for (let i = 0; i < arr.length; i++) {
    if (matchIncompletePayment(arr[i], ctx)) { p = arr[i]; break; }
  }
  const matched = !!p;
  if (!p) p = arr[0];
  let txid = await findSubmittedA2uTxid(p).catch(() => null);
  try {
    if (!txid) txid = await withTimeout(pi.submitPayment(p.identifier), 30000, 'pi-submit');
  } catch (e) {
    const m = String((e && e.message) || '');
    // F9 (C26): robust txid extraction — the message may be plain text,
    // JSON, or an axios-style response body.
    if (m.indexOf('already has a linked txid') !== -1) txid = extractTxid(e);
    if (!txid) {
      // PR #40 (B2-02): carry the payment id on the error — the stuck
      // payment may have completed at Pi while its response was lost;
      // the caller records it on the payout row instead of losing it.
      const resumeErr = new Error('cannot resume stuck payment ' + p.identifier + ' from ' + p.from_address + ' to uid ' + p.user_uid + ' amount ' + p.amount + ' created ' + p.created_at + ': ' + m);
      resumeErr.paymentId = p.identifier;
      throw resumeErr;
    }
  }
  const completed = await withTimeout(pi.completePayment(p.identifier, txid), 15000, 'pi-complete');
  const st = (completed && completed.status) || {};
  if (!st.transaction_verified || !st.developer_completed) {
    const notVerifiedErr = new Error('stuck payment ' + p.identifier + ' completed but not verified');
    notVerifiedErr.paymentId = p.identifier;
    notVerifiedErr.txid = txid;
    throw notVerifiedErr;
  }
  // Record the resumed payment under ITS OWN key, labelled with ITS
  // metadata — so a later retry with the right key replays it.
  const rm = incompletePaymentMeta(p);
  const rKey = incompletePaymentKey(p);
  const rResult = {
    kind: rm.kind || (ctx && ctx.kind) || 'release',
    orderId: (rm.orderId !== undefined && rm.orderId !== null) ? rm.orderId : ((ctx && ctx.orderId) || null),
    serverOrderId: rm.serverOrderId || null,
    paymentId: p.identifier,
    txid: txid,
    amount: p.amount,
    uid: p.user_uid,
    memo: p.memo || '',
  };
  // F9 (C28): a resumed payment that was NOT this call's payment moved
  // money out of its own original escrow — debit that original's ledger
  // by the resumed amount, so the cumulative cap still holds. Skipped
  // when a release entry already existed for the resumed key (the amount
  // was already reserved when the payment was created) and for a2u
  // payments (no original escrow). A matched resume is debited by the
  // caller (release.js swaps its own reservation).
  const priorEntry = await getReleaseEntry(rKey);
  await setReleaseEntry(rKey, { state: 'done', paymentId: p.identifier, txid: txid, result: rResult });
  if (!matched && rm.kind && rm.kind !== 'a2u' && rm.origPaymentId && !priorEntry) {
    await ledgerAdd(rm.origPaymentId, round2(Number(p.amount) || 0));
  }
  return { payment: p, txid: txid, matched: matched, key: rKey, result: rResult };
}

// Serialize A2U calls: Pi requires one A2U payment at a time (sequence number).
let a2uChain = Promise.resolve();
function runA2UExclusive(fn) {
  const run = a2uChain.then(fn, fn);
  a2uChain = run.then(() => undefined, () => undefined);
  return run;
}

// ---- F3 (#12) + F4 (H6): per-seller total sales (server-side backstop
// for the 200 Pi unverified-seller cap). Recorded at payment completion,
// keyed by the seller's Pi uid, on the seller's list price (display /
// 1.02). F4: KV-backed — INCRBYFLOAT is atomic across isolates and a
// per-payment NX marker keeps the count idempotent. The Maps are the
// fallback when KV is absent (local dev only). Boost orders are not sales.
const sellerSales = new Map(); // sellerUid -> total Pi sold (fallback/cache)
const recordedSales = new Set(); // paymentIds already counted (fallback)
async function recordSellerSale(paymentId, order) {
  if (!paymentId || !order || typeof order !== 'object' || order.boost === true) return;
  // DB: the orders row inserted at complete IS the record — sellerTotalSales
  // derives from it. Nothing more to write.
  if (dbEnabled()) return;
  const rows = [];
  if (Array.isArray(order.items) && order.items.length > 0) {
    for (const it of order.items) {
      const dp = round2(Number(it.displayPrice));
      if (it.sellerUid && dp > 0) rows.push([String(it.sellerUid), round2(dp / 1.02) * Math.max(1, Math.floor(Number(it.qty) || 1))]);
    }
  } else {
    const dp = round2(Number(order.displayPrice));
    if (order.sellerUid && dp > 0) rows.push([String(order.sellerUid), round2(dp / 1.02)]);
  }
  if (!rows.length) return;
  // Idempotent per payment: first caller wins (KV SET NX / in-memory Set).
  let first = false;
  if (kvEnabled()) {
    try { first = (await kvCmd('SET', 'jiro:sales:counted:' + paymentId, '1', 'NX')) === 'OK'; }
    catch (e) { kvWarn(e); first = !recordedSales.has(paymentId); if (first) recordedSales.add(paymentId); }
  } else {
    first = !recordedSales.has(paymentId);
    if (first) recordedSales.add(paymentId);
  }
  if (!first) return;
  for (const [uid, amt] of rows) {
    if (kvEnabled()) {
      try {
        const v = await kvCmd('INCRBYFLOAT', 'jiro:sales:' + uid, String(amt));
        const n = Number(v);
        if (Number.isFinite(n)) sellerSales.set(uid, n);
      } catch (e) { kvWarn(e); sellerSales.set(uid, round2((sellerSales.get(uid) || 0) + amt)); }
    } else {
      sellerSales.set(uid, round2((sellerSales.get(uid) || 0) + amt));
    }
  }
}
async function sellerTotalSales(uid) {
  if (!uid) return 0;
  if (dbEnabled()) return dbm().sellerTotalSalesDb(uid);
  if (kvEnabled()) {
    try {
      const raw = await kvCmd('GET', 'jiro:sales:' + String(uid));
      const n = Number(raw);
      if (Number.isFinite(n)) { sellerSales.set(String(uid), n); return n; }
    } catch (e) { kvWarn(e); }
  }
  return sellerSales.get(String(uid)) || 0;
}
function sellerTotalSalesFromRegistry(uid) {
  if (!uid) return 0;
  return sellerSales.get(String(uid)) || 0;
}

// F7 (M1/L4): every backend error carries a request id (body + header)
// so a client-reported error can be found in the server logs. Callers
// pass their per-request id; when omitted one is generated here.
function newRequestId() { return crypto.randomUUID(); }
function genericError(res, status, code, reqId) {
  const id = reqId || newRequestId();
  try { res.setHeader('X-Request-Id', id); } catch (e) {}
  return res.status(status).json({ error: code, requestId: id });
}

// PR #45 (L3) + PR #61 (F2): admin audit log — one row per admin action
// (dispute decide, listing review approve/reject, insurance approve&pay,
// verification approve/reject, A2U payouts, seed-test-order, overdue
// escalation). Callers log only real state changes (a fresh decision /
// a review flip), never idempotent replays, so one decision is one row.
//
// Two writers:
//   recordAdminAuditTx(tx, fields) — the transactional writer. Runs the
//     INSERT on the caller's withTx client and THROWS on any failure, so
//     the caller's transaction rolls back and the action fails instead
//     of completing with no record (fail-closed). This is the writer
//     every admin action must use when its state change runs in a tx.
//   recordAdminAudit(fields) — best-effort, kept ONLY for contexts where
//     the money already moved (a completed Pi payout cannot be rolled
//     back): returns true/false and LOGS the failure loudly instead of
//     swallowing it silently, so a missing record is visible, never
//     silent. Callers that get false must flag it on the response.
const ADMIN_AUDIT_INSERT =
  'INSERT INTO admin_audit (actor_uid, action, target_type, target_id, decision, detail) VALUES ($1, $2, $3, $4, $5, $6::jsonb)';
function adminAuditParams(fields) {
  return [
    String((fields && fields.actorUid) || ''),
    String((fields && fields.action) || ''),
    (fields && fields.targetType) ? String(fields.targetType) : null,
    (fields && fields.targetId) ? String(fields.targetId) : null,
    (fields && fields.decision) ? String(fields.decision) : null,
    JSON.stringify((fields && fields.detail) || {}),
  ];
}
async function recordAdminAuditTx(tx, fields) {
  try {
    await tx.query(ADMIN_AUDIT_INSERT, adminAuditParams(fields));
  } catch (err) {
    throw new Error('audit_write_failed: ' + String((err && err.message) || err));
  }
  return true;
}
async function recordAdminAudit(fields) {
  if (!dbEnabled()) return false;
  try {
    await dbm().query(ADMIN_AUDIT_INSERT, adminAuditParams(fields));
    return true;
  } catch (err) {
    try { console.error('[audit] admin_audit write failed:', String((err && err.message) || err)); } catch (_) { /* ignore */ }
    return false;
  }
}

// PR #61 (F2 + A2U daily cap, owner decision Q3 = (أ)): rolling-24h cap
// of 10 Test-Pi on COMPLETED A2U payouts. The ledger is the payouts
// table (kind = 'a2u', status = 'completed') — both A2U paths record
// there (release.js via executeDbPayout; a2u.js stepped complete via
// its own insert), so the sum covers every A2U payout on the DB path.
// PR #72 (V8-P2): without a DB there is no ledger and the cap cannot
// be enforced (a2uDailyTotal returns null) — the check now FAILS CLOSED
// (throws) instead of returning unenforced:true. Both callers
// (release.js, a2u.js) turn the throw into 500 a2u_cap_check_failed,
// so an A2U payout can never move on a deployment whose ledger is
// unreachable. The KV-only path is a degraded local mode and must not
// pay A2U money without the cap.
const A2U_DAILY_CAP_PI = 10;
async function a2uDailyTotal() {
  if (!dbEnabled()) return null;
  const row = await dbm().queryOne(
    "SELECT COALESCE(SUM(amount_pi), 0) AS total FROM payouts WHERE kind = 'a2u' AND status = 'completed' AND created_at >= (now() - interval '24 hours')"
  );
  return Number((row && row.total) || 0);
}
async function checkA2UDailyCap(amount) {
  const total = await a2uDailyTotal();
  // PR #72 (V8-P2): fail closed — no ledger, no payout.
  if (total === null) throw new Error('a2u_daily_cap_unenforced: no database ledger');
  const projected = total + Number(amount || 0);
  if (projected > A2U_DAILY_CAP_PI + 0.001) return { ok: false, total, cap: A2U_DAILY_CAP_PI };
  return { ok: true, total, cap: A2U_DAILY_CAP_PI };
}

module.exports = {
  PI_API_BASE,
  ADMIN_PI_UIDS,
  APP_SLUG,
  SEED_CATALOG,
  COUPONS,
  COMMISSION_RATE,
  SHIPPING_PI,
  BOOST_PRICE_PI,
  isValidPiUid,
  isBlobHostUrl,
  signBlobMediaUrl,
  verifyBlobMediaToken,
  blobMediaProxyUrl,
  withTimeout,
  extractTxid,
  kvRequired,
  clientIp,
  couponReserve,
  orderSellerAmounts,
  listingPriceRegistry,
  priceSigMessage,
  isValidListingId,
  listingIdNorm,
  markOrderState,
  signListingPrice,
  verifyPriceSig,
  round2,
  displayPriceOf,
  expectedCartTotal,
  expectedSingleTotal,
  expectedOrderTotal,
  keyHeaders,
  piGetMe,
  piGetPayment,
  verifyUserPayment,
  verifiedView,
  completedPayments,
  releaseRegistry,
  runA2UExclusive,
  resumeIncompletePayment,
  findSubmittedA2uTxid,
  genericError,
  newRequestId,
  isAdminUid,
  isAdminUser,
  OWNER_PI_USERNAME,
  incompletePaymentMeta,
  matchIncompletePayment,
  incompletePaymentKey,
  applyCors,
  getAllowedOrigins,
  checkRateLimit,
  RATE_LIMITS,
  rateBuckets,
  recordSellerSale,
  sellerTotalSalesFromRegistry,
  kvEnabled,
  priceSignKey,
  storeOrderRecord,
  getOrderRecord,
  orderRecordFrom,
  storeApprovedRecord,
  getApprovedRecord,
  storeCompletedRecord,
  getCompletedRecord,
  listMyCompletedPaymentIds,
  getReleaseEntry,
  setReleaseEntry,
  persistListingRecord,
  getListingRecord,
  ledgerAdd,
  ledgerReserve,
  ledgerRelease,
  ledgerTotal,
  getOrderSellerUid,
  checkOrderSellers,
  orderCouponOf,
  couponUsed,
  markCouponUsed,
  newServerOrderId,
  sellerTotalSales,
  isVerifiedSeller,
  setVerifiedSeller,
  approvedPayments,
  orderRecords,
  payoutLedger,
  couponUsage,
  dbEnabled, hasStaffPermission, dbUpsertUser, dbCreateOrderRecord,
  dbOrderRecord, dbGetPaymentRow, dbCreateRefundOrderRecord,
  dbSetVerification, dbLoadOrderForPayout, dbSellerShareForOrder,
  dbOrderSellerUid, listingIsSold, listingIsDemo, demoPurchasesAllowed, dbWithTx,
  isTestPaymentId, isTestOrder, TEST_SEED_PREFIX,
  recordAdminAudit, recordAdminAuditTx,
  A2U_DAILY_CAP_PI, a2uDailyTotal, checkA2UDailyCap,
};
