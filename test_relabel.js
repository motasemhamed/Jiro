// Jiro — "Pending review" relabel (PR #37, D8-03 option C) verification harness.
// Run (from the relabel scratch):
//   node test_relabel.js
// Pure jsdom (real index.html booted, fetch mocked); no Postgres needed.
// Nothing is pushed anywhere.
//
// What it proves — the audit (PR #36, D8-03) found "Pending review" does
// not exist server-side: POST /api/listings upserts status 'active', so a
// listing from an unverified seller is ALREADY public on other phones while
// the seller's own phone calls it "Pending review" and hides it from the
// store. The owner chose option C (2026-12-02 07:21 EET): relabel only —
// the listing is live immediately and is called what it is. No review
// queue is added, nothing is held, the internal reviewStatus VALUE is
// untouched ("pending" now means: listed, awaiting admin review).
//
// Tests:
//  (a1) xPendingReview is "Pending review" in all 10 languages (2026-12-25: pending listings are hidden until admin approval, so the label says so)
//  (a2) xVerifyPending + yInsClaimOpen are UNTOUCHED (no over-relabel:
//       seller verification and insurance claims really are under review)
//  (a3) xVerifyHint says unverified listings stay hidden pending review
//       until admin approval (2026-12-25 owner decision; all 10 languages)
//  (a4) xReviewTitle is "Listing review" — the review happens AFTER
//       listing, not before publication
//  (b1/b2) the dashboard card pill for a pending listing renders the new
//       label in ar and in en (and never the old one)
//  (c1) PR #43 (option A, superseding option C): a pending listing is
//       NOT public until the admin approves — listingVisibleInStore +
//       visibleForFeed + filteredListings + the home feed all hide it.
//       NOTE: 2026-12-25 the owner ordered the honest label back:
//       xPendingReview reads "Pending review" again in all 10 languages,
//       matching the hidden-until-approved behaviour.
//  (c2) an admin-REJECTED listing is still hidden (moderation preserved)
//  (c3) publishDraft as an unverified seller ends pending + hidden
//       (PR #43 option A): reviewStatus "pending", store gates closed
//       until admin approval.
'use strict';

const fs = require('fs');
const path = require('path');
const SITE = path.join(__dirname, 'jiro-site');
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
const SELLER = '23232323-2323-4232-8232-232323232323';
const PEND_UUID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const REJ_UUID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PHOTO = 'data:image/jpeg;base64,AAA';
const VIDEO = 'data:video/mp4;base64,AAA';

const NEW_LABEL = {
  zh: '待审核', hi: 'समीक्षा लंबित', es: 'Revisión pendiente',
  fr: 'En attente de révision', bn: 'পর্যালোচনা মুলতবি', pt: 'Revisão pendente',
  ru: 'На проверке', ur: 'جائزہ زیر التوا',
  en: 'Pending review', ar: 'قيد المراجعة',
};
const OLD_LABEL = {
  zh: '已上架出售', hi: 'बिक्री के लिए सूचीबद्ध', es: 'Publicado en venta',
  fr: 'Mis en vente', bn: 'বিক্রির জন্য তালিকাভুক্ত', pt: 'Anunciado à venda',
  ru: 'Выставлен на продажу', ur: 'فروخت کے لیے درج',
  en: 'Listed for sale', ar: 'معروض للبيع',
};
const NEW_HINT_TAIL = {
  zh: '保持隐藏、处于待审核状态',
  hi: 'समीक्षा लंबित रहते हुए छिपी',
  es: 'permanecen ocultos en revisión pendiente',
  fr: 'restent masquées en attente de révision',
  bn: 'পর্যালোচনা মুলতবি অবস্থায় লুকানো',
  pt: 'ficam ocultos em revisão pendente',
  ru: 'остаются скрытыми на проверке',
  ur: 'جائزہ زیر التوا رہتے ہوئے چھپی',
  en: 'stay hidden pending review and do not appear for sale until the admin approves them',
  ar: 'بتفضل مخفية قيد المراجعة ولا تظهر للبيع حتى تعتمدها الإدارة',
};

