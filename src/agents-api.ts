import { timingSafeEqual } from "node:crypto";
import { version } from "../package.json";
import { AgentRequestJournal, defaultAgentJournalPath } from "./agents-journal.ts";
import { withConfiguredAgentTools } from "./agents-tools.ts";
import {
  agentCapabilities, agentKeepaliveMs, agentModels, agentTrackErrorPayload, agentWaitMs,
  beginAgentChat, beginAgentResponse, cancelAgentResponse, finishAgentChat, finishAgentResponse,
  getAgentResponse, isAgentModelId, type AgentChatResult, type AgentResponseResult,
} from "./agents-track.ts";
import { isDirectLocalRequest } from "./dashboard.ts";
import { AgentError, agentFailure, callAgent } from "./gemini-agents.ts";

const prefix = "/v1/agents";
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

function methodNotAllowed(allowed: string[]): Response {
  const payload = agentTrackErrorPayload(new AgentError(405, "method_not_allowed"));
  return json(payload.body, payload.status, { Allow: allowed.join(", ") });
}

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

function completionFrames(result: AgentChatResult): string {
  const { body } = result;
  const chunk = (delta: Record<string, unknown>, finishReason: string | null) => ({
    id: body.id, object: "chat.completion.chunk", created: body.created, model: body.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  return [
    chunk({ role: "assistant" }, null),
    chunk({ content: body.choices[0].message.content }, null),
    chunk({}, "stop"),
  ].map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n";
}

function responseFrames(result: AgentResponseResult): string {
  const response = result.response;
  const message = response.output[0]!;
  const part = message.content[0]!;
  const frame = (kind: string, sequence: number, values: Record<string, unknown>) =>
    "event: " + kind + "\ndata: " + JSON.stringify({ type: kind, ...values, sequence_number: sequence }) + "\n\n";
  const initial = { ...response, status: "in_progress", completed_at: null, output: [], output_text: "" };
  return [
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
}

function immediateSseResponse(text: string, headers: Record<string, string>): Response {
  return new Response(text, {
    status: 200,
    headers: {
      ...headers,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    },
  });
}

function sseKeepaliveResponse<T>(options: {
  readonly headers: Record<string, string>;
  readonly requestSignal: AbortSignal;
  readonly keepaliveMs: number;
  readonly finish: (signal: AbortSignal) => Promise<T>;
  readonly renderSuccess: (result: T) => string;
  readonly renderError: (error: unknown) => string;
  readonly release: () => void;
}): Response {
  const encoder = new TextEncoder();
  const controllerAbort = new AbortController();
  const onRequestAbort = () => controllerAbort.abort();
  if (options.requestSignal.aborted) {
    controllerAbort.abort();
  } else {
    options.requestSignal.addEventListener("abort", onRequestAbort, { once: true });
  }
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const cleanup = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    options.requestSignal.removeEventListener("abort", onRequestAbort);
    options.release();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // Stream already closed or cancelled by client.
        }
      };
      timer = setInterval(() => {
        send(": waiting\n\n");
      }, options.keepaliveMs);
      void options.finish(controllerAbort.signal).then(
        (result) => {
          cleanup();
          send(options.renderSuccess(result));
          close();
        },
        (error) => {
          cleanup();
          if (!closed && !controllerAbort.signal.aborted) {
            send(options.renderError(error));
          }
          close();
        },
      );
    },
    cancel() {
      closed = true;
      controllerAbort.abort();
      cleanup();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      ...options.headers,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    },
  });
}

interface TrackContext {
  readonly journal: () => AgentRequestJournal;
  readonly activeKeys: Set<string>;
}

function setRequestTimeout(request: Request, server: Bun.Server<undefined>): void {
  let timeoutSec = 125;
  try {
    timeoutSec = Math.ceil(agentWaitMs(process.env) / 1000) + 15;
  } catch {
    // Let downstream validation surface configuration errors cleanly.
  }
  server.timeout(request, timeoutSec);
}

