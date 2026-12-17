import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeAgentChat } from "../src/agents-track.ts";
import { defaultConfig, saveConfig } from "../src/config.ts";
import { startGeminationHttpServer, type GeminationHttpServerHandle } from "../src/http-server.ts";
import { OAuthServer } from "../src/oauth.ts";
import { ProcessManager } from "../src/process-manager.ts";
import { AuditLogger } from "../src/security.ts";

const envNames = [
  "GEMINI_API_KEY", "GEMINATION_AGENTS_ALLOW_PAID", "GEMINATION_AGENTS_STATE_DIR",
  "GEMINATION_AGENT_WAIT_MS", "GEMINATION_AGENT_POLL_MS", "GEMINATION_CONFIG_DIR",
  "GEMINATION_AGENTS_LOCAL_MCP", "GEMINATION_AGENTS_LOCAL_MCP_URL", "OMATION_MEMORY_WRITER",
];
const localFetch = globalThis.fetch;

describe("Gemini Agent local MCP bridge", () => {
  let previous: Record<string, string | undefined>;
  let workspaceDir: string;
  let configDir: string;
  let serverHandle: GeminationHttpServerHandle;
  let processManager: ProcessManager;
  let stateDir: string;
  let upstream: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

  beforeEach(() => {
    previous = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
    workspaceDir = mkdtempSync(join(tmpdir(), "gemination-agent-local-ws-"));
    configDir = mkdtempSync(join(tmpdir(), "gemination-agent-local-cfg-"));
    stateDir = mkdtempSync(join(tmpdir(), "gemination-agent-local-state-"));
    const config = defaultConfig();
    config.port = 0;
    config.roots = [realpathSync(workspaceDir)];
    saveConfig(config, configDir);
    const oauth = new OAuthServer(configDir, config);
    processManager = new ProcessManager();
    serverHandle = startGeminationHttpServer({
      config,
      configDir,
      oauth,
      audit: new AuditLogger(configDir),
      processManager,
    });
    process.env.GEMINI_API_KEY = crypto.randomUUID();
    process.env.GEMINATION_AGENTS_ALLOW_PAID = "1";
    process.env.GEMINATION_AGENTS_STATE_DIR = stateDir;
    process.env.GEMINATION_AGENT_POLL_MS = "1";
    process.env.GEMINATION_AGENT_WAIT_MS = "5000";
    process.env.GEMINATION_CONFIG_DIR = configDir;
    process.env.GEMINATION_AGENTS_LOCAL_MCP = "1";
    process.env.GEMINATION_AGENTS_LOCAL_MCP_URL = serverHandle.localBaseUrl + "/mcp";
    process.env.OMATION_MEMORY_WRITER = "off";
    upstream = spyOn(globalThis, "fetch");
  });

  afterEach(async () => {
    upstream.mockRestore();
    processManager.stopAll();
    await serverHandle.stop();
    rmSync(workspaceDir, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("an issued agent token can call the real local MCP server and read a workspace file", async () => {
    writeFileSync(join(workspaceDir, "hello.txt"), "hello from local MCP\n");
    const calls: Array<{ url: string; body: unknown }> = [];
    upstream.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith("https://generativelanguage.googleapis.com/")) {
        return localFetch(input, init);
      }
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (calls.length === 1) return Response.json({ id: "i_local", status: "in_progress" });
      return Response.json({
        id: "i_local", status: "completed", environment_id: "env_local",
        steps: [{ type: "model_output", content: [{ type: "text", text: "local complete" }] }],
      });
    }) as unknown as typeof fetch);

    const result = await completeAgentChat(JSON.stringify({
      model: "gemini-agents", messages: [{ role: "user", content: "read hello" }],
    }), "e2e-local-mcp");
    expect(result.body.choices[0].message.content).toBe("local complete");
    const tools = (calls[0]!.body as { tools?: Array<Record<string, unknown>> }).tools ?? [];
    const local = tools.find((tool) => tool.type === "mcp_server" && tool.name === "gemination_local") as
      | { url: string; headers: Record<string, string> }
      | undefined;
    expect(local?.url).toBe(serverHandle.localBaseUrl + "/mcp");
    expect(local?.headers.Authorization).toMatch(/^Bearer gma_/);
    expect(upstream).toHaveBeenCalledTimes(2);

    const mcpPost = (payload: unknown) => localFetch(local!.url, {
      method: "POST",
      headers: {
        Authorization: local!.headers.Authorization,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(payload),
    });
    const init = await mcpPost({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "agent-local-test", version: "1" } },
    });
    expect(init.status).toBe(200);
    const listed = await mcpPost({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const toolsJson = await listed.json() as { result: { tools: Array<{ name: string }> } };
    expect(toolsJson.result.tools.map((tool) => tool.name)).toContain("read_file");
    const read = await mcpPost({
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "read_file", arguments: { path: "hello.txt" } },
    });
    expect(read.status).toBe(200);
    const readText = (await read.json() as { result: { content: Array<{ text: string }> } }).result.content[0]?.text ?? "";
    const wrapped = /^\[UNTRUSTED_TOOL_OUTPUT:([0-9a-f]{12}) tool=read_file [^\]]+\]\n([\s\S]*)\n\[\/UNTRUSTED_TOOL_OUTPUT:\1\]$/.exec(readText);
    expect(wrapped).not.toBeNull();
    expect(wrapped![2]).toContain("hello from local MCP");

    const missing = await mcpPost({
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "read_file", arguments: { path: "missing.txt" } },
    });
    expect(missing.status).toBe(200);
    const missingBody = await missing.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(missingBody.result.isError).toBe(true);
    expect(missingBody.result.content[0]?.text).toMatch(/^\[UNTRUSTED_TOOL_OUTPUT:([0-9a-f]{12}) tool=read_file /);
  });
});
