import {tierUnitPrice} from './price-analysis.js';

export const key = value => 'k:' + value;
export const metrics = ['price','quality','delivery'];
export const checks = ['pressure','material','certificate'];
export const charges = ['freight','transit','insurance','tax'];
export const defaultWeights = {price:40,quality:30,delivery:30};
export const amount = value => value === '' || value == null || !Number.isFinite(Number(value)) || Number(value)<0 ? null : Number(value);
const positive = value => amount(value)>0 ? Number(value) : null;
const integer = value => Number.isSafeInteger(positive(value)) ? Number(value) : null;
export const offerKey = quote => key(JSON.stringify([quote.supplier_id,quote.currency]));
// Publications come from the same local SQL snapshot as the currently displayed catalogue prices.
export const publishedTerms=(data,quote)=>data?.quote_version_terms?.find(r=>r.sku===quote.sku&&r.supplier_id===quote.supplier_id);
export function termsFor(scenario,quote,data){
  const manual=scenario.terms?.[offerKey(quote)]||{}, live=publishedTerms(data,quote);
  if(!live)return manual;
  return {moq:live.moq,pack:live.pack_size,freight:{mode:live.freight,value:live.freight_amount},...manual};
}
export const fxFor = (scenario,currency) => currency===scenario.base ? 1 : positive(scenario.fx?.[key(JSON.stringify([currency,scenario.base]))]);
const applicable = (quantity,terms) => integer(quantity) && quantity>=(integer(terms.moq)||1) && quantity%(integer(terms.pack)||1)===0;
function fee(terms,name) {
  const input=terms[name];
  if(input?.mode==='included')return 0;
  if(input?.mode==='extra')return amount(input.value);
  return null;
}

// The actual order must cover the shortage. EOQ is a repeating annual policy
// under steady demand. Neighbouring packs and both tier boundaries keep the
// optimum feasible even if a pack crosses a price break.
export function costCandidates(data,sku,scenario,gap,primary) {
  const d=positive(scenario.annual), currency=scenario.base;
  const assumptions=scenario.annualCosts?.[key(currency)] || {};
  const s=amount(assumptions.order), h=amount(assumptions.hold);
  const result=[];
  for(const quote of (data.quotes||[]).filter(q=>q.sku===sku)){
    const id=quote.supplier_id, terms=termsFor(scenario,quote,data), fx=fxFor(scenario,quote.currency);
    const pack=integer(terms.pack)||1, moq=integer(terms.moq)||1;
    const minimum=Math.ceil(Math.max(moq,amount(gap)||0,1)/pack)*pack;
    const choices=new Map();
    const add=(q,why)=>{
      if(!Number.isSafeInteger(q) || q<minimum)return;
      if(!choices.has(q))choices.set(q,new Set());
      choices.get(q).add(why);
    };
    if(amount(gap)>0)add(minimum,id===primary?'gap':'alternate');
    const cutoff=(data.quote_tiers||[]).filter(v=>v.sku===sku&&v.supplier_id===id&&integer(v.min_qty)).map(v=>Number(v.min_qty)).sort((a,b)=>a-b);
    const freight=fee(terms,'freight');
    for(const b of amount(gap)>0?cutoff:[]) {
      const q=Math.ceil(b/pack)*pack;
      if(q>minimum && tierUnitPrice(data,quote,q)<tierUnitPrice(data,quote,minimum))add(q,'discount');
    }
    if(scenario.steady && d && s!==null && h>0){
      add(minimum,'constraint');
      for(const b of cutoff){
        const q=Math.ceil(b/pack)*pack;
        add(q,'boundary');add(q-pack,'boundary');
      }
      // The landed optimum can differ because freight may be paid per order.
      for(const perOrder of new Set([s,...(freight!==null&&fx?[s+freight*fx]:[])])){
        const optimum=Math.sqrt(2*d*perOrder/h)/pack;
        add(Math.floor(optimum)*pack,'eoq');add(Math.ceil(optimum)*pack,'eoq');
      }
    }
    for(const [q,why] of [...choices].sort((a,b)=>a[0]-b[0])){
      const unit=tierUnitPrice(data,quote,q);
      const price=unit!==null && fx!==null ? unit*fx : null;
      const orders=d ? d/q : null;
      const goods=d && price!==null ? d*price : null;
      const ordering=orders!==null && s!==null ? orders*s : null;
      const holding=h!==null ? q*h/2 : null;
      const basic=[goods,ordering,holding].every(v=>v!==null) ? goods+ordering+holding : null;
      const transitDays=fee(terms,'transit'), capital=amount(terms.capital);
      const extra={
        freight:freight!==null && fx && orders!==null ? orders*freight*fx : null,
        insurance:fee(terms,'insurance')!==null && fx && d ? d*fee(terms,'insurance')*fx : null,
        tax:fee(terms,'tax')!==null && fx && d ? d*fee(terms,'tax')*fx : null,
        transit:transitDays===0 ? 0 : transitDays!==null && capital!==null && goods!==null ? goods*transitDays/365*capital/100 : null
      };
      const unresolved=charges.filter(n=>fee(terms,n)===null || (n==='transit'&&transitDays>0&&capital===null));
      const landed=basic!==null && Object.values(extra).every(v=>v!==null) ? basic+Object.values(extra).reduce((a,b)=>a+b,0) : null;
      result.push({id,q,why:[...why],unit,currency:quote.currency,fx,price,goods,orders,ordering,holding,basic,extra,unresolved,landed});
    }
  }
  return result;
}

