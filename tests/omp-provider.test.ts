import { YAML } from "bun";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const baseUrl = "http://127.0.0.1:8042/v1";
const competingUrl = "http://127.0.0.1:8043/v1";
const fixtureKey = "test-key-do-not-store";
const extensionPath = join("extensions", "gemination-provider.js");
const previousWriteTime = new Date("2020-01-01T00:00:00Z");
const gemination = {
  baseUrl,
  api: "openai-completions",
  apiKey: "GEMINATION_PROVIDER_API_KEY",
  discovery: { type: "openai-models-list" },
} as const;

const configDirName = "test-omp-config";
// The child must install its filesystem hook before evaluating the registrar module.
const loadRegistrar = `const { registerOmpProvider } = await import(${JSON.stringify(new URL("../src/omp-provider.ts", import.meta.url).href)});`;
const registrationScript = `${loadRegistrar}\nconsole.log(registerOmpProvider(process.argv[1]));`;

function withOmpConfig(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "gemination-omp-provider-"));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

type RegistrarOptions = {
  readonly endpoint?: string;
  readonly code?: string;
  readonly profile?: { readonly OMP_PROFILE?: string; readonly PI_PROFILE?: string; readonly PI_CODING_AGENT_DIR?: string };
};

function spawnRegistrar(root: string, options: RegistrarOptions = {}) {
  const { code = registrationScript, endpoint = baseUrl, profile } = options;
  return Bun.spawnSync([process.execPath, "--no-env-file", "-e", code, endpoint], {
    cwd: root,
    env: {
      HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_CONFIG_DIR: configDirName,
      GEMINATION_PROVIDER_API_KEY: fixtureKey, ...profile,
    },
    timeout: 4_000,
    stdout: "pipe",
    stderr: "pipe",
  });
}

function register(root: string, endpoint = baseUrl): string {
  const result = spawnRegistrar(root, { endpoint });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim());
  return result.stdout.toString().trimEnd();
}

function registerWithPublishHook(root: string, hook: string) {
  // Control the interleaving at the filesystem boundary in a separate process.
  return spawnRegistrar(root, { code: `
    import { mock } from "bun:test";
    import * as fs from "node:fs";
    import { join } from "node:path";
    const original = { ...fs };
    const root = process.env.PI_CODING_AGENT_DIR;
    mock.module("node:fs", () => ({
      ...original,
      ...Object.fromEntries(["linkSync", "renameSync"].map(name => [name, (source, target) => {
        ${hook}
        return original[name](source, target);
      }])),
    }));
    ${registrationScript}
  ` });
}

