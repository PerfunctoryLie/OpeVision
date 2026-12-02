export function mappingControls(container, {source, config, t, esc, api}) {
  const initial=config.mapping || {};
  const details=container.querySelector('details'), content=container.querySelector('[data-map-fields]');
  let built=false, loading=false;
  async function build() {
    if(!details.open||built||loading)return;
    loading=true;
    try{
      const tables=await api('/api/connections/'+source+'/schema');
      const field=(table,group,name,placeholder,required)=>{
        const saved=group==='path'?initial[table]?.path:initial[table]?.[group]?.[name];
        const caption=group==='path'?t('JSON 数组路径','JSON array path'):name+(required?' *':'');
        return `<label>${esc(caption)}<input data-map-table="${esc(table)}" data-map-group="${group}" data-map-column="${esc(name)}" maxlength="240" value="${esc(saved||'')}" placeholder="${esc(placeholder)}" spellcheck="false"></label>`;
      };
      content.innerHTML=Object.entries(tables).map(([table,info])=>`<details><summary>${esc(table)}${info.optional?' · '+t('可选','optional'):''}</summary><div class="form-fields">
        ${field(table,'path','',table,false)}${info.columns.map(key=>field(table,'columns',key,key,info.required_columns.includes(key))).join('')}
        ${info.row_columns?`<div class="full muted">${t('rows 中每笔观察的来源字段','Source fields within each observations row')}</div>${info.row_columns.map(key=>field(table,'row_columns',key,key,key==='date')).join('')}`:''}
        </div></details>`).join('');
      built=true;
    }catch(e){content.textContent=e.message;}finally{loading=false;}
  }
  details.addEventListener('toggle',()=>void build());
  return ()=>{
    if(!built)return initial;
    const result={};
    for(const input of content.querySelectorAll('[data-map-table]')){
      const value=input.value.trim();
      if(!value)continue;
      const {mapTable:table,mapGroup:group,mapColumn:key}=input.dataset;
      const entry=result[table]||={};
      if(group==='path')entry.path=value;
      else (entry[group]||={})[key]=value;
    }
    return result;
  };
}

export async function mountSourceProfiles(host,{t,esc,api,onSaved}) {
  if(!host)return;
  try {
    const status=await api('/api/connections/profiles');
    if(!host.isConnected)return;
    const names={sales:t('销售库','Sales'),supply:t('供应商库','Suppliers'),inventory:t('我的库存','Inventory')};
    const rows=Object.entries(status).flatMap(([kind,group])=>group.items.map(profile=>{
      const active=profile.id===group.active, id=esc(profile.id), note=active?t('使用中','Active'):t('已保存','Saved');
      return `<tr><td>${names[kind]}</td><td>${esc(profile.label||names[kind])}<div class="mono">${esc(profile.url)}</div></td><td>${note}</td><td>
      <button class="jump" data-profile-activate="${id}" data-source="${kind}" ${active||group.removed?'disabled':''}>${t('切换','Activate')}</button>
      <button class="quiet" data-profile-remove="${id}" data-active="${active}" data-source="${kind}">${t('移除配置','Remove profile')}</button></td></tr>`;
    }));
    host.innerHTML=`<section class="sheet"><div class="sheet-heading"><h2>${t('已保存的业务连接','Saved business connections')}</h2></div>
      ${rows.length?`<div class="sd-tablewrap"><table class="sd-table"><thead><tr>${[t('业务库','Source'),t('连接','Connection'),t('状态','Status'),t('操作','Action')].map(x=>'<th>'+x+'</th>').join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`:
       `<p class="empty-text">${t('暂无已保存配置。可在业务库的「配置 API」中添加。','No saved profiles. Use Configure API on a business source to add one.')}</p>`}<div data-profile-feedback role="status"></div></section>`;
    const feedback=host.querySelector('[data-profile-feedback]');
    host.onclick=async event=>{
      const btn=event.target.closest('button[data-source]');if(!btn)return;
      const kind=btn.dataset.source, remove=btn.hasAttribute('data-profile-remove'), id=remove?btn.dataset.profileRemove:btn.dataset.profileActivate;
      const path='/api/connections/'+kind+'/profiles/'+encodeURIComponent(id);
      const controls=[...host.querySelectorAll('button')], previous=controls.map(button=>button.disabled);
      async function apply(dialog=null){
        controls.forEach(button=>button.disabled=true);
        const message=dialog?.querySelector('[role=status]')||feedback;
        message.textContent=t('正在更新…','Updating…');
        if(dialog)dialog.querySelectorAll('button').forEach(button=>button.disabled=true);
        try{
          await api(path+(remove?'':'/activate'),remove?'DELETE':'POST',{},30000);
          dialog?.close();
          await onSaved(kind);
          if(host.isConnected)await mountSourceProfiles(host,{t,esc,api,onSaved});
        }catch(e){
          message.textContent=e.message;
          if(dialog)dialog.querySelectorAll('button').forEach(button=>button.disabled=false);
          controls.forEach((button,i)=>button.disabled=previous[i]);
        }
      }
      if(remove) {
        // The dashboard periodically replaces its main content. Keep confirmations
        // outside that content until the operator explicitly confirms or cancels.
        const profile=status[kind].items.find(item=>item.id===id);
        const dialog=document.createElement('dialog');dialog.id='source-profile-confirm';
        dialog.style.cssText='max-width:min(420px,92vw);border:1px solid var(--line);border-radius:10px;padding:18px;color:var(--ink)';
        dialog.setAttribute('aria-labelledby','source-profile-heading');
        dialog.innerHTML=`<h2 id="source-profile-heading">${t('移除连接配置','Remove connection profile')}</h2>
          <p>${esc(profile?.label||names[kind])} · ${esc(profile?.url||'')}</p>
          <p>${t('将清除此配置及保存的凭据。若正在使用，业务库会切回本机。','This clears the saved profile and its credential. An active source returns to its local database.')}</p>
          <p role="status"></p><button class="secondary" data-confirm>${t('确认移除','Confirm removal')}</button> <button class="quiet" data-cancel>${t('取消','Cancel')}</button>`;
        document.body.append(dialog);dialog.showModal();
        dialog.addEventListener('close',()=>dialog.remove(),{once:true});
        dialog.querySelector('[data-confirm]').onclick=()=>void apply(dialog);
        dialog.querySelector('[data-cancel]').onclick=()=>dialog.close();
      } else await apply();
    };
  }catch(e){if(host.isConnected)host.textContent=e.message;}
}
