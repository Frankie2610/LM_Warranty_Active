import { detectBrand, warrantyMonthsForSku } from './utils.js';
const s=v=>String(v??'').trim(), email=v=>s(v).toLowerCase(), phone=v=>s(v).replace(/[^\d+]/g,''), sku=v=>s(v).toUpperCase(), key=v=>Buffer.from(v).toString('base64url');
const canonicalPhone=v=>phone(v).replace(/^\+?84(?=\d{9}$)/,'0');
const samePhone=(a,b)=>!!a&&!!b&&canonicalPhone(a)===canonicalPhone(b);
const validEmail=v=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const validPhone=v=>/^\+?\d{9,15}$/.test(phone(v));
const contactMissing=r=>!r.email||!r.phone;
const contactNote=r=>contactMissing(r)?'Admin vẫn được tạo/kích hoạt; '+[!r.email?'email chưa cập nhật (không bắt buộc)':'',!r.phone?'SĐT chưa cập nhật':''].filter(Boolean).join(' · ')+'. Có thể bổ sung để khách tự tra cứu theo tài khoản.':'';
export const validId=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
const validDate=v=>{if(!/^\d{4}-\d{2}-\d{2}$/.test(v||''))return false;const d=new Date(v+'T00:00:00Z');return Number.isFinite(+d)&&d.toISOString().slice(0,10)===v};
export function validRow(r){return !!r&&r.financialStatus==='paid'&&r.orderFulfillmentStatus==='fulfilled'&&validId(r.sourceId)&&typeof r.sku==='string'&&r.sku===sku(r.sku)&&!!detectBrand(r.sku)&&detectBrand(r.sku)===r.brand&&validDate(r.purchaseDate)&&Number.isSafeInteger(r.unit)&&Number.isSafeInteger(r.quantity)&&r.unit>=1&&r.unit<=r.quantity&&r.quantity<=1000&&['orderId','orderNumber','customerName','email','phone','productName','purchaseLocation'].every(k=>typeof r[k]==='string'&&r[k].length<=500)&&Array.isArray(r.missingFields);}
export function classify(root,row){
 if(!validRow(row))return {state:'ineligible',reason:'Đơn hàng chưa đủ điều kiện Paid + Fulfilled hoặc SKU không hợp lệ'};
 const records=Object.entries(root.warranties||{}), found=records.filter(([,w])=>w?.source_order_unit_id===row.sourceId);
 if(found.length>1)return {state:'review',reason:'Nhiều phiếu cùng mã nguồn'};
 if(found.length){const [warrantyNumber,w]=found[0];const p=root.customers?.[w.customer_id]?.purchases?.[w.purchase_id];if(!p||p.warranty_number!==warrantyNumber||sku(w.sku)!==row.sku||w.purchase_date!==row.purchaseDate||(row.email&&email(w.customer_email)!==row.email)||(row.phone&&!samePhone(w.customer_phone,row.phone))||!['pending','activated'].includes(w.status)||p.warranty_status!==w.status||p.purchase_date!==row.purchaseDate||sku(p.sku)!==row.sku)return {state:'review',reason:'Hồ sơ liên kết không khớp, cần kiểm tra',warrantyNumber};return {state:w.status==='activated'?'activated':'pending',warrantyNumber,warrantyPeriod:Number(w.warranty_period||p.warranty_period||24),reason:contactNote({email:email(w.customer_email),phone:phone(w.customer_phone)})};}
 const unitIndex=root.warranty_order_units?.[row.sourceId];
 // A deleted warranty releases the order unit only if no warranty or purchase still references it.
 // Retain the old marker for reconciliation; the next successful creation replaces it atomically.
 const indexedCode=s(unitIndex?.warranty_number);
 const releasedOrderUnit=!!unitIndex&&/^[A-Z0-9_-]{6,100}$/.test(indexedCode)&&
  !root.warranties?.[indexedCode]&&
  !Object.values(root.customers||{}).some(c=>Object.values(c?.purchases||{}).some(p=>p&&(p.source_order_unit_id===row.sourceId||p.warranty_number===indexedCode)));
 if(unitIndex&&!releasedOrderUnit)return {state:'review',reason:'Mã nguồn còn liên kết hồ sơ; cần đối chiếu'};
 if(!/^[A-Z0-9_-]{6,100}$/.test(row.proposedWarrantyNumber||''))return {state:'review',reason:'Mã đơn không đủ điều kiện làm số bảo hành'};
 if(root.warranties?.[row.proposedWarrantyNumber])return {state:'review',reason:'Số bảo hành dự kiến đã được sử dụng; cần đối chiếu',warrantyNumber:row.proposedWarrantyNumber};
 if(!row.orderId||!row.productName)return {state:'incomplete',reason:'Thiếu mã đơn hoặc tên sản phẩm'};
 if((row.email&&!validEmail(row.email))||(row.phone&&!validPhone(row.phone)))return {state:'review',reason:'Thông tin liên hệ không đúng định dạng; cần đối chiếu'};
 const manualMatches=records.filter(([,w])=>w&&!w.source_order_unit_id&&sku(w.sku)===row.sku&&w.purchase_date===row.purchaseDate&&((row.email&&email(w.customer_email)===row.email)||samePhone(w.customer_phone,row.phone)));
 if(manualMatches.length)return {state:'review',reason:'Có thể trùng phiếu thủ công: '+manualMatches.slice(0,3).map(([code])=>code).join(', ')+(manualMatches.length>3?'…':'')+' (cùng SKU, ngày mua và thông tin liên hệ). Không phải do thiếu email.',...(manualMatches.length===1?{warrantyNumber:manualMatches[0][0]}:{})};
 const customers=Object.entries(root.customers||{}).filter(([,c])=>c&&((row.email&&email(c.email)===row.email)||samePhone(c.phone,row.phone)));
 const linkedIds=new Set(records.filter(([,w])=>w?.source_order_id===row.orderId&&w?.source_order_number===row.orderNumber&&w.customer_id).map(([,w])=>w.customer_id));
 if(linkedIds.size>1||customers.length>1)return {state:'review',reason:'Thông tin liên hệ trùng nhiều hồ sơ; cần đối chiếu'};
 const existing=customers[0]||(linkedIds.size===1?[...linkedIds].map(id=>[id,root.customers?.[id]])[0]:null);
 let repairContact=false;
 if(existing){
  const [id,c]=existing;
  if(!c||(linkedIds.size&&!linkedIds.has(id)))return {state:'review',reason:'Hồ sơ khách hàng còn liên kết khác; cần kiểm tra'};
  const nameKey=v=>s(v).normalize('NFC').toLowerCase().replace(/^(?:chị|anh|cô|chú|bác|ông|bà|mr\.?|ms\.?|mrs\.?)\s+/u,'').replace(/\s+/g,' ').trim();
  const sameNamedContact=!!nameKey(row.customerName)&&nameKey(row.customerName)===nameKey(c.name)&&
    ((row.email&&email(c.email)===row.email)||samePhone(c.phone,row.phone));
  const emailDiff=!!row.email&&email(c.email)!==row.email;
  const phoneDiff=!!row.phone&&!samePhone(c.phone,row.phone);
  if(emailDiff||phoneDiff){
    const noLive=Object.keys(c.purchases||{}).length===0&&!records.some(([,w])=>w?.customer_id===id);
    const ei=row.email?root.customer_lookup?.by_email?.[key(row.email)]:null;
    const pi=row.phone?root.customer_lookup?.by_phone?.[key(phone(row.phone))]:null;
    if(releasedOrderUnit&&sameNamedContact&&noLive&&(!ei||ei===id)&&(!pi||pi===id))repairContact=true;
    else return {state:'review',reason:'Email/SĐT không khớp hồ sơ khách hàng '+(noLive?'cũ; kiểm tra tên và thông tin liên hệ':'đang có bảo hành; cần đối chiếu trước khi cấp lại')};
  }
  // After deletion, a unique matching customer can still exist even though the purchase is gone.
  // Email is optional: reuse a uniquely matched phone/customer without requiring a new email.
  // If two nonempty names disagree and only the phone identifies the customer, keep review.
  if(!row.email&&!linkedIds.has(id)&&samePhone(c.phone,row.phone)&&nameKey(row.customerName)&&nameKey(c.name)&&!sameNamedContact)return {state:'review',reason:'SĐT trùng nhưng tên khách khác hồ sơ hiện có; cần xác nhận đúng người.'};
 }
 return {state:'ready',customerId:existing?.[0]||null,repairContact,reason:[releasedOrderUnit?'Phiếu cũ đã xóa · Có thể tạo lại':'',repairContact?'Sẽ đồng nhất liên hệ của hồ sơ cũ khi tạo phiếu':'',contactNote(row)].filter(Boolean).join(' · ')};
}
export function applyUnit(root,row,{mode,actor,now,code,newCustomerId,purchaseId}){
 const c=classify(root,row);if(c.state==='activated')return {state:'activated',warrantyNumber:c.warrantyNumber,changed:false};
 if(c.state==='pending'){
  if(mode!=='activate')return {...c,changed:false};
  const w=root.warranties[c.warrantyNumber],p=root.customers[w.customer_id].purchases[w.purchase_id];
  Object.assign(w,{status:'activated',activated_at:now,activation_method:'admin_order_confirmed',activated_by:actor,updated_by:actor,updated_at:now});Object.assign(p,{warranty_status:'activated',activated_at:now,activation_method:'admin_order_confirmed',activated_by:actor,updated_by:actor,updated_at:now});return {state:'activated',warrantyNumber:c.warrantyNumber,changed:true};
 }
 if(c.state!=='ready')return {...c,changed:false};
 if(code!==row.proposedWarrantyNumber||root.warranties?.[code])return {state:'review',reason:'Số bảo hành không khớp hoặc đã được sử dụng',changed:false};
 const customerId=c.customerId||newCustomerId,customerPhone=phone(row.phone),active=mode==='activate',status=active?'activated':'pending';
 const savedPhone=phone(c.repairContact&&customerPhone?customerPhone:root.customers?.[customerId]?.phone||customerPhone),savedEmail=email(c.repairContact&&row.email?row.email:root.customers?.[customerId]?.email||row.email),emailIndex=savedEmail?key(savedEmail):null,phoneIndex=savedPhone?key(savedPhone):null;
 if((emailIndex&&root.customer_lookup?.by_email?.[emailIndex]&&root.customer_lookup.by_email[emailIndex]!==customerId)||(phoneIndex&&root.customer_lookup?.by_phone?.[phoneIndex]&&root.customer_lookup.by_phone[phoneIndex]!==customerId)||root.customers?.[customerId]?.purchases?.[purchaseId])return {state:'review',reason:'Chỉ mục khách hàng không đồng nhất',changed:false};
 root.customers??={};root.warranties??={};root.customer_lookup??={};root.customer_lookup.by_email??={};root.customer_lookup.by_phone??={};root.warranty_order_units??={};
 const customer=root.customers[customerId]??={name:row.customerName,email:row.email,phone:customerPhone,purchases:{},created_at:now};customer.purchases??={};
 if(c.repairContact){
  const oldE=email(customer.email),oldP=phone(customer.phone);
  if(oldE&&oldE!==savedEmail&&root.customer_lookup.by_email[key(oldE)]===customerId)delete root.customer_lookup.by_email[key(oldE)];
  if(oldP&&oldP!==savedPhone&&root.customer_lookup.by_phone[key(oldP)]===customerId)delete root.customer_lookup.by_phone[key(oldP)];
  customer.email=savedEmail;customer.phone=savedPhone;customer.name=row.customerName||customer.name;
 }
 const details={sku:row.sku,brand:row.brand,product_name:row.productName,purchase_date:row.purchaseDate,purchase_location:row.purchaseLocation,warranty_number:code,warranty_period:warrantyMonthsForSku(row.sku),source_order_unit_id:row.sourceId,source_order_id:row.orderId,source_order_number:row.orderNumber,created_at:now,created_by:actor};
 const activation=active?{activated_at:now,activation_method:'admin_order_confirmed',activated_by:actor}:{};
 customer.purchases[purchaseId]={...details,warranty_status:status,repair_status:'not_repaired',repair_notes:'',...activation};customer.updated_at=now;
 root.warranties[code]={...details,customer_id:customerId,purchase_id:purchaseId,customer_name:row.customerName,customer_email:savedEmail,customer_phone:savedPhone,customer_contact_incomplete:!savedEmail||!savedPhone,status,...activation};if(emailIndex)root.customer_lookup.by_email[emailIndex]=customerId;if(phoneIndex)root.customer_lookup.by_phone[phoneIndex]=customerId;root.warranty_order_units[row.sourceId]={warranty_number:code,created_at:now};
 return {state:active?'activated':'created',warrantyNumber:code,changed:true};
}
const fail=(status,message)=>Object.assign(Error(message),{status,publicMessage:message});
export function makeOrderClient({secret,fetchImpl=fetch}){
 return async body=>{
  if(typeof secret!=='string'||secret.length<32)throw fail(503,'Chưa cấu hình khóa kết nối Orders.');
  let res;try{res=await fetchImpl('https://lm-orders-management.vercel.app/api/warranty-order-source',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+secret},body:JSON.stringify(body),cache:'no-store',redirect:'error',signal:AbortSignal.timeout(7000)});}catch{throw fail(503,'Không kết nối được nguồn Orders.');}
  if(!res.ok)throw fail(503,res.status===401?'Khóa kết nối Orders chưa khớp.':res.status===404?'API nguồn Orders chưa triển khai.':'Nguồn Orders chưa khả dụng. Kiểm tra hạn mức Blob.');
  let data;try{data=await res.json()}catch{throw fail(503,'Phản hồi Orders không hợp lệ.')}
  if(!Array.isArray(data.items)||data.items.length>50||data.items.some(r=>!validRow(r))||new Set(data.items.map(r=>r.sourceId)).size!==data.items.length)throw fail(503,'Dữ liệu nguồn Orders không hợp lệ.');
  return data;
 };
}
export function makeOrdersSync({readSource,getRoot,transact,allocate,now=()=>new Date().toISOString()}){
 return async (body,actor,operation='sync')=>{
  if(!body||typeof body!=='object'||Array.isArray(body))throw fail(400,'Yêu cầu không hợp lệ.');
  let {action='preview',ids=[],q='',page=1}=body;
  if(operation==='activate'){
   const root=await getRoot(),code=s(body.warrantyNumber).toUpperCase();
   if(!/^[A-Z0-9_-]{6,100}$/.test(code))throw fail(400,'Số bảo hành không hợp lệ.');
   const record=root.warranties?.[code];if(!validId(record?.source_order_unit_id))throw fail(409,'Phiếu chưa liên kết nguồn Orders. Kích hoạt theo quy trình hiện tại.');
   ids=[record.source_order_unit_id];action='activate';
  }
  if(action==='preview'){
   const data=await readSource({q:s(q).slice(0,150),page:Math.max(1,Math.min(100000,parseInt(page)||1))});
   const root=await getRoot();const items=data.items.map(row=>{const {customerId,...c}=classify(root,row);return {...row,importState:data.readOnly?'review':c.state,warrantyNumber:c.warrantyNumber||'',reason:data.readOnly?'Nguồn dự phòng; cần kết nối nguồn chính để xác nhận lại':c.reason||''};});
   return {items,total:Number(data.total)||0,page:Number(data.page)||1,orderCount:Number(data.orderCount)||0,latestOrderDate:data.latestOrderDate||'',latestImportAt:data.latestImportAt||'',deliveryUnconfirmed:Number(data.deliveryUnconfirmed)||0,source:data.source||'sites',readOnly:!!data.readOnly};
  }
  if(!['create','activate'].includes(action)||!Array.isArray(ids)||!ids.length||ids.length>20||new Set(ids).size!==ids.length||ids.some(id=>!validId(id)))throw fail(400,'Chọn tối đa 20 sản phẩm và thao tác hợp lệ.');
  const source=await readSource({ids});const rows=new Map(source.items.map(x=>[x.sourceId,x]));const timestamp=now();
  const allocations=ids.map(id=>allocate(rows.get(id)));let results=[];
  const tx=await transact(current=>{
   results=[];
   if(current == null)return null;
   const root=current;let changed=false;
   results=ids.map((id,i)=>{const row=rows.get(id);if(!row)return {sourceId:id,state:'ineligible'};const {changed:didChange,customerId,...result}=applyUnit(root,row,{...allocations[i],mode:action,actor,now:timestamp});changed=changed||didChange;return {sourceId:id,...result,changed:didChange};});
   return changed?root:undefined;
  });
  if(!results.length)throw fail(503,'Chưa xác nhận được dữ liệu Firebase. Vui lòng tra cứu lại.');
  if(!tx.committed&&results.some(r=>r.changed))throw fail(409,'Giao dịch chưa được xác nhận. Tra cứu lại trước khi thử.');
  results=results.map(({changed,...r})=>r);
  if(operation==='activate'&&results[0]?.state!=='activated')throw fail(409,results[0]?.reason||'Đơn hàng không còn đủ điều kiện kích hoạt.');
  return {results};
 };
}
