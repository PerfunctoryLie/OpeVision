import {benchmarkUnitPrice} from './price-analysis.js';

const DAY = 86400000;
const WEEK = 7 * DAY;
const scenarioCache = new Map();
// Prototype series, kept separate from every order, database and external API snapshot.
const EXAMPLE_UNITS = [62,70,66,78,82,75,89,86,94,101,98,106];
const EXAMPLE_START = Date.UTC(2026,7,10);
const modelNames = {
  mean:['3 周移动平均','3-week moving average'],
  smooth:['指数平滑 α = 0.45','Exponential smoothing α = 0.45'],
  season:['4 周季节基准','4-week seasonal baseline'],
};
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const date = stamp => new Date(stamp).toISOString().slice(0,10);
const total = values => values.reduce((a,b)=>a+b,0);
const monday = instant => {
  const localDay = Math.floor((instant + 8 * 3600000) / DAY) * DAY;
  return localDay - ((new Date(localDay).getUTCDay() + 6) % 7) * DAY;
};

export function weeklySales(orders, sku, now = Date.now()) {
  const current = monday(now), totals = new Map();
  let first = Infinity;
  for (const order of orders) {
    if (order.sku !== sku) continue;
    const stamp = Date.parse(order.created_at);
    if (!Number.isFinite(stamp) || stamp > now) continue;
    const start = monday(stamp);
    first = Math.min(first,start);
    totals.set(start,(totals.get(start) || 0) + Number(order.qty));
  }
  const weeks = [];
  for (let start=Math.max(current-12*WEEK,first); start < current; start+=WEEK) {
    weeks.push({start,qty:totals.get(start)||0});
  }
  return {weeks, current, currentQty:totals.get(current)||0, hasCurrent:totals.has(current)};
}

function predict(history, model) {
  if (!history.length) return null;
  if (model === 'season') return history.at(-4) ?? null;
  if (model === 'smooth') return history.slice(1).reduce((level,v)=>level+.45*(v-level),history[0]);
  const recent = history.slice(-3);
  return total(recent)/recent.length;
}

export function forecastWeekly(actual, model) {
  // All models share the same four-week warm-up for comparable backtest errors.
  const fitted = actual.map((_,i) => i<4 ? null : predict(actual.slice(0,i),model));
  let count=0, nonzero=0, absolute=0, volume=0, fractional=0;
  fitted.forEach((guess,i) => {
    if (guess === null) return;
    const value=actual[i], error=Math.abs(value-guess);
    count++; absolute+=error; volume+=value;
    if (value > 0) {nonzero++; fractional+=error/value;}
  });
  const future=[], series=[...actual];
  for (let i=0; i<4; i++) {
    const guess=predict(series,model);
    if (guess===null) break;
    future.push(guess);
    series.push(guess);
  }
  return {fitted,future,count,nonzero,mae:count?absolute/count:null,wape:volume?absolute/volume:null,mape:nonzero?fractional/nonzero:null};
}

export function restockPlan(future, {onHand,reserved,inbound,lead,safety,moq,pack}, startDay=0) {
  const position=onHand-reserved+inbound;
  if (future.length!==4) return {position,demand:null,gap:null,quantity:null};
  const endDay=startDay+lead+7;
  // Each week contributes only its overlap with the purchasing horizon.
  const weightedUnits=future.reduce((sum,qty,i)=>{
    const days=Math.max(0,Math.min(endDay,(i+1)*7)-Math.max(startDay,i*7));
    return sum+qty*days;
  },0);
  const extraDays=Math.max(0,endDay-28);
  const demand=Math.max(0,Math.ceil((4*weightedUnits+extraDays*total(future))/28-1e-9));
  const gap=Math.max(0,demand+safety-position);
  return {position,demand,gap,quantity:gap?Math.ceil(Math.max(gap,moq)/pack)*pack:0};
}

