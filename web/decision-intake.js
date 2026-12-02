const pendingOperations=new Map();
async function operationId(key,payload){
  const bytes=new TextEncoder().encode(JSON.stringify(payload));
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  const signature=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
  let previous=pendingOperations.get(key);
  try {previous=JSON.parse(sessionStorage.getItem(key))||previous;} catch {}
  if(previous?.signature===signature)return previous.id;
  const record={signature,id:crypto.randomUUID()};
  pendingOperations.set(key,record);
  try {sessionStorage.setItem(key,JSON.stringify(record));} catch {}
  return record.id;
}
function completeOperation(key){
  pendingOperations.delete(key);
  try {sessionStorage.removeItem(key);} catch {}
}
const keys=['kind','size','pressure','material','connection','quantity'];
const labels=[['阀门类型','Valve type'],['公称尺寸','Nominal size'],['压力等级','Pressure class'],['具体材质牌号','Material grade'],['连接方式','End connection'],['需求数量（件）','Required units']];
export function suggestValve(text){
  const unitPattern=/(?<![\w.])([+-]?\d[\d,.]*)\s*(?:件|只|台|pcs\b|pieces\b|units\b)/gi;
  const quantities=[...text.matchAll(unitPattern)],quantity=quantities[0];
  const range=/\d[\d,.]*\s*(?:件|只|台|pcs|pieces|units)?\s*(?:至|到|[-–—~～]|\bto\b)\s*\d[\d,.]*\s*(?:件|只|台|pcs\b|pieces\b|units\b)/i.test(text);
  const units=quantities.length===1 && !range && /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(quantity[1])
    ? Number(quantity[1].replaceAll(',','')) : null;
  // A quantity such as “316 pieces” is not evidence of a material grade.
  const specs=text.replace(unitPattern,' ');
  const patterns=[/球阀|闸阀|止回阀|截止阀|蝶阀|(?:ball|gate|check|globe|butterfly)\s+valve/i,/\bDN\s*\d+(?:\.\d+)?|\bNPS\s*\d+(?:(?:\s+|-)\d+\/\d+|\/\d+|\.\d+)?/i,
    /\bPN\s*\d+(?:\.\d+)?|(?:class|cl)\s*\d+/i,/(?<![\w.])(?:(?:(?:SS|SUS|AISI)\s*)?(?:316L?|304L?)|CF8M?|WCB|双相钢\s*2205)(?!\w|\.\d)/i,
    /法兰|对焊|承插焊|螺纹|flanged|butt\s?weld|socket\s?weld|threaded/i];
  const result={};
  let unparsed=specs;
  for(const [i,pattern] of patterns.entries()){
    const match=unparsed.match(pattern);
    result[keys[i]]=match?.[0]||'';
    if(match)unparsed=unparsed.replace(match[0],' ');
  }
  result.quantity=units>=1&&units<=1000000?units:'';
  return result;
}
async function encodePhoto(file,t){
  if(!file?.size)return '';
  if(file.size>12*1024*1024||!['image/jpeg','image/png','image/webp'].includes(file.type))throw Error(t('请选择小于 12 MB 的 JPG、PNG 或 WebP 照片。','Choose a JPG, PNG or WebP under 12 MB.'));
  const img=await createImageBitmap(file);
  try{
    if(!img.width||!img.height)throw Error(t('无法读取照片','Unreadable photo'));
    const scale=Math.min(1,1200/Math.max(img.width,img.height)),canvas=document.createElement('canvas');
    canvas.width=Math.max(1,Math.round(img.width*scale));canvas.height=Math.max(1,Math.round(img.height*scale));
    canvas.getContext('2d').drawImage(img,0,0,canvas.width,canvas.height);
    const out=canvas.toDataURL('image/png').split(',')[1];
    if(!out||out.length>4800000)throw Error(t('照片太大，请裁剪后重试。','Crop the image and retry.'));
    return out;
  }finally{img.close();}
}
export async function mountIntake(host,ctx){
  const {sku,data,records,t,esc,option,table,sheet,loc}=ctx;
  if(!records?.available){host.innerHTML=sheet(t('询价与收货','RFQ & receiving'),t('请切回本机业务库以核对规格与收货记录。','Switch to the local business databases to check specifications and receipts.'));return;}
  const url='/api/decision/receiving',headers={'X-SupplyDesk-Target':data.write_target};
  const api=(path,method='GET',payload)=>ctx.api(url+path,method,payload,25000,headers);
  const label=k=>k==='extra'?t('补充要求','Other requirements'):t(...labels[keys.indexOf(k)]);
  const field=(key,content)=>'<label>'+esc(key)+content+'</label>';
  const button=(action,label)=>'<button type="button" data-ir="'+action+'" class="secondary">'+esc(label)+'</button>';
  const submit=txt=>'<button type="submit" class="primary">'+esc(txt)+'</button><span class="ir-msg" role="status"></span>';
  const select=(name,opts)=>'<select name="'+name+'">'+opts+'</select>';
  const fmtFields=fields=>[...keys,'extra'].filter(k=>fields?.[k]).map(k=>label(k)+': '+fields[k]).join(' · ');
  let catalog=await api('/rfqs?'+new URLSearchParams({sku})),mode=ctx.selection?.lot?'receive':'rfq',active=null,loaded=null,scan=ctx.selection?.lot||'',generation=0;
  const purchases=records.purchase_lines.filter(p=>p.sku===sku),lots=records.lot_values.filter(p=>p.sku===sku);
  const nameOf=p=>p.po_number+' / '+p.line_number+' · '+loc(p.supplier_id)+' · '+loc(p.warehouse_id);
  function nav(){return '<div class="analysis-tabs">'+[['rfq',t('阀门询价前检查','Valve RFQ intake')],['receive',t('批次核验与历史异常','Receiving & past issues')]].map(([id,txt])=>'<button class="secondary" type="button" data-ir="'+id+'" aria-pressed="'+(id===mode)+'">'+txt+'</button>').join('')+'</div>';}
  const desc=(name,v='',max=2000)=>'<textarea rows="2" maxlength="'+max+'" name="'+name+'">'+esc(v)+'</textarea>';
  function rfq(){
    const row=catalog.rows.find(r=>r.id===active),f=row?.fields||{};
    return sheet(t('阀门询价前检查','Valve RFQ intake'),'<p>'+t('输入客户原话，提取可识别的字段，再人工核对。缺少具体牌号时，“不锈钢”仍标作待确认。','Paste the customer’s words, suggest the obvious fields, then review. “Stainless steel” still needs a specific grade.')+'</p>'+
      '<div class="filter-bar">'+field(t('草稿','Requirement'),select('draft',option('',t('新建需求','New requirement'),active)+catalog.rows.map(r=>option(r.id,'v'+r.version+' · '+(r.description||r.fields.kind||sku).slice(0,75),active)).join('')))+'</div>'+
      '<form data-ir-form="rfq">'+field(t('需求原文','Original request'),desc('description',row?.description))+
      button('suggest',t('从原文补充空白字段','Suggest missing fields'))+'<div class="decision-fields">'+keys.map(k=>field(label(k),'<input name="'+k+'" '+(k==='quantity'?'type="number" min="1" max="1000000"':'maxlength="160"')+' value="'+esc(f[k]??'')+'">')).join('')+
      field(label('extra'),desc('extra',f.extra))+'</div><p data-missing aria-live="polite"></p>'+submit(t('保存需求','Save requirement'))+'</form>')+
      sheet(t('确认采购行的约定规格','Confirm the agreed PO specification'),
      !row||row.missing.length||!purchases.length?'<p>'+t('保存完整需求并登记同一 SKU 的采购行后，可将已约定的规格留档。','Complete the requirement and create a PO line for this SKU before attaching its agreed specification.')+'</p>':
      '<form data-ir-form="bind"><div class="decision-fields">'+field(t('采购行','PO line'),select('purchase',purchases.map(p=>option(p.id,nameOf(p),null)).join('')))+'</div><p>'+esc(fmtFields(row.fields))+'</p><label><input type="checkbox" required> '+t('我已核对采购行与约定规格；需求数量可与采购批量不同。','I checked the PO line and agreed specification. RFQ and PO quantities can differ.')+'</label><div>'+submit(t('保存采购规格快照','Attach specification snapshot'))+'</div></form>')+
      (catalog.bindings.length?sheet(t('已关联的规格','Agreed specifications'),table([t('采购行','PO line'),t('规格版','Spec revision'),t('约定字段','Agreed fields')],catalog.bindings.map(r=>[esc(nameOf(purchases.find(p=>p.id===r.purchase_id)||{po_number:r.purchase_id,line_number:''})),r.version,esc(fmtFields(r.fields))]))):'');
  }
  const resultName=r=>({pass:t('合格','Pass'),hold:t('待核对','Hold'),reject:t('异常','Nonconforming')}[r]);
  function receiving(){
    const lookup=sheet(t('扫描或输入批次','Scan or enter lot'),'<form data-ir-form="scan"><div class="decision-fields">'+field(t('批次或收货单编号','Lot or receipt ID'),'<input name="lot" list="ir-lots" maxlength="120" required value="'+esc(scan)+'"><datalist id="ir-lots">'+lots.map(l=>'<option value="'+esc(l.lot_id)+'">'+esc(l.receipt_id)+'</option>').join('')+'</datalist>')+'</div>'+submit(t('核查批次','Look up lot'))+'</form>');
    if(!loaded)return lookup;
    const {lot,purchases:lines,cases}=loaded;
    const currentChecked=cases.some(c=>c.receipt_id===lot.receipt_id&&!c.spec_changed);
    const changedLabel=currentChecked?t('历史规格；现行规格已有核验','Historical specification; current revision has an inspection')
      :t('规格已更新，需重新核验','Specification updated, recheck required');
    const versions=lines.every(l=>l.spec_version)&&lines.length>0&&lines.reduce((n,l)=>n+l.linked_qty,0)===lot.received_qty;
    return lookup+sheet(t('本批采购依据','This receipt’s specification'),'<p><strong>'+esc([lot.lot_id,lot.sku,loc(lot.supplier_id),loc(lot.warehouse_id)].join(' · '))+'</strong></p>'+
      table([t('采购行','PO line'),t('采购量 / 本批关联','PO units / linked'),t('规格版','Spec revision'),t('实物须核对','Check against goods')],lines.map(l=>[esc(l.po_number)+' / '+l.line_number,l.qty+' / '+l.linked_qty,l.spec_version||'—',esc(fmtFields(l.fields))||'—']))+
      (!versions?'<p class="notice">'+t('本批尚未完整关联采购行与约定规格，可以记录异常或待核对。','This receipt lacks complete PO/spec links; record a hold or issue.')+'</p>':''))+
      sheet(t('本批核验与同 SKU 历史异常','Inspections & previous issues for this SKU'),table([t('批次 / 供应商','Lot / supplier'),t('核验人 / 时间','Inspector / time'),t('结果与现象','Result & observation'),t('核验时的采购规格','Specification at inspection'),t('原因 / 辨别方法 / 处置','Cause / identification / action'),t('证据','Evidence')],
        cases.map(c=>[esc(c.lot_id+' · '+loc(c.supplier_id)),esc(c.inspector+' · '+ctx.clock(c.created_at)),esc(resultName(c.result)+' · '+c.observation)+(c.result==='pass'&&c.spec_changed?' · '+changedLabel:''),(c.spec_history||[]).map(s=>esc(s.po_number+' / '+s.line_number+' · v'+s.version+' · '+fmtFields(s.fields))).join('<br>')||'—',esc([c.cause,c.method,c.action].filter(Boolean).join(' / ')),c.has_photo?'<button type="button" class="secondary" data-case="'+esc(c.id)+'">'+t('查看照片','View photo')+'</button>':'—'])))+
      sheet(t('登记人工核验','Record inspection'),'<form data-ir-form="check"><p>'+t('逐项比对实物和约定；数量以本次关联的收货行数值为准。此记录不自动放行或扣减库存。','Check the goods against each agreed field. Use the linked receipt quantities. Recording an inspection does not release or adjust stock.')+'</p><div class="ir-checks">'+keys.map(k=>'<label><input type="checkbox" name="checked" value="'+k+'"> '+esc(label(k))+'</label>').join('')+'</div><div class="decision-fields">'+
        field(t('结果','Result'),select('result',['hold','reject',...(versions?['pass']:[])].map(v=>option(v,resultName(v),'hold')).join('')))+field(t('核验人','Inspector'),'<input required name="inspector" maxlength="120">')+field(t('实物 / 证据描述','Observation'),'<textarea name="observation" maxlength="2000" required></textarea>')+
        field(t('已知原因','Known cause'),desc('cause'))+field(t('如何辨别','How to identify it'),desc('method'))+field(t('处理及结果','Action and outcome'),desc('action'))+field(t('现场照片（可选）','Evidence photo (optional)'),'<input type="file" name="photo" accept="image/jpeg,image/png,image/webp">')+'</div>'+submit(t('确认并留档','Confirm and record'))+'</form>');
  }
  function missing(){
    const form=host.querySelector('[data-ir-form=rfq]');if(!form)return;
    const d=new FormData(form),m=keys.filter(k=>!String(d.get(k)||'').trim()||k==='material'&&/^(不锈钢|钢|stainless(?: steel)?|steel)$/i.test(String(d.get(k)).trim()));
    form.querySelector('[data-missing]').textContent=m.length?t('待追问：','Clarify: ')+m.map(label).join(' · '):t('六项询价条件均已填写，请核对原文。','All six fields entered. Review against the request.');
  }
  function draw(){if(!host.isConnected)return;host.innerHTML=nav()+(mode==='rfq'?rfq():receiving());missing();}
  async function refreshRfq(){catalog=await api('/rfqs?'+new URLSearchParams({sku}));if(mode==='rfq')draw();}
  async function lookup(code){
    const seq=++generation,r=await api('/lot?'+new URLSearchParams({code}));
    if(seq!==generation||mode!=='receive')return;
    if(r.lot.sku!==sku){ctx.openDecision('intake',{sku:r.lot.sku,lot:r.lot.lot_id});return;}
    loaded=r;scan=r.lot.lot_id;draw();
  }
  host.oninput=e=>{if(e.target.closest('[data-ir-form=rfq]'))missing();if(e.target.name==='lot'){scan=e.target.value;generation++;if(loaded){loaded=null;draw();const i=host.querySelector('[name=lot]');i.focus();i.setSelectionRange(i.value.length,i.value.length);}}};
  host.onchange=e=>{if(e.target.name==='draft'){active=e.target.value||null;draw();}};
  host.onclick=async e=>{
    const b=e.target.closest('button');if(!b)return;
    if(b.dataset.ir==='suggest'){
      const form=b.closest('form'),s=suggestValve(form.elements.description.value);
      for(const k of keys)if(!form.elements[k].value&&s[k])form.elements[k].value=s[k];missing();
    }else if(['rfq','receive'].includes(b.dataset.ir)){mode=b.dataset.ir;generation++;draw();}
    else if(b.dataset.case){
      b.disabled=true;
      try{const {png}=await api('/checks/'+encodeURIComponent(b.dataset.case)+'/photo');if(!b.isConnected)return;
        const img=document.createElement('img');img.className='ir-photo';img.alt=t('检验照片','Inspection photo');img.src='data:image/png;base64,'+png;b.replaceWith(img);
      }catch(err){b.textContent=err.message;b.disabled=false;}
    }
  };
  host.onsubmit=async e=>{
    const f=e.target.closest('[data-ir-form]');if(!f)return;e.preventDefault();
    const d=new FormData(f),msg=f.querySelector('.ir-msg'),btn=f.querySelector('[type=submit]');btn.disabled=true;
    try{
      if(f.dataset.irForm==='rfq'){
        const obj=Object.fromEntries([...keys,'extra'].map(k=>[k,k==='quantity'?(d.get(k)?Number(d.get(k)):null):d.get(k).trim()]));
        const old=catalog.rows.find(r=>r.id===active);
        const key=JSON.stringify(['opevision.pending.rfq',data.write_target,sku]);
        const payload={sku,version:old?.version||0,description:d.get('description'),fields:obj};
        const r=await api('/rfqs','PUT',{...payload,id:old?.id||await operationId(key,payload)});
        active=r.id;await refreshRfq();completeOperation(key);
      }else if(f.dataset.irForm==='bind'){
        const id=d.get('purchase');await api('/specs','POST',{purchase_id:id,rfq_id:active,rfq_version:catalog.rows.find(r=>r.id===active).version,previous:catalog.bindings.find(r=>r.purchase_id===id)?.version||0});await refreshRfq();
      }else if(f.dataset.irForm==='scan'){await lookup(d.get('lot').trim());return;}
      else{
        const selectedLot=loaded,values=Object.fromEntries(['inspector','result','observation','cause','method','action'].map(k=>[k,d.get(k)]));
        const payload={...values,receipt_id:selectedLot.lot.receipt_id,checked:d.getAll('checked'),spec_versions:Object.fromEntries(selectedLot.purchases.map(l=>[l.id,l.spec_version||0])),photo:await encodePhoto(d.get('photo'),t)};
        const key=JSON.stringify(['opevision.pending.check',data.write_target,payload.receipt_id]);
        await api('/checks','POST',{...payload,id:await operationId(key,payload)});
        await lookup(selectedLot.lot.lot_id);completeOperation(key);
      }
      const status=host.querySelector('[data-ir-form="'+f.dataset.irForm+'"] .ir-msg');if(status)status.textContent=t('已保存','Saved');
    }catch(err){msg.textContent=err.message;}finally{btn.disabled=false;}
  };
  draw();if(scan)await lookup(scan);
}
