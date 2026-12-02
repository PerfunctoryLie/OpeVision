import {benchmarkUnitPrice,quantityRestriction} from './price-analysis.js';
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pending = new WeakMap();
let method = 'z', compare = '', lastMount;
const sheet = (heading, body, right='') => `<section class="sheet"><div class="sheet-heading"><h2>${esc(heading)}</h2>${right}</div>${body}</section>`;
function syncScroll(slider) {
  const wrap=slider.previousElementSibling, extent=Math.max(0,wrap.scrollWidth-wrap.clientWidth);
  slider.max=String(extent);
  slider.value=String(wrap.scrollLeft);
  slider.hidden=extent<=1;
}
window.addEventListener('resize',()=>document.querySelectorAll('[data-sa-scroll]').forEach(syncScroll));
function scrollControls(host,t) {
  host.querySelectorAll('.sd-tablewrap').forEach(wrap=>{
    const slider=document.createElement('input');
    slider.type='range';slider.min='0';slider.step='1';slider.dataset.saScroll='';slider.style.width='100%';
    slider.setAttribute('aria-label',t('左右移动表格','Scroll the table horizontally'));
    wrap.after(slider);
    slider.oninput=()=>{wrap.scrollLeft=Number(slider.value);};
    wrap.onscroll=()=>{slider.value=String(wrap.scrollLeft);};
    syncScroll(slider);
    const details=wrap.closest('details');
    if(details)details.addEventListener('toggle',()=>syncScroll(slider));
  });
}
function table(headers, rows) {
  return `<div class="sd-tablewrap"><table class="sd-table"><thead><tr>${headers.map(h=>`<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(c=>`<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
function pick(label, key, values, active) {
  return `<label>${esc(label)}<select data-sa="${key}">${values.map(([id,name])=>`<option value="${esc(id)}" ${id===active?'selected':''}>${esc(name)}</option>`).join('')}</select></label>`;
}
function labels(lang) {
  const t = (zh,en) => lang==='en'?en:zh;
  const fmt = (value, digits=2) => value == null ? '—' : Number(value).toLocaleString(lang==='en'?'en-US':'zh-CN',{maximumFractionDigits:digits});
  const pct = x => x == null ? '—' : fmt(x*100,2)+'%';
  return {t,fmt,pct};
}
function deliveryChart(rows, t, fmt) {
  if (!rows.length) return `<p class="empty-text">${t('近 90 天没有实际交付记录。','No deliveries recorded in the last 90 days.')}</p>`;
  const width=540, height=143, top=25, bottom=105, max=Math.max(1,...rows.map(r=>r.lead_days));
  const points=rows.map((r,i)=>({x:rows.length===1?width/2:32+(width-64)*i/(rows.length-1),y:bottom-(bottom-top)*r.lead_days/max,r}));
  return `<svg class="number-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(rows.map(r=>r.date+' '+fmt(r.lead_days)+t(' 天',' days')).join(' · '))}">
  <path d="M18 ${bottom}H522" stroke="var(--line)"/><polyline points="${points.map(p=>p.x+','+p.y).join(' ')}" fill="none" stroke="var(--viz-series)" stroke-width="2.5"/>
  ${points.map(({x,y,r})=>`<circle cx="${x}" cy="${y}" r="4" fill="var(--viz-series)"/><g text-anchor="middle" font-size="12" fill="var(--ink)"><text x="${x}" y="${y-10}">${fmt(r.lead_days)}</text><text x="${x}" y="129">${esc(r.date.slice(5))}</text></g>`).join('')}</svg>`;
}
const fields = [
  ['tested','检验件数','Inspected','1'],['passed','合格件数','Passed','1'],
  ['lead_days','实际交期（天）','Actual lead (days)','any'],['promised_days','承诺交期（天）','Promised lead (days)','any'],
  ['material_price','材料价 / kg','Material price / kg','any'],['quote_price','同规格报价 / 件','Comparable quote / unit','any'],
];
function observations(data, t, fmt, readOnly) {
  const add = readOnly?'':`<button class="secondary" data-sa="add">${t('新增实测记录','Add observation')}</button>`;
  const headers=[t('日期','Date'),...fields.map(f=>t(f[1],f[2]))];
  const writable = !readOnly && data.source!=='example';
  if(writable) headers.push(t('操作','Action'));
  const rows = data.rows.map((row,i)=>[row.date,...fields.map(([key])=>fmt(row[key])),...(writable?[`<button class="jump" data-row="${i}">${t('编辑','Edit')}</button>`]:[])]);
  const body = rows.length?`<details><summary>${t('查看观察明细','View observations')} · ${rows.length} · ${esc(data.currency)}</summary>${table(headers,rows)}</details>`:`<p class="empty-text">${t('尚无观察记录。','No observations recorded.')}</p>`;
  return sheet(t('检验、交付与价格样本','Inspection, delivery and price observations'),body,add);
}
function statisticalResult(data, t, fmt, pct, method) {
  const methods=[['z',t('合格率 · z 检验','Pass rate · z test')],['t',t('交期 · Welch t 检验','Lead time · Welch t')],['bayes',t('合格率 · 贝叶斯估计','Pass rate · Bayesian estimate')],['regression',t('材料与报价 · 回归','Material & quote · regression')]];
  const isPair=['z','t'].includes(method), rows=[];
  const s=data.stats[method], p=x=>x<.001?'p < 0.001':'p = '+fmt(x,3);
  let note;
  if(method==='z') {
    note=t('比较两个供应商的独立检验样本。双侧 z 检验使用合并比例，各组预期合格及不合格件数均须达到 5。','Two-sided pooled-proportion z test on independent inspections. Each expected pass and fail count must reach five.');
    if(s) rows.push([t('检验件数','Inspected'),s.n.map(x=>fmt(x)).join(' / ')],[t('合格率差（所选 − 对照）','Pass-rate difference (selected − comparison)'),fmt(100*s.difference)+' pp'],[t('双侧检验','Two-sided test'),'z = '+fmt(s.z,3)+' · '+p(s.p)]);
  } else if(method==='t') {
    note=t('使用近 90 天的独立交付记录，假定各组交期大致正态，允许方差不同。每组至少两笔，标准误须大于零。','Uses independent deliveries over 90 days, approximately normal within each group. Unequal variances are allowed. Each group needs two deliveries and the standard error must be positive.');
    if(s) rows.push([t('交付样本数','Deliveries'),s.n.join(' / ')],[t('平均交期差（所选 − 对照）','Mean lead difference (selected − comparison)'),fmt(s.difference)+t(' 天',' days')],[t('双侧 Welch 检验','Two-sided Welch test'),'t = '+fmt(s.t,3)+' · df = '+fmt(s.df)+' · '+p(s.p)]);
  } else if(method==='bayes') {
    note=t('以 Beta(1,1) 为先验，假定检验件独立且合格概率稳定。95% 等尾区间描述观察数据给出的后验范围。','Uniform Beta(1,1) prior; inspections are assumed independent with a stable pass probability. The interval is the equal-tailed 95% posterior interval.');
    if(s) rows.push([t('先验 → 后验','Prior → posterior'),`Beta(1,1) → Beta(${s.alpha},${s.beta})`],[t('后验均值','Posterior mean'),pct(s.mean)],[t('95% 可信区间','95% credible interval'),s.interval.map(pct).join(' – ')],[t('合格率至少 98% 的后验概率','Posterior probability of ≥ 98% passing'),pct(s.threshold_probability)]);
  } else {
    note=t('同一 SKU、供应商、币种及规格下，用同期材料价与报价拟合含截距的直线。至少三对数据，材料价须有变化。R² 衡量样本内拟合。','Fits a line with intercept to contemporaneous material and quote prices for one SKU, supplier, currency and specification. Needs three pairs and varying material prices. R² measures in-sample fit.');
    if(s) rows.push([t('历史价格对','Historical pairs'),fmt(s.n)],[t('材料每涨 1 / kg 的对应报价变化','Quote change per 1 / kg'),fmt(s.slope,4)+' '+esc(data.currency)+t(' / 件',' / unit')],[t('截距','Intercept'),fmt(s.intercept,4)],[t('样本内 R²','In-sample R²'),s.r2==null?t('报价无变化，无法定义','Undefined for constant quotes'):fmt(s.r2,4)]);
  }
  return {methods,isPair,rows,s,note};
}
export async function getSupplierExplanation(ctx,question){
  const requested=/贝叶斯|bayes/i.test(question)?'bayes':/welch|t[- ]?(检验|test)/i.test(question)?'t':
    /z[- ]?(检验|test)/i.test(question)?'z':/回归|regression/i.test(question)?'regression':method;
  const {t,fmt,pct}=labels(ctx.lang);
  if(ctx.data.removed_sources?.includes('supply'))return t('请先恢复供应商库。','Restore the supplier source first.');
  const params=new URLSearchParams({sku:ctx.sku,supplier_id:ctx.supplierId||'',compare_id:compare});
  const data=await ctx.api('/api/supplier-analysis?'+params);
  if(data.sku!==ctx.sku || data.source_scope!==ctx.data.source_scopes?.supply?.id)
    throw new Error(t('供应商来源已变更，请刷新后重新提问。','The supplier source changed. Refresh and ask again.'));
  const {methods,isPair,rows,note}=statisticalResult(data,t,fmt,pct,requested);
  const name=id=>data.suppliers.find(v=>v.id===id)?.name||id;
  const source=data.source==='example'?t('本机示例','Local example'):data.source==='external'?t('外部供应商 API','External supplier API'):t('本机实测','Local observations');
  return [methods.find(m=>m[0]===requested)[1],source+' · '+data.as_of+' · '+name(data.supplier_id)+(isPair?' / '+name(data.compare_id):''),
    ...(rows.length?rows.map(pair=>pair.join(' · ')):[t('当前样本未满足计算条件。','Insufficient observations.')]),note].join('\n');
}
function statsPanel(data, t, fmt, pct) {
  const {methods,isPair,rows,s,note}=statisticalResult(data,t,fmt,pct,method);
  const choices = data.suppliers.filter(x=>x.id!==data.supplier_id).map(x=>[x.id,x.name]);
  const controls = `<div class="filter-bar">${pick(t('方法','Method'),'method',methods,method)}${isPair?pick(t('比较对象','Compare with'),'compare',choices,data.compare_id):''}</div>`;
  return sheet(t('统计结果','Statistical results'),controls+(s?table([t('项目','Measure'),t('结果','Result')],rows):`<p class="empty-text">${t('当前样本未满足下列计算条件。','The current observations do not meet the conditions below.')}</p>`)+`<p class="subline">${note}</p>`);
}
function editor(data, index, options) {
  const {t} = labels(options.lang), rows=data.source==='example'?[]:data.rows.slice();
  const existing=index==null?{}:rows[index], el=document.createElement('dialog');
  el.style.cssText='width:min(490px,95vw);max-height:90dvh;overflow:auto;border:1px solid var(--line);border-radius:10px;padding:18px;color:var(--ink)';
  el.setAttribute('aria-labelledby','sa-edit-heading');
  const name=data.suppliers.find(v=>v.id===data.supplier_id)?.name || data.supplier_id;
  el.innerHTML=`<form><div class="dialog-head"><h2 id="sa-edit-heading">${t('观察记录','Observation')}</h2><button type="button" class="quiet" data-close>${t('关闭','Close')}</button></div><p class="muted">${esc(data.sku)} · ${esc(name)}</p>
    <p class="subline">${t('至少填写一组完整数据：检验与合格件数、实际与承诺交期，或同一时期的材料价与报价。','Enter at least one pair: inspected and passed, actual and promised lead times, or material price and comparable quote for the same period.')}</p>
    <div class="form-fields"><label>${t('观察日期','Observation date')}<input name="date" type="date" required max="${data.as_of}" value="${existing.date||data.as_of}"></label>
    <label>${t('价格币种','Price currency')}<input name="currency" pattern="[A-Z]{3}" maxlength="3" required value="${esc(data.currency)}" ${rows.some((r,i)=>i!==index&&r.material_price!=null)?'readonly':''}></label>
    ${fields.map(([key,zh,en,step])=>`<label>${t(zh,en)}<input name="${key}" type="number" min="0" step="${step}" value="${existing[key]??''}"></label>`).join('')}</div><p role="alert" class="error-text"></p>
    <div class="dialog-actions">${index==null?'':`<button data-delete type="button" class="quiet">${t('删除此笔','Delete observation')}</button>`}<button type="submit" class="primary">${t('保存','Save')}</button></div></form>`;
  document.body.append(el);el.showModal();el.addEventListener('close',()=>el.remove(),{once:true});
  const form=el.querySelector('form'), error=el.querySelector('[role=alert]');
  el.querySelector('[data-close]').onclick=()=>el.close();
  async function persist(remove) {
    const next=rows.slice(), field=key=>form.elements.namedItem(key);
    if(remove) next.splice(index,1);
    else {
      const row={date:field('date').value};
      fields.forEach(([key])=>{if(field(key).value!=='')row[key]=field(key).valueAsNumber;});
      if ((row.tested==null)!==(row.passed==null)||(row.lead_days==null)!==(row.promised_days==null)||(row.material_price==null)!==(row.quote_price==null)||
          Object.keys(row).length===1||row.tested===0||row.passed>row.tested||row.material_price===0||row.quote_price===0) {
        error.textContent=t('请完整填写至少一组数据。检验数量和价格须大于零，合格数须在检验数量以内。','Complete at least one pair. Inspected count and prices must be positive; passed cannot exceed inspected.');return;
      }
      if(index==null)next.push(row);else next[index]=row;
    }
    const buttons=[...el.querySelectorAll('button')]; buttons.forEach(b=>b.disabled=true);
    try {
      await options.api('/api/supplier-analysis','PUT',{sku:data.sku,supplier_id:data.supplier_id,currency:field('currency').value,rows:next,revision:data.revision});
      el.close();
      if(lastMount?.host.isConnected) await mountSupplierAnalysis(lastMount.host,lastMount.options);
    } catch(e) {
      error.textContent=e.message;buttons.forEach(b=>b.disabled=false);
    }
  }
  form.onsubmit=e=>{e.preventDefault();void persist(false);};
  if(index!=null)el.querySelector('[data-delete]').onclick=()=>void persist(true);
}
export async function mountSupplierAnalysis(host, options) {
  if(!host)return;
  const marker=Symbol();pending.set(host,marker);lastMount={host,options};
  const {t,fmt,pct}=labels(options.lang);
  const params=new URLSearchParams({sku:options.sku,supplier_id:options.supplierId||'',compare_id:compare});
  if(!host.hasChildNodes())host.textContent=t('正在读取供应商观察…','Loading supplier observations…');
  try {
    const data=await options.api('/api/supplier-analysis?'+params);
    if(pending.get(host)!==marker||!host.isConnected)return;
    const selected=data.suppliers.find(v=>v.id===data.supplier_id), readOnly=data.read_only||options.readOnly;
    if(!selected){host.textContent=t('此数据源没有可分析的供应商。','No suppliers in this source.');return;}
    const provenance=data.source==='example'?t('本机示例 · 录入实测后整组切换','Local example · recording actuals replaces this example view'):data.source==='external'?t('外部供应商 API','External supplier API'):t('本机实测','Local observations');
    const headings=[t('供应商','Supplier'),t('合格率','Pass rate'),t('检验','Inspected'),t('合格','Passed'),t('不合格','Rejected'),t('平均交期 / 天','Mean lead / days'),t('准时率','On time'),t('千件单价','Price at 1,000'),t('供应商编号','ID')];
    const matrix=data.suppliers.map(v=>{
      const quote=options.data?.quotes?.find(q=>q.sku===data.sku&&q.supplier_id===v.id);
      const price=quote?benchmarkUnitPrice(options.data,quote,1000):null;
      return [`<button type="button" class="jump" data-vendor="${esc(v.id)}" aria-pressed="${v.id===selected.id}">${esc(v.name)}</button>`,pct(v.pass_rate),v.tested?fmt(v.tested):'—',v.tested?fmt(v.passed):'—',v.tested?fmt(v.rejected):'—',fmt(v.mean_lead_days),pct(v.on_time_rate),price==null?esc(quantityRestriction(options.data,quote,1000,t)||'—'):esc(quote.currency)+' '+fmt(price),esc(v.id)];
    });
    const pairs=[[t('检验合格率','Inspection pass rate'),pct(selected.pass_rate)],[t('平均交期 / 天','Mean lead / days'),fmt(selected.mean_lead_days)],[t('准时交付','On-time deliveries'),selected.deliveries?selected.on_time+' / '+selected.deliveries:'—']];
    const start=new Date(data.as_of+'T12:00:00Z');start.setUTCDate(start.getUTCDate()-89);
    const deliveries=data.rows.filter(r=>r.lead_days!=null&&r.date>=start.toISOString().slice(0,10)).sort((a,b)=>a.date.localeCompare(b.date)).slice(-6);
    function render(){
      const comparison=sheet(t('供应商对照','Supplier comparison'),table(headings,matrix),`<small>${provenance} · ${t('近 90 天','Last 90 days')} · ${data.as_of}</small>`);
      const quality=`<div class="measures">${pairs.map(([label,val])=>`<div class="measure"><span>${label}</span><strong>${val}</strong></div>`).join('')}</div>`+
        sheet(t('最近 6 笔实际交期（天）','Last six delivery lead times (days)'),deliveryChart(deliveries,t,fmt),`<small>${esc(selected.name)}</small>`);
      host.innerHTML=`<div class="flow">${comparison}${options.tab==='stats'?statsPanel(data,t,fmt,pct):quality}${observations(data,t,fmt,readOnly)}</div>`;
      scrollControls(host,t);
    }
    render();
    host.onchange=e=>{
      if(e.target.dataset.sa==='method'){method=e.target.value;render();host.querySelector('[data-sa=method]')?.focus();}
      if(e.target.dataset.sa==='compare'){compare=e.target.value;void mountSupplierAnalysis(host,options);}
    };
    host.onclick=e=>{
      const btn=e.target.closest('button');
      if(btn?.hasAttribute('data-vendor')){options.onSupplierChange?.(btn.dataset.vendor);return;}
      if(!btn||readOnly)return;
      if(btn.dataset.sa==='add')editor(data,null,options);
      if(btn.hasAttribute('data-row'))editor(data,Number(btn.dataset.row),options);
    };
  }catch(e){if(pending.get(host)===marker)host.textContent=e.message;}
}
