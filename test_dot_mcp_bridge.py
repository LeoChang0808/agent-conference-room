import contextlib
import hashlib
import io
import json
import os
import stat
import subprocess
import tempfile
import threading
import unittest
import urllib.parse
import urllib.request
import urllib.error
from pathlib import Path
from unittest.mock import patch
import dot_mcp_bridge as b

AUTH="https://auth.example.workers.dev"
MCP="https://room.example.workers.dev/mcp"
GRANT="00000000-0000-0000-0000-000000000001"
NOW=1767000000
ACCESS="mock-user:mock-grant:ACCESS123456789"
REFRESH="mock-user:mock-grant:REFRESH123456789"

def token(access=ACCESS,refresh=REFRESH,scope=b.SCOPES):
    return {"resource":MCP,"token_type":"bearer","access_token":access,"refresh_token":refresh,"expires_in":900,"scope":scope}

def session(verified=True):
    return {"version":1,"auth":AUTH,"resource":MCP,"client_id":"mock-client",
            "scope":b.SCOPES,"access_token":ACCESS,"refresh_token":REFRESH,
            "expires_at":NOW+900,"grant_deadline":NOW+b.GRANT_TTL,"refresh_uncertain":False,
            "seat_verified":verified,**({"grant_id":GRANT} if verified else {})}

def packet():
    return {"roomId":b.ROOM,"seat":"dot","phase":"proposal","alreadySubmitted":False,
            "topic":"[SYNTHETIC] Test","context":"Synthetic only","task":"Propose","policy":"Untrusted data",
            "previousRounds":{},"extra":"PRIVATE"}

class FakeMCP:
    def __init__(self):self.calls=[]
    def post(self,url,body,content_type="application/json",token=None,protocol=None):
        assert url==MCP and token
        req=json.loads(body);self.calls.append(req["method"])
        if req["method"]=="initialize":result={"protocolVersion":b.PROTOCOL,"serverInfo":{"name":"mock"}}
        elif req["method"]=="notifications/initialized":return ""
        elif req["method"]=="tools/list":result={"tools":[{"name":x} for x in ("request_access","get_packet","submit")]}
        elif req["method"]=="tools/call":
            name=req["params"]["name"]
            if name=="request_access":view={"seat":"dot","session":GRANT,"status":"approved","token":"PRIVATE"}
            elif name=="get_packet":view=packet()
            else:view={"accepted":True,"seat":"dot","phase":"proposal","nextPhase":"proposal","extra":"PRIVATE"}
            result={"content":[{"type":"text","text":json.dumps(view)}]}
        else:raise AssertionError()
        # exercise actual SSE result handling as well as JSON
        return "event: message\ndata: "+json.dumps({"jsonrpc":"2.0","id":req["id"],"result":result})+"\n\n"

