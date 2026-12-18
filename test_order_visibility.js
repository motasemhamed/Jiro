const fs=require('fs');const s=fs.readFileSync(__dirname+'/index.html','utf8');
let pass=0,fail=0;const ok=(n,c)=>{c?pass++:fail++;console.log((c?'PASS ':'FAIL ')+n)};
function grab(name){const i=s.indexOf('function '+name);let d=0;for(let j=s.indexOf('{',i);j<s.length;j++){if(s[j]==='{')d++;if(s[j]==='}'){d--;if(!d)return s.slice(i,j+1)}}throw new Error(name)}
let profile={role:'seller',name:'motasemhamed',piUsername:'motasemhamed'};
let piAuth={uid:'seller-uid'};
function myDisplayName(){return profile.name}
function listingById(){return null} /* sold listing left the feed */
eval(grab('orderIsBuyer'));eval(grab('orderIsSeller'));eval(grab('orderVisibleToMe'));
const released={buyerName:'aliomaramer',buyerUid:'buyer-uid',sellerUid:'seller-uid',sellerName:'motasemhamed',listingId:'gone-uuid',status:'released'};
ok('seller sees own released server order by uid, listing gone', orderVisibleToMe(released)===true);
ok('stranger order hidden', orderVisibleToMe({buyerName:'x',buyerUid:'a',sellerUid:'b',listingId:'gone'})===false);
piAuth={uid:'buyer-uid'};
ok('buyer sees own order by uid', orderVisibleToMe(released)===true);
piAuth=null;
ok('legacy sellerName fallback', orderVisibleToMe(released)===true);
ok('serverOrderToLocal copies sellerName', s.includes('sellerName: r.sellerName||""'));
ok('merge refreshes seller uid/name', s.includes('if(r.sellerName) ex.sellerName=r.sellerName;'));
console.log(pass+' passed, '+fail+' failed');process.exit(fail?1:0);
