// Jiro — PR #73 (v8 audit, P0) regression harness.
// Run: node test_pr73_app_network.js  (from this scratch root; TEST_DATABASE_URL
// must point at the local test Postgres, with TEST_ALLOW_NON_NEON=1)
//
// What it proves (V8-P3 — _db.network() no longer defaults a missing
// APP_NETWORK to 'testnet'):
//  A. Source/unit (no DB): network() THROWS on unset / blank /
//     whitespace-only APP_NETWORK, throws on a misspelled value, returns
//     'testnet' / 'mainnet' on the explicit values (case- and
//     whitespace-tolerant), and the demo-purchase gate fails CLOSED
//     (false, no throw) on unset/bogus and allows on explicit testnet.
//  B. API (Postgres): with APP_NETWORK unset, executeDbPayout throws
//     before any Pi call (no payout row, order untouched) and the
//     release handler answers 502 payout_failed with no Pi payment;
//     the stepped A2U endpoint also refuses 422 wrong_network with the
//     var unset; with APP_NETWORK='mainnet' the legacy a2u path is
//     still refused 422 wrong_network; with explicit APP_NETWORK='testnet'
//     it still pays and records db.network().
//
// API section guards (same as test_pr70_p0_audit.js): runs ONLY with
// TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite creates
// only its own throwaway rows (fixed test UUIDs) and deletes them in
// `finally`.
//
// NOTE (PR #73): this file uses the shared harness (test/_harness.js,
// PR #71) instead of copying the fakeDb / fakeReq blocks inline.
'use strict';

const path = require('path');
const Module = require('module');
const SITE = path.join(__dirname, 'jiro-site');
const harness = require('./test/_harness.js');
const rep = harness.createReporterA();
const ok = rep.ok;
const test = rep.test;
const eq = rep.eq;

// Dummy AI key BEFORE requiring any handler (orders.js requires _ai.js).
process.env.AI_API_KEY = 'test-ai-key-not-real';
process.env.PI_API_KEY = 'test-pi-key-not-real';
process.env.APP_WALLET_SEED = 'test-seed-value';

