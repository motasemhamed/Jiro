// Jiro — server listings catalog (Plan B, Phase 2).
// POST /api/listings  {uuid, title, description, category, subcategory,
//   brand, condition, pricePi, defects, grade, hasVideo, hasDiagnostic,
//   country, city, sellerUid, photos[], videoUrl, diagnosticUrl}
//   + Authorization: Bearer <Pi accessToken>
//   Upserts the FULL listing by its client-minted uuid (listings.id PK).
//   The caller must be the listing's seller: body.sellerUid must equal
//   the /v2/me uid, AND an existing row owned by another uid is refused
//   (403 not_a_party) — a stranger cannot overwrite someone else's
//   listing by re-posting its uuid. display_price_pi is recomputed
//   server-side (pricePi * 1.02) so the client cannot smuggle a lower
//   display price past the signature check. Photos replace the listing's
//   listing_media rows wholesale (kind photo; video/diagnostic the same
//   way when sent). Demo listings are never posted (the frontend refuses
//   them; the server also refuses is_demo rows from ever being created
//   here — there is no is_demo input at all).
//   The price-sign flow is untouched: publish signs the price as today
//   (POST /api/payments/sign, which upserts the legacy stub), then the
//   frontend upserts the content here. Either order is safe — the stub
//   upsert only touches seller/price/display, and this upsert sets
//   legacy_stub = FALSE. A sold row stays sold (a re-sync never
//   resurrects it); any other row becomes active.
//
// GET  /api/listings  (public, no auth)
//   Active listings, real listings first then demo rows, latest first,
//   cap 300 (270 demo products + the real store). Each feed row carries
//   ONLY its first photo (one listing_media row) to keep the payload
//   sane, plus a server-computed priceSig (the HMAC the buy flow needs —
//   computed with the same lib.signListingPrice the sign endpoint uses,
//   so a server listing is purchasable with the buy flow unchanged).
//   Never returns legacy stubs. Demo rows ARE returned (PR #59) with
//   isDemo true — the client marks them «عرض تجريبي» and never sells them.
// GET  /api/listings?id=<uuid>
//   One listing with ALL its media (photos + video + diagnostic).
//
// PR #43 (option A — real server review, his tap 2026-12-02): listings
// carry a review state (review_status pending/approved/rejected,
// migration 006). A new publish is PENDING — the public feed and the
// single-listing read serve APPROVED rows only; the seller's own
// listings are readable via ?mine=1 (any review state). An admin
// approves/rejects via POST {action:'review-approve'|'review-reject'}
// and lists the queue via GET ?action=review-queue (admin-only).
// Grandfathering: migration 006 marks already-live rows approved, so
// nothing public disappears. Until 006 is applied the code behaves
// exactly as before (reviewEnabled() falls back); the review action
// itself refuses with 500 review_not_configured because there is
// nothing to approve against.
//
// Plan B: listings live in Postgres only. Without DATABASE_URL the
// endpoint answers 500 server_not_configured.
const lib = require('./payments/_lib.js');
const db = require('./payments/_db.js');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_STR = 200;
const MAX_TEXT = 5000;
/* WAVE 3 (cluster A, D3-01/D4-01): the cap is CHARS server-side but the
   client allows a 3 MB video — a 3 MiB video is a ~4.19M-char data URL,
   so the old 3,000,000-char cap 400'd every full-size listing video.
   4,200,000 is the same value dispute evidence already uses. */
const MAX_MEDIA_LEN = 4200000;
const MAX_PHOTOS = 10;

// PR #74 (M-01 + V8-A1, v8 audit): listing media may only be a data:
// URL (what the browser sends — photos/video captured on the phone)
// or a Vercel Blob URL (same host check as isBlobUrl in api/orders.js).
// An arbitrary http(s) URL used to be stored verbatim in listing_media
// and fetched server-side by the AI comparison (mediaPartAsync) with no
// allowlist — any registered seller could make the server fetch an
// internal address (cloud metadata, localhost) or an external server
// and have the bytes reflected to the admin through the AI analysis.
// A non-Blob, non-data: ref is refused with 400 bad_media.
function isListingMediaRef(ref) {
  if (typeof ref !== 'string' || !ref || ref.length > MAX_MEDIA_LEN) return false;
  if (ref.indexOf('data:') === 0) return true;
  return lib.isBlobHostUrl(ref);
}

/* PR #43 (option A — real server review): the review columns land via
   migration 006. Until it is applied the code behaves exactly as before
   (no review gate — listings are public on publish); once applied, new
   publishes are pending and the feed serves approved rows only. The
   check is cached per process (a deploy restarts the process, so a
   later migration is picked up by the next deploy). */
let reviewColsKnown = null; // null = unchecked, true/false = known
async function reviewEnabled() {
  if (reviewColsKnown !== null) return reviewColsKnown;
  try {
    const r = await db.queryOne(
      "SELECT 1 AS ok FROM information_schema.columns WHERE table_name = 'listings' AND column_name = 'review_status'");
    reviewColsKnown = !!(r && r.ok);
  } catch (_) { reviewColsKnown = false; }
  return reviewColsKnown;
}


