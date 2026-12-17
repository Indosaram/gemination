import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as z from "zod/v4";
import { AgentRequestJournal, type AgentJournalRecord } from "./agents-journal.ts";
import { expandTilde } from "./config.ts";
import { AgentError, agentFailure, agentToolsSchema, callAgent, validAgentId } from "./gemini-agents.ts";

export const AGENT_MODEL = "gemini-agent";
export const DEFAULT_AGENT = "antigravity-preview-09-2026";
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CHAT_INTRO = "You are the assistant in the conversation below. Read the earlier turns as context, " +
  "complete the last user request using the available tools when needed, and return only the final answer for the user.\n";
const ALLOWED_CHAT_FIELDS: Record<string, true> = {
  model: true, messages: true, stream: true, n: true, stream_options: true, tools: true,
  tool_choice: true, response_format: true, temperature: true, top_p: true, max_tokens: true,
  max_completion_tokens: true, stop: true, seed: true, frequency_penalty: true,
  presence_penalty: true, logit_bias: true, user: true, metadata: true, store: true,
  service_tier: true, reasoning_effort: true, parallel_tool_calls: true,
};
const ACTIVE_STATUSES: Record<string, true> = {
  in_progress: true, queued: true, pending: true, running: true,
};
const TERMINAL_STATUSES: Record<string, true> = {
  completed: true, failed: true, cancelled: true, canceled: true, requires_action: true,
};

export type AgentTrackEnv = Record<string, string | undefined>;

const contentPartSchema = z.strictObject({ type: z.literal("text"), text: z.string().max(1_048_576) });
const messageSchema = z.strictObject({
  role: z.enum(["system", "developer", "user", "assistant"]),
  content: z.union([z.string().max(1_048_576), z.array(contentPartSchema).min(1).max(128)]),
});
const knownChatSchema = z.object({
  model: z.string().min(1).max(512),
  messages: z.array(messageSchema).min(1).max(128),
  stream: z.boolean().optional(),
  n: z.number().int().optional(),
  stream_options: z.unknown().optional(),
});
const streamOptionsSchema = z.strictObject({ include_usage: z.boolean().optional() });
const mcpServerConfigSchema = z.strictObject({
  type: z.literal("mcp_server"),
  name: z.string().min(1),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  allowed_tools: z.array(z.string()).optional(),
});

type AgentTool = z.infer<typeof agentToolsSchema>[number];
type AgentPayload = Record<string, unknown>;

export interface ParsedAgentChat {
  readonly model: string;
  readonly agent: string;
  readonly input: string;
  readonly systemInstruction?: string;
  readonly stream: boolean;
  readonly tools: AgentTool[];
}

export interface ChatCompletion {
  readonly id: string;
  readonly object: "chat.completion";
  readonly created: number;
  readonly model: string;
  readonly choices: Array<{
    readonly index: 0;
    readonly message: { readonly role: "assistant"; readonly content: string };
    readonly finish_reason: "stop";
  }>;
}

export interface AgentChatResult {
  readonly body: ChatCompletion;
  readonly interactionId: string;
  readonly idempotency?: "recorded" | "replayed";
  readonly stream: boolean;
}

export interface AgentChatOptions {
  readonly journal?: AgentRequestJournal;
  readonly activeKeys?: Set<string>;
  readonly env?: AgentTrackEnv;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function positiveInteger(env: AgentTrackEnv, name: string, fallback: number, maximum: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new AgentError(503, "invalid_agent_configuration");
  }
  return value;
}

function textOf(content: string | ReadonlyArray<{ readonly text: string }>): string {
  return typeof content === "string" ? content : content.map((part) => part.text).join("\n");
}

function resolveAgent(model: string, env: AgentTrackEnv): string {
  if (model === AGENT_MODEL) {
    const configured = env.GEMINATION_AGENT_ID?.trim() || DEFAULT_AGENT;
    if (!validAgentId(configured)) throw new AgentError(503, "invalid_agent_configuration");
    return configured;
  }
  const prefix = AGENT_MODEL + ":";
  if (model.startsWith(prefix)) {
    const id = model.slice(prefix.length);
    if (!validAgentId(id)) throw new AgentError(400, "invalid_agent_model");
    return id;
  }
  throw new AgentError(400, "unknown_model");
}

function readJsonFile(path: string, code: string): unknown {
  try {
    return JSON.parse(readFileSync(resolve(expandTilde(path)), "utf8")) as unknown;
  } catch {
    throw new AgentError(503, code);
  }
}

