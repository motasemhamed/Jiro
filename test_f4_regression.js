// F4 regression harness — replays the audit's exploit scenarios against
// the CURRENT files, in both modes: with a fake Vercel KV (Upstash REST)
// and, in phase 2, with KV env vars removed (in-memory fallback).
// Run: node test_f4_regression.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { execSync } = require('child_process');

const SITE = path.join(__dirname, 'jiro-site'); // PR #55: was a hardcoded deploy path (stale PR #33 tree)
const LIB_PATH = SITE + '/api/payments/_lib.js';
let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  [' + JSON.stringify(extra) + ']' : '')); }
}

// ---------- env (before requiring lib: KV_URL is read at load) ----------
process.env.PI_API_KEY = 'test-api-key';
process.env.PRICE_SIGN_SECRET = 'test-secret-32-chars-long-abcdef'; // PR #55: signing needs the secret (no PI_API_KEY fallback)
process.env.APP_WALLET_SEED = 'S-TEST-SEED-NOT-REAL';
process.env.APP_NETWORK = 'testnet'; // PR #73: APP_NETWORK is required (no default) — pin the suite to testnet
process.env.KV_REST_API_URL = 'https://fake-kv.upstash.io';
process.env.KV_REST_API_TOKEN = 'fake-token';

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

// ---------- fake Pi API ----------
const SELLER_UID = '11111111-2222-3333-4444-555555555555';
const BUYER_UID = '99999999-8888-7777-6666-555555555555';
const ATTACKER_UID = '22222222-3333-4444-5555-666666666666';
const OTHER_UID = '33333333-4444-5555-6666-777777777777';
const ADMIN_UID = '00000000-0000-0000-0000-000000000000';
process.env.ADMIN_PI_UIDS = ADMIN_UID; // PR #54: the admin gate is uid-based — allowlist the fixture admin uid (before the api files load)
const TOKEN_USER = {
  'tok-buyer': { uid: BUYER_UID, username: 'buyer1' },
  'tok-seller': { uid: SELLER_UID, username: 'seller1' },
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

// ---------- fake pi-backend (release.js requires it at call time) ----------
class FakePi {
  constructor(apiKey, seed) { this.apiKey = apiKey; this.seed = seed; }
  async createPayment({ amount, memo, metadata, uid }) {
    if (FakePi.failCreate) { const e = FakePi.failCreate; FakePi.failCreate = null; throw e; }
    const id = 'pay-a2u-' + (++FakePi.n);
    FakePi.created.push({ id, amount, memo, metadata, uid });
    return id;
  }
  async submitPayment(id) { return 'txid-' + id; }
  async completePayment(id, txid) { return { status: { transaction_verified: true, developer_completed: true } }; }
  async getPayment(id) { return { identifier: id, network: 'Pi Testnet', transaction: null, status: { developer_approved: true, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: false } }; }
  async getIncompleteServerPayments() { return FakePi.incompleteList || []; }
}
FakePi.created = []; FakePi.n = 0; FakePi.failCreate = null; FakePi.incompleteList = [];
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'pi-backend') return FakePi;
  return origLoad.apply(this, arguments);
};

const lib = require(LIB_PATH);
const API_KEY = 'test-api-key';
function fakeRes() {
  let code = null, body = null;
  return { status(s) { code = s; return this; }, json(b) { body = b; return this; }, setHeader() {}, end() {}, get code() { return code; }, get body() { return body; } };
}
function req(token, body) { return { method: 'POST', headers: { authorization: token ? 'Bearer ' + token : '', origin: 'https://jiro-site-eta.vercel.app' }, body }; }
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

