import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";
import {
  type FileReceipt,
  hashFileStat,
  readRecentFileReceipts,
  withFileReceiptWriter,
} from "./file-receipts.ts";
import { captureFileSnapshot, hasFileSnapshot, readFileSnapshot } from "./file-undo.ts";
import { protectedPathCheck, resolveSafePath, SecurityError } from "./security.ts";
import type { ToolContext } from "./types.ts";

export interface UndoToolDeps {
  readonly server: McpServer;
  readonly ctx: ToolContext;
  readonly maxEditableBytes: number;
  readonly isProtectedGitMetadataPath: (absPath: string) => boolean;
  readonly writeAnn: { readonly readOnlyHint: boolean; readonly destructiveHint: boolean; readonly idempotentHint: boolean; readonly openWorldHint: boolean };
  readonly runTool: (toolName: string, summary: string, fn: (auditReceipt: (receipt: FileReceipt) => void) => Promise<CallToolResult> | CallToolResult) => Promise<CallToolResult>;
  readonly jsonResult: (data: unknown) => CallToolResult;
  readonly errorResult: (message: string) => CallToolResult;
}

function resolveReceiptTarget(
  rawPath: string,
  ctx: ToolContext,
  isProtected: (path: string) => boolean,
  isProtectedGitMetadataPath: (absPath: string) => boolean,
  requireWrite: boolean,
): string | null {
  if (lstatSync(rawPath, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  let safe: string;
  try {
    safe = resolveSafePath(rawPath, ctx.config.roots, ctx.defaultCwd, {
      allowMissingLeaf: true,
      readonlyRoots: ctx.config.readonlyRoots,
      requireWrite,
      configDir: ctx.configDir,
    });
  } catch {
    return null;
  }
  if (safe !== rawPath || isProtected(safe)) return null;
  if (!ctx.config.allowShell && isProtectedGitMetadataPath(safe)) return null;
  return safe;
}

function collectUndoneIds(configDir: string): Set<string> {
  const rows = readRecentFileReceipts(configDir, 10_000, (e) => e.tool === "undo_file" && Boolean(e.undoneOperationId), { crossProfile: true });
  return new Set(rows.map((r) => r.undoneOperationId).filter((id): id is string => Boolean(id)));
}

export function registerUndoTool(deps: UndoToolDeps): void {
  const { server, ctx, maxEditableBytes, isProtectedGitMetadataPath, writeAnn, runTool, jsonResult, errorResult } =
    deps;

  server.registerTool(
    "undo_file",
    {
      description:
        "Inspect recent reversible file operations or restore the pre-mutation state of a file changed by write_file/edit_file.",
      inputSchema: {
        action: z.enum(["restore", "list"]).optional().default("restore"),
        path: z.string().min(1).optional(),
        operationId: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(100).optional().default(20),
        force: z.boolean().optional().default(false),
      },
      annotations: writeAnn,
    },
    ({ action, path, operationId, limit, force }) =>
      runTool("undo_file", `undo_file ${action} ${path ?? operationId ?? ""}`.trim(), (auditReceipt) => {
        const safeFilterPath = path
          ? resolveSafePath(path, ctx.config.roots, ctx.defaultCwd, {
              allowMissingLeaf: true,
              readonlyRoots: ctx.config.readonlyRoots,
              requireWrite: action === "restore",
              configDir: ctx.configDir,
            })
          : undefined;
        if (!ctx.config.allowShell && safeFilterPath && isProtectedGitMetadataPath(safeFilterPath)) {
          throw new SecurityError("Accessing Git repository metadata is blocked when shell execution is disabled (--no-shell)");
        }
        const isProtected = protectedPathCheck(ctx.configDir);

        if (action === "list") {
          const undoneIds = collectUndoneIds(ctx.configDir);
          const entries = readRecentFileReceipts(ctx.configDir, limit, (r) =>
            r.changed && !r.duplicateOf && r.tool !== "undo_file" && !undoneIds.has(r.operationId) &&
            (!safeFilterPath || r.path === safeFilterPath) && (!operationId || r.operationId === operationId) &&
            resolveReceiptTarget(r.path, ctx, isProtected, isProtectedGitMetadataPath, false) !== null, { crossProfile: true },
          ).map((r) => ({
            operationId: r.operationId, tool: r.tool, path: r.path, beforeSha256: r.beforeSha256,
            afterSha256: r.afterSha256, bytes: r.bytes, at: r.at,
            undoMode: r.beforeSha256 === null ? "delete_created" : "restore_snapshot",
            restorable: hasFileSnapshot(ctx.configDir, r.beforeSha256),
          }));
          return jsonResult({ count: entries.length, entries });
        }

        if (!ctx.config.allowWrite) {
          throw new SecurityError("Filesystem writes are disabled (--read-only mode)");
        }

        return withFileReceiptWriter(ctx.configDir, (recordFileReceipt) => {
          const undoneIds = collectUndoneIds(ctx.configDir);
          const [targetReceipt] = readRecentFileReceipts(ctx.configDir, 1, (r) =>
            r.changed && !r.duplicateOf && (operationId
              ? r.operationId === operationId && (!safeFilterPath || r.path === safeFilterPath)
              : r.tool !== "undo_file" && !undoneIds.has(r.operationId) && (!safeFilterPath || r.path === safeFilterPath) &&
                resolveReceiptTarget(r.path, ctx, isProtected, isProtectedGitMetadataPath, true) !== null), { crossProfile: true });
          if (!targetReceipt) {
            return errorResult(operationId ? `No reversible file receipt found for operation ${operationId}` : "No reversible file receipt found");
          }
          const safePath = resolveReceiptTarget(targetReceipt.path, ctx, isProtected, isProtectedGitMetadataPath, true);
          if (!safePath) return errorResult("Target receipt path is protected, redirected by a symbolic link, or outside allowed workspace roots");

          const st = lstatSync(safePath, { throwIfNoEntry: false });
          if (st && (st.isSymbolicLink() || !st.isFile())) {
            return errorResult(`Not a regular file: ${safePath}`);
          }
          if (st && st.size > maxEditableBytes) {
            return errorResult(`File too large (${st.size} bytes; max ${maxEditableBytes}): ${safePath}`);
          }
          const currentSha256 = st ? (hashFileStat(safePath)?.sha256 ?? null) : null;
          if (!force && currentSha256 !== targetReceipt.afterSha256) {
            return errorResult(
              `File modified or missing since operation ${targetReceipt.operationId}; inspect ${safePath} or pass force=true to overwrite`,
            );
          }
          if (currentSha256 && !captureFileSnapshot(ctx.configDir, safePath, currentSha256)) {
            return errorResult(`Unable to capture undo snapshot before changing ${safePath}`);
          }

          const snapshot = targetReceipt.beforeSha256 === null ? null : readFileSnapshot(ctx.configDir, targetReceipt.beforeSha256);
          if (targetReceipt.beforeSha256 !== null && !snapshot) {
            return errorResult(
              `Pre-mutation snapshot for operation ${targetReceipt.operationId} is unavailable (expired or predates snapshot capture)`,
            );
          }
          const changed = targetReceipt.beforeSha256 === null ? Boolean(st) : currentSha256 !== targetReceipt.beforeSha256;
          const mutate = !changed
            ? undefined
            : snapshot
              ? () => {
                  mkdirSync(dirname(safePath), { recursive: true });
                  writeFileSync(safePath, snapshot);
                }
              : () => unlinkSync(safePath);
          const receipt = recordFileReceipt(
            {
              tool: "undo_file",
              path: safePath,
              beforeSha256: currentSha256,
              afterSha256: targetReceipt.beforeSha256,
              bytes: snapshot?.byteLength ?? 0,
              changed,
              undoneOperationId: targetReceipt.operationId,
            },
            undefined,
            mutate,
          );
          auditReceipt(receipt);
          return jsonResult({
            path: safePath,
            action: targetReceipt.beforeSha256 === null ? "deleted_created_file" : "restored_snapshot",
            restored: changed || snapshot !== null,
            undoneOperationId: targetReceipt.operationId,
            ...(snapshot ? { bytesRestored: snapshot.byteLength } : {}),
            receipt,
          });
        });
      }),
  );
}
