import assert from 'node:assert/strict';
import test from 'node:test';
import {projectPair, defaultPolicy, isoDay, calendarDay} from '../web/decision-planning-model.js';
import {getSalesPlanningExplanation,mountSalesPlanning} from '../web/sales-planning.js';
import {mountPlanning} from '../web/decision-planning.js';
import {mountIntake,suggestValve} from '../web/decision-intake.js';
import {benchmarkUnitPrice,priceSummary} from '../web/price-analysis.js';
import {staffing,pert} from '../web/decision-operations.js';

const now=Date.parse('2026-11-09T00:00:00+08:00'),week=7*86400000;
const order=(qty,i)=>({id:'SO'+i,sku:'V',warehouse_id:'W',qty,shipped_qty:qty,status:'shipped',created_at:new Date(now+i*week+1000).toISOString()});
const policy={...defaultPolicy,mode:'manual'};
const project=orders=>projectPair({sku:'V',warehouse:'W',onHand:0,lines:[],policy,now,orders});
const q={sku:'V',supplier_id:'S',currency:'HKD',unit_price:10};
const prices={quotes:[q],quote_tiers:[{...q,min_qty:500,unit_price:8}],quote_version_terms:[{sku:'V',supplier_id:'S',moq:1200,pack_size:100}]};
test('RFQ preserves mixed and fractional sizes and flags ambiguous quantities',()=>{
 for(const n of ['1','1/2','1 1/2','1-1/2','1.5']){
  const s=suggestValve('Ball valve NPS '+n+' Class 150 WCB flanged 20 pcs');
  assert.equal(s.size,'NPS '+n);assert.equal(s.quantity,20);assert.equal(s.material,'WCB');
 }
 for(const qty of ['10至20件','10~20件','10–20件','10-20件','10 to 20 pcs','10件至20件','10 pcs to 20 pcs','20.5件','-20件']){
  assert.equal(suggestValve('球阀 DN50 PN16 法兰 '+qty).quantity,'',qty);
 }
 assert.equal(suggestValve('316L 1,200件').quantity,1200);
});
test('benchmark checks MOQ, whole packs, dates and tiers',()=>{
 assert.equal(benchmarkUnitPrice(prices,undefined,1000),null);
 assert.equal(benchmarkUnitPrice({...prices,external_quote_source:true,quote_version_terms:[]},q,1200),null);
 for(const [qty,price] of [[1000,null],[1200,8],[1250,null]]){
  assert.equal(benchmarkUnitPrice(prices,q,qty),price);assert.equal(priceSummary(prices,q,qty).selected,price);
 }
 for(const dates of [{effective_to:'2001-01-01'},{effective_from:'2099-01-01'}]){
  assert.equal(benchmarkUnitPrice({...prices,quote_version_terms:[{...prices.quote_version_terms[0],...dates}]},q,1200),null);
 }
});
test('fractional weekly demand accumulates and the first shortage triggers replenishment',()=>{
 const r=project([order(1,-4),order(1,-2)]);
 assert.equal(r.stats.usable,true);
 const expected=Array.from({length:12},(_,i)=>r.forecast[Math.min(i,3)]).reduce((a,b)=>a+b);
 assert.equal(r.weeks.reduce((a,b)=>a+b.residual,0),Math.round(expected));assert.ok(r.quantity>0);
});
test('backlog and same-week bookings consume the correct forecast buckets',()=>{
 const hist=[-4,-3,-2,-1].map(i=>order(100,i));
 Object.assign(hist.at(-1),{shipped_qty:0,status:'pending',due_date:'2026-11-06'});
 assert.equal(project(hist).weeks[0].residual,100);
 delete hist.at(-1).due_date;assert.equal(project(hist).weeks[0].residual,0);
 hist.at(-1).due_date='2026-11-10';
 assert.equal(project(hist).weeks[0].residual,0);
});
test('sales draft uses active terms for selected vendor and rechecks invalid overrides',()=>{
 const clock=Date.now;Date.now=()=>now;
 try {
  const data={...prices,quote_version_terms:[{...prices.quote_version_terms[0],moq:100,pack_size:10}],products:[{sku:'V',unit:'units'}],locations:[],balances:[],orders:[-4,-3,-2,-1].map(i=>order(7,i))};
  const opts={sku:'V',data,lang:'en'};
  assert.match(getSalesPlanningExplanation(opts),/MOQ 100 and pack 10 give 100/);
  const el={querySelector:()=>null};mountSalesPlanning(el,opts);
  el.onchange({target:{dataset:{planField:'moq'},type:'number',reportValidity:()=>true,valueAsNumber:1}});
  assert.match(el.innerHTML,/data-plan-action="draft"[^>]*disabled/);
 } finally {Date.now=clock;}
});
test('outage excludes pre-existing shortages but shows a later ready date with unchanged shortage',()=>{
 const clock=Date.now;Date.now=()=>now;
 try{
  const sales={...order(10,-1),shipped_qty:0,due_date:'2026-11-09'};
  const data={balances:[{sku:'V',warehouse_id:'W',qty:0}],orders:[sales],locations:[{id:'S',kind:'supplier'}],lots:[],quotes:[q]};
  for(const withLine of [false,true]){
   const records={available:true,purchase_lines:withLine?[{sku:'V',warehouse_id:'W',supplier_id:'S',open_qty:10,expected_date:'2026-11-10'}]:[],order_margins:[sales],lot_values:[]};
   const host={querySelector:()=>null};mountPlanning(host,{data,records,sku:'V',t:(z,en)=>en});
   host.onchange({target:{name:'planView',value:'disruption'}});
   const panel=host.innerHTML.split('Open orders at risk').at(-1);
   if(withLine){assert.match(panel,/SO-1/);assert.match(panel,/2026-11-10/);assert.match(panel,/<td>0<\/td>/);}
   else assert.doesNotMatch(panel,/SO-1/);
  }
 } finally{Date.now=clock;}
});
test('retrying the same RFQ or receiving form retains its id after a lost response',async()=>{
 const original=globalThis.FormData;
 const fields={description:'valve',inspector:'A',observation:'box damaged',result:'hold'};
 globalThis.FormData=class{get(k){return fields[k]||'';}getAll(){return [];}};
 try{
  for(const kind of ['rfq','check']){
   const host={querySelector:()=>null,isConnected:true},ids=[];
   const receipt={lot:{sku:'V',receipt_id:'R',lot_id:'L',received_qty:1},purchases:[],cases:[]};
   const ctx={sku:'V',selection:kind==='check'?{lot:'L'}:{},data:{},records:{available:true,purchase_lines:[],lot_values:[]},t:z=>z,esc:s=>String(s??''),option:()=>'',table:()=>'',sheet:(h,s)=>s,loc:x=>x,api:async(p,m,v)=>{
    if(m==='PUT'||m==='POST'){ids.push(v.id);throw Error('lost response');}
    return p.includes('/lot?')?receipt:{rows:[],bindings:[]};
   }};
   await mountIntake(host,ctx);
   const form={dataset:{irForm:kind},querySelector:()=>({})};
   const e={target:{closest:()=>form},preventDefault(){}};
   await host.onsubmit(e);await host.onsubmit(e);
   assert.equal(ids.length,2);assert.equal(ids[0],ids[1]);
  }
 } finally{globalThis.FormData=original;}
});
test('staffing and parallel-path project scheduling remain correct',()=>{
 assert.deepEqual(staffing(800,100,8,10),{present:1,roster:2});
 assert.equal(pert([['A','',1],['B','A',3],['C','A',2],['D','B,C',2]].map(([id,deps,t])=>({id,deps,o:t,m:t,p:t}))).duration,6);
});

