import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as z from "zod/v4";
import { version as PKG_VERSION } from "../package.json";
import { browserEnvironment } from "./aside-environment.ts";
import {
  ASIDE_CHUNK_MARKER,
  ASIDE_DISCOVERY_MARKER,
  ASIDE_IMAGE_CHUNK_SIZE,
  buildAsideCleanupCode,
  buildAsideDiscoveryCode,
  buildAsideReadImageChunkCode,
  buildAsideReadOneImageCode,
} from "./chat-image-scripts.ts";
import {
  isValidAsideProfileId,
  MAX_CHAT_IMAGE_BYTES,
  type ChatImageExtractorOptions,
  type ExtractedChatImage,
  type SkippedChatImage,
} from "./chat-image-validation.ts";
import { SecurityError } from "./security.ts";

const ASIDE_BASE_TIMEOUT_MS = 45_000;
const ASIDE_MIN_TIMEOUT_MS = 60_000;
const ASIDE_PER_IMAGE_TIMEOUT_MS = 15_000;
const ASIDE_PER_CHUNK_TIMEOUT_MS = 3_000;
const ASIDE_MAX_TIMEOUT_MS = 600_000;
const ASIDE_CLEANUP_TIMEOUT_MS = 5_000;
const MARKER_TAIL_PREVIEW_CHARS = 120;
const MAX_BASE64_TRANSFER_CHARS = Math.ceil((MAX_CHAT_IMAGE_BYTES * 4) / 3) + 512;
const SHA256_HEX_RE = /^[a-fA-F0-9]{64}$/;

const replSchema = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  isError: z.boolean().optional(),
});

const discoveryPayloadSchema = z.object({
  resolvedUrl: z.string(),
  images: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      alt: z.string(),
      width: z.number().int().nonnegative(),
      height: z.number().int().nonnegative(),
      srcHost: z.string(),
    }),
  ),
});

const chunkPayloadSchema = z.object({
  index: z.number().int().nonnegative(),
  totalLen: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  chunk: z.string(),
  sha256: z.string().nullable(),
});

export interface AsideReplRunner {
  connect(options: { signal: AbortSignal; timeout: number }): Promise<void>;
  runRepl(title: string, code: string, options: { signal: AbortSignal; timeout: number }): Promise<string>;
  close(): Promise<void>;
}

export interface AsideExtractorDeps {
  readonly chunkSize?: number;
  readonly createRunner?: (profile: string, asideBin: string) => AsideReplRunner;
  readonly findAsideBinary?: () => string | null;
  readonly discoverConnectedAsideProfile?: (asideBin: string) => string | null;
}

export type MarkedJsonParseResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly payloadLength: number;
      readonly markerTail: string;
    };

export function computeAsideTimeoutBudgetMs(params: {
  readonly waitMs: number;
  readonly imageCount?: number;
  readonly totalChunks?: number;
}): number {
  const base = Math.max(params.waitMs + ASIDE_BASE_TIMEOUT_MS, ASIDE_MIN_TIMEOUT_MS);
  const imageBudget = Math.max(0, Math.floor(params.imageCount ?? 0)) * ASIDE_PER_IMAGE_TIMEOUT_MS;
  const chunkBudget = Math.max(0, Math.floor(params.totalChunks ?? 0)) * ASIDE_PER_CHUNK_TIMEOUT_MS;
  return Math.min(base + imageBudget + chunkBudget, ASIDE_MAX_TIMEOUT_MS);
}

export function parseMarkedJson<T>(
  rawText: string,
  marker: string,
  schema: z.ZodType<T>,
  contextLabel: string,
): MarkedJsonParseResult<T> {
  const markerIdx = rawText.lastIndexOf(marker);
  if (markerIdx === -1) {
    const tail = rawText.slice(-MARKER_TAIL_PREVIEW_CHARS);
    return {
      ok: false,
      reason: `${contextLabel}: marker ${marker} missing (payloadLen=${rawText.length}, tail=${JSON.stringify(tail)})`,
      payloadLength: rawText.length,
      markerTail: tail,
    };
  }
  const jsonLine = rawText.slice(markerIdx + marker.length).split(/\r?\n/, 1)[0] ?? "";
  const tail = jsonLine.slice(-MARKER_TAIL_PREVIEW_CHARS);
  try {
    const parsed = JSON.parse(jsonLine);
    const validated = schema.parse(parsed);
    return { ok: true, data: validated };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reason: `${contextLabel}: JSON parse failed (${message}); payloadLen=${jsonLine.length}, tail=${JSON.stringify(tail)}`,
      payloadLength: jsonLine.length,
      markerTail: tail,
    };
  }
}

