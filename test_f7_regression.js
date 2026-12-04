// F7 regression tests — instinct audit 2026-11-28 (verified 2026-11-28).
// Run: node test_f7_regression.js  (from this scratch root; SITE is __dirname-based since PR #54)
const fs = require('fs');
const vm = require('vm');
const { execSync } = require('child_process');
const path = require('path');
const SITE = path.join(__dirname, 'jiro-site');
process.env.PRICE_SIGN_SECRET = 'test-secret-32-chars-long-abcdef'; // PR #55: signing needs the secret (no PI_API_KEY fallback)
const LIB_PATH = SITE + '/api/payments/_lib.js';
const html = fs.readFileSync(SITE + '/index.html', 'utf-8');
let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  [' + JSON.stringify(extra) + ']' : '')); }
}
function freshLib() {
  for (const p of [LIB_PATH, SITE + '/api/payments/release.js', SITE + '/api/payments/admin.js']) {
    try { delete require.cache[require.resolve(p)]; } catch (e) {}
  }
  return require(LIB_PATH);
}
// Brace-aware function extractor (strings/comments/regex aware — esc() is
// full of regex literals containing quotes, e.g. /"/g, which a naive
// string tracker mistakes for a string start).
function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('function not found: ' + name);
  let i = src.indexOf('{', start);
  let depth = 0, j = i, inStr = null, esc = false, inLine = false, inBlock = false;
  function prevSig(k) {
    for (let q = k - 1; q >= 0; q--) {
      const c = src[q];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') continue;
      return c;
    }
    return '';
  }
  for (; j < src.length; j++) {
    const ch = src[j], nx = src[j + 1] || '';
    if (inLine) { if (ch === '\n') inLine = false; }
    else if (inBlock) { if (ch === '*' && nx === '/') { inBlock = false; j++; } }
    else if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === inStr) inStr = null; }
    else {
      if (ch === '/' && nx === '/') inLine = true;
      else if (ch === '/' && nx === '*') inBlock = true;
      else if (ch === '/' && '=(:,[!&|?{};'.indexOf(prevSig(j)) >= 0) {
        // Regex literal: skip to the closing / (char classes + escapes aware), then flags.
        let k = j + 1, inClass = false, rEsc = false;
        for (; k < src.length; k++) {
          const c = src[k];
          if (rEsc) { rEsc = false; continue; }
          if (c === '\\') { rEsc = true; continue; }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) break;
          else if (c === '\n') break;
        }
        j = k;
        while (j + 1 < src.length && /[a-z]/i.test(src[j + 1])) j++;
      }
      else if (ch === '"' || ch === "'" || ch === '`') inStr = ch;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) break; }
    }
  }
  return src.slice(start, j + 1);
}

// ---------- 1. Syntax: 8 API files + 8 inline script blocks ----------
for (const f of ['_lib.js', 'approve.js', 'complete.js', 'incomplete.js', 'mine.js', 'release.js', 'sign.js', 'admin.js']) {
  try { execSync('node --check ' + SITE + '/api/payments/' + f, { stdio: 'pipe' }); ok(true, 'syntax: api/payments/' + f + ' node --check clean'); }
  catch (e) { ok(false, 'syntax: api/payments/' + f + ' node --check clean', String(e.stderr || e.message).slice(0, 200)); }
}
{
  const reScript = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;
  let m, i = 0;
  while ((m = reScript.exec(html))) {
    i++;
    fs.writeFileSync('/tmp/f7-block.js', m[1]);
    try { execSync('node --check /tmp/f7-block.js', { stdio: 'pipe' }); ok(true, 'syntax: index.html inline script block ' + i + ' node --check clean'); }
    catch (e) { ok(false, 'syntax: index.html inline script block ' + i + ' node --check clean', String(e.stderr || e.message).slice(0, 200)); }
  }
  ok(i === 8, 'syntax: 8 inline script blocks found', i);
}

// ---------- 2. H-6 (PR #54): ADMIN_PI_UIDS from env ----------
{
  const lib = freshLib();
  const OWNER = 'ffa50fa0-0cff-4e81-8914-d1a2bb8dc6d8';
  const OTHER = '11111111-1111-4111-8111-111111111111';
  ok(lib.isAdminUid(OWNER) === true, 'H-6: default admin list contains the owner uid');
  ok(lib.isAdminUid(OWNER.toUpperCase()) === true, 'H-6: admin check is case-insensitive');
  ok(lib.isAdminUid(' ' + OWNER + ' ') === true, 'H-6: admin check trims whitespace');
  ok(lib.isAdminUid(OTHER) === false, 'H-6: non-admin uid rejected');
  ok(lib.isAdminUid('motasemhamed') === false, 'H-6: the old admin username no longer grants access');
  ok(lib.isAdminUid(null) === false && lib.isAdminUid('') === false, 'H-6: empty/null uid rejected');
  ok(lib.isAdminUid('short') === false && lib.isAdminUid('not-a-uuid') === false, 'H-6: malformed uid rejected');
  ok(Array.isArray(lib.ADMIN_PI_UIDS) && lib.ADMIN_PI_UIDS.indexOf(OWNER) >= 0, 'H-6: ADMIN_PI_UIDS exported (default)', lib.ADMIN_PI_UIDS);
  ok(typeof lib.isAdminUsername === 'undefined' && lib.ADMIN_PI_USERNAMES === undefined, 'H-6: the username check and its env list are gone');
  const out = execSync("node -e \"const l=require('" + LIB_PATH + "'); console.log([l.isAdminUid('" + OTHER + "'),l.isAdminUid('bad-entry'),l.isAdminUid('" + OWNER + "'),l.isAdminUid('motasemhamed')].join(','))\"",
    { encoding: 'utf8', env: Object.assign({}, process.env, { ADMIN_PI_UIDS: OTHER + ', bad-entry, ' + OWNER + ' ' }) }).trim();
  ok(out === 'true,false,true,false', 'H-6: env ADMIN_PI_UIDS overrides the list; malformed entry ignored, username denied', out);
  ok(html.indexOf('UI gate only') >= 0 && html.indexOf('env ADMIN_PI_UIDS, _lib.js') >= 0, 'H-6: frontend keeps its list as the UI gate only (comment)');
}

