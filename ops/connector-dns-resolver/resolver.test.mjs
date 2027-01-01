import test from 'node:test';
import assert from 'node:assert/strict';
import {createSocket} from 'node:dgram';
import {compileFixedDns,startFixedDns} from './resolver.mjs';
const srv='_v2-origintunneld._tcp.synthetic.invalid';
const a='region1.synthetic.invalid', b='region2.synthetic.invalid', txt='features.synthetic.invalid';
// Invented public-shaped literals for pure policy compatibility; never contacted.
const ips=['11.22.33.44','12.23.34.45'];
const enable={enabled:true};
function approval() {
  const now=Date.now();
  return {issuedAt:now-1000,expiresAt:now+60000,ttl:30,srvName:srv,
    targets:[{name:a,priority:7,weight:11,addresses:[ips[0]]},{name:b,priority:13,weight:17,addresses:[ips[1]]}],
    txtName:txt,txt:['synthetic-feature'],
    endpointApproval:{approvedQuicEndpoints:[...ips],approvedResolverIPv4:null,hostIPv4:['192.168.1.2'],
      gatewayIPv4:['192.168.1.1'],lanCIDRs:['192.168.1.0/24'],localCIDRs:['172.20.0.0/16']}};
}
function query(name,type,edns=false) {
  const h=Buffer.alloc(12); h.writeUInt16BE(0x1298,0); h.writeUInt16BE(0x0100,2);
  h.writeUInt16BE(1,4);h.writeUInt16BE(Number(edns),10);
  const question=Buffer.concat([...name.split('.').map(s=>Buffer.concat([Buffer.from([s.length]),Buffer.from(s)])),
    Buffer.from([0,type>>8,type&255,0,1])]);
  const opt=edns?Buffer.from([0,0,41,4,208,0,0,0,0,0,0]):Buffer.alloc(0);
  return Buffer.concat([h,question,opt]);
}
function decode(answer,q) {
  assert.ok(answer); assert.ok(answer.length<=512);
  assert.equal(answer.readUInt16BE(0),0x1298); assert.equal(answer.readUInt16BE(4),1);
  assert.equal(answer.readUInt16BE(8),0);assert.equal(answer.readUInt16BE(10),0);
  assert.equal(answer.readUInt16BE(2)&0x80,0);
  const records=[]; let i=q.length-(q.readUInt16BE(10)?11:0);
  for(let n=0;n<answer.readUInt16BE(6);n++){
    assert.equal(answer.readUInt16BE(i),0xc00c); const type=answer.readUInt16BE(i+2),ttl=answer.readUInt32BE(i+6);
    const len=answer.readUInt16BE(i+10); records.push({type,ttl,data:answer.subarray(i+12,i+12+len)});i+=12+len;
  }
  assert.equal(i,answer.length);return {rcode:answer.readUInt16BE(2)&15,records};
}
test('default OFF; no bind',async()=>{
  assert.equal(compileFixedDns().answer(query(a,1)),null);
  assert.equal((await startFixedDns({enabled:false})).enabled,false);
});
test('approved exact two SRVs, A, AAAA NODATA, TXT; RD echo no RA',()=>{
  const dns=compileFixedDns(enable,approval());
  let q=query(srv,33,true), r=decode(dns.answer(q),q);
  assert.equal(r.records.length,2);assert.equal(r.rcode,0);
  for(const [i,x] of r.records.entries()){assert.equal(x.type,33);assert.equal(x.data.readUInt16BE(0),[7,13][i]);assert.equal(x.data.readUInt16BE(2),[11,17][i]);assert.equal(x.data.readUInt16BE(4),7844);
    assert.equal(x.data.subarray(6).toString().replace(/[\x00-\x1f]/g,'.').slice(1,-1),[a,b][i]);}
  q=query(a.toUpperCase(),1);r=decode(dns.answer(q),q);assert.deepEqual([...r.records[0].data],ips[0].split('.').map(Number));
  q=query(b,28);assert.deepEqual(decode(dns.answer(q),q),{rcode:0,records:[]});
  q=query(txt,16);assert.equal(decode(dns.answer(q),q).records[0].data.subarray(1).toString(),'synthetic-feature');
  assert.ok(dns.answer(q).readUInt16BE(2)&0x100);
});
test('unknown name/type, wrong mapping, recursion denied; optional TXT NODATA',()=>{
  const config=approval();config.txt=[];const dns=compileFixedDns(enable,config);
  for(const q of [query('other.invalid',1),query(a,5),query(a,255),query(txt,1),query(srv,1),query(a,16)]){
    assert.deepEqual(decode(dns.answer(q),q),{rcode:5,records:[]});
  }
  const q=query(txt,16);assert.deepEqual(decode(dns.answer(q),q),{rcode:0,records:[]});
});
test('malformed and overlong dropped; EDNS only empty v0',()=>{
  const dns=compileFixedDns(enable,approval());const q=query(a,1);
  const bad=[];
  for(let i=0;i<q.length;i++)bad.push(q.subarray(0,i));
  for(const [off,val] of [[2,0x8100],[2,0x0300],[4,2],[6,1],[8,1],[10,2],[12,0xc00c]]) {
    const x=Buffer.from(q);x.writeUInt16BE(val,off);bad.push(x);
  }
  const x=Buffer.from(q);x[x.length-1]=3;bad.push(x,Buffer.concat([q,Buffer.alloc(1)]),Buffer.alloc(513));
  for(const [off,val] of [[3,0],[5,1],[6,1],[7,128],[9,1]]){
    const e=query(a,1,true);e[e.length-11+off]=val;bad.push(e);
  }
  for(const packet of bad) assert.equal(dns.answer(packet),null);
});
test('immutable approved mapping, complete unique endpoint policy',()=>{
  const config=approval();const dns=compileFixedDns(enable,config);config.targets[0].addresses[0]='127.0.0.1';config.targets[0].priority=99;config.targets[0].weight=88;config.txt[0]='changed';
  const q=query(a,1);assert.deepEqual([...decode(dns.answer(q),q).records[0].data],ips[0].split('.').map(Number));
  const srvQ=query(srv,33);assert.equal(decode(dns.answer(srvQ),srvQ).records[0].data.readUInt16BE(0),7);assert.equal(decode(dns.answer(srvQ),srvQ).records[0].data.readUInt16BE(2),11);
  for(const change of [c=>delete c.targets[0].priority,c=>delete c.targets[0].weight,c=>c.targets[0].priority=-1,c=>c.targets[0].weight=65536,c=>c.targets[0].priority=1.5,c=>c.targets[0].weight='1',c=>c.targets[0].addresses[0]='127.0.0.1',c=>c.targets[0].addresses[0]=ips[1],
    c=>c.targets[0].addresses[0]='13.23.33.44',c=>c.targets[1].name=a,c=>c.targets.push(c.targets[0]),
    c=>c.endpointApproval.approvedResolverIPv4='13.2.3.4',c=>c.expiresAt=c.issuedAt+86400001,
    c=>c.ttl=301,c=>c.txt=['x','y'],c=>c.srvName='arbitrary.invalid']){
    const c=approval();change(c);assert.throws(()=>compileFixedDns(enable,c));
  }
  assert.throws(()=>compileFixedDns(enable,undefined));
  const bounds=approval();bounds.targets[0].priority=0;bounds.targets[0].weight=65535;
  const r=decode(compileFixedDns(enable,bounds).answer(srvQ),srvQ).records[0].data;assert.equal(r.readUInt16BE(0),0);assert.equal(r.readUInt16BE(2),65535);
});
test('expiry clamps TTL and permanently denies expired/rollback instance',()=>{
  const original=Date.now;let now=original();
  try{
    Date.now=()=>now; const c=approval();c.expiresAt=now+3000;const dns=compileFixedDns(enable,c),q=query(a,1);
    assert.equal(decode(dns.answer(q),q).records[0].ttl,3);
    now+=3000;assert.equal(dns.answer(q),null);now-=3000;assert.equal(dns.answer(q),null);
    const second=compileFixedDns(enable,approval());now-=1;assert.equal(second.answer(q),null);now+=1;assert.equal(second.answer(q),null);
  }finally{Date.now=original;}
});
test('actual loopback UDP only (isolated container opt-in)',{skip:process.env.FIXED_DNS_LOOPBACK_TEST!=='1'},async()=>{
  const server=await startFixedDns(enable,approval());const sock=createSocket('udp4');
  try {
    const q=query(a,1,true);
    const result=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('loopback timeout')),1500);
      sock.once('error',e=>{clearTimeout(timer);reject(e);});
      sock.once('message',(msg,peer)=>{clearTimeout(timer);assert.equal(peer.address,'127.0.0.1');assert.equal(peer.port,53);resolve(msg);});
      sock.send(q,53,'127.0.0.1');
    });
    assert.equal(decode(result,q).records.length,1);
  }finally{sock.close();await server.close();}
});
