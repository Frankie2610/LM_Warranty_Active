import { applyCors } from '../../../lib/cors.js';
import { errorResponse, json, methodNotAllowed } from '../../../lib/http.js';
import { softRateLimit } from '../../../lib/rate-limit.js';
import { activateWarrantyByPurchaseMatch } from '../../../lib/warranty-service.js';
import { db } from '../../../lib/firebase.js';
import { detectBrand } from '../../../lib/utils.js';
import { verifyIdentity, readAccount, recordId } from '../../../lib/customer-account-read.mjs';

export default async function handler(req,res){
  try{
    if(applyCors(req,res))return;
    if(req.method!=='POST')return methodNotAllowed(res,['POST']);
    const body=typeof req.body==='string'?JSON.parse(req.body):req.body||{};
    const key=String(process.env.WARRANTY_CUSTOMER_READ_SIGNING_KEY||'').trim();
    if(body.action==='list-account'){
      softRateLimit(req,{key:'customer-my-timepieces-read',max:15,windowMs:60000});
      const {email}=verifyIdentity(body,key);
      return json(res,200,await readAccount({db,email,key,detectBrand}));
    }
    if(body.action&&body.action!=='activate')return json(res,400,{error:'Yêu cầu không hợp lệ.'});
    softRateLimit(req,{key:'customer-activate-match',max:10,windowMs:60000});
    // When the account signing key is configured, every activation requires a valid account proof.
    // Keep the legacy route working only before the synchronized storefront migration.
    const identity=key||body.action==='activate'?verifyIdentity(body,key):null;
    const payload=identity?{...body,shopifyEmail:identity.email}:body;
    const result=await activateWarrantyByPurchaseMatch(payload);
    return json(res,200,identity&&result?.warrantyNumber?{...result,recordId:recordId(key,identity.email,result.warrantyNumber)}:result);
  }catch(error){
    return errorResponse(res,error,'Không thể xử lý yêu cầu bảo hành.');
  }
}
