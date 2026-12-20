# Jiro — real Pi payments backend (Vercel Serverless Functions)

This folder is the missing half of the Pi Payments docs page: the backend.
The static `index.html` alone can NEVER complete a payment — approval and
completion must run on a server with the Server API Key.

## What is in here

- `api/payments/_lib.js` — shared helpers (NOT an endpoint: Vercel ignores
  files starting with `_`). Pi API calls, payment verification, the seeded
  listing price catalog (42 listings), server-side coupon table, expected-total
  math, idempotency registries, A2U serialisation, CORS policy (applyCors),
  per-seller sales registry (recordSellerSale, F3 #12).
- `api/payments/approve.js` — POST /api/payments/approve { paymentId, order? }
  Verifies the caller's Pi access token (GET /v2/me, uid parsed), fetches the
  payment from Pi and verifies payer / direction / amount / status; when the
  client sends an order payload, the Pi-recorded amount must match the
  server-recomputed expected total. Then approves with Pi (Key auth).
  Returns `{ ok, verified }` — the frontend must use the verified amount.
- `api/payments/complete.js` — POST /api/payments/complete { paymentId, txid, order? }
  Same verification as approve, plus idempotency: a replayed complete returns
  the stored verified record instead of completing twice. Returns
  `{ ok, verified }` — the escrow order is created ONLY after this returns
  200, and ONLY from `verified.amount`.
- `api/payments/incomplete.js` — POST /api/payments/incomplete
  { identifier | paymentId, txid? } — accepts both field names (the old
  frontend sent `paymentId`, the new one sends `identifier`). Verifies the
  caller owns the payment, then resumes it: completes it when a txid exists,
  approves it again when it does not. Returns `{ ok, resumed, verified }`.
- `api/payments/release.js` — POST /api/payments/release
  { orderId, kind, amount, uid, memo, origPaymentId? }
  kind: `release` | `refund` | `partial_seller` | `partial_buyer` | `a2u`.
  Performs the real App-to-User transfer with the official `pi-backend`
  package (create → submit → complete). Authorised for the admin
  (the owner Pi uid) or for the buyer of the verified original U2A payment;
  the amount can never exceed that original payment. One A2U at a time
  (serialised); idempotent per kind+orderId — a retry resumes the stored
  payment instead of creating a second one.
  Needs the env var `APP_WALLET_SEED` (see below). Without it the endpoint
  answers `payout_not_configured`.

The frontend (the Jiro static build) calls these endpoints with the
user's Pi access token as `Authorization: Bearer <accessToken>`.

## Env vars (Vercel project `jiro-site-eta` → Settings → Environment Variables)

- `PI_API_KEY` — Server API Key from the Pi Developer Console (Jiro app >
  Settings > API Key). Already set.
- `APP_WALLET_SEED` — the app wallet's secret seed (starts with `S`). The
  user adds this himself in Vercel. NEVER paste it in chat, in code, or in
  any file. Needed only by `/api/payments/release` (escrow payouts + the 5
  Testnet A2U wallets). Until it is set, release answers `payout_not_configured`
  and nothing else changes.
- `KV_REST_API_URL` / `KV_REST_API_TOKEN` — auto-injected by Vercel when the
  `jiro-kv` store (Upstash Redis, Free) is linked to the project
  (Production + Preview). The durable store for the payout ledger, order
  records, listing-ownership registry, approved/completed payment records
  and coupon usage (F4). Without them the code falls back to in-memory
  Maps (local dev only) and logs it once.
- `PRICE_SIGN_SECRET` — a separate random 32+ character string for the
  listing-price HMAC (F4, M-key). The owner adds it in Vercel (project
  `jiro-site`, Production + Preview). **Required — there is no fallback
  (PR #55 / M-5):** when it is unset, signing throws
  `price_sign_secret_missing` and no signature verifies. Signatures
  made with `PI_API_KEY` never verify.
- `DATABASE_URL` — auto-injected by Vercel when the Neon database
  `jiro-testnet` is linked to the project (Production + Preview).
  Plan B: when this var is set, every registry below lives in Postgres
  and KV keeps ONLY the rate-limit counters; when it is absent, the F4
  KV behaviour is unchanged. Removing it rolls the code back to KV.
- `APP_NETWORK` — `testnet` (this project). Plan B: every order/payment/
  escrow record carries the network, set server-side from this var, never
  from the client. The Mainnet database (later) gets `mainnet`.
- `AI_API_KEY` — Google Gemini API key for AI dispute arbitration
  (`api/payments/_ai.js`, generativelanguage.googleapis.com). Required
  for AI runs; without it arbitration refuses with `ai_not_configured` and manual admin decision still works. Optional tuning
  vars with code defaults: `AI_PROVIDER` (gemini), `AI_MODEL`,
  `AI_MAX_RUNS_PER_DAY`, `AI_MIN_CALL_GAP_MS`, `AI_CALL_TIMEOUT_MS` —
  none of them needs to be set.
- `BLOB_READ_WRITE_TOKEN` — auto-injected by Vercel when the Blob store
  is linked. Required for dispute/verification evidence uploads and
  purge; without it those answer `blob_not_configured`.
- `ADMIN_PI_UIDS` — optional comma-separated admin Pi uids. When unset,
  the code falls back to the owner uid in `_lib.js`, so its absence is
  not a gap.
- `DATABASE_URL_UNPOOLED` — optional; auto-injected with the Neon link
  on some projects. When unset, transactions fall back to
  `DATABASE_URL` (`_db.js`), so its absence is not a gap.
- `CRON_SECRET` — a fresh random value for the 5-day auto-release sweep
  (`POST /api/cron/auto-release`). Vercel sends it as
  `Authorization: Bearer <CRON_SECRET>` with scheduled calls; without it
  the endpoint refuses to run (fail closed). Generated in the Vercel
  dashboard when the first schedule is added — never in the repo.

## Deploy (Vercel project `jiro-site-eta`)

The project is connected to GitHub (repo motasemhamed/Jiro): push these files
to the repo and Vercel redeploys automatically, WITH the serverless functions.
Deploy `index.html`, `validation-key.txt`, `privacy-policy.html`,
`terms-of-service.html`, `package.json` (repo root, installs `pi-backend`)
and the whole `api/` folder together. A plain static drag-and-drop deploy may
NOT deploy the `api/` functions — use the GitHub-connected deploy instead.

Test in Pi Browser (NOT in a normal browser — the /api endpoints only exist
on the Vercel deployment): open https://jirogzyr7499.pinet.com → Sign in with
Pi → buy the cheapest item → approve the payment in the Pi sheet.
Success = the order appears in Orders as "Paid — in escrow", and the Pi
console checklist item `process_transaction` flips to true.

## What this does NOT do (yet) — residual risks, recorded honestly

- No payments database: the idempotency/order registries are in-memory per
  warm Vercel instance. A cold start loses them; cross-instance replay then
  relies on Pi rejecting a duplicate `complete` (unverified). A real DB/KV is
  needed for production.
  (F4: superseded — the registries now live in Vercel KV (`jiro-kv`), with
  the in-memory Maps as same-instance cache / local-dev fallback only.)
- Amount verification covers the 42 seeded listings (price catalog in
  `_lib.js`) AND user-created listings: since F1 every user-listing price is
  signed server-side (`POST /api/payments/sign`, HMAC-SHA256 keyed by
  `PRICE_SIGN_SECRET`) and the signature is verified before any payment is approved
  or completed. A server-side listing store is still needed for full
  verification (the in-memory registry is per warm instance).
- No rate limiting (stateless functions, no external store). Vercel's
  platform limits apply.
  (F5: superseded — per-endpoint sliding-window limits now run in
  `_lib.js` (checkRateLimit), best-effort per warm instance; KV-backed
  counters are a later step.)
- No Mainnet: this is Testnet (Staging). Mainnet needs the Outgoing Wallet
  approval first; the 5 unique-wallet A2U payments are done, and the wallet
  application is the remaining step.

## F1 (2026-11-27) — commission math + price signatures

- Buyer total: the display price already includes the 2% buyer commission, so
  the buyer pays display + shipping + tax only (a 100 Pi item: 102.6 Pi with
  shipping). The seller receives list price x 0.98 (98 Pi). No second 2% is
  added anywhere (frontend `breakdown()`, `expectedCartTotal`,
  `expectedSingleTotal`, `expectedOrderTotal`).
- Demo (seeded, ids 1-42) listings are NOT purchasable: any order for a
  catalog id is rejected (`invalid:true` -> `payment_amount_mismatch`).
- `POST /api/payments/sign` `{kind:"listing"|"agreed"|"bid", listingId, pricePi}`
  + Bearer token: returns an HMAC-SHA256 signature (key `PRICE_SIGN_SECRET`) bound to
  kind + listing id + display price + caller uid (`/v2/me`). The frontend
  signs at publish / offer-accept / bid time and stores `priceSig` +
  `priceSellerUid` on the listing/offer/bid. `approve`/`complete` verify the
  signature and reject orders whose `sellerUid` equals the payer's uid.
  A boost is `{boost:true, listingId, pricePi:2.5}` and must cost exactly 2.5 Pi.
- `approve`/`complete` now reject a payment with no order payload
  (`missing_order`): an amount that cannot be verified is never approved.
— `release` rejects a caller-supplied recipient uid that is not a full
  36-char UUID (`bad_recipient_uid`); the frontend `a2uPayAll` validates first.

## F2 (2026-11-27) — escrow release now moves real money

- Confirm-receipt, the 5-day auto-release sweep (lazy, on app/admin load)
  and admin dispute decisions call `/api/payments/release` (`release` /
  `refund` / `partial_seller` / `partial_buyer`), idempotent per
  kind+orderId. A `partial_buyer` payout with no caller uid takes its
  recipient from Pi's own record of the original payment, exactly like a
  refund. New orders stamp `sellerUid`; orders that cannot be wired carry
  `releasePending` for support.

## F3 (2026-11-27) — config / docs / hygiene

- CORS: `applyCors()` in `_lib.js` answers OPTIONS preflights (204) and
  sets `Access-Control-Allow-Origin` only for the Jiro origins
  (Testnet + Mainnet Vercel sites, PiNet, localhost:3000). Every handler
  calls it first.
- Cap: the 200 Pi unverified-seller cap is on TOTAL sales
  (`sellerTotalSales` client-side; `recordSellerSale` /
  `sellerTotalSalesFromRegistry` server-side, recorded at completion).
  `sign` rejects kind `listing` with `unverified:true` at 422
  `cap_exceeded` when the recorded total + the new listing would pass 200.
- Sandbox is per environment now (`MAINNET_HOSTS` in the frontend), not a
  hardcoded `true`. The authenticity badge and the instalments option are
  removed (Jiro does not inspect items); the `wallet_address` scope and the
  dead Pi notification calls are removed. A single-order coupon field
  (`order.coupon`, same `COUPONS` table as the cart) is honoured by
  `expectedOrderTotal`.

## F4 (2026-11-27) — critical security fixes (code audit)

- **C1 wallet drain closed:** a server-side payout ledger per
  `origPaymentId` (KV, atomic `INCRBYFLOAT`) tracks the cumulative payout;
  every `release` / `refund` / `partial_*` debits it and is refused with
  `422 payout_exceeds_remaining` when the total would pass the original
  payment. The recipient of `release` / `partial_seller` comes ONLY from
  the server order record (written at approve/complete time) — a
  caller-supplied `uid` in the body is ignored; orders with no server
  record are refused (`422 seller_not_on_record`) and support pays them
  via the admin A2U tab. Refunds go to the original payer (Pi's record).
  Pi error detail is returned only to the admin (M-leak).
- **C2 listing ownership:** KV registry `listingId -> ownerUid + price`.
  `sign` (kinds `listing` / `agreed`) records the owner on first sign and
  refuses any later sign by another uid (`403 listing_owned_by_other`);
  `verifyUserPayment` checks every order's `sellerUid` (and price) against
  the registry. Bids are exempt (the signer is the bidder). Caveat: user
  listing ids are per-device counters, so two sellers can share a numeric
  id — first signer wins. The durable fix is globally-unique listing ids
  (UUID at publish), a follow-up.
- **C3 incomplete bypass closed:** the `complete` path of
  `/api/payments/incomplete` runs only for a payment `approve.js` already
  verified (verified record in KV, order included) and re-runs
  `verifyUserPayment`; cancelled payments are never resumed. The
  `approve` path (no txid) only lets the user sign — the money still
  moves through `/complete`.
- **H7 replay leak closed:** the replay branch in `complete.js` runs after
  `piGetMe` and only for the payment's own payer (`403 payment_not_mine`).
- **H4 orderId collisions closed:** the server mints the canonical order
  id (`crypto.randomUUID`) at completion and returns it as
  `serverOrderId`; the release idempotency key is
  `kind + serverOrderId + listingId` (legacy: `kind + origPaymentId +
  listingId`). The frontend stores `serverOrderId` on each order and
  sends it with every release call; the client orderId is a reference only.
- **H6 cap enforced server-side:** `sign.js` enforces the 200 Pi
  total-sales cap from the KV seller totals for every unverified seller
  (no client flag needed). Exempt: the admin, and uids in the KV set
  `jiro:verified:sellers` (populate it when the admin approves a
  verification — `setVerifiedSeller`; until that wire-up exists every
  seller is treated as unverified).
- **M-key / M-tolerance / M-bundle / M-coupon:** HMAC uses ONLY
  `PRICE_SIGN_SECRET` (PR #55: no fallback — an unset secret fails
  signing with `price_sign_secret_missing`); amount comparison is
  exact after rounding (0.001); the bundle discount groups by the signed
  `sellerUid`, never by client-supplied `sellerName`; coupons are
  single-use per user (KV `uid+code`, checked at approve/complete time,
  marked at completion).
- **KV registries** (`_lib.js`, prefix `jiro:`): `order:`, `approved:`,
  `completed:`, `mine:` (per-user SET), `listing:`, `ledger:`,
  `release:`, `sales:` (+ `sales:counted:`), `coupon:`,
  `verified:sellers`. All KV access goes through the helpers in `_lib.js`
  (REST `POST` with `Authorization: Bearer KV_REST_API_TOKEN`); without
  the env vars the in-memory Maps are the fallback.
- **Tests:** `workspace/your_files/jiro-payment-deploy/test_f4_regression.js`
  replays the exploit scenarios (drain, second-account signing,
  incomplete bypass, replay leak, orderId collision) plus happy paths,
  against a fake KV and in the no-KV fallback mode — 76/76 pass.
  The F2 harness's two backend failures (refund-after-partial on the same
  original; short-uid release) are the F4 behaviour changes, not
  regressions. The F3 harness still passes 145/145.

## F5 (2026-11-27) — small leftover audit items

- **Rate limiting:** `checkRateLimit` in `_lib.js` — sliding window per
  (endpoint, client IP): approve/complete/mine 60/min, incomplete/sign
  30/min, release 20/min. Over-limit answers `429 rate_limited` with a
  `Retry-After` header and a generic body (no internals leaked). Applied
  in all 6 handlers, after CORS and the method check (OPTIONS preflights
  are never limited). Best-effort per warm instance — Vercel isolates do
  not share the bucket Map; KV-backed counters are a later step.
- **CSP:** a `Content-Security-Policy` meta tag in `index.html` and the
  identical policy as a response header in `vercel.json` (headers only,
  no rewrites). Allows the Pi SDK (`sdk.minepi.com`), inline scripts and
  styles (`'unsafe-inline'` — no nonce refactor in F5), Google Fonts,
  same-origin API calls, `api.minepi.com` + `api.bigdatacloud.net`
  (geocode fetch), and `data:`/`blob:` images and video. No `eval()` or
  `new Function()` exists in the page, so `'unsafe-eval'` is not needed.
- **CORS:** `localhost:3000` is allowed only outside Production
  (`VERCEL_ENV`; a missing value means a local run). Production serves
  only the three Jiro origins.
- **package.json:** `engines: {node: ">=18"}` + a generated
  `package-lock.json` (`npm install --package-lock-only`; pi-backend
  0.1.3 only, no upgrades).
- **Dead i18n text:** `piPanelBody` removed from all 10 base STRINGS
  dicts (stale sandbox wording / Arabic text in non-Arabic dicts) and
  `fPrice` "no minimum or maximum" removed from the 8 non-en/ar base
  dicts. Both keys are supplied at runtime by `F3_PIPANEL` (piPanelBody,
  all 10 languages) and `F3_STRINGS` (fPrice, all 10 languages) — the
  merge-chain check still reports 728 keys, identical sets.
- **Tests:** `workspace/your_files/jiro-payment-deploy/test_f5_regression.js`
  (rate limiter, CORS env rule, CSP meta + vercel.json consistency,
  engines/lockfile, i18n merge chain, syntax checks).

## F6 (2026-11-27) — SonarCloud fixes (scan 2026-11-24, verdict in sonarcloud-verdict-2026-11-27.md)

- **S2703 (implicit globals):** `var` added on the 26 top-level
  function-override sites in `index.html` (17 functions: renderSidebar,
  renderOrders, renderAdmin, renderHome, renderSell, renderView, ...).
  Each site is a save-original-then-override block, so top-level `var`
  is behaviour-preserving (classic scripts: top-level var is global).
  The other 52 S2703 flags are Sonar's per-script-block analysis
  artifact: the 51 state variables ARE `var`-declared; their flagged
  lines are re-assignments inside functions (loadState restore) and
  must stay bare — adding `var` there would create locals and break
  state sharing. `notify`'s bare override no longer exists (proper
  `function` declaration).
- **S7773:** `isNaN(Number(x))` -> `Number.isNaN(Number(x))` (4 sites,
  identical behaviour: the argument is already coerced).
- **S8786 (ReDoS):** the capacity-extraction regexes in `deriveSpecs`
  rewritten to linear forms — decimal-first alternation
  `(\d+\.\d+|\d+)`, longest-first unit order
  (`litres?|liters?|kg|ml|l`), bounded `\s{0,2}` for the size label —
  and the searched text is capped at 2000 chars (`capTxt`), which is
  the actual bound on backtracking cost (an unanchored `\d+` scan is
  O(n^2) on unbounded input for any spelling; with n <= 2000 the worst
  case is milliseconds). Old vs new patterns agree on all sampled
  inputs (test_f6_regression.js).
- **S1244 (float equality):** the three exact comparisons in `_lib.js`
  (registry price, shipping flat rate, insurance premium) are now
  0.001-range checks. The `!== 0` checks stay: 0 is exact in binary.
- **S6850:** the empty `<h2 id="legalTitle">` gets default text "Jiro"
  (openLegal overwrites it with pack.title before showing the dialog).
- **Deliberately unchanged (false positives):** `|0` in mulberry32 /
  nameHash / seed hash is deliberate 32-bit integer wrapping
  (Math.trunc is not equivalent and would change deterministic demo
  seeds and hash-derived stats); `Math.random` is a per-tab id for the
  two-tab guard, never a token or secret.
- **Tests:** `workspace/your_files/jiro-payment-deploy/test_f6_regression.js`
  — 126/126 pass. F2 16/18 (the 2 known intended F4 behaviour
  changes), F3 145/145, F4 76/76, F5 167/167 still pass.

## F7 (instinct audit 2026-11-28, verified 2026-11-28)
- **H2:** new `POST /api/payments/admin` (verify-seller/unverify-seller) — the admin's verification approval now also writes the seller uid into the KV verified set, after verifying the caller is the admin via /v2/me + env ADMIN_PI_UIDS. The frontend approval handler calls it (uid from the request, else a listing the seller owns). Without a uid the server call is skipped and the admin is told. Cross-device verification requests still need Plan B (C4).
- **H3:** an admin session never auto-enters from a restore — loadState refuses admin profiles and forces a fresh Pi.authenticate after every reload.
- **H4:** orderIsBuyer/orderIsSeller/listingIsMine compare by Pi uid first, display name only as the legacy fallback.
- **M4 (PR #54 / H-6):** ADMIN_PI_UIDS from the env var (comma-separated 36-char UUIDs, default the owner uid), case-insensitive isAdminUid(); the frontend list stays as the UI gate only. Set ADMIN_PI_UIDS in Vercel (project jiro-site) to change the admin list without a deploy.
- **M5:** saveState quota fallback strips EVERY data: URL in the blob (recursive) and surfaces a total failure (toast zSaveFailed + console.error + _saveFailed flag) instead of silent loss.
- **M6:** saveState serializes first and skips the other-tab reload when the state is dirty (unsaved changes win; the other tab reloads via the storage event).
- **M7:** resumeIncompletePayment matches the stuck payment by Pi metadata (lib.matchIncompletePayment); a non-matching resumed payment is recorded under ITS OWN key and never returned as this call's result.
- **H8-shipping:** single/agreed order payloads carry method (pickup/shipping); the server enforces pickup -> ship 0, shipping (or missing method) -> ship 0.6. Cart orders always charge 0.6 server-side.
- **L2/L4/M1:** esc() also escapes '; every backend error carries requestId (body + X-Request-Id header) and the release/admin logs carry it. New i18n keys xVerifyServerFail + zSaveFailed (730 keys in all 10 languages).
- **Tests:** workspace/your_files/jiro-payment-deploy/test_f7_regression.js — **147/147 pass.** F2 16/18 (same 2 known intended F4 changes), F3 145/145, F4 76/76, F5 167/167, F6 128/128 still pass (F6's S2703 line map re-based after the F7 line shifts; its shipping-0 test now sends method:"pickup"; 2 new tests assert a missing method + shipping 0 and pickup + shipping 0.6 are rejected).
- **Still open (Plan B, not F7):** C4 — no database (orders/messages/disputes/verification queue still per-device localStorage; auto-release runs in the buyer's browser only); C2 residual — a buyer can still refund after delivery because the server has no delivery state.

## F8 (2026-11-28) — stepped A2U payout + SRI verdict

- **Stepped A2U:** new `POST /api/payments/a2u` with `step` = `create` |
  `submit` | `complete` | `status` (admin only, Pi auth + env admin list,
  rate limit `a2u` 60/min). Each step is its own serverless invocation
  with its own 10s Hobby budget; the in-progress state lives in the KV
  release registry under the SAME key the single-call path uses
  (`a2u:<uid>:<amount>:<memo>`), so the two paths interoperate — a stepped
  create resumed by the single call (and vice versa) returns the same
  payment. Every step is idempotent: create returns an existing
  paymentId, submit returns a stored txid (and reuses an already-linked
  txid), complete replays the stored result, status reports the state.
  A stuck earlier payment is resumed by Pi metadata
  (`lib.resumeIncompletePayment`, moved to `_lib.js` from release.js).
- **Frontend:** `a2uPayAll` now drives each row via `a2uPayRow` (create ->
  submit -> complete) with `a2uStep` retries: a step that times out is
  retried AS THE SAME STEP (up to 3 attempts, 1.5s gap), never restarted,
  never double-paid — the cycle can span 1-2 minutes end to end when Pi
  answers slowly. Only transport failures (no JSON error body) are
  retried; a server error (400/403/422/429/502 with a body) is terminal
  for that row and the admin re-presses Pay to resume from KV state.
- **Why not one call:** a single Vercel Hobby invocation cannot exceed
  10s by any setting (60s needs the Pro plan, 120s the Enterprise plan).
  The split + retries are the free-plan answer.
- **Legacy path kept:** the single-call `kind:"a2u"` in release.js still
  works (same registry key) as a fallback; the frontend no longer uses it.
- **SRI verdict (NOT added):** no versioned Pi SDK URL exists in Pi's
  official docs — every source (developers.minepi.com SdkReference and
  Authentication pages, pi-apps/pi-platform-docs README, community
  developer guide) gives only `https://sdk.minepi.com/pi-sdk.js`; the
  "version" is a `Pi.init({version: "2.0"})` parameter, not a URL path.
  The file is a single mutable bundle (1,126,123 bytes fetched
  2026-11-28), so an integrity hash would break sign-in and payments the
  moment Pi deploys a new build. Google Fonts CSS is user-agent-dependent
  (verified 2026-11-28: Chrome UA returns 8,700 B woff2 CSS, MSIE 8 UA
  returns 233 B), so one hash cannot match all browsers. Self-hosting a
  copy of the SDK was rejected (it would go stale and is against Pi's
  documented integration). The F5 CSP (`script-src ... https://sdk.minepi.com`,
  `style-src ... https://fonts.googleapis.com`) stays the protection.
- **Tests:** `workspace/your_files/jiro-payment-deploy/test_f8_regression.js`
  — 81/81 pass (see the file). F2 16/18 (same 2 known intended F4 changes),
  F3 145/145, F4 76/76, F5 167/167, F6 128/128, F7 147/147 still pass
  (F6's S2703 line map re-based after the F8 line shifts).

## F9 (2026-11-28) — audit of the uploaded Jiro-main.zip (GitHub main = F1)

- **C3 release amount bound to the seller share** (`release.js` + `_lib.js`
  `orderRecordFrom`): the order record now persists `sellerAmounts`
  (display-price subtotal per sellerUid). A release / partial_seller over
  `round2(sellerAmounts[sellerUid] * 0.98 / 1.02)` is refused with 422
  `amount_exceeds_seller_share`; legacy orders without `sellerAmounts`
  fall back to the listing registry price, else 422 `seller_share_unknown`.
- **P1 re-sign updates the price** (`signListingPrice`): a same-owner
  re-sign overwrites the registry price (in-memory + KV); `checkOrderSellers`
  enforces price vs the registry, so an order carrying an old price is
  rejected after a re-sign.
- **C4 boost ownership** (`verifyUserPayment`): a boost is paid by the
  listing's recorded owner only (`getListingRecord` uid === payer uid),
  else `boost_not_owned`; demo ids 1-42 are rejected outright.
- **C5 A2U attemptId** (`a2u.js`, `release.js` legacy branch, `index.html`
  `a2uPayRow`): the client generates one UUID per row-press; the key is
  `a2u:uid:amount:memo[:attemptId]`. A second press (new attemptId) pays
  again; a retry of the same press replays. A non-UUID attemptId falls
  back to the legacy key.
- **C6 fetch timeouts** (`_lib.js` `withTimeout`, ~5s): direct Pi fetches
  and pi-backend calls in approve/complete/incomplete/release/a2u. A
  timeout is retryable — handlers map it to 504 `pi_timeout` and the
  client retries / resumes the same step; it never double-pays.
- **C7 A2U per-call cap 1000 Pi** (`a2u.js` and the `release.js` legacy
  a2u branch). Release/refund/partial keep the 10000 bound.
- **C8 `mine.js` cap 200** (ids + returned list).
- **C9 `sign.js` requires an integer `listingId`**.
- **P2 200 Pi cap at approve/complete** (`verifyUserPayment`): for every
  seller in the order, `sellerTotalSales(uid) + newSellerAmount > 200`
  is refused with `cap_exceeded`, unless the seller is in the KV verified
  set. NOTE: the admin seller is NOT auto-exempt here — the server cannot
  map a seller uid to an admin username at payment time (sign.js exempts
  the admin signer by username, which is known there). The admin seller
  covers himself by adding his own uid to the verified set once, via
  `POST /api/payments/admin` `verify-seller`.
- **P3 coupon reserve-at-approve** (`approve.js` + `_lib.js`): after
  verification passes, the coupon is reserved with SET NX EX 3600
  (value = paymentId); `couponUsed` is reservation-aware (a reservation
  owned by THIS paymentId does not count as used); at complete the
  reservation is persisted (`markCouponUsed` checks the holder first and
  refuses when another paymentId holds it).
- **P4 `verifyPriceSig` secret-only (PR #55)**: ONLY `PRICE_SIGN_SECRET`
  verifies, and it is required — an unset secret makes signing throw
  `price_sign_secret_missing`. **Old `PI_API_KEY`-keyed signatures never
  verify** — listings signed with the old key must be re-signed (the
  frontend re-signs at publish / sign-in time).
- **P5 client IP**: prefer `x-real-ip`, else the LAST `x-forwarded-for`
  entry.
- **P6 fail hard on Vercel without KV env**: `kvRequired` (500
  `server_not_configured`) is called in every payment handler after the
  method check. Local dev (no `VERCEL` env) keeps the in-memory fallback.
- **C26 robust txid extraction** (`_lib.js` `extractTxid`): JSON body,
  `"txid":"..."` regex, or `response.data.txid`; used in `a2u.js` and
  the shared resume.
- **C27 replay order-match** (`complete.js`): a replayed complete whose
  order (listingIds + amount) differs from the stored order record is
  refused with 409 `order_mismatch`. Pre-F4 payments (no record) skip
  the check.
- **C28 ledger debit for resumed payments** (`_lib.js`
  `resumeIncompletePayment`): a non-matched resumed payment debits its
  original payment's ledger by its amount, unless a release entry
  already existed for its key (already reserved) or it is an a2u payment.
- **C13 insurance payouts** (`release.js` kind `"insurance"`, admin-only):
  recipient = the buyerUid from the order record (422
  `buyer_not_on_record` when there is none); amount ≤ 50 (422
  `insurance_exceeds_cap`) and ≤ the original amount minus already-paid
  (ledger); idempotent per kind+origPaymentId+listingId. The admin
  "approve & pay" button in the app now calls this instead of flipping
  a local flag.
- **C22 combined discount cap** (`_lib.js`): bundle + coupon discount over
  10% of the display subtotal is refused with `discount_exceeds_cap`;
  the frontend caps the same way in checkout (single + cart).

## F10 (2026-11-28) — UUID listing ids, KV rate limits, partial C2 gate
- **P8 UUID listing ids** (`index.html`, `_lib.js`, `sign.js`): publish
  mints `uuid` (crypto.randomUUID, Math.random fallback) next to the
  numeric id; a load migration stamps a uuid on user listings that lack
  one (demo listings skipped). The registry, sign and order paths use
  the uuid (`listingServerId(l)`); `listingById` matches id OR uuid;
  `listingHasOpenOrder` is uuid-aware. The backend accepts a positive
  integer OR a UUID (`isValidListingId` / `listingIdNorm` in `_lib.js`);
  a fractional id still fails (F9 C9). Two sellers can no longer share
  a numeric id and collide on the first signer. Numeric ids stay the
  local key for cart/wishlist/saved/compare/history.
- **P5 KV-backed rate limits** (`_lib.js` `checkRateLimit`, now
  `async` — all 8 handlers `await` it): counters live in KV
  (`jiro:rl:<endpoint>:<ip>:<minute>`, INCR + EXPIRE 120s), shared
  across Vercel isolates. Same limits (60/30/20 per min), same 429 +
  Retry-After, OPTIONS never limited. When KV is absent or its call
  fails, the in-memory bucket is the fallback (identical behaviour).
- **C2 partial gate** (`release.js` + frontend `mode`): the KV order
  record carries `confirmedListings` / `confirmed` (single orders) /
  `refundedListings` / `refundedFull`, set after a successful payout.
  A buyer refund is refused after confirmation (422
  `refund_after_confirmation`) or after a refund (422
  `order_refunded`); a release is refused after a refund; the 5-day
  sweep (`mode: "auto"`) is refused before the window (422
  `release_too_early`). An admin dispute decision (no mode) is never
  window-gated. Orders with no server record (pre-F4) skip the gate;
  the ledger still caps every payout. Still open (Plan B): a buyer
  refunding after delivery but before confirming and before 5 days —
  no carrier proof exists server-side to contradict them.
- **P10 i18n** (`index.html` STRINGS dicts only): all 8 non-en/ar
  languages now have the full merged key set (730 keys each, identical
  sets in all 10 languages) with 0 English-valued merged keys
  (measured before: ~313 per language — zh/hi/bn/ru/ur 313, es 316,
  fr 318, pt 316; verified with `~/workspace/verify_p10.js`). Base
  dicts fully translated; the 8 stale base-dict `fPrice` entries
  removed (merged `fPrice` comes from F3_STRINGS and states the 200 π
  total-sales cap correctly in all 10 languages). One Z_STRINGS.fr
  value (`xNotifTitle`) had to be translated too — the merge loop
  overwrites it unconditionally. en/ar byte-identical to pre-P10.
- **Still open after F10:** C4 no database (Plan B Postgres — design
  delivered 2026-11-28, Neon, two databases) and its dependents (full
  C2 state gate, C16 staff permissions, C18 carrier delivery proof);
  CATEGORY_STRINGS / GUIDE / LEGAL still en+ar only (P10 covers the
  main STRINGS dicts; LEGAL needs an owner decision).

## Plan B (2026-11-28) — Postgres (Neon) integration

- **Cutover switch:** `DATABASE_URL` set = Postgres; absent = the F4 KV
  behaviour, unchanged. KV keeps ONLY the rate-limit counters (F10 P5).
  The ladder is DB → KV → in-memory (`dbEnabled()` in `_lib.js`).
  Rollback = remove `DATABASE_URL` (rows written to the DB stay there).
- **Schema** (`plan-b/schema.sql`, 24 tables): users, listings (+
  `listing_media` gate), orders (+ `order_items`), payments (+
  `order_payload`), payouts (+ `result`), escrow_events, order_events,
  disputes + dispute_evidence, messages, ratings, verifications, staff +
  staff_permissions, attendance, coupons + coupon_redemptions, discounts,
  carts, order_tracking, extension_requests, order_receipt_evidence.
  The buyer receipt-evidence gate was REMOVED at integration (owner
  decision 2026-11-28: a button tap confirms receipt; evidence is
  optional, recorded for AI arbitration).
- **New shared routine** (`api/payments/_release.js`): `executeDbPayout`
  (claim → pay → finalize) is the ONE payout path on the DB — `release.js`
  calls it for every kind; `api/cron/auto-release.js` is a thin handler
  over it (`releaseOrderFromDb`). The payouts row IS the release
  registry; `transition_order()` IS the C2 gate (the F10 KV-flag gate in
  `release.js` is skipped on the DB path). A refund from 'delivered' is
  refused (`invalid_transition`, 409) — the buyer opens a dispute and the
  arbitrator decides; an admin release from 'delivered' is refused too
  (delivered → released allows buyer/cron only — the admin acts via the
  dispute path). A refund that cancels an unshipped order ends
  'cancelled' (refund-first satisfied by the payout row).
- **Orders are created at COMPLETE** (`dbCreateOrderRecord` in `_lib.js`):
  orders row + order_items + the 'paid' escrow event, one transaction,
  idempotent on `pi_payment_id`. There is no pending state, so approve
  writes only the payments row (status 'approved' + order_payload).
  Listings are a REGISTRY only in this phase (sign-time stubs for UUID
  ids; numeric legacy ids keep the KV path). Coupons are claimed
  atomically at complete (PK); there is no approve-time reservation row
  in the DB. `recordSellerSale` / ledgerAdd are DB no-ops (the rows ARE
  the record). `admin.js` writes the verifications audit row + the users
  flag in one transaction, and authorizes the owner OR a staff member
  with the 'users' permission (C16; the staff table is empty today, so
  only the owner authorizes).
- **Cron:** `vercel.json` `schedules` — `jiro-auto-release`, path
  `/api/cron/auto-release`, every 15 min, timezone Africa/Cairo (POST by
  default). `CRON_SECRET` must exist in env vars before the first run.
- **Still phase 2 (not built):** the KV import script (pre-cutover KV
  rows), the display-catalog cutover (real listings with media), the
  backfill for a payment completed at Pi whose DB order write failed
  (complete returns 502 `db_order_create_failed`; the buyer recovers
  locally via mine.js). Cut over during a quiet window: a payout
  'created' in KV just before the flip is invisible to the DB, and a
  post-flip retry creates a new Pi payment (Pi's `ongoing_payment_found`
  resume is the backstop against double-pay).
- **Verified locally 2026-11-28:** `node --check` clean on all 12 API
  files; `test_db_regression.js` 30 passed / 0 failed / 1 skipped
  (local Postgres 16 + pg-backed shim; the real-Neon branch run is still
  open — see `plan-b/DEPLOY-CHECKLIST.md`); F2–F10 harnesses re-run
  (F2 16/2, F3 143/2, F4 77/0, F5 163/4, F6 79/62 — all 62 are stale
  S2703/|0 index.html checks, pre-existing — F7 147/0, F8 81/0,
  F9 180/1 — the 1 is F10.9's `createObjectURL` in index.html,
  pre-existing — F10 104/0). `index.html` byte-identical to live HEAD
  ffdf4ee (untouched by this integration).
