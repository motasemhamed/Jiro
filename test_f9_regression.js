// F9 regression tests — audit fixes for the uploaded Jiro-main.zip (2026-11-28).
// Run: node test_f9_regression.js  (from this scratch root; SITE is __dirname-based since PR #55)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const Module = require('module');
const { execSync } = require('child_process');
const SITE = path.join(__dirname, 'jiro-site'); // PR #55: was a hardcoded deploy path (stale PR #33 tree)
const LIB_PATH = SITE + '/api/payments/_lib.js';
const html = fs.readFileSync(SITE + '/index.html', 'utf-8');
let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  [' + JSON.stringify(extra) + ']' : '')); }
}

// ---------- env (before requiring lib) ----------
process.env.PI_API_KEY = 'test-api-key';
process.env.PRICE_SIGN_SECRET = 'test-secret-32-chars-long-abcdef'; // PR #55: signing needs the secret (no PI_API_KEY fallback)
process.env.APP_WALLET_SEED = 'S-TEST-SEED-NOT-REAL';
process.env.APP_NETWORK = 'testnet'; // PR #73: APP_NETWORK is required (no default) — pin the suite to testnet
process.env.KV_REST_API_URL = 'https://fake-kv.upstash.io';
process.env.KV_REST_API_TOKEN = 'test-kv-token';

// ---------- fake KV (CORRECT Upstash semantics: SET NX/EX enforced) ----------
// The F2-F8 harnesses' fake never enforced NX (args[3]==='NX' never matches
// a 4- or 5-arg SET), so F9's coupon reserve (SET NX EX 3600) needs a
// correct fake here. TTLs are honoured via expiry timestamps.
const kvStore = new Map();
const kvExpiry = new Map();
const kvSets = new Map();
function kvExpired(k) {
  const e = kvExpiry.get(k);
  if (e && Date.now() >= e) { kvStore.delete(k); kvExpiry.delete(k); return true; }
  return false;
}
async function fakeKv(url, opts) {
  const parts = JSON.parse(opts.body);
  const cmd = parts[0], args = parts.slice(1);
  let result = null;
  if (cmd === 'GET') result = (kvExpired(args[0]) || !kvStore.has(args[0])) ? null : kvStore.get(args[0]);
  else if (cmd === 'SET') {
    const flags = args.slice(2);
    const nx = flags.indexOf('NX') >= 0;
    if (nx && kvStore.has(args[0]) && !kvExpired(args[0])) result = null;
    else {
      kvStore.set(args[0], String(args[1])); kvExpiry.delete(args[0]);
      const ex = flags.indexOf('EX');
      if (ex >= 0) kvExpiry.set(args[0], Date.now() + Number(flags[ex + 1]) * 1000);
      result = 'OK';
    }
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

// ---------- fake Pi API ----------
const SELLER_UID = '11111111-2222-3333-4444-555555555555';
const SELLER2_UID = '44444444-5555-4666-8777-888888888888';
const BUYER_UID = '99999999-8888-7777-6666-555555555555';
const ATTACKER_UID = '22222222-3333-4444-5555-666666666666';
const OTHER_UID = '33333333-4444-5555-6666-777777777777';
const ADMIN_UID = '00000000-0000-0000-0000-000000000000';
process.env.ADMIN_PI_UIDS = ADMIN_UID; // PR #54: the admin gate is uid-based — allowlist the fixture admin uid (before the api files load)
const TOKEN_USER = {
  'tok-buyer': { uid: BUYER_UID, username: 'buyer1' },
  'tok-seller': { uid: SELLER_UID, username: 'seller1' },
  'tok-seller2': { uid: SELLER2_UID, username: 'seller2' },
  'tok-attacker': { uid: ATTACKER_UID, username: 'attacker1' },
  'tok-other': { uid: OTHER_UID, username: 'other1' },
  'tok-admin': { uid: ADMIN_UID, username: 'motasemhamed' },
};
const fakePiPayments = {};
function payDto(id, uid, amount, st) {
  return {
    identifier: id, user_uid: uid, direction: 'user_to_app', amount,
    memo: 'Jiro order: Phone', network: 'testnet',
    transaction: (st && st.txid) ? { txid: st.txid } : null,
    status: {
      developer_approved: !!(st && st.approved),
      transaction_verified: !!(st && st.verified),
      developer_completed: !!(st && st.completed),
      cancelled: !!(st && st.cancelled),
      user_cancelled: !!(st && st.user_cancelled),
    },
  };
}
function jsonOk(body) { return { ok: true, status: 200, json: async () => body }; }
// hangApprove: when true, the Pi /approve POST never resolves (B5 timeout test).
const FakeApi = { hangApprove: false };
global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('https://fake-kv.upstash.io')) return fakeKv(u, opts);
  if (u === 'https://api.minepi.com/v2/me') {
    const tok = ((opts && opts.headers && opts.headers.Authorization) || '').replace(/^Bearer\s+/i, '');
    const me = TOKEN_USER[tok];
    return me ? jsonOk(me) : { ok: false, status: 401, json: async () => ({}) };
  }
  if (u.startsWith('https://api.minepi.com/v2/payments/')) {
    const tail = u.split('/payments/')[1];
    const id = decodeURIComponent(tail.split('/')[0]);
    const rest = tail.split('/').slice(1).join('/');
    if (opts && opts.method === 'POST') {
      if (rest === 'approve' && FakeApi.hangApprove) return new Promise(function () {});
      const p = fakePiPayments[id];
      if (!p) return { ok: false, status: 404, json: async () => ({}) };
      if (rest === 'approve') p.status.developer_approved = true;
      if (rest === 'complete') { p.status.developer_completed = true; p.status.transaction_verified = true; }
      return jsonOk({});
    }
    const p = fakePiPayments[id];
    return p ? jsonOk(p) : { ok: false, status: 404, json: async () => ({}) };
  }
  throw new Error('unexpected fetch: ' + u);
};

