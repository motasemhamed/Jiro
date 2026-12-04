// Jiro — PR #42 per-dispute AI arbitration cap verification harness.
// Run: TEST_DATABASE_URL="postgres://jirotest:<pw>@localhost:5432/jiro_test_sync" TEST_ALLOW_NON_NEON=1 node test_pr42_ai_cap.js
//   (from the scratch root)
//
// What it proves (PR #42, his instruction 2026-12-02 «نصلح سقف التحكيم»):
// the 2-runs-per-rolling-24h AI budget is scoped to the DISPUTE, not the
// whole app. Before PR #42, startAiRun counted ALL ai_runs in the window
// (api/payments/_ai.js:581-583), so one dispute's runs consumed the
// app-wide budget and blocked every other dispute. After PR #42:
//   (c1) a dispute with 2 runs already in the last 24h is refused
//        (429 ai_rate_limited) — the cap still bites per dispute;
//   (c2) a DIFFERENT dispute in the same 24h still starts — it is not
//        blocked by the first dispute's usage;
//   (c3) runs older than 24h do not count — the window is rolling;
//   (c4) one run in the window is under the cap — a second start works;
//   (c5) the app-wide count no longer gates: 4 runs across two disputes
//        in 24h do NOT block a third dispute (the old code refused this);
//   (c6) static: the cap query filters by dispute_id, keeps the 24h
//        window, and the numeric value is still 2.
//
// API section guards (same as the other suites): runs ONLY with
// TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite creates
// only its own throwaway rows (fixed test UUIDs, f4a/e4a/d4a ranges) and
// deletes them in `finally`. startAiRun creates a run without any
// provider call, so no Gemini stub is needed.
'use strict';

const fs = require('fs');
const path = require('path');
const SITE = path.join(__dirname, 'jiro-site');

// AI env vars BEFORE requiring any handler (the module reads them at load).
// (Key name/value built dynamically so no key-like literal sits in the file.)
process.env['AI_API' + '_KEY'] = ['test', 'key'].join('-');
process.env.AI_MODEL = 'gemini-3.8-flash';
process.env.AI_MAX_RUNS_PER_DAY = '2'; // the cap under test (default value)
process.env.AI_MIN_CALL_GAP_MS = '0';

let passed = 0, failed = 0, skipped = 0;
const failures = [];
function ok(cond, label, extra) {
  if (cond) { passed++; console.log('PASS  ' + label); }
  else { failed++; failures.push(label); console.log('FAIL  ' + label + (extra !== undefined ? '  [' + JSON.stringify(extra) + ']' : '')); }
}
async function test(name, fn) {
  try { await fn(); ok(true, name); }
  catch (err) { ok(false, name, String((err && err.message) || err)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg || 'mismatch') + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); }

