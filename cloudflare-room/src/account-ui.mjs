const html = `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI 辦公室</title>
<link rel="stylesheet" href="/account/style.css">
<script type="module" src="/account/app.js"></script>
</head>
<body>
<header><div class="brand"><span class="mark" aria-hidden="true"><i></i><i></i><i></i></span>
<span data-copy="brand">AI 辦公室</span></div>
<div class="languages" aria-label="Language" role="group">
<button type="button" data-lang="zh" aria-label="繁體中文" aria-pressed="true">中</button>
<button type="button" data-lang="en" aria-label="English" aria-pressed="false">EN</button>
</div></header>
<main>
<aside class="intro">
<span class="chip" data-copy="test">合成 Test</span>
<h1 data-copy="heading">帳號與工作區</h1>
<p data-copy="intro">登入後，查看你有權限存取的合成工作區。</p>
<div class="office" aria-hidden="true"><div class="table"></div><i></i><i></i><i></i></div>
</aside>
<section class="panel" aria-labelledby="panel-title">
<h2 id="panel-title" data-copy="loadingTitle">檢查登入狀態</h2>
<p id="status" role="status" aria-live="polite" data-copy="loading">正在載入…</p>
<div id="signed-out" hidden>
<button id="google" class="google" type="button" data-copy="google">使用 Google 登入</button>
<div id="email-options"><div class="divider"><span data-copy="or">或使用 Email</span></div>
<form id="email-form">
<label for="email" data-copy="email">合成 Email 地址</label>
<input id="email" type="email" placeholder="viewer@account.invalid" autocomplete="email" required>
<button id="send" type="submit" data-copy="send">發送驗證碼</button>
</form>
<form id="otp-form" hidden>
<label for="otp" data-copy="otp">八位數驗證碼</label>
<input id="otp" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{8}" maxlength="8" required>
<button type="submit" data-copy="verify">驗證並登入</button>
</form>
</div>
</div>
<div id="workspace" class="workspace" hidden>
<p id="room-title"></p>
<dl><dt data-copy="revision">修訂版本</dt><dd id="revision"></dd></dl>
</div>
<div class="actions">
<button id="retry" type="button" class="secondary" data-copy="refresh" hidden>重新檢查</button>
<button id="logout" type="button" class="secondary" data-copy="logout" hidden>登出</button>
</div>
<noscript>請啟用 JavaScript 以使用帳號工作區。 Enable JavaScript to use the account workspace.</noscript>
</section>
<section id="link-settings" class="panel settings" aria-labelledby="link-title" hidden>
<h2 id="link-title" data-copy="linkTitle">登入方式</h2>
<p id="providers"></p>
<p data-copy="linkHelp">連結前須重新驗證原有登入方式，再驗證要新增的方式。Google 會要求選擇帳號，可能沿用現有登入。</p>
<p id="link-status" role="status" aria-live="polite"></p>
<button id="link-start" type="button" data-copy="linkStart">連結另一種登入方式</button>
<div id="link-active" hidden>
<p id="link-step"></p>
<button id="link-google" type="button" class="google" data-copy="googleVerify" hidden>使用 Google 驗證</button>
<form id="link-email-form" hidden>
<label for="link-email" data-copy="email">合成 Email 地址</label>
<input id="link-email" type="email" placeholder="viewer@account.invalid" autocomplete="email" required>
<button type="submit" data-copy="send">發送驗證碼</button>
</form>
<form id="link-otp-form" hidden>
<label for="link-otp" data-copy="otp">八位數驗證碼</label>
<input id="link-otp" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{8}" maxlength="8" required>
<button type="submit" data-copy="verifyLink">驗證 Email</button>
</form>
<div class="actions">
<button id="link-complete" type="button" data-copy="finishLink" hidden>完成連結</button>
<button id="link-cancel" type="button" class="secondary" data-copy="cancelLink">取消連結</button>
</div>
</div>
</section>
</main>
</body>
</html>`;

const css = `
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:#eef2f6;color:#183149;font:16px/1.55 system-ui,-apple-system,sans-serif}
header{display:flex;align-items:center;justify-content:space-between;gap:14px;background:#112c44;color:#fff;padding:16px max(24px,calc((100vw - 1040px)/2))}
.brand{display:flex;align-items:center;gap:12px;font-size:1.2rem;font-weight:750;white-space:nowrap}
.mark{display:grid;grid-template-columns:repeat(3,4px);gap:3px;padding:9px;border:1px solid #ffffff55;border-radius:9px}
.mark i{height:14px;background:#a4e3cf;border-radius:3px}.mark i:nth-child(2){height:10px;align-self:end}
.languages{display:flex;gap:4px}
.languages button{min-width:44px;padding:8px;background:transparent;color:#d6e4ed}
.languages button[aria-pressed=true]{background:#28485f;color:white}
main{max-width:1090px;margin:clamp(28px,8vw,112px) auto;padding:0 24px;display:grid;grid-template-columns:1fr minmax(0,470px);column-gap:clamp(26px,7vw,94px);row-gap:16px;align-items:center}
.intro{min-width:0}.chip{display:inline-block;border-radius:30px;padding:5px 12px;background:#dceee6;color:#205d4c;font-size:.84rem;font-weight:750}
h1{font-size:clamp(2.2rem,5vw,3.7rem);letter-spacing:-.035em;line-height:1.07;margin:15px 0 12px;overflow-wrap:anywhere}
.intro p{color:#465e70;margin:0;max-width:34ch}
.office{height:154px;max-width:380px;margin-top:31px;position:relative;border:1px solid #d2e0e8;border-radius:19px;background:radial-gradient(ellipse at 40% 20%,#fbfefe,#deebf2);overflow:hidden}
.table{position:absolute;inset:37px 20% 30px;border:1px solid #94b5bf;border-radius:50%;background:#b6d6dc;box-shadow:0 6px 0 #9bbbc6}
.office i{position:absolute;display:block;border-radius:13px;background:#f7fbfd;border:1px solid #aac5d1;width:17%;height:28px;bottom:16px;left:20%}
.office i:nth-of-type(2){left:42%;bottom:9px}.office i:nth-of-type(3){left:64%}
.panel{min-width:0;background:white;border:1px solid #ccdbe5;border-radius:19px;box-shadow:0 12px 35px #193a5415;padding:clamp(20px,4vw,36px)}
h2{font-size:1.45rem;line-height:1.25;margin:0 0 12px}#status{color:#425b6d;margin:0 0 16px;overflow-wrap:anywhere}
label{display:block;font-weight:650;margin-bottom:5px}
input,button,textarea{font:inherit}input,textarea{width:100%;min-width:0;border:1px solid #9cb3c4;border-radius:8px;padding:10px 12px;color:inherit;background:#fff}
button{border:1px solid transparent;border-radius:8px;min-height:44px;padding:9px 14px;background:#176488;color:white;font-weight:650;cursor:pointer}
button:disabled{opacity:.58;cursor:wait}input:focus-visible,button:focus-visible,textarea:focus-visible{outline:3px solid #63a3be;outline-offset:2px}
textarea{resize:vertical;min-height:96px}#task-form label+input,#task-form label+textarea{margin-bottom:10px}
.task-list{list-style:none;margin:0 0 16px;padding:0;display:grid;gap:8px}
.task-list li{padding:10px 12px;border:1px solid #d7e5eb;border-radius:10px;background:#f7fafc;overflow-wrap:anywhere}
.task-list strong{display:block}.task-list small{display:block;color:#536c7b}.task-list p{margin:6px 0 0;white-space:pre-wrap;color:#34495a}
.meeting-freshness{margin-top:5px;color:#835624!important;font-weight:650}.task-note{font-size:.9rem}.task-links{list-style:none;margin:8px 0 0;padding:0 0 0 12px;border-left:3px solid #c5dbe5;display:grid;gap:6px}
.task-links li{padding:6px 8px;background:#fff}#task-requests h3{font-size:1.05rem;margin:18px 0 8px}
.google{width:100%;background:#fff;color:#183149;border:1px solid #9cb3c4}.secondary{background:#e6eef4;color:#193c54}
.divider{display:flex;align-items:center;gap:10px;margin:17px 0;color:#536c7b;font-size:.85rem}
.divider::before,.divider::after{content:"";height:1px;background:#dbe5eb;flex:1}
form button{margin-top:9px}form+form{margin-top:15px}
.actions{display:flex;gap:8px;flex-wrap:wrap}.actions:not(:has(>button:not([hidden]))){display:none}
.workspace{padding:14px 17px;background:#f1f7fa;border:1px solid #d7e5eb;border-radius:11px;margin:0 0 16px}
#room-title{font-size:1.16rem;font-weight:750;margin:0 0 8px;overflow-wrap:anywhere}
.settings{grid-column:2}
.settings p{margin:0 0 12px;color:#425b6d}
.settings .actions{margin-top:14px}
#link-step{font-weight:700}
dl{display:flex;gap:10px;margin:0;color:#3f596b}dd{margin:0;font-variant-numeric:tabular-nums;font-weight:700}
@media(max-width:720px){.settings{grid-column:auto}main{grid-template-columns:minmax(0,1fr);gap:22px;margin:25px auto;padding:0 16px 28px}header{padding:12px 16px}.office{display:none}}
`;