async function backendTests() {
  // ---------- C2: sign ownership ----------
  const signH = handler('sign');
  let res = fakeRes();
  await signH(req('tok-seller', { kind: 'listing', listingId: 101, pricePi: 102 }), res);
  ok(res.code === 200 && res.body && res.body.sig, 'C2: first sign by the seller succeeds', { code: res.code, body: res.body });
  await lib.persistListingRecord('listing', 101);
  const rec101 = await lib.getListingRecord('listing', 101);
  ok(rec101 && rec101.uid === SELLER_UID && rec101.price === 102, 'C2: KV listing record stores owner + price', rec101);
  res = fakeRes();
  await signH(req('tok-attacker', { kind: 'listing', listingId: 101, pricePi: 1 }), res);
  ok(res.code === 403 && res.body && res.body.error === 'listing_owned_by_other', 'C2: second account signing the same listing -> 403', { code: res.code, body: res.body });
  res = fakeRes();
  await signH(req('tok-attacker', { kind: 'bid', listingId: 101, pricePi: 50 }), res);
  ok(res.code === 200, 'C2: bid sign by the bidder is still allowed (no ownership check)', { code: res.code });

  // ---------- verifyUserPayment: tolerance, bundle, coupon, seller ----------
  const order105 = validOrder(SELLER_UID, 101, 102);
  await lib.persistListingRecord('listing', 101);
  fakePiPayments['pay-v1'] = payDto('pay-v1', BUYER_UID, 102.6, { approved: true });
  let v = await lib.verifyUserPayment(API_KEY, { uid: BUYER_UID }, 'pay-v1', { requireApproved: true, order: order105 });
  ok(v.ok === true, 'verify: exact 102.6 passes', v);
  fakePiPayments['pay-v1'].amount = 102.59;
  v = await lib.verifyUserPayment(API_KEY, { uid: BUYER_UID }, 'pay-v1', { requireApproved: true, order: order105 });
  ok(v.ok === false && v.code === 'payment_amount_mismatch', 'M-tolerance: 0.01 underpay now FAILS (was allowed at 0.05)', v);
  fakePiPayments['pay-v1'].amount = 102.6;
  // seller mismatch: attacker-signed order for the seller's listing
  const atkOrder = validOrder(ATTACKER_UID, 101, 102);
  v = await lib.verifyUserPayment(API_KEY, { uid: BUYER_UID }, 'pay-v1', { requireApproved: true, order: atkOrder });
  ok(v.ok === false && v.code === 'payment_seller_mismatch', 'C2: attacker-signed order for another seller listing -> seller mismatch', v);
  // bundle by sellerUid, not sellerName
  const sigA = lib.signListingPrice(API_KEY, 'listing', 201, 102, SELLER_UID);
  const sigB = lib.signListingPrice(API_KEY, 'listing', 202, 102, OTHER_UID);
  const cartDiff = { items: [
    { id: 201, qty: 1, displayPrice: 102, priceSig: sigA, sellerUid: SELLER_UID, sellerName: 'Same Name' },
    { id: 202, qty: 1, displayPrice: 102, priceSig: sigB, sellerUid: OTHER_UID, sellerName: 'Same Name' },
  ], coupon: null };
  const tDiff = lib.expectedCartTotal(cartDiff.items, null, BUYER_UID, API_KEY);
  ok(tDiff && tDiff.bundleDisc === 0 && tDiff.grand === 204.6, 'M-bundle: same sellerName, different sellers -> NO bundle discount', tDiff);
  const cartSame = { items: [
    { id: 201, qty: 1, displayPrice: 102, priceSig: sigA, sellerUid: SELLER_UID, sellerName: 'Same Name' },
    { id: 201, qty: 1, displayPrice: 102, priceSig: sigA, sellerUid: SELLER_UID, sellerName: 'Same Name' },
  ], coupon: null };
  const tSame = lib.expectedCartTotal(cartSame.items, null, BUYER_UID, API_KEY);
  ok(tSame && tSame.bundleDisc === 10.2 && tSame.grand === 194.4, 'M-bundle: same sellerUid x2 -> 5% bundle applies', tSame);
  // coupon single-use per user
  const couponOrder = Object.assign({}, validOrder(SELLER_UID, 101, 102), { coupon: 'JIRO10' });
  fakePiPayments['pay-c1'] = payDto('pay-c1', BUYER_UID, 92.4, { approved: true });
  await lib.markCouponUsed('JIRO10', BUYER_UID, 'pay-old');
  v = await lib.verifyUserPayment(API_KEY, { uid: BUYER_UID }, 'pay-c1', { requireApproved: true, order: couponOrder });
  ok(v.ok === false && v.code === 'coupon_already_used', 'M-coupon: reused JIRO10 by the same user -> rejected', v);
  fakePiPayments['pay-c2'] = payDto('pay-c2', OTHER_UID, 92.4, { approved: true });
  v = await lib.verifyUserPayment(API_KEY, { uid: OTHER_UID }, 'pay-c2', { requireApproved: true, order: couponOrder });
  ok(v.ok === true, 'M-coupon: same code by a different user still works', v);
  // PR #55 (M-5): PRICE_SIGN_SECRET is the only key — no fallback to
  // PI_API_KEY. The old-style signature is forged directly with crypto
  // (lib.signListingPrice can no longer make one: it throws when unset).
  process.env.PRICE_SIGN_SECRET = 'test-secret-32-chars-long-abcdef';
  const sigNew = lib.signListingPrice(API_KEY, 'listing', 301, 102, SELLER_UID);
  ok(lib.verifyPriceSig(API_KEY, 'listing', 301, 102, SELLER_UID, sigNew) === true, 'M-key: signature with PRICE_SIGN_SECRET verifies', null);
  const sigOld = crypto.createHmac('sha256', API_KEY).update(lib.priceSigMessage('listing', 302, 102, SELLER_UID)).digest('hex'); // signed with PI_API_KEY (pre-PR #55)
  ok(lib.verifyPriceSig(API_KEY, 'listing', 302, 102, SELLER_UID, sigOld) === false, 'M-key: old PI_API_KEY signature NO LONGER verifies once PRICE_SIGN_SECRET is set (F9 B11)', null);
  delete process.env.PRICE_SIGN_SECRET;
  let threw55 = null;
  try { lib.signListingPrice(API_KEY, 'listing', 303, 102, SELLER_UID); } catch (e) { threw55 = e; }
  ok(threw55 && threw55.code === 'price_sign_secret_missing', 'M-key (PR #55): signing with no PRICE_SIGN_SECRET throws price_sign_secret_missing', threw55 && threw55.code);
  threw55 = null;
  try { lib.verifyPriceSig(API_KEY, 'listing', 302, 102, SELLER_UID, sigOld); } catch (e) { threw55 = e; }
  ok(threw55 && threw55.code === 'price_sign_secret_missing', 'M-key (PR #55): verifying with no PRICE_SIGN_SECRET throws price_sign_secret_missing', threw55 && threw55.code);
  process.env.PRICE_SIGN_SECRET = 'test-secret-32-chars-long-abcdef'; // restore the suite fixture

  // ---------- H6: cap enforced without the client flag ----------
  await lib.recordSellerSale('pay-cap-1', { listingId: 101, displayPrice: 193.8, sellerUid: SELLER_UID }); // 190 sold
  ok((await lib.sellerTotalSales(SELLER_UID)) === 190, 'H6: KV seller total is 190 after a 193.8 sale', await lib.sellerTotalSales(SELLER_UID));
  res = fakeRes();
  await signH(req('tok-seller', { kind: 'listing', listingId: 102, pricePi: 21 }), res); // list 20 -> 210 > 200
  ok(res.code === 422 && res.body && res.body.error === 'cap_exceeded', 'H6: cap enforced with NO unverified flag sent', { code: res.code, body: res.body });
  res = fakeRes();
  await signH(req('tok-seller', { kind: 'listing', listingId: 102, pricePi: 10.2 }), res); // list 10 -> exactly 200
  ok(res.code === 200, 'H6: exactly at the 200 cap still signs', { code: res.code, body: res.body });
  res = fakeRes();
  await signH(req('tok-admin', { kind: 'listing', listingId: 103, pricePi: 10000 }), res);
  ok(res.code === 200, 'H6: admin is exempt from the cap', { code: res.code, body: res.body });
}

