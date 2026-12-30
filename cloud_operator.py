"""Explicit local-only operator adapter for separate synthetic Cloudflare rooms.
No model calls. No browser-accessible operator secret or grant ID.
"""
import json, re, subprocess, time, secrets, hashlib, hmac
from datetime import datetime, timezone
from pathlib import Path
from cloud_status import (CONFIG_DIR, CONFIG_PATH, SECRET_PATH, MAX_EXPORT, MAX_RESPONSE,
                          SEATS, PHASES, TTL_MS, ROOM_ID, valid_room, _read_origin, _read_secret, sanitize_details)
from profiles import paths,production_boundary,production_secret,verify_production,PROFILES
WRITE_CONFIG = CONFIG_DIR / '.env.cloud-operator.local'

class OperatorError(ValueError):pass

def clean_text(v, limit, optional=False):
    if not isinstance(v,str) or len(v)>limit or (not optional and not v.strip()):raise OperatorError('文字必填或超過字數限制')
    return v.strip()

def create_payload(d):
    if not isinstance(d,dict) or d.get('confirm') is not True or d.get('synthetic') is not True:raise OperatorError('需確認雲端傳輸且只使用合成資料')
    if set(d)!={'title','context','tasks','confirm','synthetic'}:raise OperatorError('未知欄位')
    title=clean_text(d['title'],180);context=clean_text(d['context'],8000);tasks=d['tasks']
    if not isinstance(tasks,dict) or set(tasks)!=set(SEATS):raise OperatorError('需指定三席任務欄位（可空白）')
    tasks={k:clean_text(tasks[k],1200,True) for k in SEATS}
    if re.search(r'(?i)\bBearer\s+[A-Za-z0-9._-]{16,}|\b(?:sk-|xai-|gh[pousr]_)[A-Za-z0-9_-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----',' '.join([title,context,*tasks.values()])):raise OperatorError('測試議題不得含憑證')
    return {'action':'create_room','title':title,'context':context,'tasks':tasks,'confirm':True,'synthetic':True}

