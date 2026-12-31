// Jiro — PR #49 H7 narrow fix suite: ship/deliver require recorded tracking.
// Owner decision (2026-12-03, option A): KEEP the 2026-11-28 decision — the
// carrier is NOT a party to proving delivery/inspection (delivery only,
// never opens the package); the buyer proves receipt by pressing the
// receive button. No carrier API verification, no delivery-status
// requirement, no change to the 5-day inspection window or the
// receive-button release rule.
//
// The gap (audit item H7): the 5-day timer (release_at) starts at the
// DELIVER mark (shipped -> delivered), not at ship — and the deliver
// branch never checked that the order row actually HAS carrier +
// tracking. The ship step already requires them (endpoint 400 +
// transition_order raise + client check, triple-enforced), but deliver
// trusted the invariant "every shipped order has tracking", which holds
// only because the ship endpoint is the sole path to 'shipped'. Any
// order that reached 'shipped' another way (legacy row, direct write)
// could be marked delivered and start the timer with zero shipping
// proof.
//
// What PR #49 builds:
//   - migration 010 (file only): transition_order() redefined with a
//     missing_tracking raise on shipped -> delivered when
//     tracking_carrier/tracking_number is NULL (function copied verbatim
//     from plan-b/schema.sql lines 779-980 + only that check added).
//   - api/orders.js deliver branch: pre-checks the row's tracking and
//     refuses with 400 missing_tracking (same code as ship).
//   - index.html: the [data-deliver] tap refuses when no carrier +
//     tracking is recorded locally (deliveryProof or the server row's
//     trackingCarrier/trackingNumber), with a named toast
//     xDeliverNoTracking × 10 languages (en+ar authored, other 8
//     machine-translated, for his review); total keys 911/language after PR #50.
//   - UNCHANGED: tracking URL stays optional (no carrier registry
//     exists, so "required where the carrier has one" is not
//     determinable); release still requires ONLY buyer receive or the
//     5-day window expiry — never the ship/deliver mark alone.
//
// Run from this scratch root:
//   TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/<db>"
//     TEST_ALLOW_NON_NEON=1 node test_pr49_h7_ship_proof.js
// The suite applies plan-b/migrations/010-deliver-requires-tracking.sql
// itself (idempotent CREATE OR REPLACE) and deletes only its own pr49
// rows afterwards. The jsdom section needs jsdom
// (harness-deps/node_modules/jsdom or /tmp/harness/node_modules/jsdom);
// without it that section is skipped.
'use strict';
const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, 'jiro-site');
const MIGRATION_010 = path.join(__dirname, 'plan-b', 'migrations', '010-deliver-requires-tracking.sql');
const SCHEMA_SQL = path.join(__dirname, 'plan-b', 'schema.sql'); // 2026-12-25: was a stale deploy-tree path
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');
const libJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_lib.js'), 'utf-8');
const releaseJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_release.js'), 'utf-8');
const cronJs = fs.readFileSync(path.join(SITE, 'api', 'cron', 'auto-release.js'), 'utf-8');
const ordersJs = fs.readFileSync(path.join(SITE, 'api', 'orders.js'), 'utf-8');

