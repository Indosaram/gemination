import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveConfigDir } from "./config.ts";
import { apiRoot } from "./provider-clients.ts";
import { ProviderError } from "./provider-release.ts";

export type TwoCliCommand = "ask" | "repl" | "status" | "install-cli";

export const EXIT_CODE = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  AUTH: 3,
  QUOTA: 4,
  TIMEOUT: 5,
} as const;

export type TwoCliExitCode = (typeof EXIT_CODE)[keyof typeof EXIT_CODE];

const TWO_CLI_COMMANDS = new Set<TwoCliCommand>(["ask", "repl", "status", "install-cli"]);
const DEFAULT_MODEL = "gemini-web";
const DEFAULT_AGENT_MODEL = "gemini-agents";
const LEGACY_AGENT_MODEL = "gemini-agent";
const DEFAULT_PORT = 8083;
const DEFAULT_AGENT_PORT = 8084;
const DEFAULT_TIMEOUT_SEC = 120;
const DEFAULT_AGENT_TIMEOUT_SEC = 620;
const STATUS_TIMEOUT_SEC = 10;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_PROMPT_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const SHIM_MARKER = "# managed-by: gemination install-cli";

function expandUserPath(rawPath: string, home: string): string {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) return join(home, rawPath.slice(2));
  return rawPath;
}

export interface TwoCliIo {
  readonly readAllStdin?: () => Promise<string>;
  readonly readLine?: (promptText: string) => Promise<string | null>;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly isStdinTTY?: boolean;
  readonly env?: Record<string, string | undefined>;
  readonly cwd?: string;
  readonly homeDir?: string;
}

class Cli2UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Cli2UsageError";
  }
}

class Cli2AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Cli2AuthError";
  }
}

