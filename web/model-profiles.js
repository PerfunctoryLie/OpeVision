export async function mountModelProfiles(root,{t,esc,api,onSaved}) {
  if (!root) return;
  let listing, busy=false, message='';
  const button=(id,action,text,disabled=false)=>'<button type="button" class="secondary" data-model-id="'+esc(id)+'" data-model-action="'+action+'" '+(disabled?'disabled':'')+'>'+esc(text)+'</button>';
  function render() {
    const rows=listing.profiles;
    const content=rows.map(p=>
      '<div class="source-row"><div class="grow"><strong>'+esc(p.label||p.model)+'</strong><div class="mono">'+
      esc(p.model+' · '+p.base_url)+'</div></div>'+
      button(p.id,'activate',p.active?t('当前模型','Active model'):t('使用模型','Use model'),p.active||busy)+
      button(p.id,'remove',t('移除','Remove'),busy)+'</div>').join('');
    root.innerHTML='<section class="sheet"><div class="sheet-heading"><h2>'+t('已配置的 AI 模型','Configured AI models')+'</h2></div>'+
      (content || '<p class="muted">'+t('尚未添加模型。通过「配置 API」保存模型后可在此切换。','No models yet. Save one through Configure API to switch here.')+'</p>')+
      '<div role="status" class="error-text">'+esc(message)+'</div></section>';
  }
  try {
    listing=await api('/api/ai/connection/profiles');
  } catch (error) {
    root.innerHTML='<div role="status" class="error-text">'+esc(error.message)+'</div>';
    return;
  }
  render();
  async function change(id,dialog) {
    const path='/api/ai/connection/profiles/'+encodeURIComponent(id);
    busy=true;
    if (root.isConnected) render();
    dialog?.querySelectorAll('button').forEach(b=>b.disabled=true);
    try {
      listing=await api(dialog?path:path+'/activate',dialog?'DELETE':'POST',{});
      dialog?.close();
      await onSaved?.('ai');
    } catch (error) {
      message=error.message;
      if(dialog) {
        dialog.querySelector('[role=status]').textContent=message;
        dialog.querySelectorAll('button').forEach(b=>b.disabled=false);
      }
    } finally {
      busy=false;
      if (root.isConnected) render();
    }
  }
  root.onclick=async event=>{
    const target=event.target.closest('[data-model-action]');
    if (!target || busy) return;
    const {modelAction:action,modelId:id}=target.dataset;
    message='';
    if (action==='activate') { await change(id); return; }
    const p=listing.profiles.find(row=>row.id===id);
    if (!p) return;
    const remaining=listing.profiles.find(row=>row.id!==id);
    const after=p.active?t('移除后将使用','After removal, use ')+(remaining?.label||remaining?.model||t('本地查询','local query')):'';
    const dialog=document.createElement('dialog');
    dialog.id='model-profile-confirm';
    dialog.style.cssText='max-width:min(420px,92vw);border:1px solid var(--line);border-radius:10px;padding:18px;color:var(--ink)';
    dialog.setAttribute('aria-labelledby','model-profile-heading');
    dialog.innerHTML='<h2 id="model-profile-heading">'+t('移除模型档案','Remove model profile')+'</h2><p>'+esc(p.label||p.model)+' · '+esc(p.base_url)+'</p>'+
      '<p>'+esc(t('将移除此档案及保存的凭据。','This removes the profile and its saved credential. ')+after)+'</p><p role="status"></p>'+
      button(id,'confirm',t('确认移除','Confirm removal'))+' '+button(id,'cancel',t('取消','Cancel'));
    document.body.append(dialog);
    dialog.addEventListener('close',()=>dialog.remove(),{once:true});
    dialog.showModal();
    dialog.querySelector('[data-model-action=cancel]').onclick=()=>dialog.close();
    dialog.querySelector('[data-model-action=confirm]').onclick=()=>void change(id,dialog);
  };
}
