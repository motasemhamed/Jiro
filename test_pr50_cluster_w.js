// Jiro — PR #50 cluster W honest-wording suite: local-only features say so.
// Owner decision (2026-12-03, option B): offers/bids, Q&A/chat, reports and
// insurance claims STAY local-only (D8-07/D8-08/D8-24). No server channel,
// no new table or endpoint, no behavior change — only the wording: every
// place these features showed a "sent" toast (or otherwise implied the
// message reached the other party / the server) now says the item was
// saved on this device.
//
// What PR #50 builds (index.html only):
//   - Reworded toast values, same key names, all 10 languages:
//     xOfferSent, xBidPlaced, xReportSent, yInsClaimSent.
//   - 3 new keys x 10 languages (en+ar authored, other 8 machine-
//     translated, for his review): xQuestionSaved, xAnswerSaved,
//     xMessageSaved — Q&A ask, Q&A answer and chat showed NO toast at
//     all, so a toast was ADDED (the question/message appearing in the
//     list is itself the false "sent" signal).
//   - Total keys 911/language (908 + 3).
//   - UNCHANGED on purpose (recorded, not missed): offer accept /
//     reject / counter toasts (xOfferAccepted/xOfferRejectedLbl/
//     xOfferCountered) describe a local status change the user just
//     performed, not a transmission; notify() inbox entries are local
//     records of the user's own action; button labels ("Send offer",
//     "Send report", "Send") are action labels, the toast after the tap
//     states the truth; xOfferHint describes the (real) escrow payment
//     that follows an accepted offer; xRateSent is server-backed
//     (api/ratings.js), not cluster W. Sync stays per-user only
//     (user_state keyed by user_uid — the same user's devices, never
//     the counterparty), so no api change was needed.
//   - Noted, not changed: xNotifOutbid fires into the NEW bidder's own
//     inbox when they outbid someone (pre-existing local quirk).
//
// Run from this scratch root:
//   TEST_DATABASE_URL=<redacted>
//     TEST_ALLOW_NON_NEON=1 node test_pr50_cluster_w.js
// No DB is needed (no migration, no api change); the DB env is accepted
// and ignored. The jsdom section needs jsdom
// (harness-deps/node_modules/jsdom or /tmp/harness/node_modules/jsdom);
// without it that section is skipped.
'use strict';
const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, 'jiro-site');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');
const ordersJs = fs.readFileSync(path.join(SITE, 'api', 'orders.js'), 'utf-8');
const listingsJs = fs.readFileSync(path.join(SITE, 'api', 'listings.js'), 'utf-8');

const BUYER50 = 'b50b0000-0000-4000-8000-000000000001';
const SELLER50 = 'b50b0000-0000-4000-8000-000000000002';
const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];

