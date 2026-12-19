// Outbound submission and mailbox delivery are separate facts.
// Read-only bounce checks run on status refresh, even if sending is disabled.
import {mailConfigured,cleanEmail} from './warranty-email-core.mjs';
export const DELIVERY_CHECK_INTERVAL_MS=120000;
export const DELIVERY_LOOKBACK_MS=30*86400000;
export const isBounce=s=>s==='invalid_recipient'||s==='delivery_failed';
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&v.length<=40;
const eligibleId=id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id);
export function deliveryView(job){
  if(job?.status!=='sent')return {};
  return {
    trackingVersion:job.trackingVersion===1?1:0,
    deliveryState:isBounce(job.deliveryState)?job.deliveryState:'unconfirmed',
    deliveryScan:job.trackingVersion!==1?'legacy':job.deliveryScan||'pending',
    deliveryCheckedAt:job.deliveryCheckedAt||'',
    deliveryAttemptAt:job.deliveryAttemptAt||'',
    deliveryCode:job.deliveryCode||'',
    bounceAt:job.bounceAt||''
  };
}
export function shouldCheckDelivery(j,now=Date.now()){
  const sent=Date.parse(j?.sentAt||'');const last=Date.parse(j?.deliveryAttemptAt||'');
  return j?.status==='sent'&&j.trackingVersion===1&&eligibleId(j.id)&&!isBounce(j.deliveryState)&&
    Number.isFinite(sent)&&sent>=now-DELIVERY_LOOKBACK_MS&&sent<=now+5*60000&&
    (!Number.isFinite(last)||now-last>=DELIVERY_CHECK_INTERVAL_MS)&&!!cleanEmail(j.email);
}
export function validateDeliveryResult(raw,event,now=Date.now()){
  if(!raw||raw.eventId!==event.eventId||!iso(raw.checkedAt)||Math.abs(Date.parse(raw.checkedAt)-now)>5*60000)return null;
  const checkedAt=raw.checkedAt;
  if(raw.state==='unconfirmed'&&typeof raw.complete==='boolean')return {state:'unconfirmed',scan:raw.complete?'checked':'incomplete',checkedAt};
  if(!isBounce(raw.state)||raw.complete!==true||!iso(raw.bounceAt)||Date.parse(raw.bounceAt)<Date.parse(event.sentAt)-120000||Date.parse(raw.bounceAt)>now+5*60000||!(/^[45]\.\d{1,3}\.\d{1,3}$/).test(raw.smtpCode||''))return null;
  if((raw.state==='invalid_recipient')!==(raw.smtpCode==='5.1.1'))return null;
  return {state:raw.state,scan:'checked',checkedAt,smtpCode:raw.smtpCode,bounceAt:raw.bounceAt};
}
export function mergeDeliveryObservation(job,obs,attemptAt){
  // Compare indexed event and true sender acknowledgment. A late poll cannot
  // overwrite a recorded permanent failure, nor touch an unrelated job.
  if(job?.status!=='sent'||job.trackingVersion!==1||isBounce(job.deliveryState))return;
  if(Date.parse(job.deliveryAttemptAt||'')>Date.parse(attemptAt)&&!isBounce(obs?.state))return;
  const out={...job,deliveryAttemptAt:attemptAt};
  if(!obs)return {...out,deliveryScan:'unavailable'};
  return {...out,deliveryState:obs.state,deliveryScan:obs.scan,deliveryCheckedAt:obs.checkedAt,
    ...(isBounce(obs.state)?{deliveryCode:obs.smtpCode,bounceAt:obs.bounceAt}:{})};
}
export async function fetchDeliveryStatuses(jobs,{env=process.env,fetcher=fetch,now=Date.now()}={}){
  if(env.VERCEL_ENV!=='production'||!mailConfigured(env)||!jobs.length)return new Map();
  const events=jobs.filter(j=>shouldCheckDelivery(j,now)).slice(0,8).map(j=>({eventId:j.id,email:cleanEmail(j.email),sentAt:j.sentAt}));
  if(!events.length)return new Map();
  try{
    const response=await fetcher(env.WARRANTY_EMAIL_URL,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:env.WARRANTY_EMAIL_TOKEN,action:'delivery_status',events}),redirect:'follow',signal:AbortSignal.timeout(10000)});
    if(!response.ok)return new Map();
    const body=await response.json();
    if(body.status!=='delivery_checked'||!Array.isArray(body.results)||body.results.length>events.length)return new Map();
    const checked=new Map();
    for(const event of events){const hits=body.results.filter(v=>v?.eventId===event.eventId);if(hits.length!==1)continue;const result=validateDeliveryResult(hits[0],event,now);if(result)checked.set(event.eventId,result);}
    return checked;
  }catch{return new Map();}
}
