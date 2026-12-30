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
<div class="divider"><span data-copy="or">或使用 Email</span></div>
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
main{max-width:1090px;margin:clamp(28px,8vw,112px) auto;padding:0 24px;display:grid;grid-template-columns:1fr minmax(0,470px);gap:clamp(26px,7vw,94px);align-items:center}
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
dl{display:flex;gap:10px;margin:0;color:#3f596b}dd{margin:0;font-variant-numeric:tabular-nums;font-weight:700}
@media(max-width:720px){main{grid-template-columns:minmax(0,1fr);gap:22px;margin:25px auto;padding:0 16px 28px}header{padding:12px 16px}.office{display:none}}
`;

const script = `
const copy = {
  zh: {
    brand:"AI 辦公室", test:"合成 Test", heading:"帳號與工作區", intro:"登入後，查看你有權限存取的合成工作區。",
    loadingTitle:"檢查登入狀態", loading:"正在載入…", signIn:"登入工作區", signInText:"請使用合成 Test 帳號。",
    google:"使用 Google 登入", or:"或使用 Email", email:"合成 Email 地址", send:"發送驗證碼", resend:"重新發送",
    otp:"八位數驗證碼", verify:"驗證並登入", sent:"若地址符合條件，將收到驗證碼。", working:"正在處理…",
    oauthFailed:"Google 登入未完成，請重試。", failed:"操作未完成，請重試。", otpFailed:"驗證碼無法使用，請重試。",
    pending:"等待工作區核准", pendingText:"已登入。核准後可在此重新檢查。",
    room:"合成工作區", readOnly:"唯讀", revision:"修訂版本", refresh:"重新檢查", logout:"登出",
  },
  en: {
    brand:"AI Office", test:"Synthetic Test", heading:"Account & workspace", intro:"Sign in to view your approved synthetic workspace.",
    loadingTitle:"Checking sign-in", loading:"Loading…", signIn:"Sign in", signInText:"Use a synthetic Test account.",
    google:"Continue with Google", or:"or use Email", email:"Synthetic email address", send:"Send verification code", resend:"Resend code",
    otp:"Eight-digit verification code", verify:"Verify and sign in", sent:"If the address is eligible, a code will be sent.", working:"Working…",
    oauthFailed:"Google sign-in did not complete. Try again.", failed:"The request did not complete. Try again.", otpFailed:"The code could not be verified. Try again.",
    pending:"Waiting for workspace approval", pendingText:"You’re signed in. Check again after approval.",
    room:"Synthetic workspace", readOnly:"Read-only", revision:"Revision", refresh:"Check again", logout:"Sign out",
  },
};
const $ = id => document.getElementById(id);
let language = "zh", state = "loading", notice = "", email = "", room, busy = false;
const initialUrl = new URL(location.href);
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
  const messages = { loading:"loading", signedOut:"signInText", pending:"pendingText", workspace:"readOnly", error:"failed" };
  $("panel-title").textContent = copy[language][titles[state]];
  $("status").textContent = copy[language][busy ? "working" : (notice || messages[state])];
  $("signed-out").hidden = state !== "signedOut";
  $("otp-form").hidden = !email;
  $("send").textContent = copy[language][email ? "resend" : "send"];
  $("workspace").hidden = state !== "workspace";
  $("logout").hidden = state !== "workspace" && state !== "pending";
  $("retry").hidden = state !== "pending" && state !== "error";
  $("room-title").textContent = room?.title ?? "";
  $("revision").textContent = room?.revision ?? "";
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

function post(path, csrf, value) {
  return fetch(path, {
    method:"POST", headers:{"Accept":"application/json","X-Account-CSRF":csrf,"Content-Type":"application/json"},
    body: value === undefined ? undefined : JSON.stringify(value),
  });
}

let emailCsrf;
$("google").addEventListener("click", () => run(async () => {
  const path = "/auth/google/start";
  const response = await post(path, await bootstrap(path));
  if (!response.ok) throw Error();
  const next = new URL((await response.json()).location);
  if (next.origin !== "https://accounts.google.com" || next.pathname !== "/o/oauth2/v2/auth") throw Error();
  location.assign(next.href);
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
  const csrf = document.cookie.split(";").map(part => part.trim())
    .find(part => part.startsWith("__Host-office-csrf-test="))?.split("=")[1];
  if (!csrf) throw Error();
  const response = await post("/auth/logout", csrf);
  if (response.status !== 204 && response.status !== 401) throw Error();
  await refresh();
}));
document.querySelectorAll("[data-lang]").forEach(button => button.addEventListener("click", () => {
  language = button.dataset.lang;
  render();
}));
void refresh();
`;

export function accountUi(path) {
  const asset = {
    "/account": [html, "text/html"],
    "/account/style.css": [css, "text/css"],
    "/account/app.js": [script, "text/javascript"],
  }[path];
  if (!asset) return null;
  return new Response(asset[0], { headers: {
    "Content-Type": asset[1] + "; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  } });
}
