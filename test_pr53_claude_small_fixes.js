// Jiro — PR #53 Claude-audit small fixes suite (M-2 + L-1 + L-2 + L-3).
// The owner tapped to fix the 4 small NEW items from the Claude Code audit
// verdict (2026-12-03). All four were verified against live code first.
//
// What PR #53 builds (no migration, no new i18n key, no new function):
//   M-2 — missing await + try coverage:
//     * api/listings.js dispatcher: `return handlePost(...)` (and the four
//       GET handlers) now `return await ...` — a rejection inside a handler
//       used to skip the dispatcher's catch and surface as a platform 500.
//     * api/ratings.js dispatcher: same fix on all four handler calls.
//     * api/listings.js handlePost: the ~160-line pre-section (auth,
//       validation, cap check, reviewEnabled) ran BEFORE the `try {` at
//       old-:353, so a rejection there also skipped the catch. The whole
//       body is now inside ONE try/catch (the old withTx catch — log +
//       500 server_error, plus the 409 missing_listing_media mapping —
//       is now the single catch for the whole body; the inner `try {`
//       is gone). `result`, `uuid` and `photos` are hoisted with `let`
//       before the try: they are read after the catch (id, photoCount),
//       so they must live at function scope. A first attempt (two
//       separate try blocks) broke the success path — `me`/`uuid`/
//       `photos` were block-scoped inside the new try and the withTx
//       block threw 'me is not defined'; PR #43 (b2) caught it, and
//       (b6) below pins the success path in this suite itself.
//     * Dispatcher sweep (checked, no change needed): orders.js already
//       uses `return await` everywhere; payments/*.js dispatchers inline
//       their logic inside a try from the start; the pre-try `await
//       lib.checkRateLimit(...)` cannot reject (checkRateLimit catches
//       its own KV errors internally, _lib.js:427-441); the cron handler
//       wraps every sweep in its own try/catch.
//   L-1 — index.html:5235: the staff rate input wrote
//     value=\""+s.hourlyRate+"\" unescaped — a `"` in the rate broke out
//     of the attribute. Now esc(s.hourlyRate). (The audit cited :5235
//     for the fmt() TEXT line — that line is 5231 here and is safe:
//     fmt() is NumberFormat, non-numeric input renders NaN. Untouched.)
//   L-2 — index.html:4912 (dispute card) and :7040 (order extras):
//     tracking links from local/synced state rendered as
//     <a href=\""+esc(url)+"\"> with no scheme check — esc() escapes
//     quotes but does not block a `javascript:` scheme. Now the anchor
//     renders only when the URL matches /^https?:\/\//i; otherwise the
//     tracking value renders as plain escaped text (no link, no new key).
//     (The local SAVE paths already validate the scheme at :4506/:4535
//     with xTrackingUrlBad; the render path is the hole — synced rows
//     can carry a non-http(s) URL.)
//   L-3 — api/payments/_ai.js:209: the Gemini key travelled in the URL
//     query string (`?key=`). Now it travels in the `x-goog-api-key`
//     header and the URL carries no key. The error redaction
//     (`key=[redacted]`) is kept intact. No other `?key=` exists in api/.
//
// Run from this scratch root:
//   TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/<db>"
//     TEST_ALLOW_NON_NEON=1 node test_pr53_claude_small_fixes.js
// Sections A (source) and C (jsdom) need no DB; section B needs the test
// Postgres with schema + AI migration + 001-010 (same as PR #48-#52).
'use strict';
const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, 'jiro-site');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');
const listingsJs = fs.readFileSync(path.join(SITE, 'api', 'listings.js'), 'utf-8');
const ratingsJs = fs.readFileSync(path.join(SITE, 'api', 'ratings.js'), 'utf-8');
const ordersJs = fs.readFileSync(path.join(SITE, 'api', 'orders.js'), 'utf-8');
const aiJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_ai.js'), 'utf-8');
const libJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_lib.js'), 'utf-8');