function preferences(options) {
  const {sku,localSales,data}=options;
  // Reset planning assumptions when a data source has been switched.
  const key=JSON.stringify([sku,options.sourceKey ?? (localSales && !data.connection_read_only ? 'local' : 'external')]);
  if (!scenarioCache.has(key)) {
    scenarioCache.set(key,{source:'orders',model:'mean',vendor:'',assumptions:new Map(),safety:0,inbound:0,draft:null,details:false});
  }
  return scenarioCache.get(key);
}

export function getPlanningInventory(options) {
  const {data,sku}=options;
  return {inbound:preferences(options).inbound,
    onHand:total(data.balances.filter(r=>r.sku===sku).map(r=>Number(r.qty))),
    reserved:total(data.orders.filter(r=>r.sku===sku).map(r=>Math.max(0,r.qty-r.shipped_qty)))};
}

function compute(options) {
  const {data,sku,lang}=options, pref=preferences(options), en=lang==='en';
  const t=(zh,english)=>en?english:zh;
  const fmt=(value,digits=2)=>value===null?'—':new Intl.NumberFormat(en?'en-HK':'zh-HK',{maximumFractionDigits:digits}).format(value);
  const pct=value=>value===null?'—':fmt(value*100,1)+'%';
  const product=data.products.find(r=>r.sku===sku);
  const unit=product?.unit==='件' && en?'units':product?.unit||t('件','units');
  const exampleAllowed=options.localSales===true && !data.connection_read_only && sku==='SKU-001';
  const example=exampleAllowed && pref.source==='example';
  const now=Date.now(), live=weeklySales(data.orders,sku,now);
  const weeks=example?EXAMPLE_UNITS.map((qty,i)=>({start:EXAMPLE_START+i*WEEK,qty})):live.weeks;
  const f=forecastWeekly(weeks.map(w=>w.qty),pref.model);
  const futureStart=example?EXAMPLE_START+EXAMPLE_UNITS.length*WEEK:live.current;
  const quotes=data.quotes.filter(q=>q.sku===sku);
  const quote=quotes.find(q=>q.supplier_id===pref.vendor)||quotes[0];
  const vendor=quote?.supplier_id || '';
  const vendorName=data.locations.find(r=>r.id===vendor)?.name || vendor || t('暂无报价','No quote');
  const metrics=options.supplierAnalysis;
  const observed=metrics && ['manual','external'].includes(metrics.source)
    ? metrics.suppliers?.find(r=>r.id===vendor)?.mean_lead_days : null;
  const hasLead=Number.isFinite(observed) && observed >= 0;
  const saved=pref.assumptions.get(vendor)||{};
  const terms=data.quote_version_terms?.find(r=>r.sku===sku&&r.supplier_id===vendor);
  const params={lead:saved.lead ?? (hasLead?Math.ceil(observed):7),moq:saved.moq??terms?.moq??1,pack:saved.pack??terms?.pack_size??1,
    safety:pref.safety,...getPlanningInventory(options)};
  const startDay=example?0:Math.floor((now+8*3600000)/DAY)-live.current/DAY;
  const plan=restockPlan(f.future,params,startDay);
  const price=quote && plan.quantity>0 ? benchmarkUnitPrice(data,quote,plan.quantity):null;
  const cost=!quote || plan.quantity===null ? '—' : plan.quantity===0 ? quote.currency+' 0.00' :
    price===null?'—':quote.currency+' '+(price*plan.quantity).toLocaleString(en?'en-HK':'zh-HK',{minimumFractionDigits:2,maximumFractionDigits:2});
  const source=example?t('原型示例销量','Prototype example sales'):t('销售单（当前更正数量）','Sales orders at current corrected quantities');
  const model=modelNames[pref.model][en?1:0];
  const missing=(data.removed_sources||[]).filter(k=>['inventory','supply','sales'].includes(k))
    .map(k=>({sales:t('销售库','Sales'),inventory:t('库存库','Inventory'),supply:t('供应商库','Supply')})[k]);
  const missingNote=missing.length?t('请先恢复'+missing.join('、')+'，再计算完整补货建议。','Restore '+missing.join(', ')+' to calculate a complete replenishment plan.'):
    data.unmapped_skus?.includes(sku)?t('此 SKU 尚待关联商品目录。可查看销售预测，关联后可计算采购建议。','This SKU needs a catalog match. Sales forecasts are available. Match the SKU to calculate a purchase recommendation.'):'';
  const summary=missingNote || (plan.quantity===null
    ? t('周历史不足，当前方法尚不能给出四周预测和建议采购量。','The selected model has too little weekly history for a four-week forecast or purchase quantity.')
    : t('预测四周合计 '+fmt(total(f.future))+' '+unit+'。按交期 '+params.lead+' 天加 7 天复查期，预计需求 '+fmt(plan.demand)+' '+unit+'；加安全库存 '+params.safety+'，扣除库存位置 '+plan.position+'（现有 '+params.onHand+' − 待出库 '+params.reserved+' + 预计在途 '+params.inbound+'），缺口 '+fmt(plan.gap)+'。按起订 '+params.moq+'、整箱 '+params.pack+' 取整，建议采购 '+fmt(plan.quantity)+' '+unit+'。'+vendorName+'，预计金额 '+cost+'。',
        'Four-week forecast: '+fmt(total(f.future))+' '+unit+'. Demand over '+params.lead+' lead days plus a 7-day review is '+fmt(plan.demand)+'. Safety stock '+params.safety+' less stock position '+plan.position+' ('+params.onHand+' on hand − '+params.reserved+' awaiting dispatch + '+params.inbound+' expected inbound) gives a gap of '+fmt(plan.gap)+'. MOQ '+params.moq+' and pack '+params.pack+' give '+fmt(plan.quantity)+' '+unit+' to order. '+vendorName+', estimated cost '+cost+'.'));
  const explanation=[product?.name?product.name+' · '+sku:sku,source+' · '+model,summary].join('\n');
  return {pref,t,fmt,pct,unit,live,weeks,f,futureStart,quotes,quote,vendor,vendorName,params,plan,price,cost,model,source,hasLead,
    example,exampleAllowed,explanation,missingNote};
}

