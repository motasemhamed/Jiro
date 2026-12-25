// Jiro — PR #47 K4: dispute evidence to Vercel Blob verification.
// Run: TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/jiro_test_sync" TEST_ALLOW_NON_NEON=1 node test_pr47_dispute_blob.js
//      (from the PR #47 scratch root; the API section needs the throwaway
//      DB, the source + AI + client sections need only the files/jsdom.)
//
// What it proves:
//   A. Source (no DB):
//      - package.json + package-lock.json carry @vercel/blob 2.9.0.
//      - CSP allows the Blob hosts for img/media and vercel.com for
//        connect (the upload PUT), and nothing else new.
//      - xBlobUploadFailed + xBlobNotConfigured exist in all 10 languages
//        (EN+AR authored, the other 8 machine-translated — flagged for
//        his review); total i18n keys are 911/language (904 + 2 PR #47 + 1 PR #48 + 1 PR #49 + 3 PR #50).
//      - blobUploadDisputeEvidence exists and PUTs to the Blob control
//        plane with x-api-version, Bearer client token, x-access public
//        and x-add-random-suffix; the dispute submit uploads photos,
//        then video, then diag BEFORE the open-dispute call, and the
//        upload-failure path shows a clear message and NEVER queues.
//      - _ai.js mediaPartAsync exists, is exported for the harness, and
//        the three analysis call sites await it (data URLs still work).
//      - api/orders.js has the dispute-upload-token action (buyer or
//        admin of an order with no open dispute), the rate key
//        'disputes', the blob_not_configured guard, the Blob-URL
//        acceptance in open-dispute and the total base64 guard.
//   B. API (real handler + real Postgres, Blob stubbed at the SDK
//      boundary — generateClientTokenFromReadWriteToken is pure local
//      HMAC signing, so a fake BLOB_READ_WRITE_TOKEN signs a real
//      token; no network is ever touched):
//      - token endpoint 200 for the buyer: token prefix, pathname,
//        uploadUrl, expiry, and the decoded payload constraints
//        (one pathname, one content type, per-kind byte cap, 30 min).
//      - token endpoint refuses a stranger (403), a bad kind (400), a
//        bad content type (400), a missing order (404), an order with
//        an open dispute (409), and a missing BLOB_READ_WRITE_TOKEN
//        (500 blob_not_configured — never a crash, never a silent queue).
//      - open-dispute with Blob URLs only (6 photos + video + diag):
//        200, the evidence rows hold the URLs, the order is
//        dispute_open, the detail read returns the URLs to the buyer,
//        and the disputes LIST stays metadata-only (no URL in it).
//      - legacy base64 evidence still opens a dispute (200); a summed
//        base64 total above 4M chars is 400 evidence_too_large; a
//        non-Blob http URL is 400 bad_evidence_ref; a Blob URL from
//        ANOTHER order's folder is 400 bad_evidence_ref.
//      - the detail read returns evidence only to admin/parties (a
//        stranger gets 404); an old base64 dispute still reads.
//   C. AI: _mediaPartAsync fetches a Blob URL (bounded) and returns
//      Gemini inlineData; a data URL still works; a 404 / unreachable
//      URL returns null (skipped with a limitation note, as before).
//   D. Client (real index.html booted in jsdom, fetch mocked):
//      - blobUploadDisputeEvidence returns the Blob URL on success and
//        the PUT carries the SDK's headers; a blob_not_configured token
//        failure rejects with that code (never a silent queue); a
//        non-data-URL input rejects immediately.
//      - window.STRINGS is 911 keys/language with both new keys + 1 PR #48 key + 1 PR #49 key + 3 PR #50 keys.
//
// The suite touches only its own rows (fixed pr47 UUIDs) and deletes
// them in `finally`. It NEVER reads DATABASE_URL. All paths are
// __dirname-based (no /home/hatch absolute SITE).
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const SITE = path.join(__dirname, 'jiro-site');
const HTML_PATH = path.join(SITE, 'index.html');
const ORDERS_PATH = path.join(SITE, 'api', 'orders.js');
const AI_PATH = path.join(SITE, 'api', 'payments', '_ai.js');
const PKG_PATH = path.join(SITE, 'package.json');
const LOCK_PATH = path.join(SITE, 'package-lock.json');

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

// ---------------------------------------------------------------------------
// Test identities (fixed valid UUIDs; nothing here is a real user)
// ---------------------------------------------------------------------------
const BUYER47 = 'b4710002-0002-4002-8002-000000000002';
const SELLER47 = 'b4710001-0001-4001-8001-000000000001';
const ADMIN47 = 'b4710003-0003-4003-8003-000000000003';
const STRANGER47 = 'b4710004-0004-4004-8004-000000000004';
function lid(n) { return 'b471d000-0000-4000-8000-' + String(n).padStart(12, '0'); } // listings.id
function oid(n) { return 'b4710000-0000-4000-8000-' + String(n).padStart(12, '0'); } // server_order_id
function orow(n) { return 'b471e000-0000-4000-8000-' + String(n).padStart(12, '0'); } // orders.id
function did(n) { return 'b471f000-0000-4000-8000-' + String(n).padStart(12, '0'); } // disputes.id

