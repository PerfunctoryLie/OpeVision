import { openQuoteImport } from './quote-import.js';
import { differences, versionTerms } from './quote-differences.js';

const route='/api/quote-versions';
const registry=new WeakMap();
const selections=new Map();

function parseTiers(text,t){
  if(!text.trim())return [];
  const rows=text.trim().split(/[\n;；]+/);
  return rows.filter(s=>s.trim()).map(s=>{
    const match=/^\s*(\d+)\s*[:：]\s*(\d+(?:\.\d{1,2})?)\s*$/.exec(s);
    if(!match)throw Error(t('数量档请按「起始件数:单价」填写，每行一档。','Enter one tier per line as minimum units:price.'));
    return {min_qty:Number(match[1]),unit_price:match[2]};
  });
}

export async function mountQuoteReview(host,ctx){
  const {data,sku,t,esc,sheet,option}=ctx;
  const view={};registry.set(host,view);
  const alive=()=>host.isConnected&&registry.get(host)===view;
  const vendors=data.locations.filter(p=>p.kind==='supplier');
  if(!vendors.length||!sku||data.connection_read_only||data.removed_sources?.length){
    host.innerHTML=sheet(t('供应商报价版本','Supplier quote revisions'),'<p class="empty-text">'+
      t('连接本机业务库并选择有供应商的商品后可审核报价。','Connect the local business databases and select a product with suppliers to review its quotes.')+'</p>');
    return;
  }
  const pair=data.quotes.find(q=>q.sku===sku);
  const key=JSON.stringify([data.write_target,sku]);
  const remembered=selections.get(key);
  let supplier=ctx.selection?.supplier_id||remembered?.supplier||pair?.supplier_id||vendors[0].id;
  if(!vendors.some(v=>v.id===supplier))supplier=vendors[0].id;
  let history=[],today='',liveRevision=null,oldId='',newId='',request=0,compareRequest=0,busy=false;
  const linkedRevision=ctx.selection?.revision;
  let quantity=Number(ctx.selection?.quantity)>0?Math.ceil(Number(ctx.selection.quantity)):remembered?.quantity||1;
  const header={'X-SupplyDesk-Target':data.write_target};
  const api=(path,method='GET',payload)=>ctx.api(path,method,payload,30000,header);
  const pageError=(message)=>{const el=host.querySelector('[data-qr-status]');if(el)el.textContent=message;};
  const opt=(id,text,val)=>option(String(id),text,val);
  const actions=(kind,label,cl='secondary')=>'<button class="'+cl+'" type="button" data-qr="'+kind+'">'+esc(label)+'</button>';
  const label=(name,field,wide=false)=>'<label'+(wide?' class="full"':'')+'>'+esc(name)+field+'</label>';
  const input=(name,val,attrs='')=>'<input name="'+name+'" value="'+esc(val??'')+'" '+attrs+'>';
  const select=(name,items,selected)=>'<select name="'+name+'">'+items.map(([v,txt])=>opt(v,txt,selected)).join('')+'</select>';
  const revLabel=v=>'V'+v.revision+' · '+(v.effective_from||t('未注明日期','Date unspecified'))+(v.source_name?' · '+v.source_name:'');
  function frame(){
    host.innerHTML=sheet(t('供应商报价版本','Supplier quote revisions'),
      '<div class="decision-fields">'+label(t('供应商','Supplier'),select('qr-supplier',vendors.map(v=>[v.id,(v.name||v.id)+' · '+v.id]),supplier))+
      label(t('本次需求（基本件）','Demand (base units)'),input('qr-quantity',quantity,'type="number" required min="1" max="1000000" step="1"'))+'</div>'+
      '<div class="decision-actions">'+actions('new',t('登记新版本','New revision'),'primary')+actions('excel',t('从 Excel 导入','Import Excel'))+
      actions('check',t('核对适用报价','Check applicable quote'))+
      actions('cost',t('按现行价比较采购总成本','Compare costs at current prices'))+'</div><p data-qr-status role="status" class="subline"></p>')+
      '<div data-qr-editor></div><div data-qr-history></div>';
  }
  function renderHistory(){
    const target=host.querySelector('[data-qr-history]');
    if(!history.length){
      target.innerHTML=sheet(t('版本历史','Revision history'),'<p class="empty-text">'+t('还没有已确认的报价版本。可登记原文，或导入 Excel。','No approved revisions yet. Enter a supplier quote or import Excel.')+'</p>');
      return;
    }
    const options=history.map(v=>[v.id,revLabel(v)]);
    const comparison=history.length<2?'':sheet(t('比较已确认版本','Compare approved revisions'),
      '<div class="decision-fields">'+label(t('原版本','Previous revision'),select('qr-old',options,oldId))+
      label(t('新版本','New revision'),select('qr-new',options,newId))+'</div><div data-qr-diff aria-live="polite"></div>');
    const versionCard=v=>{
      const dates=[v.effective_from||'—',v.effective_to||t('未列到期日','No expiry specified')].join(' → ');
      const excerpt=Object.values(v.evidence||{}).find(proof=>proof?.text)?.text;
      const live=v.revision===liveRevision?' · '+t('当前生效','In effect'):'';
      const linked=ctx.selection?.supplier_id===supplier&&v.revision===linkedRevision;
      return '<details data-qr-version="'+esc(v.id)+'"'+(linked?' open':'')+'><summary>'+esc('V'+v.revision+' · '+v.currency+' '+v.unit_price+' · '+dates+live)+'</summary>'+
        '<p class="subline">'+esc([v.source_name,v.created_at?String(v.created_at).slice(0,10):''].filter(Boolean).join(' · '))+'</p>'+
        (v.source_url?'<p><button type="button" class="secondary" data-qr-file="'+esc(v.id)+'">'+t('下载此版原件','Download this workbook')+'</button></p>':'')+
        (excerpt?'<blockquote>'+esc(excerpt)+'</blockquote>':'')+
        versionTerms(v,t,esc)+'</details>';
    };
    target.innerHTML=comparison+sheet(t('版本历史与原件','Revision history and evidence'),history.map(versionCard).join(''));
  }
  async function showComparison(){
    const key=++compareRequest;
    const target=host.querySelector('[data-qr-diff]');
    if(!target)return;
    if(oldId===newId){target.textContent=t('请选择两个不同的版本。','Select two different revisions.');return;}
    const amount=host.querySelector('[name=qr-quantity]');
    if(!amount?.checkValidity()){target.textContent=t('请输入 1 至 1,000,000 的整数件数。','Enter 1 to 1,000,000 whole units.');return;}
    quantity=Number(amount.value);
    target.textContent=t('正在比较…','Comparing…');
    const query=new URLSearchParams({sku,supplier_id:supplier,old_id:oldId,new_id:newId,quantity});
    try{
      const report=await api(route+'/compare?'+query);
      if(alive()&&key===compareRequest)target.innerHTML=differences(report,t,esc);
    }catch(err){if(alive()&&key===compareRequest)target.textContent=err.message;}
  }
  async function load(){
    const serial=++request;
    compareRequest++;
    history=[];today='';liveRevision=null;oldId='';newId='';
    frame();
    host.querySelector('[data-qr=new]').disabled=true;
    host.querySelector('[data-qr=cost]').disabled=true;
    pageError(t('正在读取报价版本…','Loading quote revisions…'));
    try{
      const rows=await api(route+'?'+new URLSearchParams({sku,supplier_id:supplier}));
      if(!alive()||serial!==request)return;
      history=rows.versions||[];today=rows.today;liveRevision=rows.live_revision;
      const chosen=(ctx.selection?.supplier_id===supplier&&history.find(v=>v.revision===linkedRevision))||history[0];
      const other=history.find(v=>v.revision<chosen?.revision)||history.find(v=>v.id!==chosen?.id);
      newId=String(chosen?.id??'');oldId=String(other?.id??'');
      host.querySelector('[data-qr=cost]').disabled=!data.quotes.some(q=>q.sku===sku&&q.supplier_id===supplier);
      host.querySelector('[data-qr=new]').disabled=false;
      pageError('');renderHistory();await showComparison();
    }catch(err){
      if(!alive()||serial!==request)return;
      pageError(err.message+' ');
      host.querySelector('[data-qr-status]').insertAdjacentHTML('beforeend',actions('retry',t('重新读取','Retry')));
    }
  }
  function draftForm(){
    const previous=history.find(v=>v.revision===liveRevision)||data.quotes.find(q=>q.sku===sku&&q.supplier_id===supplier)||{};
    const integer='type="number" min="1" max="1000000" step="1"';
    const money='type="number" min="0.01" step="0.01" max="9999999999.99"';
    const freight=[['unknown',t('待确认','Unconfirmed')],['included',t('含运费','Included')],['extra',t('另计','Additional')]];
    const fields=label(t('报价单价','Quoted price'),input('unit_price',previous.unit_price,money+' required'))+
      label(t('币种','Currency'),input('currency',previous.currency||'HKD','required pattern="[A-Za-z]{3}" maxlength="3"'))+
      label(t('计价单位','Price basis'),select('price_basis',[['unit',t('每件','Per unit')],['pack',t('每包','Per pack')]],previous.price_basis||'unit'))+
      label(t('每包件数','Units per pack'),input('pack_size',previous.pack_size,integer))+
      label(t('起订量（基本件）','MOQ (base units)'),input('moq',previous.moq,integer))+
      label(t('运费条款','Freight terms'),select('freight',freight,previous.freight||'unknown'))+
      label(t('每单另付运费（未知留空）','Freight per order (blank if unknown)'),input('freight_amount',previous.freight_amount,'type="number" min="0" step="0.01"'))+
      label(t('生效日','Effective from'),input('effective_from',today,'type="date" required'))+
      label(t('到期日（可选）','Effective through (optional)'),input('effective_to','','type="date"'))+
      label(t('数量档 · 每行 起始件数:单价','Quantity breaks · minimum units:price per line'),'<textarea name="tiers" rows="2" placeholder="300:96">'+
        esc((previous.tiers||[]).map(v=>v.min_qty+':'+v.unit_price).join('\n'))+'</textarea>')+
      label(t('报价单号、邮件主题或文件名','Quote reference, email subject or filename'),input('source_name','','required maxlength="160"'),true)+
      label(t('供应商原文（含核对的条款）','Supplier text covering the reviewed terms'),'<textarea name="source_text" required maxlength="4000" rows="3"></textarea>',true);
    const editor=host.querySelector('[data-qr-editor]');
    editor.innerHTML=sheet(t('登记新报价','Record a new quote'),'<form data-qr-form><div class="form-fields">'+fields+
      '</div><p data-qr-error role="alert" class="error-text"></p><div class="dialog-actions">'+actions('cancel',t('取消','Cancel'))+
      '<button class="primary" type="submit">'+t('预览变更','Preview changes')+'</button></div><div data-qr-preview></div></form>');
    const form=editor.querySelector('form'), preview=form.querySelector('[data-qr-preview]'), error=form.querySelector('[data-qr-error]');
    let pending=null;
    function sync(){
      pending=null;preview.replaceChildren();error.textContent='';
      const extra=form.elements.freight.value==='extra';form.elements.freight_amount.disabled=!extra;
      form.elements.pack_size.required=form.elements.price_basis.value==='pack';
      form.elements.effective_to.min=form.elements.effective_from.value;
    }
    sync();form.oninput=sync;
    form.onsubmit=async e=>{
      e.preventDefault();if(busy)return;
      const amount=host.querySelector('[name=qr-quantity]');if(!amount.reportValidity())return;
      const f=Object.fromEntries(new FormData(form));
      let tiers;try{tiers=parseTiers(f.tiers,t);}catch(err){error.textContent=err.message;return;}
      const value={...f,sku,supplier_id:supplier,quantity:Number(amount.value),currency:f.currency.trim().toUpperCase(),tiers,
        pack_size:f.pack_size?Number(f.pack_size):null,moq:f.moq?Number(f.moq):null,
        freight_amount:f.freight==='extra'&&f.freight_amount!==''?f.freight_amount:null,effective_to:f.effective_to||null};
      pending=null;error.textContent='';preview.replaceChildren();busy=true;
      const lock=lockControls(host);
      try{
        const report=await api(route+'/preview','POST',value);
        if(!alive()||!form.isConnected)return;
        pending={...value,token:report.token};
        preview.innerHTML='<h3>'+t('提交前核对','Review before saving')+'</h3>'+differences(report,t,esc)+
          '<div class="decision-actions">'+actions('confirm',t('确认并保存此版本','Confirm and save revision'),'primary')+'</div>';
      }catch(err){error.textContent=err.message;}
      finally{busy=false;lock();}
    };
    form.onclick=async e=>{
      if(e.target.closest('[data-qr=cancel]')){editor.replaceChildren();return;}
      if(!e.target.closest('[data-qr=confirm]')||!pending||busy)return;
      error.textContent='';busy=true;const lock=lockControls(host);
      try{
        await api(route+'/confirm','POST',pending);pending=null;
        if(alive()){await ctx.onSaved();if(alive()){await load();pageError(t('报价版本已保存。','Quote revision saved.'));}}
      }catch(err){
        error.textContent=err.message;
        if(err.status===409){pending=null;preview.replaceChildren();}
      }finally{busy=false;lock();}
    };
    form.elements.unit_price.focus();
  }
  async function downloadOriginal(button){
    const version=history.find(v=>String(v.id)===button.dataset.qrFile);if(!version?.source_url)return;
    button.disabled=true;pageError('');
    try{
      const response=await fetch(route+'/'+encodeURIComponent(version.id)+'/source',{headers:header,cache:'no-store'});
      if(!response.ok){const body=await response.json().catch(()=>({}));throw Error(body.detail||'HTTP '+response.status);}
      const url=URL.createObjectURL(await response.blob()),file=document.createElement('a');
      file.href=url;file.download=version.source_name||'quote.xlsx';file.click();setTimeout(()=>URL.revokeObjectURL(url),30000);
    }catch(err){pageError(err.message);}finally{button.disabled=false;}
  }
  host.onchange=e=>{
    if(busy)return;
    const {name,value}=e.target;
    if(name==='qr-supplier'){supplier=value;selections.set(key,{supplier,quantity});void load();}
    if(name==='qr-old'||name==='qr-new'){
      if(name==='qr-old')oldId=value;else newId=value;
      void showComparison();
    }
    if(name==='qr-quantity'){
      if(e.target.validity.valid){quantity=Number(value);selections.set(key,{supplier,quantity});}
      host.querySelector('[data-qr-form]')?.dispatchEvent(new Event('input'));
      void showComparison();
    }
  };
  host.onclick=e=>{
    if(busy)return;
    const file=e.target.closest('[data-qr-file]');if(file){void downloadOriginal(file);return;}
    const btn=e.target.closest('[data-qr]');if(!btn)return;
    if(btn.dataset.qr==='retry'){void load();return;}
    if(btn.dataset.qr==='new'){draftForm();return;}
    if(btn.dataset.qr==='check'){
      const amount=host.querySelector('[name=qr-quantity]');
      if(amount.reportValidity())ctx.openDecision('quotecheck',{sku,supplier_id:supplier,quantity:Number(amount.value)});
      return;
    }
    if(btn.dataset.qr==='cost'){
      const amount=host.querySelector('[name=qr-quantity]');
      if(amount.reportValidity())ctx.openDecision('sourcing',{sku,supplier_id:supplier,gap:Number(amount.value),quantity:Number(amount.value),origin:'quote-review'});
      return;
    }
    if(btn.dataset.qr==='excel'){
      const amount=host.querySelector('[name=qr-quantity]');
      if(!amount.reportValidity())return;
      openQuoteImport({suppliers:vendors,selectedSupplier:supplier,quantity:Number(amount.value),t,esc,api,setBusy:value=>{busy=value;},
        onSuccess:async()=>{await ctx.onSaved();if(alive()){await load();pageError(t('Excel 报价已核对。','Workbook reviewed.'));}}});
    }
  };
  await load();
}

function lockControls(host){
  const controls=[...host.querySelectorAll('input,select,textarea,button')].filter(el=>!el.disabled);
  controls.forEach(el=>el.disabled=true);
  return ()=>controls.forEach(el=>el.disabled=false);
}
