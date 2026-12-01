import { YAML } from "bun";
import { describe, expect, test } from "bun:test";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerOmpProvider } from "../src/omp-provider.ts";

const baseUrl = "http://127.0.0.1:8042/v1";
const gemination = {
  baseUrl,
  api: "openai-completions",
  apiKey: "GEMINATION_PROVIDER_API_KEY",
  discovery: { type: "openai-models-list" },
} as const;

const configDirName = "test-omp-config";
const registrationScript = `
  const { registerOmpProvider } = await import(${JSON.stringify(new URL("../src/omp-provider.ts", import.meta.url).href)});
  console.log(registerOmpProvider(process.argv[1]));
`;

function withOmpConfig(
  run: (root: string) => void,
  profiles?: { readonly OMP_PROFILE?: string; readonly PI_PROFILE?: string },
): void {
  const root = mkdtempSync(join(tmpdir(), "gemination-omp-provider-"));
  const environment = {
    HOME: root,
    USERPROFILE: root,
    PI_CODING_AGENT_DIR: root,
    PI_CONFIG_DIR: configDirName,
    OMP_PROFILE: profiles?.OMP_PROFILE,
    PI_PROFILE: profiles?.PI_PROFILE,
    GEMINATION_PROVIDER_API_KEY: "test-key-do-not-store",
  } as const;
  const saved = Object.entries(environment).map(([key, value]) => {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    return [key, previous] as const;
  });
  try {
    run(root);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

function readYaml(path: string): unknown {
  return YAML.parse(readFileSync(path, "utf8"));
}

function spawnRegistrar(code = registrationScript) {
  const { HOME, USERPROFILE, PI_CODING_AGENT_DIR, PI_CONFIG_DIR, OMP_PROFILE, PI_PROFILE, GEMINATION_PROVIDER_API_KEY } = process.env;
  return Bun.spawnSync([process.execPath, "-e", code, baseUrl], {
    cwd: HOME,
    env: { HOME, USERPROFILE, PI_CODING_AGENT_DIR, PI_CONFIG_DIR, OMP_PROFILE, PI_PROFILE, GEMINATION_PROVIDER_API_KEY },
    timeout: 4_000,
    stdout: "pipe",
    stderr: "pipe",
  });
}

function registerWithFileHook(operation: "stage" | "publish", hook: string) {
  // Apply the filesystem fault before loading registration in a separate process.
  const overrides = operation === "stage" ? ["writeFileSync"] : ["linkSync", "renameSync"];
  const code = `
    import { mock } from "bun:test";
    import * as fs from "node:fs";
    import { join } from "node:path";
    const original = { ...fs };
    const root = process.env.PI_CODING_AGENT_DIR;
    const beforeOperation = () => { ${hook} };
    mock.module("node:fs", () => ({
      ...original,
      ...Object.fromEntries(${JSON.stringify(overrides)}.map(name => [name, (...args) => {
        beforeOperation();
        return original[name](...args);
      }])),
    }));
    ${registrationScript}
  `;
  return spawnRegistrar(code);
}

describe("OMP provider registration", () => {
  test.each([
    { profiles: { OMP_PROFILE: "work", PI_PROFILE: "legacy" }, source: "OMP_PROFILE" },
    { profiles: { PI_PROFILE: "work" }, source: "PI_PROFILE" },
  ])("registers in the named profile from $source with an agent directory override set", ({ profiles }) => {
    withOmpConfig((root) => {
      const result = spawnRegistrar();
      const path = result.stdout.toString().trimEnd();

      expect(result.exitCode).toBe(0);
      expect(path).toBe(join(root, configDirName, "profiles", "work", "agent", "models.yml"));
      expect(readYaml(path)).toEqual({ providers: { gemination } });
      expect(existsSync(join(root, "models.yml"))).toBe(false);
    }, profiles);
  });

  test.each(["default", "", "  "])("selects the default agent for an explicit OMP_PROFILE of %j", (profile) => {
    withOmpConfig((root) => {
      const inheritedAgentDir = join(root, configDirName, "profiles", "legacy", "agent");
      process.env.PI_CODING_AGENT_DIR = inheritedAgentDir;

      const result = spawnRegistrar();
      const path = result.stdout.toString().trimEnd();

      expect(result.exitCode).toBe(0);
      expect(path).toBe(join(root, configDirName, "agent", "models.yml"));
      expect(existsSync(join(inheritedAgentDir, "models.yml"))).toBe(false);
    }, { OMP_PROFILE: profile, PI_PROFILE: "legacy" });
  });

  test("keeps an explicit agent directory override in the default profile", () => {
    withOmpConfig((root) => {
      expect(registerOmpProvider(baseUrl)).toBe(join(root, "models.yml"));
    }, { OMP_PROFILE: "default", PI_PROFILE: "legacy" });
  });

  test.each([
    { active: "models.yml", inactive: ["models.yaml", "models.json"] },
    { active: "models.yaml", inactive: ["models.json"] },
  ])("selects $active ahead of lower-priority files", ({ active, inactive }) => {
    withOmpConfig((root) => {
      const activePath = join(root, active);
      writeFileSync(activePath, "providers: {}\n");
      for (const name of inactive) writeFileSync(join(root, name), "inactive config\n");

      expect(registerOmpProvider(baseUrl)).toBe(activePath);

      expect(readYaml(activePath)).toEqual({ providers: { gemination } });
      for (const name of inactive) expect(readFileSync(join(root, name), "utf8")).toBe("inactive config\n");
      expect(readdirSync(root).filter((name) => name.startsWith("models.")).sort()).toEqual([active, ...inactive].sort());
    });
  });

  test("migrates legacy JSONC to the active models.yml and keeps the original bytes", () => {
    withOmpConfig((root) => {
      const legacyPath = join(root, "models.json");
      const source = `{
  // legacy provider
  "providers": { "local": { "baseUrl": "http://localhost:8080/v1", }, },
  "providerIcons": { "local": "cpu" },
}
`;
      writeFileSync(legacyPath, source);

      const path = registerOmpProvider(baseUrl);

      expect(path).toBe(join(root, "models.yml"));
      expect(readYaml(path)).toEqual({
        providers: { local: { baseUrl: "http://localhost:8080/v1" }, gemination },
        providerIcons: { local: "cpu" },
      });
      expect(readFileSync(legacyPath, "utf8")).toBe(source);
    });
  });

  test.each(["creation", "migration"])("preserves a destination created just before %s publishes", (operation) => {
    withOmpConfig((root) => {
      const path = join(root, "models.yml");
      const legacyPath = join(root, "models.json");
      const legacy = '{"providers":{}}\n';
      if (operation === "migration") writeFileSync(legacyPath, legacy);
      const concurrent = "# Created separately\nproviders: {}\n";

      const result = registerWithFileHook("publish", `
        original.writeFileSync(join(root, "models.yml"), ${JSON.stringify(concurrent)}, { flag: "wx" });
      `);

      expect(result.exitCode).toBe(1);
      expect(readFileSync(path, "utf8")).toBe(concurrent);
      if (operation === "migration") expect(readFileSync(legacyPath, "utf8")).toBe(legacy);
    });
  });

  test("only one of two concurrent registrars can add competing routes to an existing file", () => {
    withOmpConfig((root) => {
      const path = join(root, "models.yml");
      writeFileSync(path, "# Existing config\nproviders: {}\n");
      const competingUrl = "http://127.0.0.1:8043/v1";

      const result = registerWithFileHook("publish", `
        const other = Bun.spawnSync([process.execPath, "-e", ${JSON.stringify(registrationScript)}, ${JSON.stringify(competingUrl)}],
          { stdout: "pipe", stderr: "pipe", timeout: 2_000 });
        console.log(other.exitCode);
      `);

      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().trimEnd().split("\n")).toEqual(["1", path]);
      expect(readYaml(path)).toEqual({ providers: { gemination } });
    });
  });

  test("preserves an edit made to the source during registration", () => {
    withOmpConfig((root) => {
      const path = join(root, "models.yml");
      const edit = "# User edit while the replacement is being staged\nproviders: {}\n";
      writeFileSync(path, "providers: {}\n");

      const result = registerWithFileHook("stage", `
        original.writeFileSync(join(root, "models.yml"), ${JSON.stringify(edit)});
      `);

      expect(result.exitCode).toBe(1);
      expect(readFileSync(path, "utf8")).toBe(edit);
    });
  });

  test("allows registration after a writer exits before publishing", () => {
    withOmpConfig((root) => {
      const path = join(root, "models.yml");
      const original = "# Existing config\nproviders: {}\n";
      writeFileSync(path, original);

      const aborted = registerWithFileHook("publish", "process.exit(73);");

      expect(aborted.exitCode).toBe(73);
      expect(readFileSync(path, "utf8")).toBe(original);
      expect(registerOmpProvider(baseUrl)).toBe(path);
      expect(readYaml(path)).toEqual({ providers: { gemination } });
    });
  });

  test("atomically adds the provider while retaining YAML comments and settings", () => {
    withOmpConfig((root) => {
      const path = join(root, "models.yml");
      const source = [
        "# My local models",
        "providers:",
        "  primary: &local",
        "    baseUrl: http://localhost:8080/v1 # Local endpoint",
        "    api: openai-completions",
        "    auth: none",
        "  secondary: *local",
        "providerIcons: { primary: cpu }",
        "",
      ].join("\n");
      writeFileSync(path, source);
      const previousVersion = openSync(path, "r");
      try {
        registerOmpProvider(baseUrl);

        const updated = readFileSync(path, "utf8");
        const local = { baseUrl: "http://localhost:8080/v1", api: "openai-completions", auth: "none" };
        expect(YAML.parse(updated)).toEqual({
          providers: { primary: local, secondary: local, gemination },
          providerIcons: { primary: "cpu" },
        });
        expect(updated).toContain("# My local models");
        expect(updated).toContain("# Local endpoint");
        expect(readFileSync(previousVersion, "utf8")).toBe(source);
      } finally {
        closeSync(previousVersion);
      }
    });
  });

  test("adds to an aliased providers mapping without changing its anchor", () => {
    withOmpConfig((root) => {
      const path = join(root, "models.yml");
      writeFileSync(path, "shared: &shared\n  local: { baseUrl: 'http://localhost:8080/v1' }\nproviders: *shared\n");

      registerOmpProvider(baseUrl);

      const shared = { local: { baseUrl: "http://localhost:8080/v1" } };
      expect(readYaml(path)).toEqual({ shared, providers: { ...shared, gemination } });
    });
  });

  test("keeps a matching registration byte-for-byte on retry, including provider options", () => {
    withOmpConfig((root) => {
      const path = join(root, "models.yml");
      const source = [
        "providers:",
        "  # Tuned for the local gateway",
        "  gemination:",
        `    baseUrl: '${baseUrl}'`,
        "    api: openai-completions",
        "    apiKey: GEMINATION_PROVIDER_API_KEY",
        "    discovery: { type: openai-models-list, timeoutMs: 2500 }",
        "    models:",
        "      - id: chat",
        `        baseUrl: ${baseUrl}`,
        "        contextWindow: 65536",
        "        headers: { X-Model-Option: enabled }",
        "      - id: restored-api",
        "        api: openai-responses",
        "    modelOverrides:",
        "      chat: { name: Local chat, api: openai-completions, maxTokens: 2048, headers: { X-Tag: local } }",
        "      restored-api: { api: openai-completions }",
        "",
      ].join("\n");
      writeFileSync(path, source);
      const before = new Date("2020-01-01T00:00:00Z");
      utimesSync(path, before, before);

      expect(registerOmpProvider(baseUrl)).toBe(path);
      expect(registerOmpProvider(baseUrl)).toBe(path);

      expect(readFileSync(path, "utf8")).toBe(source);
      expect(statSync(path).mtimeMs).toBe(before.getTime());
    });
  });

  test.each([
    {
      name: "different endpoint",
      entry: { ...gemination, baseUrl: "http://127.0.0.1:8043/v1" },
      message: /Edit providers\.gemination\.baseUrl/,
    },
    { name: "different API", entry: { ...gemination, api: "openai-responses" } },
    { name: "different key source", entry: { ...gemination, apiKey: "OTHER_API_KEY" } },
    { name: "different discovery", entry: { ...gemination, discovery: { type: "ollama" } } },
    { name: "different auth mode", entry: { ...gemination, auth: "oauth" } },
    { name: "overridden authorization", entry: { ...gemination, headers: { authorization: "Bearer fixture" } } },
    { name: "different transport", entry: { ...gemination, transport: "pi-native" } },
    { name: "non-mapping entry", entry: null },
  ])("preserves a conflicting gemination entry with $name", ({ entry, message }) => {
    withOmpConfig((root) => {
      const path = join(root, "models.yml");
      const source = `${JSON.stringify({ providers: { gemination: entry } }, null, 2)}\n`;
      writeFileSync(path, source);

      expect(() => registerOmpProvider(baseUrl)).toThrow(message ?? /providers\.gemination/);

      expect(readFileSync(path, "utf8")).toBe(source);
    });
  });

  test.each([
    ...[
      { field: "baseUrl", route: { baseUrl: "https://other.invalid/v1" } },
      { field: "api", route: { api: "openai-responses" } },
      { field: "Authorization header", route: { headers: { aUtHoRiZaTiOn: "Bearer fixture" } } },
    ].flatMap(({ field, route }) => [
      { setting: `models[0] ${field}`, tuning: { models: [{ id: "chat", ...route }] } },
      { setting: `modelOverrides.chat ${field}`, tuning: { modelOverrides: { chat: route } } },
    ]),
    {
      setting: "modelOverrides.__proto__ api",
      tuning: { modelOverrides: { ["__proto__"]: { api: "openai-responses" } } },
    },
  ])("rejects a conflicting model route in $setting", ({ tuning }) => {
    withOmpConfig((root) => {
      const path = join(root, "models.yml");
      const source = YAML.stringify({ providers: { gemination: { ...gemination, ...tuning } } });
      writeFileSync(path, source);

      expect(() => registerOmpProvider(baseUrl)).toThrow(/providers\.gemination/);
      expect(readFileSync(path, "utf8")).toBe(source);
    });
  });

  test.each([
    { filename: "models.yml", source: "providers: [\n", issue: "invalid YAML", fallbacks: ["models.yaml"] },
    { filename: "models.yml", source: "providers: {}\nproviders: {}\n", issue: "duplicate YAML keys", fallbacks: [] },
    { filename: "models.yaml", source: "providers: [1, 2]\n", issue: "invalid provider mapping", fallbacks: [] },
    { filename: "models.json", source: '{"providers":', issue: "invalid legacy JSON", fallbacks: [] },
  ])("preserves $filename with $issue", ({ filename, source, fallbacks }) => {
    withOmpConfig((root) => {
      const path = join(root, filename);
      writeFileSync(path, source);
      for (const fallback of fallbacks) writeFileSync(join(root, fallback), "providers: {}\n");

      expect(() => registerOmpProvider(baseUrl)).toThrow(filename);

      expect(readdirSync(root).sort()).toEqual([filename, ...fallbacks].sort());
      expect(readFileSync(path, "utf8")).toBe(source);
      for (const fallback of fallbacks) expect(readFileSync(join(root, fallback), "utf8")).toBe("providers: {}\n");
    });
  });
});
