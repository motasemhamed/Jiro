// F8 regression tests — stepped A2U payout + SRI verdict (2026-11-28).
// Run: node test_f8_regression.js  (from workspace/your_files/jiro-payment-deploy/)
const fs = require('fs');
const vm = require('vm');
const Module = require('module');
const { execSync } = require('child_process');
const SITE = __dirname + '/jiro-site'; // 2026-12-25: was a hardcoded stale deploy path — test the code this suite ships with
const LIB_PATH = SITE + '/api/payments/_lib.js';
const html = fs.readFileSync(SITE + '/index.html', 'utf-8');
let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  [' + JSON.stringify(extra) + ']' : '')); }
}

// ---------- env (before requiring lib) ----------
process.env.PI_API_KEY = 'test-api-key';
process.env.APP_WALLET_SEED = 'S-TEST-SEED-NOT-REAL';
process.env.APP_NETWORK = 'testnet';
process.env.ADMIN_PI_UIDS = '00000000-0000-0000-0000-000000000000'; // PR #54: admin gate is uid-based — allowlist the fixture admin uid // PR #73: APP_NETWORK is required (no default) — pin the suite to testnet
process.env.KV_REST_API_URL = 'https://fake-kv.upstash.io';
process.env.KV_REST_API_TOKEN = 'test-kv-token';

// ---------- fake KV (Upstash REST: POST ["CMD", ...args]) ----------
const kvStore = new Map();
const kvSets = new Map();
async function fakeKv(url, opts) {
  const parts = JSON.parse(opts.body);
  const cmd = parts[0], args = parts.slice(1);
  let result = null;
  if (cmd === 'GET') result = kvStore.has(args[0]) ? kvStore.get(args[0]) : null;
  else if (cmd === 'SET') {
    if (args[3] === 'NX' && kvStore.has(args[0])) result = null;
    else { kvStore.set(args[0], String(args[1])); result = 'OK'; }
  }
  else if (cmd === 'DEL') result = kvStore.delete(args[0]) ? 1 : 0;
  else if (cmd === 'INCR') {
    const next = (Number(kvStore.get(args[0]) || 0)) + 1;
    kvStore.set(args[0], String(next)); result = next;
  }
  else if (cmd === 'EXPIRE') result = kvStore.has(args[0]) ? 1 : 0;
  else if (cmd === 'INCRBYFLOAT') {
    const next = (Number(kvStore.get(args[0]) || 0)) + Number(args[1]);
    kvStore.set(args[0], String(next)); result = String(next);
  }
  else if (cmd === 'SADD') {
    if (!kvSets.has(args[0])) kvSets.set(args[0], new Set());
    const s = kvSets.get(args[0]); const had = s.has(args[1]); s.add(args[1]); result = had ? 0 : 1;
  }
  else if (cmd === 'SMEMBERS') result = kvSets.has(args[0]) ? Array.from(kvSets.get(args[0])) : [];
  else if (cmd === 'SISMEMBER') result = (kvSets.has(args[0]) && kvSets.get(args[0]).has(args[1])) ? 1 : 0;
  else if (cmd === 'SREM') result = (kvSets.has(args[0]) && kvSets.get(args[0]).delete(args[1])) ? 1 : 0;
  else throw new Error('unsupported KV cmd ' + cmd);
  return { ok: true, status: 200, json: async () => ({ result }) };
}

// ---------- fake Pi API: /v2/me only (a2u.js needs piGetMe) ----------
const TOKEN_USER = {
  'tok-buyer': { uid: '99999999-8888-7777-6666-555555555555', username: 'buyer1' },
  'tok-admin': { uid: '00000000-0000-0000-0000-000000000000', username: 'motasemhamed' },
};
function jsonOk(body) { return { ok: true, status: 200, json: async () => body }; }
global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('https://fake-kv.upstash.io')) return fakeKv(u, opts);
  if (u === 'https://api.minepi.com/v2/me') {
    const tok = ((opts && opts.headers && opts.headers.Authorization) || '').replace(/^Bearer\s+/i, '');
    const me = TOKEN_USER[tok];
    return me ? jsonOk(me) : { ok: false, status: 401, json: async () => ({}) };
  }
  throw new Error('unexpected fetch: ' + u);
};

