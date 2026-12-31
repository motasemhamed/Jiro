// Jiro — listing multi-photo upload + video rule change verification.
// Run: node test_multi_photo.js  (from workspace/your_files/jiro-payment-deploy)
// Frontend-only (real index.html booted in jsdom, fetch mocked, no DB).
// What it proves (owner request 2026-12-01):
//  - picking 2 photos shows both names + sizes and "2 remaining"
//  - picking again appends (2 more -> 4, status "4 photos uploaded")
//  - picking beyond 4 keeps 4 and notes the skipped count
//  - the per-photo x button removes one photo
//  - a large (>400 KB) photo is downscaled (canvas path) before storing
//  - the downscale dimensions math: 4000x3000 -> 1024x768 (node check)
//  - video gate: no duration limit — 5s, 20s and 60s clips all pass the publish gate (3 MB cap only); videoDurationOk (15s) still gates admin/verification videos
//  - sell form: a 5s video attaches, publish POSTs all 4 photos to /api/listings
//  - sell form: a 20s video attaches and publishes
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

const SELLER = '23232323-2323-4232-8232-232323232323';

async function main() {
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
  const fake = { calls: [] };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    fake.calls.push({ method, path: u.pathname + u.search, body });
    const okResp = (obj) => Promise.resolve({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
    const errResp = (status, code) => Promise.resolve({ ok: false, status, json: async () => ({ ok: false, error: code }), text: async () => JSON.stringify({ ok: false, error: code }) });
    if (u.pathname === '/api/listings' && method === 'GET') return okResp({ ok: true, listings: [] });
    if (u.pathname === '/api/listings' && method === 'POST') return okResp({ ok: true });
    if (u.pathname === '/api/orders' && method === 'GET') return okResp({ ok: true, orders: [] });
    if (u.pathname === '/api/orders' && method === 'POST') {
      if (body && body.action === 'sync-push') return okResp({ ok: true, applied: (body.items || []).map((it) => ({ collection: it.collection, key: it.key })), skipped: [] });
      if (body && body.action === 'sync-pull') return okResp({ ok: true, state: [], serverNow: Date.now() });
      return okResp({ ok: true });
    }
    if (u.pathname === '/api/payments/sign' && method === 'POST') return okResp({ ok: true, sig: 'sig-test', uid: SELLER });
    return errResp(404, 'not_found');
  }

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
    },
  });
  const { window } = dom;
  const { document } = window;
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 8; i++) await tick(20); };
  const q = (sel, root) => (root || document).querySelector(sel);
  const qa = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const click = (el) => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); };
  const setFiles = (inp, files) => {
    Object.defineProperty(inp, 'files', { value: files, configurable: true });
    inp.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  const videoFile = (name) => new window.File(['x'.repeat(100)], name || 'clip.mp4', { type: 'video/mp4' });
  const photoFile = (name, size) => new window.File(['y'.repeat(size || 50)], name || 'photo.jpg', { type: 'image/jpeg' });
  const listingsPosts = () => fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/listings');

  window.profile = { name: 'Seller One', piUsername: 'seller1', piUid: SELLER, role: 'seller', authMethod: 'pi', interests: [] };
  window.piAuth = { uid: SELLER, username: 'seller1', sdk: true };
  window.piAccessToken = 'token-seller';
  window.lang = 'en';
  window.listings = [];
  window.view = { name: 'sell' };
  window.renderView();
  await flush();

  function fillSellForm() {
    q('#sell-title').value = 'Test Camera';
    q('#sell-price').value = '100';
    q('#sell-desc').value = 'A test camera';
    q('#sell-defects').value = 'None';
    const cat = q('#sell-cat'); cat.value = 'electronics';
    cat.dispatchEvent(new window.Event('change', { bubbles: true }));
    const grade = q('#x-grade'); if (grade) grade.value = 'good';
    const gov = q('#sell-gov'); if (gov) gov.value = 'Cairo';
    const city = q('#sell-city'); if (city) city.value = 'Cairo';
  }

  await test('UI: picking 2 photos shows both names + sizes and "2 remaining"', async () => {
    setFiles(q('#sell-photo'), [photoFile('a.jpg'), photoFile('b.jpg')]);
    await flush();
    eq(window.sellImagesData.length, 2, 'two photos stored');
    eq(window.sellImageData, window.sellImagesData[0].url, 'sellImageData is the first photo');
    const thumbs = q('#sell-photo-thumbs');
    assert(thumbs && thumbs.style.display !== 'none', 'thumbs shown');
    eq(qa('#sell-photo-thumbs img').length, 2, 'two thumbnails');
    assert(thumbs.textContent.indexOf('a.jpg') >= 0 && thumbs.textContent.indexOf('b.jpg') >= 0, 'thumb captions list both names, got: ' + thumbs.textContent);
    const st = q('#sell-photo-status').textContent;
    assert(st.indexOf('2 of 4 photos') >= 0 && st.indexOf('2 remaining') >= 0, 'status says 2 of 4, 2 remaining, got: ' + st);
  });

  await test('UI: picking again appends (2 more -> 4, status "4 photos uploaded")', async () => {
    setFiles(q('#sell-photo'), [photoFile('c.jpg'), photoFile('d.jpg')]);
    await flush();
    eq(window.sellImagesData.length, 4, 'four photos stored');
    eq(qa('#sell-photo-thumbs img').length, 4, 'four thumbnails');
    const st = q('#sell-photo-status').textContent;
    assert(st.indexOf('4 photos uploaded') >= 0, 'status says 4 photos uploaded, got: ' + st);
  });

  await test('UI: picking beyond 4 keeps 4 and notes the skipped count', async () => {
    setFiles(q('#sell-photo'), [photoFile('e.jpg'), photoFile('f.jpg')]);
    await flush();
    eq(window.sellImagesData.length, 4, 'still four photos');
    const st = q('#sell-photo-status').textContent;
    assert(st.indexOf('2 photo(s) skipped') >= 0, 'status notes 2 skipped, got: ' + st);
    assert(window.sellImagesData.map((p) => p.name).join(',') === 'a.jpg,b.jpg,c.jpg,d.jpg', 'first four kept, got: ' + window.sellImagesData.map((p) => p.name).join(','));
  });

  await test('UI: per-photo x button removes one photo', async () => {
    click(q('[data-photoidx="0"]'));
    await flush();
    eq(window.sellImagesData.length, 3, 'three photos left');
    eq(window.sellImagesData[0].name, 'b.jpg', 'first photo is now b.jpg');
    const st = q('#sell-photo-status').textContent;
    assert(st.indexOf('3 of 4 photos') >= 0 && st.indexOf('1 remaining') >= 0, 'status says 3 of 4, 1 remaining, got: ' + st);
  });

  await test('UI: a large photo is downscaled before storing (canvas path)', async () => {
    // jsdom has no image decoding or canvas: stub Image + canvas for this test.
    window.Image = function FakeImage() { this.naturalWidth = 4000; this.naturalHeight = 3000; };
    Object.defineProperty(window.Image.prototype, 'src', {
      set(v) { this._src = v; const self = this; setTimeout(function () { if (self.onload) self.onload(); }, 0); },
      get() { return this._src || ''; }, configurable: true,
    });
    window.HTMLCanvasElement.prototype.getContext = function () {
      return { drawImage() {}, getImageData() { return { data: new Uint8ClampedArray(256) }; } };
    };
    window.HTMLCanvasElement.prototype.toDataURL = function () { return 'data:image/jpeg;base64,' + 'A'.repeat(200); };
    setFiles(q('#sell-photo'), [photoFile('big.jpg', 500 * 1024)]);
    await flush();
    eq(window.sellImagesData.length, 4, 'four photos again after adding the big one');
    const big = window.sellImagesData[3];
    eq(big.name, 'big.jpg', 'big photo stored last');
    assert(big.url.indexOf('data:image/jpeg;base64,') === 0, 'stored as JPEG data URL, got: ' + big.url.slice(0, 40));
    assert(big.url.length < 1000, 'stored URL is the downscaled stub output, not the raw 500 KB file (len ' + big.url.length + ')');
  });

  await test('downscale math: 4000x3000 -> 1024x768 (canvas-free check)', async () => {
    const w = 4000, h = 3000;
    const s = Math.min(1, 1024 / Math.max(w, h));
    eq(Math.round(w * s), 1024, 'scaled width');
    eq(Math.round(h * s), 768, 'scaled height');
    const s2 = Math.min(1, 1024 / Math.max(800, 600));
    eq(s2, 1, 'small photo is not upscaled');
  });

  await test('video gate: no duration limit — 5s, 20s and 60s pass the publish gate', async () => {
    /* videoDurationOk (15s max) still exists for admin/verification videos only */
    assert(window.videoDurationOk(5) === true, '5s passes');
    assert(window.videoDurationOk(3) === true, '3s passes');
    assert(window.videoDurationOk(15) === true, '15s passes');
    assert(window.videoDurationOk(20) === false, '20s fails videoDurationOk (admin/verification rule)');
    assert(window.videoDurationOk(null) === true, 'unknown duration passes on presence');
    const base = { imageUrl: 'data:image/jpeg;base64,AAAAPHOTO', videoUrl: 'data:video/mp4;base64,AAAVIDEO', hasVideo: true };
    eq(window.listingPublishMediaOk(Object.assign({}, base, { videoDurationSec: 5 })), null, '5s video passes the publish gate');
    eq(window.listingPublishMediaOk(Object.assign({}, base, { videoDurationSec: 20 })), null, '20s video passes the publish gate (no duration limit)');
    eq(window.listingPublishMediaOk(Object.assign({}, base, { videoDurationSec: 60 })), null, '60s video passes the publish gate (no duration limit)');
    eq(window.listingPublishMediaOk(Object.assign({}, base, { videoUrl: null, hasVideo: false })), 'xVideoRequiredAll', 'no video still fails the publish gate');
  });

  await test('UI: sell form 5s video attaches and publish posts all 4 photos', async () => {
    window.view = { name: 'sell' };
    window.renderView();
    await flush();
    setFiles(q('#sell-photo'), [photoFile('a.jpg'), photoFile('b.jpg'), photoFile('c.jpg'), photoFile('d.jpg')]);
    await flush();
    eq(window.sellImagesData.length, 4, 'four photos attached');
    window.__testVideoDuration = 5;
    setFiles(q('#sell-video-file'), [videoFile()]);
    await flush();
    assert(window.sellVideoData && window.sellVideoData.indexOf('data:video/mp4;base64,') === 0, 'video attached');
    eq(window.sellVideoDurationSec, 5, 'duration 5 recorded');
    const vst = q('#sell-video-status').textContent;
    assert(vst.indexOf('clip.mp4') >= 0 && vst.indexOf('KB') >= 0, 'video status names the file and size, got: ' + vst);
    fillSellForm();
    const before = listingsPosts().length;
    q('#sellForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    eq(listingsPosts().length, before, 'no immediate POST — the publish goes through the Sync Center outbox (PR #33)');
    await tick(2600); /* the outbox flushes automatically at +1.5s, no button press */
    eq(listingsPosts().length, before + 1, 'exactly one POST to /api/listings (automatic flush)');
    const post = listingsPosts()[listingsPosts().length - 1];
    eq(post.body.photos.length, 4, 'all 4 photos posted');
    assert(post.body.videoUrl, 'videoUrl posted');
    assert(window.listings.length === 1 && window.listings[0].imageUrls.length === 4, 'local listing carries imageUrls[4]');
    window.__testVideoDuration = 12;
  });

  await test('UI: sell form 20s video attaches and publish posts to /api/listings', async () => {
    window.view = { name: 'sell' };
    window.renderView();
    await flush();
    window.__testVideoDuration = 20;
    setFiles(q('#sell-video-file'), [videoFile()]);
    await flush();
    assert(window.sellVideoData && window.sellVideoData.indexOf('data:video/mp4;base64,') === 0, '20s video attached');
    eq(window.sellVideoDurationSec, 20, 'duration 20 recorded');
    window.sellImageData = 'data:image/jpeg;base64,AAAAPHOTO';
    fillSellForm();
    const before = listingsPosts().length;
    q('#sellForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    eq(listingsPosts().length, before, 'no immediate POST — the publish goes through the Sync Center outbox (PR #33)');
    await tick(2600); /* the outbox flushes automatically at +1.5s, no button press */
    eq(listingsPosts().length, before + 1, 'exactly one POST to /api/listings with a 20s video (automatic flush)');
    window.__testVideoDuration = 12;
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) console.log('failures: ' + failures.join(', '));
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
