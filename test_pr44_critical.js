// Jiro — PR #44 deep-audit critical cluster verification.
// Run: TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/jiro_test_sync" TEST_ALLOW_NON_NEON=1 node test_pr44_critical.js
//      (from the PR #44 scratch root; the API section needs the throwaway
//      DB, the frontend section needs only jsdom.)
//
// What it proves (deep audit #3, verified in code by the parent 2026-12-02):
//   K1 — admin dispute decide reaches the server when the admin has no
//     local order: the decide handler fetches the order (order-fetch)
//     before deciding; a failed fetch leaves the dispute open with a
//     failure toast. No fake success ever.
//   K5 — the disputes list carries evidence metadata only (counts +
//     flags, no base64 bytes); the full evidence comes from the
//     per-dispute detail read (?dispute=<id>), on demand.
//   H1 — insurance approve&pay finds the other user's order via the
//     server (the claim carries its server order id since this PR).
//   H6 — the AI recommendation is admin-only: buyers/sellers get no
//     aiRecommendation / aiReason / aiSummary in the list OR the detail.
//   H8 — the settings screen renders the translated sync strings, not
//     raw code text.
//
// The suite touches only its own rows (fixed pr44 UUIDs) and deletes
// them in `finally`. It NEVER reads DATABASE_URL. All paths are
// __dirname-based (no /home/hatch absolute SITE).
'use strict';

const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, 'jiro-site');
const HTML_PATH = path.join(SITE, 'index.html');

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

