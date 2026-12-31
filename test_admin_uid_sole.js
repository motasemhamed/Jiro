// Jiro — sole-admin Pi uid per app (2026-12-31).
// Pi uids differ per app: staging sole admin = owner's staging-app uid;
// mainnet hardcoded list is empty until the owner's mainnet-app uid is
// recorded. The old-app uid and the username grant nothing anywhere.
// Run: node test_admin_uid_sole.js   (from the repo root of either branch)
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const OLD = 'ffa50fa0-0cff-4e81-8914-d1a2bb8dc6d8';
const STAGING_OWNER = '920ba7e8-785a-4f8e-8ef4-7a467f6cb6e7';
const OTHER = '22222222-2222-4222-8222-222222222222';
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf-8');
const libJs = fs.readFileSync(path.join(__dirname, 'api', 'payments', '_lib.js'), 'utf-8');
const isStaging = libJs.indexOf("const OWNER_PI_UID = '" + STAGING_OWNER + "';") >= 0;

let passed = 0, failed = 0;
function eq(a, b, msg) {
  if (a === b) { passed++; console.log('PASS  ' + msg); }
  else { failed++; console.log('FAIL  ' + msg + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); }
}

// UI gate list
const m = html.match(/var ADMIN_PI_UIDS = \[([^\]]*)\];/);
eq(!!m, true, 'client ADMIN_PI_UIDS list present');
const uiList = m ? (m[1].match(/"[0-9a-f-]{36}"/g) || []).map((x) => x.slice(1, -1)) : [];
eq(JSON.stringify(uiList), JSON.stringify(isStaging ? [STAGING_OWNER] : []),
  isStaging ? 'UI: sole staging owner uid' : 'UI: empty until mainnet owner uid is recorded');
eq(html.indexOf(OLD), -1, 'UI: old-app uid gone');
eq(libJs.indexOf(OLD), -1, 'server: old-app uid gone');
eq((html.match(/zAdminPiOnly:"[^"]*UID[^"]*"/g) || []).length, 10, 'zAdminPiOnly says UID in all 10 languages');

// Server gate, env cleared so only the hardcoded fallback counts
const libPath = path.join(__dirname, 'api', 'payments', '_lib.js');
const env = Object.assign({}, process.env);
delete env.ADMIN_PI_UIDS;
const out = execSync('node -e "const l=require(\'' + libPath + '\'); console.log(JSON.stringify({list:l.ADMIN_PI_UIDS,staging:l.isAdminUid(\'' + STAGING_OWNER + '\'),old:l.isAdminUid(\'' + OLD + '\'),other:l.isAdminUid(\'' + OTHER + '\'),username:l.isAdminUid(\'motasemhamed\'),upper:l.isAdminUid(\'' + STAGING_OWNER.toUpperCase() + '\')}))"',
  { encoding: 'utf8', env }).trim();
const r = JSON.parse(out);
eq(JSON.stringify(r.list), JSON.stringify(isStaging ? [STAGING_OWNER] : []), 'server default list matches branch');
eq(r.staging, isStaging, isStaging ? 'server: staging owner uid granted' : 'server: staging uid denied on mainnet');
eq(r.old, false, 'server: old-app uid denied');
eq(r.other, false, 'server: stranger uid denied');
eq(r.username, false, 'server: username denied');
eq(r.upper, isStaging, 'server: uppercase uid follows branch shape');

console.log('\nadmin-uid-sole (' + (isStaging ? 'staging' : 'mainnet') + '): ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
