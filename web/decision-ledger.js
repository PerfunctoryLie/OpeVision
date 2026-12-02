const base = '/api/decision/records';

function issueLabels(t) {
  return {
    short_receipt:t('短收','Short receipt'), over_receipt:t('超收','Over-received'),
    missing_invoice:t('待开票','No invoice'), over_invoiced:t('多开','Over-invoiced'),
    under_invoiced:t('少开','Under-invoiced'), missing_po_price:t('采购价待录','PO price missing'),
    currency_mismatch:t('币种不一致','Currency mismatch'), price_variance:t('单价有差异','Unit-price variance')
  };
}

function numberText(ctx, amount) {
  return new Intl.NumberFormat(ctx.lang === 'en' ? 'en-HK' : 'zh-HK', {maximumFractionDigits:4}).format(amount);
}

function money(ctx, currency, amount) {
  if (amount === null || amount === undefined || !currency) return '—';
  return ctx.esc(currency) + ' ' + numberText(ctx, amount);
}

function action(ctx, key, label, id='') {
  return '<button type="button" class="secondary" data-ledger-action="' + key +
    '" data-id="' + ctx.esc(id) + '">' + ctx.esc(label) + '</button>';
}

function input(ctx, label, name, attrs, value='') {
  return '<label>' + ctx.esc(label) + '<input name="' + name + '" ' + attrs +
    ' value="' + ctx.esc(value) + '"></label>';
}

function select(ctx, label, name, items, selected=items[0]?.[0]) {
  return '<label>' + ctx.esc(label) + '<select name="' + name + '" required>' +
    items.map(([id, text]) => ctx.option(id, text, selected)).join('') + '</select></label>';
}

const quantityInput = 'type="number" required min="1" max="1000000" step="1"';
const moneyInput = 'type="number" min="0" max="999999999999.9999" step="0.0001"';
const currencyInput = 'maxlength="3" minlength="3" pattern="[A-Za-z]{3}" placeholder="HKD"';

function edit(ctx, title, fields, write, refresh=ctx.reloadRecords) {
  const {t, btn, esc} = ctx;
  const dialog = document.querySelector('#editor'), body = document.querySelector('#editor-body');
  body.innerHTML = '<div class="dialog-head"><h2 id="editor-title">' + esc(title) + '</h2>' +
    btn('close-modal','×',{cl:'quiet',extra:'aria-label="'+t('关闭','Close')+'"'}) +
    '</div><form><div class="form-fields">' + fields +
    '</div><p role="alert" class="error-text"></p><div class="dialog-actions">' +
    btn('close-modal',t('取消','Cancel')) + '<button type="submit" class="primary">' +
    t('保存','Save') + '</button></div></form>';
  if (!dialog.open) dialog.showModal();
  const form = body.querySelector('form'), error = form.querySelector('[role=alert]');
  const key = crypto.randomUUID();
  form.onsubmit = async event => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(form));
    const controls = [...body.querySelectorAll('input,select,button')];
    controls.forEach(el => el.disabled = true);
    const hold = event => event.preventDefault();
    dialog.addEventListener('cancel', hold);
    try {
      await write(values, key);
      dialog.close();
      await refresh();
    } catch (ex) { error.textContent = ex.message; }
    finally {controls.forEach(el => el.disabled = false); dialog.removeEventListener('cancel', hold);}
  };
  return form;
}

function save(ctx, path, method, payload) {
  return ctx.api(base+path,method,payload,15000,{'X-SupplyDesk-Target':ctx.records.write_target});
}