// ---------------------------------------------------------------------------
// Test identities (fixed valid UUIDs; nothing here is a real user)
// ---------------------------------------------------------------------------
const BUYER = 'b730b730-b730-4730-8730-b730b730b730';
const SELLER = 'c730c730-c730-4730-8730-c730c730c730';
const ADMIN_UID = 'a730a730-a730-4730-8730-a730a730a730';
const LISTING = 'd730d730-d730-4730-8730-d730d730d730';
const TOKENS = {
  'token-buyer': { uid: BUYER, username: 'buyer-pr73' },
  'token-admin': { uid: ADMIN_UID, username: 'admin-pr73' },
};
function oid(n) { return 'd7300000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'e7300000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
const NOW = Date.now();
const H = 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();

// The admin gate is uid-based (PR #54) — _lib.js snapshots
// ADMIN_PI_UIDS at load time, so this must be set BEFORE any api file
// is required (Section A requires _lib.js before the API section runs).
process.env.ADMIN_PI_UIDS = ADMIN_UID;

// ---------------------------------------------------------------------------
// Section A — unit (no DB): the network() contract + the demo gate
// ---------------------------------------------------------------------------
async function runUnitSection() {
  console.log('\n--- A — network() contract (no DB) ---');
  const realDb = require(SITE + '/api/payments/_db.js');
  const lib = require(SITE + '/api/payments/_lib.js');

  // Flip APP_NETWORK for one call, then restore it.
  async function withNetwork(net, fn) {
    const prev = process.env.APP_NETWORK;
    if (net === undefined) delete process.env.APP_NETWORK;
    else process.env.APP_NETWORK = net;
    try { return await fn(); }
    finally {
      if (prev === undefined) delete process.env.APP_NETWORK;
      else process.env.APP_NETWORK = prev;
    }
  }
  function networkThrows(net, label) {
    let threw = null;
    try { realDb.network(); } catch (e) { threw = e; }
    if (!threw) throw new Error(label + ': network() did not throw');
    if (String((threw && threw.message) || '').indexOf('APP_NETWORK') === -1) {
      throw new Error(label + ': throw does not name APP_NETWORK: ' + String(threw.message));
    }
  }

  await test('A1 unset APP_NETWORK throws (no silent testnet default)', async () => {
    await withNetwork(undefined, async () => { networkThrows(undefined, 'unset'); });
  });

  await test('A2 blank APP_NETWORK throws', async () => {
    await withNetwork('', async () => { networkThrows('', 'blank'); });
  });

  await test('A3 whitespace-only APP_NETWORK throws', async () => {
    await withNetwork('   ', async () => { networkThrows('   ', 'whitespace'); });
  });

  await test('A4 misspelled APP_NETWORK throws', async () => {
    await withNetwork('bogus', async () => { networkThrows('bogus', 'bogus'); });
    await withNetwork('testnett', async () => { networkThrows('testnett', 'testnett'); });
  });

  await test('A5 explicit testnet works (case- and whitespace-tolerant)', async () => {
    await withNetwork('testnet', async () => { eq(realDb.network(), 'testnet', 'testnet'); });
    await withNetwork('TESTNET', async () => { eq(realDb.network(), 'testnet', 'TESTNET'); });
    await withNetwork(' testnet ', async () => { eq(realDb.network(), 'testnet', 'padded testnet'); });
  });

  await test('A6 explicit mainnet works (case-tolerant)', async () => {
    await withNetwork('mainnet', async () => { eq(realDb.network(), 'mainnet', 'mainnet'); });
    await withNetwork('MainNet', async () => { eq(realDb.network(), 'mainnet', 'MainNet'); });
  });

  await test('A7 demoPurchasesAllowed() fails CLOSED on unset/bogus, allows on explicit testnet', async () => {
    await withNetwork(undefined, async () => {
      let threw = null;
      let allowed = null;
      try { allowed = lib.demoPurchasesAllowed(); } catch (e) { threw = e; }
      eq(threw, null, 'unset must not throw out of demoPurchasesAllowed');
      eq(allowed, false, 'unset -> NOT allowed (PR #73)');
    });
    await withNetwork('bogus', async () => { eq(lib.demoPurchasesAllowed(), false, 'bogus -> NOT allowed'); });
    await withNetwork('testnet', async () => { eq(lib.demoPurchasesAllowed(), true, 'testnet -> allowed'); });
    await withNetwork('mainnet', async () => { eq(lib.demoPurchasesAllowed(), false, 'mainnet -> NOT allowed'); });
  });
}

// ---------------------------------------------------------------------------
// Section B — API tests against real Postgres
// ---------------------------------------------------------------------------
async function runApiSection() {
  const pool = await harness.openTestPool(rep.state, __dirname, 'API section');
  if (!pool) return;
  // The admin gate is uid-based (PR #54) — allowlist the fixture
  // admin uid before the api files load.
  process.env.ADMIN_PI_UIDS = ADMIN_UID;
  // PR #73 (V8-P3): APP_NETWORK is required — pin it explicitly; the
  // tests that need it unset / mainnet flip it and restore it.
  process.env.APP_NETWORK = 'testnet';

  // Fake pi-backend (a2u.js requires it at call time).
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
  const fakeDb = harness.createFakeDb(pool, realDb, {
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
  });
  harness.installFakeDb(SITE, fakeDb);
  const lib = require(SITE + '/api/payments/_lib.js');
  lib.piGetMe = async (token) => TOKENS[token] || null;
  const release = require(SITE + '/api/payments/release.js');
  const releaseDb = require(SITE + '/api/payments/_release.js');
  const a2u = require(SITE + '/api/payments/a2u.js');

  const http = harness.createHttp({ ipBase: '10.73.0.' });
  const rel = (token, body) => http.call(release, { method: 'POST', token, body });
  const a2uCall = (token, body) => http.call(a2u, { method: 'POST', token, body });

  async function orderRow(n) {
    const r = await pool.query('SELECT id, status FROM orders WHERE id = $1', [orow(n)]);
    return r.rows[0] || null;
  }
  async function payoutsFor(n) {
    const r = await pool.query("SELECT id, kind, amount_pi, recipient_uid, status, pi_payment_id, txid, idempotency_key FROM payouts WHERE order_id = $1 ORDER BY kind, created_at", [orow(n)]);
    return r.rows;
  }

  // Flip APP_NETWORK for one call, then restore it to the suite pin.
  async function withNetwork(net, fn) {
    const prev = process.env.APP_NETWORK;
    if (net === undefined) delete process.env.APP_NETWORK;
    else process.env.APP_NETWORK = net;
    try { return await fn(); }
    finally {
      if (prev === undefined) delete process.env.APP_NETWORK;
      else process.env.APP_NETWORK = prev;
    }
  }

  // ---- cleanup / seed ------------------------------------------------------
  const oids = [1].map(orow);
  async function cleanAll() {
    await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [oids]);
    await pool.query('DELETE FROM payouts WHERE order_id = ANY($1)', [oids]);
    await pool.query('DELETE FROM payouts WHERE kind = $1 AND recipient_uid = $2', ['a2u', SELLER]);
    await pool.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [oids]);
    await pool.query('DELETE FROM orders WHERE id = ANY($1)', [oids]);
    await pool.query('DELETE FROM listing_media WHERE listing_id = $1', [LISTING]);
    await pool.query('DELETE FROM listings WHERE id = $1', [LISTING]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER, SELLER, ADMIN_UID]]);
  }
  async function seed() {
    await cleanAll();
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER, 'buyer-pr73', 'Buyer PR73', false, SELLER, 'seller-pr73', 'Seller PR73', true, ADMIN_UID, 'admin-pr73', 'Admin PR73', false]);
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query('INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [LISTING, SELLER, 'Test Camera 73', 'A used test camera', 'Small scratch on the body', 'electronics', 'used', 'testnet']);
      await pool.query(
        'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, tracking_carrier, tracking_number) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
        [orow(1), oid(1), BUYER, SELLER, LISTING, 'escrow_paid', 'testnet', 'test-seed:pr73-1', 102.6, 98, 'TestCarrier', 'TRACK-PR73-1']);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  try {
    await seed();

    // ---- B. V8-P3 — missing APP_NETWORK fails closed on money paths ----
    await test('B1 executeDbPayout with APP_NETWORK unset throws before any Pi call', async () => {
      await withNetwork(undefined, async () => {
        let payCalls = 0;
        let threw = null;
        try {
          await releaseDb.executeDbPayout({
            kind: 'a2u', amount: 1, recipientUid: SELLER, memo: 'A2U test',
            attemptId: 'a73d0000-0000-4000-8000-000000000001',
            pay: async () => { payCalls++; return { paymentId: 'pay-must-not-exist', txid: 'tx-must-not-exist' }; },
          });
        } catch (e) { threw = e; }
        if (!threw) throw new Error('executeDbPayout did not throw with APP_NETWORK unset');
        if (String((threw && threw.message) || '').indexOf('APP_NETWORK') === -1) {
          throw new Error('throw does not name APP_NETWORK: ' + String(threw.message));
        }
        eq(payCalls, 0, 'pay stub never called');
        const rows = await pool.query("SELECT id FROM payouts WHERE kind = 'a2u' AND recipient_uid = $1 AND amount_pi = 1", [SELLER]);
        eq(rows.rows.length, 0, 'no a2u payout row written');
      });
    });

    await test('B2 release handler kind a2u with APP_NETWORK unset is 422 wrong_network, never pays', async () => {
      await withNetwork(undefined, async () => {
        const before = FakePi.created.length;
        const r = await rel('token-admin', { kind: 'a2u', amount: 1, uid: SELLER, memo: 'Jiro A2U test' });
        eq(r.statusCode, 422, 'status'); eq(r.body.error, 'wrong_network', 'code');
        eq(FakePi.created.length, before, 'no Pi payment created');
        const rows = await pool.query("SELECT id FROM payouts WHERE kind = 'a2u' AND recipient_uid = $1 AND amount_pi = 1", [SELLER]);
        eq(rows.rows.length, 0, 'no a2u payout row written');
      });
    });

    await test('B3 release handler kind release with APP_NETWORK unset is 502 payout_failed, moves no money', async () => {
      await withNetwork(undefined, async () => {
        const before = FakePi.created.length;
        const r = await rel('token-admin', {
          kind: 'release', serverOrderId: oid(1), amount: 98,
          memo: 'Jiro release: Test Camera 73',
          origPaymentId: 'test-seed:pr73-1', listingId: LISTING,
        });
        eq(r.statusCode, 502, 'status'); eq(r.body.error, 'payout_failed', 'code');
        if (String(r.body.detail || '').indexOf('APP_NETWORK') === -1) {
          throw new Error('admin detail does not name APP_NETWORK: ' + String(r.body.detail));
        }
        eq(FakePi.created.length, before, 'no Pi payment created');
        const o = await orderRow(1); eq(o.status, 'escrow_paid', 'order STILL escrow_paid');
        const pays = await payoutsFor(1);
        eq(pays.length, 0, 'no payout rows written');
      });
    });

    await test('B4 stepped A2U create with APP_NETWORK unset is 422 wrong_network', async () => {
      await withNetwork(undefined, async () => {
        const before = FakePi.created.length;
        const r = await a2uCall('token-admin', { step: 'create', amount: 1, memo: 'A2U test', uid: SELLER });
        eq(r.statusCode, 422, 'status'); eq(r.body.error, 'wrong_network', 'code');
        eq(FakePi.created.length, before, 'no Pi payment created');
      });
    });

    await test('B5 executeDbPayout kind a2u on explicit mainnet is still refused before any Pi call', async () => {
      await withNetwork('mainnet', async () => {
        let payCalls = 0;
        const r = await releaseDb.executeDbPayout({
          kind: 'a2u', amount: 1, recipientUid: SELLER, memo: 'A2U test',
          attemptId: 'a73d0000-0000-4000-8000-000000000002',
          pay: async () => { payCalls++; return { paymentId: 'pay-must-not-exist', txid: 'tx-must-not-exist' }; },
        });
        eq(r.outcome, 'skipped', 'outcome'); eq(r.reason, 'wrong_network', 'reason');
        eq(payCalls, 0, 'pay stub never called');
      });
    });

    await test('B6 kind a2u on explicit testnet still pays and records db.network()', async () => {
      // The daily total is shared with every other suite in this DB
      // (PR #70's C3 + PR #72's E4 leave completed 1-Pi A2U rows
      // behind), so the cap assertions below are relative to the
      // total before this call.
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
  } finally {
    await cleanAll();
    await pool.end();
    Module._load = origLoad;
  }
}

(async () => {
  await runUnitSection();
  await runApiSection();
  harness.printSummary(rep.state, 'PR73');
  process.exit(rep.state.failed ? 1 : 0);
})().catch((e) => { console.error('HARNESS CRASH:', e); process.exit(2); });
