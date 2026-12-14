import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ensureDirSecure, resolveConfigDir } from "./config.ts";
import {
  getClientConfigPath,
  removeManagedTomlBlock,
  upsertManagedTomlBlock,
  writeJsonAtomic,
  writeTextAtomic,
  type ClientPathOptions,
} from "./mcp-clients.ts";
import { ProviderError } from "./provider-release.ts";
import { maskSecrets } from "./secrets-shield.ts";

export const defaultPort = 8083;

const CODEX_PROVIDER_BEGIN = "# >>> gemination-provider begin >>>";
const CODEX_PROVIDER_END = "# <<< gemination-provider end <<<";
const CODEX_PROVIDER_HEADER_RE = /^\s*\[model_providers\.gemination(?:\.|\s*\]|$)/mu;

export type ProviderConnectTarget = "all" | "codex" | "opencode" | "claude" | "agy" | "cursor" | "omp";
export type ProviderLaunchTarget = "claude" | "codex" | "opencode" | "agy";

export interface ModelTiers {
  readonly models: string[];
  readonly flagship: string;
  readonly coding: string;
  readonly fast: string;
}

export interface ProviderConnectOptions {
  readonly target?: string;
  readonly baseUrlArg?: string;
  readonly port?: number;
  readonly write?: boolean;
  readonly remove?: boolean;
  readonly configDir?: string;
  readonly env?: Record<string, string | undefined>;
  readonly homeDir?: string;
  readonly platform?: string;
  readonly overridePaths?: Partial<Record<"codex" | "opencode", string>>;
}

export interface ProviderLaunchOptions {
  readonly target?: string;
  readonly model?: string;
  readonly dryRun?: boolean;
  readonly port?: number;
  readonly configDir?: string;
  readonly passthroughArgs?: readonly string[];
  readonly env?: Record<string, string | undefined>;
  readonly homeDir?: string;
  readonly platform?: string;
}

export interface LaunchPlan {
  readonly client: ProviderLaunchTarget;
  readonly command: string;
  readonly args: string[];
  readonly baseUrl: string;
  readonly origin: string;
  readonly model: string;
  readonly isolatedConfigDir?: string;
  readonly env: Record<string, string>;
}