class CloudOperator:
    def __init__(self,config=None,secret=None,write_config=None,runner=subprocess.run,profile='test',profile_dir=CONFIG_DIR):
        if profile not in PROFILES:raise ValueError('Unknown profile')
        p=paths(profile,profile_dir)
        self.profile=profile;self.profile_dir=profile_dir;self.config=config or p['read'];self.secret=secret or p['secret'];self.write_config=write_config or p['write'];self.runner=runner;self.salt=secrets.token_bytes(32);self.handles={}

    def enabled(self):
        try:
            if self.profile=="production":
                production_boundary(self.profile_dir,self.config,self.write_config,write=True);return True
            return _read_origin(self.config)==_read_origin(self.write_config)
        except (OSError,ValueError,UnicodeError):return False
    def _call(self,payload,write=False):
        action=payload.get('action')
        if action not in ('list_rooms','export','create_room','open','approve','revoke','human_get','human_write','human_migrate'):raise OperatorError('Unsupported operator action')
        if write!=(action in ('create_room','open','approve','revoke','human_write','human_migrate')):raise OperatorError('Invalid operation')
        try:
            if self.profile=='production':
                auth,resource=production_boundary(self.profile_dir,self.config,self.write_config,write=write)
                verify_production(auth,resource,self.runner)
                origin=resource.removesuffix('/mcp');secret=production_secret(self.profile_dir,self.secret,resource=resource)
            else:
                origin=_read_origin(self.config)
                if write and _read_origin(self.write_config)!=origin:raise OperatorError('Operator write permission disabled')
                secret=_read_secret(self.secret)
        except (OSError,ValueError,UnicodeError,TypeError,KeyError,subprocess.TimeoutExpired):raise OperatorError('雲端操作員尚未安全設定') from None
        # JSON encoder escapes newlines and quote/backslash; curl receives all data via stdin.
        body=json.dumps(payload,ensure_ascii=False,separators=(',',':'))
        if len(body)>(85000 if action=='human_migrate' else 30000):raise OperatorError('雲端資料過大')
        if write and secret in body:raise OperatorError('測試資料不得含操作員憑證')
        escaped=body.replace('\\','\\\\').replace('"','\\"')
        config=f'url = "{origin}/operator"\nrequest = "POST"\nheader = "Authorization: Bearer {secret}"\nheader = "Content-Type: application/json"\nheader = "X-Tri-Room-Environment: {self.profile}"\ndata = "{escaped}"\n'
        try:
            result=self.runner(['/usr/bin/curl','--disable','--config','-','--proto','=https','--tlsv1.2','--max-redirs','0','--connect-timeout','5','--max-time','12','--max-filesize',str(MAX_EXPORT),'--fail','--silent','--show-error','--write-out','\n%{http_code}'],input=config,text=True,capture_output=True,timeout=15,env={'PATH':'/usr/bin:/bin'})
            raw,sep,code=result.stdout.rpartition('\n')
            if result.returncode or not sep or code!='200' or len(raw.encode())>MAX_EXPORT:raise ValueError()
            data=json.loads(raw)
            if not isinstance(data,dict):raise ValueError()
            if self.profile=='production' and data.pop('environment',None)!='production':raise ValueError('Environment response mismatch')
            if self.profile=='test' and data.get('environment') not in (None,'test'):raise ValueError('Environment response mismatch')
            return data,secret
        except (OSError,ValueError,TypeError,UnicodeError,subprocess.TimeoutExpired):raise OperatorError('雲端操作未確認；請重新讀取，不要重複提交') from None
    def list(self):
        data,secret=self._call({'action':'list_rooms'})
        entries=data.get('rooms')
        if not isinstance(entries,list) or not 1<=len(entries)<=25:raise OperatorError('雲端目錄格式不符')
        result=[];seen=set()
        for r in entries:
            if not isinstance(r,dict) or not valid_room(r.get('id')) or r['id'] in seen or type(r.get('open')) is not bool or r.get('phase') not in (*PHASES,'awaiting_human','closed'):raise OperatorError('雲端議題格式不符')
            title=r.get('topic');counts=r.get('counts')
            if not isinstance(title,str) or not title.startswith('[SYNTHETIC]') or len(title)>200 or not isinstance(counts,dict) or set(counts)!=set(PHASES) or any(type(v)is not int or not 0<=v<=3 for v in counts.values()):raise OperatorError('雲端議題格式不符')
            seen.add(r['id']);title=title.replace(secret,'[redacted]');title=re.sub(r'(?i)\bBearer\s+[A-Za-z0-9._-]{16,}|\b(?:sk-|xai-|gh[pousr]_)[A-Za-z0-9_-]{16,}','[redacted]',title)
            result.append({'room':r['id'],'topic':title,'open':r['open'],'phase':r['phase'],'total':sum(counts.values())})
        if ROOM_ID not in seen:raise OperatorError('既有測試議題不在目錄')
        return {'available':True,'write_enabled':self.enabled(),'rooms':result,'environment':self.profile}
    def details(self,room):
        if not valid_room(room):raise OperatorError('無效議題')
        data,secret=self._call({'action':'export','roomId':room})
        safe=sanitize_details(data,sensitive_values=(secret,),expected_id=room)
        now=int(time.time()*1000);records=[];mapping={}
        for gid,grant in data['grants'].items():
            if not valid_room(gid) or gid==ROOM_ID:continue
            status=grant['status'];seat=grant['seat'];created=grant.get('requestedAt',grant['approvedAt'])
            if status!='revoked' and not 0<=now-grant['approvedAt']<TTL_MS:status='expired'
            if status not in ('pending','approved','expired'):continue
            handle=hmac.new(self.salt,(room+':'+gid).encode(),hashlib.sha256).hexdigest()
            mapping[handle]=(gid,seat,status)
            records.append({'handle':handle,'seat':seat,'status':status,'requested_at':datetime.fromtimestamp(created/1000,timezone.utc).isoformat() if type(created)is int else None})
        self.handles[room]=mapping
        safe['requests']=records;safe['write_enabled']=self.enabled();safe['environment']=self.profile
        return safe
    def create(self,d):
        data,_=self._call(create_payload(d),True)
        room=data.get('id')
        if not valid_room(room) or room==ROOM_ID or data.get('open') is not False or data.get('phase')!='proposal':raise OperatorError('建立結果未確認')
        return {'room':room}
    def open(self,room,confirm):
        if not valid_room(room) or room==ROOM_ID or confirm is not True:raise OperatorError('只能明確開放新測試議題')
        data,_=self._call({'action':'open','roomId':room,'confirm':True},True)
        if data.get('open') is not True:raise OperatorError('開放未確認')
        return {'open':True}
    def assignment(self,room,handle,action,confirm):
        if not valid_room(room) or room==ROOM_ID or not isinstance(handle,str) or confirm is not True or action not in ('approve','revoke'):raise OperatorError('只能明確修改新測試議題的授權')
        # Re-read *same* room before writing. A handle cannot authorize a different room or changed state.
        self.details(room);entry=self.handles.get(room,{}).get(handle)
        if not entry or (action=='approve' and entry[2]!='pending') or (action=='revoke' and entry[2] not in ('pending','approved','expired')):raise OperatorError('申請狀態已變更，請重新整理')
        gid,seat,status=entry;data,_=self._call({'action':action,'roomId':room,'grantId':gid,'confirm':True},True)
        target='approved' if action=='approve' else 'revoked'
        if data.get('status')!=target:raise OperatorError('授權變更未確認')
        return {'seat':seat,'status':target}

    def human(self,room):
        if not valid_room(room):raise OperatorError('無效議題')
        data,secret=self._call({'action':'human_get','roomId':room})
        return human_view(data,room,secret)
    def human_write(self,room,kind,text,op_id,revision,confirm,synthetic):
        if not valid_room(room) or confirm is not True or synthetic is not True or kind not in ('synthesis','question','decision') or not _op_id(op_id) or type(revision)is not int or revision<0:raise OperatorError('雲端筆記需明確確認及修訂版本')
        text=human_text(text,12000 if kind=='synthesis' else 6000)
        data,secret=self._call({'action':'human_write','roomId':room,'kind':kind,'text':text,'opId':op_id,'expectedRevision':revision,'confirm':True,'synthetic':True},True)
        if data.get('acceptedOpId')!=op_id:raise OperatorError('雲端寫入尚未確認')
        return human_view(data,room,secret)
    def human_migrate(self,room,record,revision,confirm,synthetic):
        if not valid_room(room) or confirm is not True or synthetic is not True or type(revision)is not int or revision<0:raise OperatorError('需確認遷移指定雲端議題筆記')
        data,secret=self._call({'action':'human_migrate','roomId':room,'record':record,'expectedRevision':revision,'confirm':True,'synthetic':True},True)
        view=human_view(data,room,secret)
        if record['synthesis'] and view['synthesis']!=record['synthesis']:raise OperatorError('綜合摘要尚未核對')
        if any(n not in view['notes'] for n in record['notes']):raise OperatorError('留言尚未核對')
        return view

