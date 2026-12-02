// Calendar days on the project schedule; distances in km on a spherical Earth.
const DAY=86400000;
const isoToday=()=>new Date(Date.now()+8*3600000).toISOString().slice(0,10);
const num=(v)=>v==null||String(v).trim()===''?NaN:Number(v);
const rounded=v=>Number(v.toFixed(2)).toLocaleString();
const dateAfter=(start,days)=>new Date(Date.parse(start+'T00:00:00Z')+Math.ceil(days)*DAY).toISOString().slice(0,10);
export function staffing(lines,rate,hours,absence){
  if(![lines,rate,hours,absence].every(Number.isFinite)||!Number.isSafeInteger(lines)||lines<0||rate<=0||hours<=0||hours>24||absence<0||absence>=100)return null;
  const present=Math.ceil(lines/rate/hours);
  const candidate=Math.floor(present*100/(100-absence));
  // Check the head count directly at exact percentage boundaries.
  const roster=candidate-candidate*absence/100>=present?candidate:candidate+1;
  return {present,roster};
}
export function pert(tasks,z=1.29,translate){
  const defaultTranslate={
    '活动编号须唯一，不能含空格或逗号。':'活动编号须唯一，不能含空格或逗号。 / Use unique activity IDs without spaces or commas.',
    '检查三点估时：0 ≤ 乐观 ≤ 最可能 ≤ 悲观 ≤ 36500。':'检查三点估时：0 ≤ 乐观 ≤ 最可能 ≤ 悲观 ≤ 36500。 / Check the duration estimates.',
    '请添加活动。':'请添加活动。 / Add an activity.',
    '依赖关系存在循环。':'依赖关系存在循环。 / Circular dependency.',
    '找不到前置活动：':'找不到前置活动 / Unknown predecessor: '
  };
  translate=translate||((zh,en)=>defaultTranslate[zh]??en);
  const map=new Map(),rows=[];
  for(const task of tasks){
    const id=task.id.trim(), deps=[...new Set(task.deps.trim().split(/[,，\s]+/).filter(Boolean))],a=num(task.o),m=num(task.m),b=num(task.p);
    if(!id||/[,，\s]/.test(id)||map.has(id))throw Error(translate('活动编号须唯一，不能含空格或逗号。','Use unique activity IDs without spaces or commas.'));
    if(![a,m,b].every(Number.isFinite)||a<0||a>m||m>b||b>36500)throw Error(translate('检查三点估时：0 ≤ 乐观 ≤ 最可能 ≤ 悲观 ≤ 36500。','Check the duration estimates: 0 ≤ optimistic ≤ most likely ≤ pessimistic ≤ 36500.'));
    map.set(id,{id,deps,duration:(a+4*m+b)/6,variance:((b-a)/6)**2});
  }
  if(!map.size)throw Error(translate('请添加活动。','Add an activity.'));
  function visit(r){
    if(r.done)return;
    if(r.pending)throw Error(translate('依赖关系存在循环。','Circular dependency.'));
    r.pending=true;
    for(const d of r.deps){if(!map.has(d))throw Error(translate('找不到前置活动：','Unknown predecessor: ')+d);visit(map.get(d));}
    const parents=r.deps.map(d=>map.get(d));
    r.start=Math.max(0,...parents.map(p=>p.end));
    // For paths tied in mean duration, show one representative path, choosing the larger variance.
    const tied=parents.filter(p=>Math.abs(p.end-r.start)<1e-8).sort((a,b)=>b.pathVariance-a.pathVariance);
    r.pathVariance=r.variance+(tied[0]?.pathVariance||0);r.path=[...(tied[0]?.path||[]),r.id];
    r.end=r.start+r.duration;r.done=true;rows.push(r);
  }
  for(const r of map.values())visit(r);
  const duration=Math.max(...rows.map(r=>r.end));
  for(const r of [...rows].reverse()){
    const next=rows.filter(s=>s.deps.includes(r.id));
    r.lateEnd=next.length?Math.min(...next.map(s=>s.lateEnd-s.duration)):duration;
    r.slack=Math.max(0,r.lateEnd-r.end);
  }
  const last=rows.filter(r=>Math.abs(r.end-duration)<1e-8).sort((a,b)=>b.pathVariance-a.pathVariance)[0];
  return {rows,duration,path:last.path,variance:last.pathVariance,allowance:duration+z*Math.sqrt(last.pathVariance)};
}
function coords(place){
  const x=num(place?.lon),y=num(place?.lat);
  return Number.isFinite(x)&&Math.abs(x)<=180&&Number.isFinite(y)&&Math.abs(y)<=90?[x,y]:null;
}
export function distanceKm(a,b){
  const p=coords(a),q=coords(b);if(!p||!q)return null;
  const rad=Math.PI/180, u=Math.sin((q[1]-p[1])*rad/2)**2+Math.cos(p[1]*rad)*Math.cos(q[1]*rad)*Math.sin((q[0]-p[0])*rad/2)**2;
  return 12742*Math.asin(Math.sqrt(Math.min(1,Math.max(0,u))));
}
export function compareNetwork(orders,locations,scenario,assignments={},pending=true){
  const places=new Map(locations.map(p=>[p.id,p])), warehouses=locations.filter(p=>p.kind==='warehouse'&&coords(p));
  let a=0,b=0,omitted=0,included=0;const rows=[];
  for(const o of orders){
    const qty=pending?Math.max(0,Number(o.qty)-Number(o.shipped_qty)):Number(o.qty);
    if(!Number.isFinite(qty)||qty<=0)continue;
    const dest=places.get(o.destination_id),old=places.get(o.warehouse_id);
    const routes=warehouses.map(w=>({w,km:distanceKm(w,dest)})).filter(r=>r.km!==null).sort((l,r)=>l.km-r.km);
    const id=scenario==='custom'?assignments[o.destination_id]:scenario.startsWith('warehouse:')?scenario.slice(10):null;
    const route=scenario==='nearest'?routes[0]:routes.find(r=>r.w.id===id);
    const oldKm=distanceKm(old,dest);
    if(oldKm===null||!route){omitted+=qty;}else{a+=qty*oldKm;b+=qty*route.km;included+=qty;}
    rows.push({id:o.id,dest:o.destination_id,qty,old:o.warehouse_id,next:route?.w.id,oldKm,newKm:route?.km});
  }
  return {a,b,omitted,included,rows};
}
const initialTasks=()=>[['A','','1','2','4'],['B','A','2','3','5'],['C','B','5','7','11'],['D','C','1','2','3']].map(([id,deps,o,m,p])=>({id,deps,o,m,p}));
export function mountOperations(host,ctx){
  const {data,sku,t,esc,table,sheet,option,loc}=ctx;
  const orders=data.orders.filter(o=>o.sku===sku), wh=data.locations.filter(l=>l.kind==='warehouse');
  const state=structuredClone(ctx.settings),plan=state.staff||{},project=state.project||{start:isoToday(),tasks:initialTasks()},network=state.network||{};
  let currentTab='staff';
  const words={staff:t('仓库排班','Warehouse staffing'),project:t('项目交期','Project schedule'),network:t('分仓比较','Warehouse comparison')};
  const field=(label,html)=>'<label>'+esc(label)+html+'</label>';
  const input=(key,value,type='number',extra='')=>'<input name="'+key+'" type="'+type+'" value="'+esc(value??'')+'" '+extra+'>';
  const get=name=>host.querySelector('[name="'+name+'"]').value;
  const active=val=>host.querySelector('[data-op-result]').innerHTML=val;
  const help=txt=>'<p class="muted decision-hint">'+esc(txt)+'</p>';
  const result=txt=>'<p class="decision-result">'+esc(txt)+'</p>';
  const subtabs=()=>'<div class="analysis-tabs">'+Object.entries(words).map(([id,txt])=>'<button class="secondary" type="button" data-op="'+id+'" aria-pressed="'+(currentTab===id)+'">'+esc(txt)+'</button>').join('')+'</div>';
  const end='<div data-op-result aria-live="polite"></div><div class="decision-actions"><button type="submit" class="primary">'+t('保存此方案','Save scenario')+'</button><span role="status" data-op-status></span></div>';
  function page(content){
    host.innerHTML=subtabs()+sheet(words[currentTab],'<form data-operation="'+currentTab+'">'+content+end+'</form>');
    host.querySelectorAll('[data-op]').forEach(b=>b.onclick=()=>{currentTab=b.dataset.op;draw();});
  }
  function wire(read,calc){
    const form=host.querySelector('form');
    const recalc=()=>{host.querySelector('[data-op-status]').textContent='';try{calc(read());}catch(e){active(help(e.message));}};
    form.oninput=recalc;form.onchange=recalc;
    form.onsubmit=async e=>{
      e.preventDefault();const tab=currentTab,status=form.querySelector('[data-op-status]'),button=form.querySelector('[type=submit]');button.disabled=true;
      try{const value=read();calc(value);const saved=await ctx.saveSettings({...ctx.settings,[tab]:value});Object.assign(state,saved);
        if(tab==='staff')Object.assign(plan,value);if(tab==='project')Object.assign(project,value);if(tab==='network')Object.assign(network,value);
        status.textContent=t('方案已保存','Scenario saved');
      }catch(err){status.textContent=err.message;}finally{button.disabled=false;}
    };
    recalc();
  }
  function staff(){
    const whOpts=option('',t('全部仓库','All warehouses'),plan.warehouse)+wh.map(w=>option(w.id,w.name,plan.warehouse)).join('');
    page(help(t('先选择仓库。未排日期的待拣行供参考；可改填明天实际计划的行数。一个订单行订 100 件也只算一行。','Choose a warehouse. Open lines have no scheduled pick date; enter tomorrow’s planned line count when known. Each order line counts once.'))+
      '<div class="decision-fields">'+field(t('仓库（所有 SKU）','Warehouse (all SKUs)'),'<select name="warehouse">'+whOpts+'</select>')+
      field(t('计划行数（空＝当前待拣行）','Planned lines (blank = open lines)'),input('lines',plan.lines,'number','min="0" step="1"'))+
      field(t('每有效工时拣货行数','Lines per productive hour'),input('rate',plan.rate??150,'number','required min="0.01" step="any"'))+
      field(t('每人有效工时','Productive hours per worker'),input('hours',plan.hours??7.5,'number','required min="0.01" max="24" step="any"'))+
      field(t('预计缺勤率 %','Expected absence %'),input('absence',plan.absence??14,'number','required min="0" max="99.99" step="any"'))+'</div>');
    wire(()=>Object.fromEntries(['warehouse','lines','rate','hours','absence'].map(k=>[k,get(k)])),v=>{
      const observed=data.orders.filter(o=>(!v.warehouse||o.warehouse_id===v.warehouse)&&Number(o.qty)>Number(o.shipped_qty)).length;
      if(!v.lines&&data.removed_sources?.includes('sales'))throw Error(t('销售库不可用，请输入计划行数。','Sales source unavailable. Enter a planned line count.'));
      const lines=v.lines===''?observed:num(v.lines),res=staffing(lines,num(v.rate),num(v.hours),num(v.absence));
      if(!res)throw Error(t('请检查行数、工时、效率和缺勤率。','Check the lines, hours, rate and absence.'));
      active(result(t('计划 '+lines+' 行 · 需要 '+res.present+' 人到岗 · 应排 '+res.roster+' 人','Plan '+lines+' lines · '+res.present+' present · roster '+res.roster))+
        help(t('效率、工时和缺勤率是可编辑假设。先向上取整到岗人数，再按缺勤率推算排班。','Productivity, hours and absence are assumptions. Round attendance up before applying the absence allowance.')));
    });
  }
  function schedule(){
    const rows=(project.tasks||initialTasks()).map(r=>({...r}));
    const taskHtml=r=>'<tr>'+['id','deps','o','m','p'].map((k,i)=>'<td>'+input(k,r[k],i<2?'text':'number',i<2?'maxlength="120"':'min="0" max="36500" step="any" required')+'</td>').join('')+
      '<td><button type="button" class="quiet" data-remove>'+t('移除','Remove')+'</button></td></tr>';
    const headers=[t('活动编号','Activity ID'),t('前置活动','Predecessors'),t('乐观','Optimistic'),t('最可能','Most likely'),t('悲观','Pessimistic'),''];
    page(help(t('工期用日历天。起始模板仅作示范；可改成图纸确认、审批、生产、运输等活动。多个前置编号用逗号分隔。','Use calendar days. Replace the sample activities with your project steps. Separate predecessor IDs with commas.'))+
      '<div class="decision-fields">'+field(t('开始日期','Start date'),input('start',project.start,'date','required'))+'</div>'+
      '<div class="sd-tablewrap"><table class="sd-table decision-task-table"><thead><tr>'+headers.map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+rows.map(taskHtml).join('')+'</tbody></table></div>'+
      '<button type="button" class="secondary" data-add>'+t('添加活动','Add activity')+'</button>');
    const form=host.querySelector('form'),body=form.querySelector('tbody');
    form.onclick=e=>{if(e.target.closest('[data-add]')){if(body.rows.length>=150)return;body.insertAdjacentHTML('beforeend',taskHtml({}));}
      else if(e.target.closest('[data-remove]'))e.target.closest('tr').remove();else return;form.oninput();};
    wire(()=>({start:get('start'),tasks:[...body.rows].map(row=>Object.fromEntries([...row.querySelectorAll('input')].map(i=>[i.name,i.value])))}),v=>{
      if(!v.start)throw Error(t('请输入开始日期。','Enter a start date.'));
      const r=pert(v.tasks,1.29,t);
      active(result(t('关键路径 ','Critical path ')+r.path.join(' → ')+t(' · 预计 ',' · Expected ')+rounded(r.duration)+t(' 天',' days')+' · '+dateAfter(v.start,r.duration))+
        help(t('按课例 z=1.29 的约 90% 交期：','Approximate 90% lead time at course z=1.29: ')+rounded(r.allowance)+t(' 天，',' days, ')+dateAfter(v.start,r.allowance)+t('。假设活动独立、关键路径不变；并行路径接近时可能低估延期风险。','; assumes independent activities and a fixed critical path. Near-tied paths may increase delay risk.'))+
        table(headers.slice(0,1).concat([t('预期天数','Duration'),t('最早开始','Earliest start'),t('最早结束','Earliest finish'),t('浮动天数','Float')]),r.rows.map(a=>[esc(a.id),rounded(a.duration),rounded(a.start),rounded(a.end),rounded(a.slack)])));
    });
  }
  function distribution(){
    const conf=network.bySku?.[sku]||{},dest=[...new Set(orders.map(o=>o.destination_id))];
    const opts=sel=>wh.map(w=>option(w.id,w.name,sel)).join('');
    page(help(t('比较订单原配仓与备选仓。指标是需求件数 × 两点直线公里，越小表示距离越短。此处不校验道路、库存、仓容或运价。','Compare assigned and alternative warehouses using units × great-circle km. Lower is shorter. Stock, capacity, road travel and freight rates are outside this comparison.'))+
      '<div class="decision-fields">'+field(t('需求口径','Demand basis'),'<select name="basis">'+option('pending',t('待履约数量','Open units'),conf.basis)+option('all',t('全部已登记订单量','All recorded order units'),conf.basis)+'</select>')+
      field(t('备选方案','Alternative'),'<select name="scenario">'+option('nearest',t('各目的地就近分仓','Nearest warehouse per destination'),conf.scenario)+option('custom',t('按目的地指定仓库','Assign by destination'),conf.scenario)+wh.map(w=>option('warehouse:'+w.id,w.name,conf.scenario)).join('')+'</select>')+'</div>'+
      '<div class="decision-fields" data-custom>'+dest.map((id,i)=>field(loc(id),'<select data-dest-index="'+i+'">'+option('',t('选择仓库','Choose a warehouse'),conf.assignments?.[id])+opts(conf.assignments?.[id])+'</select>')).join('')+'</div>');
    wire(()=>({bySku:{...network.bySku,[sku]:{basis:get('basis'),scenario:get('scenario'),assignments:Object.fromEntries([...host.querySelectorAll('[data-dest-index]')].map(s=>[dest[Number(s.dataset.destIndex)],s.value]))}}}),v=>{
      const p=v.bySku[sku];host.querySelector('[data-custom]').hidden=p.scenario!=='custom';
      const r=compareNetwork(orders,data.locations,p.scenario,p.assignments,p.basis==='pending');
      active((r.included?result(t('原配仓 ','Current ')+rounded(r.a)+t(' → 备选 ',' → alternative ')+rounded(r.b)+t(' 件·公里；节省 ',' unit-km; saving ')+rounded(r.a-r.b)):help(t('当前没有可比较的订单。可切换需求口径，或补齐仓库和目的地坐标。','No comparable orders. Change the demand basis or complete the coordinates.')))+
        help(t('可比件数：','Comparable units: ')+r.included+t('；因缺坐标或未指定仓库排除：','; excluded due to missing coordinates or assignments: ')+r.omitted)+
        table([t('订单','Order'),t('目的地','Destination'),t('需求','Units'),t('原仓 / 公里','Original / km'),t('备选仓 / 公里','Alternative / km')],r.rows.map(x=>[esc(x.id),esc(loc(x.dest)),esc(x.qty),esc(loc(x.old))+' / '+(x.oldKm==null?'—':rounded(x.oldKm)),(x.next?esc(loc(x.next)):'—')+' / '+(x.newKm==null?'—':rounded(x.newKm))])));
    });
  }
  function draw(){({staff,project:schedule,network:distribution})[currentTab]();}
  draw();
}
