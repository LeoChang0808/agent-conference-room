// Where each piece of state lives inside the containers. `root` is "/" there;
// tests pass a temporary directory. Each part is its own volume in compose.json,
// so a database backup never holds the checkpoint, the secrets or the switch.
import { join } from "node:path";

export function layout(root = "/") {
  return Object.freeze({
    pgData: join(root, "var/lib/postgresql/data"),   // volume pgdata (persistent)
    state: join(root, "state"),                      // volume checkpoint (persistent, owner-only, outside DB backups)
    config: join(root, "state/config.json"),
    checkpoint: join(root, "state/checkpoint.json"),
    lock: join(root, "state/operator.lock"),
    dbSecret: join(root, "secrets/db/password"),     // volume db-secret: the bootstrap superuser, operator only
    dbCoreSecret: join(root, "secrets/db-core/password"),       // volume db-core-secret: seat_core (core)
    dbAccountSecret: join(root, "secrets/db-account/password"), // volume db-account-secret: seat_account (account)
    linkSecret: join(root, "secrets/link/key.json"), // volume link-secret
    control: join(root, "control"),                  // volume control: the kill switch
    link: join(root, "link"),                        // volume link (memory): the core socket
    socket: join(root, "link/core.sock"),
    run: join(root, "tmp/seat-run"),                 // owner-only, made by the runtime user inside the root-owned /tmp tmpfs
    ready: role => join(root, "tmp/seat-run", "ready-" + role),
    copyFrom: join(root, "backup/from"),             // copy-data: a stopped pgdata (or backup) volume, mounted read-only
    copyTo: join(root, "backup/to"),                 // copy-data: a new volume; the image's 999-owned 0700 mount point seeds it
    accountConfig: join(root, "state/account.json"),  // the bound Account office and its workspace room (account bind)
    scene: join(root, "run/ai-office-scene/scene.svg"), // optional read-only mount: the pre-rendered office scene
    claims: join(root, "claims"),                    // owner-claim service only: its own anonymous volume, removed with it
    claim: join(root, "claims/claim"),               // the one owner claim code file (owner claim issue), never printed
    eventsConfig: join(root, "state/events.json"),   // optional MCP Events: tenant and synthetic callback hosts (events enable)
    eventsKey: join(root, "secrets/events/key"),     // volume events-secret (compose.events-enabled.json): core and operator only
    accountLink: join(root, "account-link/http.sock"), // volume account-link (memory): the Account relay, Account and preview only
  });
}

export const DATABASE = "office_seat_test";
export const DB_USER = "seat_test";          // the bootstrap superuser: operator only (ACCOUNT-DB-ROLES.md)
export const DB_CORE_USER = "seat_core";
export const DB_ACCOUNT_USER = "seat_account";
export const DB_HOST = Object.freeze({ host: "postgres", port: 5432 });
export const LINK_HOST = "core.link";       // the Host the gateway sends over the socket; no network has this name
export const GATEWAY = Object.freeze({ alias: "mcp-edge", port: 8080 });
// The opt-in Account service listens on the container's own 127.0.0.1 here; no port is published.
export const ACCOUNT_PORT = 8090;
// The default-off host-only browser preview (ACCOUNT-PREVIEW.md): its alias on the preview network only.
export const PREVIEW = Object.freeze({ alias: "account-preview" });

// Values for this Test runtime, not approved production limits.
export const TASK_LIMITS = Object.freeze({ maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 6000,
  maxPageSize: 50, maxAuditEntries: 500 });
export const GATE_LIMITS = Object.freeze({ limits: TASK_LIMITS, requestsPerMinute: 60, cursorTtlMs: 900000 });
export const CORE_LIMITS = Object.freeze({ maxBodyBytes: 16384, maxInFlight: 16, callTimeoutMs: 10000, clockSkewMs: 5000,
  maxNonces: 8192 });
export const CLIENT_LIMITS = Object.freeze({ timeoutMs: 12000, maxOutstanding: 16, maxResponseBytes: 262144 });
export const GATEWAY_LIMITS = Object.freeze({ maxBodyBytes: 16384, requestsPerMinute: 120, failedAuthPerMinute: 20,
  maxSessions: 12, maxSessionsPerCredential: 2, maxPendingPerCredential: 4, sessionIdleMs: 900000, sessionMaxMs: 43200000,
  callTimeoutMs: 15000 });
export const SEAT_MAX_HOURS = 24;