/* Catalog transfer 2027-01-01: the classified 251-product catalog was
   applied to the Staging database only (27 Dec), so the old hackathon
   app still served the pre-cleanup demo rows (category *_main) and a
   subcategory filter such as Electronics showed "No listings match
   yet". Code sync alone never moved the goods. On the first feed
   after deploy, import the same 251 demo products into THIS
   database (upsert by id, embedded catalog251.json) and hide every
   other demo row (status='removed', never deleted, real listings
   untouched). Idempotent: once all 251 are active demo rows this is
   one count query per process, then a cached no-op. A failure never
   breaks the feed — the old catalog is served and the next feed
   retries. */
const CATALOG251 = require('./catalog251.json');
const CATALOG_SELLER_UID = 'ffa50fa0-0cff-4e81-8914-d1a2bb8dc6d8';
let catalog251Done = false;
async function ensureCatalog251() {
  if (catalog251Done) return;
  const ids = CATALOG251.map((i) => i.id);
  const row = await db.queryOne(
    "SELECT count(*)::int AS n FROM listings WHERE id = ANY($1::uuid[]) AND is_demo = TRUE AND status = 'active'",
    [ids]);
  if (row && Number(row.n) >= CATALOG251.length) { catalog251Done = true; return; }
  const reviewOn = await reviewEnabled();
  await lib.dbUpsertUser(CATALOG_SELLER_UID, 'motasemhamed');
  await db.withTx(async (tx) => {
    const cols = ['id','seller_uid','title','description','category','subcategory','brand','condition',
      'price_pi','display_price_pi','defects','grade','has_video','has_diagnostic','country','city',
      'status','is_demo','legacy_stub','network','photo_count'];
    if (reviewOn) cols.push('review_status');
    const vals = [];
    const params = [];
    CATALOG251.forEach((i, r) => {
      const price = lib.round2(Number(i.price));
      const rowVals = [i.id, CATALOG_SELLER_UID, i.title, i.description, i.category, null, i.brand,
        i.condition === 'new' ? 'new' : 'used', price, lib.round2(price * 1.02), i.defects, i.grade,
        false, false, 'Egypt', i.city, 'active', true, false, db.network(), 1];
      if (reviewOn) rowVals.push('approved');
      vals.push('(' + rowVals.map((_, c) => '$' + (r * cols.length + c + 1)).join(',') + ')');
      params.push.apply(params, rowVals);
    });
    const sets = cols.filter((c) => c !== 'id')
      .map((c) => c + ' = EXCLUDED.' + c).join(', ');
    await tx.query(
      'INSERT INTO listings (' + cols.join(',') + ') VALUES ' + vals.join(',') +
      ' ON CONFLICT (id) DO UPDATE SET ' + sets + ', updated_at = now()', params);
    await tx.query(
      "DELETE FROM listing_media WHERE kind = 'photo' AND listing_id = ANY($1::uuid[])", [ids]);
    await tx.query(
      'INSERT INTO listing_media (id, listing_id, kind, storage_ref, uploaded_by_uid) VALUES ' +
      CATALOG251.map((i, r) => '(gen_random_uuid(),$' + (r * 3 + 1) + ",'photo',$" + (r * 3 + 3) + ',$' + (r * 3 + 2) + ')').join(','),
      CATALOG251.flatMap((i) => [i.id, CATALOG_SELLER_UID, i.image]));
    await tx.query(
      "UPDATE listings SET status = 'removed', updated_at = now() " +
      "WHERE is_demo = TRUE AND status = 'active' AND NOT (id = ANY($1::uuid[]))", [ids]);
  });
  catalog251Done = true;
}

function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v.trim());
}
function cleanStr(v, max) {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  return s.length > max ? s.slice(0, max) : s;
}
function cleanOpt(v, max) {
  if (v === null || v === undefined) return null;
  const s = cleanStr(v, max);
  return s === '' ? null : s;
}

// A corrupt timestamp in one row must not kill the whole feed:
// new Date(bad).toISOString() throws RangeError, so degrade to null.
function safeIso(v) {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d.toISOString();
}


/* Catalog images fix 2026-12-27: demo catalog photos are external
   store CDN URLs, but the app CSP img-src is 'self' data: blob-storage
   only, so Pi Browser blocked every catalog photo (alt text shown).
   Serve external photos same-origin through this file (no new
   endpoint): feed rows rewrite an external photo ref to
   /api/listings?action=img&id=<uuid>&n=<photo index>, and the img
   action streams the bytes. The upstream URL comes ONLY from the
   listing_media row in the DB (never from the request), https only,
   image content-type only, size-capped. */
