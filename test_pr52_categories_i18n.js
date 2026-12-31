// Jiro — PR #52 D2 categories suite: category labels in all 10 languages.
// Owner decision (2026-12-03, middle recommendation accepted): translate the
// CATEGORY labels to all 10 languages. The GUIDE and LEGAL texts stay
// English + Arabic only — they are NOT touched by this PR.
//
// What PR #52 builds (jiro-site/index.html only, +8,969 B):
//   - CATEGORY_STRINGS gains 8 new language blocks (zh, hi, es, fr, bn,
//     pt, ru, ur), each with all 27 keys (21 leaf categories + 6 main
//     group labels), machine-translated, flagged for his review.
//   - The en and ar blocks are byte-identical to the base (copied verbatim).
//   - No category value/id changed, no category added or removed, no
//     behavior change: catName() still falls back en -> ar -> key.
//   - GUIDE (en+ar, 7 sections each) and LEGAL (en+ar) are byte-identical
//     (sha256-checked). No api change, no migration, no new key in
//     window.STRINGS (923/language after the 4 PR #56 consent keys + 7 PR #57 health keys + 1 PR #59 demo key), no new serverless function.
//
// As-found evidence (all in jiro-site/index.html, base PR #51 tree):
//   - CATEGORY_STRINGS had ONLY en + ar (2 of 10 languages), 27 keys each.
//     The other 8 languages fell back to English via catName().
//   - CATEGORIES = 21 values; MAIN_CATS = 6 groups (electronics_main,
//     home_main, fashion_main, media_main, play_main, auto_main).
//   - catName() is the single rendering path (25 call sites): sell form,
//     admin filter, chips, category browser.
//   - GUIDE = en + ar only (7 sections each, sha 89089401d4dae5ce);
//     LEGAL = en + ar only (sha 0d562d6a94f056d0 — PR #56 added privacy
//     section 9, AI + hosting disclosure, to both languages).
//
// Run from this scratch root:
//   TEST_DATABASE_URL=<redacted>
//     TEST_ALLOW_NON_NEON=1 node test_pr52_categories_i18n.js
// No DB is needed (no migration, no api change); the DB env is accepted
// and ignored. The jsdom section needs jsdom
// (harness-deps/node_modules/jsdom or /tmp/harness/node_modules/jsdom);
// without it that section is skipped.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SITE = path.join(__dirname, 'jiro-site');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');

const LANGS = ['en', 'zh', 'hi', 'es', 'ar', 'fr', 'bn', 'pt', 'ru', 'ur'];
const CATS = ['electronics', 'fashion', 'computers', 'home', 'kindle', 'audible',
  'phones', 'office', 'tvs', 'women-fashion', 'men-fashion', 'kids-fashion',
  'beauty', 'supermarket', 'furniture', 'kitchen', 'toys', 'sports', 'books',
  'games', 'car'];
const MAIN_KEYS = ['electronics_main', 'home_main', 'fashion_main', 'media_main',
  'play_main', 'auto_main'];
