// Jiro — §8 dispute-decide verification harness.
// Run: node test_dispute_decide.js  (from this scratch root; TEST_DATABASE_URL
// must point at the local test Postgres, with TEST_ALLOW_NON_NEON=1)
//
// What it proves (fix-later list §8, 2026-12-01):
//  - POST /api/orders {action:'dispute-decide'} records a manual dispute
//    decision on the server row: status 'decided', decision
//    'refund'|'release'|'partial', the amounts, decided_by_uid,
//    decided_at — and touches NO order row.
//  - Idempotent: re-deciding with the same decision + amounts returns
//    200 alreadyRecorded; a different decision afterwards is 409.
//  - Partial requires BOTH amounts (400 partial_needs_amounts).
//  - Auth: no token -> 401; non-admin -> 403 not_admin; unknown dispute
//    -> 404 dispute_not_found; bad UUID -> 400 bad_dispute_id; bad
//    decision -> 400 bad_decision; bad amount -> 400 bad_decision_amount.
//
// API section guards (same as test_ai_arbitration.js): runs ONLY with
// TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite creates
// only its own throwaway rows (fixed test UUIDs) and deletes them in
// `finally`.
'use strict';

const path = require('path');
const SITE = path.join(__dirname, 'jiro-site');

// Dummy AI key BEFORE requiring any handler (orders.js requires _ai.js).
process.env.AI_API_KEY = 'AIza-test-dummy-key-for-harness-only';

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

