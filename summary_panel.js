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
function summaryDisplayDate(value){return I18n.date(value)}
function summaryDocument(r,{print=false}={}){
 const container=el('div',undefined,'summary-document');
 if(print){container.append(el('div','TRI-AGENT ROOM  /  HUMAN REVIEW','summary-print-kicker'),el('h1',t("summary.reportTitle")))}
 container.append(el('div',r.source==='cloud'?(r.storage==='cloud'?t(r.environment==='production'?'env.prodSummary':'summary.cloudSource',{revision:r.revision}):t("summary.backupSource")):t("summary.localSource"),'summary-source'),el('h2',r.topic),el('p',t('summary.count',{count:r.total,status:r.complete?t('summary.complete'):t('summary.incomplete')}),'summary-meta'));
 if(print){container.append(el('h3',t("common.context")));summaryMessage(container,r.context)}
 container.append(el('h3',t("summary.synthesis")));
 if(r.synthesis){summaryMessage(container,r.synthesis.text);container.append(el('small',t("summary.editedAt")+summaryDisplayDate(r.synthesis.at),'muted'))}
 else container.append(el('p',t("summary.noSynthesis"),'summary-wait'));
 container.append(el('h3',r.complete?t("summary.positions"):t("summary.partialPositions")));
 if(r.revisions.length){const grid=el('div',undefined,'summary-evidence');for(const e of r.revisions){const card=el('article',undefined,'summary-evidence-card');card.append(el('h4',e.name),el('small',summaryDisplayDate(e.at),'summary-meta'));
 if(print)summaryMessage(card,e.text);else{summaryMessage(card,e.excerpt);if(e.excerpt!==e.text){const d=el('details');d.append(el('summary',t("summary.expand")),el('pre',e.text,'summary-full'));card.append(d)}}grid.append(card)}container.append(grid)}
 else container.append(el('p',t("summary.noRevisions"),'summary-wait'));
 container.append(el('h3',t("summary.formalDecision")));
 if(r.decision){container.append(el('p',r.decision.status,'summary-meta'));summaryMessage(container,r.decision.text);summaryMessage(container,t("summary.dissent")+r.decision.dissent)}else container.append(el('p',t("summary.notClosed"),'summary-wait'));
 if(print){container.append(el('h3',t('summary.historyHeading',{storage:r.storage==='cloud'?t('summary.cloudNotebook'):t('summary.localNotebook')})));if(!r.notes.length)container.append(el('p',t("common.noNotes")));for(const n of r.notes){container.append(el('h4',(n.kind==='question'?t("common.question"):t("common.opinion"))+' · '+summaryDisplayDate(n.at)));summaryMessage(container,n.text)}}
 return container;
}
function renderSummaryReport(r){
 summaryState.report=r;$("summary-document").replaceChildren(summaryDocument(r));$("summary-print").replaceChildren(summaryDocument(r,{print:true}));
 $("summary-form").hidden=false;summaryActions(true);
 if($("summary-synthesis").dataset.dirty!=='true')$("summary-synthesis").value=r.synthesis?.text||'';
 const history=$("summary-history");history.replaceChildren();
 if(!r.notes.length)history.append(el('p',t("summary.noMessages"),'summary-wait'));
 for(const n of r.notes){const article=el('article',undefined,'summary-note-item');const top=el('div',undefined,'summary-note-head');top.append(el('strong',n.kind==='question'?t("summary.youAsk"):t("summary.youOpinion")),el('time',summaryDisplayDate(n.at)));article.append(top);summaryMessage(article,n.text);
 if(n.kind==='question'&&r.complete&&(r.source!=='cloud'||r.cloud_verified)){const b=btn(r.source==='cloud'?t("summary.previewFollowup"):t("summary.localFollowup"),()=>summaryFollowup(n.id),'secondary');b.disabled=r.source==='cloud'&&!r.cloud_writable;article.append(b)}history.append(article)}
 const cloud=r.source==='cloud';$('summary-storage').textContent=cloud?(r.cloud_verified?t('summary.cloudSynced',{revision:r.revision}): t("summary.cloudUnverified")):t("summary.localBackup");
 const migration=$('summary-migration'),preview=$('summary-backup-preview');migration.hidden=!cloud||!r.migration_pending;preview.replaceChildren();if(r.migration_preview){if(r.migration_preview.synthesis)summaryMessage(preview,r.migration_preview.synthesis.text);for(const n of r.migration_preview.notes)summaryMessage(preview,(n.kind==='question'?t("summary.questionPrefix"):t("summary.opinionPrefix"))+n.text)}
 const pending=$('summary-pending');pending.replaceChildren();for(const p of r.pending_uploads||[]){const n=el('article',undefined,'summary-note-item');n.append(el('strong',t("summary.pendingUpload")),el('p',p.text,'summary-text'));const b=btn(t("summary.retryUpload"),()=>summaryWrite(p.kind,p.text,p.op_id),'secondary');b.disabled=!r.cloud_writable||r.migration_pending;n.append(b);pending.append(n)}
 summarySetStatus(r.complete?(cloud?(r.cloud_verified?t("summary.verified"):t("summary.noUpload")):t("summary.roundsDone")):t("summary.pendingReview"));
}
async function syncSummary(force=false){
 const scope=summaryScope(),key=summaryScopeKey(scope),old=summaryScopeKey(summaryState.scope),signature=summarySignature(scope);
 if(!force&&old===key&&summaryState.signature===signature)return;
 if(old!==key){summarySaveDraft();const draft=summaryDrafts.get(key);$("summary-synthesis").value=draft?.synthesis||'';$("summary-synthesis").dataset.dirty=String(draft?.dirty||false);$("summary-note").value=draft?.note||'';$("summary-kind").value=draft?.kind||'question';summaryState.report=null;$("summary-document").replaceChildren();$("summary-print").replaceChildren();$("summary-history").replaceChildren();$("summary-form").hidden=true;summaryActions(false)}
 summaryState.scope=scope;summaryState.signature=signature;const generation=++summaryState.generation;
 if(!scope){summaryState.report=null;$("summary-form").hidden=true;summaryActions(false);$("summary-print").replaceChildren();$("summary-document").replaceChildren(el('p',meetingMode==='cloud'?t("summary.awaiting"):t("summary.selectLocal"),'summary-wait'));summarySetStatus(t("summary.awaitingVerified"));return;}
 summarySetStatus(t("summary.reading"));summaryActions(false);
 try{const result=await req('/summary/read',scope);if(generation===summaryState.generation)renderSummaryReport(result)}catch(e){if(generation===summaryState.generation){summaryState.report=null;summaryState.signature=null;$("summary-document").replaceChildren(el('p',t("summary.readError"),'summary-wait'));$("summary-form").hidden=true;summaryActions(false);summarySetStatus(e.message,true)}}
}
async function summaryOperation(fn){
 const scope=summaryState.scope,generation=summaryState.generation;
 if(!scope||!summaryState.report||summaryState.busy)return;summaryState.busy=true;summaryActions(false);
 try{await fn(scope,generation)}catch(e){if(generation===summaryState.generation){const msg=e.message;if(scope.source==='cloud')await syncSummary(true);if(summaryScopeKey(scope)===summaryScopeKey(summaryState.scope))summarySetStatus(msg+t("summary.unconfirmedRetained"),true)}}finally{summaryState.busy=false;if(generation===summaryState.generation&&summaryState.report)summaryActions(true)}
}
async function summaryWrite(kind,text,retryId=null){
 const current=summaryState.report,cloud=current?.source==='cloud';if(cloud&&!confirm(t("summary.confirmWrite")))return;
 await summaryOperation(async(scope,g)=>{
 const extra=cloud?{confirm:true,synthetic:true,op_id:retryId||crypto.randomUUID(),expected_revision:current.revision}:{};
 const r=await req('/summary/write',{...scope,kind,text,...extra});if(g!==summaryState.generation)return;
 if(!retryId){if(kind==='synthesis'){$('summary-synthesis').dataset.dirty='false';$('summary-synthesis').value=r.synthesis.text}else $('summary-note').value='';}
 summarySaveDraft();renderSummaryReport(r);summarySetStatus(cloud?t("summary.savedCloud"):t("summary.savedLocal"));
 })
}
function summaryFollowup(note_id){
 const cloud=summaryState.report?.source==='cloud';if(cloud){summaryOperation(async(scope,g)=>{const draft=await req('/summary/preview',{...scope,note_id,locale:I18n.locale});if(g!==summaryState.generation)return;if(!cloudDirectory?.write_enabled)throw Error(t("summary.cloudCreateDisabled"));$('cloud-title').value=draft.title;$('cloud-context').value=draft.context;for(const seat of ['dot','claude','grok'])$('cloud-task-'+seat).value=draft.tasks[seat]||'';$('cloud-synthetic').checked=false;$('cloud-create-form').open=true;$('cloud-create-form').scrollIntoView({block:'start'});cloudAdminStatus(t("summary.prefill"));});return;}
 if(!confirm(t("summary.confirmLocal")))return;summaryOperation(async(scope,g)=>{const next=await req('/summary/followup',{...scope,note_id,confirm:true});if(g!==summaryState.generation)return;chooseMeetingMode('local');await refresh(next.id)});
}
$('summary-migrate').onclick=()=>{const r=summaryState.report;if(!r?.migration_pending||!r.cloud_writable)return;if(!confirm(t("summary.confirmMigration")))return;summaryOperation(async(scope,g)=>{const result=await req('/summary/migrate',{...scope,confirm:true,synthetic:true,expected_revision:r.revision});if(g!==summaryState.generation)return;renderSummaryReport(result);summarySetStatus(t("summary.migrated"))})};
async function summaryExport(copy){await summaryOperation(async(scope,g)=>{
 const r=await req('/summary/export',{...scope,locale:I18n.locale,...(scope.source==='cloud'?{expected_revision:summaryState.report.revision}:{})});if(g!==summaryState.generation)return;
 if(copy){await navigator.clipboard.writeText(r.markdown);summarySetStatus(t("summary.copied"))}else{const url=URL.createObjectURL(new Blob([r.markdown],{type:'text/markdown;charset=utf-8'})),a=el('a');a.href=url;a.download=t("summary.filename");document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);summarySetStatus(t("summary.downloaded"))}
})}
$("summary-synthesis").addEventListener('input',()=>{$("summary-synthesis").dataset.dirty='true';summarySaveDraft()});$("summary-note").addEventListener('input',summarySaveDraft);$("summary-kind").addEventListener('change',summarySaveDraft);
$("summary-save-synthesis").onclick=()=>summaryWrite('synthesis',$("summary-synthesis").value);
$("summary-save-note").onclick=()=>summaryWrite($("summary-kind").value,$("summary-note").value);
$("summary-note").addEventListener('keydown',event=>{if(!event.isComposing&&(event.metaKey||event.ctrlKey)&&event.key==='Enter'){event.preventDefault();$("summary-save-note").click()}});
$("summary-download").onclick=()=>summaryExport(false);$("summary-copy").onclick=()=>summaryExport(true);
$("summary-pdf").onclick=()=>{if(summaryState.report){$("summary-print").replaceChildren(summaryDocument(summaryState.report,{print:true}));window.print()}};
$("summary-retry").onclick=()=>syncSummary(true);
summaryActions(false);syncSummary();
