// Jiro — Plan B database regression suite (design §6.1 + F11).
// NEW FILE (not in the F1–F10 push list).
//
// Runs ONLY against a Neon BRANCH (copy-on-write, deleted after the run).
// NEVER against the production database, and never against DATABASE_URL:
// the suite reads TEST_DATABASE_URL only and refuses to run without it.
// It also refuses a non-Neon URL unless TEST_ALLOW_NON_NEON=1.
//
// Setup (run from workspace/your_files/jiro-payment-deploy):
//   1. Create a Neon branch (Neon console or `neon branches create`)
//      and copy its connection string — WITHOUT printing it anywhere.
//   2. Apply the schema to the branch:
//        psql "$TEST_DATABASE_URL" -f plan-b/schema.sql
//      (the URL stays in the environment; never paste it in chat/files.)
//   3. Install the driver (post-push step, once, in the working copy):
//        npm install @neondatabase/serverless
//   4. Run:  TEST_DATABASE_URL=$TEST_DATABASE_URL node test_db_regression.js
//
// What it proves (design §6.1): state-machine matrix, C2 gate, no
// double-pay, no double-sell, idempotency, cron batch, network isolation,
// F11 gates (mandatory uploads, AI advisory, extension flow).
// The migration/legacy group is SKIPPED: it needs the KV import script,
// which is built in phase 2 (after the push). It is reported as skipped,
// never as passed.
// The suite creates only its own throwaway rows (random UUIDs) and deletes
// them in `finally`. Expected runtime: ~30–60s against a Neon branch
// (each withTx opens a WebSocket Pool).

'use strict';

const crypto = require('crypto');
const db = require('./jiro-site/api/payments/_db');
const cron = require('./jiro-site/api/cron/auto-release');

// ---------------------------------------------------------------------------
// Guards (safety first: never run against the app database by accident)
// ---------------------------------------------------------------------------
const TEST_URL = process.env.TEST_DATABASE_URL;
if (!TEST_URL) {
  console.error(
    'REFUSING TO RUN: TEST_DATABASE_URL is not set.\n' +
    'Create a Neon branch, apply plan-b/schema.sql to it, then run with\n' +
    'TEST_DATABASE_URL set to the branch URL. This suite NEVER reads DATABASE_URL.'
  );
  process.exit(2);
}
if (TEST_URL.indexOf('neon.tech') === -1 && !process.env.TEST_ALLOW_NON_NEON) {
  console.error(
    'REFUSING TO RUN: TEST_DATABASE_URL does not look like a Neon URL.\n' +
    'Set TEST_ALLOW_NON_NEON=1 only if you really mean a non-Neon test DB.'
  );
  process.exit(2);
}
// Point _db at the branch URL for this process only (never persisted).
process.env.DATABASE_URL = TEST_URL;

const RUN = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
let seq = 0;
const nextSeq = () => String(++seq).padStart(3, '0');

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('PASS  ' + name);
  } catch (err) {
    failed += 1;
    failures.push(name + ': ' + (err && err.message));
    console.log('FAIL  ' + name + ': ' + (err && err.message));
  }
}

function check(cond, msg) {
  if (!cond) throw new Error(msg || 'check failed');
}

function eq(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error((msg || 'expected equality') + ` (got ${actual}, want ${expected})`);
  }
}

// Expects the promise to reject with a transition error whose code matches.
async function expectTransition(promise, code) {
  try {
    await promise;
  } catch (err) {
    if (db.isTransitionError(err) && db.transitionCode(err) === code) return;
    throw new Error(`expected transition error ${code}, got: ${err && err.message}`);
  }
  throw new Error(`expected transition error ${code}, got success`);
}

// Expects the promise to reject with a message containing `fragment`.
async function expectError(promise, fragment) {
  try {
    await promise;
  } catch (err) {
    if ((err && err.message || '').indexOf(fragment) !== -1) return;
    throw new Error(`expected error containing ${fragment}, got: ${err && err.message}`);
  }
  throw new Error(`expected error containing ${fragment}, got success`);
}

