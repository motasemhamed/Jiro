// Jiro — PR #40 P0 fixes verification harness.
// Run: node test_pr40_p0.js  (from workspace/your_files/jiro-pr40-p0-scratch)
//
// What it proves (audit #2 P0s, 2026-12-02):
//   B2-01 — double-sale race: dbCreateOrderRecord marks a listing 'sold'
//     with a conditional UPDATE and ABORTS the whole order (tx rollback)
//     when the listing is already sold — two simultaneous buyers create
//     exactly one order. A never-posted listing (stub / no row) still
//     succeeds; a removed (non-stub) listing aborts like a sold one.
//     complete.js / incomplete.js map the abort to 409 listing_sold.
//   B2-02 — lost completePayment response: a pay failure that carries a
//     paymentId records it on the payout row and KEEPS the row
//     'processing' with its key (never frees the key when money may have
//     moved); the retry resolves the SAME payment via Pi (completed ->
//     finish it; ongoing -> resume it; Pi unreadable -> fail closed).
//     A failure with no paymentId at all behaves exactly as before.
//   T4-01 — Bengali commission: faq2A / fPriceHint / admProfitNote say
//     2% (২%) in Bengali, in every language no commission key says 5%
//     in any digit script, and the legitimate Bengali 5s (5 Pi, 5
//     wallets, 5 seconds, 1-5 stars, 5 days) and the 5% bundle discount
//     are untouched.
//
// Section A (i18n) needs only jsdom — no Postgres. Sections B/C/D need
// TEST_DATABASE_URL (a throwaway DB: the suite creates only its own rows
// with fixed test UUIDs and deletes them in `finally`). It NEVER reads
// DATABASE_URL. All paths are __dirname-based (no /home/hatch absolute
// SITE — PR #39 fixed that bug; do not reintroduce it).
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SITE = path.join(__dirname, 'jiro-site');
const HTML_PATH = path.join(SITE, 'index.html');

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

