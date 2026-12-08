import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getAccountsBaseDir } from "./accounts.ts";
import { ensureDirSecure } from "./config.ts";
import { sha256 } from "./file-receipts.ts";

const SNAPSHOT_DIRNAME = "file-snapshots";
const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024;
const MAX_SNAPSHOT_COUNT = 128;
const MAX_SNAPSHOT_TOTAL_BYTES = 64 * 1024 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

interface SnapshotEntry {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}

export function getSnapshotDir(configDir: string): string {
  return join(getAccountsBaseDir(configDir), SNAPSHOT_DIRNAME);
}

function pruneSnapshots(dir: string, keepPath?: string): void {
  const entries: SnapshotEntry[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".bin")) continue;
    const full = join(dir, name);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    entries.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
  }
  entries.sort((left, right) => {
    if (left.path === keepPath) return -1;
    if (right.path === keepPath) return 1;
    return right.mtimeMs - left.mtimeMs;
  });
  let keptBytes = 0;
  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx];
    if (!entry) continue;
    if (idx >= MAX_SNAPSHOT_COUNT || keptBytes + entry.size > MAX_SNAPSHOT_TOTAL_BYTES) {
      try {
        rmSync(entry.path, { force: true });
      } catch {
        // Ignore transient OS locks on older snapshot blobs.
      }
      continue;
    }
    keptBytes += entry.size;
  }
}

export function captureFileSnapshot(
  configDir: string,
  filePath: string,
  beforeSha256: string | null,
  knownBytes?: Uint8Array,
): boolean {
  if (!beforeSha256 || !SHA256_HEX_RE.test(beforeSha256)) return false;
  const dir = getSnapshotDir(configDir);
  ensureDirSecure(dir);
  const dest = join(dir, `${beforeSha256}.bin`);
  if (existsSync(dest)) {
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (existing && !existing.isSymbolicLink() && existing.isFile()) {
      const now = new Date();
      try {
        utimesSync(dest, now, now);
      } catch {
        // Best-effort LRU touch.
      }
      return true;
    }
  }
  let bytes: Uint8Array;
  if (knownBytes !== undefined) {
    if (knownBytes.byteLength > MAX_SNAPSHOT_BYTES) return false;
    bytes = knownBytes;
  } else {
    const st = lstatSync(filePath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_SNAPSHOT_BYTES) return false;
    bytes = readFileSync(filePath);
  }
  if (sha256(bytes) !== beforeSha256) return false;
  const tmp = join(dir, `.${beforeSha256}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    writeFileSync(tmp, bytes, { mode: 0o600 });
    renameSync(tmp, dest);
  } catch (err) {
    rmSync(tmp, { force: true });
    if (hasFileSnapshot(configDir, beforeSha256)) return true;
    throw err;
  }
  pruneSnapshots(dir, dest);
  return true;
}

export function readFileSnapshot(configDir: string, sha256Hex: string): Buffer | null {
  if (!SHA256_HEX_RE.test(sha256Hex)) return null;
  const dest = join(getSnapshotDir(configDir), `${sha256Hex}.bin`);
  const st = lstatSync(dest, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_SNAPSHOT_BYTES) return null;
  const bytes = readFileSync(dest);
  return sha256(bytes) === sha256Hex ? bytes : null;
}

export function hasFileSnapshot(configDir: string, beforeSha256: string | null): boolean {
  if (beforeSha256 === null) return true;
  if (!SHA256_HEX_RE.test(beforeSha256)) return false;
  const dest = join(getSnapshotDir(configDir), `${beforeSha256}.bin`);
  const st = lstatSync(dest, { throwIfNoEntry: false });
  return Boolean(st && !st.isSymbolicLink() && st.isFile() && st.size <= MAX_SNAPSHOT_BYTES);
}
