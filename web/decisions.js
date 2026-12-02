import { mountOperations } from './decision-operations.js';

const groups = {
  planning:['本周采购清单','Weekly buying list'],
  sourcing:['比价与评选','Costs & supplier selection'],
  ledger:['采购与核算','Purchasing & accounts'],
  operations:['履约规划','Fulfilment planning'],
  quotes:['报价变更审核','Quote change review'],
  impact:['交期与中断影响','Delivery impact'],
  intake:['询价与收货检查','RFQ & receiving'],
  quotecheck:['适用报价助手','Quote applicability'],
};
let current='planning', selection=null,previousBinding=null;
export function clearDecisionSelection(){selection=null;}
export function setDecisionGroup(group,next=null){
  if(Object.hasOwn(groups,group)){current=group;selection=next;}
}
export function decisionNavigation(t){
  return '<div class="analysis-tabs decision-nav" aria-label="'+t('决策模块','Decision tools')+'">'+
    Object.entries(groups).map(([key,label])=>'<button type="button" class="secondary" data-decision="'+key+'" aria-pressed="'+(key===current)+'">'+t(...label)+'</button>').join('')+'</div>';
}
const renders={
  operations:async()=>mountOperations,
  planning:async()=>(await import('./decision-planning.js')).mountPlanning,
  sourcing:async()=>(await import('./decision-sourcing.js')).mountSourcing,
  ledger:async()=>(await import('./decision-ledger.js')).mountLedger,
  quotes:async()=>(await import('./decision-quote-review.js')).mountQuoteReview,
  impact:async()=>(await import('./decision-impact.js')).mountImpact,
  intake:async()=>(await import('./decision-intake.js')).mountIntake,
  quotecheck:async()=>(await import('./decision-quote-check.js')).mountQuoteCheck,
};
export async function mountDecision(host,base,openDecision){
  const {t,esc,api,data}=base, group=current;
  const nav=host.parentElement.querySelector('.decision-nav');
  nav.onclick=e=>{const b=e.target.closest('[data-decision]');if(b)openDecision(b.dataset.decision,null);};
  const binding=data.write_target+':'+(data.market_scope_id||'');
  if(previousBinding!==null&&previousBinding!==binding)clearDecisionSelection();
  previousBinding=binding;
  const settingsGroup=group==='impact'?'planning':group;
  const path='/api/decision/settings/'+settingsGroup;
  const needsSettings=['planning','ledger','sourcing','operations'].includes(settingsGroup);
  const needsRecords=['planning','ledger','impact','intake','quotecheck'].includes(group);
  async function mount(){
    host.innerHTML='<p class="muted" role="status">'+t('正在读取决策数据…','Loading decision data…')+'</p>';
    try{
      const [draw,saved,records]=await Promise.all([renders[group](),needsSettings?api(path+'?'+new URLSearchParams({binding})):Promise.resolve({revision:0,settings:{}}),
        needsRecords?api('/api/decision/records'):null]);
      if(!host.isConnected||group!==current)return;
      if(records&&records.write_target!==data.write_target)throw Error(t('数据源已变更，请刷新工作台。','Data source changed. Refresh the workspace.'));
      let revision=saved.revision;
      const ctx={...base,settings:saved.settings,selection:selection?.sku&&selection.sku!==base.sku?null:selection,records,openDecision,reloadRecords:base.onSaved,
        async saveSettings(next){
          if(!host.isConnected||group!==current)throw Error(t('页面已变更，请重新打开方案。','The page changed. Reopen this scenario.'));
          const result=await api(path,'PUT',{binding,revision,settings:next});
          revision=result.revision;ctx.settings=result.settings;return result.settings;
        }};
      await draw(host,ctx);
    }catch(error){
      if(!host.isConnected)return;
      host.innerHTML='<p class="notice bad" role="alert">'+esc(error.message)+'</p><button class="secondary" type="button">'+t('重试','Retry')+'</button>';
      host.querySelector('button').onclick=mount;
    }
  }
  await mount();
}
