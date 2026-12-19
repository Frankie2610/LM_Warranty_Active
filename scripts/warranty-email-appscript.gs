// L&M | Chỉ backend Warranty gọi doPost. Một yêu cầu cho một khách.
// POST JSON: {token,eventId,mode:"activation"|"resend",email,customerName,
// items:[{warrantyNumber,brand,productName,sku,purchaseDate,expiryDate,warrantyMonths,cardPngBase64}]}
// Ngày DD/MM/YYYY. Mỗi lần gửi lại có chủ đích dùng ID mới. Retry giữ ID cũ.
// V9.9.38: đối chiếu thư trả về theo mã riêng của mỗi lần gửi. Không xác nhận khách đã đọc/nhận.
// Backend lưu lịch sử lâu dài và chặn gửi trùng. Script giữ ID đã gửi 7 ngày.
function setupKey() {
  const p = PropertiesService.getScriptProperties();
  if (!p.getProperty('MAIL_TOKEN'))
    p.setProperty('MAIL_TOKEN', Utilities.getUuid() + Utilities.getUuid());
}

function doPost(e) {
  const reply = (status,extra={}) => ContentService.createTextOutput(JSON.stringify({status,...extra}))
    .setMimeType(ContentService.MimeType.JSON);
  const p = PropertiesService.getScriptProperties();
  const secret = p.getProperty('MAIL_TOKEN');
  let d;
  try { d = JSON.parse(e.postData.contents); }
  catch (_) { return reply('invalid_request'); }
  if (!secret || !d || d.token !== secret) return reply('unauthorized');
  if (d.action === 'delivery_status') {
    try { return reply('delivery_checked', {results: checkDeliveryBatch_(d.events)}); }
    catch (_) { return reply('delivery_unavailable'); }
  }
  if (d.action && d.action !== 'send') return reply('invalid_request');
  const mode = d.mode || 'activation';
  if (typeof d.eventId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(d.eventId)
    || !['activation','resend'].includes(mode)
    || typeof d.email !== 'string' || d.email.length > 254
    || !/^[^@\s,;<>"]+@[^@\s,;<>"]+\.[^@\s,;<>"]+$/.test(d.email)
    || !Array.isArray(d.items) || !d.items.length || d.items.length > 30
    || (d.customerName != null && (typeof d.customerName !== 'string' || d.customerName.length > 200)))
    return reply('invalid_data');

  const key = 'MAIL_EVENT_' + d.eventId;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return reply('busy');
  try {
    const old = p.getProperty(key);
    if (old) return reply(/^sent($|:)/.test(old) ? 'already_sent' : 'needs_review', /^sent:\d+:tracked$/.test(old) ? {trackingVersion:1} : {});
    const trackingRef = deliveryRef_(d.eventId);
    const files = [], numbers = new Set();
    let size = 0;
    for (const i of d.items) {
      if (!i || !['warrantyNumber','brand','productName','sku','purchaseDate','expiryDate','warrantyMonths']
        .every(k => ['string','number'].includes(typeof i[k]) && String(i[k]).trim() && String(i[k]).length <= 200))
        return reply('invalid_data');
      const num = String(i.warrantyNumber).trim();
      if (numbers.has(num)) return reply('duplicate_card');
      numbers.add(num);
      if (typeof i.cardPngBase64 !== 'string' || !i.cardPngBase64) return reply('missing_png');
      const b = i.cardPngBase64.replace(/^data:image\/png;base64,/i,'');
      size += Math.ceil(b.length * 3 / 4);
      if (size > 12 * 1024 * 1024) return reply('too_large');
      let bytes;
      try { bytes = Utilities.base64Decode(b); }
      catch (_) { return reply('invalid_png'); }
      if (bytes.length < 57 || ![137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82]
          .every((v,j) => (bytes[j]&255) === v)
          || ![0,0,0,0,73,69,78,68,174,66,96,130].every((v,j) => (bytes[bytes.length-12+j]&255) === v))
        return reply('invalid_png');
      files.push(Utilities.newBlob(bytes,'image/png','LM-Warranty-'+num.replace(/[^a-z0-9_-]/gi,'_')+'.png'));
    }
    const url = 'https://lmtimepiece.com/pages/chinh-sach-bao-hanh-kiem-tra-bao-hanh';
    const title = mode === 'resend' ? 'Gửi lại thẻ bảo hành điện tử' : 'Kích hoạt bảo hành điện tử thành công';
    const greeting = 'Kính gửi Quý Khách hàng,';
    const intro = mode === 'resend'
      ? 'L&amp;M Luxury Timepieces trân trọng gửi lại thẻ bảo hành điện tử theo yêu cầu của Quý Khách hàng.'
      : 'Cảm ơn Quý Khách hàng đã tin tưởng lựa chọn L&amp;M Luxury Timepieces. Chúng tôi xin xác nhận sản phẩm của Quý Khách hàng đã được kích hoạt bảo hành điện tử thành công.';
    const note = 'Thẻ bảo hành điện tử (PNG) được đính kèm trong email này. Quý Khách hàng vui lòng lưu lại thẻ và sử dụng đường dẫn bên dưới để tra cứu thông tin bảo hành mới nhất.';
    const esc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
    const rows = d.items.map(i => [i.brand+' · '+i.productName,'SKU: '+i.sku,'Số bảo hành: '+i.warrantyNumber,
      'Ngày mua: '+i.purchaseDate,'Thời hạn bảo hành: '+i.warrantyMonths+' tháng','Ngày hết hạn: '+i.expiryDate]);
    const detailRow = (label, value, last) => `
      <tr><td width="42%" valign="top" style="padding:11px 10px 11px 0;font:13px/1.5 Arial,sans-serif;color:#556457;${last?'':'border-bottom:1px solid #e6e9e3;'}">${esc(label)}</td>
      <td width="58%" valign="top" align="right" style="padding:11px 0 11px 8px;font:600 14px/1.5 Arial,sans-serif;color:#263e2d;overflow-wrap:anywhere;word-break:break-word;${last?'':'border-bottom:1px solid #e6e9e3;'}">${esc(value)}</td></tr>`;
    const cards = d.items.map(i => `
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#f7f7f3" style="width:100%;table-layout:fixed;background:#f7f7f3;border:1px solid #dce2d8;border-radius:10px;">
        <tr><td style="padding:20px 19px 7px;">
          <p style="margin:0 0 7px;font:bold 11px/1.5 Arial,sans-serif;text-transform:uppercase;letter-spacing:1.2px;color:#846737;overflow-wrap:anywhere;word-break:break-word;">${esc(i.brand)}</p>
          <p style="margin:0 0 7px;font:bold 19px/1.4 Arial,sans-serif;color:#263e2d;overflow-wrap:anywhere;word-break:break-word;">${esc(i.productName)}</p>
          <p style="margin:0 0 13px;font:13px/1.5 Arial,sans-serif;color:#556457;overflow-wrap:anywhere;word-break:break-word;">SKU · ${esc(i.sku)}</p>
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;table-layout:fixed;border-top:1px solid #dce2d8;">
            ${detailRow('Số bảo hành',i.warrantyNumber)}
            ${detailRow('Ngày mua',i.purchaseDate)}
            ${detailRow('Thời hạn bảo hành',i.warrantyMonths+' tháng')}
            ${detailRow('Ngày hết hạn',i.expiryDate,true)}
          </table>
        </td></tr>
      </table>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td height="12" style="font-size:0;line-height:0;">&nbsp;</td></tr></table>`).join('');
    const html = `<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">
<style>@media only screen and (max-width:480px){.lm-outer{padding:0!important;}.lm-body{padding:25px 19px!important;}.lm-title{font-size:25px!important;line-height:1.3!important;}.lm-footer{padding:23px 19px!important;}}</style></head>
<body style="margin:0;padding:0;background:#f0f1ed;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
  <div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${esc(title)} tại L&amp;M Luxury Timepieces. Thẻ bảo hành điện tử được đính kèm.</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#f0f1ed" style="width:100%;background:#f0f1ed;">
    <tr><td align="center" class="lm-outer" style="padding:30px 12px;">
      <!--[if mso]><table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0"><tr><td><![endif]-->
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#ffffff" style="width:100%;max-width:600px;background:#ffffff;border:1px solid #dfe4dc;">
        <tr><td align="center" bgcolor="#314533" style="padding:9px 16px 14px;background:#314533;border-bottom:3px solid #d6b77b;">
          <img src="https://cdn.shopify.com/s/files/1/0862/7906/1824/files/L_M_Logo__White.png?v=1796880463" width="108" height="108" alt="L&amp;M Luxury Timepieces" style="display:block;width:108px;max-width:100%;height:auto;margin:0 auto;border:0;color:#ffffff;font:16px Arial,sans-serif;">
        </td></tr>
        <tr><td class="lm-body" style="padding:32px 34px 28px;font:15px/1.65 Arial,sans-serif;color:#263e2d;">
          <p style="margin:0 0 9px;font:bold 11px/1.5 Arial,sans-serif;letter-spacing:1.6px;text-transform:uppercase;color:#846737;">Bảo hành điện tử</p>
          <h1 class="lm-title" style="margin:0 0 24px;font:bold 30px/1.24 Georgia,'Times New Roman',serif;color:#263e2d;">${esc(title)}</h1>
          <p style="margin:0 0 10px;font-weight:bold;">${esc(greeting)}</p>
          <p style="margin:0 0 25px;">${intro}</p>
          <p style="margin:0 0 10px;font:bold 12px/1.5 Arial,sans-serif;letter-spacing:.7px;text-transform:uppercase;color:#556457;">Thông tin bảo hành</p>
          ${cards}
          <p style="margin:12px 0 21px;font:14px/1.65 Arial,sans-serif;color:#455549;">${esc(note)}</p>
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td align="center" bgcolor="#314533" style="background:#314533;border-radius:6px;">
            <a href="${url}" target="_blank" style="display:block;padding:16px 10px;border:1px solid #314533;border-radius:6px;font:bold 13px/1.5 Arial,sans-serif;text-decoration:none;letter-spacing:.5px;color:#ffffff;text-align:center;">KIỂM TRA BẢO HÀNH</a>
          </td></tr></table>
          <p style="margin:25px 0 0;font:15px/1.65 Arial,sans-serif;">Trân trọng,<br><strong>L&amp;M Luxury Timepieces</strong></p>
        </td></tr>
        <tr><td align="center" class="lm-footer" bgcolor="#f7f7f3" style="background:#f7f7f3;border-top:1px solid #e2e6df;padding:24px 34px;">
          <p style="margin:0 0 6px;font:bold 13px/1.5 Arial,sans-serif;color:#263e2d;">L&amp;M Luxury Timepieces</p>
          <p style="margin:0 0 7px;font:13px/1.5 Arial,sans-serif;overflow-wrap:anywhere;"><a href="https://lmtimepiece.com" style="color:#314533;text-decoration:underline;">lmtimepiece.com</a> &nbsp;·&nbsp; <a href="mailto:support@lmtimepiece.com" style="color:#314533;text-decoration:underline;">support@lmtimepiece.com</a></p>
          <p style="margin:0;font:12px/1.6 Arial,sans-serif;color:#626d62;">Email thông báo bảo hành điện tử từ L&amp;M.</p>
          ${trackingRef?`<p style="margin:6px 0 0;font:10px/1.45 Arial,sans-serif;color:#626d62;">Mã tham chiếu: ${trackingRef}</p>`:''}
        </td></tr>
      </table>
      <!--[if mso]></td></tr></table><![endif]-->
    </td></tr>
  </table>
</body></html>`;
    if (MailApp.getRemainingDailyQuota() < 1) return reply('quota_exceeded');
    const now = Date.now();
    if (now - Number(p.getProperty('LAST_CLEAN') || 0) > 86400000) {
      const all = p.getProperties();
      Object.keys(all).forEach(k => {
        if (k.startsWith('MAIL_EVENT_') && /^sent:\d+(?::tracked)?$/.test(all[k]) && now-Number(all[k].split(':')[1]) > 7*86400000) p.deleteProperty(k);
      });
      p.setProperty('LAST_CLEAN',String(now));
    }
    p.setProperty(key,'processing');
    MailApp.sendEmail({to:d.email, name:'L&M Luxury Timepieces',subject:'[L&M] '+title+(trackingRef?' · '+trackingRef:''),
      body:[greeting,intro.replace(/&amp;/g,'&'),...rows.map(r=>r.join('\n')),note,url,'L&M Luxury Timepieces',...(trackingRef?['Mã tham chiếu: '+trackingRef]:[])].join('\n\n'),
      htmlBody:html,attachments:files,replyTo:'support@lmtimepiece.com'});
    p.setProperty(key,'sent:'+Date.now()+(trackingRef?':tracked':''));
    return reply('sent',trackingRef?{trackingVersion:1}:{});
  } catch (_) { return reply('needs_review'); }
  finally { lock.releaseLock(); }
}


// Chạy một lần từ nút Run để Google yêu cầu cấp quyền đọc thông báo trả thư.
// Không gửi email, không xóa, không đánh dấu đã đọc, không ghi nội dung hộp thư.
function authorizeDeliveryMonitor() {
  GmailApp.search('in:anywhere {from:mailer-daemon from:postmaster} newer_than:1d',0,1);
  console.log('Delivery monitor authorized — no email sent.');
}
function deliveryRef_(id) {
  return typeof id==='string' && /^[a-f0-9]{64}$/.test(id) ? 'LMW-'+id.slice(0,24).toUpperCase() : '';
}
function mailbox_(v) { return String(v||'').trim().toLowerCase(); }
function decodeMimeWords_(value) {
  return String(value||'').replace(/\?=\s+=\?/g,'?==?').replace(/=\?([^?]+)\?([bq])\?([^?]+)\?=/gi,(_,charset,enc,data)=>{
    try {
      let bytes;
      if (enc.toLowerCase()==='b') bytes=Utilities.base64Decode(data);
      else {
        bytes=[];const q=data.replace(/_/g,' ');
        for(let i=0;i<q.length;i++){
          if(q[i]==='='&&/^[0-9a-f]{2}$/i.test(q.slice(i+1,i+3))){bytes.push(parseInt(q.slice(i+1,i+3),16));i+=2;}
          else bytes.push(q.charCodeAt(i));
        }
        bytes=bytes.map(n=>n>127?n-256:n);
      }
      return Utilities.newBlob(bytes).getDataAsString(charset);
    } catch (_) {return '';}
  });
}
// Chỉ phân loại DSN chuẩn MIME, không suy ra từ chữ "failure" trong thư thường.
// Tách từng block người nhận; không lấy mã lỗi của địa chỉ khác.
function parseDeliveryReport_(raw,from,receivedAt) {
  const sender=String(from||'').toLowerCase();
  if(!/(?:^|[<\s])(?:mailer-daemon|postmaster)@[^>\s]+/.test(sender))return null;
  const txt=String(raw||'').replace(/\r\n/g,'\n').replace(/\r/g,'\n');
  const header=txt.split('\n\n',1)[0].replace(/\n[ \t]+/g,' ');
  if(!/^content-type:\s*multipart\/report\b[^\n]*report-type\s*=\s*"?delivery-status\b/im.test(header))return null;
  // Headers-only returns generally include the original Subject (possibly RFC 2047 encoded).
  const unfolded=txt.replace(/\n[ \t]+/g,' ');
  const refs=new Set();
  for(const line of unfolded.split('\n')){
    if(!/^subject:/i.test(line))continue;
    for(const match of decodeMimeWords_(line).matchAll(/\bLMW-[A-F0-9]{24}\b/gi))refs.add(match[0].toUpperCase());
  }
  if(refs.size!==1)return null;
  const section=txt.match(/(?:^|\n)Content-Type:\s*message\/delivery-status\b[^\n]*(?:\n[^\n]+)*?\n\n([\s\S]*?)(?=\n--|$)/i);
  if(!section)return null;
  const fields=section[1].replace(/\n[ \t]+/g,' ').split(/\n\s*\n/);
  const failures=[];
  for(const block of fields){
    const get=name=>{const m=block.match(new RegExp('^'+name+':\\s*(.*)$','im'));return m?m[1].trim():'';};
    const action=get('Action').toLowerCase(),status=get('Status').match(/^([45]\.\d{1,3}\.\d{1,3})(?:\s|$)/);
    if(action!=='failed'||!status)continue;
    const recipients=[get('Original-Recipient'),get('Final-Recipient')].filter(Boolean).map(v=>mailbox_(v.replace(/^[^;]*;\s*/,'')));
    if(!recipients.length)continue;
    failures.push({recipients,state:status[1]==='5.1.1'?'invalid_recipient':'delivery_failed',smtpCode:status[1],bounceAt:receivedAt});
  }
  return failures.length?{ref:[...refs][0],failures}:null;
}
// Read-only check of bounded DSN search; no arbitrary message contents returned.
// If a search is incomplete (limits, errors, old events), never imply delivery.
function checkDeliveryBatch_(events) {
  if(!Array.isArray(events)||events.length<1||events.length>8)throw Error('invalid batch');
  const now=Date.now(),checkedAt=new Date(now).toISOString(),day=86400000;
  const rows=events.map(e=>{
    const ms=Date.parse(e&&e.sentAt);
    if(!e||!deliveryRef_(e.eventId)||typeof e.email!=='string'||e.email.length>254||!/^[^@\s,;<>"]+@[^@\s,;<>"]+\.[^@\s,;<>"]+$/.test(e.email)||!Number.isFinite(ms)||ms>now+5*60000)throw Error('invalid event');
    return {eventId:e.eventId,email:mailbox_(e.email),ref:deliveryRef_(e.eventId),ms};
  });
  const eligible=rows.filter(r=>r.ms>=now-30*day);
  const results=new Map(rows.map(r=>[r.eventId,{eventId:r.eventId,state:'unconfirmed',checkedAt,complete:false}]));
  if(!eligible.length)return [...results.values()];
  // Use Gmail search's epoch-second date filter to avoid timezone ambiguity.
  const since=Math.floor((Math.min(...eligible.map(r=>r.ms))-day)/1000);
  const query='in:anywhere {from:mailer-daemon from:postmaster} after:'+since;
  let complete=true,count=0;
  try {
    for(let offset=0;offset<100;offset+=20){
      const threads=GmailApp.search(query,offset,20);
      for(const thread of threads){
        for(const msg of thread.getMessages()){
          if(++count>200){complete=false;break;}
          const stamp=msg.getDate().getTime();
          if(stamp<since*1000)continue;
          // Ignore unrelated messages from Gmail threads before reading raw data.
          const from=msg.getFrom();
          if(!/(?:^|[<\s])(?:mailer-daemon|postmaster)@[^>\s]+/i.test(from))continue;
          const contentType=String(msg.getHeader('Content-Type')||'');
          if(!/multipart\/report/i.test(contentType))continue;
          const report=parseDeliveryReport_(msg.getRawContent(),from,new Date(stamp).toISOString());
          if(!report)continue;
          for(const row of eligible){
            if(report.ref!==row.ref||stamp<row.ms-120000)continue;
            for(const f of report.failures){
              if(!f.recipients.includes(row.email))continue;
              const old=results.get(row.eventId);
              if(old.state==='invalid_recipient'||(old.state==='delivery_failed'&&f.state!=='invalid_recipient'))continue;
              results.set(row.eventId,{eventId:row.eventId,state:f.state,smtpCode:f.smtpCode,bounceAt:f.bounceAt,checkedAt,complete:true});
            }
          }
        }
        if(count>200)break;
      }
      if(count>200||threads.length<20)break;
      if(offset===80)complete=false;
    }
  }catch(_){complete=false;}
  for(const row of eligible){
    const r=results.get(row.eventId);
    if(r.state==='unconfirmed')r.complete=complete;
  }
  return [...results.values()];
}
