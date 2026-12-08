// Jiro — Postgres client library (Plan B, Phase 1).
// NEW FILE (not in the F1–F10 push list). Required by the DB-backed
// endpoints and by test_db_regression.js.
//
// Driver: @neondatabase/serverless (Neon docs, verified 2026-11-28).
//   - One-shot queries go over HTTP: neon(DATABASE_URL) + sql.query().
//     No TCP connection is held — the right shape for Vercel serverless.
//   - Interactive transactions CANNOT run over HTTP: the HTTP path has no
//     session, so a later statement cannot depend on an earlier result
//     (SELECT ... FOR UPDATE, then a conditional INSERT/UPDATE).
//     withTx() therefore uses the driver's WebSocket Pool (pg-compatible),
//     connected and closed INSIDE the handler — exactly the shape Neon
//     documents for interactive transactions in serverless environments.
//   - withTx prefers DATABASE_URL_UNPOOLED (direct) when present: a
//     session with BEGIN/COMMIT needs a real Postgres session, and the
//     pooled PgBouncer URL is in transaction mode. HTTP queries always
//     use the pooled DATABASE_URL, per the design doc.
// No secrets here: DATABASE_URL / DATABASE_URL_UNPOOLED / APP_NETWORK
// come from Vercel env vars only. This module never logs them.
//
// Install (POST-PUSH step — package.json is in the F1–F10 push list, so
// the dependency is added after the push, see the Phase 1 report):
//   npm install @neondatabase/serverless   (needs Node >= 19; Vercel runs 22)

'use strict';

function loadDriver() {
  try {
    // eslint-disable-next-line global-require
    return require('@neondatabase/serverless');
  } catch (e) {
    throw new Error(
      '@neondatabase/serverless is not installed — run `npm install @neondatabase/serverless` ' +
      '(post-push step) and redeploy. Original error: ' + (e && e.message)
    );
  }
}

function databaseUrl() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set (Neon link missing in Vercel env vars)');
  return url;
}

// The app network, set by the server from the environment — never from the
// client (design §0.1). jiro-site must have APP_NETWORK=testnet;
// validation-key will have APP_NETWORK=mainnet.
//
// PR #73 (V8-P3): APP_NETWORK is REQUIRED — there is no default. The old
// code defaulted a missing var to 'testnet', which silently weakened the
// A2U and demo-purchase gates: a Mainnet project that lost the var would
// have believed itself Testnet while its keys and wallet were Mainnet,
// and would have paid real Pi. A missing or blank var now throws, and
// every caller fails closed: the gates (a2uNetworkAllowed,
// demoPurchasesAllowed) catch and refuse, and the money paths abort
// before any Pi call or row write.
function network() {
  const raw = process.env.APP_NETWORK;
  if (raw == null || String(raw).trim() === '') {
    throw new Error('APP_NETWORK is not set — it is required (must be "testnet" or "mainnet")');
  }
  const n = String(raw).trim().toLowerCase();
  if (n !== 'testnet' && n !== 'mainnet') {
    throw new Error('APP_NETWORK must be "testnet" or "mainnet", got: ' + n);
  }
  return n;
}

let _sql = null;
function getSql() {
  if (!_sql) {
    const { neon } = loadDriver();
    _sql = neon(databaseUrl());
  }
  return _sql;
}

// One-shot query over HTTP. Returns the rows array.
// NUMERIC values come back as strings — callers must convert with
// Number() and compare with the 0.001 tolerance (existing code style).
async function query(text, params) {
  const sql = getSql();
  const rows = await sql.query(text, params || []);
  return rows;
}

async function queryOne(text, params) {
  const rows = await query(text, params);
  return rows.length ? rows[0] : null;
}

// Interactive transaction (WebSocket Pool, pg-compatible).
// fn receives a tx client with the same query()/queryOne() shape, bound
// to the transaction. Commits on success, rolls back on any error.
// The Pool is created per call and closed in `finally` — nothing is held
// across invocations (serverless-safe).
async function withTx(fn) {
  const { Pool } = loadDriver();
  const connectionString =
    process.env.DATABASE_URL_UNPOOLED || databaseUrl();
  const pool = new Pool({ connectionString });
  const client = await pool.connect();
  const tx = {
    query: async (text, params) => (await client.query(text, params || [])).rows,
    queryOne: async (text, params) => {
      const rows = await client.query(text, params || []);
      return rows.rows.length ? rows.rows[0] : null;
    },
  };
  try {
    await client.query('BEGIN');
    const out = await fn(tx);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already gone */ }
    throw err;
  } finally {
    try { client.release(); } catch (_) { /* ignore */ }
    try { await pool.end(); } catch (_) { /* ignore */ }
  }
}