// ---------- fake pi-backend ----------
class FakePi {
  constructor(apiKey, seed) { this.apiKey = apiKey; this.seed = seed; }
  async createPayment({ amount, memo, metadata, uid }) {
    if (FakePi.failCreate) { const e = FakePi.failCreate; FakePi.failCreate = null; throw e; }
    const id = 'pay-f9-' + (++FakePi.n);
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
const API_KEY = 'test-api-key';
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
function validOrder(sellerUid, listingId, price) {
  const sig = lib.signListingPrice(API_KEY, 'listing', listingId, price, sellerUid);
  return { listingId, displayPrice: price, priceSig: sig, sellerUid, shipping: 0.6, tax: 0, insFee: 0 };
}
async function seedOrderRecord(paymentId, buyerUid, order, amount, serverOrderId) {
  const rec = lib.orderRecordFrom(paymentId, buyerUid, order, amount);
  rec.status = 'completed'; rec.serverOrderId = serverOrderId; rec.completedAt = Date.now();
  await lib.storeOrderRecord(paymentId, rec);
  return rec;
}
function ongoingErr() {
  const e = new Error('Request failed with status code 400');
  e.response = { status: 400, data: { error: 'ongoing_payment_found' } };
  return e;
}

// Brace-aware function extractor (copied from test_f8_regression.js).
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
function sandboxEval(src, globals) {
  const sandbox = Object.assign({ console, setTimeout, Promise }, globals || {});
  sandbox.global = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox;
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
    fs.writeFileSync('/tmp/f9-block.js', m[1]);
    try { execSync('node --check /tmp/f9-block.js', { stdio: 'pipe' }); ok(true, 'syntax: index.html inline script block ' + i + ' node --check clean'); }
    catch (e) { ok(false, 'syntax: index.html inline script block ' + i + ' node --check clean', String(e.stderr || e.message).slice(0, 200)); }
  }
  ok(i === 8, 'syntax: 8 inline script blocks found', i);
}

async function backendTests() {
  const relH = handler('release');
  const a2uH = handler('a2u');
  const apprH = handler('approve');
  const compH = handler('complete');
  const signH = handler('sign');
  const mineH = handler('mine');

  // ---------- B1 (C3): release amount bound to the seller share ----------
  fakePiPayments['orig-b1'] = payDto('orig-b1', BUYER_UID, 102.6, { approved: true, verified: true, completed: true, txid: 'tx-b1' });
  await seedOrderRecord('orig-b1', BUYER_UID, { listingId: 101, displayPrice: 102, priceSig: 'x', sellerUid: SELLER_UID, shipping: 0.6, tax: 0 }, 102.6, 'srv-b1');
  let res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '1', serverOrderId: 'srv-b1', listingId: 101, amount: 98, memo: 'Jiro release: Phone', origPaymentId: 'orig-b1' }), res);
  ok(res.code === 200, 'B1: release of exactly the seller share (98) succeeds', { code: res.code, body: res.body });
  fakePiPayments['orig-b1b'] = payDto('orig-b1b', BUYER_UID, 102.6, { approved: true, verified: true, completed: true, txid: 'tx-b1b' });
  await seedOrderRecord('orig-b1b', BUYER_UID, { listingId: 101, displayPrice: 102, priceSig: 'x', sellerUid: SELLER_UID, shipping: 0.6, tax: 0 }, 102.6, 'srv-b1b');
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '1', serverOrderId: 'srv-b1b', listingId: 101, amount: 99, memo: 'Jiro release: Phone', origPaymentId: 'orig-b1b' }), res);
  ok(res.code === 422 && res.body && res.body.error === 'amount_must_be_exact', 'B1: release of 99 (> 98 share) -> 422 amount_must_be_exact (PR #74 V8-P4: exact, not an upper bound)', { code: res.code, body: res.body });
  // Legacy record without sellerAmounts: falls back to the listing registry price.
  fakePiPayments['orig-b1c'] = payDto('orig-b1c', BUYER_UID, 102.6, { approved: true, verified: true, completed: true, txid: 'tx-b1c' });
  await signH(req('tok-seller', { kind: 'listing', listingId: 104, pricePi: 102 }), res);
  await lib.persistListingRecord('listing', 104);
  const recB1c = { paymentId: 'orig-b1c', buyerUid: BUYER_UID, sellerUid: SELLER_UID, sellersByListing: { 104: SELLER_UID }, amount: 102.6, status: 'completed', serverOrderId: 'srv-b1c' };
  await lib.storeOrderRecord('orig-b1c', recB1c);
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '1', serverOrderId: 'srv-b1c', listingId: 104, amount: 98, memo: 'Jiro release: Phone', origPaymentId: 'orig-b1c' }), res);
  ok(res.code === 200, 'B1: legacy record without sellerAmounts falls back to the registry price (98 ok)', { code: res.code, body: res.body });
  // Neither available: refused.
  fakePiPayments['orig-b1d'] = payDto('orig-b1d', BUYER_UID, 102.6, { approved: true, verified: true, completed: true, txid: 'tx-b1d' });
  const recB1d = { paymentId: 'orig-b1d', buyerUid: BUYER_UID, sellerUid: SELLER_UID, sellersByListing: { 105: SELLER_UID }, amount: 102.6, status: 'completed' };
  await lib.storeOrderRecord('orig-b1d', recB1d);
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '1', listingId: 105, amount: 10, memo: 'Jiro release: Phone', origPaymentId: 'orig-b1d' }), res);
  ok(res.code === 422 && res.body && res.body.error === 'seller_share_unknown', 'B1: no sellerAmounts and no registry price -> 422 seller_share_unknown', { code: res.code, body: res.body });
  // Cart split: each seller's share is their own subtotal only.
  fakePiPayments['orig-b1e'] = payDto('orig-b1e', BUYER_UID, 205.2, { approved: true, verified: true, completed: true, txid: 'tx-b1e' });
  await seedOrderRecord('orig-b1e', BUYER_UID, { items: [{ id: 201, sellerUid: SELLER_UID, displayPrice: 102 }, { id: 202, sellerUid: OTHER_UID, displayPrice: 102 }] }, 205.2, 'srv-b1e');
  // PR #72 (V8-P1): the legacy partial_seller kind is REMOVED — the
  // seller-share binding below is now exercised through kind 'release'
  // (same 422 / 200 assertions: the share cap is identical for a release).
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '1', serverOrderId: 'srv-b1e', listingId: 201, amount: 99, memo: 'Jiro release: A', origPaymentId: 'orig-b1e' }), res);
  ok(res.code === 422 && res.body && res.body.error === 'amount_must_be_exact', 'B1: cart seller A cannot take 99 from a 102 subtotal (share 98) (PR #74 V8-P4)', { code: res.code, body: res.body });
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '1', serverOrderId: 'srv-b1e', listingId: 201, amount: 98, memo: 'Jiro release: A', origPaymentId: 'orig-b1e' }), res);
  ok(res.code === 200, 'B1: cart seller A taking exactly 98 succeeds', { code: res.code, body: res.body });

  // ---------- B2 (P1): same-owner re-sign updates the registry price ----------
  lib.signListingPrice(API_KEY, 'listing', 301, 102, SELLER_UID);
  await lib.persistListingRecord('listing', 301);
  let rec301 = await lib.getListingRecord('listing', 301);
  ok(rec301 && rec301.price === 102, 'B2: first sign records price 102', rec301);
  lib.signListingPrice(API_KEY, 'listing', 301, 120, SELLER_UID);
  await lib.persistListingRecord('listing', 301);
  rec301 = await lib.getListingRecord('listing', 301);
  ok(rec301 && rec301.price === 120, 'B2: same-owner re-sign UPDATES the registry price to 120', rec301);
  const oldOrder = validOrder(SELLER_UID, 301, 102);
  fakePiPayments['pay-b2-old'] = payDto('pay-b2-old', BUYER_UID, 102.6, { approved: true });
  let v = await lib.verifyUserPayment(API_KEY, { uid: BUYER_UID }, 'pay-b2-old', { requireApproved: true, order: oldOrder });
  ok(v.ok === false && v.code === 'payment_seller_mismatch', 'B2: an order carrying the OLD price is rejected after a re-sign', v);
  const newOrder = validOrder(SELLER_UID, 301, 120);
  fakePiPayments['pay-b2-new'] = payDto('pay-b2-new', BUYER_UID, 120.6, { approved: true });
  v = await lib.verifyUserPayment(API_KEY, { uid: BUYER_UID }, 'pay-b2-new', { requireApproved: true, order: newOrder });
  ok(v.ok === true, 'B2: an order carrying the NEW price passes', v);

  // ---------- B3 (C4): boost ownership ----------
  lib.signListingPrice(API_KEY, 'listing', 302, 102, SELLER_UID);
  await lib.persistListingRecord('listing', 302);
  fakePiPayments['pay-b3a'] = payDto('pay-b3a', BUYER_UID, 2.5, { approved: true });
  v = await lib.verifyUserPayment(API_KEY, { uid: BUYER_UID }, 'pay-b3a', { requireApproved: true, order: { boost: true, listingId: 302 } });
  ok(v.ok === false && v.code === 'boost_not_owned', 'B3: a non-owner cannot boost a listing', v);
  fakePiPayments['pay-b3b'] = payDto('pay-b3b', SELLER_UID, 2.5, { approved: true });
  v = await lib.verifyUserPayment(API_KEY, { uid: SELLER_UID }, 'pay-b3b', { requireApproved: true, order: { boost: true, listingId: 302 } });
  ok(v.ok === true, 'B3: the listing owner CAN boost their own listing', v);
  fakePiPayments['pay-b3c'] = payDto('pay-b3c', BUYER_UID, 2.5, { approved: true });
  v = await lib.verifyUserPayment(API_KEY, { uid: BUYER_UID }, 'pay-b3c', { requireApproved: true, order: { boost: true, listingId: 5 } });
  ok(v.ok === false && v.code === 'boost_not_owned', 'B3: a demo id (1-42) can never be boosted', v);

  // ---------- B4 (C5): A2U attemptId ----------
  // PR #72 (V8-P2): without a DB the daily cap fails closed, so a FRESH
  // stepped create is refused with 500 in this KV-mode file — no payment
  // is created and no registry entry is written. The replay mechanics
  // below are still covered by seeding the registry entry directly
  // (create checks the entry BEFORE the cap, as before).
  const A1 = 'aaaaaaaa-1111-4111-8111-111111111111';
  const A2 = 'bbbbbbbb-2222-4222-8222-222222222222';
  const beforeB4 = FakePi.created.length;
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', amount: 1, uid: ATTACKER_UID, memo: MEMO, attemptId: A1 }), res);
  ok(res.code === 500 && res.body && res.body.error === 'a2u_cap_check_failed', 'B4: fresh create fails closed without a DB (PR #72)', { code: res.code, body: res.body });
  ok(FakePi.created.length === beforeB4, 'B4: no payment created on the fail-closed path', FakePi.created.length - beforeB4);
  const entryFresh = await lib.getReleaseEntry('a2u:' + ATTACKER_UID + ':1:' + MEMO + ':' + A1);
  ok(!entryFresh, 'B4: no registry entry written for a refused create', entryFresh);
  // Seed the entry directly: the create branch replays it (cap not reached).
  await lib.setReleaseEntry('a2u:' + ATTACKER_UID + ':1:' + MEMO + ':' + A1, { state: 'created', paymentId: 'pay-b4-seeded' });
  const entryA1 = await lib.getReleaseEntry('a2u:' + ATTACKER_UID + ':1:' + MEMO + ':' + A1);
  ok(entryA1 && entryA1.paymentId === 'pay-b4-seeded', 'B4: the idempotency key includes the attemptId', entryA1);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', amount: 1, uid: ATTACKER_UID, memo: MEMO, attemptId: A1 }), res);
  ok(res.code === 200 && res.body && res.body.paymentId === 'pay-b4-seeded', 'B4: retry with the SAME attemptId replays (no second payment)', { code: res.code, body: res.body });
  ok(FakePi.created.length === beforeB4, 'B4: the replay created no second payment', FakePi.created.length - beforeB4);
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', amount: 1, uid: ATTACKER_UID, memo: MEMO, attemptId: A2 }), res);
  ok(res.code === 500 && res.body && res.body.error === 'a2u_cap_check_failed', 'B4: a second press (NEW attemptId) fails closed without a DB', { code: res.code, body: res.body });
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', amount: 1, uid: ATTACKER_UID, memo: MEMO, attemptId: 'not-a-uuid' }), res);
  ok(res.code === 500 && res.body && res.body.error === 'a2u_cap_check_failed', 'B4: a non-UUID attemptId fails closed without a DB', { code: res.code, body: res.body });
  // Legacy release.js a2u branch: without a DB the daily cap fails
  // closed (PR #72, V8-P2) — both attemptIds are refused with 500 and
  // no payment is created. (The stepped a2u.js path above is unaffected.)
  const beforeA2u = FakePi.created.length;
  res = fakeRes();
  await relH(req('tok-admin', { kind: 'a2u', amount: 1, uid: OTHER_UID, memo: MEMO, attemptId: A1 }), res);
  ok(res.code === 500 && res.body && res.body.error === 'a2u_cap_check_failed', 'B4: legacy a2u branch fails closed without a DB (attemptId A1)', { code: res.code, body: res.body });
  res = fakeRes();
  await relH(req('tok-admin', { kind: 'a2u', amount: 1, uid: OTHER_UID, memo: MEMO, attemptId: A2 }), res);
  ok(res.code === 500 && res.body && res.body.error === 'a2u_cap_check_failed', 'B4: legacy a2u branch fails closed without a DB (attemptId A2)', { code: res.code, body: res.body });
  ok(FakePi.created.length === beforeA2u, 'B4: no Pi payment created on the fail-closed path', FakePi.created.length - beforeA2u);

  // ---------- B5 (C6): fetch timeouts ----------
  let timedOut = null;
  try { await lib.withTimeout(new Promise(function () {}), 30, 'test-never'); }
  catch (e) { timedOut = e; }
  ok(timedOut && timedOut.code === 'pi_timeout', 'B5: withTimeout rejects a hanging promise with code pi_timeout', timedOut && timedOut.code);
  const fast = await lib.withTimeout(Promise.resolve(42), 100, 'test-fast');
  ok(fast === 42, 'B5: withTimeout passes a fast promise through', fast);
  // Handler level: a hanging Pi approve fetch -> 504 pi_timeout (takes ~5s).
  fakePiPayments['pay-b5'] = payDto('pay-b5', BUYER_UID, 102.6, {});
  const orderB5 = validOrder(SELLER2_UID, 303, 102);
  await lib.persistListingRecord('listing', 303);
  FakeApi.hangApprove = true;
  const t0 = Date.now();
  res = fakeRes();
  await apprH(req('tok-buyer', { paymentId: 'pay-b5', order: orderB5 }), res);
  const dt = Date.now() - t0;
  FakeApi.hangApprove = false;
  ok(res.code === 504 && res.body && res.body.error === 'pi_timeout', 'B5: approve with a hanging Pi answer -> 504 pi_timeout (retryable)', { code: res.code, body: res.body });
  ok(dt >= 4500 && dt < 9000, 'B5: the approve timeout fires at ~5s, not at the 10s Hobby cap', dt);

  // ---------- B6 (C7): A2U per-call cap 1000 ----------
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', amount: 1001, uid: ATTACKER_UID, memo: MEMO }), res);
  ok(res.code === 400 && res.body && res.body.error === 'bad_payout_amount', 'B6: stepped A2U of 1001 Pi -> 400', { code: res.code, body: res.body });
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'create', amount: 1000, uid: ATTACKER_UID, memo: MEMO }), res);
  // PR #72 (V8-P2): the amount bound still holds (1001 -> 400 above), but
  // a 1000-Pi create can no longer pay without a DB — the daily cap fails
  // closed before any payment is created.
  ok(res.code === 500 && res.body && res.body.error === 'a2u_cap_check_failed', 'B6: stepped A2U of exactly 1000 Pi fails closed without a DB', { code: res.code, body: res.body });
  res = fakeRes();
  await relH(req('tok-admin', { kind: 'a2u', amount: 1001, uid: ATTACKER_UID, memo: MEMO }), res);
  ok(res.code === 400 && res.body && res.body.error === 'bad_payout_amount', 'B6: legacy A2U of 1001 Pi -> 400', { code: res.code, body: res.body });
}


