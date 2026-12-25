// Jiro — PR #65 demo purchases on TESTNET ONLY (owner's decision 2026-12-05:
// "Testnet only (safe)". Mainnet keeps the PR #59 lock byte-identical:
// a demo listing is never for sale there, so real Pi never pays for a
// demo product that will never ship).
//
// What PR #65 builds:
//   - api/payments/_lib.js: demoPurchasesAllowed() (server network via
//     _db.network() — APP_NETWORK, never the client; fail-closed false
//     on any error) gates the two PR #59 refusal points:
//     verifyUserPayment (demo -> 409 only on Mainnet) and
//     dbCreateOrderRecord (throws demo_not_for_sale only on Mainnet).
//     approve.js / complete.js / incomplete.js / _release.js are
//     UNTOUCHED — their demo branches are all driven by those two
//     points, so on Testnet a demo payment flows like a real one and
//     on Mainnet it refunds exactly as PR #59 proved.
//   - index.html: demoBuyAllowed() (PI_SANDBOX — the existing runtime
//     network flag) gates the client demo locks: addToCart, the card
//     cart button, the product-page Pay button, the payForListing guard,
//     the cart-checkout drop, and the agreed-price guard. The
//     «Demo product» badge pill and the payErrorText mapping stay
//     (honest label on Testnet, live lock message on Mainnet).
//   - No new env var, no migration, no new i18n keys (930 stays 930),
//     still 12 Vercel functions.
//
// What a Testnet demo purchase DOES (documented honestly — do not
// invent a seller wallet, auto-ship, or auto-release): the buyer pays
// Test-Pi, Pi approve + complete run, the order is created in escrow
// with the demo seller (the owner uid — the 013 seed's seller). No
// seller can ever ship a demo product, so the flow dead-ends: either
// the buyer opens a dispute and is refunded, or the 5-day inspection
// window auto-releases the Test-Pi to the seller. Test-Pi only.
// The owner cannot test-buy his own demo listings (the zOwnListing
// self-purchase block is untouched) — another account (e.g. Dr. Ali)
// must be the buyer.
//
// Run from this scratch root:
//   TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/<db>"
//     TEST_ALLOW_NON_NEON=1 node test_pr65_demo_purchase_testnet.js
// The jsdom section needs jsdom (harness-deps/node_modules/jsdom or
// /tmp/harness/node_modules/jsdom); without it that section is skipped.
'use strict';
const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, 'jiro-site');
const MIGRATION_012 = path.join(__dirname, 'plan-b', 'migrations', '012-demo-media-gate.sql');
const MIGRATION_013 = path.join(__dirname, 'plan-b', 'migrations', '013-demo-products-seed.sql');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');
const libJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_lib.js'), 'utf-8');
const approveJs = fs.readFileSync(path.join(SITE, 'api', 'payments', 'approve.js'), 'utf-8');
const completeJs = fs.readFileSync(path.join(SITE, 'api', 'payments', 'complete.js'), 'utf-8');
const incompleteJs = fs.readFileSync(path.join(SITE, 'api', 'payments', 'incomplete.js'), 'utf-8');

const BUYER65 = 'c65b0000-0000-4000-8000-000000000001';
const SELLER65 = 'c65b0000-0000-4000-8000-000000000002';
const OWNER65 = 'ffa50fa0-0cff-4e81-8914-d1a2bb8dc6d8'; // the demo seed's seller (013)
const REAL65 = 'c65b0000-0000-4000-8000-000000000101';
const APIKEY = 'test-api-key-65';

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
  console.log('\nPR65: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}
function round2(n) { return Math.round(Number(n) * 100) / 100; }

// Flip APP_NETWORK for one call, then restore it. _db.network() reads
// the env on every call, so this flips demoPurchasesAllowed() too.
async function withNetwork(net, fn) {
  const prev = process.env.APP_NETWORK;
  process.env.APP_NETWORK = net;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.APP_NETWORK;
    else process.env.APP_NETWORK = prev;
  }
}

