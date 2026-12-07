// Jiro — 5-day auto-release cron (Plan B, integration).
// GET or POST /api/cron/auto-release
//
// Design §3: Vercel Crons calls this every 15 min (daily legacy cron
// as fallback). Each run releases at most BATCH_LIMIT delivered orders
// whose 5-day inspection window ended and which have no open dispute.
// The run stops early when the 10s Hobby budget gets tight; the next run
// continues from release_at — no cursor state is kept.
//
// Auth: Authorization: Bearer <CRON_SECRET> (Vercel sends it with
// scheduled calls). No Pi token is accepted here. If CRON_SECRET is not
// set, the endpoint refuses to run (fail closed).
//
// The release routine lives in api/payments/_release.js (the SHARED
// routine /api/payments/release.js also calls); this file keeps only the
// HTTP handler and re-exports releaseOrderFromDb / selectDueOrders /
// payViaPi so test_db_regression.js can exercise them with a stubbed
// `pay` function — no real Pi call in tests.
'use strict';

const db = require('../payments/_db');
const releaseDb = require('../payments/_release');
const ai = require('../payments/_ai');

const BATCH_LIMIT = releaseDb.BATCH_LIMIT;
const TIME_BUDGET_MS = releaseDb.TIME_BUDGET_MS;
const STALE_PROCESSING_MINUTES = releaseDb.STALE_PROCESSING_MINUTES;
const releaseOrderFromDb = releaseDb.releaseOrderFromDb;
const selectDueOrders = releaseDb.selectDueOrders;
const payViaPi = releaseDb.payViaPi;