export function qualification(rules={},evidence={}) {
  const active=checks.filter(c=>String(rules[c]??'').trim());
  const state=c=>evidence[c]?.rule===rules[c] ? evidence[c]?.state : 'unknown';
  if(!active.length)return 'noRules';
  if(active.some(c=>state(c)==='fail'))return 'fail';
  return active.every(c=>state(c)==='pass')?'pass':'unknown';
}
export function evaluateSuppliers(data,sku,scenario,report){
  const w=scenario.weights||defaultWeights, quantity=integer(scenario.quantity);
  const measured=report?.sku===sku&&['manual','external'].includes(report.source) ? report.suppliers||[] : [];
  const quotes=(data.quotes||[]).filter(q=>q.sku===sku);
  const ids=new Set([...quotes.map(q=>q.supplier_id),...(data.locations||[]).filter(p=>p.kind==='supplier').map(p=>p.id)]);
  const rows=[...ids].map(id=>{
    const quote=quotes.find(q=>q.supplier_id===id), observed=measured.find(v=>v.id===id), currency=quote?.currency;
    const feasible=quote?!!applicable(quantity,termsFor(scenario,quote,data)):null;
    const unit=feasible?tierUnitPrice(data,quote,quantity):null, fx=fxFor(scenario,currency);
    return {id,eligible:qualification(scenario.rules,scenario.evidence?.[key(id)]),unit,currency,feasible,
      price:unit!==null && fx ? unit*fx : null,observed};
  });
  const prices=rows.filter(r=>r.eligible==='pass'&&r.price!==null).map(r=>r.price);
  const min=prices.length?Math.min(...prices):null;
  const weightsValid=metrics.every(m=>amount(w[m])!==null)&&Math.abs(metrics.reduce((sum,m)=>sum+Number(w[m]),0)-100)<1e-7;
  for(const row of rows){
    const obs=row.observed;
    const normalized={price:row.price!==null&&min!==null ? min/row.price :null,
      quality:obs?.tested>0 ? obs.passed/obs.tested : null,
      delivery:obs?.deliveries>0 ? obs.on_time/obs.deliveries : null};
    row.contributions={};row.total=null;
    if(row.eligible!=='pass' || row.feasible===false || !weightsValid)continue;
    for(const m of metrics){
      row.contributions[m]=Number(w[m])===0 ? 0 : normalized[m]===null ? null : Number(w[m])*normalized[m];
    }
    if(metrics.every(m=>row.contributions[m]!==null))row.total=metrics.reduce((sum,m)=>sum+row.contributions[m],0);
  }
  return rows.sort((a,b)=>(b.total??-1)-(a.total??-1));
}

export function comparisonStamp(quote,basis,unit,revision) {
  const fields=[quote.sku,quote.supplier_id,quote.currency,unit,basis.quantity,basis.spec,basis.terms,basis.names];
  if(revision!=null)fields.push(revision);
  return JSON.stringify(fields);
}
export function compareBreakdowns(data,sku,scenario){
  const basis=scenario.basis||{}, quantity=integer(basis.quantity);
  const names=Array.isArray(basis.names)?basis.names:[], offers=[];
  const valid=quantity && basis.spec?.trim() && basis.terms?.trim() && names.length>0;
  for(const quote of (data.quotes||[]).filter(q=>q.sku===sku)){
    const unit=quantity?tierUnitPrice(data,quote,quantity):null;
    const saved=scenario.breakdowns?.[offerKey(quote)]||{};
    const basisOk=valid && quote.currency===basis.currency && applicable(quantity,termsFor(scenario,quote,data)) && unit!==null;
    const stamp=comparisonStamp(quote,basis,unit,publishedTerms(data,quote)?.revision);
    const confirmed=!!basisOk && saved.stamp===stamp;
    const parts=names.map((_,i)=>amount(saved.parts?.[i]));
    const reconciled=confirmed && parts.every(v=>v!==null) && Math.abs(parts.reduce((a,b)=>a+b,0)-unit)<0.00500001;
    offers.push({id:quote.supplier_id,currency:quote.currency,unit,confirmed,reconciled,parts});
  }
  const comparable=offers.filter(x=>x.confirmed), detailed=comparable.filter(x=>x.reconciled);
  const minimum=comparable.length?Math.min(...comparable.map(x=>x.unit)):null;
  const best=names.map((_,i)=>detailed.length>=2?Math.min(...detailed.map(x=>x.parts[i])):null);
  return {offers,minimum,best,target:detailed.length>=2?best.reduce((a,b)=>a+b,0):null};
}
