import {mappingControls} from './source-profiles.js';

export function openConnectionEditor({kind, sources, ai, t, esc, sourceLabel, api, setBusy, onSaved, onConflict}) {
  const dialog = document.querySelector('#editor');
  const body = document.querySelector('#editor-body');
  const kinds = ['sales', 'supply', 'inventory', 'ai'].filter(k => k === 'ai' ? ai : sources?.[k]);
  const kindName = k => k === 'ai' ? t('AI 模型', 'AI model') : sourceLabel(k);

  function render(selected) {
    const model = selected === 'ai';
    const config = model ? ai : sources[selected];
    const secretSaved = model ? config.has_key : config.has_token;
    const reuseHint = model
      ? t('地址和模型均相同可留空沿用已存密钥','Leave blank to reuse the key for the same URL and model')
      : t('同一地址可留空沿用已存凭据','Leave blank to reuse the credential for this address');
    const url = (model ? config.base_url : config.url) || '';
    const groups = {sales:'orders, revisions', supply:'products, locations, quotes', inventory:'receipts, lots, balances, allocations'};
    const help = model
      ? t('使用兼容 Chat Completions 的服务地址，例如 https://api.deepseek.com。测试仅发送一条简短消息。', 'Use a Chat Completions compatible endpoint such as https://api.deepseek.com. Testing sends one short message.')
      : t('填写返回 JSON 的 GET 地址。此类型读取以下数据表：', 'Enter a GET endpoint that returns these JSON arrays: ') + groups[selected];
    body.innerHTML = `<div class="dialog-head"><h2 id="editor-title">${t('配置 API 连接','Configure API connection')}</h2>
      <button type="button" class="quiet" data-act="close-modal" aria-label="${t('关闭','Close')}">×</button></div>
      <form id="connection-form" autocomplete="off"><div class="form-fields">
        <label class="full">${t('备注','Connection name')}<input id="connection-label" maxlength="80" value="${esc(config.label || '')}" placeholder="${esc(kindName(selected))}"></label>
        <label class="full">${t('连接类型','Connection type')}<select id="connection-kind">${kinds.map(k => `<option value="${k}" ${k===selected?'selected':''}>${esc(kindName(k))}</option>`).join('')}</select></label>
        <label class="full">${t('API 链接','API URL')}<input type="url" id="connection-url" required maxlength="2048" spellcheck="false" value="${esc(url)}" placeholder="${model?'https://api.deepseek.com':'https://…/api/state'}"></label>
        <div class="full muted">${esc(help)}</div>
        ${model?'':`<div class="full" data-mapping-editor><details><summary>${t('字段映射','Map fields')}</summary><p class="subline">${t('留空使用工作台字段名。展开目标表，填写你的数组路径与列名；可用 data.orders 或 /data/orders 指定嵌套位置。星号表示必需字段。','Leave blank to use workspace names. Open a table to set your array path and field names. For nested keys use data.orders or /data/orders. Asterisks mark required fields.')}</p><div data-map-fields></div></details></div>`}
        ${model?'':`<label class="full">${t('业务权限','Business access')}<select id="connection-access"><option value="read">${t('只读','Read only')}</option><option value="write" ${config.access==='write'?'selected':''}>${t('申请兼容工作台写回','Request writes to a compatible workspace')}</option></select></label>`}
        ${!model&&config.mode==='api'?`<label class="full">${t('保存方式','Save as')}<select id="connection-strategy"><option value="update">${t('更新当前配置','Update current profile')}</option><option value="new">${t('另存为同类型新配置','Create another profile for this source')}</option></select></label>`:''}
        ${model?`<label class="full">${t('模型名称','Model ID')}<input id="connection-model" required maxlength="160" spellcheck="false" value="${esc(config.model || '')}" placeholder="deepseek-chat"></label>`:''}
        <label class="full">${model?'API Key':t('Bearer Token（选填）','Bearer token (optional)')}<input id="connection-secret" maxlength="8192" type="password" autocomplete="new-password" spellcheck="false"
          placeholder="${secretSaved?reuseHint:t('输入凭据','Enter credential')}"></label>
        <p class="full muted">${model?t('启用后，提问时会将当前产品的业务数据发给此模型。','When enabled, questions send the current product’s business data to this model.'):t('申请写回时，请填写兼容工作台的 /api/state 地址及其写入令牌。可独立授权供应商报价或库存盘点；收发货等跨库操作需三库授权同一目标。','Write access requires a compatible /api/state endpoint and its writer token. Quotes and stock counts use one source; cross-database actions require all three to authorize the same target.')}</p>
      </div><p id="connection-result" class="connection-result" role="status" aria-live="polite"></p>
      <div class="dialog-actions"><button type="button" id="connection-test" class="secondary">${t('测试连接','Test connection')}</button>
        <button type="submit" id="connection-save" class="primary">${t('保存并启用','Save and enable')}</button></div></form>`;
    const form = body.querySelector('form');
    const fields = id => form.querySelector('#connection-' + id);
    const readMapping = model?null:mappingControls(form.querySelector('[data-mapping-editor]'),{source:selected,config,t,esc,api});
    fields('strategy')?.addEventListener('change',()=>{
      fields('secret').placeholder=fields('strategy').value==='new'?t('新配置的令牌（选填）','Token for the new profile (optional)'):t('同一地址可沿用已存凭据','Leave blank to reuse the credential at this address');
    });
    const result = fields('result');
    fields('kind').addEventListener('change', event => render(event.target.value));
    form.addEventListener('input', () => { result.textContent = ''; });
    async function submit(test) {
      if (!form.reportValidity()) return;
      const address = fields('url').value.trim();
      const secret = fields('secret').value;
      const label = fields('label').value.trim() || kindName(selected);
      const payload = model
        ? {mode:'remote', label, base_url:address, model:fields('model').value.trim()}
        : {mode:'api', label, url:address, access:fields('access').value, mapping:readMapping(),
           expected_version:config.edit_version, save_as_new:fields('strategy')?.value==='new'};
      if (secret) payload[model?'api_key':'token'] = secret;
      const path = model ? '/api/ai/connection' : '/api/connections/' + selected;
      setBusy(true);
      const controls = [...body.querySelectorAll('input,select,button')];
      controls.forEach(el => { el.disabled = true; });
      result.classList.remove('error-text');
      result.textContent = test ? t('正在测试连接…','Testing connection…') : t('正在保存…','Saving…');
      try {
        const answer = await api(path + (test?'/test':''), test?'POST':'PUT', payload, 45000);
        if (test) {
          const counts = Object.entries(answer.counts || {}).map(([key,count]) => key + ' ' + count);
          result.textContent = t('连接成功','Connection succeeded') + (counts.length ? ' · ' + counts.join(' · ') : '');
        } else {
          await onSaved(selected);
          dialog.close();
        }
      } catch (err) {
        result.textContent = err.message;
        result.classList.add('error-text');
        if(!model && err.status===409)await onConflict?.();
      } finally {
        setBusy(false);
        controls.forEach(el => { el.disabled = false; });
      }
    }
    fields('test').addEventListener('click', () => void submit(true));
    form.addEventListener('submit', e => { e.preventDefault(); void submit(false); });
  }
  render(kind || kinds[0]);
  dialog.addEventListener('close', () => body.querySelector('#connection-form')?.remove(), {once:true});
  dialog.showModal();
}
