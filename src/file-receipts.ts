import { Database } from "bun:sqlite";
import { createHash, type Hash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import * as z from "zod/v4";
import { getAccountsBaseDir } from "./accounts.ts";
import { ensureDirSecure } from "./config.ts";
import { SecurityError } from "./security.ts";

const FILE_RECEIPTS_FILENAME = "file-receipts.jsonl";
const APPEND_RETRY_MS = 10 * 60 * 1000;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_RECEIPT_LINE_BYTES = 256 * 1024;
const NEWLINE = 0x0a;
const EMPTY_LINE = Buffer.alloc(0);

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const receiptSchema = z.object({
  operationId: z.string().min(1),
  tool: z.enum(["write_file", "edit_file"]),
  path: z.string().refine(isAbsolute),
  beforeSha256: sha256Schema.nullable(),
  afterSha256: sha256Schema,
  bytes: z.int().nonnegative(),
  changed: z.boolean(),
  duplicateOf: z.string().min(1).optional(),
  at: z.iso.datetime(),
});
const requestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("append"), contentSha256: sha256Schema }),
  z.object({
    kind: z.literal("edit"),
    targetSha256: sha256Schema,
    replacementSha256: sha256Schema,
    replaceAll: z.boolean().default(false),
  }),
]);
// A pending record is written before the file changes and completed by a
// record with the same operationId after it. If completing fails, a retry
// finds the pending record and does not change the file again.
const recordSchema = receiptSchema.extend({ request: requestSchema.optional(), pending: z.literal(true).optional() });