function createPurchase(ctx) {
  const {t, data, sku} = ctx;
  const places = kind => data.locations.filter(r => r.kind === kind).map(r => [r.id,r.name + ' · ' + r.id]);
  const fields = '<p class="full">' + ctx.esc(sku) + '</p>' +
    input(ctx,t('采购单号','PO number'),'po_number','required maxlength="120"') +
    input(ctx,t('行号','Line'),'line_number',quantityInput,1) +
    select(ctx,t('供应商','Supplier'),'supplier_id',places('supplier')) +
    select(ctx,t('目的仓','Receiving warehouse'),'warehouse_id',places('warehouse'),ctx.selection?.warehouse) +
    input(ctx,t('订购数量','Ordered units'),'qty',quantityInput) +
    input(ctx,t('预计到货日','Expected receipt date'),'expected_date','type="date" required') +
    input(ctx,t('采购成交单价（可后续核对）','Agreed PO unit price (optional)'),'unit_price',moneyInput) +
    input(ctx,t('采购币种','PO currency'),'currency',currencyInput);
  const form = edit(ctx,t('登记采购行','Register purchase line'),fields,(v,key) => save(ctx,'/purchases','POST',{
    ...v,request_id:key,sku,line_number:Number(v.line_number),qty:Number(v.qty),
    unit_price:v.unit_price || null,currency:v.currency.toUpperCase() || null
  }));
  bindMoneyPair(form);
}

function bindMoneyPair(form) {
  function validate() {
    form.elements.currency.required = form.elements.unit_price.value !== '';
    form.elements.unit_price.required = form.elements.currency.value !== '';
  }
  form.elements.currency.oninput = form.elements.unit_price.oninput = validate;
  validate();
}

function revisePurchase(ctx, po) {
  const {t} = ctx;
  const fields = input(ctx,t('采购成交单价','Agreed PO unit price'),'unit_price',moneyInput,po.unit_price ?? '') +
    input(ctx,t('采购币种','PO currency'),'currency',currencyInput,po.currency || '');
  const form = edit(ctx,t('更新采购行单价','Update PO line price')+' · '+po.po_number+'/'+po.line_number,fields,
    v => save(ctx,'/purchases/'+po.id,'PUT',{...v,expected_date:po.expected_date,unit_price:v.unit_price || null,
      currency:v.currency.toUpperCase() || null,version:po.version}));
  bindMoneyPair(form);
}

function invoiceForm(ctx, po) {
  const {t} = ctx;
  const fields = input(ctx,t('供应商发票号','Supplier invoice number'),'invoice_number','required maxlength="120"') +
    input(ctx,t('发票行号','Invoice line'),'line_number',quantityInput,1) +
    input(ctx,t('发票数量','Invoiced units'),'qty',quantityInput) +
    input(ctx,t('开票单价','Invoiced unit price'),'unit_price',moneyInput+' required') +
    input(ctx,t('发票币种','Invoice currency'),'currency',currencyInput+' required',po.currency || '');
  edit(ctx,t('登记发票','Register invoice') + ' · ' + po.po_number + '/' + po.line_number,fields,(v,key) =>
    save(ctx,'/invoices','POST',{...v,request_id:key,purchase_id:po.id,qty:Number(v.qty),
      line_number:Number(v.line_number),currency:v.currency.toUpperCase()}));
}

function availableReceipts(records) {
  const linked = new Map();
  for (const r of records.receipt_links) linked.set(r.receipt_id,(linked.get(r.receipt_id)||0)+r.qty);
  return records.lot_values.map(r => ({...r,free:r.received_qty - (linked.get(r.receipt_id)||0)}))
    .filter(r => r.free > 0);
}

function receiptForm(ctx, po, candidates) {
  const {t} = ctx;
  const options = candidates.map(r => [r.receipt_id, r.receipt_id + ' · ' + r.lot_id + ' · ' +
    t('可关联 ','Unlinked ') + ctx.n(r.free)]);
  const fields = select(ctx,t('实际收货行','Posted receipt'),'receipt_id',options) +
    input(ctx,t('本次关联数量','Quantity to link'),'qty',quantityInput);
  const form = edit(ctx,t('关联收货','Link receipt') + ' · ' + po.po_number + '/' + po.line_number,fields,
    (v,key) => save(ctx,'/receipt-links','POST',{...v,request_id:key,purchase_id:po.id,qty:Number(v.qty)}));
  function fill() {
    const free = candidates.find(r => r.receipt_id === form.elements.receipt_id.value).free;
    form.elements.qty.max = free;
    form.elements.qty.value = Math.min(po.open_qty || free, free);
  }
  form.elements.receipt_id.onchange = fill;
  fill();
}

