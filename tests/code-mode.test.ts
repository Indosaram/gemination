import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MAX_CODE_MODE_CODE_BYTES, MAX_CODE_MODE_TOOL_CALLS, resolvePythonBinary } from "../src/code-mode.ts";
import { defaultConfig, defaultWorkspaceCwd } from "../src/config.ts";
import { ProcessManager } from "../src/process-manager.ts";
import { AuditLogger } from "../src/security.ts";
import { createGeminationMcpServer } from "../src/tools.ts";
import type { GeminationConfig, ToolContext } from "../src/types.ts";

let workspaceDir: string;
let configDir: string;
let processManager: ProcessManager;

function context(overrides: Partial<GeminationConfig> = {}): ToolContext {
  const cfg: GeminationConfig = {
    ...defaultConfig(),
    roots: [realpathSync(workspaceDir)],
    ...overrides,
  };
  return {
    config: cfg,
    configDir,
    defaultCwd: defaultWorkspaceCwd(cfg),
    audit: new AuditLogger(configDir),
    processManager,
  };
}

async function connect(mcpServer: ReturnType<typeof createGeminationMcpServer>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "code-mode-test-client", version: "1.0.0" });
  await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await Promise.allSettled([client.close(), mcpServer.close()]);
    },
  };
}

function connectCodeModeClient(overrides: Partial<GeminationConfig> = {}) {
  return connect(createGeminationMcpServer(context(overrides), { codeMode: true }));
}

function parseToolJson(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const content = (result.content as Array<{ type: string; text?: string }>) ?? [];
  return JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>;
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "gemination-cm-ws-"));
  configDir = mkdtempSync(join(tmpdir(), "gemination-cm-cfg-"));
  processManager = new ProcessManager();
});

