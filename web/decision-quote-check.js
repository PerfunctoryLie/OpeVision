const statuses={applicable:['适用','Applicable'],no_version:['该日没有有效版本','No effective version'],below_moq:['低于起订量','Below MOQ'],not_whole_pack:['不是整包装','Not a whole pack'],terms_pending:['包装或起订条件待确认','Confirm pack size and MOQ']};
const day=stamp=>new Date(Date.parse(stamp)+8*3600000).toISOString().slice(0,10);
export function mountQuoteCheck(host,ctx){
  const {sku,data,records,t,esc,option,table,sheet,loc}=ctx;
  let selected=null,last=null,report=null,chosenSupplier=ctx.selection?.supplier_id||'',quantity=ctx.selection?.quantity||1,asOf=day(new Date().toISOString());
  const pos=(records?.purchase_lines||[]).filter(p=>p.sku===sku);
  const suppliers=data.locations.filter(r=>r.kind==='supplier');
  const endpoint='/api/decision/quote-check/';
  const tr=(zh,en)=>t(zh,en);
  const select=(name,opts,locked=false)=>'<select name="'+name+'" '+(locked?'disabled':'')+'>'+opts+'</select>';
  const caption=(q)=>q.po_number+' / '+q.line_number+' · '+loc(q.supplier_id);
  function draw(){
    let result='';
    if(last){const r=last;result='<p class="decision-result">'+esc(t(...statuses[r.status]))+(r.goods_amount?' · '+esc(r.currency)+' '+esc(r.goods_amount)+' '+tr('货款','goods only'):'')+'</p>';
      if(r.revision!=null)result+=table([tr('报价版本 / 原件','Revision / document'),tr('生效范围','Effective dates'),tr('命中数量档','Quantity break'),tr('规格与换算','Basis & conversion'),tr('价格依据','Price evidence')],[[esc(r.source)+' · v'+r.revision,esc(r.effective_from)+' → '+esc(r.effective_to||'—'),esc(r.tier_min)+'+',esc(r.quantity)+' '+tr('件','units')+' · '+(r.basis==='pack'?tr('按包','per pack'):tr('按件','per unit'))+' · '+tr('每包 ','pack ')+esc(r.pack_size??'—')+(r.billed_units==null?'':' · '+esc(r.billed_units)+' × '+esc(r.price)),esc(r.price_source)+' · '+esc(r.locator)]]);
      if(r.revision!=null)result+='<button type="button" class="secondary" data-qc-history>'+tr('查看报价原件与差异','Open quote evidence')+'</button>';
    }
    const p=pos.find(p=>p.id===selected);
    const lookup=records?.available?'<form data-qc-query><div class="decision-fields"><label>'+tr('采购行','Purchase line')+
      select('po',option('',tr('手工指定条件','Enter conditions'),selected)+pos.map(p=>option(p.id,caption(p),selected)).join(''))+'</label>'+
      '<label>'+tr('供应商','Supplier')+select('supplier',suppliers.map(s=>option(s.id,s.name+' · '+s.id,chosenSupplier)).join(''),!!p)+'</label>'+
      '<label>'+tr('需求量（件）','Order units')+'<input name="qty" type="number" required min="1" max="1000000" step="1" value="'+esc(quantity)+'" '+(p?'readonly':'')+'></label>'+
      '<label>'+tr('订单日期','Order date')+'<input name="date" type="date" required value="'+esc(asOf)+'" '+(p?'readonly':'')+'></label></div>'+
      '<button type="submit" class="primary">'+tr('核对适用报价','Verify applicable quote')+'</button> '+
      (p?'<button type="button" class="secondary" data-qc-chat>'+tr('问数据助手','Ask in chat')+'</button>':'')+' <span role="status"></span></form><div data-qc-result>'+result+'</div>':tr('请切回本机台账核对报价。','Switch to local ledgers for quote verification.');
    host.innerHTML=sheet(tr('这张采购单适用哪份报价？','Which quotation applies to this purchase?'),lookup)+
      sheet(tr('用同价报价测试助手','Test the assistant with equal-value quotations'),'<p>'+tr('五个固定案例故意让不同供应商、日期或包装得到相同货款。逐项核对原件、档位、换算与金额。配置模型测试只发送合成案例。','Five fixed cases include equal totals from different suppliers, dates or packs. Check source, break, conversion and amount. Only synthetic cases go to the configured model.')+'</p>'+
        '<div class="decision-actions"><button type="button" class="secondary" data-eval="local">'+tr('运行本机规则','Run local resolver')+'</button><button type="button" class="secondary" data-eval="configured">'+tr('用当前外部模型测试','Test configured model')+'</button><span data-eval-msg role="status"></span></div>'+
        (report?'<p>'+esc(report.model)+' · '+esc(report.suite)+'</p>'+table([tr('案例','Case'),tr('通过','Passed'),tr('不匹配字段','Mismatches'),tr('证据记录','Trace')],report.results.map(r=>[esc(r.id),r.passed?'✓':'×',esc(r.differences.join(', ')||'—'),'<details><summary>'+tr('展开','Inspect')+'</summary><pre>'+esc(JSON.stringify({expected:r.expected,actual:r.actual},null,2))+'</pre></details>'])):''));
  }
  host.onchange=e=>{
    if(e.target.name==='po'){selected=e.target.value||null;const p=pos.find(v=>v.id===selected);last=null;if(p){chosenSupplier=p.supplier_id;quantity=p.qty;asOf=day(p.created_at);}draw();}
    else if(e.target.closest('[data-qc-query]')){last=null;const f=e.target.form;quantity=f.elements.qty.value;chosenSupplier=f.elements.supplier.value;asOf=f.elements.date.value;host.querySelector('[data-qc-result]').replaceChildren();}
  };
  host.onsubmit=async e=>{e.preventDefault();const f=e.target;if(!f.matches('[data-qc-query]'))return;
    const btn=f.querySelector('button'),s=f.querySelector('[role=status]');btn.disabled=true;
    try{quantity=Number(f.elements.qty.value);chosenSupplier=f.elements.supplier.value;asOf=f.elements.date.value;
      const r=await ctx.api(endpoint+'resolve','POST',{sku,supplier_id:chosenSupplier,as_of:asOf,quantity,purchase_id:selected},15000,{'X-SupplyDesk-Target':data.write_target});
      if(!f.isConnected||r.quantity!==Number(f.elements.qty.value)||r.supplier_id!==f.elements.supplier.value||r.as_of!==f.elements.date.value)return;last=r;draw();}catch(err){s.textContent=err.message;}finally{btn.disabled=false;}
  };
  host.onclick=async e=>{
    const b=e.target.closest('button');if(!b)return;
    if(b.hasAttribute('data-qc-history'))ctx.openDecision('quotes',{sku,supplier_id:chosenSupplier,quantity,revision:last?.revision,as_of:asOf});
    if(b.hasAttribute('data-qc-chat')){const p=pos.find(v=>v.id===selected);if(p)ctx.onAsk(t('采购单 '+p.po_number+' 第 '+p.line_number+' 行 '+p.supplier_id+' 适用哪份报价？','Which quote applies to PO '+p.po_number+' line '+p.line_number+' '+p.supplier_id+'?'),'','');}
    if(!b.dataset.eval)return;const buttons=host.querySelectorAll('[data-eval]');buttons.forEach(x=>x.disabled=true);const s=host.querySelector('[data-eval-msg]');s.textContent=tr('正在核验…','Evaluating…');
    try{const external=b.dataset.eval==='configured';const config=external?await ctx.api('/api/ai/connection'):null;
      const r=await ctx.api(endpoint+'evaluate','POST',{mode:b.dataset.eval,expected_model:config?.scope_id||null},55000);
      if(!host.isConnected)return;report=r;draw();}catch(err){s.textContent=err.message;}finally{buttons.forEach(x=>x.disabled=false);}
  };draw();
}
