# Native lease scope launch integration (default OFF)

The outer operator launcher remains responsible for one separately approved
session, exact source revision, fresh six authoritative records and guard
manifest/readback, explicit cutoff, exact trusted public hostname/PKI and
corrected Token mount, dedicated network/holder, existing public Edge socket
relay, and Worker/VPC control plane. This source module intentionally has no
private hostname, local credential path, account, public route or secret.
It does not start anything when executed directly. No automatic retries.

## Integration point in existing reviewed outer launcher
Keep the existing outer script's owner configuration, official evidence checks,
network creation, exact guard install/readback, relay creation/readback and
signed local bootstrap files. Replace ONLY the former mutable host bind
connector-create/producer/watchdog/start/supervision block with:

```js
const {runNativeScope,NATIVE_SCOPE_IMAGES}=await import(
  SRC+'/ops/connector-registration-preflight/native-scope-launcher.mjs');
const result=await runNativeScope({
  label,user,networkId:net,holderId:h,relayId:r,
  inventory:{gateway,ip:holderIp,subnet},
  images:NATIVE_SCOPE_IMAGES,
  mounts:{resolv,token:c.tokenFile,relay:relayMounts},
  relayEntrypoint:['node'],
  relayCmd:['ops/connector-edge/https-relay.mjs'],
  sessionRaw,firstRaw:first,
  guardReadback:guarded,inventorySha,
  approvedUntilMs:deadline,
  runDir,leaseDir,evidenceDir,watchDir,
  sourceRoot:SRC,sourceRevision:REV
},{
  enable:explicitlyApprovedRelease===true,
  stopRequested:()=>requestedStop||existsSync(stopPath),
  onStarted:()=>console.log('native connector started; external readback required')
});
```

For `--dry-run`, do not create holder, network, volume, relay or any credential
files; the synthetic fixture can exercise `runNativeScope` with no enable.
For actual execution, `SRC` must be clean pinned reviewed source containing
this module and all accepted host/reader/producer/watchdog source, and writer
image digest is fixed; the immutable reviewed connector, relay and holder
images are also fixed: connector `sha256:43cd1829dc5741e21a0deae1a7fa4492ddcb635c5465b7f4e0cd9890398a07aa` is the renewable-registration entrypoint (not the one-shot image), and relay `sha256:3da885c52512cc584bcfee2a3b89f3e22145f7d0fb02d70593b368952bb98759` includes the corrected OAuth path. The outer launcher must retain owner-only configuration,
credential metadata checks and exact guard scope verification **before** this
module; no private data is emitted by the module. Pass actual approved relay
mounts, including only the public Edge socket, never the direct Dot socket.

Keep outer cleanup for any failure before module integration, and verify
`result.cleaned` after it returns; do not launch a replacement automatically.
The module takes responsibility for the unique named lease volume, writer,
connector and passed exact-labelled holder/relay/network after its preflight.
The old host lease directory becomes immutable bootstrap only; no atomic host
writes during operation. Producer publishes through the dedicated network-none
writer, then actual Linux readback. Watchdog must be armed before connector
start. The independent watchdog stops and verifies exact cleanup after writer,
producer or parent death or lease/scope refusal; no existing DB volume is
removed. A parent death before watchdog arming cannot start external connector;
outer setup cleanup still requires operator inspection if the entire host
process is forcibly killed before this interlock.

The `started.json` marker means process running only, not authenticated provider,
Tunnel Healthy or endpoint acceptance. Keep Worker disabled until root verifies
real transport and authorized endpoint readback; on any failure/stop root must
disable/revoke the corresponding control-plane scope. No automatic cloud
operation here. Absolute original user-approved cutoff is never extended.

## Offline synthetic validation
```sh
node ops/connector-registration-preflight/native-scope-launcher.mjs
node --test ops/connector-registration-preflight/native-scope-launcher.test.mjs
```

The direct CLI prints `native_scope_launcher_default_off`; tests use fictional
paths/IDs, injected no-I/O/mock Docker adapter, and local temporary owner-only
bootstrap files. They do not run Docker, make DNS calls, read real Token/PKI,
or launch a connector/Worker. Existing native volume integration proof remains
separate; this launcher has not yet been exercised with a real provider.
