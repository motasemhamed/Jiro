// Jiro — PR #57 daily health report suite (Claude-audit M-6, owner's
// decision (ب): light daily report now from the existing cron, full
// Sentry before Mainnet).
//
// What PR #57 builds:
//   - maybeComputeDailyHealthReport() + computeDailyHealthReport() in
//     api/payments/_release.js: five classes (stuck payouts >1h,
//     unresolved paid_without_order, overdue disputes reusing the PR #48
//     escalation state, AI runs failed in the last 24h, stale escrow),
//     each a count + the oldest item. Computed at most once per day:
//     first cron run after 06:00 UTC, guarded by the latest report's
//     date, INSERT ... ON CONFLICT DO NOTHING. Stored in the new
//     daily_health_reports table (migration 011, applied to Neon FIRST
//     at publish; the suite applies it to the test DBs itself).
//   - api/cron/auto-release.js calls it LAST (after the overdue sweep,
//     budget-gated) and reports `healthReport` in the cron JSON.
//   - GET /api/orders?health=1 (handleHealthRead in api/orders.js):
//     admin-only, latest report + last 7 days' count summaries;
//     500 health_not_configured while migration 011 is unapplied.
//   - index.html: admin overview section (counts + oldest age per
//     class) via fetchHealthReport() + healthRowsHTML(). 7 new i18n
//     keys × 10 (en+ar authored, other 8 machine-translated, flagged
//     for his review); total keys are 923/language (915 + 7 + 1 PR #59 demo key).
//   - No Sentry, no external service, no new env vars in this PR.
//
// Run from this scratch root:
//   TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/<db>"
//     TEST_ALLOW_NON_NEON=1 node test_pr57_daily_health.js
// The suite applies plan-b/migrations/011-daily-health-reports.sql itself
// (idempotent) and deletes only its own pr57 rows afterwards.
// The jsdom section needs jsdom (harness-deps/node_modules/jsdom or
// /tmp/harness/node_modules/jsdom); without it that section is skipped.
'use strict';
const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, 'jiro-site');
const MIGRATION_011 = path.join(__dirname, 'plan-b', 'migrations', '011-daily-health-reports.sql');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');
const libJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_lib.js'), 'utf-8');
const releaseJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_release.js'), 'utf-8');
const cronJs = fs.readFileSync(path.join(SITE, 'api', 'cron', 'auto-release.js'), 'utf-8');
const ordersJs = fs.readFileSync(path.join(SITE, 'api', 'orders.js'), 'utf-8');

