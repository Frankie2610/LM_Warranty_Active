// Safe staging-only probe: no database operations, no valid recipient or send event.
export async function previewCheck(){
  if(process.env.VERCEL_ENV!=='preview')return {ok:false};
  const url=process.env.WARRANTY_EMAIL_URL,token=process.env.WARRANTY_EMAIL_TOKEN;
  async function connection(){
    if(!token||!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url||''))return 'not_configured';
    try{
      const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token,eventId:''}),redirect:'follow',signal:AbortSignal.timeout(12000)});
      if(!r.ok)return 'http_error';
      const d=await r.json();
      return d.status==='invalid_data'?'authenticated_no_send':d.status==='unauthorized'?'unauthorized':'unexpected_response';
    }catch{return 'unavailable';}
  }
  async function card(){
    try{
      const {renderStoredCard}=await import('./warranty-card.mjs');
      const png=await renderStoredCard({number:'TEST-LM001',brand:'VERSACE',sku:'VE5R00226',product:'SẢN PHẨM THỬ NGHIỆM',owner:'KHÁCH HÀNG MẪU',phoneMasked:'•••• 0000',start:'19/12/2026',end:'19/12/2030',period:'48 tháng',activation:'19/12/2026',state:'active',remaining:1461,ratio:1});
      return {ok:true,width:png.readUInt32BE(16),height:png.readUInt32BE(20),bytes:png.length};
    }catch{return {ok:false};}
  }
  const [auth,image]=await Promise.all([connection(),card()]);
  return {ok:auth==='authenticated_no_send'&&image.ok,environment:'preview',emailConnection:auth,card:image,realEmailAttempted:false,customerDataAccessed:false};
}
