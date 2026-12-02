function modal(ctx, title, content) {
  const dialog = document.querySelector('#editor');
  const body = document.querySelector('#editor-body');
  body.innerHTML = `<div class="dialog-head"><h2 id="editor-title">${ctx.esc(title)}</h2>
    ${ctx.btn('close-modal','×',{cl:'quiet',extra:'aria-label="'+ctx.t('关闭','Close')+'"'})}</div>${content}`;
  if (!dialog.open) dialog.showModal();
  return {dialog,body};
}

function bindChange(ctx, title, fields, saveText, write, changed) {
  const {dialog,body} = modal(ctx,title,`<form><div class="form-fields">${fields}</div>
    <p class="error-text" role="alert"></p><div class="dialog-actions">${ctx.btn('close-modal',ctx.t('取消','Cancel'))}
    <button type="submit" class="primary">${ctx.esc(saveText)}</button></div></form>`);
  const form=body.querySelector('form');
  form.onsubmit=async e=>{
    e.preventDefault();
    const values=new FormData(form);
    const controls=[...body.querySelectorAll('input,textarea,select,button')].filter(c=>!c.disabled);
    controls.forEach(c=>c.disabled=true);
    const busy=event=>event.preventDefault();
    dialog.addEventListener('cancel',busy);
    try { await write(values); dialog.close(); await changed(); }
    catch(error){form.querySelector('[role=alert]').textContent=error.message;}
    finally{controls.forEach(c=>c.disabled=false);dialog.removeEventListener('cancel',busy);}
  };
  return form;
}

export function showRemoval(ctx,kind,restore) {
  const {t,esc}=ctx, name='supplydesk_'+kind;
  const title=restore?t('恢复到工作台','Restore to workspace'):t('从工作台移除','Remove from workspace');
  const fields=`<p class="full">${esc(name)} · ${restore?t('恢复既有连接和业务数据。','Restore its connection and business data.'):t('PostgreSQL 数据会保留。在数据库管理中可恢复此库。','PostgreSQL data is retained. Restore this database from Databases.')}</p>`+
    (restore?'':`<label class="full">${t('输入完整库名确认','Enter the database name to confirm')}<input required name="confirmation" autocomplete="off" pattern="${name}" placeholder="${name}"></label>`);
  bindChange(ctx,title,fields,title,form=>ctx.api('/api/databases/'+kind,'PUT',{removed:!restore,confirmation:form.get('confirmation')||''}),()=>ctx.onDbChanged(kind));
}

export function showOrder(ctx,id) {
  const {data,loc,t,table,n,esc,btn}=ctx, order=data.orders.find(o=>o.id===id);
  if(!order)return;
  const revisions=data.revisions.filter(v=>v.order_id===id);
  const body=`<p>${esc(loc(order.warehouse_id))} → ${esc(loc(order.destination_id))}</p>
    <p>${esc(order.sku)} · ${t('订购','Ordered')} ${n(order.qty)} · ${t('已出库','Shipped')} ${n(order.shipped_qty)}</p>`+
    table([t('版本','Revision'),t('数量','Units'),t('库存回执','Stock receipt'),t('原因','Reason')],
      revisions.map(r=>[n(r.revision),n(r.qty),r.posted?t('已入账','Posted'):r.revision>1?t('待退回','Awaiting return'):t('待出库','Pending'),esc(r.note)]))+
    '<div class="dialog-actions">'+btn('ledger',t('查看关联库存流水','View related stock movements'),{disabled:!data.sales_inventory_linked})+'</div>';
  const view=modal(ctx,t('销售单','Order')+' '+id,body);
  view.body.firstElementChild.dataset.stockDetail='';
  view.body.querySelector('[data-act=ledger]').onclick=()=>{view.dialog.close();ctx.showLedger(id);};
}

