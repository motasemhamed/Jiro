// PR #55 regression — PRICE_SIGN_SECRET is REQUIRED (Claude-audit M-5).
// The PI_API_KEY fallback for price signing is removed: with the secret
// unset, signing AND verifying throw price_sign_secret_missing instead of
// silently using the Pi Server API Key as the HMAC key.
// Run: node test_pr55_signing_key.js  (from this scratch root; SITE is
// __dirname-based). Sections A-D are lib-level (no DB); section E invokes
// the live sign endpoint with stubbed Pi + lib helpers (no DB).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const SITE = path.join(__dirname, 'jiro-site');
const LIB_PATH = SITE + '/api/payments/_lib.js';
const SIGN_PATH = SITE + '/api/payments/sign.js';
let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  [' + JSON.stringify(extra) + ']' : '')); }
}
function section(t) { console.log('\n--- ' + t + ' ---'); }

// ---------- env (before requiring lib) ----------
const SECRET = 'test-price-sign-secret-32-chars-long';
const API_KEY = 'test-api-key-not-a-signing-key';
process.env.PI_API_KEY = API_KEY;
process.env.PRICE_SIGN_SECRET = SECRET;
process.env.APP_WALLET_SEED = 'S-TEST-SEED-NOT-REAL';
delete process.env.DATABASE_URL; // section E must run KV-free (no DB)
delete process.env.VERCEL; // kvRequired only fails hard on Vercel

const lib = require(LIB_PATH);
const UID = '11111111-2222-3333-4444-555555555555';
const UUID_A = 'aaaaaaaa-1111-2222-3333-444444444444';
let sigB = null;
function forgedOldSig(kind, id, price, uid) {
  return crypto.createHmac('sha256', API_KEY).update(lib.priceSigMessage(kind, id, price, uid)).digest('hex');
}
function throwsNamed(fn) {
  try { fn(); } catch (e) { return (e && e.code === 'price_sign_secret_missing') ? e : { code: 'WRONG-ERROR:' + ((e && e.code) || (e && e.message) || e) }; }
  return null;
}

section('A — source markers: no fallback anywhere in api/');
{
  const paySrc = fs.readFileSync(LIB_PATH, 'utf-8');
  const signSrc = fs.readFileSync(SIGN_PATH, 'utf-8');
  const lstSrc = fs.readFileSync(SITE + '/api/listings.js', 'utf-8');
  const readme = fs.readFileSync(SITE + '/api/README.md', 'utf-8');
  // PR #61 (F5): the dead duplicate api/_lib.js is gone — the payments
  // copy is the only lib now.
  ok(!fs.existsSync(SITE + '/api/_lib.js'), 'A: the dead duplicate api/_lib.js is gone');
  ok(paySrc.indexOf('PRICE_SIGN_SECRET ||') === -1, 'A: payments/_lib.js has no PRICE_SIGN_SECRET || fallback');
  ok(paySrc.indexOf('return process.env.PRICE_SIGN_SECRET || apiKey') === -1, 'A: payments/_lib.js priceSignKey never falls back to apiKey');
  ok(paySrc.indexOf('price_sign_secret_missing') >= 0, 'A: payments/_lib.js throws price_sign_secret_missing');
  ok(paySrc.indexOf('const keys = ') === -1, 'A: payments/_lib.js verifyPriceSig has no multi-key loop');
  ok(signSrc.indexOf("err.code === 'price_sign_secret_missing'") >= 0, 'A: sign.js maps the named error to HTTP 500');
  // Audit fix 2026-12-25: listings feed must NOT collapse into a 500
  // when the secret is missing — the row is served priceSig null
  // (buying blocked client-side), the missing var is named in the log
  // once, and the feed flags priceSigningUnavailable.
  ok(lstSrc.indexOf("if (err && err.code === 'price_sign_secret_missing') throw err;") === -1, 'A: listings.js computePriceSig no longer rethrows (catalog survives)');
  ok(lstSrc.indexOf('priceSigningUnavailable') >= 0, 'A: listings feed flags priceSigningUnavailable when the secret is missing');
  ok(lstSrc.indexOf('serving catalog unsigned (priceSig null, buying blocked)') >= 0, 'A: listings logs the missing PRICE_SIGN_SECRET by name');
  ok(readme.indexOf('PI_API_KEY` is the fallback') === -1, 'A: README no longer says PI_API_KEY is the fallback');
  ok(readme.indexOf('verify accepts either key') === -1, 'A: README no longer says verify accepts either key');
  ok(readme.indexOf('no fallback') >= 0, 'A: README states the no-fallback rule');
}

