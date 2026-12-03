import {createHash} from 'node:crypto';
import {detectBrand,warrantyMonthsForSku,normalizeSku,normalizeEmail,normalizePhone} from './utils.js';
const s=v=>String(v??'').trim(),norm=v=>s(v).toLowerCase();
const delivered=new Set(['delivered','giao thành công','đã giao thành công','đã giao hàng thành công']);
const asArray=v=>Array.isArray(v)?v:v&&typeof v==='object'?Object.values(v):null;
const fail=(status,message)=>Object.assign(Error(message),{status,publicMessage:message});
export function deliveryProof(o,confirmedTag=''){
 const signals=['Delivery Status','Shipping Status','Shipment Status','delivery_status'].map(k=>norm(o[k])).filter(Boolean);
 if(signals.length)return signals.every(v=>delivered.has(v));
 // A tag is accepted only if the owner explicitly configures the exact staff-confirmed tag.
 return !!confirmedTag&&s(o.Tags).split(',').map(norm).includes(norm(confirmedTag));
}
export function snapshotRows(state,confirmedTag=''){
 const orders=asArray(state?.orders),products=asArray(state?.products);
 if(!orders||!products||orders.some(o=>!o||typeof o.name!=='string'||!Array.isArray(o.items)))throw fail(503,'Cấu trúc dữ liệu nguồn Orders không hợp lệ.');
 const catalog=new Map(products.filter(p=>p?.sku).map(p=>[normalizeSku(p.sku),p]));
 const items=[];let deliveryUnconfirmed=0;const seen=new Set();
 // Data coverage is the newest valid order date across all statuses, not the API request time.
 const latestOrderDate=orders.reduce((latest,o)=>{
  const date=s(o['Created at']).match(/^\d{4}-\d{2}-\d{2}(?=$|[ T])/)?.[0];
  if(!date||!Number.isFinite(+new Date(date+'T00:00:00Z'))||new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date)return latest;
  return date>latest?date:latest;
 },'');
 const imports=asArray(state?.imports)||[];
 const latestImportAt=imports.filter(x=>x?.kind==='orders'&&Number.isFinite(Date.parse(x.created_at))).map(x=>new Date(x.created_at).toISOString()).sort().at(-1)||'';
 for(const o of orders){
  if(norm(o['Financial Status'])!=='paid'||s(o['Cancelled at'])||s(o['Canceled at']))continue;
  const balance=s(o['Outstanding Balance']);if(balance&&(!Number.isFinite(Number(balance))||Number(balance)!==0))continue;
  if(norm(o['Fulfillment Status'])!=='fulfilled')continue;
  // Business policy: paid + order fulfilled; treated as delivered for warranty eligibility.
  const purchaseDate=s(o['Created at']).match(/^\d{4}-\d{2}-\d{2}(?=$|[ T])/)?.[0];
  if(!purchaseDate||!Number.isFinite(+new Date(purchaseDate+'T00:00:00Z'))||new Date(purchaseDate+'T00:00:00Z').toISOString().slice(0,10)!==purchaseDate)continue;
  const orderNumber=s(o.name),orderId=s(o.Id)||orderNumber;if(!orderNumber||seen.has(orderNumber))continue;seen.add(orderNumber);
  const groups=new Map();for(const line of o.items){const sku=normalizeSku(line.sku),quantity=Number(line.quantity),brand=detectBrand(sku);if(!brand||!Number.isSafeInteger(quantity)||quantity<1||quantity>1000)continue;const prev=groups.get(sku)||{quantity:0,name:''};prev.quantity+=quantity;prev.name||=s(line.name);groups.set(sku,prev);}
  const eligibleGroups=[...groups.entries()].filter(([,item])=>item.quantity<=1000).sort(([a],[b])=>a.localeCompare(b,'en'));
  const orderQuantity=eligibleGroups.reduce((sum,[,item])=>sum+item.quantity,0);
  const orderCode=orderNumber.replace(/^#+/,'').trim().toUpperCase();
  let orderUnit=0;
  for(const [sku,item] of eligibleGroups){for(let unit=1;unit<=item.quantity;unit++){
   orderUnit++;
   const suffix=orderQuantity>1?'-'+sku+(item.quantity>1?'-'+String(unit).padStart(Math.max(2,String(item.quantity).length),'0'):''):'';
   const proposedCode=orderCode+suffix;
   const proposedWarrantyNumber=/^[A-Z0-9_-]{6,100}$/.test(proposedCode)&&/^[A-Z0-9_-]{6,90}$/.test(orderCode)?proposedCode:'';
   const row={financialStatus:'paid',orderFulfillmentStatus:'fulfilled',sourceId:createHash('sha256').update(JSON.stringify(['lm-orders-v1',orderNumber,sku,unit])).digest('hex'),orderId,orderNumber,proposedWarrantyNumber,orderUnit,orderQuantity,sku,brand:detectBrand(sku),warrantyPeriod:warrantyMonthsForSku(sku),unit,quantity:item.quantity,productName:item.name||s(catalog.get(sku)?.title||catalog.get(sku)?.name),purchaseDate,customerName:s(o['Shipping Name']||o['Billing Name']),email:normalizeEmail(o.Email),phone:normalizePhone(o['Shipping Phone']||o['Billing Phone']||o.Phone),purchaseLocation:norm(o.Source)==='web'?'Online':'Khác'};
   row.missingFields=['customerName','email','phone','productName'].filter(k=>!row[k]);items.push(row);
  }}
 }
 items.sort((a,b)=>b.purchaseDate.localeCompare(a.purchaseDate)||a.orderNumber.localeCompare(b.orderNumber)||a.sku.localeCompare(b.sku)||a.unit-b.unit);
 return {items,orderCount:orders.length,latestOrderDate,latestImportAt,deliveryUnconfirmed};
}
export function makeSitesSource({fetchImpl=fetch,readBackup,confirmedTag='',readPrimary}={}){
 return async body=>{
  let state,source='sites';
  try{if(readPrimary)state=await readPrimary();else{
   const r=await fetchImpl('https://lm-orders-management.leaflessknoll2.chatgpt.site/api/data',{headers:{Accept:'application/json'},cache:'no-store',redirect:'error',signal:AbortSignal.timeout(6500)});
   if(r.status===401||r.status===403)throw fail(403,'Nguồn dữ liệu chính từ chối truy cập.');
   if(!r.ok)throw Error('Sites unavailable');state=await r.json();
  }}catch(e){
   if(e.status===403)throw e;
   // A stale backup is useful only for preview. Writes must revalidate against Sites.
   if(body.ids)throw fail(503,'Nguồn dữ liệu chính chưa khả dụng. Không tạo/kích hoạt từ dữ liệu dự phòng.');
   try{if(!readBackup)throw Error('No backup');state=await readBackup();source='blob-backup';}catch{throw fail(503,'Nguồn dữ liệu chính và dự phòng đều chưa khả dụng.');}
  }
  const r=snapshotRows(state,confirmedTag);
  if(body.ids){const ids=new Set(body.ids);return {items:r.items.filter(x=>ids.has(x.sourceId)),source};}
  const q=norm(body.q),all=r.items.filter(x=>!q||[x.orderNumber,x.customerName,x.email,x.phone,x.sku,x.productName].some(v=>norm(v).includes(q)));
  const page=Math.max(1,Math.min(Math.ceil(all.length/50)||1,Number.parseInt(body.page)||1));
  return {items:all.slice((page-1)*50,page*50),total:all.length,page,orderCount:r.orderCount,latestOrderDate:r.latestOrderDate,latestImportAt:r.latestImportAt,deliveryUnconfirmed:r.deliveryUnconfirmed,source,readOnly:source==='blob-backup'};
 };
}