async function releaseTests() {
  const relH = handler('release');
  // ---------- C1: drain suite on orig-1 (102.6, seller SELLER_UID) ----------
  fakePiPayments['orig-1'] = payDto('orig-1', BUYER_UID, 102.6, { approved: true, verified: true, completed: true, txid: 'tx-orig-1' });
  await seedOrderRecord('orig-1', BUYER_UID, { listingId: 101, displayPrice: 102, priceSig: 'x', sellerUid: SELLER_UID, shipping: 0.6, tax: 0 }, 102.6, 'srv-ord-1');
  FakePi.created.length = 0;
  let res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '1', serverOrderId: 'srv-ord-1', listingId: 101, amount: 98, memo: 'Jiro release: Phone', origPaymentId: 'orig-1', uid: ATTACKER_UID }), res);
  ok(res.code === 200 && res.body && res.body.ok && FakePi.created[0] && FakePi.created[0].uid === SELLER_UID && FakePi.created[0].amount === 98, 'C1: release pays the SERVER-recorded seller (body uid ignored)', { code: res.code, created: FakePi.created[0] });
  ok((await lib.ledgerTotal('orig-1')) === 98, 'C1: ledger is 98 after the release', await lib.ledgerTotal('orig-1'));
  const createdAfterT1 = FakePi.created.length;
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '1', serverOrderId: 'srv-ord-1', listingId: 101, amount: 98, memo: 'Jiro release: Phone', origPaymentId: 'orig-1' }), res);
  ok(res.code === 200 && res.body && res.body.replayed === true && FakePi.created.length === createdAfterT1, 'H4: same serverOrderId replays, no second payment', { code: res.code, body: res.body });
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '2', serverOrderId: 'srv-ord-1', listingId: 102, amount: 4.6, memo: 'Jiro release: Phone', origPaymentId: 'orig-1' }), res);
  // PR #74 (V8-P4): a release must equal the seller share exactly (98,
  // already paid) — the old "drain the remaining 4.6" second release
  // paid the seller the platform's commission + shipping. Splits go
  // through the atomic kind 'partial' now.
  ok(res.code === 422 && res.body && res.body.error === 'amount_must_be_exact', 'C1: second payout of the remaining 4.6 is refused (exact share only)', { code: res.code, body: res.body });
  ok((await lib.ledgerTotal('orig-1')) === 98, 'C1: ledger stays exactly 98 after the refused second payout', await lib.ledgerTotal('orig-1'));
  // PR #72 (V8-P1): the legacy partial_buyer kind is REMOVED — the drain
  // check below now uses kind 'refund' (same 422 refund_after_confirmation
  // assertion: the pot is empty and the order was confirmed).
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'refund', orderId: '3', serverOrderId: 'srv-ord-1', listingId: 101, amount: 4.6, memo: 'Jiro refund: Phone', origPaymentId: 'orig-1' }), res);
  // F10: the C2 gate refuses first (the order was confirmed by the
  // release above) — the ledger remains the backstop and would refuse
  // with payout_exceeds_remaining.
  // PR #74 (V8-P4): a short refund (4.6 of 102.6) is refused by the
  // exact-amount check before the C2 gate is even reached.
  ok(res.code === 422 && res.body && res.body.error === 'amount_must_be_exact', 'C1: a short refund after the release -> 422 amount_must_be_exact', { code: res.code, body: res.body });
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'refund', orderId: '4', serverOrderId: 'srv-ord-1', listingId: 101, amount: 102.6, memo: 'Jiro refund: Phone', origPaymentId: 'orig-1' }), res);
  ok(res.code === 422 && res.body && res.body.error === 'refund_after_confirmation', 'C1: full refund after a release -> 422 (drain closed)', { code: res.code, body: res.body });
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '5', serverOrderId: 'srv-ord-2', listingId: 101, amount: 98, memo: 'Jiro release: Phone', origPaymentId: 'orig-1' }), res);
  ok(res.code === 422 && res.body && res.body.error === 'server_order_mismatch', 'H4: unknown serverOrderId -> 422 server_order_mismatch', { code: res.code, body: res.body });
  res = fakeRes();
  await relH(req('tok-other', { kind: 'release', orderId: '6', serverOrderId: 'srv-ord-1', listingId: 101, amount: 98, memo: 'Jiro release: Phone', origPaymentId: 'orig-1' }), res);
  ok(res.code === 403 && res.body && res.body.error === 'not_authorised', 'C1: non-buyer non-admin cannot trigger a payout -> 403', { code: res.code, body: res.body });

  // ---------- no server record -> refused ----------
  fakePiPayments['orig-2'] = payDto('orig-2', BUYER_UID, 102.6, { approved: true, verified: true, completed: true, txid: 'tx-orig-2' });
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '7', listingId: 101, amount: 98, memo: 'Jiro release: Phone', origPaymentId: 'orig-2', uid: SELLER_UID }), res);
  ok(res.code === 422 && res.body && res.body.error === 'seller_not_on_record', 'C1: release with no server order/listing record -> 422', { code: res.code, body: res.body });

  // ---------- admin release + error detail gating ----------
  fakePiPayments['orig-3'] = payDto('orig-3', BUYER_UID, 102.6, { approved: true, verified: true, completed: true, txid: 'tx-orig-3' });
  await seedOrderRecord('orig-3', BUYER_UID, { listingId: 103, displayPrice: 102, priceSig: 'x', sellerUid: SELLER_UID, shipping: 0.6, tax: 0 }, 102.6, 'srv-ord-3');
  res = fakeRes();
  await relH(req('tok-admin', { kind: 'release', orderId: '8', serverOrderId: 'srv-ord-3', listingId: 103, amount: 98, memo: 'Jiro release: Phone', origPaymentId: 'orig-3' }), res);
  ok(res.code === 200, 'C1: admin release works', { code: res.code, body: res.body });
  fakePiPayments['orig-4'] = payDto('orig-4', BUYER_UID, 102.6, { approved: true, verified: true, completed: true, txid: 'tx-orig-4' });
  await seedOrderRecord('orig-4', BUYER_UID, { listingId: 104, displayPrice: 102, priceSig: 'x', sellerUid: SELLER_UID, shipping: 0.6, tax: 0 }, 102.6, 'srv-ord-4');
  FakePi.failCreate = { message: 'Request failed with status code 400', response: { data: { error: 'bad_thing', address: 'GABC123' } } };
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '9', serverOrderId: 'srv-ord-4', listingId: 104, amount: 98, memo: 'Jiro release: Phone', origPaymentId: 'orig-4' }), res);
  ok(res.code === 502 && res.body && res.body.error === 'payout_failed' && !('detail' in res.body), 'M-leak: buyer gets NO Pi error detail', { code: res.code, body: res.body });
  FakePi.failCreate = { message: 'Request failed with status code 400', response: { data: { error: 'bad_thing', address: 'GABC123' } } };
  res = fakeRes();
  await relH(req('tok-admin', { kind: 'release', orderId: '9', serverOrderId: 'srv-ord-4', listingId: 104, amount: 98, memo: 'Jiro release: Phone', origPaymentId: 'orig-4' }), res);
  ok(res.code === 502 && res.body && res.body.detail && res.body.detail.indexOf('GABC123') >= 0, 'M-leak: admin still gets the full Pi error detail', { code: res.code, body: res.body });
  ok((await lib.ledgerTotal('orig-4')) === 0, 'C1: failed create releases the ledger reservation', await lib.ledgerTotal('orig-4'));

  // ---------- H4: legacy keys — same client orderId, different listings ----------
  // PR #72 (V8-P1): the legacy partial_seller kind is REMOVED — both calls
  // are refused with 400 bad_payout_request and no payment is created.
  // (The old H4 key-collision coverage now lives in the atomic-partial
  // tests: one 'partial' call pays both legs under one idempotency key.)
  const beforeH4 = FakePi.created.length;
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'partial_seller', orderId: '5', listingId: 201, amount: 10, memo: 'Jiro partial_seller: A', origPaymentId: 'orig-5' }), res);
  ok(res.code === 400 && res.body && res.body.error === 'bad_payout_request', 'H4: legacy partial_seller unit 201 is refused (PR #72)', { code: res.code, body: res.body });
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'partial_seller', orderId: '5', listingId: 202, amount: 10, memo: 'Jiro partial_seller: B', origPaymentId: 'orig-5' }), res);
  ok(res.code === 400 && res.body && res.body.error === 'bad_payout_request', 'H4: legacy partial_seller unit 202 is refused (PR #72)', { code: res.code, body: res.body });
  ok(FakePi.created.length === beforeH4, 'H4: no Pi payment created for a refused legacy kind', FakePi.created.slice(beforeH4));

  // ---------- a2u: fail-closed without a DB (PR #72, V8-P2) ----------
  // The daily cap cannot be enforced without the payouts ledger, so the
  // admin payout is refused with 500 instead of paying uncapped. The
  // non-admin 403 is unchanged (auth precedes the cap check).
  const beforeA2u = FakePi.created.length;
  res = fakeRes();
  await relH(req('tok-admin', { kind: 'a2u', amount: 1, uid: ATTACKER_UID, memo: 'Jiro A2U test' }), res);
  ok(res.code === 500 && res.body && res.body.error === 'a2u_cap_check_failed', 'a2u: admin direct payout fails closed without a DB (PR #72)', { code: res.code, body: res.body });
  ok(FakePi.created.length === beforeA2u, 'a2u: no Pi payment created when the cap cannot be enforced', FakePi.created.slice(beforeA2u));
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'a2u', amount: 1, uid: ATTACKER_UID, memo: 'Jiro A2U test' }), res);
  ok(res.code === 403 && res.body && res.body.error === 'admin_only', 'a2u: non-admin -> 403 admin_only', { code: res.code, body: res.body });
}

