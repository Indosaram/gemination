import * as z from "zod/v4";
import { defaultChatImageExtractor } from "./chat-image-extractor.ts";
import { saveExtractedChatImages } from "./chat-image-store.ts";
import {
  assertLoopbackCdpUrl,
  decodeBase64Image,
  isTrustedGeminiImageUrl,
  MAX_CHAT_IMAGE_BYTES,
  normalizeGeminiConversationUrl,
  sanitizeImageFilename,
  sniffImageMagic,
  type ChatImageExtractor,
  type ChatImageExtractorOptions,
  type DetectedImageFormat,
  type ExtractedChatImage,
  type SkippedChatImage,
} from "./chat-image-validation.ts";
import { resolveSafePath, SecurityError } from "./security.ts";
import type { UndoToolDeps } from "./tools-undo.ts";

export {
  assertLoopbackCdpUrl,
  decodeBase64Image,
  isTrustedGeminiImageUrl,
  MAX_CHAT_IMAGE_BYTES,
  normalizeGeminiConversationUrl,
  sanitizeImageFilename,
  sniffImageMagic,
  type ChatImageExtractor,
  type ChatImageExtractorOptions,
  type DetectedImageFormat,
  type ExtractedChatImage,
  type SkippedChatImage,
};

export interface ChatImagesToolDeps extends UndoToolDeps {
  readonly extractor?: ChatImageExtractor;
}