export function getSalesPlanningExplanation(options) {
  return compute(options).explanation;
}

function chart(labels, lines, ceiling, title, split) {
  const w=620,h=167,l=48,r=14,top=18,bottom=h-28, span=w-l-r;
  const x=i=>l+span*i/Math.max(1,labels.length-1), y=v=>bottom-(bottom-top)*v/ceiling;
  const ticks=[0,Math.ceil(ceiling/2),ceiling].map(n=>
    '<line x1="'+l+'" x2="'+(w-r)+'" y1="'+y(n)+'" y2="'+y(n)+'" stroke="var(--line)"/><text x="'+(l-5)+'" y="'+(y(n)+4)+'" text-anchor="end">'+n+'</text>').join('');
  const selected=[...new Set([0, Math.round((labels.length-1)/2), labels.length-1])];
  const dates=selected.map(i=>'<text x="'+x(i)+'" y="'+(h-6)+'" text-anchor="'+(i===0?'start':i===labels.length-1?'end':'middle')+'">'+date(labels[i]).slice(5)+'</text>').join('');
  const shade=split!==null?'<rect x="'+x(split-.5)+'" y="'+top+'" width="'+(w-r-x(split-.5))+'" height="'+(bottom-top)+'" fill="var(--viz-wash)"/>':'';
  const traces=lines.map(({values,name},j)=>{
    const color=j?'var(--action)':'var(--viz-series)', points=[], dots=[];
    values.forEach((v,i)=>{if(v!==null){
      points.push(x(i)+','+y(v));
      dots.push('<circle cx="'+x(i)+'" cy="'+y(v)+'" r="3" stroke="'+color+'" fill="'+(j?'#fff':color)+'"><title>'+escape(name+' · '+date(labels[i])+' · '+v)+'</title></circle>');
    }});
    return '<polyline points="'+points.join(' ')+'" fill="none" stroke="'+color+'" stroke-width="2.3" '+(j?'stroke-dasharray="5 4"':'')+'/>'+dots.join('');
  }).join('');
  return '<svg viewBox="0 0 '+w+' '+h+'" class="number-chart" role="img" aria-label="'+escape(title)+'">'+shade+ticks+dates+traces+'</svg>';
}

