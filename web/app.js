import { closeTraceMap, focusedMapControl, renderTraceMap } from "./trace-map.js";
import { openQuoteImport } from "./quote-import.js";
import { openConnectionEditor } from "./connection-editor.js";
import { mountSupplierAnalysis, getSupplierExplanation } from "./supplier-analysis.js";
import { mountSalesPlanning, getSalesPlanningExplanation, getPlanningInventory } from "./sales-planning.js";
import { benchmarkUnitPrice, quantityRestriction, getPriceExplanation, mountPriceAnalysis, mountMarketWorkspace, mountMarketConnection } from "./price-analysis.js";
import { mountInventoryAudit, showOrder, showStockCount, showRemoval } from "./workbench-actions.js";
import { mountModelProfiles } from "./model-profiles.js";
import { mountSourceProfiles } from "./source-profiles.js";
import { clearDecisionSelection, decisionNavigation, mountDecision, setDecisionGroup } from "./decisions.js";
const $=selector=>document.querySelector(selector);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
// Only a window opened by the Windows launcher carries a signed desktop session.
const desktopToken = /^#desktop=([a-f0-9]{24}\.[a-f0-9]{64})$/.exec(location.hash)?.[1];
let windowMarker = desktopToken ? ' [SD:' + desktopToken.split('.')[0] + ']' : '';
const exportSources=['sales','inventory','supply'];
const selectedExports=new Set(exportSources);
let exportMenuOpen=false;
const ui={lang:'en',page:'trace',source:'inventory',sku:'',open:false,data:null,stamp:'',readAt:null,netError:'',notice:null,
  editor:null,sending:false,writing:false,chat:[],draft:'',generation:0,exportFormat:'xlsx',exporting:false,
  connections:null,aiConnection:null,connectionError:'',health:null};
const requestedPage=new URLSearchParams(location.search).get('page');
if(['sources','sales','suppliers','workspace','databases','decisions','health'].includes(requestedPage))ui.page=requestedPage;
let supplierTab='quality', supplierId='', orderPage=0, ledgerOrder='';
const requestedTab=new URLSearchParams(location.search).get('tab');
if(ui.page==='suppliers'&&['stats','price'].includes(requestedTab))supplierTab=requestedTab;
let supplierMetrics=null, refreshPlanMetrics=null, lastSale='';
const modelChats=new Map();
try {if(localStorage.getItem('sd.language')==='zh')ui.lang='zh';} catch {}
const t=(zh,en)=>ui.lang==='en'?en:zh;
const n=q=>Number(q||0).toLocaleString(ui.lang==='en'?'en-HK':'zh-HK');
function clock(iso){if(!iso)return '—';const d=new Date(iso);return Number.isNaN(+d)?'—':d.toLocaleString(ui.lang==='en'?'en-GB':'zh-HK',{timeZone:'Asia/Hong_Kong',hour12:false,month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});}
const pageDefs={trace:['route','地图追溯','Trace map','Map'],workspace:['table','数据工作区','Data workspace','Workspace'],sources:['link','连接中心','Connections','Sources'],
  suppliers:['factory','供应商分析','Supplier analysis','Suppliers'],sales:['chart','销售与补货','Sales & restock','Sales'],decisions:['chart','采购决策','Procurement decisions','Decisions'],databases:['database','数据库管理','Databases','Databases'],health:['pulse','健康检查','Health check','Health']};
const nav = $('#navigation');
const navOrderKey = 'sd.navigation.order';
function loadNavOrder() {
  const defaults = Object.keys(pageDefs);
  try {
    const saved = JSON.parse(localStorage.getItem(navOrderKey));
    if (Array.isArray(saved)) return [...new Set([...saved.filter(key => defaults.includes(key)), ...defaults])];
  } catch {}
  return defaults;
}
let navOrder = loadNavOrder();
let navDrag = null;
let swallowDragClick = false;

function renderNavigation() {
  cancelNavDrag();
  const hint = t('上下拖动排序，或按 Alt + ↑ / ↓', 'Drag vertically to reorder, or press Alt + ↑ / ↓');
  nav.setAttribute('aria-label', t('工作区导航','Workspace navigation'));
  const buttons = navOrder.map(key => {
    const [ico, zh, en, short] = pageDefs[key];
    const active = ui.page === key ? 'aria-current="page" class="active"' : '';
    return `<button type="button" data-page="${key}" aria-label="${esc(t(zh,en))}" title="${esc(hint)}" aria-description="${esc(hint)}" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" ${active}>${icon(ico)}<span class="full">${esc(t(zh,en))}</span><span class="short">${esc(t(zh,short))}</span></button>`;
  });
  nav.innerHTML = `<div class="nav-group">${t('工作区','Workspace')}</div>${buttons.join('')}<div class="nav-foot">PostgreSQL · ${t('本机工作区','Local workspace')}</div><span class="nav-announcement" role="status"></span>`;
}

function moveNavButton(key, index) {
  if (index < 0 || index >= navOrder.length || navOrder.indexOf(key) === index) return;
  navOrder = navOrder.filter(item => item !== key);
  navOrder.splice(index, 0, key);
  try { localStorage.setItem(navOrderKey, JSON.stringify(navOrder)); } catch {}
  renderNavigation();
  const moved = nav.querySelector(`[data-page="${key}"]`);
  moved.focus({preventScroll:true});
  const name = moved.getAttribute('aria-label');
  nav.querySelector('.nav-announcement').textContent = t(`${name}，第 ${index+1} 位`, `${name}, position ${index+1}`);
}

function clearNavMarker() {
  nav.querySelector('[data-drop-side]')?.removeAttribute('data-drop-side');
}
function cancelNavDrag() {
  if (!navDrag) return;
  const {button, pointerId} = navDrag;
  navDrag = null;
  clearNavMarker();
  button.classList.remove('nav-dragging');
  if (button.hasPointerCapture(pointerId)) button.releasePointerCapture(pointerId);
}
function navDropIndex(e) {
  clearNavMarker();
  const box = nav.getBoundingClientRect();
  if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) return -1;
  const others = Array.from(nav.querySelectorAll('button[data-page]')).filter(b => b !== navDrag.button);
  const index = others.findIndex(button => {
    const r = button.getBoundingClientRect();
    return e.clientY < r.top + r.height / 2;
  });
  if (others.length) (index < 0 ? others.at(-1) : others[index]).dataset.dropSide = index < 0 ? 'after' : 'before';
  return index < 0 ? others.length : index;
}
nav.addEventListener('pointerdown', e => {
  if (!e.isPrimary || e.button !== 0) return;
  swallowDragClick = false;
  const button = e.target.closest('button[data-page]');
  if (!button) return;
  navDrag = {button, pointerId:e.pointerId, startY:e.clientY, active:false};
  button.setPointerCapture(e.pointerId);
});
nav.addEventListener('pointermove', e => {
  if (!navDrag || e.pointerId !== navDrag.pointerId) return;
  if (!navDrag.active && Math.abs(e.clientY - navDrag.startY) < 6) return;
  navDrag.active = true;
  swallowDragClick = true;
  navDrag.button.classList.add('nav-dragging');
  navDropIndex(e);
});
nav.addEventListener('pointerup', e => {
  if (!navDrag || e.pointerId !== navDrag.pointerId) return;
  const key = navDrag.button.dataset.page;
  const index = navDrag.active ? navDropIndex(e) : -1;
  cancelNavDrag();
  moveNavButton(key, index);
});
for (const type of ['pointercancel', 'lostpointercapture']) {
  nav.addEventListener(type, e => { if (e.pointerId === navDrag?.pointerId) cancelNavDrag(); });
}
nav.addEventListener('click', e => {
  if (swallowDragClick && e.detail) {
    e.preventDefault();
    e.stopPropagation();
    swallowDragClick = false;
  }
}, true);
nav.addEventListener('keydown', e => {
  if (e.key === 'Escape' && navDrag?.active) {
    e.stopPropagation();
    cancelNavDrag();
    return;
  }
  const button = e.target.closest('button[data-page]');
  if (!button || !e.altKey || e.ctrlKey || e.metaKey || !['ArrowUp','ArrowDown'].includes(e.key)) return;
  e.preventDefault();
  const key = button.dataset.page;
  moveNavButton(key, navOrder.indexOf(key) + (e.key === 'ArrowUp' ? -1 : 1));
});
window.addEventListener('blur', cancelNavDrag);
window.addEventListener('storage', e => {
  if (e.key !== navOrderKey && e.key !== null) return;
  navOrder = loadNavOrder();
  renderNavigation();
});
const paths={box:'M12 3 3 7.5 12 12l9-4.5L12 3Zm-9 4.5v9L12 21l9-4.5v-9M12 12v9',
  route:'M6 16v-5c0-2 1-3 3-3h5c2 0 3-1 3-3M6 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM17 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z',
  table:'M3 4h18v16H3zM3 9h18M9 9v11',factory:'m3 20 .5-11 6 3V8l7 4-.5-9h3l2 17ZM7 16h1m4 0h1m4 0h1',
  link:'m10 14 4-4M8 16l-1 1a3.5 3.5 0 0 1-5-5l4-4a3.5 3.5 0 0 1 5 0m2 8a3.5 3.5 0 0 0 5 0l4-4a3.5 3.5 0 0 0-5-5l-1 1',
  chart:'M3 3v17h18M6 15l5-6 4 3 5-7',database:'M3 6c0-4 18-4 18 0s-18 4-18 0zm0 0v12c0 4 18 4 18 0V6M3 12c0 4 18 4 18 0',
  assistant:'m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5z',
  language:'M2 5h12M8 2v3m4 0c-1 6-4 10-9 13m2-11c.5 4 3.5 7 7 9m1 4 4-11h1l4 11m-8-4h6',
  refresh:'M20 8a8 8 0 1 0 0 8m0-13v5h-5',plus:'M12 5v14M5 12h14',close:'m5 5 14 14m0-14L5 19',
  receipt:'M4 14v6h16v-6M12 3v12m-5-5 5 5 5-5',sale:'M4 14v6h16v-6M12 15V3m-5 5 5-5 5 5',
  panel:'M3 4h18v16H3zM15 4v16m2-11 2 3-2 3',arrow:'M4 12h16m-6-6 6 6-6 6',pulse:'M3 12h4l3-7 4 14 3-7h4'};
