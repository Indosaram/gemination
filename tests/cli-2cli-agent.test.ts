import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_CODE, run2CliCommand } from "../src/cli-2cli.ts";

let nextStatusOverride: { status: number; body: unknown; headers?: Record<string, string> } | undefined;
let nextWaitForAbort = false;

interface AgentRecord {
  pathname: string;
  auth: string | null;
  idemKey: string | null;
  body: Record<string, unknown> | null;
}

let tempRoot = "";
let agentServer: ReturnType<typeof Bun.serve>;
let agentBase = "";
const agentRecords: AgentRecord[] = [];

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "gemination-2cli-agent-test-"));
  agentServer = Bun.serve({
    port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      let body: Record<string, unknown> | null = null;
      if (req.method === "POST") {
        try { body = JSON.parse(await req.text()) as Record<string, unknown>; } catch { body = null; }
      }
      agentRecords.push({
        pathname: url.pathname,
        auth: req.headers.get("authorization"),
        idemKey: req.headers.get("idempotency-key"),
        body,
      });
      if (req.headers.get("authorization") !== "Bearer agent-secret-key") {
        return Response.json({ error: { code: "unauthorized", message: "Invalid agent key" } }, { status: 401 });
      }
      if (url.pathname === "/v1/capabilities") {
        return Response.json({ object: "gemination.capabilities", backend: "agent", contract_version: 1 });
      }
      if (url.pathname === "/v1/models") {
        return Response.json({ object: "list", data: [{ id: "gemini-agents" }] });
      }
      if (url.pathname === "/v1/chat/completions") {
        if (nextWaitForAbort) {
          nextWaitForAbort = false;
          return new Promise<Response>((resolve) => {
            const cleanup = () => {
              clearTimeout(fallback);
              resolve(Response.json({ error: { code: "aborted" } }, { status: 499 }));
            };
            const fallback = setTimeout(cleanup, 2000);
            if (req.signal.aborted) cleanup();
            else req.signal.addEventListener("abort", cleanup, { once: true });
          });
        }
        if (nextStatusOverride) {
          const override = nextStatusOverride;
          nextStatusOverride = undefined;
          return Response.json(override.body, { status: override.status, headers: override.headers });
        }
        const messages = Array.isArray(body?.messages) ? body.messages as Array<{ role?: string; content?: string }> : [];
        const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
        return Response.json({
          id: "chatcmpl-agent-1",
          model: body?.model ?? "gemini-agents",
          choices: [{ index: 0, message: { role: "assistant", content: `AGENT[${url.pathname}]: ${lastUser}` } }],
        }, {
          headers: {
            "X-Gemination-Interaction-Id": "i_2cli_1",
            "X-Gemination-Idempotency": "recorded",
          },
        });
      }
      return Response.json({ error: { code: "not_found", message: "Unknown route" } }, { status: 404 });
    },
  });
  agentBase = `http://127.0.0.1:${agentServer.port}/v1`;
});

afterAll(() => {
  void agentServer.stop(true);
  rmSync(tempRoot, { recursive: true, force: true });
});

function makeAgentIo(lines: string[] = [], envOverrides: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const queue = [...lines];
  return {
    io: {
      isStdinTTY: true,
      readAllStdin: async () => "",
      readLine: async () => (queue.length > 0 ? queue.shift()! : null),
      stdout: (chunk: string) => { out.push(chunk); },
      stderr: (chunk: string) => { err.push(chunk); },
      env: {
        GEMINATION_PROVIDER_API_KEY: undefined,
        GEMINATION_PROVIDER_BASE_URL: undefined,
        GEMINATION_AGENTS_API_KEY: "agent-secret-key",
        GEMINATION_AGENTS_BASE_URL: agentBase,
        ...envOverrides,
      },
      cwd: tempRoot,
      homeDir: tempRoot,
    },
    getStdout: () => out.join(""),
    getStderr: () => err.join(""),
  };
}