// ---------- 3. H8-shipping: method vs shipping charge ----------
{
  const lib = freshLib();
  const API_KEY = 'test-api-key';
  const SELLER = '11111111-2222-3333-4444-555555555555';
  function validOrder(sellerUid, listingId, price) {
    const sig = lib.signListingPrice(API_KEY, 'listing', listingId, price, sellerUid);
    return { listingId, displayPrice: price, priceSig: sig, sellerUid, shipping: 0.6, tax: 0, insFee: 0 };
  }
  let o = validOrder(SELLER, 301, 105);
  ok(lib.expectedOrderTotal(o, 'buyer-uid', API_KEY).expected !== null, 'H8: no method + shipping 0.6 accepted (defaults to shipping)');
  o = validOrder(SELLER, 302, 105); o.method = 'shipping';
  ok(lib.expectedOrderTotal(o, 'buyer-uid', API_KEY).expected !== null, 'H8: method shipping + 0.6 accepted');
  o = validOrder(SELLER, 303, 105); o.shipping = 0; o.method = 'pickup';
  ok(lib.expectedOrderTotal(o, 'buyer-uid', API_KEY).expected !== null, 'H8: method pickup + shipping 0 accepted');
  o = validOrder(SELLER, 304, 105); o.shipping = 0;
  ok(lib.expectedOrderTotal(o, 'buyer-uid', API_KEY).invalid === true, 'H8: NO method + shipping 0 rejected (tampered shipped-as-pickup)');
  o = validOrder(SELLER, 305, 105); o.method = 'pickup';
  ok(lib.expectedOrderTotal(o, 'buyer-uid', API_KEY).invalid === true, 'H8: method pickup + shipping 0.6 rejected');
  o = validOrder(SELLER, 306, 105); o.shipping = 0; o.method = 'shipping';
  ok(lib.expectedOrderTotal(o, 'buyer-uid', API_KEY).invalid === true, 'H8: method shipping + shipping 0 rejected');
  o = validOrder(SELLER, 307, 105); o.method = 'bogus';
  ok(lib.expectedOrderTotal(o, 'buyer-uid', API_KEY).invalid === true, 'H8: unknown method rejected');
  o = validOrder(SELLER, 308, 105); o.shipping = 0.0005; o.method = 'pickup';
  ok(lib.expectedOrderTotal(o, 'buyer-uid', API_KEY).expected !== null, 'H8: pickup + 0.0005 within tolerance accepted');
  o = validOrder(SELLER, 309, 105); o.shipping = 0.6005; o.method = 'shipping';
  ok(lib.expectedOrderTotal(o, 'buyer-uid', API_KEY).expected !== null, 'H8: shipping + 0.6005 within tolerance accepted');
  ok(html.indexOf('priceSig:l.priceSig, sellerUid:l.priceSellerUid, method:prodState.method||"shipping", shipping:ship') >= 0,
    'H8: single-order piPay payload carries method');
  ok(html.indexOf('priceSigKind:sig.kind||"agreed", sellerUid:sig.sellerUid, method:prodState.method||"shipping", shipping:shipping') >= 0,
    'H8: agreed-price piPay payload carries method');
}

// ---------- 4. M1/L4: request ids ----------
{
  const lib = freshLib();
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  ok(uuidRe.test(lib.newRequestId()), 'M1: newRequestId() returns a UUID');
  ok(lib.newRequestId() !== lib.newRequestId(), 'M1: request ids are unique');
  function mockRes() {
    const headers = {}; let code = null, body = null;
    return { status(s) { code = s; return this; }, json(b) { body = b; return this; },
      setHeader(k, v) { headers[k] = v; }, end() {},
      get code() { return code; }, get body() { return body; }, get headers() { return headers; } };
  }
  let r = mockRes();
  lib.genericError(r, 400, 'bad_x', 'req-123');
  ok(r.code === 400 && r.body && r.body.error === 'bad_x' && r.body.requestId === 'req-123' && r.headers['X-Request-Id'] === 'req-123',
    'M1: genericError carries the caller requestId in body + header', r.body);
  r = mockRes();
  lib.genericError(r, 500, 'server_error');
  ok(r.body && uuidRe.test(r.body.requestId || '') && r.headers['X-Request-Id'] === r.body.requestId,
    'M1: genericError generates a requestId when none is passed', r.body);
  for (const f of ['approve.js', 'complete.js', 'incomplete.js', 'mine.js', 'sign.js', 'release.js', 'admin.js']) {
    const src = fs.readFileSync(SITE + '/api/payments/' + f, 'utf8');
    ok(src.indexOf('const reqId = lib.newRequestId();') >= 0, 'M1: ' + f + ' creates one reqId per request');
    ok(!/lib\.genericError\(res, \d+, '[A-Za-z0-9_]+'\)/.test(src), 'M1: ' + f + ' has no 3-arg genericError left (all carry reqId)');
  }
  ok(fs.readFileSync(SITE + '/api/payments/_lib.js', 'utf8').indexOf("genericError(res, 429, 'rate_limited')") >= 0,
    'M1: rate-limit 429 still uses genericError (auto-generated id)');
  const relSrc = fs.readFileSync(SITE + '/api/payments/release.js', 'utf8');
  ok(relSrc.indexOf("requestId: reqId") >= 0 && relSrc.indexOf("release payout error [' + reqId + ']") >= 0,
    'M1: release.js 502 responses + log carry the requestId');
}

