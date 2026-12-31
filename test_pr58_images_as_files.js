// Jiro — PR #58 images as files suite (Claude-audit H-3, owner's
// decision (ج): host the demo images as files; the catalog stays, the
// 6.7 MB inline payload goes).
//
// What PR #58 does:
//   - index.html: the 44 inline base64 image occurrences are gone:
//       * the 2 logo <img> tags (byte-identical to the existing file
//         assets/Jirologo1024x1024-72dpi.jpg, already the favicon) now
//         reference that file;
//       * the 42 entries of `var IMG = {...}` now reference files
//         assets/demo/<key>.jpg (controller.jpg — see below) instead of
//         data: URLs. Keys, order and the catalog structure are unchanged.
//   - 42 new binary files under jiro-site/assets/demo/ (NOT in the text
//     patch — a unified diff cannot carry binaries; the publish step
//     uploads them as separate granted files). Their bytes are the decoded
//     originals; the EXPECTED table below pins bytes + sha256 per file.
//   - test_audit_sweep.js: one assertion message updated ('bundled
//     imageAsset data URL' -> 'bundled imageAsset URL'); the assertion
//     itself is value-based and unchanged.
//   - No api change, no migration, no new i18n keys (923/language — PR #59 adds 1 demo key).
//
// Residual, documented: the `controller` entry was labelled
// data:image/png in the page but its bytes decode as JPEG, so the file is
// controller.jpg (extension follows the real bytes). The IMG key is
// unchanged, so rendering is identical.
//
// Run from this scratch root (no DB needed):
//   node test_pr58_images_as_files.js
// The jsdom section needs jsdom (harness-deps/node_modules/jsdom or
// /tmp/harness/node_modules/jsdom); without it that section is skipped.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SITE = path.join(__dirname, 'jiro-site');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');
const DEMO_DIR = path.join(SITE, 'assets', 'demo');

