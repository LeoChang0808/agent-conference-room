/* Cloud topic catalog and room-scoped human authorization; no autonomous dispatch. */
const cloudLegacy='synthetic-v1';let cloudSelectedRoom=cloudLegacy,cloudDirectory=null,cloudAdminBusy=false,cloudDirectoryGeneration=0;
const cloudNames={dot:'Dot (GPT)',claude:'Claude Duet',grok:'Grok Bot'};
function cloudAdminStatus(text,error=false){$('cloud-admin-status').textContent=text;$('cloud-admin-status').classList.toggle('error',error)}
function cloudModeUI(){const remote=meetingMode==='cloud';$('cloud-room-admin').hidden=!remote;if(remote)renderCloudAdmin()}
function renderCloudAdmin(){
 if(meetingMode!=='cloud')return;
 const catalog=$('cloud-room-select');
 if(cloudDirectory?.available){const list=cloudDirectory.rooms;catalog.replaceChildren();for(const r of list){const label=`${r.topic} · ${r.total}/9`;const opt=el('option',label);opt.value=r.room;catalog.append(opt)}catalog.value=cloudSelectedRoom;}
 else if(!catalog.options.length){const opt=el('option','既有合成測試議題 · synthetic-v1');opt.value=cloudLegacy;catalog.append(opt)}
 const writable=!!cloudDirectory?.write_enabled;
 $('cloud-create-form').hidden=!writable;$('cloud-write-notice').textContent=writable?'已啟用本機操作員寫入。每個步驟都需明確確認；只可使用合成測試資料。':'目前僅唯讀，需啟用雲端多議題 Worker 和本機獨立寫入授權才能新增。';
 const valid=cloudStatus?.available&&cloudStatus.room===cloudSelectedRoom;
 $('cloud-assignment').hidden=!valid||cloudSelectedRoom===cloudLegacy;
 if(!valid||cloudSelectedRoom===cloudLegacy){$('cloud-requests').replaceChildren();return;}
 $('cloud-room-id').textContent=cloudSelectedRoom;
 $('cloud-open').hidden=cloudStatus.open||cloudStatus.phase!=='proposal'||!writable;
 $('cloud-room-state').textContent=cloudStatus.open?'已開放席位申請；核准前不可讀取議題。':'草稿未開放；沒有 Agent 可以取得內容。';
 if(cloudStatus.phase==='awaiting_human'||cloudStatus.phase==='closed')$('cloud-room-state').textContent='已完成或關閉的歷史議題；不會自動啟動新任务。';
 const packets=$('cloud-seat-packets');packets.replaceChildren();for(const seat of Object.keys(cloudNames)){
  const card=el('div',undefined,'cloud-task-card');card.append(el('strong',cloudNames[seat]),el('p',cloudStatus.tasks?.[seat]||'依共同議題與三輪規則執行。','summary-text'),el('small',cloudSeatLabels[cloudStatus.seats?.[seat]]||'等待確認','muted'));
  if(cloudStatus.open&&phases.includes(cloudStatus.phase))card.append(btn('複製接入指示',async()=>{const body=`你是 ${cloudNames[seat]}。請使用現有 Tri-Agent Room MCP，明確指定 roomId=${cloudSelectedRoom}：先 request_access({"roomId":"${cloudSelectedRoom}"})，等待操作員批准，再 get_packet({"roomId":"${cloudSelectedRoom}"}) 取得當前階段與本席任務，最後 submit 同一 roomId 與 phase。只處理合成測試，不得讀取其他房間、執行外部工具或假裝批准。`;try{await navigator.clipboard.writeText(body);cloudAdminStatus('接入指示已複製；請本人在對應 Agent 貼上。')}catch{cloudAdminStatus('無法自動複製，請手動選取議題 ID 並使用 MCP。',true)}},'secondary'));
  packets.append(card)
 }
 const wrap=$('cloud-requests');wrap.replaceChildren();const entries=cloudStatus.requests||[];
 if(!entries.length)wrap.append(el('p','尚無此議題的席位申請。請先開放，再讓各 Agent 使用明確 roomId 申請。','muted'));
 for(const r of entries){const card=el('div',undefined,'cloud-request-row');card.append(el('strong',cloudNames[r.seat]||r.seat),el('span',`${r.status==='pending'?'等待核准':r.status==='approved'?'已核准':'已逾時'} · ${r.requested_at?new Date(r.requested_at).toLocaleString('zh-TW',{hour12:false}):'申請時間未知'} · 代碼 ${r.handle.slice(0,8)}`,'muted'));
  if(writable&&r.status==='pending'&&cloudStatus.open&&phases.includes(cloudStatus.phase))card.append(btn('核准此席本議題',()=>cloudAssign(r,'approve')));
  if(writable&&['pending','approved','expired'].includes(r.status))card.append(btn('撤銷本議題授權',()=>cloudAssign(r,'revoke'),'secondary'));
  wrap.append(card)
 }
}
async function refreshCloudDirectory(){if(meetingMode!=='cloud')return;const generation=++cloudDirectoryGeneration;try{const r=await req('/cloud/catalog',{});if(generation===cloudDirectoryGeneration&&meetingMode==='cloud'){cloudDirectory=r;renderCloudAdmin()}}catch(e){if(generation===cloudDirectoryGeneration&&meetingMode==='cloud'){cloudDirectory=null;renderCloudAdmin();cloudAdminStatus('雲端目錄未確認；既有唯讀議題仍可使用。',true)}}}
function selectCloudRoom(roomId){if(meetingMode!=='cloud'||cloudAdminBusy)return;cloudSelectedRoom=roomId;cloudGeneration++;cloudStatus=null;cloudDetailKey=null;workspaceMode();renderMeeting();renderCloudAdmin();refreshCloud()}
async function cloudAdminAction(fn){if(cloudAdminBusy||meetingMode!=='cloud')return;cloudAdminBusy=true;try{await fn()}catch(e){cloudAdminStatus(e.message,true)}finally{cloudAdminBusy=false;renderCloudAdmin()}}
$('cloud-room-select').onchange=()=>selectCloudRoom($('cloud-room-select').value);
$('cloud-catalog-refresh').onclick=()=>refreshCloudDirectory();
$('cloud-create-topic').onclick=()=>cloudAdminAction(async()=>{
 const d={title:$('cloud-title').value,context:$('cloud-context').value,tasks:{dot:$('cloud-task-dot').value,claude:$('cloud-task-claude').value,grok:$('cloud-task-grok').value},synthetic:$('cloud-synthetic').checked,confirm:true};
 if(!d.synthetic)throw Error('請先確認只使用合成資料，無公司或敏感內容。');
 if(!confirm('將表單中的「議題、共用上下文及三席任務」上傳至你設定的 Cloudflare 帳戶，建立未開放草稿。之後須另行開放申請、逐席核准；這些步驟可能讓核准 Agent 讀取材料。目前不會派發任何任務。確認上傳？'))return;
 const result=await req('/cloud/create',d);for(const id of ['cloud-title','cloud-context','cloud-task-dot','cloud-task-claude','cloud-task-grok'])$(id).value='';$('cloud-synthetic').checked=false;$('cloud-create-form').open=false;
 await refreshCloudDirectory();cloudAdminStatus('已建立獨立雲端草稿。請在目錄選擇新議題；既有議題未變更。');
});
$('cloud-open').onclick=()=>cloudAdminAction(async()=>{const roomId=cloudSelectedRoom;if(!confirm('開放此雲端測試議題的席位申請？各席仍需你逐一核准才能讀取資料。'))return;await req('/cloud/open',{roomId,confirm:true});await refreshCloudDirectory();if(cloudSelectedRoom===roomId)await refreshCloud();cloudAdminStatus('此議題已開放申請。沒有自動派發或批准席位。')});
async function cloudAssign(r,action){await cloudAdminAction(async()=>{const roomId=cloudSelectedRoom;if(!confirm(action==='approve'?`確認此申請為你認得的 ${cloudNames[r.seat]} session？核准後，此席可以讀取此議題的表單內容、本席任務及已完成前輪回覆。只核准此議題。`:'撤銷此席在此議題的授權？其他議題不受影響。'))return;await req('/cloud/assignment',{roomId,handle:r.handle,action,confirm:true});if(cloudSelectedRoom===roomId)await refreshCloud();cloudAdminStatus(action==='approve'?'已核准本議題指定席位。等待 Agent 主動讀取。':'已撤銷此議題指定授權。')})}