const script = `
const copy = {
  zh: {
    brand:"AI 辦公室", test:"合成 Test", heading:"帳號與工作區", intro:"登入後，查看你有權限存取的合成工作區。",
    loadingTitle:"檢查登入狀態", loading:"正在載入…", signIn:"登入工作區", signInText:"請使用合成 Test 帳號。",
    syntheticLogin:"合成 Test 登入", syntheticEmailLogin:"合成 Test Email 登入（不寄出真實郵件）", officeLink:"前往辦公室", localLoginIntro:"本機 Docker Test · 合成資料。可使用合成 Test 登入；Email 驗證和帳號連結目前無法使用。",
    localEmailLoginIntro:"本機 Docker Test · 合成資料。可使用合成 Test Google 登入和合成 Test Email 登入；驗證碼只會出現在假信箱，不會寄出真實郵件。帳號連結和真實登入服務目前無法使用。",
    localTestOnly:"本機 Docker Test · 合成資料。Google 登入、Email 驗證和帳號連結目前無法使用。",
    testSeatIntro:"本機 Test。這裡不提供任何登入；只有已核准 owner 的既有登入能唯讀查看辦公室的 Test 真實座席任務區。帳號工作區仍是合成資料。",
    claimLabel:"一次性本機領取碼", claimSubmit:"領取本機 owner session", claimHelp:"只有 owner 在這台電腦上由 operator 寫出的檔案裡才有這個碼。5 分鐘內有效，只能用一次。這不是登入頁。",
    claimFailed:"領取碼無法使用。請 operator 重新發一個。",
    googleTestOnly:"請使用獲准的 Google 測試帳號。工作區僅顯示合成資料。", google:"使用 Google 登入", or:"或使用 Email", email:"合成 Email 地址", send:"發送驗證碼", resend:"重新發送",
    otp:"八位數驗證碼", verify:"驗證並登入", sent:"若地址符合條件，將收到驗證碼。", working:"正在處理…",
    oauthFailed:"Google 登入未完成，請重試。", failed:"操作未完成，請重試。", otpFailed:"驗證碼無法使用，請重試。",
    pending:"等待工作區核准", pendingText:"已登入。核准後可在此重新檢查。",
    linkTitle:"登入方式", linkHelp:"連結前須重新驗證原有登入方式，再驗證要新增的方式。Google 會要求選擇帳號，可能沿用現有登入。",
    linkedMethods:"已連結的方式", linkStart:"連結另一種登入方式", linkExisting:"重新驗證原有登入方式", linkIncoming:"驗證要新增的登入方式",
    linkReady:"兩種方式皆已驗證。", googleVerify:"使用 Google 驗證", verifyLink:"驗證 Email", finishLink:"完成連結", cancelLink:"取消連結",
    linkExpired:"連結已過期，請重新開始。", linkError:"驗證或連結未完成，請重新檢查或重試。", linkDone:"登入方式已連結。",
    room:"合成工作區", readOnly:"唯讀", revision:"修訂版本", refresh:"重新檢查", logout:"登出",
    taskPanel:"任務需求", taskHelp:"送出的需求會是「待處理」。Dot 之後會審閱、分派；送出不會自動啟動任何 agent、提供者或授權，也不能指定座席。",
    taskTitleLabel:"標題", taskDescriptionLabel:"說明（選填）", taskSubmit:"送出需求", taskReload:"重新讀取",
    taskSent:"需求已送出，狀態：待處理。", taskAlready:"這個需求先前已送出，沒有重複建立。",
    taskConflict:"這個需求碼已用於不同內容。請再送出一次，會用新的需求碼。", taskLimit:"這個房間已有 50 個待處理需求，請等 Dot 處理後再送。",
    taskInvalid:"標題需 1 到 120 字、不能有控制字元；說明最多 2000 字，只能換行。", taskSignedOut:"登入已失效，請重新領取 owner session。",
    taskRetry:"無法確認是否已送出。再按一次送出會用同一個需求碼，不會重複建立。", taskFailed:"需求沒有送出，請重新整理頁面後再試。",
    taskMine:"我的需求", taskNone:"還沒有需求。", taskListUnknown:"目前無法讀取需求清單，不代表沒有需求。", taskTruncated:"只顯示最新 20 筆。",
    taskBoard:"任務區（Test 真實座席，只讀）", taskTimeline:"最近事件", taskBoardUnknown:"目前無法讀取任務區，不代表沒有任務。",
    taskBoardEmpty:"這間 Test 房間目前沒有任務。", taskNoEvents:"沒有已讀取的事件。",
    taskLinkNote:"Dot 接受需求時會建立 1 到 3 個任務，列在該需求下方。「Dot 已接受」只代表已分派，不代表工作已通過驗收；驗收只看任務區的核對事件。Agent 是否在線未知。",
    taskCreatedAt:"送出時間", taskReadAt:"讀取時間", operator:"operator", unknownStatus:"未知狀態",
    "status.pending":"待處理", "status.accepted":"Dot 已接受並分派（不代表已驗收）", "status.declined":"Dot 已婉拒，沒有建立任務",
    decidedAt:"Dot 決定時間", linkedTasks:"Dot 建立的任務", linkState:"狀態", linkLastEvent:"最後事件", linkAcceptance:"驗收",
    linkMissing:"不在目前讀取的任務區內，狀態未知（不代表已完成）", linkBoardUnknown:"任務區無法讀取，狀態未知",
    acceptPassed:"已通過 Dot 核對", acceptOutside:"狀態為已核對，但核對事件不在目前讀取的事件內", acceptNot:"尚未通過驗收",
    noLastEvent:"不在目前讀取的事件內",
    meetingShow:"顯示討論狀態", meetingNone:"這個需求沒有已記錄的討論。", meetingUnknown:"目前無法讀取這個需求的討論狀態，不代表沒有討論。",
    meetingRetry:"再讀一次討論狀態",
    meetingStale:"已 1 分鐘以上未更新；以下僅為上次讀取的紀錄，不代表目前狀態。",
    meetingReadTimeUnknown:"伺服器讀取時間無法確認。",
    meetingWatchHelp:"只自動讀取最近選擇的待處理需求，每 30 秒一次，最多 5 分鐘；讀取不代表任何席位在線或被喚醒。",
    "summary.closed":"整體：所有任務已結案", "summary.checked":"整體：所有任務已核對", "summary.waiting":"整體：有任務等待 Dot 核對",
    "summary.cancelled":"整體：有任務已取消，請看各任務", "summary.progress":"整體：進行中", "summary.unknown":"整體：部分任務狀態未知",
    "state.assigned":"已指派", "state.acknowledged":"已確認", "state.in_progress":"進行中", "state.blocked":"受阻", "state.reported":"已回報，待核對",
    "state.verified":"已驗收", "state.needs_work":"需修正", "state.closed":"已結案", "state.cancelled":"已取消",
    "event.task.created":"建立任務", "event.task.acknowledged":"確認接單", "event.task.started":"開始", "event.task.blocked":"受阻",
    "event.task.unblocked":"解除受阻", "event.task.reported":"完成回報（自報）", "event.task.verified":"核對通過", "event.task.needs_work":"退回修正",
    "event.task.closed":"結案", "event.task.cancelled":"取消", "event.question.asked":"提問", "event.question.answered":"回答",
    "event.progress.posted":"進度", "event.handoff.proposed":"交接", "event.next_step.set":"下一步", "event.event.corrected":"更正",
    "event.handoff.observed":"觀察到的交接", "event.handoff.accepted":"觀察交接的核對決定",
  },
  en: {
    brand:"AI Office", test:"Synthetic Test", heading:"Account & workspace", intro:"Sign in to view your approved synthetic workspace.",
    loadingTitle:"Checking sign-in", loading:"Loading…", signIn:"Sign in", signInText:"Use a synthetic Test account.",
    syntheticLogin:"Synthetic Test sign-in", syntheticEmailLogin:"Synthetic Test Email sign-in (no real email is sent)", officeLink:"Open Office", localLoginIntro:"Local Docker Test · Synthetic data. Synthetic Test sign-in is available. Email verification and account linking are unavailable.",
    localEmailLoginIntro:"Local Docker Test · Synthetic data. Synthetic Test Google sign-in and synthetic Test Email sign-in are available. Codes appear only in a fake mailbox; no real email is sent. Account linking and real sign-in providers are unavailable.",
    localTestOnly:"Local Docker Test · Synthetic data. Google sign-in, Email verification and account linking are currently unavailable.",
    testSeatIntro:"Local Test. No sign-in is offered here; only an approved owner's existing session can read the Office's Test real-seat task board, read-only. The account workspace is still synthetic data.",
    claimLabel:"One-time local claim code", claimSubmit:"Claim the local owner session", claimHelp:"Only the owner has this code, in the file the operator wrote on this computer. It works once, within 5 minutes. This is not a sign-in page.",
    claimFailed:"That claim code can't be used. Ask the operator for a new one.",
    googleTestOnly:"Use an approved Google Test account. The workspace contains synthetic data only.", google:"Continue with Google", or:"or use Email", email:"Synthetic email address", send:"Send verification code", resend:"Resend code",
    otp:"Eight-digit verification code", verify:"Verify and sign in", sent:"If the address is eligible, a code will be sent.", working:"Working…",
    oauthFailed:"Google sign-in did not complete. Try again.", failed:"The request did not complete. Try again.", otpFailed:"The code could not be verified. Try again.",
    pending:"Waiting for workspace approval", pendingText:"You’re signed in. Check again after approval.",
    linkTitle:"Sign-in methods", linkHelp:"Verify your current method again, then verify the one you’re adding. Google asks you to select an account and may reuse your existing sign-in.",
    linkedMethods:"Linked methods", linkStart:"Link another sign-in method", linkExisting:"Verify your current method again", linkIncoming:"Verify the method you’re adding",
    linkReady:"Both methods are verified.", googleVerify:"Verify with Google", verifyLink:"Verify Email", finishLink:"Finish linking", cancelLink:"Cancel linking",
    linkExpired:"Linking expired. Start again.", linkError:"Verification or linking did not complete. Check again or retry.", linkDone:"Sign-in method linked.",
    room:"Synthetic workspace", readOnly:"Read-only", revision:"Revision", refresh:"Check again", logout:"Sign out",
    taskPanel:"Task requests", taskHelp:"A request you send starts as Pending. Dot reviews and assigns it later; sending starts no agent, provider or grant, and can't pick a seat.",
    taskTitleLabel:"Title", taskDescriptionLabel:"Description (optional)", taskSubmit:"Send request", taskReload:"Read again",
    taskSent:"Request sent. Status: Pending.", taskAlready:"This request was already sent; no duplicate was made.",
    taskConflict:"That request key was used for different text. Send again to use a new key.", taskLimit:"This room already has 50 pending requests. Send again once Dot has handled some.",
    taskInvalid:"The title needs 1 to 120 characters with no control characters; the description allows up to 2000 characters and line breaks only.",
    taskSignedOut:"Your session has ended. Claim a new owner session.",
    taskRetry:"It isn't known whether the request went through. Sending again reuses the same key, so no duplicate is made.",
    taskFailed:"The request wasn't sent. Reload the page and try again.",
    taskMine:"My requests", taskNone:"No requests yet.", taskListUnknown:"The request list can't be read right now; that doesn't mean there are none.", taskTruncated:"Showing the newest 20.",
    taskBoard:"Task board (Test real seats, read-only)", taskTimeline:"Recent events", taskBoardUnknown:"The task board can't be read right now; that doesn't mean there are no tasks.",
    taskBoardEmpty:"This Test room has no tasks.", taskNoEvents:"No events were read.",
    taskLinkNote:"When Dot accepts a request it creates 1 to 3 tasks, listed under that request. “Accepted by Dot” means assigned, not that the work passed acceptance; acceptance comes only from the board's check events. Agent presence is unknown.",
    taskCreatedAt:"Sent", taskReadAt:"Read at", operator:"operator", unknownStatus:"Unknown status",
    "status.pending":"Pending", "status.accepted":"Accepted and assigned by Dot (not acceptance of the work)",
    "status.declined":"Declined by Dot; no task was created",
    decidedAt:"Dot decided", linkedTasks:"Tasks Dot created", linkState:"State", linkLastEvent:"Last event", linkAcceptance:"Acceptance",
    linkMissing:"Not in the current board view; state unknown (not done)", linkBoardUnknown:"The task board can't be read; state unknown",
    acceptPassed:"Passed Dot's check", acceptOutside:"State says checked, but the check event isn't among the events read", acceptNot:"Not accepted yet",
    noLastEvent:"Not among the events read",
    meetingShow:"Show discussion status", meetingNone:"No discussion is recorded for this request.",
    meetingUnknown:"This request's discussion status can't be read right now; that doesn't mean there is none.",
    meetingRetry:"Read discussion status again",
    meetingStale:"Not refreshed for at least a minute; this is the previous snapshot, not current status.",
    meetingReadTimeUnknown:"The server's read time cannot be confirmed.",
    meetingWatchHelp:"Only the most recently selected pending request refreshes every 30 seconds, for up to 5 minutes. Reading does not prove seat presence or a wake.",
    "summary.closed":"Overall: every task is closed", "summary.checked":"Overall: every task has been checked", "summary.waiting":"Overall: a task is waiting for Dot's check",
    "summary.cancelled":"Overall: a task was cancelled; see each task", "summary.progress":"Overall: in progress", "summary.unknown":"Overall: some task states are unknown",
    "state.assigned":"Assigned", "state.acknowledged":"Acknowledged", "state.in_progress":"In progress", "state.blocked":"Blocked", "state.reported":"Reported, awaiting check",
    "state.verified":"Verified", "state.needs_work":"Needs work", "state.closed":"Closed", "state.cancelled":"Cancelled",
    "event.task.created":"Task created", "event.task.acknowledged":"Acknowledged", "event.task.started":"Started", "event.task.blocked":"Blocked",
    "event.task.unblocked":"Unblocked", "event.task.reported":"Reported (self-report)", "event.task.verified":"Check passed", "event.task.needs_work":"Sent back",
    "event.task.closed":"Closed", "event.task.cancelled":"Cancelled", "event.question.asked":"Question", "event.question.answered":"Answer",
    "event.progress.posted":"Progress", "event.handoff.proposed":"Handoff", "event.next_step.set":"Next step", "event.event.corrected":"Correction",
    "event.handoff.observed":"Observed handoff", "event.handoff.accepted":"Decision on observed handoff",
  },
};
const $ = id => document.getElementById(id);
let language = "zh", state = "loading", notice = "", email = "", room, busy = false;
const localPreview = document.body.dataset.profile === "local-preview";
let linkStatus, linkNotice = "", otpLink;
const initialUrl = new URL(location.href);
if (initialUrl.searchParams.get("link") === "failed") {
  linkNotice = "linkError";
  history.replaceState(null, "", "/account");
}
if (initialUrl.searchParams.get("signin") === "failed") {
  notice = "oauthFailed";
  history.replaceState(null, "", "/account");
}
function render() {
  document.documentElement.lang = language === "zh" ? "zh-Hant" : "en";
  document.title = copy[language].brand + " · " + copy[language].heading;
  document.querySelectorAll("[data-copy]").forEach(el => { el.textContent = copy[language][el.dataset.copy]; });
  document.querySelectorAll("[data-lang]").forEach(el => el.setAttribute("aria-pressed", String(el.dataset.lang === language)));
  const titles = { loading:"loadingTitle", signedOut:"signIn", pending:"pending", workspace:"room", error:"loadingTitle" };
  const messages = { loading:"loading", signedOut:localPreview ? (document.body.dataset.testSeat === "true" ? "testSeatIntro" : $("synthetic-email-login-entry") ? "localEmailLoginIntro" : $("synthetic-login-entry") ? "localLoginIntro" : "localTestOnly") : document.body.dataset.profile === "configured-test" ? "googleTestOnly" : "signInText", pending:"pendingText", workspace:"readOnly", error:"failed" };
  $("panel-title").textContent = copy[language][titles[state]];
  $("status").textContent = copy[language][busy ? "working" : (notice || messages[state])];
  $("signed-out").hidden = localPreview || state !== "signedOut";
  const syntheticEntry = $("synthetic-login-entry");
  if (syntheticEntry) syntheticEntry.hidden = state !== "signedOut";
  const syntheticEmailEntry = $("synthetic-email-login-entry");
  if (syntheticEmailEntry) syntheticEmailEntry.hidden = state !== "signedOut";
  const claimForm = $("claim-form");
  if (claimForm) claimForm.hidden = state !== "signedOut";
  const officeEntry = $("office-entry");
  if (officeEntry) officeEntry.hidden = state !== "workspace";
  $("otp-form").hidden = !email;
  $("send").textContent = copy[language][email ? "resend" : "send"];
  $("workspace").hidden = state !== "workspace";
  $("logout").hidden = state !== "workspace" && state !== "pending";
  $("retry").hidden = state !== "pending" && state !== "error";
  $("room-title").textContent = room?.title ?? "";
  $("revision").textContent = room?.revision ?? "";
  renderLink();
  document.querySelectorAll(".panel button").forEach(button => { button.disabled = busy; });
  renderTasks();
  scheduleMeetingTimer();
}

async function refresh() {
  state = "loading";
  room = undefined;
  // Identity is being checked again: discard data and fence in-flight reads before rendering.
  ++taskReadSeq; taskRequests = undefined; taskBoard = undefined; clearMeetings();
  render();
  try {
    const response = await fetch("/api/workspace");
    if (response.status === 401) state = "signedOut";
    else if (response.status === 403) state = "pending";
    else if (response.ok) {
      room = await response.json();
      if (room.synthetic !== true || !Number.isSafeInteger(room.revision) || typeof room.title !== "string") throw Error();
      state = "workspace";
    } else throw Error();
  } catch { state = "error"; }
  await refreshLink();
  await loadTasks();
  render();
}

async function run(action, failure = "failed") {
  if (busy) return;
  busy = true;
  notice = "";
  render();
  try { await action(); }
  catch { notice = failure; }
  finally { busy = false; render(); }
}

async function bootstrap(path) {
  const response = await fetch(path);
  if (!response.ok) throw Error();
  return (await response.json()).csrf;
}

function post(path, csrf, value, extra = {}) {
  return fetch(path, {
    method:"POST", headers:{"Accept":"application/json","X-Account-CSRF":csrf,"Content-Type":"application/json", ...extra},
    body: value === undefined ? undefined : JSON.stringify(value),
  });
}

let emailCsrf;
$("google").addEventListener("click", () => run(async () => {
  const path = "/auth/google/start";
  const response = await post(path, await bootstrap(path));
  if (!response.ok) throw Error();
  goGoogle((await response.json()).location);
}, "oauthFailed"));

$("email-form").addEventListener("submit", event => {
  event.preventDefault();
  void run(async () => {
    const address = $("email").value.trim();
    const path = "/auth/email/start";
    const csrf = await bootstrap(path);
    const response = await post(path, csrf, { email:address });
    if (response.status !== 202) throw Error();
    emailCsrf = csrf;
    email = address;
    $("otp").value = "";
    notice = "sent";
    render();
    $("otp").focus();
  });
});

$("otp-form").addEventListener("submit", event => {
  event.preventDefault();
  void run(async () => {
    const response = await post("/auth/email/verify", emailCsrf, { email, code:$("otp").value });
    $("otp").value = "";
    if (!response.ok || (await response.json()).signedIn !== true) throw Error();
    email = "";
    emailCsrf = undefined;
    $("email-form").reset();
    await refresh();
  }, "otpFailed");
});

$("retry").addEventListener("click", () => run(refresh));
$("logout").addEventListener("click", () => run(async () => {
  const csrf = sessionCsrf();
  if (!csrf) throw Error();
  const response = await post("/auth/logout", csrf);
  if (response.status !== 204 && response.status !== 401) throw Error();
  await refresh();
}));
function sessionCsrf() {
  return document.cookie.split(";").map(part => part.trim())
    .find(part => part.startsWith("__Host-office-csrf-test="))?.split("=")[1];
}

function goGoogle(locationValue) {
  const next = new URL(locationValue);
  if (next.origin !== "https://accounts.google.com" || next.pathname !== "/o/oauth2/v2/auth") throw Error();
  location.assign(next.href);
}

async function refreshLink() {
  if (localPreview || document.body.dataset.profile === "configured-test" || (state !== "pending" && state !== "workspace")) {
    linkStatus = undefined;
    otpLink = undefined;
    return;
  }
  try {
    const result = await fetch("/auth/link/status");
    linkStatus = result.ok ? await result.json() : undefined;
  } catch { linkStatus = undefined; }
}

function linkStep() {
  const link = linkStatus?.link;
  if (!link || linkStatus.providers.length !== 1) return null;
  if (link.existing && link.incoming) return { ready: true };
  const current = linkStatus.providers[0];
  return link.existing ? { slot: "incoming", provider: current === "google" ? "email" : "google" } :
    { slot: "existing", provider: current };
}

function renderLink() {
  const step = linkStep();
  const labels = { google:"Google", email:"Email" };
  $("link-settings").hidden = !linkStatus || !["pending","workspace"].includes(state);
  $("providers").textContent = linkStatus ?
    copy[language].linkedMethods + " · " + linkStatus.providers.map(provider => labels[provider]).join(" / ") : "";
  $("link-status").textContent = copy[language][linkNotice || (linkStatus?.expired ? "linkExpired" : "")] ?? "";
  $("link-start").hidden = linkStatus?.providers.length !== 1 || Boolean(step);
  $("link-active").hidden = !step;
  $("link-step").textContent = step ? copy[language][step.ready ? "linkReady" :
    step.slot === "existing" ? "linkExisting" : "linkIncoming"] : "";
  $("link-google").hidden = step?.provider !== "google";
  $("link-email-form").hidden = step?.provider !== "email";
  $("link-otp-form").hidden = step?.provider !== "email" || otpLink?.slot !== step.slot;
  $("link-complete").hidden = !step?.ready;
}

async function linkAction(action) {
  if (busy) return;
  busy = true;
  linkNotice = "";
  render();
  try { await action(); }
  catch { linkNotice = "linkError"; await refreshLink(); }
  finally { busy = false; render(); }
}

async function linkPost(path, payload, slot) {
  const csrf = sessionCsrf();
  if (!csrf) throw Error();
  const result = await post("/auth/link/" + path, csrf, payload, slot ? { "X-Account-Link-Slot":slot } : {});
  if (!result.ok) throw Error();
  return result;
}

$("link-start").addEventListener("click", () => linkAction(async () => {
  await linkPost("start");
  otpLink = undefined;
  await refreshLink();
}));

$("link-cancel").addEventListener("click", () => linkAction(async () => {
  await linkPost("cancel");
  otpLink = undefined;
  $("link-email-form").reset();
  $("link-otp-form").reset();
  await refreshLink();
}));

$("link-google").addEventListener("click", () => linkAction(async () => {
  const response = await linkPost("google/start", undefined, linkStep().slot);
  goGoogle((await response.json()).location);
}));

$("link-email-form").addEventListener("submit", event => {
  event.preventDefault();
  void linkAction(async () => {
    const address = $("link-email").value.trim();
    const { slot } = linkStep();
    const response = await linkPost("email/start", { email:address }, slot);
    const { challenge } = await response.json();
    if (typeof challenge !== "string") throw Error();
    otpLink = { email:address, slot, challenge };
    $("link-otp-form").reset();
    linkNotice = "sent";
    render();
    $("link-otp").focus();
  });
});

$("link-otp-form").addEventListener("submit", event => {
  event.preventDefault();
  void linkAction(async () => {
    const { email, slot, challenge } = otpLink;
    const code = $("link-otp").value;
    $("link-otp-form").reset();
    await linkPost("email/verify", { email, challenge, code }, slot);
    otpLink = undefined;
    $("link-email-form").reset();
    await refreshLink();
  });
});

$("link-complete").addEventListener("click", () => linkAction(async () => {
  await linkPost("complete");
  linkNotice = "linkDone";
  await refresh();
}));

document.querySelectorAll("[data-lang]").forEach(button => button.addEventListener("click", () => {
  language = button.dataset.lang;
  render();
}));
// The owner-only local claim: a same-origin fetch with the one-time code in the body only.
$("claim-form")?.addEventListener("submit", async event => {
  event.preventDefault();
  busy = true; notice = ""; render();
  let claimed = false;
  try {
    const response = await fetch("/auth/local-claim", { method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Account-Claim": "1" }, body: JSON.stringify({ code: $("claim-code").value }) });
    claimed = response.status === 204;
  } catch { claimed = false; }
  $("claim-code").value = "";
  busy = false;
  if (!claimed) { notice = "claimFailed"; render(); return; }
  await refresh();
});

// Owner task requests (only when the server mounted them: #task-requests exists). A request is
// only ever sent as "pending"; this page shows what the server and the real-seat board return,
// nothing invented. The request key is made once per intended request and reused on retry.
const taskPanel = $("task-requests");
const SEATS = { dot:"Dot", claude:"Claude Duet", grok:"Grok Bot" };
const REQUEST_STATUSES = ["pending","accepted","declined"];
let taskIntent, taskNotice = "", taskBusy = false, taskRequests, taskBoard;
// N7 (B3): a read-only meeting snapshot; the owner must opt in to selecting a request. The
// most recently selected pending request can refresh for a short, finite window while visible.
// Neither the timer nor any snapshot establishes agent presence, wake, or authorization.
const meetingPanel = Boolean($("meeting-status-on"));
const MEETING_REQUEST = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const meetings = new Map();
const MEETING_TIMEOUT_MS = 15000;
const MEETING_REFRESH_MS = 30000;
const MEETING_STALE_MS = 60000;
const MEETING_WATCH_MS = 300000;
const ACTIVE_MEETING_PHASES = ["proposal", "review", "revision", "awaiting_decision"];
let meetingSeq = 0, taskReadSeq = 0, meetingTimer, meetingWatch;
const meetingTick = () => typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
const meetingAge = entry => Math.max(0, Date.now() - entry.receivedAt, meetingTick() - entry.receivedTick);
const snapshot = entry => entry.state === "none" || entry.state === "shown";
function stopMeetingTimer() {
  if (meetingTimer !== undefined && typeof clearTimeout === "function") clearTimeout(meetingTimer);
  meetingTimer = undefined;
}
function clearMeetings() {
  stopMeetingTimer();
  meetingWatch = undefined;
  for (const entry of meetings.values()) entry.abort?.();
  meetings.clear();
}
function watchMeeting(requestId) {
  meetingWatch = { requestId, until:Date.now() + MEETING_WATCH_MS, untilTick:meetingTick() + MEETING_WATCH_MS };
}
function watchedSnapshot() {
  if (!meetingWatch || Date.now() >= meetingWatch.until || meetingTick() >= meetingWatch.untilTick ||
      busy || taskBusy || document.hidden || state !== "workspace") return null;
  const request = taskRequests?.requests.find(row => row.requestId === meetingWatch.requestId);
  const entry = meetings.get(meetingWatch.requestId);
  if (request?.status !== "pending" || !entry || !snapshot(entry)) return null;
  // No persisted meeting yet may turn into an open meeting; unknown/error is never a claimed absence.
  // A terminal or explicitly retired meeting stops automatic reads. Unconfirmed authority stays unconfirmed.
  if (entry.state === "shown" && (!ACTIVE_MEETING_PHASES.includes(entry.meeting.phase) ||
      !["current", "unconfirmed"].includes(entry.meeting.authorityStatus) ||
      globalThis.officeMeetingView?.presentMeeting(entry.meeting).state !== entry.meeting.phase)) return null;
  return { requestId:meetingWatch.requestId, entry };
}
// One timer, never a hidden/background loop. Old snapshots (including terminal ones) receive an
// age label. Only the explicit active selection may issue a GET. The timer never sends a wake or mutation.
function scheduleMeetingTimer() {
  stopMeetingTimer();
  if (!meetingPanel || state !== "workspace" || !taskRequests || document.hidden || typeof setTimeout !== "function") return;
  let wait = Infinity;
  for (const entry of meetings.values()) if (snapshot(entry) && meetingAge(entry) < MEETING_STALE_MS) {
    wait = Math.min(wait, MEETING_STALE_MS - meetingAge(entry));
  }
  const active = watchedSnapshot();
  if (active) wait = Math.min(wait, Math.max(0, MEETING_REFRESH_MS - meetingAge(active.entry)));
  if (Number.isFinite(wait)) meetingTimer = setTimeout(meetingTimerTick, Math.max(1, Math.ceil(wait)));
}
function meetingTimerTick() {
  stopMeetingTimer();
  if (!meetingPanel || document.hidden || state !== "workspace") return;
  const active = watchedSnapshot();
  if (active && meetingAge(active.entry) >= MEETING_REFRESH_MS) void readMeeting(active.requestId).then(render);
  render();
}
if (meetingPanel) document.addEventListener?.("visibilitychange", () => {
  if (document.hidden) stopMeetingTimer();
  else meetingTimerTick();
});
function meetingButton(requestId, key) {
  const button = node("button", label(key), "secondary");
  button.type = "button";
  button.addEventListener("click", () => loadMeeting(requestId));
  return button;
}
function meetingBlock(requestId) {
  const box = node("div", undefined, "task-meeting");
  const entry = meetings.get(requestId);
  const view = globalThis.officeMeetingView;
  const readAt = () => entry.checkedAt && at(entry.checkedAt) ?
    node("small", label("taskReadAt") + " " + at(entry.checkedAt)) : node("small", label("meetingReadTimeUnknown"));
  const snapshotNotice = () => {
    if (meetingAge(entry) >= MEETING_STALE_MS) {
      const stale = node("small", label("meetingStale"), "meeting-freshness");
      stale.setAttribute("role", "status");
      box.append(stale);
    }
  };
  const snapshotFooter = () => box.append(readAt(), meetingButton(requestId, "meetingRetry"));
  if (!entry) box.append(meetingButton(requestId, "meetingShow"));
  else if (entry.state === "loading") box.append(node("small", label("working")));
  else if (entry.state === "none") { snapshotNotice(); box.append(node("small", label("meetingNone"))); snapshotFooter(); }
  else if (entry.state === "shown" && view) {
    snapshotNotice();
    const cut = taskBoard?.board.truncated;
    const board = taskBoard ? { tasks: taskBoard.board.tasks, events: taskBoard.board.events,
      ...(cut && typeof cut === "object" ? { truncated: { tasks: cut.tasks === true, events: cut.events === true } } : {}) } : null;
    const content = node("div");
    view.renderMeeting(document, content, view.presentMeeting(entry.meeting, { locale: language === "en" ? "en" : "zh-TW", board }));
    box.append(content);
    snapshotFooter();
  } else box.append(node("small", label("meetingUnknown")), meetingButton(requestId, "meetingRetry"));
  return box;
}
// Starts a new read for one request and returns when it has landed or been superseded. Only the read whose number is
// still the request's current one may write; an older read is aborted where the page can, and ignored either way.
function readMeeting(requestId) {
  if (!meetingPanel || state !== "workspace" || !MEETING_REQUEST.test(requestId) ||
      !taskRequests?.requests.some(row => row.requestId === requestId)) return Promise.resolve();
  meetings.get(requestId)?.abort?.();
  const token = ++meetingSeq;
  const controller = typeof AbortController === "function" ? new AbortController() : undefined;
  meetings.set(requestId, { state: "loading", token, abort: () => controller?.abort() });
  return (async () => {
    let next = { state: "unknown" }, timer;
    const expired = new Promise(resolve => {
      if (typeof setTimeout === "function") timer = setTimeout(() => { controller?.abort(); resolve(null); }, MEETING_TIMEOUT_MS);
    });
    try {
      const response = await Promise.race([fetch("/api/task-requests/" + requestId + "/meeting", { credentials:"same-origin",
        headers:{ "Accept":"application/json" }, ...(controller ? { signal: controller.signal } : {}) }), expired]);
      const body = response?.status === 200 ? await Promise.race([response.json(), expired]) : null;
      const checkedAt = typeof body?.checkedAt === "string" ? body.checkedAt : undefined;
      if (body?.available === true && body.meeting === null) next = { state: "none", checkedAt };
      else if (body?.available === true && body.meeting !== null && typeof body.meeting === "object" && body.meeting.requestId === requestId) {
        next = { state: "shown", meeting: body.meeting, checkedAt };
      }
    } catch { next = { state: "unknown" }; }
    finally { if (timer !== undefined && typeof clearTimeout === "function") clearTimeout(timer); }
    if (state === "workspace" && meetings.get(requestId)?.token === token) meetings.set(requestId, { ...next, token, receivedAt:Date.now(), receivedTick:meetingTick() });
  })();
}
async function loadMeeting(requestId) {
  if (!meetingPanel || state !== "workspace" || !taskRequests?.requests.some(row => row.requestId === requestId)) return;
  watchMeeting(requestId);
  const read = readMeeting(requestId);
  render();
  await read;
  render();
}
// #task-reload: read the selected requests again beside the list and the board; a request no longer listed is dropped.
function reloadMeetings() {
  if (!meetingPanel) return;
  if (meetingWatch && meetings.has(meetingWatch.requestId)) watchMeeting(meetingWatch.requestId);
  for (const requestId of [...meetings.keys()]) void readMeeting(requestId).then(render);
}
function dropUnlistedMeetings() {
  if (!taskRequests) { clearMeetings(); return; }
  const listed = new Set(taskRequests.requests.map(request => request.requestId));
  for (const [requestId, entry] of [...meetings]) if (!listed.has(requestId)) { entry.abort?.(); meetings.delete(requestId); }
  if (meetingWatch && !listed.has(meetingWatch.requestId)) meetingWatch = undefined;
}
const label = key => copy[language][key] ?? "";
const at = value => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString(language === "en" ? "en-GB" : "zh-TW", { hour12:false }) : "";
};
const node = (tag, text, className) => {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = String(text);
  if (className) item.className = className;
  return item;
};
function newRequestKey() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
const points = value => Array.from(value).length;
function validRequest(title, description) {
  return points(title) >= 1 && points(title) <= 120 && title === title.trim() && !/[\\u0000-\\u001f\\u007f-\\u009f]/.test(title) &&
    points(description) <= 2000 && !/[\\u0000-\\u0009\\u000b-\\u001f\\u007f-\\u009f]/.test(description);
}
const validRequestRow = row => row !== null && typeof row === "object" && typeof row.requestId === "string" &&
  typeof row.title === "string" && typeof row.description === "string" && typeof row.status === "string" && typeof row.createdAt === "string" &&
  validDecision(row);
// N3: pending has no decision; accepted links 1 to 3 tasks tr-<requestId>-<n> in order; declined links none.
// Without N3 the field is absent. Any other shape makes the whole list unknown rather than half-believed.
function validDecision(row) {
  const decision = row.decision;
  if (decision === undefined || decision === null) return row.status !== "accepted" && row.status !== "declined";
  if (typeof decision !== "object" || typeof decision.decidedAt !== "string" || !Number.isFinite(Date.parse(decision.decidedAt)) ||
      !Array.isArray(decision.taskIds)) return false;
  if (row.status === "declined") return decision.taskIds.length === 0;
  return row.status === "accepted" && decision.taskIds.length >= 1 && decision.taskIds.length <= 3 &&
    decision.taskIds.every((id, index) => id === "tr-" + row.requestId + "-" + (index + 1));
}
// One linked task, joined with the board by taskId: its own state, last event and time, and acceptance
// only from a check in the events read. A task the board does not show is unknown, never done.
function linkedTask(taskId) {
  const item = node("li");
  if (!taskBoard) { item.append(node("strong", taskId), node("small", label("linkBoardUnknown"))); return { item, state: null }; }
  const task = taskBoard.board.tasks.find(entry => entry.taskId === taskId);
  if (!task) { item.append(node("strong", taskId), node("small", label("linkMissing"))); return { item, state: null }; }
  const own = taskBoard.board.events.filter(event => event.taskId === taskId)
    .sort((a, b) => Date.parse(b.committedAt) - Date.parse(a.committedAt));
  const last = own[0];
  const check = own.find(event => event.type === "task.verified" && event.attempt === task.attempt);
  const accepted = ["verified", "closed"].includes(task.state) ? (check ? label("acceptPassed") + " · " + at(check.committedAt) : label("acceptOutside"))
    : label("acceptNot");
  item.append(node("strong", task.title + " · " + (SEATS[task.assignee] ?? task.assignee)),
    node("small", label("linkState") + ": " + (label("state." + task.state) || task.state)),
    node("small", label("linkLastEvent") + ": " + (last ? (label("event." + last.type) || last.type) + " · " + at(last.committedAt) : label("noLastEvent"))),
    node("small", label("linkAcceptance") + ": " + accepted));
  return { item, state: task.state };
}
function summary(states) {
  if (states.some(state => state === null)) return "summary.unknown";
  if (states.some(state => state === "cancelled")) return "summary.cancelled";
  if (states.every(state => state === "closed")) return "summary.closed";
  if (states.some(state => state === "reported")) return "summary.waiting";
  if (states.every(state => state === "verified" || state === "closed")) return "summary.checked";
  return "summary.progress";
}

async function loadTasks() {
  if (!taskPanel) return;
  const token = ++taskReadSeq;
  if (state !== "workspace") { taskRequests = undefined; taskBoard = undefined; clearMeetings(); return; }
  const read = async (path, check) => {
    try {
      const response = await fetch(path, { credentials:"same-origin", headers:{ "Accept":"application/json" } });
      if (response.status !== 200) return null;
      const body = await response.json();
      return check(body) ? body : null;
    } catch { return null; }
  };
  const [requests, board] = await Promise.all([
    read("/api/task-requests", body => body?.available === true && Array.isArray(body.requests) && body.requests.every(validRequestRow)),
    read("/test-seat/board", body => body?.available === true && body.board?.namespace === "test-seat" &&
      Array.isArray(body.board.tasks) && Array.isArray(body.board.events)),
  ]);
  if (state !== "workspace" || token !== taskReadSeq) return;
  taskRequests = requests; taskBoard = board;
  dropUnlistedMeetings();
}

function renderTasks() {
  if (!taskPanel) return;
  taskPanel.hidden = state !== "workspace";
  $("task-status").textContent = taskBusy ? label("working") : label(taskNotice);
  $("task-submit").disabled = taskBusy || busy;
  $("task-reload").disabled = taskBusy || busy;
  const requests = $("task-request-list");
  if (!taskRequests) {
    $("task-requests-note").textContent = label("taskListUnknown");
    requests.replaceChildren();
  } else {
    $("task-requests-note").textContent = taskRequests.requests.length ? (taskRequests.truncated === true ? label("taskTruncated") : "") : label("taskNone");
    requests.replaceChildren(...taskRequests.requests.map(request => {
      const item = node("li");
      const status = REQUEST_STATUSES.includes(request.status) ? label("status." + request.status) : label("unknownStatus");
      item.append(node("strong", request.title), node("small", status + " · " + label("taskCreatedAt") + " " + at(request.createdAt)));
      if (request.description) item.append(node("p", request.description));
      if (request.decision) item.append(node("small", label("decidedAt") + " " + at(request.decision.decidedAt)));
      if (request.status === "accepted") {
        const links = request.decision.taskIds.map(linkedTask);
        const list = node("ul", undefined, "task-links");
        list.append(...links.map(link => link.item));
        item.append(node("small", label(summary(links.map(link => link.state)))), node("small", label("linkedTasks")), list);
      }
      if (meetingPanel && MEETING_REQUEST.test(request.requestId)) item.append(meetingBlock(request.requestId));
      return item;
    }));
  }
  const tasks = $("task-board-tasks"), events = $("task-board-events");
  if (!taskBoard) {
    $("task-board-note").textContent = label("taskBoardUnknown");
    tasks.replaceChildren();
    events.replaceChildren();
    return;
  }
  const board = taskBoard.board;
  $("task-board-note").textContent = (board.tasks.length ? "" : label("taskBoardEmpty") + " ") + label("taskReadAt") + " " + at(taskBoard.checkedAt);
  const titles = new Map(board.tasks.map(task => [task.taskId, task.title]));
  tasks.replaceChildren(...board.tasks.map(task => {
    const item = node("li");
    item.append(node("strong", task.title), node("small", (SEATS[task.assignee] ?? task.assignee) + " · " +
      (label("state." + task.state) || task.state) + " · " + at(task.lastEventAt)));
    return item;
  }));
  const recent = [...board.events].sort((a, b) => Date.parse(b.committedAt) - Date.parse(a.committedAt)).slice(0, 15);
  events.replaceChildren(...(recent.length ? recent.map(event => {
    const item = node("li");
    const actor = event.actor?.kind === "operator" ? label("operator") : SEATS[event.actor?.seat] ?? label("unknownStatus");
    item.append(node("strong", (label("event." + event.type) || event.type) + " · " + (titles.get(event.taskId) ?? event.taskId ?? "")),
      node("small", actor + " · " + at(event.committedAt)));
    return item;
  }) : [node("li", label("taskNoEvents"))]));
}

async function sendTaskRequest() {
  const title = $("task-title-input").value.trim();
  const description = $("task-description").value.replaceAll("\\r\\n", "\\n");
  if (!validRequest(title, description)) { taskNotice = "taskInvalid"; return; }
  const csrf = sessionCsrf();
  if (!csrf) { taskNotice = "taskSignedOut"; return; }
  // The same text keeps its key, so a retry can never make a second request.
  if (!taskIntent || taskIntent.title !== title || taskIntent.description !== description) taskIntent = { key:newRequestKey(), title, description };
  let response;
  try {
    response = await fetch("/api/task-requests", { method:"POST", credentials:"same-origin", mode:"same-origin",
      headers:{ "Accept":"application/json", "Content-Type":"application/json", "X-Account-CSRF":csrf },
      body:JSON.stringify({ requestKey:taskIntent.key, title, description }) });
  } catch { taskNotice = "taskRetry"; return; }
  if (response.status === 201 || response.status === 200) {
    let result;
    try { result = await response.json(); } catch { taskNotice = "taskRetry"; return; }
    // A status code alone does not prove which request committed. Keep the
    // idempotency key and entered text if the response is malformed.
    if (!result || typeof result.requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(result.requestId) ||
        typeof result.createdAt !== "string" || !Number.isFinite(Date.parse(result.createdAt)) ||
        result.replayed !== (response.status === 200) || !REQUEST_STATUSES.includes(result.status) ||
        (response.status === 201 && result.status !== "pending")) { taskNotice = "taskRetry"; return; }
    taskNotice = result.replayed ? "taskAlready" : "taskSent";
    taskIntent = undefined;
    $("task-form").reset();
  } else if (response.status === 409) { taskNotice = "taskConflict"; taskIntent = undefined; }
  else if (response.status === 429) taskNotice = "taskLimit";
  else if (response.status === 400) { taskNotice = "taskInvalid"; taskIntent = undefined; }
  else if (response.status === 401) { taskNotice = "taskSignedOut"; taskIntent = undefined; }
  else if (response.status === 403 || response.status === 404 || response.status === 405) taskNotice = "taskFailed";
  else taskNotice = "taskRetry";
}

$("task-form")?.addEventListener("submit", event => {
  event.preventDefault();
  if (taskBusy) return;
  taskBusy = true; taskNotice = ""; render();
  void (async () => {
    try { await sendTaskRequest(); } catch { taskNotice = "taskRetry"; }
    if (taskNotice === "taskSignedOut") { taskBusy = false; await refresh(); return; }
    await loadTasks();
    taskBusy = false;
    render();
  })();
});
$("task-reload")?.addEventListener("click", () => {
  if (taskBusy) return;
  taskBusy = true; taskNotice = "";
  reloadMeetings();
  render();
  void loadTasks().finally(() => { taskBusy = false; render(); });
});
void refresh();
`;

