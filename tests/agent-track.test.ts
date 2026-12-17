import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveAgentApi } from "../src/agents-api.ts";
import { runAgents } from "../src/agents-cli.ts";
import { defaultConfig } from "../src/config.ts";
import { OAuthServer } from "../src/oauth.ts";

const google = "https://generativelanguage.googleapis.com/v1beta";
const googleKey = crypto.randomUUID();
const localKey = crypto.randomUUID();
const envNames = [
  "GEMINI_API_KEY", "GEMINATION_AGENTS_API_KEY", "GEMINATION_AGENTS_ALLOW_PAID",
  "GEMINATION_AGENTS_STATE_DIR", "GEMINATION_AGENT_ID", "GEMINATION_AGENT_WAIT_MS",
  "GEMINATION_AGENT_POLL_MS", "GEMINATION_AGENT_TOOLS_FILE", "GEMINATION_BOTHUB_MCP_URL",
  "GEMINATION_BOTHUB_PEER_KEY_FILE", "GEMINATION_CONFIG_DIR", "GEMINATION_AGENTS_LOCAL_MCP",
  "GEMINATION_AGENTS_LOCAL_MCP_URL", "OMATION_MEMORY_WRITER",
];
const localFetch = globalThis.fetch;
const chat = { model: "gemini-agents", messages: [{ role: "user", content: "hello" }] };

