import struct
import zlib
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from xml.etree import ElementTree
from app import Store, server, read_avatar
from office_scene import render_office, avatar_badge, AGENTS, AGENT_ROUTES, LOUNGE_ROUTES

# Generate a neutral one-pixel test asset, not an embedded icon/reference.
def chunk(name,data):
    return struct.pack(">I",len(data))+name+data+struct.pack(">I",zlib.crc32(name+data)&0xffffffff)
PNG=(b"\x89PNG\r\n\x1a\n"+chunk(b"IHDR",struct.pack(">IIBBBBB",1,1,8,2,0,0,0))+
     chunk(b"IDAT",zlib.compress(b"\0\x80\x80\x80"))+chunk(b"IEND",b""))

class OfficeTests(unittest.TestCase):
    def test_original_scene_avatar_triggers_and_fallback(self):
        art=render_office()
        self.assertEqual(art,render_office())
        root=ElementTree.fromstring(art)
        ids=[e.attrib["id"] for e in root.iter() if "id" in e.attrib]
        self.assertEqual(len(ids),len(set(ids)))
        for agent,key,*_ in AGENTS:
            self.assertIn("avatar-"+agent,ids)
            node=next(e for e in root.iter() if e.get("id")=="avatar-"+agent)
            self.assertEqual(node.get("data-location"),"desk")
            self.assertEqual(node.get("data-motion"),"idle")
            self.assertEqual(node.get("data-state"),"waiting")
            trigger=next(e for e in node.iter() if e.get("class")=="avatar-trigger")
            self.assertEqual(trigger.get("role"),"button")
            self.assertEqual(trigger.get("tabindex"),"0")
            self.assertEqual(trigger.get("aria-describedby"),"state-"+agent)
            self.assertEqual(trigger.get("aria-expanded"),"false")
            self.assertNotIn("avatar-label",{e.get("class") for e in node.iter()})
            self.assertEqual(node.get("data-route"),";".join(f"{x},{y}" for x,y in AGENT_ROUTES[agent]))
            self.assertEqual(node.get("data-lounge-route"),";".join(f"{x},{y}" for x,y in LOUNGE_ROUTES[agent]))
            self.assertEqual(LOUNGE_ROUTES[agent][0],AGENT_ROUTES[agent][1])
            classes={e.get("class") for e in node.iter()}
            self.assertIn("avatar-portrait",classes)
            self.assertIn("avatar-eye-open" if key=="dot" else "avatar-eye-blink",classes)
            self.assertTrue(classes.isdisjoint({"leg-left","leg-right","arm-left","arm-right","avatar-walk-legs","avatar-seat-legs"}))
            if key=="dot": self.assertIn("/avatars/"+key+".png",art)
            else: self.assertNotIn("/avatars/"+key+".png",art)
            badge=avatar_badge(key)
            if key=="dot":
                self.assertIn("path",badge)
                self.assertIn("/avatars/"+key+".png",badge)
            elif key=="grok":
                self.assertNotIn("/avatars/grok.png",badge)
                self.assertIn('data-shape="round"',badge)
                self.assertIn('class="grok-round-body"',badge)
                self.assertIn('fill="#08090b"',badge)
                self.assertEqual(badge.count('fill="#fff"'),2)
                self.assertNotIn("star",badge)
            ElementTree.fromstring(badge)
            if key=="duet":
                self.assertIn(f'data-frameless="{key}"',badge)
                self.assertIn('duet-round-body',badge)
                self.assertIn('duet-open-loop',badge)
                self.assertNotIn('<image',badge)
                self.assertNotIn('<filter',badge)
                self.assertNotIn('fill="#fff"',badge)
                self.assertNotIn('stroke="#fff"',badge)
                self.assertIn(f'data-frameless="{key}"',art)
                self.assertNotIn('fill="#f7f1e8"',badge)
                self.assertNotIn('fill="#11141a"',badge)
                self.assertEqual(avatar_badge(key,"seat"),avatar_badge(key,"connection"))
        self.assertIn("svg-stage",ids);self.assertNotIn("scene-source",ids);self.assertIn("agent-characters",ids)
        self.assertEqual(len({r[0] for r in AGENT_ROUTES.values()}),3);self.assertEqual(len({r[-1] for r in AGENT_ROUTES.values()}),3)
        self.assertEqual(len({r[-1] for r in LOUNGE_ROUTES.values()}),3)
        for x,y in (r[-1] for r in LOUNGE_ROUTES.values()):
            self.assertTrue(8.24<x<12.16 and 6.45<y<7.63 or 8.24<x<9.39 and 7.63<y<10.06)
        self.assertGreater(art.count("<polygon"),1000)
        self.assertNotIn("data:",art)
    def test_avatar_allowlist_and_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/"dot.png").write_bytes(PNG)
            self.assertEqual(read_avatar("/avatars/dot.png",root),PNG)
            self.assertIsNone(read_avatar("/avatars/../dot.png",root))
            self.assertIsNone(read_avatar("/avatars/grok.png",root))
            (root/"duet.png").symlink_to(root/"dot.png")
            self.assertIsNone(read_avatar("/avatars/duet.png",root))
            (root/"grok.png").write_bytes(b"not png")
            self.assertIsNone(read_avatar("/avatars/grok.png",root))
    def test_http_avatar_and_office_entry(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);assets=root/"avatars";assets.mkdir();(assets/"dot.png").write_bytes(PNG)
            app=server(Store(root/"synthetic.json"),0,avatar_directory=assets)
            thread=threading.Thread(target=app.serve_forever,daemon=True);thread.start()
            base=f"http://127.0.0.1:{app.server_port}"
            try:
                with urllib.request.urlopen(base+"/") as r:
                    html=r.read().decode()
                    self.assertNotIn("ISOMETRIC OFFICE",html);self.assertNotIn("ROUND TABLE / WORKSPACE 01",html);self.assertNotIn("VIRTUAL CONFERENCE ·",html);self.assertNotIn("PHASE ANIMATION · NOT PRESENCE",html);self.assertIn("Cloudflare 測試",html)
                    self.assertNotIn("__OFFICE_SCENE__",html);self.assertNotIn("__OFFICE_MOTION__",html)
                    self.assertIn("officeMotion.setPhase(valid?(d.open?d.phase:\"idle\"):null)",html)
                    self.assertIn("officeMotion.setPhase(room?.phase||\"idle\")",html)
                    self.assertIn("img-src 'self'",r.headers["Content-Security-Policy"])
                with urllib.request.urlopen(base+"/avatars/dot.png") as r:
                    self.assertEqual(r.read(),PNG)
                    self.assertEqual(r.headers["Content-Type"],"image/png")
                    self.assertEqual(r.headers["Cross-Origin-Resource-Policy"],"same-origin")
                for path,headers in (("/avatars/dot.png",{"Host":"outside.example"}),
                    ("/avatars/dot.png",{"Origin":"https://outside.example"}),
                    ("/avatars/dot.png",{"Sec-Fetch-Site":"same-site"}),
                    ("/avatars/dot.png?other=1",{}),("/data/design-avatars/dot.png",{}),
                    ("/avatars/grok.png",{})):
                    with self.assertRaises(urllib.error.HTTPError) as e:
                        urllib.request.urlopen(urllib.request.Request(base+path,headers=headers))
                    self.assertIn(e.exception.code,(403,404))
                self.assertFalse((root/"synthetic.json").exists())
            finally:app.shutdown();app.server_close();thread.join()

if __name__=="__main__":unittest.main()
