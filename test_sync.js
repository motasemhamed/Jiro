// Jiro — Phase 2 catalog + order sync verification harness.
// Run: TEST_DATABASE_URL=postgres://jiro_test:<pw>@localhost:5432/jiro_ratings_test TEST_ALLOW_NON_NEON=1 node test_sync.js
//   (from workspace/your_files/jiro-payment-deploy; the throwaway local
//   password lives in /tmp/jiro-test-pw, mode 600.)
//
// What it proves:
//  A. API (real handlers + real Postgres):
//     - POST /api/listings publishes a full listing as its seller (content
//       + media), display price recomputed server-side (100 -> 102)
//     - GET /api/listings (public, no token) shows it with its FIRST photo
//       only, plus a priceSig that VERIFIES the way approve.js checks it
//       (lib.verifyPriceSig with the same key/kind/price/uid)
//     - GET /api/listings?id= returns the one listing with ALL its media
//     - demo listings appear in the feed (isDemo, after real rows); legacy stubs never appear
//     - non-seller publish refused (403), second seller cannot overwrite
//       the first seller's listing (403), bad uuid / bad price -> 400
//     - re-publish by the same seller updates content and replaces media
//       wholesale
//     - GET /api/orders shows the seller their incoming order and the
//       buyer the same order (amounts, listing title, usernames); a
//       stranger sees none; no token -> 401; it moves no money
//     - driving the order through the real ship/deliver endpoint, GET
//       shows shipped + tracking, then delivered + deliveredAt, to the buyer
//     - admin list-users shows users who authenticated (seller via publish,
//       buyer via orders GET — any authenticated caller counts), most
//       recent first; non-admin -> 403
//  B. Frontend (real index.html booted in jsdom, fetch mocked, TWO boots
//     sharing one fake server = two phones):
//     - publish posts the full listing (photos as plain data-URL strings);
//       a demo listing is never posted
//     - one-tap sync publishes pre-existing local listings WITH a video,
//       and skips demos AND video-less listings (F11: a re-publish is a
//       publish — a video-less listing stays on the device until the
//       seller adds a video; the summary toast reports the skipped count)
//     - a second device (fresh boot, empty localStorage) fetching the feed
//       sees the listing with its photo, can open it (home grid + product
//       page), and the product page lazily fetches the full media (video)
//     - orders sync shows the seller their incoming order with the ship
//       button; shipping from the card flips it to shipped (deliver
//       button appears); delivering flips it to delivered
//     - orders sync shows the buyer the delivered status with the
//       confirm-receipt button
//     - admin users tab shows the server users
//
// API section guards (same as test_ratings.js/test_orders.js): runs ONLY
// with TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite creates
// only its own throwaway rows (fixed test UUIDs) and deletes them in `finally`.
//
// Fidelity note: the Neon serverless HTTP/WebSocket driver cannot talk to
// a local Postgres (verified: fetch failed / WS failed), so the API section
// swaps ONLY the driver: the real handlers run against a pg-backed fake of
// api/payments/_db.js with the identical query/queryOne/withTx shapes and
// the identical SQL, and lib.piGetMe is stubbed per test token. Everything
// else — handler code, SQL, state machine, signature math — is the real code.
//
// The frontend section needs jsdom: it tries require('jsdom'), then
// /tmp/harness/node_modules/jsdom, and SKIPS (never passes) when missing.
'use strict';

const fs = require('fs');
const SITE = __dirname + '/jiro-site'; // PR #59: was the stale jiro-payment-deploy copy (T4-03) — this file now tests the code it ships with
const HTML_PATH = SITE + '/index.html';

let passed = 0, failed = 0, skipped = 0;
const failures = [];
function ok(cond, label, extra) {
  if (cond) { passed++; console.log('PASS  ' + label); }
  else { failed++; failures.push(label); console.log('FAIL  ' + label + (extra !== undefined ? '  [' + JSON.stringify(extra) + ']' : '')); }
}
async function test(name, fn) {
  try { await fn(); ok(true, name); }
  catch (err) { ok(false, name, String((err && err.message) || err)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg || 'mismatch') + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); }

