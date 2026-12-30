import re, unittest
from html import unescape
from html.parser import HTMLParser
from pathlib import Path
from i18n import CATALOG

BASE=Path(__file__).parent
HTML=(BASE/'index.html').read_text(encoding='utf-8')
NEW={
    'nav.title':('AI 辦公室','AI Office'),
    'room.kicker':('AI 辦公室','AI OFFICE'),
    'room.title':('會議室','Meeting room'),
    'tasks.title':('任務區','Task area'),
    'tasks.notEnabled':('尚未啟用','Not enabled yet'),
}

class Sections(HTMLParser):
    """Collect the tags inside each identified top-level section."""
    def __init__(self):
        super().__init__();self.current=None;self.order=[];self.tags={};self.attrs={}
    def handle_starttag(self,tag,attrs):
        attrs=dict(attrs)
        if tag=='section':
            self.current=attrs.get('id');self.order.append(self.current);self.tags[self.current]=[];self.attrs[self.current]=attrs
        elif self.current:self.tags[self.current].append((tag,attrs))
    def handle_endtag(self,tag):
        if tag=='section':self.current=None

class AIOfficeTests(unittest.TestCase):
    def test_brand_and_meeting_room_in_both_languages(self):
        for key,(zh,en) in NEW.items():
            self.assertEqual(CATALOG['zh-TW'][key],zh);self.assertEqual(CATALOG['en'][key],en)
        for locale in CATALOG:
            left=[key for key,value in CATALOG[locale].items() if re.search('tri-agent',value,re.I)]
            # The deployed MCP connector is unchanged, so its instructions keep its real name.
            self.assertEqual(left,['cloud.accessInstructions'])
        self.assertIsNone(re.search(r'tri-agent room',HTML,re.I))

    def test_first_paint_matches_the_default_catalog(self):
        keys=[k for k in CATALOG['zh-TW'] if k.startswith(('nav.','tasks.'))]+['room.kicker','room.title']
        for key in keys:
            if key=='nav.language':continue
            found=re.search(r'data-i18n="'+re.escape(key)+r'">([^<]*)<',HTML)
            self.assertIsNotNone(found,key);self.assertEqual(unescape(found.group(1)),CATALOG['zh-TW'][key])
        self.assertIn('aria-label="'+CATALOG['zh-TW']['room.aria']+'" data-i18n-aria-label="room.aria"',HTML)

    def test_task_area_is_a_labelled_inert_placeholder(self):
        page=Sections();page.feed(HTML)
        self.assertEqual(page.order[:3],['meeting-visual','task-area','connect-center'])
        self.assertEqual(page.attrs['task-area']['data-enabled'],'false')
        tags=page.tags['task-area'];text={attrs.get('data-i18n') for _,attrs in tags}
        self.assertLessEqual({'tasks.title','tasks.notEnabled','tasks.placeholder'},text)
        self.assertFalse({tag for tag,_ in tags}&{'a','button','input','select','textarea','form'})
        self.assertFalse([name for _,attrs in tags for name in attrs if name.startswith('on')])
        scripts=HTML.split('<script>',1)[1]+''.join((BASE/f).read_text(encoding='utf-8') for f in ('cloud_rooms.js','summary_panel.js','office_motion.js'))
        self.assertNotIn('task-area',scripts)

    def test_saved_preferences_keep_their_keys(self):
        self.assertIn("'tri-agent-room.locale'",(BASE/'i18n.js').read_text(encoding='utf-8'))
        self.assertIn('"tri-agent-room.office-lite"',HTML)

if __name__=='__main__':unittest.main()
