// Jiro — PR #70 (v7 audit P0) regression harness.
// Run: node test_pr70_p0_audit.js  (from this scratch root; TEST_DATABASE_URL
// must point at the local test Postgres, with TEST_ALLOW_NON_NEON=1)
//
// What it proves:
//  A. H-2 atomic partial settlement (release.js kind 'partial' +
//     _release.js executeAtomicPartial): ONE call pays BOTH legs (buyer
//     refund + seller share, both computed on the server), moves the
//     order dispute_open -> resolved_partial ONCE, and records the
//     dispute decision — in one finalize transaction. A replay returns
//     the stored result (never a second payment). Admin-only; bad
//     amounts / unknown or foreign disputes are refused.
//  B. H-2 atomicity, unit-level (executeAtomicPartial + pay stub): a
//     seller-leg Pi failure AFTER the buyer leg paid leaves the order
//     dispute_open and the dispute open (the old two-call flow had
//     already finalised the buyer leg, trapping the seller's share);
//     the retry resumes the SAME buyer payment via Pi and pays the
//     seller leg, then finalises both.
//  C. M-4 A2U network gate (a2u.js): create/submit/complete are refused
//     with 422 wrong_network unless the server network is testnet
//     (fail-closed); the read-only status step is unaffected; the
//     completed A2U payouts row records db.network(), not a literal.
//
// API section guards (same as test_dispute_decide.js): runs ONLY with
// TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite creates
// only its own throwaway rows (fixed test UUIDs) and deletes them in
// `finally`.
'use strict';

const path = require('path');
const Module = require('module');
const SITE = path.join(__dirname, 'jiro-site');