// ---------------------------------------------------------------------------
// Fixture helpers (all rows are throwaway, tracked for cleanup)
// ---------------------------------------------------------------------------
const created = {
  users: [], listings: [], orders: [], disputes: [], payouts: [],
  payments: [], extensionRequests: [],
};

const uid = () => crypto.randomUUID();

async function makeUser(role) {
  const piUid = uid();
  const username = `${RUN}-${role}-${nextSeq()}`;
  await db.query(
    'INSERT INTO users (pi_uid, pi_username) VALUES ($1, $2)',
    [piUid, username]
  );
  created.users.push(piUid);
  return { piUid, username };
}

async function makeListing(sellerUid, price) {
  const id = uid();
  const p = price == null ? 100 : price;
  await db.withTx(async (tx) => {
    await tx.query(
      `INSERT INTO listings
         (id, seller_uid, title, price_pi, display_price_pi, network)
       VALUES ($1, $2, $3, $4, $5, 'testnet')`,
      [id, sellerUid, `Test item ${RUN}-${nextSeq()}`, p, p * 1.02]
    );
    await tx.query(
      "INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1, 'photo', 'data:image/jpeg;base64,test', $2)",
      [id, sellerUid]
    );
    await tx.query(
      "INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1, 'video', 'data:video/mp4;base64,test', $2)",
      [id, sellerUid]
    );
  });
  created.listings.push(id);
  return id;
}

async function makeOrder(buyerUid, sellerUid, listingId) {
  const id = uid();
  const payId = `pay-${RUN}-${nextSeq()}`;
  await db.query(
    `INSERT INTO orders
       (id, buyer_uid, seller_uid, listing_id, network, pi_payment_id,
        amount_total_pi, amount_seller_pi)
     VALUES ($1, $2, $3, $4, 'testnet', $5, 102.6, 98)`,
    [id, buyerUid, sellerUid, listingId, payId]
  );
  created.orders.push(id);
  return { id, piPaymentId: payId };
}

async function shipOrder(orderId, sellerUid) {
  await db.query(
    `UPDATE orders SET tracking_carrier = 'Aramex', tracking_number = $2,
       tracking_recorded_by_uid = $3, tracking_recorded_at = now()
     WHERE id = $1`,
    [orderId, `AWB-${RUN}-${nextSeq()}`, sellerUid]
  );
  return db.transitionOrder(db, {
    orderId, toStatus: 'shipped', actorUid: sellerUid, actorRole: 'seller',
  });
}

async function deliverOrder(orderId, sellerUid) {
  return db.transitionOrder(db, {
    orderId, toStatus: 'delivered', actorUid: sellerUid, actorRole: 'seller',
  });
}

async function addReceiptEvidence(orderId, buyerUid) {
  await db.query(
    "INSERT INTO order_receipt_evidence (order_id, kind, storage_ref, uploaded_by_uid) VALUES ($1, 'photo', 'data:image/jpeg;base64,r', $2)",
    [orderId, buyerUid]
  );
  await db.query(
    "INSERT INTO order_receipt_evidence (order_id, kind, storage_ref, uploaded_by_uid) VALUES ($1, 'video', 'data:video/mp4;base64,r', $2)",
    [orderId, buyerUid]
  );
}

async function openDispute(orderId, openedByUid) {
  const id = uid();
  await db.query(
    `INSERT INTO disputes (id, order_id, opened_by_uid, reason, deadline_at)
     VALUES ($1, $2, $3, 'test dispute', now() + interval '72 hours')`,
    [id, orderId, openedByUid]
  );
  await db.query('UPDATE orders SET dispute_id = $1 WHERE id = $2', [id, orderId]);
  created.disputes.push(id);
  return id;
}

async function orderStatus(orderId) {
  const row = await db.queryOne('SELECT status FROM orders WHERE id = $1', [orderId]);
  return row && row.status;
}

const stubPay = async ({ order }) => ({
  paymentId: `stub-pay-${String(order.id).slice(0, 8)}`,
  txid: `stub-txid-${String(order.id).slice(0, 8)}`,
});

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------
async function groupSchemaSanity() {
  await test('schema: 24 tables present', async () => {
    const row = await db.queryOne(
      "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'"
    );
    eq(row.n, 24, 'table count');
  });
  await test('schema: transition_order + ledger + sales functions present', async () => {
    const row = await db.queryOne(
      "SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('transition_order', 'payout_ledger_total', 'seller_total_sales')"
    );
    eq(row.n, 3, 'function count');
  });
}

