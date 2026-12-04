// Jiro — PR #48 DB3-02 overdue-dispute escalation suite
// The 72h dispute deadline was display-only: an undecided dispute froze
// escrow forever and nobody noticed. The owner decision (2026-12-03) is
// ESCALATION to the admin — never an auto-decision (no auto-release, no
// auto-refund, no AI-final call).
//
// What PR #48 builds:
//   - sweepOverdueDisputes() in api/payments/_release.js, called from the
//     existing api/cron/auto-release.js (every 15 min): open disputes past
//     deadline_at get escalated_at stamped (migration 009) + one
//     admin_audit row each (actor 'system', action
//     'dispute_escalated_overdue'); idempotent across runs.
//   - api/orders.js mapDisputeRow returns a server-computed `overdue`
//     flag + `escalatedAt` on the disputes list (and detail).
//   - index.html adopts the server flag (serverDisputeToLocal +
//     mergeServerDisputes), disputeIsOverdue trusts it, the admin
//     disputes tab shows an overdue count in its header + a red count
//     line, and overdue disputes sort first (already sorted; now
//     server-aware). One new i18n key xOverdueDisputes × 10 languages
//     (en+ar authored, other 8 machine-translated, for his review);
//     total keys are 911/language (906 + 1 PR #48 + 1 PR #49 + 3 PR #50).
//
// Run from this scratch root:
//   TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/<db>"
//     TEST_ALLOW_NON_NEON=1 node test_pr48_dispute_overdue.js
// The suite applies plan-b/migrations/009-dispute-escalated-at.sql itself
// (idempotent) and deletes only its own pr48 rows afterwards.
// The jsdom section needs jsdom (harness-deps/node_modules/jsdom or
// /tmp/harness/node_modules/jsdom); without it that section is skipped.
'use strict';
const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, 'jiro-site');
const MIGRATION_009 = path.join(__dirname, 'plan-b', 'migrations', '009-dispute-escalated-at.sql');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');
const libJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_lib.js'), 'utf-8');
const releaseJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_release.js'), 'utf-8');
const cronJs = fs.readFileSync(path.join(SITE, 'api', 'cron', 'auto-release.js'), 'utf-8');
const ordersJs = fs.readFileSync(path.join(SITE, 'api', 'orders.js'), 'utf-8');

