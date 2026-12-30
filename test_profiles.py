import json,re,subprocess,tempfile,threading,unittest,urllib.request
from pathlib import Path
from unittest.mock import patch
from app import Store,server
from i18n import tr
from cloud_operator import CloudOperator,OperatorError
from profiles import paths,production_boundary,production_secret,verify_production
from test_summary import cloud_fixture
from dot_mcp_bridge import load_config,BridgeError
AUTHOR='https://tri-room-prod-auth.example.workers.dev';RESOURCE='https://tri-room-prod-mcp.example.workers.dev/mcp'
TEST_AUTH='https://tri-room-auth.example.workers.dev';TEST_MCP='https://tri-room-mcp.example.workers.dev/mcp'
PS='mock_prod_operator_secret_01234567890123456789';TS='mock_test_operator_secret_01234567890123456789'
K='abcdef0123456789abcdef0123456789';TK='1234567890abcdef1234567890abcdef'

def put(path,value):
    path.write_text(json.dumps(value) if isinstance(value,dict) else value);path.chmod(0o600)

def fixture(root):
    p=paths('production',root);t=paths('test',root)
    cfg={'enabled':True,'environment':'production','mcp_url':RESOURCE,'auth_url':AUTHOR}
    put(p['read'],cfg);put(p['write'],cfg);put(p['secret'],PS)
    put(p['auth'],{'name':'tri-room-prod-auth','vars':{'ENVIRONMENT':'production','ISSUER':AUTHOR,'MCP_SERVER_URL':RESOURCE},'kv_namespaces':[{'binding':'OAUTH_KV','id':K}]})
    put(p['mcp'],{'name':'tri-room-prod-mcp','vars':{'ENVIRONMENT':'production','AUTH_SERVER_URL':AUTHOR,'MCP_SERVER_URL':RESOURCE},'services':[{'binding':'AUTH_SERVER','service':'tri-room-prod-auth'}],'durable_objects':{'bindings':[{'name':'ROOM','class_name':'Room'}]},'migrations':[{'tag':'v1','new_sqlite_classes':['Room']}]})
    put(t['read'],{'enabled':True,'mcp_url':TEST_MCP});put(t['secret'],TS)
    put(t['auth'],{'name':'tri-room-auth','vars':{'ISSUER':TEST_AUTH,'MCP_SERVER_URL':TEST_MCP},'kv_namespaces':[{'binding':'OAUTH_KV','id':TK}]})
    put(t['mcp'],{'vars':{'AUTH_SERVER_URL':TEST_AUTH,'MCP_SERVER_URL':TEST_MCP}})
    return p,t

class Runner:
    def __init__(self,mismatch=False,response_mismatch=False):self.calls=[];self.mismatch=mismatch;self.response_mismatch=response_mismatch
    def __call__(self,args,**kwargs):
        body=kwargs['input'];self.calls.append(body);assert PS not in ' '.join(args) and TS not in ' '.join(args)
        if '/environment"' in body:
            assert 'Authorization' not in body and PS not in body and TS not in body
            kind='auth' if AUTHOR in body else 'resource';result={'environment':'test' if self.mismatch else 'production','kind':kind,'issuer':AUTHOR,'resource':RESOURCE}
        else:
            assert PS in body and TS not in body and RESOURCE.removesuffix('/mcp')+'/operator' in body and 'X-Tri-Room-Environment: production' in body
            result={'environment':'test' if self.response_mismatch else 'production','rooms':[{'id':'synthetic-v1','topic':'[SYNTHETIC] Prod fixture','phase':'proposal','open':False,'counts':{'proposal':0,'review':0,'revision':0}}]}
        return subprocess.CompletedProcess(args,0,json.dumps(result)+'\n200','')

