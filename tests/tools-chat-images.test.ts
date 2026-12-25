import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  computeAsideTimeoutBudgetMs,
  extractViaAside,
  parseMarkedJson,
  type AsideReplRunner,
} from "../src/chat-image-aside.ts";
import { ASIDE_CHUNK_MARKER, ASIDE_DISCOVERY_MARKER, ASIDE_IMAGE_CHUNK_SIZE } from "../src/chat-image-scripts.ts";
import {
  assertLoopbackCdpUrl,
  decodeBase64Image,
  isTrustedGeminiImageUrl,
  normalizeGeminiConversationUrl,
  registerChatImagesTool,
  sanitizeImageFilename,
  sniffImageMagic,
  type ChatImageExtractor,
} from "../src/tools-chat-images.ts";
import { registerUndoTool } from "../src/tools-undo.ts";
import { createGeminationMcpServer } from "../src/tools.ts";
import { ProcessManager } from "../src/process-manager.ts";
import type { ToolContext } from "../src/types.ts";

// Minimal valid 1x1 PNG (67 bytes) and JPEG header fixture
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xd9,
]);

function makeTestContext(root: string, configDir: string, overrides: Partial<ToolContext["config"]> = {}): ToolContext {
  return {
    config: {
      port: 3847,
      host: "127.0.0.1",
      roots: [root],
      readonlyRoots: [],
      allowShell: true,
      allowWrite: true,
      shieldSecrets: true,
      keepAwake: false,
      extraRedirectHosts: [],
      commandTimeoutMs: 10_000,
      maxOutputBytes: 65_536,
      ...overrides,
    },
    configDir,
    defaultCwd: root,
    audit: {
      log: () => {},
    },
    processManager: new ProcessManager(),
  };
}

async function connectToolClient(ctx: ToolContext, extractor: ChatImageExtractor) {
  const server = new McpServer({ name: "gemination-test", version: "0.7.0" });
  const deps = {
    server,
    ctx,
    maxEditableBytes: 10 * 1024 * 1024,
    isProtectedGitMetadataPath: (absPath: string) => absPath.split(/[/\\]+/).includes(".git"),
    writeAnn: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    runTool: async (
      _name: string,
      _summary: string,
      fn: (auditReceipt: () => void) => Promise<CallToolResult> | CallToolResult,
    ) => {
      try {
        return await fn(() => {});
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }],
        };
      }
    },
    jsonResult: (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] }),
    errorResult: (message: string) => ({ isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }] }),
  };
  registerUndoTool(deps);
  registerChatImagesTool({ ...deps, extractor });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function parseToolJson(res: Awaited<ReturnType<Client["callTool"]>>) {
  const text = (res.content as Array<{ text?: string }>)[0]?.text ?? "";
  return JSON.parse(text);
}

