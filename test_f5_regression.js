// F5 verification harness — rate limiting, CORS env rule, CSP meta +
// vercel.json consistency, engines/lockfile, i18n merge chain, syntax.
// Run: node test_f5_regression.js
(async () => {
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const SITE = path.join(__dirname, 'jiro-site'); // PR #61 (T4-03): was hardcoded to the stale deploy copy; suites must test this scratch.
const LIB_PATH = SITE + '/api/payments/_lib.js';
const html = fs.readFileSync(SITE + '/index.html', 'utf-8');
let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  [' + JSON.stringify(extra) + ']' : '')); }
}

// The CSP, byte-identical to build_fix_f5.py — meta tag and vercel.json
// must both carry exactly this string.
// PR #74 (H-03): the private Blob host joins img-src/media-src —
// authenticated admin reads of private verification/dispute media.
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' https://sdk.minepi.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: https://*.public.blob.vercel-storage.com https://*.private.blob.vercel-storage.com; media-src 'self' data: blob: https://*.public.blob.vercel-storage.com https://*.private.blob.vercel-storage.com; connect-src 'self' https://*.minepi.com https://socialchain.app https://*.socialchain.app https://api.bigdatacloud.net https://jiro-site-eta.vercel.app https://validation-key-sandy.vercel.app https://vercel.com; frame-src https://*.minepi.com; object-src 'none'; base-uri 'self'; form-action 'self'";

function freshLib() {
  delete require.cache[require.resolve(LIB_PATH)];
  return require(LIB_PATH);
}
function fakeRes() {
  const r = { headers: {}, code: null, body: null, ended: false,
    setHeader(k, v) { this.headers[k] = v; },
    status(s) { this.code = s; return this; },
    json(b) { this.body = b; return this; },
    end() { this.ended = true; } };
  return r;
}
function fakeReq(method, ip, origin) {
  return { method, headers: { origin: origin || 'https://jiro-site-eta.vercel.app', 'x-forwarded-for': ip || '1.2.3.4' }, body: {} };
}

// ---------- 1. Rate limiter (unit, via lib) ----------
let lib = freshLib();
ok(typeof lib.checkRateLimit === 'function', 'limiter: checkRateLimit exported');
ok(lib.RATE_LIMITS && lib.RATE_LIMITS.release.max === 20 && lib.RATE_LIMITS.sign.max === 30, 'limiter: limits are 60/60/30/60/20/30', lib.RATE_LIMITS);

// sign: 30 allowed, 31st blocked with 429 + Retry-After + generic body.
let blocked = null;
for (let i = 1; i <= 31; i++) {
  const res = fakeRes();
  const hit = await lib.checkRateLimit(fakeReq('POST', '1.2.3.4'), res, 'sign');
  if (i <= 30) ok(!hit && res.code === null, 'limiter: sign call ' + i + '/30 allowed', { hit, code: res.code });
  else { blocked = { hit, res }; }
}
ok(blocked.hit === true && blocked.res.code === 429 && blocked.res.body && blocked.res.body.error === 'rate_limited',
  'limiter: sign call 31 blocked with 429 rate_limited', blocked.res);
ok(blocked.res.headers['Retry-After'] && Number(blocked.res.headers['Retry-After']) >= 1 && Number(blocked.res.headers['Retry-After']) <= 60,
  'limiter: Retry-After header present (1..60s)', blocked.res.headers);

// release: 20 allowed, 21st blocked; a different endpoint is unaffected.
let relBlocked = null;
for (let i = 1; i <= 21; i++) {
  const res = fakeRes();
  const hit = await lib.checkRateLimit(fakeReq('POST', '1.2.3.4'), res, 'release');
  if (i === 21) relBlocked = { hit, res };
  else ok(!hit, 'limiter: release call ' + i + '/20 allowed');
}
ok(relBlocked.hit === true && relBlocked.res.code === 429, 'limiter: release call 21 blocked', relBlocked.res.code);
ok(await lib.checkRateLimit(fakeReq('POST', '1.2.3.4'), fakeRes(), 'mine') === false, 'limiter: separate bucket per endpoint (mine still allowed after release exhausted)');

// separate IPs: same endpoint, another IP is unaffected.
ok(await lib.checkRateLimit(fakeReq('POST', '9.9.9.9'), fakeRes(), 'sign') === false, 'limiter: separate bucket per IP');

// window reset: force the bucket expired, next call is allowed again.
const bucket = lib.rateBuckets.get('sign:1.2.3.4');
ok(bucket && bucket.count === 31, 'limiter: bucket counted 31 sign calls', bucket && bucket.count);
bucket.resetAt = Date.now() - 1;
ok(await lib.checkRateLimit(fakeReq('POST', '1.2.3.4'), fakeRes(), 'sign') === false, 'limiter: new window after expiry allows again');
ok(lib.rateBuckets.get('sign:1.2.3.4').count === 1, 'limiter: bucket reset to count 1 in the new window');

// ---------- 2. Rate limiter (handler level) ----------
// OPTIONS preflights are never limited: 40 OPTIONS calls, all 204, and
// the bucket is never created — a later POST from the same IP is allowed.
const signH = require(SITE + '/api/payments/sign.js');
let all204 = true;
for (let i = 0; i < 40; i++) {
  const res = fakeRes();
  await signH(fakeReq('OPTIONS', '5.6.7.8'), res);
  if (res.code !== 204) all204 = false;
}
ok(all204, 'limiter: 40 OPTIONS preflights all 204 (never limited)');
ok(!lib.rateBuckets.has('sign:5.6.7.8'), 'limiter: OPTIONS created no bucket');
let post429 = 0, postOther = 0;
for (let i = 1; i <= 31; i++) {
  const res = fakeRes();
  await signH(fakeReq('POST', '5.6.7.8'), res);
  if (res.code === 429) post429++;
  else postOther++;
}
ok(postOther === 30 && post429 === 1, 'limiter: handler sign 30 POSTs pass, 31st is 429', { postOther, post429 });

// ---------- 3. CORS env rule ----------
delete process.env.VERCEL_ENV;
lib = freshLib();
let origins = lib.getAllowedOrigins();
ok(origins.length === 4 && origins.indexOf('http://localhost:3000') >= 0, 'CORS: no VERCEL_ENV -> 4 origins incl. localhost', origins);
let res = fakeRes();
lib.applyCors(fakeReq('POST', '1.1.1.1', 'http://localhost:3000'), res);
ok(res.headers['Access-Control-Allow-Origin'] === 'http://localhost:3000', 'CORS: localhost origin allowed outside Production');
res = fakeRes();
lib.applyCors(fakeReq('POST', '1.1.1.1', 'https://evil.example.com'), res);
ok(!res.headers['Access-Control-Allow-Origin'], 'CORS: unknown origin gets no ACAO header');
res = fakeRes();
lib.applyCors(fakeReq('OPTIONS', '1.1.1.1', 'https://jiro-site-eta.vercel.app'), res);
ok(res.code === 204, 'CORS: OPTIONS preflight still answers 204');

process.env.VERCEL_ENV = 'production';
lib = freshLib();
origins = lib.getAllowedOrigins();
ok(origins.length === 3 && origins.indexOf('http://localhost:3000') === -1, 'CORS: VERCEL_ENV=production -> 3 origins, no localhost', origins);
ok(origins.indexOf('https://jiro-site-eta.vercel.app') >= 0 && origins.indexOf('https://validation-key-sandy.vercel.app') >= 0 && origins.indexOf('https://jirogzyr7499.pinet.com') >= 0, 'CORS: production still allows the 3 Jiro origins');
res = fakeRes();
lib.applyCors(fakeReq('POST', '1.1.1.1', 'http://localhost:3000'), res);
ok(!res.headers['Access-Control-Allow-Origin'], 'CORS: localhost origin NOT allowed in Production');

process.env.VERCEL_ENV = 'preview';
lib = freshLib();
ok(lib.getAllowedOrigins().indexOf('http://localhost:3000') >= 0, 'CORS: VERCEL_ENV=preview -> localhost allowed');
delete process.env.VERCEL_ENV;
lib = freshLib();

// ---------- 4. CSP: meta tag + vercel.json ----------
const metaM = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/);
ok(!!metaM, 'CSP: meta tag present in index.html');
ok(metaM && metaM[1] === CSP, 'CSP: meta content is exactly the current policy (PR #61: header == meta)', metaM && metaM[1].slice(0, 80));
ok(html.indexOf('<meta http-equiv="Content-Security-Policy"') < html.indexOf('sdk.minepi.com/pi-sdk.js'), 'CSP: meta tag comes before the Pi SDK script tag');
ok(html.indexOf('<meta http-equiv="Content-Security-Policy"') < html.indexOf('<style>'), 'CSP: meta tag comes before the inline <style>');
const vercel = JSON.parse(fs.readFileSync(SITE + '/vercel.json', 'utf-8'));
// PR #69: cache headers for the document — 3 rules: / and /index.html
// (Cache-Control no-cache + CSP), /(.*) (CSP). Every CSP header value
// must still equal the meta policy exactly.
ok(Array.isArray(vercel.headers) && vercel.headers.length === 3 &&
  vercel.headers.map((r) => r.source).join(',') === '/,/index.html,/(.*)',
  'CSP: vercel.json has header rules for /, /index.html, /(.*) (PR #69)');