// Expected new wording for all 7 toast keys (en+ar authored, other 8
// machine-translated, for his review).
const NEW_VALUES = {
  xOfferSent: {
    en: 'Offer saved on this device.', ar: 'تم حفظ العرض على هذا الجهاز.',
    zh: '出价已保存在此设备上。', hi: 'ऑफ़र इस डिवाइस पर सहेजा गया।',
    es: 'Oferta guardada en este dispositivo.', fr: 'Offre enregistrée sur cet appareil.',
    bn: 'অফার এই ডিভাইসে সংরক্ষণ করা হয়েছে।', pt: 'Oferta guardada neste dispositivo.',
    ru: 'Предложение сохранено на этом устройстве.', ur: 'پیشکش اس ڈیوائس پر محفوظ کی گئی۔' },
  xBidPlaced: {
    en: 'Bid saved on this device.', ar: 'تم حفظ المزايدة على هذا الجهاز.',
    zh: '竞价已保存在此设备上。', hi: 'बोली इस डिवाइस पर सहेजी गई।',
    es: 'Puja guardada en este dispositivo.', fr: 'Enchère enregistrée sur cet appareil.',
    bn: 'বিড এই ডিভাইসে সংরক্ষণ করা হয়েছে।', pt: 'Licitação guardada neste dispositivo.',
    ru: 'Ставка сохранена на этом устройстве।', ur: 'بولی اس ڈیوائس پر محفوظ کی گئی۔' },
  xReportSent: {
    en: 'Report saved on this device.', ar: 'تم حفظ البلاغ على هذا الجهاز.',
    zh: '举报已保存在此设备上。', hi: 'रिपोर्ट इस डिवाइस पर सहेजी गई।',
    es: 'Denuncia guardada en este dispositivo.', fr: 'Signalement enregistré sur cet appareil.',
    bn: 'রিপোর্ট এই ডিভাইসে সংরক্ষণ করা হয়েছে।', pt: 'Denúncia guardada neste dispositivo.',
    ru: 'Жалоба сохранена на этом устройстве।', ur: 'رپورٹ اس ڈیوائس پر محفوظ کی گئی۔' },
  yInsClaimSent: {
    en: 'Insurance claim saved on this device.', ar: 'تم حفظ مطالبة التأمين على هذا الجهاز.',
    zh: '保险索赔已保存在此设备上。', hi: 'बीमा दावा इस डिवाइस पर सहेजा गया।',
    es: 'Reclamación de seguro guardada en este dispositivo.',
    fr: 'Réclamation d’assurance enregistrée sur cet appareil.',
    bn: 'বীমা দাবি এই ডিভাইসে সংরক্ষণ করা হয়েছে।',
    pt: 'Reclamação de seguro guardada neste dispositivo.',
    ru: 'Страховая претензия сохранена на этом устройстве।',
    ur: 'انشورنس کا دعویٰ اس ڈیوائس پر محفوظ کیا گیا۔' },
  xQuestionSaved: {
    en: 'Question saved on this device.', ar: 'تم حفظ السؤال على هذا الجهاز.',
    zh: '问题已保存在此设备上。', hi: 'प्रश्न इस डिवाइस पर सहेजा गया।',
    es: 'Pregunta guardada en este dispositivo.', fr: 'Question enregistrée sur cet appareil.',
    bn: 'প্রশ্ন এই ডিভাইসে সংরক্ষণ করা হয়েছে।', pt: 'Pergunta guardada neste dispositivo.',
    ru: 'Вопрос сохранён на этом устройстве।', ur: 'سوال اس ڈیوائس پر محفوظ کیا گیا۔' },
  xAnswerSaved: {
    en: 'Answer saved on this device.', ar: 'تم حفظ الإجابة على هذا الجهاز.',
    zh: '回答已保存在此设备上。', hi: 'उत्तर इस डिवाइस पर सहेजा गया।',
    es: 'Respuesta guardada en este dispositivo.', fr: 'Réponse enregistrée sur cet appareil.',
    bn: 'উত্তর এই ডিভাইসে সংরক্ষণ করা হয়েছে।', pt: 'Resposta guardada neste dispositivo.',
    ru: 'Ответ сохранён на этом устройстве।', ur: 'جواب اس ڈیوائس پر محفوظ کیا گیا۔' },
  xMessageSaved: {
    en: 'Message saved on this device.', ar: 'تم حفظ الرسالة على هذا الجهاز.',
    zh: '消息已保存在此设备上。', hi: 'संदेश इस डिवाइस पर सहेजा गया।',
    es: 'Mensaje guardado en este dispositivo.', fr: 'Message enregistré sur cet appareil.',
    bn: 'বার্তা এই ডিভাইসে সংরক্ষণ করা হয়েছে।', pt: 'Mensagem guardada neste dispositivo.',
    ru: 'Сообщение сохранено на этом устройстве।', ur: 'پیغام اس ڈیوائس پر محفوظ کیا گیا۔' },
};
// The old English wording that must be gone from the file entirely.
const OLD_EN = [
  'Offer sent to the seller.',
  'Bid placed — you are the highest bidder.',
  'Report sent — it is now in the admin review queue.',
  'Insurance claim submitted — it is reviewed with the carrier before any payout.',
];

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
  console.log('\nPR50: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}
function countOcc(hay, needle) { return hay.split(needle).length - 1; }

// ---------------------------------------------------------------------------
// Section A — source markers (no DB, no jsdom)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  section('A — source markers');

  await test('(a1) old English "sent" wording is gone from index.html', async () => {
    for (const s of OLD_EN) assert(html.indexOf(s) === -1, 'old wording absent: ' + s);
  });

  await test('(a2) new English wording is present for all 7 keys', async () => {
    for (const key of Object.keys(NEW_VALUES)) {
      assert(html.indexOf(key + ':"' + NEW_VALUES[key].en + '"') >= 0, key + ' has the new en value');
    }
  });

  await test('(a3) the 3 new keys exist 10x each (once per language)', async () => {
    for (const key of ['xQuestionSaved', 'xAnswerSaved', 'xMessageSaved']) {
      eq(countOcc(html, key + ':"'), 10, key + ' occurs once per language');
    }
  });

  await test('(a4) the 7 toasts are wired in their submit handlers', async () => {
    // Offer submit: stored locally, then the toast.
    assert(html.indexOf('offers.unshift({id:nextOfferId++') >= 0, 'offer submit still stores the offer locally');
    assert(html.indexOf('toast(t("xOfferSent"))') >= 0, 'offer submit toasts xOfferSent');
    // Bid submit: stored locally (signPrice stub is only a signature check), then the toast.
    assert(html.indexOf('l.auction.bids.push({buyerName:profile.name||profile.piUsername') >= 0, 'bid submit still stores the bid locally');
    assert(html.indexOf('toast(t("xBidPlaced"))') >= 0, 'bid submit toasts xBidPlaced');
    // Report submit: stored locally, then the toast.
    assert(html.indexOf('reports.unshift({id:nextReportId++') >= 0, 'report submit still stores the report locally');
    assert(html.indexOf('toast(t("xReportSent"))') >= 0, 'report submit toasts xReportSent');
    // Insurance claim submit: stored locally, then the toast.
    assert(html.indexOf('insClaims.unshift({id:nextInsClaimId++') >= 0, 'claim submit still stores the claim locally');
    assert(html.indexOf('toast(t("yInsClaimSent"))') >= 0, 'claim submit toasts yInsClaimSent');
    // Q&A ask: stored locally, then the NEW toast.
    assert(html.indexOf('qaByListing[l.id].push({q:q, asker:profile.name||profile.piUsername') >= 0, 'Q&A ask still stores the question locally');
    assert(html.indexOf('toast(t("xQuestionSaved"))') >= 0, 'Q&A ask toasts xQuestionSaved');
    // Q&A answer: stored locally, then the NEW toast.
    assert(html.indexOf('toast(t("xAnswerSaved"))') >= 0, 'Q&A answer toasts xAnswerSaved');
    // Chat submit: stored locally, then the NEW toast.
    assert(html.indexOf('messagesByListing[activeId].push({id:nextMsgId++') >= 0, 'chat submit still stores the message locally');
    assert(html.indexOf('toast(t("xMessageSaved"))') >= 0, 'chat submit toasts xMessageSaved');
  });

  await test('(a5) no server channel was added for cluster W', async () => {
    // No new endpoint/action for offers, reports, claims or chat.
    for (const a of ["action === 'offer'", 'action === "offer"', "action === 'report'", 'action === "report"', "action === 'claim'", 'action === "claim"', "action === 'chat'", 'action === "chat"', "action === 'message'", 'action === "message"']) {
      assert(ordersJs.indexOf(a) === -1 && listingsJs.indexOf(a) === -1, 'no ' + a + ' endpoint');
    }
    // Sync stays per-user only: the pull still filters by the caller's uid,
    // so offers/reports/claims/qa/messages sync across the SAME user's
    // devices and never reach the counterparty.
    assert(ordersJs.indexOf('WHERE user_uid = $1') >= 0, 'sync-pull still filters by user_uid');
    assert(ordersJs.indexOf('[String(me.uid), it.collection, it.key') >= 0, 'sync-push still writes under me.uid');
  });

  await test('(a6) deliberately unchanged copy is intact (not missed)', async () => {
    // Status toasts describe a local state change the user just performed.
    assert(html.indexOf('toast(t("xOfferAccepted"))') >= 0, 'accept status toast untouched');
    assert(html.indexOf('toast(t("xOfferRejectedLbl"))') >= 0, 'reject status toast untouched');
    assert(html.indexOf('toast(t("xOfferCountered"))') >= 0, 'counter status toast untouched');
    // Ratings are server-backed, not cluster W.
    assert(html.indexOf('toast(t("xRateSent"))') >= 0, 'rating toast untouched');
    // The offer hint describes the real escrow payment after acceptance.
    assert(html.indexOf('xOfferHint') >= 0, 'xOfferHint untouched');
  });
}