function icon(key){return `<svg viewBox="0 0 24 24" class="sd-icon" aria-hidden="true"><path d="${paths[key]||paths.box}"/></svg>`;}
function btn(act,label,{cl='secondary',ico='',id='',extra='',disabled=false}={}){return `<button type="button" class="${cl}" data-act="${act}" ${id?`data-id="${esc(id)}"`:''} ${extra} ${disabled?'disabled':''}>${ico?icon(ico):''}${esc(label)}</button>`;}
const tag=(txt,warn=false)=>`<span class="pill ${warn?'warn':''}">${esc(txt)}</span>`;
const sum=(rows,key)=>rows.reduce((v,r)=>v+Number(r[key]||0),0);
const rows=key=>(ui.data?.[key]||[]).filter(r=>r.sku===ui.sku);
const loc=id=>ui.data?.locations.find(x=>x.id===id)?.name||id;
const product=()=>ui.data?.products.find(x=>x.sku===ui.sku);
const units=()=>ui.lang==='en'?(product()?.unit==='件'?'units':product()?.unit||'units'):(product()?.unit||'件');
function option(value,label,selected){return `<option value="${esc(value)}"${String(value)===String(selected)?' selected':''}>${esc(label)}</option>`;}
function table(head,body,empty=t('暂无记录。','No records yet.')) {
  if(!body.length)return `<p class="empty-text">${esc(empty)}</p>`;
  return `<div class="sd-tablewrap"><table class="sd-table"><thead><tr>${head.map(h=>`<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${body.map(cells=>`<tr>${cells.map(v=>`<td>${v}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
function sheet(title,content,side=''){return `<section class="sheet"><div class="sheet-heading"><h2>${esc(title)}</h2>${side}</div>${content}</section>`;}
function measures(items){return `<div class="measures">${items.map(([label,value])=>`<div class="measure"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join('')}</div>`;}
const ref=id=>`<span class="ref">${esc(id)}</span>`;
const orderStatus=o=>tag(o.status==='shipped'?t('已出库','Shipped'):o.qty<o.shipped_qty?t('待退回','Awaiting return'):o.reason==='shortage'?t('待出库 · 缺货','Pending · shortage'):t('待回执','Awaiting posting receipt'),o.status!=='shipped');
function sourceLabel(k){return ({sales:t('销售库','Sales'),supply:t('供应商库','Suppliers'),inventory:t('我的库存','My inventory'),market:t('原材料行情','Material prices')})[k];}
function skuFilter(){
  const unmapped=new Set(ui.data?.unmapped_skus||[]);
  const mapped=(ui.data?.products||[]).filter(p=>!unmapped.has(p.sku));
  const pending=t('待映射商品','Unmapped products');
  return `<label>${t('产品','Product')}<select id="sku">${mapped.map(p=>option(p.sku,`${p.sku} · ${p.name}`,ui.sku)).join('')}`+
    (unmapped.size?`<optgroup label="${pending}">${[...unmapped].map(id=>option(id,`${id} · ${pending}`,ui.sku)).join('')}</optgroup>`:'')+'</select></label>';
}
function sourceFilter(){return `<label>${t('数据库','Database')}<select id="source">${['sales','supply','inventory','market'].filter(k=>!ui.data?.removed_sources?.includes(k)).map(k=>{
  if(k==='market')return option(k,sourceLabel(k),ui.source);
  const config=ui.connections?.sources[k];
  return option(k,sourceLabel(k)+' · '+(config?.mode==='api'?(config.label||'API'):'supplydesk_'+k),ui.source);
}).join('')}</select></label>`;}
const filters=(source=false)=>`<div class="filter-bar">${source?sourceFilter():''}${skuFilter()}</div>`;
function header(title,meta='',actions=''){return `<div class="page-header"><div><h1>${esc(title)}</h1>${meta?`<div class="meta">${esc(meta)}</div>`:''}</div><div class="mod-actions">${actions}</div></div>`;}
function externalWorkspace(){return ui.data?.connection_read_only ?? ui.connections?.read_only ?? false;}
function writesBlocked(kind){
  if(!ui.data||ui.netError||ui.data.removed_sources?.length)return true;
  if(['order','receipt','correct','quote','count'].includes(kind)&&ui.data.unmapped_skus?.includes(ui.sku))return true;
  if(!externalWorkspace())return false;
  return !ui.data.write_actions?.[kind==='correct'?'correction':kind];
}
function writeButtons(){
  return btn('receipt',t('登记收货','Receive stock'),{ico:'receipt',disabled:writesBlocked('receipt')})+
    btn('order',t('登记销售','Record sale'),{ico:'sale',cl:'primary',disabled:writesBlocked('order')});
}
function chrome(){
  document.documentElement.lang=ui.lang==='zh'?'zh-CN':'en';
  document.title=`OpeVision · ${t('供应链工作台','Supply chain workspace')}${windowMarker}`;
  document.body.dataset.page=ui.page; document.body.classList.toggle('chat-open',ui.open);
  $('#topbar').innerHTML=`<div class="brand"><img class="brand-mark" src="./brand/opevision-mark.png" alt=""><span class="brand-name">Ope<span>Vision</span></span><span class="brand-caption">${t('供应链工作台','Supply chain workspace')}</span>${ui.data?.demo_data?tag(t('演示数据','Demo data'),true):''}</div><div class="header-tools">${btn('refresh',t('刷新','Refresh'),{ico:'refresh',cl:'tool'})}<button id="language" type="button" class="tool" data-act="language" aria-label="${t('Switch to English','切换到中文')}">${icon('language')}${t('EN','中文')}</button>${btn('toggle-chat',t('数据助手','Assistant'),{ico:'assistant',cl:'tool header-ai',extra:`aria-expanded="${ui.open}" aria-controls="assistant"`})}</div>`;
  renderNavigation();
  status();
}
function status(){
  const ok=ui.data&&!ui.netError;
  $('#connection-status').innerHTML=`<i class="dot ${ok?'':'off'}"></i> ${ok?(ui.data.removed_sources?.length?t('已读取启用的业务库','Enabled databases loaded'):t('已读取三个业务库','Three databases loaded')):ui.netError?t('读取失败','Read failed'):t('正在连接','Connecting')}`;
  $('#read-time').textContent=ui.readAt?t('最近读取','Last read')+' '+clock(ui.readAt):'';
}
function notice(){return ui.notice?`<div role="status" class="notice ${ui.notice.bad?'bad':''}"><span>${esc(t(ui.notice.zh,ui.notice.en))}</span>${btn('dismiss','×',{cl:'quiet',extra:`aria-label="${t('关闭通知','Dismiss message')}"`})}</div>`:'';}
function notify(zh,en,bad=false){ui.notice={zh,en,bad};}
function traceView(){return header(t('流向追溯','Shipment trace'),t('按产品、收货批次和销售单追踪货物流向','Follow stock from its receipt lot to each shipment'),
  btn('location',t('新增地点','Add location'),{ico:'plus',disabled:writesBlocked('location')})+writeButtons())+filters()+'<div id="trace-map"></div>';}

function receiptsTable(receipts) {
  return table([t('收货单','Receipt'),t('批次','Lot'),t('供应商','Supplier'),t('收货仓','Warehouse'),t('数量','Quantity'),t('登记时间 · 香港','Recorded · HKT')],
    [...receipts].sort((a,b)=>b.created_at.localeCompare(a.created_at)).map(r=>[ref(r.id),ref(r.lot_id),esc(loc(r.supplier_id)),esc(loc(r.warehouse_id)),n(r.qty),clock(r.created_at)]));
}
function stockView(){
  const lots=rows('lots'), balances=rows('balances'), position=getPlanningInventory(actionContext());
  return measures([[t('现有库存','Stock on hand'),n(position.onHand)],[t('待出库预留','Reserved for orders'),ui.data.removed_sources?.includes('sales')?'—':n(position.reserved)],[t('预计在途（计划）','Planned inbound'),n(position.inbound)]])+
    sheet(t('按仓库查看','Stock by warehouse'),table([t('仓库','Warehouse'),t('地点编号','Location ID'),t('现有量','On hand')],
      balances.map(r=>[esc(loc(r.warehouse_id)),ref(r.warehouse_id),n(r.qty)])),tag(n(balances.length)+' '+t('个库存地点','stock locations')+' · '+n(lots.filter(l=>l.remaining_qty>0).length)+' '+t('个有余量批次','lots with stock')))+
    sheet(t('批次库存','Inventory lots'),table([t('批次','Lot'),t('来源收货单','Receipt'),t('供应商','Supplier'),t('入库仓','Warehouse'),t('收货数量','Received'),t('现有数量','Remaining')],
      lots.map(r=>[ref(r.lot_id),ref(r.receipt_id),esc(loc(r.supplier_id)),esc(loc(r.warehouse_id)),n(r.received_qty),n(r.remaining_qty)])));
}
function ordersView(){
  const orders=rows('orders').sort((a,b)=>b.created_at.localeCompare(a.created_at)), allocations=rows('allocations');
  const lastPage=Math.max(0,Math.ceil(orders.length/10)-1);orderPage=Math.max(0,Math.min(lastPage,orderPage));
  const ids=new Set(orders.map(o=>o.id));
  const revisions=(ui.data.revisions||[]).filter(r=>ids.has(r.order_id));
  const corrected=revisions.filter(r=>r.revision>1);
  const history=corrected.length?sheet(t('销售更正记录','Sales correction history'),table(
    [t('销售单','Order'),t('版本','Revision'),t('原数量','Previous'),t('更正后数量','Revised'),t('更正原因','Reason'),t('库存回执','Stock receipt'),t('登记时间 · 香港','Recorded · HKT')],
    corrected.map(r=>{
      const old=revisions.find(v=>v.order_id===r.order_id&&v.revision===r.revision-1);
      return [ref(r.order_id),n(r.revision),old?n(old.qty):'—',n(r.qty),esc(r.note),tag(r.posted?t('已入账','Posted'):t('待回执','Pending'),!r.posted),clock(r.created_at)];
    }))):'';
  const receipt=orders.find(o=>o.id===lastSale);
  const acknowledgment=receipt?sheet(t('销售回执','Sale receipt'),'<p>'+esc(receipt.id)+' · '+orderStatus(receipt)+' · '+t('已出库','Shipped')+' '+n(receipt.shipped_qty)+' / '+n(receipt.qty)+'</p>'+
    btn('order-ledger',t('查看关联库存流水','View related stock movements'),{id:receipt.id,disabled:!ui.data.sales_inventory_linked})+' '+btn('order',t('再登记一笔','New sale'),{disabled:writesBlocked('order')})):'';
  return acknowledgment+measures([[t('订购量','Ordered'),n(sum(orders,'qty'))],[t('已出库','Shipped'),n(sum(orders,'shipped_qty'))],[t('待出库单数','Orders awaiting shipment'),n(orders.filter(o=>o.status!=='shipped'&&o.qty>o.shipped_qty).length)]])+
    sheet(t('销售单','Sales orders'),table([t('销售单','Order'),t('发货仓','From'),t('目的地','Destination'),t('订购量','Ordered'),t('已出库','Shipped'),t('状态','Status'),t('登记时间 · 香港','Recorded · HKT'),t('操作','Action')],
      orders.slice(orderPage*10,orderPage*10+10).map(o=>[btn('order-detail',o.id,{id:o.id,cl:'jump'}),esc(loc(o.warehouse_id)),esc(loc(o.destination_id)),n(o.qty),n(o.shipped_qty),orderStatus(o),clock(o.created_at),
        btn('correct',t('更正','Correct'),{cl:'jump',id:o.id,disabled:writesBlocked('correct')||o.status!=='shipped'||o.qty<=1})])),orders.length>10?btn('orders-page','‹',{id:'-1',disabled:orderPage===0})+' '+(orderPage+1)+' / '+(lastPage+1)+' '+btn('orders-page','›',{id:'1',disabled:orderPage===lastPage}):'')+
    sheet(t('出库批次明细','Shipment lot allocations'),!ui.data.sales_inventory_linked?t('销售库和库存库需使用同一快照，才能追溯销售单的出库批次。','Sales and inventory must share a snapshot to trace a sales order to its lots.'):table([t('销售单','Order'),t('供应商','Supplier'),t('来源收货单','Receipt'),t('批次','Lot'),t('发货仓','Warehouse'),t('目的地','Destination'),t('已出库','Shipped')],
      allocations.map(a=>[ref(a.order_id),esc(loc(a.supplier_id)),ref(a.receipt_id),ref(a.lot_id),esc(loc(a.warehouse_id)),esc(loc(a.destination_id)),n(a.qty)])))+history;
}
function quoteTable(recs) {
  return table([t('供应商','Supplier'),t('供应商编号','Supplier ID'),t('单价','Unit price'),t('已收货','Units received'),t('操作','Action')],
    recs.map(q=>[esc(loc(q.supplier_id)),ref(q.supplier_id),esc(q.currency)+' '+Number(q.unit_price).toFixed(2),n(sum(rows('receipts').filter(r=>r.supplier_id===q.supplier_id),'qty')),
      btn('quote',t('编辑报价','Edit quote'),{id:q.supplier_id,cl:'jump',disabled:writesBlocked('quote')})]));
}
function workspaceView(){
  if(ui.data.removed_sources?.includes(ui.source))ui.source=['sales','supply','inventory','market'].find(k=>!ui.data.removed_sources.includes(k));
  const views={inventory:()=>stockView()+'<div id="inventory-audit"></div>',sales:ordersView,market:()=>'<div id="market-workspace"></div>',supply:()=>'<div id="supplier-records"></div>'+sheet(t('产品报价','Product quotes'),quoteTable(rows('quotes')))+sheet(t('收货记录','Receipts'),receiptsTable(rows('receipts')),btn('analyze-suppliers',t('查看供应商分析','Open supplier analysis')))};
  return header(t('数据工作区','Data workspace'),t('按来源和产品查看业务记录','Browse records by source and product'),writeButtons())+filters(true)+`<div class="flow">${views[ui.source]()}</div>`;
}
function suppliersView(){
  const receipts=rows('receipts'), quotes=rows('quotes'), ships=rows('allocations');
  const vendors=ui.data.locations.filter(l=>l.kind==='supplier'&&(quotes.some(q=>q.supplier_id===l.id)||receipts.some(r=>r.supplier_id===l.id)));
  if(!ui.data.locations.some(v=>v.kind==='supplier'&&v.id===supplierId))supplierId=vendors[0]?.id||ui.data.locations.find(v=>v.kind==='supplier')?.id||'';
  const tabs=[['quality',t('质量与交付','Quality & delivery')],['stats',t('统计分析','Statistical analysis')],['price',t('报价对比','Quote comparison')]];
  const controls='<div class="filter-bar">'+skuFilter()+'<label>'+t('供应商','Supplier')+'<select id="analysis-vendor">'+ui.data.locations.filter(l=>l.kind==='supplier').map(l=>option(l.id,l.name,supplierId)).join('')+'</select></label></div>';
  const strip='<div class="analysis-tabs" role="group" aria-label="'+t('分析视图','Analysis views')+'">'+tabs.map(([key,label])=>btn('supplier-tab',label,{id:key,extra:'aria-pressed="'+(key===supplierTab)+'"'})).join('')+'</div>';
  const heading=header(t('供应商分析','Supplier analysis'),t('检验、实际交期与同规格报价','Inspections, observed lead times and comparable quotes'),btn('receipt',t('登记收货','Receive stock'),{ico:'receipt',disabled:writesBlocked('receipt')}));
  if(ui.data.removed_sources?.includes('supply'))return heading+sheet(t('供应商库已移除','Supplier database removed'),btn('manage-dbs',t('打开数据库管理','Open Databases')));
  return heading+controls+strip+`<div class="flow"><div id="supplier-analysis"></div>
    ${sheet(t('可比报价','Supplier quotes'),quoteTable(quotes),btn('import-quotes',t('导入 Excel 报价','Import Excel quotes'),{disabled:writesBlocked()}))}
    ${sheet(t('批次去向','Lot destinations'),table([t('供应商','Supplier'),t('收货仓数','Warehouses'),t('已发往地点数','Destinations served'),t('累计收货','Received'),t('累计出库','Shipped')],
      vendors.map(v=>{const rs=receipts.filter(r=>r.supplier_id===v.id), choices=ships.filter(a=>a.supplier_id===v.id);
        return [esc(v.name),n(new Set(rs.map(r=>r.warehouse_id)).size),n(new Set(choices.map(a=>a.destination_id)).size),n(sum(rs,'qty')),n(sum(choices,'qty'))];})),btn('show-trace',t('查看地图','View map'),{cl:'jump',ico:'arrow'}))}</div>`;
}
const DAY=86400000;
const utcDay=d=>Math.floor((new Date(d).getTime()+8*3600000)/DAY);
const dateOf=x=>new Date(x*DAY).toISOString().slice(0,10);
function demandData(orders) {
  const end=utcDay(Date.now()), daily=Array.from({length:14},(_,i)=>({day:end-13+i,qty:0,shipped_qty:0}));
  for (const o of orders) {
    const i=utcDay(o.created_at)-(end-13);
    if(i>=0 && i<daily.length){daily[i].qty+=Number(o.qty);daily[i].shipped_qty+=Number(o.shipped_qty);}
  }
  return daily;
}
function actualChart(points) {
  const W=600,H=152,pad={l:37,r:15,t:10,b:24}, peak=Math.max(2,...points.map(p=>Math.max(p.qty,p.shipped_qty)));
  const max=2*Math.ceil(peak/2);
  const x=i=>pad.l+i*(W-pad.l-pad.r)/13, y=v=>H-pad.b-(H-pad.b-pad.t)*v/max;
  const ticks=[0,max/2,max].map(v=>`<line x1="${pad.l}" x2="${W-pad.r}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/><text x="${pad.l-5}" y="${y(v)+4}" text-anchor="end">${n(v)}</text>`).join('');
  const daily=points.map((r,i)=>[0,4,8,13].includes(i)?`<text x="${x(i)}" y="${H-6}" text-anchor="${i===13?'end':i===0?'start':'middle'}">${dateOf(r.day).slice(5)}</text>`:'').join('');
  const labels=[t('订购量','Ordered'),t('已出库','Shipped')];
  const series=['qty','shipped_qty'].map((key,j)=>{
    const color=j?'var(--action)':'var(--viz-series)';
    return `<polyline points="${points.map((r,i)=>x(i)+','+y(r[key])).join(' ')}" fill="none" stroke="${color}" stroke-width="2" ${j?'stroke-dasharray="4 3"':''}/>`+
      points.map((r,i)=>`<circle cx="${x(i)}" cy="${y(r[key])}" r="${j?2.6:3.5}" fill="${j?'var(--paper)':color}" stroke="${color}"><title>${dateOf(r.day)} · ${labels[j]} ${r[key]}</title></circle>`).join('');
  }).join('');
  return `<div class="chart-key"><span><i class="key-line"></i>${labels[0]}</span><span><i class="key-line secondary-line"></i>${labels[1]}</span></div>
    <svg viewBox="0 0 ${W} ${H}" class="number-chart" role="img" aria-label="${t('按订单日期统计的订购量和当前已出库量','Ordered and currently shipped units by order date')}">${ticks}${daily}${series}</svg>`;
}
function salesView(){
  if(ui.data.removed_sources?.includes('sales'))return header(t('销售与补货','Sales & restock'))+sheet(t('销售库已移除','Sales database removed'),btn('manage-dbs',t('恢复销售库','Restore sales database')));

  const orders=rows('orders'), daily=demandData(orders), balances=rows('balances');
  const inventoryAvailable=!ui.data.removed_sources?.includes('inventory');
  const whs=new Set([...ui.data.locations.filter(l=>l.kind==='warehouse').map(l=>l.id),...orders.map(o=>o.warehouse_id),...balances.map(b=>b.warehouse_id)]);
  const gaps=[...whs].map(id=>{const demand=orders.filter(o=>o.warehouse_id===id&&o.status!=='shipped').reduce((v,o)=>v+Math.max(0,o.qty-o.shipped_qty),0);
    const stock=balances.find(b=>b.warehouse_id===id)?.qty??0;return {id,demand,stock,short:Math.max(0,demand-stock)};});
  return header(t('销售与补货','Sales & restock'),t('按订单登记日汇总，数量采用当前更正后的口径','Daily order cohorts at current corrected quantities'),btn('order',t('登记销售','Record sale'),{ico:'sale',cl:'primary',disabled:writesBlocked('order')}))+filters()+
    `<div class="flow"><div id="sales-planning"></div>${measures([[t('近 14 天订购量','14-day order units'),n(sum(daily,'qty'))],[t('待出库量','Awaiting shipment'),n(sum(gaps,'demand'))],[t('当前补货缺口','Current shortfall'),inventoryAvailable?n(sum(gaps,'short')):'—']])}
    ${sheet(t('近 14 天销售与履约','14-day orders & fulfilment'),actualChart(daily)+`<details><summary class="muted">${t('查看每日数据','Show daily figures')}</summary>${table([t('订单日期 · 香港','Order date · HKT'),t('订购量','Ordered'),t('当前已出库','Currently shipped')],daily.map(p=>[dateOf(p.day),n(p.qty),n(p.shipped_qty)]).reverse())}</details>`)}
    ${sheet(t('当前订单的补货需求','Restocking for open orders'),table([t('仓库','Warehouse'),t('现有量','On hand'),t('待出库量','Waiting'),t('需补货量','Shortfall')],gaps.map(g=>[esc(loc(g.id)),inventoryAvailable?n(g.stock):'—',n(g.demand),inventoryAvailable?n(g.short):'—']))+`<p class="subline">${t('按仓库分别计算待出库量减现有量，最低为 0。','Calculated separately for each warehouse as open demand less on-hand stock, with a floor of zero.')}</p>`)}</div>`;
}
function exportSourceName(key){
  return key==='inventory'?t('库存库','Inventory'):sourceLabel(key);
}
function exportPicker(){
  const choices=exportSources.map(key=>`<label for="export-${key}"><input type="checkbox" id="export-${key}" data-export-source="${key}">${exportSourceName(key)}</label>`).join('');
  return `<div id="export-picker">
    <button type="button" class="secondary export-trigger" data-act="toggle-export-menu" id="export-toggle" aria-expanded="false" aria-controls="export-choices">
      ${icon('receipt')}<span id="export-title"></span><span class="export-caret" aria-hidden="true"></span></button>
    <div class="export-choices" id="export-choices" role="group" aria-label="${t('选择要导出的库','Select databases to export')}" hidden>
      <label class="export-select-all" for="export-all"><input type="checkbox" id="export-all">${t('全选','Select all')}</label>
      ${choices}
      <div class="export-submit">${btn('export-databases',t('导出所选','Export selected'),{cl:'primary',extra:'id="export-selected"'})}</div>
    </div></div>`;
}
function syncExportPicker(){
  const trigger=$('#export-toggle');
  if(!trigger)return;
  const count=selectedExports.size, all=$('#export-all');
  trigger.disabled=ui.exporting||writesBlocked();
  if(trigger.disabled)exportMenuOpen=false;
  trigger.setAttribute('aria-expanded',String(exportMenuOpen));
  $('#export-choices').hidden=!exportMenuOpen;
  let summary=t('选择导出库','Choose databases');
  if(count===exportSources.length)summary=t('导出 · 全部库','Export · All databases');
  else if(count===1)summary=t('导出 · ','Export · ')+exportSourceName([...selectedExports][0]);
  else if(count>1)summary=t(`导出 · ${count} 个库`,`Export · ${count} databases`);
  $('#export-title').textContent=ui.exporting?t('正在导出…','Exporting…'):summary;
  all.checked=count===exportSources.length;
  all.indeterminate=count>0&&!all.checked;
  for(const box of document.querySelectorAll('[data-export-source]'))box.checked=selectedExports.has(box.dataset.exportSource);
  $('#export-selected').disabled=trigger.disabled||count===0;
}
function sourcesView(){
  const details=[['sales','sale','orders',t('销售单','orders')],['supply','factory','quotes',t('条报价','quotes')],['inventory','box','lots',t('个批次','lots')]];
  const exportControls=`<div class="filter-bar export-controls"><label for="export-format">${t('导出格式','Export format')}
    <select id="export-format" ${ui.exporting?'disabled':''}>${option('xlsx',t('Excel 工作簿 (.xlsx)','Excel workbook (.xlsx)'),ui.exportFormat)}${option('csv',t('CSV 压缩包 (.zip)','CSV archive (.zip)'),ui.exportFormat)}</select></label>
    ${exportPicker()}</div>`;
  const recoverModel = ui.aiConnection?.recovery_required;
  const ready = !ui.writing && !!(ui.connections || (ui.aiConnection && !recoverModel));
  const edit = id => btn('configure-connection',t('配置 API','Configure API'),{id,disabled:ui.writing||!(id==='ai'?ui.aiConnection:ui.connections)});
  const rows = details.map(([k,ico,table,label])=>{
    const config = ui.connections?.sources[k], external = config?.mode==='api';
    const name = external ? (config.label||sourceLabel(k)) : 'supplydesk_'+k;
    const count = ui.data?.[table]?.length;
    return `<div class="source-row"><span class="source-mark">${icon(ico)}</span>
      <div class="grow"><strong>${sourceLabel(k)}</strong> ${tag(config ? (external?(config.access==='write'?t('API · 授权写回','API · write access'):'API'):t('本机','Local')) : '…')}
      <div class="mono">${esc(name)}</div>${external?`<div class="mono">${esc(config.url)}</div>`:''}</div>
      <span class="muted">${count===undefined?'—':n(count)+' '+label}</span>${config?.removed?btn('manage-dbs',t('已移除 · 管理','Removed · manage')):edit(k)}
      ${external&&!config?.removed?btn('restore-connection',t('切回本机库','Use local database'),{id:k,cl:'quiet',disabled:ui.writing}):''}
      ${btn('open-source',t('打开','Open'),{id:k,ico:'arrow',disabled:!ui.data||config?.removed})}</div>`;
  }).join('');
  const ai=ui.aiConnection, remote=ai?.mode==='remote';
  const modelRow=`<div class="source-row"><span class="source-mark">${icon('assistant')}</span><div class="grow">
    <strong>${esc(remote?(ai.label||ai.model):ai?t('本地数据查询','Local data query'):'…')}</strong>
    ${remote?`<div class="mono">${esc(ai.model)} · ${esc(ai.base_url)}</div>`:''}
    ${recoverModel?`<p role="alert">${t('当前 Windows 用户无法解密已保存的模型配置，已切回本地查询。可用原账户打开，或清除旧配置后重新填写模型和密钥。','This Windows account cannot decrypt the saved model settings. Local queries are available. Use the original account, or reset the settings and enter the model and key again.')}</p>`:''}</div>
    ${recoverModel?btn('recover-ai',t('清除旧模型配置','Reset unreadable settings'),{disabled:ui.writing}):edit('ai')}
    ${remote?btn('restore-connection',t('切回本地查询','Use local query'),{id:'ai',cl:'quiet',disabled:ui.writing}):''}
    ${ai?.source==='saved'&&(ai.base_url||ai.has_key)?btn('forget-ai',t('清除配置','Clear settings'),{cl:'quiet',disabled:ui.writing}):''}</div>`;
  const warning=ui.connectionError?`<p role="alert" class="error-text">${esc(ui.connectionError)} ${btn('reload-connections',t('重试','Retry'))}</p>`:'';
  return header(t('连接中心','Connections'),'',btn('configure-connection',t('导入连接','Add connection'),{cl:'primary',ico:'plus',disabled:!ready}))+
    warning+`<div class="flow">${sheet(t('业务数据库','Business databases'),rows,exportControls)}<div id="source-profiles"></div><div id="market-connection"></div>${sheet(t('AI 模型服务','AI model service'),modelRow+(recoverModel?'':'<div id="model-profiles"></div>'))}</div>`;
}

let settingsRequest = 0;
async function loadConnectionSettings(){
  const request = ++settingsRequest;
  const [business,ai] = await Promise.allSettled([api('/api/connections'),api('/api/ai/connection')]);
  if(request!==settingsRequest)return;
  ui.connections=business.status==='fulfilled'?business.value:null;
  const oldModel=chatKey();
  const oldLabel=modelLabel();
  ui.aiConnection=ai.status==='fulfilled'?ai.value:null;
  if(oldModel!==chatKey()){
    modelChats.set(oldModel,ui.chat);
    ui.chat=modelChats.get(chatKey())||[];
    ui.draft='';
  }
  ui.connectionError=[business,ai].filter(r=>r.status==='rejected').map(r=>r.reason.message).join(' · ');
  if(['sources','workspace','databases'].includes(ui.page))renderPage();
  if(!ui.open||oldModel!==chatKey()||oldLabel!==modelLabel())renderAI();
}

async function connectionChanged(kind) {
  // Reject any old snapshot still in flight before switching the displayed source.
  if(kind!=='ai') { ++ui.generation; ui.data=null; ui.stamp=''; ui.readAt=null; supplierMetrics=null; lastSale=''; ledgerOrder=''; }
  await Promise.all([loadConnectionSettings(),refresh(true)]);
  notify('连接配置已更新。','Connection settings updated.');
  renderPage();
  renderAI();
}

async function restoreConnection(kind, forget=false, unreadableOnly=false){
  if(ui.writing)return;
  ui.writing=true;
  renderPage();
  try {
    const path=kind==='ai'?'/api/ai/connection':'/api/connections/'+kind;
    await api(path+(unreadableOnly?'?unreadable_only=true':''),forget?'DELETE':'PUT',forget?{}:{mode:'local'});
    await connectionChanged(kind);
  } catch(err) {
    notify(err.message,err.message,true); renderPage();
  } finally { ui.writing=false; if(ui.page==='sources')renderPage(); }
}

async function exportDatabases(){
  if(ui.exporting||writesBlocked()||!selectedExports.size)return;
  const sources=exportSources.filter(key=>selectedExports.has(key));
  exportMenuOpen=false;
  ui.exporting=true;
  ui.notice=null;
  renderPage();
  const format=ui.exportFormat;
  try {
    const query=new URLSearchParams({format,lang:ui.lang});
    for(const source of sources)query.append('sources',source);
    const response=await fetch(`/api/export?${query}`,{cache:'no-store'});
    if(!response.ok){
      const error=await response.json().catch(()=>null);
      throw new Error(typeof error?.detail==='string'?error.detail:`HTTP ${response.status}`);
    }
    const blob=await response.blob();
    const extension=format==='csv'?'zip':'xlsx';
    const mime=format==='csv'?'application/zip':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    if(!blob.size||blob.type!==mime)throw new Error(t('服务返回的文件格式有误。','The service returned an invalid file.'));
    const disposition=response.headers.get('Content-Disposition')||'';
    const filename=/filename="([^"]+)"/i.exec(disposition)?.[1]||`OpeVision.${extension}`;
    const url=URL.createObjectURL(blob);
    try {
      const link=document.createElement('a');
      link.href=url;
      link.download=filename;
      document.body.append(link);
      link.click();
      link.remove();
    } finally {setTimeout(()=>URL.revokeObjectURL(url),60000);}
    notify(`已开始下载 ${filename}。`,`Download started for ${filename}.`);
  } catch(error){
    notify(`导出失败。${error.message}`,`Export failed. ${error.message}`,true);
  } finally {
    ui.exporting=false;
    renderPage();
    if(ui.page==='sources'&&document.activeElement===document.body)$('#export-toggle')?.focus({preventScroll:true});
  }
}
function renderPage(){
  if(ui.page!=='trace')closeTraceMap();
  const exportFocus=document.activeElement?.closest('#export-picker')?document.activeElement.id:null;
  document.body.dataset.page=ui.page;
  const main=$('#module');
  if(!ui.data && !['sources','databases'].includes(ui.page)){
    if(ui.netError){
      main.innerHTML=header(t('供应链工作台','Supply chain workspace'))+sheet(t('数据连接','Data connection'),
        `<p class="error-text">${esc(ui.netError)}</p>${btn('refresh',t('重新连接','Retry connection'))}`);
    }else{
      main.innerHTML=`<div class="brand-loading"><img src="./brand/opevision-cover.png" alt="OpeVision · Supply Chain Analytics"><p role="status">${t('正在读取业务数据…','Loading workspace data…')}</p></div>`;
    }
    return;
  }
  const stale=ui.netError?`<div role="alert" class="notice bad">${ui.data?t('读取失败，以下为上次读取的数据。','Read failed. Showing the most recent snapshot.'):t('读取失败。','Read failed.')} ${esc(ui.netError)}</div>`:'';
  const actionNames={quote:t('编辑报价','edit quotes'),count:t('盘点','post counts'),receipt:t('收货','receive'),order:t('登记销售','record sales'),correction:t('更正销售','correct sales'),location:t('新增地点','add locations')};
  const granted=Object.keys(actionNames).filter(k=>ui.data?.write_actions?.[k]).map(k=>actionNames[k]);
  const readOnly=ui.data?.removed_sources?.length ? `<p class="notice">${t('工作台有已移除的数据库。恢复全部库后可继续录单。','Restore removed databases to resume posting.')}</p>` : externalWorkspace()&&granted.length ? `<p class="notice">${t('当前外部 API 允许写回：','Enabled remote operations: ')}${granted.join(t('、',', '))}</p>` : externalWorkspace() ? `<p class="notice">${t('外部 API 只读。切回全部本机库后可继续录单和导出。','External APIs are read-only. Restore all local databases to post records and export.')}</p>`:'';
  const pages={trace:traceView,workspace:workspaceView,sources:sourcesView,suppliers:suppliersView,sales:salesView,databases:databasesView,health:healthView,
    decisions:()=>header(t('采购决策','Procurement decisions'))+decisionNavigation(t)+filters()+'<div id="decision-panel"></div>'};
  const mapFocus=ui.page==='trace'?focusedMapControl($('#trace-map')):undefined;
  main.innerHTML=notice()+stale+readOnly+pages[ui.page]();
  if(ui.page==='sources'){
    syncExportPicker();
    if(exportFocus && (exportMenuOpen || exportFocus==='export-toggle'))document.getElementById(exportFocus)?.focus({preventScroll:true});
  }
  mountPageTools();
  if(ui.page==='trace')renderTraceMap($('#trace-map'),ui.data,{lang:ui.lang,sku:ui.sku,focus:mapFocus});
}

