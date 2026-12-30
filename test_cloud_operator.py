import json,re,tempfile,threading,unittest,urllib.request,urllib.error,subprocess,time
from pathlib import Path
from app import Store,server
from cloud_operator import CloudOperator,OperatorError,create_payload
from cloud_status import ROOM_ID,SEATS,PHASES,sanitize_details
from test_summary import cloud_fixture
ROOM='00000000-0000-0000-0000-000000000001';OTHER='00000000-0000-0000-0000-000000000002';GRANT='00000000-0000-0000-0000-000000000003'
SECRET='test_secret_only_mock_12345678901234567890'
NOW=int(time.time()*1000)
DRAFT={'title':'Synthetic separate task','context':'Fictional input','tasks':{k:k+' direction' for k in SEATS},'confirm':True,'synthetic':True}

def new_raw(room=ROOM,opened=False):
    return {'id':room,'topic':'[SYNTHETIC] Second room','context':'Only second topic','tasks':DRAFT['tasks'],'phase':'proposal','open':opened,'grants':{},'rounds':{p:{} for p in PHASES}}

def entry(room):return {'id':room['id'],'topic':room['topic'],'open':room['open'],'phase':room['phase'],'counts':{p:len(room['rounds'][p]) for p in PHASES}}

class MockWorker:
    def __init__(self):self.rooms={ROOM_ID:{**new_raw(ROOM_ID,True),'topic':'[SYNTHETIC] Legacy room'},ROOM:new_raw(ROOM),OTHER:new_raw(OTHER)};self.calls=[];self.human_records={}
    def __call__(self,args,**kwargs):
        assert SECRET not in ' '.join(args) and SECRET not in str(kwargs['env']);c=kwargs['input'];assert 'https://room.example.workers.dev/operator' in c and SECRET in c and '--location' not in args
        d=json.loads(json.loads(next(l[7:] for l in c.splitlines() if l.startswith('data = '))));self.calls.append(d['action'])
        action=d['action'];room=d.get('roomId',ROOM_ID);r=self.rooms.get(room)
        if action=='list_rooms':result={'rooms':[entry(x) for x in self.rooms.values()]}
        elif action=='export':result=r
        elif action=='create_room':result=entry(self.rooms[ROOM]);assert d['confirm'] and d['synthetic']
        elif action=='human_get':result=self.human_records.setdefault(room,{'roomId':room,'revision':0,'synthesis':None,'notes':[],'ownerMode':'single_operator'})
        elif action=='human_migrate':
            result=self.human_records.setdefault(room,{'roomId':room,'revision':0,'synthesis':None,'notes':[],'ownerMode':'single_operator'});result.update(d['record']);result['revision']+=1
        elif action=='human_write':
            result=self.human_records[room];assert d['expectedRevision']==result['revision'];result['notes'].append({'id':d['opId'],'kind':d['kind'],'text':d['text'],'at':'2026-12-30T04:00:00Z'});result['revision']+=1;result={**result,'acceptedOpId':d['opId']}
        elif action=='open':r['open']=True;result={'open':True}
        elif action in ('approve','revoke'):
            g=r['grants'][d['grantId']];g['status']='approved' if action=='approve' else 'revoked';result={'status':g['status']}
        else:raise AssertionError(action)
        return subprocess.CompletedProcess(args,0,json.dumps(result)+'\n200','')