for (const rule of vercel.headers) {
  const csp = rule.headers.filter((h) => h.key === 'Content-Security-Policy');
  ok(csp.length === 1 && csp[0].value === CSP, 'CSP: vercel.json ' + rule.source + ' header value is exactly the current policy (header == meta)');
}
for (const src of ['/', '/index.html']) {
  const rule = vercel.headers.filter((r) => r.source === src)[0];
  const cc = rule && rule.headers.filter((h) => h.key === 'Cache-Control')[0];
  ok(!!cc && cc.value === 'no-cache, must-revalidate', 'CSP: ' + src + ' sends Cache-Control no-cache (PR #69)');
}
ok(CSP.indexOf("'unsafe-inline'") >= 0 && (CSP.match(/'unsafe-inline'/g) || []).length === 2, 'CSP: unsafe-inline in script-src and style-src only');
ok(CSP.indexOf("'unsafe-eval'") === -1, 'CSP: no unsafe-eval (page has no eval/new Function)');
for (const tok of ['https://sdk.minepi.com', 'https://fonts.googleapis.com', 'https://fonts.gstatic.com', 'https://api.bigdatacloud.net', 'https://*.minepi.com', 'https://socialchain.app', 'https://*.public.blob.vercel-storage.com', 'https://*.private.blob.vercel-storage.com', 'https://vercel.com', 'data:', 'blob:']) {
  ok(CSP.indexOf(tok) >= 0, 'CSP: policy covers ' + tok);
}
// Every external resource the page actually loads is covered by the policy.
const extSrcs = new Set();
let m;
const re1 = /(?:src|href)="https:\/\/[^"]+"/g;
while ((m = re1.exec(html)) !== null) extSrcs.add(m[0].match(/https:\/\/[^/"]+/)[0]);
const re2 = /fetch\("https:\/\/[^"]+"/g;
while ((m = re2.exec(html)) !== null) extSrcs.add(m[0].match(/https:\/\/[^/"]+/)[0]);
for (const o of extSrcs) {
  ok(CSP.indexOf(o) >= 0 || o === 'https://jiro-site-eta.vercel.app',
    'CSP: external origin ' + o + ' is allowed (or is a share-link fallback, not a fetch)', o);
}
ok(html.indexOf('<iframe') === -1 && html.indexOf('<object') === -1, 'CSP: no iframes/objects in the page (frame-src none is safe)');

// ---------- 5. package.json + lockfile ----------
const pkg = JSON.parse(fs.readFileSync(SITE + '/package.json', 'utf-8'));
ok(pkg.engines && pkg.engines.node === '>=19', 'pkg: engines node >=19 (@neondatabase/serverless needs >=19)', pkg.engines);
ok(JSON.stringify(pkg.dependencies) === JSON.stringify({ '@neondatabase/serverless': '^1.2.2', '@vercel/blob': '2.9.0', 'pi-backend': '0.1.3' }), 'pkg: dependencies are exactly neon + blob + pi-backend 0.1.3', pkg.dependencies);
ok(fs.existsSync(SITE + '/package-lock.json'), 'pkg: package-lock.json exists');
const lock = JSON.parse(fs.readFileSync(SITE + '/package-lock.json', 'utf-8'));
ok(typeof lock.lockfileVersion === 'number', 'pkg: lockfile has lockfileVersion', lock.lockfileVersion);
ok(lock.name === 'jiro-site' && lock.packages && lock.packages[''] && lock.packages[''].dependencies && lock.packages[''].dependencies['pi-backend'] === '0.1.3',
  'pkg: lockfile root deps match package.json');
ok(lock.packages['node_modules/pi-backend'] && lock.packages['node_modules/pi-backend'].version === '0.1.3',
  'pkg: lockfile pins pi-backend 0.1.3');

// ---------- 6. i18n: merge chain after removing the dead base entries ----------
// Same extraction as test_f3.js (region a + region b).
function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('function not found: ' + name);
  let i = src.indexOf('{', start), depth = 0, j = i;
  for (; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) break; }
  }
  return src.slice(start, j + 1);
}
const iStart = html.indexOf('var STRINGS = {');
const f3EndMark = 'for(var _f3l in STRINGS){ for(var _f3e in F3_STRINGS.en){ if(STRINGS[_f3l][_f3e]===undefined) STRINGS[_f3l][_f3e]=F3_STRINGS.en[_f3e]; } }';
const iEnd = html.indexOf(f3EndMark);
if (iStart < 0 || iEnd < 0) throw new Error('i18n region not found');
const i18nCode = html.slice(iStart, iEnd + f3EndMark.length)
  .replace(/<\/?script[^>]*>/gi, '') + '\nmodule.exports = {STRINGS};';
const zStart = html.indexOf('var Z_STRINGS = {');
const zEndMark = 'for(var _f3z in F3_POSTZ){ if(STRINGS[_f3z]){ for(var _f3k in F3_POSTZ[_f3z]) STRINGS[_f3z][_f3k]=F3_POSTZ[_f3z][_f3k]; } }';
const zEnd = html.indexOf(zEndMark);
if (zStart < 0 || zEnd < 0) throw new Error('Z region not found');
// Region (c): Y_STRINGS (insurance/bulk/templates keys) + its merges, which run
// after the Z merge at runtime. F10.9: the old extraction stopped at Z and
// measured 731 keys while the true runtime count was 786.
const yStart = html.indexOf('var Y_STRINGS = {');
const yEndMark = 'for(var _yl in STRINGS){ for(var _ye in Y_STRINGS.en){ if(!STRINGS[_yl][_ye]) STRINGS[_yl][_ye]=Y_STRINGS.en[_ye]; } }';
const yEnd = html.indexOf(yEndMark);
if (yStart < 0 || yEnd < 0) throw new Error('Y region not found');
const i18nCodeFull = i18nCode.replace('\nmodule.exports = {STRINGS};', '')
  + '\n' + html.slice(zStart, zEnd + zEndMark.length).replace(/<\/?script[^>]*>/gi, '')
  + '\n' + html.slice(yStart, yEnd + yEndMark.length).replace(/<\/?script[^>]*>/gi, '')
  + '\nmodule.exports = {STRINGS};';
fs.writeFileSync('/tmp/i18n_f5_eval.js', i18nCodeFull);
const STRINGS = require('/tmp/i18n_f5_eval.js').STRINGS;
const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
for (const l of LANGS) ok(Object.keys(STRINGS[l]).length === 937, 'i18n: STRINGS.' + l + ' has 937 keys (final runtime)', Object.keys(STRINGS[l]).length);
const enKeys = Object.keys(STRINGS.en).sort();
for (const l of LANGS) ok(JSON.stringify(Object.keys(STRINGS[l]).sort()) === JSON.stringify(enKeys), 'i18n: STRINGS.' + l + ' key set identical to EN');
for (const l of LANGS) {
  ok(typeof STRINGS[l].piPanelBody === 'string' && STRINGS[l].piPanelBody.length > 20, 'i18n: piPanelBody present in ' + l);
  ok(STRINGS[l].piPanelBody.toLowerCase().indexOf('sandbox') === -1 && STRINGS[l].piPanelBody.indexOf('no server calls') === -1,
    'i18n: piPanelBody ' + l + ' has no sandbox wording', STRINGS[l].piPanelBody.slice(0, 60));
  ok(typeof STRINGS[l].fPrice === 'string' && (STRINGS[l].fPrice.indexOf('200') >= 0 || STRINGS[l].fPrice.indexOf('২০০') >= 0), 'i18n: fPrice ' + l + ' states the 200 cap (ASCII or Bengali digits)', STRINGS[l].fPrice);
}
// Raw base-region checks: between `var STRINGS = {` and `var _tWarned={};`
// there must be no piPanelBody left and only en+ar fPrice entries.
const baseStart = html.indexOf('var STRINGS = {');
const baseEnd = html.indexOf('var _tWarned={};');
const baseRegion = html.slice(baseStart, baseEnd);
ok((baseRegion.match(/piPanelBody:/g) || []).length === 0, 'i18n: no piPanelBody left in base dicts', (baseRegion.match(/piPanelBody:/g) || []).length);
ok((baseRegion.match(/fPrice:/g) || []).length === 2, 'i18n: only en+ar fPrice left in base dicts', (baseRegion.match(/fPrice:/g) || []).length);
ok(baseRegion.indexOf('النسخة الثابتة العامة دي') === -1, 'i18n: stale Arabic piPanelBody text gone from base dicts');
ok(baseRegion.indexOf('no minimum or maximum') === -1 && baseRegion.indexOf('sin mínimo ni máximo') === -1 && baseRegion.indexOf('无最低或最高限制') === -1,
  'i18n: stale "no minimum or maximum" fPrice gone from base dicts');

// ---------- 7. Syntax: all API files + all inline script blocks ----------
for (const f of ['_lib.js', 'approve.js', 'complete.js', 'incomplete.js', 'mine.js', 'release.js', 'sign.js']) {
  try { execSync('node --check ' + SITE + '/api/payments/' + f, { stdio: 'pipe' }); ok(true, 'syntax: ' + f + ' node --check clean'); }
  catch (e) { ok(false, 'syntax: ' + f + ' node --check clean', String((e.stdout || '') + (e.stderr || ''))); }
}
const blocks = [];
const reScript = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;
let sm;
while ((sm = reScript.exec(html)) !== null) blocks.push(sm[1]);
ok(blocks.length === 8, 'syntax: 8 inline script blocks found', blocks.length);
blocks.forEach((code, i) => {
  fs.writeFileSync('/tmp/f5_block_' + i + '.js', code);
  try { execSync('node --check /tmp/f5_block_' + i + '.js', { stdio: 'pipe' }); ok(true, 'syntax: inline block ' + i + ' clean'); }
  catch (e) { ok(false, 'syntax: inline block ' + i + ' clean', String((e.stdout || '') + (e.stderr || ''))); }
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
})();
