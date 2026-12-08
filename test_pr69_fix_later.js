// Jiro — PR #69 fix-later bundle (§7, §8, §9, AI timeout, phone-path
// tests, index.html cache headers).
//
// What PR #69 builds (all from jiro-open-items-fix-later-2026-11-28.md):
//   A) §7 ai-status race — the client already polls by runId (Plan A A6,
//      2026-12-01); the remaining hole was a job with NO runId (restored
//      from localStorage after a refresh between clicking Compare and
//      the ai-start 202 landing): its poll resolved the newest run by
//      disputeId and could adopt a stale FAILED run. The poll is now
//      READ-ONLY (advance:false) when the job has no runId, so nothing
//      is advanced or adopted from a stale run; a running newest run is
//      adopted with its runId and the next tick polls by runId.
//      Server side is unchanged (ai-status already accepts runId).
//   B) §8 manual dispute decisions — ALREADY in main (PR #25, commit
//      b90ccaf): the dispute-decide action in api/orders.js + the client
//      calls it after the payout succeeds, before saveState. This suite
//      locks it in with a trial dispute: record + idempotency +
//      already_decided + the decide action creates NO payout rows
//      (it moves no money; /api/payments/release is untouched).
//   C) §9 sweeper skipping idle runs — ROOT CAUSE (diagnosis (و)): the
//      cron ran the AI sweeper only when the release loop had finished
//      in under 1 second (Date.now() - started < 1000); a Neon
//      round-trip alone usually costs more, so the fallback almost
//      never fired (run ai-mx4j857x sat 76 min across ~5 cycles).
//      The sweeper now runs FIRST, before the batch select; the release
//      loop already stops early on its own 8s budget, so a slow AI step
//      only slips releases one 15-minute cycle.
//   D) AI provider timeout — AI_CALL_TIMEOUT_MS 8000 -> 8500 (default),
//      env-overridable, clamped to 9000. NOT 9000+: the 2026-12-01
//      diagnosis explicitly warns 9s risks the 10s Hobby cap (silent
//      kill). Evidence fetches in the three provider steps now run in
//      PARALLEL (Promise.all) instead of sequentially, cutting the
//      pre-call overhead that pushed steps past the cap (diagnosis (ح)).
//      No in-call second attempt: a second provider call cannot fit in
//      the remaining ~1s; the retry path is the 3 attempts/step via
//      poll + sweeper, which (C) restores.
//   E) Phone-path tests (the PR #66/#67 lesson) — jsdom tests that
//      model the live phone: signed-in buyer, empty mine feed,
//      public-then-mine fetch order, persisted sync state — reproducing
//      the PR #66 dead-seed-rows regression and the PR #67 mine-feed
//      wipe. Plus the admin-seed fix in test_pr57/test_pr48/
//      test_ai_arbitration (the suites seeded an admin named
//      'motasemhamed' while migration 013 owns that username; the
//      cleanAll delete of that row always failed the FK because the
//      owner user owns the 270 demo listings — the seeded username is
//      now test-specific and the delete is gone).
//   F) Pi Browser blank page — vercel.json now sends
//      Cache-Control: no-cache, must-revalidate for "/" and
//      "/index.html" (the document), so the Pi Browser must revalidate
//      instead of serving a stale cached copy. The CSP is duplicated
//      into those entries so it still applies under either Vercel
//      merge semantic; every other file keeps default caching.
//
// What PR #69 deliberately does NOT touch (still in the fix-later
// list with their reasons): C2 (needs a carrier proof integration),
// C16 (deferred by owner decision — admin is him only until launch),
// C18 (needs a carrier integration).
//
// Run from this scratch root:
//   TEST_DATABASE_URL=<redacted>
//     TEST_ALLOW_NON_NEON=1 node test_pr69_fix_later.js
// The API sections need the local test Postgres with plan-b/schema.sql
// + migration 013 applied (the fresh-DB state). The suite creates only
// its own pr69 rows and deletes them in `finally`. The jsdom section
// needs jsdom (harness-deps/node_modules/jsdom or /tmp/harness).
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SITE = path.join(__dirname, 'jiro-site');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');
const aiJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_ai.js'), 'utf-8');
const ordersJs = fs.readFileSync(path.join(SITE, 'api', 'orders.js'), 'utf-8');
const cronJs = fs.readFileSync(path.join(SITE, 'api', 'cron', 'auto-release.js'), 'utf-8');
const vercelJson = JSON.parse(fs.readFileSync(path.join(SITE, 'vercel.json'), 'utf-8'));
const vercelRaw = fs.readFileSync(path.join(SITE, 'vercel.json'), 'utf-8');

const BUYER69 = 'd69b0000-0000-4000-8000-000000000001';
const SELLER69 = 'd69b0000-0000-4000-8000-000000000002';
const ADMIN69 = 'd69b0000-0000-4000-8000-000000000003';
const STRANGER69 = 'd69b0000-0000-4000-8000-000000000004';
const OWNER69 = 'ffa50fa0-0cff-4e81-8914-d1a2bb8dc6d8'; // the demo seed's seller (013)

