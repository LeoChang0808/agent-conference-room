import json
import re
import subprocess
import tempfile
import threading
import unittest
import urllib.request
import urllib.error
from pathlib import Path
from app import Store,server
from cloud_status import sanitize_details,read_details

AT="2026-12-30T02:53:00.000Z"
SEATS=("dot","claude","grok")
NOW=1798599180000
def export_fixture():
    rounds={p:{} for p in ("proposal","review","revision")}
    for seat in SEATS:
        rounds["proposal"][seat]={"seat":seat,"text":"Synthetic proposal for "+seat,
          "at":AT,"grantId":"PRIVATE_GRANT","userId":"PRIVATE_USER","token":"PRIVATE_TOKEN"}
    for seat in ("claude","grok"):
        rounds["review"][seat]={"seat":seat,"text":"Untrusted <script>alert(1)</script> visit https://example.org/",
          "at":AT,"token":"PRIVATE_TOKEN"}
    return {"id":"synthetic-v1","phase":"review","open":True,
            "topic":"[SYNTHETIC] Test","context":"Safe synthetic context",
            "rounds":rounds,"grants":{"PRIVATE_GRANT":{"seat":"dot","status":"approved","approvedAt":NOW,
              "userId":"PRIVATE_USER","accessToken":"PRIVATE_TOKEN"}},
            "audit":[{"text":"PRIVATE_AUDIT","grantId":"PRIVATE_GRANT"}],"operator_secret":"PRIVATE_SECRET"}

class CloudDetailsTests(unittest.TestCase):
    def test_sanitize_one_snapshot_and_structural_privacy(self):
        fixture=export_fixture()
        result=sanitize_details(fixture,NOW)
        self.assertEqual(result["counts"],{"proposal":3,"review":2,"revision":0})
        self.assertEqual(result["total"],5)
        self.assertEqual(set(result["rounds"]["review"]),{"claude","grok"})
        self.assertEqual(result["phase"],"review")
        self.assertNotIn("PRIVATE",json.dumps(result))
        self.assertEqual(result["rounds"]["proposal"]["dot"],{"text":"Synthetic proposal for dot","at":"2026-12-30T02:53:00+00:00"})
        self.assertIn("<script>",result["rounds"]["review"]["claude"]["text"]) # preserved as untrusted text
        self.assertEqual(result["rounds"]["revision"],{})
    def test_embedded_credentials_and_known_identifiers_removed(self):
        fixture=export_fixture()
        fixture["rounds"]["proposal"]["dot"]["text"]="PRIVATE_GRANT PRIVATE_USER PRIVATE_TOKEN "+ "Bearer "+ "z"*40+" api_key: "+"q"*32+" "+ "a"*64
        r=sanitize_details(fixture,NOW,sensitive_values=("a"*64,))
        body=r["rounds"]["proposal"]["dot"]["text"]
        for value in ("PRIVATE_GRANT","PRIVATE_USER","PRIVATE_TOKEN","z"*40,"q"*32,"a"*64):
            self.assertNotIn(value,body)
        self.assertIn("redacted",body)
    def test_malformed_or_wrong_room_is_not_empty(self):
        cases=[]
        for change in (
          lambda x:x.update(id="production"), lambda x:x.update(topic="real company"),
          lambda x:x.update(counts={"proposal":3,"review":1,"revision":0}),
          lambda x:x["rounds"]["proposal"].pop("dot"),
          lambda x:x["rounds"]["review"]["grok"].update(at="bad"),
          lambda x:x["rounds"]["review"]["grok"].update(seat="claude"),
          lambda x:x["rounds"]["review"]["grok"].update(text=""),
          lambda x:x["rounds"]["review"].update({"attacker":{"text":"x","at":AT}}),
          lambda x:x["rounds"]["revision"].update({"dot":{"seat":"dot","text":"x","at":AT}})):
            f=export_fixture();change(f);cases.append(f)
        for case in cases:
            with self.assertRaises(ValueError):sanitize_details(case,NOW)
        empty=export_fixture();empty["phase"]="proposal";empty["rounds"]={p:{} for p in ("proposal","review","revision")}
        self.assertEqual(sanitize_details(empty,NOW)["total"],0)
    def test_read_export_fixed_config_error_not_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/"secret";path.write_text("a"*64);path.chmod(0o600)
            cfg=Path(tmp)/"config";cfg.write_text('{"enabled":true,"mcp_url":"https://room.example.workers.dev/mcp"}');cfg.chmod(0o600)
            def mock(args,**kwargs):
                self.assertIn('data = "{\\"action\\":\\"export\\"}"',kwargs["input"])
                self.assertIn("https://room.example.workers.dev/operator",kwargs["input"])
                self.assertNotIn("a"*64," ".join(args));self.assertNotIn("a"*64,str(kwargs["env"]))
                self.assertNotIn("--location",args)
                return subprocess.CompletedProcess(args,0,json.dumps(export_fixture())+"\n200","PRIVATE_STDERR")
            r=read_details(path,runner=mock,config_path=cfg);self.assertEqual(r["total"],5)
            self.assertNotIn("PRIVATE",json.dumps(r))
            bad=lambda args,**kwargs:subprocess.CompletedProcess(args,0,'{"unexpected":true}',"PRIVATE")
            self.assertEqual(read_details(path,runner=bad,config_path=cfg),{"source":"cloudflare","available":False,"reason":"unavailable"})
            redirect=lambda args,**kwargs:subprocess.CompletedProcess(args,0,json.dumps(export_fixture())+"\n302","")
            self.assertEqual(read_details(path,runner=redirect,config_path=cfg)["reason"],"unavailable")
            cfg.unlink()
            self.assertEqual(read_details(path,runner=lambda *args,**kwargs:self.fail("No network"),config_path=cfg)["reason"],"not_configured")
    def test_protected_http_and_ui_switch(self):
        with tempfile.TemporaryDirectory() as tmp:
            calls=[]
            def read():
                calls.append(True);return sanitize_details(export_fixture(),NOW)
            store=Store(Path(tmp)/"synthetic.json");srv=server(store,0,cloud_details_reader=read)
            th=threading.Thread(target=srv.serve_forever,daemon=True);th.start()
            root=f"http://127.0.0.1:{srv.server_port}"
            try:
                page=urllib.request.urlopen(root+"/").read().decode();token=re.search(r'const token="([^"]+)"',page).group(1)
                self.assertIn('id="cloud-details"',page);self.assertIn('id="local-editor"',page)
                self.assertIn('$(id).hidden=cloud;$(id).inert=cloud',page)
                self.assertIn('el("pre",entry.text,"cloud-body")',page) # el uses textContent
                self.assertIn('req("/cloud-details")',page)
                for headers in ({},{"X-Room-Token":token,"Host":"outside.example"},{"X-Room-Token":token,"Origin":"https://outside.example"},{"X-Room-Token":token,"Sec-Fetch-Site":"same-site"}):
                    with self.assertRaises(urllib.error.HTTPError) as e:urllib.request.urlopen(urllib.request.Request(root+"/cloud-details",headers=headers))
                    self.assertEqual(e.exception.code,403)
                self.assertEqual(calls,[])
                r=urllib.request.urlopen(urllib.request.Request(root+"/cloud-details",headers={"X-Room-Token":token}))
                self.assertEqual(r.headers["Cache-Control"],"no-store")
                result=json.load(r)
                self.assertEqual(result["total"],5);self.assertNotIn("PRIVATE",json.dumps(result))
                self.assertEqual(calls,[True]);self.assertFalse(store.path.exists())
            finally:srv.shutdown();srv.server_close();th.join()

if __name__=="__main__":unittest.main()