// ---------- fake pi-backend (a2u.js + release.js require it at call time) ----------
class FakePi {
  constructor(apiKey, seed) { this.apiKey = apiKey; this.seed = seed; }
  async createPayment({ amount, memo, metadata, uid }) {
    if (FakePi.failCreate) { const e = FakePi.failCreate; FakePi.failCreate = null; throw e; }
    const id = 'pay-a2u-' + (++FakePi.n);
    FakePi.created.push({ id, amount, memo, metadata, uid });
    return id;
  }
  async submitPayment(id) {
    if (FakePi.failSubmit) { const f = FakePi.failSubmit; FakePi.failSubmit = null; throw f; }
    return 'txid-' + id;
  }
  async completePayment(id, txid) { return { status: { transaction_verified: true, developer_completed: true } }; }
  async getPayment(id) { return { identifier: id, network: 'Pi Testnet', transaction: null, status: { developer_approved: true, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: false } }; }
  async getIncompleteServerPayments() { return FakePi.incompleteList || []; }
}
FakePi.created = []; FakePi.n = 0; FakePi.failCreate = null; FakePi.failSubmit = null; FakePi.incompleteList = [];
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'pi-backend') return FakePi;
  return origLoad.apply(this, arguments);
};

const lib = require(LIB_PATH);
// PR #61/#72: the stepped A2U create enforces the daily cap from the
// payouts ledger and FAILS CLOSED without a DB (500 a2u_cap_check_failed,
// covered by test_f4/test_f9 + the DB suites). This suite is DB-free and
// exercises the stepped flow itself, so stub only the cap check.
lib.checkA2UDailyCap = async () => ({ ok: true, total: 0, cap: 100 });
const MEMO = 'Jiro A2U test payout';
function fakeRes() {
  let code = null, body = null; const headers = {};
  return {
    status(s) { code = s; return this; }, json(b) { body = b; return this; },
    setHeader(k, v) { headers[k] = v; }, end() {},
    get code() { return code; }, get body() { return body; }, get headers() { return headers; },
  };
}
let ipN = 0;
function req(token, body, ip) {
  return { method: 'POST', headers: { authorization: token ? 'Bearer ' + token : '', origin: 'https://jiro-site-eta.vercel.app', 'x-forwarded-for': ip || ('10.0.0.' + (++ipN)) }, body };
}
function handler(name) { return require(SITE + '/api/payments/' + name + '.js'); }
function uid(i) { return 'aaaaaaaa-1111-4111-8111-' + String(100000000000 + i); }
function createdFor(u) { return FakePi.created.filter(function (c) { return c.uid === u; }); }
function ongoingErr() {
  const e = new Error('Request failed with status code 400');
  e.response = { status: 400, data: { error: 'ongoing_payment_found' } };
  return e;
}

// Brace-aware function extractor (copied from test_f7_regression.js:
// strings/comments/regex aware — esc() is full of regex literals).
function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('function not found: ' + name);
  let i = src.indexOf('{', start);
  let depth = 0, j = i, inStr = null, esc = false, inLine = false, inBlock = false;
  function prevSig(k) {
    for (let q = k - 1; q >= 0; q--) {
      const c = src[q];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') continue;
      return c;
    }
    return '';
  }
  for (; j < src.length; j++) {
    const ch = src[j], nx = src[j + 1] || '';
    if (inLine) { if (ch === '\n') inLine = false; }
    else if (inBlock) { if (ch === '*' && nx === '/') { inBlock = false; j++; } }
    else if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === inStr) inStr = null; }
    else {
      if (ch === '/' && nx === '/') inLine = true;
      else if (ch === '/' && nx === '*') inBlock = true;
      else if (ch === '/' && '=(:,[!&|?{};'.indexOf(prevSig(j)) >= 0) {
        let k = j + 1, inClass = false, rEsc = false;
        for (; k < src.length; k++) {
          const c = src[k];
          if (rEsc) { rEsc = false; continue; }
          if (c === '\\') { rEsc = true; continue; }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) break;
          else if (c === '\n') break;
        }
        j = k;
        while (j + 1 < src.length && /[a-z]/i.test(src[j + 1])) j++;
      }
      else if (ch === '"' || ch === "'" || ch === '`') inStr = ch;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) break; }
    }
  }
  return src.slice(start, j + 1);
}

