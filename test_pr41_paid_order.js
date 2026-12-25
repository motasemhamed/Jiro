// Jiro — PR #41 paid-without-order + confirm dialog verification harness.
// Run: node test_pr41_paid_order.js  (from workspace/your_files/jiro-pr41-paid-order-scratch)
//
// What it proves (audit #2 P0s, 2026-12-02):
//   D3-12/B2-03 — paid-without-order: a Pi payment completed but the
//     server order write failed (or the listing sold in the same instant).
//     The recovery backfills it: replay returns a REAL server order id,
//     the recover action creates the order (or refunds when the listing
//     is gone), the W1 self-heal stores a completed record that never
//     landed, and the cron sweep heals leftovers. Every case is ledgered
//     (paid_without_order, migration 005). A listing_sold refund never
//     re-activates the other buyer's listing.
//   P0-13 — confirm dialog: the confirm-receipt button no longer releases
//     escrow in one tap — a dialog asks first (Cancel focused), and a
//     missing delivery proof toasts instead of doing nothing silently.
//     Payment errors that mean "Pi already took the money" never fall
//     through to payFailed ("nothing was charged").
//
// Section A (frontend) needs only jsdom — no Postgres. Section B (API)
// needs TEST_DATABASE_URL (a throwaway DB: the suite creates only its own
// rows with fixed test UUIDs and deletes them in `finally`). It NEVER reads
// DATABASE_URL. All paths are __dirname-based (no /home/hatch absolute
// SITE — PR #39 fixed that bug; do not reintroduce it).
'use strict';

const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, 'jiro-site');
const HTML_PATH = path.join(SITE, 'index.html');
const MIGRATION_005 = path.join(__dirname, 'plan-b', 'migrations', '005-paid-without-order.sql');

