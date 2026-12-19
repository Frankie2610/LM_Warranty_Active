import {db} from './firebase.js';
import {safeKey,normalizePhone,normalizeWarranty} from './utils.js';
import {waitUntil} from '@vercel/functions';
import {httpError} from './http.js';
import {PENDING_PATH,LEDGER_PATH,mailReady,AUTO_EMAIL_PATH,automaticEmailPolicy,markerAllowed,channelForMode,manualMarker,purchaseKey,activationMarker,validateRecipient,groupMarkers,reserveGroup,postMail,hash,cleanEmail,transactionWithLoadedValue,claimQueuedJob} from './warranty-email-core.mjs';
import {deliveryView,shouldCheckDelivery,fetchDeliveryStatuses,mergeDeliveryObservation} from './warranty-delivery.mjs';
const now=()=>new Date().toISOString();
const val=async path=>(await db.ref(path).get()).val();
const ledger=()=>db.ref(LEDGER_PATH);
const maxProcessingAge=180000;
async function currentAutoPolicy(){
  if(!mailReady())return {enabled:false};
  try{return automaticEmailPolicy(await val(AUTO_EMAIL_PATH));}catch{return {enabled:false};}
}
async function allowedToSend(markers,override=null){
  const policy=await currentAutoPolicy();
  return !!markers?.length&&markers.every(m=>markerAllowed(m,policy,override));
}
async function requireManualPermission(mode){
  const channel=channelForMode(mode),policy=await currentAutoPolicy(),p=channel&&policy.channels?.[channel];
  if(!p?.enabled||!p.revision)throw httpError(403,"Quyền gửi email này chưa được bật.");
  return {channel,revision:p.revision};
}
function enabled(){if(!mailReady())throw httpError(503,'Chức năng email bảo hành chưa được bật.');}
function codeOf(code){const v=normalizeWarranty(code);if(!/^[A-Z0-9_-]{6,100}$/.test(v))throw httpError(400,'Số bảo hành không hợp lệ.');return v;}
async function loadValidated(m){
  const [w,c]=await Promise.all([val('warranties/'+m.code),val('customers/'+m.customerId)]);
  const p=c?.purchases?.[m.purchaseId];
  const [ei,pi]=await Promise.all([w?.customer_email?val('customer_lookup/by_email/'+safeKey(w.customer_email.trim().toLowerCase())):null,w?.customer_phone?val('customer_lookup/by_phone/'+safeKey(normalizePhone(w.customer_phone))):null]);
  return validateRecipient(m,w,c,p,ei,pi);
}
async function blockMarker(m,status){
  await ledger().transaction(root=>{
    root??={};root.claims??={};root.blocked??={};root.byPurchase??={};
    if(root.claims[m.id]||root.blocked[m.id])return;
    root.blocked[m.id]={id:m.id,status,createdAt:now(),code:m.code,mode:m.mode,actor:m.actor,email:m.expectedEmail};
    root.byPurchase[m.purchase]??={};root.byPurchase[m.purchase][m.id]=true;return root;
  },undefined,false);
}
async function reserve(markers){
  let id=null;
  await ledger().transaction(root=>{const r=reserveGroup(root,markers,now());id=r.id;return r.root;},undefined,false);
  return id;
}
async function runJob(id,override=null){
  const ref=ledger().child('jobs/'+id);
  if(!mailReady())return;
  if(!await allowedToSend((await ref.get()).val()?.markers,override)){
    await transactionWithLoadedValue(ref,j=>['queued','retryable'].includes(j?.status)?{...j,status:'retryable',reason:'automatic_paused',finishedAt:now()}:undefined);
    return;
  }
  let tx;
  try{tx=await transactionWithLoadedValue(ref,j=>claimQueuedJob(j,now()));}
  catch{
    // No outbound send was attempted. Preserve a safe manual retry state.
    try{await transactionWithLoadedValue(ref,j=>['queued','retryable'].includes(j?.status)?{...j,status:'retryable',reason:'queue_claim_failed',finishedAt:now()}:undefined);}catch{}
    return;
  }
  if(!tx.committed)return;
  const j=tx.snapshot.val();
  let outcome;
  try{
    const current=await Promise.all(j.markers.map(loadValidated));
    const bad=current.find(x=>!x.ok);
    if(bad)outcome={status:bad.status,reason:'record_or_contact_changed'};
    else {
      const {renderStoredCard}=await import('./warranty-card.mjs');
      outcome=await postMail({job:j,entries:current,render:renderStoredCard,beforeSend:()=>allowedToSend(j.markers,override)});
    }
  }catch{outcome={status:'needs_review',reason:'dispatch_uncertain'};}
  if(outcome.status==='retryable'&&outcome.reason==='too_large'&&j.markers.length>1){
    // The sender has explicitly rejected size before any email was sent.
    // Replace this job with stable one-card jobs in one ledger transaction.
    const children=j.markers.map(m=>({m,id:hash('split',j.id,m.id)}));
    const split=await transactionWithLoadedValue(ledger(),root=>{
      const parent=root?.jobs?.[id];
      if(!parent||parent.status!=='processing')return;
      parent.status='split';parent.finishedAt=now();parent.reason='too_large';
      for(const {m,id:child} of children){
        root.jobs[child]={id:child,mode:j.mode,markers:[m],status:'queued',createdAt:now(),attempts:0,actor:j.actor};
        root.claims[m.id]=child;
        root.byPurchase[m.purchase][child]=true;
      }
      return root;
    });
    if(split.committed)await Promise.allSettled(children.map(c=>runJob(c.id,override)));
    return;
  }
  await ref.update({...outcome,finishedAt:now(),...(outcome.status==='sent'?{sentAt:now(),email:j.markers[0].expectedEmail}:{})});
}
async function processMarkers(markers,override=null){
  if(!mailReady())return;
  const policy=await currentAutoPolicy();markers=markers.filter(m=>markerAllowed(m,policy,override));
  // First reserve every job in durable storage. Only then begin external side effects.
  const entries=[];
  for(const m of markers){if(!m)continue;const v=await loadValidated(m);if(v.ok)entries.push({marker:m,validated:v});else await blockMarker(m,v.status);}
  const ids=[];
  for(const group of groupMarkers(entries)){const id=await reserve(group);if(id)ids.push(id);}
  // Bound concurrency. Queued jobs survive invocation timeout and can be processed by Admin.
  for(let i=0;i<ids.length;i+=2)await Promise.allSettled(ids.slice(i,i+2).map(id=>runJob(id,override)));
}
export function scheduleMarkers(markers){
  if(!mailReady()||!markers?.length)return;
  // waitUntil extends the current function lifetime; all errors are isolated from warranty writes.
  try{waitUntil(processMarkers(markers).catch(()=>{}));}catch{ /* pending markers remain in storage */ }
}
export async function emailStatus(code,{checkDelivery=false}={}){
  const w=await val('warranties/'+codeOf(code));if(!w||!w.customer_id||!w.purchase_id)throw httpError(404,'Không tìm thấy hồ sơ bảo hành.');
  const p=purchaseKey(w.customer_id,w.purchase_id);
  const ids=Object.keys(await val(LEDGER_PATH+'/byPurchase/'+p)||{});
  const history=(await Promise.all(ids.map(async id=>{
    const j=await val(LEDGER_PATH+'/jobs/'+id);if(j)return {id,...deliveryView(j),mode:j.mode,status:j.status==='processing'&&Date.now()-Date.parse(j.startedAt)>maxProcessingAge?'needs_review':j.status,
      email:j.email||j.markers?.find(m=>m.purchase===p)?.expectedEmail||'',cardCount:j.markers?.length||1,channel:j.markers?.[0]?.sendChannel||'',actor:j.actor,attempts:j.attempts||0,createdAt:j.createdAt,sentAt:j.sentAt||'',reason:j.reason||''};
    return await val(LEDGER_PATH+'/blocked/'+id);
  }))).filter(Boolean).sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
  const activation=activationMarker(w);
  const pending=activation?await val(PENDING_PATH+'/'+activation.id):null;
  if(pending&&!await val(LEDGER_PATH+'/claims/'+pending.id)&&!await val(LEDGER_PATH+'/blocked/'+pending.id))history.push({id:pending.id,status:'pending',mode:'activation',cardCount:1,channel:pending.sendChannel||'',email:pending.expectedEmail,actor:pending.actor,createdAt:pending.createdAt});
  history.sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
  // Check the sender mailbox only for traceable acknowledged submissions.
  // Read checks cannot call the send path and remain available with master OFF.
  if(checkDelivery&&process.env.VERCEL_ENV==='production'){
    const attemptAt=now(),stamp=Date.parse(attemptAt);
    const due=history.filter(j=>shouldCheckDelivery(j,stamp)).slice(0,8);
    if(due.length){
      const observations=await fetchDeliveryStatuses(due,{now:stamp});
      await Promise.allSettled(due.map(async j=>{
        const ref=ledger().child('jobs/'+j.id);
        const tx=await transactionWithLoadedValue(ref,current=>{
          if(current?.id!==j.id||cleanEmail(current.email)!==cleanEmail(j.email)||current.sentAt!==j.sentAt)return;
          return mergeDeliveryObservation(current,observations.get(j.id),attemptAt);
        });
        if(tx.snapshot?.val())Object.assign(j,deliveryView(tx.snapshot.val()));
      }));
    }
  }
  const policy=await currentAutoPolicy();
  const permissions={activation:policy.channels?.manual_activation?.enabled===true,resend:policy.channels?.manual_resend?.enabled===true};
  return {enabled:permissions.activation||permissions.resend,serviceReady:mailReady(),masterEnabled:policy.enabled===true,permissions,email:w.customer_email||'',history,sentCount:history.filter(j=>j.status==='sent').length,
    lastSentAt:history.find(j=>j.status==='sent')?.sentAt||'',status:history[0]?.status||'not_sent'};
}
export async function adminEmailAction(body,actor){
  enabled();
  const code=codeOf(body.warrantyNumber),w=await val('warranties/'+code);
  if(!w||w.status!=='activated')throw httpError(409,'Phiếu chưa được kích hoạt.');
  if(cleanEmail(body.expectedEmail)!==cleanEmail(w.customer_email)||!cleanEmail(w.customer_email))throw httpError(409,'Email đã thay đổi. Vui lòng đối chiếu hồ sơ.');
  if(body.action==='send_confirmation'||body.action==='resend'){
    const mode=body.action==='send_confirmation'?'activation':'resend';
    const permission=await requireManualPermission(mode);
    const m=manualMarker(w,body.expectedEmail,body.requestId,actor,mode,permission.revision);
    if(!m)throw httpError(409,'Email hoặc yêu cầu không khớp. Vui lòng tải lại hồ sơ.');
    const existing=await val(LEDGER_PATH+'/claims/'+m.id);
    if(existing)return emailStatus(code);
    // Do not create a new event while the same kind of email is still queued.
    // A deliberate retry uses the existing immutable eventId.
    const status=await emailStatus(code),same=status.history.filter(j=>j.mode===mode);
    const latest=same[0];
    if(same.some(j=>j.status==='processing'))throw httpError(409,'Email cùng loại đang được xử lý. Vui lòng cập nhật trạng thái.');
    if(latest&&['pending','queued','retryable'].includes(latest.status))throw httpError(409,'Đã có yêu cầu gửi cùng loại. Vui lòng cập nhật và thử lại yêu cầu hiện có.');
    if(latest?.status==='needs_review'&&body.reviewAcknowledged!==true)throw httpError(409,'Cần kiểm tra thư đã gửi trước khi tạo yêu cầu gửi lại.');
    const v=await loadValidated(m);
    if(!v.ok)throw httpError(409,'Thông tin liên hệ cần đối chiếu trước khi gửi email.');
    const jid=await reserve([m]);if(jid)try{waitUntil(runJob(jid,permission).catch(()=>{}));}catch{}
    return emailStatus(code);
  }
  if(body.action==='retry'){
    const p=purchaseKey(w.customer_id,w.purchase_id);
    const id=String(body.eventId||'');if(!/^[a-f0-9]{64}$/.test(id))throw httpError(400,'Mã yêu cầu chưa hợp lệ.');
    const j=await val(LEDGER_PATH+'/jobs/'+id);
    if(j&&j.markers?.some(m=>m.purchase===p)){
      if(!['queued','retryable'].includes(j.status))throw httpError(409,'Yêu cầu cần đối chiếu thủ công, không tự động gửi lại.');
      if(body.mode&&body.mode!==j.mode)throw httpError(400,'Loại email không khớp.');
      const permission=await requireManualPermission(j.mode);
      // A grouped job contains cards for the same customer and email.
      if(j.markers.some(m=>m.mode!==j.mode||m.expectedEmail!==cleanEmail(w.customer_email)))throw httpError(409,'Yêu cầu chứa thông tin liên hệ khác. Vui lòng đối chiếu.');
      try{waitUntil(runJob(id,permission).catch(()=>{}));}catch{}
    }else{
      const m=await val(PENDING_PATH+'/'+id);
      if(!m||m.purchase!==p)throw httpError(404,'Không tìm thấy yêu cầu.');
      if(body.mode&&body.mode!==m.mode)throw httpError(400,'Loại email không khớp.');
      const permission=await requireManualPermission(m.mode);
      try{waitUntil(processMarkers([m],permission).catch(()=>{}));}catch{}
    }
    return emailStatus(code);
  }
  throw httpError(400,'Thao tác email không hợp lệ.');
}
