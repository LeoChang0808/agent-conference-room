"""Process-level environment profiles; production has no legacy fallbacks."""
import json,os,re,subprocess
from pathlib import Path
from cloud_status import CONFIG_DIR, _read_private, _read_origin, _read_secret, _MCP_URL
PROFILES=('test','production')
PRODUCTION_OPERATOR_KEYCHAIN_SERVICE = 'com.tri-agent-room.production.operator'

def paths(profile='test',directory=CONFIG_DIR):
    if profile not in PROFILES:raise ValueError('Unknown environment profile')
    root=Path(directory);suffix='' if profile=='test' else '.production'
    return {'read':root/f'.env.cloud-status{suffix}.local','write':root/f'.env.cloud-operator{suffix}.local',
            'secret':root/f'.env.operator{suffix}.local','session':root/f'.env.dot-bridge{suffix}.local',
            'auth':root/f'wrangler.auth{suffix}.local.jsonc','mcp':root/f'wrangler.mcp{suffix}.local.jsonc'}

def read_production_optin(file):
    value=json.loads(_read_private(file,2048).decode('ascii'))
    if not isinstance(value,dict) or set(value)!={'enabled','environment','mcp_url','auth_url'} or value['enabled'] is not True or value['environment']!='production':raise ValueError('Production requires explicit profile opt-in')
    resource,auth=value['mcp_url'],value['auth_url']
    if not isinstance(resource,str) or not _MCP_URL.fullmatch(resource) or not isinstance(auth,str) or not _MCP_URL.fullmatch(auth+'/mcp'):raise ValueError('Invalid production endpoints')
    return auth,resource

def _json_private(path, *, allow_shared_read=False):
    d=json.loads(_read_private(path,16384,allow_shared_read=allow_shared_read).decode('utf-8'))
    if not isinstance(d,dict):raise ValueError('Invalid deployment config')
    return d

def production_boundary(directory=CONFIG_DIR,read_path=None,write_path=None,secret_path=None,write=False):
    """Return matched production issuer/audience, before credential access or network."""
    prod=paths('production',directory);test=paths('test',directory)
    auth,resource=read_production_optin(read_path or prod['read'])
    a,m=_json_private(prod['auth']),_json_private(prod['mcp']);av=a.get('vars',{});mv=m.get('vars',{})
    if a.get('name')!='tri-room-prod-auth' or m.get('name')!='tri-room-prod-mcp' or av.get('ENVIRONMENT')!='production' or mv.get('ENVIRONMENT')!='production':raise ValueError('Invalid production Worker names/profile')
    if av.get('ISSUER')!=auth or mv.get('AUTH_SERVER_URL')!=auth or av.get('MCP_SERVER_URL')!=resource or mv.get('MCP_SERVER_URL')!=resource:raise ValueError('Production issuer/audience mismatch')
    origin=resource.removesuffix('/mcp')
    # Exact expected worker names and one workers.dev account; never trust caller URL.
    if not auth.startswith('https://tri-room-prod-auth.') or not origin.startswith('https://tri-room-prod-mcp.') or auth.split('.',1)[1]!=origin.split('.',1)[1]:raise ValueError('Production Worker destination mismatch')
    if not isinstance(m.get('services'),list) or m['services']!=[{'binding':'AUTH_SERVER','service':'tri-room-prod-auth'}]:raise ValueError('Production service binding mismatch')
    if m.get('durable_objects')!={'bindings':[{'name':'ROOM','class_name':'Room'}]} or m.get('migrations')!=[{'tag':'v1','new_sqlite_classes':['Room']}]:raise ValueError('Production DO binding mismatch')
    kv=a.get('kv_namespaces');kid=kv[0].get('id') if isinstance(kv,list) and len(kv)==1 and kv[0].get('binding')=='OAUTH_KV' else None
    if not isinstance(kid,str) or not re.fullmatch(r'[0-9a-f]{32}',kid) or kid in ('0'*32,'1'*32):raise ValueError('New production OAuth KV required')
    # Local Test may be present; never silently use its destinations or KV.
    if test['read'].exists() and _read_origin(test['read'])==origin:raise ValueError('Production cannot use Test origin')
    if test['auth'].exists():
        legacy=_json_private(test['auth'],allow_shared_read=True)
        if legacy.get('vars',{}).get('ISSUER')==auth or any(x.get('id')==kid for x in legacy.get('kv_namespaces',[])):raise ValueError('Production cannot reuse Test OAuth issuer/KV')
    if write and read_production_optin(write_path or prod['write'])!=(auth,resource):raise ValueError('Production write opt-in mismatch')
    return auth,resource

def _read_keychain_secret(resource):
    if not resource or not _MCP_URL.fullmatch(resource) or not resource.startswith('https://tri-room-prod-mcp.'):
        raise ValueError('A canonical Production resource is required for the Keychain lookup')
    try:
        result = subprocess.run(
            ['/usr/bin/security', 'find-generic-password', '-s', PRODUCTION_OPERATOR_KEYCHAIN_SERVICE,
             '-a', resource, '-w'],
            capture_output=True, text=True, timeout=5,
        )
    except subprocess.TimeoutExpired:
        raise ValueError('Production operator Keychain lookup timed out') from None
    secret = result.stdout.strip()
    if result.returncode or not re.fullmatch(r'[A-Za-z0-9_-]{32,128}', secret):
        raise ValueError('Production operator Keychain entry unavailable or invalid')
    return secret


def production_secret(directory=CONFIG_DIR,path=None,*,resource=None):
    prod=paths('production',directory);test=paths('test',directory)
    try:
        secret = _read_secret(path or prod['secret'])
    except FileNotFoundError:
        secret = _read_keychain_secret(resource)
    if test['secret'].exists() and _read_secret(test['secret'])==secret:raise ValueError('Production must use an independent operator secret')
    return secret

def verify_production(auth,resource,runner=subprocess.run):
    """Two unauthenticated HTTPS identity checks, no bearer, redirects or credentials."""
    for kind,origin in (('auth',auth),('resource',resource.removesuffix('/mcp'))):
        url=origin+'/environment';cfg='url = "'+url+'"\nrequest = "GET"\n'
        r=runner(['/usr/bin/curl','--disable','--config','-','--proto','=https','--tlsv1.2','--max-redirs','0','--connect-timeout','5','--max-time','8','--max-filesize','4096','--fail','--silent','--show-error','--write-out','\n%{http_code}'],input=cfg,text=True,capture_output=True,timeout=10,env={'PATH':'/usr/bin:/bin'})
        raw,sep,code=r.stdout.rpartition('\n')
        if r.returncode or not sep or code!='200' or len(raw.encode())>4096:raise ValueError('Production environment not verified')
        if json.loads(raw)!={'environment':'production','kind':kind,'issuer':auth,'resource':resource}:raise ValueError('Production environment mismatch')
    return True

if __name__=='__main__':
    import argparse,sys
    parser=argparse.ArgumentParser(description='Validate production configuration locally; never deploy or contact Workers')
    parser.add_argument('--check-local-secrets',action='store_true',help='Check explicit write opt-in and separate operator secret without printing it')
    args=parser.parse_args()
    try:
        _, resource = production_boundary(write=args.check_local_secrets)
        if args.check_local_secrets:
            production_secret(resource=resource)
        print('Production local configuration valid; remote identity and deployment remain unverified.')
    except (OSError,ValueError,TypeError,KeyError,UnicodeError):
        print('Production local configuration missing, unsafe, or not isolated. No network request made.',file=sys.stderr);sys.exit(1)