function configuredTools(env: AgentTrackEnv): AgentTool[] {
  const raw: unknown[] = [];
  const toolsFile = env.GEMINATION_AGENT_TOOLS_FILE?.trim();
  if (toolsFile) {
    const parsed = readJsonFile(toolsFile, "invalid_agent_configuration");
    if (Array.isArray(parsed)) raw.push(...parsed);
    else {
      const wrapped = z.object({ tools: z.array(z.unknown()) }).safeParse(parsed);
      if (!wrapped.success) throw new AgentError(503, "invalid_agent_configuration");
      raw.push(...wrapped.data.tools);
    }
  }
  const bothubUrl = env.GEMINATION_BOTHUB_MCP_URL?.trim();
  if (bothubUrl) {
    const keyFile = env.GEMINATION_BOTHUB_PEER_KEY_FILE?.trim();
    if (!keyFile) throw new AgentError(503, "invalid_agent_configuration");
    let key: string;
    try { key = readFileSync(resolve(expandTilde(keyFile)), "utf8").trim(); }
    catch { throw new AgentError(503, "invalid_agent_configuration"); }
    if (!key || /\s/.test(key)) throw new AgentError(503, "invalid_agent_configuration");
    raw.push({
      type: "mcp_server", name: "bothub", url: bothubUrl,
      headers: { Authorization: "Bearer " + key },
    });
  }
  const parsed = agentToolsSchema.safeParse(raw);
  if (!parsed.success) throw new AgentError(503, "invalid_agent_configuration");
  const names = new Set<string>();
  for (const tool of parsed.data) {
    if (tool.type !== "mcp_server") continue;
    if (names.has(tool.name)) throw new AgentError(503, "invalid_agent_configuration");
    names.add(tool.name);
  }
  return parsed.data;
}

export function parseAgentChatRequest(raw: unknown, env: AgentTrackEnv = process.env): ParsedAgentChat {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new AgentError(400, "invalid_chat_request");
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_CHAT_FIELDS[key]) throw new AgentError(400, "unsupported_chat_fields");
  }
  const body = raw as Record<string, unknown>;
  if (body.tools !== undefined && !(Array.isArray(body.tools) && body.tools.length === 0)) {
    throw new AgentError(400, "tools_unsupported");
  }
  if (body.tool_choice !== undefined && body.tool_choice !== "none" && body.tool_choice !== "auto") {
    throw new AgentError(400, "tools_unsupported");
  }
  if (body.response_format !== undefined) {
    const format = z.strictObject({ type: z.literal("text") }).safeParse(body.response_format);
    if (!format.success) throw new AgentError(400, "response_format_unsupported");
  }
  const parsed = knownChatSchema.safeParse(body);
  if (!parsed.success) throw new AgentError(400, "invalid_chat_request");
  if (parsed.data.n !== undefined && parsed.data.n !== 1) throw new AgentError(400, "invalid_chat_request");
  const stream = parsed.data.stream ?? false;
  if (body.stream_options !== undefined) {
    if (!stream || !streamOptionsSchema.safeParse(body.stream_options).success) {
      throw new AgentError(400, "invalid_stream_options");
    }
  }
  const turns = parsed.data.messages.map((message) => ({ role: message.role, content: textOf(message.content) }));
  const system = turns.filter((turn) => turn.role === "system" || turn.role === "developer").map((turn) => turn.content);
  const conversation = turns.filter((turn) => turn.role !== "system" && turn.role !== "developer");
  if (!conversation.length || conversation[conversation.length - 1]!.role !== "user") {
    throw new AgentError(400, "last_user_message_required");
  }
  const configured = env.GEMINATION_AGENT_SYSTEM_INSTRUCTION?.trim();
  const systemInstruction = [...(configured ? [configured] : []), ...system.filter(Boolean)].join("\n\n") || undefined;
  const input = conversation.length === 1
    ? conversation[0]!.content
    : CHAT_INTRO + JSON.stringify(conversation);
  if (!input.trim()) throw new AgentError(400, "invalid_message_content");
  const limit = positiveInteger(env, "GEMINATION_MAX_PROMPT_BYTES", 65_536, 1_048_576);
  const totalBytes = Buffer.byteLength(input, "utf8") +
    (systemInstruction === undefined ? 0 : Buffer.byteLength(systemInstruction, "utf8"));
  if (totalBytes > limit) throw new AgentError(400, "context_length_exceeded");
  const agent = resolveAgent(parsed.data.model, env);
  const tools = configuredTools(env);
  return { model: parsed.data.model, agent, input, ...(systemInstruction ? { systemInstruction } : {}),
    stream, tools };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  if (signal?.aborted) {
    reject(new AgentError(499, "request_cancelled"));
    return promise;
  }
  let onAbort: (() => void) | undefined;
  const timer = setTimeout(() => {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    resolve();
  }, ms);
  onAbort = () => {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    reject(new AgentError(499, "request_cancelled"));
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  return promise;
}

