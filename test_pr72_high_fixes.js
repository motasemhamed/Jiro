// Jiro — PR #72 (v7 audit leftovers, High) regression harness.
// Run: node test_pr72_high_fixes.js  (from this scratch root; TEST_DATABASE_URL
// must point at the local test Postgres, with TEST_ALLOW_NON_NEON=1)
//
// What it proves:
//  D. V8-P1 — the legacy single-leg partial kinds are GONE: a release.js
//     call with kind 'partial_seller' or 'partial_buyer' from dispute_open
//     is refused with 400 bad_payout_request — no money moves, the order
//     stays dispute_open, the dispute stays open, no payout row is written.
//     The same refusal holds one layer down: executeDbPayout called
//     directly with either old kind returns failed/bad_payout_request
//     without touching Pi or the DB. The atomic kind 'partial' still
//     settles both legs in one call (production behaviour unchanged).
//  E. V8-P2 — the legacy kind:"a2u" path in release.js is Testnet-gated:
//     off-testnet it is refused with 422 wrong_network and never pays
//     (handler level, and defensively inside executeDbPayout with a pay
//     stub that must never be called). On testnet it still pays and the
//     row records db.network(). The daily cap fails closed without a DB:
//     lib.checkA2UDailyCap throws instead of returning unenforced:true.
//
// API section guards (same as test_pr70_p0_audit.js): runs ONLY with
// TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite creates
// only its own throwaway rows (fixed test UUIDs) and deletes them in
// `finally`.
//
// NOTE (PR #72): the harness below (fakeDb, fakeReq/fakeRes, FakePi) is
// copied inline from test_pr70_p0_audit.js, as in every earlier suite.
// PR #71 is extracting a shared harness (test/_harness.js); this file
// should be absorbed into it when that lands, not extended inline.
'use strict';

const path = require('path');
const Module = require('module');
const SITE = path.join(__dirname, 'jiro-site');

