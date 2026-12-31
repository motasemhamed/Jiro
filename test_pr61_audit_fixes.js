// Jiro — PR #61 audit-fixes verification suite
// (F2 audit trail + F5 dead lib + F3 cron hardening + A2U daily cap +
//  CSP Blob fix; owner decisions Q1/Q3/Q7, 2026-12-04)
//
// What PR #61 builds:
//   F2 (a) audit writes inside the SAME transaction as the action they
//       record — a failed audit write rolls the action back (fail-closed:
//       listing review, dispute decide, seed-test-order,
//       verification approve/reject). Post-money writes (insurance_pay,
//       a2u_pay) cannot roll back, so a failed write is LOUD (logged)
//       and flagged on the response (auditFailed) instead of silent.
//       EXCEPTION (deliberate, PR #48 test b5): the escalation sweep
//       stamps first and logs best-effort-but-loud — a broken audit
//       table must not hide overdue disputes; a failed audit write is
//       counted in out.failed. See _release.js sweepOverdueDisputes.
//       (b) new coverage: verification approvals, seed-test-order,
//       A2U payouts (both paths), A2U cap rejections, escalation sweep.
//       (c) append-only: migration 014 trigger RAISES on UPDATE/DELETE
//       of admin_audit (a REVOKE cannot bind the app role — it connects
//       as the table owner). (d) migrations 005-013 folded into
//       canonical plan-b/schema.sql (DB3-11); 013 stays separate (data).
//   F5 api/_lib.js (1,839 lines, zero imports) DELETED.
//   F3 auto-release.js accepts GET + Bearer CRON_SECRET (POST kept);
//       vercel.json uses the documented `crons` key (*/15, /api/cron/
//       auto-release) instead of the nonstandard `schedules`.
//   A2U rolling-24h cap 10 Test-Pi on completed payouts (429
//       a2u_daily_cap_exceeded) + every A2U call in admin_audit +
//       a2uPayouts24h class in the daily health report (+ UI row,
//       new i18n key xHealthA2uPayouts x10; total keys 930/language).
//   CSP vercel.json header now carries the Blob domain (img-src /
//       media-src) and vercel.com (connect-src), matching the meta CSP.
//
// Run from this scratch root:
//   TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/jiro_test_uploads" \
//     TEST_ALLOW_NON_NEON=1 node test_pr61_audit_fixes.js
// Section A (source) runs without a DB. Section B (API) applies
// migrations 006/007/009/014 itself (idempotent) and deletes only its
// own pr61 rows afterwards. Fixed test UUIDs (b61...); nothing here is
// a real user.
'use strict';
const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, 'jiro-site');
const PLANB = path.join(__dirname, 'plan-b');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');
const vercelJson = JSON.parse(fs.readFileSync(path.join(SITE, 'vercel.json'), 'utf-8'));
const libJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_lib.js'), 'utf-8');
const releaseJs = fs.readFileSync(path.join(SITE, 'api', 'payments', 'release.js'), 'utf-8');
const a2uJs = fs.readFileSync(path.join(SITE, 'api', 'payments', 'a2u.js'), 'utf-8');
const adminJs = fs.readFileSync(path.join(SITE, 'api', 'payments', 'admin.js'), 'utf-8');
const releaseLibJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_release.js'), 'utf-8');
const listingsJs = fs.readFileSync(path.join(SITE, 'api', 'listings.js'), 'utf-8');
const ordersJs = fs.readFileSync(path.join(SITE, 'api', 'orders.js'), 'utf-8');
const cronJs = fs.readFileSync(path.join(SITE, 'api', 'cron', 'auto-release.js'), 'utf-8');
const schemaSql = fs.readFileSync(path.join(PLANB, 'schema.sql'), 'utf-8');
const migration014 = fs.readFileSync(path.join(PLANB, 'migrations', '014-admin-audit-append-only.sql'), 'utf-8');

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
  console.log('\nPR61: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}
function countOcc(hay, needle) { return hay.split(needle).length - 1; }

// ---------------------------------------------------------------------------
// Section A — source (no DB)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  section('A — source markers');

  await test('(a1) F5: api/_lib.js is gone and nothing imports the root lib', async () => {
    assert(!fs.existsSync(path.join(SITE, 'api', '_lib.js')), 'api/_lib.js does not exist');
    const apiFiles = [];
    (function walk(dir) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.js')) apiFiles.push(p);
      }
    })(path.join(SITE, 'api'));
    assert(apiFiles.length > 0, 'api tree scanned (' + apiFiles.length + ' files)');
    for (const f of apiFiles) {
      const src = fs.readFileSync(f, 'utf-8');
      assert(src.indexOf("require('../_lib") === -1, 'no ../_lib require in ' + path.relative(SITE, f));
      if (path.dirname(f) === path.join(SITE, 'api')) {
        assert(src.indexOf("require('./_lib") === -1, 'no ./_lib require in root api file ' + path.relative(SITE, f));
      }
    }
    // No test file REQUIRES the root lib either (payments/_lib.js is
    // fine; a mere path mention such as fs.existsSync asserting the
    // file is GONE — test_pr55 — is not an import).
    for (const f of fs.readdirSync(__dirname).filter((n) => n.indexOf('test_') === 0 && n.endsWith('.js') && n !== 'test_pr61_audit_fixes.js')) {
      const src = fs.readFileSync(path.join(__dirname, f), 'utf-8');
      let idx = src.indexOf("'/api/_lib.js'");
      while (idx !== -1) {
        assert(src.slice(Math.max(0, idx - 60), idx).indexOf('require(') === -1, 'no root api/_lib.js require in ' + f);
        idx = src.indexOf("'/api/_lib.js'", idx + 1);
      }
    }
    assert(libJs.indexOf('listing_sold') >= 0, 'the surviving payments/_lib.js has listing_sold');
  });

  await test('(a2) F3+CSP: vercel.json uses the schedules block (PR #63) + Blob CSP, matching the meta', async () => {
    // PR #64 base update: main (PR #63) restored the `schedules` block
    // verbatim from PR #60 — the `crons` key from PR #61 broke the
    // Hobby deploy and is gone. The handler still accepts GET + Bearer.
    assert(vercelJson.schedules && typeof vercelJson.schedules === 'object', 'vercel.json has a schedules block');
    assert(!vercelJson.crons, 'the crons key is gone (PR #62 removed it)');
    const sched = vercelJson.schedules['jiro-auto-release'];
    assert(sched, 'schedules entry jiro-auto-release exists');
    eq(sched.path, '/api/cron/auto-release', 'schedule path is /api/cron/auto-release');
    eq(sched.schedule, '*/15 * * * *', 'schedule is every 15 minutes');
    const cron = sched;
    const header = (vercelJson.headers || []).find((h) => h.source === '/(.*)');
    assert(header, 'catch-all header rule exists');
    const csp = (header.headers || []).find((h) => h.key === 'Content-Security-Policy');
    assert(csp, 'header CSP exists');
    assert(csp.value.indexOf('https://*.public.blob.vercel-storage.com') >= 0, 'header CSP carries the Blob domain');
    assert(csp.value.indexOf('https://vercel.com') >= 0, 'header CSP carries vercel.com');
    const meta = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/);
    assert(meta, 'meta CSP exists');
    eq(csp.value, meta[1], 'header CSP is byte-identical to the meta CSP');
    assert(cronJs.indexOf("req.method !== 'GET' && req.method !== 'POST'") >= 0, 'auto-release.js accepts GET and POST, 405 otherwise');
    assert(cronJs.indexOf('Bearer ${secret}') >= 0 || cronJs.indexOf('Bearer ') >= 0, 'auto-release.js checks the Bearer CRON_SECRET');
  });

  await test('(a3) F2: migration 014 + folded schema.sql', async () => {
    assert(migration014.indexOf('admin_audit_block_mutation') >= 0, '014 defines the append-only function');
    assert(migration014.indexOf('BEFORE UPDATE OR DELETE ON admin_audit') >= 0, '014 blocks UPDATE and DELETE');
    assert(migration014.indexOf('RAISE EXCEPTION') >= 0, '014 raises (fail-closed, not silent)');
    assert(schemaSql.indexOf('PR #61 folded migrations (DB3-11)') >= 0, 'schema.sql carries the folded section');
    for (const t of ['ai_runs', 'user_state', 'paid_without_order', 'admin_audit', 'legacy_listing_sales', 'daily_health_reports']) {
      assert(schemaSql.indexOf('CREATE TABLE IF NOT EXISTS ' + t) >= 0, 'schema.sql creates ' + t);
    }
    assert(schemaSql.indexOf('admin_audit_block_mutation') >= 0, 'schema.sql carries the 014 trigger');
    assert(schemaSql.indexOf('escalated_at') >= 0, 'schema.sql has the 009 escalated_at column');
    assert(schemaSql.indexOf('review_status') >= 0, 'schema.sql has the 006 review columns');
    assert(schemaSql.indexOf('missing_tracking: carrier + number required to mark delivered') >= 0, 'schema.sql transition_order is the 010 version (H7)');
    assert(schemaSql.indexOf('PR #59: demo rows are showcase products') >= 0, 'schema.sql media gate is the 012 version (demo exemption)');
    assert(schemaSql.indexOf('INSERT INTO listings') === -1, '013 seed data is NOT folded into schema.sql');
  });

  await test('(a4) F2+A2U: transactional audit + cap + health markers in source', async () => {
    assert(libJs.indexOf('async function recordAdminAuditTx(tx, fields)') >= 0, 'recordAdminAuditTx exists');
    assert(libJs.indexOf('audit_write_failed') >= 0, 'the transactional writer throws audit_write_failed');
    assert(/A2U_DAILY_CAP_PI = (10|100);/.test(libJs), 'daily cap is 10 Pi (mainnet) / 100 Pi (staging, raised 2026-12-24)');
    assert(libJs.indexOf("kind = 'a2u'") >= 0, 'the cap reads the a2u payouts ledger');
    assert(libJs.indexOf("interval '24 hours'") >= 0, 'the cap window is rolling 24h');
    assert(listingsJs.indexOf('recordAdminAuditTx(tx') >= 0, 'listings review writes the audit in its tx');
    assert(ordersJs.indexOf('recordAdminAuditTx(tx') >= 0, 'dispute decide writes the audit in its tx');
    assert(releaseLibJs.indexOf("action: 'dispute_escalated_overdue'") >= 0, 'escalation sweep logs dispute_escalated_overdue');
    assert(releaseLibJs.indexOf('DELIBERATE EXCEPTION') >= 0, 'the sweep documents its stamp-first exception to the transactional rule');
    assert(releaseLibJs.indexOf('[audit] dispute_escalated_overdue audit write failed') >= 0, 'a failed sweep audit write is loud + counted');
    assert(adminJs.indexOf("action: 'seed_test_order'") >= 0, 'seed-test-order is logged');
    assert(adminJs.indexOf('audit_write_failed') >= 0, 'admin maps audit_write_failed to 500');
    assert(a2uJs.indexOf('checkA2UDailyCap') >= 0, 'a2u.js enforces the daily cap');
    assert(a2uJs.indexOf('a2u_daily_cap_exceeded') >= 0, 'a2u.js rejects with a2u_daily_cap_exceeded');
    assert(a2uJs.indexOf("action: 'a2u_pay'") >= 0, 'stepped A2U complete logs a2u_pay');
    assert(releaseJs.indexOf("action: 'a2u_pay'") >= 0, 'legacy A2U path logs a2u_pay');
    assert(releaseJs.indexOf('auditFailed') >= 0, 'release.js flags a failed post-money audit write');
    assert(releaseLibJs.indexOf('a2uPayouts24h') >= 0, 'health report has the a2uPayouts24h class');
    eq(countOcc(html, 'xHealthA2uPayouts:'), 10, 'xHealthA2uPayouts is defined in all 10 languages');
    assert(html.indexOf('t("xHealthA2uPayouts")') >= 0, 'the health UI renders the A2U row');
    assert(html.indexOf('xHealthA2uPayouts') >= 0, 'xHealthA2uPayouts present in index.html');
  });
}

