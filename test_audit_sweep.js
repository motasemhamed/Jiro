// Jiro — Full audit sweep (PR #36) verification harness.
// Run (from the audit scratch):
//   node test_audit_sweep.js
// Pure jsdom (real index.html booted, fetch mocked); no Postgres needed
// except where a test says so. Nothing is pushed anywhere.
//
// One test per fix, named after the finding (e.g. 'D3-01 ...').
// Sections, in fix-wave order — append new tests under the right marker,
// never rename a test, never weaken an assertion:
//   WAVE 1 — client gates + publish truthfulness (B, N, O, P, AK, AL, AM, AN)
//   WAVE 2 — sync / silent failures (E, F, I, J, AP, AQ, AR, AS, AE)
//   WAVE 3 — server money safety + contract (A, C, D, K, L, S, T, X, Y, Z, AT, AA, AB)
//   WAVE 4 — i18n (Q, AY)
//   WAVE 5 — nav / roles / counts / UX (H, AH, AI, AJ, AU, AV, AW, AX, AC, AD, AF, AG)
//
// SITE resolves from this file's own directory so the patch-carried test
// always runs against the tree it ships in (unlike the older suites,
// whose SITE points at the deploy root).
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
const BUYER = '34343434-3434-4343-8343-343434343434';
const PHOTO = 'data:image/jpeg;base64,AAA';
const VIDEO = 'data:video/mp4;base64,AAA';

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

  // --- in-memory fake server (minimal: only what sign-in + flush need) ---
  // Fixers: add routes via server.extraRoutes = function (u, method, body, uid)
  // returning { status, obj } or null to fall through to the default 404.
  function makeServer() {
    const s = { listings: new Map(), state: {}, calls: [], extraRoutes: null };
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
  const TOKEN_UID = { 'token-seller': SELLER, 'token-seller-fresh': SELLER, 'token-buyer': BUYER };

  function makeFetch(server) {
    return function fakeFetch(url, opts) {
      const u = new URL(String(url), 'http://localhost');
      const method = (opts && opts.method) || 'GET';
      let body = null;
      try { body = opts && opts.body ? JSON.parse(opts.body) : null; } catch (_) { body = null; }
      const auth = (opts && opts.headers && (opts.headers.Authorization || opts.headers.authorization)) || '';
      const token = auth.replace(/^Bearer /, '');
      server.calls.push({ method, path: u.pathname + u.search, body });
      const okResp = (obj) => Promise.resolve({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
      const errResp = (status, code) => Promise.resolve({ ok: false, status, json: async () => ({ ok: false, error: code }), text: async () => JSON.stringify({ ok: false, error: code }) });
      const uid = TOKEN_UID[token] || null;
      // PR #47/#64: evidence uploads to Blob first (token + PUT).
      if (String(url).indexOf('data:') === 0) return Promise.resolve({ ok: true, status: 200, blob: async () => ({}), json: async () => ({}), text: async () => '' });
      if (method === 'PUT' && u.hostname.indexOf('.blob.vercel-storage.com') >= 0) return okResp({ url: String(url) + '/evidence.jpg' });
      if (method === 'POST' && body && (body.action === 'dispute-upload-token' || body.action === 'verification-upload-token')) {
        return okResp({ ok: true, token: 'vercel_blob_client_fake', uploadUrl: 'https://store123.private.blob.vercel-storage.com/upload', apiVersion: '13' });
      }
      if (server.extraRoutes) {
        const r = server.extraRoutes(u, method, body, uid);
        if (r) return r.status >= 400 ? errResp(r.status, r.obj.error || 'error') : okResp(r.obj);
      }
      if (u.pathname === '/api/listings' && method === 'GET') return okResp({ ok: true, listings: server.feedRows() });
      if (u.pathname === '/api/listings' && method === 'POST') {
        if (body && (body.action === 'review-approve' || body.action === 'review-reject')) return okResp({ ok: true });
        if (body && !body.videoUrl) return errResp(409, 'missing_listing_media');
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
  const listingJobs = (dom) => dom.window.__syncCenter.outbox().filter((j) => j.kind === 'listing');
  const setFiles = (dom, inp, files) => {
    Object.defineProperty(inp, 'files', { value: files, configurable: true });
    inp.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  };
  const videoFile = (dom, name) => new dom.window.File(['x'.repeat(100)], name || 'clip.mp4', { type: 'video/mp4' });
  const photoFile = (dom, name) => new dom.window.File(['y'.repeat(50)], name || 'photo.jpg', { type: 'image/jpeg' });

  async function signInAs(dom, uid, token) {
    const w = dom.window;
    w.profile = { name: uid === SELLER ? 'Seller One' : 'Buyer One', piUsername: uid === SELLER ? 'seller1' : 'buyer1', piUid: uid, role: 'seller', authMethod: 'pi', interests: [] };
    w.piAuth = { uid, username: w.profile.piUsername, sdk: true, savedAt: Date.now() };
    w.piAccessToken = token;
    w.lang = 'en';
    await w.syncAfterSignIn();
    await flush();
  }

  function baseListing(uuid, opts) {
    return Object.assign({
      id: 201, uuid, title: 'Test Item', description: 'A test listing with a full description',
      defects: 'No defects', condition: 'used', category: 'electronics', pricePi: 10,
      governorate: 'Cairo', city: 'Cairo', sellerName: 'Seller One', sellerUid: SELLER,
      hasVideo: true, videoUrl: VIDEO,
      imageUrl: PHOTO, imageUrls: [PHOTO],
      createdAt: Date.now() - 5 * 86400000, grade: 'good',
    }, opts || {});
  }

  // ---- harness smoke test: the DOM boots and the app object exists --------
  await test('harness boots (smoke)', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    assert(w.document, 'document exists');
    assert(typeof w.t === 'function', 't() exists');
    await flush();
    dom.window.close();
  });

  // ============================ WAVE 1 =====================================
  // Client gates + publish truthfulness (clusters B, N, O, P, AK, AL, AM, AN)
  // (fixers: append tests here, one per finding, named D#-## ...)

  // ---- WAVE 1 shared helpers ---------------------------------------------
  const UUID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const UUID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const UUID_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const UUID_D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  function toastSpy(dom) {
    const seen = [];
    const orig = dom.window.toast;
    dom.window.toast = function (m) { seen.push(String(m)); if (orig) return orig.call(dom.window, m); };
    return seen;
  }
  function typeText(dom, el, value) { el.value = value; el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); }
  function pickSelect(dom, el, value) { el.value = value; el.dispatchEvent(new dom.window.Event('change', { bubbles: true })); }
  function checkBox(dom, el, on) { el.checked = on; el.dispatchEvent(new dom.window.Event('change', { bubbles: true })); }
  async function goSell(dom) {
    const w = dom.window;
    w.clearSellDraft();
    w.setView({ name: 'sell' });
    await flush();
  }
  async function fillSellForm(dom, opts) {
    const o = opts || {};
    const w = dom.window;
    typeText(dom, q(dom, '#sell-title'), o.title || 'Wave Camera');
    typeText(dom, q(dom, '#sell-price'), String(o.price || '100'));
    typeText(dom, q(dom, '#sell-desc'), o.desc || 'A wave test listing');
    typeText(dom, q(dom, '#sell-defects'), o.defects || 'None');
    pickSelect(dom, q(dom, '#sell-cat'), o.category || 'electronics');
    const cond = q(dom, '#sell-cond'); if (cond && o.condition) pickSelect(dom, cond, o.condition);
    const grade = q(dom, '#x-grade'); if (grade) grade.value = o.grade || 'good';
    const gov = q(dom, '#sell-gov'); if (gov) gov.value = 'Cairo';
    typeText(dom, q(dom, '#sell-city'), 'Cairo');
    const vid = q(dom, '#sell-video'); if (vid) checkBox(dom, vid, true);
    setFiles(dom, q(dom, '#sell-photo'), [photoFile(dom, 'wave.jpg')]);
    await flush();
    w.__testVideoDuration = 12;
    setFiles(dom, q(dom, '#sell-video-file'), [videoFile(dom, 'clip.mp4')]);
    let done = false;
    for (let i = 0; i < 150 && !done; i++) { await tick(20); done = !!w.sellVideoData; }
    assert(done, 'sell video attached (fillSellForm)');
  }
  function submitSell(dom) {
    q(dom, '#sellForm').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  }
  function baseOrder(id, opts) {
    return Object.assign({
      id, serverOrderId: null, status: 'delivered', listingId: 201, listingTitle: 'Test Item',
      totalPi: 10.2, sellerPrice: 10, buyerUid: BUYER, sellerUid: SELLER,
      buyerName: 'Buyer One', sellerName: 'Seller One',
      createdAt: Date.now() - 86400000, deliveredAt: Date.now() - 3600000,
      releaseAt: Date.now() + 4 * 86400000, trackingStage: 3, method: 'shipping',
    }, opts || {});
  }
  async function goOrders(dom) { dom.window.setView({ name: 'orders' }); await flush(); }
  async function goDashboard(dom) { dom.window.view = { name: 'dashboard' }; dom.window.renderView(); await flush(); }
  async function openAdminProducts(dom) {
    const w = dom.window;
    w.profile.piUsername = 'motasemhamed';
    w.piAuth.username = 'motasemhamed';
    w.profile.role = 'admin'; /* the admin-guard wrapper redirects non-admin roles home */
    w.adminTab = 'products';
    w.setView({ name: 'admin' });
    await flush();
  }

  // ---- Cluster B (P0): publish truthfulness ------------------------------
  await test('D3-02 publish gate requires a real videoUrl, not a bare hasVideo flag', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    eq(w.listingPublishMediaOk({ imageUrl: PHOTO, hasVideo: true }), 'xVideoRequiredAll', 'hasVideo flag alone does not pass the gate');
    eq(w.listingPublishMediaOk({ imageUrl: PHOTO, hasVideo: true, videoUrl: VIDEO }), null, 'a real videoUrl passes the gate');
    eq(w.listingPublishMediaOk({ imageUrl: PHOTO, videoUrl: VIDEO }), null, 'videoUrl alone passes (the flag is display-only)');
    eq(w.queueListingSync(baseListing(UUID_A, { hasVideo: true, videoUrl: null })), null, 'a hasVideo-only listing is never enqueued');
    // Dashboard rescue: the hasVideo-only listing shows the No-video pill + add-video control.
    w.listings = [baseListing(UUID_A, { hasVideo: true, videoUrl: null })];
    await goDashboard(dom);
    assert(q(dom, 'input[data-dash-addvideo]'), 'the add-video rescue control renders for the hasVideo-only listing');
    assert(dom.window.document.body.textContent.indexOf(w.t('xNoVideo')) >= 0, 'the No-video pill is shown');
    dom.window.close();
  });

  await test('D7-03 no "published" claim without a live token — sign-in message + dashboard instead', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [];
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    w.piAccessToken = null; /* the token died after sign-in */
    await goSell(dom);
    await fillSellForm(dom);
    const before = w.listings.length;
    submitSell(dom);
    await flush();
    eq(w.listings.length, before + 1, 'the listing is saved locally');
    assert(toasts.indexOf(w.t('zPiSignInFirst')) >= 0, 'told to sign in with Pi first, got: ' + JSON.stringify(toasts));
    const done = q(dom, '#sell-done');
    assert(!done || done.style.display !== 'block', 'no "published" confirmation is shown');
    await tick(1100);
    eq(w.view.name, 'dashboard', 'taken to the dashboard where the listing is marked');
    dom.window.close();
  });

  await test('D8-02 a refused enqueue is reported as a sync failure, never as "published"', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [];
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    w.queueListingSync = function () { return null; }; /* the outbox refuses the job */
    await goSell(dom);
    await fillSellForm(dom);
    submitSell(dom);
    await flush();
    assert(toasts.indexOf(w.t('xSyncFailed')) >= 0, 'sync-failure message shown, got: ' + JSON.stringify(toasts));
    const done = q(dom, '#sell-done');
    assert(!done || done.style.display !== 'block', 'no "published" confirmation is shown');
    eq(w.listings.length, 1, 'the listing stays local (one copy, no duplicate on retry)');
    await tick(1100);
    eq(w.view.name, 'dashboard', 'taken to the dashboard');
    dom.window.close();
  });

  await test('D8-21 a listing published without a token is marked unsigned in the dashboard', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [];
    await signInAs(dom, SELLER, 'token-seller');
    w.piAccessToken = null; /* the token died after sign-in */
    await goSell(dom);
    await fillSellForm(dom);
    submitSell(dom);
    await flush();
    await tick(1100);
    eq(w.view.name, 'dashboard', 'on the dashboard');
    assert(dom.window.document.body.textContent.indexOf(w.t('zPriceNotVerified')) >= 0, 'the unsigned pill is shown on the new listing');
    dom.window.close();
  });

  await test('D7-09 seller side: an unsigned listing is badged in the dashboard, a signed one is not', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [
      baseListing(UUID_A, { id: 201, title: 'Unsigned Item', priceSig: null }),
      baseListing(UUID_B, { id: 202, title: 'Signed Item', priceSig: 'sig-x', priceSellerUid: SELLER }),
    ];
    await signInAs(dom, SELLER, 'token-seller');
    await goDashboard(dom);
    const cards = qa(dom, '.admrow');
    const unsigned = cards.filter((c) => c.textContent.indexOf('Unsigned Item') >= 0);
    const signed = cards.filter((c) => c.textContent.indexOf('Signed Item') >= 0);
    eq(unsigned.length, 1, 'unsigned card renders');
    eq(signed.length, 1, 'signed card renders');
    assert(unsigned[0].textContent.indexOf(w.t('zPriceNotVerified')) >= 0, 'unsigned card carries the not-signed badge');
    assert(signed[0].textContent.indexOf(w.t('zPriceNotVerified')) < 0, 'signed card carries no such badge');
    dom.window.close();
  });

  // ---- Cluster N (P1): listing-video rule on the other attach paths -------
  await test('D1-01 dashboard add-video accepts a 20 s clip (no duration limit, 3 MB cap)', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201, title: 'No Video Yet', hasVideo: false, videoUrl: null })];
    await signInAs(dom, SELLER, 'token-seller');
    const jobsBefore = listingJobs(dom).length;
    await goDashboard(dom);
    const inp = q(dom, 'input[data-dash-addvideo]');
    assert(inp, 'add-video input renders');
    w.__testVideoDuration = 20;
    setFiles(dom, inp, [videoFile(dom, 'long.mp4')]);
    let done = false;
    for (let i = 0; i < 150 && !done; i++) { await tick(20); done = !!(w.listings[0].videoUrl && w.listings[0].videoDurationSec === 20); }
    assert(done, 'the 20 s video attached (videoUrl + duration 20 recorded)');
    assert(w.listings[0].videoUrl.indexOf('data:video/mp4;base64,') === 0, 'videoUrl is a data URL');
    eq(listingJobs(dom).length, jobsBefore + 1, 'the re-sync job is queued');
    w.__testVideoDuration = 12;
    dom.window.close();
  });

  await test('D1-03 admin add-product video accepts a 20 s clip', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [];
    await signInAs(dom, SELLER, 'token-seller');
    await openAdminProducts(dom);
    const toggle = q(dom, '#adm-add-toggle');
    assert(toggle, 'the add-product toggle renders in the admin products tab');
    toggle.click();
    await flush();
    const inp = q(dom, '#add-vidfile');
    assert(inp, 'the admin video input renders');
    w.__testVideoDuration = 20;
    setFiles(dom, inp, [videoFile(dom, 'long.mp4')]);
    let done = false;
    for (let i = 0; i < 150 && !done; i++) { await tick(20); done = !!(w.adminVideoData && w.adminVideoDurationSec === 20); }
    assert(done, 'the 20 s admin video attached (adminVideoData + duration 20 recorded)');
    w.__testVideoDuration = 12;
    dom.window.close();
  });

  await test('D4-07 admin edit-product video accepts a 20 s clip too (shared form, same rule)', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201, title: 'Edit Me' })];
    await signInAs(dom, SELLER, 'token-seller');
    await openAdminProducts(dom);
    const editBtn = q(dom, '[data-prod-edit="201"]');
    assert(editBtn, 'the edit button renders');
    editBtn.click();
    await flush();
    const inp = q(dom, '#edit-vidfile');
    assert(inp, 'the admin edit video input renders');
    w.__testVideoDuration = 20;
    setFiles(dom, inp, [videoFile(dom, 'long.mp4')]);
    let done = false;
    for (let i = 0; i < 150 && !done; i++) { await tick(20); done = !!(w.adminVideoData && w.adminVideoDurationSec === 20); }
    assert(done, 'the 20 s edit video attached (adminVideoData + duration 20 recorded)');
    w.__testVideoDuration = 12;
    dom.window.close();
  });

  // ---- Cluster O (P1) / P (P2): date guards ------------------------------
  await test('D1-02 fmtDateTime never throws on a missing/invalid date; an offer without createdAt renders', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    eq(w.fmtDateTime(null), '', 'null date renders empty');
    eq(w.fmtDateTime(undefined), '', 'undefined date renders empty');
    eq(w.fmtDateTime('not-a-date'), '', 'garbage date renders empty');
    assert(w.fmtDateTime(Date.now()).length > 0, 'a real date still formats');
    const html = w.offerCardHTML({ id: 1, buyerName: 'Buyer One', amount: 5, status: 'pending' }, null, 'seller');
    assert(typeof html === 'string' && html.indexOf('Buyer One') >= 0, 'offer card renders without createdAt/expiresAt');
    assert(html.indexOf('NaN') < 0, 'no NaN leaks into the card');
    dom.window.close();
  });

  await test('D1-04 timeLeft renders "—" with no deadline, never "NaNm"', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    eq(w.timeLeft(undefined), '—', 'undefined deadline');
    eq(w.timeLeft(NaN), '—', 'NaN deadline');
    eq(w.timeLeft(null), '—', 'null deadline');
    assert(w.timeLeft(Date.now() + 3600000).indexOf('NaN') < 0, 'a real deadline still renders a countdown');
    const html = w.offerCardHTML({ id: 1, buyerName: 'Buyer One', amount: 5, status: 'pending' }, null, 'seller');
    assert(html.indexOf('NaNm') < 0 && html.indexOf('NaN') < 0, 'offer card with no expiry shows no NaN');
    dom.window.close();
  });

  // ---- Cluster AK: form gates --------------------------------------------
  await test('D4-02 prices above 10,000 π are refused client-side (server cap)', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    eq(w.listingPublishError(0, true, { grade: 'good' }), 'saveError', 'zero price is still invalid');
    eq(w.listingPublishError(10001, true, { grade: 'good' }), 'zPriceInvalid', '10,001 π is above the server cap');
    eq(w.listingPublishError(10000, true, { grade: 'good' }), null, 'exactly 10,000 π is allowed');
    eq(w.listingPublishError(201, false, { grade: 'good' }), 'xCapBlocked', 'the 200 π unverified cap is unchanged');
    dom.window.close();
  });

  await test('D4-04 re-list re-checks the gates and re-syncs; a video-less re-list is refused', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    const toasts = toastSpy(dom);
    const expiredNoVideo = baseListing(UUID_A, { id: 201, title: 'Expired No Video', hasVideo: true, videoUrl: null, expiresAt: Date.now() - 1000 });
    const expiredFull = baseListing(UUID_B, { id: 202, title: 'Expired Full', expiresAt: Date.now() - 1000 });
    const expBefore = expiredNoVideo.expiresAt;
    w.listings = [expiredNoVideo, expiredFull];
    await signInAs(dom, SELLER, 'token-seller');
    await goDashboard(dom);
    const btnNoVideo = q(dom, '[data-dash-relist="201"]');
    assert(btnNoVideo, 're-list button renders on the expired video-less listing');
    const jobsBefore = listingJobs(dom).length;
    btnNoVideo.click();
    await flush();
    assert(toasts.indexOf(w.t('xVideoRequiredAll')) >= 0, 'video-less re-list refused with the media message');
    eq(w.listings[0].expiresAt, expBefore, 'expiry not extended on refusal');
    eq(listingJobs(dom).length, jobsBefore, 'no sync job for the refused re-list');
    const btnFull = q(dom, '[data-dash-relist="202"]');
    assert(btnFull, 're-list button renders on the expired full listing');
    btnFull.click();
    await flush();
    assert(w.listings[1].expiresAt > Date.now(), 'expiry extended on re-list');
    eq(listingJobs(dom).length, jobsBefore + 1, 'the re-list is queued for sync');
    assert(toasts.some((m) => m.indexOf(w.t('xRelist')) >= 0), 're-list confirmed');
    dom.window.close();
  });

  await test('D4-05 draft publish runs the sell-form gates (description, defects, diagnostic)', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [];
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    const draft = { title: 'Draft Item', description: 'Full description', defects: 'None', condition: 'new', category: 'electronics', pricePi: 10, governorate: 'Cairo', city: 'Cairo', grade: 'good', imageUrl: PHOTO, videoUrl: VIDEO, hasDiagnostic: false };
    eq(w.publishDraft(Object.assign({}, draft, { description: '' })), null, 'a draft without a description is refused');
    eq(w.publishDraft(Object.assign({}, draft, { defects: '' })), null, 'a draft without defects is refused');
    eq(w.publishDraft(Object.assign({}, draft, { category: 'phones', condition: 'used', batteryHealth: 90, chargeCycles: 100 })), null, 'a phone draft without a diagnostic is refused');
    eq(w.listings.length, 0, 'nothing was published by the refused drafts');
    assert(toasts.indexOf(w.t('saveError')) >= 0, 'the refusal says required fields are missing');
    const ok = w.publishDraft(Object.assign({}, draft));
    assert(ok, 'a complete draft publishes');
    eq(w.listings.length, 1, 'one listing published');
    eq(listingJobs(dom).length, 1, 'the draft publish is queued for sync');
    dom.window.close();
  });

  await test('D4-10 dispute gate: closed inspection window shows a hint, not a failing form; length caps enforced', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    const closed = baseOrder(501, { releaseAt: Date.now() - 1000 });
    const open = baseOrder(502, { releaseAt: Date.now() + 4 * 86400000 });
    w.orders = [closed, open];
    w.disputes = [];
    await signInAs(dom, BUYER, 'token-buyer');
    const toasts = toastSpy(dom);
    await goOrders(dom);
    // (a) window closed: no open-dispute button, the window hint is shown.
    assert(!q(dom, '[data-toggledisp="501"]'), 'no dispute button once the window has closed');
    assert(dom.window.document.body.textContent.indexOf(w.t('zDisputeTooEarly')) >= 0, 'the closed-window hint is shown');
    assert(q(dom, '[data-toggledisp="502"]'), 'the open-window order still offers a dispute');
    // (b) submit-side window check: open the form, then let the window close.
    q(dom, '[data-toggledisp="502"]').click();
    await flush();
    assert(q(dom, '#d-reason-502'), 'the dispute form opens');
    const o = w.orders.filter((x) => x.id === 502)[0];
    o.releaseAt = Date.now() - 1000; /* the window closed while the form was open */
    typeText(dom, q(dom, '#d-reason-502'), 'Item arrived broken');
    q(dom, '[data-opendisp="502"]').click();
    await flush();
    assert(toasts.indexOf(w.t('zDisputeTooEarly')) >= 0, 'submit after the window closed is refused with the window message');
    eq(w.disputes.length, 0, 'no dispute was created');
    // (c) length caps: a 201-char reason is refused before any server call.
    o.releaseAt = Date.now() + 4 * 86400000; /* window open again */
    typeText(dom, q(dom, '#d-reason-502'), 'x'.repeat(201));
    const postsBefore = server.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders').length;
    q(dom, '[data-opendisp="502"]').click();
    await flush();
    assert(toasts.indexOf(w.t('saveError')) >= 0, 'an over-long reason is refused');
    eq(w.disputes.length, 0, 'no dispute was created by the over-long reason');
    eq(server.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders').length, postsBefore, 'no server call for the over-long reason');
    dom.window.close();
  });

  await test('D4-11 sell diagnostic is downscaled and gated at the server 3,000,000-char cap', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [];
    await signInAs(dom, SELLER, 'token-seller');
    await goSell(dom);
    // (a) a small screenshot attaches through the real downscale path.
    setFiles(dom, q(dom, '#sell-diag-file'), [photoFile(dom, 'diag.jpg', 50)]);
    let done = false;
    for (let i = 0; i < 100 && !done; i++) { await tick(20); done = !!w.sellDiagData; }
    assert(done, 'small diagnostic attached (sellDiagData set)');
    assert(w.sellDiagData.indexOf('data:image/jpeg;base64,') === 0, 'diagnostic is a data URL');
    // (b) a diagnostic that downscales to over 3,000,000 chars is refused.
    w.downscaleListingPhoto = function (f, cb) { cb('x'.repeat(3000001)); };
    w.sellDiagData = null;
    setFiles(dom, q(dom, '#sell-diag-file'), [photoFile(dom, 'big.jpg', 50)]);
    await flush();
    eq(w.sellDiagData, null, 'oversize diagnostic not stored');
    const err = q(dom, '#sell-error');
    assert(err && err.style.display === 'block' && err.textContent.indexOf(w.t('xPhotoTooBig')) >= 0, 'oversize diagnostic shows the too-big message, got: ' + (err ? err.textContent : 'no error el'));
    dom.window.close();
  });

  await test('D4-15 extension reason/proof (300) and ship carrier/tracking (200) are capped client-side', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    const shipOrder = baseOrder(501, { status: 'escrow_paid', serverOrderId: 'srv-ord-501', trackingStage: 0, releaseAt: null });
    const extOrder = baseOrder(502, { status: 'shipped', serverOrderId: 'srv-ord-502', trackingStage: 1, releaseAt: null });
    w.orders = [shipOrder, extOrder];
    w.disputes = [];
    w.extRequests = [];
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    await goOrders(dom);
    // (a) maxlength attributes.
    eq(q(dom, '#dp-carrier-501').getAttribute('maxlength'), '200', 'carrier input capped at 200');
    eq(q(dom, '#dp-tracking-501').getAttribute('maxlength'), '200', 'tracking input capped at 200');
    eq(q(dom, '#ext-reason-502').getAttribute('maxlength'), '300', 'extension reason capped at 300');
    // (b) ship with a 201-char carrier is refused before any server call.
    typeText(dom, q(dom, '#dp-carrier-501'), 'C'.repeat(201));
    typeText(dom, q(dom, '#dp-tracking-501'), 'TRK123');
    const shipBefore = server.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'ship').length;
    q(dom, '[data-ship="501"]').click();
    await flush();
    assert(toasts.indexOf(w.t('saveError')) >= 0, 'over-long carrier refused');
    eq(server.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'ship').length, shipBefore, 'no ship call for the over-long carrier');
    // (c) extension request with a 301-char reason is refused.
    typeText(dom, q(dom, '#ext-days-502'), '5');
    typeText(dom, q(dom, '#ext-reason-502'), 'R'.repeat(301));
    const extBefore = server.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'extension-request').length;
    q(dom, '[data-extsubmit="502"]').click();
    await flush();
    assert(toasts.indexOf(w.t('saveError')) >= 0, 'over-long extension reason refused');
    eq(server.calls.filter((c) => c.method === 'POST' && c.path === '/api/orders' && c.body && c.body.action === 'extension-request').length, extBefore, 'no extension call for the over-long reason');
    // (d) the rejected-extension proof input is capped at 300 too.
    w.extRequests = [{ id: 'ext-1', orderId: 'srv-ord-502', status: 'rejected', days: 5, reason: 'courier delay' }];
    await goOrders(dom);
    eq(q(dom, '#ext-proof-502').getAttribute('maxlength'), '300', 'escalation proof capped at 300');
    dom.window.close();
  });

  await test('D4-16 title/description/defects length caps: inputs capped, over-long submit refused, draft publish refused', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [];
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    await goSell(dom);
    eq(q(dom, '#sell-title').getAttribute('maxlength'), '200', 'title input capped at 200');
    eq(q(dom, '#sell-desc').getAttribute('maxlength'), '5000', 'description input capped at 5000');
    eq(q(dom, '#sell-defects').getAttribute('maxlength'), '5000', 'defects input capped at 5000');
    await fillSellForm(dom, { title: 'T'.repeat(201) });
    submitSell(dom);
    await flush();
    const err = q(dom, '#sell-error');
    assert(err && err.textContent.indexOf(w.t('saveError')) >= 0, 'over-long title refused in the sell form, got: ' + (err ? err.textContent : 'none'));
    eq(w.listings.length, 0, 'no listing published from the over-long title');
    const draft = { title: 'D'.repeat(201), description: 'ok', defects: 'ok', condition: 'new', category: 'electronics', pricePi: 10, governorate: 'Cairo', city: 'Cairo', grade: 'good', imageUrl: PHOTO, videoUrl: VIDEO };
    eq(w.publishDraft(draft), null, 'publishDraft refuses the over-long title');
    eq(w.listings.length, 0, 'no listing published from the over-long draft');
    // Admin form inputs carry the same caps.
    await openAdminProducts(dom);
    q(dom, '#adm-add-toggle').click();
    await flush();
    eq(q(dom, '#add-title').getAttribute('maxlength'), '200', 'admin title capped at 200');
    eq(q(dom, '#add-desc').getAttribute('maxlength'), '5000', 'admin description capped at 5000');
    eq(q(dom, '#add-defects').getAttribute('maxlength'), '5000', 'admin defects capped at 5000');
    dom.window.close();
  });

  await test('D4-23 admin add/edit run the price/cap/grade/battery checks; add uses the form grade', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201, title: 'Admin Item', pricePi: 90, grade: 'good', wasPricePi: 20000, discountPct: 10 })];
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    await openAdminProducts(dom);
    // (a) add with media attached but no grade is refused.
    q(dom, '#adm-add-toggle').click();
    await flush();
    assert(q(dom, '#add-title'), 'the admin add form opens');
    typeText(dom, q(dom, '#add-title'), 'New Admin Item');
    typeText(dom, q(dom, '#add-price'), '10');
    typeText(dom, q(dom, '#add-desc'), 'Admin added');
    typeText(dom, q(dom, '#add-defects'), 'None');
    typeText(dom, q(dom, '#add-city'), 'Cairo');
    w.adminImgData = PHOTO; w.adminVideoData = VIDEO; w.adminVideoDurationSec = 12;
    // grade left empty on purpose
    q(dom, '#adm-add-save').click();
    await flush();
    assert(toasts.indexOf(w.t('xGradeRequired')) >= 0, 'add without a grade is refused, got: ' + JSON.stringify(toasts));
    eq(w.listings.length, 1, 'no listing created by the refused add');
    // (b) add with a grade stores that grade.
    const grade = q(dom, '#add-grade'); grade.value = 'excellent'; grade.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    q(dom, '#adm-add-save').click();
    await flush();
    eq(w.listings.length, 2, 'the graded add creates the listing');
    eq(w.listings[1].grade, 'excellent', 'the form grade is stored, not a hardcoded "good"');
    // (c) edit to a price above 10,000 is refused.
    q(dom, '[data-prod-edit="201"]').click();
    await flush();
    assert(q(dom, '#edit-price'), 'the admin edit form opens');
    typeText(dom, q(dom, '#edit-title'), 'Admin Item'); /* the edit form is not pre-filled — title is required */
    typeText(dom, q(dom, '#edit-price'), '20000');
    w.adminImgData = PHOTO; /* the un-prefilled edit form needs its photo supplied */
    q(dom, '[data-prod-save="201"]').click();
    await flush();
    assert(toasts.indexOf(w.t('zPriceInvalid')) >= 0, 'edit above 10,000 refused, got: ' + JSON.stringify(toasts));
    eq(w.listings[0].pricePi, 90, 'price unchanged after the refused edit');
    // (d) edit stores the picked grade.
    const egrade = q(dom, '#edit-grade'); egrade.value = 'excellent'; egrade.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    typeText(dom, q(dom, '#edit-price'), '90');
    q(dom, '[data-prod-save="201"]').click();
    await flush();
    eq(w.listings[0].grade, 'excellent', 'the edited grade is stored');
    // (e) restoring a price above 10,000 is refused.
    q(dom, '[data-prod-restore="201"]').click();
    await flush();
    assert(toasts.indexOf(w.t('zPriceInvalid')) >= 0, 'restore above 10,000 refused');
    eq(w.listings[0].pricePi, 90, 'price unchanged after the refused restore');
    dom.window.close();
  });

  // ---- Cluster AL (P1): bulk publish truthfulness -------------------------
  await test('D4-06 bulk publish stays paused and says so honestly — no "✓ 0 published"', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [];
    await signInAs(dom, SELLER, 'token-seller');
    await goDashboard(dom);
    const bulkSec = q(dom, 'section[aria-label="' + w.t('yBulkTitle') + '"]');
    assert(bulkSec, 'the bulk section renders');
    assert(bulkSec.textContent.indexOf('paused') >= 0, 'the bulk hint states the pause');
    const pub = q(dom, '#bulk-publish');
    assert(pub, 'the bulk publish button renders');
    typeText(dom, q(dom, '#bulk-lines'), 'Bulk Item | 5 | electronics | new');
    q(dom, '#bulk-publish').click();
    await flush();
    const err = q(dom, '#bulk-err');
    assert(err && err.style.display === 'block' && err.textContent.indexOf(w.t('xVideoRequiredAll')) >= 0, 'tapping bulk publish explains the video pause, got: ' + (err ? err.textContent : 'no error el'));
    eq(w.listings.length, 0, 'no listing created by the paused bulk publish');
    eq(w.bulkLastResult, '', 'no "0 published" summary is recorded');
    const bulkSecAfter = q(dom, 'section[aria-label="' + w.t('yBulkTitle') + '"]');
    assert(bulkSecAfter && bulkSecAfter.textContent.indexOf('0 published') < 0, 'no false "0 published" text in the bulk section');
    dom.window.close();
  });

  // ---- Cluster AM (P1): rating for resolved_partial -----------------------
  await test('D4-09 rating form appears for resolved_partial orders (server allows rating them)', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/ratings' && method === 'GET') {
        return { status: 200, obj: { ok: true, canRate: true, reason: null, deadlineAt: new Date(Date.now() + 86400000).toISOString(), completedAt: new Date(Date.now() - 86400000).toISOString(), myRating: null } };
      }
      return null;
    };
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.orders = [baseOrder(501, { status: 'resolved_partial', serverOrderId: 'srv-ord-501' })];
    w.disputes = [];
    await signInAs(dom, BUYER, 'token-buyer');
    await goOrders(dom);
    assert(q(dom, '#ratebox-501'), 'the rating box renders for a resolved_partial order');
    let form = false;
    for (let i = 0; i < 50 && !form; i++) { await tick(20); form = !!q(dom, '#ratebox-501 [data-rate-star]'); }
    assert(form, 'the star form appears for a resolved_partial order');
    dom.window.close();
  });

  // ---- Cluster AN (P2): messages + rating/image-search failures -----------
  await test('D4-13 dispute photo counter reads "/ 6" (the real maximum)', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.orders = [baseOrder(501, {})];
    w.disputes = [];
    await signInAs(dom, BUYER, 'token-buyer');
    await goOrders(dom);
    q(dom, '[data-toggledisp="501"]').click();
    await flush();
    const pc = q(dom, '#disp-pcount-501');
    assert(pc, 'the photo counter renders');
    eq(pc.textContent.trim(), '0 / 6', 'counter shows 0 / 6');
    dom.window.close();
  });

  await test('D4-14 messages name the right requirement (video wording, diagnostic, partial bound)', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [];
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    // (a) the stale "15 seconds or less" wording is gone.
    eq(w.t('xVideoDuration'), 'The video is too long — attach a shorter clip.', 'xVideoDuration (en) no longer states 15 s');
    w.__testVideoDuration = 20;
    await new Promise((resolve) => { w.attachSellerVideoFile(videoFile(dom, 'long.mp4'), function () { resolve(); }, function () { resolve(); }, {}); });
    assert(toasts.indexOf(w.t('xVideoDuration')) >= 0, 'the 20 s rejection toasts the new wording');
    assert(toasts.every((m) => m.indexOf('15 seconds') < 0), 'no toast still says "15 seconds"');
    // (b) a missing diagnostic says "fill the required fields", not "photo + video".
    await goSell(dom);
    await fillSellForm(dom, { category: 'phones', condition: 'new' });
    submitSell(dom);
    await flush();
    const err = q(dom, '#sell-error');
    assert(err && err.textContent === w.t('saveError'), 'missing diagnostic shows the required-fields message, got: ' + (err ? err.textContent : 'none'));
    assert(err.textContent.indexOf(w.t('xMediaRequired')) < 0, 'the wrong photo+video message is not shown');
    // (c) the partial-refund bound is the seller's price.
    eq(w.t('xPartialInvalid'), "Enter a partial refund amount greater than 0 and at most the seller's price.", 'xPartialInvalid (en) states the seller-price bound');
    w.__testVideoDuration = 12;
    dom.window.close();
  });

  async function openRatingForm() {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    let state = { ok: true, canRate: true, reason: null, deadlineAt: new Date(Date.now() + 86400000).toISOString(), completedAt: new Date(Date.now() - 86400000).toISOString(), myRating: null };
    let postMode = 'ok';
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/ratings' && method === 'GET') return { status: 200, obj: state };
      if (u.pathname === '/api/ratings' && method === 'POST') {
        if (postMode === 'conflict') return { status: 409, obj: { error: 'already_rated' } };
        if (postMode === 'closed') return { status: 422, obj: { error: 'rating_window_closed' } };
        if (postMode === 'error') return { status: 500, obj: { error: 'boom' } };
        return { status: 200, obj: { ok: true } };
      }
      return null;
    };
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.orders = [baseOrder(501, { status: 'released', serverOrderId: 'srv-ord-501' })];
    w.disputes = [];
    await signInAs(dom, BUYER, 'token-buyer');
    const toasts = toastSpy(dom);
    await goOrders(dom);
    let form = false;
    for (let i = 0; i < 50 && !form; i++) { await tick(20); form = !!q(dom, '#ratebox-501 [data-rate-star]'); }
    assert(form, 'the rating form opens (openRatingForm setup)');
    return { dom, server, toasts, setState(s) { state = s; }, setPost(m) { postMode = m; } };
  }

  await test('D7-13 rating submit failure branches: 409 already-rated is silent, 422 window-closed says so, only a transient failure says "try again"', async () => {
    // 409: the rating IS recorded — no failure toast, no retry job, the re-read shows it.
    let ctx = await openRatingForm();
    let w = ctx.dom.window;
    ctx.setPost('conflict');
    ctx.setState({ ok: true, canRate: false, reason: 'already_rated', deadlineAt: new Date(Date.now() + 86400000).toISOString(), completedAt: new Date(Date.now() - 86400000).toISOString(), myRating: { stars: 5, comment: 'Great' } });
    q(ctx.dom, '#ratebox-501 [data-rate-star="5"]').click();
    q(ctx.dom, '#ratebox-501 [data-rate-submit]').click();
    await flush(); await flush();
    assert(!ctx.toasts.some((m) => m.indexOf(w.t('xRateFailed')) >= 0), '409: no "try again" toast, got: ' + JSON.stringify(ctx.toasts));
    eq(w.__syncCenter.outbox().filter((j) => j.kind === 'rating').length, 0, '409: no retry job queued');
    let shown = false;
    for (let i = 0; i < 50 && !shown; i++) { await tick(20); const b = q(ctx.dom, '#ratebox-501'); shown = !!b && b.textContent.indexOf(w.t('xYouRated')) >= 0; }
    assert(shown, '409: the re-read shows the submitted rating');
    ctx.dom.window.close();
    // 422: the window closed — say so, and never queue a retry.
    ctx = await openRatingForm();
    w = ctx.dom.window;
    ctx.setPost('closed');
    ctx.setState({ ok: true, canRate: false, reason: 'window_closed', deadlineAt: new Date(Date.now() + 86400000).toISOString(), completedAt: new Date(Date.now() - 86400000).toISOString(), myRating: null });
    q(ctx.dom, '#ratebox-501 [data-rate-star="5"]').click();
    q(ctx.dom, '#ratebox-501 [data-rate-submit]').click();
    await flush(); await flush();
    assert(ctx.toasts.some((m) => m.indexOf(w.t('xRateCloses')) >= 0), '422: the window-closed wording is shown, got: ' + JSON.stringify(ctx.toasts));
    assert(!ctx.toasts.some((m) => m.indexOf(w.t('xRateFailed')) >= 0), '422: no "try again" toast');
    eq(w.__syncCenter.outbox().filter((j) => j.kind === 'rating').length, 0, '422: no retry job queued');
    ctx.dom.window.close();
    // 500: a transient failure still says "try again" and queues the retry.
    ctx = await openRatingForm();
    w = ctx.dom.window;
    ctx.setPost('error');
    q(ctx.dom, '#ratebox-501 [data-rate-star="5"]').click();
    q(ctx.dom, '#ratebox-501 [data-rate-submit]').click();
    await flush(); await flush();
    assert(ctx.toasts.some((m) => m.indexOf(w.t('xRateFailed')) >= 0), '500: the "try again" toast is shown, got: ' + JSON.stringify(ctx.toasts));
    eq(w.__syncCenter.outbox().filter((j) => j.kind === 'rating').length, 1, '500: the retry job is queued');
    ctx.dom.window.close();
  });

  async function openHomeForImageSearch() {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    w.view = { name: 'home' }; w.renderView(); await flush();
    assert(q(dom, '#ss-img'), 'the image-search input renders on home');
    return { dom, server, toasts };
  }
  function imageStub(dom) {
    dom.window.Image = class {
      constructor() { this._s = ''; }
      set src(v) { this._s = v; const s = this; setTimeout(() => { if (s.onload) s.onload(); }, 0); }
      get src() { return this._s; }
    };
  }

  await test('D7-15 image-search failure is distinguished: unreadable photo, failed search, and a real no-match', async () => {
    // (a) decode failure: the image cannot be decoded → xPhotoUnreadable, no "no match" chip.
    let ctx = await openHomeForImageSearch();
    let w = ctx.dom.window;
    imageStub(ctx.dom);
    setFiles(ctx.dom, q(ctx.dom, '#ss-img'), [photoFile(ctx.dom, 'broken.jpg')]);
    await flush(); await flush();
    assert(ctx.toasts.some((m) => m.indexOf(w.t('xPhotoUnreadable')) >= 0), 'decode failure says the photo is unreadable, got: ' + JSON.stringify(ctx.toasts));
    eq(w.homeState.imgNoMatch, false, 'decode failure does not set the no-match flag');
    ctx.dom.window.close();
    // (b) file-read failure → xPhotoUnreadable, no "no match" chip.
    ctx = await openHomeForImageSearch();
    w = ctx.dom.window;
    w.FileReader = class {
      constructor() { this.result = null; }
      readAsDataURL() { const s = this; setTimeout(() => { if (s.onerror) s.onerror(new Error('read fail')); }, 0); }
    };
    setFiles(ctx.dom, q(ctx.dom, '#ss-img'), [photoFile(ctx.dom, 'unreadable.jpg')]);
    await flush(); await flush();
    assert(ctx.toasts.some((m) => m.indexOf(w.t('xPhotoUnreadable')) >= 0), 'file-read failure says the photo is unreadable, got: ' + JSON.stringify(ctx.toasts));
    eq(w.homeState.imgNoMatch, false, 'file-read failure does not set the no-match flag');
    ctx.dom.window.close();
    // (c) search failure (fingerprint pipeline rejects) → xSyncFailed, no "no match" chip.
    ctx = await openHomeForImageSearch();
    w = ctx.dom.window;
    imageStub(ctx.dom);
    w.imgFingerprint = function () { return { bits: '0'.repeat(256), r: 0, g: 0, b: 0 }; };
    w.listingFingerprint = function () { return Promise.reject(new Error('search failed')); };
    setFiles(ctx.dom, q(ctx.dom, '#ss-img'), [photoFile(ctx.dom, 'search.jpg')]);
    await flush(); await flush();
    assert(ctx.toasts.some((m) => m.indexOf(w.t('xSyncFailed')) >= 0), 'a failed search says the sync failed, got: ' + JSON.stringify(ctx.toasts));
    eq(w.homeState.imgNoMatch, false, 'a failed search does not set the no-match flag');
    ctx.dom.window.close();
    // (d) a completed search with zero close matches still says "no match" (preserved behaviour).
    ctx = await openHomeForImageSearch();
    w = ctx.dom.window;
    imageStub(ctx.dom);
    w.imgFingerprint = function () { return { bits: '0'.repeat(256), r: 0, g: 0, b: 0 }; };
    w.listingFingerprint = function () { return Promise.resolve({ bits: '1'.repeat(256), r: 255, g: 255, b: 255 }); };
    setFiles(ctx.dom, q(ctx.dom, '#ss-img'), [photoFile(ctx.dom, 'other.jpg')]);
    await flush(); await flush();
    assert(ctx.toasts.some((m) => m.indexOf(w.t('xImageNoMatch')) >= 0), 'a completed search with zero close matches still says no match, got: ' + JSON.stringify(ctx.toasts));
    eq(w.homeState.imgNoMatch, true, 'a real no-match sets the no-match flag');
    ctx.dom.window.close();
  });

  await test('D7-16 a rating box that cannot load shows a hint line instead of disappearing', async () => {
    // (a) fetch failure → the xRateFailed hint.
    let server = makeServer();
    let dom = bootDom(server);
    let w = dom.window;
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/ratings' && method === 'GET') return { status: 500, obj: { error: 'boom' } };
      return null;
    };
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.orders = [baseOrder(501, { status: 'released', serverOrderId: 'srv-ord-501' })];
    w.disputes = [];
    await signInAs(dom, BUYER, 'token-buyer');
    await goOrders(dom);
    let hint = '';
    for (let i = 0; i < 50 && !hint; i++) { await tick(20); const b = q(dom, '#ratebox-501'); hint = b ? b.textContent : ''; if (hint.indexOf(w.t('xRateFailed')) < 0) hint = ''; }
    assert(hint.indexOf(w.t('xRateFailed')) >= 0, 'fetch failure shows the could-not-load hint');
    dom.window.close();
    // (b) window closed → the window-closed hint with the deadline.
    server = makeServer();
    dom = bootDom(server);
    w = dom.window;
    const dl = new Date(Date.now() + 86400000).toISOString();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/ratings' && method === 'GET') return { status: 200, obj: { ok: true, canRate: false, reason: 'window_closed', deadlineAt: dl, completedAt: new Date(Date.now() - 86400000).toISOString(), myRating: null } };
      return null;
    };
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.orders = [baseOrder(501, { status: 'released', serverOrderId: 'srv-ord-501' })];
    w.disputes = [];
    await signInAs(dom, BUYER, 'token-buyer');
    await goOrders(dom);
    hint = '';
    for (let i = 0; i < 50 && !hint; i++) { await tick(20); const b = q(dom, '#ratebox-501'); hint = b ? b.textContent : ''; if (hint.indexOf(w.t('xRateCloses')) < 0) hint = ''; }
    assert(hint.indexOf(w.t('xRateCloses')) >= 0, 'window closed shows the rating-closes hint');
    dom.window.close();
  });

  // ============================ WAVE 2 =====================================
  // Sync / silent failures (clusters E, F, I, J, AP, AQ, AR, AS, AE)
  // (fixers: append tests here)

  // ---- Cluster E (P0/P1): dead-letter sync jobs ---------------------------
  await test('D3-05 a terminal 400 order job is dead at once — status failed, queue row with reason + Retry/Dismiss', async () => {
    const server = makeServer();
    let mode = 'fail';
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/orders' && method === 'POST' && body && body.action === 'ship') {
        if (mode === 'fail') return { status: 400, obj: { error: 'bad_order_id' } };
        return { status: 200, obj: { ok: true } };
      }
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    w.setView({ name: 'settings' }); await flush();
    const j1 = w.__syncCenter.enqueue({ kind: 'order', body: { action: 'ship', orderId: 'srv-1' } });
    const j2 = w.__syncCenter.enqueue({ kind: 'order', body: { action: 'ship', orderId: 'srv-2' } });
    assert(j1 && j2, 'jobs enqueued');
    const callsBefore = server.calls.filter((c) => c.body && c.body.action === 'ship').length;
    await w.__syncCenter.flush();
    await flush();
    const out = w.__syncCenter.outbox();
    const d1 = out.filter((j) => j.id === j1.id)[0];
    assert(d1 && d1.dead, 'terminal job stays in the outbox as dead');
    eq(d1.deadReason, 'bad_order_id', 'the dead reason is the server code');
    eq(d1.attempts, 0, 'a terminal job burns no retry attempts');
    eq(w.__syncCenter.status(), 'failed', 'status is failed');
    assert(toasts.indexOf(w.t('xSyncDead')) >= 0, 'the dead-letter toast is shown');
    // A second flush never retries a dead job.
    await w.__syncCenter.flush(); await flush();
    eq(server.calls.filter((c) => c.body && c.body.action === 'ship').length, callsBefore + 2, 'no retry of dead jobs on the next flush');
    // The queue list shows the reason with Retry / Dismiss.
    const row = q(dom, '[data-sync-retry]');
    assert(row, 'a Retry button renders for the dead job');
    assert(q(dom, '[data-sync-dismiss]'), 'a Dismiss button renders for the dead job');
    assert(dom.window.document.body.textContent.indexOf('bad_order_id') >= 0, 'the reason is visible in the queue list');
    // Retry re-enqueues; with the server healthy the job now succeeds.
    mode = 'ok';
    row.click();
    assert(!w.__syncCenter.outbox().filter((j) => j.id === j1.id)[0].dead, 'Retry clears the dead flag');
    await w.__syncCenter.flush(); await flush();
    eq(w.__syncCenter.outbox().filter((j) => j.id === j1.id).length, 0, 'the retried job succeeds and leaves the outbox');
    // Dismiss removes the other dead job.
    const dis = q(dom, '[data-sync-dismiss]');
    assert(dis, 'a Dismiss button still renders for the second dead job');
    dis.click();
    eq(w.__syncCenter.outbox().filter((j) => j.id === j2.id).length, 0, 'Dismiss removes the dead job');
    dom.window.close();
  });

  await test('D7-04 a job that fails 5 times with a transient 500 is declared dead and never retried again', async () => {
    const server = makeServer();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/orders' && method === 'POST' && body && body.action === 'ship') return { status: 500, obj: { error: 'boom' } };
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const j = w.__syncCenter.enqueue({ kind: 'order', body: { action: 'ship', orderId: 'srv-1' } });
    for (let n = 1; n <= 5; n++) {
      await w.__syncCenter.flush(); await flush();
      const cur = w.__syncCenter.outbox().filter((x) => x.id === j.id)[0];
      assert(cur, 'job still queued after attempt ' + n);
      if (n < 5) { assert(!cur.dead, 'not dead after ' + n + ' attempts'); cur.nextTryAt = 0; }
    }
    const dead = w.__syncCenter.outbox().filter((x) => x.id === j.id)[0];
    assert(dead && dead.dead, 'dead after 5 attempts');
    eq(dead.attempts, 5, '5 attempts recorded');
    eq(w.__syncCenter.status(), 'failed', 'status is failed');
    const calls = server.calls.filter((c) => c.body && c.body.action === 'ship').length;
    await w.__syncCenter.flush(); await flush();
    eq(server.calls.filter((c) => c.body && c.body.action === 'ship').length, calls, 'no 6th attempt');
    dom.window.close();
  });

  await test('D3-05 a listing-remove job that 404s is done, not dead and never retried', async () => {
    const server = makeServer();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/listings' && method === 'POST' && body && body.remove) return { status: 404, obj: { error: 'listing_not_found' } };
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const j = w.__syncCenter.enqueue({ kind: 'listing', collection: 'listings', key: UUID_A, uuid: UUID_A, op: 'remove' });
    await w.__syncCenter.flush(); await flush();
    eq(w.__syncCenter.outbox().filter((x) => x.id === j.id).length, 0, 'the 404 remove job leaves the outbox');
    eq(w.__syncCenter.status(), 'synced', 'status is synced, not failed');
    dom.window.close();
  });

  await test('D3-05 a rating job rejected 409 already_rated is dead, not retried forever', async () => {
    const server = makeServer();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/ratings' && method === 'POST') return { status: 409, obj: { error: 'already_rated' } };
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const j = w.__syncCenter.enqueue({ kind: 'rating', body: { orderId: 'srv-1', stars: 5 } });
    await w.__syncCenter.flush(); await flush();
    const dead = w.__syncCenter.outbox().filter((x) => x.id === j.id)[0];
    assert(dead && dead.dead, 'the 409 rating job is dead');
    eq(dead.deadReason, 'already_rated', 'the dead reason names the code');
    eq(w.__syncCenter.status(), 'failed', 'status is failed');
    dom.window.close();
  });

  await test('D3-05 a 429 rate-limit backs off without counting towards the dead limit', async () => {
    const server = makeServer();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/orders' && method === 'POST' && body && body.action === 'ship') return { status: 429, obj: { error: 'rate_limited' } };
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const j = w.__syncCenter.enqueue({ kind: 'order', body: { action: 'ship', orderId: 'srv-1' } });
    for (let n = 0; n < 3; n++) {
      await w.__syncCenter.flush(); await flush();
      const cur = w.__syncCenter.outbox().filter((x) => x.id === j.id)[0];
      assert(cur && !cur.dead, 'still queued, never dead, after 429 #' + (n + 1));
      eq(cur.attempts, 0, 'a 429 burns no attempt');
      cur.nextTryAt = 0;
    }
    eq(server.calls.filter((c) => c.body && c.body.action === 'ship').length, 3, 'each flush retried the 429 once');
    dom.window.close();
  });

  await test('D3-05 a listing publish rejected 409 missing_listing_media is dead at once', async () => {
    const server = makeServer();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/listings' && method === 'POST' && body && !body.remove) return { status: 409, obj: { error: 'missing_listing_media' } };
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    await signInAs(dom, SELLER, 'token-seller');
    const j = w.queueListingSync(w.listings[0]);
    assert(j, 'the publish job is queued');
    await w.__syncCenter.flush(); await flush();
    const dead = w.__syncCenter.outbox().filter((x) => x.id === j.id)[0];
    assert(dead && dead.dead, 'the 409 publish job is dead');
    eq(dead.deadReason, 'missing_listing_media', 'the dead reason names the code');
    dom.window.close();
  });

  // ---- Cluster F (P1): piBackendGet keeps the status ----------------------
  await test('D3-06 piBackendGet keeps the HTTP status and error body like piBackendPost', async () => {
    const server = makeServer();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/listings' && method === 'GET') return { status: 401, obj: { error: 'invalid_access_token' } };
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    let caught = null;
    try { await w.piBackendGet('/api/listings'); } catch (e) { caught = e; }
    assert(caught, 'piBackendGet rejects on a 401');
    eq(caught.status, 401, 'the status survives');
    eq(caught.data && caught.data.error, 'invalid_access_token', 'the error body survives');
    w.syncSetStatus('synced');
    const r = await w.fetchServerListings();
    eq(r, null, 'the failed feed fetch returns null');
    eq(w.__syncCenter.status(), 'needs-signin', 'a 401 feed failure sets needs-signin');
    assert(toasts.indexOf(w.t('zPiSignInFirst')) >= 0, 'told to sign in again');
    dom.window.close();
  });

  // ---- Cluster I (P1): sync-push skips ------------------------------------
  await test('D3-09 sync-push: too_large is dead (not deleted), stale is done', async () => {
    const server = makeServer();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/orders' && method === 'POST' && body && body.action === 'sync-push') {
        return { status: 200, obj: { ok: true, applied: [], skipped: [{ collection: 'messages', key: 'k1', reason: 'too_large' }, { collection: 'messages', key: 'k2', reason: 'stale' }] } };
      }
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const j1 = w.__syncCenter.enqueue({ kind: 'personal', collection: 'messages', key: 'k1', payload: { listingId: 'k1', messages: [] } });
    const j2 = w.__syncCenter.enqueue({ kind: 'personal', collection: 'messages', key: 'k2', payload: { listingId: 'k2', messages: [] } });
    await w.__syncCenter.flush(); await flush();
    const out = w.__syncCenter.outbox();
    const d1 = out.filter((j) => j.id === j1.id)[0];
    assert(d1 && d1.dead, 'the too_large job stays in the outbox as dead');
    eq(d1.deadReason, 'too_large', 'the dead reason names the skip reason');
    eq(out.filter((j) => j.id === j2.id).length, 0, 'the stale job is removed as done');
    eq(w.__syncCenter.status(), 'failed', 'status is failed while a dead job waits');
    dom.window.close();
  });

  // ---- Cluster J (P1): AI poll --------------------------------------------
  await test('D3-10 AI poll stops after 3 consecutive failures and marks the job failed with Retry', async () => {
    const server = makeServer();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/orders' && method === 'POST' && body && body.action === 'ai-status') return { status: 500, obj: { error: 'boom' } };
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    await openAdminProducts(dom);
    w.disputes = [{ id: 1, serverDisputeId: 'srv-disp-1', orderId: 501, listingTitle: 'Test Item', totalPi: 10.2, reason: 'broken', status: 'open', infoRequest: '', decisionNote: '', openedAt: Date.now(), deadlineAt: Date.now() + 72 * 3600000, decidedAt: null, aiJob: { status: 'running', step: 'compare', stepIndex: 3, stepsTotal: 4, runId: null } }];
    w.orders = [baseOrder(501, { status: 'disputed', serverOrderId: 'srv-ord-501' })];
    w.adminTab = 'disputes';
    w.setView({ name: 'admin' });
    await flush();
    const d = w.disputes[0];
    for (let n = 1; n <= 2; n++) { w.aiPollTick(); await flush(); eq(d.aiJob.status, 'running', 'still polling after failure ' + n); }
    w.aiPollTick(); await flush();
    eq(d.aiJob.status, 'failed', 'the job is marked failed after the 3rd consecutive poll failure');
    const box = w.aiBoxHTML(d);
    assert(box.indexOf(w.t('xAiFailed')) >= 0, 'the failed box shows the AI-failed message');
    assert(box.indexOf('data-ai-start') >= 0 && box.indexOf('data-force="1"') >= 0, 'the failed box offers the Retry button');
    eq(server.calls.filter((c) => c.body && c.body.action === 'ai-status').length, 3, 'exactly 3 poll calls — no endless 4 s loop');
    dom.window.close();
  });

  // ---- Cluster AP (P0/P1): dead-token paths --------------------------------
  await test('D7-01 manual publish with a dead token says "sign in again", never "(0/4)"; a uid-less listing is named', async () => {
    // (a) no token at all.
    let server = makeServer();
    let dom = bootDom(server);
    let w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    await signInAs(dom, SELLER, 'token-seller');
    let toasts = toastSpy(dom);
    w.piAccessToken = null;
    w.syncMyListingsToServer(null);
    await flush();
    assert(toasts.indexOf(w.t('zPiSignInFirst')) >= 0, '(a) told to sign in again, got: ' + JSON.stringify(toasts));
    assert(!toasts.some((m) => m.indexOf('(0/1)') >= 0), '(a) no generic "(0/1)" count');
    dom.window.close();
    // (b) the server answers 401.
    server = makeServer();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/listings' && method === 'POST') return { status: 401, obj: { error: 'invalid_access_token' } };
      return null;
    };
    dom = bootDom(server);
    w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    await signInAs(dom, SELLER, 'token-seller');
    toasts = toastSpy(dom);
    w.syncMyListingsToServer(null);
    await flush(); await flush();
    assert(toasts.indexOf(w.t('zPiSignInFirst')) >= 0, '(b) told to sign in again, got: ' + JSON.stringify(toasts));
    assert(!toasts.some((m) => m.indexOf('(0/1)') >= 0), '(b) no generic "(0/1)" count');
    dom.window.close();
    // (c) a listing of mine with no seller uid is named, not silently skipped.
    server = makeServer();
    dom = bootDom(server);
    w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201, title: 'Uid-less Item', sellerUid: null, priceSellerUid: null })];
    await signInAs(dom, SELLER, 'token-seller');
    toasts = toastSpy(dom);
    w.syncMyListingsToServer(null);
    await flush();
    assert(toasts.some((m) => m.indexOf('Uid-less Item') >= 0), '(c) the uid-less listing is named, got: ' + JSON.stringify(toasts));
    dom.window.close();
  });

  await test('D7-06 auto-release with no token flags the order release-pending', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    const o = baseOrder(501, { status: 'delivered', paymentId: 'pay-1', releaseAt: Date.now() - 1000 });
    w.orders = [o];
    await signInAs(dom, BUYER, 'token-buyer');
    w.piAccessToken = null;
    const res = await w.tryReleaseEscrow(o);
    eq(res, false, 'no release without a token');
    eq(o.releasePending, true, 'the order is flagged release-pending');
    assert(o.releaseAttemptedAt > 0, 'the attempt is timestamped');
    dom.window.close();
  });

  await test('D7-07 a failed incomplete-payment resume never claims "nothing was charged"', async () => {
    const server = makeServer();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/payments/incomplete' && method === 'POST') return { status: 500, obj: { error: 'boom' } };
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    w.isPiBrowser = function () { return true; };
    w.piPendingIncompleteId = 'pay-inc-1';
    w.piPendingIncompleteTxid = 'tx-1';
    const toasts = toastSpy(dom);
    await w.piAuthenticate();
    await flush(); await flush();
    assert(toasts.indexOf(w.t('xPayResumeUnknown')) >= 0, 'the resume failure says the payment could not be confirmed, got: ' + JSON.stringify(toasts));
    assert(toasts.indexOf(w.t('payFailed')) < 0, 'payFailed ("nothing was charged") is never shown for a failed resume');
    dom.window.close();
  });

  await test('D7-08 a failed paid-orders recovery is reported and retried on the next sign-in sync', async () => {
    const server = makeServer();
    let mineMode = 'fail';
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/payments/mine' && method === 'POST') {
        if (mineMode === 'fail') return { status: 500, obj: { error: 'boom' } };
        return { status: 200, obj: { ok: true, payments: [{ identifier: 'pay-rec-1', amount: 10.2, memo: 'Jiro order: Test Item', txid: 'tx1', serverOrderId: 'srv-9' }] } };
      }
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    eq(await w.recoverPaidOrders('seller1'), 0, 'the failed recovery returns 0');
    await flush();
    assert(toasts.indexOf(w.t('xSyncFailed')) >= 0, 'the failed recovery is reported, got: ' + JSON.stringify(toasts));
    eq(w._recoverPaidRetry, true, 'the retry flag is set');
    // The next sign-in sync retries it and the paid order surfaces.
    mineMode = 'ok';
    const callsBefore = server.calls.filter((c) => c.path === '/api/payments/mine').length;
    await w.syncAfterSignIn();
    await flush(); await flush();
    assert(server.calls.filter((c) => c.path === '/api/payments/mine').length > callsBefore, 'the recovery was retried');
    assert(w.orders.some((o) => o.paymentId === 'pay-rec-1'), 'the recovered order surfaces in My orders');
    eq(w._recoverPaidRetry, false, 'the retry flag clears after success');
    dom.window.close();
  });

  await test('D7-08 (401) a dead-token recovery says "sign in again"', async () => {
    const server = makeServer();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/payments/mine' && method === 'POST') return { status: 401, obj: { error: 'invalid_access_token' } };
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    eq(await w.recoverPaidOrders('seller1'), 0, 'the failed recovery returns 0');
    await flush();
    assert(toasts.indexOf(w.t('zPiSignInFirst')) >= 0, 'a 401 recovery says sign in again, got: ' + JSON.stringify(toasts));
    dom.window.close();
  });

  await test('D7-21 payment 401 reads as "sign in again", not "server down"', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    eq(w.payErrorText({ message: 'PI_BACKEND_ERROR', status: 401, data: { error: 'invalid_access_token' } }), w.t('zPiSignInFailed'), '401 with the dead-token code');
    eq(w.payErrorText({ message: 'PI_BACKEND_ERROR', status: 401, data: null }), w.t('zPiSignInFailed'), 'bare 401');
    eq(w.payErrorText({ message: 'PI_BACKEND_ERROR', status: 500, data: { error: 'boom' } }), w.t('zPiServerRequired'), 'a 500 is still "server down"');
    eq(w.payErrorText({ message: 'PI_BACKEND_ERROR' }), w.t('zPiServerRequired'), 'no status is still "server down"');
    dom.window.close();
  });

  // ---- Cluster AQ (P1): open-dispute replay + photo error -----------------
  await test('D7-10 a failed open-dispute is queued for retry and the form state is kept', async () => {
    const server = makeServer();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/orders' && method === 'POST' && body && body.action === 'open-dispute') return { status: 500, obj: { error: 'boom' } };
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.orders = [baseOrder(501, { status: 'delivered', serverOrderId: 'srv-ord-501', releaseAt: Date.now() + 4 * 86400000 })];
    w.disputes = [];
    await signInAs(dom, BUYER, 'token-buyer');
    const toasts = toastSpy(dom);
    await goOrders(dom);
    q(dom, '[data-toggledisp="501"]').click();
    await flush();
    assert(q(dom, '#d-reason-501'), 'the dispute form opens');
    w.dispFormState[501] = { open: true, reason: 'Item arrived broken', ev: '', photos: [PHOTO, PHOTO, PHOTO, PHOTO], video: VIDEO };
    typeText(dom, q(dom, '#d-reason-501'), 'Item arrived broken');
    q(dom, '[data-opendisp="501"]').click();
    await flush(); await flush();
    const job = w.__syncCenter.outbox().filter((j) => j.kind === 'order' && j.body && j.body.action === 'open-dispute')[0];
    assert(job, 'the failed open-dispute is queued for outbox replay');
    eq(job.body.orderId, 'srv-ord-501', 'the queued job carries the server order id');
    assert(toasts.indexOf(w.t('xDisputeFailed')) >= 0, 'the failure says the dispute could not be opened, got: ' + JSON.stringify(toasts));
    assert(w.dispFormState[501], 'the form state is kept for the retry');
    eq(w.disputes.length, 0, 'no local dispute was created by the failed open');
    dom.window.close();
  });

  await test('D7-11 a dispute photo that fails to downscale is reported in the form, not silently skipped', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.orders = [baseOrder(501, { status: 'delivered', serverOrderId: 'srv-ord-501', releaseAt: Date.now() + 4 * 86400000 })];
    w.disputes = [];
    await signInAs(dom, BUYER, 'token-buyer');
    await goOrders(dom);
    q(dom, '[data-toggledisp="501"]').click();
    await flush();
    const inp = q(dom, 'input[data-dphotos="501"]');
    assert(inp, 'the dispute photo input renders');
    const errEl = q(dom, '#disp-err-501');
    assert(errEl, 'the dispute error line renders');
    w.downscaleListingPhoto = function (f, cb) { cb(null); };
    setFiles(dom, inp, [photoFile(dom, 'bad.jpg')]);
    await flush();
    eq(errEl.textContent, w.t('xPhotoUnreadable'), 'the unreadable photo is reported in the form error line');
    assert(errEl.style.display === 'block', 'the error line is shown');
    dom.window.close();
  });

  // ---- Cluster AR (P2/P3): final .catch on the chains ---------------------
  await test('D7-18 a throw inside the A2U chain re-enables the Pay button instead of stranding it', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    await openAdminProducts(dom);
    w.adminTab = 'a2u';
    w.setView({ name: 'admin' });
    await flush();
    const uidInp = q(dom, '[data-a2u-uid="0"]');
    assert(uidInp, 'the first A2U uid input renders');
    typeText(dom, uidInp, SELLER);
    const btn = q(dom, '#a2u-pay');
    assert(btn, 'the Pay all button renders');
    const toasts = toastSpy(dom);
    w.renderAdmin = function () { throw new Error('boom'); }; /* a throw in the final step handler */
    btn.click();
    await flush(); await flush();
    eq(btn.disabled, false, 'the button is re-enabled after the throw');
    eq(btn.textContent, w.t('a2uPayBtn'), 'the button label is restored');
    assert(toasts.indexOf(w.t('xSyncFailed')) >= 0, 'the failure is reported, got: ' + JSON.stringify(toasts));
    dom.window.close();
  });

  await test('D7-29 a throw inside a dispute-decide chain re-enables the decide button', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    await openAdminProducts(dom);
    w.disputes = [{ id: 1, serverDisputeId: 'srv-disp-1', orderId: 501, listingTitle: 'Test Item', totalPi: 10.2, reason: 'broken', status: 'open', infoRequest: '', decisionNote: '', openedAt: Date.now(), deadlineAt: Date.now() + 72 * 3600000, decidedAt: null }];
    w.orders = [baseOrder(501, { status: 'disputed', serverOrderId: 'srv-ord-501', paymentId: 'pay-1', totalPi: 10.2, sellerPrice: 10 })];
    w.adminTab = 'disputes';
    w.setView({ name: 'admin' });
    await flush();
    const btn = q(dom, '[data-decide="buyer"]');
    assert(btn, 'the buyer-decide button renders');
    const toasts = toastSpy(dom);
    w.callReleasePayout = function () { return Promise.resolve({ ok: true, payout: { txid: 'tx1' } }); };
    w.renderAdmin = function () { throw new Error('boom'); }; /* a throw in the record step */
    btn.click();
    await flush(); await flush();
    eq(btn.disabled, false, 'the decide button is re-enabled after the throw');
    assert(toasts.indexOf(w.t('xDisputePayoutFailed')) >= 0, 'the failure is reported, got: ' + JSON.stringify(toasts));
    dom.window.close();
  });

  // ---- Cluster AS (P2): server-users fallback ------------------------------
  await test('D7-20 a failed server-users list shows a failure with Retry, not a blank box', async () => {
    const server = makeServer();
    let usersMode = 'fail';
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/payments/admin' && method === 'POST' && body && body.action === 'list-users') {
        if (usersMode === 'fail') return { status: 500, obj: { error: 'boom' } };
        return { status: 200, obj: { ok: true, users: [{ username: 'user1', uid: SELLER, lastSeenAt: new Date().toISOString() }] } };
      }
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    await openAdminProducts(dom);
    w.adminTab = 'users';
    w.setView({ name: 'admin' });
    await flush(); await flush();
    const box = q(dom, '#adm-server-users');
    assert(box, 'the server-users box renders');
    assert(box.textContent.indexOf(w.t('xSyncFailed')) >= 0, 'the failure is shown in the box, got: ' + box.textContent);
    const retry = q(dom, '#adm-users-retry');
    assert(retry, 'a Retry button renders in the box');
    usersMode = 'ok';
    retry.click();
    await flush(); await flush();
    assert(box.textContent.indexOf('user1') >= 0, 'retry loads the users, got: ' + box.textContent);
    dom.window.close();
  });

  // ---- Cluster AE (P2): pull failures are visible --------------------------
  await test('D7-14 a failed pull leaves the sync status failed instead of showing stale data as current', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    eq(w.__syncCenter.status(), 'synced', 'baseline: a healthy pull leaves the status synced');
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/orders' && method === 'POST' && body && body.action === 'sync-pull') return { status: 500, obj: { error: 'boom' } };
      return null;
    };
    await w.syncPullAll();
    await flush();
    eq(w.__syncCenter.status(), 'failed', 'a failed pull sets the status failed');
    // A failed feed fetch alone does the same.
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/listings' && method === 'GET') return { status: 500, obj: { error: 'boom' } };
      return null;
    };
    w.syncSetStatus('synced');
    eq(await w.fetchServerListings(), null, 'the failed feed fetch returns null');
    eq(w.__syncCenter.status(), 'failed', 'a failed feed fetch sets the status failed');
    dom.window.close();
  });

  // ============================ WAVE 3 =====================================
  // Server money safety + contract (clusters A, C, D, K, L, S, T, X, Y, Z, AT, AA, AB)
  // (fixers: append tests here; server-side tests use the Postgres harness
  //  in test_db_regression.js style where a test needs the real API)

  // ---- Cluster C (P0): bundled imageAsset reaches the server -------------
  await test('D3-03 syncListingToServer sends the bundled imageAsset photo', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    // An admin-added listing: bundled photo only (imageAsset), no data URL.
    const l = baseListing(UUID_A, { id: 201, imageAsset: 'phone', imageUrl: null, imageUrls: [] });
    w.listings = [l];
    await signInAs(dom, SELLER, 'token-seller');
    const okSync = await w.syncListingToServer(l);
    assert(okSync, 'the sync posts (it used to 409 forever: no photo sent)');
    const posted = server.listings.get(UUID_A);
    assert(posted, 'the server stored the listing');
    eq((posted.photos || [])[0], w.IMG.phone, 'the posted photo is the bundled imageAsset URL');
    dom.window.close();
  });

  // ---- Cluster D (P0): insurance pays with a null uid ---------------------
  await test('D3-04 callReleasePayout insurance with null uid reaches the server', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    let postedBody = null;
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/payments/release' && method === 'POST') {
        postedBody = body;
        return { status: 200, obj: { ok: true, payout: { txid: 'tx-ins-1' } } };
      }
      return null;
    };
    await signInAs(dom, SELLER, 'token-seller');
    const o = baseOrder(501, { paymentId: 'pay-ins-1', status: 'escrow_paid' });
    const r = await w.callReleasePayout(o, 'insurance', 5, null);
    assert(r.ok, 'the insurance payout resolves ok (it used to fail no_seller before any network call)');
    assert(postedBody, 'the release endpoint was called');
    eq(postedBody.kind, 'insurance', 'kind is insurance');
    assert(!('uid' in postedBody) || !postedBody.uid, 'no uid is sent — the server resolves the recipient');
    dom.window.close();
  });

  // ---- Cluster K (P1): release failures keep their reason -----------------
  await test('D3-11 callReleasePayout maps 401 to no_token and propagates payout_needs_review', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    let mode = 'unauthorized';
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/payments/release' && method === 'POST') {
        if (mode === 'unauthorized') return { status: 401, obj: { error: 'invalid_access_token' } };
        return { status: 409, obj: { error: 'payout_needs_review' } };
      }
      return null;
    };
    await signInAs(dom, BUYER, 'token-buyer');
    const o = baseOrder(501, { paymentId: 'pay-k-1', status: 'delivered' });
    const r401 = await w.callReleasePayout(o, 'release', 10, SELLER);
    eq(r401.reason, 'no_token', 'a dead token maps to no_token (callers toast xReleaseSignIn for it)');
    mode = 'needs_review';
    const r409 = await w.callReleasePayout(o, 'release', 10, SELLER);
    eq(r409.reason, 'payout_needs_review', 'payout_needs_review propagates instead of collapsing to failed');
    dom.window.close();
  });

  await test('D7-05 applyAutoRelease never retries a payout_needs_review order', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/payments/release' && method === 'POST') {
        return { status: 409, obj: { error: 'payout_needs_review' } };
      }
      return null;
    };
    const o = baseOrder(501, { status: 'delivered', releaseAt: Date.now() - 1000, buyerUid: BUYER, sellerUid: SELLER, sellerPrice: 10, paymentId: 'pay-k-2' });
    w.orders = [o];
    await signInAs(dom, BUYER, 'token-buyer');
    const releasesBefore = server.calls.filter((c) => c.path.indexOf('/api/payments/release') === 0).length;
    await w.tryReleaseEscrow(o, 'auto');
    await flush();
    eq(o.releaseNeedsReview, true, 'the failed payout flags releaseNeedsReview');
    const releasesAfterFail = server.calls.filter((c) => c.path.indexOf('/api/payments/release') === 0).length;
    assert(releasesAfterFail > releasesBefore, 'the first attempt reached the server');
    w.applyAutoRelease();
    await flush();
    const releasesAfterSweep = server.calls.filter((c) => c.path.indexOf('/api/payments/release') === 0).length;
    eq(releasesAfterSweep, releasesAfterFail, 'the sweep does not retry a payout that needs review');
    dom.window.close();
  });

  // ---- Cluster T (P1): the auto-release sweep is buyer-scoped -------------
  await test('D6-02 applyAutoRelease skips a delivered order when a different user is signed in', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/payments/release' && method === 'POST') {
        return { status: 200, obj: { ok: true, payout: { txid: 'tx-rel-1' } } };
      }
      return null;
    };
    const o = baseOrder(501, { status: 'delivered', releaseAt: Date.now() - 1000, buyerUid: BUYER, sellerUid: SELLER, sellerPrice: 10, paymentId: 'pay-t-1' });
    w.orders = [o];
    // Signed in as the SELLER (not the buyer): the sweep must not pay.
    await signInAs(dom, SELLER, 'token-seller');
    w.applyAutoRelease();
    await flush();
    let releases = server.calls.filter((c) => c.path.indexOf('/api/payments/release') === 0).length;
    eq(releases, 0, 'no release is attempted on the seller/admin phone');
    // Signed in as the BUYER: the same order releases.
    await signInAs(dom, BUYER, 'token-buyer');
    w.applyAutoRelease();
    await flush();
    releases = server.calls.filter((c) => c.path.indexOf('/api/payments/release') === 0).length;
    eq(releases, 1, 'the buyer phone releases the order');
    dom.window.close();
  });

  // ---- Cluster L (P1): recovery carries the seller ------------------------
  await test('D3-12 recoverPaidOrders uses the server seller fields', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/payments/mine' && method === 'POST') {
        return { status: 200, obj: { ok: true, payments: [{ identifier: 'pay-rec-1', amount: 102.6, memo: 'Jiro order: Test Camera', user_uid: BUYER, txid: 'tx-rec-1', sellerUid: SELLER, sellerPrice: 100, sellerPayout: 98, listingId: UUID_A, serverOrderId: 'srv-rec-1' }] } };
      }
      return null;
    };
    w.orders = [];
    await signInAs(dom, BUYER, 'token-buyer');
    const n = await w.recoverPaidOrders('buyer1');
    eq(n, 1, 'one paid order is recovered');
    const rec = w.orders[0];
    eq(rec.listingId, UUID_A, 'the stub carries the listing id');
    eq(rec.sellerUid, SELLER, 'the stub carries the seller uid');
    eq(rec.sellerPrice, 100, 'the stub carries the seller (list) price');
    eq(rec.sellerPayout, 98, 'the stub carries the seller payout (98) so the release binds');
    eq(rec.displayPrice, 102, 'the stub display price is the list price x 1.02');
    dom.window.close();
  });

  // ---- Cluster AO (P0): a failed oversold refund is visible + retried -----
  await test('D7-02 failed oversold refund notifies, toasts and schedules a retry', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/payments/release' && method === 'POST') {
        return { status: 502, obj: { error: 'payout_failed' } };
      }
      return null;
    };
    const o = baseOrder(501, { status: 'escrow_paid', buyerUid: BUYER, sellerUid: SELLER, paymentId: 'pay-ao-1', totalPi: 102.6 });
    w.orders = [o];
    await signInAs(dom, BUYER, 'token-buyer');
    const toasts = toastSpy(dom);
    w.notifs.length = 0;
    w.autoRefundOversold(o);
    await flush();
    eq(o.refundPending, true, 'the refund stays pending');
    assert(o.refundRetryAt && o.refundRetryAt > Date.now(), 'a retry is scheduled about an hour out');
    assert(w.notifs.some((n) => n.type === 'order' && n.text.indexOf(w.t('xRefundPending')) === 0), 'the buyer is notified the refund is pending');
    assert(toasts.indexOf(w.t('xReleaseFailed')) >= 0, 'the failure is toasted');
    // The retry fires once the backoff elapses.
    const releasesBefore = server.calls.filter((c) => c.path.indexOf('/api/payments/release') === 0).length;
    o.refundRetryAt = Date.now() - 1;
    w.applyAutoRelease();
    await flush();
    const releasesAfter = server.calls.filter((c) => c.path.indexOf('/api/payments/release') === 0).length;
    eq(releasesAfter, releasesBefore + 1, 'the sweep retries the pending refund after the backoff');
    dom.window.close();
  });

  // ---- Cluster AA (P1): hide / unhide are server-backed; sold shows ------
  await test('D8-04 admin Hide enqueues a server remove and Unhide re-syncs', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    const l = baseListing(UUID_A, { id: 201 });
    w.listings = [l];
    await signInAs(dom, SELLER, 'token-seller');
    await openAdminProducts(dom);
    const hideBtn = q(dom, '[data-prod-hide="201"]');
    assert(hideBtn, 'the Hide button renders in the admin products row');
    hideBtn.click();
    await flush();
    assert(l.hidden, 'the listing is hidden locally');
    assert(w.__syncCenter.outbox().some((j) => j.kind === 'listing' && j.op === 'remove' && j.uuid === UUID_A), 'a server remove job is enqueued');
    const unhideBtn = q(dom, '[data-prod-unhide="201"]');
    assert(unhideBtn, 'the Unhide button renders after hiding');
    unhideBtn.click();
    await flush();
    assert(!l.hidden, 'the listing is unhidden locally');
    assert(w.__syncCenter.outbox().some((j) => j.kind === 'listing' && j.op === 'publish' && j.uuid === UUID_A), 'a re-sync job is enqueued (the upsert reactivates the row)');
    dom.window.close();
  });

  await test('D8-06 dashboard shows a sold listing as sold, not Live', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201, sold: true })];
    await signInAs(dom, SELLER, 'token-seller');
    await goDashboard(dom);
    const html = dom.window.document.body.innerHTML;
    assert(html.indexOf(w.t('zAlreadySold')) >= 0, 'the sold pill renders');
    assert(html.indexOf(w.t('xLiveLbl')) < 0 || html.indexOf('Test Item') >= 0, 'the sold listing does not render as Live');
    dom.window.close();
  });

  // ---- Cluster AB (P1): the boost is served and persisted -----------------
  await test('D8-20 feed boostedUntil parses to a timestamp and sync sends it', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    const boostIso = new Date(Date.now() + 3 * 86400000).toISOString();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/listings' && method === 'GET') {
        return { status: 200, obj: { ok: true, listings: [{ uuid: UUID_A, title: 'Test Item', description: 'd', category: 'electronics', condition: 'used', pricePi: 10, displayPricePi: 10.2, status: 'active', sellerUid: SELLER, sellerName: 'Seller One', hasVideo: true, photoCount: 1, photo: PHOTO, createdAt: new Date().toISOString(), boostedUntil: boostIso }] } };
      }
      return null;
    };
    w.listings = [];
    await signInAs(dom, BUYER, 'token-buyer');
    await w.fetchServerListings();
    await flush();
    const fed = (w.serverListings || []).filter((x) => x.uuid === UUID_A)[0];
    assert(fed, 'the feed listing arrives');
    eq(typeof fed.boostUntil, 'number', 'boostedUntil is parsed to a timestamp (an ISO string would never compare > now)');
    assert(fed.boostUntil > Date.now(), 'the parsed boost is in the future');
    // The sync body carries the boost + its payment id.
    const l = baseListing(UUID_B, { id: 202, boostUntil: Date.now() + 3 * 86400000, boostPaymentId: 'pay-boost-1' });
    w.listings.push(l);
    await w.syncListingToServer(l);
    const posted = server.listings.get(UUID_B);
    assert(posted, 'the boosted listing syncs');
    eq(posted.boostedUntil, l.boostUntil, 'the sync body carries boostedUntil');
    eq(posted.boostPaymentId, 'pay-boost-1', 'the sync body carries the boost payment id (the server verifies it)');
    dom.window.close();
  });

  // ---- Cluster Z (P1): disputes are pulled and merged ---------------------
  await test('D8-14 fetchServerDisputes merges server disputes (open + decided)', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    const now = Date.now();
    server.extraRoutes = function (u, method, body, uid) {
      if (u.pathname === '/api/orders' && u.search === '?disputes=1') {
        return { status: 200, obj: { ok: true, disputes: [
          { id: 'd1000000-0000-4000-8000-000000000001', serverOrderId: 'srv-ord-1', listingId: UUID_A, listingTitle: 'Test Item', totalPi: 102.6, status: 'open', reason: 'Damaged', description: 'It arrived broken', openedByUid: BUYER, deadlineAt: new Date(now + 72 * 3600000).toISOString(), createdAt: new Date(now).toISOString(), decision: null, evidencePhotos: [PHOTO], evidenceVideo: null, evidenceDiag: null },
          { id: 'd1000000-0000-4000-8000-000000000002', serverOrderId: 'srv-ord-2', listingId: UUID_B, listingTitle: 'Test Item 2', totalPi: 51.3, status: 'decided', reason: 'Not as described', description: '', openedByUid: BUYER, deadlineAt: new Date(now - 3600000).toISOString(), createdAt: new Date(now - 86400000).toISOString(), decision: 'refund', decisionReleasePi: 0, decisionRefundPi: 51.3, evidencePhotos: [], evidenceVideo: null, evidenceDiag: null },
        ] } };
      }
      return null;
    };
    w.orders = [];
    w.disputes = [];
    await signInAs(dom, BUYER, 'token-buyer');
    await w.fetchServerDisputes();
    await flush();
    eq(w.disputes.length, 2, 'both server disputes arrive locally');
    const open = w.disputes.filter((d) => d.serverDisputeId === 'd1000000-0000-4000-8000-000000000001')[0];
    assert(open, 'the open dispute is present');
    eq(open.status, 'open', 'the open dispute stays open');
    eq(open.evidencePhotos[0], PHOTO, 'the evidence rides with the dispute');
    const decided = w.disputes.filter((d) => d.serverDisputeId === 'd1000000-0000-4000-8000-000000000002')[0];
    assert(decided, 'the decided dispute is present');
    eq(decided.status, 'decided_buyer', 'a decided refund maps to decided_buyer');
    // A second pull does not duplicate them.
    await w.fetchServerDisputes();
    await flush();
    eq(w.disputes.length, 2, 'a re-pull merges instead of duplicating');
    dom.window.close();
  });

  // ---- Clusters X + Y (client): the server codes map to words -------------
  await test('D8-01/D8-15 payErrorText maps listing_sold and listing_price_changed', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, BUYER, 'token-buyer');
    eq(w.payErrorText({ status: 422, data: { error: 'listing_sold' } }), w.t('zAlreadySold'), 'listing_sold reads "already sold"');
    eq(w.payErrorText({ status: 422, data: { error: 'listing_price_changed' } }), w.t('zPriceChanged'), 'listing_price_changed reads the new price-changed message');
    for (const lang of ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur']) {
      assert(w.STRINGS[lang].zPriceChanged, 'zPriceChanged exists in ' + lang);
    }
    assert(w.STRINGS.ar.zPriceChanged !== w.STRINGS.en.zPriceChanged, 'zPriceChanged is translated to Arabic');
    eq(Object.keys(w.STRINGS.en).length, 937, 'the key count is 937 after the one Wave 3 key + 4 Wave 5 keys + 1 PR #38 key + 1 PR #39 key');
    dom.window.close();
  });

  // ============================ WAVE 4 =====================================
  // i18n (clusters Q, AY)
  // Machine translations in this wave are for the owner's review, never
  // presented as professionally translated.

  const W4_LANGS8 = ['zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
  const W4_LANGS10 = ['en', 'ar'].concat(W4_LANGS8);

  // ---- No new keys in Wave 4 (the Wave 1 key reuse is kept) ---------------
  await test('D2-00 key count is 937 (Wave 5 adds 4 keys + PR #38 adds 1 + PR #39 adds 1 + later keys to 937 (2026-12-25))', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    for (const l of W4_LANGS10) eq(Object.keys(w.STRINGS[l] || {}).length, 937, 'key count in ' + l);
    dom.window.close();
  });

  // ---- Cluster Q / D2-01: the 42-key Y batch ------------------------------
  await test('D2-01 Y_STRINGS batch (42 keys) translated in the 8 languages', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    const KEYS42 = ['yAllBrands', 'yAllColors', 'yBrandPh', 'yBrandRequired', 'yBulkBadCat', 'yBulkBadLine',
      'yBulkCsv', 'yBulkDesc', 'yBulkHint', 'yBulkLines', 'yBulkNeedPhoto', 'yBulkPhoto', 'yBulkPublish',
      'yBulkPublished', 'yBulkSkipped', 'yCapacityPh', 'yDupDone', 'yDuplicate', 'yFilterSpecs', 'yForYouSub',
      'yInsApprovePay', 'yInsClaimNote', 'yInsClaimOpen', 'yInsClaimPaid', 'yInsClaimRejected', 'yInsClaimSent',
      'yInsClaimSubmit', 'yInsClaimType', 'yInsClaimsEmpty', 'yInsClaimsTitle', 'yInsCoveredUpTo', 'yInsDamage',
      'yInsLoss', 'yInsPayout', 'yLegalAgree', 'yModelPh', 'yTplApplied', 'yTplEmpty', 'yTplSave', 'yTplSaved',
      'yTplTitle', 'yTplUse'];
    eq(KEYS42.length, 42, 'the D2-01 batch is 42 keys');
    for (const k of KEYS42) {
      for (const l of W4_LANGS8) {
        const v = w.STRINGS[l][k];
        assert(typeof v === 'string' && v.length > 0, k + ' present in ' + l);
        assert(v !== w.STRINGS.en[k], k + ' still English in ' + l);
      }
    }
    dom.window.close();
  });

  // ---- Cluster Q / D2-02: colour names ------------------------------------
  await test('D2-02 colour names (13 keys) translated in the 8 languages', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    const COLS = ['yColAmber', 'yColBeige', 'yColBlack', 'yColBlue', 'yColBrown', 'yColGold', 'yColGreen',
      'yColGrey', 'yColOther', 'yColPink', 'yColRed', 'yColSilver', 'yColWhite'];
    for (const k of COLS) {
      for (const l of W4_LANGS8) {
        const v = w.STRINGS[l][k];
        assert(typeof v === 'string' && v.length > 0, k + ' present in ' + l);
        // yColBeige is "Beige" in es/fr too — a true cognate, not a gap.
        if (!((l === 'es' || l === 'fr') && k === 'yColBeige')) assert(v !== w.STRINGS.en[k], k + ' still English in ' + l);
      }
    }
    // The colour picker reads t("yCol"+c) for every entry in the list.
    for (const c of w.SPEC_COLORS_LIST) assert(w.STRINGS.en['yCol' + c], 'yCol' + c + ' exists');
    dom.window.close();
  });

  // ---- Cluster Q / D2-03: insurance, no more hard copy --------------------
  await test('D2-03 xInsurance/xInsuranceNote translated, hard-copy loop gone', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    for (const k of ['xInsurance', 'xInsuranceNote']) {
      for (const l of W4_LANGS8) {
        const v = w.STRINGS[l][k];
        assert(typeof v === 'string' && v.length > 0, k + ' present in ' + l);
        assert(v !== w.STRINGS.en[k], k + ' still English in ' + l);
        assert(v.indexOf('50') >= 0, k + ' in ' + l + ' keeps the 50 π cap');
      }
    }
    const src = fs.readFileSync(HTML_PATH, 'utf-8');
    assert(src.indexOf('STRINGS[_il].xInsurance=STRINGS.en.xInsurance') < 0, 'the hard-copy loop is gone');
    dom.window.close();
  });

  // ---- Cluster AY / D2-04: Pi UID standardised ----------------------------
  await test('D2-04 piUidLbl is "Pi UID" in all 10 languages', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    for (const l of W4_LANGS10) eq(w.STRINGS[l].piUidLbl, 'Pi UID', 'piUidLbl in ' + l);
    dom.window.close();
  });

  // ---- Cluster AY / D2-06: the textKey read is guarded ---------------------
  await test('D2-06 textKey guard never renders undefined', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    const src = fs.readFileSync(HTML_PATH, 'utf-8');
    eq((src.match(/esc\(t\(r\.textKey\)\)/g) || []).length, 0, 'no bare t(r.textKey) site remains');
    eq((src.match(/esc\(r\.textKey \? t\(r\.textKey\) : \(r\.comment \|\| ""\)\)/g) || []).length, 2, 'both rating feeds use the guarded read');
    // The guarded expression, evaluated in the live t()/esc() environment.
    eq(w.eval('(function(r){ return esc(r.textKey ? t(r.textKey) : (r.comment || "")); })({stars:5, comment:"Great buyer", at: 1})'), 'Great buyer', 'a rating comment renders');
    eq(w.eval('(function(r){ return esc(r.textKey ? t(r.textKey) : (r.comment || "")); })({stars:5, at: 1})'), '', 'a rating with neither textKey nor comment renders blank, never undefined');
    eq(w.eval('(function(r){ return esc(r.textKey ? t(r.textKey) : (r.comment || "")); })({stars:5, textKey:"xRateSeller", at: 1})'), w.t('xRateSeller'), 'a set textKey still translates');
    dom.window.close();
  });

  // ---- Wave 1 leftovers: reworded keys in the 8 languages -----------------
  await test('D4-14 leftovers xVideoDuration/xPartialInvalid/yBulkHint reworded in the 8 languages', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    // xVideoDuration: the "15 seconds" wording is gone everywhere.
    for (const l of W4_LANGS8) {
      assert(w.STRINGS[l].xVideoDuration !== w.STRINGS.en.xVideoDuration, 'xVideoDuration still English in ' + l);
      assert(w.STRINGS[l].xVideoDuration.indexOf('15') < 0, 'xVideoDuration still says 15 in ' + l);
    }
    // xPartialInvalid: the bound is now the seller's price, not the order total.
    const SELLER_WORD = { zh: '卖家价格', hi: 'विक्रेता की कीमत', es: 'precio del vendedor', fr: 'prix du vendeur', bn: 'বিক্রেতার দাম', pt: 'preço do vendedor', ru: 'цены продавца', ur: 'بیچنے والے کی قیمت' };
    for (const l of W4_LANGS8) {
      assert(w.STRINGS[l].xPartialInvalid.indexOf(SELLER_WORD[l]) >= 0, 'xPartialInvalid in ' + l + ' does not name the seller price');
    }
    // yBulkHint: translated in full, including the paused-bulk sentence.
    const PAUSE_WORD = { zh: '批量发布目前已暂停', hi: 'बल्क प्रकाशन अभी रुका', es: 'publicación masiva está en pausa', fr: 'publication en masse est suspendue', bn: 'বাল্ক প্রকাশনা আপাতত বিরতিতে', pt: 'publicação em massa está suspensa', ru: 'Массовая публикация пока приостановлена', ur: 'اجتماعی اشاعت فی الحال موقوف' };
    for (const l of W4_LANGS8) {
      assert(w.STRINGS[l].yBulkHint !== w.STRINGS.en.yBulkHint, 'yBulkHint still English in ' + l);
      assert(w.STRINGS[l].yBulkHint.indexOf(PAUSE_WORD[l]) >= 0, 'yBulkHint in ' + l + ' lacks the paused-bulk sentence');
    }
    dom.window.close();
  });

  // ---- Wave 2/3 new keys: translated, not English placeholders ------------
  await test('D3-05/D7-07/D8-15 xSyncDead/xPayResumeUnknown/zPriceChanged translated in the 8 languages', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    for (const k of ['xSyncDead', 'xPayResumeUnknown', 'zPriceChanged']) {
      for (const l of W4_LANGS8) {
        const v = w.STRINGS[l][k];
        assert(typeof v === 'string' && v.length > 0, k + ' present in ' + l);
        assert(v !== w.STRINGS.en[k], k + ' still an English placeholder in ' + l);
      }
    }
    dom.window.close();
  });

  // ---- xDisputePhotosHint: 4–6 everywhere (already correct, verify) --------
  await test('D4-13 xDisputePhotosHint mentions 4–6, not 3, in all 10 languages', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    for (const l of W4_LANGS10) {
      const v = w.STRINGS[l].xDisputePhotosHint;
      assert(typeof v === 'string' && v.length > 0, 'xDisputePhotosHint present in ' + l);
      assert(v.indexOf('4') >= 0 || v.indexOf('৪') >= 0, 'xDisputePhotosHint in ' + l + ' does not mention 4');
      assert(v.indexOf('3') < 0 && v.indexOf('৩') < 0, 'xDisputePhotosHint in ' + l + ' still says 3');
    }
    assert(w.STRINGS.en.xDisputePhotosHint.indexOf('4–6') >= 0, 'en says 4–6');
    dom.window.close();
  });

  // ---- (a) every statically referenced key resolves in all 10 languages ---
  await test('D2-00b all referenced keys resolve in all 10 languages', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    const src = fs.readFileSync(HTML_PATH, 'utf-8');
    const keys = new Set();
    let m;
    const re1 = /\bt\(\s*["']([A-Za-z0-9_]+)["']\s*\)/g;
    while ((m = re1.exec(src))) keys.add(m[1]);
    const re2 = /data-i18n\s*=\s*["']([A-Za-z0-9_]+)["']/g;
    while ((m = re2.exec(src))) keys.add(m[1]);
    assert(keys.size > 700, 'a realistic number of static references was extracted (' + keys.size + ')');
    for (const k of keys) {
      for (const l of W4_LANGS10) {
        const v = w.STRINGS[l] && w.STRINGS[l][k];
        assert(typeof v === 'string' && v.length > 0, 'key ' + k + ' missing/empty in ' + l);
      }
    }
    dom.window.close();
  });

  // ============================ WAVE 5 =====================================
  // Nav / roles / counts / UX (clusters H, AH, AI, AJ, AU, AV, AW, AX, AC, AD, AF, AG)

  // ---- WAVE 5 shared helpers ---------------------------------------------
  async function openAdminTab(dom, tab) {
    const w = dom.window;
    w.profile.piUsername = 'motasemhamed';
    w.piAuth.username = 'motasemhamed';
    w.profile.role = 'admin'; /* the admin-guard wrapper redirects non-admin roles home */
    w.adminTab = tab;
    w.setView({ name: 'admin' });
    await flush();
  }
  async function goProduct(dom, id) { dom.window.setView({ name: 'product', id }); await flush(); }
  async function goChat(dom, id) { dom.window.setView({ name: 'chat', listingId: id }); await flush(); }
  async function waitFor(dom, fn, label) {
    for (let i = 0; i < 100; i++) { await tick(20); if (fn()) return; }
    assert(fn(), label || 'waitFor timed out');
  }

  // ---- Cluster H (P1): verify-seller confirms with the server ------------
  await test('D3-08/D7-19 verify-seller confirms with the server before the badge', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.verifyQueue = [{ id: 1, name: 'Seller One', piUsername: 'seller1', uid: SELLER, idName: 'Seller One', idNumberLast4: '1234', idPhoto: PHOTO, selfie: PHOTO, at: Date.now(), status: 'pending' }];
    w.verifiedUsers = {};
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    const v = w.verifyQueue[0];
    // (a) server failure (default mock 404s /api/payments/admin): no confirmation.
    eq(await w.adminVerifySeller(v, true), false, 'server failure does not confirm');
    eq(v.status, 'pending', 'the request stays pending');
    assert(toasts.indexOf(w.t('xVerifyServerFail')) >= 0, 'failure toasted');
    assert(toasts.indexOf(w.t('xVerifyDone')) < 0, 'no success toast before confirmation');
    // (b) the DOM approve button follows the same rule.
    await openAdminTab(dom, 'verify');
    q(dom, '[data-vfy-ok="1"]').click();
    await flush();
    eq(v.status, 'pending', 'approve click without server confirmation changes nothing');
    assert(!w.verifiedUsers[SELLER], 'no cap exemption without server confirmation');
    // (c) server success: the badge + cap exemption land.
    server.extraRoutes = (u, method) => (u.pathname === '/api/payments/admin' && method === 'POST' ? { status: 200, obj: { ok: true } } : null);
    eq(await w.adminVerifySeller(v, true), true, 'server ok confirms');
    q(dom, '[data-vfy-ok="1"]').click();
    await flush();
    eq(v.status, 'approved', 'approved after server confirmation');
    eq(w.verifiedUsers[SELLER], true, 'cap exemption recorded by uid');
    assert(toasts.indexOf(w.t('xVerifyDone')) >= 0, 'success toasted only now');
    dom.window.close();
  });

  // ---- Cluster AH (P1): verify/review tabs wired --------------------------
  await test('D5-01 verify/review tabs are wired and show pending-count badges', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    assert(w.ADM_TABS.some((tb) => tb[0] === 'verify') && w.ADM_TABS.some((tb) => tb[0] === 'review'), 'ADM_TABS carries verify + review');
    w.verifyQueue = [{ id: 1, name: 'Seller One', piUsername: 'seller1', uid: SELLER, idName: 'Seller One', idNumberLast4: '1234', idPhoto: PHOTO, selfie: PHOTO, at: Date.now(), status: 'pending' }];
    w.listings = [baseListing(UUID_A, { id: 201, reviewStatus: 'pending' })];
    w.reports = [];
    await signInAs(dom, SELLER, 'token-seller');
    await openAdminTab(dom, 'verify');
    assert(q(dom, '[data-admtab="verify"]'), 'verify tab button renders');
    assert(q(dom, '[data-admtab="review"]'), 'review tab button renders');
    assert(q(dom, '[data-admtab="verify"]').textContent.indexOf('(1)') >= 0, 'verify badge counts the pending request');
    assert(q(dom, '[data-vfy-ok="1"]'), 'the verify queue row renders with an approve control');
    q(dom, '[data-admtab="review"]').click();
    await flush();
    assert(q(dom, '[data-admtab="review"]').textContent.indexOf('(1)') >= 0, 'review badge counts the pending listing');
    assert(q(dom, '[data-rev-ok="' + UUID_A + '"]'), 'the review queue row renders with an approve control (keyed by uuid, PR #43)');
    dom.window.close();
  });

  // ---- Cluster AI (P1): seller route to Disputes --------------------------
  await test('D5-02 seller reaches Disputes from bottom nav, sidebar and disputed order cards', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.orders = [baseOrder(501, { status: 'disputed' })];
    w.disputes = [];
    await signInAs(dom, SELLER, 'token-seller');
    w.setView({ name: 'home' }); await flush();
    const navBtns = qa(dom, '#mainNav button');
    const dispBtn = navBtns.find((b) => b.textContent.trim() === w.t('disputes'));
    assert(dispBtn, 'seller bottom nav has Disputes');
    dispBtn.click(); await flush();
    eq(w.view.name, 'disputes', 'bottom nav opens the Disputes view');
    w.setView({ name: 'home' }); await flush();
    w.openSidebar(); await flush();
    const sideBtn = q(dom, '#sideDisputesBtn');
    assert(sideBtn, 'seller sidebar has a Disputes button');
    sideBtn.click(); await flush();
    eq(w.view.name, 'disputes', 'sidebar opens the Disputes view');
    await goOrders(dom);
    const cardBtn = q(dom, '[data-viewdisp="501"]');
    assert(cardBtn, 'a disputed order card links to Disputes');
    cardBtn.click(); await flush();
    eq(w.view.name, 'disputes', 'order card opens the Disputes view');
    dom.window.close();
  });

  // ---- Cluster AJ (P1): drafts survive ------------------------------------
  await test('D5-03 chat draft survives a role toggle and a listing switch', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 }), baseListing(UUID_B, { id: 202, title: 'Second Item' })];
    w.offers = []; w.messagesByListing = {};
    // seller (owner): the role toggle keeps the draft
    await signInAs(dom, SELLER, 'token-seller');
    await goChat(dom, 201);
    typeText(dom, q(dom, '#chat-input'), 'hello seller');
    q(dom, '#role-seller').click(); await flush();
    eq(q(dom, '#chat-input').value, 'hello seller', 'draft survives the role toggle');
    eq(q(dom, '#chat-send').disabled, false, 'send stays enabled with a draft');
    // buyer: switching listings keeps the draft, sending clears it
    await signInAs(dom, BUYER, 'token-buyer');
    await goChat(dom, 201);
    typeText(dom, q(dom, '#chat-input'), 'is this still available?');
    w.setView({ name: 'chat', listingId: 202 }); await flush();
    eq(q(dom, '#chat-input').value, 'is this still available?', 'draft survives the listing switch');
    q(dom, '#chatForm').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    eq(w.chatState.draft, '', 'draft clears after send');
    dom.window.close();
  });

  await test('D5-04 admin drafts survive a tab switch (announcement + staff form)', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    await openAdminTab(dom, 'overview');
    const ann = q(dom, '#adm-ann');
    assert(ann, 'announcement input renders on the overview tab');
    typeText(dom, ann, 'Market day tomorrow');
    q(dom, '[data-admtab="products"]').click(); await flush();
    q(dom, '[data-admtab="overview"]').click(); await flush();
    eq(q(dom, '#adm-ann').value, 'Market day tomorrow', 'announcement draft survives the tab switch');
    q(dom, '[data-admtab="staff"]').click(); await flush();
    q(dom, '#adm-staff-add-toggle').click(); await flush();
    const ns = q(dom, '#ns-name');
    assert(ns, 'staff name input renders on the staff tab');
    typeText(dom, ns, 'New Hire');
    q(dom, '[data-admtab="overview"]').click(); await flush();
    q(dom, '[data-admtab="staff"]').click(); await flush();
    eq(q(dom, '#ns-name').value, 'New Hire', 'staff draft survives the tab switch');
    dom.window.close();
  });

  // ---- Cluster AU (P2): role gates ----------------------------------------
  await test('D6-05 A2U tab has a TAB_PERM entry and renders for the admin', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    eq(w.TAB_PERM.a2u, 'payroll', 'A2U is gated by payroll');
    await signInAs(dom, SELLER, 'token-seller');
    await openAdminTab(dom, 'a2u');
    assert(q(dom, '[data-admtab="a2u"]'), 'A2U tab button renders');
    assert(q(dom, '#a2u-pay'), 'A2U panel renders its pay control');
    dom.window.close();
  });

  await test('D6-06 chat seller toggle and offer actions are the listing seller only', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.offers = [{ id: 1, listingId: 201, buyerName: 'Buyer One', buyerUid: BUYER, amount: 8, status: 'pending', createdAt: Date.now() - 3600000, expiresAt: Date.now() + 86400000 }];
    w.messagesByListing = {};
    // buyer: a stale seller toggle is forced off and no accept control renders
    await signInAs(dom, BUYER, 'token-buyer');
    w.chatState.asSeller = true; /* a stale toggle must not survive the render */
    await goChat(dom, 201);
    eq(w.chatState.asSeller, false, 'asSeller is forced off for a non-owner');
    const roleSeller = q(dom, '#role-seller');
    assert(roleSeller && roleSeller.disabled, 'the seller toggle is disabled for a non-owner');
    assert(!q(dom, '[data-offer-accept="1"]'), 'no offer-accept control for the buyer');
    // seller (owner): the toggle works and accepting the offer lands
    await signInAs(dom, SELLER, 'token-seller');
    await goChat(dom, 201);
    q(dom, '#role-seller').click(); await flush();
    eq(w.chatState.asSeller, true, 'the owner can switch to the seller perspective');
    const accept = q(dom, '[data-offer-accept="1"]');
    assert(accept, 'the owner sees the offer-accept control');
    accept.click(); await flush();
    eq(w.offers[0].status, 'accepted', 'the owner accepts the offer');
    dom.window.close();
  });

  await test('D6-07 Q&A answers are the listing seller only', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.qaByListing = { 201: [{ q: 'Does it work?', asker: 'Buyer One', a: '', at: Date.now() }] };
    // a seller-role user who does not own the listing sees no answer box
    await signInAs(dom, BUYER, 'token-buyer');
    await goProduct(dom, 201);
    assert(!q(dom, '[data-qa-answer="0"]'), 'a non-owner seller sees no answer box');
    // the owner does, and the answer lands
    await signInAs(dom, SELLER, 'token-seller');
    await goProduct(dom, 201);
    assert(q(dom, '[data-qa-answer="0"]'), 'the listing seller sees the answer box');
    typeText(dom, q(dom, '[data-qa-answer="0"]'), 'Yes, it works.');
    q(dom, '[data-qa-answer-btn="0"]').click(); await flush();
    eq(w.qaByListing[201][0].a, 'Yes, it works.', 'the owner answer is stored');
    dom.window.close();
  });

  await test('D6-08 own listing cannot be added to the cart', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.cartItems = {};
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    w.addToCart(201);
    eq(w.cartItems[201], undefined, 'addToCart refuses your own listing');
    assert(toasts.indexOf(w.t('zOwnListing')) >= 0, 'the refusal says why');
    w.setView({ name: 'home' }); await flush();
    const btn = q(dom, 'button.act-btn.cart[disabled][title="' + w.t('zOwnListing') + '"]');
    assert(btn, 'the own-listing card shows a disabled cart button with the reason');
    dom.window.close();
  });

  await test('D6-09/D8-26 checkout names the items it drops and why', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [
      baseListing(UUID_A, { id: 201, title: 'My Own Camera' }),
      baseListing(UUID_B, { id: 202, title: 'Sold Phone', sellerName: 'Other Seller', sellerUid: BUYER, sold: true }),
    ];
    w.cartItems = { 201: 1, 202: 1 };
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    w.setView({ name: 'cart' }); await flush();
    q(dom, '#cart-checkout').click(); await flush();
    const joined = toasts.join(' | ');
    assert(joined.indexOf('My Own Camera') >= 0 && joined.indexOf(w.t('zOwnListing')) >= 0, 'own listing named with its reason, got: ' + joined);
    assert(joined.indexOf('Sold Phone') >= 0 && joined.indexOf(w.t('zAlreadySold')) >= 0, 'sold listing named with its reason, got: ' + joined);
    eq(w.cartItems[201], undefined, 'own listing leaves the cart');
    eq(w.cartItems[202], undefined, 'sold listing leaves the cart');
    dom.window.close();
  });

  await test('D6-10 own auction bid form is disabled with an explanation', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201, auction: { startingBid: 5, bids: [], endsAt: Date.now() + 86400000, settled: false } })];
    await signInAs(dom, SELLER, 'token-seller');
    await goProduct(dom, 201);
    const bid = q(dom, '#auc-bid');
    assert(bid && bid.disabled, 'the bid input is disabled on your own auction');
    const btn = q(dom, '#auc-bid-btn');
    assert(btn && btn.disabled, 'the bid button is disabled on your own auction');
    eq(btn.getAttribute('title'), w.t('zOwnListing'), 'the bid button says why');
    assert(dom.window.document.body.textContent.indexOf(w.t('zOwnListing')) >= 0, 'the reason is shown under the form too');
    dom.window.close();
  });

  // ---- Cluster AV (P2): cheap navigation fixes ----------------------------
  await test('AV listingById(undefined) never matches a seed listing', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    w.listings = [{ id: 1, title: 'Seed', sellerName: 'Seed Seller' }]; /* uuid undefined, like the seeds */
    eq(w.listingById(undefined), null, 'undefined id matches nothing');
    eq(w.listingById(null), null, 'null id matches nothing');
    eq(w.listingById(NaN), null, 'NaN id matches nothing');
    eq(w.listingById(1).id, 1, 'a real id still resolves');
    dom.window.close();
  });

  await test('AV settings has a real entry point from the sidebar', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    w.openSidebar(); await flush();
    const head = q(dom, 'button[data-acc="settings"]');
    assert(head, 'settings accordion head renders');
    head.click(); await flush();
    const go = q(dom, '[data-goto="settings"]');
    assert(go, 'the settings panel has a full-settings entry point');
    go.click(); await flush();
    eq(w.view.name, 'settings', 'the entry point opens the settings view');
    dom.window.close();
  });

  await test('AV chat back button returns to the listing', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    await signInAs(dom, SELLER, 'token-seller');
    await goChat(dom, 201);
    const back = q(dom, '#chat-back');
    assert(back, 'chat has a back button');
    back.click(); await flush();
    eq(w.view.name, 'product', 'back goes to the listing product page');
    eq(w.view.id, 201, 'back goes to the right listing');
    dom.window.close();
  });

  await test('AV a deleted listing never silently substitutes another chat', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    await signInAs(dom, SELLER, 'token-seller');
    w.setView({ name: 'chat', listingId: 999 }); await flush(); /* deleted listing */
    assert(dom.window.document.body.textContent.indexOf(w.t('xChatListingGone')) >= 0, 'the gone-listing message shows');
    const back = q(dom, '#chat-gone-back');
    assert(back, 'the gone state has a back button');
    back.click(); await flush();
    eq(w.view.name, 'home', 'back goes home');
    eq(w.chatState.listingId, null, 'the dead listingId is cleared');
    dom.window.close();
  });

  // ---- Cluster AW (P2): confirm-then-toast --------------------------------
  await test('D8-22 admin add/edit/discount claims success only after the server confirms', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    const l = baseListing(UUID_A, { id: 201 });
    w.listings = [l];
    // (a) server ok -> success toast, nothing queued
    await w.admConfirmListingSync(l, 'admProdAdded');
    assert(toasts.indexOf(w.t('admProdAdded')) >= 0, 'server ok -> success toast');
    eq(listingJobs(dom).length, 0, 'server ok -> nothing queued');
    // (b) server 500 -> pending toast + queued for retry
    server.extraRoutes = (u, method) => (u.pathname === '/api/listings' && method === 'POST' ? { status: 500, obj: { error: 'boom' } } : null);
    toasts.length = 0;
    await w.admConfirmListingSync(l, 'admProdAdded');
    assert(toasts.indexOf(w.t('admProdAdded')) < 0, 'server 500 -> no success claim');
    assert(toasts.some((m) => m.indexOf('Sync pending') >= 0), 'server 500 -> pending toast, got: ' + JSON.stringify(toasts));
    assert(listingJobs(dom).length >= 1, 'server 500 -> queued for retry');
    // (c) server 403 -> failure toast, never queued
    server.extraRoutes = (u, method) => (u.pathname === '/api/listings' && method === 'POST' ? { status: 403, obj: { error: 'forbidden' } } : null);
    toasts.length = 0;
    const before = listingJobs(dom).length;
    await w.admConfirmListingSync(l, 'admProdAdded');
    assert(toasts.indexOf(w.t('xSyncFailed')) >= 0, 'server 403 -> failure toast');
    assert(toasts.indexOf(w.t('admProdAdded')) < 0, 'server 403 -> no success claim');
    eq(listingJobs(dom).length, before, 'server 403 -> never queued');
    dom.window.close();
  });

  await test('D8-22 admin add does not claim success while the server fails', async () => {
    const server = makeServer();
    server.extraRoutes = (u, method) => (u.pathname === '/api/listings' && method === 'POST' ? { status: 500, obj: { error: 'boom' } } : null);
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [];
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    await openAdminTab(dom, 'products');
    q(dom, '#adm-add-toggle').click(); await flush();
    typeText(dom, q(dom, '#add-title'), 'Admin Camera');
    typeText(dom, q(dom, '#add-price'), '10');
    typeText(dom, q(dom, '#add-imgurl'), PHOTO);
    pickSelect(dom, q(dom, '#add-grade'), 'good'); /* the form's grade defaults to "" and listingPublishError refuses that */
    w.adminVideoData = VIDEO; /* the video attach flow is covered by the sell-form tests */
    q(dom, '#adm-add-save').click();
    await waitFor(dom, () => toasts.some((m) => m.indexOf('Sync pending') >= 0), 'pending toast after failed admin add');
    assert(toasts.indexOf(w.t('admProdAdded')) < 0, 'no "Product added" claim while the server fails');
    eq(w.listings.length, 1, 'the listing is saved locally');
    assert(listingJobs(dom).length >= 1, 'the listing is queued for retry');
    dom.window.close();
  });

  await test('D8-23 ship/deliver success is toasted and notified', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.orders = [
      baseOrder(501, { status: 'escrow_paid', trackingStage: 0, releaseAt: null }),
      baseOrder(502, { status: 'escrow_paid', serverOrderId: 'srv-ord-502', trackingStage: 0, releaseAt: null }),
    ];
    w.disputes = []; w.extRequests = [];
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    await goOrders(dom);
    // local advance: escrow_paid -> shipped
    q(dom, '[data-advance="501"]').click(); await flush();
    assert(toasts.indexOf(w.t('stageShipped')) >= 0, 'local advance toasts Shipped');
    assert(w.notifs.some((n) => n.type === 'shipping' && n.listingId === 201), 'local advance notifies');
    eq(w.orders[0].status, 'shipped', 'local order moved to shipped');
    // server ship
    typeText(dom, q(dom, '#dp-carrier-502'), 'Aramex');
    typeText(dom, q(dom, '#dp-tracking-502'), 'TRK1');
    q(dom, '[data-ship="502"]').click(); await flush();
    assert(toasts.indexOf(w.t('stageShipped')) >= 0, 'server ship toasts Shipped');
    assert(w.notifs.some((n) => n.type === 'shipping' && n.listingId === 201), 'server ship notifies');
    eq(w.orders[1].status, 'shipped', 'server order moved to shipped');
    dom.window.close();
  });

  await test('D8-25 review approve/reject save immediately and reject is toasted', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [
      baseListing(UUID_A, { id: 201, reviewStatus: 'pending' }),
      baseListing(UUID_B, { id: 202, title: 'Second Item', reviewStatus: 'pending' }),
    ];
    w.reports = [];
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    let saves = 0; const origSave = w.saveState; w.saveState = function () { saves++; return origSave.call(w); };
    await openAdminTab(dom, 'review');
    q(dom, '[data-rev-ok="' + UUID_A + '"]').click(); await flush();
    eq(w.listings[0].reviewStatus, 'live', 'approve flips the listing live');
    assert(saves >= 1, 'approve saves immediately');
    const saved = JSON.parse(w.localStorage.getItem('jiro_state_v3'));
    assert(saved.listings.some((l) => l.id === 201 && l.reviewStatus === 'live'), 'the approval is on disk, not just in memory');
    q(dom, '[data-rev-no="' + UUID_B + '"]').click(); await flush();
    eq(w.listings[1].reviewStatus, 'rejected', 'reject flips the listing rejected');
    assert(toasts.some((m) => m.indexOf(w.t('xReject')) >= 0 && m.indexOf('Second Item') >= 0), 'reject is toasted with the title');
    dom.window.close();
  });

  await test('D8-27 Pay stays disabled while another order is open for the same item', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.orders = [baseOrder(501, { status: 'escrow_paid', listingId: 201 })];
    await signInAs(dom, BUYER, 'token-buyer');
    await goProduct(dom, 201);
    const pay = q(dom, '#p-pay');
    assert(pay && pay.disabled, 'Pay is disabled while an order is open');
    assert(pay.textContent.indexOf(w.t('zAlreadyOrdered')) >= 0, 'Pay says the item already has an open order');
    dom.window.close();
  });

  await test('D8-28 my listings follow my uid, not my name', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201, sellerName: 'Old Name', sellerUid: SELLER })];
    await signInAs(dom, SELLER, 'token-seller');
    w.profile.name = 'New Name'; /* the profile name changed since the listing was published */
    await goDashboard(dom);
    const text = dom.window.document.body.textContent;
    assert(text.indexOf(w.t('xMyListings') + ' (1)') >= 0, 'dashboard still counts the listing as mine');
    assert(text.indexOf('Test Item') >= 0, 'the renamed seller still sees their listing');
    dom.window.close();
  });

  await test('D8-29 a failed save never writes a stripped blob', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    await signInAs(dom, SELLER, 'token-seller');
    w.saveState();
    const good = w.localStorage.getItem('jiro_state_v3');
    assert(good && good.indexOf('Test Item') >= 0, 'a good snapshot is on disk first');
    const toasts = toastSpy(dom);
    /* jsdom's Storage.setItem is a prototype method: assigning
       w.localStorage.setItem = fn is a silent no-op, so the stub goes on
       the prototype (restored in finally). */
    const proto = Object.getPrototypeOf(w.localStorage);
    const origSet = proto.setItem;
    Object.defineProperty(proto, 'setItem', { value: function () { throw new Error('QuotaExceededError'); }, configurable: true, writable: true });
    try {
      w.listings.push(baseListing(UUID_B, { id: 202, title: 'Second Item' })); /* dirty the state */
      w.saveState();
      eq(w.localStorage.getItem('jiro_state_v3'), good, 'the last good snapshot stays on disk');
      assert(w.localStorage.getItem('jiro_state_v3').indexOf('Second Item') < 0, 'the failed save did not persist the new listing');
      eq(toasts.filter((m) => m === w.t('zSaveFailed')).length, 1, 'the failure is toasted exactly once');
      w.saveState();
      eq(toasts.filter((m) => m === w.t('zSaveFailed')).length, 1, 'a repeat failure does not re-toast');
    } finally { Object.defineProperty(proto, 'setItem', { value: origSet, configurable: true, writable: true }); }
    dom.window.close();
  });

  await test('D8-31 advance notifies only when the shipment actually moves', async () => {
    const server = makeServer();
    server.extraRoutes = (u, method, body) => (u.pathname === '/api/orders' && method === 'POST' && body && body.action === 'ship' ? { status: 500, obj: { error: 'boom' } } : null);
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.orders = [
      baseOrder(501, { status: 'escrow_paid', serverOrderId: 'srv-ord-501', trackingStage: 0, releaseAt: null }),
      baseOrder(502, { status: 'shipped', trackingStage: 2, releaseAt: null }), /* stage 2, no carrier proof yet */
    ];
    w.disputes = []; w.extRequests = [];
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    await goOrders(dom);
    // server ship fails: no notification, no state change
    typeText(dom, q(dom, '#dp-carrier-501'), 'Aramex');
    typeText(dom, q(dom, '#dp-tracking-501'), 'TRK1');
    q(dom, '[data-ship="501"]').click(); await flush();
    assert(!w.notifs.some((n) => n.type === 'shipping'), 'a failed ship notifies nobody');
    assert(toasts.indexOf(w.t('xShipFailed')) >= 0, 'a failed ship says so');
    eq(w.orders[0].status, 'escrow_paid', 'a failed ship moves nothing');
    // local advance without carrier proof returns early: no notification
    const before = w.notifs.length;
    const adv = q(dom, '[data-advance="502"]');
    assert(adv, 'a stage-2 local order still shows the advance control');
    adv.click(); await flush();
    eq(w.notifs.length, before, 'an advance that changes nothing notifies nothing');
    assert(toasts.indexOf(w.t('stageShipped')) < 0, 'an advance that changes nothing toasts nothing');
    assert(toasts.indexOf(w.t('saveError')) >= 0, 'the missing carrier proof is refused');
    eq(w.orders[1].status, 'shipped', 'the order stays shipped');
    dom.window.close();
  });

  await test('D8-32 extension request/decision/escalation are toasted on success', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    w.orders = [baseOrder(502, { status: 'shipped', serverOrderId: 'srv-ord-502', trackingStage: 1, releaseAt: null })];
    w.disputes = []; w.extRequests = [];
    await signInAs(dom, SELLER, 'token-seller');
    const toasts = toastSpy(dom);
    await goOrders(dom);
    // request (seller)
    q(dom, '[data-extreq="502"]').click(); await flush();
    typeText(dom, q(dom, '#ext-days-502'), '5');
    typeText(dom, q(dom, '#ext-reason-502'), 'courier delay');
    q(dom, '[data-extsubmit="502"]').click(); await flush();
    assert(toasts.indexOf(w.t('xExtPending')) >= 0, 'extension request is toasted');
    // decide (buyer approves)
    await signInAs(dom, BUYER, 'token-buyer');
    w.extRequests = [{ id: 'ext-1', orderId: 'srv-ord-502', status: 'pending', days: 5, reason: 'courier delay' }];
    await goOrders(dom);
    const decide = q(dom, '[data-extdecide="502"][data-approve="1"]');
    assert(decide, 'the buyer sees the decide control');
    decide.click(); await flush();
    assert(toasts.indexOf(w.t('xExtApproved')) >= 0, 'extension approval is toasted');
    // escalate (seller, after a rejection)
    await signInAs(dom, SELLER, 'token-seller');
    w.extRequests = [{ id: 'ext-1', orderId: 'srv-ord-502', status: 'rejected', days: 5, reason: 'courier delay' }];
    await goOrders(dom);
    const esc = q(dom, '[data-extescalate="502"]');
    assert(esc, 'the seller sees the escalate control');
    typeText(dom, q(dom, '#ext-proof-502'), 'tracking receipt 123');
    esc.click(); await flush();
    assert(toasts.indexOf(w.t('xExtSupportQueue')) >= 0, 'escalation is toasted');
    dom.window.close();
  });

  // ---- Cluster AX (P1): 403 is terminal, never a success claim ------------
  await test('D6-04 admin sync of another seller listing never claims success on 403', async () => {
    const server = makeServer();
    server.extraRoutes = (u, method) => (u.pathname === '/api/listings' && method === 'POST' ? { status: 403, obj: { error: 'forbidden' } } : null);
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    w.profile.role = 'admin'; w.profile.piUsername = 'motasemhamed';
    const toasts = toastSpy(dom);
    const other = baseListing(UUID_A, { id: 201, sellerUid: BUYER, sellerName: 'Other Seller' });
    w.listings = [other];
    const before = listingJobs(dom).length;
    await w.admConfirmListingSync(other, 'admProdAdded');
    assert(toasts.indexOf(w.t('xSyncFailed')) >= 0, '403 is reported as a sync failure');
    assert(toasts.indexOf(w.t('admProdAdded')) < 0, '403 never claims the product was added');
    eq(listingJobs(dom).length, before, '403 is terminal: never queued for retry');
    dom.window.close();
  });

  // ---- Cluster AC (P1): counts --------------------------------------------
  await test('D8-09 dashboard labels this-device counts and breaks listings down by state', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [
      baseListing(UUID_A, { id: 201, title: 'Live Item' }),
      baseListing(UUID_B, { id: 202, title: 'Pending Item', reviewStatus: 'pending' }),
      baseListing(UUID_C, { id: 203, title: 'Expired Item', expiresAt: Date.now() - 1000 }),
      baseListing(UUID_D, { id: 204, title: 'Sold Item', sold: true }),
    ];
    await signInAs(dom, SELLER, 'token-seller');
    await goDashboard(dom);
    const text = dom.window.document.body.textContent;
    assert(text.indexOf(w.t('xViews') + ' (' + w.t('xThisDevice') + ')') >= 0, 'views are labelled this-device');
    assert(text.indexOf(w.t('xWatchers') + ' (' + w.t('xThisDevice') + ')') >= 0, 'watchers are labelled this-device');
    assert(text.indexOf(w.t('xLiveLbl') + ': 1') >= 0, 'one live listing counted');
    assert(text.indexOf(w.t('xPendingReview') + ': 1') >= 0, 'one pending listing counted');
    assert(text.indexOf(w.t('xExpiredLbl') + ': 1') >= 0, 'one expired listing counted');
    assert(text.indexOf(w.t('xSoldLbl') + ': 1') >= 0, 'one sold listing counted');
    dom.window.close();
  });

  await test('D8-10 header/profile counts use live ids only and pull never drops synced ids', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201 })];
    await signInAs(dom, SELLER, 'token-seller');
    w.wishlistIds = [201, 999]; w.savedIds = [999]; w.historyIds = [201, 999]; w.compareIds = [999];
    w.cartItems = { 201: 1, 999: 2 };
    eq(w.liveIdCount([201, 999]), 1, 'liveIdCount ignores dead ids');
    eq(w.cartCount(), 1, 'cartCount ignores dead ids');
    /* A pull must NOT drop ids that are absent from local listings: they
       may be live server listings this device never loaded (feed is
       LIMIT 50) or server-synced entries from another phone — pruning
       them dropped live entries (sync-center UI c/d regression). The
       collections stay whole; only the displayed counts filter. */
    await w.fetchServerListings(); await flush();
    eq(w.wishlistIds.join(','), '201,999', 'an unresolvable wishlist id survives a pull');
    eq(w.savedIds.join(','), '999', 'an unresolvable saved id survives a pull');
    eq(w.cartItems[999], 2, 'an unresolvable cart id survives a pull');
    eq(w.cartItems[201], 1, 'a live cart id is untouched');
    eq(w.liveIdCount(w.wishlistIds), 1, 'the displayed count still filters to live ids');
    // sidebar badge shows the live count
    w.openSidebar(); await flush();
    const badge = q(dom, 'button[data-acc="wishlist"] .cnt');
    assert(badge && badge.textContent.trim() === '1', 'sidebar wishlist badge counts live ids only');
    dom.window.close();
  });

  await test('D8-11 zero deals is "—" never 100%; rating cache never holds a failure', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    const UID_ZERO = 'd1111111-1111-4111-8111-111111111111';
    const UID_TWO = 'd2222222-2222-4222-8222-222222222222';
    w.listings = [
      baseListing(UUID_A, { id: 201, title: 'Zero Item', sellerName: 'Zero Deals', sellerUid: UID_ZERO }),
      baseListing(UUID_B, { id: 202, title: 'Two Item', sellerName: 'Two Deals', sellerUid: UID_TWO }),
    ];
    w.orders = [
      baseOrder(501, { listingId: 202, listingTitle: 'Two Item', status: 'released', buyerName: 'Someone', sellerName: 'Two Deals' }),
      baseOrder(502, { listingId: 202, listingTitle: 'Two Item', status: 'released', buyerName: 'Someone Else', sellerName: 'Two Deals' }),
    ];
    await signInAs(dom, SELLER, 'token-seller');
    eq(w.userRate({ deals: 0, successful: 0, disputed: 0 }), null, 'zero deals has no rate');
    eq(w.userRate({ deals: 4, successful: 3, disputed: 0 }), 75, 'a real rate still computes');
    eq(w.classifyUser({ deals: 0, successful: 0, disputed: 0 }).key, 'tierHesitant', 'zero deals is hesitant, never dispute-history');
    const dir = w.userDirectory();
    const names = dir.map((u) => u.name);
    assert(names.indexOf('Two Deals') < names.indexOf('Zero Deals'), 'zero-deal users sort last, got: ' + JSON.stringify(names));
    // admin users tab: the zero-deal card shows "—", not "100%"
    await openAdminTab(dom, 'users');
    const cards = qa(dom, 'section.admcard');
    const zero = cards.find((c) => { const h = c.querySelector('h3'); return h && h.textContent.trim() === 'Zero Deals'; });
    assert(zero, 'the zero-deal user card renders');
    assert(zero.textContent.indexOf('—') >= 0 && zero.textContent.indexOf('100%') < 0, 'zero deals shows "—", not "100%"');
    // failures are never cached
    const UID_X = 'd3333333-3333-4333-8333-333333333333';
    server.extraRoutes = (u, method) => (u.pathname === '/api/ratings' && method === 'GET' ? { status: 500, obj: { error: 'boom' } } : null);
    eq(await w.fetchRatingProfile(UID_X), null, 'a failed fetch returns null');
    eq(w.ratingProfileCache[UID_X], undefined, 'a failed fetch is not cached');
    // success caches, and a pull clears it
    server.extraRoutes = (u, method) => (u.pathname === '/api/ratings' && method === 'GET' ? { status: 200, obj: { ok: true, profile: { deals: 2, successful: 2 } } } : null);
    const prof = await w.fetchRatingProfile(UID_X);
    assert(prof && prof.deals === 2, 'a real profile is returned');
    assert(w.ratingProfileCache[UID_X], 'a real profile is cached');
    await w.syncPullAll();
    eq(w.ratingProfileCache[UID_X], undefined, 'a pull clears the rating cache');
    dom.window.close();
  });

  await test('D8-16 photo results use the same visibility predicate as the feed', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    const live = baseListing(UUID_A, { id: 201, title: 'Live Item' });
    const sold = baseListing(UUID_B, { id: 202, title: 'Sold Item', sold: true });
    const sunset = baseListing(UUID_C, { id: 203, title: 'Sunset Item', hasVideo: false, videoUrl: null, createdAt: Date.now() - 40 * 86400000 });
    const hidden = baseListing(UUID_D, { id: 204, title: 'Hidden Item', hidden: true });
    w.listings = [live, sold, sunset, hidden];
    await signInAs(dom, SELLER, 'token-seller');
    w.homeState.imgMatchIds = [201, 202, 203, 204];
    const ids = w.filteredListings().map((l) => l.id);
    eq(JSON.stringify(ids), JSON.stringify([201]), 'photo results keep only the visible listing');
    eq(w.listingVisibleInStore(sold), false, 'sold is not visible');
    eq(w.listingVisibleInStore(sunset), false, 'sunset is not visible');
    eq(w.listingVisibleInStore(hidden), false, 'hidden is not visible');
    eq(w.listingVisibleInStore(live), true, 'live is visible');
    dom.window.close();
  });

  await test('D8-18 shop live count excludes sold/hidden/sunset listings', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [
      baseListing(UUID_A, { id: 201, title: 'Live Item' }),
      baseListing(UUID_B, { id: 202, title: 'Sold Item', sold: true }),
      baseListing(UUID_C, { id: 203, title: 'Hidden Item', hidden: true }),
      baseListing(UUID_D, { id: 204, title: 'Sunset Item', hasVideo: false, videoUrl: null, createdAt: Date.now() - 40 * 86400000 }),
    ];
    await signInAs(dom, SELLER, 'token-seller');
    w.setView({ name: 'shop', seller: 'Seller One' }); await flush();
    const text = dom.window.document.body.textContent;
    assert(text.indexOf(w.t('xShopListings') + ' (1)') >= 0, 'shop shows live (1)');
    assert(text.indexOf('Sold Item') < 0, 'sold listing not in the shop grid');
    assert(text.indexOf('Hidden Item') < 0, 'hidden listing not in the shop grid');
    assert(text.indexOf('Sunset Item') < 0, 'sunset listing not in the shop grid');
    dom.window.close();
  });

  // ---- Cluster AD (P1): sync state honesty --------------------------------
  await test('D8-13 sign-out quarantines the outbox; settings never hardcodes synced; offline/syncing have own labels', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    // seed a queued job for this user, then sign out
    w.syncEnqueue({ kind: 'listing', collection: 'listings', key: UUID_A, body: { uuid: UUID_A } });
    assert(w.__syncCenter.outbox().length >= 1, 'a job is queued before sign-out');
    w.signOut(); await flush();
    eq(w.__syncCenter.outbox().filter((j) => j.uid === SELLER).length, 0, 'the signed-out user jobs leave with them');
    eq(w.__syncCenter.status(), 'synced', 'status resets on sign-out');
    // settings renders only via syncRenderStatus
    await signInAs(dom, SELLER, 'token-seller');
    dom.window.document.getElementById('appshell').style.display = '';
    w.setView({ name: 'settings' }); await flush();
    const sec = q(dom, '#syncSectionStatus');
    assert(sec, 'settings sync section renders');
    eq(sec.textContent, w.syncStatusLabel(), 'settings shows the live label, never a hardcoded one');
    w.syncSetStatus('offline'); await flush();
    assert(q(dom, '#syncSectionStatus').textContent.indexOf(w.t('admOffline')) >= 0, 'offline says offline');
    w.syncSetStatus('syncing'); await flush();
    eq(q(dom, '#syncSectionStatus').textContent, w.t('xSyncing'), 'syncing has its own label');
    dom.window.close();
  });

  // ---- Cluster AF (P1): notifications + alerts ----------------------------
  await test('D8-17 dead notifications retire on pull; alerts cover server listings; price-watch baseline persists', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [baseListing(UUID_A, { id: 201, title: 'Live Item' })];
    w.serverListings = [{ id: -5, uuid: UUID_B, title: 'Server Camera', description: 'A server listing', category: 'electronics', condition: 'used', pricePi: 10, sellerName: 'Other Seller', sellerUid: BUYER, imageUrl: PHOTO, videoUrl: VIDEO, createdAt: Date.now() - 86400000 }];
    w.notifs = [
      { id: 1, type: 'match', text: 'dead', listingId: 999, at: Date.now(), read: false },
      { id: 2, type: 'match', text: 'server', listingId: -5, at: Date.now(), read: false },
      { id: 3, type: 'match', text: 'live', listingId: 201, at: Date.now(), read: false },
    ];
    eq(w.pruneDeadNotifs(), 1, 'one dead notification pruned');
    eq(w.notifs.map((n) => n.id).join(','), '2,3', 'the dead positive id retires, the negative id stays');
    // saved-search alert fires for a server listing
    w.savedSearches = [{ id: 1, q: 'Camera', category: '', condition: '', gov: '', at: Date.now() }];
    w.notifs = [];
    w.runAlertChecks();
    assert(w.notifs.some((n) => n.type === 'match' && n.listingId === -5), 'a saved search matches the server listing');
    // price-watch baseline survives a reload
    w.wishlistIds = [201];
    w.wishlistPriceWatch = { 201: 12 };
    w.savePriceWatch();
    w.wishlistPriceWatch = {};
    w.loadPriceWatch();
    eq(w.wishlistPriceWatch[201], 12, 'the baseline is restored from storage');
    dom.window.close();
  });

  // ---- Cluster AG (P1): verification documents -----------------------------
  await test('D4-08 verification requires ID photo + selfie; admin row shows the documents', async () => {
    const server = makeServer();
    server.extraRoutes = function (u, method, body) {
      if (u.pathname === '/api/payments/admin' && method === 'POST' && body && body.action === 'verification-submit') return { status: 200, obj: { ok: true } };
      if (u.pathname === '/api/payments/admin' && method === 'POST' && body && body.action === 'verification-queue') {
        return { status: 200, obj: { ok: true, verifications: [{ id: 1, username: 'seller1', idName: 'Seller One', idNumberLast4: '7890', idPhotoRef: 'https://store123.private.blob.vercel-storage.com/id.jpg', selfieRef: 'https://store123.private.blob.vercel-storage.com/selfie.jpg', videoRef: '', submittedAt: new Date().toISOString(), status: 'pending' }] } };
      }
      return null;
    };
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    w.setView({ name: 'profile' }); await flush();
    // PR #64: an OPTIONAL verification video input exists; ID photo +
    // selfie are the required documents, consent is the first gate.
    assert(q(dom, '#vf-video'), 'optional verification video input exists (PR #64)');
    const files = qa(dom, '#vf-idphoto, #vf-selfie');
    eq(files.length, 2, 'exactly two required document inputs: ID photo + selfie');
    typeText(dom, q(dom, '#vf-name'), 'Seller One');
    typeText(dom, q(dom, '#vf-num'), '1234567890');
    q(dom, '#vf-submit').click(); await flush();
    let err = q(dom, '#vf-err');
    assert(err && err.style.display === 'block' && err.textContent.indexOf(w.t('xVerifyConsentRequired')) >= 0, 'submit without consent is refused first');
    checkBox(dom, q(dom, '#vf-consent'), true);
    q(dom, '#vf-submit').click(); await flush();
    err = q(dom, '#vf-err');
    assert(err && err.style.display === 'block' && err.textContent.indexOf(w.t('saveError')) >= 0, 'photo-less submit is refused');
    eq(w.verifyQueue.length, 0, 'nothing reaches the queue without documents');
    // with both photos the documents upload to Blob and the request is
    // submitted to the server; the local entry is metadata only.
    setFiles(dom, q(dom, '#vf-idphoto'), [photoFile(dom, 'id.jpg')]);
    setFiles(dom, q(dom, '#vf-selfie'), [photoFile(dom, 'selfie.jpg')]);
    q(dom, '#vf-submit').click();
    await waitFor(dom, () => w.verifyQueue.length === 1, 'verification request queued');
    assert(w.verifyQueue[0].server === true, 'queue entry is the server-backed fallback');
    assert(!w.verifyQueue[0].idPhoto && !w.verifyQueue[0].selfie, 'no document data URLs stored on this device (PR #64)');
    const submit = server.calls.filter((c) => c.body && c.body.action === 'verification-submit')[0];
    assert(submit && submit.body.consent === true, 'verification-submit carries explicit consent');
    assert(submit.body.idPhotoRef.indexOf('.blob.vercel-storage.com/') >= 0 && submit.body.selfieRef.indexOf('.blob.vercel-storage.com/') >= 0, 'submit carries Blob refs, not data URLs');
    // the admin row renders both documents from the server queue
    await openAdminTab(dom, 'verify');
    await flush();
    const imgs = qa(dom, 'img[src*=".blob.vercel-storage.com/"]');
    assert(imgs.length >= 2, 'admin sees the ID photo + selfie thumbnails');
    dom.window.close();
  });
}