const ALL_KEYS = CATS.concat(MAIN_KEYS);
const NEW_LANGS = ['zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];

const GUIDE_SHA = '89089401d4dae5ce';
const LEGAL_SHA = '1ab3db0f5f6a3439'; // 2026-12-25: LEGAL text updated after PR #56 (was 0d562d6a94f056d0) — en+ar only, sha pinned to current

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
  console.log('\nPR52: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) console.log('failures:\n' + failures.map((f) => ' - ' + f).join('\n'));
}

// --- source parsing helpers -------------------------------------------------
function braceMatch(src, openIdx) {
  let depth = 0;
  for (let k = openIdx; k < src.length; k++) {
    const c = src[k];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return src.slice(openIdx, k + 1); }
  }
  return null;
}
function extractVarBlock(src, varName) {
  const i = src.indexOf('var ' + varName + ' = {');
  if (i === -1) return null;
  return braceMatch(src, src.indexOf('{', i));
}
function parseLangBlocks(block) {
  // Returns { lang: { key: value } } for blocks of the form xx:{k:"v",...}.
  const out = {};
  const re = /([a-z]{2}):\{/g;
  let m;
  while ((m = re.exec(block)) !== null) {
    const code = m[1];
    const openIdx = m.index + m[0].length - 1;
    const inner = braceMatch(block, openIdx);
    const body = inner.slice(1, -1);
    const kv = {};
    const kvRe = /(?:\"([^\"]+)\"|([A-Za-z0-9_]+)):"((?:[^"\\]|\\.)*)"/g;
    let km;
    while ((km = kvRe.exec(body)) !== null) {
      kv[km[1] || km[2]] = km[3].replace(/\\"/g, '"').replace(/\\'/g, "'");
    }
    out[code] = kv;
  }
  return out;
}
function sha16(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16); }
function topLevelKeys(block) {
  // Keys at depth 0 of a { ... } block (e.g. GUIDE's en:[...] / LEGAL's
  // en:{...}); a flat /([a-z]{2}):\{/ scan would falsely match nested
  // keys like privacy:{ / terms:{ ("cy", "ms").
  const inner = block.slice(1, -1);
  const out = [];
  let depth = 0, inStr = null, esc = false;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'") { inStr = c; continue; }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
    else if (depth === 0) {
      const m = /^[a-z]{2}\s*:/.exec(inner.slice(i));
      if (m) { out.push(m[0].slice(0, 2)); i += m[0].length - 1; }
    }
  }
  return out;
}

// Section A — source markers (no DB, no jsdom)
// ---------------------------------------------------------------------------
section('A — source markers');
test('(a1) CATEGORY_STRINGS has all 10 languages x 27 keys, all non-empty', () => {
  const block = extractVarBlock(html, 'CATEGORY_STRINGS');
  assert(block, 'CATEGORY_STRINGS block found');
  const langs = parseLangBlocks(block);
  eq(Object.keys(langs).sort().join(','), LANGS.slice().sort().join(','), 'exactly the 10 languages');
  for (const lang of LANGS) {
    const keys = Object.keys(langs[lang] || {});
    eq(keys.length, 27, 'key count in ' + lang);
    for (const k of ALL_KEYS) {
      assert(typeof langs[lang][k] === 'string' && langs[lang][k].trim().length > 0, lang + '.' + k + ' present and non-empty');
    }
  }
});
test('(a2) en/ar authored values unchanged (spot checks)', () => {
  const langs = parseLangBlocks(extractVarBlock(html, 'CATEGORY_STRINGS'));
  eq(langs.en.electronics, 'Electronics', 'en.electronics');
  eq(langs.en['women-fashion'], "Women's fashion", 'en.women-fashion');
  eq(langs.en.electronics_main, 'Electronics & Devices', 'en.electronics_main');
  eq(langs.en.home, 'Home products', 'en.home');
  eq(langs.en.car, 'Car accessories', 'en.car');
  eq(langs.ar.electronics, 'الإلكترونيات', 'ar.electronics');
  eq(langs.ar['women-fashion'], 'الأزياء النسائية', 'ar.women-fashion');
  eq(langs.ar.auto_main, 'سيارات وإكسسوارات', 'ar.auto_main');
  eq(langs.ar.books, 'الكتب', 'ar.books');
});
test('(a3) GUIDE and LEGAL byte-identical (en+ar only, untouched)', () => {
  const g = extractVarBlock(html, 'GUIDE');
  const l = extractVarBlock(html, 'LEGAL');
  assert(g, 'GUIDE block found');
  assert(l, 'LEGAL block found');
  eq(sha16(g), GUIDE_SHA, 'GUIDE sha unchanged');
  eq(sha16(l), LEGAL_SHA, 'LEGAL sha unchanged');
  const gl = topLevelKeys(g);
  eq(gl.sort().join(','), 'ar,en', 'GUIDE still en+ar only');
  const ll = topLevelKeys(l);
  eq(ll.sort().join(','), 'ar,en', 'LEGAL still en+ar only');
});
test('(a4) category values/ids unchanged', () => {
  const m = html.match(/var CATEGORIES = \[([^\]]+)\]/);
  assert(m, 'CATEGORIES array found');
  const vals = m[1].match(/"([^"]+)"/g).map((s) => s.slice(1, -1));
  eq(JSON.stringify(vals), JSON.stringify(CATS), 'CATEGORIES is the same 21 values in order');
});
test('(a5) MAIN_CATS groups unchanged', () => {
  const m = html.match(/var MAIN_CATS = \[([\s\S]*?)\];/);
  assert(m, 'MAIN_CATS found');
  const keys = (m[1].match(/key:"([a-z_]+)"/g) || []).map((s) => s.slice(5, -1));
  eq(JSON.stringify(keys), JSON.stringify(MAIN_KEYS), 'MAIN_CATS is the same 6 groups in order');
});
test('(a6) no api change, no migration, catName fallback untouched', () => {
  const apiDir = path.join(SITE, 'api');
  const apiFiles = [];
  (function walk(d) {
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.js')) apiFiles.push(p);
    }
  })(apiDir);
  assert(apiFiles.length > 0, 'api files found');
  for (const f of apiFiles) {
    const src = fs.readFileSync(f, 'utf-8');
    assert(!src.includes('CATEGORY_STRINGS') && !src.includes('catName'), path.basename(f) + ' has no category code');
  }
  const migDir = path.join(SITE, 'plan-b', 'migrations');
  const migs = fs.existsSync(migDir) ? fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')) : [];
  assert(!migs.some((f) => /^0(1[89]|[2-9][0-9])/.test(f)), 'no migration 018+ (017 is the latest, 2026-12-25; migrations present: ' + migs.join(',') + ')');
  assert(html.includes('function catName(key){ return (CATEGORY_STRINGS[lang] && CATEGORY_STRINGS[lang][key]) || CATEGORY_STRINGS.en[key] || CATEGORY_STRINGS.ar[key] || key; }'), 'catName fallback logic unchanged');
});
test('(a7) new-language values are real translations, not copies', () => {
  const langs = parseLangBlocks(extractVarBlock(html, 'CATEGORY_STRINGS'));
  for (const k of ALL_KEYS) {
    const vals = NEW_LANGS.map((l) => langs[l][k]);
    assert(new Set(vals).size > 1, 'key ' + k + ' differs across the 8 new languages (not a wholesale copy)');
    for (const l of NEW_LANGS) {
      assert(vals[NEW_LANGS.indexOf(l)] !== langs.en[k], l + '.' + k + ' is not just the English value');
    }
  }
});