const STORE_ID = 'teststore47';
const BLOB_HOST = STORE_ID + '.public.blob.vercel-storage.com';
function blobUrl(orderId, kind, tag, ext) {
  return 'https://' + BLOB_HOST + '/disputes/' + orderId + '/' + kind + '-' + tag + '.' + (ext || 'jpg');
}
const BLOB_PHOTO = (orderId, n) => blobUrl(orderId, 'photo', 'p' + n, 'jpg');
const BLOB_VIDEO = (orderId) => blobUrl(orderId, 'video', 'v1', 'webm');
const BLOB_DIAG = (orderId) => blobUrl(orderId, 'device_care', 'd1', 'jpg');

function langValues(html, key) {
  const re = new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':"((?:[^"\\\\]|\\\\.)*)"', 'g');
  const out = [];
  let m;
  while ((m = re.exec(html)) !== null) out.push(m[1].replace(/\\"/g, '"').replace(/\\'/g, "'"));
  return out;
}

// ---------------------------------------------------------------------------
// Section A — source (no DB)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  const html = fs.readFileSync(HTML_PATH, 'utf-8');
  const ordersJs = fs.readFileSync(ORDERS_PATH, 'utf-8');
  const aiJs = fs.readFileSync(AI_PATH, 'utf-8');
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf-8'));
  const lock = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf-8'));

  await test('(a1) package.json + lock carry @vercel/blob 2.9.0 (exact)', async () => {
    eq(pkg.dependencies && pkg.dependencies['@vercel/blob'], '2.9.0', '@vercel/blob in package.json dependencies');
    const lockPkgs = lock.packages || {};
    assert(lockPkgs['node_modules/@vercel/blob'], '@vercel/blob in package-lock packages');
    eq(lockPkgs['node_modules/@vercel/blob'].version, '2.9.0', 'lock version is 2.9.0');
    assert(!pkg.dependencies || !pkg.dependencies['@vercel/blob/client'], 'no separate client dep (it ships inside @vercel/blob)');
  });

  await test('(a2) CSP allows the Blob hosts (img/media) + vercel.com (connect)', async () => {
    const m = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/);
    assert(m, 'CSP meta present');
    const csp = m[1];
    const img = (csp.match(/img-src ([^;]*)/) || [])[1] || '';
    const media = (csp.match(/media-src ([^;]*)/) || [])[1] || '';
    const connect = (csp.match(/connect-src ([^;]*)/) || [])[1] || '';
    assert(img.indexOf('https://*.public.blob.vercel-storage.com') >= 0, 'img-src has the Blob host, got: ' + img);
    assert(media.indexOf('https://*.public.blob.vercel-storage.com') >= 0, 'media-src has the Blob host, got: ' + media);
    assert(connect.indexOf('https://vercel.com') >= 0, 'connect-src has vercel.com (upload PUT), got: ' + connect);
    assert(csp.indexOf('script-src') >= 0 && csp.indexOf('https://sdk.minepi.com') >= 0, 'script-src still Pi-only (no Blob SDK script)');
  });

  await test('(a3) xBlobUploadFailed + xBlobNotConfigured in all 10 languages', async () => {
    const fails = langValues(html, 'xBlobUploadFailed');
    const ncfgs = langValues(html, 'xBlobNotConfigured');
    eq(fails.length, 10, 'xBlobUploadFailed has 10 languages');
    eq(ncfgs.length, 10, 'xBlobNotConfigured has 10 languages');
    for (const v of fails.concat(ncfgs)) assert(v && v.length > 10, 'every translation is non-empty: ' + v.slice(0, 40));
    eq(fails[0], 'The evidence photos could not be uploaded — please check your connection and try again.', 'EN upload-failed copy');
    eq(ncfgs[0], 'Evidence upload is not set up yet — please try again later.', 'EN not-configured copy');
    assert(fails[1].indexOf('تعذّر رفع') === 0, 'AR upload-failed copy, got: ' + fails[1]);
    assert(ncfgs[1].indexOf('رفع الأدلة غير مفعّل') === 0, 'AR not-configured copy, got: ' + ncfgs[1]);
    for (let i = 2; i < 10; i++) {
      assert(fails[i] !== fails[0], 'upload-failed is translated in language ' + i);
      assert(ncfgs[i] !== ncfgs[0], 'not-configured is translated in language ' + i);
    }
  });

  await test('(a4) client helper PUTs to Blob with the SDK headers; submit uploads before opening', async () => {
    assert(html.indexOf('function blobUploadDisputeEvidence(orderId, kind, dataUrl)') >= 0, 'helper defined');
    const helper = html.slice(html.indexOf('function blobUploadDisputeEvidence'));
    const helperBody = helper.slice(0, helper.indexOf('\n}\n') + 3);
    assert(helperBody.indexOf('action:"dispute-upload-token"') >= 0 || helperBody.indexOf("action:\"dispute-upload-token\"") >= 0, 'helper asks the server for a token');
    assert(helperBody.indexOf('"x-api-version"') >= 0, 'helper sends x-api-version');
    assert(helperBody.indexOf('"Authorization":"Bearer "') >= 0, 'helper sends Bearer token');
    assert(helperBody.indexOf('"x-access":"private"') >= 0, 'helper sends x-access private (PR #74 H-03)');
    assert(helperBody.indexOf('"x-add-random-suffix":"1"') >= 0, 'helper sends x-add-random-suffix');
    assert(helperBody.indexOf('.blob.vercel-storage.com/') >= 0, 'helper validates the returned URL host');
    assert(html.indexOf('blobUploadDisputeEvidence(o.serverOrderId, "photo", p)') >= 0, 'submit uploads photos first');
    assert(html.indexOf('blobUploadDisputeEvidence(o.serverOrderId, "video", _dst.video)') >= 0, 'submit uploads the video');
    assert(html.indexOf('blobUploadDisputeEvidence(o.serverOrderId, "device_care", _dst.diag)') >= 0, 'submit uploads the diag image');
    assert(html.indexOf('photos:_urls.photos, video:_urls.video, diag:_urls.diag') >= 0, 'submit body carries URLs, not base64');
    // The upload-failure catch: clear message, never a queue.
    const upFail = html.indexOf('/* Upload failure: the dispute was never opened');
    assert(upFail >= 0, 'upload-failure comment present');
    const upFailBlock = html.slice(upFail, html.indexOf('});', upFail) + 3);
    assert(upFailBlock.indexOf('syncEnqueue') < 0, 'upload-failure path never queues');
    assert(upFailBlock.indexOf('t("xBlobNotConfigured")') >= 0, 'not-configured maps to its own message');
    assert(upFailBlock.indexOf('t("xBlobUploadFailed")') >= 0, 'other upload failures map to the upload message');
  });

  await test('(a5) _ai.js mediaPartAsync exists, is exported, and the 3 call sites await it', async () => {
    assert(aiJs.indexOf('async function mediaPartAsync(ref)') >= 0, 'mediaPartAsync defined');
    assert(aiJs.indexOf('_mediaPartAsync: mediaPartAsync') >= 0, 'exported for the harness');
    eq((aiJs.match(/await mediaPartAsync\(/g) || []).length, 3, 'three call sites await it (seller, buyer, compare)');
    assert(aiJs.indexOf('function mediaPart(ref)') >= 0, 'sync data-URL mediaPart still exists');
    assert(aiJs.indexOf("lib.withTimeout(fetch(ref, { headers: headers, redirect: 'error' }), 5000, 'blob-evidence')") >= 0, 'Blob fetch is bounded at 5 s, forbids redirects, and authenticates (PR #74 M-01)');
    assert(aiJs.indexOf('buf.length > 4500000') >= 0, 'Blob fetch is capped at 4.5 MB of bytes');
  });

  await test('(a6) orders.js token endpoint: route, rate key, guards, Blob acceptance', async () => {
    assert(ordersJs.indexOf("require('@vercel/blob/client')") >= 0, "requires @vercel/blob/client");
    assert(ordersJs.indexOf('generateClientTokenFromReadWriteToken') >= 0, 'uses generateClientTokenFromReadWriteToken');
    assert(ordersJs.indexOf('async function handleDisputeUploadToken') >= 0, 'handler defined');
    assert(ordersJs.indexOf("if (action === 'dispute-upload-token')") >= 0, 'handler routed in handlePost');
    assert(ordersJs.indexOf("a === 'dispute-upload-token'") >= 0, "rate key 'disputes' covers it");
    assert(ordersJs.indexOf('blob_not_configured') >= 0, 'missing token env is blob_not_configured');
    assert(ordersJs.indexOf('function isBlobUrl(ref, orderId)') >= 0, 'isBlobUrl guard defined');
    assert(ordersJs.indexOf('MAX_EVIDENCE_TOTAL_CHARS = 4000000') >= 0, 'total base64 guard is 4M chars');
    assert(ordersJs.indexOf('bad_evidence_ref') >= 0, 'non-Blob refs are refused');
    assert(ordersJs.indexOf("'disputes/' + orderId + '/' + kind + '.' + BLOB_EXT[contentType]") >= 0, 'token pathname is scoped to this order folder');
    assert(ordersJs.indexOf('addRandomSuffix: true') >= 0, 'uploads get the unguessable random suffix');
    assert(ordersJs.indexOf('validUntil: Date.now() + BLOB_TOKEN_TTL_MS') >= 0, 'token expiry is set explicitly (30 min)');
  });
}