// ---------------------------------------------------------------------------
// Section C — frontend (jsdom): the real submit flows show the new wording
// ---------------------------------------------------------------------------
async function runFrontendSection() {
  section('C — frontend (jsdom)');
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(__dirname + '/harness-deps/node_modules/jsdom').JSDOM; }
    catch (e2) {
      try { JSDOM = require('/tmp/harness/node_modules/jsdom').JSDOM; }
      catch (e3) { console.log('SKIP  Frontend section: jsdom not found.'); skipped++; return; }
    }
  }
  const fetchLog = [];
  const fakeFetch = async (url, opts) => {
    fetchLog.push({ url: String(url), method: (opts && opts.method) || 'GET' });
    return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => ('{}') };
  };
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
    },
  });
  const w = dom.window;
  const document = w.document;
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 8; i++) await tick(15); };
  const q = (sel, root) => (root || document).querySelector(sel);
  const click = (el) => { el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true })); };
  const toastText = () => { const el = document.getElementById('toast'); return el ? el.textContent : ''; };
  w.lang = 'en';

  await test('(c1) window.STRINGS is 911 keys/language with all 7 new wordings exact', async () => {
    for (const lang of LANGS) {
      eq(Object.keys(w.STRINGS[lang] || {}).length, 911, 'key count in ' + lang);
      for (const key of Object.keys(NEW_VALUES)) {
        eq(w.STRINGS[lang][key], NEW_VALUES[key][lang], key + ' in ' + lang);
      }
    }
    await tick(10);
  });

  // ---- fixtures ------------------------------------------------------------
  function mkListing() {
    return {
      id: 501, title: 'PR50 Test Camera', category: 'electronics',
      pricePi: 100, displayPrice: 102, sellerName: 'Seller One', sellerUid: SELLER50,
      imageUrl: 'data:image/jpeg;base64,AAAA', videoUrl: 'data:video/mp4;base64,AAAA',
      photos: ['data:image/jpeg;base64,AAAA'],
      createdAt: Date.now(), description: 'test listing', condition: 'good',
      auction: { startPrice: 50, bids: [], endsAt: Date.now() + 3600000 },
    };
  }
  function claimOrder() {
    return {
      id: 601, listingId: 501, listingTitle: 'PR50 Test Camera', paymentId: 'pay-c8-601',
      createdAt: Date.now() - 86400000, displayPrice: 102, buyerFee: 2, shippingPi: 0.6,
      taxPi: 0, totalPi: 102.6, status: 'delivered', trackingStage: 3,
      serverOrderId: 'srv-c8-601', buyerName: 'Buyer One', buyerUid: BUYER50,
      sellerUid: SELLER50, method: 'shipping', sellerPrice: 100, sellerPayout: 98,
      deliveredAt: Date.now() - 86400000, releaseAt: Date.now() + 4 * 86400000,
      insurance: true,
    };
  }
  function asBuyer() {
    w.profile = { name: 'Buyer One', piUsername: 'buyer1', piUid: BUYER50, role: 'buyer' };
    w.piAuth = { uid: BUYER50, username: 'buyer1', sdk: true, savedAt: Date.now() };
    w.piAccessToken = 'token-buyer';
  }
  function asSeller() {
    w.profile = { name: 'Seller One', piUsername: 'seller1', piUid: SELLER50, role: 'seller' };
    w.piAuth = { uid: SELLER50, username: 'seller1', sdk: true, savedAt: Date.now() };
    w.piAccessToken = 'token-seller';
  }
  asBuyer();
  w.listings = [mkListing()];
  w.offers = []; w.reports = []; w.insClaims = [];
  w.qaByListing = {}; w.messagesByListing = {};
  // The bid flow signs the price server-side; stub it so the test is local.
  w.signPrice = async () => ({ sig: 'sig-test-50', uid: SELLER50 });
  await flush();
  fetchLog.length = 0; // boot-time fetches excluded from the (c9) check.

  await test('(c2) offer submit: stored locally (pending, 48h expiry) + saved-on-device toast', async () => {
    asBuyer();
    w.view = { name: 'product', id: 501 }; w.renderView(); await flush();
    assert(q('#offer-send'), 'offer send button renders for a buyer');
    q('#offer-amt').value = '80';
    click(q('#offer-send')); await flush();
    eq(w.offers.length, 1, 'one offer stored locally');
    eq(w.offers[0].status, 'pending', 'offer is pending');
    eq(w.offers[0].amount, 80, 'offer amount recorded');
    const _expMs = w.offers[0].expiresAt - w.offers[0].createdAt;
    assert(_expMs >= 48 * 3600000 && _expMs <= 48 * 3600000 + 2, 'offer keeps its 48h expiry (within 2ms clock tick)');
    eq(toastText(), NEW_VALUES.xOfferSent.en, 'toast says the offer was saved on this device');
  });

  await test('(c3) bid submit: stored locally + saved-on-device toast', async () => {
    asBuyer();
    w.view = { name: 'product', id: 501 }; w.renderView(); await flush();
    assert(q('#auc-bid-btn'), 'bid button renders while the auction is open');
    q('#auc-bid').value = '60';
    click(q('#auc-bid-btn')); await flush();
    const bids = w.listings[0].auction.bids;
    eq(bids.length, 1, 'one bid stored locally');
    eq(bids[0].amount, 60, 'bid amount recorded');
    eq(bids[0].bidSig, 'sig-test-50', 'bid keeps its price signature');
    eq(toastText(), NEW_VALUES.xBidPlaced.en, 'toast says the bid was saved on this device');
  });

  await test('(c4) Q&A ask: stored locally + saved-on-device toast', async () => {
    asBuyer();
    w.view = { name: 'product', id: 501 }; w.renderView(); await flush();
    q('#qa-q').value = 'Is it still available?';
    click(q('#qa-ask')); await flush();
    eq((w.qaByListing[501] || []).length, 1, 'one question stored locally');
    eq(w.qaByListing[501][0].q, 'Is it still available?', 'question text recorded');
    eq(toastText(), NEW_VALUES.xQuestionSaved.en, 'toast says the question was saved on this device');
  });

  await test('(c5) Q&A answer (as seller): stored locally + saved-on-device toast', async () => {
    asSeller();
    w.qaByListing = { 501: [{ q: 'Is it working?', asker: 'Buyer One', a: '', at: Date.now() }] };
    w.view = { name: 'product', id: 501 }; w.renderView(); await flush();
    assert(q("[data-qa-answer='0']"), 'answer box renders for the listing owner');
    q("[data-qa-answer='0']").value = 'Yes, fully working.';
    click(q("[data-qa-answer-btn='0']")); await flush();
    eq(w.qaByListing[501][0].a, 'Yes, fully working.', 'answer stored locally');
    eq(toastText(), NEW_VALUES.xAnswerSaved.en, 'toast says the answer was saved on this device');
    asBuyer();
  });

  await test('(c6) report submit: stored locally (open) + saved-on-device toast', async () => {
    asBuyer();
    w.view = { name: 'product', id: 501 }; w.renderView(); await flush();
    click(q('#rep-toggle')); await flush();
    assert(q('#rep-send'), 'report submit button renders after opening the form');
    click(q('#rep-send')); await flush();
    eq(w.reports.length, 1, 'one report stored locally');
    eq(w.reports[0].status, 'open', 'report is open');
    eq(w.reports[0].kind, 'listing', 'report targets the listing');
    eq(toastText(), NEW_VALUES.xReportSent.en, 'toast says the report was saved on this device');
  });

  await test('(c7) chat submit: stored locally + saved-on-device toast', async () => {
    asBuyer();
    w.view = { name: 'chat', listingId: 501 }; w.renderView(); await flush();
    assert(q('#chat-input'), 'chat input renders');
    q('#chat-input').value = 'Hello, is this available?';
    q('#chat-input').dispatchEvent(new w.Event('input', { bubbles: true }));
    click(q('#chat-send')); await flush();
    eq((w.messagesByListing[501] || []).length, 1, 'one message stored locally');
    eq(w.messagesByListing[501][0].text, 'Hello, is this available?', 'message text recorded');
    eq(w.messagesByListing[501][0].sender, 'buyer', 'message sender recorded');
    eq(toastText(), NEW_VALUES.xMessageSaved.en, 'toast says the message was saved on this device');
  });

  await test('(c8) insurance claim submit: stored locally (open) + saved-on-device toast', async () => {
    asBuyer();
    w.orders = [claimOrder()];
    w.view = { name: 'orders' }; w.renderView(); await flush();
    assert(q('[data-insclaim="601"]'), 'claim button renders on an insured delivered order');
    click(q('[data-insclaim="601"]')); await flush();
    assert(q('[data-insclaim-submit="601"]'), 'claim form opens');
    click(q('[data-insclaim-submit="601"]')); await flush();
    eq(w.insClaims.length, 1, 'one claim stored locally');
    eq(w.insClaims[0].status, 'open', 'claim is open');
    eq(w.insClaims[0].orderId, 601, 'claim linked to the order');
    eq(toastText(), NEW_VALUES.yInsClaimSent.en, 'toast says the claim was saved on this device');
  });

  await test('(c9) nothing leaves the device: no POST and no sync-push during any submit', async () => {
    const posts = fetchLog.filter((f) => f.method !== 'GET');
    eq(posts.length, 0, 'zero non-GET fetches during the eight submit flows');
    const syncs = fetchLog.filter((f) => f.url.indexOf('sync-push') >= 0 || f.url.indexOf('sync-pull') >= 0);
    eq(syncs.length, 0, 'zero sync calls during the eight submit flows');
    dom.window.close();
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
(async () => {
  await runSourceSection();
  await runFrontendSection();
  summary();
})();
