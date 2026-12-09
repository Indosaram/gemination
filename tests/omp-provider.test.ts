import { YAML } from "bun";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const baseUrl = "http://127.0.0.1:8042/v1";
const competingUrl = "http://127.0.0.1:8043/v1";
const fixtureKey = "test-key-do-not-store";
const extensionPath = join("extensions", "gemination-provider.js");
const memoryExtensionPath = join("extensions", "gemination-memory.js");
const previousWriteTime = new Date("2020-01-01T00:00:00Z");
const gemination = {
  baseUrl,
  api: "openai-completions",
  apiKey: "GEMINATION_PROVIDER_API_KEY",
  discovery: { type: "openai-models-list" },
} as const;

const configDirName = "test-omp-config";
// A Windows CI child hit the old 4s cutoff before its publication hook ran.
// Keep process failures distinct from expected registrar exits, and budget the
// longest test as one nested registrar plus two subsequent direct registrations.
const childTimeoutMs = process.platform === "win32" ? 10_000 : 4_000;
const competingTimeoutMs = 2 * childTimeoutMs + 2_000;
const registrationTestTimeoutMs = competingTimeoutMs + 2 * childTimeoutMs + 2_000;
let registrarSequence = 0;
// The child must install its filesystem hook before evaluating the registrar module.
const loadRegistrar = `
globalThis.registrarPhase?.("import_start");
const { registerOmpProvider: registerOriginal } = await import(${JSON.stringify(new URL("../src/omp-provider.ts", import.meta.url).href)});
globalThis.registrarPhase?.("import_ready");
function registerOmpProvider(endpoint) {
  globalThis.registrarPhase?.("register_start");
  try {
    const path = registerOriginal(endpoint);
    globalThis.registrarPhase?.("register_complete");
    return path;
  } catch (error) {
    globalThis.registrarPhase?.("register_error");
    throw error;
  }
}`;
const registrationScript = `${loadRegistrar}\nconsole.log(registerOmpProvider(process.argv[1]));`;

function instrumentRegistrar(code: string): string {
  return `
    const { appendFileSync: writePhase } = await import("node:fs");
    globalThis.registrarPhase = (phase, details = {}) => writePhase(process.env.GEMINATION_TEST_OMP_TRACE,
      JSON.stringify({ phase, pid: process.pid, at: Date.now(), ...details }) + "\\n");
    globalThis.registrarPhase("child_started");
    process.on("exit", exitCode => globalThis.registrarPhase("child_exit", { exitCode }));
    ${code}
  `;
}

class RegistrarProcessError extends Error {
  constructor(readonly result: ReturnType<typeof Bun.spawnSync>, diagnostic: string) {
    super(`Registrar subprocess did not finish normally: ${diagnostic}`);
  }
}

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
  readonly timeoutMs?: number;
  readonly profile?: { readonly OMP_PROFILE?: string; readonly PI_PROFILE?: string; readonly PI_CODING_AGENT_DIR?: string };
};

function spawnRegistrar(root: string, options: RegistrarOptions = {}) {
  const { code = registrationScript, endpoint = baseUrl, profile, timeoutMs = childTimeoutMs } = options;
  const tracePath = join(root, `registrar-${++registrarSequence}.jsonl`);
  const started = performance.now();
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", instrumentRegistrar(code), endpoint], {
    cwd: root,
    env: {
      HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_CONFIG_DIR: configDirName,
      GEMINATION_PROVIDER_API_KEY: fixtureKey, GEMINATION_TEST_OMP_TRACE: tracePath, ...profile,
    },
    timeout: timeoutMs,
    stdout: "pipe",
    stderr: "pipe",
  });
  const phases: Array<Record<string, unknown>> = existsSync(tracePath)
    ? readFileSync(tracePath, "utf8").trim().split("\n").filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { return { phase: "incomplete_trace" }; }
    }) : [];
  const diagnostic = JSON.stringify({ pid: result.pid, exitCode: result.exitCode, signalCode: result.signalCode,
    exitedDueToTimeout: result.exitedDueToTimeout, exitedDueToMaxBuffer: result.exitedDueToMaxBuffer,
    elapsedMs: Math.round(performance.now() - started), timeoutMs,
    lastPhase: phases.findLast(phase => phase.pid === result.pid)?.phase ?? "before_child_started", phases,
    stderr: result.stderr.toString() });
  if (result.exitedDueToTimeout || result.exitedDueToMaxBuffer || result.signalCode || result.exitCode === null ||
      phases.some(phase => phase.phase === "competing_child_failed")) {
    throw new RegistrarProcessError(result, diagnostic);
  }
  return { ...result, diagnostic };
}

