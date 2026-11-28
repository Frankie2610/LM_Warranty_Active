import { handleOrders } from '../../../lib/orders-handler.js';
import { applyCors } from "../../../lib/cors.js";
import { requireWarrantyAdmin } from "../../../lib/auth.js";
import { errorResponse, json, methodNotAllowed } from "../../../lib/http.js";
import { listWarranties } from "../../../lib/warranty-service.js";

export default async function handler(req, res) {
  const op = new URL(req.url || '/', 'https://warranty.invalid').searchParams.get('ordersAction') || req.query?.ordersAction;
  if (op === 'sync' || op === 'activate') return handleOrders(req, res, op);
  try {
    if (applyCors(req, res)) return;
    if (req.method !== "GET") return methodNotAllowed(res, ["GET"]);

    requireWarrantyAdmin(req);
    const warranties = await listWarranties();

    return json(res, 200, { warranties });
  } catch (error) {
    return errorResponse(res, error, "Không thể tải danh sách bảo hành.");
  }
}