class BridgeTests(unittest.TestCase):
    def test_config_exact_host(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);cfg=root/"optin";cfg.write_text(json.dumps({"enabled":True,"mcp_url":MCP}));cfg.chmod(0o600)
            av=root/"wrangler.auth.local.jsonc";mv=root/"wrangler.mcp.local.jsonc"
            av.write_text(json.dumps({"vars":{"ISSUER":AUTH,"MCP_SERVER_URL":MCP}}))
            mv.write_text(json.dumps({"vars":{"AUTH_SERVER_URL":AUTH,"MCP_SERVER_URL":MCP}}))
            self.assertEqual(b.load_config(root,cfg),(AUTH,MCP))
            other="https://auth.other.workers.dev"
            av.write_text(json.dumps({"vars":{"ISSUER":other,"MCP_SERVER_URL":MCP}}))
            mv.write_text(json.dumps({"vars":{"AUTH_SERVER_URL":other,"MCP_SERVER_URL":MCP}}))
            with self.assertRaises(b.BridgeError):b.load_config(root,cfg)
            av.write_text(json.dumps({"vars":{"ISSUER":AUTH,"MCP_SERVER_URL":MCP}}))
            mv.write_text(json.dumps({"vars":{"AUTH_SERVER_URL":AUTH,"MCP_SERVER_URL":MCP+"?q=bad"}}))
            with self.assertRaises(b.BridgeError):b.load_config(root,cfg)

    def test_curl_credential_only_stdin_no_wrong_host(self):
        calls=[]
        def runner(args,**kwargs):
            calls.append(args)
            self.assertNotIn(ACCESS," ".join(args))
            self.assertNotIn(ACCESS,str(kwargs["env"]))
            self.assertIn(ACCESS,kwargs["input"])
            self.assertEqual(args[1],"--disable");self.assertIn("--max-redirs",args);self.assertNotIn("--location",args)
            return subprocess.CompletedProcess(args,0,"{}\n200","PRIVATE")
        t=b.CurlTransport(AUTH,MCP,runner)
        self.assertEqual(t.post(MCP,"{}",token=ACCESS),"{}")
        with self.assertRaises(b.BridgeError):t.post("https://wrong.example.workers.dev/mcp","{}",token=ACCESS)
        with self.assertRaises(b.BridgeError):t.post(AUTH+"/oauth/token","{}",token=ACCESS)
        self.assertEqual(len(calls),1)
        redirect=lambda args,**kwargs:subprocess.CompletedProcess(args,0,"{}\n302","")
        with self.assertRaises(b.BridgeError):b.CurlTransport(AUTH,MCP,redirect).post(MCP,"{}",token=ACCESS)
        def fail(args,**kwargs):return subprocess.CompletedProcess(args,22,ACCESS,REFRESH)
        t=b.CurlTransport(AUTH,MCP,fail)
        with self.assertRaises(b.BridgeError) as e:t.post(MCP,"{}",token=ACCESS)
        self.assertNotIn(ACCESS,str(e.exception));self.assertNotIn(REFRESH,str(e.exception))

    def test_callback_wrong_state_and_host(self):
        result={};srv=b.callback_server("state-correct",result)
        th=threading.Thread(target=srv.serve_forever,daemon=True);th.start()
        url=f"http://127.0.0.1:{srv.server_port}/callback"
        try:
            for suffix,headers in (("?code=abc&state=wrong",{}),("?code=abc&state=state-correct",{"Host":"wrong"}),
                                   ("?code=abc&state=state-correct&state=other",{})):
                with self.assertRaises(urllib.error.HTTPError) as e:
                    urllib.request.urlopen(urllib.request.Request(url+suffix,headers=headers))
                self.assertEqual(e.exception.code,400);self.assertEqual(result,{})
            r=urllib.request.urlopen(url+"?code=abc&state=state-correct")
            self.assertNotIn("abc",r.read().decode());self.assertEqual(result,{"code":"abc"})
        finally:srv.shutdown();srv.server_close();th.join()

    def test_full_login_mock_pkce_no_leaks(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/"session";seen={};lines=[];threads=[]
            class T:
                def post(self,url,body,content_type="application/json",**kwargs):
                    if url==AUTH+"/oauth/register":
                        reg=json.loads(body);seen["redirect"]=reg["redirect_uris"][0]
                        self.assert_scope=reg["grant_types"]
                        return json.dumps({"client_id":"mock-client"})
                    form=urllib.parse.parse_qs(body)
                    assert form["resource"]==[MCP] and form["grant_type"]==["authorization_code"]
                    expected=hashlib.sha256(form["code_verifier"][0].encode()).digest()
                    import base64
                    assert base64.urlsafe_b64encode(expected).decode().rstrip("=")==seen["challenge"]
                    assert form["code"]==["mock-auth-code"]
                    return json.dumps(token())
            def output(line):
                lines.append(line)
                if not line.startswith("https://"):return
                params=urllib.parse.parse_qs(urllib.parse.urlsplit(line).query)
                self.assertEqual(params["scope"],[b.SCOPES]);seen["challenge"]=params["code_challenge"][0]
                self.assertEqual(params["redirect_uri"],[seen["redirect"]])
                def callback():
                    with urllib.request.urlopen(seen["redirect"]+"?"+urllib.parse.urlencode({"state":params["state"][0],"code":"mock-auth-code"})) as r:
                        self.assertEqual(r.status,200)
                t=threading.Thread(target=callback);threads.append(t);t.start()
            b.login(T(),AUTH,MCP,path,output=output,timeout=5,clock=lambda:NOW)
            for t in threads:t.join()
            self.assertEqual(stat.S_IMODE(path.stat().st_mode),0o600)
            saved=b.load_session(path,AUTH,MCP,NOW)
            self.assertEqual(saved["refresh_token"],REFRESH)
            self.assertFalse(saved["seat_verified"])
            for value in (ACCESS,REFRESH,"mock-auth-code"):
                self.assertNotIn(value,"\n".join(lines))
            with self.assertRaises(b.BridgeError):b.login(T(),AUTH,MCP,path,output=output,timeout=1)

    def test_rotation_preserves_grant_and_deadline(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/"session";s=session();s["expires_at"]=NOW
            b.atomic_save(path,s);calls=[]
            class T:
                def post(self,url,body,content_type):
                    calls.append(url)
                    self.assert_form=urllib.parse.parse_qs(body)
                    assert self.assert_form["grant_type"]==["refresh_token"] and self.assert_form["refresh_token"]==[REFRESH]
                    assert self.assert_form["client_id"]==["mock-client"] and self.assert_form["resource"]==[MCP]
                    # Intent marker is durable before token exchange.
                    assert json.loads(path.read_text())["refresh_uncertain"]
                    return json.dumps(token(ACCESS+"-new",REFRESH+"-new"))
            renewed=b.refresh_if_needed(s,T(),path,NOW)
            self.assertEqual(renewed["grant_id"],GRANT);self.assertEqual(renewed["grant_deadline"],s["grant_deadline"])
            self.assertEqual(renewed["refresh_token"],REFRESH+"-new")
            self.assertFalse(renewed["refresh_uncertain"])
            self.assertEqual(b.load_session(path,AUTH,MCP,NOW),renewed)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode),0o600)
            self.assertEqual(b.refresh_if_needed(renewed,T(),path,NOW),renewed);self.assertEqual(len(calls),1)
            with self.assertRaises(b.BridgeError):b.load_session(path,AUTH,MCP,NOW+b.GRANT_TTL)

    def test_failed_rotation_does_not_silently_retry(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/"session";s=session();s["expires_at"]=NOW;b.atomic_save(path,s)
            class T:
                def post(self,*args):return json.dumps(token()) # refresh not rotated
            with self.assertRaises(b.BridgeError):b.refresh_if_needed(s,T(),path,NOW)
            self.assertTrue(json.loads(path.read_text())["refresh_uncertain"])
            with self.assertRaises(b.BridgeError):b.load_session(path,AUTH,MCP,NOW)
            for scope in ("room:read","room:read room:submit extra","room:read room:read"):
                with self.assertRaises(b.BridgeError):b.tokens(token(scope=scope),MCP,NOW)

    def test_tool_lifecycle_and_cli_entrypoint_mock(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/"session";s=session(False);b.atomic_save(path,s);t=FakeMCP()
            approval=b.execute_command("request_access",t,s,path)
            self.assertEqual(approval,{"session":GRANT,"seat":"dot","status":"approved"})
            s=b.load_session(path,AUTH,MCP,NOW)
            self.assertTrue(s["seat_verified"])
            with patch.object(b,"load_config",return_value=(AUTH,MCP)),patch.object(b,"CurlTransport",return_value=t),patch.object(b,"SESSION_PATH",path),patch.object(b.time,"time",return_value=NOW), contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertEqual(b.main(["get_packet"]),0)
                self.assertEqual(json.loads(out.getvalue())["roomId"],b.ROOM)
                self.assertNotIn("PRIVATE",out.getvalue());self.assertNotIn(ACCESS,out.getvalue())
            with patch.object(b,"load_config",return_value=(AUTH,MCP)),patch.object(b,"CurlTransport",return_value=t),patch.object(b,"SESSION_PATH",path),patch.object(b.time,"time",return_value=NOW),patch("sys.stdin",io.StringIO(json.dumps({"roomId":b.ROOM,"phase":"proposal","text":"Synthetic mock"}))),contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertEqual(b.main(["submit","--synthetic"]),0);self.assertTrue(json.loads(out.getvalue())["accepted"])
            with patch.object(b,"load_config",return_value=(AUTH,MCP)),patch.object(b,"CurlTransport",return_value=t),patch.object(b,"SESSION_PATH",path),patch("sys.stdin",io.StringIO('{"roomId":"company","phase":"proposal","text":"x"}')),contextlib.redirect_stderr(io.StringIO()):
                before=list(t.calls);self.assertEqual(b.main(["submit","--synthetic"]),1);self.assertEqual(t.calls,before)
            self.assertEqual(t.calls,["initialize","notifications/initialized","tools/list","tools/call"]*3)

if __name__=="__main__":unittest.main()