// ---------------------------------------------------------------------------
// Test identities (fixed valid UUIDs; nothing here is a real user)
// ---------------------------------------------------------------------------
const BUYER = 'b8b8b8b8-b8b8-4b8b-8b8b-b8b8b8b8b8b8';
const SELLER = 'c8c8c8c8-c8c8-4c8c-8c8c-c8c8c8c8c8c8';
const ADMIN_UID = 'a8a8a8a8-a8a8-4a8a-8a8a-a8a8a8a8a8a8';
const LISTING = 'd8d8d8d8-d8d8-4d8d-8d8d-d8d8d8d8d8d8';
const TOKENS = {
  'token-buyer': { uid: BUYER, username: 'buyer-decide' },
  'token-admin': { uid: ADMIN_UID, username: 'admin-decide' },
};
function oid(n) { return 'd8d00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'e8d00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
function did(n) { return 'f8d00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // disputes.id
const NOW = Date.now();
const H = 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();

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
  process.env.DATABASE_URL = TEST_URL;
  // PR #69: the admin gate is uid-based (PR #54) — allowlist the fixture
  // admin uid before the api files load (same pattern the other suites
  // use). Without this every admin call is 403 not_admin.
  process.env.ADMIN_PI_UIDS = ADMIN_UID;

  // Fake _db.js with the identical shapes, backed by pg (see test_ai_arbitration.js).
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
  lib.piGetMe = async (token) => TOKENS[token] || null;
  const orders = require(SITE + '/api/orders.js');

  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.3.0.' + reqSeq }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  const decide = (token, body) => call(orders, { method: 'POST', token, body: Object.assign({ action: 'dispute-decide' }, body) });
  const decideNoToken = (body) => call(orders, { method: 'POST', body: Object.assign({ action: 'dispute-decide' }, body) });
  async function disputeRow(n) {
    const r = await pool.query('SELECT id, status, decision, decision_release_pi, decision_refund_pi, decided_by_uid, decided_at FROM disputes WHERE id = $1', [did(n)]);
    return r.rows[0] || null;
  }
  async function orderRow(n) {
    const r = await pool.query('SELECT id, status FROM orders WHERE id = $1', [orow(n)]);
    return r.rows[0] || null;
  }

  // ---- cleanup / seed ------------------------------------------------------
  const ids = [1, 2, 3, 4, 5, 6].map(did);
  const oids = [1, 2, 3, 4, 5, 6].map(orow);
  async function cleanAll() {
    await pool.query('DELETE FROM disputes WHERE id = ANY($1)', [ids]);
    await pool.query('DELETE FROM orders WHERE id = ANY($1)', [oids]);
    await pool.query('DELETE FROM listing_media WHERE listing_id = $1', [LISTING]);
    await pool.query('DELETE FROM listings WHERE id = $1', [LISTING]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER, SELLER, ADMIN_UID]]);
  }
  async function seed() {
    await cleanAll();
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER, 'buyer-decide', 'Buyer Decide', false, SELLER, 'seller-decide', 'Seller Decide', true, ADMIN_UID, 'admin-decide', 'Admin Decide', false]);
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query('INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [LISTING, SELLER, 'Test Camera Decide', 'A used test camera', 'Small scratch on the body', 'electronics', 'used', 'testnet']);
      for (let n = 1; n <= 6; n++) {
        await pool.query(
          'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, tracking_carrier, tracking_number) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
          [orow(n), oid(n), BUYER, SELLER, LISTING, 'dispute_open', 'testnet', 'pay-decide-' + n, 102.6, 98, 'TestCarrier', 'TRACK-DECIDE-1']);
        // Dispute 6 is pre-decided (release by admin); 1-5 are open.
        const preDecided = n === 6;
        await pool.query(
          'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, decision, decided_by_uid, deadline_at, decided_at) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING',
          [did(n), orow(n), BUYER, 'damaged item', 'Arrived with a cracked screen, not as described',
           preDecided ? 'decided' : 'open', preDecided ? 'release' : null, preDecided ? ADMIN_UID : null,
           iso(NOW + 72 * H), preDecided ? iso(NOW) : null]);
      }
      // Pre-decided dispute 6 needs its release amount stored (the seed
      // above leaves the amount columns NULL, which is fine for release).
      await pool.query('UPDATE disputes SET decision_release_pi = 98 WHERE id = $1', [did(6)]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  try {
    await seed();

    await test('decide refund on an open dispute records the decision', async () => {
      const r = await decide('token-admin', { disputeId: did(1), decision: 'refund', refundPi: 102.6 });
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok'); eq(r.body.decision, 'refund', 'body decision');
      eq(r.body.alreadyRecorded, false, 'not a replay');
      const row = await disputeRow(1);
      eq(row.status, 'decided', 'status'); eq(row.decision, 'refund', 'decision');
      eq(Number(row.decision_refund_pi), 102.6, 'refund amount');
      eq(row.decision_release_pi, null, 'release is NULL');
      eq(row.decided_by_uid, ADMIN_UID, 'decided_by');
      if (!row.decided_at) throw new Error('decided_at is null');
    });

    await test('idempotent re-decide with the same values returns 200 alreadyRecorded', async () => {
      const before = await disputeRow(1);
      const r = await decide('token-admin', { disputeId: did(1), decision: 'refund', refundPi: 102.6 });
      eq(r.statusCode, 200, 'status'); eq(r.body.alreadyRecorded, true, 'alreadyRecorded');
      const after = await disputeRow(1);
      eq(new Date(after.decided_at).toISOString(), new Date(before.decided_at).toISOString(), 'decided_at unchanged');
      eq(after.status, 'decided', 'still decided');
    });

    await test('a different decision afterwards is 409 already_decided', async () => {
      const r = await decide('token-admin', { disputeId: did(1), decision: 'release', releasePi: 98 });
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'already_decided', 'code');
      const row = await disputeRow(1);
      eq(row.decision, 'refund', 'decision unchanged');
    });

    await test('partial without both amounts is 400 partial_needs_amounts', async () => {
      const r = await decide('token-admin', { disputeId: did(4), decision: 'partial', refundPi: 50 });
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'partial_needs_amounts', 'code');
      const row = await disputeRow(4);
      eq(row.status, 'open', 'still open'); eq(row.decision, null, 'no decision');
    });

    await test('partial with both amounts records both', async () => {
      const r = await decide('token-admin', { disputeId: did(4), decision: 'partial', refundPi: 50, releasePi: 49 });
      eq(r.statusCode, 200, 'status');
      const row = await disputeRow(4);
      eq(row.status, 'decided', 'status'); eq(row.decision, 'partial', 'decision');
      eq(Number(row.decision_refund_pi), 50, 'refund'); eq(Number(row.decision_release_pi), 49, 'release');
    });

    await test('decide release records the release amount only', async () => {
      const r = await decide('token-admin', { disputeId: did(2), decision: 'release', releasePi: 98 });
      eq(r.statusCode, 200, 'status');
      const row = await disputeRow(2);
      eq(row.status, 'decided', 'status'); eq(row.decision, 'release', 'decision');
      eq(Number(row.decision_release_pi), 98, 'release amount');
      eq(row.decision_refund_pi, null, 'refund is NULL');
    });

    await test('non-admin caller is 403 not_admin', async () => {
      const r = await decide('token-buyer', { disputeId: did(3), decision: 'refund', refundPi: 102.6 });
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'not_admin', 'code');
      const row = await disputeRow(3);
      eq(row.status, 'open', 'untouched');
    });

    await test('unknown disputeId is 404 dispute_not_found', async () => {
      const r = await decide('token-admin', { disputeId: 'f8d00000-0000-4000-8000-000000000099', decision: 'refund', refundPi: 102.6 });
      eq(r.statusCode, 404, 'status'); eq(r.body.error, 'dispute_not_found', 'code');
    });

    await test('bad UUID is 400 bad_dispute_id', async () => {
      const r = await decide('token-admin', { disputeId: 'not-a-uuid', decision: 'refund', refundPi: 102.6 });
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_dispute_id', 'code');
    });

    await test('bad decision value is 400 bad_decision', async () => {
      const r = await decide('token-admin', { disputeId: did(3), decision: 'seller-wins', refundPi: 102.6 });
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_decision', 'code');
    });

    await test('bad amount is 400 bad_decision_amount', async () => {
      const r1 = await decide('token-admin', { disputeId: did(3), decision: 'refund', refundPi: -5 });
      eq(r1.statusCode, 400, 'negative status'); eq(r1.body.error, 'bad_decision_amount', 'negative code');
      const r2 = await decide('token-admin', { disputeId: did(3), decision: 'refund', refundPi: 99999 });
      eq(r2.statusCode, 400, 'too-big status'); eq(r2.body.error, 'bad_decision_amount', 'too-big code');
      const r3 = await decide('token-admin', { disputeId: did(3), decision: 'refund' });
      eq(r3.statusCode, 400, 'missing status'); eq(r3.body.error, 'bad_decision_amount', 'missing code');
      const row = await disputeRow(3);
      eq(row.status, 'open', 'still open');
    });

    await test('no token is 401 missing_access_token', async () => {
      const r = await decideNoToken({ disputeId: did(3), decision: 'refund', refundPi: 102.6 });
      eq(r.statusCode, 401, 'status'); eq(r.body.error, 'missing_access_token', 'code');
    });

    await test('deciding does not touch the order row', async () => {
      const r = await decide('token-admin', { disputeId: did(5), decision: 'refund', refundPi: 102.6 });
      eq(r.statusCode, 200, 'status');
      const o = await orderRow(5);
      eq(o.status, 'dispute_open', 'order status unchanged');
      const row = await disputeRow(5);
      eq(row.status, 'decided', 'dispute decided');
    });

    await test('pre-decided dispute: same re-decide 200, different 409', async () => {
      const r1 = await decide('token-admin', { disputeId: did(6), decision: 'release', releasePi: 98 });
      eq(r1.statusCode, 200, 'same status'); eq(r1.body.alreadyRecorded, true, 'alreadyRecorded');
      const r2 = await decide('token-admin', { disputeId: did(6), decision: 'refund', refundPi: 102.6 });
      eq(r2.statusCode, 409, 'different status'); eq(r2.body.error, 'already_decided', 'different code');
    });
  } finally {
    await cleanAll();
    await pool.end();
  }
}

(async () => {
  await runApiSection();
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('FAILURES:'); failures.forEach((f) => console.log(' - ' + f)); }
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('HARNESS CRASH:', e); process.exit(2); });
