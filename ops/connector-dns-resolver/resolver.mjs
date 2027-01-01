// Source-only fixed discovery responder. No recursion, resolver API, upstream socket,
// logging, credentials, config loader or runtime wiring.
import {createSocket} from 'node:dgram';
import {compileEgressEndpointPolicy} from '../connector-egress-policy/policy.mjs';

const TYPE = {A:1, TXT:16, AAAA:28, SRV:33, OPT:41};
const MAX = 512;
const DAY = 86400000;
const fail = () => { throw new Error('E_FIXED_DNS_CONFIG'); };
const shape = (x, keys) => x && Object.getPrototypeOf(x) === Object.prototype &&
  Reflect.ownKeys(x).length === keys.length && keys.every(k => {
    const d = Object.getOwnPropertyDescriptor(x,k); return d && 'value' in d && d.enumerable;
  });
const array = (x, min, max) => Array.isArray(x) && x.length >= min && x.length <= max &&
  Reflect.ownKeys(x).length === x.length + 1 && Array.from({length:x.length},(_,i) =>
    Object.hasOwn(Object.getOwnPropertyDescriptor(x,String(i)) ?? {},'value')).every(Boolean);
const hostName = n => typeof n === 'string' && n.length <= 120 && n.split('.').length >= 2 &&
  n.split('.').every(p => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(p));
const serviceName = n => typeof n === 'string' && n.startsWith('_v2-origintunneld._tcp.') &&
  hostName(n.slice('_v2-origintunneld._tcp.'.length));
const uint16 = n => Number.isInteger(n) && n >= 0 && n <= 65535;
const word = n => {const b=Buffer.alloc(2); b.writeUInt16BE(n); return b;};
const dword = n => {const b=Buffer.alloc(4); b.writeUInt32BE(n); return b;};
const encodeName = name => Buffer.concat([...name.split('.').map(s=>Buffer.concat([Buffer.from([s.length]),Buffer.from(s,'ascii')])),Buffer.from([0])]);
const OFF = Object.freeze({enabled:false, answer:()=>null});

// A single trusted, reviewed approval snapshot contains exact record mapping and
// endpoint approval. The separate enable input cannot override any of these.
export function compileFixedDns(enable, approval) {
  if (enable === undefined || (shape(enable,['enabled']) && enable.enabled === false)) return OFF;
  if (!shape(enable,['enabled']) || enable.enabled !== true ||
      !shape(approval,['issuedAt','expiresAt','ttl','srvName','targets','txtName','txt','endpointApproval'])) fail();
  const {issuedAt,expiresAt,ttl,srvName,targets,txtName,txt,endpointApproval}=approval;
  const now=Date.now();
  if (!Number.isSafeInteger(issuedAt)||!Number.isSafeInteger(expiresAt)||issuedAt>now||expiresAt<=now||
      expiresAt-issuedAt>DAY||!Number.isInteger(ttl)||ttl<1||ttl>300||!serviceName(srvName)||
      !hostName(txtName)||!array(targets,2,2)||!array(txt,0,1)||
      txt.some(s=>typeof s!=='string'|| !/^[ -~]{1,128}$/.test(s))) fail();
  const map=new Map(), ips=[];
  for (const target of targets) {
    if (!shape(target,['name','priority','weight','addresses'])||!hostName(target.name)||target.name===txtName||
        map.has(target.name)||!uint16(target.priority)||!uint16(target.weight)||!array(target.addresses,1,10)) fail();
    const addresses=[...target.addresses]; ips.push(...addresses); map.set(target.name,{addresses,priority:target.priority,weight:target.weight});
  }
  // Require the identical complete approved QUIC destination set, no DNS egress.
  // The policy rejects private/reserved/host/gateway/LAN overlaps and duplicates.
  compileEgressEndpointPolicy({enabled:true,quicEndpoints:ips,resolverIPv4:null},endpointApproval);
  const text=[...txt];
  let latest=now;
  function answer(packet) {
    // Wall clock rollback/expiry permanently quarantines this instance.
    const time=Date.now();
    if (latest===Infinity||time<latest||time<issuedAt||time>=expiresAt) {latest=Infinity;return null;}
    latest=time;
    const remaining=Math.floor((expiresAt-time)/1000);
    if (remaining<1) return null;
    const query=parse(packet);
    if (!query) return null;
    let records=[],rcode=0;
    const name=query.name, type=query.type;
    if (name===srvName && type===TYPE.SRV) {
      records=[...map].map(([target,record])=>Buffer.concat([word(record.priority),word(record.weight),word(7844),encodeName(target)]));
    } else if (map.has(name) && type===TYPE.A) {
      records=map.get(name).addresses.map(ip=>Buffer.from(ip.split('.').map(Number)));
    } else if (map.has(name) && type===TYPE.AAAA) {
      // Explicit NOERROR/NODATA; no IPv6 literal.
    } else if (name===txtName && type===TYPE.TXT) {
      records=text.map(s=>Buffer.concat([Buffer.from([s.length]),Buffer.from(s,'ascii')]));
    } else rcode=5; // REFUSED, not recursive NXDOMAIN.
    const header=Buffer.alloc(12);
    header.writeUInt16BE(query.id,0);
    // QR, AA only for known records; echo RD, never set RA or AD.
    header.writeUInt16BE(0x8000|(rcode?0:0x0400)|(query.rd?0x0100:0)|rcode,2);
    header.writeUInt16BE(1,4); header.writeUInt16BE(records.length,6);
    const rr=records.map(data=>Buffer.concat([Buffer.from([0xc0,0x0c]),word(type),word(1),
      dword(Math.min(ttl,remaining)),word(data.length),data]));
    // The query can request EDNS0 but output deliberately fits classic DNS.
    const output=Buffer.concat([header,query.question,...rr]);
    return output.length<=MAX ? output:null;
  }
  return Object.freeze({enabled:true, answer});
}

