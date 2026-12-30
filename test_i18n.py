import re, unittest
from pathlib import Path
from i18n import CATALOG, tr, locale_of
from test_summary import cloud_fixture
from summary import snapshot,report,markdown

class I18nTests(unittest.TestCase):
 def test_catalog_parity_and_ui_hooks(self):
    self.assertEqual(set(CATALOG),{'zh-TW','en'});self.assertEqual(set(CATALOG['zh-TW']),set(CATALOG['en']))
    self.assertGreater(len(CATALOG['en']),280)
    for key,zh in CATALOG['zh-TW'].items():
        en=CATALOG['en'][key];self.assertTrue(zh and en)
        self.assertEqual(set(re.findall(r'\{([a-zA-Z]\w*)\}',zh)),set(re.findall(r'\{([a-zA-Z]\w*)\}',en)),key)
    base=Path(__file__).parent
    for f in ('index.html','cloud_rooms.js','summary_panel.js'):
        s=(base/f).read_text();keys=re.findall(r'\bt\([\x27\x22]([\w.]+)[\x27\x22]',s)+re.findall(r'data-i18n(?:-[\w-]+)?="([\w.]+)"',s)
        self.assertFalse(set(keys)-set(CATALOG['en']),f)
    self.assertEqual(locale_of('unsupported'),'zh-TW')
    self.assertEqual(tr('en','room.roundCount',count=3),'3 / 3 replies')
 def test_markdown_labels_localize_without_content_translation(self):
    r=report(snapshot(cloud_fixture(True),'cloud'),{'synthesis':{'text':'原文：不翻譯 this exact content','at':'2026-12-30T04:00:00Z'},'notes':[]})
    r['storage']='cloud';r['revision']=2
    en=markdown(r,'en');zh=markdown(r,'zh-TW')
    self.assertIn('Final revised positions',en);self.assertIn('三方最終修訂立場',zh)
    for value in (r['synthesis']['text'],r['revisions'][0]['text']):self.assertIn(value,en);self.assertIn(value,zh)
if __name__=='__main__':unittest.main()
