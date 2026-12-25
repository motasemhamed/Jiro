// Jiro — PR #51 D5 back-buttons suite: back returns to the previous screen.
// Owner decision (2026-12-03, option A): FIX the back buttons — every back
// button must return to the previous screen (proper navigation history),
// instead of always going home.
//
// What PR #51 builds (index.html only, +672 B, 911 keys — no new key):
//   - var navHistory=[] + sameView(a,b) + goBack() next to setView.
//   - setView(v, opts) pushes the current view onto navHistory on every
//     navigation (same view is not pushed twice; stack capped at 50),
//     unless opts.fromBack (the goBack() path pops instead of pushing).
//   - goBack() pops the previous view and shows it; with an empty history
//     it falls back to home (the old behavior, e.g. a deep link).
//   - #p-back (product), #chat-gone-back (chat, listing gone) and
//     #shop-back (seller shop) now call goBack().
//   - #chat-back is UNCHANGED on purpose: it already goes to this
//     listing's product page when there is an active listing, else home
//     (WAVE 5 AV, by design) — recorded, not missed.
//   - Sign-out clears navHistory (the next user starts with no history).
//   - Sidebar/menu navigation, logo click and all other flows are
//     unchanged: they are forward navigations and push history like any
//     other setView call. No server call, no migration, no api change,
//     no new serverless function.
//
// As-found evidence (all in jiro-site/index.html, base PR #50 tree):
//   - Only 4 back buttons exist in the whole app (t("back") x4):
//     #p-back (product view), #chat-gone-back, #chat-back (chat),
//     #shop-back (seller shop). Three of them called
//     setView({name:"home"}); #chat-back already went to the product.
//   - setView(v) kept no history at all (view=v, re-render); no
//     pushState/popstate/history.back anywhere in the file.
//   - view objects carry only name, id, listingId, seller, sellerUid
//     (verified from every setView call site + every view.* read).
//
// Run from this scratch root:
//   TEST_DATABASE_URL=<redacted>
//     TEST_ALLOW_NON_NEON=1 node test_pr51_back_buttons.js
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

const BUYER51 = 'b51b0000-0000-4000-8000-000000000001';
const SELLER51 = 'b51b0000-0000-4000-8000-000000000002';
const SELLER51B = 'b51b0000-0000-4000-8000-000000000003';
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
  console.log('\nPR51: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) console.log('failures:\n' + failures.map((f) => ' - ' + f).join('\n'));
}

// Section A — source markers (no DB, no jsdom)
// ---------------------------------------------------------------------------
section('A — source markers');
test('(a1) navHistory + sameView + goBack exist next to setView', () => {
  assert(html.includes('var navHistory=[];'), 'navHistory declared');
  assert(html.includes('function sameView(a,b){'), 'sameView defined');
  assert(html.includes('function goBack(){'), 'goBack defined');
  assert(html.includes('function setView(v, opts){'), 'setView takes opts');
  assert(html.includes('navHistory.push({name:view.name, id:view.id, listingId:view.listingId, seller:view.seller, sellerUid:view.sellerUid});'), 'push records the full view');
  assert(html.includes('if(navHistory.length>50) navHistory.shift();'), 'stack capped at 50');
  assert(html.includes('if(!opts || !opts.fromBack){'), 'fromBack skips the push');
  assert(html.includes('var prev=navHistory.pop();'), 'goBack pops');
  assert(html.includes('if(prev) setView(prev, {fromBack:true});'), 'goBack re-enters without pushing');
  assert(html.includes('else setView({name:"home"});'), 'goBack falls back to home');
});
test('(a2) the three home-going back buttons now call goBack()', () => {
  assert(html.includes('m.querySelector("#p-back").addEventListener("click", function(){ goBack(); });'), 'p-back calls goBack');
  assert(html.includes('m.querySelector("#chat-gone-back").addEventListener("click", function(){ chatState.listingId=null; goBack(); });'), 'chat-gone-back clears the listing then goBack');
  assert(html.includes('m.querySelector("#shop-back").addEventListener("click", function(){ goBack(); });'), 'shop-back calls goBack');
  eq((html.match(/setView\(\{name:"home"\}\)/g) || []).length, 11, 'no setView(home) was added or removed elsewhere (13 base - 3 rewired handlers + 1 goBack fallback = 11)');
});
test('(a3) #chat-back is UNCHANGED (already goes to the product by design)', () => {
  assert(html.includes('m.querySelector("#chat-back").addEventListener("click", function(){ if(activeId!=null && listingById(activeId)) setView({name:"product", id:activeId}); else setView({name:"home"}); });'), 'chat-back keeps product-or-home');
  assert(!html.includes('querySelector("#chat-back").addEventListener("click", function(){ goBack();'), 'chat-back was not rewired');
});
test('(a4) sign-out clears the history', () => {
  assert(html.includes('view={name:"home"}; navHistory=[];'), 'sign-out resets navHistory');
});
test('(a5) no api change, no new server call, no history API', () => {
  assert(!ordersJs.includes('navHistory') && !ordersJs.includes('goBack'), 'orders.js untouched by PR #51');
  assert(html.indexOf('pushState') === -1 && html.indexOf('popstate') === -1, 'no browser history API introduced');
  eq((html.match(/t\("back"\)/g) || []).length, 4, 'still exactly 4 back buttons in the app');
});