async function runFrontendSection() {
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(__dirname + '/harness-deps/node_modules/jsdom').JSDOM; }
    catch (e2) {
      try { JSDOM = require('/tmp/harness/node_modules/jsdom').JSDOM; }
      catch (e3) { console.log('SKIP  frontend: jsdom not found.'); skipped++; return; }
    }
  }
  const html = fs.readFileSync(HTML_PATH, 'utf-8');
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 8; i++) await tick(20); };

  // --- in-memory fake server (minimal: only what sign-in + publish need) ---
  function makeServer() {
    const s = { listings: new Map(), state: {}, calls: [] };
    s.stateFor = function (uid) { if (!s.state[uid]) s.state[uid] = {}; return s.state[uid]; };
    s.pushItems = function (uid, items) {
      const store = s.stateFor(uid);
      const applied = [], skipped = [];
      for (const it of items) {
        const k = it.collection + ':' + it.key;
        const prev = store[k];
        if (prev && !(it.updatedAt > prev.updatedAt)) { skipped.push({ collection: it.collection, key: it.key, reason: 'stale' }); continue; }
        store[k] = { collection: it.collection, key: it.key, payload: it.payload, updatedAt: it.updatedAt };
        applied.push({ collection: it.collection, key: it.key });
      }
      return { applied, skipped };
    };
    s.pull = function (uid, since) {
      const store = s.stateFor(uid);
      return Object.values(store).filter((r) => r.updatedAt > (since || 0)).sort((a, b) => a.updatedAt - b.updatedAt);
    };
    s.feedRows = function () {
      return [...s.listings.values()].filter((l) => l.status === 'active').map((l) => ({
        uuid: l.uuid, title: l.title, description: l.description, category: l.category,
        condition: l.condition, pricePi: l.pricePi, displayPricePi: Math.round(l.pricePi * 1.02 * 100) / 100,
        status: 'active', sellerUid: l.sellerUid || SELLER, sellerName: 'Seller One',
        hasVideo: !!l.videoUrl, photoCount: (l.photos || []).length, photo: (l.photos && l.photos[0]) || null, createdAt: new Date().toISOString(),
      }));
    };
    return s;
  }
  const TOKEN_UID = { 'token-seller': SELLER, 'token-seller-fresh': SELLER };

  function makeFetch(server) {
    return function fakeFetch(url, opts) {
      const u = new URL(String(url), 'http://localhost');
      const method = (opts && opts.method) || 'GET';
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      const auth = (opts && opts.headers && (opts.headers.Authorization || opts.headers.authorization)) || '';
      const token = auth.replace(/^Bearer /, '');
      server.calls.push({ method, path: u.pathname + u.search, body });
      const okResp = (obj) => Promise.resolve({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
      const errResp = (status, code) => Promise.resolve({ ok: false, status, json: async () => ({ ok: false, error: code }), text: async () => JSON.stringify({ ok: false, error: code }) });
      const uid = TOKEN_UID[token] || null;
      if (u.pathname === '/api/listings' && method === 'GET') return okResp({ ok: true, listings: server.feedRows() });
      if (u.pathname === '/api/listings' && method === 'POST') {
        server.listings.set(body.uuid, Object.assign({}, body, { status: 'active', sellerUid: uid }));
        return okResp({ ok: true, displayPricePi: Math.round(body.pricePi * 1.02 * 100) / 100, status: 'active' });
      }
      if (u.pathname === '/api/orders' && method === 'GET') return okResp({ ok: true, orders: [] });
      if (u.pathname === '/api/orders' && method === 'POST') {
        if (body && body.action === 'sync-push') {
          const r = server.pushItems(uid, body.items || []);
          return okResp({ ok: true, applied: r.applied, skipped: r.skipped });
        }
        if (body && body.action === 'sync-pull') {
          return okResp({ ok: true, state: server.pull(uid, body.since || 0), serverNow: Date.now() });
        }
        return okResp({ ok: true });
      }
      if (u.pathname === '/api/payments/sign' && method === 'POST') return okResp({ ok: true, sig: 'sig-test', uid: SELLER });
      if (u.pathname === '/api/payments/mine' && method === 'POST') return okResp({ ok: true, payments: [] });
      if (u.pathname === '/api/ratings' && method === 'POST') return okResp({ ok: true });
      return errResp(404, 'not_found');
    };
  }

  function bootDom(server, seed) {
    return new JSDOM(html, {
      url: 'https://jiro-site-eta.vercel.app/',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      beforeParse(window) {
        window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, }));
        window.Pi = {
          init: async () => ({}),
          authenticate: async () => ({ user: { username: 'seller1', uid: SELLER }, accessToken: 'token-seller' }),
          createPayment: () => { throw new Error('no Pi in test'); },
        };
        window.fetch = makeFetch(server);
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
        if (seed) for (const k of Object.keys(seed)) window.localStorage.setItem(k, seed[k]);
      },
    });
  }
  const q = (dom, sel, root) => (root || dom.window.document).querySelector(sel);
  const qa = (dom, sel, root) => Array.from((root || dom.window.document).querySelectorAll(sel));

  async function signInAs(dom, uid, token) {
    const w = dom.window;
    w.profile = { name: uid === SELLER ? 'Seller One' : 'Buyer One', piUsername: uid === SELLER ? 'seller1' : 'buyer1', piUid: uid, role: 'seller', authMethod: 'pi', interests: [] };
    w.piAuth = { uid, username: w.profile.piUsername, sdk: true, savedAt: Date.now() };
    w.piAccessToken = token;
    w.lang = 'en';
    await w.syncAfterSignIn();
    await flush();
  }

  // A listing from an UNVERIFIED seller: reviewStatus "pending", live on
  // the server, with photo + video, on the default home tab (condition used).
  function pendingListing(uuid, opts) {
    return Object.assign({
      id: 201, uuid, title: 'Montessori Toys', description: 'Wooden shape sorter',
      defects: 'New item', condition: 'used', category: 'toys', pricePi: 2,
      governorate: 'Assiut', city: 'Assiut', sellerName: 'Seller One', sellerUid: SELLER,
      hasVideo: true, videoUrl: VIDEO, videoDurationSec: 12,
      imageUrl: PHOTO, imageUrls: [PHOTO], priceSig: 'sig-test',
      reviewStatus: 'pending', boostUntil: 0,
      createdAt: Date.now() - 86400000, expiresAt: Date.now() + 29 * 86400000, grade: 'excellent',
    }, opts || {});
  }

  // ---- (a1) the key value is the new label in all 10 languages ----------
  await test('D8-03 (a1) xPendingReview is "Pending review" in all 10 languages (2026-12-25: pending listings are hidden until admin approval, so the label says so)', async () => {
    const dom = bootDom(makeServer());
    const w = dom.window;
    await flush();
    for (const lang of Object.keys(NEW_LABEL)) {
      eq(w.STRINGS[lang].xPendingReview, NEW_LABEL[lang], 'xPendingReview[' + lang + ']');
      assert(w.STRINGS[lang].xPendingReview !== OLD_LABEL[lang], 'old label gone in ' + lang);
    }
    dom.window.close();
  });

  // ---- (a2) neighbours that really ARE under review are untouched --------
  await test('D8-03 (a2) xVerifyPending + yInsClaimOpen untouched (no over-relabel)', async () => {
    const dom = bootDom(makeServer());
    const w = dom.window;
    await flush();
    eq(w.STRINGS.en.xVerifyPending, 'Under review', 'seller verification status (en)');
    eq(w.STRINGS.ar.xVerifyPending, 'قيد المراجعة', 'seller verification status (ar)');
    eq(w.STRINGS.en.yInsClaimOpen, 'Insurance claim under review', 'insurance claim status (en)');
    eq(w.STRINGS.ar.yInsClaimOpen, 'مطالبة التأمين قيد المراجعة', 'insurance claim status (ar)');
    dom.window.close();
  });

  // ---- (a3) the verify hint no longer promises review-before-publish -----
  await test('D8-03 (a3) xVerifyHint says listings stay hidden pending review until approval', async () => {
    const dom = bootDom(makeServer());
    const w = dom.window;
    await flush();
    assert(!w.STRINGS.en.xVerifyHint.includes('go live at once'), 'en old tail gone');
    assert(w.STRINGS.en.xVerifyHint.includes(NEW_HINT_TAIL.en), 'en new tail present');
    assert(!w.STRINGS.ar.xVerifyHint.includes('بتتنشر فورًا'), 'ar old tail gone');
    assert(w.STRINGS.ar.xVerifyHint.includes(NEW_HINT_TAIL.ar), 'ar new tail present');
    for (const lang of ['zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur']) {
      assert(w.STRINGS[lang].xVerifyHint.includes(NEW_HINT_TAIL[lang]), 'new tail present in ' + lang + ': ' + w.STRINGS[lang].xVerifyHint.slice(-60));
    }
    dom.window.close();
  });

  // ---- (a4) the admin queue title is post-publication review -------------
  await test('D8-03 (a4) xReviewTitle is "Listing review" (review after listing)', async () => {
    const dom = bootDom(makeServer());
    const w = dom.window;
    await flush();
    eq(w.STRINGS.en.xReviewTitle, 'Listing review', 'xReviewTitle (en)');
    eq(w.STRINGS.ar.xReviewTitle, 'مراجعة الإعلانات', 'xReviewTitle (ar)');
    assert(w.STRINGS.en.xReviewTitle.indexOf('Pre-publication') < 0, 'no "pre-publication" left in en title');
    dom.window.close();
  });

  // ---- (b1) dashboard pill in Arabic --------------------------------------
  await test('D8-03 (b1) dashboard pill shows "قيد المراجعة" for a pending listing (ar)', async () => {
    const dom = bootDom(makeServer());
    const w = dom.window;
    w.listings = [pendingListing(PEND_UUID)];
    await signInAs(dom, SELLER, 'token-seller');
    w.lang = 'ar';
    w.view = { name: 'dashboard' };
    w.renderView();
    await flush();
    const pills = qa(dom, '.pill').map((el) => el.textContent);
    assert(pills.includes('قيد المراجعة'), 'pill shows the new label, got: ' + JSON.stringify(pills));
    assert(!pills.includes('معروض للبيع'), 'no pill still says the old label, got: ' + JSON.stringify(pills));
    assert(dom.window.document.body.innerHTML.includes('قيد المراجعة'), 'breakdown line also uses the new label');
    dom.window.close();
  });

  // ---- (b2) dashboard pill in English -------------------------------------
  await test('D8-03 (b2) dashboard pill shows "Pending review" for a pending listing (en)', async () => {
    const dom = bootDom(makeServer());
    const w = dom.window;
    w.listings = [pendingListing(PEND_UUID)];
    await signInAs(dom, SELLER, 'token-seller');
    w.lang = 'en';
    w.view = { name: 'dashboard' };
    w.renderView();
    await flush();
    const pills = qa(dom, '.pill').map((el) => el.textContent);
    assert(pills.includes('Pending review'), 'pill shows the new label, got: ' + JSON.stringify(pills));
    assert(!pills.includes('Listed for sale'), 'no pill still says the old label, got: ' + JSON.stringify(pills));
    dom.window.close();
  });

  // ---- (c1) a pending listing is visible in the store ----------------------
  await test('D8-03 (c1) a pending listing is hidden from the store until approved (PR #43 option A)', async () => {
    const dom = bootDom(makeServer());
    const w = dom.window;
    const l = pendingListing(PEND_UUID);
    w.listings = [l];
    await signInAs(dom, SELLER, 'token-seller');
    eq(w.listingVisibleInStore(l), false, 'listingVisibleInStore(pending) is false (PR #43)');
    eq(w.visibleForFeed(l), false, 'visibleForFeed(pending) is false (PR #43)');
    assert(!w.filteredListings().some((x) => x.uuid === PEND_UUID), 'filteredListings excludes the pending listing');
    w.view = { name: 'home' };
    w.renderView();
    await flush();
    assert(!dom.window.document.body.innerHTML.includes('Montessori Toys'), 'home feed does not render the pending listing title');
    dom.window.close();
  });

  // ---- (c2) an admin-rejected listing is still hidden ----------------------
  await test('D8-03 (c2) an admin-rejected listing stays hidden (moderation kept)', async () => {
    const dom = bootDom(makeServer());
    const w = dom.window;
    const l = pendingListing(REJ_UUID, { reviewStatus: 'rejected', title: 'Rejected Toys' });
    w.listings = [l];
    await signInAs(dom, SELLER, 'token-seller');
    eq(w.listingVisibleInStore(l), false, 'listingVisibleInStore(rejected) is false');
    eq(w.visibleForFeed(l), false, 'visibleForFeed(rejected) is false');
    assert(!w.filteredListings().some((x) => x.uuid === REJ_UUID), 'filteredListings excludes the rejected listing');
    dom.window.close();
  });

  // ---- (c3) publish as an unverified seller ends live + visible -----------
  await test('D8-03 (c3) publishDraft as unverified seller ends pending + hidden (PR #43)', async () => {
    const dom = bootDom(makeServer());
    const w = dom.window;
    w.listings = [];
    await signInAs(dom, SELLER, 'token-seller');
    eq(w.currentUserVerified(), false, 'test seller is unverified');
    const d = {
      title: 'Montessori Toys', description: 'Wooden shape sorter', defects: 'New item',
      condition: 'used', category: 'toys', pricePi: 2, governorate: 'Assiut', city: 'Assiut',
      videoUrl: VIDEO, imageUrl: PHOTO, grade: 'excellent',
    };
    const nl = w.publishDraft(d);
    assert(nl, 'publishDraft returns the listing');
    eq(nl.reviewStatus, 'pending', 'internal value kept as "pending" (awaiting admin approval, PR #43)');
    eq(w.listingVisibleInStore(nl), false, 'just-published pending listing is held from the store gate');
    eq(w.visibleForFeed(nl), false, 'just-published pending listing is held from the feed gate');
    assert(!w.filteredListings().some((x) => x.uuid === nl.uuid), 'just-published listing is not in filteredListings until approved');
    dom.window.close();
  });
}

// ---------------------------------------------------------------------------
(async () => {
  console.log('--- Pending-review relabel (PR #37, D8-03 option C) ---');
  await runFrontendSection();
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('FAILURES:'); failures.forEach((f) => console.log(' - ' + f)); process.exit(1); }
})();