const SELLER2_UID = '44444444-5555-4666-8777-888888888888';
async function flowTests() {
  // ---------- approve -> complete happy path + H7 + mine ----------
  // F9 (B9): a fresh seller (listing 203) — SELLER_UID already has 190 Pi
  // of sales from the H6 block, so the new approve/complete cap would
  // reject a further 100 Pi sale for them.
  const order105 = validOrder(SELLER2_UID, 203, 102);
  await lib.persistListingRecord('listing', 203);
  fakePiPayments['pay-new'] = payDto('pay-new', BUYER_UID, 102.6, {});
  const apprH = handler('approve'), compH = handler('complete'), mineH = handler('mine');
  let res = fakeRes();
  await apprH(req('tok-buyer', { paymentId: 'pay-new', order: order105 }), res);
  ok(res.code === 200 && res.body && res.body.ok, 'flow: approve succeeds', { code: res.code, body: res.body });
  const apprRec = await lib.getApprovedRecord('pay-new');
  ok(apprRec && apprRec.order && apprRec.amount === 102.6, 'C3: approve stores the verified record with the order', apprRec);
  res = fakeRes();
  await compH(req('tok-buyer', { paymentId: 'pay-new', txid: 'tx-new-1', order: order105 }), res);
  ok(res.code === 200 && res.body && res.body.serverOrderId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(res.body.serverOrderId), 'H4: complete returns a server-generated UUID order id', { code: res.code, body: res.body });
  const srvId = res.body.serverOrderId;
  const ordRec = await lib.getOrderRecord('pay-new');
  ok(ordRec && ordRec.serverOrderId === srvId && ordRec.sellerUid === SELLER2_UID, 'C1: order record stores seller + serverOrderId', ordRec);
  ok((await lib.sellerTotalSales(SELLER2_UID)) === 100, 'H6: fresh seller total is 100 from the completed sale', await lib.sellerTotalSales(SELLER2_UID));
  ok((await lib.sellerTotalSales(SELLER_UID)) === 190, 'H6: original seller total is still 190 (H6 seed only)', await lib.sellerTotalSales(SELLER_UID));
  res = fakeRes();
  await mineH(req('tok-buyer', {}), res);
  ok(res.code === 200 && res.body && Array.isArray(res.body.payments) && res.body.payments.some(p => p.identifier === 'pay-new' && p.serverOrderId === srvId), 'mine: completed payment listed with its serverOrderId', { code: res.code, body: res.body });

  // ---------- H7: replay leak ----------
  const doneView = lib.verifiedView(payDto('pay-done-1', BUYER_UID, 102.6, { approved: true, verified: true, completed: true, txid: 'tx-1' }));
  await lib.storeCompletedRecord('pay-done-1', doneView);
  res = fakeRes();
  await compH(req('tok-other', { paymentId: 'pay-done-1', txid: 'tx-1', order: {} }), res);
  ok(res.code === 403 && res.body && res.body.error === 'payment_not_mine', 'H7: replay by another user -> 403', { code: res.code, body: res.body });
  res = fakeRes();
  await compH(req('tok-buyer', { paymentId: 'pay-done-1', txid: 'tx-1', order: {} }), res);
  ok(res.code === 200 && res.body && res.body.replayed === true, 'H7: replay by the owner still works', { code: res.code, body: res.body });
  res = fakeRes();
  await compH(req('', { paymentId: 'pay-done-1', txid: 'tx-1', order: {} }), res);
  ok(res.code === 401, 'H7: replay with no token -> 401 (auth runs first)', { code: res.code, body: res.body });

  // ---------- C3: incomplete resume ----------
  const incH = handler('incomplete');
  fakePiPayments['pay-inc-1'] = payDto('pay-inc-1', BUYER_UID, 102.6, { approved: true, txid: 'tx-inc-1' });
  res = fakeRes();
  await incH(req('tok-buyer', { identifier: 'pay-inc-1', txid: 'tx-inc-1' }), res);
  ok(res.code === 422 && res.body && res.body.error === 'payment_not_verified_for_resume', 'C3: complete via incomplete with NO approved record -> 422', { code: res.code, body: res.body });
  await lib.storeApprovedRecord('pay-inc-1', { paymentId: 'pay-inc-1', amount: 102.6, order: order105, buyerUid: BUYER_UID, approvedAt: Date.now() });
  res = fakeRes();
  await incH(req('tok-buyer', { identifier: 'pay-inc-1', txid: 'tx-inc-1' }), res);
  ok(res.code === 200 && res.body && res.body.resumed === 'complete' && res.body.serverOrderId, 'C3: resume WITH the approved record completes + mints serverOrderId', { code: res.code, body: res.body });
  fakePiPayments['pay-inc-2'] = payDto('pay-inc-2', BUYER_UID, 50, { approved: true, txid: 'tx-inc-2' });
  await lib.storeApprovedRecord('pay-inc-2', { paymentId: 'pay-inc-2', amount: 102.6, order: order105, buyerUid: BUYER_UID, approvedAt: Date.now() });
  res = fakeRes();
  await incH(req('tok-buyer', { identifier: 'pay-inc-2', txid: 'tx-inc-2' }), res);
  ok(res.code === 422 && res.body && res.body.error === 'payment_amount_mismatch', 'C3: resume with a wrong Pi amount -> 422 (amount re-checked)', { code: res.code, body: res.body });
  fakePiPayments['pay-inc-3'] = payDto('pay-inc-3', BUYER_UID, 102.6, { approved: true, cancelled: true, txid: 'tx-inc-3' });
  res = fakeRes();
  await incH(req('tok-buyer', { identifier: 'pay-inc-3', txid: 'tx-inc-3' }), res);
  ok(res.code === 422 && res.body && res.body.error === 'payment_cancelled', 'C3: cancelled payment is never resumed', { code: res.code, body: res.body });
  fakePiPayments['pay-inc-4'] = payDto('pay-inc-4', BUYER_UID, 102.6, {});
  res = fakeRes();
  await incH(req('tok-buyer', { identifier: 'pay-inc-4', txid: null }), res);
  ok(res.code === 200 && res.body && res.body.resumed === 'approve', 'C3: no-txid resume only approves (no money moves)', { code: res.code, body: res.body });
  const inc4Rec = await lib.getApprovedRecord('pay-inc-4');
  ok(inc4Rec && inc4Rec.order === null, 'C3: incomplete-approve stores a record with NO order', inc4Rec);
  res = fakeRes();
  await incH(req('tok-buyer', { identifier: 'pay-inc-4', txid: 'tx-inc-4' }), res);
  ok(res.code === 422 && res.body && res.body.error === 'payment_not_verified_for_resume', 'C3: the two-call bypass (approve then complete via incomplete) is closed', { code: res.code, body: res.body });
}

