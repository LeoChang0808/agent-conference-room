// Fixed fixture only. Its clock and inputs are synthetic evidence, and all
// displayed values are read back from the runtime's disposable PostgreSQL.
import assert from "node:assert/strict";
import { createSyntheticQuotaPgIngest } from "../../cloudflare-room/src/office-quota-pg.mjs";

const now = () => "2030-01-01T04:30:00Z";
const observedAt = "2030-01-01T04:00:00.000Z";
const fiveHourReset = "2030-01-01T09:00:00.000Z";
const weeklyReset = "2030-01-08T04:00:00.000Z";
const freshUntil = "2030-01-01T05:00:00.000Z";
const staleAfter = "2030-01-01T04:15:00.000Z";

export async function createRuntimeQuotaFixture({ pool, scope, signal }) {
  const workspace = "personal";
  const principals = new WeakMap();
  const resolveContext = context => principals.get(context);
  const issue = principal => {
    const context = Object.freeze({});
    principals.set(context, Object.freeze(principal));
    return context;
  };
  const cards = ["dot", "claude", "grok"].map(seat => {
    const binding = { environment: scope.environment, officeId: scope.officeId, workspace, seat,
      accountId: "account-syn-" + seat, connectionId: "connection-syn-" + seat, provider: "provider-syn-" + seat,
      billing: "subscription", poolId: "pool-syn-" + seat };
    return { scope: binding, context: issue(binding), windowLabels: { "fixture-short": "five_hour", "fixture-long": "weekly" } };
  });

  async function seed(binding, sourceKind, windowId, remaining, resetsAt, expiration) {
    signal.throwIfAborted();
    const context = issue({ ...binding, sourceKind });
    const writer = createSyntheticQuotaPgIngest({ pool, scope: binding, sourceKind, resolveContext, now,
      maxObservationAgeMs: 3600000, enabled: true });
    assert.deepEqual(await writer.submit(context, { windowId, reading: {
      readingId: "fixture-reading", unit: "percent", limit: 100, remaining,
      observedAt, staleAfter: expiration, resetKind: "rolling", resetsAt,
    } }), { status: "stored" });
  }

  await seed(cards[0].scope, "official", "fixture-short", 40, fiveHourReset, freshUntil);
  await seed(cards[0].scope, "lead_self_report", "fixture-short", 0, fiveHourReset, freshUntil);
  await seed(cards[1].scope, "manual_snapshot", "fixture-long", 70, weeklyReset, staleAfter);
  // The DTO must exclude these readings even though they share the same pool
  // label and seat. They are different authorized fixture identities.
  await seed({ ...cards[0].scope, accountId: "account-syn-unmapped" }, "official", "fixture-short", 99, fiveHourReset, freshUntil);
  await seed({ ...cards[0].scope, workspace: "company" }, "official", "fixture-short", 98, fiveHourReset, freshUntil);

  return { workspace, pool, resolveContext, now, cards };
}

export function assertRuntimeQuota(quota, unavailable = false) {
  const reading = (state, exhausted, remaining, source, resetsAt, expiration) => ({
    state, exhausted, remaining, source, unit: "percent", observedAt, staleAfter: expiration, resetsAt, resetKind: "rolling",
  });
  const card = (seat, windows) => ({ seat, workspace: "personal", billing: "subscription", windows: unavailable ? [] : windows });
  assert.deepEqual(quota, [
    card("dot", [{ label: "five_hour", readings: [
      reading("known", true, 0, "lead_self_report", fiveHourReset, freshUntil),
      reading("known", false, 40, "official", fiveHourReset, freshUntil),
    ] }]),
    card("claude", [{ label: "weekly", readings: [
      reading("stale", false, 70, "manual_snapshot", weeklyReset, staleAfter),
    ] }]),
    card("grok", []),
  ]);
}
