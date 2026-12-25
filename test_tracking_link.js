// Jiro — buyer tracking-link verification (PR #28, 2026-12-01).
// Run: node test_tracking_link.js  (from workspace/your_files/jiro-payment-deploy)
//
// What it proves (owner request 2026-12-01: the buyer must have a
// shipment-tracking icon from the shipping company; the seller puts the
// tracking link and it is available to the buyer):
//  A. API (api/orders.js, real handler + real Postgres):
//     - ship with a valid trackingUrl stores it on the order row and
//       echoes it in the response (tracking_url, recorded_by/at set)
//     - ship with a bad trackingUrl ('notaurl', 'ftp://…', >500 chars)
//       -> 400 bad_tracking_url, order untouched (still escrow_paid)
//     - ship without trackingUrl still works (optional), tracking_url NULL
//     - GET /api/orders returns trackingUrl for the shipped order
//  B. Frontend (real index.html booted in jsdom, fetch mocked):
//     - ship form shows the tracking-link field
//     - invalid URL -> no POST at all, toast xTrackingUrlBad
//     - valid URL -> POST carries trackingUrl, card becomes shipped,
//       buyer card shows the Track shipment button with that href
//     - no URL -> ship works, button absent, carrier + number still shown
//     - admin dispute card shows the delivery proof (carrier + number +
//       link + recorded-at)
//     - i18n: 4 new keys in all 10 languages, non-EN translated
//
// API section guards (same as test_orders.js): runs ONLY with
// TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite creates
// only its own throwaway rows (fixed test UUIDs) and deletes them in `finally`.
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
const BUYER = '11111111-1111-4111-8111-111111111111';
const SELLER = '22222222-2222-4222-8222-222222222222';
const STRANGER = '33333333-3333-4333-8333-333333333333';
const ADMIN_UID = '55555555-5555-4555-8555-555555555555';
const LISTING = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TOKENS = {
  'token-buyer': { uid: BUYER, username: 'buyer1' },
  'token-seller': { uid: SELLER, username: 'seller1' },
  'token-stranger': { uid: STRANGER, username: 'stranger1' },
  'token-admin': { uid: ADMIN_UID, username: 'motasemhamed' },
};
function oid(n) { return 'd0000000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'e0000000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
const NOW = Date.now();
const H = 3600 * 1000, D = 24 * H;
const iso = (ms) => new Date(ms).toISOString();
const GOOD_URL = 'https://tracking.aramex.com/TRK-11';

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

  // Fake _db.js with the identical shapes, backed by pg (see test_orders.js
  // header note). transitionOrder / transitionCode / canTransition /
  // network are the real _db.js functions — pure SQL wrappers.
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
  const handler = require(SITE + '/api/orders.js');

  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.0.0.' + reqSeq }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
    const req = fakeReq(o), res = fakeRes();
    await handler(req, res);
    return res;
  }
  const post = (token, body) => call({ method: 'POST', token, body });
  const ship = (token, n, carrier, trackingNumber, trackingUrl) =>
    post(token, { action: 'ship', orderId: oid(n), carrier: carrier, trackingNumber: trackingNumber, trackingUrl: trackingUrl });
  async function orderRow(n) {
    return pool.query('SELECT * FROM orders WHERE id = $1', [orow(n)]).then((r) => r.rows[0]);
  }

  // ---- seed ---------------------------------------------------------------
  async function seed() {
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER, 'buyer1', 'Buyer One', false, SELLER, 'seller1', 'Seller One', true, STRANGER, 'stranger1', 'Stranger One', false, ADMIN_UID, 'motasemhamed', 'Admin', false]);
    await pool.query('INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,100,102,$4,1,true) ON CONFLICT (id) DO NOTHING',
      [LISTING, SELLER, 'Test Camera', 'testnet']);
    const mkOrder = async (n, status, opts) => {
      const o = Object.assign({ shippedAt: null, shipDeadlineAt: null, deliveredAt: null, releaseAt: null }, opts || {});
      await pool.query(
        'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, shipped_at, ship_deadline_at, delivered_at, release_at) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (id) DO NOTHING',
        [orow(n), oid(n), BUYER, SELLER, LISTING, status, 'testnet', 'pay-tracking-' + n, 102.6, 98,
         o.shippedAt ? iso(o.shippedAt) : null, o.shipDeadlineAt ? iso(o.shipDeadlineAt) : null,
         o.deliveredAt ? iso(o.deliveredAt) : null, o.releaseAt ? iso(o.releaseAt) : null]);
    };
    await mkOrder(11, 'escrow_paid', {}); // valid-URL happy path
    await mkOrder(12, 'escrow_paid', {}); // invalid-URL cases (reused: 400 leaves it escrow_paid)
    await mkOrder(13, 'escrow_paid', {}); // no-URL ship (optional)
  }
  async function cleanup() {
    const ids = [11, 12, 13].map(orow);
    await pool.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM payouts WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM orders WHERE id = ANY($1)', [ids]);
    await pool.query('DELETE FROM listings WHERE id = ANY($1)', [[LISTING]]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER, SELLER, STRANGER, ADMIN_UID]]);
  }

  try {
    await cleanup();
    await seed();

    await test('API: ship with a valid trackingUrl stores it and echoes it', async () => {
      const r = await ship('token-seller', 11, 'Aramex', 'TRK-11', GOOD_URL);
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok'); eq(r.body.status, 'shipped', 'status');
      eq(r.body.trackingUrl, GOOD_URL, 'response echoes the URL');
      eq(r.body.carrier, 'Aramex', 'carrier'); eq(r.body.trackingNumber, 'TRK-11', 'tracking');
      const row = await orderRow(11);
      eq(row.status, 'shipped', 'db status');
      eq(row.tracking_url, GOOD_URL, 'db tracking_url stored');
      eq(row.tracking_carrier, 'Aramex', 'db carrier recorded');
      eq(row.tracking_number, 'TRK-11', 'db tracking recorded');
      eq(row.tracking_recorded_by_uid, SELLER, 'db recorded_by is the seller');
      assert(row.tracking_recorded_at, 'db recorded_at set');
    });
    await test('API: ship with a non-URL trackingUrl is refused (400 bad_tracking_url)', async () => {
      const r = await ship('token-seller', 12, 'Aramex', 'TRK-12', 'notaurl');
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_tracking_url', 'code');
      const row = await orderRow(12);
      eq(row.status, 'escrow_paid', 'order untouched');
      eq(row.tracking_url, null, 'nothing stored');
    });
    await test('API: ship with an ftp:// trackingUrl is refused (400 bad_tracking_url)', async () => {
      const r = await ship('token-seller', 12, 'Aramex', 'TRK-12', 'ftp://tracking.example.com/x');
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_tracking_url', 'code');
      const row = await orderRow(12);
      eq(row.status, 'escrow_paid', 'order untouched');
    });
    await test('API: ship with a >500-char trackingUrl is refused (400 bad_tracking_url)', async () => {
      const longUrl = 'https://example.com/' + 'x'.repeat(600);
      const r = await ship('token-seller', 12, 'Aramex', 'TRK-12', longUrl);
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_tracking_url', 'code');
      const row = await orderRow(12);
      eq(row.status, 'escrow_paid', 'order untouched');
    });
    await test('API: ship without trackingUrl still works (optional), tracking_url NULL', async () => {
      const r = await ship('token-seller', 13, 'Aramex', 'TRK-13', '');
      eq(r.statusCode, 200, 'status'); eq(r.body.status, 'shipped', 'status');
      eq(r.body.trackingUrl, null, 'response URL null');
      const row = await orderRow(13);
      eq(row.status, 'shipped', 'db status');
      eq(row.tracking_url, null, 'db tracking_url NULL');
    });
    await test('API: GET /api/orders returns trackingUrl for the shipped order', async () => {
      const res = await call({ method: 'GET', token: 'token-seller' });
      eq(res.statusCode, 200, 'status');
      const o11 = (res.body.orders || []).filter((o) => o.serverOrderId === oid(11))[0];
      assert(o11, 'order 11 in GET response');
      eq(o11.trackingUrl, GOOD_URL, 'GET trackingUrl');
      eq(o11.trackingCarrier, 'Aramex', 'GET carrier');
      eq(o11.trackingNumber, 'TRK-11', 'GET number');
      const o13 = (res.body.orders || []).filter((o) => o.serverOrderId === oid(13))[0];
      assert(o13, 'order 13 in GET response');
      eq(o13.trackingUrl, null, 'GET URL null when none was given');
    });
  } finally {
    await cleanup();
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// Section B — Frontend tests in jsdom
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

  // Fake orders server, answering like api/orders.js (tracking-aware).
  const fake = { calls: [], state: {} };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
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
    if (u.pathname === '/api/listings' && method === 'GET') return ok({ ok: true, listings: [] });
    if (u.pathname === '/api/orders' && method === 'GET') return ok({ ok: true, orders: [] });
    if (u.pathname === '/api/orders' && method === 'POST') {
      if (body.action !== 'ship') return err(400, 'bad_action');
      const st = fake.state[body.orderId];
      if (!st) return err(404, 'order_not_found');
      if (st.status !== 'escrow_paid') return err(409, 'invalid_transition');
      if (!body.carrier || !body.trackingNumber) return err(400, 'missing_tracking');
      const url = typeof body.trackingUrl === 'string' ? body.trackingUrl.trim() : '';
      if (url && (url.length > 500 || !/^https?:\/\//i.test(url))) return err(400, 'bad_tracking_url');
      st.status = 'shipped';
      st.trackingUrl = url || null;
      return ok({ ok: true, orderId: body.orderId, status: 'shipped', carrier: body.carrier, trackingNumber: body.trackingNumber, trackingUrl: url || null, shippedAt: new Date().toISOString(), shipDeadlineAt: new Date(Date.now() + 13 * D).toISOString(), deliveredAt: null, releaseAt: null });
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
      if (window.navigator && !window.navigator.geolocation) {
        Object.defineProperty(window.navigator, 'geolocation', { value: { getCurrentPosition: (okCb) => okCb({ coords: { latitude: 30, longitude: 31 } }) }, configurable: true });
      }
    },
  });
  const { window } = dom;
  const { document } = window;
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 6; i++) await tick(15); };
  const q = (sel, root) => (root || document).querySelector(sel);
  const qa = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const click = (el) => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); };
  const toastText = () => { const el = document.getElementById('toast'); return el ? el.textContent : ''; };
  const posts = () => fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders');

  // Sign in as the SELLER (the ship form is seller-only).
  window.profile = { name: 'Seller One', piUsername: 'seller1', piUid: SELLER, role: 'seller' };
  window.piAuth = { uid: SELLER, username: 'seller1' };
  window.piAccessToken = 'token-seller';

  window.listings = [{
    id: 1, title: 'Test Lamp', pricePi: 100, category: 'home', condition: 'used',
    sellerName: 'Seller One', sellerUid: SELLER, governorate: 'Cairo', city: 'Cairo',
    description: 'A test lamp', defects: 'None', createdAt: NOW - D, sharedPhoto: true,
  }];
  const OS1 = 'e2000001-0000-4000-8000-000000000001';
  const OS2 = 'e2000002-0000-4000-8000-000000000002';
  fake.state[OS1] = { status: 'escrow_paid' };
  fake.state[OS2] = { status: 'escrow_paid' };
  function mkLocalOrder(id, status, serverId) {
    return {
      id, listingId: 1, listingTitle: 'Test Lamp', paymentId: 'pay-local-' + id,
      createdAt: NOW - D, displayPrice: 102.6, buyerFee: 2.6, shippingPi: 0, taxPi: 0, totalPi: 102.6,
      status, trackingStage: 0, serverOrderId: serverId || null,
      buyerName: 'Buyer One', buyerUid: BUYER, sellerUid: SELLER, method: 'shipping',
      deliveredAt: null, releaseAt: null,
    };
  }
  window.orders = [
    mkLocalOrder(401, 'escrow_paid', OS1), // ship with a link
    mkLocalOrder(402, 'escrow_paid', OS2), // ship without a link
  ];
  window.view = { name: 'orders' };
  window.renderView();
  await flush();

  await test('UI: ship form shows the tracking-link field', async () => {
    const inp = q('#dp-trackurl-401');
    assert(inp, 'link input exists');
    eq(inp.placeholder, 'Tracking link (optional)', 'placeholder');
    assert(q('#dp-carrier-401'), 'carrier input still there');
    assert(q('#dp-tracking-401'), 'tracking-number input still there');
  });
  await test('UI: invalid tracking URL -> no POST, toast xTrackingUrlBad', async () => {
    q('#dp-carrier-401').value = 'Aramex';
    q('#dp-tracking-401').value = 'TRK-401';
    q('#dp-trackurl-401').value = 'notaurl';
    const before = posts().length;
    click(q('[data-ship="401"]'));
    await flush();
    eq(posts().length, before, 'no POST for an invalid URL');
    assert(toastText().indexOf('Enter a valid tracking link') >= 0, 'toast shows the URL error, got: ' + toastText());
    const o = window.orders.filter((x) => x.id === 401)[0];
    eq(o.status, 'escrow_paid', 'order still escrow_paid');
  });
  await test('UI: valid tracking URL -> POST carries it, card ships, buyer sees the button', async () => {
    q('#dp-carrier-401').value = 'Aramex';
    q('#dp-tracking-401').value = 'TRK-401';
    q('#dp-trackurl-401').value = GOOD_URL;
    const before = posts().length;
    click(q('[data-ship="401"]'));
    await flush();
    const ps = posts();
    eq(ps.length, before + 1, 'exactly one POST');
    eq(ps[ps.length - 1].body.trackingUrl, GOOD_URL, 'POST carries trackingUrl');
    eq(ps[ps.length - 1].body.carrier, 'Aramex', 'POST carrier');
    const o = window.orders.filter((x) => x.id === 401)[0];
    eq(o.status, 'shipped', 'local status shipped');
    eq(o.deliveryProof.trackingUrl, GOOD_URL, 'local deliveryProof carries the URL');
    // Switch to the BUYER and re-render: the tracking button must appear.
    window.profile = { name: 'Buyer One', piUsername: 'buyer1', piUid: BUYER, role: 'buyer' };
    window.piAuth = { uid: BUYER, username: 'buyer1' };
    window.renderView();
    await flush();
    const link = q('a[href="' + GOOD_URL + '"]');
    assert(link, 'tracking button exists for the buyer');
    eq(link.textContent.indexOf('Track shipment') >= 0, true, 'button label is Track shipment');
    eq(link.getAttribute('target'), '_blank', 'opens in a new tab');
    eq(link.getAttribute('rel'), 'noopener', 'rel noopener');
  });
  await test('UI: no tracking URL -> ship works, button absent, carrier + number shown', async () => {
    // Switch back to the SELLER to ship order 402.
    window.profile = { name: 'Seller One', piUsername: 'seller1', piUid: SELLER, role: 'seller' };
    window.piAuth = { uid: SELLER, username: 'seller1' };
    window.renderView();
    await flush();
    q('#dp-carrier-402').value = 'Aramex';
    q('#dp-tracking-402').value = 'TRK-402';
    q('#dp-trackurl-402').value = '';
    click(q('[data-ship="402"]'));
    await flush();
    const ps = posts();
    eq(ps[ps.length - 1].body.trackingUrl, '', 'POST sends an empty URL (optional)');
    const o = window.orders.filter((x) => x.id === 402)[0];
    eq(o.status, 'shipped', 'local status shipped');
    assert(!o.deliveryProof.trackingUrl, 'no URL stored');
    const links = qa('a[target="_blank"]').filter((a) => (a.getAttribute('href') || '').indexOf('tracking.aramex.com') > 0);
    eq(links.length, 1, 'only order 401 has a tracking link (402 has none)');
    assert(document.body.textContent.indexOf('TRK-402') >= 0, 'tracking number still shown for 402');
  });
  await test('UI: admin dispute card shows the delivery proof (carrier + number + link)', async () => {
    window.disputes = [{
      id: 1, serverDisputeId: null, orderId: 401, listingTitle: 'Test Lamp',
      totalPi: 102.6, reason: 'damaged item', evidenceNote: '', evidencePhotos: [],
      evidenceVideo: null, evidenceDiag: null, status: 'open', infoRequest: '',
      decisionNote: '', openedAt: NOW, deadlineAt: NOW + 72 * H, decidedAt: null,
    }];
    window.view = { name: 'disputes' };
    window.renderView();
    await flush();
    const card = q('.dcard');
    assert(card, 'dispute card rendered');
    const txt = card.textContent;
    assert(txt.indexOf('Delivery proof') >= 0, 'delivery-proof label shown');
    assert(txt.indexOf('Aramex') >= 0, 'carrier shown');
    assert(txt.indexOf('TRK-401') >= 0, 'tracking number shown');
    const link = q('.dcard a[href="' + GOOD_URL + '"]', document);
    assert(link, 'tracking link shown on the dispute card');
  });
  await test('UI: 4 new i18n keys in all 10 languages, non-EN translated', async () => {
    const STRINGS = window.STRINGS;
    const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
    const KEYS = ['xTrackingLink', 'xTrackShipment', 'xTrackingUrlBad', 'xDeliveryProof'];
    for (const lang of LANGS) {
      for (const k of KEYS) {
        if (!(k in (STRINGS[lang] || {}))) throw new Error('missing key ' + k + ' in ' + lang);
        if (lang !== 'en' && STRINGS[lang][k] === STRINGS.en[k]) throw new Error('key ' + k + ' untranslated in ' + lang);
      }
    }
    eq(STRINGS.en.xTrackShipment, 'Track shipment', 'EN button label');
  });
}

async function main() {
  await runApiSection();
  await runFrontendSection();
  console.log('----------------------------------------');
  console.log('PASS: ' + passed + '  FAIL: ' + failed + '  SKIP: ' + skipped);
  if (failures.length) { console.log('failures:'); failures.forEach((f) => console.log(' - ' + f)); }
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
