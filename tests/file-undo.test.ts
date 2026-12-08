import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as z from "zod/v4";
import { canonicalizePath } from "../src/canonical-path.ts";
import { defaultConfig } from "../src/config.ts";
import { sha256 } from "../src/file-receipts.ts";
import { captureFileSnapshot, getSnapshotDir, readFileSnapshot } from "../src/file-undo.ts";
import { ProcessManager } from "../src/process-manager.ts";
import { AuditLogger } from "../src/security.ts";
import { createGeminationMcpServer } from "../src/tools.ts";
import type { GeminationConfig } from "../src/types.ts";

let workspaceDir: string;
let configDir: string;
let processManager: ProcessManager;

const contentItemSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
});
const jsonObjectSchema = z.record(z.string(), z.unknown());

function parseToolPayload(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const items = z.array(contentItemSchema).parse(result.content);
  const firstText = items[0]?.text ?? "{}";
  return jsonObjectSchema.parse(JSON.parse(firstText));
}

async function connectClient(overrides: Partial<GeminationConfig> = {}) {
  const cfg: GeminationConfig = {
    ...defaultConfig(),
    roots: [canonicalizePath(workspaceDir)],
    ...overrides,
  };
  const mcpServer = createGeminationMcpServer({
    config: cfg,
    configDir,
    defaultCwd: cfg.roots[0] ?? workspaceDir,
    audit: new AuditLogger(configDir),
    processManager,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "undo-test-client", version: "1.0.0" });
  await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await Promise.allSettled([client.close(), mcpServer.close()]);
    },
  };
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "gemination-undo-ws-"));
  configDir = mkdtempSync(join(tmpdir(), "gemination-undo-cfg-"));
  processManager = new ProcessManager();
});