function receivePurchase(ctx, po) {
  const {t} = ctx;
  const fields = '<p class="full">'+ctx.esc(po.sku)+' · '+ctx.esc(ctx.loc(po.supplier_id))+
    ' → '+ctx.esc(ctx.loc(po.warehouse_id))+'</p>'+
    input(ctx,t('本次实际入库量','Units physically received'),'qty',quantityInput,po.open_qty || '');
  edit(ctx,t('采购收货入库','Receive against PO')+' · '+po.po_number+'/'+po.line_number,fields,
    (v,key) => save(ctx,'/receipts','POST',{request_id:key,purchase_id:po.id,qty:Number(v.qty)}),ctx.onSaved);
}

function priceForm(ctx, identity, isLot) {
  const {t,records} = ctx;
  const row = isLot ? records.lot_costs.find(r => r.receipt_id === identity)
                    : records.sale_prices.find(r => r.order_id === identity);
  const title = isLot ? t('批次实际入库单价','Actual received unit cost') : t('销售成交单价','Realized sales unit price');
  const fields = input(ctx,title,'unit_price',moneyInput+' required',row?.unit_price ?? '') +
    input(ctx,t('成交币种','Transaction currency'),'currency',currencyInput+' required',row?.currency || '');
  edit(ctx,title+' · '+identity,fields,v => save(ctx,(isLot?'/lot-costs/':'/sale-prices/')+encodeURIComponent(identity),
    'PUT',{...v,currency:v.currency.toUpperCase(),version:row?.version || 0}));
}

