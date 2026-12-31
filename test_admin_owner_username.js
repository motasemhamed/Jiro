// Sole admin: owner recognised by Pi username verified server-side via
// /v2/me (per-app uid unknown until sign-in), others rejected.
const lib = require('./api/payments/_lib.js');
let pass = 0, fail = 0;
function eq(actual, expected, name) {
  if (actual === expected) { pass++; } else { fail++; console.log('FAIL', name, actual, expected); }
}
const strangerUid = '11111111-2222-4333-8444-555555555555';
eq(lib.isAdminUser({ uid: strangerUid, username: 'motasemhamed' }), true, 'owner username with any per-app uid admitted');
eq(lib.isAdminUser({ uid: strangerUid, username: 'MotAsemHamed' }), true, 'owner username case-insensitive');
eq(lib.isAdminUser({ uid: strangerUid, username: 'someoneelse' }), false, 'stranger rejected');
eq(lib.isAdminUser({ uid: strangerUid }), false, 'no username rejected unless uid listed');
eq(lib.isAdminUser(null), false, 'null rejected');
eq(lib.isAdminUser({ username: 'motasemhamed2' }), false, 'lookalike username rejected');
console.log(pass + ' pass / ' + fail + ' fail');
process.exit(fail ? 1 : 0);
