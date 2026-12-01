import { JSONC, YAML } from "bun";
import { Database, SQLiteError } from "bun:sqlite";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Document, isAlias, isMap, parseDocument } from "yaml";
import { z } from "zod";

const MODELS_FILENAMES = ["models.yml", "models.yaml", "models.json"] as const;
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

type ModelsFile = {
  readonly filename: (typeof MODELS_FILENAMES)[number];
  readonly path: string;
  readonly targetPath: string;
  readonly source: string;
  readonly mode: number;
};

class OmpModelsConfigError extends Error {
  readonly name = "OmpModelsConfigError";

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
      throw new OmpModelsConfigError(root, `Invalid OMP profile ${JSON.stringify(profile)}`);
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
    throw new OmpModelsConfigError(path, "Incompatible providers.gemination entry");
  }
  const provider = parsed.data;
  if (provider.baseUrl !== baseUrl) {
    throw new OmpModelsConfigError(
      path,
      "Incompatible providers.gemination.baseUrl. Edit providers.gemination.baseUrl in this file if you intend to change the Gemination port or endpoint",
    );
  }

  const overrides = new Map(provider.modelOverrides);
  for (const [id, route] of overrides) {
    if ((route.baseUrl ?? baseUrl) !== baseUrl || (route.api ?? provider.api) !== provider.api) {
      throw new OmpModelsConfigError(path, `Incompatible route in providers.gemination.modelOverrides[${JSON.stringify(id)}]`);
    }
  }
  for (const [index, model] of (provider.models ?? []).entries()) {
    // OMP applies a matching model override after the custom model definition.
    const effectiveApi = overrides.get(model.id)?.api ?? model.api ?? provider.api;
    if ((model.baseUrl ?? baseUrl) !== baseUrl || effectiveApi !== provider.api) {
      throw new OmpModelsConfigError(path, `Incompatible route in providers.gemination.models[${index}]`);
    }
  }
}

function readModelsFile(agentDir: string): ModelsFile | undefined {
  for (const filename of MODELS_FILENAMES) {
    const path = join(agentDir, filename);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) continue;

    const targetPath = entry.isSymbolicLink() ? realpathSync(path) : path;
    const regularFile = targetPath === path ? entry : statSync(targetPath);
    if (!regularFile.isFile()) {
      throw new OmpModelsConfigError(path, "Expected a regular OMP models file");
    }

    const bytes = readFileSync(targetPath);
    try {
      const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      return { filename, path, targetPath, source, mode: regularFile.mode & 0o777 };
    } catch (cause) {
      throw new OmpModelsConfigError(path, "Expected a UTF-8 OMP models file", { cause });
    }
  }
  return undefined;
}

function parseModelsFile(file: ModelsFile | undefined): {
  readonly document: Document;
  readonly config: z.infer<typeof modelsConfigSchema>;
} {
  if (!file) return { document: new Document(), config: {} };

  try {
    if (file.filename === "models.json") {
      const config = modelsConfigSchema.parse(JSONC.parse(file.source));
      return { document: new Document(config), config };
    }

    const document = parseDocument(file.source, { intAsBigInt: true, prettyErrors: false });
    const [error] = document.errors;
    if (error) throw error;
    const config = modelsConfigSchema.parse(document.contents === null ? {} : YAML.parse(file.source));
    return { document, config };
  } catch (cause) {
    throw new OmpModelsConfigError(file.path, "Cannot parse the OMP models file as a provider mapping", { cause });
  }
}

function writeModelsFile(
  targetPath: string,
  content: string,
  options: { readonly agentDir: string; readonly previous: ModelsFile | undefined; readonly mode: number },
): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(dir, ".gemination-models-"));
  try {
    const stagedPath = join(stage, "models.yml");
    writeFileSync(stagedPath, content, { encoding: "utf8", mode: 0o600 });
    chmodSync(stagedPath, options.mode);

    // Keep the sidecar so all writers lock the same file. SQLite releases its lock when a process exits.
    using lock = new Database(join(dir, ".gemination-models.lock"));
    try {
      lock.exec("BEGIN IMMEDIATE");
    } catch (cause) {
      if (cause instanceof SQLiteError && cause.code === "SQLITE_BUSY") {
        throw new OmpModelsConfigError(
          targetPath,
          "Another Gemination registration is in progress. Retry after it completes",
          { cause },
        );
      }
      throw cause;
    }

    // Recheck for changes by editors that do not participate in this lock.
    if (!isDeepStrictEqual(readModelsFile(options.agentDir), options.previous)) {
      throw new OmpModelsConfigError(targetPath, "The OMP models file changed during registration");
    }
    if (!options.previous || options.previous.filename === "models.json") {
      try {
        linkSync(stagedPath, targetPath);
      } catch (cause) {
        if (cause instanceof Error && "code" in cause && cause.code === "EEXIST") {
          throw new OmpModelsConfigError(targetPath, "The OMP models file appeared during registration", { cause });
        }
        throw cause;
      }
    } else {
      renameSync(stagedPath, targetPath);
    }
  } finally {
    rmSync(stage, { force: true, recursive: true });
  }
}

export function registerOmpProvider(baseUrl: string): string {
  const agentDir = resolveOmpAgentDir();
  const previous = readModelsFile(agentDir);
  const canonicalPath = join(agentDir, MODELS_FILENAMES[0]);
  const existingYaml = previous?.filename === "models.json" ? undefined : previous;
  const activePath = existingYaml?.path ?? canonicalPath;
  const { document, config } = parseModelsFile(previous);
  const provider = { baseUrl, ...PROVIDER };
  const providers = config.providers ?? {};
  const registered = Object.hasOwn(providers, "gemination");

  if (registered) {
    validateRegisteredProvider(providers.gemination, baseUrl, previous?.path ?? activePath);
    if (existingYaml) return activePath;
  } else {
    const providerMap = document.get("providers", true);
    if (isMap(providerMap)) {
      providerMap.set("gemination", document.createNode(provider));
    } else if (isAlias(providerMap)) {
      document.set("providers", document.createNode({ "<<": providerMap, gemination: provider }));
    } else if (providerMap === undefined) {
      document.set("providers", document.createNode({ ...providers, gemination: provider }));
    } else {
      throw new OmpModelsConfigError(activePath, "Cannot safely add to the OMP providers mapping");
    }
  }

  // OMP parses YAML with Bun. Check that reserializing the document also preserves alias-derived settings.
  const content = document.toString({ lineWidth: 0 });
  const expected = registered ? config : { ...config, providers: { ...providers, gemination: provider } };
  if (!isDeepStrictEqual(YAML.parse(content), expected)) {
    throw new OmpModelsConfigError(activePath, "Cannot save the OMP models file without changing existing settings");
  }

  // OMP migrates legacy JSONC to models.yml and keeps models.json as the original source.
  writeModelsFile(existingYaml?.targetPath ?? activePath, content, {
    agentDir,
    previous,
    mode: existingYaml?.mode ?? 0o600,
  });
  return activePath;
}