class ProfileTests(unittest.TestCase):
 def test_initial_http_badge_is_unverified_for_each_profile(self):
    for profile,key in (("test","env.testUnverified"),("production","env.prodUnverified")):
        with self.subTest(profile=profile), tempfile.TemporaryDirectory() as tmp:
            srv=server(Store(Path(tmp)/"rooms.json"),0,profile=profile)
            threading.Thread(target=srv.serve_forever,daemon=True).start()
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{srv.server_port}/") as response:
                    html=response.read().decode()
                self.assertIn(f'id="meeting-source" class="live-chip" data-source="unavailable">{tr("zh-TW",key)}</span>',html)
            finally:
                srv.shutdown()
                srv.server_close()
 def test_boundary_preflight_and_separate_credentials(self):
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp);p,t=fixture(root);self.assertEqual(production_boundary(root,write=True),(AUTHOR,RESOURCE));self.assertEqual(production_secret(root),PS);self.assertNotEqual(p['session'],t['session']);self.assertEqual(load_config(root,profile='production'),(AUTHOR,RESOURCE));self.assertEqual(load_config(root),(TEST_AUTH,TEST_MCP))
        t['auth'].chmod(0o644)
        r=Runner();o=CloudOperator(profile='production',profile_dir=root,runner=r);self.assertEqual(o.list()['environment'],'production');self.assertEqual(len(r.calls),3)
        t['auth'].chmod(0o664)
        with self.assertRaises(ValueError):production_boundary(root)
        t['auth'].chmod(0o644)
        p['auth'].chmod(0o644)
        with self.assertRaises(ValueError):production_boundary(root)
        p['auth'].chmod(0o600)
        r=Runner(mismatch=True);o=CloudOperator(profile='production',profile_dir=root,runner=r)
        with self.assertRaises(OperatorError):o.list()
        self.assertEqual(len(r.calls),1);self.assertNotIn('Authorization',''.join(r.calls))
        r=Runner(response_mismatch=True);o=CloudOperator(profile='production',profile_dir=root,runner=r)
        with self.assertRaises(OperatorError):o.list()
        put(p['secret'],TS);r=Runner();o=CloudOperator(profile='production',profile_dir=root,runner=r)
        with self.assertRaises(OperatorError):o.list()
        self.assertEqual(len(r.calls),2);self.assertNotIn('Authorization',''.join(r.calls))
        put(p['secret'],PS);d=json.loads(p['auth'].read_text());d['kv_namespaces'][0]['id']=TK;put(p['auth'],d);r=Runner();o=CloudOperator(profile='production',profile_dir=root,runner=r)
        with self.assertRaises(OperatorError):o.list()
        self.assertEqual(r.calls,[])
 def test_production_keychain_is_bound_to_its_resource(self):
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp);p,_=fixture(root);p['secret'].unlink()
        command=['/usr/bin/security','find-generic-password','-s','com.tri-agent-room.production.operator','-a',RESOURCE,'-w']
        with patch('profiles.subprocess.run',return_value=subprocess.CompletedProcess(command,0,PS+'\n','')) as keychain:
            o=CloudOperator(profile='production',profile_dir=root,runner=Runner())
            self.assertEqual(o.list()['environment'],'production')
            keychain.assert_called_once_with(command,capture_output=True,text=True,timeout=5)
        with patch('profiles.subprocess.run',return_value=subprocess.CompletedProcess(command,0,TS+'\n','')):
            with self.assertRaises(ValueError):production_secret(root,resource=RESOURCE)
        with patch('profiles.subprocess.run') as keychain:
            with self.assertRaises(ValueError):production_secret(root,resource=TEST_MCP)
            keychain.assert_not_called()
 def test_profile_default_and_production_fail_closed_http(self):
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp);calls=[];op=CloudOperator(profile='production',profile_dir=root,runner=lambda *a,**k:calls.append(a))
        srv=server(Store(root/'prod.json'),0,profile='production',cloud_operator=op);threading.Thread(target=srv.serve_forever,daemon=True).start();url=f'http://127.0.0.1:{srv.server_port}'
        try:
            html=urllib.request.urlopen(url+'/').read().decode();self.assertIn('deploymentProfile="production"',html);token=re.search(r'const token="([^"]+)"',html).group(1)
            d=json.load(urllib.request.urlopen(urllib.request.Request(url+'/cloud-details',headers={'X-Room-Token':token})));self.assertFalse(d['available']);self.assertEqual(d['profile'],'production');self.assertEqual(calls,[]);self.assertFalse((root/'prod.json').exists())
        finally:srv.shutdown();srv.server_close()
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp);srv=server(Store(root/'prod.json'),0,profile='production',cloud_details_reader=lambda:cloud_fixture(True));threading.Thread(target=srv.serve_forever,daemon=True).start();url=f'http://127.0.0.1:{srv.server_port}'
        try:
            html=urllib.request.urlopen(url+'/').read().decode();token=re.search(r'const token="([^"]+)"',html).group(1);d=json.load(urllib.request.urlopen(urllib.request.Request(url+'/cloud-details',headers={'X-Room-Token':token})));self.assertFalse(d['available']);self.assertEqual(d['reason'],'environment_mismatch');self.assertNotIn('rounds',d)
        finally:srv.shutdown();srv.server_close()
 def test_legacy_test_config_cannot_use_prod_endpoint(self):
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp);p,t=fixture(root);put(t['read'],{'enabled':True,'mcp_url':RESOURCE})
        with self.assertRaises(BridgeError):load_config(root)
        r=Runner();o=CloudOperator(profile='test',profile_dir=root,runner=r)
        with self.assertRaises(OperatorError):o.list()
        self.assertEqual(r.calls,[])
if __name__=='__main__':unittest.main()
