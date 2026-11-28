# Plan B — deploy checklist (for the parent agent)
**Date:** 2026-11-28 — **Status:** integration complete in the working
copy, NOT pushed. `index.html` untouched (byte-identical to live HEAD
ffdf4ee). Do NOT push from here — the parent pushes via the browser task.

## 0. ORDER MATTERS — schema FIRST, code SECOND (read this first)
`DATABASE_URL` is ALREADY in the Vercel project `jiro-site` env vars
(Production + Preview — injected when Neon was installed 2026-11-28).
The new code enables the DB path the moment it deploys (`dbEnabled()` =
`DATABASE_URL` set). **If the code goes live before the tables exist,
every payment/registry call fails (missing-table errors).**
So the order is:
1. **Apply `plan-b/schema.sql` to the real `jiro-testnet` database**
   (Neon SQL editor — §2 below). Safe to do BEFORE the push: the live
   code never touches the DB, so the schema is inert until the new code
   deploys.
2. **Then push the code** (§1).
3. Then the env vars + Schedules checks (§3–§4) and the live test (§5).
(This reverses the brief's "schema after the push" wording — that order
would break payments, because `DATABASE_URL` is already linked.)

## 1. What to push (browser task, temp branch + squash-merge PR, as usual)
Working copy: `~/workspace/your_files/jiro-payment-deploy/jiro-site/`.
Push files (13 + the lockfile):
- `package.json` (engines node **>=19** — the Neon driver needs ≥19;
  Vercel runs Node 22 — + `@neondatabase/serverless ^1.2.2`)
- `package-lock.json` (real 1.2.2 entry, lockfileVersion 3)
- `vercel.json` (Schedules added — `jiro-auto-release`, every 15 min)
- `api/payments/_db.js` (canTransition, payoutLedgerTotal,
  sellerTotalSalesDb, recordPayout)
- `api/payments/_lib.js` (the DB registry layer, DB → KV → memory)
- `api/payments/_release.js` (**NEW** — the shared payout routine)
- `api/payments/approve.js`, `complete.js`, `incomplete.js`, `sign.js`,
  `release.js`, `a2u.js`, `admin.js`, `mine.js` (DB branches + guard)
- `api/cron/auto-release.js` (thin handler over `_release.js`)
- `api/README.md` (Plan B section + new env vars)
- `plan-b/schema.sql`, `plan-b/VALIDATION.md` (not deployed by Vercel,
  but keep them in the repo with the code — the schema is the source of
  truth for the DB)
- `test_db_regression.js` (repo root of the deploy folder — test only,
  not deployed)
Do NOT push: `node_modules/` (28M local install — the browser push
uploads only attached files; a `.gitignore` with `node_modules/` was
added to the working copy), `index.html` (unchanged), any file with a
database URL/password/secret (there is none).
After the merge: verify GitHub HEAD, then `curl
https://jiro-site-eta.vercel.app/` (byte size + sha256 vs the working
copy) and probe the endpoints (401 unauthenticated = healthy, as before).

## 2. Neon — apply the schema to the real `jiro-testnet` DB (DO THIS FIRST)
Browser task (Vercel session, project `jiro-site`):
1. Vercel dashboard → project `jiro-site` → **Storage** tab → the Neon
   store `jiro-testnet` → **Open in Neon** (or go to console.neon.tech
   directly, same account).
2. In the Neon console, make sure the selected **branch is the main
   `jiro-testnet` branch** (NOT a test branch) and the selected
   **database is `jiro-testnet`**.
3. Open the **SQL Editor**, paste the full contents of
   `plan-b/schema.sql` (from the working copy — the file the push
   carries), and **Run**. Expect success with no errors. The script is
   idempotent (re-runs change nothing).
4. Sanity-check in the same editor (three quick queries):
   - `SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE';` → **24**
   - `SELECT code, kind, value FROM coupons ORDER BY code;` → JIRO10
     percent 10.00, WELCOME5 percent 5.00
   - `SELECT proname FROM pg_proc WHERE proname='can_transition';` → 1 row
5. **Do NOT touch `DATABASE_URL`** — it is already linked. Never print,
   copy, or paste any database URL, password, or secret into chat, a
   file, or a report.

## 3. Env vars (Vercel project `jiro-site` → Settings → Environment Variables)
- `APP_NETWORK` = `testnet` — **ADD it** (Production + Preview). New var.
- `CRON_SECRET` — check whether it exists: Vercel auto-generates it
  when the first cron/schedule is added. If it is absent after the push,
  **ADD it** (Production + Preview) with a fresh random 32+ character
  value generated in the dashboard (or any random string you generate
  there — never in the repo, never in chat). The sweep refuses to run
  without it (fail closed, 500 `cron_not_configured`).
- `DATABASE_URL` — already present (Neon-linked). Verify it is there;
  do not change it.
- No other env var changes. `KV_REST_API_URL` / `KV_REST_API_TOKEN`
  stay (rate-limit counters still use KV).