async function groupStateMachine() {
  const buyer = await makeUser('buyer');
  const seller = await makeUser('seller');
  const arb = await makeUser('arb');

  await test('sm: escrow_paid -> shipped (with tracking)', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    eq(await orderStatus(o.id), 'shipped', 'status');
  });
  await test('sm: shipped -> delivered sets release_at', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    const row = await db.queryOne(
      'SELECT status, release_at IS NOT NULL AS has_release FROM orders WHERE id = $1',
      [o.id]
    );
    eq(row.status, 'delivered', 'status');
    check(row.has_release, 'release_at must be set');
  });
  await test('sm: delivered -> released by buyer (with receipt evidence)', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    await addReceiptEvidence(o.id, buyer.piUid);
    await db.transitionOrder(db, {
      orderId: o.id, toStatus: 'released', actorUid: buyer.piUid, actorRole: 'buyer',
    });
    eq(await orderStatus(o.id), 'released', 'status');
  });
  await test('sm: delivered -> released by cron after release_at', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    await db.query('UPDATE orders SET release_at = now() - interval \'1 day\' WHERE id = $1', [o.id]);
    await db.transitionOrder(db, {
      orderId: o.id, toStatus: 'released', actorUid: 'cron', actorRole: 'cron',
    });
    eq(await orderStatus(o.id), 'released', 'status');
  });
  await test('sm: delivered -> dispute_open by buyer inside the window', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    await db.transitionOrder(db, {
      orderId: o.id, toStatus: 'dispute_open', actorUid: buyer.piUid, actorRole: 'buyer',
    });
    eq(await orderStatus(o.id), 'dispute_open', 'status');
  });
  await test('sm: shipped -> dispute_open by buyer after ship deadline', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await db.query('UPDATE orders SET ship_deadline_at = now() - interval \'1 day\' WHERE id = $1', [o.id]);
    await db.transitionOrder(db, {
      orderId: o.id, toStatus: 'dispute_open', actorUid: buyer.piUid, actorRole: 'buyer',
    });
    eq(await orderStatus(o.id), 'dispute_open', 'status');
  });
  await test('sm: dispute_open -> resolved_partial by arbitrator', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    await db.transitionOrder(db, {
      orderId: o.id, toStatus: 'dispute_open', actorUid: buyer.piUid, actorRole: 'buyer',
    });
    await openDispute(o.id, buyer.piUid);
    await db.transitionOrder(db, {
      orderId: o.id, toStatus: 'resolved_partial', actorUid: arb.piUid, actorRole: 'arbitrator',
    });
    eq(await orderStatus(o.id), 'resolved_partial', 'status');
  });
  await test('sm: escrow_paid -> cancelled after refund payout (refund-first)', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await db.query(
      `INSERT INTO payouts (order_id, orig_payment_id, kind, amount_pi, recipient_uid,
          idempotency_key, status, network)
       VALUES ($1, $2, 'refund', 102.6, $3, $4, 'completed', 'testnet')`,
      [o.id, o.piPaymentId, buyer.piUid, `refund:${o.id}`]
    );
    await db.transitionOrder(db, {
      orderId: o.id, toStatus: 'cancelled', actorUid: buyer.piUid, actorRole: 'buyer',
    });
    eq(await orderStatus(o.id), 'cancelled', 'status');
  });
  await test('sm: forbidden transitions all raise invalid_transition', async () => {
    const cases = [
      // [from-state driver, to, actor, role]
      ['delivered', 'refunded', 'buyer'],
      ['escrow_paid', 'released', 'buyer'],
      ['escrow_paid', 'resolved_partial', 'arbitrator'],
      ['shipped', 'released', 'buyer'],
      ['delivered', 'cancelled', 'buyer'],
      ['dispute_open', 'shipped', 'seller'],
    ];
    for (const [from, to, role] of cases) {
      const l = await makeListing(seller.piUid);
      const o = await makeOrder(buyer.piUid, seller.piUid, l);
      if (from === 'delivered' || from === 'dispute_open') {
        await shipOrder(o.id, seller.piUid);
        await deliverOrder(o.id, seller.piUid);
      }
      if (from === 'shipped') await shipOrder(o.id, seller.piUid);
      if (from === 'dispute_open') {
        await db.transitionOrder(db, {
          orderId: o.id, toStatus: 'dispute_open', actorUid: buyer.piUid, actorRole: 'buyer',
        });
        await openDispute(o.id, buyer.piUid);
      }
      const actor = role === 'buyer' ? buyer.piUid : role === 'seller' ? seller.piUid : arb.piUid;
      await expectTransition(
        db.transitionOrder(db, { orderId: o.id, toStatus: to, actorUid: actor, actorRole: role }),
        'invalid_transition'
      );
    }
  });
  await test('sm: terminal states have no outgoing transitions', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    await addReceiptEvidence(o.id, buyer.piUid);
    await db.transitionOrder(db, {
      orderId: o.id, toStatus: 'released', actorUid: buyer.piUid, actorRole: 'buyer',
    });
    await expectTransition(
      db.transitionOrder(db, {
        orderId: o.id, toStatus: 'dispute_open', actorUid: buyer.piUid, actorRole: 'buyer',
      }),
      'invalid_transition'
    );
  });
}