// ---------------------------------------------------------------------------
// Postgres section — WAVE 3 server tests against the real API code.
// Skips cleanly when TEST_DATABASE_URL is not set (same guards as
// test_release_dispute_fix.js). Run with:
//   TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/jiro_test_sync" TEST_ALLOW_NON_NEON=1 node test_audit_sweep.js
// ---------------------------------------------------------------------------
const W3 = {
  SELLER: 'd1111111-1111-4111-8111-111111111111',
  BUYER: 'd2222222-2222-4222-8222-222222222222',
  ADMIN: 'd3333333-3333-4333-8333-333333333333',
  UNVER: 'd4444444-4444-4444-8444-444444444444',
  OTHER: 'd5555555-5555-4555-8555-555555555555',
  L_X: 'e1111111-1111-4111-8111-111111111111',
  L_Y: 'e2222222-2222-4222-8222-222222222222',
  L_AB: 'e3333333-3333-4333-8333-333333333333',
  L_CAP: 'e4444444-4444-4444-8444-444444444444',
  O_X: 'f1111111-1111-4111-8111-111111111111',
  O_S1: 'f2222222-2222-4222-8222-222222222222',
  O_S2: 'f3333333-3333-4333-8333-333333333333',
  O_Z: 'f4444444-4444-4444-8444-444444444444',
  O_CAP: 'f5555555-5555-4555-8555-555555555555',
  O_AT: 'f6666666-6666-4666-8666-666666666666',
  D_Z: 'e5555555-5555-4555-8555-555555555555',
  SORD_X: 'c1111111-1111-4111-8111-111111111111',
  SORD_S1: 'c2222222-2222-4222-8222-222222222222',
  SORD_S2: 'c3333333-3333-4333-8333-333333333333',
  SORD_Z: 'c4444444-4444-4444-8444-444444444444',
  SORD_CAP: 'c5555555-5555-4555-8555-555555555555',
  SORD_AT: 'c6666666-6666-4666-8666-666666666666',
};
const W3_TOKENS = {
  'token-seller': { uid: W3.SELLER, username: 'sellerone' },
  'token-buyer': { uid: W3.BUYER, username: 'buyerone' },
  'token-admin': { uid: W3.ADMIN, username: 'motasemhamed' },
  'token-unver': { uid: W3.UNVER, username: 'unverone' },
  'token-other': { uid: W3.OTHER, username: 'otherone' },
};
let w3Seq = 0;
function w3uuid() {
  // Fresh deterministic uuids for listing POSTs (each POST needs its own id).
  w3Seq++;
  const n = String(w3Seq).padStart(2, '0');
  return 'a' + n + '00000-0000-4000-8000-0000000000' + n;
}

