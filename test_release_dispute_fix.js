// Jiro — dispute #4 "Decide for seller (release)" failure verification harness.
// Run: node test_release_dispute_fix.js  (from workspace/your_files/jiro-payment-deploy)
//
// What it proves (2026-12-01, the 13:58 EET tap on dispute #4):
//  ROOT CAUSE 1 — wrong actor role: api/payments/release.js derived
//    releaseActorRole='buyer' whenever the caller was the order's buyer,
//    even from 'dispute_open' — where transition_order() allows only
//    'arbitrator'/'admin' ('invalid_actor: buyer cannot decide a
//    dispute'), so the finalize rolled back, the payout stayed
//    'processing' and the dispute stayed open (502 + generic toast).
//    (a) release from dispute_open as admin-buyer SUCCEEDS (role falls
//        through to 'admin') and transitions the order to released;
//    (b) release from dispute_open as a plain buyer FAILS invalid_actor
//        (handler 502; direct executeDbPayout reason contains
//        'invalid_actor'); the order stays dispute_open, no money moves;
//    (c) delivered -> released as admin-buyer STILL works (regression of
//        the owner-as-buyer fix: the role must still be 'buyer' there,
//        proven by confirmed_at being set).
//  ROOT CAUSE 2 — retry trap: payouts.idempotency_key is UNIQUE and the
//    retry INSERTs the same deterministic key, so a stale 'processing'
//    row marked 'failed' still held the key and the INSERT raised a
//    duplicate-key error, reported as a false 'already_paid' — the retry
//    could NEVER succeed.
//    (d) a stale 'processing' row (11 min old, no Pi ids): the retry
//        marks it failed, RENAMES its key (':stale-failed:'), and the
//        retry INSERT succeeds — outcome 'released', exactly one
//        completed payout under the original key;
//    (e) the same trap after a Pi pay failure: the failed row's key is
//        renamed too, so a retry with a working pay stub succeeds.
//
//  UID validation (2026-12-01, item 7 — Layers 1-3 + a2u unification):
//    (f) Layer 3 (HTTP): a release whose order_items seller is a 35-char
//        uid fails 400 bad_recipient_uid before any payout row or Pi call;
//    (g) Layer 1 (direct): a 35-char recipientUid fails bad_recipient_uid
//        with NO pay-stub call and NO payout row — and a second identical
//        call (the cron shape) returns the same result, still no rows;
//    (h) garbage uid -> same rejection; (i) uppercase and (j) mixed-case
//        valid 36-char UUIDs pass (UUID_RE is case-insensitive);
//    (k) a whitespace-padded valid uid is accepted AFTER trimming — the
//        pay stub receives the trimmed uid and the row stores it trimmed;
//    (l) kind 'a2u' through the claim: bad uid -> bad_recipient_uid,
//        null/empty uid -> bad_payout_request (unchanged);
//    (m) Layer 2 (payViaPi direct): bad/garbage/missing uid throws
//        bad_payout_request before any Pi call.
//
// API section guards (same as test_dispute_decide.js): runs ONLY with
// TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite creates
// only its own throwaway rows (fixed test UUIDs) and deletes them in
// `finally`. Test-seed orders are dry runs (no Pi call anywhere).
'use strict';

const SITE = __dirname + '/jiro-site'; // 2026-12-25: was a hardcoded stale deploy path — test the code this suite ships with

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
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