async function groupC2Gate() {
  const buyer = await makeUser('buyer');
  const seller = await makeUser('seller');
  const arb = await makeUser('arb');

  await test('c2: refund from delivered is refused (409)', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    await expectTransition(
      db.transitionOrder(db, {
        orderId: o.id, toStatus: 'refunded', actorUid: arb.piUid, actorRole: 'arbitrator',
      }),
      'invalid_transition'
    );
  });
  await test('c2: release from escrow_paid is refused (409)', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await expectTransition(
      db.transitionOrder(db, {
        orderId: o.id, toStatus: 'released', actorUid: buyer.piUid, actorRole: 'buyer',
      }),
      'invalid_transition'
    );
  });
  await test('c2: arbitrator refund from dispute_open succeeds', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    await db.transitionOrder(db, {
      orderId: o.id, toStatus: 'dispute_open', actorUid: buyer.piUid, actorRole: 'buyer',
    });
    await openDispute(o.id, buyer.piUid);
    await db.transitionOrder(db, {
      orderId: o.id, toStatus: 'refunded', actorUid: arb.piUid, actorRole: 'arbitrator',
    });
    eq(await orderStatus(o.id), 'refunded', 'status');
  });
  await test('c2: cancel without a refund payout first is refused', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await expectTransition(
      db.transitionOrder(db, {
        orderId: o.id, toStatus: 'cancelled', actorUid: buyer.piUid, actorRole: 'buyer',
      }),
      'refund_first'
    );
  });
  await test('c2: cron release before release_at is refused', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    await expectTransition(
      db.transitionOrder(db, {
        orderId: o.id, toStatus: 'released', actorUid: 'cron', actorRole: 'cron',
      }),
      'release_too_early'
    );
  });
  await test('c2: dispute from shipped before the ship deadline is refused', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await expectTransition(
      db.transitionOrder(db, {
        orderId: o.id, toStatus: 'dispute_open', actorUid: buyer.piUid, actorRole: 'buyer',
      }),
      'ship_timeout_not_reached'
    );
  });
}

async function groupDoublePay() {
  const buyer = await makeUser('buyer');
  const seller = await makeUser('seller');
  await test('double-pay: two concurrent releases pay exactly once', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    await db.query('UPDATE orders SET release_at = now() - interval \'1 day\' WHERE id = $1', [o.id]);
    const slowStub = async ({ order }) => {
      await new Promise((r) => setTimeout(r, 80));
      return stubPay({ order });
    };
    const [r1, r2] = await Promise.all([
      cron.releaseOrderFromDb({ orderId: o.id, pay: slowStub }),
      cron.releaseOrderFromDb({ orderId: o.id, pay: slowStub }),
    ]);
    const released = [r1, r2].filter((r) => r.outcome === 'released').length;
    eq(released, 1, 'exactly one release, got ' + JSON.stringify([r1.outcome, r2.outcome]));
    const row = await db.queryOne(
      "SELECT count(*)::int AS n FROM payouts WHERE order_id = $1 AND kind = 'release' AND status = 'completed'",
      [o.id]
    );
    eq(row.n, 1, 'exactly one completed payout');
    const ledger = await db.queryOne(
      'SELECT payout_ledger_total($1, $2) AS total',
      [o.piPaymentId, 'testnet']
    );
    eq(Number(ledger.total), 98, 'ledger equals the seller share');
    eq(await orderStatus(o.id), 'released', 'status');
  });
}

