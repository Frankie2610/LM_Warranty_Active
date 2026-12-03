import crypto from "node:crypto";

export const WARRANTY_MONTHS = 24;

export function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

export function normalizePhone(value) {
  return String(value || "").replace(/[^\d+]/g, "").trim();
}

export function normalizeSku(value) {
  return String(value || "").trim().toUpperCase();
}

export function normalizeWarranty(value) {
  return String(value || "").trim().toUpperCase().replace(/\s+/g, "");
}

export function normalizeName(value) {
  return String(value || "").trim().replace(/\s+/g, " ");
}

export function normalizeText(value) {
  return String(value || "").trim();
}

export function safeKey(value) {
  return Buffer.from(String(value || ""), "utf8").toString("base64url").replace(/=+$/g, "");
}

export function isValidFirebaseKey(value) {
  return Boolean(value) && !/[.#$/\[\]]/.test(value);
}

// Catalog rules synchronized with Shopify Admin V9.9.20 (watches and jewelry only; no eyewear or watch accessories).
const BRAND_RULES = [
  ['GUESS', /^(?:GW\d|[UW]\d{4}[A-Z]\d)/],
  ['TED BAKER', /^(?:BKP|BKGSV|TWG)\w/],
  ['PHILIPP PLEIN', /^(?:PW|PJ)\w/],
  ['ADIDAS', /^AO\w/],
  ['FURLA', /^(?:WW|FJ|FGWJ)\w/],
  ['LOCMAN ITALY', /^(?:D\d{3}[A-Z]|0\d{3}[A-Z]|05\d{4}[A-Z])/],
  ['VERSUS BY VERSACE', /^VSP\w|^S\d{8}$/],
  ['MISSONI', /^MWY\w/],
  ['FERRAGAMO', /^(?:SF\w|F(?:AP|AT|AZ|E|F[LTY]?|II|IW|Q)\d{6,}$|F4\d{7}$)/],
  ['VERSACE', /^(?:VE\w|V(?:AI|AM|BP|CO|K|\d)\w|DG[0-9]|100\d{4}1A|29G\d|P5Q\d)/],
  ['MASERATI', /^JM\d/],
  ['MORELLATO', /^(?:SCZ|SA(?:IW|YP|ZM|ZO|UP|VB|ER|ZP|NH)|SXU)\w/],
  ['VIVIENNE WESTWOOD', /^6[123]0\d{5}[A-Z0-9]/]
];
const BRAND_SKU_EXCEPTIONS = Object.freeze({"CANTON":"VERSUS BY VERSACE","CHRONO":"VERSACE","LADY":"FERRAGAMO","MINUETTO":"FERRAGAMO","MOSCOVA":"VERSUS BY VERSACE"});
const EXCLUDED_BRAND_SKUS = new Set(["FJ0206ETU","10034531A006214J090","10048281A006203J000","10048301A006203J000","20CRMINALLDSMALL","21CRBASFCHDSMAFCH","21CRBASLGNDSMALGN","21CRBASLLDSMALL","21CRCSHSWHFLTMEDWH","21CRCSHSYWFLTMEDYW","21CRMINACUSDSMACU","21CRMINAFCHDSMAFCH","4532760SX0E1000","5299810SX0E1000","6070520SX0E1000","60767902G0W1000","6397561LRP31090","6397561LRP39060","6560501QJ4M1000","8022562BLACK","8031705BLACK","8034712BLACK","8041752BLACK","8042417CAMEL","8043087WARMSAND","8044175NAVY","8049049PRIMROSEHỒNG","8049049PRIMROSEPINK","8051485WARMSAND","8051486BLACK","BB6391AI906","BB6620","BB6652AA09080999","BB6885AW12180750","BB6885AW57680999","BB7082AW57680002","BB7082AW57680999","BI1416AW07080412","CHC21SP100944001","CHC21SP10094423W","DGFI1341A006214J090","DGFI134DJMTKVO","DGVG419DJMTKOT","HDH020","HDTS024","JM121ATK14","JM225AVD92","JM225AVD93","JM5249JD01","JM5249JD02","VR8010014","VR8020014","VR8110017","VRSC00124","VRSC00224","VRSC00324","VRSC00424","VRSC00524","VRTC00124","VRTC00224","VRTC00324","VRTC00424","VSB020","VXLC020","VXNV020"]);
export const SUPPORTED_BRANDS = Object.freeze(BRAND_RULES.map(([brand]) => brand));
export function detectBrand(rawSku) {
  const sku = normalizeSku(rawSku);
  if (!sku || /^'?\d+$/.test(sku)) return '';
  const compact = sku.replace(/\s+/g, '');
  if (EXCLUDED_BRAND_SKUS.has(compact)) return '';
  if (Object.prototype.hasOwnProperty.call(BRAND_SKU_EXCEPTIONS, compact)) return BRAND_SKU_EXCEPTIONS[compact];
  return BRAND_RULES.find(([,re])=>re.test(sku))?.[0] || '';
}

// Only watches of the four named brands get 48 months. Jewelry retains 24 months.
export function warrantyMonthsForSku(rawSku) {
  const sku=normalizeSku(rawSku);
  const brand=detectBrand(sku);
  if (!brand) return 0;
  if (brand==='FERRAGAMO'||brand==='LOCMAN ITALY') return 48;
  if (brand==='PHILIPP PLEIN'&&/^PW\w/.test(sku)) return 48;
  if (brand==='VERSACE'&&/^(?:VE\w|V(?:AI|AM|BP|CO|K|\d)\w|29G\d|P5Q\d|CHRONO$)/.test(sku)) return 48;
  return WARRANTY_MONTHS;
}

export function randomWarrantyCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(5);
  let token = "";

  for (let i = 0; i < bytes.length; i++) {
    token += alphabet[bytes[i] % alphabet.length];
  }

  const now = new Date();
  const yy = String(now.getUTCFullYear()).slice(-2);
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");

  return `LM-${yy}${mm}${dd}-${token}`;
}

export function validateWarrantyInput(body = {}) {
  const data = {
    customerName: normalizeName(body.customerName),
    phone: normalizePhone(body.phone),
    email: normalizeEmail(body.email),
    sku: normalizeSku(body.sku),
    productName: normalizeText(body.productName),
    purchaseDate: normalizeText(body.purchaseDate),
    purchaseLocation: normalizeText(body.purchaseLocation || "Khác"),
    warrantyNumber: normalizeWarranty(body.warrantyNumber),
    warrantyPeriod: WARRANTY_MONTHS
  };

  data.brand = detectBrand(data.sku);
  data.warrantyPeriod = warrantyMonthsForSku(data.sku);

  if (data.customerName.length < 2) throw validation("Vui lòng nhập đầy đủ họ và tên khách hàng.");
  if (data.phone.length < 9 || data.phone.length > 15) throw validation("Số điện thoại chưa hợp lệ.");
  if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) throw validation("Email chưa hợp lệ.");
  if (!data.sku) throw validation("Vui lòng nhập SKU sản phẩm.");
  if (!data.brand) throw validation("SKU chưa nhận diện được thương hiệu.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data.purchaseDate)) throw validation("Ngày mua chưa hợp lệ.");
  if (!data.warrantyNumber || data.warrantyNumber.length < 6) throw validation("Số bảo hành chưa hợp lệ.");
  if (!isValidFirebaseKey(data.warrantyNumber)) throw validation("Số bảo hành không được chứa . # $ / [ ].");

  return data;
}

function validation(message) {
  const error = new Error(message);
  error.status = 400;
  error.publicMessage = message;
  return error;
}