// ---------- 1. Syntax: 9 API files + 8 inline script blocks ----------
for (const f of ['_lib.js', 'approve.js', 'complete.js', 'incomplete.js', 'mine.js', 'release.js', 'sign.js', 'admin.js', 'a2u.js']) {
  try { execSync('node --check ' + SITE + '/api/payments/' + f, { stdio: 'pipe' }); ok(true, 'syntax: api/payments/' + f + ' node --check clean'); }
  catch (e) { ok(false, 'syntax: api/payments/' + f + ' node --check clean', String(e.stderr || e.message).slice(0, 200)); }
}
{
  const reScript = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;
  let m, i = 0;
  while ((m = reScript.exec(html))) {
    i++;
    fs.writeFileSync('/tmp/f8-block.js', m[1]);
    try { execSync('node --check /tmp/f8-block.js', { stdio: 'pipe' }); ok(true, 'syntax: index.html inline script block ' + i + ' node --check clean'); }
    catch (e) { ok(false, 'syntax: index.html inline script block ' + i + ' node --check clean', String(e.stderr || e.message).slice(0, 200)); }
  }
  ok(i === 8, 'syntax: 8 inline script blocks found', i);
}

// ---------- 2. Rate limit config + direct limiter check ----------
// F10: checkRateLimit is async (KV-backed) — this block is an async
// function, awaited first in the runner below.
async function rateLimitTests() {
  ok(lib.RATE_LIMITS && lib.RATE_LIMITS.a2u && lib.RATE_LIMITS.a2u.max === 60 && lib.RATE_LIMITS.a2u.windowMs === 60000,
    'limit: a2u rate limit is 60/min', lib.RATE_LIMITS && lib.RATE_LIMITS.a2u);
  const rq = { headers: { 'x-forwarded-for': '9.9.9.9' } };
  let over = false, code429 = null;
  for (let i = 0; i < 61; i++) {
    const rs = fakeRes();
    const hit = await lib.checkRateLimit(rq, rs, 'a2u');
    if (i < 60) { if (hit) over = true; }
    else { over = over || !hit; code429 = rs.code; }
  }
  ok(!over && code429 === 429, 'limit: 60 a2u calls pass, the 61st is 429', code429);
}

// ---------- 3. resumeIncompletePayment lives in _lib.js, shared ----------
{
  ok(typeof lib.resumeIncompletePayment === 'function', 'shared: lib.resumeIncompletePayment is exported');
  const relSrc = fs.readFileSync(SITE + '/api/payments/release.js', 'utf8');
  ok(relSrc.indexOf('async function resumeIncompletePayment') < 0, 'shared: no local resumeIncompletePayment left in release.js');
  ok(relSrc.indexOf('lib.resumeIncompletePayment(pi, { kind, serverOrderId, origPaymentId, listingId, uid, amount, memo, orderId, attemptId })') >= 0,
    'shared: release.js calls lib.resumeIncompletePayment with this call’s context');
  const a2uSrc = fs.readFileSync(SITE + '/api/payments/a2u.js', 'utf8');
  ok(a2uSrc.indexOf("lib.resumeIncompletePayment(pi, { kind: 'a2u', uid, amount, memo, attemptId })") >= 0,
    'shared: a2u.js resumes by the same shared helper');
}