async function groupDoubleSell() {
  const seller = await makeUser('seller');
  await test('double-sell: two concurrent reserves, one wins', async () => {
    const l = await makeListing(seller.piUid);
    const reserve = async () => db.withTx(async (tx) => {
      const rows = await tx.query(
        "UPDATE listings SET status = 'reserved' WHERE id = $1 AND status = 'active' RETURNING id",
        [l]
      );
      return rows.length;
    });
    const [a, b] = await Promise.all([reserve(), reserve()]);
    eq(a + b, 1, 'exactly one reserve succeeds');
    const row = await db.queryOne('SELECT status FROM listings WHERE id = $1', [l]);
    eq(row.status, 'reserved', 'status');
  });
}

async function groupIdempotency() {
  const buyer = await makeUser('buyer');
  const seller = await makeUser('seller');
  await test('idempotency: same key twice is rejected by UNIQUE', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    const key = `release:${o.id}:once`;
    await db.query(
      `INSERT INTO payouts (order_id, orig_payment_id, kind, amount_pi, recipient_uid,
          idempotency_key, status, network)
       VALUES ($1, $2, 'release', 98, $3, $4, 'completed', 'testnet')`,
      [o.id, o.piPaymentId, seller.piUid, key]
    );
    created.payouts.push(key);
    await expectError(
      db.query(
        `INSERT INTO payouts (order_id, orig_payment_id, kind, amount_pi, recipient_uid,
            idempotency_key, status, network)
         VALUES ($1, $2, 'release', 98, $3, $4, 'completed', 'testnet')`,
        [o.id, o.piPaymentId, seller.piUid, key]
      ),
      'duplicate key'
    );
  });
  await test('idempotency: replaying a completed release pays nothing twice', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    await db.query('UPDATE orders SET release_at = now() - interval \'1 day\' WHERE id = $1', [o.id]);
    const first = await cron.releaseOrderFromDb({ orderId: o.id, pay: stubPay });
    eq(first.outcome, 'released', 'first release');
    const second = await cron.releaseOrderFromDb({ orderId: o.id, pay: stubPay });
    eq(second.outcome, 'skipped', 'second call skips');
    check(
      second.reason === 'already_released' || second.reason === 'not_delivered',
      'second reason is already_released/not_delivered, got ' + second.reason
    );
    const row = await db.queryOne(
      "SELECT count(*)::int AS n FROM payouts WHERE order_id = $1 AND kind = 'release' AND status = 'completed'",
      [o.id]
    );
    eq(row.n, 1, 'still exactly one completed payout');
  });
}

