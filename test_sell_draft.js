// Jiro — sell-form draft autosave + restore verification.
// Run: node test_sell_draft.js  (from workspace/your_files/jiro-payment-deploy)
// Frontend-only (real index.html booted in jsdom, fetch mocked, no DB).
// What it proves (owner bug report 2026-12-01 21:53 EET — leaving the sell
// page for another site wiped everything typed):
//  - typing in the sell form + attaching photo/video/diag autosaves synchronously
//  - navigating to another view and back keeps everything typed
//  - wiping in-memory state and re-rendering restores everything from storage
//  - a fresh boot (new jsdom, same localStorage) restores the draft
//  - quota fallback: text survives when the video/photos are shed
//  - publish clears the draft — the next listing starts empty
//  - sign-out clears the draft
//  - one new i18n key (xWaitAttach, 876/language at the time — the photos-pending wait
//    message; the video-pending wait reuses xVideoShrinking)
'use strict';

const fs = require('fs');
const path = require('path');
const SITE = path.join(__dirname, 'jiro-site'); /* PR #39: test the scratch's own index.html, not the stale deploy copy */
const HTML_PATH = SITE + '/index.html';
const DRAFT_KEY = 'jiro_state_v3:sellDraft';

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
    if (u.pathname === '/api/payments/mine' && method === 'POST') return okResp({ ok: true, payments: [] });
    return errResp(404, 'not_found');
  }

  function bootDom(seed) {
    return new JSDOM(html, {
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
        if (seed) for (const k of Object.keys(seed)) window.localStorage.setItem(k, seed[k]);
      },
    });
  }

  const dom = bootDom();
  const { window } = dom;
  const { document } = window;
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 8; i++) await tick(20); };
  const q = (sel, root) => (root || document).querySelector(sel);
  const qa = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const setFiles = (inp, files) => {
    Object.defineProperty(inp, 'files', { value: files, configurable: true });
    inp.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  const videoFile = (name, size) => new window.File(['x'.repeat(size || 100)], name || 'clip.mp4', { type: 'video/mp4' });
  const photoFile = (name, size) => new window.File(['y'.repeat(size || 50)], name || 'photo.jpg', { type: 'image/jpeg' });
  const listingsPosts = () => fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/listings');
  const typeText = (el, value) => { el.value = value; el.dispatchEvent(new window.Event('input', { bubbles: true })); };
  const pickSelect = (el, value) => { el.value = value; el.dispatchEvent(new window.Event('change', { bubbles: true })); };
  const checkBox = (el, on) => { el.checked = on; el.dispatchEvent(new window.Event('change', { bubbles: true })); };
  const storedDraft = () => { const raw = window.localStorage.getItem(DRAFT_KEY); return raw ? JSON.parse(raw) : null; };
  const goSell = async () => { window.setView({ name: 'sell' }); await flush(); };

  window.profile = { name: 'Seller One', piUsername: 'seller1', piUid: SELLER, role: 'seller', authMethod: 'pi', interests: [], country: 'Egypt', governorate: 'Cairo', language: 'en' }; /* PR #60: a real saved profile always carries country/city — the choice screen pre-fills them and Continue validates them */
  window.piAuth = { uid: SELLER, username: 'seller1', sdk: true, savedAt: Date.now() };
  window.piAccessToken = 'token-seller';
  window.lang = 'en';
  window.listings = [];
  window.view = { name: 'sell' };
  window.renderView();
  await flush();
  window.saveState(); /* persist profile/piAuth so the fresh-boot test can restore the session */

  function fillDraftForm() {
    typeText(q('#sell-title'), 'Draft Camera');
    typeText(q('#sell-price'), '120');
    typeText(q('#sell-desc'), 'A draft camera for autosave');
    typeText(q('#sell-defects'), 'Small scratch on the corner');
    pickSelect(q('#sell-cat'), 'electronics');
    const gov = q('#sell-gov'); if (gov) gov.value = 'Cairo';
    typeText(q('#sell-city'), 'Cairo');
    checkBox(q('#sell-video'), true);
    checkBox(q('#sell-diag'), true);
    typeText(q('#sell-diag-note'), 'Screen OK');
  }
  async function attachPhotoAndVideo() {
    setFiles(q('#sell-photo'), [photoFile('draft.jpg', 50)]);
    await flush();
    window.__testVideoDuration = 20;
    setFiles(q('#sell-video-file'), [videoFile('clip.mp4', 100)]);
    await flush();
    setFiles(q('#sell-diag-file'), [photoFile('diag.jpg', 50)]);
    await flush();
    window.__testVideoDuration = 12;
  }
  function assertFormRestored(label) {
    eq(q('#sell-title').value, 'Draft Camera', label + ': title');
    eq(q('#sell-price').value, '120', label + ': price');
    eq(q('#sell-desc').value, 'A draft camera for autosave', label + ': description');
    eq(q('#sell-defects').value, 'Small scratch on the corner', label + ': defects');
    eq(q('#sell-cat').value, 'electronics', label + ': category');
    eq(q('#sell-city').value, 'Cairo', label + ': city');
    eq(q('#sell-diag-note').value, 'Screen OK', label + ': diagnostic note');
    assert(q('#sell-video').checked === true, label + ': video checkbox checked');
    assert(q('#sell-diag').checked === true, label + ': diag checkbox checked');
    eq(qa('#sell-photo-thumbs img').length, 1, label + ': one photo thumbnail');
    assert(window.sellImagesData.length === 1 && window.sellImagesData[0].name === 'draft.jpg', label + ': photo in memory, got: ' + JSON.stringify(window.sellImagesData.map((p) => p.name)));
    assert(window.sellVideoData && window.sellVideoData.indexOf('data:video/mp4;base64,') === 0, label + ': video in memory');
    eq(window.sellVideoDurationSec, 20, label + ': video duration 20');
    const vst = q('#sell-video-status').textContent;
    assert(vst.indexOf('clip.mp4') >= 0, label + ': video status names the file, got: ' + vst);
    assert(window.sellDiagData && window.sellDiagData.indexOf('data:image/jpeg;base64,') === 0, label + ': diag screenshot in memory');
  }

  await test('autosave: typing + attaching writes the draft to storage synchronously', async () => {
    fillDraftForm();
    await attachPhotoAndVideo();
    const d = storedDraft();
    assert(d, 'draft key exists in localStorage');
    eq(d.title, 'Draft Camera', 'stored title');
    eq(d.price, '120', 'stored price');
    eq(d.description, 'A draft camera for autosave', 'stored description');
    eq(d.category, 'electronics', 'stored category');
    eq(d.city, 'Cairo', 'stored city');
    eq(d.diagnosticNote, 'Screen OK', 'stored diag note');
    assert(d.hasVideo === true && d.hasDiagnostic === true, 'stored checkboxes');
    eq(d.photos.length, 1, 'stored one photo');
    eq(d.photos[0].name, 'draft.jpg', 'stored photo name');
    assert(d.videoUrl && d.videoUrl.indexOf('data:video/mp4;base64,') === 0, 'stored video URL');
    eq(d.videoDurationSec, 20, 'stored video duration');
    assert(d.diagUrl && d.diagUrl.indexOf('data:image/jpeg;base64,') === 0, 'stored diag URL');
  });

  await test('in-app navigation: leaving the sell view and coming back keeps everything', async () => {
    window.setView({ name: 'home' });
    await flush();
    await goSell();
    assertFormRestored('after in-app navigation');
  });

  await test('reload: wiping in-memory state and re-rendering restores everything from storage', async () => {
    window.sellDraft = null; window.sellImagesData = []; window.sellImageData = null;
    window.sellVideoData = null; window.sellVideoName = null; window.sellDiagData = null;
    window.sellVideoDurationSec = null; window._sellDraftLastRaw = null;
    window.setView({ name: 'home' });
    await flush();
    await goSell();
    assertFormRestored('after memory wipe + re-render');
  });

  await test('fresh boot: a new page load with the same localStorage restores the draft', async () => {
    const seed = {};
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      seed[k] = window.localStorage.getItem(k);
    }
    assert(seed[DRAFT_KEY], 'draft key present in the snapshot');
    const dom2 = bootDom(seed);
    const w2 = dom2.window;
    const d2 = w2.document;
    await flush();
    /* PR #60: boot stops at the role-choice screen first (no auto-enter);
       the saved seller role is pre-selected, so Continue enters the sell view. */
    assert(w2._restoredSession === true, 'fresh boot: restored session flagged');
    assert(d2.querySelector('#appshell').style.display === 'none', 'fresh boot: choice screen shown first, app not entered yet');
    d2.querySelector('#obForm').dispatchEvent(new w2.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    eq(d2.querySelector('#sell-title').value, 'Draft Camera', 'fresh boot: title');
    eq(d2.querySelector('#sell-desc').value, 'A draft camera for autosave', 'fresh boot: description');
    eq(d2.querySelector('#sell-price').value, '120', 'fresh boot: price');
    eq(d2.querySelectorAll('#sell-photo-thumbs img').length, 1, 'fresh boot: one photo thumbnail');
    assert(w2.sellVideoData && w2.sellVideoData.indexOf('data:video/mp4;base64,') === 0, 'fresh boot: video in memory');
    eq(w2.sellVideoDurationSec, 20, 'fresh boot: video duration 20');
    assert(d2.querySelector('#sell-video-status').textContent.indexOf('clip.mp4') >= 0, 'fresh boot: video status names the file');
    assert(w2.sellDiagData && w2.sellDiagData.indexOf('data:image/jpeg;base64,') === 0, 'fresh boot: diag screenshot in memory');
    dom2.window.close();
  });

  await test('race (a/b): submit during a pending video attach shows wait, not xVideoRequiredAll — then succeeds', async () => {
    window.clearSellDraft();
    await goSell();
    typeText(q('#sell-title'), 'Race Camera');
    typeText(q('#sell-price'), '100');
    typeText(q('#sell-desc'), 'Race test listing');
    typeText(q('#sell-defects'), 'None');
    pickSelect(q('#sell-cat'), 'electronics');
    const grade = q('#x-grade'); if (grade) grade.value = 'good';
    const gov = q('#sell-gov'); if (gov) gov.value = 'Cairo';
    typeText(q('#sell-city'), 'Cairo');
    setFiles(q('#sell-photo'), [photoFile('race.jpg', 50)]);
    await flush();
    window.__testVideoDuration = 20;
    const before = listingsPosts().length;
    setFiles(q('#sell-video-file'), [videoFile('raceclip.mp4', 100)]);
    /* submit IMMEDIATELY — the attach has not completed yet */
    assert(window.sellVideoPending > 0, 'video attach is pending right after choosing the file');
    assert(q('#sell-publish').disabled === true, 'Publish is disabled while the video attaches');
    assert(q('#sell-video-status').style.display === 'block', 'video status shows at once');
    q('#sellForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    eq(q('#sell-error').textContent, 'Shrinking video, please wait…', 'immediate submit shows the wait message');
    assert(q('#sell-error').textContent.indexOf('at least 1 photo') < 0, 'no missing-video error while attaching');
    eq(listingsPosts().length, before, 'no POST while the video is still attaching');
    await flush();
    assert(window.sellVideoData, 'video attached after the wait');
    eq(window.sellVideoPending, 0, 'video no longer pending');
    assert(q('#sell-publish').disabled === false, 'Publish re-enabled after the attach');
    const beforeListings = window.listings.length;
    q('#sellForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    eq(window.listings.length, beforeListings + 1, 'submit succeeds after the attach completes (listing published locally)');
    eq(listingsPosts().length, before, 'no immediate POST — the publish goes through the Sync Center outbox (PR #33)');
    await tick(2600); /* the outbox flushes automatically at +1.5s, no button press */
    eq(listingsPosts().length, before + 1, 'the automatic flush posted the listing');
    window.__testVideoDuration = 12;
    await tick(1100); /* the 900ms navigate-home timer */
  });

  await test('race (c): the duration probe no longer delays the listing-video attach', async () => {
    window.clearSellDraft();
    await goSell();
    /* stub the <video> src setter so metadata NEVER loads — the old serial
       code would stall up to 5 s on this; the new code must attach at once */
    const origSrcDesc = Object.getOwnPropertyDescriptor(window.HTMLVideoElement.prototype, 'src');
    Object.defineProperty(window.HTMLVideoElement.prototype, 'src', {
      set(v) { this._testSrc = v; /* metadata never loads */ },
      get() { return this._testSrc || ''; }, configurable: true,
    });
    try {
      window.__testVideoDuration = 20;
      setFiles(q('#sell-video-file'), [videoFile('nometa.mp4', 100)]);
      await flush();
      assert(window.sellVideoData && window.sellVideoData.indexOf('data:video/mp4;base64,') === 0, 'video attached even though metadata never loaded');
      eq(window.sellVideoDurationSec, null, 'duration stays unknown when the probe never returns');
    } finally {
      Object.defineProperty(window.HTMLVideoElement.prototype, 'src', origSrcDesc);
    }
    await tick(5200); /* let the probe's 5 s timeout fire so it cannot clobber a later test */
    window.__testVideoDuration = 12;
  });

  await test('race (d): the admin/verification path still enforces the 15 s max', async () => {
    const attach = (dur, opts) => new Promise((resolve) => {
      window.__testVideoDuration = dur;
      window.attachSellerVideoFile(videoFile('v.mp4', 100), () => {}, (dataUrl, sec) => resolve({ dataUrl, sec }), opts || {});
    });
    const over = await attach(20);
    eq(over.dataUrl, null, '20 s video rejected with the default (15 s max) opts');
    const ok12 = await attach(12);
    assert(ok12.dataUrl && ok12.dataUrl.indexOf('data:video/mp4;base64,') === 0, '12 s video accepted with the default opts');
    eq(ok12.sec, 12, 'duration recorded for the 12 s video');
    const noLimit = await attach(20, { checkDuration: false, maxMB: 3 });
    assert(noLimit.dataUrl && noLimit.dataUrl.indexOf('data:video/mp4;base64,') === 0, '20 s video accepted with checkDuration:false');
    window.__testVideoDuration = 12;
  });

  await test('quota fallback: a big video is shed, text + small photo survive', async () => {
    window.clearSellDraft();
    await goSell();
    /* jsdom Storage is proxy-based: assigning window.localStorage.setItem
       is swallowed as a storage item and never intercepts page writes
       (verified 2026-12-01 ~22:00 EET). Patch Storage.prototype instead. */
    const storageProto = Object.getPrototypeOf(window.localStorage);
    const origProtoSetItem = storageProto.setItem;
    const LIMIT = 800;
    storageProto.setItem = function (k, v) {
      if (String(k).indexOf(':sellDraft') >= 0 && String(v).length > LIMIT) {
        const e = new Error('QuotaExceededError');
        e.name = 'QuotaExceededError';
        throw e;
      }
      return origProtoSetItem.call(this, k, v);
    };
    try {
      typeText(q('#sell-title'), 'Quota Camera');
      typeText(q('#sell-desc'), 'A camera for quota test');
      typeText(q('#sell-price'), '50');
      setFiles(q('#sell-photo'), [photoFile('small.jpg', 50)]);
      await flush();
      window.__testVideoDuration = 20;
      setFiles(q('#sell-video-file'), [videoFile('bigclip.mp4', 5000)]);
      await flush();
      window.__testVideoDuration = 12;
      assert(window.sellVideoData, 'video attached in memory despite quota');
      const d = storedDraft();
      assert(d, 'a draft was stored');
      eq(d.title, 'Quota Camera', 'stored title survived');
      eq(d.photos.length, 1, 'small photo kept in storage');
      eq(d.videoUrl, null, 'big video shed from storage');
      window.sellDraft = null; window.sellImagesData = []; window.sellImageData = null;
      window.sellVideoData = null; window.sellVideoName = null; window.sellDiagData = null;
      window.sellVideoDurationSec = null; window._sellDraftLastRaw = null;
      window.setView({ name: 'home' });
      await flush();
      await goSell();
      eq(q('#sell-title').value, 'Quota Camera', 'restored title after quota shed');
      eq(q('#sell-desc').value, 'A camera for quota test', 'restored description after quota shed');
      eq(qa('#sell-photo-thumbs img').length, 1, 'restored photo after quota shed');
      eq(window.sellVideoData, null, 'video honestly absent after quota shed');
      assert(q('#sell-video-status').style.display === 'none', 'video status hidden when video was shed');
    } finally {
      storageProto.setItem = origProtoSetItem;
    }
  });

  await test('quota fallback: big photos + big video shed, text still restores', async () => {
    window.clearSellDraft();
    await goSell();
    /* jsdom Storage is proxy-based: assigning window.localStorage.setItem
       is swallowed as a storage item and never intercepts page writes
       (verified 2026-12-01 ~22:00 EET). Patch Storage.prototype instead. */
    const storageProto = Object.getPrototypeOf(window.localStorage);
    const origProtoSetItem = storageProto.setItem;
    const LIMIT = 800;
    storageProto.setItem = function (k, v) {
      if (String(k).indexOf(':sellDraft') >= 0 && String(v).length > LIMIT) {
        const e = new Error('QuotaExceededError');
        e.name = 'QuotaExceededError';
        throw e;
      }
      return origProtoSetItem.call(this, k, v);
    };
    try {
      typeText(q('#sell-title'), 'Quota Two');
      typeText(q('#sell-desc'), 'Text must survive');
      typeText(q('#sell-price'), '75');
      setFiles(q('#sell-photo'), [photoFile('big.jpg', 5000)]);
      await flush();
      window.__testVideoDuration = 20;
      setFiles(q('#sell-video-file'), [videoFile('bigclip.mp4', 5000)]);
      await flush();
      window.__testVideoDuration = 12;
      const d = storedDraft();
      assert(d, 'a draft was stored');
      eq(d.title, 'Quota Two', 'stored title survived');
      eq(d.photos.length, 0, 'big photo shed from storage');
      eq(d.videoUrl, null, 'big video shed from storage');
      window.sellDraft = null; window.sellImagesData = []; window.sellImageData = null;
      window.sellVideoData = null; window.sellVideoName = null; window.sellDiagData = null;
      window.sellVideoDurationSec = null; window._sellDraftLastRaw = null;
      window.setView({ name: 'home' });
      await flush();
      await goSell();
      eq(q('#sell-title').value, 'Quota Two', 'restored title after full media shed');
      eq(q('#sell-desc').value, 'Text must survive', 'restored description after full media shed');
      eq(qa('#sell-photo-thumbs img').length, 0, 'no photo faked after full media shed');
      eq(window.sellVideoData, null, 'no video faked after full media shed');
    } finally {
      storageProto.setItem = origProtoSetItem;
    }
  });

  await test('publish clears the draft — the next listing starts empty', async () => {
    window.clearSellDraft();
    await goSell();
    typeText(q('#sell-title'), 'Publish Me');
    typeText(q('#sell-price'), '100');
    typeText(q('#sell-desc'), 'A publish test');
    typeText(q('#sell-defects'), 'None');
    pickSelect(q('#sell-cat'), 'electronics');
    const grade = q('#x-grade'); if (grade) grade.value = 'good';
    const gov = q('#sell-gov'); if (gov) gov.value = 'Cairo';
    typeText(q('#sell-city'), 'Cairo');
    setFiles(q('#sell-photo'), [photoFile('p.jpg', 50)]);
    await flush();
    window.__testVideoDuration = 5;
    setFiles(q('#sell-video-file'), [videoFile('clip.mp4', 100)]);
    await flush();
    window.__testVideoDuration = 12;
    assert(storedDraft(), 'draft stored before publish');
    const before = listingsPosts().length;
    q('#sellForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    eq(listingsPosts().length, before, 'no immediate POST — the publish goes through the Sync Center outbox (PR #33)');
    eq(window.localStorage.getItem(DRAFT_KEY), null, 'draft key removed on publish');
    eq(window.sellDraft, null, 'in-memory draft cleared on publish');
    await tick(2600); /* the outbox flushes automatically at +1.5s; the 900ms navigate-home timer fires inside this wait too */
    eq(listingsPosts().length, before + 1, 'exactly one POST to /api/listings (automatic flush)');
    eq(window.view.name, 'home', 'navigated home after publish');
    await goSell();
    eq(q('#sell-title').value, '', 'next listing: title empty');
    eq(q('#sell-price').value, '', 'next listing: price empty');
    eq(q('#sell-desc').value, '', 'next listing: description empty');
    eq(qa('#sell-photo-thumbs img').length, 0, 'next listing: no photos');
    eq(window.sellVideoData, null, 'next listing: no video');
  });

  await test('sign-out clears the draft', async () => {
    await goSell();
    typeText(q('#sell-title'), 'Signout Draft');
    typeText(q('#sell-desc'), 'Must not survive sign-out');
    assert(storedDraft(), 'draft stored before sign-out');
    window.signOut();
    await flush();
    eq(window.localStorage.getItem(DRAFT_KEY), null, 'draft key removed on sign-out');
    eq(window.sellDraft, null, 'in-memory draft cleared on sign-out');
  });

  await test('i18n is 937 keys/language (880 + 4 Sync Center keys + 2 Wave 2 keys + 1 Wave 3 key + 4 Wave 5 keys + 1 PR #38 key + 1 PR #39 key + later keys to 937 (2026-12-25))', async () => {
    const STRINGS = window.STRINGS;
    for (const lang of ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur']) {
      eq(Object.keys(STRINGS[lang] || {}).length, 937, 'key count in ' + lang);
    }
    eq(STRINGS.en.xWaitAttach, 'Please wait a moment — your photos are still being attached.', 'xWaitAttach EN text');
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) console.log('failures: ' + failures.join(', '));
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