// ---------- 5. M7: stuck-payment matching + keying (pure) ----------
{
  const lib = freshLib();
  const SELLER = '11111111-2222-3333-4444-555555555555';
  const ctx = { kind: 'release', serverOrderId: 'srv-1', origPaymentId: 'orig-1', listingId: 101, uid: SELLER, amount: 95, memo: 'Jiro release: Phone', orderId: '5' };
  const pMatch = { identifier: 'pay-1', user_uid: SELLER, amount: 95, memo: 'Jiro release: Phone', metadata: { kind: 'release', serverOrderId: 'srv-1', origPaymentId: 'orig-1', listingId: 101, orderId: '5' } };
  const pOtherOrder = { identifier: 'pay-2', user_uid: SELLER, amount: 95, memo: 'Jiro release: Phone', metadata: { kind: 'release', serverOrderId: 'srv-2', origPaymentId: 'orig-2', listingId: 102, orderId: '7' } };
  const pOtherKind = { identifier: 'pay-3', user_uid: SELLER, amount: 95, memo: 'Jiro release: Phone', metadata: { kind: 'refund', serverOrderId: 'srv-1', origPaymentId: 'orig-1', listingId: 101 } };
  const pOtherSeller = { identifier: 'pay-4', user_uid: '22222222-3333-4444-5555-666666666666', amount: 95, memo: 'Jiro release: Phone', metadata: { kind: 'release', serverOrderId: 'srv-1', origPaymentId: 'orig-1', listingId: 101 } };
  const pNoMeta = { identifier: 'pay-5', user_uid: SELLER, amount: 95, memo: 'Jiro release: Phone' };
  const pStrMeta = { identifier: 'pay-6', user_uid: SELLER, amount: 95, memo: 'Jiro release: Phone', metadata: JSON.stringify({ kind: 'release', serverOrderId: 'srv-1', origPaymentId: 'orig-1', listingId: 101 }) };
  ok(lib.matchIncompletePayment(pMatch, ctx) === true, 'M7: stuck payment with matching metadata matches this call');
  ok(lib.matchIncompletePayment(pOtherOrder, ctx) === false, 'M7: same seller, DIFFERENT order does NOT match (the old arr[0] bug)');
  ok(lib.matchIncompletePayment(pOtherKind, ctx) === false, 'M7: different kind does not match');
  ok(lib.matchIncompletePayment(pOtherSeller, ctx) === false, 'M7: different recipient uid does not match');
  ok(lib.matchIncompletePayment(pNoMeta, ctx) === false, 'M7: payment without metadata does not match');
  ok(lib.matchIncompletePayment(pStrMeta, ctx) === true, 'M7: string metadata is parsed and matches');
  ok(lib.matchIncompletePayment(null, ctx) === false && lib.matchIncompletePayment(pMatch, null) === false, 'M7: null payment/ctx never matches');
  const ctxA2u = { kind: 'a2u', uid: 'uid-x', amount: 1, memo: 'Jiro A2U' };
  const pA2u = { identifier: 'pay-7', user_uid: 'uid-x', amount: 1, memo: 'Jiro A2U', metadata: { kind: 'a2u' } };
  ok(lib.matchIncompletePayment(pA2u, ctxA2u) === true, 'M7: a2u matches on uid+amount+memo');
  ok(lib.matchIncompletePayment(Object.assign({}, pA2u, { amount: 2 }), ctxA2u) === false, 'M7: a2u with different amount does not match');
  ok(lib.matchIncompletePayment(Object.assign({}, pA2u, { memo: 'other' }), ctxA2u) === false, 'M7: a2u with different memo does not match');
  ok(lib.incompletePaymentKey(pMatch) === 'release:srv-1:101', 'M7: key for matched release is kind:serverOrderId:listingId', lib.incompletePaymentKey(pMatch));
  ok(lib.incompletePaymentKey(pOtherOrder) === 'release:srv-2:102', 'M7: key for the other order uses ITS metadata');
  ok(lib.incompletePaymentKey(pA2u) === 'a2u:uid-x:1:Jiro A2U', 'M7: a2u key uses the a2u scheme (no double a2u: prefix)', lib.incompletePaymentKey(pA2u));
  ok(lib.incompletePaymentKey(pNoMeta) === 'resumed:' + SELLER + ':95:Jiro release: Phone', 'M7: key without metadata falls back to resumed:uid:amount:memo');
  ok(lib.incompletePaymentKey({ identifier: 'pay-8', user_uid: SELLER, amount: 40, memo: 'm', metadata: { kind: 'refund', origPaymentId: 'orig-9', listingId: 55 } }) === 'refund:orig-9:55',
    'M7: legacy key without serverOrderId uses origPaymentId');
  const relSrc = fs.readFileSync(SITE + '/api/payments/release.js', 'utf8');
  ok(relSrc.indexOf("'a2u:a2u:' +") < 0, 'M7: the dead a2u:a2u: key construction is gone from release.js');
  ok(relSrc.indexOf('if (resumed.matched)') >= 0, 'M7: caller returns the resumed payment only when matched');
  ok(relSrc.indexOf('resumeIncompletePayment(pi, { kind, serverOrderId, origPaymentId, listingId, uid, amount, memo, orderId, attemptId })') >= 0,
    'M7: caller passes this call’s context to the resume');
}