describe("fetch_chat_images pure validators", () => {
  test("normalizes Gemini conversation IDs and URLs and rejects non-Gemini hosts", () => {
    expect(normalizeGeminiConversationUrl("c_523cecedc9bc8bff")).toBe("https://gemini.google.com/app/523cecedc9bc8bff");
    expect(normalizeGeminiConversationUrl("c_523cecedc9bc8bff", 1)).toBe("https://gemini.google.com/u/1/app/523cecedc9bc8bff");
    expect(normalizeGeminiConversationUrl("https://gemini.google.com/app/523cecedc9bc8bff", 2)).toBe(
      "https://gemini.google.com/u/2/app/523cecedc9bc8bff",
    );
    expect(normalizeGeminiConversationUrl("523cecedc9bc8bff")).toBe("https://gemini.google.com/app/523cecedc9bc8bff");
    expect(normalizeGeminiConversationUrl("https://gemini.google.com/app/c_523cecedc9bc8bff")).toBe(
      "https://gemini.google.com/app/523cecedc9bc8bff",
    );
    expect(normalizeGeminiConversationUrl("https://gemini.google.com/u/1/app/523cecedc9bc8bff")).toBe(
      "https://gemini.google.com/u/1/app/523cecedc9bc8bff",
    );
    expect(() => normalizeGeminiConversationUrl("https://evil.example.com/app/523cecedc9bc8bff")).toThrow();
    expect(() => normalizeGeminiConversationUrl("http://gemini.google.com/app/523cecedc9bc8bff")).toThrow();
    expect(() => normalizeGeminiConversationUrl("file:///etc/passwd")).toThrow();
    expect(() => normalizeGeminiConversationUrl("https://gemini.google.com/saved-info")).toThrow();
    expect(() => normalizeGeminiConversationUrl("https://gemini.google.com/app/523cecedc9bc8bff?x=1")).toThrow();
  });

  test("validates trusted Gemini image sources and blocks third-party URLs", () => {
    expect(isTrustedGeminiImageUrl("https://lh3.googleusercontent.com/gg-dl/sample")).toBe(true);
    expect(isTrustedGeminiImageUrl("blob:https://gemini.google.com/abc-123")).toBe(true);
    expect(isTrustedGeminiImageUrl(`data:image/png;base64,${TINY_PNG.toString("base64")}`)).toBe(true);
    expect(isTrustedGeminiImageUrl("https://evil.example.com/track.png")).toBe(false);
    expect(isTrustedGeminiImageUrl("https://lh3.googleusercontent.com/a/avatar")).toBe(false);
    expect(isTrustedGeminiImageUrl("blob:https://evil.example.com/abc-123")).toBe(false);
  });

  test("enforces loopback-only CDP URLs", () => {
    expect(assertLoopbackCdpUrl("http://127.0.0.1:9333/json/list")).toBe("http://127.0.0.1:9333");
    expect(assertLoopbackCdpUrl("http://localhost:9222")).toBe("http://localhost:9222");
    expect(() => assertLoopbackCdpUrl("http://169.254.169.254/latest")).toThrow();
    expect(() => assertLoopbackCdpUrl("https://example.com:9222")).toThrow();
  });

  test("sniffs PNG/JPEG/WebP/GIF magic bytes and rejects HTML/text payloads", () => {
    expect(sniffImageMagic(TINY_PNG)).toEqual({ mime: "image/png", ext: ".png" });
    expect(sniffImageMagic(TINY_JPEG)).toEqual({ mime: "image/jpeg", ext: ".jpg" });
    expect(sniffImageMagic(Buffer.from("<html><body>Sign in</body></html>"))).toBeNull();
    expect(() => decodeBase64Image(Buffer.from("<html>Sign in</html>").toString("base64"))).toThrow();
  });

  test("sanitizes filenames and blocks traversal or non-image extensions", () => {
    expect(sanitizeImageFilename("cover.jpg")).toBe("cover.jpg");
    expect(sanitizeImageFilename("scene1.png")).toBe("scene1.png");
    expect(() => sanitizeImageFilename("../escape.png")).toThrow();
    expect(() => sanitizeImageFilename("sub/cover.jpg")).toThrow();
    expect(() => sanitizeImageFilename("payload.sh")).toThrow();
    expect(() => sanitizeImageFilename(".hidden.png")).toThrow();
  });
});

