// Jiro — PR #64 F4: server-side verification storage verification.
// (v6 audit finding F4, owner decision (a) 2026-12-04: encrypted
// server storage in the dispute-evidence Blob pattern + admin review
// path + policy update + explicit consent — verification becomes real
// cross-device.)
//
// What PR #64 builds:
//   Server (api/payments/admin.js — still 12 Vercel functions, no new
//     file): four new actions.
//     - verification-upload-token {kind, contentType} — the submitter
//       themself, own uid only (uid from the Pi token). Short-lived
//       Blob client-upload token (30 min) constrained to one pathname
//       in verifications/<uid>/, one content type, per-kind byte cap.
//       Missing BLOB_READ_WRITE_TOKEN is 500 blob_not_configured.
//       Kinds: id-photo | selfie | video (photo: jpeg/png, video:
//       webm/mp4 — PNG is accepted deliberately: a small phone photo
//       passes downscalePhotoFile through as-is and may stay PNG).
//     - verification-submit {idName, idNumberLast4, idPhotoRef,
//       selfieRef, videoRef?, consent} — consent must be true or the
//       submit is 409 verification_consent_required (PR #56 shape).
//       Refs must be Blob URLs in the caller's OWN verifications/<uid>/
//       folder (else 400 bad_verification_ref); one pending request
//       per user (409 verification_pending). Writes the pending
//       verifications row (id_name, last4, refs, consent_at) in one
//       transaction. No DB is 500 server_not_configured — fail-closed,
//       never a silent local queue.
//     - verification-queue — admin only. Pending first, then decided
//       history (cap 50), WITH the document refs: the admin can SEE
//       the evidence from another device before deciding.
//     - verification-status — the caller themself: their latest row
//       (status + own refs), or null. Never another user's row.
//   DB: migration 015 adds id_name, video_ref, consent_at to
//     verifications (id_photo_ref / selfie_ref already existed, never
//     populated) + comments; folded into plan-b/schema.sql (PR #61
//     fold pattern — the two-fresh-DB pg_dump check is in the report).
//     dbSetVerification now CLOSES the pending row on decision (UPDATE)
//     instead of leaving it pending forever; without a pending row it
//     INSERTs as before. Approve/reject stay logged in admin_audit
//     (verification_approve / verification_reject, PR #61 F2).
//   Client: the verify form gains an optional verification video
//     (shrunk like a dispute video: no duration limit, 3 MB cap) and
//     an explicit-consent checkbox. Submit downscales the photos,
//     uploads every file to Blob FIRST, then submits only the Blob
//     URLs. The local verifyQueue entry is metadata-only — NO photo /
//     video data URLs are stored on the device any more. Any upload or
//     submit failure leaves NOTHING queued locally (a local-only
//     request is exactly the F4 bug). The admin verify tab reads the
//     SERVER queue (local queue is only the fallback while the server
//     is unreachable); the profile refreshes the seller's own status
//     from the server (throttled, silent on failure).
//   Policy: the "stored only on your own device" claim is gone —
//     in-app LEGAL en+ar §1/§5 and standalone privacy-policy.html §4
//     now say private server storage + authorised-reviewers-only +
//     kept until decision + 30 days, then deleted (§6 retention
//     already said that — kept consistent).
//   i18n: 5 new keys (xVerifyConsent, xVerifyVideo, xVerifyUploading,
//     xVerifyVideoTooBig, xVerifyConsentRequired) — en+ar authored,
//     other 8 machine-translated (flagged for owner review); total
//     keys 930/language (925 + 5).
//
// Run from this scratch root:
//   TEST_DATABASE_URL="postgres://jirotest:$(cat ~/.pgtest-pw)@localhost:5432/jiro_test_uploads"
//     TEST_ALLOW_NON_NEON=1 node test_pr64_f4_verification.js
// Section A (source) runs without a DB. Section B (API) applies
// migration 015 itself (idempotent) and deletes only its own pr64
// rows afterwards (admin_audit cleanup uses the drop-trigger dance,
// migration 014). Section C (client) needs only the files + jsdom.
// Fixed test UUIDs (b64f...); nothing here is a real user.
'use strict';
const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, 'jiro-site');
const PLANB = path.join(__dirname, 'plan-b');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');
const adminJs = fs.readFileSync(path.join(SITE, 'api', 'payments', 'admin.js'), 'utf-8');
const libJs = fs.readFileSync(path.join(SITE, 'api', 'payments', '_lib.js'), 'utf-8');
const schemaSql = fs.readFileSync(path.join(PLANB, 'schema.sql'), 'utf-8');
const migration015 = fs.readFileSync(path.join(PLANB, 'migrations', '015-verification-server-storage.sql'), 'utf-8');
const privacyHtml = fs.readFileSync(path.join(SITE, 'privacy-policy.html'), 'utf-8');

