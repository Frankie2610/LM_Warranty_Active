import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import {deliveryView,shouldCheckDelivery,fetchDeliveryStatuses,mergeDeliveryObservation,validateDeliveryResult} from '../lib/warranty-delivery.mjs';
import {postMail,automaticEmailPolicy,changeEmailPolicy,markerAllowed,EMAIL_CHANNELS} from '../lib/warranty-email-core.mjs';
const src=fs.readFileSync(new URL('../scripts/warranty-email-appscript.gs',import.meta.url),'utf8');
const id='a'.repeat(64),other='b'.repeat(64),email='test@example.invalid',now=Date.now(),sentAt=new Date(now-600000).toISOString(),bounceAt=new Date(now-300000).toISOString(),checkedAt=new Date(now).toISOString();
const event={eventId:id,email,sentAt},job={id,email,sentAt,status:'sent',trackingVersion:1};
const env={WARRANTY_EMAIL_URL:'https://script.google.com/macros/s/FAKE/exec',WARRANTY_EMAIL_TOKEN:'test-only',VERCEL_ENV:'production',WARRANTY_EMAIL_ENABLED:'false'};
function runtime(messages=[],{searchFail=false}={}){
  let reads=0,sends=0,lastMail=null;
  const props=new Map([['MAIL_TOKEN','test-only']]);
  const ctx=vm.createContext({console:{log(){}},PropertiesService:{getScriptProperties:()=>({getProperty:k=>props.get(k)||null,setProperty:(k,v)=>props.set(k,v),getProperties:()=>Object.fromEntries(props),deleteProperty:k=>props.delete(k)})},ContentService:{MimeType:{JSON:'json'},createTextOutput:s=>({setMimeType:()=>JSON.parse(s)})},LockService:{getScriptLock:()=>({tryLock:()=>true,releaseLock(){}})},MailApp:{getRemainingDailyQuota:()=>50,sendEmail:m=>{sends++;lastMail=m;}},Utilities:{base64Decode:s=>[...Buffer.from(s,'base64')],newBlob:b=>({getDataAsString:()=>Buffer.from(b.map(x=>x&255)).toString('utf8')})},GmailApp:{search:()=>{reads++;if(searchFail)throw Error('test permission');return messages.length?[{getMessages:()=>messages}]:[];}}});
  vm.runInContext(src,ctx);
  return {ctx,post:d=>ctx.doPost({postData:{contents:JSON.stringify(d)}}),reads:()=>reads,sends:()=>sends,last:()=>lastMail,props};
}
function dsn({recipient=email,status='5.1.1',action='failed',ref=id,extra='',encoded=false,from='Mail Delivery Subsystem <mailer-daemon@googlemail.com>',stamp=bounceAt}={}){
 const subject='[L&M] Kích hoạt bảo hành · LMW-'+ref.slice(0,24).toUpperCase();
 const subj=encoded?'=?UTF-8?B?'+Buffer.from(subject).toString('base64')+'?=':subject;
 const raw=['From: '+from,'Return-Path: <>','Subject: Delivery Status Notification (Failure)','Content-Type: multipart/report;',' report-type=delivery-status; boundary="example"','','--example','Content-Type: text/plain; charset=utf-8','','Delivery failure','--example','Content-Type: message/delivery-status','','Reporting-MTA: dns; googlemail.com','','Final-Recipient: rfc822; '+recipient,'Action: '+action,'Status: '+status,'Diagnostic-Code: smtp; 550 '+status,'',extra,'--example','Content-Type: text/rfc822-headers','','Subject: '+subj,'','--example--'].join('\r\n');
 return {getDate:()=>new Date(stamp),getFrom:()=>from,getHeader:()=> 'multipart/report; report-type=delivery-status',getRawContent:()=>raw};
}
const query=(r,events=[event])=>r.post({token:'test-only',action:'delivery_status',events});
test('App Script authenticates status checks; unauthorized/invalid checks never access mailbox or send',()=>{
 const r=runtime();assert.equal(r.post({token:'wrong',action:'delivery_status',events:[event]}).status,'unauthorized');assert.equal(r.reads(),0);
 assert.equal(query(r,[]).status,'delivery_unavailable');assert.equal(r.reads(),0);assert.equal(r.sends(),0);
});
test('App Script identifies DSN 5.1.1 with matching recipient and original encoded reference',()=>{
 const r=runtime([dsn({encoded:true})]);const out=query(r);assert.equal(out.status,'delivery_checked');assert.equal(out.results[0].state,'invalid_recipient');assert.equal(out.results[0].smtpCode,'5.1.1');assert.equal(r.sends(),0);
 assert.equal(Object.hasOwn(out.results[0],'email'),false);
});
test('App Script distinguishes mailbox-full failure, delayed notification and unrelated recipient/reference',()=>{
 const r=runtime([dsn({recipient:'other@example.invalid'}),dsn({ref:other}),dsn({action:'delayed',status:'4.2.2'}),dsn({status:'5.2.2'})]);assert.equal(query(r).results[0].state,'delivery_failed');
 const r2=runtime([dsn({recipient:'other@example.invalid'}),dsn({ref:other}),dsn({from:'Someone <user@example.invalid>'}),dsn({action:'delayed',status:'4.2.2'}),dsn({stamp:new Date(now-3600000).toISOString()})]);const x=query(r2).results[0];assert.equal(x.state,'unconfirmed');assert.equal(x.complete,true);
});
test('App Script uses per-recipient DSN blocks, not other recipient errors',()=>{
 const extra='Final-Recipient: rfc822; '+email+'\r\nAction: failed\r\nStatus: 5.2.2\r\n';
 const r=runtime([dsn({recipient:'other@example.invalid',status:'5.1.1',extra})]);assert.equal(query(r).results[0].smtpCode,'5.2.2');
});
test('No bounce, older than lookback or unavailable Gmail never imply delivery',()=>{
 let r=runtime();let x=query(r).results[0];assert.equal(x.state,'unconfirmed');assert.equal(x.complete,true);
 r=runtime([],{searchFail:true});x=query(r).results[0];assert.equal(x.state,'unconfirmed');assert.equal(x.complete,false);
 r=runtime();x=query(r,[{...event,sentAt:new Date(now-31*86400000).toISOString()}]).results[0];assert.equal(x.complete,false);assert.equal(r.reads(),0);
});
test('Both email modes produce smaller header and stable trace; retry deduplicates; existing old sent remains untracked',()=>{
 const r=runtime();
 // Minimal PNG with required magic, end bytes. MailApp is mocked so no real mail can be sent.
 const png=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82]),Buffer.alloc(45),Buffer.from([0,0,0,0,73,69,78,68,174,66,96,130])]).toString('base64');
 const body={token:'test-only',eventId:id,mode:'activation',email,customerName:'TEST',items:[{warrantyNumber:'TEST-LM001',brand:'TEST',productName:'Watch',sku:'TEST',purchaseDate:'20/12/2026',expiryDate:'20/12/2028',warrantyMonths:24,cardPngBase64:png}]};
 let res=r.post(body);assert.equal(res.status,'sent');assert.equal(res.trackingVersion,1);assert.match(r.last().subject,/LMW-A{24}/);assert.match(r.last().htmlBody,/width="108" height="108"/);assert.match(r.last().htmlBody,/Kính gửi Quý Khách hàng/);assert.equal(r.last().attachments.length,1);
 res=r.post(body);assert.equal(res.status,'already_sent');assert.equal(res.trackingVersion,1);assert.equal(r.sends(),1);
 res=r.post({...body,eventId:other,mode:'resend'});assert.equal(res.status,'sent');assert.match(r.last().subject,/Gửi lại thẻ/);assert.equal(r.sends(),2);
 const old='c'.repeat(64);r.props.set('MAIL_EVENT_'+old,'sent:'+now);res=r.post({...body,eventId:old});assert.equal(res.status,'already_sent');assert.equal(res.trackingVersion,undefined);assert.equal(r.sends(),2);
});
test('Backend preserves transport acknowledgement and validates only matched tracked DSN results',async()=>{
 const response={status:'delivery_checked',results:[{eventId:id,state:'invalid_recipient',smtpCode:'5.1.1',bounceAt,checkedAt,complete:true}]};
 let requests=0;const results=await fetchDeliveryStatuses([job],{env,now,fetcher:async(_,opts)=>{requests++;const p=JSON.parse(opts.body);assert.equal(p.action,'delivery_status');assert.equal(p.events[0].eventId,id);assert.equal(p.items,undefined);return {ok:true,json:async()=>response};}});
 assert.equal(requests,1);const observed=results.get(id),merged=mergeDeliveryObservation(job,observed,checkedAt);
 assert.equal(merged.status,'sent');assert.equal(deliveryView(merged).deliveryState,'invalid_recipient');assert.equal(shouldCheckDelivery(merged,now),false);
 assert.equal(mergeDeliveryObservation(merged,{state:'unconfirmed',scan:'checked',checkedAt},checkedAt),undefined);
 assert.equal(validateDeliveryResult({...response.results[0],eventId:other},event,now),null);
 assert.equal(validateDeliveryResult({...response.results[0],smtpCode:'5.2.2'},event,now),null);
 assert.equal(validateDeliveryResult({...response.results[0],bounceAt:new Date(now-3600000).toISOString()},event,now),null);
});
test('Legacy sender and unknown responses are compatible; throttling and preview never query',async()=>{
 assert.equal(deliveryView({...job,trackingVersion:undefined}).deliveryScan,'legacy');
 assert.equal(shouldCheckDelivery({...job,trackingVersion:undefined},now),false);
 assert.equal(shouldCheckDelivery({...job,deliveryAttemptAt:checkedAt},now+1000),false);
 assert.equal(shouldCheckDelivery({...job,sentAt:new Date(now-31*86400000).toISOString()},now),false);
 assert.equal((await fetchDeliveryStatuses([job],{env:{...env,VERCEL_ENV:'preview'},now,fetcher:()=>assert.fail('preview must not query mailbox')})).size,0);
 const result=await fetchDeliveryStatuses([job],{env,now,fetcher:async()=>({ok:true,json:async()=>({status:'invalid_data'})})});
 assert.equal(result.size,0);assert.equal(mergeDeliveryObservation(job,result.get(id),checkedAt).deliveryScan,'unavailable');
});
test('Acknowledgement records tracking only for the upgraded sender, not the old Apps Script',async()=>{
 const entries=[{email,name:'TEST',model:{},item:{}}],args={job:{id,mode:'activation'},entries,env,render:async()=>Buffer.from('test')};
 let x=await postMail({...args,fetcher:async()=>({ok:true,json:async()=>({status:'sent',trackingVersion:1})})});assert.equal(x.trackingVersion,1);assert.equal(x.deliveryState,'unconfirmed');
 x=await postMail({...args,fetcher:async()=>({ok:true,json:async()=>({status:'sent'})})});assert.equal(x.trackingVersion,undefined);assert.equal(x.status,'sent');
});
test('Master OFF blocks four send modes but preserves subordinate settings; status reads do not send',()=>{
 const prod={...env,WARRANTY_EMAIL_ENABLED:'true'};
 const r=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
 let p={enabled:true,revision:r(1)};p=changeEmailPolicy(p,'manual_activation',true,r(2),checkedAt,'test');p=changeEmailPolicy(p,'manual_resend',true,r(3),checkedAt,'test');
 const a=automaticEmailPolicy(p,prod);p=changeEmailPolicy(p,'master',false,r(4),checkedAt,'test');const off=automaticEmailPolicy(p,prod);
 for(const k of EMAIL_CHANNELS){assert.equal(off.channels[k].configured,true);assert.equal(off.channels[k].enabled,false);assert.equal(markerAllowed({mode:k==='manual_resend'?'resend':'activation',sendChannel:k,policyRevision:a.channels[k].revision},off),false);}
 p=changeEmailPolicy(p,'master',true,r(5),checkedAt,'test');for(const k of EMAIL_CHANNELS)assert.equal(automaticEmailPolicy(p,prod).channels[k].enabled,true);
});
