// Test-only, request-scoped transport. Authentication and tool policy stay in the gateway.
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";

export async function duetTransport(message, version, info, dispatch) {
  // Capture gateway failures outside the SDK's RPC error conversion (especially unknown writes).
  let failure, refused;
  const handler = createMcpHandler(() => {
    const server = new McpServer(info, { capabilities: { tools: { listChanged: false } } });
    for (const method of ["tools/list", "tools/call"]) {
      server.server.setRequestHandler(method, async () => {
        try {
          if (message.method !== method) throw new Error("Unexpected method");
          const [answer] = await dispatch();
          const rpc = JSON.parse(answer.body);
          if (rpc.error) refused = answer;
          else return rpc.result;
        } catch (error) {
          failure = error;
        }
        throw new Error("Request refused");
      });
    }
    return server;
  }, { corsOptions: false });
  const request = new Request("https://duet.invalid/mcp", { method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json",
      ...(version ? { "mcp-protocol-version": version } : {}) },
    body: JSON.stringify(message) });
  const response = await handler.fetch(request);
  // The legacy handler can dispatch while its finite SSE response is being read.
  const body = await response.text();
  if (failure) throw failure;
  if (refused) return refused;
  if (response.status === 202 && !body) return { status: 202, headers: {} };
  const type = response.headers.get("content-type")?.split(";")[0];
  if (response.status !== 200 || !["application/json", "text/event-stream"].includes(type)) {
    return { status: 400, headers: { "content-type": "application/json" }, body: '{"error":"Request refused"}' };
  }
  // Never reflect SDK validation details, which can include client-supplied values.
  const frames = type === "text/event-stream" ? body.split(/\r?\n/).filter(line => line.startsWith("data:"))
    .map(line => line.slice(5)) : [body];
  const rpc = frames.length === 1 ? JSON.parse(frames[0]) : null;
  if (!rpc || rpc.id !== message.id || !Object.hasOwn(rpc, "result")) {
    return { status: 200, headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Invalid params" } }) };
  }
  return { status: 200, headers: { "content-type": type }, body };
}
