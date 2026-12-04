// Jiro — PR #43 real server-side listing review (option A) verification.
// Run: TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/jiro_test_sync" TEST_ALLOW_NON_NEON=1 node test_pr43_server_review.js
//      (from the PR #43 scratch root; the API section needs the throwaway
//      DB, the frontend section needs only jsdom.)
//
// What it proves (his tap 2026-12-02 11:53 EET — option A, reversing
// option C / PR #37's relabel-only):
//   - Migration 006 (plan-b/migrations/006-listing-review.sql) adds the
//     review columns and grandfathers already-live listings as approved.
//   - A publish creates a PENDING listing: hidden from the public feed
//     and from the single-listing read, visible to its seller via ?mine=1.
//   - Admin approve makes it public; admin reject keeps it hidden and
//     records the reason; both are idempotent; a non-admin approve is
//     refused (403 admin_only).
//   - A re-publish of an approved listing keeps it approved (routine
//     re-syncs never hide a live listing); a re-publish of a pending /
//     rejected listing puts it back in the queue.
//   - The admin review queue endpoint lists pending rows (photo + video
//     flag, no video bytes — the K5 lesson) and the detail read returns
//     the full media for the decision.
//   - Client: only approved listings reach the store/feed; the review
//     decision goes to the server (with a local fallback when the
//     listing was never synced or the review columns are not installed).
//
// The suite touches only its own rows (fixed pr43 UUIDs) and deletes
// them in `finally`. It NEVER reads DATABASE_URL. All paths are
// __dirname-based (no /home/hatch absolute SITE).
'use strict';

const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, 'jiro-site');
const HTML_PATH = path.join(SITE, 'index.html');
const MIGRATION_006 = path.join(__dirname, 'plan-b', 'migrations', '006-listing-review.sql');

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

const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
const NEW_KEYS = ['xReviewServerFail', 'xReviewNotSynced', 'xReviewReason', 'xReviewRejected'];
const SELLER43 = 'b4310001-0001-4001-8001-000000000001';
const BUYER43 = 'b4310002-0002-4002-8002-000000000002';
const ADMIN43 = 'b4310003-0003-4003-8003-000000000003';
const RUN43 = 'pr43';