function receiptId(value: unknown): string {
  const parsed = z.object({ id: z.string().min(1) }).safeParse(value);
  if (!parsed.success) throw new AgentError(502, "invalid_interaction_receipt", { dispatch_started: true });
  return parsed.data.id;
}

function responseFor(
  request: ParsedAgentChat,
  interactionId: string,
  output: string,
  created: number,
): ChatCompletion {
  return {
    id: "chatcmpl-" + interactionId,
    object: "chat.completion",
    created,
    model: request.model,
    choices: [{ index: 0, message: { role: "assistant", content: output }, finish_reason: "stop" }],
  };
}

function replayResult(record: AgentJournalRecord, request: ParsedAgentChat): AgentChatResult {
  return {
    body: record.response as ChatCompletion,
    interactionId: record.interactionId!,
    idempotency: "replayed",
    stream: request.stream,
  };
}

export async function completeAgentChat(
  rawBody: string,
  idempotencyKey: string | undefined,
  options: AgentChatOptions = {},
): Promise<AgentChatResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? delay;
  const journal = options.journal;
  const activeKeys = options.activeKeys;

  let raw: unknown;
  try { raw = JSON.parse(rawBody); }
  catch { throw new AgentError(400, "invalid_json"); }
  const request = parseAgentChatRequest(raw, env);
  const fingerprint = createHash("sha256").update(rawBody).digest("hex");
  let key: string | undefined;
  if (idempotencyKey !== undefined) {
    if (!IDEMPOTENCY_KEY.test(idempotencyKey)) throw new AgentError(400, "invalid_idempotency_key");
    key = idempotencyKey;
  }
  if (key !== undefined && journal) {
    const existing = journal.get(key);
    if (existing && existing.fingerprint !== fingerprint) throw new AgentError(409, "idempotency_key_conflict");
  }
  if (key !== undefined && activeKeys?.has(key)) throw new AgentError(409, "idempotency_in_progress");

  let interactionId: string | undefined;
  let initial: AgentPayload | undefined;
  let resumed = false;
  let reservedKey = false;
  if (key !== undefined && journal) {
    const reservation = journal.reserve(key, fingerprint, now());
    if (reservation.kind === "replay") return replayResult(reservation.record, request);
    if (reservation.kind === "pending") {
      throw new AgentError(409, "idempotency_outcome_unknown", { dispatch_started: true, idempotency: "unknown" });
    }
    if (reservation.kind === "resume") {
      interactionId = reservation.record.interactionId;
      resumed = true;
    } else {
      reservedKey = true;
    }
  }
  if (key !== undefined) activeKeys?.add(key);
  const receiptHeader = (): "recorded" | "replayed" => (resumed ? "replayed" : "recorded");
  try {
    let receipt: AgentPayload | undefined = initial;
    if (!resumed) {
      const runArgs: Record<string, unknown> = { agent: request.agent, input: request.input };
      if (request.systemInstruction) runArgs.system_instruction = request.systemInstruction;
      if (request.tools.length) runArgs.tools = request.tools;
      try {
        receipt = await callAgent("run", runArgs, options.signal) as AgentPayload;
      } catch (error) {
        const failure = agentFailure(error);
        if (failure.status === 502 || failure.message === "agent_delivery_unknown") {
          if (key !== undefined && journal) journal.markUnknown(key, now());
          throw new AgentError(502, "agent_delivery_unknown", { ...failure.details, dispatch_started: true, idempotency: "unknown" });
        }
        if (key !== undefined && journal && reservedKey) journal.forget(key);
        throw failure;
      }
      interactionId = receiptId(receipt);
      if (key !== undefined && journal) journal.setInteraction(key, interactionId, now());
    }
    if (!interactionId) throw new AgentError(500, "agent_interaction_missing");

    const waitMs = positiveInteger(env, "GEMINATION_AGENT_WAIT_MS", 110_000, 600_000);
    const pollMs = positiveInteger(env, "GEMINATION_AGENT_POLL_MS", 1_000, 60_000);
    const deadline = now() + waitMs;
    if (!receipt) {
      try { receipt = await callAgent("status", { id: interactionId }, options.signal) as AgentPayload; }
      catch (error) {
        const failure = agentFailure(error);
        throw new AgentError(failure.status === 400 ? 502 : failure.status, "agent_status_unavailable",
          { interaction_id: interactionId, dispatch_started: true, idempotency: receiptHeader(), cause: failure.message });
      }
    }
    for (;;) {
      const status = typeof receipt.status === "string" ? receipt.status.toLowerCase() : "";
      if (status === "completed") {
        const output = typeof receipt.output_text === "string" ? receipt.output_text : "";
        if (!output.trim()) {
          throw new AgentError(502, "agent_empty_output",
            { interaction_id: interactionId, status, dispatch_started: true, idempotency: receiptHeader() });
        }
        const body = responseFor(request, interactionId, output, Math.floor(now() / 1000));
        if (key !== undefined && journal) journal.complete(key, interactionId, body, now());
        return { body, interactionId, ...(key !== undefined ? { idempotency: receiptHeader() } : {}), stream: request.stream };
      }
      const details: Record<string, unknown> = {
        interaction_id: interactionId, status, dispatch_started: true, ...(key !== undefined ? { idempotency: receiptHeader() } : {}),
      };
      if (status === "failed") {
        if (receipt.error !== undefined) details.upstream_error = receipt.error;
        throw new AgentError(502, "agent_run_failed", details);
      }
      if (status === "cancelled" || status === "canceled") throw new AgentError(409, "agent_run_cancelled", details);
      if (status === "requires_action") {
        if (receipt.environment_id !== undefined) details.environment_id = receipt.environment_id;
        throw new AgentError(409, "agent_requires_action", details);
      }
      if (!ACTIVE_STATUSES[status] && !TERMINAL_STATUSES[status]) {
        throw new AgentError(502, "agent_unexpected_status", details);
      }
      const remaining = deadline - now();
      if (remaining <= 0) throw new AgentError(504, "agent_run_timeout", details);
      await sleep(Math.min(pollMs, remaining), options.signal);
      try {
        receipt = await callAgent("status", { id: interactionId }, options.signal) as AgentPayload;
      } catch (error) {
        const failure = agentFailure(error);
        throw new AgentError(failure.status === 400 ? 502 : failure.status, "agent_status_unavailable",
          { ...details, cause: failure.message });
      }
    }
  } finally {
    if (key !== undefined) activeKeys?.delete(key);
  }
}

