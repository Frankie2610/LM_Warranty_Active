import assert from 'node:assert/strict';
import test from 'node:test';
import {createCanvas} from '@napi-rs/canvas';
import {renderCard,renderStoredCard} from '../lib/warranty-card.mjs';
import {activationMarker,resendMarker,validateRecipient,groupMarkers,reserveGroup,postMail,classifyResponse,liveEmailEnabled,mailReady,automaticEmailPolicy,automaticMarkerAllowed,PENDING_PATH} from '../lib/warranty-email-core.mjs';
import {makeOrdersSync} from '../lib/order-sync.mjs';
const w={warranty_number:'LM-TEST-001',customer_id:'c1',purchase_id:'p1',customer_email:'test@example.invalid',customer_name:'Nguyễn Văn An',customer_phone:'0900001234',sku:'VE5R00226',brand:'VERSACE',product_name:'Đồng hồ thử nghiệm',purchase_date:'2024-02-29',warranty_period:48,status:'activated',activated_at:'2024-03-01T01:00:00.000Z'};
const c={email:w.customer_email,phone:w.customer_phone};
const p={...w,warranty_status:'activated'};
const t=new Date('2026-12-19T00:00:00Z');
const m=activationMarker(w,{actor:'admin@example.invalid'}),validated=validateRecipient(m,w,c,p,'c1','c1',t);
const revision='00000000-0000-4000-8000-000000000001',revision2='00000000-0000-4000-8000-000000000002';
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
 const exec=makeOrdersSync({readSource:async()=>({items:[r]}),getRoot:async()=>root,allocate:()=>({code:r.proposedWarrantyNumber,newCustomerId:'c',purchaseId:'p'}),transact:async fn=>{const out=fn(structuredClone(root));if(out!==undefined){root=out;return {committed:true};}return {committed:false};},emailPolicy:()=>({enabled:true,revision}),onActivated:async ms=>{newJobs.push(...ms);},now:()=>t.toISOString()});
 await exec({action:'preview'},'admin');assert.equal(newJobs.length,0);
 await exec({action:'create',ids:[r.sourceId]},'admin');assert.equal(newJobs.length,0);assert.equal(root[PENDING_PATH],undefined);
 await exec({action:'activate',ids:[r.sourceId]},'admin');assert.equal(newJobs.length,1);assert.equal(Object.keys(root[PENDING_PATH]).length,1);
 await exec({action:'activate',ids:[r.sourceId]},'admin');assert.equal(newJobs.length,1);assert.equal(Object.keys(root[PENDING_PATH]).length,1);
 assert.equal(root.warranties[r.proposedWarrantyNumber].status,'activated');
});
test('orders: mocked email scheduler error never rolls back activation',async()=>{
 let root={};const r={sourceId:'b'.repeat(64),financialStatus:'paid',orderFulfillmentStatus:'fulfilled',sku:'VE5R00226',brand:'VERSACE',purchaseDate:'2026-12-19',unit:1,quantity:1,orderId:'O2',orderNumber:'#LMTEST2',customerName:'Test',email:'test@example.invalid',phone:'0912345678',productName:'Watch',purchaseLocation:'Showroom',missingFields:[],proposedWarrantyNumber:'LMTEST002'};
 const exec=makeOrdersSync({readSource:async()=>({items:[r]}),getRoot:async()=>root,allocate:()=>({code:r.proposedWarrantyNumber,newCustomerId:'c',purchaseId:'p'}),transact:async fn=>{root=fn(structuredClone(root));return {committed:true};},emailPolicy:()=>({enabled:true,revision}),onActivated:async()=>{throw Error('mail outage');},now:()=>t.toISOString()});
 const result=await exec({action:'activate',ids:[r.sourceId]},'admin');assert.equal(result.results[0].state,'activated');assert.equal(root.warranties[r.proposedWarrantyNumber].status,'activated');assert.equal(Object.keys(root[PENDING_PATH]).length,1);
});