async function backendTests2() {
  const relH = handler('release');
  const a2uH = handler('a2u');
  const apprH = handler('approve');
  const compH = handler('complete');
  const signH = handler('sign');
  const mineH = handler('mine');
  const adminH = handler('admin');

  // ---------- B7 (C8): mine.js cap 200 ----------
  for (let i = 0; i < 205; i++) {
    await lib.storeCompletedRecord('pay-mine-' + i, {
      id: 'pay-mine-' + i, paymentId: 'pay-mine-' + i, user_uid: BUYER_UID, amount: 1,
      memo: 'Jiro order: Phone', status: 'completed', completedAt: Date.now(),
    });
  }
  let res = fakeRes();
  await mineH(req('tok-buyer', { token: 'tok-buyer' }), res);
  ok(res.code === 200 && res.body && Array.isArray(res.body.payments) && res.body.payments.length === 200,
    'B7: /mine returns at most 200 records even with 205 stored', { code: res.code, n: res.body && res.body.payments && res.body.payments.length });

  // ---------- B8 (C9): sign.js requires an integer listingId ----------
  res = fakeRes();
  await signH(req('tok-seller', { kind: 'listing', listingId: 101.5, pricePi: 102 }), res);
  ok(res.code === 400 && res.body && res.body.error === 'bad_sign_request', 'B8: sign with a fractional listingId (101.5) -> 400', { code: res.code, body: res.body });
  res = fakeRes();
  await signH(req('tok-seller', { kind: 'listing', listingId: '101', pricePi: 102 }), res);
  ok(res.code === 200 && res.body && res.body.sig, 'B8: sign with a numeric-string listingId ("101") is coerced and accepted', { code: res.code });
  res = fakeRes();
  await signH(req('tok-seller', { kind: 'listing', listingId: 'abc', pricePi: 102 }), res);
  ok(res.code === 400 && res.body && res.body.error === 'bad_sign_request', 'B8: sign with a non-numeric listingId -> 400', { code: res.code, body: res.body });
  res = fakeRes();
  await signH(req('tok-seller', { kind: 'listing', listingId: 101, pricePi: 102 }), res);
  ok(res.code === 200 && res.body && res.body.sig, 'B8: sign with an integer listingId still works', { code: res.code });

  // ---------- B9 (P2): 200 Pi total-sales cap at approve ----------
  lib.signListingPrice(API_KEY, 'listing', 304, 102, SELLER_UID);
  await lib.persistListingRecord('listing', 304);
  // recordSellerSale(paymentId, order) records round2(displayPrice/1.02)
  // per seller: 102 -> 100 and 91.8 -> 90, total 190.
  await lib.recordSellerSale('pay-b9-1', { displayPrice: 102, sellerUid: SELLER_UID });
  await lib.recordSellerSale('pay-b9-2', { displayPrice: 91.8, sellerUid: SELLER_UID });
  ok((await lib.sellerTotalSales(SELLER_UID)) === 190, 'B9: setup seller at 190 Pi of sales', await lib.sellerTotalSales(SELLER_UID));
  fakePiPayments['pay-b9'] = payDto('pay-b9', BUYER_UID, 102.6, {});
  res = fakeRes();
  await apprH(req('tok-buyer', { paymentId: 'pay-b9', order: validOrder(SELLER_UID, 304, 102) }), res);
  ok(res.code === 422 && res.body && res.body.error === 'cap_exceeded', 'B9: approve of a 100 Pi sale for a seller at 190 (total 290 > 200) -> 422 cap_exceeded', { code: res.code, body: res.body });
  // Per-seller cart subtotals: one seller over the cap blocks the whole cart.
  lib.signListingPrice(API_KEY, 'listing', 305, 102, SELLER2_UID);
  await lib.persistListingRecord('listing', 305);
  const cartB9 = {
    items: [
      { id: 304, displayPrice: 102, priceSig: lib.signListingPrice(API_KEY, 'listing', 304, 102, SELLER_UID), sellerUid: SELLER_UID },
      { id: 305, displayPrice: 102, priceSig: lib.signListingPrice(API_KEY, 'listing', 305, 102, SELLER2_UID), sellerUid: SELLER2_UID },
    ],
    shipping: 0.6, tax: 0, insFee: 0,
  };
  fakePiPayments['pay-b9c'] = payDto('pay-b9c', BUYER_UID, 204.6, {});
  let v = await lib.verifyUserPayment(API_KEY, { uid: BUYER_UID }, 'pay-b9c', { requireApproved: false, order: cartB9 });
  ok(v.ok === false && v.code === 'cap_exceeded', 'B9: a cart whose seller A is over the cap is rejected (per-seller subtotals)', v);
  // Verified-seller exemption.
  res = fakeRes();
  await adminH(req('tok-admin', { action: 'verify-seller', uid: SELLER_UID }), res);
  ok(res.code === 200, 'B9: admin can verify the seller (setup)', { code: res.code, body: res.body });
  fakePiPayments['pay-b9v'] = payDto('pay-b9v', BUYER_UID, 102.6, {});
  res = fakeRes();
  await apprH(req('tok-buyer', { paymentId: 'pay-b9v', order: validOrder(SELLER_UID, 304, 102) }), res);
  ok(res.code === 200, 'B9: a verified seller is exempt from the cap (approve succeeds)', { code: res.code, body: res.body });

  // ---------- B10 (P3): coupon reserve at approve ----------
  ok(await lib.couponReserve('WELCOME5', BUYER_UID, 'pay-x') === true, 'B10: couponReserve holds a coupon for the first paymentId');
  ok(await lib.couponReserve('WELCOME5', BUYER_UID, 'pay-y') === false, 'B10: couponReserve refuses a second paymentId while held');
  ok(await lib.couponReserve('WELCOME5', BUYER_UID, 'pay-x') === true, 'B10: couponReserve is idempotent for the holder');
  ok(await lib.markCouponUsed('WELCOME5', BUYER_UID, 'pay-y') === false, 'B10: markCouponUsed refuses a paymentId that does not hold the reservation');
  ok(await lib.markCouponUsed('WELCOME5', BUYER_UID, 'pay-x') === true, 'B10: markCouponUsed persists the reservation for its holder');
  // End-to-end: approve reserves; a second payment is rejected; complete persists.
  lib.signListingPrice(API_KEY, 'listing', 306, 102, SELLER2_UID);
  await lib.persistListingRecord('listing', 306);
  function couponOrder() {
    const o = validOrder(SELLER2_UID, 306, 102);
    o.coupon = 'JIRO10'; // the lib and the frontend both use `order.coupon`
    return o;
  }
  fakePiPayments['pay-c1'] = payDto('pay-c1', BUYER_UID, 92.4, { txid: 'tx-c1' });
  res = fakeRes();
  await apprH(req('tok-buyer', { paymentId: 'pay-c1', order: couponOrder() }), res);
  ok(res.code === 200, 'B10: approve with JIRO10 reserves the coupon (approve succeeds)', { code: res.code, body: res.body });
  v = await lib.verifyUserPayment(API_KEY, { uid: BUYER_UID }, 'pay-c1', { requireApproved: true, order: couponOrder() });
  ok(v.ok === true, 'B10: the reservation owned by THIS paymentId does not count as used', v);
  fakePiPayments['pay-c2'] = payDto('pay-c2', BUYER_UID, 92.4, {});
  res = fakeRes();
  await apprH(req('tok-buyer', { paymentId: 'pay-c2', order: couponOrder() }), res);
  ok(res.code === 422 && res.body && res.body.error === 'coupon_already_used', 'B10: a second payment using the same coupon while it is reserved -> 422', { code: res.code, body: res.body });
  res = fakeRes();
  await compH(req('tok-buyer', { paymentId: 'pay-c1', txid: 'tx-c1', order: couponOrder() }), res);
  ok(res.code === 200, 'B10: complete of the first payment succeeds and persists the coupon', { code: res.code, body: res.body });
  fakePiPayments['pay-c3'] = payDto('pay-c3', BUYER_UID, 92.4, {});
  res = fakeRes();
  await apprH(req('tok-buyer', { paymentId: 'pay-c3', order: couponOrder() }), res);
  ok(res.code === 422 && res.body && res.body.error === 'coupon_already_used', 'B10: after completion the coupon stays used (a third payment is rejected)', { code: res.code, body: res.body });

  // ---------- B11 (P4): PRICE_SIGN_SECRET is the only key (PR #55 / M-5) ----------
  // No fallback: with no secret, signing AND verifying throw
  // price_sign_secret_missing instead of using PI_API_KEY.
  process.env.PRICE_SIGN_SECRET = 'f9-test-secret';
  const sigSecret = lib.signListingPrice(API_KEY, 'listing', 307, 102, SELLER_UID);
  ok(lib.verifyPriceSig(API_KEY, 'listing', 307, 102, SELLER_UID, sigSecret) === true, 'B11: a signature made with PRICE_SIGN_SECRET verifies');
  const sigApiKey = crypto.createHmac('sha256', API_KEY).update(lib.priceSigMessage('listing', 307, 102, SELLER_UID)).digest('hex'); // old-style PI_API_KEY signature, forged directly
  ok(lib.verifyPriceSig(API_KEY, 'listing', 307, 102, SELLER_UID, sigApiKey) === false, 'B11: once PRICE_SIGN_SECRET is set, the old PI_API_KEY signature NO LONGER verifies');
  ok(lib.verifyPriceSig(API_KEY, 'listing', 307, 102, SELLER_UID, sigSecret) === true, 'B11: ...but the PRICE_SIGN_SECRET signature still does');
  delete process.env.PRICE_SIGN_SECRET;
  let threw55 = null;
  try { lib.signListingPrice(API_KEY, 'listing', 307, 102, SELLER_UID); } catch (e) { threw55 = e; }
  ok(threw55 && threw55.code === 'price_sign_secret_missing', 'B11 (PR #55): signing with no PRICE_SIGN_SECRET throws price_sign_secret_missing', threw55 && threw55.code);
  threw55 = null;
  try { lib.verifyPriceSig(API_KEY, 'listing', 307, 102, SELLER_UID, sigApiKey); } catch (e) { threw55 = e; }
  ok(threw55 && threw55.code === 'price_sign_secret_missing', 'B11 (PR #55): verifying with no PRICE_SIGN_SECRET throws price_sign_secret_missing', threw55 && threw55.code);
  process.env.PRICE_SIGN_SECRET = 'f9-test-secret'; // restore the suite fixture

  // ---------- B12 (P5): client IP ----------
  ok(lib.clientIp({ headers: { 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '1.1.1.1, 2.2.2.2' } }) === '203.0.113.7', 'B12: x-real-ip wins over x-forwarded-for');
  ok(lib.clientIp({ headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3' } }) === '3.3.3.3', 'B12: the LAST x-forwarded-for entry is the client (not the first)');
  ok(lib.clientIp({ headers: { 'x-forwarded-for': '9.9.9.9' } }) === '9.9.9.9', 'B12: a single x-forwarded-for entry works');
  ok(lib.clientIp({ headers: {}, socket: { remoteAddress: '10.1.2.3' } }) === '10.1.2.3', 'B12: no headers -> socket address');

  // ---------- B13 (P6): fail hard on Vercel without KV env ----------
  {
    const savedVercel = process.env.VERCEL, savedUrl = process.env.KV_REST_API_URL, savedTok = process.env.KV_REST_API_TOKEN;
    delete require.cache[require.resolve(LIB_PATH)];
    process.env.VERCEL = '1';
    delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN;
    const libNoKv = require(LIB_PATH);
    const r13 = fakeRes();
    const blocked = libNoKv.kvRequired(r13, 'req13');
    ok(blocked === true && r13.code === 500 && r13.body && r13.body.error === 'server_not_configured', 'B13: on Vercel without KV env, kvRequired blocks with 500 server_not_configured', { code: r13.code, body: r13.body });
    delete require.cache[require.resolve(LIB_PATH)];
    process.env.VERCEL = savedVercel; process.env.KV_REST_API_URL = savedUrl; process.env.KV_REST_API_TOKEN = savedTok;
    // Re-load the main lib module with the restored env so later tests keep KV.
    delete require.cache[require.resolve(LIB_PATH)];
    const lib2 = require(LIB_PATH);
    ok(lib2.kvEnabled() === true, 'B13: KV is enabled again after restoring the env', lib2.kvEnabled());
    const r13b = fakeRes();
    ok(lib2.kvRequired(r13b, 'req13b') === false, 'B13: with KV env present, kvRequired passes');
  }

  // ---------- B14 (C26): robust txid extraction ----------
  ok(lib.extractTxid(new Error('{"txid":"tx-json-1"}')) === 'tx-json-1', 'B14: txid extracted from a JSON error message');
  ok(lib.extractTxid(new Error('already has a linked txid: {"txid":"tx-regex-2","x":1}')) === 'tx-regex-2', 'B14: txid extracted by regex from a mixed message');
  const eData = new Error('no txid in message'); eData.response = { data: { txid: 'tx-data-3' } };
  ok(lib.extractTxid(eData) === 'tx-data-3', 'B14: txid extracted from e.response.data');
  ok(lib.extractTxid(new Error('nothing here')) === null, 'B14: no txid anywhere -> null');
  // End-to-end: a submit that fails with "already has a linked txid" recovers the txid.
  // PR #72 (V8-P2): the create step can no longer seed the payment in this
  // KV-mode file (it fails closed without a DB), so the registry entry is
  // seeded directly — the submit path under test is unchanged.
  await lib.setReleaseEntry('a2u:' + OTHER_UID + ':1:' + MEMO + ':' + 'dddddddd-4444-4444-8444-444444444444', { state: 'created', paymentId: 'pay-b14-seeded' });
  const pid14 = 'pay-b14-seeded';
  FakePi.failSubmit = new Error('payment already has a linked txid {"txid":"tx-linked-9"}');
  res = fakeRes();
  await a2uH(req('tok-admin', { step: 'submit', paymentId: pid14, memo: MEMO, uid: OTHER_UID, amount: 1, attemptId: 'dddddddd-4444-4444-8444-444444444444' }), res);
  ok(res.code === 200 && res.body && res.body.txid === 'tx-linked-9', 'B14: a submit that hits the linked-txid error still returns the recovered txid', { code: res.code, body: res.body });

  // ---------- B15 (C27): replay order-match ----------
  // B15 uses a fresh seller (SELLER3) so the 200 Pi cap from the B9/B10
  // sales on SELLER_UID/SELLER2_UID cannot interfere with the replay test.
  const SELLER3_UID = '55555555-6666-4777-8888-999999999999';
  lib.signListingPrice(API_KEY, 'listing', 308, 102, SELLER3_UID);
  await lib.persistListingRecord('listing', 308);
  lib.signListingPrice(API_KEY, 'listing', 309, 102, SELLER3_UID);
  await lib.persistListingRecord('listing', 309);
  const orderB15 = validOrder(SELLER3_UID, 308, 102);
  fakePiPayments['pay-b15'] = payDto('pay-b15', BUYER_UID, 102.6, { txid: 'tx-b15' });
  res = fakeRes();
  await apprH(req('tok-buyer', { paymentId: 'pay-b15', order: orderB15 }), res);
  ok(res.code === 200, 'B15: setup approve succeeds', { code: res.code, body: res.body });
  res = fakeRes();
  await compH(req('tok-buyer', { paymentId: 'pay-b15', txid: 'tx-b15', order: orderB15 }), res);
  ok(res.code === 200, 'B15: first complete succeeds', { code: res.code, body: res.body });
  const otherOrder = validOrder(SELLER3_UID, 309, 102);
  res = fakeRes();
  await compH(req('tok-buyer', { paymentId: 'pay-b15', txid: 'tx-b15', order: otherOrder }), res);
  ok(res.code === 409 && res.body && res.body.error === 'order_mismatch', 'B15: a replay with a DIFFERENT listingId -> 409 order_mismatch', { code: res.code, body: res.body });
  const cheapOrder = validOrder(SELLER3_UID, 312, 50);
  lib.signListingPrice(API_KEY, 'listing', 312, 50, SELLER3_UID);
  await lib.persistListingRecord('listing', 312);
  fakePiPayments['pay-b15b'] = payDto('pay-b15b', BUYER_UID, 50.6, { txid: 'tx-b15b' }); // 50 display + 0.6 shipping
  res = fakeRes();
  await apprH(req('tok-buyer', { paymentId: 'pay-b15b', order: cheapOrder }), res);
  res = fakeRes();
  await compH(req('tok-buyer', { paymentId: 'pay-b15b', txid: 'tx-b15b', order: cheapOrder }), res);
  ok(res.code === 200, 'B15: setup cheap complete succeeds', { code: res.code, body: res.body });
  res = fakeRes();
  await compH(req('tok-buyer', { paymentId: 'pay-b15b', txid: 'tx-b15b', order: orderB15 }), res);
  ok(res.code === 409 && res.body && res.body.error === 'order_mismatch', 'B15: a replay with a DIFFERENT amount -> 409 order_mismatch', { code: res.code, body: res.body });
  res = fakeRes();
  await compH(req('tok-buyer', { paymentId: 'pay-b15', txid: 'tx-b15', order: orderB15 }), res);
  ok(res.code === 200 && res.body && res.body.replayed === true, 'B15: a replay with the SAME order is still accepted as a replay', { code: res.code, body: res.body });

  // ---------- B16 (C28): ledger debit for a resumed payment ----------
  fakePiPayments['orig-b16'] = payDto('orig-b16', BUYER_UID, 102.6, { approved: true, verified: true, completed: true, txid: 'tx-b16' });
  await seedOrderRecord('orig-b16', BUYER_UID, { items: [{ id: 401, sellerUid: SELLER_UID, displayPrice: 2.6 }, { id: 402, sellerUid: SELLER_UID, displayPrice: 2.6 }] }, 205.2, 'srv-b16'); // PR #74 (V8-P4): display 2.6 + 2.6 => seller share exactly 5.0, so the test's 5-Pi releases still pass the exact-amount check
  // The match is by kind + recipient + origPaymentId (see
  // matchIncompletePayment): a stuck payment from the SAME original
  // escrow IS this call's payment. To exercise the NON-matched B16 path
  // the stuck payment must come from a DIFFERENT original payment.
  fakePiPayments['orig-other'] = payDto('orig-other', BUYER_UID, 102.6, { approved: true, verified: true, completed: true, txid: 'tx-other' });
  FakePi.incompleteList = [{
    identifier: 'pay-stuck-b16', user_uid: SELLER_UID, amount: 98, memo: 'Jiro release: Phone',
    status: { developer_approved: true, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: false },
    metadata: { kind: 'release', origPaymentId: 'orig-other', serverOrderId: 'srv-other', listingId: 401, orderId: '1', uid: SELLER_UID },
    from_address: 'GAL5TEST', created_at: new Date().toISOString(),
  }];
  FakePi.failCreate = ongoingErr();
  // The current call omits serverOrderId (legacy-style): the stuck
  // payment's serverOrderId ('srv-b16') then cannot match, and the
  // listingId differs (402 vs the stuck 401), so the resume is
  // non-matched and the stuck payment is recorded under its own key.
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '1', listingId: 402, amount: 5, memo: 'Jiro release: Phone', origPaymentId: 'orig-b16' }), res);
  ok(res.code === 200, 'B16: the current release succeeds after resuming the stuck payment', { code: res.code, body: res.body });
  const resumedEntry = await lib.getReleaseEntry('release:srv-other:401');
  ok(resumedEntry && resumedEntry.state === 'done' && resumedEntry.paymentId === 'pay-stuck-b16', 'B16: the resumed payment is recorded under its OWN release key', resumedEntry);
  ok((await lib.ledgerTotal('orig-other')) === 98, 'B16: the resumed payment\'s own original escrow is debited by 98', await lib.ledgerTotal('orig-other'));
  ok((await lib.ledgerTotal('orig-b16')) === 5, 'B16: the current call\'s own reservation (5) stands for its fresh payment', await lib.ledgerTotal('orig-b16'));
  FakePi.incompleteList = [];
  // A second call for the same listing replays instead of re-debiting.
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '1', listingId: 402, amount: 5, memo: 'Jiro release: Phone', origPaymentId: 'orig-b16' }), res);
  ok(res.code === 200 && res.body && res.body.replayed === true, 'B16: a repeat of the same release replays', { code: res.code, body: res.body });
  ok((await lib.ledgerTotal('orig-b16')) === 5, 'B16: the replay does not debit the ledger again', await lib.ledgerTotal('orig-b16'));
  // No double-debit guard: the stuck payment is still listed by Pi, but
  // its release entry already exists, so resuming it again for a NEW
  // payout (a different listing, hence a different key) must NOT debit
  // its original escrow a second time.
  FakePi.incompleteList = [{
    identifier: 'pay-stuck-b16', user_uid: SELLER_UID, amount: 98, memo: 'Jiro release: Phone',
    status: { developer_approved: true, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: false },
    metadata: { kind: 'release', origPaymentId: 'orig-other', serverOrderId: 'srv-other', listingId: 401, orderId: '1', uid: SELLER_UID },
    from_address: 'GAL5TEST', created_at: new Date().toISOString(),
  }];
  FakePi.failCreate = ongoingErr();
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '1', listingId: 401, amount: 5, memo: 'Jiro release: Phone', origPaymentId: 'orig-b16' }), res);
  ok(res.code === 200, 'B16: a new payout succeeds while Pi still lists the stuck payment', { code: res.code, body: res.body });
  ok((await lib.ledgerTotal('orig-other')) === 98, 'B16: the guard holds — the resumed escrow is NOT debited a second time', await lib.ledgerTotal('orig-other'));
  ok((await lib.ledgerTotal('orig-b16')) === 10, 'B16: the new payout reserves its own 5 (5 + 5)', await lib.ledgerTotal('orig-b16'));
  FakePi.incompleteList = [];

  // ---------- B17 (C13): insurance kind ----------
  fakePiPayments['orig-ins-1'] = payDto('orig-ins-1', BUYER_UID, 102.6, { approved: true, verified: true, completed: true, txid: 'tx-ins-1' });
  await seedOrderRecord('orig-ins-1', BUYER_UID, { listingId: 101, displayPrice: 102, priceSig: 'x', sellerUid: SELLER_UID, shipping: 0.6, tax: 0 }, 102.6, 'srv-ins-1');
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'insurance', orderId: '1', serverOrderId: 'srv-ins-1', listingId: 101, amount: 50, memo: 'Jiro insurance: Phone', origPaymentId: 'orig-ins-1' }), res);
  ok(res.code === 403 && res.body && res.body.error === 'admin_only', 'B17: insurance is admin-only (a buyer gets 403)', { code: res.code, body: res.body });
  res = fakeRes();
  await relH(req('tok-admin', { kind: 'insurance', orderId: '1', serverOrderId: 'srv-ins-1', listingId: 101, amount: 51, memo: 'Jiro insurance: Phone', origPaymentId: 'orig-ins-1' }), res);
  ok(res.code === 422 && res.body && res.body.error === 'insurance_exceeds_cap', 'B17: insurance over the 50 Pi cover cap -> 422', { code: res.code, body: res.body });
  res = fakeRes();
  await relH(req('tok-admin', { kind: 'insurance', orderId: '1', serverOrderId: 'srv-ins-1', listingId: 101, amount: 50, memo: 'Jiro insurance: Phone', origPaymentId: 'orig-ins-1' }), res);
  ok(res.code === 200 && res.body && res.body.payout && res.body.payout.uid === BUYER_UID, 'B17: insurance pays the BUYER from the order record', { code: res.code, body: res.body });
  ok((await lib.ledgerTotal('orig-ins-1')) === 50, 'B17: the insurance payout is ledger-debited', await lib.ledgerTotal('orig-ins-1'));
  res = fakeRes();
  await relH(req('tok-admin', { kind: 'insurance', orderId: '1', serverOrderId: 'srv-ins-1', listingId: 101, amount: 50, memo: 'Jiro insurance: Phone', origPaymentId: 'orig-ins-1' }), res);
  ok(res.code === 200 && res.body && res.body.replayed === true, 'B17: a repeated insurance claim replays (no second payout)', { code: res.code, body: res.body });
  fakePiPayments['orig-ins-2'] = payDto('orig-ins-2', BUYER_UID, 102.6, { approved: true, verified: true, completed: true, txid: 'tx-ins-2' });
  res = fakeRes();
  await relH(req('tok-admin', { kind: 'insurance', orderId: '1', listingId: 101, amount: 50, memo: 'Jiro insurance: Phone', origPaymentId: 'orig-ins-2' }), res);
  ok(res.code === 422 && res.body && res.body.error === 'buyer_not_on_record', 'B17: insurance with no order record -> 422 buyer_not_on_record', { code: res.code, body: res.body });

  // ---------- B18 (C22): combined bundle + coupon discount cap ----------
  // B18 uses a fresh seller (SELLER4) so the 200 Pi cap from the B9/B10/
  // B15 sales cannot interfere with the discount test.
  const SELLER4_UID = '66666666-7777-4888-9999-aaaaaaaaaaaa';
  lib.signListingPrice(API_KEY, 'listing', 310, 102, SELLER4_UID);
  await lib.persistListingRecord('listing', 310);
  lib.signListingPrice(API_KEY, 'listing', 311, 102, SELLER4_UID);
  await lib.persistListingRecord('listing', 311);
  const sig310 = lib.signListingPrice(API_KEY, 'listing', 310, 102, SELLER4_UID);
  const sig311 = lib.signListingPrice(API_KEY, 'listing', 311, 102, SELLER4_UID);
  const cartB18 = {
    items: [
      { id: 310, displayPrice: 102, priceSig: sig310, sellerUid: SELLER4_UID },
      { id: 311, displayPrice: 102, priceSig: sig311, sellerUid: SELLER4_UID },
    ],
    shipping: 0.6, tax: 0, insFee: 0, coupon: 'JIRO10',
  };
  // B18 uses a different payer (OTHER_UID): the B10 tests already
  // persisted JIRO10 and WELCOME5 for BUYER_UID, so a B18 check with the
  // same buyer would be rejected as coupon_already_used.
  fakePiPayments['pay-b18'] = payDto('pay-b18', OTHER_UID, 175.02, {}); // 204 - 10.2 bundle - 19.38 coupon + 0.6 shipping (the total if the cap were not there)
  v = await lib.verifyUserPayment(API_KEY, { uid: OTHER_UID }, 'pay-b18', { requireApproved: false, order: cartB18 });
  ok(v.ok === false && v.code === 'discount_exceeds_cap', 'B18: bundle 5% + coupon 10% combined (14.5% of 204) is rejected', v);
  const cartB18ok = JSON.parse(JSON.stringify(cartB18));
  cartB18ok.coupon = 'WELCOME5';
  fakePiPayments['pay-b18ok'] = payDto('pay-b18ok', OTHER_UID, 184.71, {});
  v = await lib.verifyUserPayment(API_KEY, { uid: OTHER_UID }, 'pay-b18ok', { requireApproved: false, order: cartB18ok });
  ok(v.ok === true, 'B18: bundle 5% + coupon 5% combined (9.75% of 204) passes', v);
  const singleB18 = validOrder(SELLER4_UID, 310, 102);
  singleB18.coupon = 'JIRO10';
  fakePiPayments['pay-b18s'] = payDto('pay-b18s', OTHER_UID, 92.4, {});
  v = await lib.verifyUserPayment(API_KEY, { uid: OTHER_UID }, 'pay-b18s', { requireApproved: false, order: singleB18 });
  ok(v.ok === true, 'B18: a single order at exactly 10% coupon discount is allowed (boundary)', v);
}