describe("gemination 2cli agent track", () => {
  test("agent mode routes ask, status and repl to the Gemini Agent API", async () => {
    agentRecords.length = 0;
    const capAsk = makeAgentIo();
    const askCode = await run2CliCommand("ask", ["--agent", "--json", "hello agent"], capAsk.io);
    expect(askCode).toBe(EXIT_CODE.OK);
    const askJson = JSON.parse(capAsk.getStdout()) as { ok: boolean; track: string; model: string; output: string; service: string };
    expect(askJson).toMatchObject({
      ok: true, track: "agent", model: "gemini-agents", service: "gemination-agent",
      interactionId: "i_2cli_1", idempotency: "recorded",
    });
    expect(askJson.output).toContain("AGENT[/v1/chat/completions]: hello agent");
    expect(agentRecords[0]).toMatchObject({ pathname: "/v1/chat/completions", auth: "Bearer agent-secret-key" });
    expect(agentRecords[0]!.idemKey).toBeTruthy();

    const capAuto = makeAgentIo();
    const autoCode = await run2CliCommand("ask", ["-m", "gemini-agent:custom", "--json", "auto agent"], capAuto.io);
    expect(autoCode).toBe(EXIT_CODE.OK);
    const autoJson = JSON.parse(capAuto.getStdout()) as { track: string; model: string };
    expect(autoJson).toMatchObject({ track: "agent", model: "gemini-agent:custom" });
    expect(agentRecords[1]!.body).toMatchObject({ model: "gemini-agent:custom" });

    const beforeStatus = agentRecords.length;
    const capStatus = makeAgentIo();
    const statusCode = await run2CliCommand("status", ["--agent", "--json"], capStatus.io);
    expect(statusCode).toBe(EXIT_CODE.OK);
    const statusJson = JSON.parse(capStatus.getStdout()) as {
      models: string[];
      capabilities: { backend: string };
      pool: { mode: string };
    };
    expect(statusJson.models).toEqual(["gemini-agents"]);
    expect(statusJson.capabilities.backend).toBe("agent");
    expect(statusJson.pool.mode).toBe("agent");
    expect(agentRecords.slice(beforeStatus).map((record) => record.pathname)).toEqual([
      "/v1/capabilities", "/v1/models",
    ]);

    const beforeRepl = agentRecords.length;
    const capRepl = makeAgentIo(["first", "/new", "second", "/status", "/exit"]);
    const replCode = await run2CliCommand("repl", ["--agent"], capRepl.io);
    expect(replCode).toBe(EXIT_CODE.OK);
    expect(capRepl.getStdout()).toContain("history=cleared");
    expect(capRepl.getStdout()).toContain("AGENT[/v1/chat/completions]: first");
    expect(capRepl.getStdout()).toContain("AGENT[/v1/chat/completions]: second");
    const replChats = agentRecords.slice(beforeRepl)
      .filter((record) => record.pathname === "/v1/chat/completions")
      .map((record) => Array.isArray(record.body?.messages) ? record.body!.messages as Array<{ role?: string; content?: string }> : []);
    expect(replChats).toHaveLength(2);
    expect(replChats[1]).toEqual([{ role: "user", content: "second" }]);
  });

  test("agent mode requires the separate Gemination Agents API key", async () => {
    const cap = makeAgentIo([], {
      GEMINATION_AGENTS_API_KEY: undefined,
      GEMINATION_AGENTS_BASE_URL: "http://127.0.0.1:1/v1",
    });
    expect(await run2CliCommand("ask", ["--agent", "hi"], cap.io)).toBe(EXIT_CODE.AUTH);
    expect(cap.getStderr()).toContain("GEMINATION_AGENTS_API_KEY");
  });

  test("maps 504 timeout, rejects cross-track flags/models, isolates env/tilde, and protects foreign shims", async () => {
    nextStatusOverride = {
      status: 504,
      body: { error: { code: "agent_run_timeout", message: "Timed out waiting", interaction_id: "i_to" } },
      headers: { "X-Gemination-Interaction-Id": "i_to", "X-Gemination-Idempotency": "recorded" },
    };
    const cap504 = makeAgentIo();
    expect(await run2CliCommand("ask", ["--agent", "--json", "slow"], cap504.io)).toBe(EXIT_CODE.TIMEOUT);
    const err504 = JSON.parse(cap504.getStderr()) as { error: { code: string; idempotencyKey: string; interactionId: string } };
    expect(err504.error).toMatchObject({ code: "agent_run_timeout", interactionId: "i_to" });
    expect(err504.error.idempotencyKey).toBeTruthy();

    nextStatusOverride = { status: 401, body: { error: "unauthorized" } };
    const cap401 = makeAgentIo();
    expect(await run2CliCommand("ask", ["--agent", "--json", "hi"], cap401.io)).toBe(EXIT_CODE.AUTH);
    expect(JSON.parse(cap401.getStderr()).error).toMatchObject({ code: "unauthorized", message: "unauthorized" });

    expect(await run2CliCommand("ask", ["--agent", "-a", "work", "hi"], makeAgentIo().io)).toBe(EXIT_CODE.USAGE);
    expect(await run2CliCommand("ask", ["--agent", "-s", "s1", "hi"], makeAgentIo().io)).toBe(EXIT_CODE.USAGE);
    expect(await run2CliCommand("ask", ["--agent", "-m", "gemini-web", "hi"], makeAgentIo().io)).toBe(EXIT_CODE.USAGE);
    expect(await run2CliCommand("ask", ["--track", "web", "-m", "gemini-agents", "hi"], makeAgentIo().io)).toBe(EXIT_CODE.USAGE);

    const replIo = makeAgentIo(["/models", "/model gemini-web", "/exit"]);
    expect(await run2CliCommand("repl", ["--agent"], replIo.io)).toBe(EXIT_CODE.OK);
    expect(replIo.getStdout()).not.toContain("model=s");
    expect(replIo.getStdout()).toContain("model switch rejected");

    // Tilde expansion for --key-file and --bin-dir uses io.homeDir.
    const tildeKeyDir = join(tempRoot, "keys");
    mkdirSync(tildeKeyDir, { recursive: true });
    writeFileSync(join(tildeKeyDir, "agent.key"), "agent-secret-key\n");
    const capTilde = makeAgentIo([], { GEMINATION_AGENTS_API_KEY: undefined });
    expect(await run2CliCommand("status", ["--agent", "--key-file", "~/keys/agent.key", "--json"], capTilde.io)).toBe(EXIT_CODE.OK);

    // Host GEMINATION_CONFIG_DIR does not leak when io.env omits it.
    const prevHostCfg = process.env.GEMINATION_CONFIG_DIR;
    const leakedDir = join(tempRoot, "leaked-cfg");
    mkdirSync(leakedDir, { recursive: true });
    writeFileSync(join(leakedDir, "agents.key"), "agent-secret-key\n");
    process.env.GEMINATION_CONFIG_DIR = leakedDir;
    try {
      const isolated = makeAgentIo([], { GEMINATION_AGENTS_API_KEY: undefined });
      expect(await run2CliCommand("status", ["--agent"], isolated.io)).toBe(EXIT_CODE.AUTH);
    } finally {
      if (prevHostCfg === undefined) delete process.env.GEMINATION_CONFIG_DIR;
      else process.env.GEMINATION_CONFIG_DIR = prevHostCfg;
    }

    nextWaitForAbort = true;
    const capClientTo = makeAgentIo();
    expect(await run2CliCommand("ask", ["--agent", "--timeout", "0.05", "--json", "wait"], capClientTo.io)).toBe(EXIT_CODE.TIMEOUT);

    const askHelp = makeAgentIo();
    expect(await run2CliCommand("ask", ["--help"], askHelp.io)).toBe(EXIT_CODE.OK);
    expect(askHelp.getStdout()).toContain("620 agent");
    const replHelp = makeAgentIo();
    expect(await run2CliCommand("repl", ["--help"], replHelp.io)).toBe(EXIT_CODE.OK);
    expect(replHelp.getStdout()).toContain("620 agent");

    // install-cli refuses to overwrite or uninstall a foreign file.
    const foreignBin = join(tempRoot, "foreign-bin");
    mkdirSync(foreignBin, { recursive: true });
    writeFileSync(join(foreignBin, "gemi"), "#!/bin/sh\necho foreign\n");
    expect(await run2CliCommand("install-cli", ["--bin-dir", foreignBin], makeAgentIo().io)).toBe(EXIT_CODE.USAGE);
    expect(readFileSync(join(foreignBin, "gemi"), "utf8")).toContain("echo foreign");
    expect(await run2CliCommand("install-cli", ["--uninstall", "--bin-dir", foreignBin], makeAgentIo().io)).toBe(EXIT_CODE.USAGE);
    expect(readFileSync(join(foreignBin, "gemi"), "utf8")).toContain("echo foreign");
  });
});
