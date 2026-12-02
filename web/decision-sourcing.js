import {tierUnitPrice} from './price-analysis.js';
import {key,metrics,checks,charges,defaultWeights,amount,offerKey,termsFor,publishedTerms,fxFor,costCandidates,
  evaluateSuppliers,comparisonStamp,compareBreakdowns} from './decision-sourcing-model.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const input=(name,label,value,attrs='type="text" maxlength="160"')=>
  `<label>${esc(label)}<input name="${name}" value="${esc(value)}" ${attrs}></label>`;
const select=(name,label,options,value,attrs='')=>`<label>${esc(label)}<select name="${name}" ${attrs}>${options.map(([v,l])=>
  `<option value="${esc(v)}" ${v===value?'selected':''}>${esc(l)}</option>`).join('')}</select></label>`;
const num=(name,label,value,{min=0,step='any',required=false,max}={})=>input(name,label,value,
  `type="number" min="${min}" step="${step}" ${max!=null?'max="'+max+'"':''} ${required?'required':''}`);
const check=(name,label,value)=>`<label><span><input style="width:auto;min-height:0" type="checkbox" name="${name}" ${value?'checked':''}> ${esc(label)}</span></label>`;
const fields=html=>`<div class="form-fields">${html}</div>`;
const note=text=>`<p class="subline">${esc(text)}</p>`;
const sheet=(title,body)=>`<section class="sheet"><h2>${esc(title)}</h2>${body}</section>`;
const table=(head,rows)=>`<div class="sd-tablewrap" tabindex="0"><table class="sd-table"><thead><tr>${head.map(h=>`<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r=>`<tr>${r.map(c=>`<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
const form=(id,body,t)=>`<form data-sourcing-form="${id}">${body}<div class="dialog-actions"><button class="primary" type="submit">${t('保存并计算','Save and calculate')}</button></div><p class="error-text" role="alert"></p></form>`;
const mounts=new WeakMap();

function knownGap(data,sku){
  if(data.unmapped_skus?.includes(sku)||data.removed_sources?.some(k=>['inventory','sales'].includes(k)))return null;
  const stock=new Map();
  for(const r of data.balances||[])if(r.sku===sku)stock.set(r.warehouse_id,(stock.get(r.warehouse_id)||0)+Number(r.qty));
  for(const r of data.orders||[])if(r.sku===sku)stock.set(r.warehouse_id,(stock.get(r.warehouse_id)||0)-Math.max(0,Number(r.qty)-Number(r.shipped_qty??0)));
  return [...stock.values()].reduce((total,q)=>total+Math.max(0,-q),0);
}

