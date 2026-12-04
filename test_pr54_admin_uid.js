// Jiro — PR #54 admin checks bound to Pi uid (Claude-audit H-6).
// The owner chose (ج): uid-only, NO second admin (2026-12-03).
//
// What PR #54 builds (no migration, no new i18n key, no new function):
//   * api/_lib.js + api/payments/_lib.js: ADMIN_PI_USERNAMES /
//     isAdminUsername(username) are GONE. Replaced by ADMIN_PI_UIDS /
//     isAdminUid(uid): env ADMIN_PI_UIDS (comma-separated 36-char UUIDs),
//     falling back to the owner uid ffa50fa0-0cff-4e81-8914-d1a2bb8dc6d8
//     when the var is unset. A malformed entry is ignored — never
//     granted, never fails open. Reuses the existing isValidPiUid.
//   * All 18 call sites (a2u, admin, release, sign, listings x3,
//     orders x11): lib.isAdminUsername(me.username) ->
//     lib.isAdminUid(me.uid). No behaviour change for the owner.
//   * index.html: the admin-room UI gate moves from the Pi username to
//     the Pi uid (ADMIN_PI_UIDS, piAuth.uid). The server list stays
//     authoritative; the client list is the UI gate only.
//   * Test maintenance: test_f7 M4 block rewritten for the uid API
//     (SITE is now __dirname-based), test_seed_order env switched to
//     ADMIN_PI_UIDS. Suites that call server admin endpoints with a
//     fixture admin uid set ADMIN_PI_UIDS before requiring api files
//     (same pattern test_seed_order always used).
//
// Run from this scratch root:
//   TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/jiro_test_uploads"
//     TEST_ALLOW_NON_NEON=1 node test_pr54_admin_uid.js
// Sections A and B need no DB; section C needs the test Postgres with
// schema + AI migration + 001-010 (same as PR #48-#53).
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const SITE = path.join(__dirname, 'jiro-site');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');
const apiLibJs = fs.readFileSync(path.join(SITE, 'api', '_lib.js'), 'utf-8');
const payLibJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_lib.js'), 'utf-8');

const OWNER = 'ffa50fa0-0cff-4e81-8914-d1a2bb8dc6d8';
const OTHER = '22222222-2222-4222-8222-222222222222';
const THIRD = '33333333-3333-4333-8333-333333333333';
const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];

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
  console.log('\nPR54: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}

// Walk api/**/*.js and return { file, src } pairs.
function apiJsFiles() {
  const out = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) out.push({ file: p, src: fs.readFileSync(p, 'utf-8') });
    }
  })(path.join(SITE, 'api'));
  return out;
}

