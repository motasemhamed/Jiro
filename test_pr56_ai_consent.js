// PR #56 — AI arbitration explicit consent + full disclosure (Claude-audit H-2,
// owner's decision (ب): stay on Gemini free tier, add an explicit consent step
// + full disclosure of Vercel/Neon/Upstash, the data controller, the lawful
// basis, and Egypt's Law 151/2020).
// Run: node test_pr56_ai_consent.js  (from this scratch root; SITE is
// __dirname-based). Sections:
//   A — API (real handlers + real Postgres, no provider call: ai-start only
//       CREATES the run): ai-start without consent -> 409 ai_consent_required
//       with NO ai_runs row and no ai_attempt; consent:false -> same;
//       non-admin + consent -> 403 not_admin; consent:true -> 202 with the
//       consent record {byUid, at} in the ai_runs summary; a second start
//       without consent is still 409; direct startAiRun without
//       consentByUid throws ai_consent_required, with it records consent.
//   B — Frontend (real index.html booted in jsdom, fetch mocked): merged
//       i18n is 923 keys/language with the 4 xAiConsent keys in all 10 (+ 7 PR #57 health keys + 1 PR #59 demo key)
//       languages (non-empty; the 8 machine-translated values differ from
//       en); clicking compare shows the consent dialog and posts NOTHING
//       until confirmed; Cancel hides it and still posts nothing; confirming
//       posts ai-start with consent:true; the forced retry needs the dialog
//       too; the dialog is reachable only from the admin disputes tab (the
//       buyer/seller view has no compare button); the in-app policy section
//       9 renders in en and ar.
//   C — Policy files (grep): the in-app LEGAL packs and the standalone
//       privacy-policy.html name Vercel, Neon, Upstash and Gemini free tier,
//       name the data controller and the lawful basis, and cite Law 151/2020.
// The API section guards (same as test_ai_arbitration.js): runs ONLY with
// TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite creates
// only its own throwaway rows (fixed test UUIDs) and deletes them in
// `finally`. The frontend section needs jsdom: it tries require('jsdom'),
// then /tmp/harness/node_modules/jsdom, and SKIPS (never passes) when missing.
'use strict';

const fs = require('fs');
const path = require('path');
const SITE = path.join(__dirname, 'jiro-site');
const HTML_PATH = SITE + '/index.html';
const POLICY_PATH = SITE + '/privacy-policy.html';
let pass = 0, fail = 0, skipped = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  [' + JSON.stringify(extra) + ']' : '')); }
}
function eq(a, b, label) { ok(a === b, label, { got: a, want: b }); }
function section(t) { console.log('\n--- ' + t + ' ---'); }

// AI env vars BEFORE requiring any handler (the module reads them at load).
process.env.AI_API_KEY = 'test-key-ai-consent';
process.env.AI_MODEL = 'gemini-3.8-flash';
process.env.AI_MAX_RUNS_PER_DAY = '100'; // suite makes several runs; the cap is tested separately
process.env.AI_MIN_CALL_GAP_MS = '0';    // no 12s waits in the suite
process.env.PRICE_SIGN_SECRET = 'test-price-secret-56';

