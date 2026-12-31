// Jiro — F11 AI-assisted arbitration verification harness.
// Run: node test_ai_arbitration.js  (from the scratch root)
//
// What it proves (design jiro-ai-arbitration-design-2026-11-28.md §5-§8):
//  A. API (real handlers + real Postgres, Gemini stubbed at the HTTP layer):
//     - auth: no token -> 401; non-admin -> 403 not_admin; missing dispute
//       -> 404; decided dispute -> 409 dispute_not_open; dispute with no
//       server evidence -> 422 evidence_not_on_server; no AI_API_KEY ->
//       422 ai_not_configured (clean human-only fallback, dispute untouched)
//     - stepped job: ai-start -> 202 running (prepare); each ai-status call
//       advances AT MOST one step; 4 calls complete the job with EXACTLY
//       3 provider calls; recommendation + amounts + confidence stored on
//       the dispute row; per-item ai_analysis written on dispute_evidence
//     - one completed run per evidence version: second start -> 409
//       ai_already_run (with the existing job); force re-run allowed twice,
//       a third forced attempt -> 409 ai_attempts_exceeded
//     - partial recommendation stores both amounts; low confidence /
//       'unclear' ends 'unsure' with NO recommendation stored (ai_* NULL)
//     - out-of-bounds AI amounts fail the step, then the run
//       (step_failed_max_attempts), with no recommendation written — and
//       the last per-attempt error survives as lastStepError (API job +
//       run summary), while disputes.ai_error keeps only the fail code
//     - every Gemini request asks for thinkingLevel 'low' (a default
//       reasoning reply usually exceeds the per-call timeout)
//     - a 429 from the provider is retried, not fatal (no step attempt, no call budget); the run completes; three consecutive 429s fail the run (provider_rate_limited)
//     - the 72h dispute deadline is never touched by a run
//     - a provider timeout (8.5s) fails the attempt with provider_timeout and the failure detail {status, elapsedMs, errorName} in the run summary
//     - Plan A (A1): the run language follows the starter's UI language — an 'en' run writes English only (reasonEn filled, reasonAr ''), an 'ar' run Arabic only; the provider schema asks for one language only
//     - Plan A (A6): ai-status by runId advances THAT run, not the latest run for the dispute
//     - closing the dispute mid-run cancels it (dispute_closed) with no
//       recommendation written
//     - new evidence makes a run stale; a version bump allows a new run
//     - NO personal data ever reaches the provider (uids, usernames,
//       payment ids, tracking numbers absent from every request body),
//       and the pinned model in every request URL is gemini-3.8-flash
//     - the AI never touches payout: _ai.js imports no payout code and
//       sees no seed; the decision columns stay NULL after a run
//     - the 12s call gap returns retryAfterMs without calling the provider
//     - the cron sweeper advances a stuck (>10 min) run by one step
//     - the per-dispute daily run cap refuses a third start on the same
//       dispute (429 ai_rate_limited) while a different dispute still starts
//  B. Frontend (real index.html booted in jsdom, fetch mocked):
//     - merged i18n: 923 keys/language, all 30 xAi keys present in all 10
//     - admin disputes view: compare button on a server dispute, human-only
//       hint on a local-only dispute; clicking compare opens the consent
//       dialog (PR #56), and confirming posts ai-start (with the starter's
//       UI language and consent:true) and the box walks running -> ready;
//       every ai-status poll carries the runId; the recommendation,
//       confidence, reason, discrepancies, limitations, per-item notes
//       and owner note render; the decision buttons stay present and the
//       partial-amount input is NEVER auto-filled by the AI
//     - the AI box NEVER renders on the buyer/seller disputes view
//     - opening a dispute via the form stores the server dispute id on the
//       local dispute object (serverDisputeId); attaching a diagnostic
//       screenshot to a dispute stores a downscaled data URL
//     - retry on a failed job posts ai-start with force=true
//     - a failed job renders the fail code AND the last step error
//       (step_failed_max_attempts · provider_error) next to it
//
// API section guards (same as test_uploads.js): runs ONLY with
// TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite creates
// only its own throwaway rows (fixed test UUIDs) and deletes them in
// `finally`. The Gemini stub answers from canned payloads keyed on the
// prompt text; it NEVER calls the real Google API (any other URL throws).
// The frontend section needs jsdom: it tries require('jsdom'), then
// /tmp/harness/node_modules/jsdom, and SKIPS (never passes) when missing.
'use strict';

const fs = require('fs');
const path = require('path');
// PR #42: the suite tests THIS scratch's code, not the deploy copy
// (the deploy dir holds an older build); same pattern as the other suites.
const SITE = path.join(__dirname, 'jiro-site');
const HTML_PATH = SITE + '/index.html';

// AI env vars BEFORE requiring any handler (the module reads them at load).
process.env.AI_API_KEY = 'test-ai-key';
process.env.AI_MODEL = 'gemini-3.8-flash';
process.env.AI_MAX_RUNS_PER_DAY = '100'; // suite makes many runs; the cap is tested separately
process.env.AI_MIN_CALL_GAP_MS = '0';    // no 12s waits in the suite; the gap is tested separately

let passed = 0, failed = 0, skipped = 0;
const failures = [];
function ok(cond, label, extra) {
  if (cond) { passed++; console.log('PASS  ' + label); }
  else { failed++; failures.push(label); console.log('FAIL  ' + label + (extra !== undefined ? '  [' + JSON.stringify(extra) + ']' : '')); }
}
async function test(name, fn) {
  try { await fn(); ok(true, name); }
  catch (err) { ok(false, name, String((err && err.message) || err)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg || 'mismatch') + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); }