// ---------------------------------------------------------------------------
// Section A — source markers (no DB)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  section('A — source markers');

  await test('(a1) the username admin check is gone from every api .js file', () => {
    const files = apiJsFiles();
    assert(files.length >= 15, 'api tree has ' + files.length + ' js files');
    for (const f of files) {
      assert(f.src.indexOf('isAdminUsername') === -1, 'no isAdminUsername in ' + path.relative(SITE, f.file));
      assert(f.src.indexOf('ADMIN_PI_USERNAMES') === -1, 'no ADMIN_PI_USERNAMES in ' + path.relative(SITE, f.file));
      assert(f.src.indexOf('motasemhamed') === -1, 'no motasemhamed fallback in ' + path.relative(SITE, f.file));
    }
  });

  await test('(a2) all 19 call sites use lib.isAdminUid(me.uid)', () => {
    let n = 0;
    for (const f of apiJsFiles()) n += (f.src.match(/\.isAdminUid\(me\.uid\)/g) || []).length;
    eq(n, 19, 'isAdminUid(me.uid) call sites (18 + 1 PR #57 health read in handleHealthRead)');
    for (const f of apiJsFiles()) {
      assert((f.src.match(/\.isAdminUsername\(me\.username\)/g) || []).length === 0, 'no stale call in ' + path.relative(SITE, f.file));
    }
  });

  await test('(a3) both _lib.js copies export ADMIN_PI_UIDS + isAdminUid with the owner fallback', () => {
    for (const [name, src] of [['api/_lib.js', apiLibJs], ['api/payments/_lib.js', payLibJs]]) {
      assert(src.indexOf('const OWNER_PI_UID = \'' + OWNER + '\';') >= 0, name + ' has the owner uid fallback');
      assert(src.indexOf('const ADMIN_PI_UIDS = (process.env.ADMIN_PI_UIDS || OWNER_PI_UID)') >= 0, name + ' reads ADMIN_PI_UIDS');
      assert(src.indexOf('function isAdminUid(uid) {') >= 0, name + ' defines isAdminUid');
      assert(src.indexOf('  ADMIN_PI_UIDS,\n') >= 0, name + ' exports ADMIN_PI_UIDS');
      assert(src.indexOf('  isAdminUid,\n') >= 0, name + ' exports isAdminUid');
    }
  });

  await test('(a4) the client admin gate uses the uid, not the username', () => {
    assert(html.indexOf('var ADMIN_PI_UIDS = ["' + OWNER + '"];') >= 0, 'client admin list holds the owner uid');
    assert(html.indexOf('ADMIN_PI_UIDS.indexOf(String(piAuth.uid)') >= 0, 'client gate checks piAuth.uid');
    assert(html.indexOf('motasemhamed') === -1, 'no motasemhamed left in index.html');
    assert(html.indexOf('ADMIN_PI_USERNAMES') === -1, 'no ADMIN_PI_USERNAMES left in index.html');
  });
}

// ---------------------------------------------------------------------------
// Section B — lib behaviour (no DB; child processes for env isolation)
// ---------------------------------------------------------------------------
function freshLib(which) {
  const p = path.join(SITE, 'api', which === 'root' ? '_lib.js' : path.join('payments', '_lib.js'));
  delete require.cache[require.resolve(p)];
  return require(p);
}

async function runLibSection() {
  section('B — lib behaviour');

  await test('(b1) default list: owner uid granted, username and strangers denied', () => {
    const lib = freshLib('payments');
    eq(lib.isAdminUid(OWNER), true, 'owner uid granted');
    eq(lib.isAdminUid(OTHER), false, 'other uid denied');
    eq(lib.isAdminUid('motasemhamed'), false, 'the old admin username no longer grants access');
    eq(lib.isAdminUid(null), false, 'null denied');
    eq(lib.isAdminUid(''), false, 'empty denied');
    eq(lib.isAdminUid('short'), false, 'malformed uid denied');
    eq(lib.isAdminUid('not-a-uuid'), false, 'non-uuid denied');
    assert(Array.isArray(lib.ADMIN_PI_UIDS) && lib.ADMIN_PI_UIDS.indexOf(OWNER) >= 0, 'ADMIN_PI_UIDS exported with the owner fallback');
    eq(typeof lib.isAdminUsername, 'undefined', 'isAdminUsername export is gone');
    eq(lib.ADMIN_PI_USERNAMES, undefined, 'ADMIN_PI_USERNAMES export is gone');
  });

  await test('(b2) the check is case-insensitive and trims whitespace', () => {
    const lib = freshLib('payments');
    eq(lib.isAdminUid(OWNER.toUpperCase()), true, 'uppercase uid granted');
    eq(lib.isAdminUid(' ' + OWNER + ' '), true, 'padded uid granted');
  });

  await test('(b3) env ADMIN_PI_UIDS overrides the list; malformed entries are ignored', () => {
    const libPath = path.join(SITE, 'api', 'payments', '_lib.js');
    const out = execSync('node -e "const l=require(\'' + libPath + '\'); console.log([l.isAdminUid(\'' + OTHER + '\'),l.isAdminUid(\'bad-entry\'),l.isAdminUid(\'' + OWNER + '\'),l.isAdminUid(\'motasemhamed\')].join(\',\'))"',
      { encoding: 'utf8', env: Object.assign({}, process.env, { ADMIN_PI_UIDS: OTHER + ', bad-entry, ' + OWNER + ' ' }) }).trim();
    eq(out, 'true,false,true,false', 'env override: other+owner granted, malformed and username denied');
  });

  await test('(b4) env set to only malformed entries grants nobody (no fallback, no fail-open)', () => {
    const libPath = path.join(SITE, 'api', 'payments', '_lib.js');
    const out = execSync('node -e "const l=require(\'' + libPath + '\'); console.log([l.isAdminUid(\'' + OWNER + '\'),l.isAdminUid(\'junk\')].join(\',\'))"',
      { encoding: 'utf8', env: Object.assign({}, process.env, { ADMIN_PI_UIDS: 'junk, also-junk' }) }).trim();
    eq(out, 'false,false', 'malformed-only env: owner NOT granted (fallback is off when the var is set), junk denied');
  });

  await test('(b5) the root api/_lib.js copy behaves the same', () => {
    const lib = freshLib('root');
    eq(lib.isAdminUid(OWNER), true, 'owner uid granted by the root copy');
    eq(lib.isAdminUid('motasemhamed'), false, 'username denied by the root copy');
    eq(lib.isAdminUid(OTHER), false, 'other uid denied by the root copy');
  });

  await test('(b6) a second uid in the env is granted too (the mechanism works; production stays owner-only)', () => {
    const libPath = path.join(SITE, 'api', 'payments', '_lib.js');
    const out = execSync('node -e "const l=require(\'' + libPath + '\'); console.log([l.isAdminUid(\'' + OWNER + '\'),l.isAdminUid(\'' + THIRD + '\')].join(\',\'))"',
      { encoding: 'utf8', env: Object.assign({}, process.env, { ADMIN_PI_UIDS: OWNER + ',' + THIRD }) }).trim();
    eq(out, 'true,true', 'owner + second uid both granted via env');
  });
}

