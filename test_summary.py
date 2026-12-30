import json, re, tempfile, threading, unittest, urllib.error, urllib.request
from pathlib import Path
from app import Store,server,new_room,submit,AGENTS,PHASES
from summary import Notebook,cloud_ref,markdown,report,snapshot
from test_cloud_details import export_fixture,NOW,AT,SEATS
from cloud_status import sanitize_details

def cloud_fixture(complete=False):
    f=export_fixture()
    if complete:
        f['phase']='awaiting_human'
        for phase in PHASES:
            for seat in SEATS:
                f['rounds'][phase][seat]={'seat':seat,'at':AT,'text':f'Synthetic {phase} {seat} <script>evil()</script> ~~~ https://example.org'}
    return sanitize_details(f,NOW)

def local_fixture(complete=False):
    r=new_room('Synthetic topic','local material')
    if complete:
        for p in PHASES:
            for a in AGENTS:submit(r,a,p,f'{p} {a} local evidence')
    return r

class FakeHumanOperator:
    def __init__(self):self.records={};self.available=True;self.ops={};self.calls=[]
    def enabled(self):return True
    def human(self,room):
        from cloud_operator import OperatorError
        self.calls.append(('read',room))
        if not self.available:raise OperatorError('offline')
        return self.records.setdefault(room,{'revision':0,'synthesis':None,'notes':[]})
    def human_write(self,room,kind,text,op_id,revision,confirm,synthetic):
        from cloud_operator import OperatorError
        r=self.human(room)
        if op_id in self.ops:return r
        if not confirm or not synthetic or r['revision']!=revision:raise OperatorError('conflict')
        if kind=='synthesis':r['synthesis']={'text':text,'at':AT}
        else:r['notes'].append({'id':op_id,'kind':kind,'text':text,'at':AT})
        r['revision']+=1;self.ops[op_id]=True;return r
    def human_migrate(self,room,record,revision,confirm,synthetic):
        from cloud_operator import OperatorError
        r=self.human(room)
        if r['revision']!=revision or not confirm or not synthetic or (r['synthesis'] and record['synthesis'] and r['synthesis']!=record['synthesis']):raise OperatorError('conflict')
        if record['synthesis']:r['synthesis']=record['synthesis']
        for n in record['notes']:
            if n not in r['notes']:r['notes'].append(n)
        r['revision']+=1;return r