export function findAsideBinary(): string | null {
  const envBin = process.env.GEMINATION_ASIDE_BIN?.trim();
  if (envBin) {
    const resolved = Bun.which(envBin);
    if (resolved) return resolved;
  }
  const fromPath = Bun.which("aside");
  if (fromPath) return fromPath;
  const home = process.env.HOME;
  if (home) {
    const resolved = Bun.which(join(home, ".local", "bin", "aside"));
    if (resolved) return resolved;
  }
  return null;
}

export function discoverConnectedAsideProfile(asideBin: string): string | null {
  const res = spawnSync(asideBin, ["host", "profiles"], {
    encoding: "utf8",
    timeout: 10_000,
    env: browserEnvironment(),
  });
  if (res.status !== 0 || !res.stdout) return null;
  for (const line of res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(1)) {
    const cols = line.split(/\t+|\s{2,}/).map((c) => c.trim());
    const id = cols[0];
    const status = (cols[cols.length - 1] ?? "").toLowerCase();
    if (id && status === "connected" && isValidAsideProfileId(id)) {
      return id;
    }
  }
  return null;
}

function createDefaultAsideRunner(profile: string, asideBin: string): AsideReplRunner {
  const transport = new StdioClientTransport({
    command: asideBin,
    args: ["mcp", "--host", "local", "--profile", profile],
    env: browserEnvironment(),
    stderr: "ignore",
  });
  const client = new Client({ name: "gemination", version: PKG_VERSION });
  return {
    connect: async (opts) => {
      await client.connect(transport, opts);
    },
    runRepl: async (title, code, opts) => {
      const raw = await client.callTool(
        { name: "repl", arguments: { title, code, profile_id: profile } },
        undefined,
        opts,
      );
      const parsed = replSchema.parse(raw);
      const fullText = parsed.content
        .filter((item) => item.type === "text" && typeof item.text === "string")
        .map((item) => item.text ?? "")
        .join("\n");
      if (parsed.isError) {
        throw new Error(`Aside extraction failed: ${fullText.slice(0, 400)}`);
      }
      return fullText;
    },
    close: async () => {
      await client.close();
    },
  };
}