// ---------------------------------------------------------------------------
// Test identities (fixed valid UUIDs; nothing here is a real user)
// ---------------------------------------------------------------------------
const BUYER = 'b3b3b3b3-b3b3-4b3b-8b3b-b3b3b3b3b3b3';
const SELLER = 'b4b4b4b4-b4b4-4b4b-8b4b-b4b4b4b4b4b4';
const STRANGER = 'b5b5b5b5-b5b5-4b5b-8b5b-b5b5b5b5b5b5';
const ADMIN_UID = 'b6b6b6b6-b6b6-4b6b-8b6b-b6b6b6b6b6b6';
const LISTING = 'b7b7b7b7-b7b7-4b7b-8b7b-b7b7b7b7b7b7';
const TOKENS = {
  'token-buyer': { uid: BUYER, username: 'buyer-56' },
  'token-seller': { uid: SELLER, username: 'seller-56' },
  'token-stranger': { uid: STRANGER, username: 'stranger-56' },
  'token-admin': { uid: ADMIN_UID, username: 'admin-pr56' }, /* PR #64: de-collided from the 013-seeded real owner row */
};
function oid(n) { return 'd6a00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'e6a00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
function did(n) { return 'f6a00000-0000-4000-8000-' + String(n).padStart(12, '0'); } // disputes.id
const NOW = Date.now();
const H = 3600 * 1000, D = 24 * H;
const iso = (ms) => new Date(ms).toISOString();
const PHOTO = 'data:image/jpeg;base64,AAAAPHOTO';
const VIDEO = 'data:video/mp4;base64,AAAVIDEO';
const photos4 = [PHOTO + '1', PHOTO + '2', PHOTO + '3', PHOTO + '4'];

// ---------------------------------------------------------------------------
// Section A — API tests against real Postgres
// ---------------------------------------------------------------------------
async function runApiSection() {
  section('A — API: consent gate on ai-start');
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

  // Fake _db.js with the identical shapes, backed by pg (same as test_ai_arbitration.js).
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
  // PR54: the admin gate is uid-based — allowlist the fixture admin uid
  // before the api files load.
  process.env.ADMIN_PI_UIDS = ADMIN_UID;
  const lib = require(SITE + '/api/payments/_lib.js');
  lib.piGetMe = async (token) => TOKENS[token] || null;
  const orders = require(SITE + '/api/orders.js');
  const aiMain = require(SITE + '/api/payments/_ai.js');

  function fakeReq(o) {
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.6.0.1' }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  const aiStart = (token, disputeId, extra) => call(orders, {
    method: 'POST', token,
    body: Object.assign({ action: 'ai-start', disputeId }, extra || {}),
  });
  async function disputeRow(n) {
    return pool.query('SELECT * FROM disputes WHERE id = $1', [did(n)]).then((r) => r.rows[0]);
  }
  async function runRows(disputeId) {
    return pool.query('SELECT * FROM ai_runs WHERE dispute_id = $1 ORDER BY created_at', [disputeId]).then((r) => r.rows);
  }

  async function cleanAll() {
    const ids = [did(1), did(2)];
    const oids = [orow(1), orow(2)];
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
  async function seed() {
    await cleanAll();
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER, 'buyer-56', 'Buyer 56', false, SELLER, 'seller-56', 'Seller 56', true, STRANGER, 'stranger-56', 'Stranger 56', false, ADMIN_UID, 'admin-pr56', 'Admin 56', false]);
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query('INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [LISTING, SELLER, 'Test Camera 56', 'A used test camera', 'Small scratch on the body', 'electronics', 'used', 'testnet']);
      const media = [['photo', PHOTO + '1'], ['photo', PHOTO + '2'], ['video', VIDEO], ['diagnostic', PHOTO + 'd']];
      for (const [kind, ref] of media) {
        await pool.query('INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [LISTING, kind, ref, SELLER]);
      }
      for (let n = 1; n <= 2; n++) {
        await pool.query(
          'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, tracking_carrier, tracking_number) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
          [orow(n), oid(n), BUYER, SELLER, LISTING, 'dispute_open', 'testnet', 'pay-56-' + n, 102.6, 98, 'TestCarrier', 'TRACK-SECRET-56']);
        await pool.query(
          'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, decision, decided_by_uid, deadline_at, decided_at) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING',
          [did(n), orow(n), BUYER, 'damaged item', 'Arrived with a cracked screen, not as described',
           'open', null, null, iso(NOW + 72 * H), null]);
        for (let i = 0; i < 4; i++) {
          await pool.query("INSERT INTO dispute_evidence (dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'photo',$2,$3) ON CONFLICT DO NOTHING",
            [did(n), photos4[i], BUYER]);
        }
        await pool.query("INSERT INTO dispute_evidence (dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'video',$2,$3) ON CONFLICT DO NOTHING",
          [did(n), VIDEO, BUYER]);
      }
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  try {
    await seed();

    // A1: no consent at all -> 409, no run row, no attempt consumed.
    {
      const r = await aiStart('token-admin', did(1));
      eq(r.statusCode, 409, 'A1: ai-start without consent is 409');
      eq(r.body && r.body.error, 'ai_consent_required', 'A1: error code is ai_consent_required');
      eq((await runRows(did(1))).length, 0, 'A1: no ai_runs row was created');
      eq(Number((await disputeRow(1)).ai_attempts), 0, 'A1: no ai_attempt consumed');
    }
    // A2: explicit consent:false -> same refusal.
    {
      const r = await aiStart('token-admin', did(1), { consent: false });
      eq(r.statusCode, 409, 'A2: ai-start with consent:false is 409');
      eq(r.body && r.body.error, 'ai_consent_required', 'A2: error code is ai_consent_required');
      eq((await runRows(did(1))).length, 0, 'A2: still no ai_runs row');
    }
    // A3: the admin gate still runs first — a non-admin with consent is 403.
    {
      const r = await aiStart('token-buyer', did(1), { consent: true });
      eq(r.statusCode, 403, 'A3: ai-start by a non-admin with consent is 403');
      eq(r.body && r.body.error, 'not_admin', 'A3: error code is not_admin');
      eq((await runRows(did(1))).length, 0, 'A3: still no ai_runs row');
    }
    // A4: consent:true starts the run and records the consent.
    {
      const r = await aiStart('token-admin', did(1), { consent: true });
      eq(r.statusCode, 202, 'A4: ai-start with consent:true is 202');
      eq(r.body && r.body.job && r.body.job.status, 'running', 'A4: job is running');
      const rows = await runRows(did(1));
      eq(rows.length, 1, 'A4: exactly one ai_runs row');
      const c = rows[0] && rows[0].summary && rows[0].summary.consent;
      eq(c && c.byUid, ADMIN_UID, 'A4: summary.consent.byUid is the admin uid');
      ok(c && typeof c.at === 'string' && !isNaN(Date.parse(c.at)) && (Date.now() - Date.parse(c.at)) < 60000 && (Date.now() - Date.parse(c.at)) >= -1000,
        'A4: summary.consent.at is a recent ISO timestamp', c);
      eq(Number((await disputeRow(1)).ai_attempts), 1, 'A4: one ai_attempt consumed');
    }
    // A5: a second start without consent is still refused (consent is per run).
    {
      const r = await aiStart('token-admin', did(1));
      eq(r.statusCode, 409, 'A5: second ai-start without consent is 409');
      eq(r.body && r.body.error, 'ai_consent_required', 'A5: error code is ai_consent_required');
      eq((await runRows(did(1))).length, 1, 'A5: still exactly one ai_runs row');
    }
    // A6: defence in depth — direct startAiRun without consentByUid throws.
    {
      let code = null;
      try { await aiMain.startAiRun({ disputeId: did(2) }); } catch (e) { code = e.code; }
      eq(code, 'ai_consent_required', 'A6: direct startAiRun without consentByUid throws ai_consent_required');
      eq((await runRows(did(2))).length, 0, 'A6: no ai_runs row for the direct call');
    }
    // A7: direct startAiRun with consentByUid records the consent.
    {
      const st = await aiMain.startAiRun({ disputeId: did(2), consentByUid: ADMIN_UID });
      eq(st.status, 'running', 'A7: direct startAiRun with consentByUid starts');
      const rows = await runRows(did(2));
      eq(rows.length, 1, 'A7: one ai_runs row for the direct call');
      eq(rows[0] && rows[0].summary && rows[0].summary.consent && rows[0].summary.consent.byUid, ADMIN_UID,
        'A7: direct call records summary.consent.byUid');
    }
  } finally {
    await cleanAll();
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// Section B — Frontend (jsdom): the dialog gates the POST
// ---------------------------------------------------------------------------
async function runFrontendSection() {
  section('B — Frontend: consent dialog gates the compare POST');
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
    const okResp = (obj) => Promise.resolve({
      ok: true, status: 200,
      json: async () => obj, text: async () => JSON.stringify(obj),
    });
    const errResp = (status, code) => Promise.resolve({
      ok: false, status,
      json: async () => ({ ok: false, error: code }),
      text: async () => JSON.stringify({ ok: false, error: code }),
    });
    if (String(url).indexOf('data:') === 0) {
      const b64 = String(url).split(',')[1] || '';
      return Promise.resolve({ ok: true, status: 200, blob: async () => new Blob([Buffer.from(b64, 'base64')]), json: async () => ({}), text: async () => '' });
    }
    if (u.pathname === '/api/orders' && method === 'GET' && u.searchParams.get('extensions') === '1') return okResp({ ok: true, requests: fake.extRequests });
    if (u.pathname === '/api/orders' && method === 'GET') return okResp({ ok: true, orders: [] });
    if (u.pathname === '/api/listings' && method === 'GET') return okResp({ ok: true, listings: [] });
    if (u.pathname === '/api/cron/auto-release' && method === 'POST') return okResp({ ok: true, released: 0 });
    if (u.pathname === '/api/payments/sign' && method === 'POST') return okResp({ ok: true, sig: 'sig-test', uid: SELLER });
    if (u.pathname === '/api/orders' && method === 'POST' && body && body.action === 'ai-start') {
      fake.aiSeq += 1;
      const job = { status: 'running', step: 'prepare', stepIndex: 0, stepsTotal: 4, runId: 'job-56-' + fake.aiSeq, evidenceVersion: 9, stale: false, model: 'gemini-3.8-flash' };
      fake.aiJobs[body.disputeId] = job;
      return okResp({ ok: true, job });
    }
    if (u.pathname === '/api/orders' && method === 'POST' && body && body.action === 'ai-status') {
      const job = fake.aiJobs[body.disputeId];
      if (!job) return errResp(404, 'ai_job_not_found');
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
            checks: [], discrepancies: [], limitations: [], comparedAt: new Date().toISOString(),
          });
        }
      }
      return okResp({ ok: true, job });
    }
    return errResp(404, 'not_found');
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
  const click = (el) => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); };
  const aiPosts = (action) => fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === action);

  // B1: merged i18n — 923 keys/language, the 4 consent keys everywhere (+ 7 PR #57 health keys + 1 PR #59 demo key).
  {
    const STRINGS = window.STRINGS;
    const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
    const KEYS = ['xAiConsentTitle', 'xAiConsentBody', 'xAiConsentYes', 'xAiConsentNo'];
    const counts = {};
    let allOk = true;
    for (const lang of LANGS) {
      const keys = Object.keys(STRINGS[lang] || {});
      counts[lang] = keys.length;
      for (const k of KEYS) {
        if (!(k in STRINGS[lang]) || !STRINGS[lang][k]) { allOk = false; console.log('  missing/empty ' + k + ' in ' + lang); }
        // The 8 machine-translated values must differ from the English
        // source (flagged for his review in the PR report — they are
        // translations, not copies).
        if (lang !== 'en' && STRINGS[lang][k] === STRINGS.en[k]) { allOk = false; console.log('  untranslated ' + k + ' in ' + lang); }
      }
    }
    const uniq = [...new Set(Object.values(counts))];
    eq(uniq.length, 1, 'B1: merged counts identical across languages');
    eq(uniq[0], 937, 'B1: merged count is 937 (911 + 4 PR #56 consent keys + 7 PR #57 health keys + 1 PR #59 demo key + 1 PR #60 welcome-back key + 1 PR #61 A2U key + 5 PR #64 verification keys + 7 later keys (2 PR #66 + 4 midpoint + 1 xNoReviews audit))');
    ok(allOk, 'B1: all 4 xAiConsent keys present, non-empty, translated in all 10 languages');
  }

  // ---- admin disputes view --------------------------------------------------
  function mkAdminDispute(id, serverDisputeId, extra) {
    return Object.assign({
      id, serverDisputeId: serverDisputeId || null, orderId: 501, listingTitle: 'Test Camera 56',
      totalPi: 102.6, reason: 'damaged item', evidenceNote: 'Arrived with a cracked screen',
      evidencePhotos: [PHOTO + '1', PHOTO + '2'], evidenceVideo: VIDEO, evidenceDiag: null,
      status: 'open', infoRequest: '', decisionNote: '', openedAt: NOW, deadlineAt: NOW + 72 * H, decidedAt: null,
    }, extra || {});
  }
  function renderAdminDisputes() {
    window.profile = { name: 'Admin', piUsername: 'motasemhamed', piUid: ADMIN_UID, role: 'admin', authMethod: 'pi', interests: [] };
    window.piAuth = { uid: ADMIN_UID, username: 'motasemhamed', sdk: true };
    window.piAccessToken = 'token-admin';
    window.adminTab = 'disputes';
    window.view = { name: 'admin' };
    window.renderView();
  }
  window.listings = [{ id: 11, uuid: 'b7b7b7b7-b7b7-4b7b-8b7b-b7b7b7b7b7b7', title: 'Test Camera 56', imageUrl: PHOTO + '1', videoUrl: VIDEO }];
  window.orders = [{ id: 501, listingId: 11, listingTitle: 'Test Camera 56', totalPi: 102.6, status: 'disputed', serverOrderId: oid(1), buyerUid: BUYER, sellerUid: SELLER }];

  // B2: the dialog gates the first run — Cancel posts nothing, Yes posts once.
  window.disputes = [mkAdminDispute(601, did(1)), mkAdminDispute(602, null)];
  renderAdminDisputes();
  await flush();
  {
    ok(!!q('[data-ai-start="1"][data-did="601"]'), 'B2: compare button present on the server dispute');
    const before = aiPosts('ai-start').length;
    click(q('[data-ai-start="1"][data-did="601"]'));
    await flush();
    eq(aiPosts('ai-start').length, before, 'B2: no ai-start POST while the dialog is open');
    const ov = q('#aiConsentOverlay');
    ok(!!ov && ov.style.display === 'flex', 'B2: consent dialog is shown');
    ok((q('#aiConsentBody') || {}).textContent && q('#aiConsentBody').textContent.indexOf('Gemini') >= 0, 'B2: dialog names Gemini');
    ok((q('#aiConsentBody') || {}).textContent && q('#aiConsentBody').textContent.indexOf('train') >= 0, 'B2: dialog warns about training use');
    click(q('#aiConsentNo'));
    await flush();
    eq(aiPosts('ai-start').length, before, 'B2: Cancel posts nothing');
    ok(!q('#aiConsentOverlay') || q('#aiConsentOverlay').style.display === 'none', 'B2: Cancel hides the dialog');
    click(q('[data-ai-start="1"][data-did="601"]'));
    await flush();
    ok(!!q('#aiConsentOverlay') && q('#aiConsentOverlay').style.display === 'flex', 'B2: dialog opens again on the second click');
    click(q('#aiConsentYes'));
    await flush();
    eq(aiPosts('ai-start').length, before + 1, 'B2: confirming posts exactly one ai-start');
    const last = aiPosts('ai-start')[aiPosts('ai-start').length - 1];
    eq(last.body.consent, true, 'B2: the POST carries consent:true');
    eq(last.body.force, false, 'B2: first run is not forced');
    eq(last.body.lang, 'en', 'B2: the POST carries the starter UI language');
    const d = window.disputes.filter((x) => x.id === 601)[0];
    eq(d.aiJob.status, 'running', 'B2: job running after confirm');
    try { window.clearTimeout(window.aiPollTimer); } catch (_) {}
  }

  // B3: the forced retry needs the dialog too.
  window.disputes = [mkAdminDispute(603, did(1), { aiJob: { status: 'failed', step: 'compare', stepIndex: 3, stepsTotal: 4, error: 'provider_error' } })];
  renderAdminDisputes();
  await flush();
  {
    ok(!!q('[data-ai-start="1"][data-force="1"][data-did="603"]'), 'B3: retry button present on a failed job');
    const before = aiPosts('ai-start').length;
    click(q('[data-ai-start="1"][data-force="1"][data-did="603"]'));
    await flush();
    eq(aiPosts('ai-start').length, before, 'B3: no ai-start POST before consent (retry)');
    ok(!!q('#aiConsentOverlay') && q('#aiConsentOverlay').style.display === 'flex', 'B3: consent dialog shown (retry)');
    click(q('#aiConsentYes'));
    await flush();
    const posts = aiPosts('ai-start');
    eq(posts.length, before + 1, 'B3: one ai-start POST on retry');
    eq(posts[posts.length - 1].body.force, true, 'B3: retry sends force=true');
    eq(posts[posts.length - 1].body.consent, true, 'B3: retry carries consent:true');
    try { window.clearTimeout(window.aiPollTimer); } catch (_) {}
  }

  // B4: the dialog is reachable only from the admin disputes tab.
  window.disputes = [mkAdminDispute(601, did(1))];
  window.profile = { name: 'Buyer One', piUsername: 'buyer-56', piUid: BUYER, role: 'buyer', authMethod: 'pi', interests: [] };
  window.piAuth = { uid: BUYER, username: 'buyer-56', sdk: true };
  window.view = { name: 'disputes' };
  window.renderView();
  await flush();
  {
    ok(!q('[data-ai-start]'), 'B4: no compare button on the buyer/seller disputes view');
    ok(!q('#aiConsentOverlay') || q('#aiConsentOverlay').style.display === 'none', 'B4: consent dialog is not shown on the buyer/seller view');
    ok(q('#viewMain').textContent.indexOf('Compare evidence with AI') === -1, 'B4: no AI compare text on the buyer/seller view');
  }

  // B5: the in-app policy section 9 renders in en and ar.
  {
    window.lang = 'en';
    window.openLegal('privacy');
    await flush();
    const enText = (q('#legalBody') || {}).textContent || '';
    ok(enText.indexOf('Vercel') >= 0, 'B5: policy (en) names Vercel');
    ok(enText.indexOf('Neon') >= 0, 'B5: policy (en) names Neon');
    ok(enText.indexOf('Upstash') >= 0, 'B5: policy (en) names Upstash');
    ok(enText.indexOf('Google Gemini') >= 0, 'B5: policy (en) names Google Gemini');
    ok(enText.indexOf('151/2020') >= 0, 'B5: policy (en) cites Law 151/2020');
    ok(enText.indexOf('data controller') >= 0, 'B5: policy (en) names the data controller');
    window.closeLegal();
    window.lang = 'ar';
    window.openLegal('privacy');
    await flush();
    const arText = (q('#legalBody') || {}).textContent || '';
    ok(arText.indexOf('Vercel') >= 0, 'B5: policy (ar) names Vercel');
    ok(arText.indexOf('Neon') >= 0, 'B5: policy (ar) names Neon');
    ok(arText.indexOf('Upstash') >= 0, 'B5: policy (ar) names Upstash');
    ok(arText.indexOf('Google Gemini') >= 0, 'B5: policy (ar) names Google Gemini');
    ok(arText.indexOf('151 لسنة 2020') >= 0, 'B5: policy (ar) cites Law 151/2020');
    window.closeLegal();
    window.lang = 'en';
    try { window.clearTimeout(window.aiPollTimer); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// Section C — Policy files (grep, no DB, no jsdom)
// ---------------------------------------------------------------------------
function runPolicySection() {
  section('C — Policy disclosure (file grep)');
  const html = fs.readFileSync(HTML_PATH, 'utf-8');
  const policy = fs.readFileSync(POLICY_PATH, 'utf-8');
  // In-app LEGAL packs: the new section 9 in both languages.
  const enSec9 = html.indexOf('9. AI comparison and the companies that host Jiro');
  const arSec9 = html.indexOf('٩. المقارنة بالذكاء الاصطناعي والشركات اللي بتستضيف جيرو');
  ok(enSec9 >= 0, 'C: in-app policy (en) has section 9 on AI + hosting');
  ok(arSec9 >= 0, 'C: in-app policy (ar) has section 9 on AI + hosting');
  const enPack = enSec9 >= 0 ? html.slice(enSec9, enSec9 + 3000) : '';
  const arPack = arSec9 >= 0 ? html.slice(arSec9, arSec9 + 3000) : '';
  for (const w of ['Vercel', 'Neon', 'Upstash', 'Google Gemini', '151/2020', 'data controller']) {
    ok(enPack.indexOf(w) >= 0, 'C: in-app policy (en) section 9 names ' + w);
  }
  for (const w of ['Vercel', 'Neon', 'Upstash', 'Google Gemini', '151 لسنة 2020', 'مراقب البيانات']) {
    ok(arPack.indexOf(w) >= 0, 'C: in-app policy (ar) section 9 names ' + w);
  }
  // Standalone privacy-policy.html.
  for (const w of ['Vercel', 'Neon', 'Upstash', 'Google Gemini', '151/2020', 'data controller', 'explicit consent']) {
    ok(policy.indexOf(w) >= 0, 'C: privacy-policy.html names ' + w);
  }
  ok(policy.indexOf('Last updated: 5 December 2026') >= 0, 'C: privacy-policy.html date updated'); /* PR #64 (F4): policy text changed, date bumped 3 Dec -> 5 Dec 2026 */
  ok(policy.indexOf('escrow contract') >= 0, 'C: privacy-policy.html names the lawful basis (escrow contract)');
}

(async () => {
  await runApiSection();
  await runFrontendSection();
  runPolicySection();
  console.log('\n' + pass + ' passed, ' + fail + ' failed, ' + skipped + ' skipped');
  process.exit(fail ? 1 : 0);
})();
