import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { getUserForToken } from "./commerce.js";
import { executeTool, toolSpecs } from "./tools.js";
import { z } from "zod";

const outputSchema = { data: z.record(z.string(), z.unknown()) };

function bearerToken(request) {
  const authorization = request.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  return match ? match[1] : null;
}

function makeMcpServer(user) {
  const server = new McpServer({ name: "twiggy-genie", version: "1.0.0" });
  for (const [name, spec] of Object.entries(toolSpecs)) {
    server.registerTool(
      name,
      { description: spec.description, inputSchema: spec.inputSchema, outputSchema },
      async (args) => {
        const data = executeTool(user, name, args);
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: { data },
        };
      },
    );
  }
  return server;
}

export async function handleMcpRequest(request, response) {
  const user = getUserForToken(bearerToken(request));
  if (!user) {
    response.status(401).json({ error: "Valid bearer token required" });
    return;
  }
  const server = makeMcpServer(user);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  response.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(request, response, request.body);
}

export function createMcpServerForTesting(user) {
  return makeMcpServer(user);
}
