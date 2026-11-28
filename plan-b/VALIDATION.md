# Plan B Phase 1 — validation notes (how to re-run)
**Date:** 2026-11-28 — **Status:** schema + suite validated against local
Postgres 16; the Node suite still needs ONE run against a Neon branch
(it cannot run against local Postgres with the real Neon driver).

## Integration (2026-11-28) — what changed after Phase 1
- Schema is now **24 tables** (added `order_items`) + `can_transition()`
  (the transition edge probe). The buyer **receipt-evidence gate is
  REMOVED** (owner decision 2026-11-28: a button tap confirms receipt;
  evidence is optional, recorded for AI arbitration) — the gate function
  + trigger are gone; `transition_order()` buyer-confirm no longer checks
  evidence. The f11 receipt test is inverted (confirm WITHOUT evidence
  must succeed). `orders.listing_id` is nullable (a cart order lists its
  lines in `order_items`); `payments.order_payload` (JSONB) holds the
  approve-time order (incomplete.js re-verifies from it); `payouts.result`
  (JSONB) holds the full payout result for exact replays;
  `order_items` has a UNIQUE (order_id, listing_id) index; the coupons
  JIRO10 (10%) + WELCOME5 (5%) are seeded (coupon_redemptions.code is a
  FK to coupons.code).
- `_db.js` gained `canTransition`, `payoutLedgerTotal`,
  `sellerTotalSalesDb`, `recordPayout`. `_lib.js` gained the DB-backed
  registry layer (DB → KV → memory; `dbEnabled()` = DATABASE_URL set;
  rate-limit counters ALWAYS stay in KV). New `api/payments/_release.js`
  (shared payout routine: claim → pay → finalize) — `release.js` calls it
  for every kind; `api/cron/auto-release.js` is now a thin handler that
  requires it. The 8 endpoints are rewired (approve/complete/incomplete/
  sign/release/a2u/admin/mine) + `vercel.json` Schedules (every 15 min).
- **Driver-shadowing gotcha (local runs only):** after `npm install`
  in `jiro-site`, the REAL `@neondatabase/serverless` in
  `jiro-site/node_modules` shadows the `/tmp/pgtest` shim (Node resolves
  from `_db.js`'s directory upward before NODE_PATH), so the suite fails
  with `fetch failed` / ECONNREFUSED against a local `postgres://` URL.
  Fix: `mv jiro-site/node_modules/@neondatabase/serverless
  /tmp/real-driver-bak`, run the suite with
  `NODE_PATH=/tmp/pgtest/node_modules`, then move it back and verify it
  loads. Never run the suite against the real `jiro-testnet` database.
- Integration decisions (recorded, not owner words): the orders row is
  created at COMPLETE (not approve — the table has no pending state);
  listings are a REGISTRY only in this phase (sign-time stubs for UUID
  ids; numeric legacy ids keep the KV path); the coupon is claimed
  atomically at complete (no approve-time reservation row in the DB);
  `recordSellerSale` / ledgerAdd are DB no-ops (the rows ARE the record);
  a refund from 'delivered' is refused by the state machine
  (delivered → refunded is not an edge — the buyer opens a dispute and
  the arbitrator decides); an admin release from 'delivered' is refused
  too (delivered → released allows buyer/cron only — the admin acts via
  the dispute path); a refund that cancels an unshipped order ends
  'cancelled' (refund-first satisfied by the payout row).

## What was validated (local Postgres 16, throwaway DBs)
- `plan-b/schema.sql` applies cleanly (0 errors), is idempotent on re-run,
  creates 23 tables + 5 functions + 16 triggers.
- SQL smoke test (`/tmp/smoke-test.sql` — ephemeral; re-create from the
  suite if needed): all cases passed — 36-char uid CHECK, listing media
  gate (blocks active-without-media at COMMIT; allows listing+media in one
  tx; blocks stripping the only video from an active listing), receipt gate
  (buyer confirm needs unboxing video + photo), C2 gate (no refund from
  delivered, no release from escrow_paid), dispute rules (one open per
  order, AI advisory only, decision needs a human + amounts), cancel
  refund-first, ledger (failed payouts excluded), idempotency UNIQUE,
  cron batch selection (due + undisputed only), extension flow, network
  isolation (mainnet ledger starts at 0).
- Two real bugs were found and fixed by the validation itself:
  1. Postgres CHECK constraints cannot be DEFERRABLE — the F11 gates are
     now DEFERRABLE *constraint triggers* that re-read the current row
     (a deferred row trigger otherwise sees the stale event-time row).
  2. `transition_order()` rejected the natural call order (dispute marked
     decided, then transition). It now accepts either order.
- Full Node suite run (local Postgres via a `pg`-backed shim of
  @neondatabase/serverless in /tmp): **30 passed, 0 failed, 1 skipped**
  (re-run 2026-11-28 ~11:40 UTC after fixing the 1 test bug + cleanup;
  the 1 skip is the migration/KV-import test, intentionally not faked).
  No cleanup warnings on the passing run.
- `node --check` clean on _db.js, auto-release.js, test_db_regression.js.
- The test dry-run guard works (no TEST_DATABASE_URL → exit 2).
- The 19 F1–F10 push files were NOT touched (mtimes verified).
- Schema file sha256 verified identical to the file applied in the test.
- Environment gotcha: the VM was reset mid-task (apt installs, /tmp,
  running Postgres all lost; ~/workspace survived). Rebuild took ~25 min
  mostly because `apt-get update` runs at ~25 kB/s through the proxy.
  Also: `npm install` prunes the /tmp shim as extraneous — create the
  shim files AFTER `npm install pg` finishes, never in parallel with it.

## Re-running validation after an environment reset
The VM's system state is ephemeral (apt installs, /tmp, running Postgres
can disappear on reset); ~/workspace survives. To re-validate:
```
sudo apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql
sudo pg_ctlcluster 16 main start
sudo -u postgres psql -c "CREATE DATABASE jiro_suite;"
sudo -u postgres psql -c "CREATE ROLE jirotest LOGIN PASSWORD '<pick-a-local-password>';"
sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE jiro_suite TO jirotest;"
sudo -u postgres psql -d jiro_suite -c "GRANT ALL ON SCHEMA public TO jirotest;"
cp ~/workspace/your_files/jiro-payment-deploy/plan-b/schema.sql /tmp/schema-test.sql
PGPASSWORD='<pick-a-local-password>' psql -h localhost -U jirotest -d jiro_suite -q -f /tmp/schema-test.sql
mkdir -p /tmp/pgtest && cd /tmp/pgtest && npm install --no-audit --no-fund pg
# shim: /tmp/pgtest/node_modules/@neondatabase/serverless/{index.js,package.json}
#   index.js = { neon, Pool } backed by require('pg') (see task report for the code)
cd ~/workspace/your_files/jiro-payment-deploy
TEST_DATABASE_URL='postgres://jirotest:<pick-a-local-password>@localhost:5432/jiro_suite' \
  TEST_ALLOW_NON_NEON=1 NODE_PATH=/tmp/pgtest/node_modules \
  node test_db_regression.js
```

## Still needed: Neon branch run (the real target)
```
# 1. Create a Neon branch (console or CLI), copy its URL (never print it).
# 2. psql "$TEST_DATABASE_URL" -f plan-b/schema.sql
# 3. cd jiro-site && npm install @neondatabase/serverless   (post-push)
# 4. TEST_DATABASE_URL=$TEST_DATABASE_URL node test_db_regression.js
#    (from workspace/your_files/jiro-payment-deploy)
```