export function showStockCount(ctx) {
  const {t,esc,data,sku,option}=ctx, lots=data.lots.filter(r=>r.sku===sku);
  if(!ctx.canCount||!lots.length)return;
  const fields=`<label class="full">${t('盘点批次','Counted lot')}<select name="lot">${lots.map(l=>
    option(l.lot_id,ctx.loc(l.warehouse_id)+' · '+l.lot_id+' · '+l.remaining_qty,lots[0].lot_id)).join('')}</select></label>
    <label class="full">${t('实盘数量','Counted units')}<input name="qty" type="number" min="0" max="1000000" step="1" required value="${esc(lots[0].remaining_qty)}"></label>
    <label class="full">${t('盘点原因','Reason')}<input name="note" required maxlength="120"></label>`;
  const key=crypto.randomUUID();
  const form=bindChange(ctx,t('批次盘点','Lot stock count'),fields,t('保存盘点','Post count'),values=>{
    const lot=lots.find(l=>l.lot_id===values.get('lot'));
    return ctx.api('/api/stock/counts','POST',{request_id:key,lot_id:lot.lot_id,previous_qty:lot.remaining_qty,
      counted_qty:Number(values.get('qty')),note:values.get('note').trim()});
  },ctx.onSaved);
  form.elements.lot.onchange=()=>{form.elements.qty.value=lots.find(l=>l.lot_id===form.elements.lot.value).remaining_qty;};
}

function editPendingPicks(ctx,order) {
  const {t,esc,data,option}=ctx;
  const available=data.lots.filter(l=>l.sku===order.sku && l.warehouse_id===order.warehouse_id && l.remaining_qty>0);
  const mode=order.picks.length?'manual':'fifo';
  const fields='<p class="full">'+esc(order.id)+' · '+esc(ctx.loc(order.warehouse_id))+' · '+t('待出库量','Pending units')+' '+ctx.n(order.qty)+'</p>'+
    '<label class="full">'+t('拣货方式','Picking mode')+'<select name="mode">'+
    option('manual',t('指定批次','Choose lots'),mode)+option('fifo',t('先进先出','First in, first out'),mode)+'</select></label>'+
    available.map(l=>'<label data-pick-field>'+esc(l.lot_id)+' · '+t('可用','Available')+' '+ctx.n(l.remaining_qty)+
      '<input type="number" min="0" max="'+l.remaining_qty+'" step="1" data-pick="'+esc(l.lot_id)+'" value="'+
      Math.min(l.remaining_qty,order.picks.find(p=>p.lot_id===l.lot_id)?.qty||0)+'"></label>').join('');
  const form=bindChange(ctx,t('重选出库批次','Reassign shipment lots'),fields,t('保存拣货方案','Save picks'),values=>{
    const picks=values.get('mode')==='fifo'?[]:[...form.querySelectorAll('[data-pick]')]
      .map(el=>({lot_id:el.dataset.pick,qty:Number(el.value)})).filter(p=>p.qty>0);
    if(values.get('mode')!=='fifo' && picks.reduce((sum,p)=>sum+p.qty,0)!==order.qty)
      throw new Error(t('各批次数量之和必须等于订单数量。','Lot quantities must add up to the order quantity.'));
    return ctx.api('/api/orders/'+encodeURIComponent(order.id)+'/picks','PUT',{pick_version:order.pick_version,picks});
  },ctx.onSaved);
  const update=()=>{
    for(const field of form.querySelectorAll('[data-pick-field]')){
      field.hidden=form.elements.mode.value==='fifo';
      field.querySelector('input').disabled=field.hidden;
    }
  };
  form.elements.mode.onchange=update;
  update();
}

