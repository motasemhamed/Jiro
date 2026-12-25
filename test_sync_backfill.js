// Jiro — Sync backfill (PR #34) verification harness.
// Run (from workspace/your_files/jiro-payment-deploy):
//   TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/jiro_test_sync" TEST_ALLOW_NON_NEON=1 node test_sync_backfill.js
// The API section needs the test DB (schema + AI migration + 001/002/003
// + 004-sync-center applied); the frontend section needs jsdom and runs
// against an in-memory fake server. Nothing is pushed anywhere.
//
// What it proves:
//  A. API (real handlers + real Postgres) — the server side the backfill
//     relies on:
//     - the exact live symptom: before publish, GET /api/listings is [];
//       after POST /api/listings the feed serves the row
//     - re-publishing the same uuid is an idempotent upsert (the feed
//       still holds exactly one row with that uuid)
//     - POST without a video -> 409 missing_listing_media (the server
//       gate — why the backfill must never enqueue a media-failing
//       listing)
//  B. Frontend (real index.html booted in jsdom, fetch mocked) — the
//     backfill itself, at sign-in, with NO button press:
//     - (a) a pre-PR #33 local listing missing from the server gets
//       enqueued at sign-in and flushed automatically; the server row
//       appears; a second sign-in does NOT re-enqueue it
//     - (b) a listing already on the server is NOT re-enqueued (no
//       POST to /api/listings at all; the pull marks it _synced)
//     - (c) a listing without a video is NOT enqueued
//     - (d) dead token -> the backfilled job stays queued with the
//       needs-sign-in status; a fresh sign-in flushes it; a second
//       backfill while it is queued coalesces to exactly one job
//     - (e) demo, removed, sold, another seller's, no-seller-uid and
//       sunset listings are all excluded — nothing enqueued
//
// Fidelity note: same as test_uploads.js / test_sync_center.js — the Neon
// serverless driver cannot talk to a local Postgres, so the API section
// swaps ONLY the driver: the real handlers run against a pg-backed fake
// of api/payments/_db.js with the identical query/queryOne/withTx shapes
// and the identical SQL, and lib.piGetMe is stubbed per test token.
'use strict';

const fs = require('fs');
const SITE = __dirname + '/jiro-site'; // 2026-12-25: was a hardcoded stale deploy path — test the code this suite ships with
const HTML_PATH = SITE + '/index.html';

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
const BUYER = '12121212-1212-4121-8121-121212121212';
const SELLER = '23232323-2323-4232-8232-232323232323';
const STRANGER = '34343434-3434-4343-8343-343434343434';
const BOARD_UUID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // the LED Drawing Board
const NOVIDEO_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TOKENS = {
  'token-buyer': { uid: BUYER, username: 'buyer1' },
  'token-seller': { uid: SELLER, username: 'seller1' },
  'token-stranger': { uid: STRANGER, username: 'stranger1' },
};
const PHOTO = 'data:image/jpeg;base64,AAA';
const VIDEO = 'data:video/mp4;base64,AAA';

