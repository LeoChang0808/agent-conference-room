// Test only: synthetic identities for both rooms and their grants.
import { createOfficeRoomTaskPgFixture, createSyntheticRoomContextSource } from "../../src/office-room-task-pg-fixture.mjs";
import { RUNTIME } from "./runtime-settings.mjs";

export async function identities(pool, now) {
  const contexts = createSyntheticRoomContextSource(), tokens = new Map(), rooms = {};
  for (const room of ["a", "b"]) {
    const setup = createOfficeRoomTaskPgFixture({ pool, environment: "test", officeId: "office-syn-a",
      roomId: "room-syn-" + room, now, limits: RUNTIME.taskLimits, enabled: true });
    rooms[room] = setup;
    for (const seat of ["dot", "claude"]) {
      const principal = await setup.putGrant({ grantRef: "grant-syn-" + seat, kind: "agent", seat, expiresAt: now() + 3600000 });
      tokens.set(`Bearer synthetic-${seat}-${room}`, contexts.issue(principal));
    }
  }
  return { rooms, contexts, resolveContext: value => tokens.get(value) };
}
