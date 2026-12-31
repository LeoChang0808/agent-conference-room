// Synthetic MCP adapter. Its caller owns the transport and supplies a server-issued
// context for one room. There is no listener or operator tool here.
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PHASES, ROOM_ID, RoomError, validRoom } from "./core.mjs";

const denied = "Request denied or invalid state; ask operator to check the session.";
const roomId = z.string().refine(value => value !== ROOM_ID && validRoom(value));
const toolSpecs = [
  ["request_access", "room:read", "Request operator approval in the explicit synthetic meeting.", z.strictObject({ roomId })],
  ["get_packet", "room:read", "Read the operator-approved meeting and current phase.", z.strictObject({ roomId })],
  ["submit", "room:submit", "Submit the authenticated seat's current-phase synthetic response.",
    z.strictObject({ roomId, phase: z.enum(PHASES), text: z.string().min(1).max(6000) })],
];
const errorResult = text => ({ isError: true, content: [{ type: "text", text }] });

export function createPortableMeetingMcp({ meeting, contexts, context, environment, officeId, roomPartition } = {}) {
  if (environment !== "test" || typeof officeId !== "string" || typeof roomPartition !== "string" ||
      typeof meeting?.agent !== "function" || typeof contexts?.resolve !== "function") {
    throw new TypeError("A synthetic meeting, context source and fixed scope are required");
  }
  function allows(scope) {
    const principal = contexts.resolve(context);
    return principal?.kind === "agent" && principal.environment === environment && principal.officeId === officeId &&
      principal.roomId === roomPartition && principal.scopes.includes(scope);
  }
  const server = new McpServer({ name: "portable-synthetic-meeting", version: "0.1.0" }, { capabilities: { tools: {} } });
  for (const [name, scope, description, inputSchema] of toolSpecs) {
    if (!allows(scope)) continue;
    server.registerTool(name, { description, inputSchema }, async input => {
      try {
        if (!allows(scope)) return errorResult(denied);
        const result = await meeting.agent(context, name, input);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return errorResult(error instanceof RoomError && error.status >= 400 && error.status < 500 ? error.message : denied);
      }
    });
  }
  return server;
}
