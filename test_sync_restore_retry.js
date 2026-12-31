const fs=require('fs');const s=fs.readFileSync(__dirname+'/index.html','utf8');
let pass=0,fail=0;const ok=(n,c)=>{c?pass++:fail++;console.log((c?'PASS ':'FAIL ')+n)};
const i=s.indexOf('function tryRestorePiSession');const fn=s.slice(i,i+900);
ok('attempt not burned before SDK ready', fn.indexOf('piAvailable()')<fn.indexOf('syncRestoreAttempted = true'));
ok('DOMContentLoaded retry', s.includes('DOMContentLoaded", function(){ if(profile && !piAccessToken) syncBoot(); }'));
ok('enterApp retry', /function enterApp[\s\S]{0,1200}if\(profile && !piAccessToken\) syncBoot\(\);/.test(s));
ok('banner removed on token', s.includes('stagingBannerApp"); if(_sb1) _sb1.remove()'));
ok('SDK still deferred', s.includes('<script defer src="https://sdk.minepi.com/pi-sdk.js"'));
console.log(pass+' passed, '+fail+' failed');process.exit(fail?1:0);