export function apiRoot(value: string): string {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash) {
    throw new ProviderError("Expected a provider URL without credentials, query, or fragment.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new ProviderError("Use HTTPS or a loopback HTTP address for the provider API key.");
  }
  const prefix = url.pathname.replace(/\/+$/, "");
  if (prefix && !prefix.endsWith("/v1")) throw new ProviderError("Expected an OpenAI API base URL ending in /v1.");
  return url.origin + (prefix || "/v1");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function loopbackFetchInit(init: RequestInit = {}): RequestInit {
  return { ...init, proxy: "" } as RequestInit;
}

function mergeNoProxy(baseEnv: Record<string, string | undefined>): { NO_PROXY: string; no_proxy: string } {
  const existing = (baseEnv.NO_PROXY ?? baseEnv.no_proxy ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  for (const host of ["127.0.0.1", "localhost", "::1"]) {
    if (!existing.includes(host)) existing.push(host);
  }
  const joined = existing.join(",");
  return { NO_PROXY: joined, no_proxy: joined };
}

export function resolveProviderBaseUrl(
  explicit?: string,
  port?: number,
  env: Record<string, string | undefined> = process.env,
): string {
  const fromEnv = env.GEMINATION_PROVIDER_BASE_URL?.trim();
  const chosen = explicit?.trim() || fromEnv;
  if (chosen && port !== undefined) {
    throw new ProviderError("Choose a base URL or --port.");
  }
  const targetPort = port ?? defaultPort;
  if (targetPort < 1 || targetPort > 65535) {
    throw new ProviderError("The provider requires a port between 1 and 65535.");
  }
  return apiRoot(chosen || `http://127.0.0.1:${targetPort}/v1`);
}

export function selectModelTiers(modelIds: readonly string[]): ModelTiers {
  const unique = Array.from(new Set(modelIds.map((id) => id.trim()).filter(Boolean)));
  const models = unique.includes("gemini-web") ? unique : ["gemini-web", ...unique];
  const lowerMatch = (patterns: readonly string[]): string | undefined =>
    models.find((id) => {
      if (id === "gemini-web") return false;
      const lower = id.toLowerCase();
      return patterns.some((pat) => lower.includes(pat));
    });

  const fast = lowerMatch(["quick", "fast", "flash", "hydrogen", "lite"]) ?? "gemini-web";
  const flagship =
    lowerMatch(["carbon", "ultra"]) ??
    lowerMatch(["thinking", "pro", "neon"]) ??
    "gemini-web";
  const coding =
    lowerMatch(["pro", "thinking", "neon"]) ??
    models.find((id) => id !== "gemini-web" && id !== fast) ??
    flagship;

  return { models, flagship, coding, fast };
}

export async function discoverGatewayModels(
  baseUrl: string,
  apiKey: string | undefined,
  requireLive: boolean,
): Promise<ModelTiers> {
  const origin = new URL(baseUrl).origin;
  const headers: Record<string, string> = {};
  if (apiKey?.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }

  try {
    if (requireLive) {
      const health = await fetch(
        `${origin}/`,
        loopbackFetchInit({ signal: AbortSignal.timeout(3000) }),
      );
      if (!health.ok) {
        throw new ProviderError(`Gemination provider health check failed at ${origin} (HTTP ${health.status}).`);
      }
    }
    const res = await fetch(
      `${baseUrl}/models`,
      loopbackFetchInit({ headers, signal: AbortSignal.timeout(3000) }),
    );
    if (!res.ok) {
      if (requireLive) {
        if (res.status === 401 || res.status === 403) {
          throw new ProviderError(`Gemination provider at ${origin} rejected GEMINATION_PROVIDER_API_KEY (HTTP ${res.status}).`);
        }
        throw new ProviderError(`Gemination provider /v1/models returned HTTP ${res.status}.`);
      }
      return selectModelTiers(["gemini-web"]);
    }
    const payload = (await res.json()) as { data?: Array<{ id?: unknown }> };
    const ids = Array.isArray(payload.data)
      ? payload.data.map((item) => (typeof item?.id === "string" ? item.id : "")).filter(Boolean)
      : [];
    return selectModelTiers(ids);
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (requireLive) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ProviderError(`Gemination provider is not reachable at ${origin}: ${msg}`);
    }
    return selectModelTiers(["gemini-web"]);
  }
}

export function resolveConnectTarget(raw?: string): ProviderConnectTarget {
  const normalized = (raw ?? "all").trim().toLowerCase();
  switch (normalized) {
    case "all":
      return "all";
    case "codex":
      return "codex";
    case "opencode":
      return "opencode";
    case "claude":
    case "claude-code":
      return "claude";
    case "agy":
    case "antigravity":
      return "agy";
    case "cursor":
      return "cursor";
    case "omp":
      return "omp";
    default:
      throw new ProviderError(
        `Unknown provider connect target ${JSON.stringify(raw)}. Choose all, codex, opencode, claude, agy, cursor, or omp.`,
      );
  }
}

export function resolveLaunchTarget(raw?: string): ProviderLaunchTarget {
  const normalized = (raw ?? "").trim().toLowerCase();
  switch (normalized) {
    case "claude":
    case "claude-code":
      return "claude";
    case "codex":
      return "codex";
    case "opencode":
      return "opencode";
    case "agy":
    case "antigravity":
      return "agy";
    default:
      throw new ProviderError(
        "Usage: gemination provider launch <claude|codex|opencode|agy> [--model <id>] [--dry-run] [-- ...args]",
      );
  }
}

function buildCodexProviderTomlLines(baseUrl: string): string[] {
  return [
    "[model_providers.gemination]",
    'name = "Gemination Browser Gateway"',
    `base_url = ${JSON.stringify(baseUrl)}`,
    'env_key = "GEMINATION_PROVIDER_API_KEY"',
    'wire_api = "responses"',
  ];
}

function resolveOmpAgentDirLocal(env: Record<string, string | undefined>, home: string): string {
  const explicitAgent = env.PI_CODING_AGENT_DIR?.trim();
  if (explicitAgent) return resolve(explicitAgent);
  const configRoot = env.PI_CONFIG_DIR?.trim() || join(home, ".omp");
  const profile = (env.OMP_PROFILE ?? env.PI_PROFILE)?.trim();
  return profile
    ? join(configRoot, "profiles", profile, "agent")
    : join(configRoot, "agent");
}

function writeOpenCodeProvider(
  configPath: string,
  baseUrl: string,
  models: readonly string[],
): { backupPath?: string } {
  let root: Record<string, unknown> = {};
  let rawExisting: string | null = null;
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf8");
    if (raw.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new ProviderError(`OpenCode config contains invalid JSON (${configPath}): ${String(err)}`);
      }
      if (!isPlainRecord(parsed)) {
        throw new ProviderError(`OpenCode config root must be a JSON object (${configPath}).`);
      }
      root = { ...parsed };
      rawExisting = raw;
    }
  }
  const existingProviders = root.provider;
  if (existingProviders !== undefined && !isPlainRecord(existingProviders)) {
    throw new ProviderError(`OpenCode config "provider" field is not a JSON object (${configPath}).`);
  }
  let backupPath: string | undefined;
  if (rawExisting !== null) {
    backupPath = `${configPath}.gemination.bak`;
    writeFileSync(backupPath, rawExisting, { encoding: "utf8", mode: 0o600 });
  }
  const modelMap: Record<string, { name: string }> = {};
  for (const id of models) {
    modelMap[id] = { name: id };
  }
  root.provider = {
    ...(isPlainRecord(existingProviders) ? existingProviders : {}),
    gemination: {
      npm: "@ai-sdk/openai-compatible",
      name: "Gemination Browser Gateway",
      options: {
        baseURL: baseUrl,
        // Never persist a raw API key on disk; OpenCode resolves {env:...} at runtime.
        apiKey: "{env:GEMINATION_PROVIDER_API_KEY}",
      },
      models: modelMap,
    },
  };
  writeJsonAtomic(configPath, root);
  return backupPath ? { backupPath } : {};
}