// Dummy AI key BEFORE requiring any handler (orders.js requires _ai.js).
process.env.AI_API_KEY = 'test-ai-key-not-real';
process.env.PI_API_KEY = 'test-pi-key-not-real';
process.env.APP_WALLET_SEED = 'test-seed-value';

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
const BUYER = 'b720b720-b720-4720-8720-b720b720b720';
const SELLER = 'c720c720-c720-4720-8720-c720c720c720';
const ADMIN_UID = 'a720a720-a720-4720-8720-a720a720a720';
const LISTING = 'd720d720-d720-4720-8720-d720d720d720';
const TOKENS = {
  'token-buyer': { uid: BUYER, username: 'buyer-pr72' },
  'token-admin': { uid: ADMIN_UID, username: 'admin-pr72' },
};
function oid(n) { return 'd7200000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'e7200000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
function did(n) { return 'f7200000-0000-4000-8000-' + String(n).padStart(12, '0'); } // disputes.id
const NOW = Date.now();
const H = 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// Section D/E — API tests against real Postgres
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
  // The admin gate is uid-based (PR #54) — allowlist the fixture
  // admin uid before the api files load.
  process.env.ADMIN_PI_UIDS = ADMIN_UID;
  // PR #73 (V8-P3): APP_NETWORK is required — no silent testnet default
  // any more. Pin it explicitly for this suite.
  process.env.APP_NETWORK = 'testnet';

  // Fake pi-backend (a2u.js requires it at call time; the release
  // handler never reaches it for test-seed orders, which dry-run).
  class FakePi {
    constructor(apiKey, seed) { this.apiKey = apiKey; this.seed = seed; }
    async createPayment({ amount, memo, metadata, uid }) {
      const id = 'pay-a2u-' + (++FakePi.n);
      FakePi.created.push({ id, amount, memo, metadata, uid });
      return id;
    }
    async submitPayment(id) { return 'txid-' + id; }
    async completePayment(id, txid) { return { status: { transaction_verified: true, developer_completed: true } }; }
    async getIncompleteServerPayments() { return []; }
  }
  FakePi.created = []; FakePi.n = 0;
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'pi-backend') return FakePi;
    return origLoad.apply(this, arguments);
  };

  // Fake _db.js with the identical shapes, backed by pg.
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
    // lib.dbLoadOrderForPayout (release.js test-seed path) calls
    // payoutLedgerTotal on dbm(). The real module's version goes
    // through the Neon HTTP driver, which cannot talk to the local
    // test Postgres — so the fake implements the same contract (the
    // same SQL function) over the pg pool.
    payoutLedgerTotal: async (origPaymentId) => {
      const r = await pool.query('SELECT payout_ledger_total($1, $2) AS total', [origPaymentId, realDb.network()]);
      return Number((r.rows[0] && r.rows[0].total) || 0);
    },
    sellerTotalSalesDb: async (sellerUid) => {
      const r = await pool.query('SELECT seller_total_sales($1, $2) AS total', [sellerUid, realDb.network()]);
      return Number((r.rows[0] && r.rows[0].total) || 0);
    },
    recordPayout: async (dbOrTx, row) => {
      const rows = await dbOrTx.query(
        'INSERT INTO payouts (order_id, orig_payment_id, kind, amount_pi, recipient_uid, idempotency_key, pi_payment_id, txid, status, attempt_id, network, result) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb) RETURNING id',
        [row.orderId || null, row.origPaymentId, row.kind, row.amount, row.recipientUid, row.idempotencyKey, row.piPaymentId || null, row.txid || null, row.status || 'pending', row.attemptId || null, realDb.network(), row.result ? JSON.stringify(row.result) : null]
      );
      return rows[0].id;
    },
  };
  const dbPath = require.resolve(SITE + '/api/payments/_db.js');
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
  const lib = require(SITE + '/api/payments/_lib.js');
  lib.piGetMe = async (token) => TOKENS[token] || null;
  const release = require(SITE + '/api/payments/release.js');
  const releaseDb = require(SITE + '/api/payments/_release.js');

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
  const rel = (token, body) => call(release, { method: 'POST', token, body });
  async function orderRow(n) {
    const r = await pool.query('SELECT id, status FROM orders WHERE id = $1', [orow(n)]);
    return r.rows[0] || null;
  }
  async function disputeRow(n) {
    const r = await pool.query('SELECT id, status FROM disputes WHERE id = $1', [did(n)]);
    return r.rows[0] || null;
  }
  async function payoutsFor(n) {
    const r = await pool.query("SELECT id, kind, amount_pi, recipient_uid, status, pi_payment_id, txid, idempotency_key FROM payouts WHERE order_id = $1 ORDER BY kind, created_at", [orow(n)]);
    return r.rows;
  }
  function legacyBody(n, kind, amount) {
    return {
      kind: kind, orderId: '72-' + n, amount: amount,
      memo: 'Jiro ' + kind + ': Test Camera 72',
      origPaymentId: 'test-seed:pr72-' + n,
      serverOrderId: oid(n), listingId: LISTING,
    };
  }

  // ---- cleanup / seed ------------------------------------------------------
  const oids = [1, 2, 3, 4, 5].map(orow);
  const dIds = [1, 2, 3, 4, 5].map(did);
  async function cleanAll() {
    await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [oids]);
    await pool.query('DELETE FROM payouts WHERE order_id = ANY($1)', [oids]);
    await pool.query('DELETE FROM payouts WHERE kind = $1 AND recipient_uid = $2', ['a2u', SELLER]);
    await pool.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [oids]);
    await pool.query('DELETE FROM disputes WHERE id = ANY($1)', [dIds]);
    // admin_audit is append-only (migration 014 trigger): disable the
    // trigger to remove this suite's own rows, then re-enable it.
    await pool.query('ALTER TABLE admin_audit DISABLE TRIGGER trg_admin_audit_append_only');
    try {
      await pool.query('DELETE FROM admin_audit WHERE target_type = $1 AND target_id = ANY($2)', ['dispute', dIds]);
    } finally {
      await pool.query('ALTER TABLE admin_audit ENABLE TRIGGER trg_admin_audit_append_only');
    }
    await pool.query('DELETE FROM orders WHERE id = ANY($1)', [oids]);
    await pool.query('DELETE FROM listing_media WHERE listing_id = $1', [LISTING]);
    await pool.query('DELETE FROM listings WHERE id = $1', [LISTING]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER, SELLER, ADMIN_UID]]);
  }
  async function seed() {
    await cleanAll();
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER, 'buyer-pr72', 'Buyer PR72', false, SELLER, 'seller-pr72', 'Seller PR72', true, ADMIN_UID, 'admin-pr72', 'Admin PR72', false]);
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query('INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [LISTING, SELLER, 'Test Camera 72', 'A used test camera', 'Small scratch on the body', 'electronics', 'used', 'testnet']);
      for (let n = 1; n <= 5; n++) {
        await pool.query(
          'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, tracking_carrier, tracking_number) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
          [orow(n), oid(n), BUYER, SELLER, LISTING, 'dispute_open', 'testnet', 'test-seed:pr72-' + n, 102.6, 98, 'TestCarrier', 'TRACK-PR72-1']);
        await pool.query(
          'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, deadline_at) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING',
          [did(n), orow(n), BUYER, 'damaged item', 'Arrived with a cracked screen, not as described', 'open', iso(NOW + 72 * H)]);
      }
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  try {
    await seed();

    // ---- D. V8-P1 — legacy partial kinds are refused ----
    await test('D1 partial_seller from dispute_open is 400, moves no money, finalises nothing', async () => {
      const before = FakePi.created.length;
      const r = await rel('token-admin', legacyBody(1, 'partial_seller', 68.6));
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_payout_request', 'code');
      eq(FakePi.created.length, before, 'no Pi payment created');
      const o = await orderRow(1); eq(o.status, 'dispute_open', 'order STILL dispute_open');
      const d = await disputeRow(1); eq(d.status, 'open', 'dispute STILL open');
      const pays = await payoutsFor(1);
      eq(pays.length, 0, 'no payout rows written');
    });

    await test('D2 partial_buyer from dispute_open is 400, moves no money, finalises nothing', async () => {
      const before = FakePi.created.length;
      const r = await rel('token-admin', legacyBody(2, 'partial_buyer', 30));
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_payout_request', 'code');
      eq(FakePi.created.length, before, 'no Pi payment created');
      const o = await orderRow(2); eq(o.status, 'dispute_open', 'order STILL dispute_open');
      const d = await disputeRow(2); eq(d.status, 'open', 'dispute STILL open');
      const pays = await payoutsFor(2);
      eq(pays.length, 0, 'no payout rows written');
    });

    await test('D3 a non-admin caller gets the same 400 (the kind gate precedes auth)', async () => {
      const r = await rel('token-buyer', legacyBody(3, 'partial_seller', 68.6));
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_payout_request', 'code');
      const o = await orderRow(3); eq(o.status, 'dispute_open', 'order untouched');
      const pays = await payoutsFor(3);
      eq(pays.length, 0, 'no payout rows written');
    });

    await test('D4 executeDbPayout refuses partial_seller directly (defence in depth)', async () => {
      let payCalls = 0;
      const r = await releaseDb.executeDbPayout({
        serverOrderId: oid(4), kind: 'partial_seller', amount: 68.6,
        recipientUid: SELLER, memo: 'Jiro partial_seller: Test Camera 72',
        toStatus: 'resolved_partial', actorUid: ADMIN_UID, actorRole: 'admin',
        pay: async () => { payCalls++; return { paymentId: 'pay-must-not-exist', txid: 'tx-must-not-exist' }; },
      });
      eq(r.outcome, 'failed', 'outcome'); eq(r.reason, 'bad_payout_request', 'reason');
      eq(payCalls, 0, 'pay stub never called');
      const o = await orderRow(4); eq(o.status, 'dispute_open', 'order STILL dispute_open');
      const pays = await payoutsFor(4);
      eq(pays.length, 0, 'no payout rows written');
    });

    await test('D5 executeDbPayout refuses partial_buyer directly (defence in depth)', async () => {
      let payCalls = 0;
      const r = await releaseDb.executeDbPayout({
        serverOrderId: oid(4), kind: 'partial_buyer', amount: 30,
        recipientUid: BUYER, memo: 'Jiro partial_buyer: Test Camera 72',
        toStatus: 'resolved_partial', actorUid: ADMIN_UID, actorRole: 'admin',
        pay: async () => { payCalls++; return { paymentId: 'pay-must-not-exist', txid: 'tx-must-not-exist' }; },
      });
      eq(r.outcome, 'failed', 'outcome'); eq(r.reason, 'bad_payout_request', 'reason');
      eq(payCalls, 0, 'pay stub never called');
      const o = await orderRow(4); eq(o.status, 'dispute_open', 'order STILL dispute_open');
      const pays = await payoutsFor(4);
      eq(pays.length, 0, 'no payout rows written');
    });

    await test('D6 the atomic kind partial still settles both legs (behaviour unchanged)', async () => {
      const r = await rel('token-admin', {
        kind: 'partial', orderId: '72-5', amount: 30,
        memo: 'Jiro partial: Test Camera 72',
        origPaymentId: 'test-seed:pr72-5',
        serverOrderId: oid(5), listingId: LISTING, disputeId: did(5),
      });
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      eq(Number(r.body.payout.refundPi), 30, 'refundPi');
      eq(Number(r.body.payout.releasePi), 68.6, 'releasePi');
      const o = await orderRow(5); eq(o.status, 'resolved_partial', 'order resolved_partial');
      const d = await disputeRow(5); eq(d.status, 'decided', 'dispute decided');
      const pays = await payoutsFor(5);
      eq(pays.length, 2, 'two payout rows');
    });

    // ---- E. V8-P2 — legacy a2u is Testnet-gated, cap fails closed ----
    await test('E1 kind a2u on mainnet is 422 wrong_network and never pays', async () => {
      process.env.APP_NETWORK = 'mainnet';
      try {
        const before = FakePi.created.length;
        const r = await rel('token-admin', { kind: 'a2u', amount: 1, uid: SELLER, memo: 'Jiro A2U test' });
        eq(r.statusCode, 422, 'status'); eq(r.body.error, 'wrong_network', 'code');
        eq(FakePi.created.length, before, 'no Pi payment created');
        const rows = await pool.query("SELECT id FROM payouts WHERE kind = 'a2u' AND recipient_uid = $1 AND amount_pi = 1", [SELLER]);
        eq(rows.rows.length, 0, 'no a2u payout row written');
      } finally { process.env.APP_NETWORK = 'testnet'; }
    });

    await test('E2 kind a2u on mainnet as non-admin is still 403 (auth precedes the gate)', async () => {
      process.env.APP_NETWORK = 'mainnet';
      try {
        const r = await rel('token-buyer', { kind: 'a2u', amount: 1, uid: SELLER, memo: 'Jiro A2U test' });
        eq(r.statusCode, 403, 'status'); eq(r.body.error, 'admin_only', 'code');
      } finally { process.env.APP_NETWORK = 'testnet'; }
    });

    await test('E3 executeDbPayout refuses kind a2u off-testnet before any Pi call', async () => {
      process.env.APP_NETWORK = 'mainnet';
      try {
        let payCalls = 0;
        const r = await releaseDb.executeDbPayout({
          kind: 'a2u', amount: 1, recipientUid: SELLER, memo: 'A2U test',
          attemptId: 'a72d0000-0000-4000-8000-000000000001',
          pay: async () => { payCalls++; return { paymentId: 'pay-must-not-exist', txid: 'tx-must-not-exist' }; },
        });
        eq(r.outcome, 'skipped', 'outcome'); eq(r.reason, 'wrong_network', 'reason');
        eq(payCalls, 0, 'pay stub never called');
      } finally { process.env.APP_NETWORK = 'testnet'; }
    });

    await test('E4 kind a2u on testnet still pays and records db.network()', async () => {
      // The daily total is shared with every other suite in this DB
      // (PR #70's C3 leaves a completed 1-Pi A2U row behind), so the
      // cap assertions below are relative to the total before this call.
      const beforeTotal = await lib.a2uDailyTotal();
      if (beforeTotal + 1 > 10) throw new Error('precondition: the A2U daily cap is already full (' + beforeTotal + ' Pi used)');
      const before = FakePi.created.length;
      const attemptId = require('crypto').randomUUID();
      const r = await rel('token-admin', { kind: 'a2u', amount: 1, uid: SELLER, memo: 'A2U test', attemptId });
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      eq(FakePi.created.length, before + 1, 'exactly one Pi payment created');
      const row = await pool.query("SELECT kind, amount_pi, status, network, orig_payment_id FROM payouts WHERE kind = 'a2u' AND idempotency_key = $1", ['a2u:' + SELLER + ':1:A2U test:' + attemptId]);
      if (!row.rows[0]) throw new Error('no a2u payouts row');
      eq(row.rows[0].status, 'completed', 'row completed');
      eq(row.rows[0].network, 'testnet', 'row network is db.network()');
      eq(Number(row.rows[0].amount_pi), 1, 'row amount');
      // The completed row feeds the daily cap: one more Pi over the
      // remaining allowance is refused, and the total moved by exactly 1.
      const cap = await lib.checkA2UDailyCap(10 - beforeTotal);
      eq(cap.ok, false, 'one Pi over the remaining allowance is refused');
      eq(cap.total, beforeTotal + 1, 'cap total moved by exactly 1 Pi');
    });

    await test('E5 checkA2UDailyCap without a DB throws (fail-closed, no unenforced:true)', async () => {
      const saved = process.env.DATABASE_URL;
      try {
        delete process.env.DATABASE_URL;
        let threw = null;
        try { await lib.checkA2UDailyCap(1); } catch (e) { threw = e; }
        if (!threw) throw new Error('checkA2UDailyCap did not throw without a DB');
        if (String((threw && threw.message) || '').indexOf('unenforced') === -1) {
          throw new Error('throw does not name the unenforced cap: ' + String(threw.message));
        }
      } finally {
        if (saved) process.env.DATABASE_URL = saved;
      }
    });
  } finally {
    await cleanAll();
    await pool.end();
    Module._load = origLoad;
  }
}

(async () => {
  await runApiSection();
  console.log('\nPR72: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('FAILURES:'); failures.forEach((f) => console.log(' - ' + f)); }
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('HARNESS CRASH:', e); process.exit(2); });
