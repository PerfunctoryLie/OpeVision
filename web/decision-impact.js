const root = '/api/decision/impact';
const today = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0,10);

function resultView(ctx, report) {
  const {t,esc,n,loc,table,sheet} = ctx;
  const delayed = report.orders.filter(o => o.worse);
  const affectedUnits = delayed.reduce((sum,o) => sum+o.added_gap,0);
  const caption = t('受影响客户单','At-risk customer orders')+' '+n(delayed.length)+' · '+
    t('新增缺口','Additional units short')+' '+n(affectedUnits);
  const changes = table([t('采购行','PO line'),'SKU',t('目的仓','Warehouse'),t('未收数量','Open units'),t('原到货日','Old ETA'),t('方案到货日','Proposed ETA')],
    report.changes.map(p => [esc(p.po_number)+' / '+n(p.line_number),esc(p.sku),esc(loc(p.warehouse_id)),n(p.open_qty),esc(p.expected_date),p.new_date?esc(p.new_date):t('取消','Cancelled')]));
  const button = order => '<button type="button" class="secondary" data-impact-order="'+esc(order.id)+'">'+esc(order.id)+'</button>';
  const dateText = value => value?esc(value):t('供给不足','Insufficient supply');
  const orders = table([t('销售单','Customer order'),t('客户 / 目的地','Customer / destination'),'SKU',t('发货仓','Ship from'),
    t('需求日','Required by'),t('未发','Open'),t('原缺口 → 新缺口','Short before → after'),t('原齐套日 → 新齐套日','Full quantity ready before → after')],
    report.orders.map(o => [button(o),esc(loc(o.destination_id)),esc(o.sku),esc(loc(o.warehouse_id)),
      o.assumed_due?t('未填，按本日待交','Undated, due now'):esc(o.need_date),
      n(o.open_qty),n(o.before_gap)+' → '+n(o.after_gap),dateText(o.before_ready)+' → '+dateText(o.after_ready)]));
  const donors = table(['SKU',t('可核查仓库','Warehouse to check'),t('现货','On hand'),t('本仓全部未交需求','All local open demand'),t('余量','Surplus')],
    report.transfers.map(w => [esc(w.sku),esc(loc(w.warehouse_id)),n(w.stock),n(w.open_orders),n(w.available)]));
  return sheet(caption,orders+'<p class="subline">'+t('按客户需求日分配已登记的供给，同日先收货。缺需求日按当天待交，已逾期未确认的到货暂不计入。齐套日为同 SKU 数量可用的预计日期。','Registered supply is allocated by customer due date, with receipts first on the same day. Undated orders are due today. Overdue unconfirmed receipts are excluded. Ready dates refer to availability of the full SKU quantity.')+'</p>')+
    sheet(t('涉及的在途采购行','Affected inbound PO lines'),changes)+
    (delayed.length?sheet(t('其他仓可核查调拨','Other warehouses to check'),donors+'<p class="subline">'+
      t('余量先扣本仓全部未交订单。调拨前请核查安全库存、批次要求及运输时间。','Surplus covers all open orders at the donor first. Check safety stock, lot specifications and transit time before moving stock.')+'</p>'):'')+
    (report.evidence?sheet(t('供应商通知原文或备注','Supplier notice or note'),'<p style="white-space:pre-wrap">'+esc(report.evidence)+'</p>'):'');
}