// ---------------------------------------------------------------------------
// Section A — API (real handlers + real Postgres)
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
  const lib = require(SITE + '/api/payments/_lib.js');
  lib.piGetMe = async (token) => TOKENS[token] || null;
  const listings = require(SITE + '/api/listings.js');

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
  const publish = (token, uuid, photos, videoUrl) => call(listings, {
    method: 'POST', token,
    body: { uuid, title: 'LED Drawing Board', description: 'Light up your art!', category: 'toys', condition: 'new', pricePi: 100, defects: 'New item', grade: 'excellent', hasVideo: !!videoUrl, status: 'active', sellerUid: SELLER, photos: photos || [], videoUrl: videoUrl || null },
  });
  const feed = () => call(listings, { method: 'GET', query: {} });

  async function seed() {
    await pool.query(
      'INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [SELLER, 'seller1', 'Seller One', true]);
  }
  async function cleanup() {
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query('DELETE FROM listing_media WHERE listing_id IN ($1,$2)', [BOARD_UUID, NOVIDEO_UUID]);
      await pool.query('DELETE FROM listings WHERE id IN ($1,$2)', [BOARD_UUID, NOVIDEO_UUID]);
      await pool.query('DELETE FROM users WHERE pi_uid = $1', [SELLER]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  try {
    await seed();

    await test('API: the live symptom — feed is [] before publish, serves the row after POST /api/listings', async () => {
      const f0 = await feed();
      assert(!(f0.body.listings || []).some((l) => l.id === BOARD_UUID), 'board is not in the feed before publish');
      const r = await publish('token-seller', BOARD_UUID, [PHOTO], VIDEO);
      eq(r.statusCode, 200, 'publish status');
      eq(r.body.ok, true, 'publish ok');
      const f1 = await feed();
      const row = (f1.body.listings || []).find((l) => l.id === BOARD_UUID);
      assert(row, 'board is in the feed after publish');
      eq(row.title, 'LED Drawing Board', 'feed row title');
      eq(row.status, 'active', 'feed row status');
    });

    await test('API: re-publishing the same uuid is an idempotent upsert — still exactly one feed row', async () => {
      const r = await publish('token-seller', BOARD_UUID, [PHOTO], VIDEO);
      eq(r.statusCode, 200, 're-publish status');
      const f = await feed();
      eq((f.body.listings || []).filter((l) => l.id === BOARD_UUID).length, 1, 'exactly one feed row for the uuid');
    });

    await test('API: POST without a video -> 409 missing_listing_media (the gate the backfill must respect)', async () => {
      const r = await publish('token-seller', NOVIDEO_UUID, [PHOTO], null);
      eq(r.statusCode, 409, 'status');
      eq(r.body.error, 'missing_listing_media', 'error code');
      const f = await feed();
      assert(!(f.body.listings || []).some((l) => l.id === NOVIDEO_UUID), 'video-less listing never reached the feed');
    });
  } finally {
    try { await cleanup(); } catch (e) { console.log('cleanup warning: ' + e.message); }
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// Section B — Frontend (real index.html in jsdom, fetch mocked)
// ---------------------------------------------------------------------------
async function runFrontendSection() {
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(__dirname + '/harness-deps/node_modules/jsdom').JSDOM; }
    catch (e2) {
      try { JSDOM = require('/tmp/harness/node_modules/jsdom').JSDOM; }
      catch (e3) { console.log('SKIP  frontend: jsdom not found.'); skipped++; return; }
    }
  }
  const html = fs.readFileSync(HTML_PATH, 'utf-8');
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 8; i++) await tick(20); };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // --- in-memory fake server (one "backend" per test) ----------------------
  function makeServer() {
    const s = {
      listings: new Map(), // uuid -> posted body + status
      state: {},           // uid -> { 'collection:key': {collection, key, payload, updatedAt} }
      down: false,
      rejectToken: null,   // when set, calls with this Bearer token get 401 invalid_access_token
      calls: [],
    };
    s.stateFor = function (uid) { if (!s.state[uid]) s.state[uid] = {}; return s.state[uid]; };
    s.pushItems = function (uid, items) {
      const store = s.stateFor(uid);
      const applied = [], skipped = [];
      for (const it of items) {
        const k = it.collection + ':' + it.key;
        const prev = store[k];
        if (prev && !(it.updatedAt > prev.updatedAt)) { skipped.push({ collection: it.collection, key: it.key, reason: 'stale' }); continue; }
        store[k] = { collection: it.collection, key: it.key, payload: it.payload, updatedAt: it.updatedAt };
        applied.push({ collection: it.collection, key: it.key });
      }
      return { applied, skipped };
    };
    s.pull = function (uid, since) {
      const store = s.stateFor(uid);
      return Object.values(store).filter((r) => r.updatedAt > (since || 0)).sort((a, b) => a.updatedAt - b.updatedAt);
    };
    s.feedRows = function () {
      return [...s.listings.values()].filter((l) => l.status === 'active').map((l) => ({
        uuid: l.uuid, title: l.title, description: l.description, category: l.category,
        condition: l.condition, pricePi: l.pricePi, displayPricePi: Math.round(l.pricePi * 1.02 * 100) / 100,
        status: 'active', sellerUid: l.sellerUid || SELLER, sellerName: 'Seller One',
        hasVideo: !!l.videoUrl, photoCount: (l.photos || []).length, photo: (l.photos && l.photos[0]) || null, createdAt: new Date().toISOString(),
      }));
    };
    return s;
  }
  const TOKEN_UID = { 'token-seller': SELLER, 'token-seller-fresh': SELLER, 'token-buyer': BUYER, 'token-dead': SELLER };

  function makeFetch(server) {
    return function fakeFetch(url, opts) {
      const u = new URL(String(url), 'http://localhost');
      const method = (opts && opts.method) || 'GET';
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      const auth = (opts && opts.headers && (opts.headers.Authorization || opts.headers.authorization)) || '';
      const token = auth.replace(/^Bearer /, '');
      server.calls.push({ method, path: u.pathname + u.search, body });
      const okResp = (obj) => Promise.resolve({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
      const errResp = (status, code) => Promise.resolve({ ok: false, status, json: async () => ({ ok: false, error: code }), text: async () => JSON.stringify({ ok: false, error: code }) });
      if (server.down) return errResp(500, 'server_down');
      if (server.rejectToken && token === server.rejectToken) return errResp(401, 'invalid_access_token');
      const uid = TOKEN_UID[token] || null;
      if (u.pathname === '/api/listings' && method === 'GET') return okResp({ ok: true, listings: server.feedRows() });
      if (u.pathname === '/api/listings' && method === 'POST') {
        if (body && body.remove === true) {
          const l = server.listings.get(body.uuid);
          if (!l) return errResp(404, 'listing_not_found');
          l.status = 'removed';
          return okResp({ ok: true });
        }
        server.listings.set(body.uuid, Object.assign({}, body, { status: 'active', sellerUid: uid }));
        return okResp({ ok: true, displayPricePi: Math.round(body.pricePi * 1.02 * 100) / 100, status: 'active' });
      }
      if (u.pathname === '/api/orders' && method === 'GET') return okResp({ ok: true, orders: [] });
      if (u.pathname === '/api/orders' && method === 'POST') {
        if (body && body.action === 'sync-push') {
          const r = server.pushItems(uid, body.items || []);
          return okResp({ ok: true, applied: r.applied, skipped: r.skipped });
        }
        if (body && body.action === 'sync-pull') {
          return okResp({ ok: true, state: server.pull(uid, body.since || 0), serverNow: Date.now() });
        }
        return okResp({ ok: true });
      }
      if (u.pathname === '/api/payments/sign' && method === 'POST') return okResp({ ok: true, sig: 'sig-test', uid: SELLER });
      if (u.pathname === '/api/payments/mine' && method === 'POST') return okResp({ ok: true, payments: [] });
      if (u.pathname === '/api/ratings' && method === 'POST') return okResp({ ok: true });
      return errResp(404, 'not_found');
    };
  }

  function bootDom(server, seed) {
    return new JSDOM(html, {
      url: 'https://jiro-site-eta.vercel.app/',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      beforeParse(window) {
        window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, }));
        window.Pi = {
          init: async () => ({}),
          authenticate: async () => ({ user: { username: 'seller1', uid: SELLER }, accessToken: 'token-seller' }),
          createPayment: () => { throw new Error('no Pi in test'); },
        };
        window.fetch = makeFetch(server);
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
        if (seed) for (const k of Object.keys(seed)) window.localStorage.setItem(k, seed[k]);
      },
    });
  }
  const q = (dom, sel, root) => (root || dom.window.document).querySelector(sel);
  const dotClass = (dom) => { const d = q(dom, '#syncStatusDot'); return d ? d.className : '(no dot)'; };
  const listingPosts = (server) => server.calls.filter((c) => c.method === 'POST' && c.path === '/api/listings');
  const listingJobs = (dom) => dom.window.__syncCenter.outbox().filter((j) => j.kind === 'listing');

  async function signInAs(dom, uid, token) {
    const w = dom.window;
    w.profile = { name: uid === SELLER ? 'Seller One' : 'Buyer One', piUsername: uid === SELLER ? 'seller1' : 'buyer1', piUid: uid, role: 'seller', authMethod: 'pi', interests: [] };
    w.piAuth = { uid, username: w.profile.piUsername, sdk: true, savedAt: Date.now() };
    w.piAccessToken = token;
    w.lang = 'en';
    await w.syncAfterSignIn();
    await flush();
  }

  // A local listing as it looked the day it was published — before the
  // Sync Center existed: full media, seller uid, NO _synced flag.
  function localListing(uuid, opts) {
    return Object.assign({
      id: 101, uuid, title: 'LED Drawing Board', description: 'Light up your art!',
      defects: 'New item', condition: 'new', category: 'toys', pricePi: 100,
      governorate: 'Cairo', city: 'Cairo', sellerName: 'Seller One', sellerUid: SELLER,
      hasVideo: true, videoUrl: VIDEO,
      imageUrl: PHOTO, imageUrls: [PHOTO],
      createdAt: Date.now() - 2 * 86400000, grade: 'excellent',
    }, opts || {});
  }
  function serverRow(uuid, opts) {
    return Object.assign({
      uuid, title: 'LED Drawing Board', description: 'Light up your art!', category: 'toys',
      condition: 'new', pricePi: 100, status: 'active', sellerUid: SELLER,
      photos: [PHOTO], videoUrl: VIDEO,
    }, opts || {});
  }

  // ---- (a) pre-PR #33 listing: enqueued at sign-in, flushed with NO button
  await test('UI (a): pre-Sync-Center listing missing from the server is enqueued at sign-in and flushed automatically — no button press', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [localListing(BOARD_UUID)];
    await signInAs(dom, SELLER, 'token-seller');
    w.view = { name: 'home' };
    w.renderView();
    await flush();
    await wait(300);
    eq(server.listings.size, 1, 'the fake server received the listing');
    eq(server.listings.get(BOARD_UUID).title, 'LED Drawing Board', 'server row title');
    eq(w.__syncCenter.outbox().length, 0, 'outbox empty after the automatic flush');
    assert(w.listings[0]._synced === true, 'local listing is marked _synced');
    assert(dotClass(dom).indexOf('st-synced') >= 0, 'dot shows synced, got: ' + dotClass(dom));
    // A second sign-in does NOT re-enqueue it (the pull marks it _synced).
    const postsBefore = listingPosts(server).length;
    await w.syncAfterSignIn();
    await flush();
    eq(listingPosts(server).length, postsBefore, 'no second POST on the second sign-in');
    eq(w.__syncCenter.outbox().length, 0, 'outbox still empty after the second sign-in');
    dom.window.close();
  });

  // ---- (b) already on the server: NOT re-enqueued ------------------------
  await test('UI (b): a listing already on the server is NOT re-enqueued — zero POSTs to /api/listings', async () => {
    const server = makeServer();
    server.listings.set(BOARD_UUID, serverRow(BOARD_UUID));
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [localListing(BOARD_UUID)];
    await signInAs(dom, SELLER, 'token-seller');
    await flush();
    eq(listingJobs(dom).length, 0, 'no listing job queued');
    eq(listingPosts(server).length, 0, 'no POST to /api/listings at all');
    eq(server.listings.size, 1, 'server still has exactly the one row');
    assert(w.listings[0]._synced === true, 'the pull marked the local listing _synced');
    dom.window.close();
  });

  // ---- (c) no video: NOT enqueued -----------------------------------------
  await test('UI (c): a listing without a video is NOT enqueued at sign-in', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [localListing(NOVIDEO_UUID, { hasVideo: false, videoUrl: null })];
    await signInAs(dom, SELLER, 'token-seller');
    await flush();
    eq(listingJobs(dom).length, 0, 'no listing job queued');
    eq(listingPosts(server).length, 0, 'no POST to /api/listings');
    eq(server.listings.size, 0, 'server received nothing');
    dom.window.close();
  });

  // ---- (d) dead token: stays queued, retries after a fresh sign-in -------
  await test('UI (d): dead token keeps the backfilled job queued with needs-sign-in; a fresh sign-in flushes it', async () => {
    const server = makeServer();
    server.rejectToken = 'token-dead';
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [localListing(BOARD_UUID)];
    await signInAs(dom, SELLER, 'token-dead');
    await flush();
    eq(listingJobs(dom).length, 1, 'the backfilled job is queued after the 401');
    assert(dotClass(dom).indexOf('st-needs-signin') >= 0, 'dot says sign in again, got: ' + dotClass(dom));
    eq(server.listings.size, 0, 'nothing landed while the token was dead');
    // A second backfill while the job is queued coalesces — still one job.
    // (The return counts the job re-ensured via coalescing, not a new one.)
    const n = w.__syncCenter.backfill();
    eq(n, 1, 'backfill re-ensures the one queued job');
    eq(listingJobs(dom).length, 1, 'still exactly one listing job (coalesced)');
    // Sign in again with a fresh token — the runner resumes on its own.
    server.rejectToken = null;
    w.piAccessToken = 'token-seller-fresh';
    await w.__syncCenter.flush();
    await flush();
    eq(w.__syncCenter.outbox().length, 0, 'outbox empty after the fresh sign-in flush');
    eq(server.listings.size, 1, 'the queued backfill landed after sign-in');
    assert(dotClass(dom).indexOf('st-synced') >= 0, 'dot shows synced after the retry, got: ' + dotClass(dom));
    dom.window.close();
  });

  // ---- (e) exclusions: demo / removed / sold / stranger / no uid / sunset
  await test('UI (e): demo, removed, sold, another seller, no-seller-uid and sunset listings are all excluded', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [
      localListing('ddddddd1-dddd-4ddd-8ddd-dddddddddd01', { demo: true }),
      localListing('ddddddd2-dddd-4ddd-8ddd-dddddddddd02', { status: 'removed' }),
      localListing('ddddddd3-dddd-4ddd-8ddd-dddddddddd03', { sold: true }),
      localListing('ddddddd4-dddd-4ddd-8ddd-dddddddddd04', { sellerUid: STRANGER, sellerName: 'Stranger One' }),
      localListing('ddddddd5-dddd-4ddd-8ddd-dddddddddd05', { sellerUid: null, priceSellerUid: null }),
      localListing('ddddddd6-dddd-4ddd-8ddd-dddddddddd06', { hasVideo: false, videoUrl: null, createdAt: Date.now() - 40 * 86400000 }),
    ];
    await signInAs(dom, SELLER, 'token-seller');
    await flush();
    eq(listingJobs(dom).length, 0, 'no listing job queued for any excluded listing');
    eq(listingPosts(server).length, 0, 'no POST to /api/listings');
    eq(server.listings.size, 0, 'server received nothing');
    assert(dotClass(dom).indexOf('st-synced') >= 0, 'dot shows synced (nothing pending), got: ' + dotClass(dom));
    dom.window.close();
  });
}

// ---------------------------------------------------------------------------
(async () => {
  console.log('--- Section A: API (real handlers + real Postgres) ---');
  await runApiSection();
  console.log('--- Section B: frontend (real index.html in jsdom) ---');
  await runFrontendSection();
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) console.log('failures: ' + failures.join(' | '));
  process.exit(failed ? 1 : 0);
})();
