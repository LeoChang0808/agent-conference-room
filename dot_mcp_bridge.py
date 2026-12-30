#!/usr/bin/env python3
"""Explicit Dot synthetic-room MCP commands using standard OAuth PKCE and local rotated tokens."""
import argparse
import base64
import fcntl
import hashlib
import hmac
import http.server
import json
import os
import re
import secrets
import stat
import subprocess
import sys
import tempfile
import time
import urllib.parse
from contextlib import contextmanager
from pathlib import Path

from cloud_status import CONFIG_DIR, CONFIG_PATH, _read_origin, _read_private, _MCP_URL
from profiles import paths,production_boundary,verify_production,PROFILES

SCOPES = "room:read room:submit"
PHASES = ("proposal", "review", "revision")
SEATS = ("dot", "claude", "grok")
ROOM = "synthetic-v1"
PROTOCOL = "2025-06-18"
GRANT_TTL = 12 * 60 * 60
SESSION_PATH = CONFIG_DIR / ".env.dot-bridge.local"
_ID = re.compile(r"[A-Za-z0-9_.~-]{1,512}")
_TOKEN = re.compile(r"[A-Za-z0-9._~+/:=\-]{16,4096}")
_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


class BridgeError(Exception):
    """Only fixed, non-secret error descriptions are emitted."""


def require(ok, message="Bridge response invalid"):
    if not ok:
        raise BridgeError(message)


