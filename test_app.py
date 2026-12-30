import json, tempfile, threading, unittest, urllib.request, urllib.error, re
from pathlib import Path
import app

class Tests(unittest.TestCase):
    def setUp(self):
        self.r=app.new_room("Test","Synthetic example")
    def fill(self,p):
        for a in app.AGENTS: app.submit(self.r,a,p,f"{a} {p}")
    def test_blind_proposal(self):
        app.submit(self.r,"GPT","proposal","UNIQUE GPT")
        self.assertNotIn("UNIQUE GPT",app.packet(self.r,"Claude","proposal"))
    def test_all_rounds(self):
        self.fill("proposal")
        self.assertIn("Grok proposal",app.packet(self.r,"Claude","review"))
        self.fill("review")
        self.assertIn("GPT review",app.packet(self.r,"Grok","revision"))
        self.fill("revision")
        self.assertEqual(self.r["phase"],"decision")
        app.decision(self.r,"Decline","Risk remains","rejected")
        self.assertEqual(self.r["phase"],"closed"); self.assertIn("Risk remains",app.markdown(self.r))
    def test_guards(self):
        with self.assertRaises(ValueError): app.submit(self.r,"GPT","review","wrong phase")
        app.submit(self.r,"GPT","proposal","first")
        with self.assertRaises(ValueError): app.submit(self.r,"GPT","proposal","overwrite")
        with self.assertRaises(ValueError): app.decision(self.r,"premature","none","approved")
    def test_persistence(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/"state.json";s=app.Store(p);s.rooms[self.r["id"]]=self.r;s.save()
            self.assertEqual(app.Store(p).get(self.r["id"]),self.r)
    def test_missing_key(self):
        with self.assertRaises(ValueError): app.call_api("Grok","test",environ={})
    def test_mock_api_all(self):
        class Fake:
            def __init__(self,d): self.d=d
            def __enter__(self): return self
            def __exit__(self,*a):pass
            def read(self,n):return json.dumps(self.d).encode()
        for agent,(k,m,url) in app.PROVIDERS.items():
            def opener(req,timeout):
                self.assertEqual(req.full_url,url); body=json.loads(req.data); self.assertEqual(body["model"],"test-model")
                if agent=="Claude":return Fake({"content":[{"type":"text","text":"Mock answer"}],"stop_reason":"end_turn"})
                self.assertFalse(body["store"]);return Fake({"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"Mock answer"}]}]})
            self.assertEqual(app.call_api(agent,"Synthetic test",environ={k:"fake-key",m:"test-model"},opener=opener),("Mock answer","test-model"))
    def test_http_workflow(self):
        with tempfile.TemporaryDirectory() as d:
            srv=app.server(app.Store(Path(d)/"state.json"),0);t=threading.Thread(target=srv.serve_forever,daemon=True);t.start()
            base=f"http://127.0.0.1:{srv.server_port}"
            try:
                html=urllib.request.urlopen(base).read().decode();token=re.search(r'const token="([^"]+)"',html).group(1)
                self.assertIn('<title data-i18n="nav.title">AI 辦公室</title>',html)
                def post(path,d):
                    req=urllib.request.Request(base+path,json.dumps(d).encode(),{"X-Room-Token":token,"Content-Type":"application/json"})
                    return json.load(urllib.request.urlopen(req))
                r=post("/create",{"title":"UI entry","context":"safe"});rid=r["id"]
                with self.assertRaises(urllib.error.HTTPError):post("/api",{"id":rid,"agent":"GPT","phase":"proposal","confirm":False})
                for p in app.PHASES:
                    for a in app.AGENTS:
                        packet=post("/packet",{"id":rid,"agent":a,"phase":p})["packet"];self.assertIn("UI entry",packet)
                        r=post("/submit",{"id":rid,"agent":a,"phase":p,"text":f"{a} {p}","model":"manual mock"})
                r=post("/decision",{"id":rid,"text":"human decision","dissent":"unresolved","status":"deferred"})
                self.assertEqual(r["phase"],"closed")
                self.assertIn("human decision",post("/export",{"id":rid})["markdown"])
            finally:srv.shutdown();srv.server_close();t.join()

if __name__=="__main__":unittest.main()