export async function mountInventoryAudit(host,ctx) {
  const {data,sku,t,esc,n,btn,table,sheet,loc,clock}=ctx;
  const pending=data.orders.filter(o=>o.sku===sku&&o.status==='pending');
  const tools=btn('toggle-posting',data.posting_paused?t('恢复自动扣库','Resume posting'):t('暂停自动扣库','Pause posting'),{disabled:!ctx.canEdit});
  const queue=sheet(t('销售扣库任务','Sales posting queue'),table([t('销售单','Order'),t('待处理数量','Pending units'),t('状态','Status'),t('操作','Action')],
    pending.map(o=>[btn('detail',o.id,{cl:'jump',id:o.id}),(o.qty<o.shipped_qty?t('待退回','To return'):o.qty===o.shipped_qty?t('待回执','Awaiting receipt'):t('待出库','To ship'))+' '+n(Math.abs(o.qty-o.shipped_qty)),data.posting_paused?t('已暂停','Paused'):o.reason==='shortage'?t('缺货','Shortage'):t('待处理','Pending'),
      btn('retry',t('重试','Retry'),{id:o.id,disabled:!ctx.canEdit||data.posting_paused})+
      (ctx.canEdit&&o.revision===1&&!o.shipped_qty&&(o.picks?.length||o.pick_version)?btn('repick',t('重选批次','Reassign lots'),{id:o.id}):'')])),tools);
  host.innerHTML='<div class="flow"><div data-ledger></div>'+queue+'<p class="error-text" role="status"></p></div>';
  const output=host.querySelector('[data-ledger]'), status=host.querySelector('[role=status]');
  let events=[];
  const kinds={receipt:t('收货','Receipt'),shipment:t('销售出库','Shipment'),correction:t('更正退回','Correction'),count:t('盘点','Stock count')};
  host.onclick=async e=>{
    const button=e.target.closest('button');if(!button||button.disabled)return;
    const {act,id}=button.dataset;
    if(act==='detail')return ctx.showSale(id);
    if(act==='repick')return editPendingPicks(ctx,pending.find(o=>o.id===id));
    if(act==='clear-ledger')return ctx.showLedger('');
    if(act==='movement'){
      const event=events[Number(id)];
      if(!event)return;
      const view=modal(ctx,t('库存流水明细','Stock movement details'),table([t('项目','Item'),t('记录','Record')],[
        [t('流水号','Event ID'),esc(event.event_id)],[t('类型','Type'),kinds[event.kind]],
        [t('时间 · 香港','Time · HKT'),clock(event.created_at)],[t('仓库','Warehouse'),esc(loc(event.warehouse_id))],
        [t('批次','Lot'),esc(event.lot_id)],[t('变动前','Before'),n(event.balance-event.delta)],
        [t('变动','Change'),n(event.delta)],[t('变动后','After'),n(event.balance)],
        [t('原因','Reason'),esc(event.note)||'—'],[t('销售单','Order'),esc(event.order_id)||'—']])+
        (data.sales_inventory_linked&&event.order_id&&data.orders.some(o=>o.id===event.order_id)?btn('movement-order',t('查看销售单','View sales order')):''));
      const orderButton=view.body.querySelector('[data-act=movement-order]');
      view.body.firstElementChild.dataset.stockDetail='';
      if(orderButton)orderButton.onclick=()=>ctx.showSale(event.order_id);
      return;
    }
    if(!['retry','toggle-posting'].includes(act))return;
    button.disabled=true;
    try{
      if(act==='retry')await ctx.api('/api/stock/retry/'+encodeURIComponent(id),'POST',{});
      else await ctx.api('/api/stock/posting','PUT',{paused:!data.posting_paused});
      await ctx.onSaved();
    }catch(err){status.textContent=err.message;button.disabled=false;}
  };
  try{
    const query=new URLSearchParams({sku});
    for(const key of ['sales','inventory']){
      const scope=data.source_scopes?.[key]?.id;
      if(scope)query.set(key+'_scope',scope);
    }
    const ledger=await ctx.api('/api/stock/ledger?'+query);
    if(!host.isConnected)return;
    const orderFilter=data.sales_inventory_linked?ctx.order:'';
    events=orderFilter?ledger.rows.filter(r=>r.order_id===orderFilter):ledger.rows;
    const lines=table([t('流水号','Event ID'),t('时间 · 香港','Time · HKT'),t('仓库','Warehouse'),t('批次','Lot'),t('类型','Type'),t('变动','Change'),t('仓库结存','Warehouse balance'),t('销售单','Order'),t('原因','Reason')],
      events.map((r,index)=>[btn('movement',r.event_id,{cl:'jump',id:String(index)}),clock(r.created_at),esc(loc(r.warehouse_id)),esc(r.lot_id),kinds[r.kind],(r.delta>0?'+':'')+n(r.delta),n(r.balance),
        r.order_id?(data.sales_inventory_linked&&data.orders.some(o=>o.id===r.order_id)?btn('detail',r.order_id,{cl:'jump',id:r.order_id}):esc(r.order_id)):'—',esc(r.note)]));
    const scope=orderFilter?'<p>'+esc(orderFilter)+' '+btn('clear-ledger',t('查看全部','Show all'),{cl:'jump'})+'</p>':'';
    output.innerHTML=sheet(t('库存流水','Stock movements'),scope+(ledger.available?lines:t('当前库存源未提供逐笔流水。','The selected inventory source does not provide an event ledger.')),
      btn('stock-count',t('盘点调整','Adjust stock'),{disabled:!ctx.canCount||!data.lots.some(r=>r.sku===sku)}));
  }catch(err){status.textContent=err.message;}
}
