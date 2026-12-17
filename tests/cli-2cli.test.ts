import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_CODE, is2CliCommand, run2CliCommand } from "../src/cli-2cli.ts";

interface RecordedRequest {
  method: string;
  pathname: string;
  auth: string | null;
  account: string | null;
  idemKey: string | null;
  body: Record<string, unknown> | null;
}

let tempRoot = "";
let server: ReturnType<typeof Bun.serve>;
let baseUrl = "";
let recorded: RecordedRequest[] = [];
let forcePoolMissing = false;
let nextChatOverride:
  | { status: number; body: Record<string, unknown>; delayMs?: number }
  | null = null;

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "gemination-2cli-test-"));
  server = Bun.serve({
    port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization");
      const account = req.headers.get("x-gemination-account");
      const idemKey = req.headers.get("idempotency-key");
      let parsedBody: Record<string, unknown> | null = null;
      if (req.method === "POST") {
        const raw = await req.text();
        try {
          parsedBody = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          parsedBody = null;
        }
      }
      recorded.push({
        method: req.method,
        pathname: url.pathname,
        auth,
        account,
        idemKey,
        body: parsedBody,
      });

      if (auth !== "Bearer test-secret-key") {
        return Response.json(
          { error: { code: "unauthorized", message: "Invalid bearer token" } },
          { status: 401 },
        );
      }

      if (url.pathname === "/v1/capabilities") {
        return Response.json({
          object: "gemination.capabilities",
          backend: "browser",
          contract_version: 1,
          idempotency: { supported: true },
        });
      }

      if (url.pathname === "/v1/models") {
        return Response.json({
          object: "list",
          data: [{ id: "gemini-web" }, { id: "gemini-2.5-pro" }],
        });
      }

      if (url.pathname === "/v1/pool") {
        if (forcePoolMissing) {
          return Response.json(
            { error: { code: "not_pool", message: "Pool mode disabled" } },
            { status: 404 },
          );
        }
        return Response.json({
          accounts: [
            { id: "work", status: "ready" },
            { id: "personal", status: "cooldown" },
          ],
        });
      }

      if (url.pathname === "/v1/sessions/missing-sess/chat/completions") {
        return Response.json(
          { error: { code: "session_not_found", message: "No session endpoint" } },
          { status: 404 },
        );
      }

      if (
        url.pathname === "/v1/chat/completions" ||
        /^\/v1\/sessions\/[^/]+\/chat\/completions$/.test(url.pathname)
      ) {
        if (nextChatOverride) {
          const override = nextChatOverride;
          nextChatOverride = null;
          if (override.delayMs) {
            await Bun.sleep(override.delayMs);
          }
          return Response.json(override.body, { status: override.status });
        }
        const messages = Array.isArray(parsedBody?.messages)
          ? (parsedBody.messages as Array<{ role?: string; content?: string }>)
          : [];
        const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
        return Response.json({
          id: "chatcmpl-test-1",
          model: parsedBody?.model ?? "gemini-web",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: `ECHO[${url.pathname}]: ${lastUser}`,
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      }

      return Response.json({ error: { code: "not_found", message: "Unknown route" } }, { status: 404 });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}/v1`;
});

afterAll(() => {
  void server.stop(true);
  rmSync(tempRoot, { recursive: true, force: true });
});

function makeIo(overrides: {
  stdin?: string;
  isTTY?: boolean;
  lines?: string[];
  env?: Record<string, string | undefined>;
} = {}) {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const queue = [...(overrides.lines ?? [])];
  const io = {
    isStdinTTY: overrides.isTTY ?? true,
    readAllStdin: async () => overrides.stdin ?? "",
    readLine: async () => (queue.length > 0 ? queue.shift()! : null),
    stdout: (chunk: string) => {
      outChunks.push(chunk);
    },
    stderr: (chunk: string) => {
      errChunks.push(chunk);
    },
    env: {
      GEMINATION_PROVIDER_API_KEY: "test-secret-key",
      GEMINATION_PROVIDER_BASE_URL: baseUrl,
      ...(overrides.env ?? {}),
    },
    cwd: tempRoot,
    homeDir: tempRoot,
  };
  return {
    io,
    getStdout: () => outChunks.join(""),
    getStderr: () => errChunks.join(""),
  };
}

describe("gemination 2cli frontend", () => {
  test("recognizes 2cli subcommands without disturbing legacy CLI commands", () => {
    expect(is2CliCommand("ask")).toBe(true);
    expect(is2CliCommand("repl")).toBe(true);
    expect(is2CliCommand("status")).toBe(true);
    expect(is2CliCommand("install-cli")).toBe(true);
    expect(is2CliCommand("provider")).toBe(false);
    expect(is2CliCommand("serve")).toBe(false);
    expect(is2CliCommand(undefined)).toBe(false);
  });

  test("ask sends one-shot JSON output, -f file, stdin, headers, and saves -o artifact", async () => {
    recorded = [];
    const sampleFile = join(tempRoot, "sample.txt");
    const outputFile = join(tempRoot, "out", "reply.json");
    writeFileSync(sampleFile, "hello file line\n", "utf8");

    const cap = makeIo({ isTTY: false, stdin: "piped diff text" });
    const code = await run2CliCommand(
      "ask",
      [
        "-m",
        "gemini-2.5-pro",
        "-a",
        "work",
        "-s",
        "dev-session",
        "--system",
        "Be concise",
        "--key",
        "idem-fixed-123",
        "-f",
        sampleFile,
        "-o",
        outputFile,
        "--json",
        "Summarize this",
      ],
      cap.io,
    );

    expect(code).toBe(EXIT_CODE.OK);
    expect(cap.getStderr()).toBe("");
    const json = JSON.parse(cap.getStdout()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.model).toBe("gemini-2.5-pro");
    expect(json.account).toBe("work");
    expect(json.session).toBe("dev-session");
    expect(json.idempotencyKey).toBe("idem-fixed-123");
    expect(String(json.output)).toContain('<file path="');
    expect(String(json.output)).toContain("hello file line");
    expect(String(json.output)).toContain("<stdin>\npiped diff text\n</stdin>");
    expect(String(json.output)).toContain("Summarize this");

    expect(existsSync(outputFile)).toBe(true);
    expect(JSON.parse(readFileSync(outputFile, "utf8")).output).toBe(json.output);

    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.pathname).toBe("/v1/sessions/dev-session/chat/completions");
    expect(recorded[0]!.account).toBe("work");
    expect(recorded[0]!.idemKey).toBe("idem-fixed-123");
  });

  test("ask supports explicit stdin '-', configDir provider.key, and session 404 fallback", async () => {
    recorded = [];
    const cfgDir = join(tempRoot, "cfg-key-test");
    writeFileSync(join(tempRoot, "unused"), "x", "utf8");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "provider.key"), "test-secret-key\n", "utf8");

    const cap = makeIo({
      isTTY: true,
      stdin: "from explicit dash",
      env: {
        GEMINATION_PROVIDER_API_KEY: undefined,
        GEMINATION_PROVIDER_BASE_URL: baseUrl,
      },
    });

    const code = await run2CliCommand(
      "ask",
      ["--config-dir", cfgDir, "-s", "missing-sess", "-"],
      cap.io,
    );

    expect(code).toBe(EXIT_CODE.OK);
    expect(cap.getStdout().trim()).toBe("ECHO[/v1/chat/completions]: from explicit dash");
    expect(recorded.map((r) => r.pathname)).toEqual([
      "/v1/sessions/missing-sess/chat/completions",
      "/v1/chat/completions",
    ]);
  });

  test("status aggregates capabilities, models, and pool (including single-account 404 pool)", async () => {
    recorded = [];
    forcePoolMissing = false;
    const capPool = makeIo();
    const codePool = await run2CliCommand("status", ["--json"], capPool.io);
    expect(codePool).toBe(EXIT_CODE.OK);
    const poolJson = JSON.parse(capPool.getStdout()) as {
      ok: boolean;
      models: string[];
      capabilities: { backend: string };
      pool: { accounts: Array<{ id: string }> };
    };
    expect(poolJson.ok).toBe(true);
    expect(poolJson.models).toEqual(["gemini-web", "gemini-2.5-pro"]);
    expect(poolJson.capabilities.backend).toBe("browser");
    expect(poolJson.pool.accounts).toHaveLength(2);

    forcePoolMissing = true;
    const capSingle = makeIo();
    const codeSingle = await run2CliCommand("status", ["--json"], capSingle.io);
    expect(codeSingle).toBe(EXIT_CODE.OK);
    const singleJson = JSON.parse(capSingle.getStdout()) as {
      pool: { mode: string };
    };
    expect(singleJson.pool.mode).toBe("single");
    forcePoolMissing = false;
  });

  test("repl handles slash commands, multi-turn context, and /exit cleanly", async () => {
    recorded = [];
    const cap = makeIo({
      lines: [
        "/help",
        "/model gemini-2.5-pro",
        "/account personal",
        "First question",
        "/new",
        "Second in session",
        "/status",
        "/exit",
      ],
    });

    const code = await run2CliCommand("repl", [], cap.io);
    expect(code).toBe(EXIT_CODE.OK);
    const out = cap.getStdout();
    expect(out).toContain("model=gemini-2.5-pro");
    expect(out).toContain("account=personal");
    expect(out).toContain("ECHO[/v1/chat/completions]: First question");
    expect(out).toContain("ECHO[/v1/sessions/cli-");
    expect(out).toContain("Second in session");

    const secondChat = recorded.find((r) => r.pathname.startsWith("/v1/sessions/cli-"));
    expect(secondChat?.account).toBe("personal");
    expect(secondChat?.body?.model).toBe("gemini-2.5-pro");
  });

  test("install-cli installs and uninstalls gemi and gemination shims", async () => {
    const binDir = join(tempRoot, "bin-test");
    const capInstall = makeIo();
    const installCode = await run2CliCommand(
      "install-cli",
      ["--bin-dir", binDir, "--json"],
      capInstall.io,
    );
    expect(installCode).toBe(EXIT_CODE.OK);
    const installed = JSON.parse(capInstall.getStdout()) as {
      ok: boolean;
      action: string;
      files: string[];
    };
    expect(installed.ok).toBe(true);
    expect(installed.action).toBe("install");
    expect(installed.files).toEqual([join(binDir, "gemi"), join(binDir, "gemination")]);

    for (const filePath of installed.files) {
      expect(existsSync(filePath)).toBe(true);
      const body = readFileSync(filePath, "utf8");
      expect(body).toContain("cli.ts");
      if (process.platform !== "win32") {
        expect(statSync(filePath).mode & 0o111).toBeGreaterThan(0);
      }
    }

    const capUninstall = makeIo();
    const uninstallCode = await run2CliCommand(
      "install-cli",
      ["--uninstall", "--bin-dir", binDir, "--json"],
      capUninstall.io,
    );
    expect(uninstallCode).toBe(EXIT_CODE.OK);
    expect(existsSync(join(binDir, "gemi"))).toBe(false);
    expect(existsSync(join(binDir, "gemination"))).toBe(false);
  });

  test("maps missing auth, bad usage, 429 quota, timeout, and 5xx errors to semantic exit codes", async () => {
    // 2: Usage error (missing file)
    const missingFile = makeIo();
    expect(
      await run2CliCommand("ask", ["-f", join(tempRoot, "does-not-exist.txt"), "hi"], missingFile.io),
    ).toBe(EXIT_CODE.USAGE);

    // 2: Usage error (conflicting --base-url and --port)
    const conflict = makeIo();
    expect(
      await run2CliCommand(
        "status",
        ["--base-url", baseUrl, "--port", "8083"],
        conflict.io,
      ),
    ).toBe(EXIT_CODE.USAGE);

    // 3: Missing API key
    const noKey = makeIo({
      env: { GEMINATION_PROVIDER_API_KEY: undefined, GEMINATION_PROVIDER_BASE_URL: baseUrl },
    });
    expect(await run2CliCommand("status", [], noKey.io)).toBe(EXIT_CODE.AUTH);

    // 3: Rejected API key (401)
    const badKey = makeIo({
      env: { GEMINATION_PROVIDER_API_KEY: "wrong-key", GEMINATION_PROVIDER_BASE_URL: baseUrl },
    });
    expect(await run2CliCommand("ask", ["hi"], badKey.io)).toBe(EXIT_CODE.AUTH);

    // 4: Quota exhausted / rate limit (429)
    nextChatOverride = {
      status: 429,
      body: { error: { code: "rate_limited", message: "Quota exhausted" } },
    };
    const quota = makeIo();
    expect(await run2CliCommand("ask", ["hi"], quota.io)).toBe(EXIT_CODE.QUOTA);

    // 5: Timeout
    nextChatOverride = {
      status: 200,
      delayMs: 250,
      body: { choices: [{ message: { content: "late" } }] },
    };
    const timedOut = makeIo();
    expect(
      await run2CliCommand("ask", ["--timeout", "0.05", "hi"], timedOut.io),
    ).toBe(EXIT_CODE.TIMEOUT);

    // 1: Server 500 error
    nextChatOverride = {
      status: 500,
      body: { error: { code: "server_error", message: "Internal boom" } },
    };
    const srvErr = makeIo();
    expect(await run2CliCommand("ask", ["hi"], srvErr.io)).toBe(EXIT_CODE.ERROR);
  });

  test("src/cli.ts wires ask/status help and propagates non-zero exit codes", () => {
    const repoRoot = join(import.meta.dir, "..");
    const helpRes = Bun.spawnSync([process.execPath, "run", "src/cli.ts", "ask", "--help"], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout.toString()).toContain("Usage: gemination ask");

    const authFailRes = Bun.spawnSync(
      [process.execPath, "run", "src/cli.ts", "status", "--config-dir", join(tempRoot, "empty-cfg")],
      {
        cwd: repoRoot,
        env: { ...process.env, HOME: tempRoot, GEMINATION_PROVIDER_API_KEY: "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(authFailRes.exitCode).toBe(EXIT_CODE.AUTH);
    expect(authFailRes.stderr.toString()).toContain("unauthorized");
  });
});
