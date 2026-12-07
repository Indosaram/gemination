import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";
import {
  type FileReceipt,
  readRecentFileReceipts,
  sha256,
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
  readonly writeAnn: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
  readonly runTool: (
    toolName: string,
    summary: string,
    fn: (auditReceipt: (receipt: FileReceipt) => void) => Promise<CallToolResult> | CallToolResult,
  ) => Promise<CallToolResult>;
  readonly jsonResult: (data: unknown) => CallToolResult;
  readonly errorResult: (message: string) => CallToolResult;
}

function tryResolveSafe(targetPath: string, ctx: ToolContext): string | null {
  try {
    return resolveSafePath(targetPath, ctx.config.roots, ctx.defaultCwd, {
      allowMissingLeaf: true,
      configDir: ctx.configDir,
    });
  } catch {
    return null;
  }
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
              configDir: ctx.configDir,
            })
          : undefined;
        if (safeFilterPath && !ctx.config.allowShell && isProtectedGitMetadataPath(safeFilterPath)) {
          throw new SecurityError(
            "Accessing Git repository metadata is blocked when shell execution is disabled (--no-shell)",
          );
        }

        if (action === "list") {
          const isProtected = protectedPathCheck(ctx.configDir);
          const entries = readRecentFileReceipts(
            ctx.configDir,
            limit,
            (r) =>
              r.changed &&
              !r.duplicateOf &&
              (!safeFilterPath || r.path === safeFilterPath) &&
              (!operationId || r.operationId === operationId) &&
              !isProtected(r.path) &&
              (ctx.config.allowShell || !isProtectedGitMetadataPath(r.path)) &&
              tryResolveSafe(r.path, ctx) !== null,
          ).map((r) => ({
            operationId: r.operationId,
            tool: r.tool,
            path: r.path,
            beforeSha256: r.beforeSha256,
            afterSha256: r.afterSha256,
            bytes: r.bytes,
            at: r.at,
            undoMode: r.beforeSha256 === null ? "delete_created" : "restore_snapshot",
            restorable: hasFileSnapshot(ctx.configDir, r.beforeSha256),
          }));
          return jsonResult({ count: entries.length, entries });
        }

        if (!ctx.config.allowWrite) {
          throw new SecurityError("Filesystem writes are disabled (--read-only mode)");
        }

        return withFileReceiptWriter(ctx.configDir, (recordFileReceipt) => {
          const [targetReceipt] = readRecentFileReceipts(
            ctx.configDir,
            1,
            (r) =>
              r.changed &&
              !r.duplicateOf &&
              (!operationId || r.operationId === operationId) &&
              (safeFilterPath ? r.path === safeFilterPath : Boolean(operationId) || tryResolveSafe(r.path, ctx) !== null),
          );
          if (!targetReceipt) {
            return errorResult(
              operationId
                ? `No reversible file receipt found for operation ${operationId}`
                : "No reversible file receipt found",
            );
          }

          const safePath = resolveSafePath(targetReceipt.path, ctx.config.roots, ctx.defaultCwd, {
            allowMissingLeaf: true,
            configDir: ctx.configDir,
          });
          if (!ctx.config.allowShell && isProtectedGitMetadataPath(safePath)) {
            throw new SecurityError(
              "Modifying Git repository metadata is blocked when shell execution is disabled (--no-shell)",
            );
          }

          const st = lstatSync(safePath, { throwIfNoEntry: false });
          if (st && (st.isSymbolicLink() || !st.isFile())) {
            return errorResult(`Not a regular file: ${safePath}`);
          }
          if (st && st.size > maxEditableBytes) {
            return errorResult(`File too large (${st.size} bytes; max ${maxEditableBytes}): ${safePath}`);
          }
          const currentBytes = st ? readFileSync(safePath) : null;
          const currentSha256 = currentBytes ? sha256(currentBytes) : null;
          if (!force && currentSha256 !== targetReceipt.afterSha256) {
            return errorResult(
              `File modified or missing since operation ${targetReceipt.operationId}; inspect ${safePath} or pass force=true to overwrite`,
            );
          }

          if (targetReceipt.beforeSha256 === null) {
            if (st) unlinkSync(safePath);
            return jsonResult({
              path: safePath,
              action: "deleted_created_file",
              restored: Boolean(st),
              undoneOperationId: targetReceipt.operationId,
            });
          }

          const snapshot = readFileSnapshot(ctx.configDir, targetReceipt.beforeSha256);
          if (!snapshot) {
            return errorResult(
              `Pre-mutation snapshot for operation ${targetReceipt.operationId} is unavailable (expired or predates snapshot capture)`,
            );
          }
          captureFileSnapshot(ctx.configDir, safePath, currentSha256, currentBytes ?? undefined);
          const changed = currentSha256 !== targetReceipt.beforeSha256;
          const mutate = changed
            ? () => {
                mkdirSync(dirname(safePath), { recursive: true });
                writeFileSync(safePath, snapshot);
              }
            : undefined;
          const receipt = recordFileReceipt(
            {
              tool: "write_file",
              path: safePath,
              beforeSha256: currentSha256,
              afterSha256: targetReceipt.beforeSha256,
              bytes: snapshot.byteLength,
              changed,
            },
            undefined,
            mutate,
          );
          auditReceipt(receipt);
          return jsonResult({
            path: safePath,
            action: "restored_snapshot",
            restored: true,
            undoneOperationId: targetReceipt.operationId,
            bytesRestored: snapshot.byteLength,
            receipt,
          });
        });
      }),
  );
}