const LOGO_SHA256 = 'bf2ae718bf24e7fd46e88a0d8f7e25620f09d0c6e7471e58afa948e319eef94b';
const LOGO_BYTES = 44041;
const LOGO_FILE = 'assets/Jirologo1024x1024-72dpi.jpg';
const EXPECTED = {
 "phone": {
  "file": "assets/demo/phone.jpg",
  "bytes": 62713,
  "sha256": "555713b475eccfe0f99498b6ce9e2b6fbea9dc6899ce3f7e1d52ad6602773adb"
 },
 "laptop": {
  "file": "assets/demo/laptop.jpg",
  "bytes": 78901,
  "sha256": "3f559f43de82f9849d5096acc466c17f5d9e50e838e6189fd1276c96b7810def"
 },
 "tv": {
  "file": "assets/demo/tv.jpg",
  "bytes": 162006,
  "sha256": "c1deb06a5e241d73415fa0a108f025d221b7e87bffb967ab5894a43da1125879"
 },
 "headphones": {
  "file": "assets/demo/headphones.jpg",
  "bytes": 127163,
  "sha256": "ce7bd6a64ef16e44688a259039b93aaecac02e46a55be59896ee70f2f8841af1"
 },
 "washer": {
  "file": "assets/demo/washer.jpg",
  "bytes": 25418,
  "sha256": "a32919d769e87d2ef8fe0e850a84350c2751579f5efaf1f3f80cb2979b620abb"
 },
 "controller": {
  "file": "assets/demo/controller.jpg",
  "bytes": 193947,
  "sha256": "7ddff3fb73f5526c65cf4f969317d1002186ba9a0c04c897752a5af421995351"
 },
 "perfume": {
  "file": "assets/demo/perfume.jpg",
  "bytes": 112538,
  "sha256": "80573dd24f4def8c00473ed6e02573ccbce3a3a5fef4cd04457a2ea3f0dd65de"
 },
 "kindle": {
  "file": "assets/demo/kindle.jpg",
  "bytes": 484735,
  "sha256": "ef02a30c92259ba2b77149f0bdd673074efc5feb1f55bc9ade7bd99e26017071"
 },
 "shoes": {
  "file": "assets/demo/shoes.jpg",
  "bytes": 59427,
  "sha256": "63bd0c38f63899e5113d5e49afc4310f8b49c814705ccb785bd8357da2a622ad"
 },
 "speaker": {
  "file": "assets/demo/speaker.jpg",
  "bytes": 31769,
  "sha256": "9b4f57ef41c3f6a3a2e0f4156537e2a58dd911beb85eaadddaba26d93b8f66f5"
 },
 "smartphone": {
  "file": "assets/demo/smartphone.jpg",
  "bytes": 117205,
  "sha256": "ebd6d1fd123773a58ae8c769fe3013153dc834e186ddb8265461f9d1b0a7189d"
 },
 "dress": {
  "file": "assets/demo/dress.jpg",
  "bytes": 238724,
  "sha256": "4fe0448ebf5c3da49e44139f87a3cfb043133552f9d3e9689763ab8b7fb6a680"
 },
 "sofa": {
  "file": "assets/demo/sofa.jpg",
  "bytes": 47164,
  "sha256": "ff977ca45c76a549c502434e00da2e02e9d99de06e1504554241aabc9f632c53"
 },
 "dumbbells": {
  "file": "assets/demo/dumbbells.jpg",
  "bytes": 558032,
  "sha256": "a90a1eae77f20db5fe7be9769fde5e556ee745e9b23ab090e0077f4ec96fb37e"
 },
 "books": {
  "file": "assets/demo/books.jpg",
  "bytes": 198658,
  "sha256": "f5436af5e09df050def4411ec1c6329ae265865dc73038b9f26c2af234aafbb5"
 },
 "oliveoil": {
  "file": "assets/demo/oliveoil.jpg",
  "bytes": 325021,
  "sha256": "14afa25c93c9b6cf8d03ca47c5014849a2ffffcd829b1372d4401a80f9a540a8"
 },
 "hoodie": {
  "file": "assets/demo/hoodie.jpg",
  "bytes": 93521,
  "sha256": "f6fd45dba38ab8868bb041a885ee85747cfbb8b7615c88cf933baa3edad82bfb"
 },
 "denim": {
  "file": "assets/demo/denim.jpg",
  "bytes": 163662,
  "sha256": "5cdc6266c600a5f6b65fff3cc38cc46fbf8997e8e6e0a3fa36d54e0887f4f1e4"
 },
 "desktop": {
  "file": "assets/demo/desktop.jpg",
  "bytes": 37178,
  "sha256": "618c2f3471beb66cf0f454379f7db259bf2e01206a7e43ae11cbb4408b83b747"
 },
 "airfryer": {
  "file": "assets/demo/airfryer.jpg",
  "bytes": 28028,
  "sha256": "49e7932baa538e5595b94288311b9757400f3abc373d4bbde66b2228444a0383"
 },
 "microwave": {
  "file": "assets/demo/microwave.jpg",
  "bytes": 54127,
  "sha256": "eb5d48f0a3ce59b13eeb682ddd8198e461085029d98940014383f8abe83ce47c"
 },
 "ereader": {
  "file": "assets/demo/ereader.jpg",
  "bytes": 46433,
  "sha256": "bb389acb918750facee5c334226b5e04ec37c734363f052f7d015dc74abe301e"
 },
 "giftcard": {
  "file": "assets/demo/giftcard.jpg",
  "bytes": 91364,
  "sha256": "6d433bb15673f57412338bd4053f2daf310e297303d175e9b489574ffc2a3dd5"
 },
 "audioplayer": {
  "file": "assets/demo/audioplayer.jpg",
  "bytes": 38014,
  "sha256": "44a9202efdf6fd4b8bd6421090e1642f075bc8a7e5ef182af6528fc6c289f741"
 },
 "printer": {
  "file": "assets/demo/printer.jpg",
  "bytes": 63099,
  "sha256": "56dedd7b7707dde8eebf5303c34a706fee5629170a608dd1bef7bdb8f4bdb02c"
 },
 "monitor": {
  "file": "assets/demo/monitor.jpg",
  "bytes": 72737,
  "sha256": "bc473c213669d7b8bfbc89673622305d78438835a98761e583609d4675a01f54"
 },
 "smarttv": {
  "file": "assets/demo/smarttv.jpg",
  "bytes": 48071,
  "sha256": "5fcf3771dc2d324cc9fb0440a828ccc34e678b0d79231e293c71853add13b0e0"
 },
 "handbag": {
  "file": "assets/demo/handbag.jpg",
  "bytes": 149431,
  "sha256": "6dbad64b4b2ba6354a56971c92a632e8b2f7b01800678721ebbf1a8219f30654"
 },
 "coat": {
  "file": "assets/demo/coat.jpg",
  "bytes": 83324,
  "sha256": "37b6ebef16319c08684c50c8ac6645ddb4505da8dd4bccd1b0e9096de95301e3"
 },
 "uniform": {
  "file": "assets/demo/uniform.jpg",
  "bytes": 103262,
  "sha256": "f22d272d28e4437a61177d90077380e0b9c5fe653eefe0979887ab32db99f0c5"
 },
 "kidsjacket": {
  "file": "assets/demo/kidsjacket.jpg",
  "bytes": 44115,
  "sha256": "187836d0280de8d061998f34a1a89f968d3627b12c25c990b559c2010d3f395d"
 },
 "hairdryer": {
  "file": "assets/demo/hairdryer.jpg",
  "bytes": 96481,
  "sha256": "3d7b781462b3fe8e9c911a8b31b144f32f90e83f42945798cd32ea49ffa4dcfc"
 },
 "pantry": {
  "file": "assets/demo/pantry.jpg",
  "bytes": 121230,
  "sha256": "6572e3e0279d2a12742e07415b84affe65100a80518bec5d8223c32115b408a3"
 },
 "dining": {
  "file": "assets/demo/dining.jpg",
  "bytes": 100565,
  "sha256": "89db4a0e5b1320417e53e51bc25201d4ef98b75cb203e77dabfd45a26a15d862"
 },
 "washer2": {
  "file": "assets/demo/washer2.jpg",
  "bytes": 28787,
  "sha256": "79c78c970089325bb70a0c835d34a2b21be19731b9ab73c9105a529047487929"
 },
 "rideon": {
  "file": "assets/demo/rideon.jpg",
  "bytes": 75348,
  "sha256": "b538c99981c2acbecda291765d6f6a1744121859fea2fc87da3b5fe3c8cf8cb9"
 },
 "kidsbike": {
  "file": "assets/demo/kidsbike.jpg",
  "bytes": 147901,
  "sha256": "1f3b09231b4bee9816c67fd2b1dc2ba41e9036f3667791bedfb69620ff425ee6"
 },
 "exercisebike": {
  "file": "assets/demo/exercisebike.jpg",
  "bytes": 105561,
  "sha256": "39fad673cb986d0b2e96e2a7594041aa5e03382f41c0771a4146dc74b1089437"
 },
 "novels": {
  "file": "assets/demo/novels.jpg",
  "bytes": 77513,
  "sha256": "ae39f408aa3e60a2873e34fa3104357932cf95464c12346442e91d9f0e4375d4"
 },
 "racingwheel": {
  "file": "assets/demo/racingwheel.jpg",
  "bytes": 40915,
  "sha256": "412c5e2a719d7e6c163daf8de23c0d80cba16eb75d84ffb6869fb4e8a2314d71"
 },
 "carvacuum": {
  "file": "assets/demo/carvacuum.jpg",
  "bytes": 65684,
  "sha256": "bd6c9efb1952daf0e3733aaca08cc2a51dd20b6b3d6e2a0d673c68b88e226fc1"
 },
 "roofrack": {
  "file": "assets/demo/roofrack.jpg",
  "bytes": 139717,
  "sha256": "6d47ccaceae78c7a9a88870779347c0df6c3b684f85eb1d59cc9829ea4a79564"
 }
};
const IMG_KEYS = ["phone", "laptop", "tv", "headphones", "washer", "controller", "perfume", "kindle", "shoes", "speaker", "smartphone", "dress", "sofa", "dumbbells", "books", "oliveoil", "hoodie", "denim", "desktop", "airfryer", "microwave", "ereader", "giftcard", "audioplayer", "printer", "monitor", "smarttv", "handbag", "coat", "uniform", "kidsjacket", "hairdryer", "pantry", "dining", "washer2", "rideon", "kidsbike", "exercisebike", "novels", "racingwheel", "carvacuum", "roofrack"];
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
  console.log('\nPR58: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
// Parse a top-level `var NAME = <balanced value>;` from the HTML source.
function extractVar(src, name) {
  const start = src.indexOf('var ' + name + ' = ');
  if (start < 0) throw new Error('var ' + name + ' not found');
  let i = src.indexOf('=', start) + 1;
  while (src[i] === ' ') i++;
  let depth = 0, j = i, inStr = null, esc = false;
  for (; j < src.length; j++) {
    const ch = src[j];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === inStr) inStr = null; }
    else {
      if (ch === '"' || ch === "'") inStr = ch;
      else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') { depth--; if (depth === 0) break; }
    }
  }
  return new Function('return ' + src.slice(i, j + 1))();
}

