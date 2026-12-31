// Test fixture only. The caller supplies an already-isolated PostgreSQL pool
// with the room schema installed and the Account schemas absent.
import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { SCOPES } from "../../cloudflare-room/src/core.mjs";
import { createPgAccountLogoutStore } from "../../cloudflare-room/src/office-account-logout-pg.mjs";
import { createAccountLogout } from "../../cloudflare-room/src/office-account-logout.mjs";
import { createPgAccountOfficeSnapshot } from "../../cloudflare-room/src/office-account-meeting-read-pg.mjs";
import { createPgAccountOidcStore } from "../../cloudflare-room/src/office-account-oidc-pg.mjs";
import { createAccountGoogleLogin } from "../../cloudflare-room/src/office-account-oidc.mjs";
import { createPgAccountReadSource } from "../../cloudflare-room/src/office-account-read-pg.mjs";
import { createAccountReadRepository } from "../../cloudflare-room/src/office-account-read.mjs";
import { createPgAccountRefreshStore } from "../../cloudflare-room/src/office-account-refresh-pg.mjs";
import { createAccountSessionRefresh } from "../../cloudflare-room/src/office-account-refresh.mjs";
import { createPgAccountSignInStore } from "../../cloudflare-room/src/office-account-signin-pg.mjs";
import { createSyntheticMeetingContextSource, createSyntheticMeetingService } from "../../cloudflare-room/src/office-room-meeting-service.mjs";
import { createPgRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-pg.mjs";
import { createPortableAccountServer } from "../../cloudflare-room/src/portable-account-server.mjs";
import { createPgAccountEmailStore } from "../../cloudflare-room/src/office-account-email-pg.mjs";
import { createAccountEmailLogin } from "../../cloudflare-room/src/office-account-email.mjs";
import { createPortableEmailLogin } from "../../cloudflare-room/src/portable-email-login.mjs";
import { createSyntheticEmailMailbox } from "../../cloudflare-room/src/portable-email-synthetic-mailbox.mjs";
import { createPortableGoogleLogin } from "../../cloudflare-room/src/portable-google-login.mjs";
import { createSyntheticGoogleProvider } from "../../cloudflare-room/src/portable-google-synthetic-provider.mjs";

const scope = { officeId: "office-syn-login", roomId: "room-syn-login" };
const loginOrigin = "https://account-runtime.invalid";
const subject = "synthetic-runtime-owner";
const title = "Synthetic owner workspace";
// The one address the optional synthetic Email login accepts. It is not seeded:
// it signs in as a new, pending account with no membership, never as the owner.
export const SYNTHETIC_EMAIL = "pending-person@account-runtime.invalid";
const PENDING_POLICY = Object.freeze({ stock: 5, window: 5, windowMs: 3_600_000 });

// The optional private Dot portrait. It is never in the repository, the build
// context or the image: for a local Chrome check an operator may bind-mount a
// directory holding only dot.png here, read-only. Absent by default, so the
// Office keeps the scene's own vector Dot. The server validates the bytes again.
export const DOT_PORTRAIT_MOUNT = "/run/ai-office-avatars/dot.png";
const PORTRAIT_LIMIT = 2 * 1024 * 1024;

export async function readOptionalDotPortrait(path = DOT_PORTRAIT_MOUNT) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw new Error("The optional Dot portrait mount is unreadable");
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > PORTRAIT_LIMIT) throw new Error("The optional Dot portrait mount is invalid");
    // Read to EOF: a short read on a bind mount must not pass a truncated PNG.
    const buffer = Buffer.alloc(PORTRAIT_LIMIT + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > PORTRAIT_LIMIT) throw new Error("The optional Dot portrait mount is invalid");
    }
    if (length !== info.size) throw new Error("The optional Dot portrait mount is invalid");
    return buffer.subarray(0, length);
  } finally { await file.close(); }
}

