// Jiro — PR #32 Amazon-style product page verification.
// Run: node test_product_page_amazon.js  (from workspace/your_files/jiro-pr32-scratch)
// Frontend-only (real index.html booted in jsdom, fetch mocked, no DB).
// What it proves:
//  - the 4 new i18n keys exist in all 10 languages and are translated
//  - reviews: seeded per-listing ratings show stars + comment + buyer name
//    + date, newest first, with the average; no reviews -> honest empty
//    state, never invented stars
//  - other sellers: a cheaper matching listing from another seller is
//    listed cheapest-first; self / same-seller / non-matching / sold /
//    wrong-category listings are excluded; clicking a row opens it;
//    no match -> no section at all
//  - bought-together: complement-category suggestions show (pens for a
//    drawing board); same-category-only items do not; the heading never
//    claims co-purchase ("bought together" / "frequently" appear nowhere)
//  - a listing with no reviews, no matches and no complements still
//    renders the full existing page (title / price / description /
//    checkout intact)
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

const SELLER = '22222222-2222-4222-8222-222222222222';
const SELLER2 = '33333333-3333-4333-8333-333333333333';
const SELLER3 = '44444444-4444-4444-8444-444444444444';
const SELLER4 = '55555555-5555-4555-8555-555555555555';
const SELLER5 = '66666666-6666-4666-8666-666666666666';
const SELLER6 = '77777777-7777-4777-8777-777777777777';
const SELLER7 = '88888888-8888-4888-8888-888888888888';
const SELLER8 = '99999999-9999-4999-8999-999999999999';
const SELLER9 = '12121212-1212-4121-8121-121212121212';
const MAIN_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();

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
  const fake = { calls: [], listingReviews: {} };
  fake.listingReviews[MAIN_UUID] = {
    ok: true, listingId: MAIN_UUID, average: 4.5, count: 2,
    reviews: [
      { stars: 5, comment: 'My daughter loves it', raterName: '@buyer1', at: iso(NOW - 86400000) },
      { stars: 4, comment: 'Good board, pens dry fast', raterName: '@buyer2', at: iso(NOW - 2 * 86400000) },
    ],
  };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    fake.calls.push({ method, path: u.pathname + u.search });
    const okResp = (obj) => Promise.resolve({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
    const errResp = (status, code) => Promise.resolve({ ok: false, status, json: async () => ({ ok: false, error: code }), text: async () => JSON.stringify({ ok: false, error: code }) });
    if (u.pathname === '/api/listings' && method === 'GET') return okResp({ ok: true, listings: [] });
    if (u.pathname === '/api/ratings' && method === 'GET' && u.searchParams.get('listingId')) {
      const d = fake.listingReviews[u.searchParams.get('listingId')];
      if (d) return okResp(d);
      return okResp({ ok: true, listingId: u.searchParams.get('listingId'), average: null, count: 0, reviews: [] });
    }
    if (u.pathname === '/api/ratings' && method === 'GET' && u.searchParams.get('uid')) {
      return okResp({ ok: true, profile: { uid: u.searchParams.get('uid'), name: null, verified: false, memberSince: null, stars: { overall: { avg: null, count: 0 }, asSeller: { avg: null, count: 0 }, asBuyer: { avg: null, count: 0 } }, deals: { total: 0, successful: 0 }, seriousness: null, tier: 'hesitant', disputes: { total: 0, won: 0, lost: 0, open: 0 }, latest: [] } });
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
    },
  });
  const { window } = dom;
  const { document } = window;
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));
  const flush = async () => { for (let i = 0; i < 10; i++) await tick(20); };
  const q = (sel, root) => (root || document).querySelector(sel);
  const qa = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const click = (el) => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); };
  const photo = 'data:image/jpeg;base64,AAAAPHOTO';
  const video = 'data:video/mp4;base64,AAAVIDEO';

  window.profile = { name: 'Seller One', piUsername: 'seller1', piUid: SELLER, role: 'seller', authMethod: 'pi', interests: [], governorate: 'Cairo' };
  window.piAuth = { uid: SELLER, username: 'seller1', sdk: true };
  window.piAccessToken = 'token-seller';
  window.lang = 'en';
  window.orders = [];
  const mk = (o) => Object.assign({
    description: 'A test listing', defects: 'None', condition: 'new', governorate: 'Cairo', city: 'Cairo',
    sellerName: 'Seller One', sellerUid: SELLER, grade: 'good', specs: null, createdAt: NOW - 86400000,
    imageUrl: photo, imageUrls: [photo], hasVideo: false, videoUrl: null, sold: false, demo: false,
  }, o);
  window.listings = [
    mk({ id: 1, uuid: MAIN_UUID, title: 'Led Drawing Board', category: 'toys', pricePi: 100, sellerName: 'Seller One', sellerUid: SELLER, grade: 'excellent', specs: { brand: 'Geniric', model: 'Generic', color: 'Pink' }, city: 'Nast city', description: 'LED Drawing Board for Kids, rechargeable', defects: 'New item', imageUrls: [photo, photo, photo, photo], hasVideo: true, videoUrl: video }),
    mk({ id: 2, uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: 'LED Drawing Board', category: 'toys', pricePi: 80, condition: 'used', sellerName: 'Seller Two', sellerUid: SELLER2 }),
    mk({ id: 3, uuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', title: 'Led Drawing Board', category: 'toys', pricePi: 120, sellerName: 'Seller Three', sellerUid: SELLER3 }),
    mk({ id: 4, uuid: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', title: 'Led Drawing Board', category: 'toys', pricePi: 50, sellerName: 'Seller One', sellerUid: SELLER }),
    mk({ id: 5, uuid: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', title: 'Drawing Board Stand', category: 'toys', pricePi: 30, sellerName: 'Seller Four', sellerUid: SELLER4 }),
    mk({ id: 6, uuid: 'ffffffff-ffff-4fff-8fff-ffffffffffff', title: 'Led Drawing Board', category: 'home', pricePi: 40, sellerName: 'Seller Five', sellerUid: SELLER5 }),
    mk({ id: 7, uuid: '11111111-1111-4111-8111-111111111111', title: 'Marker Pens Set', category: 'office', pricePi: 10, sellerName: 'Seller Five', sellerUid: SELLER5 }),
    mk({ id: 8, uuid: '12121212-1212-4121-8121-121212121212', title: 'Colouring Book', category: 'books', pricePi: 8, sellerName: 'Seller Six', sellerUid: SELLER6 }),
    mk({ id: 9, uuid: '13131313-1313-4131-8131-131313131313', title: 'Toy Robot', category: 'toys', pricePi: 60, sellerName: 'Seller Seven', sellerUid: SELLER7 }),
    mk({ id: 10, uuid: '14141414-1414-4141-8141-141414141414', title: 'Led Drawing Board', category: 'toys', pricePi: 70, sellerName: 'Seller Eight', sellerUid: SELLER8, sold: true }),
    mk({ id: 11, uuid: '15151515-1515-4151-8151-151515151515', title: 'Vintage Car Mirror', category: 'car', pricePi: 200, sellerName: 'Seller Nine', sellerUid: SELLER9, description: 'A rare mirror for a vintage car' }),
  ];
  async function openProduct(id) {
    window.view = { name: 'product', id };
    window.renderView();
    await flush();
  }

  await test('i18n: the 4 new product-page keys exist in all 10 languages and are translated', async () => {
    const STRINGS = window.STRINGS;
    for (const k of ['xProdReviews', 'xNoProdReviews', 'xOtherSellers', 'xGoesWellWith']) {
      for (const lang of ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur']) {
        assert(STRINGS[lang] && typeof STRINGS[lang][k] === 'string' && STRINGS[lang][k].length > 0, k + ' missing in ' + lang);
        if (lang !== 'en') assert(STRINGS[lang][k] !== STRINGS.en[k], k + ' untranslated in ' + lang);
      }
    }
    eq(STRINGS.en.xProdReviews, 'Buyer reviews', 'EN heading');
    eq(STRINGS.en.xGoesWellWith, 'Goes well with this', 'EN goes-well-with heading');
  });

  await test('reviews: seeded ratings show stars + comment + buyer + date, newest first, with the average', async () => {
    await openProduct(1);
    const sec = q('#prod-reviews');
    assert(sec, 'reviews section exists');
    assert(sec.textContent.indexOf('Buyer reviews') >= 0, 'heading is Buyer reviews');
    const body = q('#prod-reviews-body');
    assert(body, 'reviews body exists');
    assert(body.textContent.indexOf('4.5') >= 0, 'average 4.5 shown, got: ' + body.textContent);
    assert(body.textContent.indexOf('2 Buyer reviews') >= 0, 'count shown');
    assert(body.textContent.indexOf('My daughter loves it') >= 0, 'newest comment shown');
    assert(body.textContent.indexOf('Good board, pens dry fast') >= 0, 'older comment shown');
    assert(body.textContent.indexOf('My daughter loves it') < body.textContent.indexOf('Good board, pens dry fast'), 'newest first');
    assert(body.textContent.indexOf('@buyer1') >= 0 && body.textContent.indexOf('@buyer2') >= 0, 'buyer names shown');
    assert(body.textContent.indexOf('2026') >= 0, 'dates shown');
    assert(body.textContent.indexOf('★') >= 0, 'stars shown');
  });

  await test('reviews: no reviews -> honest empty state, never invented stars', async () => {
    await openProduct(9); // Toy Robot has no canned reviews
    const body = q('#prod-reviews-body');
    assert(body, 'reviews body exists');
    assert(body.textContent.indexOf('No reviews for this product yet.') >= 0, 'empty state shown, got: ' + body.textContent);
    assert(body.textContent.indexOf('★') === -1, 'no stars invented');
  });

  await test('other sellers: cheaper match listed first; self/same-seller/non-match/sold/wrong-category excluded', async () => {
    await openProduct(1);
    const sec = q('#prod-others');
    assert(sec, 'other-sellers section exists');
    assert(sec.textContent.indexOf('Same product from other sellers') >= 0, 'heading present');
    const txt = sec.textContent;
    assert(txt.indexOf('Seller Two') >= 0, 'cheaper seller listed');
    assert(txt.indexOf('Seller Three') >= 0, 'pricier seller listed');
    assert(txt.indexOf('Seller Two') < txt.indexOf('Seller Three'), 'cheapest first');
    assert(txt.indexOf('81.6') >= 0 || txt.indexOf('81') >= 0, 'cheaper shown price present');
    assert(txt.indexOf('Seller One') === -1, 'same seller excluded (even at 50 π)');
    assert(txt.indexOf('Drawing Board Stand') === -1, 'non-matching title excluded');
    assert(txt.indexOf('Seller Eight') === -1, 'sold listing excluded');
    assert(txt.indexOf('Seller Five') === -1, 'wrong-category listing excluded');
    assert(qa('[data-open]', sec).length === 2, 'exactly 2 rows');
  });

  await test('other sellers: clicking a row opens that listing', async () => {
    await openProduct(1);
    const row = q('#prod-others [data-open="2"]');
    assert(row, 'row for seller 2 exists');
    click(row);
    await flush();
    eq(window.view.name, 'product', 'still on a product page');
    eq(window.view.id, 2, 'opened listing 2');
    assert(q('.ptitle') && q('.ptitle').textContent.indexOf('LED Drawing Board') >= 0, 'product 2 title shown');
  });

  await test('other sellers: no match -> no section at all', async () => {
    await openProduct(11); // unique title, no other seller has it
    assert(!q('#prod-others'), 'no other-sellers section when nothing matches');
  });

  await test('bought-together: complement suggestions show (pens + book for a drawing board)', async () => {
    await openProduct(1);
    const tg = q('#prod-together');
    assert(tg, 'bought-together section exists');
    assert(tg.textContent.indexOf('Goes well with this') >= 0, 'honest neutral heading');
    assert(tg.textContent.indexOf('Marker Pens Set') >= 0, 'pens suggested');
    assert(tg.textContent.indexOf('Colouring Book') >= 0, 'book suggested');
    assert(tg.textContent.indexOf('Toy Robot') === -1, 'same-category-only item is not a complement');
    assert(tg.textContent.indexOf('Led Drawing Board') === -1, 'the same product is never suggested with itself');
    const low = tg.textContent.toLowerCase();
    assert(low.indexOf('bought together') === -1, 'heading never claims co-purchase');
    assert(low.indexOf('frequently') === -1, 'no "frequently" claim anywhere in the section');
  });

  await test('empty page: no reviews, no matches, no complements -> full existing page still renders', async () => {
    await openProduct(11);
    assert(q('#prod-reviews'), 'reviews section exists (empty state)');
    assert(q('#prod-reviews-body').textContent.indexOf('No reviews for this product yet.') >= 0, 'reviews empty state');
    assert(!q('#prod-others'), 'no other-sellers section');
    assert(!q('#prod-together'), 'no bought-together section');
    assert(q('.ptitle') && q('.ptitle').textContent.indexOf('Vintage Car Mirror') >= 0, 'title intact');
    assert(q('.pricebox') && q('.pricebox').textContent.indexOf('204') >= 0, 'price box intact (200 x 1.02)');
    assert(document.body.textContent.indexOf('A rare mirror for a vintage car') >= 0, 'description intact');
    assert(q('section.checkout'), 'checkout intact');
  });

  await test('sections sit below description/defects and above checkout, in order', async () => {
    await openProduct(1);
    const html = document.body.innerHTML;
    const iDesc = html.indexOf('LED Drawing Board for Kids');
    const iRev = html.indexOf('id="prod-reviews"');
    const iOth = html.indexOf('id="prod-others"');
    const iTog = html.indexOf('id="prod-together"');
    const iCo = html.indexOf('class="checkout"');
    assert(iDesc > 0 && iRev > iDesc, 'reviews after description');
    assert(iOth > iRev, 'other sellers after reviews');
    assert(iTog > iOth, 'bought-together after other sellers');
    assert(iCo > iTog, 'checkout after all three sections');
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) console.log('failures: ' + failures.join(', '));
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
