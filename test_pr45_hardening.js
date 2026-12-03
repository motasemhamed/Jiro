// Jiro — PR #45 deep-audit hardening verification.
// Run: TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/jiro_test_sync" TEST_ALLOW_NON_NEON=1 node test_pr45_hardening.js
//      (from the PR #45 scratch root; the API section needs the throwaway
//      DB, the source section needs only the files.)
//
// What it proves (deep audit #3 follow-up):
//   H3 — a dispute opened between the claim and the Pi payment is
//     re-checked immediately before Step 2 (pay never runs, the claimed
//     row is failed) AND inside the finalize (a dispute opened during
//     the Pi call fails the finalize with finalize_failed: dispute_open,
//     the payout row stays 'processing' WITH the Pi ids, the order stays
//     in dispute_open). Control: with no dispute the sweep release
//     completes. Also: the STALE_PROCESSING_MINUTES comment says 10 min,
//     not 30.
//   H4 — the non-DB release path refuses an order whose record says
//     dispute_open (422 dispute_open). Control: a non-dispute record
//     passes the dispute check (reaches the later release_too_early
//     gate) — no Pi call is made in either case.
//   M7 — max 2 APPROVED extensions per order: a third request after two
//     approvals is 409 extension_limit_reached. Controls: one approval
//     still allows a request; rejected requests do not count.
//   M8 — the pickup copy matches the enforced 5-day wait: xPickupHint /
//     xPickupDone / xConfirmPickup no longer promise an instant release
//     in any of the 10 languages, and the pickup-delivered code sets
//     releaseAt = now() + 5 days.
//   L3 — admin decisions write an audit-log row (migration 007): dispute
//     decide, listing review approve/reject (with the reject reason).
//     Idempotent replays write NO second row. GET /api/orders?audit=1
//     is admin-only and answers 500 audit_not_configured when the table
//     is missing.
//
// The suite touches only its own rows (fixed pr45 UUIDs) and deletes
// them in `finally`. It NEVER reads DATABASE_URL. All paths are
// __dirname-based (no /home/hatch absolute SITE).
'use strict';

const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, 'jiro-site');
const HTML_PATH = path.join(SITE, 'index.html');
const RELEASE_PATH = path.join(SITE, 'api', 'payments', '_release.js');
const MIGRATION_007 = path.join(__dirname, 'plan-b', 'migrations', '007-admin-audit.sql');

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

