const terms = {
  unit_price:['报价单价','Quoted price'], currency:['币种','Currency'], moq:['起订量（件）','MOQ (units)'],
  pack_size:['每包件数','Units per pack'], price_basis:['计价单位','Price basis'], freight:['运费条款','Freight terms'],
  freight_amount:['每单运费','Freight per order'], effective_from:['生效日','Effective from'],
  effective_to:['到期日','Effective through'], tiers:['数量档与价格','Quantity breaks'],
};
const enums = {
  included:['已含运费','Included'], extra:['运费另计','Additional'], unknown:['待确认','Unconfirmed'],
  pack:['每包','Per pack'], unit:['每件','Per unit']
};
export function fieldName(key,t){
  return terms[key]?t(...terms[key]):key;
}
export function termValue(key,value,t){
  if(value==null||value==='')return '—';
  if(key==='tiers')return value.length?value.map(row=>t('满 ','From ')+row.min_qty+t(' 件 ',' units ')+row.unit_price).join(' / '):t('无数量档','None');
  if(['price_basis','freight'].includes(key)&&enums[value])return t(...enums[value]);
  return String(value);
}
function sourceLabel(version,t){
  if(!version)return '—';
  const number=version.revision==null?t('拟录版本','Proposed'):'V'+version.revision;
  return [number,version.source_name].filter(Boolean).join(' · ');
}
function proof(ev,t,esc,quoteText=true){
  if(!ev)return '<small>'+esc(t('没有原始凭据','No source evidence'))+'</small>';
  const locator=[ev.sheet,ev.cell].filter(Boolean).join('!');
  const raw=ev.value;
  const value=raw==null?'':typeof raw==='object'?JSON.stringify(raw):String(raw);
  const source=[ev.source_name,locator,value].filter(Boolean).map(esc).join(' · ');
  const excerpt=quoteText&&ev.text?'<blockquote>'+esc(ev.text)+'</blockquote>':'';
  return (source||'—')+excerpt;
}
function explain(version,ev,t,esc){
  return '<small>'+esc(sourceLabel(version,t))+'</small><br>'+proof(ev,t,esc);
}
export function differences(review,t,esc){
  const previous=review.previous,next=review.proposed,stats=review.analysis||{},changes=review.changes||[];
  const metrics=[];
  const pct=stats.unit_change_pct==null?null:Number(stats.unit_change_pct);
  if(pct!==null&&Number.isFinite(pct))metrics.push(t('基础报价变化（折合每件）','Base price change per unit')+' '+(pct>0?'+':'')+Number(pct.toFixed(2))+'%');
  if(stats.old_order_qty!=null)metrics.push(t('原条件订量 ','Previous order size ')+stats.old_order_qty);
  if(stats.new_order_qty!=null)metrics.push(t('新条件订量 ','New order size ')+stats.new_order_qty);
  if(stats.excess_qty!=null)metrics.push(t('较本次需求多买 ','Excess over demand ')+stats.excess_qty+t(' 件',' units'));
  const reasons={unknown_moq:t('起订量待确认','MOQ unknown'),unknown_pack:t('包装待确认','Pack size unknown'),unknown_freight:t('运费待确认','Freight unknown')};
  const labels=(stats.reasons||[]).map(key=>reasons[key]||fieldName(key,t));
  let html=metrics.length?'<p class="decision-result">'+esc(metrics.join(' · '))+'</p>':'';
  if(previous&&stats.comparable!=null)html+='<p class="subline">'+esc(stats.comparable?t('条件可直接比较','Terms are comparable'):
    t('比较整单成本时需核对','Review before comparing order costs')+(labels.length?' · '+labels.join(' / '):''))+'</p>';
  if(!changes.length)return html+'<p class="subline">'+t('两版条款相同。','The terms match.')+'</p>';
  const header=[t('变更项','Term'),t('原版本','Previous'),t('新版本','New'),t('凭据','Evidence')];
  html+='<div class="sd-tablewrap" tabindex="0"><table class="sd-table"><thead><tr>'+header.map(s=>'<th scope="col">'+s+'</th>').join('')+'</tr></thead><tbody>'+
    changes.map(change=>'<tr><td>'+esc(fieldName(change.field,t))+'</td><td>'+esc(termValue(change.field,change.old,t))+'</td><td>'+esc(termValue(change.field,change.new,t))+'</td>'+
      '<td><details><summary>'+t('查看出处','Show source')+'</summary><p>'+explain(previous,change.old_evidence,t,esc)+'</p><p>'+explain(next,change.new_evidence,t,esc)+'</p></details></td></tr>').join('')+
    '</tbody></table></div>';
  return html;
}
export function versionTerms(version,t,esc){
  return '<div class="sd-tablewrap" tabindex="0"><table class="sd-table"><thead><tr><th>'+t('条款','Term')+'</th><th>'+t('记录值','Recorded value')+
    '</th><th>'+t('来源位置 / 原值','Source location / value')+'</th></tr></thead><tbody>'+Object.keys(terms).map(key=>
      '<tr><td>'+esc(fieldName(key,t))+'</td><td>'+esc(termValue(key,version[key],t))+'</td><td>'+proof(version.evidence?.[key],t,esc,false)+'</td></tr>'
    ).join('')+'</tbody></table></div>';
}
