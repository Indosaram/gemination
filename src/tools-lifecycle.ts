import { copyFileSync, lstatSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import * as z from "zod/v4";
import { getErrnoCode } from "./canonical-path.ts";
import { hashFileStat, withFileReceiptWriter } from "./file-receipts.ts";
import { captureFileSnapshot } from "./file-undo.ts";
import { resolveSafePath, SecurityError } from "./security.ts";
import type { UndoToolDeps } from "./tools-undo.ts";

function assertMutableFile(
  path: string,
  errorResult: UndoToolDeps["errorResult"],
): { ok: true; size: number } | { ok: false; result: ReturnType<UndoToolDeps["errorResult"]> } | null {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, result: errorResult(`Not a regular non-symlink file: ${path}`) };
  return { ok: true, size: st.size };
}

export function registerLifecycleTools(deps: UndoToolDeps): void {
  const { server, ctx, maxEditableBytes, isProtectedGitMetadataPath, writeAnn, runTool, jsonResult, errorResult } =
    deps;

  server.registerTool(
    "trash_file",
    {
      description:
        "Delete an existing file without shell access while saving a pre-deletion snapshot and receipt so undo_file can restore it.",
      inputSchema: {
        path: z.string().min(1),
        force: z.boolean().optional().default(false),
      },
      annotations: { ...writeAnn, destructiveHint: true },
    },
    ({ path, force }) =>
      runTool("trash_file", `trash ${path}`, (auditReceipt) => {
        if (!ctx.config.allowWrite) {
          throw new SecurityError("Filesystem writes are disabled (--read-only mode)");
        }
        return withFileReceiptWriter(ctx.configDir, (recordFileReceipt) => {
          const safePath = resolveSafePath(path, ctx.config.roots, ctx.defaultCwd, {
            readonlyRoots: ctx.config.readonlyRoots,
            requireWrite: true,
            configDir: ctx.configDir,
          });
          if (!ctx.config.allowShell && isProtectedGitMetadataPath(safePath)) {
            throw new SecurityError(
              "Modifying Git repository metadata is blocked when shell execution is disabled (--no-shell)",
            );
          }
          const checked = assertMutableFile(safePath, errorResult);
          if (!checked) return errorResult(`File does not exist: ${safePath}`);
          if (!checked.ok) return checked.result;
          if (checked.size > maxEditableBytes && !force) {
            return errorResult(
              `File too large (${checked.size} bytes; max ${maxEditableBytes}) for undo snapshot; pass force=true to delete without snapshot`,
            );
          }
          const stat = hashFileStat(safePath);
          if (!stat) return errorResult(`File does not exist: ${safePath}`);
          const snapshotted =
            checked.size <= maxEditableBytes && captureFileSnapshot(ctx.configDir, safePath, stat.sha256);
          if (checked.size <= maxEditableBytes && !snapshotted) {
            return errorResult(`Unable to capture undo snapshot before trashing ${safePath}`);
          }
          const receipt = recordFileReceipt(
            {
              tool: "trash_file",
              path: safePath,
              beforeSha256: stat.sha256,
              afterSha256: null,
              bytes: 0,
              changed: true,
            },
            undefined,
            () => unlinkSync(safePath),
          );
          auditReceipt(receipt);
          return jsonResult({ path: safePath, trashed: true, restorableWithUndo: snapshotted, receipt });
        });
      }),
  );

  server.registerTool(
    "move_file",
    {
      description:
        "Move or rename a regular file inside writable workspace roots without shell access, capturing pre-move undo snapshots.",
      inputSchema: {
        from: z.string().min(1),
        to: z.string().min(1),
        overwrite: z.boolean().optional().default(false),
      },
      annotations: writeAnn,
    },
    ({ from, to, overwrite }) =>
      runTool("move_file", `move ${from} -> ${to}`, (auditReceipt) => {
        if (!ctx.config.allowWrite) {
          throw new SecurityError("Filesystem writes are disabled (--read-only mode)");
        }
        return withFileReceiptWriter(ctx.configDir, (recordFileReceipt) => {
          const srcPath = resolveSafePath(from, ctx.config.roots, ctx.defaultCwd, {
            readonlyRoots: ctx.config.readonlyRoots,
            requireWrite: true,
            configDir: ctx.configDir,
          });
          const dstPath = resolveSafePath(to, ctx.config.roots, ctx.defaultCwd, {
            allowMissingLeaf: true,
            readonlyRoots: ctx.config.readonlyRoots,
            requireWrite: true,
            configDir: ctx.configDir,
          });
          if (!ctx.config.allowShell && (isProtectedGitMetadataPath(srcPath) || isProtectedGitMetadataPath(dstPath))) {
            throw new SecurityError(
              "Modifying Git repository metadata is blocked when shell execution is disabled (--no-shell)",
            );
          }
          if (srcPath === dstPath) return errorResult(`Source and destination resolve to the same path: ${srcPath}`);
          const srcChecked = assertMutableFile(srcPath, errorResult);
          if (!srcChecked) return errorResult(`Source file does not exist: ${srcPath}`);
          if (!srcChecked.ok) return srcChecked.result;

          const dstChecked = assertMutableFile(dstPath, errorResult);
          if (dstChecked && !dstChecked.ok) return dstChecked.result;
          if (dstChecked && !overwrite) {
            return errorResult(`Destination already exists (${dstPath}); pass overwrite=true to replace it`);
          }

          const srcStat = hashFileStat(srcPath);
          if (!srcStat) return errorResult(`Source file does not exist: ${srcPath}`);
          const dstStat = dstChecked ? hashFileStat(dstPath) : null;
          if (srcChecked.size <= maxEditableBytes) captureFileSnapshot(ctx.configDir, srcPath, srcStat.sha256);
          if (dstChecked && dstChecked.size <= maxEditableBytes && dstStat) {
            captureFileSnapshot(ctx.configDir, dstPath, dstStat.sha256);
          }

          const moveFn = () => {
            mkdirSync(dirname(dstPath), { recursive: true });
            try {
              renameSync(srcPath, dstPath);
            } catch (err) {
              if (getErrnoCode(err) !== "EXDEV") throw err;
              copyFileSync(srcPath, dstPath);
              unlinkSync(srcPath);
            }
          };
          const receipt = recordFileReceipt(
            {
              tool: "move_file",
              path: dstPath,
              beforeSha256: dstStat?.sha256 ?? null,
              afterSha256: srcStat.sha256,
              bytes: srcStat.bytes,
              changed: dstStat?.sha256 !== srcStat.sha256,
            },
            undefined,
            moveFn,
          );
          const sourceReceipt = recordFileReceipt({
            tool: "move_file",
            path: srcPath,
            beforeSha256: srcStat.sha256,
            afterSha256: null,
            bytes: 0,
            changed: true,
          });
          auditReceipt(receipt);
          return jsonResult({ from: srcPath, to: dstPath, bytes: srcStat.bytes, receipt, sourceReceipt });
        });
      }),
  );
}
