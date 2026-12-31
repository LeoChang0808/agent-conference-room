// Synthetic MCP adapter for the seat-credential task gate. Test only, default
// off: the loopback HTTP binding builds one per session only when its caller
// passes the seat gate explicitly. Five tools, each bound to one approved scope;
// there is no grant, operator, audit or legacy meeting tool here.
//
// The tools take exactly the task model's requests. The room and the seat come
// from the server-held credential, never from tool input, and every call is
// decided again by the gate under the room lock.
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const count = min => z.number().int().min(min).max(Number.MAX_SAFE_INTEGER);
const cursor = z.string().min(1).max(64);
export const OFFICE_TASK_TOOLS = Object.freeze([
  ["office_task_write", "write", "office.task:write",
    "Submit one ai-office.write.v1 event for a task this synthetic seat may write.",
    z.strictObject({ schema: z.literal("ai-office.write.v1"), synthetic: z.literal(true), taskId: id, attempt: count(1),
      eventId: id, expectedVersion: count(0), type: z.string().min(1).max(64), payload: z.record(z.string(), z.unknown()) })],
  ["office_task_read", "readTask", "office.task:read", "Read one task this synthetic seat may see.",
    z.strictObject({ taskId: id })],
  ["office_event_read", "readEvent", "office.task:read", "Read one committed event of a task this synthetic seat may see.",
    z.strictObject({ taskId: id, attempt: count(1), eventId: id })],
  ["office_inbox_read", "readInbox", "office.inbox:read",
    "Read this seat's inbox from its last ACK, or from a page cursor this server issued.",
    z.strictObject({ cursor: cursor.nullable(), limit: z.number().int().min(1).max(50) })],
  ["office_inbox_ack", "ackInbox", "office.inbox:ack", "Acknowledge this seat's inbox up to an item it has received.",
    z.strictObject({ ackCursor: cursor })],
].map(Object.freeze));

/** Only a fixed code, its status and a current version ever leave as an error. */
export function errorResult(error) {
  const known = typeof error?.code === "string" && /^E_[A-Z_]+$/.test(error.code) &&
    Number.isSafeInteger(error.status) && error.status >= 400 && error.status < 500;
  const body = known ? { code: error.code, status: error.status,
    ...(Number.isSafeInteger(error.currentVersion) ? { currentVersion: error.currentVersion } : {}) } : { code: "E_DENIED" };
  return { isError: true, content: [{ type: "text", text: JSON.stringify(body) }] };
}

export function createPortableOfficeTaskMcp({ gate, bearer, scopes } = {}) {
  if (typeof gate?.inspect !== "function" || typeof bearer !== "string" || !Array.isArray(scopes)) {
    throw new TypeError("A seat gate, the session's credential and its scopes are required");
  }
  const server = new McpServer({ name: "portable-synthetic-office-tasks", version: "0.1.0" }, { capabilities: { tools: {} } });
  for (const [name, operation, scope, description, inputSchema] of OFFICE_TASK_TOOLS) {
    if (!scopes.includes(scope)) continue;
    server.registerTool(name, { description, inputSchema }, async input => {
      try {
        return { content: [{ type: "text", text: JSON.stringify(await gate[operation](bearer, input)) }] };
      } catch (error) {
        return errorResult(error);
      }
    });
  }
  return server;
}