// ---------------------------------------------------------------------------
// Section B — API tests against real Postgres
// ---------------------------------------------------------------------------
const BUYER61 = 'b61b0000-0000-4000-8000-000000000001';
const SELLER61 = 'b61b0000-0000-4000-8000-000000000002';
const ADMIN61 = 'b61b0000-0000-4000-8000-000000000003';
const LISTING61 = 'd61d0000-0000-4000-8000-000000000001';
function oid61(n) { return 'd61d0000-0000-4000-8000-' + String(n).padStart(12, '0'); }
function orow61(n) { return 'e61e0000-0000-4000-8000-' + String(n).padStart(12, '0'); }
function did61(n) { return 'f61f0000-0000-4000-8000-' + String(n).padStart(12, '0'); }
const TOKENS61 = {
  'token-buyer': { uid: BUYER61, username: 'buyer-pr61' },
  'token-seller': { uid: SELLER61, username: 'seller-pr61' },
  'token-admin': { uid: ADMIN61, username: 'admin-pr61' }, /* PR #64: de-collided from the 013-seeded real owner row */
};
const NOW61 = Date.now();
const H61 = 3600 * 1000;
const iso61 = (ms) => new Date(ms).toISOString();

async function runApiSection() {
  const TEST_URL = process.env.TEST_DATABASE_URL;
  if (!TEST_URL) { console.log('SKIP  API section: TEST_DATABASE_URL is not set (see header).'); skipped++; return; }
  if (TEST_URL.indexOf('neon.tech') === -1 && !process.env.TEST_ALLOW_NON_NEON) {
    console.log('SKIP  API section: TEST_DATABASE_URL is not a Neon URL and TEST_ALLOW_NON_NEON is not set.'); skipped++; return;
  }
  let pg;
  try { pg = require('pg'); }
  catch (e) {
    try { pg = require(__dirname + '/harness-deps/node_modules/pg'); }
    catch (e2) { console.log('SKIP  API section: pg module not found.'); skipped++; return; }
  }
  const { Pool } = pg;
  const pool = new Pool({ connectionString: TEST_URL });
  process.env.DATABASE_URL = TEST_URL;

  // Env BEFORE requiring any handler (read at module load).
  process.env.AI_API_KEY = 'test-ai-key-61';
  process.env.ADMIN_PI_UIDS = ADMIN61;
  process.env.CRON_SECRET = 'test-cron-secret-61';
  process.env.PI_API_KEY = 'test-pi-key-61';
  process.env.APP_WALLET_SEED = 'SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

  // Fake _db.js with the identical shapes, backed by pg (test_dispute_decide.js pattern).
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
  lib.piGetMe = async (token) => TOKENS61[token] || null;
  const listings = require(SITE + '/api/listings.js');
  const orders = require(SITE + '/api/orders.js');
  const admin = require(SITE + '/api/payments/admin.js');
  const a2u = require(SITE + '/api/payments/a2u.js');
  const cron = require(SITE + '/api/cron/auto-release.js');
  const releaseLib = require(SITE + '/api/payments/_release.js');

  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.61.0.' + reqSeq }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  const review = (action, uuid, extra) => call(listings, { method: 'POST', token: 'token-admin', body: Object.assign({ action, uuid }, extra || {}) });
  const decide = (body) => call(orders, { method: 'POST', token: 'token-admin', body: Object.assign({ action: 'dispute-decide' }, body) });
  const adminCall = (body) => call(admin, { method: 'POST', token: 'token-admin', body });
  const a2uCreate = (body) => call(a2u, { method: 'POST', token: 'token-admin', body: Object.assign({ step: 'create' }, body) });
  const cronCall = (method, headers) => call(cron, { method, headers: headers || {} });

  async function auditRows(action, targetId) {
    const r = await pool.query(
      'SELECT id, actor_uid, action, target_type, target_id, decision FROM admin_audit WHERE action = $1 AND ($2::text IS NULL OR target_id = $2) ORDER BY created_at',
      [action, targetId || null]);
    return r.rows;
  }
  async function installAuditFail() {
    await pool.query("CREATE OR REPLACE FUNCTION pr61_audit_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'pr61_test_audit_fail'; END; $$ LANGUAGE plpgsql");
    await pool.query('CREATE TRIGGER pr61_audit_fail_trigger BEFORE INSERT ON admin_audit FOR EACH ROW EXECUTE FUNCTION pr61_audit_fail()');
  }
  async function removeAuditFail() {
    await pool.query('DROP TRIGGER IF EXISTS pr61_audit_fail_trigger ON admin_audit');
    await pool.query('DROP FUNCTION IF EXISTS pr61_audit_fail()');
  }

  // ---- setup ---------------------------------------------------------------
  async function cleanAll() {
    await removeAuditFail();
    // admin_audit is append-only (014): the guard refuses DELETEs, so
    // drop it, delete this suite's rows, and re-apply it (idempotent).
    // The guard itself is re-verified by test (b1) on every run.
    // Defensive: on a DB without admin_audit yet (pre-007) the guard
    // statements fail — the seed applies 007 right after.
    try {
      await pool.query('DROP TRIGGER IF EXISTS trg_admin_audit_append_only ON admin_audit');
      await pool.query('DELETE FROM admin_audit WHERE actor_uid = ANY($1)', [[ADMIN61, 'system']]);
      await pool.query(fs.readFileSync(path.join(PLANB, 'migrations', '014-admin-audit-append-only.sql'), 'utf-8'));
    } catch (_) { /* admin_audit not present yet; seed applies 007/014 */ }
    await pool.query('DELETE FROM payouts WHERE idempotency_key LIKE $1', ['pr61-a2u-test-%']);
    await pool.query('DELETE FROM disputes WHERE id = ANY($1)', [[did61(1), did61(2), did61(3)]]);
    await pool.query('DELETE FROM orders WHERE id = ANY($1)', [[orow61(1), orow61(2), orow61(3)]]);
    await pool.query('DELETE FROM listing_media WHERE listing_id = $1', [LISTING61]);
    await pool.query('DELETE FROM listings WHERE id = $1', [LISTING61]);
    await pool.query("DELETE FROM listings WHERE seller_uid = $1 AND title LIKE 'TEST %Test order%'", [ADMIN61]);
    // verifications references users (FK) — delete it before the users.
    await pool.query('DELETE FROM verifications WHERE user_uid = ANY($1)', [[BUYER61, SELLER61, ADMIN61]]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER61, SELLER61, ADMIN61]]);
    await pool.query("DELETE FROM daily_health_reports WHERE report_date = CURRENT_DATE");
  }
  async function seed() {
    await cleanAll();
    // Migrations this PR depends on (idempotent — safe on a migrated DB).
    for (const m of ['006-listing-review.sql', '007-admin-audit.sql', '009-dispute-escalated-at.sql', '014-admin-audit-append-only.sql']) {
      await pool.query(fs.readFileSync(path.join(PLANB, 'migrations', m), 'utf-8'));
    }
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now())',
      [BUYER61, 'buyer-pr61', 'Buyer PR61', false, SELLER61, 'seller-pr61', 'Seller PR61', true, ADMIN61, 'admin-pr61', 'Admin PR61', false]);
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        'INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video, review_status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',
        [LISTING61, SELLER61, 'Test Camera PR61', 'A used test camera', 'Small scratch on the body', 'electronics', 'used', 100, 102, 'testnet', 1, true, 'pending']);
      // Dispute 1: open, for the decide tests. Dispute 2: open, for the
      // audit-failure decide test. Dispute 3: open + past deadline, for
      // the escalation sweep (seeded later, in its own test).
      for (const n of [1, 2]) {
        await pool.query(
          'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, tracking_carrier, tracking_number) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
          [orow61(n), oid61(n), BUYER61, SELLER61, LISTING61, 'dispute_open', 'testnet', 'pay-pr61-' + n, 102.6, 98, 'TestCarrier', 'TRACK-PR61-1']);
        await pool.query(
          'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, decision, decided_by_uid, deadline_at, decided_at) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING',
          [did61(n), orow61(n), BUYER61, 'damaged item', 'Arrived with a cracked screen, not as described',
           'open', null, null, iso61(NOW61 + 72 * H61), null]);
      }
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  section('B — API against Postgres');
  try {
    await seed();

    await test('(b1) F2 append-only: UPDATE/DELETE on admin_audit is refused', async () => {
      const ins = await pool.query(
        "INSERT INTO admin_audit (actor_uid, action, target_type, target_id, decision, detail) VALUES ($1, 'pr61_probe', 'test', 'b1', 'ok', '{}'::jsonb) RETURNING id",
        [ADMIN61]);
      const id = ins.rows[0].id;
      let updErr = null;
      try { await pool.query('UPDATE admin_audit SET decision = $1 WHERE id = $2', ['tampered', id]); } catch (e) { updErr = e; }
      assert(updErr && String(updErr.message).indexOf('append-only') >= 0, 'UPDATE raises append-only (got ' + (updErr && updErr.message) + ')');
      let delErr = null;
      try { await pool.query('DELETE FROM admin_audit WHERE id = $1', [id]); } catch (e) { delErr = e; }
      assert(delErr && String(delErr.message).indexOf('append-only') >= 0, 'DELETE raises append-only');
      const still = await pool.query('SELECT decision FROM admin_audit WHERE id = $1', [id]);
      eq(still.rows[0].decision, 'ok', 'the row survives both attempts unchanged');
      // The probe row is left in place — the final cleanAll removes it
      // (dropping the guard first, then re-applying 014).
    });

    await test('(b2) F2 coverage: verification approve/reject is logged', async () => {
      const r1 = await adminCall({ action: 'verify-seller', uid: SELLER61 });
      eq(r1.statusCode, 200, 'verify-seller 200');
      const rows1 = await auditRows('verification_approve', SELLER61);
      eq(rows1.length, 1, 'one verification_approve row');
      eq(rows1[0].actor_uid, ADMIN61, 'actor is the admin');
      const r2 = await adminCall({ action: 'unverify-seller', uid: SELLER61 });
      eq(r2.statusCode, 200, 'unverify-seller 200');
      const rows2 = await auditRows('verification_reject', SELLER61);
      eq(rows2.length, 1, 'one verification_reject row');
    });

    await test('(b3) F2 fail-closed: review flip logs; a broken audit blocks the flip', async () => {
      const r1 = await review('review-approve', LISTING61);
      eq(r1.statusCode, 200, 'review-approve 200');
      eq(r1.body.reviewStatus, 'approved', 'listing approved');
      const rows1 = await auditRows('listing_review_approve', LISTING61);
      eq(rows1.length, 1, 'one listing_review_approve row');
      await installAuditFail();
      try {
        const r2 = await review('review-reject', LISTING61, { reason: 'bad photos' });
        eq(r2.statusCode, 500, 'review-reject with a broken audit is 500');
        eq(r2.body.error, 'audit_write_failed', 'error code is audit_write_failed');
        const row = await pool.query('SELECT review_status FROM listings WHERE id = $1', [LISTING61]);
        eq(row.rows[0].review_status, 'approved', 'the review is UNCHANGED (rolled back)');
        eq((await auditRows('listing_review_reject', LISTING61)).length, 0, 'no reject audit row was written');
      } finally { await removeAuditFail(); }
      const r3 = await review('review-reject', LISTING61, { reason: 'bad photos' });
      eq(r3.statusCode, 200, 'review-reject works once the audit is healthy');
      eq(r3.body.reviewStatus, 'rejected', 'listing rejected');
      eq((await auditRows('listing_review_reject', LISTING61)).length, 1, 'one listing_review_reject row');
      // Idempotent re-reject writes no second row (PR #45 rule kept).
      const r4 = await review('review-reject', LISTING61, { reason: 'bad photos' });
      eq(r4.statusCode, 200, 'idempotent re-reject 200');
      eq((await auditRows('listing_review_reject', LISTING61)).length, 1, 'still one reject row');
    });

    await test('(b4) F2 fail-closed: dispute decide logs; a broken audit blocks the decision', async () => {
      const r1 = await decide({ disputeId: did61(1), decision: 'refund', refundPi: 102.6 });
      eq(r1.statusCode, 200, 'decide refund 200');
      eq(r1.body.alreadyRecorded, false, 'not a replay');
      const rows1 = await auditRows('dispute_decide', did61(1));
      eq(rows1.length, 1, 'one dispute_decide row');
      eq(rows1[0].decision, 'refund', 'audit decision is refund');
      await installAuditFail();
      try {
        const r2 = await decide({ disputeId: did61(2), decision: 'release', releasePi: 98 });
        eq(r2.statusCode, 500, 'decide with a broken audit is 500');
        eq(r2.body.error, 'audit_write_failed', 'error code is audit_write_failed');
        const row = await pool.query('SELECT status FROM disputes WHERE id = $1', [did61(2)]);
        eq(row.rows[0].status, 'open', 'the dispute is still open (rolled back)');
        eq((await auditRows('dispute_decide', did61(2))).length, 0, 'no decide audit row was written');
      } finally { await removeAuditFail(); }
      const r3 = await decide({ disputeId: did61(2), decision: 'release', releasePi: 98 });
      eq(r3.statusCode, 200, 'decide works once the audit is healthy');
      eq((await auditRows('dispute_decide', did61(2))).length, 1, 'one dispute_decide row for dispute 2');
    });

    await test('(b5) F2 coverage: seed-test-order is logged', async () => {
      const r = await adminCall({ action: 'seed-test-order' });
      eq(r.statusCode, 200, 'seed-test-order 200');
      assert(r.body.serverOrderId, 'a serverOrderId is returned');
      const rows = await auditRows('seed_test_order', r.body.serverOrderId);
      eq(rows.length, 1, 'one seed_test_order row');
      eq(rows[0].actor_uid, ADMIN61, 'actor is the admin');
      // Cleanup of the seeded order (its listing/order/payments rows).
      await pool.query('DELETE FROM escrow_events WHERE order_id = $1', [r.body.orderId]);
      await pool.query('DELETE FROM order_items WHERE order_id = $1', [r.body.orderId]);
      await pool.query('DELETE FROM payments WHERE pi_payment_id = $1', [r.body.paymentId]);
      await pool.query('DELETE FROM orders WHERE id = $1', [r.body.orderId]);
      await pool.query('DELETE FROM listings WHERE id = $1', [r.body.listingId]);
    });

    await test('(b6) F3: cron accepts GET with the secret, rejects without it', async () => {
      const noAuth = await cronCall('GET');
      eq(noAuth.statusCode, 401, 'GET without a secret is 401');
      const wrong = await cronCall('GET', { authorization: 'Bearer wrong-secret' });
      eq(wrong.statusCode, 401, 'GET with a wrong secret is 401');
      const getOk = await cronCall('GET', { authorization: 'Bearer test-cron-secret-61' });
      eq(getOk.statusCode, 200, 'GET with the secret runs the cron');
      eq(getOk.body.ok, true, 'cron body ok');
      const postOk = await cronCall('POST', { authorization: 'Bearer test-cron-secret-61' });
      eq(postOk.statusCode, 200, 'POST with the secret still works');
      const put = await cronCall('PUT', { authorization: 'Bearer test-cron-secret-61' });
      eq(put.statusCode, 405, 'PUT is still 405');
    });

    await test('(b7) A2U cap: lib rejects the 11th Pi within 24h, allows after expiry', async () => {
      const before = await lib.a2uDailyTotal();
      eq(before, 0, 'no completed A2U payouts yet');
      const cap0 = await lib.checkA2UDailyCap(1);
      eq(cap0.ok, true, '1 Pi allowed on an empty ledger');
      for (let i = 1; i <= 5; i++) {
        await pool.query(
          "INSERT INTO payouts (order_id, orig_payment_id, kind, amount_pi, recipient_uid, idempotency_key, status, attempt_id, network, migrated_from) VALUES (NULL, $1, 'a2u', 2, $2, $3, 'completed', NULL, 'testnet', NULL)",
          ['pr61-a2u-pay-' + i, BUYER61, 'pr61-a2u-test-' + i]);
      }
      eq(await lib.a2uDailyTotal(), 10, 'daily total is 10 Pi after seeding 5 x 2 Pi');
      const cap1 = await lib.checkA2UDailyCap(1);
      eq(cap1.ok, false, 'an 11th Pi is rejected');
      eq(cap1.total, 10, 'rejection reports the daily total');
      const capSmall = await lib.checkA2UDailyCap(0.01);
      eq(capSmall.ok, false, 'even 0.01 Pi over the cap is rejected');
      // Age the rows past the window: the cap must open again.
      await pool.query("UPDATE payouts SET created_at = now() - interval '25 hours' WHERE idempotency_key LIKE 'pr61-a2u-test-%'");
      eq(await lib.a2uDailyTotal(), 0, 'daily total is 0 after expiry');
      const cap2 = await lib.checkA2UDailyCap(1);
      eq(cap2.ok, true, '1 Pi allowed again after expiry');
      // Restore the rows to the live window for the handler + health tests.
      await pool.query("UPDATE payouts SET created_at = now() WHERE idempotency_key LIKE 'pr61-a2u-test-%'");
    });

    await test('(b8) A2U health: the daily report carries a2uPayouts24h', async () => {
      const report = await releaseLib.computeDailyHealthReport({ now: new Date() });
      eq(report.a2uPayouts24h.count, 5, '5 completed A2U payouts in 24h');
      eq(report.a2uPayouts24h.totalPi, 10, '10 Pi total in 24h');
      assert(report.a2uPayouts24h.oldestAt, 'oldestAt is set');
    });

    await test('(b9) A2U cap: handler returns 429 while full, passes once expired', async () => {
      const r1 = await a2uCreate({ uid: BUYER61, amount: 1, memo: 'PR61 cap test' });
      eq(r1.statusCode, 429, 'create is 429 while the cap is full');
      eq(r1.body.error, 'a2u_daily_cap_exceeded', 'error code is a2u_daily_cap_exceeded');
      eq(r1.body.dailyTotal, 10, '429 reports the daily total');
      eq(r1.body.cap, 10, '429 reports the cap');
      eq((await auditRows('a2u_cap_rejected', BUYER61)).length, 1, 'the rejection is logged');
      await pool.query("UPDATE payouts SET created_at = now() - interval '25 hours' WHERE idempotency_key LIKE 'pr61-a2u-test-%'");
      const r2 = await a2uCreate({ uid: BUYER61, amount: 1, memo: 'PR61 cap test' });
      assert(r2.statusCode !== 429, 'create passes the cap once expired (got ' + r2.statusCode + ')');
      eq(r2.body.error, 'payout_failed', 'it then fails at Pi (no Pi backend in tests), not at the cap');
      await pool.query("UPDATE payouts SET created_at = now() WHERE idempotency_key LIKE 'pr61-a2u-test-%'");
    });

    await test('(b10) F2 coverage: escalation sweep logs + is idempotent', async () => {
      await pool.query(
        'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, tracking_carrier, tracking_number) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
        [orow61(3), oid61(3), BUYER61, SELLER61, LISTING61, 'dispute_open', 'testnet', 'pay-pr61-3', 102.6, 98, 'TestCarrier', 'TRACK-PR61-3']);
      await pool.query(
        'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, decision, decided_by_uid, deadline_at, decided_at) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING',
        [did61(3), orow61(3), BUYER61, 'never arrived', 'Seller never shipped', 'open', null, null, iso61(NOW61 - 2 * H61), null]);
      const out1 = await releaseLib.sweepOverdueDisputes({ maxRows: 10 });
      eq(out1.escalated, 1, 'one overdue dispute escalated');
      const rows1 = await auditRows('dispute_escalated_overdue', did61(3));
      eq(rows1.length, 1, 'one dispute_escalated_overdue row');
      eq(rows1[0].actor_uid, 'system', 'actor is the system');
      const out2 = await releaseLib.sweepOverdueDisputes({ maxRows: 10 });
      eq(out2.escalated, 0, 'second sweep escalates nothing');
      eq((await auditRows('dispute_escalated_overdue', did61(3))).length, 1, 'still one escalation row');
    });

    await test('(b11) F2 writer: recordAdminAudit + recordAdminAuditTx round-trip', async () => {
      const okBest = await lib.recordAdminAudit({ actorUid: ADMIN61, action: 'pr61_writer_probe', targetType: 'test', targetId: 'b11', decision: 'ok', detail: {} });
      eq(okBest, true, 'best-effort write returns true');
      eq((await auditRows('pr61_writer_probe', 'b11')).length, 1, 'the best-effort row is queryable');
      await lib.dbWithTx(async (tx) => {
        await lib.recordAdminAuditTx(tx, { actorUid: ADMIN61, action: 'pr61_tx_probe', targetType: 'test', targetId: 'b11', decision: 'ok', detail: {} });
      });
      eq((await auditRows('pr61_tx_probe', 'b11')).length, 1, 'the transactional row commits with its tx');
      await installAuditFail();
      try {
        let threw = null;
        try {
          await lib.dbWithTx(async (tx) => {
            await lib.recordAdminAuditTx(tx, { actorUid: ADMIN61, action: 'pr61_tx_fail', targetType: 'test', targetId: 'b11', decision: 'ok', detail: {} });
          });
        } catch (e) { threw = e; }
        assert(threw && String(threw.message).indexOf('audit_write_failed') === 0, 'the transactional writer throws audit_write_failed');
        eq((await auditRows('pr61_tx_fail', 'b11')).length, 0, 'no row from the failed tx');
        const okFail = await lib.recordAdminAudit({ actorUid: ADMIN61, action: 'pr61_best_fail', targetType: 'test', targetId: 'b11', decision: 'ok', detail: {} });
        eq(okFail, false, 'the best-effort writer returns false (never throws) on failure');
      } finally { await removeAuditFail(); }
    });
  } finally {
    await cleanAll().catch(() => {});
    await pool.end().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
(async () => {
  await runSourceSection();
  await runApiSection();
  summary();
})();