// ---------- 6. H2: POST /api/payments/admin (functional, fake Pi + fake KV) ----------
async function adminTests() {
  const origFetch = global.fetch;
  const origKvUrl = process.env.KV_REST_API_URL;
  const origKvTok = process.env.KV_REST_API_TOKEN;
  process.env.KV_REST_API_URL = 'https://kv.example.test';
  process.env.KV_REST_API_TOKEN = 'test-token';
  const kvSets = new Map();
  const kvVals = new Map();
  let currentMe = { uid: '11111111-2222-3333-4444-555555555555', username: 'motasemhamed' }; // PR54: bare UUID (the old 'admin-uid-' prefix is not a valid UUID and can no longer be allowlisted)
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.indexOf('https://api.minepi.com/v2/me') === 0) return { ok: true, json: async () => currentMe };
    if (u === 'https://kv.example.test') {
      const body = JSON.parse(opts.body);
      const cmd = body[0], args = body.slice(1);
      let result = null;
      if (cmd === 'SADD') { let s = kvSets.get(args[0]); if (!s) { s = new Set(); kvSets.set(args[0], s); } s.add(args[1]); result = 1; }
      else if (cmd === 'SREM') { const s = kvSets.get(args[0]); result = (s && s.delete(args[1])) ? 1 : 0; }
      else if (cmd === 'SISMEMBER') { const s = kvSets.get(args[0]); result = (s && s.has(args[1])) ? 1 : 0; }
      else if (cmd === 'GET') { result = kvVals.has(args[0]) ? kvVals.get(args[0]) : null; }
      else if (cmd === 'SET') { kvVals.set(args[0], args[1]); result = 'OK'; }
      else if (cmd === 'SMEMBERS') { const s = kvSets.get(args[0]); result = s ? Array.from(s) : []; }
      return { ok: true, json: async () => ({ result: result }) };
    }
    throw new Error('unexpected fetch: ' + u);
  };
  try {
    // PR54: the admin gate is uid-based now — allowlist the fixture admin uid
    // before the api files load (same pattern test_seed_order always used).
    process.env.ADMIN_PI_UIDS = '11111111-2222-3333-4444-555555555555';
    for (const p of [LIB_PATH, SITE + '/api/payments/admin.js']) delete require.cache[require.resolve(p)];
    const adminLib = require(LIB_PATH);
    const adminH = require(SITE + '/api/payments/admin.js');
    ok(adminLib.kvEnabled() === true, 'H2: admin test lib sees the (fake) KV store');
    function fakeRes() {
      let code = null, body = null; const headers = {};
      return { status(s) { code = s; return this; }, json(b) { body = b; return this; },
        setHeader(k, v) { headers[k] = v; }, end() {},
        get code() { return code; }, get body() { return body; }, get headers() { return headers; } };
    }
    function req(body, token) {
      return { method: 'POST', headers: { authorization: token ? 'Bearer ' + token : '', origin: 'https://jiro-site-eta.vercel.app' }, body: body };
    }
    const UID = '11111111-2222-3333-4444-555555555555';
    let res = fakeRes();
    await adminH(req({ action: 'verify-seller', uid: UID }, ''), res);
    ok(res.code === 401 && res.body && res.body.error === 'missing_access_token' && typeof res.body.requestId === 'string',
      'H2: admin without token -> 401 + requestId', { code: res.code, body: res.body });
    currentMe = { uid: 'other-uid-22222222-3333-4444-5555-666666666666', username: 'someone' };
    res = fakeRes();
    await adminH(req({ action: 'verify-seller', uid: UID }, 'tok'), res);
    ok(res.code === 403 && res.body && res.body.error === 'admin_only', 'H2: non-admin -> 403 admin_only', { code: res.code, body: res.body });
    currentMe = { uid: '11111111-2222-3333-4444-555555555555', username: 'motasemhamed' };
    res = fakeRes();
    await adminH(req({ action: 'verify-seller', uid: 'short' }, 'tok'), res);
    ok(res.code === 400 && res.body && res.body.error === 'bad_admin_request', 'H2: admin + short uid -> 400', { code: res.code, body: res.body });
    res = fakeRes();
    await adminH(req({ action: 'explode', uid: UID }, 'tok'), res);
    ok(res.code === 400 && res.body && res.body.error === 'bad_admin_request', 'H2: admin + bad action -> 400', { code: res.code, body: res.body });
    res = fakeRes();
    await adminH(req({ action: 'verify-seller', uid: UID }, 'tok'), res);
    ok(res.code === 200 && res.body && res.body.ok === true && res.body.verified === true && typeof res.body.requestId === 'string',
      'H2: admin verify-seller -> 200 + verified:true', { code: res.code, body: res.body });
    ok((await adminLib.isVerifiedSeller(UID)) === true, 'H2: seller is in the KV verified set after verify-seller');
    res = fakeRes();
    await adminH(req({ action: 'verify-seller', uid: UID }, 'tok'), res);
    ok(res.code === 200 && res.body && res.body.ok === true, 'H2: verify-seller is idempotent');
    res = fakeRes();
    await adminH(req({ action: 'unverify-seller', uid: UID }, 'tok'), res);
    ok(res.code === 200 && res.body && res.body.ok === true && res.body.verified === false, 'H2: admin unverify-seller -> 200 + verified:false');
    ok((await adminLib.isVerifiedSeller(UID)) === false, 'H2: seller leaves the KV verified set after unverify-seller');
    res = fakeRes();
    await adminH({ method: 'OPTIONS', headers: { origin: 'https://jiro-site-eta.vercel.app' }, body: {} }, res);
    ok(res.code === 204, 'H2: admin answers OPTIONS 204 (CORS preflight)', res.code);
    const adminSrc = fs.readFileSync(SITE + '/api/payments/admin.js', 'utf8');
    ok(adminSrc.indexOf("checkRateLimit(req, res, 'admin')") >= 0, 'H2: admin endpoint is rate-limited');
    ok(adminSrc.indexOf('lib.isAdminUid(me.uid)') >= 0, 'H2: admin endpoint checks the env-driven admin list');
  } finally {
    global.fetch = origFetch;
    if (origKvUrl === undefined) delete process.env.KV_REST_API_URL; else process.env.KV_REST_API_URL = origKvUrl;
    if (origKvTok === undefined) delete process.env.KV_REST_API_TOKEN; else process.env.KV_REST_API_TOKEN = origKvTok;
    for (const p of [LIB_PATH, SITE + '/api/payments/admin.js']) { try { delete require.cache[require.resolve(p)]; } catch (e) {} }
  }
}

