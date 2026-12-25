import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  assertRegularWritableDestination,
  decodeBase64Image,
  sniffImageMagic,
  type ExtractedChatImage,
} from "./chat-image-validation.ts";
import { type FileReceipt, hashFileStat, sha256, withFileReceiptWriter } from "./file-receipts.ts";
import { captureFileSnapshot } from "./file-undo.ts";
import { protectedPathCheck, resolveSafePath, SecurityError } from "./security.ts";
import type { ToolContext } from "./types.ts";

export interface SavedChatImageRecord {
  readonly index: number;
  readonly filename: string;
  readonly path: string;
  readonly mirroredPaths: readonly string[];
  readonly mime: string;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly alt: string;
  readonly sha256: string;
}

export interface SaveChatImagesOptions {
  readonly ctx: ToolContext;
  readonly maxEditableBytes: number;
  readonly isProtectedGitMetadataPath: (absPath: string) => boolean;
  readonly targetDirs: readonly string[];
  readonly images: readonly ExtractedChatImage[];
  readonly sanitizedNames?: readonly string[];
  readonly overwrite: boolean;
  readonly auditReceipt: (receipt: FileReceipt) => void;
}

export function saveExtractedChatImages(options: SaveChatImagesOptions): {
  readonly saved: readonly SavedChatImageRecord[];
  readonly skipped: readonly { readonly index: number; readonly reason: string; readonly alt: string }[];
} {
  const { ctx, maxEditableBytes, isProtectedGitMetadataPath, targetDirs, images, sanitizedNames, overwrite, auditReceipt } = options;
  const isProtected = protectedPathCheck(ctx.configDir);
  const saved: SavedChatImageRecord[] = [];
  const skipped: Array<{ readonly index: number; readonly reason: string; readonly alt: string }> = [];

  withFileReceiptWriter(ctx.configDir, (recordFileReceipt) => {
    for (const [i, img] of images.entries()) {
      if (!img.base64) {
        skipped.push({
          index: img.index,
          alt: img.alt,
          reason: img.skipReason ?? "Image bytes could not be fetched from browser session",
        });
        continue;
      }
      const bytes = decodeBase64Image(img.base64);
      const format = sniffImageMagic(bytes);
      if (!format) {
        throw new SecurityError("Decoded payload is not a valid PNG, JPEG, WebP, or GIF image");
      }
      const customName = sanitizedNames?.[i];
      const targetFilename = customName ?? `image-${String(i + 1).padStart(2, "0")}${format.ext}`;
      const writtenPaths: string[] = [];

      for (const dir of targetDirs) {
        const targetPath = resolveSafePath(join(dir, targetFilename), ctx.config.roots, ctx.defaultCwd, {
          allowMissingLeaf: true,
          readonlyRoots: ctx.config.readonlyRoots,
          requireWrite: true,
          configDir: ctx.configDir,
        });
        if (isProtected(targetPath)) {
          throw new SecurityError(`Refusing to write protected path: ${targetPath}`);
        }
        if (!ctx.config.allowShell && isProtectedGitMetadataPath(targetPath)) {
          throw new SecurityError("Writing inside Git repository metadata is blocked when shell execution is disabled (--no-shell)");
        }
        assertRegularWritableDestination(targetPath);
        const beforeStat = hashFileStat(targetPath);
        if (beforeStat && !overwrite) {
          throw new SecurityError(`Destination already exists (${targetPath}); pass overwrite=true to replace it`);
        }
        const afterHash = sha256(bytes);
        const changed = beforeStat?.sha256 !== afterHash;
        if (beforeStat && changed && beforeStat.bytes <= maxEditableBytes) {
          if (!captureFileSnapshot(ctx.configDir, targetPath, beforeStat.sha256)) {
            throw new Error(`Unable to capture undo snapshot before overwriting ${targetPath}`);
          }
        }
        const receipt = recordFileReceipt(
          {
            tool: "fetch_chat_images",
            path: targetPath,
            beforeSha256: beforeStat?.sha256 ?? null,
            afterSha256: afterHash,
            bytes: bytes.byteLength,
            changed,
          },
          undefined,
          () => {
            mkdirSync(dirname(targetPath), { recursive: true });
            assertRegularWritableDestination(targetPath);
            writeFileSync(targetPath, bytes);
          },
        );
        auditReceipt(receipt);
        writtenPaths.push(targetPath);
      }

      const primaryPath = writtenPaths[0];
      if (!primaryPath) {
        throw new Error("No output directory resolved for fetched image");
      }
      saved.push({
        index: img.index,
        filename: targetFilename,
        path: primaryPath,
        mirroredPaths: writtenPaths.slice(1),
        mime: format.mime,
        bytes: bytes.byteLength,
        width: img.width,
        height: img.height,
        alt: img.alt,
        sha256: sha256(bytes),
      });
    }
  });

  return { saved, skipped };
}