async function trackRoute(request: Request, context: TrackContext, server: Bun.Server<undefined>): Promise<Response> {
  const { pathname, searchParams } = new URL(request.url);
  const method = request.method;
  if (pathname === "/v1/capabilities") {
    if (method !== "GET") return methodNotAllowed(["GET"]);
    if (searchParams.size) throw new AgentError(400, "invalid_query");
    return json({ ...agentCapabilities(), version });
  }
  if (pathname === "/v1/models") {
    if (method !== "GET") return methodNotAllowed(["GET"]);
    if (searchParams.size) throw new AgentError(400, "invalid_query");
    return json(agentModels(Math.floor(Date.now() / 1000)));
  }
  const modelMatch = /^\/v1\/models\/(.+)$/.exec(pathname);
  if (modelMatch) {
    if (method !== "GET") return methodNotAllowed(["GET"]);
    if (searchParams.size) throw new AgentError(400, "invalid_query");
    let id: string;
    try { id = decodeURIComponent(modelMatch[1]!); }
    catch { throw new AgentError(400, "invalid_model"); }
    if (!isAgentModelId(id)) throw new AgentError(404, "model_not_found");
    return json({ id, object: "model", created: 0, owned_by: "gemination" });
  }
  if (pathname === "/v1/chat/completions") {
    if (method !== "POST") return methodNotAllowed(["POST"]);
    if (searchParams.size) throw new AgentError(400, "invalid_query");
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new AgentError(415, "expected_json");
    }
    setRequestTimeout(request, server);
    const raw = await request.text();
    const idempotencyKey = request.headers.get("idempotency-key") ?? undefined;
    const started = await beginAgentChat(raw, idempotencyKey, {
      journal: context.journal(), activeKeys: context.activeKeys, signal: request.signal,
    });
    if (started.kind === "replay") {
      const headers: Record<string, string> = {
        "X-Gemination-Interaction-Id": started.result.interactionId,
        "X-Gemination-Idempotency": "replayed",
      };
      if (started.result.stream) return immediateSseResponse(completionFrames(started.result), headers);
      return json(started.result.body, 200, headers);
    }
    if (started.request.stream) {
      let keepaliveMs: number;
      try {
        keepaliveMs = agentKeepaliveMs(process.env);
      } catch (err) {
        started.release();
        throw err;
      }
      const headers: Record<string, string> = { "X-Gemination-Interaction-Id": started.interactionId };
      if (started.idempotencyKey !== undefined) {
        headers["X-Gemination-Idempotency"] = started.resumed ? "replayed" : "recorded";
      }
      return sseKeepaliveResponse({
        headers,
        requestSignal: request.signal,
        keepaliveMs,
        release: started.release,
        finish: (signal) => finishAgentChat(started, {
          journal: context.journal(), activeKeys: context.activeKeys, signal,
        }),
        renderSuccess: completionFrames,
        renderError: (err) => "data: " + JSON.stringify(agentTrackErrorPayload(err).body) + "\n\n",
      });
    }
    const result = await finishAgentChat(started, {
      journal: context.journal(), activeKeys: context.activeKeys, signal: request.signal,
    });
    const headers: Record<string, string> = { "X-Gemination-Interaction-Id": result.interactionId };
    if (result.idempotency) headers["X-Gemination-Idempotency"] = result.idempotency;
    return json(result.body, 200, headers);
  }
  if (pathname === "/v1/responses") {
    if (searchParams.size) throw new AgentError(400, "responses_query_unsupported");
    if (method !== "POST") return methodNotAllowed(["POST"]);
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new AgentError(415, "expected_json");
    }
    setRequestTimeout(request, server);
    const raw = await request.text();
    const idempotencyKey = request.headers.get("idempotency-key") ?? undefined;
    const started = await beginAgentResponse(raw, idempotencyKey, {
      journal: context.journal(), activeKeys: context.activeKeys, signal: request.signal,
    });
    if (started.kind === "replay") {
      const headers: Record<string, string> = {
        "X-Gemination-Interaction-Id": started.result.interactionId,
        "X-Response-Id": started.result.response.id,
        "X-Gemination-Idempotency": "replayed",
      };
      if (started.result.stream) return immediateSseResponse(responseFrames(started.result), headers);
      return json(started.result.response, 200, headers);
    }
    if (started.parsed.stream) {
      let keepaliveMs: number;
      try {
        keepaliveMs = agentKeepaliveMs(process.env);
      } catch (err) {
        started.release();
        throw err;
      }
      const headers: Record<string, string> = {
        "X-Gemination-Interaction-Id": started.chat.interactionId,
        "X-Response-Id": "resp_" + started.chat.interactionId,
      };
      if (started.chat.idempotencyKey !== undefined) {
        headers["X-Gemination-Idempotency"] = started.chat.resumed ? "replayed" : "recorded";
      }
      return sseKeepaliveResponse({
        headers,
        requestSignal: request.signal,
        keepaliveMs,
        release: started.release,
        finish: (signal) => finishAgentResponse(started, {
          journal: context.journal(), activeKeys: context.activeKeys, signal,
        }),
        renderSuccess: responseFrames,
        renderError: (err) => {
          const payload = agentTrackErrorPayload(err).body.error;
          return "event: error\ndata: " + JSON.stringify({
            type: "error", code: payload.code, message: payload.message, param: null, sequence_number: 0,
          }) + "\n\n";
        },
      });
    }
    const result = await finishAgentResponse(started, {
      journal: context.journal(), activeKeys: context.activeKeys, signal: request.signal,
    });
    const headers: Record<string, string> = {
      "X-Gemination-Interaction-Id": result.interactionId,
      "X-Response-Id": result.response.id,
      Location: `/v1/responses/${result.response.id}`,
    };
    if (result.idempotency) headers["X-Gemination-Idempotency"] = result.idempotency;
    return json(result.response, 200, headers);
  }
  const responseMatch = /^\/v1\/responses\/([^/]+)(\/cancel)?$/.exec(pathname);
  if (responseMatch) {
    if (searchParams.size) throw new AgentError(400, "responses_query_unsupported");
    let responseId: string;
    try { responseId = decodeURIComponent(responseMatch[1]!); }
    catch { throw new AgentError(404, "response_not_found"); }
    const isCancel = Boolean(responseMatch[2]);
    const expectedMethod = isCancel ? "POST" : "GET";
    if (method !== expectedMethod) return methodNotAllowed([expectedMethod]);
    if (isCancel) {
      const raw = await request.text();
      if (raw.trim().length > 0) {
        if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
          throw new AgentError(415, "expected_json");
        }
        let parsed: unknown;
        try { parsed = JSON.parse(raw); }
        catch { throw new AgentError(400, "invalid_json"); }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || Object.keys(parsed).length > 0) {
          throw new AgentError(400, "invalid_response_request");
        }
      }
      const result = await cancelAgentResponse(responseId, {
        journal: context.journal(), signal: request.signal,
      });
      return json(result.response, 200, {
        "X-Gemination-Interaction-Id": result.interactionId,
        "X-Response-Id": result.response.id,
        Location: `/v1/responses/${result.response.id}`,
      });
    }
    const result = await getAgentResponse(responseId, {
      journal: context.journal(), signal: request.signal,
    });
    return json(result.response, 200, {
      "X-Gemination-Interaction-Id": result.interactionId,
      "X-Response-Id": result.response.id,
      Location: `/v1/responses/${result.response.id}`,
    });
  }
  throw new AgentError(404, "route_not_found");
}