// ---------- 7-10. Frontend vm tests (H4, H3, M5, M6, L2) ----------
function makeStore(limit) {
  const data = new Map();
  return {
    _data: data,
    getItem(k) { return data.has(k) ? data.get(k) : null; },
    setItem(k, v) {
      if (String(v).length > (limit === undefined ? Infinity : limit)) { const e = new Error('QuotaExceededError'); e.name = 'QuotaExceededError'; throw e; }
      data.set(k, String(v));
    },
    removeItem(k) { data.delete(k); },
  };
}
function makeSandbox(store) {
  const toasts = [];
  const sandbox = {
    console: console,
    JSON: JSON, Date: Date, Math: Math,
    localStorage: store,
    JIRO_STORE_KEY: 'jiro_state_v3',
    JIRO_META_KEY: 'jiro_state_v3:meta',
    SELL_DRAFT_KEY: 'jiro_state_v3:sellDraft', // PR54: loadState calls loadSellDraft
    sellDraft: null, _sellDraftLastRaw: null, wishlistPriceWatch: {},
    _tabId: 'tab-a',
    _saveTimer: null, _lastSave: 0, _bakSavedAt: 0, _lastWrittenRaw: null, _saveFailed: false,
    _loadStateRecovered: false, _loadStateMigrated: false, _loadStateFailed: false,
    DAY_MS: 24 * 60 * 60 * 1000,
    alertCheckedMaxId: 0,
    lang: 'en', themeMode: 'light', profile: null, piAuth: null,
    orders: [], disputes: [], listings: [],
    nextOrderId: 1, nextDisputeId: 1, nextMsgId: 1, nextNotifId: 1,
    nextVerifyId: 1, nextReportId: 1, nextSearchId: 1, nextStaffId: 1,
    nextPenaltyId: 1, nextInsClaimId: 1, nextTplId: 1, nextDraftId: 1, nextOfferId: 1,
    settingsState: {}, appSettings: {}, staffMembers: [], penalties: [], attendance: [],
    activityLog: [], notifs: [], messagesByListing: {}, wishlistIds: [], savedIds: [],
    compareIds: [], cartItems: [], historyIds: [], cartCoupon: null, myVerification: {},
    verifiedUsers: {}, verifyQueue: [], blockedSellers: [], reports: [], savedSearches: [],
    offers: [], drafts: [], listingTemplates: [], insClaims: [], qaByListing: {},
    listingViews: {}, specFilterState: {}, homeState: {},
    toasts: toasts,
    toast: function (m) { toasts.push(m); },
    t: function (k) { return k; },
    applyTheme: function () {},
    applyLang: function () {},
    enterApp: function (r) { sandbox._entered = r; },
    updateBell: function () {},
    _entered: null,
    _restoredSession: false,
    _prefilled: false,
    prefillChoiceFromProfile: function () { sandbox._prefilled = true; }, // PR #60: loadState pre-fills the choice screen instead of auto-entering
  };
  const ctx = vm.createContext(sandbox);
  const fns = ['stripDataUrls', 'reloadIfNewer', 'saveState', 'loadState', 'loadSellDraft', 'loadPriceWatch',
    'orderIsBuyer', 'orderIsSeller', 'listingIsMine', 'listingById', 'myDisplayName', 'esc']
    .map(function (n) { return extractFn(html, n); }).join('\n');
  vm.runInContext(fns, ctx);
  return sandbox;
}
function frontendTests() {
  // L2: esc escapes '.
  {
    const sb = makeSandbox(makeStore());
    const out = vm.runInContext("esc(\"a'b\\\"c<d>&e\")", vm.createContext(sb));
    ok(out === 'a&#39;b&quot;c&lt;d&gt;&amp;e', "L2: esc() escapes ' as &#39; (and & < > \")", out);
  }
  // H4: uid-first identity.
  {
    const sb = makeSandbox(makeStore());
    sb.profile = { name: 'Ali', piUsername: 'ali_pi' };
    sb.piAuth = { uid: 'uid-ali', username: 'ali_pi' };
    sb.listings = [{ id: 1, sellerUid: 'uid-ali', sellerName: 'SomeoneElse' }, { id: 2, sellerUid: 'uid-other', sellerName: 'Ali' }, { id: 3, sellerName: 'Ali' }];
    const ctx = vm.createContext(sb);
    ok(vm.runInContext("orderIsBuyer({buyerUid:'uid-ali', buyerName:'SomeoneElse'})", ctx) === true, 'H4: orderIsBuyer true by uid even when the name differs');
    ok(vm.runInContext("orderIsBuyer({buyerUid:'uid-other', buyerName:'Ali'})", ctx) === false, 'H4: orderIsBuyer false by uid even when the name matches (same-name user cannot claim it)');
    ok(vm.runInContext("orderIsBuyer({buyerName:'Ali'})", ctx) === true, 'H4: orderIsBuyer falls back to the name for legacy orders without uid');
    ok(vm.runInContext("orderIsBuyer({buyerName:'Bob'})", ctx) === false, 'H4: orderIsBuyer false for a legacy order of another name');
    ok(vm.runInContext("listingIsMine({sellerUid:'uid-ali', sellerName:'Someone'})", ctx) === true, 'H4: listingIsMine true by uid');
    ok(vm.runInContext("listingIsMine({sellerUid:'uid-other', sellerName:'Ali'})", ctx) === false, 'H4: listingIsMine false by uid despite a matching name');
    ok(vm.runInContext("listingIsMine({sellerName:'Ali'})", ctx) === true, 'H4: listingIsMine falls back to the name for legacy listings');
    ok(vm.runInContext("orderIsSeller({listingId:1})", ctx) === true, 'H4: orderIsSeller true by listing sellerUid');
    ok(vm.runInContext("orderIsSeller({listingId:2})", ctx) === false, 'H4: orderIsSeller false for another seller’s listing');
    ok(vm.runInContext("orderIsSeller({listingId:3})", ctx) === true, 'H4: orderIsSeller falls back to the name for legacy listings');
  }
  // H3: admin sessions never auto-enter from a restore.
  {
    const sb = makeSandbox(makeStore());
    const ctx = vm.createContext(sb);
    const blob = JSON.stringify({ v: 3, lang: 'en', profile: { piUsername: 'motasemhamed', name: 'motasemhamed', role: 'admin', authMethod: 'pi' }, piAuth: { username: 'motasemhamed', uid: 'uid-1', sdk: true, savedAt: Date.now() } });
    sb.localStorage.setItem('jiro_state_v3', blob);
    const r = vm.runInContext('loadState()', ctx);
    ok(r === false && sb.profile === null && sb.piAuth === null && sb._entered === null,
      'H3: a fresh admin restore is refused (no auto-enter, must sign in with Pi again)');
    const sb2 = makeSandbox(makeStore());
    const ctx2 = vm.createContext(sb2);
    const blob2 = JSON.stringify({ v: 3, lang: 'en', profile: { piUsername: 'seller1', name: 'seller1', role: 'seller', authMethod: 'pi' }, piAuth: { username: 'seller1', uid: 'uid-2', sdk: true, savedAt: Date.now() } });
    sb2.localStorage.setItem('jiro_state_v3', blob2);
    const r2 = vm.runInContext('loadState()', ctx2);
    ok(r2 === true && sb2.profile && sb2.profile.role === 'seller' && sb2._entered === null && sb2._restoredSession === true && sb2._prefilled === true,
      'H3: a non-admin restore no longer auto-enters (PR #60: choice screen first, role pre-filled)');
    ok(html.indexOf('d.profile.role==="admin" && (!piAuth || !piAuth.sdk') < 0, 'H3: the old 7-day admin auto-enter rule is gone');
    ok(html.indexOf('if(d.profile.role==="admin"){ profile=null; piAuth=null; return false; }') >= 0, 'H3: admin restore refusal is in loadState');
  }
  // M6: dirty state wins over the other tab; clean state reloads it.
  {
    const store = makeStore();
    const sb = makeSandbox(store);
    const ctx = vm.createContext(sb);
    sb.orders = [{ id: 1, listingTitle: 'Mine' }];
    vm.runInContext('saveState()', ctx);
    const firstRaw = store.getItem('jiro_state_v3');
    ok(firstRaw && JSON.parse(firstRaw).orders.length === 1, 'M6: first save writes our state');
    // Tab B writes a newer snapshot.
    const blobB = JSON.stringify({ v: 3, lang: 'en', orders: [{ id: 99, listingTitle: 'Other tab' }], listings: [] });
    store.setItem('jiro_state_v3', blobB);
    store.setItem('jiro_state_v3:meta', JSON.stringify({ savedAt: Date.now() + 10000, tabId: 'tab-b' }));
    // Dirty: we changed something locally after tab B wrote.
    sb.orders.push({ id: 2, listingTitle: 'My new change' });
    vm.runInContext('saveState()', ctx);
    const afterDirty = JSON.parse(store.getItem('jiro_state_v3'));
    ok(afterDirty.orders.some(function (o) { return o.id === 2; }) && !afterDirty.orders.some(function (o) { return o.id === 99; }),
      'M6: dirty state skips the reload and writes our change (last-writer-wins)');
    ok(JSON.parse(store.getItem('jiro_state_v3:meta')).tabId === 'tab-a', 'M6: the dirty write stamps our tab id');
    // Clean: no local change, tab B is newer — saveState reloads it and returns without writing.
    store.setItem('jiro_state_v3', blobB);
    store.setItem('jiro_state_v3:meta', JSON.stringify({ savedAt: Date.now() + 20000, tabId: 'tab-b' }));
    vm.runInContext('saveState()', ctx);
    ok(store.getItem('jiro_state_v3') === blobB, 'M6: clean state reloads the other tab snapshot instead of overwriting it');
    ok(sb.orders.some(function (o) { return o.id === 99; }), 'M6: clean reload brings in the other tab’s orders');
    ok(sb.toasts.indexOf('zTabUpdated') >= 0, 'M6: the reload toasts zTabUpdated');
  }
  // M5 (D8-29, PR54 rewrite): the old quota fallback wrote a photo-stripped
  // blob to disk as the canonical state — after a reload the listings were
  // photo-less and vanished from the feed. saveState now NEVER persists a
  // stripped blob: on quota failure nothing is written, the last good
  // snapshot stays on disk, _saveFailed is set, and the live state keeps
  // its photos. (f7 tested a stale copy until PR #54, so this drift was
  // never caught; the assertions below pin the current behaviour.)
  {
    const store = makeStore(1500);
    const sb = makeSandbox(store);
    const ctx = vm.createContext(sb);
    sb.listings = [{ id: 1, title: 'Phone', imageUrl: 'data:image/jpeg;base64,' + 'A'.repeat(2000) }];
    sb.messagesByListing = { '1': [{ text: 'hi', img: 'data:image/png;base64,' + 'B'.repeat(100) }] };
    vm.runInContext('saveState()', ctx);
    ok(store.getItem('jiro_state_v3') === null, 'M5: quota failure writes nothing — no stripped blob is persisted (D8-29)');
    ok(sb._saveFailed === true, 'M5: _saveFailed flag is set on quota failure');
    ok(sb.toasts.indexOf('zSaveFailed') >= 0, 'M5: the failed save toasts zSaveFailed (the old xPhotosDropped strip-toast is gone)');
    ok(sb.listings[0].imageUrl.indexOf('data:') === 0, 'M5: live state keeps its photos (only the saved copy would have been stripped)');
    ok(sb.messagesByListing['1'][0].img.indexOf('data:') === 0, 'M5: live messages keep their photos too');
    // Total failure: even the stripped blob does not fit.
    const store2 = makeStore(100);
    const sb2 = makeSandbox(store2);
    const ctx2 = vm.createContext(sb2);
    sb2.listings = [{ id: 1, title: 'Phone', imageUrl: 'data:image/jpeg;base64,' + 'A'.repeat(2000) }];
    let threw = false;
    try { vm.runInContext('saveState()', ctx2); } catch (e) { threw = true; }
    ok(threw === false, 'M5: total write failure does not throw');
    ok(sb2._saveFailed === true, 'M5: _saveFailed flag is set on total failure');
    ok(sb2.toasts.indexOf('zSaveFailed') >= 0, 'M5: total failure toasts zSaveFailed (no silent loss)');
    ok(store2.getItem('jiro_state_v3') === null, 'M5: nothing was written on total failure');
  }
  // H2 frontend wiring (string checks).
  ok(html.indexOf('function adminVerifySeller(v, approve){') >= 0, 'H2: adminVerifySeller helper exists');
  ok(html.indexOf('piBackendPost("/api/payments/admin"') >= 0, 'H2: approval posts to /api/payments/admin');
  ok(html.indexOf('uid:(piAuth&&piAuth.uid)||null, idName:name,') >= 0, 'H2: verification requests record the submitter uid');
  ok(html.indexOf('adminVerifySeller(v, true).then(') >= 0 && html.indexOf('adminVerifySeller(v, false).then(') >= 0, 'H2: approve + reject handlers call adminVerifySeller');
  ok(html.indexOf('if(!uid || typeof piBackendPost!=="function"){ if(typeof toast==="function") toast(t("xVerifyServerFail")); return Promise.resolve(false); }') >= 0,
    'H2: missing uid surfaces xVerifyServerFail instead of silently skipping the server call');
}

