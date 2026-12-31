'use strict';
const fs=require('fs'),path=require('path');
let JSDOM; try{JSDOM=require('jsdom').JSDOM}catch(e){JSDOM=require('/home/hatch/workspace/jiro-app-pr70/node_modules/jsdom').JSDOM}
const html=fs.readFileSync(path.join(__dirname,'index.html'),'utf8');
let pass=0,fail=0; const ok=(c,n)=>{c?pass++:fail++;console.log((c?'ok - ':'FAIL - ')+n)};
const dom=new JSDOM(html,{url:'https://jiro0294.pinet.com/',runScripts:'dangerously',pretendToBeVisual:true,beforeParse(w){
 w.matchMedia=w.matchMedia||(()=>({matches:false,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){}}));
 w.Pi={init:async()=>({}),authenticate:async()=>{throw new Error('no Pi')},createPayment:()=>{throw new Error('no Pi')}};
 w.fetch=async()=>({ok:true,status:200,json:async()=>({ok:true,listings:[],orders:[]}),text:async()=>'{}'});
 w.Element.prototype.scrollIntoView=function(){};
}});
const {window}=dom,{document}=window,tick=(ms)=>new Promise(r=>setTimeout(r,ms||0));
const q=(s,r)=>(r||document).querySelector(s),qa=(s,r)=>Array.from((r||document).querySelectorAll(s));
const click=el=>el.dispatchEvent(new window.MouseEvent('click',{bubbles:true,cancelable:true}));
(async()=>{
 await tick(300);
 const PHOTO='data:image/png;base64,iVBORw0KGgo=';
 window.profile={name:'Tester',piUsername:'tester',role:'buyer',interests:[],country:'Egypt',governorate:'Cairo'};
 window.listings=[{id:1,title:'Phone A',description:'d',defects:'',category:'phones',condition:'used',governorate:'Cairo',city:'',sellerName:'Seller One',pricePi:100,imageUrl:PHOTO,priceSig:'x',priceSellerUid:'seller'}];
 window.view={name:'product',id:1};window.renderView();await tick(50);
 const btns=qa('[data-action-panel-btn]');
 ok(btns.length===3&&btns.map(b=>b.getAttribute('data-action-panel-btn')).join(',')==='cart,buy,offer','three fixed action buttons cart/buy/offer');
 ok(qa('[data-action-panel]').every(p=>p.hidden),'cart/buy/offer sections hidden until a button is pressed');
 click(btns[0]);await tick(20);
 ok(q('[data-action-panel="cart"]').hidden===false&&q('[data-action-panel="buy"]').hidden&&q('[data-action-panel="offer"]').hidden,'cart button opens only cart panel');
 click(q('[data-action-panel="cart"] [data-cart="1"]'));await tick(20);
 ok(window.cartItems[1]===1,'cart panel adds item with existing cart logic');
 click(btns[1]);await tick(20);
 ok(qa('[data-action-panel="buy"]').every(p=>!p.hidden)&&q('#p-pay')&&q('input[name="del-method"]')&&q('#prod-coupon'),'buy button opens delivery+checkout fields');
 click(btns[2]);await tick(20);
 ok(q('[data-action-panel="offer"]').hidden===false&&q('#offer-amt')&&q('#offer-send'),'offer button opens offer fields');
 q('#offer-amt').value='90';click(q('#offer-send'));await tick(30);
 ok(window.offers.some(o=>o.listingId===1&&o.amount===90),'offer panel sends with existing offer logic');
 ok(q('[data-action-panel="offer"]').hidden===false,'offer panel stays open after rerender');
 // timeline + stage photos
 window.orders=[{id:7,listingId:1,listingTitle:'Phone A',buyerName:'Tester',status:'delivered',trackingStage:3,displayPrice:102,buyerFee:2,shippingPi:.6,taxPi:0,totalPi:104.6,paymentId:'p1',createdAt:Date.now(),method:'shipping',stagePhotos:[{stage:'shipped',ref:PHOTO,at:Date.now()}]}];
 window.view={name:'orders'};window.renderView();await tick(50);
 const steps=qa('.track li');
 ok(steps.length===4&&steps.slice(0,3).every(li=>li.classList.contains('done'))&&!steps[3].classList.contains('done'),'timeline processed/shipped/received done, released pending');
 ok(q('.stagephotos img')&&q('[data-stage-photo="received"]'),'shipped proof shown; buyer can upload received proof');
 window.orders[0].status='released';window.renderView();await tick(30);
 ok(qa('.track li').every(li=>li.classList.contains('done')),'released completes timeline');
 // i18n all 10
 const keys=['xBuyNow','xGoCart','xStageProcessed','xStageReceived','xStageReleased','xStagePhotos','xStagePhotoHint','xUploadStagePhoto','xStagePhotoSaved'];
 ok(Object.keys(window.STRINGS).length>=10&&Object.values(window.STRINGS).every(d=>keys.every(k=>d[k])),'new keys present in all languages: '+Object.keys(window.STRINGS).join(','));
 const api=fs.readFileSync(path.join(__dirname,'api','orders.js'),'utf8');
 ok(api.includes("action === 'stage-photo-token'")&&api.includes("action === 'stage-photo-save'")&&api.includes('STAGE_PHOTO_MAX_PER_STAGE = 6'),'server stage-photo actions with 6/stage cap, no new endpoint');
 console.log(`\n${pass} pass, ${fail} fail`);process.exit(fail?1:0);
})().catch(e=>{console.error(e);process.exit(1)});
