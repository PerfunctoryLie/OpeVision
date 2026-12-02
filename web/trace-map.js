import { createGlobe, fitGlobe, MAX_GLOBE_ZOOM } from './trace-globe.js';
import { bindGlobeNavigation } from './globe-navigation.js';
import { SatelliteView } from './satellite-view.js';

const views = new Map();
let activeMount;
const filterKinds={warehouse:['warehouse'],supplier:['supplier'],destination:['customer','distribution']};
const filterKeys=Object.keys(filterKinds);

function html(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);
}
function routeId(type, start, end) {
  return JSON.stringify([type, start, end]);
}
// Remember the business identifier: route indices can change when new receipts arrive.
export function focusedMapControl(root) {
  const current=document.activeElement;
  if (!root?.contains(current)) return;
  if (current.hasAttribute('data-tm-option')) {
    return '[data-tm-option="'+CSS.escape(current.dataset.tmOption)+'"][value="'+CSS.escape(current.value)+'"]';
  }
  if (current.hasAttribute('data-tm-map')) return '[data-tm-map]';
  if (current.hasAttribute('data-tm-image-key')) return '[data-tm-image-key]';
  for (const attr of ['data-tm-basemap','data-tm-camera','data-tm-pin','data-tm-route','data-tm-filter','data-tm-all']) {
    if (current.hasAttribute(attr)) return '['+attr+'="'+CSS.escape(current.getAttribute(attr))+'"]';
  }
  if (current.hasAttribute('data-tm-action')) {
    return '[data-tm-action="'+CSS.escape(current.dataset.tmAction)+'"][data-id="'+CSS.escape(current.dataset.id)+'"]';
  }
}
function asNumber(value) {
  return value === null || value === undefined || value === '' ? NaN : Number(value);
}
function coordinate(place) {
  if (!place) return null;
  const lon = asNumber(place.lon), lat = asNumber(place.lat);
  return Number.isFinite(lon) && Math.abs(lon) <= 180 && Number.isFinite(lat) && Math.abs(lat) <= 90 ? [lon, lat] : null;
}
function movementLabel(lang, zh, en) { return lang === 'en' ? en : zh; }
function summarize(data, sku, filters, selected) {
  const matches = row => row.sku === sku &&
    (filters.supplier===null || filters.supplier.has(row.supplier_id)) &&
    (filters.warehouse===null || filters.warehouse.has(row.warehouse_id));
  const allocations = data.allocations.filter(row => matches(row) && Number(row.qty) > 0 &&
    (filters.destination===null || filters.destination.has(row.destination_id)));
  const sentReceipts = new Set(allocations.map(row => row.receipt_id));
  const receipts = data.receipts.filter(row => matches(row) && (filters.destination===null || sentReceipts.has(row.id)));
  const edges = new Map();
  function add(type, start, end, qty) {
    const key = routeId(type, start, end);
    if (!edges.has(key)) edges.set(key, { key, type, start, end, qty: 0 });
    edges.get(key).qty += Number(qty);
  }
  for (const r of receipts) add('in', r.supplier_id, r.warehouse_id, r.qty);
  for (const a of allocations) add('out', a.warehouse_id, a.destination_id, a.qty);

  let detailAllocations = allocations, detailReceipts = receipts;
  const edge = selected?.type === 'edge' ? edges.get(selected.id) : null;
  if (edge?.type === 'in') {
    detailReceipts = receipts.filter(r => r.supplier_id === edge.start && r.warehouse_id === edge.end);
    detailAllocations = allocations.filter(a => a.supplier_id === edge.start && a.warehouse_id === edge.end);
  } else if (selected?.type === 'receipt') {
    detailReceipts = receipts.filter(r => r.id === selected.id);
    detailAllocations = allocations.filter(a => a.receipt_id === selected.id);
  } else if (edge?.type === 'out' || selected?.type === 'order') {
    detailAllocations = allocations.filter(a => edge ? a.warehouse_id === edge.start && a.destination_id === edge.end : a.order_id === selected.id);
    const ids = new Set(detailAllocations.map(a => a.receipt_id));
    detailReceipts = receipts.filter(r => ids.has(r.id));
  }
  const highlighted = new Map();
  function emphasize(key,qty) { highlighted.set(key,(highlighted.get(key)||0)+Number(qty)); }
  for (const r of detailReceipts) emphasize(routeId('in', r.supplier_id, r.warehouse_id),r.qty);
  for (const a of detailAllocations) emphasize(routeId('out', a.warehouse_id, a.destination_id),a.qty);
  return { edges: Array.from(edges.values()), detailReceipts, detailAllocations, highlighted, edge };
}

