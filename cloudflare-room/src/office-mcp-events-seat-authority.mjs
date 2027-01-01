// Package I: the core side's bearer-free delivery authority for MCP Events. It
// answers, for one server-selected tenant and real-seat Test room, whether Dot's
// seat holds a valid credential and grant right now, when the earlier of the two
// expires, and an opaque seat binding that changes whenever Dot's credential is
// reissued (its epoch) or its grant is replaced. Subscriptions store the binding
// they were made under, so rotating or revoking Dot's credential ends them.
//
// Default off, imported by no runtime. Reads the P1 seat records through the
// exported testSeatRecords helper and the same external checkpoint fence as the
// P1 gate; writes nothing; returns no bearer, digest, grant reference or epoch.

import { createHash } from "node:crypto";
import { testSeatRecords } from "./office-room-seat-credential.mjs";
import { TENANT, ownerKey } from "./office-mcp-events.mjs";

const INACTIVE = Object.freeze({ active: false });

/** sb_ + 32 base64url characters, derived from the seat's credential epoch and grant; it reveals neither. */
const bindingOf = ({ tenant, officeId, roomId, epoch, grantRef }) => "sb_" + createHash("sha256")
  .update(["office-mcp-events.seat-binding.v1", tenant, officeId, roomId, "dot", String(epoch), grantRef].join("\u0000"))
  .digest("base64url").slice(0, 32);

/**
 * createEventsSeatAuthority({ enabled, openStore, checkpoint, tenant, environment, officeId, roomId, now })
 *   -> { current({ owner }) -> { active: true, expiresAt, binding } | { active: false } }
 *
 * Any doubt is "not active": another owner, the feature off, a checkpoint that does not name the room's
 * committed generation, no active Dot credential, a revoked or expired credential, an epoch that is not the
 * active one, a missing, revoked, expired or foreign grant, or damaged records.
 */
export function createEventsSeatAuthority({ enabled = false, openStore, checkpoint, tenant, environment, officeId, roomId, now } = {}) {
  if (typeof openStore !== "function" || typeof checkpoint?.read !== "function" || typeof now !== "function") {
    throw new TypeError("A room store, the seat checkpoint and a clock are required");
  }
  if (typeof tenant !== "string" || !TENANT.test(tenant) || environment !== "test" ||
    !/^office-test-[a-z0-9-]{1,48}$/.test(officeId ?? "") || !/^room-test-[a-z0-9-]{1,48}$/.test(roomId ?? "")) {
    throw new TypeError("A server-selected tenant and real-seat Test room are required");
  }
  const owner = ownerKey({ tenant, environment, officeId, roomId });
  const room = testSeatRecords({ officeId, roomId });
  const store = openStore({ environment, officeId, roomId, enabled });

  async function current({ owner: asked } = {}) {
    if (enabled !== true || asked !== owner) return INACTIVE;
    try {
      return await store.transaction(async tx => {
        const stored = await room.generation(tx);
        const mark = await checkpoint.read();
        if (stored === undefined || mark?.state !== "committed" || mark.generation !== stored) return INACTIVE;
        const active = await room.active(tx, "dot");
        if (!active) return INACTIVE;
        const credential = await room.credential(tx, active.digest);
        const at = now();
        if (!credential || credential.revoked || credential.seat !== "dot" || credential.epoch !== active.epoch ||
          !(at < credential.expiresAt) || !credential.scopes.includes("office.inbox:read")) return INACTIVE;
        const grant = await tx.get("grant:" + credential.grantRef);
        if (!grant || grant.revoked || grant.kind !== "agent" || grant.seat !== "dot" || !(at < grant.expiresAt)) return INACTIVE;
        return Object.freeze({ active: true, expiresAt: Math.min(credential.expiresAt, grant.expiresAt),
          binding: bindingOf({ tenant, officeId, roomId, epoch: active.epoch, grantRef: credential.grantRef }) });
      });
    } catch {
      return INACTIVE;
    }
  }
  return Object.freeze({ current, owner });
}
