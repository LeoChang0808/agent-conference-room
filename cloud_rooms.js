/* Cloud topic catalog and room-scoped human authorization; no autonomous dispatch. */
const cloudLegacy='synthetic-v1';let cloudSelectedRoom=cloudLegacy,cloudDirectory=null,cloudAdminBusy=false,cloudDirectoryGeneration=0;
const cloudNames={dot:'Dot (GPT)',claude:'Claude Duet',grok:'Grok Bot'};
function cloudAdminStatus(text,error=false){$('cloud-admin-status').textContent=text;$('cloud-admin-status').classList.toggle('error',error)}
function cloudModeUI(){const remote=meetingMode==='cloud';$('cloud-room-admin').hidden=!remote;if(remote)renderCloudAdmin()}
function renderCloudAdmin(){
 if(meetingMode!=='cloud')return;
 const catalog=$('cloud-room-select');
 if(cloudDirectory?.available){const list=cloudDirectory.rooms;catalog.replaceChildren();for(const r of list){const label=`${r.topic} · ${r.total}/9`;const opt=el('option',label);opt.value=r.room;catalog.append(opt)}catalog.value=cloudSelectedRoom;}
 else if(!catalog.options.length){const opt=el('option',t("cloud.legacy"));opt.value=cloudLegacy;catalog.append(opt)}
 const writable=!!cloudDirectory?.write_enabled;
 $('cloud-create-form').hidden=!writable;$('cloud-write-notice').textContent=writable?t("cloud.writable"):t("cloud.readOnly");
 const valid=cloudStatus?.available&&cloudStatus.room===cloudSelectedRoom;
 $('cloud-assignment').hidden=!valid||cloudSelectedRoom===cloudLegacy;
 if(!valid||cloudSelectedRoom===cloudLegacy){$('cloud-requests').replaceChildren();return;}
 $('cloud-room-id').textContent=cloudSelectedRoom;
 $('cloud-open').hidden=cloudStatus.open||cloudStatus.phase!=='proposal'||!writable;
 $('cloud-room-state').textContent=cloudStatus.open?t("cloud.openState"):t("cloud.draftState");
 if(cloudStatus.phase==='awaiting_human'||cloudStatus.phase==='closed')$('cloud-room-state').textContent=t("cloud.closedState");
 const packets=$('cloud-seat-packets');packets.replaceChildren();for(const seat of Object.keys(cloudNames)){
  const card=el('div',undefined,'cloud-task-card');card.append(el('strong',cloudNames[seat]),el('p',cloudStatus.tasks?.[seat]||t("cloud.defaultTask"),'summary-text'),el('small',cloudSeatLabels[cloudStatus.seats?.[seat]]||t("common.waitingCheck"),'muted'));
  if(cloudStatus.open&&phases.includes(cloudStatus.phase))card.append(btn(t("cloud.copyAccess"),async()=>{const body=t('cloud.accessInstructions',{seat:cloudNames[seat],room:cloudSelectedRoom});try{await navigator.clipboard.writeText(body);cloudAdminStatus(t("cloud.copiedAccess"))}catch{cloudAdminStatus(t("cloud.copyFail"),true)}},'secondary'));
  packets.append(card)
 }
 const wrap=$('cloud-requests');wrap.replaceChildren();const entries=cloudStatus.requests||[];
 if(!entries.length)wrap.append(el('p',t("cloud.noRequests"),'muted'));
 for(const r of entries){const card=el('div',undefined,'cloud-request-row');card.append(el('strong',cloudNames[r.seat]||r.seat),el('span',t('cloud.requestMeta',{status:r.status==='pending'?t('cloud.pending'):r.status==='approved'?t('cloud.approved'):t('cloud.expired'),time:r.requested_at?I18n.date(r.requested_at):t('cloud.unknownRequestTime'),code:r.handle.slice(0,8)}),'muted'));
  if(writable&&r.status==='pending'&&cloudStatus.open&&phases.includes(cloudStatus.phase))card.append(btn(t("cloud.approveSeat"),()=>cloudAssign(r,'approve')));
  if(writable&&['pending','approved','expired'].includes(r.status))card.append(btn(t("cloud.revokeSeat"),()=>cloudAssign(r,'revoke'),'secondary'));
  wrap.append(card)
 }
}
async function refreshCloudDirectory(){if(meetingMode!=='cloud')return;const generation=++cloudDirectoryGeneration;try{const r=await req('/cloud/catalog',{});if(generation===cloudDirectoryGeneration&&meetingMode==='cloud'){cloudDirectory=r;renderCloudAdmin()}}catch(e){if(generation===cloudDirectoryGeneration&&meetingMode==='cloud'){cloudDirectory=null;renderCloudAdmin();cloudAdminStatus(t("cloud.catalogUnverified"),true)}}}
function selectCloudRoom(roomId){if(meetingMode!=='cloud'||cloudAdminBusy)return;cloudSelectedRoom=roomId;cloudGeneration++;cloudStatus=null;cloudDetailKey=null;workspaceMode();renderMeeting();renderCloudAdmin();refreshCloud()}
async function cloudAdminAction(fn){if(cloudAdminBusy||meetingMode!=='cloud')return;cloudAdminBusy=true;try{await fn()}catch(e){cloudAdminStatus(e.message,true)}finally{cloudAdminBusy=false;renderCloudAdmin()}}
$('cloud-room-select').onchange=()=>selectCloudRoom($('cloud-room-select').value);
$('cloud-catalog-refresh').onclick=()=>refreshCloudDirectory();
$('cloud-create-topic').onclick=()=>cloudAdminAction(async()=>{
 const d={title:$('cloud-title').value,context:$('cloud-context').value,tasks:{dot:$('cloud-task-dot').value,claude:$('cloud-task-claude').value,grok:$('cloud-task-grok').value},synthetic:$('cloud-synthetic').checked,confirm:true};
 if(!d.synthetic)throw Error(t("cloud.syntheticRequired"));
 if(!confirm(t("cloud.confirmCreate")))return;
 const result=await req('/cloud/create',d);for(const id of ['cloud-title','cloud-context','cloud-task-dot','cloud-task-claude','cloud-task-grok'])$(id).value='';$('cloud-synthetic').checked=false;$('cloud-create-form').open=false;
 await refreshCloudDirectory();cloudAdminStatus(t("cloud.created"));
});
$('cloud-open').onclick=()=>cloudAdminAction(async()=>{const roomId=cloudSelectedRoom;if(!confirm(t("cloud.confirmOpen")))return;await req('/cloud/open',{roomId,confirm:true});await refreshCloudDirectory();if(cloudSelectedRoom===roomId)await refreshCloud();cloudAdminStatus(t("cloud.opened"))});
async function cloudAssign(r,action){await cloudAdminAction(async()=>{const roomId=cloudSelectedRoom;if(!confirm(action==='approve'?t('cloud.confirmApprove',{seat:cloudNames[r.seat]}):t("cloud.confirmRevoke")))return;await req('/cloud/assignment',{roomId,handle:r.handle,action,confirm:true});if(cloudSelectedRoom===roomId)await refreshCloud();cloudAdminStatus(action==='approve'?t("cloud.approvedStatus"):t("cloud.revokedStatus"))})}