interface HttpJsonResult {
  readonly ok: boolean;
  readonly status: number;
  readonly data: unknown;
  readonly rawText: string;
  readonly headers: Headers;
  readonly exitCode: TwoCliExitCode;
  readonly errorCode: string;
  readonly errorMessage: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function is2CliCommand(cmd?: string): cmd is TwoCliCommand {
  return cmd !== undefined && TWO_CLI_COMMANDS.has(cmd as TwoCliCommand);
}

function isAgentModel(model: string | undefined): boolean {
  return [DEFAULT_AGENT_MODEL, LEGACY_AGENT_MODEL].some((name) =>
    model === name || Boolean(model?.startsWith(name + ":")));
}

function resolveTrack(values: Record<string, unknown>): boolean {
  const track = typeof values.track === "string" ? values.track.trim().toLowerCase() : "";
  if (track) {
    if (["agent", "agents", "gemini-agents", "gemini-agents2api", "gemini-agent", "gemini-agent2api"].includes(track)) return true;
    if (["web", "gemini-web", "provider"].includes(track)) return false;
    throw new Cli2UsageError(`Unknown --track value "${String(values.track)}" (use web or agent).`);
  }
  if (values.agent === true) return true;
  return isAgentModel(typeof values.model === "string" ? values.model.trim() : undefined);
}

function defaultStdout(text: string): void {
  process.stdout.write(text);
}

function defaultStderr(text: string): void {
  process.stderr.write(text);
}

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_PROMPT_BYTES) {
      throw new Cli2UsageError(`Standard input exceeds ${MAX_PROMPT_BYTES} UTF-8 bytes.`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function createDefaultLineReader(): (promptText: string) => Promise<string | null> {
  const decoder = new TextDecoder();
  let remainder = "";
  let ended = false;
  const iterator = process.stdin[Symbol.asyncIterator]();

  return async (promptText: string): Promise<string | null> => {
    process.stdout.write(promptText);
    while (true) {
      const nl = remainder.indexOf("\n");
      if (nl !== -1) {
        const line = remainder.slice(0, nl).replace(/\r$/, "");
        remainder = remainder.slice(nl + 1);
        return line;
      }
      if (ended) {
        if (remainder.length > 0) {
          const line = remainder.replace(/\r$/, "");
          remainder = "";
          return line;
        }
        return null;
      }
      const next = await iterator.next();
      if (next.done) {
        ended = true;
        continue;
      }
      remainder += typeof next.value === "string"
        ? next.value
        : decoder.decode(next.value, { stream: true });
    }
  };
}

function emitJsonErr(io: TwoCliIo, code: string, message: string, extra?: Record<string, unknown>): void {
  const err = io.stderr ?? defaultStderr;
  err(`${JSON.stringify({ error: { code, message, ...(extra ?? {}) } })}\n`);
}

function emitOutput(io: TwoCliIo, payload: unknown, jsonMode: boolean, textValue?: string): void {
  const out = io.stdout ?? defaultStdout;
  if (jsonMode) {
    out(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  out(`${textValue ?? JSON.stringify(payload, null, 2)}\n`);
}

function normalizeFileFlags(raw: unknown): string[] {
  if (typeof raw === "string") return [raw];
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string");
  return [];
}

function readUtf8Attachment(pathArg: string, cwd: string, home: string): string {
  const candidate = expandUserPath(pathArg, home);
  const target = resolve(cwd, candidate);
  let stats;
  try {
    stats = statSync(target);
  } catch {
    throw new Cli2UsageError(`Attachment not found: ${pathArg}`);
  }
  if (!stats.isFile()) {
    throw new Cli2UsageError(`Attachment is not a regular file: ${pathArg}`);
  }
  if (stats.size > MAX_FILE_BYTES) {
    throw new Cli2UsageError(`Attachment exceeds ${MAX_FILE_BYTES} bytes: ${pathArg}`);
  }
  const raw = readFileSync(target);
  if (raw.includes(0)) {
    throw new Cli2UsageError(`Attachment appears to be binary (expected UTF-8 text): ${pathArg}`);
  }
  const text = raw.toString("utf8");
  return `<file path="${target}">\n${text}\n</file>`;
}

export async function composePromptInput(options: {
  readonly positionals: readonly string[];
  readonly files: readonly string[];
  readonly io?: TwoCliIo;
}): Promise<string> {
  const io = options.io ?? {};
  const cwd = io.cwd ?? process.cwd();
  const home = io.homeDir ?? homedir();
  const isTTY = io.isStdinTTY ?? Boolean(process.stdin.isTTY);
  const readStdin = io.readAllStdin ?? readProcessStdin;

  const blocks = options.files.map((filePath) => readUtf8Attachment(filePath, cwd, home));
  const useExplicitDash = options.positionals.length === 1 && options.positionals[0] === "-";
  const positionalText = useExplicitDash ? "" : options.positionals.join(" ").trim();

  let stdinText = "";
  if (useExplicitDash) {
    stdinText = (await readStdin()).trim();
    if (!stdinText) {
      throw new Cli2UsageError("Standard input (-) is empty.");
    }
  } else if (!isTTY) {
    stdinText = (await readStdin()).trim();
  }

  if (positionalText && stdinText) {
    blocks.push(`<stdin>\n${stdinText}\n</stdin>`);
    blocks.push(positionalText);
  } else if (positionalText) {
    blocks.push(positionalText);
  } else if (stdinText) {
    blocks.push(stdinText);
  }

  const combined = blocks.join("\n\n").trim();
  if (!combined) {
    throw new Cli2UsageError("Prompt is empty. Pass prompt text, pipe stdin, or attach -f <file>.");
  }
  if (Buffer.byteLength(combined, "utf8") > MAX_PROMPT_BYTES) {
    throw new Cli2UsageError(`Combined prompt exceeds ${MAX_PROMPT_BYTES} UTF-8 bytes.`);
  }
  return combined;
}

function parsePositivePort(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new Cli2UsageError(`Invalid --port value: ${text}`);
  }
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Cli2UsageError(`Port must be between 1 and 65535 (got ${text}).`);
  }
  return port;
}

function parseTimeoutMs(raw: unknown, fallbackSec: number): number {
  if (raw === undefined) return fallbackSec * 1000;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Cli2UsageError(`Invalid --timeout value "${String(raw)}"; expected positive seconds.`);
  }
  return Math.round(seconds * 1000);
}

function resolveConnectionSettings(
  values: Record<string, unknown>,
  io: TwoCliIo,
  agent = false,
): { readonly baseUrl: string; readonly configDir: string } {
  const env = io.env ?? process.env;
  const configDirArg = typeof values["config-dir"] === "string" ? values["config-dir"] : undefined;
  const profileArg = typeof values.profile === "string" ? values.profile : undefined;
  const prevConfigEnv = process.env.GEMINATION_CONFIG_DIR;
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  let configDir: string;
  try {
    if (io.env !== undefined && !configDirArg && !profileArg) {
      if (env.GEMINATION_CONFIG_DIR === undefined) delete process.env.GEMINATION_CONFIG_DIR;
      else process.env.GEMINATION_CONFIG_DIR = env.GEMINATION_CONFIG_DIR;
    }
    if (io.homeDir !== undefined && !configDirArg && !profileArg && !env.GEMINATION_CONFIG_DIR) {
      process.env.HOME = io.homeDir;
      process.env.USERPROFILE = io.homeDir;
    }
    configDir = resolveConfigDir({ configDir: configDirArg, profile: profileArg });
  } catch (err) {
    throw new Cli2UsageError(err instanceof Error ? err.message : String(err));
  } finally {
    if (prevConfigEnv === undefined) delete process.env.GEMINATION_CONFIG_DIR;
    else process.env.GEMINATION_CONFIG_DIR = prevConfigEnv;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  }

  const baseUrlArg = typeof values["base-url"] === "string" ? values["base-url"].trim() : "";
  const port = parsePositivePort(values.port);
  if (baseUrlArg && port !== undefined) throw new Cli2UsageError("Choose a base URL or --port.");
  const envBase = agent ? env.GEMINATION_AGENTS_BASE_URL?.trim() : env.GEMINATION_PROVIDER_BASE_URL?.trim();
  const chosen = baseUrlArg || envBase;
  const targetPort = port ?? (agent ? DEFAULT_AGENT_PORT : DEFAULT_PORT);
  try {
    const baseUrl = apiRoot(chosen || `http://127.0.0.1:${targetPort}/v1`);
    return { baseUrl, configDir };
  } catch (err) {
    throw new Cli2UsageError(err instanceof Error ? err.message : String(err));
  }
}

function resolveProviderApiKey(
  values: Record<string, unknown>,
  configDir: string,
  io: TwoCliIo,
  required: boolean,
  agent = false,
): string | undefined {
  const env = io.env ?? process.env;
  const explicitKey = typeof values["api-key"] === "string" ? values["api-key"].trim() : "";
  if (explicitKey) return explicitKey;

  const keyFileArg = typeof values["key-file"] === "string" ? values["key-file"].trim() : "";
  if (keyFileArg) {
    const home = io.homeDir ?? homedir();
    const resolvedKeyFile = resolve(io.cwd ?? process.cwd(), expandUserPath(keyFileArg, home));
    if (!existsSync(resolvedKeyFile)) {
      throw new Cli2UsageError(`Key file not found: ${keyFileArg}`);
    }
    const content = readFileSync(resolvedKeyFile, "utf8").trim();
    if (!content) {
      throw new Cli2AuthError(`Key file is empty: ${keyFileArg}`);
    }
    return content;
  }

  const envKeyName = agent ? "GEMINATION_AGENTS_API_KEY" : "GEMINATION_PROVIDER_API_KEY";
  const fromEnv = env[envKeyName]?.trim();
  if (fromEnv) return fromEnv;

  const defaultKeyFile = join(configDir, agent ? "agents.key" : "provider.key");
  if (existsSync(defaultKeyFile)) {
    const stored = readFileSync(defaultKeyFile, "utf8").trim();
    if (stored) return stored;
  }

  if (required) {
    throw new Cli2AuthError(
      `${envKeyName} is not set. Export ${envKeyName}, pass --api-key / --key-file, or store the key in ${defaultKeyFile}.`,
    );
  }
  return undefined;
}

function classifyHttpFailure(status: number, rawBody: string, parsedData: unknown): {
  readonly exitCode: TwoCliExitCode;
  readonly errorCode: string;
  readonly errorMessage: string;
} {
  const errObj = isPlainRecord(parsedData) && isPlainRecord(parsedData.error) ? parsedData.error : undefined;
  const plainError = isPlainRecord(parsedData) && typeof parsedData.error === "string" && parsedData.error.trim()
    ? parsedData.error.trim()
    : "";
  const bodyMessage =
    typeof errObj?.message === "string" && errObj.message.trim()
      ? errObj.message.trim()
      : plainError || rawBody.trim().slice(0, 400) || `HTTP ${status}`;
  const bodyCode =
    typeof errObj?.code === "string" && errObj.code.trim()
      ? errObj.code.trim()
      : plainError;

  if (status === 401 || status === 403 || bodyCode === "unauthorized" || bodyCode === "login_required") {
    return { exitCode: EXIT_CODE.AUTH, errorCode: bodyCode || "unauthorized", errorMessage: bodyMessage };
  }
  if (status === 429 || bodyCode === "quota_exhausted" || bodyCode === "rate_limited") {
    return { exitCode: EXIT_CODE.QUOTA, errorCode: bodyCode || "rate_limited", errorMessage: bodyMessage };
  }
  if (
    status === 504 ||
    status === 408 ||
    bodyCode === "agent_run_timeout" ||
    bodyCode === "still_running" ||
    bodyCode === "timeout"
  ) {
    return { exitCode: EXIT_CODE.TIMEOUT, errorCode: bodyCode || "timeout", errorMessage: bodyMessage };
  }
  if (status === 400 || status === 404 || status === 422) {
    return { exitCode: EXIT_CODE.USAGE, errorCode: bodyCode || `http_${status}`, errorMessage: bodyMessage };
  }
  return { exitCode: EXIT_CODE.ERROR, errorCode: bodyCode || `http_${status}`, errorMessage: bodyMessage };
}

async function readBoundedText(response: Response, limitBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return await response.text();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limitBytes) {
        throw new ProviderError(`Gateway response exceeded ${limitBytes} bytes.`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function requestGatewayJson(options: {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly apiKey?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly timeoutMs: number;
}): Promise<HttpJsonResult> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  let response: Response;
  try {
    response = await fetch(options.url, {
      method: options.method,
      headers,
      body: options.body,
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs),
      proxy: "",
    } as RequestInit);
  } catch (err) {
    const isTimeout =
      (err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError")) ||
      (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
    const msg = err instanceof Error ? err.message : String(err);
    if (isTimeout) {
      return {
        ok: false,
        status: 0,
        data: null,
        rawText: "",
        headers: new Headers(),
        exitCode: EXIT_CODE.TIMEOUT,
        errorCode: "timeout",
        errorMessage: `Request timed out after ${Math.round(options.timeoutMs / 1000)}s: ${msg}`,
      };
    }
    return {
      ok: false,
      status: 0,
      data: null,
      rawText: "",
      headers: new Headers(),
      exitCode: EXIT_CODE.ERROR,
      errorCode: "gateway_unreachable",
      errorMessage: `Cannot reach Gemination provider gateway at ${options.url}: ${msg}`,
    };
  }

  let rawText = "";
  try {
    rawText = await readBoundedText(response, MAX_RESPONSE_BYTES);
  } catch (err) {
    return {
      ok: false,
      status: response.status,
      data: null,
      rawText: "",
      headers: response.headers,
      exitCode: EXIT_CODE.ERROR,
      errorCode: "invalid_response",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }

  let parsedData: unknown = null;
  if (rawText.trim()) {
    try {
      parsedData = JSON.parse(rawText);
    } catch {
      parsedData = null;
    }
  }

  if (!response.ok) {
    const classified = classifyHttpFailure(response.status, rawText, parsedData);
    return {
      ok: false,
      status: response.status,
      data: parsedData,
      rawText,
      headers: response.headers,
      ...classified,
    };
  }

  if (parsedData === null) {
    return {
      ok: false,
      status: response.status,
      data: null,
      rawText,
      headers: response.headers,
      exitCode: EXIT_CODE.ERROR,
      errorCode: "invalid_json",
      errorMessage: "Gateway returned a non-JSON response.",
    };
  }

  return {
    ok: true,
    status: response.status,
    data: parsedData,
    rawText,
    headers: response.headers,
    exitCode: EXIT_CODE.OK,
    errorCode: "",
    errorMessage: "",
  };
}

function extractChatReply(data: unknown): { readonly text: string; readonly model?: string; readonly usage?: unknown } {
  if (!isPlainRecord(data)) {
    return { text: JSON.stringify(data) };
  }
  const choices = Array.isArray(data.choices) ? data.choices : [];
  const first = isPlainRecord(choices[0]) ? choices[0] : undefined;
  const message = first && isPlainRecord(first.message) ? first.message : undefined;
  const content = message?.content;
  const text = typeof content === "string" ? content : JSON.stringify(data, null, 2);
  const model = typeof data.model === "string" ? data.model : undefined;
  return {
    text,
    ...(model ? { model } : {}),
    ...(data.usage !== undefined ? { usage: data.usage } : {}),
  };
}

async function sendChatRequest(options: {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: string }>;
  readonly sessionId?: string;
  readonly account?: string;
  readonly idempotencyKey?: string;
  readonly timeoutMs: number;
  readonly agent?: boolean;
}): Promise<{
  readonly result: HttpJsonResult;
  readonly endpointUsed: string;
  readonly idempotencyKey: string;
}> {
  const idempotencyKey = options.idempotencyKey?.trim() || `cli-${randomUUID()}`;
  const headers: Record<string, string> = { "Idempotency-Key": idempotencyKey };
  if (!options.agent && options.account?.trim()) {
    headers["X-Gemination-Account"] = options.account.trim();
  }
  const body = JSON.stringify({
    model: options.model || DEFAULT_MODEL,
    messages: options.messages,
  });

  const endpoints = !options.agent && options.sessionId?.trim()
    ? [
        `${options.baseUrl}/sessions/${encodeURIComponent(options.sessionId.trim())}/chat/completions`,
        `${options.baseUrl}/chat/completions`,
      ]
    : [`${options.baseUrl}/chat/completions`];

  let lastResult!: HttpJsonResult;
  let endpointUsed = endpoints[0]!;
  for (let i = 0; i < endpoints.length; i += 1) {
    endpointUsed = endpoints[i]!;
    lastResult = await requestGatewayJson({
      url: endpointUsed,
      method: "POST",
      apiKey: options.apiKey,
      headers,
      body,
      timeoutMs: options.timeoutMs,
    });
    if (lastResult.status === 404 && i < endpoints.length - 1) {
      continue;
    }
    break;
  }
  return { result: lastResult, endpointUsed, idempotencyKey };
}

function writeArtifactOutput(outputPath: string, content: string, cwd: string): string {
  const resolved = resolve(cwd, outputPath);
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, content, "utf8");
  return resolved;
}

function shellSingleQuote(value: string): string {
  return value.replaceAll("'", "'\"'\"'");
}

function printCommandHelp(command: TwoCliCommand, io: TwoCliIo): void {
  const out = io.stdout ?? defaultStdout;
  const text: Record<TwoCliCommand, string> = {
    ask: `Usage: gemination ask [prompt...] [options]

Send a one-shot prompt to the local Gemination provider gateway.

Options:
  -m, --model <id>            Target model ID (default: ${DEFAULT_MODEL}; ${DEFAULT_AGENT_MODEL}* selects the Agent track)
      --agent                 Use the Gemini Agent track (default port 8084, GEMINATION_AGENTS_API_KEY)
      --track <web|agent>     Explicitly choose the Gemini Web or Gemini Agent track
  -a, --account <alias>       Pin pool account via X-Gemination-Account (Gemini Web only)
  -s, --session <id>          Continue or create a gateway session (/v1/sessions/<id>/chat/completions)
  -f, --file <path>           Attach UTF-8 file content (repeatable)
      --system <text>         System prompt
      --key <id>              Explicit Idempotency-Key header
      --api-key <token>       Override GEMINATION_PROVIDER_API_KEY
      --key-file <path>       Read Bearer key from file (default: <configDir>/provider.key or agents.key)
      --base-url <url>        Gateway base URL (default: http://127.0.0.1:8083/v1)
      --port <n>              Gateway port (1-65535; mutually exclusive with --base-url)
      --config-dir <dir>      Gemination config directory
      --profile <name>        Gemination named profile
      --timeout <sec>         Request timeout in seconds (default: ${DEFAULT_TIMEOUT_SEC} web, ${DEFAULT_AGENT_TIMEOUT_SEC} agent)
  -o, --output <path>         Save response to file
      --json                  Emit structured JSON output
  -h, --help                  Show this help
`,
    repl: `Usage: gemination repl [options]

Start an interactive Gemination chat REPL against the local provider gateway.

Slash Commands:
  /help                       Show REPL commands
  /model [id]                 Show or switch model
  /account [alias|off]        Show, pin, or clear X-Gemination-Account
  /session [id|off]           Show, set, or clear session ID
  /new                        Start a fresh local session and conversation
  /status | /pool             Inspect gateway capabilities, models, and pool state
  /exit | /quit               Exit REPL

Options:
  -m, --model <id>            Initial model ID (default: ${DEFAULT_MODEL}; ${DEFAULT_AGENT_MODEL}* selects the Agent track)
      --agent                 Use the Gemini Agent track (default port 8084, GEMINATION_AGENTS_API_KEY)
      --track <web|agent>     Explicitly choose the Gemini Web or Gemini Agent track
  -a, --account <alias>       Initial X-Gemination-Account (Gemini Web only)
  -s, --session <id>          Initial gateway session ID
      --system <text>         Initial system prompt
      --api-key <token>       Override GEMINATION_PROVIDER_API_KEY
      --key-file <path>       Read Bearer key from file
      --base-url <url>        Gateway base URL (default: http://127.0.0.1:8083/v1)
      --port <n>              Gateway port
      --config-dir <dir>      Gemination config directory
      --profile <name>        Gemination named profile
      --timeout <sec>         Request timeout in seconds (default: ${DEFAULT_TIMEOUT_SEC} web, ${DEFAULT_AGENT_TIMEOUT_SEC} agent)
      --json                  Emit JSON per turn
  -h, --help                  Show this help
`,
    status: `Usage: gemination status [options]

Inspect local Gemination provider capabilities, available models, and account pool status.

Options:
      --agent                 Inspect the Gemini Agent track (default port 8084)
      --track <web|agent>     Explicitly choose the Gemini Web or Gemini Agent track
      --api-key <token>       Override GEMINATION_PROVIDER_API_KEY or GEMINATION_AGENTS_API_KEY
      --key-file <path>       Read Bearer key from file
      --base-url <url>        Gateway base URL (default: http://127.0.0.1:8083/v1)
      --port <n>              Gateway port
      --config-dir <dir>      Gemination config directory
      --profile <name>        Gemination named profile
      --timeout <sec>         Request timeout in seconds (default: ${STATUS_TIMEOUT_SEC})
      --json                  Emit structured JSON output
  -h, --help                  Show this help
`,
    "install-cli": `Usage: gemination install-cli [options]

Install or remove standalone executable shims ('gemi' and 'gemination') in a bin directory.

Options:
      --bin-dir <dir>         Target bin directory (default: ~/.local/bin)
      --uninstall             Remove installed shims
      --json                  Emit structured JSON output
  -h, --help                  Show this help
`,
  };
  out(text[command]);
}

async function runAsk(subArgs: readonly string[], io: TwoCliIo): Promise<TwoCliExitCode> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...subArgs],
      options: {
        model: { type: "string", short: "m" },
        account: { type: "string", short: "a" },
        session: { type: "string", short: "s" },
        file: { type: "string", short: "f", multiple: true },
        system: { type: "string" },
        key: { type: "string" },
        "idempotency-key": { type: "string" },
        "api-key": { type: "string" },
        "key-file": { type: "string" },
        "base-url": { type: "string" },
        port: { type: "string" },
        "config-dir": { type: "string" },
        profile: { type: "string" },
        timeout: { type: "string" },
        output: { type: "string", short: "o" },
        agent: { type: "boolean", default: false },
        track: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    throw new Cli2UsageError(err instanceof Error ? err.message : String(err));
  }

  if (parsed.values.help) {
    printCommandHelp("ask", io);
    return EXIT_CODE.OK;
  }

  const agent = resolveTrack(parsed.values);
  if (agent && (parsed.values.account !== undefined || parsed.values.session !== undefined)) {
    throw new Cli2UsageError("--account and --session are only supported on the Gemini Web track.");
  }
  const explicitModel = typeof parsed.values.model === "string" ? parsed.values.model.trim() : "";
  if (explicitModel && agent && !isAgentModel(explicitModel)) {
    throw new Cli2UsageError(`Model "${explicitModel}" belongs to the Gemini Web track; omit --agent or use ${DEFAULT_AGENT_MODEL}[:<id>].`);
  }
  if (explicitModel && !agent && parsed.values.track !== undefined && isAgentModel(explicitModel)) {
    throw new Cli2UsageError(`Model "${explicitModel}" belongs to the Gemini Agent track; remove --track web or use ${DEFAULT_MODEL}.`);
  }
  const { baseUrl, configDir } = resolveConnectionSettings(parsed.values, io, agent);
  const timeoutMs = parseTimeoutMs(parsed.values.timeout, agent ? DEFAULT_AGENT_TIMEOUT_SEC : DEFAULT_TIMEOUT_SEC);
  const prompt = await composePromptInput({
    positionals: parsed.positionals,
    files: normalizeFileFlags(parsed.values.file),
    io,
  });
  const apiKey = resolveProviderApiKey(parsed.values, configDir, io, true, agent);

  const model = explicitModel || (agent ? DEFAULT_AGENT_MODEL : DEFAULT_MODEL);
  const account = !agent && typeof parsed.values.account === "string" ? parsed.values.account : undefined;
  const sessionId = !agent && typeof parsed.values.session === "string" ? parsed.values.session : undefined;
  const idemKey =
    (typeof parsed.values.key === "string" ? parsed.values.key : undefined) ??
    (typeof parsed.values["idempotency-key"] === "string" ? parsed.values["idempotency-key"] : undefined);
  const systemText = typeof parsed.values.system === "string" ? parsed.values.system.trim() : "";

  const messages: Array<{ role: string; content: string }> = [];
  if (systemText) messages.push({ role: "system", content: systemText });
  messages.push({ role: "user", content: prompt });

  const { result, endpointUsed, idempotencyKey } = await sendChatRequest({
    baseUrl,
    apiKey,
    model,
    messages,
    sessionId,
    account,
    idempotencyKey: idemKey,
    timeoutMs,
    agent,
  });

  if (!result.ok) {
    const errData = isPlainRecord(result.data) && isPlainRecord(result.data.error) ? result.data.error : undefined;
    const interactionId =
      result.headers.get("x-gemination-interaction-id")?.trim() ||
      (typeof errData?.interaction_id === "string" ? errData.interaction_id : undefined);
    const idempotency = result.headers.get("x-gemination-idempotency")?.trim() || undefined;
    const dispatch = result.headers.get("x-gemination-dispatch")?.trim() || undefined;
    emitJsonErr(io, result.errorCode, result.errorMessage, {
      status: result.status,
      endpoint: endpointUsed,
      idempotencyKey,
      ...(interactionId ? { interactionId } : {}),
      ...(idempotency ? { idempotency } : {}),
      ...(dispatch ? { dispatch } : {}),
    });
    return result.exitCode;
  }

  const extracted = extractChatReply(result.data);
  const interactionId = result.headers.get("x-gemination-interaction-id")?.trim() || undefined;
  const idempotency = result.headers.get("x-gemination-idempotency")?.trim() || undefined;
  const payload = {
    ok: true,
    service: agent ? "gemination-agent" : "gemination",
    ...(agent ? { track: "agent" } : {}),
    model: extracted.model ?? model,
    endpoint: endpointUsed,
    idempotencyKey,
    ...(interactionId ? { interactionId } : {}),
    ...(idempotency ? { idempotency } : {}),
    ...(sessionId ? { session: sessionId } : {}),
    ...(account ? { account } : {}),
    output: extracted.text,
    ...(extracted.usage !== undefined ? { usage: extracted.usage } : {}),
  };

  const jsonMode = parsed.values.json === true;
  if (typeof parsed.values.output === "string" && parsed.values.output.trim()) {
    const fileContent = jsonMode ? `${JSON.stringify(payload, null, 2)}\n` : `${extracted.text}\n`;
    writeArtifactOutput(parsed.values.output.trim(), fileContent, io.cwd ?? process.cwd());
  }

  emitOutput(io, payload, jsonMode, extracted.text);
  return EXIT_CODE.OK;
}

