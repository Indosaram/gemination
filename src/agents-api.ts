import { timingSafeEqual } from "node:crypto";
import { isDirectLocalRequest } from "./dashboard.ts";
import { AgentError, agentFailure, callAgent } from "./gemini-agents.ts";

const prefix = "/v1/agents";
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

async function payload(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new AgentError(415, "expected_json");
  }
  try { return await request.json(); }
  catch { throw new AgentError(400, "invalid_json"); }
}

async function route(request: Request) {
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
    return callAgent(pathname === prefix ? "create" : "run", await payload(request), request.signal);
  }
  const match = /^\/v1\/(agents|interactions)\/([^/]+)(\/cancel)?$/.exec(pathname);
  if (match) {
    const args = { id: match[2] };
    if (method === "GET" && !match[3]) return callAgent(match[1] === "agents" ? "get" : "status", args, request.signal);
    if (method === "POST" && match[1] === "interactions" && match[3]) return callAgent("cancel", args, request.signal);
  }
  throw new AgentError(404, "route_not_found");
}

export function serveAgentApi(port = 8084) {
  const key = process.env.GEMINATION_AGENTS_API_KEY?.trim();
  if (!key || key.length < 24 || /\s/.test(key) || key === process.env.GEMINI_API_KEY?.trim()) {
    throw new Error("Set a separate GEMINATION_AGENTS_API_KEY (at least 24 characters) for the loopback API.");
  }
  const expected = Buffer.from("Bearer " + key);
  return Bun.serve({
    hostname: "127.0.0.1", port, maxRequestBodySize: 512 * 1024, idleTimeout: 45,
    async fetch(request, server) {
      if (!isDirectLocalRequest(request, server.port!) || request.headers.has("origin")) {
        return json({ error: "direct_loopback_only" }, 403);
      }
      const supplied = Buffer.from(request.headers.get("authorization") ?? "");
      if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return json({ error: "unauthorized" }, 401);
      try { return json(await route(request)); }
      catch (error) {
        const failure = agentFailure(error);
        return json({ error: failure.message }, failure.status);
      }
    },
  });
}