const SELLER44 = 'b4410001-0001-4001-8001-000000000001';
const BUYER44 = 'b4410002-0002-4002-8002-000000000002';
const ADMIN44 = 'b4410003-0003-4003-8003-000000000003';
const STRANGER44 = 'b4410004-0004-4004-8004-000000000004';
const LISTING44 = 'b441d000-0000-4000-8000-000000000001';
function oid(n) { return 'b4410000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'b441e000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
function did(n) { return 'b441f000-0000-4000-8000-' + String(n).padStart(12, '0'); } // disputes.id

// ---------------------------------------------------------------------------
// Section A — frontend (no DB)
// ---------------------------------------------------------------------------
async function runFrontendSection() {
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(path.join(__dirname, 'harness-deps', 'node_modules', 'jsdom')).JSDOM; }
    catch (e2) { console.log('SKIP  frontend section: jsdom not found.'); skipped++; return; }
  }
  const html = fs.readFileSync(HTML_PATH, 'utf-8');

  // Fake backend: order-fetch, release, dispute-decide, dispute detail.
  const fake = { calls: [], fetchMode: 'ok' };
  const ORDER_ROW = {
    serverOrderId: oid(1), status: 'dispute_open', amountTotal: 102.6, amountSeller: 98,
    shipping: 0, buyerFee: 0, insurance: 0, discount: 0, listingId: LISTING44,
    listingTitle: 'PR44 Camera', buyerUid: BUYER44, buyerName: 'Buyer 44',
    sellerUid: SELLER44, sellerName: 'Seller 44', trackingCarrier: null,
    trackingNumber: null, trackingUrl: null, deliveryMethod: 'ship',
    trackingRecordedAt: null, shippedAt: null, shipDeadlineAt: null,
    deliveredAt: null, releaseAt: null, createdAt: new Date().toISOString(),
    paymentId: 'pay-44-1',
  };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    fake.calls.push({ method, path: u.pathname, query: u.search, body });
    const okResp = (obj) => Promise.resolve({
      ok: true, status: 200, headers: { get: () => null },
      json: async () => obj, text: async () => JSON.stringify(obj),
    });
    const errResp = (status, obj) => Promise.resolve({
      ok: false, status, headers: { get: () => null },
      json: async () => obj, text: async () => JSON.stringify(obj),
    });
    if (u.pathname === '/api/orders' && method === 'POST' && body && body.action === 'order-fetch') {
      if (fake.fetchMode === 'fetch404') return errResp(404, { ok: false, error: 'order_not_found' });
      if (fake.fetchMode === 'boom') return errResp(500, { ok: false, error: 'boom' });
      return okResp({ ok: true, order: Object.assign({}, ORDER_ROW, { serverOrderId: body.orderId }) });
    }
    if (u.pathname === '/api/payments/release' && method === 'POST') {
      return okResp({ ok: true, payout: { txid: 'tx-44-1' } });
    }
    if (u.pathname === '/api/orders' && method === 'POST' && body && body.action === 'dispute-decide') {
      return okResp({ ok: true, alreadyRecorded: false, decision: body.decision });
    }
    if (u.pathname === '/api/orders' && method === 'GET' && u.searchParams.get('dispute')) {
      return okResp({
        ok: true,
        dispute: {
          id: did(1), serverOrderId: oid(1), listingTitle: 'PR44 Camera', totalPi: 102.6,
          status: 'open', reason: 'damaged item', description: 'Cracked screen',
          evidencePhotos: ['data:image/jpeg;base64,AAA', 'data:image/jpeg;base64,BBB'],
          evidenceVideo: 'data:video/mp4;base64,CCC', evidenceDiag: null,
          evidencePhotoCount: 2, evidenceHasVideo: true, evidenceHasDiag: false,
        },
      });
    }
    return okResp({ ok: true });
  }

  function boot() {
    const dom = new JSDOM(html, {
      url: 'https://jiro-site-eta.vercel.app/',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      beforeParse(window) {
        window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, }));
        window.Pi = {
          init: async () => ({}),
          authenticate: async () => ({ user: { username: 'motasemhamed', uid: ADMIN44 }, accessToken: 'token-admin' }),
          createPayment: () => { throw new Error('no Pi in test'); },
        };
        window.fetch = fakeFetch;
        window.Element.prototype.scrollIntoView = () => {};
      },
    });
    const w = dom.window;
    w.profile = { name: 'Admin', piUsername: 'motasemhamed', piUid: ADMIN44, role: 'admin', authMethod: 'pi', interests: [] };
    w.piAuth = { uid: ADMIN44, username: 'motasemhamed', sdk: true, savedAt: Date.now() };
    w.piAccessToken = 'token-admin';
    w.lang = 'en';
    return dom;
  }
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async (n) => { for (let i = 0; i < (n || 6); i++) await tick(10); };
  const toastText = (dom) => { const el = dom.window.document.getElementById('toast'); return el ? el.textContent : ''; };
  function openDispute() {
    return {
      id: 4401, serverDisputeId: did(1), serverOrderId: oid(1), orderId: null,
      listingTitle: 'PR44 Camera', totalPi: 102.6, reason: 'damaged item',
      evidenceNote: 'Cracked screen', evidencePhotos: [], evidenceVideo: null,
      evidenceDiag: null, status: 'open', infoRequest: '', decisionNote: '',
      openedAt: Date.now(), deadlineAt: Date.now() + 72 * 3600000, decidedAt: null,
    };
  }
  async function openAdminDisputes(dom, dispute) {
    const w = dom.window;
    w.disputes = [dispute];
    w.orders = [];
    w.adminTab = 'disputes';
    w.setView({ name: 'admin' });
    await flush();
  }

  await test('(a1) admin decide with NO local order fetches the order and decides on the server', async () => {
    const dom = boot();
    const w = dom.window;
    fake.calls = []; fake.fetchMode = 'ok';
    const d = openDispute();
    await openAdminDisputes(dom, d);
    const btn = dom.window.document.querySelector('[data-decide="buyer"][data-did="4401"]');
    assert(btn, 'decide-for-buyer button renders for the open dispute');
    btn.click();
    await flush(10);
    const fetchCall = fake.calls.filter((c) => c.body && c.body.action === 'order-fetch')[0];
    assert(fetchCall, 'order-fetch was called');
    eq(fetchCall.body.orderId, oid(1), 'order-fetch asked for the dispute server order id');
    const rel = fake.calls.filter((c) => c.path === '/api/payments/release')[0];
    assert(rel, 'release was called (money moved, no fake success)');
    eq(rel.body.kind, 'refund', 'release kind is refund');
    eq(rel.body.amount, 102.6, 'refund amount is the order total');
    eq(rel.body.origPaymentId, 'pay-44-1', 'release binds the fetched payment id');
    const dec = fake.calls.filter((c) => c.body && c.body.action === 'dispute-decide')[0];
    assert(dec, 'dispute-decide was called');
    eq(dec.body.decision, 'refund', 'decision is refund');
    eq(dec.body.refundPi, 102.6, 'recorded refund amount');
    eq(d.status, 'decided_buyer', 'dispute flips to decided_buyer only after the server calls');
    assert(w.orders.some((o) => o.serverOrderId === oid(1)), 'fetched order merged into local orders');
    dom.window.close();
  });

  await test('(a2) order-fetch fails: dispute stays open, no money moves, no decide call', async () => {
    const dom = boot();
    const w = dom.window;
    fake.calls = []; fake.fetchMode = 'fetch404';
    const d = openDispute();
    await openAdminDisputes(dom, d);
    const btn = dom.window.document.querySelector('[data-decide="buyer"][data-did="4401"]');
    assert(btn, 'decide button renders');
    btn.click();
    await flush(10);
    eq(d.status, 'open', 'dispute stays open after a failed fetch');
    assert(!fake.calls.some((c) => c.path === '/api/payments/release'), 'no release call');
    assert(!fake.calls.some((c) => c.body && c.body.action === 'dispute-decide'), 'no dispute-decide call');
    assert(toastText(dom).indexOf(w.t('xDisputePayoutFailed')) >= 0, 'failure toasts xDisputePayoutFailed, got: ' + toastText(dom));
    dom.window.close();
    fake.fetchMode = 'ok';
  });

  await test('(a3) insurance approve&pay with NO local order fetches the order and pays', async () => {
    const dom = boot();
    const w = dom.window;
    fake.calls = []; fake.fetchMode = 'ok';
    const claim = {
      id: 4401, orderId: 999001, serverOrderId: oid(1), listingTitle: 'PR44 Camera',
      buyerName: 'Buyer 44', type: 'loss', note: '', coverPi: 25, status: 'open', at: Date.now(),
    };
    w.insClaims = [claim];
    w.orders = [];
    w.adminTab = 'review';
    w.setView({ name: 'admin' });
    await flush();
    const btn = dom.window.document.querySelector('[data-ins-ok="4401"]');
    assert(btn, 'approve&pay button renders for the open claim');
    btn.click();
    await flush(10);
    const fetchCall = fake.calls.filter((c) => c.body && c.body.action === 'order-fetch')[0];
    assert(fetchCall, 'order-fetch was called for the claim');
    eq(fetchCall.body.orderId, oid(1), 'order-fetch asked for the claim server order id');
    const rel = fake.calls.filter((c) => c.path === '/api/payments/release')[0];
    assert(rel, 'insurance release was called');
    eq(rel.body.kind, 'insurance', 'release kind is insurance');
    eq(rel.body.amount, 25, 'insurance payout is the cover amount');
    eq(claim.status, 'paid', 'claim flips to paid only after the payout confirms');
    dom.window.close();
  });

  await test('(a4) settings screen renders the translated sync strings, no raw code', async () => {
    const dom = boot();
    const w = dom.window;
    w.setView({ name: 'settings' });
    await flush();
    const status = dom.window.document.querySelector('#syncSectionStatus');
    assert(status, 'sync status element exists');
    const head = status.previousElementSibling;
    assert(head && head.textContent === w.t('xSyncTitle'), 'sync title shows the translated text, got: ' + (head && head.textContent));
    const retryBtn = dom.window.document.querySelector('#syncRetryBtn');
    assert(retryBtn, 'sync retry button exists');
    eq(retryBtn.textContent, w.t('xSyncRetry'), 'retry button shows the translated text');
    // Source-level: the fixed lines call t("...") with plain quotes; the
    // broken lines had the call inside the quoted string (backslash-escaped).
    assert(html.indexOf('t("xSyncTitle")') >= 0, 'source calls t("xSyncTitle") with plain quotes');
    assert(html.indexOf('t(\\"xSyncTitle\\")') < 0, 'no backslash-escaped t(\\"xSyncTitle\\") remains');
    assert(html.indexOf('t(\\"xSyncRetry\\")') < 0, 'no backslash-escaped t(\\"xSyncRetry\\") remains');
    dom.window.close();
  });

  await test('(a5) serverDisputeToLocal carries serverOrderId + evidence metadata; detail fetch adopts evidence', async () => {
    const dom = boot();
    const w = dom.window;
    fake.calls = [];
    const row = {
      id: did(1), serverOrderId: oid(1), listingId: LISTING44, listingTitle: 'PR44 Camera',
      totalPi: 102.6, status: 'open', reason: 'damaged item', description: 'Cracked screen',
      openedByUid: BUYER44, deadlineAt: new Date(Date.now() + 72 * 3600000).toISOString(),
      createdAt: new Date().toISOString(), decision: null, decisionReleasePi: null,
      decisionRefundPi: null, decidedByUid: null, decidedAt: null,
      evidencePhotoCount: 2, evidenceHasVideo: true, evidenceHasDiag: false,
    };
    const local = w.serverDisputeToLocal(row);
    eq(local.serverOrderId, oid(1), 'local dispute carries the server order id');
    eq(local.evidencePhotoCount, 2, 'local dispute carries the photo count');
    eq(local.evidenceHasVideo, true, 'local dispute carries the video flag');
    // A pulled dispute with no local evidence triggers the detail fetch.
    w.disputes = [];
    w.orders = [];
    w.mergeServerDisputes([row]);
    assert(w.disputes.length === 1, 'pulled dispute is created locally');
    await flush(10);
    const det = fake.calls.filter((c) => c.path === '/api/orders' && c.query && c.query.indexOf('dispute=') >= 0)[0];
    assert(det, 'detail fetch was called for the evidence-less dispute');
    const d = w.disputes[0];
    eq(d.evidencePhotos.length, 2, 'detail evidence photos adopted');
    eq(d.evidenceVideo, 'data:video/mp4;base64,CCC', 'detail evidence video adopted');
    eq(d.evidenceFetched, true, 'detail marked fetched (no refetch loop)');
    dom.window.close();
  });
}

