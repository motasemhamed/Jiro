// Jiro — PR #59 demo products suite (owner's decision 2026-12-04:
// demo-only with buy DISABLED, 10 products per category x 27 categories
// = 270 products, prices 2-20 Pi by product, names/specs from Amazon,
// photos from the app's own demo set — never Amazon's photos).
//
// What PR #59 builds:
//   - api/listings.js: the feed + ?mine=1 + single read now include
//     is_demo rows (real first, demo after, LIMIT 300); listingRowToFeed
//     carries isDemo; the 30-day sunset clause now really exempts demo
//     rows (the old SQL did not); handleGetOne no longer 404s demo rows.
//   - api/payments/_lib.js: listingIsDemo() (UUID rows only, fail-closed)
//     + verifyUserPayment refuses demo rows (demo_not_for_sale) +
//     dbCreateOrderRecord throws demo_not_for_sale before any write.
//   - api/payments/approve.js: 409 demo_not_for_sale (before Pi approve).
//   - api/payments/complete.js + incomplete.js: W1 demo branch, main-path
//     409 (no refundPending — no money moved yet), _demoOut parallel to
//     _soldOut (409 + refundPending + ledger once money HAS moved).
//   - api/payments/_release.js: refundForDemoListing + refundShellOrder
//     reason param + recoverPaidWithoutOrder demo catch (refunds the
//     whole paid amount via a refund shell, labelled demo_not_for_sale).
//   - index.html: serverListingFromRow maps demo from r.isDemo;
//     mergeServerListings adopts the server demo flag; catLeaves returns
//     [key, ...subs] for a main key (a main-key listing is visible under
//     its own branch); the badge pill + the disabled cart button use the
//     new xDemoProduct key; payErrorText maps demo_not_for_sale to
//     zDemoNotForSale. i18n 922 -> 923 keys (xDemoProduct x 10; en+ar
//     authored, other 8 machine-translated, flagged for his review).
//   - plan-b/migrations/012-demo-media-gate.sql: the media gate exempts
//     is_demo rows (a REAL active row without photo+video is still
//     rejected). plan-b/migrations/013-demo-products-seed.sql: the 270
//     INSERTs + 270 listing_media photo rows (deterministic UUIDs,
//     ON CONFLICT DO NOTHING). Both applied to Neon FIRST at publish;
//     the suite applies them to the test DBs itself and deletes only
//     its own pr59 rows afterwards (and restores the ORIGINAL gate
//     function, so the test DBs are pristine for the next suite).
//
// Run from this scratch root:
//   TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/jiro_test_uploads"
//     TEST_ALLOW_NON_NEON=1 node test_pr59_demo_products.js
// The jsdom section needs jsdom (harness-deps/node_modules/jsdom or
// /tmp/harness/node_modules/jsdom); without it that section is skipped.
'use strict';
const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, 'jiro-site');
const MIGRATION_012 = path.join(__dirname, 'plan-b', 'migrations', '012-demo-media-gate.sql');
const MIGRATION_013 = path.join(__dirname, 'plan-b', 'migrations', '013-demo-products-seed.sql');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');
const listingsJs = fs.readFileSync(path.join(SITE, 'api', 'listings.js'), 'utf-8');
const libJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_lib.js'), 'utf-8');
const releaseJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_release.js'), 'utf-8');
const approveJs = fs.readFileSync(path.join(SITE, 'api', 'payments', 'approve.js'), 'utf-8');
const completeJs = fs.readFileSync(path.join(SITE, 'api', 'payments', 'complete.js'), 'utf-8');
const incompleteJs = fs.readFileSync(path.join(SITE, 'api', 'payments', 'incomplete.js'), 'utf-8');

const BUYER59 = 'c59b0000-0000-4000-8000-000000000001';
const SELLER59 = 'c59b0000-0000-4000-8000-000000000002';
const OWNER59 = 'ffa50fa0-0cff-4e81-8914-d1a2bb8dc6d8';
const REAL59 = 'c59b0000-0000-4000-8000-000000000101';
const GATE59D = 'c59b0000-0000-4000-8000-000000000102';
const GATE59R = 'c59b0000-0000-4000-8000-000000000103';
const APIKEY = 'test-api-key-59';
// The gate function as it was BEFORE PR #59 (schema.sql) — the suite
// restores it in cleanup so the test DBs are pristine for the next suite.
const GATE_ORIGINAL =
  'CREATE OR REPLACE FUNCTION check_listing_media_gate() RETURNS TRIGGER AS $$\n' +
  'DECLARE\n' +
  '  v_photo  INT;\n' +
  '  v_video  BOOLEAN;\n' +
  '  v_status TEXT;\n' +
  'BEGIN\n' +
  '  SELECT photo_count, has_video, status INTO v_photo, v_video, v_status\n' +
  '    FROM listings WHERE id = NEW.id;\n' +
  "  IF v_status = 'active' AND (v_photo < 1 OR NOT v_video) THEN\n" +
  "    RAISE EXCEPTION 'missing_listing_media: an active listing needs >= 1 photo and a video'\n" +
  "      USING ERRCODE = 'P0001';\n" +
  '  END IF;\n' +
  '  RETURN NEW;\n' +
  'END;\n' +
  '$$ LANGUAGE plpgsql;\n' +
  'DROP TRIGGER IF EXISTS trg_listings_media_gate ON listings;\n' +
  'CREATE CONSTRAINT TRIGGER trg_listings_media_gate\n' +
  '  AFTER INSERT OR UPDATE ON listings\n' +
  '  DEFERRABLE INITIALLY DEFERRED\n' +
  '  FOR EACH ROW EXECUTE FUNCTION check_listing_media_gate();\n';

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
  console.log('\nPR59: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}

// The 42 IMG keys (the app's own demo set) — parsed from index.html.
function imgKeys() {
  const m = html.match(/var IMG = \{([^}]*)\};/);
  if (!m) return [];
  return (m[1].match(/([a-z0-9]+):"assets\/demo\/[a-z0-9]+\.jpg"/g) || []).map((s) => s.split(':')[0]);
}
function round2(n) { return Math.round(Number(n) * 100) / 100; }

