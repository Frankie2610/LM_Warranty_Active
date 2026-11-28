import {db} from '../../../lib/firebase.js';
import {safeKey,normalizePhone} from '../../../lib/utils.js';
import {shopifyGraphQL} from '../../../lib/passport-shopify.mjs';
import {softRateLimit} from '../../../lib/rate-limit.js';
import {checkProxy,issueCsrf,checkCsrf,owns,viewRecord,codeFor,applyActivation} from '../../../lib/passport-core.mjs';
const clean=v=>String(v??'').trim(),mail=v=>clean(v).toLowerCase();
const env=k=>{const v=process.env[k];if(!v)throw Error('Passport config missing');return v;};
const esc=v=>clean(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const json=(res,status,data)=>res.status(status).json(data);
async function actorFor(proxy){
 if(!proxy.customerId)return null;
 const id='gid://shopify/Customer/'+proxy.customerId;
 const data=await shopifyGraphQL('query PassportCustomer($id: ID!){customer(id:$id){id verifiedEmail defaultEmailAddress{emailAddress}}}',{id});
 const c=data.customer;
 if(!c||c.id!==id||c.verifiedEmail!==true||!mail(c.defaultEmailAddress?.emailAddress))return null;
 return {...proxy,email:mail(c.defaultEmailAddress.emailAddress)};
}
async function recordsFor(actor){
 const lookup=(await db.ref('customer_lookup/by_email/'+safeKey(actor.email)).get()).val();
 if(!lookup||typeof lookup!=='string'||/[.#$/\[\]]/.test(lookup))return [];
 const customer=(await db.ref('customers/'+lookup).get()).val();
 if(!customer||mail(customer.email)!==actor.email)return [];
 const codes=[...new Set(Object.values(customer.purchases||{}).map(p=>clean(p?.warranty_number)).filter(c=>/^[A-Za-z0-9_-]{6,100}$/.test(c)))];
 if(codes.length>500)throw Error('Too many records');
 const out=[];
 for(let i=0;i<codes.length;i+=20){
  const part=await Promise.all(codes.slice(i,i+20).map(async code=>({code,r:(await db.ref('warranties/'+code).get()).val()})));
  out.push(...part.filter(({r})=>owns(r,actor)&&String(r.customer_id)===lookup&&['pending','activated'].includes(r.status)).map(({r,code})=>({code,r:{...r,customer_name:clean(r.customer_name)||clean(customer.name)}})));
 }
 return out;
}
export default async function handler(req,res){
 res.setHeader('Cache-Control','private, no-store, max-age=0');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
 try{
  if(process.env.WARRANTY_PASSPORT_ENABLED!=='true')return json(res,503,{error:'Passport chưa được bật.'});
  const shop=env('SHOPIFY_MYSHOPIFY_DOMAIN');if(!/^[a-z0-9-]+\.myshopify\.com$/.test(shop))throw Error('Invalid shop');
  const proxy=checkProxy(req.url,env('SHOPIFY_APP_SECRET'),shop);
  if(!proxy)return json(res,403,{error:'Không xác thực được yêu cầu Shopify.'});
  const action=String(proxy.params.get('action')||''),secret=env('WARRANTY_PASSPORT_SECRET');
  if(secret.length<32)throw Error('Invalid passport configuration');
  softRateLimit(req,{key:'customer-passport-'+action,max:30,windowMs:60000});
  if(action==='verify'&&req.method==='GET'){
   const code=codeFor(proxy.params.get('t')||'',secret),r=code?(await db.ref('warranties/'+code).get()).val():null,v=r?.status==='activated'?viewRecord(r,code,secret):null;
   const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Ho_Chi_Minh',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
   const status=v?(v.warrantyExpiresOn?(today<v.purchaseDate?'Chưa đến ngày mua':today>v.warrantyExpiresOn?'Đã hết hạn':'Còn hiệu lực'):'Đã kích hoạt · Chưa rõ hạn'):'Không tìm thấy thẻ đã kích hoạt';
   res.setHeader('Content-Type','text/html; charset=utf-8');res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
   return res.status(v?200:404).send('<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Xác minh bảo hành L&amp;M</title><style>body{margin:0;background:#f5f6f3;font:16px system-ui;color:#314533;padding:24px}main{max-width:500px;margin:40px auto;background:white;padding:28px;border-radius:16px;border:1px solid #b8c4ba}h1{font-size:24px}small{letter-spacing:.12em}p{overflow-wrap:anywhere}</style><main><small>L&amp;M LUXURY TIMEPIECES</small><h1>Verify your timepiece</h1><p><strong>'+esc(status)+'</strong></p>'+(v?'<p>Thương hiệu: '+esc(v.brand)+'</p><p>SKU: '+esc(v.sku)+'</p><p>Sản phẩm: '+esc(v.productName)+'</p><p>Hết hạn: '+esc(v.warrantyExpiresOn||'Chưa rõ')+'</p>':'')+'<p>Không hiển thị dữ liệu cá nhân.</p></main></html>');
  }
  const actor=await actorFor(proxy);if(!actor)return json(res,401,{error:'Vui lòng đăng nhập tài khoản Shopify đã xác thực.'});
  if(action==='my-timepieces'&&req.method==='GET'){const rows=await recordsFor(actor);return json(res,200,{items:rows.map(({r,code})=>viewRecord(r,code,secret)),csrfToken:issueCsrf(actor,secret)});}
  if((action==='activate'||action==='match-activate')&&req.method==='POST'){
   const body=typeof req.body==='string'?JSON.parse(req.body):req.body||{};
   if(!checkCsrf(body.csrfToken,actor,secret))return json(res,403,{error:'Phiên xác thực hết hạn. Vui lòng làm mới.'});
   let code=clean(body.warrantyNumber);
   const records=await recordsFor(actor);
   if(action==='match-activate'){
    const found=records.filter(({r})=>clean(r.brand).toUpperCase()===clean(body.brand).toUpperCase()&&normalizePhone(r.customer_phone)===normalizePhone(body.phone)&&r.purchase_date===body.purchaseDate);
    if(found.length!==1)return json(res,found.length>1?409:404,{error:found.length>1?'Có nhiều sản phẩm trùng thông tin. Vui lòng chọn từng chiếc trong My Timepieces.':'Không tìm thấy hồ sơ phù hợp.'});code=found[0].code;
   }
   if(!/^[A-Za-z0-9_-]{6,100}$/.test(code))return json(res,400,{error:'Số bảo hành không hợp lệ.'});
   const before=records.find(x=>x.code===code)?.r;
   if(!owns(before,actor))return json(res,404,{error:'Không tìm thấy hồ sơ.'});
   if(before.status==='activated')return json(res,200,{item:{...viewRecord(before,code,secret),alreadyActivated:true}});
   if(process.env.WARRANTY_PASSPORT_WRITE_ENABLED!=='true')return json(res,503,{error:'Chế độ kiểm thử chỉ đọc. Chưa bật kích hoạt.'});
   const now=new Date().toISOString(),tx=await db.ref().transaction(root=>applyActivation(root,code,actor,now),undefined,false),saved=tx.snapshot.val()?.warranties?.[code];
   if(!tx.committed||!owns(saved,actor)||saved.status!=='activated')return json(res,409,{error:'Hồ sơ chưa đủ điều kiện kích hoạt. Vui lòng liên hệ L&M.'});
   return json(res,200,{item:{...viewRecord({...saved,customer_name:clean(saved.customer_name)||clean(before.customer_name)},code,secret),alreadyActivated:saved.activated_at!==now}});
  }
  return json(res,404,{error:'Không tìm thấy chức năng.'});
 }catch(e){console.error('Passport request failed',e?.name||'Error');return json(res,e?.status===429?429:503,{error:'Chưa thể kết nối hệ thống bảo hành. Vui lòng thử lại.'});}
}
