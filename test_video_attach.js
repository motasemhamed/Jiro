// Jiro — Silent video-attach failure (PR #38) verification harness.
// Run (from this scratch directory):
//   node test_video_attach.js
// Pure jsdom (real index.html booted, fetch mocked); no Postgres needed.
// Nothing is pushed anywhere.
//
// What it proves — the owner proved it live on 2026-12-02: he could NOT
// attach the Montessori video to his listing (file verified fine: 1 MB,
// 21 s, well under the 3 MB cap, no duration limit) and the app said
// NOTHING. Root cause, read from the live code:
//   (1) the dashboard add-video handler called attachSellerVideoFile with
//       an EMPTY error callback and an onOk that silently returned on
//       done(null) — an attach failure surfaced no message at all;
//   (2) attachSellerVideoFile rejected any file whose MIME type was not
//       video/* with a silent done(null) — and some Android pickers
//       return a real video file with an empty or odd MIME type.
// The fix: (1) the dashboard handler now toasts xVideoAttachFailed when
// the attach reports failure; (2) attachSellerVideoFile falls back to
// the file-name extension (.mp4/.mov/.webm/.mkv/.avi/.3gp/.m4v) when the
// MIME type is empty/missing, and rejects only when neither the type
// nor the extension looks like a video (the Fix-1 toast then fires).
// Unchanged: the 3 MB cap, the no-duration-limit rule for listing
// videos, the PR #35 label/input styles, the publish gates, the sync
// flow, and the (0/4) publish toast (a separate diagnosis).
//
// Tests:
//  (a) attach with a file whose type is "" but whose name ends .mp4
//      succeeds (a data URL comes back)
//  (b) a genuinely non-video file (type image/jpeg, name .jpg — and a
//      file with empty type + .jpg name) is rejected with done(null)
//  (c) a valid video file (type video/mp4) still attaches (regression)
//  (d) the dashboard add-video handler shows a toast on attach failure
//  (e) dashboard end-to-end: an empty-type .mp4 attaches on the
//      Montessori card, videoUrl set, no failure toast (the owner's case)
//  (f) xVideoAttachFailed exists in all 10 languages (en + ar exact)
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
const NOVIDEO_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PHOTO = 'data:image/jpeg;base64,AAA';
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
  const setFiles = (dom, inp, files) => {
    Object.defineProperty(inp, 'files', { value: files, configurable: true });
    inp.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  };
  const videoFile = (dom, name) => new dom.window.File(['x'.repeat(100)], name || 'clip.mp4', { type: 'video/mp4' });
  const emptyTypeVideoFile = (dom, name) => new dom.window.File(['x'.repeat(100)], name || 'clip.mp4', { type: '' });
  const photoFile = (dom, name) => new dom.window.File(['y'.repeat(50)], name || 'photo.jpg', { type: 'image/jpeg' });
  const emptyTypePhotoFile = (dom, name) => new dom.window.File(['y'.repeat(50)], name || 'photo.jpg', { type: '' });

  async function signInAs(dom, uid, token) {
    const w = dom.window;
    w.profile = { name: uid === SELLER ? 'Seller One' : 'Buyer One', piUsername: uid === SELLER ? 'seller1' : 'buyer1', piUid: uid, role: 'seller', authMethod: 'pi', interests: [] };
    w.piAuth = { uid, username: w.profile.piUsername, sdk: true, savedAt: Date.now() };
    w.piAccessToken = token;
    w.lang = 'en';
    await w.syncAfterSignIn();
    await flush();
  }

  // A video-less listing exactly like the owner's Montessori one: it has
  // a photo, it is mine, it has NO video — so the dashboard shows the
  // add-video control on its card.
  function noVideoListing(uuid, opts) {
    return Object.assign({
      id: 201, uuid, title: 'Montessori Toys', description: 'Wooden shape sorter',
      defects: 'New item', condition: 'new', category: 'toys', pricePi: 2,
      governorate: 'Assiut', city: 'Assiut', sellerName: 'Seller One', sellerUid: SELLER,
      hasVideo: false, videoUrl: null,
      imageUrl: PHOTO, imageUrls: [PHOTO],
      createdAt: Date.now() - 5 * 86400000, grade: 'excellent',
    }, opts || {});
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

  // Call attachSellerVideoFile directly and await its done callback.
  async function attachDirect(w, file) {
    let called = false, gotUrl = null, gotSec = null;
    w.attachSellerVideoFile(file, function () {}, function (dataUrl, sec) {
      called = true; gotUrl = dataUrl; gotSec = sec;
    }, { checkDuration: false, maxMB: 3 });
    for (let i = 0; i < 150 && !called; i++) await tick(20);
    assert(called, 'attachSellerVideoFile called done within the wait');
    return { url: gotUrl, sec: gotSec };
  }

  function renderDashboardWith(dom, listing) {
    const w = dom.window;
    w.listings = [listing];
    w.view = { name: 'dashboard' };
    w.renderView();
  }

  // ---- (a) empty MIME type + .mp4 name attaches ---------------------------
  await test('(a) attach with type "" but name .mp4 succeeds', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    assert(typeof w.attachSellerVideoFile === 'function', 'attachSellerVideoFile is exposed');
    const r = await attachDirect(w, emptyTypeVideoFile(dom, 'montessori.mp4'));
    assert(r.url && typeof r.url === 'string' && r.url.indexOf('data:') === 0, 'a data URL came back, got: ' + String(r.url).slice(0, 40));
    // NOTE: r.sec is NOT asserted here — the duration probe runs in
    // parallel and done fires when the read finishes, so sec at done
    // time is racy by design (onDuration records it when it lands).
    dom.window.close();
  });

  // ---- (b) genuine non-video files are rejected ---------------------------
  await test('(b) non-video files are rejected with done(null)', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const r1 = await attachDirect(w, photoFile(dom, 'photo.jpg'));
    eq(r1.url, null, 'image/jpeg + .jpg is rejected');
    const r2 = await attachDirect(w, emptyTypePhotoFile(dom, 'photo.jpg'));
    eq(r2.url, null, 'empty type + .jpg is rejected (the extension fallback must not accept photos)');
    const r3 = await attachDirect(w, new dom.window.File(['z'.repeat(10)], 'notes.txt', { type: 'text/plain' }));
    eq(r3.url, null, 'text/plain + .txt is rejected');
    dom.window.close();
  });

  // ---- (c) a valid video/mp4 file still attaches (regression) ------------
  await test('(c) valid video/mp4 file still attaches', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const r = await attachDirect(w, videoFile(dom, 'clip.mp4'));
    assert(r.url && r.url.indexOf('data:video/mp4;base64,') === 0, 'videoUrl is a video data URL');
    // NOTE: sec at done time is racy by design (parallel probe) — see (a).
    dom.window.close();
  });

  // ---- (d) the dashboard handler toasts on attach failure ----------------
  await test('(d) dashboard add-video handler shows a toast on attach failure', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const seen = captureToasts(w);
    renderDashboardWith(dom, noVideoListing(NOVIDEO_UUID));
    await flush();
    const inp = q(dom, 'input[data-dash-addvideo]');
    assert(inp, 'the add-video input renders on the video-less listing card');
    setFiles(dom, inp, [photoFile(dom, 'photo.jpg')]);
    await flush();
    assert(!w.listings[0].videoUrl, 'no video was attached for the non-video file');
    assert(seen.some((m) => m.indexOf('Could not attach this video') >= 0), 'a failure toast was shown, got: ' + JSON.stringify(seen));
    dom.window.close();
  });

  // ---- (e) dashboard end-to-end: empty-type .mp4 attaches ----------------
  await test('(e) dashboard end-to-end: empty-type .mp4 attaches, no failure toast', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    const seen = captureToasts(w);
    renderDashboardWith(dom, noVideoListing(NOVIDEO_UUID));
    await flush();
    const inp = q(dom, 'input[data-dash-addvideo]');
    assert(inp, 'the add-video input renders');
    setFiles(dom, inp, [emptyTypeVideoFile(dom, 'montessori.mp4')]);
    let done = false;
    for (let i = 0; i < 150 && !done; i++) {
      await tick(20);
      done = !!(w.listings[0].videoUrl && w.listings[0].hasVideo && w.listings[0].videoDurationSec === 12);
    }
    assert(done, 'the video attached within the wait (videoUrl + hasVideo + duration 12s via onDuration) — the owner\'s case');
    assert(!seen.some((m) => m.indexOf('Could not attach this video') >= 0), 'no failure toast for a real video, got: ' + JSON.stringify(seen));
    assert(!q(dom, 'input[data-dash-addvideo]'), 'the add-video control disappears once the video is attached');
    dom.window.close();
  });

  // ---- (f) the new key exists in all 10 languages ------------------------
  await test('(f) xVideoAttachFailed exists in all 10 languages', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    await signInAs(dom, SELLER, 'token-seller');
    for (const l of LANGS10) {
      const v = w.STRINGS[l] && w.STRINGS[l].xVideoAttachFailed;
      assert(typeof v === 'string' && v.length > 10, 'key present and non-empty in ' + l + ', got: ' + JSON.stringify(v));
    }
    eq(w.STRINGS.en.xVideoAttachFailed, 'Could not attach this video — please choose it again from your gallery.', 'en value exact');
    eq(w.STRINGS.ar.xVideoAttachFailed, 'تعذّر إرفاق هذا الفيديو — جرّب اختياره مرة أخرى من المعرض.', 'ar value exact');
    dom.window.close();
  });
}

// ---------------------------------------------------------------------------
(async () => {
  console.log('--- Silent video-attach failure (PR #38) ---');
  await runFrontendSection();
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('FAILURES:'); failures.forEach((f) => console.log(' - ' + f)); process.exit(1); }
})();
