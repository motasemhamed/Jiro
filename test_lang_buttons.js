// Jiro — عربي|English quick language buttons on the sign-in screen
// (owner order 2026-12-25, TrustFix pattern). The 10-language dropdown
// stays; the two buttons are a shortcut for ar/en with RTL for Arabic.
'use strict';
const fs = require('fs');
const path = require('path');
const HTML_PATH = path.join(__dirname, 'jiro-site', 'index.html');
let passed = 0, failed = 0;
function ok(cond, label, extra) {
  if (cond) { passed++; console.log('PASS  ' + label); }
  else { failed++; console.log('FAIL  ' + label + (extra !== undefined ? '  [' + JSON.stringify(extra) + ']' : '')); }
}
(async () => {
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(__dirname + '/harness-deps/node_modules/jsdom').JSDOM; }
    catch (e2) { console.log('SKIP  jsdom not found'); return; }
  }
  const html = fs.readFileSync(HTML_PATH, 'utf-8');
  const dom = new JSDOM(html, {
    url: 'https://jiro-site-eta.vercel.app/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
      window.Pi = { init: async () => ({}), authenticate: async () => { throw new Error('no sign-in in test'); }, createPayment: () => { throw new Error('no Pi in test'); } };
      window.fetch = () => Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, listings: [] }), text: async () => '{}' });
      window.Element.prototype.scrollIntoView = () => {};
    },
  });
  const w = dom.window, d = w.document;
  await new Promise((r) => setTimeout(r, 300));
  const arBtn = d.querySelector('[data-ob-lang="ar"]');
  const enBtn = d.querySelector('[data-ob-lang="en"]');
  ok(!!arBtn && arBtn.textContent.trim() === 'عربي', 'عربي button on sign-in screen');
  ok(!!enBtn && enBtn.textContent.trim() === 'English', 'English button on sign-in screen');
  const sel = d.getElementById('ob-lang');
  ok(sel && sel.options.length === 10, 'dropdown still offers all 10 languages', sel && sel.options.length);
  arBtn.click();
  ok(d.documentElement.dir === 'rtl' && d.documentElement.lang === 'ar', 'عربي click -> RTL + lang=ar', d.documentElement.dir + '/' + d.documentElement.lang);
  ok(sel.value === 'ar', 'dropdown synced to ar');
  ok(arBtn.classList.contains('on') && arBtn.getAttribute('aria-pressed') === 'true' && !enBtn.classList.contains('on'), 'عربي button marked active');
  ok(d.querySelector('[data-i18n="welcome"]').textContent.includes('جيرو'), 'welcome text is Arabic');
  enBtn.click();
  ok(d.documentElement.dir === 'ltr' && d.documentElement.lang === 'en' && sel.value === 'en', 'English click -> LTR + lang=en');
  ok(enBtn.classList.contains('on') && !arBtn.classList.contains('on'), 'English button marked active');
  // A third language via the dropdown still works and clears both buttons.
  sel.value = 'fr';
  sel.dispatchEvent(new w.Event('change', { bubbles: true }));
  ok(d.documentElement.lang === 'fr' && !arBtn.classList.contains('on') && !enBtn.classList.contains('on'), 'dropdown third language works, buttons unmarked');
  dom.window.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