describe("OMP provider registration", () => {
  test.each([
    { profiles: { OMP_PROFILE: "work", PI_PROFILE: "legacy" }, agent: [configDirName, "profiles", "work", "agent"], inherited: false },
    { profiles: { PI_PROFILE: "work" }, agent: [configDirName, "profiles", "work", "agent"], inherited: false },
    ...["default", "", "  "].map((profile) => ({
      profiles: { OMP_PROFILE: profile, PI_PROFILE: "legacy" }, agent: [configDirName, "agent"], inherited: true,
    })),
    { profiles: { OMP_PROFILE: "default", PI_PROFILE: "legacy" }, agent: [], inherited: false },
  ])("registers in the active agent for $profiles", ({ profiles, agent, inherited }) => {
    withOmpConfig((root) => {
      const agentDir = inherited ? join(root, configDirName, "profiles", "legacy", "agent") : root;
      const result = spawnRegistrar(root, { profile: { ...profiles, PI_CODING_AGENT_DIR: agentDir } });
      const path = join(root, ...agent, extensionPath);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(result.stdout.toString().trimEnd()).toBe(path);
      expect(existsSync(path)).toBe(true);
      expect(existsSync(join(root, ...agent, "models.yml"))).toBe(false);
    });
  });

  test.each([
    { filename: "models.yml", lowerPriority: ["models.yaml", "models.json"] },
    { filename: "models.yaml", lowerPriority: ["models.json"] },
    { filename: "models.json", lowerPriority: [] },
  ])("installs beside the active $filename without modifying it", ({ filename, lowerPriority }) => {
    withOmpConfig((root) => {
      const path = join(root, filename);
      const source = filename === "models.json"
        ? '{ // legacy provider\n "providers": { "local": {}, },\n "providerIcons": { "local": "cpu" },\n}\n'
        : "# My local models\nshared: &shared\n  local: { baseUrl: http://localhost:8080/v1 }\nproviders: *shared\n";
      writeFileSync(path, source);
      const before = statSync(path);
      const ignored = '{"providers":{"gemination":null}}\n';
      for (const other of lowerPriority) writeFileSync(join(root, other), ignored);

      expect(register(root)).toBe(join(root, extensionPath));
      expect(readFileSync(path, "utf8")).toBe(source);
      expect(statSync(path).ino).toBe(before.ino);
      for (const other of lowerPriority) expect(readFileSync(join(root, other), "utf8")).toBe(ignored);
      if (filename !== "models.yml") expect(existsSync(join(root, "models.yml"))).toBe(false);
    });
  });

  test("preserves a concurrent provider-icon edit made immediately before publication", () => {
    withOmpConfig((root) => {
      const path = join(root, "models.yml");
      const edit = "providers: {}\nproviderIcons: { local: cpu }\n";
      writeFileSync(path, "providers: {}\n");

      const result = registerWithPublishHook(root, `original.writeFileSync(join(root, "models.yml"), ${JSON.stringify(edit)});`);

      expect(readFileSync(path, "utf8")).toBe(edit);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().trimEnd()).toBe(join(root, extensionPath));
    });
  });

  test.each(["pre-existing", "concurrent"])("preserves an unrecognized %s extension", (when) => {
    withOmpConfig((root) => {
      const path = join(root, extensionPath);
      const source = 'export default function userExtension() {}\n';
      mkdirSync(join(root, "extensions"));
      if (when === "pre-existing") writeFileSync(path, source);

      const result = when === "pre-existing" ? spawnRegistrar(root) : registerWithPublishHook(root, `
        original.writeFileSync(target, ${JSON.stringify(source)}, { flag: "wx" });
      `);

      expect(result.exitCode).toBe(1);
      expect(readFileSync(path, "utf8")).toBe(source);
    });
  });

  test.each([baseUrl, competingUrl])("keeps the route first published by a competing registrar for %s", (endpoint) => {
    withOmpConfig((root) => {
      const path = join(root, extensionPath);
      const result = registerWithPublishHook(root, `
        const other = Bun.spawnSync([process.execPath, "--no-env-file", "-e", ${JSON.stringify(registrationScript)},
          ${JSON.stringify(endpoint)}], { stdout: "pipe", stderr: "pipe", timeout: 2_000 });
        if (other.exitCode !== 0) throw new Error(other.stderr.toString());
      `);

      expect(result.exitCode).toBe(endpoint === baseUrl ? 0 : 1);
      utimesSync(path, previousWriteTime, previousWriteTime);
      expect(register(root, endpoint)).toBe(path);
      expect(statSync(path).mtimeMs).toBe(previousWriteTime.getTime());
      if (endpoint === competingUrl) expect(() => register(root)).toThrow(extensionPath);
    });
  });

  test("can retry after a registrar exits before publishing", () => {
    withOmpConfig((root) => {
      const path = join(root, extensionPath);
      const aborted = registerWithPublishHook(root, "process.exit(73);");

      expect(aborted.exitCode).toBe(73);
      expect(existsSync(path)).toBe(false);
      expect(register(root)).toBe(path);
    });
  });

  test.each(["set", "unset"])("discovers the live catalog only when the client API key is set (%s)", (key) => {
    withOmpConfig((root) => {
      const code = `
        import { pathToFileURL } from "node:url";
        ${loadRegistrar}
        using gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
          if (new URL(request.url).pathname !== "/v1/models") return new Response(null, { status: 404 });
          if (request.headers.get("authorization") !== "Bearer " + ${JSON.stringify(fixtureKey)}) return new Response(null, { status: 401 });
          return Response.json({ data: [{ id: "fixture-chat", max_model_len: 32768, max_output_tokens: 6144 }] });
        } });
        const path = registerOmpProvider(gateway.url.origin + "/v1");
        if (${key === "unset"}) delete process.env.GEMINATION_PROVIDER_API_KEY;
        // Load the extension just installed in the isolated agent directory.
        const { default: activate } = await import(pathToFileURL(path).href);
        let listing;
        await activate({ registerProvider(provider, config) {
          listing = config.fetchDynamicModels(process.env[config.apiKey] || config.apiKey).then(catalog => ({
            provider, api: config.api, models: catalog.map(({ id, contextWindow, maxTokens }) => ({ id, contextWindow, maxTokens })),
          }));
        } });
        console.log(JSON.stringify((await listing) ?? null));
      `;
      const result = spawnRegistrar(root, { code });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toEqual(key === "set" ? {
        provider: "gemination", api: "openai-completions", models: [{ id: "fixture-chat", contextWindow: 32768, maxTokens: 6144 }],
      } : null);
      expect(readFileSync(join(root, extensionPath), "utf8")).not.toContain(fixtureKey);
    });
  });

  test.each(["models.yml", "models.json"])("keeps a compatible %s registration with its options", (filename) => {
    withOmpConfig((root) => {
      const path = join(root, filename);
      const entry = {
        ...gemination,
        discovery: { ...gemination.discovery, timeoutMs: 2500 },
        models: [{ id: "chat", baseUrl, api: "openai-responses", contextWindow: 65536 }],
        modelOverrides: { chat: { api: "openai-completions", maxTokens: 2048, headers: { "X-Tag": "local" } } },
      };
      const source = filename === "models.json"
        ? `{ // legacy binding\n "providers": { "gemination": ${JSON.stringify(entry)}, },\n}\n`
        : `# Tuned for the local gateway\n${YAML.stringify({ providers: { gemination: entry } })}`;
      writeFileSync(path, source);
      utimesSync(path, previousWriteTime, previousWriteTime);

      expect(register(root)).toBe(path);
      expect(readFileSync(path, "utf8")).toBe(source);
      expect(statSync(path).mtimeMs).toBe(previousWriteTime.getTime());
      expect(existsSync(join(root, extensionPath))).toBe(false);
      if (filename === "models.json") expect(existsSync(join(root, "models.yml"))).toBe(false);
    });
  });

  test.each([
    { name: "different endpoint", entry: { ...gemination, baseUrl: competingUrl } },
    { name: "different API", entry: { ...gemination, api: "openai-responses" } },
    { name: "different key source", entry: { ...gemination, apiKey: "OTHER_API_KEY" } },
    { name: "different discovery", entry: { ...gemination, discovery: { type: "ollama" } } },
    { name: "different auth mode", entry: { ...gemination, auth: "oauth" } },
    { name: "overridden authorization", entry: { ...gemination, headers: { authorization: "Bearer fixture" } } },
    { name: "different transport", entry: { ...gemination, transport: "pi-native" } },
    { name: "non-mapping entry", entry: null },
    ...[
      { field: "baseUrl", route: { baseUrl: "https://other.invalid/v1" } },
      { field: "api", route: { api: "openai-responses" } },
      { field: "Authorization header", route: { headers: { aUtHoRiZaTiOn: "Bearer fixture" } } },
    ].flatMap(({ field, route }) => [
      { name: `models[0] ${field}`, entry: { ...gemination, models: [{ id: "chat", ...route }] } },
      { name: `modelOverrides.chat ${field}`, entry: { ...gemination, modelOverrides: { chat: route } } },
    ]),
    { name: "modelOverrides.__proto__ api", entry: { ...gemination, modelOverrides: { ["__proto__"]: { api: "openai-responses" } } } },
  ])("preserves a conflicting models entry with $name", ({ entry }) => {
    withOmpConfig((root) => {
      const path = join(root, "models.yml");
      const source = YAML.stringify({ providers: { gemination: entry } });
      writeFileSync(path, source);

      expect(() => register(root)).toThrow(/providers\.gemination/);
      expect(readFileSync(path, "utf8")).toBe(source);
      expect(existsSync(join(root, extensionPath))).toBe(false);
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

      expect(() => register(root)).toThrow(filename);

      expect(existsSync(join(root, extensionPath))).toBe(false);
      expect(readFileSync(path, "utf8")).toBe(source);
      for (const fallback of fallbacks) expect(readFileSync(join(root, fallback), "utf8")).toBe("providers: {}\n");
    });
  });
});