export function agentCapabilities() {
  return {
    object: "gemination.capabilities",
    service: "gemination-agent",
    contract_version: 1,
    backend: "agent",
    track: "agent",
    protocols: {
      chat_completions: { supported: true, path: "/v1/chat/completions" },
    },
    idempotency: {
      supported: true,
      header: "Idempotency-Key",
      receipt_header: "X-Gemination-Idempotency",
      unknown_outcome: "not_resent",
      replay_completed: true,
    },
    models: { default: AGENT_MODEL, prefix: AGENT_MODEL + ":" },
  };
}

export function agentModels(created = 0) {
  return {
    object: "list",
    data: [{ id: AGENT_MODEL, object: "model", created, owned_by: "gemination" }],
  };
}

export interface AgentTrackErrorPayload {
  readonly status: number;
  readonly body: { readonly error: { readonly code: string; readonly type: string; readonly message: string; readonly [key: string]: unknown } };
}

export function agentTrackErrorPayload(error: unknown): AgentTrackErrorPayload {
  const failure = agentFailure(error);
  const code = failure.message;
  const messages: Record<string, string> = {
    agent_billing_disabled: "Set GEMINATION_AGENTS_ALLOW_PAID=1 to allow billable Gemini agent runs.",
    GEMINI_API_KEY_required: "Set GEMINI_API_KEY for the Gemini Developers API.",
    invalid_agent_configuration: "Check GEMINATION_AGENT_ID, GEMINATION_AGENT_TOOLS_FILE and Bot Hub MCP settings.",
    invalid_chat_request: "Send model, messages and supported Chat Completions fields.",
    tools_unsupported: "Configure agent tools on the server; per-request tools are not supported.",
    invalid_idempotency_key: "Idempotency-Key must be 1 to 128 characters from A-Z, a-z, 0-9 and ._:-.",
    idempotency_key_conflict: "This key belongs to a different request body. Use a new key.",
    idempotency_in_progress: "The same request is still running. Keep the same key.",
    idempotency_outcome_unknown: "The earlier dispatch was not confirmed. Check Google before starting a new request with a new key.",
  };
  return {
    status: failure.status,
    body: { error: { code, type: failure.status >= 500 ? "api_error" : "invalid_request_error",
      message: messages[code] ?? code, ...(failure.details ?? {}) } },
  };
}