// ---------------------------------------------------------------------------
// Section A — i18n (no DB): T4-01 + key-count guard
// ---------------------------------------------------------------------------
async function runFrontendSection() {
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(path.join(__dirname, 'harness-deps', 'node_modules', 'jsdom')).JSDOM; }
    catch (e2) { console.log('SKIP  frontend section: jsdom not found.'); skipped++; return; }
  }
  const html = fs.readFileSync(HTML_PATH, 'utf-8');
  const dom = new JSDOM(html, {
    url: 'https://jiro-site-eta.vercel.app/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, }));
      window.Pi = {
        init: async () => ({}),
        authenticate: async () => ({ user: { username: 'seller1', uid: 'x' }, accessToken: 'token-x' }),
        createPayment: () => { throw new Error('no Pi in test'); },
      };
      window.fetch = async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' });
      window.Element.prototype.scrollIntoView = () => {};
    },
  });
  const w = dom.window;
  const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
  const FIVE = '[5٥۵५৫]'; // digit 5 in ASCII, Arabic-Indic, Ext. Arabic-Indic, Devanagari, Bengali
  const TWO = '[2\u09E8\u0968\u0662]'; // digit 2 in ASCII, Bengali ২, Devanagari २, Arabic-Indic ٢

  await test('(a1) bn commission keys say 2% at runtime (F3 override applied)', async () => {
    assert(w.STRINGS && w.STRINGS.bn, 'STRINGS.bn exists after boot');
    eq(/৫%/.test(w.STRINGS.bn.faq2A), false, 'bn faq2A has no ৫%');
    assert(/২%/.test(w.STRINGS.bn.faq2A), 'bn faq2A has ২%');
    eq(/৫%/.test(w.STRINGS.bn.fPriceHint), false, 'bn fPriceHint has no ৫%');
    eq((w.STRINGS.bn.fPriceHint.match(/২%/g) || []).length, 2, 'bn fPriceHint has ২% twice');
    eq(/৫%/.test(w.STRINGS.bn.admProfitNote), false, 'bn admProfitNote has no ৫%');
    eq((w.STRINGS.bn.admProfitNote.match(/২%/g) || []).length, 2, 'bn admProfitNote has ২% twice');
  });

  await test('(a2) no Bengali 5% remains anywhere in index.html', async () => {
    eq(html.indexOf('৫%') !== -1, false, 'no ৫% in the file');
  });

  await test('(a3) all 10 languages: commission keys never say 5%, always say 2%', async () => {
    for (const lang of LANGS) {
      for (const key of ['faq2A', 'fPriceHint', 'admProfitNote']) {
        const v = w.STRINGS[lang] && w.STRINGS[lang][key];
        assert(typeof v === 'string' && v.length > 0, key + ' exists in ' + lang);
        eq(new RegExp(FIVE + '\\s*%').test(v), false, lang + ' ' + key + ' has no 5% in any digit script');
        assert(new RegExp(TWO + '\\s*%').test(v), lang + ' ' + key + ' says 2%');
      }
    }
  });

  await test('(a4) legitimate Bengali 5s and the 5% bundle discount are untouched', async () => {
    assert(/৫টি Pi/.test(w.STRINGS.bn.a2uIntro), 'bn a2uIntro still says ৫টি Pi');
    assert(/৫টি ওয়ালেট/.test(w.STRINGS.bn.a2uTitle), 'bn a2uTitle still says ৫টি ওয়ালেট');
    assert(/প্রতি ৫ সেকেন্ডে/.test(w.STRINGS.bn.admAutoRefresh), 'bn admAutoRefresh still says ৫ seconds');
    assert(/১–৫ তারা/.test(w.STRINGS.bn.xRateStarsRequired), 'bn xRateStarsRequired still says ১–৫ stars');
    assert(/৫ দিনের/.test(w.STRINGS.bn.zDisputeTooEarly), 'bn zDisputeTooEarly still says ৫ days');
    assert(/5%/.test(w.STRINGS.en.xBundleDiscount), 'en xBundleDiscount still says 5%');
    assert(/−5%/.test(w.STRINGS.bn.xBundleDiscount), 'bn xBundleDiscount still says −5%');
    assert(/WELCOME5 = −5%/.test(w.STRINGS.en.xCouponHint), 'en xCouponHint still says WELCOME5 = −5%');
  });

  await test('(a5) i18n key count unchanged at 893 per language (PR #40 adds no keys)', async () => {
    for (const lang of LANGS) {
      eq(Object.keys(w.STRINGS[lang] || {}).length, 893, 'key count in ' + lang);
    }
  });
}

// ---------------------------------------------------------------------------
// Sections B/C/D — DB tests (B2-01, B2-02, complete.js 409 mapping)
// ---------------------------------------------------------------------------
const BUYER1 = 'b4010001-0001-4001-8001-000000000001';
const BUYER2 = 'b4010002-0002-4002-8002-000000000002';
const SELLER = 'b4010003-0003-4003-8003-000000000003';
const RUN = 'pr40';