// ---------------------------------------------------------------------------
// Section C — live API gate (needs test Postgres)
// ---------------------------------------------------------------------------
async function runApiSection() {
  section('C — live API gate');
  const TEST_URL = process.env.TEST_DATABASE_URL;
  if (!TEST_URL) { console.log('SKIP  API section: TEST_DATABASE_URL is not set (see header).'); skipped++; return; }
  if (TEST_URL.indexOf('neon.tech') === -1 && !process.env.TEST_ALLOW_NON_NEON) {
    console.log('SKIP  API section: TEST_DATABASE_URL is not a Neon URL and TEST_ALLOW_NON_NEON is not set.'); skipped++; return;
  }
  let pg;
  try { pg = require('pg'); }
  catch (e) {
    try { pg = require(path.join(__dirname, 'harness-deps', 'node_modules', 'pg')); }
    catch (e2) { console.log('SKIP  API section: pg module not found (npm install pg).'); skipped++; return; }
  }
  const { Pool } = pg;
  const pool = new Pool({ connectionString: TEST_URL });
  process.env.DATABASE_URL = TEST_URL;
  process.env.APP_NETWORK = 'testnet';
  process.env.PI_API_KEY = process.env.PI_API_KEY || 'test-pi-key';
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));
  // Pin the default list for this section: the owner fallback is what
  // section C proves, so an outer ADMIN_PI_UIDS must not leak in.
  delete process.env.ADMIN_PI_UIDS;

  // The real _db.js talks to Neon over HTTPS (fetch) — unusable against a
  // local Postgres. Same fakeDb pattern as PR #48: a pg-backed stand-in
  // installed in the require cache BEFORE the handlers are loaded.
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
  // Fresh lib instances so the deleted ADMIN_PI_UIDS is honoured.
  for (const p of [path.join(SITE, 'api', 'payments', '_lib.js'), path.join(SITE, 'api', '_lib.js'), path.join(SITE, 'api', 'payments', 'admin.js')]) {
    try { delete require.cache[require.resolve(p)]; } catch (e) {}
  }
  const lib = require(path.join(SITE, 'api', 'payments', '_lib.js'));
  const TOKENS = {
    'token-owner': { uid: OWNER, username: 'motasemhamed' },
    'token-owner-renamed': { uid: OWNER, username: 'renamed-owner' },
    'token-impostor': { uid: OTHER, username: 'motasemhamed' },
    'token-stranger': { uid: OTHER, username: 'stranger' },
  };
  lib.piGetMe = async (token) => TOKENS[token] || null;
  const adminHandler = require(path.join(SITE, 'api', 'payments', 'admin.js'));

  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      // A fresh client IP per call: the admin endpoint is rate-limited
      // per IP, and the suite makes several calls in a row.
      headers: Object.assign({ 'x-real-ip': '10.3.0.' + reqSeq }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  async function callAdmin(token) {
    const req = fakeReq({ method: 'POST', token, body: { action: 'list-users' } });
    const res = fakeRes();
    await adminHandler(req, res);
    return res;
  }

  await test('(c1) owner uid + owner username is granted (200, not 403)', async () => {
    const res = await callAdmin('token-owner');
    eq(res.statusCode, 200, 'status');
    eq(res.body && res.body.ok, true, 'body ok');
  });

  await test('(c2) owner username + NON-owner uid is DENIED (403 admin_only)', async () => {
    const res = await callAdmin('token-impostor');
    eq(res.statusCode, 403, 'status');
    eq(res.body && res.body.error, 'admin_only', 'error code');
  });

  await test('(c3) owner uid + a DIFFERENT username is granted (uid wins over username)', async () => {
    const res = await callAdmin('token-owner-renamed');
    eq(res.statusCode, 200, 'status');
    eq(res.body && res.body.ok, true, 'body ok');
  });

  await test('(c4) non-owner uid + non-owner username is DENIED (403 admin_only)', async () => {
    const res = await callAdmin('token-stranger');
    eq(res.statusCode, 403, 'status');
    eq(res.body && res.body.error, 'admin_only', 'error code');
  });

  await pool.end();
}