// ---------------------------------------------------------------------------
// Test identities (fixed valid UUIDs; nothing here is a real user)
// ---------------------------------------------------------------------------
// ADMIN_UID is the owner: admin AND buyer AND seller on orders 1 and 4 —
// exactly the dispute #4 shape (buyer = seller = admin = him).
const ADMIN_UID = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const PLAIN_BUYER = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1';
const SELLER = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1';
// UID-validation identities (item 7): a 35-char uid (one short — the
// row-#4 shape), garbage, and valid UUIDs in upper/mixed case.
const BAD_35 = 'd7429c6d-bc83-460d-8571-8a311677315'; // 35 chars
const VALID_UPPER = 'C1C1C1C1-C1C1-4C1C-8C1C-C1C1C1C1C1C1';
const VALID_MIXED = 'c1C1c1C1-C1c1-4C1c-8c1C-c1C1c1C1c1c1';
const GARBAGE_UID = 'not-a-uuid-at-all';
const LISTING = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1';
const TOKENS = {
  'token-admin': { uid: ADMIN_UID, username: 'motasemhamed' },
  'token-buyer': { uid: PLAIN_BUYER, username: 'plainbuyer' },
};
function oid(n) { return 'd1d00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'e1d00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
function did(n) { return 'f1d00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // disputes.id
const NOW = Date.now();
const H = 3600 * 1000, D = 24 * H;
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
  // release.js refuses without these; dummy values — the DB path never
  // calls Pi for test orders (dry run) and the pay stubs cover order 6.
  process.env.PI_API_KEY = process.env.PI_API_KEY || 'test-dummy-pi-key';
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));

  // Fake _db.js with the identical shapes, backed by pg (see test_orders.js).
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
    // dbLoadOrderForPayout (release.js) calls this; the real _db.js
    // version uses its own driver, so run the same SQL via the pool.
    payoutLedgerTotal: async (origPaymentId) => {
      const r = await pool.query('SELECT payout_ledger_total($1, $2) AS total', [origPaymentId, realDb.network()]);
      return Number((r.rows[0] && r.rows[0].total) || 0);
    },
  };
  const dbPath = require.resolve(SITE + '/api/payments/_db.js');
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
  const lib = require(SITE + '/api/payments/_lib.js');
  lib.piGetMe = async (token) => TOKENS[token] || null;
  const releaseHandler = require(SITE + '/api/payments/release.js');
  const releaseDb = require(SITE + '/api/payments/_release.js');

  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.7.0.' + reqSeq }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  async function callRelease(token, body) {
    const req = fakeReq({ method: 'POST', token, body });
    const res = fakeRes();
    await releaseHandler(req, res);
    return res;
  }
  // The exact body the client sends for a release (callReleasePayout).
  function releaseBody(n, sellerUid) {
    return {
      kind: 'release', orderId: String(n), amount: 98,
      memo: 'Jiro release: Test Camera',
      origPaymentId: n === 6 ? 'pay-relfix-e' : 'test-seed:relfix-' + ['a', 'b1', 'b2', 'c', 'd', 'e'][n - 1],
      uid: sellerUid, serverOrderId: oid(n), listingId: LISTING,
    };
  }
  async function orderRow(n) {
    const r = await pool.query('SELECT * FROM orders WHERE id = $1', [orow(n)]);
    return r.rows[0] || null;
  }
  async function payoutsFor(n) {
    const r = await pool.query("SELECT * FROM payouts WHERE order_id = $1 AND kind = 'release' ORDER BY created_at ASC", [orow(n)]);
    return r.rows;
  }
  async function escrowEvents(n, type) {
    const r = await pool.query('SELECT * FROM escrow_events WHERE order_id = $1 AND event_type = $2', [orow(n), type]);
    return r.rows;
  }

  // ---- seed ---------------------------------------------------------------
  // Mirrors the real seed-test-order action (admin.js): listing display
  // 102 / price 100, order_items display 102.00, totals 102.6 / 98.
  async function seed() {
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [ADMIN_UID, 'motasemhamed', 'Owner', false, PLAIN_BUYER, 'plainbuyer', 'Plain Buyer', false, SELLER, 'seller1', 'Seller One', true]);
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query('INSERT INTO listings (id, seller_uid, title, description, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,100,102,$7,1,true) ON CONFLICT (id) DO NOTHING',
        [LISTING, SELLER, 'Test Camera RelFix', 'A used test camera', 'electronics', 'used', 'testnet']);
      const mkOrder = async (n, status, buyerUid, sellerUid, payId, extra) => {
        const o = Object.assign({ deliveredAt: null, releaseAt: null }, extra || {});
        await pool.query(
          'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, shipping_pi, delivered_at, release_at) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0.6,$11,$12) ON CONFLICT (id) DO NOTHING',
          [orow(n), oid(n), buyerUid, sellerUid, LISTING, status, 'testnet', payId, 102.6, 98,
           o.deliveredAt ? iso(o.deliveredAt) : null, o.releaseAt ? iso(o.releaseAt) : null]);
        await pool.query(
          'INSERT INTO order_items (order_id, listing_id, seller_uid, display_price_pi, qty) VALUES ($1,$2,$3,102.00,1) ON CONFLICT DO NOTHING',
          [orow(n), LISTING, o.itemSellerUid || sellerUid]);
      };
      await mkOrder(1, 'dispute_open', ADMIN_UID, ADMIN_UID, 'test-seed:relfix-a'); // (a) admin-buyer decides
      await mkOrder(2, 'dispute_open', PLAIN_BUYER, SELLER, 'test-seed:relfix-b1'); // (b1) plain buyer, handler
      await mkOrder(3, 'dispute_open', PLAIN_BUYER, SELLER, 'test-seed:relfix-b2'); // (b2) plain buyer, direct
      await mkOrder(4, 'delivered', ADMIN_UID, ADMIN_UID, 'test-seed:relfix-c', { deliveredAt: NOW - 6 * D, releaseAt: NOW - H }); // (c) owner-as-buyer
      await mkOrder(5, 'delivered', PLAIN_BUYER, SELLER, 'test-seed:relfix-d', { deliveredAt: NOW - 6 * D, releaseAt: NOW - H }); // (d) stale key
      await mkOrder(6, 'delivered', PLAIN_BUYER, SELLER, 'pay-relfix-e', { deliveredAt: NOW - 6 * D, releaseAt: NOW - H }); // (e) pay failure (real pay path)
      await mkOrder(7, 'delivered', PLAIN_BUYER, SELLER, 'test-seed:relfix-g', { deliveredAt: NOW - 6 * D, releaseAt: NOW - H, itemSellerUid: BAD_35 }); // (f) bad order_items seller (Layer 3)
      await mkOrder(8, 'delivered', PLAIN_BUYER, SELLER, 'pay-relfix-uid8', { deliveredAt: NOW - 6 * D, releaseAt: NOW - H }); // (g) 35-char direct
      await mkOrder(9, 'delivered', PLAIN_BUYER, SELLER, 'pay-relfix-uid9', { deliveredAt: NOW - 6 * D, releaseAt: NOW - H }); // (h) garbage direct
      await mkOrder(10, 'delivered', PLAIN_BUYER, SELLER, 'pay-relfix-uid10', { deliveredAt: NOW - 6 * D, releaseAt: NOW - H }); // (i) uppercase valid
      await mkOrder(11, 'delivered', PLAIN_BUYER, SELLER, 'pay-relfix-uid11', { deliveredAt: NOW - 6 * D, releaseAt: NOW - H }); // (j) mixed-case valid
      await mkOrder(12, 'delivered', PLAIN_BUYER, SELLER, 'pay-relfix-uid12', { deliveredAt: NOW - 6 * D, releaseAt: NOW - H }); // (k) whitespace-padded valid
      for (const n of [1, 2, 3]) {
        await pool.query(
          'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, deadline_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING',
          [did(n), orow(n), PLAIN_BUYER, 'Some scratches on surface', 'There were no scratches in seller photo', 'open', iso(NOW + 72 * H)]);
      }
      // (d): the stale 'processing' row dispute #4 left behind — 11 min
      // old, no Pi ids, holding the exact deterministic key the retry
      // will INSERT ('release:<serverOrderId>:<listingId>').
      await pool.query(
        'INSERT INTO payouts (order_id, orig_payment_id, kind, amount_pi, recipient_uid, idempotency_key, status, attempt_id, network, created_at) ' +
        "VALUES ($1,$2,'release',98,$3,$4,'processing',$5,'testnet',$6) ON CONFLICT (idempotency_key) DO NOTHING",
        [orow(5), 'test-seed:relfix-d', SELLER, 'release:' + oid(5) + ':' + LISTING, 'e1d00005-0000-4000-8000-000000000005', iso(NOW - 11 * 60 * 1000)]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function cleanAll() {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(orow);
    await pool.query('DELETE FROM payouts WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM disputes WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM order_items WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM orders WHERE id = ANY($1)', [ids]);
    await pool.query('DELETE FROM listings WHERE id = $1', [LISTING]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[ADMIN_UID, PLAIN_BUYER, SELLER]]);
  }

  try {
    await cleanAll();
    await seed();

    await test('(a) release from dispute_open as admin-buyer succeeds and transitions to released', async () => {
      const r = await callRelease('token-admin', releaseBody(1, ADMIN_UID));
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      assert(r.body.payout, 'payout returned');
      eq(r.body.payout.dryRun, true, 'test order is a dry run');
      eq(Number(r.body.payout.amount), 98, 'payout amount 98');
      const row = await orderRow(1);
      eq(row.status, 'released', 'order released');
      const pays = await payoutsFor(1);
      eq(pays.length, 1, 'exactly one release payout');
      eq(pays[0].status, 'completed', 'payout completed');
      eq(Number(pays[0].amount_pi), 98, 'payout row amount');
      const evs = await escrowEvents(1, 'released');
      eq(evs.length, 1, 'one released escrow event');
      eq(Number(evs[0].amount_pi), 98, 'event amount');
      const d = await pool.query('SELECT status FROM disputes WHERE id = $1', [did(1)]);
      eq(d.rows[0].status, 'open', 'dispute stays open until dispute-decide records it');
    });

    await test('(b1) release from dispute_open as plain buyer fails 502 and the order stays open', async () => {
      const r = await callRelease('token-buyer', releaseBody(2, SELLER));
      eq(r.statusCode, 502, 'status'); eq(r.body.error, 'payout_failed', 'code');
      const row = await orderRow(2);
      eq(row.status, 'dispute_open', 'order still dispute_open');
      const pays = await payoutsFor(2);
      eq(pays.length, 1, 'one payout row (the finalize-failed attempt)');
      eq(pays[0].status, 'processing', 'row stays processing (finalize rolled back)');
      eq(pays[0].pi_payment_id, null, 'no Pi id on a dry-run row');
      const evs = await escrowEvents(2, 'released');
      eq(evs.length, 0, 'no released escrow event');
    });

    await test('(b2) direct executeDbPayout from dispute_open as buyer fails invalid_actor', async () => {
      const r = await releaseDb.executeDbPayout({
        serverOrderId: oid(3), kind: 'release', amount: 98, recipientUid: SELLER,
        memo: 'Jiro release: Test Camera', listingId: LISTING,
        toStatus: 'released', actorUid: PLAIN_BUYER, actorRole: 'buyer',
      });
      eq(r.outcome, 'failed', 'outcome');
      assert(String(r.reason || '').indexOf('invalid_actor') >= 0, 'reason is invalid_actor, got ' + r.reason);
      const row = await orderRow(3);
      eq(row.status, 'dispute_open', 'order still dispute_open');
    });

    await test('(c) delivered -> released as admin-buyer still works (owner-as-buyer regression)', async () => {
      const r = await callRelease('token-admin', releaseBody(4, ADMIN_UID));
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      const row = await orderRow(4);
      eq(row.status, 'released', 'order released');
      assert(row.confirmed_at, 'confirmed_at set — the role was buyer, not admin');
      const pays = await payoutsFor(4);
      eq(pays.length, 1, 'exactly one release payout');
      eq(pays[0].status, 'completed', 'payout completed');
    });

    await test('(d) stale processing row frees its key: the retry succeeds', async () => {
      const key = 'release:' + oid(5) + ':' + LISTING;
      const before = await pool.query('SELECT id, status, idempotency_key FROM payouts WHERE order_id = $1', [orow(5)]);
      eq(before.rows.length, 1, 'one pre-seeded stale row');
      eq(before.rows[0].status, 'processing', 'stale row is processing');
      const r = await releaseDb.executeDbPayout({
        serverOrderId: oid(5), kind: 'release', amount: 98, recipientUid: SELLER,
        memo: 'Jiro release: Test Camera', listingId: LISTING,
        toStatus: 'released', actorUid: PLAIN_BUYER, actorRole: 'buyer',
      });
      eq(r.outcome, 'released', 'retry outcome (not already_paid)');
      const after = await pool.query('SELECT id, status, idempotency_key FROM payouts WHERE order_id = $1 ORDER BY created_at ASC', [orow(5)]);
      eq(after.rows.length, 2, 'two rows: the failed stale one + the new completed one');
      eq(after.rows[0].status, 'failed', 'old row marked failed');
      assert(after.rows[0].idempotency_key !== key, 'old row no longer holds the key');
      assert(after.rows[0].idempotency_key.indexOf(':stale-failed:') >= 0, 'old key renamed with :stale-failed:');
      eq(after.rows[1].status, 'completed', 'new row completed');
      eq(after.rows[1].idempotency_key, key, 'new row holds the original key');
      const row = await orderRow(5);
      eq(row.status, 'released', 'order released');
    });

    await test('(e) pay failure frees its key: a retry with a working pay stub succeeds', async () => {
      const failingPay = async () => { throw new Error('pi-create boom'); };
      const r1 = await releaseDb.executeDbPayout({
        serverOrderId: oid(6), kind: 'release', amount: 98, recipientUid: SELLER,
        memo: 'Jiro release: Test Camera', listingId: LISTING,
        toStatus: 'released', actorUid: PLAIN_BUYER, actorRole: 'buyer', pay: failingPay,
      });
      eq(r1.outcome, 'failed', 'first outcome'); eq(r1.reason, 'pi-create boom', 'first reason');
      const mid = await pool.query('SELECT id, status, idempotency_key FROM payouts WHERE order_id = $1', [orow(6)]);
      eq(mid.rows.length, 1, 'one failed row');
      eq(mid.rows[0].status, 'failed', 'row failed');
      assert(mid.rows[0].idempotency_key.indexOf(':stale-failed:') >= 0, 'failed row key renamed');
      const goodPay = async () => ({ paymentId: 'stub-pay-e', txid: 'stub-txid-e' });
      const r2 = await releaseDb.executeDbPayout({
        serverOrderId: oid(6), kind: 'release', amount: 98, recipientUid: SELLER,
        memo: 'Jiro release: Test Camera', listingId: LISTING,
        toStatus: 'released', actorUid: PLAIN_BUYER, actorRole: 'buyer', pay: goodPay,
      });
      eq(r2.outcome, 'released', 'retry outcome (not already_paid)');
      eq(r2.paymentId, 'stub-pay-e', 'retry payment id');
      const row = await orderRow(6);
      eq(row.status, 'released', 'order released');
      const pays = await payoutsFor(6);
      const done = pays.filter((p) => p.status === 'completed');
      eq(done.length, 1, 'exactly one completed release payout (no double-pay)');
      eq(done[0].pi_payment_id, 'stub-pay-e', 'completed row carries the stub payment id');
    });

    // ---- UID validation (item 7, 2026-12-01) -------------------------
    await test('uid fixtures: BAD_35 is 35 chars and invalid; upper/mixed UUIDs are valid', async () => {
      eq(BAD_35.length, 35, 'BAD_35 length');
      eq(lib.isValidPiUid(BAD_35), false, 'BAD_35 invalid');
      eq(lib.isValidPiUid(VALID_UPPER), true, 'uppercase valid');
      eq(lib.isValidPiUid(VALID_MIXED), true, 'mixed-case valid');
      eq(lib.isValidPiUid(GARBAGE_UID), false, 'garbage invalid');
      eq(lib.isValidPiUid(null), false, 'null invalid');
      eq(lib.isValidPiUid(''), false, 'empty invalid');
    });

    async function payoutsWithRecipient(uid) {
      const r = await pool.query('SELECT * FROM payouts WHERE recipient_uid = $1', [uid]);
      return r.rows;
    }
    function countingPay() {
      const calls = [];
      const fn = async (spec) => { calls.push(spec); return { paymentId: 'stub-pay-uid', txid: 'stub-txid-uid' }; };
      fn.calls = calls;
      return fn;
    }
    async function directRelease(n, recipientUid, pay) {
      return releaseDb.executeDbPayout({
        serverOrderId: oid(n), kind: 'release', amount: 98, recipientUid: recipientUid,
        memo: 'Jiro release: Test Camera', listingId: LISTING,
        toStatus: 'released', actorUid: PLAIN_BUYER, actorRole: 'buyer', pay: pay,
      });
    }

    await test('(f) Layer 3 (HTTP): release with a 35-char stored seller fails 400 bad_recipient_uid', async () => {
      const body = {
        kind: 'release', orderId: '7', amount: 98,
        memo: 'Jiro release: Test Camera',
        origPaymentId: 'test-seed:relfix-g',
        uid: SELLER, serverOrderId: oid(7), listingId: LISTING,
      };
      const r = await callRelease('token-admin', body);
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_recipient_uid', 'code');
      const row = await orderRow(7);
      eq(row.status, 'delivered', 'order still delivered');
      const pays = await payoutsFor(7);
      eq(pays.length, 0, 'no payout row written');
    });

    await test('(g) Layer 1 (direct): 35-char uid fails bad_recipient_uid, no stub call, no row — twice (cron shape)', async () => {
      const pay = countingPay();
      const r1 = await directRelease(8, BAD_35, pay);
      eq(r1.outcome, 'failed', 'first outcome'); eq(r1.reason, 'bad_recipient_uid', 'first reason');
      eq(pay.calls.length, 0, 'pay stub never called');
      eq((await payoutsFor(8)).length, 0, 'no payout row after first call');
      const r2 = await directRelease(8, BAD_35, pay);
      eq(r2.outcome, 'failed', 'second outcome'); eq(r2.reason, 'bad_recipient_uid', 'second reason');
      eq(pay.calls.length, 0, 'pay stub still never called');
      eq((await payoutsFor(8)).length, 0, 'still no payout row after second call');
      const row = await orderRow(8);
      eq(row.status, 'delivered', 'order still delivered');
    });

    await test('(h) Layer 1 (direct): garbage uid fails bad_recipient_uid, no stub call, no row', async () => {
      const pay = countingPay();
      const r = await directRelease(9, GARBAGE_UID, pay);
      eq(r.outcome, 'failed', 'outcome'); eq(r.reason, 'bad_recipient_uid', 'reason');
      eq(pay.calls.length, 0, 'pay stub never called');
      eq((await payoutsFor(9)).length, 0, 'no payout row written');
    });

    await test('(i) Layer 1 (direct): uppercase valid UUID passes', async () => {
      const pay = countingPay();
      const r = await directRelease(10, VALID_UPPER, pay);
      eq(r.outcome, 'released', 'outcome');
      eq(pay.calls.length, 1, 'pay stub called once');
      const pays = await payoutsFor(10);
      eq(pays.length, 1, 'one payout row');
      eq(pays[0].status, 'completed', 'payout completed');
      eq(pays[0].recipient_uid, VALID_UPPER, 'row stores the uid as passed');
      const row = await orderRow(10);
      eq(row.status, 'released', 'order released');
    });

    await test('(j) Layer 1 (direct): mixed-case valid UUID passes', async () => {
      const pay = countingPay();
      const r = await directRelease(11, VALID_MIXED, pay);
      eq(r.outcome, 'released', 'outcome');
      eq(pay.calls.length, 1, 'pay stub called once');
      const row = await orderRow(11);
      eq(row.status, 'released', 'order released');
    });

    await test('(k) Layer 1 (direct): whitespace-padded valid uid is accepted after trimming', async () => {
      const pay = countingPay();
      const r = await directRelease(12, '  ' + SELLER + '  ', pay);
      eq(r.outcome, 'released', 'outcome');
      eq(pay.calls.length, 1, 'pay stub called once');
      eq(pay.calls[0].uid, SELLER, 'pay stub received the trimmed uid');
      const pays = await payoutsFor(12);
      eq(pays.length, 1, 'one payout row');
      eq(pays[0].recipient_uid, SELLER, 'row stores the trimmed uid');
    });

    await test("(l) Layer 1 (a2u claim): bad uid fails bad_recipient_uid; null/empty uid stays bad_payout_request", async () => {
      const pay = countingPay();
      const rBad = await releaseDb.executeDbPayout({
        kind: 'a2u', amount: 1, recipientUid: BAD_35, memo: 'A2U test',
        attemptId: 'a2d00000-0000-4000-8000-000000000001', pay: pay,
      });
      eq(rBad.outcome, 'failed', 'bad-uid outcome'); eq(rBad.reason, 'bad_recipient_uid', 'bad-uid reason');
      eq(pay.calls.length, 0, 'pay stub never called for bad uid');
      eq((await payoutsWithRecipient(BAD_35)).length, 0, 'no payout row for the bad uid');
      const rNull = await releaseDb.executeDbPayout({
        kind: 'a2u', amount: 1, recipientUid: null, memo: 'A2U test',
        attemptId: 'a2d00000-0000-4000-8000-000000000002', pay: pay,
      });
      eq(rNull.outcome, 'failed', 'null-uid outcome'); eq(rNull.reason, 'bad_payout_request', 'null-uid reason unchanged');
      const rEmpty = await releaseDb.executeDbPayout({
        kind: 'a2u', amount: 1, recipientUid: '', memo: 'A2U test',
        attemptId: 'a2d00000-0000-4000-8000-000000000003', pay: pay,
      });
      eq(rEmpty.outcome, 'failed', 'empty-uid outcome'); eq(rEmpty.reason, 'bad_payout_request', 'empty-uid reason unchanged');
      eq(pay.calls.length, 0, 'pay stub never called for any a2u rejection');
    });

    await test('(m) Layer 2 (payViaPi direct): bad/garbage/missing uid throws bad_payout_request before any Pi call', async () => {
      // payViaPi constructs the Pi SDK first, and the SDK rejects the
      // harness dummy seed ('S' + 'A'*55) with 'invalid checksum' before
      // the uid check is reached. Use a checksum-valid THROWAWAY seed
      // (random keypair, no funds, never sent anywhere) so construction
      // succeeds and the uid validation itself is what throws.
      const savedSeed = process.env.APP_WALLET_SEED;
      try {
        const { Keypair } = require(SITE + '/node_modules/stellar-sdk');
        process.env.APP_WALLET_SEED = Keypair.random().secret();
        async function expectBadRequest(spec, label) {
          try {
            await releaseDb.payViaPi(spec);
            throw new Error(label + ': payViaPi did not throw');
          } catch (e) {
            eq(String((e && e.message) || e), 'bad_payout_request', label);
          }
        }
        await expectBadRequest({ uid: BAD_35, amount: 1, memo: 'x' }, '35-char uid');
        await expectBadRequest({ uid: GARBAGE_UID, amount: 1, memo: 'x' }, 'garbage uid');
        await expectBadRequest({ amount: 1, memo: 'x' }, 'missing uid');
      } finally {
        process.env.APP_WALLET_SEED = savedSeed;
      }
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