const BUYER48 = 'b48b0000-0000-4000-8000-000000000001';
const SELLER48 = 'b48b0000-0000-4000-8000-000000000002';
const ADMIN48 = 'b48b0000-0000-4000-8000-000000000003';
const STRANGER48 = 'b48b0000-0000-4000-8000-000000000004';
const APIKEY = 'test-api-key-48';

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
  console.log('\nPR48: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}

// ---------------------------------------------------------------------------
// Section A — source (no DB)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  section('A — source markers');

  await test('(a0-s1) sweepOverdueDisputes exists in _release.js and is exported', async () => {
    assert(releaseJs.indexOf('async function sweepOverdueDisputes(opts)') >= 0, 'sweepOverdueDisputes is defined');
    assert(releaseJs.indexOf('sweepOverdueDisputes,') >= 0, 'sweepOverdueDisputes is exported');
    assert(releaseJs.indexOf("status = 'open' AND deadline_at < now() AND escalated_at IS NULL") >= 0, 'the sweep selects only open, past-deadline, not-yet-escalated disputes');
    assert(releaseJs.indexOf("UPDATE disputes SET escalated_at = now()") >= 0, 'the sweep stamps escalated_at');
    assert(releaseJs.indexOf("AND escalated_at IS NULL RETURNING id") >= 0, 'the UPDATE re-checks the guard (atomic idempotency)');
    assert(releaseJs.indexOf("action: 'dispute_escalated_overdue'") >= 0, 'the sweep logs dispute_escalated_overdue');
    assert(releaseJs.indexOf("actorUid: 'system'") >= 0, 'the audit actor is the system, not a user');
    assert(releaseJs.indexOf("reason: 'db_error'") >= 0, 'a missing escalated_at column degrades to db_error, never throws');
  });

  await test('(a0-s2) the sweep never decides a dispute and never moves money', async () => {
    const i = releaseJs.indexOf('async function sweepOverdueDisputes(opts)');
    assert(i >= 0, 'sweep found');
    const seg = releaseJs.slice(i, releaseJs.indexOf('\n}\n', i) + 3);
    assert(seg.indexOf('executeDbPayout') === -1, 'no payout call in the sweep');
    assert(seg.indexOf('payViaPi') === -1, 'no Pi pay call in the sweep');
    assert(seg.indexOf('dispute_decide') === -1, 'no decide call in the sweep');
    assert(seg.indexOf("SET status = 'decided'") === -1, 'the sweep never flips a dispute to decided');
    assert(seg.indexOf('escalated_at') >= 0, 'the only dispute write is the escalated_at stamp');
  });

  await test('(a0-s3) the cron calls the sweep and reports overdueSwept', async () => {
    assert(cronJs.indexOf('releaseDb.sweepOverdueDisputes({ maxRows: 10') >= 0, 'the cron calls sweepOverdueDisputes (max 10/run, budget-gated)');
    assert(cronJs.indexOf('overdueSwept') >= 0, 'the cron reports overdueSwept');
    assert(cronJs.indexOf("reason: 'sweeper_error'") >= 0, 'a sweep failure is reported, never fatal');
    assert(cronJs.indexOf('PR #48 (DB3-02)') >= 0, 'the PR #48 comment documents escalation-only');
  });

  await test('(a0-s4) mapDisputeRow returns a server-computed overdue flag + escalatedAt', async () => {
    assert(ordersJs.indexOf("overdue: d.status === 'open' && !!d.deadline_at && new Date(d.deadline_at).getTime() < Date.now(),") >= 0, 'overdue is computed server-side from the stored deadline_at');
    assert(ordersJs.indexOf('escalatedAt: d.escalated_at ? new Date(d.escalated_at).toISOString() : null,') >= 0, 'escalatedAt is returned (null before migration 009)');
    assert(ordersJs.indexOf('PR #48 (DB3-02)') >= 0, 'the PR #48 comment is on the flag');
  });

  await test('(a0-s5) migration 009 exists, is idempotent, and adds no other table', async () => {
    assert(fs.existsSync(MIGRATION_009), 'plan-b/migrations/009-dispute-escalated-at.sql exists');
    const sql = fs.readFileSync(MIGRATION_009, 'utf-8');
    assert(sql.indexOf('ALTER TABLE disputes ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMPTZ') >= 0, 'the column add is IF NOT EXISTS');
    assert(sql.indexOf('CREATE INDEX IF NOT EXISTS idx_disputes_overdue') >= 0, 'the partial overdue index is IF NOT EXISTS');
    assert(sql.indexOf('CREATE TABLE') === -1, 'no new table — the audit log already exists');
    assert(sql.indexOf('auto-release') >= 0 || sql.indexOf('auto-decision') >= 0, 'the migration header states the escalation-only policy');
  });

  await test('(a0-s6) no new serverless function: the sweep lives in existing files', async () => {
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
    // 16 files: 12 endpoints + 4 helpers. The dead duplicate api/_lib.js
    // (X5-07) was deleted in PR #61 (F5) — no new file, one fewer.
    eq(apiFiles.sort().join(','), 'cron/auto-release.js,listings.js,orders.js,payments/_ai.js,payments/_db.js,payments/_lib.js,payments/_release.js,payments/a2u.js,payments/admin.js,payments/approve.js,payments/complete.js,payments/incomplete.js,payments/mine.js,payments/release.js,payments/sign.js,ratings.js', 'the api file set is unchanged except the PR #61 F5 deletion (no new file)');
    assert(cronJs.indexOf('sweepOverdueDisputes') >= 0 && releaseJs.indexOf('sweepOverdueDisputes') >= 0, 'the sweep lives in _release.js + the existing cron file');
  });

  await test('(a0-s7) client adopts the server flag and shows the overdue count', async () => {
    assert(html.indexOf('overdue:!!r.overdue,escalatedAt:r.escalatedAt?Date.parse(r.escalatedAt):null,escalated:!!r.escalatedAt') >= 0, 'serverDisputeToLocal carries overdue + escalatedAt + escalated');
    assert(html.indexOf('if(r.overdue!=null) ex.overdue=!!r.overdue;') >= 0, 'mergeServerDisputes adopts the server flag on existing rows');
    assert(html.indexOf('if(r.escalatedAt){ ex.escalatedAt=Date.parse(r.escalatedAt); ex.escalated=true; }') >= 0, 'mergeServerDisputes adopts the server escalation');
    assert(html.indexOf('(d.overdue || (d.deadlineAt && Date.now()>d.deadlineAt))') >= 0, 'disputeIsOverdue trusts the server flag too');
    assert(html.indexOf('if(ov) badge+=" \\u26a0"+ov;') >= 0, 'the disputes tab badge appends the overdue count');
    assert(html.indexOf('esc(t("xOverdueDisputes"))+": "+_ovd') >= 0, 'the admin disputes tab shows the red overdue-count line');
  });

  await test('(a0-s8) xOverdueDisputes exists in all 10 languages (F3_STRINGS)', async () => {
    const langs = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
    const counts = {};
    for (const lang of langs) {
      const m = html.match(new RegExp(lang + ':\\{[^}]*?xOverdueDisputes:"((?:[^"\\\\]|\\\\.)*)"', 's'));
      assert(m, 'xOverdueDisputes present in ' + lang);
      counts[lang] = m[1];
    }
    const uniq = [...new Set(Object.values(counts))];
    eq(uniq.length, 10, 'all 10 translations differ (none left as the English fallback)');
    eq(counts.en, 'Overdue disputes', 'en is authored');
    eq(counts.ar, 'نزاعات متأخرة', 'ar is authored');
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
  process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret-48';

  // Migration 009 — the suite applies it so the sweep assertions can run;
  // idempotent (ADD COLUMN IF NOT EXISTS + CREATE INDEX IF NOT EXISTS).
  await pool.query(fs.readFileSync(MIGRATION_009, 'utf-8'));
  // Defensive restore: a crashed earlier run of test (e) could have left
  // admin_audit renamed. The rename test below restores it in a finally.
  const tmpExists = await pool.query("SELECT to_regclass('public.admin_audit_pr48_tmp') AS t");
  const auditExists = await pool.query("SELECT to_regclass('public.admin_audit') AS t");
  if (tmpExists.rows[0].t && !auditExists.rows[0].t) {
    await pool.query('ALTER TABLE admin_audit_pr48_tmp RENAME TO admin_audit');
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
  process.env.ADMIN_PI_UIDS = ADMIN48;
  const lib = require(path.join(SITE, 'api', 'payments', '_lib.js'));
  const releaseDb = require(path.join(SITE, 'api', 'payments', '_release.js'));
  const cronHandler = require(path.join(SITE, 'api', 'cron', 'auto-release.js'));
  const ordersHandler = require(path.join(SITE, 'api', 'orders.js'));
  const origPiGetMe = lib.piGetMe;
  const TOKENS = {
    'token-buyer': { uid: BUYER48, username: 'buyer48' },
    'token-seller': { uid: SELLER48, username: 'seller48' },
    'token-admin': { uid: ADMIN48, username: 'motasemhamed' },
    'token-stranger': { uid: STRANGER48, username: 'stranger48' },
  };
  lib.piGetMe = async (token) => TOKENS[token] || null;

  const NOW = Date.now();
  const H = 3600 * 1000, D = 24 * H;
  const iso = (ms) => new Date(ms).toISOString();
  const orow = (n) => 'b48b0000-0000-4000-8000-0000000000' + String(n).padStart(2, '0');
  const oid = (n) => 'b48d1000-0000-4000-8000-' + String(n).padStart(12, '0');
  const lid = (n) => 'b48b0000-0000-4000-8000-0000000001' + String(n).padStart(2, '0');
  const did = (n) => 'b48d2000-0000-4000-8000-' + String(n).padStart(12, '0');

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
      [BUYER48, 'buyer48', 'Buyer 48', false, SELLER48, 'seller48', 'Seller 48', true, ADMIN48, 'motasemhamed', 'Admin 48', true, STRANGER48, 'stranger48', 'Stranger 48', false]);
  }
  async function seedListing(n) {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        'INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [lid(n), SELLER48, 'PR48 Test Item ' + n, 'A test item', 'Small scratch', 'electronics', 'used', 'testnet']);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function seedOrder(n) {
    await seedListing(1);
    await pool.query(
      'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, delivered_at, release_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
      [orow(n), oid(n), BUYER48, SELLER48, lid(1), 'dispute_open', 'testnet', 'pay-pr48-' + n, 102.6, 98, iso(NOW - 6 * D), iso(NOW - H)]);
  }
  async function seedDispute(n, orderN, status, deadlineMs, decision) {
    const dec = decision || null;
    await pool.query(
      'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, decision, decided_by_uid, decided_at, deadline_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING',
      [did(n), orow(orderN), BUYER48, 'damaged item', 'PR48 test dispute ' + n, status,
       dec, dec ? ADMIN48 : null, dec ? iso(NOW - H) : null, iso(deadlineMs)]);
  }
  async function disputeRow(n) {
    const r = await pool.query('SELECT * FROM disputes WHERE id = $1', [did(n)]);
    return r.rows[0] || null;
  }
  async function auditRowsFor(n) {
    const r = await pool.query("SELECT * FROM admin_audit WHERE action = 'dispute_escalated_overdue' AND target_id = $1 ORDER BY created_at ASC", [did(n)]);
    return r.rows;
  }
  async function cleanAll() {
    const ord = "(SELECT id FROM orders WHERE pi_payment_id LIKE 'pay-pr48-%')";
    // PR #61 (014): admin_audit is append-only — the DELETE below is
    // refused while the guard trigger stands. Drop it, delete, re-apply
    // (idempotent). Without this the first DELETE throws and the whole
    // cleanup is skipped, leaving rows that break the next suite.
    await pool.query('DROP TRIGGER IF EXISTS trg_admin_audit_append_only ON admin_audit');
    await pool.query('DELETE FROM admin_audit WHERE action = $1 AND target_id IN (SELECT id::text FROM disputes WHERE order_id IN ' + ord + ')', ['dispute_escalated_overdue']);
    await pool.query(fs.readFileSync(path.join(__dirname, 'plan-b', 'migrations', '014-admin-audit-append-only.sql'), 'utf-8'));
    await pool.query('DELETE FROM dispute_evidence WHERE dispute_id IN (SELECT id FROM disputes WHERE order_id IN ' + ord + ')');
    await pool.query('DELETE FROM disputes WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM escrow_events WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM order_events WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM order_items WHERE order_id IN ' + ord);
    await pool.query("DELETE FROM payouts WHERE orig_payment_id LIKE 'pay-pr48-%'");
    await pool.query("DELETE FROM orders WHERE pi_payment_id LIKE 'pay-pr48-%'");
    await pool.query("DELETE FROM payments WHERE pi_payment_id LIKE 'pay-pr48-%'");
    await pool.query('DELETE FROM listings WHERE id = $1', [lid(1)]);
    await pool.query('DELETE FROM users WHERE pi_uid IN ($1,$2,$3,$4)', [BUYER48, SELLER48, ADMIN48, STRANGER48]);
    // A stale 'motasemhamed' row from another suite's crashed run blocks
    // seedUsers on the UNIQUE username — it can only be a leftover here.
    await pool.query("DELETE FROM users WHERE pi_username = 'motasemhamed' AND pi_uid NOT IN ($1,$2,$3,$4)", [BUYER48, SELLER48, ADMIN48, STRANGER48]);
  }

  try {
    // cleanAll FIRST: it deletes the suite's own users (and any stale
    // 'motasemhamed' row another suite left behind), then seedUsers
    // re-creates them — the reverse order deletes the just-seeded rows
    // and seedListing fails its seller FK.
    await cleanAll();
    await seedUsers();
    // d1: open + 73h past deadline (overdue). d2: open + 10h left.
    // d3: decided + 73h past deadline (must never be flagged).
    await seedOrder(1); await seedDispute(1, 1, 'open', NOW - 73 * H, null);
    await seedOrder(2); await seedDispute(2, 2, 'open', NOW + 10 * H, null);
    await seedOrder(3); await seedDispute(3, 3, 'decided', NOW - 73 * H, 'refund');

    await test('(b1) an open dispute past 72h is escalated exactly once across two sweep runs', async () => {
      const r1 = await releaseDb.sweepOverdueDisputes({ maxRows: 10 });
      eq(r1.escalated, 1, 'first run escalates exactly 1 dispute');
      eq(r1.ids[0], did(1), 'the escalated id is d1 (the overdue open dispute)');
      eq(r1.orderIds[0], orow(1), 'the escalated order id is order 1');
      const row = await disputeRow(1);
      assert(row.escalated_at, 'd1.escalated_at is stamped');
      assert(row.status === 'open', 'd1 is STILL open — escalation never decides');
      assert(!row.decision, 'd1 has no decision — escalation never decides');
      const audit1 = await auditRowsFor(1);
      eq(audit1.length, 1, 'exactly one audit row for d1');
      eq(audit1[0].actor_uid, 'system', 'the audit actor is system');
      eq(audit1[0].action, 'dispute_escalated_overdue', 'the audit action is dispute_escalated_overdue');
      eq(audit1[0].target_type, 'dispute', 'the audit target type is dispute');
      const r2 = await releaseDb.sweepOverdueDisputes({ maxRows: 10 });
      eq(r2.escalated, 0, 'second run escalates nothing (idempotent)');
      eq((await auditRowsFor(1)).length, 1, 'still exactly one audit row after the second run');
    });

    await test('(b2) an open dispute inside 72h is NOT flagged', async () => {
      const row = await disputeRow(2);
      assert(!row.escalated_at, 'd2.escalated_at stays null');
      eq((await auditRowsFor(2)).length, 0, 'no audit row for d2');
    });

    await test('(b3) a decided dispute past deadline is NOT flagged', async () => {
      const row = await disputeRow(3);
      assert(!row.escalated_at, 'd3.escalated_at stays null');
      eq(row.status, 'decided', 'd3 stays decided');
      eq((await auditRowsFor(3)).length, 0, 'no audit row for d3');
    });

    await test('(b4) the disputes list returns the server overdue flag + escalatedAt', async () => {
      const res = fakeRes();
      await ordersHandler(fakeReq({ method: 'GET', query: { disputes: '1' }, headers: { authorization: 'Bearer token-admin' } }), res);
      eq(res.statusCode, 200, 'list answers 200 for the admin');
      const byId = {};
      for (const d of (res.body && res.body.disputes) || []) byId[d.id] = d;
      assert(byId[did(1)], 'd1 is in the list');
      eq(byId[did(1)].overdue, true, 'd1.overdue is true (server-computed)');
      assert(byId[did(1)].escalatedAt, 'd1.escalatedAt is set after the sweep');
      eq(byId[did(2)].overdue, false, 'd2.overdue is false (inside 72h)');
      assert(!byId[did(2)].escalatedAt, 'd2.escalatedAt is null');
      eq(byId[did(3)].overdue, false, 'd3.overdue is false (decided, even past deadline)');
      assert(byId[did(3)].decision === 'refund', 'd3 still carries its decision');
    });

    await test('(b5) the sweep never throws when admin_audit is missing (best-effort)', async () => {
      await seedOrder(4); await seedDispute(4, 4, 'open', NOW - 73 * H, null);
      await pool.query('ALTER TABLE admin_audit RENAME TO admin_audit_pr48_tmp');
      try {
        const r = await releaseDb.sweepOverdueDisputes({ maxRows: 10 });
        eq(r.escalated, 1, 'd4 is still escalated with no audit table');
        eq(r.ids[0], did(4), 'the escalated id is d4');
        const row = await disputeRow(4);
        assert(row.escalated_at, 'd4.escalated_at is stamped even without the audit table');
      } finally {
        await pool.query('ALTER TABLE admin_audit_pr48_tmp RENAME TO admin_audit');
      }
      const check = await pool.query("SELECT to_regclass('public.admin_audit') AS t");
      assert(check.rows[0].t === 'admin_audit', 'admin_audit is restored after the test');
    });

    await test('(b6) the cron handler runs the sweep and reports overdueSwept', async () => {
      await seedOrder(5); await seedDispute(5, 5, 'open', NOW - 73 * H, null);
      const res = fakeRes();
      await cronHandler(fakeReq({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret-48' } }), res);
      eq(res.statusCode, 200, 'cron answers 200');
      assert(res.body && res.body.overdueSwept, 'overdueSwept is in the cron response');
      eq(res.body.overdueSwept.escalated, 1, 'the cron run escalated exactly d5');
      assert((res.body.overdueSwept.ids || []).indexOf(did(5)) >= 0, 'd5 is in overdueSwept.ids');
      const res2 = fakeRes();
      await cronHandler(fakeReq({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret-48' } }), res2);
      eq(res2.body.overdueSwept.escalated, 0, 'a second cron run escalates nothing (idempotent)');
    });

    await test('(b7) a fresh overdue dispute is NOT escalated by the list read alone', async () => {
      await seedOrder(6); await seedDispute(6, 6, 'open', NOW - 73 * H, null);
      const res = fakeRes();
      await ordersHandler(fakeReq({ method: 'GET', query: { disputes: '1' }, headers: { authorization: 'Bearer token-admin' } }), res);
      const byId = {};
      for (const d of (res.body && res.body.disputes) || []) byId[d.id] = d;
      eq(byId[did(6)].overdue, true, 'd6.overdue is true in the list before any sweep');
      assert(!byId[did(6)].escalatedAt, 'd6.escalatedAt is still null — the list never escalates');
      const row = await disputeRow(6);
      assert(!row.escalated_at, 'd6.escalated_at is still null in the DB after a list read');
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
  const w = dom.window;
  w.profile = { name: 'Admin', piUsername: 'motasemhamed', piUid: ADMIN48, role: 'admin', authMethod: 'pi', interests: [] };
  w.piAuth = { uid: ADMIN48, username: 'motasemhamed', sdk: true, savedAt: Date.now() };
  w.piAccessToken = 'token-admin';
  w.lang = 'en';
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));

  await test('(c1) mergeServerDisputes adopts the server overdue flag + escalation', async () => {
    w.disputes = [];
    w.orders = [];
    const past = new Date(Date.now() - 73 * 3600 * 1000).toISOString();
    const nowIso = new Date().toISOString();
    w.mergeServerDisputes([{
      id: 'd48c1000-0000-4000-8000-000000000001', serverOrderId: 'd48d1000-0000-4000-8000-000000000001',
      listingTitle: 'PR48 Camera', totalPi: 102.6, reason: 'damaged item', description: '',
      status: 'open', deadlineAt: past, overdue: true, escalatedAt: nowIso,
      createdAt: past, decision: null, decidedAt: null,
      evidencePhotoCount: 0, evidenceHasVideo: false, evidenceHasDiag: false,
    }]);
    eq(w.disputes.length, 1, 'one local dispute created from the server row');
    const d = w.disputes[0];
    eq(d.overdue, true, 'local dispute carries overdue=true');
    eq(d.escalated, true, 'local dispute carries escalated=true');
    assert(d.escalatedAt, 'local dispute carries escalatedAt');
    eq(w.disputeIsOverdue(d), true, 'disputeIsOverdue is true from the server flag');
    // The server flag alone suffices — even with no local deadlineAt.
    const noDeadline = Object.assign({}, d, { deadlineAt: null, overdue: true });
    eq(w.disputeIsOverdue(noDeadline), true, 'server flag wins when the local deadlineAt is missing');
    const fresh = Object.assign({}, d, { overdue: false, deadlineAt: Date.now() + 10 * 3600 * 1000, escalated: false, escalatedAt: null });
    eq(w.disputeIsOverdue(fresh), false, 'a fresh dispute with overdue=false is not overdue');
    await tick(10);
  });

  await test('(c2) the disputes tab badge shows the open count + the overdue count', async () => {
    const past = Date.now() - 73 * 3600 * 1000;
    const future = Date.now() + 10 * 3600 * 1000;
    w.disputes = [
      { id: 4801, status: 'open', deadlineAt: past, overdue: true, listingTitle: 'Overdue one', totalPi: 10, reason: 'x' },
      { id: 4802, status: 'open', deadlineAt: future, overdue: false, listingTitle: 'Fresh one', totalPi: 10, reason: 'x' },
      { id: 4803, status: 'decided_buyer', deadlineAt: past, overdue: false, listingTitle: 'Decided one', totalPi: 10, reason: 'x' },
    ];
    w.verifyQueue = [];
    const tabs = w.admTabsHTML();
    assert(tabs.indexOf('(2)') >= 0, 'the tab shows the open count (2), got: ' + tabs.slice(0, 400));
    assert(tabs.indexOf('\u26a01') >= 0, 'the tab appends the overdue count (⚠1)');
  });

  await test('(c3) the admin disputes tab shows the red overdue-count line and sorts overdue first', async () => {
    const past = Date.now() - 73 * 3600 * 1000;
    const future = Date.now() + 10 * 3600 * 1000;
    w.disputes = [
      { id: 4802, serverDisputeId: null, serverOrderId: null, orderId: null, status: 'open', deadlineAt: future, overdue: false, listingTitle: 'Fresh one', totalPi: 10, reason: 'ok', evidenceNote: '', evidencePhotos: [], evidenceVideo: null, evidenceDiag: null, infoRequest: '', decisionNote: '', openedAt: Date.now(), decidedAt: null },
      { id: 4801, serverDisputeId: null, serverOrderId: null, orderId: null, status: 'open', deadlineAt: past, overdue: true, escalated: true, listingTitle: 'Overdue one', totalPi: 10, reason: 'bad', evidenceNote: '', evidencePhotos: [], evidenceVideo: null, evidenceDiag: null, infoRequest: '', decisionNote: '', openedAt: Date.now(), decidedAt: null },
    ];
    w.orders = [];
    w.adminNotes = {};
    w.extRequests = [];
    const h = w.admDisputesHTML();
    assert(h.indexOf('Overdue disputes: 1') >= 0, 'the red overdue-count line reads "Overdue disputes: 1"');
    assert(h.indexOf('color:var(--danger)') >= 0, 'the count line is styled red');
    const iOverdue = h.indexOf('Overdue one');
    const iFresh = h.indexOf('Fresh one');
    assert(iOverdue >= 0 && iFresh >= 0 && iOverdue < iFresh, 'the overdue dispute sorts before the fresh one');
    assert(h.indexOf('Overdue — escalated to a senior arbitrator') >= 0, 'the overdue card shows the red overdue badge');
  });

  await test('(c4) window.STRINGS is 930 keys/language with xOverdueDisputes translated', async () => {
    const STRINGS = w.STRINGS;
    const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
    const counts = {};
    for (const lang of LANGS) {
      const keys = Object.keys(STRINGS[lang] || {});
      counts[lang] = keys.length;
      assert('xOverdueDisputes' in STRINGS[lang], 'xOverdueDisputes present in ' + lang);
      assert(STRINGS[lang].xOverdueDisputes !== STRINGS.en.xOverdueDisputes || lang === 'en', 'xOverdueDisputes is translated in ' + lang);
    }
    const uniq = [...new Set(Object.values(counts))];
    eq(uniq.length, 1, 'merged counts identical across languages');
    eq(uniq[0], 930, 'merged count is 930 (906 + 1 PR #48 key + 1 PR #49 key + 3 PR #50 keys + 4 PR #56 consent keys + 7 PR #57 health keys + 1 PR #59 demo key + 1 PR #60 welcome-back key + 1 PR #61 A2U key + 5 PR #64 verification keys)');
    eq(STRINGS.en.xOverdueDisputes, 'Overdue disputes', 'en value is authored');
    eq(STRINGS.ar.xOverdueDisputes, 'نزاعات متأخرة', 'ar value is authored');
  });

  dom.window.close();
}

(async () => {
  await runSourceSection();
  await runApiSection();
  await runFrontendSection();
  summary();
})();