def read_vars(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as fp:
        info = os.fstat(fp.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o022,
                "Unsafe local Worker configuration")
        raw = fp.read(16385)
    require(len(raw) <= 16384, "Oversized local Worker configuration")
    return json.loads(raw)["vars"]


def load_config(directory=CONFIG_DIR, config_path=None,profile="test"):
    try:
        if profile=="production":return production_boundary(directory,config_path)
        require(profile=="test","Invalid environment profile")
        resource_origin = _read_origin(config_path or paths("test",directory)["read"])
        auth_vars = read_vars(directory / "wrangler.auth.local.jsonc")
        mcp_vars = read_vars(directory / "wrangler.mcp.local.jsonc")
        require(auth_vars.get("ENVIRONMENT","test")==mcp_vars.get("ENVIRONMENT","test")=="test","Test profile cannot use Production Worker configs")
        auth = auth_vars["ISSUER"]
        resource = resource_origin + "/mcp"
        require(not auth.startswith("https://tri-room-prod-auth.") and not resource_origin.startswith("https://tri-room-prod-mcp."),"Test profile cannot use Production endpoints")
        require(mcp_vars["AUTH_SERVER_URL"] == auth and auth_vars["MCP_SERVER_URL"] == resource == mcp_vars["MCP_SERVER_URL"],
                "Local OAuth and MCP configurations do not match")
        require(isinstance(auth, str) and _MCP_URL.fullmatch(auth + "/mcp"), "Invalid local authorization origin")
        # Both are distinct Workers in the same explicitly selected workers.dev account.
        require(auth != resource_origin and auth.split(".")[-3:] == resource_origin.split(".")[-3:],
                "Authorization origin account mismatch")
        return auth, resource
    except (OSError, KeyError, ValueError, TypeError, UnicodeError):
        raise BridgeError("Local HTTPS opt-in or Worker configuration missing/unsafe") from None


def scope_valid(scope):
    return isinstance(scope, str) and len(scope.split()) == 2 and set(scope.split()) == set(SCOPES.split())


def quoted(value):
    require(isinstance(value, str) and not any(ord(c) < 32 for c in value), "Invalid request field")
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


class CurlTransport:
    def __init__(self, auth, resource, runner=subprocess.run):
        self.auth, self.resource, self.runner = auth, resource, runner

    def post(self, url, body, content_type="application/json", token=None, protocol=None):
        require(url in (self.auth + "/oauth/register", self.auth + "/oauth/token", self.resource), "Unknown endpoint")
        require(token is None or (url == self.resource and _TOKEN.fullmatch(token)), "Invalid bearer use")
        require(content_type in ("application/json", "application/x-www-form-urlencoded"))
        # All request data, including tokens, code verifier and authorization code, lives only on stdin.
        fields = [("url", url), ("request", "POST"), ("header", "Content-Type: " + content_type),
                  ("header", "Accept: application/json, text/event-stream"), ("data-binary", body)]
        if token:
            fields.append(("header", "Authorization: Bearer " + token))
        if protocol:
            require(protocol == PROTOCOL)
            fields.append(("header", "MCP-Protocol-Version: " + protocol))
        config = "".join(k + " = " + quoted(v) + "\n" for k, v in fields)
        args = ["/usr/bin/curl", "--disable", "--config", "-", "--proto", "=https", "--tlsv1.2",
                "--max-redirs", "0", "--connect-timeout", "5", "--max-time", "20",
                "--max-filesize", "262144", "--fail", "--silent", "--show-error", "--write-out", "\n%{http_code}"]
        try:
            r = self.runner(args, input=config, text=True, capture_output=True, timeout=23,
                            env={"PATH":"/usr/bin:/bin"})
            require(r.returncode == 0 and len(r.stdout) <= 262148, "Remote request failed; no automatic retry")
            body, sep, status = r.stdout.rpartition("\n")
            allowed = ("201",) if url == self.auth + "/oauth/register" else ("200",) if url == self.auth + "/oauth/token" else ("200", "202")
            require(bool(sep) and status in allowed, "Remote HTTP response rejected; no automatic retry")
            return body
        except (OSError, subprocess.TimeoutExpired, UnicodeError):
            raise BridgeError("Remote request failed; no automatic retry") from None


def json_reply(raw):
    try:
        d = json.loads(raw)
        require(isinstance(d, dict), "Invalid remote response")
        return d
    except (ValueError, TypeError):
        raise BridgeError("Invalid remote response") from None


def oauth_post(transport, endpoint, data, form=False):
    raw = transport.post(endpoint, urllib.parse.urlencode(data) if form else json.dumps(data, ensure_ascii=True),
                         "application/x-www-form-urlencoded" if form else "application/json")
    result = json_reply(raw)
    require("error" not in result, "OAuth exchange failed; reauthorize if needed")
    return result


def callback_server(state, output):
    class Handler(http.server.BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self.connection.settimeout(5)
        def log_message(self, *_args):
            pass
        def finish_page(self, status, message):
            body=message.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type","text/plain; charset=utf-8")
            self.send_header("Cache-Control","no-store")
            self.send_header("Referrer-Policy","no-referrer")
            self.send_header("X-Frame-Options","DENY")
            self.send_header("Content-Length",str(len(body)))
            self.send_header("Connection","close")
            self.end_headers()
            self.wfile.write(body)
        def do_GET(self):
            valid_host = self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}"
            if not valid_host or len(self.path)>8192 or output:
                return self.finish_page(400,"Invalid callback.")
            u=urllib.parse.urlsplit(self.path)
            q=urllib.parse.parse_qs(u.query,keep_blank_values=True)
            states=q.get("state",[])
            if u.path!="/callback" or u.scheme or u.netloc or u.fragment or len(states)!=1 or not states[0].isascii() or not hmac.compare_digest(states[0],state):
                return self.finish_page(400,"Invalid callback.")
            if "error" in q:
                output["cancelled"]=True
                return self.finish_page(400,"Authorization declined.")
            codes=q.get("code",[])
            if len(codes)!=1 or not re.fullmatch(r"[A-Za-z0-9._~+/:=\-]{1,4096}",codes[0]):
                return self.finish_page(400,"Invalid callback.")
            output["code"]=codes[0]
            return self.finish_page(200,"Authorization callback received. Return to the local Dot bridge.")
    class QuietServer(http.server.HTTPServer):
        def handle_error(self,request,address):
            pass
    server=QuietServer(("127.0.0.1",0),Handler)
    server.timeout=0.5
    return server


@contextmanager
def session_lock(path):
    lock=path.with_name(path.name+".lock")
    fd=os.open(lock,os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW|os.O_NONBLOCK,0o600)
    try:
        info=os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode)==0o600 and info.st_uid==os.getuid(),
                "Unsafe local session lock")
        try:
            fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            raise BridgeError("Another Dot bridge command is running") from None
        yield
    finally:
        os.close(fd)


def atomic_save(path, session):
    # Existing destinations are validated without changing their contents; symlinks are rejected.
    if os.path.lexists(path):
        _read_private(path,32768)
    fd,tmp=tempfile.mkstemp(prefix=path.name+".",dir=path.parent)
    try:
        os.fchmod(fd,0o600)
        with os.fdopen(fd,"w") as f:
            json.dump(session,f,separators=(",",":"));f.write("\n");f.flush();os.fsync(f.fileno())
        os.replace(tmp,path)
        dirfd=os.open(path.parent,os.O_RDONLY)
        try:os.fsync(dirfd)
        finally:os.close(dirfd)
    finally:
        if os.path.lexists(tmp):os.unlink(tmp)