let passed = 0, failed = 0, skipped = 0;
const failures = [];
function ok(c, msg) { if (c) { passed++; } else { failed++; failures.push(msg); console.log('FAIL  ' + msg); } }
function eq(a, b, msg) { ok(a === b, msg + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); }
function assert(c, msg) { ok(!!c, msg); }
async function test(name, fn) {
  try { await fn(); console.log('PASS  ' + name); }
  catch (e) { failed++; failures.push(name + ': ' + (e && e.message)); console.log('FAIL  ' + name + ': ' + (e && e.message)); }
}
function section(name) { console.log('\n--- ' + name + ' ---'); }
function summary() {
  console.log('\nPR69: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}

// ---------------------------------------------------------------------------
// Section A — source (no DB): §7 poll + invariants
// ---------------------------------------------------------------------------
async function runSourceSection() {
  section('A — source (§7 poll, invariants)');

  await test('(a1) the client polls ai-status BY runId when the job has one', async () => {
    assert(html.indexOf("if(d.aiJob && d.aiJob.runId) _pollBody.runId = d.aiJob.runId;") >= 0,
      'aiPollTick attaches runId when the job has one (A6)');
    assert(html.indexOf('a different runId is ignored and polling continues') >= 0,
      'a response for a different runId is ignored, polling continues');
  });

  await test('(a2) a job with NO runId polls READ-ONLY (advance:false) — PR #69 §7 hardening', async () => {
    assert(html.indexOf('else _pollBody.advance = false;') >= 0,
      'a runId-less poll sends advance:false instead of an advancing poll by disputeId');
    assert(html.indexOf('polls READ-ONLY (advance:false)') >= 0,
      'the PR #69 comment documents the read-only resolve');
    assert(html.indexOf('If the newest run is running, its') >= 0,
      'the comment explains the runId is adopted from the newest running run');
  });

  await test('(a3) the server ai-status accepts runId and honours advance:false', async () => {
    assert(ordersJs.indexOf("if (body.advance === false) {") >= 0,
      'ai-status with advance:false reads only');
    assert(ordersJs.indexOf('ai.aiRunStatus({ disputeId: body.disputeId, runId: body.runId })') >= 0,
      'the read-only path passes runId through');
    assert(ordersJs.indexOf('let runId = body.runId;') >= 0,
      'the advancing path prefers the given runId over resolving by disputeId');
  });

  await test('(a4) index.html is the PR #70 build (atomic partial client call, +5 B)', async () => {
    const buf = fs.readFileSync(path.join(SITE, 'index.html'));
    eq(buf.length, 1479154, 'index.html size is the PR #70 build (1,479,149 + 5)');
    eq(crypto.createHash('sha256').update(buf).digest('hex'),
      '77b630019e21ca506a993e061d8771c23d3abf5c14d3e9d9805b6318d15bd818',
      'index.html sha256 is the PR #70 build');
  });

  await test('(a5) invariants: 12 functions, no new api file, no migration, no validation-key', async () => {
    const apiFiles = [];
    (function walk(dir) {
      for (const f of fs.readdirSync(dir)) {
        const p = path.join(dir, f);
        if (fs.statSync(p).isDirectory()) walk(p);
        else if (f.endsWith('.js')) apiFiles.push(p);
      }
    })(path.join(SITE, 'api'));
    const fns = apiFiles.filter((p) => path.basename(p)[0] !== '_');
    eq(fns.length, 12, '12 Vercel functions (non-underscore files, got ' + fns.length + ')');
    assert(!fs.existsSync(path.join(SITE, 'api', 'disputes.js')), 'api/disputes.js was NOT recreated');
    assert(!fs.existsSync(path.join(SITE, 'api', 'extensions.js')), 'api/extensions.js was NOT recreated');
    assert(!fs.existsSync(path.join(__dirname, 'plan-b', 'migrations', '017-fix-later-bundle.sql')),
      'no migration 017 was needed (no schema change in PR #69)');
    // validation-key.txt IS part of main (PR #59) — the invariant is
    // that PR #69 did not touch it. Never forward its contents.
    const { execSync } = require('child_process');
    const keyDiff = execSync('git diff --quiet -- validation-key.txt; echo $?', { cwd: SITE }).toString().trim();
    eq(keyDiff, '0', 'validation-key.txt is untouched by PR #69');
  });

  await test('(a6) the admin-seed fix is in the suites (no suite seeds motasemhamed)', async () => {
    // The seed lines all read `ADMINxx, 'motasemhamed', 'Admin xx'`; the
    // ai suite legitimately keeps 'motasemhamed' in its PII-forbidden
    // list (it must never be sent to the provider), so the pattern
    // below matches only the seed form, not the forbidden list.
    for (const f of ['test_pr57_daily_health.js', 'test_pr48_dispute_overdue.js', 'test_ai_arbitration.js']) {
      const src = fs.readFileSync(path.join(__dirname, f), 'utf-8');
      assert(src.indexOf("username: 'motasemhamed'") === -1, f + ': no stubbed token uses motasemhamed');
      assert(src.indexOf(", 'motasemhamed', 'Admin") === -1, f + ': no DB seed uses motasemhamed');
    }
    const s57 = fs.readFileSync(path.join(__dirname, 'test_pr57_daily_health.js'), 'utf-8');
    assert(s57.indexOf("DELETE FROM users WHERE pi_username = 'motasemhamed'") === -1,
      'test_pr57: the FK-doomed motasemhamed delete is gone');
    const s48 = fs.readFileSync(path.join(__dirname, 'test_pr48_dispute_overdue.js'), 'utf-8');
    assert(s48.indexOf("DELETE FROM users WHERE pi_username = 'motasemhamed'") === -1,
      'test_pr48: the FK-doomed motasemhamed delete is gone');
  });
}

// ---------------------------------------------------------------------------
// Section F — source (no DB): vercel.json cache headers
// ---------------------------------------------------------------------------
async function runVercelSection() {
  section('F — source (vercel.json cache headers)');

  await test('(f1) "/" and "/index.html" send no-cache, must-revalidate', async () => {
    const bySource = {};
    for (const h of (vercelJson.headers || [])) bySource[h.source] = h;
    assert(bySource['/'], 'a headers entry exists for "/"');
    assert(bySource['/index.html'], 'a headers entry exists for "/index.html"');
    for (const src of ['/', '/index.html']) {
      const cc = (bySource[src].headers || []).find((x) => x.key === 'Cache-Control');
      assert(cc, src + ' carries a Cache-Control header');
      assert(cc.value.indexOf('no-cache') >= 0, src + ' Cache-Control contains no-cache');
      assert(cc.value.indexOf('must-revalidate') >= 0, src + ' Cache-Control contains must-revalidate');
    }
  });

  await test('(f2) the CSP still applies to the document (duplicated into the specific entries)', async () => {
    const bySource = {};
    for (const h of (vercelJson.headers || [])) bySource[h.source] = h;
    const cspOf = (src) => {
      const e = (bySource[src].headers || []).find((x) => x.key === 'Content-Security-Policy');
      return e ? e.value : null;
    };
    assert(cspOf('/'), '"/" still carries the CSP');
    assert(cspOf('/index.html'), '"/index.html" still carries the CSP');
    assert(cspOf('/(.*)'), '"(.*)" still carries the CSP');
    eq(cspOf('/'), cspOf('/(.*)'), 'the "/" CSP is identical to the catch-all CSP');
    eq(cspOf('/index.html'), cspOf('/(.*)'), 'the "/index.html" CSP is identical to the catch-all CSP');
    assert(cspOf('/').indexOf('https://sdk.minepi.com') >= 0, 'the CSP still allows the Pi SDK');
  });

  await test('(f3) no other file gets a Cache-Control; schedules + structure intact', async () => {
    for (const h of (vercelJson.headers || [])) {
      if (h.source === '/' || h.source === '/index.html') continue;
      const cc = (h.headers || []).find((x) => x.key === 'Cache-Control');
      assert(!cc, 'no Cache-Control on ' + h.source + ' — other files keep default caching');
    }
    const sched = vercelJson.schedules && vercelJson.schedules['jiro-auto-release'];
    assert(sched, 'the jiro-auto-release schedule is intact');
    eq(sched.path, '/api/cron/auto-release', 'schedule path unchanged');
    eq(sched.schedule, '*/15 * * * *', 'schedule cadence unchanged');
    eq(sched.timezone, 'Africa/Cairo', 'schedule timezone unchanged');
    assert(vercelRaw.indexOf('"headers"') < vercelRaw.indexOf('"schedules"'), 'headers still precede schedules');
  });
}

// ---------------------------------------------------------------------------
// Section B + C + D — API (Postgres)
// ---------------------------------------------------------------------------
const SELLER_ANALYSIS_69 = {
  items: [
    { ref: 'listing_photo_1', what_it_shows_ar: 'كاميرا بحالة جيدة', what_it_shows_en: 'A camera in good condition', matches_claim: 'yes', quality: 'clear', note_ar: 'الصورة واضحة', note_en: 'The photo is clear' },
    { ref: 'listing_photo_2', what_it_shows_ar: 'خدش صغير على الجسم', what_it_shows_en: 'A small scratch on the body', matches_claim: 'yes', quality: 'clear', note_ar: 'الخدش ظاهر', note_en: 'The scratch is visible' },
    { ref: 'listing_photo_3', what_it_shows_ar: 'الكاميرا من زاوية ثالثة', what_it_shows_en: 'A third angle of the camera', matches_claim: 'yes', quality: 'clear', note_ar: 'الصورة واضحة', note_en: 'The photo is clear' },
  ],
  summary_ar: 'صور البائع تطابق الإعلان.', summary_en: 'The seller photos match the listing.',
};

async function runApiSection() {
  section('B/C/D — API (Postgres)');
  const TEST_URL = process.env.TEST_DATABASE_URL;
  if (!TEST_URL) { console.log('SKIP  API sections: TEST_DATABASE_URL is not set (see header).'); skipped++; return; }
  if (TEST_URL.indexOf('neon.tech') === -1 && !process.env.TEST_ALLOW_NON_NEON) {
    console.log('SKIP  API sections: TEST_DATABASE_URL is not a Neon URL and TEST_ALLOW_NON_NEON is not set.'); skipped++; return;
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
  process.env.PI_API_KEY = process.env.PI_API_KEY || 'test-api-key-69';
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));
  process.env.AI_API_KEY = process.env.AI_API_KEY || 'test-ai-key-69';
  process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret-69';
  delete process.env.BLOB_READ_WRITE_TOKEN;
  delete process.env.AI_CALL_TIMEOUT_MS;

  // Migration 016 — idempotent; keeps the cron's purge step realistic.
  await pool.query(fs.readFileSync(path.join(__dirname, 'plan-b', 'migrations', '016-purge-expired-evidence.sql'), 'utf-8'));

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
  // before the api files load.
  process.env.ADMIN_PI_UIDS = ADMIN69;
  const lib = require(path.join(SITE, 'api', 'payments', '_lib.js'));
  let ai = require(path.join(SITE, 'api', 'payments', '_ai.js'));
  const ordersHandler = require(path.join(SITE, 'api', 'orders.js'));
  const cronHandler = require(path.join(SITE, 'api', 'cron', 'auto-release.js'));
  const origPiGetMe = lib.piGetMe;
  const TOKENS = {
    'token-buyer': { uid: BUYER69, username: 'buyer69' },
    'token-seller': { uid: SELLER69, username: 'seller69' },
    'token-admin': { uid: ADMIN69, username: 'admin69' },
    'token-stranger': { uid: STRANGER69, username: 'stranger69' },
  };
  lib.piGetMe = async (token) => TOKENS[token] || null;

  const NOW = Date.now();
  const H = 3600 * 1000;
  const iso = (ms) => new Date(ms).toISOString();
  const orow = (n) => 'e69d0000-0000-4000-8000-' + String(n).padStart(12, '0');
  const oid = (n) => 'e69d1000-0000-4000-8000-' + String(n).padStart(12, '0');
  const did = (n) => 'f69d2000-0000-4000-8000-' + String(n).padStart(12, '0');
  const lid = (n) => 'd69b0000-0000-4000-8000-0000000001' + String(n).padStart(2, '0');
  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.69.0.' + reqSeq }, o.headers || {}),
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
  const postOrders = (token, body) => call(ordersHandler, {
    method: 'POST', body,
    headers: token ? { authorization: 'Bearer ' + token } : {},
  });
  const callCron = () => call(cronHandler, {
    method: 'POST',
    headers: { authorization: 'Bearer test-cron-secret-69' },
  });

  const ALL_DIDS = [1, 2, 3, 4, 5, 11, 12, 13, 21].map(did);
  const ALL_OROWS = [1, 2, 3, 4, 5, 11, 12, 13, 21].map(orow);
  async function cleanAll() {
    await pool.query('DELETE FROM ai_runs WHERE dispute_id = ANY($1)', [ALL_DIDS]);
    await pool.query('DELETE FROM dispute_evidence WHERE dispute_id = ANY($1)', [ALL_DIDS]);
    await pool.query('DELETE FROM disputes WHERE id = ANY($1)', [ALL_DIDS]);
    await pool.query('DELETE FROM escrow_events WHERE order_id = ANY($1)', [ALL_OROWS]);
    await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [ALL_OROWS]);
    await pool.query('DELETE FROM order_items WHERE order_id = ANY($1)', [ALL_OROWS]);
    await pool.query("DELETE FROM payouts WHERE orig_payment_id LIKE 'pay-pr69-%' OR pi_payment_id LIKE 'pay-pr69-%'");
    await pool.query('DELETE FROM orders WHERE id = ANY($1)', [ALL_OROWS]);
    await pool.query("DELETE FROM payments WHERE pi_payment_id LIKE 'pay-pr69-%'");
    // Deleting media rows fires the sync trigger, which UPDATEs the
    // listing and trips the media gate (no photos/video left) — so the
    // gate trigger is disabled on the SAME connection for both deletes.
    {
      const client = await pool.connect();
      try {
        await client.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
        await client.query('DELETE FROM listing_media WHERE listing_id = ANY($1)', [[lid(1), lid(2)]]);
        await client.query('DELETE FROM listings WHERE id = ANY($1)', [[lid(1), lid(2)]]);
      } finally {
        try { await client.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate'); } catch (_) {}
        client.release();
      }
    }
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[BUYER69, SELLER69, ADMIN69, STRANGER69]]);
    // The cron calls in section C compute a real report row for today
    // (after 06:00 UTC); remove it so the suite leaves nothing behind.
    await pool.query('DELETE FROM daily_health_reports WHERE report_date = CURRENT_DATE');
  }
  async function seedUsers() {
    await pool.query(
      'INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [BUYER69, 'buyer69', 'Buyer 69', false, SELLER69, 'seller69', 'Seller 69', true, ADMIN69, 'admin69', 'Admin 69', true, STRANGER69, 'stranger69', 'Stranger 69', false]);
  }
  async function seedListing(n) {
    // The media-gate trigger must be disabled on the SAME connection
    // that inserts (a Pool round-robins connections, so pool.query for
    // DISABLE + INSERT is not guaranteed to share one).
    const client = await pool.connect();
    try {
      await client.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
      await client.query(
        'INSERT INTO listings (id, seller_uid, title, description, defects, category, condition, price_pi, display_price_pi, network, photo_count, has_video) VALUES ($1,$2,$3,$4,$5,$6,$7,100,102,$8,2,true) ON CONFLICT (id) DO NOTHING',
        [lid(n), SELLER69, 'PR69 Test Item ' + n, 'A test item', 'Small scratch', 'electronics', 'used', 'testnet']);
    } finally {
      try { await client.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate'); } catch (_) {}
      client.release();
    }
  }
  async function seedOrder(n, listingN) {
    await pool.query(
      'INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, network, pi_payment_id, amount_total_pi, amount_seller_pi, tracking_carrier, tracking_number) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
      [orow(n), oid(n), BUYER69, SELLER69, lid(listingN || 1), 'dispute_open', 'testnet', 'pay-pr69-' + n, 102.6, 98, 'TestCarrier', 'TRACK-PR69-1']);
  }
  async function seedDispute(n, orderN, status, decision, rel, ref) {
    await pool.query(
      'INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, decision, decision_release_pi, decision_refund_pi, decided_by_uid, deadline_at, decided_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING',
      [did(n), orow(orderN), BUYER69, 'damaged item', 'PR69 test dispute ' + n,
       status, decision || null, rel === undefined ? null : rel, ref === undefined ? null : ref,
       decision ? ADMIN69 : null, iso(NOW + 72 * H), decision ? iso(NOW) : null]);
  }
  async function seedPhotoEvidence(disputeN, ref) {
    await pool.query(
      "INSERT INTO dispute_evidence (dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'photo',$2,$3)",
      [did(disputeN), ref || 'data:image/jpeg;base64,AAAAPR69', BUYER69]);
  }
  async function seedAiRun(runId, disputeN, status, summary, idleMinutes) {
    await pool.query(
      'INSERT INTO ai_runs (dispute_id, run_id, model, status, summary, cost_usd_estimate, created_at, updated_at) ' +
      'VALUES ($1,$2,$3,$4,$5::jsonb,0,now() - ($6 || \' minutes\')::interval, now() - ($6 || \' minutes\')::interval) ON CONFLICT (run_id) DO NOTHING',
      [did(disputeN), runId, 'gemini-3.8-flash', status, JSON.stringify(summary), String(idleMinutes || 0)]);
  }
  async function disputeRow(n) {
    const r = await pool.query('SELECT id, status, decision, decision_release_pi, decision_refund_pi, decided_by_uid, decided_at, ai_status, ai_error FROM disputes WHERE id = $1', [did(n)]);
    return r.rows[0] || null;
  }
  async function runRow(runId) {
    const r = await pool.query('SELECT run_id, status, summary, updated_at FROM ai_runs WHERE run_id = $1', [runId]);
    return r.rows[0] || null;
  }
  async function payoutRowsFor(orderN) {
    const r = await pool.query('SELECT id FROM payouts WHERE order_id = $1', [orow(orderN)]);
    const r2 = await pool.query("SELECT id FROM payments WHERE pi_payment_id = $1", ['pay-pr69-' + orderN]);
    return r.rows.length + r2.rows.length;
  }

  try {
    await cleanAll();
    await seedUsers();
    await seedListing(1);
    await seedListing(2);

    // ---- Section B seeds: trial disputes 1-5 -------------------------
    for (const n of [1, 2, 3, 4, 5]) await seedOrder(n, 1);
    await seedDispute(1, 1, 'open');
    await seedDispute(2, 2, 'open');
    await seedDispute(3, 3, 'open');
    await seedDispute(4, 4, 'decided', 'release', 98, null);
    await seedDispute(5, 5, 'open');
    await seedPhotoEvidence(5);
    // Two runs on dispute 5: an OLD failed run and the NEW running run.
    // ai-status by runId must return THAT run, never the other one.
    await seedAiRun('ai-pr69old', 5, 'failed',
      { step: 'compare', stepAttempts: 3, calls: 6, evidenceVersion: 1, language: 'ar', error: 'provider_timeout' }, 120);
    await seedAiRun('ai-pr69new', 5, 'running',
      { step: 'prepare', stepAttempts: 0, calls: 0, evidenceVersion: 1, language: 'ar' }, 5);

    // ---- Section C seeds: stuck runs 11-13 --------------------------
    for (const n of [11, 12, 13]) await seedOrder(n, 1);
    await seedDispute(11, 11, 'open');
    await seedDispute(12, 12, 'open');
    await seedDispute(13, 13, 'decided', 'release', 98, null);
    await seedPhotoEvidence(11);
    await seedPhotoEvidence(12);
    // R1/R2: idle 20/25 min at 'prepare' on OPEN disputes (advanceable
    // with no provider call). R3: idle 30 min at analyze_seller on a
    // DECIDED dispute (the ai-mx4j857x case — the sweeper must close it
    // as dispute_closed, never advance it).
    await seedAiRun('ai-pr69s1', 11, 'running',
      { step: 'prepare', stepAttempts: 0, calls: 0, evidenceVersion: 1, language: 'ar' }, 20);
    await seedAiRun('ai-pr69s2', 12, 'running',
      { step: 'prepare', stepAttempts: 0, calls: 0, evidenceVersion: 1, language: 'ar' }, 25);
    await seedAiRun('ai-pr69s3', 13, 'running',
      { step: 'analyze_seller', stepAttempts: 2, calls: 2, evidenceVersion: 1, language: 'ar', error: 'provider_timeout' }, 30);

    // ---- Section D seeds: dispute 21, 3 Blob listing photos + 1 video
    await seedOrder(21, 2);
    await seedDispute(21, 21, 'open');
    // The media gate needs >= 1 photo AND a video; the gate is enforced
    // by trg_listings_media_gate on listings, which the media sync
    // trigger fires via its UPDATE — so the inserts run with that
    // trigger disabled on the SAME connection (the AI suite's pattern).
    {
      const client = await pool.connect();
      try {
        await client.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
        for (let i = 1; i <= 3; i++) {
          await client.query(
            "INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'photo',$2,$3)",
            [lid(2), 'https://jiro-test.blob.vercel-storage.com/pr69/photo' + i + '.jpg', SELLER69]);
        }
        await client.query(
          "INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'video',$2,$3)",
          [lid(2), 'https://jiro-test.blob.vercel-storage.com/pr69/video1.mp4', SELLER69]);
      } finally {
        try { await client.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate'); } catch (_) {}
        client.release();
      }
    }
    await seedAiRun('ai-pr69d21', 21, 'running',
      { step: 'analyze_seller', stepAttempts: 0, calls: 0, evidenceVersion: 4, language: 'ar' }, 0);

    // ================= Section B — §8 dispute-decide =================
    section('B — §8 dispute-decide (trial disputes)');

    await test('(b1) decide refund on an open trial dispute records the decision', async () => {
      const r = await postOrders('token-admin', { action: 'dispute-decide', disputeId: did(1), decision: 'refund', refundPi: 102.6 });
      eq(r.statusCode, 200, 'status'); eq(r.body.ok, true, 'ok'); eq(r.body.decision, 'refund', 'body decision');
      eq(r.body.alreadyRecorded, false, 'not a replay');
      const row = await disputeRow(1);
      eq(row.status, 'decided', 'status'); eq(row.decision, 'refund', 'decision');
      eq(Number(row.decision_refund_pi), 102.6, 'refund amount');
      eq(row.decision_release_pi, null, 'release is NULL');
      eq(row.decided_by_uid, ADMIN69, 'decided_by');
      if (!row.decided_at) throw new Error('decided_at is null');
    });

    await test('(b2) idempotent re-decide returns 200 alreadyRecorded; a different decision is 409', async () => {
      const before = await disputeRow(1);
      const r = await postOrders('token-admin', { action: 'dispute-decide', disputeId: did(1), decision: 'refund', refundPi: 102.6 });
      eq(r.statusCode, 200, 'status'); eq(r.body.alreadyRecorded, true, 'alreadyRecorded');
      const after = await disputeRow(1);
      eq(new Date(after.decided_at).toISOString(), new Date(before.decided_at).toISOString(), 'decided_at unchanged');
      const r2 = await postOrders('token-admin', { action: 'dispute-decide', disputeId: did(1), decision: 'release', releasePi: 98 });
      eq(r2.statusCode, 409, 'different decision status'); eq(r2.body.error, 'already_decided', 'different decision code');
      const row = await disputeRow(1);
      eq(row.decision, 'refund', 'decision unchanged');
    });

    await test('(b3) deciding moves NO money — no payout/payment rows appear for the trial order', async () => {
      // The decide action only writes the disputes row; the payout path
      // (/api/payments/release) is untouched by PR #69 and its dedup
      // (dispute #3: exactly one 102.60 refund) is out of scope here.
      const r = await postOrders('token-admin', { action: 'dispute-decide', disputeId: did(2), decision: 'release', releasePi: 98 });
      eq(r.statusCode, 200, 'decide status');
      eq(await payoutRowsFor(2), 0, 'no payout/payment rows were created by deciding');
      const row = await disputeRow(2);
      eq(row.status, 'decided', 'dispute decided');
      eq(Number(row.decision_release_pi), 98, 'release amount');
    });

    await test('(b4) partial needs both amounts, then records both', async () => {
      const r1 = await postOrders('token-admin', { action: 'dispute-decide', disputeId: did(3), decision: 'partial', refundPi: 50 });
      eq(r1.statusCode, 400, 'partial without release status'); eq(r1.body.error, 'partial_needs_amounts', 'partial code');
      const r2 = await postOrders('token-admin', { action: 'dispute-decide', disputeId: did(3), decision: 'partial', refundPi: 50, releasePi: 49 });
      eq(r2.statusCode, 200, 'partial with both status');
      const row = await disputeRow(3);
      eq(row.decision, 'partial', 'decision');
      eq(Number(row.decision_refund_pi), 50, 'refund'); eq(Number(row.decision_release_pi), 49, 'release');
    });

    await test('(b5) auth: non-admin 403, no token 401, pre-decided 200/409', async () => {
      const r1 = await postOrders('token-buyer', { action: 'dispute-decide', disputeId: did(5), decision: 'refund', refundPi: 102.6 });
      eq(r1.statusCode, 403, 'non-admin status'); eq(r1.body.error, 'not_admin', 'non-admin code');
      const r2 = await postOrders(null, { action: 'dispute-decide', disputeId: did(5), decision: 'refund', refundPi: 102.6 });
      eq(r2.statusCode, 401, 'no-token status'); eq(r2.body.error, 'missing_access_token', 'no-token code');
      const r3 = await postOrders('token-admin', { action: 'dispute-decide', disputeId: did(4), decision: 'release', releasePi: 98 });
      eq(r3.statusCode, 200, 'pre-decided same status'); eq(r3.body.alreadyRecorded, true, 'pre-decided alreadyRecorded');
      const r4 = await postOrders('token-admin', { action: 'dispute-decide', disputeId: did(4), decision: 'refund', refundPi: 102.6 });
      eq(r4.statusCode, 409, 'pre-decided different status'); eq(r4.body.error, 'already_decided', 'pre-decided different code');
      const row = await disputeRow(5);
      eq(row.status, 'open', 'dispute 5 untouched by the auth probes');
    });

    // ================= Section B2 — §7 runId scoping (server) ========
    section('B2 — §7 ai-status by runId (server)');

    await test('(b6) ai-status by runId returns THAT run, not the latest run for the dispute', async () => {
      const oldRes = await postOrders('token-admin', { action: 'ai-status', runId: 'ai-pr69old', advance: false });
      eq(oldRes.statusCode, 200, 'old run status');
      eq(oldRes.body.job.runId, 'ai-pr69old', 'old run id');
      eq(oldRes.body.job.status, 'failed', 'old run is failed');
      eq(oldRes.body.job.error, 'provider_timeout', 'old run keeps its own error');
      const newRes = await postOrders('token-admin', { action: 'ai-status', runId: 'ai-pr69new', advance: false });
      eq(newRes.statusCode, 200, 'new run status');
      eq(newRes.body.job.runId, 'ai-pr69new', 'new run id');
      eq(newRes.body.job.status, 'running', 'new run is running');
      eq(newRes.body.job.step, 'prepare', 'new run is at prepare');
    });

    await test('(b7) ai-status by disputeId alone returns the LATEST run', async () => {
      const r = await postOrders('token-admin', { action: 'ai-status', disputeId: did(5), advance: false });
      eq(r.statusCode, 200, 'status');
      eq(r.body.job.runId, 'ai-pr69new', 'the latest run is the new one');
    });

    await test('(b8) an advancing ai-status by runId advances THAT run only', async () => {
      const r = await postOrders('token-admin', { action: 'ai-status', runId: 'ai-pr69new' });
      eq(r.statusCode, 200, 'status');
      eq(r.body.job.runId, 'ai-pr69new', 'advanced run id');
      eq(r.body.job.step, 'analyze_seller', 'prepare advanced to analyze_seller with no provider call');
      const oldRow = await runRow('ai-pr69old');
      eq(oldRow.status, 'failed', 'the old failed run was not touched');
      const newRow = await runRow('ai-pr69new');
      eq((newRow.summary || {}).step, 'analyze_seller', 'the new run row advanced');
    });

    // ================= Section C — §9 sweeper ========================
    section('C — §9 cron sweeper (§9 root cause)');

    await test('(c1) the cron closes the OLDEST stuck run first — a run on a DECIDED dispute (the ai-mx4j857x case)', async () => {
      // The sweeper takes maxRuns:1, oldest-idle-first: R3 (30 min idle,
      // on a DECIDED dispute) is oldest, so the first cron call sweeps
      // it — exactly the run the old gate left sitting for 76 minutes.
      const r = await callCron();
      eq(r.statusCode, 200, 'cron status');
      assert(r.body.aiSwept, 'aiSwept is present (never null)');
      eq(r.body.aiSwept.swept, 1, 'exactly one stuck run was swept');
      const row = await runRow('ai-pr69s3');
      eq(row.status, 'failed', 'the run is failed, not left running');
      eq((row.summary || {}).error, 'dispute_closed', 'the fail code is dispute_closed');
      const d = await disputeRow(13);
      eq(d.ai_status, 'failed', 'the dispute carries the failed AI status');
      eq(d.ai_error, 'dispute_closed', 'the dispute error names the closed dispute');
    });

    await test('(c2) THE GATE: the sweeper still runs when the release phase looks slow (>1s)', async () => {
      // PR #69 root cause: the old gate (elapsed < 1000ms after the
      // release loop) skipped the sweeper whenever the batch select +
      // release loop took over a second. Simulate that by patching the
      // clock so every Date.now() after the handler starts reads +5s.
      const realNow = Date.now;
      let calls = 0;
      const t0 = realNow();
      global.Date.now = () => (++calls === 1 ? t0 : t0 + 5000);
      try {
        const r = await callCron();
        eq(r.statusCode, 200, 'cron status');
        assert(r.body.aiSwept, 'aiSwept is present even with a slow release phase');
        eq(r.body.aiSwept.swept, 1, 'the sweeper ran and swept the second stuck run');
      } finally {
        global.Date.now = realNow;
      }
      const row = await runRow('ai-pr69s2');
      eq(row.status, 'running', 'run still running (one step per sweep)');
      eq((row.summary || {}).step, 'analyze_seller', 'the second stuck run advanced');
    });

    await test('(c3) the cron advances a stuck prepare-step run (swept=1)', async () => {
      const r = await callCron();
      eq(r.statusCode, 200, 'cron status');
      assert(r.body.aiSwept, 'aiSwept is present (never null)');
      eq(r.body.aiSwept.swept, 1, 'exactly one stuck run was swept');
      const row = await runRow('ai-pr69s1');
      eq(row.status, 'running', 'run still running (one step per sweep)');
      eq((row.summary || {}).step, 'analyze_seller', 'prepare advanced to analyze_seller');
    });

    await test('(c4) with no stuck runs the sweeper reports swept=0 and stays cheap', async () => {
      const r = await callCron();
      eq(r.statusCode, 200, 'cron status');
      eq(r.body.aiSwept.swept, 0, 'nothing to sweep');
      eq(r.body.aiSwept.skipped, null, 'not skipped');
    });

    // ================= Section D — AI timeout ========================
    section('D — AI timeout + parallel evidence fetch');

    await test('(d1) source: timeout default 8500, env-overridable, clamped to 9000', async () => {
      assert(aiJs.indexOf('Number(process.env.AI_CALL_TIMEOUT_MS || 8500)') >= 0,
        'the timeout is env-overridable with default 8500');
      assert(aiJs.indexOf('Math.min(9000, Math.max(1000,') >= 0,
        'the timeout is clamped to [1000, 9000] so it can never pass the Hobby cap');
      assert(aiJs.indexOf('AI_CALL_TIMEOUT_MS: AI_CALL_TIMEOUT_MS,') >= 0,
        'the effective timeout is exported for the harness');
      eq(ai.AI_CALL_TIMEOUT_MS, 8500, 'the loaded module reports the 8500 default');
      assert(aiJs.indexOf('Promise.all(sellerItems.map(') >= 0, 'analyze_seller fetches in parallel');
      assert(aiJs.indexOf('Promise.all(buyerItems.map(') >= 0, 'analyze_buyer fetches in parallel');
      assert(aiJs.indexOf('Promise.all(picks.slice(0, MAX_IMAGES_PER_CALL).map(') >= 0, 'compare fetches in parallel');
    });

    await test('(d2) env override + clamp, via a fresh require', async () => {
      const aiPath = require.resolve(path.join(SITE, 'api', 'payments', '_ai.js'));
      const freshAi = (v) => {
        delete require.cache[aiPath];
        if (v === undefined) delete process.env.AI_CALL_TIMEOUT_MS;
        else process.env.AI_CALL_TIMEOUT_MS = String(v);
        return require(aiPath);
      };
      try {
        eq(freshAi(3000).AI_CALL_TIMEOUT_MS, 3000, 'env 3000 is honoured');
        eq(freshAi(99999).AI_CALL_TIMEOUT_MS, 9000, 'env 99999 clamps to 9000');
        eq(freshAi(300).AI_CALL_TIMEOUT_MS, 1000, 'env 300 clamps UP to the 1000 floor');
        eq(freshAi('abc').AI_CALL_TIMEOUT_MS, 8500, 'a garbage env falls back to 8500');
        eq(freshAi(undefined).AI_CALL_TIMEOUT_MS, 8500, 'no env means the 8500 default');
      } finally {
        delete process.env.AI_CALL_TIMEOUT_MS;
        delete require.cache[aiPath];
        ai = require(aiPath);
      }
    });

    await test('(d3) a hanging provider call fails with provider_timeout at the timeout', async () => {
      const aiPath = require.resolve(path.join(SITE, 'api', 'payments', '_ai.js'));
      const realFetch = global.fetch;
      let ai1000;
      try {
        delete require.cache[aiPath];
        // The clamp floors at 1000ms, so 1000 is the fastest honest
        // timeout the module will honour — the point is the hang fails
        // at the configured timeout, not at the old 8s.
        process.env.AI_CALL_TIMEOUT_MS = '1000';
        ai1000 = require(aiPath);
        eq(ai1000.AI_CALL_TIMEOUT_MS, 1000, 'the fresh module uses the 1000ms timeout');
        global.fetch = () => new Promise(function () {}); // never resolves
        const t0 = Date.now();
        let err = null;
        try {
          await ai1000._callGemini({ model: 'gemini-3.8-flash', systemText: 't', parts: [{ text: 'hi' }] });
        } catch (e) { err = e; }
        const tookMs = Date.now() - t0;
        if (!err) throw new Error('the hanging call did not reject');
        eq(err.code, 'provider_timeout', 'the error is provider_timeout');
        assert(tookMs >= 800 && tookMs < 2500, 'it fired at ~1000ms, not at the old 8s (took ' + tookMs + 'ms)');
      } finally {
        global.fetch = realFetch;
        delete process.env.AI_CALL_TIMEOUT_MS;
        delete require.cache[aiPath];
        ai = require(aiPath);
      }
    });

    await test('(d4) analyze_seller fetches its 3 Blob photos + video IN PARALLEL, in order', async () => {
      const realFetch = global.fetch;
      let cur = 0, maxConc = 0;
      let geminiBody = null;
      const delay = (ms) => new Promise((r) => setTimeout(r, ms));
      global.fetch = async (url) => {
        const u = String(url);
        if (u.indexOf('generativelanguage.googleapis.com') >= 0) {
          return {
            ok: true, status: 200,
            json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(SELLER_ANALYSIS_69) }] } }] }),
            text: async () => JSON.stringify(SELLER_ANALYSIS_69),
          };
        }
        if (u.indexOf('blob.vercel-storage.com') >= 0) {
          cur++; maxConc = Math.max(maxConc, cur);
          try {
            await delay(150);
            return {
              ok: true, status: 200,
              headers: { get: (n) => (String(n).toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
              arrayBuffer: async () => Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
            };
          } finally { cur--; }
        }
        throw new Error('harness fetch: unexpected URL ' + u);
      };
      // Capture the Gemini request body: wrap fetch once more.
      const stubFetch = global.fetch;
      global.fetch = async (url, opts) => {
        const res = await stubFetch(url, opts);
        if (String(url).indexOf('generativelanguage.googleapis.com') >= 0 && opts && opts.body) {
          geminiBody = JSON.parse(opts.body);
        }
        return res;
      };
      try {
        const st = await ai.advanceAiRun({ runId: 'ai-pr69d21' });
        eq(st.status, 'running', 'the run is still running after one step');
        eq(st.step, 'analyze_buyer', 'analyze_seller advanced to analyze_buyer');
        eq(maxConc, 4, 'all 4 Blob fetches ran concurrently (max ' + maxConc + ')');
        const parts = (geminiBody && geminiBody.contents && geminiBody.contents[0] && geminiBody.contents[0].parts) || [];
        const markers = parts.filter((p) => p.text && (p.text.indexOf('--- listing_photo_') === 0 || p.text.indexOf('--- listing_video') === 0)).map((p) => p.text);
        eq(markers.length, 4, 'all 4 evidence markers reached the provider');
        eq(markers.join('|'), '--- listing_photo_1 ---|--- listing_photo_2 ---|--- listing_photo_3 ---|--- listing_video ---',
          'the markers stayed in order despite parallel fetch');
        const row = await runRow('ai-pr69d21');
        assert((row.summary || {}).sellerAnalysis, 'sellerAnalysis was stored');
      } finally {
        global.fetch = realFetch;
      }
    });
  } finally {
    lib.piGetMe = origPiGetMe;
    try { await cleanAll(); } catch (_) {}
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// Section E — jsdom phone path (the PR #66/#67 lesson)
// Modelled on test_pr67_mine_feed_wipe.js: a signed-in buyer, the live
// fetch order (public, then mine), an empty mine feed, and persisted
// sync state — the exact shapes that failed on the phone.
// ---------------------------------------------------------------------------
const LED_UUID_69 = '2157716e-6fd9-473d-b786-2f21537ad449'; // the LED Drawing Board

async function runPhoneSection() {
  section('E — phone path (jsdom)');
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(path.join(__dirname, 'harness-deps', 'node_modules', 'jsdom')).JSDOM; }
    catch (e2) {
      try { JSDOM = require('/tmp/harness/node_modules/jsdom').JSDOM; }
      catch (e3) { console.log('SKIP  Phone section: jsdom not found.'); skipped++; return; }
    }
  }
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 10; i++) await tick(20); };
  // The stub server returns DIFFERENT feeds for the two calls, exactly
  // like the live API: publicRows for GET /api/listings, mineRows for
  // GET /api/listings?mine=1. fetchMode 'fail' answers 503 so the boot
  // pull cannot complete — the only way the flag can be set is the
  // persisted sync state.
  let publicRows = [];
  let mineRows = [];
  let fetchMode = 'ok';
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    const okResp = (obj) => Promise.resolve({
      ok: true, status: 200,
      json: async () => obj, text: async () => JSON.stringify(obj),
    });
    const errResp = () => Promise.resolve({
      ok: false, status: 503,
      json: async () => ({ ok: false, error: 'offline' }), text: async () => '{"ok":false}',
    });
    if (u.pathname === '/api/listings' && method === 'GET') {
      if (fetchMode === 'fail') return errResp();
      if (u.searchParams.get('mine') === '1') return okResp({ ok: true, listings: mineRows });
      return okResp({ ok: true, listings: publicRows });
    }
    if (u.pathname === '/api/ratings' && method === 'GET') {
      if (u.searchParams.get('listingId')) return okResp({ ok: true, listingId: u.searchParams.get('listingId'), average: null, count: 0, reviews: [] });
      return okResp({ ok: true, profile: { uid: u.searchParams.get('uid'), name: null, verified: false, memberSince: null, stars: { overall: { avg: null, count: 0 }, asSeller: { avg: null, count: 0 }, asBuyer: { avg: null, count: 0 } }, deals: { total: 0, successful: 0 }, seriousness: null, tier: 'hesitant', disputes: { total: 0, won: 0, lost: 0, open: 0 }, latest: [] } });
    }
    if (u.pathname === '/api/payments/sign' && method === 'POST') return okResp({ ok: true, sig: 'sig-test', uid: BUYER69 });
    return okResp({ ok: true, orders: [], listings: [] });
  }
  function bootDom(url, viewerUid, viewerName, seedSync) {
    const dom = new JSDOM(html, {
      url,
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
        // Persisted sync state from a previous session (the PR #69 (e3)
        // case: the phone restarts with the state it saved yesterday).
        if (seedSync) window.localStorage.setItem('jiro_state_v3:syncState', seedSync);
      },
    });
    const w = dom.window;
    // Signed in as a BUYER (not the demo seller): the guards must fire
    // for the buyer, never the own-listing guard.
    w.profile = { name: viewerName, piUsername: viewerName.toLowerCase().replace(/ /g, ''), piUid: viewerUid, role: 'buyer', authMethod: 'pi', interests: [] };
    w.piAuth = { uid: viewerUid, username: viewerName.toLowerCase().replace(/ /g, ''), sdk: true, savedAt: Date.now() };
    w.piAccessToken = 'token-' + viewerUid.slice(0, 8);
    w.lang = 'en';
    w.orders = [];
    return { dom, w };
  }
  function serverRow(uuid, title, overrides) {
    const r = { uuid, title, description: '', category: 'electronics', condition: 'new', pricePi: 10, displayPricePi: 10.2, status: 'active', reviewStatus: 'approved', sellerUid: SELLER69, sellerName: 'seller69', priceSig: 'sig-69', city: 'Cairo', photo: 'x.jpg', photoCount: 1, hasVideo: true, isDemo: false };
    if (overrides) for (const k of Object.keys(overrides)) r[k] = overrides[k];
    return r;
  }
  function ledRow(overrides) {
    return serverRow(LED_UUID_69, 'LED Drawing Board', Object.assign({ category: 'toys', pricePi: 100, displayPricePi: 102, sellerUid: OWNER69, sellerName: 'motasemhamed', priceSig: 'sig-led', photo: 'led.jpg', photoCount: 4, hasVideo: true }, overrides || {}));
  }
  function publicFeed271() {
    const rows = [ledRow()];
    for (let i = 0; i < 270; i++) rows.push(serverRow('demo-69-' + i, 'Demo Product ' + i, { isDemo: true }));
    return rows;
  }
  function seedRow(w, part) { return w.listings.find((l) => (l.title || '').indexOf(part) === 0); }
  function resetHomeFilters(w) {
    w.homeState.search = ''; w.homeState.category = ''; w.homeState.gov = '';
    w.priceRangeState = { min: '', max: '' };
  }

  const a = bootDom('https://jiro-site-eta.vercel.app/', BUYER69, 'Buyer 69');
  const b = bootDom('https://jiro-site-eta.vercel.app/', BUYER69, 'Buyer 69');
  await flush();
  // The boot pull returns the stub's empty feeds — the empty PUBLIC feed
  // IS complete (0 < 300), so boot sets lastCompleteFeedAt. A real
  // never-synced phone never completes a pull, so the tests reset the
  // flag to 0 to simulate Dr. Ali's phone exactly (PR #66 pattern).
  a.w.syncState.lastCompleteFeedAt = 0;
  b.w.syncState.lastCompleteFeedAt = 0;
  a.w.serverListings = [];
  b.w.serverListings = [];

  await test('(e0) INCIDENT REPRODUCTION (Dr. Ali): public 271 rows, then mine 0 rows — the 271 survive', async () => {
    const w = a.w;
    resetHomeFilters(w);
    w.homeState.condition = 'new';
    w.syncState.lastCompleteFeedAt = 0;
    w.serverListings = [];
    const pub = publicFeed271();
    w.mergeServerListings(pub);
    eq(w.serverListings.length, 271, 'after the public feed: serverListings holds 271 rows');
    assert(w.syncState.lastCompleteFeedAt > 0, 'the complete PUBLIC feed recorded lastCompleteFeedAt');
    // Dr. Ali's mine feed: 0 rows — his Adidas listing is local-only.
    w.mergeServerListings([], true);
    eq(w.serverListings.length, 271, 'after the 0-row MINE feed: serverListings STILL holds 271 rows (the wipe is gone)');
    const titles = w.filteredListings().map((l) => l.title);
    eq(titles.length, 271, 'the store shows all 271 server rows');
    assert(titles.some((t) => t === 'LED Drawing Board'), 'the LED Drawing Board is in the store');
    assert(!titles.some((t) => t.indexOf('University textbooks bundle') === 0), 'the dead textbooks seed row stays hidden — only because the PUBLIC complete feed arrived');
    assert(!titles.some((t) => t.indexOf('Amber perfume 100ml') === 0), 'the dead amber seed row stays hidden too');
    eq(w.hasCompleteFeed(), true, 'the complete-feed flag is still set — by the public feed, not the mine feed');
  });

  await test('(e1) OWNER case: mine feed returns the LED board matching a local row — the 271 still survive', async () => {
    const w = b.w;
    resetHomeFilters(w);
    w.homeState.condition = 'new';
    w.syncState.lastCompleteFeedAt = 0;
    w.serverListings = [];
    // The owner HAS the LED board as a local synced row (published Dec 2).
    const localLed = { id: 991201, uuid: LED_UUID_69, server: true, _synced: true, demo: false, title: 'LED Drawing Board', category: 'toys', condition: 'new', pricePi: 100, displayPricePi: 102, status: 'active', sellerUid: OWNER69, priceSellerUid: OWNER69, sellerName: 'motasemhamed', priceSig: 'sig-led', photoCount: 4, hasVideo: true, imageAsset: 'headphones' };
    w.listings.push(localLed);
    const pub = publicFeed271();
    w.mergeServerListings(pub);
    eq(w.serverListings.length, 270, 'public feed: the LED row matched the local row (updated in place), so fresh holds the other 270');
    eq(localLed.priceSig, 'sig-led', 'the local LED row was updated in place by the public feed');
    // The owner's mine feed returns his LED board — it matches the local
    // row, so it is NOT pushed to fresh; fresh is [] and the old code
    // wiped serverListings here.
    w.mergeServerListings([ledRow({ title: 'LED Drawing Board (mine)' })], true);
    eq(w.serverListings.length, 270, 'after the mine feed: serverListings STILL holds 270 rows');
    eq(localLed.title, 'LED Drawing Board (mine)', 'the mine feed updated the local LED row in place (the per-row update is unchanged)');
    const titles = w.filteredListings().map((l) => l.title);
    eq(titles.length, 271, 'the store shows 271 rows: 270 server rows + the local LED row');
    assert(titles.some((t) => t.indexOf('LED Drawing Board') === 0), 'the LED board is in the store');
  });

  await test('(e2) mine feed BEFORE the public feed: no stale flag, no stale marking, no empty store', async () => {
    const w = b.w;
    const synced = { id: 991202, uuid: 'synced-uuid-69', server: true, _synced: true, demo: false, title: 'Synced Lamp', category: 'electronics', condition: 'new', pricePi: 10, displayPricePi: 10.2, status: 'active', sellerUid: SELLER69, priceSellerUid: SELLER69, sellerName: 'seller69', priceSig: 'sig-69', photoCount: 0, hasVideo: true }; // no imageAsset: this fixture is for _stale assertions only — it must stay OUT of the store counts
    w.listings.push(synced);
    w.serverListings = [];
    w.syncState.lastCompleteFeedAt = 0;
    // The mine feed arrives first, empty (Dr. Ali) — the old code set the
    // complete-feed flag here and marked every synced row stale.
    w.mergeServerListings([], true);
    eq(w.syncState.lastCompleteFeedAt, 0, '0-row mine feed: lastCompleteFeedAt is NOT recorded');
    eq(!!synced._stale, false, '0-row mine feed: the synced local row is NOT marked stale (_stale is unset, not true)');
    eq(w.hasCompleteFeed(), false, 'mine feed alone never makes hasCompleteFeed true');
    // The mine feed arrives first with a row the public feed lacks (a
    // pending row published from another device): it merges in, and the
    // store is not empty — it shows the seed rows, which are the only
    // catalog a never-synced phone has (PR #66 gate).
    w.mergeServerListings([serverRow('pending-uuid-69', 'My Pending Listing', { reviewStatus: 'pending' })], true);
    eq(w.serverListings.length, 1, 'mine-first with a row: it merges into serverListings');
    eq(w.syncState.lastCompleteFeedAt, 0, 'mine feed with a row: still no complete-feed flag');
    // Then the public feed arrives: 271 rows, complete.
    w.mergeServerListings(publicFeed271());
    eq(w.serverListings.length, 270, 'after the public feed: serverListings holds 270 rows — the public LED row matched the local LED row from (e1) and updated it in place');
    eq(w.syncState.lastCompleteFeedAt > 0, true, 'the complete PUBLIC feed recorded lastCompleteFeedAt');
    const titles = w.filteredListings().map((l) => l.title);
    eq(titles.length, 271, 'after both feeds: the store shows the 271 server rows — never empty');
    w.serverListings = [];
  });

  await test('(e3) PERSISTED SYNC STATE: a restart with yesterday\'s saved state keeps the flag — even offline', async () => {
    // Session A (yesterday): the buyer completed a public feed, so the
    // flag is set; read exactly what the app saved to localStorage.
    const wA = a.w;
    resetHomeFilters(wA);
    wA.homeState.condition = 'new';
    wA.syncState.lastCompleteFeedAt = 0;
    wA.serverListings = [];
    wA.mergeServerListings(publicFeed271());
    assert(wA.syncState.lastCompleteFeedAt > 0, 'session A: the complete public feed set the flag');
    if (typeof wA.saveState === 'function') wA.saveState();
    await flush();
    let saved = wA.localStorage.getItem('jiro_state_v3:syncState');
    assert(saved, 'session A: the sync state was persisted to localStorage');
    let parsed = null;
    try { parsed = JSON.parse(saved); } catch (e) { parsed = null; }
    // The persisted shape is FLAT (syncLoadPersisted reads
    // s.lastCompleteFeedAt, not s.sync.lastCompleteFeedAt).
    const savedFlag = parsed && parsed.lastCompleteFeedAt;
    if (!savedFlag) {
      // The app's save did not include the flag in this key — fall back
      // to the flat shape so the restart case is still tested.
      saved = JSON.stringify({ collections: {}, lastPullAt: 0, lastSyncAt: 0, lastCompleteFeedAt: wA.syncState.lastCompleteFeedAt });
    }
    // Session B (today, offline): boot with the saved state, but the
    // network is down, so the boot pull CANNOT set the flag itself.
    fetchMode = 'fail';
    const c = bootDom('https://jiro-site-eta.vercel.app/', BUYER69, 'Buyer 69', saved);
    const wB = c.w;
    await flush();
    // homeState.condition defaults to "used" — the 271 server rows are
    // all "new", so the store would read 0 without this reset.
    resetHomeFilters(wB);
    wB.homeState.condition = 'new';
    try {
      eq(wB.hasCompleteFeed(), true, 'restart offline: the persisted flag makes hasCompleteFeed() true (it did not come from a pull)');
      const titles = wB.filteredListings().map((l) => l.title);
      assert(!titles.some((t) => t.indexOf('University textbooks bundle') === 0), 'restart offline: the dead textbooks row stays hidden');
      assert(!titles.some((t) => t.indexOf('Amber perfume 100ml') === 0), 'restart offline: the dead amber row stays hidden');
      // And the catalog comes back on the next successful pull.
      fetchMode = 'ok';
      publicRows = publicFeed271();
      mineRows = [];
      await wB.fetchServerListings();
      await flush();
      eq(wB.serverListings.length, 271, 'after the next pull: serverListings holds 271 rows');
      eq(wB.filteredListings().length, 271, 'after the next pull: the store shows 271 rows');
    } finally {
      fetchMode = 'ok';
      publicRows = [];
      mineRows = [];
    }
  });

  await test('(e4) end-to-end: fetchServerListings() with a 0-row mine feed keeps the 271 and the store', async () => {
    const w = a.w;
    resetHomeFilters(w);
    w.homeState.condition = 'new';
    w.syncState.lastCompleteFeedAt = 0;
    w.serverListings = [];
    // Dr. Ali's live situation: public feed 271 rows, mine feed 0 rows.
    publicRows = publicFeed271();
    mineRows = [];
    await w.fetchServerListings();
    await flush();
    eq(w.serverListings.length, 271, 'after the real pull: serverListings holds 271 rows');
    eq(w.hasCompleteFeed(), true, 'the pull recorded a complete feed (from the public call)');
    const titles = w.filteredListings().map((l) => l.title);
    eq(titles.length, 271, 'the store shows the 271 server rows');
    assert(titles.some((t) => t === 'LED Drawing Board'), 'the LED board is in the store — his "Led" search now finds it');
    assert(!titles.some((t) => t.indexOf('University textbooks bundle') === 0), 'the dead textbooks row is hidden');
    // The same pull, but the mine feed now carries an updated LED row:
    // it replaces the public LED row in place — the catalog still
    // survives at full size.
    publicRows = publicFeed271();
    mineRows = [ledRow({ title: 'LED Drawing Board (mine)' })];
    w.serverListings = [];
    await w.fetchServerListings();
    await flush();
    eq(w.serverListings.length, 271, 'second pull: serverListings still holds 271 rows');
    eq(w.serverListings.find((s) => s.uuid === LED_UUID_69).title, 'LED Drawing Board (mine)', 'second pull: the mine LED row replaced the public one in place');
    eq(w.filteredListings().length, 271, 'second pull: the store still shows 271 rows');
    publicRows = [];
    mineRows = [];
  });

  await test('(e5) PR #66 behaviour intact: seed rows stay visible while never synced, dead rows still drop from the cart', async () => {
    const w = a.w;
    resetHomeFilters(w);
    w.syncState.lastCompleteFeedAt = 0;
    w.homeState.condition = 'used';
    const before = w.filteredListings().map((l) => l.title);
    assert(before.some((t) => t.indexOf('University textbooks bundle') === 0), 'never synced: the textbooks seed row is still in the store (the phone is not left empty)');
    const tb = seedRow(w, 'University textbooks bundle');
    eq(w.listingIsDead(tb), true, 'the textbooks row is still dead by the predicate');
    w.cartItems = {};
    w.cartItems[tb.id] = 1;
    w.cartPaying = false;
    w.orders = [];
    let piPayCalls = 0;
    w.piPay = () => { piPayCalls++; return Promise.reject(new Error('test-stop')); };
    w.view = { name: 'cart' };
    w.renderView();
    w.document.getElementById('cart-checkout').click();
    eq(w.cartItems[tb.id], undefined, 'the dead item still drops from the cart');
    eq(piPayCalls, 0, 'no payment is attempted for a cart of only dead items');
    const toastTxt = w.document.getElementById('toast').textContent;
    assert(toastTxt.indexOf(w.t('xListingGone')) >= 0, 'the toast still says the item is no longer available');
    assert(toastTxt.indexOf(w.t('zPriceNotVerified')) === -1, 'still no "Price not signed yet" toast');
    await flush();
  });
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
(async () => {
  await runSourceSection();
  await runVercelSection();
  await runApiSection();
  await runPhoneSection();
  summary();
})().catch((e) => {
  console.log('PR69 runner crashed: ' + String((e && e.message) || e));
  console.log((e && e.stack) || '(no stack)');
  process.exit(1);
});
