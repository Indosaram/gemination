import { createHash, type Hash, randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import {
  type FileReceipt,
  type FileReceiptJournal,
  type FileReceiptRecord,
  type FileReceiptRequest,
  readOperationReceiptRecords,
  readProfileReceiptRecords,
  readWorkspaceReceiptRecords,
  withFileReceiptJournal,
} from "./file-receipt-journal.ts";
import { SecurityError } from "./security.ts";

const APPEND_RETRY_MS = 10 * 60 * 1000;
const READ_CHUNK_BYTES = 64 * 1024;
export type { FileReceipt } from "./file-receipt-journal.ts";
type FileReceiptLookup = {
  readonly path: string;
  // null when the file is missing.
  readonly afterSha256: string | null;
  readonly request: FileReceiptRequest;
};
// unfinished holds the pending record of an operation that stopped before
// completing its receipt; the retry that finds it records that completion.
type FileReceiptDuplicate = {
  readonly receipt: FileReceipt;
  readonly unfinished?: FileReceiptRecord;
};

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type FileWriteFingerprint = {
  readonly beforeSha256: string | null;
  readonly afterSha256: string;
  readonly contentSha256: string;
  readonly bytes: number;
};

function hashFile(path: string): { readonly hash: Hash; readonly bytes: number } | undefined {
  const existing = statSync(path, { throwIfNoEntry: false });
  if (!existing) return undefined;
  if (!existing.isFile()) throw new SecurityError(`Not a regular file: ${path}`);

  const fd = openSync(path, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let bytes = 0;
    let count = readSync(fd, buffer);
    while (count > 0) {
      hash.update(buffer.subarray(0, count));
      bytes += count;
      count = readSync(fd, buffer);
    }
    return { hash, bytes };
  } finally {
    closeSync(fd);
  }
}

export function hashFileStat(path: string): { readonly sha256: string; readonly bytes: number } | null {
  const existing = hashFile(path);
  if (!existing) return null;
  return { sha256: existing.hash.digest("hex"), bytes: existing.bytes };
}

export function fingerprintFileWrite(path: string, content: Uint8Array, append: boolean): FileWriteFingerprint {
  const contentSha256 = sha256(content);
  const existing = hashFile(path);
  if (!existing) {
    return { beforeSha256: null, afterSha256: contentSha256, contentSha256, bytes: content.byteLength };
  }
  const { hash: before, bytes } = existing;
  const beforeSha256 = append ? before.copy().digest("hex") : before.digest("hex");
  return {
    beforeSha256,
    afterSha256: append ? before.update(content).digest("hex") : contentSha256,
    contentSha256,
    bytes: append ? bytes + content.byteLength : content.byteLength,
  };
}

type FileReceiptEffect = Omit<FileReceipt, "operationId" | "at" | "duplicateOf">;
type FileReceiptRecorder = (
  effect: FileReceiptEffect,
  request?: FileReceiptRequest,
  mutate?: () => void,
  duplicate?: FileReceiptDuplicate,
) => FileReceipt;

type FileReceiptFinder = (lookup: FileReceiptLookup) => FileReceiptDuplicate | undefined;

export function withFileReceiptWriter<T>(
  configDir: string,
  operation: (record: FileReceiptRecorder, findDuplicate: FileReceiptFinder) => T,
): T {
  return withFileReceiptJournal(configDir, (journal) => operation(
    (effect, request, mutate, duplicate) => recordFileReceipt(journal, effect, request, mutate, duplicate),
    (lookup) => findDuplicateFileReceipt(readOperationReceiptRecords(journal.baseDir, lookup.path), lookup),
  ));
}

function recordFileReceipt(
  journal: FileReceiptJournal,
  effect: FileReceiptEffect,
  request?: FileReceiptRequest,
  mutate?: () => void,
  duplicate?: FileReceiptDuplicate,
): FileReceipt {
  const operationId = randomUUID();
  const withRequest = (receipt: FileReceipt): FileReceiptRecord => ({
    ...receipt,
    profile: journal.profile,
    ...(request && !receipt.duplicateOf && { request }),
  });
  if (duplicate?.unfinished) {
    // Completing at the recovery starts the append retry window there.
    const { pending: _pending, ...completed } = duplicate.unfinished;
    journal.append({ ...completed, at: new Date().toISOString() });
  }
  const recorded = { ...effect, ...(duplicate && { duplicateOf: duplicate.receipt.operationId }) };
  if (mutate) {
    journal.append({ ...withRequest({ ...recorded, operationId, at: new Date().toISOString() }), pending: true });
    mutate();
    // Another writer outside this lock may have changed the file meanwhile; then the pending record stays.
    if ((hashFile(effect.path)?.hash.digest("hex") ?? null) !== effect.afterSha256) {
      throw new Error(
        `${effect.path} changed while this write was in progress; check the file and overwrite it with write_file before changing it again`,
      );
    }
  }
  const receipt = { ...recorded, operationId, at: new Date().toISOString() };
  journal.append(withRequest(receipt));
  return receipt;
}

// include filters before the limit, and the scan continues to the start of the ledger,
// so a caller showing only some paths still gets up to limit entries.
export function readRecentFileReceipts(
  configDir: string,
  limit: number,
  include: (receipt: FileReceipt) => boolean = () => true,
  options?: { readonly crossProfile?: boolean },
): readonly FileReceipt[] {
  if (!(limit >= 1)) return [];
  const receipts: FileReceipt[] = [];
  const source = options?.crossProfile
    ? readWorkspaceReceiptRecords(configDir)
    : readProfileReceiptRecords(configDir);
  for (const { request: _request, pending, profile: _profile, ...receipt } of source) {
    if (pending || !include(receipt)) continue;
    receipts.push(receipt);
    if (receipts.length >= Math.floor(limit)) break;
  }
  return receipts;
}

function sameRequest(left: FileReceiptRequest, right: FileReceiptRequest): boolean {
  if (left.kind === "append") {
    return right.kind === "append" && left.contentSha256 === right.contentSha256;
  }
  return right.kind === "edit"
    && left.targetSha256 === right.targetSha256
    && left.replacementSha256 === right.replacementSha256
    && left.replaceAll === right.replaceAll;
}

// The latest change to the path decides: a retry repeats a request only when
// that change, or a later no-op of the same request, left the current bytes.
// A pending record counts as a change only when the file holds its result;
// otherwise the request that wrote it failed before changing the file. A
// pending record without a final record stopped before completing its
// receipt, so a retry it explains is a duplicate however late it comes. If
// the file holds neither its starting nor its intended bytes, the change
// stopped partway, and the path stays refused until a later completed write;
// a missing file counts as neither when the change started from a file.
function findDuplicateFileReceipt(records: Iterable<FileReceiptRecord>, lookup: FileReceiptLookup): FileReceiptDuplicate | undefined {
  const now = Date.now();
  const finished = new Set<string>();
  for (const record of records) {
    const { request, pending, profile: _profile, ...receipt } = record;
    if (receipt.path !== lookup.path || receipt.duplicateOf) continue;
    const unfinished = pending && !finished.has(receipt.operationId);
    const age = now - Date.parse(receipt.at);
    if (receipt.afterSha256 === lookup.afterSha256 && request && sameRequest(request, lookup.request)
        && (request.kind !== "append" || unfinished || (age >= 0 && age <= APPEND_RETRY_MS))) {
      return unfinished ? { receipt, unfinished: record } : { receipt };
    }
    if (unfinished && finished.size === 0 && receipt.changed
        && receipt.beforeSha256 !== lookup.afterSha256 && receipt.afterSha256 !== lookup.afterSha256) {
      throw new Error(
        `An earlier change to ${lookup.path} stopped partway (operation ${receipt.operationId}); check the file and overwrite it with write_file before changing it again`,
      );
    }
    if (!pending) finished.add(receipt.operationId);
    if (receipt.changed && (!pending || receipt.afterSha256 === lookup.afterSha256)) return undefined;
  }
  return undefined;
}
