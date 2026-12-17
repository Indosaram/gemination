import * as z from "zod/v4";
import { recordGeminiTurn } from "./memory-capture.ts";
import { maskSecrets } from "./secrets-shield.ts";

const id = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,511}$/);
const allowedToolsEntry = z.strictObject({
  mode: z.enum(["auto", "any", "none", "validated"]).optional(),
  tools: z.array(z.string().min(1).max(256)).max(128).optional(),
});
const headerName = z.string().min(1).max(128).refine((key) => !/[\r\n\0\s:]/.test(key), "invalid_header_name");
const headerValue = z.string().max(4096).refine((value) => !/[\r\n\0]/.test(value), "invalid_header_value");
const mcpServerTool = z.strictObject({
  type: z.literal("mcp_server"),
  name: z.string().regex(/^[a-z0-9_-]{1,64}$/),
  url: z.string().max(2048).refine((value) => {
    try {
      const url = new URL(value);
      return !url.username && !url.password && !url.hash &&
        (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)));
    } catch { return false; }
  }, "invalid_mcp_server_url"),
  headers: z.record(headerName, headerValue).optional(),
  allowed_tools: z.array(allowedToolsEntry).max(16).optional(),
  defer_loading: z.boolean().optional(),
  credential: z.string().min(1).max(256).optional(),
});
const builtinTool = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("google_search") }),
  z.strictObject({ type: z.literal("url_context") }),
  z.strictObject({ type: z.literal("code_execution") }),
]);
export const agentToolsSchema = z.array(z.union([builtinTool, mcpServerTool])).max(64);
export type AgentTool = z.infer<typeof agentToolsSchema>[number];
export function validAgentId(value: unknown): value is string { return id.safeParse(value).success; }
const page = z.strictObject({
  page_size: z.number().int().min(1).max(100).optional(),
  page_token: z.string().min(1).max(4096).optional(),
});
const target = z.strictObject({ id });
const prompt = z.string().min(1).max(1_048_576).refine(s => !s.includes("\0") && !!s.trim(), "Invalid input");
const systemInstruction = z.string().min(1).max(1_048_576 + 4096).refine(s => !s.includes("\0") && !!s.trim(), "Invalid input");
const operations = {
  list: ["List saved Gemini agents. Pass next_page_token as page_token for another page.", page],
  templates: ["List Gemini agent templates available to this project.", page],
  get: ["Get a saved Gemini agent by ID.", target],
  create: ["Save a new remote agent definition in the configured Google project.", z.strictObject({
    id, base_agent: id, system_instruction: prompt,
  })],
  run: ["Start a billable Gemini agent in the background. Supply the previous interaction and environment IDs together to continue.", z.strictObject({
    agent: id, input: prompt, previous_interaction_id: id.optional(), environment_id: id.optional(),
    system_instruction: systemInstruction.optional(), tools: agentToolsSchema.optional(),
  })],
  status: ["Read a Gemini interaction's status, output, usage and environment ID.", target],
  cancel: ["Request cancellation of a running Gemini interaction by ID.", target],
} as const;
export const agentOperations = operations;
export type AgentAction = keyof typeof operations;
type Payload = Record<string, unknown>;

export class AgentError extends Error {
  constructor(readonly status: number, message: string, readonly details?: Record<string, unknown>) { super(message); }
}

export function agentFailure(error: unknown): AgentError {
  return error instanceof AgentError ? error : new AgentError(500, "agent_internal_error");
}

function requestFor(action: AgentAction, raw: unknown) {
  const args = operations[action][1].safeParse(raw);
  if (!args.success) throw new AgentError(400, "invalid_agent_arguments");
  const data = args.data;
  if ("input" in data) {
    if (!!data.previous_interaction_id !== !!data.environment_id) {
      throw new AgentError(400, "previous_interaction_id_and_environment_id_required_together");
    }
    const body: Payload = {
      agent: data.agent, background: true, input: [{ type: "text", text: data.input }],
      environment: data.environment_id ?? { type: "remote" },
    };
    if (data.previous_interaction_id) body.previous_interaction_id = data.previous_interaction_id;
    if (data.system_instruction) body.system_instruction = data.system_instruction;
    if (data.tools?.length) body.tools = data.tools;
    return { path: "interactions", body };
  }
  if ("base_agent" in data) return { path: "agents", body: { ...data, base_environment: { type: "remote" } } };
  if ("id" in data) {
    const value = encodeURIComponent(data.id);
    if (action === "get") return { path: "agents/" + value };
    const path = "interactions/" + value;
    return action === "cancel" ? { path: path + "/cancel", body: {} } : { path };
  }
  const query = new URLSearchParams();
  if (data.page_size) query.set("page_size", String(data.page_size));
  if (data.page_token) query.set("page_token", data.page_token);
  return { path: (action === "list" ? "agents" : "agents/templates") + (query.size ? "?" + query : "") };
}