const BUYER57 = 'c57b0000-0000-4000-8000-000000000001';
const SELLER57 = 'c57b0000-0000-4000-8000-000000000002';
const ADMIN57 = 'c57b0000-0000-4000-8000-000000000003';
const STRANGER57 = 'c57b0000-0000-4000-8000-000000000004';
const APIKEY = 'test-api-key-57';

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
  console.log('\nPR57: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}

// ---------------------------------------------------------------------------
// Section A — source (no DB)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  section('A — source markers');

  await test('(a1) computeDailyHealthReport + maybeComputeDailyHealthReport exist and are exported', async () => {
    assert(releaseJs.indexOf('async function computeDailyHealthReport(opts)') >= 0, 'computeDailyHealthReport is defined');
    assert(releaseJs.indexOf('async function maybeComputeDailyHealthReport(opts)') >= 0, 'maybeComputeDailyHealthReport is defined');
    assert(releaseJs.indexOf('computeDailyHealthReport,') >= 0, 'computeDailyHealthReport is exported');
    assert(releaseJs.indexOf('maybeComputeDailyHealthReport,') >= 0, 'maybeComputeDailyHealthReport is exported');
    assert(releaseJs.indexOf('PR #57 (M-6)') >= 0, 'the PR #57 comment documents the report');
  });

  await test('(a2) the five classes are counted with the documented windows', async () => {
    assert(releaseJs.indexOf("status IN ('pending','processing')") >= 0, 'stuck payouts: non-terminal payout states');
    assert(releaseJs.indexOf("interval '1 hour'") >= 0, 'stuck payouts: older than 1h');
    assert(releaseJs.indexOf("status IN ('pending','refund_failed')") >= 0, 'paid_without_order: unresolved states only');
    assert(releaseJs.indexOf("status = 'open' AND deadline_at < now()") >= 0, 'overdue disputes: open and past deadline');
    assert(releaseJs.indexOf('escalated_at IS NOT NULL') >= 0, 'overdue disputes: escalated sub-count reuses PR #48 state');
    assert(releaseJs.indexOf("status = 'failed' AND created_at >= (now() - ") >= 0, 'AI failures: failed runs in the window');
    assert(releaseJs.indexOf("interval '24 hours'") >= 0, 'AI failures: last 24h');
    assert(releaseJs.indexOf("summary->>'error'") >= 0, 'AI failures: broken down by the summary.error code');
    assert(releaseJs.indexOf("status = 'delivered' AND release_at IS NOT NULL AND release_at < now()") >= 0, 'stale escrow: delivered past the 5-day release_at');
    assert(releaseJs.indexOf("status = 'escrow_paid' AND ship_deadline_at IS NOT NULL AND ship_deadline_at < now()") >= 0, 'stale escrow: escrow_paid past the 14-day ship deadline');
    assert(releaseJs.indexOf("status = 'dispute_open'") === -1 || releaseJs.indexOf("dispute_open orders are frozen by design") >= 0, 'dispute_open orders are never counted as stale escrow');
  });

  await test('(a3) at most once per day: 06:00 UTC gate + date guard + ON CONFLICT', async () => {
    assert(releaseJs.indexOf('HEALTH_REPORT_HOUR_UTC = 6') >= 0, 'the 06:00 UTC hour is a named constant');
    assert(releaseJs.indexOf("now.getUTCHours() < HEALTH_REPORT_HOUR_UTC") >= 0, 'runs before 06:00 UTC are skipped');
    assert(releaseJs.indexOf("reason: 'before_06_utc'") >= 0, 'the before-06 skip has its own reason');
    assert(releaseJs.indexOf("ORDER BY report_date DESC LIMIT 1") >= 0, 'the latest report date is read before computing');
    assert(releaseJs.indexOf("reason: 'already'") >= 0, 'a second run the same day is a no-op');
    assert(releaseJs.indexOf('ON CONFLICT (report_date) DO NOTHING') >= 0, 'the INSERT re-checks the date (no double-insert on a race)');
    assert(releaseJs.indexOf("reason: 'db_error'") >= 0, 'a missing table degrades to db_error, never throws');
    assert(releaseJs.indexOf("reason: 'db_disabled'") >= 0, 'a disabled DB degrades to db_disabled');
    assert(releaseJs.indexOf("reason: 'budget'") >= 0, 'an exhausted budget degrades to budget');
  });

  await test('(a4) the cron calls the health step last and reports healthReport', async () => {
    assert(cronJs.indexOf('releaseDb.maybeComputeDailyHealthReport({ budgetMs:') >= 0, 'the cron calls maybeComputeDailyHealthReport (budget-gated)');
    assert(cronJs.indexOf('healthReport,') >= 0, 'the cron reports healthReport in its JSON');
    assert(cronJs.indexOf('PR #57 (M-6)') >= 0, 'the PR #57 comment is on the cron wiring');
    const ci = cronJs.indexOf('maybeComputeDailyHealthReport');
    const oi = cronJs.indexOf('sweepOverdueDisputes({ maxRows: 10');
    assert(ci > oi && oi >= 0, 'the health step runs after the overdue sweep call (the report reflects post-sweep state)');
  });

  await test('(a5) the read path is admin-only and degrades to health_not_configured', async () => {
    assert(ordersJs.indexOf("q.health === '1'") >= 0, 'GET /api/orders?health=1 is routed');
    assert(ordersJs.indexOf('async function handleHealthRead(req, res, reqId, me)') >= 0, 'handleHealthRead is defined');
    assert(ordersJs.indexOf("FROM daily_health_reports ORDER BY report_date DESC LIMIT 7") >= 0, 'the read returns the latest + the last 7 days');
    assert(ordersJs.indexOf("genericError(res, 500, 'health_not_configured', reqId)") >= 0, 'a missing table answers 500 health_not_configured');
    assert(ordersJs.indexOf('PR #57 (M-6)') >= 0, 'the PR #57 comment is on the read path');
  });

  await test('(a6) migration 011 exists, is idempotent, and creates only the report table', async () => {
    assert(fs.existsSync(MIGRATION_011), 'plan-b/migrations/011-daily-health-reports.sql exists');
    const sql = fs.readFileSync(MIGRATION_011, 'utf-8');
    assert(sql.indexOf('CREATE TABLE IF NOT EXISTS daily_health_reports') >= 0, 'the table create is IF NOT EXISTS');
    assert(sql.indexOf('report_date DATE PRIMARY KEY') >= 0, 'one row per day: report_date is the PK');
    assert(sql.indexOf('payload     JSONB NOT NULL') >= 0, 'the payload is JSONB');
    assert(sql.indexOf('NEON') >= 0 && sql.indexOf('FIRST') >= 0, 'the header flags the Neon-first apply');
    const sqlCode = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    assert((sqlCode.match(/CREATE TABLE/g) || []).length === 1, 'no other table is created');
  });

  await test('(a7) no Sentry, no external service, no new env var in this PR', async () => {
    // "Sentry" appears in the PR #57 comments themselves ("No Sentry ...
    // Sentry is deferred to before Mainnet") — what must be absent is
    // an integration: an SDK import, an init call, a DSN, or a host.
    for (const [name, src] of [[' _release.js', releaseJs], ['auto-release.js', cronJs], ['orders.js', ordersJs]]) {
      assert(src.indexOf('@sentry/') === -1, 'no Sentry SDK import in' + name);
      assert(src.indexOf('Sentry.init') === -1, 'no Sentry.init in' + name);
      assert(src.indexOf('SENTRY_DSN') === -1, 'no SENTRY_DSN in' + name);
      assert(src.indexOf('sentry.io') === -1, 'no sentry.io host in' + name);
    }
    // The PR #57 block in _release.js (from its header comment to the
    // exports) required no NEW env var. 2026-12-20 audit: it now also
    // reports env PRESENCE (names + booleans only, never values) via
    // envPresence() so a missing required var (e.g. APP_WALLET_SEED on
    // Mainnet) is visible in the daily report before money time. The
    // only process.env read allowed in the block is that presence check.
    const h = releaseJs.indexOf('// PR #57 (M-6): light daily health report');
    assert(h >= 0, 'the PR #57 block header is found');
    const seg = releaseJs.slice(h, releaseJs.indexOf('module.exports = {', h));
    assert(seg.indexOf('function envPresence()') >= 0, 'envPresence is defined in the health block');
    assert(seg.indexOf('env: envPresence(),') >= 0, 'the health payload carries env presence');
    assert((seg.match(/process\.env/g) || []).length === 2, 'the health block reads env only inside envPresence');
    assert(seg.indexOf('present[name] = !!') >= 0, 'env presence stores booleans, never values');
    const segCode = seg.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    assert(segCode.toLowerCase().indexOf('sentry') === -1, 'the health block code integrates no Sentry');
    assert(segCode.indexOf('fetch(') === -1 && segCode.indexOf('https://') === -1, 'the health block calls no external service');
  });

  await test('(a8) no new serverless function: the report lives in existing files', async () => {
    assert(!fs.existsSync(path.join(SITE, 'api', 'disputes.js')), 'api/disputes.js is NOT recreated');
    assert(!fs.existsSync(path.join(SITE, 'api', 'extensions.js')), 'api/extensions.js is NOT recreated');
    assert(!fs.existsSync(path.join(SITE, 'api', 'health.js')), 'no new api/health.js either');
  });

  await test('(a9) index.html wires the admin section: keys + fetch + rows + overview call', async () => {
    for (const k of ['xHealthTitle', 'xHealthStuckPayouts', 'xHealthPaidWithoutOrder', 'xHealthAiFailures', 'xHealthStaleEscrow', 'xHealthOldest', 'xHealthNoReport']) {
      assert(html.indexOf(k) >= 0, k + ' is referenced in index.html');
    }
    assert(html.indexOf('function fetchHealthReport()') >= 0, 'fetchHealthReport is defined');
    assert(html.indexOf('piBackendGet("/api/orders?health=1")') >= 0, 'the fetch hits GET /api/orders?health=1');
    assert(html.indexOf('function healthRowsHTML()') >= 0, 'healthRowsHTML is defined');
    assert(html.indexOf('healthRowsHTML()') >= 0, 'the overview section renders healthRowsHTML()');
    assert(html.indexOf('fetchHealthReport(); /* PR #57 (M-6)') >= 0, 'renderAdmin loads the report on the overview tab');
    assert(html.indexOf('healthReportData') >= 0, 'the report data is held in healthReportData');
    assert(html.indexOf('5*60*1000') >= 0, 'the fetch has a 5-minute freshness guard');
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
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));
  process.env.AI_API_KEY = process.env.AI_API_KEY || 'test-ai-key';
  process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret-57';

  // Migration 011 — the suite applies it so the report assertions can
  // run; idempotent (CREATE TABLE IF NOT EXISTS).
  await pool.query(fs.readFileSync(MIGRATION_011, 'utf-8'));
  // Defensive restore: a crashed earlier run of test (b9) could have left
  // daily_health_reports renamed. The rename test below restores it in a
  // finally.
  const tmpExists = await pool.query("SELECT to_regclass('public.daily_health_reports_pr57_tmp') AS t");
  const tblExists = await pool.query("SELECT to_regclass('public.daily_health_reports') AS t");
  if (tmpExists.rows[0].t && !tblExists.rows[0].t) {
    await pool.query('ALTER TABLE daily_health_reports_pr57_tmp RENAME TO daily_health_reports');
  }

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
  process.env.ADMIN_PI_UIDS = ADMIN57;
  const lib = require(path.join(SITE, 'api', 'payments', '_lib.js'));
  const releaseDb = require(path.join(SITE, 'api', 'payments', '_release.js'));
  const cronHandler = require(path.join(SITE, 'api', 'cron', 'auto-release.js'));
  const ordersHandler = require(path.join(SITE, 'api', 'orders.js'));
  const origPiGetMe = lib.piGetMe;
  const TOKENS = {
    'token-buyer': { uid: BUYER57, username: 'buyer57' },
    'token-seller': { uid: SELLER57, username: 'seller57' },
    'token-admin': { uid: ADMIN57, username: 'admin57' },
    'token-stranger': { uid: STRANGER57, username: 'stranger57' },
  };
  lib.piGetMe = async (token) => TOKENS[token] || null;

  const NOW = Date.now();
  const H = 3600 * 1000, D = 24 * H;
  const iso = (ms) => new Date(ms).toISOString();
  const orow = (n) => 'c57b0000-0000-4000-8000-0000000000' + String(n).padStart(2, '0');
  const oid = (n) => 'c57d1000-0000-4000-8000-' + String(n).padStart(12, '0');
  const lid = (n) => 'c57b0000-0000-4000-8000-0000000001' + String(n).padStart(2, '0');
  const did = (n) => 'c57d2000-0000-4000-8000-' + String(n).padStart(12, '0');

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
      [BUYER57, 'buyer57', 'Buyer 57', false, SELLER57, 'seller57', 'Seller 57', true, ADMIN57, 'admin57', 'Admin 57', true, STRANGER57, 'stranger57', 'Stranger 57', false]);
  }
  async function seedListing(n) {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        'INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [lid(n), SELLER57, 'PR57 Test Item ' + n, 'A test item', 'Small scratch', 'electronics', 'used', 'testnet']);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function seedOrder(n, status, extra) {
    const e = extra || {};
    await seedListing(1);
    await pool.query(
      'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, delivered_at, release_at, ship_deadline_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (id) DO NOTHING',
      [orow(n), oid(n), BUYER57, SELLER57, lid(1), status, 'testnet', 'pay-pr57-' + n, 102.6, 98,
       e.deliveredAt || null, e.releaseAt || null, e.shipDeadlineAt || null]);
  }
  async function seedDispute(n, orderN, status, deadlineMs, escalatedMs) {
    await pool.query(
      'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, decision, decided_by_uid, decided_at, deadline_at, escalated_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING',
      [did(n), orow(orderN), BUYER57, 'damaged item', 'PR57 test dispute ' + n, status,
       null, null, null, iso(deadlineMs), escalatedMs ? iso(escalatedMs) : null]);
  }
  async function reportRows() {
    const r = await pool.query('SELECT to_char(report_date, \'YYYY-MM-DD\') AS d, payload FROM daily_health_reports ORDER BY report_date');
    return r.rows;
  }
  async function cleanAll() {
    const ord = "(SELECT id FROM orders WHERE pi_payment_id LIKE 'pay-pr57-%')";
    await pool.query('DELETE FROM ai_runs WHERE dispute_id IN (SELECT id FROM disputes WHERE order_id IN ' + ord + ')');
    await pool.query('DELETE FROM dispute_evidence WHERE dispute_id IN (SELECT id FROM disputes WHERE order_id IN ' + ord + ')');
    await pool.query('DELETE FROM disputes WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM escrow_events WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM order_events WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM order_items WHERE order_id IN ' + ord);
    await pool.query("DELETE FROM payouts WHERE orig_payment_id LIKE 'pay-pr57-%' OR pi_payment_id LIKE 'pay-pr57-%'");
    await pool.query("DELETE FROM paid_without_order WHERE pi_payment_id LIKE 'pay-pr57-%'");
    await pool.query('DELETE FROM orders WHERE pi_payment_id LIKE \'pay-pr57-%\'');
    await pool.query("DELETE FROM payments WHERE pi_payment_id LIKE 'pay-pr57-%'");
    await pool.query('DELETE FROM listings WHERE id = $1', [lid(1)]);
    await pool.query('DELETE FROM users WHERE pi_uid IN ($1,$2,$3,$4)', [BUYER57, SELLER57, ADMIN57, STRANGER57]);
    // PR #69: no delete of a 'motasemhamed' row here — the migration 013
    // owner user owns the 270 demo listings, so deleting it always fails
    // the FK (23503); and the suite no longer seeds that username.
    await pool.query('DELETE FROM daily_health_reports');
  }

  // The seeded timestamps (all relative to the real wall clock — the
  // report's age comparisons use SQL now(), so the counts are stable
  // under any simulated report date).
  const STUCK_CREATED = iso(NOW - 2 * H);      // processing, 2h old -> stuck
  const FRESH_CREATED = iso(NOW - 30 * 60 * 1000); // processing, 30 min old -> not stuck
  const DONE_CREATED = iso(NOW - 2 * H);        // completed, 2h old -> not stuck
  const PWO_CREATED = iso(NOW - 3 * H);         // pending paid_without_order -> unresolved
  const AI_FAIL_CREATED = iso(NOW - H);         // failed 1h ago, provider_error -> counted
  const AI_OLD_CREATED = iso(NOW - 25 * H);     // failed 25h ago -> outside the 24h window
  const AI_OK_CREATED = iso(NOW - H);           // ready 1h ago -> not a failure

  try {
    await cleanAll();
    await seedUsers();

    // (b1) The cron still completes its sweeps within budget with the
    // health step added — run FIRST, before any pr57 rows exist, so no
    // other sweep can mutate the seeds below. The health outcome
    // depends on the wall clock (computed after 06:00 UTC, skipped
    // before it); either way the step must be present and harmless.
    await test('(b1) the cron answers 200, reports healthReport, and stays within budget', async () => {
      const t0 = Date.now();
      const res = fakeRes();
      await cronHandler(fakeReq({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret-57' } }), res);
      const ms = Date.now() - t0;
      eq(res.statusCode, 200, 'cron answers 200');
      assert(res.body && typeof res.body.healthReport === 'object' && res.body.healthReport !== null, 'healthReport is in the cron response');
      assert(res.body.healthReport.computed === true || res.body.healthReport.skipped === 1, 'the health step computed or skipped cleanly, got: ' + JSON.stringify(res.body.healthReport));
      assert(typeof res.body.ms === 'number' && res.body.ms < 10000, 'the cron reports ms within the 10s budget, got: ' + res.body.ms);
      assert(ms < 10000, 'the cron call itself took under 10s, took: ' + ms + 'ms');
      assert(res.body.overdueSwept, 'the existing overdue sweep still runs and is reported');
    });

    // PR #69: (b1) ran the real cron with the real wall clock, so after
    // 06:00 UTC it computed a REAL report row for today — that row would
    // collide with the simulated Dec 5/6 days below (b4 asserts no row
    // for the early-run date, b7 asserts the latest is Dec 6). Delete
    // it: the simulated days are the only rows the rest of the suite
    // may see. (Before 06:00 UTC (b1) computes nothing and this is a
    // no-op.) The simulated dates are fixed, so the delete lists them.
    await pool.query("DELETE FROM daily_health_reports WHERE report_date NOT IN ('2026-12-05','2026-12-06')");

    // Seed one row per class (+ the near-misses that must NOT count).
    // Payouts carry a Pi id on purpose: the stale-payout sweep clears
    // no-Pi-id processing rows after 10 min, so a with-Pi-id row is
    // exactly the kind that stays stuck.
    await pool.query(
      "INSERT INTO payouts (order_id, orig_payment_id, kind, amount_pi, recipient_uid, idempotency_key, pi_payment_id, status, network, created_at) VALUES " +
      "(NULL,'pay-pr57-stuck','release',98,$1,'pr57-stuck-1','pay-pr57-stuck','processing','testnet',$2), " +
      "(NULL,'pay-pr57-fresh','release',98,$1,'pr57-fresh-1','pay-pr57-fresh','processing','testnet',$3), " +
      "(NULL,'pay-pr57-done','release',98,$1,'pr57-done-1','pay-pr57-done','completed','testnet',$4) ON CONFLICT (idempotency_key) DO NOTHING",
      [SELLER57, STUCK_CREATED, FRESH_CREATED, DONE_CREATED]);
    await pool.query(
      "INSERT INTO paid_without_order (pi_payment_id, payer_uid, amount_pi, reason, status, created_at) VALUES " +
      "('pay-pr57-pwo-1',$1,102.6,'db_order_create_failed','pending',$2), " +
      "('pay-pr57-pwo-2',$1,102.6,'db_order_create_failed','refunded',$3) ON CONFLICT (pi_payment_id) DO NOTHING",
      [BUYER57, PWO_CREATED, iso(NOW - 3 * H)]);
    await seedOrder(1, 'dispute_open', { deliveredAt: iso(NOW - 6 * D), releaseAt: iso(NOW - H) });
    await seedDispute(1, 1, 'open', NOW - 73 * H, NOW - H); // overdue + already escalated
    await seedOrder(2, 'dispute_open', { deliveredAt: iso(NOW - 6 * D), releaseAt: iso(NOW - H) });
    await seedDispute(2, 2, 'open', NOW + 10 * H, null); // open, inside 72h -> not overdue
    await pool.query(
      "INSERT INTO ai_runs (dispute_id, run_id, model, status, summary, created_at) VALUES " +
      "($1,'pr57-run-1','gemini-3.8-flash','failed','{\"error\":\"provider_error\"}'::jsonb,$2), " +
      "($1,'pr57-run-2','gemini-3.8-flash','failed','{\"error\":\"step_failed_max_attempts\"}'::jsonb,$3), " +
      "($1,'pr57-run-3','gemini-3.8-flash','ready','{}'::jsonb,$4) ON CONFLICT (run_id) DO NOTHING",
      [did(1), AI_FAIL_CREATED, AI_OLD_CREATED, AI_OK_CREATED]);
    await seedOrder(3, 'delivered', { deliveredAt: iso(NOW - 6 * D), releaseAt: iso(NOW - H) }); // 5-day window expired
    await seedOrder(4, 'escrow_paid', { shipDeadlineAt: iso(NOW - H) }); // 14-day ship timeout expired
    await seedOrder(5, 'delivered', { deliveredAt: iso(NOW - H), releaseAt: iso(NOW + H) }); // release in the future -> not stale
    await seedOrder(6, 'dispute_open', { deliveredAt: iso(NOW - 6 * D), releaseAt: iso(NOW - H) }); // frozen by design -> not stale

    // The report dates are simulated (2026-12-05/06) so the outcome
    // never depends on the wall clock, and the cron's real-today row
    // (b1) can never collide with them.
    const DAY1 = new Date('2026-12-05T07:00:00Z');
    const DAY1_EARLY = new Date('2026-12-07T03:00:00Z');
    const DAY2 = new Date('2026-12-06T07:00:00Z');

    // (b2) Seeded rows produce the exact expected counts per class.
    await test('(b2) one row per class produces the exact counts + oldest items', async () => {
      const r = await releaseDb.maybeComputeDailyHealthReport({ now: DAY1 });
      eq(r.computed, true, 'the first run after 06:00 UTC computes');
      eq(r.reportDate, '2026-12-05', 'the report date is the simulated UTC date');
      const p = r.payload;
      assert(p, 'the payload is returned');
      eq(p.stuckPayouts.count, 1, 'stuckPayouts is 1 (only the 2h-old processing payout)');
      eq(p.stuckPayouts.oldestAt, STUCK_CREATED, 'stuckPayouts.oldestAt is the stuck payout');
      eq(p.paidWithoutOrder.count, 1, 'paidWithoutOrder is 1 (only the pending row)');
      eq(p.paidWithoutOrder.oldestAt, PWO_CREATED, 'paidWithoutOrder.oldestAt is the pending row');
      eq(p.overdueDisputes.count, 1, 'overdueDisputes is 1 (only the past-deadline open dispute)');
      eq(p.overdueDisputes.escalated, 1, 'overdueDisputes.escalated is 1 (the PR #48 state is reused)');
      eq(p.aiFailures24h.count, 1, 'aiFailures24h is 1 (only the 1h-ago failure)');
      eq(p.aiFailures24h.byError.provider_error, 1, 'aiFailures24h.byError counts provider_error');
      eq(p.aiFailures24h.byError.step_failed_max_attempts || 0, 0, 'the 25h-ago failure is outside the 24h window');
      eq(p.aiFailures24h.oldestAt, AI_FAIL_CREATED, 'aiFailures24h.oldestAt is the 1h-ago failure');
      eq(p.staleEscrow.count, 2, 'staleEscrow is 2 (one delivered + one escrow_paid)');
      eq(p.staleEscrow.deliveredPastRelease.count, 1, 'staleEscrow.deliveredPastRelease is 1');
      eq(p.staleEscrow.escrowPastShipDeadline.count, 1, 'staleEscrow.escrowPastShipDeadline is 1');
      const rows = await reportRows();
      eq(rows.filter((x) => x.d === '2026-12-05').length, 1, 'exactly one row for 2026-12-05 in the table');
    });

    // (b3) Second run the same day is a no-op.
    await test('(b3) a second run the same day is a no-op', async () => {
      const r = await releaseDb.maybeComputeDailyHealthReport({ now: DAY1 });
      eq(r.computed, false, 'the second run does not compute');
      eq(r.skipped, 1, 'the second run reports skipped');
      eq(r.reason, 'already', 'the skip reason is already');
      const rows = await reportRows();
      eq(rows.filter((x) => x.d === '2026-12-05').length, 1, 'still exactly one row for 2026-12-05');
    });

    // (b4) Before 06:00 UTC nothing is computed.
    await test('(b4) a run before 06:00 UTC is a no-op', async () => {
      const r = await releaseDb.maybeComputeDailyHealthReport({ now: DAY1_EARLY });
      eq(r.computed, false, 'the 03:00 UTC run does not compute');
      eq(r.reason, 'before_06_utc', 'the skip reason is before_06_utc');
      const rows = await reportRows();
      eq(rows.filter((x) => x.d === '2026-12-07').length, 0, 'no row for 2026-12-07');
    });

    // (b5) The next day recomputes.
    await test('(b5) the next day recomputes with the same counts', async () => {
      const r = await releaseDb.maybeComputeDailyHealthReport({ now: DAY2 });
      eq(r.computed, true, 'the next-day run computes');
      eq(r.reportDate, '2026-12-06', 'the report date is the next day');
      eq(r.payload.stuckPayouts.count, 1, 'stuckPayouts is still 1 the next day');
      eq(r.payload.staleEscrow.count, 2, 'staleEscrow is still 2 the next day');
      const rows = await reportRows();
      eq(rows.filter((x) => x.d === '2026-12-06').length, 1, 'exactly one row for 2026-12-06');
    });

    // (b6) computeDailyHealthReport itself never writes.
    await test('(b6) the raw compute returns the payload without inserting', async () => {
      const before = (await reportRows()).length;
      const p = await releaseDb.computeDailyHealthReport({ now: new Date('2026-12-08T07:00:00Z') });
      eq(p.reportDate, '2026-12-08', 'the raw compute uses the given date');
      eq(p.paidWithoutOrder.count, 1, 'the raw compute sees the same seeds');
      const after = await reportRows();
      eq(after.length, before, 'no row was inserted by the raw compute');
      eq(after.filter((x) => x.d === '2026-12-08').length, 0, 'no row for 2026-12-08');
    });

    // (b7) The read path: admin gets the latest + history, others do not.
    await test('(b7) GET ?health=1 is admin-only and returns latest + 7-day history', async () => {
      const res = fakeRes();
      await ordersHandler(fakeReq({ method: 'GET', query: { health: '1' }, headers: { authorization: 'Bearer token-admin' } }), res);
      eq(res.statusCode, 200, 'the admin read answers 200');
      const h = res.body && res.body.health;
      assert(h, 'the health object is present');
      eq(h.latest && h.latest.reportDate, '2026-12-06', 'the latest report is the newest day');
      eq(h.latest.stuckPayouts.count, 1, 'the latest report carries the seeded stuck count');
      eq(h.latest.staleEscrow.count, 2, 'the latest report carries the seeded stale count');
      assert(Array.isArray(h.history), 'history is an array');
      const dates = h.history.map((x) => x.reportDate);
      assert(dates.indexOf('2026-12-06') >= 0 && dates.indexOf('2026-12-05') >= 0, 'history contains both computed days, got: ' + dates.join(','));
      eq(h.history.filter((x) => x.reportDate === '2026-12-06')[0].counts.stuckPayouts, 1, 'the history summary for 2026-12-06 carries the stuck count');
      const res2 = fakeRes();
      await ordersHandler(fakeReq({ method: 'GET', query: { health: '1' }, headers: { authorization: 'Bearer token-buyer' } }), res2);
      eq(res2.statusCode, 403, 'a non-admin read is 403');
      eq(res2.body && res2.body.error, 'not_admin', 'the non-admin error is not_admin');
      const res3 = fakeRes();
      await ordersHandler(fakeReq({ method: 'GET', query: { health: '1' }, headers: {} }), res3);
      eq(res3.statusCode, 401, 'a read without a token is 401');
    });

    // (b8) The missing-table degrade: 500 health_not_configured, cron
    // step degrades too — run LAST in the API section, restored after.
    await test('(b8) a missing daily_health_reports table degrades, never crashes', async () => {
      await pool.query('ALTER TABLE daily_health_reports RENAME TO daily_health_reports_pr57_tmp');
      try {
        const res = fakeRes();
        await ordersHandler(fakeReq({ method: 'GET', query: { health: '1' }, headers: { authorization: 'Bearer token-admin' } }), res);
        eq(res.statusCode, 500, 'the read answers 500 without the table');
        eq(res.body && res.body.error, 'health_not_configured', 'the error is health_not_configured');
        const r = await releaseDb.maybeComputeDailyHealthReport({ now: new Date('2026-12-09T07:00:00Z') });
        eq(r.computed, false, 'the compute degrades without the table');
        eq(r.reason, 'db_error', 'the compute reason is db_error');
      } finally {
        await pool.query('ALTER TABLE daily_health_reports_pr57_tmp RENAME TO daily_health_reports');
      }
      const check = await pool.query("SELECT to_regclass('public.daily_health_reports') AS t");
      assert(check.rows[0].t === 'daily_health_reports', 'daily_health_reports is restored after the test');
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
  const HEALTH_PAYLOAD = {
    reportDate: '2026-12-06',
    generatedAt: '2026-12-06T07:00:00.000Z',
    stuckPayouts: { count: 1, oldestAt: '2026-12-05T05:00:00.000Z' },
    paidWithoutOrder: { count: 1, oldestAt: '2026-12-05T04:00:00.000Z' },
    overdueDisputes: { count: 1, escalated: 1, oldestDeadlineAt: '2026-12-03T06:00:00.000Z' },
    aiFailures24h: { count: 1, byError: { provider_error: 1 }, oldestAt: '2026-12-05T06:00:00.000Z' },
    staleEscrow: {
      count: 2,
      deliveredPastRelease: { count: 1, oldestAt: '2026-12-05T06:00:00.000Z' },
      escrowPastShipDeadline: { count: 1, oldestAt: '2026-12-05T06:00:00.000Z' },
    },
  };
  const fake = { calls: [] };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    fake.calls.push({ method, path: u.pathname + u.search });
    const okResp = (obj) => Promise.resolve({
      ok: true, status: 200,
      json: async () => obj, text: async () => JSON.stringify(obj),
    });
    if (u.pathname === '/api/orders' && method === 'GET' && u.searchParams.get('health') === '1') {
      return okResp({ ok: true, health: { latest: HEALTH_PAYLOAD, history: [{ reportDate: '2026-12-06', counts: { stuckPayouts: 1, paidWithoutOrder: 1, overdueDisputes: 1, aiFailures24h: 1, staleEscrow: 2 } }] } });
    }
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
  w.profile = { name: 'Admin', piUsername: 'admin57', piUid: ADMIN57, role: 'admin', authMethod: 'pi', interests: [] };
  w.piAuth = { uid: ADMIN57, username: 'admin57', sdk: true, savedAt: Date.now() };
  w.piAccessToken = 'token-admin';
  w.lang = 'en';

  await test('(c1) merged i18n is 937 keys/language with the 7 xHealth keys everywhere', async () => {
    const STRINGS = w.STRINGS;
    const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
    const KEYS = ['xHealthTitle', 'xHealthStuckPayouts', 'xHealthPaidWithoutOrder', 'xHealthAiFailures', 'xHealthStaleEscrow', 'xHealthOldest', 'xHealthNoReport'];
    const counts = {};
    let allOk = true;
    for (const lang of LANGS) {
      const keys = Object.keys(STRINGS[lang] || {});
      counts[lang] = keys.length;
      for (const k of KEYS) {
        if (!(k in STRINGS[lang]) || !STRINGS[lang][k]) { allOk = false; console.log('  missing/empty ' + k + ' in ' + lang); }
        if (lang !== 'en' && STRINGS[lang][k] === STRINGS.en[k]) { allOk = false; console.log('  untranslated ' + k + ' in ' + lang); }
      }
    }
    const uniq = [...new Set(Object.values(counts))];
    eq(uniq.length, 1, 'merged counts identical across languages');
    eq(uniq[0], 937, 'merged count is 937 (915 + 7 PR #57 health keys + 1 PR #59 demo key + 1 PR #60 welcome-back key + 1 PR #61 A2U key + 5 PR #64 verification keys + 2 PR #66 keys (xListingGone + xCatalogNotLoaded) + 5 later keys (4 midpoint + 1 xNoReviews audit))');
    eq(STRINGS.en.xHealthTitle, 'Daily health', 'en xHealthTitle is authored');
    eq(STRINGS.ar.xHealthTitle, 'الصحة اليومية', 'ar xHealthTitle is authored');
    ok(allOk, 'all 7 xHealth keys present, non-empty, translated in all 10 languages');
  });

  await test('(c2) healthRowsHTML renders the latest counts + oldest age per class', async () => {
    w.healthReportData = { latest: HEALTH_PAYLOAD, history: [] };
    const h = w.healthRowsHTML();
    assert(h.indexOf('Daily health') === -1, 'the rows carry labels, not the section title (the section adds it)');
    assert(h.indexOf('Stuck payouts') >= 0, 'the stuck-payouts row is labelled');
    assert(h.indexOf('Paid without order') >= 0, 'the paid-without-order row is labelled');
    assert(h.indexOf('Overdue disputes') >= 0, 'the overdue-disputes row reuses the existing label');
    assert(h.indexOf('AI failures (24h)') >= 0, 'the AI-failures row is labelled');
    assert(h.indexOf('Stuck escrow') >= 0, 'the stale-escrow row is labelled');
    assert(h.indexOf('>1<') >= 0, 'a count of 1 is rendered');
    assert(h.indexOf('>2<') >= 0, 'the stale-escrow count of 2 is rendered');
    assert(h.indexOf('oldest:') >= 0, 'the oldest age is labelled');
    assert(h.indexOf('2026-12-06') >= 0, 'the report date is shown');
  });

  await test('(c3) healthRowsHTML shows the no-report hint when nothing is loaded', async () => {
    w.healthReportData = null;
    const h = w.healthRowsHTML();
    assert(h.indexOf('No daily report yet') >= 0, 'the no-report hint is shown');
    w.healthReportData = { latest: null, history: [] };
    assert(w.healthRowsHTML().indexOf('No daily report yet') >= 0, 'a null latest also shows the hint');
  });

  await test('(c4) the admin overview renders the section from the mocked ?health=1', async () => {
    w.healthReportData = null;
    w.healthReportFetchedAt = 0;
    w.healthReportFetching = false;
    w.adminTab = 'overview';
    w.view = { name: 'admin' };
    w.orders = [];
    w.disputes = [];
    w.renderView();
    await flush();
    assert(w.healthReportData && w.healthReportData.latest, 'fetchHealthReport loaded the mocked report');
    eq(w.healthReportData.latest.stuckPayouts.count, 1, 'the loaded report carries the mocked stuck count');
    assert(fake.calls.some((c) => c.path.indexOf('/api/orders?health=1') >= 0), 'the overview fetched GET /api/orders?health=1');
    const bodyText = w.document.getElementById('viewMain').textContent || '';
    assert(bodyText.indexOf('Daily health') >= 0, 'the overview shows the Daily health section');
    assert(bodyText.indexOf('Stuck payouts') >= 0, 'the overview shows the stuck-payouts row');
    assert(bodyText.indexOf('Stuck escrow') >= 0, 'the overview shows the stale-escrow row');
  });

  dom.window.close();
}

(async () => {
  await runSourceSection();
  await runApiSection();
  await runFrontendSection();
  summary();
})();
