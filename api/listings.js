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
//   Active listings, latest first, cap 50. Each feed row carries ONLY
//   its first photo (one listing_media row) to keep the payload sane,
//   plus a server-computed priceSig (the HMAC the buy flow needs —
//   computed with the same lib.signListingPrice the sign endpoint uses,
//   so a server listing is purchasable with the buy flow unchanged).
//   Never returns demo listings or legacy stubs.
// GET  /api/listings?id=<uuid>
//   One listing with ALL its media (photos + video + diagnostic).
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
    photo: photo || null,
    photoCount: row.photo_count != null ? Number(row.photo_count) : 0,
    status: row.status,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    // WAVE 3 (cluster AB, D8-20): serve the boost so other phones see
    // it — the column exists (boosted_until) but was never written or
    // served. The client parses it to a timestamp (serverListingFromRow).
    boostedUntil: row.boosted_until ? new Date(row.boosted_until).toISOString() : null,
    priceSig: priceSig || null,
    priceSellerUid: String(row.seller_uid),
  };
}

function computePriceSig(row) {
  const apiKey = process.env.PI_API_KEY;
  if (!apiKey) return null;
  try {
    return lib.signListingPrice(apiKey, 'listing', String(row.id), Number(row.display_price_pi), String(row.seller_uid));
  } catch (_) {
    return null;
  }
}

async function handlePost(req, res, reqId) {
  const accessToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    return lib.genericError(res, 401, 'missing_access_token', reqId);
  }
  const body = req.body || {};
  const uuid = typeof body.uuid === 'string' ? body.uuid.trim() : '';
  if (!isUuid(uuid)) {
    return lib.genericError(res, 400, 'bad_listing_id', reqId);
  }
  const me = await lib.piGetMe(accessToken);
  if (!me) {
    return lib.genericError(res, 401, 'invalid_access_token', reqId);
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
  const photos = Array.isArray(body.photos) ? body.photos : [];
  if (photos.length > MAX_PHOTOS) {
    return lib.genericError(res, 400, 'too_many_photos', reqId);
  }
  for (const p of photos) {
    if (typeof p !== 'string' || p.length > MAX_MEDIA_LEN) {
      return lib.genericError(res, 400, 'bad_photo', reqId);
    }
  }
  const videoUrl = typeof body.videoUrl === 'string' && body.videoUrl ? body.videoUrl : null;
  const diagnosticUrl = typeof body.diagnosticUrl === 'string' && body.diagnosticUrl ? body.diagnosticUrl : null;
  if ((videoUrl && videoUrl.length > MAX_MEDIA_LEN) || (diagnosticUrl && diagnosticUrl.length > MAX_MEDIA_LEN)) {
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
  if (!lib.isAdminUsername(me.username) && !(await lib.isVerifiedSeller(me.uid))) {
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
  let result;
  try {
    result = await db.withTx(async (tx) => {
      await lib.dbUpsertUser(me.uid, me.username || null);
      const existing = await tx.queryOne(
        'SELECT seller_uid, status FROM listings WHERE id = $1',
        [uuid]);
      if (existing && String(existing.seller_uid) !== String(me.uid)) {
        return { error: [403, 'not_a_party'] };
      }
      const row = await tx.queryOne(
        'INSERT INTO listings (id, seller_uid, title, description, category, subcategory, brand, condition, price_pi, display_price_pi, defects, grade, has_video, has_diagnostic, country, city, status, is_demo, legacy_stub, network, photo_count, boosted_until) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, FALSE, FALSE, $18, $19, $20) ' +
        'ON CONFLICT (id) DO UPDATE SET seller_uid = EXCLUDED.seller_uid, title = EXCLUDED.title, description = EXCLUDED.description, ' +
        'category = EXCLUDED.category, subcategory = EXCLUDED.subcategory, brand = EXCLUDED.brand, condition = EXCLUDED.condition, ' +
        'price_pi = EXCLUDED.price_pi, display_price_pi = EXCLUDED.display_price_pi, defects = EXCLUDED.defects, grade = EXCLUDED.grade, ' +
        'has_video = EXCLUDED.has_video, has_diagnostic = EXCLUDED.has_diagnostic, country = EXCLUDED.country, city = EXCLUDED.city, ' +
        'legacy_stub = FALSE, photo_count = EXCLUDED.photo_count, ' +
        "boosted_until = CASE WHEN $21::boolean THEN EXCLUDED.boosted_until ELSE listings.boosted_until END, " +
        "status = CASE WHEN listings.status = 'sold' THEN 'sold' ELSE 'active' END, updated_at = now() " +
        'RETURNING id, status',
        [uuid, String(me.uid), title, description, category, subcategory, brand, condition, pricePi, displayPrice,
         defects, grade, hasVideo, hasDiagnostic, country, city, 'active', db.network(), photos.length, boostedUntilIso, boostVerified]);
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
    photoCount: photos.length,
    requestId: reqId,
  });
}

async function handleGetFeed(req, res, reqId) {
  const rows = await db.query(
    'SELECT l.*, u.pi_username AS seller_username, ' +
    '(SELECT m.storage_ref FROM listing_media m WHERE m.listing_id = l.id AND m.kind = $1 ORDER BY m.created_at ASC LIMIT 1) AS photo ' +
    'FROM listings l LEFT JOIN users u ON u.pi_uid = l.seller_uid ' +
    "WHERE l.status = 'active' AND l.is_demo = FALSE AND l.legacy_stub = FALSE " +
    // F11 sunset: a non-demo listing with no video that is older than 30
    // days leaves the public feed (the seller still sees it in their
    // dashboard with a prompt to add a video). Demo listings are exempt.
    "AND NOT (NOT l.has_video AND l.created_at < now() - interval '30 days') " +
    'ORDER BY l.created_at DESC LIMIT 50',
    ['photo']);
  const out = rows.map((r) => listingRowToFeed(r, r.photo, computePriceSig(r)));
  return res.status(200).json({ ok: true, listings: out, requestId: reqId });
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
  if (!row || row.status !== 'active' || row.is_demo || row.legacy_stub) {
    return lib.genericError(res, 404, 'listing_not_found', reqId);
  }
  const media = await db.query(
    'SELECT kind, storage_ref FROM listing_media WHERE listing_id = $1 ORDER BY created_at ASC',
    [id]);
  const firstPhoto = (media.filter((m) => m.kind === 'photo')[0] || {}).storage_ref || null;
  const out = listingRowToFeed(row, firstPhoto, computePriceSig(row));
  out.media = media.map((m) => ({ kind: m.kind, ref: m.storage_ref }));
  return res.status(200).json({ ok: true, listing: out, requestId: reqId });
}

module.exports = async (req, res) => {
  if (lib.applyCors(req, res)) return;
  const reqId = lib.newRequestId();
  if (!lib.dbEnabled()) {
    return lib.genericError(res, 500, 'server_not_configured', reqId);
  }
  // F5: rate limiting (per endpoint + client IP; 429 + Retry-After).
  if (await lib.checkRateLimit(req, res, 'listings')) return;
  try {
    if (req.method === 'POST') {
      return handlePost(req, res, reqId);
    }
    if (req.method === 'GET') {
      const q = req.query || {};
      if (q.id) return handleGetOne(req, res, reqId);
      return handleGetFeed(req, res, reqId);
    }
    return lib.genericError(res, 405, 'method_not_allowed', reqId);
  } catch (err) {
    try { console.error('listings error [' + reqId + ']:', String((err && err.message) || err)); } catch (e) {}
    return lib.genericError(res, 500, 'server_error', reqId);
  }
};