test('draft button verifies a fresh snapshot before showing the order quantity',async()=>{
 const clock=Date.now;Date.now=()=>now;
 try{
  for(const same of [false,true]){
   const status={textContent:''},trigger={dataset:{planAction:'draft'},disabled:false,isConnected:true};
   const root={querySelector:s=>s==='[data-plan-status]'?status:null};
   const data={...prices,assistant_revision:'before',locations:[],products:[{sku:'V',unit:'units'}],balances:[],orders:[-4,-3,-2,-1].map(i=>order(7,i))};
   mountSalesPlanning(root,{sku:'V',lang:'en',data,sourceKey:'freshness-'+same,api:async()=>({assistant_revision:same?'before':'after'})});
   await root.onclick({target:{closest:()=>trigger}});
   if(same)assert.match(root.innerHTML,/data-plan-draft/);
   else {assert.doesNotMatch(root.innerHTML,/data-plan-draft/);assert.match(status.textContent,/Data changed/);}
  }
 }finally{Date.now=clock;}
});

test('overdue in-transit counts as arriving today and is marked', () => {
  const today = calendarDay(now);
  const line = {expected_date: isoDay(today - 2), open_qty: 100, supplier_id: 'S'};
  const openOrder = {id: 'O1', qty: 80, shipped_qty: 0, created_at: new Date(now).toISOString(), due_date: isoDay(today)};

  const r = projectPair({sku: 'V', warehouse: 'W', onHand: 0, orders: [openOrder], lines: [line], policy, now});

  assert.equal(r.overdue, 100);
  assert.equal(r.undated, 0);
  assert.equal(r.next, today);
  assert.equal(r.shortages.filter(s => s.id === 'O1').length, 0);
});
