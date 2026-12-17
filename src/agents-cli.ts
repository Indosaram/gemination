import { parseArgs } from "node:util";
import { withConfiguredAgentTools } from "./agents-tools.ts";
import { callAgent } from "./gemini-agents.ts";

const help = `Usage: gemination agents <action>
  list | templates [--page-size N] [--page-token TOKEN]
  get <agent-id>
  create <agent-id> <base-agent> <instruction|->
  run <agent-id> <prompt|-> [--previous ID --environment ID] [--local-mcp]
  status <interaction-id> | cancel <interaction-id>
  serve [--port 8084] [--local-mcp] | mcp-stdio [--local-mcp]

Use - to read a prompt or instruction from stdin. All results are JSON.
--local-mcp adds the local Gemination MCP tools as mcp_server entries
(GEMINATION_AGENTS_LOCAL_MCP=1, using the configured public URL and a short-lived token).
Set GEMINI_API_KEY for Google. Billable runs require GEMINATION_AGENTS_ALLOW_PAID=1.
serve also requires a different GEMINATION_AGENTS_API_KEY for local Bearer auth.
Runs are asynchronous. Save the returned id for status or cancel.
serve exposes an OpenAI-compatible Gemini Agent track:
  POST /v1/chat/completions (model gemini-agents or gemini-agents:<agent-id>; legacy alias gemini-agent)
  POST /v1/responses (text input/instructions, buffered Responses SSE)
  GET  /v1/capabilities, /v1/models
Set GEMINATION_AGENT_ID for the default saved/base agent, GEMINATION_AGENT_TOOLS_FILE
for remote tools, or GEMINATION_BOTHUB_MCP_URL + GEMINATION_BOTHUB_PEER_KEY_FILE
to give the agent Bot Hub thread/delegation tools.`;

export async function runAgents(argv: string[]) {
  const [action, ...rest] = argv;
  if (!action || action === "help" || action === "--help" || action === "-h" || rest.includes("--help")) {
    console.log(help);
    return;
  }
  const { positionals, values } = parseArgs({
    args: rest, allowPositionals: true,
    options: {
      "page-size": { type: "string" }, "page-token": { type: "string" },
      previous: { type: "string" }, environment: { type: "string" }, port: { type: "string" },
      "local-mcp": { type: "boolean" },
    },
  });
  const enableLocalMcp = () => {
    if (values["local-mcp"]) process.env.GEMINATION_AGENTS_LOCAL_MCP = "1";
  };
  const check = (arity: number, flags: string[] = []) => {
    if (positionals.length !== arity || Object.keys(values).some(k => !flags.includes(k))) throw new Error(help);
  };
  const [id, second, third] = positionals;
  let result;
  switch (action) {
    case "mcp-stdio":
      check(0, ["local-mcp"]);
      enableLocalMcp();
      (await import("./agents-mcp.ts")).serveAgentMcp();
      return;
    case "serve": {
      check(0, ["port", "local-mcp"]);
      enableLocalMcp();
      const port = values.port === undefined ? 8084 : Number(values.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535 || values.port === "") throw new Error("Invalid --port");
      const server = (await import("./agents-api.ts")).serveAgentApi(port);
      console.error("Gemini Agents API: " + server.url.origin + "/v1");
      return;
    }
    case "list": case "templates":
      check(0, ["page-size", "page-token"]);
      result = await callAgent(action, {
        page_size: values["page-size"] === undefined ? undefined : Number(values["page-size"]),
        page_token: values["page-token"],
      });
      break;
    case "get": case "status": case "cancel":
      check(1);
      result = await callAgent(action, { id });
      break;
    case "create":
      check(3);
      result = await callAgent(action, { id, base_agent: second, system_instruction: third === "-" ? await Bun.stdin.text() : third });
      break;
    case "run":
      check(2, ["previous", "environment", "local-mcp"]);
      enableLocalMcp();
      result = await callAgent("run", withConfiguredAgentTools({
        agent: id, input: second === "-" ? await Bun.stdin.text() : second,
        previous_interaction_id: values.previous, environment_id: values.environment,
      }));
      break;
    default: throw new Error(help);
  }
  console.log(JSON.stringify(result, null, 2));
}