// ---------------------------------------------------------------------------
// Section A — source (no DB)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  section('A — source markers');

  await test('(a1) feed includes demo rows: no is_demo=FALSE filter, real-first order, LIMIT 300', async () => {
    assert(listingsJs.indexOf("l.is_demo = FALSE") === -1, 'no is_demo=FALSE filter remains in listings.js');
    assert(listingsJs.indexOf('ORDER BY l.is_demo ASC, l.created_at DESC, l.title ASC LIMIT 300') >= 0, 'feed orders real-first then demo, LIMIT 300');
    assert(listingsJs.indexOf("NOT l.has_video AND NOT l.is_demo AND l.created_at < now() - interval '30 days'") >= 0, 'the sunset clause really exempts demo rows now');
    assert(listingsJs.indexOf('isDemo: !!row.is_demo') >= 0, 'listingRowToFeed carries isDemo');
    assert(listingsJs.indexOf("row.is_demo ||") === -1, 'handleGetOne no longer 404s demo rows');
    assert(listingsJs.indexOf("ORDER BY l.created_at DESC LIMIT 300") >= 0, 'mine is LIMIT 300 (owner has 271 rows)');
    assert(listingsJs.indexOf('PR #59') >= 0, 'the PR #59 comment documents the feed change');
  });

  await test('(a2) _lib.js: listingIsDemo + verify refusal + order-create throw (PR #65: Mainnet only)', async () => {
    assert(libJs.indexOf('async function listingIsDemo(listingId)') >= 0, 'listingIsDemo is defined');
    assert(libJs.indexOf('listingIsSold, listingIsDemo,') >= 0, 'listingIsDemo is exported');
    assert(libJs.indexOf('function demoPurchasesAllowed()') >= 0, 'PR #65: demoPurchasesAllowed is defined');
    assert(libJs.indexOf("if (!demoPurchasesAllowed() && await listingIsDemo(entry.id)) return { ok: false, code: 'demo_not_for_sale' };") >= 0, 'verifyUserPayment refuses demo rows with the named code when demo purchases are NOT allowed (Mainnet)');
    assert(libJs.indexOf("SELECT id FROM listings WHERE id = ANY($1::uuid[]) AND is_demo LIMIT 1") >= 0, 'dbCreateOrderRecord checks the lines for demo rows');
    assert(libJs.indexOf("if (demoRow) throw new Error('demo_not_for_sale');") >= 0, 'dbCreateOrderRecord throws demo_not_for_sale before any write');
    assert(libJs.indexOf('if (lines.length && !demoPurchasesAllowed()) {') >= 0, 'PR #65: the order-create demo throw is gated on demoPurchasesAllowed');
    assert(libJs.indexOf('PR #59') >= 0, 'the PR #59 comment documents the demo guard');
  });

  await test('(a3) approve/complete/incomplete answer 409 demo_not_for_sale', async () => {
    assert(approveJs.indexOf("if (v.code === 'demo_not_for_sale') return lib.genericError(res, 409, 'demo_not_for_sale', reqId);") >= 0, 'approve.js maps demo to 409 (before the Pi approve call)');
    assert(completeJs.indexOf("if (_v2.code === 'demo_not_for_sale') {") >= 0, 'complete.js has the W1 demo branch');
    assert(completeJs.indexOf("if (v.code === 'demo_not_for_sale') return res.status(409).json({ error: 'demo_not_for_sale', requestId: reqId });") >= 0, 'complete.js main-path 409 carries no refundPending (no money moved yet)');
    assert(completeJs.indexOf('let _demoOut = false;') >= 0, 'complete.js has the _demoOut flag parallel to _soldOut');
    assert(completeJs.indexOf("if (e && e.message === 'demo_not_for_sale') _demoOut = true;") >= 0, 'complete.js maps the order-write throw to _demoOut');
    assert(completeJs.indexOf("(rec.reason === 'demo_not_for_sale') ? 'demo_not_for_sale' : 'listing_sold'") >= 0, 'complete.js replay-backfill carries the demo code');
    assert(incompleteJs.indexOf("if (v.code === 'demo_not_for_sale') return res.status(409).json({ error: 'demo_not_for_sale', requestId: reqId });") >= 0, 'incomplete.js main-path 409 carries no refundPending');
    assert(incompleteJs.indexOf('let _demoOut = false;') >= 0, 'incomplete.js has the _demoOut flag');
    assert(incompleteJs.indexOf("(rec.reason === 'demo_not_for_sale') ? 'demo_not_for_sale' : 'listing_sold'") >= 0, 'incomplete.js W1 refund carries the demo code');
  });

  await test('(a4) _release.js: demo refund path mirrors the sold path, labelled demo', async () => {
    assert(releaseJs.indexOf('async function refundForDemoListing(paymentId, buyerUid, order, amount, pay)') >= 0, 'refundForDemoListing is defined');
    assert(releaseJs.indexOf("async function refundShellOrder(paymentId, buyerUid, serverOrderId, amount, pay, reason)") >= 0, 'refundShellOrder takes the reason param');
    assert(releaseJs.indexOf("reason: 'demo_not_for_sale', status: 'pending', last_error: 'demo listing cannot be bought'") >= 0, 'the demo refund is ledgered with the demo reason');
    assert(releaseJs.indexOf("if (e && e.message === 'demo_not_for_sale') {") >= 0, 'recoverPaidWithoutOrder catches the demo throw');
    assert(releaseJs.indexOf("return refundForDemoListing(paymentId, buyerUid, order, amount, pay);") >= 0, 'recover refunds demo payments via the demo path');
    assert(releaseJs.indexOf("(led.reason === 'listing_sold' || led.reason === 'demo_not_for_sale')") >= 0, 'a pending demo refund resumes like a sold one');
  });

  await test('(a5) migration 012 exists, is idempotent, exempts ONLY demo rows', async () => {
    assert(fs.existsSync(MIGRATION_012), 'plan-b/migrations/012-demo-media-gate.sql exists');
    const sql = fs.readFileSync(MIGRATION_012, 'utf-8');
    assert(sql.indexOf('CREATE OR REPLACE FUNCTION check_listing_media_gate()') >= 0, 'the gate function is replaced');
    assert(sql.indexOf('IF v_demo THEN') >= 0 && sql.indexOf('RETURN NEW;') >= 0, 'demo rows return early');
    assert(sql.indexOf("IF v_status = 'active' AND (v_photo < 1 OR NOT v_video) THEN") >= 0, 'the real-row gate is unchanged');
    assert(sql.indexOf('DROP TRIGGER IF EXISTS trg_listings_media_gate ON listings;') >= 0, 'the trigger is re-created (idempotent)');
    assert(sql.indexOf('NEON') >= 0 && sql.indexOf('FIRST') >= 0, 'the header flags the Neon-first apply');
  });

  await test('(a6) migration 013 exists: 270 listings + 270 media rows, idempotent', async () => {
    assert(fs.existsSync(MIGRATION_013), 'plan-b/migrations/013-demo-products-seed.sql exists');
    const sql = fs.readFileSync(MIGRATION_013, 'utf-8');
    eq((sql.match(/INSERT INTO listings \(/g) || []).length, 270, '270 listing INSERTs');
    eq((sql.match(/INSERT INTO listing_media \(/g) || []).length, 270, '270 listing_media INSERTs');
    eq((sql.match(/ON CONFLICT \(id\) DO NOTHING/g) || []).length, 540, 'every INSERT is ON CONFLICT DO NOTHING');
    assert(sql.indexOf(OWNER59) >= 0, 'the seller is the owner uid');
    assert(sql.indexOf('NEON') >= 0 && sql.indexOf('FIRST') >= 0, 'the header flags the Neon-first apply');
    assert(sql.indexOf('raw GitHub URL') >= 0, 'the header documents the raw-URL apply route for the big file');
  });

  await test('(a7) seed data (from the file): 270 rows, 10/category, prices 2-20, display = round2(price x 1.02), valid photo keys', async () => {
    const sql = fs.readFileSync(MIGRATION_013, 'utf-8');
    const img = imgKeys();
    eq(img.length, 42, 'the IMG catalog has 42 keys');
    const listingRe = /INSERT INTO listings \([^)]*\) VALUES \('([0-9a-f-]{36})', '([0-9a-f-]{36})', '((?:[^']|'')*)', '((?:[^']|'')*)', 'None', '([A-Za-z0-9_-]+)', 'new', 'excellent', '((?:[^']|'')*)', ([0-9.]+), ([0-9.]+), 'Egypt', 'Cairo', 'testnet', 'active', 'approved', '([0-9a-f-]{36})', now\(\), TRUE, FALSE, 1, FALSE, FALSE, 0, /g;
    const mediaRe = /INSERT INTO listing_media \([^)]*\) VALUES \('([0-9a-f-]{36})', '([0-9a-f-]{36})', 'photo', 'assets\/demo\/([a-z0-9]+)\.jpg', '([0-9a-f-]{36})', /g;
    const rows = [...sql.matchAll(listingRe)];
    const media = [...sql.matchAll(mediaRe)];
    eq(rows.length, 270, '270 listing rows parse');
    eq(media.length, 270, '270 media rows parse');
    const byCat = {};
    const ids = new Set();
    const mediaByListing = {};
    for (const m of media) { mediaByListing[m[2]] = m[3]; }
    for (const r of rows) {
      const [, id, seller, title, desc, cat, brand, price, display] = r;
      assert(!ids.has(id), 'listing id is unique: ' + id);
      ids.add(id);
      eq(seller, OWNER59, 'seller is the owner for ' + title);
      byCat[cat] = (byCat[cat] || 0) + 1;
      const p = Number(price), d = Number(display);
      ok(p >= 2 && p <= 20, 'price 2-20 for ' + title + ' (got ' + p + ')');
      eq(d, round2(p * 1.02), 'display = round2(price x 1.02) for ' + title);
      assert(title && title.length > 3, 'title is present for ' + cat);
      assert(desc && desc.length > 10, 'description is present for ' + title);
      assert(brand && brand.length > 0, 'brand is present for ' + title);
      const photo = mediaByListing[id];
      assert(photo, 'one media row per listing: ' + title);
      assert(img.indexOf(photo) >= 0, 'photo key is a real IMG key: ' + photo + ' for ' + title);
    }
    eq(Object.keys(byCat).length, 27, '27 categories');
    for (const [cat, n] of Object.entries(byCat)) eq(n, 10, 'exactly 10 in ' + cat);
  });

  await test('(a8) client: server demo flag, catLeaves fix, badge key, pay error mapping', async () => {
    assert(html.indexOf('demo: !!r.isDemo, sold:') >= 0, 'serverListingFromRow maps demo from r.isDemo');
    assert(html.indexOf('if(r.isDemo) local.demo=true;') >= 0, 'mergeServerListings adopts the server demo flag');
    assert(html.indexOf('return [cat].concat(MAIN_CATS[i].subs);') >= 0, 'catLeaves returns [key, ...subs] for a main key');
    assert(html.indexOf('esc(t("xDemoProduct"))') >= 0, 'the badge pill uses xDemoProduct');
    assert(html.indexOf('if(err && err.data && err.data.error==="demo_not_for_sale") return t("zDemoNotForSale");') >= 0, 'payErrorText maps demo_not_for_sale to the plain message');
    assert(html.indexOf('xDemoProduct:"Demo product"') >= 0, 'xDemoProduct en is authored');
    assert(html.indexOf('xDemoProduct:"عرض تجريبي"') >= 0, 'xDemoProduct ar is authored');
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
  process.env.PRICE_SIGN_SECRET = 'test-price-sign-secret-59';
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));
  process.env.AI_API_KEY = process.env.AI_API_KEY || 'test-ai-key-59';
  process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret-59';
  // PR #73 (V8-P3): APP_NETWORK is required — no silent testnet default.
  // Pin it explicitly; withNetwork() flips it and restores it.
  process.env.APP_NETWORK = 'testnet';

  // The suite applies migrations 012 + 013 itself (idempotent).
  // 012 FIRST, before cleanAll: deleting a demo row's media row
  // syncs listings.photo_count (trg_listing_media_sync), which fires
  // the DEFERRED media gate at commit — under the ORIGINAL gate that
  // raise aborts the cleanup, so the gate must already be relaxed.
  // cleanAll next (a crashed earlier run may have left pr59 rows
  // behind), then 013 re-seeds.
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
  process.env.ADMIN_PI_UIDS = OWNER59;
  const lib = require(path.join(SITE, 'api', 'payments', '_lib.js'));
  const releaseDb = require(path.join(SITE, 'api', 'payments', '_release.js'));
  const listingsHandler = require(path.join(SITE, 'api', 'listings.js'));
  const approveHandler = require(path.join(SITE, 'api', 'payments', 'approve.js'));
  const completeHandler = require(path.join(SITE, 'api', 'payments', 'complete.js'));
  const incompleteHandler = require(path.join(SITE, 'api', 'payments', 'incomplete.js'));
  const origPiGetPayment = lib.piGetPayment;
  const origPiGetMe = lib.piGetMe;
  const origVerifyUserPayment = lib.verifyUserPayment;
  const origStoreCompletedRecord = lib.storeCompletedRecord;
  const TOKENS = {
    'token-buyer59': { uid: BUYER59, username: 'buyer59' },
    'token-seller59': { uid: SELLER59, username: 'seller59' },
    'token-owner59': { uid: OWNER59, username: 'motasemhamed' },
  };
  lib.piGetMe = async (token) => TOKENS[token] || null;

  const NOW = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const payid = (n) => 'pay-pr59-' + n;
  const oid = (n) => 'c59d1000-0000-4000-8000-' + String(n).padStart(12, '0');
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
  const one = (id) => call(listingsHandler, { method: 'GET', query: { id } });
  const mine = (token) => call(listingsHandler, { method: 'GET', query: { mine: '1' }, token });
  async function seedUsers() {
    await pool.query(
      'INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER59, 'buyer59', 'Buyer 59', false, SELLER59, 'seller59', 'Seller 59', true]);
  }
  async function seedReal() {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        "INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, grade, brand, price_pi, display_price_pi, country, city, network, status, review_status, reviewed_by_uid, reviewed_at, is_demo, legacy_stub, photo_count, has_video, has_diagnostic, view_count, created_at, updated_at) VALUES ($1,$2,'PR59 Real LED Lamp','A real LED desk lamp, tested and working.','None','electronics','new','excellent','Generic',100,102,'Egypt','Cairo','testnet','active','approved',$3,now(),FALSE,FALSE,1,TRUE,FALSE,0,now(),now()) ON CONFLICT (id) DO NOTHING",
        [REAL59, SELLER59, SELLER59]);
      await pool.query(
        "INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'photo','assets/demo/phone.jpg',$2) ON CONFLICT DO NOTHING",
        [REAL59, SELLER59]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function demoRow() {
    const r = await pool.query("SELECT id, title, price_pi, display_price_pi FROM listings WHERE is_demo AND seller_uid = $1 ORDER BY created_at DESC LIMIT 1", [OWNER59]);
    return r.rows[0];
  }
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
  function approvedDto(pid, buyerUid, amount) {
    return {
      identifier: pid, amount, user_uid: buyerUid, memo: '', direction: 'user_to_app', network: 'testnet',
      transaction: { txid: 'tx-' + pid },
      status: { developer_approved: true, transaction_verified: false, developer_completed: false, cancelled: false },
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
  async function payoutsForPayment(pid) {
    const r = await pool.query("SELECT p.* FROM payouts p JOIN orders o ON o.id = p.order_id WHERE o.pi_payment_id = $1 ORDER BY p.created_at ASC", [pid]);
    return r.rows;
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
    lib.storeCompletedRecord = origStoreCompletedRecord;
  }
  function demoOrder(demo, sig) {
    return { listingId: demo.id, sellerUid: OWNER59, displayPrice: Number(demo.display_price_pi), shipping: 0.6, priceSig: sig || null };
  }
  // PR #65: the demo refusal is Mainnet-only now. _db.network() reads
  // APP_NETWORK on every call, so flipping the env flips the gate.
  // The (b4)/(b5)/(b6) refusal tests run under mainnet; everything
  // else in this suite runs under the explicit testnet pin (PR #73).
  async function withNetwork(net, fn) {
    const prev = process.env.APP_NETWORK;
    process.env.APP_NETWORK = net;
    try { return await fn(); } finally {
      if (prev === undefined) delete process.env.APP_NETWORK;
      else process.env.APP_NETWORK = prev;
    }
  }
  async function cleanAll() {
    // Deleting a row's media syncs listings.photo_count/has_video
    // (trg_listing_media_sync), which fires the DEFERRED media gate
    // at commit — deleting the REAL fixture's only photo would raise
    // missing_listing_media even under the 012 gate (it is not a demo
    // row). Cleanup is not a gate test (b11 proves the gate), so the
    // gate trigger is disabled for the deletes and re-enabled after.
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      const made = await pool.query("SELECT id FROM orders WHERE pi_payment_id LIKE $1", ['pay-pr59-%']);
      const allIds = made.rows.map((r) => r.id);
      if (allIds.length) {
        await pool.query('DELETE FROM payouts WHERE order_id = ANY($1)', [allIds]);
        await pool.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [allIds]);
        await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [allIds]);
        await pool.query('DELETE FROM disputes WHERE order_id = ANY($1)', [allIds]);
        await pool.query('DELETE FROM order_items WHERE order_id = ANY($1)', [allIds]);
        await pool.query('DELETE FROM orders WHERE id = ANY($1)', [allIds]);
      }
      await pool.query('DELETE FROM paid_without_order WHERE pi_payment_id LIKE $1', ['pay-pr59-%']);
      await pool.query('DELETE FROM payments WHERE pi_payment_id LIKE $1', ['pay-pr59-%']);
      // The seed rows (owner demo rows) + their media rows.
      await pool.query('DELETE FROM listing_media WHERE listing_id IN (SELECT id FROM listings WHERE seller_uid = $1 AND is_demo)', [OWNER59]);
      await pool.query('DELETE FROM listings WHERE seller_uid = $1 AND is_demo', [OWNER59]);
      await pool.query('DELETE FROM listing_media WHERE listing_id = ANY($1)', [[REAL59, GATE59D, GATE59R]]);
      await pool.query('DELETE FROM listings WHERE id = ANY($1)', [[REAL59, GATE59D, GATE59R]]);
      await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER59, SELLER59]]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  try {
    await seedUsers();
    await seedReal();

    await test('(b1) feed: 270 demo rows, exactly 10 per category, real listing first', async () => {
      const r = await feed();
      eq(r.statusCode, 200, 'status is 200, got ' + r.statusCode + ' ' + JSON.stringify(r.body).slice(0, 300));
      const rows = r.body.listings;
      assert(Array.isArray(rows), 'listings is an array');
      // Count the owner's seed rows exactly (another suite could leave
      // its own demo row behind after a crash — those are not ours).
      const demo = rows.filter((x) => x.isDemo === true && x.sellerUid === OWNER59);
      eq(demo.length, 270, 'exactly 270 demo rows in the feed');
      assert(rows.filter((x) => x.isDemo === true).length >= 270, 'no demo row is missing from the feed');
      const byCat = {};
      for (const d of demo) byCat[d.category] = (byCat[d.category] || 0) + 1;
      eq(Object.keys(byCat).length, 27, '27 categories in the feed');
      for (const [cat, n] of Object.entries(byCat)) eq(n, 10, 'exactly 10 demo rows in ' + cat);
      const realIdx = rows.findIndex((x) => x.id === REAL59);
      assert(realIdx >= 0, 'the real listing is in the feed');
      eq(rows[realIdx].isDemo, false, 'the real listing carries isDemo false');
      const firstDemoIdx = rows.findIndex((x) => x.isDemo === true);
      assert(realIdx < firstDemoIdx, 'the real listing sorts before every demo row');
      assert(rows.every((x) => typeof x.priceSig === 'string' && x.priceSig.length > 0), 'every feed row carries a priceSig');
      const d0 = demo[0];
      assert(d0.photo, 'a demo row carries its first photo');
      assert(String(d0.photo).indexOf('assets/demo/') === 0, 'the demo photo is a demo file path, got ' + d0.photo);
    });

    await test('(b2) single read: a demo row opens (200 + isDemo + media), the real row too', async () => {
      const demo = await demoRow();
      assert(demo, 'a demo row exists in the DB');
      const r = await one(demo.id);
      eq(r.statusCode, 200, 'demo single read is 200, got ' + r.statusCode + ' ' + JSON.stringify(r.body).slice(0, 200));
      eq(r.body.listing.isDemo, true, 'the single read carries isDemo true');
      eq(r.body.listing.title, demo.title, 'the title matches');
      assert(Array.isArray(r.body.listing.media) && r.body.listing.media.length >= 1, 'the demo row carries its media');
      const rr = await one(REAL59);
      eq(rr.statusCode, 200, 'real single read is 200');
      eq(rr.body.listing.isDemo, false, 'the real row carries isDemo false');
    });

    await test('(b3) mine: the owner sees all 270 demo rows', async () => {
      const r = await mine('token-owner59');
      eq(r.statusCode, 200, 'status is 200, got ' + r.statusCode + ' ' + JSON.stringify(r.body).slice(0, 200));
      const rows = r.body.listings;
      const demo = rows.filter((x) => x.isDemo === true);
      eq(demo.length, 270, 'the owner sees 270 demo rows in mine');
      assert(rows.every((x) => x.sellerUid === OWNER59), 'mine returns only the owner rows');
    });

    await test('(b4) dbCreateOrderRecord for a demo listing throws demo_not_for_sale and creates NO order row', async () => {
      const demo = await demoRow();
      const order = { listingId: demo.id, sellerUid: OWNER59, displayPrice: Number(demo.display_price_pi), shipping: 0.6 };
      let threw = null;
      await withNetwork('mainnet', async () => {
        try {
          await lib.dbCreateOrderRecord(payid('b4'), BUYER59, order, round2(Number(demo.display_price_pi) + 0.6), oid(1));
        } catch (e) { threw = e; }
      });
      assert(threw, 'dbCreateOrderRecord throws for a demo listing');
      eq(threw && threw.message, 'demo_not_for_sale', 'the throw names demo_not_for_sale');
      eq(await orderByPayment(payid('b4')), null, 'no orders row was created');
    });

    await test('(b5) approve.js with the REAL verify: 409 demo_not_for_sale, no Pi approve call, no payment row', async () => {
      const demo = await demoRow();
      const fr = await feed();
      const feedRow = fr.body.listings.filter((x) => x.id === demo.id)[0];
      assert(feedRow && feedRow.priceSig, 'the feed signs the demo row');
      const amount = round2(Number(demo.display_price_pi) + 0.6);
      // The REAL verifyUserPayment reads the payment through the
      // module-local piGetPayment, which fetches Pi's API — stub the
      // fetch, not lib.piGetPayment (reassigning the export does not
      // change the internal binding).
      const dto = {
        identifier: payid('b5'), amount, user_uid: BUYER59, memo: '', direction: 'user_to_app', network: 'testnet',
        transaction: {},
        status: { developer_approved: false, transaction_verified: false, developer_completed: false, cancelled: false },
      };
      lib.piGetMe = async () => ({ uid: BUYER59, username: 'buyer59' });
      let approveCalls = 0;
      const savedFetch = global.fetch;
      global.fetch = async (url) => {
        if (String(url).indexOf('/approve') !== -1) approveCalls++;
        return { ok: true, json: async () => dto, text: async () => JSON.stringify(dto) };
      };
      try {
        // PR #65: the refusal is Mainnet-only — run the approve under mainnet.
        const req = fakeReq({ method: 'POST', token: 'token-buyer59', body: { paymentId: payid('b5'), order: demoOrder(demo, feedRow.priceSig) } });
        const res = fakeRes();
        await withNetwork('mainnet', async () => { await approveHandler(req, res); });
        eq(res.statusCode, 409, 'status is 409, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
        eq(res.body && res.body.error, 'demo_not_for_sale', 'error is demo_not_for_sale');
        eq(approveCalls, 0, 'no Pi approve call was made');
        eq(await paymentRow(payid('b5')), null, 'no payments row was stored');
      } finally {
        global.fetch = savedFetch;
        restorePiStubs();
      }
    });

    await test('(b6) complete on a demo listing (verify stubbed ok): 409 demo_not_for_sale + refundPending + ledger, NO order, listing stays active', async () => {
      const demo = await demoRow();
      const amount = round2(Number(demo.display_price_pi) + 0.6);
      const order = demoOrder(demo, 'stub-sig-not-checked');
      await seedPayment(payid('b6'), BUYER59, order, amount, 'approved');
      lib.piGetMe = async () => ({ uid: BUYER59, username: 'buyer59' });
      lib.verifyUserPayment = async () => ({ ok: true, payment: completedDto(payid('b6'), BUYER59, amount) });
      lib.piGetPayment = async () => completedDto(payid('b6'), BUYER59, amount);
      const savedFetch = global.fetch;
      global.fetch = async () => ({ ok: true, json: async () => ({}), text: async () => ('') });
      try {
        // PR #65: the refusal is Mainnet-only — run the complete under mainnet.
        const req = fakeReq({ method: 'POST', token: 'token-buyer59', body: { paymentId: payid('b6'), txid: 'tx-' + payid('b6'), order } });
        const res = fakeRes();
        await withNetwork('mainnet', async () => { await completeHandler(req, res); });
        eq(res.statusCode, 409, 'status is 409, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
        eq(res.body && res.body.error, 'demo_not_for_sale', 'error is demo_not_for_sale');
        eq(res.body && res.body.refundPending, true, 'refundPending is true (money moved at Pi)');
        eq(await orderByPayment(payid('b6')), null, 'no order row for the demo payment');
        const led = await ledgerRow(payid('b6'));
        assert(led, 'ledger row exists');
        eq(led.reason, 'demo_not_for_sale', 'ledger reason is demo_not_for_sale');
        eq(led.status, 'pending', 'ledger status is pending');
        const pay = await paymentRow(payid('b6'));
        eq(pay.status, 'completed', 'the payment IS completed at Pi (money in escrow)');
        eq(await listingStatus(demo.id), 'active', 'the demo listing stays active (never sold)');
      } finally {
        global.fetch = savedFetch;
        restorePiStubs();
      }
    });

    await test('(b7) recover refunds the demo payment: shell cancelled, refund payout completed, ledger refunded', async () => {
      const demo = await demoRow();
      const amount = round2(Number(demo.display_price_pi) + 0.6);
      const stubPay = async () => ({ paymentId: 'stub-refund-b7', txid: 'stub-refund-tx-b7' });
      // PR #65: the demo refund is Mainnet-only — on Testnet the demo
      // purchase succeeds, so recover finds the escrow order instead
      // of refunding. Run the recover under mainnet.
      const out = await withNetwork('mainnet', async () =>
        releaseDb.recoverPaidWithoutOrder({ paymentId: payid('b6'), buyerUid: BUYER59, apiKey: 'test-dummy-pi-key', pay: stubPay }));
      eq(out.recovered, 'refunded', 'recovered=refunded, got ' + JSON.stringify(out));
      eq(out.reason, 'demo_not_for_sale', 'the refund carries the demo reason');
      assert(out.serverOrderId, 'refund shell has a server order id');
      const shell = await orderByPayment(payid('b6'));
      assert(shell, 'shell orders row exists');
      eq(shell.status, 'cancelled', 'shell order is cancelled');
      eq(shell.is_refund_shell, true, 'shell is flagged is_refund_shell');
      eq((await itemsForOrder(shell.id)).length, 0, 'shell has NO order_items');
      const pays = await payoutsForPayment(payid('b6'));
      eq(pays.length, 1, 'exactly one refund payout');
      eq(pays[0].kind, 'refund', 'payout kind is refund');
      eq(pays[0].status, 'completed', 'refund payout completed');
      eq(Number(pays[0].amount_pi), amount, 'refund is the whole paid amount');
      eq(pays[0].recipient_uid, BUYER59, 'refund goes to the buyer');
      const led = await ledgerRow(payid('b6'));
      eq(led.status, 'refunded', 'ledger says refunded');
      eq(led.reason, 'demo_not_for_sale', 'ledger keeps the demo reason');
      eq(await listingStatus(demo.id), 'active', 'the demo listing stays active after the refund');
    });

    await test('(b8) complete main-path verify refusal: 409 demo_not_for_sale WITHOUT refundPending', async () => {
      const demo = await demoRow();
      const amount = round2(Number(demo.display_price_pi) + 0.6);
      const order = demoOrder(demo, 'stub-sig-not-checked');
      await seedPayment(payid('b8'), BUYER59, order, amount, 'approved');
      lib.piGetMe = async () => ({ uid: BUYER59, username: 'buyer59' });
      lib.verifyUserPayment = async () => ({ ok: false, code: 'demo_not_for_sale' });
      lib.piGetPayment = async () => completedDto(payid('b8'), BUYER59, amount);
      try {
        const req = fakeReq({ method: 'POST', token: 'token-buyer59', body: { paymentId: payid('b8'), txid: 'tx-' + payid('b8'), order } });
        const res = fakeRes();
        await completeHandler(req, res);
        eq(res.statusCode, 409, 'status is 409, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
        eq(res.body && res.body.error, 'demo_not_for_sale', 'error is demo_not_for_sale');
        eq(res.body && res.body.refundPending, undefined, 'no refundPending — no money moved yet');
        eq(await orderByPayment(payid('b8')), null, 'no order row');
      } finally {
        restorePiStubs();
      }
    });

    await test('(b9) complete W1 heal for a demo listing: 409 demo_not_for_sale + refundPending + ledger', async () => {
      const demo = await demoRow();
      const amount = round2(Number(demo.display_price_pi) + 0.6);
      const order = demoOrder(demo, 'stub-sig-not-checked');
      await seedPayment(payid('b9'), BUYER59, order, amount, 'approved');
      lib.piGetMe = async () => ({ uid: BUYER59, username: 'buyer59' });
      lib.verifyUserPayment = async (apiKey, me, paymentId, opts) => {
        if (opts && opts.requireNotCompleted) return { ok: false, code: 'payment_already_completed' };
        return { ok: false, code: 'demo_not_for_sale' };
      };
      lib.piGetPayment = async () => completedDto(payid('b9'), BUYER59, amount);
      try {
        const req = fakeReq({ method: 'POST', token: 'token-buyer59', body: { paymentId: payid('b9'), txid: 'tx-' + payid('b9'), order } });
        const res = fakeRes();
        await completeHandler(req, res);
        eq(res.statusCode, 409, 'status is 409, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
        eq(res.body && res.body.error, 'demo_not_for_sale', 'error is demo_not_for_sale');
        eq(res.body && res.body.refundPending, true, 'refundPending is true (money moved at Pi)');
        const led = await ledgerRow(payid('b9'));
        assert(led, 'ledger row exists');
        eq(led.reason, 'demo_not_for_sale', 'ledger reason is demo_not_for_sale');
        eq(await orderByPayment(payid('b9')), null, 'no order row');
      } finally {
        restorePiStubs();
      }
    });

    await test('(b10) incomplete.js verify refusal: 409 demo_not_for_sale WITHOUT refundPending', async () => {
      const demo = await demoRow();
      const amount = round2(Number(demo.display_price_pi) + 0.6);
      const order = demoOrder(demo, 'stub-sig-not-checked');
      await seedPayment(payid('b10'), BUYER59, order, amount, 'approved');
      lib.piGetMe = async () => ({ uid: BUYER59, username: 'buyer59' });
      lib.verifyUserPayment = async () => ({ ok: false, code: 'demo_not_for_sale' });
      lib.piGetPayment = async () => approvedDto(payid('b10'), BUYER59, amount);
      try {
        const req = fakeReq({ method: 'POST', token: 'token-buyer59', body: { identifier: payid('b10'), txid: 'tx-' + payid('b10') } });
        const res = fakeRes();
        await incompleteHandler(req, res);
        eq(res.statusCode, 409, 'status is 409, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
        eq(res.body && res.body.error, 'demo_not_for_sale', 'error is demo_not_for_sale');
        eq(res.body && res.body.refundPending, undefined, 'no refundPending — no money moved yet');
        eq(await orderByPayment(payid('b10')), null, 'no order row');
      } finally {
        restorePiStubs();
      }
    });

    await test('(b11) the gate still rejects a REAL active listing without photo/video, but a demo row without video commits', async () => {
      // Real row: must fail at COMMIT with missing_listing_media.
      const client = await pool.connect();
      let threw = null;
      try {
        await client.query('BEGIN');
        await client.query(
          "INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network, status, is_demo, photo_count, has_video) VALUES ($1,$2,'PR59 Gate Real',100,102,'testnet','active',FALSE,0,FALSE)",
          [GATE59R, SELLER59]);
        await client.query('COMMIT');
      } catch (e) { threw = e; try { await client.query('ROLLBACK'); } catch (_) {} }
      finally { client.release(); }
      assert(threw, 'a real active listing without media must be rejected');
      assert(String((threw && threw.message) || '').indexOf('missing_listing_media') !== -1, 'the error names missing_listing_media, got: ' + String((threw && threw.message) || ''));
      eq(await listingStatus(GATE59R), null, 'the real row was rolled back');
      // Demo row: one photo, no video — commits under migration 012.
      await pool.query(
        "INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network, status, is_demo, photo_count, has_video) VALUES ($1,$2,'PR59 Gate Demo',8,8.16,'testnet','active',TRUE,1,FALSE) ON CONFLICT (id) DO NOTHING",
        [GATE59D, OWNER59]);
      eq(await listingStatus(GATE59D), 'active', 'the demo row without video commits');
      // Clean up the gate-test row: it is a fixture, not seed data —
      // leaving it would pollute the (b12) seed counts.
      await pool.query('DELETE FROM listings WHERE id = $1', [GATE59D]);
    });

    await test('(b12) seed data (from the DB): 270 rows, 10/category, prices 2-20, display = round2(price x 1.02), valid photo keys', async () => {
      const img = imgKeys();
      const r = await pool.query('SELECT l.*, (SELECT m.storage_ref FROM listing_media m WHERE m.listing_id = l.id AND m.kind = $1 ORDER BY m.created_at ASC LIMIT 1) AS photo FROM listings l WHERE l.seller_uid = $2 AND l.is_demo ORDER BY l.category, l.created_at', ['photo', OWNER59]);
      eq(r.rows.length, 270, '270 demo rows in the DB');
      const byCat = {};
      for (const row of r.rows) {
        byCat[row.category] = (byCat[row.category] || 0) + 1;
        const p = Number(row.price_pi), d = Number(row.display_price_pi);
        ok(p >= 2 && p <= 20, 'price 2-20 for ' + row.title + ' (got ' + p + ')');
        eq(d, round2(p * 1.02), 'display = round2(price x 1.02) for ' + row.title);
        eq(row.condition, 'new', 'condition is new for ' + row.title);
        eq(row.status, 'active', 'status is active for ' + row.title);
        eq(row.review_status, 'approved', 'review approved for ' + row.title);
        eq(row.network, 'testnet', 'network testnet for ' + row.title);
        eq(row.country, 'Egypt', 'country Egypt for ' + row.title);
        eq(row.city, 'Cairo', 'city Cairo for ' + row.title);
        eq(row.has_video, false, 'demo rows have no video: ' + row.title);
        eq(Number(row.photo_count), 1, 'demo rows have photo_count 1: ' + row.title);
        assert(row.photo && String(row.photo).indexOf('assets/demo/') === 0, 'photo is a demo file path for ' + row.title);
        const key = String(row.photo).replace('assets/demo/', '').replace('.jpg', '');
        assert(img.indexOf(key) >= 0, 'photo key is a real IMG key: ' + key);
      }
      eq(Object.keys(byCat).length, 27, '27 categories in the DB');
      for (const [cat, n] of Object.entries(byCat)) eq(n, 10, 'exactly 10 in ' + cat);
      const mc = await pool.query('SELECT count(*)::int AS n FROM listing_media WHERE listing_id IN (SELECT id FROM listings WHERE seller_uid = $1 AND is_demo)', [OWNER59]);
      eq(mc.rows[0].n, 270, '270 media rows for the seed');
    });
  } catch (e) {
    console.log('API section error: ' + String((e && e.message) || e));
    failed++;
    failures.push('API section crashed: ' + String((e && e.message) || e));
  } finally {
    try { await cleanAll(); } catch (_) {}
    try { await pool.query(GATE_ORIGINAL); } catch (_) {}
    try { await pool.end(); } catch (_) {}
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
  const fake = { calls: [] };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    fake.calls.push({ method, path: u.pathname + u.search });
    const okResp = (obj) => Promise.resolve({
      ok: true, status: 200,
      json: async () => obj, text: async () => JSON.stringify(obj),
    });
    return okResp({ ok: true, orders: [], listings: [] });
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
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 10; i++) await tick(20); };
  // Signed in as a BUYER (not the owner): the demo guard in addToCart
  // must fire, not the own-listing guard.
  w.profile = { name: 'Buyer 59', piUsername: 'buyer59', piUid: BUYER59, role: 'buyer', authMethod: 'pi', interests: [] };
  w.piAuth = { uid: BUYER59, username: 'buyer59', sdk: true, savedAt: Date.now() };
  w.piAccessToken = 'token-buyer59';
  w.lang = 'en';

  await test('(c1) merged i18n is 937 keys/language with xDemoProduct everywhere', async () => {
    const STRINGS = w.STRINGS;
    const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
    const counts = {};
    let allOk = true;
    for (const lang of LANGS) {
      const keys = Object.keys(STRINGS[lang] || {});
      counts[lang] = keys.length;
      if (!('xDemoProduct' in STRINGS[lang]) || !STRINGS[lang].xDemoProduct) { allOk = false; console.log('  missing/empty xDemoProduct in ' + lang); }
      if (lang !== 'en' && STRINGS[lang].xDemoProduct === STRINGS.en.xDemoProduct) { allOk = false; console.log('  untranslated xDemoProduct in ' + lang); }
    }
    const uniq = [...new Set(Object.values(counts))];
    eq(uniq.length, 1, 'all languages have the same key count (got ' + JSON.stringify(counts) + ')');
    eq(uniq[0], 937, 'merged count is 937 (924 + 1 PR #61 key + 5 PR #64 verification keys + 7 later keys (2 PR #66 + 4 midpoint + 1 xNoReviews audit))');
    eq(STRINGS.en.xDemoProduct, 'Demo product', 'en xDemoProduct is authored');
    eq(STRINGS.ar.xDemoProduct, 'عرض تجريبي', 'ar xDemoProduct is authored');
  });

  await test('(c2) catLeaves: a main key returns itself + its leaves; a leaf returns itself', async () => {
    eq(JSON.stringify(w.catLeaves('electronics_main')), JSON.stringify(['electronics_main', 'electronics', 'computers', 'phones', 'tvs', 'office']), 'electronics_main returns itself + 5 leaves');
    eq(JSON.stringify(w.catLeaves('home_main')), JSON.stringify(['home_main', 'home', 'furniture', 'kitchen', 'supermarket']), 'home_main returns itself + 4 leaves');
    eq(JSON.stringify(w.catLeaves('auto_main')), JSON.stringify(['auto_main', 'car']), 'auto_main returns itself + car');
    eq(JSON.stringify(w.catLeaves('electronics')), JSON.stringify(['electronics']), 'a leaf returns only itself');
    eq(JSON.stringify(w.catLeaves('car')), JSON.stringify(['car']), 'car returns only itself');
  });

  await test('(c3) serverListingFromRow maps the demo flag; mergeServerListings adopts it', async () => {
    const demo = w.serverListingFromRow({ uuid: 'demo-uuid-1', id: 'demo-uuid-1', title: 'Demo', category: 'electronics', pricePi: 8, displayPricePi: 8.16, status: 'active', isDemo: true });
    eq(demo.demo, true, 'a server demo row maps to demo:true');
    const real = w.serverListingFromRow({ uuid: 'real-uuid-1', id: 'real-uuid-1', title: 'Real', category: 'electronics', pricePi: 100, displayPricePi: 102, status: 'active', isDemo: false });
    eq(real.demo, false, 'a server real row maps to demo:false');
    const noFlag = w.serverListingFromRow({ uuid: 'old-uuid-1', id: 'old-uuid-1', title: 'Old', category: 'electronics', pricePi: 100, displayPricePi: 102, status: 'active' });
    eq(noFlag.demo, false, 'a row without the flag maps to demo:false (never demo by accident)');
    // A synced local listing adopts the server demo flag.
    w.listings.push({ id: 999001, uuid: 'demo-uuid-1', demo: false, _synced: true, title: 'Demo', category: 'electronics', pricePi: 8, displayPricePi: 8.16, status: 'active' });
    w.mergeServerListings([{ uuid: 'demo-uuid-1', id: 'demo-uuid-1', title: 'Demo', category: 'electronics', pricePi: 8, displayPricePi: 8.16, status: 'active', isDemo: true, reviewStatus: 'approved' }]);
    const local = w.listings.filter((l) => l.uuid === 'demo-uuid-1')[0];
    eq(local.demo, true, 'the synced local row adopts demo:true from the server');
  });

  await test('(c4) the home grid renders the «عرض تجريبي» badge on a demo card', async () => {
    w.view = { name: 'home' };
    w.renderView();
    await flush();
    const body = dom.window.document.body.textContent;
    assert(body.indexOf('Demo product') >= 0, 'the home grid shows the Demo product badge');
  });

  await test('(c5) addToCart refuses a demo listing on Mainnet (toast + nothing in the cart); Testnet ADDS it; a real listing adds on both', async () => {
    const demo = { id: 999002, uuid: 'demo-uuid-2', demo: true, title: 'Demo', category: 'electronics', pricePi: 8, displayPricePi: 8.16, status: 'active', sellerUid: OWNER59, priceSellerUid: OWNER59 };
    const real = { id: 999003, uuid: 'real-uuid-2', demo: false, title: 'Real', category: 'electronics', pricePi: 100, displayPricePi: 102, status: 'active', sellerUid: SELLER59, priceSellerUid: SELLER59, hasVideo: true, photoCount: 1 };
    w.listings.push(demo, real);
    // PR #65: the demo lock is Mainnet-only — this jsdom boots on the
    // Testnet host (PI_SANDBOX true), so flip the flag for the refusal.
    w.PI_SANDBOX = false;
    eq(w.demoBuyAllowed(), false, 'Mainnet: demoBuyAllowed() is false');
    w.addToCart(999002);
    eq(w.cartItems[999002], undefined, 'Mainnet: the demo listing is NOT in the cart');
    eq(dom.window.document.getElementById('toast').textContent, w.t('zDemoNotForSale'), 'Mainnet: the toast says the demo is not for sale');
    w.PI_SANDBOX = true;
    eq(w.demoBuyAllowed(), true, 'Testnet: demoBuyAllowed() is true');
    w.addToCart(999002);
    eq(w.cartItems[999002], 1, 'Testnet: the demo listing IS in the cart');
    w.addToCart(999003);
    eq(w.cartItems[999003], 1, 'the real listing IS in the cart');
  });

  await test('(c6) payErrorText maps demo_not_for_sale to the plain message', async () => {
    eq(w.payErrorText({ data: { error: 'demo_not_for_sale' } }), w.t('zDemoNotForSale'), 'demo_not_for_sale -> zDemoNotForSale');
    eq(w.payErrorText({ message: 'DEMO_LISTING' }), w.t('zDemoNotForSale'), 'the local DEMO_LISTING guard still maps the same way');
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
  console.log('PR59 runner crashed: ' + String((e && e.message) || e));
  console.log((e && e.stack) || '(no stack)');
  process.exit(1);
});