function lid(n) { return 'b401d000-0000-4000-8000-' + String(n).padStart(12, '0'); } // listings
function oid(n) { return 'b401e000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'b401f000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
function payid(n) { return 'pay-pr40-' + n; }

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

  // Fake _db.js with the identical shapes, backed by pg (see
  // test_release_dispute_fix.js).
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
  const origPiGetPayment = lib.piGetPayment;
  const origPiGetMe = lib.piGetMe;
  const origVerifyUserPayment = lib.verifyUserPayment;

  const NOW = Date.now();
  const H = 3600 * 1000, D = 24 * H;
  const iso = (ms) => new Date(ms).toISOString();

  async function seedUsers() {
    await pool.query(
      'INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER1, 'buyer-one', 'Buyer One', false, BUYER2, 'buyer-two', 'Buyer Two', false, SELLER, 'seller1', 'Seller One', true]);
  }
  async function seedListing(n, status) {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        'INSERT INTO listings (id, seller_uid, title, description, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,100,102,$7,1,true) ON CONFLICT (id) DO NOTHING',
        [lid(n), SELLER, 'PR40 Test Item ' + n, 'A test item', 'electronics', 'used', 'testnet']);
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
  async function ordersForListing(n) {
    const r = await pool.query('SELECT * FROM orders WHERE listing_id = $1 ORDER BY created_at ASC', [lid(n)]);
    return r.rows;
  }
  async function orderByPayment(pid) {
    const r = await pool.query('SELECT * FROM orders WHERE pi_payment_id = $1', [pid]);
    return r.rows[0] || null;
  }
  function singleOrder(n) {
    return { listingId: lid(n), sellerUid: SELLER, displayPrice: 102, shipping: 0.6 };
  }
  async function seedDeliveredOrder(n, paymentId) {
    await pool.query(
      'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, shipping_pi, delivered_at, release_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0.6,$11,$12) ON CONFLICT (id) DO NOTHING',
      [orow(n), oid(n), BUYER1, SELLER, lid(n), 'delivered', 'testnet', paymentId, 102.6, 98,
       iso(NOW - 6 * D), iso(NOW - H)]);
    await pool.query(
      'INSERT INTO order_items (order_id, listing_id, seller_uid, display_price_pi, qty) VALUES ($1,$2,$3,102.00,1) ON CONFLICT DO NOTHING',
      [orow(n), lid(n), SELLER]);
  }
  async function payoutsForOrder(n) {
    const r = await pool.query("SELECT * FROM payouts WHERE order_id = $1 ORDER BY created_at ASC", [orow(n)]);
    return r.rows;
  }
  function releaseCall(n, pay) {
    return releaseDb.executeDbPayout({
      serverOrderId: oid(n), kind: 'release', amount: 98, recipientUid: SELLER,
      memo: 'Jiro release: PR40', listingId: lid(n),
      toStatus: 'released', actorUid: BUYER1, actorRole: 'buyer', pay: pay,
    });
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

  async function cleanAll() {
    const orderIds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map(orow);
    // Rows created by dbCreateOrderRecord carry GENERATED order ids (not
    // the orow() ids) — find them via their test payment ids first.
    const made = await pool.query("SELECT id FROM orders WHERE pi_payment_id LIKE $1", ['pay-pr40-%']);
    const allIds = orderIds.concat(made.rows.map((r) => r.id));
    await pool.query('DELETE FROM payouts WHERE order_id = ANY($1)', [allIds]);
    await pool.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [allIds]);
    await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [allIds]);
    await pool.query('DELETE FROM disputes WHERE order_id = ANY($1)', [allIds]);
    await pool.query('DELETE FROM order_items WHERE order_id = ANY($1)', [allIds]);
    await pool.query('DELETE FROM orders WHERE id = ANY($1)', [allIds]);
    // PR #42: the ledger outlives the payment rows — a leftover 'pending'
    // row is a sweep candidate (sweepPaidWithoutOrder UNIONs the ledger),
    // and with maxRows=3 it crowds out other suites' payments (broke the
    // PR #41 suite's b6 after a pr40 run). Delete our ledger rows too.
    await pool.query('DELETE FROM paid_without_order WHERE pi_payment_id LIKE $1', ['pay-pr40-%']);
    await pool.query('DELETE FROM payments WHERE pi_payment_id LIKE $1', ['pay-pr40-%']);
    await pool.query('DELETE FROM listings WHERE id = ANY($1)', [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(lid)]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER1, BUYER2, SELLER]]);
  }

  try {
    await cleanAll();
    await seedUsers();

    // ---- B2-01: double-sale race --------------------------------------
    await test('(b1) sequential second buyer fails listing_sold; exactly one order', async () => {
      await seedListing(1, 'active');
      const c1 = await lib.dbCreateOrderRecord(payid('b1a'), BUYER1, singleOrder(1), 102.6, oid(1));
      assert(c1 && c1.orderId, 'first buyer creates the order');
      eq(await listingStatus(1), 'sold', 'listing marked sold');
      let err = null;
      try {
        await lib.dbCreateOrderRecord(payid('b1b'), BUYER2, singleOrder(1), 102.6, oid(2));
      } catch (e) { err = e; }
      assert(err && err.message === 'listing_sold', 'second buyer throws listing_sold, got ' + (err && err.message));
      eq((await ordersForListing(1)).length, 1, 'exactly one order for the listing');
      eq(await orderByPayment(payid('b1b')), null, 'no order row for the second payment');
    });

    await test('(b2) two CONCURRENT buyers create exactly one order', async () => {
      await seedListing(2, 'active');
      const results = await Promise.allSettled([
        lib.dbCreateOrderRecord(payid('b2a'), BUYER1, singleOrder(2), 102.6, oid(3)),
        lib.dbCreateOrderRecord(payid('b2b'), BUYER2, singleOrder(2), 102.6, oid(4)),
      ]);
      const okCount = results.filter((r) => r.status === 'fulfilled').length;
      const soldFails = results.filter((r) => r.status === 'rejected' && r.reason && r.reason.message === 'listing_sold').length;
      eq(okCount, 1, 'exactly one buyer succeeds');
      eq(soldFails, 1, 'exactly one buyer fails listing_sold');
      eq((await ordersForListing(2)).length, 1, 'exactly one order row');
      eq(await listingStatus(2), 'sold', 'listing sold');
    });

    await test('(b3) cart with one sold line aborts atomically; the other line stays active', async () => {
      await seedListing(3, 'sold');
      await seedListing(4, 'active');
      const cart = {
        items: [
          { id: lid(3), sellerUid: SELLER, displayPrice: 102, qty: 1 },
          { id: lid(4), sellerUid: SELLER, displayPrice: 50, qty: 1 },
        ],
        shipping: 0.6,
      };
      let err = null;
      try {
        await lib.dbCreateOrderRecord(payid('b3'), BUYER1, cart, 155.64, oid(5));
      } catch (e) { err = e; }
      assert(err && err.message === 'listing_sold', 'cart aborts with listing_sold, got ' + (err && err.message));
      eq(await orderByPayment(payid('b3')), null, 'no order row for the aborted cart');
      eq(await listingStatus(4), 'active', 'the unsold line stays active');
      eq((await ordersForListing(4)).length, 0, 'no order touches the unsold line');
    });

    await test('(b4) never-posted listing (no row) still succeeds via the stub', async () => {
      const c = await lib.dbCreateOrderRecord(payid('b4'), BUYER1, singleOrder(5), 102.6, oid(6));
      assert(c && c.orderId, 'order created for a never-posted listing');
      const row = await pool.query('SELECT status, legacy_stub FROM listings WHERE id = $1', [lid(5)]);
      eq(row.rows[0].status, 'removed', 'stub row stays removed (not marked sold)');
      eq(row.rows[0].legacy_stub, true, 'stub row is flagged legacy_stub');
    });

    await test('(b5) removed non-stub listing aborts like a sold one', async () => {
      await seedListing(6, 'removed');
      let err = null;
      try {
        await lib.dbCreateOrderRecord(payid('b5'), BUYER1, singleOrder(6), 102.6, oid(7));
      } catch (e) { err = e; }
      assert(err && err.message === 'listing_sold', 'removed listing throws listing_sold, got ' + (err && err.message));
      eq(await orderByPayment(payid('b5')), null, 'no order row');
    });

    // ---- complete.js 409 mapping ---------------------------------------
    await test('(b6) complete.js maps a sold listing to 409 listing_sold (not 500/502)', async () => {
      await seedListing(7, 'sold');
      lib.piGetMe = async () => ({ uid: BUYER1, username: 'buyer-one' });
      lib.verifyUserPayment = async () => ({
        ok: true,
        payment: {
          identifier: payid('b6'), amount: 102.6, user_uid: BUYER1, memo: '',
          direction: 'user_to_app', network: 'testnet',
          transaction: { txid: 'tx-b6' },
          status: { developer_approved: true, transaction_verified: false, developer_completed: false, cancelled: false },
        },
      });
      lib.piGetPayment = async () => ({
        identifier: payid('b6'), amount: 102.6, user_uid: BUYER1, memo: '',
        direction: 'user_to_app', network: 'testnet',
        transaction: { txid: 'tx-b6' },
        status: { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false },
      });
      const savedFetch = global.fetch;
      global.fetch = async () => ({ ok: true, json: async () => ({}), text: async () => ('') });
      try {
        const req = fakeReq({
          method: 'POST', token: 'token-buyer1',
          body: { paymentId: payid('b6'), txid: 'tx-b6', order: singleOrder(7) },
        });
        const res = fakeRes();
        await completeHandler(req, res);
        eq(res.statusCode, 409, 'status is 409');
        eq(res.body && res.body.error, 'listing_sold', 'error code is listing_sold');
        eq(await orderByPayment(payid('b6')), null, 'no order row for the sold listing');
        const payRow = await pool.query('SELECT status FROM payments WHERE pi_payment_id = $1', [payid('b6')]);
        eq(payRow.rows.length, 1, 'the completed payment IS recorded (money in escrow, no order — D3-12/B2-03 gap, next PR)');
        eq(payRow.rows[0].status, 'completed', 'payment row is completed');
      } finally {
        global.fetch = savedFetch;
        lib.piGetPayment = origPiGetPayment;
        lib.piGetMe = origPiGetMe;
        lib.verifyUserPayment = origVerifyUserPayment;
      }
    });

    // ---- B2-02: lost completePayment response --------------------------
    function lostPayError(paymentId, txid) {
      const e = new Error('pi-complete');
      e.paymentId = paymentId;
      if (txid) e.txid = txid;
      return e;
    }

    await test('(c1) pay failure WITH a paymentId keeps the row processing with the ids; key NOT freed', async () => {
      await seedListing(8, 'active');
      await seedDeliveredOrder(8, payid('c1'));
      const r = await releaseCall(8, async () => { throw lostPayError('stub-lost-pay-1', 'stub-lost-txid-1'); });
      eq(r.outcome, 'failed', 'first outcome');
      eq(r.reason, 'pi-complete', 'first reason');
      eq(r.paymentId, 'stub-lost-pay-1', 'failure returns the lost payment id');
      const rows = await payoutsForOrder(8);
      eq(rows.length, 1, 'one payout row');
      eq(rows[0].status, 'processing', 'row stays processing (not failed)');
      eq(rows[0].pi_payment_id, 'stub-lost-pay-1', 'payment id recorded on the row');
      eq(rows[0].txid, 'stub-lost-txid-1', 'txid recorded on the row');
      eq(rows[0].idempotency_key.indexOf(':stale-failed:') !== -1, false, 'key NOT renamed (not freed)');
      const order = await pool.query('SELECT status FROM orders WHERE id = $1', [orow(8)]);
      eq(order.rows[0].status, 'delivered', 'order still delivered — no money moved twice, nothing finalized');
    });

    await test('(c2) immediate retry is in_flight; the pay function is NOT called again', async () => {
      let calls = 0;
      const countingPay = async () => { calls += 1; return { paymentId: 'stub-second-pay', txid: 'stub-second-txid' }; };
      const r = await releaseCall(8, countingPay);
      eq(r.outcome, 'skipped', 'retry outcome');
      eq(r.reason, 'in_flight', 'retry reason is in_flight');
      eq(calls, 0, 'pay function never called');
      eq((await payoutsForOrder(8)).length, 1, 'still exactly one payout row');
    });

    await test('(c2b) the claim hands the stuck payment id to the pay function (resume threading)', async () => {
      await pool.query("UPDATE payouts SET created_at = now() - interval '11 minutes' WHERE order_id = $1", [orow(8)]);
      let seenSpec = null;
      const recordingPay = async (spec) => {
        seenSpec = spec;
        return { paymentId: spec.resumePaymentId, txid: spec.resumeTxid };
      };
      const r = await releaseCall(8, recordingPay);
      eq(r.outcome, 'released', 'retry outcome');
      eq(r.paymentId, 'stub-lost-pay-1', 'the SAME payment id is finished');
      assert(seenSpec && seenSpec.resumePaymentId === 'stub-lost-pay-1', 'pay fn received resumePaymentId');
      assert(seenSpec && seenSpec.resumeTxid === 'stub-lost-txid-1', 'pay fn received resumeTxid');
      const rows = await payoutsForOrder(8);
      eq(rows.filter((p) => p.status === 'completed').length, 1, 'exactly one completed payout');
      eq(rows.filter((p) => p.status === 'completed')[0].pi_payment_id, 'stub-lost-pay-1', 'completed row carries the original payment id');
      eq(rows.filter((p) => p.status === 'failed').length, 1, 'the stale row is marked failed (audit trail)');
      eq(rows.filter((p) => p.status === 'failed')[0].pi_payment_id, 'stub-lost-pay-1', 'the stale row keeps the Pi id');
    });

    await test('(c3) real payViaPi finishes a Pi-COMPLETED payment without creating a new one', async () => {
      await seedListing(9, 'active');
      await seedDeliveredOrder(9, payid('c3'));
      const r1 = await releaseCall(9, async () => { throw lostPayError('stub-lost-pay-3', 'stub-lost-txid-3'); });
      eq(r1.outcome, 'failed', 'first outcome');
      await pool.query("UPDATE payouts SET created_at = now() - interval '11 minutes' WHERE order_id = $1", [orow(9)]);
      lib.piGetPayment = async (apiKey, paymentId) => {
        eq(paymentId, 'stub-lost-pay-3', 'payViaPi re-reads the stuck payment from Pi');
        return {
          identifier: 'stub-lost-pay-3', amount: 98, user_uid: SELLER, memo: '',
          direction: 'app_to_user', network: 'testnet',
          transaction: { txid: 'stub-lost-txid-3' },
          status: { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false },
        };
      };
      try {
        const r2 = await releaseCall(9, releaseDb.payViaPi);
        eq(r2.outcome, 'released', 'retry outcome');
        eq(r2.paymentId, 'stub-lost-pay-3', 'the SAME payment id is finished — no second payment');
        const rows = await payoutsForOrder(9);
        eq(rows.filter((p) => p.status === 'completed').length, 1, 'exactly one completed payout');
        eq(rows.filter((p) => p.status === 'completed')[0].pi_payment_id, 'stub-lost-pay-3', 'completed row carries the original payment id');
      } finally {
        lib.piGetPayment = origPiGetPayment;
      }
    });

    await test('(c4) real payViaPi RESUMES an ongoing payment (submit+complete the same id)', async () => {
      await seedListing(10, 'active');
      await seedDeliveredOrder(10, payid('c4'));
      const r1 = await releaseCall(10, async () => { throw lostPayError('stub-lost-pay-4', null); });
      eq(r1.outcome, 'failed', 'first outcome');
      await pool.query("UPDATE payouts SET created_at = now() - interval '11 minutes' WHERE order_id = $1", [orow(10)]);
      lib.piGetPayment = async () => ({
        identifier: 'stub-lost-pay-4', amount: 98, user_uid: SELLER, memo: '',
        direction: 'app_to_user', network: 'testnet', transaction: null,
        status: { developer_approved: true, transaction_verified: false, developer_completed: false, cancelled: false },
      });
      // Fake pi-backend: submit/complete are canned; createPayment MUST
      // never be called (that would be a second payment).
      const fakePi = { submitCalls: [], completeCalls: [], createCalls: 0 };
      class FakePi {
        constructor() {}
        async createPayment() { fakePi.createCalls += 1; throw new Error('createPayment must not be called during resume'); }
        async submitPayment(id) { fakePi.submitCalls.push(id); return 'fake-txid-4'; }
        async completePayment(id, txid) {
          fakePi.completeCalls.push([id, txid]);
          return { status: { transaction_verified: true, developer_completed: true } };
        }
      }
      const piBackendPath = require.resolve(path.join(SITE, 'node_modules', 'pi-backend'));
      const savedPiBackend = require.cache[piBackendPath];
      require.cache[piBackendPath] = { id: piBackendPath, filename: piBackendPath, loaded: true, exports: { Pi: FakePi } };
      try {
        const r2 = await releaseCall(10, releaseDb.payViaPi);
        eq(r2.outcome, 'released', 'retry outcome');
        eq(r2.paymentId, 'stub-lost-pay-4', 'the SAME payment id is resumed');
        eq(r2.txid, 'fake-txid-4', 'txid comes from the resumed submit');
        eq(fakePi.createCalls, 0, 'createPayment never called');
        eq(fakePi.submitCalls.length, 1, 'submitPayment called once');
        eq(fakePi.submitCalls[0], 'stub-lost-pay-4', 'submitPayment called with the stuck id');
        eq(fakePi.completeCalls.length, 1, 'completePayment called once');
        eq(fakePi.completeCalls[0][0], 'stub-lost-pay-4', 'completePayment called with the stuck id');
        const rows = await payoutsForOrder(10);
        eq(rows.filter((p) => p.status === 'completed').length, 1, 'exactly one completed payout');
      } finally {
        if (savedPiBackend) require.cache[piBackendPath] = savedPiBackend;
        else delete require.cache[piBackendPath];
        lib.piGetPayment = origPiGetPayment;
      }
    });

    await test('(c5) Pi unreadable while resuming FAILS CLOSED: no new payment, ids preserved', async () => {
      await seedListing(11, 'active');
      await seedDeliveredOrder(11, payid('c5'));
      const r1 = await releaseCall(11, async () => { throw lostPayError('stub-lost-pay-5', 'stub-lost-txid-5'); });
      eq(r1.outcome, 'failed', 'first outcome');
      await pool.query("UPDATE payouts SET created_at = now() - interval '11 minutes' WHERE order_id = $1", [orow(11)]);
      const piErr = new Error('timeout:pi-payment');
      piErr.code = 'pi_timeout';
      lib.piGetPayment = async () => { throw piErr; };
      try {
        const r2 = await releaseCall(11, releaseDb.payViaPi);
        eq(r2.outcome, 'failed', 'retry outcome is failed (not released, not a new payment)');
        const rows = await payoutsForOrder(11);
        eq(rows.filter((p) => p.status === 'completed').length, 0, 'no completed payout');
        eq(rows.length, 2, 'two rows: the old failed one + the new processing one');
        assert(rows.every((p) => p.pi_payment_id === 'stub-lost-pay-5'), 'every row carries the SAME original payment id (nothing new created)');
        eq(rows.filter((p) => p.status === 'processing').length, 1, 'the new row stays processing with the ids — the next retry can still resolve it');
      } finally {
        lib.piGetPayment = origPiGetPayment;
      }
    });

    await test('(c6) plain failure (no paymentId) behaves exactly as before: failed + key freed, retry succeeds', async () => {
      await seedListing(12, 'active');
      await seedDeliveredOrder(12, payid('c6'));
      const failingPay = async () => { throw new Error('pi-create boom'); };
      const r1 = await releaseCall(12, failingPay);
      eq(r1.outcome, 'failed', 'first outcome');
      eq(r1.reason, 'pi-create boom', 'first reason');
      const mid = await payoutsForOrder(12);
      eq(mid.length, 1, 'one failed row');
      eq(mid[0].status, 'failed', 'row failed');
      assert(mid[0].idempotency_key.indexOf(':stale-failed:') !== -1, 'failed row key renamed (freed)');
      eq(mid[0].pi_payment_id, null, 'no Pi id recorded when no payment was created');
      const goodPay = async () => ({ paymentId: 'stub-pay-c6', txid: 'stub-txid-c6' });
      const r2 = await releaseCall(12, goodPay);
      eq(r2.outcome, 'released', 'retry outcome');
      eq(r2.paymentId, 'stub-pay-c6', 'retry payment id');
      const rows = await payoutsForOrder(12);
      eq(rows.filter((p) => p.status === 'completed').length, 1, 'exactly one completed payout (no double-pay)');
    });
  } finally {
    await cleanAll();
    await pool.end();
  }
}

(async () => {
  await runFrontendSection();
  await runApiSection();
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('FAILURES:'); failures.forEach((f) => console.log(' - ' + f)); }
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('HARNESS CRASH:', e); process.exit(2); });
