// The basemap is shared across SKU views. A provider key stays in this window's
// memory and is sent only to the provider selected by satelliteSource().
let mode='map';
let providerKey='';

export class SatelliteView {
  constructor(root,lang,draft) {
    this.root=root;
    this.lang=lang;
    this.t=(zh,en)=>lang==='en'?en:zh;
    const t=this.t;
    this.frame=root.querySelector('[data-tm-imagery]');
    this.canvas=root.querySelector('[data-tm-satellite]');
    this.panel=root.querySelector('.tm-imagery-panel');
    this.credits=root.querySelector('.tm-attribution');
    this.switcher=root.querySelector('.tm-basemap-switch');
    this.switcher.setAttribute('aria-label',t('底图','Basemap'));
    this.switcher.innerHTML=['map','satellite'].map((id,i)=>'<button type="button" data-tm-basemap="'+id+'">'+
      (i?t('卫星','Satellite'):t('地图','Map'))+'</button>').join('');
    this.panel.innerHTML='<div class="tm-imagery-row"><span role="status" data-tm-imagery-status></span>'+
      '<button type="button" class="jump" data-tm-retry hidden>'+t('重试','Retry')+'</button>'+
      '<details class="tm-image-settings"><summary>'+t('影像来源','Imagery sources')+'</summary>'+
      '<form class="tm-image-form"><strong data-tm-source-label></strong><p>'+t('可接入自己的 MapTiler 账号，查看其覆盖地区的高清影像。','Connect your MapTiler account for high-resolution imagery where available.')+'</p>'+
      '<label>MapTiler API key<input type="password" required maxlength="160" autocomplete="off" spellcheck="false" data-tm-image-key></label>'+
      '<div><button type="submit" class="secondary">'+t('本次使用','Use for this session')+'</button> '+
      '<button type="button" class="quiet" data-tm-no-key>'+t('恢复开放影像','Use open imagery')+'</button></div></form></details></div>';
    this.status=this.panel.querySelector('[data-tm-imagery-status]');
    this.retry=this.panel.querySelector('[data-tm-retry]');
    this.events=new AbortController();
    const opts={signal:this.events.signal};
    this.switcher.addEventListener('click',e=>{
      const choice=e.target.closest('[data-tm-basemap]')?.dataset.tmBasemap;
      if(choice && choice!==mode){mode=choice;this.syncMode();this.paint();}
    },opts);
    this.retry.addEventListener('click',()=>this.restart(),opts);
    this.panel.querySelector('form').addEventListener('submit',e=>{
      e.preventDefault();
      const input=this.panel.querySelector('[data-tm-image-key]');
      const key=input.value.trim();
      if(!key)return;
      providerKey=key; input.value='';
      this.panel.querySelector('details').open=false;
      this.restart();
    },opts);
    this.panel.querySelector('[data-tm-no-key]').addEventListener('click',()=>{
      providerKey='';
      this.panel.querySelector('[data-tm-image-key]').value='';
      this.panel.querySelector('details').open=false;
      this.restart();
    },opts);
    this.syncMode();
    if(draft){
      this.panel.querySelector('.tm-image-settings').open=true;
      const input=this.panel.querySelector('[data-tm-image-key]');
      input.value=draft.value;
      input.setSelectionRange(draft.start,draft.end);
    }
  }
  // Transfer only an open editor to the replacement DOM for this SKU.
  // Unsubmitted text never leaves the current view or enters providerKey.
  openDraft(){
    if(this.panel.hidden || !this.panel.querySelector('.tm-image-settings').open)return;
    const input=this.panel.querySelector('[data-tm-image-key]');
    return {value:input.value,start:input.selectionStart,end:input.selectionEnd};
  }
  syncMode(){
    const active=mode==='satellite';
    for(const button of this.switcher.children)button.setAttribute('aria-pressed',String(button.dataset.tmBasemap===mode));
    this.root.classList.toggle('tm-satellite-mode',active);
    this.frame.style.display=active?'':'none';
    this.panel.hidden=!active;
    this.panel.querySelector('[data-tm-no-key]').hidden=!providerKey;
    if(!active){
      this.stopLayer();
      this.credits.textContent='Natural Earth';
      this.status.textContent='';
    }
  }
  stopLayer(){
    this.source=null;
    this.layer?.destroy();
    this.layer=null;
  }
  restart(){
    this.stopLayer();
    this.syncMode();
    this.paint();
  }
  update(camera,width,height){
    this.view={camera,width,height};
    this.frame.setAttribute('width',width);
    this.frame.setAttribute('height',height);
    this.paint();
  }
  paint(){
    if(!this.view || mode!=='satellite' || this.events.signal.aborted)return;
    if(!this.modules){
      if(!this.pending){
        this.showStatus({state:'loading'});
        this.pending=Promise.all([import('./satellite-layer.js'),import('./satellite-sources.js')])
          .then(modules=>{this.modules=modules;this.paint();})
          .catch(()=>{if(mode==='satellite' && !this.events.signal.aborted)this.showStatus({state:'unavailable'});})
          .finally(()=>{this.pending=null;});
      }
      return;
    }
    const [{createSatelliteLayer},{satelliteSource}]=this.modules;
    const {camera,width,height}=this.view;
    const source=satelliteSource(camera,width,height,providerKey);
    if(source.tileUrl!==this.source?.tileUrl){
      this.stopLayer();
      this.source=source;
      this.panel.querySelector('[data-tm-source-label]').textContent=this.lang==='en'?source.labelEn:source.labelZh;
      this.credits.innerHTML=typeof source.attributionHtml==='function'?source.attributionHtml(this.lang):source.attributionHtml;
      this.showStatus({state:'loading'});
      this.layer=createSatelliteLayer(this.canvas,source,status=>{
        if(this.source===source && !this.events.signal.aborted)this.showStatus(status);
      });
    }
    this.layer.update(camera,width,height);
    if(this.lastStatus?.state==='ready')this.showStatus(this.lastStatus);
  }
  showStatus(status){
    this.lastStatus=status;
    const {state,zoom}=status;
    this.status.dataset.state=state;
    if(Number.isFinite(zoom))this.canvas.dataset.tileZoom=zoom;
    const t=this.t;
    let message='';
    if(state==='loading')message=t('正在载入卫星影像…','Loading imagery…');
    if(state==='partial')message=t('部分影像未载入，相应区域显示地图。','Some imagery is unavailable. The map fills those areas.');
    if(state==='unavailable')message=providerKey?t('影像未载入。请检查网络或 MapTiler 密钥后重试。','Imagery unavailable. Check the connection or MapTiler key and retry.'):
      t('影像未载入，当前显示地图。请检查网络后重试。','Imagery unavailable. Showing the map. Check the connection and retry.');
    if(state==='outside')message=t('此处超出影像覆盖，显示地图。','Outside imagery coverage. Showing the map.');
    if(state==='ready' && this.source?.coverage==='world' && zoom>=this.source.maxZoom)
      message=t('已达到开放影像的最高分辨率。「影像来源」可接入全球高清影像。','Open imagery is at its native limit. Connect a high-resolution provider under Imagery sources.');
    if(message!==this.status.textContent)this.status.textContent=message;
    this.retry.hidden=state!=='partial' && state!=='unavailable';
  }
  destroy(){
    this.events.abort();
    this.stopLayer();
  }
}