async function backendTests() {
  const a2uH = handler('a2u');
  const relH = handler('release');

  // ---------- 4. Happy path: create -> submit -> complete ----------
  const U1 = uid(1);
  let res = fakeRes();
  await a2uH(req('tok-admin', { step: 'status', uid: U1, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body && res.body.state === 'none', 'steps: status before create is none', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', uid: U1, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body && res.body.state === 'created' && typeof res.body.paymentId === 'string',
    'steps: create returns created + paymentId', res.body);
  const pid1 = res.body.paymentId;
  ok(createdFor(U1).length === 1, 'steps: exactly one Pi payment created', createdFor(U1).length);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', uid: U1, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.paymentId === pid1 && createdFor(U1).length === 1,
    'steps: create retry returns the SAME paymentId, no second payment', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'status', uid: U1, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.state === 'created' && res.body.paymentId === pid1,
    'steps: status reports created + paymentId', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'submit', paymentId: 'pay-a2u-999', uid: U1, amount: 1, memo: MEMO }), res);
  ok(res.code === 422 && res.body && res.body.error === 'payment_mismatch', 'steps: submit with a foreign paymentId -> 422 payment_mismatch', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'complete', paymentId: pid1, uid: U1, amount: 1, memo: MEMO }), res);
  ok(res.code === 422 && res.body && res.body.error === 'payout_not_submitted', 'steps: complete before submit -> 422 payout_not_submitted', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'submit', paymentId: pid1, uid: U1, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body && res.body.state === 'submitted' && res.body.txid === 'txid-' + pid1,
    'steps: submit returns submitted + txid', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'submit', paymentId: pid1, uid: U1, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.txid === 'txid-' + pid1, 'steps: submit retry returns the SAME txid', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'complete', paymentId: pid1, uid: U1, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body && res.body.state === 'done' && res.body.payout && res.body.payout.paymentId === pid1 && res.body.payout.txid === 'txid-' + pid1 && res.body.payout.amount === 1 && res.body.payout.uid === U1,
    'steps: complete returns done + payout', res.body);
  const payout1 = res.body.payout;
  for (const st of ['create', 'submit', 'complete']) {
    res = fakeRes();
    const b = { step: st, uid: U1, amount: 1, memo: MEMO };
    if (st !== 'create') b.paymentId = pid1;
    await a2uH(req('tok-admin', b), res);
    ok(res.code === 200 && res.body.state === 'done' && res.body.payout && res.body.payout.paymentId === pid1,
      'steps: ' + st + ' after done replays the stored payout', res.body);
  }
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'status', uid: U1, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.state === 'done' && res.body.payout && res.body.payout.paymentId === pid1,
    'steps: status after done reports the payout', res.body);
  // PR #61: without a DB the complete response carries auditFailed:true
  // (no ledger/audit table); the stored replay is the same payout minus
  // that flag. Compare the payout itself, and pin the flag explicitly.
  ok(payout1.auditFailed === true, 'steps: DB-free complete flags auditFailed (no ledger)', payout1);
  const replayCmp = Object.assign({}, res.body.payout); delete replayCmp.auditFailed;
  const firstCmp = Object.assign({}, payout1); delete firstCmp.auditFailed;
  ok(JSON.stringify(firstCmp) === JSON.stringify(replayCmp), 'steps: replayed payout is identical (minus auditFailed)', null);

  // ---------- 5. Auth + validation + request ids ----------
  res = fakeRes();
  await a2uH(req(null, { step: 'create', uid: uid(2), amount: 1, memo: MEMO }), res);
  ok(res.code === 401 && res.body && res.body.error === 'missing_access_token', 'auth: no token -> 401', res.body);
  res = fakeRes();
  await a2uH(req('tok-buyer', { step: 'create', uid: uid(2), amount: 1, memo: MEMO }), res);
  ok(res.code === 403 && res.body && res.body.error === 'admin_only', 'auth: non-admin -> 403 admin_only', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'explode', uid: uid(2), amount: 1, memo: MEMO }), res);
  ok(res.code === 400 && res.body && res.body.error === 'bad_a2u_step', 'auth: bad step -> 400 bad_a2u_step', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', uid: 'short', amount: 1, memo: MEMO }), res);
  ok(res.code === 400 && res.body && res.body.error === 'bad_recipient_uid', 'auth: short uid -> 400 bad_recipient_uid', res.body);
  ok(typeof res.body.requestId === 'string' && res.body.requestId.length >= 30 && typeof res.headers['X-Request-Id'] === 'string',
    'auth: error carries requestId in body + X-Request-Id header', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', uid: uid(2), amount: 0, memo: MEMO }), res);
  ok(res.code === 400 && res.body && res.body.error === 'bad_payout_amount', 'auth: amount 0 -> 400 bad_payout_amount', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'submit', paymentId: 'pay-a2u-999', uid: uid(2), amount: 1, memo: MEMO }), res);
  ok(res.code === 404 && res.body && res.body.error === 'payout_not_found', 'auth: submit with no entry -> 404 payout_not_found', res.body);

  // ---------- 6. Timeout between steps: resume, never double-pay ----------
  const U3 = uid(3);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', uid: U3, amount: 1, memo: MEMO }), res);
  const pid3 = res.body.paymentId;
  ok(res.code === 200 && pid3 && createdFor(U3).length === 1, 'resume: create succeeds (client "dies" here)', res.body);
  res = fakeRes(); // client retries the same step after a timeout
  await a2uH(req('tok-admin', { step: 'create', uid: U3, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.paymentId === pid3 && createdFor(U3).length === 1,
    'resume: create retry after timeout returns the same paymentId', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'submit', paymentId: pid3, uid: U3, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.txid === 'txid-' + pid3, 'resume: submit succeeds (client "dies" here)', res.body);
  res = fakeRes(); // client retries the same step after a timeout
  await a2uH(req('tok-admin', { step: 'submit', paymentId: pid3, uid: U3, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.txid === 'txid-' + pid3, 'resume: submit retry after timeout returns the same txid', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'complete', paymentId: pid3, uid: U3, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.state === 'done' && createdFor(U3).length === 1,
    'resume: complete finishes with exactly ONE Pi payment for the row', res.body);
  // A submit that throws mid-flight stores nothing; the retry succeeds.
  const U3b = uid(13);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', uid: U3b, amount: 1, memo: MEMO }), res);
  const pid3b = res.body.paymentId;
  FakePi.failSubmit = new Error('boom');
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'submit', paymentId: pid3b, uid: U3b, amount: 1, memo: MEMO }), res);
  ok(res.code === 502 && res.body && res.body.error === 'payout_failed', 'resume: a throwing submit is a 502, nothing stored', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'submit', paymentId: pid3b, uid: U3b, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.txid === 'txid-' + pid3b, 'resume: submit retry after a 502 succeeds', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'complete', paymentId: pid3b, uid: U3b, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.state === 'done' && createdFor(U3b).length === 1,
    'resume: row still pays exactly once after the 502', res.body);
  // A submit that already linked a txid reuses it instead of failing.
  const U3c = uid(14);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', uid: U3c, amount: 1, memo: MEMO }), res);
  const pid3c = res.body.paymentId;
  FakePi.failSubmit = new Error(JSON.stringify({ error: 'already has a linked txid', txid: 'txid-' + pid3c }));
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'submit', paymentId: pid3c, uid: U3c, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.state === 'submitted' && res.body.txid === 'txid-' + pid3c,
    'resume: already-linked txid is reused, not an error', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'complete', paymentId: pid3c, uid: U3c, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.state === 'done', 'resume: complete after a linked txid finishes', res.body);

  // ---------- 7. Stuck payment: matched resumes as done, other resumes under its own key ----------
  const U5 = uid(5);
  FakePi.incompleteList = [{ identifier: 'pay-stuck-5', user_uid: U5, amount: 1, memo: MEMO, metadata: { kind: 'a2u' }, from_address: 'GAL5EFAKE', created_at: '2026-11-28T00:00:00Z' }];
  FakePi.failCreate = ongoingErr();
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', uid: U5, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.state === 'done' && res.body.payout && res.body.payout.paymentId === 'pay-stuck-5',
    'stuck: matching stuck payment resumes and returns as done', res.body);
  ok(createdFor(U5).length === 0, 'stuck: no NEW payment created for the matched row', createdFor(U5).length);
  FakePi.incompleteList = [];
  const U6 = uid(6), U7 = uid(7);
  FakePi.incompleteList = [{ identifier: 'pay-stuck-7', user_uid: U7, amount: 1, memo: MEMO, metadata: { kind: 'a2u' }, from_address: 'GAL5EFAKE', created_at: '2026-11-28T00:00:00Z' }];
  FakePi.failCreate = ongoingErr();
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', uid: U6, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.state === 'created' && res.body.paymentId && res.body.paymentId !== 'pay-stuck-7',
    'stuck: non-matching stuck payment clears the block, fresh payment created', res.body);
  ok(createdFor(U6).length === 1, 'stuck: exactly one fresh payment for this row', createdFor(U6).length);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'status', uid: U7, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.state === 'done' && res.body.payout && res.body.payout.paymentId === 'pay-stuck-7',
    'stuck: the other payment completed under ITS OWN key', res.body);
  FakePi.incompleteList = [];
  const pid6 = (await lib.getReleaseEntry('a2u:' + U6 + ':1:' + MEMO)).paymentId;
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'submit', paymentId: pid6, uid: U6, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.state === 'submitted', 'stuck: fresh payment submits normally', res.body);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'complete', paymentId: pid6, uid: U6, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.state === 'done', 'stuck: fresh payment completes normally', res.body);

  // ---------- 8. Interop: stepped path <-> single-call release.js ----------
  const U8 = uid(8);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', uid: U8, amount: 1, memo: MEMO }), res);
  const pid8 = res.body.paymentId;
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'submit', paymentId: pid8, uid: U8, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.state === 'submitted', 'interop: stepped create+submit done', res.body);
  res = fakeRes();
  await relH(req('tok-admin', { kind: 'a2u', amount: 1, uid: U8, memo: MEMO }), res);
  ok(res.code === 200 && res.body.payout && res.body.payout.paymentId === pid8 && res.body.payout.txid === 'txid-' + pid8,
    'interop: single-call release.js finishes the stepped payment (same id)', res.body);
  ok(createdFor(U8).length === 1, 'interop: still exactly one Pi payment', createdFor(U8).length);
  const U9 = uid(9);
  res = fakeRes();
  await relH(req('tok-admin', { kind: 'a2u', amount: 1, uid: U9, memo: MEMO }), res);
  ok(res.code === 200 && res.body.payout && res.body.payout.paymentId, 'interop: single-call release.js pays a fresh row', res.body);
  const pid9 = res.body.payout.paymentId;
  ok(createdFor(U9).length === 1, 'interop: single call created one payment', createdFor(U9).length);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', uid: U9, amount: 1, memo: MEMO }), res);
  ok(res.code === 200 && res.body.state === 'done' && res.body.payout && res.body.payout.paymentId === pid9,
    'interop: stepped create replays the single-call payout', res.body);
  ok(createdFor(U9).length === 1, 'interop: no second payment on replay', createdFor(U9).length);
}

