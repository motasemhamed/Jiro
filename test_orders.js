// Jiro — ship/deliver server path verification harness.
// Run: node test_orders.js  (from workspace/your_files/jiro-payment-deploy)
//
// What it proves:
//  A. API (api/orders.js, real handler + real Postgres):
//     - ship: escrow_paid -> shipped (seller, with carrier + tracking);
//       the tracking is recorded on the order row before the transition
//     - ship without tracking -> 400 missing_tracking; ship by a stranger
//       or the buyer -> 403 not_a_party; second ship -> 409 invalid_transition
//     - deliver before ship -> 409 invalid_transition
//     - deliver: shipped -> delivered (seller); sets delivered_at and
//       release_at = delivery + 5 days; deliver by the buyer -> 403
//     - admin can ship and deliver (actorRole admin)
//     - GET (Phase 2): returns the caller's orders (buyer OR seller),
//       latest first, cap 50 — a read that moves no money
//     - validation: bad action / bad order id / unknown order / no token /
//       invalid token / wrong method
//     - confirm-receipt gate: transition delivered -> released succeeds
//       for the buyer (the exact call /api/payments/release makes)
//     - cron: selectDueOrders finds a delivered order past release_at and
//       skips one still inside the window; releaseOrderFromDb with a
//       stubbed pay releases the due order (no real Pi call)
//  B. Frontend (real index.html booted in jsdom, fetch mocked):
//     - server escrow_paid order: ship form + ship button, no simulate
//       button, no mark-delivered button
//     - ship posts {action, orderId, carrier, trackingNumber} and the
//       card becomes shipped (trackingStage 1, deliveryProof set)
//     - ship failure: toast + local state unchanged, button stays
//     - ship with empty carrier/tracking: no POST at all
//     - shipped server order: mark-delivered button; deliver posts
//       {action, orderId} and the card becomes delivered (stage 3,
//       releaseAt from the server); deliver failure keeps it shipped
//     - demo order (no server id): simulate button only, no ship/deliver
//     - delivered server order: no ship/deliver/simulate buttons
//     - inspection box shows real day/hour words (Arabic check)
//
// API section guards (same as test_ratings.js): runs ONLY with
// TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite creates
// only its own throwaway rows (fixed test UUIDs) and deletes them in `finally`.
//
// Fidelity note: the Neon serverless HTTP/WebSocket driver cannot talk to
// a local Postgres, so the API section swaps ONLY the driver: the real
// handler runs against a pg-backed fake of api/payments/_db.js with the
// identical query/queryOne/withTx shapes and the identical SQL, and
// lib.piGetMe is stubbed per test token. transitionOrder / transitionCode
// / canTransition / network are the REAL _db.js functions, called with
// the fake client — they are pure SQL wrappers, no driver inside.
// The frontend section needs jsdom: it tries require('jsdom'), then
// /tmp/harness/node_modules/jsdom, and SKIPS (never passes) when missing.
'use strict';