async function fetchStatusPayload(options: {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly timeoutMs: number;
  readonly agent?: boolean;
}): Promise<{ readonly ok: true; readonly payload: Record<string, unknown> } | { readonly ok: false; readonly failed: HttpJsonResult }> {
  const [capsRes, modelsRes, poolRes] = await Promise.all([
    requestGatewayJson({
      url: `${options.baseUrl}/capabilities`,
      method: "GET",
      apiKey: options.apiKey,
      timeoutMs: options.timeoutMs,
    }),
    requestGatewayJson({
      url: `${options.baseUrl}/models`,
      method: "GET",
      apiKey: options.apiKey,
      timeoutMs: options.timeoutMs,
    }),
    options.agent
      ? Promise.resolve(undefined)
      : requestGatewayJson({
          url: `${options.baseUrl}/pool`,
          method: "GET",
          apiKey: options.apiKey,
          timeoutMs: options.timeoutMs,
        }),
  ]);

  if (!capsRes.ok && !modelsRes.ok) {
    const primary = capsRes.exitCode === EXIT_CODE.AUTH ? capsRes : modelsRes.exitCode === EXIT_CODE.AUTH ? modelsRes : capsRes;
    return { ok: false, failed: primary };
  }
  if (capsRes.exitCode === EXIT_CODE.AUTH || modelsRes.exitCode === EXIT_CODE.AUTH || poolRes?.exitCode === EXIT_CODE.AUTH) {
    const authFail = capsRes.exitCode === EXIT_CODE.AUTH ? capsRes : modelsRes.exitCode === EXIT_CODE.AUTH ? modelsRes : poolRes!;
    return { ok: false, failed: authFail };
  }

  const rawModels = isPlainRecord(modelsRes.data) && Array.isArray(modelsRes.data.data) ? modelsRes.data.data : [];
  const modelIds = rawModels
    .map((entry) => (isPlainRecord(entry) && typeof entry.id === "string" ? entry.id : ""))
    .filter(Boolean);

  const poolInfo = options.agent
    ? { mode: "agent", note: "Gemini Agent track has no local account pool endpoint." }
    : poolRes!.ok
      ? poolRes!.data
      : { mode: "single", status: poolRes!.status || undefined, note: poolRes!.errorMessage };

  return {
    ok: true,
    payload: {
      ok: true,
      service: options.agent ? "gemination-agent" : "gemination",
      ...(options.agent ? { track: "agent" } : {}),
      baseUrl: options.baseUrl,
      models: modelIds,
      capabilities: capsRes.ok ? capsRes.data : null,
      pool: poolInfo,
    },
  };
}

