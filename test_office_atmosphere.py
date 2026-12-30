"""Window atmosphere must remain a self-contained, decorative SVG."""
import unittest
from xml.etree import ElementTree as ET
from office_scene import render_office

class AtmosphereSVGTests(unittest.TestCase):
    def test_atmosphere_layers_are_clipped_and_clock_is_projected(self):
        root=ET.fromstring(render_office())
        by_id={e.get("id"):e for e in root.iter() if e.get("id")}
        for name in ("sky-top","sky-middle","sky-bottom","stars","sun","sun-core","moon","clouds","clear-clouds","clear-cloud-near","clear-cloud-far","rain","snow","clock","clock-title","clock-hour","clock-minute","clock-second","window-clip"):
            self.assertIn("office-"+name,by_id)
        self.assertIn("matrix(.82,-.42,0,1",by_id["office-clock"].get("transform"))
        clips=[e for e in root.iter() if e.get("clip-path")=="url(#office-window-clip)"]
        self.assertEqual(len(clips),2)
        self.assertIn(by_id["office-sun"],list(clips[0].iter()))
        self.assertIn(by_id["office-clear-clouds"],list(clips[0].iter()))
        self.assertIn(by_id["office-snow"],list(clips[1].iter()))
        self.assertIn(by_id["office-rain"],list(clips[1].iter()))
        self.assertEqual(len([e for e in root.iter() if e.get("class")=="office-city-building"]),26)
        self.assertEqual(len([e for e in root.iter() if e.get("class")=="office-snow-cap"]),26)
        self.assertEqual(len([e for e in root.iter() if e.get("class")=="office-daylight"]),12)
        self.assertEqual(by_id["office-snow"].get("opacity"),"0")
        self.assertIn("prefers-reduced-motion:no-preference",render_office())