// Section C — frontend (jsdom): the real category rendering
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
  w.lang = 'en';

  await test('(c1) window.STRINGS is 937 keys/language (PR #56 added 4 consent keys + 7 PR #57 health keys + 1 PR #59 demo key + 1 PR #60 welcome-back key + 1 PR #61 A2U key + 5 PR #64 verification keys + 7 later keys (2 PR #66 + 4 midpoint + 1 xNoReviews audit))', async () => {
    for (const lang of LANGS) eq(Object.keys(w.STRINGS[lang] || {}).length, 937, 'STRINGS key count in ' + lang);
    await tick(10);
  });

  // Spot values: 3 keys per new language (machine-translated, per the report).
  const SPOT = {
    zh: { electronics: '电子产品', 'women-fashion': '女装', books: '图书' },
    hi: { electronics: 'इलेक्ट्रॉनिक्स', fashion: 'फैशन', car: 'कार एक्सेसरीज़' },
    es: { electronics: 'Electrónica', 'kids-fashion': 'Moda infantil', games: 'Videojuegos' },
    fr: { electronics: 'Électronique', beauty: 'Parfums et beauté', sports: 'Sports, fitness et plein air' },
    bn: { electronics: 'ইলেকট্রনিক্স', supermarket: 'সুপারমার্কেট', toys: 'খেলনা ও শিশুদের পণ্য' },
    pt: { electronics: 'Eletrônicos', kitchen: 'Cozinha e eletrodomésticos', media_main: 'Livros e mídia' },
    ru: { electronics: 'Электроника', phones: 'Мобильные телефоны, планшеты и аксессуары', auto_main: 'Автомобили и аксессуары' },
    ur: { electronics: 'الیکٹرانکس', home: 'گھریلو مصنوعات', play_main: 'کھلونے، کھیل اور گیمز' },
  };
  await test('(c2) window.CATEGORY_STRINGS: 10 langs x 27 non-empty keys + spot values', async () => {
    eq(Object.keys(w.CATEGORY_STRINGS).sort().join(','), LANGS.slice().sort().join(','), '10 languages in CATEGORY_STRINGS');
    for (const lang of LANGS) {
      eq(Object.keys(w.CATEGORY_STRINGS[lang]).length, 27, 'key count in ' + lang);
      for (const k of ALL_KEYS) {
        assert(typeof w.CATEGORY_STRINGS[lang][k] === 'string' && w.CATEGORY_STRINGS[lang][k].trim().length > 0, lang + '.' + k + ' non-empty');
      }
    }
    for (const lang of NEW_LANGS) {
      for (const k of Object.keys(SPOT[lang])) {
        eq(w.CATEGORY_STRINGS[lang][k], SPOT[lang][k], lang + '.' + k + ' spot value');
      }
    }
    await tick(10);
  });

  await test('(c3) catName returns the translated label in each language', async () => {
    for (const lang of LANGS) {
      w.lang = lang;
      eq(w.catName('electronics'), w.CATEGORY_STRINGS[lang].electronics, 'catName electronics in ' + lang);
      eq(w.catName('women-fashion'), w.CATEGORY_STRINGS[lang]['women-fashion'], 'catName women-fashion in ' + lang);
      eq(w.catName('car'), w.CATEGORY_STRINGS[lang].car, 'catName car in ' + lang);
    }
    w.lang = 'en';
    await tick(10);
  });

  // Buyer fixture so the sell form renders as it does for a signed-in user.
  w.profile = { name: 'Buyer One', piUsername: 'buyer1', piUid: 'c52b0000-0000-4000-8000-000000000001', role: 'buyer', interests: ['electronics'] };
  w.piAuth = { uid: 'c52b0000-0000-4000-8000-000000000001', username: 'buyer1', sdk: true, savedAt: Date.now() };
  w.piAccessToken = 'token-buyer';
  w.listings = []; w.orders = []; w.disputes = [];
  w.offers = []; w.reports = []; w.insClaims = [];
  w.qaByListing = {}; w.messagesByListing = {};
  await flush();

  const sellCatText = (value) => {
    const sel = q('#sell-cat');
    if (!sel) return null;
    const opt = Array.from(sel.options).find((o) => o.value === value);
    return opt ? opt.textContent : null;
  };
  await test('(c4) sell-form dropdown renders labels in the current language', async () => {
    w.lang = 'fr';
    w.setView({ name: 'sell' }); await flush();
    assert(q('#sell-cat'), 'sell-cat select renders');
    eq(sellCatText('electronics'), 'Électronique', 'fr dropdown: electronics');
    eq(sellCatText('books'), 'Livres', 'fr dropdown: books');
    eq(sellCatText('women-fashion'), 'Mode femme', 'fr dropdown: women-fashion');
    w.lang = 'zh';
    w.setView({ name: 'sell' }); await flush();
    eq(sellCatText('electronics'), '电子产品', 'zh dropdown: electronics');
    eq(sellCatText('books'), '图书', 'zh dropdown: books');
    w.lang = 'ru';
    w.setView({ name: 'sell' }); await flush();
    eq(sellCatText('electronics'), 'Электроника', 'ru dropdown: electronics');
    eq(sellCatText('car'), 'Автоаксессуары', 'ru dropdown: car');
    // Option values are still the category ids (unchanged).
    const sel = q('#sell-cat');
    eq(JSON.stringify(Array.from(sel.options).map((o) => o.value)), JSON.stringify(CATS), 'dropdown values are the 21 category ids in order');
    w.lang = 'en';
  });

  await test('(c5) GUIDE/LEGAL untouched in jsdom (en+ar only)', async () => {
    eq(Object.keys(w.GUIDE).sort().join(','), 'ar,en', 'GUIDE langs');
    eq(w.GUIDE.en.length, 7, 'GUIDE.en has 7 sections');
    eq(w.GUIDE.ar.length, 7, 'GUIDE.ar has 7 sections');
    eq(Object.keys(w.LEGAL).sort().join(','), 'ar,en', 'LEGAL langs');
    assert(!w.LEGAL.zh && !w.LEGAL.fr, 'no GUIDE/LEGAL block in a new language');
    await tick(10);
  });

  await test('(c6) CATEGORIES / MAIN_CATS unchanged in jsdom', async () => {
    eq(JSON.stringify(w.CATEGORIES), JSON.stringify(CATS), 'w.CATEGORIES is the 21 values');
    eq(JSON.stringify(w.MAIN_CATS.map((m) => m.key)), JSON.stringify(MAIN_KEYS), 'w.MAIN_CATS is the 6 groups');
    await tick(10);
  });

  await test('(c7) catName fallback still works for an unknown language', async () => {
    w.lang = 'xx';
    eq(w.catName('electronics'), 'Electronics', 'unknown lang falls back to en');
    eq(w.catName('no-such-category'), 'no-such-category', 'unknown key falls back to the key itself');
    w.lang = 'en';
    await tick(10);
  });

  dom.window.close();
}

(async () => {
  await runFrontendSection();
  summary();
  process.exit(failed ? 1 : 0);
})();