let passed = 0, failed = 0, skipped = 0;
const failures = [];
function ok(cond, label, extra) {
  if (cond) { passed++; console.log('PASS  ' + label); }
  else { failed++; failures.push(label); console.log('FAIL  ' + label + (extra !== undefined ? '  [' + JSON.stringify(extra) + ']' : '')); }
}
async function test(name, fn) {
  try { await fn(); ok(true, name); }
  catch (e) { ok(false, name, String((e && e.message) || e)); }
}
function eq(a, b, label) { if (a !== b) throw new Error(label + ': expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a)); }
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
const NEW_KEYS = ['xConfirmReleaseTitle', 'xConfirmReleaseBody', 'xConfirmReleaseYes',
  'xConfirmReleaseNo', 'xNoDeliveryProof', 'xPaidNoOrder', 'xSoldRefunded'];
const BUYER = 'b4110001-0001-4001-8001-000000000001';
const SELLER = 'b4110003-0003-4003-8003-000000000003';

// ---------------------------------------------------------------------------
// Section A — frontend (no DB)
// ---------------------------------------------------------------------------
async function runFrontendSection() {
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(path.join(__dirname, 'harness-deps', 'node_modules', 'jsdom')).JSDOM; }
    catch (e2) { console.log('SKIP  frontend section: jsdom not found.'); skipped++; return; }
  }
  const html = fs.readFileSync(HTML_PATH, 'utf-8');

  // Fake backend for piBackendPost: mine + approve + complete.
  const fake = { calls: [], mine: [], completeMode: 'ok', recoverMode: 'order_created' };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    fake.calls.push({ method, path: u.pathname, body });
    const okResp = (obj) => Promise.resolve({
      ok: true, status: 200, headers: { get: () => null },
      json: async () => obj, text: async () => JSON.stringify(obj),
    });
    const errResp = (status, obj) => Promise.resolve({
      ok: false, status, headers: { get: () => null },
      json: async () => obj, text: async () => JSON.stringify(obj),
    });
    if (u.pathname === '/api/payments/approve') return okResp({ ok: true });
    if (u.pathname === '/api/payments/mine' && method === 'POST') return okResp({ ok: true, payments: fake.mine });
    if (u.pathname === '/api/payments/complete' && method === 'POST') {
      if (body && body.action === 'recover') {
        if (fake.recoverMode === 'order_created') return okResp({ ok: true, recovered: 'order_created', serverOrderId: 'srv-fake-1', verified: { identifier: body.paymentId, amount: 102.6, user_uid: BUYER } });
        if (fake.recoverMode === 'refunded') return okResp({ ok: true, recovered: 'refunded', serverOrderId: 'srv-fake-2', refundPaymentId: 'pay-ref-1' });
        if (fake.recoverMode === 'already') return okResp({ ok: true, recovered: 'already', serverOrderId: 'srv-fake-3', verified: { identifier: body.paymentId, amount: 102.6, user_uid: BUYER } });
        return errResp(502, { ok: false, error: 'db_order_create_failed' });
      }
      if (fake.completeMode === 'db_failed') return errResp(502, { ok: false, error: 'db_order_create_failed' });
      if (fake.completeMode === 'sold') return errResp(409, { ok: false, error: 'listing_sold', refundPending: true });
      if (fake.completeMode === 'bad_request') return errResp(400, { ok: false, error: 'missing_order' });
      return okResp({ ok: true, verified: { identifier: body.paymentId, amount: 102.6, user_uid: BUYER }, serverOrderId: 'srv-ok-1' });
    }
    return errResp(404, { ok: false, error: 'not_found' });
  }

  const dom = new JSDOM(html, {
    url: 'https://jiro-site-eta.vercel.app/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, }));
      window.Pi = {
        init: async () => ({}),
        authenticate: async () => ({ user: { username: 'buyer1', uid: BUYER }, accessToken: 'token-buyer' }),
        createPayment: () => { throw new Error('no Pi in test'); },
      };
      window.fetch = fakeFetch;
      window.Element.prototype.scrollIntoView = () => {};
    },
  });
  const w = dom.window;
  const document = w.document;
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 8; i++) await tick(15); };
  const q = (sel, root) => (root || document).querySelector(sel);
  const click = (el) => { el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true })); };
  const toastText = () => { const el = document.getElementById('toast'); return el ? el.textContent : ''; };

  await test('(a1) all 7 new keys exist non-empty in all 10 languages', async () => {
    for (const lang of LANGS) {
      for (const key of NEW_KEYS) {
        const v = w.STRINGS[lang] && w.STRINGS[lang][key];
        assert(typeof v === 'string' && v.length > 0, key + ' exists in ' + lang);
      }
    }
  });

  await test('(a2) i18n key count is now 937 per language (900 + 4 PR #43 review keys + 2 PR #47 Blob keys + 1 PR #48 overdue key + 1 PR #49 deliver-no-tracking key + 3 PR #50 saved-on-device keys + 4 PR #56 consent keys + 7 PR #57 health keys + 1 PR #59 demo key + 1 PR #60 welcome-back key + 1 PR #61 A2U key + 5 PR #64 verification keys + 7 later keys (2 PR #66 + 4 midpoint + 1 xNoReviews audit))', async () => {
    for (const lang of LANGS) {
      eq(Object.keys(w.STRINGS[lang] || {}).length, 937, 'key count in ' + lang);
    }
  });

  await test('(a3) payErrorText: paid-without-order errors never say "nothing was charged"', async () => {
    const en = w.STRINGS.en;
    const mkErr = (status, error, extra) => {
      const e = new Error('PI_BACKEND_ERROR'); e.status = status; e.data = Object.assign({ error }, extra || {}); return e;
    };
    eq(w.payErrorText(mkErr(502, 'db_order_create_failed')), en.xPaidNoOrder, 'db_order_create_failed -> xPaidNoOrder');
    eq(w.payErrorText(mkErr(502, 'db_completed_record_failed')), en.xPaidNoOrder, 'db_completed_record_failed -> xPaidNoOrder');
    eq(w.payErrorText(mkErr(502, 'no_order_payload')), en.xPaidNoOrder, 'no_order_payload -> xPaidNoOrder');
    eq(w.payErrorText(mkErr(502, 'refund_failed')), en.xPaidNoOrder, 'refund_failed -> xPaidNoOrder');
    const refunded = mkErr(409, 'listing_sold', { refundPending: true }); refunded.recovered = 'refunded';
    eq(w.payErrorText(refunded), en.xSoldRefunded, 'listing_sold + recovered refunded -> xSoldRefunded');
    eq(w.payErrorText(mkErr(409, 'listing_sold', { refunded: true })), en.xSoldRefunded, 'listing_sold + data.refunded -> xSoldRefunded');
    eq(w.payErrorText(mkErr(409, 'listing_sold', { refundPending: true })), en.zOversold, 'listing_sold + refundPending -> zOversold');
    eq(w.payErrorText(mkErr(409, 'listing_sold')), en.zAlreadySold, 'plain listing_sold -> zAlreadySold');
    assert(w.payErrorText(mkErr(502, 'db_order_create_failed')) !== en.payFailed, 'not payFailed');
  });

  // ---- confirm dialog: render a delivered order as the buyer ------------
  function deliveredOrder(id, proof) {
    return {
      id, listingId: 1, listingTitle: 'Test Camera', paymentId: 'pay-a4-' + id,
      createdAt: Date.now() - 86400000, displayPrice: 102, buyerFee: 2, shippingPi: 0.6, taxPi: 0, totalPi: 102.6,
      status: 'delivered', trackingStage: 3, serverOrderId: 'srv-a4-' + id,
      buyerName: 'Buyer One', buyerUid: BUYER, sellerUid: SELLER, method: 'shipping',
      deliveryProof: proof, sellerPrice: 100, sellerPayout: 98,
      deliveredAt: Date.now() - 86400000, releaseAt: Date.now() + 4 * 86400000,
    };
  }
  w.profile = { name: 'Buyer One', piUsername: 'buyer1', piUid: BUYER, role: 'buyer' };
  w.piAuth = { uid: BUYER, username: 'buyer1' };
  w.piAccessToken = 'token-buyer';
  let releaseCalls = [];
  w.tryReleaseEscrow = function (o, mode) { releaseCalls.push({ id: o.id, mode }); return Promise.resolve(true); };
  w.orders = [deliveredOrder(301, { carrier: 'Aramex', trackingNo: 'TRK-301' })];
  w.view = { name: 'orders' };
  w.renderView();
  await flush();

  await test('(a4) confirm dialog: tap shows the dialog, release waits for Confirm; Cancel moves nothing', async () => {
    assert(q('[data-confirm="301"]'), 'confirm button renders on a delivered order');
    eq(q('#releaseConfirmOverlay').style.display, 'none', 'dialog hidden before the tap');
    click(q('[data-confirm="301"]'));
    await flush();
    eq(q('#releaseConfirmOverlay').style.display, 'flex', 'dialog appears on tap');
    eq(releaseCalls.length, 0, 'tryReleaseEscrow NOT called before Confirm');
    assert(q('#releaseConfirmAmount').textContent.indexOf('98') >= 0, 'dialog shows the seller payout (98)');
    eq(document.activeElement, q('#releaseConfirmNo'), 'focus lands on Cancel, not Confirm');
    click(q('#releaseConfirmYes'));
    await flush();
    eq(releaseCalls.length, 1, 'tryReleaseEscrow called once after Confirm');
    eq(releaseCalls[0].mode, 'confirm', 'confirm mode passed through');
    eq(q('#releaseConfirmOverlay').style.display, 'none', 'dialog hides after Confirm');
    // Second tap -> Cancel: nothing moves.
    click(q('[data-confirm="301"]'));
    await flush();
    eq(q('#releaseConfirmOverlay').style.display, 'flex', 'dialog appears on the second tap');
    click(q('#releaseConfirmNo'));
    await flush();
    eq(releaseCalls.length, 1, 'tryReleaseEscrow still once after Cancel');
    eq(q('#releaseConfirmOverlay').style.display, 'none', 'dialog hides after Cancel');
    // X button also cancels.
    click(q('[data-confirm="301"]'));
    await flush();
    click(q('#releaseConfirmX'));
    await flush();
    eq(releaseCalls.length, 1, 'tryReleaseEscrow still once after X');
  });

  await test('(a5) missing delivery proof: tap toasts instead of doing nothing silently', async () => {
    w.orders = [deliveredOrder(302, null)];
    w.renderView();
    await flush();
    assert(q('[data-confirm="302"]'), 'confirm button still renders without proof');
    releaseCalls = [];
    click(q('[data-confirm="302"]'));
    await flush();
    eq(releaseCalls.length, 0, 'no release attempted');
    eq(q('#releaseConfirmOverlay').style.display, 'none', 'dialog does not open without proof');
    assert(toastText().indexOf(w.STRINGS.en.xNoDeliveryProof) >= 0, 'toast explains the missing proof, got: ' + toastText());
  });

  // ---- piPay catch recovery ----------------------------------------------
  function stubCreatePayment() {
    w.Pi.createPayment = function (payment, callbacks) {
      setTimeout(function () {
        Promise.resolve(callbacks.onReadyForServerApproval('pay-a6-1')).then(function () {
          // The SDK-side promise may reject (piPay rejects to its caller
          // separately via done/fail) — swallow it here so the harness
          // does not crash on an unhandled rejection.
          Promise.resolve(callbacks.onReadyForServerCompletion('pay-a6-1', 'tx-a6-1')).catch(function () {});
        });
      }, 0);
    };
  }
  function recoverCalls() {
    return fake.calls.filter((c) => c.path === '/api/payments/complete' && c.body && c.body.action === 'recover');
  }

  await test('(a6) piPay: /complete 502 -> recover order_created heals the purchase transparently', async () => {
    fake.calls = [];
    fake.completeMode = 'db_failed';
    fake.recoverMode = 'order_created';
    stubCreatePayment();
    const res = await w.piPay(102.6, 'Jiro order: Test', function () {}, { listingId: 'b411d000-0000-4000-8000-000000000001', sellerUid: SELLER, displayPrice: 100, shipping: 0.6 });
    eq(res.serverOrderId, 'srv-fake-1', 'piPay resolves with the recovered server order id');
    eq(res.paymentId, 'pay-a6-1', 'payment id carried through');
    eq(recoverCalls().length, 1, 'exactly one recover call');
  });

  await test('(a7) piPay: /complete 409 listing_sold -> recover refunded -> error carries refunded, text says refunded', async () => {
    fake.calls = [];
    fake.completeMode = 'sold';
    fake.recoverMode = 'refunded';
    stubCreatePayment();
    let err = null;
    try {
      await w.piPay(102.6, 'Jiro order: Test', function () {}, { listingId: 'b411d000-0000-4000-8000-000000000002', sellerUid: SELLER, displayPrice: 100, shipping: 0.6 });
    } catch (e) { err = e; }
    assert(err, 'piPay rejects when the refund lands');
    eq(err.recovered, 'refunded', 'error is marked recovered=refunded');
    eq(w.payErrorText(err), w.STRINGS.en.xSoldRefunded, 'payErrorText says the payment was refunded');
  });

  await test('(a8) piPay: /complete 400 does NOT trigger a recover call', async () => {
    fake.calls = [];
    fake.completeMode = 'bad_request';
    fake.recoverMode = 'order_created';
    stubCreatePayment();
    let err = null;
    try {
      await w.piPay(102.6, 'Jiro order: Test', function () {}, { listingId: 'b411d000-0000-4000-8000-000000000003', sellerUid: SELLER, displayPrice: 100, shipping: 0.6 });
    } catch (e) { err = e; }
    assert(err, 'piPay rejects on a validation error');
    eq(recoverCalls().length, 0, 'no recover call for a 400');
    eq(err.data && err.data.error, 'missing_order', 'original error preserved');
  });

  // ---- recoverPaidOrders ---------------------------------------------------
  await test('(a9) recoverPaidOrders: server backfill runs first, local order carries the REAL server order id', async () => {
    fake.calls = [];
    fake.mine = [{
      identifier: 'pay-a9-1', amount: 102.6, memo: 'Jiro order: Test Camera',
      sellerPrice: 100, sellerPayout: 98, sellerUid: SELLER,
      listingId: 'b411d000-0000-4000-8000-000000000009', serverOrderId: null, txid: 'tx-a9-1',
    }];
    fake.recoverMode = 'order_created';
    w.orders = [];
    const n = await w.recoverPaidOrders('buyer1');
    eq(n, 1, 'one order rebuilt');
    eq(w.orders.length, 1, 'one local order');
    eq(w.orders[0].serverOrderId, 'srv-fake-1', 'local order carries the REAL server order id');
    eq(w.orders[0].paymentId, 'pay-a9-1', 'payment id attached');
    eq(recoverCalls().length, 1, 'recover action was called for the payment');
  });

  await test('(a10) recoverPaidOrders: a refunded payment is never rebuilt locally, and toasts refunded', async () => {
    fake.calls = [];
    fake.mine = [{
      identifier: 'pay-a10-1', amount: 102.6, memo: 'Jiro order: Test Camera',
      sellerPrice: 100, sellerPayout: 98, sellerUid: SELLER,
      listingId: 'b411d000-0000-4000-8000-000000000010', serverOrderId: null, txid: 'tx-a10-1',
    }];
    fake.recoverMode = 'refunded';
    w.orders = [];
    const n = await w.recoverPaidOrders('buyer1');
    eq(n, 0, 'zero orders rebuilt for a refunded payment');
    eq(w.orders.length, 0, 'no local order for the refunded payment');
    assert(toastText().indexOf(w.STRINGS.en.xSoldRefunded) >= 0, 'toast says the payment was refunded, got: ' + toastText());
  });
}

