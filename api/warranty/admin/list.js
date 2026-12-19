import { handleOrders } from '../../../lib/orders-handler.js';
import { applyCors } from "../../../lib/cors.js";
import { requireActiveWarrantyAdmin, requireWarrantyAdmin, getAdminConnection, setAdminConnection } from "../../../lib/auth.js";
import {softRateLimit} from "../../../lib/rate-limit.js";
import { errorResponse, json, methodNotAllowed } from "../../../lib/http.js";
import { listWarranties } from "../../../lib/warranty-service.js";

export default async function handler(req, res) {
  const op = new URL(req.url || '/', 'https://warranty.invalid').searchParams.get('ordersAction') || req.query?.ordersAction;
  if (op === 'sync' || op === 'activate') return handleOrders(req, res, op);
  try {
    if (applyCors(req, res)) return;
    if(op==='email'){
      const user=await requireActiveWarrantyAdmin(req, 'activate');
      softRateLimit(req,{key:'admin-warranty-email',max:30,windowMs:60000});
      const {emailStatus,adminEmailAction}=await import('../../../lib/warranty-email.mjs');
      const code=new URL(req.url||'/','https://warranty.invalid').searchParams.get('warrantyNumber')||req.query?.warrantyNumber;
      if(req.method==='GET')return json(res,200,await emailStatus(code,{checkDelivery:true}));
      if(req.method==='POST'){
        const body=typeof req.body==='string'?JSON.parse(req.body):req.body||{};
        return json(res,200,body.action==='status'?await emailStatus(body.warrantyNumber,{checkDelivery:true}):await adminEmailAction(body,user.email));
      }
      return methodNotAllowed(res,['GET','POST']);
    }
    if(op==='connection'){
      requireWarrantyAdmin(req);
      if(req.method==='GET') return json(res,200,await getAdminConnection());
      if(req.method==='POST'){
        softRateLimit(req,{key:'owner-control',max:5,windowMs:60000});
        const body=typeof req.body==='string'?JSON.parse(req.body):req.body||{};
        return json(res,200,await setAdminConnection(req,body));
      }
      return methodNotAllowed(res,["GET","POST"]);
    }
    if (req.method !== "GET") return methodNotAllowed(res, ["GET"]);

    await requireActiveWarrantyAdmin(req);
    const warranties = await listWarranties();

    return json(res, 200, { warranties });
  } catch (error) {
    return errorResponse(res, error, "Không thể tải danh sách bảo hành.");
  }
}
