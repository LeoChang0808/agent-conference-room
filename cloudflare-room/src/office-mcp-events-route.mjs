// Package I: the gateway side of MCP Events. createOfficeMcpGateway takes the
// object this returns as its optional `events` option. The gateway authenticates
// the request and inspects the bearer as it does for tools; this route builds the
// principal from that inspection plus the server's own tenant and room binding
// (never from anything in the request) and hands G1 a per-request recheck of the
// same bearer. Default off: nothing imports it.

import { TENANT } from "./office-mcp-events.mjs";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * createOfficeMcpEventsRoute({ events, binding: { tenant, environment, officeId, roomId } })
 *   -> { capability(seen), handle({ seen, method, params, revalidate, signal }) }
 * `events` is a G1 instance for the same tenant and room. `seen` is the seat gate's inspect result for this
 * request ({ seat, scopes, expiresAt }); `revalidate()` inspects the same bearer again.
 */
export function createOfficeMcpEventsRoute({ events, binding } = {}) {
  if (typeof events?.handle !== "function" || typeof events?.capability !== "function") throw new TypeError("A G1 events instance is required");
  if (!object(binding) || Object.keys(binding).length !== 4 || typeof binding.tenant !== "string" || !TENANT.test(binding.tenant) ||
    binding.environment !== "test" || !/^office-test-[a-z0-9-]{1,48}$/.test(binding.officeId ?? "") ||
    !/^room-test-[a-z0-9-]{1,48}$/.test(binding.roomId ?? "")) {
    throw new TypeError("The server's own tenant and real-seat Test room binding is required");
  }
  const fixed = Object.freeze({ ...binding });
  // Only the inspection's own fields, then the server's binding on top: a seen object cannot name a tenant or room.
  const principalOf = seen => object(seen) ? Object.freeze({ seat: seen.seat, scopes: Array.isArray(seen.scopes) ? [...seen.scopes] : undefined,
    expiresAt: seen.expiresAt, ...fixed }) : undefined;
  return Object.freeze({
    capability: seen => events.capability(principalOf(seen)),
    handle: ({ seen, method, params, revalidate } = {}) => events.handle({ principal: principalOf(seen), method, params,
      revalidate: typeof revalidate === "function" ? revalidate : undefined }),
  });
}
