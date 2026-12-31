import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-port.mjs";
import { createRoomTaskService } from "../../cloudflare-room/src/office-room-task-service.mjs";
import { createMemoryTransactionFixture } from "../../cloudflare-room/src/office-task-model.mjs";
import { createDotExecutionGate, createDotReportRecovery } from "../../cloudflare-room/src/office-room-recovery.mjs";
import { STEPS } from "../../cloudflare-room/test/support/runtime-client.mjs";
import { RUNTIME } from "../../cloudflare-room/test/support/runtime-settings.mjs";
import { createRuntimeMeeting } from "./meeting.mjs";
import { createRuntimeOfficePreview } from "./office-preview.mjs";

test("finite runtime preview reads actual meeting and task data through loopback", async t => {
  const sceneSvg = await readFile(process.env.OFFICE_PREVIEW_TEST_SCENE, "utf8");
  let online = true;
  const memory = createMemoryTransactionFixture();
  const storage = { transaction(work) {
    if (!online) throw new Error("Synthetic backend unavailable");
    return memory.transaction(work);
  } };
  const openStore = scope => createRoomStoragePort({ ...scope, storage });
  const scope = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" };
  const now = Date.now;
  const options = { ...scope, openStore, enabled: true, now };
  const task = createRoomTaskService({ ...options, limits: RUNTIME.taskLimits });
  const grants = {};
  for (const [seat, grantRef] of [[null, "grant-syn-preview"], ["dot", "grant-syn-dot"], ["claude", "grant-syn-claude"]]) {
    grants[seat ?? "operator"] = await task.putGrant({ grantRef, seat, kind: seat ? "agent" : "operator", expiresAt: now() + 30000 });
  }
  const meeting = await createRuntimeMeeting({ openStore });
  t.after(() => meeting.close());
  const snapshot = await meeting.previewSnapshot({ openStore, taskId: "t", operatorGrantRef: grants.operator.grantRef });
  const preview = createRuntimeOfficePreview({ snapshot, scope, sceneSvg });
  t.after(() => preview.close());
  const signal = AbortSignal.timeout(12000);
  const mcpUrl = await meeting.start();
  await preview.start();
  const instance = await preview.initial(signal);
  for (const [seat, input] of STEPS) await task.write(grants[seat], input);
  const worker = { ...options, grantRef: grants.dot.grantRef, recipient: "dot", limits: { batchSize: 10 } };
  await createDotReportRecovery(worker).reconcile();
  await createDotExecutionGate(worker).prepare();
  await meeting.smoke(mcpUrl, signal);
  await preview.completed(signal, instance);
  online = false;
  await preview.unavailable(signal);
  online = true;
  await preview.completed(signal, instance);
  await task.revokeGrant({ grantRef: grants.operator.grantRef });
  await preview.unavailable(signal);
  await preview.close();
  await assert.rejects(preview.completed(signal, instance), error => error.cause?.code === "ECONNREFUSED");
});
