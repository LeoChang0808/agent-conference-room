// N7 B6: the owner meeting status switch is exact and off by default. Only its own compose override sets it; the base
// compose file does not pass it at all, and account.mjs turns it on only for the exact string "true".
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const here = new URL(".", import.meta.url);
test("the owner meeting status flag: one override, absent from the base compose file, exact in account.mjs", () => {
  assert.deepEqual(JSON.parse(readFileSync(new URL("compose.account-meeting-status.json", here), "utf8")),
    { services: { account: { environment: { AI_OFFICE_ACCOUNT_MEETING_STATUS: "true" } } } });
  assert.equal(readFileSync(new URL("compose.json", here), "utf8").includes("AI_OFFICE_ACCOUNT_MEETING_STATUS"), false);
  const source = readFileSync(new URL("account.mjs", here), "utf8");
  assert.equal([...source.matchAll(/AI_OFFICE_ACCOUNT_MEETING_STATUS/g)].length, 2, "named in the header and read once");
  assert.match(source, /if \(env\.AI_OFFICE_ACCOUNT_MEETING_STATUS === "true"\) \{/);
  assert.match(source, /checkOwnerMeetingStatusAccess\(\{ pool \}\)\)\.ready !== true\) throw coded\("E_MEETING_STATUS_UNAVAILABLE"\)/);
  // B6.1: the role check runs first, and account.mjs takes only that read-only check from db-roles.mjs.
  assert.match(source, /import \{ ACCOUNT_ROLE, checkSessionRole \} from "\.\/db-roles\.mjs";/);
  assert.ok(source.indexOf("checkSessionRole({ pool, role: ACCOUNT_ROLE })") < source.indexOf("checkOwnerMeetingStatusAccess({ pool })"));
  // The service never migrates or grants the function itself.
  for (const word of ["migrateOwnerMeetingStatus", "GRANT ", "OWNER_MEETING_STATUS_ROLE_ENTRY", "migrateRole", "updateHba"]) assert.equal(source.includes(word), false, word);
});
