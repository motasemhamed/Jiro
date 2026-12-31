// Jiro — Dashboard add-video button (PR #35) verification harness.
// Run (from workspace/your_files/jiro-payment-deploy):
//   node test_dash_addvideo.js
// Pure jsdom (real index.html booted, fetch mocked); no Postgres needed.
// Nothing is pushed anywhere.
//
// What it proves — the owner proved it live on 2026-12-02: on the
// Montessori listing card the dark "Publish needs at least 1 photo + a
// video — attach both first." box IS a button, but tapping it in Pi
// Browser does nothing. Root cause: the dashboard add-video control was
// a <label> wrapping a file input with style="display:none", and Pi
// Browser's WebView does not activate a display:none input via label
// tap. The fix is the standard invisible-but-tappable pattern: the
// input covers the whole label (position:absolute, inset 0, 100%x100%,
// opacity:0) and the label is position:relative + overflow:hidden.
// The same broken pattern existed on the image-search input (#ss-img)
// and is fixed the same way. The sell form's video input already works
// (a normal visible input linked by for=) and must stay unchanged.
//
// Tests:
//  (a) the dashboard add-video input is NOT display:none and covers
//      its label (declared + computed style), inside the label
//  (b) selecting a file on it attaches the video (videoUrl + hasVideo)
//      and queueListingSync is called (a listing publish job is queued)
//  (c) the image-search input is likewise tappable and its change
//      handler fires (imageSearchByPhoto is invoked with the file)
//  (d) the sell-form video input still works (regression — the attach
//      flow is unchanged: sellVideoData set, duration recorded)
'use strict';