function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('function not found: ' + name);
  let i = src.indexOf('{', start), depth = 0, j = i;
  for (; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) break; }
  }
  return src.slice(start, j + 1);
}

async function frontendTests() {
  const html = fs.readFileSync(SITE + '/index.html', 'utf-8');
  function round2(n) { return Math.round(n * 100) / 100; }
  function isValidPiUid(u) { return typeof u === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(u); }
  let listings = [{ id: 101, sellerUid: SELLER_UID, priceSellerUid: SELLER_UID }];
  function listingById(id) { return listings.find(l => l.id === id) || null; }
  let piAccessToken = 'tok-test';
  let piAuth = { uid: BUYER_UID };
  let backendCalls = [];
  let backendImpl = (url, body) => { backendCalls.push({ url, body }); return Promise.resolve({ ok: true, payout: { txid: 'tx-test-1', paymentId: 'pay-test-1' } }); };
  function piBackendPost(url, body) { return backendImpl(url, body); }
  let notified = [], rendered = 0, toasted = [];
  function notify(kind, msg, id) { notified.push({ kind, msg, id }); }
  function toast(m) { toasted.push(m); }
  function t(k) { return k; }
  function saveState() {}
  function logEvent() {}
  let profile = { name: 'buyer1', piUsername: 'buyer1' };
  function renderView() { rendered++; }
  let orders = [];
  let nextOrderId = 1;
  eval(extractFn(html, 'orderSellerUid'));
  eval(extractFn(html, 'callReleasePayout'));
  eval(extractFn(html, 'tryReleaseEscrow'));
  eval(extractFn(html, 'sellerPayoutOf'));
  eval(extractFn(html, 'recoverPaidOrders'));
  backendCalls = [];
  let r = await callReleasePayout({ id: 7, serverOrderId: 'srv-9', listingId: 101, paymentId: 'orig-1', listingTitle: 'Phone' }, 'release', 98, SELLER_UID);
  ok(r.ok && backendCalls[0].body.serverOrderId === 'srv-9' && backendCalls[0].body.listingId === 101 && backendCalls[0].body.orderId === '7', 'H4 FE: release body carries serverOrderId + listingId (+ orderId as reference)', backendCalls[0] && backendCalls[0].body);
  backendCalls = [];
  const o1 = { id: 8, serverOrderId: 'srv-9', listingId: 101, listingTitle: 'Phone', status: 'delivered', sellerPrice: 100, sellerPayout: 98, paymentId: 'orig-1', buyerName: 'buyer1' };
  const ok1 = await tryReleaseEscrow(o1);
  ok(ok1 === true && o1.status === 'released' && backendCalls[0].body.serverOrderId === 'srv-9', 'H4 FE: confirm flow sends the server order id', backendCalls[0] && backendCalls[0].body);
  backendImpl = (url, body) => {
    if (url === '/api/payments/mine') return Promise.resolve({ payments: [{ identifier: 'pay-mine-9', amount: 102.6, memo: 'Jiro order: Phone', txid: 'tx-m9', serverOrderId: 'srv-mine-9' }] });
    backendCalls.push({ url, body }); return Promise.resolve({ ok: true });
  };
  orders = []; nextOrderId = 50;
  const n = await recoverPaidOrders('buyer1');
  ok(n === 1 && orders[0] && orders[0].serverOrderId === 'srv-mine-9' && orders[0].paymentId === 'pay-mine-9', 'H4 FE: recovered order keeps its serverOrderId', orders[0]);
  ok(html.indexOf('serverOrderId:(data&&data.serverOrderId)||null') >= 0, 'H4 FE: piPay passes serverOrderId through', null);
  // F9 (C24): the cancel handler now calls callReleasePayout(o, "refund", ...)
  // and callReleasePayout itself puts the order's serverOrderId + listingId
  // into the release body — the ids are still carried, just built one level down.
  ok(html.indexOf('if(o.serverOrderId) body.serverOrderId=o.serverOrderId;') >= 0 && html.indexOf('if(o.listingId) body.listingId=o.listingId;') >= 0, 'H4 FE: cancel-refund call carries serverOrderId + listingId', null);
}

