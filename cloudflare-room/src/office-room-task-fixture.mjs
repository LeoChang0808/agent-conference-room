// Synthetic S2 bridge: the S1 task model over one v2 room partition. Default off,
// test only, imported by no Worker. The server picks the partition and builds the
// principal; neither may come from request data. Nothing here touches office:v1.

import { createOfficeTaskModel } from "./office-task-model.mjs";
import { createOfficeRoomStorageFixture } from "./office-room-storage-fixture.mjs";

export function createOfficeRoomTaskFixture({ storage, environment, officeId, roomId, now, limits, enabled = false } = {}) {
  const store = createOfficeRoomStorageFixture({ storage, environment, officeId, roomId, enabled });
  const model = createOfficeTaskModel({
    contract: "room-v2", environment, officeId, roomId, store, now, limits,
    rateGate: null, staleAfterMs: null, enabled,
  });
  // Record keys are built from IDs, so their length needs the same cap as the room's.
  if (!(limits.maxIdLength <= 128)) throw new TypeError("maxIdLength must be at most 128 for the room partition");

  return Object.freeze({
    ...model,
    /** Test setup only: stores a synthetic grant and returns the matching principal. */
    async putGrant({ grantRef, kind, seat, expiresAt }) {
      await store.transaction(async tx => {
        // Never replaced, so setup cannot bring a revoked grant back.
        if (await tx.get("grant:" + grantRef)) throw new TypeError("This grant already exists in the room");
        await tx.put("grant:" + grantRef, { kind, seat, expiresAt, revoked: false });
      });
      return { environment, officeId, roomId, grantRef, kind, seat };
    },
    /** Test setup only. Commits in this room's transaction order, so writes are either before or after it. */
    async revokeGrant({ grantRef }) {
      await store.transaction(async tx => {
        const grant = await tx.get("grant:" + grantRef);
        if (!grant) throw new TypeError("No such grant in this room");
        await tx.put("grant:" + grantRef, { ...grant, revoked: true });
      });
    },
  });
}
