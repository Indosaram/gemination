import * as z from "zod/v4";
import { recordGeminiTurn } from "./memory-capture.ts";
import { maskSecrets } from "./secrets-shield.ts";

const id = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,511}$/);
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
  headers: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
  allowed_tools: z.array(z.string().min(1).max(256)).max(128).optional(),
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
const prompt = z.string().min(1).max(65536).refine(s => !!s.trim(), "Empty input");
const operations = {
  list: ["List saved Gemini agents. Pass next_page_token as page_token for another page.", page],
  templates: ["List Gemini agent templates available to this project.", page],
  get: ["Get a saved Gemini agent by ID.", target],
  create: ["Save a new remote agent definition in the configured Google project.", z.strictObject({
    id, base_agent: id, system_instruction: prompt,
  })],
  run: ["Start a billable Gemini agent in the background. Supply the previous interaction and environment IDs together to continue.", z.strictObject({
    agent: id, input: prompt, previous_interaction_id: id.optional(), environment_id: id.optional(),
    system_instruction: prompt.optional(), tools: agentToolsSchema.optional(),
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
  const { id: interaction, status, agent, environment_id, usage, error } = value;
  if (!id.safeParse(interaction).success || typeof status !== "string" || !status) {
    throw new AgentError(502, "invalid_interaction_receipt");
  }
  const steps = Array.isArray(value.steps) ? value.steps : [];
  const output = steps.filter(s => s?.type === "model_output" && Array.isArray(s.content))
    .flatMap(s => s.content).filter(p => p?.type === "text" && typeof p.text === "string");
  const direct = typeof value.output_text === "string" ? value.output_text : "";
  const errors = Array.isArray(value.errors) ? value.errors : [];
  const firstError = record(error) ? error : errors.find(record);
  return { id: interaction, status, agent, environment_id, usage,
    output_text: output.length ? output.map(p => p.text).join("\n") : direct,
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
  googleKey: string,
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
    user: maskSecrets(user.replaceAll(googleKey, "[redacted]")).text,
    assistant,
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
export async function callAgent(action: AgentAction, raw: unknown, signal?: AbortSignal): Promise<Payload> {
  const { path, body } = requestFor(action, raw);
  const key = process.env.GEMINI_API_KEY?.trim();
  if (action === "run" && process.env.GEMINATION_AGENTS_ALLOW_PAID !== "1") {
    throw new AgentError(403, "agent_billing_disabled");
  }
  if (!key) throw new AgentError(503, "GEMINI_API_KEY_required");
  if (active >= 4) throw new AgentError(429, "agent_busy");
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
      ? maskSecrets(v.replaceAll(key, "[redacted]")).text : v)) as Payload;
    try {
      await captureCompletedAgentTurn(action, record(body) ? body : undefined, rawResult, redacted, key);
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