function frontendTests() {
  // Extract the two F8 helpers and run them in a vm sandbox.
  const code = extractFn(html, 'a2uStep') + '\n' + extractFn(html, 'a2uPayRow');
  function makeSandbox(fakePost) {
    const sb = { piBackendPost: fakePost, A2U_MEMO: MEMO, setTimeout: setTimeout, Promise: Promise, console: console };
    vm.createContext(sb);
    vm.runInContext(code, sb);
    return sb;
  }
  // Retry: submit fails once with a transport error, then succeeds.
  {
    const calls = [];
    const sb = makeSandbox(async function (path, body) {
      calls.push(body.step);
      if (path !== '/api/payments/a2u') throw new Error('wrong path ' + path);
      if (body.step === 'create') return { ok: true, state: 'created', paymentId: 'pay-1' };
      if (body.step === 'submit') {
        if (calls.filter(function (s) { return s === 'submit'; }).length === 1) throw new Error('PI_BACKEND_UNREACHABLE');
        return { ok: true, state: 'submitted', paymentId: 'pay-1', txid: 'tx-1' };
      }
      if (body.step === 'complete') return { ok: true, state: 'done', payout: { paymentId: 'pay-1', txid: 'tx-1', amount: 1 } };
      throw new Error('unexpected step ' + body.step);
    });
    return vm.runInContext('a2uPayRow({uid: "aaaaaaaa-1111-4111-8111-100000000021"})', sb).then(function (p) {
      ok(p && p.paymentId === 'pay-1' && p.txid === 'tx-1', 'frontend: row completes after a submit transport failure', p);
      ok(calls.filter(function (s) { return s === 'submit'; }).length === 2 && calls.filter(function (s) { return s === 'create'; }).length === 1 && calls.filter(function (s) { return s === 'complete'; }).length === 1,
        'frontend: the failed submit was retried once, nothing restarted', calls);
    });
  }
}

