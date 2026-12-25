import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";
import { version as PKG_VERSION } from "../package.json";
import { ensureDirSecure, resolveConfigDir } from "./config.ts";
import { writeJsonAtomic } from "./mcp-clients.ts";
import { resolveProviderBaseUrl } from "./provider-clients.ts";
import { ProviderError } from "./provider-release.ts";
import { maskSecrets, shieldToolResult } from "./secrets-shield.ts";

const VALID_TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;
const VALID_SESSION_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const MAX_WAIT_MS = 25_000;

export interface RelayTaskRecord {
  id: string;
  status: "queued" | "running" | "completed" | "failed" | "canceled";
  createdAt: string;
  updatedAt: string;
  model: string;
  sessionId?: string;
  account?: string;
  reasoningEffort?: string;
  baseUrl: string;
  prompt: string;
  system?: string;
  workerPid?: number;
  endpointUsed?: string;
  continuationHeader?: string | null;
  reply?: string;
  error?: string;
  usage?: unknown;
}

export interface ProviderMcpOptions {
  readonly baseUrlArg?: string;
  readonly port?: number;
  readonly configDir?: string;
  readonly projectRoot?: string;
  readonly bunPath?: string;
  readonly env?: Record<string, string | undefined>;
}

function loopbackFetchInit(init: RequestInit = {}): RequestInit {
  return { ...init, proxy: "" } as RequestInit;
}

export function relayTasksDir(configDir: string): string {
  const dir = join(resolve(configDir), "relay-tasks");
  ensureDirSecure(resolve(configDir));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function assertValidTaskId(taskId: string): string {
  const trimmed = taskId.trim();
  if (!VALID_TASK_ID.test(trimmed)) {
    throw new ProviderError("Invalid relay task ID.");
  }
  return trimmed;
}

export function relayTaskFilePath(configDir: string, taskId: string): string {
  return join(relayTasksDir(configDir), `${assertValidTaskId(taskId)}.json`);
}

function readTaskRecord(taskFile: string): RelayTaskRecord | null {
  if (!existsSync(taskFile)) return null;
  const raw = readFileSync(taskFile, "utf8");
  return JSON.parse(raw) as RelayTaskRecord;
}

function writeTaskRecord(taskFile: string, record: RelayTaskRecord): void {
  const safeRecord: RelayTaskRecord = {
    ...record,
    prompt: maskSecrets(record.prompt).text,
    ...(record.system !== undefined ? { system: maskSecrets(record.system).text } : {}),
    ...(record.reply !== undefined ? { reply: maskSecrets(record.reply).text } : {}),
    ...(record.error !== undefined ? { error: maskSecrets(record.error).text } : {}),
  };
  writeJsonAtomic(taskFile, safeRecord);
}

function buildWorkerChildEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of [
    "PATH",
    "HOME",
    "USERPROFILE",
    "TMPDIR",
    "TEMP",
    "TMP",
    "GEMINATION_PROVIDER_API_KEY",
    "GEMINATION_PROVIDER_BASE_URL",
    "NO_PROXY",
    "no_proxy",
  ]) {
    const val = env[key];
    if (val !== undefined) out[key] = val;
  }
  out.NO_PROXY = [out.NO_PROXY, "127.0.0.1", "localhost", "::1"].filter(Boolean).join(",");
  out.no_proxy = out.NO_PROXY;
  return out;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function executeRelayTask(
  taskFile: string,
  env: Record<string, string | undefined> = process.env,
): Promise<RelayTaskRecord> {
  const initial = readTaskRecord(taskFile);
  if (!initial) {
    throw new ProviderError(`Relay task file not found: ${taskFile}`);
  }
  if (initial.status === "canceled") {
    return initial;
  }

  const running: RelayTaskRecord = {
    ...initial,
    status: "running",
    workerPid: process.pid,
    updatedAt: new Date().toISOString(),
  };
  writeTaskRecord(taskFile, running);

  const apiKey = env.GEMINATION_PROVIDER_API_KEY?.trim();
  if (!apiKey) {
    const failed: RelayTaskRecord = {
      ...running,
      status: "failed",
      error: "GEMINATION_PROVIDER_API_KEY is not set.",
      updatedAt: new Date().toISOString(),
    };
    writeTaskRecord(taskFile, failed);
    return failed;
  }

  const messages: Array<{ role: string; content: string }> = [];
  if (running.system?.trim()) {
    messages.push({ role: "system", content: running.system.trim() });
  }
  messages.push({ role: "user", content: running.prompt });

  const body = JSON.stringify({
    model: running.model || "gemini-web",
    messages,
    ...(running.reasoningEffort ? { reasoning_effort: running.reasoningEffort } : {}),
  });

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
    "Idempotency-Key": `relay-${running.id}`,
  };
  if (running.account) {
    headers["X-Gemination-Account"] = running.account;
  }

  const endpoints = running.sessionId
    ? [
        `${running.baseUrl}/sessions/${encodeURIComponent(running.sessionId)}/chat/completions`,
        `${running.baseUrl}/chat/completions`,
      ]
    : [`${running.baseUrl}/chat/completions`];

  try {
    let response: Response | null = null;
    let endpointUsed = endpoints[0]!;
    for (let idx = 0; idx < endpoints.length; idx++) {
      endpointUsed = endpoints[idx]!;
      const res = await fetch(
        endpointUsed,
        loopbackFetchInit({
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(180_000),
        }),
      );
      if (res.status === 404 && idx < endpoints.length - 1) {
        continue;
      }
      response = res;
      break;
    }

    if (!response) {
      throw new Error("No response received from Gemination provider gateway.");
    }

    const latestBeforeFinish = readTaskRecord(taskFile);
    if (latestBeforeFinish?.status === "canceled") {
      return latestBeforeFinish;
    }

    const rawText = await response.text();
    let parsed: {
      choices?: Array<{ message?: { content?: unknown } }>;
      usage?: unknown;
      error?: { message?: unknown; code?: unknown };
    } = {};
    try {
      parsed = JSON.parse(rawText) as typeof parsed;
    } catch {
      // Fall back to masked raw text on non-JSON upstream errors.
    }

    if (!response.ok) {
      const errMsg =
        typeof parsed.error?.message === "string"
          ? parsed.error.message
          : rawText.slice(0, 600) || `HTTP ${response.status}`;
      const failed: RelayTaskRecord = {
        ...running,
        status: "failed",
        endpointUsed,
        continuationHeader: response.headers.get("X-Gemination-Continuation"),
        error: `Gateway returned HTTP ${response.status}: ${errMsg}`,
        updatedAt: new Date().toISOString(),
      };
      writeTaskRecord(taskFile, failed);
      return failed;
    }

    const replyContent = parsed.choices?.[0]?.message?.content;
    const replyText =
      typeof replyContent === "string"
        ? replyContent
        : JSON.stringify(parsed, null, 2);

    const completed: RelayTaskRecord = {
      ...running,
      status: "completed",
      endpointUsed,
      continuationHeader: response.headers.get("X-Gemination-Continuation"),
      reply: replyText,
      ...(parsed.usage !== undefined ? { usage: parsed.usage } : {}),
      updatedAt: new Date().toISOString(),
    };
    writeTaskRecord(taskFile, completed);
    return completed;
  } catch (err) {
    const latest = readTaskRecord(taskFile);
    if (latest?.status === "canceled") {
      return latest;
    }
    const failed: RelayTaskRecord = {
      ...running,
      status: "failed",
      error: err instanceof Error ? err.message : String(err),
      updatedAt: new Date().toISOString(),
    };
    writeTaskRecord(taskFile, failed);
    return failed;
  }
}

