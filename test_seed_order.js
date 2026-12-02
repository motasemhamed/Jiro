// Jiro — Plan B test-order seed verification harness.
// Run: node test_seed_order.js  (from workspace/your_files/jiro-payment-deploy)
//
// What it proves (seed build, 2026-11-29):
//  A. API (real handlers + real Postgres):
//     - seed-test-order: no token -> 401; non-admin -> 403 admin_only;
//       admin on mainnet (APP_NETWORK=mainnet) -> 422 wrong_network;
//       admin on testnet -> 200 with the exact amounts (display 100,
//       buyer total 102.6, seller payout 98, shipping 0.6) and the
//       'test-seed:' payment id
//     - the seed writes, in one transaction: a TEST listing (status
//       'removed', is_demo, migrated_from 'test-seed', NO photo/video —
//       the media gate only fires for 'active' rows), an order in
//       escrow_paid (buyer = seller = the admin), one order_items line
//       (display 102), a payments row marked test (payload test:true,
//       txid NULL) and a 'paid' escrow event
//     - the seeded listing is excluded from the public feed (GET
//       /api/listings) and from GET /api/listings?id= (404)
//     - the seeded order appears in GET /api/orders for the owner with
//       paymentId 'test-seed:…' and the exact amounts
//     - the seeded order does NOT count toward seller_total_sales (the
//       200 Pi cap): total is 0 with only the test order, and exactly
//       the real order's 50 (not 145) once a real 50 Pi order exists
//     - POST /api/payments/mine never returns the test payment id (no
//       stub-order recovery for a test payment)
//     - lifecycle end to end on the seeded order: ship (carrier +
//       tracking required; ship_deadline_at = shipped_at + 14 days)
//       -> deliver (release_at = delivered_at + 5 days) -> confirm
//       receipt via POST /api/payments/release -> 200 with
//       payout.dryRun true, paymentId NULL, txid NULL; the order is
//       'released'; the payouts row is 'completed' with pi_payment_id
//       NULL, txid NULL, migrated_from 'test-seed' and result dryRun;
//       an escrow 'released' event of 98 exists; the ledger total for
//       the test orig payment is 0; NO Pi call happens (piGetPayment
//       is stubbed to throw — a call would fail the test); a replay
//       returns the same dry-run result
//     - a release of 99 (over the 98 seller share) -> 422
//       amount_exceeds_seller_share
//     - ratings: GET /api/ratings?orderId= answers canRate false with
//       reason 'test_order'; POST /api/ratings -> 422 test_order; the
//       public profile aggregates (deals + disputes) exclude test
//       orders entirely
//     - the 5-day cron never picks a test order up: selectDueOrders
//       returns a real delivered order whose window ended, but not a
//       test order in the same state
//     - dispute path on a seeded order: open-dispute (4 photos + video)
//       -> 200 dispute_open; an admin refund of the full 102.6 via
//       release.js -> dry run, order 'refunded', no Pi call
//     - extension path on a seeded order: ship -> extension-request
//       (3 days) -> buyer approval extends ship_deadline_at by
//       EXACTLY 3 days
//  B. Frontend (real index.html booted in jsdom, fetch mocked):
//     - i18n: 892 keys per language (830 + 26 AI + 5 seed + 5 location + 1 photo + 4 photos/video + 4 tracking link + 1 wait-attach + 4 product page + 4 sync + 2 Wave 2 dead-letter/resume + 1 Wave 3 price-changed + 4 Wave 5 keys + 1 PR #38 attach-failed key), identical
//       key sets in all 10 languages, the 5 new keys present everywhere
//     - the admin A2U tab shows the seed section (title + hint +
//       button); clicking the button posts {action:'seed-test-order'}
//       to /api/payments/admin and shows the created server order id;
//       a server failure shows the failure toast instead
//
// API section guards (same as test_uploads.js): runs ONLY with
// TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite applies
// plan-b/migrations/001-test-order-exclusions.sql to the throwaway DB
// first (proving the migration applies cleanly), creates only its own
// throwaway rows (fixed test UUIDs + 'test-seed:' ids) and deletes them
// in `finally`.
//
// Fidelity note (same as test_uploads.js): the Neon serverless
// HTTP/WebSocket driver cannot talk to a local Postgres, so the API
// section swaps ONLY the driver: the real handlers run against a
// pg-backed fake of api/payments/_db.js with the identical
// query/queryOne/withTx shapes and the identical SQL, and lib.piGetMe
// is stubbed per test token. transitionOrder / transitionCode /
// canTransition / network are the REAL _db.js functions, called with
// the fake client. payoutLedgerTotal / sellerTotalSalesDb are the real
// SQL functions, called through the pool. lib.piGetPayment is stubbed
// to THROW — any Pi call on a test path fails the test outright.
// The frontend section needs jsdom: it tries require('jsdom'), then
// /tmp/harness/node_modules/jsdom, and SKIPS (never passes) when missing.
'use strict';