// ---------------------------------------------------------------------------
// Section A — source (no DB, no jsdom)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  section('A — source markers');

  await test('(a1) zero base64 image data URLs remain in index.html', async () => {
    eq((html.match(/data:image\//g) || []).length, 0, 'no data:image/ occurrences');
    eq(html.indexOf('data:image/jpeg;base64,'), -1, 'no JPEG data URLs');
    eq(html.indexOf('data:image/png;base64,'), -1, 'no PNG data URLs');
    assert(html.indexOf('var IMG = {') >= 0, 'the IMG catalog object still exists');
  });

  await test('(a2) the two logo imgs reference the existing logo file', async () => {
    const logoPath = path.join(SITE, LOGO_FILE);
    assert(fs.existsSync(logoPath), 'the logo file exists');
    const buf = fs.readFileSync(logoPath);
    eq(buf.length, LOGO_BYTES, 'logo file size');
    eq(sha256(buf), LOGO_SHA256, 'logo file sha256');
    eq((html.match(/<img src="assets\/Jirologo1024x1024-72dpi\.jpg"/g) || []).length, 2, 'exactly two logo <img> tags use the file');
    assert(html.indexOf('alt="Jiro — Deal with Confidence" width="150" height="150"') >= 0, 'onboarding logo keeps its 150x150 attrs');
    assert(html.indexOf('alt="Jiro — Deal with Confidence" width="44" height="44"') >= 0, 'header logo keeps its 44x44 attrs');
    assert(html.indexOf('<link rel="icon" type="image/jpeg" href="assets/Jirologo1024x1024-72dpi.jpg"/>') >= 0, 'the favicon already used the same file (unchanged)');
  });

  await test('(a3) the IMG catalog keeps its 42 keys in order, values are file paths', async () => {
    const m = html.match(/var IMG = \{([^}]*)\}/);
    assert(m, 'IMG object found');
    const vals = [...m[1].matchAll(/(\w+):"([^"]*)"/g)].map((x) => [x[1], x[2]]);
    eq(vals.length, 42, 'IMG has 42 entries');
    eq(JSON.stringify(vals.map((v) => v[0])), JSON.stringify(IMG_KEYS), 'IMG keys unchanged, same order');
    for (const [k, v] of vals) {
      eq(v, EXPECTED[k].file, 'IMG.' + k + ' points at its file');
    }
  });

  await test('(a4) all 42 demo files exist and match the extracted bytes', async () => {
    let total = 0;
    for (const k of IMG_KEYS) {
      const exp = EXPECTED[k];
      const p = path.join(SITE, exp.file);
      assert(fs.existsSync(p), 'file exists: ' + exp.file);
      const buf = fs.readFileSync(p);
      eq(buf.length, exp.bytes, exp.file + ' size');
      eq(sha256(buf), exp.sha256, exp.file + ' sha256');
      const isJpeg = buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
      const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
      ok(isJpeg || isPng, exp.file + ' has a valid JPEG/PNG magic');
      if (exp.file.endsWith('.jpg')) ok(isJpeg, exp.file + ' is really JPEG');
      if (exp.file.endsWith('.png')) ok(isPng, exp.file + ' is really PNG');
      total += buf.length;
    }
    eq(total, 4939489, 'total demo bytes');
  });

  await test('(a5) the SEED catalog + CAT_IMG still resolve through IMG', async () => {
    const SEED = extractVar(html, 'SEED');
    eq(SEED.length, 42, 'SEED still has 42 rows');
    for (let i = 0; i < SEED.length; i++) {
      const key = SEED[i][12];
      assert(IMG_KEYS.indexOf(key) >= 0, 'SEED row ' + i + ' imageAsset ' + key + ' is an IMG key');
      assert(fs.existsSync(path.join(SITE, EXPECTED[key].file)), 'SEED row ' + i + ' image file exists');
    }
    const CAT_IMG = extractVar(html, 'CAT_IMG');
    for (const cat of Object.keys(CAT_IMG)) {
      assert(IMG_KEYS.indexOf(CAT_IMG[cat]) >= 0, 'CAT_IMG.' + cat + ' resolves to an IMG key');
    }
  });

  await test('(a6) nothing else changed: no api change, no migration', async () => {
    // i18n key counts are checked in the jsdom section (b5) against the
    // merged runtime STRINGS object (the source builds it by merging
    // several blocks, so a source-side parse undercounts it).
    // No api file references the demo files (this PR touches no api code).
    const apiFiles = [];
    (function walk(d) {
      for (const f of fs.readdirSync(d)) {
        const p = path.join(d, f);
        if (fs.statSync(p).isDirectory()) walk(p); else apiFiles.push(p);
      }
    })(path.join(SITE, 'api'));
    for (const f of apiFiles) {
      const c = fs.readFileSync(f, 'utf-8');
      assert(c.indexOf('assets/demo') === -1, 'no demo-file reference in ' + path.relative(SITE, f));
    }
    const migs = fs.readdirSync(path.join(__dirname, 'plan-b', 'migrations'));
    assert(!migs.some((f) => /^0(1[89]|[2-9][0-9])/.test(f)), 'no migration 018+ (017 is the latest, 2026-12-25)');
  });
}

// ---------------------------------------------------------------------------
// Section B — frontend (jsdom)
// ---------------------------------------------------------------------------
async function runFrontendSection() {
  section('B — frontend (jsdom)');
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(__dirname + '/harness-deps/node_modules/jsdom').JSDOM; }
    catch (e2) {
      try { JSDOM = require('/tmp/harness/node_modules/jsdom').JSDOM; }
      catch (e3) { console.log('SKIP  Frontend section: jsdom not found.'); skipped++; return; }
    }
  }
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const okResp = (obj) => Promise.resolve({
      ok: true, status: 200,
      json: async () => obj, text: async () => JSON.stringify(obj),
    });
    return okResp({ ok: true, orders: [], listings: [] });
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
    },
  });
  const w = dom.window;
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 10; i++) await tick(20); };
  w.profile = { name: 'Seller', piUsername: 'seller1', piUid: 'b58b0000-0000-4000-8000-000000000001', role: 'user', authMethod: 'pi', interests: [] };
  w.piAuth = { uid: 'b58b0000-0000-4000-8000-000000000001', username: 'seller1', sdk: true, savedAt: Date.now() };
  w.piAccessToken = 'token-seller';
  w.lang = 'en';
  await flush();

  await test('(b1) window.IMG has the 42 keys, all file paths', async () => {
    eq(Object.keys(w.IMG).length, 42, 'w.IMG has 42 keys');
    for (const k of IMG_KEYS) {
      eq(w.IMG[k], EXPECTED[k].file, 'w.IMG.' + k);
      assert(w.IMG[k].indexOf('data:') !== 0, 'w.IMG.' + k + ' is not a data URL');
    }
  });

  await test('(b2) listingImage resolves imageAsset, category fallback and default', async () => {
    eq(w.listingImage({ imageAsset: 'phone' }), 'assets/demo/phone.jpg', 'imageAsset phone');
    eq(w.listingImage({ imageAsset: 'controller' }), 'assets/demo/controller.jpg', 'imageAsset controller (jpg, not png)');
    eq(w.listingImage({ category: 'electronics' }), 'assets/demo/headphones.jpg', 'category electronics falls back to headphones');
    eq(w.listingImage({ category: 'fashion' }), 'assets/demo/hoodie.jpg', 'category fashion falls back to hoodie');
    eq(w.listingImage({ category: 'no-such-category' }), 'assets/demo/headphones.jpg', 'unknown category falls back to headphones');
    eq(w.listingImage({ imageUrl: 'https://example.com/x.jpg', imageAsset: 'phone' }), 'https://example.com/x.jpg', 'imageUrl still wins');
    eq(w.listingOwnPhoto({ imageAsset: 'kindle' }), 'assets/demo/kindle.jpg', 'listingOwnPhoto returns the file path');
  });

  await test('(b3) the demo listings still seed (42 rows) and render as file paths', async () => {
    const demos = (w.listings || []).filter((l) => l.demo);
    eq(demos.length, 42, '42 demo listings seeded from SEED');
    for (const l of demos) {
      assert(IMG_KEYS.indexOf(l.imageAsset) >= 0, 'demo listing ' + l.id + ' imageAsset resolves');
    }
  });

  await test('(b4) the rendered page has zero data:image imgs and file-path imgs', async () => {
    // PR #66: seed/demo rows hide once a complete feed has arrived;
    // this is the never-synced catalog, so clear the feed stamp.
    if (w.syncState) w.syncState.lastCompleteFeedAt = 0;
    w.setView({ name: 'home' });
    w.renderView();
    await flush();
    const doc = w.document;
    eq(doc.querySelectorAll('img[src^="data:image"]').length, 0, 'no rendered img uses a data: URL');
    const demoImgs = doc.querySelectorAll('img[src^="assets/demo/"]');
    assert(demoImgs.length >= 1, 'feed renders demo images as file paths (got ' + demoImgs.length + ')');
    eq(doc.querySelectorAll('img[src="assets/Jirologo1024x1024-72dpi.jpg"]').length, 2, 'both logo imgs render the logo file');
    const bad = [...doc.querySelectorAll('img')].filter((im) => (im.getAttribute('src') || '').indexOf('data:image') === 0);
    eq(bad.length, 0, 'no img anywhere still points at a data: URL');
  });

  await test('(b5) merged i18n is 937 keys/language (PR #59 adds 1 demo key + PR #60 adds 1 welcome-back key + 7 later keys (2 PR #66 + 4 midpoint + 1 xNoReviews audit))', async () => {
    const STRINGS = w.STRINGS;
    eq(Object.keys(STRINGS).length, 10, '10 languages');
    for (const lang of LANGS) {
      eq(Object.keys(STRINGS[lang] || {}).length, 937, 'i18n keys in ' + lang);
    }
  });

  dom.window.close();
}

(async () => {
  await runSourceSection();
  await runFrontendSection();
  summary();
})();