class SummaryTests(unittest.TestCase):
    def test_pending_and_complete_evidence_export(self):
        pending=snapshot(local_fixture(),'local');self.assertFalse(pending['complete']);self.assertEqual(pending['total'],0)
        c=cloud_fixture(True);r=report(snapshot(c,'cloud'),{'synthesis':None,'notes':[]})
        self.assertTrue(r['complete']);self.assertEqual(r['total'],9);self.assertEqual(len(r['revisions']),3)
        self.assertEqual(r['revisions'][0]['text'],c['rounds']['revision']['dot']['text'])
        text=markdown(r);self.assertIn('非自動共識',text);self.assertIn('~~~~text',text);self.assertIn('<script>evil()</script>',text)
        self.assertNotIn('PRIVATE_',text);self.assertNotIn('summary_ref',text)
        self.assertIsNone(cloud_ref(cloud_fixture(False)));self.assertEqual(cloud_ref(c),cloud_ref({**c,'checked_at':'later'}))
        c2=cloud_fixture(True);c2['rounds']['revision']['grok']['at']='2026-12-30T02:55:00+00:00';self.assertNotEqual(cloud_ref(c),cloud_ref(c2))
    def test_notebook_private_atomic_persistence(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'notes.json';n=Notebook(path);self.assertEqual(n.read('local:r')['notes'],[]);self.assertFalse(path.exists())
            n.write('local:r','question','local question');n.write('cloud:r','decision','remote opinion');n.write('cloud:r','synthesis','separate synthesis')
            self.assertEqual(path.stat().st_mode&0o777,0o600);n=Notebook(path)
            self.assertEqual(n.read('local:r')['notes'][0]['text'],'local question');self.assertIsNone(n.read('local:r')['synthesis']);self.assertEqual(n.read('cloud:r')['notes'][0]['text'],'remote opinion')
            with self.assertRaises(ValueError):n.write('local:r','agent_reply','fabricated')
    def test_http_summary_scope_privacy_and_followup(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'rooms.json';store=Store(path);local=local_fixture(True);pending=local_fixture();store.rooms={local['id']:local,pending['id']:pending};store.save()
            data=[cloud_fixture(False)];calls=[]
            def reader():calls.append(1);return data[0]
            human=FakeHumanOperator();srv=server(store,0,cloud_details_reader=reader,cloud_operator=human);threading.Thread(target=srv.serve_forever,daemon=True).start();base=f'http://127.0.0.1:{srv.server_port}'
            sidecar=path.with_name('rooms.summaries.json')
            try:
                html=urllib.request.urlopen(base+'/').read().decode();token=re.search(r'const token="([^"]+)"',html).group(1)
                self.assertIn('id="final-summary"',html);self.assertIn('id="summary-print"',html);self.assertIn('window.print()',html);self.assertIn('URL.createObjectURL',html);self.assertNotIn('__SUMMARY_PANEL__',html)
                headers={'X-Room-Token':token,'Content-Type':'application/json'}
                def req(route,d=None,h=None):
                    return json.load(urllib.request.urlopen(urllib.request.Request(base+route,data=json.dumps(d).encode() if d is not None else None,headers=headers if h is None else h)))
                def reject(route,d,h=None,code=400):
                    with self.assertRaises(urllib.error.HTTPError) as ex:req(route,d,h)
                    self.assertEqual(ex.exception.code,code)
                loc={'source':'local','ref':local['id']};pend={'source':'local','ref':pending['id']}
                self.assertTrue(req('/summary/read',loc)['complete']);self.assertFalse(req('/summary/read',pend)['complete']);self.assertFalse(sidecar.exists())
                reject('/summary/write',{**loc,'kind':'question','text':'x'},{'Content-Type':'application/json'},403)
                reject('/summary/write',{**loc,'kind':'question','text':'x'},{**headers,'Origin':'https://bad.example'},403)
                reject('/summary/write',{**loc,'kind':'question','text':'x'},{**headers,'Sec-Fetch-Site':'same-site'},403)
                self.assertIsNone(req('/cloud-details')['summary_ref']);reject('/summary/read',{'source':'cloud','ref':'fake'})
                data[0]=cloud_fixture(True);cref=req('/cloud-details')['summary_ref'];cloud={'source':'cloud','ref':cref};self.assertEqual(len(cref),64)
                req('/summary/write',{**loc,'kind':'decision','text':'Only local decision'});
                # Pre-existing cloud-scoped local backup must be explicitly migrated; local topic never moves.
                Notebook(sidecar).write('cloud:'+cref,'synthesis','Only cloud summary')
                self.assertTrue(req('/summary/read',cloud)['migration_pending'])
                req('/summary/migrate',{**cloud,'confirm':True,'synthetic':True,'expected_revision':0})
                q=req('/summary/write',{**cloud,'kind':'question','text':'Only cloud question','confirm':True,'synthetic':True,'expected_revision':1,'op_id':'a'*32})['notes'][0]
                self.assertIn('Only cloud summary',req('/summary/export',{**cloud,'expected_revision':2})['markdown']);self.assertNotIn('Only local decision',req('/summary/export',{**cloud,'expected_revision':2})['markdown'])
                self.assertIn('Only local decision',req('/summary/export',loc)['markdown']);self.assertNotIn('Only cloud question',req('/summary/export',loc)['markdown'])
                self.assertEqual(req('/summary/read',pend)['notes'],[]);self.assertEqual(calls,[1,1])
                reject('/summary/followup',{**cloud,'note_id':q['id'],'confirm':True})
                draft=req('/summary/preview',{**cloud,'note_id':q['id']});self.assertIn('Only cloud question',draft['context']);self.assertNotIn('Only local decision',draft['context']);self.assertEqual(local['phase'],'decision');self.assertEqual(data[0]['phase'],'awaiting_human');self.assertEqual(calls,[1,1]);self.assertEqual(len(store.rooms),2)
                backup=Notebook(sidecar).read('cloud:'+cref);self.assertEqual(backup['synthesis']['text'],'Only cloud summary');self.assertEqual(backup['notes'],[]);self.assertEqual(backup['pending_uploads'],[]);self.assertIn('migration_digest',backup)
                human.available=False;reject('/summary/write',{**cloud,'kind':'question','text':'Pending offline','confirm':True,'synthetic':True,'expected_revision':2,'op_id':'b'*32});fallback=req('/summary/read',cloud);self.assertFalse(fallback['cloud_verified']);self.assertEqual(fallback['pending_uploads'][0]['text'],'Pending offline')
                human.available=True;req('/summary/write',{**cloud,'kind':'question','text':'Pending offline','confirm':True,'synthetic':True,'expected_revision':2,'op_id':'b'*32});self.assertEqual(Notebook(sidecar).read('cloud:'+cref)['pending_uploads'],[])
                self.assertEqual(req('/summary/read',cloud)['revision'],3)
                data[0]=cloud_fixture(False);req('/cloud-details');reject('/summary/read',cloud)
            finally:srv.shutdown();srv.server_close()
if __name__=='__main__':unittest.main()