function record(value: unknown): value is Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function projectAgent(value: unknown): Payload {
  if (!record(value) || !id.safeParse(value.id).success) throw new AgentError(502, "invalid_agent_record");
  const { id: agentId, base_agent, description, display_name, create_time, update_time } = value;
  return { id: agentId, base_agent, description, display_name, create_time, update_time };
}

const SECRET_HEADER_NAME = /^(?:authorization|proxy-authorization|cookie|x-api-key|api-key)$/i;
const SECRET_HEADER_SUFFIX = /-(?:token|key|secret)$/i;
const recentToolSecrets = new Set<string>();

export function extractHeaderSecrets(headers: Record<string, unknown> | undefined): string[] {
  if (!headers) return [];
  const out: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== "string") continue;
    if (!SECRET_HEADER_NAME.test(name) && !SECRET_HEADER_SUFFIX.test(name)) continue;
    const trimmed = value.trim();
    if (trimmed.length >= 8) out.push(trimmed);
    if (trimmed.toLowerCase().startsWith("bearer ")) {
      const token = trimmed.slice(7).trim();
      if (token.length >= 8) out.push(token);
    }
  }
  return out;
}

function rememberToolSecrets(requestBody: Payload | undefined): void {
  if (!requestBody || !Array.isArray(requestBody.tools)) return;
  for (const tool of requestBody.tools) {
    if (!record(tool) || tool.type !== "mcp_server" || !record(tool.headers)) continue;
    for (const secret of extractHeaderSecrets(tool.headers)) {
      if (recentToolSecrets.has(secret)) recentToolSecrets.delete(secret);
      recentToolSecrets.add(secret);
      if (recentToolSecrets.size > 64) {
        const oldest = recentToolSecrets.values().next().value;
        if (oldest !== undefined) recentToolSecrets.delete(oldest);
      }
    }
  }
}

function redactText(value: string, secrets: readonly string[]): string {
  let out = value;
  for (const secret of secrets) {
    if (secret) out = out.replaceAll(secret, "[redacted]");
  }
  return maskSecrets(out).text;
}

function stepTextParts(step: unknown): string[] {
  if (!record(step) || step.type !== "model_output" || !Array.isArray(step.content)) return [];
  return step.content
    .filter((part): part is Payload & { text: string } =>
      record(part) && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text);
}

function projectResult(action: AgentAction, value: unknown): Payload {
  if (!record(value)) throw new AgentError(502, "invalid_agent_response");
  if (action === "list" || action === "templates") {
    const key = action === "templates" ? "agent_templates" : "agents";
    const entries = value[key] ?? [];
    if (!Array.isArray(entries) || (value.next_page_token !== undefined && typeof value.next_page_token !== "string")) {
      throw new AgentError(502, "invalid_agent_listing");
    }
    return { [key]: entries.map(projectAgent), next_page_token: value.next_page_token };
  }
  if (action === "get" || action === "create") return projectAgent(value);
  const { id: interaction, status, agent, environment_id, usage, error, continuation_token } = value;
  if (!id.safeParse(interaction).success || typeof status !== "string" || !status) {
    throw new AgentError(502, "invalid_interaction_receipt");
  }
  const steps = Array.isArray(value.steps) ? value.steps : [];
  const trailingReversed: string[][] = [];
  let seenNonEmptyModelOutput = false;
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index];
    const isModelOutput = record(step) && step.type === "model_output";
    if (!isModelOutput) {
      if (seenNonEmptyModelOutput) break;
      continue;
    }
    const texts = stepTextParts(step);
    if (texts.some((t) => t.length > 0)) {
      seenNonEmptyModelOutput = true;
      trailingReversed.push(texts);
    }
  }
  const trailing = trailingReversed.reverse().flat();
  const output = trailing.length ? trailing : steps.flatMap(stepTextParts);
  const direct = typeof value.output_text === "string" ? value.output_text : "";
  const errors = Array.isArray(value.errors) ? value.errors : [];
  const firstError = record(error) ? error : errors.find(record);
  return { id: interaction, status, agent, environment_id, usage,
    output_text: output.length ? output.join("\n") : direct,
    ...(typeof continuation_token === "string" && continuation_token ? { continuation_token } : {}),
    ...(firstError ? { error: { code: firstError.code, message: firstError.message } } : {}),
  };
}

