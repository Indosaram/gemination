import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createAccount, readAccountsFile, writeAccountsFile } from "../src/accounts.ts";
import { defaultConfig } from "../src/config.ts";
import { startGeminationHttpServer } from "../src/http-server.ts";
import {
  detectLocalClients,
  getClientConfigPath,
  registerLocalClient,
  resolveLocalMcpClientId,
  unregisterLocalClient,
} from "../src/mcp-clients.ts";
import { OAuthServer } from "../src/oauth.ts";
import { ProcessManager } from "../src/process-manager.ts";
import { ensureRotationCore } from "../src/rotation-client.ts";
import { AuditLogger } from "../src/security.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Local MCP clients registry (src/mcp-clients.ts)", () => {
  test("resolves OS-specific config paths for gemini-cli, claude-desktop, cursor, omp, and antigravity", () => {
    expect(getClientConfigPath("gemini-cli", { homeDir: "/home/alice", platform: "linux" })).toBe(
      join("/home/alice", ".gemini", "settings.json"),
    );
    expect(getClientConfigPath("claude-desktop", { homeDir: "/Users/alice", platform: "darwin" })).toBe(
      join("/Users/alice", "Library", "Application Support", "Claude", "claude_desktop_config.json"),
    );
    expect(
      getClientConfigPath("claude-desktop", {
        homeDir: "C:\\Users\\alice",
        platform: "win32",
        env: { APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
      }),
    ).toBe(join("C:\\Users\\alice\\AppData\\Roaming", "Claude", "claude_desktop_config.json"));
    expect(getClientConfigPath("cursor", { homeDir: "/home/alice", platform: "linux" })).toBe(
      join("/home/alice", ".cursor", "mcp.json"),
    );
    expect(getClientConfigPath("omp", { homeDir: "/home/alice", platform: "linux", env: {} })).toBe(
      join("/home/alice", ".omp", "agent", "mcp.json"),
    );
    expect(
      getClientConfigPath("omp", {
        homeDir: "/home/alice",
        platform: "linux",
        env: { PI_CODING_AGENT_DIR: "/srv/omp-agent" },
      }),
    ).toBe(join("/srv/omp-agent", "mcp.json"));
    expect(
      getClientConfigPath("omp", {
        homeDir: "/home/alice",
        platform: "linux",
        env: { OMP_PROFILE: "work" },
      }),
    ).toBe(join("/home/alice", ".omp", "profiles", "work", "agent", "mcp.json"));
    expect(
      getClientConfigPath("omp", {
        homeDir: "/home/alice",
        platform: "linux",
        env: { PI_CONFIG_DIR: "/srv/omp-config" },
      }),
    ).toBe(join("/srv/omp-config", "agent", "mcp.json"));
    expect(getClientConfigPath("antigravity", { homeDir: "/Users/alice", platform: "darwin", env: {} })).toBe(
      join("/Users/alice", ".gemini", "config", "mcp_config.json"),
    );
    expect(
      getClientConfigPath("antigravity", {
        homeDir: "/home/alice",
        platform: "linux",
        env: { GEMINI_CONFIG_DIR: "/srv/gemini" },
      }),
    ).toBe(join("/srv/gemini", "config", "mcp_config.json"));
  });

  test("accepts agy as the Antigravity client name and rejects unknown names", () => {
    expect(resolveLocalMcpClientId("agy")).toBe("antigravity");
    expect(resolveLocalMcpClientId(" AGY ")).toBe("antigravity");
    expect(resolveLocalMcpClientId("antigravity")).toBe("antigravity");
    expect(resolveLocalMcpClientId("omp")).toBe("omp");
    expect(resolveLocalMcpClientId("gemini-cli")).toBe("gemini-cli");
    expect(resolveLocalMcpClientId("vscode")).toBeNull();
    expect(resolveLocalMcpClientId(undefined)).toBeNull();
  });

  test("registerLocalClient preserves existing keys & sibling servers, backs up existing config, and unregisters cleanly", () => {
    const fakeHome = makeTempDir("gemination-client-home-");
    const cfgDir = makeTempDir("gemination-client-cfg-");
    const geminiSettings = join(fakeHome, ".gemini", "settings.json");
    mkdirSync(join(fakeHome, ".gemini"), { recursive: true });
    writeFileSync(
      geminiSettings,
      JSON.stringify({
        selectedAuthType: "oauth-personal",
        mcpServers: { existingTool: { command: "npx", args: ["-y", "demo"] } },
      }),
      "utf8",
    );

    const reg = registerLocalClient("gemini-cli", process.cwd(), cfgDir, {
      overridePath: geminiSettings,
      bunPath: "/custom/bun",
    });
    expect(reg.configPath).toBe(geminiSettings);
    expect(existsSync(`${geminiSettings}.gemination.bak`)).toBe(true);

    const updated = JSON.parse(readFileSync(geminiSettings, "utf8")) as {
      selectedAuthType: string;
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(updated.selectedAuthType).toBe("oauth-personal");
    expect(updated.mcpServers.existingTool?.command).toBe("npx");
    expect(updated.mcpServers.gemination?.command).toBe("/custom/bun");
    expect(updated.mcpServers.gemination?.args).toContain("stdio");

    const detected = detectLocalClients(process.cwd(), cfgDir, {
      bunPath: "/custom/bun",
      overrides: {
        "gemini-cli": geminiSettings,
        "claude-desktop": join(fakeHome, "claude.json"),
        cursor: join(fakeHome, "cursor.json"),
      },
    });
    const gemStatus = detected.clients.find((c) => c.id === "gemini-cli");
    expect(gemStatus?.registered).toBe(true);
    expect(gemStatus?.upToDate).toBe(true);

    const staleDetected = detectLocalClients(process.cwd(), cfgDir, {
      bunPath: "/other/bun",
      overrides: {
        "gemini-cli": geminiSettings,
        "claude-desktop": join(fakeHome, "claude.json"),
        cursor: join(fakeHome, "cursor.json"),
      },
    });
    const staleGem = staleDetected.clients.find((c) => c.id === "gemini-cli");
    expect(staleGem?.registered).toBe(true);
    expect(staleGem?.upToDate).toBe(false);

    const unreg = unregisterLocalClient("gemini-cli", { overridePath: geminiSettings });
    expect(unreg.removed).toBe(true);
    const unregAgain = unregisterLocalClient("gemini-cli", { overridePath: geminiSettings });
    expect(unregAgain.removed).toBe(false);
    const unregMissing = unregisterLocalClient("cursor", { overridePath: join(fakeHome, "missing.json") });
    expect(unregMissing.removed).toBe(false);
    const afterRemove = JSON.parse(readFileSync(geminiSettings, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(afterRemove.mcpServers.gemination).toBeUndefined();
    expect(afterRemove.mcpServers.existingTool).toBeDefined();
  });

  test("registerLocalClient refuses to overwrite malformed existing JSON config", () => {
    const dir = makeTempDir("gemination-badjson-");
    const badPath = join(dir, "settings.json");
    writeFileSync(badPath, "{ invalid json !!!", "utf8");

    expect(() =>
      registerLocalClient("gemini-cli", process.cwd(), dir, { overridePath: badPath }),
    ).toThrow("올바르지 않아 수정하지 않았습니다");
    expect(() => unregisterLocalClient("gemini-cli", { overridePath: badPath })).toThrow(
      "올바르지 않아 해제하지 않았습니다",
    );
    expect(readFileSync(badPath, "utf8")).toBe("{ invalid json !!!");
  });

  test("connect snippet & status CLI commands execute cleanly without errors", () => {
    const cfgDir = makeTempDir("gemination-connect-cli-");
    const snippetRes = Bun.spawnSync(
      [process.execPath, "run", "src/cli.ts", "connect", "snippet", "--config-dir", cfgDir],
      { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" },
    );
    expect(snippetRes.exitCode).toBe(0);
    const snippetJson = JSON.parse(Buffer.from(snippetRes.stdout).toString("utf8")) as {
      mcpServers: { gemination: { args: string[] } };
    };
    expect(snippetJson.mcpServers.gemination.args).toContain("stdio");

    const statusRes = Bun.spawnSync(
      [process.execPath, "run", "src/cli.ts", "connect", "status", "--config-dir", cfgDir],
      { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" },
    );
    expect(statusRes.exitCode).toBe(0);
    expect(Buffer.from(statusRes.stdout).toString("utf8")).toContain("gemini-cli");
  });
  test("registerLocalClient writes an explicit stdio transport for omp and keeps sibling servers", () => {
    const dir = makeTempDir("gemination-omp-client-");
    const ompConfig = join(dir, "agent", "mcp.json");
    mkdirSync(join(dir, "agent"), { recursive: true });
    writeFileSync(
      ompConfig,
      JSON.stringify({ mcpServers: { rea: { type: "stdio", command: "npx", args: ["-y", "rea"] } } }),
      "utf8",
    );

    const reg = registerLocalClient("omp", process.cwd(), dir, {
      overridePath: ompConfig,
      bunPath: "/custom/bun",
    });
    const written = JSON.parse(readFileSync(ompConfig, "utf8")) as {
      mcpServers: Record<string, { type?: string; command?: string; args?: string[] }>;
    };
    expect(written.mcpServers.gemination?.type).toBe("stdio");
    expect(written.mcpServers.gemination?.command).toBe("/custom/bun");
    expect(written.mcpServers.gemination?.args).toContain("stdio");
    expect(written.mcpServers.rea?.command).toBe("npx");
    expect(reg.configPath).toBe(ompConfig);

    const detected = detectLocalClients(process.cwd(), dir, {
      bunPath: "/custom/bun",
      overrides: { omp: ompConfig },
    });
    const ompStatus = detected.clients.find((c) => c.id === "omp");
    expect(ompStatus?.registered).toBe(true);
    expect(ompStatus?.upToDate).toBe(true);

    expect(unregisterLocalClient("omp", { overridePath: ompConfig }).removed).toBe(true);
    const after = JSON.parse(readFileSync(ompConfig, "utf8")) as { mcpServers: Record<string, unknown> };
    expect(after.mcpServers.gemination).toBeUndefined();
    expect(after.mcpServers.rea).toBeDefined();
  });

  test("registers Antigravity through its shared Gemini config and leaves its other servers alone", () => {
    const dir = makeTempDir("gemination-agy-client-");
    const agyConfig = join(dir, "config", "mcp_config.json");
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(
      agyConfig,
      JSON.stringify({ mcpServers: { rea: { command: "/usr/local/bin/rea-mcp", args: [] } } }),
      "utf8",
    );

    // The owner-facing name is `agy`; it resolves to the same file as `antigravity`.
    expect(resolveLocalMcpClientId("agy")).toBe("antigravity");
    const reg = registerLocalClient("antigravity", process.cwd(), dir, {
      overridePath: agyConfig,
      bunPath: "/custom/bun",
    });
    expect(reg.configPath).toBe(agyConfig);

    const written = JSON.parse(readFileSync(agyConfig, "utf8")) as {
      mcpServers: Record<string, { type?: string; command?: string; args?: string[] }>;
    };
    expect(written.mcpServers.gemination?.command).toBe("/custom/bun");
    expect(written.mcpServers.gemination?.args).toContain("stdio");
    expect(written.mcpServers.rea?.command).toBe("/usr/local/bin/rea-mcp");

    const detected = detectLocalClients(process.cwd(), dir, {
      bunPath: "/custom/bun",
      overrides: { antigravity: agyConfig },
    });
    const agyStatus = detected.clients.find((c) => c.id === "antigravity");
    expect(agyStatus?.registered).toBe(true);
    expect(agyStatus?.upToDate).toBe(true);

    expect(unregisterLocalClient("antigravity", { overridePath: agyConfig }).removed).toBe(true);
    const after = JSON.parse(readFileSync(agyConfig, "utf8")) as { mcpServers: Record<string, unknown> };
    expect(after.mcpServers.gemination).toBeUndefined();
    expect(after.mcpServers.rea).toBeDefined();
  });

  test("resolves aliases and OS paths for claude-code, codex, and opencode", () => {
    expect(resolveLocalMcpClientId("claude")).toBe("claude-code");
    expect(resolveLocalMcpClientId("claude-code")).toBe("claude-code");
    expect(resolveLocalMcpClientId("codex")).toBe("codex");
    expect(resolveLocalMcpClientId("opencode")).toBe("opencode");

    expect(
      getClientConfigPath("claude-code", { homeDir: "/Users/alice", env: {} }),
    ).toBe(join("/Users/alice", ".claude.json"));
    expect(
      getClientConfigPath("claude-code", { homeDir: "/Users/alice", env: { CLAUDE_CONFIG_DIR: "/srv/claude" } }),
    ).toBe(join("/srv/claude", ".claude.json"));
    expect(
      getClientConfigPath("codex", { homeDir: "/home/alice", env: {} }),
    ).toBe(join("/home/alice", ".codex", "config.toml"));
    expect(
      getClientConfigPath("codex", { homeDir: "/home/alice", env: { CODEX_HOME: "/srv/codex" } }),
    ).toBe(join("/srv/codex", "config.toml"));
    expect(
      getClientConfigPath("opencode", { homeDir: "/home/alice", platform: "linux", env: {} }),
    ).toBe(join("/home/alice", ".config", "opencode", "opencode.json"));
    expect(
      getClientConfigPath("opencode", {
        homeDir: "C:\\Users\\alice",
        platform: "win32",
        env: { APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
      }),
    ).toBe(join("C:\\Users\\alice\\AppData\\Roaming", "opencode", "opencode.json"));
  });

  test("registers and unregisters claude-code, opencode, and managed codex TOML safely", () => {
    const dir = makeTempDir("gemination-new-clients-");
    const claudeCfg = join(dir, ".claude.json");
    writeFileSync(claudeCfg, JSON.stringify({ mcpServers: { sibling: { command: "echo", args: [] } } }), "utf8");
    registerLocalClient("claude-code", process.cwd(), dir, { overridePath: claudeCfg, bunPath: "/custom/bun" });
    const claudeJson = JSON.parse(readFileSync(claudeCfg, "utf8")) as {
      mcpServers: Record<string, { type?: string; command?: string; args?: string[] }>;
    };
    expect(claudeJson.mcpServers.gemination?.type).toBe("stdio");
    expect(claudeJson.mcpServers.gemination?.command).toBe("/custom/bun");
    expect(claudeJson.mcpServers.sibling?.command).toBe("echo");

    const opencodeCfg = join(dir, "opencode.json");
    writeFileSync(opencodeCfg, JSON.stringify({ mcp: { other: { type: "local", command: ["echo"] } } }), "utf8");
    registerLocalClient("opencode", process.cwd(), dir, { overridePath: opencodeCfg, bunPath: "/custom/bun" });
    const ocJson = JSON.parse(readFileSync(opencodeCfg, "utf8")) as {
      mcp: Record<string, { type?: string; command?: string[]; enabled?: boolean }>;
    };
    expect(ocJson.mcp.gemination?.type).toBe("local");
    expect(ocJson.mcp.gemination?.enabled).toBe(true);
    expect(ocJson.mcp.gemination?.command?.[0]).toBe("/custom/bun");
    expect(ocJson.mcp.gemination?.command).toContain("stdio");
    expect(ocJson.mcp.other?.type).toBe("local");

    const codexToml = join(dir, "config.toml");
    writeFileSync(codexToml, 'model = "gpt-5"\n', "utf8");
    registerLocalClient("codex", process.cwd(), dir, { overridePath: codexToml, bunPath: "/custom/bun" });
    const codexRaw = readFileSync(codexToml, "utf8");
    expect(codexRaw).toContain('model = "gpt-5"');
    expect(codexRaw).toContain("# >>> gemination-mcp begin >>>");
    expect(codexRaw).toContain("[mcp_servers.gemination]");

    const detected = detectLocalClients(process.cwd(), dir, {
      bunPath: "/custom/bun",
      overrides: { "claude-code": claudeCfg, opencode: opencodeCfg, codex: codexToml },
    });
    for (const id of ["claude-code", "opencode", "codex"] as const) {
      const status = detected.clients.find((c) => c.id === id);
      expect(status?.registered).toBe(true);
      expect(status?.upToDate).toBe(true);
    }

    expect(unregisterLocalClient("claude-code", { overridePath: claudeCfg }).removed).toBe(true);
    expect(unregisterLocalClient("opencode", { overridePath: opencodeCfg }).removed).toBe(true);
    expect(unregisterLocalClient("codex", { overridePath: codexToml }).removed).toBe(true);
    const codexAfter = readFileSync(codexToml, "utf8");
    expect(codexAfter).toContain('model = "gpt-5"');
    expect(codexAfter).not.toContain("[mcp_servers.gemination]");

    // Refuse mutating an unmanaged [mcp_servers.gemination] section in config.toml.
    const unmanagedToml = join(dir, "unmanaged.toml");
    writeFileSync(unmanagedToml, '[mcp_servers.gemination]\ncommand = "custom"\n', "utf8");
    expect(() =>
      registerLocalClient("codex", process.cwd(), dir, { overridePath: unmanagedToml }),
    ).toThrow("관리 블록 밖");
    expect(() => unregisterLocalClient("codex", { overridePath: unmanagedToml })).toThrow("관리 블록 밖");
  });
});

describe("MCP stdio transport end-to-end", () => {
  test("stdio --code-mode opts into a local tool registry for this launch only", async () => {
    const ws = realpathSync(makeTempDir("gemination-code-root-"));
    const cfgDir = makeTempDir("gemination-code-cfg-");
    const settings = JSON.stringify({ ...defaultConfig(), roots: [ws], allowShell: true, allowWrite: true });
    writeFileSync(join(cfgDir, "config.json"), settings);
    writeFileSync(join(ws, "sample.txt"), "batch fixture");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["run", join(process.cwd(), "src", "cli.ts"), "stdio", "--config-dir", cfgDir, "--code-mode"],
      cwd: process.cwd(),
      stderr: "pipe",
    });
    const client = new Client({ name: "local-batch-test", version: "1" });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.map(t => t.name).sort()).toEqual(["execute_code", "search_tools"]);
      const reply = await client.callTool({
        name: "execute_code",
        arguments: { language: "ts", code: 'return await gemination.read_file({ path: "sample.txt" })' },
      });
      expect(reply.isError).not.toBe(true);
      expect(JSON.stringify(reply.content)).toContain("batch fixture");
    } finally {
      await client.close();
    }
    expect(readFileSync(join(cfgDir, "config.json"), "utf8")).toBe(settings);
  }, 30_000);

  test("the CLI refuses Code Mode outside stdio and for restricted stdio profiles", () => {
    const ws = realpathSync(makeTempDir("gemination-code-restricted-"));
    const cfgDir = makeTempDir("gemination-code-refusal-");
    for (const args of [["config", "get"], ["stdio", "--read-only"], ["stdio", "--no-shell"]]) {
      const child = Bun.spawnSync({
        cmd: [process.execPath, "run", join(process.cwd(), "src", "cli.ts"), ...args,
          "--code-mode", "--config-dir", cfgDir, "--root", ws],
        stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      expect(child.exitCode).toBe(1);
      expect(child.stderr.toString()).toMatch(/--code-mode is only available|Code Mode requires local stdio/);
    }
  }, 30_000);

  test("serves the local tools plus account rotation over stdio without OAuth or tunnel", async () => {
    const ws = realpathSync(makeTempDir("gemination-stdio-ws-"));
    const outside = realpathSync(makeTempDir("gemination-stdio-out-"));
    const cfgDir = makeTempDir("gemination-stdio-cfg-");

    writeFileSync(join(ws, "sample.txt"), "API_TOKEN=ghp_1234567890abcdef1234567890abcdef1234\n", "utf8");
    writeFileSync(join(outside, "nope.txt"), "outside\n", "utf8");

    const cfg = defaultConfig();
    cfg.roots = [ws];
    writeFileSync(join(cfgDir, "config.json"), JSON.stringify(cfg, null, 2), "utf8");

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["run", join(process.cwd(), "src", "cli.ts"), "stdio", "--config-dir", cfgDir],
      cwd: process.cwd(),
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-test-client", version: "1.0.0" });

    try {
      await client.connect(transport);
      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name);
      for (const required of [
        "local_info",
        "read_file",
        "read_image",
        "write_file",
        "edit_file",
        "undo_file",
        "trash_file",
        "move_file",
        "fetch_chat_images",
        "list_directory",
        "search_files",
        "run_command",
        "start_process",
        "poll_process",
        "wait_process",
        "stop_process",
        "list_processes",
        "git_inspect",
        "accounts_status",
        "accounts_wait_ready",
        "work_context",
      ]) {
        expect(names).toContain(required);
      }
      // The original local tools keep their contracts; rotation adds tools, it does not replace any.
      expect(names.filter((name) => !name.startsWith("accounts_") && name !== "work_context")).toHaveLength(18);

      const info = await client.callTool({ name: "local_info", arguments: {} });
      expect(info.isError).not.toBe(true);

      const readRes = await client.callTool({ name: "read_file", arguments: { path: "sample.txt" } });
      const text = (readRes.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(text).not.toContain("ghp_1234567890");
      expect(text).toContain("hidden]");

      const escaped = await client.callTool({
        name: "write_file",
        arguments: { path: join(outside, "pwn.txt"), content: "x" },
      });
      expect(escaped.isError).toBe(true);
    } finally {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    }
  });

  test("a fresh named profile reads work recorded over MCP and handed off by the CLI", async () => {
    const base = makeTempDir("gemination-stdio-handoff-");
    createAccount(base, "work");
    createAccount(base, "next");
    writeAccountsFile(base, { ...readAccountsFile(base), active: "work", order: ["work", "next"] });
    const cli = join(import.meta.dir, "../src/cli.ts");
    const env = { GEMINATION_CONFIG_DIR: base, GEMINATION_ROTATION_CORE: ensureRotationCore() };
    const workKey = "connector-release";
    async function callWorkContext(profile: string, args: Record<string, unknown>) {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["--no-env-file", "run", cli, "stdio", "--profile", profile],
        env,
        stderr: "pipe",
      });
      const client = new Client({ name: "handoff-test", version: "1.0.0" });
      try {
        await client.connect(transport);
        const result = CallToolResultSchema.parse(await client.callTool({
          name: "work_context", arguments: { work_key: workKey, ...args },
        }));
        const content = result.content[0];
        if (result.isError || content?.type !== "text") throw new Error(JSON.stringify(result));
        return JSON.parse(content.text);
      } finally {
        await client.close();
        await transport.close();
      }
    }

    await callWorkContext("work", {
      action: "record", account: "work", progress_summary: "reviewed the connector", open_files: ["src/cli.ts"], thread_id: "review-7",
    });
    const handoff = Bun.spawnSync([
      process.execPath, "--no-env-file", "run", cli, "profiles", "failure", "work",
      "--signal", "quota_exceeded", "--work-key", workKey,
    ], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe", timeout: 5_000 });
    expect(handoff.exitCode).toBe(0);

    expect(await callWorkContext("next", { action: "get" })).toMatchObject({
      context: {
        workKey, lastProgressSummary: "reviewed the connector", openFiles: ["src/cli.ts"], threadId: "review-7", lastAccount: "next",
        handoffs: [{ from: "work", to: "next", at: expect.any(Number), note: "실패 신호 quota_exceeded" }],
      },
    });
  }, 15_000);
});

describe("Studio context-pack & local client HTTP endpoints", () => {
  test("context-pack includes shielded workspace tree & blocks traversal; client register validates ID", async () => {
    const ws = realpathSync(makeTempDir("gemination-ctx-ws-"));
    const outside = realpathSync(makeTempDir("gemination-ctx-out-"));
    const cfgDir = makeTempDir("gemination-ctx-cfg-");
    mkdirSync(join(ws, "src"), { recursive: true });
    const filePath = join(ws, "src", "app.ts");
    writeFileSync(filePath, "export const ok = true;\n", "utf8");
    writeFileSync(join(outside, "outside.txt"), "secret\n", "utf8");

    const cfg = defaultConfig();
    cfg.port = 0;
    cfg.roots = [ws];
    const oauth = new OAuthServer(cfgDir, cfg);
    const pm = new ProcessManager();
    const audit = new AuditLogger(cfgDir);
    const server = startGeminationHttpServer({
      config: cfg,
      configDir: cfgDir,
      oauth,
      audit,
      processManager: pm,
    });

    try {
      const html = await (await fetch(`${server.studioBaseUrl}/`)).text();
      const csrf = html.match(/<meta name="gemination-csrf" content="([a-f0-9]+)">/)?.[1] ?? "";
      expect(csrf.length).toBeGreaterThan(10);

      const status = (await (await fetch(`${server.studioBaseUrl}/_local/status`)).json()) as {
        localClients?: { clients: Array<{ id: string }> };
      };
      expect(status.localClients?.clients.some((c) => c.id === "gemini-cli")).toBe(true);

      const badClient = await fetch(`${server.studioBaseUrl}/_local/clients/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemination-Local-Token": csrf },
        body: JSON.stringify({ client: "unknown-client" }),
      });
      expect(badClient.status).toBe(400);

      const badRoot = await fetch(`${server.studioBaseUrl}/_local/context-pack`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemination-Local-Token": csrf },
        body: JSON.stringify({ root: outside, prompt: "hello" }),
      });
      expect(badRoot.status).toBe(403);

      const fileAsRoot = await fetch(`${server.studioBaseUrl}/_local/context-pack`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemination-Local-Token": csrf },
        body: JSON.stringify({ root: filePath, prompt: "hello" }),
      });
      expect(fileAsRoot.status).toBe(400);

      const okPack = await fetch(`${server.studioBaseUrl}/_local/context-pack`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemination-Local-Token": csrf },
        body: JSON.stringify({
          root: ws,
          prompt: "Check key sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD please",
        }),
      });
      expect(okPack.status).toBe(200);
      const json = (await okPack.json()) as { composedPrompt: string };
      expect(json.composedPrompt).toContain("src/app.ts");
      expect(json.composedPrompt).toContain("[OpenAI key hidden]");
      expect(json.composedPrompt).not.toContain("sk-proj-");
    } finally {
      pm.stopAll();
      await server.stop();
    }
  });
});
