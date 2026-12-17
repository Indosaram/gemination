import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import * as z from "zod/v4";
import { expandTilde, loadConfig } from "./config.ts";
import { AgentError, agentToolsSchema, extractHeaderSecrets, type AgentTool } from "./gemini-agents.ts";
import { readInstanceLock } from "./lock.ts";
import { OAuthServer } from "./oauth.ts";

export type AgentTrackEnv = Record<string, string | undefined>;

const MAX_OAUTH_CACHE = 32;
const LOCAL_TOKEN_REFRESH_MARGIN_MS = 10 * 60 * 1000;
const PLACEHOLDER_LOCAL_TOKEN = "gma_placeholder_token_0000000000000000";

interface CachedOAuthEntry {
  oauth: OAuthServer;
  token?: {
    value: string;
    expiresAt: number;
    mcpUrl: string;
    ino: number;
    mtimeMs: number;
    size: number;
  };
}

const oauthCache = new Map<string, CachedOAuthEntry>();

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
  throw new AgentError(503, "invalid_agent_configuration");
}

function appendMcpPath(base: string): string {
  const clean = base.replace(/\/+$/, "");
  return clean.endsWith("/mcp") ? clean : `${clean}/mcp`;
}

export function resolveLocalMcpUrl(env: AgentTrackEnv = process.env): { configDir: string; mcpUrl: string } | undefined {
  const enabled = envFlag(env.GEMINATION_AGENTS_LOCAL_MCP);
  const overrideUrl = env.GEMINATION_AGENTS_LOCAL_MCP_URL?.trim();
  if (enabled === "off") return undefined;
  if (enabled !== "on" && !overrideUrl) return undefined;

  const configDir = configDirForEnv(env);
  let mcpUrl = "";
  if (overrideUrl) {
    mcpUrl = overrideUrl.replace(/\/+$/, "");
  } else {
    const lock = readInstanceLock(configDir);
    if (lock.running && lock.record?.publicBaseUrl) {
      const parsed = URL.parse(lock.record.publicBaseUrl);
      if (parsed && parsed.protocol === "https:") {
        mcpUrl = appendMcpPath(lock.record.publicBaseUrl);
      }
    }
    if (!mcpUrl) {
      let config;
      try {
        config = loadConfig(configDir);
      } catch {
        throw new AgentError(503, "invalid_agent_configuration");
      }
      if (config.publicUrl) {
        mcpUrl = appendMcpPath(config.publicUrl);
      }
    }
  }
  if (!mcpUrl) throw new AgentError(503, "invalid_agent_configuration");
  if (!existsSync(join(configDir, "state.json"))) throw new AgentError(503, "invalid_agent_configuration");
  return { configDir, mcpUrl };
}

function getOrIssueLocalMcpToken(configDir: string, mcpUrl: string): string {
  const statePath = join(configDir, "state.json");
  if (!existsSync(statePath)) throw new AgentError(503, "invalid_agent_configuration");
  try {
    const st = statSync(statePath);
    let entry = oauthCache.get(configDir);
    if (
      entry?.token &&
      entry.token.mcpUrl === mcpUrl &&
      entry.token.expiresAt - Date.now() > LOCAL_TOKEN_REFRESH_MARGIN_MS &&
      entry.token.ino === st.ino &&
      entry.token.mtimeMs === st.mtimeMs &&
      entry.token.size === st.size
    ) {
      return entry.token.value;
    }
    const config = loadConfig(configDir);
    if (!entry) {
      const oauth = new OAuthServer(configDir, config);
      if (oauthCache.size >= MAX_OAUTH_CACHE) {
        const oldest = oauthCache.keys().next().value;
        if (oldest !== undefined) oauthCache.delete(oldest);
      }
      entry = { oauth };
      oauthCache.set(configDir, entry);
    } else {
      entry.oauth.updateConfig(config);
    }
    const { token, expiresAt } = entry.oauth.issueAgentMcpToken(mcpUrl);
    const nextSt = statSync(statePath);
    entry.token = { value: token, expiresAt, mcpUrl, ino: nextSt.ino, mtimeMs: nextSt.mtimeMs, size: nextSt.size };
    return token;
  } catch (error) {
    if (error instanceof AgentError) throw error;
    throw new AgentError(503, "invalid_agent_configuration");
  }
}

