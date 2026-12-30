import json
import os
import re
import subprocess
import tempfile
import threading
import unittest
import urllib.request
import urllib.error
from pathlib import Path
from app import Store, server
from cloud_status import sanitize, read_status, TTL_MS

TEST_ORIGIN = 'https://room.example.workers.dev'

NOW = 1767000000000
def fixture():
    return {"id":"synthetic-v1","open":True,"phase":"proposal",
            "counts":{"proposal":2,"review":0,"revision":0},
            "grants":{"PRIVATE_GRANT_DOT":{"seat":"dot","status":"approved","approvedAt":NOW,"userId":"PRIVATE_USER"},
                      "PRIVATE_GRANT_CLAUDE":{"seat":"claude","status":"pending","approvedAt":NOW,"userId":"PRIVATE_USER"}},
            "rounds":{"proposal":{"dot":{"text":"PRIVATE_PEER_TEXT"}}},"audit":["PRIVATE_AUDIT"]}

class CloudStatusTests(unittest.TestCase):
    def test_allowlist_only(self):
        result=sanitize(fixture(),NOW)
        self.assertEqual(result["total"],2)
        self.assertEqual(result["seats"],{"dot":"approved","claude":"pending","grok":"not_requested"})
        self.assertNotIn("PRIVATE",json.dumps(result))
        self.assertEqual(set(result),{"source","available","room","open","phase","counts","total","seats","checked_at"})
    def test_expired_closed_and_invalid(self):
        payload=fixture()
        self.assertEqual(sanitize(payload,NOW+TTL_MS)["seats"]["dot"],"expired")
        payload["open"]=False
        self.assertEqual(set(sanitize(payload,NOW)["seats"].values()),{"closed"})
        payload["counts"]["proposal"]=True
        with self.assertRaises(ValueError): sanitize(payload,NOW)
        payload=fixture();payload["id"]="company"
        with self.assertRaises(ValueError): sanitize(payload,NOW)
    @staticmethod
    def config(tmp, url=TEST_ORIGIN+"/mcp", enabled=True):
        cfg=Path(tmp)/"local-config";cfg.write_text(json.dumps({"enabled":enabled,"mcp_url":url}));cfg.chmod(0o600)
        return cfg
    def test_transport_fixed_action_secret_only_stdin(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg=self.config(tmp)
            path=Path(tmp)/"secret";secret="a"*64
            path.write_text(secret);path.chmod(0o600)
            def fake(args,**kwargs):
                self.assertNotIn(secret," ".join(args))
                self.assertNotIn(secret, str(kwargs["env"]))
                self.assertIn(TEST_ORIGIN+"/operator",kwargs["input"])
                self.assertIn('data = "{\\"action\\":\\"status\\"}"',kwargs["input"])
                self.assertIn("--max-redirs",args);self.assertNotIn("--location",args)
                return subprocess.CompletedProcess(args,0,json.dumps(fixture())+"\n200","")
            result=read_status(path,runner=fake,config_path=cfg)
            self.assertTrue(result["available"])
            self.assertNotIn("PRIVATE",json.dumps(result))
            path.chmod(0o644)
            self.assertEqual(read_status(path,runner=lambda *x,**k:self.fail("must not call curl"),config_path=cfg)["reason"],"not_configured")
            path.chmod(0o600)
            link=Path(tmp)/"symlink";link.symlink_to(path)
            self.assertEqual(read_status(link,runner=lambda *x,**k:self.fail("must not call link"),config_path=cfg)["reason"],"not_configured")
    def test_failure_not_raw(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg=self.config(tmp)
            path=Path(tmp)/"secret";path.write_text("a"*64);path.chmod(0o600)
            fake=lambda args,**k:subprocess.CompletedProcess(args,1,"PRIVATE_OUTPUT","PRIVATE_ERROR")
            result=read_status(path,runner=fake,config_path=cfg)
            self.assertEqual(result,{"source":"cloudflare","available":False,"reason":"unavailable"})
    def test_missing_unsafe_or_untrusted_config_never_calls_network(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/"secret";path.write_text("a"*64);path.chmod(0o600)
            denied=lambda args,**kwargs:self.fail("must not call network")
            def rejected(cfg):
                self.assertEqual(read_status(path,runner=denied,config_path=cfg)["reason"],"not_configured")
            rejected(Path(tmp)/"missing")
            for url in ("http://room.example.workers.dev/mcp",
                        "https://room.example.workers.dev/mcp?redirect=bad",
                        "https://room.example.workers.dev/mcp#fragment",
                        "https://room.example.workers.dev:443/mcp",
                        "https://room.example.workers.dev/mcp/",
                        "https://room.example.workers.dev@elsewhere.workers.dev/mcp",
                        "https://example.org/mcp",
                        "https://room.example.workers.dev/mcp\nheader=evil"):
                rejected(self.config(tmp,url))
            rejected(self.config(tmp,enabled=False))
            cfg=self.config(tmp);cfg.chmod(0o644);rejected(cfg)
            cfg.chmod(0o600);link=Path(tmp)/"config-link";link.symlink_to(cfg);rejected(link)
    def test_local_http_route(self):
        with tempfile.TemporaryDirectory() as tmp:
            called=[]
            def read():
                called.append(True)
                return sanitize(fixture(),NOW)
            store=Store(Path(tmp)/"local.json")
            srv=server(store,0,cloud_status_reader=read)
            thread=threading.Thread(target=srv.serve_forever,daemon=True);thread.start()
            root="http://127.0.0.1:"+str(srv.server_port)
            try:
                page=urllib.request.urlopen(root+"/").read().decode()
                token=re.search(r'const token="([^"]+)"',page).group(1)
                self.assertIn("Cloudflare 測試",page)
                for headers in ({},{'X-Room-Token':token,'Origin':'https://untrusted.example'},{'X-Room-Token':token,'Host':'untrusted.example'}):
                    with self.assertRaises(urllib.error.HTTPError) as ctx: urllib.request.urlopen(urllib.request.Request(root+"/cloud-status",headers=headers))
                    self.assertEqual(ctx.exception.code,403)
                self.assertEqual(called,[])
                req=urllib.request.Request(root+"/cloud-status",headers={"X-Room-Token":token})
                result=json.load(urllib.request.urlopen(req))
                self.assertEqual(result["total"],2)
                self.assertNotIn("PRIVATE",json.dumps(result))
                self.assertEqual(called,[True])
                self.assertFalse(store.path.exists())
            finally:
                srv.shutdown();srv.server_close();thread.join()

if __name__=="__main__":unittest.main()
