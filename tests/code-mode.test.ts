import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MAX_CODE_MODE_TOOL_CALLS, resolvePythonBinary } from "../src/code-mode.ts";
import { defaultConfig } from "../src/config.ts";
import { ProcessManager } from "../src/process-manager.ts";
import { AuditLogger } from "../src/security.ts";
import { createGeminationMcpServer } from "../src/tools.ts";
import type { GeminationConfig } from "../src/types.ts";

let workspaceDir: string;
let configDir: string;
let processManager: ProcessManager;

async function connectCodeModeClient(
  overrides: Partial<GeminationConfig> = {},
  options?: { exposeDirectTools?: boolean },
): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const cfg: GeminationConfig = {
    ...defaultConfig(),
    roots: [realpathSync(workspaceDir)],
    ...overrides,
  };
  const mcpServer = createGeminationMcpServer(
    {
      config: cfg,
      configDir,
      defaultCwd: cfg.roots[0]!,
      audit: new AuditLogger(configDir),
      processManager,
    },
    options,
  );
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
  test("exposes only search_tools and execute_code by default", async () => {
    const { client, close } = await connectCodeModeClient();
    try {
      const list = await client.listTools();
      const names = list.tools.map((t) => t.name).sort();
      expect(names).toEqual(["execute_code", "search_tools"]);
    } finally {
      await close();
    }
  });

  test("can expose direct tool surface for internal unit tests when exposeDirectTools=true", async () => {
    const { client, close } = await connectCodeModeClient({}, { exposeDirectTools: true });
    try {
      const list = await client.listTools();
      const names = list.tools.map((t) => t.name);
      expect(names).toContain("local_info");
      expect(names).toContain("read_file");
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
    } finally {
      await close();
    }
  });

  test("Bun JavaScript: shadows host globals (process, Bun, fetch, require, globalThis)", async () => {
    const { client, close } = await connectCodeModeClient();
    try {
      const res = await client.callTool({
        name: "execute_code",
        arguments: {
          language: "js",
          code: `
            return {
              hasProcess: typeof process,
              hasBun: typeof Bun,
              hasFetch: typeof fetch,
              hasRequire: typeof require,
              hasGlobalThis: typeof globalThis,
            };
          `,
        },
      });
      expect(res.isError).toBeFalsy();
      const body = parseToolJson(res);
      expect(body.value).toEqual({
        hasProcess: "undefined",
        hasBun: "undefined",
        hasFetch: "undefined",
        hasRequire: "undefined",
        hasGlobalThis: "undefined",
      });
    } finally {
      await close();
    }
  });

  test("Python: supports kwargs, dict args, print logs, and allowed stdlib imports", async () => {
    if (!resolvePythonBinary()) return;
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

  test("Python: blocks dangerous imports (os, subprocess) and open()", async () => {
    if (!resolvePythonBinary()) return;
    const { client, close } = await connectCodeModeClient();
    try {
      const resOs = await client.callTool({
        name: "execute_code",
        arguments: {
          language: "python",
          code: `import os\nreturn os.getcwd()`,
        },
      });
      expect(resOs.isError).toBe(true);
      expect(String(parseToolJson(resOs).error)).toContain("blocked");

      const resOpen = await client.callTool({
        name: "execute_code",
        arguments: {
          language: "python",
          code: `return open("/etc/hosts").read()`,
        },
      });
      expect(resOpen.isError).toBe(true);
      expect(String(parseToolJson(resOpen).error)).toContain("NameError");
    } finally {
      await close();
    }
  });

  test("enforces path jail, allowWrite=false, allowShell=false, and Secret Shield", async () => {
    const fakeSecret = "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890";
    writeFileSync(join(workspaceDir, "note.txt"), `token=${fakeSecret}`, "utf8");
    const { client, close } = await connectCodeModeClient({
      allowWrite: false,
      allowShell: false,
      shieldSecrets: true,
    });
    try {
      // Path jail
      const jailRes = await client.callTool({
        name: "execute_code",
        arguments: {
          language: "ts",
          code: `return await gemination.read_file({ path: "/etc/hosts" });`,
        },
      });
      expect(jailRes.isError).toBe(true);

      // Read-only enforcement
      const writeRes = await client.callTool({
        name: "execute_code",
        arguments: {
          language: "ts",
          code: `return await gemination.write_file({ path: "blocked.txt", content: "nope" });`,
        },
      });
      expect(writeRes.isError).toBe(true);
      expect(String(parseToolJson(writeRes).error)).toMatch(/read-only|disabled/i);

      // No-shell enforcement
      const shellRes = await client.callTool({
        name: "execute_code",
        arguments: {
          language: "ts",
          code: `return await gemination.run_command({ command: "echo hi" });`,
        },
      });
      expect(shellRes.isError).toBe(true);
      expect(String(parseToolJson(shellRes).error)).toMatch(/shell|disabled/i);

      // Secret Shield masks output & logs
      const secretRes = await client.callTool({
        name: "execute_code",
        arguments: {
          language: "ts",
          code: `
            const f = await gemination.read_file({ path: "note.txt" });
            console.log(f.content);
            return { raw: f.content, direct: "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890" };
          `,
        },
      });
      expect(secretRes.isError).toBeFalsy();
      const rawText = JSON.stringify(parseToolJson(secretRes));
      expect(rawText).not.toContain(fakeSecret);
      expect(rawText).toContain("[OpenAI key hidden]");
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
    } finally {
      await close();
    }
  });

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