export function registerChatImagesTool(deps: ChatImagesToolDeps): void {
  const { server, ctx, maxEditableBytes, isProtectedGitMetadataPath, writeAnn, runTool, jsonResult, errorResult } = deps;
  const extractor = deps.extractor ?? defaultChatImageExtractor;

  server.registerTool(
    "fetch_chat_images",
    {
      description:
        "Fetch generated images from a Gemini Web conversation via local Aside or loopback Chromium CDP and save verified image binaries directly into writable workspace directories (with optional mirror_dirs and undo snapshots).",
      inputSchema: {
        conversation_url: z
          .string()
          .min(1)
          .describe("Gemini Web conversation URL (https://gemini.google.com/app/...) or conversation ID (e.g. c_523cecedc9bc8bff)."),
        output_dir: z.string().min(1).describe("Target directory inside a writable workspace root."),
        filenames: z
          .array(z.string().min(1))
          .max(50)
          .optional()
          .describe("Optional exact image filenames (e.g. ['cover.jpg', 'scene1.jpg']) mapped in order to fetched images."),
        mirror_dirs: z
          .array(z.string().min(1))
          .max(10)
          .optional()
          .describe("Optional additional writable workspace directories to copy each saved image into."),
        source: z.enum(["auto", "aside", "cdp"]).optional().default("auto"),
        profile: z.string().min(1).optional().describe("Optional Aside browser profile ID."),
        cdp_url: z.string().min(1).optional().describe("Optional loopback Chromium CDP HTTP endpoint (e.g. http://127.0.0.1:9222)."),
        account_index: z
          .number()
          .int()
          .min(0)
          .max(9)
          .optional()
          .describe("Optional Google multi-account index (/u/<n>); when omitted, auto-probes /u/0..4 if redirected."),
        only_generated: z
          .boolean()
          .optional()
          .default(true)
          .describe("When true, filter out search thumbnails/UI icons and keep only Gemini-generated images."),
        limit: z.number().int().min(1).max(50).optional().default(20),
        min_dimension: z.number().int().min(32).max(4096).optional().default(256),
        wait_ms: z.number().int().min(500).max(60_000).optional().default(15_000),
        overwrite: z.boolean().optional().default(true),
        dry_run: z.boolean().optional().default(false),
      },
      annotations: writeAnn,
    },
    ({
      conversation_url,
      output_dir,
      filenames,
      mirror_dirs,
      source,
      profile,
      cdp_url,
      account_index,
      only_generated,
      limit,
      min_dimension,
      wait_ms,
      overwrite,
      dry_run,
    }) =>
      runTool("fetch_chat_images", `fetch_chat_images ${conversation_url} -> ${output_dir}`, async (auditReceipt) => {
        if (!dry_run && !ctx.config.allowWrite) {
          throw new SecurityError("Filesystem writes are disabled (--read-only mode)");
        }
        if ((Boolean(ctx.authInfo) || !ctx.config.allowShell) && (cdp_url !== undefined || profile !== undefined)) {
          throw new SecurityError("Custom cdp_url and profile overrides require local shell-enabled stdio access");
        }
        const normalizedUrl = normalizeGeminiConversationUrl(conversation_url, account_index);
        const normalizedCdpUrl = cdp_url ? assertLoopbackCdpUrl(cdp_url) : undefined;
        const sanitizedNames = filenames?.map((name) => sanitizeImageFilename(name));

        const resolveDir = (dir: string): string => {
          const resolved = resolveSafePath(dir, ctx.config.roots, ctx.defaultCwd, {
            allowMissingLeaf: true,
            readonlyRoots: ctx.config.readonlyRoots,
            requireWrite: !dry_run,
            configDir: ctx.configDir,
          });
          if (!dry_run && !ctx.config.allowShell && isProtectedGitMetadataPath(resolved)) {
            throw new SecurityError("Writing inside Git repository metadata is blocked when shell execution is disabled (--no-shell)");
          }
          return resolved;
        };

        const safeOutputDir = resolveDir(output_dir);
        const safeMirrorDirs = [...new Set((mirror_dirs ?? []).map(resolveDir))].filter((d) => d !== safeOutputDir);

        const extracted = await extractor({
          conversationUrl: normalizedUrl,
          source,
          profile,
          cdpUrl: normalizedCdpUrl,
          accountIndex: account_index,
          onlyGenerated: only_generated,
          limit,
          minDimension: min_dimension,
          waitMs: wait_ms,
          dryRun: dry_run,
        });

        if (dry_run) {
          return jsonResult({
            dryRun: true,
            transport: extracted.transport,
            conversationUrl: extracted.resolvedUrl,
            outputDir: safeOutputDir,
            mirrorDirs: safeMirrorDirs,
            count: extracted.images.length,
            images: extracted.images.map((img) => ({
              index: img.index,
              alt: img.alt,
              width: img.width,
              height: img.height,
              srcHost: img.srcHost,
            })),
            ...(extracted.skipped && extracted.skipped.length > 0 ? { skipped: extracted.skipped } : {}),
          });
        }

        if (extracted.images.length === 0) {
          if (extracted.skipped && extracted.skipped.length > 0) {
            const detail = extracted.skipped.map((s) => s.reason).join("; ");
            return errorResult(`Failed to extract images from ${extracted.resolvedUrl}: ${detail}`);
          }
          return errorResult(
            `No generated images (>= ${min_dimension}px) found at ${extracted.resolvedUrl}. Confirm the conversation is signed in and has finished rendering images.`,
          );
        }

        const { saved, skipped: storeSkipped } = saveExtractedChatImages({
          ctx,
          maxEditableBytes,
          isProtectedGitMetadataPath,
          targetDirs: [safeOutputDir, ...safeMirrorDirs],
          images: extracted.images,
          sanitizedNames,
          overwrite,
          auditReceipt,
        });
        const storeSkippedIndices = new Set(storeSkipped.map((s) => s.index));
        const extraSkipped = (extracted.skipped ?? []).filter((s) => !storeSkippedIndices.has(s.index));
        const skipped = [...extraSkipped, ...storeSkipped];

        if (saved.length === 0) {
          const detail = skipped.map((s) => `[#${s.index}] ${s.reason}`).join("; ");
          return errorResult(
            `Found image elements in conversation, but none returned valid downloadable image bytes${detail ? `: ${detail}` : "."}`,
          );
        }

        return jsonResult({
          transport: extracted.transport,
          conversationUrl: extracted.resolvedUrl,
          outputDir: safeOutputDir,
          mirrorDirs: safeMirrorDirs,
          savedCount: saved.length,
          skippedCount: skipped.length,
          saved,
          ...(skipped.length > 0 ? { skipped } : {}),
        });
      }),
  );
}