def _op_id(value):return isinstance(value,str) and bool(re.fullmatch(r'(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})',value))

def human_text(text,limit):
    value=clean_text(text,limit)
    if re.search(r'(?i)\bBearer\s+[A-Za-z0-9._-]{16,}|\b(?:sk-|xai-|gh[pousr]_)[A-Za-z0-9_-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----',value):raise OperatorError('不得上傳憑證')
    return value

def human_view(data,room,secret):
    if data.get('roomId')!=room or data.get('ownerMode')!='single_operator' or type(data.get('revision'))is not int or data['revision']<0:raise OperatorError('雲端筆記來源或版本不符')
    def at(v):
        if not isinstance(v,str) or len(v)>40 or datetime.fromisoformat(v.replace('Z','+00:00')).tzinfo is None:raise OperatorError('無效時間')
        return v
    def checked(v,limit):
        v=human_text(v,limit)
        if secret in v:raise OperatorError('雲端筆記含不安全內容')
        return v
    s=data.get('synthesis');synthesis=None
    if s is not None:
        if not isinstance(s,dict) or set(s)!={'text','at'}:raise OperatorError('無效綜合摘要')
        synthesis={'text':checked(s['text'],12000),'at':at(s['at'])}
    notes=data.get('notes');clean=[];seen=set()
    if not isinstance(notes,list) or len(notes)>100:raise OperatorError('無效雲端留言')
    for n in notes:
        if not isinstance(n,dict) or set(n)!={'id','kind','text','at'} or not _op_id(n['id']) or n['id'] in seen or n['kind'] not in ('question','decision'):raise OperatorError('無效雲端留言')
        seen.add(n['id']);clean.append({'id':n['id'],'kind':n['kind'],'text':checked(n['text'],6000),'at':at(n['at'])})
    return {'revision':data['revision'],'synthesis':synthesis,'notes':clean}
