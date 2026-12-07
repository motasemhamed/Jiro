// Jiro — PR #68 purge suite (30-day auto-delete of verification docs +
// dispute evidence; the verification consent promises deletion "30 days
// after the decision", and dispute evidence carries the same promise).
//
// What PR #68 builds:
//   - sweepPurgeExpiredEvidence() in api/payments/_release.js: deletes
//     the Vercel Blob objects for (a) verifications decided 30+ days
//     ago (status approved/rejected, decided_at set, purged_at NULL)
//     and (b) dispute_evidence whose dispute is decided 30+ days ago
//     (decided_at set, purged_at NULL, storage_ref a Blob URL). Runs
//     at most once per UTC day, guarded by purge_runs (migration 016).
//     Fail-closed: a final decision with NO decided_at is never purged
//     (counted as skipped); a non-Blob ref, a 'text' evidence row and
//     a legacy data: URL are skipped, never deleted; a Blob failure
//     leaves the row untouched for the next daily run. Every purged
//     item gets one admin_audit row (actor 'system'); the purge_runs
//     row carries the counts. A missing migration degrades to
//     { skipped: 1, reason: 'migration_pending' }; a missing
//     BLOB_READ_WRITE_TOKEN degrades to 'blob_not_configured' without
//     marking the run finished. The Blob delete is injectable
//     (opts.delBlob) so tests run with a stub; the real deleter is
//     @vercel/blob del() with BLOB_READ_WRITE_TOKEN.
//   - api/cron/auto-release.js calls it after the overdue sweep
//     (budget-gated) and reports `purgeSwept` in the cron JSON.
//   - computeDailyHealthReport() carries a `purge` section for
//     today's run (null when no run yet / migration unapplied).
//   - plan-b/migrations/016-purge-expired-evidence.sql (purge_runs
//     table + purged_at on verifications + dispute_evidence), folded
//     into plan-b/schema.sql (PR #61 fold pattern). Apply in the Neon
//     SQL editor on BOTH branches BEFORE the PR #68 publish.
//   - index.html is NOT touched by this PR (no UI change).
//
// Run from this scratch root:
//   TEST_DATABASE_URL=<redacted>
//     TEST_ALLOW_NON_NEON=1 node test_pr68_purge.js
// The suite applies plan-b/migrations/016-*.sql itself (idempotent)
// and deletes only its own pr68 rows afterwards. The admin_audit
// cleanup uses the drop-trigger -> delete -> re-apply dance (014).
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const SITE = path.join(__dirname, 'jiro-site');
const MIGRATION_016 = path.join(__dirname, 'plan-b', 'migrations', '016-purge-expired-evidence.sql');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');
const libJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_lib.js'), 'utf-8');
const releaseJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_release.js'), 'utf-8');
const cronJs = fs.readFileSync(path.join(SITE, 'api', 'cron', 'auto-release.js'), 'utf-8');
const schemaSql = fs.readFileSync(path.join(__dirname, 'plan-b', 'schema.sql'), 'utf-8');
const migration016 = fs.readFileSync(MIGRATION_016, 'utf-8');

