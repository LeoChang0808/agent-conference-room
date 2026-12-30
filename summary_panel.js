/* Human-only review and follow-up. No model or Cloudflare posting. */
let summaryState={scope:null,signature:null,report:null,generation:0,busy:false};
const summaryDrafts=new Map();
const summaryScopeKey=s=>s?`${s.source}:${s.ref}`:null;
function summaryScope(){
 if(meetingMode==='cloud')return cloudStatus?.available&&cloudStatus.summary_ref?{source:'cloud',ref:cloudStatus.summary_ref}:null;
 return room?{source:'local',ref:room.id}:null;
}
function summarySignature(s){return !s?'pending:'+meetingMode+':'+String(cloudStatus?.total??'unknown'):s.source==='cloud'?summaryScopeKey(s):summaryScopeKey(s)+':'+room.phase+':'+room.history.length;}
function summaryDraft(){return {synthesis:$("summary-synthesis").value,note:$("summary-note").value,kind:$("summary-kind").value,dirty:$("summary-synthesis").dataset.dirty==='true'}}
function summarySaveDraft(){const key=summaryScopeKey(summaryState.scope);if(key)summaryDrafts.set(key,summaryDraft())}
function summarySetStatus(message,error=false){$("summary-status").textContent=message;$("summary-status").classList.toggle('error',error)}
function summaryActions(enabled){for(const id of ['summary-download','summary-copy','summary-pdf','summary-save-synthesis','summary-save-note','summary-migrate']){
 const n=$(id);const r=summaryState.report,write=id==='summary-save-synthesis'||id==='summary-save-note'||id==='summary-migrate';
 const allowed=enabled&&(!write||r?.source!=='cloud'||(r.cloud_writable&&(id==='summary-migrate'?r.migration_pending:!r.migration_pending)));n.disabled=!allowed;n.dataset.locked=String(!allowed)} }
