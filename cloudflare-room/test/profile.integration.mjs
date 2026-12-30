import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import assert from 'node:assert/strict';
import {dirname} from 'node:path';
const bundle=process.env.TEST_MCP_BUNDLE||'/tmp/tri-mcp-check/mcp.js';
const testUrl='http://localhost:8791/mcp',prodUrl='http://localhost:8792/mcp';
const testSecret='mock-test-only-operator-secret-123456789',prodSecret='mock-prod-only-operator-secret-987654321';
const now=Date.now();
function runtime(profile,url,auth,secret){
 const mock=`import {WorkerEntrypoint} from 'cloudflare:workers';
 export default class MockAuth extends WorkerEntrypoint {async validateToken(resource,token){
 const claims={legacy:{},test:{environment:'test'},prod:{environment:'production'}}[token];if(!claims)return null;
 return {audience:resource,scope:['room:read','room:submit'],clientId:'mock-client',userId:'123',expiresAt:Math.floor(Date.now()/1000)+900,props:{seat:'dot',userId:'123',grantId:'00000000-0000-0000-0000-000000000001',approvedAt:${now},...claims}};}}`;
 const bindings={ENVIRONMENT:profile,MCP_SERVER_URL:url,AUTH_SERVER_URL:auth,[profile==='production'?'PROD_OPERATOR_SECRET':'OPERATOR_SECRET']:secret};
 return new Miniflare(convertV4MiniflareOptions({workers:[{name:'mcp-'+profile,modules:true,rootPath:dirname(bundle),scriptPath:bundle,compatibilityDate:'2026-12-30',compatibilityFlags:['nodejs_compat'],bindings,serviceBindings:{AUTH_SERVER:'auth-'+profile},durableObjects:{ROOM:{className:'Room',useSQLite:true}}},{name:'auth-'+profile,modules:true,script:mock,compatibilityDate:'2026-12-30'}]}));
}
const test=runtime('test',testUrl,'http://localhost:8781',testSecret),prod=runtime('production',prodUrl,'http://localhost:8782',prodSecret);
async function op(mf,url,secret,action,profile){const h={Authorization:'Bearer '+secret,'Content-Type':'application/json'};if(profile)h['X-Tri-Room-Environment']=profile;const r=await mf.dispatchFetch(url.replace('/mcp','/operator'),{method:'POST',headers:h,body:JSON.stringify({action})});return [r.status,await r.json()]}
async function rpc(mf,url,token,method='tools/list',params={}){const r=await mf.dispatchFetch(url,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});return [r.status,await r.text()]}
try {
 const tm=await (await test.dispatchFetch(testUrl.replace('/mcp','/environment'))).json(),pm=await (await prod.dispatchFetch(prodUrl.replace('/mcp','/environment'))).json();
 assert.equal(tm.environment,'test');assert.equal(pm.environment,'production');assert.notEqual(tm.issuer,pm.issuer);assert.notEqual(tm.resource,pm.resource);
 assert.equal((await op(prod,prodUrl,testSecret,'status','production'))[0],403);assert.equal((await op(test,testUrl,prodSecret,'status','test'))[0],403);
 assert.equal((await op(prod,prodUrl,prodSecret,'status'))[0],403);assert.equal((await op(prod,prodUrl,prodSecret,'status','test'))[0],403);assert.equal((await op(test,testUrl,testSecret,'status','production'))[0],403);
 assert.equal((await rpc(test,testUrl,'legacy'))[0],200);assert.equal((await rpc(test,testUrl,'test'))[0],200);assert.equal((await rpc(test,testUrl,'prod'))[0],403);
 assert.equal((await rpc(prod,prodUrl,'legacy'))[0],403);assert.equal((await rpc(prod,prodUrl,'test'))[0],403);assert.equal((await rpc(prod,prodUrl,'prod'))[0],200);
 let r=await op(test,testUrl,testSecret,'open','test');assert.equal(r[0],200);r=await op(prod,prodUrl,prodSecret,'status','production');assert.equal(r[0],200);assert.equal(r[1].environment,'production');assert.equal(r[1].open,false);assert.deepEqual(r[1].counts,{proposal:0,review:0,revision:0});
 r=await op(prod,prodUrl,prodSecret,'open','production');assert.equal(r[0],200);r=await op(test,testUrl,testSecret,'close','test');assert.equal(r[0],200);r=await op(prod,prodUrl,prodSecret,'status','production');assert.equal(r[1].open,true);assert.equal(r[1].phase,'proposal');
 console.log('Independent Miniflare Test/Production Workers + DOs: unauthenticated profile proofs, distinct issuer/resource, wrong environment/operator/claims rejected, legacy Test compatible, storage isolated PASS');
} finally {await test.dispose();await prod.dispose()}