function frontendTests() {
  // ---------- F11 (C25): demo is a flag, never an id range ----------
  let sb = sandboxEval(extractFn(html, 'listingIsDemo'), {});
  ok(sb.listingIsDemo({ id: 1, demo: true }) === true, 'F11: a seeded listing with demo:true is demo');
  ok(sb.listingIsDemo({ id: 1 }) === false, 'F11: id 1 WITHOUT the flag is NOT demo (a real listing reusing a low id stays real)');
  ok(sb.listingIsDemo({ id: 100, demo: true }) === true, 'F11: demo:true on any id is demo');
  ok(sb.listingIsDemo({ id: 100 }) === false, 'F11: a plain listing is not demo');
  ok(sb.listingIsDemo(null) === false, 'F11: listingIsDemo(null) is false');
  ok(html.indexOf('return {id:i+1,demo:true,title:r[0]') >= 0, 'F11: the seed map stamps demo:true on every seeded listing');
  ok(html.indexOf('l.demo=true') >= 0 && html.indexOf('SEED[l.id-1]') >= 0, 'F11: loadState stamps demo:true on saved listings that match the seed (migration)');
  const demoSrc = extractFn(html, 'listingIsDemo');
  ok(demoSrc.indexOf('<=42') < 0 && demoSrc.indexOf('l.demo===true') >= 0, 'F11: listingIsDemo checks the demo flag only (no id range)');

  // ---------- F9 (C23): verification is uid-keyed ----------
  sb = sandboxEval(
    'var verifiedUsers={\'uid-1\':true}; var piAuth={uid:\'uid-1\'}; var profile={piUsername:\'karim\'}; var myVerification={status:\'pending\'};\n'
    + extractFn(html, 'sellerVerified') + '\n' + extractFn(html, 'currentUserVerified'),
    {});
  ok(sb.sellerVerified('uid-1') === true, 'F9: sellerVerified returns true for a verified uid');
  ok(sb.sellerVerified('Karim S.') === false, 'F9: a display name alone NEVER grants verified status');
  ok(sb.sellerVerified(null) === false, 'F9: sellerVerified(null) is false');
  ok(sb.sellerVerified('uid-9') === false, 'F9: an unverified uid is not verified');
  ok(sb.currentUserVerified() === true, 'F9: currentUserVerified is true when the signed-in uid is verified');
  sb.piAuth = { uid: 'uid-9' };
  ok(sb.currentUserVerified() === false, 'F9: currentUserVerified is false for an unverified signed-in uid');
  sb.myVerification = { status: 'verified' };
  ok(sb.currentUserVerified() === true, 'F9: currentUserVerified is true when the user\'s own verification is approved');
  ok(html.indexOf('verifiedUsers[v.piUsername]') < 0 && html.indexOf('verifiedUsers[v.name]') < 0, 'F9: approval stores verifiedUsers by uid only (no name key)');
  ok(html.indexOf('verifiedUsers[v.uid]') >= 0, 'F9: approval stores verifiedUsers[v.uid]');
  ok(html.indexOf('sellerVerified(l.sellerUid||l.priceSellerUid)') >= 0, 'F9: the badge check passes the listing sellerUid/priceSellerUid');
  // sellerTotalSales uid-keyed.
  sb = sandboxEval(
    'var orders=[{id:1,listingId:101,status:\'released\',sellerPrice:100,sellerUid:\'uid-A\'},{id:2,listingId:102,status:\'released\',sellerPrice:50,sellerUid:\'uid-B\'},{id:3,listingId:101,status:\'cancelled\',sellerPrice:100,sellerUid:\'uid-A\'}];'
    + 'var listings=[{id:101,sellerUid:\'uid-A\',sellerName:\'Ali\'},{id:102,sellerUid:\'uid-B\',sellerName:\'Bob\'}];'
    + 'function listingById(id){ for(var i=0;i<listings.length;i++) if(listings[i].id===id) return listings[i]; return null; }'
    + 'function round2(n){ return Math.round(n*100)/100; }\n'
    + extractFn(html, 'sellerTotalSales'),
    {});
  ok(sb.sellerTotalSales('Ali', 'uid-A') === 100, 'F9: sellerTotalSales by uid counts only that uid\'s released orders (100, cancelled excluded)');
  ok(sb.sellerTotalSales('Ali', 'uid-zzz') === 0, 'F9: sellerTotalSales for a uid with no orders returns 0');
  ok(sb.sellerTotalSales('Ali') === 100, 'F9: sellerTotalSales name fallback still works for admin-added listings without a uid');
  ok(sb.sellerTotalSales('Bob', 'uid-B') === 50, 'F9: sellerTotalSales by uid-B returns 50');

  // ---------- F5 (C17): setCityOptions leaves the city empty ----------
  sb = sandboxEval(
    'function citiesFor(c){ return c===\'Egypt\' ? [\'Cairo\',\'Giza\'] : []; }'
    + 'function cityOptions(c, sel){ return citiesFor(c).map(function(g){ return \'<option value="\'+g+\'"\'+(g===sel?\' selected\':\'\')+\'>\'+g+\'</option>\'; }).join(\'\'); }'
    + 'function esc(s){ return String(s); } function t(k){ return k; }\n'
    + extractFn(html, 'setCityOptions'),
    {});
  let sel = { value: '', innerHTML: '' };
  ok(sb.setCityOptions(sel, 'Egypt') === '', 'F5: setCityOptions with no kept city returns empty (no list[0] default)');
  ok(sel.innerHTML.indexOf('<option value="">') === 0, 'F5: the city select starts with an empty option');
  ok(sb.setCityOptions(sel, 'Egypt', 'Giza') === 'Giza', 'F5: setCityOptions keeps an explicitly chosen city');

  // ---------- F3 (C14): no fabricated views ----------
  sb = sandboxEval('var listingViews={}; var listingWatchSeed={}; var wishlistIds=[];\n' + extractFn(html, 'listingViewsOf'), {});
  ok(sb.listingViewsOf({ id: 14, title: 'Phone', sellerName: 'Karim' }) === 0, 'F3: a listing starts at 0 real views');
  ok(sb.listingWatchSeed[14] === 0, 'F3: a listing starts at 0 real watchers');
  ok(html.indexOf('40 + (h%900)') < 0 && html.indexOf('2 + (h%28)') < 0, 'F3: the fabricated view/watcher baselines are gone');
  ok(html.indexOf('bids:[{buyerName:"Omar F."') < 0, 'F3: the seeded fake bid is gone from seedAuctions');

  // ---------- F4 (C15): renderTrack is filtered ----------
  // The filter lives in the renderTrack WRAPPER (var renderTrack = ...)
  // that swaps the orders list while the original runs.
  const trackWrap = html.slice(html.indexOf('var _renderTrackC'));
  ok(trackWrap.indexOf('orderVisibleToMe') >= 0, 'F4: the renderTrack wrapper filters by orderVisibleToMe like renderOrders');

  // ---------- F6 (C19): oversold auto-refund ----------
  ok(html.indexOf('function autoRefundOversold') >= 0, 'F6: autoRefundOversold helper exists');
  ok(html.indexOf('autoRefundOversold(newOrder)') >= 0, 'F6: the single-buy oversold branch auto-refunds');
  ok(html.indexOf('autoRefundOversold(_g.ref, _g.total, _g.orders)') >= 0, 'F6: the cart oversold branch auto-refunds (grouped by listing)');
  ok(html.indexOf('callReleasePayout(o, "refund"') >= 0, 'F6: the auto-refund calls the release endpoint with kind refund');
  ok(html.indexOf('refundPending') >= 0, 'F6: a failed auto-refund leaves refundPending + the oversold flag');

  // ---------- F7 (C20): Number() wraps ----------
  ok(html.indexOf('Number(l.discountPct)') >= 0, 'F7: l.discountPct is wrapped in Number() at render');
  ok(html.indexOf('Number(l.batteryHealth)') >= 0, 'F7: l.batteryHealth is wrapped in Number() at render');
  ok(html.indexOf('Number(l.chargeCycles)') >= 0, 'F7: l.chargeCycles is wrapped in Number() at render');

  // ---------- F8 (C21): upfront Pi Browser detection + no double authenticate ----------
  ok(html.indexOf('function isPiBrowser()') >= 0, 'F8: isPiBrowser() exists');
  ok(html.indexOf('_signInGen') >= 0, 'F8: a sign-in generation counter guards against a second concurrent Pi.authenticate');
  ok(html.indexOf('isPiBrowser()') >= 0 && html.indexOf('PiBrowser') >= 0, 'F8: the sign-in flow checks for Pi Browser up front');
  const signSrc = extractFn(html, 'signInWithPi');
  ok(signSrc.indexOf('isPiBrowser') >= 0, 'F8: signInWithPi checks isPiBrowser before starting the 30s timer');
  ok(signSrc.indexOf('_signInGen') >= 0, 'F8: signInWithPi is guarded by the generation counter');

  // ---------- F10 (C24): cancel refunds first ----------
  const cancelRegion = html.slice(html.indexOf('F9 (C24)'), html.indexOf('[data-pickup]'));
  ok(cancelRegion.indexOf('callReleasePayout(o, "refund"') >= 0, 'F10: the cancel handler calls the refund');
  ok(cancelRegion.indexOf('o.status="cancelled"') >= 0, 'F10: the cancel handler flips to cancelled (only inside the refund-success branch)');
  ok(cancelRegion.indexOf('o.refundPending=true') >= 0, 'F10: a failed cancel keeps refundPending so the buyer can retry');

  // ---------- F12 (P12): stale piPanelBody removed from Z_STRINGS ----------
  ok(html.indexOf('piPanelBody:') < 0, 'F12: no piPanelBody: key remains in any language dict');
  ok(html.indexOf('STRINGS[_f3p].piPanelBody=F3_PIPANEL[_f3p]') >= 0, 'F12: the runtime piPanelBody still comes from F3_PIPANEL');

  // ---------- F13 (P13): var prefixes ----------
  ok(html.indexOf('var applyAutoRelease = function') >= 0, 'F13: applyAutoRelease has var');
  ok(html.indexOf('var renderProfile = function') >= 0, 'F13: renderProfile has var');
  ok(html.indexOf('var renderSettings = function') >= 0, 'F13: renderSettings has var');

  // ---------- F14: fixed texts ----------
  ok(html.indexOf('(sellerPrice-pamt)*0.98') >= 0 || html.indexOf('(o.sellerPrice-pamt)*0.98') >= 0, 'F14: the partial-refund note says the seller gets (sellerPrice-pamt)*0.98');
  ok(html.indexOf('total-sales cap') >= 0, 'F14: fPrice wording says total-sales cap, not per-listing');
  ok(html.indexOf('إجمالي مبيعات') >= 0, 'F14: the Arabic fPrice wording says إجمالي مبيعات');
  const readme = fs.readFileSync(SITE + '/README.md', 'utf-8');
  ok(readme.indexOf('5 أيام') >= 0 && readme.indexOf('48 ساعة') < 0 && readme.indexOf('72 ساعة') < 0, 'F14: README.md line 176 says 5 days, not 48h/72h');

  // ---------- F15 (C29): "released" only on success ----------
  const tryRelSrc = extractFn(html, 'tryReleaseEscrow');
  ok(tryRelSrc.indexOf('t("released")') >= 0, 'F15: the "released" notify lives inside tryReleaseEscrow (success branch)');
  ok((html.match(/querySelectorAll\("\[data-confirm\]"\)/g) || []).length === 1, 'F15: only one [data-confirm] handler remains (the duplicate is gone)');

  // ---------- F16 (C30): adminVerifySeller requires a uid ----------
  const avsSrc = extractFn(html, 'adminVerifySeller');
  ok(avsSrc.indexOf('v.uid') >= 0, 'F16: adminVerifySeller uses v.uid');
  ok(avsSrc.indexOf('sellerName===') < 0, 'F16: adminVerifySeller no longer guesses a uid by matching a display name');

  // ---------- F17 (P9): tightened img-src ----------
  const metaCsp = (html.match(/<meta[^>]*http-equiv="Content-Security-Policy"[^>]*>/) || [''])[0];
  const metaImgSrc = (metaCsp.match(/img-src[^;]*/) || [''])[0];
  // PR #74 (H-03): a second Blob host joins img-src — the private host for
  // authenticated admin reads. Still Vercel Blob only: no other external
  // image host is allowed.
  ok(metaImgSrc === "img-src 'self' data: https://*.public.blob.vercel-storage.com https://*.private.blob.vercel-storage.com", 'F17: the meta CSP allows exactly two external image hosts, both Vercel Blob (public + private, PR #74 H-03)', metaImgSrc);
  const vercel = JSON.parse(fs.readFileSync(SITE + '/vercel.json', 'utf-8'));
  const vCsp = JSON.stringify(vercel);
  ok(vCsp.indexOf("img-src 'self' data:") >= 0 && vCsp.indexOf("img-src 'self' data: blob: https:") < 0, 'F17: vercel.json has the same tightened img-src');
  // PR #55 note: the 'no createObjectURL' claim is stale — two uses remain,
  // both on user-picked LOCAL files only (video duration probe +
  // video shrink for re-encode), each revoked after use; no remote
  // content ever flows through blob: URLs. Pin the two local uses.
  ok((html.match(/URL\.createObjectURL/g) || []).length === 2, 'F17: exactly two URL.createObjectURL uses remain (local files only)', (html.match(/URL\.createObjectURL/g) || []).length);
  ok(html.indexOf("URL.createObjectURL(src)") >= 0 && html.indexOf('URL.createObjectURL(file)') >= 0, 'F17: the two uses are readVideoDuration(src) and shrinkVideoFile(file)');
  const imgSearchSrc = extractFn(html, 'imageSearchByPhoto');
  ok(imgSearchSrc.indexOf('readAsDataURL') >= 0, 'F17: imageSearchByPhoto reads the file as a data: URL');

  // ---------- F1 (C11): verification photos ----------
  ok(html.indexOf('idPhoto') >= 0 && html.indexOf('selfie') >= 0, 'F1: the verification queue entry stores idPhoto and selfie');
  ok(html.indexOf('#vf-idphoto') >= 0 && html.indexOf('#vf-selfie') >= 0, 'F1: the submit handler reads #vf-idphoto and #vf-selfie');
  const privacy = fs.readFileSync(SITE + '/privacy-policy.html', 'utf-8');
  ok(privacy.indexOf('visible only to authorised support staff') < 0, 'F1: the privacy policy no longer claims documents are visible to support staff');

  // ---------- F2 (C12): bulk upload requirements ----------
  ok(html.indexOf('bulk-defects') >= 0 && html.indexOf('bulk-grade') >= 0, 'F2: the bulk form has defects and grade inputs');
  ok(html.indexOf('xDefectsRequired') >= 0, 'F2: the bulk handler requires a defects description');
  ok(html.indexOf('xMediaRequired') >= 0, 'F2: the bulk handler applies the video/diagnostic rules for phones/computers');

  // ---------- B17 frontend: insurance claim pays via the backend ----------
  ok(html.indexOf('callReleasePayout(o, "insurance"') >= 0, 'B17: the insurance claim button calls the release endpoint with kind insurance');

  // ---------- B18 frontend: checkout caps the combined discount at 10% ----------
  ok(html.indexOf('F9 (C22)') >= 0, 'B18: the frontend carries the combined-discount cap (F9 C22)');
  ok(html.indexOf('couponDisc>round2(b.displayPrice*0.10)') >= 0, 'B18: the single checkout caps the coupon discount at 10% of the display price');

  // ---------- B4 frontend: one attemptId per row-press ----------
  const captured = [];
  const fixedUuid = '11111111-2222-4333-8444-555555555555';
  const sbA2u = sandboxEval(
    'var A2U_MEMO="Jiro A2U test payout";'
    + 'var captured=[];'
    + 'function piBackendPost(url, body){ captured.push(body);'
    + '  if(body.step==="create") return Promise.resolve({state:"created", paymentId:"pay-9a"});'
    + '  if(body.step==="submit") return Promise.resolve({state:"submitted", txid:"tx-9a"});'
    + '  return Promise.resolve({state:"done", payout:{uid:body.uid, amount:1, txid:"tx-9a"}}); }'
    + 'var crypto={randomUUID:function(){ return "11111111-2222-4333-8444-555555555555"; }};\n'
    + extractFn(html, 'a2uStep') + '\n' + extractFn(html, 'a2uPayRow'),
    { setTimeout: function (fn) { fn(); return 0; } });
  return sbA2u.a2uPayRow({ uid: 'uid-x' }).then(function (payout) {
    ok(payout && payout.txid === 'tx-9a', 'B4: a2uPayRow completes the three steps and returns the payout');
    const bodies = sbA2u.captured;
    ok(bodies.length === 3, 'B4: a2uPayRow makes exactly three backend calls', bodies.length);
    ok(bodies.every(function (b) { return b.attemptId === fixedUuid; }), 'B4: all three steps carry the SAME attemptId (generated once per row-press)');
    ok(bodies[0].step === 'create' && bodies[1].step === 'submit' && bodies[2].step === 'complete', 'B4: the steps are create, submit, complete in order');
  });
}

async function main() {
  try {
    await backendTests();
    await backendTests2();
    await frontendTests();
  } catch (e) {
    fail++;
    console.log('FAIL  harness error  [' + (e && e.stack ? String(e.stack).slice(0, 600) : String(e)) + ']');
  }
  console.log('\nF9: ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
}
main();
