import { timingSafeEqual } from "node:crypto";
import { version } from "../package.json";
import { AgentRequestJournal, defaultAgentJournalPath } from "./agents-journal.ts";
import { withConfiguredAgentTools } from "./agents-tools.ts";
import {
  AGENT_MODEL, agentCapabilities, agentModels, agentTrackErrorPayload, completeAgentChat,
  completeAgentResponse, type AgentChatResult, type AgentResponseResult,
} from "./agents-track.ts";
import { isDirectLocalRequest } from "./dashboard.ts";
import { AgentError, agentFailure, callAgent, validAgentId } from "./gemini-agents.ts";

const prefix = "/v1/agents";
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

async function payload(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new AgentError(415, "expected_json");
  }
  try { return await request.json(); }
  catch { throw new AgentError(400, "invalid_json"); }
}

async function legacyRoute(request: Request) {
  const { pathname, searchParams } = new URL(request.url);
  const method = request.method;
  if (method === "GET" && (pathname === prefix || pathname === prefix + "/templates")) {
    const args: Record<string, string | number> = {};
    for (const [key, value] of searchParams) {
      if ((key !== "page_size" && key !== "page_token") || key in args) throw new AgentError(400, "invalid_query");
      args[key] = key === "page_size" ? Number(value) : value;
    }
    return callAgent(pathname === prefix ? "list" : "templates", args, request.signal);
  }
  if (searchParams.size) throw new AgentError(400, "invalid_query");
  if (method === "POST" && (pathname === prefix || pathname === "/v1/interactions")) {
    const body = await payload(request);
    return callAgent(pathname === prefix ? "create" : "run",
      pathname === prefix ? body : withConfiguredAgentTools(body), request.signal);
  }
  const match = /^\/v1\/(agents|interactions)\/([^/]+)(\/cancel)?$/.exec(pathname);
  if (match) {
    const args = { id: match[2] };
    if (method === "GET" && !match[3]) return callAgent(match[1] === "agents" ? "get" : "status", args, request.signal);
    if (method === "POST" && match[1] === "interactions" && match[3]) return callAgent("cancel", args, request.signal);
  }
  throw new AgentError(404, "route_not_found");
}

