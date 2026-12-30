"""Native-agent connection center. Native auth is not a room inference token."""
import json, os, platform, shlex, shutil, subprocess, tempfile
from pathlib import Path

AGENTS={"GPT":"Dot (GPT)","Claude":"Claude Duet","Grok":"Grok Bot"}
APPS={"Claude":"Claude","Grok":"Grok Bot"}
DOCS={"GPT":"https://developers.openai.com/siwc/token-sharing-open-source",
      "Claude":"https://support.claude.com/en/articles/17631495-get-started-with-claude-duet",
      "Grok":"https://docs.grok.com/grok-bot/mcp"}
ENV_NAMES={"GPT":("OPENAI_API_KEY","OPENAI_MODEL"),"Claude":("ANTHROPIC_API_KEY","ANTHROPIC_MODEL"),"Grok":("XAI_API_KEY","XAI_MODEL")}

def claude_path():
    p=Path.home()/".local/bin/claude"
    return str(p) if p.is_file() and os.access(p,os.X_OK) else shutil.which("claude")

def clean_env():
    # Do not inherit API keys or alternate inference credentials.
    return {k:os.environ[k] for k in ("HOME","PATH","LANG","LC_ALL","TMPDIR","USER","LOGNAME","SHELL") if k in os.environ}

def connection_state(agent, runner=subprocess.run):
    if agent not in AGENTS: raise ValueError("不支援的 Agent")
    k,m=ENV_NAMES[agent]
    state={"agent":agent,"display_name":AGENTS[agent],"oauth_status":"not_configured",
           "inference_status":"manual_only","api_configured":bool(os.environ.get(k) and os.environ.get(m)),
           "docs":DOCS[agent]}
    if agent=="GPT":
        state["native_status"]="dot_manual"
        state["launch_available"]=False
    elif agent=="Claude":
        path=claude_path()
        state["launch_available"]=bool(path) and platform.system()=="Darwin"
        state["native_status"]="cli_available" if path else "cli_missing"
        state["oauth_status"]="not_installed" if not path else "unknown"
        if path:
            try:
                result=runner([path,"auth","status"],capture_output=True,text=True,timeout=8,env=clean_env())
                d=json.loads(result.stdout)
                auth=str(d.get("authMethod","")).lower()
                state["oauth_status"]="signed_in" if d.get("loggedIn") and auth in ("oauth","claude.ai","claudeai","oauth_token") else "other_auth" if d.get("loggedIn") else "signed_out"
                if state["oauth_status"]=="signed_in":
                    state["inference_status"]="cli_available_unverified"
            except (OSError,subprocess.TimeoutExpired,ValueError,TypeError,json.JSONDecodeError): pass
    else:
        path=Path("/Applications")/(APPS[agent]+".app")
        alternate=Path.home()/"Applications"/(APPS[agent]+".app")
        state["launch_available"]=platform.system()=="Darwin" and (path.is_dir() or alternate.is_dir())
        state["native_status"]="app_available" if state["launch_available"] else "app_unknown"
    # No external auth challenge, account data, token file or model API is read.
    return state

def states():
    return [connection_state(a) for a in AGENTS]

def start_login(agent, directory=None, opener=subprocess.Popen):
    """Open the user's existing native official app; user completes its own login."""
    state=connection_state(agent)
    if agent=="GPT": raise ValueError("Dot 是既有對話，不是另一個可透過 OpenAI API OAuth 取得的模型。")
    if not state["launch_available"]: raise ValueError("未找到原生 App，請由官方入口登入。")
    if agent=="Claude":
        root=Path(directory)/"login";root.mkdir(parents=True,exist_ok=True,mode=0o700)
        script=root/"claude-login.command"
        cmd=" ".join(shlex.quote(x) for x in [claude_path(),"auth","login","--claudeai"])
        script.write_text("#!/bin/sh\n"+cmd+"\nprintf '\\n登入完成後回討論室按重新檢查。\\n'\n")
        script.chmod(0o700)
        opener(["/usr/bin/open","-a","Terminal",str(script)],env=clean_env(),stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        return {"started":True,"message":"已開啟官方 Claude CLI OAuth 登入；請本人完成驗證，再點重新檢查。"}
    opener(["/usr/bin/open","-a",APPS[agent]],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    return {"started":True,"message":"已開啟原生 "+APPS[agent]+"；請自行完成其官方登入。這不代表本討論室的 OAuth / MCP 已連線。"}

def call_claude(prompt, runner=subprocess.run):
    """Use the unmodified, locally signed-in Claude Code CLI; no extracted tokens."""
    state=connection_state("Claude",runner)
    if state["oauth_status"]!="signed_in": raise ValueError("尚未確認 Claude Code 使用自己的 Claude 訂閱登入")
    path=claude_path()
    with tempfile.TemporaryDirectory(prefix="roundtable-claude-") as temp:
        args=[path,"--print","--tools","","--strict-mcp-config","--mcp-config",'{"mcpServers":{}}',
              "--setting-sources","","--disable-slash-commands","--no-session-persistence","--output-format","json"]
        try:
            r=runner(args,input=prompt,capture_output=True,text=True,timeout=120,env=clean_env(),cwd=temp)
        except (OSError,subprocess.TimeoutExpired):
            raise ValueError("Claude CLI 請求失敗或逾時；可能已使用額度，不自動重送") from None
        if r.returncode!=0: raise ValueError("Claude CLI 未完成；不記錄或自動重送")
        try:
            d=json.loads(r.stdout)
            text=d.get("result")
            if d.get("is_error") or not isinstance(text,str) or not text.strip(): raise ValueError()
            models=list(d.get("modelUsage",{}))
        except (ValueError,TypeError,json.JSONDecodeError):
            raise ValueError("Claude CLI 回覆不完整，未記錄提交") from None
        return text, ("Claude Code / "+models[0] if len(models)==1 else "Claude Code CLI（模型未確認）")
