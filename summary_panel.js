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
function summaryActions(enabled){for(const id of ['summary-download','summary-copy','summary-pdf','summary-save-synthesis','summary-save-note']){
 const n=$(id);n.disabled=!enabled;n.dataset.locked=String(!enabled)} }
function summaryMessage(p,content){p.append(el('p',content,'summary-text'))}
function summaryDisplayDate(value){try{return new Date(value).toLocaleString('zh-TW',{hour12:false})}catch{return value}}
function summaryDocument(r,{print=false}={}){
 const container=el('div',undefined,'summary-document');
 if(print){container.append(el('div','TRI-AGENT ROOM  /  HUMAN REVIEW','summary-print-kicker'),el('h1','三方 AI 審議｜最終總結'))}
 container.append(el('div',r.source==='cloud'?'Cloudflare 合成測試 · 人類唯讀':'本機議題 · 人類審閱','summary-source'),el('h2',r.topic),el('p',`${r.total} / 9 份回覆 · ${r.complete?'三輪完成，人工決策另列':'尚未完成，非最終結論'}`,'summary-meta'));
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
 if(print){container.append(el('h3','後續對話與決策意見（本機紀錄）'));if(!r.notes.length)container.append(el('p','尚無留言。'));for(const n of r.notes){container.append(el('h4',(n.kind==='question'?'追問':'決策意見')+' · '+summaryDisplayDate(n.at)));summaryMessage(container,n.text)}}
 return container;
}
function renderSummaryReport(r){
 summaryState.report=r;$("summary-document").replaceChildren(summaryDocument(r));$("summary-print").replaceChildren(summaryDocument(r,{print:true}));
 $("summary-form").hidden=false;summaryActions(true);
 if($("summary-synthesis").dataset.dirty!=='true')$("summary-synthesis").value=r.synthesis?.text||'';
 const history=$("summary-history");history.replaceChildren();
 if(!r.notes.length)history.append(el('p','尚無留言。輸入追問或決策意見以繼續討論。','summary-wait'));
 for(const n of r.notes){const article=el('article',undefined,'summary-note-item');const top=el('div',undefined,'summary-note-head');top.append(el('strong',n.kind==='question'?'你 · 追問':'你 · 決策意見'),el('time',summaryDisplayDate(n.at)));article.append(top);summaryMessage(article,n.text);
 if(n.kind==='question'&&r.complete){const b=btn('以此追問建立下一輪本機議題',()=>summaryFollowup(n.id),'secondary');article.append(b)}history.append(article)}
 summarySetStatus(r.complete?'三輪已完成。綜合摘要與留言只儲存在本機。':'目前仍在審議，總結是未完成紀錄。');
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
 try{await fn(scope,generation)}catch(e){if(generation===summaryState.generation)summarySetStatus(e.message,true)}finally{summaryState.busy=false;if(generation===summaryState.generation&&summaryState.report)summaryActions(true)}
}
async function summaryWrite(kind,text){await summaryOperation(async(scope,g)=>{
 const r=await req('/summary/write',{...scope,kind,text});if(g!==summaryState.generation)return;
 if(kind==='synthesis'){$("summary-synthesis").dataset.dirty='false';$("summary-synthesis").value=r.synthesis.text}else $("summary-note").value='';
 summarySaveDraft();renderSummaryReport(r);summarySetStatus('已安全儲存於本機，未送出至 Agents 或 Cloudflare。');
})}
function summaryFollowup(note_id){if(!confirm('建立新本機追問議題？將附上本輪已收到的修訂摘錄及人工摘要。只儲存在本機，不會自動送交任何 Agent 或 Cloudflare。'))return;summaryOperation(async(scope,g)=>{
 const next=await req('/summary/followup',{...scope,note_id,confirm:true});if(g!==summaryState.generation)return;chooseMeetingMode('local');await refresh(next.id);$("local-editor").scrollIntoView({block:'start'});
})}
async function summaryExport(copy){await summaryOperation(async(scope,g)=>{
 const r=await req('/summary/export',scope);if(g!==summaryState.generation)return;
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
