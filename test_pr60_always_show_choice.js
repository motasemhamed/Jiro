// Jiro — PR #60 always-show-choice suite (owner's request 2026-12-04:
// the app must open on the role-choice ("Enter as") page EVERY time it
// launches, instead of jumping straight into buyer/seller from the
// restored session).
//
// What PR #60 builds (client-only, index.html; no new endpoint, no
// migration — Vercel stays at exactly 12 serverless functions):
//   - loadState() no longer auto-enters on a restored session: a
//     B9-validated restored profile sets _restoredSession and pre-fills
//     the choice screen (prefillChoiceFromProfile: role, language,
//     country, city) instead of calling enterApp() at boot.
//   - The obForm Continue tap enters with the chosen role from the
//     restored profile — no fresh Pi sign-in is forced, nothing is
//     signed out, nothing is wiped (listings, cart, drafts, settings,
//     sync outbox all survive). Admin is excluded: entering the admin
//     room needs a fresh Pi sign-in in this launch (_piAuthFresh, set
//     only by a live SDK sign-in / silent re-auth) — the F7 rule that a
//     piAuth restored from storage is forgeable is preserved.
//   - New i18n key xWelcomeBackChoice x 10 (en+ar authored, other 8
//     machine-translated, flagged for his review). i18n 923 -> 924.
//   - The 923 -> 924 bumps in the 15 earlier suites + pr59 (c1) follow
//     the PR #59 pattern (assertion lines + test names only).
//
// Run from this scratch root:
//   node test_pr60_always_show_choice.js
// The jsdom section needs jsdom (harness-deps/node_modules/jsdom or
// /tmp/harness/node_modules/jsdom); without it that section is skipped.
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const SITE = path.join(__dirname, 'jiro-site');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');

const OWNER60 = 'ffa50fa0-0cff-4e81-8914-d1a2bb8dc6d8';
const SELLER60 = 'c60b0000-0000-4000-8000-000000000001';
const BUYER60 = 'c60b0000-0000-4000-8000-000000000002';
const OTHER60 = 'c60b0000-0000-4000-8000-000000000003';
const LANGS10 = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];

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
  console.log('\nPR60: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}

// ---------------------------------------------------------------------------
// Section A — source markers + syntax (no jsdom)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  section('A — source markers + syntax');
  await test('(a1) 8 inline script blocks, all node --check clean', async () => {
    const reScript = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;
    let m, i = 0;
    while ((m = reScript.exec(html))) {
      i++;
      fs.writeFileSync('/tmp/pr60-block.js', m[1]);
      try { execSync('node --check /tmp/pr60-block.js', { stdio: 'pipe' }); }
      catch (e) { throw new Error('inline script block ' + i + ' fails node --check: ' + String(e.stderr || e.message).slice(0, 200)); }
    }
    eq(i, 8, '8 inline script blocks found');
  });
  await test('(a2) loadState restores but no longer auto-enters', async () => {
    assert(html.indexOf('_restoredSession=true;') >= 0, 'loadState sets _restoredSession on a validated restore');
    assert(html.indexOf('prefillChoiceFromProfile();') >= 0, 'loadState pre-fills the choice screen');
    assert(html.indexOf('profile=d.profile;\n    applyLang(lang);\n    enterApp(') === -1, 'no enterApp() call directly after the restore in loadState');
    assert(html.indexOf('function prefillChoiceFromProfile()') >= 0, 'prefillChoiceFromProfile is defined');
    assert(html.indexOf('obWelcomeBack') >= 0, 'the welcome-back hint element exists');
  });
  await test('(a3) the Continue tap has the restored-session branch; admin needs fresh auth', async () => {
    assert(html.indexOf('if(_restoredSession && profile && obRole!=="admin")') >= 0, 'the restored Continue branch exists');
    assert(html.indexOf('profile.role=obRole; profile.language=lang; profile.country=_cc; profile.governorate=_gg;') >= 0, 'Continue applies the chosen role/country/city to the saved profile');
    assert(html.indexOf('if(!_piAuthFresh){ err.textContent=t("zPiSignInFirst");') >= 0, 'the admin branch requires a fresh Pi sign-in in this launch');
    assert(html.indexOf('piAuth=user; _piAuthFresh=true;') >= 0, 'manual Pi sign-in marks the auth fresh');
    assert(html.indexOf('piAuth = user; _piAuthFresh=true;') >= 0, 'silent re-auth marks the auth fresh');
  });
  await test('(a4) the F7 admin rule and B9 restore checks are untouched', async () => {
    assert(html.indexOf('if(d.profile.role==="admin"){ profile=null; piAuth=null; return false; }') >= 0, 'a restored admin profile is still discarded (F7)');
    assert(html.indexOf('Date.now()-piAuth.savedAt>30*DAY_MS') >= 0, 'the 30-day restored-session expiry is untouched (B9)');
    assert(html.indexOf('String(piAuth.username).toLowerCase()!==String(d.profile.piUsername).toLowerCase()') >= 0, 'the restored identity match check is untouched (B9)');
  });
  await test('(a5) the new key is in the source 11 times (10 dicts + 1 use)', async () => {
    eq((html.match(/xWelcomeBackChoice/g) || []).length, 11, 'xWelcomeBackChoice x 11 in index.html');
  });
  await test('(a6) no new serverless function, no api change', async () => {
    const apiFiles = [];
    (function walk(d) {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        if (f.isDirectory()) walk(path.join(d, f.name));
        else if (f.name.endsWith('.js')) apiFiles.push(path.join(d, f.name));
      }
    })(path.join(SITE, 'api'));
    // PR #61 (F5): 17 -> 16 — the dead api/_lib.js is deleted. Still 12
    // Vercel functions: the deleted file was a lib, not an endpoint.
    eq(apiFiles.length, 16, 'api/ still has 16 js files (12 Vercel functions)');
  });
}