// Section C — frontend (jsdom): the real navigation flows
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
  w.scrollTo = () => {};
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 8; i++) await tick(15); };
  const q = (sel, root) => (root || document).querySelector(sel);
  const click = (el) => { el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true })); };
  w.lang = 'en';

  await test('(c1) window.STRINGS is 937 keys/language (PR #56 added 4 consent keys + 7 PR #57 health keys + 1 PR #59 demo key + 1 PR #60 welcome-back key + 1 PR #61 A2U key + 5 PR #64 verification keys + 7 later keys (2 PR #66 + 4 midpoint + 1 xNoReviews audit))', async () => {
    for (const lang of LANGS) eq(Object.keys(w.STRINGS[lang] || {}).length, 937, 'key count in ' + lang);
    await tick(10);
  });

  // ---- fixtures ------------------------------------------------------------
  function mkListing(id, sellerName, sellerUid) {
    return {
      id, title: 'PR51 Test Item ' + id, category: 'electronics',
      pricePi: 100, displayPrice: 102, sellerName, sellerUid,
      imageUrl: 'data:image/jpeg;base64,AAAA', videoUrl: 'data:video/mp4;base64,AAAA',
      photos: ['data:image/jpeg;base64,AAAA'],
      createdAt: Date.now(), description: 'test listing', condition: 'good',
    };
  }
  function asBuyer() {
    w.profile = { name: 'Buyer One', piUsername: 'buyer1', piUid: BUYER51, role: 'buyer', interests: ['electronics'] };
    w.piAuth = { uid: BUYER51, username: 'buyer1', sdk: true, savedAt: Date.now() };
    w.piAccessToken = 'token-buyer';
  }
  function asSeller() {
    w.profile = { name: 'Seller One', piUsername: 'seller1', piUid: SELLER51, role: 'seller', interests: ['electronics'] };
    w.piAuth = { uid: SELLER51, username: 'seller1', sdk: true, savedAt: Date.now() };
    w.piAccessToken = 'token-seller';
  }
  function asAdmin() {
    w.profile = { name: 'Admin One', piUsername: 'motasemhamed', piUid: BUYER51, role: 'admin', interests: ['electronics'] };
    w.piAuth = { uid: BUYER51, username: 'motasemhamed', sdk: true, savedAt: Date.now() };
    w.piAccessToken = 'token-admin';
  }
  asBuyer();
  w.listings = [mkListing(501, 'Seller One', SELLER51), mkListing(502, 'Seller Two', SELLER51B)];
  w.orders = []; w.disputes = [];
  w.offers = []; w.reports = []; w.insClaims = [];
  w.qaByListing = {}; w.messagesByListing = {};
  await flush();

  const nav = async (v) => { w.setView(v); await flush(); eq(w.view.name, v.name, 'landed on ' + v.name); };
  const resetNav = async () => { w.navHistory.length = 0; w.view = { name: 'home' }; w.renderView(); await flush(); };
  const backBtn = (id) => q('#' + id);

  await test('(c2) A -> B -> back lands on A (product back goes home from the feed)', async () => {
    await resetNav();
    eq(w.navHistory.length, 0, 'history starts empty');
    await nav({ name: 'product', id: 501 });
    eq(w.navHistory.length, 1, 'one entry pushed');
    eq(w.navHistory[0].name, 'home', 'pushed entry is home');
    assert(backBtn('p-back'), 'product back button renders');
    click(backBtn('p-back')); await flush();
    eq(w.view.name, 'home', 'back from product lands on home');
    eq(w.navHistory.length, 0, 'history popped empty');
  });

  await test('(c3) chain A -> B -> C -> back -> back lands on B then A', async () => {
    await resetNav();
    await nav({ name: 'orders' });
    await nav({ name: 'product', id: 502 });
    eq(w.navHistory.length, 2, 'two entries pushed');
    click(backBtn('p-back')); await flush();
    eq(w.view.name, 'orders', 'first back lands on orders');
    eq(w.navHistory.length, 1, 'one entry left');
    await nav({ name: 'product', id: 501 });
    click(backBtn('p-back')); await flush();
    eq(w.view.name, 'orders', 'back from the second product also lands on orders');
  });

  await test('(c4) product -> shop -> back lands on the product, then home', async () => {
    await nav({ name: 'home' });
    await nav({ name: 'product', id: 501 });
    await nav({ name: 'shop', seller: 'Seller One', sellerUid: SELLER51 });
    assert(backBtn('shop-back'), 'shop back button renders');
    click(backBtn('shop-back')); await flush();
    eq(w.view.name, 'product', 'back from shop lands on the product');
    eq(w.view.id, 501, 'back from shop lands on the SAME product');
    click(backBtn('p-back')); await flush();
    eq(w.view.name, 'home', 'then back lands on home');
  });

  await test('(c5) back with an empty history falls back to home (deep link)', async () => {
    w.navHistory.length = 0;
    w.view = { name: 'product', id: 501 }; w.renderView(); await flush();
    assert(backBtn('p-back'), 'product back button renders on a deep link');
    click(backBtn('p-back')); await flush();
    eq(w.view.name, 'home', 'empty history falls back to home');
  });

  await test('(c6) navigating to the same view twice pushes once only', async () => {
    await resetNav();
    await nav({ name: 'product', id: 501 });
    w.setView({ name: 'product', id: 501 }); await flush();
    eq(w.navHistory.length, 1, 'same view is not pushed twice');
    click(backBtn('p-back')); await flush();
    eq(w.view.name, 'home', 'back still lands on home');
  });

  await test('(c7) chat listing-gone back returns to the previous view', async () => {
    await nav({ name: 'home' });
    await nav({ name: 'product', id: 501 });
    await nav({ name: 'chat', listingId: 999 });
    assert(document.body.textContent.includes('no longer available'), 'gone screen shows');
    assert(backBtn('chat-gone-back'), 'gone back button renders');
    click(backBtn('chat-gone-back')); await flush();
    eq(w.view.name, 'product', 'gone back lands on the product');
    eq(w.view.id, 501, 'gone back lands on the SAME product');
    eq(w.chatState.listingId, null, 'gone back clears the listing selection');
  });

  await test('(c8) chat-back is unchanged: it goes to the listing product by design', async () => {
    await nav({ name: 'home' });
    await nav({ name: 'chat', listingId: 501 });
    assert(backBtn('chat-back'), 'chat back button renders');
    click(backBtn('chat-back')); await flush();
    eq(w.view.name, 'product', 'chat back goes to the listing product');
    eq(w.view.id, 501, 'chat back goes to the SAME listing product');
  });

  await test('(c9) forward navigation still works exactly as before (spot-check)', async () => {
    asBuyer();
    const views = [
      { name: 'home' }, { name: 'sell' }, { name: 'calc' }, { name: 'orders' },
      { name: 'cart' }, { name: 'track' }, { name: 'wishlist' }, { name: 'saved' },
      { name: 'compare' }, { name: 'history' }, { name: 'settings' }, { name: 'help' },
      { name: 'guide' }, { name: 'contact' }, { name: 'profile' }, { name: 'preferences' },
      { name: 'disputes' }, { name: 'chat', listingId: 501 },
    ];
    for (const v of views) {
      w.setView(v); await flush();
      eq(w.view.name, v.name, 'forward to ' + v.name);
      assert((document.getElementById('viewMain') || {}).innerHTML !== '', 'viewMain renders ' + v.name);
    }
    await nav({ name: 'notifs' });
    assert((document.getElementById('viewMain') || {}).innerHTML !== '', 'viewMain renders notifs');
    await nav({ name: 'shop', seller: 'Seller Two', sellerUid: SELLER51B });
    assert((document.getElementById('viewMain') || {}).innerHTML !== '', 'viewMain renders shop');
    asSeller();
    await nav({ name: 'dashboard' });
    assert((document.getElementById('viewMain') || {}).innerHTML !== '', 'viewMain renders dashboard');
    asAdmin();
    await nav({ name: 'admin' });
    assert((document.getElementById('viewMain') || {}).innerHTML !== '', 'viewMain renders admin');
    asBuyer();
  });

  await test('(c10) history is capped at 50 entries', async () => {
    w.navHistory.length = 0;
    await nav({ name: 'home' });
    for (let i = 0; i < 60; i++) {
      w.setView({ name: 'product', id: (i % 2 === 0) ? 501 : 502 }); await flush();
    }
    eq(w.navHistory.length, 50, 'stack capped at 50');
    eq(w.view.name, 'product', 'still on the last product');
  });

  await test('(c11) sign-out clears the history (run last)', async () => {
    await nav({ name: 'home' });
    await nav({ name: 'product', id: 501 });
    assert(w.navHistory.length >= 1, 'history has an entry before sign-out');
    try { w.signOut(); } catch (e) { /* saveState/Pi may throw in jsdom; the clear happens before it */ }
    await flush();
    eq(w.navHistory.length, 0, 'history cleared by sign-out');
    eq(w.view.name, 'home', 'sign-out lands on home');
  });

  dom.window.close();
}

(async () => {
  await runFrontendSection();
  summary();
  process.exit(failed ? 1 : 0);
})();