async function frontendTests2() {
  const code = extractFn(html, 'a2uStep') + '\n' + extractFn(html, 'a2uPayRow');
  function makeSandbox(fakePost) {
    const sb = { piBackendPost: fakePost, A2U_MEMO: MEMO, setTimeout: setTimeout, Promise: Promise, console: console };
    vm.createContext(sb);
    vm.runInContext(code, sb);
    return sb;
  }
  // A server JSON error is terminal: no retry.
  {
    let createCalls = 0;
    const sb = makeSandbox(async function (path, body) {
      createCalls++;
      const e = new Error('PI_BACKEND_ERROR'); e.status = 400; e.data = { error: 'bad_payout_request' }; throw e;
    });
    let err = null;
    try { await vm.runInContext('a2uPayRow({uid: "aaaaaaaa-1111-4111-8111-100000000022"})', sb); }
    catch (e) { err = e; }
    ok(err && err.data && err.data.error === 'bad_payout_request' && createCalls === 1,
      'frontend: a server error is NOT retried (1 call)', { calls: createCalls, err: err && err.data });
  }
  // create returning done short-circuits the row.
  {
    const calls = [];
    const sb = makeSandbox(async function (path, body) {
      calls.push(body.step);
      return { ok: true, state: 'done', payout: { paymentId: 'pay-9', txid: 'tx-9', amount: 1 } };
    });
    const p = await vm.runInContext('a2uPayRow({uid: "aaaaaaaa-1111-4111-8111-100000000023"})', sb);
    ok(p && p.paymentId === 'pay-9' && calls.length === 1 && calls[0] === 'create',
      'frontend: create returning done short-circuits (no submit/complete)', calls);
  }
  // a2uPayAll no longer calls the single-call release path for a2u.
  ok(html.indexOf('piBackendPost("/api/payments/release", {kind:"a2u"') < 0,
    'frontend: a2uPayAll no longer posts kind a2u to /api/payments/release');
  ok(html.indexOf('a2uPayRow(x)') >= 0 && html.indexOf('piBackendPost("/api/payments/a2u"') >= 0,
    'frontend: a2uPayAll drives rows via a2uPayRow -> /api/payments/a2u');
}

