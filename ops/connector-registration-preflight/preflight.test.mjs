import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectRegistrationProposal,calculateDnsReviewDigest,PINNED_IMAGE,RESOLVER_TEXT} from './preflight.mjs';
import {renderEgressPolicy} from '../connector-egress-policy/render.mjs';
// Invented public-shaped addresses, .invalid hostnames; no sockets or real endpoints.
function fixture(){
  const now=Date.now(),ips=['11.22.33.44','12.23.34.45'];
  const dnsApproval={issuedAt:now-2000,expiresAt:now+600000,ttl:30,
    srvName:'_v2-origintunneld._tcp.synthetic.invalid',
    targets:[{name:'region1.synthetic.invalid',priority:7,weight:11,addresses:[ips[0]]},{name:'region2.synthetic.invalid',priority:13,weight:17,addresses:[ips[1]]}],
    txtName:'features.synthetic.invalid',txt:[],endpointApproval:{approvedQuicEndpoints:ips,
      approvedResolverIPv4:null,hostIPv4:['192.168.1.2'],gatewayIPv4:['192.168.1.1'],
      lanCIDRs:['192.168.1.0/24'],localCIDRs:['172.20.0.0/16']}};
  const approval={scope:'outbound-registration-only',issuedAt:now-1000,expiresAt:now+240000,durationSeconds:120,
    expectedDnsSha256:calculateDnsReviewDigest(dnsApproval),
    expectedPolicySha256:renderEgressPolicy({enabled:true,quicEndpoints:ips,resolverIPv4:null},dnsApproval.endpointApproval).sha256,dnsApproval};
  const proposal={enabled:true,durationSeconds:120,scope:'outbound-registration-only',image:PINNED_IMAGE,
    protocol:'quic',edgeIpVersion:4,autoUpdate:false,metrics:'127.0.0.1:20241',resolvConf:RESOLVER_TEXT,
    resolvConfReadOnly:true,tokenMountReadOnly:true,publicRoute:false,workerRoute:false,vpcService:false,
    hostNetwork:false,publishedPorts:false,remoteResolver:false,tcpFallback:false,rootFsReadOnly:true,
    connectorCapabilities:false,prechecksEnabled:true};
  return {proposal,approval};
}
const run=f=>inspectRegistrationProposal(f.proposal,f.approval);
test('OFF by default, no approval/extra field accepted',()=>{
  assert.equal(inspectRegistrationProposal().enabled,false);assert.equal(inspectRegistrationProposal({enabled:false}).reviewable,false);
  const f=fixture();assert.throws(()=>inspectRegistrationProposal(f.proposal));
  f.proposal.token='fictional';assert.throws(()=>run(f));
});
test('review digests and exact short approved scope, never live ready',()=>{
  const f=fixture(),p=run(f);
  assert.equal(p.reviewable,true);assert.equal(p.liveReady,false);assert.ok(Object.isFrozen(p));
  assert.equal(p.policySha256,f.approval.expectedPolicySha256);
  assert.equal(p.dnsSha256,f.approval.expectedDnsSha256);
  assert.equal(p.resolvConfSha256,'388b5f50173389e3c7648e1c2180883dd1c27ae7739f7b9f9de82b293f3a3b6f');
  assert.doesNotMatch(JSON.stringify(p),/synthetic\.invalid|11\.22\.33\.44|token|command/);
});
test('every exact immutable option rejects fallback or ingress',()=>{
  for(const [key,value] of Object.entries({scope:'public',image:'latest',protocol:'auto',edgeIpVersion:6,autoUpdate:true,
    metrics:'0.0.0.0:20241',resolvConf:'nameserver 127.0.0.1\nnameserver 127.0.0.11\n',
    resolvConfReadOnly:false,tokenMountReadOnly:false,publicRoute:true,workerRoute:true,vpcService:true,hostNetwork:true,
    publishedPorts:true,remoteResolver:true,tcpFallback:true,rootFsReadOnly:false,connectorCapabilities:true,prechecksEnabled:false})){
    const f=fixture();f.proposal[key]=value;assert.throws(()=>run(f),{reason:'proposal_scope'},key);
  }
});
test('DNS records and endpoint digests both pinned; change and mismatches rejected',()=>{
  let f=fixture();f.approval.dnsApproval.txt=['changed'];
  assert.throws(()=>run(f),{reason:'dns_digest'});
  for(const k of ['priority','weight']){f=fixture();f.approval.dnsApproval.targets[0][k]++;assert.notEqual(calculateDnsReviewDigest(f.approval.dnsApproval),f.approval.expectedDnsSha256);assert.throws(()=>run(f),{reason:'dns_digest'});}
  f=fixture();f.approval.expectedPolicySha256='0'.repeat(64);assert.throws(()=>run(f),{reason:'policy_digest'});
  f=fixture();f.approval.dnsApproval.endpointApproval.hostIPv4.push('11.22.33.44');assert.throws(()=>run(f));
  f=fixture();f.approval.dnsApproval.expiresAt=f.approval.expiresAt-1;
  f.approval.expectedDnsSha256=calculateDnsReviewDigest(f.approval.dnsApproval);
  assert.throws(()=>run(f),{reason:'dns_window'});
});
test('expiry, excessive approval or duration, mismatch all deny',()=>{
  for(const change of [f=>f.approval.expiresAt=Date.now()-1,
    f=>f.approval.expiresAt=f.approval.issuedAt+300001,
    f=>f.approval.issuedAt=Date.now()+1000,f=>f.proposal.durationSeconds=121,
    f=>f.proposal.durationSeconds=f.approval.durationSeconds=301,
    f=>f.proposal.durationSeconds=f.approval.durationSeconds=241]){
    const f=fixture();change(f);assert.throws(()=>run(f),{reason:'approval_window'});
  }
});