const BUYER68 = 'c68b0000-0000-4000-8000-000000000001';
const SELLER68 = 'c68b0000-0000-4000-8000-000000000002';
const ADMIN68 = 'c68b0000-0000-4000-8000-000000000003';
const STRANGER68 = 'c68b0000-0000-4000-8000-000000000004';
const APIKEY = 'test-api-key-68';
const BLOB_HOST = 'https://jiro-test.blob.vercel-storage.com';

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
  console.log('\nPR68: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}

// ---------------------------------------------------------------------------
// Section A — source (no DB)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  section('A — source markers');

  await test('(a1) sweepPurgeExpiredEvidence exists in _release.js and is exported', async () => {
    assert(releaseJs.indexOf('async function sweepPurgeExpiredEvidence(opts)') >= 0, 'sweepPurgeExpiredEvidence is defined');
    assert(releaseJs.indexOf('sweepPurgeExpiredEvidence,') >= 0, 'sweepPurgeExpiredEvidence is exported');
    assert(releaseJs.indexOf('PR #68') >= 0, 'the PR #68 comment documents the sweep');
    assert(releaseJs.indexOf('PURGE_RETENTION_DAYS = 30') >= 0, 'retention is 30 days');
  });

  await test('(a2) the cron calls the purge after the overdue sweep and reports purgeSwept', async () => {
    assert(cronJs.indexOf('releaseDb.sweepPurgeExpiredEvidence({ maxRows: 20') >= 0, 'the cron calls sweepPurgeExpiredEvidence (max 20/run, budget-gated)');
    assert(cronJs.indexOf('purgeSwept,') >= 0, 'purgeSwept is in the cron response');
    assert(cronJs.indexOf('PR #68') >= 0, 'the PR #68 comment documents the wiring');
    const overdueAt = cronJs.indexOf('sweepOverdueDisputes');
    const purgeAt = cronJs.indexOf('sweepPurgeExpiredEvidence');
    const healthAt = cronJs.indexOf('maybeComputeDailyHealthReport');
    assert(overdueAt >= 0 && purgeAt > overdueAt, 'purge runs after the overdue sweep');
    assert(healthAt > purgeAt, 'purge runs before the health report, so the report reflects it');
  });

  await test('(a3) migration 016 exists with purge_runs + purged_at columns', async () => {
    assert(migration016.indexOf('CREATE TABLE IF NOT EXISTS purge_runs') >= 0, 'purge_runs table is created');
    assert(migration016.indexOf('CONSTRAINT purge_runs_one_per_day UNIQUE (run_date)') >= 0, 'one run per day is enforced');
    assert(migration016.indexOf('ADD COLUMN IF NOT EXISTS purged_at') >= 0, 'purged_at columns are added');
    assert(migration016.indexOf('verifications') >= 0 && migration016.indexOf('dispute_evidence') >= 0, 'both tables gain purged_at');
  });

  await test('(a4) schema.sql folds migration 016 (PR #61 fold pattern)', async () => {
    assert(schemaSql.indexOf('CREATE TABLE IF NOT EXISTS purge_runs') >= 0, 'purge_runs is folded into schema.sql');
    assert(schemaSql.indexOf('folded from 016-purge-expired-evidence.sql') >= 0, 'the fold is marked');
    const vFold = schemaSql.indexOf('PR #68 (migration 016, folded)', schemaSql.indexOf('CREATE TABLE IF NOT EXISTS verifications'));
    assert(vFold >= 0, 'verifications.purged_at is folded');
    const eFold = schemaSql.indexOf('PR #68 (migration 016, folded)', schemaSql.indexOf('CREATE TABLE IF NOT EXISTS dispute_evidence'));
    assert(eFold >= 0, 'dispute_evidence.purged_at is folded');
  });

  await test('(a5) fail-closed rules are in the source', async () => {
    assert(releaseJs.indexOf("decided_at IS NOT NULL") >= 0, 'a missing decided_at can never be purged');
    assert(releaseJs.indexOf("status IN ('approved','rejected')") >= 0, 'only decided verifications are purged');
    assert(releaseJs.indexOf("d.status = 'decided'") >= 0, 'only decided disputes lose evidence');
    assert(releaseJs.indexOf('purged_at IS NULL') >= 0, 'already-purged rows are never re-processed');
    assert(releaseJs.indexOf("r.kind === 'text'") >= 0, 'text evidence is skipped (the text IS the record)');
    assert(releaseJs.indexOf('isBlobHostUrl') >= 0, 'only Blob-host URLs are deleted');
    assert(releaseJs.indexOf("reason: 'migration_pending'") >= 0, 'a missing migration degrades, never crashes');
    assert(releaseJs.indexOf("reason: 'blob_not_configured'") >= 0, 'a missing Blob token degrades without marking the run');
    assert(releaseJs.indexOf("reason: 'already'") >= 0, 'a second run the same day is a no-op');
  });

  await test('(a6) the daily health report carries the purge section', async () => {
    assert(releaseJs.indexOf('purge: purgeToday,') >= 0, 'computeDailyHealthReport returns a purge section');
    assert(releaseJs.indexOf('FROM purge_runs WHERE run_date') >= 0, 'the section reads today’s purge_runs row');
  });

  await test('(a7) privacy wording is unchanged — the 30-day promise still stands', async () => {
    assert(html.indexOf('are deleted 30 days after the decision') >= 0, 'en consent still promises deletion 30 days after the decision');
    assert(html.indexOf('وبتتحذف بعد 30 يوم من القرار') >= 0, 'ar consent still promises deletion 30 days after the decision');
  });

  await test('(a8) index.html is byte-identical to the PR #67 live build (no UI change)', async () => {
    const buf = fs.readFileSync(path.join(SITE, 'index.html'));
    eq(buf.length, 1478709, 'index.html size is unchanged from PR #67 live');
    eq(crypto.createHash('sha256').update(buf).digest('hex'),
      'b68c18ae0c890c5f2a32ed2bff8feecbb66b95a01fe596c5741100af262e2793',
      'index.html sha256 is unchanged from PR #67 live');
  });

  await test('(a9) node --check passes on the changed server files', async () => {
    execSync('node --check ' + path.join(SITE, 'api', 'payments', '_release.js'), { stdio: 'pipe' });
    execSync('node --check ' + path.join(SITE, 'api', 'cron', 'auto-release.js'), { stdio: 'pipe' });
    ok(true, 'both files parse');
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
  process.env.PI_API_KEY = process.env.PI_API_KEY || APIKEY;
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));
  process.env.AI_API_KEY = process.env.AI_API_KEY || 'test-ai-key-68';
  process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret-68';
  delete process.env.BLOB_READ_WRITE_TOKEN;

  // Migration 016 — the suite applies it so the sweep assertions can run;
  // idempotent (CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS).
  await pool.query(fs.readFileSync(MIGRATION_016, 'utf-8'));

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
  process.env.ADMIN_PI_UIDS = ADMIN68;
  const lib = require(path.join(SITE, 'api', 'payments', '_lib.js'));
  const releaseDb = require(path.join(SITE, 'api', 'payments', '_release.js'));
  const cronHandler = require(path.join(SITE, 'api', 'cron', 'auto-release.js'));
  const origPiGetMe = lib.piGetMe;
  const TOKENS = {
    'token-buyer': { uid: BUYER68, username: 'buyer68' },
    'token-seller': { uid: SELLER68, username: 'seller68' },
    'token-admin': { uid: ADMIN68, username: 'admin68' },
    'token-stranger': { uid: STRANGER68, username: 'stranger68' },
  };
  lib.piGetMe = async (token) => TOKENS[token] || null;

  const NOW = Date.now();
  const H = 3600 * 1000, D = 24 * H;
  const iso = (ms) => new Date(ms).toISOString();
  const todayStr = new Date(NOW).toISOString().slice(0, 10);
  const tomorrowStr = new Date(NOW + D).toISOString().slice(0, 10);
  const orow = (n) => 'b68b0000-0000-4000-8000-0000000000' + String(n).padStart(2, '0');
  const oid = (n) => 'b68d1000-0000-4000-8000-' + String(n).padStart(12, '0');
  const lid = (n) => 'b68b0000-0000-4000-8000-0000000001' + String(n).padStart(2, '0');
  const did = (n) => 'b68d2000-0000-4000-8000-' + String(n).padStart(12, '0');
  const vid = (n) => 'b68d3000-0000-4000-8000-' + String(n).padStart(12, '0');
  const eid = (n) => 'b68d4000-0000-4000-8000-' + String(n).padStart(12, '0');
  const vBlob = (uid, kind) => BLOB_HOST + '/verifications/' + uid + '/' + kind + '.jpg';
  const eBlob = (orderId, kind) => BLOB_HOST + '/disputes/' + orderId + '/' + kind + '.jpg';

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
      getHeader(k) { this.headers[String(k).toLowerCase()]; },
      status(c) { this.statusCode = c; return this; },
      json(o) { this.body = o; return this; },
      end(d) { this.body = d; return this; },
    };
    return res;
  }

  async function seedUsers() {
    await pool.query(
      'INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER68, 'buyer68', 'Buyer 68', false, SELLER68, 'seller68', 'Seller 68', true, ADMIN68, 'admin68', 'Admin 68', true, STRANGER68, 'stranger68', 'Stranger 68', false]);
  }
  async function seedListing(n) {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        'INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [lid(n), SELLER68, 'PR68 Test Item ' + n, 'A test item', 'Small scratch', 'electronics', 'used', 'testnet']);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function seedOrder(n) {
    await seedListing(1);
    await pool.query(
      'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, delivered_at, release_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
      [orow(n), oid(n), BUYER68, SELLER68, lid(1), 'dispute_open', 'testnet', 'pay-pr68-' + n, 102.6, 98, iso(NOW - 6 * D), iso(NOW - H)]);
  }
  async function seedDispute(n, orderN, status, decidedDaysAgo, decision) {
    // 'partial' decisions must carry amounts (schema CHECK
    // disputes_partial_needs_amounts) — 49 + 49 of the 98 seller share.
    const partial = decision === 'partial';
    await pool.query(
      'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, decision, decided_by_uid, decided_at, deadline_at, decision_release_pi, decision_refund_pi) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
      [did(n), orow(orderN), BUYER68, 'damaged item', 'PR68 test dispute ' + n, status,
       decision || null, decision ? ADMIN68 : null, decidedDaysAgo != null ? iso(NOW - decidedDaysAgo * D) : null, iso(NOW - 73 * H),
       partial ? 49 : null, partial ? 49 : null]);
  }
  async function seedEvidence(n, disputeN, kind, ref) {
    await pool.query(
      'INSERT INTO dispute_evidence (id, dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING',
      [eid(n), did(disputeN), kind, ref, BUYER68]);
  }
  async function seedVerification(n, uid, status, decidedDaysAgo, refs) {
    // refs: { idPhoto, selfie, video } — null means the column stays NULL.
    // decidedDaysAgo null => decided_at NULL (fail-closed fixture).
    await pool.query(
      'INSERT INTO verifications (id, user_uid, status, id_photo_ref, selfie_ref, video_ref, submitted_at, decided_by_uid, decided_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING',
      [vid(n), uid, status, refs.idPhoto || null, refs.selfie || null, refs.video || null,
       iso(NOW - 40 * D), status === 'pending' ? null : ADMIN68,
       decidedDaysAgo != null ? iso(NOW - decidedDaysAgo * D) : null]);
  }
  async function verifRow(n) {
    const r = await pool.query('SELECT * FROM verifications WHERE id = $1', [vid(n)]);
    return r.rows[0] || null;
  }
  async function evRow(n) {
    const r = await pool.query('SELECT * FROM dispute_evidence WHERE id = $1', [eid(n)]);
    return r.rows[0] || null;
  }
  async function purgeRun(dateStr) {
    const r = await pool.query('SELECT * FROM purge_runs WHERE run_date = $1::date', [dateStr]);
    return r.rows[0] || null;
  }
  async function auditRowsFor(action, targetId) {
    const r = await pool.query('SELECT * FROM admin_audit WHERE action = $1 AND target_id = $2 ORDER BY created_at ASC', [action, targetId]);
    return r.rows;
  }
  async function cleanAll() {
    const ord = "(SELECT id FROM orders WHERE pi_payment_id LIKE 'pay-pr68-%')";
    const vids = "'" + [1, 2, 3, 4, 5, 6].map((n) => vid(n)).join("','") + "'";
    const eids = "'" + [1, 2, 3, 4, 5, 6].map((n) => eid(n)).join("','") + "'";
    // PR #61 (014): admin_audit is append-only — the DELETE below is
    // refused while the guard trigger stands. Drop it, delete, re-apply
    // (idempotent). Without this the first DELETE throws and the whole
    // cleanup is skipped, leaving rows that break the next suite.
    await pool.query('DROP TRIGGER IF EXISTS trg_admin_audit_append_only ON admin_audit');
    await pool.query("DELETE FROM admin_audit WHERE action IN ('purge_verification_docs','purge_dispute_evidence') AND (target_id IN (" + vids + ') OR target_id IN (' + eids + '))');
    await pool.query(fs.readFileSync(path.join(__dirname, 'plan-b', 'migrations', '014-admin-audit-append-only.sql'), 'utf-8'));
    await pool.query('DELETE FROM dispute_evidence WHERE dispute_id IN (SELECT id FROM disputes WHERE order_id IN ' + ord + ')');
    await pool.query('DELETE FROM disputes WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM verifications WHERE id IN (' + vids + ')');
    await pool.query('DELETE FROM purge_runs WHERE run_date IN ($1::date, $2::date)', [todayStr, tomorrowStr]);
    await pool.query('DELETE FROM daily_health_reports WHERE report_date = $1::date', [todayStr]);
    await pool.query('DELETE FROM escrow_events WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM order_events WHERE order_id IN ' + ord);
    await pool.query('DELETE FROM order_items WHERE order_id IN ' + ord);
    await pool.query("DELETE FROM payouts WHERE orig_payment_id LIKE 'pay-pr68-%'");
    await pool.query("DELETE FROM orders WHERE pi_payment_id LIKE 'pay-pr68-%'");
    await pool.query("DELETE FROM payments WHERE pi_payment_id LIKE 'pay-pr68-%'");
    await pool.query('DELETE FROM listings WHERE id = $1', [lid(1)]);
    await pool.query('DELETE FROM users WHERE pi_uid IN ($1,$2,$3,$4)', [BUYER68, SELLER68, ADMIN68, STRANGER68]);
  }

  // The stub Blob deleter: records every URL it is asked to delete.
  // deleteCalls is reset between runs; failUrls makes one URL throw.
  let deleteCalls = [];
  let failUrls = new Set();
  async function stubDelBlob(url) {
    deleteCalls.push(String(url));
    if (failUrls.has(String(url))) throw new Error('blob_delete_failed: simulated');
  }

  try {
    await cleanAll();
    await seedUsers();
    // Verifications:
    //   V1 approved, decided 31d ago, 3 Blob refs -> purged.
    //   V2 approved, decided 10d ago, Blob refs -> kept.
    //   V3 pending (decided_at NULL), Blob refs -> kept.
    //   V4 approved, decided_at NULL (fail-closed) -> skipped, kept.
    //   V5 approved, decided 31d ago, id_photo is a data: URL -> skipped, kept.
    //   V6 rejected, decided 40d ago, no refs at all -> purged (marked).
    await seedVerification(1, SELLER68, 'approved', 31, { idPhoto: vBlob(SELLER68, 'id-photo'), selfie: vBlob(SELLER68, 'selfie'), video: vBlob(SELLER68, 'video') });
    await seedVerification(2, BUYER68, 'approved', 10, { idPhoto: vBlob(BUYER68, 'id-photo'), selfie: vBlob(BUYER68, 'selfie'), video: null });
    await seedVerification(3, STRANGER68, 'pending', null, { idPhoto: vBlob(STRANGER68, 'id-photo'), selfie: null, video: null });
    await seedVerification(4, ADMIN68, 'approved', null, { idPhoto: vBlob(ADMIN68, 'id-photo'), selfie: null, video: null });
    await seedVerification(5, SELLER68, 'approved', 31, { idPhoto: 'data:image/jpeg;base64,/9j/legacy', selfie: null, video: null });
    await seedVerification(6, BUYER68, 'rejected', 40, { idPhoto: null, selfie: null, video: null });
    // Disputes + evidence (orders 1..6):
    //   D1 decided 31d ago ('refund') + photo Blob -> purged.
    //   D2 open + photo Blob -> kept.
    //   D3 decided 10d ago + photo Blob -> kept.
    //   D4 decided 31d ago + kind 'text' -> skipped, text kept.
    //   D5 decided 31d ago + photo data: URL -> skipped, ref kept.
    //   D6 decided 31d ago + video Blob whose delete FAILS -> kept, blobFailures 1.
    for (let n = 1; n <= 6; n++) await seedOrder(n);
    await seedDispute(1, 1, 'decided', 31, 'refund');
    await seedDispute(2, 2, 'open', null, null);
    await seedDispute(3, 3, 'decided', 10, 'release');
    await seedDispute(4, 4, 'decided', 31, 'partial');
    await seedDispute(5, 5, 'decided', 31, 'refund');
    await seedDispute(6, 6, 'decided', 31, 'refund');
    await seedEvidence(1, 1, 'photo', eBlob(orow(1), 'photo'));
    await seedEvidence(2, 2, 'photo', eBlob(orow(2), 'photo'));
    await seedEvidence(3, 3, 'photo', eBlob(orow(3), 'photo'));
    await seedEvidence(4, 4, 'text', 'The box arrived crushed on one corner.');
    await seedEvidence(5, 5, 'photo', 'data:image/jpeg;base64,/9j/legacy-evidence');
    await seedEvidence(6, 6, 'video', eBlob(orow(6), 'video'));
    failUrls.add(eBlob(orow(6), 'video'));

    await test('(b1) first daily run purges exactly the 30+ day decided rows', async () => {
      deleteCalls = [];
      const r = await releaseDb.sweepPurgeExpiredEvidence({ maxRows: 20, delBlob: stubDelBlob });
      eq(r.ran, true, 'the run ran');
      eq(r.runDate, todayStr, 'runDate is today (UTC)');
      eq(r.verifications.checked, 3, 'verifications checked: V1, V5, V6 (V2/V3 too recent or pending)');
      eq(r.verifications.purged, 2, 'verifications purged: V1 + V6');
      eq(r.verifications.skipped, 2, 'verifications skipped: V4 (no decided_at) + V5 (non-Blob ref)');
      eq(r.evidence.checked, 4, 'evidence checked: D1, D4, D5, D6 (D2 open, D3 too recent)');
      eq(r.evidence.purged, 1, 'evidence purged: D1 only');
      eq(r.evidence.skipped, 2, 'evidence skipped: D4 (text) + D5 (data: URL)');
      eq(r.blobFailures, 1, 'one Blob failure: D6 video delete threw');
      eq(r.auditFailures, 0, 'all audit rows landed');
      eq(deleteCalls.length, 5, 'delBlob called 5 times: V1 x3 + D1 + D6 (failing)');
      assert(deleteCalls.indexOf(vBlob(SELLER68, 'id-photo')) >= 0, 'V1 id-photo delete attempted');
      assert(deleteCalls.indexOf(eBlob(orow(1), 'photo')) >= 0, 'D1 photo delete attempted');
      assert(deleteCalls.indexOf(vBlob(BUYER68, 'id-photo')) < 0, 'V2 (10d) never touched');
      assert(deleteCalls.indexOf(eBlob(orow(2), 'photo')) < 0, 'D2 (open) never touched');
    });

    await test('(b2) purged rows are marked and refs cleared; kept rows are untouched', async () => {
      const v1 = await verifRow(1);
      assert(v1.purged_at, 'V1 has purged_at');
      eq(v1.id_photo_ref, null, 'V1 id_photo_ref is NULL');
      eq(v1.selfie_ref, null, 'V1 selfie_ref is NULL');
      eq(v1.video_ref, null, 'V1 video_ref is NULL');
      eq(v1.status, 'approved', 'V1 decision record is untouched');
      assert(v1.decided_at, 'V1 decided_at is untouched');
      const v6 = await verifRow(6);
      assert(v6.purged_at, 'V6 (no refs) is marked purged');
      eq(v6.status, 'rejected', 'V6 decision record is untouched');
      const v2 = await verifRow(2);
      assert(!v2.purged_at, 'V2 (10d) is not purged');
      assert(v2.id_photo_ref, 'V2 refs are intact');
      const v4 = await verifRow(4);
      assert(!v4.purged_at, 'V4 (no decided_at) is not purged');
      assert(v4.id_photo_ref, 'V4 refs are intact');
      const v5 = await verifRow(5);
      assert(!v5.purged_at, 'V5 (non-Blob ref) is not purged');
      eq(v5.id_photo_ref, 'data:image/jpeg;base64,/9j/legacy', 'V5 data: ref is intact');
      const e1 = await evRow(1);
      assert(e1.purged_at, 'D1 evidence has purged_at');
      eq(e1.storage_ref, '', 'D1 storage_ref is cleared');
      const e4 = await evRow(4);
      assert(!e4.purged_at, 'D4 (text) is not purged');
      eq(e4.storage_ref, 'The box arrived crushed on one corner.', 'D4 text is intact');
      const e5 = await evRow(5);
      assert(!e5.purged_at, 'D5 (data: URL) is not purged');
      assert(e5.storage_ref.indexOf('data:') === 0, 'D5 data: ref is intact');
      const e6 = await evRow(6);
      assert(!e6.purged_at, 'D6 (Blob delete failed) is not purged');
      eq(e6.storage_ref, eBlob(orow(6), 'video'), 'D6 ref is intact for the retry');
      const e2 = await evRow(2);
      assert(!e2.purged_at, 'D2 (open dispute) is not purged');
    });

    await test('(b3) the run is logged in purge_runs + admin_audit', async () => {
      const run = await purgeRun(todayStr);
      assert(run, 'a purge_runs row exists for today');
      assert(run.finished_at, 'the run is marked finished');
      eq(Number(run.verifications_purged), 2, 'run row: 2 verifications purged');
      eq(Number(run.evidence_purged), 1, 'run row: 1 evidence purged');
      eq(Number(run.blob_failures), 1, 'run row: 1 blob failure');
      const a1 = await auditRowsFor('purge_verification_docs', vid(1));
      eq(a1.length, 1, 'one audit row for V1');
      assert(a1[0].actor_uid === 'system', 'audit actor is system');
      assert((a1[0].detail && a1[0].detail.refs || []).length === 3, 'audit detail keeps the 3 deleted refs (before)');
      const a6 = await auditRowsFor('purge_verification_docs', vid(6));
      eq(a6.length, 1, 'one audit row for V6');
      const ae1 = await auditRowsFor('purge_dispute_evidence', eid(1));
      eq(ae1.length, 1, 'one audit row for D1 evidence');
      assert(ae1[0].detail && ae1[0].detail.ref === eBlob(orow(1), 'photo'), 'audit detail keeps the deleted ref (before)');
      const ae6 = await auditRowsFor('purge_dispute_evidence', eid(6));
      eq(ae6.length, 0, 'no audit row for D6 — its delete failed, nothing was purged');
    });

    await test('(b4) a second run the same day is a no-op', async () => {
      deleteCalls = [];
      const r = await releaseDb.sweepPurgeExpiredEvidence({ maxRows: 20, delBlob: stubDelBlob });
      eq(r.ran, false, 'second run does not run');
      eq(r.skipped, 1, 'second run is skipped');
      eq(r.reason, 'already', 'reason is already');
      eq(deleteCalls.length, 0, 'no Blob delete is attempted twice');
      const a1 = await auditRowsFor('purge_verification_docs', vid(1));
      eq(a1.length, 1, 'still exactly one audit row for V1');
    });

    await test('(b5) the health report carries today’s purge counts', async () => {
      const at7 = new Date(todayStr + 'T07:00:00.000Z');
      const r = await releaseDb.maybeComputeDailyHealthReport({ now: at7 });
      eq(r.computed, true, 'the health report computed');
      assert(r.payload && r.payload.purge, 'the payload has a purge section');
      eq(r.payload.purge.ran, true, 'purge.ran is true for today');
      eq(r.payload.purge.verificationsPurged, 2, 'purge section: 2 verifications');
      eq(r.payload.purge.evidencePurged, 1, 'purge section: 1 evidence');
      eq(r.payload.purge.blobFailures, 1, 'purge section: 1 blob failure');
    });

    await test('(b6) the cron handler runs the purge and reports purgeSwept', async () => {
      const res = fakeRes();
      await cronHandler(fakeReq({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret-68' } }), res);
      eq(res.statusCode, 200, 'cron answers 200');
      assert(res.body && res.body.purgeSwept, 'purgeSwept is in the cron response');
      eq(res.body.purgeSwept.skipped, 1, 'the cron purge step is a same-day no-op');
      eq(res.body.purgeSwept.reason, 'already', 'reason is already');
    });

    await test('(b7) no Blob token + no stub degrades without marking the run', async () => {
      const tomorrow = new Date(NOW + D);
      const r = await releaseDb.sweepPurgeExpiredEvidence({ now: tomorrow });
      eq(r.ran, false, 'the run does not run without a Blob token');
      eq(r.reason, 'blob_not_configured', 'reason is blob_not_configured');
      const run = await purgeRun(tomorrowStr);
      assert(run, 'a run row was opened for tomorrow');
      assert(!run.finished_at, 'tomorrow’s run is NOT marked finished — it retries');
    });

    await test('(b8) the failed D6 delete is retried and purged the next day', async () => {
      failUrls.clear();
      deleteCalls = [];
      const tomorrow = new Date(NOW + D);
      const r = await releaseDb.sweepPurgeExpiredEvidence({ maxRows: 20, now: tomorrow, delBlob: stubDelBlob });
      eq(r.ran, true, 'tomorrow’s run ran');
      eq(r.evidence.purged, 1, 'D6 is purged on the retry');
      eq(r.blobFailures, 0, 'no Blob failure on the retry');
      eq(r.verifications.purged, 0, 'no verification is purged twice');
      assert(deleteCalls.indexOf(eBlob(orow(6), 'video')) >= 0, 'D6 video delete retried');
      const e6 = await evRow(6);
      assert(e6.purged_at, 'D6 now has purged_at');
      eq(e6.storage_ref, '', 'D6 storage_ref is cleared');
      const run = await purgeRun(tomorrowStr);
      assert(run && run.finished_at, 'tomorrow’s run is marked finished');
    });

    await test('(b9) a missing migration degrades to migration_pending', async () => {
      await pool.query('ALTER TABLE purge_runs RENAME TO purge_runs_pr68_tmp');
      try {
        const r = await releaseDb.sweepPurgeExpiredEvidence({ maxRows: 20, delBlob: stubDelBlob });
        eq(r.ran, false, 'the run does not run without migration 016');
        eq(r.reason, 'migration_pending', 'reason is migration_pending');
      } finally {
        await pool.query('ALTER TABLE purge_runs_pr68_tmp RENAME TO purge_runs');
      }
      const check = await pool.query("SELECT to_regclass('public.purge_runs') AS t");
      assert(check.rows[0].t === 'purge_runs', 'purge_runs is restored after the test');
    });
  } finally {
    lib.piGetMe = origPiGetMe;
    try { await cleanAll(); } catch (_) {}
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
(async () => {
  await runSourceSection();
  await runApiSection();
  summary();
})();
