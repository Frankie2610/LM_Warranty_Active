import {json,httpError} from "../../lib/http.js";
import {applyCors} from "../../lib/cors.js";
import {softRateLimit} from "../../lib/rate-limit.js";
import {publicLookup} from "../../lib/warranty-service.js";
export default async function handler(req,res){
 try{
  if(applyCors(req,res))return;
  if(req.method==="GET"&&process.env.VERCEL_ENV==="preview"&&new URL(req.url||'/', 'https://warranty.invalid').searchParams.get('mailPreviewCheck')==='1'){
   softRateLimit(req,{key:'mail-preview-check',max:3,windowMs:60000});
   const {previewCheck}=await import('../../lib/warranty-email-preview.mjs');
   return json(res,200,await previewCheck());
  }
  if(req.method==="GET")return json(res,200,{ok:true,service:"lm-warranty-vercel",version:"9.9.9",auth:"shopify-customer-account",appProxy:false});
  if(req.method!=="POST"){res.setHeader("Allow","GET, POST, OPTIONS");return json(res,405,{error:"Phương thức không hỗ trợ."});}
  softRateLimit(req,{key:"public-warranty-lookup",max:10,windowMs:60000});
  const body=typeof req.body==="string"?JSON.parse(req.body):req.body||{};
  if(body.action!=="lookup")throw httpError(400,"Yêu cầu không hợp lệ.");
  const code=String(body.warrantyNumber||"").trim().toUpperCase().replace(/\s+/g,"");
  if(!/^[A-Z0-9_-]{6,100}$/.test(code))throw httpError(400,"Số bảo hành chưa hợp lệ.");
  const secret=process.env.WARRANTY_RECAPTCHA_SECRET;
  if(secret){if(typeof body.captchaToken!=="string"||!body.captchaToken)throw httpError(400,"Vui lòng xác minh CAPTCHA.");
   const p=await fetch("https://www.google.com/recaptcha/api/siteverify",{method:"POST",body:new URLSearchParams({secret,response:body.captchaToken}),signal:AbortSignal.timeout(5000)});
   const v=await p.json();if(!v.success)throw httpError(400,"CAPTCHA không hợp lệ hoặc đã hết hạn.");
  }
  const result=await publicLookup(code);return json(res,200,result);
 }catch(e){return json(res,Number(e?.status||500),{error:e?.publicMessage||"Không thể tra cứu bảo hành. Vui lòng thử lại."});}
}
