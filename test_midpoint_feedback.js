// Midpoint feedback (Pi, 2026-12-23): listing photos at confirm,
// seller-only server record, 24h auto-release in-app notice.
const fs = require('fs');
const html = fs.readFileSync(__dirname + '/index.html', 'utf8');
const ratings = fs.readFileSync(__dirname + '/api/ratings.js', 'utf8');
let fails = 0;
function check(name, ok) { console.log((ok ? 'PASS' : 'FAIL') + '  ' + name); if (!ok) fails++; }
check('compare-photos string en+ar', html.includes('xComparePhotos:"Compare with the listing photos') && html.includes('xComparePhotos:"قارن بصور الإعلان'));
check('listing photo shown in delivered order card', html.includes('xComparePhotos') && html.includes('_cl.diagnosticUrl'));
check('sellerDeals seller_uid only', ratings.includes('sellerDeals') && ratings.includes('WHERE seller_uid = $1'));
check('sellerDeals excludes test-seed + cancelled', ratings.includes("pi_payment_id NOT LIKE 'test-seed:%'") && ratings.includes("status <> 'cancelled'"));
check('sellerRecordLine consumed product+shop', (html.match(/sellerRecordLine\(p\)/g) || []).length >= 2);
check('24h notice once per order', html.includes('releaseSoonNotified') && html.includes('xReleaseSoon'));
check('no new api file needed (ratings action only)', !fs.existsSync(__dirname + '/api/disputes.js') && !fs.existsSync(__dirname + '/api/extensions.js'));
process.exit(fails ? 1 : 0);