let passed = 0, failed = 0, skipped = 0;
const failures = [];
function ok(cond, label, extra) {
  if (cond) { passed++; console.log('PASS  ' + label); }
  else { failed++; failures.push(label); console.log('FAIL  ' + label + (extra !== undefined ? '  [' + JSON.stringify(extra) + ']' : '')); }
}
async function test(name, fn) {
  try { await fn(); ok(true, name); }
  catch (e) { ok(false, name, String((e && e.message) || e)); }
}
function eq(actual, expected, label) {
  if (actual !== expected) throw new Error(label + ' — expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
}
function assert(cond, label) { if (!cond) throw new Error(label); }

// ---------------------------------------------------------------------------
// Section A — source (no DB)
// ---------------------------------------------------------------------------
async function runSourceSection() {
  await test('(a1) admin.js has the four F4 actions + the Blob token import', async () => {
    for (const a of ['verification-upload-token', 'verification-submit', 'verification-queue', 'verification-status']) {
      assert(adminJs.indexOf("'" + a + "'") >= 0, 'admin.js mentions ' + a);
    }
    assert(adminJs.indexOf("require('@vercel/blob/client')") >= 0, 'admin.js imports generateClientTokenFromReadWriteToken');
    assert(adminJs.indexOf('isVerificationBlobUrl') >= 0, 'admin.js has the own-folder Blob URL guard');
    assert(adminJs.indexOf('verifications/') >= 0, 'admin.js scopes uploads to verifications/<uid>/');
  });
  await test('(a2) consent gate is 409 verification_consent_required (PR #56 shape)', async () => {
    assert(adminJs.indexOf('verification_consent_required') >= 0, 'admin.js has the consent error code');
    assert(adminJs.indexOf('body.consent !== true') >= 0, 'submit checks consent === true');
    assert(html.indexOf('xVerifyConsentRequired') >= 0, 'client has the consent-required string');
    assert(html.indexOf('id="vf-consent"') >= 0 || html.indexOf('id=\\"vf-consent\\"') >= 0, 'verify form has the consent checkbox');
  });
  await test('(a3) submit validates refs to the caller own folder + one pending', async () => {
    assert(adminJs.indexOf('bad_verification_ref') >= 0, 'bad ref code exists');
    assert(adminJs.indexOf('verification_pending') >= 0, 'one-pending code exists');
    assert(adminJs.indexOf('isVerificationBlobUrl(idPhotoRef, me.uid)') >= 0, 'id photo ref checked against caller uid');
    assert(adminJs.indexOf('isVerificationBlobUrl(selfieRef, me.uid)') >= 0, 'selfie ref checked against caller uid');
    assert(adminJs.indexOf('national_id_last4') >= 0 && adminJs.indexOf('consent_at') >= 0, 'submit writes last4 + consent_at');
  });
  await test('(a4) queue is admin-only and returns refs; status is own-row only', async () => {
    assert(adminJs.indexOf("action === 'verification-queue'") >= 0, 'queue action exists');
    assert(adminJs.indexOf('id_photo_ref') >= 0 && adminJs.indexOf('selfie_ref') >= 0, 'queue selects the document refs');
    assert(adminJs.indexOf('WHERE user_uid = $1 ORDER BY submitted_at DESC LIMIT 1') >= 0, 'status query is keyed by the caller uid');
    assert(adminJs.indexOf('VERIF_USER_ACTIONS') >= 0, 'user actions bypass the blanket admin gate');
    assert(adminJs.indexOf("VERIF_USER_ACTIONS.indexOf(action) < 0 && !isOwner && !isStaff") >= 0, 'every other action stays admin-only');
  });
  await test('(a5) dbSetVerification closes the pending row on decision', async () => {
    assert(libJs.indexOf("status = 'pending' ORDER BY submitted_at DESC LIMIT 1") >= 0, 'dbSetVerification looks up the pending row');
    assert(libJs.indexOf('UPDATE verifications SET status = $2, decided_by_uid = $3, decided_at = now()') >= 0, 'dbSetVerification UPDATEs the pending row');
    assert(libJs.indexOf('INSERT INTO verifications (user_uid, status, decided_by_uid, decided_at)') >= 0, 'dbSetVerification still INSERTs when no pending row exists');
  });
  await test('(a6) client uploads to Blob first and stores NO documents locally', async () => {
    assert(html.indexOf('function blobUploadVerificationEvidence(kind, dataUrl)') >= 0, 'client has the verification Blob uploader');
    assert(html.indexOf('action:"verification-upload-token"') >= 0, 'uploader requests the verification token');
    assert(html.indexOf('action:"verification-submit"') >= 0, 'submit posts the refs to verification-submit');
    assert(html.indexOf('consent:true') >= 0, 'submit sends consent:true');
    // The local queue entry must be metadata-only: find the F4 unshift and prove it carries no data-URL fields.
    const unshiftAt = html.indexOf('verifyQueue.unshift({id:nextVerifyId++');
    assert(unshiftAt >= 0, 'verifyQueue.unshift exists');
    const unshiftSnippet = html.slice(unshiftAt, unshiftAt + 400);
    assert(unshiftSnippet.indexOf('idPhoto:idData') === -1 && unshiftSnippet.indexOf('selfie:seData') === -1, 'queue entry carries no photo data URLs, got: ' + unshiftSnippet);
    assert(unshiftSnippet.indexOf('server:true') >= 0, 'queue entry is flagged server-backed');
    assert(html.indexOf('id="vf-video"') >= 0 || html.indexOf('id=\\"vf-video\\"') >= 0, 'verify form has the optional video input');
    assert(html.indexOf('xVerifyVideoTooBig') >= 0, 'video-too-big string exists');
  });
  await test('(a7) admin tab reads the server queue; profile refreshes own status', async () => {
    assert(html.indexOf('function fetchVerificationQueue()') >= 0, 'fetchVerificationQueue exists');
    assert(html.indexOf('function fetchMyVerificationStatus(m)') >= 0, 'fetchMyVerificationStatus exists');
    assert(html.indexOf('verifyQueueServerLoaded ? verifyQueueServer : verifyQueue') >= 0, 'admin tab prefers the server queue, local is fallback');
    assert(html.indexOf('data-vfy-refresh') >= 0, 'admin verify tab has a refresh button');
    assert(html.indexOf('fetchMyVerificationStatus(m);') >= 0, 'profile refreshes own status from the server');
    assert(html.indexOf('(v.video ? "<video controls') >= 0, 'admin row shows the verification video');
  });
  await test('(a8) privacy policy no longer claims device-only storage', async () => {
    assert(html.indexOf('stored only on your own device') === -1, 'in-app policy has no device-only claim left');
    assert(privacyHtml.indexOf('stored only on your own device') === -1, 'standalone policy has no device-only claim left');
    assert(privacyHtml.indexOf("uploaded to Jiro's private server storage when you submit them") >= 0, 'standalone §4 states server storage + admin-only review');
    assert(privacyHtml.indexOf("kept on Jiro's private server storage only until the verification decision, plus 30 days for appeals") >= 0, 'standalone §6 retention is consistent');
    assert(privacyHtml.indexOf('Last updated: 5 December 2026') >= 0, 'standalone policy date bumped');
    assert(html.indexOf("uploaded to Jiro's private server storage when you submit them") >= 0, 'in-app §1 states server storage');
    assert(html.indexOf('They are kept only until the verification decision, plus 30 days for appeals, then deleted.') >= 0, 'in-app §5 states the retention');
    assert(html.indexOf('بتترفع للتخزين الخاص على خادم جيرو لما تبعتها') >= 0, 'in-app §1 Arabic states server storage');
    assert(html.indexOf('وبتتحفظ لحد قرار التوثيق بس، + 30 يوم للاعتراض، وبعدين بتتحذف.') >= 0, 'in-app §5 Arabic states the retention');
  });
  await test('(a9) migration 015 + schema fold: the three columns exist in both', async () => {
    for (const col of ['id_name', 'video_ref', 'consent_at']) {
      assert(migration015.indexOf('ADD COLUMN IF NOT EXISTS ' + col) >= 0, 'migration 015 adds ' + col);
      assert(schemaSql.indexOf(col) >= 0, 'schema.sql carries ' + col);
    }
    assert(migration015.indexOf('COMMENT ON COLUMN verifications.id_photo_ref') >= 0, 'migration 015 documents the ref columns');
    assert(schemaSql.indexOf('COMMENT ON COLUMN verifications.id_photo_ref') >= 0, 'schema.sql fold carries the comments');
    assert(schemaSql.indexOf('PR #64 (F4, migration 015, folded)') >= 0, 'fold is marked');
  });
  await test('(a10) still 12 Vercel functions: no new api file, no disputes/extensions resurrection', async () => {
    const apiFiles = [];
    (function walk(dir) {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, f.name);
        if (f.isDirectory()) walk(p);
        else if (f.name.endsWith('.js')) apiFiles.push(p);
      }
    })(path.join(SITE, 'api'));
    eq(apiFiles.length, 16, 'api/ still has 16 js files, got ' + apiFiles.length);
    assert(!fs.existsSync(path.join(SITE, 'api', 'disputes.js')), 'api/disputes.js does not exist');
    assert(!fs.existsSync(path.join(SITE, 'api', 'extensions.js')), 'api/extensions.js does not exist');
    // validation-key.txt IS intended in both branches (Pi app
    // validation; content differs per branch, 128 bytes each).
    const vk = path.join(SITE, 'validation-key.txt');
    assert(fs.existsSync(vk) && fs.statSync(vk).size === 128, 'validation-key.txt present (128 B, branch-specific Pi validation key)');
  });
  await test('(a11) the 5 new i18n keys exist in en+ar and the 8 machine translations', async () => {
    for (const k of ['xVerifyConsent', 'xVerifyVideo', 'xVerifyUploading', 'xVerifyVideoTooBig', 'xVerifyConsentRequired']) {
      assert(html.indexOf(k + ':') >= 0 || html.indexOf(k + ':"') >= 0, 'en/ar literal has ' + k);
      for (const lang of ['zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur']) {
        assert(html.indexOf('STRINGS.' + lang + '.' + k + '=') >= 0, 'machine translation exists for ' + lang + '.' + k);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Section B — API (real handler + real Postgres, Blob stubbed at the SDK
// boundary — generateClientTokenFromReadWriteToken is pure local HMAC
// signing, so a fake BLOB_READ_WRITE_TOKEN signs a real token; no
// network is ever touched)
// ---------------------------------------------------------------------------
const ADMIN64 = 'b64f0001-0000-4000-8000-000000000001';
const SELLER64 = 'b64f0002-0000-4000-8000-000000000002';
const OTHER64 = 'b64f0003-0000-4000-8000-000000000003';
const SELLER2_64 = 'b64f0004-0000-4000-8000-000000000004';
const TOKENS64 = {
  'token-admin': { uid: ADMIN64, username: 'admin-pr64' },
  'token-seller': { uid: SELLER64, username: 'seller-pr64' },
  'token-seller2': { uid: SELLER2_64, username: 'seller2-pr64' },
  'token-other': { uid: OTHER64, username: 'other-pr64' },
};
const STORE64 = 'teststore64';
const BLOB_HOST64 = STORE64 + '.public.blob.vercel-storage.com';
const blobUrl64 = (uid, kind, ext) => 'https://' + BLOB_HOST64 + '/verifications/' + uid + '/' + kind + '-x9f2.' + ext;

async function runApiSection() {
  const TEST_URL = process.env.TEST_DATABASE_URL;
  if (!TEST_URL) { console.log('SKIP  API section: TEST_DATABASE_URL is not set (see header).'); skipped++; return; }
  if (TEST_URL.indexOf('neon.tech') === -1 && !process.env.TEST_ALLOW_NON_NEON) {
    console.log('SKIP  API section: TEST_DATABASE_URL is not a Neon URL and TEST_ALLOW_NON_NEON is not set.'); skipped++; return;
  }
  let pg;
  try { pg = require('pg'); }
  catch (e) {
    try { pg = require(__dirname + '/harness-deps/node_modules/pg'); }
    catch (e2) { console.log('SKIP  API section: pg module not found.'); skipped++; return; }
  }
  const { Pool } = pg;
  const pool = new Pool({ connectionString: TEST_URL });
  process.env.DATABASE_URL = TEST_URL;
  process.env.PI_API_KEY = process.env.PI_API_KEY || 'test-pi-key-64';
  process.env.APP_WALLET_SEED = process.env.APP_WALLET_SEED || ('S' + 'A'.repeat(55));
  process.env.ADMIN_PI_UIDS = ADMIN64;
  process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_' + STORE64 + '_FAKE64FAKE64FAKE64FAKE64';

  const realDb = require(SITE + '/api/payments/_db.js');
  const fakeDb = {
    query: async (text, params) => (await pool.query(text, params || [])).rows,
    queryOne: async (text, params) => {
      const r = await pool.query(text, params || []);
      return r.rows.length ? r.rows[0] : null;
    },
    withTx: async (fn) => {
      const client = await pool.connect();
      const tx = {
        query: async (text, params) => (await client.query(text, params || [])).rows,
        queryOne: async (text, params) => {
          const r = await client.query(text, params || []);
          return r.rows.length ? r.rows[0] : null;
        },
      };
      try { await client.query('BEGIN'); const out = await fn(tx); await client.query('COMMIT'); return out; }
      catch (e) { try { await client.query('ROLLBACK'); } catch (_) {} throw e; }
      finally { client.release(); }
    },
    transitionOrder: (dbArg, opts) => realDb.transitionOrder(dbArg, opts),
    transitionCode: realDb.transitionCode,
    canTransition: (dbArg, from, to) => realDb.canTransition(dbArg, from, to),
    network: () => realDb.network(),
  };
  const dbPath = require.resolve(SITE + '/api/payments/_db.js');
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
  const lib = require(SITE + '/api/payments/_lib.js');
  lib.piGetMe = async (token) => TOKENS64[token] || null;
  const admin = require(SITE + '/api/payments/admin.js');

  let reqSeq = 0;
  function fakeReq(o) {
    reqSeq++;
    return {
      method: o.method, query: o.query || {}, body: o.body || {},
      headers: Object.assign({ 'x-real-ip': '10.64.0.' + reqSeq }, o.token ? { authorization: 'Bearer ' + o.token } : {}, o.headers || {}),
    };
  }
  function fakeRes() {
    const res = {
      statusCode: 200, headers: {}, body: null,
      setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
      getHeader(k) { return this.headers[String(k).toLowerCase()]; },
      status(c) { this.statusCode = c; return this; },
      json(o) { this.body = o; return this; },
      end(d) { this.body = d; return this; },
    };
    return res;
  }
  async function call(handler, o) {
    const req = fakeReq(o), res = fakeRes();
    await handler(req, res);
    return res;
  }
  const adminCall = (token, body) => call(admin, { method: 'POST', token, body });
  const NOW = Date.now();

  async function cleanAll() {
    // admin_audit is append-only (014): drop the guard, delete this
    // suite's rows, re-apply it (idempotent).
    try {
      await pool.query('DROP TRIGGER IF EXISTS trg_admin_audit_append_only ON admin_audit');
      await pool.query('DELETE FROM admin_audit WHERE actor_uid = ANY($1)', [[ADMIN64, 'system']]);
      await pool.query(fs.readFileSync(path.join(PLANB, 'migrations', '014-admin-audit-append-only.sql'), 'utf-8'));
    } catch (_) { /* admin_audit not present yet; seed applies 007/014 */ }
    await pool.query('DELETE FROM verifications WHERE user_uid = ANY($1)', [[ADMIN64, SELLER64, OTHER64, SELLER2_64]]);
    await pool.query('DELETE FROM users WHERE pi_uid = ANY($1)', [[ADMIN64, SELLER64, OTHER64, SELLER2_64]]);
  }
  async function seed() {
    await cleanAll();
    await pool.query(fs.readFileSync(path.join(PLANB, 'migrations', '015-verification-server-storage.sql'), 'utf-8'));
    await pool.query('INSERT INTO users (pi_uid, pi_username, display_name, is_verified_seller, created_at) VALUES ($1,$2,$3,$4,now()), ($5,$6,$7,$8,now()), ($9,$10,$11,$12,now()), ($13,$14,$15,$16,now())',
      [ADMIN64, 'admin-pr64', 'Admin PR64', false, SELLER64, 'seller-pr64', 'Seller PR64', false, OTHER64, 'other-pr64', 'Other PR64', false, SELLER2_64, 'seller2-pr64', 'Seller2 PR64', false]);
  }
  function decodeToken(token) {
    const prefix = 'vercel_blob_client_' + STORE64 + '_';
    assert(token.indexOf(prefix) === 0, 'token carries this store id');
    const decoded = Buffer.from(token.slice(prefix.length), 'base64url').toString('utf-8');
    const dotAt = decoded.indexOf('.');
    assert(dotAt === 64, 'token carries a 64-char hex HMAC signature, got ' + dotAt);
    assert(/^[0-9a-f]{64}$/.test(decoded.slice(0, dotAt)), 'signature is 64 hex chars');
    return JSON.parse(Buffer.from(decoded.slice(dotAt + 1), 'base64url').toString('utf-8'));
  }

  try {
    await seed();

    await test('(b1) migration 015 applies cleanly: the three columns exist', async () => {
      const r = await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'verifications' AND column_name IN ('id_name', 'video_ref', 'consent_at') ORDER BY column_name");
      eq(r.rows.map((x) => x.column_name).join(','), 'consent_at,id_name,video_ref', 'all three 015 columns exist');
      const refs = await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'verifications' AND column_name IN ('id_photo_ref', 'selfie_ref')");
      eq(refs.rows.length, 2, 'id_photo_ref + selfie_ref exist (pre-existing, now populated)');
    });

    await test('(b2) token endpoint 200 for the submitter, constrained to their own folder', async () => {
      const r = await adminCall('token-seller', { action: 'verification-upload-token', kind: 'id-photo', contentType: 'image/jpeg' });
      eq(r.statusCode, 200, 'token 200');
      eq(r.body.ok, true, 'token ok');
      assert(typeof r.body.token === 'string' && r.body.token.indexOf('vercel_blob_client_') === 0, 'token prefix vercel_blob_client_');
      eq(r.body.pathname, 'verifications/' + SELLER64 + '/id-photo.jpg', 'pathname scoped to the caller folder');
      assert(r.body.uploadUrl.indexOf('https://vercel.com/api/blob/?pathname=') === 0, 'uploadUrl is the Blob control plane');
      eq(r.body.apiVersion, '13', 'apiVersion 13');
      const exp = Date.parse(r.body.expiresAt);
      assert(exp > NOW + 25 * 60 * 1000 && exp <= NOW + 31 * 60 * 1000, 'expiresAt is ~30 min out');
      const payload = decodeToken(r.body.token);
      eq(payload.pathname, 'verifications/' + SELLER64 + '/id-photo.jpg', 'payload pathname');
      eq(JSON.stringify(payload.allowedContentTypes), JSON.stringify(['image/jpeg', 'image/png']), 'payload allows jpeg + png for photos (small photos may stay PNG)');
      eq(payload.maximumSizeInBytes, 3200000, 'payload caps the photo at 3.2M bytes');
      assert(payload.validUntil > NOW + 25 * 60 * 1000 && payload.validUntil <= NOW + 31 * 60 * 1000, 'payload validUntil is ~30 min out');
    });

    await test('(b3) token endpoint: video kind + PNG photo allowed, bad kind/type refused', async () => {
      const v = await adminCall('token-seller', { action: 'verification-upload-token', kind: 'video', contentType: 'video/mp4' });
      eq(v.statusCode, 200, 'video token 200');
      eq(v.body.pathname, 'verifications/' + SELLER64 + '/video.mp4', 'video pathname');
      const payload = decodeToken(v.body.token);
      eq(payload.maximumSizeInBytes, 3145728, 'payload caps the video at 3 MB');
      const png = await adminCall('token-seller', { action: 'verification-upload-token', kind: 'selfie', contentType: 'image/png' });
      eq(png.statusCode, 200, 'PNG selfie token 200 (small photos may stay PNG)');
      eq(png.body.pathname, 'verifications/' + SELLER64 + '/selfie.png', 'PNG pathname keeps the png extension');
      const badKind = await adminCall('token-seller', { action: 'verification-upload-token', kind: 'audio', contentType: 'audio/mp3' });
      eq(badKind.statusCode, 400, 'bad kind 400');
      eq(badKind.body.error, 'bad_verification_kind', 'bad kind error');
      const badType = await adminCall('token-seller', { action: 'verification-upload-token', kind: 'video', contentType: 'video/avi' });
      eq(badType.statusCode, 400, 'bad content type 400');
      eq(badType.body.error, 'bad_content_type', 'bad type error');
      const noToken = await call(admin, { method: 'POST', body: { action: 'verification-upload-token', kind: 'id-photo', contentType: 'image/jpeg' } });
      eq(noToken.statusCode, 401, 'no access token 401');
      eq(noToken.body.error, 'missing_access_token', 'no token error');
    });

    await test('(b4) missing BLOB_READ_WRITE_TOKEN is 500 blob_not_configured', async () => {
      const saved = process.env.BLOB_READ_WRITE_TOKEN;
      delete process.env.BLOB_READ_WRITE_TOKEN;
      try {
        const r = await adminCall('token-seller', { action: 'verification-upload-token', kind: 'id-photo', contentType: 'image/jpeg' });
        eq(r.statusCode, 500, 'unconfigured 500');
        eq(r.body.error, 'blob_not_configured', 'error is blob_not_configured');
      } finally {
        process.env.BLOB_READ_WRITE_TOKEN = saved;
      }
      const again = await adminCall('token-seller', { action: 'verification-upload-token', kind: 'id-photo', contentType: 'image/jpeg' });
      eq(again.statusCode, 200, 'token works again after the env is restored');
    });

    const submitBody = (extra) => Object.assign({
      action: 'verification-submit', idName: 'Test Seller', idNumberLast4: '1234',
      idPhotoRef: blobUrl64(SELLER64, 'id-photo', 'jpg'), selfieRef: blobUrl64(SELLER64, 'selfie', 'jpg'),
      videoRef: blobUrl64(SELLER64, 'video', 'webm'), consent: true,
    }, extra || {});

    await test('(b5) submit without consent is 409 verification_consent_required', async () => {
      const r = await adminCall('token-seller', submitBody({ consent: false }));
      eq(r.statusCode, 409, 'no consent 409');
      eq(r.body.error, 'verification_consent_required', 'error is verification_consent_required');
      const missing = await adminCall('token-seller', submitBody({ consent: undefined }));
      eq(missing.statusCode, 409, 'consent omitted 409');
      const rows = await pool.query('SELECT id FROM verifications WHERE user_uid = $1', [SELLER64]);
      eq(rows.rows.length, 0, 'no row was written without consent');
    });

    await test('(b6) submit refuses foreign refs: external URL, another user folder, bad last4', async () => {
      const ext = await adminCall('token-seller', submitBody({ idPhotoRef: 'https://example.com/id.jpg' }));
      eq(ext.statusCode, 400, 'external URL 400');
      eq(ext.body.error, 'bad_verification_ref', 'external URL error');
      const other = await adminCall('token-seller', submitBody({ selfieRef: blobUrl64(OTHER64, 'selfie', 'jpg') }));
      eq(other.statusCode, 400, 'another user folder 400');
      eq(other.body.error, 'bad_verification_ref', 'other-folder error');
      const badLast4 = await adminCall('token-seller', submitBody({ idNumberLast4: '123' }));
      eq(badLast4.statusCode, 400, 'bad last4 400');
      eq(badLast4.body.error, 'invalid_id_last4', 'bad last4 error');
      const badName = await adminCall('token-seller', submitBody({ idName: '' }));
      eq(badName.statusCode, 400, 'empty name 400');
      eq(badName.body.error, 'invalid_verification_name', 'empty name error');
      const rows = await pool.query('SELECT id FROM verifications WHERE user_uid = $1', [SELLER64]);
      eq(rows.rows.length, 0, 'no row was written by a refused submit');
    });

    await test('(b7) submit succeeds: pending row with refs + consent_at, video optional', async () => {
      const r = await adminCall('token-seller', submitBody());
      eq(r.statusCode, 200, 'submit 200');
      eq(r.body.status, 'pending', 'submit status is pending');
      assert(typeof r.body.verificationId === 'string' && r.body.verificationId.length === 36, 'submit returns the row id');
      const row = await pool.query('SELECT * FROM verifications WHERE user_uid = $1', [SELLER64]);
      eq(row.rows.length, 1, 'one pending row');
      eq(row.rows[0].status, 'pending', 'row status pending');
      eq(row.rows[0].id_name, 'Test Seller', 'row keeps the ID name');
      eq(row.rows[0].national_id_last4, '1234', 'row keeps only the last 4 digits');
      eq(row.rows[0].id_photo_ref, blobUrl64(SELLER64, 'id-photo', 'jpg'), 'row keeps the ID photo Blob URL');
      eq(row.rows[0].selfie_ref, blobUrl64(SELLER64, 'selfie', 'jpg'), 'row keeps the selfie Blob URL');
      eq(row.rows[0].video_ref, blobUrl64(SELLER64, 'video', 'webm'), 'row keeps the video Blob URL');
      assert(row.rows[0].consent_at, 'row records consent_at');
      // A second submit while pending is refused — one pending per user.
      const again = await adminCall('token-seller', submitBody());
      eq(again.statusCode, 409, 'second submit 409');
      eq(again.body.error, 'verification_pending', 'second submit error is verification_pending');
    });

    await test('(b8) non-owner/non-admin cannot read verification material (403); owner reads only own row', async () => {
      const q = await adminCall('token-other', { action: 'verification-queue' });
      eq(q.statusCode, 403, 'queue as non-admin 403');
      eq(q.body.error, 'admin_only', 'queue error is admin_only');
      const stOther = await adminCall('token-other', { action: 'verification-status' });
      eq(stOther.statusCode, 200, 'status as another user 200');
      eq(stOther.body.verification, null, 'another user sees no row (null, not the seller row)');
      const stSeller = await adminCall('token-seller', { action: 'verification-status' });
      eq(stSeller.statusCode, 200, 'status as owner 200');
      eq(stSeller.body.verification.status, 'pending', 'owner sees their pending row');
      assert(stSeller.body.verification.idPhotoRef && stSeller.body.verification.idPhotoRef.indexOf('/api/orders?action=blob-media&token=') === 0, 'owner sees their own ID photo as a signed proxy URL (PR #74 H-03), got: ' + stSeller.body.verification.idPhotoRef);
      assert(stSeller.body.verification.idPhotoRef.indexOf(encodeURIComponent(blobUrl64(SELLER64, 'id-photo', 'jpg'))) >= 0, 'the proxy URL carries the owner\'s Blob URL');
      assert(JSON.stringify(stSeller.body).indexOf(OTHER64) === -1, 'owner response leaks no other uid');
    });

    await test('(b9) admin CAN read the queue with refs; approve closes the pending row + logs audit', async () => {
      const q = await adminCall('token-admin', { action: 'verification-queue' });
      eq(q.statusCode, 200, 'queue as admin 200');
      eq(q.body.verifications.length, 1, 'queue has the one pending request');
      const v = q.body.verifications[0];
      eq(v.uid, SELLER64, 'queue row is the seller');
      eq(v.idName, 'Test Seller', 'queue shows the ID name');
      eq(v.idNumberLast4, '1234', 'queue shows the last 4 digits');
      // PR #74 (H-03): the queue returns signed proxy URLs, never raw Blob URLs.
      for (const [field, kind, ext] of [['idPhotoRef', 'id-photo', 'jpg'], ['selfieRef', 'selfie', 'jpg'], ['videoRef', 'video', 'webm']]) {
        assert(v[field] && v[field].indexOf('/api/orders?action=blob-media&token=') === 0, 'admin CAN see the ' + kind + ' as a signed proxy URL, got: ' + v[field]);
        assert(v[field].indexOf(encodeURIComponent(blobUrl64(SELLER64, kind, ext))) >= 0, 'the proxy URL carries the ' + kind + ' Blob URL');
      }
      const ok = await adminCall('token-admin', { action: 'verify-seller', uid: SELLER64 });
      eq(ok.statusCode, 200, 'verify-seller 200');
      const rows = await pool.query('SELECT status, decided_by_uid, id_photo_ref FROM verifications WHERE user_uid = $1', [SELLER64]);
      eq(rows.rows.length, 1, 'still exactly one row (pending row closed, not duplicated)');
      eq(rows.rows[0].status, 'approved', 'pending row is now approved');
      eq(rows.rows[0].decided_by_uid, ADMIN64, 'decided_by_uid is the admin');
      eq(rows.rows[0].id_photo_ref, blobUrl64(SELLER64, 'id-photo', 'jpg'), 'refs survive the decision');
      const pend = await pool.query("SELECT id FROM verifications WHERE user_uid = $1 AND status = 'pending'", [SELLER64]);
      eq(pend.rows.length, 0, 'no pending row remains after approval');
      const flag = await pool.query('SELECT is_verified_seller FROM users WHERE pi_uid = $1', [SELLER64]);
      eq(flag.rows[0].is_verified_seller, true, 'users flag is set');
      const audit = await pool.query("SELECT id FROM admin_audit WHERE action = 'verification_approve' AND target_id = $1", [SELLER64]);
      eq(audit.rows.length, 1, 'one verification_approve audit row');
      const q2 = await adminCall('token-admin', { action: 'verification-queue' });
      eq(q2.body.verifications.filter((x) => x.status === 'pending').length, 0, 'queue has no pending rows after approval');
      eq(q2.body.verifications.filter((x) => x.status === 'approved').length, 1, 'queue keeps the decided row in history');
      const stSeller = await adminCall('token-seller', { action: 'verification-status' });
      eq(stSeller.body.verification.status, 'approved', 'owner status now reads approved');
    });

    await test('(b10) reject path: second seller submits, admin rejects, audit logged, no pending remains', async () => {
      const body = submitBody({ idName: 'Second Seller' });
      body.idPhotoRef = blobUrl64(SELLER2_64, 'id-photo', 'jpg');
      body.selfieRef = blobUrl64(SELLER2_64, 'selfie', 'jpg');
      delete body.videoRef; // video is optional — this submit has none
      const r = await adminCall('token-seller2', body);
      eq(r.statusCode, 200, 'second submit 200 without a video');
      const row = await pool.query('SELECT video_ref FROM verifications WHERE user_uid = $1', [SELLER2_64]);
      eq(row.rows[0].video_ref, null, 'video_ref is null when no video is attached');
      const no = await adminCall('token-admin', { action: 'unverify-seller', uid: SELLER2_64 });
      eq(no.statusCode, 200, 'unverify-seller 200');
      const rows = await pool.query('SELECT status FROM verifications WHERE user_uid = $1', [SELLER2_64]);
      eq(rows.rows.length, 1, 'one row for the second seller');
      eq(rows.rows[0].status, 'rejected', 'pending row is now rejected');
      const audit = await pool.query("SELECT id FROM admin_audit WHERE action = 'verification_reject' AND target_id = $1", [SELLER2_64]);
      eq(audit.rows.length, 1, 'one verification_reject audit row');
      const flag = await pool.query('SELECT is_verified_seller FROM users WHERE pi_uid = $1', [SELLER2_64]);
      eq(flag.rows[0].is_verified_seller, false, 'users flag stays false after rejection');
    });

    await test('(b11) verify-seller without a pending request still works (direct verify, old behaviour)', async () => {
      const ok = await adminCall('token-admin', { action: 'verify-seller', uid: OTHER64 });
      eq(ok.statusCode, 200, 'direct verify 200');
      const rows = await pool.query("SELECT status FROM verifications WHERE user_uid = $1 AND status = 'approved'", [OTHER64]);
      eq(rows.rows.length, 1, 'a decided row was inserted (no pending row existed)');
      const audit = await pool.query("SELECT id FROM admin_audit WHERE action = 'verification_approve' AND target_id = $1", [OTHER64]);
      eq(audit.rows.length, 1, 'direct verify is logged too');
    });
  } finally {
    try { await cleanAll(); } catch (_) {}
    try { await pool.end(); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// Section C — client (real index.html booted in jsdom, fetch mocked)
// ---------------------------------------------------------------------------
const STORE_C = 'teststore64';
const BLOB_HOST_C = STORE_C + '.public.blob.vercel-storage.com';
async function runClientSection() {
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; }
  catch (e) {
    try { JSDOM = require(path.join(__dirname, 'harness-deps', 'node_modules', 'jsdom')).JSDOM; }
    catch (e2) {
      try { JSDOM = require('/tmp/harness/node_modules/jsdom').JSDOM; }
      catch (e3) { console.log('SKIP  Client section: jsdom not found.'); skipped++; return; }
    }
  }
  const htmlC = fs.readFileSync(path.join(SITE, 'index.html'), 'utf-8');

  const fake = { calls: [], blobDown: false };
  function fakeFetch(url, opts) {
    const u = new URL(String(url), 'http://localhost');
    const method = (opts && opts.method) || 'GET';
    let body = null;
    try { body = opts && opts.body ? JSON.parse(opts.body) : null; } catch (_) { body = null; }
    fake.calls.push({ method, url: String(url), path: u.pathname + u.search, body, headers: (opts && opts.headers) || {} });
    const ok = (obj) => Promise.resolve({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj), blob: async () => new Blob([new Uint8Array(0)]) });
    const err = (status, code) => Promise.resolve({ ok: false, status, json: async () => ({ ok: false, error: code }), text: async () => JSON.stringify({ ok: false, error: code }) });
    if (String(url).indexOf('data:') === 0) {
      const b64 = String(url).split(',')[1] || '';
      return Promise.resolve({ ok: true, status: 200, blob: async () => new Blob([Buffer.from(b64, 'base64')]), json: async () => ({}), text: async () => '' });
    }
    if (u.pathname === '/api/payments/admin' && method === 'POST' && body && body.action === 'verification-upload-token') {
      if (fake.blobDown) return err(500, 'blob_not_configured');
      return ok({ ok: true, token: 'vercel_blob_client_' + STORE_C + '_FAKE', pathname: 'verifications/' + SELLER64 + '/' + body.kind + '.jpg', uploadUrl: 'https://vercel.com/api/blob/?pathname=' + encodeURIComponent('verifications/' + SELLER64 + '/' + body.kind + '.jpg'), apiVersion: '13', expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() });
    }
    if (u.hostname === 'vercel.com' && u.pathname === '/api/blob/' && method === 'PUT') {
      const pathname = u.searchParams.get('pathname') || '';
      return ok({ url: 'https://' + BLOB_HOST_C + '/' + pathname.replace(/\.jpg$/, '-x9f2.jpg'), downloadUrl: 'https://' + BLOB_HOST_C + '/' + pathname, pathname: pathname, contentType: 'image/jpeg' });
    }
    if (u.pathname === '/api/payments/admin' && method === 'POST' && body && body.action === 'verification-submit') {
      return ok({ ok: true, action: 'verification-submit', status: 'pending', verificationId: 'b64f0002-0000-4000-8000-000000000002', submittedAt: new Date().toISOString() });
    }
    if (u.pathname === '/api/orders' && method === 'GET') return ok({ ok: true, orders: [] });
    if (u.pathname === '/api/listings' && method === 'GET') return ok({ ok: true, listings: [] });
    return err(404, 'not_found');
  }

  const dom = new JSDOM(htmlC, {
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

  await test('(c1) blobUploadVerificationEvidence returns the Blob URL; the PUT carries the SDK headers', async () => {
    fake.calls.length = 0;
    const url = await window.blobUploadVerificationEvidence('id-photo', 'data:image/jpeg;base64,AAAA');
    assert(typeof url === 'string' && url.indexOf('https://' + BLOB_HOST_C + '/verifications/' + SELLER64 + '/') === 0, 'returned a Blob URL in the caller folder, got: ' + url);
    const put = fake.calls.filter((c) => c.method === 'PUT')[0];
    assert(put, 'a PUT was made');
    assert(put.url.indexOf('https://vercel.com/api/blob/?pathname=') === 0, 'PUT goes to the Blob control plane, got: ' + put.url);
    eq(put.headers['x-api-version'], '13', 'PUT x-api-version 13');
    eq(put.headers['Authorization'], 'Bearer vercel_blob_client_' + STORE_C + '_FAKE', 'PUT Bearer <redacted> token');
    eq(put.headers['x-access'], 'private', 'PUT x-access private (PR #74 H-03)');
    eq(put.headers['x-content-type'], 'image/jpeg', 'PUT x-content-type image/jpeg');
    eq(put.headers['x-add-random-suffix'], '1', 'PUT x-add-random-suffix 1');
    const tokenPost = fake.calls.filter((c) => c.method === 'POST' && c.body && c.body.action === 'verification-upload-token')[0];
    assert(tokenPost, 'a token request was made first');
    eq(tokenPost.url, '/api/payments/admin', 'token request goes to the admin endpoint (no new function)');
    eq(tokenPost.body.kind, 'id-photo', 'token request carries the kind');
    eq(tokenPost.body.contentType, 'image/jpeg', 'token request carries the content type');
  });

  await test('(c2) blob_not_configured rejects with that code — never a silent local queue', async () => {
    fake.blobDown = true;
    try {
      await window.blobUploadVerificationEvidence('selfie', 'data:image/jpeg;base64,AAAA');
      throw new Error('the upload should have rejected');
    } catch (e) {
      eq(e && e.data && e.data.error, 'blob_not_configured', 'rejection carries blob_not_configured, got: ' + JSON.stringify(e && e.data));
    } finally {
      fake.blobDown = false;
    }
    const puts = fake.calls.filter((c) => c.method === 'PUT');
    eq(puts.length, 1, 'only the successful (c1) PUT exists — the failed token step never PUT');
  });

  await test('(c3) a non-data-URL input rejects immediately', async () => {
    try {
      await window.blobUploadVerificationEvidence('id-photo', 'https://example.com/x.jpg');
      throw new Error('a non-data-URL should have rejected');
    } catch (e) {
      eq(e && e.message, 'BLOB_BAD_DATA', 'rejection is BLOB_BAD_DATA');
    }
  });

  await test('(c4) window.STRINGS is 937 keys/language with all 5 new F4 keys everywhere', async () => {
    const STRINGS = window.STRINGS;
    const LANGS = ['en', 'ar', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'ru', 'ur'];
    const counts = {};
    for (const lang of LANGS) {
      const keys = Object.keys(STRINGS[lang] || {});
      counts[lang] = keys.length;
      for (const k of ['xVerifyConsent', 'xVerifyVideo', 'xVerifyUploading', 'xVerifyVideoTooBig', 'xVerifyConsentRequired']) {
        if (!(k in STRINGS[lang])) throw new Error('missing key ' + k + ' in ' + lang);
      }
    }
    const uniq = [...new Set(Object.values(counts))];
    eq(uniq.length, 1, 'merged counts identical across languages');
    eq(uniq[0], 937, 'merged count is 937 (925 + 5 PR #64 verification keys + 7 later keys (2 PR #66 + 4 midpoint + 1 xNoReviews audit))');
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
(async () => {
  await runSourceSection();
  await runApiSection();
  await runClientSection();
  console.log('\nPR64 F4: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
  if (failures.length) console.log('FAILURES:\n- ' + failures.join('\n- '));
  process.exit(failed ? 1 : 0);
})();
