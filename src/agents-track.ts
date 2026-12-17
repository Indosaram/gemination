import { createHash } from "node:crypto";
import * as z from "zod/v4";
import { AgentRequestJournal, type AgentJournalRecord } from "./agents-journal.ts";
import { configuredTools } from "./agents-tools.ts";
import { AgentError, agentFailure, callAgent, validAgentId, type AgentTool } from "./gemini-agents.ts";

export const AGENT_MODEL = "gemini-agents";
export const LEGACY_AGENT_MODELS = ["gemini-agent"] as const;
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

function agentModelNames(): readonly string[] {
  return [AGENT_MODEL, ...LEGACY_AGENT_MODELS];
}

export function isAgentModelId(model: string): boolean {
  return agentModelNames().some((name) =>
    model === name || (model.startsWith(name + ":") && validAgentId(model.slice(name.length + 1))));
}

function resolveAgent(model: string, env: AgentTrackEnv): string {
  for (const name of agentModelNames()) {
    if (model === name) {
      const configured = env.GEMINATION_AGENT_ID?.trim() || DEFAULT_AGENT;
      if (!validAgentId(configured)) throw new AgentError(503, "invalid_agent_configuration");
      return configured;
    }
    const prefix = name + ":";
    if (model.startsWith(prefix)) {
      const id = model.slice(prefix.length);
      if (!validAgentId(id)) throw new AgentError(400, "invalid_agent_model");
      return id;
    }
  }
  throw new AgentError(400, "unknown_model");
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

const RESPONSE_FIELDS = new Set([
  "model", "input", "instructions", "stream", "background", "metadata", "store",
  "previous_response_id", "conversation", "tools", "tool_choice", "parallel_tool_calls",
  "text", "include", "truncation", "max_output_tokens", "temperature", "top_p", "user",
]);

interface ResponseMessage {
  readonly role: "system" | "developer" | "user" | "assistant";
  readonly content: string;
}

interface ParsedAgentResponse {
  readonly model: string;
  readonly messages: ResponseMessage[];
  readonly instructions?: string;
  readonly stream: boolean;
  readonly metadata: Record<string, string>;
}

export interface AgentResponseResult {
  readonly response: {
    readonly id: string;
    readonly object: "response";
    readonly created_at: number;
    readonly status: "completed";
    readonly model: string;
    readonly output_text: string;
    readonly output: ReadonlyArray<{
      readonly id: string;
      readonly type: "message";
      readonly status: "completed";
      readonly role: "assistant";
      readonly content: ReadonlyArray<{
        readonly type: "output_text";
        readonly text: string;
        readonly annotations: ReadonlyArray<unknown>;
        readonly logprobs: ReadonlyArray<unknown>;
      }>;
    }>;
    readonly [key: string]: unknown;
  };
  readonly interactionId: string;
  readonly idempotency?: "recorded" | "replayed";
  readonly stream: boolean;
}

const responseTextPart = z.object({
  type: z.enum(["input_text", "output_text"]),
  text: z.string().max(1_048_576),
}).passthrough();

function responseMessage(raw: unknown): ResponseMessage {
  if (typeof raw === "string") return { role: "user", content: raw };
  const parsed = z.object({
    role: z.enum(["system", "developer", "user", "assistant"]),
    content: z.union([z.string().max(1_048_576), z.array(z.unknown()).min(1).max(128)]),
    type: z.literal("message").optional(),
  }).passthrough().safeParse(raw);
  if (!parsed.success) throw new AgentError(400, "responses_text_only");
  let content: string;
  if (typeof parsed.data.content === "string") {
    content = parsed.data.content;
  } else {
    const parts: string[] = [];
    for (const part of parsed.data.content) {
      const schema = responseTextPart.safeParse(part);
      if (!schema.success || (schema.data.type === "output_text" && parsed.data.role !== "assistant")) {
        throw new AgentError(400, "responses_text_only");
      }
      parts.push(schema.data.text);
    }
    content = parts.join("\n");
  }
  return { role: parsed.data.role, content };
}

function parseAgentResponseRequest(raw: unknown): ParsedAgentResponse {
  const record = z.record(z.string(), z.unknown()).safeParse(raw);
  if (!record.success) throw new AgentError(400, "invalid_response_request");
  const data = record.data;
  if (Object.keys(data).some((key) => !RESPONSE_FIELDS.has(key))) {
    throw new AgentError(400, "unsupported_responses_fields");
  }
  if (data.previous_response_id !== undefined || data.conversation !== undefined) {
    throw new AgentError(400, "responses_history_unsupported");
  }
  if (data.background === true) throw new AgentError(400, "responses_background_unsupported");
  if (data.tools !== undefined && !(Array.isArray(data.tools) && data.tools.length === 0)) {
    throw new AgentError(400, "tools_unsupported");
  }
  if (data.tool_choice !== undefined && data.tool_choice !== "none" && data.tool_choice !== "auto") {
    throw new AgentError(400, "tools_unsupported");
  }
  if (data.stream !== undefined && typeof data.stream !== "boolean") {
    throw new AgentError(400, "invalid_response_request");
  }
  if (data.instructions !== undefined && typeof data.instructions !== "string") {
    throw new AgentError(400, "invalid_response_request");
  }
  if (data.model === undefined || typeof data.model !== "string" || !data.model.trim()) {
    throw new AgentError(400, "invalid_response_request");
  }
  const metadataParsed = z.record(z.string().max(64), z.string().max(512)).safeParse(data.metadata ?? {});
  if (!metadataParsed.success) throw new AgentError(400, "invalid_response_metadata");
  const instructions = typeof data.instructions === "string" ? data.instructions : undefined;
  const messages: ResponseMessage[] = [];
  if (instructions !== undefined) messages.push({ role: "system", content: instructions });
  if (typeof data.input === "string") {
    messages.push({ role: "user", content: data.input });
  } else if (Array.isArray(data.input) && data.input.length >= 1 && data.input.length <= 128) {
    for (const item of data.input) messages.push(responseMessage(item));
  } else {
    throw new AgentError(400, "invalid_messages");
  }
  if (!messages.length || messages.length > 128) throw new AgentError(400, "invalid_messages");
  const last = messages[messages.length - 1]!;
  if (last.role !== "user") throw new AgentError(400, "last_user_message_required");
  if (!last.content.trim()) throw new AgentError(400, "invalid_message_content");
  return {
    model: data.model,
    messages,
    ...(instructions !== undefined ? { instructions } : {}),
    stream: data.stream === true,
    metadata: metadataParsed.data,
  };
}

export async function completeAgentResponse(
  rawBody: string,
  idempotencyKey: string | undefined,
  options: AgentChatOptions = {},
): Promise<AgentResponseResult> {
  let raw: unknown;
  try { raw = JSON.parse(rawBody); }
  catch { throw new AgentError(400, "invalid_json"); }
  const parsed = parseAgentResponseRequest(raw);
  const chatBody = JSON.stringify({
    model: parsed.model,
    messages: parsed.messages,
    stream: false,
  });
  const result = await completeAgentChat(chatBody, idempotencyKey, options);
  const created = result.body.created;
  const text = result.body.choices[0].message.content;
  const id = "resp_" + result.interactionId;
  return {
    response: {
      id,
      object: "response",
      created_at: created,
      status: "completed",
      model: parsed.model,
      background: false,
      error: null,
      incomplete_details: null,
      instructions: parsed.instructions ?? null,
      output: [{
        id: "msg_" + result.interactionId,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
      }],
      output_text: text,
      usage: null,
      store: true,
      metadata: parsed.metadata,
      previous_response_id: null,
      tools: [],
      tool_choice: "none",
      parallel_tool_calls: false,
      text: { format: { type: "text" } },
      truncation: "disabled",
      max_output_tokens: null,
      temperature: null,
      top_p: null,
    },
    interactionId: result.interactionId,
    ...(result.idempotency ? { idempotency: result.idempotency } : {}),
    stream: parsed.stream,
  };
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
      responses: { supported: true, path: "/v1/responses" },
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
    invalid_agent_configuration: "Check GEMINATION_AGENT_ID, GEMINATION_AGENT_TOOLS_FILE, GEMINATION_AGENTS_LOCAL_MCP and Bot Hub MCP settings.",
    invalid_chat_request: "Send model, messages and supported Chat Completions fields.",
    invalid_response_request: "Send model, input and supported Responses API fields.",
    unsupported_responses_fields: "Use only the supported text Responses fields.",
    responses_history_unsupported: "Send the full text transcript in input; previous_response_id and conversation are not supported.",
    responses_text_only: "Use text input_text/output_text content; tools and other item types are configured on the server.",
    responses_background_unsupported: "Set background to false and wait for the completed response.",
    invalid_response_metadata: "metadata must map strings to strings of bounded length.",
    invalid_messages: "Send a text input or a non-empty messages array.",
    invalid_message_content: "Message content must contain text.",
    last_user_message_required: "The final input message must have the user role.",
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