afterEach(() => {
  processManager.stopAll();
  rmSync(workspaceDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

describe("MCP Code Mode (Bun TS/JS & Python)", () => {
  test("explicit local opt-in exposes only search_tools and execute_code", async () => {
    const { client, close } = await connectCodeModeClient();
    try {
      const list = await client.listTools();
      const names = list.tools.map((t) => t.name).sort();
      expect(names).toEqual(["execute_code", "search_tools"]);
    } finally {
      await close();
    }
  });

  test("the default direct tools and the opt-in catalog describe the same operations", async () => {
    const { client, close } = await connect(createGeminationMcpServer(context()));
    const code = await connectCodeModeClient();
    try {
      const list = await client.listTools();
      const names = list.tools.map((t) => t.name);
      expect(names).toContain("local_info");
      expect(names).toContain("read_file");
      expect(names).not.toContain("execute_code");
      expect(names).not.toContain("search_tools");
      const catalog = parseToolJson(await code.client.callTool({ name: "search_tools", arguments: {} }));
      expect((catalog.tools as { name: string }[]).map(tool => tool.name).sort()).toEqual(names.sort());
    } finally {
      await Promise.all([close(), code.close()]);
    }
  });

  test.each([
    { profile: "shell disabled", setup: () => context({ allowShell: false }) },
    { profile: "writes disabled", setup: () => context({ allowWrite: false }) },
    { profile: "mixed roots", setup: () => context({ readonlyRoots: [realpathSync(configDir)] }) },
    { profile: "no writable roots", setup: () => context({ roots: [] }) },
    { profile: "HTTP", setup: () => ({ ...context(), authInfo: { clientId: "fixture", token: "fixture", scopes: [] } }) },
  ])("rejects Code Mode at startup for $profile while preserving direct tools", async ({ setup }) => {
    const ctx = setup();
    expect(() => createGeminationMcpServer(ctx, { codeMode: true })).toThrow(/Code Mode requires local stdio/);
    const { client, close } = await connect(createGeminationMcpServer(ctx));
    try {
      const names = (await client.listTools()).tools.map(tool => tool.name);
      expect(names).toContain("local_info");
      expect(names).not.toContain("execute_code");
      expect(names).not.toContain("search_tools");
    } finally {
      await close();
    }
  });

  test("search_tools returns typed TS and Python signatures and supports filtering", async () => {
    const { client, close } = await connectCodeModeClient();
    try {
      const allRes = parseToolJson(await client.callTool({ name: "search_tools", arguments: {} }));
      expect(allRes.mode).toBe("code-mode");
      expect((allRes.totalTools as number) >= 15).toBe(true);
      const filtered = parseToolJson(
        await client.callTool({ name: "search_tools", arguments: { query: "read_file", language: "both" } }),
      );
      const tools = filtered.tools as Array<Record<string, unknown>>;
      expect(tools.length).toBe(1);
      expect(tools[0]?.name).toBe("read_file");
      expect(String(tools[0]?.tsSignature)).toContain("gemination.read_file(");
      expect(String(tools[0]?.pySignature)).toContain("gemination.read_file(");
    } finally {
      await close();
    }
  });

  test("Bun TypeScript: batches parallel reads, transforms, and writes in one call", async () => {
    writeFileSync(join(workspaceDir, "a.txt"), "alpha\n", "utf8");
    writeFileSync(join(workspaceDir, "b.txt"), "beta\n", "utf8");
    const { client, close } = await connectCodeModeClient();
    try {
      const res = await client.callTool({
        name: "execute_code",
        arguments: {
          language: "ts",
          code: `
            const [a, b]: [any, any] = await Promise.all([
              gemination.read_file({ path: "a.txt" }),
              gemination.read_file({ path: "b.txt" }),
            ]);
            const combined: string = a.content.trim() + "+" + b.content.trim();
            console.log("combined:", combined);
            await gemination.write_file({ path: "out.txt", content: combined });
            return { combined, len: combined.length };
          `,
        },
      });
      expect(res.isError).toBeFalsy();
      const body = parseToolJson(res);
      expect(body.ok).toBe(true);
      expect(body.language).toBe("ts");
      expect(body.toolCalls).toBe(3);
      expect(body.value).toEqual({ combined: "alpha+beta", len: 10 });
      expect(body.logs).toEqual(["combined: alpha+beta"]);
      expect(readFileSync(join(workspaceDir, "out.txt"), "utf8")).toBe("alpha+beta");
      const events = new AuditLogger(configDir).readRecent(4);
      expect(events.map(event => event.tool).sort()).toEqual(["execute_code", "read_file", "read_file", "write_file"]);
      expect(events.find(event => event.tool === "write_file")?.summary).toContain("changed=true");
    } finally {
      await close();
    }
  });

  test("Bun JavaScript returns structured values and reports missing arguments", async () => {
    const { client, close } = await connectCodeModeClient();
    try {
      const res = await client.callTool({
        name: "execute_code",
        arguments: { language: "js", code: "return { sum: [2, 5].reduce((a,b) => a + b) };" },
      });
      expect(res.isError).toBeFalsy();
      expect(parseToolJson(res).value).toEqual({ sum: 7 });
      const invalid = await client.callTool({
        name: "execute_code",
        arguments: { language: "js", code: "return await gemination.read_file({});" },
      });
      expect(invalid.isError).toBe(true);
      expect(String(parseToolJson(invalid).error)).toContain("path");
    } finally {
      await close();
    }
  });

  test("a submitted write is accounted for before returning the batch result", async () => {
    const { client, close } = await connectCodeModeClient();
    try {
      const result = await client.callTool({
        name: "execute_code",
        arguments: {
          language: "js",
          code: 'void gemination.write_file({ path: "queued.txt", content: "ready" }); return 1;',
        },
      });
      expect(parseToolJson(result)).toMatchObject({ ok: true, value: 1, toolCalls: 1 });
      expect(readFileSync(join(workspaceDir, "queued.txt"), "utf8")).toBe("ready");
      const events = new AuditLogger(configDir).readRecent(2);
      expect(events.map(event => event.tool)).toEqual(["execute_code", "write_file"]);
    } finally {
      await close();
    }
  });

  test.skipIf(!resolvePythonBinary())("Python supports keyword arguments, dictionaries, print and standard modules", async () => {
    writeFileSync(join(workspaceDir, "items.json"), JSON.stringify({ nums: [2, 4, 6] }), "utf8");
    const { client, close } = await connectCodeModeClient();
    try {
      const res = await client.callTool({
        name: "execute_code",
        arguments: {
          language: "python",
          code: `
import json, re
raw = gemination.read_file(path="items.json")
data = json.loads(raw["content"])
total = sum(data["nums"])
print(f"total={total}")
gemination.write_file({"path": "sum.txt", "content": str(total)})
check = gemination.read_file({"path": "sum.txt"})
return {"total": total, "matched": bool(re.match(r"^\\d+$", check["content"]))}
          `,
        },
      });
      expect(res.isError).toBeFalsy();
      const body = parseToolJson(res);
      expect(body.ok).toBe(true);
      expect(body.language).toBe("python");
      expect(body.toolCalls).toBe(3);
      expect(body.value).toEqual({ total: 12, matched: true });
      expect(body.logs).toEqual(["total=12"]);
      expect(readFileSync(join(workspaceDir, "sum.txt"), "utf8")).toBe("12");
    } finally {
      await close();
    }
  });

  test.skipIf(!resolvePythonBinary())("Python reports ordinary script errors with their logs", async () => {
    const { client, close } = await connectCodeModeClient();
    try {
      const res = await client.callTool({
        name: "execute_code",
        arguments: { language: "python", code: 'print("start")\nreturn int("not-a-number")' },
      });
      expect(res.isError).toBe(true);
      const body = parseToolJson(res);
      expect(body.logs).toEqual(["start"]);
      expect(String(body.error)).toContain("ValueError");
    } finally {
      await close();
    }
  });

  test("masks synthetic key fixtures in tool results and logs", async () => {
    const fixture = ["sk", "proj", "a".repeat(32)].join("-");
    writeFileSync(join(workspaceDir, "note.txt"), "token=" + fixture, "utf8");
    const { client, close } = await connectCodeModeClient({ shieldSecrets: true });
    try {
      const result = await client.callTool({
        name: "execute_code",
        arguments: {
          language: "ts",
          code: `
            const f = await gemination.read_file({ path: "note.txt" });
            console.log(f.content);
            return { content: f.content, example: ${JSON.stringify(fixture)} };
          `,
        },
      });
      expect(result.isError).toBeFalsy();
      const body = parseToolJson(result);
      expect(JSON.stringify(body)).not.toContain(fixture);
      expect(JSON.stringify(body.logs)).toContain("[OpenAI key hidden]");
      expect(JSON.stringify(body.value)).toContain("[OpenAI key hidden]");
    } finally {
      await close();
    }
  });

  test.each([
    { field: "value", code: 'return "한🙂".repeat(1600);', ok: true },
    { field: "logs", code: 'console.log("한🙂".repeat(1600)); return 1;', ok: true },
    { field: "error", code: 'throw new Error("한🙂".repeat(1600));', ok: false },
  ])("bounds UTF-8 response bytes with a long $field", async ({ code, ok }) => {
    const maxOutputBytes = 1024;
    const { client, close } = await connectCodeModeClient({ maxOutputBytes });
    try {
      const result = await client.callTool({ name: "execute_code", arguments: { language: "js", code } });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(maxOutputBytes);
      expect(text).not.toContain("\uFFFD");
      const body = parseToolJson(result);
      expect(Boolean(result.isError)).toBe(!ok);
      expect(body.ok).toBe(ok);
      expect(body.truncated).toBe(true);
      expect(Array.isArray(body.logs)).toBe(true);
      if (!ok) expect(body.error).toBeTruthy();
    } finally {
      await close();
    }
  });

  test.each([
    { shape: "expanding", value: "https://a:b@fixture ".repeat(43), truncated: true },
    { shape: "multiline", value: ["-----BEGIN PRIVATE KEY-----", "synthetic dummy", "-----END PRIVATE KEY-----"].join(""), truncated: false },
  ])("keeps JSON valid and within the byte limit after $shape masking", async ({ value, truncated }) => {
    const maxOutputBytes = 1024;
    const { client, close } = await connectCodeModeClient({ shieldSecrets: true, maxOutputBytes });
    try {
      const result = await client.callTool({
        name: "execute_code",
        arguments: { language: "js", code: "return " + JSON.stringify(value) + ";" },
      });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(maxOutputBytes);
      const body = parseToolJson(result);
      expect(body.ok).toBe(true);
      expect(Boolean(body.truncated)).toBe(truncated);
      expect(text).not.toContain("synthetic dummy");
      expect(text).not.toContain("a:b@fixture");
    } finally {
      await close();
    }
  });

  test("counts UTF-8 source bytes before executing a script", async () => {
    const { client, close } = await connectCodeModeClient();
    try {
      const code = 'return 1; //' + '가'.repeat(Math.ceil(MAX_CODE_MODE_CODE_BYTES / 3));
      expect(code.length).toBeLessThan(MAX_CODE_MODE_CODE_BYTES);
      const result = await client.callTool({ name: "execute_code", arguments: { language: "js", code } });
      expect(result.isError).toBe(true);
    } finally {
      await close();
    }
  });

  test("enforces timeout on runaway Bun and Python loops", async () => {
    const { client, close } = await connectCodeModeClient();
    try {
      const bunTimeout = await client.callTool({
        name: "execute_code",
        arguments: {
          language: "js",
          timeoutMs: 600,
          code: `while (true) {}`,
        },
      });
      expect(bunTimeout.isError).toBe(true);
      expect(String(parseToolJson(bunTimeout).error)).toContain("timed out");

      if (resolvePythonBinary()) {
        const pyTimeout = await client.callTool({
          name: "execute_code",
          arguments: {
            language: "python",
            timeoutMs: 600,
            code: `while True:\n    pass`,
          },
        });
        expect(pyTimeout.isError).toBe(true);
        expect(String(parseToolJson(pyTimeout).error)).toContain("timed out");
      }
      const next = await client.callTool({
        name: "execute_code", arguments: { language: "js", code: 'return "ready";' },
      });
      expect(parseToolJson(next).value).toBe("ready");
    } finally {
      await close();
    }
  }, 15_000);

  test("enforces per-execution tool call limit", async () => {
    const { client, close } = await connectCodeModeClient();
    try {
      const res = await client.callTool({
        name: "execute_code",
        arguments: {
          language: "ts",
          code: `
            for (let i = 0; i < ${MAX_CODE_MODE_TOOL_CALLS + 2}; i++) {
              await gemination.local_info();
            }
            return "unreachable";
          `,
        },
      });
      expect(res.isError).toBe(true);
      expect(String(parseToolJson(res).error)).toContain("Tool call limit");
    } finally {
      await close();
    }
  });
});