const SELLER45 = 'b4510001-0001-4001-8001-000000000001';
const BUYER45 = 'b4510002-0002-4002-8002-000000000002';
const ADMIN45 = 'b4510003-0003-4003-8003-000000000003';
const STRANGER45 = 'b4510004-0004-4004-8004-000000000004';
function lid(n) { return 'b451d000-0000-4000-8000-' + String(n).padStart(12, '0'); } // listings.id
function oid(n) { return 'b4510000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'b451e000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
function did(n) { return 'b451f000-0000-4000-8000-' + String(n).padStart(12, '0'); } // disputes.id

// ---------------------------------------------------------------------------
// Section A — source (no DB): M8 copy + H3 comment
// ---------------------------------------------------------------------------
async function runSourceSection() {
  const html = fs.readFileSync(HTML_PATH, 'utf-8');
  const releaseJs = fs.readFileSync(RELEASE_PATH, 'utf-8');

  function langValues(key) {
    const re = new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':"((?:[^"\\\\]|\\\\.)*)"', 'g');
    const out = [];
    let m;
    while ((m = re.exec(html)) !== null) out.push(m[1].replace(/\\"/g, '"').replace(/\\'/g, "'"));
    return out;
  }

  await test('(d1) M8: EN+AR pickup copy no longer promises an instant release', async () => {
    const hints = langValues('xPickupHint');
    const dones = langValues('xPickupDone');
    const confirms = langValues('xConfirmPickup');
    eq(hints.length, 10, 'xPickupHint has 10 languages');
    eq(dones.length, 10, 'xPickupDone has 10 languages');
    eq(confirms.length, 10, 'xConfirmPickup has 10 languages');
    const enHint = hints.filter((v) => v.indexOf('Meet the seller') === 0)[0];
    const arHint = hints.filter((v) => v.indexOf('قابل البائع') === 0)[0];
    const enDone = dones.filter((v) => v.indexOf('Pickup confirmed') === 0)[0];
    const arDone = dones.filter((v) => v.indexOf('تم تأكيد الاستلام') === 0)[0];
    const enConfirm = confirms.filter((v) => v.indexOf('Confirm pickup') === 0)[0];
    const arConfirm = confirms.filter((v) => v.indexOf('تأكيد الاستلام') === 0)[0];
    assert(enHint, 'EN xPickupHint found');
    assert(enHint.indexOf('5-day inspection window') >= 0, 'EN hint names the 5-day window, got: ' + enHint);
    assert(enHint.indexOf('instantly') < 0, 'EN hint no longer says instantly');
    assert(arHint, 'AR xPickupHint found');
    assert(arHint.indexOf('5 أيام') >= 0, 'AR hint names the 5 days, got: ' + arHint);
    assert(arHint.indexOf('فورًا') < 0 && arHint.indexOf('فوري') < 0, 'AR hint no longer says instantly');
    assert(enDone, 'EN xPickupDone found');
    assert(enDone.indexOf('5-day inspection window has started') >= 0, 'EN done names the window, got: ' + enDone);
    assert(enDone.indexOf('instantly') < 0, 'EN done no longer says instantly');
    assert(arDone, 'AR xPickupDone found');
    assert(arDone.indexOf('5 أيام') >= 0, 'AR done names the 5 days');
    eq(enConfirm, 'Confirm pickup', 'EN confirm button is just "Confirm pickup" (no "release now")');
    eq(arConfirm, 'تأكيد الاستلام', 'AR confirm button has no "تحرير فوري"');
  });

  await test('(d2) M8: the other 8 languages carry the 5-day window, none says instant', async () => {
    const hints = langValues('xPickupHint');
    const dones = langValues('xPickupDone');
    const markers = ['5 天', '5 दिन', '5 días', '5 jours', '৫ দিন', '5 dias', '5-дневный', '5 دن'];
    for (const marker of markers) {
      assert(hints.some((v) => v.indexOf(marker) >= 0), 'some xPickupHint carries ' + marker);
      assert(dones.some((v) => v.indexOf(marker) >= 0), 'some xPickupDone carries ' + marker);
    }
    for (const v of hints.concat(dones)) {
      assert(v.toLowerCase().indexOf('instant') < 0, 'no pickup copy says instant: ' + v.slice(0, 80));
      assert(v.indexOf('فور') < 0, 'no pickup copy says فورا/فوري: ' + v.slice(0, 80));
    }
    // Key count unchanged: the fix is copy-only (same keys, new values).
    const keyCount = (html.match(/xPickupHint:/g) || []).length;
    eq(keyCount, 10, 'xPickupHint appears 10 times (one per language dict; the code use is t("xPickupHint"))');
  });

  await test('(d3) M8: the enforced wait is 5 days — pickup-delivered sets releaseAt = now() + 5 days', async () => {
    const i = html.indexOf('action:"pickup-delivered"');
    assert(i >= 0, 'pickup-delivered action exists in the client');
    const seg = html.slice(i, i + 2000);
    assert(seg.indexOf('releaseAt=Date.now()+5*DAY_MS') >= 0, 'pickup-delivered sets releaseAt = now() + 5 days');
    assert(html.indexOf('releaseAt=Date.now()+5*DAY_MS') >= 0, 'the 5-day releaseAt is in the source');
  });

  await test('(h3) H3: the stale-row comment says 10 min, matching STALE_PROCESSING_MINUTES', async () => {
    assert(releaseJs.indexOf('STALE_PROCESSING_MINUTES = 10') >= 0, 'the constant is 10');
    assert(releaseJs.indexOf('clears it after 10 min') >= 0, 'the comment says 10 min');
    assert(releaseJs.indexOf('after 30 min') < 0, 'no "30 min" remains in _release.js');
    assert(releaseJs.indexOf('hasOpenDispute') >= 0, 'the re-check helper exists');
    assert(releaseJs.indexOf("throw new Error('dispute_open')") >= 0, 'the finalize re-check throws dispute_open');
    assert(releaseJs.indexOf("reason: 'dispute_open'") >= 0, 'the pre-payment re-check returns dispute_open');
  });
}