function register(root: string, endpoint = baseUrl): string {
  const result = spawnRegistrar(root, { endpoint });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() + "\n" + result.diagnostic);
  return result.stdout.toString().trimEnd();
}

function registerWithPublishHook(root: string, hook: string, timeoutMs = childTimeoutMs) {
  // Control the interleaving at the filesystem boundary in a separate process.
  return spawnRegistrar(root, { timeoutMs, code: `
    import { mock } from "bun:test";
    import * as fs from "node:fs";
    import { join } from "node:path";
    const original = { ...fs };
    const root = process.env.PI_CODING_AGENT_DIR;
    let publicationCount = 0;
    mock.module("node:fs", () => ({
      ...original,
      ...Object.fromEntries(["linkSync", "renameSync"].map(name => [name, (source, target) => {
        publicationCount++;
        globalThis.registrarPhase?.("publish_hook", { publicationCount });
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
      const diagnostic = JSON.parse(result.diagnostic);
      expect(diagnostic.lastPhase).toBe("child_exit");
      expect(diagnostic.phases.some((phase: { phase: string }) => phase.phase === "register_complete")).toBe(true);
      expect(result.stdout.toString().trimEnd()).toBe(path);
      expect(existsSync(path)).toBe(true);
      expect(existsSync(join(root, ...agent, memoryExtensionPath))).toBe(true);
      expect(existsSync(join(root, ...agent, "models.yml"))).toBe(false);
    });
  }, registrationTestTimeoutMs);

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
  }, registrationTestTimeoutMs);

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
  }, registrationTestTimeoutMs);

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
  }, registrationTestTimeoutMs);

  test.each([baseUrl, competingUrl])("keeps the route first published by a competing registrar for %s", (endpoint) => {
    withOmpConfig((root) => {
      const path = join(root, extensionPath);
      const result = registerWithPublishHook(root, `
        if (publicationCount === 1) {
          const started = performance.now();
          const other = Bun.spawnSync([process.execPath, "--no-env-file", "-e", ${JSON.stringify(instrumentRegistrar(registrationScript))},
            ${JSON.stringify(endpoint)}], { stdout: "pipe", stderr: "pipe", timeout: ${childTimeoutMs} });
          if (other.exitCode !== 0 || other.signalCode || other.exitedDueToTimeout || other.exitedDueToMaxBuffer) {
            globalThis.registrarPhase("competing_child_failed", { childPid: other.pid, exitCode: other.exitCode,
              signalCode: other.signalCode, exitedDueToTimeout: other.exitedDueToTimeout,
              elapsedMs: Math.round(performance.now() - started), stderr: other.stderr.toString() });
            throw new Error("Competing registrar did not finish normally");
          }
        }
      `, competingTimeoutMs);

      expect(result.exitCode).toBe(endpoint === baseUrl ? 0 : 1);
      utimesSync(path, previousWriteTime, previousWriteTime);
      expect(register(root, endpoint)).toBe(path);
      expect(statSync(path).mtimeMs).toBe(previousWriteTime.getTime());
      if (endpoint === competingUrl) expect(() => register(root)).toThrow(extensionPath);
    });
  }, registrationTestTimeoutMs);

  test("can retry after a registrar exits before publishing", () => {
    withOmpConfig((root) => {
      const path = join(root, extensionPath);
      const aborted = registerWithPublishHook(root, "process.exit(73);");

      expect(aborted.exitCode).toBe(73);
      expect(existsSync(path)).toBe(false);
      expect(register(root)).toBe(path);
    });
  }, registrationTestTimeoutMs);

  test("a timed-out registrar is reported separately and its owned process is reaped before cleanup", () => {
    let temporaryRoot = "";
    withOmpConfig(root => {
      temporaryRoot = root;
      let failure: unknown;
      try {
        spawnRegistrar(root, { code: "setInterval(() => {}, 1000);", timeoutMs: 250 });
      } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(RegistrarProcessError);
      const error = failure as RegistrarProcessError;
      expect(error.result.exitedDueToTimeout).toBe(true);
      expect(error.result.success).toBe(false);
      expect(error.message).toContain('"elapsedMs":');
      expect(error.message).toContain('"lastPhase":');
      // spawnSync must reap its timed-out child, not leave it using the fixture
      // directory while withOmpConfig removes that directory or the next test runs.
      let probeError: unknown;
      try { process.kill(error.result.pid, 0); } catch (error) { probeError = error; }
      expect(probeError).toMatchObject({ code: "ESRCH" });
    });
    expect(existsSync(temporaryRoot)).toBe(false);
  }, registrationTestTimeoutMs);

  test("adds memory beside a hash-proven v0.5 provider without rewriting the provider", () => {
    withOmpConfig((root) => {
      const path = register(root);
      const legacy = readFileSync(path);
      // Calculated from the original v0.5 generator at a4b4a444c5c28a223311dc42b3c8678af06f8e85.
      expect(createHash("sha256").update(legacy).digest("hex")).toBe("512792115bd17c0a19554eeda9f9907d210a5f792418941da2adac04cbb5bb92");
      rmSync(join(root, memoryExtensionPath));
      utimesSync(path, previousWriteTime, previousWriteTime);
      const before = statSync(path);

      expect(register(root)).toBe(path);
      expect(readFileSync(path)).toEqual(legacy);
      expect(statSync(path).ino).toBe(before.ino);
      expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
      const memoryPath = join(root, memoryExtensionPath);
      expect(existsSync(memoryPath)).toBe(true);
      expect(readFileSync(memoryPath, "utf8")).not.toContain("registerProvider");
      expect(readFileSync(memoryPath, "utf8")).not.toContain(fixtureKey);
      utimesSync(memoryPath, previousWriteTime, previousWriteTime);
      expect(register(root)).toBe(path);
      expect(statSync(memoryPath).mtimeMs).toBe(previousWriteTime.getTime());
    });
  }, registrationTestTimeoutMs);

  test("a managed marker cannot authorize replacing a user-edited provider", () => {
    withOmpConfig((root) => {
      const path = register(root);
      rmSync(join(root, memoryExtensionPath));
      const edited = readFileSync(path, "utf8") + "\n// user's local adjustment\n";
      writeFileSync(path, edited);

      expect(() => register(root)).toThrow(extensionPath);
      expect(readFileSync(path, "utf8")).toBe(edited);
      expect(existsSync(join(root, memoryExtensionPath))).toBe(false);
    });
  }, registrationTestTimeoutMs);

  test.each(["pre-existing", "concurrent"])("preserves an unrecognized %s memory companion", (when) => {
    withOmpConfig((root) => {
      const path = join(root, memoryExtensionPath);
      const source = "// managed-by: gemination provider omp memory v1\nexport default function mine() {}\n";
      mkdirSync(join(root, "extensions"));
      if (when === "pre-existing") writeFileSync(path, source);
      const result = when === "pre-existing" ? spawnRegistrar(root) : registerWithPublishHook(root, `
        if (target.endsWith("gemination-memory.js")) original.writeFileSync(target, ${JSON.stringify(source)}, { flag: "wx" });
      `);
      expect(result.exitCode).toBe(1);
      expect(readFileSync(path, "utf8")).toBe(source);
      if (when === "pre-existing") expect(existsSync(join(root, extensionPath))).toBe(false);
    });
  }, registrationTestTimeoutMs);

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
  }, registrationTestTimeoutMs);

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
      const companion = readFileSync(join(root, memoryExtensionPath), "utf8");
      expect(companion).toContain(baseUrl);
      expect(companion).not.toContain("registerProvider");
      if (filename === "models.json") expect(existsSync(join(root, "models.yml"))).toBe(false);
    });
  }, registrationTestTimeoutMs);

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
  }, registrationTestTimeoutMs);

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
  }, registrationTestTimeoutMs);
});