// ---------------------------------------------------------------------------
// Test identities (fixed valid UUIDs; nothing here is a real user)
// ---------------------------------------------------------------------------
const BUYER = 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3';
const SELLER = 'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4';
const STRANGER = 'a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a5a5';
const ADMIN_UID = 'a6a6a6a6-a6a6-4a6a-8a6a-a6a6a6a6a6a6';
const LISTING = 'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7';
const TOKENS = {
  'token-buyer': { uid: BUYER, username: 'buyer-ai' },
  'token-seller': { uid: SELLER, username: 'seller-ai' },
  'token-stranger': { uid: STRANGER, username: 'stranger-ai' },
  'token-admin': { uid: ADMIN_UID, username: 'admin-ai' },
};
function oid(n) { return 'd3a00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'e3a00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
function did(n) { return 'f3a00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // disputes.id
const NOW = Date.now();
const H = 3600 * 1000, D = 24 * H;
const iso = (ms) => new Date(ms).toISOString();
const PHOTO = 'data:image/jpeg;base64,AAAAPHOTO';
const VIDEO = 'data:video/mp4;base64,AAAVIDEO';
const photos4 = [PHOTO + '1', PHOTO + '2', PHOTO + '3', PHOTO + '4'];

// ---------------------------------------------------------------------------
// Gemini stub (replaces global.fetch for the whole suite)
// ---------------------------------------------------------------------------
const CHECKS = ['item_identity', 'declared_defects', 'undeclared_damage', 'condition_match', 'packaging', 'diagnostic_match']
  .map((id) => ({ id, result: id === 'undeclared_damage' ? 'mismatch' : 'match', note_ar: '', note_en: '' }));
const SELLER_ANALYSIS = {
  items: [
    { ref: 'listing_photo_1', what_it_shows_ar: 'كاميرا بحالة جيدة', what_it_shows_en: 'A camera in good condition', matches_claim: 'yes', quality: 'clear', note_ar: 'الصورة واضحة', note_en: 'The photo is clear' },
    { ref: 'listing_photo_2', what_it_shows_ar: 'خدش صغير على الجسم', what_it_shows_en: 'A small scratch on the body', matches_claim: 'yes', quality: 'clear', note_ar: 'الخدش ظاهر', note_en: 'The scratch is visible' },
    { ref: 'listing_video', what_it_shows_ar: 'فيديو للكاميرا', what_it_shows_en: 'A video of the camera', matches_claim: 'yes', quality: 'clear', note_ar: 'الفيديو واضح', note_en: 'The video is clear' },
  ],
  summary_ar: 'صور البائع تطابق الإعلان.', summary_en: 'The seller photos match the listing.',
};
const BUYER_ANALYSIS = {
  items: [
    { ref: 'dispute_photo_1', what_it_shows_ar: 'شاشة مكسورة', what_it_shows_en: 'A cracked screen', matches_claim: 'yes', quality: 'clear', note_ar: 'الكسر واضح', note_en: 'The crack is visible' },
    { ref: 'dispute_photo_2', what_it_shows_ar: 'شاشة مكسورة من زاوية أخرى', what_it_shows_en: 'A cracked screen from another angle', matches_claim: 'yes', quality: 'clear', note_ar: 'الكسر واضح', note_en: 'The crack is visible' },
    { ref: 'dispute_photo_3', what_it_shows_ar: 'الكاميرا كاملة', what_it_shows_en: 'The whole camera', matches_claim: 'yes', quality: 'clear', note_ar: 'المنتج كامل', note_en: 'The whole product' },
    { ref: 'dispute_photo_4', what_it_shows_ar: 'الكاميرا من الخلف', what_it_shows_en: 'The camera from the back', matches_claim: 'yes', quality: 'clear', note_ar: 'المنتج كامل', note_en: 'The whole product' },
    { ref: 'dispute_video', what_it_shows_ar: 'فيديو للشاشة المكسورة', what_it_shows_en: 'A video of the cracked screen', matches_claim: 'yes', quality: 'clear', note_ar: 'الفيديو واضح', note_en: 'The video is clear' },
  ],
  summary_ar: 'صور المشتري تظهر شاشة مكسورة.', summary_en: 'The buyer photos show a cracked screen.',
};
function comparisonPayload(mode) {
  const base = {
    checks: CHECKS,
    discrepancies: [{ severity: 'high', text_ar: 'الشاشة مكسورة ولم يذكر البائع ذلك', text_en: 'The screen is cracked and the seller did not declare it', evidence_refs: ['dispute_photo_1'] }],
    limitations: ['No unboxing video — the buyer confirmed receipt with a button tap.'],
  };
  if (mode === 'partial') return Object.assign({}, base, { recommendation: 'partial', confidence: 0.7, release_pi: 50, refund_pi: 52.6, verdict_reason_ar: 'الضرر جزئي: الشاشة مكسورة لكن باقي الجهاز يعمل.', verdict_reason_en: 'The damage is partial: the screen is cracked but the rest of the device works.' });
  if (mode === 'unsure') return Object.assign({}, base, { recommendation: 'unclear', confidence: 0.3, release_pi: 0, refund_pi: 0, verdict_reason_ar: 'الأدلة لا تحسم النزاع.', verdict_reason_en: 'The evidence does not decide the dispute.' });
  if (mode === 'bad-amounts') return Object.assign({}, base, { recommendation: 'release', confidence: 0.9, release_pi: 999, refund_pi: 0, verdict_reason_ar: 'إفراج.', verdict_reason_en: 'Release.' });
  return Object.assign({}, base, { recommendation: 'release', confidence: 0.82, release_pi: 98, refund_pi: 4.6, verdict_reason_ar: 'الأدلة تظهر أن الشاشة مكسورة ولم يذكر البائع ذلك، لكن باقي الجهاز مطابق للإعلان.', verdict_reason_en: 'The evidence shows the screen is cracked and the seller did not declare it, but the rest of the device matches the listing.' });
}
const geminiStub = { calls: [], mode: 'release', fail429: 0, hang: false };
function geminiOk(payload) {
  const text = JSON.stringify(payload);
  return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }), text: async () => text };
}
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.indexOf('generativelanguage.googleapis.com') === -1) throw new Error('harness fetch: unexpected URL ' + u);
  if (u.indexOf('gemini-3.8-flash') === -1) throw new Error('harness fetch: model is not gemini-3.8-flash: ' + u);
  const body = opts && opts.body ? JSON.parse(opts.body) : null;
  // Every provider call must ask for low thinking: the default (medium)
  // reasoning reply usually exceeds the per-call timeout.
  if (!body || !body.generationConfig || !body.generationConfig.thinkingConfig || body.generationConfig.thinkingConfig.thinkingLevel !== 'low') throw new Error('harness fetch: thinkingLevel is not low: ' + JSON.stringify(body && body.generationConfig));
  geminiStub.calls.push({ url: u, body });
  if (geminiStub.fail429 > 0) { geminiStub.fail429 -= 1; return { ok: false, status: 429, json: async () => ({ error: { code: 429 } }), text: async () => '{"error":{"code":429}}' }; }
  if (geminiStub.hang) return new Promise(function () {}); // never resolves: the per-call timeout must fire
  const first = body && body.contents && body.contents[0] && body.contents[0].parts && body.contents[0].parts[0] && body.contents[0].parts[0].text;
  if (typeof first !== 'string') throw new Error('harness fetch: no prompt text');
  if (first.indexOf('LISTING') === 0) return geminiOk(SELLER_ANALYSIS);
  if (first.indexOf('DISPUTE') === 0) return geminiOk(BUYER_ANALYSIS);
  if (first.indexOf('COMPARE') === 0) return geminiOk(comparisonPayload(geminiStub.mode));
  throw new Error('harness fetch: unknown prompt: ' + first.slice(0, 40));
};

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

  // Fake _db.js with the identical shapes, backed by pg (see header note).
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
  };
  const dbPath = require.resolve(SITE + '/api/payments/_db.js');
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
  // PR54: the admin gate is uid-based now — allowlist the fixture admin uid
  // before the api files load (same pattern test_seed_order always used).
  process.env.ADMIN_PI_UIDS = ADMIN_UID;
  const lib = require(SITE + '/api/payments/_lib.js');
  lib.piGetMe = async (token) => TOKENS[token] || null;
  const orders = require(SITE + '/api/orders.js');
  const aiMain = require(SITE + '/api/payments/_ai.js');

  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.2.0.' + reqSeq }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  const aiStart = (token, disputeId, force) => call(orders, { method: 'POST', token, body: { action: 'ai-start', disputeId, force: !!force, consent: true } });
  const aiStartLang = (token, disputeId, lang) => call(orders, { method: 'POST', token, body: { action: 'ai-start', disputeId, lang, consent: true } });
  const aiStatusRun = (token, runId) => call(orders, { method: 'POST', token, body: { action: 'ai-status', runId } });
  const aiStatus = (token, disputeId, advance) => {
    const body = { action: 'ai-status', disputeId };
    if (advance === false) body.advance = false;
    return call(orders, { method: 'POST', token, body });
  };
  async function driveToTerminal(token, disputeId, maxCalls) {
    let last = null;
    for (let i = 0; i < (maxCalls || 8); i++) {
      const r = await aiStatus(token, disputeId);
      last = r.body && r.body.job;
      if (!last || last.status !== 'running') break;
    }
    return last;
  }
  async function disputeRow(n) {
    return pool.query('SELECT * FROM disputes WHERE id = $1', [did(n)]).then((r) => r.rows[0]);
  }
  async function runRow(disputeId) {
    return pool.query('SELECT * FROM ai_runs WHERE dispute_id = $1 ORDER BY created_at DESC LIMIT 1', [disputeId]).then((r) => r.rows[0]);
  }

  // ---- clean-first ----------------------------------------------------------
  // A previous run's cleanup can be interrupted by the media-gate trigger
  // (deleting a listing's media fires the deferred gate at COMMIT), which
  // leaves rows behind — and listing_media has NO unique constraint, so a
  // second seed pass would DOUBLE the media rows and inflate the evidence
  // version (8 + 5 = 13 instead of 4 + 5 = 9; seen in the 2nd run).
  // cleanAll() therefore runs at the START of seed() and in cleanup(),
  // with the gate trigger disabled while the rows go away.
  async function cleanAll() {
    const ids = []; for (let n = 1; n <= 19; n++) ids.push(did(n));
    const oids = []; for (let n = 1; n <= 19; n++) oids.push(orow(n));
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query('DELETE FROM ai_runs WHERE dispute_id = ANY($1)', [ids]);
      await pool.query('DELETE FROM dispute_evidence WHERE dispute_id = ANY($1)', [ids]);
      await pool.query('DELETE FROM disputes WHERE id = ANY($1)', [ids]);
      await pool.query('DELETE FROM order_receipt_evidence WHERE order_id = ANY($1)', [oids]);
      await pool.query('DELETE FROM order_items WHERE order_id = ANY($1)', [oids]);
      await pool.query('DELETE FROM orders WHERE id = ANY($1)', [oids]);
      await pool.query('DELETE FROM listing_media WHERE listing_id = $1', [LISTING]);
      await pool.query('DELETE FROM listings WHERE id = $1', [LISTING]);
      await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER, SELLER, STRANGER, ADMIN_UID]]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  // ---- seed ---------------------------------------------------------------
  // Disputes: 1 release happy path, 2 partial, 3 unsure, 4 bad amounts,
  // 5 rate-limit recovery, 6 closed mid-run, 7 stale/version bump,
  // 8 no server evidence, 9 already decided, 10 call-gap, 11 sweeper,
  // 12a/b/c daily-cap, 15 429-exhaustion, 16 provider timeout,
  // 17 A1 English run, 18 A1 Arabic run, 19 A6 poll-by-runId.
  const WITH_EVIDENCE = [1, 2, 3, 4, 5, 6, 7, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19];
  async function seed() {
    await cleanAll();
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER, 'buyer-ai', 'Buyer AI', false, SELLER, 'seller-ai', 'Seller AI', true, STRANGER, 'stranger-ai', 'Stranger AI', false, ADMIN_UID, 'admin-ai', 'Admin AI', false]);
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query('INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [LISTING, SELLER, 'Test Camera AI', 'A used test camera', 'Small scratch on the body', 'electronics', 'used', 'testnet']);
      const media = [['photo', PHOTO + '1'], ['photo', PHOTO + '2'], ['video', VIDEO], ['diagnostic', PHOTO + 'd']];
      for (const [kind, ref] of media) {
        await pool.query('INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [LISTING, kind, ref, SELLER]);
      }
      for (let n = 1; n <= 19; n++) {
        await pool.query(
          'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, tracking_carrier, tracking_number) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
          [orow(n), oid(n), BUYER, SELLER, LISTING, 'dispute_open', 'testnet', 'pay-ai-' + n, 102.6, 98, 'TestCarrier', 'TRACK-SECRET-1']);
        const decided = n === 9;
        await pool.query(
          'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, decision, decided_by_uid, deadline_at, decided_at) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING',
          [did(n), orow(n), BUYER, 'damaged item', 'Arrived with a cracked screen, not as described',
           decided ? 'decided' : 'open', decided ? 'release' : null, decided ? ADMIN_UID : null,
           iso(NOW + 72 * H), decided ? iso(NOW) : null]);
        if (WITH_EVIDENCE.indexOf(n) >= 0) {
          for (let i = 0; i < 4; i++) {
            await pool.query("INSERT INTO dispute_evidence (dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'photo',$2,$3) ON CONFLICT DO NOTHING",
              [did(n), photos4[i], BUYER]);
          }
          await pool.query("INSERT INTO dispute_evidence (dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'video',$2,$3) ON CONFLICT DO NOTHING",
            [did(n), VIDEO, BUYER]);
        }
      }
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function cleanup() {
    await cleanAll();
    await pool.end();
  }

  try {
    await seed();
    const deadline1Before = (await disputeRow(1)).deadline_at;

    // ---- auth + validation ------------------------------------------------
    await test('API: ai-start without a token is 401', async () => {
      const r = await aiStart(null, did(1));
      eq(r.statusCode, 401, 'status'); eq(r.body.error, 'missing_access_token', 'code');
    });
    await test('API: ai-start by a non-admin is 403 not_admin', async () => {
      const r = await aiStart('token-stranger', did(1));
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'not_admin', 'code');
    });
    await test('API: ai-start on a missing dispute is 404 dispute_not_found', async () => {
      const r = await aiStart('token-admin', 'f3a00000-0000-4000-8000-000000000099');
      eq(r.statusCode, 404, 'status'); eq(r.body.error, 'dispute_not_found', 'code');
    });
    await test('API: ai-start on a decided dispute is 409 dispute_not_open', async () => {
      const r = await aiStart('token-admin', did(9));
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'dispute_not_open', 'code');
    });
    await test('API: ai-start on a dispute with no server evidence is 422 evidence_not_on_server', async () => {
      const r = await aiStart('token-admin', did(8));
      eq(r.statusCode, 422, 'status'); eq(r.body.error, 'evidence_not_on_server', 'code');
    });
    await test('API: ai-start without AI_API_KEY is 422 ai_not_configured (human-only fallback)', async () => {
      const aiPath = require.resolve(SITE + '/api/payments/_ai.js');
      const savedKey = process.env.AI_API_KEY;
      delete process.env.AI_API_KEY;
      delete require.cache[aiPath];
      const aiNoKey = require(SITE + '/api/payments/_ai.js');
      let code = null;
      try { await aiNoKey.startAiRun({ disputeId: did(1) }); } catch (e) { code = e.code; }
      eq(code, 'ai_not_configured', 'error code');
      const d = await disputeRow(1);
      eq(d.ai_status, 'not_run', 'dispute untouched without a key');
      eq(Number(d.ai_attempts), 0, 'no attempt recorded without a key');
      process.env.AI_API_KEY = savedKey;
      delete require.cache[aiPath];
      require(SITE + '/api/payments/_ai.js'); // restore the keyed instance for direct calls below
    });

    // ---- happy path: stepped job -----------------------------------------
    await test('API: ai-start creates a running job (202) with version + attempts', async () => {
      const r = await aiStart('token-admin', did(1));
      eq(r.statusCode, 202, 'status');
      eq(r.body.job.status, 'running', 'job running');
      eq(r.body.job.step, 'prepare', 'first step is prepare');
      eq(r.body.job.stepsTotal, 4, 'four steps');
      const d = await disputeRow(1);
      eq(d.ai_status, 'running', 'dispute ai_status running');
      eq(Number(d.ai_evidence_version), 9, 'evidence version = 4 listing media + 5 dispute evidence');
      eq(Number(d.ai_attempts), 1, 'one attempt recorded');
      const run = await runRow(did(1));
      assert(run, 'ai_runs row exists');
      eq(run.model, 'gemini-3.8-flash', 'pinned model stored');
      eq(run.status, 'running', 'run running');
    });
    await test('API: ai-status advances one step per call and completes in 4 calls with exactly 3 provider calls', async () => {
      geminiStub.calls = [];
      geminiStub.mode = 'release';
      let job = null;
      const r1 = await aiStatus('token-admin', did(1));
      job = r1.body.job; eq(job.step, 'analyze_seller', 'call 1: prepare done, next is analyze_seller');
      const r2 = await aiStatus('token-admin', did(1));
      job = r2.body.job; eq(job.step, 'analyze_buyer', 'call 2: seller analysed');
      const r3 = await aiStatus('token-admin', did(1));
      job = r3.body.job; eq(job.step, 'compare', 'call 3: buyer analysed');
      const r4 = await aiStatus('token-admin', did(1));
      job = r4.body.job; eq(job.status, 'ready', 'call 4: ready');
      eq(job.recommendation, 'release', 'recommendation release');
      eq(job.releasePi, 98, 'release amount 98');
      eq(job.refundPi, 4.6, 'refund amount 4.6');
      eq(job.confidence, 0.82, 'confidence 0.82');
      eq(job.confidenceLabel, 'high', 'high confidence');
      assert(job.reasonAr && job.reasonAr.length > 0, 'Arabic reason present');
      assert(job.limitations && job.limitations.length > 0, 'limitations present');
      assert(job.itemNotes && job.itemNotes.length >= 3, 'per-item notes present');
      eq(geminiStub.calls.length, 3, 'exactly 3 provider calls for the whole run');
      const d = await disputeRow(1);
      eq(d.ai_status, 'ready', 'dispute ai_status ready');
      eq(d.ai_recommendation, 'release', 'recommendation stored');
      eq(Number(d.ai_recommendation_release_pi), 98, 'release pi stored');
      eq(Number(d.ai_recommendation_refund_pi), 4.6, 'refund pi stored');
      assert(d.ai_reason && d.ai_reason.length > 0, 'ai_reason stored');
      assert(d.ai_compared_at, 'ai_compared_at stored');
      eq(d.ai_model, 'gemini-3.8-flash', 'ai_model stored');
      const noted = await pool.query("SELECT count(*)::int AS n FROM dispute_evidence WHERE dispute_id = $1 AND ai_analysis IS NOT NULL", [did(1)]).then((x) => x.rows[0].n);
      assert(noted >= 5, 'per-item ai_analysis written on evidence rows (got ' + noted + ')');
    });
    await test('API: the 72h dispute deadline is untouched by a completed run', async () => {
      const d = await disputeRow(1);
      eq(new Date(d.deadline_at).getTime(), new Date(deadline1Before).getTime(), 'deadline_at unchanged');
    });
    await test('API: a second ai-start on the same evidence version is 409 ai_already_run with the existing job', async () => {
      const r = await aiStart('token-admin', did(1));
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'ai_already_run', 'code');
      assert(r.body.job && r.body.job.status === 'ready', 'existing ready job returned');
      eq(r.body.job.recommendation, 'release', 'existing recommendation returned');
    });
    await test('API: a forced re-run is allowed twice, a third forced attempt is refused', async () => {
      const f1 = await aiStart('token-admin', did(1), true);
      eq(f1.statusCode, 202, 'force 1 accepted');
      const j1 = await driveToTerminal('token-admin', did(1));
      eq(j1.status, 'ready', 'force 1 completes');
      eq(Number((await disputeRow(1)).ai_attempts), 2, 'attempts = 2');
      const f2 = await aiStart('token-admin', did(1), true);
      eq(f2.statusCode, 202, 'force 2 accepted');
      const j2 = await driveToTerminal('token-admin', did(1));
      eq(j2.status, 'ready', 'force 2 completes');
      eq(Number((await disputeRow(1)).ai_attempts), 3, 'attempts = 3');
      const f3 = await aiStart('token-admin', did(1), true);
      eq(f3.statusCode, 409, 'force 3 refused'); eq(f3.body.error, 'ai_attempts_exceeded', 'code');
    });
    await test('API: a partial recommendation stores both amounts', async () => {
      geminiStub.mode = 'partial';
      const r = await aiStart('token-admin', did(2));
      eq(r.statusCode, 202, 'start ok');
      const job = await driveToTerminal('token-admin', did(2));
      eq(job.status, 'ready', 'ready');
      eq(job.recommendation, 'partial', 'partial');
      eq(job.releasePi, 50, 'release 50'); eq(job.refundPi, 52.6, 'refund 52.6');
      const d = await disputeRow(2);
      eq(d.ai_recommendation, 'partial', 'stored partial');
      eq(Number(d.ai_recommendation_release_pi), 50, 'stored release');
      eq(Number(d.ai_recommendation_refund_pi), 52.6, 'stored refund');
      geminiStub.mode = 'release';
    });
    await test('API: low confidence ends unsure with NO recommendation stored', async () => {
      geminiStub.mode = 'unsure';
      const r = await aiStart('token-admin', did(3));
      eq(r.statusCode, 202, 'start ok');
      const job = await driveToTerminal('token-admin', did(3));
      eq(job.status, 'unsure', 'unsure');
      eq(job.recommendation, 'unclear', 'unclear recommendation in the run');
      const d = await disputeRow(3);
      eq(d.ai_status, 'unsure', 'dispute unsure');
      eq(d.ai_recommendation, null, 'no recommendation stored on unclear');
      eq(d.ai_recommendation_release_pi, null, 'no release amount stored');
      assert(d.ai_reason && d.ai_reason.length > 0, 'reason still stored for the arbitrator');
      geminiStub.mode = 'release';
    });
    await test('API: out-of-bounds AI amounts fail the step, then the run, with no recommendation', async () => {
      geminiStub.mode = 'bad-amounts';
      const r = await aiStart('token-admin', did(4));
      eq(r.statusCode, 202, 'start ok');
      await aiStatus('token-admin', did(4)); // prepare
      await aiStatus('token-admin', did(4)); // analyze_seller
      await aiStatus('token-admin', did(4)); // analyze_buyer
      let job = (await aiStatus('token-admin', did(4))).body.job; // compare attempt 1: invalid
      eq(job.status, 'running', 'still running after a bad compare');
      eq(job.error, 'invalid_ai_output', 'invalid output recorded');
      job = (await aiStatus('token-admin', did(4))).body.job; // compare attempt 2: invalid
      eq(job.status, 'running', 'still running after attempt 2');
      job = (await aiStatus('token-admin', did(4))).body.job; // compare attempt 3: invalid (Plan A: 3 attempts now)
      eq(job.status, 'running', 'still running after attempt 3');
      job = (await aiStatus('token-admin', did(4))).body.job; // attempts exhausted -> failed
      eq(job.status, 'failed', 'run failed after max attempts');
      eq(job.error, 'step_failed_max_attempts', 'failure reason');
      eq(job.lastStepError, 'invalid_ai_output', 'the last per-attempt error survives the fail');
      const run = await runRow(did(4));
      eq(run.summary.lastStepError, 'invalid_ai_output', 'run summary keeps lastStepError');
      const d = await disputeRow(4);
      eq(d.ai_status, 'failed', 'dispute failed');
      eq(d.ai_error, 'step_failed_max_attempts', 'dispute keeps only the fail code');
      eq(d.ai_recommendation, null, 'no recommendation written');
      geminiStub.mode = 'release';
    });
    await test('API: a 429 from the provider is retried, not fatal', async () => {
      geminiStub.fail429 = 1;
      const r = await aiStart('token-admin', did(5));
      eq(r.statusCode, 202, 'start ok');
      await aiStatus('token-admin', did(5)); // prepare
      let job = (await aiStatus('token-admin', did(5))).body.job; // analyze_seller -> 429
      eq(job.status, 'running', 'still running after 429');
      eq(job.error, 'provider_rate_limited', '429 recorded');
      // Plan A (A4/A5): a 429 consumes no step attempt and no call budget,
      // but its detail lands in the run summary.
      const run5 = await runRow(did(5));
      eq(Number((run5.summary || {}).stepAttempts || 0), 0, 'a 429 consumes no step attempt');
      eq(Number((run5.summary || {}).calls || 0), 0, 'a 429 consumes no call budget');
      const lf5 = (run5.summary || {}).lastFailure || {};
      eq(lf5.status, 429, 'lastFailure records the 429 status');
      eq(lf5.errorName, 'HttpError', 'lastFailure records HttpError');
      assert(typeof lf5.elapsedMs === 'number' && lf5.elapsedMs >= 0, 'lastFailure records elapsedMs');
      job = await driveToTerminal('token-admin', did(5));
      eq(job.status, 'ready', 'run completes after the retry');
      eq(job.recommendation, 'release', 'recommendation after recovery');
      eq(geminiStub.fail429, 0, 'the 429 was consumed once');
    });
    await test('API: three consecutive 429s fail the run with provider_rate_limited (Plan A A4)', async () => {
      geminiStub.fail429 = 3;
      const r = await aiStart('token-admin', did(15));
      eq(r.statusCode, 202, 'start ok');
      await aiStatus('token-admin', did(15)); // prepare
      let job = (await aiStatus('token-admin', did(15))).body.job; // 429 #1
      eq(job.status, 'running', 'still running after 429 #1');
      eq(job.error, 'provider_rate_limited', '429 #1 recorded');
      job = (await aiStatus('token-admin', did(15))).body.job; // 429 #2
      eq(job.status, 'running', 'still running after 429 #2');
      job = (await aiStatus('token-admin', did(15))).body.job; // 429 #3 -> run fails
      eq(job.status, 'failed', 'run failed after the third consecutive 429');
      eq(job.error, 'provider_rate_limited', 'failure reason is the true code');
      const run = await runRow(did(15));
      eq(Number((run.summary || {}).rateLimitedCount || 0), 3, 'three consecutive 429s counted');
      eq(Number((run.summary || {}).calls || 0), 0, 'no call budget consumed by 429s');
      const lf = (run.summary || {}).lastFailure || {};
      eq(lf.status, 429, 'lastFailure keeps the 429 status on the failed run');
      eq(lf.errorName, 'HttpError', 'lastFailure keeps HttpError');
      const d = await disputeRow(15);
      eq(d.ai_error, 'provider_rate_limited', 'dispute keeps the fail code');
      eq(geminiStub.fail429, 0, 'all three 429s were consumed');
    });
    await test('API: a provider timeout fails the attempt with provider_timeout + failure detail (Plan A A5)', async () => {
      geminiStub.hang = true;
      try {
        const r = await aiStart('token-admin', did(16));
        eq(r.statusCode, 202, 'start ok');
        await aiStatus('token-admin', did(16)); // prepare
        const t0 = Date.now();
        const job = (await aiStatus('token-admin', did(16))).body.job; // analyze_seller hangs -> 8.5s timeout
        const tookMs = Date.now() - t0;
        assert(tookMs >= 8400, 'the call waited out the 8.5s timeout (took ' + tookMs + 'ms)');
        eq(job.status, 'running', 'still running after a timeout — the next poll retries');
        eq(job.error, 'provider_timeout', 'timeout recorded');
        const run = await runRow(did(16));
        eq(Number((run.summary || {}).stepAttempts || 0), 1, 'a timeout consumes one step attempt');
        eq(Number((run.summary || {}).calls || 0), 1, 'a timeout consumes one call of budget');
        const lf = (run.summary || {}).lastFailure || {};
        eq(lf.status, null, 'lastFailure status is null (no HTTP response)');
        assert(typeof lf.elapsedMs === 'number' && lf.elapsedMs >= 8400, 'lastFailure elapsedMs covers the timeout (got ' + lf.elapsedMs + ')');
        eq(lf.errorName, 'pi_timeout', 'lastFailure names the timeout');
      } finally {
        geminiStub.hang = false;
      }
    });
    // One-language provider requests: find the stubbed calls whose prompt
    // starts with the given marker and read their responseSchema.
    const promptCalls = (prefix) => geminiStub.calls.filter((c) => {
      const parts = c.body && c.body.contents && c.body.contents[0] && c.body.contents[0].parts;
      const first = parts && parts[0] && parts[0].text;
      return typeof first === 'string' && first.indexOf(prefix) === 0;
    });
    await test('API: Plan A A1 — an English run writes English only (lang=en)', async () => {
      geminiStub.calls = [];
      const r = await aiStartLang('token-admin', did(17), 'en');
      eq(r.statusCode, 202, 'start ok');
      eq(r.body.job.language, 'en', 'run language recorded as en');
      const job = await driveToTerminal('token-admin', did(17));
      eq(job.status, 'ready', 'ready');
      eq(job.language, 'en', 'job reports en');
      assert(job.reasonEn && job.reasonEn.length > 0, 'English reason filled');
      eq(job.reasonAr, '', 'Arabic reason empty on an English run');
      const run = await runRow(did(17));
      eq((run.summary || {}).language, 'en', 'run summary records en');
      const cmp = promptCalls('COMPARE');
      eq(cmp.length, 1, 'one compare call');
      const cmpProps = (cmp[0].body.generationConfig.responseSchema || {}).properties || {};
      assert('verdict_reason_en' in cmpProps, 'compare schema asks for verdict_reason_en');
      assert(!('verdict_reason_ar' in cmpProps), 'compare schema has no verdict_reason_ar on an English run');
      const sel = promptCalls('LISTING');
      eq(sel.length, 1, 'one seller call');
      const selItemProps = (((sel[0].body.generationConfig.responseSchema || {}).properties || {}).items || {}).items || {};
      const selProps = selItemProps.properties || {};
      assert('what_it_shows_en' in selProps, 'seller schema asks for what_it_shows_en');
      assert(!('what_it_shows_ar' in selProps), 'seller schema has no what_it_shows_ar on an English run');
      const d = await disputeRow(17);
      assert(d.ai_reason && d.ai_reason.indexOf('screen is cracked') >= 0, 'stored reason is the English text');
    });
    await test('API: Plan A A1 — a run with no lang defaults to Arabic only', async () => {
      geminiStub.calls = [];
      const r = await aiStart('token-admin', did(18));
      eq(r.statusCode, 202, 'start ok');
      eq(r.body.job.language, 'ar', 'missing lang defaults to ar');
      const job = await driveToTerminal('token-admin', did(18));
      eq(job.status, 'ready', 'ready');
      eq(job.language, 'ar', 'job reports ar');
      assert(job.reasonAr && job.reasonAr.length > 0, 'Arabic reason filled');
      eq(job.reasonEn, '', 'English reason empty on an Arabic run');
      const cmp = promptCalls('COMPARE');
      eq(cmp.length, 1, 'one compare call');
      const cmpProps = (cmp[0].body.generationConfig.responseSchema || {}).properties || {};
      assert('verdict_reason_ar' in cmpProps, 'compare schema asks for verdict_reason_ar');
      assert(!('verdict_reason_en' in cmpProps), 'compare schema has no verdict_reason_en on an Arabic run');
      const d = await disputeRow(18);
      assert(d.ai_reason && d.ai_reason.indexOf('الشاشة مكسورة') >= 0, 'stored reason is the Arabic text');
    });
    await test('API: Plan A A6 — ai-status by runId advances THAT run, not the latest run', async () => {
      const rA = await aiStart('token-admin', did(19));
      eq(rA.statusCode, 202, 'run A starts');
      const runAId = rA.body.job.runId;
      assert(runAId, 'run A has a runId');
      let jobA = (await aiStatus('token-admin', did(19))).body.job; // run A: prepare done
      eq(jobA.runId, runAId, 'poll by dispute follows run A while it is latest');
      eq(jobA.step, 'analyze_seller', 'run A advanced to analyze_seller');
      const rB = await aiStart('token-admin', did(19), true); // forced run B
      eq(rB.statusCode, 202, 'forced run B starts');
      const runBId = rB.body.job.runId;
      assert(runBId && runBId !== runAId, 'run B has a different runId');
      jobA = (await aiStatusRun('token-admin', runAId)).body.job; // poll BY run A
      eq(jobA.runId, runAId, 'poll by runId returns run A, not the latest run');
      eq(jobA.step, 'analyze_buyer', 'run A advanced its own step (seller analysed)');
      const jobB = (await aiStatus('token-admin', did(19))).body.job; // poll by dispute -> latest (B)
      eq(jobB.runId, runBId, 'poll by dispute follows the latest run B');
      eq(jobB.step, 'analyze_seller', 'run B advanced its own step (prepare done)');
    });
    await test('API: closing the dispute mid-run cancels it without a recommendation', async () => {
      const r = await aiStart('token-admin', did(6));
      eq(r.statusCode, 202, 'start ok');
      await aiStatus('token-admin', did(6)); // prepare
      await pool.query("UPDATE disputes SET status = 'decided', decision = 'release', decided_by_uid = $2, decided_at = now() WHERE id = $1", [did(6), ADMIN_UID]);
      const job = (await aiStatus('token-admin', did(6))).body.job;
      eq(job.status, 'failed', 'run failed');
      eq(job.error, 'dispute_closed', 'cancel reason');
      const d = await disputeRow(6);
      eq(d.ai_recommendation, null, 'no recommendation on a decided dispute');
    });
    await test('API: new evidence makes the run stale and a version bump allows a new run', async () => {
      const r = await aiStart('token-admin', did(7));
      eq(r.statusCode, 202, 'start ok');
      const job = await driveToTerminal('token-admin', did(7));
      eq(job.status, 'ready', 'ready');
      let st = (await aiStatus('token-admin', did(7), false)).body.job;
      eq(st.stale, false, 'not stale before new evidence');
      await pool.query("INSERT INTO dispute_evidence (dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'photo',$2,$3)",
        [did(7), PHOTO + '5', BUYER]);
      st = (await aiStatus('token-admin', did(7), false)).body.job;
      eq(st.stale, true, 'stale after new evidence');
      const r2 = await aiStart('token-admin', did(7));
      eq(r2.statusCode, 202, 'a version bump allows a new run without force');
      eq(Number((await disputeRow(7)).ai_evidence_version), 10, 'version bumped to 10');
      const job2 = await driveToTerminal('token-admin', did(7));
      eq(job2.status, 'ready', 'bumped run completes');
    });
    await test('API: no personal data ever reaches the provider', async () => {
      const forbidden = [BUYER, SELLER, STRANGER, ADMIN_UID, 'buyer-ai', 'seller-ai', 'stranger-ai', 'motasemhamed', 'pay-ai-', 'TRACK-SECRET-1'];
      assert(geminiStub.calls.length > 0, 'provider was called');
      for (const c of geminiStub.calls) {
        if (c.url.indexOf('gemini-3.8-flash') === -1) throw new Error('a call did not use gemini-3.8-flash: ' + c.url);
        const blob = JSON.stringify(c.body);
        for (const f of forbidden) {
          if (blob.indexOf(f) >= 0) throw new Error('personal data leaked to provider: ' + f);
        }
      }
    });
    await test('API: the AI never touches payout or the human decision', async () => {
      // Header comments mention the seed only to forbid it — strip comments first.
      const raw = fs.readFileSync(SITE + '/api/payments/_ai.js', 'utf-8');
      const src = raw.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
      for (const bad of ['APP_WALLET_SEED', '/api/payments/release', 'payViaPi']) {
        if (src.indexOf(bad) >= 0) throw new Error('_ai.js code mentions payout: ' + bad);
      }
      if (/require\(['"][^'"]*_release['"]\)/.test(src) || src.indexOf('_release.js') >= 0) {
        throw new Error('_ai.js requires the payout module');
      }
      const envs = [...src.matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => m[1]);
      assert(envs.length > 0, 'the module reads env vars');
      for (const e of envs) {
        // PR #74 (H-03): the AI reads PRIVATE Blob evidence with the
        // read-write token — read-only evidence access, no payout, no
        // seed. Everything else must still be an AI_ var.
        if (e === 'BLOB_READ_WRITE_TOKEN') continue;
        if (!e.startsWith('AI_')) throw new Error('_ai.js reads a non-AI env var: ' + e);
      }
      const reqs = [...src.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
      // PR #74 (M-01/V8-A1): 'dns' joins the allowlist — the SSRF guard
      // resolves media hosts before fetch and refuses private/loopback
      // IPs. Read-only lookup, no payout code, no network send of its own.
      eq(JSON.stringify(reqs), JSON.stringify(['./_db', './_lib', 'dns']), 'only _db, _lib and dns (SSRF guard) are required');
      const d = await disputeRow(1);
      eq(d.decision, null, 'decision column untouched by the AI');
      eq(d.decided_by_uid, null, 'decided_by_uid untouched by the AI');
      const o = await pool.query('SELECT status FROM orders WHERE id = $1', [orow(1)]).then((x) => x.rows[0]);
      eq(o.status, 'dispute_open', 'order status untouched by the AI');
    });
    await test('API: the 12s call gap returns retryAfterMs without calling the provider', async () => {
      const aiPath = require.resolve(SITE + '/api/payments/_ai.js');
      process.env.AI_MIN_CALL_GAP_MS = '12000';
      delete require.cache[aiPath];
      const aiGap = require(SITE + '/api/payments/_ai.js');
      const before = geminiStub.calls.length;
      const st0 = await aiGap.startAiRun({ disputeId: did(10), consentByUid: ADMIN_UID });
      eq(st0.status, 'running', 'gap run started');
      const s1 = await aiGap.advanceAiRun({ runId: st0.runId }); // prepare
      eq(s1.step, 'analyze_seller', 'prepare done');
      const s2 = await aiGap.advanceAiRun({ runId: st0.runId }); // analyze_seller (a call)
      eq(s2.step, 'analyze_buyer', 'seller analysed');
      const afterCall = geminiStub.calls.length;
      const s3 = await aiGap.advanceAiRun({ runId: st0.runId }); // too soon: gap
      assert(Number(s3.retryAfterMs) > 0, 'retryAfterMs returned (got ' + s3.retryAfterMs + ')');
      eq(s3.step, 'analyze_buyer', 'step did not advance inside the gap');
      eq(geminiStub.calls.length, afterCall, 'no provider call inside the gap');
      process.env.AI_MIN_CALL_GAP_MS = '0';
      delete require.cache[aiPath];
      require(SITE + '/api/payments/_ai.js'); // restore the gap-0 instance
    });
    await test('API: the cron sweeper advances a stuck run by one step', async () => {
      const r = await aiStart('token-admin', did(11));
      eq(r.statusCode, 202, 'start ok');
      await pool.query("UPDATE ai_runs SET updated_at = now() - interval '11 minutes' WHERE dispute_id = $1", [did(11)]);
      const swept = await aiMain.sweepStuckRuns({ maxRuns: 1 });
      eq(swept.swept, 1, 'one stuck run swept');
      const run = await runRow(did(11));
      const summary = run.summary || {};
      eq(summary.step, 'analyze_seller', 'sweeper advanced prepare -> analyze_seller');
    });
    await test('API: the per-dispute daily run cap refuses a third start on the same dispute (429 ai_rate_limited) but not other disputes', async () => {
      await pool.query('DELETE FROM ai_runs');
      const aiPath = require.resolve(SITE + '/api/payments/_ai.js');
      process.env.AI_MAX_RUNS_PER_DAY = '2';
      delete require.cache[aiPath];
      const aiCap = require(SITE + '/api/payments/_ai.js');
      // PR #42: the 2-run budget is per dispute — dispute 12 may use
      // both of its runs, and a third start on 12 is refused...
      const s1 = await aiCap.startAiRun({ disputeId: did(12), consentByUid: ADMIN_UID });
      eq(s1.status, 'running', 'run 1 on dispute 12 under the cap');
      const s2 = await aiCap.startAiRun({ disputeId: did(12), consentByUid: ADMIN_UID });
      eq(s2.status, 'running', 'run 2 on dispute 12 under the cap');
      let code = null;
      try { await aiCap.startAiRun({ disputeId: did(12), consentByUid: ADMIN_UID }); } catch (e) { code = e.code; }
      eq(code, 'ai_rate_limited', 'run 3 on dispute 12 refused by the per-dispute cap');
      // ...while other disputes keep their own fresh budget.
      const s3 = await aiCap.startAiRun({ disputeId: did(13), consentByUid: ADMIN_UID });
      eq(s3.status, 'running', 'dispute 13 starts despite dispute 12 at its cap');
      const s4 = await aiCap.startAiRun({ disputeId: did(14), consentByUid: ADMIN_UID });
      eq(s4.status, 'running', 'dispute 14 starts despite dispute 12 at its cap');
      process.env.AI_MAX_RUNS_PER_DAY = '100';
      delete require.cache[aiPath];
      require(SITE + '/api/payments/_ai.js'); // restore the suite instance
    });
  } catch (e) {
    console.log('API section error: ' + String((e && e.message) || e));
    failed++;
    failures.push('api-section-error');
  } finally {
    try { await cleanup(); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// Section B — frontend (real index.html in jsdom)
// ---------------------------------------------------------------------------
async function runFrontendSection() {
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(__dirname + '/harness-deps/node_modules/jsdom').JSDOM; }
    catch (e2) {
      try { JSDOM = require('/tmp/harness/node_modules/jsdom').JSDOM; }
      catch (e3) { console.log('SKIP  Frontend section: jsdom not found.'); skipped++; return; }
    }
  }
  const html = fs.readFileSync(HTML_PATH, 'utf-8');

  // Fake backend: the orders endpoint plus a miniature stepped AI server.
  const fake = { calls: [], extRequests: [], aiJobs: {}, aiSeq: 0 };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    let body = null;
    try { body = opts && opts.body ? JSON.parse(opts.body) : null; } catch (_) { body = null; }
    fake.calls.push({ method, path: u.pathname + u.search, body });
    const ok = (obj) => Promise.resolve({
      ok: true, status: 200,
      json: async () => obj, text: async () => JSON.stringify(obj),
    });
    const err = (status, code) => Promise.resolve({
      ok: false, status,
      json: async () => ({ ok: false, error: code }),
      text: async () => JSON.stringify({ ok: false, error: code }),
    });
    // PR #47 (K4): the dispute submit uploads evidence to Vercel Blob
    // first — a data: URL fetch (bytes), the token POST, and the Blob
    // control-plane PUT all need answers from this fake.
    if (String(url).indexOf('data:') === 0) {
      const b64 = String(url).split(',')[1] || '';
      return Promise.resolve({ ok: true, status: 200, blob: async () => new Blob([Buffer.from(b64, 'base64')]), json: async () => ({}), text: async () => '' });
    }
    if (u.pathname === '/api/orders' && method === 'POST' && body && body.action === 'dispute-upload-token') {
      return ok({ ok: true, token: 'vercel_blob_client_teststore47_FAKE', pathname: 'disputes/' + body.orderId + '/' + body.kind + '.jpg', uploadUrl: 'https://vercel.com/api/blob/?pathname=' + encodeURIComponent('disputes/' + body.orderId + '/' + body.kind + '.jpg'), apiVersion: '13', expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() });
    }
    if (u.hostname === 'vercel.com' && u.pathname === '/api/blob/' && method === 'PUT') {
      const pathname = u.searchParams.get('pathname') || '';
      return ok({ url: 'https://teststore47.public.blob.vercel-storage.com/' + pathname.replace(/\.jpg$/, '-x9f2.jpg'), downloadUrl: 'https://teststore47.public.blob.vercel-storage.com/' + pathname, pathname: pathname, contentType: 'image/jpeg' });
    }
    if (u.pathname === '/api/orders' && method === 'GET' && u.searchParams.get('extensions') === '1') return ok({ ok: true, requests: fake.extRequests });
    if (u.pathname === '/api/orders' && method === 'GET') return ok({ ok: true, orders: [] });
    if (u.pathname === '/api/listings' && method === 'GET') return ok({ ok: true, listings: [] });
    if (u.pathname === '/api/cron/auto-release' && method === 'POST') return ok({ ok: true, released: 0 });
    if (u.pathname === '/api/payments/sign' && method === 'POST') return ok({ ok: true, sig: 'sig-test', uid: SELLER });
    if (u.pathname === '/api/orders' && method === 'POST' && body.action === 'open-dispute') {
      if (!body.photos || body.photos.length < 4 || body.photos.length > 6 || !body.video) return err(409, 'missing_dispute_evidence');
      return ok({ ok: true, disputeId: 'd3a00000-0000-4000-8000-000000000001', deadlineAt: new Date(Date.now() + 72 * H).toISOString() });
    }
    if (u.pathname === '/api/orders' && method === 'POST' && body.action === 'ai-start') {
      fake.aiSeq += 1;
      const job = { status: 'running', step: 'prepare', stepIndex: 0, stepsTotal: 4, runId: 'job-ai-' + fake.aiSeq, evidenceVersion: 9, stale: false, model: 'gemini-3.8-flash' };
      fake.aiJobs[body.disputeId] = job;
      return ok({ ok: true, job });
    }
    if (u.pathname === '/api/orders' && method === 'POST' && body.action === 'ai-status') {
      const job = fake.aiJobs[body.disputeId];
      if (!job) return err(404, 'ai_job_not_found');
      if (job.status === 'running') {
        job.stepIndex += 1;
        job.step = ['prepare', 'analyze_seller', 'analyze_buyer', 'compare'][job.stepIndex] || 'compare';
        if (job.stepIndex >= 3) {
          job.status = 'ready';
          Object.assign(job, {
            recommendation: 'release', confidence: 0.82, confidenceLabel: 'high',
            releasePi: 98, refundPi: 4.6,
            reasonAr: 'الأدلة تظهر أن الشاشة مكسورة ولم يذكر البائع ذلك.',
            reasonEn: 'The evidence shows the screen is cracked and the seller did not declare it.',
            checks: [], discrepancies: [{ severity: 'high', text_ar: 'الشاشة مكسورة', text_en: 'The screen is cracked', evidence_refs: ['dispute_photo_1'] }],
            limitations: ['No unboxing video.'],
            itemNotes: [{ ref: 'dispute_photo_1', note_ar: 'شاشة مكسورة واضحة', note_en: 'A clearly cracked screen', quality: 'clear', matches_claim: 'yes' }],
            comparedAt: new Date().toISOString(),
          });
        }
      }
      return ok({ ok: true, job });
    }
    return err(404, 'not_found');
  }

  const dom = new JSDOM(html, {
    url: 'https://jiro-site-eta.vercel.app/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
      window.Pi = { init: async () => ({}), authenticate: async () => { throw new Error('no Pi in test'); }, createPayment: () => { throw new Error('no Pi in test'); } };
      window.fetch = fakeFetch;
      window.Element.prototype.scrollIntoView = () => {};
      if (window.navigator && !window.navigator.geolocation) {
        Object.defineProperty(window.navigator, 'geolocation', { value: { getCurrentPosition: (okCb) => okCb({ coords: { latitude: 30, longitude: 31 } }) }, configurable: true });
      }
      window.__testVideoDuration = 12;
      window.URL.createObjectURL = () => 'blob:test-video';
      window.URL.revokeObjectURL = () => {};
      Object.defineProperty(window.HTMLVideoElement.prototype, 'duration', {
        get() { return window.__testVideoDuration; }, configurable: true,
      });
      Object.defineProperty(window.HTMLVideoElement.prototype, 'src', {
        set(v) {
          this._testSrc = v;
          const el = this;
          setTimeout(() => { if (typeof el.onloadedmetadata === 'function') el.onloadedmetadata(); }, 0);
        },
        get() { return this._testSrc || ''; }, configurable: true,
      });
    },
  });
  const { window } = dom;
  const { document } = window;
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 8; i++) await tick(20); };
  const q = (sel, root) => (root || document).querySelector(sel);
  const qa = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const click = (el) => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); };
  const setFiles = (inp, files) => {
    Object.defineProperty(inp, 'files', { value: files, configurable: true });
    inp.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  const videoFile = (name) => new window.File(['x'.repeat(100)], name || 'clip.mp4', { type: 'video/mp4' });
  const photoFile = (name) => new window.File(['y'.repeat(50)], name || 'photo.jpg', { type: 'image/jpeg' });
  const aiPosts = (action) => fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === action);

  // ---- merged i18n --------------------------------------------------------
  await test('UI: merged i18n is 937 keys/language with all 30 xAi keys', async () => {
    const STRINGS = window.STRINGS;
    const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
    const KEYS = ['xAiCompare', 'xAiCompareHint', 'xAiComparing', 'xAiReadyTitle',
      'xAiRecRelease', 'xAiRecRefund', 'xAiRecPartial', 'xAiUnsure',
      'xAiConfHigh', 'xAiConfMedium', 'xAiConfLow', 'xAiDiffs', 'xAiLimits',
      'xAiFailed', 'xAiRetry', 'xAiNotConfigured', 'xAiRateLimited',
      'xAiNoEvidence', 'xAiStale', 'xAiOwnerNote', 'xAiSellerCol',
      'xAiBuyerCol', 'xAiNoLocalEvidence', 'xAiPhoto', 'xAiVideo', 'xAiDiag',
      'xAiConsentTitle', 'xAiConsentBody', 'xAiConsentYes', 'xAiConsentNo'];
    const counts = {};
    for (const lang of LANGS) {
      const keys = Object.keys(STRINGS[lang] || {});
      counts[lang] = keys.length;
      for (const k of KEYS) {
        if (!(k in STRINGS[lang])) throw new Error('missing key ' + k + ' in ' + lang);
        if (lang !== 'en' && STRINGS[lang][k] === STRINGS.en[k] && !(lang === 'fr' && (k === 'xAiPhoto' || k === 'xAiDiag'))) {
          throw new Error('key ' + k + ' untranslated in ' + lang);
        }
      }
    }
    const uniq = [...new Set(Object.values(counts))];
    eq(uniq.length, 1, 'merged counts identical across languages');
    eq(uniq[0], 937, 'merged count is 937 (830 + 26 AI + 5 seed + 5 location + 1 photo + 4 photos/video + 4 tracking link + 1 wait-attach + 4 product page + 4 sync + 2 Wave 2 dead-letter/resume + 1 Wave 3 price-changed + 4 Wave 5 keys + 1 PR #38 attach-failed key + 1 PR #39 photo-attach-failed key + 7 PR #41 paid-without-order/confirm keys + 4 PR #43 review keys + 2 PR #47 Blob keys + 1 PR #48 overdue key + 1 PR #49 deliver-no-tracking key + 3 PR #50 saved-on-device keys + 4 PR #56 consent keys + 7 PR #57 health keys + 1 PR #59 demo key + 1 PR #60 welcome-back key + 1 PR #61 A2U key + 5 PR #64 verification keys + 2 PR #66 keys (xListingGone + xCatalogNotLoaded) + 5 later keys (4 midpoint + 1 xNoReviews audit))');
  });

  // ---- admin disputes view --------------------------------------------------
  function mkAdminDispute(id, serverDisputeId, extra) {
    return Object.assign({
      id, serverDisputeId: serverDisputeId || null, orderId: 501, listingTitle: 'Test Camera AI',
      totalPi: 102.6, reason: 'damaged item', evidenceNote: 'Arrived with a cracked screen',
      evidencePhotos: [PHOTO + '1', PHOTO + '2'], evidenceVideo: VIDEO, evidenceDiag: null,
      status: 'open', infoRequest: '', decisionNote: '', openedAt: NOW, deadlineAt: NOW + 72 * H, decidedAt: null,
    }, extra || {});
  }
  function renderAdminDisputes() {
    window.profile = { name: 'Admin', piUsername: 'admin-ai', piUid: ADMIN_UID, role: 'admin', authMethod: 'pi', interests: [] };
    window.piAuth = { uid: ADMIN_UID, username: 'admin-ai', sdk: true };
    window.piAccessToken = 'token-admin';
    window.adminTab = 'disputes';
    window.view = { name: 'admin' };
    window.renderView();
  }
  window.listings = [{ id: 11, uuid: 'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7', title: 'Test Camera AI', imageUrl: PHOTO + '1', videoUrl: VIDEO }];
  window.orders = [{ id: 501, listingId: 11, listingTitle: 'Test Camera AI', totalPi: 102.6, status: 'disputed', serverOrderId: oid(1), buyerUid: BUYER, sellerUid: SELLER }];
  window.disputes = [mkAdminDispute(601, did(1)), mkAdminDispute(602, null)];
  renderAdminDisputes();
  await flush();

  await test('UI: admin queue shows the compare button on a server dispute and the human-only hint on a local-only dispute', async () => {
    assert(q('[data-ai-start="1"][data-did="601"]'), 'compare button present on the server dispute');
    assert(!q('[data-ai-start="1"][data-did="602"]'), 'no compare button on the local-only dispute');
    const card602 = q('[data-ai-start="1"][data-did="602"]');
    assert(!card602, 'local-only dispute has no compare button');
    assert(q('#viewMain').textContent.indexOf('Human review only') >= 0 || q('#viewMain').textContent.indexOf('المراجعة البشرية فقط') >= 0, 'human-only hint shown');
  });
  await test('UI: clicking compare posts ai-start and the box walks running -> ready', async () => {
    const before = aiPosts('ai-start').length;
    click(q('[data-ai-start="1"][data-did="601"]'));
    await flush();
    // PR #56: the click opens the consent dialog first — no POST yet.
    eq(aiPosts('ai-start').length, before, 'no ai-start POST before consent');
    assert(q('#aiConsentOverlay') && q('#aiConsentOverlay').style.display === 'flex', 'consent dialog shown');
    click(q('#aiConsentYes'));
    await flush();
    eq(aiPosts('ai-start').length, before + 1, 'exactly one ai-start POST');
    eq(aiPosts('ai-start')[aiPosts('ai-start').length - 1].body.consent, true, 'ai-start carries consent:true');
    eq(aiPosts('ai-start')[aiPosts('ai-start').length - 1].body.disputeId, did(1), 'ai-start carries the server dispute id');
    eq(aiPosts('ai-start')[aiPosts('ai-start').length - 1].body.lang, 'en', 'ai-start carries the starter UI language (en here)');
    const d = window.disputes.filter((x) => x.id === 601)[0];
    eq(d.aiJob.status, 'running', 'job running after start');
    // Drive the poll manually (the 4s timer is not waited on).
    for (let i = 0; i < 4; i++) {
      try { window.clearTimeout(window.aiPollTimer); } catch (_) {}
      window.aiPollTick();
      await flush();
    }
    try { window.clearTimeout(window.aiPollTimer); } catch (_) {}
    eq(d.aiJob.status, 'ready', 'job ready after polling');
    // Plan A (A6): every ai-status poll carries the runId of the job it polls.
    const statusPosts = aiPosts('ai-status');
    assert(statusPosts.length > 0, 'ai-status was polled');
    for (const p of statusPosts) eq(p.body.runId, 'job-ai-1', 'every ai-status poll carries the runId');
    eq(d.aiJob.recommendation, 'release', 'recommendation stored on the local dispute');
    const bodyText = q('#viewMain').textContent;
    assert(bodyText.indexOf('Release to the seller') >= 0, 'recommendation label renders');
    assert(bodyText.indexOf('High confidence') >= 0, 'confidence renders');
    assert(bodyText.indexOf('cracked') >= 0, 'reason renders');
    assert(bodyText.indexOf('Key differences') >= 0, 'discrepancies render');
    assert(bodyText.indexOf('Comparison limits') >= 0, 'limitations render');
    assert(bodyText.indexOf('A clearly cracked screen') >= 0, 'per-item note renders');
    assert(bodyText.indexOf("This is the AI's decision") >= 0, 'owner note renders');
    assert(q('[data-decide="buyer"][data-did="601"]'), 'refund decision button still present');
    assert(q('[data-decide="seller"][data-did="601"]'), 'release decision button still present');
    assert(q('[data-decide="partial"][data-did="601"]'), 'partial decision button still present');
    const partialInp = q('#partial-amt-601');
    assert(partialInp, 'partial amount input present');
    eq(partialInp.value, '', 'the AI never auto-fills the partial amount');
    const statusCalls = aiPosts('ai-status').length;
    await flush();
    eq(aiPosts('ai-status').length, statusCalls, 'polling stops once the job is terminal');
  });
  await test('UI: ai-start carries lang=ar when the UI language is Arabic', async () => {
    window.disputes = [mkAdminDispute(601, did(1))];
    renderAdminDisputes();
    await flush();
    window.lang = 'ar';
    const before = aiPosts('ai-start').length;
    click(q('[data-ai-start="1"][data-did="601"]'));
    await flush();
    // PR #56: the click opens the consent dialog first — no POST yet.
    eq(aiPosts('ai-start').length, before, 'no ai-start POST before consent');
    assert(q('#aiConsentOverlay') && q('#aiConsentOverlay').style.display === 'flex', 'consent dialog shown (ar)');
    click(q('#aiConsentYes'));
    await flush();
    eq(aiPosts('ai-start').length, before + 1, 'exactly one ai-start POST');
    eq(aiPosts('ai-start')[aiPosts('ai-start').length - 1].body.consent, true, 'ai-start carries consent:true');
    eq(aiPosts('ai-start')[aiPosts('ai-start').length - 1].body.lang, 'ar', 'ai-start carries lang=ar for an Arabic UI');
    window.lang = 'en';
    try { window.clearTimeout(window.aiPollTimer); } catch (_) {}
  });
  await test('UI: a failed job shows the fail code AND the last step error', async () => {
    window.disputes = [mkAdminDispute(603, did(5), { aiJob: { status: 'failed', step: 'compare', stepIndex: 3, stepsTotal: 4, error: 'step_failed_max_attempts', lastStepError: 'provider_error' } })];
    renderAdminDisputes();
    await flush();
    const boxText = q('#viewMain').textContent;
    assert(boxText.indexOf('step_failed_max_attempts') >= 0, 'fail code renders');
    assert(boxText.indexOf('provider_error') >= 0, 'last step error renders next to the fail code');
    assert(q('[data-ai-start="1"][data-force="1"][data-did="603"]'), 'retry button still present');
    try { window.clearTimeout(window.aiPollTimer); } catch (_) {}
  });
  await test('UI: retry on a failed job posts ai-start with force=true', async () => {
    window.disputes = [mkAdminDispute(603, did(5), { aiJob: { status: 'failed', step: 'compare', stepIndex: 3, stepsTotal: 4, error: 'provider_error' } })];
    renderAdminDisputes();
    await flush();
    assert(q('[data-ai-start="1"][data-force="1"][data-did="603"]'), 'retry button present on a failed job');
    const before = aiPosts('ai-start').length;
    click(q('[data-ai-start="1"][data-force="1"][data-did="603"]'));
    await flush();
    // PR #56: the retry also needs the consent dialog first.
    eq(aiPosts('ai-start').length, before, 'no ai-start POST before consent (retry)');
    assert(q('#aiConsentOverlay') && q('#aiConsentOverlay').style.display === 'flex', 'consent dialog shown (retry)');
    click(q('#aiConsentYes'));
    await flush();
    const posts = aiPosts('ai-start');
    eq(posts.length, before + 1, 'one ai-start POST on retry');
    eq(posts[posts.length - 1].body.force, true, 'retry sends force=true');
    eq(posts[posts.length - 1].body.consent, true, 'retry carries consent:true');
    try { window.clearTimeout(window.aiPollTimer); } catch (_) {}
  });
  await test('UI: the AI box never renders on the buyer/seller disputes view', async () => {
    window.disputes = [mkAdminDispute(601, did(1), { aiJob: { status: 'ready', step: 'done', stepIndex: 3, stepsTotal: 4, recommendation: 'release', confidence: 0.82, confidenceLabel: 'high', releasePi: 98, refundPi: 4.6, reasonAr: 'سبب', reasonEn: 'Reason', model: 'gemini-3.8-flash', comparedAt: new Date().toISOString() } })];
    window.profile = { name: 'Buyer One', piUsername: 'buyer-ai', piUid: BUYER, role: 'buyer', authMethod: 'pi', interests: [] };
    window.piAuth = { uid: BUYER, username: 'buyer-ai', sdk: true };
    window.view = { name: 'disputes' };
    window.renderView();
    await flush();
    assert(!q('[data-ai-start]'), 'no compare button on the buyer/seller view');
    const buyerText = q('#viewMain').textContent;
    assert(buyerText.indexOf("This is the AI's decision") === -1, 'no AI recommendation on the buyer/seller view');
    assert(buyerText.indexOf('Compare evidence with AI') === -1, 'no AI compare text on the buyer/seller view');
  });

  // ---- serverDisputeId stored on open ---------------------------------------
  await test('UI: opening a dispute via the form stores the server dispute id', async () => {
    function mkLocalOrder(id, status, serverId) {
      return { id, listingId: 11, listingTitle: 'Test Camera AI', paymentId: 'pay-local-' + id, createdAt: NOW - D, displayPrice: 102.6, buyerFee: 2.6, shippingPi: 0, taxPi: 0, totalPi: 102.6, status, trackingStage: 3, serverOrderId: serverId || null, buyerName: 'Buyer One', buyerUid: BUYER, sellerUid: SELLER, method: 'shipping', deliveredAt: NOW - D, releaseAt: NOW + 4 * D };
    }
    window.profile = { name: 'Buyer One', piUsername: 'buyer-ai', piUid: BUYER, role: 'buyer', authMethod: 'pi', interests: [] };
    window.piAuth = { uid: BUYER, username: 'buyer-ai', sdk: true };
    window.piAccessToken = 'token-buyer';
    window.orders = [mkLocalOrder(301, 'delivered', oid(1))];
    window.disputes = [];
    window.view = { name: 'orders' };
    window.renderView();
    await flush();
    click(q('[data-toggledisp="301"]'));
    await flush();
    setFiles(q('#d-photos-301'), [photoFile('a.jpg'), photoFile('b.jpg'), photoFile('c.jpg'), photoFile('d.jpg')]);
    await flush();
    setFiles(q('#d-video-301'), [videoFile()]);
    await flush();
    q('#d-reason-301').value = 'damaged item';
    q('#d-reason-301').dispatchEvent(new window.Event('input', { bubbles: true }));
    click(q('[data-opendisp="301"]'));
    await flush();
    eq(window.disputes.length, 1, 'one local dispute created');
    eq(window.disputes[0].serverDisputeId, 'd3a00000-0000-4000-8000-000000000001', 'server dispute id stored on the local dispute');
  });
  await test('UI: attaching a diagnostic screenshot to a dispute stores a downscaled data URL', async () => {
    function mkLocalOrder(id, status, serverId) {
      return { id, listingId: 11, listingTitle: 'Test Camera AI', paymentId: 'pay-local-' + id, createdAt: NOW - D, displayPrice: 102.6, buyerFee: 2.6, shippingPi: 0, taxPi: 0, totalPi: 102.6, status, trackingStage: 3, serverOrderId: serverId || null, buyerName: 'Buyer One', buyerUid: BUYER, sellerUid: SELLER, method: 'shipping', deliveredAt: NOW - D, releaseAt: NOW + 4 * D };
    }
    window.profile = { name: 'Buyer One', piUsername: 'buyer-ai', piUid: BUYER, role: 'buyer', authMethod: 'pi', interests: [] };
    window.piAuth = { uid: BUYER, username: 'buyer-ai', sdk: true };
    window.piAccessToken = 'token-buyer';
    window.orders = [mkLocalOrder(301, 'delivered', oid(1))];
    window.disputes = [];
    window.view = { name: 'orders' };
    window.renderView();
    await flush();
    click(q('[data-toggledisp="301"]'));
    await flush();
    assert(q('#d-diag-301'), 'diagnostic file input present on the dispute form');
    setFiles(q('#d-diag-301'), [photoFile('diag.jpg')]);
    await flush();
    const st = window.dispFormState[301];
    assert(st && st.diag && st.diag.indexOf('data:image/jpeg;base64,') === 0, 'diag stored as a downscaled data URL');
  });

  try { window.close(); } catch (_) {}
  try { global.fetch = realFetch; } catch (_) {}
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
(async () => {
  console.log('--- Section A: API (real handlers + real Postgres, Gemini stubbed) ---');
  await runApiSection();
  console.log('--- Section B: frontend (real index.html in jsdom) ---');
  await runFrontendSection();
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) console.log('failures: ' + failures.join(' | '));
  process.exit(failed ? 1 : 0);
})();