afterEach(() => {
  processManager.stopAll();
  rmSync(workspaceDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

describe("undo_file and recovery hints", () => {
  test("restores pre-mutation snapshot on write_file overwrite and edit_file, keeping workspace clean", async () => {
    const filePath = join(workspaceDir, "app.ts");
    writeFileSync(filePath, "export const v = 1;\n", "utf8");
    const { client, close } = await connectClient();
    try {
      await client.callTool({ name: "edit_file", arguments: { path: "app.ts", target: "v = 1", replacement: "v = 2" } });
      expect(readFileSync(filePath, "utf8")).toBe("export const v = 2;\n");

      const listed = parseToolPayload(
        await client.callTool({ name: "undo_file", arguments: { action: "list", path: "app.ts" } }),
      );
      expect(listed.count).toBe(1);

      const undone = parseToolPayload(
        await client.callTool({ name: "undo_file", arguments: { action: "restore", path: "app.ts" } }),
      );
      expect(undone.action).toBe("restored_snapshot");
      expect(undone.restored).toBe(true);
      expect(readFileSync(filePath, "utf8")).toBe("export const v = 1;\n");
      expect(existsSync(join(workspaceDir, "file-snapshots"))).toBe(false);
      expect(existsSync(getSnapshotDir(configDir))).toBe(true);

      await client.callTool({ name: "write_file", arguments: { path: "app.ts", content: "replaced\n" } });
      expect(readFileSync(filePath, "utf8")).toBe("replaced\n");
      await client.callTool({ name: "undo_file", arguments: { path: "app.ts" } });
      expect(readFileSync(filePath, "utf8")).toBe("export const v = 1;\n");
    } finally {
      await close();
    }
  });

  test("deletes created file on multi-step backward undo and blocks post-receipt symlink swaps", async () => {
    const { client, close } = await connectClient();
    try {
      const chainPath = join(workspaceDir, "chain.txt");
      await client.callTool({ name: "write_file", arguments: { path: "chain.txt", content: "v1\n" } });
      await client.callTool({ name: "edit_file", arguments: { path: "chain.txt", target: "v1", replacement: "v2" } });
      expect(readFileSync(chainPath, "utf8")).toBe("v2\n");

      const firstUndo = parseToolPayload(await client.callTool({ name: "undo_file", arguments: { path: "chain.txt" } }));
      expect(firstUndo.action).toBe("restored_snapshot");
      expect(readFileSync(chainPath, "utf8")).toBe("v1\n");

      const secondUndo = parseToolPayload(await client.callTool({ name: "undo_file", arguments: { path: "chain.txt" } }));
      expect(secondUndo.action).toBe("deleted_created_file");
      expect(secondUndo.restored).toBe(true);
      expect(existsSync(chainPath)).toBe(false);

      const listAfter = parseToolPayload(await client.callTool({ name: "undo_file", arguments: { action: "list", path: "chain.txt" } }));
      expect(listAfter.count).toBe(0);

      const forcePath = join(workspaceDir, "force-chain.txt");
      await client.callTool({ name: "write_file", arguments: { path: "force-chain.txt", content: "a\n" } });
      await client.callTool({ name: "edit_file", arguments: { path: "force-chain.txt", target: "a", replacement: "b" } });
      writeFileSync(forcePath, "a\n", "utf8");
      const noopUndo = parseToolPayload(await client.callTool({ name: "undo_file", arguments: { path: "force-chain.txt", force: true } }));
      expect(noopUndo.restored).toBe(true);
      const delUndo = parseToolPayload(await client.callTool({ name: "undo_file", arguments: { path: "force-chain.txt" } }));
      expect(delUndo.action).toBe("deleted_created_file");
      expect(existsSync(forcePath)).toBe(false);

      mkdirSync(join(workspaceDir, "swapdir"), { recursive: true });
      mkdirSync(join(workspaceDir, "realdir"), { recursive: true });
      writeFileSync(join(workspaceDir, "realdir", "victim.txt"), "keep\n", "utf8");
      const swapWrite = parseToolPayload(await client.callTool({ name: "write_file", arguments: { path: "swapdir/victim.txt", content: "temp\n" } }));
      const swapReceipt = jsonObjectSchema.parse(swapWrite.receipt);
      const swapOpId = String(swapReceipt.operationId);
      rmSync(join(workspaceDir, "swapdir"), { recursive: true, force: true });
      symlinkSync(join(workspaceDir, "realdir"), join(workspaceDir, "swapdir"), process.platform === "win32" ? "junction" : "dir");

      const swapped = await client.callTool({ name: "undo_file", arguments: { operationId: swapOpId, force: true } });
      expect(swapped.isError).toBe(true);
      expect(readFileSync(join(workspaceDir, "realdir", "victim.txt"), "utf8")).toBe("keep\n");
    } finally {
      await close();
    }
  });

  test("refuses restore on post-receipt external edit unless force is true", async () => {
    const filePath = join(workspaceDir, "notes.txt");
    writeFileSync(filePath, "before\n", "utf8");
    const { client, close } = await connectClient();
    try {
      await client.callTool({ name: "write_file", arguments: { path: "notes.txt", content: "agent-edit\n" } });
      writeFileSync(filePath, "manual-edit\n", "utf8");

      const conflict = await client.callTool({ name: "undo_file", arguments: { path: "notes.txt" } });
      expect(conflict.isError).toBe(true);
      expect(readFileSync(filePath, "utf8")).toBe("manual-edit\n");

      const forced = await client.callTool({ name: "undo_file", arguments: { path: "notes.txt", force: true } });
      expect(forced.isError).not.toBe(true);
      expect(readFileSync(filePath, "utf8")).toBe("before\n");
    } finally {
      await close();
    }
  });

  test("enforces read-only, outside-root, and no-shell .git protections on undo_file", async () => {
    writeFileSync(join(workspaceDir, "guarded.txt"), "one\n", "utf8");
    const writable = await connectClient({ allowShell: true });
    try {
      await writable.client.callTool({ name: "write_file", arguments: { path: "guarded.txt", content: "two\n" } });
    } finally {
      await writable.close();
    }

    const readOnly = await connectClient({ allowWrite: false });
    try {
      const roRes = await readOnly.client.callTool({ name: "undo_file", arguments: { path: "guarded.txt" } });
      expect(roRes.isError).toBe(true);
      expect(String(parseToolPayload(roRes).error)).toContain("read-only");

      const outsideRes = await readOnly.client.callTool({
        name: "undo_file",
        arguments: { action: "list", path: "../outside.txt" },
      });
      expect(outsideRes.isError).toBe(true);
    } finally {
      await readOnly.close();
    }

    mkdirSync(join(workspaceDir, ".git"), { recursive: true });
    const noShell = await connectClient({ allowShell: false });
    try {
      const gitRes = await noShell.client.callTool({ name: "undo_file", arguments: { path: ".git/config" } });
      expect(gitRes.isError).toBe(true);
      expect(String(parseToolPayload(gitRes).error)).toContain("Git");
    } finally { await noShell.close(); }
  });

  test("includes recoveryHint when run_command hits timeout and prunes old snapshots past 128 blobs", async () => {
    const file = join(workspaceDir, "prune.txt");
    const digests: string[] = [];
    for (let i = 0; i < 130; i += 1) {
      const buf = Buffer.from(`snap-${i}`);
      const hex = sha256(buf);
      digests.push(hex);
      writeFileSync(file, buf);
      expect(captureFileSnapshot(configDir, file, hex, buf)).toBe(true);
    }
    expect(readdirSync(getSnapshotDir(configDir)).length).toBe(128);
    expect(readFileSnapshot(configDir, digests[129] ?? "")?.toString("utf8")).toBe("snap-129");

    writeFileSync(join(workspaceDir, "_hang.mjs"), "setTimeout(() => {}, 5000);", "utf8");
    const { client, close } = await connectClient();
    try {
      const res = await client.callTool({ name: "run_command", arguments: { command: "bun _hang.mjs", timeoutMs: 500 } });
      const payload = parseToolPayload(res);
      expect(payload.timedOut).toBe(true);
      expect(String(payload.recoveryHint)).toContain("start_process");
    } finally { await close(); }
  });
});
