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
input,button{font:inherit}input{width:100%;min-width:0;border:1px solid #9cb3c4;border-radius:8px;padding:10px 12px;color:inherit;background:#fff}
button{border:1px solid transparent;border-radius:8px;min-height:44px;padding:9px 14px;background:#176488;color:white;font-weight:650;cursor:pointer}
button:disabled{opacity:.58;cursor:wait}input:focus-visible,button:focus-visible{outline:3px solid #63a3be;outline-offset:2px}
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
}

async function refresh() {
  state = "loading";
  room = undefined;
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
void refresh();
`;

export function accountUi(path, fixture = true, { localPreview = false, syntheticLogin = false, syntheticEmailLogin = false, officeLink = false,
  testSeat = false, localClaim = false } = {}) {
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