let healthLoading=false;

async function loadHealth(){
  if(healthLoading) return;
  healthLoading=true;
  try{
    ui.health=await api('/api/health/detail');
    ui.healthError='';
  }catch(err){
    ui.health=null;
    ui.healthError=err.message;
  }finally{
    healthLoading=false;
    if(ui.page==='health')renderPage();
  }
}

function healthView(){
  const html=[];
  html.push(header(t('健康检查','Health check'), t('数据库、演示数据与模型服务状态（只读）。','Database, demo data and model service status (read-only).'), btn('load-health',t('重新检查','Re-check'),{ico:'refresh',disabled:!!healthLoading})));
  if(healthLoading && !ui.health){
    html.push('<p class="muted">'+t('正在检查…','Checking…')+'</p>');
  } else if(ui.healthError && !ui.health){
    html.push('<p class="error-text" role="alert">'+esc(ui.healthError)+'</p>');
  } else if(ui.health){
    const health=ui.health;
    let app=measures([[t('版本','Version'), esc(health.version)],[t('服务端口','Service port'), esc(String(health.port))],[t('数据库端口','Database port'), esc(String(health.pg_port))],[t('地址','URL'), esc(health.url)],[t('工作区','Workspace'), esc(health.workspace)]]);
    if(!health.ok) app += '<p class="notice bad">'+t('有数据库不可用，见下方。','A database is unavailable, see below.')+'</p>';
    html.push(sheet(t('应用','Application'), app));

    const dbRows=health.databases.map(d=>[
      esc(d.name),
      esc(d.mode),
      tag(d.status==='ok'?t('正常','OK'):d.status, d.status==='error'),
      d.rows?Object.entries(d.rows).map(([k,v])=>esc(k)+' '+n(v)).join(', '):'—',
      d.error?esc(d.error):'—'
    ]);
    let dbContent=table([t('数据库','Database'),t('模式','Mode'),t('状态','Status'),t('行数','Rows'),t('错误','Error')], dbRows);
    dbContent += '<p class="muted">' + (health.demo_data ? tag(t('演示数据','Demo data'),true) : t('当前不是演示数据。','No demo data present.')) + '</p>';
    html.push(sheet(t('数据库','Databases'), dbContent));

    const ai=health.ai;
    let aiContent=measures([[t('模式','Mode'), esc(ai.mode)],[t('模型','Model'), esc(ai.model||'—')],[t('名称','Label'), esc(ai.label||'—')],[t('已配置密钥','Key configured'), ai.has_key?t('是','Yes'):t('否','No')]]);
    if(ai.recovery_required) aiContent += '<p class="notice bad">'+t('当前 Windows 用户无法解密已保存的模型配置。','This Windows account cannot decrypt the saved model settings.')+'</p>';
    html.push(sheet(t('AI 模型服务','AI model service'), aiContent));
  }
  return html.join('');
}

