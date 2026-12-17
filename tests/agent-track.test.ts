import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveAgentApi } from "../src/agents-api.ts";
import { runAgents } from "../src/agents-cli.ts";
import { AgentRequestJournal } from "../src/agents-journal.ts";
import { completeAgentChat, INJECTION_GUARDRAIL } from "../src/agents-track.ts";
import { defaultConfig, saveConfig } from "../src/config.ts";
import { OAuthServer } from "../src/oauth.ts";

const google = "https://generativelanguage.googleapis.com/v1beta";
const googleKey = crypto.randomUUID();
const localKey = crypto.randomUUID();
const envNames = [
  "GEMINI_API_KEY", "GEMINATION_AGENTS_API_KEY", "GEMINATION_AGENTS_ALLOW_PAID",
  "GEMINATION_AGENTS_STATE_DIR", "GEMINATION_AGENT_ID", "GEMINATION_AGENT_WAIT_MS",
  "GEMINATION_AGENT_POLL_MS", "GEMINATION_AGENT_KEEPALIVE_MS", "GEMINATION_MAX_PROMPT_BYTES",
  "GEMINATION_AGENT_TOOLS_FILE", "GEMINATION_BOTHUB_MCP_URL",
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
    const sent = JSON.parse(String(init?.body)) as { system_instruction?: string; [key: string]: unknown };
    expect(sent).toMatchObject({
      agent: "my-agent", background: true, input: [{ type: "text", text: "질문" }],
      environment: { type: "remote" }, tools: [{ type: "google_search" }],
    });
    expect(sent.system_instruction).toContain(INJECTION_GUARDRAIL);
    expect(sent.system_instruction).toContain("지침");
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
    expect(sent.system_instruction).toContain(INJECTION_GUARDRAIL);
    expect(sent.system_instruction).toContain("짧게");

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

  test("resolves local MCP URL from live gemination.lock for tailscale and rejects invalid flags or dead locks", async () => {
    const configDir = join(directory, "config-lock");
    mkdirSync(configDir, { recursive: true });
    const config = defaultConfig();
    config.roots = [directory];
    config.tunnelMode = "tailscale";
    config.publicUrl = undefined;
    saveConfig(config, configDir);
    new OAuthServer(configDir, config);
    writeFileSync(join(configDir, "gemination.lock"), JSON.stringify({
      pid: process.pid,
      instanceId: "test-inst",
      port: 3847,
      publicBaseUrl: "https://ts.example.ts.net",
      tunnelMode: "tailscale",
      startedAt: new Date().toISOString(),
    }));
    process.env.GEMINATION_CONFIG_DIR = configDir;
    process.env.GEMINATION_AGENTS_LOCAL_MCP = "1";

    upstream.mockResolvedValueOnce(Response.json({ id: "i_ts", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_ts", "ts ok"));
    const res = await request("/v1/chat/completions", chat, { "Idempotency-Key": "ts-live" });
    expect(res.status).toBe(200);
    const body = JSON.parse(String(upstream.mock.calls[0]![1]?.body));
    expect(body.tools[0]).toMatchObject({ type: "mcp_server", name: "gemination_local", url: "https://ts.example.ts.net/mcp" });

    // Local http:// lock URL (tunnelMode: none) is not exposed to remote agent.
    writeFileSync(join(configDir, "gemination.lock"), JSON.stringify({
      pid: process.pid, instanceId: "test-inst", port: 3847,
      publicBaseUrl: "http://127.0.0.1:3847", tunnelMode: "none", startedAt: new Date().toISOString(),
    }));
    expect((await request("/v1/chat/completions", chat, { "Idempotency-Key": "ts-http" })).status).toBe(503);

    // Dead PID lock is ignored.
    writeFileSync(join(configDir, "gemination.lock"), JSON.stringify({
      pid: 999999, instanceId: "dead-inst", port: 3847,
      publicBaseUrl: "https://ts.example.ts.net", tunnelMode: "tailscale", startedAt: new Date().toISOString(),
    }));
    expect((await request("/v1/chat/completions", chat, { "Idempotency-Key": "ts-dead" })).status).toBe(503);

    // Invalid flag value fails explicitly.
    process.env.GEMINATION_AGENTS_LOCAL_MCP = "maybe";
    expect((await request("/v1/chat/completions", chat, { "Idempotency-Key": "ts-maybe" })).status).toBe(503);
  });

  test("reuses cached local MCP tokens, skips minting on replays/conflicts/403, and rotates after revoke", async () => {
    const configDir = join(directory, "config-cache");
    mkdirSync(configDir, { recursive: true });
    const config = defaultConfig();
    config.roots = [directory];
    const oauth = new OAuthServer(configDir, config);
    process.env.GEMINATION_CONFIG_DIR = configDir;
    process.env.GEMINATION_AGENTS_LOCAL_MCP = "1";
    process.env.GEMINATION_AGENTS_LOCAL_MCP_URL = "https://cache.example.test/mcp";
    const tokenCount = () => Object.keys(JSON.parse(readFileSync(join(configDir, "state.json"), "utf8")).tokens).length;

    upstream.mockResolvedValueOnce(Response.json({ id: "i_c1", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_c1", "first ok"))
      .mockResolvedValueOnce(Response.json({ id: "i_c2", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_c2", "second ok"))
      .mockResolvedValueOnce(Response.json({ id: "i_c3", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_c3", "third ok"));

    expect((await request("/v1/chat/completions", chat, { "Idempotency-Key": "c1" })).status).toBe(200);
    expect(tokenCount()).toBe(1);
    const firstToken = JSON.parse(String(upstream.mock.calls[0]![1]?.body)).tools[0].headers.Authorization;

    // Replay, conflict, and unpaid 403 do not mint any token.
    expect((await request("/v1/chat/completions", chat, { "Idempotency-Key": "c1" })).status).toBe(200);
    expect((await request("/v1/chat/completions", { ...chat, messages: [{ role: "user", content: "diff" }] }, { "Idempotency-Key": "c1" })).status).toBe(409);
    process.env.GEMINATION_AGENTS_ALLOW_PAID = "0";
    expect((await request("/v1/chat/completions", chat, { "Idempotency-Key": "c-unpaid" })).status).toBe(403);
    process.env.GEMINATION_AGENTS_ALLOW_PAID = "1";
    expect(tokenCount()).toBe(1);

    // Second new run reuses cached token.
    expect((await request("/v1/chat/completions", chat, { "Idempotency-Key": "c2" })).status).toBe(200);
    expect(tokenCount()).toBe(1);
    const secondToken = JSON.parse(String(upstream.mock.calls[2]![1]?.body)).tools[0].headers.Authorization;
    expect(secondToken).toBe(firstToken);

    // Revoking tokens invalidates cached token immediately and forces a fresh mint.
    oauth.revokeAllTokens();
    expect(tokenCount()).toBe(0);
    expect((await request("/v1/chat/completions", chat, { "Idempotency-Key": "c3" })).status).toBe(200);
    expect(tokenCount()).toBe(1);
    const thirdToken = JSON.parse(String(upstream.mock.calls[4]![1]?.body)).tools[0].headers.Authorization;
    expect(thirdToken).not.toBe(firstToken);
  });

  test("handles prototype-named keys/fields, prompt limits, NUL/blank validation, and status edges", async () => {
    upstream.mockResolvedValueOnce(Response.json({ id: "i_proto", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_proto", "proto ok"));
    const protoRes = await request("/v1/chat/completions", chat, { "Idempotency-Key": "constructor" });
    expect(protoRes.status).toBe(200);
    const protoReplay = await request("/v1/chat/completions", chat, { "Idempotency-Key": "constructor" });
    expect(protoReplay.status).toBe(200);
    expect(protoReplay.headers.get("X-Gemination-Idempotency")).toBe("replayed");

    expect((await request("/v1/chat/completions", { ...chat, toString: "bad" })).status).toBe(400);
    expect((await request("/v1/chat/completions", { ...chat, messages: [{ role: "user", content: "hi\0" }] })).status).toBe(400);
    expect((await request("/v1/chat/completions", {
      ...chat,
      messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }, { role: "user", content: "   " }],
    })).status).toBe(400);

    process.env.GEMINATION_MAX_PROMPT_BYTES = "100000";
    upstream.mockResolvedValueOnce(Response.json({ id: "i_big", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_big", "big ok"));
    const bigRes = await request("/v1/chat/completions", {
      model: "gemini-agents",
      messages: [{ role: "user", content: "a".repeat(70_000) }],
    });
    expect(bigRes.status).toBe(200);
    delete process.env.GEMINATION_MAX_PROMPT_BYTES;

    upstream.mockResolvedValueOnce(Response.json({ id: "i_inc", status: "incomplete" }));
    const incRes = await request("/v1/chat/completions", chat);
    expect(incRes.status).toBe(502);
    expect((await incRes.json()).error.code).toBe("agent_run_incomplete");

    upstream.mockResolvedValueOnce(Response.json({ id: "i_cont", status: "requires_continuation", continuation_token: "tok_1" }));
    const contRes = await request("/v1/chat/completions", chat);
    expect(contRes.status).toBe(409);
    expect((await contRes.json()).error).toMatchObject({ code: "agent_requires_continuation", continuation_token: "tok_1" });
  });

  test("returns structured 401/403 responses, honors options.env, validates official MCP schema, and redacts peer secrets", async () => {
    const unauth = await localFetch(server.url.origin + "/v1/models", { headers: { authorization: "Bearer wrong" } });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(await unauth.json()).toMatchObject({ error: { code: "unauthorized", type: "authentication_error" } });

    const crossOrigin = await localFetch(server.url.origin + "/v1/models", {
      headers: { authorization: "Bearer " + localKey, origin: "https://evil.example" },
    });
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.json()).toMatchObject({ error: { code: "direct_loopback_only", type: "permission_error" } });

    // options.env is honored without mutating process.env.
    delete process.env.GEMINATION_AGENTS_ALLOW_PAID;
    upstream.mockResolvedValueOnce(Response.json({ id: "i_env", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_env", "env ok"));
    const envRes = await completeAgentChat(JSON.stringify(chat), undefined, {
      env: {
        GEMINI_API_KEY: googleKey,
        GEMINATION_AGENTS_ALLOW_PAID: "1",
        GEMINATION_AGENT_POLL_MS: "1",
        GEMINATION_AGENT_WAIT_MS: "5000",
        OMATION_MEMORY_WRITER: "off",
      },
    });
    expect(envRes.body.choices[0].message.content).toBe("env ok");
    process.env.GEMINATION_AGENTS_ALLOW_PAID = "1";

    // Official allowed_tools, defer_loading, credential pass; legacy string[] and CRLF headers fail.
    const toolsFile = join(directory, "official-tools.json");
    writeFileSync(toolsFile, JSON.stringify({
      tools: [{
        type: "mcp_server", name: "official_srv", url: "https://mcp.example.com/mcp",
        allowed_tools: [{ mode: "validated", tools: ["read_file"] }],
        defer_loading: true, credential: "cred-1",
      }],
    }));
    process.env.GEMINATION_AGENT_TOOLS_FILE = toolsFile;
    const keyFile = join(directory, "raw-peer.key");
    const rawHexPeer = "deadbeef00112233445566778899aabbccddeeff";
    writeFileSync(keyFile, rawHexPeer + "\n");
    process.env.GEMINATION_BOTHUB_MCP_URL = "https://peer.example.com/mcp";
    process.env.GEMINATION_BOTHUB_PEER_KEY_FILE = keyFile;

    upstream.mockResolvedValueOnce(Response.json({ id: "i_redact", status: "in_progress" }))
      .mockResolvedValueOnce(Response.json({
        id: "i_redact",
        status: "completed",
        environment_id: "env_r",
        steps: [
          { type: "model_output", content: [{ type: "text", text: "intermediate tool thought" }] },
          { type: "mcp_server_tool_call", name: "read_file" },
          { type: "model_output", content: [{ type: "text", text: `final answer ${rawHexPeer}` }] },
        ],
      }));
    const redactRes = await request("/v1/chat/completions", chat);
    expect(redactRes.status).toBe(200);
    expect((await redactRes.json()).choices[0].message.content).toBe("final answer [redacted]");
    delete process.env.GEMINATION_BOTHUB_MCP_URL;
    delete process.env.GEMINATION_BOTHUB_PEER_KEY_FILE;

    writeFileSync(toolsFile, JSON.stringify([{
      type: "mcp_server", name: "bad_legacy", url: "https://mcp.example.com/mcp", allowed_tools: ["read_file"],
    }]));
    expect((await request("/v1/chat/completions", chat)).status).toBe(503);

    writeFileSync(toolsFile, JSON.stringify([{
      type: "mcp_server", name: "bad_crlf", url: "https://mcp.example.com/mcp", headers: { "X-Bad": "val\r\nInjected: 1" },
    }]));
    expect((await request("/v1/chat/completions", chat)).status).toBe(503);
  });

  test("enforces Responses API contract, metadata isolation, GET/cancel routes, and SSE keepalive", async () => {
    expect((await request("/v1/responses", { model: "gemini-agents", input: "hi", store: false })).status).toBe(400);
    expect((await request("/v1/responses", { model: "gemini-agents", input: "hi", text: { format: { type: "json_object" } } })).status).toBe(400);
    expect((await request("/v1/responses", { model: "gemini-agents", input: "hi", include: ["reasoning"] })).status).toBe(400);
    expect((await request("/v1/responses", { model: "gemini-agents", input: "hi", truncation: "auto" })).status).toBe(400);
    expect((await request("/v1/responses", { model: "gemini-agents", input: "hi", background: "true" })).status).toBe(400);
    const tooManyMeta = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"]));
    expect((await request("/v1/responses", { model: "gemini-agents", input: "hi", metadata: tooManyMeta })).status).toBe(400);

    // Null optional fields are tolerated.
    upstream.mockResolvedValueOnce(Response.json({ id: "i_nulls", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_nulls", "nulls ok"));
    const nullResp = await request("/v1/responses", {
      model: "gemini-agents", input: "hi", instructions: null, previous_response_id: null, conversation: null, metadata: null,
    }, { "Idempotency-Key": "shared-scope-key" });
    expect(nullResp.status).toBe(200);
    const nullBody = await nullResp.json() as { completed_at: number | null; id: string };
    expect(typeof nullBody.completed_at).toBe("number");

    // Different metadata on same Responses key conflicts (409).
    const metaConflict = await request("/v1/responses", {
      model: "gemini-agents", input: "hi", metadata: { a: "1" },
    }, { "Idempotency-Key": "shared-scope-key" });
    expect(metaConflict.status).toBe(409);

    // Same Idempotency-Key on /v1/chat/completions is scoped separately and does not collide with /v1/responses.
    upstream.mockResolvedValueOnce(Response.json({ id: "i_chat_scope", status: "in_progress" }))
      .mockResolvedValueOnce(completed("i_chat_scope", "chat scope ok"));
    expect((await request("/v1/chat/completions", chat, { "Idempotency-Key": "shared-scope-key" })).status).toBe(200);

    // GET /v1/responses/:id returns stored completed response; unknown/wrong method return 404/405.
    const fetched = await request("/v1/responses/resp_i_nulls");
    expect(fetched.status).toBe(200);
    expect((await fetched.json()).output_text).toBe("nulls ok");
    expect((await request("/v1/responses/resp_missing")).status).toBe(404);
    const wrongMethod = await localFetch(server.url.origin + "/v1/responses/resp_i_nulls", {
      method: "DELETE", headers: { authorization: "Bearer " + localKey },
    });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("Allow")).toBe("GET");

    // POST /v1/responses/:id/cancel cancels an in-progress response.
    process.env.GEMINATION_AGENT_WAIT_MS = "5";
    upstream.mockImplementation((() => Promise.resolve(Response.json({ id: "i_cancelme", status: "in_progress" }))) as unknown as typeof fetch);
    const timedOutResp = await request("/v1/responses", { model: "gemini-agents", input: "wait" });
    expect(timedOutResp.status).toBe(504);
    upstream.mockRejectedValue(new Error("Unexpected upstream request"));
    upstream.mockResolvedValueOnce(Response.json({ id: "i_cancelme", status: "cancelled" }));
    const cancelled = await request("/v1/responses/resp_i_cancelme/cancel", {});
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json()).status).toBe("cancelled");

    // SSE keepalive emits ': waiting' while polling and completes cleanly.
    process.env.GEMINATION_AGENT_WAIT_MS = "5000";
    process.env.GEMINATION_AGENT_KEEPALIVE_MS = "10";
    const pollGate = Promise.withResolvers<Response>();
    upstream.mockResolvedValueOnce(Response.json({ id: "i_sse", status: "in_progress" }))
      .mockImplementationOnce((() => pollGate.promise) as unknown as typeof fetch);
    const sseRes = await request("/v1/chat/completions", { ...chat, stream: true }, { "Idempotency-Key": "sse-ka" });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = "";
    while (!sseText.includes(": waiting\n\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
    }
    expect(sseText).toContain(": waiting\n\n");
    pollGate.resolve(completed("i_sse", "after keepalive"));
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
    }
    sseText += decoder.decode();
    expect(sseText).toContain("after keepalive");
    expect(sseText.endsWith("data: [DONE]\n\n")).toBe(true);

    // Mid-poll SSE failure emits error frame without [DONE] and releases activeKeys.
    const failEntered = Promise.withResolvers<void>();
    const failGate = Promise.withResolvers<Response>();
    upstream.mockResolvedValueOnce(Response.json({ id: "i_sse_fail", status: "in_progress" }))
      .mockImplementationOnce((() => { failEntered.resolve(); return failGate.promise; }) as unknown as typeof fetch);
    const failRes = await request("/v1/chat/completions", { ...chat, stream: true }, { "Idempotency-Key": "sse-err" });
    await failEntered.promise;
    failGate.resolve(Response.json({ id: "i_sse_fail", status: "failed", error: { code: "ERR", message: "boom" } }));
    const failText = await failRes.text();
    expect(failText).toContain("agent_run_failed");
    expect(failText).not.toContain("[DONE]");
  });

  test("shares journal state across instances and supports --key-file, agents.key, and agents run -h", async () => {
    const journalPath = join(directory, "shared-journal.json");
    const j1 = new AgentRequestJournal(journalPath);
    const j2 = new AgentRequestJournal(journalPath);
    expect(j1.reserve("chat:k1", "fp1", 100)).toEqual({ kind: "new" });
    j1.setInteraction("chat:k1", "i_shared", 101);
    expect(j2.get("chat:k1")).toMatchObject({ state: "in_progress", interactionId: "i_shared" });
    j2.complete("chat:k1", "i_shared", { ok: true }, 102);
    expect(j1.get("chat:k1")).toMatchObject({ state: "completed", response: { ok: true } });

    const helpLog = spyOn(console, "log").mockImplementation(() => {});
    try {
      await runAgents(["run", "-h"]);
      expect(helpLog.mock.calls[0]?.[0]).toContain("Usage: gemination agents");
    } finally {
      helpLog.mockRestore();
    }

    // Subprocess smoke test for `agents serve --port 0 --key-file ...` and `<configDir>/agents.key`.
    const cfgDir = join(directory, "srv-cfg");
    mkdirSync(cfgDir, { recursive: true });
    const explicitKeyFile = join(directory, "explicit.key");
    const explicitKey = "cli-serve-key-1234567890abcdef123456";
    writeFileSync(explicitKeyFile, explicitKey + "\n", { mode: 0o600 });
    chmodSync(explicitKeyFile, 0o600);
    const repoRoot = join(import.meta.dir, "..");
    const verifyServeWithKey = async (args: string[], expectedKey: string) => {
      const child = Bun.spawn([process.execPath, "run", "src/cli.ts", "agents", "serve", "--port", "0", ...args], {
        cwd: repoRoot,
        env: { ...process.env, GEMINATION_AGENTS_API_KEY: "", GEMINATION_AGENTS_STATE_DIR: directory },
        stdout: "pipe",
        stderr: "pipe",
      });
      const reader = child.stderr.getReader();
      try {
        const decoder = new TextDecoder();
        let stderr = "";
        while (!stderr.includes("\n")) {
          const { value, done } = await reader.read();
          if (done) break;
          stderr += decoder.decode(value, { stream: true });
        }
        const match = /Gemini Agents API: (http:\/\/127\.0\.0\.1:\d+)\/v1/.exec(stderr);
        expect(match).not.toBeNull();
        const modelsRes = await localFetch(match![1] + "/v1/models", {
          headers: { Authorization: "Bearer " + expectedKey },
        });
        expect(modelsRes.status).toBe(200);
      } finally {
        await reader.cancel().catch(() => {});
        child.kill();
        await child.exited;
      }
    };

    await verifyServeWithKey(["--key-file", explicitKeyFile], explicitKey);

    const dirKey = "cfg-dir-agents-key-1234567890abcdef";
    writeFileSync(join(cfgDir, "agents.key"), dirKey + "\n", { mode: 0o600 });
    await verifyServeWithKey(["--config-dir", cfgDir], dirKey);
  });
});
