import {createHash} from 'node:crypto';
export const PENDING_PATH='_warranty_email_pending';
export const LEDGER_PATH='_warranty_email_delivery_v1';
export const hash=(...parts)=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const s=v=>String(v??'').trim();
export const cleanEmail=v=>s(v).toLowerCase();
const validEmail=v=>v.length<=254&&/^[^@\s,;<>"]+@[^@\s,;<>"]+\.[^@\s,;<>"]+$/.test(v);
export const liveEmailEnabled=(env=process.env)=>env.VERCEL_ENV==='production'&&env.WARRANTY_EMAIL_ENABLED==='true';
export const AUTO_EMAIL_PATH='_warranty_admin_control/automatic_email';
export const mailConfigured=(env=process.env)=>/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(env.WARRANTY_EMAIL_URL||'')&&Boolean(env.WARRANTY_EMAIL_TOKEN);
export const mailReady=(env=process.env)=>liveEmailEnabled(env)&&mailConfigured(env);
export const EMAIL_CHANNELS=Object.freeze(['auto_admin','auto_customer','manual_activation','manual_resend']);
const validRevision=v=>typeof v==='string'&&/^[a-f0-9-]{36}$/.test(v);
export function storedEmailPolicy(raw){
  const revision=validRevision(raw?.revision)?raw.revision:'';
  const configured=raw?.enabled===true&&!!revision;
  const legacy=!raw?.channels;
  const channels=Object.fromEntries(EMAIL_CHANNELS.map(key=>{
    const old=raw?.channels?.[key];
    // Preserve the Owner's previous choice for both automatic channels.
    // The newly introduced manual permissions always start disabled.
    if(legacy)return [key,{enabled:configured&&key.startsWith('auto_'),revision}];
    return [key,{enabled:old?.enabled===true&&validRevision(old.revision),revision:validRevision(old?.revision)?old.revision:''}];
  }));
  return {enabled:configured,revision,channels,legacy};
}
export function automaticEmailPolicy(raw,env=process.env){
  const saved=storedEmailPolicy(raw),ready=mailReady(env);
  const channels=Object.fromEntries(EMAIL_CHANNELS.map(key=>{
    const c=saved.channels[key];
    return [key,{configured:c.enabled,enabled:ready&&saved.enabled&&c.enabled,revision:saved.revision&&c.revision?hash('email-permission',saved.revision,key,c.revision):''}];
  }));
  return {enabled:saved.enabled&&ready,configured:saved.enabled,ready,revision:saved.revision,legacy:saved.legacy,channels,updatedAt:raw?.updated_at||'',updatedBy:raw?.updated_by||''};
}
export function changeEmailPolicy(raw,channel,enabled,revision,updatedAt,updatedBy){
  if(!['master',...EMAIL_CHANNELS].includes(channel)||typeof enabled!=='boolean'||!validRevision(revision))throw Error('Invalid email policy');
  const saved=storedEmailPolicy(raw);
  if(channel==='master'){
    if(saved.enabled===enabled&&saved.revision&&!saved.legacy)return;
    saved.enabled=enabled;saved.revision=revision;
  }else{
    if(saved.channels[channel].enabled===enabled&&saved.channels[channel].revision&&!saved.legacy)return;
    saved.channels[channel]={enabled,revision};
    if(!saved.revision)saved.revision=revision;
  }
  // Materialize independent revisions for choices inherited from the old control.
  for(const key of EMAIL_CHANNELS)if(!saved.channels[key].revision)saved.channels[key].revision=revision;
  return {enabled:saved.enabled,revision:saved.revision,channels:saved.channels,updated_at:updatedAt,updated_by:updatedBy};
}
export const channelForMode=mode=>mode==='activation'?'manual_activation':mode==='resend'?'manual_resend':null;
export function permissionAllowed(policy,channel,revision){
  const c=policy?.channels?.[channel];
  return EMAIL_CHANNELS.includes(channel)&&!!c?.enabled&&!!revision&&revision===c.revision;
}
export function automaticMarkerAllowed(marker,policy){
  if(!marker||marker.mode!=='activation')return false;
  const channel=marker.sendChannel||(marker.actor==='customer'?'auto_customer':'auto_admin');
  if(!['auto_admin','auto_customer'].includes(channel))return false;
  if(marker.policyRevision)return permissionAllowed(policy,channel,marker.policyRevision);
  // Existing automatic jobs from the former single-switch release are valid
  // only until the Owner makes the first granular policy change.
  return !!policy?.legacy&&!!policy?.channels?.[channel]?.enabled&&!!marker.autoRevision&&marker.autoRevision===policy.revision;
}
export function markerAllowed(marker,policy,override){
  if(!marker)return false;
  if(override)return override.channel===channelForMode(marker.mode)&&permissionAllowed(policy,override.channel,override.revision);
  if(marker.sendChannel?.startsWith('manual_'))return marker.sendChannel===channelForMode(marker.mode)&&permissionAllowed(policy,marker.sendChannel,marker.policyRevision);
  return automaticMarkerAllowed(marker,policy);
}
export const purchaseKey=(customerId,purchaseId)=>hash('purchase',s(customerId),s(purchaseId));
export function activationMarker(w,{trusted=true,actor='customer',autoRevision='',sendChannel='',policyRevision=''}={}){
  if(!w?.customer_id||!w?.purchase_id||!w?.warranty_number||w.status!=='activated')return null;
  const purchase=purchaseKey(w.customer_id,w.purchase_id);
  const id=hash('activation',purchase);
  return {id,purchase,code:s(w.warranty_number),customerId:s(w.customer_id),purchaseId:s(w.purchase_id),
    expectedEmail:cleanEmail(w.customer_email),trusted:!!trusted,...(autoRevision?{autoRevision}:{}),...(sendChannel&&policyRevision?{sendChannel,policyRevision}:{}),mode:'activation',actor:s(actor).slice(0,200),createdAt:new Date().toISOString()};
}
export function resendMarker(w,expectedEmail,requestId,actor){
  const m=activationMarker(w,{actor});
  if(!m||!validEmail(cleanEmail(expectedEmail))||cleanEmail(expectedEmail)!==m.expectedEmail||
    !/^[A-Za-z0-9_-]{16,100}$/.test(s(requestId)))return null;
  return {...m,id:hash('resend',m.purchase,requestId),mode:'resend'};
}
export function manualMarker(w,expectedEmail,requestId,actor,mode,revision){
  const channel=channelForMode(mode);
  if(!channel||!revision)return null;
  const base=resendMarker(w,expectedEmail,requestId,actor);
  if(!base)return null;
  return {...base,id:mode==='resend'?base.id:hash('manual_activation',base.purchase,requestId),mode,sendChannel:channel,policyRevision:revision};
}
const dateOnly=v=>{const d=s(v);if(!/^\d{4}-\d{2}-\d{2}$/.test(d))return '';const dt=new Date(d+'T00:00:00Z');return Number.isFinite(+dt)&&dt.toISOString().slice(0,10)===d?d:'';};
const display=d=>d?d.split('-').reverse().join('/'):'—';
const addMonths=(d,n)=>{const [y,m,day]=d.split('-').map(Number),t=new Date(Date.UTC(y,m-1+n,1));t.setUTCDate(Math.min(day,new Date(Date.UTC(t.getUTCFullYear(),t.getUTCMonth()+1,0)).getUTCDate()));return t.toISOString().slice(0,10);};
const todayVN=d=>{const parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Ho_Chi_Minh',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(d);const g=t=>parts.find(p=>p.type===t)?.value;return g('year')+'-'+g('month')+'-'+g('day');};
const days=(a,b)=>Math.round((Date.parse(b+'T00:00:00Z')-Date.parse(a+'T00:00:00Z'))/86400000);
const critical=(m,w,c,p)=>w&&c&&p&&w.status==='activated'&&p.warranty_status==='activated'&&
  s(w.warranty_number)===m.code&&s(w.customer_id)===m.customerId&&s(w.purchase_id)===m.purchaseId&&
  s(p.warranty_number)===m.code&&s(w.sku).toUpperCase()===s(p.sku).toUpperCase()&&
  s(w.purchase_date)===s(p.purchase_date)&&s(w.brand).toUpperCase()===s(p.brand).toUpperCase();
export function validateRecipient(m,w,c,p,indexEmail,indexPhone,now=new Date()){
  const fail=status=>({ok:false,status});
  if(!m.trusted)return fail('contact_review');
  if(!critical(m,w,c,p))return fail('record_changed');
  const email=cleanEmail(w.customer_email);
  if(!email)return fail('missing_email');
  if(!validEmail(email)||email!==m.expectedEmail||email!==cleanEmail(c.email)||
    (indexEmail&&s(indexEmail)!==m.customerId)||(indexPhone&&s(indexPhone)!==m.customerId)||
    (w.customer_phone&&c.phone&&s(w.customer_phone).replace(/[^+\d]/g,'')!==s(c.phone).replace(/[^+\d]/g,'')))return fail('contact_review');
  const purchaseDate=dateOnly(w.purchase_date),months=Number(w.warranty_period||p.warranty_period);
  const name=s(w.customer_name).toLocaleUpperCase('vi-VN'),product=s(w.product_name||p.product_name),sku=s(w.sku),brand=s(w.brand);
  if(!purchaseDate||![24,48].includes(months)||Number(p.warranty_period||months)!==months||!name||!product||!sku||!brand||
    [name,product,sku,brand,m.code].some(x=>x.length>200))return fail('record_review');
  if(w.customer_name_match_blocked&&m.mode==='activation'&&m.actor==='customer')return fail('contact_review');
  const expiry=addMonths(purchaseDate,months);
  const today=todayVN(now),remaining=Math.max(0,days(today,expiry)),duration=days(purchaseDate,expiry);
  const activatedAt=new Date(w.activated_at||p.activated_at||'');
  const ph=s(w.customer_phone).replace(/[^+\d]/g,'');
  const model={number:m.code,brand,sku,product,owner:name,phoneMasked:ph.length>4?'•••• '+ph.slice(-4):'—',
    start:display(purchaseDate),end:display(expiry),period:months+' tháng',
    activation:Number.isFinite(+activatedAt)?display(todayVN(activatedAt)):'—',
    state:today<purchaseDate?'future':today>expiry?'expired':'active',remaining,ratio:duration>0?Math.max(0,Math.min(1,remaining/duration)):null};
  return {ok:true,email,name,model,item:{warrantyNumber:m.code,brand,productName:product,sku,purchaseDate:model.start,expiryDate:model.end,warrantyMonths:months}};
}
export function groupMarkers(entries,max=2){
  const groups=new Map();
  for(const {marker:m,validated:v} of entries){
    const k=hash('group',m.customerId,v.email,v.name,m.mode);
    const arr=groups.get(k)||[];arr.push(m);groups.set(k,arr);
  }
  return [...groups.values()].flatMap(arr=>{arr.sort((a,b)=>a.id.localeCompare(b.id));const parts=[];for(let i=0;i<arr.length;i+=max)parts.push(arr.slice(i,i+max));return parts;});
}
// Firebase transaction callback: unique activation/resend marker claims and immutable group IDs.
// Separate ledger from pending markers so a concurrent activation cannot reset a delivery.
export function reserveGroup(ledger,markers,now){
  const root=ledger||{};
  root.claims??={};root.jobs??={};root.byPurchase??={};root.blocked??={};
  const unique=markers.filter(m=>!root.claims[m.id]&&!root.blocked[m.id]);
  if(!unique.length)return {root:undefined,id:null};
  const id=hash('mail',...unique.map(m=>m.id).sort());
  const job={id,mode:unique[0].mode,markers:unique,status:'queued',createdAt:now,attempts:0,actor:unique[0].actor};
  root.jobs[id]=job;
  for(const m of unique){root.claims[m.id]=id;root.byPurchase[m.purchase]??={};root.byPurchase[m.purchase][id]=true;}
  return {root,id};
}
// RTDB can invoke a transaction callback with null before its local cache
// contains an existing record. Keep a value listener alive through the
// transaction so a conditional update does not abort on that initial null.
export async function transactionWithLoadedValue(ref,transition){
  const listener=()=>{};
  ref.on('value',listener,()=>{});
  try{
    await ref.once('value');
    return await ref.transaction(transition,undefined,false);
  }finally{ref.off('value',listener);}
}
export function claimQueuedJob(job,startedAt){
  if(!job||!['queued','retryable'].includes(job.status))return;
  return {...job,status:'processing',startedAt,attempts:(job.attempts||0)+1,reason:''};
}
export function classifyResponse(status){
  if(status==='sent'||status==='already_sent')return 'sent';
  if(['busy','quota_exceeded','unauthorized','invalid_data','invalid_request','missing_png','invalid_png','duplicate_card','too_large'].includes(status))return 'retryable';
  return 'needs_review';
}
export async function postMail({job,entries,render,fetcher=fetch,env=process.env,beforeSend=async()=>true}){
  const {WARRANTY_EMAIL_URL:url,WARRANTY_EMAIL_TOKEN:token}=env;
  const safeUrl=u=>typeof u==='string'&&/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(u);
  if(!safeUrl(url)||!token)return {status:'retryable',reason:'mail_config_missing'};
  if(!entries.length||entries.some(v=>v.email!==entries[0].email||v.name!==entries[0].name))return {status:'contact_review',reason:'recipient_mismatch'};
  let bytes=0,items=[];
  try{
    for(const v of entries){
      const png=await render(v.model);bytes+=Math.ceil(png.length/3)*3;
      if(bytes>12*1024*1024)return {status:'retryable',reason:'too_large'};
      items.push({...v.item,cardPngBase64:png.toString('base64')});
    }
  }catch{return {status:'retryable',reason:'render_failed'};}
  try{if(!await beforeSend())return {status:'retryable',reason:'automatic_paused'};}catch{return {status:'retryable',reason:'automatic_paused'};}
  try{
    const r=await fetcher(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token,eventId:job.id,mode:job.mode,email:entries[0].email,customerName:entries[0].name,items}),redirect:'follow',signal:AbortSignal.timeout(18000)});
    if(!r.ok)return {status:'needs_review',reason:'mail_http_error'};
    const result=await r.json(),status=result.status;
    return {status:classifyResponse(status),...(classifyResponse(status)==='sent'&&result.trackingVersion===1?{trackingVersion:1,deliveryState:'unconfirmed',deliveryScan:'pending'}:{}),reason:['sent','already_sent','busy','quota_exceeded','unauthorized','invalid_data','invalid_request','missing_png','invalid_png','duplicate_card','too_large','needs_review'].includes(status)?status:'unknown_response'};
  }catch{return {status:'needs_review',reason:'mail_response_uncertain'};}
}