const glyphs = {
  supplier:'<circle r="6.3"/>', warehouse:'<rect x="-7" y="-7" width="14" height="14" rx="2"/>',
  customer:'<path d="M0 -7.4 L7.4 0 L0 7.4 L-7.4 0 Z"/>', distribution:'<path d="M0 -8 L8 6 L-8 6 Z"/>'
};
function placeText(markers,width,height,zoom) {
  const font=width>=465?11:10, boxes=markers.map(m=>[m.x-9,m.y-9,m.x+9,m.y+9]);
  const overlaps=(a,b)=>a[0]<b[2]&&a[2]>b[0]&&a[1]<b[3]&&a[3]>b[1];
  let output='';
  for (const m of markers) {
    // Neighbouring warehouses can occupy the same pixel in a world view.
    if(zoom<12 && markers.some(other=>other!==m && Math.hypot(other.x-m.x,other.y-m.y)<15))continue;
    const labels=width>=430?[m.name,m.id]:[m.id];
    let placed=false;
    for (const label of labels) {
      const w=[...label].reduce((a,c)=>a+(c.codePointAt(0)>255?font:font*0.64),0)+8;
      for (const [x,y] of [[m.x+11,m.y-9],[m.x-w-11,m.y-9],[m.x-w/2,m.y-28],[m.x-w/2,m.y+12],[m.x+11,m.y+2]]) {
        const rectangle=[x,y,x+w,y+18];
        if (x<2||y<17||rectangle[2]>width-2||rectangle[3]>height-22||boxes.some(b=>overlaps(b,rectangle))) continue;
        boxes.push(rectangle);
        output+='<g class="tm-place-label"><rect x="'+x+'" y="'+y+'" width="'+w+'" height="17" rx="4"/><text x="'+(x+4)+'" y="'+(y+12)+'" font-size="'+font+'">'+html(label)+'</text></g>';
        placed=true;
        break;
      }
      if (placed) break;
    }
  }
  return output;
}

