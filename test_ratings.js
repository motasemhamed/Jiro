// Jiro — F11 ratings + public reputation verification harness.
// Run: node test_ratings.js  (from workspace/your_files/jiro-payment-deploy)
//
// What it proves (design §8.1 + task verification list):
//  A. API (api/ratings.js, real handler + real Postgres):
//     - both sides can rate after a completed deal (released / resolved_partial)
//     - exactly one rating per order per side (second POST -> 409 already_rated)
//     - no edit after submit (there is no update route; a repeat POST is refused)
//     - rating blocked on refunded / cancelled / not-yet-completed orders (422)
//     - deadline enforced: rating after the window is refused (422 rating_window_closed)
//     - §2.4 grace: a deal completed by auto-release at the window end still
//       has 24h to rate; after completed_at + 24h the window is closed
//     - open reveal: a submitted rating is visible immediately in GET ?uid=
//     - public profile aggregates: averages per role, deals, disputes split
//       (won/lost/open, partial counts for neither), seriousness %, tier
//     - auth + validation: 401 without/invalid token, 403 non-party,
//       400 bad stars / comment > 300 chars, 404 unknown order
//  B. Frontend (real index.html booted in jsdom, fetch mocked):
//     - rating form appears on completed order cards (5 stars, chips, note, submit)
//     - submit posts the right body and the card becomes read-only "You rated ★N"
//     - no form on refunded / cancelled / delivered orders or orders without a server id
//     - window-closed order shows no form
//     - product trust line and shop banner show the server stars; shop shows latest ratings
//     - admin users tab shows server stars + disputes won/lost/open
//
// API section guards (same as test_db_regression.js): runs ONLY with
// TEST_DATABASE_URL set, and refuses a non-Neon URL unless
// TEST_ALLOW_NON_NEON=1. It NEVER reads DATABASE_URL. The suite creates
// only its own throwaway rows (fixed test UUIDs) and deletes them in `finally`.
//
// Fidelity note: the Neon serverless HTTP/WebSocket driver cannot talk to
// a local Postgres (verified: fetch failed / WS failed), so the API section
// swaps ONLY the driver: the real handler runs against a pg-backed fake of
// api/payments/_db.js with the identical query/queryOne/withTx shapes and
// the identical SQL, and lib.piGetMe is stubbed per test token. Everything
// else — handler code, SQL, state machine, deadline math — is the real code.
//
// The frontend section needs jsdom: it tries require('jsdom'), then
// /tmp/harness/node_modules/jsdom, and SKIPS (never passes) when missing.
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
const NOBODY = '44444444-4444-4444-8444-444444444444';
const LISTING = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LISTING2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TOKENS = {
  'token-buyer': { uid: BUYER, username: 'buyer1' },
  'token-seller': { uid: SELLER, username: 'seller1' },
  'token-stranger': { uid: STRANGER, username: 'stranger1' },
};
function oid(n) { return 'c0000000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'b0000000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
const NOW = Date.now();
const H = 3600 * 1000, D = 24 * H;
const iso = (ms) => new Date(ms).toISOString();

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
  process.env.DATABASE_URL = TEST_URL; // lib.dbEnabled() + handler guard, process only

  // Fake _db.js with the identical shapes, backed by pg (see header note).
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
  };
  const dbPath = require.resolve(SITE + '/api/payments/_db.js');
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
  const lib = require(SITE + '/api/payments/_lib.js');
  lib.piGetMe = async (token) => TOKENS[token] || null;
  const handler = require(SITE + '/api/ratings.js');

  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      // A fresh client IP per call: the 30/min per-IP limit is real, and
      // the suite makes more than 30 calls — sharing one IP would 429.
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
  const getUid = (uid) => call({ method: 'GET', query: { uid } });
  const getListing = (listingId) => call({ method: 'GET', query: { listingId } });
  const getOrder = (token, orderId) => call({ method: 'GET', token, query: { orderId } });

  // ---- seed ---------------------------------------------------------------
  async function seed() {
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER, 'buyer1', 'Buyer One', false, SELLER, 'seller1', 'Seller One', true, STRANGER, 'stranger1', 'Stranger One', false]);
    await pool.query('INSERT INTO listings (id, seller_uid, title, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,100,102,$4,1,true), ($5,$6,$7,50,52.5,$8,1,true) ON CONFLICT (id) DO NOTHING',
      [LISTING, SELLER, 'Test Camera', 'testnet', LISTING2, SELLER, 'Test Lens', 'testnet']);
    const mkOrder = async (n, status, opts) => {
      const o = Object.assign({ releaseAt: null, deliveredAt: null, completedAt: null, completedTo: 'released', buyer: BUYER, seller: SELLER, listing: LISTING }, opts || {});
      await pool.query(
        'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, release_at, delivered_at) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
        [orow(n), oid(n), o.buyer, o.seller, o.listing, status, 'testnet', 'pay-test-' + n, 102.6, 98, o.releaseAt ? iso(o.releaseAt) : null, o.deliveredAt ? iso(o.deliveredAt) : null]);
      if (o.completedAt) {
        await pool.query("INSERT INTO order_events (order_id, from_status, to_status, actor_uid, actor_role, created_at) VALUES ($1,'delivered',$2,$3,'system',$4) ON CONFLICT DO NOTHING",
          [orow(n), o.completedTo, o.buyer, iso(o.completedAt)]);
      }
    };
    await mkOrder(1, 'released', { releaseAt: NOW + 4 * D, deliveredAt: NOW - D, completedAt: NOW - H });
    await mkOrder(2, 'refunded', { releaseAt: NOW - D, deliveredAt: NOW - 2 * D, completedAt: NOW - D, completedTo: 'refunded' });
    await mkOrder(3, 'cancelled', {});
    await mkOrder(4, 'delivered', { releaseAt: NOW + 5 * D, deliveredAt: NOW - H });
    await mkOrder(5, 'released', { releaseAt: NOW - 10 * D, deliveredAt: NOW - 11 * D, completedAt: NOW - 10 * D });
    await mkOrder(6, 'released', { releaseAt: NOW - 2 * H, deliveredAt: NOW - 3 * D, completedAt: NOW - 2 * H }); // auto-release at window end -> grace
    await mkOrder(7, 'released', { releaseAt: NOW - 25 * H, deliveredAt: NOW - 3 * D, completedAt: NOW - 25 * H }); // grace expired
    await mkOrder(8, 'resolved_partial', { releaseAt: NOW + 4 * D, deliveredAt: NOW - D, completedAt: NOW - H, completedTo: 'resolved_partial' });
    await mkOrder(10, 'released', { releaseAt: NOW + 4 * D, deliveredAt: NOW - D, completedAt: NOW - H });
    // Profile fixtures for SELLER: O9a/O9b rated as seller (5, 4), O9c rated as buyer (3).
    await mkOrder(91, 'released', { releaseAt: NOW + 4 * D, deliveredAt: NOW - D, completedAt: NOW - H, listing: LISTING });
    await mkOrder(92, 'released', { releaseAt: NOW + 4 * D, deliveredAt: NOW - D, completedAt: NOW - 2 * H, listing: LISTING2 });
    await mkOrder(93, 'released', { releaseAt: NOW + 4 * D, deliveredAt: NOW - D, completedAt: NOW - 3 * H, buyer: SELLER, seller: BUYER, listing: LISTING });
    await pool.query(
      'INSERT INTO ratings (order_id, rater_uid, ratee_uid, role, stars, comment, created_at) VALUES ' +
      "($1,$2,$3,'buyer_rates_seller',5,'Great seller', $4), " +
      "($5,$2,$3,'buyer_rates_seller',4,'Good', $6), " +
      "($7,$8,$9,'seller_rates_buyer',3,'Slow to confirm', $10) " +
      'ON CONFLICT (order_id, rater_uid) DO NOTHING',
      [orow(91), BUYER, SELLER, iso(NOW - 30 * 60000), orow(92), iso(NOW - 2 * H), orow(93), BUYER, SELLER, iso(NOW - 3 * H)]);
    // Dispute fixtures for SELLER: D1 release (won), D2 refund (lost), D3 open, D4 partial (neither).
    const mkDisputeOrder = async (n, status) => {
      await pool.query(
        'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING',
        [orow(100 + n), oid(100 + n), BUYER, SELLER, LISTING, status, 'testnet', 'pay-test-d' + n, 102.6, 98]);
    };
    await mkDisputeOrder(1, 'released');
    await mkDisputeOrder(2, 'refunded');
    await mkDisputeOrder(3, 'dispute_open');
    await mkDisputeOrder(4, 'resolved_partial');
    await pool.query(
      'INSERT INTO disputes (order_id, opened_by_uid, reason, status, decision, decided_by_uid, deadline_at, decided_at, decision_release_pi, decision_refund_pi) VALUES ' +
      "($1,$2,'damaged','decided','release',$3, $4, $5, NULL, NULL), " +
      "($6,$2,'not as described','decided','refund',$3, $4, $5, NULL, NULL), " +
      "($7,$2,'late','open',NULL,NULL, $4, NULL, NULL, NULL), " +
      "($8,$2,'partial damage','decided','partial',$3, $4, $5, 50, 52.6) " +
      'ON CONFLICT DO NOTHING',
      [orow(101), BUYER, SELLER, iso(NOW + D), iso(NOW - H), orow(102), orow(103), orow(104)]);
  }
  async function cleanup() {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8, 10, 91, 92, 93, 101, 102, 103, 104].map(orow);
    await pool.query('DELETE FROM ratings WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM disputes WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM orders WHERE id = ANY($1)', [ids]);
    await pool.query('DELETE FROM listings WHERE id = ANY($1)', [[LISTING, LISTING2]]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER, SELLER, STRANGER]]);
  }

  try {
    await cleanup();
    await seed();

    await test('API: buyer can rate a released order (5 stars, buyer_rates_seller)', async () => {
      const r = await post('token-buyer', { orderId: oid(1), stars: 5, comment: 'Excellent' });
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      eq(r.body.rating.stars, 5, 'stars'); eq(r.body.rating.role, 'buyer_rates_seller', 'role');
      eq(r.body.rating.rateeUid, SELLER, 'ratee');
    });
    await test('API: seller can rate the same completed order (other side)', async () => {
      const r = await post('token-seller', { orderId: oid(1), stars: 4, comment: 'Paid on time' });
      eq(r.statusCode, 200, 'status'); eq(r.body.rating.role, 'seller_rates_buyer', 'role');
      eq(r.body.rating.rateeUid, BUYER, 'ratee');
    });
    await test('API: second rating by the same side is refused (409 already_rated)', async () => {
      const r = await post('token-buyer', { orderId: oid(1), stars: 3, comment: 'Changed my mind' });
      eq(r.statusCode, 409, 'status'); eq(r.body.error, 'already_rated', 'code');
    });
    await test('API: rating a resolved_partial order is allowed', async () => {
      const r = await post('token-buyer', { orderId: oid(8), stars: 4, comment: '' });
      eq(r.statusCode, 200, 'status');
    });
    await test('API: rating a refunded order is refused (422 order_not_completed)', async () => {
      const r = await post('token-buyer', { orderId: oid(2), stars: 1, comment: '' });
      eq(r.statusCode, 422, 'status'); eq(r.body.error, 'order_not_completed', 'code');
    });
    await test('API: rating a cancelled order is refused (422)', async () => {
      const r = await post('token-buyer', { orderId: oid(3), stars: 1, comment: '' });
      eq(r.statusCode, 422, 'status'); eq(r.body.error, 'order_not_completed', 'code');
    });
    await test('API: rating a delivered (not completed) order is refused (422)', async () => {
      const r = await post('token-buyer', { orderId: oid(4), stars: 5, comment: '' });
      eq(r.statusCode, 422, 'status'); eq(r.body.error, 'order_not_completed', 'code');
    });
    await test('API: rating after the window closed is refused (422 rating_window_closed)', async () => {
      const r = await post('token-buyer', { orderId: oid(5), stars: 5, comment: '' });
      eq(r.statusCode, 422, 'status'); eq(r.body.error, 'rating_window_closed', 'code');
    });
    await test('API: §2.4 grace — auto-release at the window end still allows rating within 24h', async () => {
      const r = await post('token-buyer', { orderId: oid(6), stars: 5, comment: 'Just in time' });
      eq(r.statusCode, 200, 'status');
    });
    await test('API: §2.4 grace expired — completed_at + 24h passed, rating refused', async () => {
      const r = await post('token-buyer', { orderId: oid(7), stars: 5, comment: '' });
      eq(r.statusCode, 422, 'status'); eq(r.body.error, 'rating_window_closed', 'code');
    });
    await test('API: non-party cannot rate (403 not_a_party)', async () => {
      const r = await post('token-stranger', { orderId: oid(10), stars: 5, comment: '' });
      eq(r.statusCode, 403, 'status'); eq(r.body.error, 'not_a_party', 'code');
    });
    await test('API: invalid stars rejected (0, 6, 2.5, "5")', async () => {
      for (const s of [0, 6, 2.5, '5', null]) {
        const r = await post('token-buyer', { orderId: oid(10), stars: s, comment: '' });
        eq(r.statusCode, 400, 'status for stars=' + JSON.stringify(s)); eq(r.body.error, 'invalid_stars', 'code');
      }
    });
    await test('API: comment over 300 chars rejected (400 comment_too_long)', async () => {
      const r = await post('token-buyer', { orderId: oid(10), stars: 5, comment: 'x'.repeat(301) });
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'comment_too_long', 'code');
    });
    await test('API: comment of exactly 300 chars is accepted', async () => {
      const r = await post('token-buyer', { orderId: oid(10), stars: 5, comment: 'y'.repeat(300) });
      eq(r.statusCode, 200, 'status');
    });
    await test('API: POST without a token is 401; bad token is 401; unknown order is 404', async () => {
      const r1 = await post(null, { orderId: oid(10), stars: 5, comment: '' });
      eq(r1.statusCode, 401, 'missing token');
      const r2 = await post('token-nope', { orderId: oid(10), stars: 5, comment: '' });
      eq(r2.statusCode, 401, 'bad token');
      const r3 = await post('token-buyer', { orderId: oid(999), stars: 5, comment: '' });
      eq(r3.statusCode, 404, 'unknown order'); eq(r3.body.error, 'order_not_found', 'code');
    });
    await test('API: GET orderId state — canRate true before rating, myRating after', async () => {
      const before = await getOrder('token-seller', oid(10));
      eq(before.statusCode, 200, 'status'); eq(before.body.canRate, true, 'canRate before');
      eq(before.body.myRating, null, 'myRating before');
      const after = await getOrder('token-buyer', oid(10));
      eq(after.body.canRate, false, 'canRate after'); eq(after.body.reason, 'already_rated', 'reason');
      eq(after.body.myRating.stars, 5, 'myRating stars');
    });
    await test('API: GET orderId state — window_closed / not_completed reasons', async () => {
      const w = await getOrder('token-buyer', oid(5));
      eq(w.body.canRate, false, 'canRate'); eq(w.body.reason, 'window_closed', 'reason');
      const n = await getOrder('token-buyer', oid(4));
      eq(n.body.canRate, false, 'canRate'); eq(n.body.reason, 'not_completed', 'reason');
    });
    await test('API: GET orderId state — non-party is 403, unknown is 404', async () => {
      const r1 = await getOrder('token-stranger', oid(10));
      eq(r1.statusCode, 403, 'non-party');
      const r2 = await getOrder('token-buyer', oid(999));
      eq(r2.statusCode, 404, 'unknown');
    });
    await test('API: open reveal — the new rating is visible immediately in GET ?uid=', async () => {
      const r = await getUid(SELLER);
      eq(r.statusCode, 200, 'status');
      const five = r.body.profile.latest.filter((x) => x.stars === 5 && x.comment === 'Excellent');
      eq(five.length, 1, 'the just-submitted 5-star rating is in latest');
    });
    await test('API: public profile aggregates are correct (per-role averages, deals, disputes, seriousness, tier)', async () => {
      const r = await getUid(SELLER);
      const p = r.body.profile;
      // As seller: O91 (5), O92 (4), O1 (5), O8 (4), O6 (5), O10 (5) = 28/6 -> 4.7.
      eq(p.stars.asSeller.avg, 4.7, 'asSeller avg'); eq(p.stars.asSeller.count, 6, 'asSeller count');
      eq(p.stars.asBuyer.avg, 3, 'asBuyer avg'); eq(p.stars.asBuyer.count, 1, 'asBuyer count');
      // Overall: (5+4+5+4+5+5+3)/7 = 31/7 -> 4.4.
      eq(p.stars.overall.avg, 4.4, 'overall avg'); eq(p.stars.overall.count, 7, 'overall count');
      // Deals: 15 orders where SELLER is a party and not cancelled; 9 released.
      eq(p.deals.total, 15, 'deals total'); eq(p.deals.successful, 9, 'deals successful');
      eq(p.seriousness, 60, 'seriousness (9/15)');
      eq(p.disputes.total, 4, 'disputes total'); eq(p.disputes.won, 1, 'won');
      eq(p.disputes.lost, 1, 'lost'); eq(p.disputes.open, 1, 'open');
      eq(p.tier, 'dispute_history', 'tier (4 disputes >= 3)');
      eq(p.verified, true, 'verified flag');
      eq(p.name, 'seller1', 'name');
      eq(p.latest.length, 7, 'latest has all 7 ratings');
      eq(p.latest[0].stars, 5, 'latest is newest first (O10, submitted last)');
      eq(p.latest[0].raterName, '@buyer1', 'rater name is role + username');
      eq(p.latest[0].listingTitle, 'Test Camera', 'listing title');
      eq(p.latest[0].comment.length, 300, 'newest rating comment is the 300-char one');
    });
    await test('API: public profile for a uid with no history returns empty aggregates (never invented)', async () => {
      const r = await getUid(NOBODY);
      eq(r.statusCode, 200, 'status');
      const p = r.body.profile;
      eq(p.stars.overall.avg, null, 'overall avg null'); eq(p.stars.overall.count, 0, 'count 0');
      eq(p.deals.total, 0, 'deals 0'); eq(p.seriousness, null, 'seriousness null');
      eq(p.disputes.total, 0, 'disputes 0'); eq(p.latest.length, 0, 'latest empty');
      eq(p.name, null, 'name null');
    });
    await test('API: GET ?uid= with a bad uid is 400; GET with neither param is 400', async () => {
      const r1 = await getUid('not-a-uuid');
      eq(r1.statusCode, 400, 'bad uid');
      const r2 = await call({ method: 'GET', query: {} });
      eq(r2.statusCode, 400, 'no params');
    });
    await test('API: GET ?listingId= returns only buyer-side reviews for that listing, newest first (PR #32)', async () => {
      const r = await getListing(LISTING);
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok');
      eq(r.body.count, 5, 'five buyer reviews for Test Camera');
      eq(r.body.average, 4.8, 'average 24/5');
      eq(r.body.reviews.length, 5, 'five rows');
      eq(r.body.reviews[0].comment.length, 300, 'newest first (the 300-char rating posted last)');
      eq(r.body.reviews[4].comment, 'Great seller', 'oldest is the seeded 5-star review');
      assert(r.body.reviews.every((x) => x.stars >= 1 && x.stars <= 5), 'stars in range');
      assert(r.body.reviews.every((x) => x.raterName === '@buyer1'), 'all raters are the buyer');
      assert(!r.body.reviews.some((x) => x.comment === 'Slow to confirm' || x.comment === 'Paid on time'), 'seller-side ratings are excluded');
    });
    await test('API: GET ?listingId= for the second listing returns only its own review (PR #32)', async () => {
      const r = await getListing(LISTING2);
      eq(r.statusCode, 200, 'status');
      eq(r.body.count, 1, 'one review'); eq(r.body.average, 4, 'average 4');
      eq(r.body.reviews[0].comment, 'Good', 'the review');
      eq(r.body.reviews[0].raterName, '@buyer1', 'rater');
    });
    await test('API: GET ?listingId= for a listing with no reviews returns an empty list, never invented (PR #32)', async () => {
      const r = await getListing('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
      eq(r.statusCode, 200, 'status');
      eq(r.body.count, 0, 'count 0'); eq(r.body.average, null, 'average null');
      eq(r.body.reviews.length, 0, 'reviews empty');
    });
    await test('API: GET ?listingId= with a bad id is 400 (PR #32)', async () => {
      const r = await getListing('not-a-uuid');
      eq(r.statusCode, 400, 'status'); eq(r.body.error, 'bad_listing_id', 'code');
    });
  } finally {
    try { await cleanup(); } catch (e) { console.log('cleanup warning: ' + String(e.message)); }
    try { await pool.end(); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// Section B — frontend tests (real index.html in jsdom, fetch mocked)
// ---------------------------------------------------------------------------
async function runFrontendSection() {
  let JSDOM;
  try { ({ JSDOM } = require('jsdom')); }
  catch (e) {
    try { ({ JSDOM } = require(__dirname + '/harness-deps/node_modules/jsdom')); }
    catch (e2) { console.log('SKIP  frontend section: jsdom not found (npm install jsdom).'); skipped++; return; }
  }
  const html = fs.readFileSync(HTML_PATH, 'utf-8');

  // Fake ratings server, answering exactly like api/ratings.js.
  const fake = { calls: [], orderState: {}, profile: {} };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    fake.calls.push({ method, path: u.pathname + u.search, body });
    const ok = (obj) => Promise.resolve({ ok: true, status: 200, json: async () => obj });
    const err = (status, code) => Promise.resolve({ ok: false, status, json: async () => ({ ok: false, code }) });
    if (u.pathname === '/api/ratings' && method === 'GET' && u.searchParams.get('orderId')) {
      const st = fake.orderState[u.searchParams.get('orderId')];
      if (!st) return err(404, 'order_not_found');
      return ok({ ok: true, orderId: u.searchParams.get('orderId'), status: st.status, canRate: st.canRate, reason: st.reason || null, deadlineAt: st.deadlineAt || null, completedAt: null, myRating: st.myRating || null });
    }
    if (u.pathname === '/api/ratings' && method === 'GET' && u.searchParams.get('uid')) {
      const p = fake.profile[u.searchParams.get('uid')];
      if (!p) return ok({ ok: true, profile: { uid: u.searchParams.get('uid'), name: null, verified: false, memberSince: null, stars: { overall: { avg: null, count: 0 }, asSeller: { avg: null, count: 0 }, asBuyer: { avg: null, count: 0 } }, deals: { total: 0, successful: 0 }, seriousness: null, tier: 'hesitant', disputes: { total: 0, won: 0, lost: 0, open: 0 }, latest: [] } });
      return ok({ ok: true, profile: p });
    }
    if (u.pathname === '/api/ratings' && method === 'POST') {
      const st = fake.orderState[body.orderId];
      if (!st) return err(404, 'order_not_found');
      if (st.myRating) return err(409, 'already_rated');
      if (!st.canRate) return err(422, st.reason || 'order_not_completed');
      st.myRating = { stars: body.stars, comment: body.comment || '', createdAt: new Date().toISOString() };
      st.canRate = false; st.reason = 'already_rated';
      return ok({ ok: true, rating: { orderId: body.orderId, stars: body.stars, comment: body.comment || '', role: 'buyer_rates_seller', rateeUid: SELLER, createdAt: st.myRating.createdAt } });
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

  // Sign in as the buyer.
  window.profile = { name: 'Buyer One', piUsername: 'buyer1', piUid: BUYER, role: 'buyer' };
  window.piAuth = { uid: BUYER, username: 'buyer1' };
  window.piAccessToken = 'token-buyer';

  window.listings = [{
    id: 1, title: 'Test Camera', pricePi: 100, category: 'electronics', condition: 'used',
    sellerName: 'Seller One', sellerUid: SELLER, governorate: 'Cairo', city: 'Cairo',
    description: 'A test camera', defects: 'None', createdAt: NOW - D, sharedPhoto: true,
  }];
  function mkLocalOrder(id, status, serverId) {
    return {
      id, listingId: 1, listingTitle: 'Test Camera', paymentId: 'pay-local-' + id,
      createdAt: NOW - D, displayPrice: 102.6, buyerFee: 2.6, shippingPi: 0, taxPi: 0, totalPi: 102.6,
      status, trackingStage: (status === 'released' || status === 'partial_refund' || status === 'delivered') ? 3 : 0,
      serverOrderId: serverId || null, buyerName: 'Buyer One', buyerUid: BUYER, method: 'delivery',
      deliveredAt: NOW - D, releaseAt: NOW + 4 * D,
    };
  }
  const S1 = 'f0000001-0000-4000-8000-000000000001'; // released, rateable
  const S2 = 'f0000002-0000-4000-8000-000000000002'; // released, window closed
  const S3 = 'f0000003-0000-4000-8000-000000000003'; // released, already rated by me
  fake.orderState[S1] = { status: 'released', canRate: true, reason: null, deadlineAt: iso(NOW + 4 * D), myRating: null };
  fake.orderState[S2] = { status: 'released', canRate: false, reason: 'window_closed', deadlineAt: iso(NOW - D), myRating: null };
  fake.orderState[S3] = { status: 'released', canRate: false, reason: 'already_rated', deadlineAt: iso(NOW + 4 * D), myRating: { stars: 4, comment: 'Good', createdAt: iso(NOW - H) } };
  fake.profile[SELLER] = {
    uid: SELLER, name: 'seller1', verified: true, memberSince: iso(NOW - 30 * D),
    stars: { overall: { avg: 4.5, count: 2 }, asSeller: { avg: 4.5, count: 2 }, asBuyer: { avg: null, count: 0 } },
    deals: { total: 10, successful: 9 }, seriousness: 90, tier: 'excellent',
    disputes: { total: 2, won: 1, lost: 0, open: 1 },
    latest: [
      { stars: 5, comment: 'Great seller', role: 'buyer_rates_seller', raterRole: 'buyer', raterName: '@buyer1', listingTitle: 'Test Camera', at: iso(NOW - H) },
      { stars: 4, comment: '', role: 'buyer_rates_seller', raterRole: 'buyer', raterName: '@buyer2', listingTitle: 'Test Lens', at: iso(NOW - 2 * H) },
    ],
  };

  window.orders = [
    mkLocalOrder(101, 'released', S1),
    mkLocalOrder(102, 'refunded', null),
    mkLocalOrder(103, 'cancelled', null),
    mkLocalOrder(104, 'delivered', null),
    mkLocalOrder(102, 'released', null), // completed but no server id -> no form
    mkLocalOrder(106, 'released', S2),
    mkLocalOrder(107, 'released', S3),
  ];
  window.view = { name: 'orders' };
  window.renderView();
  await flush();

  await test('UI: rating form appears on a completed order (5 stars, chips, note, submit)', async () => {
    const box = document.getElementById('ratebox-101');
    assert(box, 'ratebox-101 exists');
    eq(qa('[data-rate-star]', box).length, 5, '5 star buttons');
    assert(q('[data-rate-submit]', box), 'submit button exists');
    assert(q('[data-rate-note]', box), 'note input exists');
    assert(qa('[data-rate-chip]', box).length >= 2, 'ready-made chips exist');
    assert(box.textContent.indexOf('Rate the seller') >= 0, 'form title is "Rate the seller"');
    assert(box.textContent.indexOf('Rating closes') >= 0, 'deadline hint shown');
  });
  await test('UI: no rating form on refunded / cancelled / delivered / no-server-id orders', async () => {
    for (const id of [102, 103, 104, 102]) {
      assert(!document.getElementById('ratebox-' + id), 'ratebox-' + id + ' must not exist');
    }
    eq(qa('.ratebox').length, 3, 'only the three released-with-server-id orders have a box');
  });
  await test('UI: window-closed order shows a closed hint, not the form (D7-16)', async () => {
    const box = document.getElementById('ratebox-106');
    assert(box, 'ratebox-106 exists');
    assert(box.textContent.indexOf('Rating closes') >= 0, 'window-closed hint shown, got: ' + JSON.stringify(box.textContent));
    assert(!q('[data-rate-submit]', box), 'no submit button when the window is closed');
  });
  await test('UI: already-rated order shows the read-only line, not the form', async () => {
    const box = document.getElementById('ratebox-107');
    assert(box, 'ratebox-107 exists');
    assert(box.textContent.indexOf('You rated') >= 0, 'read-only "You rated" line');
    assert(!q('[data-rate-submit]', box), 'no submit button after rating');
    assert(box.textContent.indexOf('★') >= 0, 'stars shown in the read-only line');
  });
  await test('UI: submit posts the right body and the card becomes read-only (one POST only)', async () => {
    const box = document.getElementById('ratebox-101');
    const postsBefore = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/ratings').length;
    click(q('[data-rate-star="5"]', box));
    const note = q('[data-rate-note]', box);
    note.value = 'Excellent, as described';
    note.dispatchEvent(new window.Event('input', { bubbles: true }));
    click(q('[data-rate-submit]', box));
    await flush();
    const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/ratings');
    eq(posts.length, postsBefore + 1, 'exactly one POST');
    eq(posts[posts.length - 1].body.orderId, S1, 'POST orderId');
    eq(posts[posts.length - 1].body.stars, 5, 'POST stars');
    eq(posts[posts.length - 1].body.comment, 'Excellent, as described', 'POST comment');
    const box2 = document.getElementById('ratebox-101');
    assert(box2.textContent.indexOf('You rated') >= 0, 'read-only line after submit');
    assert(!q('[data-rate-submit]', box2), 'no submit button after submit (no edit)');
  });
  await test('UI: product trust line shows the server stars', async () => {
    window.view = { name: 'product', id: 1 };
    window.renderView();
    await flush();
    const el = document.getElementById('p-trustline');
    assert(el, 'p-trustline exists');
    assert(el.textContent.indexOf('★') >= 0, 'trust line has stars');
    assert(el.textContent.indexOf('4.5') >= 0, 'trust line shows 4.5');
  });
  await test('UI: shop banner shows server stars + disputes, and latest ratings render', async () => {
    window.view = { name: 'shop', seller: 'Seller One', sellerUid: SELLER };
    window.renderView();
    await flush();
    const banner = q('.shopbanner');
    assert(banner, 'shop banner exists');
    assert(banner.textContent.indexOf('★ 4.5') >= 0, 'banner shows ★ 4.5');
    assert(banner.textContent.indexOf('2') >= 0, 'banner shows the disputes count');
    const holder = document.getElementById('shop-ratings');
    assert(holder, 'shop-ratings placeholder exists');
    assert(holder.textContent.indexOf('Great seller') >= 0, 'latest rating comment renders');
    assert(holder.textContent.indexOf('@buyer1') >= 0, 'rater name renders');
  });
  await test('UI: admin users tab shows server stars + disputes won/lost/open', async () => {
    window.profile = { name: 'Admin', piUsername: 'motasemhamed', piUid: 'ffa50fa0-0cff-4e81-8914-d1a2bb8dc6d8', role: 'admin' };
    window.piAuth = { uid: 'ffa50fa0-0cff-4e81-8914-d1a2bb8dc6d8', username: 'motasemhamed' };
    window.adminTab = 'users';
    window.userOpenName = 'Seller One'; // expand the seller's card: the ratings list lives in the open section
    window.view = { name: 'admin' };
    window.renderView();
    await flush();
    const starDd = q('[data-adm-stars="seller"]');
    assert(starDd, 'admin seller-stars cell exists');
    assert(starDd.textContent.indexOf('★') >= 0, 'admin seller-stars cell shows stars');
    const dispDd = q('[data-adm-disputes][data-adm-uid="' + SELLER + '"]');
    assert(dispDd, 'admin disputes cell exists for the seller');
    eq(dispDd.textContent.trim(), '1 / 0 / 1', 'disputes won / lost / open');
    const ratingsDiv = q('[data-adm-ratings][data-adm-uid="' + SELLER + '"]');
    assert(ratingsDiv, 'admin ratings placeholder exists for the seller');
    assert(ratingsDiv.textContent.indexOf('Great seller') >= 0, 'admin latest rating renders');
  });

  try { window.close(); } catch (_) {}
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
(async () => {
  console.log('--- Section A: API (real handler + real Postgres) ---');
  await runApiSection();
  console.log('--- Section B: frontend (real index.html in jsdom) ---');
  await runFrontendSection();
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) console.log('failures: ' + failures.join(' | '));
  process.exit(failed ? 1 : 0);
})();