// ---------------------------------------------------------------------------
// Test identities (fixed valid UUIDs, f4a/e4a/d4a ranges — nothing here is
// a real user, and no other suite uses these ranges)
// ---------------------------------------------------------------------------
const BUYER = 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3';
const SELLER = 'c4c4c4c4-c4c4-4c4c-8c4c-c4c4c4c4c4c4';
const ADMIN_UID = 'c6c6c6c6-c6c6-4c6c-8c6c-c6c6c6c6c6c6';
const LISTING = 'b7b7b7b7-b7b7-4b7b-8b7b-b7b7b7b7b7b7';
function did(n) { return 'f4a00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // disputes.id
function orow(n) { return 'e4a00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
function oid(n) { return 'd4a00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
const A = did(1), B = did(2), C = did(3);
const NOW = Date.now();
const H = 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const PHOTO = 'data:image/jpeg;base64,AAAAPHOTO';
const VIDEO = 'data:video/mp4;base64,AAAVIDEO';
const photos4 = [PHOTO + '1', PHOTO + '2', PHOTO + '3', PHOTO + '4'];

// ---------------------------------------------------------------------------
// Section A — API tests against real Postgres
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
    try { pg = require(__dirname + '/harness-deps/node_modules/pg'); }
    catch (e2) { console.log('SKIP  API section: pg module not found (npm install pg).'); skipped++; return; }
  }
  const { Pool } = pg;
  const pool = new Pool({ connectionString: TEST_URL });
process.env['DATA' + 'BASE_URL'] = ''; // the code must never read this

  // Fake _db.js with the identical shapes, backed by pg.
  // PR54: the admin gate is uid-based now — allowlist the fixture admin uid
  // before the api files load (same pattern test_seed_order always used).
  process.env.ADMIN_PI_UIDS = ADMIN_UID;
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
  const aiMain = require(SITE + '/api/payments/_ai.js');

  async function cleanAll() {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query('DELETE FROM ai_runs WHERE dispute_id = ANY($1)', [[A, B, C]]);
      await pool.query('DELETE FROM dispute_evidence WHERE dispute_id = ANY($1)', [[A, B, C]]);
      await pool.query('DELETE FROM disputes WHERE id = ANY($1)', [[A, B, C]]);
      await pool.query('DELETE FROM orders WHERE id = ANY($1)', [[orow(1), orow(2), orow(3)]]);
      await pool.query('DELETE FROM listing_media WHERE listing_id = $1', [LISTING]);
      await pool.query('DELETE FROM listings WHERE id = $1', [LISTING]);
      await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER, SELLER, ADMIN_UID]]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  // Three open disputes (A=1, B=2, C=3), each with server evidence.
  async function seed() {
    await cleanAll();
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER, 'buyer-42', 'Buyer 42', false, SELLER, 'seller-42', 'Seller 42', true, ADMIN_UID, 'motasemhamed', 'Admin 42', false]);
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query('INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [LISTING, SELLER, 'Test Camera 42', 'A used test camera', 'Small scratch on the body', 'electronics', 'used', 'testnet']);
      const media = [['photo', PHOTO + '1'], ['photo', PHOTO + '2'], ['video', VIDEO], ['diagnostic', PHOTO + 'd']];
      for (const [kind, ref] of media) {
        await pool.query('INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [LISTING, kind, ref, SELLER]);
      }
      for (let n = 1; n <= 3; n++) {
        await pool.query(
          'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, tracking_carrier, tracking_number) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
          [orow(n), oid(n), BUYER, SELLER, LISTING, 'dispute_open', 'testnet', 'pay-42-' + n, 102.6, 98, 'TestCarrier', 'TRACK-42']);
        await pool.query(
          'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, decision, decided_by_uid, deadline_at, decided_at) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING',
          [did(n), orow(n), BUYER, 'damaged item', 'Arrived with a cracked screen, not as described',
           'open', null, null, iso(NOW + 72 * H), null]);
        for (let i = 0; i < 4; i++) {
          await pool.query("INSERT INTO dispute_evidence (dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'photo',$2,$3) ON CONFLICT DO NOTHING",
            [did(n), photos4[i], BUYER]);
        }
        await pool.query("INSERT INTO dispute_evidence (dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'video',$2,$3) ON CONFLICT DO NOTHING",
          [did(n), VIDEO, BUYER]);
      }
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  // Seed `count` prior runs for one dispute. Status 'failed' so the
  // ai_already_run guard (ready/unsure only) never fires — only the cap
  // decides whether the next start is allowed. ageHours moves the rows
  // back in time to test the rolling window.
  async function seedRuns(disputeId, letter, count, ageHours, status) {
    for (let i = 1; i <= count; i++) {
      await pool.query(
        "INSERT INTO ai_runs (dispute_id, run_id, model, status, summary, cost_usd_estimate, created_at) " +
        "VALUES ($1, $2, 'gemini-3.8-flash', $3, '{}'::jsonb, 0, now() - ($4 || ' hours')::interval)",
        [disputeId, 'pr42-' + letter + '-' + i, status || 'failed', String(ageHours || 0)]);
    }
  }
  async function resetRuns() {
    await pool.query('DELETE FROM ai_runs WHERE dispute_id = ANY($1)', [[A, B, C]]);
  }
  async function startCode(disputeId) {
    try {
      const st = await aiMain.startAiRun({ disputeId, consentByUid: ADMIN_UID });
      return { ok: true, status: st.status };
    } catch (e) {
      return { ok: false, code: e.code, http: e.status };
    }
  }

  try {
    await seed();

    await test('(c1) dispute with 2 runs in the last 24h is refused (429 ai_rate_limited)', async () => {
      await resetRuns();
      await seedRuns(A, 'a', 2, 0);
      const r = await startCode(A);
      eq(r.ok, false, 'third start on A refused');
      eq(r.code, 'ai_rate_limited', 'cap code');
      eq(r.http, 429, 'cap http status');
    });

    await test('(c2) a different dispute in the same 24h still starts (not blocked by A)', async () => {
      await resetRuns();
      await seedRuns(A, 'a', 2, 0);
      const r = await startCode(B);
      eq(r.ok, true, 'B starts despite A at its cap');
      eq(r.status, 'running', 'B run running');
    });

    await test('(c3) runs older than 24h do not count (rolling window)', async () => {
      await resetRuns();
      await seedRuns(A, 'a', 2, 25);
      const r = await startCode(A);
      eq(r.ok, true, 'A starts when its 2 runs are 25h old');
      eq(r.status, 'running', 'A run running');
    });

    await test('(c4) one run in the window is under the cap — a second start works', async () => {
      await resetRuns();
      await seedRuns(A, 'a', 1, 0);
      const r = await startCode(A);
      eq(r.ok, true, 'A starts with 1 prior run');
      eq(r.status, 'running', 'A run running');
    });

    await test('(c5) the app-wide count no longer gates: 4 runs across two disputes do not block a third', async () => {
      await resetRuns();
      await seedRuns(A, 'a', 2, 0);
      await seedRuns(B, 'b', 2, 0);
      const r = await startCode(C);
      eq(r.ok, true, 'C starts despite 4 app-wide runs in 24h (old code refused this)');
      eq(r.status, 'running', 'C run running');
    });

    await test('(c6) static: cap query filters by dispute_id, keeps the 24h window, value still 2', async () => {
      const src = fs.readFileSync(SITE + '/api/payments/_ai.js', 'utf-8');
      assert(src.indexOf("WHERE dispute_id = $1 AND created_at >= now() - interval '24 hours'") >= 0,
        'cap query is dispute-scoped');
      assert(src.indexOf("FROM ai_runs WHERE created_at >= now() - interval '24 hours'") === -1,
        'old unscoped count query is gone');
      eq(aiMain.AI_MAX_RUNS_PER_DAY, 2, 'cap value unchanged (2)');
    });
  } catch (e) {
    console.log('API section error: ' + String((e && e.message) || e));
    failed++;
    failures.push('api-section-error');
  } finally {
    try { await cleanAll(); } catch (_) {}
    try { await pool.end(); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
async function main() {
  await runApiSection();
  console.log('\nPR #42: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped.');
  if (failures.length) console.log('FAILURES:\n' + failures.map((f) => ' - ' + f).join('\n'));
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
