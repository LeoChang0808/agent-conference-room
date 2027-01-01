// Pure renewable lease controller + same-namespace UDP listener. The trusted host
// observes authoritative DNS and supplies local file evidence; nothing here fetches it.
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {createSocket} from 'node:dgram';
import {compileFixedDns} from '../connector-dns-resolver/resolver.mjs';
import {reviewManifest} from './guard-validation.mjs';

export const MAX_SESSION_MS=2*60*60*1000;
export const MAX_LEASE_MS=300000;
const SHA=/^[0-9a-f]{64}$/;
const sha=x=>createHash('sha256').update(x).digest('hex');
const canonical=x=>Array.isArray(x)?'['+x.map(canonical).join(',')+']':x!==null&&typeof x==='object'?
  '{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}':JSON.stringify(x);
const keys=(x,w)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.getPrototypeOf(x)===Object.prototype&&
  Object.keys(x).sort().join(',')===[...w].sort().join(',');
const validSha=x=>typeof x==='string'&&SHA.test(x);
const integer=x=>Number.isSafeInteger(x);
const fail=()=>{throw new Error('E_RENEWABLE_LEASE');};
const TTL_KEYS=['srv','region1A','region2A','region1AAAA','region2AAAA','txt'];

// Owner approval pins source/kernel and a host-observed semantic record hash
// (incl AAAA evidence). The record hash is evidence from the trusted producer,
// not a cryptographically authenticated DNS proof supplied by this module.
export function createRenewableLease(approval,firstRaw,{wall=Date.now,mono=()=>performance.now()}={}){
  const fields=['schema','sessionId','issuedAt','deadlineAt','authority','recordSetSha256','initialEnvelopeSha256','policySha256','kernelSha256'];
  if(!keys(approval,fields)||approval.schema!=='ai-office-renewable-session.v1'||
    typeof approval.sessionId!=='string'||!/^[a-f0-9]{32}$/.test(approval.sessionId)||
    typeof approval.authority!=='string'||!/^[a-z0-9.:-]{1,253}$/.test(approval.authority)||
    !['recordSetSha256','initialEnvelopeSha256','policySha256','kernelSha256'].every(k=>validSha(approval[k]))||
    !integer(approval.issuedAt)||!integer(approval.deadlineAt)||approval.deadlineAt-approval.issuedAt>MAX_SESSION_MS||
    approval.deadlineAt<=approval.issuedAt||typeof firstRaw!=='string'||sha(firstRaw)!==approval.initialEnvelopeSha256)fail();
  const session=Object.freeze({...approval});
  let lastWall=wall(),lastMono=mono(),stopped=false,current=null,staticDnsHash;
  if(!integer(lastWall)||!Number.isFinite(lastMono)||lastWall<session.issuedAt||lastWall>=session.deadlineAt)fail();
  const absoluteMono=lastMono+(session.deadlineAt-lastWall);
  function stop(){stopped=true;}
  function observe(reserve=0){
    const w=wall(),m=mono();
    if(stopped||!integer(w)||!Number.isFinite(m)||w<lastWall||m<lastMono||
      w+reserve>=session.deadlineAt||m+reserve>=absoluteMono||
      (current&&(w+reserve>=current.expiresAt||m+reserve>=current.monoExpiry))){stop();fail();}
    lastWall=w;lastMono=m;return {w,m};
  }
  function renew(raw){
    try{
      const {w,m}=observe();
      if(typeof raw!=='string'||Buffer.byteLength(raw)>196608)fail();
      const envelopeHash=sha(raw);
      if(current&&envelopeHash===current.envelopeHash)return status();
      const e=JSON.parse(raw);
      if(!keys(e,['schema','sessionId','sequence','manifest','pins','evidence'])||
        e.schema!=='ai-office-renewable-lease.v1'||e.sessionId!==session.sessionId||
        !integer(e.sequence)||e.sequence!==(current?current.sequence+1:1)||
        typeof e.manifest!=='string'||!keys(e.pins,['manifest','dns','policy','kernel'])||
        e.pins.policy!==session.policySha256||e.pins.kernel!==session.kernelSha256||
        !keys(e.evidence,['authority','observedAt','recordSetSha256','rawRecordsSha256','ttlSeconds'])||
        e.evidence.authority!==session.authority||e.evidence.recordSetSha256!==session.recordSetSha256||
        !validSha(e.evidence.rawRecordsSha256)||!integer(e.evidence.observedAt)||
        !keys(e.evidence.ttlSeconds,TTL_KEYS)||
        Object.values(e.evidence.ttlSeconds).some(t=>!integer(t)||t<1||t>604800))fail();
      reviewManifest(e.manifest,e.pins);
      const dns=JSON.parse(e.manifest).dnsApproval;
      const {issuedAt,expiresAt,...immutable}=dns, newStaticHash=sha(canonical(immutable));
      if(issuedAt!==e.evidence.observedAt||issuedAt<session.issuedAt||issuedAt>w||
        (current&&issuedAt<=current.issuedAt)||expiresAt<=w||expiresAt>session.deadlineAt||
        expiresAt-issuedAt>MAX_LEASE_MS||
        expiresAt-issuedAt>Math.min(...Object.values(e.evidence.ttlSeconds))*1000||
        (staticDnsHash&&newStaticHash!==staticDnsHash)|| (current&&expiresAt<=current.expiresAt))fail();
      const resolver=compileFixedDns({enabled:true},dns);
      observe(); // do not resurrect a lease which timed out while verifying a replacement.
      if(wall()>=expiresAt)fail();
      staticDnsHash=newStaticHash;
      current={sequence:e.sequence,issuedAt,expiresAt,monoExpiry:m+expiresAt-w,resolver,envelopeHash,rawRecordsSha256:e.evidence.rawRecordsSha256};
      return status();
    }catch{stop();fail();}
  }
  function status(reserve=0){
    observe(reserve);
    if(!current)fail();
    return Object.freeze({sequence:current.sequence,issuedAt:current.issuedAt,expiresAt:current.expiresAt,deadlineAt:session.deadlineAt});
  }
  function answer(packet){
    try{status();return current.resolver.answer(packet);}catch{return null;}
  }
  renew(firstRaw);
  return Object.freeze({renew,status,answer,stop});
}

// Dedicated listener stays bound through verified immutable snapshot swaps.
// No address/port override, no recursion, no outbound socket, no packet logging.
export async function startRenewableDns(lease){
  lease.status();
  const socket=createSocket('udp4');
  socket.on('message',(packet,peer)=>{
    if(peer.address!=='127.0.0.1')return;
    const output=lease.answer(packet);
    if(output)socket.send(output,peer.port,'127.0.0.1',()=>{});
  });
  await new Promise((resolve,reject)=>{
    socket.once('error',reject);
    socket.bind({address:'127.0.0.1',port:53,exclusive:true},()=>{socket.removeListener('error',reject);resolve();});
  }).catch(e=>{lease.stop();try{socket.close();}catch{}throw e;});
  let closed=false;
  socket.on('error',()=>{lease.stop();try{socket.close();}catch{}});
  socket.on('close',()=>{closed=true;lease.stop();});
  return Object.freeze({close:()=>new Promise(resolve=>{lease.stop();if(closed){resolve();return;}try{socket.close(resolve);}catch{resolve();}})});
}