function isExternalPhotoRef(ref) {
  return typeof ref === 'string' && /^https:\/\//i.test(ref) && !lib.isBlobHostUrl(ref);
}
function proxiedPhotoRef(listingId, ref, n) {
  if (!isExternalPhotoRef(ref)) return ref || null;
  return '/api/listings?action=img&id=' + encodeURIComponent(String(listingId)) + '&n=' + (n || 0);
}
const imgBuckets = new Map();
function imgRateLimited(req) {
  const ip = String((req.headers && (req.headers['x-real-ip'] || req.headers['x-forwarded-for'])) || 'unknown').split(',').pop().trim();
  const now = Date.now();
  const b = imgBuckets.get(ip);
  if (!b || b.resetAt <= now) { imgBuckets.set(ip, { count: 1, resetAt: now + 60000 }); return false; }
  b.count += 1;
  return b.count > 600;
}
async function handleImageProxy(req, res, reqId) {
  const q = req.query || {};
  const id = typeof q.id === 'string' ? q.id.trim() : '';
  const n = Math.min(20, Math.max(0, parseInt(q.n, 10) || 0));
  if (!isUuid(id)) return lib.genericError(res, 400, 'bad_listing_id', reqId);
  if (imgRateLimited(req)) return lib.genericError(res, 429, 'rate_limited', reqId);
  const row = await db.queryOne(
    "SELECT m.storage_ref AS ref FROM listing_media m JOIN listings l ON l.id = m.listing_id " +
    "WHERE m.listing_id = $1 AND m.kind = 'photo' AND l.status = 'active' " +
    'ORDER BY m.created_at ASC LIMIT 1 OFFSET $2', [id, n]);
  const ref = row && row.ref;
  if (!isExternalPhotoRef(ref)) return lib.genericError(res, 404, 'image_not_found', reqId);
  let host = '';
  try { host = new URL(ref).hostname.toLowerCase(); } catch (_) {}
  if (!host || host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.endsWith('.local') || host.endsWith('.internal')) {
    return lib.genericError(res, 404, 'image_not_found', reqId);
  }
  const upstream = await fetch(ref, { redirect: 'follow', signal: AbortSignal.timeout(10000) });
  const type = String(upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!upstream.ok || type.indexOf('image/') !== 0) {
    return lib.genericError(res, 502, 'image_upstream_failed', reqId);
  }
  const buf = Buffer.from(await upstream.arrayBuffer());
  if (!buf.length || buf.length > 8 * 1024 * 1024) {
    return lib.genericError(res, 502, 'image_upstream_failed', reqId);
  }
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=31536000, immutable');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.status(200).send(buf);
}

function listingRowToFeed(row, photo, priceSig) {
  return {
    id: String(row.id),
    sellerUid: String(row.seller_uid),
    sellerName: row.seller_username || null,
    title: row.title,
    description: row.description || '',
    category: row.category || null,
    subcategory: row.subcategory || null,
    brand: row.brand || null,
    condition: row.condition,
    pricePi: Number(row.price_pi),
    displayPricePi: Number(row.display_price_pi),
    defects: row.defects || '',
    grade: row.grade || null,
    hasVideo: !!row.has_video,
    hasDiagnostic: !!row.has_diagnostic,
    country: row.country || null,
    city: row.city || null,
    photo: proxiedPhotoRef(row.id, photo, 0),
    photoCount: row.photo_count != null ? Number(row.photo_count) : 0,
    status: row.status,
    // PR #43: the review state travels with the row (null when the
    // migration has not been applied yet — the client maps it to 'live').
    reviewStatus: row.review_status || null,
    reviewReason: row.review_reason || null,
    // PR #59: the demo flag travels with the row — the client renders
    // the «عرض تجريبي» badge and disables buying from it.
    isDemo: !!row.is_demo,
    createdAt: safeIso(row.created_at),
    // WAVE 3 (cluster AB, D8-20): serve the boost so other phones see
    // it — the column exists (boosted_until) but was never written or
    // served. The client parses it to a timestamp (serverListingFromRow).
    boostedUntil: safeIso(row.boosted_until),
    priceSig: priceSig || null,
    priceSellerUid: String(row.seller_uid),
  };
}

let priceSignWarned = false;
function computePriceSig(row) {
  // PR #55 (M-5): signing needs PRICE_SIGN_SECRET only (resolved inside
  // signListingPrice), with no fallback. Audit fix 2026-12-25: a missing
  // secret (or any per-row signing failure) must NOT collapse the whole
  // catalog into an opaque 500 server_error — the old rethrow did exactly
  // that on jiro-pi-staging. The row is served with priceSig null, which
  // is honest: the client badges it «price not verified» and blocks
  // buying/cart checkout until a real signature exists, so no unsigned
  // price is ever presented as signed. The missing variable is named in
  // the server log (once per process) and flagged in the feed response
  // (priceSigningUnavailable) — name only, never a value.
  try {
    return lib.signListingPrice(process.env.PI_API_KEY, 'listing', String(row.id), Number(row.display_price_pi), String(row.seller_uid));
  } catch (err) {
    if (err && err.code === 'price_sign_secret_missing' && !priceSignWarned) {
      priceSignWarned = true;
      try { console.error('listings: PRICE_SIGN_SECRET is not set — serving catalog unsigned (priceSig null, buying blocked)'); } catch (e) {}
    }
    return null;
  }
}

/* PR #43: admin approve/reject of one listing (POST
   {action:'review-approve'|'review-reject', uuid, reason?}).
   Admin-only (ADMIN_PI_UIDS via isAdminUid, same check as
   the cap exemption and admin.js). Idempotent: approving an already
   approved listing (or rejecting an already rejected one) answers 200
   with the same state; the admin may also change their mind (approve
   a rejected listing, or reject an approved one). A reject records an
   optional short reason (<=300 chars, stored in review_reason);
   an approve clears it. Refuses 500 review_not_configured when
   migration 006 has not been applied yet — there is nothing to
   approve against, and silently flipping a local flag would be the
   old local-only bug. */