async function groupCron() {
  const buyer = await makeUser('buyer');
  const seller = await makeUser('seller');
  await test('cron: batch selects only due + undisputed orders', async () => {
    const mk = async (past) => {
      const l = await makeListing(seller.piUid);
      const o = await makeOrder(buyer.piUid, seller.piUid, l);
      await shipOrder(o.id, seller.piUid);
      await deliverOrder(o.id, seller.piUid);
      await db.query(
        'UPDATE orders SET release_at = now() + ($1::int * interval \'1 day\') WHERE id = $2',
        [past ? -1 : 1, o.id]
      );
      return o;
    };
    const due = await mk(true);
    const notDue = await mk(false);
    // Disputed order: open the dispute FIRST (while the window is open),
    // then move release_at into the past — the batch must still skip it
    // because the dispute is open.
    const disputed = await mk(false);
    await db.transitionOrder(db, {
      orderId: disputed.id, toStatus: 'dispute_open', actorUid: buyer.piUid, actorRole: 'buyer',
    });
    await openDispute(disputed.id, buyer.piUid);
    await db.query(
      'UPDATE orders SET release_at = now() - interval \'1 day\' WHERE id = $1',
      [disputed.id]
    );
    const batch = await db.withTx(async (tx) => cron.selectDueOrders(tx, 'testnet', 10));
    const ids = batch.map((r) => r.id);
    check(ids.indexOf(due.id) !== -1, 'due order is selected');
    check(ids.indexOf(notDue.id) === -1, 'not-due order is not selected');
    check(ids.indexOf(disputed.id) === -1, 'disputed order is not selected');
  });
  await test('cron: stale processing row without Pi ids is retried', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    await db.query('UPDATE orders SET release_at = now() - interval \'1 day\' WHERE id = $1', [o.id]);
    await db.query(
      `INSERT INTO payouts (order_id, orig_payment_id, kind, amount_pi, recipient_uid,
          idempotency_key, status, network, created_at)
       VALUES ($1, $2, 'release', 98, $3, $4, 'processing', 'testnet', now() - interval '20 minutes')`,
      [o.id, o.piPaymentId, seller.piUid, `release:${o.id}:stale`]
    );
    const r = await cron.releaseOrderFromDb({ orderId: o.id, pay: stubPay });
    eq(r.outcome, 'released', 'stale attempt is retried, got ' + JSON.stringify(r));
  });
  await test('cron: stale processing row WITH Pi ids resumes the SAME payment, never creates a second one (PR #40, B2-02)', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    await db.query('UPDATE orders SET release_at = now() - interval \'1 day\' WHERE id = $1', [o.id]);
    await db.query(
      `INSERT INTO payouts (order_id, orig_payment_id, kind, amount_pi, recipient_uid,
          idempotency_key, status, network, pi_payment_id, txid, created_at)
       VALUES ($1, $2, 'release', 98, $3, $4, 'processing', 'testnet', 'pi-stuck-1', 'tx-stuck-1', now() - interval '20 minutes')`,
      [o.id, o.piPaymentId, seller.piUid, `release:${o.id}:stuck`]
    );
    // The pay double for the retry: payViaPi resolves the known payment
    // via Pi and returns ITS ids (no new payment is created). The stub
    // proves it by returning exactly the resumed ids it was handed.
    let payCalls = 0;
    const resumeStub = async (spec) => {
      payCalls += 1;
      eq(spec.resumePaymentId, 'pi-stuck-1', 'pay fn receives the stuck payment id to resume');
      eq(spec.resumeTxid, 'tx-stuck-1', 'pay fn receives the stuck txid');
      return { paymentId: spec.resumePaymentId, txid: spec.resumeTxid };
    };
    const r = await cron.releaseOrderFromDb({ orderId: o.id, pay: resumeStub });
    eq(r.outcome, 'released', 'retry outcome is released, got ' + JSON.stringify(r));
    eq(r.paymentId, 'pi-stuck-1', 'the SAME payment id is finished, not a new one');
    eq(payCalls, 1, 'the pay function is called once, to resolve the stuck payment');
    const done = await db.queryOne(
      "SELECT count(*)::int AS n FROM payouts WHERE order_id = $1 AND kind = 'release' AND status = 'completed'",
      [o.id]
    );
    eq(done.n, 1, 'exactly one completed payout');
    const doneRow = await db.queryOne(
      "SELECT pi_payment_id FROM payouts WHERE order_id = $1 AND kind = 'release' AND status = 'completed'",
      [o.id]
    );
    eq(doneRow.pi_payment_id, 'pi-stuck-1', 'the completed row carries the original payment id');
    const oldRow = await db.queryOne(
      "SELECT status, pi_payment_id, idempotency_key FROM payouts WHERE order_id = $1 AND kind = 'release' AND idempotency_key LIKE '%:stale-failed:%'",
      [o.id]
    );
    eq(oldRow.status, 'failed', 'the stale row is marked failed (audit trail)');
    eq(oldRow.pi_payment_id, 'pi-stuck-1', 'the stale row keeps the Pi id recorded');
  });
}