const BUYER53 = 'b53b0000-0000-4000-8000-000000000001';
const SELLER53 = 'b53b0000-0000-4000-8000-000000000002';
const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];

let passed = 0, failed = 0, skipped = 0;
const failures = [];
function ok(c, msg) { if (c) { passed++; } else { failed++; failures.push(msg); console.log('FAIL  ' + msg); } }
function eq(a, b, msg) { ok(a === b, msg + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); }
function assert(c, msg) { ok(!!c, msg); }
async function test(name, fn) {
  try { await fn(); console.log('PASS  ' + name); }
  catch (e) { failed++; failures.push(name + ': ' + (e && e.message)); console.log('FAIL  ' + name + ': ' + (e && e.message)); }
}
function section(name) { console.log('\n--- ' + name + ' ---'); }
function summary() {
  console.log('\nPR53: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}

// ---------------------------------------------------------------------------
// Section A — source markers (no DB)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  section('A — source markers');

  await test('(a1) listings dispatcher awaits every handler', () => {
    assert(listingsJs.includes('return await handlePost(req, res, reqId);'), 'POST awaited');
    assert(listingsJs.includes("return await handleReviewQueue(req, res, reqId);"), 'review-queue awaited');
    assert(listingsJs.includes("return await handleGetMine(req, res, reqId);"), 'mine awaited');
    assert(listingsJs.includes("return await handleGetOne(req, res, reqId);"), 'one awaited');
    assert(listingsJs.includes('return await handleGetFeed(req, res, reqId);'), 'feed awaited');
    eq((listingsJs.match(/return handle[A-Za-z]+\(/g) || []).length, 1, 'only one bare "return handle" left in listings.js (the review-action return inside handlePost, covered by the awaited chain)');
    assert(listingsJs.includes('return handleReviewAction(req, res, reqId, me, body.action === \'review-approve\');'), 'that one is the review-action return inside handlePost');
  });

  await test('(a2) ratings dispatcher awaits every handler', () => {
    assert(ratingsJs.includes('return await handlePost(req, res, reqId);'), 'POST awaited');
    assert(ratingsJs.includes("return await handleGetOrderState(req, res, reqId);"), 'orderState awaited');
    assert(ratingsJs.includes("return await handleGetListingReviews(req, res, reqId);"), 'listingReviews awaited');
    assert(ratingsJs.includes("return await handleGetProfile(req, res, reqId);"), 'profile awaited');
    eq((ratingsJs.match(/return handle[A-Za-z]+\(/g) || []).length, 0, 'no bare "return handle" left in ratings.js');
  });

  await test('(a3) listings handlePost body is inside one try/catch', () => {
    const head = listingsJs.indexOf('async function handlePost(req, res, reqId) {');
    assert(head >= 0, 'handlePost found');
    const afterHead = listingsJs.slice(head);
    // Single try, with the three post-catch variables hoisted before it:
    // result/uuid/photos are read after the catch (id, photoCount), so
    // they must be declared at function scope, not inside the try.
    assert(afterHead.startsWith('async function handlePost(req, res, reqId) {\n  let result;\n  let uuid;\n  let photos;\n  try {'), 'hoisted lets + try { open immediately after the handlePost header');
    // The pre-section awaits must sit between the single try and its catch.
    const tryIdx = listingsJs.indexOf('  try {', head);
    const catchIdx = listingsJs.indexOf('  } catch (err) {', tryIdx);
    assert(catchIdx > tryIdx, 'the single catch exists');
    const pre = listingsJs.slice(tryIdx, catchIdx);
    assert(pre.includes('await lib.piGetMe(accessToken)'), 'piGetMe is inside the single try');
    assert(pre.includes('await db.queryOne'), 'db.queryOne (remove path) is inside the single try');
    assert(pre.includes('await reviewEnabled()'), 'reviewEnabled is inside the single try');
    assert(pre.includes('await lib.isVerifiedSeller(me.uid)'), 'isVerifiedSeller is inside the single try');
    assert(pre.includes('await lib.sellerTotalSales(me.uid)'), 'sellerTotalSales is inside the single try');
    // The withTx call is inside the SAME try (no second try block).
    assert(pre.includes('    result = await db.withTx('), 'the withTx call is inside the single try');
    assert(pre.indexOf('  try {', 1) === -1, 'no second try between the single try and its catch');
    // The catch body sits between the catch line and `if (result.error)`.
    const afterCatch = listingsJs.indexOf('  if (result.error)', catchIdx);
    const catchSeg = listingsJs.slice(catchIdx, afterCatch);
    assert(catchSeg.includes("return lib.genericError(res, 500, 'server_error', reqId);"), 'the single catch returns the same 500 server_error format');
    assert(catchSeg.includes("console.error('listings error [' + reqId + ']:'"), 'the single catch logs like the existing one');
    assert(catchSeg.includes("missing_listing_media"), 'the single catch keeps the 409 missing_listing_media mapping');
  });

  await test('(a4) dispatcher sweep: no other bare handler return in api/', () => {
    assert(ordersJs.includes('return await handlePost(req, res, reqId);'), 'orders dispatcher already awaited (unchanged)');
    assert(ordersJs.includes('return await handleGet(req, res, reqId);'), 'orders GET already awaited (unchanged)');
    // payments/*.js dispatchers inline their logic inside a try from the
    // start — no handleX dispatch at all.
    for (const f of ['a2u', 'admin', 'approve', 'complete', 'incomplete', 'mine', 'release', 'sign']) {
      const src = fs.readFileSync(path.join(SITE, 'api', 'payments', f + '.js'), 'utf-8');
      eq((src.match(/return handle[A-Za-z]+\(/g) || []).length, 0, f + ': no bare handler return');
      assert(src.includes('  try {'), f + ': dispatcher body is inside a try');
    }
    // The pre-try `await lib.checkRateLimit(...)` in the payments
    // dispatchers cannot reject: checkRateLimit catches its own KV
    // errors internally and falls back to memory.
    assert(libJs.includes("try {\n      const count = await kvCmd('INCR', kvKey);"), 'checkRateLimit wraps the KV call in try');
    assert(libJs.includes('kvWarn(e); // fall through to the in-memory bucket below'), 'checkRateLimit falls back to memory on KV failure');
    // The cron handler wraps every sweep in its own try/catch.
    const cronJs = fs.readFileSync(path.join(SITE, 'api', 'cron', 'auto-release.js'), 'utf-8');
    assert(cronJs.includes('aiSwept = await ai.sweepStuckRuns'), 'cron AI sweep is awaited inside try');
    assert(cronJs.includes('paidSwept = await releaseDb.sweepPaidWithoutOrder'), 'cron paid-without-order sweep is awaited inside try');
    assert(cronJs.includes('overdueSwept = await releaseDb.sweepOverdueDisputes'), 'cron overdue sweep is awaited inside try');
  });

  await test('(a5) L-1: hourlyRate is escaped in the value attribute; fmt() text lines untouched', () => {
    eq((html.match(/esc\(s\.hourlyRate\)/g) || []).length, 1, 'exactly one esc(s.hourlyRate) — the value attribute');
    assert(!html.includes('value=\\"\\"+s.hourlyRate'), 'no bare value=""+s.hourlyRate remains');
    eq((html.match(/fmt\(s\.hourlyRate\)/g) || []).length, 3, 'the three fmt(s.hourlyRate) text/log uses are untouched');
  });

  await test('(a6) L-2: both tracking-link renders gate on http(s), else plain text', () => {
    assert(html.includes("if(_p.trackingUrl && /^https?:\\/\\//i.test(_p.trackingUrl))"), 'dispute card gates on http(s)');
    assert(html.includes('else if(_p.trackingUrl) _dpLine+="'), 'dispute card falls back to plain text');
    assert(html.includes("if(o.deliveryProof && o.deliveryProof.trackingUrl && /^https?:\\/\\//i.test(o.deliveryProof.trackingUrl))"), 'order extras gates on http(s)');
    assert(html.includes('else if(o.deliveryProof && o.deliveryProof.trackingUrl) h += "<p>"+esc(o.deliveryProof.trackingUrl)+"</p>";'), 'order extras falls back to plain text');
    eq((html.match(/esc\(_p\.trackingUrl\)/g) || []).length, 2, 'dispute-card tracking renders twice: gated href + plain-text fallback');
    eq((html.match(/esc\(o\.deliveryProof\.trackingUrl\)/g) || []).length, 2, 'order-extras tracking renders twice: gated href + plain-text fallback');
    assert(html.indexOf('if(_p.trackingUrl) _dpLine+=" · <a') === -1, 'the old ungated dispute-card line is gone');
    assert(html.indexOf('if(o.deliveryProof && o.deliveryProof.trackingUrl) h += "<p><a') === -1, 'the old ungated order-extras line is gone');
  });

  await test('(a7) L-3: Gemini key in the header, never in the URL', () => {
    assert(aiJs.includes("'x-goog-api-key': AI_API_KEY"), 'key travels in the x-goog-api-key header');
    assert(aiJs.includes('return fetch(url, {'), 'fetch takes the bare URL (no ?key= appended)');
    assert(aiJs.indexOf("'?key='") === -1 && aiJs.indexOf('?key=') === -1, 'no ?key= construction left in _ai.js');
    assert(aiJs.includes("replace(/key=[^&\\s]*/g, 'key=[redacted]')"), 'the error redaction is kept intact');
    // No other api file builds a ?key= URL.
    const apiFiles = [];
    (function walk(dir) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.js')) apiFiles.push(p);
      }
    })(path.join(SITE, 'api'));
    for (const f of apiFiles) {
      const src = fs.readFileSync(f, 'utf-8');
      assert(src.indexOf('?key=') === -1, 'no ?key= in ' + path.relative(SITE, f));
    }
  });
}

// ---------------------------------------------------------------------------
// Section B — live API (needs Postgres)
// ---------------------------------------------------------------------------
async function runApiSection() {
  section('B — live API');
  const TEST_URL = process.env.TEST_DATABASE_URL;
  if (!TEST_URL) { console.log('SKIP  API section: TEST_DATABASE_URL is not set (see header).'); skipped++; return; }
  if (TEST_URL.indexOf('neon.tech') === -1 && !process.env.TEST_ALLOW_NON_NEON) {
    console.log('SKIP  API section: TEST_DATABASE_URL is not a Neon URL and TEST_ALLOW_NON_NEON is not set.'); skipped++; return;
  }
  let pg;
  try { pg = require('pg'); }
  catch (e) {
    try { pg = require(path.join(__dirname, 'harness-deps', 'node_modules', 'pg')); }
    catch (e2) { console.log('SKIP  API section: pg module not found (npm install pg).'); skipped++; return; }
  }
  const { Pool } = pg;
  const pool = new Pool({ connectionString: TEST_URL });
  process.env.DATABASE_URL = TEST_URL;
  process.env.PI_API_KEY = 'test-api-key-53';
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));
  process.env.AI_API_KEY = 'test-ai-key-53';
  process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret-53';

  // The real _db.js talks to Neon over HTTPS (fetch) — unusable against a
  // local Postgres. Same fakeDb pattern as PR #48: a pg-backed stand-in
  // installed in the require cache BEFORE the handlers are loaded.
  const realDb = require(path.join(SITE, 'api', 'payments', '_db.js'));
  const fakeDb = {
    query: async (text, params) => (await pool.query(text, params || [])).rows,
    queryOne: async (text, params) => {
      const r = await pool.query(text, params || []);
      return r.rows.length ? r.rows[0] : null;
    },
    withTx: async (fn) => {
      const client = await pool.connect();
      const tx = {
        query: async (text, params) => (await client.query(text, params || [])).rows,
        queryOne: async (text, params) => {
          const r = await client.query(text, params || []);
          return r.rows.length ? r.rows[0] : null;
        },
      };
      try { await client.query('BEGIN'); const out = await fn(tx); await client.query('COMMIT'); return out; }
      catch (e) { try { await client.query('ROLLBACK'); } catch (_) {} throw e; }
      finally { client.release(); }
    },
    transitionOrder: (dbArg, opts) => realDb.transitionOrder(dbArg, opts),
    transitionCode: realDb.transitionCode,
    canTransition: (dbArg, from, to) => realDb.canTransition(dbArg, from, to),
    network: () => realDb.network(),
    sellerTotalSalesDb: async (sellerUid) => {
      const r = await pool.query('SELECT seller_total_sales($1, $2) AS total', [sellerUid, realDb.network()]);
      return Number((r.rows[0] && r.rows[0].total) || 0);
    },
  };
  const dbPath = require.resolve(path.join(SITE, 'api', 'payments', '_db.js'));
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };

  const lib = require(path.join(SITE, 'api', 'payments', '_lib.js'));
  const listingsHandler = require(path.join(SITE, 'api', 'listings.js'));
  const ratingsHandler = require(path.join(SITE, 'api', 'ratings.js'));
  const aiMain = require(path.join(SITE, 'api', 'payments', '_ai.js'));
  const origPiGetMe = lib.piGetMe;
  const origIsVerifiedSeller = lib.isVerifiedSeller;
  const TOKENS = {
    'token-buyer': { uid: BUYER53, username: 'buyer53' },
    'token-seller': { uid: SELLER53, username: 'seller53' },
  };

  function fakeReq(o) {
    return { method: o.method, query: o.query || {}, body: o.body || {}, headers: Object.assign({}, o.headers || {}) };
  }
  function fakeRes() {
    const res = {
      statusCode: 200, headers: {}, body: null,
      setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
      getHeader(k) { return this.headers[String(k).toLowerCase()]; },
      status(c) { this.statusCode = c; return this; },
      json(o) { this.body = o; return this; },
      end(d) { this.body = d; return this; },
    };
    return res;
  }
  const postListing = (token, body) => fakeReq({ method: 'POST', headers: { authorization: 'Bearer ' + token }, body });
  const postRating = (token, body) => fakeReq({ method: 'POST', headers: { authorization: 'Bearer ' + token }, body });
  const VALID_UUID = 'b53b0000-0000-4000-8000-000000000099';

  await test('(b1) M-2 dispatcher: a throw inside listings handlePost resolves as structured 500, not an unhandled rejection', async () => {
    lib.piGetMe = async () => { throw new Error('pi_down_simulated'); };
    const res = fakeRes();
    let threw = null;
    try { await listingsHandler(postListing('token-buyer', { uuid: VALID_UUID }), res); }
    catch (e) { threw = e; }
    eq(threw, null, 'the dispatcher promise resolves (no unhandled rejection escapes)');
    eq(res.statusCode, 500, 'structured 500 status');
    eq(res.body && res.body.error, 'server_error', 'structured server_error body');
    lib.piGetMe = async (token) => TOKENS[token] || null;
  });

  await test('(b2) M-2 dispatcher: a throw inside ratings handlePost resolves as structured 500', async () => {
    lib.piGetMe = async () => { throw new Error('pi_down_simulated'); };
    const res = fakeRes();
    let threw = null;
    try { await ratingsHandler(postRating('token-buyer', { orderId: VALID_UUID, stars: 5 }), res); }
    catch (e) { threw = e; }
    eq(threw, null, 'the dispatcher promise resolves (no unhandled rejection escapes)');
    eq(res.statusCode, 500, 'structured 500 status');
    eq(res.body && res.body.error, 'server_error', 'structured server_error body');
    lib.piGetMe = async (token) => TOKENS[token] || null;
  });

  await test('(b3) M-2 pre-try wrap: a throw deep in the listings pre-section (cap check) resolves as structured 500', async () => {
    lib.piGetMe = async (token) => TOKENS[token] || null;
    lib.isVerifiedSeller = async () => { throw new Error('db_down_simulated'); };
    // A body that passes every validation gate and reaches the cap check.
    const body = {
      uuid: VALID_UUID, title: 'PR53 Test Item', pricePi: 10, condition: 'used',
      photos: ['data:image/jpeg;base64,AAAA'], videoUrl: 'data:video/mp4;base64,AAAA',
      sellerUid: BUYER53, description: 'a test item', defects: 'none', grade: 'good', category: 'electronics',
    };
    const res = fakeRes();
    let threw = null;
    try { await listingsHandler(postListing('token-buyer', body), res); }
    catch (e) { threw = e; }
    eq(threw, null, 'no unhandled rejection escapes the pre-try section');
    eq(res.statusCode, 500, 'structured 500 status');
    eq(res.body && res.body.error, 'server_error', 'structured server_error body');
    lib.isVerifiedSeller = origIsVerifiedSeller;
  });

  await test('(b4) L-3 live: _callGemini sends the key in the header, never in the URL', async () => {
    const seen = [];
    const realFetch = global.fetch;
    global.fetch = async (url, opts) => {
      seen.push({ url: String(url), headers: (opts && opts.headers) || {} });
      const text = JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
      return { ok: true, status: 200, json: async () => JSON.parse(text), text: async () => text };
    };
    try {
      const out = await aiMain._callGemini({ parts: [{ text: 'hello' }], systemText: 'test' });
      eq(out.text, 'ok', 'the stubbed Gemini call still returns text');
      eq(seen.length, 1, 'exactly one provider call');
      assert(seen[0].url.indexOf('key=') === -1, 'no key= fragment anywhere in the URL: ' + seen[0].url);
      assert(seen[0].url.indexOf('generativelanguage.googleapis.com') >= 0, 'the URL still targets Google');
      eq(seen[0].headers['x-goog-api-key'], 'test-ai-key-53', 'the key travels in the x-goog-api-key header');
    } finally {
      global.fetch = realFetch;
    }
  });

  await test('(b5) regression: the awaited GET paths still work (listings feed 200, ratings orderState 404)', async () => {
    lib.piGetMe = async (token) => TOKENS[token] || null;
    const res1 = fakeRes();
    await listingsHandler(fakeReq({ method: 'GET', query: {} }), res1);
    eq(res1.statusCode, 200, 'listings feed still 200');
    assert(res1.body && res1.body.ok === true, 'listings feed body is ok');
    const res2 = fakeRes();
    await ratingsHandler(fakeReq({ method: 'GET', query: { orderId: VALID_UUID }, headers: { authorization: 'Bearer token-buyer' } }), res2);
    eq(res2.statusCode, 404, 'ratings orderState still 404 for an unknown order');
    eq(res2.body && res2.body.error, 'order_not_found', 'ratings orderState error is order_not_found');
  });

  await test('(b6) M-2 wrap: a valid publish still answers 200 with review_status pending', async () => {
    // The first M-2 wrap (two separate try blocks) broke the success path:
    // me/uuid/photos were block-scoped inside the new try, so the withTx
    // block threw 'me is not defined'. PR #43 (b2) caught it. This pins
    // the success path in the pr53 suite itself.
    lib.piGetMe = async (token) => TOKENS[token] || null;
    lib.isVerifiedSeller = async () => true;
    const lid = 'b53b0000-0000-4000-8000-000000000006';
    const body = {
      uuid: lid, title: 'PR53 Publish Item', pricePi: 10, condition: 'used',
      photos: ['data:image/jpeg;base64,AAAA'], videoUrl: 'data:video/mp4;base64,AAAA', hasVideo: true,
      sellerUid: BUYER53, description: 'a test item', defects: 'none', grade: 'good', category: 'electronics',
    };
    const res = fakeRes();
    let threw = null;
    try { await listingsHandler(postListing('token-buyer', body), res); }
    catch (e) { threw = e; }
    eq(threw, null, 'no unhandled rejection escapes the publish');
    eq(res.statusCode, 200, 'publish answers 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
    eq(res.body && res.body.reviewStatus, 'pending', 'publish response says pending');
    const row = await pool.query('SELECT review_status FROM listings WHERE id = $1', [lid]);
    eq(row.rows.length, 1, 'row stored');
    eq(row.rows[0] && row.rows[0].review_status, 'pending', 'row stored pending');
    // Cleanup in ONE explicit transaction: deleting the media rows alone
    // would fire trg_listing_media_sync, which UPDATEs the still-'active'
    // listing to photo_count 0 / has_video false, and the deferred media
    // gate then raises at that COMMIT. Deleting media + listing in one
    // transaction leaves no row for the gate to reject at commit time.
    // (pg prepared statements reject multi-command strings, so BEGIN/COMMIT
    // explicitly instead of batching the two DELETEs in one query.)
    const cleanup = await pool.connect();
    try {
      await cleanup.query('BEGIN');
      await cleanup.query('DELETE FROM listing_media WHERE listing_id = $1', [lid]);
      await cleanup.query('DELETE FROM listings WHERE id = $1', [lid]);
      await cleanup.query('COMMIT');
    } catch (e) { try { await cleanup.query('ROLLBACK'); } catch (_) {} throw e; }
    finally { cleanup.release(); }
    lib.isVerifiedSeller = origIsVerifiedSeller;
  });

  lib.piGetMe = origPiGetMe;
  await pool.end();
}