// ---------------------------------------------------------------------------
// Section B — API (Postgres)
// ---------------------------------------------------------------------------
const BUYER1 = 'b4110001-0001-4001-8001-000000000001';
const BUYER2 = 'b4110002-0002-4002-8002-000000000002';
const SELLER41 = 'b4110003-0003-4003-8003-000000000003';
const RUN41 = 'pr41';

function lid(n) { return 'b411d000-0000-4000-8000-' + String(n).padStart(12, '0'); }
function oid(n) { return 'b411e000-0000-4000-8000-' + String(n).padStart(12, '0'); }
function payid(n) { return 'pay-pr41-' + n; }

async function runApiSection() {
  const TEST_URL = process.env.TEST_DATABASE_URL;
  if (!TEST_URL) {
    console.log('SKIP  API sections: TEST_DATABASE_URL is not set (see header).');
    skipped++;
    return;
  }
  if (TEST_URL.indexOf('neon.tech') === -1 && !process.env.TEST_ALLOW_NON_NEON) {
    console.log('SKIP  API sections: TEST_DATABASE_URL is not a Neon URL and TEST_ALLOW_NON_NEON is not set.');
    skipped++;
    return;
  }
  let pg;
  try { pg = require('pg'); }
  catch (e) {
    try { pg = require(path.join(__dirname, 'harness-deps', 'node_modules', 'pg')); }
    catch (e2) { console.log('SKIP  API sections: pg module not found (npm install pg).'); skipped++; return; }
  }
  const { Pool } = pg;
  const pool = new Pool({ connectionString: TEST_URL });
  process.env.DATABASE_URL = TEST_URL;
  process.env.PI_API_KEY = process.env.PI_API_KEY || 'test-dummy-pi-key';
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));

  // Migration 005 (paid_without_order ledger + is_refund_shell) — the
  // suite applies it so the ledger assertions can run; idempotent.
  await pool.query(fs.readFileSync(MIGRATION_005, 'utf-8'));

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
    payoutLedgerTotal: async (origPaymentId) => {
      const r = await pool.query('SELECT payout_ledger_total($1, $2) AS total', [origPaymentId, realDb.network()]);
      return Number((r.rows[0] && r.rows[0].total) || 0);
    },
  };
  const dbPath = require.resolve(path.join(SITE, 'api', 'payments', '_db.js'));
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
  const lib = require(path.join(SITE, 'api', 'payments', '_lib.js'));
  const releaseDb = require(path.join(SITE, 'api', 'payments', '_release.js'));
  const completeHandler = require(path.join(SITE, 'api', 'payments', 'complete.js'));
  const incompleteHandler = require(path.join(SITE, 'api', 'payments', 'incomplete.js'));
  const origPiGetPayment = lib.piGetPayment;
  const origPiGetMe = lib.piGetMe;
  const origVerifyUserPayment = lib.verifyUserPayment;
  const origStoreCompletedRecord = lib.storeCompletedRecord;

  const NOW = Date.now();
  const H = 3600 * 1000, D = 24 * H;
  const iso = (ms) => new Date(ms).toISOString();

  async function seedUsers() {
    await pool.query(
      'INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER1, 'buyer-one', 'Buyer One', false, BUYER2, 'buyer-two', 'Buyer Two', false, SELLER41, 'seller1', 'Seller One', true]);
  }
  async function seedListing(n, status) {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        'INSERT INTO listings (id, seller_uid, title, description, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,100,102,$7,1,true) ON CONFLICT (id) DO NOTHING',
        [lid(n), SELLER41, 'PR41 Test Item ' + n, 'A test item', 'electronics', 'used', 'testnet']);
      if (status && status !== 'active') {
        await pool.query('UPDATE listings SET status = $2 WHERE id = $1', [lid(n), status]);
      }
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function listingStatus(n) {
    const r = await pool.query('SELECT status FROM listings WHERE id = $1', [lid(n)]);
    return r.rows[0] && r.rows[0].status;
  }
  async function orderByPayment(pid) {
    const r = await pool.query('SELECT * FROM orders WHERE pi_payment_id = $1', [pid]);
    return r.rows[0] || null;
  }
  async function paymentRow(pid) {
    const r = await pool.query('SELECT * FROM payments WHERE pi_payment_id = $1', [pid]);
    return r.rows[0] || null;
  }
  async function ledgerRow(pid) {
    const r = await pool.query('SELECT * FROM paid_without_order WHERE pi_payment_id = $1', [pid]);
    return r.rows[0] || null;
  }
  async function payoutsForPayment(pid) {
    const r = await pool.query("SELECT p.* FROM payouts p JOIN orders o ON o.id = p.order_id WHERE o.pi_payment_id = $1 ORDER BY p.created_at ASC", [pid]);
    return r.rows;
  }
  async function itemsForOrder(orderId) {
    const r = await pool.query('SELECT * FROM order_items WHERE order_id = $1 ORDER BY listing_id', [orderId]);
    return r.rows;
  }
  function singleOrder(n) {
    return { listingId: lid(n), sellerUid: SELLER41, displayPrice: 102, shipping: 0.6 };
  }
  // Seed a payments row the way approve.js leaves it (approved + payload),
  // or the way a completed payment looks (completed + payload + txid).
  async function seedPayment(pid, buyerUid, order, amount, status) {
    await pool.query(
      'INSERT INTO payments (pi_payment_id, payer_uid, amount_pi, status, network, order_payload, txid, completed_at) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8) ' +
      'ON CONFLICT (pi_payment_id) DO UPDATE SET status = EXCLUDED.status, order_payload = EXCLUDED.order_payload, txid = EXCLUDED.txid, completed_at = EXCLUDED.completed_at',
      [pid, buyerUid, amount, status, 'testnet', JSON.stringify(order), status === 'completed' ? 'tx-' + pid : null, status === 'completed' ? iso(NOW) : null]);
  }
  function completedDto(pid, buyerUid, amount) {
    return {
      identifier: pid, amount, user_uid: buyerUid, memo: '', direction: 'user_to_app', network: 'testnet',
      transaction: { txid: 'tx-' + pid },
      status: { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false },
    };
  }
  function fakeReq(o) {
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.7.0.9' }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  function stubPiForComplete(buyerUid, pid, amount) {
    lib.piGetMe = async () => ({ uid: buyerUid, username: buyerUid === BUYER1 ? 'buyer-one' : 'buyer-two' });
    lib.verifyUserPayment = async () => ({ ok: true, payment: completedDto(pid, buyerUid, amount) });
    lib.piGetPayment = async () => completedDto(pid, buyerUid, amount);
  }
  function restorePiStubs() {
    lib.piGetPayment = origPiGetPayment;
    lib.piGetMe = origPiGetMe;
    lib.verifyUserPayment = origVerifyUserPayment;
    lib.storeCompletedRecord = origStoreCompletedRecord;
  }

  async function cleanAll() {
    const made = await pool.query("SELECT id FROM orders WHERE pi_payment_id LIKE $1", ['pay-pr41-%']);
    const allIds = made.rows.map((r) => r.id);
    if (allIds.length) {
      await pool.query('DELETE FROM payouts WHERE order_id = ANY($1)', [allIds]);
      await pool.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [allIds]);
      await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [allIds]);
      await pool.query('DELETE FROM disputes WHERE order_id = ANY($1)', [allIds]);
      await pool.query('DELETE FROM order_items WHERE order_id = ANY($1)', [allIds]);
      await pool.query('DELETE FROM orders WHERE id = ANY($1)', [allIds]);
    }
    await pool.query('DELETE FROM paid_without_order WHERE pi_payment_id LIKE $1', ['pay-pr41-%']);
    await pool.query('DELETE FROM payments WHERE pi_payment_id LIKE $1', ['pay-pr41-%']);
    await pool.query('DELETE FROM listings WHERE id = ANY($1)', [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(lid)]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER1, BUYER2, SELLER41]]);
  }

  try {
    await cleanAll();
    await seedUsers();

    // ---- (b1) D3-12 replay backfill --------------------------------------
    await test('(b1) replay of a completed payment with no order creates the order + returns a REAL server order id', async () => {
      await seedListing(1, 'active');
      await seedPayment(payid('b1'), BUYER1, singleOrder(1), 102.6, 'completed');
      stubPiForComplete(BUYER1, payid('b1'), 102.6);
      const savedFetch = global.fetch;
      global.fetch = async () => ({ ok: true, json: async () => ({}), text: async () => ('') });
      try {
        const req = fakeReq({ method: 'POST', token: 'token-buyer1', body: { paymentId: payid('b1'), txid: 'tx-' + payid('b1'), order: singleOrder(1) } });
        const res = fakeRes();
        await completeHandler(req, res);
        eq(res.statusCode, 200, 'status is 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
        assert(res.body && res.body.serverOrderId, 'serverOrderId is a real id, not null');
        const ord = await orderByPayment(payid('b1'));
        assert(ord, 'orders row exists');
        eq(ord.server_order_id, res.body.serverOrderId, 'returned id matches the orders row');
        eq(ord.status, 'escrow_paid', 'order is escrow_paid');
        eq(await listingStatus(1), 'sold', 'listing marked sold');
        const led = await ledgerRow(payid('b1'));
        assert(led && led.status === 'order_created', 'ledger says order_created');
      } finally {
        global.fetch = savedFetch;
        restorePiStubs();
      }
    });

    // ---- (b2) W1 self-heal -------------------------------------------------
    await test('(b2) W1: payment completed at Pi but no completed record — complete heals it WITHOUT a second Pi /complete', async () => {
      await seedListing(2, 'active');
      await seedPayment(payid('b2'), BUYER1, singleOrder(2), 102.6, 'approved');
      lib.piGetMe = async () => ({ uid: BUYER1, username: 'buyer-one' });
      lib.verifyUserPayment = async (apiKey, me, paymentId, opts) => {
        if (opts && opts.requireNotCompleted) return { ok: false, code: 'payment_already_completed' };
        return { ok: true, payment: completedDto(payid('b2'), BUYER1, 102.6) };
      };
      lib.piGetPayment = async () => completedDto(payid('b2'), BUYER1, 102.6);
      const savedFetch = global.fetch;
      let completeCalls = 0;
      global.fetch = async (url) => {
        if (String(url).indexOf('/complete') !== -1) completeCalls += 1;
        return { ok: true, json: async () => ({}), text: async () => ('') };
      };
      try {
        const req = fakeReq({ method: 'POST', token: 'token-buyer1', body: { paymentId: payid('b2'), txid: 'tx-' + payid('b2'), order: singleOrder(2) } });
        const res = fakeRes();
        await completeHandler(req, res);
        eq(res.statusCode, 200, 'status is 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
        assert(res.body && res.body.serverOrderId, 'serverOrderId returned');
        eq(completeCalls, 0, 'Pi /complete was NOT called a second time');
        const pay = await paymentRow(payid('b2'));
        eq(pay.status, 'completed', 'payments row is now completed');
        assert(await orderByPayment(payid('b2')), 'orders row created');
      } finally {
        global.fetch = savedFetch;
        restorePiStubs();
      }
    });

    // ---- (b3) listing_sold: 409 + ledger, then refund ---------------------
    await test('(b3a) complete on a sold listing: 409 listing_sold + refundPending + ledger row, NO order row yet', async () => {
      await seedListing(3, 'active');
      const first = await lib.dbCreateOrderRecord(payid('b3a'), BUYER1, singleOrder(3), 102.6, oid(1));
      assert(first && first.orderId, 'first buyer creates the order');
      eq(await listingStatus(3), 'sold', 'listing sold to the first buyer');
      await seedPayment(payid('b3b'), BUYER2, singleOrder(3), 102.6, 'approved');
      stubPiForComplete(BUYER2, payid('b3b'), 102.6);
      const savedFetch = global.fetch;
      global.fetch = async () => ({ ok: true, json: async () => ({}), text: async () => ('') });
      try {
        const req = fakeReq({ method: 'POST', token: 'token-buyer2', body: { paymentId: payid('b3b'), txid: 'tx-' + payid('b3b'), order: singleOrder(3) } });
        const res = fakeRes();
        await completeHandler(req, res);
        eq(res.statusCode, 409, 'status is 409');
        eq(res.body && res.body.error, 'listing_sold', 'error is listing_sold');
        eq(res.body && res.body.refundPending, true, 'refundPending is true');
        eq(await orderByPayment(payid('b3b')), null, 'no order row for the second payment yet');
        const led = await ledgerRow(payid('b3b'));
        assert(led, 'ledger row exists');
        eq(led.reason, 'listing_sold', 'ledger reason is listing_sold');
        eq(led.status, 'pending', 'ledger status is pending');
        const pay = await paymentRow(payid('b3b'));
        eq(pay.status, 'completed', 'the second payment IS completed at Pi (money in escrow)');
      } finally {
        global.fetch = savedFetch;
        restorePiStubs();
      }
    });

    await test('(b3b) recover refunds the sold-listing payment: shell order cancelled, refund payout completed, listing STAYS sold', async () => {
      const stubPay = async () => ({ paymentId: 'stub-refund-b3b', txid: 'stub-refund-tx-b3b' });
      const out = await releaseDb.recoverPaidWithoutOrder({ paymentId: payid('b3b'), buyerUid: BUYER2, apiKey: 'test-dummy-pi-key', pay: stubPay });
      eq(out.recovered, 'refunded', 'recovered=refunded, got ' + JSON.stringify(out));
      assert(out.serverOrderId, 'refund shell has a server order id');
      const shell = await orderByPayment(payid('b3b'));
      assert(shell, 'shell orders row exists');
      eq(shell.status, 'cancelled', 'shell order is cancelled');
      eq(shell.is_refund_shell, true, 'shell is flagged is_refund_shell');
      eq((await itemsForOrder(shell.id)).length, 0, 'shell has NO order_items');
      const pays = await payoutsForPayment(payid('b3b'));
      eq(pays.length, 1, 'exactly one refund payout');
      eq(pays[0].kind, 'refund', 'payout kind is refund');
      eq(pays[0].status, 'completed', 'refund payout completed');
      eq(Number(pays[0].amount_pi), 102.6, 'refund is the whole paid amount');
      eq(pays[0].recipient_uid, BUYER2, 'refund goes to the buyer');
      const led = await ledgerRow(payid('b3b'));
      eq(led.status, 'refunded', 'ledger says refunded');
      eq(await listingStatus(3), 'sold', 'listing STAYS sold (not re-activated)');
      const first = await orderByPayment(payid('b3a'));
      eq(first.status, 'escrow_paid', 'first buyer order untouched');
    });

    // ---- (b4) replay after backfill returns the SAME id --------------------
    await test('(b4) replay after (b1) returns the SAME server order id, not null', async () => {
      stubPiForComplete(BUYER1, payid('b1'), 102.6);
      const req = fakeReq({ method: 'POST', token: 'token-buyer1', body: { paymentId: payid('b1'), txid: 'tx-' + payid('b1'), order: singleOrder(1) } });
      const res = fakeRes();
      await completeHandler(req, res);
      eq(res.statusCode, 200, 'status is 200');
      const ord = await orderByPayment(payid('b1'));
      eq(res.body && res.body.serverOrderId, ord.server_order_id, 'replay returns the same server order id');
      restorePiStubs();
    });

    // ---- (b5) storeCompletedRecord failure -> 502 --------------------------
    await test('(b5) W1 heal with a failing completed-record write: 502 db_completed_record_failed + ledger', async () => {
      await seedListing(4, 'active');
      await seedPayment(payid('b5'), BUYER1, singleOrder(4), 102.6, 'approved');
      lib.piGetMe = async () => ({ uid: BUYER1, username: 'buyer-one' });
      lib.verifyUserPayment = async (apiKey, me, paymentId, opts) => {
        if (opts && opts.requireNotCompleted) return { ok: false, code: 'payment_already_completed' };
        return { ok: true, payment: completedDto(payid('b5'), BUYER1, 102.6) };
      };
      lib.piGetPayment = async () => completedDto(payid('b5'), BUYER1, 102.6);
      lib.storeCompletedRecord = async () => { throw new Error('db down'); };
      try {
        const req = fakeReq({ method: 'POST', token: 'token-buyer1', body: { paymentId: payid('b5'), txid: 'tx-' + payid('b5'), order: singleOrder(4) } });
        const res = fakeRes();
        await completeHandler(req, res);
        eq(res.statusCode, 502, 'status is 502');
        eq(res.body && res.body.error, 'db_completed_record_failed', 'error is db_completed_record_failed');
        eq(await orderByPayment(payid('b5')), null, 'no order row when the completed record cannot be stored');
        const led = await ledgerRow(payid('b5'));
        assert(led, 'ledger row exists');
        eq(led.reason, 'completed_record_failed', 'ledger reason is completed_record_failed');
      } finally {
        restorePiStubs();
      }
    });

    // ---- (b6) cron sweep ----------------------------------------------------
    await test('(b6) cron sweep: completed-without-order heals to an order; sold-listing case refunds (stub pay)', async () => {
      await seedListing(5, 'active');
      await seedPayment(payid('b6a'), BUYER1, singleOrder(5), 102.6, 'completed');
      await seedListing(6, 'active');
      await lib.dbCreateOrderRecord(payid('b6-first'), BUYER1, singleOrder(6), 102.6, oid(2));
      await seedPayment(payid('b6b'), BUYER2, singleOrder(6), 102.6, 'completed');
      const stubPay = async () => ({ paymentId: 'stub-refund-b6b', txid: 'stub-refund-tx-b6b' });
      const out = await releaseDb.sweepPaidWithoutOrder({ maxRows: 3, apiKey: 'test-dummy-pi-key', budgetMs: 8000, pay: stubPay });
      eq(out.order_created, 1, 'one order created by the sweep, got ' + JSON.stringify(out));
      eq(out.refunded, 1, 'one refund by the sweep');
      assert(await orderByPayment(payid('b6a')), 'swept payment has an orders row');
      const shell = await orderByPayment(payid('b6b'));
      assert(shell && shell.status === 'cancelled', 'swept sold case refunded (shell cancelled)');
      eq(await listingStatus(6), 'sold', 'swept listing stays sold');
    });

    // ---- (b7) cart backfill --------------------------------------------------
    await test('(b7) cart backfill: replay creates the order + order_items for BOTH lines', async () => {
      await seedListing(7, 'active');
      await seedListing(8, 'active');
      const cart = {
        items: [
          { id: lid(7), sellerUid: SELLER41, displayPrice: 102, qty: 1 },
          { id: lid(8), sellerUid: SELLER41, displayPrice: 50, qty: 1 },
        ],
        shipping: 0.6,
      };
      await seedPayment(payid('b7'), BUYER1, cart, 155.64, 'completed');
      stubPiForComplete(BUYER1, payid('b7'), 155.64);
      const req = fakeReq({ method: 'POST', token: 'token-buyer1', body: { paymentId: payid('b7'), txid: 'tx-' + payid('b7'), order: cart } });
      const res = fakeRes();
      await completeHandler(req, res);
      eq(res.statusCode, 200, 'status is 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
      const ord = await orderByPayment(payid('b7'));
      assert(ord, 'cart orders row exists');
      eq((await itemsForOrder(ord.id)).length, 2, 'both cart lines have order_items');
      eq(await listingStatus(7), 'sold', 'first cart listing sold');
      eq(await listingStatus(8), 'sold', 'second cart listing sold');
      restorePiStubs();
    });

    // ---- (b8) boost recover -> no order by design ---------------------------
    await test('(b8) boost recover action: 200 no_order, no orders row, no crash', async () => {
      await seedListing(9, 'active');
      const boost = { boost: true, listingId: lid(9), sellerUid: SELLER41 };
      await seedPayment(payid('b8'), SELLER41, boost, 5, 'completed');
      lib.piGetMe = async () => ({ uid: SELLER41, username: 'seller1' });
      const req = fakeReq({ method: 'POST', token: 'token-seller', body: { action: 'recover', paymentId: payid('b8') } });
      const res = fakeRes();
      await completeHandler(req, res);
      eq(res.statusCode, 200, 'status is 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
      eq(res.body && res.body.recovered, 'no_order', 'recovered=no_order');
      eq(await orderByPayment(payid('b8')), null, 'no orders row for a boost');
      restorePiStubs();
    });

    // ---- (b9) recover action creates the order ------------------------------
    await test('(b9) recover action on a completed payment with no order: 200 order_created + real id', async () => {
      await seedListing(10, 'active');
      await seedPayment(payid('b9'), BUYER1, singleOrder(10), 102.6, 'completed');
      lib.piGetMe = async () => ({ uid: BUYER1, username: 'buyer-one' });
      const req = fakeReq({ method: 'POST', token: 'token-buyer1', body: { action: 'recover', paymentId: payid('b9') } });
      const res = fakeRes();
      await completeHandler(req, res);
      eq(res.statusCode, 200, 'status is 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
      eq(res.body && res.body.recovered, 'order_created', 'recovered=order_created');
      assert(res.body && res.body.serverOrderId, 'serverOrderId returned');
      const ord = await orderByPayment(payid('b9'));
      assert(ord, 'orders row created by the recover action');
      eq(ord.server_order_id, res.body.serverOrderId, 'returned id matches');
      restorePiStubs();
    });

    // ---- (b10) incomplete.js self-heal --------------------------------------
    await test('(b10) incomplete.js: already-completed payment heals to an order (no 422)', async () => {
      await seedListing(11, 'active');
      await seedPayment(payid('b10'), BUYER1, singleOrder(11), 102.6, 'approved');
      lib.piGetMe = async () => ({ uid: BUYER1, username: 'buyer-one' });
      lib.piGetPayment = async () => completedDto(payid('b10'), BUYER1, 102.6);
      const req = fakeReq({ method: 'POST', token: 'token-buyer1', body: { identifier: payid('b10'), txid: 'tx-' + payid('b10') } });
      const res = fakeRes();
      await incompleteHandler(req, res);
      eq(res.statusCode, 200, 'status is 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
      eq(res.body && res.body.resumed, 'complete', 'resumed=complete');
      assert(res.body && res.body.serverOrderId, 'serverOrderId returned');
      assert(await orderByPayment(payid('b10')), 'orders row created');
      const pay = await paymentRow(payid('b10'));
      eq(pay.status, 'completed', 'payments row is completed');
      restorePiStubs();
    });

    // ---- (b11) full cron handler wires the paid sweep -----------------------
    await test('(b11) cron handler: paidSwept appears in the response and heals a leftover payment', async () => {
      await seedListing(12, 'active');
      await seedPayment(payid('b11'), BUYER1, singleOrder(12), 102.6, 'completed');
      process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret';
      const origSelect = releaseDb.selectDueOrders;
      releaseDb.selectDueOrders = async () => [];
      const cronHandler = require(path.join(SITE, 'api', 'cron', 'auto-release.js'));
      try {
        const req = fakeReq({ method: 'POST', headers: { authorization: 'Bearer ' + process.env.CRON_SECRET } });
        const res = fakeRes();
        await cronHandler(req, res);
        eq(res.statusCode, 200, 'status is 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
        assert(res.body && res.body.paidSwept, 'paidSwept present in the cron response');
        eq(res.body.paidSwept.order_created, 1, 'cron sweep created one order');
        assert(await orderByPayment(payid('b11')), 'leftover payment healed by the cron run');
      } finally {
        releaseDb.selectDueOrders = origSelect;
      }
    });
  } catch (e) {
    console.log('API section error: ' + String((e && e.message) || e));
    failed++;
    failures.push('API section crashed: ' + String((e && e.message) || e));
  } finally {
    try { await cleanAll(); } catch (_) {}
    try { await pool.end(); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
(async () => {
  await runFrontendSection();
  await runApiSection();
  console.log('\nPR #41: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped.');
  if (failures.length) console.log('FAILURES:\n- ' + failures.join('\n- '));
  process.exit(failed ? 1 : 0);
})();