const fs = require('fs');
const SITE = process.env.TEST_SITE || '/home/hatch/workspace/your_files/jiro-payment-deploy/jiro-site';
const DEPLOY = '/home/hatch/workspace/your_files/jiro-payment-deploy';
const HTML_PATH = SITE + '/index.html';
const MIGRATION_PATH = DEPLOY + '/plan-b/migrations/001-test-order-exclusions.sql';
const SCHEMA_PATH = DEPLOY + '/plan-b/schema.sql';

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
function near(a, b, tol, msg) { if (Math.abs(a - b) > tol) throw new Error((msg || 'not near') + ' (got ' + a + ', want ' + b + ' ±' + tol + ')'); }

// ---------------------------------------------------------------------------
// Test identities (fixed valid UUIDs; nothing here is a real user).
// The admin token IS the owner for the seed: buyer = seller = admin.
// ---------------------------------------------------------------------------
const BUYER = '12121212-1212-4121-8121-121212121212';
const SELLER = '23232323-2323-4232-8232-232323232323';
const STRANGER = '34343434-3434-4343-8343-343434343434';
const ADMIN_UID = '56565656-5656-4565-8565-565656565656';
const REAL_LISTING = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TOKENS = {
  // Usernames are seed-specific (buyer-seed, …) — the shared throwaway
  // DB also holds other harnesses' users, and pi_username is UNIQUE.
  // The admin username 'admin-seed' is added to ADMIN_PI_USERNAMES
  // (set below, before _lib.js loads) so the admin gate still applies.
  'token-buyer': { uid: BUYER, username: 'buyer-seed' },
  'token-seller': { uid: SELLER, username: 'seller-seed' },
  'token-stranger': { uid: STRANGER, username: 'stranger-seed' },
  'token-admin': { uid: ADMIN_UID, username: 'admin-seed' },
};
const NOW = Date.now();
const H = 3600 * 1000, D = 24 * H;
const iso = (ms) => new Date(ms).toISOString();
const PHOTO = 'data:image/jpeg;base64,AAAAPHOTO';
const VIDEO = 'data:video/mp4;base64,AAAVIDEO';
const photos4 = [PHOTO + '1', PHOTO + '2', PHOTO + '3', PHOTO + '4'];