function databasesView(){
  const list=ui.connections?.sources;
  const info=[['sales','orders',t('销售单','orders')],['supply','quotes',t('报价','quotes')],['inventory','lots',t('批次','lots')]];
  return header(t('数据库管理','Databases'),t('管理工作台中可见的数据库。移除后可随时恢复。','Manage database visibility in this workspace. Removed databases can be restored.'))+
    sheet(t('工作台数据库','Workspace databases'),info.map(([id,tableName,label])=>{
      const c=list?.[id], removed=c?.removed;
      return `<div class="source-row"><span class="source-mark">${icon('database')}</span><div class="grow"><strong>${sourceLabel(id)}</strong>
        <div class="mono">supplydesk_${id}</div></div>${tag(!c?'…':removed?t('已移除','Removed'):c.mode==='api'?(c.access==='write'?t('API · 授权写回','API · write access'):t('外部只读','API · read only')):t('本机库','Local'),removed)}
        ${(!removed&&ui.data)?`<span class="muted">${n(ui.data[tableName].length)} ${label}</span>`:''}
        ${btn('open-source',t('打开','Open'),{id,disabled:!c||removed||!ui.data})}
        ${btn('change-db',removed?t('恢复','Restore'):t('移除','Remove'),{id,disabled:!c,cl:'quiet'})}</div>`;
    }).join(''))+
    sheet(t('演示数据','Demo data'),`<div class="stack"><p class="muted">${t('当前数据为演示数据（合成数据），可一键恢复到初始状态。','The current data is synthetic demo data and can be restored to its initial state with one click.')} ${ui.data?.demo_data?tag(t('演示数据','Demo data'),true):''}</p><div>${btn('reset-demo',t('重置演示数据','Reset demo data'),{cl:'secondary',disabled:!ui.data?.demo_data||writesBlocked()})}</div></div>`);
}

