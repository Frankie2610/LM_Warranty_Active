import crypto from "node:crypto";
import { httpError } from "./http.js";
import {automaticEmailPolicy,mailReady} from "./warranty-email-core.mjs";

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


export const STAFF_PERMISSIONS = Object.freeze({create:true, edit:true, delete:true, orders:true, history:true, migrate:true, activate:true, historyDelete:true});
export function normalizeStaffPermissions(raw) {
  return Object.fromEntries(Object.entries(STAFF_PERMISSIONS).map(([k,v])=>[k,typeof raw?.[k]==="boolean"?raw[k]:k==="activate"&&typeof raw?.orders==="boolean"?raw.orders:k==="historyDelete"&&typeof raw?.delete==="boolean"?raw.delete:v]));
}
export function ownerProofValid(actor,body) {
  const key=String(process.env.WARRANTY_OWNER_TAG_SIGNING_KEY||"").trim();
  const id=typeof body?.ownerId==="string"?body.ownerId:"";
  const issued=typeof body?.ownerIssuedAt==="string"?body.ownerIssuedAt:"";
  const proof=typeof body?.ownerProof==="string"?body.ownerProof:"";
  const age=Math.floor(Date.now()/1000)-Number(issued);
  if(key.length<32||actor.email==="shopify-admin"||!/^\d{1,24}$/.test(id)||!/^\d{10,12}$/.test(issued)||!/^[0-9a-f]{64}$/.test(proof)||age< -120||age>28800)return false;
  return timingSafeEqualText(proof,crypto.createHmac("sha256",key).update(["warranty-owner-v1",id,actor.email,issued].join("|"),"utf8").digest("hex"));
}
export function assertStaffPermission(permission,policy,isOwner) {
  if(permission&&!Object.prototype.hasOwnProperty.call(STAFF_PERMISSIONS,permission))throw httpError(500,"Quyền chưa hợp lệ.");
  if(permission&&!isOwner&&!normalizeStaffPermissions(policy)[permission])throw httpError(403,"Thao tác này đã được Owner giới hạn.");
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
    return {enabled:data?.enabled!==false,automaticEmail:automaticEmailPolicy(data?.automatic_email),permissions:normalizeStaffPermissions(data?.permissions),policy_updated_at:data?.policy_updated_at||"",policy_updated_by:data?.policy_updated_by||""};
  } catch (_) { throw httpError(503, ADMIN_OFFLINE_MESSAGE); }
}
export async function requireActiveWarrantyAdmin(req, permission) {
  const user=requireWarrantyAdmin(req);
  const control=await getAdminConnection();
  if(!control.enabled) throw httpError(503, ADMIN_OFFLINE_MESSAGE);
  let body=req.body||{};
  if(typeof body==="string"){try{body=JSON.parse(body);}catch{body={};}}
  assertStaffPermission(permission,control.permissions,ownerProofValid(user,body));
  return user;
}
export async function setAdminConnection(req, body) {
  const actor=requireWarrantyAdmin(req);
  if(body?.action==="automatic_email"){
    if(!ownerProofValid(actor,body))throw httpError(403,"Chỉ Owner có phiên xác thực hợp lệ mới được điều khiển email tự động.");
    if(process.env.VERCEL_ENV!=="production")throw httpError(409,"Môi trường thử nghiệm không thay đổi cấu hình gửi thật.");
    if(typeof body.enabled!=="boolean")throw httpError(400,"Trạng thái email tự động chưa hợp lệ.");
    if(body.enabled&&!mailReady())throw httpError(503,"Dịch vụ email chưa được cấu hình trên Production.");
    // Each state change invalidates previously queued automatic jobs. Same-state
    // requests are idempotent. The manual send path remains independent.
    await (await controlRef()).child("automatic_email").transaction(current=>{
      const policy=automaticEmailPolicy(current);
      if(current&&policy.configured===body.enabled&&policy.revision)return;
      return {enabled:body.enabled,revision:crypto.randomUUID(),updated_at:new Date().toISOString(),updated_by:actor.email};
    },undefined,false);
    return getAdminConnection();
  }
  if(body?.action==="permissions"){
    if(!ownerProofValid(actor,body))throw httpError(403,"Chỉ Owner có phiên xác thực hợp lệ mới được phân quyền.");
    const supplied=body.permissions;
    if(!supplied||typeof supplied!=="object"||Array.isArray(supplied)||Object.keys(supplied).some(k=>!Object.prototype.hasOwnProperty.call(STAFF_PERMISSIONS,k)||typeof supplied[k]!=="boolean")||["create","edit","delete","orders","history","migrate"].some(k=>typeof supplied[k]!=="boolean"))throw httpError(400,"Danh sách quyền chưa hợp lệ.");
    const current=await getAdminConnection();
    const permissions=normalizeStaffPermissions({...current.permissions,...supplied});
    await (await controlRef()).update({permissions,policy_updated_at:new Date().toISOString(),policy_updated_by:actor.email});
    return getAdminConnection();
  }
  const signingKey=String(process.env.WARRANTY_OWNER_TAG_SIGNING_KEY||"").trim();
  const legacyKey=String(process.env.WARRANTY_OWNER_CONTROL_KEY||"").trim();
  if(signingKey.length<32&&legacyKey.length<32) throw httpError(503,"Quyền điều khiển chưa được cấu hình.");
  const id=typeof body?.ownerId==="string"?body.ownerId:"";
  const issued=typeof body?.ownerIssuedAt==="string"?body.ownerIssuedAt:"";
  const proof=typeof body?.ownerProof==="string"?body.ownerProof:"";
  const now=Math.floor(Date.now()/1000);
  let validProof=false;
  if(signingKey.length>=32&&/^\d{1,24}$/.test(id)&&/^\d{10,12}$/.test(issued)&&/^[0-9a-f]{64}$/.test(proof)&&actor.email!=="shopify-admin"){
    const age=now-Number(issued);
    if(age>=-120&&age<=28800){
      const expected=crypto.createHmac("sha256",signingKey).update(["warranty-owner-v1",id,actor.email,issued].join("|"),"utf8").digest("hex");
      validProof=timingSafeEqualText(proof,expected);
    }else if(!body?.ownerKey)throw httpError(403,"Phiên điều khiển đã hết hạn. Vui lòng tải lại trang.");
  }
  const provided=typeof body?.ownerKey==="string"?body.ownerKey:"";
  const validLegacy=legacyKey.length>=32&&provided.length<=512&&timingSafeEqualText(provided,legacyKey);
  if(!validProof&&!validLegacy) throw httpError(403,"Không có quyền điều khiển hệ thống.");
  if(typeof body.enabled!=="boolean") throw httpError(400,"Trạng thái không hợp lệ.");
  try {
    await (await controlRef()).update({enabled:body.enabled,updated_at:new Date().toISOString(),updated_by:actor.email});
    return getAdminConnection();
  } catch (_) { throw httpError(503, ADMIN_OFFLINE_MESSAGE); }
}
