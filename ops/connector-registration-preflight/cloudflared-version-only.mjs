// No registration command or token affordance. This entrypoint is OFF by default and only
// exercises the exact already-approved cached cloudflared binary with --version, offline.
import assert from "node:assert/strict";
import {runBoundedChild} from "./bounded-child.mjs";
if(process.env.AI_OFFICE_CLOUDFLARED_VERSION_TEST!=="true"){
 console.log("cloudflared_version_only_disabled");process.exit(0);
}
assert.equal(process.argv.length,2);
const result=await runBoundedChild({file:"/usr/local/bin/cloudflared",args:["--version"],durationMs:2200,expiresAt:Date.now()+6000});
assert.equal(result.code,0);assert.equal(result.reason,"child_exit");console.log(JSON.stringify(result));