def tokens(result, resource, now):
    require(scope_valid(result.get("scope")), "OAuth scopes must exactly match room:read room:submit")
    require(result.get("resource")==resource and str(result.get("token_type","")).lower()=="bearer",
            "OAuth token audience or type invalid")
    access,refresh,ttl=(result.get(k) for k in ("access_token","refresh_token","expires_in"))
    require(isinstance(access,str) and _TOKEN.fullmatch(access) and isinstance(refresh,str) and _TOKEN.fullmatch(refresh)
            and access!=refresh and type(ttl) is int and 60<=ttl<=900,
            "OAuth tokens or lifetime not usable")
    return {"access_token":access,"refresh_token":refresh,"expires_at":now+ttl,"scope":SCOPES}


def load_session(path, auth, resource, now):
    try:
        session=json.loads(_read_private(path,32768).decode("ascii"))
        require(isinstance(session,dict),"Saved OAuth session invalid")
        require(session.get("version")==1 and session.get("auth")==auth and session.get("resource")==resource,
                "Saved session does not match configured endpoint")
        require(isinstance(session.get("client_id"),str) and _ID.fullmatch(session["client_id"]) and scope_valid(session.get("scope")),
                "Saved OAuth session invalid")
        require(all(isinstance(session.get(k),str) and _TOKEN.fullmatch(session[k]) for k in ("access_token","refresh_token")),
                "Saved OAuth tokens invalid")
        require(type(session.get("grant_deadline")) in (int,float) and now<session["grant_deadline"]<=now+GRANT_TTL
                and type(session.get("expires_at")) in (int,float) and session["expires_at"]<=session["grant_deadline"]+900,
                "Grant expired; login again")
        require(session.get("refresh_uncertain") is False, "Prior refresh outcome uncertain; login again")
        require(type(session.get("seat_verified")) is bool, "Session seat state invalid")
        if session["seat_verified"]:
            require(isinstance(session.get("grant_id"),str) and _UUID.fullmatch(session["grant_id"]),
                    "Session seat grant invalid")
        return session
    except (OSError, ValueError, KeyError, TypeError, UnicodeError):
        raise BridgeError("Local OAuth session missing/unsafe; login first") from None


def login(transport, auth, resource, path, replace=False, output=print, timeout=600, clock=time.time):
    require(not os.path.lexists(path) or replace, "Session exists; use explicit login --replace to reauthorize")
    if os.path.lexists(path):
        _read_private(path,32768)   # validate existing file before external registration
    started=clock()
    state=secrets.token_urlsafe(32);verifier=secrets.token_urlsafe(64)
    callback={}
    srv=callback_server(state,callback)
    redirect=f"http://127.0.0.1:{srv.server_port}/callback"
    try:
        reg=oauth_post(transport,auth+"/oauth/register",{"redirect_uris":[redirect],
                "client_name":"Dot local synthetic MCP bridge","token_endpoint_auth_method":"none",
                "grant_types":["authorization_code","refresh_token"],"response_types":["code"]})
        client=reg.get("client_id")
        require(isinstance(client,str) and _ID.fullmatch(client), "OAuth registration response invalid")
        challenge=base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        params=urllib.parse.urlencode({"client_id":client,"redirect_uri":redirect,"response_type":"code",
                  "code_challenge":challenge,"code_challenge_method":"S256","scope":SCOPES,"resource":resource,"state":state})
        output("Open the authorization URL in your own browser. Verify the client and choose seat dot:")
        output(auth+"/authorize?"+params)
        end=time.monotonic()+timeout
        while not callback and time.monotonic()<end:
            srv.handle_request()
    finally:
        srv.server_close()
    require("code" in callback, "Authorization not completed")
    result=oauth_post(transport,auth+"/oauth/token",{"grant_type":"authorization_code","code":callback["code"],
         "client_id":client,"redirect_uri":redirect,"code_verifier":verifier,"resource":resource},form=True)
    session={"version":1,"auth":auth,"resource":resource,"client_id":client,"grant_deadline":started+GRANT_TTL,
             "seat_verified":False,"refresh_uncertain":False,**tokens(result,resource,clock())}
    atomic_save(path,session)
    output("OAuth session stored locally. Run request_access; operator approval is separate.")