// ---------- 11. L3: SEED drift guard (frontend SEED vs backend SEED_CATALOG) ----------
{
  const lib = freshLib();
  const start = html.indexOf('var SEED = [');
  if (start < 0) throw new Error('SEED array not found');
  let i = html.indexOf('[', start), depth = 0, j = i, inStr = null, esc = false;
  for (; j < html.length; j++) {
    const ch = html[j];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === inStr) inStr = null; }
    else {
      if (ch === '"' || ch === "'") inStr = ch;
      else if (ch === '[') depth++;
      else if (ch === ']') { depth--; if (depth === 0) break; }
    }
  }
  const seedText = html.slice(i, j + 1);
  const SEED = new Function('return ' + seedText)();
  ok(Array.isArray(SEED) && SEED.length === 42, 'L3: frontend SEED has 42 rows', SEED.length);
  let bad = [];
  for (let k = 0; k < SEED.length; k++) {
    const row = SEED[k];
    const cat = lib.SEED_CATALOG[k + 1];
    if (!cat || cat[0] !== row[5] || cat[1] !== row[8]) bad.push(k + 1);
  }
  ok(bad.length === 0, 'L3: SEED_CATALOG agrees with frontend SEED on all 42 ids+prices+seller names', bad);
}

// ---------- 12. i18n: 911 keys (live count as of PR #50; f7's 861 predates the PR #41–#50 key additions) ----------
{
  const iStart = html.indexOf('var STRINGS = {');
  const f3EndMark = 'for(var _f3l in STRINGS){ for(var _f3e in F3_STRINGS.en){ if(STRINGS[_f3l][_f3e]===undefined) STRINGS[_f3l][_f3e]=F3_STRINGS.en[_f3e]; } }';
  const iEnd = html.indexOf(f3EndMark);
  if (iStart < 0 || iEnd < 0) throw new Error('i18n region not found');
  const i18nCode = html.slice(iStart, iEnd + f3EndMark.length).replace(/<\/?script[^>]*>/gi, '') + '\nmodule.exports = {STRINGS};';
  const zStart = html.indexOf('var Z_STRINGS = {');
  const zEndMark = 'for(var _f3z in F3_POSTZ){ if(STRINGS[_f3z]){ for(var _f3k in F3_POSTZ[_f3z]) STRINGS[_f3z][_f3k]=F3_POSTZ[_f3z][_f3k]; } }';
  const zEnd = html.indexOf(zEndMark);
  if (zStart < 0 || zEnd < 0) throw new Error('Z region not found');
  // Region (c): Y_STRINGS (insurance/bulk/templates keys) + its merges, which run
  // after the Z merge at runtime. F10.9: the old extraction stopped at Z and
  // measured 731 keys while the true runtime count was 786.
  const yStart = html.indexOf('var Y_STRINGS = {');
  const yEndMark = 'for(var _yl in STRINGS){ for(var _ye in Y_STRINGS.en){ if(!STRINGS[_yl][_ye]) STRINGS[_yl][_ye]=Y_STRINGS.en[_ye]; } }';
  const yEnd = html.indexOf(yEndMark);
  if (yStart < 0 || yEnd < 0) throw new Error('Y region not found');
  const i18nCodeFull = i18nCode.replace('\nmodule.exports = {STRINGS};', '')
    + '\n' + html.slice(zStart, zEnd + zEndMark.length).replace(/<\/?script[^>]*>/gi, '')
    + '\n' + html.slice(yStart, yEnd + yEndMark.length).replace(/<\/?script[^>]*>/gi, '')
    + '\nmodule.exports = {STRINGS};';
  fs.writeFileSync('/tmp/i18n_f7_eval.js', i18nCodeFull);
  const STRINGS = require('/tmp/i18n_f7_eval.js').STRINGS;
  const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
  for (const l of LANGS) ok(Object.keys(STRINGS[l]).length === 925, 'i18n: STRINGS.' + l + ' has 925 keys (final runtime)', Object.keys(STRINGS[l]).length);
  const enKeys = Object.keys(STRINGS.en).sort();
  for (const l of LANGS) ok(JSON.stringify(Object.keys(STRINGS[l]).sort()) === JSON.stringify(enKeys), 'i18n: STRINGS.' + l + ' key set is identical to EN');
  for (const k of ['xVerifyServerFail', 'zSaveFailed']) {
    ok(LANGS.every(function (l) { return STRINGS[l][k] !== undefined && STRINGS[l][k].length > 5; }), 'i18n: new key ' + k + ' present in all 10 languages');
  }
  ok(STRINGS.en.xVerifyServerFail.indexOf('200') >= 0 && STRINGS.ar.xVerifyServerFail.indexOf('200') >= 0, 'i18n: xVerifyServerFail mentions the 200 cap (EN+AR)');
  ok(STRINGS.en.zSaveFailed.indexOf('storage is full') >= 0, 'i18n: zSaveFailed EN wording', STRINGS.en.zSaveFailed);
}

(async () => {
  await adminTests();
  frontendTests();
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