section('B — with the secret set: signing works, keyed by the secret only');
{
  const sig = lib.signListingPrice(API_KEY, 'listing', UUID_A, 102, UID);
  sigB = sig;
  ok(typeof sig === 'string' && /^[0-9a-f]{64}$/.test(sig), 'B: signListingPrice returns a 64-hex signature');
  const expect = crypto.createHmac('sha256', SECRET).update(lib.priceSigMessage('listing', UUID_A, 102, UID)).digest('hex');
  ok(sig === expect, 'B: signature is the HMAC keyed by PRICE_SIGN_SECRET (pinned value)');
  const byApiKey = crypto.createHmac('sha256', API_KEY).update(lib.priceSigMessage('listing', UUID_A, 102, UID)).digest('hex');
  ok(sig !== byApiKey, 'B: signature is NOT the HMAC keyed by PI_API_KEY');
  ok(lib.verifyPriceSig(API_KEY, 'listing', UUID_A, 102, UID, sig) === true, 'B: the secret-keyed signature verifies');
  ok(lib.verifyPriceSig(API_KEY, 'listing', UUID_A, 102, UID, forgedOldSig('listing', UUID_A, 102, UID)) === false, 'B: a PI_API_KEY-keyed signature does NOT verify');
  const tampered = sig.slice(0, -1) + (sig.slice(-1) === '0' ? '1' : '0');
  ok(lib.verifyPriceSig(API_KEY, 'listing', UUID_A, 102, UID, tampered) === false, 'B: tampered signature rejected');
  ok(lib.verifyPriceSig(API_KEY, 'listing', UUID_A, 103, UID, sig) === false, 'B: wrong price rejected');
  ok(lib.verifyPriceSig(API_KEY, 'listing', UUID_A, 102, '22222222-2222-3333-4444-555555555555', sig) === false, 'B: wrong uid rejected');
  ok(lib.verifyPriceSig(API_KEY, 'agreed', UUID_A, 102, UID, sig) === false, 'B: wrong kind rejected');
  ok(lib.verifyPriceSig(API_KEY, 'listing', UUID_A, 102, UID, null) === false, 'B: null signature rejected');
  ok(lib.verifyPriceSig(API_KEY, 'listing', UUID_A, 102, UID, '') === false, 'B: empty signature rejected');
  ok(lib.priceSignKey() === SECRET, 'B: priceSignKey() returns the secret');
  ok(lib.priceSignKey('anything-at-all') === SECRET, 'B: priceSignKey() ignores its argument');
  const cart = lib.expectedCartTotal([{ id: UUID_A, qty: 1, displayPrice: 102, priceSig: sig, sellerUid: UID }], null, 'buyer-uid', API_KEY);
  ok(cart && !cart.invalid && Math.abs(cart.grand - 102.6) < 0.001, 'B: expectedCartTotal accepts the signed item (grand 102.6)', cart && cart.grand);
  const cartBad = lib.expectedCartTotal([{ id: UUID_A, qty: 1, displayPrice: 102, priceSig: forgedOldSig('listing', UUID_A, 102, UID), sellerUid: UID }], null, 'buyer-uid', API_KEY);
  ok(cartBad && cartBad.invalid === true, 'B: expectedCartTotal rejects the PI_API_KEY-keyed item');
}

