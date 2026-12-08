import {
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { SecurityError } from "./security-error.ts";

const MAX_CANONICALIZE_HOPS = 32;

export type OnDiskNameCache = Map<
  string,
  { readonly exact: Set<string>; readonly folded: Map<string, string> }
>;

export interface CanonicalizePathOptions {
  readonly allowMissing?: boolean;
  readonly caseCache?: OnDiskNameCache;
}

export function getErrnoCode(err: unknown): string | undefined {
  if (err instanceof Error && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return undefined;
}

/**
 * Fold one path segment for case/normalization-insensitive comparison.
 *
 * APFS ignores both, so `toLowerCase()` alone is not enough: an NFC spelling of
 * a name stored as NFD survives `toLowerCase()` unchanged and stops prefix
 * matching against the denied list, letting a protected directory through.
 */
export function foldForComparison(name: string): string {
  return name.normalize("NFC").toUpperCase().toLowerCase();
}

/** Strip Win32 extended/device prefixes (`\\?\`, `\\.\`), ADS suffixes (`:stream`), and trailing dots/spaces. */
export function normalizeWin32ComparisonPath(resolvedPath: string): string {
  const unprefixed = resolvedPath
    .replace(/^\\\\[?.]\\UNC\\/i, "\\\\")
    .replace(/^\\\\[?.]\\([A-Za-z]:)/, "$1");
  const { root, segments } = splitAbsolutePath(unprefixed, win32);
  const cleaned = segments
    .map((segment) => segment.replace(/:.*$/, "").replace(/[. ]+$/, ""))
    .filter(Boolean);
  return `${root}${cleaned.join(win32.sep)}`;
}

/**
 * Split an absolute path into the volume/root prefix and its remaining segments.
 *
 * Keeping the parsed root matters on Windows: splitting `C:\Users\x` on the raw
 * separator yields a leading `C:` segment that reconstructs as a drive-relative
 * path (`\C:`), so every `lstat` misses and canonicalization silently degrades
 * to the lexical path.
 */
export function splitAbsolutePath(
  absolute: string,
  pathImpl: typeof posix | typeof win32,
): { readonly root: string; readonly segments: readonly string[] } {
  const { root } = pathImpl.parse(absolute);
  return { root, segments: absolute.slice(root.length).split(pathImpl.sep).filter(Boolean) };
}

function resolveOnDiskName(
  directory: string,
  name: string,
  cache: OnDiskNameCache,
): string {
  if (cache.size > 4096) cache.clear();
  let entries = cache.get(directory);
  if (!entries) {
    const exact = new Set<string>();
    const folded = new Map<string, string>();
    try {
      for (const entry of readdirSync(directory)) {
        exact.add(entry);
        const key = foldForComparison(entry);
        if (!folded.has(key)) folded.set(key, entry);
      }
    } catch (err) {
      if (getErrnoCode(err) === undefined) throw err;
      // Unreadable directory: keep the caller's spelling when lstat already succeeded.
    }
    entries = { exact, folded };
    cache.set(directory, entries);
  }
  if (entries.exact.has(name)) return name;
  return entries.folded.get(foldForComparison(name)) ?? name;
}

function canonicalizeDarwin(
  absolute: string,
  allowMissing: boolean,
  hops: number,
  caseCache: OnDiskNameCache,
): string {
  if (hops > MAX_CANONICALIZE_HOPS) {
    throw new SecurityError(`Too many symbolic links while resolving path: ${absolute}`);
  }

  const { root, segments } = splitAbsolutePath(absolute, posix);
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    const rawSegment = segments[i];
    if (!rawSegment) continue;
    let stats: Stats;
    try {
      // Probe lstat before readdir so case-sensitive volumes never fold missing names
      // and missing denied paths skip directory listing altogether.
      stats = lstatSync(join(current, rawSegment));
    } catch (err) {
      if (allowMissing && getErrnoCode(err) === "ENOENT") {
        return join(current, ...segments.slice(i));
      }
      throw err;
    }

    const onDiskName = resolveOnDiskName(current, rawSegment, caseCache);
    const next = join(current, onDiskName);
    if (stats.isSymbolicLink()) {
      const linkTarget = readlinkSync(next);
      const resolvedLink = resolve(dirname(next), linkTarget);
      const remainder = segments.slice(i + 1);
      return canonicalizeDarwin(
        remainder.length > 0 ? join(resolvedLink, ...remainder) : resolvedLink,
        allowMissing,
        hops + 1,
        caseCache,
      );
    }
    current = next;
  }
  return current;
}

function canonicalizeNonDarwin(absolute: string, allowMissing: boolean): string {
  const trailing: string[] = [];
  let cursor = absolute;
  for (;;) {
    try {
      const canonicalAncestor = realpathSync(cursor);
      return trailing.length > 0 ? join(canonicalAncestor, ...trailing) : canonicalAncestor;
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === "ELOOP") {
        throw new SecurityError(`Too many symbolic links while resolving path: ${absolute}`);
      }
      if (!allowMissing || code !== "ENOENT") throw err;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return absolute;
    trailing.unshift(basename(cursor));
    cursor = parent;
  }
}

/**
 * Canonicalize a path while avoiding macOS `realpath(2)` stalls on FileProvider trees.
 */
export function canonicalizePath(
  target: string,
  options: CanonicalizePathOptions = {},
): string {
  const absolute = resolve(target);
  const allowMissing = options.allowMissing ?? false;
  if (process.platform === "darwin") {
    return canonicalizeDarwin(absolute, allowMissing, 0, options.caseCache ?? new Map());
  }
  return canonicalizeNonDarwin(absolute, allowMissing);
}