async function handleReviewAction(req, res, reqId, me, approve) {
  if (!lib.isAdminUser(me)) {
    return lib.genericError(res, 403, 'admin_only', reqId);
  }
  if (!(await reviewEnabled())) {
    return lib.genericError(res, 500, 'review_not_configured', reqId);
  }
  const body = req.body || {};
  const uuid = typeof body.uuid === 'string' ? body.uuid.trim() : '';
  if (!isUuid(uuid)) {
    return lib.genericError(res, 400, 'bad_listing_id', reqId);
  }
  const row = await db.queryOne(
    'SELECT id, status, review_status FROM listings WHERE id = $1', [uuid]);
  if (!row) {
    return lib.genericError(res, 404, 'listing_not_found', reqId);
  }
  const target = approve ? 'approved' : 'rejected';
  const reason = approve ? null : cleanOpt(body.reason, 300);
  // PR #61 (F2): the review flip and its audit row commit in ONE
  // transaction — a failed audit write rolls the review back instead
  // of completing with no record. Idempotent re-approvals/re-rejects
  // write no audit row (same as PR #45) and need no transaction.
  let updated;
  if (row.review_status !== target) {
    try {
      updated = await db.withTx(async (tx) => {
        const u = await tx.queryOne(
          'UPDATE listings SET review_status = $1, reviewed_by_uid = $2, reviewed_at = now(), review_reason = $3, updated_at = now() ' +
          'WHERE id = $4 RETURNING id, status, review_status',
          [target, String(me.uid), reason, uuid]);
        await lib.recordAdminAuditTx(tx, {
          actorUid: me.uid,
          action: approve ? 'listing_review_approve' : 'listing_review_reject',
          targetType: 'listing', targetId: uuid, decision: target,
          detail: { reason: reason },
        });
        return u;
      });
    } catch (err) {
      if (String((err && err.message) || '').indexOf('audit_write_failed') === 0) {
        return lib.genericError(res, 500, 'audit_write_failed', reqId);
      }
      throw err;
    }
  } else {
    updated = await db.queryOne(
      'UPDATE listings SET review_status = $1, reviewed_by_uid = $2, reviewed_at = now(), review_reason = $3, updated_at = now() ' +
      'WHERE id = $4 RETURNING id, status, review_status',
      [target, String(me.uid), reason, uuid]);
  }
  return res.status(200).json({
    ok: true,
    id: uuid,
    reviewStatus: updated.review_status,
    status: updated.status,
    requestId: reqId,
  });
}

