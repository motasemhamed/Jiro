// Jiro — F11 mandatory uploads + extension requests verification harness.
// Run: node test_uploads.js  (from workspace/your_files/jiro-payment-deploy)
//
// What it proves (design jiro-mandatory-uploads-extension-design-2026-11-29.md §8):
//  A. API (real handlers + real Postgres):
//     - publish without video -> 409 missing_listing_media; without a
//       photo -> 409; with 1 photo + 1 video -> 200 (row active, media
//       rows written); a stranger cannot publish as another seller (403)
//     - feed sunset: a non-demo video-less listing older than 30 days is
//       excluded from GET /api/listings; a younger video-less listing is
//       included (hasVideo false); a video listing of any age is included
//     - dispute with 3 photos -> 409 missing_dispute_evidence; 4 photos
//       without video -> 409; 4 photos + video -> 200 (dispute row +
//       5 evidence rows + order dispute_open + dispute_id set + 72h
//       deadline); a second dispute on the same order -> 409 dispute_exists
//     - dispute from shipped before the ship deadline -> 409
//       ship_timeout_not_reached; after the deadline -> 200; from
//       delivered after the 5-day window -> 409 inspection_window_over;
//       from escrow_paid by the buyer -> 409 invalid_actor; by a
//       stranger -> 403 not_a_party; by admin from escrow_paid -> 200
//     - extension request from escrow_paid -> 409 invalid_transition;
//       from delivered -> 409; from shipped -> 200; a second open
//       request -> 409 extension_open_exists; buyer approval extends
//       ship_deadline_at by EXACTLY the requested days; reject ->
//       escalate with tracking -> support approval extends; support
//       rejection does NOT extend; wrong actor (buyer requests, seller
//       decides, non-admin support-decides) -> 403; bad days -> 400
//     - ship sets ship_deadline_at = shipped_at + exactly 14 days
//     - receipt confirm by button alone still works (delivered ->
//       released via transitionOrder, no evidence involved)
//  B. Frontend (real index.html booted in jsdom, fetch mocked):
//     - readVideoDuration / attachSellerVideoFile: 12s accepted, 8s
//       rejected with the duration toast (video stubs: jsdom has no
//       URL.createObjectURL and no real <video> metadata)
//     - sell form: publish without video shows the video-required error
//       and posts NOTHING; with a 12s video + photo it posts to
//       /api/listings with photos + videoUrl; a draft saves without media
//     - home grid: a non-demo video-less listing shows the "No video"
//       badge; a demo video-less listing shows none; a sunset listing
//       (video-less, 40 days) is absent from the grid; a video listing
//       of the same age is present
//     - seller dashboard: the sunset listing is present with the
//       add-a-video prompt + input; attaching a video there posts to
//       /api/listings and clears the prompt
//     - dispute form: counter "0 / 4" -> "3 / 4"; photo cap 6; submit
//       with 3 photos is blocked with the evidence-minimum error and no
//       POST; 4 photos + 12s video posts to /api/orders (open-dispute) and the
//       order becomes disputed; dispute video has NO duration limit (25s
//       accepted at attach and at submit) and a 3 MB cap (2.5 MB accepted,
//       over 3 MB rejected); dispute photos are downscaled (F10.8 helper)
//     - extension UI: a shipped server order shows the ship deadline +
//       "request extra time" button; the request posts the right body;
//       the buyer sees approve/reject on an incoming pending request and
//       approving posts {action:'decide', approve:true}
//
// API section guards (same as test_orders.js): runs ONLY with
// TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite creates
// only its own throwaway rows (fixed test UUIDs) and deletes them in
// `finally`. The sunset seed disables the DEFERRABLE listing_media gate
// trigger for the seed inserts only (a legacy pre-rule row cannot be
// created any other way — the gate refuses it at COMMIT) and re-enables
// it immediately after, in a finally.
//
// Fidelity note: the Neon serverless HTTP/WebSocket driver cannot talk to
// a local Postgres, so the API section swaps ONLY the driver: the real
// handlers run against a pg-backed fake of api/payments/_db.js with the
// identical query/queryOne/withTx shapes and the identical SQL, and
// lib.piGetMe is stubbed per test token. transitionOrder / transitionCode
// / canTransition / network are the REAL _db.js functions, called with
// the fake client — they are pure SQL wrappers, no driver inside.
// The frontend section needs jsdom: it tries require('jsdom'), then
// /tmp/harness/node_modules/jsdom, and SKIPS (never passes) when missing.
'use strict';