async function fallbackTests() {
  // Phase 2: no KV env vars — the in-memory fallback must enforce the same rules.
  delete process.env.KV_REST_API_URL;
  delete process.env.KV_REST_API_TOKEN;
  for (const p of [LIB_PATH, SITE + '/api/payments/release.js']) delete require.cache[require.resolve(p)];
  const freshLib = require(LIB_PATH);
  ok(freshLib.kvEnabled() === false, 'fallback: kvEnabled() is false without env vars', null);
  const relH = require(SITE + '/api/payments/release.js');
  fakePiPayments['orig-fb-1'] = payDto('orig-fb-1', BUYER_UID, 102.6, { approved: true, verified: true, completed: true, txid: 'tx-fb-1' });
  const rec = freshLib.orderRecordFrom('orig-fb-1', BUYER_UID, { listingId: 101, displayPrice: 102, priceSig: 'x', sellerUid: SELLER_UID, shipping: 0.6, tax: 0 }, 102.6);
  rec.status = 'completed'; rec.serverOrderId = 'srv-fb-1';
  await freshLib.storeOrderRecord('orig-fb-1', rec);
  FakePi.created.length = 0;
  let res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '1', serverOrderId: 'srv-fb-1', listingId: 101, amount: 98, memo: 'Jiro release: Phone', origPaymentId: 'orig-fb-1' }), res);
  ok(res.code === 200, 'fallback: release works without KV', { code: res.code, body: res.body });
  res = fakeRes();
  await relH(req('tok-buyer', { kind: 'release', orderId: '2', serverOrderId: 'srv-fb-1', listingId: 102, amount: 98, memo: 'Jiro release: Phone', origPaymentId: 'orig-fb-1' }), res);
  ok(res.code === 422 && res.body && res.body.error === 'payout_exceeds_remaining', 'fallback: drain refused without KV too (in-memory ledger)', { code: res.code, body: res.body });
}