async function handlePost(req, res, reqId) {
  let result;
  let uuid;
  let photos;
  try {
    const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!accessToken) {
      return lib.genericError(res, 401, 'missing_access_token', reqId);
    }
    const body = req.body || {};
    uuid = typeof body.uuid === 'string' ? body.uuid.trim() : '';
    if (!isUuid(uuid)) {
      return lib.genericError(res, 400, 'bad_listing_id', reqId);
    }
    const me = await lib.piGetMe(accessToken);
    if (!me) {
      return lib.genericError(res, 401, 'invalid_access_token', reqId);
    }
    // PR #43: admin review actions live in this file (no new endpoint —
    // Vercel is at the 12-function cap). They run before the publish
    // validation below: an approve/reject carries only {action, uuid,
    // reason?} and must never be judged as a publish body.
    if (body.action === 'review-approve' || body.action === 'review-reject') {
      return handleReviewAction(req, res, reqId, me, body.action === 'review-approve');
    }
    // Sync Center (PR #33): listing removal syncs too. The owner's outbox
    // replays a remove when the publish could not reach the server. Only the
    // listing's own seller may remove it; the feed only serves status='active',
    // so a removed listing disappears for every other phone. A remove carries
    // only {uuid, remove:true} — no title, price or media — so it must run
    // BEFORE the publish validation below, or every remove would 400.
    if (body.remove === true) {
      const row = await db.queryOne('SELECT seller_uid FROM listings WHERE id = $1', [uuid]);
      if (!row) {
        return lib.genericError(res, 404, 'listing_not_found', reqId);
      }
      if (String(row.seller_uid) !== String(me.uid)) {
        return lib.genericError(res, 403, 'not_a_party', reqId);
      }
      await db.query("UPDATE listings SET status = 'removed', updated_at = now() WHERE id = $1", [uuid]);
      return res.status(200).json({ ok: true, id: uuid, status: 'removed', requestId: reqId });
    }
    const title = cleanStr(body.title, MAX_STR);
    const pricePi = lib.round2(Number(body.pricePi));
    if (!title || !(pricePi > 0) || pricePi > 10000) {
      return lib.genericError(res, 400, 'bad_listing', reqId);
    }
    const condition = body.condition === 'new' ? 'new' : 'used';
    photos = Array.isArray(body.photos) ? body.photos : [];
    if (photos.length > MAX_PHOTOS) {
      return lib.genericError(res, 400, 'too_many_photos', reqId);
    }
    for (const p of photos) {
      if (typeof p !== 'string' || p.length > MAX_MEDIA_LEN || !isListingMediaRef(p)) {
        return lib.genericError(res, 400, 'bad_photo', reqId);
      }
    }
    const videoUrl = typeof body.videoUrl === 'string' && body.videoUrl ? body.videoUrl : null;
    const diagnosticUrl = typeof body.diagnosticUrl === 'string' && body.diagnosticUrl ? body.diagnosticUrl : null;
    if ((videoUrl && (videoUrl.length > MAX_MEDIA_LEN || !isListingMediaRef(videoUrl))) ||
        (diagnosticUrl && (diagnosticUrl.length > MAX_MEDIA_LEN || !isListingMediaRef(diagnosticUrl)))) {
      return lib.genericError(res, 400, 'bad_media', reqId);
    }
    // F11: a publish needs at least 1 photo AND 1 video (10-15s, enforced
    // in the browser at attach time). The DEFERRABLE listing_media gate at
    // COMMIT is the backstop; this explicit pre-check answers 409 early.
    if (photos.length < 1 || !videoUrl) {
      return lib.genericError(res, 409, 'missing_listing_media', reqId);
    }
    const sellerUid = typeof body.sellerUid === 'string' ? body.sellerUid.trim() : '';
    if (sellerUid !== String(me.uid)) {
      return lib.genericError(res, 403, 'not_a_party', reqId);
    }
    const displayPrice = lib.round2(pricePi * 1.02);
    const description = cleanStr(body.description, MAX_TEXT);
    const defects = cleanStr(body.defects, MAX_TEXT);
    const category = cleanStr(body.category, MAX_STR) || null;
    const subcategory = cleanOpt(body.subcategory, MAX_STR);
    const brand = cleanOpt(body.brand, MAX_STR);
    const grade = cleanOpt(body.grade, 20) || 'good';
    const country = cleanOpt(body.country, MAX_STR);
    const city = cleanOpt(body.city, MAX_STR);
    const hasVideo = body.hasVideo === true;
    const hasDiagnostic = body.hasDiagnostic === true;
    // WAVE 3 (D4-03): POST /api/listings enforces the publish rules — the
    // client gates are not the backstop. Same values as the client sell
    // form: description + defects non-empty, grade in the set, battery
    // 1..100 with a charge-cycle count for a used phone/computer, a
    // diagnostic for any phone/computer, and the 200 Pi unverified-seller
    // cap. battery/chargeCycles are validate-only (no columns exist — no
    // migration); description/defects keep the existing truncation.
    // A missing grade takes the client default ('good', the sell form's
    // fallback) instead of 400ing: the pre-existing API contract accepts
    // grade-less publishes, and the form never sends one — a supplied
    // grade outside the set is still rejected.
    const GRADES = ['excellent', 'veryGood', 'good', 'acceptable'];
    if (!description || !defects) {
      return lib.genericError(res, 400, 'bad_listing', reqId);
    }
    if (GRADES.indexOf(grade) < 0) {
      return lib.genericError(res, 400, 'bad_listing', reqId);
    }
    const isDeviceCat = category === 'phones' || category === 'computers';
    if (isDeviceCat && !diagnosticUrl && !hasDiagnostic) {
      return lib.genericError(res, 400, 'bad_listing', reqId);
    }
    if (isDeviceCat && condition === 'used') {
      const batt = Number(body.batteryHealth);
      const cycles = Number(body.chargeCycles);
      if (!(batt >= 1 && batt <= 100) || !Number.isFinite(cycles) || !(cycles > 0)) {
        return lib.genericError(res, 400, 'bad_listing', reqId);
      }
    }
    // The cap mirrors sign.js (422 cap_exceeded): pricePi here IS the
    // seller price, so total + pricePi > 200 is the same test. The admin
    // is exempt, like at sign time; the seller is me.uid (the 403 above
    // already proved sellerUid === me.uid).
    if (!lib.isAdminUser(me) && !(await lib.isVerifiedSeller(me.uid))) {
      const total = await lib.sellerTotalSales(me.uid);
      if (lib.round2(total + pricePi) > 200) {
        return lib.genericError(res, 422, 'cap_exceeded', reqId);
      }
    }
    // WAVE 3 (cluster AB, D8-20): a paid boost is a server write, verified
    // against the payment. The client sends boostedUntil (ms) + the boost
    // payment id after a confirmed boost piPay. The boost is only ever
    // EXTENDED on proof of a completed boost payment for this listing by
    // this seller — a body without proof (a re-sync from another device,
    // a stale local copy) leaves the stored value untouched, so ordinary
    // re-syncs never clear or forge a boost.
    let boostUntilMs = null;
    let boostVerified = false;
    if (body.boostedUntil != null) {
      const bu = Number(body.boostedUntil);
      if (Number.isFinite(bu) && bu > Date.now() && bu <= Date.now() + 7 * 24 * 3600 * 1000) {
        boostUntilMs = bu;
      }
    }
    if (boostUntilMs && typeof body.boostPaymentId === 'string' && body.boostPaymentId) {
      const prow = await db.queryOne(
        "SELECT 1 AS ok FROM payments WHERE pi_payment_id = $1 AND payer_uid = $2 AND status = 'completed' AND order_payload ->> 'boost' = 'true' AND order_payload ->> 'listingId' = $3",
        [body.boostPaymentId.trim(), String(me.uid), uuid]
      );
      boostVerified = !!(prow && prow.ok);
    }
    const boostedUntilIso = (boostVerified && boostUntilMs) ? new Date(boostUntilMs).toISOString() : null;
    // PR #43: the review state on publish. A NEW listing is pending
    // (hidden until an admin approves it). A re-publish of an already
    // APPROVED listing keeps it approved — routine re-syncs must never
    // hide a live listing; a re-publish of a pending/rejected listing
    // puts it back in the queue (pending) and clears the old reviewer.
    // When migration 006 is not applied yet the columns are omitted
    // entirely (old SQL, old behaviour).
    const reviewOn = await reviewEnabled();
    const reviewCols = reviewOn ? ', review_status, reviewed_by_uid, reviewed_at, review_reason' : '';
    const reviewVals = reviewOn ? ', $22, $23, $24, $25' : '';
    const reviewSet = reviewOn ?
      ", review_status = CASE WHEN listings.review_status = 'approved' THEN 'approved' ELSE 'pending' END" +
      ", reviewed_by_uid = CASE WHEN listings.review_status = 'approved' THEN listings.reviewed_by_uid ELSE NULL END" +
      ", reviewed_at = CASE WHEN listings.review_status = 'approved' THEN listings.reviewed_at ELSE NULL END" +
      ", review_reason = CASE WHEN listings.review_status = 'approved' THEN listings.review_reason ELSE NULL END" : '';
    const reviewReturning = reviewOn ? ', review_status' : '';
    const reviewParams = reviewOn ? ['pending', null, null, null] : [];
    result = await db.withTx(async (tx) => {
      await lib.dbUpsertUser(me.uid, me.username || null);
      const existing = await tx.queryOne(
        'SELECT seller_uid, status FROM listings WHERE id = $1',
        [uuid]);
      if (existing && String(existing.seller_uid) !== String(me.uid)) {
        return { error: [403, 'not_a_party'] };
      }
      const row = await tx.queryOne(
        'INSERT INTO listings (id, seller_uid, title, description, category, subcategory, brand, condition, price_pi, display_price_pi, defects, grade, has_video, has_diagnostic, country, city, status, is_demo, legacy_stub, network, photo_count, boosted_until' + reviewCols + ') ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, FALSE, FALSE, $18, $19, $20' + reviewVals + ') ' +
        'ON CONFLICT (id) DO UPDATE SET seller_uid = EXCLUDED.seller_uid, title = EXCLUDED.title, description = EXCLUDED.description, ' +
        'category = EXCLUDED.category, subcategory = EXCLUDED.subcategory, brand = EXCLUDED.brand, condition = EXCLUDED.condition, ' +
        'price_pi = EXCLUDED.price_pi, display_price_pi = EXCLUDED.display_price_pi, defects = EXCLUDED.defects, grade = EXCLUDED.grade, ' +
        'has_video = EXCLUDED.has_video, has_diagnostic = EXCLUDED.has_diagnostic, country = EXCLUDED.country, city = EXCLUDED.city, ' +
        'legacy_stub = FALSE, photo_count = EXCLUDED.photo_count, ' +
        "boosted_until = CASE WHEN $21::boolean THEN EXCLUDED.boosted_until ELSE listings.boosted_until END, " +
        "status = CASE WHEN listings.status = 'sold' THEN 'sold' ELSE 'active' END, updated_at = now() " + reviewSet +
        ' RETURNING id, status' + reviewReturning,
        [uuid, String(me.uid), title, description, category, subcategory, brand, condition, pricePi, displayPrice,
         defects, grade, hasVideo, hasDiagnostic, country, city, 'active', db.network(), photos.length, boostedUntilIso, boostVerified].concat(reviewParams));
      await tx.query('DELETE FROM listing_media WHERE listing_id = $1', [uuid]);
      for (const p of photos) {
        await tx.query(
          'INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1, $2, $3, $4)',
          [uuid, 'photo', p, String(me.uid)]);
      }
      if (videoUrl) {
        await tx.query(
          'INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1, $2, $3, $4)',
          [uuid, 'video', videoUrl, String(me.uid)]);
      }
      if (diagnosticUrl) {
        await tx.query(
          'INSERT INTO listing_media (listing_id, kind, storage_ref, uploaded_by_uid) VALUES ($1, $2, $3, $4)',
          [uuid, 'diagnostic', diagnosticUrl, String(me.uid)]);
      }
      return { row: row };
    });
  } catch (err) {
    // The DEFERRABLE listing_media gate fires at COMMIT: a publish whose
    // media rows do not include a photo + a video is a 409, not a 500.
    if (err && typeof err.message === 'string' && err.message.indexOf('missing_listing_media') >= 0) {
      return lib.genericError(res, 409, 'missing_listing_media', reqId);
    }
    try { console.error('listings error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    return lib.genericError(res, 500, 'server_error', reqId);
  }
  if (result.error) {
    return lib.genericError(res, result.error[0], result.error[1], reqId);
  }
  return res.status(200).json({
    ok: true,
    id: uuid,
    status: result.row.status,
    // PR #43: the review state after this publish (server vocabulary:
    // 'approved' when the migration is not applied yet — the row is
    // public then, so the client must not show it as pending).
    reviewStatus: result.row.review_status || 'approved',
    photoCount: photos.length,
    requestId: reqId,
  });
}

async function handleGetFeed(req, res, reqId) {
  // Catalog transfer 2027-01-01: import the 251 classified demo
  // products into this database once (see ensureCatalog251). A
  // failure serves the existing catalog and retries next feed.
  try { await ensureCatalog251(); }
  catch (err) { try { console.error('catalog251 import failed:', String((err && err.message) || err)); } catch (e) {} }
  // PR #43: the public feed serves APPROVED listings only (once the
  // migration is applied). Without it, the old query runs unchanged.
  const reviewOn = await reviewEnabled();
  const rows = await db.query(
    'SELECT l.*, u.pi_username AS seller_username, ' +
    '(SELECT m.storage_ref FROM listing_media m WHERE m.listing_id = l.id AND m.kind = $1 ORDER BY m.created_at ASC LIMIT 1) AS photo ' +
    'FROM listings l LEFT JOIN users u ON u.pi_uid = l.seller_uid ' +
    "WHERE l.status = 'active' AND l.legacy_stub = FALSE " +
    (reviewOn ? "AND l.review_status = 'approved' " : '') +
    // F11 sunset: a non-demo listing with no video that is older than 30
    // days leaves the public feed (the seller still sees it in their
    // dashboard with a prompt to add a video). Demo listings are exempt
    // (PR #59: the old clause did NOT exempt them — a video-less demo
    // row older than 30 days would have vanished).
    "AND NOT (NOT l.has_video AND NOT l.is_demo AND l.created_at < now() - interval '30 days') " +
    // PR #59: real listings first, demo rows after; 600 covers the 478
    // catalog products plus the real store (the old LIMIT 50 would have
    // cut most demo rows out of the feed entirely).
    'ORDER BY l.is_demo ASC, l.created_at DESC, l.title ASC LIMIT 600',
    ['photo']);
  const out = rows.map((r) => listingRowToFeed(r, r.photo, computePriceSig(r)));
  const body = { ok: true, listings: out, requestId: reqId };
  // Audit fix 2026-12-25: name the missing config (never a value) so an
  // unsigned catalog is diagnosable from the response, not a mystery 500.
  if (!process.env.PRICE_SIGN_SECRET) body.priceSigningUnavailable = true;
  return res.status(200).json(body);
}

/* PR #43: the seller's own listings (any review state) — so a seller
   learns promptly when the admin approves or rejects, instead of
   seeing "pending" forever: the public feed never carries a pending
   row, so without this the pull could never update the local review
   state. Auth required; a caller only ever sees their own rows. */
async function handleGetMine(req, res, reqId) {
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  const rows = await db.query(
    'SELECT l.*, u.pi_username AS seller_username, ' +
    '(SELECT m.storage_ref FROM listing_media m WHERE m.listing_id = l.id AND m.kind = $1 ORDER BY m.created_at ASC LIMIT 1) AS photo ' +
    'FROM listings l LEFT JOIN users u ON u.pi_uid = l.seller_uid ' +
    "WHERE l.seller_uid = $2 AND l.status = 'active' AND l.legacy_stub = FALSE " +
    // PR #59: the owner has 478+ rows — the old
    // LIMIT 50 would have hidden most of their own listings, and the
    // old is_demo filter hid every demo row from its own seller.
    'ORDER BY l.created_at DESC LIMIT 600',
    ['photo', String(me.uid)]);
  const out = rows.map((r) => listingRowToFeed(r, r.photo, computePriceSig(r)));
  const body = { ok: true, listings: out, requestId: reqId };
  // Audit fix 2026-12-25: name the missing config (never a value) so an
  // unsigned catalog is diagnosable from the response, not a mystery 500.
  if (!process.env.PRICE_SIGN_SECRET) body.priceSigningUnavailable = true;
  return res.status(200).json(body);
}

async function handleGetOne(req, res, reqId) {
  const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
  if (!isUuid(id)) {
    return lib.genericError(res, 400, 'bad_listing_id', reqId);
  }
  const row = await db.queryOne(
    'SELECT l.*, u.pi_username AS seller_username FROM listings l ' +
    'LEFT JOIN users u ON u.pi_uid = l.seller_uid WHERE l.id = $1',
    [id]);
  // PR #43: a pending/rejected listing has no public page (once the
  // migration is applied). The admin reads it through the review
  // queue detail instead; the seller sees it in their dashboard.
  const reviewOn = await reviewEnabled();
  if (!row || row.status !== 'active' || row.legacy_stub ||
      (reviewOn && row.review_status !== 'approved')) {
    return lib.genericError(res, 404, 'listing_not_found', reqId);
  }
  const media = await db.query(
    'SELECT kind, storage_ref FROM listing_media WHERE listing_id = $1 ORDER BY created_at ASC',
    [id]);
  const firstPhoto = (media.filter((m) => m.kind === 'photo')[0] || {}).storage_ref || null;
  const out = listingRowToFeed(row, firstPhoto, computePriceSig(row));
  let _pn = 0; out.media = media.map((m) => ({ kind: m.kind, ref: m.kind === 'photo' ? proxiedPhotoRef(row.id, m.storage_ref, _pn++) : m.storage_ref }));
  return res.status(200).json({ ok: true, listing: out, requestId: reqId });
}

/* PR #43: the admin review queue — GET ?action=review-queue
   (admin-only). ?reviewStatus=pending (default) | rejected | all
   lists active, non-stub listings in that review state (demo rows are
   always approved, so they never appear here), oldest first (review in order), cap 50, each with its first photo
   and a hasVideo flag — the video itself is NOT in the list payload
   (one video is up to ~4.2M chars; 50 of them would break the 4.5 MB
   response ceiling — the K5 lesson). ?action=review-queue&id=<uuid>
   returns ONE listing with ALL its media so the admin can watch the
   video before deciding. Without migration 006 the list answers empty
   with reviewEnabled:false (the client falls back to its local queue). */
async function handleReviewQueue(req, res, reqId) {
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
  }
  if (!lib.isAdminUser(me)) {
    return lib.genericError(res, 403, 'admin_only', reqId);
  }
  const q = req.query || {};
  if (typeof q.id === 'string' && q.id.trim()) {
    if (!isUuid(q.id.trim())) {
      return lib.genericError(res, 400, 'bad_listing_id', reqId);
    }
    if (!(await reviewEnabled())) {
      return lib.genericError(res, 500, 'review_not_configured', reqId);
    }
    const one = await db.queryOne(
      'SELECT l.*, u.pi_username AS seller_username FROM listings l ' +
      'LEFT JOIN users u ON u.pi_uid = l.seller_uid WHERE l.id = $1',
      [q.id.trim()]);
    if (!one || one.is_demo || one.legacy_stub) {
      return lib.genericError(res, 404, 'listing_not_found', reqId);
    }
    const media = await db.query(
      'SELECT kind, storage_ref FROM listing_media WHERE listing_id = $1 ORDER BY created_at ASC',
      [q.id.trim()]);
    const firstPhoto = (media.filter((m) => m.kind === 'photo')[0] || {}).storage_ref || null;
    const out = listingRowToFeed(one, firstPhoto, computePriceSig(one));
    let _pn = 0; out.media = media.map((m) => ({ kind: m.kind, ref: m.kind === 'photo' ? proxiedPhotoRef(one.id, m.storage_ref, _pn++) : m.storage_ref }));
    return res.status(200).json({ ok: true, listing: out, requestId: reqId });
  }
  if (!(await reviewEnabled())) {
    return res.status(200).json({ ok: true, listings: [], reviewEnabled: false, requestId: reqId });
  }
  const want = typeof q.reviewStatus === 'string' ? q.reviewStatus.trim() : 'pending';
  const statuses = want === 'all' ? ['pending', 'rejected'] : (want === 'rejected' ? ['rejected'] : ['pending']);
  const rows = await db.query(
    'SELECT l.*, u.pi_username AS seller_username, ' +
    '(SELECT m.storage_ref FROM listing_media m WHERE m.listing_id = l.id AND m.kind = $1 ORDER BY m.created_at ASC LIMIT 1) AS photo ' +
    'FROM listings l LEFT JOIN users u ON u.pi_uid = l.seller_uid ' +
    "WHERE l.status = 'active' AND l.legacy_stub = FALSE AND l.review_status = ANY($2) " +
    'ORDER BY l.created_at ASC LIMIT 50',
    ['photo', statuses]);
  const out = rows.map((r) => {
    const row = listingRowToFeed(r, r.photo, null);
    row.reviewedByUid = r.reviewed_by_uid || null;
    row.reviewedAt = safeIso(r.reviewed_at);
    return row;
  });
  return res.status(200).json({ ok: true, listings: out, reviewEnabled: true, requestId: reqId });
}