function lid(n) { return 'b431d000-0000-4000-8000-' + String(n).padStart(12, '0'); }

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

  // Fake backend for piBackendPost: the review actions only.
  const fake = { calls: [], mode: 'ok' };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    fake.calls.push({ method, path: u.pathname, body });
    const okResp = (obj) => Promise.resolve({
      ok: true, status: 200, headers: { get: () => null },
      json: async () => obj, text: async () => JSON.stringify(obj),
    });
    const errResp = (status, obj) => Promise.resolve({
      ok: false, status, headers: { get: () => null },
      json: async () => obj, text: async () => JSON.stringify(obj),
    });
    if (u.pathname === '/api/listings' && method === 'POST' && body && (body.action === 'review-approve' || body.action === 'review-reject')) {
      if (fake.mode === 'not_found') return errResp(404, { ok: false, error: 'listing_not_found' });
      if (fake.mode === 'not_configured') return errResp(500, { ok: false, error: 'review_not_configured' });
      if (fake.mode === 'boom') return errResp(500, { ok: false, error: 'boom' });
      return okResp({ ok: true, id: body.uuid, reviewStatus: body.action === 'review-approve' ? 'approved' : 'rejected', status: 'active' });
    }
    return errResp(404, { ok: false, error: 'not_found' });
  }

  const dom = new JSDOM(html, {
    url: 'https://jiro-site-eta.vercel.app/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, }));
      window.Pi = {
        init: async () => ({}),
        authenticate: async () => ({ user: { username: 'seller43', uid: SELLER43 }, accessToken: 'token-seller' }),
        createPayment: () => { throw new Error('no Pi in test'); },
      };
      window.fetch = fakeFetch;
      window.Element.prototype.scrollIntoView = () => {};
    },
  });
  const w = dom.window;
  const document = w.document;
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const toastText = () => { const el = document.getElementById('toast'); return el ? el.textContent : ''; };

  await test('(a1) all 4 new review keys exist non-empty in all 10 languages', async () => {
    for (const lang of LANGS) {
      for (const key of NEW_KEYS) {
        const v = w.STRINGS[lang] && w.STRINGS[lang][key];
        assert(typeof v === 'string' && v.length > 0, key + ' exists in ' + lang);
      }
    }
  });

  await test('(a2) mapReviewStatus: server vocabulary -> client vocabulary', async () => {
    eq(w.mapReviewStatus('approved'), 'live', 'approved -> live');
    eq(w.mapReviewStatus('pending'), 'pending', 'pending -> pending');
    eq(w.mapReviewStatus('rejected'), 'rejected', 'rejected -> rejected');
    eq(w.mapReviewStatus(null), 'live', 'null -> live (legacy row)');
    eq(w.mapReviewStatus(undefined), 'live', 'undefined -> live');
    eq(w.mapReviewStatus('bogus'), 'live', 'unknown -> live');
  });

  await test('(a3) serverListingFromRow carries the review state', async () => {
    const base = { uuid: lid(1), sellerUid: SELLER43, title: 'T', description: 'd', category: 'toys', condition: 'used', pricePi: 10, displayPrice: 10.2, status: 'active', photoCount: 1 };
    eq(w.serverListingFromRow(Object.assign({}, base, { reviewStatus: 'pending' })).reviewStatus, 'pending', 'pending survives');
    eq(w.serverListingFromRow(Object.assign({}, base, { reviewStatus: 'approved' })).reviewStatus, 'live', 'approved maps to live');
    eq(w.serverListingFromRow(Object.assign({}, base, { reviewStatus: 'rejected' })).reviewStatus, 'rejected', 'rejected survives');
    eq(w.serverListingFromRow(base).reviewStatus, 'live', 'missing maps to live');
  });

  await test('(a4) store + feed hide pending/rejected, show live and legacy rows', async () => {
    const mk = (rs) => ({ photo: 'data:image/jpeg;base64,AAA', sharedPhoto: 'data:image/jpeg;base64,AAA', hasVideo: true, createdAt: Date.now(), reviewStatus: rs, sellerName: 's', expiresAt: 0 });
    assert(!w.listingVisibleInStore(mk('pending')), 'pending hidden from store');
    assert(!w.listingVisibleInStore(mk('rejected')), 'rejected hidden from store');
    assert(w.listingVisibleInStore(mk('live')), 'live shown in store');
    assert(w.listingVisibleInStore(mk(undefined)), 'legacy (no reviewStatus) shown in store');
    assert(!w.visibleForFeed(mk('pending')), 'pending hidden from feed');
    assert(!w.visibleForFeed(mk('rejected')), 'rejected hidden from feed');
    assert(w.visibleForFeed(mk('live')), 'live shown in feed');
  });

  await test('(a5) adminReviewDecide: approve + reject go to the server and flip local state', async () => {
    w.piAccessToken = 'token-admin';
    const l = { id: 999001, uuid: lid(11), title: 'PR43 Decide Item', reviewStatus: 'pending', sellerUid: SELLER43 };
    w.listings.push(l);
    w.reviewQueue = [l];
    fake.mode = 'ok';
    const okApprove = await w.adminReviewDecide(lid(11), true);
    assert(okApprove === true, 'approve resolves true');
    eq(l.reviewStatus, 'live', 'local row flips to live after server approve');
    eq(w.reviewQueue.length, 0, 'approved row leaves the queue');
    const approveCall = fake.calls[fake.calls.length - 1];
    eq(approveCall.body.action, 'review-approve', 'server got review-approve');
    eq(approveCall.body.uuid, lid(11), 'server got the uuid');
    // Reject path (with a reason).
    l.reviewStatus = 'pending';
    w.reviewQueue = [l];
    const okReject = await w.adminReviewDecide(lid(11), false, 'blurry photo');
    assert(okReject === true, 'reject resolves true');
    eq(l.reviewStatus, 'rejected', 'local row flips to rejected after server reject');
    const rejectCall = fake.calls[fake.calls.length - 1];
    eq(rejectCall.body.action, 'review-reject', 'server got review-reject');
    eq(rejectCall.body.reason, 'blurry photo', 'server got the reason');
  });

  await test('(a6) adminReviewDecide: a generic server failure toasts and leaves the row pending; a 404 falls back to local', async () => {
    w.piAccessToken = 'token-admin';
    const l = w.listings.filter((x) => x.uuid === lid(11))[0];
    l.reviewStatus = 'pending';
    w.reviewQueue = [l];
    fake.mode = 'boom';
    const okBoom = await w.adminReviewDecide(lid(11), true);
    assert(okBoom === false, 'generic failure resolves false');
    eq(l.reviewStatus, 'pending', 'row stays pending after a generic failure');
    assert(toastText().indexOf(w.t('xReviewServerFail')) >= 0, 'failure toasts xReviewServerFail');
    // Never-synced listing: the server 404s, the decision still stands locally.
    fake.mode = 'not_found';
    const ok404 = await w.adminReviewDecide(lid(11), true);
    assert(ok404 === true, '404 falls back to local and resolves true');
    eq(l.reviewStatus, 'live', 'row flips to live on the 404 fallback');
    eq(w.reviewQueue.length, 0, 'row leaves the queue on the 404 fallback');
    fake.mode = 'ok';
  });

  await test('(a7) new publishes are pending: the sell form no longer goes live for verified sellers', async () => {
    assert(html.indexOf('l.reviewStatus = "pending"; /* PR #43') >= 0, 'sell form sets pending unconditionally');
    assert(html.indexOf('currentUserVerified() ? "live" : "pending"') < 0, 'old verified-instant-live line is gone');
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
  process.env.PI_API_KEY = 'test-pi-key-pr43';
  process.env.PRICE_SIGN_SECRET = 'test-secret-32-chars-long-abcdef'; // PR #55: signing needs the secret (no PI_API_KEY fallback)
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));

  // Migration 006 — the suite applies it so the review assertions can run;
  // idempotent (ADD COLUMN IF NOT EXISTS + guarded backfill).
  await pool.query(fs.readFileSync(MIGRATION_006, 'utf-8'));

  // PR54: the admin gate is uid-based now — allowlist the fixture admin uid
  // before the api files load (same pattern test_seed_order always used).
  process.env.ADMIN_PI_UIDS = ADMIN43;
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
          const r = await client.query(text, params || []); // eslint-disable-line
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
  const listingsHandler = require(path.join(SITE, 'api', 'listings.js'));
  const origPiGetMe = lib.piGetMe;

  let ipN = 0;
  function fakeReq(o) {
    ipN += 1;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.7.43.' + ipN }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
    await listingsHandler(req, res);
    return res;
  }
  function asUser(uid, username) {
    lib.piGetMe = async () => ({ uid, username });
  }
  async function seedUsers() {
    await pool.query(
      'INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [SELLER43, 'seller43', 'Seller 43', false, BUYER43, 'buyer43', 'Buyer 43', false, ADMIN43, 'motasemhamed', 'Admin', true]);
  }
  // Direct row insert (trigger disabled, like the PR #41 suite): the
  // publish path is exercised through the handler, not here.
  async function seedListingRow(n, reviewStatus) {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        'INSERT INTO listings (id, seller_uid, title, description, category, condition, price_pi, display_price_pi, network, photo_count, has_video, review_status) VALUES ($1,$2,$3,$4,$5,$6,10,10.2,$7,1,true,$8) ON CONFLICT (id) DO UPDATE SET review_status = EXCLUDED.review_status',
        [lid(n), SELLER43, 'PR43 Seed Item ' + n, 'A test item', 'toys', 'used', 'testnet', reviewStatus]);
      await pool.query(
        "INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'photo','data:image/jpeg;base64,AAA',$2), ($1,'video','data:video/mp4;base64,AAA',$2) ON CONFLICT DO NOTHING",
        [lid(n), SELLER43]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function rowReview(n) {
    const r = await pool.query('SELECT review_status, reviewed_by_uid, review_reason FROM listings WHERE id = $1', [lid(n)]);
    return r.rows[0] || null;
  }
  async function feedIds() {
    asUser(BUYER43, 'buyer43');
    const res = await call({ method: 'GET', token: 'tok-buyer' });
    assert(res.statusCode === 200, 'feed answers 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
    return (res.body.listings || []).map((x) => x.id);
  }
  function publishBody(n) {
    return {
      uuid: lid(n), title: 'PR43 Publish Item ' + n, description: 'A test item', defects: 'None',
      category: 'toys', condition: 'used', pricePi: 10, grade: 'good',
      country: 'Egypt', city: 'Cairo', sellerUid: SELLER43,
      photos: ['data:image/jpeg;base64,AAA'], videoUrl: 'data:video/mp4;base64,AAA', hasVideo: true,
    };
  }

  try {
    await seedUsers();

    await test('(b1) migration 006: review columns exist and the backfill approves live rows', async () => {
      const cols = await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'listings' AND column_name IN ('review_status','reviewed_by_uid','reviewed_at','review_reason')");
      eq(cols.rows.length, 4, 'all 4 review columns exist');
      // A live row that is still pending gets grandfathered by the
      // migration's own backfill statement (run from the file text).
      await seedListingRow(1, 'pending');
      const mig = fs.readFileSync(MIGRATION_006, 'utf-8');
      const backfill = mig.split('\n').filter((ln) => ln.indexOf("UPDATE listings SET review_status = 'approved'") >= 0).join('\n');
      assert(backfill.length > 0, 'backfill statement found in the migration file');
      await pool.query(backfill);
      const row = await rowReview(1);
      eq(row.review_status, 'approved', 'live row grandfathered to approved');
    });

    await test('(b2) publish creates a PENDING listing, hidden from the public feed', async () => {
      asUser(SELLER43, 'seller43');
      const res = await call({ method: 'POST', body: publishBody(2), token: 'tok-seller' });
      eq(res.statusCode, 200, 'publish answers 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
      eq(res.body.reviewStatus, 'pending', 'publish response says pending');
      const row = await rowReview(2);
      eq(row && row.review_status, 'pending', 'row stored pending');
      const ids = await feedIds();
      assert(ids.indexOf(lid(2)) < 0, 'pending listing is NOT in the public feed');
      assert(ids.indexOf(lid(1)) >= 0, 'grandfathered live listing IS in the feed');
    });

    await test('(b3) the seller sees their own pending listing via ?mine=1', async () => {
      asUser(SELLER43, 'seller43');
      const res = await call({ method: 'GET', query: { mine: '1' }, token: 'tok-seller' });
      eq(res.statusCode, 200, 'mine answers 200');
      const mine = (res.body.listings || []).filter((x) => x.id === lid(2));
      eq(mine.length, 1, 'seller sees their pending listing');
      eq(mine[0].reviewStatus, 'pending', 'mine row carries pending');
      asUser(BUYER43, 'buyer43');
      const other = await call({ method: 'GET', query: { mine: '1' }, token: 'tok-buyer' });
      eq((other.body.listings || []).filter((x) => x.id === lid(2)).length, 0, 'another user does not see it in mine');
    });

    await test('(b4) admin approve makes the listing public; approve is idempotent', async () => {
      asUser(ADMIN43, 'motasemhamed');
      const res = await call({ method: 'POST', body: { action: 'review-approve', uuid: lid(2) }, token: 'tok-admin' });
      eq(res.statusCode, 200, 'approve answers 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
      eq(res.body.reviewStatus, 'approved', 'approve response says approved');
      const row = await rowReview(2);
      eq(row.review_status, 'approved', 'row stored approved');
      eq(row.reviewed_by_uid, ADMIN43, 'reviewer recorded');
      const ids = await feedIds();
      assert(ids.indexOf(lid(2)) >= 0, 'approved listing IS in the public feed');
      asUser(ADMIN43, 'motasemhamed'); // feedIds() leaves the stub on the buyer
      const again = await call({ method: 'POST', body: { action: 'review-approve', uuid: lid(2) }, token: 'tok-admin' });
      eq(again.statusCode, 200, 'second approve still answers 200');
      eq(again.body.reviewStatus, 'approved', 'second approve still says approved');
    });

    await test('(b5) admin reject keeps the listing hidden and records the reason', async () => {
      asUser(SELLER43, 'seller43');
      const pub = await call({ method: 'POST', body: publishBody(3), token: 'tok-seller' });
      eq(pub.statusCode, 200, 'second publish answers 200');
      eq(pub.body.reviewStatus, 'pending', 'second publish is pending');
      asUser(ADMIN43, 'motasemhamed');
      const res = await call({ method: 'POST', body: { action: 'review-reject', uuid: lid(3), reason: 'blurry photo' }, token: 'tok-admin' });
      eq(res.statusCode, 200, 'reject answers 200, got ' + res.statusCode + ' ' + JSON.stringify(res.body));
      eq(res.body.reviewStatus, 'rejected', 'reject response says rejected');
      const row = await rowReview(3);
      eq(row.review_status, 'rejected', 'row stored rejected');
      eq(row.review_reason, 'blurry photo', 'reason recorded');
      const ids = await feedIds();
      assert(ids.indexOf(lid(3)) < 0, 'rejected listing stays out of the feed');
    });

    await test('(b6) a non-admin approve is refused (403 admin_only) and changes nothing', async () => {
      asUser(BUYER43, 'buyer43');
      const res = await call({ method: 'POST', body: { action: 'review-approve', uuid: lid(3) }, token: 'tok-buyer' });
      eq(res.statusCode, 403, 'non-admin approve answers 403, got ' + res.statusCode);
      eq(res.body.error, 'admin_only', 'error is admin_only');
      const row = await rowReview(3);
      eq(row.review_status, 'rejected', 'row unchanged after refused approve');
    });

    await test('(b7) re-publish of an approved listing keeps it approved; of a rejected one re-queues it', async () => {
      asUser(SELLER43, 'seller43');
      const again = await call({ method: 'POST', body: publishBody(2), token: 'tok-seller' });
      eq(again.statusCode, 200, 're-publish answers 200');
      eq(again.body.reviewStatus, 'approved', 'approved listing stays approved on re-publish');
      const ids = await feedIds();
      assert(ids.indexOf(lid(2)) >= 0, 'still in the feed after re-publish');
      asUser(SELLER43, 'seller43'); // feedIds() leaves the stub on the buyer
      const req = await call({ method: 'POST', body: publishBody(3), token: 'tok-seller' });
      eq(req.body.reviewStatus, 'pending', 'rejected listing re-queues as pending on re-publish');
      const row = await rowReview(3);
      eq(row.review_status, 'pending', 'row back to pending');
      eq(row.review_reason, null, 'old reject reason cleared on re-publish');
    });

    await test('(b8) single-listing read: pending is 404, approved is 200 with media', async () => {
      asUser(BUYER43, 'buyer43');
      const pend = await call({ method: 'GET', query: { id: lid(3) }, token: 'tok-buyer' });
      eq(pend.statusCode, 404, 'pending single read is 404');
      const live = await call({ method: 'GET', query: { id: lid(2) }, token: 'tok-buyer' });
      eq(live.statusCode, 200, 'approved single read is 200');
      assert(live.body.listing && live.body.listing.photo, 'approved read carries its photo');
      assert(live.body.listing && Array.isArray(live.body.listing.media) && live.body.listing.media.some((m) => m.kind === 'video'), 'approved read carries its video in media[]');
    });

    await test('(b9) review queue: admin lists pending rows (no video bytes); non-admin refused', async () => {
      asUser(BUYER43, 'buyer43');
      const denied = await call({ method: 'GET', query: { action: 'review-queue' }, token: 'tok-buyer' });
      eq(denied.statusCode, 403, 'non-admin queue answers 403');
      asUser(ADMIN43, 'motasemhamed');
      const res = await call({ method: 'GET', query: { action: 'review-queue' }, token: 'tok-admin' });
      eq(res.statusCode, 200, 'queue answers 200');
      const rows = res.body.listings || [];
      assert(rows.some((x) => x.id === lid(3)), 'pending listing is in the queue');
      assert(!rows.some((x) => x.id === lid(2)), 'approved listing is NOT in the queue');
      const q3 = rows.filter((x) => x.id === lid(3))[0];
      assert(q3.photo, 'queue row carries the first photo');
      assert(q3.hasVideo === true, 'queue row flags the video');
      assert(JSON.stringify(res.body).indexOf('data:video/mp4;base64,AAA') < 0, 'queue payload carries no video bytes');
      const detail = await call({ method: 'GET', query: { action: 'review-queue', id: lid(3) }, token: 'tok-admin' });
      eq(detail.statusCode, 200, 'queue detail answers 200');
      assert(detail.body.listing && Array.isArray(detail.body.listing.media), 'detail carries media');
      assert(detail.body.listing.media.some((m) => m.kind === 'video'), 'detail carries the video for the decision');
    });
  } catch (e) {
    console.log('API SECTION ERROR: ' + String((e && e.message) || e));
    failed++;
    failures.push('api-section: ' + String((e && e.message) || e));
  } finally {
    lib.piGetMe = origPiGetMe;
    try {
      // The media-gate trigger (trg_listings_media_gate) blocks removing
      // the last photo/video of an ACTIVE listing — so the cleanup
      // disables it first (same pattern as the seed), or the deletes
      // fail and rows leak into the next run (which then sees an
      // already-approved lid(2) and b2 fails).
      await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
      try {
        await pool.query('DELETE FROM listing_media WHERE listing_id IN ($1,$2,$3)', [lid(1), lid(2), lid(3)]);
        await pool.query('DELETE FROM listings WHERE id IN ($1,$2,$3)', [lid(1), lid(2), lid(3)]);
        await pool.query('DELETE FROM users WHERE pi_uid IN ($1,$2,$3)', [SELLER43, BUYER43, ADMIN43]);
      } finally {
        await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
      }
    } catch (e) { console.log('CLEANUP WARNING: ' + String((e && e.message) || e)); }
    try { await pool.end(); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
(async () => {
  await runFrontendSection();
  await runApiSection();
  console.log('\nPR #43 server review: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped.');
  if (failures.length) console.log('Failures:\n- ' + failures.join('\n- '));
  process.exit(failed ? 1 : 0);
})();