async function runStatus(subArgs: readonly string[], io: TwoCliIo): Promise<TwoCliExitCode> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...subArgs],
      options: {
        "api-key": { type: "string" },
        "key-file": { type: "string" },
        "base-url": { type: "string" },
        port: { type: "string" },
        "config-dir": { type: "string" },
        profile: { type: "string" },
        timeout: { type: "string" },
        agent: { type: "boolean", default: false },
        track: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (err) {
    throw new Cli2UsageError(err instanceof Error ? err.message : String(err));
  }

  if (parsed.values.help) {
    printCommandHelp("status", io);
    return EXIT_CODE.OK;
  }

  const agent = resolveTrack(parsed.values);
  const { baseUrl, configDir } = resolveConnectionSettings(parsed.values, io, agent);
  const timeoutMs = parseTimeoutMs(parsed.values.timeout, STATUS_TIMEOUT_SEC);
  const apiKey = resolveProviderApiKey(parsed.values, configDir, io, true, agent);

  const fetched = await fetchStatusPayload({ baseUrl, apiKey, timeoutMs, agent });
  if (!fetched.ok) {
    emitJsonErr(io, fetched.failed.errorCode, fetched.failed.errorMessage, { status: fetched.failed.status });
    return fetched.failed.exitCode;
  }

  const { payload } = fetched;
  if (parsed.values.json) {
    emitOutput(io, payload, true);
    return EXIT_CODE.OK;
  }

  const lines = [
    `Gemination Gateway: ${baseUrl}`,
    `Models: ${Array.isArray(payload.models) && payload.models.length > 0 ? (payload.models as string[]).join(", ") : "(none)"}`,
  ];
  if (isPlainRecord(payload.capabilities)) {
    lines.push(
      `Backend: ${String(payload.capabilities.backend ?? "unknown")} (contract v${String(payload.capabilities.contract_version ?? "?")})`,
    );
  }
  if (isPlainRecord(payload.pool) && payload.pool.mode !== "agent") {
    const accounts = Array.isArray(payload.pool.accounts) ? payload.pool.accounts : undefined;
    lines.push(
      accounts
        ? `Pool accounts: ${accounts.length}`
        : `Pool: ${String(payload.pool.mode ?? "active")}`,
    );
  }
  emitOutput(io, payload, false, lines.join("\n"));
  return EXIT_CODE.OK;
}

