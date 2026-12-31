// Jiro — pickup-order handover verification harness (migration 002).
// Run: node test_pickup.js  (from workspace/your_files/jiro-payment-deploy)
//
// What it proves:
//  A. API (api/orders.js, real handler + real Postgres):
//     - pickup-delivered: escrow_paid -> delivered for a PICKUP order,
//       by the BUYER (or an admin); sets delivered_at and
//       release_at = delivery + 5 days (the same window as shipped
//       orders, so confirm-receipt, the dispute window and the cron
//       all work unchanged)
//     - pickup-delivered by the seller or a stranger -> 403 not_a_party
//       (the seller must not release money to himself)
//     - pickup-delivered on a SHIPPING order -> 409 invalid_transition
//       (the transition is gated on delivery_method = 'pickup')
//     - ship on a pickup order without tracking -> 400 missing_tracking
//       (the old deadlock: a pickup order can never ship)
//     - second pickup-delivered -> 409 invalid_transition
//     - validation: bad action / bad order id / unknown order / no token
//       / invalid token
//     - can_transition probe: escrow_paid -> delivered true,
//       escrow_paid -> released false
//     - GET returns deliveryMethod 'pickup' for a pickup order
//     - dbCreateOrderRecord persists delivery_method from the checkout
//       payload ('pickup' | 'shipping' | missing -> 'ship')
//     - cron: selectDueOrders finds a delivered pickup order past
//       release_at; releaseOrderFromDb (stub pay) releases it once
//  B. Frontend (real index.html booted in jsdom, fetch mocked):
//     - buyer view: server pickup order at stage 0 shows the pickup
//       button (no trackingStage gate), no ship form, no simulate btn
//     - pickup posts {action:'pickup-delivered', orderId} and the card
//       becomes delivered (stage 3, releaseAt from the server); the
//       confirm-receipt button appears
//     - pickup failure: toast + local state unchanged
//     - seller view: no ship form / no ship button on a pickup order
//     - serverOrderToLocal + mergeServerOrders carry deliveryMethod
//     - local pickup order: no button at stage 0, button at stage 1,
//       local-only path posts nothing
//     - shipping server order: no pickup button
//
// API section guards (same as test_orders.js): runs ONLY with
// TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite creates
// only its own throwaway rows (fixed test UUIDs) and deletes them in
// `finally`. The frontend section needs jsdom and SKIPS when missing.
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
const LISTING = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TOKENS = {
  'token-buyer': { uid: BUYER, username: 'buyer1' },
  'token-seller': { uid: SELLER, username: 'seller1' },
  'token-stranger': { uid: STRANGER, username: 'stranger1' },
  'token-admin': { uid: ADMIN_UID, username: 'motasemhamed' },
};
function oid(n) { return 'c0000000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'f0000000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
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
  const pickup = (token, n) => post(token, { action: 'pickup-delivered', orderId: oid(n) });
  async function orderRow(n) {
    return pool.query('SELECT * FROM orders WHERE id = $1', [orow(n)]).then((r) => r.rows[0]);
  }

  // ---- seed ---------------------------------------------------------------
  async function seed() {
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER, 'buyer1', 'Buyer One', false, SELLER, 'seller1', 'Seller One', true, STRANGER, 'stranger1', 'Stranger One', false, ADMIN_UID, 'motasemhamed', 'Admin', false]);
    await pool.query('INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,100,102,$4,1,true) ON CONFLICT (id) DO NOTHING',
      [LISTING, SELLER, 'Test Lamp', 'testnet']);
    const mkOrder = async (n, status, opts) => {
      const o = Object.assign({ shippedAt: null, shipDeadlineAt: null, deliveredAt: null, releaseAt: null, method: 'pickup' }, opts || {});
      await pool.query(
        'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, shipped_at, ship_deadline_at, delivered_at, release_at, delivery_method) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT (id) DO NOTHING',
        [orow(n), oid(n), BUYER, SELLER, LISTING, status, 'testnet', 'pay-pickup-' + n, 102.6, 98,
         o.shippedAt ? iso(o.shippedAt) : null, o.shipDeadlineAt ? iso(o.shipDeadlineAt) : null,
         o.deliveredAt ? iso(o.deliveredAt) : null, o.releaseAt ? iso(o.releaseAt) : null, o.method]);
    };
    await mkOrder(1, 'escrow_paid', {}); // happy path: buyer pickup-delivered
    await mkOrder(2, 'escrow_paid', {}); // seller -> 403
    await mkOrder(3, 'escrow_paid', {}); // stranger -> 403
    await mkOrder(4, 'escrow_paid', {}); // admin -> 200
    await mkOrder(5, 'escrow_paid', { method: 'ship' }); // buyer pickup on shipping order -> 409
    await mkOrder(6, 'escrow_paid', {}); // ship without tracking -> 400
    await mkOrder(7, 'delivered', { shippedAt: NOW - 6 * D, deliveredAt: NOW - 6 * D, releaseAt: NOW - H }); // cron: due
    await mkOrder(8, 'escrow_paid', {}); // validation order
    await mkOrder(9, 'delivered', { shippedAt: NOW - H, deliveredAt: NOW - H, releaseAt: NOW + 4 * D }); // cron: not due
  }
  async function cleanup() {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(orow);
    await pool.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM payouts WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM order_items WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM orders WHERE id = ANY($1)', [ids]);
    // Children of the created orders first (FK), then the orders, then the
    // listing stub + users. Order matters: deleting the orders before their
    // order_items / escrow_events aborts the whole cleanup.
    await pool.query('DELETE FROM escrow_events WHERE order_id IN (SELECT id FROM orders WHERE pi_payment_id LIKE $1)', ['pay-pickup-create%']);
    await pool.query('DELETE FROM order_events WHERE order_id IN (SELECT id FROM orders WHERE pi_payment_id LIKE $1)', ['pay-pickup-create%']);
    await pool.query('DELETE FROM payouts WHERE order_id IN (SELECT id FROM orders WHERE pi_payment_id LIKE $1)', ['pay-pickup-create%']);
    await pool.query('DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE pi_payment_id LIKE $1)', ['pay-pickup-create%']);
    await pool.query('DELETE FROM orders WHERE pi_payment_id LIKE $1', ['pay-pickup-create%']);
    await pool.query('DELETE FROM listings WHERE id = $1', [LISTING]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER, SELLER, STRANGER, ADMIN_UID]]);
  }

  try {
    await cleanup();
    await seed();

    await test('API: pickup-delivered by the buyer moves a pickup order escrow_paid -> delivered with +5d release_at', async () => {
      const before = Date.now();
      const r = await pickup('token-buyer', 1);
      eq(r.statusCode, 200, 'status');
      eq(r.body.ok, true, 'ok');
      eq(r.body.status, 'delivered', 'response status');
      assert(r.body.deliveredAt, 'deliveredAt returned');
      assert(r.body.releaseAt, 'releaseAt returned');
      const row = await orderRow(1);
      eq(row.status, 'delivered', 'db status');
      assert(row.delivered_at, 'db delivered_at set');
      assert(row.release_at, 'db release_at set');
      const gap = new Date(row.release_at).getTime() - new Date(row.delivered_at).getTime();
      assert(Math.abs(gap - 5 * D) < 60 * 1000, 'release_at is delivered_at + 5 days, gap=' + gap);
      assert(new Date(row.delivered_at).getTime() >= before - 5000, 'delivered_at is now');
      const ev = await pool.query("SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND from_status = 'escrow_paid' AND to_status = 'delivered' AND actor_role = 'buyer'", [orow(1)]);
      eq(ev.rows[0].n, 1, 'one order_event recorded with actor buyer');
    });
    await test('API: second pickup-delivered is refused (409 invalid_transition)', async () => {
      const r = await pickup('token-buyer', 1);
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'invalid_transition', 'code');
    });
    await test('API: pickup-delivered by the seller is refused (403 not_a_party)', async () => {
      const r = await pickup('token-seller', 2);
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'not_a_party', 'code');
      eq((await orderRow(2)).status, 'escrow_paid', 'db status unchanged');
    });
    await test('API: pickup-delivered by a stranger is refused (403 not_a_party)', async () => {
      const r = await pickup('token-stranger', 3);
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'not_a_party', 'code');
    });
    await test('API: pickup-delivered by the admin succeeds', async () => {
      const r = await pickup('token-admin', 4);
      eq(r.statusCode, 200, 'status');
      eq((await orderRow(4)).status, 'delivered', 'db status');
    });
    await test('API: pickup-delivered on a shipping order is refused (409 invalid_transition)', async () => {
      const r = await pickup('token-buyer', 5);
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'invalid_transition', 'code');
      eq((await orderRow(5)).status, 'escrow_paid', 'db status unchanged');
    });
    await test('API: ship on a pickup order without tracking is refused (400 missing_tracking)', async () => {
      const r = await post('token-seller', { action: 'ship', orderId: oid(6), carrier: '', trackingNumber: '' });
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'missing_tracking', 'code');
      eq((await orderRow(6)).status, 'escrow_paid', 'db status unchanged');
    });
    await test('API: pickup-delivered validation — bad action / bad id / unknown / no token / invalid token', async () => {
      let r = await post('token-buyer', { action: 'pickup', orderId: oid(8) });
      eq(r.statusCode, 400, 'bad action status'); eq(r.body.error, 'bad_action', 'bad action code');
      r = await post('token-buyer', { action: 'pickup-delivered', orderId: 'not-a-uuid' });
      eq(r.statusCode, 400, 'bad id status'); eq(r.body.error, 'bad_order_id', 'bad id code');
      r = await post('token-buyer', { action: 'pickup-delivered', orderId: oid(99) });
      eq(r.statusCode, 404, 'unknown status'); eq(r.body.error, 'order_not_found', 'unknown code');
      r = await call({ method: 'POST', body: { action: 'pickup-delivered', orderId: oid(8) } });
      eq(r.statusCode, 401, 'no token status'); eq(r.body.error, 'missing_access_token', 'no token code');
      r = await post('token-nobody', { action: 'pickup-delivered', orderId: oid(8) });
      eq(r.statusCode, 401, 'bad token status'); eq(r.body.error, 'invalid_access_token', 'bad token code');
    });
    await test('API: can_transition probe — escrow_paid -> delivered true, escrow_paid -> released false', async () => {
      const yes = await fakeDb.canTransition(fakeDb, 'escrow_paid', 'delivered');
      const no = await fakeDb.canTransition(fakeDb, 'escrow_paid', 'released');
      const rel = await fakeDb.canTransition(fakeDb, 'delivered', 'released');
      eq(yes, true, 'escrow_paid -> delivered allowed');
      eq(no, false, 'escrow_paid -> released refused');
      eq(rel, true, 'delivered -> released allowed');
    });
    await test('API: GET returns deliveryMethod pickup for the pickup order', async () => {
      const r = await call({ method: 'GET', token: 'token-buyer', query: {} });
      eq(r.statusCode, 200, 'status');
      const o = (r.body.orders || []).filter((x) => x.serverOrderId === oid(1))[0];
      assert(o, 'pickup order present in GET');
      eq(o.deliveryMethod, 'pickup', 'deliveryMethod pickup');
      const s = (r.body.orders || []).filter((x) => x.serverOrderId === oid(5))[0];
      assert(s, 'shipping order present in GET');
      eq(s.deliveryMethod, 'ship', 'deliveryMethod ship');
    });
    await test('API: dbCreateOrderRecord persists delivery_method from the checkout payload', async () => {
      const mk = async (payId, method) => {
        const order = { listingId: LISTING, sellerUid: SELLER, displayPrice: 102.6, method: method, shipping: 0, insFee: 0 };
        const n = payId.slice(-1);
        const created = await lib.dbCreateOrderRecord(payId, BUYER, order, 102.6, 'd0000000-0000-4000-8000-00000000000' + n);
        assert(created && created.orderId, 'order created for ' + payId);
        const row = await pool.query('SELECT delivery_method FROM orders WHERE pi_payment_id = $1', [payId]);
        return row.rows[0].delivery_method;
      };
      eq(await mk('pay-pickup-create-1', 'pickup'), 'pickup', 'pickup persisted');
      eq(await mk('pay-pickup-create-2', 'shipping'), 'ship', 'shipping persisted');
      eq(await mk('pay-pickup-create-3', undefined), 'ship', 'missing method defaults to ship');
      eq(await mk('pay-pickup-create-4', 'courier'), 'ship', 'unknown method defaults to ship');
    });
    await test('API: cron selectDueOrders finds the due pickup order, skips the not-due one', async () => {
      const batch = await fakeDb.withTx(async (tx) => cron.selectDueOrders(tx, 'testnet', 10));
      const ids = batch.map((b) => b.id);
      assert(ids.indexOf(orow(7)) >= 0, 'due pickup order O7 in the batch');
      assert(ids.indexOf(orow(9)) === -1, 'not-due pickup order O9 not in the batch');
      assert(ids.indexOf(orow(1)) === -1, 'just-delivered pickup order O1 (window open) not in the batch');
    });
    await test('API: cron releaseOrderFromDb (stub pay) releases the due pickup order once', async () => {
      const stubPay = async ({ order }) => ({
        paymentId: 'stub-pay-' + String(order.id).slice(0, 8),
        txid: 'stub-txid-' + String(order.id).slice(0, 8),
      });
      const r = await cron.releaseOrderFromDb({ orderId: orow(7), pay: stubPay });
      eq(r.outcome, 'released', 'outcome');
      const row = await orderRow(7);
      eq(row.status, 'released', 'db status');
      const second = await cron.releaseOrderFromDb({ orderId: orow(7), pay: stubPay });
      eq(second.outcome, 'skipped', 'second run skipped');
      const nPaid = await pool.query(
        "SELECT count(*)::int AS n FROM payouts WHERE order_id = $1 AND kind = 'release' AND status = 'completed'",
        [orow(7)]);
      eq(nPaid.rows[0].n, 1, 'exactly one completed release payout (no double-pay)');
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

  // Fake orders server, answering like api/orders.js (pickup-aware).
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
    if (u.pathname === '/api/orders' && method === 'GET') {
      return ok({ ok: true, orders: [] });
    }
    if (u.pathname === '/api/orders' && method === 'POST') {
      if (fake.failNext) { fake.failNext = false; return err(500, 'server_error'); }
      const st = fake.state[body.orderId];
      if (!st) return err(404, 'order_not_found');
      if (body.action === 'pickup-delivered') {
        if (st.method !== 'pickup') return err(409, 'invalid_transition');
        if (st.status !== 'escrow_paid') return err(409, 'invalid_transition');
        st.status = 'delivered';
        return ok({ ok: true, orderId: body.orderId, status: 'delivered', carrier: null, trackingNumber: null, shippedAt: null, shipDeadlineAt: null, deliveredAt: new Date().toISOString(), releaseAt: new Date(Date.now() + 5 * D).toISOString() });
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
  const posts = () => fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders');

  // Sign in as the BUYER (the pickup button is buyer-only).
  window.profile = { name: 'Buyer One', piUsername: 'buyer1', piUid: BUYER, role: 'buyer' };
  window.piAuth = { uid: BUYER, username: 'buyer1' };
  window.piAccessToken = 'token-buyer';

  window.listings = [{
    id: 1, title: 'Test Lamp', pricePi: 100, category: 'home', condition: 'used',
    sellerName: 'Seller One', sellerUid: SELLER, governorate: 'Cairo', city: 'Cairo',
    description: 'A test lamp', defects: 'None', createdAt: NOW - D, sharedPhoto: true,
  }];
  const OS1 = 'e2000001-0000-4000-8000-000000000001';
  const OS2 = 'e2000002-0000-4000-8000-000000000002';
  const OS3 = 'e2000003-0000-4000-8000-000000000003';
  fake.state[OS1] = { status: 'escrow_paid', method: 'pickup' };
  fake.state[OS2] = { status: 'escrow_paid', method: 'pickup' };
  fake.state[OS3] = { status: 'escrow_paid', method: 'shipping' };
  function mkLocalOrder(id, status, serverId, stage, method) {
    return {
      id, listingId: 1, listingTitle: 'Test Lamp', paymentId: 'pay-local-' + id,
      createdAt: NOW - D, displayPrice: 102.6, buyerFee: 2.6, shippingPi: 0, taxPi: 0, totalPi: 102.6,
      status, trackingStage: stage, serverOrderId: serverId || null,
      buyerName: 'Buyer One', buyerUid: BUYER, sellerUid: SELLER, method: method || 'shipping',
      deliveredAt: status === 'delivered' ? NOW - D : null, releaseAt: status === 'delivered' ? NOW + 4 * D : null,
    };
  }
  window.orders = [
    mkLocalOrder(301, 'escrow_paid', OS1, 0, 'pickup'), // server pickup, stage 0 (the old deadlock)
    mkLocalOrder(302, 'escrow_paid', OS2, 0, 'pickup'), // server pickup, failure case
    mkLocalOrder(303, 'escrow_paid', OS3, 0, 'shipping'), // server shipping: no pickup button
    mkLocalOrder(304, 'escrow_paid', null, 0, 'pickup'), // local pickup, stage 0: no button (old gate)
    mkLocalOrder(305, 'escrow_paid', null, 1, 'pickup'), // local pickup, stage 1: button, local-only path
  ];
  window.view = { name: 'orders' };
  window.renderView();
  await flush();

  await test('UI: buyer sees the pickup button on a server pickup order at stage 0, no ship form, no simulate button', async () => {
    assert(q('[data-pickup="301"]'), 'pickup button exists at stage 0');
    assert(!q('#dp-carrier-301'), 'no carrier input on a pickup order');
    assert(!q('[data-ship="301"]'), 'no ship button on a pickup order');
    assert(!q('[data-advance="301"]'), 'no simulate button on a server order');
  });
  await test('UI: pickup posts {action pickup-delivered, orderId} and the card becomes delivered with server releaseAt', async () => {
    const before = posts().length;
    click(q('[data-pickup="301"]'));
    await flush();
    const ps = posts();
    eq(ps.length, before + 1, 'exactly one POST');
    eq(ps[ps.length - 1].body.action, 'pickup-delivered', 'POST action');
    eq(ps[ps.length - 1].body.orderId, OS1, 'POST orderId');
    assert(!q('[data-pickup="301"]'), 'pickup button gone after handover');
    const o = window.orders.filter((x) => x.id === 301)[0];
    eq(o.status, 'delivered', 'local status delivered');
    eq(o.trackingStage, 3, 'local trackingStage 3');
    assert(o.releaseAt && o.releaseAt > Date.now(), 'local releaseAt set from the server');
    assert(o.releaseAt - Date.now() > 4 * D, 'releaseAt is ~5 days out, not immediate');
    assert(q('[data-confirm="301"]'), 'confirm-receipt button appears after delivery');
  });
  await test('UI: pickup failure toasts and keeps local state escrow_paid', async () => {
    fake.failNext = true;
    const before = posts().length;
    click(q('[data-pickup="302"]'));
    await flush();
    eq(posts().length, before + 1, 'one POST was attempted');
    assert(toastText().indexOf('Could not mark the order as delivered') >= 0, 'deliver-failed toast shown');
    const o = window.orders.filter((x) => x.id === 302)[0];
    eq(o.status, 'escrow_paid', 'local status still escrow_paid');
    eq(o.trackingStage, 0, 'local trackingStage still 0');
    assert(q('[data-pickup="302"]'), 'pickup button still there after failure');
  });
  await test('UI: seller sees no ship form / no ship button on a server pickup order', async () => {
    window.profile = { name: 'Seller One', piUsername: 'seller1', piUid: SELLER, role: 'seller' };
    window.piAuth = { uid: SELLER, username: 'seller1' };
    window.piAccessToken = 'token-seller';
    window.renderView();
    await flush();
    assert(!q('#dp-carrier-301'), 'no carrier input for the seller on a pickup order');
    assert(!q('[data-ship="301"]'), 'no ship button for the seller on a pickup order');
    assert(!q('[data-pickup="301"]'), 'no pickup button for the seller (buyer-only)');
    // Back to the buyer for the remaining tests.
    window.profile = { name: 'Buyer One', piUsername: 'buyer1', piUid: BUYER, role: 'buyer' };
    window.piAuth = { uid: BUYER, username: 'buyer1' };
    window.piAccessToken = 'token-buyer';
    window.renderView();
    await flush();
  });
  await test('UI: serverOrderToLocal + mergeServerOrders carry deliveryMethod pickup; shipping stays shipping', async () => {
    const built = window.serverOrderToLocal({
      serverOrderId: 'e2000009-0000-4000-8000-000000000009', listingId: 1, listingTitle: 'Test Lamp',
      buyerUid: BUYER, sellerUid: SELLER, status: 'escrow_paid', amountTotal: 102.6, amountSeller: 98,
      shipping: 0, buyerFee: 2.6, insurance: 0, discount: 0, deliveryMethod: 'pickup',
      trackingCarrier: null, trackingNumber: null, shippedAt: null, shipDeadlineAt: null,
      deliveredAt: null, releaseAt: null, createdAt: new Date(NOW - D).toISOString(), paymentId: 'pay-x',
    });
    eq(built.method, 'pickup', 'fresh server pickup order has method pickup');
    const builtShip = window.serverOrderToLocal({
      serverOrderId: 'e2000008-0000-4000-8000-000000000008', listingId: 1, listingTitle: 'Test Lamp',
      buyerUid: BUYER, sellerUid: SELLER, status: 'escrow_paid', amountTotal: 102.6, amountSeller: 98,
      shipping: 0.6, buyerFee: 2.6, insurance: 0, discount: 0, deliveryMethod: 'ship',
      trackingCarrier: null, trackingNumber: null, shippedAt: null, shipDeadlineAt: null,
      deliveredAt: null, releaseAt: null, createdAt: new Date(NOW - D).toISOString(), paymentId: 'pay-y',
    });
    eq(builtShip.method, 'shipping', 'fresh server shipping order has method shipping');
    // Merge onto an existing local order (seller device pulling the order).
    const before = window.orders.length;
    window.mergeServerOrders([{
      serverOrderId: OS1, listingId: 1, listingTitle: 'Test Lamp',
      buyerUid: BUYER, sellerUid: SELLER, status: 'delivered', amountTotal: 102.6, amountSeller: 98,
      shipping: 0, buyerFee: 2.6, insurance: 0, discount: 0, deliveryMethod: 'pickup',
      trackingCarrier: null, trackingNumber: null, shippedAt: null, shipDeadlineAt: null,
      deliveredAt: new Date(NOW).toISOString(), releaseAt: new Date(NOW + 5 * D).toISOString(),
      createdAt: new Date(NOW - D).toISOString(), paymentId: 'pay-local-301',
    }]);
    eq(window.orders.length, before, 'merge updates in place, adds nothing');
    const o = window.orders.filter((x) => x.id === 301)[0];
    eq(o.method, 'pickup', 'merged order keeps method pickup');
    eq(o.status, 'delivered', 'merged order takes server status');
  });
  await test('UI: local pickup order shows no button at stage 0, button at stage 1, local path posts nothing', async () => {
    assert(!q('[data-pickup="304"]'), 'no pickup button on a local pickup order at stage 0');
    assert(q('[data-pickup="305"]'), 'pickup button exists on a local pickup order at stage 1');
    const before = posts().length;
    click(q('[data-pickup="305"]'));
    await flush();
    eq(posts().length, before, 'local-only path posts nothing to the server');
    const o = window.orders.filter((x) => x.id === 305)[0];
    eq(o.status, 'delivered', 'local status delivered');
    eq(o.trackingStage, 3, 'local trackingStage 3');
  });
  await test('UI: shipping server order shows no pickup button', async () => {
    assert(!q('[data-pickup="303"]'), 'no pickup button on a shipping order');
    // The ship button is the seller's; the buyer sees the cancel button
    // instead — the point is the pickup button is absent for shipping.
    assert(!q('#dp-carrier-303'), 'no carrier input for the buyer on a shipping order');
  });
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------
(async () => {
  console.log('--- Section A: API (real Postgres) ---');
  await runApiSection();
  console.log('--- Section B: frontend (real index.html in jsdom) ---');
  await runFrontendSection();
  console.log('----------------------------------------');
  console.log('PASS: ' + passed + '  FAIL: ' + failed + '  SKIP: ' + skipped);
  if (failures.length) console.log('failures:\n - ' + failures.join('\n - '));
  process.exit(failed ? 1 : 0);
})();
