import {applyCors} from './cors.js';
import {requireActiveWarrantyAdmin} from './auth.js';
import {json,errorResponse,methodNotAllowed,httpError} from './http.js';
import {db} from './firebase.js';
import {makeOrdersSync} from './order-sync.mjs';
import {makeSitesSource} from './sites-order-source.mjs';
import {get} from '@vercel/blob';
import {softRateLimit} from './rate-limit.js';
import {automaticEmailPolicy} from './warranty-email-core.mjs';
async function getRoot(){return (await db.ref().get()).val()||{};}
export async function handleOrders(req,res,operation){
 try{
  if(applyCors(req,res))return;
  if(req.method!=='POST')return methodNotAllowed(res,['POST']);
  const body=typeof req.body==='string'?JSON.parse(req.body):req.body||{};
  const actor=await requireActiveWarrantyAdmin(req,operation==='activate'||body.action==='activate'?'activate':body.action==='create'?'orders':undefined);
  softRateLimit(req,{key:'orders-sync-admin',max:20,windowMs:60000});
  if(process.env.WARRANTY_ORDERS_BRIDGE_ENABLED==='false')throw httpError(503,'Kết nối nguồn Orders chưa được bật.');
  const execute=makeOrdersSync({emailPolicy:root=>automaticEmailPolicy(root?._warranty_admin_control?.automatic_email).channels.auto_admin,onActivated:async markers=>{const {scheduleMarkers}=await import('./warranty-email.mjs');scheduleMarkers(markers);},readSource:makeSitesSource({readBackup:async()=>{const token=process.env.WARRANTY_ORDERS_BACKUP_BLOB_TOKEN;if(!token)throw Error('Backup not configured');const b=await get('orders/state-v1.json',{access:'private',token,useCache:false});if(b?.statusCode!==200)throw Error('Backup unavailable');return new Response(b.stream).json();}}),getRoot,allocate:row=>({code:row?.proposedWarrantyNumber||'',newCustomerId:db.ref('customers').push().key,purchaseId:db.ref('customers').push().key}),transact:async fn=>{
    if(process.env.WARRANTY_ORDERS_WRITE_ENABLED!=='true')throw httpError(503,'Chức năng tạo/kích hoạt từ đơn hàng chưa được bật.');
    await getRoot();return db.ref().transaction(fn,undefined,false);
  }});
  return json(res,200,await execute(body,actor.email,operation));
 }catch(e){return errorResponse(res,e,'Không thể kết nối hoặc xử lý nguồn Orders.');}
}