async function runRepl(subArgs: readonly string[], io: TwoCliIo): Promise<TwoCliExitCode> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...subArgs],
      options: {
        model: { type: "string", short: "m" },
        account: { type: "string", short: "a" },
        session: { type: "string", short: "s" },
        system: { type: "string" },
        "api-key": { type: "string" },
        "key-file": { type: "string" },
        "base-url": { type: "string" },
        port: { type: "string" },
        "config-dir": { type: "string" },
        profile: { type: "string" },
        timeout: { type: "string" },
        agent: { type: "boolean", default: false },
        track: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (err) {
    throw new Cli2UsageError(err instanceof Error ? err.message : String(err));
  }

  if (parsed.values.help) {
    printCommandHelp("repl", io);
    return EXIT_CODE.OK;
  }

  const agent = resolveTrack(parsed.values);
  if (agent && (parsed.values.account !== undefined || parsed.values.session !== undefined)) {
    throw new Cli2UsageError("--account and --session are only supported on the Gemini Web track.");
  }
  const explicitModel = typeof parsed.values.model === "string" ? parsed.values.model.trim() : "";
  if (explicitModel && agent && !isAgentModel(explicitModel)) {
    throw new Cli2UsageError(`Model "${explicitModel}" belongs to the Gemini Web track; omit --agent or use ${DEFAULT_AGENT_MODEL}[:<id>].`);
  }
  if (explicitModel && !agent && parsed.values.track !== undefined && isAgentModel(explicitModel)) {
    throw new Cli2UsageError(`Model "${explicitModel}" belongs to the Gemini Agent track; remove --track web or use ${DEFAULT_MODEL}.`);
  }
  const { baseUrl, configDir } = resolveConnectionSettings(parsed.values, io, agent);
  const timeoutMs = parseTimeoutMs(parsed.values.timeout, agent ? DEFAULT_AGENT_TIMEOUT_SEC : DEFAULT_TIMEOUT_SEC);
  const apiKey = resolveProviderApiKey(parsed.values, configDir, io, true, agent);

  let model = explicitModel || (agent ? DEFAULT_AGENT_MODEL : DEFAULT_MODEL);
  let account = !agent && typeof parsed.values.account === "string" ? parsed.values.account.trim() || undefined : undefined;
  let sessionId = !agent && typeof parsed.values.session === "string" ? parsed.values.session.trim() || undefined : undefined;
  const systemText = typeof parsed.values.system === "string" ? parsed.values.system.trim() : "";
  const jsonMode = parsed.values.json === true;
  const history: Array<{ role: string; content: string }> = systemText ? [{ role: "system", content: systemText }] : [];

  const out = io.stdout ?? defaultStdout;
  const readLine = io.readLine ?? createDefaultLineReader();
  if (!jsonMode) {
    out(`Gemination REPL (${baseUrl}, model: ${model}). Type /help or /exit.\n`);
  }

  while (true) {
    const rawLine = await readLine("gemi> ");
    if (rawLine === null) break;
    const line = rawLine.trim();
    if (!line) continue;

    if (line === "/exit" || line === "/quit") break;
    if (line === "/help") {
      out("Commands: /help, /model [id], /account [alias|off], /session [id|off], /new, /status, /pool, /exit\n");
      continue;
    }
    if (line === "/model" || /^\/model\s/.test(line)) {
      const nextModel = line.slice(6).trim();
      if (nextModel) {
        if (agent !== isAgentModel(nextModel)) {
          out("model switch rejected: restart REPL with --agent or --track web to change tracks.\n");
          continue;
        }
        model = nextModel;
      }
      out(`model=${model}\n`);
      continue;
    }
    if (line === "/account" || /^\/account\s/.test(line)) {
      if (agent) {
        out("account=(agent track has no account pool)\n");
        continue;
      }
      const arg = line.slice(8).trim();
      if (arg === "off" || arg === "none") account = undefined;
      else if (arg) account = arg;
      out(`account=${account ?? "(auto)"}\n`);
      continue;
    }
    if (line === "/session" || /^\/session\s/.test(line)) {
      if (agent) {
        out("session=(agent history is kept in this REPL)\n");
        continue;
      }
      const arg = line.slice(8).trim();
      if (arg === "off" || arg === "none") sessionId = undefined;
      else if (arg) sessionId = arg;
      out(`session=${sessionId ?? "(stateless)"}\n`);
      continue;
    }
    if (line === "/new") {
      history.length = 0;
      if (systemText) history.push({ role: "system", content: systemText });
      if (agent) {
        out("history=cleared\n");
      } else {
        sessionId = `cli-${randomUUID().slice(0, 8)}`;
        out(`session=${sessionId}\n`);
      }
      continue;
    }
    if (line === "/status" || line === "/pool") {
      const fetched = await fetchStatusPayload({ baseUrl, apiKey, timeoutMs: STATUS_TIMEOUT_SEC * 1000, agent });
      if (!fetched.ok) {
        emitJsonErr(io, fetched.failed.errorCode, fetched.failed.errorMessage, { status: fetched.failed.status });
      } else {
        emitOutput(io, fetched.payload, true);
      }
      continue;
    }

    const requestMessages = !agent && sessionId
      ? [
          ...(systemText && history.length === 1 ? [{ role: "system", content: systemText }] : []),
          { role: "user", content: line },
        ]
      : [...history, { role: "user", content: line }];

    const { result, endpointUsed, idempotencyKey } = await sendChatRequest({
      baseUrl,
      apiKey,
      model,
      messages: requestMessages,
      sessionId,
      account,
      timeoutMs,
      agent,
    });

    if (!result.ok) {
      emitJsonErr(io, result.errorCode, result.errorMessage, { status: result.status, endpoint: endpointUsed });
      continue;
    }

    const extracted = extractChatReply(result.data);
    const interactionId = result.headers.get("x-gemination-interaction-id")?.trim() || undefined;
    const idempotency = result.headers.get("x-gemination-idempotency")?.trim() || undefined;
    history.push({ role: "user", content: line }, { role: "assistant", content: extracted.text });
    const payload = {
      ok: true,
      service: agent ? "gemination-agent" : "gemination",
      ...(agent ? { track: "agent" } : {}),
      model: extracted.model ?? model,
      idempotencyKey,
      ...(interactionId ? { interactionId } : {}),
      ...(idempotency ? { idempotency } : {}),
      ...(sessionId ? { session: sessionId } : {}),
      ...(account ? { account } : {}),
      output: extracted.text,
    };
    emitOutput(io, payload, jsonMode, extracted.text);
  }

  return EXIT_CODE.OK;
}