test('Owner policy is default off; production mail ready + explicit valid revision are required',()=>{
 const prod={...env,VERCEL_ENV:'production',WARRANTY_EMAIL_ENABLED:'true'};
 assert.equal(mailReady(prod),true);
 assert.equal(mailReady({...prod,WARRANTY_EMAIL_TOKEN:''}),false);
 assert.equal(automaticEmailPolicy(null,prod).enabled,false);
 assert.equal(automaticEmailPolicy({enabled:true},prod).enabled,false);
 const policy=automaticEmailPolicy({enabled:true,revision},prod);
 assert.equal(policy.enabled,true);
 assert.equal(automaticEmailPolicy({enabled:true,revision},{...prod,VERCEL_ENV:'preview'}).enabled,false);
 const marker=activationMarker(w,{autoRevision:revision});
 assert.equal(automaticMarkerAllowed(marker,policy),true);
 assert.equal(automaticMarkerAllowed(marker,automaticEmailPolicy({enabled:false,revision:revision2},prod)),false);
 assert.equal(automaticMarkerAllowed(marker,automaticEmailPolicy({enabled:true,revision:revision2},prod)),false);
 assert.equal(automaticMarkerAllowed(activationMarker(w),policy),false);
});
test('Toggling off before POST safely pauses automatic send after card render',async()=>{
 let renders=0;
 const out=await postMail({job:{id:'auto1',mode:'activation'},entries:[validated],render:async()=>{renders++;return Buffer.from('png');},env,beforeSend:async()=>false,fetcher:async()=>assert.fail('must not contact mailer')});
 assert.equal(renders,1);assert.equal(out.status,'retryable');assert.equal(out.reason,'automatic_paused');
});
test('Orders: while Owner is off no pending marker; re-enable does not enqueue prior activations',async()=>{
 let root={_warranty_admin_control:{automatic_email:{enabled:false,revision}}},newJobs=[];
 const prod={...env,VERCEL_ENV:'production',WARRANTY_EMAIL_ENABLED:'true'};
 const r={sourceId:'c'.repeat(64),financialStatus:'paid',orderFulfillmentStatus:'fulfilled',sku:'VE5R00226',brand:'VERSACE',purchaseDate:'2026-12-19',unit:1,quantity:1,orderId:'O3',orderNumber:'#LMTEST3',customerName:'Test',email:'test@example.invalid',phone:'0912345678',productName:'Watch',purchaseLocation:'Showroom',missingFields:[],proposedWarrantyNumber:'LMTEST003'};
 const exec=makeOrdersSync({readSource:async()=>({items:[r]}),getRoot:async()=>root,allocate:()=>({code:r.proposedWarrantyNumber,newCustomerId:'c',purchaseId:'p'}),transact:async fn=>{const next=fn(structuredClone(root));if(next!==undefined){root=next;return {committed:true};}return {committed:false};},emailPolicy:root=>automaticEmailPolicy(root._warranty_admin_control.automatic_email,prod).channels.auto_admin,onActivated:async ms=>newJobs.push(...ms),now:()=>t.toISOString()});
 await exec({action:'activate',ids:[r.sourceId]},'admin');
 assert.equal(root.warranties[r.proposedWarrantyNumber].status,'activated');assert.equal(root[PENDING_PATH],undefined);assert.equal(newJobs.length,0);
 root._warranty_admin_control.automatic_email={enabled:true,revision:revision2};
 await exec({action:'activate',ids:[r.sourceId]},'admin');
 assert.equal(root[PENDING_PATH],undefined);assert.equal(newJobs.length,0);
});
test('Owner-only change rejects Admin and rejects even signed Owner on Preview',async()=>{
 const {setAdminConnection,ownerProofValid}=await import('../lib/auth.js');
 const {createHmac}=await import('node:crypto');
 const keys=['WARRANTY_ADMIN_ACCESS_KEY','WARRANTY_OWNER_TAG_SIGNING_KEY','VERCEL_ENV'];
 const prior=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
 try{
   process.env.WARRANTY_ADMIN_ACCESS_KEY='x'.repeat(40);
   process.env.WARRANTY_OWNER_TAG_SIGNING_KEY='y'.repeat(40);
   process.env.VERCEL_ENV='preview';
   const actor={email:'owner@example.invalid'};
   const req={headers:{'x-warranty-admin-key':process.env.WARRANTY_ADMIN_ACCESS_KEY,'x-shopify-customer-email':actor.email}};
   const body={action:'automatic_email',enabled:true,ownerId:'123',ownerIssuedAt:String(Math.floor(Date.now()/1000))};
   await assert.rejects(setAdminConnection(req,body),e=>e.status===403);
   body.ownerProof=createHmac('sha256',process.env.WARRANTY_OWNER_TAG_SIGNING_KEY).update(['warranty-owner-v1',body.ownerId,actor.email,body.ownerIssuedAt].join('|')).digest('hex');
   assert.equal(ownerProofValid(actor,body),true);
   assert.equal(ownerProofValid({email:'staff@example.invalid'},body),false);
   await assert.rejects(setAdminConnection(req,body),e=>e.status===409);
 }finally{for(const k of keys){if(prior[k]===undefined)delete process.env[k];else process.env[k]=prior[k];}}
});