export async function runProviderRelayWorker(options: {
  readonly taskFile?: string;
  readonly env?: Record<string, string | undefined>;
}): Promise<void> {
  if (!options.taskFile?.trim()) {
    throw new ProviderError("Missing required --task-file path for _relay-worker.");
  }
  await executeRelayTask(resolve(options.taskFile.trim()), options.env ?? process.env);
}

function shieldedJsonResult(payload: Record<string, unknown>, isError = false): CallToolResult {
  const result: CallToolResult = {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
  return shieldToolResult(result).result;
}

export function createProviderMcpServer(options: ProviderMcpOptions): McpServer {
  const env = options.env ?? process.env;
  const configDir = resolveConfigDir({ configDir: options.configDir });
  const projectRoot = resolve(options.projectRoot ?? join(import.meta.dir, ".."));
  const cliEntry = join(projectRoot, "src", "cli.ts");
  const bunPath = options.bunPath?.trim() || Bun.which("bun") || process.execPath;
  const baseUrl = resolveProviderBaseUrl(options.baseUrlArg, options.port, env);
  const server = new McpServer({
    name: "gemination-relay",
    version: PKG_VERSION,
  });

  server.registerTool(
    "gemini_web_models",
    {
      description:
        "List available Gemini Web models and gateway capabilities from the local Gemination provider gateway.",
      inputSchema: z.object({}),
    },
    async () => {
      const apiKey = env.GEMINATION_PROVIDER_API_KEY?.trim();
      const headers: Record<string, string> = {};
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      try {
        const [modelsRes, capsRes] = await Promise.all([
          fetch(`${baseUrl}/models`, loopbackFetchInit({ headers, signal: AbortSignal.timeout(3000) })),
          fetch(`${baseUrl}/capabilities`, loopbackFetchInit({ headers, signal: AbortSignal.timeout(3000) })),
        ]);
        const modelsData = modelsRes.ok ? await modelsRes.json() : { errorStatus: modelsRes.status };
        const capsData = capsRes.ok ? await capsRes.json() : { errorStatus: capsRes.status };
        return shieldedJsonResult(
          {
            baseUrl,
            models: modelsData,
            capabilities: capsData,
          },
          !modelsRes.ok,
        );
      } catch (err) {
        return shieldedJsonResult(
          {
            baseUrl,
            error: `Gateway unreachable: ${err instanceof Error ? err.message : String(err)}`,
          },
          true,
        );
      }
    },
  );

  server.registerTool(
    "gemini_web_relay_chat",
    {
      description:
        "Offload a prompt to the local Gemination Browser Gateway (async background task by default to preserve main client quota).",
      inputSchema: z.object({
        prompt: z.string().min(1),
        system: z.string().optional(),
        model: z.string().optional(),
        session_id: z.string().regex(VALID_SESSION_ID).optional(),
        reasoning_effort: z.enum(["none", "low", "medium", "high"]).optional(),
        async: z.boolean().optional(),
        wait_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional(),
        account: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
      }),
    },
    async (args) => {
      const id = `rt_${Date.now().toString(36)}_${randomBytes(6).toString("hex")}`;
      const taskFile = relayTaskFilePath(configDir, id);
      const now = new Date().toISOString();
      const record: RelayTaskRecord = {
        id,
        status: "queued",
        createdAt: now,
        updatedAt: now,
        model: args.model?.trim() || "gemini-web",
        ...(args.session_id ? { sessionId: args.session_id } : {}),
        ...(args.account ? { account: args.account } : {}),
        ...(args.reasoning_effort ? { reasoningEffort: args.reasoning_effort } : {}),
        baseUrl,
        prompt: args.prompt,
        ...(args.system ? { system: args.system } : {}),
      };
      writeTaskRecord(taskFile, record);

      const useAsync = args.async !== false;
      if (!useAsync) {
        const done = await executeRelayTask(taskFile, env);
        return shieldedJsonResult(
          { ...done } as Record<string, unknown>,
          done.status === "failed",
        );
      }

      const worker = Bun.spawn(
        [
          bunPath,
          "run",
          cliEntry,
          "provider",
          "_relay-worker",
          "--config-dir",
          configDir,
          "--task-file",
          taskFile,
        ],
        {
          env: buildWorkerChildEnv(env),
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      worker.unref();

      const waitMs = Math.min(args.wait_ms ?? 0, MAX_WAIT_MS);
      if (waitMs > 0) {
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
          await Bun.sleep(100);
          const current = readTaskRecord(taskFile);
          if (current && !["queued", "running"].includes(current.status)) {
            return shieldedJsonResult(
              { ...current } as Record<string, unknown>,
              current.status === "failed",
            );
          }
        }
      }

      const current = readTaskRecord(taskFile) ?? { ...record, workerPid: worker.pid };
      return shieldedJsonResult({ ...current } as Record<string, unknown>, current.status === "failed");
    },
  );

  server.registerTool(
    "gemini_web_task_status",
    {
      description: "Check status or retrieve the shielded reply for a background Gemini Web relay task.",
      inputSchema: z.object({
        task_id: z.string().regex(VALID_TASK_ID),
        wait_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional(),
      }),
    },
    async (args) => {
      const taskFile = relayTaskFilePath(configDir, args.task_id);
      let current = readTaskRecord(taskFile);
      if (!current) {
        return shieldedJsonResult({ task_id: args.task_id, error: "Task not found." }, true);
      }
      const waitMs = Math.min(args.wait_ms ?? 0, MAX_WAIT_MS);
      const deadline = Date.now() + waitMs;
      while (["queued", "running"].includes(current.status) && Date.now() < deadline) {
        await Bun.sleep(100);
        const refreshed = readTaskRecord(taskFile);
        if (!refreshed) break;
        current = refreshed;
      }
      return shieldedJsonResult(
        { ...current } as Record<string, unknown>,
        current.status === "failed",
      );
    },
  );

  server.registerTool(
    "gemini_web_task_cancel",
    {
      description: "Cancel a running or queued Gemini Web background relay task.",
      inputSchema: z.object({
        task_id: z.string().regex(VALID_TASK_ID),
      }),
    },
    async (args) => {
      const taskFile = relayTaskFilePath(configDir, args.task_id);
      const current = readTaskRecord(taskFile);
      if (!current) {
        return shieldedJsonResult({ task_id: args.task_id, error: "Task not found." }, true);
      }
      let signalSent = false;
      if (typeof current.workerPid === "number" && isProcessAlive(current.workerPid)) {
        try {
          process.kill(current.workerPid, "SIGTERM");
          signalSent = true;
        } catch {
          // Process already exited.
        }
      }
      const next: RelayTaskRecord = {
        ...current,
        status: current.status === "completed" ? "completed" : "canceled",
        updatedAt: new Date().toISOString(),
      };
      writeTaskRecord(taskFile, next);
      return shieldedJsonResult({ ...next, signalSent } as Record<string, unknown>);
    },
  );

  return server;
}

export async function runProviderMcpStdio(options: ProviderMcpOptions): Promise<void> {
  const server = createProviderMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
