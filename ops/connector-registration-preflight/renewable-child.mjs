// Source-only bounded child helper. Existing one-time 300s helper remains
// untouched. Only a reviewed trusted entrypoint selects binary and fixed argv.
import {spawn} from 'node:child_process';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';

export async function runRenewableChild({lease,readLease,file,args,stdio='ignore'}){
  assert.ok(typeof file==='string'&&file.startsWith('/')&&Array.isArray(args)&&args.every(x=>typeof x==='string'));
  assert.ok(typeof readLease==='function');
  lease.status(750);
  const started=performance.now(), child=spawn(file,args,{stdio,shell:false,env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:'/tmp'}});
  let reason='child_exit',fault=null,stopping=false,forced=false,timer;
  const stop=why=>{if(stopping)return;stopping=true;reason=why;lease.stop();child.kill('SIGTERM');
    timer=setTimeout(()=>{forced=true;child.kill('SIGKILL');},400);};
  const check=()=>{if(stopping)return;let raw;try{raw=readLease();}catch{fault='lease_read';stop('lease_refused_or_expired');return;}
    try{lease.renew(raw);lease.status(750);}catch{fault='lease_validation_or_expiry';stop('lease_refused_or_expired');}};
  const watch=setInterval(check,100);
  const term=()=>stop('parent_signal');
  process.once('SIGTERM',term);process.once('SIGINT',term);
  let result;
  try{result=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});}
  finally{clearInterval(watch);clearTimeout(timer);process.removeListener('SIGTERM',term);process.removeListener('SIGINT',term);lease.stop();}
  return Object.freeze({reason,fault,forced,...result,elapsedMs:Math.round(performance.now()-started)});
}
