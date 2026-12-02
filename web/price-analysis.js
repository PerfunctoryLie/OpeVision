const selectionBySku = new Map();

export function tierUnitPrice(data, quote, quantity) {
  if (!quote || !Number.isInteger(quantity) || quantity < 1) return null;
  const tier = applicableTier(data, quote, quantity);
  const value = Number(tier?.unit_price ?? quote.unit_price);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function applicableTier(data, quote, quantity) {
  return (data.quote_tiers || []).reduce((best, row) => {
    if (row.sku !== quote.sku || row.supplier_id !== quote.supplier_id || row.min_qty > quantity) return best;
    return !best || row.min_qty > best.min_qty ? row : best;
  }, null);
}

export function quantityRestriction(data, quote, quantity, t) {
  if (!quote) return '';

  const terms = data.quote_version_terms?.find(v => v.sku === quote.sku && v.supplier_id === quote.supplier_id);
  const day=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
  if ((terms?.effective_to && terms.effective_to<day) || (terms?.effective_from && terms.effective_from>day))return t('报价未生效或已过期','Outside validity dates');
  if ((!terms && data.external_quote_source) || (terms && (terms.moq==null || terms.pack_size==null)))return t('起订量或包装待确认','MOQ or pack size unconfirmed');
  if (terms?.moq && quantity<terms.moq)return t('低于起订量 ','Below MOQ ')+terms.moq;
  if (terms?.pack_size && quantity%terms.pack_size!==0)return t('需整包，每包 ','Whole packs of ')+terms.pack_size;
  return '';
}

export function benchmarkUnitPrice(data,quote,quantity) {
  if(!quote || quantityRestriction(data,quote,quantity,zh=>zh))return null;
  return tierUnitPrice(data,quote,quantity);
}

const infeasibleQuantity = t => t('数量不符起订量或整包要求','Quantity falls below MOQ or does not make whole packs');

function materialPrice(data, card) {
  if (!card || data.market_mode === 'removed' || data.market_error) return null;
  const today=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
  const prices = data.material_prices || [];
  return prices.filter(p => p.as_of<=today && p.material === card.material && p.currency === card.currency &&
    (data.market_mode === 'api' || p.sku === card.sku))
    .sort((a,b) => b.as_of.localeCompare(a.as_of))[0] || null;
}

export function priceSummary(data, quote, quantity, scenario) {
  const selected = benchmarkUnitPrice(data,quote,quantity);
  const peers = (data.quotes || []).filter(p => p.sku === quote.sku && p.currency === quote.currency && p.supplier_id !== quote.supplier_id)
    .map(p => benchmarkUnitPrice(data,p,quantity)).filter(value => value !== null);
  const peer = peers.length ? peers.reduce((a,b) => a+b,0)/peers.length : null;
  const card = (data.material_costs || []).find(p => p.sku === quote.sku);
  const price = materialPrice(data,card);
  const raw = price ? Number(scenario || price.price_per_kg) : null;
  const material = raw > 0 && card.currency === quote.currency ? Number(card.kg_per_unit)*raw + Number(card.other_per_unit) : null;
  return {selected,peer,peerCount:peers.length,card,price,material};
}

function button(action, label, disabled = false) {
  return `<button class="secondary" type="button" data-pricing="${action}" ${disabled?'disabled':''}>${label}</button>`;
}

function table(headings, rows) {
  return `<div class="sd-tablewrap"><table class="sd-table"><thead><tr>${headings.map(h=>`<th scope="col">${h}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(row=>`<tr>${row.map(v=>`<td>${v}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

function field(ctx, label, key, value, attrs='') {
  return `<label>${label}<input name="${key}" value="${ctx.esc(value ?? '')}" required ${attrs}></label>`;
}

function editDialog(ctx, title, fields, actions, handle) {
  const {t} = ctx, dialog = document.querySelector('#editor'), body = document.querySelector('#editor-body');
  if (dialog.open) return;
  body.innerHTML = `<div class="dialog-head"><h2 id="editor-title">${title}</h2><button type="button" data-act="close-modal" class="quiet" aria-label="${t('关闭','Close')}">×</button></div>
    <form><div class="form-fields">${fields}</div><p class="subline" role="status"></p><div class="dialog-actions">${actions}</div></form>`;
  const form = body.querySelector('form'), status = form.querySelector('[role=status]');
  let busy = false;
  function cancel(e) {if (busy) e.preventDefault();}
  dialog.addEventListener('cancel',cancel);
  dialog.addEventListener('close',()=>dialog.removeEventListener('cancel',cancel),{once:true});
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    const values = Object.fromEntries(new FormData(form)), action = event.submitter?.value || 'save';
    busy = true;
    const controls = [...body.querySelectorAll('button,input,select')];
    controls.forEach(el=>el.disabled=true);
    status.textContent = t('正在处理…','Working…');
    try {
      const message = await handle(values,action);
      if (message) {status.textContent = message; return;}
      await ctx.onSaved?.();
      dialog.close();
    } catch (error) {
      status.className = 'error-text';
      status.textContent = error.message;
    } finally {
      busy = false;
      controls.forEach(el=>el.disabled=false);
    }
  };
  dialog.showModal();
}

function tierDialog(ctx, quote, current) {
  const {t,esc,api} = ctx;
  const fields = field(ctx,t('起订数量','Minimum quantity'),'min_qty',current?.min_qty,'type="number" min="2" max="1000000" step="1" '+(current?'readonly':'')) +
    field(ctx,t('该档单价','Tier unit price')+' · '+esc(quote.currency),'unit_price',current?.unit_price,'type="number" min=".01" step=".01" max="9999999999.99"');
  const actions = `<button class="primary" type="submit">${t('保存档位','Save tier')}</button>`+
    (current ? `<button class="quiet" type="submit" value="delete" formnovalidate>${t('删除该档','Remove tier')}</button>`:'');
  editDialog(ctx,t('采购数量阶梯价','Quantity pricing')+' · '+esc(quote.supplier_id),fields,actions,async (v,action)=>{
    await api('/api/pricing/tier','PUT',{sku:quote.sku,supplier_id:quote.supplier_id,min_qty:Number(v.min_qty),
      unit_price:action==='delete'?null:v.unit_price,previous_price:current?.unit_price_exact ?? current?.unit_price ?? null});
  });
}

function materialDialog(ctx, current, defaultCurrency) {
  const {t,api,sku} = ctx;
  const fields = field(ctx,t('主要材料名称或编号','Main material name or ID'),'material',current?.material,'maxlength="160"')+
    field(ctx,t('每件用量（kg）','Usage per unit (kg)'),'kg_per_unit',current?.kg_per_unit,'type="number" min=".000001" step=".000001"')+
    field(ctx,t('行情单价（每 kg）','Market price per kg'),'price_per_kg',current?.price_per_kg,'type="number" min=".0001" step=".0001"')+
    field(ctx,t('其他材料费（每件）','Other materials per unit'),'other_per_unit',current?.other_per_unit,'type="number" min="0" step=".0001"')+
    field(ctx,t('币种','Currency'),'currency',current?.currency || defaultCurrency || 'HKD','pattern="[A-Z]{3}" maxlength="3"')+
    field(ctx,t('行情日期','Price date'),'as_of',current?.as_of,'type="date"')+
    field(ctx,t('行情来源','Price source'),'source',current?.source,'maxlength="160"');
  const actions=`<button type="submit" class="primary">${t('保存成本卡','Save cost card')}</button>`+
    (current?`<button type="submit" value="delete" class="quiet" formnovalidate>${t('移除成本卡','Remove cost card')}</button>`:'');
  editDialog(ctx,t('材料用量与行情','Material usage and price'),fields,actions,async (values,action)=>{
    if (action==='delete') await api('/api/pricing/material','DELETE',current);
    else await api('/api/pricing/material','PUT',{card:{sku,...values},previous:current || null});
  });
}



function renderPriceCard(host, ctx) {
  const {data,sku,t,esc,canEdit} = ctx;
  const quotes = data.quotes.filter(q=>q.sku===sku);
  const supplierName = id => data.locations.find(p=>p.id===id)?.name || id;
  const choices = selectionBySku.get(sku) || {quantity:1000, supplier:'', scenario:'', priceKey:''};
  selectionBySku.set(sku,choices);
  const select = id => quotes.find(q=>q.supplier_id===id);
  let selected = ctx.supplierId ? select(ctx.supplierId) : select(choices.supplier) || quotes[0];
  if(selected) choices.supplier=selected.supplier_id;
  const card = (data.material_costs || []).find(c=>c.sku===sku);
  const leads=new Map(quotes.filter(q=>ctx.example && q.lead_days!=null).map(q=>[q.supplier_id,q.lead_days]));
  function showLeadCells(){
    for(const cell of host.querySelectorAll('[data-price-lead]')){
      const value=leads.get(cell.dataset.priceLead);
      cell.textContent=value==null?'—':Number(value).toFixed(1);
    }
  }
  const published = materialPrice(data,card);
  const priceKey = JSON.stringify([published,card?.material,card?.currency]);
  if (priceKey!==choices.priceKey) {choices.scenario=''; choices.priceKey=priceKey;}
  function show() {
    const supplierOptions = quotes.map(q=>`<option value="${esc(q.supplier_id)}" ${q===selected?'selected':''}>${esc(supplierName(q.supplier_id))}</option>`).join('');
    host.innerHTML = `<section class="sheet pricing-panel"><div class="sheet-heading"><h2>${t('双基准比价','Two price benchmarks')}</h2>
      ${ctx.example?'':button('material',t('录入材料用量与行情','Edit material cost card'),!canEdit||!sku)}</div>
      ${!selected?`<p class="empty-text">${t('当前供应商尚未登记此商品的报价。','No quote from this supplier for this product.')}</p>`:
      `<div class="filter-bar price-controls">${ctx.onSupplierChange?'':`<label>${t('报价供应商','Quoted supplier')}<select data-price-supplier>${supplierOptions}</select></label>`}
      <label>${t('询价数量','Quote quantity')}<input type="number" min="1" max="1000000" step="1" list="price-quantities" data-price-qty value="${choices.quantity}">
      <datalist id="price-quantities"><option value="500"></option><option value="1000"></option><option value="5000"></option></datalist></label>
      ${published?`<label>${t('情景行情','Scenario price')} · ${esc(card.currency)}/kg<input type="number" min=".0001" step="any" data-price-scenario value="${esc(choices.scenario)}" placeholder="${esc(published.price_per_kg)}"></label>`:''}</div>
      <div data-price-summary aria-live="polite"></div>`}</section>`;
    host.querySelector('[data-pricing=material]')?.addEventListener('click',()=>materialDialog(ctx,card,selected?.currency));
    if (!selected) return;
    const picker = host.querySelector('[data-price-supplier]');
    if (picker) picker.onchange = () => pick(picker.value);
    const quantity = host.querySelector('[data-price-qty]'), scenario = host.querySelector('[data-price-scenario]');
    quantity.oninput = () => {
      if (quantity.value && quantity.validity.valid) choices.quantity=Number(quantity.value);
      results();
    };
    if (scenario) scenario.oninput = () => {choices.scenario=scenario.value; results();};
    results();
    function results() {
      const area = host.querySelector('[data-price-summary]');
      if (!quantity.value || !quantity.validity.valid || (scenario && !scenario.validity.valid)) {
        area.textContent=t('请输入有效的询价数量和材料单价。','Enter a valid quantity and material price.');
        return;
      }
      const s = priceSummary(data,selected,choices.quantity,choices.scenario);
      const money = v => esc(selected.currency)+' '+v.toFixed(2);
      const benchmarks = [[t('当前报价','Selected quote'),s.selected],[t('同行均价','Peer mean'),s.peer],[t('单位材料成本','Material cost per unit'),s.material]];
      const largest = Math.max(...benchmarks.map(([,value])=>value || 0),.01);
      const bars = benchmarks.map(([label,value])=>`<div class="pricing-bar"><span>${label}</span><div class="pricing-track"><i style="width:${100*(value||0)/largest}%"></i></div><b>${value===null?'—':money(value)}</b></div>`).join('');
      const tier = applicableTier(data,selected,choices.quantity);
      const tiers = (data.quote_tiers || []).filter(q=>q.sku===sku && q.supplier_id===selected.supplier_id).sort((a,b)=>a.min_qty-b.min_qty);
      const basis = s.selected===null ? infeasibleQuantity(t) : tier ? t('适用阶梯起订量','Applied quantity break')+' '+tier.min_qty : t('使用基础报价','Base unit quote applies');
      const peerText = s.peer===null ? t('当前数量暂无同币种的其他适用报价。','No other applicable quote in this currency at this quantity.') :
        [s.selected!==null && `${t('相对其他供应商均价','Difference from the peer mean')} ${((s.selected/s.peer-1)*100).toFixed(1)}%`,
          `${s.peerCount} ${t('家同行','peers')}`].filter(Boolean).join(' · ');
      let materialText = t('请先录入当前商品的材料用量和行情来源。','Enter a material cost card for this product.');
      if (card && !published) materialText = data.market_mode==='removed'?t('行情连接已移除。','The market source was removed.'):
        data.market_error || t('暂无与成本卡材料、币种匹配的行情。','No market price matches the cost card material and currency.');
      if (card && published && card.currency!==selected.currency) materialText = t('材料与报价币种不同，无法计算差额。','Quote and material currencies differ.');
      if (s.material!==null) {
        const gap = s.selected===null ? '' : ' · '+t('报价高出材料成本','Quote less material cost')+' '+money(s.selected-s.material);
        materialText = `${esc(card.material)} · ${esc(card.kg_per_unit)} kg × ${esc(choices.scenario||published.price_per_kg)} ${esc(card.currency)}/kg + ${esc(card.other_per_unit)} ${esc(card.currency)}${gap}<br>
          ${t('行情来源','Market source')} ${esc(published.source)} · ${esc(published.as_of)}${choices.scenario?' · '+t('按情景价测算','Scenario price applied'):''}`;
      } else materialText=esc(materialText);
      const compare = quotes.map(q=>{
        const effective=applicableTier(data,q,choices.quantity);
        const unit=benchmarkUnitPrice(data,q,choices.quantity);
        return [`<button class="jump" type="button" data-price-pick="${esc(q.supplier_id)}">${esc(supplierName(q.supplier_id))}</button>`,
          unit===null?'—':esc(q.currency)+' '+unit.toFixed(2),unit===null?infeasibleQuantity(t):effective?effective.min_qty:t('基础价','Base quote'),
          `<span data-price-lead="${esc(q.supplier_id)}">—</span>`];
      });
      area.innerHTML=`${bars}<p class="subline">${basis} · ${peerText}</p><p class="subline">${materialText}</p>
        <p class="subline">${t('请核对规格、税费与运费口径。材料差额还包含加工等费用。','Verify specifications, tax and freight terms. The material gap also covers processing and other costs.')}</p>
        <div class="sheet-heading"><h3>${t('各供应商适用报价','Comparable quotes')}</h3>
        ${ctx.onAsk?button('ask',t('询问助手','Ask assistant')):''}</div>
        ${table([t('供应商','Supplier'),t('单价','Unit price'),t('起订数量','Minimum quantity'),
          ctx.example?t('假设交期（天）','Assumed lead (days)'):t('近 90 天平均交期（天）','90-day mean lead (days)')],compare)}
        <div class="sheet-heading"><h3>${esc(supplierName(selected.supplier_id))} · ${t('数量阶梯','Quantity breaks')}</h3>
        ${ctx.example?'':button('tier',t('新增档位','Add tier'),!canEdit)}</div>
        ${tiers.length?table([t('起订数量','Minimum quantity'),t('该档单价','Tier unit price'),...(ctx.example?[]:[t('操作','Action')])],tiers.map((r,i)=>[
          r.min_qty,money(Number(r.unit_price)),...(ctx.example?[]:[button('tier-'+i,t('编辑','Edit'),!canEdit)])])):
          `<p class="muted">${t('尚未登记数量档位，询价使用基础单价。','No quantity breaks recorded. The base quote applies.')}</p>`}`;
      area.querySelectorAll('[data-price-pick]').forEach(b=>b.onclick=()=>pick(b.dataset.pricePick));
      showLeadCells();
      area.querySelector('[data-pricing=tier]')?.addEventListener('click',()=>tierDialog(ctx,selected));
      if(!ctx.example) tiers.forEach((r,i)=>area.querySelector(`[data-pricing=tier-${i}]`).onclick=()=>tierDialog(ctx,selected,r));
      const ask=area.querySelector('[data-pricing=ask]');
      if (ask) ask.onclick=()=>{
        const question=t('比较采购报价','Compare quotes')+` · ${sku} · ${supplierName(selected.supplier_id)} · ${choices.quantity}`+
          (s.selected===null?'':' × '+selected.currency+' '+s.selected.toFixed(2));
        ctx.onAsk(question,getPriceExplanation({...ctx,supplierId:selected.supplier_id}),'price');
      };
    }
  }
  function pick(id) {
    selected=select(id);
    choices.supplier=id;
    show();
    ctx.onSupplierChange?.(id);
  }
  show();
  if(!ctx.example && selected){
    const panel=host.firstElementChild;
    ctx.api('/api/supplier-analysis?sku='+encodeURIComponent(sku)).then(report=>{
      if(host.firstElementChild!==panel || report.source==='example' || report.sku!==sku ||
          report.source_scope!==data.source_scopes?.supply?.id)return;
      for(const row of report.suppliers) leads.set(row.id,row.mean_lead_days);
      showLeadCells();
    }).catch(()=>{}); // Price comparison remains usable when delivery evidence is unavailable.
  }
}


export async function mountMarketConnection(host, ctx) {
  const {t,esc,api} = ctx, path='/api/market/connection';
  let config;
  try { config=await api(path); }
  catch(error) {host.textContent=error.message; return;}
  const modeLabel = config.mode==='api' ? (config.label || t('行情 API','Market API')) :
    config.mode==='removed' ? t('已移除','Removed') : t('供应商材料成本卡','Supplier cost cards');
  host.innerHTML=`<section class="sheet"><div class="sheet-heading"><h2>${t('原材料行情','Material prices')}</h2>
    <span class="pill">${esc(modeLabel)}</span></div>${config.url?`<p class="mono">${esc(config.url)}</p>`:''}
    <div class="align-row">${button('market-api',t('配置行情 API','Configure market API'))}
    ${config.mode!=='local'?button('market-local',t('使用成本卡行情','Use cost card prices')):''}
    ${config.mode!=='removed'?button('market-remove',t('移除行情源','Remove market source')):''}</div><p role="status" class="subline"></p></section>`;
  async function marketRequest(endpoint,method,body) {
    try {
      return await api(endpoint,method,{...body,expected_version:config.edit_version});
    } catch(error) {
      if(error.status===409 && host.isConnected) await mountMarketConnection(host,ctx);
      throw error;
    }
  }
  async function switchMarket(method,body) {
    host.querySelectorAll('button').forEach(el=>el.disabled=true);
    try {
      await marketRequest(path,method,body);
      await ctx.onSaved?.();
      if (host.isConnected) await mountMarketConnection(host,ctx);
    } catch(error) {
      host.querySelector('[role=status]').textContent=error.message;
      host.querySelectorAll('button').forEach(el=>el.disabled=false);
    }
  }
  host.querySelector('[data-pricing=market-local]')?.addEventListener('click',()=>switchMarket('PUT',{mode:'local'}));
  host.querySelector('[data-pricing=market-remove]')?.addEventListener('click',()=>switchMarket('DELETE',{}));
  host.querySelector('[data-pricing=market-api]').onclick = () => {
    const mapping=config.mapping?.material_prices || {};
    const mapFields=['material','currency','price_per_kg','as_of','source'];
    const mapInput=(name,value,placeholder)=>`<input name="map-${name}" maxlength="240" value="${esc(value||'')}" placeholder="${placeholder}" spellcheck="false">`;
    const fields=`<label class="full">${t('行情来源备注','Market source name')}<input name="label" maxlength="120" value="${esc(config.label||'')}"></label>
      <label class="full">${t('行情 API 链接','Market API URL')}<input required type="url" name="url" value="${esc(config.url||'')}" placeholder="https://…/material-prices"></label>
      <label class="full">${t('Bearer Token（选填）','Bearer token (optional)')}<input type="password" name="token" maxlength="8192" autocomplete="new-password"
      placeholder="${config.has_token?t('同一地址可留空沿用','Leave blank to reuse for this address'):''}"></label>
      <p class="full muted">${t('GET 返回 material_prices 数组。每行填写材料、币种、每 kg 单价、行情日期和来源。','Return a material_prices JSON array with material, currency, price per kg, date and source.')}</p>
      <code class="full price-example">${esc('{"material_prices":[{"material":"304","currency":"HKD","price_per_kg":20,"as_of":"2026-01-01","source":"Market bulletin"}]}')}</code>
      <details class="full"><summary>${t('自定义字段映射','Map source fields')}</summary><div class="form-fields">
        <label class="full">${t('JSON 数组路径','JSON array path')}${mapInput('path',mapping.path,'material_prices')}</label>
        ${mapFields.map(name=>`<label>${name}${mapInput(name,mapping.columns?.[name],name)}</label>`).join('')}</div></details>`;
    const actions=`<button class="secondary" value="test">${t('测试连接','Test connection')}</button>
      <button class="primary" value="save">${t('保存并启用','Save and enable')}</button>`;
    editDialog({...ctx,onSaved:async()=>{await ctx.onSaved?.(); if(host.isConnected) await mountMarketConnection(host,ctx);}},
      t('配置原材料行情 API','Configure material price API'),fields,actions,async (v,action)=>{
        const payload={mode:'api',label:v.label.trim(),url:v.url.trim()};
        if(v.token) payload.token=v.token;
        const columns=Object.fromEntries(mapFields.filter(key=>v['map-'+key].trim()).map(key=>[key,v['map-'+key].trim()]));
        const arrayPath=v['map-path'].trim();
        if(arrayPath || Object.keys(columns).length) payload.mapping={material_prices:{path:arrayPath||'material_prices',columns}};
        if(action==='test'){
          const result=await marketRequest(path+'/test','POST',payload);
          return t('连接成功，行情条数 ','Connection succeeded. Price records: ')+result.counts.material_prices;
        }
        await marketRequest(path,'PUT',payload);
      });
  };
}

export function mountMarketWorkspace(host,ctx) {
  const {data,sku,t,esc}=ctx;
  const card=(data.material_costs||[]).find(c=>c.sku===sku);
  const prices=(data.material_prices||[]).filter(row=>!card || (row.material===card.material && row.currency===card.currency &&
    (data.market_mode==='api' || row.sku===sku))).sort((a,b)=>b.as_of.localeCompare(a.as_of));
  const empty=data.market_error || (data.market_mode==='removed'?t('行情连接已移除，可在连接中心恢复。','The market source was removed. Restore it in Connections.'):
    t('暂无匹配行情。可在供应商分析录入材料成本卡，或在连接中心接入行情 API。','No matching price. Enter a cost card in Supplier analysis or connect a market API.'));
  host.innerHTML=`<section class="sheet"><div class="sheet-heading"><h2>${t('原材料行情','Material prices')}</h2>
    <span class="pill">${data.market_mode==='api'?t('行情 API','Market API'):data.market_mode==='removed'?t('已移除','Removed'):t('成本卡行情','Cost card prices')}</span></div>
    ${prices.length?table([t('材料','Material'),t('每 kg 单价','Price per kg'),t('行情日期','Price date'),t('来源','Source')],
      prices.map(row=>[esc(row.material),esc(row.currency)+' '+esc(row.price_per_kg),esc(row.as_of),esc(row.source)])):
      `<p class="empty-text">${esc(empty)}</p>`}</section>`;
}


let previewOpen=false;

function prototypePricing() {
  const sku='DEMO-PRICE', locations=[
    {id:'V01',name:'华辰制造',price:32.4,lead:14},{id:'V02',name:'东源实业',price:30.8,lead:18},{id:'V03',name:'远景精工',price:33.6,lead:11}
  ];
  const quotes=locations.map(v=>({sku,supplier_id:v.id,currency:'CNY',lead_days:v.lead,unit_price:Math.round(v.price*1.03*100)/100}));
  const tiers=locations.flatMap(v=>[
    {sku,supplier_id:v.id,min_qty:501,unit_price:v.price},
    {sku,supplier_id:v.id,min_qty:5000,unit_price:Math.round(v.price*.94*100)/100}
  ]);
  const card={sku,material:'304 不锈钢 / Stainless steel',kg_per_unit:.4,other_per_unit:4,price_per_kg:20,
    currency:'CNY',as_of:'2026-11-01',source:'原型假设 / Prototype assumption'};
  return {sku,data:{quotes,locations,quote_tiers:tiers,material_costs:[card],market_mode:'local',material_prices:[card]}};
}

export function mountPriceAnalysis(host,ctx) {
  const {data,sku,t}=ctx;
  const sampleAvailable=ctx.canEdit && sku==='SKU-001' && !data.connection_read_only && data.market_mode==='local' &&
    (!data.material_costs?.some(row=>row.sku===sku) || !data.quote_tiers?.some(row=>row.sku===sku));
  if (!sampleAvailable) {
    previewOpen=false;
    renderPriceCard(host,ctx);
    return;
  }
  const label=previewOpen ? t('返回实际报价','Return to actual quotes') : t('查看原型示例','View prototype example');
  host.innerHTML=`<div class="pricing-example-toggle"><span class="muted">${previewOpen?
    t('原型示例 · 三家模拟供应商，CNY 假设价格','Prototype example · three simulated suppliers and assumed CNY prices'):
    t('可用原型示例试算 500、1,000 和 5,000 件的报价。','Try the prototype quotes at 500, 1,000 and 5,000 units.')}</span>
    ${button('example',label)}</div><div data-price-card></div>`;
  host.querySelector('[data-pricing=example]').onclick=()=>{previewOpen=!previewOpen;mountPriceAnalysis(host,ctx);};
  const target=host.querySelector('[data-price-card]');
  if(previewOpen) {
    renderPriceCard(target,{...ctx,...prototypePricing(),canEdit:false,example:true,supplierId:null,onAsk:null,onSupplierChange:null});
  } else renderPriceCard(target,ctx);
}


export function getPriceExplanation(ctx) {
  const {data,sku,t}=ctx;
  if(!data || !sku) return '';
  const choices=selectionBySku.get(sku) || {};
  const quotes=data.quotes.filter(q=>q.sku===sku);
  const supplierId=ctx.supplierId || choices.supplier || quotes[0]?.supplier_id;
  const quote=quotes.find(q=>q.supplier_id===supplierId);
  if(!quote) return `${sku} · ${t('所选供应商缺少该商品报价。','No quote from the selected supplier for this product.')}`;
  const currency=quote.currency, quantity=choices.quantity || 1000;
  const card=(data.material_costs||[]).find(row=>row.sku===sku), published=materialPrice(data,card);
  const priceKey=JSON.stringify([published,card?.material,card?.currency]);
  const scenario=priceKey===choices.priceKey && Number(choices.scenario)>0 ? choices.scenario : '';
  const result=priceSummary(data,quote,quantity,scenario);
  const tier=applicableTier(data,quote,quantity);
  const supplier=data.locations.find(l=>l.id===supplierId)?.name || supplierId;
  if(result.selected===null)return `${sku} · ${supplier} (${supplierId}) · ${quantity} · ${infeasibleQuantity(t)}`;
  const lines=[`${sku} · ${supplier} (${supplierId}) · ${quantity} × ${currency} ${result.selected.toFixed(2)}`,
    tier ? t('适用起订量','Applied quantity break')+' '+tier.min_qty : t('基础报价','Base quote')];
  if(result.peer!==null) lines.push(t('其他同币种供应商均价','Other suppliers’ same-currency mean')+
    ` (${result.peerCount}) ${currency} ${result.peer.toFixed(2)} · ${((result.selected/result.peer-1)*100).toFixed(1)}%`);
  else lines.push(t('暂无同币种同行报价。','Comparable peer prices unavailable.'));
  if(result.material!==null) lines.push(`${card.material} · ${card.kg_per_unit} kg × ${scenario||published.price_per_kg} ${currency}/kg + ${card.other_per_unit} ${currency} = ${result.material.toFixed(2)} ${currency}`,
    t('报价与单位材料成本之差','Quote less unit material cost')+` ${currency} ${(result.selected-result.material).toFixed(2)}`,
    `${t('行情来源','Market source')} ${published.source} · ${published.as_of}${scenario?' · '+t('情景价','Scenario price'):''}`);
  else lines.push(t('暂无可比材料成本。','Comparable unit material cost unavailable.'));
  return lines.join('\n');
}