async function groupNetworkIsolation() {
  const buyer = await makeUser('buyer');
  const seller = await makeUser('seller');
  await test('network: testnet rows invisible to mainnet queries', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    const mainnetRows = await db.query(
      'SELECT id FROM orders WHERE id = $1 AND network = $2',
      [o.id, 'mainnet']
    );
    eq(mainnetRows.length, 0, 'testnet order not visible as mainnet');
    const ledger = await db.queryOne(
      'SELECT payout_ledger_total($1, $2) AS total',
      [o.piPaymentId, 'mainnet']
    );
    eq(Number(ledger.total), 0, 'mainnet ledger starts at zero');
    const sales = await db.queryOne(
      'SELECT seller_total_sales($1, $2) AS total',
      [seller.piUid, 'mainnet']
    );
    eq(Number(sales.total), 0, 'mainnet seller sales start at zero');
  });
}

async function groupF11() {
  const buyer = await makeUser('buyer');
  const seller = await makeUser('seller');
  const arb = await makeUser('arb');

  await test('f11: active listing without media is rejected at COMMIT', async () => {
    const id = uid();
    let threw = false;
    try {
      await db.withTx(async (tx) => {
        await tx.query(
          `INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network)
           VALUES ($1, $2, 'No media item', 100, 102, 'testnet')`,
          [id, seller.piUid]
        );
      });
    } catch (err) {
      threw = true;
      check(
        (err.message || '').indexOf('missing_listing_media') !== -1,
        'error must be missing_listing_media, got: ' + err.message
      );
    }
    check(threw, 'listing without media must be rejected');
  });
  await test('f11: buyer confirm without receipt evidence SUCCEEDS (relaxed 2026-11-28)', async () => {
    // Owner decision 2026-11-28: the buyer confirms receipt with a button
    // tap; filming at receipt is OPTIONAL. The receipt gate is gone — a
    // confirm with no evidence on file must succeed, and evidence attached
    // voluntarily is still recorded (see addReceiptEvidence in the sm test).
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    await db.transitionOrder(db, {
      orderId: o.id, toStatus: 'released', actorUid: buyer.piUid, actorRole: 'buyer',
    });
    eq(await orderStatus(o.id), 'released', 'status');
  });
  await test('f11: AI recommendation is advisory — decision stays human', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    await deliverOrder(o.id, seller.piUid);
    await db.transitionOrder(db, {
      orderId: o.id, toStatus: 'dispute_open', actorUid: buyer.piUid, actorRole: 'buyer',
    });
    const d = await openDispute(o.id, buyer.piUid);
    await db.query(
      `UPDATE disputes SET ai_recommendation = 'refund', ai_reason = 'item not as described',
         ai_compared_at = now(), ai_model = 'vision-test' WHERE id = $1`,
      [d]
    );
    const row = await db.queryOne(
      'SELECT decision, ai_recommendation FROM disputes WHERE id = $1',
      [d]
    );
    eq(row.decision, null, 'AI never writes the decision');
    eq(row.ai_recommendation, 'refund', 'AI recommendation stored');
    await expectError(
      db.query(
        `UPDATE disputes SET decision = 'refund', status = 'decided', decided_at = now()
          WHERE id = $1`,
        [d]
      ),
      'disputes_decision_needs_human'
    );
  });
  await test('f11: extension flow — buyer rejects, seller escalates with proof, support approves', async () => {
    const l = await makeListing(seller.piUid);
    const o = await makeOrder(buyer.piUid, seller.piUid, l);
    await shipOrder(o.id, seller.piUid);
    const ext = uid();
    await db.query(
      `INSERT INTO extension_requests (id, order_id, requested_by_uid, buyer_uid, requested_days, reason)
       VALUES ($1, $2, $3, $4, 7, 'courier delay')`,
      [ext, o.id, seller.piUid, buyer.piUid]
    );
    created.extensionRequests.push(ext);
    // Second open request for the same order is rejected.
    await expectError(
      db.query(
        `INSERT INTO extension_requests (order_id, requested_by_uid, buyer_uid, requested_days, reason)
         VALUES ($1, $2, $3, 3, 'second')`,
        [o.id, seller.piUid, buyer.piUid]
      ),
      'idx_ext_one_open'
    );
    // Buyer rejects.
    await db.query(
      "UPDATE extension_requests SET status = 'rejected', buyer_decided_at = now() WHERE id = $1",
      [ext]
    );
    // Escalation without courier proof is rejected.
    await expectError(
      db.query(
        "UPDATE extension_requests SET status = 'escalated' WHERE id = $1",
        [ext]
      ),
      'ext_escalated_needs_proof'
    );
    // Escalation with tracking proof, then support approves.
    await db.query(
      `UPDATE extension_requests SET status = 'escalated',
         courier_proof_ref = 'https://tracking.example/AWB1', courier_proof_kind = 'tracking'
       WHERE id = $1`,
      [ext]
    );
    await db.query(
      `UPDATE extension_requests SET status = 'support_approved',
         support_decided_by_uid = $2, support_decided_at = now(),
         new_ship_deadline_at = now() + interval '7 days' WHERE id = $1`,
      [ext, arb.piUid]
    );
    const row = await db.queryOne('SELECT status FROM extension_requests WHERE id = $1', [ext]);
    eq(row.status, 'support_approved', 'support approves after courier proof');
  });
}