describe("Gemini Agent track", () => {
  let previous: Record<string, string | undefined>;
  let upstream: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
  let server: ReturnType<typeof serveAgentApi>;
  let directory: string;

  beforeEach(() => {
    previous = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
    directory = mkdtempSync(join(tmpdir(), "gemination-agent-track-"));
    process.env.GEMINI_API_KEY = googleKey;
    process.env.GEMINATION_AGENTS_API_KEY = localKey;
    process.env.GEMINATION_AGENTS_ALLOW_PAID = "1";
    process.env.GEMINATION_AGENTS_STATE_DIR = directory;
    process.env.GEMINATION_AGENT_POLL_MS = "1";
    process.env.GEMINATION_AGENT_WAIT_MS = "5000";
    process.env.OMATION_MEMORY_WRITER = "off";
    upstream = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected upstream request"));
    server = serveAgentApi(0);
  });

  afterEach(() => {
    server?.stop(true);
    upstream.mockRestore();
    rmSync(directory, { recursive: true, force: true });
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  function request(path: string, body?: unknown, headers: Record<string, string> = {}) {
    const serialized = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    return localFetch(server.url.origin + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: "Bearer " + localKey, "content-type": "application/json", ...headers },
      body: serialized,
    });
  }

  function completed(id = "i_01", text = "완료") {
    return Response.json({ id, status: "completed", environment_id: "env_1", steps: [
      { type: "model_output", content: [{ type: "text", text }] },
    ] });
  }

  test("publishes agent capabilities and model ids", async () => {
    const capabilities = await (await request("/v1/capabilities")).json();
    expect(capabilities).toMatchObject({
      object: "gemination.capabilities", backend: "agent", contract_version: 1,
      protocols: { chat_completions: { supported: true, path: "/v1/chat/completions" } },
      idempotency: { supported: true, header: "Idempotency-Key", replay_completed: true },
    });
    expect((await (await request("/v1/models")).json()).data[0].id).toBe("gemini-agents");
    expect((await request("/v1/models/gemini-agents")).status).toBe(200);
    expect((await request("/v1/models/gemini-agents:agent-1")).status).toBe(200);
    expect((await request("/v1/models/gemini-agents:")).status).toBe(404);
    expect((await request("/v1/models/gemini-agent")).status).toBe(200);
    expect((await request("/v1/models/gemini-agent:agent-1")).status).toBe(200);
    expect((await request("/v1/models/other")).status).toBe(404);
    expect((await request("/v1/models/%E0%A4%A")).status).toBe(400);
  });

  test("accepts the legacy gemini-agent model id", async () => {
    upstream.mockResolvedValueOnce(Response.json({ id: "i_legacy", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_legacy", "legacy ok"));
    const response = await request("/v1/chat/completions", {
      model: "gemini-agent:legacy-agent",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(response.status).toBe(200);
    expect((await response.json()).model).toBe("gemini-agent:legacy-agent");
    expect(JSON.parse(String(upstream.mock.calls[0]![1]?.body)).agent).toBe("legacy-agent");
  });

  test("runs, polls, returns a chat completion and replays by idempotency key", async () => {
    process.env.GEMINATION_AGENT_ID = "my-agent";
    const toolsFile = join(directory, "tools.json");
    writeFileSync(toolsFile, JSON.stringify({ tools: [{ type: "google_search" }] }));
    process.env.GEMINATION_AGENT_TOOLS_FILE = toolsFile;
    upstream.mockResolvedValueOnce(Response.json({ id: "i_01", status: "in_progress" }))
      .mockResolvedValueOnce(completed());

    const first = await request("/v1/chat/completions", {
      ...chat, temperature: 0.2, user: "ignored",
      messages: [{ role: "system", content: "지침" }, { role: "user", content: "질문" }],
    }, { "Idempotency-Key": "chat-1" });
    expect(first.status).toBe(200);
    expect(first.headers.get("X-Gemination-Idempotency")).toBe("recorded");
    expect(first.headers.get("X-Gemination-Interaction-Id")).toBe("i_01");
    expect(await first.json()).toMatchObject({
      object: "chat.completion", model: "gemini-agents",
      choices: [{ message: { role: "assistant", content: "완료" }, finish_reason: "stop" }],
    });
    expect(upstream).toHaveBeenCalledTimes(2);
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe(google + "/interactions");
    expect(JSON.parse(String(init?.body))).toEqual({
      agent: "my-agent", background: true, input: [{ type: "text", text: "질문" }],
      environment: { type: "remote" }, system_instruction: "지침", tools: [{ type: "google_search" }],
    });
    expect(upstream.mock.calls[1]![0]).toBe(google + "/interactions/i_01");

    const replay = await request("/v1/chat/completions", {
      ...chat, temperature: 0.2, user: "ignored",
      messages: [{ role: "system", content: "지침" }, { role: "user", content: "질문" }],
    }, { "Idempotency-Key": "chat-1" });
    expect(replay.status).toBe(200);
    expect(replay.headers.get("X-Gemination-Idempotency")).toBe("replayed");
    expect(upstream).toHaveBeenCalledTimes(2);

    const conflict = await request("/v1/chat/completions", {
      ...chat, messages: [{ role: "user", content: "different" }],
    }, { "Idempotency-Key": "chat-1" });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error.code).toBe("idempotency_key_conflict");
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  test("adds configured Bot Hub peer MCP tools without exposing the peer key", async () => {
    const keyFile = join(directory, "peer.key");
    const peerKey = "peer-secret-" + crypto.randomUUID();
    writeFileSync(keyFile, peerKey + "\n");
    process.env.GEMINATION_BOTHUB_MCP_URL = "https://peer.example.com/mcp";
    process.env.GEMINATION_BOTHUB_PEER_KEY_FILE = keyFile;
    upstream.mockResolvedValueOnce(Response.json({ id: "i_01", status: "in_progress" }))
      .mockResolvedValueOnce(completed());

    const response = await request("/v1/chat/completions", { ...chat, model: "gemini-agents:custom-agent" },
      { "Idempotency-Key": "chat-tools" });
    expect(response.status).toBe(200);
    expect((await response.json()).model).toBe("gemini-agents:custom-agent");
    const body = JSON.parse(String(upstream.mock.calls[0]![1]?.body));
    expect(body.agent).toBe("custom-agent");
    expect(body.tools).toEqual([{
      type: "mcp_server", name: "bothub", url: "https://peer.example.com/mcp",
      headers: { Authorization: "Bearer " + peerKey },
    }]);
  });

  test("adds the local Gemination MCP server with a short-lived OAuth bearer token", async () => {
    const configDir = join(directory, "config");
    mkdirSync(configDir, { recursive: true });
    const config = defaultConfig();
    config.roots = [directory];
    new OAuthServer(configDir, config);
    process.env.GEMINATION_CONFIG_DIR = configDir;
    process.env.GEMINATION_AGENTS_LOCAL_MCP = "1";
    process.env.GEMINATION_AGENTS_LOCAL_MCP_URL = "https://mcp.example.test/mcp";
    upstream.mockResolvedValueOnce(Response.json({ id: "i_10", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_10", "local ready"));

    const response = await request("/v1/chat/completions", chat, { "Idempotency-Key": "local-tool" });
    expect(response.status).toBe(200);
    const body = JSON.parse(String(upstream.mock.calls[0]![1]?.body));
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0]).toMatchObject({
      type: "mcp_server", name: "gemination_local", url: "https://mcp.example.test/mcp",
    });
    const bearer = String(body.tools[0].headers.Authorization);
    expect(bearer).toMatch(/^Bearer gma_[A-Za-z0-9_-]{43}$/);
    const token = bearer.slice("Bearer ".length);
    const verifier = new OAuthServer(configDir, config);
    expect(verifier.verifyBearerToken(bearer, "https://mcp.example.test").ok).toBe(true);
    expect(readFileSync(join(configDir, "state.json"), "utf8")).not.toContain(token);
  });

  test("skips local MCP when disabled and rejects an incomplete local MCP configuration", async () => {
    const configDir = join(directory, "config-off");
    mkdirSync(configDir, { recursive: true });
    const config = defaultConfig();
    config.roots = [directory];
    new OAuthServer(configDir, config);
    process.env.GEMINATION_CONFIG_DIR = configDir;
    process.env.GEMINATION_AGENTS_LOCAL_MCP = "0";
    process.env.GEMINATION_AGENTS_LOCAL_MCP_URL = "https://mcp.example.test/mcp";
    upstream.mockResolvedValueOnce(Response.json({ id: "i_11", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_11", "no local tool"));
    const disabled = await request("/v1/chat/completions", chat, { "Idempotency-Key": "local-off" });
    expect(disabled.status).toBe(200);
    expect(JSON.parse(String(upstream.mock.calls[0]![1]?.body)).tools).toBeUndefined();

    process.env.GEMINATION_AGENTS_LOCAL_MCP = "1";
    delete process.env.GEMINATION_AGENTS_LOCAL_MCP_URL;
    const invalid = await request("/v1/chat/completions", chat, { "Idempotency-Key": "local-invalid" });
    expect(invalid.status).toBe(503);
    expect((await invalid.json()).error.code).toBe("invalid_agent_configuration");
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  test("agents run CLI attaches configured local MCP tools", async () => {
    const configDir = join(directory, "config-cli");
    mkdirSync(configDir, { recursive: true });
    const config = defaultConfig();
    config.roots = [directory];
    new OAuthServer(configDir, config);
    process.env.GEMINATION_CONFIG_DIR = configDir;
    process.env.GEMINATION_AGENTS_LOCAL_MCP = "1";
    process.env.GEMINATION_AGENTS_LOCAL_MCP_URL = "https://mcp.example.test/mcp";
    process.env.GEMINATION_AGENTS_ALLOW_PAID = "1";
    upstream.mockResolvedValueOnce(Response.json({ id: "i_12", status: "in_progress" }));
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await runAgents(["run", "assistant", "hello"]);
    } finally {
      log.mockRestore();
    }
    const body = JSON.parse(String(upstream.mock.calls[0]![1]?.body));
    expect(body.tools).toMatchObject([{
      type: "mcp_server", name: "gemination_local", url: "https://mcp.example.test/mcp",
    }]);
  });

  test("supports the OpenAI Responses API with text input, instructions, buffered events and validation", async () => {
    upstream.mockResolvedValueOnce(Response.json({ id: "i_resp", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_resp", "Responses 완료"));
    const first = await request("/v1/responses", {
      model: "gemini-agents", instructions: "짧게", input: "안녕",
    }, { "Idempotency-Key": "resp-1" });
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(body).toMatchObject({
      id: "resp_i_resp", object: "response", status: "completed", model: "gemini-agents",
      output_text: "Responses 완료",
      output: [{
        id: "msg_i_resp", type: "message", status: "completed", role: "assistant",
        content: [{ type: "output_text", text: "Responses 완료", annotations: [] }],
      }],
    });
    const sent = JSON.parse(String(upstream.mock.calls[0]![1]?.body));
    expect(sent.input).toEqual([{ type: "text", text: "안녕" }]);
    expect(sent.system_instruction).toBe("짧게");

    upstream.mockResolvedValueOnce(Response.json({ id: "i_resp2", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_resp2", "스트림 응답"));
    const streamed = await request("/v1/responses", {
      model: "gemini-agents", input: [{ role: "user", content: [{ type: "input_text", text: "stream" }] }], stream: true,
    });
    expect(streamed.status).toBe(200);
    expect(streamed.headers.get("content-type")).toContain("text/event-stream");
    const events = await streamed.text();
    expect(events).toContain("event: response.output_text.delta");
    expect(events).toContain("스트림 응답");
    expect(events).toContain("event: response.completed");

    const callsBefore = upstream.mock.calls.length;
    const previous = await request("/v1/responses", {
      model: "gemini-agents", input: "hi", previous_response_id: "resp_old",
    });
    expect(previous.status).toBe(400);
    expect((await previous.json()).error.code).toBe("responses_history_unsupported");
    const extra = await request("/v1/responses", { model: "gemini-agents", input: "hi", unknown: true });
    expect(extra.status).toBe(400);
    expect((await extra.json()).error.code).toBe("unsupported_responses_fields");
    expect(upstream.mock.calls.length).toBe(callsBefore);
  });

  test("streams buffered chat completion chunks after the interaction completes", async () => {
    upstream.mockResolvedValueOnce(Response.json({ id: "i_01", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_01", "streamed"));
    const response = await request("/v1/chat/completions", { ...chat, stream: true });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await response.text();
    expect(text).toContain('"content":"streamed"');
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
  });

  test("reports failed, cancelled and timeout interactions without resending", async () => {
    upstream.mockResolvedValueOnce(Response.json({ id: "i_01", status: "in_progress" }))
      .mockResolvedValueOnce(Response.json({ id: "i_01", status: "failed", errors: [{ code: "QUOTA", message: "no quota" }] }));
    const failed = await request("/v1/chat/completions", chat, { "Idempotency-Key": "failed" });
    expect(failed.status).toBe(502);
    expect((await failed.json()).error).toMatchObject({
      code: "agent_run_failed", interaction_id: "i_01", dispatch_started: true, upstream_error: { code: "QUOTA" },
    });
    expect(failed.headers.get("X-Gemination-Dispatch")).toBe("unknown");

    process.env.GEMINATION_AGENT_WAIT_MS = "5";
    const beforeTimeout = upstream.mock.calls.length;
    for (let index = 0; index < 20; index++) {
      upstream.mockResolvedValueOnce(Response.json({ id: "i_02", status: "in_progress" }));
    }
    const timeout = await request("/v1/chat/completions", chat, { "Idempotency-Key": "timeout" });
    expect(timeout.status).toBe(504);
    expect((await timeout.json()).error.code).toBe("agent_run_timeout");
    const timeoutPosts = upstream.mock.calls.slice(beforeTimeout).filter(([, init]) => init?.method === "POST");
    expect(timeoutPosts).toHaveLength(1);
  });

  test("never resubmits after a lost dispatch response", async () => {
    upstream.mockRejectedValueOnce(new Error("connection dropped after dispatch"));
    const first = await request("/v1/chat/completions", chat, { "Idempotency-Key": "lost" });
    expect(first.status).toBe(502);
    expect((await first.json()).error.code).toBe("agent_delivery_unknown");
    expect(upstream).toHaveBeenCalledTimes(1);

    const retry = await request("/v1/chat/completions", chat, { "Idempotency-Key": "lost" });
    expect(retry.status).toBe(409);
    expect((await retry.json()).error.code).toBe("idempotency_outcome_unknown");
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  test("resumes a timed-out interaction without resending and rejects concurrent duplicate keys", async () => {
    let done = false;
    upstream.mockImplementation((() => Promise.resolve(Response.json(done
      ? { id: "i_01", status: "completed", environment_id: "env_1", steps: [
          { type: "model_output", content: [{ type: "text", text: "resumed" }] }] }
      : { id: "i_01", status: "in_progress" }))) as unknown as typeof fetch);
    process.env.GEMINATION_AGENT_WAIT_MS = "5";
    const timedOut = await request("/v1/chat/completions", chat, { "Idempotency-Key": "resume" });
    expect(timedOut.status).toBe(504);
    const postsBefore = upstream.mock.calls.filter(([, init]) => init?.method === "POST").length;
    expect(postsBefore).toBe(1);

    done = true;
    const resumed = await request("/v1/chat/completions", chat, { "Idempotency-Key": "resume" });
    expect(resumed.status).toBe(200);
    expect(resumed.headers.get("X-Gemination-Idempotency")).toBe("replayed");
    expect((await resumed.json()).choices[0].message.content).toBe("resumed");
    expect(upstream.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);

    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<Response>();
    upstream.mockImplementationOnce((() => { entered.resolve(); return gate.promise; }) as unknown as typeof fetch);
    const first = request("/v1/chat/completions", { ...chat, stream: true }, { "Idempotency-Key": "parallel" });
    await entered.promise;
    const duplicate = await request("/v1/chat/completions", { ...chat, stream: true }, { "Idempotency-Key": "parallel" });
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).error.code).toBe("idempotency_in_progress");
    gate.resolve(Response.json({ id: "i_02", status: "in_progress" }));
    upstream.mockResolvedValueOnce(Response.json({ id: "i_02", status: "completed", environment_id: "env_2", steps: [
      { type: "model_output", content: [{ type: "text", text: "after-gate" }] }] }));
    const firstResponse = await first;
    expect(firstResponse.status).toBe(200);
    expect(await firstResponse.text()).toContain("after-gate");
  });

  test("keeps completed replays across a server restart", async () => {
    upstream.mockResolvedValueOnce(Response.json({ id: "i_01", status: "in_progress" }))
      .mockResolvedValueOnce(completed());
    expect((await request("/v1/chat/completions", chat, { "Idempotency-Key": "persist" })).status).toBe(200);
    server.stop(true);
    server = serveAgentApi(0);
    const replay = await request("/v1/chat/completions", chat, { "Idempotency-Key": "persist" });
    expect(replay.status).toBe(200);
    expect(replay.headers.get("X-Gemination-Idempotency")).toBe("replayed");
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  test("validates model, requests and billing before dispatch", async () => {
    expect((await request("/v1/chat/completions", { ...chat, model: "other" })).status).toBe(400);
    expect((await request("/v1/chat/completions", { ...chat, tools: [{ type: "function" }] })).status).toBe(400);
    expect((await request("/v1/chat/completions", { ...chat, messages: [] })).status).toBe(400);
    expect((await request("/v1/chat/completions", chat, { "Idempotency-Key": "bad key" })).status).toBe(400);
    process.env.GEMINATION_AGENT_TOOLS_FILE = join(directory, "missing-tools.json");
    expect((await request("/v1/chat/completions", chat, { "Idempotency-Key": "bad-tools" })).status).toBe(503);
    delete process.env.GEMINATION_AGENT_TOOLS_FILE;
    upstream.mockResolvedValueOnce(Response.json({ id: "i_03", status: "in_progress" }))
      .mockResolvedValueOnce(Response.json({ id: "i_03", status: "requires_action", environment_id: "env_3" }));
    const action = await request("/v1/chat/completions", chat, { "Idempotency-Key": "action" });
    expect(action.status).toBe(409);
    expect((await action.json()).error).toMatchObject({
      code: "agent_requires_action", interaction_id: "i_03", environment_id: "env_3", dispatch_started: true,
    });
    const callsAfterAction = upstream.mock.calls.length;
    delete process.env.GEMINATION_AGENTS_ALLOW_PAID;
    const disabled = await request("/v1/chat/completions", chat);
    expect(disabled.status).toBe(403);
    expect((await disabled.json()).error.code).toBe("agent_billing_disabled");
    expect(upstream.mock.calls.length).toBe(callsAfterAction);
  });
});