// --- handler -----------------------------------------------------------------
async function handler(req, res) {
  const started = Date.now();
  // PR #61 (F3): Vercel Crons calls the path with GET (Authorization:
  // Bearer CRON_SECRET); POST is kept so the old schedules-based call
  // and manual POSTs keep working. Any other method is still 405.
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error('[cron auto-release] CRON_SECRET is not set — refusing to run');
    return res.status(500).json({ ok: false, error: 'cron_not_configured' });
  }
  if ((req.headers.authorization || '') !== `Bearer ${secret}`) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }

  // F11 AI arbitration sweeper — PR #69 (§9): advance at most ONE stuck
  // AI run (running for > 10 min without a poll) by one step. It runs
  // FIRST, before the batch select and the release loop. The old code
  // ran it only when the release loop had finished in under 1 second
  // (Date.now() - started < 1000) — a Neon round-trip alone usually
  // costs more than that, so the fallback almost never fired: run
  // ai-mx4j857x sat at analyze_seller for 76 minutes across ~5 cron
  // cycles on 2026-12-01 while the sweeper silently skipped it every
  // time (diagnosis (و)). Running it first costs at most one AI step
  // (~8.5s worst case, only when a stuck run actually exists; with no
  // stuck run it is one cheap SELECT); the release loop below already
  // stops early on its own 8s budget, so a slow AI step only slips
  // releases to the next 15-minute cycle — harmless for 5-day windows.
  // The admin page's polling stays the primary driver; this is the
  // fallback. A sweeper failure never fails the run.
  let aiSwept = null;
  try {
    aiSwept = await ai.sweepStuckRuns({ maxRuns: 1 });
  } catch (e) {
    aiSwept = { swept: 0, advanced: 0, failed: 0, skipped: 'sweeper_error' };
  }

  const network = db.network();
  let batch;
  try {
    batch = await db.withTx(async (tx) => selectDueOrders(tx, network, BATCH_LIMIT));
  } catch (err) {
    console.error('[cron auto-release] batch select failed', err);
    return res.status(500).json({ ok: false, error: 'db_error' });
  }

  const results = [];
  let released = 0;
  let skipped = 0;
  let failed = 0;
  let stoppedEarly = false;
  for (const candidate of batch) {
    if (Date.now() - started > TIME_BUDGET_MS) {
      stoppedEarly = true;
      break;
    }
    try {
      const r = await releaseOrderFromDb({ orderId: candidate.id });
      results.push({ orderId: candidate.id, ...r });
      if (r.outcome === 'released') released += 1;
      else if (r.outcome === 'skipped') skipped += 1;
      else failed += 1;
    } catch (err) {
      failed += 1;
      results.push({
        orderId: candidate.id,
        outcome: 'failed',
        reason: (err && err.message) || 'unknown',
      });
    }
  }

  // PR #41 (D3-12/B2-03): paid-without-order sweep — backfill
  // completed Pi payments with no server order (or refund when the
  // listing is gone). Runs after the AI sweeper, only when enough of
  // the 10s Hobby budget remains; a sweep failure never fails the
  // run. The sweep itself stops when its budget gets tight (max 3
  // items per run).
  let paidSwept = null;
  const _remaining = TIME_BUDGET_MS - (Date.now() - started);
  if (_remaining > 2500) {
    try {
      paidSwept = await releaseDb.sweepPaidWithoutOrder({ maxRows: 3, budgetMs: _remaining - 1500 });
    } catch (e) {
      paidSwept = { checked: 0, order_created: 0, refunded: 0, already: 0, failed: 0, skipped: 1, reason: 'sweeper_error' };
    }
  }
  // PR #46 (DB3-15): stale-'processing' payout sweeper — fail orphaned
  // attempts (no Pi ids, older than STALE_PROCESSING_MINUTES) so the
  // ledger stops counting them and a retry can proceed. Only when
  // budget remains; a sweep failure never fails the run.
  let staleSwept = null;
  const _remaining2 = TIME_BUDGET_MS - (Date.now() - started);
  if (_remaining2 > 2500) {
    try {
      staleSwept = await releaseDb.sweepStalePayouts({ maxRows: 10, budgetMs: _remaining2 - 1500 });
    } catch (e) {
      staleSwept = { checked: 0, swept: 0, ids: [], payments: [], skipped: 1, reason: 'sweeper_error' };
    }
  }
  // PR #48 (DB3-02): overdue-dispute escalation sweep — mark open
  // disputes past their 72h deadline as escalated and log one audit row
  // each, so the admin sees them. Escalation only: this never decides
  // a dispute and never moves money. Only when budget remains; a sweep
  // failure never fails the run.
  let overdueSwept = null;
  const _remaining3 = TIME_BUDGET_MS - (Date.now() - started);
  if (_remaining3 > 2500) {
    try {
      overdueSwept = await releaseDb.sweepOverdueDisputes({ maxRows: 10, budgetMs: _remaining3 - 1500 });
    } catch (e) {
      overdueSwept = { checked: 0, escalated: 0, ids: [], orderIds: [], skipped: 1, reason: 'sweeper_error' };
    }
  }
  // PR #68: 30-day purge of verification docs + dispute evidence —
  // runs at most once a day (guarded by purge_runs in migration 016),
  // only when budget remains; a purge failure never fails the run.
  // It runs BEFORE the health report below so the report's purge
  // section reflects today's run.
  let purgeSwept = null;
  const _remaining5 = TIME_BUDGET_MS - (Date.now() - started);
  if (_remaining5 > 2500) {
    try {
      purgeSwept = await releaseDb.sweepPurgeExpiredEvidence({ maxRows: 20, budgetMs: _remaining5 - 1500 });
    } catch (e) {
      purgeSwept = { ran: false, skipped: 1, reason: 'purge_error' };
    }
  }
  // PR #57 (M-6): light daily health report — first cron run after
  // 06:00 UTC each day computes one small report (stuck payouts,
  // paid-without-order, overdue disputes, AI failures, stale escrow)
  // into daily_health_reports (migration 011), so a silent failure is
  // visible in the admin room the next morning instead of by chance.
  // Best-effort: a failure never fails the run, and the step runs only
  // when budget remains (it is last, after the overdue sweep, so the
  // report reflects the post-sweep state).
  let healthReport = null;
  const _remaining4 = TIME_BUDGET_MS - (Date.now() - started);
  if (_remaining4 > 2500) {
    try {
      healthReport = await releaseDb.maybeComputeDailyHealthReport({ budgetMs: _remaining4 - 1500 });
    } catch (e) {
      healthReport = { computed: false, skipped: 1, reason: 'health_error' };
    }
  }
  return res.status(200).json({
    ok: true,
    network,
    released,
    skipped,
    failed,
    stoppedEarly,
    aiSwept,
    paidSwept,
    staleSwept,
    overdueSwept,
    purgeSwept,
    healthReport,
    ms: Date.now() - started,
    results,
  });
}

module.exports = handler;
module.exports.releaseOrderFromDb = releaseOrderFromDb;
module.exports.selectDueOrders = selectDueOrders;
module.exports.payViaPi = payViaPi;
module.exports.BATCH_LIMIT = BATCH_LIMIT;
module.exports.TIME_BUDGET_MS = TIME_BUDGET_MS;
module.exports.STALE_PROCESSING_MINUTES = STALE_PROCESSING_MINUTES;