function streamCompletion(result: AgentChatResult, headers: Record<string, string>): Response {
  const { body } = result;
  const chunk = (delta: Record<string, unknown>, finishReason: string | null) => ({
    id: body.id, object: "chat.completion.chunk", created: body.created, model: body.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  const text = [
    chunk({ role: "assistant" }, null),
    chunk({ content: body.choices[0].message.content }, null),
    chunk({}, "stop"),
  ].map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n";
  return new Response(text, {
    status: 200,
    headers: { ...headers, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
  });
}

function streamResponse(result: AgentResponseResult, headers: Record<string, string>): Response {
  const response = result.response;
  const message = response.output[0]!;
  const part = message.content[0]!;
  const frame = (kind: string, sequence: number, values: Record<string, unknown>) =>
    "event: " + kind + "\ndata: " + JSON.stringify({ type: kind, ...values, sequence_number: sequence }) + "\n\n";
  const initial = { ...response, status: "in_progress", completed_at: null, output: [] };
  const text = [
    frame("response.created", 0, { response: initial }),
    frame("response.in_progress", 1, { response: initial }),
    frame("response.output_item.added", 2, {
      output_index: 0, item: { ...message, status: "in_progress", content: [] },
    }),
    frame("response.content_part.added", 3, {
      item_id: message.id, output_index: 0, content_index: 0, part: { ...part, text: "" },
    }),
    frame("response.output_text.delta", 4, {
      item_id: message.id, output_index: 0, content_index: 0, delta: part.text, logprobs: [],
    }),
    frame("response.output_text.done", 5, {
      item_id: message.id, output_index: 0, content_index: 0, text: part.text, logprobs: [],
    }),
    frame("response.content_part.done", 6, {
      item_id: message.id, output_index: 0, content_index: 0, part,
    }),
    frame("response.output_item.done", 7, { output_index: 0, item: message }),
    frame("response.completed", 8, { response }),
  ].join("");
  return new Response(text, {
    status: 200,
    headers: { ...headers, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
  });
}

interface TrackContext {
  readonly journal: () => AgentRequestJournal;
  readonly activeKeys: Set<string>;
}

async function trackRoute(request: Request, context: TrackContext): Promise<Response> {
  const { pathname, searchParams } = new URL(request.url);
  const method = request.method;
  if (method === "GET" && pathname === "/v1/capabilities") {
    if (searchParams.size) throw new AgentError(400, "invalid_query");
    return json({ ...agentCapabilities(), version });
  }
  if (method === "GET" && pathname === "/v1/models") {
    if (searchParams.size) throw new AgentError(400, "invalid_query");
    return json(agentModels(Math.floor(Date.now() / 1000)));
  }
  const modelMatch = /^\/v1\/models\/(.+)$/.exec(pathname);
  if (method === "GET" && modelMatch) {
    if (searchParams.size) throw new AgentError(400, "invalid_query");
    let id: string;
    try { id = decodeURIComponent(modelMatch[1]!); }
    catch { throw new AgentError(400, "invalid_model"); }
    const validModel = id === AGENT_MODEL ||
      (id.startsWith(AGENT_MODEL + ":") && validAgentId(id.slice(AGENT_MODEL.length + 1)));
    if (!validModel) throw new AgentError(404, "model_not_found");
    return json({ id, object: "model", created: 0, owned_by: "gemination" });
  }
  if (pathname === "/v1/chat/completions") {
    if (method !== "POST") throw new AgentError(405, "method_not_allowed");
    if (searchParams.size) throw new AgentError(400, "invalid_query");
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new AgentError(415, "expected_json");
    }
    const raw = await request.text();
    const result = await completeAgentChat(raw, request.headers.get("idempotency-key") ?? undefined, {
      journal: context.journal(), activeKeys: context.activeKeys, signal: request.signal,
    });
    const headers: Record<string, string> = { "X-Gemination-Interaction-Id": result.interactionId };
    if (result.idempotency) headers["X-Gemination-Idempotency"] = result.idempotency;
    if (result.stream) return streamCompletion(result, headers);
    return json(result.body, 200, headers);
  }
  if (pathname === "/v1/responses") {
    if (method !== "POST") throw new AgentError(405, "method_not_allowed");
    if (searchParams.size) throw new AgentError(400, "invalid_query");
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new AgentError(415, "expected_json");
    }
    const raw = await request.text();
    const result = await completeAgentResponse(raw, request.headers.get("idempotency-key") ?? undefined, {
      journal: context.journal(), activeKeys: context.activeKeys, signal: request.signal,
    });
    const headers: Record<string, string> = {
      "X-Gemination-Interaction-Id": result.interactionId,
      "X-Response-Id": result.response.id,
    };
    if (result.idempotency) headers["X-Gemination-Idempotency"] = result.idempotency;
    if (result.stream) return streamResponse(result, headers);
    return json(result.response, 200, headers);
  }
  throw new AgentError(404, "route_not_found");
}

export function serveAgentApi(port = 8084) {
  const key = process.env.GEMINATION_AGENTS_API_KEY?.trim();
  if (!key || key.length < 24 || /\s/.test(key) || key === process.env.GEMINI_API_KEY?.trim()) {
    throw new Error("Set a separate GEMINATION_AGENTS_API_KEY (at least 24 characters) for the loopback API.");
  }
  const expected = Buffer.from("Bearer " + key);
  let journal: AgentRequestJournal | undefined;
  const context: TrackContext = {
    journal: () => journal ??= new AgentRequestJournal(defaultAgentJournalPath(key, process.env)),
    activeKeys: new Set<string>(),
  };
  return Bun.serve({
    hostname: "127.0.0.1", port, maxRequestBodySize: 512 * 1024, idleTimeout: 255,
    async fetch(request, server) {
      if (!isDirectLocalRequest(request, server.port!) || request.headers.has("origin")) {
        return json({ error: "direct_loopback_only" }, 403);
      }
      const supplied = Buffer.from(request.headers.get("authorization") ?? "");
      if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return json({ error: "unauthorized" }, 401);
      const pathname = new URL(request.url).pathname;
      const track = pathname === "/v1/capabilities" || pathname === "/v1/models" ||
        pathname.startsWith("/v1/models/") || pathname === "/v1/chat/completions" || pathname === "/v1/responses";
      if (!track) {
        try { return json(await legacyRoute(request)); }
        catch (error) {
          const failure = agentFailure(error);
          return json({ error: failure.message }, failure.status);
        }
      }
      try { return await trackRoute(request, context); }
      catch (error) {
        const failure = agentTrackErrorPayload(error);
        const headers: Record<string, string> = {};
        const details = "error" in failure.body ? failure.body.error : undefined;
        if (typeof details === "object" && details !== null) {
          if (typeof details.idempotency === "string") headers["X-Gemination-Idempotency"] = details.idempotency;
          if (details.idempotency === "unknown" || details.dispatch_started === true && failure.status === 502) {
            headers["X-Gemination-Dispatch"] = "unknown";
          }
          if (typeof details.interaction_id === "string") headers["X-Gemination-Interaction-Id"] = details.interaction_id;
        }
        return json(failure.body, failure.status, headers);
      }
    },
  });
}
