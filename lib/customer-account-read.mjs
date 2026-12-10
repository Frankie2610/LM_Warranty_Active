import { createHmac, timingSafeEqual } from 'node:crypto';
const s=v=>String(v??'').trim();
const normEmail=v=>s(v).toLowerCase();
const sku=v=>s(v).toUpperCase();
const fail=(status,message)=>Object.assign(Error(message),{status,publicMessage:message});
const keyValid=k=>/^[a-f0-9]{64}$/i.test(s(k));
const dateOnly=v=>{const d=s(v).slice(0,10);return /^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d?d:'';};
const safeId=v=>!!s(v)&&s(v).length<=128&&!/[.#$/\[\]]/.test(s(v));
const hmac=(key,msg)=>createHmac('sha256',key).update(msg).digest('hex');
export function verifyIdentity(body,key,now=Math.floor(Date.now()/1000)){
  if(!keyValid(key))throw fail(503,'Chưa cấu hình kết nối tài khoản.');
  const id=s(body?.id),email=normEmail(body?.email),issued=s(body?.issued),proof=s(body?.proof);
  if(!/^\d{1,25}$/.test(id)||!/^\S+@\S+\.\S+$/.test(email)||email.length>254||email.includes('|')||!/^\d{10}$/.test(issued)||!/^([a-f0-9]{64})$/i.test(proof)||Number(issued)>now+60||now-Number(issued)>600)throw fail(401,'Phiên xác thực đã hết hạn. Vui lòng tải lại trang.');
  const expected=hmac(key,`lm-customer-read-v1|${id}|${email}|${issued}`);
  if(!timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(proof,'hex')))throw fail(401,'Không xác minh được tài khoản.');
  return {id,email};
}
export const recordId=(key,email,code)=>hmac(key,JSON.stringify(['lm-record-v1',normEmail(email),s(code)]));
export function mapOrders(state,email,detectBrand=()=> ''){
  if(!state?.orders||typeof state.orders!=='object')throw fail(503,'Nguồn lịch sử mua hàng chưa khả dụng.');
  return indexOrders(state,detectBrand).get(email)||[];
}
export function indexOrders(state,detectBrand=()=> ''){
  if(!state?.orders||typeof state.orders!=='object')throw fail(503,'Nguồn lịch sử mua hàng chưa khả dụng.');
  const byEmail=new Map(),seen=new Set();
  for(const o of Object.values(state.orders)){
    const email=normEmail(o?.Email);
    if(!email||!Array.isArray(o?.items))continue;
    const order=s(o.name),id=s(o.Id)||order,date=dateOnly(o['Created at']);
    const identity=JSON.stringify([email,id]);
    if(!order||!id||seen.has(identity))continue;seen.add(identity);
    const groups=new Map();
    for(const line of o.items){
      if(!line)continue;const code=sku(line.sku),title=s(line.name)||code||'Sản phẩm',qty=Number(line.quantity);
      if(!Number.isSafeInteger(qty)||qty<1||qty>1000)continue;
      const k=code?'sku:'+code:'name:'+title.toLowerCase(),prev=groups.get(k);
      if(prev){prev.quantity+=qty;continue;}
      groups.set(k,{sku:code,title,quantity:qty,brand:detectBrand(code)||'',image:'',order,date,financial:s(o['Financial Status']).toLowerCase().replace(/\s+/g,'_'),cancelled:!!s(o['Cancelled at']||o['Canceled at'])});
    }
    if(!byEmail.has(email))byEmail.set(email,[]);
    byEmail.get(email).push(...groups.values());
  }
  return byEmail;
}
export function mapWarranty(w,p,code,email,customerId,purchaseId,key,detectBrand=()=> ''){
  if(!w||!p||s(w.customer_id)!==customerId||s(w.purchase_id)!==purchaseId||normEmail(w.customer_email)!==email||s(p.warranty_number)!==code||w.customer_contact_incomplete===true||!['pending','activated'].includes(w.status)||w.status!==p.warranty_status||sku(w.sku)!==sku(p.sku)||dateOnly(w.purchase_date)!==dateOnly(p.purchase_date))return null;
  const base={recordId:recordId(key,email,code),status:w.status,sku:sku(w.sku),brand:s(w.brand)||detectBrand(w.sku)||'',productName:s(w.product_name||p.product_name),purchaseDate:dateOnly(w.purchase_date)};
  // Pending responses never include warranty number, customer name, phone, expiry, or activation details.
  if(w.status==='pending')return base;
  const phone=s(w.customer_phone).replace(/[^\d+]/g,''),months=Number(w.warranty_period||p.warranty_period);
  return {...base,warrantyNumber:code,activatedAt:s(w.activated_at),warrantyPeriod:Number.isInteger(months)&&months>0&&months<=120?months:null,customerName:w.customer_name_match_blocked===true?'':s(w.customer_name),phoneMasked:phone.length>4?'•••• '+phone.slice(-4):'—'};
}
export async function readWarranty(db,email,key,detectBrand){
  const id=s((await db.ref(`customer_lookup/by_email/${Buffer.from(email,'utf8').toString('base64url')}`).get()).val());
  if(!safeId(id))return [];
  const customer=(await db.ref(`customers/${id}`).get()).val();
  if(!customer||normEmail(customer.email)!==email)return [];
  const entries=Object.entries(customer.purchases||{}).filter(([pid,p])=>safeId(pid)&&safeId(p?.warranty_number));
  const result=[];
  for(let i=0;i<entries.length;i+=20){const batch=await Promise.all(entries.slice(i,i+20).map(async([pid,p])=>{const code=s(p.warranty_number);const w=(await db.ref(`warranties/${code}`).get()).val();return mapWarranty(w,p,code,email,id,pid,key,detectBrand);}));result.push(...batch.filter(Boolean));}
  return result;
}
export function makeOrderReader({ttlMs=30000,now=Date.now}={}){
  let index=null,expires=0,inflight=null;
  return async (email,detectBrand,fetchImpl=fetch)=>{
    if(index&&now()<expires)return index.get(email)||[];
    if(!inflight){inflight=(async()=>{
      const r=await fetchImpl('https://lm-orders-management.leaflessknoll2.chatgpt.site/api/data',{headers:{Accept:'application/json'},cache:'no-store',redirect:'error',signal:AbortSignal.timeout(6500)});
      if(!r.ok)throw fail(503,'Nguồn lịch sử mua hàng chưa khả dụng.');
      const projected=indexOrders(await r.json(),detectBrand);
      index=projected;expires=now()+ttlMs;return projected;
    })().finally(()=>{inflight=null;});}
    const projected=await inflight;return projected.get(email)||[];
  };
}
const productionOrderReader=makeOrderReader();
export async function readAccount({db,email,key,detectBrand,fetchImpl=fetch,orderReader=fetchImpl===fetch?productionOrderReader:makeOrderReader()}){
  const [orders,warranties]=await Promise.allSettled([orderReader(email,detectBrand,fetchImpl),readWarranty(db,email,key,detectBrand)]);
  return {purchases:orders.status==='fulfilled'?orders.value:[],items:warranties.status==='fulfilled'?warranties.value:[],ordersAvailable:orders.status==='fulfilled',warrantiesAvailable:warranties.status==='fulfilled'};
}