async function groupMigration() {
  skipped += 1;
  console.log('SKIP  migration/legacy: needs the KV import script (phase 2, after the push) — not faked as passed');
}

// ---------------------------------------------------------------------------
// Cleanup (best effort). All deletes run in ONE transaction so the
// deferred listing-media gate evaluates at COMMIT, when the rows are
// already gone: deleting media of an active listing one statement at a
// time would trip the gate, correctly — the gate protects the audit trail,
// and test rows are removed as a unit. (The receipt-evidence gate was
// removed 2026-11-28; receipt evidence deletes freely.)
async function cleanup() {
  await db.withTx(async (tx) => {
    const del = async (text, ids) => {
      if (!ids.length) return;
      const placeholders = ids.map((_, i) => `$${i + 1}`).join(', ');
      // Replacement via a function: a plain string replacement would
      // interpret the $1/$2 in `placeholders` as capture-group refs.
      await tx.query(text.replace('$$', () => placeholders), ids);
    };
    await tx.query('UPDATE orders SET dispute_id = NULL WHERE id = ANY($1)', [created.orders]);
    await del('DELETE FROM order_receipt_evidence WHERE order_id IN ($$)', created.orders);
    await del('DELETE FROM listing_media WHERE listing_id IN ($$)', created.listings);
    await del('DELETE FROM extension_requests WHERE id IN ($$)', created.extensionRequests);
    await del('DELETE FROM dispute_evidence WHERE dispute_id IN ($$)', created.disputes);
    await del('DELETE FROM escrow_events WHERE order_id IN ($$)', created.orders);
    await del('DELETE FROM order_events WHERE order_id IN ($$)', created.orders);
    await del('DELETE FROM payouts WHERE order_id IN ($$)', created.orders);
    await del('DELETE FROM payments WHERE order_id IN ($$)', created.orders);
    await del('DELETE FROM disputes WHERE id IN ($$)', created.disputes);
    await del('DELETE FROM orders WHERE id IN ($$)', created.orders);
    await del('DELETE FROM carts WHERE listing_id IN ($$)', created.listings);
    await del('DELETE FROM listings WHERE id IN ($$)', created.listings);
    await del('DELETE FROM users WHERE pi_uid IN ($$)', created.users);
  }).catch((err) => {
    console.log('cleanup warning: ' + err.message);
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  console.log(`Jiro Plan B DB regression — run ${RUN} (branch only)`);
  try {
    await groupSchemaSanity();
    await groupStateMachine();
    await groupC2Gate();
    await groupDoublePay();
    await groupDoubleSell();
    await groupIdempotency();
    await groupCron();
    await groupNetworkIsolation();
    await groupF11();
    await groupMigration();
  } finally {
    await cleanup();
  }
  console.log(`\nDB regression: ${passed} passed, ${failed} failed, ${skipped} skipped`);
  if (failures.length) {
    console.log('Failures:');
    failures.forEach((f) => console.log('  - ' + f));
  }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('Suite crashed:', err);
  process.exit(1);
});
