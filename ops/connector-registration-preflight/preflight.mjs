// Pure owner-reviewed outbound-only proposal validation. No filesystem, spawn,
// sockets, token input, runtime wiring, network, approval issuance, or launch.
import {createHash} from 'node:crypto';
import {compileFixedDns} from '../connector-dns-resolver/resolver.mjs';
import {renderEgressPolicy} from '../connector-egress-policy/render.mjs';

export const PINNED_IMAGE='sha256:9279d09c5f587cdbab2ae8caceb5ea6a9b887e003973d8af2056177e51ff5640';
export const RESOLVER_TEXT='nameserver 127.0.0.1\n';
export const MAX_SECONDS=300;
const digest=text=>createHash('sha256').update(text).digest('hex');
const SHA=/^[0-9a-f]{64}$/;
const OFF=Object.freeze({enabled:false,reviewable:false,liveReady:false});
const fail=reason=>{throw Object.assign(new Error('E_REGISTRATION_PREFLIGHT'),{code:'E_REGISTRATION_PREFLIGHT',reason});};
const shape=(x,keys)=>x&&Object.getPrototypeOf(x)===Object.prototype&&Reflect.ownKeys(x).length===keys.length&&
  keys.every(k=>{const d=Object.getOwnPropertyDescriptor(x,k);return d&&'value' in d&&d.enumerable;});
const canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':
  value!==null&&typeof value==='object'?'{' + Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}':
  JSON.stringify(value);

const REQUIRED=Object.freeze({
  scope:'outbound-registration-only',image:PINNED_IMAGE,protocol:'quic',edgeIpVersion:4,
  autoUpdate:false,metrics:'127.0.0.1:20241',resolvConf:RESOLVER_TEXT,resolvConfReadOnly:true,
  tokenMountReadOnly:true,publicRoute:false,workerRoute:false,vpcService:false,
  hostNetwork:false,publishedPorts:false,remoteResolver:false,tcpFallback:false,
  rootFsReadOnly:true,connectorCapabilities:false,prechecksEnabled:true,
});

// The approval is a separate trusted owner snapshot, not an HTTP payload. This
// helper does not authenticate the owner's identity; the future launcher must.
export function inspectRegistrationProposal(proposal,approval) {
  if(proposal===undefined||(shape(proposal,['enabled'])&&proposal.enabled===false))return OFF;
  if(!shape(proposal,['enabled','durationSeconds',...Object.keys(REQUIRED)])||proposal.enabled!==true||
    Object.entries(REQUIRED).some(([k,v])=>proposal[k]!==v))fail('proposal_scope');
  if(!shape(approval,['scope','issuedAt','expiresAt','durationSeconds','expectedPolicySha256','expectedDnsSha256','dnsApproval'])||
    approval.scope!==REQUIRED.scope||typeof approval.expectedPolicySha256!=='string'||typeof approval.expectedDnsSha256!=='string'||
    !SHA.test(approval.expectedPolicySha256)||!SHA.test(approval.expectedDnsSha256))fail('approval_shape');
  const now=Date.now(),{issuedAt,expiresAt,durationSeconds,dnsApproval}=approval;
  if(!Number.isSafeInteger(issuedAt)||!Number.isSafeInteger(expiresAt)||issuedAt>now||expiresAt<=now||
    expiresAt-issuedAt>MAX_SECONDS*1000||!Number.isSafeInteger(durationSeconds)||durationSeconds<1||
    durationSeconds>MAX_SECONDS||proposal.durationSeconds!==durationSeconds||
    now+durationSeconds*1000>expiresAt)fail('approval_window');
  compileFixedDns({enabled:true},dnsApproval); // validates exact mapping, TTL and egress approval.
  if(dnsApproval.issuedAt>issuedAt||dnsApproval.expiresAt<expiresAt)fail('dns_window');
  const dnsSha256=digest(canonical(dnsApproval));
  if(dnsSha256!==approval.expectedDnsSha256)fail('dns_digest');
  const policy=renderEgressPolicy({enabled:true,
    quicEndpoints:dnsApproval.targets.flatMap(t=>[...t.addresses]),resolverIPv4:null},dnsApproval.endpointApproval);
  if(policy.sha256!==approval.expectedPolicySha256)fail('policy_digest');
  const finished=Date.now();
  if(finished<now||finished+durationSeconds*1000>expiresAt)fail('approval_window_elapsed');
  // Only review metadata, not DNS contents, endpoints, command, token or runnable launch.
  return Object.freeze({enabled:true,reviewable:true,liveReady:false,
    scope:REQUIRED.scope,image:PINNED_IMAGE,expiresAt,durationSeconds,
    policySha256:policy.sha256,dnsSha256,resolvConfSha256:digest(RESOLVER_TEXT)});
}

// Pure review candidate digest, not approval. Owner must compare/review the
// actual exact DNS snapshot and rendered policy independently before authorizing.
export function calculateDnsReviewDigest(dnsApproval) {
  compileFixedDns({enabled:true},dnsApproval);
  return digest(canonical(dnsApproval));
}