export type FileReceipt = Readonly<z.infer<typeof receiptSchema>>;
type FileReceiptRequest = Readonly<z.infer<typeof requestSchema>>;
type FileReceiptRecord = Readonly<z.infer<typeof recordSchema>>;
type FileReceiptLookup = {
  readonly path: string;
  // null when the file is missing.
  readonly afterSha256: string | null;
  readonly request: FileReceiptRequest;
};
// unfinished holds the pending record of an operation that stopped before
// completing its receipt; the retry that finds it records that completion.
export type FileReceiptDuplicate = {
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

export function withFileReceiptWriter<T>(configDir: string, operation: (record: FileReceiptRecorder) => T): T {
  ensureDirSecure(configDir);
  // Profiles of one config folder can approve the same files, so they share one lock in its base folder.
  const lockDir = getAccountsBaseDir(configDir);
  ensureDirSecure(lockDir);
  const lockPath = join(lockDir, `${FILE_RECEIPTS_FILENAME}.lock`);
  // A FIFO blocks a plain open until a writer appears, so create and open it without waiting and check the type.
  const lockFd = openSync(lockPath, constants.O_RDONLY | constants.O_CREAT | (constants.O_NONBLOCK ?? 0), 0o600);
  try {
    if (!fstatSync(lockFd).isFile()) throw new Error("The file receipt lock is not a regular file");
  } finally {
    closeSync(lockFd);
  }
  // Keep lookup, mutation, and receipt recording together across stdio and HTTP servers and profiles.
  using lock = new Database(lockPath);
  lock.exec("PRAGMA busy_timeout = 5000");
  return lock.transaction(() => {
    const fd = openSync(join(configDir, FILE_RECEIPTS_FILENAME), "a+", 0o600);
    try {
      // Windows opens a directory here, so check before any file changes.
      if (!fstatSync(fd).isFile()) throw new Error("The file receipt ledger is not a regular file");
      return operation((effect, request, mutate, duplicate) => recordFileReceipt(fd, effect, request, mutate, duplicate));
    } finally {
      closeSync(fd);
    }
  }).immediate();
}

function recordFileReceipt(
  fd: number,
  effect: FileReceiptEffect,
  request?: FileReceiptRequest,
  mutate?: () => void,
  duplicate?: FileReceiptDuplicate,
): FileReceipt {
  const operationId = randomUUID();
  const withRequest = (receipt: FileReceipt): FileReceiptRecord =>
    request && !receipt.duplicateOf ? { ...receipt, request } : receipt;
  if (duplicate?.unfinished) {
    // Completing at the recovery starts the append retry window there.
    const { pending: _pending, ...completed } = duplicate.unfinished;
    appendRecord(fd, { ...completed, at: new Date().toISOString() });
  }
  const recorded = { ...effect, ...(duplicate && { duplicateOf: duplicate.receipt.operationId }) };
  if (mutate) {
    appendRecord(fd, { ...withRequest({ ...recorded, operationId, at: new Date().toISOString() }), pending: true });
    mutate();
    // Another writer outside this lock may have changed the file meanwhile; then the pending record stays.
    if (hashFile(effect.path)?.hash.digest("hex") !== effect.afterSha256) {
      throw new Error(
        `${effect.path} changed while this write was in progress; check the file and overwrite it with write_file before changing it again`,
      );
    }
  }
  const receipt = { ...recorded, operationId, at: new Date().toISOString() };
  appendRecord(fd, withRequest(receipt));
  return receipt;
}

function appendRecord(fd: number, record: FileReceiptRecord): void {
  const { size } = fstatSync(fd);
  const lastByte = Buffer.alloc(1);
  const continuesPartialLine = size > 0 && readSync(fd, lastByte, 0, 1, size - 1) === 1 && lastByte[0] !== NEWLINE;
  appendFileSync(fd, `${continuesPartialLine ? "\n" : ""}${JSON.stringify(record)}\n`);
}

function parseRecord(line: Buffer | null): FileReceiptRecord | undefined {
  if (!line?.length) return undefined;
  try {
    const parsed = recordSchema.safeParse(JSON.parse(line.toString("utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function joinLine(prefix: Buffer, suffix: Buffer | null): Buffer | null {
  if (!suffix || prefix.length + suffix.length > MAX_RECEIPT_LINE_BYTES) return null;
  return suffix.length === 0 ? prefix : Buffer.concat([prefix, suffix]);
}

function* readRecords(configDir: string): Generator<FileReceiptRecord> {
  let fd: number;
  try {
    // A FIFO blocks a plain open until a writer appears, so open without waiting and check the type.
    fd = openSync(join(configDir, FILE_RECEIPTS_FILENAME), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  try {
    const ledger = fstatSync(fd);
    if (!ledger.isFile()) throw new Error("The file receipt ledger is not a regular file");
    let offset = ledger.size;
    let suffix: Buffer | null = EMPTY_LINE;
    while (offset > 0) {
      const nextOffset = Math.max(0, offset - READ_CHUNK_BYTES);
      const chunk = Buffer.allocUnsafe(offset - nextOffset);
      let end = readSync(fd, chunk, 0, chunk.length, nextOffset);
      while (end > 0) {
        const newline = chunk.lastIndexOf(NEWLINE, end - 1);
        if (newline < 0) break;
        const record = parseRecord(joinLine(chunk.subarray(newline + 1, end), suffix));
        if (record) yield record;
        suffix = EMPTY_LINE;
        end = newline;
      }
      suffix = joinLine(chunk.subarray(0, end), suffix);
      offset = nextOffset;
    }
    const first = parseRecord(suffix);
    if (first) yield first;
  } finally {
    closeSync(fd);
  }
}

// include filters before the limit, and the scan continues to the start of the ledger,
// so a caller showing only some paths still gets up to limit entries.
export function readRecentFileReceipts(
  configDir: string,
  limit: number,
  include: (receipt: FileReceipt) => boolean = () => true,
): readonly FileReceipt[] {
  if (!(limit >= 1)) return [];
  const receipts: FileReceipt[] = [];
  for (const { request: _request, pending, ...receipt } of readRecords(configDir)) {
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
export function findDuplicateFileReceipt(configDir: string, lookup: FileReceiptLookup): FileReceiptDuplicate | undefined {
  const now = Date.now();
  const finished = new Set<string>();
  for (const record of readRecords(configDir)) {
    const { request, pending, ...receipt } = record;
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