// ---------------------------------------------------------------------------
// Section A — source (no DB)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  section('A — source markers');

  await test('(a1) _lib.js: demoPurchasesAllowed() exists, reads the server network, fails closed', async () => {
    assert(libJs.indexOf('function demoPurchasesAllowed()') >= 0, 'demoPurchasesAllowed is defined');
    assert(libJs.indexOf("return dbm().network() === 'testnet'") >= 0, 'it reads the server network via _db.network()');
    assert(libJs.indexOf('} catch (e) { return false; }') >= 0, 'any error fails CLOSED to false');
    assert(libJs.indexOf('demoPurchasesAllowed, dbWithTx,') >= 0, 'it is exported');
    assert(libJs.indexOf('process.env.DEMO') === -1, 'no new DEMO env var was invented');
    assert(libJs.indexOf("if (!demoPurchasesAllowed() && await listingIsDemo(entry.id)) return { ok: false, code: 'demo_not_for_sale' };") >= 0, 'verifyUserPayment refuses demo rows only when demo purchases are NOT allowed');
    assert(libJs.indexOf('if (lines.length && !demoPurchasesAllowed()) {') >= 0, 'dbCreateOrderRecord refuses demo rows only when demo purchases are NOT allowed');
    assert(libJs.indexOf("if (demoRow) throw new Error('demo_not_for_sale');") >= 0, 'the throw itself is unchanged');
  });

  await test('(a2) approve/complete/incomplete demo branches are UNTOUCHED (Mainnet behaviour identical)', async () => {
    assert(approveJs.indexOf("if (v.code === 'demo_not_for_sale') return lib.genericError(res, 409, 'demo_not_for_sale', reqId);") >= 0, 'approve.js still maps demo to 409');
    assert(completeJs.indexOf("if (_v2.code === 'demo_not_for_sale') {") >= 0, 'complete.js still has the W1 demo branch');
    assert(completeJs.indexOf("if (v.code === 'demo_not_for_sale') return res.status(409).json({ error: 'demo_not_for_sale', requestId: reqId });") >= 0, 'complete.js main-path 409 is unchanged');
    assert(completeJs.indexOf("if (e && e.message === 'demo_not_for_sale') _demoOut = true;") >= 0, 'complete.js _demoOut mapping is unchanged');
    assert(incompleteJs.indexOf("if (v.code === 'demo_not_for_sale') return res.status(409).json({ error: 'demo_not_for_sale', requestId: reqId });") >= 0, 'incomplete.js main-path 409 is unchanged');
  });

  await test('(a3) client: demoBuyAllowed() gates every demo purchase lock, badge + error mapping stay', async () => {
    assert(html.indexOf('function demoBuyAllowed(){ return !!PI_SANDBOX; }') >= 0, 'demoBuyAllowed reads the existing PI_SANDBOX flag');
    assert(html.indexOf('if(listingIsDemo(l) && !demoBuyAllowed()){ if(!silent) toast(t("zDemoNotForSale")); return; }') >= 0, 'addToCart refuses demo only when buying is not allowed');
    assert(html.indexOf('((listingIsDemo(l) && !demoBuyAllowed()) ? "<button type=\\"button\\" class=\\"act-btn cart\\" disabled') >= 0, 'the card cart button is disabled for demo only when buying is not allowed');
    assert(html.indexOf('||(listingIsDemo(l) && !demoBuyAllowed())?"disabled":""') >= 0, 'the product-page Pay button is disabled for demo only when buying is not allowed');
    assert(html.indexOf('(listingIsDemo(l) && !demoBuyAllowed()) ? esc(t("zDemoNotForSale"))') >= 0, 'the Pay button label is the demo refusal only when buying is not allowed');
    assert(html.indexOf('if(listingIsDemo(l) && !demoBuyAllowed()){ prodState.payError=t("zDemoNotForSale"); renderProduct(m, l.id); return; }') >= 0, 'the payForListing guard is gated');
    assert(html.indexOf('listingIsDemo(s.l) && !demoBuyAllowed()) || s.l.sold') >= 0, 'the cart-checkout drop is gated');
    assert(html.indexOf('if(listingIsDemo(l) && !demoBuyAllowed()) return Promise.reject(new Error("DEMO_LISTING"));') >= 0, 'the agreed-price guard is gated');
    assert(html.indexOf('esc(t("xDemoProduct"))') >= 0, 'the Demo product badge pill is still rendered');
    assert(html.indexOf('if(err && err.message==="DEMO_LISTING") return t("zDemoNotForSale");') >= 0, 'payErrorText still maps DEMO_LISTING');
  });

  await test('(a4) still 12 Vercel functions, no new api file, index.html 2026-12-25 size, i18n still 937', async () => {
    const apiFiles = [];
    (function walk(dir) {
      for (const f of fs.readdirSync(dir)) {
        const p = path.join(dir, f);
        if (fs.statSync(p).isDirectory()) walk(p);
        else if (f.endsWith('.js')) apiFiles.push(p);
      }
    })(path.join(SITE, 'api'));
    eq(apiFiles.length, 16, '16 js files under api/ (got ' + apiFiles.length + ')');
    const fns = apiFiles.filter((p) => path.basename(p)[0] !== '_');
    eq(fns.length, 12, '12 Vercel functions (non-underscore files, got ' + fns.length + ')');
    assert(!fs.existsSync(path.join(SITE, 'api', 'disputes.js')), 'api/disputes.js was NOT recreated');
    assert(!fs.existsSync(path.join(SITE, 'api', 'extensions.js')), 'api/extensions.js was NOT recreated');
    // 2026-12-25 audit build: staging 1,484,952 B / mainnet 1,484,913 B
    // (mainnet lacks the second staging admin UID, -39 B).
    const idxSize = fs.statSync(path.join(SITE, 'index.html')).size;
    assert(idxSize === 1484952 || idxSize === 1484913, 'index.html is the 2026-12-25 build (staging 1484952 / mainnet 1484913, got ' + idxSize + ')');
    const vk = path.join(SITE, 'validation-key.txt');
    assert(fs.existsSync(vk) && fs.statSync(vk).size === 128, 'validation-key.txt present (128 B, branch-specific Pi validation key)');
  });
}