const TASK_PANEL = '<section id="task-requests" class="panel settings" aria-labelledby="task-panel-title" hidden>' +
  '<h2 id="task-panel-title" data-copy="taskPanel">任務需求</h2>' +
  '<p data-copy="taskHelp">送出的需求會是「待處理」。Dot 之後會審閱、分派；送出不會自動啟動任何 agent、提供者或授權，也不能指定座席。</p>' +
  '<form id="task-form"><label for="task-title-input" data-copy="taskTitleLabel">標題</label>' +
  '<input id="task-title-input" type="text" maxlength="240" autocomplete="off" required>' +
  '<label for="task-description" data-copy="taskDescriptionLabel">說明（選填）</label>' +
  '<textarea id="task-description" maxlength="4000" rows="4"></textarea>' +
  '<button id="task-submit" type="submit" data-copy="taskSubmit">送出需求</button></form>' +
  '<p id="task-status" role="status" aria-live="polite"></p>' +
  '<h3 data-copy="taskMine">我的需求</h3><p id="task-requests-note" class="task-note"></p><ul id="task-request-list" class="task-list"></ul>' +
  '<h3 data-copy="taskBoard">任務區（Test 真實座席，只讀）</h3>' +
  '<p data-copy="taskLinkNote" class="task-note">Dot 接受需求時會建立 1 到 3 個任務，列在該需求下方。「Dot 已接受」只代表已分派，不代表工作已通過驗收；驗收只看任務區的核對事件。Agent 是否在線未知。</p>' +
  '<p id="task-board-note" class="task-note"></p><ul id="task-board-tasks" class="task-list"></ul>' +
  '<h3 data-copy="taskTimeline">最近事件</h3><ol id="task-board-events" class="task-list"></ol>' +
  '<div class="actions"><button id="task-reload" type="button" class="secondary" data-copy="taskReload">重新讀取</button></div></section>';