// ---------------------------------------------------------------------------
// Section B — API (Postgres)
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
    try { pg = require(path.join(__dirname, 'harness-deps', 'node_modules', 'pg')); }
    catch (e2) { console.log('SKIP  API section: pg module not found (npm install pg).'); skipped++; return; }
  }
  const { Pool } = pg;
  const pool = new Pool({ connectionString: TEST_URL });
  process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
  process.env.PI_API_KEY = 'test-pi-key';
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));
  process.env.AI_API_KEY = 'test-ai-key';
  const FAKE_RW_TOKEN = 'vercel_blob_rw_' + STORE_ID + '_' + 'k'.repeat(32);
  process.env.BLOB_READ_WRITE_TOKEN = FAKE_RW_TOKEN;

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
  // PR54: the admin gate is uid-based now — allowlist the fixture admin uid
  // before the api files load (same pattern test_seed_order always used).
  process.env.ADMIN_PI_UIDS = ADMIN47;
  const lib = require(path.join(SITE, 'api', 'payments', '_lib.js'));
  const ordersHandler = require(path.join(SITE, 'api', 'orders.js'));
  const origPiGetMe = lib.piGetMe;
  const TOKENS = {
    'token-buyer': { uid: BUYER47, username: 'buyer47' },
    'token-seller': { uid: SELLER47, username: 'seller47' },
    'token-admin': { uid: ADMIN47, username: 'admin-pr47' }, /* PR #64: de-collided from the 013-seeded real owner row */
    'token-stranger': { uid: STRANGER47, username: 'stranger47' },
  };
  lib.piGetMe = async (token) => TOKENS[token] || null;

  let ipN = 0;
  function fakeReq(o) {
    ipN += 1;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.7.47.' + ipN }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  const tokenCall = (token, body) => call({ method: 'POST', body: Object.assign({ action: 'dispute-upload-token' }, body), token });
  const openDispute = (token, body) => call({ method: 'POST', body: Object.assign({ action: 'open-dispute' }, body), token });
  const disputeDetail = (token, id) => call({ method: 'GET', query: { dispute: id }, token });
  const listDisputes = (token) => call({ method: 'GET', query: { disputes: '1' }, token });

  const NOW = Date.now();
  const H = 3600 * 1000, D = 24 * H;
  const iso = (ms) => new Date(ms).toISOString();
  const SMALL_PHOTO = 'data:image/jpeg;base64,AAAAPHOTO47';
  const SMALL_VIDEO = 'data:video/webm;base64,AAAVIDEO47';
  const SMALL_DIAG = 'data:image/jpeg;base64,AAADIAG47';
  const B64_PHOTO = 'data:image/jpeg;base64,' + 'P47MARK' + 'A'.repeat(50000);
  const B64_VIDEO = 'data:video/mp4;base64,' + 'V47MARK' + 'B'.repeat(100000);
  const B64_DIAG = 'data:image/jpeg;base64,' + 'D47MARK' + 'C'.repeat(50000);

  const PR47_ORDER_IDS = [orow(1), orow(2), orow(3), orow(4), orow(5), orow(6), orow(9)];
  // FK-safe wipe of every pr47 row, in dependency order: the order's
  // dispute_id link first, then the transition log (order_events),
  // then evidence, disputes, orders, listings, users.
  async function clearPr47Rows() {
    await pool.query('UPDATE orders SET dispute_id = NULL WHERE id = ANY($1)', [PR47_ORDER_IDS]);
    await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [PR47_ORDER_IDS]);
    await pool.query('DELETE FROM dispute_evidence WHERE dispute_id IN (SELECT id FROM disputes WHERE order_id = ANY($1))', [PR47_ORDER_IDS]);
    await pool.query('DELETE FROM disputes WHERE order_id = ANY($1)', [PR47_ORDER_IDS]);
    await pool.query('DELETE FROM disputes WHERE id = $1', [did(9)]);
    await pool.query('DELETE FROM orders WHERE id = ANY($1)', [PR47_ORDER_IDS]);
    await pool.query('DELETE FROM listing_media WHERE listing_id = $1', [lid(1)]);
    await pool.query('DELETE FROM listings WHERE id = $1', [lid(1)]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER47, SELLER47, ADMIN47, STRANGER47]]);
  }

  async function seed() {
    await clearPr47Rows();
    await pool.query(
      'INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER47, 'buyer47', 'Buyer 47', false, SELLER47, 'seller47', 'Seller 47', true, ADMIN47, 'admin-pr47', 'Admin 47', true, STRANGER47, 'stranger47', 'Stranger 47', false]);
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query(
        'INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [lid(1), SELLER47, 'PR47 Camera', 'A used test camera', 'Small scratch', 'electronics', 'used', 'testnet']);
      // oid(1..6): delivered, inside the 5-day inspection window — a
      // dispute may open. oid(9): already dispute_open with a legacy
      // base64 dispute (the "old dispute still reads" fixture).
      for (const n of [1, 2, 3, 4, 5, 6]) {
        await pool.query(
          'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, delivered_at, release_at) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
          [orow(n), oid(n), BUYER47, SELLER47, lid(1), 'delivered', 'testnet', 'pay-47-' + n, 102.6, 98, iso(NOW - H), iso(NOW + 5 * D)]);
      }
      await pool.query(
        'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, delivered_at, release_at) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
        [orow(9), oid(9), BUYER47, SELLER47, lid(1), 'dispute_open', 'testnet', 'pay-47-9', 102.6, 98, iso(NOW - H), iso(NOW + 5 * D)]);
      await pool.query(
        'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, deadline_at) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING',
        [did(9), orow(9), BUYER47, 'damaged item', 'Arrived with a cracked screen', 'open', iso(NOW + 72 * H)]);
      // The order's dispute_id FK needs the dispute row to exist first.
      await pool.query('UPDATE orders SET dispute_id = $1 WHERE id = $2', [did(9), orow(9)]);
      await pool.query(
        'INSERT INTO dispute_evidence (dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,$2,$3,$4), ($1,$5,$6,$4), ($1,$7,$8,$4), ($1,$9,$10,$4)',
        [did(9), 'photo', B64_PHOTO, BUYER47, 'photo', B64_PHOTO, 'video', B64_VIDEO, 'device_care', B64_DIAG]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }
  async function cleanAll() {
    await clearPr47Rows();
  }

  try {
    await seed();

    await test('(b1) token endpoint 200 for the buyer, with a constrained token', async () => {
      const r = await tokenCall('token-buyer', { orderId: oid(1), kind: 'photo', contentType: 'image/jpeg' });
      eq(r.statusCode, 200, 'token 200');
      eq(r.body.ok, true, 'token ok');
      assert(typeof r.body.token === 'string' && r.body.token.indexOf('vercel_blob_client_') === 0, 'token prefix vercel_blob_client_, got: ' + String(r.body.token).slice(0, 40));
      eq(r.body.pathname, 'disputes/' + oid(1) + '/photo.jpg', 'pathname scoped to this order folder');
      assert(typeof r.body.uploadUrl === 'string' && r.body.uploadUrl.indexOf('https://vercel.com/api/blob/?pathname=') === 0, 'uploadUrl is the Blob control plane, got: ' + r.body.uploadUrl);
      eq(r.body.apiVersion, '13', 'apiVersion 13 (the SDK client-put version)');
      const exp = Date.parse(r.body.expiresAt);
      assert(exp > NOW + 25 * 60 * 1000 && exp <= NOW + 31 * 60 * 1000, 'expiresAt is ~30 min out, got: ' + r.body.expiresAt);
      // The token is pure local HMAC signing: the last segment is
      // base64url(<hex-signature>.<base64url-payload>) — decode the
      // outer layer, then the payload, and assert the constraints the
      // server baked in.
      const prefix = 'vercel_blob_client_' + STORE_ID + '_';
      assert(r.body.token.indexOf(prefix) === 0, 'token carries this store id');
      const decoded = Buffer.from(r.body.token.slice(prefix.length), 'base64url').toString('utf-8');
      const dotAt = decoded.indexOf('.');
      assert(dotAt === 64, 'token carries a 64-char hex HMAC signature, got ' + dotAt);
      assert(/^[0-9a-f]{64}$/.test(decoded.slice(0, dotAt)), 'signature is 64 hex chars');
      const payload = JSON.parse(Buffer.from(decoded.slice(dotAt + 1), 'base64url').toString('utf-8'));
      eq(payload.pathname, 'disputes/' + oid(1) + '/photo.jpg', 'payload pathname');
      eq(JSON.stringify(payload.allowedContentTypes), JSON.stringify(['image/jpeg']), 'payload allows only image/jpeg');
      eq(payload.maximumSizeInBytes, 3200000, 'payload caps the photo at 3.2M bytes');
      assert(payload.validUntil > NOW + 25 * 60 * 1000 && payload.validUntil <= NOW + 31 * 60 * 1000, 'payload validUntil is ~30 min out');
    });

    await test('(b2) token endpoint refuses stranger / bad kind / bad type / missing order', async () => {
      const stranger = await tokenCall('token-stranger', { orderId: oid(1), kind: 'photo', contentType: 'image/jpeg' });
      eq(stranger.statusCode, 403, 'stranger 403');
      eq(stranger.body.error, 'not_a_party', 'stranger error is not_a_party');
      const badKind = await tokenCall('token-buyer', { orderId: oid(1), kind: 'audio', contentType: 'audio/mp3' });
      eq(badKind.statusCode, 400, 'bad kind 400');
      eq(badKind.body.error, 'bad_evidence_kind', 'bad kind error');
      const badType = await tokenCall('token-buyer', { orderId: oid(1), kind: 'photo', contentType: 'image/png' });
      eq(badType.statusCode, 400, 'bad content type 400');
      eq(badType.body.error, 'bad_content_type', 'bad type error');
      const missing = await tokenCall('token-buyer', { orderId: oid(99), kind: 'photo', contentType: 'image/jpeg' });
      eq(missing.statusCode, 404, 'missing order 404');
      eq(missing.body.error, 'order_not_found', 'missing order error');
      const noToken = await call({ method: 'POST', body: { action: 'dispute-upload-token', orderId: oid(1), kind: 'photo', contentType: 'image/jpeg' } });
      eq(noToken.statusCode, 401, 'no access token 401');
    });

    await test('(b3) token endpoint 409 when an open dispute already exists', async () => {
      const r = await tokenCall('token-buyer', { orderId: oid(9), kind: 'photo', contentType: 'image/jpeg' });
      eq(r.statusCode, 409, 'open dispute 409');
      eq(r.body.error, 'dispute_exists', 'error is dispute_exists');
    });

    await test('(b4) missing BLOB_READ_WRITE_TOKEN is 500 blob_not_configured', async () => {
      const saved = process.env.BLOB_READ_WRITE_TOKEN;
      delete process.env.BLOB_READ_WRITE_TOKEN;
      try {
        const r = await tokenCall('token-buyer', { orderId: oid(1), kind: 'photo', contentType: 'image/jpeg' });
        eq(r.statusCode, 500, 'unconfigured 500');
        eq(r.body.error, 'blob_not_configured', 'error is blob_not_configured');
      } finally {
        process.env.BLOB_READ_WRITE_TOKEN = saved;
      }
      // And the token works again once the env is back.
      const again = await tokenCall('token-buyer', { orderId: oid(1), kind: 'video', contentType: 'video/webm' });
      eq(again.statusCode, 200, 'token works again after the env is restored');
      eq(again.body.pathname, 'disputes/' + oid(1) + '/video.webm', 'video pathname uses .webm');
    });

    await test('(b5) open-dispute with Blob URLs only: 200, rows hold URLs, list stays metadata-only', async () => {
      const photos = [1, 2, 3, 4, 5, 6].map((n) => BLOB_PHOTO(oid(2), n));
      const r = await openDispute('token-buyer', {
        orderId: oid(2), reason: 'damaged item', description: 'arrived broken',
        photos: photos, video: BLOB_VIDEO(oid(2)), diag: BLOB_DIAG(oid(2)),
      });
      eq(r.statusCode, 200, 'Blob-URL dispute 200, got: ' + JSON.stringify(r.body));
      assert(r.body.disputeId, 'disputeId returned');
      const rows = await pool.query('SELECT kind, storage_ref FROM dispute_evidence WHERE dispute_id = $1 ORDER BY kind, storage_ref', [r.body.disputeId]);
      eq(rows.rows.length, 8, '8 evidence rows (6 photos + video + diag)');
      for (const row of rows.rows) {
        assert(row.storage_ref.indexOf('https://' + BLOB_HOST + '/disputes/' + oid(2) + '/') === 0, 'row holds a Blob URL in this order folder, got: ' + row.storage_ref);
        assert(row.storage_ref.indexOf('data:') < 0, 'no base64 in the stored ref');
      }
      const orderRow = await pool.query('SELECT status FROM orders WHERE server_order_id = $1', [oid(2)]);
      eq(orderRow.rows[0].status, 'dispute_open', 'order moved to dispute_open');
      const detail = await disputeDetail('token-buyer', r.body.disputeId);
      eq(detail.statusCode, 200, 'detail 200 for the buyer');
      assert(JSON.stringify(detail.body).indexOf(BLOB_HOST) >= 0, 'detail returns the Blob URLs to the buyer');
      const list = await listDisputes('token-admin');
      eq(list.statusCode, 200, 'list 200 for the admin');
      assert(JSON.stringify(list.body).indexOf(BLOB_HOST) < 0, 'the disputes LIST never carries a Blob URL (metadata-only, K5 rule)');
    });

    await test('(b6) legacy base64 evidence still opens a dispute', async () => {
      const r = await openDispute('token-buyer', {
        orderId: oid(3), reason: 'damaged item', description: 'arrived broken',
        photos: [SMALL_PHOTO + '1', SMALL_PHOTO + '2', SMALL_PHOTO + '3', SMALL_PHOTO + '4'], video: SMALL_VIDEO,
      });
      eq(r.statusCode, 200, 'legacy base64 dispute 200, got: ' + JSON.stringify(r.body));
      const rows = await pool.query('SELECT storage_ref FROM dispute_evidence WHERE dispute_id = $1', [r.body.disputeId]);
      eq(rows.rows.length, 5, '5 evidence rows');
      assert(rows.rows.every((x) => x.storage_ref.indexOf('data:') === 0), 'legacy rows still hold data URLs');
    });

    await test('(b7) summed base64 above 4M chars is 400 evidence_too_large', async () => {
      const big = 'data:image/jpeg;base64,' + 'A'.repeat(1100000); // ~1.1M chars each, under the 4.2M per-item cap
      const r = await openDispute('token-buyer', {
        orderId: oid(4), reason: 'damaged item', description: 'arrived broken',
        photos: [big + '1', big + '2', big + '3', big + '4'], video: SMALL_VIDEO,
      });
      eq(r.statusCode, 400, 'oversize total 400');
      eq(r.body.error, 'evidence_too_large', 'error is evidence_too_large');
      const orderRow = await pool.query('SELECT status FROM orders WHERE server_order_id = $1', [oid(4)]);
      eq(orderRow.rows[0].status, 'delivered', 'the refused dispute leaves the order untouched');
    });

    await test('(b8) non-Blob URLs and other-order Blob URLs are refused', async () => {
      const evil = await openDispute('token-buyer', {
        orderId: oid(5), reason: 'damaged item', description: 'arrived broken',
        photos: ['https://example.com/evil.jpg', SMALL_PHOTO + '2', SMALL_PHOTO + '3', SMALL_PHOTO + '4'], video: SMALL_VIDEO,
      });
      eq(evil.statusCode, 400, 'external URL 400');
      eq(evil.body.error, 'bad_evidence_ref', 'external URL error');
      const wrongOrder = await openDispute('token-buyer', {
        orderId: oid(6), reason: 'damaged item', description: 'arrived broken',
        photos: [BLOB_PHOTO(oid(2), 1), SMALL_PHOTO + '2', SMALL_PHOTO + '3', SMALL_PHOTO + '4'], video: SMALL_VIDEO,
      });
      eq(wrongOrder.statusCode, 400, 'other-order Blob URL 400');
      eq(wrongOrder.body.error, 'bad_evidence_ref', 'other-order URL error');
    });

    await test('(b9) detail read is parties/admin only; the old base64 dispute still reads', async () => {
      const buyer = await disputeDetail('token-buyer', did(9));
      eq(buyer.statusCode, 200, 'buyer detail 200');
      assert(JSON.stringify(buyer.body).indexOf('P47MARK') >= 0, 'buyer sees the legacy base64 photo');
      assert(JSON.stringify(buyer.body).indexOf('V47MARK') >= 0, 'buyer sees the legacy base64 video');
      const seller = await disputeDetail('token-seller', did(9));
      eq(seller.statusCode, 200, 'seller detail 200');
      const admin = await disputeDetail('token-admin', did(9));
      eq(admin.statusCode, 200, 'admin detail 200');
      const stranger = await disputeDetail('token-stranger', did(9));
      eq(stranger.statusCode, 404, 'stranger detail 404');
      const noToken = await call({ method: 'GET', query: { dispute: did(9) } });
      eq(noToken.statusCode, 401, 'detail without a token 401');
    });

    // The AI section (C) needs the same fakeDb, so it runs here while
    // the require cache override is in place. The client section (D)
    // needs only files + jsdom, so main() runs it independently.
    await runAiSection();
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
// Section C — AI mediaPartAsync (runs inside runApiSection, fakeDb in place)
// ---------------------------------------------------------------------------
async function runAiSection() {
  const ai = require(path.join(SITE, 'api', 'payments', '_ai.js'));
  assert(typeof ai._mediaPartAsync === 'function', '_mediaPartAsync is exported');

  // A 1x1 transparent PNG, served over plain HTTP like a Blob URL.
  const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const pngBytes = Buffer.from(PNG_B64, 'base64');
  const server = http.createServer((req, res) => {
    if (req.url === '/p.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(pngBytes); }
    else { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('nope'); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    await test('(c1) mediaPartAsync fetches a Blob URL and returns Gemini inlineData', async () => {
      // PR #74 (M-01): only Blob hosts are fetched now — the old test
      // fetched a plain-HTTP localhost URL, which is exactly the SSRF
      // hole that closed. Stub the DNS lookup (public IP) + fetch so
      // the test still proves the Blob fetch path end to end.
      const realFetch = global.fetch;
      ai._setMediaDnsLookup(async () => [{ address: '8.8.8.8', family: 4 }]);
      global.fetch = async () => ({ ok: true, headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'image/png' : null) }, arrayBuffer: async () => pngBytes });
      try {
        const part = await ai._mediaPartAsync('https://x.blob.vercel-storage.com/disputes/x/p.png');
        assert(part && part.inlineData, 'inlineData returned');
        eq(part.inlineData.mimeType, 'image/png', 'mime from the response content-type');
        eq(part.inlineData.data, PNG_B64, 'bytes round-trip as base64');
      } finally { ai._setMediaDnsLookup(null); global.fetch = realFetch; }
    });

    await test('(c2) mediaPartAsync still passes a data URL through', async () => {
      const part = await ai._mediaPartAsync('data:image/jpeg;base64,AAAA');
      assert(part && part.inlineData, 'inlineData returned');
      eq(part.inlineData.mimeType, 'image/jpeg', 'mime from the data URL');
      eq(part.inlineData.data, 'AAAA', 'data unchanged');
    });

    await test('(c3) mediaPartAsync returns null for a 404 / unreachable URL (skip, not crash)', async () => {
      eq(await ai._mediaPartAsync(base + '/missing.png'), null, '404 returns null');
      eq(await ai._mediaPartAsync('http://127.0.0.1:1/x.png'), null, 'unreachable host returns null');
      eq(await ai._mediaPartAsync('not a url at all'), null, 'a non-URL string returns null');
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// ---------------------------------------------------------------------------
// Section D — client (real index.html booted in jsdom, fetch mocked)
// ---------------------------------------------------------------------------
async function runClientSection() {
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(path.join(__dirname, 'harness-deps', 'node_modules', 'jsdom')).JSDOM; }
    catch (e2) {
      try { JSDOM = require('/tmp/harness/node_modules/jsdom').JSDOM; }
      catch (e3) { console.log('SKIP  Client section: jsdom not found.'); skipped++; return; }
    }
  }
  const html = fs.readFileSync(HTML_PATH, 'utf-8');

  const fake = { calls: [], blobDown: false };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    let body = null;
    try { body = opts && opts.body ? JSON.parse(opts.body) : null; } catch (_) { body = null; }
    fake.calls.push({ method, url: String(url), path: u.pathname + u.search, body, headers: (opts && opts.headers) || {} });
    const ok = (obj) => Promise.resolve({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj), blob: async () => new Blob([new Uint8Array(0)]) });
    const err = (status, code) => Promise.resolve({ ok: false, status, json: async () => ({ ok: false, error: code }), text: async () => JSON.stringify({ ok: false, error: code }) });
    // A data: URL fetch (the helper turns the stored data URL into bytes).
    if (String(url).indexOf('data:') === 0) {
      const b64 = String(url).split(',')[1] || '';
      return Promise.resolve({ ok: true, status: 200, blob: async () => new Blob([Buffer.from(b64, 'base64')]), json: async () => ({}), text: async () => '' });
    }
    if (u.pathname === '/api/orders' && method === 'POST' && body && body.action === 'dispute-upload-token') {
      if (fake.blobDown) return err(500, 'blob_not_configured');
      return ok({ ok: true, token: 'vercel_blob_client_' + STORE_ID + '_FAKE', pathname: 'disputes/' + body.orderId + '/' + body.kind + '.jpg', uploadUrl: 'https://vercel.com/api/blob/?pathname=' + encodeURIComponent('disputes/' + body.orderId + '/' + body.kind + '.jpg'), apiVersion: '13', expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() });
    }
    // The Blob control-plane PUT.
    if (u.hostname === 'vercel.com' && u.pathname === '/api/blob/' && method === 'PUT') {
      const pathname = u.searchParams.get('pathname') || '';
      return ok({ url: 'https://' + BLOB_HOST + '/' + pathname.replace(/\.jpg$/, '-x9f2.jpg'), downloadUrl: 'https://' + BLOB_HOST + '/' + pathname, pathname: pathname, contentType: 'image/jpeg' });
    }
    if (u.pathname === '/api/orders' && method === 'GET') return ok({ ok: true, orders: [] });
    if (u.pathname === '/api/listings' && method === 'GET') return ok({ ok: true, listings: [] });
    if (u.pathname === '/api/cron/auto-release' && method === 'POST') return ok({ ok: true, released: 0 });
    if (u.pathname === '/api/payments/sign' && method === 'POST') return ok({ ok: true, sig: 'sig-test', uid: SELLER47 });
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

  await test('(d1) blobUploadDisputeEvidence returns the Blob URL; the PUT carries the SDK headers', async () => {
    fake.calls.length = 0;
    const url = await window.blobUploadDisputeEvidence(oid(1), 'photo', 'data:image/jpeg;base64,AAAA');
    assert(typeof url === 'string' && url.indexOf('https://' + BLOB_HOST + '/disputes/' + oid(1) + '/') === 0, 'returned a Blob URL in this order folder, got: ' + url);
    const put = fake.calls.filter((c) => c.method === 'PUT')[0];
    assert(put, 'a PUT was made');
    assert(put.url.indexOf('https://vercel.com/api/blob/?pathname=') === 0, 'PUT goes to the Blob control plane, got: ' + put.url);
    eq(put.headers['x-api-version'], '13', 'PUT x-api-version 13');
    eq(put.headers['Authorization'], 'Bearer vercel_blob_client_' + STORE_ID + '_FAKE', 'PUT Bearer client token');
    eq(put.headers['x-access'], 'private', 'PUT x-access private (PR #74 H-03)');
    eq(put.headers['x-content-type'], 'image/jpeg', 'PUT x-content-type image/jpeg');
    eq(put.headers['x-add-random-suffix'], '1', 'PUT x-add-random-suffix 1');
    const tokenPost = fake.calls.filter((c) => c.method === 'POST' && c.body && c.body.action === 'dispute-upload-token')[0];
    assert(tokenPost, 'a token request was made first');
    eq(tokenPost.body.orderId, oid(1), 'token request carries the order id');
    eq(tokenPost.body.kind, 'photo', 'token request carries the kind');
    eq(tokenPost.body.contentType, 'image/jpeg', 'token request carries the content type');
  });

  await test('(d2) blob_not_configured rejects with that code — never a silent queue', async () => {
    fake.blobDown = true;
    try {
      await window.blobUploadDisputeEvidence(oid(1), 'photo', 'data:image/jpeg;base64,AAAA');
      throw new Error('the upload should have rejected');
    } catch (e) {
      eq(e && e.data && e.data.error, 'blob_not_configured', 'rejection carries blob_not_configured, got: ' + JSON.stringify(e && e.data));
    } finally {
      fake.blobDown = false;
    }
    // And no PUT was attempted while the token step failed.
    const puts = fake.calls.filter((c) => c.method === 'PUT');
    eq(puts.length, 1, 'only the successful (d1) PUT exists — the failed token step never PUT');
  });

  await test('(d3) a non-data-URL input rejects immediately', async () => {
    try {
      await window.blobUploadDisputeEvidence(oid(1), 'photo', 'https://example.com/x.jpg');
      throw new Error('a non-data-URL should have rejected');
    } catch (e) {
      eq(e && e.message, 'BLOB_BAD_DATA', 'rejection is BLOB_BAD_DATA');
    }
  });

  await test('(d4) window.STRINGS is 937 keys/language with both new keys + 1 PR #48 key + 1 PR #49 key + 3 PR #50 keys + 4 PR #56 consent keys + 7 PR #57 health keys + 1 PR #59 demo key + 1 PR #60 welcome-back key', async () => {
    const STRINGS = window.STRINGS;
    const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
    const counts = {};
    for (const lang of LANGS) {
      const keys = Object.keys(STRINGS[lang] || {});
      counts[lang] = keys.length;
      for (const k of ['xBlobUploadFailed', 'xBlobNotConfigured']) {
        if (!(k in STRINGS[lang])) throw new Error('missing key ' + k + ' in ' + lang);
      }
    }
    const uniq = [...new Set(Object.values(counts))];
    eq(uniq.length, 1, 'merged counts identical across languages');
    eq(uniq[0], 937, 'merged count is 937 (904 + 2 PR #47 keys + 1 PR #48 key + 1 PR #49 key + 3 PR #50 keys + 4 PR #56 consent keys + 7 PR #57 health keys + 1 PR #59 demo key + 1 PR #60 welcome-back key + 1 PR #61 A2U key + 5 PR #64 verification keys + 7 later keys (2 PR #66 + 4 midpoint + 1 xNoReviews audit))');
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
(async () => {
  await runSourceSection();
  await runApiSection();
  await runClientSection();
  console.log('\nPR #47 dispute Blob: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped.');
  if (failures.length) console.log('Failures:\n- ' + failures.join('\n- '));
  process.exit(failed ? 1 : 0);
})();