// ---------- 9. SRI verdict (documented, locked in by source checks) ----------
{
  const sdkTag = html.match(/<script[^>]*src="https:\/\/sdk\.minepi\.com\/pi-sdk\.js"[^>]*>/);
  ok(!!sdkTag, 'sri: Pi SDK tag loads https://sdk.minepi.com/pi-sdk.js');
  ok(sdkTag && sdkTag[0].indexOf('integrity=') < 0, 'sri: Pi SDK tag has NO integrity attribute (mutable single URL — see F8)', sdkTag && sdkTag[0]);
  const fontsTag = html.match(/<link[^>]*href="https:\/\/fonts\.googleapis\.com[^>]*>/);
  ok(!!fontsTag && fontsTag[0].indexOf('integrity=') < 0, 'sri: Google Fonts link has NO integrity attribute (UA-dependent CSS)', fontsTag && fontsTag[0]);
  ok(html.indexOf("script-src 'self' 'unsafe-inline' https://sdk.minepi.com") >= 0,
    'sri: CSP still pins script-src to sdk.minepi.com (the protection that remains)');
  const readme = fs.readFileSync(SITE + '/api/README.md', 'utf8');
  ok(readme.indexOf('no versioned Pi SDK URL exists') >= 0 && readme.indexOf('1,126,123 bytes') >= 0,
    'sri: api/README.md documents the verdict with the fetched SDK size');
}

(async () => {
  await rateLimitTests();
  await backendTests();
  await frontendTests();
  await frontendTests2();
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
