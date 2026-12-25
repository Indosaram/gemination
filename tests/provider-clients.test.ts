import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveProviderBaseUrl,
  runProviderConnect,
  runProviderLaunch,
  selectModelTiers,
} from "../src/provider-clients.ts";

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

describe("provider-clients connect & launch", () => {
  test("validates base URL rules and model tier selection", () => {
    expect(resolveProviderBaseUrl(undefined, 8083, {})).toBe("http://127.0.0.1:8083/v1");
    expect(() => resolveProviderBaseUrl("http://example.com/v1", undefined, {})).toThrow("loopback HTTP");
    expect(() => resolveProviderBaseUrl("http://127.0.0.1:8083/v1", 9000, {})).toThrow("Choose a base URL or --port");

    const tiers = selectModelTiers(["gemini-web", "gemini-web-fast", "gemini-web-2-5-pro", "gemini-web-carbon"]);
    expect(tiers.fast).toBe("gemini-web-fast");
    expect(tiers.flagship).toBe("gemini-web-carbon");
    expect(tiers.coding).toBe("gemini-web-2-5-pro");
  });

  test("provider connect preview and --write/--remove never write plaintext keys to disk", async () => {
    const fakeHome = makeTempDir("gemination-connect-home-");
    const cfgDir = makeTempDir("gemination-connect-cfg-");
    const codexPath = join(fakeHome, ".codex", "config.toml");
    const opencodePath = join(fakeHome, ".config", "opencode", "opencode.json");
    const ompAgentDir = join(fakeHome, ".omp", "agent");

    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    writeFileSync(codexPath, 'model = "gpt-5"\n', "utf8");
    mkdirSync(join(fakeHome, ".config", "opencode"), { recursive: true });
    writeFileSync(
      opencodePath,
      JSON.stringify({ provider: { other: { name: "Other" } }, mcp: { helper: { type: "local", command: ["echo"] } } }),
      "utf8",
    );

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/models") {
          return Response.json({
            object: "list",
            data: [{ id: "gemini-web" }, { id: "gemini-web-thinking" }, { id: "gemini-web-quick" }],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    cleanServers.push(server);
    const baseUrl = `http://127.0.0.1:${server.port}/v1`;
    const secretKey = "fixture-super-secret-token";
    const env = {
      HOME: fakeHome,
      PI_CODING_AGENT_DIR: ompAgentDir,
      GEMINATION_PROVIDER_API_KEY: secretKey,
    };

    const preview = await runProviderConnect({
      target: "all",
      baseUrlArg: baseUrl,
      configDir: cfgDir,
      env,
      homeDir: fakeHome,
      overridePaths: { codex: codexPath, opencode: opencodePath },
    });
    expect(preview).toContain(baseUrl);
    expect(preview).toContain("gemini-web-thinking");
    expect(preview).not.toContain(secretKey);

    await runProviderConnect({
      target: "all",
      baseUrlArg: baseUrl,
      write: true,
      configDir: cfgDir,
      env,
      homeDir: fakeHome,
      overridePaths: { codex: codexPath, opencode: opencodePath },
    });

    const codexRaw = readFileSync(codexPath, "utf8");
    expect(codexRaw).toContain('model = "gpt-5"');
    expect(codexRaw).toContain("# >>> gemination-provider begin >>>");
    expect(codexRaw).toContain('env_key = "GEMINATION_PROVIDER_API_KEY"');
    expect(codexRaw).toContain('wire_api = "responses"');
    expect(codexRaw).not.toContain(secretKey);

    const ocRaw = readFileSync(opencodePath, "utf8");
    expect(ocRaw).not.toContain(secretKey);
    const ocJson = JSON.parse(ocRaw) as {
      provider: Record<string, { options?: { baseURL?: string; apiKey?: string }; models?: Record<string, unknown> }>;
      mcp: Record<string, unknown>;
    };
    expect(ocJson.provider.other).toBeDefined();
    expect(ocJson.mcp.helper).toBeDefined();
    expect(ocJson.provider.gemination?.options?.baseURL).toBe(baseUrl);
    expect(ocJson.provider.gemination?.options?.apiKey).toBe("{env:GEMINATION_PROVIDER_API_KEY}");
    expect(ocJson.provider.gemination?.models?.["gemini-web-thinking"]).toBeDefined();
    expect(existsSync(join(ompAgentDir, "extensions", "gemination-provider.js"))).toBe(true);

    await runProviderConnect({
      target: "all",
      baseUrlArg: baseUrl,
      remove: true,
      configDir: cfgDir,
      env,
      homeDir: fakeHome,
      overridePaths: { codex: codexPath, opencode: opencodePath },
    });

    const codexAfter = readFileSync(codexPath, "utf8");
    expect(codexAfter).toContain('model = "gpt-5"');
    expect(codexAfter).not.toContain("[model_providers.gemination]");
    const ocAfter = JSON.parse(readFileSync(opencodePath, "utf8")) as { provider: Record<string, unknown> };
    expect(ocAfter.provider.gemination).toBeUndefined();
    expect(ocAfter.provider.other).toBeDefined();
    expect(existsSync(join(ompAgentDir, "extensions", "gemination-provider.js"))).toBe(false);

    // Refuse unmanaged Codex [model_providers.gemination] blocks.
    const unmanagedCodex = join(fakeHome, ".codex", "unmanaged.toml");
    writeFileSync(unmanagedCodex, '[model_providers.gemination]\nname = "User Custom"\n', "utf8");
    await expect(
      runProviderConnect({
        target: "codex",
        baseUrlArg: baseUrl,
        write: true,
        configDir: cfgDir,
        env,
        homeDir: fakeHome,
        overridePaths: { codex: unmanagedCodex },
      }),
    ).rejects.toThrow("관리 블록 밖");
  });

  test("provider launch --dry-run isolates Claude credentials and builds clean plans for all 4 clients", async () => {
    const fakeHome = makeTempDir("gemination-launch-home-");
    const cfgDir = makeTempDir("gemination-launch-cfg-");
    mkdirSync(join(fakeHome, ".claude", "skills"), { recursive: true });
    writeFileSync(join(fakeHome, ".claude", ".credentials.json"), '{"oauth":"sensitive"}', "utf8");
    writeFileSync(join(fakeHome, ".claude", "settings.json"), '{"user":"settings"}', "utf8");

    const missingKeyEnv = { HOME: fakeHome };
    await expect(
      runProviderLaunch({
        target: "claude",
        dryRun: true,
        configDir: cfgDir,
        env: missingKeyEnv,
        homeDir: fakeHome,
      }),
    ).rejects.toThrow("GEMINATION_PROVIDER_API_KEY");

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/") return new Response("ok");
        if (url.pathname === "/v1/models") {
          return Response.json({
            object: "list",
            data: [{ id: "gemini-web" }, { id: "gemini-web-pro" }, { id: "gemini-web-flash" }],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    cleanServers.push(server);

    const apiKey = "fixture-secret-launch-key-123";
    const env = {
      HOME: fakeHome,
      GEMINATION_PROVIDER_API_KEY: apiKey,
      GEMINATION_PROVIDER_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
    };

    const claudePlan = await runProviderLaunch({
      target: "claude",
      dryRun: true,
      configDir: cfgDir,
      env,
      homeDir: fakeHome,
      passthroughArgs: ["--verbose"],
    });
    expect(claudePlan.client).toBe("claude");
    expect(claudePlan.model).toBe("gemini-web-pro");
    expect(claudePlan.env.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:${server.port}`);
    expect(claudePlan.env.ANTHROPIC_API_KEY).toBe("***");
    expect(claudePlan.env.GEMINATION_PROVIDER_API_KEY).toBe("***");
    expect(claudePlan.args).toEqual(["--model", "gemini-web-pro", "--verbose"]);
    expect(claudePlan.isolatedConfigDir).toBeDefined();
    const isolated = claudePlan.isolatedConfigDir!;
    if (process.platform !== "win32") {
      expect(statSync(isolated).mode & 0o777).toBe(0o700);
    }
    expect(lstatSync(join(isolated, "skills")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(isolated, ".credentials.json"))).toBe(false);
    expect(existsSync(join(isolated, "settings.json"))).toBe(false);

    const codexPlan = await runProviderLaunch({
      target: "codex",
      model: "gemini-web-flash",
      dryRun: true,
      configDir: cfgDir,
      env,
      homeDir: fakeHome,
      passthroughArgs: ["--full-auto"],
    });
    expect(codexPlan.args).toContain('model_provider="gemination"');
    expect(codexPlan.args).toContain("-m");
    expect(codexPlan.args).toContain("gemini-web-flash");
    expect(codexPlan.args).toContain("--full-auto");

    const opencodePlan = await runProviderLaunch({
      target: "opencode",
      dryRun: true,
      configDir: cfgDir,
      env,
      homeDir: fakeHome,
    });
    expect(opencodePlan.env.OPENCODE_CONFIG_CONTENT).toContain("{env:GEMINATION_PROVIDER_API_KEY}");
    expect(opencodePlan.env.OPENCODE_CONFIG_CONTENT).not.toContain(apiKey);

    const agyPlan = await runProviderLaunch({
      target: "agy",
      dryRun: true,
      configDir: cfgDir,
      env,
      homeDir: fakeHome,
    });
    expect(agyPlan.env.GOOGLE_GEMINI_BASE_URL).toBe(`http://127.0.0.1:${server.port}`);
    expect(agyPlan.env.GEMINI_API_KEY).toBe("***");
    expect(agyPlan.args).toContain("--settings");
    expect(agyPlan.args).toContain('{"modelProvider":"gemini"}');
  });
});
