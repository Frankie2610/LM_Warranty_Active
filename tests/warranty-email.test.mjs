import assert from 'node:assert/strict';
import test from 'node:test';
import {createCanvas} from '@napi-rs/canvas';
import {renderCard,renderStoredCard} from '../lib/warranty-card.mjs';
import {activationMarker,resendMarker,validateRecipient,groupMarkers,reserveGroup,postMail,classifyResponse,liveEmailEnabled,PENDING_PATH} from '../lib/warranty-email-core.mjs';
import {makeOrdersSync} from '../lib/order-sync.mjs';
const w={warranty_number:'LM-TEST-001',customer_id:'c1',purchase_id:'p1',customer_email:'test@example.invalid',customer_name:'Nguyễn Văn An',customer_phone:'0900001234',sku:'VE5R00226',brand:'VERSACE',product_name:'Đồng hồ thử nghiệm',purchase_date:'2024-02-29',warranty_period:48,status:'activated',activated_at:'2024-03-01T01:00:00.000Z'};
const c={email:w.customer_email,phone:w.customer_phone};
const p={...w,warranty_status:'activated'};
const t=new Date('2026-12-19T00:00:00Z');
const m=activationMarker(w,{actor:'admin@example.invalid'}),validated=validateRecipient(m,w,c,p,'c1','c1',t);
const env={WARRANTY_EMAIL_URL:'https://script.google.com/macros/s/TEST_ONLY/exec',WARRANTY_EMAIL_TOKEN:'fake-secret'};
test('preview never enables live sends, production requires explicit flag',()=>{
 assert.equal(liveEmailEnabled({VERCEL_ENV:'preview',WARRANTY_EMAIL_ENABLED:'true'}),false);
 assert.equal(liveEmailEnabled({VERCEL_ENV:'production'}),false);
 assert.equal(liveEmailEnabled({VERCEL_ENV:'production',WARRANTY_EMAIL_ENABLED:'true'}),true);
});
test('valid linked recipient, date, phone masking and term',()=>{
 assert.ok(validated.ok);assert.equal(validated.item.expiryDate,'29/02/2028');assert.equal(validated.model.phoneMasked,'•••• 1234');
 assert.equal(validated.name,'NGUYỄN VĂN AN');assert.equal(validated.item.warrantyMonths,48);
});
test('conflict, pending, invalid email, cross-customer, no email, untrusted legacy are blocked',()=>{
 assert.equal(validateRecipient(m,w,{...c,email:'other@example.invalid'},p,'c1','c1',t).status,'contact_review');
 assert.equal(validateRecipient(m,{...w,status:'pending'},c,p,'c1','c1',t).status,'record_changed');
 assert.equal(validateRecipient(m,w,c,p,'c2','c1',t).status,'contact_review');
 assert.equal(validateRecipient({...m,trusted:false},w,c,p,'c1','c1',t).status,'contact_review');
 const blank={...w,customer_email:''};assert.equal(validateRecipient(activationMarker(blank),blank,c,p,null,'c1',t).status,'missing_email');
});
test('group by customer, not merely shared emails; max 2 per job',()=>{
 const a=[1,2,3].map(n=>({...m,id:'m'+n,purchase:'p'+n}));
 const groups=groupMarkers([...a,{...m,id:'m4',customerId:'other'}].map(marker=>({marker,validated})));
 assert.deepEqual(groups.map(g=>g.length),[2,1,1]);
});
test('stable durable reserve deduplicates activation and explicit resend ID',()=>{
 const first=reserveGroup({},[m],t.toISOString());assert.ok(first.id);
 assert.equal(reserveGroup(first.root,[m],t.toISOString()).id,null);
 const r=resendMarker(w,w.customer_email,'1234567890abcdef','admin');
 assert.ok(r);assert.notEqual(r.id,m.id);assert.equal(resendMarker(w,'changed@example.invalid','1234567890abcdef','admin'),null);
 const rr=reserveGroup(first.root,[r],t.toISOString());assert.ok(rr.id);assert.equal(reserveGroup(rr.root,[r],t.toISOString()).id,null);
});
test('4K PNG and mock image assets render',async()=>{
 const png=await renderCard(validated.model);
 assert.equal(png.readUInt32BE(16),3840);assert.equal(png.readUInt32BE(20),2160);
 const tmp=createCanvas(200,200);const ctx=tmp.getContext('2d');ctx.fillStyle='#314533';ctx.fillRect(0,0,200,200);
 const asset=tmp.toBuffer('image/png');let calls=0;
 const img=await renderStoredCard(validated.model,async url=>{calls++;assert.match(url,/^https:\/\/cdn\.shopify\.com\/s\/files\/1\/0862\/7906\/1824\//);return new Response(asset,{headers:{'content-type':'image/png'}});});
 assert.equal(img.readUInt32BE(16),3840);assert.equal(img.readUInt32BE(20),2160);assert.ok(calls>=1);
});
test('Apps Script POST uses same id, PNG and no public secret, handles all known response states',async()=>{
 let call=0;
 for(const status of ['sent','already_sent','needs_review','busy','quota_exceeded','unauthorized','invalid_request','invalid_data','missing_png','invalid_png','duplicate_card','too_large']){
   const outcome=await postMail({job:{id:'stable_event',mode:'activation'},entries:[validated],render:async()=>Buffer.from('fake-image'),env,fetcher:async (url,opts)=>{call++;assert.equal(opts.redirect,'follow');const b=JSON.parse(opts.body);assert.equal(b.eventId,'stable_event');assert.equal(b.token,'fake-secret');assert.equal(b.email,w.customer_email);assert.equal(b.items[0].cardPngBase64,Buffer.from('fake-image').toString('base64'));return new Response(JSON.stringify({status}));}});
   assert.equal(outcome.status,classifyResponse(status));
 }assert.equal(call,12);
 const uncertain=await postMail({job:{id:'stable_event',mode:'activation'},entries:[validated],render:async()=>Buffer.from('fake'),env,fetcher:async()=>{throw Error('timeout');}});
 assert.equal(uncertain.status,'needs_review');
 const bad=await postMail({job:{id:'stable_event',mode:'activation'},entries:[validated],render:async()=>{throw Error('network');},env,fetcher:async()=>{assert.fail('no send');}});
 assert.equal(bad.status,'retryable');
 const large=await postMail({job:{id:'stable_event',mode:'activation'},entries:[validated],render:async()=>Buffer.alloc(13*1024*1024),env,fetcher:async()=>{assert.fail('no send');}});
 assert.equal(large.reason,'too_large');
});
test('orders: preview/create do not enqueue; activate new record enqueues once; repeat does not send',async()=>{
 let root={},newJobs=[];
 const r={sourceId:'a'.repeat(64),financialStatus:'paid',orderFulfillmentStatus:'fulfilled',sku:'VE5R00226',brand:'VERSACE',purchaseDate:'2026-12-19',unit:1,quantity:1,orderId:'O1',orderNumber:'#LMTEST',customerName:'Test',email:'test@example.invalid',phone:'0912345678',productName:'Watch',purchaseLocation:'Showroom',missingFields:[],proposedWarrantyNumber:'LMTEST001'};
 const exec=makeOrdersSync({readSource:async()=>({items:[r]}),getRoot:async()=>root,allocate:()=>({code:r.proposedWarrantyNumber,newCustomerId:'c',purchaseId:'p'}),transact:async fn=>{const out=fn(structuredClone(root));if(out!==undefined){root=out;return {committed:true};}return {committed:false};},emailEnabled:true,onActivated:async ms=>{newJobs.push(...ms);},now:()=>t.toISOString()});
 await exec({action:'preview'},'admin');assert.equal(newJobs.length,0);
 await exec({action:'create',ids:[r.sourceId]},'admin');assert.equal(newJobs.length,0);assert.equal(root[PENDING_PATH],undefined);
 await exec({action:'activate',ids:[r.sourceId]},'admin');assert.equal(newJobs.length,1);assert.equal(Object.keys(root[PENDING_PATH]).length,1);
 await exec({action:'activate',ids:[r.sourceId]},'admin');assert.equal(newJobs.length,1);assert.equal(Object.keys(root[PENDING_PATH]).length,1);
 assert.equal(root.warranties[r.proposedWarrantyNumber].status,'activated');
});
test('orders: mocked email scheduler error never rolls back activation',async()=>{
 let root={};const r={sourceId:'b'.repeat(64),financialStatus:'paid',orderFulfillmentStatus:'fulfilled',sku:'VE5R00226',brand:'VERSACE',purchaseDate:'2026-12-19',unit:1,quantity:1,orderId:'O2',orderNumber:'#LMTEST2',customerName:'Test',email:'test@example.invalid',phone:'0912345678',productName:'Watch',purchaseLocation:'Showroom',missingFields:[],proposedWarrantyNumber:'LMTEST002'};
 const exec=makeOrdersSync({readSource:async()=>({items:[r]}),getRoot:async()=>root,allocate:()=>({code:r.proposedWarrantyNumber,newCustomerId:'c',purchaseId:'p'}),transact:async fn=>{root=fn(structuredClone(root));return {committed:true};},emailEnabled:true,onActivated:async()=>{throw Error('mail outage');},now:()=>t.toISOString()});
 const result=await exec({action:'activate',ids:[r.sourceId]},'admin');assert.equal(result.results[0].state,'activated');assert.equal(root.warranties[r.proposedWarrantyNumber].status,'activated');assert.equal(Object.keys(root[PENDING_PATH]).length,1);
});