export async function createAccountLoginRuntime({ pool, sceneSvg, signal, listenPort = 0, emailLogin: emailOn = false, dotPng }) {
  signal?.throwIfAborted();
  const client = await pool.connect();
  try {
    for (const file of ["read", "signin", "oidc", ...(emailOn === true ? ["email", "admission"] : [])]) {
      const schema = await readFile(new URL(`../../cloudflare-room/schema/office-account-${file}-postgres.sql`, import.meta.url), "utf8");
      for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(value => value.trim()).filter(Boolean)) {
        signal?.throwIfAborted();
        await client.query(sql);
      }
    }
    for (const [sql, values] of [
      ["INSERT INTO account_synthetic.accounts (environment, account_id) VALUES ('test', 'fixture-owner')", []],
      ["INSERT INTO account_synthetic.account_identities VALUES ('test', 'google', 'https://accounts.google.com', $1, 'fixture-owner')", [subject]],
      ["INSERT INTO account_synthetic.account_offices VALUES ('test', $1)", [scope.officeId]],
      ["INSERT INTO account_synthetic.account_memberships VALUES ('test', $1, 'fixture-owner', 'owner', NULL)", [scope.officeId]],
      ["INSERT INTO account_synthetic.account_room_projections VALUES ('test', $1, $2, $3, 'open', 1, 1)",
        [scope.officeId, scope.roomId, title]],
      ["INSERT INTO account_synthetic.account_workspace_mappings VALUES ('test', $1, $2)", [scope.officeId, scope.roomId]],
    ]) {
      signal?.throwIfAborted();
      await client.query(sql, values);
    }
  } finally { client.release(); }

  // One single-process synthetic clock for every core and store here. With the
  // Email opt-in both login methods judge the shared admission by this same
  // clock in this one process; no multi-host clock-skew guarantee is made.
  const common = { environment: "test", enabled: true, now: Date.now };
  // Shared cross-method admission is wired only with the Email opt-in; the
  // default and Google-only modes are unchanged.
  const sharedAdmission = emailOn === true;
  const SHARED_LIMIT = 8;
  const contexts = createSyntheticMeetingContextSource();
  const meetingScope = { ...scope, environment: common.environment };
  const meeting = createSyntheticMeetingService({ ...common, ...scope, contexts,
    openStore: bound => createPgRoomStoragePort({ ...bound, pool }) });
  // This fixture-only principal seeds the meeting. The Account server never receives it.
  const operator = contexts.issue({ ...meetingScope, kind: "operator" });
  const { id: meetingId } = await meeting.initialize(operator, {
    title: "Synthetic fixture meeting", context: "Compare two fictional outlines.", tasks: {},
    confirm: true, synthetic: true,
  });
  await meeting.operate(operator, "open", { roomId: meetingId, confirm: true });
  const grantId = randomUUID();
  const agent = contexts.issue({ ...meetingScope, kind: "agent", seat: "dot", userId: "1",
    grantId, approvedAt: Date.now(), scopes: SCOPES });
  await meeting.agent(agent, "request_access", { roomId: meetingId });
  await meeting.operate(operator, "approve", { roomId: meetingId, grantId, confirm: true });
  await meeting.agent(agent, "submit", { roomId: meetingId, phase: "proposal", text: "Synthetic fixture outline." });

  const syntheticProvider = createSyntheticGoogleProvider({ subject, now: common.now });
  // One ephemeral signing secret and one origin: the Email login, when enabled,
  // reuses the same signed browser generation and cookie as the Google login.
  const secret = randomBytes(32).toString("base64url");
  const login = createAccountGoogleLogin({ ...common, store: createPgAccountOidcStore({ pool, ...(sharedAdmission ? { sharedAdmission: true } : {}) }),
    provider: syntheticProvider, origin: loginOrigin, clientId: "synthetic-runtime",
    secret, admissionLimit: 8, ...(sharedAdmission ? { sharedAdmission: { limit: SHARED_LIMIT } } : {}) });
  const email = {};
  if (emailOn === true) {
    // Explicitly fake delivery: codes stay in this process's memory for the
    // requesting browser only. No mail, SMTP or provider exists here.
    const syntheticMailbox = createSyntheticEmailMailbox({ now: common.now });
    const core = createAccountEmailLogin({ ...common, store: createPgAccountEmailStore({ pool, sharedAdmission: true }),
      sharedAdmission: { limit: SHARED_LIMIT }, deliver: syntheticMailbox.deliver,
      key: randomBytes(32).toString("base64url"), secret, origin: loginOrigin });
    email.syntheticMailbox = syntheticMailbox;
    email.emailLogin = createPortableEmailLogin({ ...common, login: core, signInStore: createPgAccountSignInStore({ pool }),
      policy: PENDING_POLICY, addresses: [SYNTHETIC_EMAIL] });
  }
  // With no pending-account policy, only an already seeded identity may sign in.
  const googleLogin = createPortableGoogleLogin({ ...common, login, signInStore: createPgAccountSignInStore({ pool }) });
  const snapshot = createPgAccountOfficeSnapshot({ ...common, ...scope, pool, meetingId });
  const server = createPortableAccountServer({
    enabled: true, uiPreview: true, officeShell: true, sceneSvg, dotPng, scope, googleLogin, syntheticProvider, loginOrigin, ownerSnapshot: snapshot,
    listenPort, ...email,
    reader: createAccountReadRepository({ ...common, source: createPgAccountReadSource({ pool }) }),
    refresher: createAccountSessionRefresh({ ...common, store: createPgAccountRefreshStore({ pool }) }),
    logouter: createAccountLogout({ ...common, store: createPgAccountLogoutStore({ pool }) }),
  });
  return Object.freeze({ start: server.start, close: server.close, readMeeting: snapshot.read,
    expectedWorkspace: Object.freeze({ ...scope, synthetic: true, title, status: "open", revision: 1 }) });
}