function summaryMessage(p,content){p.append(el('p',content,'summary-text'))}
function summaryDisplayDate(value){try{return new Date(value).toLocaleString('zh-TW',{hour12:false})}catch{return value}}
function summaryDocument(r,{print=false}={}){
 const container=el('div',undefined,'summary-document');
 if(print){container.append(el('div','TRI-AGENT ROOM  /  HUMAN REVIEW','summary-print-kicker'),el('h1','三方 AI 審議｜最終總結'))}
 container.append(el('div',r.source==='cloud'?(r.storage==='cloud'?'Cloudflare 合成測試 · 人類專屬筆記（單一操作員） · 修訂版 '+r.revision:'雲端筆記尚未確認 · 僅本機備份'):'本機議題 · 人類審閱','summary-source'),el('h2',r.topic),el('p',`${r.total} / 9 份回覆 · ${r.complete?'三輪完成，人工決策另列':'尚未完成，非最終結論'}`,'summary-meta'));
 if(print){container.append(el('h3','共用上下文'));summaryMessage(container,r.context)}
 container.append(el('h3','綜合摘要'));
 if(r.synthesis){summaryMessage(container,r.synthesis.text);container.append(el('small','人工整理／補充 · '+summaryDisplayDate(r.synthesis.at),'muted'))}
 else container.append(el('p','尚未人工補充綜合摘要。以下摘錄及原文均為三席實際提交，不代表自動達成共識。','summary-wait'));
 container.append(el('h3',r.complete?'三方最終修訂立場':'已收到的修訂證據（非最終）'));
 if(r.revisions.length){const grid=el('div',undefined,'summary-evidence');for(const e of r.revisions){const card=el('article',undefined,'summary-evidence-card');card.append(el('h4',e.name),el('small',summaryDisplayDate(e.at),'summary-meta'));
 if(print)summaryMessage(card,e.text);else{summaryMessage(card,e.excerpt);if(e.excerpt!==e.text){const d=el('details');d.append(el('summary','展開逐字證據'),el('pre',e.text,'summary-full'));card.append(d)}}grid.append(card)}container.append(grid)}
 else container.append(el('p','尚無已收到的修訂。','summary-wait'));
 container.append(el('h3','人類正式決策'));
 if(r.decision){container.append(el('p',r.decision.status,'summary-meta'));summaryMessage(container,r.decision.text);summaryMessage(container,'保留異議：'+r.decision.dissent)}else container.append(el('p','尚未正式結案；下方意見不等於核准或改寫 Agent 回覆。','summary-wait'));
 if(print){container.append(el('h3','後續對話與決策意見（'+(r.storage==='cloud'?'雲端人類專屬紀錄':'本機紀錄')+'）'));if(!r.notes.length)container.append(el('p','尚無留言。'));for(const n of r.notes){container.append(el('h4',(n.kind==='question'?'追問':'決策意見')+' · '+summaryDisplayDate(n.at)));summaryMessage(container,n.text)}}
 return container;
}
function renderSummaryReport(r){
 summaryState.report=r;$("summary-document").replaceChildren(summaryDocument(r));$("summary-print").replaceChildren(summaryDocument(r,{print:true}));
 $("summary-form").hidden=false;summaryActions(true);
 if($("summary-synthesis").dataset.dirty!=='true')$("summary-synthesis").value=r.synthesis?.text||'';
 const history=$("summary-history");history.replaceChildren();
 if(!r.notes.length)history.append(el('p','尚無留言。輸入追問或決策意見以繼續討論。','summary-wait'));
 for(const n of r.notes){const article=el('article',undefined,'summary-note-item');const top=el('div',undefined,'summary-note-head');top.append(el('strong',n.kind==='question'?'你 · 追問':'你 · 決策意見'),el('time',summaryDisplayDate(n.at)));article.append(top);summaryMessage(article,n.text);
 if(n.kind==='question'&&r.complete&&(r.source!=='cloud'||r.cloud_verified)){const b=btn(r.source==='cloud'?'預覽下一輪雲端草稿':'建立下一輪備份本機議題',()=>summaryFollowup(n.id),'secondary');b.disabled=r.source==='cloud'&&!r.cloud_writable;article.append(b)}history.append(article)}
 const cloud=r.source==='cloud';$('summary-storage').textContent=cloud?(r.cloud_verified?`人類筆記同步雲端 · 修訂版 ${r.revision} · 單一操作員，尚無多人帳號區分。`: '雲端筆記未能確認；目前只顯示本機備份，不能視為已上傳。'):'備份本機議題：本機紀錄未外傳。';
 const migration=$('summary-migration'),preview=$('summary-backup-preview');migration.hidden=!cloud||!r.migration_pending;preview.replaceChildren();if(r.migration_preview){if(r.migration_preview.synthesis)summaryMessage(preview,r.migration_preview.synthesis.text);for(const n of r.migration_preview.notes)summaryMessage(preview,(n.kind==='question'?'追問：':'決策意見：')+n.text)}
 const pending=$('summary-pending');pending.replaceChildren();for(const p of r.pending_uploads||[]){const n=el('article',undefined,'summary-note-item');n.append(el('strong','待確認上傳（保留於本機）'),el('p',p.text,'summary-text'));const b=btn('確認重試此筆',()=>summaryWrite(p.kind,p.text,p.op_id),'secondary');b.disabled=!r.cloud_writable||r.migration_pending;n.append(b);pending.append(n)}
 summarySetStatus(r.complete?(cloud?(r.cloud_verified?'三輪完成，人類筆記已向雲端核對。':'雲端尚未確認，沒有自動外傳。'):'三輪已完成。'):'目前仍在審議，總結是未完成紀錄。');
}
async function syncSummary(force=false){
 const scope=summaryScope(),key=summaryScopeKey(scope),old=summaryScopeKey(summaryState.scope),signature=summarySignature(scope);
 if(!force&&old===key&&summaryState.signature===signature)return;
 if(old!==key){summarySaveDraft();const draft=summaryDrafts.get(key);$("summary-synthesis").value=draft?.synthesis||'';$("summary-synthesis").dataset.dirty=String(draft?.dirty||false);$("summary-note").value=draft?.note||'';$("summary-kind").value=draft?.kind||'question';summaryState.report=null;$("summary-document").replaceChildren();$("summary-print").replaceChildren();$("summary-history").replaceChildren();$("summary-form").hidden=true;summaryActions(false)}
 summaryState.scope=scope;summaryState.signature=signature;const generation=++summaryState.generation;
 if(!scope){summaryState.report=null;$("summary-form").hidden=true;summaryActions(false);$("summary-print").replaceChildren();$("summary-document").replaceChildren(el('p',meetingMode==='cloud'?'雲端議題三輪完成（9/9）且唯讀快照核對後，才能顯示最終總結、匯出及後續追問。':'請先建立或選擇本機議題。','summary-wait'));summarySetStatus('等待已核對議題。');return;}
 summarySetStatus('正在讀取議題總結…');summaryActions(false);
 try{const result=await req('/summary/read',scope);if(generation===summaryState.generation)renderSummaryReport(result)}catch(e){if(generation===summaryState.generation){summaryState.report=null;summaryState.signature=null;$("summary-document").replaceChildren(el('p','無法取得此議題的總結。','summary-wait'));$("summary-form").hidden=true;summaryActions(false);summarySetStatus(e.message,true)}}
}
async function summaryOperation(fn){
 const scope=summaryState.scope,generation=summaryState.generation;
 if(!scope||!summaryState.report||summaryState.busy)return;summaryState.busy=true;summaryActions(false);
 try{await fn(scope,generation)}catch(e){if(generation===summaryState.generation){const msg=e.message;if(scope.source==='cloud')await syncSummary(true);if(summaryScopeKey(scope)===summaryScopeKey(summaryState.scope))summarySetStatus(msg+'；未確認的內容仍保留，請重新讀取。',true)}}finally{summaryState.busy=false;if(generation===summaryState.generation&&summaryState.report)summaryActions(true)}
}
async function summaryWrite(kind,text,retryId=null){
 const current=summaryState.report,cloud=current?.source==='cloud';if(cloud&&!confirm('將此合成測試文字儲存到你設定的 Cloudflare 人類專屬筆記？此文字不會提供給 Agents 或正式核准／結案。'))return;
 await summaryOperation(async(scope,g)=>{
 const extra=cloud?{confirm:true,synthetic:true,op_id:retryId||crypto.randomUUID(),expected_revision:current.revision}:{};
 const r=await req('/summary/write',{...scope,kind,text,...extra});if(g!==summaryState.generation)return;
 if(!retryId){if(kind==='synthesis'){$('summary-synthesis').dataset.dirty='false';$('summary-synthesis').value=r.synthesis.text}else $('summary-note').value='';}
 summarySaveDraft();renderSummaryReport(r);summarySetStatus(cloud?'已確認儲存於 Cloudflare 人類筆記，未分享給 Agents。':'已儲存本機備份。');
 })
}
function summaryFollowup(note_id){
 const cloud=summaryState.report?.source==='cloud';if(cloud){summaryOperation(async(scope,g)=>{const draft=await req('/summary/preview',{...scope,note_id});if(g!==summaryState.generation)return;if(!cloudDirectory?.write_enabled)throw Error('尚未啟用雲端草稿建立');$('cloud-title').value=draft.title;$('cloud-context').value=draft.context;for(const seat of ['dot','claude','grok'])$('cloud-task-'+seat).value=draft.tasks[seat]||'';$('cloud-synthetic').checked=false;$('cloud-create-form').open=true;$('cloud-create-form').scrollIntoView({block:'start'});cloudAdminStatus('已預填追問草稿供檢閱。確認表單、勾選合成資料並建立才會上傳；目前沒有建立或派發。');});return;}
 if(!confirm('建立備份本機追問議題？不自動外傳。'))return;summaryOperation(async(scope,g)=>{const next=await req('/summary/followup',{...scope,note_id,confirm:true});if(g!==summaryState.generation)return;chooseMeetingMode('local');await refresh(next.id)});
}
$('summary-migrate').onclick=()=>{const r=summaryState.report;if(!r?.migration_pending||!r.cloud_writable)return;if(!confirm('將下方預覽的既有本機備份（僅此雲端議題的綜合摘要與留言）上傳至 Cloudflare？不包含本機議題或其他房間；不會提供給 Agents；保留本機原件。'))return;summaryOperation(async(scope,g)=>{const result=await req('/summary/migrate',{...scope,confirm:true,synthetic:true,expected_revision:r.revision});if(g!==summaryState.generation)return;renderSummaryReport(result);summarySetStatus('既有備份已上傳並逐筆核對；本機原件保留。')})};
async function summaryExport(copy){await summaryOperation(async(scope,g)=>{
 const r=await req('/summary/export',{...scope,...(scope.source==='cloud'?{expected_revision:summaryState.report.revision}:{})});if(g!==summaryState.generation)return;
 if(copy){await navigator.clipboard.writeText(r.markdown);summarySetStatus('Markdown 已複製。')}else{const url=URL.createObjectURL(new Blob([r.markdown],{type:'text/markdown;charset=utf-8'})),a=el('a');a.href=url;a.download='Tri-Agent-Room-最終總結.md';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);summarySetStatus('Markdown 下載已啟動。')}
})}
$("summary-synthesis").addEventListener('input',()=>{$("summary-synthesis").dataset.dirty='true';summarySaveDraft()});$("summary-note").addEventListener('input',summarySaveDraft);$("summary-kind").addEventListener('change',summarySaveDraft);
$("summary-save-synthesis").onclick=()=>summaryWrite('synthesis',$("summary-synthesis").value);
$("summary-save-note").onclick=()=>summaryWrite($("summary-kind").value,$("summary-note").value);
$("summary-note").addEventListener('keydown',event=>{if(!event.isComposing&&(event.metaKey||event.ctrlKey)&&event.key==='Enter'){event.preventDefault();$("summary-save-note").click()}});
$("summary-download").onclick=()=>summaryExport(false);$("summary-copy").onclick=()=>summaryExport(true);
$("summary-pdf").onclick=()=>{if(summaryState.report){$("summary-print").replaceChildren(summaryDocument(summaryState.report,{print:true}));window.print()}};
$("summary-retry").onclick=()=>syncSummary(true);
summaryActions(false);syncSummary();