function actionContext(){
  const target=ui.data?.write_target;
  const {sku,data}=ui;
  const callApi=(path,method,payload,timeout,headers)=>
    api(path,method,payload,timeout,path==='/api/stock/counts'&&target?{...headers,'X-SupplyDesk-Target':target}:headers);
  return {data:ui.data,sku:ui.sku,lang:ui.lang,t,esc,api:callApi,canEdit:!writesBlocked()&&!data?.unmapped_skus?.includes(sku),canCount:!writesBlocked('count'),sheet,btn,table,tag,loc,n,clock,option,
    onSaved:()=>refresh(true), onDbChanged:connectionChanged, order:ledgerOrder,
    showLedger:id=>{ledgerOrder=id;ui.source='inventory';openPage('workspace');},
    showSale:id=>showOrder(actionContext(),id),
    sourceKey:ui.data?.source_scopes?JSON.stringify(ui.data.source_scopes):JSON.stringify(Object.entries(ui.connections?.sources||{}).map(([k,r])=>[k,r.mode,r.url,r.removed])),
    localSales:ui.connections?.sources.sales?.mode==='local'&&!ui.data?.removed_sources?.includes('sales'),
    onOrders:()=>{ui.source='sales';orderPage=0;openPage('workspace');},
    onAsk:(question,explanation,kind)=>analysisQuestion(question,explanation,kind,chatSelection(sku,data))};
}
async function loadPlanningMetrics(ctx) {
  if(!ctx.sku||ctx.data?.removed_sources?.includes('supply')||ctx.data?.unmapped_skus?.includes(ctx.sku))return null;
  const key=JSON.stringify([ctx.sourceKey,ctx.sku,ctx.data.assistant_revision]);
  if(supplierMetrics?.key!==key||Date.now()>supplierMetrics.until){
    const promise=api('/api/supplier-analysis?'+new URLSearchParams({sku:ctx.sku})).then(report=>
      report.sku===ctx.sku && report.source_scope===ctx.data.source_scopes?.supply?.id?report:null
    ).catch(()=>null);
    supplierMetrics={key,promise,until:Date.now()+15000};
  }
  return supplierMetrics.promise;
}
function chatSelection(sku=ui.sku,data=ui.data){
  const scopes=Object.fromEntries(Object.entries(data?.source_scopes||{}).map(([key,scope])=>[key,scope.id]));
  return {sku,scopes,revision:data?.assistant_revision,model:chatKey()};
}
function selectionError(selection){
  if(!selection.model||selection.model!==chatKey())
    return t('请刷新后核对回答模型，再重新提问。','Refresh to verify the response provider and ask again.');
  const current=ui.data?.source_scopes||{};
  if(ui.netError||selection.sku!==ui.sku||Object.keys(current).length!==Object.keys(selection.scopes).length||
      Object.entries(selection.scopes).some(([key,id])=>current[key]?.id!==id))
    return t('商品或数据源已变更，请核对后重新提问。','The product or data source changed. Review the selection and ask again.');
  return '';
}
async function analysisQuestion(question, explanation, kind, selection){
  if(!ui.open)await setAssistantOpen(true);
  if(ui.open&&!ui.sending)await ask(question,explanation,selection,kind);
}
async function mountSupplierRecords(host,ctx){
  const data=await loadPlanningMetrics(ctx);
  if(!host.isConnected||!data)return;
  const source=data.source==='example'?t('本机示例','Local example'):data.source==='external'?t('外部 API','External API'):t('本机实测','Local observations');
  const records=data.suppliers.map(s=>{
    const quote=ctx.data.quotes.find(q=>q.sku===ctx.sku&&q.supplier_id===s.id);
    const price=benchmarkUnitPrice(ctx.data,quote,1000);
    return [esc(s.name),esc(s.id),s.tested?n(s.tested):'—',s.pass_rate==null?'—':(100*s.pass_rate).toFixed(2)+'%',
      price==null?esc(quantityRestriction(ctx.data,quote,1000,t)||'—'):esc(quote.currency)+' '+price.toFixed(2)];
  });
  host.innerHTML=sheet(t('供应商源记录','Supplier records'),table([t('供应商','Supplier'),t('编号','ID'),t('检验件数','Inspected'),t('合格率','Pass rate'),t('千件单价','Price at 1,000')],records),
    '<small>'+source+' · '+t('近 90 天检验','90-day inspections')+'</small>');
}
function mountPageTools(){
  const ctx=actionContext();
  const panel=$('#decision-panel');
  if(panel) mountDecision(panel,ctx,(group,selection)=>{
    setDecisionGroup(group,selection);
    if(selection?.sku && (ui.data.products.some(p=>p.sku===selection.sku)||ui.data.unmapped_skus?.includes(selection.sku)))
      ui.sku=selection.sku;
    renderPage();
  });
  if($('#supplier-records'))mountSupplierRecords($('#supplier-records'),ctx);
  if($('#supplier-analysis')){
    const opts={...ctx,supplierId,tab:supplierTab,readOnly:!ctx.canEdit,
      onSupplierChange:id=>{supplierId=id;renderPage();}};
    if(supplierTab==='price')mountPriceAnalysis($('#supplier-analysis'),opts);
    else mountSupplierAnalysis($('#supplier-analysis'),opts);
  }
  const planning=$('#sales-planning');
  refreshPlanMetrics=null;
  if(planning){
    const updateMetrics=mountSalesPlanning(planning,ctx);
    refreshPlanMetrics=()=>loadPlanningMetrics(ctx).then(metrics=>{
      if(planning.isConnected)updateMetrics(metrics?.source==='example'?null:metrics);
    });
    void refreshPlanMetrics();
  }
  if($('#market-workspace'))mountMarketWorkspace($('#market-workspace'),ctx);
  if($('#market-connection'))mountMarketConnection($('#market-connection'),ctx);
  if($('#source-profiles'))mountSourceProfiles($('#source-profiles'),{...ctx,onSaved:connectionChanged});
  if($('#model-profiles'))mountModelProfiles($('#model-profiles'),{...ctx,onSaved:connectionChanged});
  if($('#inventory-audit'))mountInventoryAudit($('#inventory-audit'),ctx);
}

