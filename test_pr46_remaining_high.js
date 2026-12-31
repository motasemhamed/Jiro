// Jiro — PR #46 remaining-high regression suite
// B2-05 legacy numeric listing ids (sold + price checks), DB3-01/B2-07
// rejected payout must not wedge the retry, X5 verification media must
// never sync and must die on sign-out, DB3-15 stale-processing sweeper,
// M1 npm-audit verify-only.
//
// Run from this scratch root:
//   TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/jiro_test_sync" \
//     TEST_ALLOW_NON_NEON=1 node test_pr46_remaining_high.js
// The suite applies plan-b/migrations/008-legacy-listing-sales.sql itself
// (idempotent) and deletes only its own pr46 rows afterwards.
// The jsdom section needs jsdom (harness-deps/node_modules/jsdom or
// /tmp/harness/node_modules/jsdom); without it that section is skipped.
'use strict';
const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, 'jiro-site');
const MIGRATION_008 = path.join(__dirname, 'plan-b', 'migrations', '008-legacy-listing-sales.sql');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');
const libJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_lib.js'), 'utf-8');
const releaseJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_release.js'), 'utf-8');
const cronJs = fs.readFileSync(path.join(SITE, 'api', 'cron', 'auto-release.js'), 'utf-8');
const lockJson = JSON.parse(fs.readFileSync(path.join(SITE, 'package-lock.json'), 'utf-8'));