## 4. Vercel Schedules — verify after the push
- Vercel dashboard → project `jiro-site` → **Settings → Cron Jobs**
  (or the deployment's **Functions** tab): the schedule
  `jiro-auto-release` must appear with path `/api/cron/auto-release`,
  schedule `*/15 * * * *`, timezone `Africa/Cairo`.
- If it does NOT appear: the `schedules` key in `vercel.json` was not
  picked up — check the deployment logs for a config error, and that
  the pushed `vercel.json` contains the `schedules` block.
- The first scheduled run should appear in the Function logs within
  15 minutes (it will find no due orders at first and answer
  `released: 0` — that is normal).

## 5. Live test after the push (one real Test-Pi purchase, on the phone)
1. Open Jiro in Pi Browser (live app). Sign in. Buy a real listing from
   ANOTHER Pi account (the 42 demo listings are non-purchasable).
   A 100 π item must show **105.6 π** on the Pi sheet.
2. After the payment completes, check the DB (Neon SQL editor):
   `SELECT status, amount_total_pi, amount_seller_pi FROM orders ORDER BY created_at DESC LIMIT 1;`
   → one row, status `escrow_paid`, 105.6 / 95.
   `SELECT status FROM payments ORDER BY created_at DESC LIMIT 1;` →
   `completed`.
3. Confirm receipt in the app (button tap) → the seller is paid and
   the order goes `released`. (Or wait for the 5-day sweep — do not wait;
   test the confirm path now.)
4. If anything 500s: check the Vercel Function logs for the request id,
   and roll back if needed (§6).

## 6. Rollback
- Remove `DATABASE_URL` from the Vercel env vars (Production + Preview)
  and redeploy — the code falls back to the F4 KV behaviour. Rows
  already written to the DB stay there; reconciling them needs the
  phase-2 KV import script (not built yet).
- Or redeploy the previous GitHub commit (ffdf4ee) — the old code never
  touches the DB.

## 7. Neon branch live-driver test (STILL OPEN — the honest status)
The local suite is green (30/0/1, local Postgres 16 + pg-backed shim),
but the real Neon HTTP/WebSocket driver has NOT been exercised against a
real Neon branch yet. Two parts:
- **(a) SQL on real Neon — no URL needed.** Browser task: in the Neon
  console, **Branches → Create branch** from `jiro-testnet` (name it
  e.g. `plan-b-test`), open the **SQL Editor** on THAT branch, paste
  `plan-b/schema.sql`, Run, and run the three sanity queries from §2
  step 4 (expect 24 tables, the 2 coupon rows, `can_transition`
  present). This validates the SQL on real Neon without the branch URL
  ever touching this VM. Delete the branch afterwards.
- **(b) The Node suite against the branch — needs the URL once.**
  The branch connection string is a credential: it must NEVER be
  printed, stored in a file, pasted in chat, or put in any report. The
  only safe path is passing it as a one-time env var to a single
  `node test_db_regression.js` run (via the exec tool's `env`
  parameter — never embedded in the command text), then deleting the
  branch. If the parent prefers not to carry the URL at all, (a) + the
  local suite is the coverage, and the live-driver run stays open with
  this residual risk named: the real driver internals (HTTP one-shot +
  WebSocket Pool transactions) are unvalidated until then.
- **Never** run the suite against the real `jiro-testnet` database, and
  never use `DATABASE_URL` for a test run.

## 8. Known behaviour changes on the DB path (by design — tell the owner if asked)
- A refund from 'delivered' is refused (409 `invalid_transition`) — the
  buyer opens a dispute and the arbitrator decides the refund. (The KV
  code allowed a buyer refund after delivery before confirming; the DB
  state machine closes that hole — C2.)
- An admin release from 'delivered' is refused (409 `invalid_transition`
  via `invalid_actor`) — delivered → released allows buyer/cron only.
  The admin acts via the dispute path (open dispute → decide).
- A refund that cancels an unshipped order ends 'cancelled' (not
  'refunded'); a dispute refund ends 'refunded'.
- Error codes on the DB path differ from the KV path: `invalid_transition`
  (409) replaces `refund_after_confirmation` / `order_refunded` (422);
  `release_too_early` (422) is kept for mode 'auto'.
- A payment completed at Pi whose DB order write fails returns 502
  `db_order_create_failed` (no backfill endpoint yet; the buyer recovers
  locally via mine.js).
- Cut over during a quiet window: a payout 'created' in KV just before
  the flip is invisible to the DB; a post-flip retry creates a new Pi
  payment (Pi's `ongoing_payment_found` resume is the backstop).
- The F2–F10 harnesses run WITHOUT `DATABASE_URL` (memory/KV path) and
  stay green except the documented stale/pre-existing failures (see
  `api/README.md` Plan B section). The DB path is covered by
  `test_db_regression.js` (30/0/1 locally).

## 9. Phase 2 (NOT built — say so plainly)
- KV import script (pre-cutover KV rows → Postgres). Note: the design
  doc §5.1 claimed "the live app never wrote to KV" — that was true when
  written (2026-11-28 06:16 EET), but the live code HAS written to KV
  since the F1–F10.1 push (2026-11-28 18:08 EET). KV likely holds real
  records now (release entries, completed payments, order records from
  real test purchases since the push). The import matters more than the
  design assumed.
- Display-catalog cutover (real listings with media in the DB; the
  listings table is a REGISTRY only in this phase).
- Backfill endpoint for a Pi-completed payment with no DB order.
- Mainnet database (second Neon DB, linked to `validation-key`) — later.
