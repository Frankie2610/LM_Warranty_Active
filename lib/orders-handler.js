import {applyCors} from './cors.js';
import {requireWarrantyAdmin} from './auth.js';
import {json,errorResponse,methodNotAllowed,httpError} from './http.js';
import {db} from './firebase.js';
import {randomWarrantyCode} from './utils.js';
import {makeOrdersSync,makeOrderClient} from './order-sync.mjs';
import {softRateLimit} from './rate-limit.js';
async function getRoot(){return (await db.ref().get()).val()||{};}
export async function handleOrders(req,res,operation){
 try{
  if(applyCors(req,res))return;
  if(req.method!=='POST')return methodNotAllowed(res,['POST']);
  const actor=requireWarrantyAdmin(req);
  softRateLimit(req,{key:'orders-sync-admin',max:20,windowMs:60000});
  if(process.env.WARRANTY_ORDERS_BRIDGE_ENABLED!=='true')throw httpError(503,'Kết nối nguồn Orders chưa được bật.');
  const body=typeof req.body==='string'?JSON.parse(req.body):req.body||{};
  const execute=makeOrdersSync({readSource:makeOrderClient({secret:process.env.WARRANTY_ORDERS_BRIDGE_SECRET||''}),getRoot,allocate:()=>({code:randomWarrantyCode(),newCustomerId:db.ref('customers').push().key,purchaseId:db.ref('customers').push().key}),transact:async fn=>{
    if(process.env.WARRANTY_ORDERS_WRITE_ENABLED!=='true')throw httpError(503,'Chế độ kiểm thử chỉ đọc. Chưa bật tạo/kích hoạt phiếu.');
    await getRoot();return db.ref().transaction(fn,undefined,false);
  }});
  return json(res,200,await execute(body,actor.email,operation));
 }catch(e){return errorResponse(res,e,'Không thể kết nối hoặc xử lý nguồn Orders.');}
}
