import {calendarDay, defaultPolicy, isoDay, marginalStock, pairKey, projectPair, replayPair, segmentSkus} from './decision-planning-model.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const sheet = (title, body) => '<section class="sheet"><div class="sheet-heading"><h2>'+escape(title)+'</h2></div>'+body+'</section>';
const note = message => '<p class="subline">'+escape(message)+'</p>';
const cell = value => escape(value ?? '—');
const table = (heads, rows) => '<div class="sd-tablewrap" tabindex="0"><table class="sd-table"><thead><tr>'+heads.map(x=>'<th scope="col">'+cell(x)+'</th>').join('')+'</tr></thead><tbody>'+
  rows.map(r=>'<tr>'+r.map(x=>'<td>'+x+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
const option = (value, label, selected) => '<option value="'+escape(value)+'" '+(String(selected)===String(value)?'selected':'')+'>'+escape(label)+'</option>';
const select = (name, label, options) => '<label>'+escape(label)+'<select name="'+name+'">'+options+'</select></label>';
const input = (name, label, value, attributes) => '<label>'+escape(label)+'<input name="'+name+'" value="'+escape(value)+'" '+attributes+'></label>';
const button = (action, label, value='') => '<button type="button" class="secondary" data-plan="'+action+'" value="'+escape(value)+'">'+escape(label)+'</button>';
const submit = label => '<button type="submit" class="primary">'+escape(label)+'</button>';
const form = (name, content) => '<form class="form-fields" data-plan-form="'+name+'"><div class="filter-bar">'+content+'</div></form>';
const asDate = day => day == null ? '—' : isoDay(day);
const numeric = (maximum, minimum=0, step='1') => 'type="number" required min="'+minimum+'" max="'+maximum+'" step="'+step+'"';

function grouped(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = pairKey(row.sku, row.warehouse_id);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

export function mountPlanning(host, ctx) {
  const {data, records, t} = ctx;
  let settings = ctx.settings || {}, tab='list', filter='week', busy=false, message='';
  let selected, supplier, lastReplay=null, cutoff='', replayGeneration=0; let logRows=null, logSku='', logError='', logBusy=false;
  const now = Date.now(), today = calendarDay(now);
  const fmt = value => value == null ? '—' : Number(value).toLocaleString(ctx.lang==='en'?'en-HK':'zh-HK',{maximumFractionDigits:2});
  const loc = id => data.locations.find(row=>row.id===id)?.name || id;
  const purchase = records?.purchase_lines || [];
  const orders = records?.available && records.order_margins?.every(row=>row.warehouse_id && row.created_at)
    ? records.order_margins : data.orders;
  const lots = records?.available && Array.isArray(records.lot_values) ? records.lot_values : data.lots;
  const ordersByPair = grouped(orders), linesByPair = grouped(purchase);
  const pairs = new Map();
  for (const row of [...data.balances,...orders,...lots,...purchase]) {
    const key=pairKey(row.sku,row.warehouse_id);
    if (!pairs.has(key)) pairs.set(key,{key,sku:row.sku,warehouse:row.warehouse_id});
  }
  if(records?.available && Array.isArray(records.lot_values)){
    for(const pair of pairs.values())pair.onHand=0;
    for(const lot of lots)pairs.get(pairKey(lot.sku,lot.warehouse_id)).onHand+=Number(lot.remaining_qty);
  }else{
    for (const row of data.balances) pairs.get(pairKey(row.sku,row.warehouse_id)).onHand=Number(row.qty);
  }
  const getPolicy = key => ({...defaultPolicy,...settings.policies?.[key]});
  const missing = pair => !records?.available || pair.onHand == null || data.unmapped_skus?.includes(pair.sku) ||
    (data.removed_sources || []).some(x=>['inventory','sales','supply'].includes(x));
  const projection = (pair, disruption=null) => projectPair({sku:pair.sku,warehouse:pair.warehouse,onHand:pair.onHand??0,
    orders:ordersByPair.get(pair.key)||[],lines:linesByPair.get(pair.key)||[],now,policy:getPolicy(pair.key),dueDates:settings.dueDates||{},
    disruption,horizonWeeks:disruption?Math.max(12,disruption.pause+2):12});
  const choices = [...pairs.values()];
  selected = choices.find(p=>p.sku===(ctx.selection?.sku||ctx.sku) && (!ctx.selection?.warehouse||p.warehouse===ctx.selection.warehouse))?.key || choices[0]?.key;
  const suppliers = [...new Set([...data.locations.filter(r=>r.kind==='supplier').map(r=>r.id),...purchase.map(r=>r.supplier_id)])];
  supplier = suppliers[0] || '';
  const shortageDate = r => r.firstShort?asDate(r.firstShort.day - ((r.firstShort.day+3)%7)):'—';
  const missingMsg=t('销售、库存或采购行的来源不完整，无法给出可靠的采购数量。','Sales, stock or purchase-line data is incomplete. A reliable purchase quantity is unavailable.');
  function selector() {
    return '<div class="filter-bar">'+select('pair',t('商品与仓库','Product and warehouse'),choices.map(p=>option(p.key,p.sku+' · '+loc(p.warehouse),selected)).join(''))+'</div>';
  }
  function detail(r) {
    return table([t('周一','Week starting'),t('期初','Opening'),t('预计到货','Due in'),t('待交订单','Booked'),t('剩余预测','Residual forecast'),t('期末','Closing'),t('周内最低','In-week low')],
      r.weeks.map(w=>[asDate(w.week),fmt(w.opening),fmt(w.receipts),fmt(w.booked),fmt(w.residual),fmt(w.closing),fmt(w.minimum)].map(cell)));
  }
  function actionList() {
    const all=choices.filter(p=>!missing(p)).map(p=>({p,r:projection(p)}))
      .sort((a,b)=>(a.r.deadline??Infinity)-(b.r.deadline??Infinity) || a.p.key.localeCompare(b.p.key));
    const visible=all.filter(({r})=>filter==='all'||r.dueThisWeek);
    const filters='<div class="filter-bar">'+select('filter',t('采购清单范围','Purchasing list'),[
      option('week',t('本周须行动（含已逾期）','Due this week, including overdue'),filter),
      option('all',t('所有商品及仓库','All products and warehouses'),filter)].join(''))+'</div>';
    const head=[t('SKU / 仓库','SKU / warehouse'),t('首次缺货周','First stockout week'),t('首次缺货量','First shortfall'),
      t('下笔到货','Next arrival'),t('最晚下单日','Order by'),t('采购缺口','Net requirement'),t('建议采购','Suggested qty'),t('操作','Action')];
    const list=visible.map(({p,r})=>[cell(p.sku+' · '+loc(p.warehouse)),cell(shortageDate(r)),cell(fmt(r.firstShort?.gap??0)),
      cell(asDate(r.next)),cell(asDate(r.deadline)),cell(fmt(r.gap)),cell(fmt(r.quantity)),
      button('detail',t('逐周查看','Weekly detail'),p.key)+(r.quantity>0&&ctx.openDecision?button('cost',t('比较采购成本','Compare cost'),p.key):'')]);
    const unavailable=choices.filter(missing).length;
    const defaultNote=visible.some(({p})=>!settings.policies?.[p.key])
      ?note(t('尚未设置的商品及仓库按交期 7 天、每 7 天复查、起订及箱规各 1 件试算。可在逐周明细中修改。','Unconfigured product/warehouse pairs use a 7-day lead, 7-day review, MOQ 1 and pack 1. Edit the assumptions in weekly detail.')):'';
    let body=sheet(t('本周采购清单','This week’s purchasing list'),filters+(visible.length?table(head,list):note(t('当前范围没有需要列出的采购项。','No purchasing actions in this view.')))+defaultNote+
      (unavailable?note(fmt(unavailable)+' · '+missingMsg):''));
    const pair=pairs.get(selected);
    if (!pair) return body;
    const r=projection(pair), p=r.policy;
    const waiting=(ordersByPair.get(pair.key)||[]).filter(o=>Number(o.qty)>Number(o.shipped_qty??(o.status==='shipped'?o.qty:0)));
    const ordersForm=waiting.length?form('dates',waiting.map((o,i)=>input('due'+i,o.id+' · '+t('预计交付日','Expected delivery'),settings.dueDates?.[o.id]||'','type="date" data-due="'+escape(o.id)+'"')).join('')+submit(t('保存交期','Save due dates'))):note(t('该仓当前没有待交订单。','No open orders for this warehouse.'));
    const params=form('policy',
      input('lead',t('采购交期（天）','Lead time (days)'),p.lead,numeric(365))+
      input('review',t('复查周期（天）','Review interval (days)'),p.review,numeric(90,1))+
      input('moq',t('起订量','MOQ'),p.moq,numeric(10000000,1))+
      input('pack',t('每箱件数','Pack size'),p.pack,numeric(10000000,1))+
      select('mode',t('安全库存方式','Safety stock method'),option('automatic',t('服务水平估算','Service-level estimate'),p.mode)+option('manual',t('人工设置','Manual'),p.mode))+
      select('z',t('周期服务水平','Cycle service level'),[[1.28,'90%'],[1.65,'95%'],[1.96,'97.5%'],[2.33,'99%']].map(v=>option(v[0],v[1],p.z)).join(''))+
      input('safety',t('人工安全库存（含稀疏回退）','Manual safety stock / sparse fallback'),p.safety,numeric(10000000))+submit(t('保存采购参数','Save policy')));
    const rule=r.auto?t('按周需求样本标准差 × √[(交期＋复查天数)/7] × z 向上取整，假设各周需求独立。','Sample weekly deviation × √[(lead + review days)/7] × z, rounded up, assuming independent weeks.')
      :t('采用人工安全库存。','Using manual safety stock.');
    const basis=r.stats.usable?t('预测采用三周移动平均，四周后沿用第四周预测。','Three-week moving average, then the fourth forecast repeats beyond week four.')
      :t('样本稀疏，仅计已接订单。至少需四个完整周，且至少半数周有销售才启用预测。','Sparse history. Only booked demand is counted. Forecasts need four completed weeks and sales in at least half.');
    body+=sheet(t('逐周库存与采购参数','Weekly stock and purchasing policy'),selector()+
      (records?.available && ctx.openDecision?button('inbound',t('维护在途采购行','Manage incoming purchase lines'),pair.key):'')+
      (missing(pair)?note(missingMsg):
      note(t('安全库存 ','Safety stock ')+fmt(r.safety)+' · '+rule+' '+t('历史周数 ','History weeks ')+r.history.length+' · '+basis)+
      (r.overdue?note(t('在途逾期 ','Overdue in transit ')+fmt(r.overdue)+t(' 件已按今天到货计入，请确认实际到货。',' units counted as arriving today, awaiting confirmation.')):'')+
      (r.undated?note(t('缺少日期的未收量 ','Undated open receipts ')+fmt(r.undated)+t(' 件不计可用到货，待确认。',' units excluded, awaiting confirmation.')):'')+
      detail(r)+note(t('同日先收货，再满足订单。未填交期的待发单按今天处理，同周已接需求冲减预测。当日结存低于安全库存即触发；取交期和复查期内最大缺口，按起订量、整箱取整。','Same-day receipts precede orders. Undated open orders are due today. Bookings consume the weekly forecast. Stock below safety triggers an action; cover the deepest gap through the lead and review period, rounded to MOQ and whole packs.')))+
      '<details><summary>'+t('采购假设与服务水平','Purchasing assumptions and service level')+'</summary>'+params+'</details>'+
      '<details><summary>'+t('待交订单日期','Open order dates')+'</summary>'+ordersForm+'</details>');
    return body;
  }
  function disruptionPanel() {
    if (!records?.available || !suppliers.length) return sheet(t('供应商中断','Supplier disruption'),note(missingMsg));
    const s={pause:6,action:'delay',qualification:null,delivery:null,...settings.disruptions?.[supplier]};
    const parameters=form('disruption',select('vendor',t('中断供应商','Disrupted supplier'),suppliers.map(id=>option(id,loc(id),supplier)).join(''))+
      input('pause',t('停供周数','Pause (weeks)'),s.pause,numeric(52,1))+
      select('action',t('受影响到货','Affected receipts'),option('delay',t('延期一个停供周期','Delay by pause duration'),s.action)+option('remove',t('取消受影响到货','Cancel affected arrivals'),s.action))+
      input('qualification',t('换源认证周数','Alternative qualification (weeks)'),s.qualification??'','type="number" min="0" max="104" step="0.1"')+
      input('delivery',t('换源交付周数','Alternative delivery (weeks)'),s.delivery??'','type="number" min="0" max="104" step="0.1"')+
      submit(t('保存并模拟','Save and simulate')))+(ctx.openDecision?button('outage-impact',t('核查客户订单与其他仓余量','Check customer commitments and other stock'),supplier):'');
    const alt=s.qualification!=null&&s.delivery!=null?s.qualification+s.delivery:null;
    const ttr=Math.min(s.pause,alt??Infinity), impacted=[];
    const rows=choices.filter(p=>!missing(p) && (linesByPair.get(p.key)?.some(l=>l.supplier_id===supplier)||
      data.quotes.some(q=>q.sku===p.sku&&q.supplier_id===supplier)||
      lots.some(l=>l.sku===p.sku&&l.warehouse_id===p.warehouse&&l.supplier_id===supplier))).map(p=>{
      const r=projection(p,{...s,vendor:supplier});
      const baseline=projectPair({sku:p.sku,warehouse:p.warehouse,orders:ordersByPair.get(p.key)||[],onHand:p.onHand,
        lines:linesByPair.get(p.key)||[],now,policy:getPolicy(p.key),dueDates:settings.dueDates||{},horizonWeeks:Math.max(12,s.pause+2)});
      const losses=new Map(baseline.shortages.map(order=>[order.id,order]));
      for(const order of r.shortages){
        const old=losses.get(order.id);
        const additional=order.missing-(old?.missing||0);
        const baselineReady=old?old.ready:order.day;
        if(additional>0 || (baselineReady!==null && (order.ready===null || order.ready>baselineReady)))
          impacted.push([p.sku,loc(p.warehouse),order.id,asDate(order.day),fmt(order.missing),fmt(Math.max(0,additional)),asDate(baselineReady),asDate(order.ready)]);
      }
      const tts=r.stats.usable&&r.stats.mean>0?p.onHand/r.stats.mean:null;
      return [p.sku+' · '+loc(p.warehouse),fmt(r.affected),fmt(tts),fmt(ttr),fmt(tts===null?null:Math.max(0,ttr-tts)),shortageDate(r),fmt(r.firstShort?.gap??0),fmt(Math.max(0,...r.weeks.map(w=>-w.minimum)))].map(cell);
    });
    return sheet(t('供应商中断模拟','Supplier disruption scenario'),parameters+note(t('TTS 用当前库存÷历史周均需求，假设期间无补给且需求稳定。TTR 取停供周期和已录入的认证＋交付周期中较短者。替代交付量尚未承诺，逐周模拟只计已登记的采购行。','TTS assumes no replenishment and stable demand at the historical weekly mean. TTR uses the shorter of the pause and alternative qualification plus delivery. Only recorded purchase lines supply the dated projection.'))+
      (rows.length?table([t('SKU / 仓库','SKU / warehouse'),t('受阻到货量','Disrupted units'),'TTS / '+t('周','weeks'),'TTR / '+t('周','weeks'),t('暴露周数','Exposure weeks'),t('首次缺货周','First stockout week'),t('首次缺货量','First shortfall'),t('最大缺口','Peak shortfall')],rows):note(t('该供应商在当前来源中没有关联商品。','No products linked to this supplier in this source.'))))+
      sheet(t('受影响的已接订单','Open orders at risk'),impacted.length?table([t('商品','SKU'),t('仓库','Warehouse'),t('订单','Order'),t('交付日期','Due'),t('情景缺量','Scenario shortfall'),t('较基线新增','Additional vs baseline'),t('基线齐套日','Baseline ready'),t('情景齐套日','Scenario ready')],impacted.sort((a,b)=>a[3].localeCompare(b[3])).map(row=>row.map(cell))):note(t('按当前订单及到货安排，暂无受影响的已接订单。','No booked orders at risk under these dates.')));
  }
  function segmentation() {
    if(data.removed_sources?.includes('sales'))return sheet(t('SKU 分层','SKU segmentation'),note(t('销售来源不可用。','Sales source unavailable.')));
    const {rows,threshold}=segmentSkus(data.products,orders,now);
    const label=r=>!r.weeks?t('无历史周','No history'):r.mean===0?t('零需求','Zero demand'):r.cv===null?t('样本不足','Insufficient sample'):
      (r.highVolume?t('高销量','High volume'):t('低销量','Low volume'))+' · '+(r.variable?t('波动','Variable'):t('稳定','Steady'));
    return sheet(t('SKU 需求分层','SKU demand segmentation'),note(t('最多 12 个完整周，共用同一观察窗口。按销量排序，累计达到 80% 的 SKU 归为高销量，同量同组。CV 为周销量样本标准差 / 均值；以非零需求商品 CV 的中位数为波动分界。','Up to 12 completed weeks on a shared calendar. Top-selling SKUs through 80% of total units are high-volume; ties stay together. CV is sample weekly deviation / mean. The median defined CV separates variability groups.')+' '+t('本次 CV 分界 ','Median CV ')+fmt(threshold))+
      table(['SKU',t('完整周数','History weeks'),t('销量','Volume'),t('周均量','Weekly mean'),t('标准差','Deviation'),'CV',t('分层','Segment')],rows.map(r=>[r.sku,r.weeks,fmt(r.units),fmt(r.mean),fmt(r.sigma),fmt(r.cv),label(r)].map(cell))));
  }
  function marginalPanel() {
    const model=settings.margins?.[selected];
    const p=pairs.get(selected);
    if(!p)return '';
    const levels=model?.levels.map(l=>l.units+', '+l.served).join('\n')||'';
    const fields=form('margins',input('base',t('基准备货件数','Baseline stock (units)'),model?.base??0,numeric(10000000))+
      input('holding',t('每件每年持有成本','Annual holding cost per unit'),model?.holding??'',numeric(100000000,0,'any'))+
      input('loss',t('每个缺货订单的预计损失','Expected loss per stockout order'),model?.loss??'',numeric(100000000,0,'any'))+
      input('currency',t('币种','Currency'),model?.currency??'HKD','type="text" required pattern="[A-Za-z]{3}" maxlength="3"')+
      '<label>'+t('每行填「备货件数, 比上一档每年多满足的订单数」','Each line: stock units, additional orders filled per year vs previous level')+
      '<textarea rows="4" name="levels" required placeholder="60, 4&#10;70, 3">'+escape(levels)+'</textarea></label>'+submit(t('计算并保存','Calculate and save')));
    let output='';
    if(model) {
      const {rows,best}=marginalStock(model);
      output=table([t('备货件数','Stock units'),t('增量持有成本','Added holding cost'),t('避免损失','Loss avoided'),t('边际净收益','Incremental net benefit'),t('较基线累计收益','Total benefit vs baseline')],rows.map(r=>[r.units,fmt(r.addedCost),fmt(r.avoided),fmt(r.delta),fmt(r.net)].map(cell)))+
        note(t('候选档位中净收益最高的备货量 ','Best candidate stock level ')+fmt(best.units)+t(' 件，年净收益 ',' units, annual net benefit ')+model.currency+' '+fmt(best.net));
    }
    return sheet(t('边际备货比较','Marginal stocking comparison'),selector()+note(t('采用同一币种及一年期。输入用户预计各档位新增满足的订单数；表内净收益以基准备货量为起点。','Use one currency and one year. Enter the expected additional orders served at each step. Cumulative benefits start at the baseline stock level.'))+fields+output);
  }
  function replayPanel() {
    if(!records?.available)return sheet(t('历史采购回放','Historical purchasing replay'),note(missingMsg));
    const past=lastReplay;
    let out='';
    if(past){
      const actual=past.observed;
      out=note(t('回放当日开盘库存 ','Opening stock ')+fmt(past.onHand)+' · '+t('最晚下单日 ','Order by ')+asDate(past.deadline)+' · '+t('建议采购 ','Suggested units ')+fmt(past.quantity));
      if(actual.days){
        out+=table([t('实际观察至','Observed through'),t('已观察天数','Days observed'),t('首次订单缺口日','First observed order gap'),t('最大订单缺口','Peak order gap'),t('同期实际订购','Actual units ordered'),t('建议采购－实际订购','Suggested less actual ordered')],
          [[asDate(actual.end),actual.days,asDate(actual.first),fmt(actual.peak),fmt(actual.ordered),fmt(past.quantity-actual.ordered)].map(cell)])+
          note(t('实际缺口按每日收盘待发订单超过现货的数量计算。同期实际订购只统计已登记的采购行。','Observed gaps measure unshipped orders in excess of on-hand stock at each day’s close. Actual purchases count recorded PO lines.')+
          (actual.complete?'':' '+t('该采购保护期尚未结束。','The protection window is still open.')));
      }
      out+=detail(past);
    }
    return sheet(t('历史采购回放','Historical purchasing replay'),selector()+form('replay',
      input('cutoff',t('回放日期（香港当日零时）','Replay date (Hong Kong midnight)'),cutoff||isoDay(today-7),'type="date" required max="'+isoDay(today)+'"')+
      submit(t('回放','Run replay')))+note(t('按当时已记录的订单版本、收货、发货、更正及盘点重建库存。采购行和收货关联按创建时间截断。沿用当前采购参数，历史订单按创建日到期，不回填后设交期。','Reconstruct opening stock from dated receipts, shipments, corrections and counts; use order revisions, purchase lines and receipt links known by then. Current purchasing assumptions are applied. Historical orders are due on creation; later due-date assumptions are excluded.'))+out);
  }
const ts = iso => { const d=new Date(iso); return Number.isNaN(+d)?'—':d.toLocaleString(ctx.lang==='en'?'en-GB':'zh-HK',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}); };
function logPanel(){
  const p=pairs.get(selected);
  if(!p) return sheet(t('AI 提示记录','AI suggestion log'),note(t('请先选择商品及仓库。','Select a product and warehouse first.')));
  const r=projection(p);
  const suggestion=sheet(t('当前采购建议','Current purchasing suggestion'),
    '<p>'+escape(p.sku)+' · '+escape(loc(p.warehouse))+'</p>'+
    note(t('建议采购 ','Suggested units ')+fmt(r.quantity)+' · '+t('最晚下单日 ','Order by ')+asDate(r.deadline)+' · '+t('首次缺货量 ','First shortfall ')+fmt(r.firstShort?.gap??0)+' · '+t('采购缺口 ','Net requirement ')+fmt(r.gap)) +
    '<div class="filter-bar">'+input('log-actual',t('实际订购量（件，可空）','Actual ordered units (optional)'),'','type="number" min="0" step="1"')+input('log-note',t('备注（可选）','Note (optional)'),'','type="text" maxlength="120"')+'</div>'+
    '<div class="align-row">'+button('log-follow',t('采纳建议','Follow suggestion'),p.key)+' '+button('log-override',t('不采纳','Override'),p.key)+'</div>');
  let list='';
  if(logRows===null && !logError){
    if(!logBusy){
      logBusy=true;
      logSku=p.sku;
      ctx.api('/api/ai/log?'+new URLSearchParams({sku:p.sku,limit:100})).then(result=>{
        logBusy=false;
        if(!host.isConnected||tab!=='log'||logSku!==p.sku)return;
        logRows=result.rows||[];
        render();
      }).catch(err=>{
        logBusy=false;
        if(!host.isConnected||tab!=='log')return;
        logError=err.message;
        render();
      });
    }
    list=note(t('正在读取记录…','Loading log…'));
  } else if(logError){
    list='<p class="error-text" role="alert">'+escape(logError)+'</p>';
  } else {
    list=logRows.length?table(
      [t('时间','Time'),t('商品 / 仓库','Product / warehouse'),t('建议','Suggestion'),t('决定','Decision'),t('实际订购','Actual ordered'),t('备注','Note')],
      logRows.map(row=>[
        ts(row.created_at),
        row.sku+' · '+loc(row.warehouse_id),
        row.suggestion_kind+' '+fmt(row.suggested_qty),
        row.decision==='followed'?t('采纳','Followed'):t('不采纳','Overridden'),
        row.actual_qty==null?'—':fmt(row.actual_qty),
        row.note||''
      ].map(cell))
    ):note(t('暂无记录。','No records yet.'));
  }
  return sheet(t('AI 提示记录','AI suggestion log'),selector()+suggestion+list);
}
  function render() {
    const tabs=[['list',t('本周采购','Purchasing')],['disruption',t('停供模拟','Disruption')],['segments',t('SKU 分层','SKU segments')],['margins',t('边际备货','Marginal stock')],['replay',t('历史回放','Replay')],['log',t('提示记录','AI log')]];
    const views={list:actionList,disruption:disruptionPanel,segments:segmentation,margins:marginalPanel,replay:replayPanel,log:logPanel};
    host.innerHTML='<div class="flow"><div class="filter-bar">'+select('planView',t('规划分析','Planning analysis'),tabs.map(([id,label])=>option(id,label,tab)).join(''))+'</div><div role="status" class="subline" data-plan-status>'+escape(message)+'</div>'+views[tab]()+'</div>';
  }
  function setBusy(value) {
    busy=value;
    host.querySelectorAll('input,select,button,textarea').forEach(el=>{el.disabled=value;});
  }
  host.onchange=e=>{
    const el=e.target;
    if(busy)return;
    if(el.name==='planView')tab=el.value;
    else if(el.name==='pair'){selected=el.value;lastReplay=null;replayGeneration++;}
    else if(el.name==='filter')filter=el.value;
    else if(el.name==='vendor')supplier=el.value;
    else return;
    message='';render();
  };
  host.onclick=e=>{
    const b=e.target.closest('[data-plan]');
    if(!b || busy)return;
    if(b.dataset.plan==='outage-impact'){
      const form=host.querySelector('[data-plan-form="disruption"]');
      if(!form.reportValidity())return;
      const values=new FormData(form);
      return ctx.openDecision('impact',{sku:ctx.sku,mode:'outage',supplier:values.get('vendor'),weeks:Number(values.get('pause')),handling:values.get('action')});
    }
    const p=pairs.get(b.value);
    if(!p)return;
    if(b.dataset.plan==='detail'){selected=p.key;render();host.querySelector('select[name="pair"]')?.scrollIntoView({block:'nearest'});}
    if(b.dataset.plan==='inbound')ctx.openDecision('ledger',{sku:p.sku,warehouse:p.warehouse});
    if(b.dataset.plan==='cost'){const r=projection(p);ctx.openDecision('sourcing',{sku:p.sku,warehouse:p.warehouse,gap:r.gap,quantity:r.quantity});}
    if(b.dataset.plan==='log-follow'||b.dataset.plan==='log-override'){
      const r=projection(p);
      const actualInput=host.querySelector('input[name="log-actual"]');
      const noteInput=host.querySelector('input[name="log-note"]');
      const actual=actualInput&&actualInput.value!==''?Number(actualInput.value):null;
      const decision=b.dataset.plan==='log-follow'?'followed':'overridden';
      logBusy=true;
      ctx.api('/api/ai/log','POST',{sku:p.sku,warehouse_id:p.warehouse,suggestion_kind:'purchase',suggested_qty:r.quantity,decision,actual_qty:actual,note:noteInput?noteInput.value:'',context:{deadline:r.deadline,first_shortfall_day:r.firstShort?.day??null,first_shortfall_qty:r.firstShort?.gap??0,net_requirement:r.gap,on_hand:p.onHand??0}}).then(()=>{
        logBusy=false;
        logRows=null;
        logError='';
        message=t('已记录：','Recorded: ')+(decision==='followed'?t('采纳建议','followed the suggestion'):t('未采纳建议','overrode the suggestion'));
        render();
      }).catch(err=>{
        logBusy=false;
        message=err.message;
        render();
      });
      return;
    }
  };
  host.onsubmit=async e=>{
    e.preventDefault();
    const f=e.target, type=f.dataset.planForm;
    if(!type||busy||!f.reportValidity())return;
    const values=new FormData(f), number=k=>Number(values.get(k));
    let next={...settings};
    try{
      if(type==='policy'){
        const policy={mode:values.get('mode')};
        for(const key of ['lead','review','moq','pack','z','safety'])policy[key]=number(key);
        next.policies={...settings.policies,[selected]:policy};
      }else if(type==='dates'){
        const dates={...settings.dueDates};
        for(const el of f.querySelectorAll('[data-due]')){if(el.value)dates[el.dataset.due]=el.value;else delete dates[el.dataset.due];}
        next.dueDates=dates;
      }else if(type==='disruption'){
        const q=values.get('qualification'), d=values.get('delivery');
        if(Boolean(q)!==Boolean(d))throw Error(t('请同时填写认证及交付周数，或将两项留空。','Fill both alternative times, or leave both blank.'));
        next.disruptions={...settings.disruptions,[supplier]:{pause:number('pause'),action:values.get('action'),qualification:q===''?null:Number(q),delivery:d===''?null:Number(d)}};
      }else if(type==='margins'){
        let previous=number('base');
        const levels=values.get('levels').trim().split(/\r?\n/).map(row=>{
          const raw=row.trim().split(/\s*[,，]\s*/);
          if(raw.length!==2 || !/^\d+$/.test(raw[0]) || !/^\d+(\.\d+)?$/.test(raw[1]))throw Error(t('每行请输入一对非负数字，以逗号分隔。','Enter a pair of non-negative numbers per line, separated by a comma.'));
          const units=Number(raw[0]), served=Number(raw[1]);
          if(units<=previous || units>10000000 || served>100000000)throw Error(t('备货量须从基线逐档递增，且在输入范围内。','Stock levels must increase from the baseline and stay within input limits.'));
          previous=units;return {units,served};
        });
        next.margins={...settings.margins,[selected]:{base:number('base'),holding:number('holding'),loss:number('loss'),currency:values.get('currency').toUpperCase(),levels}};
      }else if(type==='replay'){
        const p=pairs.get(selected), query=new URLSearchParams({sku:p.sku});
        cutoff=values.get('cutoff');lastReplay=null;
        for(const source of ['sales','inventory'])if(data.source_scopes?.[source]?.id)query.set(source+'_scope',data.source_scopes[source].id);
        const run=++replayGeneration;
        setBusy(true);
        const ledger=await ctx.api('/api/stock/ledger?'+query);
        if(run!==replayGeneration || !host.isConnected)return;
        if(!ledger.available)throw Error(t('此库存来源没有历史流水。','This source has no historical ledger.'));
        const beforeCutoff=row=>calendarDay(Date.parse(row.created_at))<Date.parse(cutoff)/86400000;
        const beforeLedger=ledger.rows.some(r=>r.warehouse_id===p.warehouse && beforeCutoff(r));
        const beforeOrder=(ordersByPair.get(p.key)||[]).some(beforeCutoff);
        const beforePo=(linesByPair.get(p.key)||[]).some(beforeCutoff);
        if(!beforeLedger && !beforeOrder && !beforePo)throw Error(t('回放日前该商品及仓库没有可用业务记录。','No records for this product and warehouse before the replay date.'));
        lastReplay=replayPair({data,records,ledger:ledger.rows,sku:p.sku,warehouse:p.warehouse,cutoff,policy:getPolicy(selected)});
        message='';render();return;
      }else return;
      setBusy(true);
      await ctx.saveSettings(next);
      settings=next;lastReplay=null;message=t('已保存。','Saved.');render();
    }catch(err){message=String(err.message||err); if(type==='replay')render(); else host.querySelector('[data-plan-status]').textContent=message;}
    finally{setBusy(false);}
  };
  render();
  if(ctx.selection?.editDates){
    const dates=host.querySelector('form[data-plan-form="dates"]');
    if(dates){dates.closest('details').open=true;dates.querySelector('input')?.focus();}
  }
}