// ---------------------------------------------------------------------------
// Section C — frontend (jsdom): L-1, L-2, 923 keys (PR #56 added 4 consent keys + 7 PR #57 health keys + 1 PR #59 demo key)
// ---------------------------------------------------------------------------
async function runFrontendSection() {
  section('C — frontend (jsdom)');
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(__dirname + '/harness-deps/node_modules/jsdom').JSDOM; }
    catch (e2) {
      try { JSDOM = require('/tmp/harness/node_modules/jsdom').JSDOM; }
      catch (e3) { console.log('SKIP  Frontend section: jsdom not found.'); skipped++; return; }
    }
  }
  const fakeFetch = async (url, opts) => {
    return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => ('{}') };
  };
  const dom = new JSDOM(html, {
    url: 'https://jiro-site-eta.vercel.app/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
      window.Pi = { init: async () => ({}), authenticate: async () => { throw new Error('no Pi in test'); }, createPayment: () => { throw new Error('no Pi in test'); } };
      window.fetch = fakeFetch;
      window.Element.prototype.scrollIntoView = () => {};
      if (window.navigator && !window.navigator.geolocation) {
        Object.defineProperty(window.navigator, 'geolocation', { value: { getCurrentPosition: (okCb) => okCb({ coords: { latitude: 30, longitude: 31 } }) }, configurable: true });
      }
    },
  });
  const w = dom.window;
  w.scrollTo = () => {};
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 8; i++) await tick(15); };
  w.lang = 'en';
  w.profile = { name: 'Buyer One', piUsername: 'buyer1', piUid: BUYER53, role: 'buyer', interests: ['electronics'] };
  w.piAuth = { uid: BUYER53, username: 'buyer1', sdk: true, savedAt: Date.now() };
  w.piAccessToken = 'token-buyer';
  w.listings = [];
  w.orders = [];
  w.disputes = [];
  await flush();

  await test('(c1) window.STRINGS is 937 keys/language (PR #56 added 4 consent keys + 7 PR #57 health keys + 1 PR #59 demo key + 1 PR #60 welcome-back key + 1 PR #61 A2U key + 5 PR #64 verification keys + 7 later keys (2 PR #66 + 4 midpoint + 1 xNoReviews audit))', async () => {
    for (const lang of LANGS) eq(Object.keys(w.STRINGS[lang] || {}).length, 937, 'key count in ' + lang);
    await tick(10);
  });

  await test('(c2) L-1 live: a quote in hourlyRate cannot break out of the value attribute', async () => {
    const evil = '1" onmouseover="alert(1)';
    w.staffMembers.push({ id: 99, name: 'Evil Rate', username: 'evil.rate', job: 'jobAdmin', hourlyRate: evil, perms: {} });
    w.staffOpenId = 99; // the rate input only renders when the staff row is open
    const out = w.admStaffHTML();
    assert(out.indexOf('value="1" onmouseover=') === -1, 'no raw quote breakout in the value attribute');
    assert(out.indexOf('value="1&quot; onmouseover=&quot;alert(1)"') >= 0, 'the rate is escaped as &quot; inside the value attribute');
    w.staffMembers.pop();
    w.staffOpenId = null;
  });

  function mkOrderWithProof(trackingUrl) {
    return {
      id: 601, listingId: 501, listingTitle: 'PR53 Test Item', status: 'shipped',
      deliveryProof: { carrier: 'TestCarrier', trackingNo: 'TRK123', trackingUrl },
    };
  }
  function mkDispute(orderId) {
    return { id: 'd53', orderId, listingTitle: 'PR53 Test Item', status: 'open', deadlineAt: Date.now() + 3600 * 1000 };
  }

  await test('(c3) L-2 live: a javascript: tracking URL renders as plain text in the dispute card, https still links', async () => {
    w.orders = [mkOrderWithProof('javascript:alert(1)')];
    const bad = w.disputeCardHTML(mkDispute(601));
    assert(bad.indexOf('href="javascript:') === -1, 'no javascript: href in the dispute card');
    assert(bad.indexOf('xTrackShipment') === -1, 'no tracking anchor at all for a javascript: URL');
    assert(bad.indexOf('javascript:alert(1)') >= 0, 'the tracking value still renders as plain text');
    w.orders = [mkOrderWithProof('https://track.example.com/TRK123')];
    const good = w.disputeCardHTML(mkDispute(601));
    assert(good.indexOf('href="https://track.example.com/TRK123"') >= 0, 'an https URL still renders as a link');
  });

  await test('(c4) L-2 live: a javascript: tracking URL renders as plain text in order extras, https still links', async () => {
    w.listings = [{ id: 501, title: 'PR53 Test Item' }];
    const bad = w.orderExtrasLine(mkOrderWithProof('javascript:alert(1)'));
    assert(bad.indexOf('href="javascript:') === -1, 'no javascript: href in order extras');
    assert(bad.indexOf('<a') === -1, 'no anchor at all for a javascript: URL in order extras');
    assert(bad.indexOf('javascript:alert(1)') >= 0, 'the tracking value still renders as plain text');
    const good = w.orderExtrasLine(mkOrderWithProof('https://track.example.com/TRK123'));
    assert(good.indexOf('href="https://track.example.com/TRK123"') >= 0, 'an https URL still renders as a link');
  });

  await test('(c5) L-2 live: a quote inside an https tracking URL is escaped inside the href', async () => {
    w.listings = [{ id: 501, title: 'PR53 Test Item' }];
    const out = w.orderExtrasLine(mkOrderWithProof('https://x.example.com/?a="b'));
    assert(out.indexOf('href="https://x.example.com/?a="b"') === -1, 'no raw quote breakout inside the href');
    assert(out.indexOf('&quot;') >= 0, 'the quote is escaped as &quot;');
    assert(out.indexOf('href="https://x.example.com/?a=&quot;b"') >= 0, 'the full https href survives, escaped');
  });
}

(async () => {
  await runSourceSection();
  await runApiSection();
  await runFrontendSection();
  summary();
})();