// ---------------------------------------------------------------------------
// Section B — API (Postgres)
// ---------------------------------------------------------------------------
async function runApiSection() {
  section('B — API (Postgres)');
  const TEST_URL = process.env.TEST_DATABASE_URL;
  if (!TEST_URL) { console.log('SKIP  API section: TEST_DATABASE_URL is not set (see header).'); skipped++; return; }
  if (TEST_URL.indexOf('neon.tech') === -1 && !process.env.TEST_ALLOW_NON_NEON) {
    console.log('SKIP  API section: TEST_DATABASE_URL is not a Neon URL and TEST_ALLOW_NON_NEON is not set.');
    skipped++;
    return;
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
  process.env.PI_API_KEY = APIKEY;
  process.env.PRICE_SIGN_SECRET = 'test-price-sign-secret-65';
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));
  process.env.AI_API_KEY = process.env.AI_API_KEY || 'test-ai-key-65';
  process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret-65';
  // PR #73 (V8-P3): APP_NETWORK is required — no silent testnet default.
  // Pin it explicitly; (b1) flips it and restores it.
  process.env.APP_NETWORK = 'testnet';

  // Same order as PR #59: 012 first (the gate must already exempt demo
  // rows before any demo media is deleted), cleanAll, then 013 re-seeds.
  await pool.query(fs.readFileSync(MIGRATION_012, 'utf-8'));
  await cleanAll();
  await pool.query(fs.readFileSync(MIGRATION_013, 'utf-8'));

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
  process.env.ADMIN_PI_UIDS = OWNER65;
  const lib = require(path.join(SITE, 'api', 'payments', '_lib.js'));
  const listingsHandler = require(path.join(SITE, 'api', 'listings.js'));
  const approveHandler = require(path.join(SITE, 'api', 'payments', 'approve.js'));
  const completeHandler = require(path.join(SITE, 'api', 'payments', 'complete.js'));
  const origPiGetPayment = lib.piGetPayment;
  const origPiGetMe = lib.piGetMe;
  const origVerifyUserPayment = lib.verifyUserPayment;
  const TOKENS = {
    'token-buyer65': { uid: BUYER65, username: 'buyer65' },
    'token-seller65': { uid: SELLER65, username: 'seller65' },
    'token-owner65': { uid: OWNER65, username: 'motasemhamed' },
  };
  lib.piGetMe = async (token) => TOKENS[token] || null;

  const NOW = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const payid = (n) => 'pay-pr65-' + n;
  const oid = (n) => 'c65d1000-0000-4000-8000-' + String(n).padStart(12, '0');
  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.9.0.' + reqSeq }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  const feed = () => call(listingsHandler, { method: 'GET' });
  async function seedUsers() {
    await pool.query(
      'INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER65, 'buyer65', 'Buyer 65', false, SELLER65, 'seller65', 'Seller 65', true]);
  }
  async function seedReal() {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        "INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, grade, brand, price_pi, display_price_pi, country, city, network, status, review_status, reviewed_by_uid, reviewed_at, is_demo, legacy_stub, photo_count, has_video, has_diagnostic, view_count, created_at, updated_at) VALUES ($1,$2,'PR65 Real LED Lamp','A real LED desk lamp, tested and working.','None','electronics','new','excellent','Generic',100,102,'Egypt','Cairo','testnet','active','approved',$3,now(),FALSE,FALSE,1,TRUE,FALSE,0,now(),now()) ON CONFLICT (id) DO NOTHING",
        [REAL65, SELLER65, SELLER65]);
      await pool.query(
        "INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'photo','assets/demo/phone.jpg',$2) ON CONFLICT DO NOTHING",
        [REAL65, SELLER65]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  // One fresh demo row per purchase test, cheapest first. A successful
  // Testnet purchase marks its listing SOLD (the B2-01 one-of-a-kind
  // guard in dbCreateOrderRecord), so tests must NOT share a row — a
  // re-used row would answer listing_sold instead of the demo gate.
  async function demoRowAt(offset) {
    const r = await pool.query("SELECT id, title, price_pi, display_price_pi FROM listings WHERE is_demo AND seller_uid = $1 ORDER BY price_pi ASC, id ASC LIMIT 1 OFFSET $2", [OWNER65, offset]);
    return r.rows[0];
  }
  async function seedPayment(pid, buyerUid, order, amount, status) {
    await pool.query(
      'INSERT INTO payments (pi_payment_id, payer_uid, amount_pi, status, network, order_payload, txid, completed_at) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8) ' +
      'ON CONFLICT (pi_payment_id) DO UPDATE SET status = EXCLUDED.status, order_payload = EXCLUDED.order_payload, txid = EXCLUDED.txid, completed_at = EXCLUDED.completed_at',
      [pid, buyerUid, amount, status, 'testnet', JSON.stringify(order), status === 'completed' ? 'tx-' + pid : null, status === 'completed' ? iso(NOW) : null]);
  }
  function approvedDto(pid, buyerUid, amount) {
    return {
      identifier: pid, amount, user_uid: buyerUid, memo: '', direction: 'user_to_app', network: 'testnet',
      transaction: { txid: 'tx-' + pid },
      status: { developer_approved: true, transaction_verified: true, developer_completed: false, cancelled: false },
    };
  }
  function unapprovedDto(pid, buyerUid, amount) {
    return {
      identifier: pid, amount, user_uid: buyerUid, memo: '', direction: 'user_to_app', network: 'testnet',
      transaction: {},
      status: { developer_approved: false, transaction_verified: false, developer_completed: false, cancelled: false },
    };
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
  async function itemsForOrder(orderId) {
    const r = await pool.query('SELECT * FROM order_items WHERE order_id = $1 ORDER BY listing_id', [orderId]);
    return r.rows;
  }
  async function listingStatus(id) {
    const r = await pool.query('SELECT status FROM listings WHERE id = $1', [id]);
    return r.rows[0] ? r.rows[0].status : null;
  }
  function restorePiStubs() {
    lib.piGetPayment = origPiGetPayment;
    lib.piGetMe = async (token) => TOKENS[token] || null;
    lib.verifyUserPayment = origVerifyUserPayment;
  }
  function demoOrder(demo, sig) {
    return { listingId: demo.id, sellerUid: OWNER65, displayPrice: Number(demo.display_price_pi), shipping: 0.6, priceSig: sig || null };
  }
  async function cleanAll() {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      const made = await pool.query("SELECT id FROM orders WHERE pi_payment_id LIKE $1", ['pay-pr65-%']);
      const allIds = made.rows.map((r) => r.id);
      if (allIds.length) {
        await pool.query('DELETE FROM payouts WHERE order_id = ANY($1)', [allIds]);
        await pool.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [allIds]);
        await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [allIds]);
        await pool.query('DELETE FROM disputes WHERE order_id = ANY($1)', [allIds]);
        await pool.query('DELETE FROM order_items WHERE order_id = ANY($1)', [allIds]);
        await pool.query('DELETE FROM orders WHERE id = ANY($1)', [allIds]);
      }
      await pool.query('DELETE FROM paid_without_order WHERE pi_payment_id LIKE $1', ['pay-pr65-%']);
      await pool.query('DELETE FROM payments WHERE pi_payment_id LIKE $1', ['pay-pr65-%']);
      await pool.query('DELETE FROM listing_media WHERE listing_id IN (SELECT id FROM listings WHERE seller_uid = $1 AND is_demo)', [OWNER65]);
      await pool.query('DELETE FROM listings WHERE seller_uid = $1 AND is_demo', [OWNER65]);
      await pool.query('DELETE FROM listing_media WHERE listing_id = $1', [REAL65]);
      await pool.query('DELETE FROM listings WHERE id = $1', [REAL65]);
      await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER65, SELLER65]]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  try {
    await seedUsers();
    await seedReal();

    await test('(b1) demoPurchasesAllowed() truth table: unset false (PR #73), testnet true, mainnet false, bogus false (no throw)', async () => {
      delete process.env.APP_NETWORK;
      eq(lib.demoPurchasesAllowed(), false, 'unset APP_NETWORK fails CLOSED (PR #73: no silent testnet default)');
      await withNetwork('testnet', async () => { eq(lib.demoPurchasesAllowed(), true, 'testnet -> allowed'); });
      await withNetwork('mainnet', async () => { eq(lib.demoPurchasesAllowed(), false, 'mainnet -> NOT allowed'); });
      let threw = null;
      try { await withNetwork('bogus', async () => { eq(lib.demoPurchasesAllowed(), false, 'bogus APP_NETWORK fails CLOSED to false'); }); }
      catch (e) { threw = e; }
      eq(threw, null, 'a bogus APP_NETWORK must not throw out of demoPurchasesAllowed');
      // (b1) deleted the var at its start; restore the suite's explicit
      // testnet pin so the tests after it can call db.network().
      process.env.APP_NETWORK = 'testnet';
      eq(process.env.APP_NETWORK, 'testnet', 'APP_NETWORK is testnet again after the flips');
    });

    await test('(b2) TESTNET dbCreateOrderRecord for a demo listing CREATES the escrow order (no throw)', async () => {
      const demo = await demoRowAt(0);
      assert(demo, 'a demo row exists in the DB');
      const total = round2(Number(demo.display_price_pi) + 0.6);
      const order = demoOrder(demo, 'sig-not-checked-here');
      const out = await lib.dbCreateOrderRecord(payid('b2'), BUYER65, order, total, oid(1));
      assert(out && out.orderId, 'an order id is returned');
      const row = await orderByPayment(payid('b2'));
      assert(row, 'the orders row exists');
      eq(row.status, 'escrow_paid', 'the order is escrow_paid');
      eq(row.buyer_uid, BUYER65, 'the buyer is BUYER65');
      eq(row.seller_uid, OWNER65, 'the seller is the demo seed owner');
      eq(row.listing_id, demo.id, 'the order is for the demo listing');
      eq(Number(row.amount_total_pi), total, 'the total is price + shipping');
      eq(row.network, 'testnet', 'the order network is testnet');
      const items = await itemsForOrder(row.id);
      eq(items.length, 1, 'exactly one order_items row');
      eq(items[0].listing_id, demo.id, 'the item is the demo listing');
      eq(await listingStatus(demo.id), 'sold', 'the demo listing is marked sold — one unique item, one sale (B2-01 guard)');
    });

    await test('(b3) TESTNET verifyUserPayment (REAL) returns ok for a demo payment', async () => {
      const demo = await demoRowAt(1);
      const fr = await feed();
      const feedRow = fr.body.listings.filter((x) => x.id === demo.id)[0];
      assert(feedRow && feedRow.priceSig, 'the feed signs the demo row');
      const amount = round2(Number(demo.display_price_pi) + 0.6);
      const dto = unapprovedDto(payid('b3'), BUYER65, amount);
      const savedFetch = global.fetch;
      global.fetch = async () => ({ ok: true, json: async () => dto, text: async () => JSON.stringify(dto) });
      try {
        const v = await lib.verifyUserPayment(APIKEY, { uid: BUYER65, username: 'buyer65' }, payid('b3'), {
          requireNotApproved: true, requireNotCompleted: true, order: demoOrder(demo, feedRow.priceSig),
        });
        eq(v.ok, true, 'verify is ok on Testnet for a demo listing, got ' + JSON.stringify(v).slice(0, 200));
        assert(v.payment, 'verify returns the payment');
      } finally {
        global.fetch = savedFetch;
        restorePiStubs();
      }
    });

    await test('(b4) TESTNET approve.js (REAL verify) returns 200 and DOES call Pi approve for a demo listing', async () => {
      const demo = await demoRowAt(2);
      const fr = await feed();
      const feedRow = fr.body.listings.filter((x) => x.id === demo.id)[0];
      assert(feedRow && feedRow.priceSig, 'the feed signs the demo row');
      const amount = round2(Number(demo.display_price_pi) + 0.6);
      const dto = unapprovedDto(payid('b4'), BUYER65, amount);
      let approveCalls = 0;
      const savedFetch = global.fetch;
      global.fetch = async (url) => {
        if (String(url).indexOf('/approve') !== -1) approveCalls++;
        return { ok: true, json: async () => dto, text: async () => JSON.stringify(dto) };
      };
      try {
        const req = fakeReq({ method: 'POST', token: 'token-buyer65', body: { paymentId: payid('b4'), order: demoOrder(demo, feedRow.priceSig) } });
        const res = fakeRes();
        await approveHandler(req, res);
        eq(res.statusCode, 200, 'status is 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body).slice(0, 300));
        eq(res.body && res.body.ok, true, 'the body says ok');
        eq(approveCalls, 1, 'exactly one Pi approve call was made');
        const pay = await paymentRow(payid('b4'));
        assert(pay, 'a payments row was stored');
        eq(pay.status, 'approved', 'the payment row is approved');
      } finally {
        global.fetch = savedFetch;
        restorePiStubs();
      }
    });

    await test('(b5) TESTNET complete.js (REAL verify) creates the escrow order for a demo listing, no refund', async () => {
      const demo = await demoRowAt(3);
      const fr = await feed();
      const feedRow = fr.body.listings.filter((x) => x.id === demo.id)[0];
      assert(feedRow && feedRow.priceSig, 'the feed signs the demo row');
      const amount = round2(Number(demo.display_price_pi) + 0.6);
      const order = demoOrder(demo, feedRow.priceSig);
      await seedPayment(payid('b5'), BUYER65, order, amount, 'approved');
      const dto = approvedDto(payid('b5'), BUYER65, amount);
      const savedFetch = global.fetch;
      global.fetch = async () => ({ ok: true, json: async () => dto, text: async () => JSON.stringify(dto) });
      try {
        const req = fakeReq({ method: 'POST', token: 'token-buyer65', body: { paymentId: payid('b5'), txid: 'tx-' + payid('b5'), order } });
        const res = fakeRes();
        await completeHandler(req, res);
        eq(res.statusCode, 200, 'status is 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body).slice(0, 300));
        const row = await orderByPayment(payid('b5'));
        assert(row, 'the escrow order row exists');
        eq(row.status, 'escrow_paid', 'the order is escrow_paid');
        eq(row.seller_uid, OWNER65, 'the seller is the demo seed owner');
        eq(Number(row.amount_total_pi), amount, 'the total matches the paid amount');
        eq(await ledgerRow(payid('b5')), null, 'NO paid_without_order ledger row (no refund path taken)');
        eq(await listingStatus(demo.id), 'sold', 'the demo listing is marked sold (one unique item, one sale)');
      } finally {
        global.fetch = savedFetch;
        restorePiStubs();
      }
    });

    await test('(b6) MAINNET dbCreateOrderRecord for a demo listing still throws demo_not_for_sale, no order', async () => {
      const demo = await demoRowAt(4);
      const total = round2(Number(demo.display_price_pi) + 0.6);
      const order = demoOrder(demo, 'sig-not-checked-here');
      let threw = null;
      await withNetwork('mainnet', async () => {
        try {
          await lib.dbCreateOrderRecord(payid('b6'), BUYER65, order, total, oid(2));
        } catch (e) { threw = e; }
      });
      assert(threw, 'dbCreateOrderRecord throws for a demo listing on Mainnet');
      eq(threw && threw.message, 'demo_not_for_sale', 'the throw names demo_not_for_sale');
      eq(await orderByPayment(payid('b6')), null, 'no orders row was created');
    });

    await test('(b7) MAINNET approve.js (REAL verify) still 409 demo_not_for_sale, no Pi approve call', async () => {
      const demo = await demoRowAt(5);
      const fr = await feed();
      const feedRow = fr.body.listings.filter((x) => x.id === demo.id)[0];
      assert(feedRow && feedRow.priceSig, 'the feed signs the demo row');
      const amount = round2(Number(demo.display_price_pi) + 0.6);
      const dto = unapprovedDto(payid('b7'), BUYER65, amount);
      let approveCalls = 0;
      const savedFetch = global.fetch;
      global.fetch = async (url) => {
        if (String(url).indexOf('/approve') !== -1) approveCalls++;
        return { ok: true, json: async () => dto, text: async () => JSON.stringify(dto) };
      };
      try {
        let res;
        await withNetwork('mainnet', async () => {
          const req = fakeReq({ method: 'POST', token: 'token-buyer65', body: { paymentId: payid('b7'), order: demoOrder(demo, feedRow.priceSig) } });
          res = fakeRes();
          await approveHandler(req, res);
        });
        eq(res.statusCode, 409, 'status is 409, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
        eq(res.body && res.body.error, 'demo_not_for_sale', 'error is demo_not_for_sale');
        eq(approveCalls, 0, 'no Pi approve call was made');
        eq(await paymentRow(payid('b7')), null, 'no payments row was stored');
      } finally {
        global.fetch = savedFetch;
        restorePiStubs();
      }
    });

    await test('(b8) MAINNET complete on a demo listing (verify stubbed ok) still 409 + refundPending + ledger, NO order', async () => {
      const demo = await demoRowAt(6);
      const amount = round2(Number(demo.display_price_pi) + 0.6);
      const order = demoOrder(demo, 'stub-sig-not-checked');
      await seedPayment(payid('b8'), BUYER65, order, amount, 'approved');
      lib.piGetMe = async () => ({ uid: BUYER65, username: 'buyer65' });
      lib.verifyUserPayment = async () => ({ ok: true, payment: approvedDto(payid('b8'), BUYER65, amount) });
      lib.piGetPayment = async () => approvedDto(payid('b8'), BUYER65, amount);
      const savedFetch = global.fetch;
      global.fetch = async () => ({ ok: true, json: async () => ({}), text: async () => ('') });
      try {
        let res;
        await withNetwork('mainnet', async () => {
          const req = fakeReq({ method: 'POST', token: 'token-buyer65', body: { paymentId: payid('b8'), txid: 'tx-' + payid('b8'), order } });
          res = fakeRes();
          await completeHandler(req, res);
        });
        eq(res.statusCode, 409, 'status is 409, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
        eq(res.body && res.body.error, 'demo_not_for_sale', 'error is demo_not_for_sale');
        eq(res.body && res.body.refundPending, true, 'refundPending is true (money moved at Pi)');
        eq(await orderByPayment(payid('b8')), null, 'no order row for the demo payment');
        const led = await ledgerRow(payid('b8'));
        assert(led, 'ledger row exists');
        eq(led.reason, 'demo_not_for_sale', 'ledger reason is demo_not_for_sale');
        eq(await listingStatus(demo.id), 'active', 'the demo listing stays active');
      } finally {
        global.fetch = savedFetch;
        restorePiStubs();
      }
    });
  } catch (e) {
    console.log('API section error: ' + String((e && e.message) || e));
    failed++;
    failures.push('API section crashed: ' + String((e && e.message) || e));
  } finally {
    try { await cleanAll(); } catch (_) {}
    try { await pool.query(fs.readFileSync(path.join(__dirname, 'plan-b', 'migrations', '012-demo-media-gate.sql'), 'utf-8')); } catch (_) {}
    try { await pool.end(); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// Section C — frontend (jsdom, TWO boots: Testnet host + Mainnet host)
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
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 10; i++) await tick(20); };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    const okResp = (obj) => Promise.resolve({
      ok: true, status: 200,
      json: async () => obj, text: async () => JSON.stringify(obj),
    });
    if (u.pathname === '/api/listings' && method === 'GET') return okResp({ ok: true, listings: [] });
    if (u.pathname === '/api/ratings' && method === 'GET') {
      if (u.searchParams.get('listingId')) return okResp({ ok: true, listingId: u.searchParams.get('listingId'), average: null, count: 0, reviews: [] });
      return okResp({ ok: true, profile: { uid: u.searchParams.get('uid'), name: null, verified: false, memberSince: null, stars: { overall: { avg: null, count: 0 }, asSeller: { avg: null, count: 0 }, asBuyer: { avg: null, count: 0 } }, deals: { total: 0, successful: 0 }, seriousness: null, tier: 'hesitant', disputes: { total: 0, won: 0, lost: 0, open: 0 }, latest: [] } });
    }
    if (u.pathname === '/api/payments/sign' && method === 'POST') return okResp({ ok: true, sig: 'sig-test', uid: BUYER65 });
    return okResp({ ok: true, orders: [], listings: [] });
  }
  // Boot the app once per network. The URL decides PI_SANDBOX:
  // jiro-site-eta (Testnet) -> true, validation-key-sandy (Mainnet) -> false.
  function bootDom(url, viewerUid, viewerName) {
    const dom = new JSDOM(html, {
      url,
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
    // Signed in as a BUYER (not the demo seller): the demo guard must
    // fire for the buyer, never the own-listing guard.
    w.profile = { name: viewerName, piUsername: viewerName.toLowerCase().replace(/ /g, ''), piUid: viewerUid, role: 'buyer', authMethod: 'pi', interests: [] };
    w.piAuth = { uid: viewerUid, username: viewerName.toLowerCase().replace(/ /g, ''), sdk: true, savedAt: Date.now() };
    w.piAccessToken = 'token-' + viewerUid.slice(0, 8);
    w.lang = 'en';
    w.orders = [];
    return { dom, w };
  }
  function demoListing(id, uuid) {
    // A demo listing needs a real photo for the product page:
    // renderProduct shows the empty box (no #p-pay) when
    // listingHasPhoto is false, and listingOwnPhoto only counts
    // imageUrl / imageAsset — photoCount alone does not count.
    return { id, uuid, demo: true, title: 'Demo Lamp', category: 'electronics', pricePi: 2, displayPricePi: 2.04, status: 'active', sellerUid: OWNER65, priceSellerUid: OWNER65, sellerName: 'motasemhamed', hasVideo: false, photoCount: 1, priceSig: 'sig-test', condition: 'new', governorate: 'Cairo', city: 'Cairo', imageAsset: 'headphones' };
  }
  function realListing(id, uuid) {
    return { id, uuid, demo: false, title: 'Real Lamp', category: 'electronics', pricePi: 100, displayPricePi: 102, status: 'active', sellerUid: SELLER65, priceSellerUid: SELLER65, sellerName: 'seller65', hasVideo: true, photoCount: 1, priceSig: 'sig-test', condition: 'new', governorate: 'Cairo', city: 'Cairo' };
  }

  const tn = bootDom('https://jiro-site-eta.vercel.app/', BUYER65, 'Buyer 65');
  const mn = bootDom('https://validation-key-sandy.vercel.app/', BUYER65, 'Buyer 65');
  await flush();

  await test('(c0) the network flag: PI_SANDBOX true on the Testnet host, false on the Mainnet host', async () => {
    eq(tn.w.PI_SANDBOX, true, 'Testnet host -> PI_SANDBOX true');
    eq(mn.w.PI_SANDBOX, false, 'Mainnet host -> PI_SANDBOX false');
    eq(tn.w.demoBuyAllowed(), true, 'Testnet -> demoBuyAllowed() true');
    eq(mn.w.demoBuyAllowed(), false, 'Mainnet -> demoBuyAllowed() false');
  });

  await test('(c1) i18n is still 937 keys/language, xDemoProduct present on both networks', async () => {
    for (const [name, w] of [['Testnet', tn.w], ['Mainnet', mn.w]]) {
      const STRINGS = w.STRINGS;
      const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
      const counts = {};
      for (const lang of LANGS) counts[lang] = Object.keys(STRINGS[lang] || {}).length;
      const uniq = [...new Set(Object.values(counts))];
      eq(uniq.length, 1, name + ': all languages have the same key count (got ' + JSON.stringify(counts) + ')');
      eq(uniq[0], 937, name + ': merged count is still 937 (PR #65 adds no keys)');
      eq(STRINGS.en.xDemoProduct, 'Demo product', name + ': en xDemoProduct is authored');
    }
  });

  await test('(c2) addToCart: Testnet ADDS a demo listing; Mainnet REFUSES it (toast + empty cart)', async () => {
    const demoTn = demoListing(991001, 'demo-uuid-tn-1');
    const demoMn = demoListing(991001, 'demo-uuid-mn-1');
    tn.w.listings.push(demoTn);
    mn.w.listings.push(demoMn);
    tn.w.addToCart(991001);
    eq(tn.w.cartItems[991001], 1, 'Testnet: the demo listing IS in the cart');
    mn.w.addToCart(991001);
    eq(mn.w.cartItems[991001], undefined, 'Mainnet: the demo listing is NOT in the cart');
    eq(mn.dom.window.document.getElementById('toast').textContent, mn.w.t('zDemoNotForSale'), 'Mainnet: the toast says the demo is not for sale');
    // A real listing still adds on both networks (the change is demo-only).
    const realTn = realListing(991002, 'real-uuid-tn-1');
    const realMn = realListing(991002, 'real-uuid-mn-1');
    tn.w.listings.push(realTn);
    mn.w.listings.push(realMn);
    tn.w.addToCart(991002);
    mn.w.addToCart(991002);
    eq(tn.w.cartItems[991002], 1, 'Testnet: the real listing IS in the cart');
    eq(mn.w.cartItems[991002], 1, 'Mainnet: the real listing IS in the cart');
  });

  await test('(c3) card cart button: Testnet demo has a live data-cart button; Mainnet demo is disabled', async () => {
    const demoTn = demoListing(991003, 'demo-uuid-tn-3');
    const demoMn = demoListing(991003, 'demo-uuid-mn-3');
    const htmlTn = tn.w.cardActionsHTML(demoTn);
    const htmlMn = mn.w.cardActionsHTML(demoMn);
    assert(htmlTn.indexOf('data-cart="991003"') >= 0, 'Testnet: the demo card has a live cart button');
    assert(htmlTn.indexOf('disabled') === -1 || htmlTn.indexOf('data-cart="991003"') >= 0, 'Testnet: the cart button is not the disabled demo one');
    assert(htmlMn.indexOf('disabled') >= 0, 'Mainnet: the demo card cart button is disabled');
    assert(htmlMn.indexOf('Demo product') >= 0, 'Mainnet: the disabled button still says Demo product');
  });

  await test('(c4) product-page Pay button: Testnet ENABLED with Pay with Pi; Mainnet DISABLED with the demo refusal', async () => {
    const demoTn = demoListing(991004, 'demo-uuid-tn-4');
    const demoMn = demoListing(991004, 'demo-uuid-mn-4');
    tn.w.listings.push(demoTn);
    mn.w.listings.push(demoMn);
    tn.w.view = { name: 'product', id: 991004 };
    tn.w.renderView();
    await flush();
    mn.w.view = { name: 'product', id: 991004 };
    mn.w.renderView();
    await flush();
    const btnTn = tn.dom.window.document.getElementById('p-pay');
    const btnMn = mn.dom.window.document.getElementById('p-pay');
    assert(btnTn, 'Testnet: the Pay button renders');
    assert(btnMn, 'Mainnet: the Pay button renders');
    eq(btnTn.disabled, false, 'Testnet: the Pay button is ENABLED for a demo listing');
    assert(btnTn.textContent.indexOf('Pay with Pi') >= 0, 'Testnet: the button says Pay with Pi, got: ' + btnTn.textContent);
    eq(btnMn.disabled, true, 'Mainnet: the Pay button is DISABLED for a demo listing');
    eq(btnMn.textContent, mn.w.t('zDemoNotForSale'), 'Mainnet: the button says the demo is not for sale');
  });

  await test('(c5) cart checkout: Testnet KEEPS the demo in the cart; Mainnet DROPS it with the demo reason', async () => {
    // Fresh cart on both doms, demo only. Clicking checkout drops what
    // cannot be bought BEFORE any Pi call is attempted.
    const demoTn = demoListing(991005, 'demo-uuid-tn-5');
    const demoMn = demoListing(991005, 'demo-uuid-mn-5');
    tn.w.listings.push(demoTn);
    mn.w.listings.push(demoMn);
    tn.w.cartItems = { 991005: 1 };
    mn.w.cartItems = { 991005: 1 };
    tn.w.view = { name: 'cart' };
    tn.w.renderView();
    mn.w.view = { name: 'cart' };
    mn.w.renderView();
    await flush();
    const btnTn = tn.dom.window.document.getElementById('cart-checkout');
    const btnMn = mn.dom.window.document.getElementById('cart-checkout');
    assert(btnTn, 'Testnet: the checkout button renders');
    assert(btnMn, 'Mainnet: the checkout button renders');
    btnTn.click();
    btnMn.click();
    await flush();
    eq(tn.w.cartItems[991005], 1, 'Testnet: the demo SURVIVES the checkout filter (still in the cart)');
    eq(mn.w.cartItems[991005], undefined, 'Mainnet: the demo was DROPPED at checkout');
    assert(mn.dom.window.document.getElementById('toast').textContent.indexOf(mn.w.t('zDemoNotForSale')) >= 0, 'Mainnet: the toast names the demo refusal');
  });

  await test('(c6) the owner still cannot buy his OWN demo listing on Testnet (zOwnListing, not the demo error)', async () => {
    // Switch the Testnet dom to the demo seller (the owner) and try.
    tn.w.piAuth = { uid: OWNER65, username: 'motasemhamed', sdk: true, savedAt: Date.now() };
    tn.w.profile = { name: 'Motasem', piUsername: 'motasemhamed', piUid: OWNER65, role: 'seller', authMethod: 'pi', interests: [] };
    const demo = demoListing(991006, 'demo-uuid-tn-6');
    tn.w.listings.push(demo);
    tn.w.cartItems = {};
    tn.w.addToCart(991006);
    eq(tn.w.cartItems[991006], undefined, 'the owner cannot add his own demo listing to the cart');
    eq(tn.dom.window.document.getElementById('toast').textContent, tn.w.t('zOwnListing'), 'the refusal is the own-listing rule, not the demo rule');
  });

  await test('(c7) the home grid still shows the Demo product badge on BOTH networks', async () => {
    tn.w.view = { name: 'home' };
    tn.w.renderView();
    mn.w.view = { name: 'home' };
    mn.w.renderView();
    await flush();
    assert(tn.dom.window.document.body.textContent.indexOf('Demo product') >= 0, 'Testnet: the home grid shows the Demo product badge');
    assert(mn.dom.window.document.body.textContent.indexOf('Demo product') >= 0, 'Mainnet: the home grid shows the Demo product badge');
  });
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
(async () => {
  await runSourceSection();
  await runApiSection();
  await runFrontendSection();
  summary();
})().catch((e) => {
  console.log('PR65 runner crashed: ' + String((e && e.message) || e));
  console.log((e && e.stack) || '(no stack)');
  process.exit(1);
});
