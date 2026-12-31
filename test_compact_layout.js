// Jiro — compact layout verification (6 UI changes). Run: node test_compact_layout.js
// Boots the real index.html in jsdom (fetch/Pi mocked) and proves:
//  1 category dropdown (main+sub, all) applies the filter at once
//  2 gear button groups used/new, search, governorate, saved searches,
//    image search and the specs filter, handlers intact
//  3 price on one line opposite condition/governorate (card) and
//    opposite the product data (product page)
//  4 icon-only action bar, title + aria-label kept, no visible text
//  5 comment icon opens a box saved into the product Q&A; on the
//    product page it jumps to the question box
//  6 calculator icon opens the commission/tax calculator at the product
//    price; shipping calculator folds behind its button while delivery
//    method, insurance and checkout totals stay visible
'use strict';
const fs = require('fs');
const path = require('path');
let JSDOM;
try { JSDOM = require('jsdom').JSDOM; }
catch (e) { JSDOM = require('/tmp/harness/node_modules/jsdom').JSDOM; }

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('ok -', name); } else { fail++; console.log('FAIL -', name); } }

const dom = new JSDOM(html, {
  url: 'https://jiro0294.pinet.com/',
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  beforeParse(window) {
    window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
    window.Pi = { init: async () => ({}), authenticate: async () => { throw new Error('no Pi in test'); }, createPayment: () => { throw new Error('no Pi in test'); } };
    window.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, listings: [], orders: [] }), text: async () => '{}' });
    window.Element.prototype.scrollIntoView = function () { window.__scrolled = this.id || true; };
  },
});
const { window } = dom;
const { document } = window;
const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
const q = (s, r) => (r || document).querySelector(s);
const qa = (s, r) => Array.from((r || document).querySelectorAll(s));
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));

(async () => {
  await tick(300);
  const PHOTO = 'data:image/png;base64,iVBORw0KGgo=';
  window.profile = { name: 'Tester', piUsername: 'tester', role: 'buyer', interests: [], country: 'Egypt', governorate: 'Cairo' };
  window.listings = [
    { id: 1, title: 'Phone A', description: 'd', defects: '', category: 'phones', condition: 'used', governorate: 'Cairo', city: '', sellerName: 'Seller One', pricePi: 100, imageUrl: PHOTO, specs: { brand: 'Acme', color: 'black' } },
    { id: 2, title: 'Chair B', description: 'd', defects: '', category: 'furniture', condition: 'used', governorate: 'Giza', city: '', sellerName: 'Seller Two', pricePi: 50, imageUrl: PHOTO },
  ];
  window.view = { name: 'home' };
  window.renderView();
  await tick(50);

  // 1: category menu — tidy rows, no duplicated group titles, no dashes
  const cat = q('#home-cat'), menu = q('#home-cat-menu');
  const rows = qa('[data-cat]', menu);
  const values = rows.map((b) => b.getAttribute('data-cat'));
  ok(cat && menu && menu.hidden === true && rows.length === 28 && new Set(values).size === 28
    && qa('.catrowbtn.main', menu).length === 7 && qa('.catrowbtn.sub', menu).length === 21
    && !menu.querySelector('optgroup') && !menu.textContent.includes('—'),
    '1a category menu: all + 6 main + 21 sub, each once, no group titles or dashes');
  ok(html.includes('.catmenu{') && html.includes('max-height:min(55vh,24rem)') && html.includes('overflow-y:auto')
    && html.includes('.catrowbtn.main{font-weight:800') && html.includes('.catrowbtn.sub{padding-inline-start:1.9rem}'),
    '1b menu is height-capped and scrollable; main bold, sub indented by spacing');
  click(cat);
  ok(menu.hidden === false && cat.getAttribute('aria-expanded') === 'true', '1c category button opens the menu');
  click(q('[data-cat="phones"]', menu));
  await tick(50);
  ok(window.homeState.category === 'phones' && qa('.lcard').length === 1 && document.body.textContent.includes('Phone A'),
    '1d choosing a subcategory applies the filter at once');
  click(q('#home-cat'));
  click(q('[data-cat="electronics_main"]', q('#home-cat-menu')));
  await tick(50);
  ok(window.homeState.category === 'electronics_main' && qa('.lcard').length === 1,
    '1e choosing a main category applies the filter at once');
  click(q('#home-cat'));
  click(q('[data-cat=""]', q('#home-cat-menu')));
  await tick(50);
  ok(window.homeState.category === '' && qa('.lcard').length === 2, '1f all categories shows everything');

  // 2: gear panel grouping
  const gear = q('#home-gear'), panel = q('#home-filters');
  ok(gear && gear.textContent.includes('⚙') && panel && panel.hidden === true, '2a gear button present, panel folded');
  click(gear);
  ok(panel.hidden === false && q('[data-cond="new"]', panel) && q('#home-search', panel) && q('#home-gov', panel)
    && q('#ss-save', panel) && q('#ss-img', panel) && q('#spec-brand', panel) && q('#spec-color', panel),
    '2b gear panel groups used/new, search, governorate, saved searches, image search, specs filter');
  click(q('[data-cond="new"]', panel));
  await tick(50);
  ok(window.homeState.condition === 'new', '2c original condition handler still works');
  window.homeState.condition = 'used'; window.renderView(); await tick(50);

  // 3+4: card price row + icon bar
  const card = q('.lcard');
  const row = q('.pricerow', card);
  ok(row && q('.mt', row) && q('.pr', row) && q('.pr', row).textContent.includes('π'),
    '3a card price on one line opposite condition/governorate');
  const acts = qa('.card-actions .act-btn', card);
  ok(acts.length === 6 && acts.every((b) => b.title && b.getAttribute('aria-label') && !b.querySelector('.albl')),
    '4 icon-only action bar with title + aria-label, no visible labels');

  // 5: comment on card -> Q&A store
  click(q('[data-comment="1"]'));
  const box = q('.commentbox');
  ok(!!box, '5a comment icon opens a comment box under the product');
  box.querySelector('input').value = 'Is it available?';
  click(box.querySelector('button'));
  ok((window.qaByListing[1] || []).some((x) => x.q === 'Is it available?'),
    '5b comment saved into the existing product Q&A');

  // 6a: calculator icon -> calc view at product price
  click(q('[data-calc="1"]'));
  await tick(50);
  ok(window.view.name === 'calc' && Number(q('#calc-price').value) === 100,
    '6a calculator opens at the product price');

  // product page: 3b price row, 5c comment jump, 6b shipping fold
  window.view = { name: 'product', id: 1 };
  window.renderView();
  await tick(50);
  const prow = qa('.pricerow').find((r) => q('.pmeta', r));
  ok(prow && q('.pr', prow) && q('.pr', prow).textContent.includes('π'),
    '3b product price on one line opposite the product data');
  click(q('[data-comment="1"]'));
  await tick(30);
  ok(window.__scrolled === 'qa-q', '5c product comment icon jumps to the question box'); // jsdom never moves activeElement; scroll target is the proof, focus() runs for real browsers
  click(q('[data-action-panel-btn="buy"]')); await tick(20);
  const scBody = q('#sc-body'), scToggle = q('#sc-toggle');
  ok(scToggle && scBody && scBody.hidden === true && q('input[name="del-method"]') && q('#co-insurance') && q('.break .total'),
    '6b buy panel opens delivery method, insurance, totals; shipping calculator folded');
  click(scToggle);
  ok(scBody.hidden === false && q('#sc-calc', scBody), '6c shipping calculator opens behind its button');

  console.log(`\n${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