export function mountSourcing(host,ctx){
  const token={};mounts.set(host,token);
  const {data,sku}=ctx, t=(zh,en)=>ctx.lang==='en'?en:zh;
  const quotes=(data.quotes||[]).filter(q=>q.sku===sku);
  const vendName=id=>data.locations?.find(v=>v.id===id)?.name||id;
  const vendors=quotes.map(q=>[q.supplier_id,vendName(q.supplier_id)]);
  const supplierIds=new Set([...vendors.map(([id])=>id),...(data.locations||[]).filter(p=>p.kind==='supplier').map(p=>p.id)]);
  const allSuppliers=[...supplierIds].map(id=>[id,vendName(id)]);
  if(!allSuppliers.length || data.removed_sources?.includes('supply')){
    host.innerHTML=sheet(t('采购比选','Sourcing comparison'),note(t('请先接入供应商数据。','Connect a supplier source to begin.')));return;
  }
  const currencies=[...new Set(quotes.map(q=>q.currency))];
  const basisDefaults={currency:currencies[0],quantity:1,spec:'',terms:'',names:[t('材料','Material'),t('加工','Conversion'),t('印刷','Printing'),t('包装','Packaging'),t('配送','Delivery')]};
  let settings=ctx.settings||{}, scenario=settings[key(sku)]||{};
  const base=currencies.includes(scenario.base)?scenario.base:currencies[0];
  scenario={...scenario,base,basis:scenario.basis||basisDefaults};
  const legacyMap={'材料 / Material':t('材料','Material'),'加工 / Conversion':t('加工','Conversion'),'印刷 / Printing':t('印刷','Printing'),'包装 / Packaging':t('包装','Packaging'),'配送 / Delivery':t('配送','Delivery')};
  if(Array.isArray(scenario.basis.names))scenario={...scenario,basis:{...scenario.basis,names:scenario.basis.names.map(n=>legacyMap[n]??n)}};
  const requested=ctx.selection?.sku===sku&&ctx.selection?.origin==='quote-review'?ctx.selection.supplier_id:scenario.primary;
  let primary=vendors.some(([id])=>id===requested)?requested:vendors[0]?.[0];
  let active=primary||allSuppliers[0][0], tab=quotes.length?'cost':'score', report=null, metricState='idle', saving=false, changed=false, saved=false;
  const selected=ctx.selection?.sku===sku&&amount(ctx.selection.gap)!==null?ctx.selection:null;
  const sourceGap=selected?Number(selected.gap):knownGap(data,sku);
  let override=selected?null:scenario.gapOverride;
  const fmt=(v,digits=2)=>v==null?'—':Number(v).toLocaleString(ctx.lang==='en'?'en-GB':'zh-CN',{maximumFractionDigits:digits});
  const count=(n,d)=>d>0?`${fmt(n)}/${fmt(d)} · ${fmt(100*n/d,1)}%`:'—';
  const selectedQuote=()=>quotes.find(q=>q.supplier_id===active);
  const currencyPick=(name,label,value,attrs)=>select(name,label,currencies.map(v=>[v,v]),value,attrs);
  const vendorPick=()=>select('vendor',t('编辑供应商','Edit supplier'),tab==='score'?allSuppliers:vendors,active,'data-sourcing-change="vendor"');
  const names={
    price:t('报价','Price'),quality:t('合格率','Inspection pass rate'),delivery:t('准时率','On-time rate'),
    pressure:t('压力等级 / 技术规格','Pressure rating / specification'),material:t('材质 / 工艺','Material / process'),certificate:t('必需证书','Required certificate'),
    freight:t('运费','Freight'),transit:t('在途资金占用','In-transit capital'),insurance:t('保险','Insurance'),tax:t('税费','Duty and tax')
  };
  const labels={pass:t('通过','Qualified'),fail:t('未通过','Failed'),unknown:t('待确认','Pending'),noRules:t('待设资格条件','Set requirements'),
    gap:t('按缺口','Cover shortage'),alternate:t('换供应商补缺','Alternate supplier'),discount:t('折扣门槛','Discount tier'),constraint:t('最低可行量','Feasible minimum'),
    boundary:t('阶梯边界','Tier boundary'),eoq:t('EOQ 整箱候选','EOQ pack candidate')};

  function cost(){
    const geo=selected?.warehouse?vendName(selected.warehouse):'';
    const origin=selected?.origin==='quote-review'?t('报价审核需求 · 按现行报价计算','Review demand at current catalogue prices'):
      selected?t('采购清单缺口','Purchasing list shortage'):t('各仓已接订单未发量超出现存量的合计','Open order shortfalls against stock, summed across warehouses');
    const gap=amount(override)??sourceGap, cc=scenario.base, common=scenario.annualCosts?.[key(cc)]||{};
    const cash=(v,c=cc)=>v==null?'—':c+' '+fmt(v);
    const commonForm=fields(
      num('annual',t('年需求量','Annual demand'),scenario.annual,{min:.000001})+
      num('gap',t('本次缺口覆盖值（留空沿用数据）','Override shortage (blank uses records)'),override,{step:1})+
      num('order',t('每次固定下单费用','Fixed cost per order')+' · '+cc,common.order)+
      num('hold',t('每件年持有成本（含仓储）','Annual holding per unit incl. storage')+' · '+cc,common.hold)+
      select('primary',t('当前供应商','Current supplier'),vendors,primary)+
      check('steady',t('需求稳定，加入 EOQ 候选量','Stable demand, include EOQ candidates'),scenario.steady));
    const currencyBar=`<div class="filter-bar">${currencyPick('base',t('比较币种','Comparison currency'),cc,'data-sourcing-change="base"')}</div>`;
    const commonSheet=sheet(t('按缺口比较采购数量','Compare order quantities for the shortage'),
      note([sku,geo,origin,fmt(sourceGap)].filter(Boolean).join(' · '))+currencyBar+form('policy',commonForm,t));
    const quote=selectedQuote(), terms=termsFor(scenario,quote,data),live=publishedTerms(data,quote);
    const overrides=scenario.terms?.[offerKey(quote)]||{};
    const labelsByField={moq:t('起订量','MOQ'),pack:t('包装','Pack size'),freight:t('运费','Freight')};
    const custom=Object.entries(labelsByField).filter(([k])=>Object.hasOwn(overrides,k)).map(([,name])=>name);
    const reference=live?note(t('现行报价 ','Active quote ')+'V'+live.revision+' · '+t('起订量 ','MOQ ')+(live.moq??'—')+' · '+t('每包 ','Pack ')+(live.pack_size??'—')+
      ' · '+names.freight+' '+({included:t('已含','Included'),unknown:labels.unknown,extra:live.freight_amount==null?t('另计，金额待确认','Additional, amount pending'):quote.currency+' '+fmt(live.freight_amount)}[live.freight]||labels.unknown)+
      (custom.length?' · '+t('使用情景覆盖 ','Scenario overrides ')+custom.join(' / '):'')+
      (live.moq==null||live.pack_size==null?' · '+t('未注明的起订量或包装以表内假设试算。','Unspecified MOQ or pack size uses the form assumption.'):'')
    ):'';
    const modes=[['unknown',labels.unknown],['included',t('报价已含 / 无额外费用','Included / no extra charge')],['extra',t('另计','Additional')]];
    const basis={freight:t('每票金额','Amount per shipment'),insurance:t('每件金额','Amount per unit'),tax:t('每件金额','Amount per unit'),transit:t('运输天数','Days in transit')};
    const local=quote.currency;
    const fees=charges.map(c=>select(c+'Mode',names[c],modes,terms[c]?.mode||'unknown')+
      num(c+'Value',names[c]+' · '+basis[c]+(c==='transit'?'':' · '+local),terms[c]?.value)).join('');
    const vendorSheet=sheet(t('供应商报价条件','Supplier terms'),
      `<div class="filter-bar">${vendorPick()}</div>`+reference+form('terms',fields(
        num('moq',t('起订量','Minimum order'),terms.moq??1,{min:1,step:1,required:true})+
        num('pack',t('整箱量','Pack size'),terms.pack??1,{min:1,step:1,required:true})+
        (local===cc?'':num('fx',t('情景汇率','Scenario FX')+' · 1 '+local+' = ? '+cc,fxFor(scenario,local),{min:.000000001}))+fees+
        num('capital',t('在途货值年资金占用率 %','Annual capital rate on goods in transit %'),terms.capital))+
        note(t('运费按每次订货计，保险与税费按每件计。在途占用按年货值 × 天数 / 365 × 年资金率计。另计项目须填金额或明确填 0。','Freight is per order. Insurance and duty are per unit. In-transit capital is annual goods value × days / 365 × annual rate. Enter each additional charge, using zero when confirmed.')),t));
    const results=costCandidates(data,sku,scenario,gap,primary);
    const head=[t('供应商','Supplier'),t('方案','Option'),t('每次订量','Order size'),t('阶梯单价','Tier price'),t('本次货款','Order goods value'),t('每年下单次数','Orders/year'),
      t('年货款','Annual purchases'),t('年下单成本','Annual ordering'),t('年持有成本','Annual holding'),t('年基本总成本','Annual base total'),t('年落地总成本','Annual landed total')];
    const rows=results.map(r=>[vendName(r.id),r.why.map(n=>labels[n]).join(' / '),fmt(r.q),cash(r.unit,r.currency),cash(r.price==null?null:r.price*r.q),
      fmt(r.orders),cash(r.goods),cash(r.ordering),cash(r.holding),cash(r.basic),cash(r.landed)]);
    const detail=results.map(r=>[vendName(r.id),fmt(r.q),...charges.map(c=>cash(r.extra[c])),
      [r.fx===null?t('汇率','Exchange rate'):'',...r.unresolved.map(n=>names[n])].filter(Boolean).join(' · ')||'—']);
    const baseline=results.find(r=>r.id===primary&&r.why.includes('gap'));
    const difference=(a,b)=>a==null||b==null?null:a-b;
    const deltas=baseline ? `<details><summary>${t('相对当前供应商按缺口采购的变化','Changes from covering the shortage with the current supplier')}</summary>${table(
      [t('供应商','Supplier'),t('订量','Order size'),t('年货款差额','Annual purchase difference'),t('平均周期库存增减 / 件','Change in average cycle stock'),t('年下单次数增减','Change in orders/year'),t('年基本总成本差额','Change in annual base total')],
      results.map(r=>[vendName(r.id),fmt(r.q),cash(difference(r.goods,baseline.goods)),fmt((r.q-baseline.q)/2),fmt(difference(r.orders,baseline.orders)),cash(difference(r.basic,baseline.basic))]))}</details>`:'';
    const resultSheet=sheet(t('采购方案年度比较','Annual cost by purchasing option'),
      results.length?table(head,rows)+note(t('全量折扣，年度基准为 D×P + (D/Q)×S + (Q/2)×H。落地总成本在此基础上计入另付费用。','All-units pricing. Annual base cost is D×P + (D/Q)×S + (Q/2)×H. Landed total adds the extra costs.'))+
        deltas+`<details><summary>${t('查看年落地费用与待确认项','Annual landed charges and outstanding inputs')}</summary>${table([t('供应商','Supplier'),t('订量','Order size'),...charges.map(c=>names[c]),labels.unknown],detail)}</details>`:
        note(t('当前没有可比较的数量。可填入正数缺口，或输入年需求、下单和持有成本后启用稳定需求 EOQ。','No order quantity to compare. Enter a positive shortage or supply annual demand, order and holding costs and enable EOQ.')));
    return commonSheet+resultSheet+vendorSheet;
  }

  function evaluation(){
    const rules=scenario.rules||{}, weights=scenario.weights||defaultWeights;
    const options=[['unknown',labels.unknown],['pass',t('满足条件','Meets requirement')],['fail',t('不满足','Does not meet')]];
    const commonSheet=sheet(t('本次采购资格与评分权重','Requirements and scoring weights'),
      form('criteria',fields(checks.map(c=>input(c,names[c],rules[c])).join('')+
        num('quantity',t('各家统一比价数量','Common comparison quantity'),scenario.quantity??1,{min:1,step:1,required:true})+
        metrics.map(m=>num(m,names[m]+t('权重（满分合计 100）',' weight (100 total)'),weights[m],{max:100,required:true})).join('')),t));
    const evidence=scenario.evidence?.[key(active)]||{}, use=checks.filter(c=>rules[c]);
    const vendorSheet=sheet(t('核验供应商资格','Verify supplier eligibility'),`<div class="filter-bar">${vendorPick()}</div>`+
      (use.length?form('qualification',fields(use.map(c=>select(c,names[c]+' · '+rules[c],options,
        evidence[c]?.rule===rules[c]?evidence[c].state:'unknown')).join('')+input('reference',t('核验依据（图纸、证书或记录号）','Evidence (drawing, certificate or reference)'),evidence.reference)),t):
        note(t('先填写并保存至少一个必需条件。','Save at least one requirement to begin qualification.'))));
    const rows=evaluateSuppliers(data,sku,{...scenario,quantity:scenario.quantity??1},report);
    const head=[t('供应商','Supplier'),t('资格状态','Eligibility'),t('报价 / 件','Quoted unit'),t('合格 / 检验','Passed / inspected'),t('准时 / 交付','On time / delivered'),...metrics.map(m=>names[m]+t('得分',' points')),t('总分 / 100','Total / 100')];
    const performance=metricState==='loading'?t('正在读取供应商近 90 天的实测记录…','Loading 90-day supplier observations…'):
      metricState==='error'?t('实测记录读取失败，重新打开本页可重试。','Observations unavailable. Reopen the panel to retry.'):
      report?.source==='example'?t('当前来源为原型示例。请在供应商分析中录入实际检验与交付记录，才能计算绩效分。','This source has prototype samples. Enter actual inspections and deliveries in Supplier analysis for performance scoring.'):
      t('近 90 天实测，截止','Actual observations over 90 days through')+' '+(report?.as_of||'—');
    return commonSheet+vendorSheet+sheet(t('入围评分明细','Qualification and scores'),note(performance)+table(head,rows.map(r=>[
      vendName(r.id),labels[r.eligible],r.feasible===null?t('无报价','No quote'):r.feasible?(r.unit==null?'—':r.currency+' '+fmt(r.unit)):t('数量不符起订或箱规','Quantity infeasible'),
      count(r.observed?.passed,r.observed?.tested),count(r.observed?.on_time,r.observed?.deliveries),
      ...metrics.map(m=>fmt(r.contributions[m])),fmt(r.total)]))+
      note(t('价格得分按入围最低可比单价 ÷ 本家单价 × 权重。质量与交付得分分别用合格率、准时率乘权重。缺失有权重的指标时保留空分。','Price points use lowest eligible comparable price / supplier price × weight. Quality and delivery use observed pass and on-time rates × weights. An unavailable weighted measure leaves the total pending.')));
  }

  function negotiation(){
    const b=scenario.basis, quote=selectedQuote(), breakdown=scenario.breakdowns?.[offerKey(quote)]||{};
    const r=compareBreakdowns(data,sku,scenario), row=r.offers.find(v=>v.id===active);
    const basisForm=form('basis',fields(input('spec',t('统一规格 / 图纸版本','Common specification / drawing revision'),b.spec,'required maxlength="160"')+
      num('quantity',t('统一订购数量','Common order quantity'),b.quantity,{min:1,step:1,required:true})+
      currencyPick('currency',t('所比报价原币','Quoted currency'),b.currency)+
      input('terms',t('交付条件与地点','Delivery terms and place'),b.terms,'required maxlength="160"')+
      `<label class="full">${t('分项名称（每行一项）','Cost elements (one per line)')}<textarea name="names" required maxlength="500">${esc(b.names.join('\n'))}</textarea></label>`),t);
    const currentParts=breakdown.layout===JSON.stringify(b.names)?breakdown.parts||[]:[];
    const breakdownForm=form('breakdown',fields(b.names.map((n,i)=>num('part'+i,n+' · '+quote.currency+t(' / 件',' / unit'),currentParts[i])).join('')+
      check('confirmed',t('已向供应商核实规格、数量、交付条件及整单报价','Verified specification, quantity, delivery terms and full quotation'),row.confirmed)),t);
    const status=r.offers.map(s=>[vendName(s.id),s.unit==null?'—':s.currency+' '+fmt(s.unit),s.confirmed?
      (s.reconciled?t('已核对分项','Breakdown reconciled'):t('整单已确认，分项待补齐或核对','Full quote confirmed, reconcile breakdown')):
      t('待核实可比条件','Confirm comparability')]);
    const showMoney=v=>v==null?'—':b.currency+' '+fmt(v);
    const summary=note(t('最低可选整单单价','Lowest confirmed full-bid unit price')+' · '+showMoney(r.minimum)+'   |   '+
      t('各家最优分项之和（议价参考 / 件）','Sum of best elements (negotiation benchmark / unit)')+' · '+showMoney(r.target));
    const detail=b.names.map((n,i)=>[n,row.reconciled?showMoney(row.parts[i]):'—',showMoney(r.best[i]),
      r.best[i]!==null&&row.reconciled?showMoney(row.parts[i]-r.best[i]):'—',
      r.best[i]===null?'—':r.offers.filter(o=>o.reconciled&&o.parts[i]===r.best[i]).map(o=>vendName(o.id)).join(' / ')]);
    return sheet(t('分项报价的比较条件','Bid comparability'),basisForm)+sheet(t('核对供应商分项','Reconcile supplier cost elements'),
      `<div class="filter-bar">${vendorPick()}</div>`+note(t('当前整单单价','Current full-bid price per unit')+' · '+quote.currency+' '+fmt(row.unit))+
      breakdownForm)+sheet(t('整单报价与分项议价空间','Full bids and component negotiation'),summary+
      table([t('供应商','Supplier'),t('整单单价','Full bid per unit'),t('可比性','Comparability')],status)+
      note(t('至少两家同币种报价的分项加总须各自对上整单单价，才生成分项目标。差额按当前所选供应商计算。','A component target requires two same-currency breakdowns that reconcile to their full bids. Gaps refer to the selected supplier.'))+
      table([t('分项','Cost element'),vendName(active),t('最优分项','Best element'),t('可议差额','Unit gap'),t('最低分项来源','Quoted by')],detail));
  }

  const tabs=[['cost',t('采购总成本','Total cost')],['score',t('资格与评分','Qualification and scoring')],['parts',t('分项议价','Cost breakdown')]];
  function render(){
    const noQuotes=!quotes.length&&tab!=='score';
    host.innerHTML=`<div class="flow"><nav class="filter-bar" aria-label="${t('采购比较工具','Sourcing tools')}">${tabs.map(([id,label])=>
      `<button type="button" class="${tab===id?'primary':'secondary'}" data-sourcing-tab="${id}" aria-pressed="${tab===id}">${label}</button>`).join('')}</nav>${saved?`<small role="status">${t('已保存','Saved')}</small>`:''}${noQuotes?sheet(t('报价待录入','Quotes pending'),note(t('此 SKU 暂无供应商报价。','No supplier has quoted for this SKU.'))):tab==='score'?evaluation():tab==='parts'?negotiation():cost()}</div>`;
    changed=false;
  }
  async function loadPerformance(){
    if(metricState!=='idle')return;
    metricState='loading';
    try{
      const result=await ctx.api('/api/supplier-analysis?'+new URLSearchParams({sku}));
      if(result.sku!==sku || result.source_scope!==data.source_scopes?.supply?.id)throw new Error('Scope changed');
      report=result;metricState='ready';
    }catch{metricState='error';}
    if(mounts.get(host)===token && host.isConnected && tab==='score' && !changed && !saving)render();
  }

  async function persist(next){
    const all={...settings,[key(sku)]:next};
    await ctx.saveSettings(all);
    scenario=next;settings=all;saved=true;
  }
  host.oninput=()=>{changed=true;};
  host.onclick=e=>{
    const item=e.target.closest('[data-sourcing-tab]');
    if(!item||saving)return;
    tab=item.dataset.sourcingTab;saved=false;
    if(tab!=='score'&&!selectedQuote())active=primary;
    if(tab==='score'&&!active)active=allSuppliers[0][0];
    if(tab==='score')void loadPerformance();
    render();
  };
  host.onchange=async e=>{
    const kind=e.target.dataset.sourcingChange;
    if(!kind||saving)return;
    if(kind==='vendor'){active=e.target.value;saved=false;render();}
    if(kind==='base'){
      const old=scenario.base;saving=true;e.target.disabled=true;
      try{await persist({...scenario,base:e.target.value});render();}
      catch(err){e.target.value=old;e.target.disabled=false;host.querySelector('[role=alert]').textContent=err.message;}
      finally{saving=false;}
    }
  };
  host.onsubmit=async e=>{
    const f=e.target.closest('[data-sourcing-form]');
    if(!f)return;e.preventDefault();if(saving)return;
    const field=n=>f.elements.namedItem(n), str=n=>field(n).value.trim(), val=n=>amount(str(n));
    const checked=n=>field(n).checked;
    const id=f.dataset.sourcingForm, next={...scenario}, cc=scenario.base, q=selectedQuote();
    const error=f.querySelector('[role=alert]');
    try{
      if(id==='policy'){
        next.annual=val('annual');next.gapOverride=val('gap');next.primary=str('primary');next.steady=checked('steady');
        next.annualCosts={...scenario.annualCosts,[key(cc)]:{order:val('order'),hold:val('hold')}};
      }
      if(id==='terms'){
        const v={moq:val('moq'),pack:val('pack'),capital:val('capital')};
        const live=publishedTerms(data,q);
        for(const c of charges){
          v[c]={mode:str(c+'Mode'),value:val(c+'Value')};
          if(c==='freight'&&live&&v[c].mode===live.freight&&
            (v[c].mode!=='extra'||v[c].value===amount(live.freight_amount))){delete v[c];continue;}
          if(v[c].mode==='extra'&&v[c].value===null)throw new Error(names[c]+' · '+t('请填写另计数值或明确填 0。','Enter the additional amount or zero.'));
        }
        if(live&&v.moq===(live.moq??1))delete v.moq;
        if(live&&v.pack===(live.pack_size??1))delete v.pack;
        if(v.transit.mode==='extra'&&v.transit.value>0&&v.capital===null)throw new Error(t('请填写在途货值年资金率。','Enter the annual in-transit capital rate.'));
        next.terms={...scenario.terms,[offerKey(q)]:v};
        if(q.currency!==cc)next.fx={...scenario.fx,[key(JSON.stringify([q.currency,cc]))]:val('fx')};
      }
      if(id==='criteria'){
        next.rules=Object.fromEntries(checks.map(c=>[c,str(c)]));next.quantity=val('quantity');
        next.weights=Object.fromEntries(metrics.map(m=>[m,val(m)]));
        if(Math.abs(Object.values(next.weights).reduce((a,b)=>a+b,0)-100)>1e-7)throw new Error(t('三项权重之和须等于 100。','The three weights must sum to 100.'));
      }
      if(id==='qualification'){
        const v={reference:str('reference')};
        for(const c of checks.filter(c=>scenario.rules?.[c]))v[c]={rule:scenario.rules[c],state:str(c)};
        next.evidence={...scenario.evidence,[key(active)]:v};
      }
      if(id==='basis'){
        const names=str('names').split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
        if(!names.length||new Set(names).size!==names.length||names.length>24)throw new Error(t('请填写 1–24 个不同的分项。','Enter 1–24 distinct cost elements.'));
        next.basis={spec:str('spec'),terms:str('terms'),currency:str('currency'),quantity:val('quantity'),names};
      }
      if(id==='breakdown'){
        const b=scenario.basis, u=tierUnitPrice(data,q,b.quantity), terms=termsFor(scenario,q,data);
        if(checked('confirmed')&&(!b.spec||!b.terms||b.currency!==q.currency||!u||b.quantity<(terms.moq||1)||b.quantity%(terms.pack||1)))throw new Error(
          t('请先核实比较条件。币种、起订量、箱规和阶梯报价须适用于该供应商。','Verify comparison terms first. Currency, minimum, pack and quoted tier must match this offer.'));
        next.breakdowns={...scenario.breakdowns,[offerKey(q)]:{stamp:checked('confirmed')?comparisonStamp(q,b,u,publishedTerms(data,q)?.revision):null,
          layout:JSON.stringify(b.names),parts:b.names.map((_,i)=>val('part'+i))}};
      }
      saving=true;
      const controls=[...host.querySelectorAll('input,select,textarea,button')];controls.forEach(el=>el.disabled=true);
      try{await persist(next);}
      finally{controls.forEach(el=>el.disabled=false);}
      if(id==='policy'){override=next.gapOverride;primary=next.primary;active=primary;}
      if(mounts.get(host)===token)render();
    }catch(err){error.textContent=err.message;}
    finally{saving=false;}
  };
  if(tab==='score')void loadPerformance();
  render();
}
