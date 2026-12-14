import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createProviderMcpServer, relayTaskFilePath } from "../src/provider-mcp.ts";
import { runProviderRelayCommand } from "../src/provider-relay.ts";

const tempDirs: string[] = [];
const cleanServers: Array<{ stop: (closeActive?: boolean) => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanServers.length > 0) {
    cleanServers.pop()!.stop(true);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function firstTextContent(res: unknown): string {
  const items = (res as { content?: Array<{ type: string; text: string }> }).content;
  return items?.[0]?.text ?? "";
}

describe("provider MCP relay server & worker", () => {
  test("exposes 4 tools, routes managed session with fallback, runs async worker, and shields secrets", async () => {
    const cfgDir = makeTempDir("gemination-relay-mcp-");
    const seenPaths: string[] = [];
    const seenKeys: string[] = [];

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ object: "list", data: [{ id: "gemini-web" }, { id: "gemini-web-thinking" }] });
        }
        if (url.pathname === "/v1/capabilities") {
          return Response.json({ object: "gemination.capabilities", contract_version: 1 });
        }
        if (url.pathname === "/v1/sessions/sess-fallback/chat/completions") {
          seenPaths.push(url.pathname);
          return new Response("not found", { status: 404 });
        }
        if (url.pathname === "/v1/chat/completions") {
          seenPaths.push(url.pathname);
          const idem = req.headers.get("Idempotency-Key");
          if (idem) seenKeys.push(idem);
          const body = (await req.json()) as { messages?: Array<{ content?: string }> };
          const lastMsg = body.messages?.[body.messages.length - 1]?.content ?? "";
          if (lastMsg.includes("SLOW_TASK")) {
            await Bun.sleep(150);
          }
          return Response.json(
            {
              id: "chatcmpl-1",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: "Reply leaked ghp_1234567890abcdef1234567890abcdef1234",
                  },
                },
              ],
            },
            { headers: { "X-Gemination-Continuation": "new" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    cleanServers.push(server);

    const mcpServer = createProviderMcpServer({
      configDir: cfgDir,
      projectRoot: process.cwd(),
      baseUrlArg: `http://127.0.0.1:${server.port}/v1`,
      env: {
        ...process.env,
        GEMINATION_PROVIDER_API_KEY: "test-relay-key",
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const client = new Client({ name: "relay-test", version: "0.0.1" }, { capabilities: {} });
    await client.connect(clientTransport);

    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        "gemini_web_models",
        "gemini_web_relay_chat",
        "gemini_web_task_cancel",
        "gemini_web_task_status",
      ]);

      const modelsRes = await client.callTool({ name: "gemini_web_models", arguments: {} }, CallToolResultSchema);
      const modelsPayload = JSON.parse(firstTextContent(modelsRes)) as {
        models: { data: Array<{ id: string }> };
      };
      expect(modelsPayload.models.data.some((m) => m.id === "gemini-web-thinking")).toBe(true);

      // Sync call with session_id falls back cleanly on 404 while preserving Idempotency-Key & masking secret.
      const syncRes = await client.callTool(
        {
          name: "gemini_web_relay_chat",
          arguments: {
            prompt: "Fallback session test",
            session_id: "sess-fallback",
            async: false,
          },
        },
        CallToolResultSchema,
      );
      const syncText = firstTextContent(syncRes);
      const syncData = JSON.parse(syncText) as { id: string; status: string; endpointUsed: string; reply: string };
      expect(syncData.status).toBe("completed");
      expect(syncData.endpointUsed).toEndWith("/v1/chat/completions");
      expect(syncData.reply).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
      expect(seenPaths).toEqual(["/v1/sessions/sess-fallback/chat/completions", "/v1/chat/completions"]);
      expect(seenKeys[0]).toBe(`relay-${syncData.id}`);

      // Async call spawns detached _relay-worker and polls via gemini_web_task_status.
      const asyncRes = await client.callTool(
        {
          name: "gemini_web_relay_chat",
          arguments: { prompt: "Async worker test", async: true, wait_ms: 0 },
        },
        CallToolResultSchema,
      );
      const asyncTask = JSON.parse(firstTextContent(asyncRes)) as { id: string; status: string };
      expect(asyncTask.id.startsWith("rt_")).toBe(true);

      const polled = await client.callTool(
        {
          name: "gemini_web_task_status",
          arguments: { task_id: asyncTask.id, wait_ms: 5000 },
        },
        CallToolResultSchema,
      );
      const polledData = JSON.parse(firstTextContent(polled)) as { status: string; reply: string };
      expect(polledData.status).toBe("completed");
      expect(polledData.reply).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");

      // Cancel slow async task cleanly.
      const slowRes = await client.callTool(
        {
          name: "gemini_web_relay_chat",
          arguments: { prompt: "SLOW_TASK cancel check", async: true, wait_ms: 0 },
        },
        CallToolResultSchema,
      );
      const slowTask = JSON.parse(firstTextContent(slowRes)) as { id: string };
      const canceled = await client.callTool(
        { name: "gemini_web_task_cancel", arguments: { task_id: slowTask.id } },
        CallToolResultSchema,
      );
      const canceledData = JSON.parse(firstTextContent(canceled)) as { status: string };
      expect(["canceled", "completed"]).toContain(canceledData.status);

      // Path traversal rejection in task_id.
      expect(() => relayTaskFilePath(cfgDir, "../evil")).toThrow("Invalid relay task ID");
      const badTaskRes = await client.callTool(
        { name: "gemini_web_task_status", arguments: { task_id: "../evil" } },
        CallToolResultSchema,
      );
      expect((badTaskRes as { isError?: boolean }).isError).toBe(true);
    } finally {
      await client.close();
      await mcpServer.close();
    }
  });
});