export function mountLedger(host, ctx) {
  const {t, records, sku, esc, loc, table, sheet, n, tag} = ctx;
  if (!records?.available) {
    host.innerHTML = '<p class="empty-text">'+t('采购和核算台账需连接三个本机业务库。','Connect all three local business databases to open the procurement and finance ledger.')+'</p>';
    return;
  }
  const purchases = records.purchase_lines.filter(r => r.sku === sku);
  const byId = new Map(purchases.map(r => [r.id,r]));
  const poLabel = id => {const r = byId.get(id); return esc(r.po_number)+' / '+n(r.line_number);};
  const free = availableReceipts(records);
  const candidates = po => free.filter(r => r.sku===sku && r.warehouse_id===po.warehouse_id && r.supplier_id===po.supplier_id);
  const issue = issueLabels(t);
  const costs = new Map(records.lot_costs.map(r => [r.receipt_id,r]));
  const prices = new Map(records.sale_prices.map(r => [r.order_id,r]));
  const lotValues = records.lot_values.filter(r => r.sku === sku);
  const margins = records.order_margins.filter(r => r.sku === sku);
  const links = records.receipt_links.filter(r => byId.has(r.purchase_id));
  const invoices = records.invoices.filter(r => byId.has(r.purchase_id));
  const orderedTable = table([t('采购单 / 行','PO / line'),t('供应商 · 目的仓','Supplier · warehouse'),
    t('预计到货','Expected'),t('订购 / 实收 / 开票','Ordered / received / billed'),t('在途','Open'),
    t('采购单价','PO price'),t('三单匹配','Three-way match'),t('操作','Actions')],purchases.map(r => [
    poLabel(r.id),esc(loc(r.supplier_id))+' · '+esc(loc(r.warehouse_id)),esc(r.expected_date),
    [r.qty,r.received_qty,r.invoiced_qty].map(n).join(' / '),n(r.open_qty),money(ctx,r.currency,r.unit_price),
    r.issues.length ? r.issues.map(k => tag(issue[k],true)).join(' ') : tag(t('一致','Matched')),
    action(ctx,'receive',t('收货入库','Receive stock'),r.id)+' '+
    (candidates(r).length ? action(ctx,'link',t('关联已有收货','Link existing receipt'),r.id) : '')+' '+
    action(ctx,'invoice',t('登记发票','Add invoice'),r.id)+' '+action(ctx,'amend',t('更改单价','Change price'),r.id)+' '+
    (r.open_qty && ctx.openDecision ? action(ctx,'eta',t('审核交期变更','Review ETA change'),r.id) : '')]));
  const warehouseRows = records.inventory_totals.filter(r => r.sku === sku).map(r => [
    esc(loc(r.warehouse_id)),r.currency ? esc(r.currency) : t('未定价','Uncosted'),n(r.qty),money(ctx,r.currency,r.value)]);
  const valuationTable = table([t('仓库','Warehouse'),t('币种','Currency'),t('在库量','On hand'),t('库存价值','Inventory value')],warehouseRows);
  const lotsTable = table([t('批次 / 收货单','Lot / receipt'),t('仓库','Warehouse'),t('结存','Remaining'),
    t('实际成本 / 件','Actual unit cost'),t('库存价值','Inventory value'),t('操作','Actions')], lotValues.map(r => [
    esc(r.lot_id)+' / '+esc(r.receipt_id),esc(loc(r.warehouse_id)),n(r.remaining_qty),
    money(ctx,r.currency,costs.get(r.receipt_id)?.unit_price),money(ctx,r.currency,r.value),
    action(ctx,'cost',t('录入成本','Enter cost'),r.receipt_id)+' '+action(ctx,'inspect',t('收货核验','Inspect lot'),r.lot_id)]));
  const marginsTable = table([t('销售单','Order'),t('净出库','Net shipped'),t('成交单价','Sale price'),
    t('收入','Revenue'),t('销货成本','Cost of sales'),t('实际毛利','Gross profit'),t('毛利率','Margin %'),t('操作','Actions')],margins.map(r => {
    const priced = Object.entries(r.cogs).map(([currency,value]) => money(ctx,currency,value));
    if (r.missing_cost_qty) priced.push(t('成本待录 ','Missing cost × ')+n(r.missing_cost_qty));
    return [esc(r.id),n(r.shipped_qty),money(ctx,r.currency,prices.get(r.id)?.unit_price),money(ctx,r.currency,r.revenue),
      priced.join(' + ') || '—',money(ctx,r.currency,r.margin),r.margin_rate == null ? '—' : numberText(ctx,Number(r.margin_rate)*100)+'%',
      action(ctx,'sale',t('录入售价','Enter sale price'),r.id)];
  }));
  const invoiceTable = table([t('采购单 / 行','PO / line'),t('发票 / 行','Invoice / line'),t('数量','Units'),
    t('开票单价','Invoice price'),t('比采购单价','Unit variance vs PO')],invoices.map(r => [
    poLabel(r.purchase_id),esc(r.invoice_number)+' / '+n(r.line_number),n(r.qty),money(ctx,r.currency,r.unit_price),money(ctx,r.currency,r.unit_variance)]));
  const receiptTable = table([t('采购单 / 行','PO / line'),t('收货单','Receipt'),t('关联量','Linked units')],
    links.map(r => [poLabel(r.purchase_id),esc(r.receipt_id),n(r.qty)]));
  host.innerHTML = '<div class="flow">'+
    sheet(t('采购在途与三单匹配','Open purchase lines and three-way matching'),orderedTable,
      sku ? action(ctx,'purchase',t('新增采购行','New PO line')) : '') +
    sheet(t('收货与发票明细','Linked receipts and invoice details'),receiptTable+invoiceTable) +
    sheet(t('库存估值','Inventory valuation'),valuationTable+lotsTable) +
    sheet(t('订单实际毛利','Realized gross profit'),'<p>'+t('按已过账的净出库量确认收入和成本。补齐成交价与批次成本、且币种一致后显示毛利。','Revenue and cost use net posted shipments. Gross profit requires a sale price and all batch costs in the same currency.')+'</p>'+marginsTable)+'</div>';
  host.onclick = event => {
    const el = event.target.closest('[data-ledger-action]');
    if (!el || !host.contains(el)) return;
    const id = el.dataset.id;
    switch (el.dataset.ledgerAction) {
      case 'purchase': return createPurchase(ctx);
      case 'amend': return revisePurchase(ctx,byId.get(id));
      case 'eta': return ctx.openDecision('impact',{sku,purchase_id:id});
      case 'invoice': return invoiceForm(ctx,byId.get(id));
      case 'receive': return receivePurchase(ctx,byId.get(id));
      case 'link': return receiptForm(ctx,byId.get(id),candidates(byId.get(id)));
      case 'cost': return priceForm(ctx,id,true);
      case 'inspect': return ctx.openDecision('intake',{sku,lot:id});
      case 'sale': return priceForm(ctx,id,false);
    }
  };
}