def refresh_if_needed(session, transport, path, now):
    if now<session["expires_at"]-45:
        return session
    require(now<session["grant_deadline"]-60, "Grant near expiry; login again")
    # Write intent before rotation. If token exchange or atomic save is ambiguous,
    # the persisted uncertain marker blocks all automatic retries.
    atomic_save(path,{**session,"refresh_uncertain":True})
    result=oauth_post(transport,session["auth"]+"/oauth/token",
       {"grant_type":"refresh_token","refresh_token":session["refresh_token"],"client_id":session["client_id"],
        "resource":session["resource"]},form=True)
    rotated=tokens(result,session["resource"],now)
    require(rotated["refresh_token"]!=session["refresh_token"] and rotated["access_token"]!=session["access_token"],
            "Refresh rotation not confirmed; login again")
    renewed={**session,**rotated,"refresh_uncertain":False}
    atomic_save(path,renewed)
    return renewed


def rpc_response(raw, request_id):
    # SDK can use JSON or SSE. Read only the matching JSON-RPC result; never print raw responses.
    try:
        if raw.lstrip().startswith("{"):
            candidates=[json.loads(raw)]
        else:
            candidates=[]
            for event in raw.replace("\r\n","\n").split("\n\n"):
                data="\n".join(line[5:].lstrip(" ") for line in event.split("\n") if line.startswith("data:"))
                if data:candidates.append(json.loads(data))
        matches=[x for x in candidates if isinstance(x,dict) and x.get("id")==request_id and x.get("jsonrpc")=="2.0"]
        require(len(matches)==1 and "error" not in matches[0] and isinstance(matches[0].get("result"),dict),
                "MCP request rejected; no automatic retry")
        return matches[0]["result"]
    except (ValueError, TypeError):
        raise BridgeError("MCP response invalid") from None


class MCP:
    def __init__(self,transport,session):
        self.transport,self.session,self.counter,self.protocol=transport,session,0,None
    def rpc(self,method,params):
        self.counter+=1
        message={"jsonrpc":"2.0","id":self.counter,"method":method,"params":params}
        raw=self.transport.post(self.session["resource"],json.dumps(message,ensure_ascii=True),
                   token=self.session["access_token"],protocol=self.protocol)
        return rpc_response(raw,self.counter)
    def start(self):
        init=self.rpc("initialize",{"protocolVersion":PROTOCOL,"capabilities":{},"clientInfo":{
             "name":"Dot local synthetic MCP bridge","version":"1.0"}})
        require(init.get("protocolVersion")==PROTOCOL and isinstance(init.get("serverInfo"),dict),"MCP version mismatch")
        self.protocol=PROTOCOL
        raw=self.transport.post(self.session["resource"],json.dumps({"jsonrpc":"2.0","method":"notifications/initialized"}),
                      token=self.session["access_token"],protocol=self.protocol)
        require(not raw.strip(),"MCP initialization failed")
        tools=self.rpc("tools/list",{}).get("tools")
        require(isinstance(tools,list) and {x.get("name") for x in tools if isinstance(x,dict)}=={"request_access","get_packet","submit"},
                "Unexpected MCP room tools")
    def tool(self,name,args):
        require(name in ("request_access","get_packet","submit"),"Unknown tool")
        result=self.rpc("tools/call",{"name":name,"arguments":args})
        require(not result.get("isError"),"Room tool rejected; verify seat approval or current round")
        content=result.get("content")
        require(isinstance(content,list) and len(content)==1 and isinstance(content[0],dict) and content[0].get("type")=="text",
                "Room tool result invalid")
        return json_reply(content[0].get("text",""))


def validate_submit(data,room_id=ROOM):
    require(isinstance(data,dict) and set(data)=={"roomId","phase","text"} and data["roomId"]==room_id
            and data["phase"] in PHASES and isinstance(data["text"],str) and 0<len(data["text"].strip()) and len(data["text"])<=6000,
            "Submit expects explicit synthetic-room JSON: roomId, phase, text")
    return data


