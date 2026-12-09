import { JSONC, YAML } from "bun";
import { createHash } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseDocument } from "yaml";
import { z } from "zod";
import { renderOmpMemoryExtension } from "./omp-memory";
import { browserTransportSource } from "./omp-transport";

const MODELS_FILENAMES = ["models.yml", "models.yaml", "models.json"] as const;
const EXTENSION_FILENAME = "gemination-provider.js";
const MEMORY_EXTENSION_FILENAME = "gemination-memory.js";
const PROVIDER = {
  api: "openai-completions",
  apiKey: "GEMINATION_PROVIDER_API_KEY",
  discovery: { type: "openai-models-list" },
} as const;

const modelsConfigSchema = z.looseObject({
  providers: z.record(z.string(), z.unknown()).optional(),
});
const headersSchema = z
  .record(z.string(), z.string())
  .refine((headers) => Object.keys(headers).every((name) => name.trim().toLowerCase() !== "authorization"));
const modelRouteSchema = z.object({
  baseUrl: z.string().optional(),
  api: z.string().optional(),
  headers: headersSchema.optional(),
});
// Parse entries so a model ID such as "__proto__" is retained by validation.
const modelOverridesSchema = z.preprocess(
  (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : undefined,
  z.array(z.tuple([z.string(), modelRouteSchema])),
);
const providerSchema = z.object({
  baseUrl: z.string(),
  api: z.literal(PROVIDER.api),
  apiKey: z.literal(PROVIDER.apiKey),
  discovery: z.object({ type: z.literal(PROVIDER.discovery.type) }),
  auth: z.literal("apiKey").optional(),
  headers: headersSchema.optional(),
  models: z.array(modelRouteSchema.extend({ id: z.string().min(1) })).optional(),
  modelOverrides: modelOverridesSchema.optional(),
  transport: z.never().optional(),
});

class OmpRegistrationError extends Error {
  readonly name = "OmpRegistrationError";

  constructor(readonly path: string, message: string, options?: ErrorOptions) {
    super(`${message} (${path}).`, options);
  }
}

function isNamedProfile(profile: string | undefined): profile is string {
  return Boolean(
    profile &&
    profile !== "default" &&
    /^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile) &&
    !profile.endsWith(".") &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/.test(profile),
  );
}

function resolveOmpAgentDir(): string {
  const env = process.env;
  const root = join(homedir(), env.PI_CONFIG_DIR || ".omp");
  const profile = (env.OMP_PROFILE ?? env.PI_PROFILE)?.trim();
  if (profile && profile !== "default") {
    if (!isNamedProfile(profile)) {
      throw new OmpRegistrationError(root, `Invalid OMP profile ${JSON.stringify(profile)}`);
    }
    return join(root, "profiles", profile, "agent");
  }

  // OMP can pass its derived agent directory to a child alongside the legacy profile.
  const legacy = env.PI_PROFILE?.trim();
  const inheritedAgentDir = isNamedProfile(legacy) ? join(root, "profiles", legacy, "agent") : undefined;
  const override = env.PI_CODING_AGENT_DIR;
  return override && override !== inheritedAgentDir ? resolve(override) : join(root, "agent");
}

function validateRegisteredProvider(entry: unknown, baseUrl: string, path: string): void {
  const parsed = providerSchema.safeParse(entry);
  if (!parsed.success) {
    throw new OmpRegistrationError(path, "Incompatible providers.gemination entry");
  }
  const provider = parsed.data;
  if (provider.baseUrl !== baseUrl) {
    throw new OmpRegistrationError(
      path,
      "Incompatible providers.gemination.baseUrl. Edit providers.gemination.baseUrl in this file if you intend to change the Gemination port or endpoint",
    );
  }

  const overrides = new Map(provider.modelOverrides);
  for (const [id, route] of overrides) {
    if ((route.baseUrl ?? baseUrl) !== baseUrl || (route.api ?? provider.api) !== provider.api) {
      throw new OmpRegistrationError(path, `Incompatible route in providers.gemination.modelOverrides[${JSON.stringify(id)}]`);
    }
  }
  for (const [index, model] of (provider.models ?? []).entries()) {
    // OMP applies a matching model override after the custom model definition.
    const effectiveApi = overrides.get(model.id)?.api ?? model.api ?? provider.api;
    if ((model.baseUrl ?? baseUrl) !== baseUrl || effectiveApi !== provider.api) {
      throw new OmpRegistrationError(path, `Incompatible route in providers.gemination.models[${index}]`);
    }
  }
}