// ---------------------------------------------------------------------------
// Section B — frontend (jsdom): real boots with seeded saved state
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
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 12; i++) await tick(25); };
  const fakeFetch = () => Promise.resolve({
    ok: true, status: 200,
    json: async () => ({ ok: true, orders: [], listings: [] }),
    text: async () => JSON.stringify({ ok: true, orders: [], listings: [] }),
  });
  // A v3 state blob as saveState() writes it: a signed-in seller with one
  // listing, one cart item, one explicit draft; piAuth fresh (saved now).
  function stateBlob(over) {
    const o = over || {};
    const role = o.role || 'seller';
    const username = o.username || 'seller1';
    const uid = o.uid || SELLER60;
    return JSON.stringify({
      v: 3, lang: o.lang || 'en',
      profile: { name: username, piUsername: username, role, language: o.lang || 'en', country: o.country || 'Egypt', governorate: o.gov || 'Cairo', interests: [], authMethod: 'pi' },
      piAuth: o.noPiAuth ? null : { username, uid, sdk: true, serverVerified: false, savedAt: Date.now() },
      listings: o.noData ? [] : [{ id: 600001, uuid: '60-listing-1', title: 'Kept Camera', category: 'electronics', condition: 'used', pricePi: 50, displayPricePi: 51, status: 'active', sellerUid: uid, photoCount: 0, hasVideo: false }],
      cartItems: o.noData ? {} : { 600001: 1 },
      drafts: o.noData ? [] : [{ id: 7001, title: 'Draft One' }],
      orders: [], disputes: [],
    });
  }
  const sellDraftSeed = JSON.stringify({ title: 'Draft Camera', category: 'electronics', condition: 'used', price: '50', governorate: 'Cairo', city: 'Cairo', description: 'd', defects: '', hasVideo: false, hasDiagnostic: false, photos: [], videoUrl: null });
  function bootDom(seed, opts) {
    const o = opts || {};
    return new JSDOM(html, {
      url: 'https://jiro-site-eta.vercel.app/',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      beforeParse(window) {
        window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
        window.Pi = {
          init: async () => ({}),
          authenticate: async () => {
            if (o.authUser === null) throw new Error('user cancelled');
            const u = o.authUser || { username: 'seller1', uid: SELLER60 };
            return { user: u, accessToken: o.authToken || 'token-seller60' };
          },
          createPayment: () => { throw new Error('no Pi in test'); },
        };
        window.fetch = fakeFetch;
        window.Element.prototype.scrollIntoView = () => {};
        if (window.navigator && !window.navigator.geolocation) {
          Object.defineProperty(window.navigator, 'geolocation', { value: { getCurrentPosition: (okCb) => okCb({ coords: { latitude: 30, longitude: 31 } }) }, configurable: true });
        }
        if (o.piBrowser) {
          try { Object.defineProperty(window.navigator, 'userAgent', { value: 'Mozilla/5.0 PiBrowser/1.0', configurable: true }); } catch (e) {}
        }
        if (seed) for (const k of Object.keys(seed)) window.localStorage.setItem(k, seed[k]);
      },
    });
  }
  const q = (dom, sel) => dom.window.document.querySelector(sel);
  const disp = (dom, id) => { const el = q(dom, '#' + id); return el ? el.style.display : '(missing)'; };
  const visible = (dom, id) => disp(dom, id) !== 'none';
  const clickRole = (dom, role) => q(dom, '#obRoles .rolecard[data-role="' + role + '"]').click();
  const submitOb = (dom) => q(dom, '#obContinue').click();

  await test('(b1) i18n is 937 keys/language with xWelcomeBackChoice everywhere', async () => {
    const dom = bootDom();
    await flush();
    const STRINGS = dom.window.STRINGS;
    const counts = {};
    let allOk = true;
    for (const lang of LANGS10) {
      const keys = Object.keys(STRINGS[lang] || {});
      counts[lang] = keys.length;
      if (!('xWelcomeBackChoice' in STRINGS[lang]) || !STRINGS[lang].xWelcomeBackChoice) { allOk = false; console.log('  missing/empty xWelcomeBackChoice in ' + lang); }
      if (lang !== 'en' && STRINGS[lang].xWelcomeBackChoice === STRINGS.en.xWelcomeBackChoice) { allOk = false; console.log('  untranslated xWelcomeBackChoice in ' + lang); }
    }
    const uniq = [...new Set(Object.values(counts))];
    eq(uniq.length, 1, 'all languages have the same key count (got ' + JSON.stringify(counts) + ')');
    eq(uniq[0], 937, 'merged count is 937 (924 + 1 PR #61 key + 5 PR #64 verification keys + 7 later keys (2 PR #66 + 4 midpoint + 1 xNoReviews audit))');
    eq(STRINGS.en.xWelcomeBackChoice, "Welcome back — you're already signed in. Pick a role and tap Continue.", 'en xWelcomeBackChoice is authored');
    eq(STRINGS.ar.xWelcomeBackChoice, 'أهلاً بعودتك — أنت مسجّل الدخول بالفعل. اختر الدور واضغط متابعة.', 'ar xWelcomeBackChoice is authored');
  });

  await test('(b2) boot with a saved seller session opens the choice screen, pre-filled', async () => {
    const dom = bootDom({ jiro_state_v3: stateBlob({}), 'jiro_state_v3:sellDraft': sellDraftSeed });
    await flush();
    const w = dom.window;
    eq(w.__jiroBooted, true, 'the app booted');
    ok(visible(dom, 'onboarding'), 'onboarding is visible on launch (not skipped)');
    ok(!visible(dom, 'appshell'), 'the app shell stays hidden until Continue');
    ok(q(dom, '#obRoles .rolecard[data-role="seller"]').classList.contains('on'), 'the saved seller role is pre-selected');
    ok(!q(dom, '#obRoles .rolecard[data-role="buyer"]').classList.contains('on'), 'buyer is not selected');
    eq(q(dom, '#ob-country').value, 'Egypt', 'country pre-filled from the saved profile');
    eq(q(dom, '#ob-gov').value, 'Cairo', 'city pre-filled from the saved profile');
    eq(q(dom, '#ob-lang').value, 'en', 'language pre-filled from the saved profile');
    ok(visible(dom, 'obWelcomeBack'), 'the welcome-back hint is shown');
    eq(q(dom, '#obWelcomeBack').textContent, w.t('xWelcomeBackChoice'), 'the hint says the user is already signed in');
    ok(visible(dom, 'piAuthStatus'), 'the signed-in-as line is shown (restored piAuth)');
    ok(q(dom, '#piAuthStatus').textContent.indexOf('@seller1') >= 0, 'the signed-in-as line names the saved user');
    eq(w._restoredSession, true, 'the restored-session flag is set');
  });

  await test('(b3) Continue as the pre-selected seller enters the app; saved data survives', async () => {
    const dom = bootDom({ jiro_state_v3: stateBlob({}), 'jiro_state_v3:sellDraft': sellDraftSeed });
    await flush();
    const w = dom.window;
    submitOb(dom);
    await flush();
    ok(!visible(dom, 'onboarding'), 'onboarding hides after Continue');
    ok(visible(dom, 'appshell'), 'the app shell shows after Continue');
    eq(w.profile.role, 'seller', 'the profile role is seller');
    eq(w.view.name, 'sell', 'a seller enters on the sell view');
    ok(q(dom, '#headSub').textContent.indexOf('Seller') >= 0, 'the header shows the Seller role');
    eq(q(dom, '#headName').textContent, 'seller1', 'the header shows the saved user');
    eq(disp(dom, 'obError'), 'none', 'no error is shown (no fresh sign-in demanded)');
    eq(w.listings.filter((l) => l.id === 600001).length, 1, 'the saved listing survived boot + Continue');
    eq(w.cartItems['600001'], 1, 'the saved cart item survived boot + Continue');
    eq(w.drafts.filter((d) => d.id === 7001).length, 1, 'the saved explicit draft survived boot + Continue');
    ok(w.sellDraft && w.sellDraft.title === 'Draft Camera', 'the sell-form draft survived boot + Continue');
    eq(w._restoredSession, false, 'the restored-session flag is consumed by Continue');
    eq(disp(dom, 'obWelcomeBack'), 'none', 'the welcome-back hint hides once inside');
  });

  await test('(b4) picking buyer on the choice screen enters as buyer (home view)', async () => {
    const dom = bootDom({ jiro_state_v3: stateBlob({}) });
    await flush();
    const w = dom.window;
    clickRole(dom, 'buyer');
    await flush();
    ok(q(dom, '#obRoles .rolecard[data-role="buyer"]').classList.contains('on'), 'buyer is selected after the tap');
    ok(!q(dom, '#obRoles .rolecard[data-role="seller"]').classList.contains('on'), 'seller is deselected after the tap');
    submitOb(dom);
    await flush();
    eq(w.profile.role, 'buyer', 'the profile role changed to buyer');
    eq(w.view.name, 'home', 'a buyer enters on the home view');
    ok(q(dom, '#headSub').textContent.indexOf('Buyer') >= 0, 'the header shows the Buyer role');
    ok(w.listings.filter((l) => l.id === 600001).length === 1, 'the saved listing survived the role change');
  });

  await test('(b5) in Pi Browser the silent re-auth still restores the token; the choice screen still comes first', async () => {
    const dom = bootDom({ jiro_state_v3: stateBlob({ role: 'buyer', username: 'seller1' }) }, { piBrowser: true });
    await flush();
    const w = dom.window;
    ok(visible(dom, 'onboarding'), 'onboarding is shown first even where silent re-auth works');
    ok(!visible(dom, 'appshell'), 'the app shell stays hidden until Continue');
    eq(w.piAccessToken, 'token-seller60', 'the silent re-auth restored the Pi access token');
    eq(w.piAuth && w.piAuth.username, 'seller1', 'the silent re-auth restored piAuth');
    eq(w._piAuthFresh, true, 'the silent re-auth marks the auth fresh');
    submitOb(dom);
    await flush();
    ok(visible(dom, 'appshell'), 'Continue enters the app after the silent re-auth');
    eq(w.profile.role, 'buyer', 'the profile role is buyer');
  });

  await test('(b6) signed-out first run is unchanged: choice screen, Continue demands Pi sign-in', async () => {
    const dom = bootDom();
    await flush();
    const w = dom.window;
    ok(visible(dom, 'onboarding'), 'onboarding is visible on a first run');
    ok(!visible(dom, 'appshell'), 'the app shell stays hidden on a first run');
    eq(disp(dom, 'obWelcomeBack'), 'none', 'no welcome-back hint without a saved session');
    eq(w._restoredSession, false, 'no restored-session flag on a first run');
    eq(w.profile, null, 'no profile on a first run');
    submitOb(dom);
    await flush();
    ok(!visible(dom, 'appshell'), 'Continue does NOT enter without a sign-in');
    ok(disp(dom, 'obError') !== 'none', 'an error is shown');
    eq(q(dom, '#obError').textContent, w.t('zPiSignInFirst'), 'the error says to sign in with Pi first (unchanged)');
  });

  await test('(b7) a restored admin profile never auto-enters; admin needs a fresh sign-in', async () => {
    const dom = bootDom({ jiro_state_v3: stateBlob({ role: 'admin', username: 'motasemhamed', uid: OWNER60 }) }, { piBrowser: true });
    await flush();
    const w = dom.window;
    eq(w.profile, null, 'the restored admin profile is discarded at boot (F7)');
    eq(w.piAuth, null, 'the restored admin piAuth is discarded at boot (F7)');
    ok(visible(dom, 'onboarding'), 'onboarding is shown, not the admin room');
    ok(!visible(dom, 'appshell'), 'the app shell stays hidden');
    eq(disp(dom, 'obWelcomeBack'), 'none', 'no welcome-back hint for a discarded admin session');
    clickRole(dom, 'admin');
    submitOb(dom);
    await flush();
    ok(!visible(dom, 'appshell'), 'Continue as admin does NOT enter without a fresh sign-in');
    eq(q(dom, '#obError').textContent, w.t('zPiSignInFirst'), 'the error says to sign in with Pi first');
    // Fresh sign-in as the owner, then Continue as admin enters.
    w.Pi.authenticate = async () => ({ user: { username: 'motasemhamed', uid: OWNER60 }, accessToken: 'token-owner60' });
    q(dom, '#btnPiSignIn').click();
    await flush();
    eq(w.piAuth && w.piAuth.username, 'motasemhamed', 'the fresh Pi sign-in set piAuth');
    eq(w._piAuthFresh, true, 'the fresh sign-in marks the auth fresh');
    submitOb(dom);
    await flush();
    ok(visible(dom, 'appshell'), 'Continue as admin enters after the fresh sign-in');
    eq(w.profile.role, 'admin', 'the profile role is admin');
    eq(w.view.name, 'admin', 'an admin enters on the admin view');
  });

  await test('(b8) a different Pi user signing in on the choice screen clears the old user data (M14)', async () => {
    const dom = bootDom({ jiro_state_v3: stateBlob({}) }, { piBrowser: true });
    await flush();
    const w = dom.window;
    ok(visible(dom, 'onboarding'), 'onboarding is shown first');
    eq(w.cartItems['600001'], 1, 'the old user cart is present before the switch');
    // A different user signs in with Pi on this device, then taps Continue.
    w.piAuth = { username: 'buyerB', uid: OTHER60, sdk: true, savedAt: Date.now() };
    w._piAuthFresh = true;
    submitOb(dom);
    await flush();
    ok(visible(dom, 'appshell'), 'the new user enters the app');
    eq(w.profile.piUsername, 'buyerB', 'the profile is rebuilt from the new sign-in');
    eq(w.profile.role, 'seller', 'the chosen role applies to the new profile');
    eq(w.cartItems['600001'], undefined, 'the old user cart was cleared (M14)');
    eq(w.drafts.filter((d) => d.id === 7001).length, 0, 'the old user drafts were cleared (M14)');
  });

  await test('(b9) sign-out after Continue returns to the choice screen (unchanged)', async () => {
    const dom = bootDom({ jiro_state_v3: stateBlob({}) });
    await flush();
    const w = dom.window;
    submitOb(dom);
    await flush();
    ok(visible(dom, 'appshell'), 'inside the app after Continue');
    w.signOut();
    await flush();
    ok(visible(dom, 'onboarding'), 'onboarding is shown again after sign-out');
    ok(!visible(dom, 'appshell'), 'the app shell hides after sign-out');
    eq(w.profile, null, 'the profile is cleared by sign-out');
    eq(w._restoredSession, false, 'the restored-session flag is cleared by sign-out');
    eq(w._piAuthFresh, false, 'the fresh-auth flag is cleared by sign-out');
  });

  await test('(b10) a restored session with no piAuth still enters from the choice screen', async () => {
    const dom = bootDom({ jiro_state_v3: stateBlob({ noPiAuth: true }) });
    await flush();
    const w = dom.window;
    ok(visible(dom, 'onboarding'), 'onboarding is shown first');
    eq(w._restoredSession, true, 'the session restores even without a saved piAuth');
    submitOb(dom);
    await flush();
    ok(visible(dom, 'appshell'), 'Continue enters without a saved piAuth');
    eq(w.profile.role, 'seller', 'the saved role applies');
  });
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
(async () => {
  await runSourceSection();
  await runFrontendSection();
  summary();
})().catch((e) => {
  console.log('PR60 runner crashed: ' + String((e && e.message) || e));
  console.log((e && e.stack) || '(no stack)');
  process.exit(1);
});