export function serveAgentApi(port = 8084, options: { readonly apiKey?: string } = {}) {
  const key = options.apiKey?.trim() || process.env.GEMINATION_AGENTS_API_KEY?.trim();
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
    hostname: "127.0.0.1", port, maxRequestBodySize: 2 * 1024 * 1024, idleTimeout: 255,
    async fetch(request, server) {
      if (!isDirectLocalRequest(request, server.port!) || request.headers.has("origin")) {
        const payload = agentTrackErrorPayload(new AgentError(403, "direct_loopback_only"));
        return json(payload.body, payload.status);
      }
      const supplied = Buffer.from(request.headers.get("authorization") ?? "");
      if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
        const payload = agentTrackErrorPayload(new AgentError(401, "unauthorized"));
        return json(payload.body, payload.status, { "WWW-Authenticate": "Bearer" });
      }
      const pathname = new URL(request.url).pathname;
      const track = pathname === "/v1/capabilities" || pathname === "/v1/models" ||
        pathname.startsWith("/v1/models/") || pathname === "/v1/chat/completions" ||
        pathname === "/v1/responses" || pathname.startsWith("/v1/responses/");
      if (!track) {
        try { return json(await legacyRoute(request)); }
        catch (error) {
          const failure = agentFailure(error);
          return json({ error: failure.message }, failure.status);
        }
      }
      try { return await trackRoute(request, context, server); }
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