describe("provider relay bundle, hooks & install/uninstall", () => {
  test("builds valid Antigravity plugin (passes real agy plugin validate --strict) and hook handles /gemini-web", async () => {
    const outDir = makeTempDir("gemination-relay-build-");
    const cfgDir = makeTempDir("gemination-relay-cfg-");

    const buildOut = await runProviderRelayCommand({
      action: "build",
      output: outDir,
      configDir: cfgDir,
      projectRoot: process.cwd(),
      port: 8099,
      bunPath: process.execPath,
    });
    expect(buildOut).toContain(outDir);
    expect(existsSync(join(outDir, "plugin.json"))).toBe(true);
    expect(existsSync(join(outDir, "mcp_config.json"))).toBe(true);
    expect(existsSync(join(outDir, "hooks.json"))).toBe(true);
    expect(existsSync(join(outDir, "agents", "gemini-web-relay.md"))).toBe(true);
    expect(existsSync(join(outDir, "skills", "gemini-web", "SKILL.md"))).toBe(true);

    const agyBin = Bun.which("agy");
    if (agyBin) {
      const validate = Bun.spawnSync([agyBin, "plugin", "validate", "--strict", outDir], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(validate.exitCode).toBe(0);
    }

    // Verify PreInvocation hook behavior cleanly.
    const hookScript = join(outDir, "hooks", "pre-invocation.mjs");
    const matchRes = Bun.spawnSync([process.execPath, "run", hookScript], {
      stdin: Buffer.from(
        JSON.stringify({ invocationNum: 0, lastUserInput: "/gemini-web-think analyze architecture" }),
      ),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(matchRes.exitCode).toBe(0);
    const matchJson = JSON.parse(Buffer.from(matchRes.stdout).toString("utf8")) as {
      injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
    };
    const msg = matchJson.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(msg).toContain("gemini-web-relay");
    expect(msg).toContain("flash_lite");

    const noopRes = Bun.spawnSync([process.execPath, "run", hookScript], {
      stdin: Buffer.from(JSON.stringify({ invocationNum: 1, lastUserInput: "/gemini-web hi" })),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(noopRes.exitCode).toBe(0);
    expect(JSON.parse(Buffer.from(noopRes.stdout).toString("utf8"))).toEqual({});
  });

  test("installs & uninstalls agy and claude relays while preserving sibling configs and refusing unmanaged paths", async () => {
    const fakeHome = makeTempDir("gemination-relay-home-");
    const cfgDir = makeTempDir("gemination-relay-cfg2-");
    const geminiDir = join(fakeHome, ".gemini");
    const claudeDir = join(fakeHome, ".claude");
    const agyMcp = join(geminiDir, "config", "mcp_config.json");
    const claudeMcp = join(fakeHome, ".claude.json");
    mkdirSync(join(geminiDir, "config"), { recursive: true });
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(agyMcp, JSON.stringify({ mcpServers: { existing: { command: "echo", args: [] } } }), "utf8");
    writeFileSync(claudeMcp, JSON.stringify({ mcpServers: { existing: { command: "echo", args: [] } } }), "utf8");
    writeFileSync(
      join(claudeDir, "settings.json"),
      JSON.stringify({ hooks: { UserPromptSubmit: [{ matcher: "other", hooks: [{ type: "command", command: "echo hi" }] }] } }),
      "utf8",
    );

    const env = {
      HOME: fakeHome,
      GEMINI_CONFIG_DIR: geminiDir,
      CLAUDE_CONFIG_DIR: claudeDir,
    };

    await runProviderRelayCommand({
      action: "install",
      target: "all",
      configDir: cfgDir,
      projectRoot: process.cwd(),
      bunPath: process.execPath,
      env,
      homeDir: fakeHome,
    });

    expect(existsSync(join(geminiDir, "config", "plugins", "gemination-relay", "plugin.json"))).toBe(true);
    expect(existsSync(join(claudeDir, "agents", "gemini-web-relay.md"))).toBe(true);
    expect(existsSync(join(claudeDir, "commands", "gemini-web-think.md"))).toBe(true);
    expect(existsSync(join(claudeDir, "hooks", "gemination-relay.mjs"))).toBe(true);

    const agyMcpAfterInstall = JSON.parse(readFileSync(agyMcp, "utf8")) as { mcpServers: Record<string, unknown> };
    expect(agyMcpAfterInstall.mcpServers.existing).toBeDefined();
    expect(agyMcpAfterInstall.mcpServers["gemination-relay"]).toBeDefined();

    const claudeSettings = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8")) as {
      hooks: { UserPromptSubmit: Array<{ matcher: string }> };
    };
    expect(claudeSettings.hooks.UserPromptSubmit.length).toBe(2);

    const statusOut = await runProviderRelayCommand({
      action: "status",
      target: "all",
      configDir: cfgDir,
      env,
      homeDir: fakeHome,
    });
    expect(statusOut).toContain("plugin=installed");
    expect(statusOut).toContain("agent=true");

    await runProviderRelayCommand({
      action: "uninstall",
      target: "all",
      configDir: cfgDir,
      env,
      homeDir: fakeHome,
    });

    expect(existsSync(join(geminiDir, "config", "plugins", "gemination-relay"))).toBe(false);
    expect(existsSync(join(claudeDir, "agents", "gemini-web-relay.md"))).toBe(false);
    const agyMcpAfterUninstall = JSON.parse(readFileSync(agyMcp, "utf8")) as { mcpServers: Record<string, unknown> };
    expect(agyMcpAfterUninstall.mcpServers.existing).toBeDefined();
    expect(agyMcpAfterUninstall.mcpServers["gemination-relay"]).toBeUndefined();

    // Refuse overwriting an unmanaged Antigravity plugin dir lacking .gemination-managed.
    const unmanagedPlugin = join(geminiDir, "config", "plugins", "gemination-relay");
    mkdirSync(unmanagedPlugin, { recursive: true });
    writeFileSync(join(unmanagedPlugin, "plugin.json"), '{"name":"gemination-relay"}', "utf8");
    await expect(
      runProviderRelayCommand({
        action: "install",
        target: "agy",
        configDir: cfgDir,
        projectRoot: process.cwd(),
        env,
        homeDir: fakeHome,
      }),
    ).rejects.toThrow("unmanaged");
  });
});