// ---------------------------------------------------------------------------
// Section D — frontend (jsdom): i18n untouched + client admin list live
// ---------------------------------------------------------------------------
async function runFrontendSection() {
  section('D — frontend');
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(path.join(__dirname, 'harness-deps', 'node_modules', 'jsdom')).JSDOM; }
    catch (e2) {
      try { JSDOM = require('/tmp/harness/node_modules/jsdom').JSDOM; }
      catch (e3) { console.log('SKIP  frontend section: jsdom not found.'); skipped++; return; }
    }
  }
  function fakeFetch() { return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{}' }); }
  const dom = new JSDOM(html, {
    url: 'https://jiro-site-eta.vercel.app/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
      window.Pi = { init: async () => ({}), authenticate: async () => { throw new Error('no Pi in test'); }, createPayment: () => { throw new Error('no Pi in test'); } };
      window.fetch = fakeFetch;
      window.Element.prototype.scrollIntoView = () => {};
    },
  });
  const w = dom.window;
  w.scrollTo = () => {};
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 8; i++) await tick(15); };
  w.lang = 'en';
  await flush();

  await test('(d1) window.STRINGS is 924 keys/language (PR #56 added 4 consent keys + 7 PR #57 health keys + 1 PR #59 demo key + 1 PR #60 welcome-back key)', async () => {
    for (const lang of LANGS) eq(Object.keys(w.STRINGS[lang] || {}).length, 924, 'STRINGS key count in ' + lang);
  });

  await test('(d2) the live client admin list holds the owner uid only', async () => {
    assert(Array.isArray(w.ADMIN_PI_UIDS), 'ADMIN_PI_UIDS is an array on window');
    eq(w.ADMIN_PI_UIDS.length, 1, 'exactly one uid in the client list');
    eq(w.ADMIN_PI_UIDS[0], OWNER, 'the uid is the owner uid');
    eq(w.ADMIN_PI_USERNAMES, undefined, 'no ADMIN_PI_USERNAMES global remains');
  });
}

(async () => {
  await runSourceSection();
  await runLibSection();
  await runApiSection();
  await runFrontendSection();
  summary();
})();
