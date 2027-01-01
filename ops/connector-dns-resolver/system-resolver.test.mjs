// Opt-in only in a disposable network-none container with exact read-only
// resolv.conf. No Go/cloudflared binary, provider endpoint, token or external DNS.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {getServers,promises as dns} from 'node:dns';
import {startFixedDns} from './resolver.mjs';
const a='region1.synthetic.invalid',b='region2.synthetic.invalid';
const srv='_v2-origintunneld._tcp.synthetic.invalid', txt='features.synthetic.invalid';
const ips=['11.22.33.44','12.23.34.45'];

test('actual system file + libc lookup + c-ares SRV in isolated test namespace',
  {skip:process.env.FIXED_DNS_SYSTEM_TEST!=='1'}, async()=>{
    assert.equal(await readFile('/etc/resolv.conf','utf8'),'nameserver 127.0.0.1\n');
    assert.deepEqual(getServers(),['127.0.0.1']);
    const mount= (await readFile('/proc/self/mountinfo','utf8')).split('\n')
      .map(line=>line.split(' ')).find(parts=>parts[4]==='/etc/resolv.conf');
    assert.ok(mount && mount[5].split(',').includes('ro'),'must be an actual read-only mount');
    const now=Date.now();
    const server=await startFixedDns({enabled:true},{issuedAt:now-1000,expiresAt:now+60000,ttl:30,
      srvName:srv,targets:[{name:a,priority:7,weight:11,addresses:[ips[0]]},{name:b,priority:13,weight:17,addresses:[ips[1]]}],txtName:txt,
      txt:['synthetic-feature'],endpointApproval:{approvedQuicEndpoints:ips,approvedResolverIPv4:null,
        hostIPv4:['192.168.1.2'],gatewayIPv4:['192.168.1.1'],lanCIDRs:['192.168.1.0/24'],localCIDRs:['172.20.0.0/16']}});
    try {
      const result=await dns.resolveSrv(srv);
      assert.equal(result.length,2);
      assert.deepEqual(result.map(x=>x.name).sort(),[a,b]);
      assert.deepEqual(result.sort((x,y)=>x.name.localeCompare(y.name)),[{name:a,port:7844,priority:7,weight:11},{name:b,port:7844,priority:13,weight:17}]);
      assert.deepEqual(await dns.resolve4(a),[ips[0]]);
      assert.deepEqual(await dns.lookup(b,{all:true}),[{address:ips[1],family:4}]);
      await assert.rejects(dns.resolve6(a),{code:'ENODATA'});
      assert.deepEqual(await dns.resolveTxt(txt),[['synthetic-feature']]);
      await assert.rejects(dns.resolve4('unknown.synthetic.invalid'),{code:'EREFUSED'});
    } finally {await server.close();}
});
