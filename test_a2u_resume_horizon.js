'use strict';
// Regression 2026-12-18: a 5s local submit timeout abandoned a tx that
// still landed on-chain; the retry submitted the same Pi payment again
// and paid the seller twice. Resume must find the landed tx by its
// memo (= payment identifier) and complete without re-submitting.
const fs = require('fs');
const path = require('path');
let passed = 0, failed = 0;
function ok(cond, name) { if (cond) { passed++; } else { failed++; console.log('FAIL', name); } }

const lib = require('./api/payments/_lib.js');
ok(typeof lib.findSubmittedA2uTxid === 'function', 'findSubmittedA2uTxid exported');

const payment = {
  identifier: 'pay123', from_address: 'GAL5TEST', network: 'Pi Testnet',
  user_uid: 'ffa50fa0-0cff-4e81-8914-d1a2bb8dc6d8', amount: 8.82,
  memo: 'Jiro escrow release x', metadata: { kind: 'release', serverOrderId: 'so1' },
  created_at: '2026-12-18T21:23:04.222Z',
};
let submitCalls = 0, completeCalls = 0;
const pi = {
  getIncompleteServerPayments: async () => [payment],
  submitPayment: async () => { submitCalls++; return 'NEW_TX'; },
  completePayment: async (id, txid) => { completeCalls++; return { status: { transaction_verified: true, developer_completed: true }, txid }; },
};
const realFetch = global.fetch;
global.fetch = async (url) => {
  ok(String(url).indexOf('api.testnet.minepi.com/accounts/GAL5TEST/transactions') >= 0, 'horizon queried for app wallet');
  return { ok: true, json: async () => ({ _embedded: { records: [
    { memo: 'other', hash: 'OTHER', successful: true },
    { memo: 'pay123', hash: 'LANDED_TX', successful: true },
  ] } }) };
};

(async () => {
  const txid = await lib.findSubmittedA2uTxid(payment);
  ok(txid === 'LANDED_TX', 'landed tx found by memo');
  const resumed = await lib.resumeIncompletePayment(pi, { kind: 'release', serverOrderId: 'so1' });
  ok(submitCalls === 0, 'resume does NOT re-submit when tx already landed');
  ok(completeCalls === 1 && resumed.txid === 'LANDED_TX', 'resume completes with landed txid');
  global.fetch = realFetch;
  for (const f of ['_lib.js', '_release.js', 'release.js', 'a2u.js']) {
    const src = fs.readFileSync(path.join(__dirname, 'api/payments', f), 'utf8');
    ok(src.indexOf("5000, 'pi-submit'") < 0, f + ': no 5s submit timeout');
    ok(src.indexOf("30000, 'pi-submit'") >= 0, f + ': 30s submit timeout');
  }
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