function chatKey(){
  return ui.aiConnection?.scope_id || '';
}
function modelLabel(){
  if(ui.aiConnection?.mode==='remote')return ui.aiConnection.label||ui.aiConnection.model;
  return ui.aiConnection?.mode==='local'?t('本地数据查询','Local data query'):t('模型配置待核对','Provider unavailable');
}
const base = $('#client-base');
let assistantOpener = '#topbar';
let resizing = false;
let desktopReady;
let overlayReason = '';
let launchMessage = '';

async function resizeDesktop(open) {
  const result = await api('/api/desktop/assistant', 'POST', {
    token: desktopToken, open, extra_css_px: 280, dpr: window.devicePixelRatio || 1
  });
  if (result.bound && windowMarker) {
    document.title = document.title.replace(windowMarker, '');
    windowMarker = '';
  }
  return result;
}

async function setAssistantOpen(open, trigger) {
  await desktopReady;
  if (resizing || open === ui.open) return;
  resizing = true;
  const baseWidth = base.getBoundingClientRect().width;
  try {
    if (open) assistantOpener = trigger?.closest('#assistant') ? '#assistant' : '#topbar';
    if (desktopToken) {
      // Keep the original width even during the native move and its resize event.
      base.style.setProperty('--base-width', baseWidth + 'px');
      let result;
      try { result = await resizeDesktop(open); }
      catch { result = {status:'unavailable', added_css_px:0}; }
      const gain = Math.max(0, Number(result.added_css_px) || 0);
      if (open && gain > 0) {
        // At fractional DPI the client and outer rectangles round independently.
        for (let frame = 0; frame < 12 && innerWidth <= baseWidth; frame++)
          await new Promise(resolve => requestAnimationFrame(resolve));
        const measured = innerWidth - baseWidth;
        base.style.setProperty('--base-width', `max(0px,100% - ${measured > 0 ? measured : gain}px)`);
      } else {
        base.style.removeProperty('--base-width');
      }
      const collapsed = parseFloat(getComputedStyle($('#app-shell')).getPropertyValue('--assistant'));
      overlayReason = open && gain + collapsed < 300 ? result.status : '';
    } else {
      overlayReason = open ? 'browser' : '';
    }
    ui.open = open;
    launchMessage = '';
    document.body.classList.toggle('chat-overlay', open && !!overlayReason);
    chrome();
    renderAI();
    if (open) {
      $('#question')?.focus({preventScroll:true});
    } else {
      const toggles = [...document.querySelectorAll('[data-act="toggle-chat"]')].filter(b => b.getClientRects().length);
      (toggles.find(b => b.closest(assistantOpener)) || toggles[0])?.focus({preventScroll:true});
    }
  } finally {
    resizing = false;
  }
}

async function launchDesktop(button) {
  button.disabled = true;
  try {
    await api('/api/desktop/launch','POST',{},15000,{'X-Requested-With':'SupplyDesk'});
    launchMessage = t('桌面窗口已打开。','Desktop window opened.');
  } catch {
    launchMessage = t('请双击项目文件夹里的 Start.cmd 启动 OpeVision。','Open Start.cmd in the project folder to launch OpeVision.');
  }
  renderAI();
}

function dockingNote() {
  if (!overlayReason) return '';
  if (overlayReason === 'browser' || ['unavailable','forbidden'].includes(overlayReason)) {
    return `<div class="dock-note">${t('桌面窗口可向右展开。','The desktop window can expand to the right.')}
      ${btn('launch-desktop',t('打开桌面版','Open desktop app'),{cl:'jump'})}
      <span role="status">${esc(launchMessage)}</span></div>`;
  }
  return `<p class="dock-note">${t('右侧空间不足。将窗口缩窄并靠左后，重新展开即可并排查看。',
    'For a side-by-side view, narrow the window, move it left, and reopen the assistant.')}</p>`;
}

