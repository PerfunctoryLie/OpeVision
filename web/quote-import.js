import { differences } from './quote-differences.js';

const LIMIT = 2 * 1024 * 1024;

function base64(file,t) {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onerror=()=>reject(new Error(t('无法读取所选文件。请检查读取权限，关闭占用文件的程序，或另存副本后重新选择。',
      'Cannot read this file. Check access, close apps using the file, or select a saved copy.')));
    reader.onload=()=>resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(file);
  });
}

export function openQuoteImport({suppliers, selectedSupplier, quantity=1, t, esc, api, setBusy, onSuccess}) {
  const dialog=document.querySelector('#editor');
  const body=document.querySelector('#editor-body');
  const options=suppliers.map(s=>'<option value="'+esc(s.id)+'"'+(s.id===selectedSupplier?' selected':'')+'>'+esc(s.name)+' · '+esc(s.id)+'</option>').join('');
  const template=selectedSupplier?'quote-terms-template.xlsx':'quote-template.xlsx';
  body.innerHTML='<div class="dialog-head"><h2 id="editor-title">'+t('导入供应商报价','Import supplier quotes')+'</h2>'+
    '<button type="button" class="quiet" data-act="close-modal" aria-label="'+t('关闭','Close')+'">×</button></div>'+
    '<div class="form-fields"><label class="full">'+t('供应商','Supplier')+
    '<select id="quote-supplier"><option value="">'+t('请选择供应商','Select a supplier')+'</option>'+options+'</select></label>'+
    '<label class="full">'+t('Excel 报价表','Excel quote file')+'<input id="quote-file" type="file" accept=".xlsx"></label></div>'+
    '<p class="subline">'+t('请选择供应商，核对预览中的港币报价，再确认导入。使用模板时请替换示例行。','Select a supplier, review the HKD quotes, then confirm the import. Replace the sample row when using the template.')+
    ' <a href="./'+template+'" download="OpeVision-Quotes.xlsx">'+t('下载模板','Download template')+'</a></p>'+
    '<div id="quote-report" role="status" aria-live="polite"></div><p id="quote-error" class="error-text" role="alert"></p>'+
    '<div class="dialog-actions"><button type="button" class="secondary" id="quote-preview" disabled>'+t('重新核对','Recheck')+
    '</button><button type="button" id="quote-commit" class="primary" disabled>'+t('确认导入','Import quotes')+'</button></div>';
  const supplier=body.querySelector('#quote-supplier'), input=body.querySelector('#quote-file');
  const report=body.querySelector('#quote-report'), error=body.querySelector('#quote-error');
  const preview=body.querySelector('#quote-preview'), commit=body.querySelector('#quote-commit');
  let token=null, payload=null, busy=false;
  function lock(value) {
    busy=value;
    setBusy(value);
    input.disabled=supplier.disabled=value;
    preview.disabled=value||!supplier.value||!input.files.length;
    commit.disabled=value||!token;
    body.querySelector('[data-act=close-modal]').disabled=value;
    body.setAttribute('aria-busy',String(value));
  }
  function clear() {
    token=null;payload=null;
    error.textContent='';report.replaceChildren();
    lock(false);
  }
  async function applyPreview() {
    const {counts}=await api('/api/quotes/import/commit','POST',{...payload,token},30000);
    await onSuccess(counts);
    dialog.close();
  }
  async function inspect() {
    if (busy) return;
    clear();
    const file=input.files[0];
    if (!supplier.value||!file) return;
    if (!file.name.toLowerCase().endsWith('.xlsx')||file.size>LIMIT||!file.size) {
      error.textContent=t('请选择不超过 2 MiB 的 .xlsx 文件。','Choose a nonempty .xlsx file up to 2 MiB.');
      return;
    }
    lock(true);
    report.textContent=t('正在核对报价…','Checking quotes…');
    try {
      payload={supplier_id:supplier.value,quantity,file_name:file.name,file_b64:await base64(file,t)};
      const result=await api('/api/quotes/import/preview','POST',payload,30000);
      const c=result.counts;
      const statuses={insert:t('新增','New'),update:t('更新','Update'),unchanged:t('相同','Unchanged')};
      const header=[t('行','Row'),'SKU',t('原价 (HKD)','Current (HKD)'),t('导入价 (HKD)','File price (HKD)'),t('操作','Action')];
      report.innerHTML='<p>'+t('供应商','Supplier')+'：'+esc(supplier.selectedOptions[0].textContent)+' · '+t('币种','Currency')+'：HKD · '+t('需求件数 ','Demand in units ')+esc(quantity)+'</p>'+
        '<p><strong>'+t('新增 ','New ')+c.insert+' · '+t('更新 ','Updates ')+c.update+' · '+
        t('相同 ','Unchanged ')+c.unchanged+'</strong></p><div style="max-height:240px;overflow:auto"><table><thead><tr>'+
        header.map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+
        result.rows.map(r=>'<tr><td>'+r.row+'</td><td>'+esc(r.sku)+'</td><td>'+esc(r.previous??'—')+
          '</td><td>'+esc(r.price)+'</td><td>'+esc(statuses[r.status])+'</td></tr>').join('')+'</tbody></table></div>'+
        result.rows.map((row,index)=>row.review?'<details data-import-row="'+index+'"><summary>'+esc(row.sku)+' · '+
          t('核对条款与单元格','Review terms and source cells')+'</summary><div></div></details>':'').join('');
      for(const block of report.querySelectorAll('[data-import-row]')){
        block.ontoggle=()=>{
          if(!block.open)return;
          block.querySelector('div').innerHTML=differences(result.rows[Number(block.dataset.importRow)].review,t,esc);
          block.ontoggle=null;
        };
      }
      token=result.token;
      if (!c.update && !c.insert && !result.requires_confirmation) { await onSuccess(c); dialog.close(); }
    } catch (err) {
      token=null;
      error.textContent=err.message;
      report.replaceChildren();
    } finally {lock(false);}
  }
  supplier.addEventListener('change',inspect);
  input.addEventListener('change',inspect);
  preview.addEventListener('click',inspect);
  commit.addEventListener('click',async()=>{
    if(busy||!payload||!token)return;
    lock(true);error.textContent='';
    try {
      await applyPreview();
    } catch (err) {
      if(err.status===409) {token=null;report.replaceChildren();}
      error.textContent=err.message;
    } finally {lock(false);}
  });
  const hold=event=>{if(busy)event.preventDefault();};
  dialog.addEventListener('cancel',hold);
  dialog.addEventListener('close',()=>dialog.removeEventListener('cancel',hold),{once:true});
  dialog.showModal();
}