test('Firebase job claim keeps value listener active, avoiding cold-cache null abort',async()=>{
 const {transactionWithLoadedValue,claimQueuedJob}=await import('../lib/warranty-email-core.mjs');
 let dbJob={id:'job',status:'queued',attempts:0};
 let listeners=new Set(),loaded=false,detached=false;
 const ref={on:(event,handler)=>{assert.equal(event,'value');listeners.add(handler);},
    once:async(event)=>{assert.equal(event,'value');assert.equal(listeners.size,1);loaded=true;return {val:()=>dbJob};},
    off:(event,handler)=>{listeners.delete(handler);detached=true;},
    transaction:async(transition,_completion,applyLocally)=>{assert.equal(applyLocally,false);
       const result=transition(loaded&&listeners.size?structuredClone(dbJob):null);
       if(result===undefined)return {committed:false};dbJob=result;return {committed:true,snapshot:{val:()=>dbJob}};
    }};
 const tx=await transactionWithLoadedValue(ref,j=>claimQueuedJob(j,'2026-12-19T00:00:00Z'));
 assert.equal(tx.committed,true);assert.equal(dbJob.status,'processing');assert.equal(dbJob.attempts,1);assert.equal(detached,true);assert.equal(listeners.size,0);
 const second=await transactionWithLoadedValue(ref,j=>claimQueuedJob(j,'2026-12-19T00:00:01Z'));
 assert.equal(second.committed,false);assert.equal(dbJob.attempts,1);
 assert.equal(claimQueuedJob(null,'x'),undefined);assert.equal(claimQueuedJob({status:'sent'},'x'),undefined);
 assert.equal(claimQueuedJob({status:'retryable',attempts:2,reason:'busy'},'x').attempts,3);
});
test('Firebase value listener detaches if initial read or claim fails',async()=>{
 const {transactionWithLoadedValue}=await import('../lib/warranty-email-core.mjs');
 let detached=0;
 const ref={on:()=>{},once:async()=>{throw Error('read failed');},off:()=>detached++,transaction:()=>assert.fail('do not transact before read')};
 await assert.rejects(transactionWithLoadedValue(ref,()=>({})));assert.equal(detached,1);
 const other={...ref,once:async()=>{},transaction:async()=>{throw Error('claim failed');}};
 await assert.rejects(transactionWithLoadedValue(other,()=>({})));assert.equal(detached,2);
});
test('granular Owner permissions preserve legacy automatic settings and default manual sends to off',async()=>{
 const {changeEmailPolicy,EMAIL_CHANNELS}=await import('../lib/warranty-email-core.mjs');
 const prod={...env,VERCEL_ENV:'production',WARRANTY_EMAIL_ENABLED:'true'};
 let raw={enabled:true,revision};
 let policy=automaticEmailPolicy(raw,prod);
 assert.deepEqual(EMAIL_CHANNELS.map(k=>policy.channels[k].enabled),[true,true,false,false]);
 raw=changeEmailPolicy(raw,'manual_activation',true,revision2,t.toISOString(),'owner');
 policy=automaticEmailPolicy(raw,prod);
 assert.deepEqual(EMAIL_CHANNELS.map(k=>policy.channels[k].enabled),[true,true,true,false]);
 assert.equal(policy.legacy,false);
 assert.equal(automaticEmailPolicy(raw,{...prod,VERCEL_ENV:'preview'}).channels.manual_activation.enabled,false);
});
test('each of the four Owner gates and the master gate independently control sending, including direct retries',async()=>{
 const {changeEmailPolicy,markerAllowed,manualMarker,EMAIL_CHANNELS}=await import('../lib/warranty-email-core.mjs');
 const prod={...env,VERCEL_ENV:'production',WARRANTY_EMAIL_ENABLED:'true'};
 let raw={enabled:true,revision};
 let n=10;
 const change=(channel,enabled)=>{raw=changeEmailPolicy(raw,channel,enabled,'00000000-0000-4000-8000-'+String(n++).padStart(12,'0'),t.toISOString(),'owner');};
 const current=()=>automaticEmailPolicy(raw,prod);
 change('manual_activation',true);change('manual_resend',true);
 const markerFor=key=>key.startsWith('auto_')?activationMarker(w,{sendChannel:key,policyRevision:current().channels[key].revision}):manualMarker(w,w.customer_email,'1234567890abcdef','admin',key==='manual_activation'?'activation':'resend',current().channels[key].revision);
 const markers=Object.fromEntries(EMAIL_CHANNELS.map(k=>[k,markerFor(k)]));
 for(const key of EMAIL_CHANNELS)assert.ok(markerAllowed(markers[key],current()));
 for(const key of EMAIL_CHANNELS){
   change(key,false);
   assert.equal(markerAllowed(markers[key],current()),false);
   for(const other of EMAIL_CHANNELS.filter(k=>k!==key))assert.ok(markerAllowed(markerFor(other),current()));
   change(key,true);
   assert.equal(markerAllowed(markers[key],current()),false);
   assert.ok(markerAllowed(markerFor(key),current()));
 }
 const snapshot=current();
 const activationOverride={channel:'manual_activation',revision:snapshot.channels.manual_activation.revision};
 const resendOverride={channel:'manual_resend',revision:snapshot.channels.manual_resend.revision};
 assert.ok(markerAllowed(markers.auto_admin,snapshot,activationOverride));
 assert.equal(markerAllowed(markers.auto_admin,snapshot,resendOverride),false);
 assert.equal(markerAllowed(markers.manual_resend,snapshot,activationOverride),false);
 change('manual_activation',false);assert.equal(markerAllowed(markers.auto_admin,current(),activationOverride),false);
 change('manual_activation',true);
 const newMarkers=EMAIL_CHANNELS.map(markerFor);
 change('master',false);
 for(const marker of newMarkers)assert.equal(markerAllowed(marker,current()),false);
 assert.equal(markerAllowed(markers.manual_resend,current(),resendOverride),false);
 assert.deepEqual(EMAIL_CHANNELS.map(k=>current().channels[k].configured),[true,true,true,true]);
 change('master',true);
 for(const marker of newMarkers)assert.equal(markerAllowed(marker,current()),false);
 for(const key of EMAIL_CHANNELS)assert.ok(markerAllowed(markerFor(key),current()));
 const a=markerFor('manual_activation'),r=markerFor('manual_resend');
 assert.equal(a.mode,'activation');assert.equal(r.mode,'resend');assert.notEqual(a.id,r.id);assert.equal(a.id,markerFor('manual_activation').id);
});