function readRawToolsList(env: AgentTrackEnv): unknown[] {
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
    if (!key || /[\s\r\n\0]/.test(key)) throw new AgentError(503, "invalid_agent_configuration");
    raw.push({
      type: "mcp_server", name: "bothub", url: bothubUrl,
      headers: { Authorization: "Bearer " + key },
    });
  }
  return raw;
}

function buildConfiguredTools(env: AgentTrackEnv, mintLocalToken: boolean): AgentTool[] {
  const raw = readRawToolsList(env);
  const local = resolveLocalMcpUrl(env);
  if (local) {
    const token = mintLocalToken ? getOrIssueLocalMcpToken(local.configDir, local.mcpUrl) : PLACEHOLDER_LOCAL_TOKEN;
    raw.push({
      type: "mcp_server",
      name: "gemination_local",
      url: local.mcpUrl,
      headers: { Authorization: `Bearer ${token}` },
    });
  }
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

export function validateConfiguredTools(env: AgentTrackEnv = process.env): AgentTool[] {
  return buildConfiguredTools(env, false);
}

export function configuredTools(env: AgentTrackEnv = process.env): AgentTool[] {
  return buildConfiguredTools(env, true);
}

export function configuredToolSecrets(env: AgentTrackEnv = process.env): string[] {
  const secrets = new Set<string>();
  const keyFile = env.GEMINATION_BOTHUB_PEER_KEY_FILE?.trim();
  if (keyFile) {
    try {
      const key = readFileSync(resolve(expandTilde(keyFile)), "utf8").trim();
      if (key.length >= 8 && !/[\s\r\n\0]/.test(key)) secrets.add(key);
    } catch {
      // Ignore missing or unreadable files here; validation surfaces configuration errors.
    }
  }
  const toolsFile = env.GEMINATION_AGENT_TOOLS_FILE?.trim();
  if (toolsFile) {
    try {
      const parsed = JSON.parse(readFileSync(resolve(expandTilde(toolsFile)), "utf8")) as unknown;
      const list = Array.isArray(parsed) ? parsed : (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { tools?: unknown }).tools) ? (parsed as { tools: unknown[] }).tools : []);
      for (const tool of list) {
        if (typeof tool === "object" && tool !== null && (tool as { type?: unknown }).type === "mcp_server") {
          const headers = (tool as { headers?: unknown }).headers;
          if (typeof headers === "object" && headers !== null && !Array.isArray(headers)) {
            for (const secret of extractHeaderSecrets(headers as Record<string, unknown>)) {
              secrets.add(secret);
            }
          }
        }
      }
    } catch {
      // Ignore unreadable or malformed files here; validation surfaces configuration errors.
    }
  }
  return [...secrets];
}

/**
 * Attach server-configured tools to a direct Gemini Agent run without mutating
 * the caller's object. Tools supplied explicitly to the CLI/MCP endpoint keep
 * their names; server-configured MCP servers with the same name and duplicate
 * built-in tool entries replace caller entries so server configuration stays
 * authoritative.
 */
export function withConfiguredAgentTools(raw: unknown, env: AgentTrackEnv = process.env): unknown {
  const parsedRaw = z.object({ tools: z.array(z.unknown()).optional() }).passthrough().safeParse(raw);
  if (!parsedRaw.success) return raw;
  const validated = validateConfiguredTools(env);
  if (!validated.length) return raw;
  if (env.GEMINATION_AGENTS_ALLOW_PAID !== "1" || !env.GEMINI_API_KEY?.trim()) {
    return raw;
  }
  const tools = configuredTools(env);
  const configuredMcpNames = new Set(
    tools.flatMap((tool) => (tool.type === "mcp_server" ? [tool.name] : [])),
  );
  const configuredBuiltinTypes = new Set<string>(
    tools.flatMap((tool) => (tool.type !== "mcp_server" ? [tool.type] : [])),
  );
  const mcpName = z.object({ type: z.literal("mcp_server"), name: z.string() });
  const builtinType = z.object({ type: z.string() });
  const filtered = (parsedRaw.data.tools ?? []).filter((tool) => {
    const parsedMcp = mcpName.safeParse(tool);
    if (parsedMcp.success && configuredMcpNames.has(parsedMcp.data.name)) return false;
    const parsedType = builtinType.safeParse(tool);
    if (parsedType.success && parsedType.data.type !== "mcp_server" && configuredBuiltinTypes.has(parsedType.data.type)) {
      return false;
    }
    return true;
  });
  return { ...parsedRaw.data, tools: [...filtered, ...tools] };
}