function interactionUserText(value: unknown): string {
  if (!record(value) || !Array.isArray(value.steps)) return "";
  for (let index = value.steps.length - 1; index >= 0; index--) {
    const step = value.steps[index];
    if (!record(step) || step.type !== "user_input" || !Array.isArray(step.content)) continue;
    const text = step.content
      .filter((part): part is Payload & { text: string } =>
        record(part) && part.type === "text" && typeof part.text === "string")
      .map(part => part.text)
      .join("\n");
    if (text.trim()) return text;
  }
  return "";
}

async function captureCompletedAgentTurn(
  action: AgentAction,
  requestBody: Payload | undefined,
  receipt: unknown,
  result: Payload,
  secrets: readonly string[],
): Promise<void> {
  if (action !== "run" && action !== "status") return;
  if (typeof result.status !== "string" || result.status.toLowerCase() !== "completed") return;
  const assistant = typeof result.output_text === "string" ? result.output_text : "";
  if (!assistant.trim()) return;
  let user = interactionUserText(receipt);
  if (!user && action === "run" && requestBody && Array.isArray(requestBody.input)) {
    user = requestBody.input
      .filter((part): part is Payload & { text: string } =>
        record(part) && part.type === "text" && typeof part.text === "string")
      .map(part => part.text)
      .join("\n");
  }
  if (!user.trim()) return;
  const session = typeof result.environment_id === "string" && result.environment_id ? result.environment_id : undefined;
  await recordGeminiTurn({
    id: "gemini-agent:" + String(result.id),
    user: redactText(user, secrets),
    assistant: redactText(assistant, secrets),
    ...(session ? { session } : {}),
  });
}

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new AgentError(502, "empty_agent_response");
  const decoder = new TextDecoder();
  let text = "", bytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > 4 * 1024 * 1024) {
      await reader.cancel();
      throw new AgentError(502, "agent_response_too_large");
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

let active = 0;
export async function callAgent(
  action: AgentAction,
  raw: unknown,
  signal?: AbortSignal,
  env: Record<string, string | undefined> = process.env,
  extraSecrets: readonly string[] = [],
): Promise<Payload> {
  const { path, body } = requestFor(action, raw);
  const key = env.GEMINI_API_KEY?.trim();
  if (action === "run" && env.GEMINATION_AGENTS_ALLOW_PAID !== "1") {
    throw new AgentError(403, "agent_billing_disabled");
  }
  if (!key) throw new AgentError(503, "GEMINI_API_KEY_required");
  if (active >= 4) throw new AgentError(429, "agent_busy");
  rememberToolSecrets(record(body) ? body : undefined);
  const secrets = [...new Set([key, ...recentToolSecrets, ...extraSecrets])]
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length);
  const timeout = AbortSignal.timeout(30000);
  active++;
  try {
    // No automatic retries. Losing a POST receipt does not imply that the task was rejected.
    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/" + path, {
      method: body ? "POST" : "GET", redirect: "error",
      headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new AgentError(response.status, body && response.status >= 500 ? "agent_delivery_unknown" : "google_agent_http_" + response.status);
    }
    const rawResult = await readJson(response);
    const result = projectResult(action, rawResult);
    if (record(raw) && "id" in raw && result.id !== raw.id) throw new AgentError(502, "agent_receipt_mismatch");
    // Keep model output, error messages and metadata away from the caller's credentials.
    const redacted = JSON.parse(JSON.stringify(result, (_, v) => typeof v === "string"
      ? redactText(v, secrets) : v)) as Payload;
    try {
      await captureCompletedAgentTurn(action, record(body) ? body : undefined, rawResult, redacted, secrets);
    } catch {
      console.error("omation-memory: capture failed");
    }
    return redacted;
  } catch (error) {
    if (error instanceof AgentError && (!body || error.status !== 502)) throw error;
    if (body) throw new AgentError(502, "agent_delivery_unknown");
    if (timeout.aborted) throw new AgentError(504, "agent_timeout");
    throw new AgentError(502, "agent_upstream_unavailable");
  } finally {
    active--;
  }
}