function runInstallCli(subArgs: readonly string[], io: TwoCliIo): TwoCliExitCode {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...subArgs],
      options: {
        "bin-dir": { type: "string" },
        uninstall: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (err) {
    throw new Cli2UsageError(err instanceof Error ? err.message : String(err));
  }

  if (parsed.values.help) {
    printCommandHelp("install-cli", io);
    return EXIT_CODE.OK;
  }

  const home = io.homeDir ?? homedir();
  const binDirArg = typeof parsed.values["bin-dir"] === "string" ? parsed.values["bin-dir"].trim() : "";
  const expandedBinDir = binDirArg ? expandUserPath(binDirArg, home) : "";
  const binDir = expandedBinDir ? resolve(io.cwd ?? process.cwd(), expandedBinDir) : join(home, ".local", "bin");
  const shimNames = ["gemi", "gemination"] as const;
  const jsonMode = parsed.values.json === true;

  const assertOwnedOrAbsent = (target: string): boolean => {
    const st = lstatSync(target, { throwIfNoEntry: false });
    if (!st) return false;
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Cli2UsageError(`Refusing to modify non-regular or symlinked file: ${target}`);
    }
    let content: string;
    try {
      content = readFileSync(target, "utf8");
    } catch {
      throw new Cli2UsageError(`Refusing to modify unreadable file: ${target}`);
    }
    if (!content.includes(SHIM_MARKER)) {
      throw new Cli2UsageError(`Refusing to modify existing file not managed by gemination install-cli: ${target}`);
    }
    return true;
  };

  if (parsed.values.uninstall) {
    const owned = shimNames.map((name) => {
      const target = join(binDir, name);
      return { target, exists: assertOwnedOrAbsent(target) };
    });
    const removed: string[] = [];
    for (const { target, exists } of owned) {
      if (exists) {
        unlinkSync(target);
        removed.push(target);
      }
    }
    const payload = { ok: true, action: "uninstall", binDir, files: removed };
    emitOutput(
      io,
      payload,
      jsonMode,
      removed.length > 0 ? `Removed shims: ${removed.join(", ")}` : `No shims found in ${binDir}`,
    );
    return EXIT_CODE.OK;
  }

  mkdirSync(binDir, { recursive: true });
  for (const name of shimNames) {
    assertOwnedOrAbsent(join(binDir, name));
  }
  const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), "cli.ts");
  const bunBin = process.execPath;
  const script = `#!/bin/sh\n${SHIM_MARKER}\nexec '${shellSingleQuote(bunBin)}' run '${shellSingleQuote(cliEntry)}' "$@"\n`;

  const written: string[] = [];
  for (const name of shimNames) {
    const target = join(binDir, name);
    const tmpPath = join(binDir, `.${name}.tmp-${process.pid}-${randomUUID()}`);
    writeFileSync(tmpPath, script, { encoding: "utf8", mode: 0o755 });
    try {
      chmodSync(tmpPath, 0o755);
    } catch {
      // Ignore chmod failures on non-POSIX filesystems.
    }
    renameSync(tmpPath, target);
    written.push(target);
  }

  const payload = { ok: true, action: "install", binDir, files: written };
  emitOutput(io, payload, jsonMode, `Installed CLI shims: ${written.join(", ")}`);
  return EXIT_CODE.OK;
}

export async function run2CliCommand(
  command: string,
  subArgs: readonly string[],
  io: TwoCliIo = {},
): Promise<TwoCliExitCode> {
  try {
    switch (command) {
      case "ask":
        return await runAsk(subArgs, io);
      case "status":
        return await runStatus(subArgs, io);
      case "repl":
        return await runRepl(subArgs, io);
      case "install-cli":
        return runInstallCli(subArgs, io);
      default:
        throw new Cli2UsageError(`Unknown 2cli command: ${command}`);
    }
  } catch (err) {
    if (err instanceof Cli2UsageError) {
      emitJsonErr(io, "invalid_arguments", err.message);
      return EXIT_CODE.USAGE;
    }
    if (err instanceof Cli2AuthError) {
      emitJsonErr(io, "unauthorized", err.message);
      return EXIT_CODE.AUTH;
    }
    emitJsonErr(io, "internal_error", err instanceof Error ? err.message : String(err));
    return EXIT_CODE.ERROR;
  }
}