const BUYER46 = 'b46b0000-0000-4000-8000-000000000001';
const SELLER46 = 'b46b0000-0000-4000-8000-000000000002';
const ADMIN46 = 'b46b0000-0000-4000-8000-000000000003';
const STRANGER46 = 'b46b0000-0000-4000-8000-000000000004';
const APIKEY = 'test-api-key-46';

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
  console.log('\nPR46: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}

// ---------------------------------------------------------------------------
// Section A — source (no DB)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  section('A — source markers');
  await test('(a0-s1) B2-05: the legacy sold-mark table + guard exist in _lib.js', async () => {
    assert(libJs.indexOf('legacy_listing_sales') >= 0, 'legacy_listing_sales is referenced');
    assert(libJs.indexOf('ON CONFLICT (listing_id) DO NOTHING') >= 0, 'the atomic INSERT ... ON CONFLICT DO NOTHING guard exists');
    assert(libJs.indexOf("throw new Error('listing_sold')") >= 0, 'the legacy loop throws listing_sold');
    assert(libJs.indexOf('legacyLines') >= 0, 'legacyLines is built in dbCreateOrderRecord');
    assert(libJs.indexOf('does not exist') >= 0, 'the code-first missing-table degrade exists');
  });
  await test('(a0-s1c) B2-05: dbCreateOrderRecord takes sellers from the map VALUES', async () => {
    assert(libJs.indexOf('Object.values(rec.sellersByListing') >= 0, 'sellers come from Object.values (seller uids), not Object.keys (listing ids)');
    assert(libJs.indexOf('would have paid that listing id too') >= 0, 'the cron recipient comment documents the latent impact');
  });
  await test('(a0-s1b) B2-05: verifyUserPayment prices numeric ids via getListingRecord', async () => {
    const i = libJs.indexOf('PR #46 (B2-05)');
    assert(i >= 0, 'the PR #46 price-check comment exists');
    const seg = libJs.slice(i, i + 600);
    assert(seg.indexOf('getListingRecord') >= 0, 'the price loop uses getListingRecord (DB row, else the sign-time KV record)');
    assert(seg.indexOf('dbGetListingRow') < 0 || libJs.indexOf('const row = await getListingRecord') >= 0, 'dbGetListingRow is no longer the price source');
  });
  await test('(a0-s2) DB3-01/B2-07: actor gates (2 since PR #70), and the first sits BEFORE the payout INSERT', async () => {
    eq((releaseJs.match(/invalid_actor/g) || []).length, 2, 'two invalid_actor gates in _release.js (executeDbPayout + atomic partial, PR #70)');
    const gate = releaseJs.indexOf('PR #46 (DB3-01/B2-07)');
    const ins = releaseJs.indexOf('INSERT INTO payouts (order_id');
    assert(gate >= 0 && ins >= 0 && gate < ins, 'the gate (' + gate + ') precedes the INSERT (' + ins + ')');
    assert(releaseJs.indexOf('AFTER the payout row') < 0, 'no "AFTER the payout row" comment remains');
    assert(releaseJs.indexOf('a refused attempt writes nothing') >= 0, 'the new comment says a refused attempt writes nothing');
  });
  await test('(a0-s3) X5: the verification slice strips media, sign-out clears the queue', async () => {
    const i = html.indexOf('if(collection === "verification") return stripDataUrls');
    assert(i >= 0, 'syncPersonalSlice("verification") strips data: URLs');
    const seg = html.slice(i, i + 400);
    assert(seg.indexOf('JSON.parse(JSON.stringify') >= 0, 'the slice deep-copies first (stripDataUrls mutates in place)');
    assert(html.indexOf('verifyQueue=[]; verifiedUsers={};') >= 0, 'clearPersonalState resets verifyQueue + verifiedUsers');
    const j = html.indexOf('syncApplyOne');
    assert(j >= 0, 'syncApplyOne exists');
    assert(html.indexOf('_localById') >= 0, 'the merge keeps local photos by entry id');
    assert(html.indexOf('_hadLegacyMedia') >= 0, 'legacy server media triggers a clean re-push');
  });
  await test('(a0-s4) DB3-15: the stale sweeper exists in _release.js and the cron reports it', async () => {
    assert(releaseJs.indexOf('async function sweepStalePayouts') >= 0, 'sweepStalePayouts exists');
    assert(releaseJs.indexOf('sweepStalePayouts,') >= 0, 'sweepStalePayouts is exported');
    assert(releaseJs.indexOf("pi_payment_id IS NULL AND txid IS NULL") >= 0, 'only rows with NO Pi ids are swept');
    assert(cronJs.indexOf('staleSwept') >= 0, 'the cron response carries staleSwept');
    assert(cronJs.indexOf('sweepStalePayouts') >= 0, 'the cron calls the sweeper');
  });
  await test('(a0-s5) M1 verify-only: lockfile pins are recorded (no forced upgrade)', async () => {
    eq(lockJson.lockfileVersion, 3, 'lockfileVersion is 3');
    const pkgs = lockJson.packages || {};
    const get = (name) => (pkgs['node_modules/' + name] || {}).version;
    assert(get('axios'), 'axios is pinned: ' + get('axios'));
    assert(get('stellar-sdk'), 'stellar-sdk is pinned: ' + get('stellar-sdk'));
    assert(get('pi-backend'), 'pi-backend is pinned: ' + get('pi-backend'));
    assert(get('@neondatabase/serverless'), '@neondatabase/serverless is pinned: ' + get('@neondatabase/serverless'));
    console.log('      M1 pins: axios ' + get('axios') + ', stellar-sdk ' + get('stellar-sdk') + ', stellar-base ' + get('stellar-base') + ', toml ' + get('toml') + ', pi-backend ' + get('pi-backend') + ', @neondatabase/serverless ' + get('@neondatabase/serverless'));
    console.log('      M1 note: npm audit cannot run from this VM (registry POST returns 403 policy_denied), so the audit claim (4 high transitive, no fix) is NOT verified live here; no upgrades were forced.');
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
  process.env.PI_API_KEY = APIKEY;
  process.env.PRICE_SIGN_SECRET = 'test-secret-32-chars-long-abcdef'; // PR #55: signing needs the secret (no PI_API_KEY fallback)
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));
  process.env.AI_API_KEY = process.env.AI_API_KEY || 'test-ai-key';
  process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret-46';

  // Migration 008 — the suite applies it so the B2-05 assertions can run;
  // idempotent (CREATE TABLE IF NOT EXISTS).
  await pool.query(fs.readFileSync(MIGRATION_008, 'utf-8'));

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
  const cronHandler = require(path.join(SITE, 'api', 'cron', 'auto-release.js'));
  const origPiGetMe = lib.piGetMe;
  const origPiGetPayment = lib.piGetPayment;
  const TOKENS = {
    'token-buyer': { uid: BUYER46, username: 'buyer46' },
    'token-seller': { uid: SELLER46, username: 'seller46' },
    'token-admin': { uid: ADMIN46, username: 'motasemhamed' },
    'token-stranger': { uid: STRANGER46, username: 'stranger46' },
  };
  lib.piGetMe = async (token) => TOKENS[token] || null;

  const NOW = Date.now();
  const H = 3600 * 1000, D = 24 * H;
  const iso = (ms) => new Date(ms).toISOString();
  const orow = (n) => 'b46b0000-0000-4000-8000-0000000000' + String(n).padStart(2, '0');
  const oid = (n) => 'b46d1000-0000-4000-8000-' + String(n).padStart(12, '0'); // server_order_id (UUID column)
  const lid = (n) => 'b46b0000-0000-4000-8000-0000000001' + String(n).padStart(2, '0');
  const prow = (n) => 'b46b0000-0000-4000-8000-0000000002' + String(n).padStart(2, '0');

  function fakeReq(o) {
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({}, o.headers || {}),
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
  function completedDto(pid, buyerUid, amount) {
    return {
      identifier: pid, amount, user_uid: buyerUid, memo: '', direction: 'user_to_app', network: 'testnet',
      transaction: { txid: 'tx-' + pid },
      status: { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false },
    };
  }
  async function seedUsers() {
    await pool.query(
      'INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER46, 'buyer46', 'Buyer 46', false, SELLER46, 'seller46', 'Seller 46', true, ADMIN46, 'motasemhamed', 'Admin 46', true, STRANGER46, 'stranger46', 'Stranger 46', false]);
  }
  async function seedListing(n) {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        'INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [lid(n), SELLER46, 'PR46 Test Item ' + n, 'A test item', 'Small scratch', 'electronics', 'used', 'testnet']);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function seedOrder(n, status) {
    await seedListing(1);
    await pool.query(
      'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, delivered_at, release_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
      [orow(n), oid(n), BUYER46, SELLER46, lid(1), status, 'testnet', 'pay-pr46-' + n, 102.6, 98,
       status === 'delivered' ? iso(NOW - 6 * D) : null,
       status === 'delivered' ? iso(NOW - H) : null]);
  }
  async function seedPayout(n, orderN, origPaymentId, opts) {
    const o = opts || {};
    await pool.query(
      'INSERT INTO payouts (id, order_id, orig_payment_id, kind, amount_pi, recipient_uid, idempotency_key, status, network, pi_payment_id, txid, created_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
      [prow(n), orow(orderN), origPaymentId, o.kind || 'release', o.amount || 10, SELLER46,
       'key-pr46-' + n, o.status || 'processing', 'testnet', o.piPaymentId || null, o.txid || null,
       iso(o.createdAtMs != null ? o.createdAtMs : NOW)]);
  }
  async function payoutsForOrder(n) {
    const r = await pool.query('SELECT * FROM payouts WHERE order_id = $1 ORDER BY created_at ASC', [orow(n)]);
    return r.rows;
  }
  async function payoutById(id) {
    const r = await pool.query('SELECT * FROM payouts WHERE id = $1', [id]);
    return r.rows[0] || null;
  }
  async function orderStatus(n) {
    const r = await pool.query('SELECT status FROM orders WHERE id = $1', [orow(n)]);
    return r.rows[0] && r.rows[0].status;
  }
  async function ledgerTotal(origPaymentId) {
    const r = await pool.query('SELECT payout_ledger_total($1, $2) AS total', [origPaymentId, 'testnet']);
    return Number((r.rows[0] && r.rows[0].total) || 0);
  }
  async function cleanAll() {
    // FK order: every table that references orders (RESTRICT) goes
    // before the orders delete. transitionOrder writes order_events.
    const ord = "(SELECT id FROM orders WHERE pi_payment_id LIKE 'pay-pr46-%')";
    await pool.query('DELETE FROM legacy_listing_sales WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM escrow_events WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM order_events WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM order_items WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM disputes WHERE order_id IN ' + ord);
    await pool.query("DELETE FROM payouts WHERE orig_payment_id LIKE 'pay-pr46-%'");
    await pool.query("DELETE FROM orders WHERE pi_payment_id LIKE 'pay-pr46-%'");
    await pool.query("DELETE FROM payments WHERE pi_payment_id LIKE 'pay-pr46-%'");
    await pool.query("DELETE FROM legacy_listing_sales WHERE listing_id IN ('4711','4712')");
    // The seeded test listing (seller_uid = SELLER46) must go before
    // the users delete: listings.seller_uid is an FK to users.
    await pool.query('DELETE FROM listings WHERE id = $1', [lid(1)]);
    // The suite's own users rows: 'motasemhamed' is a UNIQUE username,
    // so leaving ADMIN46's row behind breaks every older suite that
    // seeds the same username under its own uid. Orders are gone by
    // now, so the delete is FK-safe.
    await pool.query('DELETE FROM users WHERE pi_uid IN ($1,$2,$3,$4)', [BUYER46, SELLER46, ADMIN46, STRANGER46]);
  }

  try {
    await seedUsers();
    await cleanAll();

    await test('(a1) B2-05: a legacy numeric listing id cannot double-sell', async () => {
      const order = { listingId: '4711', sellerUid: SELLER46, displayPrice: 102 };
      const row1 = await lib.dbCreateOrderRecord('pay-pr46-a1', BUYER46, order, 104.64, oid(11));
      assert(row1 && (row1.id || row1.orderId), 'first order created');
      const o1 = await pool.query('SELECT seller_uid FROM orders WHERE pi_payment_id = $1', ['pay-pr46-a1']);
      eq(o1.rows[0] && o1.rows[0].seller_uid, SELLER46, 'the order seller_uid is the seller, not the listing id (PR #46 sellers fix)');
      eq(await lib.listingIsSold('4711'), true, 'listingIsSold("4711") is true after the first order');
      let err = null;
      try { await lib.dbCreateOrderRecord('pay-pr46-a1b', BUYER46, order, 104.64, oid(12)); }
      catch (e) { err = e; }
      assert(err && err.message === 'listing_sold', 'second order throws listing_sold, got ' + (err && err.message));
      const n = await pool.query("SELECT count(*)::int AS n FROM orders WHERE pi_payment_id LIKE 'pay-pr46-a1%'");
      eq(n.rows[0].n, 1, 'only one order row exists for listing 4711');
    });

    await test('(a2) B2-05 control: a cancelled order frees the numeric listing for re-buy', async () => {
      await pool.query("UPDATE orders SET status = 'cancelled' WHERE pi_payment_id = 'pay-pr46-a1'");
      const order = { listingId: '4711', sellerUid: SELLER46, displayPrice: 102 };
      const row = await lib.dbCreateOrderRecord('pay-pr46-a1c', BUYER46, order, 104.64, oid(13));
      assert(row && (row.id || row.orderId), 're-buy order created after the cancel');
      eq(await lib.listingIsSold('4711'), true, 'listingIsSold("4711") is true again for the live re-buy');
      await pool.query("UPDATE orders SET status = 'cancelled' WHERE pi_payment_id = 'pay-pr46-a1c'");
      eq(await lib.listingIsSold('4711'), false, 'listingIsSold("4711") is false once the re-buy is cancelled too');
    });

    await test('(a3) B2-05: the price check applies to a numeric listing id', async () => {
      // Sign 105, then re-sign 102: the sig for 105 stays valid, but the
      // registry now says 102 — the order that claims 105 must fail.
      const sig105 = lib.signListingPrice(APIKEY, 'listing', '4712', 105, SELLER46);
      const sig102 = lib.signListingPrice(APIKEY, 'listing', '4712', 102, SELLER46);
      // verifyUserPayment calls the INTERNAL piGetPayment (a real fetch
      // to Pi), so lib.piGetPayment cannot be stubbed for it — stub
      // global.fetch instead and return the Pi PaymentDTO.
      const savedFetch = global.fetch;
      global.fetch = async (url) => {
        const m = String(url).match(/\/payments\/(pay-pr46-price-[a-z-]+)/);
        if (m) {
          const pid = decodeURIComponent(m[1]);
          return { ok: true, json: async () => completedDto(pid, BUYER46, pid.indexOf('price-ok') !== -1 ? 102.6 : 105.6) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      };
      try {
        const okOrder = { listingId: '4712', sellerUid: SELLER46, displayPrice: 102, priceSig: sig102, shipping: 0.6 };
        const okRes = await lib.verifyUserPayment(APIKEY, { uid: BUYER46 }, 'pay-pr46-price-ok', { order: okOrder });
        eq(okRes.ok, true, 'matching price verifies, got ' + JSON.stringify(okRes));
        const badOrder = { listingId: '4712', sellerUid: SELLER46, displayPrice: 105, priceSig: sig105, shipping: 0.6 };
        const badRes = await lib.verifyUserPayment(APIKEY, { uid: BUYER46 }, 'pay-pr46-price-changed', { order: badOrder });
        eq(badRes.ok, false, 'changed price does not verify');
        eq(badRes.code, 'listing_price_changed', 'changed price fails as listing_price_changed, got ' + badRes.code);
      } finally {
        global.fetch = savedFetch;
      }
    });

    await test('(b1) DB3-01/B2-07: a rejected payout writes NO row and the ledger stays 0', async () => {
      await seedOrder(1, 'delivered');
      const r1 = await releaseDb.executeDbPayout({
        orderId: orow(1), kind: 'release', actorRole: 'seller', actorUid: STRANGER46,
        toStatus: 'released', pay: async () => { throw new Error('pay must not be called for a refused payout'); },
      });
      eq(r1.outcome, 'failed', 'refused payout outcome is failed, got ' + JSON.stringify(r1));
      eq(r1.reason, 'invalid_actor', 'refused payout reason is invalid_actor, got ' + r1.reason);
      eq((await payoutsForOrder(1)).length, 0, 'no payout row was written');
      eq(await ledgerTotal('pay-pr46-1'), 0, 'the ledger total for the original payment is still 0');
      eq(await orderStatus(1), 'delivered', 'the order is still delivered');
    });

    await test('(b2) DB3-01/B2-07: the legitimate retry proceeds immediately and releases', async () => {
      const r2 = await releaseDb.executeDbPayout({
        orderId: orow(1), kind: 'release', actorRole: 'buyer', actorUid: BUYER46,
        toStatus: 'released', pay: async () => ({ paymentId: 'pay-pr46-b1-out', txid: 'tx-pr46-b1' }),
      });
      eq(r2.outcome, 'released', 'retry outcome is released, got ' + JSON.stringify(r2));
      eq(r2.paymentId, 'pay-pr46-b1-out', 'the retry paid via the stubbed Pi payment');
      eq(await orderStatus(1), 'released', 'the order is released');
      const rows = await payoutsForOrder(1);
      eq(rows.length, 1, 'exactly one payout row exists');
      eq(rows[0].status, 'completed', 'the payout row is completed');
      eq(await ledgerTotal('pay-pr46-1'), 98, 'the ledger total is the 98 seller share');
    });

    await test('(d1) DB3-15: the sweeper fails only stale no-Pi processing rows', async () => {
      await seedOrder(2, 'escrow_paid');
      await seedPayout(1, 2, 'pay-pr46-d1', { createdAtMs: NOW - 20 * 60 * 1000 }); // stale, no Pi ids
      await seedPayout(2, 2, 'pay-pr46-d1', { createdAtMs: NOW }); // fresh, no Pi ids
      await seedPayout(3, 2, 'pay-pr46-d1', { createdAtMs: NOW - 20 * 60 * 1000, piPaymentId: 'pay-pr46-d1-pi', txid: 'tx-pr46-d1' }); // stale, HAS Pi ids
      eq(await ledgerTotal('pay-pr46-d1'), 30, 'ledger counts all three processing rows before the sweep');
      const out = await releaseDb.sweepStalePayouts({ maxRows: 10, budgetMs: 5000 });
      eq(out.swept, 1, 'exactly one row swept, got ' + JSON.stringify(out));
      assert(out.ids.indexOf(prow(1)) !== -1, 'the swept id is the stale no-Pi row');
      eq((await payoutById(prow(1))).status, 'failed', 'the stale no-Pi row is failed');
      assert((await payoutById(prow(1))).idempotency_key.indexOf(':stale-failed:') !== -1, 'the swept row key is freed');
      eq((await payoutById(prow(2))).status, 'processing', 'the fresh row is untouched');
      eq((await payoutById(prow(3))).status, 'processing', 'the stale row WITH Pi ids is untouched');
      eq(await ledgerTotal('pay-pr46-d1'), 20, 'the ledger drops to 20 after the sweep');
    });

    await test('(d2) DB3-15: the cron run reports staleSwept', async () => {
      await seedOrder(3, 'escrow_paid');
      await seedPayout(4, 3, 'pay-pr46-d2', { createdAtMs: NOW - 20 * 60 * 1000 });
      const req = fakeReq({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret-46' } });
      const res = fakeRes();
      await cronHandler(req, res);
      eq(res.statusCode, 200, 'cron answers 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
      assert(res.body && res.body.staleSwept, 'the cron JSON carries staleSwept');
      eq(res.body.staleSwept.swept, 1, 'the cron swept the one stale row, got ' + JSON.stringify(res.body.staleSwept));
      eq((await payoutById(prow(4))).status, 'failed', 'the cron-swept row is failed');
    });
  } finally {
    lib.piGetMe = origPiGetMe;
    lib.piGetPayment = origPiGetPayment;
    await cleanAll();
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// Section C — frontend (jsdom)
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
  const fakeFetch = async () => Promise.resolve({
    ok: true, status: 200,
    json: async () => ({ ok: true }), text: async () => ('{}'),
  });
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
  const { window } = dom;
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const PHOTO = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAAAAAAAD';
  const SELFIE = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAAAAAAAE';

  await test('(c1) X5-01: the verification sync slice carries metadata only — live photos stay', async () => {
    window.myVerification = { status: 'pending', idLast4: '1234', idPhoto: PHOTO, selfie: SELFIE };
    window.verifyQueue = [{ id: 'v1', uid: BUYER46, name: 'Buyer 46', idPhoto: PHOTO, selfie: SELFIE, status: 'pending' }];
    window.verifiedUsers = {};
    const slice = window.syncPersonalSlice('verification', 'main');
    assert(slice, 'the slice exists');
    assert(JSON.stringify(slice).indexOf('data:') === -1, 'no data: URL leaves the device in the slice');
    eq(slice.myVerification.idLast4, '1234', 'metadata (id last-4) still syncs');
    eq(slice.verifyQueue[0].name, 'Buyer 46', 'queue metadata still syncs');
    eq(slice.verifyQueue[0].idPhoto, null, 'the queued ID photo is null in the slice');
    eq(slice.verifyQueue[0].selfie, null, 'the queued selfie is null in the slice');
    // The live queue was deep-copied, not stripped in place.
    eq(window.verifyQueue[0].idPhoto, PHOTO, 'the live queue still holds its photo after slicing');
    eq(window.myVerification.idPhoto, PHOTO, 'live myVerification still holds its photo after slicing');
  });

  await test('(c2) X5-02: sign-out clears the verification queue and verified set', async () => {
    window.verifyQueue = [{ id: 'v1', uid: BUYER46, idPhoto: PHOTO, selfie: SELFIE }];
    window.verifiedUsers = {};
    window.verifiedUsers[BUYER46] = true;
    window.myVerification = { status: 'pending', idPhoto: PHOTO };
    window.clearPersonalState();
    eq(JSON.stringify(window.verifyQueue), '[]', 'verifyQueue is empty after sign-out');
    eq(Object.keys(window.verifiedUsers).length, 0, 'verifiedUsers is empty after sign-out');
    eq(window.myVerification.status, 'none', 'myVerification is reset after sign-out');
    await tick(50);
  });

  await test('(c3) X5-01: a legacy server row is stripped on arrival and local photos survive', async () => {
    window.verifyQueue = [{ id: 'v1', uid: BUYER46, name: 'Buyer 46', idPhoto: PHOTO, selfie: SELFIE, status: 'pending' }];
    window.myVerification = { status: 'none' };
    window.verifiedUsers = {};
    // A signed-in identity so the clean re-push can enqueue.
    window.profile = { uid: BUYER46, piUsername: 'buyer46' };
    window.piAuth = { uid: BUYER46 };
    window.syncOutbox = [];
    const incoming = {
      myVerification: { status: 'pending', idLast4: '1234' },
      verifyQueue: [{ id: 'v1', uid: BUYER46, name: 'Buyer 46', idPhoto: PHOTO, selfie: SELFIE, status: 'pending' }],
      verifiedUsers: {},
    };
    const applied = window.syncApplyOne('verification', 'main', incoming);
    eq(applied, true, 'syncApplyOne accepts the verification payload');
    eq(window.verifyQueue[0].idPhoto, PHOTO, 'the local ID photo survives the merge (incoming media was stripped, not clobbered)');
    eq(window.verifyQueue[0].selfie, SELFIE, 'the local selfie survives the merge');
    const jobs = (window.syncOutbox || []).filter((j) => j.kind === 'personal' && j.collection === 'verification');
    eq(jobs.length, 1, 'one clean re-push is enqueued to scrub the shared store');
    if (jobs.length) assert(JSON.stringify(jobs[0].payload).indexOf('data:') === -1, 'the re-pushed payload carries no data: URL');
    window.profile = null;
    window.piAuth = null;
  });
}

// ---------------------------------------------------------------------------
(async () => {
  await runSourceSection();
  await runApiSection();
  await runFrontendSection();
  summary();
})();