function removeOpenCodeProvider(configPath: string): boolean {
  if (!existsSync(configPath)) return false;
  const raw = readFileSync(configPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ProviderError(`OpenCode config contains invalid JSON (${configPath}): ${String(err)}`);
  }
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.provider)) {
    return false;
  }
  if (!Object.prototype.hasOwnProperty.call(parsed.provider, "gemination")) {
    return false;
  }
  const nextProviders = { ...parsed.provider };
  delete nextProviders.gemination;
  writeJsonAtomic(configPath, { ...parsed, provider: nextProviders });
  return true;
}

export async function runProviderConnect(options: ProviderConnectOptions): Promise<string> {
  if (options.write && options.remove) {
    throw new ProviderError("Choose either --write or --remove, not both.");
  }
  const env = options.env ?? process.env;
  const home = options.homeDir?.trim() || env.HOME?.trim() || homedir();
  const target = resolveConnectTarget(options.target);
  const baseUrl = resolveProviderBaseUrl(options.baseUrlArg, options.port, env);
  const origin = new URL(baseUrl).origin;
  const tiers = await discoverGatewayModels(baseUrl, env.GEMINATION_PROVIDER_API_KEY, false);
  const pathOpts: ClientPathOptions = { env, homeDir: home, platform: options.platform };

  const lines: string[] = [];

  if (!options.write && !options.remove) {
    lines.push(`Gemination Provider Gateway: ${baseUrl}`);
    lines.push(`Discovered models: ${tiers.models.join(", ")}`);
    lines.push("");
    if (target === "all" || target === "codex") {
      lines.push("[Codex CLI] Add via: gemination provider connect codex --write");
      lines.push(buildCodexProviderTomlLines(baseUrl).join("\n"));
      lines.push(`Run: gemination provider launch codex --model ${tiers.coding}`);
      lines.push("");
    }
    if (target === "all" || target === "opencode") {
      lines.push("[OpenCode] Add via: gemination provider connect opencode --write");
      lines.push(
        JSON.stringify(
          {
            provider: {
              gemination: {
                npm: "@ai-sdk/openai-compatible",
                name: "Gemination Browser Gateway",
                options: { baseURL: baseUrl, apiKey: "{env:GEMINATION_PROVIDER_API_KEY}" },
                models: Object.fromEntries(tiers.models.map((id) => [id, { name: id }])),
              },
            },
          },
          null,
          2,
        ),
      );
      lines.push("");
    }
    if (target === "all" || target === "claude") {
      lines.push("[Claude Code (zero global auth mutation)]");
      lines.push(`Run: gemination provider launch claude --model ${tiers.coding}`);
      lines.push(`Or inline: ANTHROPIC_BASE_URL=${origin} ANTHROPIC_API_KEY="$GEMINATION_PROVIDER_API_KEY" claude --model ${tiers.coding}`);
      lines.push("");
    }
    if (target === "all" || target === "agy") {
      lines.push("[Google Antigravity (zero global auth mutation)]");
      lines.push("Run: gemination provider launch agy");
      lines.push("Quota-saving subagent relay: gemination provider relay install --target agy");
      lines.push("");
    }
    if (target === "all" || target === "cursor") {
      lines.push("[Cursor]");
      lines.push(`OpenAI Base URL: ${baseUrl}`);
      lines.push("API Key: value of $GEMINATION_PROVIDER_API_KEY");
      lines.push("");
    }
    if (target === "all" || target === "omp") {
      lines.push("[Oh My Pi (omp)]");
      lines.push(`Run: gemination provider connect omp --write`);
      lines.push("");
    }
    const output = maskSecrets(lines.join("\n").trimEnd()).text;
    console.log(output);
    return output;
  }

  const applyTargets: ProviderConnectTarget[] =
    target === "all" ? ["codex", "opencode", "omp"] : [target];

  for (const item of applyTargets) {
    if (item === "codex") {
      const codexPath = getClientConfigPath("codex", {
        ...pathOpts,
        overridePath: options.overridePaths?.codex,
      });
      const existing = existsSync(codexPath) ? readFileSync(codexPath, "utf8") : "";
      if (options.remove) {
        const res = removeManagedTomlBlock(
          existing,
          CODEX_PROVIDER_BEGIN,
          CODEX_PROVIDER_END,
          CODEX_PROVIDER_HEADER_RE,
          "[model_providers.gemination]",
          codexPath,
        );
        if (res.removed) {
          writeTextAtomic(codexPath, res.next);
        }
        lines.push(`codex: ${res.removed ? "removed" : "not registered"} (${codexPath})`);
      } else {
        const next = upsertManagedTomlBlock(
          existing,
          CODEX_PROVIDER_BEGIN,
          CODEX_PROVIDER_END,
          CODEX_PROVIDER_HEADER_RE,
          buildCodexProviderTomlLines(baseUrl),
          "[model_providers.gemination]",
          codexPath,
        );
        if (existing.trim().length > 0) {
          writeFileSync(`${codexPath}.gemination.bak`, existing, { encoding: "utf8", mode: 0o600 });
        }
        writeTextAtomic(codexPath, next);
        lines.push(`codex: connected (${codexPath}, env_key=GEMINATION_PROVIDER_API_KEY)`);
      }
      continue;
    }

    if (item === "opencode") {
      const ocPath = getClientConfigPath("opencode", {
        ...pathOpts,
        overridePath: options.overridePaths?.opencode,
      });
      if (options.remove) {
        const removed = removeOpenCodeProvider(ocPath);
        lines.push(`opencode: ${removed ? "removed" : "not registered"} (${ocPath})`);
      } else {
        writeOpenCodeProvider(ocPath, baseUrl, tiers.models);
        lines.push(`opencode: connected (${ocPath}, apiKey={env:GEMINATION_PROVIDER_API_KEY})`);
      }
      continue;
    }

    if (item === "omp") {
      if (options.remove) {
        const agentDir = resolveOmpAgentDirLocal(env, home);
        let removedCount = 0;
        for (const filename of ["gemination-provider.js", "gemination-memory.js"]) {
          const extPath = join(agentDir, "extensions", filename);
          if (existsSync(extPath)) {
            const content = readFileSync(extPath, "utf8");
            if (content.includes("gemination")) {
              rmSync(extPath, { force: true });
              removedCount++;
            }
          }
        }
        lines.push(`omp: ${removedCount > 0 ? "removed" : "not registered"} (${agentDir})`);
      } else {
        const { registerOmpProvider } = await import("./omp-provider.ts");
        const envKeys = ["HOME", "PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
        const saved = new Map<string, string | undefined>();
        if (options.env !== undefined || options.homeDir !== undefined) {
          for (const key of envKeys) {
            saved.set(key, process.env[key]);
            const override = key === "HOME" ? home : env[key];
            if (override === undefined) delete process.env[key];
            else process.env[key] = override;
          }
        }
        try {
          const registeredPath = registerOmpProvider(baseUrl);
          lines.push(`omp: connected (${registeredPath})`);
        } finally {
          if (saved.size > 0) {
            for (const [key, prev] of saved) {
              if (prev === undefined) delete process.env[key];
              else process.env[key] = prev;
            }
          }
        }
      }
      continue;
    }

    if (item === "claude" || item === "agy" || item === "cursor") {
      lines.push(
        `${item}: global credentials are intentionally left untouched. Use \`gemination provider launch ${item === "cursor" ? "claude" : item}\` or set Base URL ${item === "agy" ? origin : baseUrl}.`,
      );
    }
  }

  const output = maskSecrets(lines.join("\n")).text;
  console.log(output);
  return output;
}

function prepareIsolatedClaudeDir(configDir: string, home: string): string {
  const harnessDir = join(resolve(configDir), "harnesses", "claude");
  mkdirSync(harnessDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(harnessDir, 0o700);
  } catch {
    // Platform does not enforce POSIX mode bits.
  }
  const sourceClaudeDir = join(home, ".claude");
  for (const safeDir of ["skills", "commands", "agents"] as const) {
    const src = join(sourceClaudeDir, safeDir);
    const dst = join(harnessDir, safeDir);
    if (existsSync(src) && !existsSync(dst)) {
      try {
        symlinkSync(src, dst, "dir");
      } catch {
        // Ignore symlink failure if another harness already created it or FS restricts symlinks.
      }
    }
  }
  return harnessDir;
}

function hasModelFlag(args: readonly string[]): boolean {
  return args.some((arg) => arg === "--model" || arg === "-m" || arg.startsWith("--model=") || arg.startsWith("-m="));
}

function hasSettingsFlag(args: readonly string[]): boolean {
  return args.some((arg) => arg === "--settings" || arg.startsWith("--settings="));
}

export async function runProviderLaunch(options: ProviderLaunchOptions): Promise<LaunchPlan> {
  const env = options.env ?? process.env;
  const home = options.homeDir?.trim() || env.HOME?.trim() || homedir();
  const apiKey = env.GEMINATION_PROVIDER_API_KEY?.trim();
  if (!apiKey) {
    throw new ProviderError("Set GEMINATION_PROVIDER_API_KEY before launching a client against Gemination.");
  }

  const client = resolveLaunchTarget(options.target);
  const baseUrl = resolveProviderBaseUrl(undefined, options.port, env);
  const origin = new URL(baseUrl).origin;
  const tiers = await discoverGatewayModels(baseUrl, apiKey, !options.dryRun);
  const chosenModel = options.model?.trim() || tiers.coding;
  const passthrough = [...(options.passthroughArgs ?? [])];
  const cfgDir = resolveConfigDir({ configDir: options.configDir });
  ensureDirSecure(cfgDir);

  const noProxyEnv = mergeNoProxy(env);
  let command: string;
  let args: string[];
  let isolatedConfigDir: string | undefined;
  const launchEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) launchEnv[k] = v;
  }
  launchEnv.NO_PROXY = noProxyEnv.NO_PROXY;
  launchEnv.no_proxy = noProxyEnv.no_proxy;
  launchEnv.GEMINATION_PROVIDER_API_KEY = apiKey;

  switch (client) {
    case "claude": {
      const bin = Bun.which("claude");
      if (!bin && !options.dryRun) {
        throw new ProviderError("Claude Code CLI (`claude`) was not found on PATH.");
      }
      command = bin ?? "claude";
      isolatedConfigDir = prepareIsolatedClaudeDir(cfgDir, home);
      launchEnv.CLAUDE_CONFIG_DIR = isolatedConfigDir;
      launchEnv.ANTHROPIC_BASE_URL = origin;
      launchEnv.ANTHROPIC_API_KEY = apiKey;
      launchEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = tiers.flagship;
      launchEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = chosenModel;
      launchEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = tiers.fast;
      launchEnv.CLAUDE_CODE_SUBAGENT_MODEL = tiers.fast;
      args = hasModelFlag(passthrough) ? passthrough : ["--model", chosenModel, ...passthrough];
      break;
    }
    case "codex": {
      const bin = Bun.which("codex");
      if (!bin && !options.dryRun) {
        throw new ProviderError("Codex CLI (`codex`) was not found on PATH.");
      }
      command = bin ?? "codex";
      const codexFlags = [
        "-c",
        'model_provider="gemination"',
        "-c",
        'model_providers.gemination.name="Gemination"',
        "-c",
        `model_providers.gemination.base_url=${JSON.stringify(baseUrl)}`,
        "-c",
        'model_providers.gemination.env_key="GEMINATION_PROVIDER_API_KEY"',
        "-c",
        'model_providers.gemination.wire_api="responses"',
      ];
      if (!hasModelFlag(passthrough)) {
        codexFlags.push("-m", chosenModel);
      }
      args = [...codexFlags, ...passthrough];
      break;
    }
    case "opencode": {
      const bin = Bun.which("opencode");
      if (!bin && !options.dryRun) {
        throw new ProviderError("OpenCode CLI (`opencode`) was not found on PATH.");
      }
      command = bin ?? "opencode";
      launchEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        provider: {
          gemination: {
            npm: "@ai-sdk/openai-compatible",
            name: "Gemination Browser Gateway",
            options: {
              baseURL: baseUrl,
              apiKey: "{env:GEMINATION_PROVIDER_API_KEY}",
            },
            models: Object.fromEntries(tiers.models.map((id) => [id, { name: id }])),
          },
        },
        model: `gemination/${chosenModel}`,
      });
      args = hasModelFlag(passthrough) ? passthrough : ["-m", `gemination/${chosenModel}`, ...passthrough];
      break;
    }
    case "agy": {
      const bin = Bun.which("agy");
      if (!bin && !options.dryRun) {
        throw new ProviderError("Antigravity CLI (`agy`) was not found on PATH.");
      }
      command = bin ?? "agy";
      launchEnv.GOOGLE_GEMINI_BASE_URL = origin;
      launchEnv.GEMINI_API_KEY = apiKey;
      args = hasSettingsFlag(passthrough)
        ? passthrough
        : ["--settings", JSON.stringify({ modelProvider: "gemini" }), ...passthrough];
      break;
    }
  }

  const redactedEnv: Record<string, string> = {
    NO_PROXY: launchEnv.NO_PROXY,
    no_proxy: launchEnv.no_proxy,
    GEMINATION_PROVIDER_API_KEY: "***",
  };
  for (const key of [
    "CLAUDE_CONFIG_DIR",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "OPENCODE_CONFIG_CONTENT",
    "GOOGLE_GEMINI_BASE_URL",
  ]) {
    if (launchEnv[key] !== undefined) {
      redactedEnv[key] = launchEnv[key];
    }
  }
  if (launchEnv.ANTHROPIC_API_KEY !== undefined) redactedEnv.ANTHROPIC_API_KEY = "***";
  if (launchEnv.GEMINI_API_KEY !== undefined) redactedEnv.GEMINI_API_KEY = "***";

  const plan: LaunchPlan = {
    client,
    command,
    args,
    baseUrl,
    origin,
    model: chosenModel,
    ...(isolatedConfigDir ? { isolatedConfigDir } : {}),
    env: redactedEnv,
  };

  if (options.dryRun) {
    console.log(maskSecrets(JSON.stringify(plan, null, 2)).text);
    return plan;
  }

  const child = Bun.spawn([command, ...args], {
    env: launchEnv,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
  return plan;
}