const fs = require('fs');
const SITE = __dirname + '/jiro-site'; // 2026-12-25: was a hardcoded stale deploy path — test the code this suite ships with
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

  function styleHas(el, frag) { return (el.getAttribute('style') || '').indexOf(frag) >= 0; }

  // ---- (a) the dashboard add-video input is tappable, not display:none ---
  await test('(a) dashboard add-video input is NOT display:none and covers its label', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [noVideoListing(NOVIDEO_UUID)];
    await signInAs(dom, SELLER, 'token-seller');
    w.view = { name: 'dashboard' };
    w.renderView();
    await flush();
    const inp = q(dom, 'input[data-dash-addvideo]');
    assert(inp, 'the add-video input renders on the video-less listing card');
    eq(inp.getAttribute('accept'), 'video/*', 'accepts video');
    assert(!styleHas(inp, 'display:none'), 'input style has no display:none, got: ' + inp.getAttribute('style'));
    assert(styleHas(inp, 'position:absolute'), 'input is absolutely positioned');
    assert(styleHas(inp, 'opacity:0'), 'input is invisible (opacity:0)');
    assert(styleHas(inp, 'width:100%') && styleHas(inp, 'height:100%'), 'input covers the full label (100%x100%)');
    const label = inp.closest('label');
    assert(label, 'the input sits inside its label');
    assert(styleHas(label, 'position:relative'), 'label is position:relative (the input positions against it)');
    assert(styleHas(label, 'overflow:hidden'), 'label clips the overlay (overflow:hidden)');
    const cs = w.getComputedStyle(inp);
    eq(cs.position, 'absolute', 'computed position is absolute');
    eq(cs.opacity, '0', 'computed opacity is 0');
    assert(cs.display !== 'none', 'computed display is not none, got: ' + cs.display);
    dom.window.close();
  });

  // ---- (b) picking a file attaches the video + queues the re-sync --------
  await test('(b) selecting a file attaches the video and queueListingSync is called', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [noVideoListing(NOVIDEO_UUID)];
    await signInAs(dom, SELLER, 'token-seller');
    eq(listingJobs(dom).length, 0, 'nothing queued before the attach (media gate holds the video-less listing out)');
    w.view = { name: 'dashboard' };
    w.renderView();
    await flush();
    const inp = q(dom, 'input[data-dash-addvideo]');
    assert(inp, 'the add-video input renders');
    setFiles(dom, inp, [videoFile(dom, 'montessori.mp4')]);
    // The attach is async (duration probe + FileReader); poll until done.
    let done = false;
    for (let i = 0; i < 150 && !done; i++) {
      await tick(20);
      done = !!(w.listings[0].videoUrl && w.listings[0].hasVideo);
    }
    assert(done, 'the video attached within the wait (videoUrl + hasVideo set)');
    assert(w.listings[0].videoUrl.indexOf('data:video/mp4;base64,') === 0, 'videoUrl is a data URL');
    eq(w.listings[0].videoDurationSec, 12, 'duration recorded (12s mocked)');
    // Checked immediately: the publish job is queued before any 1.5s flush.
    const jobs = listingJobs(dom);
    eq(jobs.length, 1, 'exactly one listing publish job queued, got: ' + JSON.stringify(jobs.map((j) => j.key)));
    eq(jobs[0].key, NOVIDEO_UUID, 'the job is for the Montessori listing');
    // The dashboard re-rendered: the add-video control is gone now.
    assert(!q(dom, 'input[data-dash-addvideo]'), 'the add-video control disappears once the video is attached');
    dom.window.close();
  });

  // ---- (c) the image-search input is tappable and its handler fires ------
  await test('(c) image-search input is tappable and its change handler fires', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [noVideoListing(NOVIDEO_UUID)];
    await signInAs(dom, SELLER, 'token-seller');
    w.view = { name: 'home' };
    w.renderView();
    await flush();
    const inp = q(dom, '#ss-img');
    assert(inp, 'the #ss-img input renders on home');
    assert(!styleHas(inp, 'display:none'), 'input style has no display:none, got: ' + inp.getAttribute('style'));
    assert(styleHas(inp, 'position:absolute') && styleHas(inp, 'opacity:0'), 'input uses the overlay pattern');
    const label = inp.closest('label');
    assert(label && styleHas(label, 'position:relative') && styleHas(label, 'overflow:hidden'), 'label is relative + overflow:hidden');
    const orig = w.imageSearchByPhoto;
    let calledWith = null;
    w.imageSearchByPhoto = function (f, m) { calledWith = f; };
    try {
      setFiles(dom, inp, [photoFile(dom, 'toy.jpg')]);
      await flush();
    } finally {
      w.imageSearchByPhoto = orig;
    }
    assert(calledWith, 'imageSearchByPhoto was invoked by the change event');
    eq(calledWith.name, 'toy.jpg', 'the handler received the picked file');
    dom.window.close();
  });

  // ---- (d) the sell-form video input still works (regression) ------------
  await test('(d) sell-form video input still works (attach flow unchanged)', async () => {
    const server = makeServer();
    const dom = bootDom(server);
    const w = dom.window;
    w.listings = [];
    await signInAs(dom, SELLER, 'token-seller');
    w.view = { name: 'sell' };
    w.renderView();
    await flush();
    const inp = q(dom, '#sell-video-file');
    assert(inp, 'the sell-form video input renders');
    assert(inp.classList.contains('inp'), 'it is a normal visible input (class inp)');
    assert(!styleHas(inp, 'display:none'), 'the input itself is not display:none');
    eq(inp.getAttribute('accept'), 'video/*', 'accepts video');
    w.__testVideoDuration = 12;
    setFiles(dom, inp, [videoFile(dom, 'clip.mp4')]);
    await flush();
    await flush();
    assert(w.sellVideoData && w.sellVideoData.indexOf('data:video/mp4;base64,') === 0, 'video attached, sellVideoData set');
    eq(w.sellVideoDurationSec, 12, 'duration recorded');
    dom.window.close();
  });
}

// ---------------------------------------------------------------------------
(async () => {
  console.log('--- Dashboard add-video (PR #35) ---');
  await runFrontendSection();
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('FAILURES:'); failures.forEach((f) => console.log(' - ' + f)); process.exit(1); }
})();