const sheet=(title,body)=>'<section class="sheet"><div class="sheet-heading"><h2>'+escape(title)+'</h2></div>'+body+'</section>';
const metric=(name,value)=>'<div class="measure"><span>'+escape(name)+'</span><strong>'+escape(value)+'</strong></div>';
const table=(heads,rows)=>'<div class="sd-tablewrap"><table class="sd-table"><thead><tr>'+heads.map(h=>'<th>'+escape(h)+'</th>').join('')+'</tr></thead><tbody>'+
  rows.map(row=>'<tr>'+row.map(cell=>'<td>'+escape(cell)+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
const option=(value,name,selected)=>'<option value="'+escape(value)+'" '+(selected===value?'selected':'')+'>'+escape(name)+'</option>';
const button=(id,text,disabled=false)=>'<button type="button" class="secondary" data-plan-action="'+id+'" '+(disabled?'disabled':'')+'>'+escape(text)+'</button>';

export function mountSalesPlanning(root, options) {
  if (!root || !options.data) return;
  const {data,sku,lang}=options, pref=preferences(options);
  function render() {
    const {t,fmt,pct,unit,live,weeks,f,futureStart,quotes,quote,vendor,vendorName,params,plan,price,cost,hasLead,example,exampleAllowed,explanation,missingNote}=compute(options);
    const pick=(id,label,optionsHTML)=>'<label>'+label+'<select data-plan-field="'+id+'">'+optionsHTML+'</select></label>';
    const edit=(id,label,min)=>'<label>'+label+'<input data-plan-field="'+id+'" type="number" min="'+min+'" max="1000000" step="1" required value="'+params[id]+'"></label>';
    const source=exampleAllowed?pick('source',t('历史来源','History source'),option('orders',t('当前销售单','Current sales orders'),example?'':'orders')+
      option('example',t('查看原型 12 周示例','View 12-week prototype example'),example?'example':'')):'';
    const model=pick('model',t('预测方法','Forecast method'),Object.entries(modelNames).map(([k,label])=>option(k,label[lang==='en'?1:0],pref.model)).join(''));
    const controls='<div class="filter-bar">'+source+model+'</div>';
    const chartLabel=t('实际销量','Actual sales'), forecastLabel=t('历史及未来预测','Backtest and forecast');
    const dates=weeks.map(w=>w.start), actual=weeks.map(w=>w.qty);
    const futureDates=f.future.map((_,i)=>futureStart+i*WEEK);
    const ceiling=Math.max(2,...actual,...f.future,...f.fitted.map(v=>v??0));
    const current=example?t('原型示例周销量，独立于销售库。库存及报价来自当前本机工作区。','Prototype example sales. Stock and quotes come from the current local workspace.')
      :t('按香港时间周一归集销售单，最多取近 12 个已结束周。未结周累计 ','Hong Kong weeks start Monday. Up to 12 completed weeks are used. Current week to date: ')+fmt(live.currentQty)+' '+escape(unit)+'。';
    const noHistory=t('暂无已结束的销售周。积累完整周记录后可计算预测。','No completed sales weeks yet. The forecast becomes available after a full week of records.');
    const history=sheet(t('历史实际销量','Historical weekly sales'),controls+'<p class="subline">'+current+'</p>'+
      (weeks.length?chart(dates,[{values:actual,name:chartLabel}],ceiling,chartLabel,null):'<p>'+noHistory+'</p>')+
      (weeks.length?'<details data-plan-history '+(pref.details?'open':'')+'><summary>'+t('查看每周实际数与回测值','Inspect weekly actuals and backtests')+'</summary>'+
        table([t('周起始日','Week starting'),chartLabel,t('回测预测','Backtest')],weeks.map((w,i)=>[date(w.start),fmt(w.qty),fmt(f.fitted[i])]).reverse())+'</details>':'')+
      (options.onOrders?button('orders',t('查看销售单','View sales orders')):''));
    const futurePanel=sheet(t('回测与未来 4 周预测','Backtest and four-week forecast'),
      '<div class="measures">'+metric(t('最近完整周','Latest full week'),fmt(actual.at(-1)??null))+
      metric(t('预测 4 周合计','Four-week forecast'),fmt(f.future.length?total(f.future):null))+metric(t('回测 MAPE','Backtest MAPE'),pct(f.mape))+'</div>'+
      (f.future.length?'<div class="chart-key"><span><i class="key-line"></i>'+chartLabel+'</span><span><i class="key-line secondary-line"></i>'+forecastLabel+'</span></div>'+
        chart([...dates,...futureDates],[{values:actual,name:chartLabel},{values:[...f.fitted,...f.future],name:forecastLabel}],ceiling,forecastLabel,weeks.length)+
        table(futureDates.map(d=>date(d)),[f.future.map(v=>fmt(v)+' '+unit)]):'<p class="subline">'+
        (pref.model==='season'?t('4 周季节基准至少需要 4 个已结束周。','The seasonal baseline requires four completed weeks.'):noHistory)+'</p>')+
      '<p class="subline">'+t('从第 5 周起逐周回测。','Rolling backtests start at week five.')+' MAE '+fmt(f.mae,1)+' · WAPE '+pct(f.wape)+' · '+
      t('回测周数','Backtest weeks')+' '+f.count+' · '+t('MAPE 非零周数','MAPE nonzero weeks')+' '+f.nonzero+'</p>');
    const vendors=quotes.map(q=>option(q.supplier_id,data.locations.find(r=>r.id===q.supplier_id)?.name||q.supplier_id,vendor)).join('');
    const assumptionFields='<div class="filter-bar">'+(vendors?pick('vendor',t('报价供应商','Quoted supplier'),vendors):'')+
      edit('lead',t('采购交期 / 天','Lead time / days'),0)+edit('safety',t('安全库存','Safety stock'),0)+edit('inbound',t('预计在途','Expected inbound'),0)+
      edit('moq',t('起订量','MOQ'),1)+edit('pack',t('整箱量','Pack size'),1)+'</div>';
    const basis='<p class="subline">'+t('复查期为 7 天。按各预测周覆盖的天数折算需求，超过预测期的天数按四周日均量估算。待出库为订购量减已发量，预计在途按期到货。','The review period is seven days. Each covered day uses its week’s forecast rate. Later days use the four-week daily average. Unshipped orders are reserved and inbound is assumed on time.')+
      (hasLead?t(' 初始交期取实测平均值向上取整。',' Initial lead time rounds up the observed average.'):t(' 交期默认为 7 天。',' Default lead time is seven days.'))+'</p>';
    const planRows=[
      [t('交期及复查期需求','Lead + review demand'),fmt(plan.demand)],
      [t('现有 − 待出库 + 预计在途','On hand − awaiting dispatch + inbound'),fmt(params.onHand)+' − '+fmt(params.reserved)+' + '+fmt(params.inbound)+' = '+fmt(plan.position)],
      [t('净缺口','Net shortfall'),fmt(plan.gap)],[t('建议采购量','Suggested order'),fmt(plan.quantity)+' '+unit],
      [t('适用单价','Applicable unit price'),price===null?'—':quote.currency+' '+fmt(price,2)],
      [t('预计采购金额','Estimated order value'),cost]];
    const canDraft=!!quote && plan.quantity>0 && price!==null && !missingNote;
    const draftKey=JSON.stringify([sku,vendor,example,f.future,params,plan.quantity,price,quote?.currency]);
    if(pref.draft!==draftKey)pref.draft=null;
    const draft=pref.draft?'<section class="notice" data-plan-draft><div><strong>'+(example?t('原型示例采购草案','Prototype example purchase draft'):t('采购草案','Purchase draft'))+'</strong><div>'+
      escape([sku,vendorName,fmt(plan.quantity)+' '+unit,cost].join(' · '))+'</div><small>'+t('待审核；尚未下单。','Awaiting review. No order has been placed.')+'</small></div></section>':'';
    const planPanel=sheet(t('补货建议','Replenishment plan'),missingNote?'<p>'+escape(missingNote)+'</p>':assumptionFields+basis+(quote&&plan.quantity>0&&price===null?'<p class="notice">'+t('此数量不符合现行报价条款，请调整起订量或整箱量。','Adjust the MOQ or pack size to meet the current quote terms.')+'</p>':'')+table([t('计算项','Calculation'),t('结果','Result')],planRows)+
      '<div class="filter-bar">'+button('draft',t('生成采购草案','Prepare purchase draft'),!canDraft)+
      (options.onAsk?button('explain',t('解读补货依据','Explain replenishment')):'')+'</div><p role="status" data-plan-status></p>'+draft);
    root.innerHTML='<div class="flow">'+history+futurePanel+planPanel+'</div>';
    root.onchange=event=>{
      const el=event.target, field=el.dataset.planField;
      if (!field)return;
      if (el.type==='number') {
        if (!el.reportValidity())return;
        if (['safety','inbound'].includes(field))pref[field]=el.valueAsNumber;
        else pref.assumptions.set(vendor,{...pref.assumptions.get(vendor),[field]:el.valueAsNumber});
      } else pref[field]=el.value;
      pref.draft=null;
      render();
      root.querySelector('[data-plan-field="'+field+'"]')?.focus({preventScroll:true});
    };
    const historyDetails=root.querySelector('[data-plan-history]');
    if (historyDetails) historyDetails.ontoggle=()=>{pref.details=historyDetails.open;};
    root.onclick=async event=>{
      const action=event.target.closest('[data-plan-action]')?.dataset.planAction;
      if(action==='orders') options.onOrders?.();
      if(action==='explain') options.onAsk?.(t('解读当前产品的补货依据','Explain this product’s replenishment plan'),explanation,'planning');
      if(action==='draft' && canDraft) {
        const trigger=event.target.closest('[data-plan-action]');trigger.disabled=true;
        try{
          const latest=await options.api('/api/state');
          if(!trigger.isConnected)return;
          if(!data.assistant_revision || latest.assistant_revision!==data.assistant_revision){
            throw Error(t('数据已变化，请刷新页面，核对建议后重新生成。','Data changed. Refresh the page and review the recommendation before preparing the draft.'));
          }
          pref.draft=draftKey;render();root.querySelector('[data-plan-action="draft"]')?.focus({preventScroll:true});
        }catch(error){
          const status=root.querySelector('[data-plan-status]');if(status)status.textContent=error.message;
        }finally{trigger.disabled=false;}
      }
    };
  }
  render();
  // Observation updates arrive separately from the business snapshot.
  let lastMetrics=JSON.stringify(options.supplierAnalysis??null);
  return metrics=>{
    const next=JSON.stringify(metrics);
    if(next===lastMetrics)return;
    const active=document.activeElement;
    if(root.contains(active)&&active.matches('input[data-plan-field]')&&active.value!==active.defaultValue)return;
    lastMetrics=next;
    options={...options,supplierAnalysis:metrics};
    render();
  };
}