async function runPostgresSection() {
  const TEST_URL = process.env.TEST_DATABASE_URL;
  if (!TEST_URL) { console.log('SKIP  Postgres section: TEST_DATABASE_URL is not set.'); skipped++; return; }
  if (TEST_URL.indexOf('neon.tech') === -1 && !process.env.TEST_ALLOW_NON_NEON) { console.log('SKIP  Postgres section: not a Neon URL and TEST_ALLOW_NON_NEON is not set.'); skipped++; return; }
  let pg;
  try { pg = require('pg'); }
  catch (e) {
    try { pg = require(__dirname + '/harness-deps/node_modules/pg'); }
    catch (e2) { console.log('SKIP  Postgres section: pg module not found.'); skipped++; return; }
  }
  const { Pool } = pg;
  const pool = new Pool({ connectionString: TEST_URL });
  process.env.DATABASE_URL = TEST_URL;
  process.env.PI_API_KEY = 'test-api-key';
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));

  // Fake _db.js with the identical shapes, backed by pg (test_release_dispute_fix.js).
  const realDb = require(SITE + '/api/payments/_db.js');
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
    payoutLedgerTotal: async (origPaymentId) => {
      const r = await pool.query('SELECT payout_ledger_total($1, $2) AS total', [origPaymentId, realDb.network()]);
      return Number((r.rows[0] && r.rows[0].total) || 0);
    },
    sellerTotalSalesDb: async (sellerUid) => {
      const r = await pool.query('SELECT seller_total_sales($1, $2) AS total', [sellerUid, realDb.network()]);
      return Number((r.rows[0] && r.rows[0].total) || 0);
    },
  };
  const dbPath = require.resolve(SITE + '/api/payments/_db.js');
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
  const lib = require(SITE + '/api/payments/_lib.js');
  lib.piGetMe = async (token) => W3_TOKENS[token] || null;
  const listingsHandler = require(SITE + '/api/listings.js');
  const ordersHandler = require(SITE + '/api/orders.js');
  const mineHandler = require(SITE + '/api/payments/mine.js');
  const releaseHandler = require(SITE + '/api/payments/release.js');
  const releaseDb = require(SITE + '/api/payments/_release.js');

  // Pi API stub: verifyUserPayment fetches the payment record via global
  // fetch (piGetPayment). Only the payments below exist; anything else is
  // a leak and throws.
  const W3_PI_PAYMENTS = {
    'pay-w3-verify': { identifier: 'pay-w3-verify', user_uid: W3.BUYER, direction: 'user_to_app', amount: 102.6, status: { developer_approved: true, transaction_verified: true, developer_completed: false } },
    'pay-w3-verify-y': { identifier: 'pay-w3-verify-y', user_uid: W3.BUYER, direction: 'user_to_app', amount: 112.8, status: { developer_approved: true, transaction_verified: true, developer_completed: false } },
  };
  const realFetch = global.fetch;
  function jsonOk(body) { return { ok: true, status: 200, json: async () => body }; }
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.indexOf('https://api.minepi.com/v2/payments/') === 0) {
      const id = decodeURIComponent(u.split('/payments/')[1].split('/')[0]);
      const p = W3_PI_PAYMENTS[id];
      return p ? jsonOk(p) : { ok: false, status: 404, json: async () => ({}) };
    }
    if (u === 'https://api.minepi.com/v2/me') {
      const tok = ((opts && opts.headers && opts.headers.Authorization) || '').replace(/^Bearer\s+/i, '');
      const me = W3_TOKENS[tok];
      return me ? jsonOk(me) : { ok: false, status: 401, json: async () => ({}) };
    }
    throw new Error('unexpected fetch: ' + u);
  };

  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.7.0.' + reqSeq }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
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
  async function callListings(token, body) {
    const req = fakeReq({ method: 'POST', token, body });
    const res = fakeRes();
    await listingsHandler(req, res);
    return res;
  }
  async function callOrdersGet(token, query) {
    const req = fakeReq({ method: 'GET', token, query });
    const res = fakeRes();
    await ordersHandler(req, res);
    return res;
  }
  async function callMine(token) {
    const req = fakeReq({ method: 'POST', token, body: {} });
    const res = fakeRes();
    await mineHandler(req, res);
    return res;
  }
  function listingBody(uuid, opts) {
    const o = opts || {};
    return {
      uuid, title: 'W3 Test Item',
      description: o.description !== undefined ? o.description : 'A test item',
      condition: 'used', category: o.category || 'electronics',
      defects: o.defects !== undefined ? o.defects : 'None',
      grade: o.grade !== undefined ? o.grade : 'good',
      pricePi: o.pricePi || 10, sellerUid: o.sellerUid,
      photos: ['data:image/jpeg;base64,/9j/4AAQ'],
      videoUrl: o.videoUrl || 'data:video/mp4;base64,AAAA',
      diagnosticUrl: o.diagnosticUrl || null,
      batteryHealth: o.batteryHealth, chargeCycles: o.chargeCycles,
      boostedUntil: o.boostedUntil, boostPaymentId: o.boostPaymentId,
    };
  }

  // ---- seed ---------------------------------------------------------------
  async function w3seed() {
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()),($5,$6,$7,$8,now()),($9,$10,$11,$12,now()),($13,$14,$15,$16,now()),($17,$18,$19,$20,now()) ON CONFLICT (pi_uid) DO NOTHING',
      [W3.SELLER, 'sellerone', 'Seller One', true, W3.BUYER, 'buyerone', 'Buyer One', false, W3.ADMIN, 'motasemhamed', 'Owner', false, W3.UNVER, 'unverone', 'Unverified One', false, W3.OTHER, 'otherone', 'Other One', false]);
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      await pool.query("INSERT INTO listings (id, seller_uid, title, description, condition, category, defects, grade, price_pi, display_price_pi, status, is_demo, legacy_stub, has_video, network, created_at) VALUES ($1,$2,'Test Camera','A used camera','used','electronics','Scratch on body','good',100,102,'active',false,false,true,'testnet',now()),($3,$4,'Test Laptop','A used laptop','used','electronics','Battery wear','good',110,112.2,'active',false,false,true,'testnet',now()),($5,$6,'Test Phone','A used phone','used','phones','Minor scuffs','good',10,10.2,'active',false,false,true,'testnet',now()),($7,$8,'Cap Seed Item','Seed listing','used','electronics','None','good',100,102,'active',false,false,true,'testnet',now()) ON CONFLICT (id) DO NOTHING",
        [W3.L_X, W3.SELLER, W3.L_Y, W3.SELLER, W3.L_AB, W3.SELLER, W3.L_CAP, W3.UNVER]);
      await pool.query("INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'photo',$2,$3) ON CONFLICT DO NOTHING", [W3.L_AB, 'data:image/jpeg;base64,/9j/4AAQ', W3.SELLER]);
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
    // Orders: cap seed (released, 195 seller share), two dispute_open,
    // one escrow_paid (dispute pull), one delivered (AT).
    await pool.query("INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, delivery_method, network, pi_payment_id, amount_total_pi, amount_seller_pi, shipping_pi, buyer_fee_pi, insurance_pi, discount_pi) VALUES ($1,$2,$3,$4,$5,'released','ship','testnet','pay-w3-cap',199.5,195,0.6,3.9,0,0) ON CONFLICT (id) DO NOTHING",
      [W3.O_CAP, W3.SORD_CAP, W3.BUYER, W3.UNVER, W3.L_CAP]);
    await pool.query("INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, delivery_method, network, pi_payment_id, amount_total_pi, amount_seller_pi, shipping_pi, buyer_fee_pi, insurance_pi, discount_pi) VALUES ($1,$2,$3,$4,$5,'dispute_open','ship','testnet','pay-w3-s1',102.6,98,0.6,2,0,0) ON CONFLICT (id) DO NOTHING",
      [W3.O_S1, W3.SORD_S1, W3.BUYER, W3.SELLER, W3.L_X]);
    await pool.query("INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, delivery_method, network, pi_payment_id, amount_total_pi, amount_seller_pi, shipping_pi, buyer_fee_pi, insurance_pi, discount_pi) VALUES ($1,$2,$3,$4,$5,'dispute_open','ship','testnet','test-seed:w3-s2',102.6,98,0.6,2,0,0) ON CONFLICT (id) DO NOTHING",
      [W3.O_S2, W3.SORD_S2, W3.BUYER, W3.SELLER, W3.L_X]);
    await pool.query("INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, delivery_method, network, pi_payment_id, amount_total_pi, amount_seller_pi, shipping_pi, buyer_fee_pi, insurance_pi, discount_pi) VALUES ($1,$2,$3,$4,$5,'escrow_paid','ship','testnet','pay-w3-z',102.6,98,0.6,2,0,0) ON CONFLICT (id) DO NOTHING",
      [W3.O_Z, W3.SORD_Z, W3.BUYER, W3.SELLER, W3.L_X]);
    await pool.query("INSERT INTO orders (id, server_order_id, buyer_uid, seller_uid, listing_id, status, delivery_method, network, pi_payment_id, amount_total_pi, amount_seller_pi, shipping_pi, buyer_fee_pi, insurance_pi, discount_pi, delivered_at, release_at) VALUES ($1,$2,$3,$4,$5,'delivered','ship','testnet','test-seed:w3-at',102.6,98,0.6,2,0,0,now() - interval '2 hours', now() - interval '1 hour') ON CONFLICT (id) DO NOTHING",
      [W3.O_AT, W3.SORD_AT, W3.BUYER, W3.SELLER, W3.L_X]);
    await pool.query("INSERT INTO disputes (id, order_id, opened_by_uid, reason, description, status, deadline_at) VALUES ($1,$2,$3,'Damaged','Arrived broken','open',now() + interval '72 hours'),('e6666666-6666-4666-8666-666666666666',$4,$3,'Not as described','Wrong item','open',now() + interval '72 hours') ON CONFLICT (id) DO NOTHING",
      [W3.D_Z, W3.O_Z, W3.BUYER, W3.O_S2]);
    await pool.query("INSERT INTO dispute_evidence (dispute_id, kind, storage_ref, uploaded_by_uid) VALUES ($1,'photo','data:image/jpeg;base64,/9j/4AAQ',$2),($1,'video','data:video/mp4;base64,AAAA',$2) ON CONFLICT DO NOTHING",
      [W3.D_Z, W3.BUYER]);
    await pool.query("INSERT INTO payments (pi_payment_id, network, payer_uid, amount_pi, status, order_payload, completed_at) VALUES ('pay-w3-boost','testnet',$1,2.5,'completed',$2::jsonb,now()),('pay-w3-mine','testnet',$3,102.6,'completed',$4::jsonb,now()) ON CONFLICT (pi_payment_id) DO NOTHING",
      [W3.SELLER, JSON.stringify({ boost: true, listingId: W3.L_AB }), W3.BUYER, JSON.stringify({ listingId: W3.L_X, sellerUid: W3.SELLER, displayPrice: 102 })]);
  }
  async function w3clean() {
    const oids = [W3.O_X, W3.O_S1, W3.O_S2, W3.O_Z, W3.O_CAP, W3.O_AT];
    const lids = [W3.L_X, W3.L_Y, W3.L_AB, W3.L_CAP];
    // The media gate fires on listing_media DELETE too — disable it for
    // the sweep, exactly like the seed does, and keep going per statement
    // so one leftover never aborts the rest of the cleanup.
    await pool.query('ALTER TABLE listings DISABLE TRIGGER trg_listings_media_gate');
    try {
      const stmts = [
        // The X test's order gets a random id (only its pi_payment_id is
        // fixed), so its children are swept by payment id first.
        ["DELETE FROM escrow_events WHERE order_id IN (SELECT id FROM orders WHERE pi_payment_id = 'pay-w3-x')", []],
        ["DELETE FROM order_events WHERE order_id IN (SELECT id FROM orders WHERE pi_payment_id = 'pay-w3-x')", []],
        ["DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE pi_payment_id = 'pay-w3-x')", []],
        ["DELETE FROM payouts WHERE order_id IN (SELECT id FROM orders WHERE pi_payment_id = 'pay-w3-x')", []],
        ["DELETE FROM orders WHERE pi_payment_id = 'pay-w3-x'", []],
        ['DELETE FROM escrow_events WHERE order_id = ANY($1)', [oids]],
        ['DELETE FROM order_events WHERE order_id = ANY($1)', [oids]],
        ['DELETE FROM order_items WHERE order_id = ANY($1)', [oids]],
        ['DELETE FROM payouts WHERE order_id = ANY($1)', [oids]],
        ['DELETE FROM dispute_evidence WHERE dispute_id = $1', [W3.D_Z]],
        ["DELETE FROM disputes WHERE id IN ($1,'e6666666-6666-4666-8666-666666666666')", [W3.D_Z]],
        ['DELETE FROM orders WHERE id = ANY($1)', [oids]],
        ['DELETE FROM listing_media WHERE listing_id = ANY($1)', [lids]],
        ['DELETE FROM listings WHERE id = ANY($1)', [lids]],
        ['DELETE FROM listing_media WHERE listing_id IN (SELECT id FROM listings WHERE seller_uid = ANY($1))', [[W3.SELLER, W3.UNVER]]],
        ['DELETE FROM listings WHERE seller_uid = ANY($1)', [[W3.SELLER, W3.UNVER]]],
        ["DELETE FROM payments WHERE pi_payment_id IN ('pay-w3-boost','pay-w3-mine')", []],
        ['DELETE FROM users WHERE pi_uid = ANY($1)', [[W3.SELLER, W3.BUYER, W3.ADMIN, W3.UNVER, W3.OTHER]]],
      ];
      for (const [sql, params] of stmts) {
        try { await pool.query(sql, params); }
        catch (e) { console.log('W3 cleanup warning:', sql.slice(0, 60), String((e && e.message) || e)); }
      }
    } finally {
      await pool.query('ALTER TABLE listings ENABLE TRIGGER trg_listings_media_gate');
    }
  }

  try {
    try {
      await w3seed();
    } catch (seedErr) {
      // A seed failure is a counted failure, not a process crash.
      failed++;
      failures.push('W3 seed: ' + String((seedErr && seedErr.message) || seedErr));
      console.log('FAIL  W3 seed: ' + String((seedErr && seedErr.message) || seedErr));
      return;
    }

    // ---- Cluster A (P0): the 4.2M-char cap -------------------------------
    await test('D3-01 listing POST accepts a 4.1M-char video and rejects 4.3M', async () => {
      const big41 = 'data:video/mp4;base64,' + 'A'.repeat(4100000 - 22);
      const r1 = await callListings('token-seller', listingBody(w3uuid(), { sellerUid: W3.SELLER, videoUrl: big41 }));
      eq(r1.statusCode, 200, 'a 4.1M-char video (a ~3 MiB video) posts — the old 3M cap 400d it');
      const big43 = 'data:video/mp4;base64,' + 'A'.repeat(4300000 - 22);
      const r2 = await callListings('token-seller', listingBody(w3uuid(), { sellerUid: W3.SELLER, videoUrl: big43 }));
      eq(r2.statusCode, 400, 'a 4.3M-char video is rejected');
      eq(r2.body && r2.body.error, 'bad_media', 'the rejection is bad_media');
    });

    // ---- D4-03 (P1): publish rules enforced server-side -------------------
    await test('D4-03 listing POST rejects missing description/defects/grade', async () => {
      const r1 = await callListings('token-seller', listingBody(w3uuid(), { sellerUid: W3.SELLER, description: '' }));
      eq(r1.statusCode, 400, 'missing description is rejected');
      const r2 = await callListings('token-seller', listingBody(w3uuid(), { sellerUid: W3.SELLER, defects: '' }));
      eq(r2.statusCode, 400, 'missing defects is rejected');
      const r3 = await callListings('token-seller', listingBody(w3uuid(), { sellerUid: W3.SELLER, grade: 'mint' }));
      eq(r3.statusCode, 400, 'an unknown grade is rejected');
      // A missing grade takes the client default instead of 400ing (the
      // pre-existing API contract accepts grade-less publishes).
      const noGradeId = w3uuid();
      const noGradeBody = listingBody(noGradeId, { sellerUid: W3.SELLER });
      delete noGradeBody.grade;
      const r4 = await callListings('token-seller', noGradeBody);
      eq(r4.statusCode, 200, 'a missing grade posts with the client default');
      const row = await pool.query('SELECT grade FROM listings WHERE id = $1', [noGradeId]);
      eq(row.rows[0].grade, 'good', 'the stored grade is the default good');
    });
    await test('D4-03 listing POST requires battery + diagnostic for a used phone', async () => {
      const r1 = await callListings('token-seller', listingBody(w3uuid(), { sellerUid: W3.SELLER, category: 'phones' }));
      eq(r1.statusCode, 400, 'a used phone without battery is rejected');
      const r2 = await callListings('token-seller', listingBody(w3uuid(), { sellerUid: W3.SELLER, category: 'phones', batteryHealth: 90, chargeCycles: 120 }));
      eq(r2.statusCode, 400, 'a used phone without a diagnostic is rejected');
      const r3 = await callListings('token-seller', listingBody(w3uuid(), { sellerUid: W3.SELLER, category: 'phones', batteryHealth: 90, chargeCycles: 120, diagnosticUrl: 'data:application/pdf;base64,xxx' }));
      eq(r3.statusCode, 200, 'a used phone with battery + diagnostic posts');
    });
    await test('D4-03 listing POST enforces the 200 Pi unverified-seller cap', async () => {
      const r1 = await callListings('token-unver', listingBody(w3uuid(), { sellerUid: W3.UNVER, pricePi: 10 }));
      eq(r1.statusCode, 422, '195 + 10 exceeds the 200 cap');
      eq(r1.body && r1.body.error, 'cap_exceeded', 'the rejection is cap_exceeded');
      const r2 = await callListings('token-unver', listingBody(w3uuid(), { sellerUid: W3.UNVER, pricePi: 5 }));
      eq(r2.statusCode, 200, '195 + 5 is exactly 200 and posts');
    });

    // ---- Cluster AB (P1): the boost persists + serves ---------------------
    await test('D8-20 listing POST persists boosted_until on proof, and the feed serves it', async () => {
      const bu = Date.now() + 3 * 86400000;
      const r1 = await callListings('token-seller', listingBody(W3.L_AB, { sellerUid: W3.SELLER, boostedUntil: bu, boostPaymentId: 'pay-w3-boost' }));
      eq(r1.statusCode, 200, 'the boost POST succeeds');
      const row1 = await pool.query('SELECT boosted_until FROM listings WHERE id = $1', [W3.L_AB]);
      assert(row1.rows[0] && row1.rows[0].boosted_until, 'boosted_until is stored');
      eq(new Date(row1.rows[0].boosted_until).getTime(), bu, 'the stored boost matches the paid boost');
      // A re-sync without proof leaves the stored value untouched.
      const r2 = await callListings('token-seller', listingBody(W3.L_AB, { sellerUid: W3.SELLER, boostedUntil: Date.now() + 86400000 }));
      eq(r2.statusCode, 200, 'a proof-less re-sync still succeeds');
      const row2 = await pool.query('SELECT boosted_until FROM listings WHERE id = $1', [W3.L_AB]);
      eq(new Date(row2.rows[0].boosted_until).getTime(), bu, 'the proof-less re-sync does not move or clear the boost');
      // The feed serves it.
      const req = fakeReq({ method: 'GET', token: null, query: {} });
      const res = fakeRes();
      await listingsHandler(req, res);
      eq(res.statusCode, 200, 'the feed GET succeeds');
      const fed = (res.body && res.body.listings || []).filter((x) => x.uuid === W3.L_AB || x.id === W3.L_AB)[0];
      assert(fed, 'the boosted listing is in the feed');
      assert(fed.boostedUntil, 'the feed row carries boostedUntil');
      eq(new Date(fed.boostedUntil).getTime(), bu, 'the feed boost matches the paid boost');
    });

    // ---- Cluster X (P0): a sold listing is sold server-side ---------------
    await test('D8-01 dbCreateOrderRecord marks the listing sold; a second purchase is listing_sold', async () => {
      const rec = await lib.dbCreateOrderRecord('pay-w3-x', W3.BUYER, { listingId: W3.L_X, sellerUid: W3.SELLER, displayPrice: 102, shipping: 0.6, method: 'shipping' }, 102.6, W3.SORD_X);
      assert(rec && rec.orderId, 'the order record is created');
      const row = await pool.query("SELECT status FROM listings WHERE id = $1", [W3.L_X]);
      eq(row.rows[0].status, 'sold', 'the listing row is sold in the same transaction as the order');
      const sig = lib.signListingPrice('test-api-key', 'listing', W3.L_X, 102, W3.SELLER);
      const v = await lib.verifyUserPayment('test-api-key', { uid: W3.BUYER }, 'pay-w3-verify', { order: { listingId: W3.L_X, sellerUid: W3.SELLER, displayPrice: 102, priceSig: sig, shipping: 0.6, method: 'shipping' } });
      eq(v.ok, false, 'a second purchase of the sold listing is rejected');
      eq(v.code, 'listing_sold', 'the rejection is the distinct listing_sold code');
    });

    // ---- Cluster Y (P1): a stale signed price is rejected -----------------
    await test('D8-15 verifyUserPayment rejects a stale signed price, and skips agreed offers', async () => {
      // L_Y is priced 112.2 on the server; the buyer signed 102 earlier.
      const staleSig = lib.signListingPrice('test-api-key', 'listing', W3.L_Y, 102, W3.SELLER);
      const v1 = await lib.verifyUserPayment('test-api-key', { uid: W3.BUYER }, 'pay-w3-verify', { order: { listingId: W3.L_Y, sellerUid: W3.SELLER, displayPrice: 102, priceSig: staleSig, shipping: 0.6, method: 'shipping' } });
      eq(v1.ok, false, 'the stale-price purchase is rejected');
      eq(v1.code, 'listing_price_changed', 'the rejection is listing_price_changed');
      // An agreed offer at the same stale price is negotiated, not the listing price.
      const agreedSig = lib.signListingPrice('test-api-key', 'agreed', W3.L_Y, 102, W3.SELLER);
      const v2 = await lib.verifyUserPayment('test-api-key', { uid: W3.BUYER }, 'pay-w3-verify', { order: { listingId: W3.L_Y, sellerUid: W3.SELLER, displayPrice: 102, priceSigKind: 'agreed', priceSig: agreedSig, shipping: 0.6, method: 'shipping' } });
      eq(v2.ok, true, 'an agreed offer at a negotiated price is NOT rejected for price');
      // Control: the current price verifies.
      const curSig = lib.signListingPrice('test-api-key', 'listing', W3.L_Y, 112.2, W3.SELLER);
      const v3 = await lib.verifyUserPayment('test-api-key', { uid: W3.BUYER }, 'pay-w3-verify-y', { order: { listingId: W3.L_Y, sellerUid: W3.SELLER, displayPrice: 112.2, priceSig: curSig, shipping: 0.6, method: 'shipping' } });
      eq(v3.ok, true, 'a purchase at the current server price verifies');
    });

    // ---- Cluster S (P0): the actor probe fires before any Pi call ---------
    await test('D6-01 executeDbPayout refuses a buyer release from dispute_open without calling Pi', async () => {
      let payCalls = 0;
      const stubPay = async () => { payCalls++; return { paymentId: 'pay-should-not-exist', txid: 'tx-should-not-exist' }; };
      const r = await releaseDb.executeDbPayout({
        serverOrderId: W3.SORD_S1, kind: 'release', amount: 98, recipientUid: W3.SELLER,
        memo: 'Jiro release: W3', listingId: W3.L_X, toStatus: 'released',
        actorUid: W3.BUYER, actorRole: 'buyer', pay: stubPay,
      });
      eq(r.outcome, 'failed', 'the buyer release from an open dispute fails');
      eq(r.reason, 'invalid_actor', 'the failure is the actor probe, not a Pi error');
      eq(payCalls, 0, 'no Pi payment was attempted — the probe fires before Step 2');
      const row = await pool.query('SELECT status FROM orders WHERE id = $1', [W3.O_S1]);
      eq(row.rows[0].status, 'dispute_open', 'the order stays in dispute_open');
      const pay = await pool.query("SELECT pi_payment_id, txid FROM payouts WHERE order_id = $1 AND kind = 'release'", [W3.O_S1]);
      assert(pay.rows.length >= 1, 'the refused attempt is recorded as a payout row');
      eq(pay.rows[0].pi_payment_id, null, 'the recorded row carries no Pi payment id (no money moved)');
      eq(pay.rows[0].txid, null, 'the recorded row carries no txid');
      // Positive control: the admin CAN release the same dispute (dry run).
      const r2 = await releaseDb.executeDbPayout({
        serverOrderId: W3.SORD_S2, kind: 'release', amount: 98, recipientUid: W3.SELLER,
        memo: 'Jiro release: W3', listingId: W3.L_X, toStatus: 'released',
        actorUid: W3.ADMIN, actorRole: 'admin', pay: stubPay,
      });
      eq(r2.outcome, 'released', 'an admin release from the same dispute completes (dry run — the outcome is the target status)');
      const row2 = await pool.query('SELECT status FROM orders WHERE id = $1', [W3.O_S2]);
      eq(row2.rows[0].status, 'released', 'the admin release transitions the order');
    });

    // ---- Cluster Z (P1): the dispute pull ---------------------------------
    await test('D8-14 GET /api/orders?disputes=1 returns the dispute to buyer/admin, not to others', async () => {
      const rBuyer = await callOrdersGet('token-buyer', { disputes: '1' });
      eq(rBuyer.statusCode, 200, 'the buyer pull succeeds');
      const mine = (rBuyer.body && rBuyer.body.disputes || []).filter((d) => d.id === W3.D_Z)[0];
      assert(mine, 'the buyer sees the dispute on their order');
      eq(mine.status, 'open', 'the dispute is open');
      /* PR #44 (K5): the list carries evidence METADATA only — the bytes
         ride with the per-dispute detail read, not the list. */
      eq(mine.evidencePhotoCount, 1, 'the list carries the photo count, not the bytes');
      eq(mine.evidenceHasVideo, true, 'the list flags the video, not the bytes');
      assert(!('evidencePhotos' in mine), 'the list carries no photo bytes');
      assert(!('evidenceVideo' in mine), 'the list carries no video bytes');
      const rDetail = await callOrdersGet('token-buyer', { dispute: W3.D_Z });
      eq(rDetail.statusCode, 200, 'the detail read succeeds');
      eq((rDetail.body && rDetail.body.dispute && rDetail.body.dispute.evidencePhotos || []).length, 1, 'the detail carries the photo evidence');
      eq(rDetail.body.dispute.evidenceVideo, 'data:video/mp4;base64,AAAA', 'the detail carries the video evidence');
      const rOther = await callOrdersGet('token-other', { disputes: '1' });
      eq(rOther.statusCode, 200, 'an unrelated pull succeeds');
      eq((rOther.body && rOther.body.disputes || []).filter((d) => d.id === W3.D_Z).length, 0, 'an unrelated user sees no dispute');
      const rAdmin = await callOrdersGet('token-admin', { disputes: '1' });
      eq(rAdmin.statusCode, 200, 'the admin pull succeeds');
      assert((rAdmin.body && rAdmin.body.disputes || []).some((d) => d.id === W3.D_Z), 'the admin sees all disputes');
    });

    // ---- Cluster L (P1): the boost marker + the enriched recovery --------
    await test('D3-12 dbCreateOrderRecord returns a boost marker instead of null; mine.js enriches the recovery', async () => {
      const rec = await lib.dbCreateOrderRecord('pay-w3-boost2', W3.SELLER, { boost: true, listingId: W3.L_AB, pricePi: 2.5 }, 2.5, 'c7777777-7777-4777-8777-777777777777');
      assert(rec && rec.boost === true, 'a boost order returns the boost marker (complete.js no longer 502s after Pi took the money)');
      const r = await callMine('token-buyer');
      eq(r.statusCode, 200, 'the mine call succeeds');
      const p = (r.body && r.body.payments || []).filter((x) => x.identifier === 'pay-w3-mine')[0];
      assert(p, 'the completed payment is recovered');
      eq(p.sellerUid, W3.SELLER, 'the recovery carries the seller uid');
      eq(p.sellerPrice, 100, 'the recovery carries the seller (list) price');
      eq(p.sellerPayout, 98, 'the recovery carries the seller payout');
      eq(p.listingId, W3.L_X, 'the recovery carries the listing id');
    });

    // ---- Cluster AT (P2): the DB path never carries statePatchFailed ------
    await test('D7-22 a successful DB-path release carries no statePatchFailed flag', async () => {
      const req = fakeReq({ method: 'POST', token: 'token-buyer', body: { kind: 'release', orderId: '901', amount: 98, memo: 'Jiro release: W3 AT', origPaymentId: 'test-seed:w3-at', uid: W3.SELLER, serverOrderId: W3.SORD_AT, listingId: W3.L_X } });
      const res = fakeRes();
      await releaseHandler(req, res);
      eq(res.statusCode, 200, 'the delivered test order releases (dry run)');
      eq(res.body && res.body.ok, true, 'the release answers ok');
      assert(!('statePatchFailed' in (res.body || {})), 'the flag is absent on the DB path (it only exists for the KV patch failure)');
      const row = await pool.query('SELECT status FROM orders WHERE id = $1', [W3.O_AT]);
      eq(row.rows[0].status, 'released', 'the order transitioned');
    });
  } finally {
    try { await w3clean(); } catch (e) { console.log('W3 cleanup warning:', String((e && e.message) || e)); }
    try { await pool.end(); } catch (e) {}
    global.fetch = realFetch;
  }
}

// ---------------------------------------------------------------------------
(async () => {
  console.log('--- Audit sweep (PR #36) ---');
  await runFrontendSection();
  await runPostgresSection();
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('FAILURES:'); failures.forEach((f) => console.log(' - ' + f)); process.exit(1); }
})();
