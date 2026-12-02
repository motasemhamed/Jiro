// Jiro — failure-path sweep (PR #39) verification harness.
// Run (from this scratch directory):
//   node test_failure_paths.js
// Pure jsdom (real index.html booted, fetch mocked); no Postgres needed.
// Nothing is pushed anywhere.
//
// What it proves — PR #38 fixed the DASHBOARD video-attach silent
// failure, but the same pattern (done(null) with no message) remained
// in the other attachSellerVideoFile callers and in one image caller:
//   (1) sell-form video attach cleared the data and hid the status line
//       with NO toast;
//   (2) admin product-form video attach cleared adminVideoData with NO
//       toast;
//   (3) dispute video attach cleared st.video with NO toast;
//   (4) dispute diagnostic-image attach cleared st.diag with NO toast
//       (downscaleListingPhoto done(null) on a non-image file).
// The fix: all four now toast on failure — (1)-(3) with the PR #38 key
// xVideoAttachFailed, (4) with the new key xPhotoAttachFailed (all 10
// languages, same position/pattern as xVideoAttachFailed).
// Deliberately NOT changed (already surface failures): sell photos and
// dispute photos show xPhotoUnreadable in the form's error line; sell
// diagnostic shows xPhotoUnreadable/xPhotoTooBig in #sell-error; image
// search already toasts xPhotoUnreadable on read error; the dashboard
// handler was fixed in PR #38. Unchanged: the 3 MB cap, duration rules,
// publish gates, sync flow.
//
// Tests:
//  (a) sell-form video attach failure shows the toast
//  (b) admin product video attach failure shows the toast
//  (c) dispute video attach failure shows the toast
//  (d) dispute diagnostic image attach with a non-image file shows the toast
//  (e) a valid video attach on the sell form still works, NO failure toast
//  (f) xPhotoAttachFailed exists in all 10 languages (en + ar exact)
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
const BUYER = '45454545-4545-4454-8454-454545454545';
const LANGS10 = ['en', 'zh', 'hi', 'es', 'ar', 'fr', 'bn', 'pt', 'ru', 'ur'];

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
        store[k] = it; applied.push({ collection: it.collection, key: it.key });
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
  const setFiles = (dom, inp, files) => {
    Object.defineProperty(inp, 'files', { value: files, configurable: true });
    inp.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  };
  const videoFile = (dom, name) => new dom.window.File(['x'.repeat(100)], name || 'clip.mp4', { type: 'video/mp4' });
  const photoFile = (dom, name) => new dom.window.File(['y'.repeat(50)], name || 'photo.jpg', { type: 'image/jpeg' });
  const textFile = (dom, name) => new dom.window.File(['z'.repeat(10)], name || 'notes.txt', { type: 'text/plain' });

  async function signInAs(dom, uid, token) {
    const w = dom.window;
    const isSeller = uid === SELLER;
    w.profile = { name: isSeller ? 'Seller One' : 'Buyer One', piUsername: isSeller ? 'seller1' : 'buyer1', piUid: uid, role: 'seller', authMethod: 'pi', interests: [] };
    w.piAuth = { uid, username: w.profile.piUsername, sdk: true, savedAt: Date.now() };
    w.piAccessToken = token;
    w.lang = 'en';
    await w.syncAfterSignIn();
    await flush();
  }

  function captureToasts(w) {
    const seen = [];
    const orig = w.toast;
    w.toast = function (m) {
      seen.push(String(m));
      try { if (typeof orig === 'function') return orig.call(w, m); } catch (e) { /* toast UI is incidental here */ }
    };
    return seen;
  }

  async function waitFor(fn, label) {
    for (let i = 0; i < 150; i++) { await tick(20); if (fn()) return true; }
    assert(false, label + ' (not seen within the wait)');
    return false;
  }

  async function openAdminProducts(dom) {
    const w = dom.window;
    w.profile.piUsername = 'motasemhamed';
    w.piAuth.username = 'motasemhamed';
    w.profile.role = 'admin'; /* the admin-guard wrapper redirects non-admin roles home */
    w.adminTab = 'products';
    w.setView({ name: 'admin' });
    await flush();
  }

  function deliveredOrder(id) {
    const NOW = Date.now(), D = 86400000;
    return {
      id, listingId: 1, listingTitle: 'Test Camera', paymentId: 'pay-local-' + id,
      createdAt: NOW - D, displayPrice: 105.6, buyerFee: 5.6, shippingPi: 0, taxPi: 0, totalPi: 105.6,
      status: 'delivered', trackingStage: 3, serverOrderId: 'srv-' + id,
      buyerName: 'Buyer One', buyerUid: BUYER, sellerUid: SELLER, method: 'shipping',
      deliveredAt: NOW - D, releaseAt: NOW + 4 * D,
    };
  }

  function openOrdersAsBuyer(dom, order) {
    const w = dom.window;
    w.listings = [{ id: 1, uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: 'Test Camera', description: 'A camera', defects: 'None', condition: 'new', category: 'electronics', pricePi: 100, sellerUid: SELLER, sellerName: 'Seller One', hasVideo: true, videoUrl: 'data:video/mp4;base64,AAA', imageUrl: 'data:image/jpeg;base64,AAA', createdAt: Date.now() - 86400000, grade: 'excellent' }];
    w.orders = [order];
    w.view = { name: 'orders' };
    w.renderView();
  }

  // ---- (a) sell-form video attach failure shows the toast ----------------
  await test('(a) sell-form video attach failure shows the toast', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const seen = captureToasts(w);
    w.view = { name: 'sell' };
    w.renderView();
    await flush();
    const inp = q(dom, '#sell-video-file');
    assert(inp, 'the sell-form video input renders');
    setFiles(dom, inp, [photoFile(dom, 'photo.jpg')]);
    await waitFor(() => seen.some((m) => m.indexOf('Could not attach this video') >= 0), 'a failure toast was shown, got: ' + JSON.stringify(seen));
    assert(!w.sellVideoData, 'no video data was stored for the non-video file');
    const st = q(dom, '#sell-video-status');
    assert(st && st.style.display === 'none', 'the status line is hidden again after the failure');
    dom.window.close();
  });

  // ---- (b) admin product video attach failure shows the toast ------------
  await test('(b) admin product video attach failure shows the toast', async () => {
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
    const seen = captureToasts(w);
    setFiles(dom, inp, [photoFile(dom, 'photo.jpg')]);
    await waitFor(() => seen.some((m) => m.indexOf('Could not attach this video') >= 0), 'a failure toast was shown, got: ' + JSON.stringify(seen));
    assert(!w.adminVideoData, 'no admin video data was stored for the non-video file');
    dom.window.close();
  });

  // ---- (c) dispute video attach failure shows the toast ------------------
  await test('(c) dispute video attach failure shows the toast', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, BUYER, 'token-buyer');
    const seen = captureToasts(w);
    openOrdersAsBuyer(dom, deliveredOrder(203));
    await flush();
    const inp = q(dom, 'input[data-dvideo]');
    assert(inp, 'the dispute video input renders on the delivered order card');
    setFiles(dom, inp, [photoFile(dom, 'photo.jpg')]);
    await waitFor(() => seen.some((m) => m.indexOf('Could not attach this video') >= 0), 'a failure toast was shown, got: ' + JSON.stringify(seen));
    const st = w.dispFormState && w.dispFormState[203];
    assert(!st || !st.video, 'no dispute video was stored for the non-video file');
    dom.window.close();
  });

  // ---- (d) dispute diag image attach failure shows the toast -------------
  await test('(d) dispute diag image attach with a non-image file shows the toast', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, BUYER, 'token-buyer');
    const seen = captureToasts(w);
    openOrdersAsBuyer(dom, deliveredOrder(203));
    await flush();
    const inp = q(dom, 'input[data-ddiag]');
    assert(inp, 'the dispute diagnostic input renders on the delivered order card');
    setFiles(dom, inp, [textFile(dom, 'notes.txt')]);
    await waitFor(() => seen.some((m) => m.indexOf('Could not attach this photo') >= 0), 'a failure toast was shown, got: ' + JSON.stringify(seen));
    const st = w.dispFormState && w.dispFormState[203];
    assert(!st || !st.diag, 'no diagnostic image was stored for the non-image file');
    dom.window.close();
  });

  // ---- (e) a valid video attach still works, NO failure toast ------------
  await test('(e) valid video attach on the sell form still works, no failure toast', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const seen = captureToasts(w);
    w.view = { name: 'sell' };
    w.renderView();
    await flush();
    const inp = q(dom, '#sell-video-file');
    assert(inp, 'the sell-form video input renders');
    setFiles(dom, inp, [videoFile(dom, 'clip.mp4')]);
    await waitFor(() => !!w.sellVideoData, 'the video attached within the wait');
    assert(typeof w.sellVideoData === 'string' && w.sellVideoData.indexOf('data:video/mp4;base64,') === 0, 'sellVideoData is a video data URL');
    const st = q(dom, '#sell-video-status');
    assert(st && st.style.display !== 'none' && st.textContent.indexOf('clip.mp4') >= 0, 'the status line shows the attached file name');
    assert(!seen.some((m) => m.indexOf('Could not attach this video') >= 0), 'no failure toast for a real video, got: ' + JSON.stringify(seen));
    dom.window.close();
  });

  // ---- (f) the new key exists in all 10 languages ------------------------
  await test('(f) xPhotoAttachFailed exists in all 10 languages', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    for (const l of LANGS10) {
      const v = w.STRINGS[l] && w.STRINGS[l].xPhotoAttachFailed;
      assert(typeof v === 'string' && v.length > 10, 'key present and non-empty in ' + l + ', got: ' + JSON.stringify(v));
    }
    eq(w.STRINGS.en.xPhotoAttachFailed, 'Could not attach this photo — please choose it again from your gallery.', 'en value exact');
    eq(w.STRINGS.ar.xPhotoAttachFailed, 'تعذّر إرفاق هذه الصورة — جرّب اختيارها مرة أخرى من المعرض.', 'ar value exact');
    dom.window.close();
  });
}

// ---------------------------------------------------------------------------
(async () => {
  console.log('--- Failure-path sweep (PR #39) ---');
  await runFrontendSection();
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('FAILURES:'); failures.forEach((f) => console.log(' - ' + f)); process.exit(1); }
})();