// ---------------------------------------------------------------------------
// Test identities (fixed valid UUIDs; nothing here is a real user)
// ---------------------------------------------------------------------------
const BUYER = '11111111-1111-4111-8111-111111111111';
const SELLER = '22222222-2222-4222-8222-222222222222';
const SELLER2 = '55555555-5555-4555-8555-555555555555';
const STRANGER = '33333333-3333-4333-8333-333333333333';
const ADMIN_UID = 'ffa50fa0-0cff-4e81-8914-d1a2bb8dc6d8';
const LISTING_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LISTING_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // demo row, seeded directly
const LISTING_STUB = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // legacy stub, seeded directly
const TOKENS = {
  'token-buyer': { uid: BUYER, username: 'buyer1' },
  'token-seller': { uid: SELLER, username: 'seller1' },
  'token-seller2': { uid: SELLER2, username: 'seller2' },
  'token-stranger': { uid: STRANGER, username: 'stranger1' },
  'token-admin': { uid: ADMIN_UID, username: 'motasemhamed' },
};
function oid(n) { return 'e0000000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'f0000000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
const NOW = Date.now();
const H = 3600 * 1000, D = 24 * H;
const iso = (ms) => new Date(ms).toISOString();
const PHOTO1 = 'data:image/jpeg;base64,PHOTOONE';
const PHOTO2 = 'data:image/jpeg;base64,PHOTOTWO';
const VIDEO1 = 'data:video/mp4;base64,VIDEOTEST';

// ---------------------------------------------------------------------------
// Section A — API tests against real Postgres
// ---------------------------------------------------------------------------
async function runApiSection() {
  const TEST_URL = process.env.TEST_DATABASE_URL;
  if (!TEST_URL) {
    console.log('SKIP  API section: TEST_DATABASE_URL is not set (see header).');
    skipped++;
    return;
  }
  if (TEST_URL.indexOf('neon.tech') === -1 && !process.env.TEST_ALLOW_NON_NEON) {
    console.log('SKIP  API section: TEST_DATABASE_URL is not a Neon URL and TEST_ALLOW_NON_NEON is not set.');
    skipped++;
    return;
  }
  let pg;
  try { pg = require('pg'); }
  catch (e) {
    try { pg = require(__dirname + '/harness-deps/node_modules/pg'); }
    catch (e2) { console.log('SKIP  API section: pg module not found (npm install pg).'); skipped++; return; }
  }
  const { Pool } = pg;
  const pool = new Pool({ connectionString: TEST_URL });
  process.env.DATABASE_URL = TEST_URL;
  process.env.PI_API_KEY = 'test-api-key-123';
process.env.PRICE_SIGN_SECRET = process.env.PRICE_SIGN_SECRET || 'test-price-sign-secret-sync'; // PR #55: the feed signs prices — without this it 500s

  // Fake _db.js with the identical shapes, backed by pg (see header note).
  const realDb = require(SITE + '/api/payments/_db.js');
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
    // NB: do NOT delegate to realDb.sellerTotalSalesDb — the real module's
    // queryOne uses the Neon fetch driver, which cannot reach a local
    // Postgres. The fake runs the same SQL function over its own pg pool.
    sellerTotalSalesDb: async (uid) => {
      const row = await fakeDb.queryOne('SELECT seller_total_sales($1, $2) AS total', [uid, realDb.network()]);
      return Number((row && row.total) || 0);
    },
    network: () => realDb.network(),
  };
  const dbPath = require.resolve(SITE + '/api/payments/_db.js');
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
  const lib = require(SITE + '/api/payments/_lib.js');
  lib.piGetMe = async (token) => TOKENS[token] || null;
  const listingsHandler = require(SITE + '/api/listings.js');
  const ordersHandler = require(SITE + '/api/orders.js');
  const adminHandler = require(SITE + '/api/payments/admin.js');

  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      // A fresh client IP per call: the 30/min per-IP limit is real.
      headers: Object.assign({ 'x-real-ip': '10.0.0.' + reqSeq }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
    };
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
  async function call(handler, o) {
    const req = fakeReq(o), res = fakeRes();
    await handler(req, res);
    return res;
  }
  const pub = (token, body) => call(listingsHandler, { method: 'POST', token, body });
  const feed = (token) => call(listingsHandler, { method: 'GET', token });
  const one = (id) => call(listingsHandler, { method: 'GET', query: { id } });
  const getOrders = (token) => call(ordersHandler, { method: 'GET', token });
  const orderPost = (token, body) => call(ordersHandler, { method: 'POST', token, body });
  const listUsers = (token) => call(adminHandler, { method: 'POST', token, body: { action: 'list-users' } });
  function listingBody(over) {
    return Object.assign({
      uuid: LISTING_A, title: 'Test Camera', description: 'A test camera',
      category: 'electronics', subcategory: 'cameras', brand: 'Canon',
      condition: 'used', pricePi: 100, defects: 'Scratch', grade: 'good',
      hasVideo: true, hasDiagnostic: false, country: 'Egypt', city: 'Cairo',
      sellerUid: SELLER, photos: [PHOTO1, PHOTO2], videoUrl: VIDEO1, diagnosticUrl: null,
    }, over || {});
  }

  // ---- seed ---------------------------------------------------------------
  async function seed() {
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER, 'buyer1', 'Buyer One', false, SELLER, 'seller1', 'Seller One', true, SELLER2, 'seller2', 'Seller Two', false, ADMIN_UID, 'motasemhamed', 'Admin', false]);
    await pool.query("INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network, status, review_status, is_demo, legacy_stub, photo_count, has_video) VALUES ($1,$2,'Demo Camera',50,52.5,'testnet','active','approved',TRUE,FALSE,1,TRUE) ON CONFLICT (id) DO NOTHING",
      [LISTING_B, SELLER]);
    await pool.query("INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network, status, is_demo, legacy_stub, photo_count) VALUES ($1,$2,'',100,102,'testnet','removed',FALSE,TRUE,0) ON CONFLICT (id) DO NOTHING",
      [LISTING_STUB, SELLER]);
  }
  async function cleanup() {
    // One transaction: the deferred F11 media gate evaluates at COMMIT, so
    // the media rows and their listing must disappear in the same tx —
    // deleting the media first would flip has_video off on the still-active
    // listing and trip the gate.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [[orow(1)]]);
      await client.query('DELETE FROM payouts WHERE order_id = ANY($1)', [[orow(1)]]);
      await client.query('DELETE FROM order_events WHERE order_id = ANY($1)', [[orow(1)]]);
      await client.query('DELETE FROM orders WHERE id = ANY($1)', [[orow(1)]]);
      await client.query('DELETE FROM listing_media WHERE listing_id = ANY($1)', [[LISTING_A, LISTING_B, LISTING_STUB]]);
      await client.query('DELETE FROM listings WHERE id = ANY($1)', [[LISTING_A, LISTING_B, LISTING_STUB]]);
      await client.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER, SELLER, SELLER2, STRANGER, ADMIN_UID]]);
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally { client.release(); }
  }

  try {
    await cleanup();
    await seed();

    await test('API: publish a listing as the seller (full content + media)', async () => {
      const r = await pub('token-seller', listingBody());
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      eq(r.body.id, LISTING_A, 'id'); eq(r.body.status, 'active', 'status');
      eq(r.body.photoCount, 2, 'photoCount');
    });
    await test('API: admin approves the published listing (PR #43 review gate — the feed serves approved rows only)', async () => {
      const r = await call(listingsHandler, { method: 'POST', token: 'token-admin', body: { action: 'review-approve', uuid: LISTING_A } });
      eq(r.statusCode, 200, 'status, got ' + r.statusCode + ' ' + JSON.stringify(r.body));
      eq(r.body.reviewStatus, 'approved', 'reviewStatus');
    });
    await test('API: feed (public, no token) shows it with first photo + verifiable priceSig; demo row IS in the feed (isDemo), no stub', async () => {
      const r = await feed(null);
      eq(r.statusCode, 200, 'status');
      const row = r.body.listings.filter((x) => x.id === LISTING_A)[0];
      assert(row, 'listing A in feed');
      eq(row.title, 'Test Camera', 'title');
      eq(row.pricePi, 100, 'pricePi'); eq(row.displayPricePi, 102, 'displayPricePi');
      eq(row.sellerName, 'seller1', 'sellerName');
      eq(row.photo, PHOTO1, 'first photo only');
      assert(typeof row.priceSig === 'string' && row.priceSig.length > 0, 'priceSig present');
      assert(lib.verifyPriceSig('test-api-key-123', 'listing', LISTING_A, 102, SELLER, row.priceSig), 'priceSig verifies like approve.js');
      const demoRow = r.body.listings.filter((x) => x.id === LISTING_B)[0];
      assert(demoRow, 'demo listing IS in feed (PR #59)');
      eq(demoRow.isDemo, true, 'demo row carries isDemo');
      eq(demoRow.title, 'Demo Camera', 'demo title');
      assert(r.body.listings.findIndex((x) => x.id === LISTING_A) < r.body.listings.findIndex((x) => x.id === LISTING_B), 'real listing sorts before the demo row');
      assert(!r.body.listings.some((x) => x.id === LISTING_STUB), 'legacy stub never in feed');
    });
    await test('API: GET ?id= returns one listing with ALL its media', async () => {
      const r = await one(LISTING_A);
      eq(r.statusCode, 200, 'status');
      eq(r.body.listing.id, LISTING_A, 'id');
      eq(r.body.listing.media.length, 3, 'media rows');
      eq(r.body.listing.media.filter((m) => m.kind === 'photo').length, 2, 'photos');
      eq(r.body.listing.media.filter((m) => m.kind === 'video').length, 1, 'video');
      assert(r.body.listing.media.some((m) => m.ref === VIDEO1), 'video ref present');
    });
    await test('API: GET ?id= unknown uuid -> 404', async () => {
      const r = await one('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
      eq(r.statusCode, 404, 'status'); eq(r.body.error, 'listing_not_found', 'code');
    });
    await test('API: publish as a non-seller is refused (403 not_a_party)', async () => {
      const r = await pub('token-stranger', listingBody());
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'not_a_party', 'code');
    });
    await test('API: publish with a mismatched sellerUid is refused (403)', async () => {
      const r = await pub('token-seller', listingBody({ sellerUid: STRANGER }));
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'not_a_party', 'code');
    });
    await test('API: a second seller cannot overwrite the first seller\'s listing (403)', async () => {
      const r = await pub('token-seller2', listingBody({ sellerUid: SELLER2 }));
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'not_a_party', 'code');
    });
    await test('API: publish with a bad uuid is refused (400)', async () => {
      const r = await pub('token-seller', listingBody({ uuid: 'not-a-uuid' }));
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_listing_id', 'code');
    });
    await test('API: publish with price 0 is refused (400)', async () => {
      const r = await pub('token-seller', listingBody({ pricePi: 0 }));
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_listing', 'code');
    });
    await test('API: re-publish by the same seller updates content and replaces media wholesale', async () => {
      // The F11 media gate requires an active listing to keep a video: the
      // re-publish keeps the video and swaps the photos.
      const r = await pub('token-seller', listingBody({ title: 'Test Camera Pro', photos: [PHOTO2], videoUrl: VIDEO1 }));
      eq(r.statusCode, 200, 'status'); eq(r.body.photoCount, 1, 'photoCount');
      const g = await one(LISTING_A);
      eq(g.body.listing.title, 'Test Camera Pro', 'title updated');
      eq(g.body.listing.media.length, 2, 'media replaced wholesale (1 photo + video)');
      assert(g.body.listing.media.some((m) => m.kind === 'photo' && m.ref === PHOTO2), 'only the new photo remains');
      assert(g.body.listing.media.some((m) => m.kind === 'video' && m.ref === VIDEO1), 'video kept');
      assert(!g.body.listing.media.some((m) => m.ref === PHOTO1), 'old photo gone');
    });

    // The order row needs the listing to exist first.
    await pool.query(
      'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING',
      [orow(1), oid(1), BUYER, SELLER, LISTING_A, 'escrow_paid', 'testnet', 'pay-sync-1', 102.6, 98]);

    await test('API: GET /api/orders shows the seller their incoming order', async () => {
      const r = await getOrders('token-seller');
      eq(r.statusCode, 200, 'status');
      eq(r.body.orders.length, 1, 'one order');
      const o = r.body.orders[0];
      eq(o.serverOrderId, oid(1), 'serverOrderId'); eq(o.status, 'escrow_paid', 'status');
      eq(o.amountTotal, 102.6, 'total'); eq(o.amountSeller, 98, 'seller share');
      eq(o.listingTitle, 'Test Camera Pro', 'listing title');
      eq(o.buyerUid, BUYER, 'buyerUid'); eq(o.buyerName, 'buyer1', 'buyerName');
      eq(o.sellerUid, SELLER, 'sellerUid');
    });
    await test('API: GET /api/orders shows the buyer the same order', async () => {
      const r = await getOrders('token-buyer');
      eq(r.statusCode, 200, 'status');
      eq(r.body.orders.length, 1, 'one order');
      eq(r.body.orders[0].serverOrderId, oid(1), 'serverOrderId');
    });
    await test('API: GET /api/orders hides other people\'s orders (stranger sees none)', async () => {
      const r = await getOrders('token-stranger');
      eq(r.statusCode, 200, 'status');
      eq(r.body.orders.length, 0, 'no orders');
    });
    await test('API: GET /api/orders without a token is refused (401)', async () => {
      const r = await getOrders(null);
      eq(r.statusCode, 401, 'status');
    });
    await test('API: ship via the real endpoint, then GET shows shipped + tracking to the buyer', async () => {
      const r = await orderPost('token-seller', { action: 'ship', orderId: oid(1), carrier: 'Aramex', trackingNumber: 'TRK-9' });
      eq(r.statusCode, 200, 'status'); eq(r.body.status, 'shipped', 'status');
      const g = await getOrders('token-buyer');
      eq(g.body.orders[0].status, 'shipped', 'buyer sees shipped');
      eq(g.body.orders[0].trackingCarrier, 'Aramex', 'carrier');
      eq(g.body.orders[0].trackingNumber, 'TRK-9', 'tracking');
    });
    await test('API: deliver via the real endpoint, then GET shows delivered + deliveredAt to the buyer', async () => {
      const r = await orderPost('token-seller', { action: 'deliver', orderId: oid(1) });
      eq(r.statusCode, 200, 'status'); eq(r.body.status, 'delivered', 'status');
      assert(r.body.deliveredAt, 'deliveredAt returned'); assert(r.body.releaseAt, 'releaseAt returned');
      const g = await getOrders('token-buyer');
      eq(g.body.orders[0].status, 'delivered', 'buyer sees delivered');
      assert(g.body.orders[0].deliveredAt, 'deliveredAt in GET');
      assert(g.body.orders[0].releaseAt, 'releaseAt in GET');
    });
    await test('API: admin list-users shows users who authenticated, most recent first', async () => {
      const r = await listUsers('token-admin');
      eq(r.statusCode, 200, 'status');
      const uids = r.body.users.map((u) => u.uid);
      eq(uids[0], BUYER, 'most recently seen first (buyer fetched orders last)');
      assert(uids.indexOf(SELLER) >= 0, 'seller listed (published a listing)');
      assert(uids.indexOf(STRANGER) >= 0, 'stranger listed too — any authenticated caller counts (their orders GET upserted them)');
      const s = r.body.users.filter((u) => u.uid === SELLER)[0];
      eq(s.username, 'seller1', 'username'); assert(s.lastSeenAt, 'lastSeenAt present');
    });
    await test('API: list-users as a non-admin is refused (403)', async () => {
      const r = await listUsers('token-seller');
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'admin_only', 'code');
    });
    await test('API: list-users without a token is refused (401)', async () => {
      const r = await listUsers(null);
      eq(r.statusCode, 401, 'status');
    });
  } finally {
    await cleanup();
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// Section B — frontend tests (real index.html in jsdom, fetch mocked)
// ---------------------------------------------------------------------------
async function runFrontendSection() {
  let JSDOM;
  try { ({ JSDOM } = require('jsdom')); }
  catch (e) {
    try { ({ JSDOM } = require(__dirname + '/harness-deps/node_modules/jsdom')); }
    catch (e2) { console.log('SKIP  frontend section: jsdom not found (npm install jsdom).'); skipped++; return; }
  }
  const html = fs.readFileSync(HTML_PATH, 'utf-8');

  // Fake Phase 2 server, shared by both "phones".
  const server = {
    listings: {},
    orders: [],
    users: [
      { uid: SELLER, username: 'seller1', lastSeenAt: iso(NOW - H) },
      { uid: BUYER, username: 'buyer1', lastSeenAt: iso(NOW - 2 * H) },
    ],
  };
  const fake = { calls: [] };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    const auth = (opts && opts.headers && opts.headers.Authorization) || '';
    const token = auth.replace(/^Bearer\s+/i, '');
    const me = TOKENS[token] || null;
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    fake.calls.push({ method, path: u.pathname + u.search, token, body });
    const ok = (obj) => Promise.resolve({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
    const err = (status, code) => Promise.resolve({ ok: false, status, json: async () => ({ ok: false, code }), text: async () => JSON.stringify({ ok: false, code }) });
    if (u.pathname === '/api/listings' && method === 'GET' && u.searchParams.get('id')) {
      const row = server.listings[u.searchParams.get('id')];
      if (!row) return err(404, 'listing_not_found');
      return ok({ ok: true, listing: Object.assign({}, row, { media: row.media }) });
    }
    if (u.pathname === '/api/listings' && method === 'GET') {
      const rows = Object.keys(server.listings).map((k) => server.listings[k])
        .filter((r) => r.status === 'active')
        .sort((a, b) => ((a.demo ? 1 : 0) - (b.demo ? 1 : 0)) || ((b.createdAtMs || 0) - (a.createdAtMs || 0)))
        .map((r) => ({
          id: r.uuid, title: r.title, description: r.description, category: r.category,
          subcategory: r.subcategory || null, brand: r.brand || null, condition: r.condition || 'used',
          pricePi: r.pricePi, displayPricePi: Math.round(r.pricePi * 1.02 * 100) / 100,
          defects: r.defects || '', grade: r.grade || 'good', hasVideo: !!r.hasVideo,
          hasDiagnostic: !!r.hasDiagnostic,
          photoCount: (r.media || []).filter((m) => m.kind === 'photo').length,
          country: r.country || null, city: r.city || null, status: r.status,
          sellerUid: r.sellerUid, sellerName: r.sellerName, isDemo: !!r.demo,
          createdAt: new Date(r.createdAtMs).toISOString(), priceSig: 'sig-' + r.uuid,
          photo: ((r.media || []).filter((m) => m.kind === 'photo')[0] || {}).ref || null,
        }));
      return ok({ ok: true, listings: rows });
    }
    if (u.pathname === '/api/listings' && method === 'POST') {
      if (!me) return err(401, 'invalid_access_token');
      if (!body || body.sellerUid !== me.uid) return err(403, 'not_a_party');
      if (!Array.isArray(body.photos) || body.photos.some((p) => typeof p !== 'string')) return err(400, 'bad_photo');
      const media = [];
      (body.photos || []).forEach((p) => media.push({ kind: 'photo', ref: p }));
      if (body.videoUrl) media.push({ kind: 'video', ref: body.videoUrl });
      if (body.diagnosticUrl) media.push({ kind: 'diagnostic', ref: body.diagnosticUrl });
      const prev = server.listings[body.uuid];
      server.listings[body.uuid] = {
        uuid: body.uuid, title: body.title, description: body.description || '',
        category: body.category || '', subcategory: body.subcategory || null,
        brand: body.brand || null, condition: body.condition || 'used',
        pricePi: body.pricePi, defects: body.defects || '', grade: body.grade || 'good',
        hasVideo: !!body.hasVideo, hasDiagnostic: !!body.hasDiagnostic,
        country: body.country || '', city: body.city || '',
        status: prev && prev.status === 'sold' ? 'sold' : 'active',
        sellerUid: me.uid, sellerName: me.username,
        createdAtMs: prev ? prev.createdAtMs : Date.now(), media,
      };
      return ok({ ok: true, id: body.uuid, status: 'active', photoCount: (body.photos || []).length });
    }
    if (u.pathname === '/api/orders' && method === 'GET') {
      if (!me) return err(401, 'invalid_access_token');
      return ok({ ok: true, orders: server.orders.filter((o) => o.buyerUid === me.uid || o.sellerUid === me.uid) });
    }
    if (u.pathname === '/api/orders' && method === 'POST') {
      if (!me) return err(401, 'invalid_access_token');
      const o = server.orders.filter((x) => x.serverOrderId === body.orderId)[0];
      if (!o) return err(404, 'order_not_found');
      if (body.action === 'ship') {
        if (me.uid !== o.sellerUid) return err(403, 'not_a_party');
        if (o.status !== 'escrow_paid') return err(409, 'invalid_transition');
        o.status = 'shipped'; o.trackingCarrier = body.carrier; o.trackingNumber = body.trackingNumber;
        o.shippedAt = new Date().toISOString(); o.shipDeadlineAt = new Date(Date.now() + 14 * D).toISOString();
        return ok({ ok: true, status: 'shipped', shippedAt: o.shippedAt, shipDeadlineAt: o.shipDeadlineAt });
      }
      if (body.action === 'deliver') {
        if (me.uid !== o.sellerUid) return err(403, 'not_a_party');
        if (o.status !== 'shipped') return err(409, 'invalid_transition');
        o.status = 'delivered'; o.deliveredAt = new Date().toISOString(); o.releaseAt = new Date(Date.now() + 5 * D).toISOString();
        return ok({ ok: true, status: 'delivered', deliveredAt: o.deliveredAt, releaseAt: o.releaseAt });
      }
      return err(400, 'bad_order_request');
    }
    if (u.pathname === '/api/payments/admin' && method === 'POST' && body && body.action === 'list-users') {
      if (!me) return err(401, 'invalid_access_token');
      if (me.username !== 'motasemhamed') return err(403, 'admin_only');
      return ok({ ok: true, action: 'list-users', users: server.users });
    }
    if (u.pathname === '/api/payments/sign' && method === 'POST') {
      if (!me) return err(401, 'invalid_access_token');
      return ok({ ok: true, sig: 'sig-test-' + body.listingId, uid: me.uid });
    }
    return err(404, 'not_found');
  }

  function boot() {
    return new JSDOM(html, {
      url: 'https://jiro-site-eta.vercel.app/',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      beforeParse(window) {
        window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
        window.Pi = { init: async () => ({}), authenticate: async () => { throw new Error('no Pi in test'); }, createPayment: () => { throw new Error('no Pi in test'); } };
        window.fetch = fakeFetch;
        if (window.navigator && !window.navigator.geolocation) {
          Object.defineProperty(window.navigator, 'geolocation', { value: { getCurrentPosition: (okCb) => okCb({ coords: { latitude: 30, longitude: 31 } }) }, configurable: true });
        }
      },
    });
  }
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 8; i++) await tick(15); };
  const postsTo = (path, uuid) => fake.calls.filter((c) => c.method === 'POST' && c.path === path && (!uuid || (c.body && c.body.uuid === uuid)));

  // ---- Device A: the seller's phone ---------------------------------------
  const domA = boot();
  const winA = domA.window, docA = winA.document;
  winA.profile = { name: 'Seller One', piUsername: 'seller1', piUid: SELLER, role: 'seller', interests: ['electronics'] };
  winA.piAuth = { uid: SELLER, username: 'seller1' };
  winA.piAccessToken = 'token-seller';
  const LISTING_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const DEMO_UUID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  winA.listings = [
    { id: 1, uuid: LISTING_A, title: 'Test Camera', pricePi: 100, category: 'electronics', condition: 'used', sellerName: 'Seller One', sellerUid: SELLER, governorate: 'Cairo', city: 'Cairo', description: 'A test camera', defects: 'None', createdAt: NOW - D, imageUrl: PHOTO1, videoUrl: VIDEO1, hasVideo: true },
    { id: 2, uuid: LISTING_C, title: 'Old Lens', pricePi: 40, category: 'electronics', condition: 'used', sellerName: 'Seller One', sellerUid: SELLER, governorate: 'Cairo', city: 'Cairo', description: 'An old lens', defects: '', createdAt: NOW - 2 * D, imageUrl: PHOTO2, hasVideo: false },
    { id: 3, uuid: DEMO_UUID, demo: true, title: 'Demo Phone', pricePi: 10, category: 'phones', condition: 'used', sellerName: 'Demo', governorate: 'Cairo', city: 'Cairo', description: 'demo', createdAt: NOW - D, imageUrl: PHOTO1 },
  ];
  winA.orders = [];

  await test('UI: publish posts the full listing to the server (photos as plain strings)', async () => {
    const r = await winA.syncListingToServer(winA.listings[0]);
    assert(r === true, 'sync resolved true');
    const posts = postsTo('/api/listings', LISTING_A);
    eq(posts.length, 1, 'one POST for the listing');
    eq(posts[0].body.sellerUid, SELLER, 'sellerUid');
    eq(posts[0].body.pricePi, 100, 'pricePi');
    assert(Array.isArray(posts[0].body.photos), 'photos is an array');
    eq(typeof posts[0].body.photos[0], 'string', 'photo is a plain string, not {ref}');
    eq(posts[0].body.photos[0], PHOTO1, 'photo data URL');
    eq(posts[0].body.videoUrl, VIDEO1, 'videoUrl');
    assert(server.listings[LISTING_A], 'server holds the listing');
  });
  await test('UI: a demo listing is never posted', async () => {
    const r = await winA.syncListingToServer(winA.listings[2]);
    assert(r === false, 'sync resolved false for demo');
    eq(postsTo('/api/listings', DEMO_UUID).length, 0, 'no POST for the demo uuid');
  });
  await test('UI: one-tap sync publishes pre-existing local listings WITH video, skips demos and video-less listings (F11)', async () => {
    winA.syncMyListingsToServer(null);
    await flush();
    const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/listings');
    const uuids = posts.map((c) => c.body.uuid);
    assert(uuids.indexOf(LISTING_A) >= 0, 'listing A posted by one-tap sync');
    assert(uuids.indexOf(LISTING_C) < 0, 'video-less listing C NOT posted by one-tap sync (F11 re-publish gate)');
    assert(uuids.indexOf(DEMO_UUID) < 0, 'demo never posted by one-tap sync');
    const toastEl = winA.document.getElementById('toast');
    assert(toastEl && toastEl.textContent.indexOf('(1/2)') >= 0, 'summary toast reports 1 of 2 published, got: ' + (toastEl ? toastEl.textContent : ''));
  });

  // ---- Device B: the buyer's phone (fresh boot, empty localStorage) --------
  const domB = boot();
  const winB = domB.window, docB = winB.document;
  winB.profile = { name: 'Buyer One', piUsername: 'buyer1', piUid: BUYER, role: 'buyer', interests: ['electronics'] };
  winB.piAuth = { uid: BUYER, username: 'buyer1' };
  winB.piAccessToken = 'token-buyer';
  winB.listings = [];
  winB.orders = [];

  // PR #59: the server holds a seeded demo row (the client never posts
  // demos — they arrive from the server seed), so Device B must see it
  // in the merged feed with demo:true.
  server.listings[DEMO_UUID] = {
    uuid: DEMO_UUID, title: 'Demo Phone', description: 'demo', category: 'phones',
    condition: 'used', pricePi: 10, defects: '', grade: 'good', hasVideo: false,
    country: 'Egypt', city: 'Cairo', status: 'active', sellerUid: SELLER, sellerName: 'Seller One',
    createdAtMs: NOW - D, demo: true, media: [{ kind: 'photo', ref: PHOTO1 }],
  };

  await test('UI: second device fetching the feed sees the listing with its photo and can open it', async () => {
    await winB.fetchServerListings();
    await flush();
    // F11: only listing A (with video) synced — the video-less listing C
    // stayed on device A, so device B sees exactly one server listing.
    assert(winB.serverListings.length >= 1, 'server listings merged (got ' + winB.serverListings.length + ')');
    assert(!winB.serverListings.some((x) => x.uuid === LISTING_C), 'video-less listing C never reached the second device');
    const l = winB.listingById(LISTING_A);
    assert(l, 'listingById finds the server listing');
    eq(l.title, 'Test Camera', 'title');
    eq(l.imageUrl, PHOTO1, 'first photo on the row');
    assert(l.priceSig, 'priceSig carried on the row');
    assert(winB.listingHasPhoto(l), 'listingHasPhoto true — it may appear in the store');
    assert(winB.sortedListings().some((x) => x.uuid === LISTING_A), 'sortedListings includes it');
    assert(winB.serverListings.some((x) => x.demo), 'demo rows ARE in the merged feed (PR #59)');
    const demoMerged = winB.serverListings.filter((x) => x.demo)[0];
    eq(demoMerged.uuid, DEMO_UUID, 'the merged demo row is the seeded demo');
    assert(winB.serverListings.findIndex((x) => x.uuid === LISTING_A) < winB.serverListings.findIndex((x) => x.demo), 'real listing sorts before the demo row');
  });
  await test('UI: home grid renders the server listing', async () => {
    winB.view = { name: 'home' };
    winB.renderView();
    await flush();
    assert(docB.body.textContent.indexOf('Test Camera') >= 0, 'home grid shows the server listing title');
    assert(docB.body.textContent.indexOf('Old Lens') === -1, 'home grid does NOT show the video-less listing (never synced, F11)');
  });
  await test('UI: product page lazily fetches the full media (video) for a server listing', async () => {
    const negId = winB.listingById(LISTING_A).id;
    assert(negId < 0, 'server listing has a negative local id');
    winB.view = { name: 'product', id: negId };
    winB.renderView();
    await flush();
    eq(winB.listingById(LISTING_A).videoUrl, VIDEO1, 'videoUrl filled by the lazy full-media fetch');
    assert(docB.body.textContent.indexOf('Test Camera') >= 0, 'product page shows the server listing');
  });

  // ---- Orders: the shared order, seen from both phones ---------------------
  server.orders = [{
    serverOrderId: oid(1), status: 'escrow_paid', amountTotal: 102.6, amountSeller: 98,
    buyerFee: 2.6, shipping: 0, listingId: LISTING_A, listingTitle: 'Test Camera',
    buyerUid: BUYER, buyerName: 'buyer1', sellerUid: SELLER, sellerName: 'seller1',
    trackingCarrier: null, trackingNumber: null, deliveredAt: null, releaseAt: null,
    createdAt: iso(NOW - D), paymentId: 'pay-sync-1',
  }];

  await test('UI: orders sync shows the seller their incoming order (ship button)', async () => {
    await winA.fetchServerOrders();
    await flush();
    const o = winA.orders.filter((x) => x.serverOrderId === oid(1))[0];
    assert(o, 'seller sees the incoming order');
    eq(o.status, 'escrow_paid', 'status');
    eq(o.trackingStage, 0, 'trackingStage 0');
    winA.view = { name: 'orders' };
    winA.renderView();
    await flush();
    assert(docA.querySelector('[data-ship]'), 'ship button on the seller card');
  });
  await test('UI: seller ships from the card; the order flips to shipped (deliver button appears)', async () => {
    const o = winA.orders.filter((x) => x.serverOrderId === oid(1))[0];
    const car = docA.getElementById('dp-carrier-' + o.id);
    const trk = docA.getElementById('dp-tracking-' + o.id);
    assert(car && trk, 'carrier + tracking inputs on the card');
    car.value = 'Aramex'; trk.value = 'TRK-9';
    const btn = docA.querySelector('[data-ship]');
    btn.dispatchEvent(new winA.MouseEvent('click', { bubbles: true, cancelable: true }));
    await flush();
    const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'ship');
    eq(posts.length, 1, 'one ship POST');
    eq(posts[0].body.orderId, oid(1), 'ship orderId');
    eq(posts[0].body.carrier, 'Aramex', 'carrier'); eq(posts[0].body.trackingNumber, 'TRK-9', 'tracking');
    eq(o.status, 'shipped', 'local order shipped');
    eq(o.trackingStage, 1, 'trackingStage 1');
    eq(o.deliveryProof.trackingNo, 'TRK-9', 'deliveryProof recorded');
    assert(docA.querySelector('[data-deliver]'), 'deliver button appears after shipping');
  });
  await test('UI: seller marks delivered; the order flips to delivered', async () => {
    const o = winA.orders.filter((x) => x.serverOrderId === oid(1))[0];
    const btn = docA.querySelector('[data-deliver]');
    assert(btn, 'deliver button present');
    btn.dispatchEvent(new winA.MouseEvent('click', { bubbles: true, cancelable: true }));
    await flush();
    const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'deliver');
    eq(posts.length, 1, 'one deliver POST');
    eq(o.status, 'delivered', 'local order delivered');
    eq(o.trackingStage, 3, 'trackingStage 3');
    assert(o.deliveredAt, 'deliveredAt set');
  });
  await test('UI: orders sync shows the buyer the delivered status (confirm button)', async () => {
    await winB.fetchServerOrders();
    await flush();
    const o = winB.orders.filter((x) => x.serverOrderId === oid(1))[0];
    assert(o, 'buyer sees the order');
    eq(o.status, 'delivered', 'status delivered');
    eq(o.trackingStage, 3, 'trackingStage 3');
    assert(o.deliveredAt, 'deliveredAt set');
    assert(o.deliveryProof && o.deliveryProof.trackingNo === 'TRK-9', 'deliveryProof from server tracking');
    winB.view = { name: 'orders' };
    winB.renderView();
    await flush();
    assert(docB.querySelector('[data-confirm]'), 'confirm-receipt button on the buyer card');
  });

  await test('UI: admin users tab shows the server users', async () => {
    winA.profile = { name: 'Admin', piUsername: 'motasemhamed', piUid: ADMIN_UID, role: 'admin' };
    winA.piAuth = { uid: ADMIN_UID, username: 'motasemhamed' };
    winA.piAccessToken = 'token-admin';
    winA.adminTab = 'users';
    winA.view = { name: 'admin' };
    winA.renderView();
    await flush();
    const box = docA.getElementById('adm-server-users');
    assert(box, 'server-users section exists');
    assert(box.textContent.indexOf('seller1') >= 0, 'seller1 shown');
    assert(box.textContent.indexOf('buyer1') >= 0, 'buyer1 shown');
  });

  try { domA.window.close(); } catch (_) {}
  try { domB.window.close(); } catch (_) {}
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
(async () => {
  console.log('--- Section A: API (real handlers + real Postgres) ---');
  await runApiSection();
  console.log('--- Section B: frontend (real index.html in jsdom, two phones) ---');
  await runFrontendSection();
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) console.log('failures: ' + failures.join(' | '));
  process.exit(failed ? 1 : 0);
})();