export async function mountImpact(host,ctx) {
  const {t,esc,sku,data,records,loc,option,sheet,table,clock} = ctx;
  if (!records?.available) {
    host.innerHTML = sheet(t('交期与停供影响','Delivery changes and outages'),
      '<p>'+t('请连接本机采购、销售及库存台账后核对订单影响。','Connect the local purchasing, sales and inventory ledgers to check order impacts.')+'</p>');
    return;
  }
  const headers = {'X-SupplyDesk-Target':records.write_target};
  const binding = data.write_target+':'+(data.market_scope_id||'');
  const call = (path,method,payload) => ctx.api(root+path,method,payload,20000,headers);
  const lines = records.purchase_lines.filter(p => p.sku===sku && p.open_qty>0);
  const suppliers = [...new Set([...data.locations.filter(p=>p.kind==='supplier').map(p=>p.id),
    ...records.purchase_lines.map(p=>p.supplier_id)])];
  let tab = ctx.selection?.mode==='outage'?'outage':'eta';
  let chosen = lines.find(p=>p.id===ctx.selection?.purchase_id)?.id || lines[0]?.id || '';
  let vendor = suppliers.includes(ctx.selection?.supplier)?ctx.selection.supplier:suppliers[0]||'';
  let weeks = Number(ctx.selection?.weeks)||3, handling=ctx.selection?.handling==='remove'?'remove':'delay', proposed = '', evidence = '';
  let preview = null, draft = null, historical = null, events = [], message = '', busy = false, confirmed = false;
  const historyPath = '/history?'+new URLSearchParams({sku});
  const title = {eta:t('交期变更','Change an ETA'),outage:t('停供事件','Supplier outage'),history:t('交期审核历史','Confirmed changes')};
  const selected = () => lines.find(p => p.id===chosen);
  function clearResult() {
    preview = null;draft = null;historical=null;confirmed=false;message='';
  }
  function fields() {
    if (tab==='history') return table([t('确认时间','Confirmed'),t('采购行','PO line'),t('变更','ETA change'),t('操作','Action')],events.map(e=>{
      const p=e.report.changes[0];
      return [esc(clock(e.created_at)),esc(p.po_number)+' / '+esc(p.line_number),esc(p.expected_date)+' → '+esc(p.new_date),
        '<button class="secondary" type="button" data-impact-history="'+esc(e.request_id)+'">'+t('查看当时影响','Review saved impact')+'</button>'];
    }));
    if (tab==='eta' && !lines.length) return '<p>'+t('此 SKU 没有未收采购行。','No outstanding PO lines for this SKU.')+'</p>'+
      '<button type="button" class="secondary" data-impact-ledger>'+t('打开采购台账','Open purchase ledger')+'</button>';
    const po=selected();
    const inputs = tab==='eta'?'<label>'+t('采购行 / 供应商 / 目的仓','PO line / supplier / warehouse')+'<select name="purchase">'+
      lines.map(p=>option(p.id,p.po_number+' / '+p.line_number+' · '+loc(p.supplier_id)+' · '+loc(p.warehouse_id),chosen)).join('')+
      '</select></label><p>'+t('当前到货日','Current ETA')+' '+esc(po.expected_date)+' · '+t('在途','Open units')+' '+esc(po.open_qty)+'</p>'+
      '<label>'+t('供应商确认的新到货日','New supplier-confirmed ETA')+'<input type="date" min="'+today()+'" name="eta" value="'+esc(proposed)+'" required></label>'+
      '<label>'+t('供应商通知原文或备注（可选）','Supplier notice or note (optional)')+'<textarea name="evidence" maxlength="1800" rows="2">'+esc(evidence)+'</textarea></label>':
      '<label>'+t('停供供应商（全部 SKU）','Disrupted supplier (all SKUs)')+'<select name="vendor" required>'+
      suppliers.map(s=>option(s,loc(s),vendor)).join('')+'</select></label><label>'+t('停供周数','Pause (weeks)')+
      '<input name="weeks" type="number" min="1" max="104" step="1" required value="'+esc(weeks)+'"></label>'+
      '<label>'+t('窗口内未收到货','Open receipts due during the outage')+'<select name="handling">'+
      option('delay',t('从原交期顺延相应周数','Delay from original ETA by the pause duration'),handling)+
      option('remove',t('取消到货','Cancel receipts'),handling)+'</select></label>';
    return '<form data-impact-form><div class="decision-fields">'+inputs+'</div><button type="submit" class="secondary">'+
      t('预览订单影响','Preview order impact')+'</button> '+(tab==='eta'?'<button class="secondary" type="button" data-impact-dates>'+
      t('核对本仓客户需求日','Review customer due dates')+'</button>':'')+'</form>';
  }
  function render() {
    const tabs = '<div class="analysis-tabs">'+Object.entries(title).map(([id,label])=>'<button class="secondary" type="button" data-impact-tab="'+id+'" aria-pressed="'+(id===tab)+'">'+label+'</button>').join('')+'</div>';
    const report = historical || preview?.report;
    host.innerHTML = '<div class="flow">'+tabs+sheet(title[tab],fields())+'<p role="status" data-impact-status>'+esc(message)+'</p>'+
      '<div data-impact-result>'+(report?resultView(ctx,report):'')+'</div>'+
      ((tab==='eta' && preview && !confirmed)?'<button type="button" class="primary" data-impact-confirm>'+t('确认更新采购交期','Confirm PO date change')+'</button>':'')+'</div>';
    if(busy) host.querySelectorAll('button,input,select,textarea').forEach(el=>el.disabled=true);
  }
  async function submit(confirming) {
    if (busy) return;
    if (confirming && !draft) return;
    busy=true;message='';render();
    try {
      if (confirming) {
        const result=await call('/confirm','POST',draft);
        const po=selected();
        po.expected_date=draft.proposed_date;po.version=result.version;
        preview={report:result.report};draft=null;confirmed=true;
        message=t('交期已更新，审核快照已保存。','ETA updated and review saved.');
      } else {
        clearResult();
        const payload = tab==='eta'?{kind:'eta',binding,purchase_id:chosen,proposed_date:proposed,evidence}:
          {kind:'outage',binding,supplier_id:vendor,weeks,handling};
        preview=await call('/preview','POST',payload);
        if (tab==='eta') draft={...payload,token:preview.token,request_id:crypto.randomUUID()};
        message=tab==='eta'?t('请核对影响，再确认新到货日。','Review the impact before confirming the new ETA.'):t('停供情景已计算。','Outage scenario calculated.');
      }
    } catch(error) { clearResult();message=error.message; }
    finally { busy=false;if(host.isConnected)render(); }
  }
  host.oninput=e=>{
    const el=e.target;
    if(el.name==='evidence')evidence=el.value;
    else if(el.name==='eta')proposed=el.value;
    else if(el.name==='weeks')weeks=Number(el.value);
    else return;
    clearResult();
    host.querySelector('[data-impact-result]').innerHTML='';
    host.querySelector('[data-impact-status]').textContent='';
    host.querySelector('[data-impact-confirm]')?.remove();
  };
  host.onchange=e=>{
    const el=e.target;
    if (el.name==='purchase') {chosen=el.value;proposed='';evidence='';}
    else if(el.name==='vendor') vendor=el.value;
    else if(el.name==='handling') handling=el.value;
    else return;
    clearResult();render();
  };
  host.onsubmit=e=>{e.preventDefault();if(e.target.matches('[data-impact-form]'))void submit(false);};
  host.onclick=async e=>{
    const button=e.target.closest('button');
    if(!button || busy)return;
    if (button.hasAttribute('data-impact-ledger'))ctx.openDecision('ledger',{sku});
    else if (button.hasAttribute('data-impact-dates'))ctx.openDecision('planning',{sku,warehouse:selected().warehouse_id,editDates:true});
    else if (button.dataset.impactOrder) ctx.showSale(button.dataset.impactOrder);
    else if (button.hasAttribute('data-impact-confirm')) await submit(true);
    else if (button.dataset.impactHistory) {
      historical=events.find(r=>r.request_id===button.dataset.impactHistory)?.report;render();
    } else if (button.dataset.impactTab) {
      tab=button.dataset.impactTab;clearResult();
      if (tab==='history') {
        busy=true;render();
        try {events=(await call(historyPath,'GET')).events;}
        catch(error){events=[];message=error.message;}
        finally {busy=false;}
      }
      if(host.isConnected)render();
    }
  };
  render();
}
