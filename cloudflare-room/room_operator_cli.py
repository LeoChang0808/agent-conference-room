#!/usr/bin/env python3
"""Explicit operator-only synthetic test actions. Never configure this in an agent."""
import argparse,os,json,urllib.request,urllib.parse,urllib.error,sys
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kw):return None
p=argparse.ArgumentParser()
p.add_argument("base")
p.add_argument("action",choices=("open","status","approve","revoke","export","close"))
p.add_argument("grantId",nargs="?")
a=p.parse_args()
u=urllib.parse.urlsplit(a.base)
if u.scheme!="https" or not u.netloc or u.username or u.password or u.path not in ("","/") or u.query or u.fragment:sys.exit("Use exact HTTPS resource origin")
key=os.environ.get("TRI_OPERATOR_SECRET","")
if len(key)<32:sys.exit("TRI_OPERATOR_SECRET must be set via approved local secret manager")
if a.action in ("approve","revoke") and not a.grantId:sys.exit("Session ID required")
data={"action":a.action}
if a.grantId:data["grantId"]=a.grantId
if a.action in ("open","approve","revoke","close"):
    if input(f"Confirm {a.action} on {u.netloc} [type yes]: ")!="yes":sys.exit("Cancelled")
req=urllib.request.Request(urllib.parse.urlunsplit((u.scheme,u.netloc,"/operator","","")),data=json.dumps(data).encode(),headers={"Authorization":"Bearer "+key,"Content-Type":"application/json"})
try:
    with urllib.request.build_opener(NoRedirect()).open(req,timeout=30) as res:print(json.dumps(json.load(res),ensure_ascii=False,indent=2))
except (urllib.error.URLError,ValueError):sys.exit("Operator request failed; verify configured endpoint and actual response before retry")
