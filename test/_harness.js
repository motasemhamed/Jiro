// Jiro — shared test harness (extracted for PR #71, SonarQube duplication fix).
//
// The four API suites (test_pr70_p0_audit.js, test_pr68_purge.js,
// test_pr69_fix_later.js, test_dispute_decide.js) used to copy these blocks
// verbatim; SonarQube flagged 13.2% duplication on new code in PR #69,
// all of it in that copied harness. This file is the single copy now.
//
// Two reporter flavours exist because the suites count differently —
// do NOT merge them:
//   - Flavour A (test_pr70_p0_audit.js, test_dispute_decide.js): ok()
//     logs PASS/FAIL itself and test() reports through ok(), so `passed`
//     counts TESTS; eq() throws on mismatch.
//   - Flavour B (test_pr68_purge.js, test_pr69_fix_later.js): ok() is
//     silent on pass, eq()/assert() report through ok(), and test()
//     logs PASS itself, so `passed` counts ASSERTIONS; eq() never throws.
//
// Rules:
//   - The harness never resolves paths from its own location. Every
//     caller passes its SITE dir (and its __dirname for the pg fallback)
//     in; the harness only joins what it is given.
//   - Env guards are unchanged: the API sections run ONLY with
//     TEST_DATABASE_URL set and refuse a non-Neon URL unless
//     TEST_ALLOW_NON_NEON=1. The harness NEVER reads DATABASE_URL.
//   - Dummy keys / tokens stay in the calling test file, before any
//     handler is required.
'use strict';

const path = require('path');

// PR #73 (V8-P3): APP_NETWORK is REQUIRED in production — _db.network()
// throws when it is absent or blank. The test harness pins it to
// 'testnet' when the runner did not set it, so suites that never flip
// the network keep working; suites that flip it (mainnet / bogus) set
// and restore it themselves. This default lives ONLY in test setup,
// never in production code.
if (!process.env.APP_NETWORK) process.env.APP_NETWORK = 'testnet';

// ---------------------------------------------------------------------------
// Flavour A reporter — ok() logs, test() reports through ok(), eq() throws.
// ---------------------------------------------------------------------------
function createReporterA() {
  const state = { passed: 0, failed: 0, skipped: 0, failures: [] };
  function ok(cond, label, extra) {
    if (cond) { state.passed++; console.log('PASS  ' + label); }
    else { state.failed++; state.failures.push(label); console.log('FAIL  ' + label + (extra !== undefined ? '  [' + JSON.stringify(extra) + ']' : '')); }
  }
  async function test(name, fn) {
    try { await fn(); ok(true, name); }
    catch (e) { ok(false, name, String((e && e.message) || e)); }
  }
  function eq(a, b, label) { if (a !== b) throw new Error(label + ': expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a)); }
  return { state, ok, test, eq };
}

// ---------------------------------------------------------------------------
// Flavour B reporter — ok() silent on pass, test() logs PASS, eq() via ok().
// `label` is the suite tag printed by summary() (e.g. 'PR68').
// ---------------------------------------------------------------------------
function createReporterB(label) {
  const state = { passed: 0, failed: 0, skipped: 0, failures: [] };
  function ok(c, msg) { if (c) { state.passed++; } else { state.failed++; state.failures.push(msg); console.log('FAIL  ' + msg); } }
  function eq(a, b, msg) { ok(a === b, msg + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); }
  function assert(c, msg) { ok(!!c, msg); }
  async function test(name, fn) {
    try { await fn(); console.log('PASS  ' + name); }
    catch (e) { state.failed++; state.failures.push(name + ': ' + (e && e.message)); console.log('FAIL  ' + name + ': ' + (e && e.message)); }
  }
  function section(name) { console.log('\n--- ' + name + ' ---'); }
  function summary() {
    console.log('\n' + label + ': ' + state.passed + ' passed, ' + state.failed + ' failed, ' + state.skipped + ' skipped');
    if (state.failures.length) { console.log('Failures:'); state.failures.forEach((f) => console.log('  - ' + f)); }
    process.exit(state.failed ? 1 : 0);
  }
  return { state, ok, test, eq, assert, section, summary };
}

// ---------------------------------------------------------------------------
// Flavour A summary line — `label` is '' for suites with no tag.
// ---------------------------------------------------------------------------
function printSummary(state, label) {
  console.log('\n' + (label ? label + ': ' : '') + state.passed + ' passed, ' + state.failed + ' failed, ' + state.skipped + ' skipped');
  if (state.failures.length) { console.log('FAILURES:'); state.failures.forEach((f) => console.log(' - ' + f)); }
}

// ---------------------------------------------------------------------------
// API-section entry: env guards + pg load + pool. Returns the pool, or null
// after logging the SKIP line and counting one skip (caller returns).
// `sectionLabel` is the suite's section name ('API section' / 'API sections').
// `rootDir` is the CALLER's __dirname (repo root), used only for the pg
// fallback path — never the harness's own location.
// ---------------------------------------------------------------------------
async function openTestPool(state, rootDir, sectionLabel) {
  const TEST_URL = process.env.TEST_DATABASE_URL;
  if (!TEST_URL) {
    console.log('SKIP  ' + sectionLabel + ': TEST_DATABASE_URL is not set (see header).');
    state.skipped++;
    return null;
  }
  if (TEST_URL.indexOf('neon.tech') === -1 && !process.env.TEST_ALLOW_NON_NEON) {
    console.log('SKIP  ' + sectionLabel + ': TEST_DATABASE_URL is not a Neon URL and TEST_ALLOW_NON_NEON is not set.');
    state.skipped++;
    return null;
  }
  let pg;
  try { pg = require('pg'); }
  catch (e) {
    try { pg = require(path.join(rootDir, 'harness-deps', 'node_modules', 'pg')); }
    catch (e2) { console.log('SKIP  ' + sectionLabel + ': pg module not found (npm install pg).'); state.skipped++; return null; }
  }
  const { Pool } = pg;
  const pool = new Pool({ connectionString: TEST_URL });
  process.env.DATABASE_URL = TEST_URL;
  return pool;
}

// ---------------------------------------------------------------------------
// Fake _db.js with the identical shapes, backed by the pg pool. `extras`
// adds per-suite methods (e.g. sellerTotalSalesDb, payoutLedgerTotal,
// recordPayout) — they close over the caller's pool/realDb.
// ---------------------------------------------------------------------------
function createFakeDb(pool, realDb, extras) {
  const core = {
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
  return Object.assign(core, extras || {});
}

// ---------------------------------------------------------------------------
// Point require.cache at the fake _db.js. `siteDir` is the caller's SITE.
// ---------------------------------------------------------------------------
function installFakeDb(siteDir, fakeDb) {
  const dbPath = require.resolve(path.join(siteDir, 'api', 'payments', '_db.js'));
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
  return dbPath;
}

// ---------------------------------------------------------------------------
// Fake HTTP req/res + call helper. `ipBase` is the suite's x-real-ip
// prefix ('10.3.0.' / '10.69.0.'); when `tokenHeader` is true, o.token
// becomes an Authorization header (flavour A suites); otherwise the
// caller passes headers explicitly (PR #69).
// ---------------------------------------------------------------------------
function createHttp(opts) {
  const ipBase = (opts && opts.ipBase) || '10.3.0.';
  const tokenHeader = !opts || opts.tokenHeader !== false;
  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': ipBase + reqSeq }, tokenHeader && o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  return { fakeReq, fakeRes, call };
}

module.exports = {
  createReporterA,
  createReporterB,
  printSummary,
  openTestPool,
  createFakeDb,
  installFakeDb,
  createHttp,
};