// ---------------------------------------------------------------------------
// Section B — API (Postgres)
// ---------------------------------------------------------------------------
async function runApiSection() {
  const TEST_URL = process.env.TEST_DATABASE_URL;
  if (!TEST_URL) {
    console.log('SKIP  API sections: TEST_DATABASE_URL is not set (see header).');
    skipped++;
    return;
  }
  if (TEST_URL.indexOf('neon.tech') === -1 && !process.env.TEST_ALLOW_NON_NEON) {
    console.log('SKIP  API sections: TEST_DATABASE_URL is not a Neon URL and TEST_ALLOW_NON_NEON is not set.');
    skipped++;
    return;
  }
  let pg;
  try { pg = require('pg'); }
  catch (e) {
    try { pg = require(path.join(__dirname, 'harness-deps', 'node_modules', 'pg')); }
    catch (e2) { console.log('SKIP  API sections: pg module not found (npm install pg).'); skipped++; return; }
  }
  const { Pool } = pg;
  const pool = new Pool({ connectionString: TEST_URL });
  process.env.DATABASE_URL = TEST_URL;
  process.env.PI_API_KEY = 'test-pi-key-pr44';
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));
  process.env.AI_API_KEY = 'AIza-test-dummy-key-for-harness-only';

  // PR54: the admin gate is uid-based now — allowlist the fixture admin uid
  // before the api files load (same pattern test_seed_order always used).
  process.env.ADMIN_PI_UIDS = ADMIN44;
  const realDb = require(path.join(SITE, 'api', 'payments', '_db.js'));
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
    sellerTotalSalesDb: async (sellerUid) => {
      const r = await pool.query('SELECT seller_total_sales($1, $2) AS total', [sellerUid, realDb.network()]);
      return Number((r.rows[0] && r.rows[0].total) || 0);
    },
  };
  const dbPath = require.resolve(path.join(SITE, 'api', 'payments', '_db.js'));
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
  const lib = require(path.join(SITE, 'api', 'payments', '_lib.js'));
  const ordersHandler = require(path.join(SITE, 'api', 'orders.js'));
  const origPiGetMe = lib.piGetMe;
  const TOKENS = {
    'token-buyer': { uid: BUYER44, username: 'buyer44' },
    'token-seller': { uid: SELLER44, username: 'seller44' },
    'token-admin': { uid: ADMIN44, username: 'motasemhamed' },
    'token-stranger': { uid: STRANGER44, username: 'stranger44' },
  };
  lib.piGetMe = async (token) => TOKENS[token] || null;

  let ipN = 0;
  function fakeReq(o) {
    ipN += 1;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.7.44.' + ipN }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  async function call(o) {
    const req = fakeReq(o);
    const res = fakeRes();
    await ordersHandler(req, res);
    return res;
  }
  const listDisputes = (token) => call({ method: 'GET', query: { disputes: '1' }, token });
  const disputeDetail = (token, id) => call({ method: 'GET', query: { dispute: id }, token });
  const orderFetch = (token, orderId) => call({ method: 'POST', body: { action: 'order-fetch', orderId }, token });

  const PHOTO_MARK = 'P44MARK';
  const VIDEO_MARK = 'V44MARK';
  const BIG_PHOTO = 'data:image/jpeg;base64,' + PHOTO_MARK + 'A'.repeat(50000);
  const BIG_VIDEO = 'data:video/mp4;base64,' + VIDEO_MARK + 'B'.repeat(100000);
  const BIG_DIAG = 'data:image/jpeg;base64,' + 'D44MARK' + 'C'.repeat(50000);

  async function seed() {
    await pool.query('DELETE FROM dispute_evidence WHERE dispute_id = $1', [did(1)]);
    await pool.query('DELETE FROM disputes WHERE id = $1', [did(1)]);
    await pool.query('DELETE FROM orders WHERE id = $1', [orow(1)]);
    await pool.query('DELETE FROM listing_media WHERE listing_id = $1', [LISTING44]);
    await pool.query('DELETE FROM listings WHERE id = $1', [LISTING44]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER44, SELLER44, ADMIN44, STRANGER44]]);
    await pool.query(
      'INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER44, 'buyer44', 'Buyer 44', false, SELLER44, 'seller44', 'Seller 44', true, ADMIN44, 'motasemhamed', 'Admin 44', true, STRANGER44, 'stranger44', 'Stranger 44', false]);
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        'INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [LISTING44, SELLER44, 'PR44 Camera', 'A used test camera', 'Small scratch', 'electronics', 'used', 'testnet']);
      await pool.query(
        'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING',
        [orow(1), oid(1), BUYER44, SELLER44, LISTING44, 'dispute_open', 'testnet', 'pay-44-1', 102.6, 98]);
      await pool.query(
        'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, deadline_at, ai_recommendation, ai_recommendation_release_pi, ai_reason, ai_summary, ai_compared_at, ai_model) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (id) DO NOTHING',
        [did(1), orow(1), BUYER44, 'damaged item', 'Arrived with a cracked screen', 'open',
         new Date(Date.now() + 72 * 3600000).toISOString(), 'release', 98,
         'The seller photos show no scratch; the buyer photos show one — but the item matches the description.',
         JSON.stringify({ text: 'AI: release to seller.' }), new Date().toISOString(), 'gemini-3.8-flash']);
      await pool.query(
        'INSERT INTO dispute_evidence (dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,$2,$3,$4), ($1,$5,$6,$4), ($1,$7,$8,$4), ($1,$9,$10,$4)',
        [did(1), 'photo', BIG_PHOTO, BUYER44, 'photo', BIG_PHOTO, 'video', BIG_VIDEO, 'device_care', BIG_DIAG]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function cleanAll() {
    await pool.query('DELETE FROM dispute_evidence WHERE dispute_id = $1', [did(1)]);
    await pool.query('DELETE FROM disputes WHERE id = $1', [did(1)]);
    await pool.query('DELETE FROM orders WHERE id = $1', [orow(1)]);
    await pool.query('DELETE FROM listing_media WHERE listing_id = $1', [LISTING44]);
    await pool.query('DELETE FROM listings WHERE id = $1', [LISTING44]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER44, SELLER44, ADMIN44, STRANGER44]]);
  }

  try {
    await seed();

    await test('(b1) order-fetch: admin gets the order; non-admin 403; unknown 404; bad UUID 400; no token 401', async () => {
      const r = await orderFetch('token-admin', oid(1));
      eq(r.statusCode, 200, 'admin fetch answers 200, got ' + r.statusCode + ' ' + JSON.stringify(r.body).slice(0, 200));
      eq(r.body.ok, true, 'admin fetch ok');
      eq(r.body.order.serverOrderId, oid(1), 'server order id');
      eq(r.body.order.amountTotal, 102.6, 'total amount');
      eq(r.body.order.amountSeller, 98, 'seller amount');
      eq(r.body.order.paymentId, 'pay-44-1', 'payment id');
      eq(r.body.order.buyerUid, BUYER44, 'buyer uid');
      eq(r.body.order.sellerUid, SELLER44, 'seller uid');
      const denied = await orderFetch('token-buyer', oid(1));
      eq(denied.statusCode, 403, 'buyer fetch is 403');
      eq(denied.body.error, 'not_admin', 'buyer error is not_admin');
      const missing = await orderFetch('token-admin', oid(99));
      eq(missing.statusCode, 404, 'unknown order is 404');
      eq(missing.body.error, 'order_not_found', 'unknown error is order_not_found');
      const bad = await orderFetch('token-admin', 'not-a-uuid');
      eq(bad.statusCode, 400, 'bad UUID is 400');
      eq(bad.body.error, 'bad_order_id', 'bad error is bad_order_id');
      const noTok = await call({ method: 'POST', body: { action: 'order-fetch', orderId: oid(1) } });
      eq(noTok.statusCode, 401, 'no token is 401');
    });

    await test('(b2) disputes list carries evidence metadata only — no base64 bytes', async () => {
      const r = await listDisputes('token-admin');
      eq(r.statusCode, 200, 'list answers 200, got ' + r.statusCode);
      const row = (r.body.disputes || []).filter((x) => x.id === did(1))[0];
      assert(row, 'dispute is in the list');
      eq(row.evidencePhotoCount, 2, 'photo count is 2');
      eq(row.evidenceHasVideo, true, 'video flag is true');
      eq(row.evidenceHasDiag, true, 'diag flag is true');
      const json = JSON.stringify(r.body);
      assert(json.indexOf(PHOTO_MARK) < 0, 'list carries no photo bytes');
      assert(json.indexOf(VIDEO_MARK) < 0, 'list carries no video bytes');
      assert(json.indexOf('D44MARK') < 0, 'list carries no diag bytes');
      assert(json.indexOf('data:video/mp4;base64,') < 0, 'list carries no video data URL at all');
    });

    await test('(b3) dispute detail returns the full evidence on demand; a stranger gets 404', async () => {
      const r = await disputeDetail('token-admin', did(1));
      eq(r.statusCode, 200, 'detail answers 200, got ' + r.statusCode + ' ' + JSON.stringify(r.body).slice(0, 200));
      const d = r.body.dispute;
      eq(d.evidencePhotos.length, 2, 'detail carries both photos');
      assert(d.evidencePhotos[0].indexOf(PHOTO_MARK) >= 0, 'detail photo bytes are the stored ones');
      assert(d.evidenceVideo && d.evidenceVideo.indexOf(VIDEO_MARK) >= 0, 'detail carries the video bytes');
      assert(d.evidenceDiag && d.evidenceDiag.indexOf('D44MARK') >= 0, 'detail carries the diag bytes');
      const party = await disputeDetail('token-buyer', did(1));
      eq(party.statusCode, 200, 'the buyer (a party) can read their own dispute detail');
      eq(party.body.dispute.evidencePhotos.length, 2, 'party detail carries the evidence too');
      const stranger = await disputeDetail('token-stranger', did(1));
      eq(stranger.statusCode, 404, 'a stranger gets 404');
      const bad = await disputeDetail('token-admin', 'not-a-uuid');
      eq(bad.statusCode, 400, 'bad UUID is 400');
    });

    await test('(b4) AI recommendation is admin-only in the list AND the detail', async () => {
      const adminList = await listDisputes('token-admin');
      const aRow = (adminList.body.disputes || []).filter((x) => x.id === did(1))[0];
      assert(aRow, 'admin sees the dispute in the list');
      eq(aRow.aiRecommendation, 'release', 'admin list carries the recommendation');
      assert(aRow.aiReason && aRow.aiReason.length > 0, 'admin list carries the reason');
      assert(aRow.aiSummary && aRow.aiSummary.text === 'AI: release to seller.', 'admin list carries the summary object');
      eq(aRow.aiRecommendationReleasePi, 98, 'admin list carries the release amount');
      const buyerList = await listDisputes('token-buyer');
      const bRow = (buyerList.body.disputes || []).filter((x) => x.id === did(1))[0];
      assert(bRow, 'buyer sees their own dispute in the list');
      assert(!('aiRecommendation' in bRow), 'buyer list has NO aiRecommendation key');
      assert(!('aiReason' in bRow), 'buyer list has NO aiReason key');
      assert(!('aiSummary' in bRow), 'buyer list has NO aiSummary key');
      assert(!('aiRecommendationReleasePi' in bRow), 'buyer list has NO aiRecommendationReleasePi key');
      assert(!('aiRecommendationRefundPi' in bRow), 'buyer list has NO aiRecommendationRefundPi key');
      const buyerDetail = await disputeDetail('token-buyer', did(1));
      assert(!('aiRecommendation' in buyerDetail.body.dispute), 'buyer detail has NO aiRecommendation key');
      assert(!('aiReason' in buyerDetail.body.dispute), 'buyer detail has NO aiReason key');
      const adminDetail = await disputeDetail('token-admin', did(1));
      eq(adminDetail.body.dispute.aiRecommendation, 'release', 'admin detail carries the recommendation');
    });
  } catch (e) {
    console.log('API SECTION ERROR: ' + String((e && e.message) || e));
    failed++;
    failures.push('api-section: ' + String((e && e.message) || e));
  } finally {
    lib.piGetMe = origPiGetMe;
    try { await cleanAll(); } catch (e) { console.log('CLEANUP WARNING: ' + String((e && e.message) || e)); }
    try { await pool.end(); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
(async () => {
  await runFrontendSection();
  await runApiSection();
  console.log('\nPR #44 critical cluster: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped.');
  if (failures.length) console.log('Failures:\n- ' + failures.join('\n- '));
  process.exit(failed ? 1 : 0);
})();