describe("fetch_chat_images MCP tool end-to-end", () => {
  test("saves verified images with custom filenames, mirror_dirs, receipts, and undo restoration", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "gemination-chat-images-")));
    const root = join(base, "ws");
    const cfg = join(base, "cfg");
    mkdirSync(root, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    const pubDir = join(root, "public", "assets", "book");
    const hfDir = join(root, "hyperframes", "assets");
    mkdirSync(pubDir, { recursive: true });
    const placeholder = Buffer.from("OLD-PLACEHOLDER");
    writeFileSync(join(pubDir, "cover.jpg"), placeholder);

    const mockExtractor: ChatImageExtractor = async (opts) => ({
      transport: "aside",
      resolvedUrl: opts.conversationUrl,
      images: [
        {
          index: 0,
          alt: "cover",
          width: 1024,
          height: 1024,
          srcHost: "lh3.googleusercontent.com",
          base64: `data:image/jpeg;base64,${TINY_JPEG.toString("base64")}`,
        },
        {
          index: 1,
          alt: "scene1",
          width: 1024,
          height: 1024,
          srcHost: "lh3.googleusercontent.com",
          base64: `data:image/png;base64,${TINY_PNG.toString("base64")}`,
        },
      ],
    });

    const ctx = makeTestContext(root, cfg);
    const { client, close } = await connectToolClient(ctx, mockExtractor);
    try {
      // Dry run does not write files
      const dryRes = await client.callTool({
        name: "fetch_chat_images",
        arguments: {
          conversation_url: "c_523cecedc9bc8bff",
          output_dir: pubDir,
          dry_run: true,
        },
      });
      expect(dryRes.isError).not.toBe(true);
      const dryPayload = parseToolJson(dryRes);
      expect(dryPayload.dryRun).toBe(true);
      expect(dryPayload.count).toBe(2);
      expect(readFileSync(join(pubDir, "cover.jpg")).equals(placeholder)).toBe(true);

      // Real write with filenames and mirror_dirs
      const res = await client.callTool({
        name: "fetch_chat_images",
        arguments: {
          conversation_url: "c_523cecedc9bc8bff",
          output_dir: pubDir,
          mirror_dirs: [pubDir, hfDir, hfDir],
          filenames: ["cover.jpg", "scene1.png"],
        },
      });
      expect(res.isError).not.toBe(true);
      const payload = parseToolJson(res);
      expect(payload.savedCount).toBe(2);
      expect(payload.mirrorDirs).toEqual([realpathSync(hfDir)]);
      expect(readFileSync(join(pubDir, "cover.jpg")).equals(TINY_JPEG)).toBe(true);
      expect(readFileSync(join(hfDir, "cover.jpg")).equals(TINY_JPEG)).toBe(true);
      expect(readFileSync(join(pubDir, "scene1.png")).equals(TINY_PNG)).toBe(true);
      expect(readFileSync(join(hfDir, "scene1.png")).equals(TINY_PNG)).toBe(true);

      // Undo restores the overwritten placeholder on cover.jpg
      const undoRes = await client.callTool({
        name: "undo_file",
        arguments: { action: "restore", path: join(pubDir, "cover.jpg") },
      });
      expect(undoRes.isError).not.toBe(true);
      expect(readFileSync(join(pubDir, "cover.jpg")).equals(placeholder)).toBe(true);
    } finally {
      await close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("rejects --read-only writes, readonlyRoots, and path traversal outside roots", async () => {
    const base = mkdtempSync(join(tmpdir(), "gemination-chat-images-sec-"));
    const root = join(base, "ws");
    const roDir = join(root, "locked");
    const cfg = join(base, "cfg");
    mkdirSync(roDir, { recursive: true });
    mkdirSync(cfg, { recursive: true });

    const mockExtractor: ChatImageExtractor = async (opts) => ({
      transport: "cdp",
      resolvedUrl: opts.conversationUrl,
      images: [
        {
          index: 0,
          alt: "test",
          width: 512,
          height: 512,
          srcHost: "lh3.googleusercontent.com",
          base64: TINY_PNG.toString("base64"),
        },
      ],
    });

    // 1. --read-only mode
    const roCtx = makeTestContext(root, cfg, { allowWrite: false });
    const roSession = await connectToolClient(roCtx, mockExtractor);
    try {
      const blocked = await roSession.client.callTool({
        name: "fetch_chat_images",
        arguments: { conversation_url: "c_523cecedc9bc8bff", output_dir: root },
      });
      expect(blocked.isError).toBe(true);
    } finally {
      await roSession.close();
    }

    // 2. readonlyRoots & escape outside root
    const scopedCtx = makeTestContext(root, cfg, { readonlyRoots: [roDir] });
    const scopedSession = await connectToolClient(scopedCtx, mockExtractor);
    try {
      const blockedRo = await scopedSession.client.callTool({
        name: "fetch_chat_images",
        arguments: { conversation_url: "c_523cecedc9bc8bff", output_dir: roDir },
      });
      expect(blockedRo.isError).toBe(true);

      const blockedEscape = await scopedSession.client.callTool({
        name: "fetch_chat_images",
        arguments: { conversation_url: "c_523cecedc9bc8bff", output_dir: join(base, "outside") },
      });
      expect(blockedEscape.isError).toBe(true);
      expect(existsSync(join(base, "outside"))).toBe(false);
    } finally {
      await scopedSession.close();
    }

    // 3. --no-shell & remote HTTP callers cannot specify cdp_url or profile overrides
    const noShellCtx = makeTestContext(root, cfg, { allowShell: false });
    const noShellSession = await connectToolClient(noShellCtx, mockExtractor);
    try {
      const blockedCdp = await noShellSession.client.callTool({
        name: "fetch_chat_images",
        arguments: { conversation_url: "c_523cecedc9bc8bff", output_dir: root, source: "cdp", cdp_url: "http://127.0.0.1:9222" },
      });
      expect(blockedCdp.isError).toBe(true);
    } finally {
      await noShellSession.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("is registered in createServer tool list", async () => {
    const base = mkdtempSync(join(tmpdir(), "gemination-chat-images-reg-"));
    const root = join(base, "ws");
    const cfg = join(base, "cfg");
    mkdirSync(root, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    const ctx = makeTestContext(root, cfg);
    const server = createGeminationMcpServer(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "reg-test", version: "1.0.0" });
    await client.connect(clientTransport);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toContain("fetch_chat_images");
    } finally {
      await client.close();
      await server.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});

function buildLargeSyntheticPng(minBytes: number): Buffer {
  // Valid PNG magic + deterministic padding payload (>256 KB)
  const payloadLen = Math.max(minBytes, 270 * 1024);
  const padding = Buffer.alloc(payloadLen);
  for (let i = 0; i < payloadLen; i++) {
    padding[i] = (i * 31 + 17) & 0xff;
  }
  return Buffer.concat([TINY_PNG, padding]);
}

function createSandboxedAsideRunner(params: {
  readonly resolvedUrl: string;
  readonly items: ReadonlyArray<{ readonly src: string; readonly alt: string; readonly width: number; readonly height: number; readonly srcHost: string; readonly dataUrl: string | null }>;
  readonly disableWebCrypto?: boolean;
  readonly interceptOutput?: (title: string, output: string, callIndex: number) => string;
}) {
  const sandboxGlobal: Record<string, unknown> = params.disableWebCrypto ? {} : { crypto: globalThis.crypto };
  const emittedLines: string[] = [];
  const recordedTimeouts: number[] = [];
  let closedTabs = 0;
  let callIndex = 0;

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (...fnArgs: unknown[]) => Promise<void>;

  const makeTab = (url: string) => ({
    url,
    evaluate: async (_fn: unknown, arg?: unknown) => {
      if (typeof arg === "string") {
        const found = params.items.find((it) => it.src === arg);
        return found?.dataUrl ?? null;
      }
      if (arg && typeof arg === "object") {
        return {
          href: params.resolvedUrl,
          items: params.items.map(({ src, alt, width, height, srcHost }) => ({ src, alt, width, height, srcHost })),
        };
      }
      return params.resolvedUrl;
    },
  });

  const runner: AsideReplRunner = {
    connect: async () => {},
    runRepl: async (title, code, opts) => {
      recordedTimeouts.push(opts.timeout);
      const logs: string[] = [];
      const mockConsole = {
        log: (...args: unknown[]) => {
          const line = args.map((a) => String(a)).join(" ");
          logs.push(line);
          emittedLines.push(line);
        },
      };
      const openTab = async (url: string) => makeTab(url);
      const closeTab = async () => {
        closedTabs += 1;
      };
      const fn = new AsyncFunction("globalThis", "console", "openTab", "closeTab", "setTimeout", code);
      // Fast-forward timers in discovery settle loops so tests run in milliseconds
      const fastSetTimeout = (cb: () => void) => {
        cb();
        return 0;
      };
      await fn(sandboxGlobal, mockConsole, openTab, closeTab, fastSetTimeout);
      const rawOutput = logs.join("\n");
      const currentIdx = callIndex++;
      return params.interceptOutput ? params.interceptOutput(title, rawOutput, currentIdx) : rawOutput;
    },
    close: async () => {},
  };

  return { runner, sandboxGlobal, emittedLines, recordedTimeouts, getClosedTabs: () => closedTabs };
}

describe("extractViaAside chunked transfer, SHA-256 verification, and guarded JSON parsing", () => {
  test("reassembles >256 KB synthetic PNG base64 in 32-48 KB chunks with SHA-256 verification and cleans up globalThis.__geminationImgB64", async () => {
    const largePng = buildLargeSyntheticPng(280 * 1024);
    expect(largePng.byteLength).toBeGreaterThan(256 * 1024);
    const largeDataUrl = `data:image/png;base64,${largePng.toString("base64")}`;
    const expectedPngSha256 = createHash("sha256").update(largePng).digest("hex");

    // Verify both Web Crypto path and pure-JS SHA-256 fallback path
    for (const disableWebCrypto of [false, true]) {
      const sim = createSandboxedAsideRunner({
        resolvedUrl: "https://gemini.google.com/app/523cecedc9bc8bff",
        items: [
          {
            src: "https://lh3.googleusercontent.com/gg-dl/large-synthetic-png",
            alt: "Large AI generated scene",
            width: 1024,
            height: 1024,
            srcHost: "lh3.googleusercontent.com",
            dataUrl: largeDataUrl,
          },
        ],
        disableWebCrypto,
      });

      const result = await extractViaAside(
        {
          conversationUrl: "https://gemini.google.com/app/523cecedc9bc8bff",
          source: "aside",
          profile: "test-profile",
          onlyGenerated: true,
          limit: 10,
          minDimension: 256,
          waitMs: 5_000,
          dryRun: false,
        },
        {
          findAsideBinary: () => "/usr/local/bin/aside",
          createRunner: () => sim.runner,
        },
      );

      expect(result.transport).toBe("aside");
      expect(result.skipped).toBeUndefined();
      expect(result.images.length).toBe(1);
      expect(result.images[0]?.base64).toBe(largeDataUrl);

      // Verify decoded binary matches original >256 KB PNG byte-for-byte
      const decoded = decodeBase64Image(result.images[0]!.base64!);
      expect(decoded.byteLength).toBe(largePng.byteLength);
      expect(createHash("sha256").update(decoded).digest("hex")).toBe(expectedPngSha256);

      // Verify no single console.log line exceeded the 48 KB chunk envelope
      const chunkLines = sim.emittedLines.filter((l) => l.startsWith(ASIDE_CHUNK_MARKER));
      expect(chunkLines.length).toBeGreaterThanOrEqual(9);
      for (const line of chunkLines) {
        expect(line.length).toBeLessThanOrEqual(ASIDE_IMAGE_CHUNK_SIZE + 512);
      }

      // Verify globalThis.__geminationImgB64 and tab state were cleaned up in finally
      expect("__geminationImgB64" in sim.sandboxGlobal).toBe(false);
      expect(sim.getClosedTabs()).toBeGreaterThanOrEqual(1);

      // Verify timeout scaled upward after discovery and chunk count
      expect(sim.recordedTimeouts.length).toBeGreaterThanOrEqual(10);
      expect(sim.recordedTimeouts[sim.recordedTimeouts.length - 2]!).toBeGreaterThan(sim.recordedTimeouts[0]!);
    }
  });

  test("rejects SHA-256 mismatch cleanly into skipped while preserving valid images in the batch", async () => {
    const largePng = buildLargeSyntheticPng(265 * 1024);
    const largeDataUrl = `data:image/png;base64,${largePng.toString("base64")}`;
    const smallDataUrl = `data:image/png;base64,${TINY_PNG.toString("base64")}`;

    let tampered = false;
    const sim = createSandboxedAsideRunner({
      resolvedUrl: "https://gemini.google.com/app/523cecedc9bc8bff",
      items: [
        {
          src: "https://lh3.googleusercontent.com/gg-dl/corrupted-img",
          alt: "corrupted-image",
          width: 1024,
          height: 1024,
          srcHost: "lh3.googleusercontent.com",
          dataUrl: largeDataUrl,
        },
        {
          src: "https://lh3.googleusercontent.com/gg-dl/valid-img",
          alt: "valid-image",
          width: 512,
          height: 512,
          srcHost: "lh3.googleusercontent.com",
          dataUrl: smallDataUrl,
        },
      ],
      interceptOutput: (title, output) => {
        // Flip one character in chunk 2 of image 1 without breaking JSON or length
        if (!tampered && title === "Gemination Fetch Image 1 Chunk 2" && output.startsWith(ASIDE_CHUNK_MARKER)) {
          tampered = true;
          const payload = JSON.parse(output.slice(ASIDE_CHUNK_MARKER.length)) as {
            index: number;
            totalLen: number;
            offset: number;
            chunk: string;
            sha256: string;
          };
          const flippedChar = payload.chunk[0] === "A" ? "B" : "A";
          payload.chunk = flippedChar + payload.chunk.slice(1);
          return ASIDE_CHUNK_MARKER + JSON.stringify(payload);
        }
        return output;
      },
    });

    const result = await extractViaAside(
      {
        conversationUrl: "https://gemini.google.com/app/523cecedc9bc8bff",
        source: "aside",
        profile: "test-profile",
        onlyGenerated: true,
        limit: 10,
        minDimension: 256,
        waitMs: 5_000,
        dryRun: false,
      },
      {
        findAsideBinary: () => "/usr/local/bin/aside",
        createRunner: () => sim.runner,
      },
    );

    expect(tampered).toBe(true);
    expect(result.images.length).toBe(2);
    expect(result.images[0]?.base64).toBeUndefined();
    expect(result.images[0]?.skipReason).toContain("SHA-256 mismatch");
    expect(result.images[1]?.base64).toBe(smallDataUrl);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped?.[0]?.index).toBe(0);
    expect(result.skipped?.[0]?.alt).toBe("corrupted-image");
    expect(result.skipped?.[0]?.reason).toContain("SHA-256 mismatch");
    expect("__geminationImgB64" in sim.sandboxGlobal).toBe(false);
  });

  test("degrades truncated chunk and discovery JSON stdout lines into structured skipped diagnostics without uncaught SyntaxError", async () => {
    const smallDataUrl = `data:image/png;base64,${TINY_PNG.toString("base64")}`;

    // 1. Truncated chunk JSON on image 0; image 1 still succeeds
    const chunkSim = createSandboxedAsideRunner({
      resolvedUrl: "https://gemini.google.com/app/523cecedc9bc8bff",
      items: [
        {
          src: "https://lh3.googleusercontent.com/gg-dl/truncated-chunk",
          alt: "truncated-image",
          width: 1024,
          height: 1024,
          srcHost: "lh3.googleusercontent.com",
          dataUrl: smallDataUrl,
        },
        {
          src: "https://lh3.googleusercontent.com/gg-dl/good-img",
          alt: "good-image",
          width: 512,
          height: 512,
          srcHost: "lh3.googleusercontent.com",
          dataUrl: smallDataUrl,
        },
      ],
      interceptOutput: (title, output) => {
        if (title === "Gemination Fetch Image 1") {
          // Simulate stdout truncation mid-JSON string (unterminated string)
          return output.slice(0, Math.floor(output.length / 2));
        }
        return output;
      },
    });

    const chunkRes = await extractViaAside(
      {
        conversationUrl: "https://gemini.google.com/app/523cecedc9bc8bff",
        source: "aside",
        profile: "test-profile",
        onlyGenerated: true,
        limit: 10,
        minDimension: 256,
        waitMs: 5_000,
        dryRun: false,
      },
      {
        findAsideBinary: () => "/usr/local/bin/aside",
        createRunner: () => chunkSim.runner,
      },
    );

    expect(chunkRes.images.length).toBe(2);
    expect(chunkRes.images[0]?.base64).toBeUndefined();
    expect(chunkRes.images[1]?.base64).toBe(smallDataUrl);
    expect(chunkRes.skipped).toHaveLength(1);
    expect(chunkRes.skipped?.[0]?.index).toBe(0);
    expect(chunkRes.skipped?.[0]?.reason).toContain("JSON parse failed");
    expect(chunkRes.skipped?.[0]?.reason).toContain("payloadLen=");
    expect(chunkRes.skipped?.[0]?.reason).toContain("tail=");
    expect("__geminationImgB64" in chunkSim.sandboxGlobal).toBe(false);

    // 2. Truncated discovery JSON degrades cleanly to skipped without SyntaxError
    const discSim = createSandboxedAsideRunner({
      resolvedUrl: "https://gemini.google.com/app/523cecedc9bc8bff",
      items: [
        {
          src: "https://lh3.googleusercontent.com/gg-dl/img1",
          alt: "img1",
          width: 512,
          height: 512,
          srcHost: "lh3.googleusercontent.com",
          dataUrl: smallDataUrl,
        },
      ],
      interceptOutput: (title, output) => {
        if (title === "Gemination Discover Chat Images") {
          return `${ASIDE_DISCOVERY_MARKER}{"resolvedUrl":"https://gemini.google.com/app/523cecedc9bc8bff","images":[{"index":0,"alt":"unterminated`;
        }
        return output;
      },
    });

    const discRes = await extractViaAside(
      {
        conversationUrl: "https://gemini.google.com/app/523cecedc9bc8bff",
        source: "aside",
        profile: "test-profile",
        onlyGenerated: true,
        limit: 10,
        minDimension: 256,
        waitMs: 5_000,
        dryRun: false,
      },
      {
        findAsideBinary: () => "/usr/local/bin/aside",
        createRunner: () => discSim.runner,
      },
    );

    expect(discRes.images).toHaveLength(0);
    expect(discRes.skipped).toHaveLength(1);
    expect(discRes.skipped?.[0]?.index).toBe(-1);
    expect(discRes.skipped?.[0]?.reason).toContain("Aside discovery: JSON parse failed");
    expect(discRes.skipped?.[0]?.reason).toContain("payloadLen=");
    expect(discRes.skipped?.[0]?.reason).toContain("unterminated");
    expect(discSim.getClosedTabs()).toBeGreaterThanOrEqual(1);
    expect("__geminationImgB64" in discSim.sandboxGlobal).toBe(false);

    // 3. Direct parseMarkedJson sanity check for missing marker
    const missingMarker = parseMarkedJson("no marker here", ASIDE_CHUNK_MARKER, { parse: (v: unknown) => v } as never, "Test");
    expect(missingMarker.ok).toBe(false);
    if (!missingMarker.ok) {
      expect(missingMarker.reason).toContain("missing");
      expect(missingMarker.payloadLength).toBe("no marker here".length);
    }
  });

  test("scales AbortController timeout budget proportionally with image count and chunks", () => {
    const base = computeAsideTimeoutBudgetMs({ waitMs: 15_000 });
    const withImages = computeAsideTimeoutBudgetMs({ waitMs: 15_000, imageCount: 4 });
    const withChunks = computeAsideTimeoutBudgetMs({ waitMs: 15_000, imageCount: 4, totalChunks: 40 });
    const capped = computeAsideTimeoutBudgetMs({ waitMs: 60_000, imageCount: 50, totalChunks: 500 });

    expect(base).toBe(60_000);
    expect(withImages).toBeGreaterThan(base);
    expect(withChunks).toBeGreaterThan(withImages);
    expect(capped).toBe(600_000);
  });
});
