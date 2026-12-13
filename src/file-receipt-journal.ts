import { Database } from "bun:sqlite";
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import * as z from "zod/v4";
import { getAccountsBaseDir, getProfilesRoot, isValidAccountName } from "./accounts.ts";
import { ensureDirSecure } from "./config.ts";

const FILE_RECEIPTS_FILENAME = "file-receipts.jsonl";
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_RECEIPT_LINE_BYTES = 256 * 1024;
const NEWLINE = 0x0a;
const EMPTY_LINE = Buffer.alloc(0);
const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const receiptSchema = z.object({
  operationId: z.string().min(1),
  tool: z.enum(["write_file", "edit_file", "undo_file", "trash_file", "move_file", "fetch_chat_images"]),
  path: z.string().refine(isAbsolute),
  beforeSha256: sha256Schema.nullable(),
  afterSha256: sha256Schema.nullable(),
  bytes: z.int().nonnegative(),
  changed: z.boolean(),
  duplicateOf: z.string().min(1).optional(),
  undoneOperationId: z.string().min(1).optional(),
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
const recordSchema = receiptSchema.extend({
  request: requestSchema.optional(),
  pending: z.literal(true).optional(),
  // The default profile is null. An absent tag identifies a legacy row.
  profile: z.string().min(1).nullable().optional(),
});

export type FileReceipt = Readonly<z.infer<typeof receiptSchema>>;
export type FileReceiptRequest = Readonly<z.infer<typeof requestSchema>>;
export type FileReceiptRecord = Readonly<z.infer<typeof recordSchema>>;

export type FileReceiptJournal = {
  readonly baseDir: string;
  readonly profile: string | null;
  readonly append: (record: FileReceiptRecord) => void;
};

function profileKey(configDir: string, baseDir: string): string | null {
  return resolve(configDir) === baseDir ? null : basename(configDir);
}

export function withFileReceiptJournal<T>(configDir: string, operation: (journal: FileReceiptJournal) => T): T {
  ensureDirSecure(configDir);
  const baseDir = getAccountsBaseDir(configDir);
  ensureDirSecure(baseDir);
  const lockPath = join(baseDir, `${FILE_RECEIPTS_FILENAME}.lock`);
  // Open without waiting so a FIFO cannot block the regular-file check.
  const lockFd = openSync(lockPath, READ_FLAGS | constants.O_CREAT, 0o600);
  try {
    if (!fstatSync(lockFd).isFile()) throw new Error("The file receipt lock is not a regular file");
  } finally {
    closeSync(lockFd);
  }
  // Same-base stdio and HTTP servers share the lock and the pending-operation journal.
  using lock = new Database(lockPath);
  lock.exec("PRAGMA busy_timeout = 5000");
  return lock.transaction(() => {
    const flags = constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | (constants.O_NONBLOCK ?? 0);
    const fd = openSync(join(baseDir, FILE_RECEIPTS_FILENAME), flags, 0o600);
    try {
      if (!fstatSync(fd).isFile()) throw new Error("The file receipt ledger is not a regular file");
      return operation({ baseDir, profile: profileKey(configDir, baseDir), append: (record) => appendRecord(fd, record) });
    } finally {
      closeSync(fd);
    }
  }).immediate();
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

function* readRecords(configDir: string, path?: string): Generator<FileReceiptRecord, void> {
  let fd: number;
  try {
    fd = openSync(join(configDir, FILE_RECEIPTS_FILENAME), READ_FLAGS);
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
        if (record && (path === undefined || record.path === path)) yield record;
        suffix = EMPTY_LINE;
        end = newline;
      }
      suffix = joinLine(chunk.subarray(0, end), suffix);
      offset = nextOffset;
    }
    const first = parseRecord(suffix);
    if (first && (path === undefined || first.path === path)) yield first;
  } finally {
    closeSync(fd);
  }
}

export function* readProfileReceiptRecords(configDir: string): Generator<FileReceiptRecord, void> {
  const baseDir = getAccountsBaseDir(configDir);
  const profile = profileKey(configDir, baseDir);
  for (const record of readRecords(baseDir)) {
    if ((record.profile ?? null) === profile) yield record;
  }
  if (profile !== null) yield* readRecords(configDir);
}

export function* readWorkspaceReceiptRecords(configDir: string): Generator<FileReceiptRecord, void> {
  yield* readOperationReceiptRecords(getAccountsBaseDir(configDir));
}

export function* readOperationReceiptRecords(baseDir: string, path?: string): Generator<FileReceiptRecord, void> {
  const shared = readRecords(baseDir, path);
  const legacy = new Map<typeof shared, FileReceiptRecord>();
  try {
    // Shared rows follow the lock's write order. Older per-profile journals only have timestamps to order them across files.
    let next = shared.next();
    while (!next.done && next.value.profile !== undefined) {
      yield next.value;
      next = shared.next();
    }
    if (!next.done) legacy.set(shared, { ...next.value, profile: null });

    const root = getProfilesRoot(baseDir);
    if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      const profiles = readdirSync(root, { withFileTypes: true });
      for (const profile of profiles) {
        if (!profile.isDirectory() || !isValidAccountName(profile.name)) continue;
        const dir = join(root, profile.name);
        if (!lstatSync(join(dir, FILE_RECEIPTS_FILENAME), { throwIfNoEntry: false })?.isFile()) continue;
        const journal = readRecords(dir, path);
        const head = journal.next();
        if (!head.done) legacy.set(journal, { ...head.value, profile: profile.name });
      }
    }

    // Merge only heads so the order within each legacy file survives clock adjustments.
    while (legacy.size > 0) {
      let latest: readonly [typeof shared, FileReceiptRecord] | undefined;
      for (const entry of legacy) {
        if (latest === undefined || Date.parse(entry[1].at) > Date.parse(latest[1].at)) latest = entry;
      }
      if (!latest) break;
      const [journal, record] = latest;
      yield record;
      const head = journal.next();
      if (head.done) legacy.delete(journal);
      else legacy.set(journal, { ...head.value, profile: head.value.profile === undefined ? record.profile : head.value.profile });
    }
  } finally {
    shared.return();
    for (const journal of legacy.keys()) journal.return();
  }
}