function parse(b) {
  if (!Buffer.isBuffer(b)||b.length<17||b.length>MAX) return null;
  const flags=b.readUInt16BE(2), additional=b.readUInt16BE(10);
  // Standard QUERY only, one uncompressed IN question, no answer/authority.
  if ((flags & ~0x0100)!==0||b.readUInt16BE(4)!==1||b.readUInt16BE(6)!==0||
      b.readUInt16BE(8)!==0||additional>1) return null;
  let at=12; const labels=[];
  while(at<b.length) {
    const n=b[at++];
    if(n===0) break;
    if(n>63||at+n>b.length||at+n-12>253) return null; // no compression, including pointers/loops.
    const bytes=b.subarray(at,at+n);
    if([...bytes].some(c=>!((c>=65&&c<=90)||(c>=97&&c<=122)||(c>=48&&c<=57)||c===45||c===95))) return null;
    labels.push(bytes.toString('ascii').toLowerCase()); at+=n;
  }
  if (b[at-1]!==0||!labels.length||at+4>b.length||b.readUInt16BE(at+2)!==1) return null;
  const type=b.readUInt16BE(at); at+=4;
  const question=Buffer.from(b.subarray(12,at));
  if(additional) {
    // Exactly one root-owner EDNS0, empty options, no DO/extended RCODE/version.
    // Ignore advertised payload above 512, never emit an amplified EDNS response.
    if(b.length-at!==11||b[at]!==0||b.readUInt16BE(at+1)!==TYPE.OPT||
       b.readUInt16BE(at+3)<512||b.readUInt16BE(at+3)>4096||
       b.readUInt32BE(at+5)!==0||b.readUInt16BE(at+9)!==0) return null;
    at+=11;
  }
  if(at!==b.length) return null;
  return {id:b.readUInt16BE(0),name:labels.join('.'),type,question,rd:Boolean(flags&0x0100)};
}

// Only a trusted local integration can invoke this. No CLI/default config and
// no address or port override; disabled means no socket creation. UDP only.
export async function startFixedDns(enable, approval) {
  const resolver=compileFixedDns(enable,approval);
  if (!resolver.enabled) return Object.freeze({enabled:false,close:async()=>{}});
  const socket=createSocket('udp4');
  socket.on('message',(packet, peer)=>{
    if(peer.address!=='127.0.0.1') return;
    const output=resolver.answer(packet);
    if(output) socket.send(output,peer.port,'127.0.0.1',()=>{});
  });
  await new Promise((resolve,reject)=>{
    socket.once('error',reject);
    socket.bind({address:'127.0.0.1',port:53,exclusive:true},()=>{
      socket.removeListener('error',reject);resolve();
    });
  }).catch(error=>{try {socket.close();}catch{} throw error;});
  socket.on('error',()=>{try{socket.close();}catch{}});
  let closed=false;
  socket.on('close',()=>{closed=true;});
  return Object.freeze({enabled:true,close:()=>new Promise(resolve=>{
    if(closed){resolve();return;} try {socket.close(resolve);}catch{resolve();}
  })});
}