export function accountUi(path, fixture = true, { localPreview = false, syntheticLogin = false, syntheticEmailLogin = false, officeLink = false,
  testSeat = false, localClaim = false, taskRequests = false, meetingStatus = false } = {}) {
  const asset = {
    "/account": [html, "text/html"],
    "/account/style.css": [css, "text/css"],
    "/account/app.js": [script, "text/javascript"],
  }[path];
  if (!asset) return null;
  let body = path === "/account" && !fixture ? asset[0]
    .replace("<body>", '<body data-profile="configured-test">')
    .replace('<div id="email-options">', '<div id="email-options" hidden>') : asset[0];
  if (path === "/account" && localPreview === true) {
    body = body.replace("<body>", '<body data-profile="local-preview">')
      .replace('<p data-copy="intro">登入後，查看你有權限存取的合成工作區。</p>',
        '<p data-copy="localTestOnly">本機 Docker Test · 合成資料。Google 登入、Email 驗證和帳號連結目前無法使用。</p>');
  }
  if (path === "/account" && localPreview === true && syntheticLogin === true) {
    body = body.replace('data-copy="localTestOnly">本機 Docker Test · 合成資料。Google 登入、Email 驗證和帳號連結目前無法使用。',
      'data-copy="localLoginIntro">本機 Docker Test · 合成資料。可使用合成 Test 登入；Email 驗證和帳號連結目前無法使用。')
      .replace('<div id="signed-out" hidden>', '<a id="synthetic-login-entry" href="/auth/google/test-login" data-copy="syntheticLogin" hidden>合成 Test 登入</a><div id="signed-out" hidden>');
  }
  // Only with the explicit synthetic Email opt-in: a fake in-browser mailbox, no provider.
  if (path === "/account" && localPreview === true && syntheticLogin === true && syntheticEmailLogin === true) {
    body = body.replace('data-copy="localLoginIntro">本機 Docker Test · 合成資料。可使用合成 Test 登入；Email 驗證和帳號連結目前無法使用。',
      'data-copy="localEmailLoginIntro">本機 Docker Test · 合成資料。可使用合成 Test Google 登入和合成 Test Email 登入；驗證碼只會出現在假信箱，不會寄出真實郵件。帳號連結和真實登入服務目前無法使用。')
      .replace('<div id="signed-out" hidden>', '<a id="synthetic-email-login-entry" href="/auth/email/test-login" data-copy="syntheticEmailLogin" hidden>合成 Test Email 登入（不寄出真實郵件）</a><div id="signed-out" hidden>');
  }
  // The real-seat Test page offers no sign-in at all (the server refuses the synthetic ones with it).
  if (path === "/account" && localPreview === true && testSeat === true && syntheticLogin !== true && syntheticEmailLogin !== true) {
    body = body.replace('<body data-profile="local-preview">', '<body data-profile="local-preview" data-test-seat="true">')
      .replace('data-copy="localTestOnly">本機 Docker Test · 合成資料。Google 登入、Email 驗證和帳號連結目前無法使用。',
        'data-copy="testSeatIntro">本機 Test。這裡不提供任何登入；只有已核准 owner 的既有登入能唯讀查看辦公室的 Test 真實座席任務區。帳號工作區仍是合成資料。');
  }
  // The owner-only local claim form, only on the real-seat Test page with the claim route mounted.
  if (path === "/account" && localPreview === true && testSeat === true && localClaim === true &&
      syntheticLogin !== true && syntheticEmailLogin !== true) {
    body = body.replace('<div id="signed-out" hidden>', '<form id="claim-form" hidden><label for="claim-code" data-copy="claimLabel">一次性本機領取碼</label>' +
      '<input id="claim-code" type="password" autocomplete="off" spellcheck="false" maxlength="43" required>' +
      '<button type="submit" data-copy="claimSubmit">領取本機 owner session</button><p data-copy="claimHelp">只有 owner 在這台電腦上由 operator 寫出的檔案裡才有這個碼。5 分鐘內有效，只能用一次。這不是登入頁。</p></form>' +
      '<div id="signed-out" hidden>');
  }
  // Owner task requests (N1's routes), only on the real-seat Test page when the server mounted them.
  if (path === "/account" && localPreview === true && testSeat === true && taskRequests === true &&
      syntheticLogin !== true && syntheticEmailLogin !== true) {
    body = body.replace("</main>", TASK_PANEL + "</main>");
    // N7 (B3): the meeting status reader, only beside the task requests; the view scripts load beside app.js.
    if (meetingStatus === true) {
      body = body.replace('<section id="task-requests"', '<div id="meeting-status-on" hidden></div><section id="task-requests"')
        .replace('<form id="task-form">', '<p class="task-note" data-copy="meetingWatchHelp">只自動讀取最近選擇的待處理需求，每 30 秒一次，最多 5 分鐘；讀取不代表任何席位在線或被喚醒。</p><form id="task-form">')
        .replace('<script type="module" src="/account/app.js"></script>',
          '<script type="module" src="/account/app.js"></script>\n<script type="module" src="/account/meeting-panel.js"></script>');
    }
  }
  if (path === "/account" && localPreview === true && officeLink === true) {
    body = body.replace('<div class="actions">', '<div class="actions"><a id="office-entry" href="/" data-copy="officeLink" hidden>前往辦公室</a>');
  }
  return new Response(body, { headers: {
    "Content-Type": asset[1] + "; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  } });
}