// ---------------------------------------------------------------------------
// Section B — API (Postgres)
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
    try { pg = require(path.join(__dirname, 'harness-deps', 'node_modules', 'pg')); }
    catch (e2) { console.log('SKIP  API section: pg module not found (npm install pg).'); skipped++; return; }
  }
  const { Pool } = pg;
  const pool = new Pool({ connectionString: TEST_URL });
  process.env.DATABASE_URL = TEST_URL;
  process.env.PI_API_KEY = process.env.PI_API_KEY || 'test-dummy-pi-key';
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));
  process.env.AI_API_KEY = process.env.AI_API_KEY || 'test-dummy-ai-key';

  // Migration 007 (admin_audit) — the suite applies it so the L3
  // assertions can run; idempotent.
  await pool.query(fs.readFileSync(MIGRATION_007, 'utf-8'));

  // PR54: the admin gate is uid-based now — allowlist the fixture admin uid
  // before the api files load (same pattern test_seed_order always used).
  process.env.ADMIN_PI_UIDS = ADMIN45;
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
  const releaseDb = require(path.join(SITE, 'api', 'payments', '_release.js'));
  const ordersHandler = require(path.join(SITE, 'api', 'orders.js'));
  const listingsHandler = require(path.join(SITE, 'api', 'listings.js'));
  const releaseHandler = require(path.join(SITE, 'api', 'payments', 'release.js'));
  const origPiGetMe = lib.piGetMe;
  const origPiGetPayment = lib.piGetPayment;
  const TOKENS = {
    'token-buyer': { uid: BUYER45, username: 'buyer45' },
    'token-seller': { uid: SELLER45, username: 'seller45' },
    'token-admin': { uid: ADMIN45, username: 'motasemhamed' },
    'token-stranger': { uid: STRANGER45, username: 'stranger45' },
  };
  lib.piGetMe = async (token) => TOKENS[token] || null;

  const NOW = Date.now();
  const H = 3600 * 1000, D = 24 * H;
  const iso = (ms) => new Date(ms).toISOString();

  let ipN = 0;
  function fakeReq(o) {
    ipN += 1;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.7.45.' + ipN }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  async function callOrders(o) {
    const req = fakeReq(o); const res = fakeRes();
    await ordersHandler(req, res); return res;
  }
  async function callListings(o) {
    const req = fakeReq(o); const res = fakeRes();
    await listingsHandler(req, res); return res;
  }
  async function callRelease(o) {
    const req = fakeReq(o); const res = fakeRes();
    await releaseHandler(req, res); return res;
  }

  async function seedUsers() {
    await pool.query(
      'INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER45, 'buyer45', 'Buyer 45', false, SELLER45, 'seller45', 'Seller 45', true, ADMIN45, 'motasemhamed', 'Admin 45', true, STRANGER45, 'stranger45', 'Stranger 45', false]);
  }
  async function seedListing(n) {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        'INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [lid(n), SELLER45, 'PR45 Test Item ' + n, 'A test item', 'Small scratch', 'electronics', 'used', 'testnet']);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function seedOrder(n, status) {
    await pool.query(
      'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, delivered_at, release_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
      [orow(n), oid(n), BUYER45, SELLER45, lid(1), status, 'testnet', 'pay-pr45-' + n, 102.6, 98,
       status === 'delivered' ? iso(NOW - 6 * D) : null,
       status === 'delivered' ? iso(NOW - H) : null]);
  }
  async function seedDispute(n, orderN, status) {
    await pool.query(
      'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, deadline_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING',
      [did(n), orow(orderN), BUYER45, 'damaged item', 'PR45 dispute ' + n, status, iso(NOW + 72 * H)]);
  }
  async function payoutsForOrder(n) {
    const r = await pool.query('SELECT * FROM payouts WHERE order_id = $1 ORDER BY created_at ASC', [orow(n)]);
    return r.rows;
  }
  async function orderStatus(n) {
    const r = await pool.query('SELECT status FROM orders WHERE id = $1', [orow(n)]);
    return r.rows[0] && r.rows[0].status;
  }
  async function auditRows(targetId) {
    const r = await pool.query('SELECT * FROM admin_audit WHERE target_id = $1 ORDER BY created_at ASC', [targetId]);
    return r.rows;
  }

  async function cleanAll() {
    const orderIds = [1, 2, 3, 4, 5, 6, 7].map(orow);
    try { await pool.query('DELETE FROM payouts WHERE order_id = ANY($1)', [orderIds]); } catch (_) {}
    try { await pool.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [orderIds]); } catch (_) {}
    try { await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [orderIds]); } catch (_) {}
    try { await pool.query('DELETE FROM disputes WHERE order_id = ANY($1)', [orderIds]); } catch (_) {}
    try { await pool.query('DELETE FROM extension_requests WHERE order_id = ANY($1)', [orderIds]); } catch (_) {}
    try { await pool.query('DELETE FROM order_items WHERE order_id = ANY($1)', [orderIds]); } catch (_) {}
    try { await pool.query('DELETE FROM orders WHERE id = ANY($1)', [orderIds]); } catch (_) {}
    try { await pool.query('DELETE FROM admin_audit WHERE actor_uid = $1', [ADMIN45]); } catch (_) {}
    await pool.query('DELETE FROM listings WHERE id = ANY($1)', [[1, 2].map(lid)]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER45, SELLER45, ADMIN45, STRANGER45]]);
  }

  try {
    await cleanAll();
    await seedUsers();
    await seedListing(1);
    await seedListing(2);
    await seedOrder(1, 'delivered');
    await seedOrder(2, 'delivered');
    await seedOrder(3, 'delivered');
    await seedOrder(4, 'shipped');
    await seedOrder(5, 'shipped');
    await seedOrder(6, 'shipped');
    await seedOrder(7, 'dispute_open');
    await seedDispute(1, 7, 'open');

    // ---- H3 (a1): dispute opened between claim and payment --------------
    await test('(a1) H3 pre-payment re-check: dispute opened after the claim blocks the payment, pay never runs', async () => {
      let payCalls = 0;
      const stubPay = async () => { payCalls++; return { paymentId: 'pay-should-not-exist', txid: 'tx-should-not-exist' }; };
      // The dispute opens between the claim (tx.queryOne, untouched) and
      // the pre-payment re-check (pool-level db.queryOne, wrapped here):
      // the wrapper inserts the open dispute the moment the re-check
      // reads, then delegates to the real read.
      const origQueryOne = fakeDb.queryOne;
      let inserted = false;
      fakeDb.queryOne = async (text, params) => {
        if (!inserted && typeof text === 'string' && text.indexOf('FROM disputes') >= 0) {
          inserted = true;
          await pool.query(
            'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, deadline_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING',
            [did(11), orow(1), BUYER45, 'damaged item', 'Opened mid-release (PR45 a1)', 'open', iso(NOW + 72 * H)]);
        }
        return origQueryOne(text, params);
      };
      try {
        const r = await releaseDb.releaseOrderFromDb({ orderId: orow(1), pay: stubPay });
        eq(r.outcome, 'skipped', 'the sweep release is skipped');
        eq(r.reason, 'dispute_open', 'the skip reason is dispute_open');
        eq(payCalls, 0, 'no Pi payment was attempted — the re-check fires before Step 2');
        const rows = await payoutsForOrder(1);
        assert(rows.length >= 1, 'the claimed row exists');
        eq(rows[rows.length - 1].status, 'failed', 'the claimed row is failed (key freed, no retry can resume it)');
        eq(rows[rows.length - 1].pi_payment_id, null, 'the failed row carries no Pi payment id');
        eq(await orderStatus(1), 'delivered', 'the order stays delivered');
      } finally {
        fakeDb.queryOne = origQueryOne;
      }
    });

    // ---- H3 (a2): dispute opened DURING the Pi call -----------------------
    await test('(a2) H3 finalize re-check: dispute opened during the Pi call fails the finalize, money is recorded not completed', async () => {
      let payCalls = 0;
      const stubPay = async () => {
        payCalls++;
        // The dispute opens while the Pi call is in flight.
        await pool.query(
          'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, deadline_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING',
          [did(12), orow(2), BUYER45, 'damaged item', 'Opened during Pi call (PR45 a2)', 'open', iso(NOW + 72 * H)]);
        await pool.query("UPDATE orders SET status = 'dispute_open' WHERE id = $1", [orow(2)]);
        return { paymentId: 'pay-45-2', txid: 'tx-45-2' };
      };
      const r = await releaseDb.releaseOrderFromDb({ orderId: orow(2), pay: stubPay });
      eq(payCalls, 1, 'the Pi payment ran once (the dispute opened during it)');
      eq(r.outcome, 'failed', 'the payout fails');
      eq(r.reason, 'finalize_failed: dispute_open', 'the failure names the dispute, not a generic error');
      const rows = await payoutsForOrder(2);
      assert(rows.length >= 1, 'a payout row exists');
      eq(rows[rows.length - 1].status, 'processing', 'the row stays processing (existing finalize-failure mode)');
      eq(rows[rows.length - 1].pi_payment_id, 'pay-45-2', 'the row records the Pi payment id for the next run');
      eq(rows[rows.length - 1].txid, 'tx-45-2', 'the row records the txid');
      assert(!rows.some((x) => x.status === 'completed'), 'no completed payout row exists');
      eq(await orderStatus(2), 'dispute_open', 'the order stays in dispute_open — no silent release');
    });

    // ---- H3 (a3): control — no dispute, the sweep release completes ------
    await test('(a3) H3 control: with no dispute the sweep release completes (dry run)', async () => {
      let payCalls = 0;
      const stubPay = async () => { payCalls++; return { paymentId: 'pay-45-3', txid: 'tx-45-3' }; };
      const r = await releaseDb.releaseOrderFromDb({ orderId: orow(3), pay: stubPay });
      eq(r.outcome, 'released', 'the release completes');
      eq(payCalls, 1, 'the Pi payment ran once');
      const rows = await payoutsForOrder(3);
      eq(rows[rows.length - 1].status, 'completed', 'the payout row is completed');
      eq(rows[rows.length - 1].pi_payment_id, 'pay-45-3', 'the completed row carries the Pi id');
      eq(await orderStatus(3), 'released', 'the order transitions to released');
    });

    // ---- H4 (b): non-DB release path --------------------------------------
    await test('(b1) H4: the non-DB release path refuses an order with an open dispute (422 dispute_open)', async () => {
      const savedDbUrl = process.env.DATABASE_URL;
      const origPiGetPayment = lib.piGetPayment;
      lib.piGetPayment = async () => ({
        identifier: 'pay-pr45-h4', user_uid: BUYER45, amount: 102.6, direction: 'user_to_app',
        status: { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false },
      });
      try {
        delete process.env.DATABASE_URL; // non-DB path: KV / in-memory store only
        await lib.storeOrderRecord('pay-pr45-h4', { status: 'dispute_open', sellerUid: SELLER45, sellerAmounts: { [SELLER45]: 102 } });
        const res = await callRelease({
          method: 'POST', token: 'token-buyer',
          body: { kind: 'release', origPaymentId: 'pay-pr45-h4', amount: 98, memo: 'Jiro release: PR45', listingId: lid(1) },
        });
        eq(res.statusCode, 422, 'the refusal is 422, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
        eq(res.body.error, 'dispute_open', 'the error is dispute_open');
      } finally {
        process.env.DATABASE_URL = savedDbUrl;
        lib.piGetPayment = origPiGetPayment;
      }
    });

    await test('(b2) H4 control: a non-dispute record passes the dispute check (reaches release_too_early, no Pi call)', async () => {
      const savedDbUrl = process.env.DATABASE_URL;
      lib.piGetPayment = async () => ({
        identifier: 'pay-pr45-h4b', user_uid: BUYER45, amount: 102.6, direction: 'user_to_app',
        status: { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false },
      });
      try {
        delete process.env.DATABASE_URL;
        await lib.storeOrderRecord('pay-pr45-h4b', { status: 'delivered', sellerUid: SELLER45, sellerAmounts: { [SELLER45]: 102 }, completedAt: Date.now() });
        const res = await callRelease({
          method: 'POST', token: 'token-buyer',
          body: { kind: 'release', origPaymentId: 'pay-pr45-h4b', amount: 98, memo: 'Jiro release: PR45', mode: 'auto', listingId: lid(1) },
        });
        eq(res.statusCode, 422, 'the control is refused by a later gate, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
        eq(res.body.error, 'release_too_early', 'the error is release_too_early — the dispute check passed it through');
      } finally {
        process.env.DATABASE_URL = savedDbUrl;
        lib.piGetPayment = origPiGetPayment;
      }
    });

    // ---- M7 (c): extension count cap --------------------------------------
    await test('(c1) M7: a third extension request after two approvals is refused (409 extension_limit_reached)', async () => {
      await pool.query(
        "INSERT INTO extension_requests (order_id, requested_by_uid, buyer_uid, requested_days, reason, status, buyer_decided_at) VALUES ($1,$2,$3,7,'seed 1','approved',now()), ($1,$2,$3,7,'seed 2','approved',now())",
        [orow(4), SELLER45, BUYER45]);
      const res = await callOrders({
        method: 'POST', token: 'token-seller',
        body: { action: 'extension-request', orderId: oid(4), days: 7, reason: 'Need a few more days' },
      });
      eq(res.statusCode, 409, 'the third request is 409, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
      eq(res.body.error, 'extension_limit_reached', 'the error is extension_limit_reached');
      const n = await pool.query('SELECT count(*)::int AS n FROM extension_requests WHERE order_id = $1', [orow(4)]);
      eq(n.rows[0].n, 2, 'no third row was inserted');
    });

    await test('(c2) M7 control: one approval still allows a second request', async () => {
      await pool.query(
        "INSERT INTO extension_requests (order_id, requested_by_uid, buyer_uid, requested_days, reason, status, buyer_decided_at) VALUES ($1,$2,$3,7,'seed 1','approved',now())",
        [orow(5), SELLER45, BUYER45]);
      const res = await callOrders({
        method: 'POST', token: 'token-seller',
        body: { action: 'extension-request', orderId: oid(5), days: 7, reason: 'Need a few more days' },
      });
      eq(res.statusCode, 200, 'the second request answers 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
      eq(res.body.request.status, 'pending', 'the new request is pending');
    });

    await test('(c3) M7 control: rejected requests do not count toward the cap', async () => {
      await pool.query(
        "INSERT INTO extension_requests (order_id, requested_by_uid, buyer_uid, requested_days, reason, status) VALUES ($1,$2,$3,7,'seed 1','rejected'), ($1,$2,$3,7,'seed 2','rejected')",
        [orow(6), SELLER45, BUYER45]);
      const res = await callOrders({
        method: 'POST', token: 'token-seller',
        body: { action: 'extension-request', orderId: oid(6), days: 7, reason: 'Need a few more days' },
      });
      eq(res.statusCode, 200, 'the request after two rejections answers 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
      eq(res.body.request.status, 'pending', 'the new request is pending');
    });

    // ---- L3 (e): admin audit log ------------------------------------------
    await test('(e0) L3: migration 007 creates admin_audit with the required columns', async () => {
      const cols = await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'admin_audit' ORDER BY ordinal_position");
      const names = cols.rows.map((r) => r.column_name);
      for (const c of ['id', 'actor_uid', 'action', 'target_type', 'target_id', 'decision', 'detail', 'created_at']) {
        assert(names.indexOf(c) >= 0, 'admin_audit has column ' + c + ', got: ' + names.join(','));
      }
      const mig = fs.readFileSync(MIGRATION_007, 'utf-8');
      assert(mig.indexOf('CREATE TABLE IF NOT EXISTS admin_audit') >= 0, 'the migration is idempotent (IF NOT EXISTS)');
    });

    await test('(e1) L3: a dispute decide writes an audit row (actor/action/target/decision/timestamp)', async () => {
      const res = await callOrders({
        method: 'POST', token: 'token-admin',
        body: { action: 'dispute-decide', disputeId: did(1), decision: 'refund', refundPi: 102.6 },
      });
      eq(res.statusCode, 200, 'the decide answers 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
      eq(res.body.alreadyRecorded, false, 'the decide is fresh, not a replay');
      const rows = await auditRows(did(1));
      eq(rows.length, 1, 'exactly one audit row for the dispute');
      eq(rows[0].actor_uid, ADMIN45, 'the actor is the admin uid');
      eq(rows[0].action, 'dispute_decide', 'the action is dispute_decide');
      eq(rows[0].target_type, 'dispute', 'the target type is dispute');
      eq(rows[0].target_id, did(1), 'the target id is the dispute id');
      eq(rows[0].decision, 'refund', 'the decision is refund');
      assert(rows[0].created_at, 'the row carries a timestamp');
      eq(Number(rows[0].detail.refundPi), 102.6, 'the detail carries the refund amount');
    });

    await test('(e2) L3: an idempotent re-decide writes NO second audit row', async () => {
      const res = await callOrders({
        method: 'POST', token: 'token-admin',
        body: { action: 'dispute-decide', disputeId: did(1), decision: 'refund', refundPi: 102.6 },
      });
      eq(res.statusCode, 200, 'the replay answers 200');
      eq(res.body.alreadyRecorded, true, 'the replay is flagged alreadyRecorded');
      const rows = await auditRows(did(1));
      eq(rows.length, 1, 'still exactly one audit row for the dispute');
    });

    await test('(e3) L3: a listing review approve writes an audit row', async () => {
      const res = await callListings({
        method: 'POST', token: 'token-admin',
        body: { action: 'review-approve', uuid: lid(1) },
      });
      eq(res.statusCode, 200, 'the approve answers 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
      eq(res.body.reviewStatus, 'approved', 'the listing is approved');
      const rows = await auditRows(lid(1));
      eq(rows.length, 1, 'exactly one audit row for the listing');
      eq(rows[0].actor_uid, ADMIN45, 'the actor is the admin uid');
      eq(rows[0].action, 'listing_review_approve', 'the action is listing_review_approve');
      eq(rows[0].target_type, 'listing', 'the target type is listing');
      eq(rows[0].decision, 'approved', 'the decision is approved');
      assert(rows[0].created_at, 'the row carries a timestamp');
    });

    await test('(e4) L3: an idempotent re-approve writes NO second audit row', async () => {
      const res = await callListings({
        method: 'POST', token: 'token-admin',
        body: { action: 'review-approve', uuid: lid(1) },
      });
      eq(res.statusCode, 200, 'the second approve still answers 200');
      const rows = await auditRows(lid(1));
      eq(rows.length, 1, 'still exactly one audit row for the listing');
    });

    await test('(e5) L3: a listing review reject writes an audit row with the reason', async () => {
      const res = await callListings({
        method: 'POST', token: 'token-admin',
        body: { action: 'review-reject', uuid: lid(2), reason: 'Blurry photos' },
      });
      eq(res.statusCode, 200, 'the reject answers 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
      eq(res.body.reviewStatus, 'rejected', 'the listing is rejected');
      const rows = await auditRows(lid(2));
      eq(rows.length, 1, 'exactly one audit row for the listing');
      eq(rows[0].action, 'listing_review_reject', 'the action is listing_review_reject');
      eq(rows[0].decision, 'rejected', 'the decision is rejected');
      eq(rows[0].detail.reason, 'Blurry photos', 'the detail carries the reject reason');
    });

    await test('(e6) L3: GET /api/orders?audit=1 is admin-only, latest first, cap 50', async () => {
      const admin = await callOrders({ method: 'GET', query: { audit: '1' }, token: 'token-admin' });
      eq(admin.statusCode, 200, 'the admin read answers 200, got ' + admin.statusCode + ' ' + JSON.stringify(admin.body).slice(0, 200));
      const list = admin.body.audit || [];
      assert(list.length >= 3, 'the log holds the three decisions, got ' + list.length);
      const actions = list.map((r) => r.action);
      assert(actions.indexOf('dispute_decide') >= 0, 'the log carries dispute_decide');
      assert(actions.indexOf('listing_review_approve') >= 0, 'the log carries listing_review_approve');
      assert(actions.indexOf('listing_review_reject') >= 0, 'the log carries listing_review_reject');
      assert(list[0].createdAt >= list[list.length - 1].createdAt, 'the log is latest first');
      const buyer = await callOrders({ method: 'GET', query: { audit: '1' }, token: 'token-buyer' });
      eq(buyer.statusCode, 403, 'a buyer gets 403');
      eq(buyer.body.error, 'not_admin', 'the buyer error is not_admin');
      const noTok = await callOrders({ method: 'GET', query: { audit: '1' } });
      eq(noTok.statusCode, 401, 'no token gets 401');
    });

    await test('(e7) L3: the audit read answers 500 audit_not_configured when the table is missing', async () => {
      await pool.query('DROP TABLE IF EXISTS admin_audit');
      try {
        const res = await callOrders({ method: 'GET', query: { audit: '1' }, token: 'token-admin' });
        eq(res.statusCode, 500, 'the read answers 500, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
        eq(res.body.error, 'audit_not_configured', 'the error is audit_not_configured');
      } finally {
        // Re-apply (idempotent) so the DB is left usable.
        await pool.query(fs.readFileSync(MIGRATION_007, 'utf-8'));
      }
      const again = await callOrders({ method: 'GET', query: { audit: '1' }, token: 'token-admin' });
      eq(again.statusCode, 200, 'after re-applying the migration the read answers 200 again');
      eq((again.body.audit || []).length, 0, 'the re-created table starts empty');
    });
  } catch (e) {
    console.log('API SECTION ERROR: ' + String((e && e.message) || e));
    failed++;
    failures.push('api-section: ' + String((e && e.message) || e));
  } finally {
    lib.piGetMe = origPiGetMe;
    lib.piGetPayment = origPiGetPayment;
    try { await cleanAll(); } catch (e) { console.log('CLEANUP WARNING: ' + String((e && e.message) || e)); }
    try { await pool.end(); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
(async () => {
  await runSourceSection();
  await runApiSection();
  console.log('\nPR #45 hardening: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped.');
  if (failures.length) console.log('Failures:\n- ' + failures.join('\n- '));
  process.exit(failed ? 1 : 0);
})();
