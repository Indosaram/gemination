import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { serveAgentApi } from "../src/agents-api.ts";
import { runAgents } from "../src/agents-cli.ts";
import { callAgent } from "../src/gemini-agents.ts";

const google = "https://generativelanguage.googleapis.com/v1beta";
const run = { agent: "assistant", input: "한글 prompt" };
const googleKey = crypto.randomUUID();
const localKey = crypto.randomUUID();
const envNames = ["GEMINI_API_KEY", "GEMINATION_AGENTS_API_KEY", "GEMINATION_AGENTS_ALLOW_PAID"];

// Use the real loopback transport. Only outbound Google requests hit the spy.
const localFetch = globalThis.fetch;
function interceptGoogle() {
  return spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected upstream request"));
}

describe("Gemini managed agents", () => {
  let previous: Record<string, string | undefined>;
  let upstream: ReturnType<typeof interceptGoogle>;
  let server: ReturnType<typeof serveAgentApi>;

  beforeEach(() => {
    previous = Object.fromEntries(envNames.map(k => [k, process.env[k]]));
    process.env.GEMINI_API_KEY = googleKey;
    process.env.GEMINATION_AGENTS_API_KEY = localKey;
    delete process.env.GEMINATION_AGENTS_ALLOW_PAID;
    upstream = interceptGoogle();
    server = serveAgentApi(0);
  });

  afterEach(() => {
    server?.stop(true);
    upstream.mockRestore();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  function request(path: string, body?: unknown, headers: Record<string, string> = {}) {
    return localFetch(server.url.origin + "/v1" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: "Bearer " + localKey, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  test("rejects unauthenticated, cross-origin and proxied requests before dispatch", async () => {
    expect((await request("/agents", undefined, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await request("/agents", undefined, { origin: "http://localhost:8000" })).status).toBe(403);
    expect((await request("/agents", undefined, { "x-forwarded-for": "127.0.0.1" })).status).toBe(403);
    delete process.env.GEMINI_API_KEY;
    expect((await request("/agents")).status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  test("blocks paid runs before fetch even with a Google key until explicitly enabled", async () => {
    for (const flag of [undefined, "0", "true"]) {
      if (flag !== undefined) process.env.GEMINATION_AGENTS_ALLOW_PAID = flag;
      const blocked = await request("/interactions", run);
      expect(blocked.status).toBe(403);
      expect(await blocked.json()).toEqual({ error: "agent_billing_disabled" });
    }
    expect(upstream).not.toHaveBeenCalled();

    process.env.GEMINATION_AGENTS_ALLOW_PAID = "1";
    upstream.mockResolvedValueOnce(Response.json({ id: "i_01", status: "in_progress" }));
    const started = await request("/interactions", run);
    expect(await started.json()).toMatchObject({ id: "i_01", status: "in_progress" });
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe(google + "/interactions");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("x-goog-api-key")).toBe(googleKey);
    expect(JSON.stringify(init)).not.toContain(localKey);
    expect(JSON.parse(String(init?.body))).toEqual({
      agent: run.agent, input: [{ type: "text", text: run.input }], background: true, environment: { type: "remote" },
    });
  });

  test("requires both continuation IDs and forwards the CLI pair to the same environment", async () => {
    process.env.GEMINATION_AGENTS_ALLOW_PAID = "1";
    for (const partial of [{ previous_interaction_id: "i_01" }, { environment_id: "env_1" }]) {
      const invalid = await request("/interactions", { ...run, ...partial });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ error: "previous_interaction_id_and_environment_id_required_together" });
    }
    expect((await request("/interactions", { ...run, extra: true })).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();

    upstream.mockResolvedValueOnce(Response.json({ id: "i_02", environment_id: "env_1", status: "in_progress" }));
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await runAgents(["run", run.agent, "다음", "--previous", "i_01", "--environment", "env_1"]);
      expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ id: "i_02", environment_id: "env_1" });
    } finally {
      log.mockRestore();
    }
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(upstream.mock.calls[0]![1]?.body))).toEqual({
      agent: run.agent, input: [{ type: "text", text: "다음" }], background: true,
      previous_interaction_id: "i_01", environment: "env_1",
    });
  });

  test("cancels exactly the requested interaction without enabling new paid runs", async () => {
    upstream.mockResolvedValueOnce(Response.json({ id: "i_01", status: "cancelled" }));
    const cancelled = await request("/interactions/i_01/cancel", {});
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({ id: "i_01", status: "cancelled" });
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(upstream).toHaveBeenCalledWith(google + "/interactions/i_01/cancel",
      expect.objectContaining({ method: "POST", body: "{}" }));
  });

  test("never resubmits after losing the run response", async () => {
    process.env.GEMINATION_AGENTS_ALLOW_PAID = "1";
    upstream.mockRejectedValueOnce(new Error("connection dropped after dispatch"));
    const response = await request("/interactions", run);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "agent_delivery_unknown" });
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(upstream.mock.calls[0]![1]?.method).toBe("POST");
  });

  test("preserves pagination and projects only public fields for agents and templates", async () => {
    expect((await request("/agents?bad=1")).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
    const agent = { id: "ag1", description: "Demo", system_instruction: "private" };
    upstream.mockResolvedValueOnce(Response.json({ agents: [agent], next_page_token: "pg2" }))
      .mockResolvedValueOnce(Response.json({ agent_templates: [{ id: "base" }] }))
      .mockResolvedValueOnce(Response.json(agent))
      .mockResolvedValueOnce(Response.json(agent));
    expect(await (await request("/agents?page_size=3&page_token=A%2BB")).json()).toEqual({
      agents: [{ id: "ag1", description: "Demo" }], next_page_token: "pg2",
    });
    expect(await (await request("/agents/templates")).json()).toEqual({ agent_templates: [{ id: "base" }] });
    expect(await (await request("/agents/ag1")).json()).toEqual({ id: "ag1", description: "Demo" });
    const input = { id: "ag1", base_agent: "base", system_instruction: "private" };
    expect(await (await request("/agents", input)).json()).toEqual({ id: "ag1", description: "Demo" });
    expect(upstream.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [google + "/agents?page_size=3&page_token=A%2BB", "GET"], [google + "/agents/templates", "GET"],
      [google + "/agents/ag1", "GET"], [google + "/agents", "POST"],
    ]);
    expect(JSON.parse(String(upstream.mock.calls[3]![1]?.body))).toEqual({ ...input, base_environment: { type: "remote" } });
  });

  test("returns model text only, masks credentials and rejects a mismatched receipt", async () => {
    const receipt = { id: "i_01", status: "completed", environment_id: "env_1", steps: [
      { type: "user_input", content: [{ type: "text", text: "private input" }] },
      { type: "model_output", content: [{ type: "text", text: "답변 " + googleKey }] },
    ] };
    upstream.mockResolvedValueOnce(Response.json(receipt)).mockResolvedValueOnce(Response.json(receipt));
    expect(await (await request("/interactions/i_01")).json()).toEqual({
      id: "i_01", status: "completed", environment_id: "env_1", output_text: "답변 [redacted]",
    });
    await expect(callAgent("status", { id: "other" })).rejects.toThrow("agent_receipt_mismatch");
  });
});

test("agents mcp-stdio exposes seven managed-agent tools and reports missing credentials", async () => {
  const client = new Client({ name: "agents-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["run", "src/cli.ts", "agents", "mcp-stdio"],
    cwd: import.meta.dir + "/..",
    env: { GEMINI_API_KEY: "", GEMINATION_AGENTS_ALLOW_PAID: "0" },
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    expect(listed.tools.map(t => t.name).sort()).toEqual([
      "gemini_agents_cancel", "gemini_agents_create", "gemini_agents_get", "gemini_agents_list",
      "gemini_agents_run", "gemini_agents_status", "gemini_agents_templates",
    ]);
    const result = await client.callTool({ name: "gemini_agents_list", arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "GEMINI_API_KEY_required" }]);
  } finally {
    await client.close();
  }
});
