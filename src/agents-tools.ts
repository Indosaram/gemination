import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import * as z from "zod/v4";
import { expandTilde, loadConfig } from "./config.ts";
import { AgentError, agentToolsSchema, type AgentTool } from "./gemini-agents.ts";
import { OAuthServer } from "./oauth.ts";

export type AgentTrackEnv = Record<string, string | undefined>;

function readJsonFile(path: string, code: string): unknown {
  try {
    return JSON.parse(readFileSync(resolve(expandTilde(path)), "utf8")) as unknown;
  } catch {
    throw new AgentError(503, code);
  }
}

function configDirForEnv(env: AgentTrackEnv): string {
  const configured = env.GEMINATION_CONFIG_DIR?.trim();
  return configured ? resolve(expandTilde(configured)) : join(homedir(), ".config", "gemination");
}

function envFlag(value: string | undefined): "on" | "off" | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (["1", "true", "yes", "on"].includes(normalized)) return "on";
  if (["0", "false", "no", "off"].includes(normalized)) return "off";
  return undefined;
}

function localMcpTool(env: AgentTrackEnv): AgentTool | undefined {
  const enabled = envFlag(env.GEMINATION_AGENTS_LOCAL_MCP);
  const overrideUrl = env.GEMINATION_AGENTS_LOCAL_MCP_URL?.trim();
  if (enabled === "off") return undefined;
  if (enabled !== "on" && !overrideUrl) return undefined;

  const configDir = configDirForEnv(env);
  const config = loadConfig(configDir);
  const mcpUrl = (overrideUrl || (config.publicUrl ? `${config.publicUrl.replace(/\/+$/, "")}/mcp` : "")).replace(/\/+$/, "");
  if (!mcpUrl) throw new AgentError(503, "invalid_agent_configuration");
  if (!existsSync(join(configDir, "state.json"))) throw new AgentError(503, "invalid_agent_configuration");

  try {
    const oauth = new OAuthServer(configDir, config);
    const { token } = oauth.issueAgentMcpToken(mcpUrl);
    return {
      type: "mcp_server",
      name: "gemination_local",
      url: mcpUrl,
      headers: { Authorization: `Bearer ${token}` },
    };
  } catch {
    throw new AgentError(503, "invalid_agent_configuration");
  }
}

export function configuredTools(env: AgentTrackEnv = process.env): AgentTool[] {
  const raw: unknown[] = [];
  const toolsFile = env.GEMINATION_AGENT_TOOLS_FILE?.trim();
  if (toolsFile) {
    const parsed = readJsonFile(toolsFile, "invalid_agent_configuration");
    if (Array.isArray(parsed)) raw.push(...parsed);
    else {
      const wrapped = z.object({ tools: z.array(z.unknown()) }).safeParse(parsed);
      if (!wrapped.success) throw new AgentError(503, "invalid_agent_configuration");
      raw.push(...wrapped.data.tools);
    }
  }
  const bothubUrl = env.GEMINATION_BOTHUB_MCP_URL?.trim();
  if (bothubUrl) {
    const keyFile = env.GEMINATION_BOTHUB_PEER_KEY_FILE?.trim();
    if (!keyFile) throw new AgentError(503, "invalid_agent_configuration");
    let key: string;
    try { key = readFileSync(resolve(expandTilde(keyFile)), "utf8").trim(); }
    catch { throw new AgentError(503, "invalid_agent_configuration"); }
    if (!key || /\s/.test(key)) throw new AgentError(503, "invalid_agent_configuration");
    raw.push({
      type: "mcp_server", name: "bothub", url: bothubUrl,
      headers: { Authorization: "Bearer " + key },
    });
  }
  const local = localMcpTool(env);
  if (local) raw.push(local);
  const parsed = agentToolsSchema.safeParse(raw);
  if (!parsed.success) throw new AgentError(503, "invalid_agent_configuration");
  const names = new Set<string>();
  for (const tool of parsed.data) {
    if (tool.type !== "mcp_server") continue;
    if (names.has(tool.name)) throw new AgentError(503, "invalid_agent_configuration");
    names.add(tool.name);
  }
  return parsed.data;
}

/**
 * Attach server-configured tools to a direct Gemini Agent run without mutating
 * the caller's object. Tools supplied explicitly to the CLI/MCP endpoint keep
 * their names; server-configured MCP servers with the same name replace the
 * caller entry so the local bridge cannot be accidentally shadowed.
 */
export function withConfiguredAgentTools(raw: unknown, env: AgentTrackEnv = process.env): unknown {
  const parsedRaw = z.object({ tools: z.array(z.unknown()).optional() }).passthrough().safeParse(raw);
  if (!parsedRaw.success) return raw;
  const tools = configuredTools(env);
  if (!tools.length) return raw;
  const configuredNames = new Set(
    tools.flatMap((tool) => (tool.type === "mcp_server" ? [tool.name] : [])),
  );
  const mcpName = z.object({ type: z.literal("mcp_server"), name: z.string() });
  const filtered = (parsedRaw.data.tools ?? []).filter((tool) => {
    const parsed = mcpName.safeParse(tool);
    return !(parsed.success && configuredNames.has(parsed.data.name));
  });
  return { ...parsedRaw.data, tools: [...filtered, ...tools] };
}