section('C — with the secret UNSET: signing fails loudly, never falls back');
{
  delete process.env.PRICE_SIGN_SECRET;
  const e1 = throwsNamed(() => lib.signListingPrice(API_KEY, 'listing', UUID_A, 102, UID));
  ok(e1 && e1.code === 'price_sign_secret_missing', 'C: signListingPrice throws price_sign_secret_missing with no secret', e1 && e1.code);
  const e2 = throwsNamed(() => lib.verifyPriceSig(API_KEY, 'listing', UUID_A, 102, UID, sigB));
  ok(e2 && e2.code === 'price_sign_secret_missing', 'C: verifyPriceSig throws (does not return false) with no secret', e2 && e2.code);
  const e3 = throwsNamed(() => lib.verifyPriceSig(API_KEY, 'listing', UUID_A, 102, UID, forgedOldSig('listing', UUID_A, 102, UID)));
  ok(e3 && e3.code === 'price_sign_secret_missing', 'C: verifyPriceSig throws even for a PI_API_KEY-keyed signature', e3 && e3.code);
  const e4 = throwsNamed(() => lib.priceSignKey());
  ok(e4 && e4.code === 'price_sign_secret_missing', 'C: priceSignKey() throws with no secret', e4 && e4.code);
  const e5 = throwsNamed(() => lib.expectedCartTotal([{ id: UUID_A, qty: 1, displayPrice: 102, priceSig: sigB, sellerUid: UID }], null, 'buyer-uid', API_KEY));
  ok(e5 && e5.code === 'price_sign_secret_missing', 'C: expectedCartTotal throws (payment path fails loudly, not silently invalid)', e5 && e5.code);
  // Restore the secret: signing works again (the throw corrupted nothing).
  process.env.PRICE_SIGN_SECRET = SECRET;
  ok(lib.verifyPriceSig(API_KEY, 'listing', UUID_A, 102, UID, sigB) === true, 'C: after restoring the secret, the same signature verifies again');
}

section('D — the dead duplicate api/_lib.js is gone (PR #61 F5)');
{
  ok(!fs.existsSync(SITE + '/api/_lib.js'), 'D: api/_lib.js does not exist');
  ok(!fs.existsSync(SITE + '/api/_lib.js.orig'), 'D: no .orig backup left behind');
}

section('E — live POST /api/payments/sign with stubbed Pi (no DB)');
async function runEndpointSection() {
  section('E — live POST /api/payments/sign with stubbed Pi (no DB)');
  const signHandler = require(SIGN_PATH);
  const origPiGetMe = lib.piGetMe;
  const origGetListingRecord = lib.getListingRecord;
  const origIsVerifiedSeller = lib.isVerifiedSeller;
  const origSellerTotalSales = lib.sellerTotalSales;
  const origPersist = lib.persistListingRecord;
  const origRateLimit = lib.checkRateLimit;
  lib.piGetMe = async () => ({ uid: UID, username: 'signer-one' });
  lib.getListingRecord = async () => null;
  lib.isVerifiedSeller = async () => false;
  lib.sellerTotalSales = async () => 0;
  lib.persistListingRecord = async () => {};
  lib.checkRateLimit = async () => false;
  function fakeRes() {
    const r = { code: null, body: null, headers: {} };
    r.setHeader = (k, v) => { r.headers[k] = v; };
    r.status = (c) => { r.code = c; return { json: (o) => { r.body = o; return r; }, end: () => r }; };
    r.json = (o) => { r.body = o; return r; };
    r.end = () => r;
    return r;
  }
  function req(body) { return { method: 'POST', headers: { authorization: 'Bearer tok-signer' }, body }; }
  const body = { kind: 'listing', listingId: UUID_A, pricePi: 102 };
  try {
    delete process.env.PRICE_SIGN_SECRET;
    let res = fakeRes();
    await signHandler(req(body), res);
    ok(res.code === 500 && res.body && res.body.error === 'price_sign_secret_missing', 'E: sign endpoint answers 500 price_sign_secret_missing with no secret', { code: res.code, body: res.body });
    process.env.PRICE_SIGN_SECRET = SECRET;
    res = fakeRes();
    await signHandler(req(body), res);
    ok(res.code === 200 && res.body && res.body.ok === true && typeof res.body.sig === 'string', 'E: sign endpoint answers 200 with a signature once the secret is set', { code: res.code, body: res.body });
    ok(res.body && lib.verifyPriceSig(API_KEY, 'listing', UUID_A, 102, UID, res.body.sig) === true, 'E: the endpoint signature verifies through verifyPriceSig');
  } finally {
    lib.piGetMe = origPiGetMe;
    lib.getListingRecord = origGetListingRecord;
    lib.isVerifiedSeller = origIsVerifiedSeller;
    lib.sellerTotalSales = origSellerTotalSales;
    lib.persistListingRecord = origPersist;
    lib.checkRateLimit = origRateLimit;
    process.env.PRICE_SIGN_SECRET = SECRET;
  }
}

(async () => {
  await runEndpointSection();
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
