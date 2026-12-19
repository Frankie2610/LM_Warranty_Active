// Adapted from L&M's canonical v4 4K Canvas renderer in the supplied Admin Liquid.
// Assets are provided by the server, never by public request payloads.
import {createCanvas, GlobalFonts, loadImage} from '@napi-rs/canvas';
import {fileURLToPath} from 'node:url';
import {readFileSync} from 'node:fs';
const path = name => fileURLToPath(new URL('../assets/'+name, import.meta.url));
if (!GlobalFonts.registerFromPath(path('LiberationSans-Regular.ttf'), 'LM Sans') ||
    !GlobalFonts.registerFromPath(path('LiberationSans-Bold.ttf'), 'LM Sans'))
  throw new Error('Card fonts unavailable');
const catalog = JSON.parse(readFileSync(path('lm-warranty-product-images.json'),'utf8'));
const STORE = 'https://cdn.shopify.com/s/files/1/0862/7906/1824/';
const LOGO = STORE + 'files/L_M_Logo__White.png?v=1796880463';
function approvedImage(url) {
  try {const u=new URL(url);return u.protocol==='https:' && u.hostname==='cdn.shopify.com' &&
    !u.username && !u.password && !u.port && u.pathname.startsWith('/s/files/1/0862/7906/1824/');}
  catch {return false;}
}
export async function fetchCardImage(url,fetcher=fetch) {
  if (!approvedImage(url)) throw new Error('Unapproved image asset');
  const r=await fetcher(url,{redirect:'error',signal:AbortSignal.timeout(7000)});
  if(!r.ok || !/^image\/(?:png|jpeg|webp)(?:;|$)/i.test(r.headers.get('content-type')||'')) throw new Error('Image unavailable');
  const cap=8*1024*1024;
  if(Number(r.headers.get('content-length')||0)>cap) throw new Error('Image too large');
  const reader=r.body.getReader(); const chunks=[]; let total=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.length;if(total>cap)throw new Error('Image too large');chunks.push(Buffer.from(value));}}
  finally{await reader.cancel().catch(()=>{});}
  return loadImage(Buffer.concat(chunks));
}
export async function renderStoredCard(model,fetcher=fetch){
  const imageUrl=catalog[String(model.sku).trim().toUpperCase()];
  const [logo,watch]=await Promise.all([fetchCardImage(LOGO,fetcher),imageUrl?fetchCardImage(imageUrl,fetcher):null]);
  return renderCard(model,{logo,watch});
}
  function wrapCanvas(ctx,value,maxWidth){
    const words=String(value||'—').split(/\s+/),out=[];let line='';
    for(const word of words){
      const next=line?line+' '+word:word;
      if(ctx.measureText(next).width<=maxWidth){line=next;continue;}
      if(line){out.push(line);line='';}
      for(const ch of Array.from(word)){
        if(line&&ctx.measureText(line+ch).width>maxWidth){out.push(line);line='';}
        line+=ch;
      }
    }
    if(line)out.push(line);return out.length?out:['—'];
  }
  function fitImage(ctx,img,x,y,w,h){const scale=Math.min(w/img.width,h/img.height),iw=img.width*scale,ih=img.height*scale;ctx.drawImage(img,x+(w-iw)/2,y+(h-ih)/2,iw,ih);}
  export async function renderCard(c,{logo=null,watch=null}={}){
    // LM canonical PNG v4: 3840 × 2160 (4K), fixed 16:9, identical renderer on both portals.
    const W=1200,H=675,S=3.2,forest='#314533',gold='#D6B77B',ink='#203629',muted='#505A52',white='#FFFFFF';
    const canvas=createCanvas(W*S,H*S);
    const ctx=canvas.getContext('2d');if(!ctx)throw Error('Canvas unavailable');ctx.scale(S,S);ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';
    const font=(size,weight=600)=>{ctx.font=`${weight} ${size}px "LM Sans", sans-serif`;};
    const text=(value,x,y,size,color=ink,weight=600)=>{font(size,weight);ctx.fillStyle=color;ctx.textBaseline='top';ctx.fillText(String(value??'—'),x,y);};
    const rect=(x,y,w,h,color)=>{ctx.fillStyle=color;ctx.fillRect(x,y,w,h);};
    function layoutBlock(value,w,maxLines,size,minSize,weight=600){
      const str=String(value||'—').trim().replace(/\s+/g,' ')||'—';let lines;
      for(;size>=minSize;size--){font(size,weight);lines=wrapCanvas(ctx,str,w);if(lines.length<=maxLines)break;}
      size=Math.max(size,minSize);font(size,weight);lines=wrapCanvas(ctx,str,w);
      if(lines.length>maxLines){lines=lines.slice(0,maxLines);let last=lines[maxLines-1];while(last&&ctx.measureText(last+'…').width>w)last=Array.from(last).slice(0,-1).join('');lines[maxLines-1]=last+'…';}
      return {lines,size,weight,height:lines.length*size+(lines.length-1)*5};
    }
    function paintBlock(layout,x,y,color=ink){
      layout.lines.forEach((line,i)=>text(line,x,y+i*(layout.size+5),layout.size,color,layout.weight));
    }
    function block(value,x,y,w,maxLines,size,minSize,color=ink,weight=600){
      const layout=layoutBlock(value,w,maxLines,size,minSize,weight);paintBlock(layout,x,y,color);return layout.height;
    }
    rect(0,0,W,H,white);rect(0,0,W,140,forest);rect(0,137,W,3,gold);
    // Logo is the original admin mark, trimmed of transparent margins and fixed in a 92 × 92 box.
    if(logo)fitImage(ctx,logo,37,24,92,92);else{text('L&M',37,40,34,white,700);text('Luxury Timepieces',37,84,12,gold);}
    text('THẺ BẢO HÀNH ĐIỆN TỬ',160,34,22,gold,700);
    block(c.number,160,72,590,2,30,20,white,700);
    const states={active:['Đang hiệu lực',gold],expired:['Đã hết hạn','#F0A39A'],future:['Chưa đến ngày mua','#E9B86B'],unknown:['Chưa rõ thời hạn','#E9B86B']};
    const [headline,statusColor]=states[c.state]||states.unknown;
    ctx.save();ctx.translate(785,41);ctx.scale(1.9,1.9);ctx.strokeStyle=statusColor;ctx.lineWidth=1.5;ctx.lineJoin='round';ctx.lineCap='round';ctx.beginPath();ctx.moveTo(16,3.4);ctx.lineTo(27,7.8);ctx.lineTo(27,15.9);ctx.bezierCurveTo(27,22,22.4,26.4,16,28.9);ctx.bezierCurveTo(9.6,26.4,5,22,5,15.9);ctx.lineTo(5,7.8);ctx.closePath();ctx.stroke();ctx.beginPath();if(c.state==='active'){ctx.moveTo(11.5,16);ctx.lineTo(14.6,19.1);ctx.lineTo(20.6,12.7);}else if(c.state==='expired'){ctx.moveTo(12,12);ctx.lineTo(20,20);ctx.moveTo(20,12);ctx.lineTo(12,20);}else{ctx.moveTo(16,11);ctx.lineTo(16,17);ctx.moveTo(16,21);ctx.lineTo(16.1,21);}ctx.stroke();ctx.restore();
    block(headline,857,42,305,1,24,18,white,700);
    const sub=c.state==='active'?`Đến ${c.end}`:c.state==='expired'?`Hết hạn vào ${c.end}`:c.state==='future'?`Ngày mua từ ${c.start}`:'Cần bổ sung hồ sơ';
    block(sub,857,81,305,1,18,14,statusColor,500);
    const brand=layoutBlock(c.brand,320,1,19,15,700);
    const product=layoutBlock(c.product,320,3,24,17,700);
    const sku=layoutBlock('SKU · '+String(c.sku||'—'),320,2,17,13,500);
    const imageGap=14,brandGap=9,productGap=11;
    const groupHeight=300+imageGap+brand.height+brandGap+product.height+productGap+sku.height;
    const top=Math.round(140+(485-groupHeight)/2);
    if(watch)fitImage(ctx,watch,50,top,300,300);else{ctx.strokeStyle='#D6DBD4';ctx.lineWidth=1;ctx.strokeRect(50,top,300,300);font(19,500);text('Chưa có ảnh sản phẩm',200-ctx.measureText('Chưa có ảnh sản phẩm').width/2,top+140,19,muted,500);}
    let productY=top+300+imageGap;
    paintBlock(brand,40,productY,'#79582D');productY+=brand.height+brandGap;
    paintBlock(product,40,productY);productY+=product.height+productGap;
    paintBlock(sku,40,productY,muted);
    rect(380,165,1,435,'#D6DBD4');
    const fields=[['Tên khách hàng',String(c.owner||'').trim().toLocaleUpperCase('vi-VN')||'CHƯA CẬP NHẬT'],['Số điện thoại',c.phoneMasked],['Ngày mua',c.start],['Thời hạn bảo hành',c.period],['Ngày kích hoạt',c.activation],['Hết hạn bảo hành',c.end]];
    const hasProgress=c.ratio!==null&&c.ratio!==undefined&&Number.isFinite(Number(c.ratio))&&c.state!=='future'&&Number.isFinite(Number(c.remaining))&&c.remaining!==null;
    const layouts=fields.map(([label,value],i)=>({label,value:layoutBlock(value,350,2,25,17,i===5?700:600)}));
    const valueOffset=24,rowPadding=26,rowGap=24,progressHeight=hasProgress?64:0;
    const rowHeights=[0,1,2].map(i=>rowPadding+Math.max(layouts[i*2].value.height,layouts[i*2+1].value.height));
    const detailsHeight=rowHeights.reduce((sum,h)=>sum+h,0)+rowGap*2+progressHeight;
    let y=Math.round(140+(485-detailsHeight)/2);
    for(let row=0;row<3;row++){
      for(let col=0;col<2;col++){
        const i=row*2+col,x=col?803:410,field=layouts[i];
        if(i===5)rect(x-10,y,3,rowHeights[row],gold);
        text(field.label,x,y,17,muted,500);paintBlock(field.value,x,y+valueOffset);
      }
      y+=rowHeights[row];
      if(row<2){rect(410,y+11,749,1,'#E5E8E2');y+=rowGap;}
    }
    if(hasProgress){
      const ratio=Math.max(0,Math.min(1,Number(c.ratio))),days=Math.max(0,Math.round(Number(c.remaining)));const label=days>=60?`~${Math.round(days/30.4375)} tháng (${days} ngày)`:`${days} ngày`;
      y+=26;text('Thời gian còn lại',410,y,18,muted,500);font(20);text(label,1159-ctx.measureText(label).width,y-2,20,ink);rect(410,y+29,749,7,'#D6DBD4');rect(410,y+29,749*ratio,7,forest);
    }
    // No unsigned verification QR in the exported artwork. Existing on-screen QR is unchanged.
    rect(0,625,W,50,forest);text('LMTIMEPIECE.COM',40,641,17,white,600);text('EST. 2018',1060,641,16,gold,600);
    return canvas.toBuffer('image/png');
}
