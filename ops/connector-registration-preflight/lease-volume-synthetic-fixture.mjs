import {createHash} from 'node:crypto';
import {reviewedExpectedKernel} from '../connector-egress-policy/reviewed-synthetic-fixture.mjs';
import {buildLeaseEnvelope,reviewObservation,recordQueries} from './renewable-producer.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
export function fixture(start=Date.now()){
 const deadline=start+120000,sessionId='d'.repeat(32),authority='synthetic.invalid',ips=['11.22.33.44','12.23.34.45'];
 const dns={issuedAt:start,expiresAt:start+60000,ttl:30,srvName:'_v2-origintunneld._tcp.synthetic.invalid',targets:[{name:'region1.synthetic.invalid',priority:7,weight:11,addresses:[ips[0]]},{name:'region2.synthetic.invalid',priority:13,weight:17,addresses:[ips[1]]}],txtName:'features.synthetic.invalid',txt:['synthetic'],endpointApproval:{approvedQuicEndpoints:ips,approvedResolverIPv4:null,hostIPv4:['192.168.1.2','13.24.35.46'],gatewayIPv4:['192.168.1.1'],lanCIDRs:['192.168.1.0/24','13.24.35.0/24'],localCIDRs:['172.20.0.0/16']}};
 const vals=[['7 11 7844 region1.synthetic.invalid.','13 17 7844 region2.synthetic.invalid.'],[ips[0]],[ips[1]],['2001:db8::1'],['2001:db8::2'],['"synthetic"']];
 const raws=recordQueries(dns).map(([n,t],i)=>';; ->>HEADER<<- opcode: QUERY, status: NOERROR, id:1\n;; flags: qr aa; QUERY: 1, ANSWER: '+vals[i].length+', AUTHORITY: 0, ADDITIONAL: 1\n'+vals[i].map(v=>n+'. 60 IN '+t+' '+v).join('\n')+'\n;; SERVER: '+authority+'#53('+authority+')\n');
 const initial=reviewObservation({raws,dns,authority,observedAt:start}),baseManifest=JSON.stringify({schema:'ai-office-guard-validation.v1',dnsApproval:dns,expectedKernel:reviewedExpectedKernel()});
 const next=(sequence,observedAt=Date.now())=>buildLeaseEnvelope({sessionId,sequence,baseManifest,evidence:reviewObservation({raws,dns,authority,observedAt}),deadlineAt:deadline,expectedRecordSetSha256:initial.recordSetSha256});
 const first=next(1,start),pins=JSON.parse(first).pins;
 const session=JSON.stringify({schema:'ai-office-renewable-session.v1',sessionId,issuedAt:start,deadlineAt:deadline,authority,recordSetSha256:initial.recordSetSha256,initialEnvelopeSha256:sha(first),policySha256:pins.policy,kernelSha256:pins.kernel});
 return {first,session,sessionSha:sha(session),next,sha,start};
}