class CloudOperatorTests(unittest.TestCase):
    def fixture(self,tmp):
        root=Path(tmp);config=root/'read';write=root/'write';secret=root/'secret';cfg={'enabled':True,'mcp_url':'https://room.example.workers.dev/mcp'}
        for p,data in ((config,json.dumps(cfg)),(secret,SECRET)):
            p.write_text(data);p.chmod(0o600)
        m=MockWorker();adapter=CloudOperator(config,secret,write,m);return adapter,m,write,cfg
    def test_explicit_opt_in_and_scope(self):
        with tempfile.TemporaryDirectory() as tmp:
            op,m,write,cfg=self.fixture(tmp)
            self.assertFalse(op.list()['write_enabled']);self.assertEqual(m.calls,['list_rooms']);
            with self.assertRaises(OperatorError):op.create(DRAFT)
            with self.assertRaises(OperatorError):op.create({**DRAFT,'confirm':False})
            write.write_text(json.dumps({**cfg,'mcp_url':'https://other.example.workers.dev/mcp'}));write.chmod(0o600)
            with self.assertRaises(OperatorError):op.create(DRAFT)
            self.assertEqual(m.calls,['list_rooms']);write.write_text(json.dumps(cfg));write.chmod(0o600)
            self.assertTrue(op.enabled());self.assertEqual(op.create(DRAFT),{'room':ROOM});self.assertEqual(op.open(ROOM,True),{'open':True})
            m.rooms[ROOM]['grants'][GRANT]={'seat':'dot','userId':'PRIVATE_USER','status':'pending','approvedAt':NOW,'requestedAt':NOW}
            safe=op.details(ROOM);self.assertEqual(safe['tasks'],DRAFT['tasks']);self.assertEqual(safe['room'],ROOM)
            encoded=json.dumps(safe);self.assertNotIn(GRANT,encoded);self.assertNotIn('PRIVATE_USER',encoded);self.assertNotIn(SECRET,encoded)
            h=safe['requests'][0]['handle'];self.assertNotEqual(h,GRANT)
            with self.assertRaises(OperatorError):op.assignment(OTHER,h,'approve',True)
            self.assertNotIn('approve',m.calls)
            with self.assertRaises(OperatorError):op.assignment(ROOM,h,'approve',False)
            self.assertEqual(op.assignment(ROOM,h,'approve',True),{'seat':'dot','status':'approved'});self.assertEqual(m.rooms[ROOM]['grants'][GRANT]['status'],'approved')
            self.assertEqual(op.assignment(ROOM,h,'revoke',True),{'seat':'dot','status':'revoked'})
            with self.assertRaises(OperatorError):op.open(ROOM_ID,True)
    def test_http_operator_proxy_requires_token_origin_confirmation(self):
        with tempfile.TemporaryDirectory() as tmp:
            op,m,write,cfg=self.fixture(tmp);write.write_text(json.dumps(cfg));write.chmod(0o600)
            srv=server(Store(Path(tmp)/'rooms.json'),0,cloud_operator=op,cloud_details_reader=lambda:cloud_fixture(True));threading.Thread(target=srv.serve_forever,daemon=True).start();url=f'http://127.0.0.1:{srv.server_port}'
            try:
                html=urllib.request.urlopen(url+'/').read().decode();self.assertIn('id="cloud-room-admin"',html);self.assertNotIn('__CLOUD_ROOMS__',html);token=re.search(r'const token="([^"]+)"',html).group(1);headers={'Content-Type':'application/json','X-Room-Token':token}
                def req(path,d,h=headers):return json.load(urllib.request.urlopen(urllib.request.Request(url+path,data=json.dumps(d).encode(),headers=h)))
                for h in ({'Content-Type':'application/json'},{**headers,'Origin':'https://bad.example'},{**headers,'Sec-Fetch-Site':'same-site'}):
                    with self.assertRaises(urllib.error.HTTPError) as e:req('/cloud/create',DRAFT,h)
                    self.assertEqual(e.exception.code,403)
                self.assertEqual(m.calls,[])
                with self.assertRaises(urllib.error.HTTPError):req('/cloud/create',{**DRAFT,'confirm':False})
                self.assertEqual(req('/cloud/create',DRAFT)['room'],ROOM);self.assertFalse(req('/cloud/room',{'roomId':ROOM})['open']);req('/cloud/open',{'roomId':ROOM,'confirm':True})
                self.assertTrue(req('/cloud/room',{'roomId':ROOM})['open']);self.assertFalse((Path(tmp)/'rooms.json').exists());self.assertEqual(req('/cloud/catalog',{})['rooms'][0]['room'],ROOM_ID)
            finally:srv.shutdown();srv.server_close()
    def test_human_transport_revision_and_secrets(self):
        with tempfile.TemporaryDirectory() as tmp:
            op,m,write,cfg=self.fixture(tmp)
            self.assertEqual(op.human(ROOM)['revision'],0)
            backup={'synthesis':{'text':'Synthetic local backup','at':'2026-12-30T04:00:00Z'},'notes':[]}
            with self.assertRaises(OperatorError):op.human_migrate(ROOM,backup,0,True,True)
            write.write_text(json.dumps(cfg));write.chmod(0o600)
            with self.assertRaises(OperatorError):op.human_migrate(ROOM,backup,0,False,True)
            self.assertEqual(op.human_migrate(ROOM,backup,0,True,True)['synthesis'],backup['synthesis'])
            record=op.human_write(ROOM,'question','New synthetic question','a'*32,1,True,True)
            self.assertEqual(record['revision'],2);self.assertEqual(record['notes'][0]['text'],'New synthetic question');self.assertEqual(op.human(OTHER)['notes'],[])
            with self.assertRaises(OperatorError):op.human_write(ROOM,'question',SECRET,'b'*32,2,True,True)
            self.assertEqual(op.human(ROOM)['revision'],2)
    def test_seeded_legacy_digest_unchanged(self):
        from summary import cloud_ref
        a=cloud_fixture(True);self.assertEqual(cloud_ref(a),cloud_ref({**a,'room':ROOM_ID}));self.assertNotEqual(cloud_ref(a),cloud_ref({**a,'room':ROOM}))
if __name__=='__main__':unittest.main()