module.exports = async (req, res) => {
  if (lib.applyCors(req, res)) return;
  const reqId = lib.newRequestId();
  if (!lib.dbEnabled()) {
    return lib.genericError(res, 500, 'server_not_configured', reqId);
  }
  // Catalog image proxy: bypasses the 30/min listings bucket (one
  // page load asks for many photos; CDN caches them after first hit)
  // and carries its own 600/min/IP cap inside handleImageProxy.
  if (req.method === 'GET' && req.query && req.query.action === 'img') {
    try { return await handleImageProxy(req, res, reqId); }
    catch (err) { return lib.genericError(res, 502, 'image_upstream_failed', reqId); }
  }
  // F5: rate limiting (per endpoint + client IP; 429 + Retry-After).
  if (await lib.checkRateLimit(req, res, 'listings')) return;
  try {
    if (req.method === 'POST') {
      return await handlePost(req, res, reqId);
    }
    if (req.method === 'GET') {
      const q = req.query || {};
      // PR #43: the admin review queue (and the seller's own listings)
      // are query actions on this file — no new endpoint.
      if (q.action === 'review-queue') return await handleReviewQueue(req, res, reqId);
      if (q.mine === '1') return await handleGetMine(req, res, reqId);
      if (q.id) return await handleGetOne(req, res, reqId);
      return await handleGetFeed(req, res, reqId);
    }
    return lib.genericError(res, 405, 'method_not_allowed', reqId);
  } catch (err) {
    try { console.error('listings error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    return lib.genericError(res, 500, 'server_error', reqId);
  }
};
