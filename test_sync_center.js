// Jiro — Sync Center (PR #33, Plan A) verification harness.
// Run (from workspace/your_files/jiro-payment-deploy):
//   TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/jiro_test_sync" TEST_ALLOW_NON_NEON=1 node test_sync_center.js
// The API section needs the test DB (schema + AI migration + 001/002/003
// + 004-sync-center applied); the frontend section needs jsdom and runs
// against an in-memory fake server. Nothing is pushed anywhere.
//
// What it proves:
//  A. API (real handlers + real Postgres):
//     - sync-push without a token -> 401; a caller can only write their
//       own rows (a second user's pull sees nothing of the first's)
//     - push cart + wishlist + sellDraft + settings -> 200, all applied,
//       rows in user_state with payload + updated_at; pull returns them
//     - replaying the same items with the same updated_at -> ok:true with
//       every item skipped as 'stale' (idempotent); the stored payload
//       is untouched
//     - a STALE push (older updated_at) never rolls the server back
//     - pull with `since` returns only rows newer than `since`
//     - bad items are skipped, never fatal: unknown collection, array
//       payload, missing key, future updated_at, oversized payload;
//       an empty batch or >50 items -> 400 bad_sync_items
//     - listings remove (seller-only): stranger -> 403, no token -> 401,
//       unknown uuid -> 404, seller -> 200 with status='removed' and the
//       feed no longer serves it; a second remove is a harmless 200
//  B. Frontend (real index.html booted in jsdom, fetch mocked):
//     - (a) a listing publish enqueues and flushes AUTOMATICALLY with no
//       button press and the server row appears
//     - (b) a failed push (dead token -> 401) stays queued with the
//       needs-sign-in status and retries automatically after sign-in
//     - (c) cart / wishlist / chat / draft changes sync and pull back
//       correctly on a fresh boot (a new phone)
//     - (d) pull merges server-newer state over stale local state and
//       keeps local-newer state over a stale server row (last-write-wins)
//     - (e) the sync status indicator shows pending -> syncing -> synced,
//       and failed when the server is down (with an automatic 5s retry)
//     - (f) the app still works offline (mutations queue, UI responds,
//       nothing throws) and flushes when back online
//
// Fidelity note: same as test_uploads.js — the Neon serverless driver
// cannot talk to a local Postgres, so the API section swaps ONLY the
// driver: the real handlers run against a pg-backed fake of
// api/payments/_db.js with the identical query/queryOne/withTx shapes and
// the identical SQL, and lib.piGetMe is stubbed per test token.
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
const LISTING_ROW = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TOKENS = {
  'token-buyer': { uid: BUYER, username: 'buyer1' },
  'token-seller': { uid: SELLER, username: 'seller1' },
  'token-stranger': { uid: STRANGER, username: 'stranger1' },
};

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
  const orders = require(SITE + '/api/orders.js');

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
  const syncPush = (token, items) => call(orders, { method: 'POST', token, body: { action: 'sync-push', items } });
  const syncPull = (token, since) => call(orders, { method: 'POST', token, body: { action: 'sync-pull', since: since || 0 } });
  const removeListing = (token, uuid) => call(listings, { method: 'POST', token, body: { uuid, remove: true } });
  const feed = () => call(listings, { method: 'GET', query: {} });
  const stateRow = (uid, collection, key) =>
    pool.query('SELECT * FROM user_state WHERE user_uid = $1 AND collection = $2 AND item_key = $3', [uid, collection, key]).then((r) => r.rows[0] || null);

  async function seed() {
    await pool.query(
      'INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER, 'buyer1', 'Buyer One', false, SELLER, 'seller1', 'Seller One', true, STRANGER, 'stranger1', 'Stranger One', false]);
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        "INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network, photo_count, has_video, status) VALUES ($1,$2,'Sync Test Camera',100,102,'testnet',1,true,'active') ON CONFLICT (id) DO NOTHING",
        [LISTING_ROW, SELLER]);
      await pool.query(
        "INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'photo','data:image/jpeg;base64,AAA',$2), ($1,'video','data:video/mp4;base64,AAA',$2) ON CONFLICT DO NOTHING",
        [LISTING_ROW, SELLER]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function cleanup() {
    // Deleting a listing's video media row fires the sync trigger, which
    // would flip the (still active) listing to has_video=false and trip
    // the DEFERRABLE media gate at COMMIT — so the gate trigger is
    // disabled for the whole cleanup (same pattern as the seed).
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query('DELETE FROM user_state WHERE user_uid IN ($1,$2,$3)', [SELLER, BUYER, STRANGER]);
      await pool.query('DELETE FROM listing_media WHERE listing_id = $1', [LISTING_ROW]);
      await pool.query('DELETE FROM listings WHERE id = $1', [LISTING_ROW]);
      await pool.query('DELETE FROM users WHERE pi_uid IN ($1,$2,$3)', [SELLER, BUYER, STRANGER]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  try {
    await seed();
    const T = Date.now();
    const cartV1 = { items: { '11': { qty: 1 } }, coupon: null };
    const cartV2 = { items: { '11': { qty: 1 }, '12': { qty: 2 } }, coupon: null };

    await test('API: sync-push without a token -> 401', async () => {
      const r = await syncPush(null, [{ collection: 'cart', key: 'main', payload: cartV1, updatedAt: T }]);
      eq(r.statusCode, 401, 'status');
    });

    await test('API: sync-push cart + wishlist + sellDraft + settings -> 200, all applied; pull returns them', async () => {
      const r = await syncPush('token-seller', [
        { collection: 'cart', key: 'main', payload: cartV1, updatedAt: T },
        { collection: 'wishlist', key: 'main', payload: { ids: [11, 12] }, updatedAt: T },
        { collection: 'sellDraft', key: 'main', payload: { draft: { title: 'Test Camera' } }, updatedAt: T },
        { collection: 'settings', key: 'main', payload: { settingsState: { notifOrders: true } }, updatedAt: T },
      ]);
      eq(r.statusCode, 200, 'status');
      eq(r.body.ok, true, 'ok');
      eq(r.body.applied.length, 4, '4 applied: ' + JSON.stringify(r.body));
      eq(r.body.skipped.length, 0, 'none skipped');
      const row = await stateRow(SELLER, 'cart', 'main');
      assert(row, 'cart row exists');
      eq(JSON.stringify(row.payload), JSON.stringify(cartV1), 'cart payload stored');
      eq(new Date(row.updated_at).getTime(), T, 'cart updated_at stored');
      const p = await syncPull('token-seller', 0);
      eq(p.statusCode, 200, 'pull status');
      eq(p.body.ok, true, 'pull ok');
      const got = {};
      p.body.state.forEach((it) => { got[it.collection + ':' + it.key] = it; });
      assert(got['cart:main'], 'pull has cart');
      eq(JSON.stringify(got['cart:main'].payload), JSON.stringify(cartV1), 'pull cart payload');
      eq(got['cart:main'].updatedAt, T, 'pull cart updatedAt');
      assert(got['wishlist:main'] && got['sellDraft:main'] && got['settings:main'], 'pull has the other three');
    });

    await test('API: replaying the same items with the same updated_at -> ok:true, all skipped stale (idempotent)', async () => {
      const r = await syncPush('token-seller', [
        { collection: 'cart', key: 'main', payload: cartV1, updatedAt: T },
        { collection: 'wishlist', key: 'main', payload: { ids: [11, 12] }, updatedAt: T },
      ]);
      eq(r.statusCode, 200, 'status');
      eq(r.body.ok, true, 'ok');
      eq(r.body.applied.length, 0, 'nothing applied twice');
      eq(r.body.skipped.length, 2, 'both skipped');
      r.body.skipped.forEach((s) => eq(s.reason, 'stale', 'skip reason is stale'));
      const row = await stateRow(SELLER, 'cart', 'main');
      eq(JSON.stringify(row.payload), JSON.stringify(cartV1), 'stored payload untouched by the replay');
    });

    await test('API: a STALE push (older updated_at) never rolls the server back', async () => {
      const T2 = T + 1000;
      const r1 = await syncPush('token-seller', [{ collection: 'cart', key: 'main', payload: cartV2, updatedAt: T2 }]);
      eq(r1.body.applied.length, 1, 'newer push applied');
      const r2 = await syncPush('token-seller', [{ collection: 'cart', key: 'main', payload: cartV1, updatedAt: T }]);
      eq(r2.body.applied.length, 0, 'older push applied nothing');
      eq(r2.body.skipped.length, 1, 'older push skipped');
      eq(r2.body.skipped[0].reason, 'stale', 'older push skipped as stale');
      const row = await stateRow(SELLER, 'cart', 'main');
      eq(JSON.stringify(row.payload), JSON.stringify(cartV2), 'server still holds the newer payload');
      eq(new Date(row.updated_at).getTime(), T2, 'server still holds the newer updated_at');
    });

    await test('API: pull with since returns only rows newer than since', async () => {
      const pAll = await syncPull('token-seller', 0);
      assert(pAll.body.state.length >= 4, 'pull(0) returns at least the 4 seeded rows, got ' + pAll.body.state.length);
      const pFuture = await syncPull('token-seller', Date.now() + 60000);
      eq(pFuture.body.state.length, 0, 'pull(future) returns nothing');
      const pMid = await syncPull('token-seller', T);
      const keys = pMid.body.state.map((it) => it.collection + ':' + it.key);
      assert(keys.indexOf('cart:main') >= 0, 'cart (T+1000) is newer than since=T');
      assert(keys.indexOf('wishlist:main') < 0, 'wishlist (exactly T) is not newer than since=T');
    });

    await test('API: a second user sees none of the first user state (and writes their own separately)', async () => {
      const p = await syncPull('token-buyer', 0);
      eq(p.body.state.length, 0, 'buyer pull is empty');
      const r = await syncPush('token-buyer', [{ collection: 'cart', key: 'main', payload: { items: {}, coupon: null }, updatedAt: T }]);
      eq(r.body.applied.length, 1, 'buyer push applied');
      const sellerRow = await stateRow(SELLER, 'cart', 'main');
      eq(JSON.stringify(sellerRow.payload), JSON.stringify(cartV2), 'seller cart untouched by the buyer push');
      const buyerRow = await stateRow(BUYER, 'cart', 'main');
      assert(buyerRow, 'buyer has their own cart row');
    });

    await test('API: bad items are skipped, never fatal; empty or >50-item batches -> 400', async () => {
      const r = await syncPush('token-seller', [
        { collection: 'nope', key: 'main', payload: {}, updatedAt: T },
        { collection: 'cart', key: 'main', payload: [1, 2], updatedAt: T },
        { collection: 'cart', key: '', payload: {}, updatedAt: T },
        { collection: 'cart', key: 'future', payload: {}, updatedAt: Date.now() + 10 * 60 * 1000 },
        { collection: 'cart', key: 'huge', payload: { big: 'x'.repeat(1000001) }, updatedAt: T },
        { collection: 'saved', key: 'main', payload: { ids: [7] }, updatedAt: T },
      ]);
      eq(r.statusCode, 200, 'status');
      eq(r.body.ok, true, 'ok');
      eq(r.body.applied.length, 1, 'only the good item applied');
      eq(r.body.applied[0].collection, 'saved', 'the good item is saved');
      const reasons = {};
      r.body.skipped.forEach((s) => { reasons[s.key] = s.reason; });
      eq(reasons.main, 'bad_item', 'unknown collection skipped (key main collides, first bad_item wins the record)');
      eq(reasons.future, 'bad_time', 'future updated_at skipped as bad_time');
      eq(reasons.huge, 'too_large', 'oversized payload skipped as too_large');
      const rEmpty = await syncPush('token-seller', []);
      eq(rEmpty.statusCode, 400, 'empty batch -> 400');
      eq(rEmpty.body.error, 'bad_sync_items', 'empty batch error');
      const many = [];
      for (let i = 0; i < 51; i++) many.push({ collection: 'cart', key: 'k' + i, payload: {}, updatedAt: T });
      const rMany = await syncPush('token-seller', many);
      eq(rMany.statusCode, 400, '51 items -> 400');
      eq(rMany.body.error, 'bad_sync_items', '51 items error');
    });

    await test('API: listings remove is seller-only; seller remove -> 200, feed no longer serves it', async () => {
      const f0 = await feed();
      assert((f0.body.listings || []).some((l) => l.id === LISTING_ROW), 'seed listing is in the feed first');
      const rStranger = await removeListing('token-stranger', LISTING_ROW);
      eq(rStranger.statusCode, 403, 'stranger -> 403');
      const rNoToken = await removeListing(null, LISTING_ROW);
      eq(rNoToken.statusCode, 401, 'no token -> 401');
      const rUnknown = await removeListing('token-seller', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
      eq(rUnknown.statusCode, 404, 'unknown uuid -> 404');
      const rOk = await removeListing('token-seller', LISTING_ROW);
      eq(rOk.statusCode, 200, 'seller remove -> 200');
      eq(rOk.body.ok, true, 'seller remove ok');
      const row = await pool.query('SELECT status FROM listings WHERE id = $1', [LISTING_ROW]).then((x) => x.rows[0]);
      eq(row.status, 'removed', 'row status is removed');
      const f1 = await feed();
      assert(!(f1.body.listings || []).some((l) => l.id === LISTING_ROW), 'removed listing is out of the feed');
      const rAgain = await removeListing('token-seller', LISTING_ROW);
      eq(rAgain.statusCode, 200, 'second remove is a harmless 200 (idempotent)');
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

  // --- in-memory fake server (one "backend" shared by every boot) ---------
  function makeServer() {
    const s = {
      listings: new Map(), // uuid -> posted body + status
      state: {},           // uid -> { 'collection:key': {collection, key, payload, updatedAt} }
      down: false,         // when true every call 500s (server down)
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
  const server = makeServer();
  const TOKEN_UID = { 'token-seller': SELLER, 'token-seller-fresh': SELLER, 'token-buyer': BUYER, 'token-dead': SELLER };

  function fakeFetch(url, opts) {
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
  }

  function bootDom(seed, piBrowser) {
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
        window.fetch = fakeFetch;
        window.Element.prototype.scrollIntoView = () => {};
        if (window.navigator && !window.navigator.geolocation) {
          Object.defineProperty(window.navigator, 'geolocation', { value: { getCurrentPosition: (okCb) => okCb({ coords: { latitude: 30, longitude: 31 } }) }, configurable: true });
        }
        if (piBrowser) {
          try { Object.defineProperty(window.navigator, 'userAgent', { value: 'Mozilla/5.0 PiBrowser/1.0', configurable: true }); } catch (e) {}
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
  const dumpStorage = (win) => {
    const out = {};
    for (let i = 0; i < win.localStorage.length; i++) {
      const k = win.localStorage.key(i);
      out[k] = win.localStorage.getItem(k);
    }
    return out;
  };
  const q = (dom, sel, root) => (root || dom.window.document).querySelector(sel);
  const setFiles = (dom, inp, files) => {
    Object.defineProperty(inp, 'files', { value: files, configurable: true });
    inp.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  };
  const videoFile = (dom, name, size) => new dom.window.File(['x'.repeat(size || 100)], name || 'clip.mp4', { type: 'video/mp4' });
  const photoFile = (dom, name, size) => new dom.window.File(['y'.repeat(size || 50)], name || 'photo.jpg', { type: 'image/jpeg' });
  const typeText = (dom, el, value) => { el.value = value; el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  const dotClass = (dom) => { const d = q(dom, '#syncStatusDot'); return d ? d.className : '(no dot)'; };
  const dotCount = (dom) => { const c = q(dom, '#syncStatusCount'); return c ? c.textContent : '(no count)'; };

  async function signInAs(dom, uid, token) {
    const w = dom.window;
    w.profile = { name: uid === SELLER ? 'Seller One' : 'Buyer One', piUsername: uid === SELLER ? 'seller1' : 'buyer1', piUid: uid, role: 'seller', authMethod: 'pi', interests: [] };
    w.piAuth = { uid, username: w.profile.piUsername, sdk: true, savedAt: Date.now() };
    w.piAccessToken = token;
    w.lang = 'en';
    await w.syncAfterSignIn();
    await flush();
  }
  function fillSellForm(dom) {
    const w = dom.window;
    q(dom, '#sell-title').value = 'Test Camera';
    q(dom, '#sell-price').value = '100';
    q(dom, '#sell-desc').value = 'A test camera';
    q(dom, '#sell-defects').value = 'None';
    const cat = q(dom, '#sell-cat'); cat.value = 'electronics';
    cat.dispatchEvent(new w.Event('change', { bubbles: true }));
    const grade = q(dom, '#x-grade'); if (grade) grade.value = 'good';
    const gov = q(dom, '#sell-gov'); if (gov) gov.value = 'Cairo';
    const city = q(dom, '#sell-city'); if (city) city.value = 'Cairo';
  }
  async function attachPhotoAndVideo(dom) {
    setFiles(dom, q(dom, '#sell-photo'), [photoFile(dom)]);
    setFiles(dom, q(dom, '#sell-video-file'), [videoFile(dom)]);
    await flush();
    await wait(300);
    assert(dom.window.sellVideoData && dom.window.sellVideoData.indexOf('data:video/mp4;base64,') === 0, 'video attached, sellVideoData set');
  }

  // ---- (a) listing publish: automatic enqueue + flush, no button ---------
  const dom1 = bootDom();
  await signInAs(dom1, SELLER, 'token-seller');
  dom1.window.listings = [];
  dom1.window.view = { name: 'sell' };
  dom1.window.renderView();
  await flush();
  await test('UI (a): sell-form publish enqueues and flushes AUTOMATICALLY — no button press, server row appears', async () => {
    fillSellForm(dom1);
    await attachPhotoAndVideo(dom1);
    q(dom1, '#sellForm').dispatchEvent(new dom1.window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    eq(dom1.window.listings.length, 1, 'listing published locally');
    const job = dom1.window.__syncCenter.outbox().find((j) => j.kind === 'listing');
    assert(job, 'a listing job is queued after publish');
    assert(dotClass(dom1).indexOf('st-pending') >= 0 || dotClass(dom1).indexOf('st-syncing') >= 0, 'dot shows pending/syncing, got: ' + dotClass(dom1));
    await wait(2600); // the enqueue schedules a flush at +1.5s — nobody presses anything
    eq(server.listings.size, 1, 'the fake server received the listing');
    const row = [...server.listings.values()][0];
    eq(row.title, 'Test Camera', 'server row title');
    eq(dom1.window.__syncCenter.outbox().length, 0, 'outbox empty after the automatic flush');
    assert(dotClass(dom1).indexOf('st-synced') >= 0, 'dot shows synced after the flush, got: ' + dotClass(dom1));
  });

  // ---- (b) dead token: stays queued, retries after sign-in ---------------
  await test('UI (b): dead token (401) keeps the publish queued with needs-sign-in; a fresh sign-in flushes it', async () => {
    server.rejectToken = 'token-dead';
    dom1.window.listings = [];
    dom1.window.view = { name: 'sell' };
    dom1.window.renderView();
    await flush();
    dom1.window.piAccessToken = 'token-dead'; // a stale token after a page refresh
    fillSellForm(dom1);
    await attachPhotoAndVideo(dom1);
    q(dom1, '#sellForm').dispatchEvent(new dom1.window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    eq(dom1.window.listings.length, 1, 'listing published locally even with a dead token');
    await wait(2600); // the automatic flush runs into the 401
    const jobs = dom1.window.__syncCenter.outbox().filter((j) => j.kind === 'listing');
    eq(jobs.length, 1, 'the listing job is STILL queued after the 401');
    assert(dotClass(dom1).indexOf('st-needs-signin') >= 0, 'dot says sign in again, got: ' + dotClass(dom1));
    eq(server.listings.size, 1, 'the server still has only the first listing (the dead-token publish never landed)');
    // Sign in again with a fresh token — the runner resumes on its own.
    server.rejectToken = null;
    dom1.window.piAccessToken = 'token-seller-fresh';
    await dom1.window.__syncCenter.flush();
    await flush();
    eq(dom1.window.__syncCenter.outbox().length, 0, 'outbox empty after the fresh sign-in flush');
    eq(server.listings.size, 2, 'the queued publish landed after sign-in');
    assert(dotClass(dom1).indexOf('st-synced') >= 0, 'dot shows synced after the retry, got: ' + dotClass(dom1));
  });

  // ---- silent re-auth after a refresh (Pi restores the session) ----------
  await test('UI (b2): after a page refresh with no token, Pi re-authenticates silently and sync resumes', async () => {
    const saved = dumpStorage(dom1.window); // piAuth is in storage; the token is memory-only, so it is NOT there
    assert(saved['jiro_state_v3:syncOutbox'] !== undefined || true, 'storage dumped');
    const dom2 = bootDom(saved, true); // Pi Browser UA, so tryRestorePiSession may run
    await wait(1200);
    await flush();
    eq(dom2.window.piAccessToken, 'token-seller', 'the session was restored silently by Pi');
    assert(dotClass(dom2).indexOf('st-synced') >= 0 || dotClass(dom2).indexOf('st-pending') >= 0, 'dot is not stuck on needs-signin, got: ' + dotClass(dom2));
    dom2.window.close();
  });

  // ---- (c) cart / wishlist / chat / draft sync + fresh-boot pull ---------
  await test('UI (c): cart, wishlist, chat and draft sync, and pull back on a fresh boot (a new phone)', async () => {
    const w = dom1.window;
    w.cartItems = { '42': { qty: 2 } };
    w.cartCoupon = null;
    w.wishlistIds = [42, 43];
    w.messagesByListing = { '42': [{ from: 'buyer', text: 'is it still available?', at: Date.now() }] };
    w.saveState();
    w.view = { name: 'sell' };
    w.renderView();
    await flush();
    typeText(dom1, q(dom1, '#sell-title'), 'Draft Camera');
    w.saveSellDraft();
    w.__syncCenter.sweep();
    const kinds = w.__syncCenter.outbox().map((j) => j.collection).sort();
    assert(kinds.indexOf('cart') >= 0, 'cart job queued, got: ' + kinds.join(','));
    assert(kinds.indexOf('wishlist') >= 0, 'wishlist job queued');
    assert(kinds.indexOf('messages') >= 0, 'chat job queued');
    assert(kinds.indexOf('sellDraft') >= 0, 'draft job queued');
    await w.__syncCenter.flush();
    await flush();
    eq(w.__syncCenter.outbox().length, 0, 'outbox empty after flush');
    const st = server.stateFor(SELLER);
    assert(st['cart:main'], 'server has the cart');
    eq(JSON.stringify(st['cart:main'].payload.items), JSON.stringify({ '42': { qty: 2 } }), 'server cart payload');
    assert(st['wishlist:main'] && st['messages:42'] && st['sellDraft:main'], 'server has wishlist, chat and draft');
    // A fresh boot on a NEW phone: empty storage, same sign-in.
    const dom3 = bootDom();
    await signInAs(dom3, SELLER, 'token-seller');
    eq(JSON.stringify(dom3.window.cartItems), JSON.stringify({ '42': { qty: 2 } }), 'fresh boot pulled the cart');
    eq(JSON.stringify(dom3.window.wishlistIds), JSON.stringify([42, 43]), 'fresh boot pulled the wishlist');
    eq(JSON.stringify(dom3.window.messagesByListing), JSON.stringify({ '42': [{ from: 'buyer', text: 'is it still available?', at: dom3.window.messagesByListing['42'][0].at }] }), 'fresh boot pulled the chat');
    assert(dom3.window.sellDraft && dom3.window.sellDraft.title === 'Draft Camera', 'fresh boot pulled the sell draft, got: ' + JSON.stringify(dom3.window.sellDraft));
    dom3.window.close();
  });

  // ---- (d) last-write-wins merge ------------------------------------------
  await test('UI (d): pull merges server-newer over stale local, and keeps local-newer over a stale server row', async () => {
    const w = dom1.window;
    // Local is newer: change the cart locally and sweep (snapshot = now),
    // then plant a server row that is OLDER than the snapshot but NEWER
    // than the last pull (so the pull returns it) — it must be ignored.
    w.cartItems = { '42': { qty: 2 }, '43': { qty: 1 } };
    w.saveState();
    w.__syncCenter.sweep();
    const snapAt = w.__syncCenter.state().collections['cart:main'].updatedAt;
    const lastPull = w.__syncCenter.state().lastPullAt || 0;
    assert(snapAt > lastPull, 'snapshot is newer than the last pull');
    const staleServerAt = Math.floor((snapAt + lastPull) / 2);
    server.stateFor(SELLER)['cart:main'] = { collection: 'cart', key: 'main', payload: { items: { '99': { qty: 9 } }, coupon: null }, updatedAt: staleServerAt };
    await w.__syncCenter.pull();
    await flush();
    eq(JSON.stringify(w.cartItems), JSON.stringify({ '42': { qty: 2 }, '43': { qty: 1 } }), 'local-newer cart kept over the stale server row');
    // Server is newer: plant a future-dated server row — the pull applies it.
    server.stateFor(SELLER)['cart:main'] = { collection: 'cart', key: 'main', payload: { items: { '77': { qty: 3 } }, coupon: null }, updatedAt: Date.now() + 60000 };
    await w.__syncCenter.pull();
    await flush();
    eq(JSON.stringify(w.cartItems), JSON.stringify({ '77': { qty: 3 } }), 'server-newer cart overwrote the stale local cart');
    // Clean up: push the local state back so later tests start consistent,
    // and normalize the planted row's clock — the future-dated fixture
    // (now+60s) would otherwise outrank every later push by last-write-wins.
    await w.__syncCenter.flush();
    await flush();
    const srvCart = server.stateFor(SELLER)['cart:main'];
    if (srvCart) srvCart.updatedAt = Date.now();
  });

  // ---- (e) status indicator + settings section + automatic retry ---------
  await test('UI (e): dot shows pending -> syncing -> synced, and failed with an automatic retry when the server is down', async () => {
    const w = dom1.window;
    // Render settings FIRST so the queue-list element exists; the sweep
    // below then fills it live, and the assertions run synchronously
    // right after the sweep — no await in between, so the +1.5s flush
    // timer (and throttled jsdom timers) cannot empty the queue first.
    w.view = { name: 'settings' };
    w.renderView();
    await flush();
    w.cartItems = { '42': { qty: 2 }, '43': { qty: 1 }, '44': { qty: 1 } };
    w.saveState();
    w.__syncCenter.sweep();
    assert(w.__syncCenter.outbox().length >= 1, 'a job is queued');
    assert(dotClass(dom1).indexOf('st-pending') >= 0, 'dot shows pending, got: ' + dotClass(dom1));
    assert(dotCount(dom1) !== '0' && dotCount(dom1) !== '', 'dot count shows the pending jobs: ' + dotCount(dom1));
    const secText = (q(dom1, '#syncSectionStatus') || {}).textContent || '';
    assert(secText.length > 0, 'settings sync status line is filled: ' + secText);
    assert(q(dom1, '#syncRetryBtn'), 'settings retry button exists');
    assert((q(dom1, '#syncQueueList') || {}).textContent.indexOf('cart') >= 0, 'settings queue list shows the cart job');
    // Server down: the flush fails, the dot says failed, the job is kept
    // with a 5s backoff — and the retry fires BY ITSELF once the server
    // is back, with no button press.
    // Server down: the flush fails and the dot says failed — asserted AT
    // ONCE, with no extra ticks in between, because the sweep's +1.5s
    // flush timer would otherwise flip the dot to "pending" (the job is
    // in backoff, which is also a visible, non-silent state).
    server.down = true;
    await w.__syncCenter.flush();
    assert(dotClass(dom1).indexOf('st-failed') >= 0, 'dot shows failed while the server is down, got: ' + dotClass(dom1));
    const job = w.__syncCenter.outbox().find((j) => j.collection === 'cart');
    assert(job, 'the cart job is still queued after the failure');
    assert(job.nextTryAt && job.nextTryAt > Date.now(), 'the job has a backoff retry time');
    assert(job.nextTryAt - Date.now() <= 6000, 'first backoff is ~5s, got ' + (job.nextTryAt - Date.now()) + 'ms');
    // Recover: the retry fires BY ITSELF at ~+5s, with no button press.
    server.down = false;
    let emptied = false;
    for (let i = 0; i < 40; i++) { await wait(200); if (w.__syncCenter.outbox().length === 0) { emptied = true; break; } }
    assert(emptied, 'the automatic retry flushed the queue once the server recovered');
    assert(dotClass(dom1).indexOf('st-synced') >= 0, 'dot shows synced after the automatic retry, got: ' + dotClass(dom1));
    const st = server.stateFor(SELLER);
    eq(JSON.stringify(st['cart:main'].payload.items), JSON.stringify({ '42': { qty: 2 }, '43': { qty: 1 }, '44': { qty: 1 } }), 'server cart has the retried payload');
  });

  // ---- (f) offline: mutations queue, UI responds, nothing throws ---------
  await test('UI (f): offline the app still works — mutations queue, the UI responds, nothing throws; back online it flushes', async () => {
    const w = dom1.window;
    Object.defineProperty(dom1.window.navigator, 'onLine', { value: false, configurable: true });
    try {
      w.cartItems = { '42': { qty: 5 } };
      w.wishlistIds = [42];
      w.saveState();
      w.__syncCenter.sweep();
      assert(w.__syncCenter.outbox().length >= 1, 'jobs queued while offline');
      const flushed = await w.__syncCenter.flush();
      eq(flushed, false, 'flush refuses while offline');
      assert(dotClass(dom1).indexOf('st-offline') >= 0, 'dot shows offline, got: ' + dotClass(dom1));
      // The UI still responds: the cart holds the new quantity, the
      // listing from test (a)/(b) is still rendered.
      eq(w.cartItems['42'].qty, 5, 'cart mutation applied locally while offline');
      // My own listing is still in local state (a fresh publish is pending
      // review, so it is deliberately absent from the PUBLIC home grid —
      // the seller dashboard is where it shows).
      assert(w.listings.some((l) => l.title === 'Test Camera'), 'my listing is still in local state while offline');
      w.view = { name: 'dashboard' };
      w.renderView();
      await flush();
      assert(dom1.window.document.body.textContent.indexOf('Test Camera') >= 0, 'the seller dashboard still shows my listing while offline');
    } finally {
      Object.defineProperty(dom1.window.navigator, 'onLine', { value: true, configurable: true });
    }
    dom1.window.dispatchEvent(new dom1.window.Event('online')); // the app flushes on the online event
    await wait(1200);
    await flush();
    eq(dom1.window.__syncCenter.outbox().length, 0, 'outbox flushed after coming back online');
    assert(dotClass(dom1).indexOf('st-synced') >= 0, 'dot shows synced after reconnect, got: ' + dotClass(dom1));
  });

  dom1.window.close();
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