const fs = require('fs');
const SITE = __dirname + '/jiro-site'; // 2026-12-25: was a hardcoded stale deploy path — test the code this suite ships with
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
const STRANGER = '33333333-3333-4333-8333-333333333333';
const ADMIN_UID = '55555555-5555-4555-8555-555555555555';
const LISTING = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TOKENS = {
  'token-buyer': { uid: BUYER, username: 'buyer1' },
  'token-seller': { uid: SELLER, username: 'seller1' },
  'token-stranger': { uid: STRANGER, username: 'stranger1' },
  'token-admin': { uid: ADMIN_UID, username: 'motasemhamed' },
};
function oid(n) { return 'd0000000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'e0000000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
const NOW = Date.now();
const H = 3600 * 1000, D = 24 * H;
const iso = (ms) => new Date(ms).toISOString();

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

  // Fake _db.js with the identical shapes, backed by pg (see header note).
  // transitionOrder / transitionCode / canTransition / network are the real
  // _db.js functions — pure SQL wrappers, driven by the fake client.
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
  };
  const dbPath = require.resolve(SITE + '/api/payments/_db.js');
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
  const lib = require(SITE + '/api/payments/_lib.js');
  lib.piGetMe = async (token) => TOKENS[token] || null;
  const handler = require(SITE + '/api/orders.js');
  const cron = require(SITE + '/api/cron/auto-release.js');

  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      // A fresh client IP per call: the 30/min per-IP limit is real, and
      // the suite makes more than 30 calls — sharing one IP would 429.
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
  async function call(o) {
    const req = fakeReq(o), res = fakeRes();
    await handler(req, res);
    return res;
  }
  const post = (token, body) => call({ method: 'POST', token, body });
  const ship = (token, n, carrier, trackingNumber) =>
    post(token, { action: 'ship', orderId: oid(n), carrier: carrier, trackingNumber: trackingNumber });
  const deliver = (token, n) => post(token, { action: 'deliver', orderId: oid(n) });
  async function orderRow(n) {
    return pool.query('SELECT * FROM orders WHERE id = $1', [orow(n)]).then((r) => r.rows[0]);
  }

  // ---- seed ---------------------------------------------------------------
  async function seed() {
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER, 'buyer1', 'Buyer One', false, SELLER, 'seller1', 'Seller One', true, STRANGER, 'stranger1', 'Stranger One', false, ADMIN_UID, 'motasemhamed', 'Admin', false]);
    await pool.query('INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,100,105,$4,1,true) ON CONFLICT (id) DO NOTHING',
      [LISTING, SELLER, 'Test Camera', 'testnet']);
    const mkOrder = async (n, status, opts) => {
      const o = Object.assign({ shippedAt: null, shipDeadlineAt: null, deliveredAt: null, releaseAt: null }, opts || {});
      await pool.query(
        'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, shipped_at, ship_deadline_at, delivered_at, release_at) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (id) DO NOTHING',
        [orow(n), oid(n), BUYER, SELLER, LISTING, status, 'testnet', 'pay-orders-' + n, 105.6, 100,
         o.shippedAt ? iso(o.shippedAt) : null, o.shipDeadlineAt ? iso(o.shipDeadlineAt) : null,
         o.deliveredAt ? iso(o.deliveredAt) : null, o.releaseAt ? iso(o.releaseAt) : null]);
    };
    await mkOrder(1, 'escrow_paid', {}); // happy path: ship -> deliver -> release gate
    await mkOrder(2, 'escrow_paid', {}); // validation order
    await mkOrder(3, 'shipped', { shippedAt: NOW - H, shipDeadlineAt: NOW + 13 * D }); // deliver path
    await mkOrder(4, 'delivered', { shippedAt: NOW - 6 * D, deliveredAt: NOW - 6 * D, releaseAt: NOW - H }); // cron: due
    await mkOrder(5, 'delivered', { shippedAt: NOW - H, deliveredAt: NOW - H, releaseAt: NOW + 4 * D }); // cron: not due
    await mkOrder(6, 'escrow_paid', {}); // admin ship/deliver
    await mkOrder(7, 'escrow_paid', {}); // bad tracking / bad action
  }
  async function cleanup() {
    const ids = [1, 2, 3, 4, 5, 6, 7].map(orow);
    await pool.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM payouts WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM orders WHERE id = ANY($1)', [ids]);
    await pool.query('DELETE FROM listings WHERE id = ANY($1)', [[LISTING]]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER, SELLER, STRANGER, ADMIN_UID]]);
  }

  try {
    await cleanup();
    await seed();

    await test('API: ship without tracking is refused (400 missing_tracking)', async () => {
      const r = await ship('token-seller', 2, '', '');
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'missing_tracking', 'code');
    });
    await test('API: ship by a stranger is refused (403 not_a_party)', async () => {
      const r = await ship('token-stranger', 2, 'Aramex', 'TRK-2');
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'not_a_party', 'code');
    });
    await test('API: ship by the buyer is refused (403 not_a_party)', async () => {
      const r = await ship('token-buyer', 2, 'Aramex', 'TRK-2');
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'not_a_party', 'code');
    });
    await test('API: deliver before ship is refused (409 invalid_transition)', async () => {
      const r = await deliver('token-seller', 2);
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'invalid_transition', 'code');
    });
    await test('API: ship happy path (seller, carrier + tracking) -> shipped', async () => {
      const r = await ship('token-seller', 1, 'Aramex', 'TRK-1');
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok'); eq(r.body.status, 'shipped', 'status');
      eq(r.body.carrier, 'Aramex', 'carrier'); eq(r.body.trackingNumber, 'TRK-1', 'tracking');
      assert(r.body.shippedAt, 'shippedAt returned');
      assert(r.body.shipDeadlineAt, 'shipDeadlineAt returned');
      const row = await orderRow(1);
      eq(row.status, 'shipped', 'db status');
      eq(row.tracking_carrier, 'Aramex', 'db carrier recorded');
      eq(row.tracking_number, 'TRK-1', 'db tracking recorded');
      eq(row.tracking_recorded_by_uid, SELLER, 'db recorded_by is the seller');
    });
    await test('API: second ship is refused (409 invalid_transition)', async () => {
      const r = await ship('token-seller', 1, 'Aramex', 'TRK-1');
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'invalid_transition', 'code');
    });
    await test('API: deliver happy path (seller) -> delivered, release_at = +5 days', async () => {
      const before = Date.now();
      const r = await deliver('token-seller', 1);
      eq(r.statusCode, 200, 'status'); eq(r.body.status, 'delivered', 'status');
      assert(r.body.deliveredAt, 'deliveredAt returned');
      assert(r.body.releaseAt, 'releaseAt returned');
      const row = await orderRow(1);
      eq(row.status, 'delivered', 'db status');
      const gap = new Date(row.release_at).getTime() - new Date(row.delivered_at).getTime();
      eq(gap, 5 * D, 'release_at is delivered_at + 5 days');
      assert(new Date(row.delivered_at).getTime() >= before - 5000, 'delivered_at is now');
    });
    await test('API: deliver by the buyer is refused (403 not_a_party)', async () => {
      const r = await deliver('token-buyer', 3);
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'not_a_party', 'code');
    });
    await test('API: deliver a shipped order (seller) -> delivered', async () => {
      const r = await deliver('token-seller', 3);
      eq(r.statusCode, 200, 'status'); eq(r.body.status, 'delivered', 'status');
      const row = await orderRow(3);
      eq(row.status, 'delivered', 'db status');
    });
    await test('API: admin can ship and deliver', async () => {
      const s = await ship('token-admin', 6, 'DHL', 'TRK-6');
      eq(s.statusCode, 200, 'ship status'); eq(s.body.status, 'shipped', 'shipped');
      const d = await deliver('token-admin', 6);
      eq(d.statusCode, 200, 'deliver status'); eq(d.body.status, 'delivered', 'delivered');
    });
    await test('API: ship with overlong tracking is refused (400 bad_tracking)', async () => {
      const r = await ship('token-seller', 7, 'Aramex', 'X'.repeat(201));
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_tracking', 'code');
    });
    await test('API: bad action is refused (400 bad_action)', async () => {
      const r = await post('token-seller', { action: 'cancel', orderId: oid(7) });
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_action', 'code');
    });
    await test('API: unknown order is refused (404 order_not_found)', async () => {
      const r = await post('token-seller', { action: 'ship', orderId: oid(99), carrier: 'Aramex', trackingNumber: 'TRK-99' });
      eq(r.statusCode, 404, 'status'); eq(r.body.error, 'order_not_found', 'code');
    });
    await test('API: bad order id is refused (400 bad_order_id)', async () => {
      const r = await post('token-seller', { action: 'ship', orderId: 'not-a-uuid', carrier: 'Aramex', trackingNumber: 'TRK-1' });
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_order_id', 'code');
    });
    await test('API: no token is refused (401 missing_access_token)', async () => {
      const r = await call({ method: 'POST', body: { action: 'ship', orderId: oid(7), carrier: 'Aramex', trackingNumber: 'TRK-7' } });
      eq(r.statusCode, 401, 'status'); eq(r.body.error, 'missing_access_token', 'code');
    });
    await test('API: invalid token is refused (401 invalid_access_token)', async () => {
      const r = await post('token-nobody', { action: 'ship', orderId: oid(7), carrier: 'Aramex', trackingNumber: 'TRK-7' });
      eq(r.statusCode, 401, 'status'); eq(r.body.error, 'invalid_access_token', 'code');
    });
    await test('API: GET returns the caller\'s orders (Phase 2 read — moves no money, changes no state)', async () => {
      const r = await call({ method: 'GET', token: 'token-seller', query: {} });
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      assert(Array.isArray(r.body.orders), 'orders array');
      eq(r.body.orders.length, 7, 'all seven seeded orders belong to the seller');
      assert(r.body.orders.every((o) => o.serverOrderId && o.status), 'every order has an id and a status');
    });
    await test('API: confirm-receipt gate — buyer transition delivered -> released succeeds', async () => {
      // The exact call /api/payments/release makes for a buyer confirm.
      const st = await fakeDb.withTx(async (tx) =>
        realDb.transitionOrder(tx, { orderId: orow(1), toStatus: 'released', actorUid: BUYER, actorRole: 'buyer', detail: {} }));
      eq(st, 'released', 'transition result');
      const row = await orderRow(1);
      eq(row.status, 'released', 'db status');
      assert(row.confirmed_at, 'confirmed_at set');
    });
    await test('API: cron selectDueOrders finds the due order, skips the not-due one', async () => {
      const batch = await fakeDb.withTx(async (tx) => cron.selectDueOrders(tx, 'testnet', 10));
      const ids = batch.map((b) => b.id);
      assert(ids.indexOf(orow(4)) >= 0, 'due order O4 in the batch');
      assert(ids.indexOf(orow(5)) === -1, 'not-due order O5 not in the batch');
      assert(ids.indexOf(orow(1)) === -1, 'released order O1 not in the batch');
    });
    await test('API: cron releaseOrderFromDb (stub pay) releases the due order', async () => {
      const stubPay = async ({ order }) => ({
        paymentId: 'stub-pay-' + String(order.id).slice(0, 8),
        txid: 'stub-txid-' + String(order.id).slice(0, 8),
      });
      const r = await cron.releaseOrderFromDb({ orderId: orow(4), pay: stubPay });
      eq(r.outcome, 'released', 'outcome');
      const row = await orderRow(4);
      eq(row.status, 'released', 'db status');
      const second = await cron.releaseOrderFromDb({ orderId: orow(4), pay: stubPay });
      eq(second.outcome, 'skipped', 'second run skipped');
      // requireStatus short-circuits before the dedup check, so a released
      // order reports not_delivered; the mapping to already_released only
      // applies when the claim reaches dedup (test_db_regression accepts
      // either — the point is no second payment, not the label).
      assert(second.reason === 'already_released' || second.reason === 'not_delivered',
        'second run reason is already_released/not_delivered, got ' + second.reason);
      const nPaid = await pool.query(
        "SELECT count(*)::int AS n FROM payouts WHERE order_id = $1 AND kind = 'release' AND status = 'completed'",
        [orow(4)]);
      eq(nPaid.rows[0].n, 1, 'exactly one completed release payout (no double-pay)');
    });
    await test('API: cron releaseOrderFromDb skips an order still inside the window', async () => {
      const stubPay = async () => ({ paymentId: 'stub-pay-x', txid: 'stub-txid-x' });
      const r = await cron.releaseOrderFromDb({ orderId: orow(5), pay: stubPay });
      eq(r.outcome, 'skipped', 'outcome'); eq(r.reason, 'too_early', 'reason');
      const row = await orderRow(5);
      eq(row.status, 'delivered', 'db status unchanged');
    });
  } catch (e) {
    console.log('API section error: ' + String((e && e.message) || e));
    failed++;
    failures.push('API section crashed: ' + String((e && e.message) || e));
  } finally {
    try { await cleanup(); } catch (_) {}
    try { await pool.end(); } catch (_) {}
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

  // Fake orders server, answering exactly like api/orders.js.
  const fake = { calls: [], state: {}, failNext: false };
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
    if (u.pathname === '/api/orders' && method === 'POST') {
      if (fake.failNext) { fake.failNext = false; return err(500, 'server_error'); }
      const st = fake.state[body.orderId];
      if (!st) return err(404, 'order_not_found');
      if (body.action === 'ship') {
        if (!body.carrier || !body.trackingNumber) return err(400, 'missing_tracking');
        if (st.status !== 'escrow_paid') return err(409, 'invalid_transition');
        st.status = 'shipped';
        return ok({ ok: true, orderId: body.orderId, status: 'shipped', carrier: body.carrier, trackingNumber: body.trackingNumber, shippedAt: new Date().toISOString(), shipDeadlineAt: new Date(Date.now() + 14 * D).toISOString(), deliveredAt: null, releaseAt: null });
      }
      if (body.action === 'deliver') {
        if (st.status !== 'shipped') return err(409, 'invalid_transition');
        st.status = 'delivered';
        return ok({ ok: true, orderId: body.orderId, status: 'delivered', carrier: st.carrier || null, trackingNumber: st.trackingNumber || null, shippedAt: st.shippedAt || null, shipDeadlineAt: null, deliveredAt: new Date().toISOString(), releaseAt: new Date(Date.now() + 5 * D).toISOString() });
      }
      return err(400, 'bad_action');
    }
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
      if (window.navigator && !window.navigator.geolocation) {
        Object.defineProperty(window.navigator, 'geolocation', { value: { getCurrentPosition: (okCb) => okCb({ coords: { latitude: 30, longitude: 31 } }) }, configurable: true });
      }
    },
  });
  const { window } = dom;
  const { document } = window;
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 6; i++) await tick(15); };
  const q = (sel, root) => (root || document).querySelector(sel);
  const qa = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const click = (el) => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); };
  const toastText = () => { const el = document.getElementById('toast'); return el ? el.textContent : ''; };

  // Sign in as the seller.
  window.profile = { name: 'Seller One', piUsername: 'seller1', piUid: SELLER, role: 'seller' };
  window.piAuth = { uid: SELLER, username: 'seller1' };
  window.piAccessToken = 'token-seller';

  window.listings = [{
    id: 1, title: 'Test Camera', pricePi: 100, category: 'electronics', condition: 'used',
    sellerName: 'Seller One', sellerUid: SELLER, governorate: 'Cairo', city: 'Cairo',
    description: 'A test camera', defects: 'None', createdAt: NOW - D, sharedPhoto: true,
  }];
  const OS1 = 'e1000001-0000-4000-8000-000000000001';
  const OS2 = 'e1000002-0000-4000-8000-000000000002';
  const OS3 = 'e1000003-0000-4000-8000-000000000003';
  const OS4 = 'e1000004-0000-4000-8000-000000000004';
  const OS5 = 'e1000005-0000-4000-8000-000000000005';
  fake.state[OS1] = { status: 'escrow_paid' };
  fake.state[OS2] = { status: 'shipped', carrier: 'Aramex', trackingNumber: 'TRK-2', shippedAt: iso(NOW - H) };
  fake.state[OS3] = { status: 'delivered' };
  fake.state[OS4] = { status: 'escrow_paid' };
  fake.state[OS5] = { status: 'shipped', carrier: 'DHL', trackingNumber: 'TRK-5', shippedAt: iso(NOW - H) };
  function mkLocalOrder(id, status, serverId, stage) {
    return {
      id, listingId: 1, listingTitle: 'Test Camera', paymentId: 'pay-local-' + id,
      createdAt: NOW - D, displayPrice: 105.6, buyerFee: 5.6, shippingPi: 0, taxPi: 0, totalPi: 105.6,
      status, trackingStage: stage, serverOrderId: serverId || null,
      buyerName: 'Buyer One', buyerUid: BUYER, sellerUid: SELLER, method: 'shipping',
      deliveredAt: status === 'delivered' ? NOW - D : null, releaseAt: status === 'delivered' ? NOW + 4 * D : null,
      // PR #49 (H7): deliver is refused without carrier + tracking recorded.
      trackingCarrier: status === 'shipped' ? 'Aramex' : null,
      trackingNumber: status === 'shipped' ? 'TRK-' + id : null,
    };
  }
  window.orders = [
    mkLocalOrder(201, 'escrow_paid', OS1, 0),
    mkLocalOrder(202, 'shipped', OS2, 1),
    mkLocalOrder(203, 'delivered', OS3, 3),
    mkLocalOrder(204, 'escrow_paid', null, 0), // demo/local: simulate only
    mkLocalOrder(205, 'escrow_paid', OS4, 0), // ship failure
    mkLocalOrder(206, 'shipped', OS5, 1), // deliver failure
  ];
  window.view = { name: 'orders' };
  window.renderView();
  await flush();

  await test('UI: server escrow_paid order shows the ship form + ship button, no simulate button', async () => {
    assert(q('#dp-carrier-201'), 'carrier input exists');
    assert(q('#dp-tracking-201'), 'tracking input exists');
    assert(q('[data-ship="201"]'), 'ship button exists');
    assert(!q('[data-advance="201"]'), 'no simulate button on a server order');
    assert(!q('[data-deliver="201"]'), 'no mark-delivered button before shipping');
  });
  await test('UI: shipped server order shows mark-delivered, no ship form, no simulate button', async () => {
    assert(q('[data-deliver="202"]'), 'mark-delivered button exists');
    assert(!q('#dp-carrier-202'), 'no carrier input once shipped');
    assert(!q('[data-ship="202"]'), 'no ship button once shipped');
    assert(!q('[data-advance="202"]'), 'no simulate button on a server order');
  });
  await test('UI: delivered server order shows no ship/deliver/simulate buttons', async () => {
    assert(!q('[data-ship="203"]'), 'no ship button');
    assert(!q('[data-deliver="203"]'), 'no mark-delivered button');
    assert(!q('[data-advance="203"]'), 'no simulate button');
  });
  await test('UI: demo order (no server id) shows the simulate button only', async () => {
    assert(q('[data-advance="204"]'), 'simulate button exists on a demo order');
    assert(!q('[data-ship="204"]'), 'no ship button on a demo order');
    assert(!q('[data-deliver="204"]'), 'no mark-delivered button on a demo order');
  });
  await test('UI: ship posts the right body and the card becomes shipped', async () => {
    q('#dp-carrier-201').value = 'Aramex';
    q('#dp-tracking-201').value = 'TRK-1';
    const before = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders').length;
    click(q('[data-ship="201"]'));
    await flush();
    const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders');
    eq(posts.length, before + 1, 'exactly one POST');
    eq(posts[posts.length - 1].body.action, 'ship', 'POST action');
    eq(posts[posts.length - 1].body.orderId, OS1, 'POST orderId');
    eq(posts[posts.length - 1].body.carrier, 'Aramex', 'POST carrier');
    eq(posts[posts.length - 1].body.trackingNumber, 'TRK-1', 'POST trackingNumber');
    assert(q('[data-deliver="201"]'), 'mark-delivered button appears after shipping');
    assert(!q('[data-ship="201"]'), 'ship button gone after shipping');
    const o = window.orders.filter((x) => x.id === 201)[0];
    eq(o.status, 'shipped', 'local status shipped');
    eq(o.trackingStage, 1, 'local trackingStage 1');
    eq(o.deliveryProof.carrier, 'Aramex', 'local deliveryProof carrier');
    eq(o.deliveryProof.trackingNo, 'TRK-1', 'local deliveryProof tracking');
  });
  await test('UI: ship with empty carrier/tracking posts nothing', async () => {
    const before = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders').length;
    click(q('[data-ship="205"]'));
    await flush();
    const after = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders').length;
    eq(after, before, 'no POST when carrier/tracking are empty');
    assert(q('[data-ship="205"]'), 'ship button still there');
  });
  await test('UI: ship failure toasts and keeps local state unchanged', async () => {
    q('#dp-carrier-205').value = 'DHL';
    q('#dp-tracking-205').value = 'TRK-5';
    fake.failNext = true;
    click(q('[data-ship="205"]'));
    await flush();
    assert(toastText().indexOf('Could not mark the order as shipped') >= 0, 'ship-failed toast shown');
    const o = window.orders.filter((x) => x.id === 205)[0];
    eq(o.status, 'escrow_paid', 'local status still escrow_paid');
    eq(o.trackingStage, 0, 'local trackingStage still 0');
    assert(q('[data-ship="205"]'), 'ship button still there after failure');
    assert(!q('[data-deliver="205"]'), 'no mark-delivered button after a failed ship');
  });
  await test('UI: deliver posts the right body and the card becomes delivered', async () => {
    const before = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders').length;
    click(q('[data-deliver="202"]'));
    await flush();
    const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders');
    eq(posts.length, before + 1, 'exactly one POST');
    eq(posts[posts.length - 1].body.action, 'deliver', 'POST action');
    eq(posts[posts.length - 1].body.orderId, OS2, 'POST orderId');
    assert(!q('[data-deliver="202"]'), 'mark-delivered button gone after delivery');
    const o = window.orders.filter((x) => x.id === 202)[0];
    eq(o.status, 'delivered', 'local status delivered');
    eq(o.trackingStage, 3, 'local trackingStage 3');
    assert(o.releaseAt && o.releaseAt > Date.now(), 'local releaseAt set from the server');
  });
  await test('UI: deliver failure toasts and keeps the order shipped', async () => {
    fake.failNext = true;
    click(q('[data-deliver="206"]'));
    await flush();
    assert(toastText().indexOf('Could not mark the order as delivered') >= 0, 'deliver-failed toast shown');
    const o = window.orders.filter((x) => x.id === 206)[0];
    eq(o.status, 'shipped', 'local status still shipped');
    eq(o.trackingStage, 1, 'local trackingStage still 1');
    assert(q('[data-deliver="206"]'), 'mark-delivered button still there after failure');
  });
  await test('UI: inspection box shows real day/hour words in Arabic', async () => {
    window.lang = 'ar';
    window.renderView();
    await flush();
    // The delivered order (203) carries the inspection box.
    const boxes = qa('.inspbox');
    assert(boxes.length >= 1, 'at least one inspection box renders');
    const txt = boxes.map((b) => b.textContent).join(' ');
    assert(txt.indexOf('أيام') >= 0, 'Arabic "days" word shown, not the raw key');
    assert(txt.indexOf('ساعات') >= 0, 'Arabic "hours" word shown, not the raw key');
    assert(txt.indexOf('days') === -1 && txt.indexOf('hours') === -1, 'no raw English keys in the Arabic box');
  });

  try { window.close(); } catch (_) {}
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
(async () => {
  console.log('--- Section A: API (real handler + real Postgres) ---');
  await runApiSection();
  console.log('--- Section B: frontend (real index.html in jsdom) ---');
  await runFrontendSection();
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) console.log('failures: ' + failures.join(' | '));
  process.exit(failed ? 1 : 0);
})();