function assistantSourceName(key,scope) {
  return scope.label || (key==='market' ? t('原材料行情','Material prices') : sourceLabel(key));
}
function assistantMessages(){
  const scopes=ui.data?.source_scopes || {};
  return ui.chat.map(m=>{
    const used=Object.entries(m.evidence || {});
    const changed=used.some(([key,id])=>scopes[key]?.id!==id);
    const barred=changed || (!!ui.netError && used.length>0);
    const prompt=barred && m.generatedPrompt ? t('工作台分析查询','Workspace analysis question') : m.q;
    const text=barred ? (ui.netError?t('暂时无法核对数据源，请刷新。','Cannot verify sources. Refresh the workspace.'):
      t('此回复的数据源已变更，请重新查询。','Sources for this reply have changed. Ask again.')) : m.a || t('正在查询…','Querying…');
    const tags=barred || !m.a || m.failed ? '' : used.map(([key])=>
      `<span class="pill" data-evidence-source="${esc(key)}">${esc(assistantSourceName(key,scopes[key]))}</span>`).join(' ');
    return `<div class="chat-message bubble-user">${esc(prompt)}</div>
      <div class="chat-message bubble-answer" ${m.failed?'role="alert"':''}><span class="mono">${esc(m.sku)}${m.mode?' · '+esc(m.mode==='local'?t('本地查询','Local query'):m.providerLabel):''}</span>${esc(text)}
      ${tags?`<div class="align-row"><small>${t('依据','Sources')}</small> ${tags}</div>`:''}</div>`;
  }).join('');
}
function renderAI(){
  const aside=$('#assistant');
  aside.setAttribute('aria-label',t('数据助手','Data assistant'));
  const title=`<div>${icon('assistant')}<h2>${t('数据助手','Data assistant')}</h2></div>`;
  const scopes=Object.entries(ui.data?.source_scopes || {}).map(([key,scope])=>
    `<span>${icon('database')} ${esc(assistantSourceName(key,scope))}</span>`).join('');
  if(!ui.open){
    aside.innerHTML=`<div class="ai-ready"><div class="ai-heading">${title}</div><div class="ai-ready-content">
      <div><div class="muted">${t('回答方式','Response provider')}</div><strong>${esc(modelLabel())}</strong></div>
      <div><div class="muted">${t('只读数据源','Read-only sources')}</div><div class="ai-dbs">${scopes}</div></div>
      ${btn('toggle-chat',t('展开对话','Open chat'),{ico:'panel',disabled:!ui.data})}</div></div>
      <button type="button" class="ai-rail" data-act="toggle-chat" aria-label="${t('展开数据助手','Open data assistant')}" ${ui.data?'':'disabled'}>${icon('assistant')}<span>${t('助手','Ask')}</span></button>`;
    return;
  }
  const prompts=[t('销供存概况','Summarise this product'),t('补货建议是多少？','What is the replenishment plan?'),t('比较采购报价','Compare purchase quotes'),t('有哪些供应商？','Which suppliers are available?'),t('库存还有多少？','How much inventory is available?'),t('最近的已出库订单发给了谁？','Where did the latest shipped orders go?')];
  aside.innerHTML=`<div class="ai-heading">${title}<button class="quiet" type="button" data-act="toggle-chat" aria-label="${t('收起助手','Collapse assistant')}" title="${t('收起助手','Collapse assistant')}">${icon('panel')}</button></div>
    <div class="ai-body">${dockingNote()}<details><summary>${t('已绑定的业务数据源','Connected business sources')}</summary><div class="ai-dbs">${scopes}</div></details><div class="align-row"><strong>${esc(modelLabel())}</strong>${tag(t('只读','Read only'))}</div>
    <div class="muted">${esc(ui.sku)} · ${esc(product()?.name||'')}</div>
    <div class="ideas">${prompts.map(q=>btn('quick-question',q,{id:q,disabled:!ui.data||!chatKey()||ui.sending})).join('')}</div>
    <div class="chat" id="conversation" aria-live="polite">${assistantMessages()}</div>
    <form id="chat-form" class="chat-form"><label for="question">${t('询问当前产品','Ask about this product')}</label><textarea id="question" maxlength="500" placeholder="${t('例如：主仓还剩多少件？','e.g. How much stock remains?')}" rows="2">${esc(ui.draft)}</textarea><button type="submit" class="primary" ${ui.sending||!ui.draft.trim()||!ui.data||!chatKey()?'disabled':''}>${t('发送','Send')}</button></form></div>`;
  const chat=$('#conversation'); if(chat)chat.scrollTop=chat.scrollHeight;
}
async function api(path,method='GET',payload,timeout=15000,headers={}){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeout);
  try {
    const response=await fetch(path,{method,cache:'no-store',headers:payload?{'Content-Type':'application/json',...headers}:headers,body:payload?JSON.stringify(payload):undefined,signal:controller.signal});
    const result=await response.json().catch(()=>null);
    if(!response.ok){
      const detail=result?.detail;
      const msg=typeof detail==='string'?detail:Array.isArray(detail)?detail.map(e=>`${(e.loc||[]).slice(1).join('.')||'input'} · ${e.msg}`).join(', '):result?.error||`HTTP ${response.status}`;
      const err=new Error(msg);err.status=response.status;throw err;
    }
    if(!result)throw new Error(t('服务返回了空响应。','The service returned an empty response.'));
    return result;
  }catch(err){
    if(err.name==='AbortError')throw new Error(t('请求超时，可稍后重试。','The request timed out. You can retry.'));
    throw err;
  }finally{clearTimeout(timer);}
}
let readingState=false;
async function refresh(force=false){
  if(readingState&&!force)return;
  readingState=true;
  const generation=++ui.generation;
  try{
    const data=await api('/api/state');
    for(const key of ['products','locations','quotes','receipts','lots','balances','orders','allocations']){
      if(!Array.isArray(data[key]))throw new Error(t('数据源格式错误','Invalid source data')+` (${key})`);
    }
    if(generation!==ui.generation)return;
    if(['sales','inventory'].some(key=>ui.data?.source_scopes?.[key]?.id!==data.source_scopes?.[key]?.id)){
      lastSale='';ledgerOrder='';
      if($('#editor[open] [data-stock-detail]'))$('#editor').close();
    }
    const hkDate=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
    const stamp=hkDate+JSON.stringify(data), changed=ui.stamp!==stamp||!!ui.netError||force;
    ui.netError='';ui.stamp=stamp;ui.data=data;ui.readAt=new Date().toISOString();
    if(!data.products.some(p=>p.sku===ui.sku)&&!data.unmapped_skus?.includes(ui.sku))
      ui.sku=data.products[0]?.sku||data.unmapped_skus?.[0]||'';
    if(changed){chrome();renderPage(); if(!ui.open||!$('#conversation')||!ui.sending)renderAI();
      else $('#conversation').innerHTML=assistantMessages();}
    else if(refreshPlanMetrics)void refreshPlanMetrics();
    status();
  }catch(err){
    if(generation!==ui.generation)return;
    const changed=ui.netError!==err.message;ui.netError=err.message;status();
    if(changed||force){renderPage(); if($('#conversation'))$('#conversation').innerHTML=assistantMessages();}
  }finally{
    if(generation===ui.generation)readingState=false;
  }
}
async function ask(question,explanation='',selection=chatSelection(),kind=''){
  const q=question.trim();if(!q||ui.sending||!ui.sku)return;
  const error=selectionError(selection);
  if(error){
    notify(error,error,true);
    renderPage();
    return;
  }
  const expected=selection.scopes;
  const message={sku:selection.sku,q,a:'',mode:'',providerLabel:modelLabel(),evidence:expected,generatedPrompt:!!explanation};
  ui.chat.push(message);ui.chat=ui.chat.slice(-15);ui.draft='';ui.sending=true;renderAI();
  try{
    const ctx=actionContext();
    const pricing=/比较.*报?价|对比.*报?价|compare.*(price|quote)/i.test(q);
    const planning=/补货|replenish|restock/i.test(q);
    const stats=/贝叶斯|统计分析|回归|bayes|regression|welch|[zt][- ]?(检验|test)|statistical analysis/i.test(q);
    if(!explanation){
      if(stats){
        kind='supplier';
        explanation=await getSupplierExplanation({...ctx,supplierId},q);
      }else if(planning){
        kind='planning';
        explanation=getSalesPlanningExplanation({...ctx,supplierAnalysis:await loadPlanningMetrics(ctx)});
      }else if(pricing){
        kind='price';
        explanation=getPriceExplanation({...ctx,supplierId});
      }
    }
    const stale=selectionError(selection);
    if(stale)throw new Error(stale);
    const result=await api('/api/assistant','POST',{question:q,sku:message.sku,lang:ctx.lang,
      analysis:String(explanation||'').slice(0,5000),expected_scopes:expected,expected_model:selection.model,
      analysis_kind:kind,expected_revision:selection.revision},55000);
    message.a=result.text;message.mode=result.mode;message.evidence=result.evidence || expected;
  }
  catch(err){message.a=err.message;message.failed=true;}
  finally{ui.sending=false;renderAI();}
}
function locations(kind){return ui.data.locations.filter(x=>kind.includes(x.kind));}
function openForm(kind,id=''){
  if(ui.writing||writesBlocked(kind))return;
  const sourceOrder=kind==='correct'?rows('orders').find(o=>o.id===id):null;
  const sourceQuote=kind==='quote'?rows('quotes').find(q=>q.supplier_id===id):null;
  if(kind==='correct'&&(!sourceOrder||sourceOrder.status!=='shipped'||sourceOrder.qty<=1))return;
  if(kind==='quote'&&!sourceQuote)return;
  ui.editor={kind,id,order:sourceOrder,quote:sourceQuote,sku:ui.sku,target:ui.data.write_target};
  const locSelect=(name,label,kinds)=>`<label>${esc(label)}<select required name="${name}">${locations(kinds).map(l=>option(l.id,`${l.name} · ${l.id}`,null)).join('')}</select></label>`;
  const quantity=(val,max)=>`<label>${t('数量','Quantity')} · ${esc(units())}<input required name="qty" type="number" min="1" ${max?`max="${max}"`:''} step="1" value="${esc(val)}"></label>`;
  const skuField=`<div class="full"><span class="mono">${esc(ui.sku)}</span> · ${esc(product()?.name)}</div><input type="hidden" name="sku" value="${esc(ui.sku)}">`;
  let fields='',title,save;
  if(kind==='location'){
    title=t('新增地点','Add location');save=t('保存地点','Save location');
    const kinds=[['supplier',t('供应商发货点','Supplier site')],['warehouse',t('仓库','Warehouse')],['customer',t('客户收货点','Customer site')],['distribution',t('二级分发点','Distribution point')]];
    fields=`<label>${t('地点编号','Location ID')}<input required name="id" autocomplete="off" maxlength="40" placeholder="WH-03"></label>
      <label>${t('用途','Site type')}<select required name="kind">${kinds.map(([k,label])=>option(k,label,'warehouse')).join('')}</select></label>
      <label class="full">${t('地点名称','Location name')}<input required name="name" maxlength="100" autocomplete="off"></label>
      <label>${t('经度 · 可选','Longitude · optional')}<input type="number" name="lon" min="-180" max="180" step="any" placeholder="114.1348"></label>
      <label>${t('纬度 · 可选','Latitude · optional')}<input type="number" name="lat" min="-90" max="90" step="any" placeholder="22.3577"></label>
      <p class="muted full">${t('坐标采用 WGS 84 十进制度，可同时留空。有坐标的收发货地点可在全球地图上定位。','Use WGS 84 decimal degrees, or leave both fields blank. Locations with coordinates can be mapped worldwide when receipts or shipments use them.')}</p>`;
  }else if(kind==='receipt'){
    title=t('登记批次收货','Receive stock lot');save=t('确认入库','Post receipt');
    fields=skuField+locSelect('supplier_id',t('发货供应商','Origin supplier'),['supplier'])+locSelect('warehouse_id',t('收货仓库','Receiving warehouse'),['warehouse'])+quantity(10);
  }else if(kind==='order'){
    title=t('登记销售单','Record sales order');save=t('提交销售单','Submit order');
    fields=skuField+locSelect('warehouse_id',t('发货仓库','Origin warehouse'),['warehouse'])+locSelect('destination_id',t('客户 / 二级分发点','Customer / distribution point'),['customer','distribution'])+quantity(10)+
      `<label>${t('拣货方式','Picking method')}<select name="pick_mode"><option value="fifo">${t('先进先出','FIFO')}</option><option value="manual">${t('指定实际批次','Choose actual lots')}</option></select></label><div class="full" id="pick-options"></div><p class="full muted" id="projected-stock"></p>`;
  }else if(kind==='correct'){
    title=t('更正已出库数量','Correct shipped quantity');save=t('保存更正','Save correction');
    fields=skuField+`<div class="full muted">${esc(id)} · ${t('当前已出库','Currently shipped')} ${n(sourceOrder.qty)} · ${t('差额退回原拣货批次。','The difference returns to the original lots.')}</div>`+
      quantity(sourceOrder.qty-1,sourceOrder.qty-1)+`<label class="full">${t('更正原因','Reason')}<textarea name="reason" required maxlength="120" rows="2"></textarea></label>`;
  }else{
    title=t('编辑供应商报价','Edit supplier quote');save=t('保存报价','Save quote');
    fields=skuField+`<div class="full">${esc(loc(sourceQuote.supplier_id))} · ${esc(sourceQuote.supplier_id)}</div><label>${t('单价','Unit price')} · ${esc(sourceQuote.currency)}<input type="number" name="unit_price" required step="0.01" min="0.01" value="${Number(sourceQuote.unit_price).toFixed(2)}"></label>`;
  }
  $('#editor-body').innerHTML=`<div class="dialog-head"><h2 id="editor-title">${title}</h2>${btn('close-modal','×',{cl:'quiet',extra:`aria-label="${t('关闭','Close')}"`})}</div>
    <form id="entry-form"><div class="form-fields">${fields}</div><p class="error-text" id="form-error" role="alert"></p><div class="dialog-actions">${btn('close-modal',t('取消','Cancel'))}<button type="submit" class="primary">${save}</button></div></form>`;
  if(kind==='order'){renderPicks();updateStockPreview();}
  $('#editor').showModal();
}
function updateStockPreview(){
  const form=$('#entry-form'), output=$('#projected-stock');
  if(!form||!output)return;
  const balance=rows('balances').find(b=>b.warehouse_id===form.elements.warehouse_id.value)?.qty||0;
  const qty=Number(form.elements.qty.value);
  output.textContent=t('预计仓库现有量','Projected warehouse balance')+' · '+n(balance)+' → '+n(qty<=balance&&!ui.data.posting_paused?balance-qty:balance)+(qty>balance||ui.data.posting_paused?' · '+t('待出库','Pending'):'');
}
function renderPicks(){
  const form=$('#entry-form'), dest=$('#pick-options');
  if(!form||!dest)return;
  const key=form.elements.warehouse_id.value,available=rows('lots').filter(l=>l.warehouse_id===key&&l.remaining_qty>0);
  const count=sum(available,'remaining_qty');
  dest.innerHTML=`<div class="muted">${t('当前可拣库存','Available stock')} · ${n(count)} ${esc(units())}</div>`;
  const manual=form.elements.pick_mode.value==='manual';
  if(!manual)return;
  dest.insertAdjacentHTML('beforeend','<p class="muted">'+t('登记后按所选批次整单出库。待出库单不预留库存，可在库存工作区重选批次。','Stock is allocated at posting. Pending orders do not reserve units. You can reassign their lots in the inventory workspace.')+'</p>');
  if(!available.length){dest.insertAdjacentHTML('beforeend',`<p class="muted">${t('该仓目前没有可拣批次。','No available lots in this warehouse.')}</p>`);return;}
  dest.insertAdjacentHTML('beforeend',table([t('批次','Lot'),t('供应商','Supplier'),t('余量','Available'),t('拣货量','Pick qty')],available.map(l=>[ref(l.lot_id),esc(loc(l.supplier_id)),n(l.remaining_qty),
    `<input aria-label="${esc(t('拣货量','Pick quantity')+' '+l.lot_id)}" data-pick="${esc(l.lot_id)}" type="number" min="0" max="${esc(l.remaining_qty)}" step="1" value="0" style="width:75px">`])));
}
function closeForm(){if(ui.writing)return;$('#editor').close();}

