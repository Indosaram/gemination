import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as z from "zod/v4";
import { canonicalizePath } from "../src/canonical-path.ts";
import { defaultConfig } from "../src/config.ts";
import { ProcessManager } from "../src/process-manager.ts";
import { AuditLogger } from "../src/security.ts";
import { createGeminationMcpServer } from "../src/tools.ts";
import type { GeminationConfig } from "../src/types.ts";

let baseDir: string;
let processManager: ProcessManager;
const contentItemSchema = z.object({ type: z.string(), text: z.string().optional() });
const payloadSchema = z.record(z.string(), z.unknown());

function parsePayload(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const items = z.array(contentItemSchema).parse(result.content);
  return payloadSchema.parse(JSON.parse(items[0]?.text ?? "{}"));
}

async function openClient(configDir: string, defaultCwd: string, overrides: Partial<GeminationConfig> = {}) {
  const server = createGeminationMcpServer({
    config: { ...defaultConfig(), ...overrides },
    configDir,
    defaultCwd,
    audit: new AuditLogger(configDir),
    processManager,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "lifecycle-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: () => Promise.allSettled([client.close(), server.close()]) };
}

beforeEach(() => {
  baseDir = canonicalizePath(mkdtempSync(join(tmpdir(), "gemination-life-")));
  processManager = new ProcessManager();
});

afterEach(() => {
  processManager.stopAll();
  rmSync(baseDir, { recursive: true, force: true });
});

describe("tiered readonlyRoots and reversible lifecycle tools", () => {
  test("enforces longest-prefix readonlyRoots precedence across read, git, write, lifecycle, and shell tools", async () => {
    const rwRoot = join(baseDir, "rw");
    const roRoot = join(baseDir, "ro");
    const nestedRw = join(roRoot, "writable");
    const nestedRo = join(rwRoot, "locked");
    mkdirSync(nestedRw, { recursive: true });
    mkdirSync(nestedRo, { recursive: true });
    writeFileSync(join(rwRoot, "src.txt"), "movable source\n", "utf8");
    writeFileSync(join(roRoot, "readme.txt"), "readonly line\n", "utf8");
    writeFileSync(join(nestedRo, "pin.txt"), "locked line\n", "utf8");
    Bun.spawnSync(["git", "init"], { cwd: roRoot, stdout: "ignore", stderr: "ignore" });
    const cfgDir = join(baseDir, "cfg-ro");
    const { client, close } = await openClient(cfgDir, rwRoot, {
      roots: [rwRoot, nestedRw],
      readonlyRoots: [roRoot, nestedRo],
      allowShell: true,
    });
    try {
      const info = parsePayload(await client.callTool({ name: "local_info", arguments: {} }));
      expect(info.readonlyRoots).toEqual([roRoot, nestedRo]);
      expect(parsePayload(await client.callTool({ name: "read_file", arguments: { path: join(roRoot, "readme.txt") } })).content).toContain("readonly line");
      expect(parsePayload(await client.callTool({ name: "list_directory", arguments: { path: roRoot } })).count).toBeGreaterThan(0);
      expect(parsePayload(await client.callTool({ name: "search_files", arguments: { path: roRoot, pattern: "readonly" } })).count).toBe(1);
      expect((await client.callTool({ name: "git_inspect", arguments: { path: roRoot, action: "status" } })).isError).not.toBe(true);

      const blockedCalls: Array<[string, Record<string, unknown>]> = [
        ["write_file", { path: join(roRoot, "new.txt"), content: "x" }],
        ["edit_file", { path: join(roRoot, "readme.txt"), target: "readonly", replacement: "mutated" }],
        ["trash_file", { path: join(roRoot, "readme.txt") }],
        ["move_file", { from: join(roRoot, "readme.txt"), to: join(rwRoot, "stolen.txt") }],
        ["move_file", { from: join(rwRoot, "src.txt"), to: join(nestedRo, "overwrite.txt") }],
        ["undo_file", { action: "restore", path: join(nestedRo, "pin.txt") }],
        ["run_command", { command: "pwd", cwd: roRoot }],
        ["start_process", { command: "pwd", cwd: nestedRo }],
        ["write_file", { path: join(nestedRo, "out.txt"), content: "blocked" }],
      ];
      for (const [name, args] of blockedCalls) {
        const res = await client.callTool({ name, arguments: args });
        expect(res.isError).toBe(true);
        expect(String(parsePayload(res).error)).toContain("read-only");
      }

      const allowed = await client.callTool({ name: "write_file", arguments: { path: join(nestedRw, "ok.txt"), content: "child writable\n" } });
      expect(allowed.isError).not.toBe(true);
      expect(readFileSync(join(nestedRw, "ok.txt"), "utf8")).toBe("child writable\n");
    } finally {
      await close();
    }
  });

  test("supports --no-shell move_file, trash_file, and cross-profile undo_file restoration", async () => {
    const ws = join(baseDir, "ws");
    mkdirSync(ws, { recursive: true });
    const alphaCfg = join(baseDir, "config-base", "profiles", "alpha");
    const betaCfg = join(baseDir, "config-base", "profiles", "beta");
    writeFileSync(join(ws, "existing.txt"), "keep\n", "utf8");

    const alpha = await openClient(alphaCfg, ws, { roots: [ws], allowShell: false });
    let moveDstId = "";
    let moveSrcId = "";
    try {
      await alpha.client.callTool({ name: "write_file", arguments: { path: "draft.txt", content: "important\n" } });
      const collide = await alpha.client.callTool({ name: "move_file", arguments: { from: "draft.txt", to: "existing.txt" } });
      expect(collide.isError).toBe(true);

      const moved = parsePayload(await alpha.client.callTool({ name: "move_file", arguments: { from: "draft.txt", to: "renamed.txt" } }));
      const dstReceipt = payloadSchema.parse(moved.receipt);
      const srcReceipt = payloadSchema.parse(moved.sourceReceipt);
      moveDstId = String(dstReceipt.operationId);
      moveSrcId = String(srcReceipt.operationId);
      expect(existsSync(join(ws, "draft.txt"))).toBe(false);
      expect(readFileSync(join(ws, "renamed.txt"), "utf8")).toBe("important\n");

      const trashed = parsePayload(await alpha.client.callTool({ name: "trash_file", arguments: { path: "renamed.txt" } }));
      expect(trashed.trashed).toBe(true);
      expect(existsSync(join(ws, "renamed.txt"))).toBe(false);
    } finally {
      await alpha.close();
    }

    const beta = await openClient(betaCfg, ws, { roots: [ws], allowShell: false });
    try {
      const listed = parsePayload(await beta.client.callTool({ name: "undo_file", arguments: { action: "list" } }));
      expect(listed.count).toBe(4);

      const restoredTrash = parsePayload(await beta.client.callTool({ name: "undo_file", arguments: { path: "renamed.txt" } }));
      expect(restoredTrash.action).toBe("restored_snapshot");
      expect(readFileSync(join(ws, "renamed.txt"), "utf8")).toBe("important\n");

      const alphaAgain = await openClient(alphaCfg, ws, { roots: [ws], allowShell: false });
      try {
        const afterCrossUndo = parsePayload(await alphaAgain.client.callTool({ name: "undo_file", arguments: { action: "list" } }));
        expect(afterCrossUndo.count).toBe(3);
      } finally { await alphaAgain.close(); }

      await beta.client.callTool({ name: "undo_file", arguments: { operationId: moveDstId } });
      await beta.client.callTool({ name: "undo_file", arguments: { operationId: moveSrcId } });
      expect(existsSync(join(ws, "renamed.txt"))).toBe(false);
      expect(readFileSync(join(ws, "draft.txt"), "utf8")).toBe("important\n");
    } finally {
      await beta.close();
    }
  });

  test.each([
    ["a new path", "moved.bin", false],
    ["a smaller file it replaced", "small.txt", true],
  ])("refuses to undo a move of a file too large to snapshot onto %s", async (_label, to, overwrite) => {
    const ws = join(baseDir, "ws");
    mkdirSync(ws, { recursive: true });
    const big = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61);
    writeFileSync(join(ws, "big.bin"), big);
    writeFileSync(join(ws, "small.txt"), "small\n", "utf8");
    const { client, close } = await openClient(join(baseDir, "cfg-big"), ws, { roots: [ws], allowShell: false });
    try {
      expect((await client.callTool({ name: "move_file", arguments: { from: "big.bin", to, overwrite } })).isError).not.toBe(true);
      const undo = await client.callTool({ name: "undo_file", arguments: { path: to } });
      expect(undo.isError).toBe(true);
      expect(readFileSync(join(ws, to)).equals(big)).toBe(true);
    } finally {
      await close();
    }
  });
});