// --- transition_order() wrapper ------------------------------------------------
// Calls the DB state-machine function (schema.sql). `db` is either this
// module (HTTP one-shot) or a withTx client — both expose query().
// Returns the new status string. Raises on any invalid transition; use
// isTransitionError()/transitionCode() to map it to an HTTP 409.
async function transitionOrder(db, opts) {
  const { orderId, toStatus, actorUid, actorRole, detail, shipTimeoutDays } = opts;
  const rows = await db.query(
    'SELECT transition_order($1, $2, $3, $4, $5::jsonb, $6) AS status',
    [
      orderId,
      toStatus,
      actorUid || null,
      actorRole,
      JSON.stringify(detail || {}),
      shipTimeoutDays == null ? 14 : shipTimeoutDays,
    ]
  );
  return rows[0].status;
}

// --- error mapping -----------------------------------------------------------
// transition_order() raises SQLSTATE P0001 with messages prefixed by a code:
// invalid_transition, invalid_actor, missing_tracking, missing_receipt_evidence,
// missing_listing_media, refund_first, order_not_found, ship_timeout_not_reached,
// inspection_window_over, release_too_early. The API maps these to HTTP 409;
// anything else is a 500.
// 'missing_receipt_evidence' is LEGACY (kept for mixed deployments): the
// receipt-evidence gate was REMOVED 2026-11-28 (owner decision — a button
// tap confirms receipt); the current schema never raises it.
const TRANSITION_CODES = [
  'invalid_transition',
  'invalid_actor',
  'missing_tracking',
  'missing_receipt_evidence',
  'missing_listing_media',
  'refund_first',
  'order_not_found',
  'ship_timeout_not_reached',
  'inspection_window_over',
  'release_too_early',
];

function transitionCode(err) {
  const msg = String((err && err.message) || '');
  for (const code of TRANSITION_CODES) {
    if (msg === code || msg.indexOf(code + ':') === 0) return code;
  }
  return null;
}

function isTransitionError(err) {
  return transitionCode(err) !== null;
}

// canTransition(db, from, to) — the transition edge probe (schema.sql
// can_transition): true when the (from, to) edge exists at all. Actor /
// window / dispute checks are NOT probed — transition_order() enforces
// them when it runs. `db` is either this module or a withTx client.
async function canTransition(db, from, to) {
  const rows = await db.query('SELECT can_transition($1, $2) AS ok', [from, to]);
  return !!(rows[0] && rows[0].ok);
}

// --- payout helpers (Plan B integration) ------------------------------------
// payoutLedgerTotal: the computed ledger for one original payment —
// SUM(amount_pi) over payouts with status completed/processing for
// (orig_payment_id, network). Never a stored counter (design §2.2).
async function payoutLedgerTotal(origPaymentId) {
  const row = await queryOne(
    'SELECT payout_ledger_total($1, $2) AS total',
    [origPaymentId, network()]
  );
  return Number((row && row.total) || 0);
}

// sellerTotalSalesDb: the seller's total sales for the 200 Pi unverified-
// seller cap — SUM(amount_seller_pi) over the seller's orders in the
// money-held/paid states. Same SQL function the regression suite uses.
async function sellerTotalSalesDb(sellerUid) {
  const row = await queryOne(
    'SELECT seller_total_sales($1, $2) AS total',
    [sellerUid, network()]
  );
  return Number((row && row.total) || 0);
}

// recordPayout: insert one payouts row. `tx` is a withTx client (the
// caller owns the transaction — the payout row and the order transition
// must commit together); `db` (this module) may be passed for a one-shot
// insert outside a transaction. The idempotency_key UNIQUE constraint is
// the backstop against double-pay — a duplicate raises, the caller maps
// it to a replay/409, never to a second payment.
async function recordPayout(dbOrTx, row) {
  const rows = await dbOrTx.query(
    `INSERT INTO payouts
       (order_id, orig_payment_id, kind, amount_pi, recipient_uid,
        idempotency_key, pi_payment_id, txid, status, attempt_id,
        network, result)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
     RETURNING id`,
    [
      row.orderId || null,
      row.origPaymentId,
      row.kind,
      row.amount,
      row.recipientUid,
      row.idempotencyKey,
      row.piPaymentId || null,
      row.txid || null,
      row.status || 'pending',
      row.attemptId || null,
      network(),
      row.result ? JSON.stringify(row.result) : null,
    ]
  );
  return rows[0].id;
}

module.exports = {
  network,
  query,
  queryOne,
  withTx,
  transitionOrder,
  transitionCode,
  isTransitionError,
  canTransition,
  payoutLedgerTotal,
  sellerTotalSalesDb,
  recordPayout,
  // Exposed for tests only: lets a test assert the driver is loadable.
  _loadDriver: loadDriver,
};