function syntaxChecks() {
  for (const f of ['_lib.js', 'approve.js', 'complete.js', 'incomplete.js', 'mine.js', 'release.js', 'sign.js']) {
    try { execSync('node --check ' + SITE + '/api/payments/' + f, { stdio: 'pipe' }); ok(true, 'syntax: ' + f + ' node --check clean'); }
    catch (e) { ok(false, 'syntax: ' + f + ' node --check clean', String(e.message)); }
  }
  const html = fs.readFileSync(SITE + '/index.html', 'utf-8');
  const blocks = html.match(/<script>([\s\S]*?)<\/script>/g) || [];
  ok(blocks.length === 8, 'syntax: 8 inline script blocks found', blocks.length);
  blocks.forEach((b, i) => {
    const inner = b.replace(/^<script>/, '').replace(/<\/script>$/, '');
    fs.writeFileSync('/tmp/f4-check-' + i + '.js', inner);
    try { execSync('node --check /tmp/f4-check-' + i + '.js', { stdio: 'pipe' }); ok(true, 'syntax: inline block ' + i + ' clean'); }
    catch (e) { ok(false, 'syntax: inline block ' + i + ' clean', String(e.message)); }
  });
}

(async () => {
  await backendTests();
  await releaseTests();
  await flowTests();
  await frontendTests();
  await fallbackTests();
  syntaxChecks();
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
