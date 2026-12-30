// Explicit deployment profiles. Missing marker is legacy Test only.
export function deploymentEnvironment(e){
 const profile=e.ENVIRONMENT??'test';
 if(!['test','production'].includes(profile))throw Error('Invalid environment');
 return profile;
}
export function environmentView(e,kind){
 const profile=deploymentEnvironment(e),issuer=kind==='auth'?e.ISSUER:e.AUTH_SERVER_URL;
 return {environment:profile,kind,issuer,resource:e.MCP_SERVER_URL};
}
export function compatiblePrincipal(e,p){
 const profile=deploymentEnvironment(e);
 return profile==='test'?(p?.environment===undefined||p?.environment==='test'):p?.environment==='production';
}
