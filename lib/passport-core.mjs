import {createHmac,timingSafeEqual} from 'node:crypto';
const clean=v=>String(v??'').trim();
const email=v=>clean(v).toLowerCase();
export const mac=(secret,value)=>createHmac('sha256',secret).update(value).digest('base64url');
const equal=(a,b)=>{const aa=Buffer.from(clean(a)),bb=Buffer.from(clean(b));return aa.length===bb.length&&timingSafeEqual(aa,bb);};
export function checkProxy(rawUrl,secret,shop,now=Date.now()){
 if(!secret||!shop)return null;const u=new URL(rawUrl,'https://proxy.invalid'),p=u.searchParams,values=new Map();
 if(p.getAll('signature').length!==1)return null;const sig=p.get('signature');
 for(const [k,v] of p){if(k==='signature')continue;if(!values.has(k))values.set(k,[]);values.get(k).push(v);}
 if([...values.values()].some(v=>v.length!==1))return null;
 for(const k of ['shop','logged_in_customer_id','timestamp','path_prefix'])if(values.get(k)?.length!==1)return null;
 const signed=[...values].map(([k,v])=>k+'='+v.join(',')).sort().join('');
 const expected=createHmac('sha256',secret).update(signed).digest('hex');
 const stamp=Number(p.get('timestamp'));if(!equal(sig,expected)||p.get('shop')!==shop||p.get('path_prefix')!=='/apps/app-proxy'||!Number.isSafeInteger(stamp)||Math.abs(now/1000-stamp)>300)return null;
 const customerId=p.get('logged_in_customer_id');if(customerId&&!/^\d{1,25}$/.test(customerId))return null;
 return {shop,customerId,params:p};
}
export function issueCsrf(actor,secret,now=Date.now()){const exp=Math.floor(now/1000)+600;return exp+'.'+mac(secret,'csrf|'+actor.shop+'|'+actor.customerId+'|'+exp);}
export function checkCsrf(token,actor,secret,now=Date.now()){const [exp,sig,...other]=clean(token).split('.');const seconds=Number(exp);return !other.length&&/^\d{10}$/.test(exp||'')&&seconds>=Math.floor(now/1000)&&seconds<=Math.floor(now/1000)+600&&equal(sig,mac(secret,'csrf|'+actor.shop+'|'+actor.customerId+'|'+exp));}
export function dateOnly(v){const s=clean(v);if(!/^\d{4}-\d{2}-\d{2}$/.test(s))return '';const d=new Date(s+'T00:00:00Z');return Number.isFinite(+d)&&d.toISOString().slice(0,10)===s?s:'';}
export function addMonths(v,n){if(!dateOnly(v)||!Number.isInteger(n)||n<=0||n>120)return '';const [y,m,d]=v.split('-').map(Number),t=new Date(Date.UTC(y,m-1+n,1));t.setUTCDate(Math.min(d,new Date(Date.UTC(t.getUTCFullYear(),t.getUTCMonth()+1,0)).getUTCDate()));return t.toISOString().slice(0,10);}
export function owns(r,actor){if(!r||!actor.customerId||!actor.email)return false;return (!r.shopify_customer_id||String(r.shopify_customer_id)===actor.customerId)&&email(r.customer_email)===email(actor.email);}
export function tokenFor(code,secret){const data=Buffer.from(clean(code),'utf8').toString('base64url');return data+mac(secret,'verify|'+data);}
export function codeFor(token,secret){if(!/^[A-Za-z0-9_-]{45,512}$/.test(clean(token)))return '';const data=token.slice(0,-43),sig=token.slice(-43);if(!equal(sig,mac(secret,'verify|'+data)))return '';const code=Buffer.from(data,'base64url').toString('utf8');return /^[A-Za-z0-9_-]{6,100}$/.test(code)?code:'';}
export function viewRecord(r,code,secret){const months=Number(r.warranty_period),start=dateOnly(r.purchase_date),phone=clean(r.customer_phone);const period=Number.isInteger(months)&&months>0&&months<=120?months:null;return {warrantyNumber:code,status:r.status,brand:clean(r.brand),sku:clean(r.sku),productName:clean(r.product_name),customerName:clean(r.customer_name),phoneMasked:phone.length>4?'•••• '+phone.slice(-4):'—',purchaseDate:start,warrantyPeriod:period,warrantyExpiresOn:period?addMonths(start,period):'',activatedAt:clean(r.activated_at),...(r.status==='activated'&&/^[A-Za-z0-9_-]{6,100}$/.test(code)?{verificationUrl:'/apps/app-proxy/warranty?action=verify&t='+tokenFor(code,secret)}:{})};}
export function applyActivation(root,code,actor,now){const r=root?.warranties?.[code];if(!owns(r,actor)||!['pending','activated'].includes(r.status))return;const c=root.customers?.[r.customer_id],p=c?.purchases?.[r.purchase_id];if(!p||clean(p.warranty_number)!==code||email(c.email)!==email(actor.email)||!dateOnly(r.purchase_date)||p.purchase_date!==r.purchase_date)return;if(r.status==='activated')return root;if(p.warranty_status!=='pending')return;const period=Number(r.warranty_period);if(!addMonths(r.purchase_date,period))return;r.status='activated';r.activated_at=now;r.activation_method='shopify_signed_app_proxy';r.verified_email=actor.email;r.shopify_customer_id=actor.customerId;p.warranty_status='activated';p.activated_at=now;p.activation_method='shopify_signed_app_proxy';p.verified_email=actor.email;c.updated_at=now;return root;}