const pendingKeys=new Map();
try{for(const [k,v] of JSON.parse(sessionStorage.getItem('sd.pending-writes')||'[]'))pendingKeys.set(k,v);}catch{}
function saveKeys(){try{sessionStorage.setItem('sd.pending-writes',JSON.stringify([...pendingKeys]));}catch{}}
function requestKey(key){
  if(!pendingKeys.has(key)){pendingKeys.set(key,crypto.randomUUID());saveKeys();}
  return pendingKeys.get(key);
}
function releaseKey(key){pendingKeys.delete(key);saveKeys();}
async function submitForm(form){
  if(ui.writing||!ui.editor||writesBlocked(ui.editor.kind))return;
  const e=ui.editor, fields=new FormData(form);let payload,path,method='POST';
  const qty=Number(fields.get('qty')),warehouse_id=fields.get('warehouse_id');
  if(e.kind==='location'){
    path='/api/locations';
    const id=String(fields.get('id')).trim(),name=String(fields.get('name')).trim();
    const lon=String(fields.get('lon')||'').trim(),lat=String(fields.get('lat')||'').trim();
    if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(id)){
      $('#form-error').textContent=t('编号以字母或数字开头，可包含字母、数字、连接号和下划线。','Start the ID with a letter or digit. Use letters, digits, hyphens and underscores.');return;
    }
    if(!name){$('#form-error').textContent=t('请输入地点名称。','Enter a location name.');return;}
    if(Boolean(lon)!==Boolean(lat)){$('#form-error').textContent=t('请同时填写经度和纬度，或同时留空。','Enter both longitude and latitude, or leave both blank.');return;}
    payload={id,name,kind:fields.get('kind'),lon:lon?Number(lon):null,lat:lat?Number(lat):null};
  }else if(e.kind==='order'){
    path='/api/orders';payload={sku:e.sku,warehouse_id,destination_id:fields.get('destination_id'),qty};
    if(fields.get('pick_mode')==='manual'){
      const picks=[...form.querySelectorAll('[data-pick]')].map(el=>({lot_id:el.dataset.pick,qty:Number(el.value)})).filter(p=>p.qty>0);
      if(!picks.length||sum(picks,'qty')!==qty){$('#form-error').textContent=t('各批次的拣货量之和必须等于销售数量。','The selected lot quantities must add up to the order quantity.');return;}
      payload.picks=picks;
    }
  }else if(e.kind==='receipt'){
    path='/api/receipts';payload={sku:e.sku,supplier_id:fields.get('supplier_id'),warehouse_id,qty};
  }else if(e.kind==='correct'){
    path=`/api/orders/${encodeURIComponent(e.id)}/correct`;payload={qty,reason:String(fields.get('reason')||'').trim(),revision:e.order.revision};
    if(!payload.reason){$('#form-error').textContent=t('请填写更正原因。','Enter a correction reason.');return;}
  }else{
    path='/api/quotes';method='PUT';payload={sku:e.sku,supplier_id:e.id,unit_price:Number(fields.get('unit_price')),previous_price:e.quote.unit_price_exact??Number(e.quote.unit_price),previous_currency:e.quote.currency};
  }
  const key=JSON.stringify([e.target||'local',path,payload]);
  if(method==='POST'&&e.kind!=='location')payload.request_id=requestKey(key);
  ui.writing=true;
  const controls=[...form.elements].filter(el=>!el.disabled);
  controls.forEach(el=>{el.disabled=true;});$('#form-error').textContent='';
  try{
    const result=await api(path,method,payload,30000,e.target?{'X-SupplyDesk-Target':e.target}:{});
    releaseKey(key);
    await refresh(true);
    const affected=String(result.id||e.id||'');
    if(e.kind==='order'){
      lastSale=affected;
      const saved=ui.data?.orders.find(o=>o.id===affected);
      if(saved?.status==='shipped')notify(`销售单 ${affected} 已出库，可在地图中查看实际批次。`,`Sales order ${affected} shipped. View its lot allocation on the map.`);
      else if(saved?.reason==='shortage')notify(`销售单 ${affected} 已登记，库存不足，等待整单出库。`,`Order ${affected} saved. Insufficient stock for the full shipment.`);
      else notify(`销售单 ${affected} 已登记。`,`Sales order ${affected} recorded.`);
    }else if(e.kind==='location')notify(`地点 ${payload.id} 已保存，可在相应用途的收发单中选择。`,`Location ${payload.id} saved. It can now be selected on the corresponding receipt or sales order.`);
    else if(e.kind==='receipt')notify(`收货单 ${affected} 已登记。`,`Receipt ${affected} recorded.`);
    else if(e.kind==='correct')notify(`销售单 ${e.id} 的更正已登记。`,`Correction recorded for order ${e.id}.`);
    else notify(`报价已保存 · ${e.quote.currency} ${payload.unit_price.toFixed(2)}`,`Quote saved · ${e.quote.currency} ${payload.unit_price.toFixed(2)}`);
    ui.editor=null; $('#editor').close(); renderPage();
  }catch(err){
    // A transport failure may arrive after commit. Keep the same key and body when retrying.
    if(err.status&&err.status>=400&&err.status<500)releaseKey(key);
    $('#form-error').textContent=err.status?err.message:t('暂未收到确认。保留相同内容重试，可重新取得同一笔业务的结果。','Confirmation unavailable. Retry the same values to recover this submission.')+' '+err.message;
  }finally{
    ui.writing=false;
    controls.forEach(el=>{el.disabled=false;});
  }
}
function openPage(key){
  exportMenuOpen=false;
  if(!pageDefs[key])return;
  if(key==='sales')supplierMetrics=null;
  ui.page=key;ui.notice=null;chrome();renderPage();$('#workspace').scrollTop=0;
  if(key==='sources'||key==='databases')void loadConnectionSettings();
  if(key==='health')void loadHealth();
}
function updateLanguage(){
  ui.lang=ui.lang==='zh'?'en':'zh';try{localStorage.setItem('sd.language',ui.lang);}catch{}
  chrome();renderPage();renderAI();
}
document.addEventListener('click',e=>{
  if(exportMenuOpen&&!e.target.closest('#export-picker')){
    exportMenuOpen=false;
    syncExportPicker();
  }
  const target=e.target.closest('button');
  if(!target||target.disabled)return;
  if(target.matches('#navigation [data-page]')){openPage(target.dataset.page);return;}
  const {act,id}=target.dataset;
  switch(act){
    case 'supplier-tab':supplierTab=id;renderPage();break;
    case 'analyze-suppliers':openPage('suppliers');break;
    case 'manage-dbs':openPage('databases');break;
    case 'change-db':showRemoval(actionContext(),id,!!ui.connections?.sources[id]?.removed);break;
    case 'stock-count':showStockCount(actionContext());break;
    case 'order-detail':showOrder(actionContext(),id);break;
    case 'order-ledger':actionContext().showLedger(id);break;
    case 'orders-page':orderPage+=Number(id);renderPage();break;
    case 'language': updateLanguage();break;
    case 'refresh': void refresh(true);void loadConnectionSettings();break;
    case 'load-health': void loadHealth();break;
    case 'reload-connections':void loadConnectionSettings();break;
    case 'configure-connection':
      if(ui.writing||(!ui.connections&&!ui.aiConnection))return;
      openConnectionEditor({kind:id,sources:ui.connections?.sources,ai:ui.aiConnection?.recovery_required?null:ui.aiConnection,t,esc,sourceLabel,api,
        setBusy:value=>{ui.writing=value;if(ui.page==='sources')renderPage();},onSaved:connectionChanged,onConflict:loadConnectionSettings});
      break;
    case 'restore-connection':void restoreConnection(id);break;
    case 'forget-ai':void restoreConnection('ai',true);break;
    case 'recover-ai':
      if(window.confirm(t('清除所有旧模型配置和密钥？之后需重新填写。','Clear all saved model settings and keys? You will need to enter them again.')))void restoreConnection('ai',true,true);
      break;
    case 'reset-demo': {
      if(!ui.data?.demo_data||writesBlocked())break;
      if(!window.confirm(t('将删除所有演示数据并恢复到初始状态。您自己录入的数据不会被删除。确定继续吗？','This deletes all demo data and restores the initial state. Data you entered yourself will not be deleted. Continue?')))break;
      (async()=>{
        try{
          const result=await api('/api/demo/reset','POST');
          await refresh(true);
          const c=result.counts||{};
          notify(`演示数据已重置：采购单 ${c.purchase_lines??0} 行、批次 ${c.lots??0} 个、销售单 ${c.orders??0} 个、报价 ${c.quotes??0} 个。`,`Demo data reset: ${c.purchase_lines??0} purchase lines, ${c.lots??0} lots, ${c.orders??0} orders, ${c.quotes??0} quotes.`);
          renderPage();
        }catch(err){
          notify(t('重置失败：','Reset failed: ')+err.message,'Reset failed: '+err.message,true);
          renderPage();
        }
      })();
      break;
    }
    case 'toggle-export-menu':exportMenuOpen=!exportMenuOpen;syncExportPicker();break;
    case 'export-databases':void exportDatabases();break;
    case 'dismiss':ui.notice=null;renderPage();break;
    case 'location':case 'receipt':case 'order':case 'correct':case 'quote':openForm(act,id);break;
    case 'import-quotes':{
      if(writesBlocked())return;
      const header={'X-SupplyDesk-Target':ui.data.write_target};
      openQuoteImport({suppliers:locations(['supplier']), t, esc,
        api:(path,method,payload,timeout)=>api(path,method,payload,timeout,header),setBusy:value=>{ui.writing=value;},
        onSuccess:async c=>{
          await refresh(true);
          notify(`报价已导入：新增 ${c.insert}，更新 ${c.update}，相同 ${c.unchanged}。`,`Quotes imported: ${c.insert} new, ${c.update} updated, ${c.unchanged} unchanged.`);
          renderPage();
        }});
      break;
    }
    case 'close-modal':closeForm();break;
    case 'open-source':ui.source=id;openPage('workspace');break;
    case 'show-trace':openPage('trace');break;
    case 'toggle-chat':setAssistantOpen(!ui.open,target);break;
    case 'launch-desktop':void launchDesktop(target);break;
    case 'quick-question': void ask(id);break;
  }
});
document.addEventListener('change',e=>{
  if(e.target.id==='export-all'||e.target.matches('[data-export-source]')){
    const keys=e.target.id==='export-all'?exportSources:[e.target.dataset.exportSource];
    for(const key of keys){
      if(e.target.checked)selectedExports.add(key);
      else selectedExports.delete(key);
    }
    syncExportPicker();
  }
  if(e.target.id==='export-format')ui.exportFormat=e.target.value;
  if(e.target.id==='analysis-vendor'){supplierId=e.target.value;renderPage();}
  if(e.target.id==='sku'){
    orderPage=0;ledgerOrder='';
    clearDecisionSelection();
    ui.sku=e.target.value;ui.notice=null;renderPage();renderAI();$('#sku')?.focus({preventScroll:true});
  }
  if(e.target.id==='source'){ui.source=e.target.value;ui.notice=null;renderPage();$('#source')?.focus({preventScroll:true});}
  if(e.target.matches('#entry-form [name=warehouse_id],#entry-form [name=pick_mode]')){renderPicks();updateStockPreview();}
});
document.addEventListener('input',e=>{
  if(e.target.matches('#entry-form [name=qty]'))updateStockPreview();
  if(e.target.id==='question'){ui.draft=e.target.value;$('#chat-form [type=submit]').disabled=!ui.draft.trim()||ui.sending||!ui.data||!chatKey();}
});
document.addEventListener('submit',e=>{
  if(e.target.matches('#entry-form')){e.preventDefault();void submitForm(e.target);}
  if(e.target.matches('#chat-form')){e.preventDefault();void ask(ui.draft);}
});
$('#editor').addEventListener('close',()=>{if(!$('#editor').open)ui.editor=null;});
$('#editor').addEventListener('cancel',e=>{if(ui.writing)e.preventDefault();});
document.addEventListener('focusin',e=>{
  if(exportMenuOpen&&!e.target.closest('#export-picker')){
    exportMenuOpen=false;
    syncExportPicker();
  }
});
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&exportMenuOpen){
    e.preventDefault();exportMenuOpen=false;syncExportPicker();$('#export-toggle')?.focus();return;
  }
  if(e.target.id==='question'&&e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();void ask(ui.draft);}
  if(e.key==='Escape'&&ui.open&&!$('#editor').open){
    setAssistantOpen(false);
  }
});
chrome();renderPage();renderAI();
// Bind the HWND while the launch marker is visible, and start collapsed on reload.
if (desktopToken) {
  desktopReady = resizeDesktop(false).catch(() => {});
}
void refresh(true);void loadConnectionSettings();
setInterval(()=>{
  if(!document.hidden&&!ui.writing&&!$('#editor').open&&document.activeElement?.id!=='question')void refresh();
},8000);

