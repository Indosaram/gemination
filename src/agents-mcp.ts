import { McpServer, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { version } from "../package.json";
import { agentFailure, agentOperations, callAgent, type AgentAction } from "./gemini-agents.ts";

export function serveAgentMcp(): void {
  serveStdio(() => {
    const server = new McpServer({ name: "gemination-agents", version }, { capabilities: { tools: {} } });
    for (const action of Object.keys(agentOperations) as AgentAction[]) {
      const [description, inputSchema] = agentOperations[action];
      const readOnlyHint = ["list", "templates", "get", "status"].includes(action);
      server.registerTool("gemini_agents_" + action, {
        description, inputSchema,
        annotations: { readOnlyHint, destructiveHint: action === "cancel", idempotentHint: readOnlyHint, openWorldHint: true },
      }, async (args: unknown, ctx: ServerContext): Promise<CallToolResult> => {
        try {
          const result = await callAgent(action, args, ctx.mcpReq.signal);
          return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
        } catch (error) {
          return { isError: true, content: [{ type: "text", text: agentFailure(error).message }] };
        }
      });
    }
    return server;
  });
}