// Seeded orders, captured as the suite creates them.
const seeds = {}; // key -> { serverOrderId, orderId, listingId, paymentId }
const createdOrderIds = [];
const createdListingIds = [];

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
  process.env.APP_NETWORK = 'testnet';
  // The seed harness's admin username (see TOKENS above) must pass the
  // admin gate; _lib.js reads this list once at load time.
  process.env.ADMIN_PI_USERNAMES = 'motasemhamed,admin-seed';
  // Presence-only dummies: no Pi call ever happens on a test path, and
  // piGetPayment is stubbed to throw — these values are never used.
  process.env.PI_API_KEY = process.env.PI_API_KEY || 'test-api-key';
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));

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
    network: () => realDb.network(),
    payoutLedgerTotal: async (origPaymentId) => {
      const r = await pool.query('SELECT payout_ledger_total($1, $2) AS total', [origPaymentId, realDb.network()]);
      return Number((r.rows[0] && r.rows[0].total) || 0);
    },
    sellerTotalSalesDb: async (sellerUid) => {
      const r = await pool.query('SELECT seller_total_sales($1, $2) AS total', [sellerUid, realDb.network()]);
      return Number((r.rows[0] && r.rows[0].total) || 0);
    },
  };
  const dbPath = require.resolve(SITE + '/api/payments/_db.js');
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
  const lib = require(SITE + '/api/payments/_lib.js');
  lib.piGetMe = async (token) => TOKENS[token] || null;
  lib.piGetPayment = async () => { throw new Error('piGetPayment must never be called on a test path'); };
  const admin = require(SITE + '/api/payments/admin.js');
  const release = require(SITE + '/api/payments/release.js');
  const orders = require(SITE + '/api/orders.js');
  const ratings = require(SITE + '/api/ratings.js');
  const listings = require(SITE + '/api/listings.js');
  const mine = require(SITE + '/api/payments/mine.js');
  const releaseDb = require(SITE + '/api/payments/_release.js');

  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      // A fresh client IP per call: the 30/min per-IP limit is real, and
      // the suite makes more than 30 calls — sharing one IP would 429.
      headers: Object.assign({ 'x-real-ip': '10.2.0.' + reqSeq }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  const seed = (token) => call(admin, { method: 'POST', token, body: { action: 'seed-test-order' } });
  const ship = (token, serverOrderId, carrier, trackingNumber) =>
    call(orders, { method: 'POST', token, body: { action: 'ship', orderId: serverOrderId, carrier: carrier, trackingNumber: trackingNumber } });
  const deliver = (token, serverOrderId) =>
    call(orders, { method: 'POST', token, body: { action: 'deliver', orderId: serverOrderId } });
  const getOrders = (token) => call(orders, { method: 'GET', token });
  const getFeed = () => call(listings, { method: 'GET', query: {} });
  const getListingOne = (id) => call(listings, { method: 'GET', query: { id: id } });
  const payRelease = (token, body) => call(release, { method: 'POST', token, body: body });
  const rateState = (token, serverOrderId) => call(ratings, { method: 'GET', token, query: { orderId: serverOrderId } });
  const ratePost = (token, serverOrderId, stars) => call(ratings, { method: 'POST', token, body: { orderId: serverOrderId, stars: stars, comment: '' } });
  const rateProfile = (uid) => call(ratings, { method: 'GET', query: { uid: uid } });
  const extPost = (token, body) => call(orders, { method: 'POST', token, body: Object.assign({}, body, { action: 'extension-' + body.action }) });
  const openDispute = (token, serverOrderId) =>
    call(orders, { method: 'POST', token, body: { action: 'open-dispute', orderId: serverOrderId, reason: 'damaged item', description: 'arrived broken', photos: photos4, video: VIDEO } });
  async function orderRowByServerId(serverOrderId) {
    return pool.query('SELECT * FROM orders WHERE server_order_id = $1', [serverOrderId]).then((r) => r.rows[0]);
  }

  // ---- schema + migration -------------------------------------------------
  async function ensureSchema() {
    const has = await pool.query("SELECT to_regclass('public.orders') AS t").then((r) => r.rows[0].t);
    if (!has) {
      await pool.query(fs.readFileSync(SCHEMA_PATH, 'utf8'));
    }
    await pool.query(fs.readFileSync(MIGRATION_PATH, 'utf8'));
  }

  // ---- seed -----------------------------------------------------------------
  async function seedBase() {
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER, 'buyer-seed', 'Buyer Seed', false, SELLER, 'seller-seed', 'Seller Seed', true, STRANGER, 'stranger-seed', 'Stranger Seed', false, ADMIN_UID, 'admin-seed', 'Admin Seed', false]);
    // One real listing for the real-order fixtures (active + video, so the
    // media gate passes; no media rows needed — the gate reads the flags).
    await pool.query('INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,100,102,$4,1,true) ON CONFLICT (id) DO NOTHING',
      [REAL_LISTING, SELLER, 'Real Test Camera', 'testnet']);
  }
  async function cleanup() {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      const oids = createdOrderIds;
      if (oids.length) {
        await pool.query('UPDATE orders SET dispute_id = NULL WHERE id = ANY($1)', [oids]);
        await pool.query('DELETE FROM payouts WHERE order_id = ANY($1)', [oids]);
        await pool.query('DELETE FROM ratings WHERE order_id = ANY($1)', [oids]);
        await pool.query('DELETE FROM dispute_evidence WHERE dispute_id IN (SELECT id FROM disputes WHERE order_id = ANY($1))', [oids]);
        await pool.query('DELETE FROM disputes WHERE order_id = ANY($1)', [oids]);
        await pool.query('DELETE FROM extension_requests WHERE order_id = ANY($1)', [oids]);
        await pool.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [oids]);
        await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [oids]);
        await pool.query('DELETE FROM order_items WHERE order_id = ANY($1)', [oids]);
        await pool.query('DELETE FROM payments WHERE order_id = ANY($1)', [oids]);
        await pool.query('DELETE FROM orders WHERE id = ANY($1)', [oids]);
      }
      const lids = createdListingIds.concat([REAL_LISTING]);
      if (lids.length) {
        await pool.query('DELETE FROM listing_media WHERE listing_id = ANY($1)', [lids]);
        await pool.query('DELETE FROM listings WHERE id = ANY($1)', [lids]);
      }
      // Real-order fixtures (cap + cron tests) use fixed payment ids.
      await pool.query("DELETE FROM payouts WHERE orig_payment_id LIKE 'pay-real-%'");
      await pool.query("DELETE FROM payments WHERE pi_payment_id LIKE 'pay-real-%'");
      await pool.query("DELETE FROM orders WHERE pi_payment_id LIKE 'pay-real-%'");
      await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER, SELLER, STRANGER, ADMIN_UID]]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  try {
    await ensureSchema();
    await seedBase();

    await test('API: seed without a token -> 401', async () => {
      const r = await seed(null);
      eq(r.statusCode, 401, 'status');
      eq(r.body.error, 'missing_access_token', 'error');
    });

    await test('API: seed as a non-admin -> 403 admin_only', async () => {
      const r = await seed('token-buyer');
      eq(r.statusCode, 403, 'status');
      eq(r.body.error, 'admin_only', 'error');
    });

    await test('API: seed on mainnet -> 422 wrong_network', async () => {
      process.env.APP_NETWORK = 'mainnet';
      try {
        const r = await seed('token-admin');
        eq(r.statusCode, 422, 'status');
        eq(r.body.error, 'wrong_network', 'error');
      } finally {
        process.env.APP_NETWORK = 'testnet';
      }
    });

    await test('API: seed as admin on testnet -> 200 with exact amounts', async () => {
      for (const key of ['A', 'B', 'C']) {
        const r = await seed('token-admin');
        eq(r.statusCode, 200, 'status ' + key);
        assert(r.body.ok, 'ok ' + key);
        assert(r.body.test === true, 'test flag ' + key);
        assert(typeof r.body.serverOrderId === 'string' && r.body.serverOrderId.length === 36, 'serverOrderId ' + key);
        assert(String(r.body.paymentId).indexOf('test-seed:') === 0, 'paymentId prefix ' + key);
        eq(r.body.amounts.display, 100, 'display ' + key);
        eq(r.body.amounts.buyerTotal, 102.6, 'buyerTotal ' + key);
        eq(r.body.amounts.sellerPayout, 98, 'sellerPayout ' + key);
        eq(r.body.amounts.shipping, 0.6, 'shipping ' + key);
        seeds[key] = { serverOrderId: r.body.serverOrderId, orderId: r.body.orderId, listingId: r.body.listingId, paymentId: r.body.paymentId };
        createdOrderIds.push(r.body.orderId);
        createdListingIds.push(r.body.listingId);
      }
    });

    await test('API: seed rows — listing removed+demo, order escrow_paid, items, payment, escrow event', async () => {
      const s = seeds.A;
      const l = await pool.query('SELECT * FROM listings WHERE id = $1', [s.listingId]).then((r) => r.rows[0]);
      assert(l, 'listing row exists');
      eq(l.status, 'removed', 'listing status removed');
      eq(l.is_demo, true, 'listing is_demo');
      eq(l.migrated_from, 'test-seed', 'listing migrated_from');
      eq(Number(l.price_pi), 100, 'listing price 100');
      eq(Number(l.display_price_pi), 102, 'listing display 102');
      eq(l.photo_count, 0, 'listing photo_count 0');
      eq(l.has_video, false, 'listing has_video false');
      const o = await orderRowByServerId(s.serverOrderId);
      assert(o, 'order row exists');
      eq(o.status, 'escrow_paid', 'order escrow_paid');
      eq(o.buyer_uid, ADMIN_UID, 'buyer is the admin');
      eq(o.seller_uid, ADMIN_UID, 'seller is the admin');
      eq(o.network, 'testnet', 'network testnet');
      eq(o.pi_payment_id, s.paymentId, 'pi_payment_id is the test id');
      eq(Number(o.amount_total_pi), 102.6, 'amount_total 102.6');
      eq(Number(o.amount_seller_pi), 98, 'amount_seller 98');
      eq(Number(o.shipping_pi), 0.6, 'shipping 0.6');
      eq(o.migrated_from, 'test-seed', 'order migrated_from');
      const items = await pool.query('SELECT * FROM order_items WHERE order_id = $1', [o.id]).then((r) => r.rows);
      eq(items.length, 1, 'one order_items line');
      eq(Number(items[0].display_price_pi), 102, 'items display 102');
      eq(items[0].qty, 1, 'items qty 1');
      const pay = await pool.query('SELECT * FROM payments WHERE pi_payment_id = $1', [s.paymentId]).then((r) => r.rows[0]);
      assert(pay, 'payments row exists');
      eq(pay.status, 'completed', 'payments status completed');
      eq(pay.txid, null, 'payments txid NULL — no Pi payment');
      const payload = typeof pay.order_payload === 'string' ? JSON.parse(pay.order_payload) : pay.order_payload;
      assert(payload && payload.test === true, 'payments payload test:true');
      const ev = await pool.query("SELECT * FROM escrow_events WHERE order_id = $1 AND event_type = 'paid'", [o.id]).then((r) => r.rows);
      eq(ev.length, 1, 'one paid escrow event');
      eq(Number(ev[0].amount_pi), 102.6, 'paid event 102.6');
    });

    await test('API: seeded listing is excluded from the public feed and from GET ?id=', async () => {
      const feed = await getFeed();
      eq(feed.statusCode, 200, 'feed 200');
      assert(!feed.body.listings.some((r) => r.id === seeds.A.listingId), 'seed listing not in feed');
      const one = await getListingOne(seeds.A.listingId);
      eq(one.statusCode, 404, 'GET ?id= 404');
    });

    await test('API: seeded order appears in GET /api/orders for the owner', async () => {
      const r = await getOrders('token-admin');
      eq(r.statusCode, 200, 'orders 200');
      const row = r.body.orders.find((x) => x.serverOrderId === seeds.A.serverOrderId);
      assert(row, 'seeded order present');
      eq(row.paymentId, seeds.A.paymentId, 'paymentId is the test id');
      eq(row.amountTotal, 102.6, 'amountTotal 102.6');
      eq(row.amountSeller, 98, 'amountSeller 98');
      eq(row.status, 'escrow_paid', 'status escrow_paid');
    });

    await test('API: mine.js never returns the test payment id', async () => {
      const r = await call(mine, { method: 'POST', token: 'token-admin', body: {} });
      eq(r.statusCode, 200, 'mine 200');
      assert(!r.body.payments.some((v) => v.identifier === seeds.A.paymentId), 'test id absent from mine');
    });

    await test('API: seller_total_sales excludes the test order (0), counts a real order exactly', async () => {
      const before = await pool.query('SELECT seller_total_sales($1, $2) AS total', [ADMIN_UID, 'testnet']).then((r) => Number(r.rows[0].total));
      eq(before, 0, 'total 0 with only test orders');
      await pool.query(
        'INSERT INTO orders (server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi) ' +
        "VALUES ($1, $2, $3, $4, 'escrow_paid', 'testnet', 'pay-real-1', 52.5, 50) ON CONFLICT (pi_payment_id) DO NOTHING",
        [lib.newRequestId(), BUYER, ADMIN_UID, REAL_LISTING]);
      const after = await pool.query('SELECT seller_total_sales($1, $2) AS total', [ADMIN_UID, 'testnet']).then((r) => Number(r.rows[0].total));
      eq(after, 50, 'total 50 — the 98 test share is not counted');
      await pool.query("DELETE FROM orders WHERE pi_payment_id = 'pay-real-1'");
    });

    await test('API: ratings profile aggregates exclude test orders', async () => {
      const r = await rateProfile(ADMIN_UID);
      eq(r.statusCode, 200, 'profile 200');
      eq(r.body.profile.deals.total, 0, 'deals total 0');
      eq(r.body.profile.deals.successful, 0, 'deals successful 0');
      eq(r.body.profile.disputes.total, 0, 'disputes total 0');
      eq(r.body.profile.seriousness, null, 'seriousness null — no history');
    });

    await test('API: ship without carrier+tracking -> 400 missing_tracking', async () => {
      const r = await ship('token-admin', seeds.C.serverOrderId, '', '');
      eq(r.statusCode, 400, 'status');
      eq(r.body.error, 'missing_tracking', 'error');
    });

    await test('API: ship sets ship_deadline_at = shipped_at + exactly 14 days', async () => {
      for (const key of ['A', 'B', 'C']) {
        const r = await ship('token-admin', seeds[key].serverOrderId, 'Test Carrier', 'TEST-TRK-' + key);
        eq(r.statusCode, 200, 'ship 200 ' + key);
        const o = await orderRowByServerId(seeds[key].serverOrderId);
        eq(o.status, 'shipped', 'shipped ' + key);
        eq(o.tracking_carrier, 'Test Carrier', 'carrier ' + key);
        eq(o.tracking_number, 'TEST-TRK-' + key, 'tracking ' + key);
        near(new Date(o.ship_deadline_at).getTime() - new Date(o.shipped_at).getTime(), 14 * D, 5000, 'deadline +14d ' + key);
      }
    });

    await test('API: deliver sets release_at = delivered_at + 5 days', async () => {
      for (const key of ['A', 'B']) {
        const r = await deliver('token-admin', seeds[key].serverOrderId);
        eq(r.statusCode, 200, 'deliver 200 ' + key);
        const o = await orderRowByServerId(seeds[key].serverOrderId);
        eq(o.status, 'delivered', 'delivered ' + key);
        near(new Date(o.release_at).getTime() - new Date(o.delivered_at).getTime(), 5 * D, 5000, 'release +5d ' + key);
      }
    });

    await test('API: ratings order-state for a test order -> canRate false, reason test_order', async () => {
      const r = await rateState('token-admin', seeds.A.serverOrderId);
      eq(r.statusCode, 200, 'state 200');
      eq(r.body.canRate, false, 'canRate false');
      eq(r.body.reason, 'test_order', 'reason test_order');
    });

    await test('API: ratings POST for a test order -> 422 test_order', async () => {
      const r = await ratePost('token-admin', seeds.A.serverOrderId, 5);
      eq(r.statusCode, 422, 'status');
      eq(r.body.error, 'test_order', 'error');
    });

    await test('API: release of 99 (over the 98 seller share) -> 422 amount_exceeds_seller_share', async () => {
      const s = seeds.A;
      const r = await payRelease('token-admin', {
        kind: 'release', orderId: s.orderId, serverOrderId: s.serverOrderId, listingId: s.listingId,
        amount: 99, memo: 'Jiro release: test', origPaymentId: s.paymentId,
      });
      eq(r.statusCode, 422, 'status');
      eq(r.body.error, 'amount_exceeds_seller_share', 'error');
    });

    await test('API: confirm receipt -> dry-run release, no Pi call, order released', async () => {
      const s = seeds.A;
      const r = await payRelease('token-admin', {
        kind: 'release', orderId: s.orderId, serverOrderId: s.serverOrderId, listingId: s.listingId,
        amount: 98, memo: 'Jiro release: test', origPaymentId: s.paymentId,
      });
      eq(r.statusCode, 200, 'release 200 (piGetPayment would have thrown first)');
      assert(r.body.ok, 'ok');
      eq(r.body.payout.dryRun, true, 'payout dryRun true');
      eq(r.body.payout.test, true, 'payout test true');
      eq(r.body.payout.paymentId, null, 'payout paymentId NULL — no Pi payment');
      eq(r.body.payout.txid, null, 'payout txid NULL');
      eq(r.body.payout.amount, 98, 'payout amount 98');
      const o = await orderRowByServerId(s.serverOrderId);
      eq(o.status, 'released', 'order released');
      const prow = await pool.query('SELECT * FROM payouts WHERE order_id = $1 AND kind = $2', [o.id, 'release']).then((x) => x.rows[0]);
      assert(prow, 'payouts row exists');
      eq(prow.status, 'completed', 'payout row completed');
      eq(prow.pi_payment_id, null, 'payout row pi_payment_id NULL');
      eq(prow.txid, null, 'payout row txid NULL');
      eq(prow.migrated_from, 'test-seed', 'payout row migrated_from test-seed');
      const result = typeof prow.result === 'string' ? JSON.parse(prow.result) : prow.result;
      assert(result && result.dryRun === true, 'payout result dryRun');
      const ledger = await pool.query('SELECT payout_ledger_total($1, $2) AS total', [s.paymentId, 'testnet']).then((x) => Number(x.rows[0].total));
      eq(ledger, 0, 'ledger total 0 — the dry run counts nowhere');
      const ev = await pool.query("SELECT * FROM escrow_events WHERE order_id = $1 AND event_type = 'released'", [o.id]).then((x) => x.rows);
      eq(ev.length, 1, 'one released escrow event');
      eq(Number(ev[0].amount_pi), 98, 'released event 98');
    });

    await test('API: replaying the confirm returns the same dry-run result', async () => {
      const s = seeds.A;
      const r = await payRelease('token-admin', {
        kind: 'release', orderId: s.orderId, serverOrderId: s.serverOrderId, listingId: s.listingId,
        amount: 98, memo: 'Jiro release: test', origPaymentId: s.paymentId,
      });
      eq(r.statusCode, 200, 'replay 200');
      eq(r.body.replayed, true, 'replayed');
      eq(r.body.payout.dryRun, true, 'replayed payout still a dry run');
      eq(r.body.payout.paymentId, null, 'replayed payout paymentId NULL');
    });

    await test('API: cron selectDueOrders returns a real due order but never a test order', async () => {
      // Order B is delivered with its window still open — move its
      // release_at into the past so it WOULD be due, if not excluded.
      await pool.query('UPDATE orders SET release_at = now() - interval \'1 hour\' WHERE server_order_id = $1', [seeds.B.serverOrderId]);
      await pool.query(
        'INSERT INTO orders (server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, delivered_at, release_at) ' +
        "VALUES ($1, $2, $3, $4, 'delivered', 'testnet', 'pay-real-cron', 102.6, 98, now() - interval '6 days', now() - interval '1 hour') ON CONFLICT (pi_payment_id) DO NOTHING",
        [lib.newRequestId(), BUYER, SELLER, REAL_LISTING]);
      const due = await fakeDb.withTx(async (tx) => releaseDb.selectDueOrders(tx, 'testnet', 10));
      assert(due.some((x) => x.pi_payment_id === 'pay-real-cron'), 'real due order selected');
      assert(!due.some((x) => String(x.pi_payment_id).indexOf('test-seed:') === 0), 'no test order selected');
      await pool.query("DELETE FROM orders WHERE pi_payment_id = 'pay-real-cron'");
    });

    await test('API: dispute path on a seeded order — open, then admin refund is a dry run', async () => {
      const s = seeds.B;
      const d = await openDispute('token-admin', s.serverOrderId);
      eq(d.statusCode, 200, 'open-dispute 200');
      const o1 = await orderRowByServerId(s.serverOrderId);
      eq(o1.status, 'dispute_open', 'dispute_open');
      assert(o1.dispute_id, 'dispute_id set');
      const r = await payRelease('token-admin', {
        kind: 'refund', orderId: s.orderId, serverOrderId: s.serverOrderId, listingId: s.listingId,
        amount: 102.6, memo: 'Jiro refund: test', origPaymentId: s.paymentId,
      });
      eq(r.statusCode, 200, 'refund 200 (no Pi call)');
      eq(r.body.payout.dryRun, true, 'refund dryRun true');
      eq(r.body.payout.paymentId, null, 'refund paymentId NULL');
      const o2 = await orderRowByServerId(s.serverOrderId);
      eq(o2.status, 'refunded', 'order refunded');
      const prow = await pool.query('SELECT * FROM payouts WHERE order_id = $1 AND kind = $2', [o2.id, 'refund']).then((x) => x.rows[0]);
      assert(prow, 'refund payouts row exists');
      eq(prow.migrated_from, 'test-seed', 'refund row marked test');
      eq(prow.pi_payment_id, null, 'refund row pi_payment_id NULL');
    });

    await test('API: extension path on a seeded order — request + buyer approval extends exactly 3 days', async () => {
      const s = seeds.C;
      const before = await orderRowByServerId(s.serverOrderId);
      const dlBefore = new Date(before.ship_deadline_at).getTime();
      const mk = await extPost('token-admin', { action: 'request', orderId: s.serverOrderId, days: 3, reason: 'courier late' });
      eq(mk.statusCode, 200, 'extension-request 200');
      const reqId = mk.body.request && mk.body.request.id;
      assert(reqId, 'request id returned');
      const dec = await extPost('token-admin', { action: 'decide', requestId: reqId, approve: true });
      eq(dec.statusCode, 200, 'extension-decide 200');
      const after = await orderRowByServerId(s.serverOrderId);
      near(new Date(after.ship_deadline_at).getTime() - dlBefore, 3 * D, 5000, 'deadline extended by exactly 3 days');
    });
  } finally {
    await cleanup();
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// Section B — frontend (real index.html in jsdom)
// ---------------------------------------------------------------------------
async function runFrontendSection() {
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(__dirname + '/harness-deps/node_modules/jsdom').JSDOM; }
    catch (e2) {
      try { JSDOM = require('/tmp/harness/node_modules/jsdom').JSDOM; }
      catch (e3) { console.log('SKIP  Frontend section: jsdom not found.'); skipped++; return; }
    }
  }
  const html = fs.readFileSync(HTML_PATH, 'utf-8');

  // Fake backend: the seed action answers like the real endpoint.
  const fake = { calls: [], failSeed: false };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    fake.calls.push({ method, path: u.pathname + u.search, body });
    const ok = (obj) => Promise.resolve({
      ok: true, status: 200,
      json: async () => obj, text: async () => JSON.stringify(obj),
    });
    const err = (status, code) => Promise.resolve({
      ok: false, status,
      json: async () => ({ ok: false, error: code }),
      text: async () => JSON.stringify({ ok: false, error: code }),
    });
    if (u.pathname === '/api/payments/admin' && method === 'POST' && body && body.action === 'seed-test-order') {
      if (fake.failSeed) return err(500, 'server_error');
      return ok({ ok: true, action: 'seed-test-order', test: true, serverOrderId: 'f1000000-0000-4000-8000-000000000001', paymentId: 'test-seed:f1000000-0000-4000-8000-000000000001' });
    }
    if (u.pathname === '/api/orders' && method === 'GET' && u.searchParams.get('extensions') === '1') return ok({ ok: true, requests: [] });
    if (u.pathname === '/api/orders' && method === 'GET') return ok({ ok: true, orders: [] });
    if (u.pathname === '/api/listings' && method === 'GET') return ok({ ok: true, listings: [] });
    return err(404, 'not_found');
  }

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
      window.URL.createObjectURL = () => 'blob:test-video';
      window.URL.revokeObjectURL = () => {};
    },
  });
  const { window } = dom;
  const { document } = window;
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 8; i++) await tick(20); };
  const q = (sel, root) => (root || document).querySelector(sel);
  const toastText = () => { const el = document.getElementById('toast'); return el ? el.textContent : ''; };
  const click = (el) => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); };

  // Sign in as the admin (owner). authMethod 'pi' + sdk:true is what
  // piSessionOk() checks; role 'admin' is what the admin room checks.
  window.profile = { name: 'Admin', piUsername: 'admin-seed', piUid: ADMIN_UID, role: 'admin', authMethod: 'pi', interests: [] };
  window.piAuth = { uid: ADMIN_UID, username: 'admin-seed', sdk: true };
  window.piAccessToken = 'token-admin';
  window.lang = 'en';

  await test('UI: i18n — 892 keys per language, identical sets, 5 seed keys everywhere', async () => {
    const langs = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
    const sets = {};
    for (const l of langs) {
      const keys = Object.keys(window.STRINGS[l] || {});
      sets[l] = keys;
      eq(keys.length, 892, 'key count ' + l + ' (830 + 26 AI + 5 seed + 5 location + 1 photo + 4 photos/video + 4 tracking link + 1 wait-attach + 4 product page + 4 sync + 2 Wave 2 dead-letter/resume + 1 Wave 3 price-changed + 4 Wave 5 keys + 1 PR #38 attach-failed key)');
    }
    const base = sets.en.slice().sort().join('|');
    for (const l of langs) {
      eq(sets[l].slice().sort().join('|'), base, 'identical key set ' + l);
    }
    for (const k of ['xSeedTestTitle', 'xSeedTestHint', 'xSeedTestBtn', 'xSeedTestDone', 'xSeedTestFail']) {
      for (const l of langs) {
        assert((window.STRINGS[l][k] || '').length > 0, k + ' present in ' + l);
      }
    }
    eq(window.t('xSeedTestBtn'), 'Seed test order (100 π)', 'EN button label');
    window.lang = 'ar';
    assert(window.t('xSeedTestBtn').indexOf('100') >= 0, 'AR button label carries 100');
    window.lang = 'en';
  });

  await test('UI: admin A2U tab shows the seed section with title, hint and button', async () => {
    window.adminTab = 'a2u';
    window.view = { name: 'admin' };
    window.renderView();
    await flush();
    const btn = q('#seed-test-order');
    assert(btn, 'seed button present');
    eq(btn.textContent, 'Seed test order (100 π)', 'button label');
    const card = btn.closest('section');
    assert(card && card.textContent.indexOf('Test order') >= 0, 'seed title present');
    assert(card.textContent.indexOf('no real Pi payment') >= 0, 'seed hint present');
  });

  await test('UI: clicking the seed button posts seed-test-order and shows the order id', async () => {
    fake.calls.length = 0;
    fake.failSeed = false;
    const btn = q('#seed-test-order');
    assert(btn, 'seed button present');
    click(btn);
    await flush();
    const posted = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/payments/admin');
    eq(posted.length, 1, 'one admin POST');
    eq(posted[0].body.action, 'seed-test-order', 'action seed-test-order');
    const st = q('#seed-test-status');
    assert(st && st.textContent.indexOf('f1000000-0000-4000-8000-000000000001') >= 0, 'status shows the server order id, got: ' + (st && st.textContent));
    assert(toastText().indexOf('Test order created') >= 0, 'done toast, got: ' + toastText());
  });

  await test('UI: a server failure shows the failure toast and re-enables the button', async () => {
    fake.failSeed = true;
    const btn = q('#seed-test-order');
    assert(btn, 'seed button present');
    click(btn);
    await flush();
    assert(toastText().indexOf('Could not create the test order') >= 0, 'fail toast, got: ' + toastText());
    assert(btn.disabled === false, 'button re-enabled');
    fake.failSeed = false;
  });
}

(async () => {
  console.log('--- Section A: API (real handlers + real Postgres) ---');
  await runApiSection();
  console.log('--- Section B: frontend (real index.html in jsdom) ---');
  await runFrontendSection();
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) console.log('failures: ' + failures.join(' | '));
  process.exit(failed ? 1 : 0);
})();
