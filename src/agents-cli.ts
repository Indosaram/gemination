import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { validateConfiguredTools, withConfiguredAgentTools } from "./agents-tools.ts";
import { expandTilde, resolveConfigDir } from "./config.ts";
import { agentFailure, callAgent } from "./gemini-agents.ts";

const help = `Usage: gemination agents <action>
  list | templates [--page-size N] [--page-token TOKEN]
  get <agent-id>
  create <agent-id> <base-agent> <instruction|->
  run <agent-id> <prompt|-> [--previous ID --environment ID] [--local-mcp] [--config-dir DIR | --profile NAME]
  status <interaction-id> | cancel <interaction-id>
  serve [--port 8084] [--local-mcp] [--key-file PATH] [--config-dir DIR | --profile NAME]
  mcp-stdio [--local-mcp] [--config-dir DIR | --profile NAME]

Use - to read a prompt or instruction from stdin. All results are JSON.
--local-mcp adds the local Gemination MCP tools as mcp_server entries
(GEMINATION_AGENTS_LOCAL_MCP=1, using the live tunnel URL or configured public URL and a short-lived token).
Set GEMINI_API_KEY for Google. Billable runs require GEMINATION_AGENTS_ALLOW_PAID=1.
serve also requires a different GEMINATION_AGENTS_API_KEY (via --key-file, env, or <configDir>/agents.key).
Runs are asynchronous. Save the returned id for status or cancel.
serve exposes an OpenAI-compatible Gemini Agent track:
  POST /v1/chat/completions (model gemini-agents or gemini-agents:<agent-id>; legacy alias gemini-agent)
  POST /v1/responses (text input/instructions, SSE keepalive)
  GET  /v1/responses/<id> | POST /v1/responses/<id>/cancel
  GET  /v1/capabilities, /v1/models
Set GEMINATION_AGENT_ID for the default saved/base agent, GEMINATION_AGENT_TOOLS_FILE
for remote tools, or GEMINATION_BOTHUB_MCP_URL + GEMINATION_BOTHUB_PEER_KEY_FILE
to give the agent Bot Hub thread/delegation tools.`;

function resolveServeApiKey(keyFileArg: string | undefined, configDir: string): string | undefined {
  if (keyFileArg !== undefined) {
    const trimmed = keyFileArg.trim();
    if (!trimmed) throw new Error("--key-file cannot be empty");
    const target = resolve(expandTilde(trimmed));
    if (!existsSync(target)) throw new Error(`Key file not found: ${keyFileArg}`);
    const content = readFileSync(target, "utf8").trim();
    if (!content) throw new Error(`Key file is empty: ${keyFileArg}`);
    return content;
  }
  const fromEnv = process.env.GEMINATION_AGENTS_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const fallbackFile = join(configDir, "agents.key");
  if (existsSync(fallbackFile)) {
    const stored = readFileSync(fallbackFile, "utf8").trim();
    if (stored) return stored;
  }
  return undefined;
}

export async function runAgents(argv: string[]) {
  const [action, ...rest] = argv;
  if (!action || action === "help" || action === "--help" || action === "-h" || rest.includes("--help") || rest.includes("-h")) {
    console.log(help);
    return;
  }
  const { positionals, values } = parseArgs({
    args: rest, allowPositionals: true,
    options: {
      "page-size": { type: "string" }, "page-token": { type: "string" },
      previous: { type: "string" }, environment: { type: "string" }, port: { type: "string" },
      "local-mcp": { type: "boolean" },
      "key-file": { type: "string" },
      "config-dir": { type: "string" },
      profile: { type: "string" },
    },
  });
  const enableLocalMcp = () => {
    if (values["local-mcp"]) process.env.GEMINATION_AGENTS_LOCAL_MCP = "1";
  };
  const applyConfigDir = () => {
    const configDir = resolveConfigDir({
      configDir: typeof values["config-dir"] === "string" ? values["config-dir"] : undefined,
      profile: typeof values.profile === "string" ? values.profile : undefined,
    });
    if (values["config-dir"] !== undefined || values.profile !== undefined) {
      process.env.GEMINATION_CONFIG_DIR = configDir;
    }
    return configDir;
  };
  const check = (arity: number, flags: string[] = []) => {
    if (positionals.length !== arity || Object.keys(values).some(k => !flags.includes(k))) throw new Error(help);
  };
  const [id, second, third] = positionals;
  let result;
  switch (action) {
    case "mcp-stdio":
      check(0, ["local-mcp", "config-dir", "profile"]);
      applyConfigDir();
      enableLocalMcp();
      (await import("./agents-mcp.ts")).serveAgentMcp();
      return;
    case "serve": {
      check(0, ["port", "local-mcp", "key-file", "config-dir", "profile"]);
      const configDir = applyConfigDir();
      enableLocalMcp();
      const localFlag = process.env.GEMINATION_AGENTS_LOCAL_MCP?.trim().toLowerCase();
      const localWanted = (localFlag && !["0", "false", "no", "off"].includes(localFlag)) ||
        (Boolean(process.env.GEMINATION_AGENTS_LOCAL_MCP_URL?.trim()) && localFlag !== "off");
      if (localWanted) {
        try {
          validateConfiguredTools(process.env);
        } catch (error) {
          console.error(
            `Warning: local MCP tools are not ready (${agentFailure(error).message}). ` +
            "Ensure `gemination serve` has an active HTTPS tunnel or set GEMINATION_AGENTS_LOCAL_MCP_URL.",
          );
        }
      }
      const port = values.port === undefined ? 8084 : Number(values.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535 || values.port === "") throw new Error("Invalid --port");
      const apiKey = resolveServeApiKey(typeof values["key-file"] === "string" ? values["key-file"] : undefined, configDir);
      const server = (await import("./agents-api.ts")).serveAgentApi(port, { apiKey });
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
      check(2, ["previous", "environment", "local-mcp", "config-dir", "profile"]);
      applyConfigDir();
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
