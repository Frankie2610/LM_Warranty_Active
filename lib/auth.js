import crypto from "node:crypto";
import { httpError } from "./http.js";

function requiredAdminKey() {
  const value = String(process.env.WARRANTY_ADMIN_ACCESS_KEY || "").trim();

  if (!value || value.length < 32) {
    throw httpError(
      500,
      "WARRANTY_ADMIN_ACCESS_KEY chưa được cấu hình an toàn trên Vercel."
    );
  }

  return value;
}

function timingSafeEqualText(a, b) {
  const aa = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");

  if (aa.length !== bb.length) return false;

  return crypto.timingSafeEqual(aa, bb);
}

export function requireWarrantyAdmin(req) {
  const provided = String(
    req.headers["x-warranty-admin-key"] || ""
  ).trim();

  if (!provided) {
    throw httpError(401, "Thiếu thông tin xác thực quản trị.");
  }

  const expected = requiredAdminKey();

  if (!timingSafeEqualText(provided, expected)) {
    throw httpError(403, "Không có quyền truy cập quản trị bảo hành.");
  }

  const shopifyEmail = String(
    req.headers["x-shopify-customer-email"] || ""
  ).trim().toLowerCase();

  return {
    email: shopifyEmail || "shopify-admin",
    authMethod: "shopify_otp_liquid_bearer_key"
  };
}

const ADMIN_CONTROL_PATH = "_warranty_admin_control";
export const ADMIN_OFFLINE_MESSAGE = "Không kết nối được dữ liệu bảo hành. Vui lòng thử lại sau.";
async function controlRef() {
  const { db } = await import("./firebase.js");
  return db.ref(ADMIN_CONTROL_PATH);
}
export async function getAdminConnection() {
  try {
    const data=(await (await controlRef()).get()).val();
    return {enabled:data?.enabled!==false};
  } catch (_) { throw httpError(503, ADMIN_OFFLINE_MESSAGE); }
}
export async function requireActiveWarrantyAdmin(req) {
  const user=requireWarrantyAdmin(req);
  if(!(await getAdminConnection()).enabled) throw httpError(503, ADMIN_OFFLINE_MESSAGE);
  return user;
}
export async function setAdminConnection(req, body) {
  requireWarrantyAdmin(req);
  const expected=String(process.env.WARRANTY_OWNER_CONTROL_KEY||"").trim();
  if(expected.length<32) throw httpError(503,"Quyền điều khiển chưa được cấu hình.");
  const provided=typeof body?.ownerKey==="string"?body.ownerKey:"";
  if(provided.length>512 || !timingSafeEqualText(provided,expected)) throw httpError(403,"Không có quyền điều khiển hệ thống.");
  if(typeof body.enabled!=="boolean") throw httpError(400,"Trạng thái không hợp lệ.");
  try {
    await (await controlRef()).set({enabled:body.enabled,updated_at:new Date().toISOString()});
    return {enabled:body.enabled};
  } catch (_) { throw httpError(503, ADMIN_OFFLINE_MESSAGE); }
}