const BUYER49 = 'b49b0000-0000-4000-8000-000000000001';
const SELLER49 = 'b49b0000-0000-4000-8000-000000000002';
const ADMIN49 = 'b49b0000-0000-4000-8000-000000000003';
const STRANGER49 = 'b49b0000-0000-4000-8000-000000000004';
const APIKEY = 'test-api-key-49';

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
  console.log('\nPR49: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}

// The exact block PR #49 adds to transition_order() (migration 010).
const ADDED_BLOCK = [
  "    -- PR #49 (H7): the deliver mark starts the 5-day inspection window",
  "    -- (release_at = now + 5 days), so it must never land on an order",
  "    -- with no carrier + tracking recorded. The ship step enforces this",
  "    -- already, but it is the only path — any order that reached",
  "    -- 'shipped' another way (legacy row, direct write) could otherwise",
  "    -- start the timer with zero shipping proof. The carrier is still",
  "    -- not a party to proving delivery (owner decision 2026-11-28): this",
  "    -- checks only that carrier + number were recorded at ship time.",
  "    IF v_tracking_c IS NULL OR v_tracking_n IS NULL THEN",
  "      RAISE EXCEPTION 'missing_tracking: carrier + number required to mark delivered'",
  "        USING ERRCODE = 'P0001';",
  "    END IF;",
].join('\n');

// ---------------------------------------------------------------------------
// Section A — source (no DB)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  section('A — source markers');

  await test('(a1) migration 010 redefines transition_order with the deliver tracking check only', async () => {
    assert(fs.existsSync(MIGRATION_010), 'plan-b/migrations/010-deliver-requires-tracking.sql exists');
    const sql = fs.readFileSync(MIGRATION_010, 'utf-8');
    assert(sql.indexOf('CREATE OR REPLACE FUNCTION transition_order(') >= 0, 'the migration redefines transition_order');
    assert(sql.indexOf('missing_tracking: carrier + number required to mark delivered') >= 0, 'the deliver missing_tracking raise is present');
    const branch = sql.indexOf("v_from = 'shipped' AND p_to_status = 'delivered'");
    const raise = sql.indexOf('missing_tracking: carrier + number required to mark delivered');
    const nextElsif = sql.indexOf('ELSIF', branch + 10);
    assert(branch >= 0 && raise > branch && raise < nextElsif, 'the raise sits inside the shipped -> delivered branch');
    assert(sql.indexOf(ADDED_BLOCK) >= 0, 'the added block is exactly the documented one');
    assert(sql.indexOf('CREATE TABLE') === -1, 'no new table — only the function is redefined');
    assert(sql.indexOf('auto-decision') >= 0 || sql.indexOf('never the ship/deliver') >= 0, 'the migration header states the no-auto-decision policy');
    if (fs.existsSync(SCHEMA_SQL)) {
      const schema = fs.readFileSync(SCHEMA_SQL, 'utf-8');
      const fnStart = schema.indexOf('CREATE OR REPLACE FUNCTION transition_order(');
      const fnEnd = schema.indexOf('$$ LANGUAGE plpgsql;', fnStart) + '$$ LANGUAGE plpgsql;'.length;
      const schemaFn = schema.slice(fnStart, fnEnd);
      // schema.sql transition_order has evolved since migration 010
      // (later PRs), so byte-equality no longer holds; the invariant
      // that matters is the deliver tracking check surviving in the
      // canonical schema.
      assert(schemaFn.indexOf(ADDED_BLOCK) >= 0, 'schema.sql transition_order carries the migration-010 deliver tracking block');
    } else {
      console.log('SKIP  schema.sql comparison: canonical schema.sql not found next to the scratch');
      skipped++;
    }
  });

  await test('(a2) the deliver endpoint pre-checks the row tracking before transitioning', async () => {
    assert(ordersJs.indexOf('tracking_carrier, tracking_number FROM orders WHERE server_order_id = $1') >= 0, 'the ship/deliver SELECT fetches the tracking columns');
    assert(ordersJs.indexOf('if (!order.tracking_carrier || !order.tracking_number) {') >= 0, 'the deliver branch checks the row tracking');
    assert(ordersJs.indexOf("return { error: [400, 'missing_tracking'] };") >= 0, 'a tracking-less deliver is refused with 400 missing_tracking');
    assert(ordersJs.indexOf('PR #49 (H7)') >= 0, 'the PR #49 comment documents the deliver check');
  });

  await test('(a3) the client deliver tap refuses when no carrier + tracking is recorded', async () => {
    assert(html.indexOf('var _dCar=(o.deliveryProof&&o.deliveryProof.carrier)||o.trackingCarrier||"";') >= 0, 'the deliver handler reads the carrier from deliveryProof or the server row');
    assert(html.indexOf('var _dTrk=(o.deliveryProof&&o.deliveryProof.trackingNo)||o.trackingNumber||"";') >= 0, 'the deliver handler reads the tracking number the same way');
    assert(html.indexOf('if(!_dCar || !_dTrk){ toast(t("xDeliverNoTracking")); return; }') >= 0, 'a tracking-less deliver tap toasts xDeliverNoTracking and never posts');
    const gi = html.indexOf('if(!_dCar || !_dTrk){ toast(t("xDeliverNoTracking")); return; }');
    const pi = html.indexOf('piBackendPost("/api/orders", {action:"deliver"');
    assert(gi >= 0 && pi > gi, 'the guard sits before the deliver POST');
  });

  await test('(a4) ship is still triple-enforced (endpoint + state machine + client)', async () => {
    assert(ordersJs.indexOf("if (!carrier || !trackingNumber) {") >= 0, 'the ship endpoint refuses an empty carrier/trackingNumber');
    assert(ordersJs.indexOf("return lib.genericError(res, 400, 'missing_tracking', reqId);") >= 0, 'the ship refusal is 400 missing_tracking');
    const schema = fs.existsSync(SCHEMA_SQL) ? fs.readFileSync(SCHEMA_SQL, 'utf-8') : '';
    const mig = fs.readFileSync(MIGRATION_010, 'utf-8');
    const src = schema || mig;
    assert(src.indexOf("missing_tracking: carrier + number required to ship") >= 0, 'transition_order still raises missing_tracking on the ship branch');
    assert(html.indexOf("if(!_carV || !_trkV){ toast(t(\"saveError\")); return; }") >= 0, 'the client ship tap refuses an empty carrier/trackingNumber');
  });

  await test('(a5) release still requires buyer receive or the 5-day window — never the ship/deliver mark', async () => {
    assert(releaseJs.indexOf("WHERE status = 'delivered'") >= 0, 'the cron sweep only looks at delivered orders');
    assert(releaseJs.indexOf('AND release_at <= now()') >= 0, 'the cron sweep only releases after release_at');
    assert(releaseJs.indexOf("if (opts.requireStatus && order.status !== opts.requireStatus) {") >= 0, 'executeDbPayout enforces requireStatus');
    assert(releaseJs.indexOf("requireStatus: 'delivered'") >= 0, 'the release path requires delivered status');
    assert(releaseJs.indexOf("if (opts.requireReleaseAt && order.release_at && new Date(order.release_at).getTime() > Date.now()) {") >= 0, 'executeDbPayout enforces the release_at window');
    assert(cronJs.indexOf('selectDueOrders') >= 0 || cronJs.indexOf('released') >= 0, 'the cron releases through the due-orders path');
  });

  await test('(a6) no new serverless function: the fix lives in existing files', async () => {
    assert(!fs.existsSync(path.join(SITE, 'api', 'disputes.js')), 'api/disputes.js is NOT recreated');
    assert(!fs.existsSync(path.join(SITE, 'api', 'extensions.js')), 'api/extensions.js is NOT recreated');
    const apiFiles = [];
    (function walk(dir) {
      for (const f of fs.readdirSync(dir)) {
        const p = path.join(dir, f);
        if (fs.statSync(p).isDirectory()) walk(p);
        else if (f.endsWith('.js')) apiFiles.push(path.relative(path.join(SITE, 'api'), p));
      }
    })(path.join(SITE, 'api'));
    eq(apiFiles.sort().join(','), 'cron/auto-release.js,listings.js,orders.js,payments/_ai.js,payments/_db.js,payments/_lib.js,payments/_release.js,payments/a2u.js,payments/admin.js,payments/approve.js,payments/complete.js,payments/incomplete.js,payments/mine.js,payments/release.js,payments/sign.js,ratings.js', 'the api file set is unchanged (no new file)');
  });

  await test('(a7) tracking URL stays optional and no carrier verification is added', async () => {
    assert(ordersJs.indexOf("if (trackingUrl && (trackingUrl.length > MAX_TRACKING_URL_LEN") >= 0, 'the tracking URL is validated only when supplied');
    assert(ordersJs.indexOf('It never blocks shipping when empty') >= 0, 'the header still documents the URL as optional');
    assert(!/KNOWN_CARRIERS|CARRIER_URLS|carrierUrls|trackingUrlTemplate/i.test(ordersJs), 'no carrier registry in orders.js');
    assert(!/KNOWN_CARRIERS|CARRIER_URLS|carrierUrls|trackingUrlTemplate/i.test(libJs), 'no carrier registry in _lib.js');
    assert(!/fetch\(['"]https?:\/\/(www\.)?(aramex|dhl|fedex|ups|smsa|bosta)/i.test(ordersJs + libJs + releaseJs), 'no carrier API call anywhere in the ship/deliver path');
  });

  await test('(a8) xDeliverNoTracking exists in all 10 languages (merged STRINGS)', async () => {
    const langs = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
    // Per-language values: the merged STRINGS literal is built from
    // several chunks, so verify each language's own dict entry by
    // scanning the chunk that holds xDeliverFailed (same chunk holds
    // xDeliverNoTracking right after it).
    const vals = {};
    for (const lang of langs) {
      const re = new RegExp('(?:\\},|\\{)' + lang + ':\\{[^}]*?xDeliverNoTracking:"((?:[^"\\\\]|\\\\.)*)"', 's');
      const m2 = html.match(re);
      assert(m2, 'xDeliverNoTracking present in the ' + lang + ' dict');
      vals[lang] = m2[1];
    }
    const uniq = [...new Set(Object.values(vals))];
    eq(uniq.length, 10, 'all 10 translations differ (none left as the English fallback)');
    eq(vals.en, 'No tracking recorded for this order — ship it with the carrier name and tracking number first.', 'en is authored');
    eq(vals.ar, 'مفيش تتبع مسجل للطلب ده — اشحنه الأول باسم شركة الشحن ورقم التتبع.', 'ar is authored');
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
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));
  process.env.AI_API_KEY = process.env.AI_API_KEY || 'test-ai-key';
  process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret-49';

  // Migration 010 — the suite applies it so the deliver assertions can
  // run; idempotent (CREATE OR REPLACE FUNCTION).
  await pool.query(fs.readFileSync(MIGRATION_010, 'utf-8'));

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
  // PR54: the admin gate is uid-based now — allowlist the fixture admin uid
  // before the api files load (same pattern test_seed_order always used).
  process.env.ADMIN_PI_UIDS = ADMIN49;
  const lib = require(path.join(SITE, 'api', 'payments', '_lib.js'));
  const releaseDb = require(path.join(SITE, 'api', 'payments', '_release.js'));
  const cronHandler = require(path.join(SITE, 'api', 'cron', 'auto-release.js'));
  const ordersHandler = require(path.join(SITE, 'api', 'orders.js'));
  const origPiGetMe = lib.piGetMe;
  const TOKENS = {
    'token-buyer': { uid: BUYER49, username: 'buyer49' },
    'token-seller': { uid: SELLER49, username: 'seller49' },
    'token-admin': { uid: ADMIN49, username: 'motasemhamed' },
    'token-stranger': { uid: STRANGER49, username: 'stranger49' },
  };
  lib.piGetMe = async (token) => TOKENS[token] || null;

  const NOW = Date.now();
  const H = 3600 * 1000, D = 24 * H;
  const iso = (ms) => new Date(ms).toISOString();
  const orow = (n) => 'b49b0000-0000-4000-8000-0000000000' + String(n).padStart(2, '0');
  const oid = (n) => 'b49d1000-0000-4000-8000-' + String(n).padStart(12, '0');
  const lid = (n) => 'b49b0000-0000-4000-8000-0000000001' + String(n).padStart(2, '0');
  const did = (n) => 'b49d2000-0000-4000-8000-' + String(n).padStart(12, '0');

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
  async function seedUsers() {
    await pool.query(
      'INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER49, 'buyer49', 'Buyer 49', false, SELLER49, 'seller49', 'Seller 49', true, ADMIN49, 'motasemhamed', 'Admin 49', true, STRANGER49, 'stranger49', 'Stranger 49', false]);
  }
  async function seedListing(n) {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        'INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [lid(n), SELLER49, 'PR49 Test Item ' + n, 'A test item', 'Small scratch', 'electronics', 'used', 'testnet']);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function seedOrder(n, o) {
    await seedListing(1);
    await pool.query(
      'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, delivery_method, tracking_carrier, tracking_number, tracking_url, shipped_at, ship_deadline_at, delivered_at, release_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT (id) DO NOTHING',
      [orow(n), oid(n), BUYER49, SELLER49, lid(1), o.status, 'testnet', 'pay-pr49-' + n, 102.6, 98, o.method || 'ship',
       o.carrier || null, o.tracking || null, o.url || null,
       o.shippedAt ? iso(o.shippedAt) : null, o.shipDl ? iso(o.shipDl) : null,
       o.deliveredAt ? iso(o.deliveredAt) : null, o.releaseAt ? iso(o.releaseAt) : null]);
  }
  async function seedDispute(n, orderN, status, deadlineMs) {
    await pool.query(
      'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, decision, decided_by_uid, decided_at, deadline_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING',
      [did(n), orow(orderN), BUYER49, 'damaged item', 'PR49 test dispute ' + n, status,
       null, null, null, iso(deadlineMs)]);
  }
  async function orderRow(n) {
    const r = await pool.query('SELECT * FROM orders WHERE id = $1', [orow(n)]);
    return r.rows[0] || null;
  }
  async function shipCall(n, body) {
    const res = fakeRes();
    await ordersHandler(fakeReq({ method: 'POST', body: Object.assign({ action: 'ship', orderId: oid(n) }, body || {}), headers: { authorization: 'Bearer token-seller' } }), res);
    return res;
  }
  async function deliverCall(n) {
    const res = fakeRes();
    await ordersHandler(fakeReq({ method: 'POST', body: { action: 'deliver', orderId: oid(n) }, headers: { authorization: 'Bearer token-seller' } }), res);
    return res;
  }
  async function cleanAll() {
    const ord = "(SELECT id FROM orders WHERE pi_payment_id LIKE 'pay-pr49-%')";
    await pool.query('DELETE FROM dispute_evidence WHERE dispute_id IN (SELECT id FROM disputes WHERE order_id IN ' + ord + ')');
    await pool.query('DELETE FROM disputes WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM escrow_events WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM order_events WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM order_items WHERE order_id IN ' + ord);
    await pool.query("DELETE FROM payouts WHERE orig_payment_id LIKE 'pay-pr49-%'");
    await pool.query("DELETE FROM orders WHERE pi_payment_id LIKE 'pay-pr49-%'");
    await pool.query("DELETE FROM payments WHERE pi_payment_id LIKE 'pay-pr49-%'");
    await pool.query('DELETE FROM listings WHERE id = $1', [lid(1)]);
    await pool.query('DELETE FROM users WHERE pi_uid IN ($1,$2,$3,$4)', [BUYER49, SELLER49, ADMIN49, STRANGER49]);
    await pool.query("DELETE FROM users WHERE pi_username = 'motasemhamed' AND pi_uid NOT IN ($1,$2,$3,$4)", [BUYER49, SELLER49, ADMIN49, STRANGER49]);
  }
  // Adapter so transitionOrder can be called directly on the pool:
  // its db.query must return a rows ARRAY (like _db.js does).
  const dbLike = { query: async (text, params) => (await pool.query(text, params || [])).rows };
  async function transitionErr(orderN, toStatus, actorUid, actorRole) {
    try {
      await realDb.transitionOrder(dbLike, { orderId: orow(orderN), toStatus, actorUid, actorRole, detail: {} });
      return null;
    } catch (e) { return realDb.transitionCode(e); }
  }

  try {
    await cleanAll();
    await seedUsers();
    // Order 1: escrow_paid, no tracking (ship tests b1-b3, then deliver b4).
    await seedOrder(1, { status: 'escrow_paid' });
    // Order 2: shipped WITHOUT tracking — the legacy row (b5).
    await seedOrder(2, { status: 'shipped', shippedAt: NOW - H, shipDl: NOW + 13 * D });
    // Order 3: shipped WITH tracking (b6 release-gate negatives).
    await seedOrder(3, { status: 'shipped', carrier: 'Aramex', tracking: 'TRK-493', shippedAt: NOW - H, shipDl: NOW + 13 * D });
    // Order 4: delivered, release_at in the FUTURE (b6 too_early + buyer positive control).
    await seedOrder(4, { status: 'delivered', carrier: 'Aramex', tracking: 'TRK-494', shippedAt: NOW - 2 * H, shipDl: NOW + 13 * D, deliveredAt: NOW - H, releaseAt: NOW + 4 * D });

    await test('(b1) marking shipped without a carrier name is rejected', async () => {
      const res = await shipCall(1, { trackingNumber: 'TRK-491' });
      eq(res.statusCode, 400, 'ship without carrier answers 400');
      eq(res.body && res.body.error, 'missing_tracking', 'the error code is missing_tracking');
      const row = await orderRow(1);
      eq(row.status, 'escrow_paid', 'order 1 stays escrow_paid');
      assert(!row.shipped_at, 'no shipped_at is set');
      assert(!row.tracking_carrier && !row.tracking_number, 'no tracking is stored');
    });

    await test('(b2) marking shipped without a tracking number is rejected', async () => {
      const res = await shipCall(1, { carrier: 'Aramex' });
      eq(res.statusCode, 400, 'ship without a tracking number answers 400');
      eq(res.body && res.body.error, 'missing_tracking', 'the error code is missing_tracking');
      const row = await orderRow(1);
      eq(row.status, 'escrow_paid', 'order 1 stays escrow_paid');
      assert(!row.shipped_at, 'no shipped_at is set');
    });

    await test('(b3) marking shipped with carrier + tracking succeeds and stores them', async () => {
      const res = await shipCall(1, { carrier: 'Aramex', trackingNumber: 'TRK-491' });
      eq(res.statusCode, 200, 'ship with carrier + tracking answers 200');
      eq(res.body && res.body.status, 'shipped', 'the response status is shipped');
      eq(res.body && res.body.carrier, 'Aramex', 'the response echoes the carrier');
      eq(res.body && res.body.trackingNumber, 'TRK-491', 'the response echoes the tracking number');
      eq(res.body && res.body.trackingUrl, null, 'no tracking URL was supplied, so none is stored');
      const row = await orderRow(1);
      eq(row.status, 'shipped', 'order 1 is shipped');
      eq(row.tracking_carrier, 'Aramex', 'tracking_carrier is stored');
      eq(row.tracking_number, 'TRK-491', 'tracking_number is stored');
      assert(row.shipped_at, 'shipped_at is set');
      assert(row.ship_deadline_at, 'ship_deadline_at is set (14-day ship timeout)');
      assert(!row.release_at, 'release_at is NOT set by the ship mark — the timer has not started');
    });

    await test('(b4) marking delivered on a tracked shipped order starts the 5-day window', async () => {
      const res = await deliverCall(1);
      eq(res.statusCode, 200, 'deliver answers 200');
      eq(res.body && res.body.status, 'delivered', 'the response status is delivered');
      const row = await orderRow(1);
      eq(row.status, 'delivered', 'order 1 is delivered');
      assert(row.delivered_at, 'delivered_at is set');
      assert(row.release_at, 'release_at is set (the 5-day window starts here, not at ship)');
      const gap = new Date(row.release_at).getTime() - new Date(row.delivered_at).getTime();
      assert(Math.abs(gap - 5 * D) < 60 * 1000, 'release_at is delivered_at + 5 days (gap ' + gap + ' ms)');
    });

    await test('(b5) marking delivered on a shipped order WITHOUT tracking is refused — timer never starts', async () => {
      const res = await deliverCall(2);
      eq(res.statusCode, 400, 'deliver without recorded tracking answers 400');
      eq(res.body && res.body.error, 'missing_tracking', 'the error code is missing_tracking');
      const row = await orderRow(2);
      eq(row.status, 'shipped', 'order 2 stays shipped');
      assert(!row.delivered_at, 'no delivered_at is set');
      assert(!row.release_at, 'no release_at is set — the timer never starts');
      // The state-machine backstop: even bypassing the endpoint, the
      // transition itself must refuse.
      const code = await transitionErr(2, 'delivered', SELLER49, 'seller');
      eq(code, 'missing_tracking', 'transition_order itself raises missing_tracking for the tracking-less row');
      const row2 = await orderRow(2);
      eq(row2.status, 'shipped', 'still shipped after the direct transition attempt');
    });

    await test('(b6) a ship-mark alone never releases: shipped is not due, future release_at is too early', async () => {
      // (i) The state machine refuses shipped -> released outright.
      const code = await transitionErr(3, 'released', BUYER49, 'buyer');
      eq(code, 'invalid_transition', 'shipped -> released is invalid_transition');
      // (ii) The cron releases nothing while only a shipped order exists.
      const res = fakeRes();
      await cronHandler(fakeReq({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret-49' } }), res);
      eq(res.statusCode, 200, 'cron answers 200');
      eq(res.body && res.body.released, 0, 'the cron releases 0 orders (order 3 is shipped, order 4 is not due yet)');
      const row3 = await orderRow(3);
      eq(row3.status, 'shipped', 'order 3 is still shipped after the cron run');
      // (iii) A delivered order with a future release_at is too early.
      const code4 = await transitionErr(4, 'released', ADMIN49, 'cron');
      eq(code4, 'release_too_early', 'cron release before release_at is release_too_early');
      // (iv) Positive control: the buyer receive tap still works — the
      // delivered -> released edge for the buyer is untouched by PR #49.
      const st = await realDb.transitionOrder(dbLike, { orderId: orow(4), toStatus: 'released', actorUid: BUYER49, actorRole: 'buyer', detail: {} });
      eq(st, 'released', 'buyer confirm releases a delivered order');
      const row4 = await orderRow(4);
      eq(row4.status, 'released', 'order 4 is released by the buyer tap');
    });

    await test('(b7) a decided/disputed order cannot be ship-marked into release', async () => {
      // Order 6: disputed, WITH tracking (it was shipped before the dispute).
      await seedOrder(6, { status: 'dispute_open', carrier: 'Aramex', tracking: 'TRK-496', shippedAt: NOW - 2 * H, shipDl: NOW + 13 * D });
      await seedDispute(6, 6, 'open', NOW + 10 * H);
      const shipRes = await shipCall(6, { carrier: 'Aramex', trackingNumber: 'TRK-496' });
      eq(shipRes.statusCode, 409, 'ship on a disputed order answers 409');
      eq(shipRes.body && shipRes.body.error, 'invalid_transition', 'the error is invalid_transition');
      const delRes = await deliverCall(6);
      eq(delRes.statusCode, 409, 'deliver on a disputed order answers 409');
      eq(delRes.body && delRes.body.error, 'invalid_transition', 'the error is invalid_transition');
      const code = await transitionErr(6, 'released', BUYER49, 'buyer');
      eq(code, 'invalid_actor', 'dispute_open -> released by the buyer is invalid_actor (only arbitrator/admin may decide; the actor check fires before the transition check)');
      const cronRes = fakeRes();
      await cronHandler(fakeReq({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret-49' } }), cronRes);
      eq(cronRes.body && cronRes.body.released, 0, 'the cron releases nothing for the disputed order');
      // Terminal order: nothing moves it any more.
      await seedOrder(7, { status: 'released', carrier: 'Aramex', tracking: 'TRK-497', shippedAt: NOW - 2 * D, shipDl: NOW + 11 * D, deliveredAt: NOW - D, releaseAt: NOW - H });
      const ship7 = await shipCall(7, { carrier: 'Aramex', trackingNumber: 'TRK-497' });
      eq(ship7.statusCode, 409, 'ship on a released (terminal) order answers 409');
      const del7 = await deliverCall(7);
      eq(del7.statusCode, 409, 'deliver on a released (terminal) order answers 409');
      const row7 = await orderRow(7);
      eq(row7.status, 'released', 'order 7 stays released');
    });
  } finally {
    lib.piGetMe = origPiGetMe;
    try { await cleanAll(); } catch (_) {}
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
  const NOW = Date.now();
  const H = 3600 * 1000, D = 24 * H;

  // Fake orders server, answering like api/orders.js (tracking-aware,
  // WITH the PR #49 deliver rule: deliver requires recorded tracking).
  const fake = { calls: [], state: {} };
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
    if (u.pathname === '/api/listings' && method === 'GET') return ok({ ok: true, listings: [] });
    if (u.pathname === '/api/orders' && method === 'GET') return ok({ ok: true, orders: [] });
    if (u.pathname === '/api/orders' && method === 'POST') {
      if (body.action === 'sync-push') return ok({ ok: true, applied: [], skipped: [] });
      if (body.action === 'ship') {
        const st = fake.state[body.orderId];
        if (!st) return err(404, 'order_not_found');
        if (st.status !== 'escrow_paid') return err(409, 'invalid_transition');
        if (!body.carrier || !body.trackingNumber) return err(400, 'missing_tracking');
        const url = typeof body.trackingUrl === 'string' ? body.trackingUrl.trim() : '';
        if (url && (url.length > 500 || !/^https?:\/\//i.test(url))) return err(400, 'bad_tracking_url');
        st.status = 'shipped';
        st.carrier = body.carrier; st.tracking = body.trackingNumber; st.trackingUrl = url || null;
        return ok({ ok: true, orderId: body.orderId, status: 'shipped', carrier: body.carrier, trackingNumber: body.trackingNumber, trackingUrl: url || null, shippedAt: new Date().toISOString(), shipDeadlineAt: new Date(Date.now() + 13 * D).toISOString(), deliveredAt: null, releaseAt: null });
      }
      if (body.action === 'deliver') {
        const st = fake.state[body.orderId];
        if (!st) return err(404, 'order_not_found');
        if (st.status !== 'shipped') return err(409, 'invalid_transition');
        if (!st.carrier || !st.tracking) return err(400, 'missing_tracking');
        st.status = 'delivered';
        const deliveredAt = new Date();
        return ok({ ok: true, orderId: body.orderId, status: 'delivered', carrier: st.carrier, trackingNumber: st.tracking, trackingUrl: st.trackingUrl || null, shippedAt: null, shipDeadlineAt: null, deliveredAt: deliveredAt.toISOString(), releaseAt: new Date(deliveredAt.getTime() + 5 * D).toISOString() });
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
      window.Element.prototype.scrollIntoView = () => {};
      if (window.navigator && !window.navigator.geolocation) {
        Object.defineProperty(window.navigator, 'geolocation', { value: { getCurrentPosition: (okCb) => okCb({ coords: { latitude: 30, longitude: 31 } }) }, configurable: true });
      }
    },
  });
  const w = dom.window;
  const document = w.document;
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 6; i++) await tick(15); };
  const q = (sel, root) => (root || document).querySelector(sel);
  const click = (el) => { el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true })); };
  const toastText = () => { const el = document.getElementById('toast'); return el ? el.textContent : ''; };
  const posts = () => fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && (c.body.action === 'ship' || c.body.action === 'deliver'));

  // Sign in as the SELLER (ship/deliver are seller-only).
  w.profile = { name: 'Seller One', piUsername: 'seller49', piUid: SELLER49, role: 'seller' };
  w.piAuth = { uid: SELLER49, username: 'seller49' };
  w.piAccessToken = 'token-seller';
  w.lang = 'en';

  w.listings = [{
    id: 1, title: 'Test Lamp', pricePi: 100, category: 'home', condition: 'used',
    sellerName: 'Seller One', sellerUid: SELLER49, governorate: 'Cairo', city: 'Cairo',
    description: 'A test lamp', defects: 'None', createdAt: NOW - D, sharedPhoto: true,
  }];
  const OS1 = 'e2000001-0000-4000-8000-000000000001';
  const OS2 = 'e2000002-0000-4000-8000-000000000002';
  const OS3 = 'e2000003-0000-4000-8000-000000000003';
  fake.state[OS1] = { status: 'shipped', carrier: 'Aramex', tracking: 'TRK-501', trackingUrl: null };
  fake.state[OS2] = { status: 'shipped', carrier: null, tracking: null, trackingUrl: null };
  fake.state[OS3] = { status: 'escrow_paid' };
  function mkLocalOrder(id, status, serverId, extra) {
    return Object.assign({
      id, listingId: 1, listingTitle: 'Test Lamp', paymentId: 'pay-local-' + id,
      createdAt: NOW - D, displayPrice: 102.6, buyerFee: 2.6, shippingPi: 0, taxPi: 0, totalPi: 102.6,
      status, trackingStage: status === 'shipped' ? 1 : 0, serverOrderId: serverId || null,
      buyerName: 'Buyer One', buyerUid: BUYER49, sellerUid: SELLER49, method: 'shipping',
      deliveredAt: null, releaseAt: null,
    }, extra || {});
  }
  w.orders = [
    // 501: shipped WITH tracking recorded (deliver must work).
    mkLocalOrder(501, 'shipped', OS1, { deliveryProof: { carrier: 'Aramex', trackingNo: 'TRK-501', trackingUrl: null, at: NOW - H }, trackingCarrier: 'Aramex', trackingNumber: 'TRK-501' }),
    // 502: shipped with NO tracking anywhere — stale local state (deliver must refuse).
    mkLocalOrder(502, 'shipped', OS2, {}),
    // 503: escrow_paid (ship without carrier must refuse — regression).
    mkLocalOrder(503, 'escrow_paid', OS3, {}),
  ];
  w.view = { name: 'orders' };
  w.renderView();
  await flush();

  await test('(c1) deliver on a tracked shipped order posts deliver and lands delivered', async () => {
    const before = posts().length;
    click(q('[data-deliver="501"]'));
    await flush();
    const ps = posts();
    eq(ps.length, before + 1, 'exactly one POST for the deliver tap');
    eq(ps[ps.length - 1].body.action, 'deliver', 'the POST action is deliver');
    eq(ps[ps.length - 1].body.orderId, OS1, 'the POST carries the server order id');
    const o = w.orders.filter((x) => x.id === 501)[0];
    eq(o.status, 'delivered', 'local status is delivered');
    eq(o.trackingStage, 3, 'tracking stage is 3 (delivered)');
    assert(o.deliveredAt, 'deliveredAt is set locally');
    assert(o.releaseAt, 'releaseAt is set locally (5-day window)');
    const gap = o.releaseAt - o.deliveredAt;
    assert(Math.abs(gap - 5 * D) < 60 * 1000, 'local releaseAt is deliveredAt + 5 days');
  });

  await test('(c2) deliver on a shipped order with NO tracking posts nothing and names the reason', async () => {
    const before = posts().length;
    click(q('[data-deliver="502"]'));
    await flush();
    eq(posts().length, before, 'no POST for the tracking-less deliver tap');
    assert(toastText().indexOf('No tracking recorded') >= 0, 'toast names the missing tracking, got: ' + toastText());
    const o = w.orders.filter((x) => x.id === 502)[0];
    eq(o.status, 'shipped', 'order 502 stays shipped');
    assert(!o.releaseAt, 'no releaseAt — the timer never starts');
  });

  await test('(c3) ship without a carrier posts nothing (existing client check, regression)', async () => {
    q('#dp-carrier-503').value = '';
    q('#dp-tracking-503').value = 'TRK-503';
    const before = posts().length;
    click(q('[data-ship="503"]'));
    await flush();
    eq(posts().length, before, 'no POST for a carrier-less ship tap');
    const o = w.orders.filter((x) => x.id === 503)[0];
    eq(o.status, 'escrow_paid', 'order 503 stays escrow_paid');
  });

  await test('(c4) window.STRINGS is 937 keys/language with xDeliverNoTracking translated', async () => {
    const STRINGS = w.STRINGS;
    const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
    const counts = {};
    for (const lang of LANGS) {
      const keys = Object.keys(STRINGS[lang] || {});
      counts[lang] = keys.length;
      assert('xDeliverNoTracking' in STRINGS[lang], 'xDeliverNoTracking present in ' + lang);
      assert(STRINGS[lang].xDeliverNoTracking !== STRINGS.en.xDeliverNoTracking || lang === 'en', 'xDeliverNoTracking is translated in ' + lang);
    }
    const uniq = [...new Set(Object.values(counts))];
    eq(uniq.length, 1, 'merged counts identical across languages');
    eq(uniq[0], 937, 'merged count is 937 (907 + 1 PR #49 key + 3 PR #50 keys + 4 PR #56 consent keys + 7 PR #57 health keys + 1 PR #59 demo key + 1 PR #60 welcome-back key + 1 PR #61 A2U key + 5 PR #64 verification keys + 7 later keys (2 PR #66 + 4 midpoint + 1 xNoReviews audit))');
    eq(STRINGS.en.xDeliverNoTracking, 'No tracking recorded for this order — ship it with the carrier name and tracking number first.', 'en value is authored');
    eq(STRINGS.ar.xDeliverNoTracking, 'مفيش تتبع مسجل للطلب ده — اشحنه الأول باسم شركة الشحن ورقم التتبع.', 'ar value is authored');
  });

  dom.window.close();
}

(async () => {
  await runSourceSection();
  await runApiSection();
  await runFrontendSection();
  summary();
})();
