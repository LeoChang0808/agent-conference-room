// Synthetic bridge from the authorization fixture to the S1 task model. In-memory,
// default off, imported by no Worker.
//
// S1 and its storage keys have no roomId. Each bridge therefore owns a private
// store for exactly one synthetic room and never accepts one from a caller.
import {createOfficeAuthFixture} from "./office-auth-fixture.mjs";
import {createMemoryTransactionFixture,createOfficeTaskModel} from "./office-task-model.mjs";

export function createOfficeAuthTaskFixture({environment,officeId,roomId,registry,contexts,now,limits,enabled=false}={}){
 if(environment!=="test"||!String(officeId).startsWith("office-syn-")||!String(roomId).startsWith("room-syn-"))
  throw new TypeError("Only an explicit synthetic test room can be bridged");
 const gate=createOfficeAuthFixture({environment,officeId,roomId,registry,contexts,now,enabled});
 const memory=createMemoryTransactionFixture(),grantKeys=`office:v1:${environment}:${officeId}:grant:`;

 // S1 looks its grant up inside its transaction. Answering from the registry there
 // means a revocation that lands after admission still stops the operation.
 function liveGrant(grantRef){
  const g=registry.get(grantRef);
  if(!g||g.environment!==environment||g.officeId!==officeId||g.roomId!==roomId)return undefined;
  return {kind:g.kind,seat:g.seat,expiresAt:g.expiresAt,revoked:g.revoked!==false};
 }
 const store={transaction:work=>memory.transaction(tx=>work({
  get:async key=>key.startsWith(grantKeys)?liveGrant(key.slice(grantKeys.length)):tx.get(key),
  put:(key,value)=>tx.put(key,value)
 }))};
 const model=createOfficeTaskModel({environment,officeId,store,now,limits,rateGate:null,staleAfterMs:null,enabled});

 const bridge=operation=>async(context,input)=>{
  const {actor,request}=gate.admit(context,operation,input);
  return model[operation]({environment,officeId,...actor},request);
 };
 return Object.freeze({
  ...Object.fromEntries(["write","readTask","readEvent","readInbox","ackInbox"].map(name=>[name,bridge(name)])),
  snapshot:()=>memory.snapshot() // Test inspection only.
 });
}