// Dummy AI key BEFORE requiring any handler (orders.js requires _ai.js).
process.env.AI_API_KEY = 'test-ai-key';
process.env.PI_API_KEY = 'test-api-key';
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
const BUYER = 'b7b0b7b0-b7b0-4b7b-8b7b-b7b0b7b0b7b0';
const SELLER = 'c7c0c7c0-c7c0-4c7c-8c7c-c7c0c7c0c7c0';
const ADMIN_UID = 'a7a0a7a0-a7a0-4a7a-8a7a-a7a0a7a0a7a0';
const LISTING = 'd7d0d7d0-d7d0-4d7d-8d7d-d7d0d7d0d7d0';
const TOKENS = {
  'token-buyer': { uid: BUYER, username: 'buyer-pr70' },
  'token-admin': { uid: ADMIN_UID, username: 'admin-pr70' },
};
function oid(n) { return 'd7d00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'e7d00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
function did(n) { return 'f7d00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // disputes.id
const NOW = Date.now();
const H = 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// Section A/B/C — API tests against real Postgres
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
  // Fail-closed network default: unset APP_NETWORK reads as testnet.
  delete process.env.APP_NETWORK;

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
  const a2u = require(SITE + '/api/payments/a2u.js');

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
  const partial = (token, body) => call(release, { method: 'POST', token, body });
  const a2uCall = (token, body) => call(a2u, { method: 'POST', token, body });
  async function orderRow(n) {
    const r = await pool.query('SELECT id, status FROM orders WHERE id = $1', [orow(n)]);
    return r.rows[0] || null;
  }
  async function disputeRow(n) {
    const r = await pool.query('SELECT id, status, decision, decision_release_pi, decision_refund_pi, decided_by_uid, decided_at FROM disputes WHERE id = $1', [did(n)]);
    return r.rows[0] || null;
  }
  async function payoutsFor(n) {
    const r = await pool.query("SELECT id, kind, amount_pi, recipient_uid, status, pi_payment_id, txid, idempotency_key FROM payouts WHERE order_id = $1 ORDER BY kind, created_at", [orow(n)]);
    return r.rows;
  }
  async function eventsFor(n) {
    const r = await pool.query('SELECT event_type, amount_pi FROM escrow_events WHERE order_id = $1 ORDER BY created_at', [orow(n)]);
    return r.rows;
  }
  async function auditForDispute(n) {
    const r = await pool.query("SELECT action, decision FROM admin_audit WHERE target_type = 'dispute' AND target_id = $1", [did(n)]);
    return r.rows;
  }
  function partialBody(n, refundPi, extra) {
    return Object.assign({
      kind: 'partial', orderId: '70-' + n, amount: refundPi,
      memo: 'Jiro partial: Test Camera 70',
      origPaymentId: 'test-seed:pr70-' + n,
      serverOrderId: oid(n), listingId: LISTING,
      disputeId: did(n),
    }, extra || {});
  }

  // ---- cleanup / seed ------------------------------------------------------
  const oids = [1, 2, 3, 4, 5].map(orow);
  const dIds = [1, 2, 3, 4, 5].map(did);
  async function cleanAll() {
    await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [oids]);
    await pool.query('DELETE FROM payouts WHERE order_id = ANY($1)', [oids]);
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
      [BUYER, 'buyer-pr70', 'Buyer PR70', false, SELLER, 'seller-pr70', 'Seller PR70', true, ADMIN_UID, 'admin-pr70', 'Admin PR70', false]);
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query('INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [LISTING, SELLER, 'Test Camera 70', 'A used test camera', 'Small scratch on the body', 'electronics', 'used', 'testnet']);
      for (let n = 1; n <= 5; n++) {
        // Orders 1, 2, 4, 5 are test-seed (dry run); order 3 is a real
        // payment id so the unit-level test can stub payViaPi.
        const payId = n === 3 ? 'pay-pr70-3' : 'test-seed:pr70-' + n;
        await pool.query(
          'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, tracking_carrier, tracking_number) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
          [orow(n), oid(n), BUYER, SELLER, LISTING, 'dispute_open', 'testnet', payId, 102.6, 98, 'TestCarrier', 'TRACK-PR70-1']);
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

    // ---- A. handler-level atomic partial (test-seed orders, dry run) ----
    await test('A1 non-admin buyer cannot settle a partial (403 admin_only)', async () => {
      const r = await partial('token-buyer', partialBody(1, 30));
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'admin_only', 'code');
      const o = await orderRow(1); eq(o.status, 'dispute_open', 'order untouched');
    });

    await test('A2 refundPi 0 is 400 bad_payout_amount', async () => {
      const r = await partial('token-admin', partialBody(1, 0));
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_payout_amount', 'code');
    });

    await test('A3 refundPi above the seller list price is 400 bad_payout_request', async () => {
      // Seller list price is 100 (98 / 0.98); 100.01 is above it but
      // below the 102.6 original payment, so only the atomic check fires.
      const r = await partial('token-admin', partialBody(1, 100.01));
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_payout_request', 'code');
      const o = await orderRow(1); eq(o.status, 'dispute_open', 'order untouched');
    });

    await test('A4 refundPi above the original payment is 422 payout_exceeds_original', async () => {
      const r = await partial('token-admin', partialBody(1, 150));
      eq(r.statusCode, 422, 'status'); eq(r.body.error, 'payout_exceeds_original', 'code');
    });

    await test('A5 unknown disputeId is 404 dispute_not_found', async () => {
      const r = await partial('token-admin', partialBody(1, 30, { disputeId: 'f7d00000-0000-4000-8000-000000000099' }));
      eq(r.statusCode, 404, 'status'); eq(r.body.error, 'dispute_not_found', 'code');
    });

    await test('A6 dispute of another order is 422 dispute_order_mismatch', async () => {
      const r = await partial('token-admin', partialBody(1, 30, { disputeId: did(5) }));
      eq(r.statusCode, 422, 'status'); eq(r.body.error, 'dispute_order_mismatch', 'code');
    });

    await test('A7 malformed disputeId is 400 bad_dispute_id', async () => {
      const r = await partial('token-admin', partialBody(1, 30, { disputeId: 'not-a-uuid' }));
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_dispute_id', 'code');
    });

    await test('A8 one call pays BOTH legs (server-computed) and records the decision', async () => {
      const r = await partial('token-admin', partialBody(1, 30));
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      // Server-computed legs: buyer 30, seller (100-30)*0.98 = 68.60.
      eq(Number(r.body.payout.refundPi), 30, 'refundPi');
      eq(Number(r.body.payout.releasePi), 68.6, 'releasePi');
      eq(Number(r.body.payout.buyer.amount), 30, 'buyer leg');
      eq(Number(r.body.payout.seller.amount), 68.6, 'seller leg');
      eq(r.body.payout.buyer.uid, BUYER, 'buyer uid');
      eq(r.body.payout.seller.uid, SELLER, 'seller uid');
      eq(r.body.payout.dryRun, true, 'test-seed dry run');
      const o = await orderRow(1); eq(o.status, 'resolved_partial', 'order resolved_partial');
      const d = await disputeRow(1);
      eq(d.status, 'decided', 'dispute decided'); eq(d.decision, 'partial', 'decision');
      eq(Number(d.decision_refund_pi), 30, 'decision refund'); eq(Number(d.decision_release_pi), 68.6, 'decision release');
      eq(d.decided_by_uid, ADMIN_UID, 'decided_by');
      if (!d.decided_at) throw new Error('decided_at is null');
      const pays = await payoutsFor(1);
      eq(pays.length, 2, 'two payout rows');
      const pb = pays.filter((p) => p.kind === 'partial_buyer')[0];
      const ps = pays.filter((p) => p.kind === 'partial_seller')[0];
      if (!pb || !ps) throw new Error('missing leg row: ' + JSON.stringify(pays));
      eq(Number(pb.amount_pi), 30, 'buyer row amount'); eq(pb.status, 'completed', 'buyer row completed');
      eq(pb.recipient_uid, BUYER, 'buyer row recipient');
      eq(Number(ps.amount_pi), 68.6, 'seller row amount'); eq(ps.status, 'completed', 'seller row completed');
      eq(ps.recipient_uid, SELLER, 'seller row recipient');
      const evs = await eventsFor(1);
      eq(evs.length, 2, 'two escrow events');
      eq(evs.filter((e) => e.event_type === 'partial').length, 2, 'both partial');
      eq(Number(evs[0].amount_pi) + Number(evs[1].amount_pi), 98.6, 'events total');
      const audits = await auditForDispute(1);
      eq(audits.length, 1, 'one dispute_decide audit row');
      eq(audits[0].action, 'dispute_decide', 'audit action');
    });

    await test('A9 replay of the same partial returns the stored result, pays nothing twice', async () => {
      const r = await partial('token-admin', partialBody(1, 30));
      eq(r.statusCode, 200, 'status'); eq(r.body.payout.replayed, true, 'replayed');
      const pays = await payoutsFor(1);
      eq(pays.length, 2, 'still two payout rows');
      const evs = await eventsFor(1);
      eq(evs.length, 2, 'still two escrow events');
      const audits = await auditForDispute(1);
      eq(audits.length, 1, 'still one audit row');
    });

    await test('A10 a different split after the decision is 409 already_decided', async () => {
      const r = await partial('token-admin', partialBody(1, 40));
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'already_decided', 'code');
      const pays = await payoutsFor(1);
      eq(pays.length, 2, 'no new payout rows');
    });

    await test('A11 without disputeId the server finds and decides the open dispute', async () => {
      const body = partialBody(2, 25);
      delete body.disputeId;
      const r = await partial('token-admin', body);
      eq(r.statusCode, 200, 'status');
      eq(Number(r.body.payout.releasePi), 73.5, 'seller leg (100-25)*0.98');
      const d = await disputeRow(2);
      eq(d.status, 'decided', 'dispute decided'); eq(d.decision, 'partial', 'decision');
      eq(Number(d.decision_refund_pi), 25, 'refund'); eq(Number(d.decision_release_pi), 73.5, 'release');
      const o = await orderRow(2); eq(o.status, 'resolved_partial', 'order resolved');
    });

    await test('A12 refundPi == seller price pays the buyer only (zero seller leg skipped)', async () => {
      const r = await partial('token-admin', partialBody(4, 100));
      eq(r.statusCode, 200, 'status');
      eq(r.body.payout.seller, null, 'no seller leg');
      eq(Number(r.body.payout.releasePi), 0, 'releasePi 0');
      const pays = await payoutsFor(4);
      eq(pays.length, 1, 'one payout row');
      eq(pays[0].kind, 'partial_buyer', 'buyer leg only');
      eq(Number(pays[0].amount_pi), 100, 'buyer amount');
      const d = await disputeRow(4);
      eq(d.status, 'decided', 'decided'); eq(Number(d.decision_release_pi), 0, 'release 0');
      const o = await orderRow(4); eq(o.status, 'resolved_partial', 'order resolved');
    });

    // ---- B. unit-level atomicity: seller-leg failure must not trap money ----
    await test('B0 a dispute already decided with other amounts is already_decided', async () => {
      // Decide dispute 5 out-of-band with a different split (50/50)
      // while order 5 stays dispute_open with no payouts.
      await pool.query(
        "UPDATE disputes SET status = 'decided', decision = 'partial', decision_release_pi = 50, decision_refund_pi = 50, decided_by_uid = $1, decided_at = now() WHERE id = $2",
        [ADMIN_UID, did(5)]);
      const r = await releaseDb.executeAtomicPartial({
        serverOrderId: oid(5), refundPi: 30, disputeId: did(5),
        listingId: LISTING, actorUid: ADMIN_UID, actorRole: 'admin',
        pay: async () => { throw new Error('must not be called'); },
      });
      eq(r.outcome, 'failed', 'outcome'); eq(r.reason, 'already_decided', 'reason');
      const pays = await payoutsFor(5);
      eq(pays.length, 0, 'no payout rows written');
      const o = await orderRow(5); eq(o.status, 'dispute_open', 'order untouched');
    });

    await test('B1 seller-leg Pi failure leaves order + dispute open (H-2 trap closed)', async () => {
      const calls = [];
      const stub = async (spec) => {
        calls.push(spec.kind);
        if (spec.kind === 'partial_seller') { const e = new Error('pi down'); throw e; }
        return { paymentId: 'pay-pr70-buyer-1', txid: 'tx-pr70-buyer-1' };
      };
      const r = await releaseDb.executeAtomicPartial({
        serverOrderId: oid(3), refundPi: 30, disputeId: did(3),
        listingId: LISTING, actorUid: ADMIN_UID, actorRole: 'admin', pay: stub,
      });
      eq(r.outcome, 'failed', 'outcome'); eq(r.reason, 'pi down', 'reason'); eq(r.leg, 'partial_seller', 'failed leg');
      eq(calls.join(','), 'partial_buyer,partial_seller', 'both legs attempted');
      const o = await orderRow(3); eq(o.status, 'dispute_open', 'order STILL dispute_open');
      const d = await disputeRow(3); eq(d.status, 'open', 'dispute STILL open');
      const pays = await payoutsFor(3);
      eq(pays.length, 2, 'two payout rows');
      const pb = pays.filter((p) => p.kind === 'partial_buyer')[0];
      const ps = pays.filter((p) => p.kind === 'partial_seller')[0];
      eq(pb.status, 'processing', 'buyer row processing (money moved)');
      eq(pb.pi_payment_id, 'pay-pr70-buyer-1', 'buyer Pi id recorded');
      eq(ps.status, 'failed', 'seller row failed (key freed)');
      const evs = await eventsFor(3);
      eq(evs.length, 0, 'no escrow events yet');
    });

    await test('B2 immediate retry is 409 in_flight (the paid leg is guarded)', async () => {
      const r = await releaseDb.executeAtomicPartial({
        serverOrderId: oid(3), refundPi: 30, disputeId: did(3),
        listingId: LISTING, actorUid: ADMIN_UID, actorRole: 'admin',
        pay: async () => { throw new Error('must not be called'); },
      });
      eq(r.outcome, 'skipped', 'outcome'); eq(r.reason, 'in_flight', 'reason');
    });

    await test('B3 retry after the stale window resumes the SAME buyer payment and pays the seller', async () => {
      // Age the buyer row past the 10-minute stale window.
      await pool.query("UPDATE payouts SET created_at = now() - interval '11 minutes' WHERE order_id = $1 AND kind = 'partial_buyer'", [orow(3)]);
      const calls = [];
      const stub = async (spec) => {
        calls.push(spec.kind + ':' + (spec.resumePaymentId || 'new'));
        if (spec.resumePaymentId) return { paymentId: spec.resumePaymentId, txid: spec.resumeTxid || ('txid-' + spec.resumePaymentId) };
        if (spec.kind === 'partial_seller') return { paymentId: 'pay-pr70-seller-1', txid: 'tx-pr70-seller-1' };
        return { paymentId: 'pay-pr70-buyer-NEW', txid: 'tx-pr70-buyer-NEW' };
      };
      const r = await releaseDb.executeAtomicPartial({
        serverOrderId: oid(3), refundPi: 30, disputeId: did(3),
        listingId: LISTING, actorUid: ADMIN_UID, actorRole: 'admin', pay: stub,
      });
      eq(r.outcome, 'released', 'outcome');
      eq(r.result.buyer.paymentId, 'pay-pr70-buyer-1', 'buyer payment REUSED, not double-paid');
      eq(r.result.seller.paymentId, 'pay-pr70-seller-1', 'seller paid');
      if (calls.indexOf('partial_buyer:pay-pr70-buyer-1') === -1) throw new Error('buyer leg was not resumed via Pi: ' + JSON.stringify(calls));
      const o = await orderRow(3); eq(o.status, 'resolved_partial', 'order resolved');
      const d = await disputeRow(3);
      eq(d.status, 'decided', 'dispute decided'); eq(d.decision, 'partial', 'decision');
      eq(Number(d.decision_release_pi), 68.6, 'release'); eq(Number(d.decision_refund_pi), 30, 'refund');
      const pays = await payoutsFor(3);
      const completed = pays.filter((p) => p.status === 'completed');
      eq(completed.length, 2, 'two completed rows');
      const cb = completed.filter((p) => p.kind === 'partial_buyer')[0];
      eq(cb.pi_payment_id, 'pay-pr70-buyer-1', 'completed buyer row reuses the Pi id');
      const failed = pays.filter((p) => p.status === 'failed');
      eq(failed.length, 2, 'the two superseded rows stay failed (audit trail)');
      const evs = await eventsFor(3);
      eq(evs.length, 2, 'two escrow events after the retry');
    });

    // ---- C. M-4 A2U network gate ----
    await test('C1 A2U create on mainnet is refused 422 wrong_network (fail-closed)', async () => {
      process.env.APP_NETWORK = 'mainnet';
      try {
        const r = await a2uCall('token-admin', { step: 'create', amount: 1, memo: 'A2U test', uid: SELLER });
        eq(r.statusCode, 422, 'status'); eq(r.body.error, 'wrong_network', 'code');
      } finally { delete process.env.APP_NETWORK; }
    });

    await test('C2 A2U status on mainnet still works (read-only, not gated)', async () => {
      process.env.APP_NETWORK = 'mainnet';
      try {
        const r = await a2uCall('token-admin', { step: 'status', amount: 1, memo: 'A2U test', uid: SELLER });
        eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      } finally { delete process.env.APP_NETWORK; }
    });

    await test('C3 A2U create/submit/complete on testnet succeeds and records db.network()', async () => {
      // Fresh attemptId per run: a re-run in the same DB replays the
      // completed payout for a reused key instead of creating anew.
      const attemptId = require('crypto').randomUUID();
      const base = { amount: 1, memo: 'A2U test', uid: SELLER, attemptId };
      const r1 = await a2uCall('token-admin', Object.assign({ step: 'create' }, base));
      eq(r1.statusCode, 200, 'create status'); eq(r1.body.state, 'created', 'created');
      const pid = r1.body.paymentId;
      if (!pid) throw new Error('no paymentId from create');
      const r2 = await a2uCall('token-admin', Object.assign({ step: 'submit', paymentId: pid }, base));
      eq(r2.statusCode, 200, 'submit status'); eq(r2.body.state, 'submitted', 'submitted');
      const r3 = await a2uCall('token-admin', Object.assign({ step: 'complete', paymentId: pid }, base));
      eq(r3.statusCode, 200, 'complete status'); eq(r3.body.state, 'done', 'done');
      const row = await pool.query("SELECT kind, amount_pi, status, network, orig_payment_id FROM payouts WHERE kind = 'a2u' AND idempotency_key = $1", ['a2u:' + SELLER + ':1:A2U test:' + attemptId]);
      if (!row.rows[0]) throw new Error('no a2u payouts row');
      eq(row.rows[0].status, 'completed', 'row completed');
      eq(row.rows[0].network, 'testnet', 'row network is db.network()');
      eq(Number(row.rows[0].amount_pi), 1, 'row amount');
    });

    await test('C4 a2u.js writes the network from db.network(), not a hardcoded literal', async () => {
      const fs = require('fs');
      const src = fs.readFileSync(SITE + '/api/payments/a2u.js', 'utf8');
      if (src.indexOf("'testnet', NULL") !== -1) throw new Error('hardcoded testnet literal still in the payouts INSERT');
      if (src.indexOf('dbm().network()') === -1) throw new Error('no dbm().network() call in a2u.js');
      if (src.indexOf('wrong_network') === -1) throw new Error('no wrong_network gate in a2u.js');
    });
  } finally {
    await cleanAll();
    await pool.end();
    Module._load = origLoad;
  }
}

(async () => {
  await runApiSection();
  console.log('\nPR70: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('FAILURES:'); failures.forEach((f) => console.log(' - ' + f)); }
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('HARNESS CRASH:', e); process.exit(2); });