export async function extractViaAside(
  options: ChatImageExtractorOptions,
  deps?: AsideExtractorDeps,
): Promise<{
  readonly transport: "aside";
  readonly resolvedUrl: string;
  readonly images: readonly ExtractedChatImage[];
  readonly skipped?: readonly SkippedChatImage[];
}> {
  const findBin = deps?.findAsideBinary ?? findAsideBinary;
  const discoverProfile = deps?.discoverConnectedAsideProfile ?? discoverConnectedAsideProfile;
  const createRunner = deps?.createRunner ?? createDefaultAsideRunner;
  const chunkSize = Math.max(1024, Math.floor(deps?.chunkSize ?? ASIDE_IMAGE_CHUNK_SIZE));

  const asideBin = findBin();
  if (!asideBin) {
    throw new Error("Aside CLI not found. Install Aside or pass source='cdp' with a loopback cdp_url.");
  }
  const profile = options.profile?.trim() || process.env.GEMINATION_ASIDE_PROFILE?.trim() || discoverProfile(asideBin);
  if (!profile) {
    throw new Error("No connected Aside profile found. Open Aside or pass an explicit profile ID.");
  }
  if (!isValidAsideProfileId(profile)) {
    throw new SecurityError(`Invalid Aside profile ID: ${profile}`);
  }

  const stateKey = `__geminationImg_${randomUUID()}`;
  const runner = createRunner(profile, asideBin);

  const startedAt = Date.now();
  let currentBudgetMs = computeAsideTimeoutBudgetMs({ waitMs: options.waitMs });
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleAbortTimer = (newBudgetMs: number): void => {
    if (controller.signal.aborted) return;
    currentBudgetMs = Math.max(currentBudgetMs, newBudgetMs);
    if (timer) clearTimeout(timer);
    const remainingMs = Math.max(1, startedAt + currentBudgetMs - Date.now());
    timer = setTimeout(() => {
      controller.abort(new Error(`Aside image extraction timed out after ${currentBudgetMs}ms`));
    }, remainingMs);
  };
  scheduleAbortTimer(currentBudgetMs);

  const remainingTimeoutMs = (): number => Math.max(5_000, startedAt + currentBudgetMs - Date.now());
  const runRepl = async (title: string, code: string): Promise<string> =>
    await runner.runRepl(title, code, { signal: controller.signal, timeout: remainingTimeoutMs() });

  let needsCleanup = false;
  const skipped: SkippedChatImage[] = [];

  try {
    await runner.connect({ signal: controller.signal, timeout: 15_000 });
    needsCleanup = true;
    const discoveryText = await runRepl("Gemination Discover Chat Images", buildAsideDiscoveryCode(options, stateKey));
    const discoveredResult = parseMarkedJson(
      discoveryText,
      ASIDE_DISCOVERY_MARKER,
      discoveryPayloadSchema,
      "Aside discovery",
    );
    if (!discoveredResult.ok) {
      skipped.push({ index: -1, alt: "", reason: discoveredResult.reason });
      return {
        transport: "aside",
        resolvedUrl: options.conversationUrl,
        images: [],
        skipped,
      };
    }

    const discovered = discoveredResult.data;
    if (options.dryRun || discovered.images.length === 0) {
      needsCleanup = false;
      return { transport: "aside", resolvedUrl: discovered.resolvedUrl, images: discovered.images };
    }

    scheduleAbortTimer(
      computeAsideTimeoutBudgetMs({
        waitMs: options.waitMs,
        imageCount: discovered.images.length,
      }),
    );

    let knownTotalChunks = 0;
    const images: ExtractedChatImage[] = [];

    for (const meta of discovered.images) {
      const firstText = await runRepl(
        `Gemination Fetch Image ${meta.index + 1}`,
        buildAsideReadOneImageCode(meta.index, stateKey, chunkSize),
      );
      const firstParsed = parseMarkedJson(
        firstText,
        ASIDE_CHUNK_MARKER,
        chunkPayloadSchema,
        `Aside image #${meta.index} chunk offset=0`,
      );
      if (!firstParsed.ok) {
        skipped.push({ index: meta.index, alt: meta.alt, reason: firstParsed.reason });
        images.push({ ...meta, skipReason: firstParsed.reason });
        continue;
      }

      const first = firstParsed.data;
      if (first.totalLen === 0) {
        const reason = "Image bytes could not be fetched from browser session";
        skipped.push({ index: meta.index, alt: meta.alt, reason });
        images.push({ ...meta, skipReason: reason });
        continue;
      }
      if (first.offset !== 0 || first.chunk.length === 0) {
        const reason = `Aside image #${meta.index} invalid initial chunk (offset=${first.offset}, chunkLen=${first.chunk.length}, totalLen=${first.totalLen})`;
        skipped.push({ index: meta.index, alt: meta.alt, reason });
        images.push({ ...meta, skipReason: reason });
        continue;
      }
      if (first.totalLen > MAX_BASE64_TRANSFER_CHARS) {
        const reason = `Aside image #${meta.index} base64 payload exceeds maximum transfer size (${first.totalLen} > ${MAX_BASE64_TRANSFER_CHARS} chars)`;
        skipped.push({ index: meta.index, alt: meta.alt, reason });
        images.push({ ...meta, skipReason: reason });
        continue;
      }
      if (!first.sha256 || !SHA256_HEX_RE.test(first.sha256)) {
        const reason = `Aside image #${meta.index} missing or invalid SHA-256 digest`;
        skipped.push({ index: meta.index, alt: meta.alt, reason });
        images.push({ ...meta, skipReason: reason });
        continue;
      }

      const expectedSha256 = first.sha256.toLowerCase();
      const imageChunks = Math.ceil(first.totalLen / chunkSize);
      knownTotalChunks += imageChunks;
      scheduleAbortTimer(
        computeAsideTimeoutBudgetMs({
          waitMs: options.waitMs,
          imageCount: discovered.images.length,
          totalChunks: knownTotalChunks,
        }),
      );

      const parts: string[] = [first.chunk];
      let receivedLen = first.chunk.length;
      let chunkError: string | null = null;
      const maxChunks = imageChunks + 2;
      let chunkCount = 1;

      while (receivedLen < first.totalLen) {
        if (chunkCount >= maxChunks) {
          chunkError = `Aside image #${meta.index} exceeded max chunk count (${maxChunks}) at offset=${receivedLen}/${first.totalLen}`;
          break;
        }
        const nextText = await runRepl(
          `Gemination Fetch Image ${meta.index + 1} Chunk ${chunkCount + 1}`,
          buildAsideReadImageChunkCode(meta.index, stateKey, receivedLen, chunkSize),
        );
        const nextParsed = parseMarkedJson(
          nextText,
          ASIDE_CHUNK_MARKER,
          chunkPayloadSchema,
          `Aside image #${meta.index} chunk offset=${receivedLen}`,
        );
        if (!nextParsed.ok) {
          chunkError = nextParsed.reason;
          break;
        }
        const nextChunk = nextParsed.data;
        if (nextChunk.offset !== receivedLen || nextChunk.totalLen !== first.totalLen) {
          chunkError = `Aside image #${meta.index} chunk framing mismatch (expected offset=${receivedLen}, totalLen=${first.totalLen}; got offset=${nextChunk.offset}, totalLen=${nextChunk.totalLen})`;
          break;
        }
        if (nextChunk.chunk.length === 0) {
          chunkError = `Aside image #${meta.index} returned empty chunk at offset=${receivedLen}/${first.totalLen}`;
          break;
        }
        if (nextChunk.sha256 && nextChunk.sha256.toLowerCase() !== expectedSha256) {
          chunkError = `Aside image #${meta.index} SHA-256 header changed mid-stream (expected ${expectedSha256}, got ${nextChunk.sha256})`;
          break;
        }
        parts.push(nextChunk.chunk);
        receivedLen += nextChunk.chunk.length;
        chunkCount += 1;
      }

      if (chunkError) {
        skipped.push({ index: meta.index, alt: meta.alt, reason: chunkError });
        images.push({ ...meta, skipReason: chunkError });
        continue;
      }

      const reassembled = parts.join("");
      if (reassembled.length !== first.totalLen) {
        const reason = `Aside image #${meta.index} reassembled length mismatch (expected ${first.totalLen}, got ${reassembled.length})`;
        skipped.push({ index: meta.index, alt: meta.alt, reason });
        images.push({ ...meta, skipReason: reason });
        continue;
      }

      const actualSha256 = createHash("sha256").update(reassembled, "utf8").digest("hex");
      if (actualSha256 !== expectedSha256) {
        const reason = `Aside image #${meta.index} SHA-256 mismatch (expected ${expectedSha256}, got ${actualSha256}, len=${reassembled.length})`;
        skipped.push({ index: meta.index, alt: meta.alt, reason });
        images.push({ ...meta, skipReason: reason });
        continue;
      }

      images.push({ ...meta, base64: reassembled });
    }

    return {
      transport: "aside",
      resolvedUrl: discovered.resolvedUrl,
      images,
      ...(skipped.length > 0 ? { skipped } : {}),
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (needsCleanup) {
      await runner
        .runRepl("Gemination Cleanup Chat Image Tab", buildAsideCleanupCode(stateKey), {
          signal: AbortSignal.timeout(ASIDE_CLEANUP_TIMEOUT_MS),
          timeout: ASIDE_CLEANUP_TIMEOUT_MS,
        })
        .catch(() => {});
    }
    await runner.close().catch(() => {});
  }
}
