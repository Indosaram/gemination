import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { defaultConfig } from "../src/config.ts";
import { ProcessManager } from "../src/process-manager.ts";
import { AuditLogger } from "../src/security.ts";
import { createGeminationMcpServer, detectImageMime } from "../src/tools.ts";
import { ImageTicketStore } from "../src/image-tickets.ts";
import type { GeminationConfig } from "../src/types.ts";

// Minimal 1x1 valid PNG (67 bytes)
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=",
  "base64",
);
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const TINY_GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary");
const TINY_WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]);

let workspaceDir: string;
let configDir: string;
let processManager: ProcessManager;

async function connectTestClient(overrides: Partial<GeminationConfig> = {}) {
  const cfg: GeminationConfig = {
    ...defaultConfig(),
    roots: [realpathSync(workspaceDir)],
    ...overrides,
  };
  const mcpServer = createGeminationMcpServer({
    config: cfg,
    configDir,
    defaultCwd: cfg.roots[0]!,
    audit: new AuditLogger(configDir),
    processManager,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await Promise.allSettled([client.close(), mcpServer.close()]);
    },
  };
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "gemination-read-image-ws-"));
  configDir = mkdtempSync(join(tmpdir(), "gemination-read-image-cfg-"));
  processManager = new ProcessManager();
});

afterEach(() => {
  processManager.stopAll();
  rmSync(workspaceDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

describe("detectImageMime", () => {
  test("identifies PNG, JPEG, GIF, and WebP magic bytes", () => {
    expect(detectImageMime(TINY_PNG)).toBe("image/png");
    expect(detectImageMime(TINY_JPEG)).toBe("image/jpeg");
    expect(detectImageMime(TINY_GIF)).toBe("image/gif");
    expect(detectImageMime(TINY_WEBP)).toBe("image/webp");
    expect(detectImageMime(Buffer.from("hello world"))).toBeNull();
  });
});

describe("read_image MCP tool", () => {
  test("returns MCP ImageContent and JSON metadata for a valid PNG with shieldSecrets enabled", async () => {
    const imgPath = join(workspaceDir, "sample.png");
    writeFileSync(imgPath, TINY_PNG);

    const { client, close } = await connectTestClient({ shieldSecrets: true });
    try {
      const listed = await client.listTools();
      expect(listed.tools.some((t) => t.name === "read_image")).toBe(true);

      const res = await client.callTool({
        name: "read_image",
        arguments: { path: "sample.png" },
      });
      expect(res.isError).toBeFalsy();
      const content = res.content as Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
      expect(content.length).toBe(2);
      expect(content[0]?.type).toBe("image");
      expect(content[0]?.mimeType).toBe("image/png");
      expect(content[0]?.data).toBe(TINY_PNG.toString("base64"));

      expect(content[1]?.type).toBe("text");
      const meta = JSON.parse(content[1]?.text ?? "{}") as { path: string; mimeType: string; bytes: number };
      expect(meta.path).toBe(realpathSync(imgPath));
      expect(meta.mimeType).toBe("image/png");
      expect(meta.bytes).toBe(TINY_PNG.byteLength);
    } finally {
      await close();
    }
  });

  test("rejects non-image files", async () => {
    writeFileSync(join(workspaceDir, "not-an-image.png"), "just plain text");
    const { client, close } = await connectTestClient();
    try {
      const res = await client.callTool({
        name: "read_image",
        arguments: { path: "not-an-image.png" },
      });
      expect(res.isError).toBe(true);
    } finally {
      await close();
    }
  });

  test("rejects images larger than maxBytes", async () => {
    const bigPng = Buffer.concat([TINY_PNG, Buffer.alloc(4096)]);
    writeFileSync(join(workspaceDir, "big.png"), bigPng);
    const { client, close } = await connectTestClient();
    try {
      const res = await client.callTool({
        name: "read_image",
        arguments: { path: "big.png", maxBytes: 1024 },
      });
      expect(res.isError).toBe(true);
    } finally {
      await close();
    }
  });

  test("rejects paths outside allowed workspace roots including /tmp", async () => {
    const { client, close } = await connectTestClient();
    try {
      const res = await client.callTool({
        name: "read_image",
        arguments: { path: "../outside.png" },
      });
      expect(res.isError).toBe(true);

      const tmpRes = await client.callTool({
        name: "read_image",
        arguments: { path: "/tmp/test.png" },
      });
      expect(tmpRes.isError).toBe(true);
    } finally {
      await close();
    }
  });
});

describe("ImageTicketStore", () => {
  test("issues single-use tokens and rejects replay or expired tokens", async () => {
    const store = new ImageTicketStore();
    const { token } = store.issue(TINY_PNG, "image/png", 5_000);
    const first = store.consume(token);
    expect(first?.mimeType).toBe("image/png");
    expect(first?.data.equals(TINY_PNG)).toBe(true);
    // Single-use: second consume returns null
    expect(store.consume(token)).toBeNull();
    // Invalid token format returns null
    expect(store.consume("../bad")).toBeNull();
    // Expired ticket returns null
    const expired = store.issue(TINY_PNG, "image/png", -1);
    expect(store.consume(expired.token)).toBeNull();
  });
});