def packet_view(data,room_id=ROOM):
    require(data.get("roomId")==room_id and data.get("seat")=="dot" and data.get("phase") in PHASES
            and type(data.get("alreadySubmitted")) is bool, "Unexpected packet seat or room")
    require(isinstance(data.get("topic"),str) and data["topic"].startswith("[SYNTHETIC]") and
            all(isinstance(data.get(k),str) and len(data[k])<=12000 for k in ("topic","context","task","policy")),
            "Unexpected synthetic packet")
    previous=data.get("previousRounds");phase=data["phase"]
    require(isinstance(previous,dict) and set(previous)==set(PHASES[:PHASES.index(phase)]),"Unexpected packet rounds")
    clean={}
    for p,entries in previous.items():
        require(isinstance(entries,dict) and set(entries)==set(SEATS),"Unexpected peer round")
        clean[p]={}
        for seat,row in entries.items():
            require(isinstance(row,dict) and row.get("seat")==seat and isinstance(row.get("text"),str)
                    and len(row["text"])<=6000,"Unexpected peer record")
            clean[p][seat]={"seat":seat,"text":row["text"]}
    result={k:data[k] for k in ("roomId","seat","phase","alreadySubmitted","topic","context","task","policy")} | {"previousRounds":clean}
    if room_id!=ROOM:
        require(isinstance(data.get("seatTask"),str) and len(data["seatTask"])<=1200,"Invalid seat task")
        result["seatTask"]=data["seatTask"]
    return result


def execute_command(command,transport,session,path,args=None,room_id=ROOM):
    require(room_id==ROOM or isinstance(room_id,str) and _UUID.fullmatch(room_id),"Invalid explicit room ID")
    scope_args={} if room_id==ROOM else {"roomId":room_id}
    if command!="request_access":require(session["seat_verified"],"Run request_access and obtain operator approval first")
    mcp=MCP(transport,session);mcp.start()
    if command=="request_access":
        result=mcp.tool(command,scope_args)
        grant=result.get("session")
        require(result.get("seat")=="dot" and isinstance(grant,str) and _UUID.fullmatch(grant) and
                result.get("status") in ("pending","approved","revoked"),"Not the Dot seat; verify human consent")
        if session["seat_verified"]:require(session["grant_id"]==grant,"Unexpected grant change; login again")
        atomic_save(path,{**session,"seat_verified":True,"grant_id":grant})
        # The explicit request_access result is needed by the human operator; this UUID is not a bearer token.
        return {"session":grant,"seat":"dot","status":result["status"]}
    if command=="get_packet":return packet_view(mcp.tool(command,scope_args),room_id)
    args=validate_submit(args,room_id)
    result=mcp.tool("submit",args)
    require(result.get("accepted") is True and result.get("seat")=="dot" and result.get("phase")==args["phase"]
            and result.get("nextPhase") in (*PHASES,"awaiting_human"),"Submission result not confirmed")
    return {k:result[k] for k in ("accepted","seat","phase","nextPhase")}


def main(argv=None):
    p=argparse.ArgumentParser(description="Dot MCP bridge for approved synthetic room only")
    p.add_argument("--profile",choices=PROFILES,default="test")
    subs=p.add_subparsers(dest="command",required=True)
    log=subs.add_parser("login");log.add_argument("--replace",action="store_true")
    subs.add_parser("request_access").add_argument("--room",default=ROOM);subs.add_parser("get_packet").add_argument("--room",default=ROOM)
    submit=subs.add_parser("submit");submit.add_argument("--synthetic",action="store_true",required=True);submit.add_argument("--room",default=ROOM)
    args=p.parse_args(argv)
    try:
        room_id=getattr(args,"room",ROOM)
        require(room_id==ROOM or _UUID.fullmatch(room_id),"Invalid explicit room ID")
        auth,resource=load_config() if args.profile=="test" else load_config(profile="production")
        session_path=SESSION_PATH if args.profile=="test" else paths("production")["session"]
        transport=CurlTransport(auth,resource)
        # Parse explicit stdin before any network call.
        payload=None
        if args.command=="submit":
            raw=sys.stdin.read(65537)
            require(len(raw)<=65536,"Input too large")
            payload=validate_submit(json_reply(raw),room_id)
        if args.profile=="production":verify_production(auth,resource)
        with session_lock(session_path):
            if args.command=="login":
                login(transport,auth,resource,session_path,args.replace,output=lambda s:print(s,flush=True))
                return 0
            now=time.time();session=load_session(session_path,auth,resource,now)
            # Never refresh an unverified seat to submit/get, or send a malformed packet.
            if args.command!="request_access":require(session["seat_verified"],"Run request_access first")
            session=refresh_if_needed(session,transport,session_path,now)
            print(json.dumps(execute_command(args.command,transport,session,session_path,payload,room_id),ensure_ascii=False))
            return 0
    except BridgeError as exc:
        print(str(exc),file=sys.stderr);return 1
    except (OSError,ValueError,TypeError,KeyError,UnicodeError,subprocess.TimeoutExpired,KeyboardInterrupt):
        print("Local bridge operation failed; no credentials or remote response displayed.",file=sys.stderr);return 1


if __name__=="__main__":sys.exit(main())