const fs = require('fs');
const path = require('path');
const SITE = path.join(__dirname, 'jiro-site'); /* PR #39: test the scratch's own index.html, not the stale deploy copy */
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
const ADMIN_UID = '56565656-5656-4565-8565-565656565656';
const LISTING = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TOKENS = {
  'token-buyer': { uid: BUYER, username: 'buyer1' },
  'token-seller': { uid: SELLER, username: 'seller1' },
  'token-stranger': { uid: STRANGER, username: 'stranger1' },
  'token-admin': { uid: ADMIN_UID, username: 'motasemhamed' },
};
function oid(n) { return 'd2000000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'e2000000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
function lrow(n) { return 'c2000000-0000-4000-8000-' + String(n).padStart(12, '0'); } // listings.id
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
  // Consolidated routes (Vercel Hobby 12-function cap): the dispute-open
  // and extension handlers live in api/orders.js now; the standalone
  // api/disputes.js + api/extensions.js files are deleted.
  const listings = require(SITE + '/api/listings.js');
  const orders = require(SITE + '/api/orders.js');

  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      // A fresh client IP per call: the 30/min per-IP limit is real, and
      // the suite makes more than 30 calls — sharing one IP would 429.
      headers: Object.assign({ 'x-real-ip': '10.1.0.' + reqSeq }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  const openDispute = (token, n, photos, video) =>
    call(orders, { method: 'POST', token, body: { action: 'open-dispute', orderId: oid(n), reason: 'damaged item', description: 'arrived broken', photos: photos, video: video } });
  // The extension actions are renamed with the 'extension-' prefix so the
  // consolidated /api/orders dispatcher can tell them apart from ship/deliver.
  const extPost = (token, body) => call(orders, { method: 'POST', token, body: Object.assign({}, body, { action: 'extension-' + body.action }) });
  const extList = (token) => call(orders, { method: 'GET', token, query: { extensions: '1' } });
  const publish = (token, uuid, photos, videoUrl) =>
    call(listings, { method: 'POST', token, body: { uuid: uuid, title: 'Test Item', description: 'desc', category: 'electronics', condition: 'used', pricePi: 100, defects: 'None', sellerUid: SELLER, photos: photos, videoUrl: videoUrl, hasVideo: !!videoUrl } });
  const feed = () => call(listings, { method: 'GET', query: {} });
  async function orderRow(n) {
    return pool.query('SELECT * FROM orders WHERE id = $1', [orow(n)]).then((r) => r.rows[0]);
  }
  async function requestRow(id) {
    return pool.query('SELECT * FROM extension_requests WHERE id = $1', [id]).then((r) => r.rows[0]);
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
        [orow(n), oid(n), BUYER, SELLER, LISTING, status, 'testnet', 'pay-uploads-' + n, 102.6, 98,
         o.shippedAt ? iso(o.shippedAt) : null, o.shipDeadlineAt ? iso(o.shipDeadlineAt) : null,
         o.deliveredAt ? iso(o.deliveredAt) : null, o.releaseAt ? iso(o.releaseAt) : null]);
    };
    await mkOrder(1, 'escrow_paid', {}); // extension + dispute refused here
    await mkOrder(2, 'shipped', { shippedAt: NOW - H, shipDeadlineAt: NOW + 13 * D }); // extension approve path
    await mkOrder(3, 'shipped', { shippedAt: NOW - 20 * D, shipDeadlineAt: NOW - D }); // dispute after deadline
    await mkOrder(4, 'delivered', { shippedAt: NOW - 2 * D, deliveredAt: NOW - 2 * D, releaseAt: NOW + 3 * D }); // dispute happy path
    await mkOrder(5, 'delivered', { shippedAt: NOW - 6 * D, deliveredAt: NOW - 6 * D, releaseAt: NOW - D }); // window over
    await mkOrder(6, 'escrow_paid', {}); // dispute refused (buyer); admin opens it
    await mkOrder(7, 'delivered', { shippedAt: NOW - D, deliveredAt: NOW - D, releaseAt: NOW + 4 * D }); // receipt confirm + stranger dispute
    await mkOrder(8, 'escrow_paid', {}); // ship -> 14-day deadline
    await mkOrder(9, 'shipped', { shippedAt: NOW - H, shipDeadlineAt: NOW + 10 * D }); // reject -> escalate -> support approve
    await mkOrder(10, 'shipped', { shippedAt: NOW - H, shipDeadlineAt: NOW + 10 * D }); // reject -> escalate -> support reject
    await mkOrder(11, 'delivered', { shippedAt: NOW - D, deliveredAt: NOW - D, releaseAt: NOW + 4 * D }); // extension from delivered refused
    // Sunset seed: legacy pre-rule rows. The DEFERRABLE media gate would
    // refuse a video-less ACTIVE row at COMMIT, so the gate trigger is
    // disabled for these inserts only and re-enabled right after.
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      const mkSunset = async (n, hasVideo, ageMs) => {
        await pool.query(
          'INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network, photo_count, has_video, status, created_at) ' +
          'VALUES ($1,$2,$3,50,52.5,$4,1,$5,\'active\',$6) ON CONFLICT (id) DO NOTHING',
          [lrow(n), SELLER, 'Sunset Item ' + n, 'testnet', hasVideo, iso(NOW - ageMs)]);
        await pool.query(
          "INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'photo',$2,$3) ON CONFLICT DO NOTHING",
          [lrow(n), PHOTO + n, SELLER]);
        if (hasVideo) {
          await pool.query(
            "INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'video',$2,$3) ON CONFLICT DO NOTHING",
            [lrow(n), VIDEO + n, SELLER]);
        }
      };
      await mkSunset(1, false, 31 * D); // video-less, 31 days: sunset — out of the feed
      await mkSunset(2, false, 10 * D); // video-less, 10 days: in the feed, hasVideo false
      await mkSunset(3, true, 40 * D); // video, 40 days: in the feed
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function cleanup() {
    // Deleting a listing's video media row fires the sync trigger, which
    // would flip the (still active) listing to has_video=false and trip
    // the DEFERRABLE media gate at COMMIT — so the gate trigger is
    // disabled for the cleanup deletes only, then re-enabled.
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(orow);
    // orders.dispute_id references disputes (fk_orders_dispute): clear
    // the link first, or deleting the disputes is refused.
    await pool.query('UPDATE orders SET dispute_id = NULL WHERE id = ANY($1)', [ids]);
    await pool.query('DELETE FROM extension_requests WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM dispute_evidence WHERE dispute_id IN (SELECT id FROM disputes WHERE order_id = ANY($1))', [ids]);
    await pool.query('DELETE FROM disputes WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM payouts WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM orders WHERE id = ANY($1)', [ids]);
    await pool.query('DELETE FROM listing_media WHERE listing_id = ANY($1)', [[LISTING, lrow(1), lrow(2), lrow(3), lrow(11), lrow(12), lrow(13)]]);
    await pool.query('DELETE FROM listings WHERE id = ANY($1)', [[LISTING, lrow(1), lrow(2), lrow(3), lrow(11), lrow(12), lrow(13)]]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER, SELLER, STRANGER, ADMIN_UID]]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  try {
    await cleanup();
    await seed();

    // ---- listings: the seller publish gate -------------------------------
    await test('API: publish without video is refused (409 missing_listing_media)', async () => {
      const r = await publish('token-seller', lrow(11), [PHOTO], null);
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'missing_listing_media', 'code');
    });
    await test('API: publish without a photo is refused (409 missing_listing_media)', async () => {
      const r = await publish('token-seller', lrow(11), [], VIDEO);
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'missing_listing_media', 'code');
    });
    await test('API: publish with 1 photo + 1 video is accepted', async () => {
      const r = await publish('token-seller', lrow(11), [PHOTO], VIDEO);
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok'); eq(r.body.status, 'active', 'status');
      const row = await pool.query('SELECT * FROM listings WHERE id = $1', [lrow(11)]).then((x) => x.rows[0]);
      eq(row.status, 'active', 'db status'); eq(row.has_video, true, 'db has_video'); eq(row.photo_count, 1, 'db photo_count');
      const media = await pool.query("SELECT kind FROM listing_media WHERE listing_id = $1 ORDER BY kind", [lrow(11)]).then((x) => x.rows.map((m) => m.kind));
      eq(JSON.stringify(media), JSON.stringify(['photo', 'video']), 'media rows');
    });
    await test('API: publish as another seller is refused (403 not_a_party)', async () => {
      const r = await call(listings, { method: 'POST', token: 'token-stranger', body: { uuid: lrow(12), title: 'Hijack', pricePi: 100, sellerUid: SELLER, photos: [PHOTO], videoUrl: VIDEO, hasVideo: true } });
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'not_a_party', 'code');
    });
    await test('API: re-publish of the same listing with video still works (idempotent upsert)', async () => {
      const r = await publish('token-seller', lrow(11), [PHOTO, PHOTO + 'b'], VIDEO);
      eq(r.statusCode, 200, 'status');
      const row = await pool.query('SELECT photo_count, has_video FROM listings WHERE id = $1', [lrow(11)]).then((x) => x.rows[0]);
      eq(row.photo_count, 2, 'photo_count updated to 2');
    });

    // ---- feed sunset ------------------------------------------------------
    await test('API: feed sunset — 31-day video-less listing excluded, younger video-less + old video listing included', async () => {
      const r = await feed();
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      const ids = r.body.listings.map((l) => l.id);
      assert(ids.indexOf(lrow(1)) === -1, '31-day video-less listing is NOT in the feed');
      assert(ids.indexOf(lrow(2)) >= 0, '10-day video-less listing IS in the feed');
      assert(ids.indexOf(lrow(3)) >= 0, '40-day video listing IS in the feed');
      const young = r.body.listings.filter((l) => l.id === lrow(2))[0];
      eq(young.hasVideo, false, 'young video-less row reports hasVideo false');
      const old = r.body.listings.filter((l) => l.id === lrow(3))[0];
      eq(old.hasVideo, true, 'old video row reports hasVideo true');
    });

    // ---- ship deadline: 14 days ------------------------------------------
    await test('API: ship sets ship_deadline_at = shipped_at + exactly 14 days', async () => {
      const r = await call(orders, { method: 'POST', token: 'token-seller', body: { action: 'ship', orderId: oid(8), carrier: 'Aramex', trackingNumber: 'TRK-8' } });
      eq(r.statusCode, 200, 'status'); eq(r.body.status, 'shipped', 'status');
      const row = await orderRow(8);
      eq(row.status, 'shipped', 'db status');
      const gap = new Date(row.ship_deadline_at).getTime() - new Date(row.shipped_at).getTime();
      eq(gap, 14 * D, 'ship_deadline_at is shipped_at + 14 days');
    });

    // ---- disputes: the evidence gate --------------------------------------
    await test('API: dispute with 3 photos is refused (409 missing_dispute_evidence)', async () => {
      const r = await openDispute('token-buyer', 4, photos4.slice(0, 3), VIDEO);
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'missing_dispute_evidence', 'code');
    });
    await test('API: dispute with 4 photos but no video is refused (409 missing_dispute_evidence)', async () => {
      const r = await openDispute('token-buyer', 4, photos4, '');
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'missing_dispute_evidence', 'code');
    });
    await test('API: dispute with 4 photos + video opens (dispute row + 5 evidence rows + order dispute_open + 72h deadline)', async () => {
      const before = Date.now();
      const r = await openDispute('token-buyer', 4, photos4, VIDEO);
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      assert(r.body.disputeId, 'disputeId returned');
      assert(r.body.deadlineAt, 'deadlineAt returned');
      const gap = new Date(r.body.deadlineAt).getTime() - before;
      assert(gap > 71 * H && gap < 73 * H, 'deadline is ~72h out, got ' + gap + 'ms');
      const drow = await pool.query('SELECT * FROM disputes WHERE id = $1', [r.body.disputeId]).then((x) => x.rows[0]);
      eq(drow.status, 'open', 'dispute open');
      const ev = await pool.query('SELECT kind FROM dispute_evidence WHERE dispute_id = $1', [r.body.disputeId]).then((x) => x.rows.map((m) => m.kind).sort());
      eq(JSON.stringify(ev), JSON.stringify(['photo', 'photo', 'photo', 'photo', 'video']), '5 evidence rows');
      const row = await orderRow(4);
      eq(row.status, 'dispute_open', 'order dispute_open');
      eq(String(row.dispute_id), String(r.body.disputeId), 'orders.dispute_id set');
    });
    await test('API: a second dispute on the same order is refused (409 dispute_exists)', async () => {
      const r = await openDispute('token-buyer', 4, photos4, VIDEO);
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'dispute_exists', 'code');
    });
    await test('API: dispute from shipped before the deadline is refused (409 ship_timeout_not_reached)', async () => {
      const r = await openDispute('token-buyer', 2, photos4, VIDEO);
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'ship_timeout_not_reached', 'code');
    });
    await test('API: dispute from shipped after the deadline opens (200)', async () => {
      const r = await openDispute('token-buyer', 3, photos4, VIDEO);
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      const row = await orderRow(3);
      eq(row.status, 'dispute_open', 'order dispute_open');
    });
    await test('API: dispute from delivered after the 5-day window is refused (409 inspection_window_over)', async () => {
      const r = await openDispute('token-buyer', 5, photos4, VIDEO);
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'inspection_window_over', 'code');
    });
    await test('API: dispute from escrow_paid by the buyer is refused (409 invalid_actor)', async () => {
      const r = await openDispute('token-buyer', 6, photos4, VIDEO);
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'invalid_actor', 'code');
    });
    await test('API: dispute by a stranger is refused (403 not_a_party)', async () => {
      const r = await openDispute('token-stranger', 7, photos4, VIDEO);
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'not_a_party', 'code');
    });
    await test('API: dispute from escrow_paid by admin opens (200, support path)', async () => {
      const r = await openDispute('token-admin', 6, photos4, VIDEO);
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      const row = await orderRow(6);
      eq(row.status, 'dispute_open', 'order dispute_open');
    });
    await test('API: receipt confirm by button alone still works (delivered -> released, no evidence)', async () => {
      const st = await fakeDb.withTx(async (tx) =>
        realDb.transitionOrder(tx, { orderId: orow(7), toStatus: 'released', actorUid: BUYER, actorRole: 'buyer', detail: {} }));
      eq(st, 'released', 'transition result');
      const row = await orderRow(7);
      eq(row.status, 'released', 'db status');
      assert(row.confirmed_at, 'confirmed_at set');
    });

    // ---- extensions ---------------------------------------------------------
    await test('API: extension request from escrow_paid is refused (409 invalid_transition)', async () => {
      const r = await extPost('token-seller', { action: 'request', orderId: oid(1), days: 3, reason: 'courier late' });
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'invalid_transition', 'code');
    });
    await test('API: extension request from delivered is refused (409 invalid_transition)', async () => {
      const r = await extPost('token-seller', { action: 'request', orderId: oid(11), days: 3, reason: 'courier late' });
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'invalid_transition', 'code');
    });
    await test('API: extension request by the buyer is refused (403 not_a_party)', async () => {
      const r = await extPost('token-buyer', { action: 'request', orderId: oid(2), days: 3, reason: 'courier late' });
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'not_a_party', 'code');
    });
    await test('API: extension request with bad days is refused (400 invalid_days)', async () => {
      const r0 = await extPost('token-seller', { action: 'request', orderId: oid(2), days: 0, reason: 'x' });
      eq(r0.statusCode, 400, 'days=0 status'); eq(r0.body.error, 'invalid_days', 'days=0 code');
      const r31 = await extPost('token-seller', { action: 'request', orderId: oid(2), days: 31, reason: 'x' });
      eq(r31.statusCode, 400, 'days=31 status'); eq(r31.body.error, 'invalid_days', 'days=31 code');
    });
    let req2 = null;
    await test('API: extension request from shipped is accepted (200, pending)', async () => {
      const r = await extPost('token-seller', { action: 'request', orderId: oid(2), days: 3, reason: 'courier late' });
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      eq(r.body.request.status, 'pending', 'status pending');
      eq(r.body.request.days, 3, 'days 3');
      req2 = r.body.request.id;
      assert(req2, 'request id returned');
    });
    await test('API: a second open request on the same order is refused (409 extension_open_exists)', async () => {
      const r = await extPost('token-seller', { action: 'request', orderId: oid(2), days: 2, reason: 'again' });
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'extension_open_exists', 'code');
    });
    await test('API: buyer approval extends ship_deadline_at by exactly the requested days', async () => {
      const before = (await orderRow(2)).ship_deadline_at;
      const r = await extPost('token-buyer', { action: 'decide', requestId: req2, approve: true });
      eq(r.statusCode, 200, 'status'); eq(r.body.request.status, 'approved', 'status approved');
      assert(r.body.request.newShipDeadlineAt, 'newShipDeadlineAt returned');
      const after = (await orderRow(2)).ship_deadline_at;
      const gap = new Date(after).getTime() - new Date(before).getTime();
      eq(gap, 3 * D, 'deadline extended by exactly 3 days');
      const req = await requestRow(req2);
      eq(new Date(req.new_ship_deadline_at).getTime(), new Date(after).getTime(), 'request row stores the new deadline');
    });
    let req9 = null, req10 = null;
    await test('API: reject -> escalate with tracking -> support approval extends the deadline', async () => {
      const mk = await extPost('token-seller', { action: 'request', orderId: oid(9), days: 5, reason: 'courier late' });
      eq(mk.statusCode, 200, 'request status'); req9 = mk.body.request.id;
      const noProof = await extPost('token-seller', { action: 'escalate', requestId: req9, courierProofRef: 'TRK-9', courierProofKind: 'tracking' });
      eq(noProof.statusCode, 409, 'escalate before reject is a transition error'); eq(noProof.body.error, 'invalid_transition', 'escalate-before-reject code');
      const rej = await extPost('token-buyer', { action: 'decide', requestId: req9, approve: false });
      eq(rej.statusCode, 200, 'reject status'); eq(rej.body.request.status, 'rejected', 'status rejected');
      const before = (await orderRow(9)).ship_deadline_at;
      const escBad = await extPost('token-seller', { action: 'escalate', requestId: req9, courierProofRef: '', courierProofKind: 'tracking' });
      eq(escBad.statusCode, 400, 'escalate without proof is 400'); eq(escBad.body.error, 'invalid_courier_proof', 'code');
      const esc = await extPost('token-seller', { action: 'escalate', requestId: req9, courierProofRef: 'TRK-9', courierProofKind: 'tracking' });
      eq(esc.statusCode, 200, 'escalate status'); eq(esc.body.request.status, 'escalated', 'status escalated');
      // The support queue: the admin sees the escalated request.
      const list = await extList('token-admin');
      eq(list.statusCode, 200, 'list status');
      assert(list.body.requests.some((x) => x.id === req9 && x.status === 'escalated'), 'admin list shows the escalated request');
      const sup = await extPost('token-admin', { action: 'support-decide', requestId: req9, approve: true, note: 'tracking proves the delay' });
      eq(sup.statusCode, 200, 'support approve status'); eq(sup.body.request.status, 'support_approved', 'status support_approved');
      const after = (await orderRow(9)).ship_deadline_at;
      const gap = new Date(after).getTime() - new Date(before).getTime();
      eq(gap, 5 * D, 'deadline extended by exactly 5 days on support approval');
    });
    await test('API: reject -> escalate -> support rejection does NOT extend the deadline', async () => {
      const mk = await extPost('token-seller', { action: 'request', orderId: oid(10), days: 2, reason: 'courier late' });
      eq(mk.statusCode, 200, 'request status'); req10 = mk.body.request.id;
      const rej = await extPost('token-buyer', { action: 'decide', requestId: req10, approve: false });
      eq(rej.statusCode, 200, 'reject status');
      const esc = await extPost('token-seller', { action: 'escalate', requestId: req10, courierProofRef: 'REC-10', courierProofKind: 'receipt' });
      eq(esc.statusCode, 200, 'escalate status');
      const before = (await orderRow(10)).ship_deadline_at;
      const sup = await extPost('token-admin', { action: 'support-decide', requestId: req10, approve: false, note: 'proof not enough' });
      eq(sup.statusCode, 200, 'support reject status'); eq(sup.body.request.status, 'support_rejected', 'status support_rejected');
      const after = (await orderRow(10)).ship_deadline_at;
      eq(new Date(after).getTime(), new Date(before).getTime(), 'deadline unchanged on support rejection');
    });
    await test('API: decide by the seller is refused (403 not_a_party); support-decide by a non-admin is refused (403 not_admin)', async () => {
      // O2's request is closed; make a fresh one on O8 (shipped by the
      // ship test above) so the decide call has a pending request to hit.
      const mk = await extPost('token-seller', { action: 'request', orderId: oid(8), days: 1, reason: 'one more day' });
      eq(mk.statusCode, 200, 'fresh request status');
      const rid = mk.body.request.id;
      const bySeller = await extPost('token-seller', { action: 'decide', requestId: rid, approve: true });
      eq(bySeller.statusCode, 403, 'seller decide status'); eq(bySeller.body.error, 'not_a_party', 'seller decide code');
      const byNonAdmin = await extPost('token-buyer', { action: 'support-decide', requestId: rid, approve: true });
      eq(byNonAdmin.statusCode, 403, 'non-admin support status'); eq(byNonAdmin.body.error, 'not_admin', 'non-admin code');
      // Clean up: the buyer approves so no open request is left behind.
      const okDecide = await extPost('token-buyer', { action: 'decide', requestId: rid, approve: true });
      eq(okDecide.statusCode, 200, 'cleanup approve status');
    });
    await test('API: GET /api/orders?extensions=1 returns the caller\'s requests (mine, latest first)', async () => {
      const r = await extList('token-seller');
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      assert(Array.isArray(r.body.requests), 'requests array');
      assert(r.body.requests.length >= 4, 'at least the four requests the seller made, got ' + r.body.requests.length);
      assert(r.body.requests.every((x) => x.requestedByUid === SELLER || x.buyerUid === SELLER), 'only the caller\'s requests');
      const noToken = await call(orders, { method: 'GET', query: { extensions: '1' } });
      eq(noToken.statusCode, 401, 'no token is 401');
    });
  } catch (e) {
    console.log('API section error: ' + String((e && e.message) || e));
    failed++;
    failures.push('API section crashed: ' + String((e && e.message) || e));
  } finally {
    try { await cleanup(); } catch (_) {}
    try { await pool.end(); } catch (_) {}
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

  // Fake backend, answering like the real endpoints (gates enforced).
  const fake = { calls: [], extRequests: [], failNext: false };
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
    // PR #47/#64: dispute/verification evidence uploads to Blob first
    // (token from the API, then a PUT to the Blob control plane).
    if (String(url).indexOf('data:') === 0) return Promise.resolve({ ok: true, status: 200, blob: async () => ({}), json: async () => ({}), text: async () => '' });
    if (method === 'PUT' && u.hostname.indexOf('.blob.vercel-storage.com') >= 0) return ok({ url: String(url) + '/evidence.jpg' });
    if (method === 'POST' && body && (body.action === 'dispute-upload-token' || body.action === 'verification-upload-token')) {
      return ok({ ok: true, token: 'vercel_blob_client_fake', uploadUrl: 'https://store123.private.blob.vercel-storage.com/upload', apiVersion: '13' });
    }
    if (u.pathname === '/api/orders' && method === 'GET' && u.searchParams.get('extensions') === '1') return ok({ ok: true, requests: fake.extRequests });
    if (u.pathname === '/api/orders' && method === 'GET') return ok({ ok: true, orders: [] });
    if (u.pathname === '/api/listings' && method === 'GET') return ok({ ok: true, listings: [] });
    if (u.pathname === '/api/payments/sign' && method === 'POST') return ok({ ok: true, sig: 'sig-test', uid: SELLER });
    if (u.pathname === '/api/listings' && method === 'POST') {
      if (!body.photos || !body.photos.length || !body.videoUrl) return err(409, 'missing_listing_media');
      return ok({ ok: true, id: body.uuid, status: 'active', photoCount: body.photos.length });
    }
    if (u.pathname === '/api/orders' && method === 'POST' && body.action === 'open-dispute') {
      if (!body.photos || body.photos.length < 4 || body.photos.length > 6 || !body.video) return err(409, 'missing_dispute_evidence');
      return ok({ ok: true, disputeId: 'd3000000-0000-4000-8000-000000000001', deadlineAt: new Date(Date.now() + 72 * H).toISOString() });
    }
    if (u.pathname === '/api/orders' && method === 'POST' && body.action && body.action.indexOf('extension-') === 0) {
      if (body.action === 'extension-request') {
        const req = { id: 'e3000000-0000-4000-8000-000000000001', orderId: body.orderId, requestedByUid: SELLER, buyerUid: BUYER, days: body.days, reason: body.reason, status: 'pending', courierProofRef: null, courierProofKind: null, newShipDeadlineAt: null, createdAt: new Date().toISOString() };
        fake.extRequests = [req];
        return ok({ ok: true, request: req });
      }
      if (body.action === 'extension-decide') {
        const req = fake.extRequests.filter((x) => x.id === body.requestId)[0];
        if (!req) return err(404, 'extension_not_found');
        req.status = body.approve ? 'approved' : 'rejected';
        req.newShipDeadlineAt = body.approve ? new Date(Date.now() + 16 * D).toISOString() : null;
        return ok({ ok: true, request: req });
      }
      if (body.action === 'extension-escalate') {
        const req = fake.extRequests.filter((x) => x.id === body.requestId)[0];
        if (!req) return err(404, 'extension_not_found');
        req.status = 'escalated'; req.courierProofRef = body.courierProofRef; req.courierProofKind = body.courierProofKind;
        return ok({ ok: true, request: req });
      }
      if (body.action === 'extension-support-decide') {
        const req = fake.extRequests.filter((x) => x.id === body.requestId)[0];
        if (!req) return err(404, 'extension_not_found');
        req.status = body.approve ? 'support_approved' : 'support_rejected';
        return ok({ ok: true, request: req });
      }
      return err(400, 'bad_action');
    }
    if (u.pathname === '/api/orders' && method === 'POST') {
      if (body && body.action === 'sync-push') return ok({ ok: true, applied: (body.items || []).map((it) => ({ collection: it.collection, key: it.key })), skipped: [] });
      if (body && body.action === 'sync-pull') return ok({ ok: true, state: [], serverNow: Date.now() });
      return err(404, 'not_found');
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
      // jsdom has no scrollIntoView (the sell form calls it when an
      // error is shown) and no URL.createObjectURL / <video> metadata.
      window.Element.prototype.scrollIntoView = () => {};
      if (window.navigator && !window.navigator.geolocation) {
        Object.defineProperty(window.navigator, 'geolocation', { value: { getCurrentPosition: (okCb) => okCb({ coords: { latitude: 30, longitude: 31 } }) }, configurable: true });
      }
      // jsdom has no URL.createObjectURL and no real <video> metadata:
      // the duration the harness wants the <video> element to report.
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
  const toastText = () => { const el = document.getElementById('toast'); return el ? el.textContent : ''; };
  const setFiles = (inp, files) => {
    Object.defineProperty(inp, 'files', { value: files, configurable: true });
    inp.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  const videoFile = (name) => new window.File(['x'.repeat(100)], name || 'clip.mp4', { type: 'video/mp4' });
  const photoFile = (name) => new window.File(['y'.repeat(50)], name || 'photo.jpg', { type: 'image/jpeg' });
  const listingsPosts = () => fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/listings');

  // Sign in as the seller. authMethod 'pi' + sdk:true is what
  // piSessionOk() checks before a publish may proceed; interests: []
  // is what renderHome reads.
  window.profile = { name: 'Seller One', piUsername: 'seller1', piUid: SELLER, role: 'seller', authMethod: 'pi', interests: [] };
  window.piAuth = { uid: SELLER, username: 'seller1', sdk: true };
  window.piAccessToken = 'token-seller';
  window.lang = 'en';

  await test('UI: attachSellerVideoFile accepts a 12s clip', async () => {
    window.__testVideoDuration = 12;
    const out = await new Promise((resolve) => {
      window.attachSellerVideoFile(videoFile(), () => {}, (dataUrl, sec) => resolve({ dataUrl, sec }));
    });
    assert(out.dataUrl && out.dataUrl.indexOf('data:video/mp4;base64,') === 0, 'data URL returned');
    eq(out.sec, 12, 'duration 12 reported');
  });
  await test('UI: attachSellerVideoFile accepts an 8s clip (no minimum duration, 2026-12-01)', async () => {
    window.__testVideoDuration = 8;
    const out = await new Promise((resolve) => {
      window.attachSellerVideoFile(videoFile(), () => {}, (dataUrl, sec) => resolve({ dataUrl, sec }));
    });
    assert(out.dataUrl && out.dataUrl.indexOf('data:video/mp4;base64,') === 0, 'data URL returned for an 8s clip');
    eq(out.sec, 8, 'duration 8 reported');
    window.__testVideoDuration = 12;
  });
  await test('UI: readVideoDuration reports the mocked duration (and null is a pass, not a block)', async () => {
    const sec = await new Promise((resolve) => window.readVideoDuration(videoFile(), resolve));
    eq(sec, 12, 'duration 12');
    assert(window.videoDurationOk(null) === true, 'unknown duration passes on presence');
    /* videoDurationOk (15s max) still gates ADMIN/verification videos only — the listing video no longer uses it. */
    assert(window.videoDurationOk(9) === true, '9s passes — no minimum duration');
    assert(window.videoDurationOk(16) === false, '16s fails');
    assert(window.videoDurationOk(15) === true, '15s passes');
  });

  // ---- sell form ------------------------------------------------------------
  function fillSellForm() {
    q('#sell-title').value = 'Test Camera';
    q('#sell-price').value = '100';
    q('#sell-desc').value = 'A test camera';
    q('#sell-defects').value = 'None';
    const cat = q('#sell-cat'); cat.value = 'electronics';
    cat.dispatchEvent(new window.Event('change', { bubbles: true }));
    const grade = q('#x-grade'); if (grade) grade.value = 'good'; // listingPublishError requires a grade
    const gov = q('#sell-gov'); if (gov) gov.value = 'Cairo';
    const city = q('#sell-city'); if (city) city.value = 'Cairo';
  }
  window.listings = [];
  window.view = { name: 'sell' };
  window.renderView();
  await flush();
  await test('UI: sell form publish without a video shows the video-required error and posts nothing', async () => {
    fillSellForm();
    window.sellImageData = 'data:image/jpeg;base64,AAAAPHOTO';
    window.sellVideoData = null; window.sellVideoDurationSec = null;
    const before = listingsPosts().length;
    q('#sellForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    eq(listingsPosts().length, before, 'no POST to /api/listings');
    const errEl = q('#sell-error');
    assert(errEl && errEl.style.display !== 'none', 'error shown');
    assert(errEl.textContent.length > 0, 'error text non-empty: ' + errEl.textContent);
    assert(errEl.textContent.toLowerCase().indexOf('video') >= 0, 'the error is the video-required one, got: ' + errEl.textContent);
    assert(window.listings.length === 0, 'no listing was published locally');
  });
  await test('UI: sell form publish with a 12s video + photo posts to /api/listings', async () => {
    fillSellForm();
    window.sellImageData = 'data:image/jpeg;base64,AAAAPHOTO';
    window.__testVideoDuration = 12;
    setFiles(q('#sell-video-file'), [videoFile()]);
    await flush();
    assert(window.sellVideoData && window.sellVideoData.indexOf('data:video/mp4;base64,') === 0, 'video attached, sellVideoData set');
    eq(window.sellVideoDurationSec, 12, 'duration recorded');
    const before = listingsPosts().length;
    q('#sellForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    eq(listingsPosts().length, before, 'no immediate POST — the publish goes through the Sync Center outbox (PR #33)');
    await tick(2600); /* the outbox flushes automatically at +1.5s, no button press */
    eq(listingsPosts().length, before + 1, 'exactly one POST to /api/listings (automatic flush)');
    const post = listingsPosts()[listingsPosts().length - 1];
    assert(post.body.photos && post.body.photos.length >= 1, 'POST carries a photo');
    assert(post.body.videoUrl && post.body.videoUrl.indexOf('data:video/mp4;base64,') === 0, 'POST carries the video');
    assert(window.listings.length === 1, 'the listing was published locally');
  });
  await test('UI: a draft saves without media (gate is at publish only)', async () => {
    /* the previous publish test waited out the 900ms navigate-home timer,
       so the view is home now — go back to the sell form first. */
    window.view = { name: 'sell' };
    window.renderView();
    await flush();
    const beforePosts = listingsPosts().length;
    const beforeDrafts = (window.drafts || []).length;
    fillSellForm();
    window.sellImageData = null; window.sellVideoData = null; window.sellVideoDurationSec = null;
    click(q('#x-draft'));
    await flush();
    eq(listingsPosts().length, beforePosts, 'drafting posts nothing');
    eq((window.drafts || []).length, beforeDrafts + 1, 'one draft saved');
    const d = window.drafts[window.drafts.length - 1];
    assert(!d.videoUrl, 'draft has no video (allowed)');
  });

  // ---- home grid: badge + sunset --------------------------------------------
  window.listings = [
    { id: 11, uuid: 'c3000011-0000-4000-8000-000000000011', title: 'Video-less fresh', pricePi: 50, category: 'electronics', condition: 'used', sellerName: 'Seller One', sellerUid: SELLER, governorate: 'Cairo', city: 'Cairo', description: 'd', defects: 'None', createdAt: NOW - 10 * D, sharedPhoto: true, imageUrl: 'data:image/jpeg;base64,AAAAPHOTO' },
    { id: 12, uuid: 'c3000012-0000-4000-8000-000000000012', title: 'Video-less old', pricePi: 50, category: 'electronics', condition: 'used', sellerName: 'Seller One', sellerUid: SELLER, governorate: 'Cairo', city: 'Cairo', description: 'd', defects: 'None', createdAt: NOW - 40 * D, sharedPhoto: true, imageUrl: 'data:image/jpeg;base64,AAAAPHOTO' },
    { id: 13, uuid: 'c3000013-0000-4000-8000-000000000013', title: 'Demo no video', pricePi: 50, category: 'electronics', condition: 'used', sellerName: 'Seller One', sellerUid: SELLER, governorate: 'Cairo', city: 'Cairo', description: 'd', defects: 'None', createdAt: NOW - 40 * D, sharedPhoto: true, demo: true },
    { id: 14, uuid: 'c3000014-0000-4000-8000-000000000014', title: 'Video old', pricePi: 50, category: 'electronics', condition: 'used', sellerName: 'Seller One', sellerUid: SELLER, governorate: 'Cairo', city: 'Cairo', description: 'd', defects: 'None', createdAt: NOW - 40 * D, sharedPhoto: true, imageUrl: 'data:image/jpeg;base64,AAAAPHOTO', hasVideo: true, videoUrl: 'data:video/mp4;base64,AAAVIDEO' },
  ];
  // PR #66: seed/demo rows hide once a complete feed has arrived; this
  // grid test is the never-synced catalog, so clear the feed stamp.
  if (window.syncState) window.syncState.lastCompleteFeedAt = 0;
  window.view = { name: 'home' };
  window.renderView();
  await flush();
  await test('UI: home grid — video-less listing shows the No-video badge; demo shows none; sunset listing absent; video listing present', async () => {
    const txt = document.body.textContent;
    assert(txt.indexOf('Video-less fresh') >= 0, 'fresh video-less listing shown');
    assert(txt.indexOf('Video-less old') === -1, '40-day video-less listing hidden (sunset)');
    assert(txt.indexOf('Demo no video') >= 0, 'demo video-less listing shown (exempt)');
    assert(txt.indexOf('Video old') >= 0, '40-day video listing shown');
    const badges = qa('.pill-novideo');
    eq(badges.length, 1, 'exactly one No-video badge (the fresh video-less listing)');
    assert(badges[0].textContent.indexOf('video') >= 0 || badges[0].textContent.indexOf('فيديو') >= 0, 'badge names the missing video: ' + badges[0].textContent);
  });

  // ---- seller dashboard: sunset prompt + add-video ---------------------------
  window.view = { name: 'dashboard' };
  window.renderView();
  await flush();
  await test('UI: seller dashboard shows the sunset listing with the add-a-video prompt', async () => {
    const txt = document.body.textContent;
    assert(txt.indexOf('Video-less old') >= 0, 'the seller still sees their sunset listing in the dashboard');
    assert(q('[data-dash-addvideo]'), 'add-video input present on the sunset row');
  });
  await test('UI: attaching a video from the dashboard posts to /api/listings and clears the prompt', async () => {
    window.__testVideoDuration = 12;
    // Two sunset rows exist (11 and 12): address listing 12's input.
    const inp = q('[data-dash-addvideo="12"]');
    assert(inp, 'add-video input found for listing 12');
    const before = listingsPosts().length;
    setFiles(inp, [videoFile()]);
    await flush();
    eq(listingsPosts().length, before, 'no immediate POST — the video re-sync goes through the Sync Center outbox (PR #33)');
    await tick(2600); /* the outbox flushes automatically at +1.5s, no button press */
    eq(listingsPosts().length, before + 1, 'exactly one POST to /api/listings (automatic flush)');
    const post = listingsPosts()[listingsPosts().length - 1];
    assert(post.body.videoUrl && post.body.videoUrl.indexOf('data:video/mp4;base64,') === 0, 'POST carries the video');
    const l = window.listings.filter((x) => x.id === 12)[0];
    assert(l && l.videoUrl && l.videoUrl.indexOf('data:video/mp4;base64,') === 0, 'listing now carries the video');
    assert(!q('[data-dash-addvideo="12"]'), 'add-video input gone after the video is attached');
  });

  // ---- dispute form: counter, cap, evidence gate, server open ---------------
  function mkLocalOrder(id, status, serverId, extra) {
    return Object.assign({
      id, listingId: 11, listingTitle: 'Video-less fresh', paymentId: 'pay-local-' + id,
      createdAt: NOW - D, displayPrice: 102.6, buyerFee: 2.6, shippingPi: 0, taxPi: 0, totalPi: 102.6,
      status, trackingStage: status === 'delivered' ? 3 : 0, serverOrderId: serverId || null,
      buyerName: 'Buyer One', buyerUid: BUYER, sellerUid: SELLER, method: 'shipping',
      deliveredAt: status === 'delivered' ? NOW - D : null, releaseAt: status === 'delivered' ? NOW + 4 * D : null,
    }, extra || {});
  }
  const DORD1 = 'e3000001-0000-4000-8000-000000000001';
  const DORD2 = 'e3000002-0000-4000-8000-000000000002';
  window.profile = { name: 'Buyer One', piUsername: 'buyer1', piUid: BUYER, role: 'buyer', authMethod: 'pi', interests: [] };
  window.piAuth = { uid: BUYER, username: 'buyer1', sdk: true };
  window.orders = [mkLocalOrder(301, 'delivered', DORD1), mkLocalOrder(302, 'delivered', DORD2)];
  window.view = { name: 'orders' };
  window.renderView();
  await flush();
  await test('UI: dispute form counter starts at 0 / 6', async () => {
    assert(q('[data-toggledisp="301"]'), 'dispute toggle present on a delivered order');
    click(q('[data-toggledisp="301"]'));
    await flush();
    const c = q('#disp-pcount-301');
    assert(c, 'counter element exists');
    eq(c.textContent.trim(), '0 / 6', 'counter reads 0 / 6');
  });
  await test('UI: dispute photo cap is 6 (attaching 7 stores 6)', async () => {
    click(q('[data-toggledisp="302"]'));
    await flush();
    setFiles(q('#d-photos-302'), [photoFile('a.jpg'), photoFile('b.jpg'), photoFile('c.jpg'), photoFile('d.jpg'), photoFile('e.jpg'), photoFile('f.jpg'), photoFile('g.jpg')]);
    await flush();
    const st = window.dispFormState[302];
    assert(st && st.photos, 'form state has photos');
    eq(st.photos.length, 6, '7 attached photos capped at 6');
    eq(q('#disp-pcount-302').textContent.trim(), '6 / 6', 'counter reads 6 / 6');
  });
  await test('UI: dispute submit with 3 photos is blocked with the evidence-minimum error and no POST', async () => {
    setFiles(q('#d-photos-301'), [photoFile('a.jpg'), photoFile('b.jpg'), photoFile('c.jpg')]);
    await flush();
    eq(q('#disp-pcount-301').textContent.trim(), '3 / 6', 'counter reads 3 / 6');
    q('#d-reason-301').value = 'damaged item';
    q('#d-reason-301').dispatchEvent(new window.Event('input', { bubbles: true }));
    const before = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'open-dispute').length;
    click(q('[data-opendisp="301"]'));
    await flush();
    eq(fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'open-dispute').length, before, 'no POST to /api/orders (open-dispute)');
    const errEl = q('#disp-err-301');
    assert(errEl && errEl.style.display !== 'none' && errEl.textContent.length > 0, 'evidence-minimum error shown');
  });
  await test('UI: a 25s dispute video is accepted at attach (no duration limit)', async () => {
    window.__testVideoDuration = 25;
    setFiles(q('#d-video-301'), [videoFile()]);
    await flush();
    const st = window.dispFormState[301];
    assert(st.video && st.video.indexOf('data:video/mp4;base64,') === 0, '25s video stored');
    eq(st.videoDurationSec, 25, 'duration recorded');
    window.__testVideoDuration = 12;
  });
  await test('UI: 4 photos + 12s video posts to /api/orders (open-dispute) and the order becomes disputed', async () => {
    setFiles(q('#d-photos-301'), [photoFile('d.jpg')]);
    await flush();
    eq(q('#disp-pcount-301').textContent.trim(), '4 / 6', 'counter reads 4 / 6');
    setFiles(q('#d-video-301'), [videoFile()]);
    await flush();
    const st = window.dispFormState[301];
    assert(st.video && st.video.indexOf('data:video/mp4;base64,') === 0, '12s video stored');
    eq(st.videoDurationSec, 12, 'duration recorded');
    const before = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'open-dispute').length;
    click(q('[data-opendisp="301"]'));
    await flush();
    const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'open-dispute');
    eq(posts.length, before + 1, 'exactly one POST to /api/orders (open-dispute)');
    eq(posts[posts.length - 1].body.photos.length, 4, 'POST carries 4 photos');
    assert(posts[posts.length - 1].body.video, 'POST carries the video');
    eq(posts[posts.length - 1].body.orderId, DORD1, 'POST carries the server order id');
    const o = window.orders.filter((x) => x.id === 301)[0];
    eq(o.status, 'disputed', 'local order is disputed after the server confirms');
  });

  await test('UI: dispute attach accepts 25s / 2.5 MB video, rejects over 3 MB (dispute opts)', async () => {
    const dispOpts = { checkDuration: false, maxMB: 3, tooBigKey: 'xDisputeVideoTooBig' };
    /* Race fix (2026-12-01): the duration probe runs in parallel and never
       blocks done, so done's sec is best-effort — the duration is reported
       via onDuration (possibly after done). Assert it there, after a flush. */
    const attach = (file, dur) => new Promise((resolve) => {
      window.__testVideoDuration = dur;
      const rec = { sec: null };
      const o = Object.assign({}, dispOpts, { onDuration: (s) => { rec.sec = s; } });
      window.attachSellerVideoFile(file, () => {}, (dataUrl, sec) => resolve({ dataUrl, rec }), o);
    });
    const big = (mb) => new window.File(['x'.repeat(Math.round(mb * 1024 * 1024))], 'clip.mp4', { type: 'video/mp4' });
    const a25 = await attach(videoFile(), 25);
    assert(a25.dataUrl && a25.dataUrl.indexOf('data:video/mp4;base64,') === 0, '25s dispute video accepted');
    await flush();
    eq(a25.rec.sec, 25, '25s reported via onDuration');
    const a25mb = await attach(big(2.5), 25);
    assert(a25mb.dataUrl, '2.5 MB dispute video accepted (under the 3 MB cap)');
    const over = await attach(big(3.5), 25);
    eq(over.dataUrl, null, '3.5 MB dispute video rejected (over the 3 MB cap)');
    assert(toastText().indexOf('3 MB') >= 0, 'too-big toast names the 3 MB cap, got: ' + toastText());
    window.__testVideoDuration = 12;
  });
  await test('UI: listing attach accepts 20s and 60s videos, still rejects >3 MB (no duration limit)', async () => {
    const big = (mb) => new window.File(['x'.repeat(Math.round(mb * 1024 * 1024))], 'clip.mp4', { type: 'video/mp4' });
    const attachListing = (file, dur) => new Promise((resolve) => {
      window.__testVideoDuration = dur;
      const rec = { sec: null };
      window.attachSellerVideoFile(file, () => {}, (dataUrl, sec) => resolve({ dataUrl, rec }), { checkDuration: false, maxMB: 3, onDuration: (s) => { rec.sec = s; } });
    });
    const a20 = await attachListing(videoFile(), 20);
    assert(a20.dataUrl && a20.dataUrl.indexOf('data:video/mp4;base64,') === 0, '20s listing video accepted');
    await flush();
    eq(a20.rec.sec, 20, '20s reported via onDuration');
    const a60 = await attachListing(videoFile(), 60);
    assert(a60.dataUrl, '60s listing video accepted');
    await flush();
    eq(a60.rec.sec, 60, '60s reported via onDuration');
    const over = await attachListing(big(3.5), 25);
    eq(over.dataUrl, null, '3.5 MB listing video rejected (over the 3 MB cap)');
    assert(toastText().indexOf('3 MB') >= 0, 'too-big toast names the 3 MB cap, got: ' + toastText());
    /* default opts (no checkDuration:false) still enforce the 15s max for admin/verification videos */
    window.__testVideoDuration = 20;
    const adm = await new Promise((resolve) => {
      window.attachSellerVideoFile(videoFile(), () => {}, (dataUrl, sec) => resolve({ dataUrl, sec }));
    });
    eq(adm.dataUrl, null, 'no data URL for a 20s video under the default (admin/verification) rule');
    assert(toastText().indexOf('too long') >= 0, 'duration toast says the video is too long, got: ' + toastText());
    window.__testVideoDuration = 12;
  });
  await test('UI: dispute submit accepts a 25s video (no duration gate at submit)', async () => {
    const DORD3 = 'e3000004-0000-4000-8000-000000000004';
    window.orders = window.orders.concat([mkLocalOrder(304, 'delivered', DORD3)]);
    window.view = { name: 'orders' };
    window.renderView();
    await flush();
    click(q('[data-toggledisp="304"]'));
    await flush();
    setFiles(q('#d-photos-304'), [photoFile('a.jpg'), photoFile('b.jpg'), photoFile('c.jpg'), photoFile('d.jpg')]);
    await flush();
    eq(q('#disp-pcount-304').textContent.trim(), '4 / 6', 'counter reads 4 / 6');
    q('#d-reason-304').value = 'damaged item';
    q('#d-reason-304').dispatchEvent(new window.Event('input', { bubbles: true }));
    window.__testVideoDuration = 25;
    setFiles(q('#d-video-304'), [videoFile()]);
    await flush();
    const st = window.dispFormState[304];
    assert(st.video, '25s video stored on the fresh order');
    const before = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'open-dispute').length;
    click(q('[data-opendisp="304"]'));
    await flush();
    const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'open-dispute');
    eq(posts.length, before + 1, 'exactly one POST to /api/orders (open-dispute)');
    eq(posts[posts.length - 1].body.orderId, DORD3, 'POST carries the server order id');
    const o = window.orders.filter((x) => x.id === 304)[0];
    eq(o.status, 'disputed', 'local order is disputed after the server confirms');
    window.__testVideoDuration = 12;
  });
  await test('UI: downscalePhotoFile re-encodes a big photo through the canvas path', async () => {
    const origCIB = window.createImageBitmap;
    const origGC = window.HTMLCanvasElement.prototype.getContext;
    const origTDU = window.HTMLCanvasElement.prototype.toDataURL;
    window.createImageBitmap = async () => ({ width: 2000, height: 1500, close() {} });
    window.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {} });
    window.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,FAKEDOWNSCALED';
    try {
      const bigPhoto = new window.File(['z'.repeat(3 * 1024 * 1024)], 'big.jpg', { type: 'image/jpeg' });
      const out = await new Promise((resolve) => window.downscalePhotoFile(bigPhoto, resolve));
      eq(out, 'data:image/jpeg;base64,FAKEDOWNSCALED', 'big photo returns the downscaled data URL');
    } finally {
      if (origCIB === undefined) delete window.createImageBitmap; else window.createImageBitmap = origCIB;
      window.HTMLCanvasElement.prototype.getContext = origGC;
      window.HTMLCanvasElement.prototype.toDataURL = origTDU;
    }
  });

  // ---- extension UI: seller asks, buyer decides ------------------------------
  const XORD = 'e3000003-0000-4000-8000-000000000003';
  window.profile = { name: 'Seller One', piUsername: 'seller1', piUid: SELLER, role: 'seller', authMethod: 'pi', interests: [] };
  window.piAuth = { uid: SELLER, username: 'seller1', sdk: true };
  fake.extRequests = [];
  window.orders = [mkLocalOrder(303, 'shipped', XORD, { shippedAt: NOW - H, shipDeadlineAt: NOW + 13 * D, trackingStage: 1 })];
  window.view = { name: 'orders' };
  window.renderView();
  await flush();
  await test('UI: a shipped server order shows the ship deadline + request-extra-time button', async () => {
    assert(q('[data-extreq="303"]'), 'request-extra-time button present');
    const card = q('[data-extreq="303"]').closest('.ordercard') || document.body;
    assert(card.textContent.indexOf('202') >= 0, 'a deadline date is shown on the card');
  });
  await test('UI: requesting extra time posts {action:extension-request, days, reason} and shows pending', async () => {
    click(q('[data-extreq="303"]'));
    await flush();
    const form = q('#extform-303');
    assert(form && form.style.display !== 'none', 'request form opens');
    q('#ext-days-303').value = '3';
    q('#ext-reason-303').value = 'Courier delay';
    const before = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'extension-request').length;
    click(q('[data-extsubmit="303"]'));
    await flush();
    const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'extension-request');
    eq(posts.length, before + 1, 'exactly one POST to /api/orders (extension-request)');
    eq(posts[posts.length - 1].body.action, 'extension-request', 'POST action');
    eq(posts[posts.length - 1].body.orderId, XORD, 'POST orderId');
    eq(posts[posts.length - 1].body.days, 3, 'POST days');
    eq(posts[posts.length - 1].body.reason, 'Courier delay', 'POST reason');
    assert(document.body.textContent.indexOf('pending') >= 0 || qa('[data-extreq="303"]').length === 0, 'pending state shown (request button gone)');
  });
  await test('UI: the buyer sees approve/reject on the incoming pending request and approving posts decide', async () => {
    window.profile = { name: 'Buyer One', piUsername: 'buyer1', piUid: BUYER, role: 'buyer', authMethod: 'pi', interests: [] };
    window.piAuth = { uid: BUYER, username: 'buyer1', sdk: true };
    window.renderView();
    await flush();
    assert(q('[data-extdecide="303"][data-approve="1"]'), 'approve button present for the buyer');
    assert(q('[data-extdecide="303"][data-approve="0"]'), 'reject button present for the buyer');
    const before = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'extension-decide').length;
    click(q('[data-extdecide="303"][data-approve="1"]'));
    await flush();
    const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'extension-decide');
    eq(posts.length, before + 1, 'exactly one POST to /api/orders (extension-decide)');
    eq(posts[posts.length - 1].body.action, 'extension-decide', 'POST action');
    eq(posts[posts.length - 1].body.approve, true, 'POST approve true');
    const o = window.orders.filter((x) => x.id === 303)[0];
    assert(o.shipDeadlineAt && o.shipDeadlineAt > NOW + 13 * D, 'local shipDeadlineAt extended after approval');
  });

  try { window.close(); } catch (_) {}
}

// ---------------------------------------------------------------------------
// Runner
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