class TraceMap {
  constructor(root, prefs, openFilter) {
    this.openFilter=openFilter;
    this.root=root; this.prefs=prefs;
    root.classList.add('tm-root');
    this.onClick=this.handleClick.bind(this);
    this.onChange=this.handleChange.bind(this);
    this.onOutside=e=>{
      if(this.openFilter && !this.root.querySelector('[data-tm-picker="'+this.openFilter+'"]')?.contains(e.target))this.setOpenFilter(null);
    };
    this.onKey=e=>{
      if(e.key==='Escape' && this.openFilter){
        e.preventDefault();e.stopPropagation();
        const trigger=this.root.querySelector('[data-tm-filter="'+this.openFilter+'"]');
        this.setOpenFilter(null);trigger.focus();return;
      }
      if (e.target.closest('svg [role="button"]') && ['Enter',' '].includes(e.key)) { e.preventDefault(); this.handleClick(e); }
    };
    document.addEventListener('pointerdown',this.onOutside);
    document.addEventListener('focusin',this.onOutside);
    root.addEventListener('click',this.onClick);
    root.addEventListener('change',this.onChange);
    root.addEventListener('keydown',this.onKey);
    this.observer=new ResizeObserver(()=>this.draw(true));
    this.observer.observe(root);
  }
  destroy() {
    this.observer.disconnect();
    this.navigation?.destroy();
    this.imagery?.destroy();
    cancelAnimationFrame(this.frame);
    document.removeEventListener('pointerdown',this.onOutside);
    document.removeEventListener('focusin',this.onOutside);
    this.root.removeEventListener('click',this.onClick);
    this.root.removeEventListener('change',this.onChange);
    this.root.removeEventListener('keydown',this.onKey);
  }
  t(zh,en) { return movementLabel(this.lang,zh,en); }
  name(id) { return this.places.get(id)?.name || id; }
  num(value) { return Number(value).toLocaleString(this.lang==='en'?'en-GB':'zh-HK'); }
  update(data,{lang='zh',sku='',focus}={},imageryDraft) {
    this.lang=lang; this.sku=sku; this.data=data;
    this.places=new Map(data.locations.map(node=>[node.id,node]));
    this.unit=data.products.find(p=>p.sku===sku)?.unit||'';
    if (this.unit==='件' && lang==='en') this.unit='units';
    this.choices={};
    for(const key of filterKeys){
      const choices=new Map(data.locations.filter(node=>filterKinds[key].includes(node.kind)).map(node=>[node.id,node.name]));
      // External snapshots can carry movement IDs without matching catalogue entries.
      const addMissing=row=>{
        const id=row[key+'_id'];
        if(id && row.sku===sku && !choices.has(id))choices.set(id,id);
      };
      data.allocations.forEach(addMissing);
      if(key!=='destination')data.receipts.forEach(addMissing);
      this.choices[key]=choices;
      if(this.prefs[key]!==null){
        const picked=new Set([...this.prefs[key]].filter(id=>choices.has(id)));
        this.prefs[key]=picked.size>0 && picked.size===choices.size?null:picked;
      }
    }
    const picker=(key,label)=>{
      const choices=this.choices[key];
      const options=[...choices].map(([id,name])=>'<label><input type="checkbox" data-tm-option="'+key+'" value="'+html(id)+'"><span>'+html(name)+'</span></label>').join('');
      return '<div class="tm-picker" data-tm-picker="'+key+'"><label class="tm-filter-label" id="tm-label-'+key+'" for="tm-trigger-'+key+'">'+label+'</label>'+
        '<button class="secondary tm-filter-trigger" type="button" id="tm-trigger-'+key+'" data-tm-filter="'+key+'" aria-controls="tm-menu-'+key+'" aria-labelledby="tm-label-'+key+' tm-summary-'+key+'"'+(choices.size?'':' disabled')+'>'+
        '<span class="tm-filter-summary" id="tm-summary-'+key+'"></span><span class="export-caret" aria-hidden="true"></span></button>'+
        '<div class="export-choices tm-filter-menu" id="tm-menu-'+key+'" role="group" aria-labelledby="tm-label-'+key+'" hidden>'+
        '<label class="export-select-all"><input type="checkbox" data-tm-all="'+key+'">'+this.t('全选','Select all')+'</label>'+options+'</div></div>';
    };
    const byType={supplier:this.t('供应商','Supplier'),warehouse:this.t('仓库','Warehouse'),customer:this.t('客户','Customer'),distribution:this.t('分发点','Distributor')};
    const cameraButton=(key,label,text=label)=>'<button type="button" class="tm-camera-button" data-tm-camera="'+key+'" aria-label="'+label+'" title="'+label+'">'+text+'</button>';
    const help=this.t('拖动旋转 · 滚轮或双指缩放','Drag to rotate · Scroll or pinch to zoom');
    this.navigation?.destroy();
    this.imagery?.destroy();
    cancelAnimationFrame(this.frame);
    this.frame=0;
    this.backgroundKey='';
    this.root.innerHTML='<div class="tm-filters">'+picker('warehouse',byType.warehouse)+
      picker('supplier',byType.supplier)+picker('destination',this.t('发往','Destination'))+'</div>'+
      '<div class="tm-map"><div class="tm-toolbar"><div class="tm-basemap-switch" role="group"></div><div class="tm-legend"><span class="tm-legend-line in"></span>'+this.t('收货','Received')+
      '<span class="tm-legend-line out"></span>'+this.t('已发货','Shipped')+'</div><div class="tm-camera-controls">'+
      cameraButton('world',this.t('全球','Globe'))+cameraButton('fit',this.t('定位业务路线','Fit routes'))+
      cameraButton('zoom-out',this.t('缩小','Zoom out'),'−')+cameraButton('zoom-in',this.t('放大','Zoom in'),'+')+'</div></div>'+
      '<svg data-tm-map tabindex="0" aria-label="'+this.t('全球货流地图，方向键旋转，加减键缩放','Global shipment map. Arrow keys rotate, plus and minus zoom.')+'">'+
      '<defs><radialGradient id="tm-sky"><stop stop-color="#385c86"/><stop offset="1" stop-color="#182f4b"/></radialGradient>'+
      '<radialGradient id="tm-globe-light" cx="32%" cy="28%" r="76%"><stop offset="0" stop-color="white" stop-opacity=".13"/><stop offset=".65" stop-color="#224b77" stop-opacity="0"/><stop offset="1" stop-color="#163859" stop-opacity=".30"/></radialGradient>'+
      ['in','out'].map(type=>'<marker id="sd-map-arrow-'+type+'" viewBox="0 0 8 8" refX="16" refY="4" markerWidth="7" markerHeight="7" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0L8 4L0 8Z" class="tm-arrow-'+type+'"/></marker>').join('')+
      '</defs><g data-tm-base></g><foreignObject data-tm-imagery x="0" y="0" pointer-events="none" aria-hidden="true" style="display:none">'+
      '<canvas xmlns="http://www.w3.org/1999/xhtml" data-tm-satellite></canvas></foreignObject><g data-tm-map-labels></g><g data-tm-business></g></svg>'+
      '<div class="tm-mapfoot"><div class="tm-pin-legend">'+Object.entries(byType).map(([key,label])=>'<span><i class="tm-symbol '+key+'"></i>'+label+'</span>').join('')+'</div>'+
      '<span>'+help+'</span><span class="tm-position" title="'+this.t('视图中心','View centre')+'"></span><span class="tm-attribution">Natural Earth</span></div>'+
      '<div class="tm-imagery-panel" hidden></div></div><div data-tm-note></div><div data-tm-details></div>';
    this.imagery=new SatelliteView(this.root,this.lang,imageryDraft);
    this.navigation=bindGlobeNavigation(this.root.querySelector('[data-tm-map]'),{
      getView:()=>this.prefs.camera??this.camera,
      setView:next=>this.setCamera(next)
    });
    this.syncFilters();
    this.setOpenFilter(this.openFilter);
    this.refresh(focus);
  }
  syncFilters(){
    for(const key of filterKeys){
      const choices=this.choices[key], picked=this.prefs[key];
      const count=picked===null?choices.size:picked.size;
      const all=this.root.querySelector('[data-tm-all="'+key+'"]');
      all.checked=count>0 && count===choices.size;
      all.indeterminate=count>0 && count<choices.size;
      let title=this.t('全部','All');
      if(!choices.size)title=this.t('暂无选项','No options');
      else if(!count)title=this.t('未选择','None selected');
      else if(!all.checked)title=count===1?choices.get([...picked][0]):this.t('已选 '+count+' 项',count+' selected');
      this.root.querySelector('#tm-summary-'+key).textContent=title;
      for(const input of this.root.querySelectorAll('[data-tm-option="'+key+'"]'))input.checked=picked===null||picked.has(input.value);
    }
  }
  setOpenFilter(key){
    this.openFilter=key && this.choices[key].size?key:null;
    for(const name of filterKeys){
      this.root.querySelector('#tm-menu-'+name).hidden=this.openFilter!==name;
      this.root.querySelector('[data-tm-filter="'+name+'"]').setAttribute('aria-expanded',String(this.openFilter===name));
    }
  }
  refresh(focus=focusedMapControl(this.root)){
    const f=this.prefs;
    this.scope=summarize(this.data,this.sku,f,f.selected);
    if (f.selected && ((f.selected.type==='edge' && !this.scope.edge) ||
      (!this.scope.detailAllocations.length && !this.scope.detailReceipts.length))) {
      f.selected=null; this.scope=summarize(this.data,this.sku,f,null);
    }
    this.root.querySelector('[data-tm-details]').innerHTML=this.details();
    const ids=new Set(this.scope.edges.flatMap(edge=>[edge.start,edge.end]));
    this.coordinates=new Map();
    const missing=[];
    for(const id of ids){
      const coords=coordinate(this.places.get(id));
      if(coords)this.coordinates.set(id,coords);
      else missing.push(this.name(id));
    }
    const note=this.root.querySelector('[data-tm-note]');
    note.className='tm-note';
    note.textContent=missing.length?this.t('以下地点缺少坐标，单据可在下方查看：','Missing coordinates; see documents below: ')+missing.join('、'):
      this.scope.edges.length?'':this.t('当前筛选下没有收发路线，可继续浏览全球地图。','No routes match these filters. You can still explore the globe.');
    note.hidden=!note.textContent;
    this.draw();
    if (focus) this.root.querySelector(focus)?.focus({preventScroll:true});
  }
  details() {
    const {detailAllocations: alloc,detailReceipts: rec,edge}=this.scope;
    const f=this.prefs, inTab=f.tab==='receipts';
    const button=(action,label,id,extra='')=>'<button type="button" data-tm-action="'+action+'" data-id="'+html(id)+'" '+extra+'>'+html(label)+'</button>';
    const linked=this.data.sales_inventory_linked;
    const shipmentLabel=linked?this.t('销售单 / 批次','Sale / lot'):this.t('库存凭证 / 批次','Inventory reference / lot');
    const headers=inTab?[this.t('收货单 / 批次','Receipt / lot'),this.t('供应商 → 仓库','Supplier → warehouse'),this.t('整批收货','Lot received')]:
      [shipmentLabel,this.t('来源 → 仓库 → 终点','Supplier → warehouse → destination'),this.t('分配数量','Allocated')];
    const label=f.selected?.type==='edge'&&edge?this.name(edge.start)+' → '+this.name(edge.end):f.selected?.id;
    const rows=inTab?rec.map(row=>'<tr><td>'+button('receipt',row.id,row.id)+'<small>'+html(row.lot_id)+'</small></td><td>'+html(this.name(row.supplier_id))+' → '+html(this.name(row.warehouse_id))+'</td><td>'+this.num(row.qty)+'</td></tr>'):
      alloc.map(row=>'<tr><td>'+(linked?button('order',row.order_id,row.order_id):html(row.order_id))+'<small>'+html(row.lot_id)+' · '+html(row.receipt_id)+'</small></td><td>'+[row.supplier_id,row.warehouse_id,row.destination_id].map(id=>html(this.name(id))).join(' → ')+'</td><td>'+this.num(row.qty)+'</td></tr>');
    const total=(inTab?rec:alloc).reduce((s,row)=>s+Number(row.qty),0);
    return '<section class="tm-details"><div class="tm-tabs">'+button('tab',this.t('发货溯源','Shipment trace'),'shipments','aria-pressed="'+!inTab+'"')+
      button('tab',this.t('批次收货','Batch receipts'),'receipts','aria-pressed="'+inTab+'"')+'</div>'+
      (!linked&&!inTab?'<p>'+this.t('路线来自当前库存库。销售单追溯需连接同一份销售与库存快照。','Routes use the selected inventory ledger. Sales order tracing requires a shared sales and inventory snapshot.')+'</p>':'')+
      (f.selected?'<div class="tm-selection"><strong>'+html(label)+'</strong>'+button('clear',this.t('清除选中','Clear selection'),'')+'</div>':'')+
      '<div class="tm-total">'+this.t(inTab?'相关批次收货合计':'已发货分配合计',inTab?'Full quantities of matched receipts':'Total allocated to shipments')+' <b>'+this.num(total)+' '+html(this.unit)+'</b></div>'+
      (rows.length?'<div class="tm-tablewrap"><table><thead><tr>'+headers.map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+rows.join('')+'</tbody></table></div>':
      '<p class="tm-empty">'+(inTab?this.t('此范围没有收货记录。','No receipts in this selection.'):this.t('此范围暂无实际出库分配。','No stock has been allocated to shipments in this selection.'))+'</p>')+'</section>';
  }
  setCamera(camera) {
    this.prefs.camera=camera;
    if(!this.frame)this.frame=requestAnimationFrame(()=>{
      this.frame=0;
      this.draw();
    });
  }
  draw(resizeOnly=false) {
    const svg=this.root.querySelector('[data-tm-map]');
    if (!svg || !this.scope || !this.root.isConnected) return;
    const width=Math.max(1,Math.floor(svg.getBoundingClientRect().width));
    if (resizeOnly && width===this.drawnWidth) return;
    this.drawnWidth=width;
    const focus=focusedMapControl(svg);
    const height=Math.round(Math.max(245,Math.min(460,width*.57)));
    svg.setAttribute('viewBox','0 0 '+width+' '+height);
    svg.style.height=height+'px';
    this.camera=this.prefs.camera??fitGlobe([...this.coordinates.values()],width,height);
    const {lon,lat,zoom}=this.camera;
    const globe=createGlobe(this.camera,width,height);
    svg.dataset.lon=lon; svg.dataset.lat=lat; svg.dataset.zoom=zoom;
    svg.classList.toggle('tm-orbit',zoom<3);
    const backgroundKey=[lon,lat,zoom,width,height,this.lang].join('|');
    if(this.backgroundKey!==backgroundKey){
      const lighting=zoom<=3?'<circle cx="'+width/2+'" cy="'+height/2+'" r="'+globe.radius+'" fill="url(#tm-globe-light)" pointer-events="none"/>':'';
      const base=svg.querySelector('[data-tm-base]');
      base.innerHTML=globe.background(this.lang)+lighting;
      svg.querySelector('[data-tm-map-labels]').replaceChildren(...base.querySelectorAll('.tm-globe-label,.tm-scale'));
      const precision=zoom>=10000?4:2;
      this.root.querySelector('.tm-position').textContent=Math.abs(lat).toFixed(precision)+'°'+(lat<0?'S':'N')+' · '+Math.abs(lon).toFixed(precision)+'°'+(lon<0?'W':'E');
      this.backgroundKey=backgroundKey;
    }
    this.imagery.update(this.camera,width,height);
    this.root.querySelector('[data-tm-camera="zoom-out"]').disabled=zoom<=1;
    this.root.querySelector('[data-tm-camera="zoom-in"]').disabled=zoom>=MAX_GLOBE_ZOOM;
    const markers=[];
    for(const [id,coords] of this.coordinates){
      const position=globe.project(coords);
      if(position)markers.push({...this.places.get(id),x:position[0],y:position[1]});
    }
    const {edges,highlighted}=this.scope;
    const colourLine=type=>type==='in'?this.t('批次收货','Full receipts'):this.t('已发货分配','Allocated to shipments');
    let routes='';
    for (const e of edges) {
      const from=this.coordinates.get(e.start),to=this.coordinates.get(e.end);
      if(!from||!to)continue;
      const d=globe.routePath(from,to);
      if(!d)continue;
      const name=colourLine(e.type)+' · '+this.name(e.start)+' → '+this.name(e.end)+' · '+this.num(highlighted.get(e.key)??e.qty)+' '+this.unit;
      const dim=this.prefs.selected && !highlighted.has(e.key);
      const arrow=globe.project(to)?' marker-end="url(#sd-map-arrow-'+e.type+')"':'';
      routes+='<g class="tm-edge '+e.type+(dim?' muted':'')+'" tabindex="0" role="button" data-tm-route="'+html(e.key)+'" aria-label="'+html(name)+'"><title>'+html(name)+'</title>'+
        '<path d="'+d+'" class="tm-hit"/><path d="'+d+'" class="tm-edge-line"'+arrow+'/></g>';
    }
    const pins=markers.map(m=>{
      const title=this.name(m.id)+' · '+m.id+' · '+Number(m.lon).toFixed(4)+', '+Number(m.lat).toFixed(4);
      return '<g transform="translate('+m.x+' '+m.y+')" class="tm-pin '+m.kind+'" role="button" tabindex="0" data-tm-pin="'+html(m.id)+'" aria-label="'+html(title)+'"><title>'+html(title)+'</title><circle r="12" class="tm-pin-hit"/>'+glyphs[m.kind]+'</g>';
    }).join('');
    svg.querySelector('[data-tm-business]').innerHTML=routes+pins+placeText(markers,width,height,zoom);
    if (focus && document.activeElement!==svg) (svg.querySelector(focus)??svg).focus({preventScroll:true});
  }
  handleChange(event) {
    const input=event.target, key=input.dataset.tmAll||input.dataset.tmOption;
    if(!filterKeys.includes(key))return;
    if(input.hasAttribute('data-tm-all')){
      this.prefs[key]=input.checked?null:new Set();
    }else{
      const picked=this.prefs[key]??new Set(this.choices[key].keys());
      if(input.checked)picked.add(input.value);
      else picked.delete(input.value);
      this.prefs[key]=picked.size===this.choices[key].size?null:picked;
    }
    this.prefs.selected=null;
    this.syncFilters();
    this.refresh();
  }
  handleClick(event) {
    const cameraButton=event.target.closest('[data-tm-camera]');
    if(cameraButton){
      const action=cameraButton.dataset.tmCamera;
      if(action==='fit')this.setCamera(null);
      else if(action==='world')this.setCamera({...this.camera,zoom:1});
      else this.navigation.zoom(action==='zoom-in'?1.6:1/1.6);
      return;
    }
    const target=event.target.closest('[data-tm-action],[data-tm-route],[data-tm-pin],[data-tm-filter]');
    if (!target || !this.root.contains(target)) return;
    if(target.hasAttribute('data-tm-filter')){
      const key=target.dataset.tmFilter;
      this.setOpenFilter(this.openFilter===key?null:key);
      return;
    }
    const {tmAction:action, tmRoute:route, tmPin:pin, id}=target.dataset;
    const f=this.prefs;
    if (pin) {
      const kind=this.places.get(pin).kind;
      const key=kind==='warehouse'||kind==='supplier'?kind:'destination';
      const showAll=this.choices[key].size===1 || (f[key]?.size===1 && f[key].has(pin));
      f[key]=showAll?null:new Set([pin]); f.selected=null;
      this.syncFilters();
    } else if (route!==undefined) {
      const edge=this.scope.edges.find(edge=>edge.key===route);
      f.selected=f.selected?.type==='edge'&&f.selected.id===edge.key?null:{type:'edge',id:edge.key};
      f.tab=edge.type==='in'?'receipts':'shipments';
    } else if (action==='tab') f.tab=id;
    else if (action==='order'||action==='receipt') {
      f.selected={type:action,id};
      // On a receipt, show the outgoing allocations; for an order, show its bill of lots.
      f.tab='shipments';
    } else if (action==='clear') f.selected=null;
    this.refresh();
  }
}

export function closeTraceMap(){
  activeMount?.destroy();
  activeMount=null;
}

export function renderTraceMap(root, data, options = {}) {
  const sku=options.sku||'';
  const viewKey=JSON.stringify([sku,...['sales','inventory','supply'].map(key=>data.source_scopes?.[key]?.id)]);
  const imageryDraft=activeMount?.sku===sku ? activeMount.imagery?.openDraft() : undefined;
  if (!views.has(viewKey)) views.set(viewKey,{ warehouse:null,supplier:null,destination:null,tab:'shipments',selected:null });
  if (activeMount?.root !== root) {
    const open=options.focus && activeMount?.sku===sku?activeMount.openFilter:null;
    activeMount?.destroy();
    activeMount=new TraceMap(root,views.get(viewKey),open);
  }
  activeMount.prefs=views.get(viewKey);
  activeMount.update(data,options,imageryDraft);
}