function existingModelsRegistration(agentDir: string, baseUrl: string): string | undefined {
  for (const filename of MODELS_FILENAMES) {
    const path = join(agentDir, filename);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) continue;

    const file = entry.isSymbolicLink() ? statSync(path) : entry;
    if (!file.isFile()) {
      throw new OmpRegistrationError(path, "Expected a regular OMP models file");
    }

    const bytes = readFileSync(path);
    let config: z.infer<typeof modelsConfigSchema>;
    try {
      const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      if (filename === "models.json") {
        config = modelsConfigSchema.parse(JSONC.parse(source));
      } else {
        // Detect duplicate keys before reading values with OMP's YAML parser.
        const document = parseDocument(source, { intAsBigInt: true, prettyErrors: false });
        const [error] = document.errors;
        if (error) throw error;
        config = modelsConfigSchema.parse(document.contents === null ? {} : YAML.parse(source));
      }
    } catch (cause) {
      throw new OmpRegistrationError(path, "Cannot parse the OMP models file as a provider mapping", { cause });
    }

    if (!config.providers || !Object.hasOwn(config.providers, "gemination")) return undefined;
    validateRegisteredProvider(config.providers.gemination, baseUrl, path);
    return path;
  }
  return undefined;
}

function renderExtension(baseUrl: string): string {
  return `// managed-by: gemination provider omp
const baseUrl = ${JSON.stringify(baseUrl)};
const keyEnv = ${JSON.stringify(PROVIDER.apiKey)};

class DiscoveryError extends Error {
  name = "GeminationDiscoveryError";
}

export default async function (pi) {
  // OMP otherwise resolves an unset environment variable name as a literal key.
  const key = process.env[keyEnv]?.trim();
  if (!key) return;
  const stream = await discoverBrowserStream(key);
  pi.registerProvider("gemination", {
    baseUrl,
    api: ${JSON.stringify(PROVIDER.api)},
    apiKey: keyEnv,
    ...(stream ? { stream } : {}),
    async fetchDynamicModels(apiKey) {
      const key = apiKey?.trim();
      if (!key) throw new DiscoveryError("Gemination provider API key is unavailable");
      const response = await fetch(baseUrl + "/models", {
        headers: { Authorization: "Bearer " + key },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new DiscoveryError("Gemination model discovery returned HTTP " + response.status);
      const data = (await response.json())?.data;
      if (!Array.isArray(data)) throw new DiscoveryError("Invalid Gemination model list");
      return data.flatMap((model) => {
        if (typeof model?.id !== "string" || !model.id.trim()) return [];
        const contextWindow = [model.max_model_len, model.context_length].find(isTokenLimit) ?? 163840;
        const outputLimit = [model.max_output_tokens, model.max_completion_tokens, model.max_tokens].find(isTokenLimit) ?? 16384;
        const supportsImages = Array.isArray(model.input_modalities) && model.input_modalities.includes("image");
        return [{
          id: model.id,
          name: model.id,
          input: supportsImages ? ["text", "image"] : ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow,
          maxTokens: Math.min(outputLimit, contextWindow),
          reasoning: typeof model.reasoning === "boolean" ? model.reasoning : undefined,
          compat: { supportsStore: false, supportsDeveloperRole: true, supportsUsageInStreaming: true },
        }];
      });
    },
  });
}

function isTokenLimit(value) {
  return Number.isSafeInteger(value) && value > 0;
}

${browserTransportSource}
`;
}

function extensionMatches(path: string, content: string): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return false;
  // The v0.5 provider generator remains byte-for-byte unchanged. A proven old
  // provider can gain the companion without overwriting its journal or file;
  // a marker alone never establishes ownership of user-edited code.
  if (entry.isFile() && createHash("sha256").update(readFileSync(path)).digest("hex") ===
      createHash("sha256").update(content).digest("hex")) return true;
  throw new OmpRegistrationError(path, "An OMP extension already exists here. Move it before registering this endpoint");
}

function publishExtension(path: string, content: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(dir, ".gemination-provider-"));
  try {
    const stagedPath = join(stage, "provider");
    writeFileSync(stagedPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try {
      // Publish an entire extension only if its destination is still free.
      linkSync(stagedPath, path);
    } catch (cause) {
      if (!(cause instanceof Error) || !("code" in cause) || cause.code !== "EEXIST" || !extensionMatches(path, content)) {
        throw cause;
      }
    }
  } finally {
    rmSync(stage, { force: true, recursive: true });
  }
}

export function registerOmpProvider(baseUrl: string): string {
  const agentDir = resolveOmpAgentDir();
  const modelsPath = existingModelsRegistration(agentDir, baseUrl);
  const path = join(agentDir, "extensions", EXTENSION_FILENAME);
  const content = renderExtension(baseUrl);
  const memoryPath = join(agentDir, "extensions", MEMORY_EXTENSION_FILENAME);
  const memoryContent = renderOmpMemoryExtension(baseUrl);

  // Check both destinations before publishing either one. Compatible existing
  // models.yml routes need only the memory companion, never a provider override.
  const hasProvider = extensionMatches(path, content);
  const hasMemory = extensionMatches(memoryPath, memoryContent);
  if (!modelsPath && !hasProvider) publishExtension(path, content);
  if (!hasMemory) publishExtension(memoryPath, memoryContent);
  return modelsPath ?? path;
}
