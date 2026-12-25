import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from "node:path";
import { getAccountsBaseDir } from "./accounts.ts";
import {
  canonicalizePath,
  foldForComparison,
  getErrnoCode,
  normalizeWin32ComparisonPath,
  splitAbsolutePath,
  type OnDiskNameCache,
} from "./canonical-path.ts";
import { chromiumUserDataRoots, dedicatedProfileCheck, egoUserDataDir } from "./chromium-settings.ts";
import { ensureDirSecure, expandTilde } from "./config.ts";
import { maskSecrets } from "./secrets-shield.ts";
import { SecurityError } from "./security-error.ts";
import type { AuditEntry } from "./types.ts";

const MAX_SYMLINK_HOPS = 16;

export { canonicalizePath, normalizeWin32ComparisonPath, SecurityError, splitAbsolutePath };

export function resolvePosixShell(): string {
  const candidates = [process.env.SHELL?.trim(), "/bin/zsh", "/bin/bash", "/bin/sh"];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return "/bin/sh";
}

export function buildSanitizedChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    switch (name.toUpperCase()) {
      case "GEMINATION_PIN":
      case "GEMINATION_CONFIG_DIR":
      case "GEMINATION_PROVIDER_API_KEY":
      case "GEMINATION_PROVIDER_ADMIN_TOKEN":
      case "GEMINATION_ASIDE_PROFILE":
      case "GEMINATION_BROWSER":
      case "GEMINATION_CHROME_BIN":
      case "GEMINATION_BROWSER_PROFILE_DIR":
      case "GEMINATION_BROWSER_HEADLESS":
      case "GEMINATION_GOOGLE_ACCOUNT":
      case "GEMINATION_ASIDE_MODE_ID":
      case "GEMINATION_ABKIT_BIN":
      case "GEMINATION_ABKIT_DATA_DIR":
      case "GEMINATION_ABKIT_PROFILE":
        delete env[name];
    }
  }
  return env;
}

function canonicalizeIfPossible(target: string, caseCache?: OnDiskNameCache): string {
  try {
    return canonicalizePath(target, { allowMissing: true, caseCache });
  } catch (err) {
    if (err instanceof SecurityError || getErrnoCode(err) !== undefined) {
      return target;
    }
    throw err;
  }
}

function tryLstat(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return null;
    }
    throw new SecurityError(`Invalid path (${code ?? "error"}): ${target}`);
  }
}

export function isPathInside(
  candidate: string,
  parent: string,
  targetPlatform: string = process.platform,
  caseInsensitive: boolean = targetPlatform === "win32",
): boolean {
  const pathImpl = targetPlatform === "win32" ? win32 : posix;
  let normCandidate = targetPlatform === "win32"
    ? normalizeWin32ComparisonPath(pathImpl.resolve(candidate))
    : pathImpl.resolve(candidate);
  let normParent = targetPlatform === "win32"
    ? normalizeWin32ComparisonPath(pathImpl.resolve(parent))
    : pathImpl.resolve(parent);
  if (caseInsensitive) {
    normCandidate = foldForComparison(normCandidate);
    normParent = foldForComparison(normParent);
  }
  if (normCandidate === normParent) return true;
  const prefix = normParent.endsWith(pathImpl.sep) ? normParent : `${normParent}${pathImpl.sep}`;
  return normCandidate.startsWith(prefix);
}

export function getSensitiveDeniedPaths(
  configDir: string,
  targetPlatform: string = process.platform,
): string[] {
  const home = homedir();
  const stateHome = process.env.XDG_STATE_HOME?.trim() || join(home, ".local", "state");
  const candidates = [
    join(home, ".ssh"),
    join(home, ".gnupg"),
    join(home, ".aws"),
    join(home, ".config", "gh"),
    join(home, ".config", "gcloud"),
    join(home, ".config", "gemination"),
    join(stateHome, "gemination"),
    join(home, ".kube"),
    join(home, ".docker"),
    join(home, ".npmrc"),
    join(home, ".netrc"),
    join(home, ".git-credentials"),
    configDir,
    getAccountsBaseDir(configDir),
    ...chromiumUserDataRoots(targetPlatform),
  ];
  for (const dedicated of [process.env.GEMINATION_BROWSER_PROFILE_DIR, process.env.GEMINATION_ABKIT_DATA_DIR]) {
    if (dedicated && isAbsolute(dedicated)) candidates.push(dedicated);
  }
  const egoRoot = egoUserDataDir(targetPlatform);
  if (egoRoot) candidates.push(egoRoot);

  if (targetPlatform === "darwin") {
    candidates.push(
      join(home, "Library", "Keychains"),
      join(home, "Library", "Safari"),
      "/etc/shadow",
      "/etc/sudoers",
    );
  } else if (targetPlatform === "win32") {
    const appData = process.env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    candidates.push(
      join(appData, "gemination"),
      "C:\\Windows\\System32\\config",
    );
  } else {
    candidates.push(
      join(home, ".local", "share", "keyrings"),
      "/etc/shadow",
      "/etc/sudoers",
    );
  }

  const caseCache: OnDiskNameCache = new Map();
  const absolutePaths = candidates.map((candidate) => resolve(candidate));
  return [...new Set([...absolutePaths, ...absolutePaths.map((p) => canonicalizeIfPossible(p, caseCache))])];
}

const DARWIN_VOLUMES_ROOT = "/Volumes";
const DARWIN_DENIED_SYSTEM_VOLUMES = new Set(
  ["Macintosh HD", "Recovery", "Preboot", "VM"].map((name) => foldForComparison(name)),
);

export interface DarwinVolumesPolicyOptions {
  readonly platform?: string;
  readonly volumesRoot?: string;
  readonly isMountedVolume?: (volumePath: string, volumesRoot: string) => boolean;
}

function defaultIsMountedVolume(volumePath: string, volumesRoot: string): boolean {
  try {
    const rootStat = lstatSync(volumesRoot);
    const volStat = lstatSync(volumePath);
    if (!rootStat.isDirectory() || !volStat.isDirectory() || volStat.isSymbolicLink()) {
      return false;
    }
    return volStat.dev !== rootStat.dev;
  } catch {
    return false;
  }
}

export function getDarwinVolumesDeniedReason(
  canonicalTarget: string,
  options: DarwinVolumesPolicyOptions = {},
): string | null {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return null;

  const volumesRoot = posix.resolve(options.volumesRoot ?? DARWIN_VOLUMES_ROOT);
  if (!isPathInside(canonicalTarget, volumesRoot, "darwin", true)) return null;

  const rootSegs = splitAbsolutePath(volumesRoot, posix).segments;
  const targetSegs = splitAbsolutePath(canonicalTarget, posix).segments;
  if (targetSegs.length <= rootSegs.length) {
    return null;
  }

  const volumeName = targetSegs[rootSegs.length]!;
  const foldedVolume = foldForComparison(volumeName);
  if (DARWIN_DENIED_SYSTEM_VOLUMES.has(foldedVolume)) {
    return `points to a protected system volume (${posix.join(volumesRoot, volumeName)})`;
  }

  const subSegments = targetSegs.slice(rootSegs.length + 1);
  const foldedSub = subSegments.map((seg) => foldForComparison(seg));

  for (const seg of foldedSub) {
    if (seg === ".backupdb" || seg.endsWith(".backupdb") || seg === ".timemachine") {
      return `points to a protected backup subtree (${seg})`;
    }
  }

  if (foldedSub[0] === "users" && foldedSub.length >= 3) {
    const third = foldedSub[2];
    if (third === ".ssh" || third === ".aws") {
      return `points to a protected user secret path (Users/*/${third})`;
    }
    if (third === ".config" && foldedSub[3] === "gemination") {
      return "points to a protected user secret path (Users/*/.config/gemination)";
    }
    if (third === "library" && foldedSub[3] === "keychains") {
      return "points to a protected user secret path (Users/*/Library/Keychains)";
    }
  }

  return null;
}

export function assertDarwinVolumesPolicy(
  canonicalTarget: string,
  inputPath = canonicalTarget,
  options: DarwinVolumesPolicyOptions = {},
): void {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return;

  const volumesRoot = posix.resolve(options.volumesRoot ?? DARWIN_VOLUMES_ROOT);
  if (!isPathInside(canonicalTarget, volumesRoot, "darwin", true)) return;

  const deniedReason = getDarwinVolumesDeniedReason(canonicalTarget, options);
  if (deniedReason) {
    throw new SecurityError(`Access denied: "${inputPath}" ${deniedReason}`);
  }

  const rootSegs = splitAbsolutePath(volumesRoot, posix).segments;
  const targetSegs = splitAbsolutePath(canonicalTarget, posix).segments;
  if (targetSegs.length <= rootSegs.length) {
    return;
  }

  const volumeName = targetSegs[rootSegs.length]!;
  const volumePath = posix.join(volumesRoot, volumeName);
  const checkMounted = options.isMountedVolume ?? defaultIsMountedVolume;
  if (!checkMounted(volumePath, volumesRoot)) {
    throw new SecurityError(
      `Access denied: "${inputPath}" targets an unmounted or non-existent volume (${volumePath})`,
    );
  }
}

// One check per tool call or directory walk: sensitive paths, and dedicated
// gateway browser profiles wherever the process that claimed them put them.
export function protectedPathCheck(configDir: string): (path: string) => boolean {
  const deniedPaths = getSensitiveDeniedPaths(configDir);
  const inBrowserProfile = dedicatedProfileCheck();
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  return (path) => deniedPaths.some((denied) => isPathInside(path, denied, process.platform, caseInsensitive))
    || inBrowserProfile(path)
    || getDarwinVolumesDeniedReason(path) !== null;
}

export interface ResolveSafePathOptions {
  allowMissingLeaf?: boolean;
  configDir?: string;
  readonlyRoots?: readonly string[];
  requireWrite?: boolean;
  volumesPolicy?: DarwinVolumesPolicyOptions;
}

function normalizedRootLength(root: string): number {
  const pathImpl = process.platform === "win32" ? win32 : posix;
  const resolved = process.platform === "win32"
    ? normalizeWin32ComparisonPath(win32.resolve(root))
    : posix.resolve(root);
  return process.platform === "win32" || process.platform === "darwin"
    ? foldForComparison(resolved).length
    : resolved.length;
}

export function isPathWritable(
  canonicalTarget: string,
  writableRoots: readonly string[],
  readonlyRoots: readonly string[] = [],
): boolean {
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  let bestWritable = 0;
  for (const root of writableRoots) {
    if (isPathInside(canonicalTarget, root, process.platform, caseInsensitive)) {
      bestWritable = Math.max(bestWritable, normalizedRootLength(root));
    }
  }
  if (bestWritable === 0) return false;
  for (const roRoot of readonlyRoots) {
    if (
      isPathInside(canonicalTarget, roRoot, process.platform, caseInsensitive) &&
      normalizedRootLength(roRoot) >= bestWritable
    ) {
      return false;
    }
  }
  return true;
}

function resolveTargetPath(
  absoluteTarget: string,
  originalInput: string,
  allowMissingLeaf: boolean,
  depth = 0,
): string {
  if (depth > MAX_SYMLINK_HOPS) {
    throw new SecurityError(`Too many symbolic links while resolving path: ${originalInput}`);
  }
  if (process.platform === "win32") {
    for (const seg of splitAbsolutePath(absoluteTarget, win32).segments) {
      if (seg.includes(":") || /[. ]$/.test(seg)) {
        throw new SecurityError(`Invalid Windows path segment in ${originalInput}`);
      }
    }
  }

  const directStat = tryLstat(absoluteTarget);
  if (directStat) {
    if (directStat.isSymbolicLink()) {
      const linkTarget = readlinkSync(absoluteTarget);
      const nextTarget = resolve(dirname(absoluteTarget), linkTarget);
      return resolveTargetPath(nextTarget, originalInput, allowMissingLeaf, depth + 1);
    }
    return canonicalizePath(absoluteTarget);
  }

  if (!allowMissingLeaf) {
    throw new SecurityError(`Path does not exist: ${originalInput}`);
  }

  const trailingSegments: string[] = [];
  let cursor = absoluteTarget;
  while (true) {
    const ancestorStat = tryLstat(cursor);
    if (ancestorStat) {
      if (ancestorStat.isSymbolicLink()) {
        const linkTarget = readlinkSync(cursor);
        const resolvedAncestor = resolve(dirname(cursor), linkTarget);
        const rejoined = trailingSegments.length > 0
          ? join(resolvedAncestor, ...trailingSegments)
          : resolvedAncestor;
        return resolveTargetPath(rejoined, originalInput, allowMissingLeaf, depth + 1);
      }
      const canonicalAncestor = canonicalizePath(cursor);
      return trailingSegments.length > 0
        ? join(canonicalAncestor, ...trailingSegments)
        : canonicalAncestor;
    }

    const parent = dirname(cursor);
    if (parent === cursor) {
      throw new SecurityError(`No existing ancestor directory for path: ${absoluteTarget}`);
    }
    const segment = basename(cursor);
    if (segment === ".." || segment === ".") {
      throw new SecurityError(`Invalid path traversal segment in ${absoluteTarget}`);
    }
    trailingSegments.unshift(segment);
    cursor = parent;
  }
}

export function assertApprovedPath(
  canonicalTarget: string,
  policy: {
    readonly roots: readonly string[];
    readonly deniedPaths: readonly string[];
    readonly volumesPolicy?: DarwinVolumesPolicyOptions;
  },
  inputPath = canonicalTarget,
): void {
  const { roots, deniedPaths, volumesPolicy } = policy;
  if (roots.length === 0) {
    throw new SecurityError("No allowed workspace roots configured");
  }
  const insideRoot = roots.some((root) => {
    if (!isAbsolute(root) || !isPathInside(canonicalTarget, root)) return false;
    try {
      return canonicalizePath(root) === root && lstatSync(root).isDirectory();
    } catch (err) {
      if (err instanceof Error && "code" in err) return false;
      throw err;
    }
  });
  if (!insideRoot) {
    throw new SecurityError(
      `Access denied: "${inputPath}" resolves outside allowed workspace roots (${roots.join(", ")})`,
    );
  }

  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  for (const denied of deniedPaths) {
    if (isPathInside(canonicalTarget, denied, process.platform, caseInsensitive)) {
      throw new SecurityError(`Access denied: "${inputPath}" points to a protected path (${denied})`);
    }
  }
  if (dedicatedProfileCheck()(canonicalTarget)) {
    throw new SecurityError(`Access denied: "${inputPath}" points to a dedicated browser profile`);
  }
  assertDarwinVolumesPolicy(canonicalTarget, inputPath, volumesPolicy);
}

export function resolveSafePath(
  inputPath: string,
  roots: readonly string[],
  defaultCwd: string,
  options: ResolveSafePathOptions = {},
): string {
  if (!inputPath || typeof inputPath !== "string") {
    throw new SecurityError("Path must be a non-empty string");
  }
  if (inputPath.includes("\0")) {
    throw new SecurityError("Path contains NUL byte");
  }
  const readonlyRoots = options.readonlyRoots ?? [];
  const allRoots = [...roots, ...readonlyRoots];
  if (allRoots.length === 0) {
    throw new SecurityError("No allowed workspace roots configured");
  }

  const expanded = isAbsolute(inputPath) ? inputPath : expandTilde(inputPath.trim());
  const absoluteTarget = resolve(defaultCwd, expanded);

  const canonicalTarget = resolveTargetPath(
    absoluteTarget,
    inputPath,
    Boolean(options.allowMissingLeaf),
  );

  const configDir = options.configDir ?? join(homedir(), ".config", "gemination");
  assertApprovedPath(
    canonicalTarget,
    { roots: allRoots, deniedPaths: getSensitiveDeniedPaths(configDir), volumesPolicy: options.volumesPolicy },
    inputPath,
  );
  if (options.requireWrite && !isPathWritable(canonicalTarget, roots, readonlyRoots)) {
    throw new SecurityError(`Write access denied: "${inputPath}" is inside a read-only workspace root`);
  }

  return canonicalTarget;
}

// A command run by this server is its child: stopping the Gemination service kills the shell
// before any follow-up `bootstrap`/`start` runs, leaving the service unloaded for good.
const SELF_SERVICE_STOP_REASON =
  "Stopping or unloading the Gemination service from inside Gemination kills this server before it can come back. Restart it in place instead: `launchctl kickstart -k gui/$(id -u)/com.gemination.agent` (macOS) or `systemctl --user restart gemination` (Linux).";

const WHOLE_COMMAND_CATASTROPHIC_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: "Fork bomb pattern is blocked",
  },
];

const SEGMENT_CATASTROPHIC_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /(^|[;&|\s])(?:[^\s;&|]*\/)?(mkfs(\.[a-z0-9]+)?|newfs_[a-z0-9]+)\b/,
    reason: "Filesystem formatting commands are blocked",
  },
  {
    pattern: /(^|[;&|\s])dd\b[^\n]*\bof=\/dev\/(disk|rdisk|sd[a-z]|nvme|hd[a-z])/,
    reason: "Raw block-device write via dd is blocked",
  },
  {
    pattern: /(^|[;&|\s])diskutil\s+(eraseDisk|eraseVolume|partitionDisk|zeroDisk)\b/i,
    reason: "Destructive diskutil partition/erase commands are blocked",
  },
  {
    pattern: /(^|[;&|\s])(?:Remove-Item|ri|del|rd)\b[^\n]*(?:-Recurse\b[^\n]*-Force\b|-Force\b[^\n]*-Recurse\b)[^\n]*(\s+["']?[a-zA-Z]:[/\\](\*|\s|["']|$)|["']?~[/\\]?["']?(\s|$)|\$HOME\b|\$env:USERPROFILE\b)/i,
    reason: "Destructive PowerShell recursive delete targeting root or user profile is blocked",
  },
  {
    pattern: /(^|[;&|\s])(?:Remove-Item|ri)\b[^\n]*(\s+["']?[a-zA-Z]:[/\\](\*|\s|["'])|\$env:USERPROFILE\b)[^\n]*(?:-Recurse\b[^\n]*-Force\b|-Force\b[^\n]*-Recurse\b)/i,
    reason: "Destructive PowerShell recursive delete targeting root or user profile is blocked",
  },
  {
    pattern: /(^|[;&|\s])(rd|rmdir)\s+[^\n]*(?:\/s\b[^\n]*\/q\b|\/q\b[^\n]*\/s\b)[^\n]*(\s+["']?[a-zA-Z]:[/\\](Windows\b|[/\\]|\s|["']|$)|%(USERPROFILE|SystemRoot|WINDIR)%)/i,
    reason: "Destructive cmd rd /s /q targeting drive root or system directory is blocked",
  },
  {
    pattern: /(^|[;&|\s])(format\s+[a-zA-Z]:|diskpart\b|Stop-Computer\b|Restart-Computer\b)/i,
    reason: "Destructive Windows disk or power command is blocked",
  },
];

const CATASTROPHIC_RM_TARGET_PATTERNS = [
  /^\/+\*?$/,
  /^~(?:\/+\*?)?$/,
  /^\$\{?HOME\}?(?:\/+\*?)?$/,
];

function getCatastrophicRmReason(executable: string, args: readonly string[]): string | null {
  if (executable !== "rm") return null;
  let hasRecursive = false;
  let hasForce = false;
  let hasNoPreserveRoot = false;
  let afterDoubleDash = false;
  const targets: string[] = [];

  for (const arg of args) {
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("--")) {
      if (arg === "--recursive") hasRecursive = true;
      else if (arg === "--force") hasForce = true;
      else if (arg === "--no-preserve-root") hasNoPreserveRoot = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg.length > 1) {
      const flags = arg.slice(1);
      if (/[rR]/.test(flags)) hasRecursive = true;
      if (flags.includes("f")) hasForce = true;
      continue;
    }
    targets.push(arg);
  }

  if (hasNoPreserveRoot) {
    return "rm --no-preserve-root is blocked";
  }
  if (hasRecursive && hasForce) {
    for (const target of targets) {
      if (CATASTROPHIC_RM_TARGET_PATTERNS.some((re) => re.test(target))) {
        return "Catastrophic recursive delete targeting root or home directory";
      }
    }
  }
  return null;
}

const POWER_COMMANDS = new Set(["shutdown", "shutdown.exe", "reboot", "halt", "poweroff"]);
const SHELL_PREFIX_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "while",
  "until",
  "do",
  "coproc",
  "builtin",
  "!",
  "{",
  "}",
]);
const COMMAND_WRAPPERS = new Set(["sudo", "doas", "env", "exec", "command", "nohup", "time"]);
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const REDIR_PREFIX_RE = /^(?:\d*[<>]+.*|&[<>].*)$/;
const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-T", "--command-timeout", "-U", "--other-user", "-R", "--chroot", "-D", "--chdir"]),
  doas: new Set(["-u", "-C"]),
  env: new Set(["-u", "--unset", "-C", "--chdir", "-a", "--argv0"]),
  exec: new Set(["-a"]),
};
const SUDO_SHORT_VALUE_CHARS = new Set(["u", "g", "C", "h", "p", "r", "t", "T", "U", "R", "D"]);

function collectRawSegments(
  input: string,
  start: number,
  stopAtParen: boolean,
  segments: string[],
): number {
  let buf = "";
  let i = start;
  let parenDepth = 0;

  while (i < input.length) {
    const ch = input[i]!;
    if (stopAtParen) {
      if (ch === "(") {
        parenDepth += 1;
        buf += ch;
        i += 1;
        continue;
      }
      if (ch === ")") {
        if (parenDepth === 0) {
          if (buf.trim()) segments.push(buf);
          return i + 1;
        }
        parenDepth -= 1;
        buf += ch;
        i += 1;
        continue;
      }
    }

    if (ch === "\\") {
      buf += ch;
      if (i + 1 < input.length) {
        buf += input[i + 1]!;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === "'") {
      const ansiC = i > 0 && input[i - 1] === "$";
      buf += ch;
      i += 1;
      while (i < input.length && input[i] !== "'") {
        if (ansiC && input[i] === "\\" && i + 1 < input.length) {
          buf += input[i]! + input[i + 1]!;
          i += 2;
          continue;
        }
        buf += input[i]!;
        i += 1;
      }
      if (i < input.length && input[i] === "'") {
        buf += "'";
        i += 1;
      }
      continue;
    }

    if (ch === '"') {
      buf += ch;
      i += 1;
      while (i < input.length && input[i] !== '"') {
        const inner = input[i]!;
        if (inner === "\\") {
          buf += inner + (i + 1 < input.length ? input[i + 1]! : "");
          i += i + 1 < input.length ? 2 : 1;
          continue;
        }
        if (inner === "$" && input[i + 1] === "(") {
          i = collectRawSegments(input, i + 2, true, segments);
          buf += "$(...)";
          continue;
        }
        if (inner === "`") {
          let bt = "";
          i += 1;
          while (i < input.length && input[i] !== "`") {
            if (input[i] === "\\" && i + 1 < input.length) {
              const next = input[i + 1]!;
              bt += next === "`" || next === "\\" || next === "$" || next === '"' ? next : `\\${next}`;
              i += 2;
              continue;
            }
            bt += input[i]!;
            i += 1;
          }
          if (i < input.length && input[i] === "`") i += 1;
          collectRawSegments(bt, 0, false, segments);
          buf += " ";
          continue;
        }
        buf += inner;
        i += 1;
      }
      if (i < input.length && input[i] === '"') {
        buf += '"';
        i += 1;
      }
      continue;
    }

    if (ch === "$" && input[i + 1] === "(") {
      i = collectRawSegments(input, i + 2, true, segments);
      buf += "$(...)";
      continue;
    }

    if (ch === "$" && input[i + 1] === "{") {
      buf += "${";
      i += 2;
      let braceDepth = 1;
      while (i < input.length && braceDepth > 0) {
        const inner = input[i]!;
        if (inner === "\\" && i + 1 < input.length) {
          buf += inner + input[i + 1]!;
          i += 2;
          continue;
        }
        if (inner === "{") braceDepth += 1;
        else if (inner === "}") braceDepth -= 1;
        buf += inner;
        i += 1;
      }
      continue;
    }

    if (ch === "`") {
      let bt = "";
      i += 1;
      while (i < input.length && input[i] !== "`") {
        if (input[i] === "\\" && i + 1 < input.length) {
          const next = input[i + 1]!;
          bt += next === "`" || next === "\\" || next === "$" ? next : `\\${next}`;
          i += 2;
          continue;
        }
        bt += input[i]!;
        i += 1;
      }
      if (i < input.length && input[i] === "`") i += 1;
      collectRawSegments(bt, 0, false, segments);
      if (buf.trim()) segments.push(buf);
      buf = "";
      continue;
    }

    if (ch === ";" || ch === "&" || ch === "|" || ch === "\n" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      if (buf.trim()) segments.push(buf);
      buf = "";
      i += 1;
      continue;
    }

    buf += ch;
    i += 1;
  }

  if (buf.trim()) segments.push(buf);
  return i;
}

function splitSegmentTokens(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i]!;
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      i += 1;
      continue;
    }
    if (ch === "\\") {
      cur += ch + (i + 1 < segment.length ? segment[i + 1]! : "");
      i += i + 1 < segment.length ? 2 : 1;
      continue;
    }
    if (ch === "'") {
      const ansiC = i > 0 && segment[i - 1] === "$";
      cur += ch;
      i += 1;
      while (i < segment.length && segment[i] !== "'") {
        if (ansiC && segment[i] === "\\" && i + 1 < segment.length) {
          cur += segment[i]! + segment[i + 1]!;
          i += 2;
          continue;
        }
        cur += segment[i]!;
        i += 1;
      }
      if (i < segment.length && segment[i] === "'") {
        cur += "'";
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      cur += ch;
      i += 1;
      while (i < segment.length && segment[i] !== '"') {
        if (segment[i] === "\\" && i + 1 < segment.length) {
          cur += segment[i]! + segment[i + 1]!;
          i += 2;
          continue;
        }
        cur += segment[i]!;
        i += 1;
      }
      if (i < segment.length && segment[i] === '"') {
        cur += '"';
        i += 1;
      }
      continue;
    }
    cur += ch;
    i += 1;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function unquoteCommandWord(token: string): string {
  const looksLikeWinPath = /^["']?[A-Za-z]:[/\\]|^["']?\\\\/.test(token);
  let out = "";
  let i = 0;
  while (i < token.length) {
    const ch = token[i]!;
    if (ch === "$" && token[i + 1] === "'") {
      i += 2;
      while (i < token.length && token[i] !== "'") {
        if (token[i] === "\\" && i + 1 < token.length) {
          out += token[i + 1]!;
          i += 2;
        } else {
          out += token[i]!;
          i += 1;
        }
      }
      if (i < token.length && token[i] === "'") i += 1;
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < token.length && token[i] !== "'") {
        out += token[i]!;
        i += 1;
      }
      if (i < token.length && token[i] === "'") i += 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < token.length && token[i] !== '"') {
        if (!looksLikeWinPath && token[i] === "\\" && i + 1 < token.length) {
          out += token[i + 1]!;
          i += 2;
        } else {
          out += token[i]!;
          i += 1;
        }
      }
      if (i < token.length && token[i] === '"') i += 1;
      continue;
    }
    if (!looksLikeWinPath && ch === "\\" && i + 1 < token.length) {
      out += token[i + 1]!;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseSegmentCommand(segment: string): { readonly executable: string; readonly args: readonly string[] } | null {
  const tokens = splitSegmentTokens(segment);
  let activeWrapper: string | null = null;
  let skipNextToken = false;
  let skipNextRedirTarget = false;

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const rawToken = tokens[idx] ?? "";
    if (skipNextRedirTarget) {
      skipNextRedirTarget = false;
      continue;
    }
    if (skipNextToken) {
      skipNextToken = false;
      continue;
    }
    if (rawToken === "<" || rawToken === ">" || rawToken === ">>") {
      skipNextRedirTarget = true;
      continue;
    }
    if (REDIR_PREFIX_RE.test(rawToken)) {
      if (/^\d*[<>]+$/.test(rawToken)) {
        skipNextRedirTarget = true;
      }
      continue;
    }

    const token = unquoteCommandWord(rawToken);
    if (!token) continue;

    if (SHELL_PREFIX_KEYWORDS.has(token)) {
      activeWrapper = null;
      continue;
    }
    if (ENV_ASSIGNMENT_RE.test(token)) {
      continue;
    }
    if (activeWrapper && token.startsWith("-")) {
      if (activeWrapper === "command" && (token === "-v" || token === "-V")) {
        return null;
      }
      const valueFlags = WRAPPER_VALUE_FLAGS[activeWrapper];
      if (valueFlags && valueFlags.has(token)) {
        skipNextToken = true;
      } else if (
        activeWrapper === "sudo"
        && /^-[A-Za-z]+$/.test(token)
        && SUDO_SHORT_VALUE_CHARS.has(token[token.length - 1] ?? "")
      ) {
        skipNextToken = true;
      }
      continue;
    }

    const base = token.replace(/^.*[/\\]/, "").toLowerCase();
    if (COMMAND_WRAPPERS.has(base)) {
      activeWrapper = base;
      continue;
    }

    const args: string[] = [];
    let skipArgRedir = false;
    for (let argIdx = idx + 1; argIdx < tokens.length; argIdx += 1) {
      const rawArg = tokens[argIdx] ?? "";
      if (skipArgRedir) {
        skipArgRedir = false;
        continue;
      }
      if (rawArg === "<" || rawArg === ">" || rawArg === ">>" || /^\d*[<>]+$/.test(rawArg)) {
        skipArgRedir = true;
        continue;
      }
      if (REDIR_PREFIX_RE.test(rawArg)) {
        continue;
      }
      const unquoted = unquoteCommandWord(rawArg);
      if (unquoted) {
        args.push(unquoted);
      }
    }
    return { executable: base, args };
  }
  return null;
}

const LAUNCHCTL_STOP_SUBCOMMANDS = new Set(["bootout", "unload", "remove", "stop"]);
const SYSTEMCTL_IMMEDIATE_STOP_SUBCOMMANDS = new Set(["stop", "kill"]);
const SYSTEMCTL_NOW_STOP_SUBCOMMANDS = new Set(["disable", "mask"]);
const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
const GEMINATION_LABEL_RE = /(?:^|[/:\\])com\.gemination\.agent(?:\b|\.plist$|$)/i;
const GEMINATION_UNIT_RE = /^(?:.*[/\\])?gemination(?:[-.@][a-zA-Z0-9._-]*)?(?:\.service)?$/i;
const LAUNCHD_BARE_DOMAIN_RE = /^(?:gui|user)\/\d+\/?$/i;

function extractShellInlineScript(executable: string, args: readonly string[]): string | null {
  if (!SHELL_INTERPRETERS.has(executable)) return null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) {
      return args[i + 1] ?? null;
    }
    if (!arg.startsWith("-")) break;
  }
  return null;
}

function isSelfServiceStopInvocation(executable: string, args: readonly string[]): boolean {
  if (executable === "launchctl") {
    let launchArgs = args;
    if (launchArgs[0]?.toLowerCase() === "asuser" && launchArgs.length >= 2) {
      launchArgs = launchArgs.slice(2);
      const nested = launchArgs[0]?.replace(/^.*[/\\]/, "").toLowerCase();
      if (nested === "launchctl") {
        launchArgs = launchArgs.slice(1);
      }
    }
    const sub = (launchArgs[0] ?? "").toLowerCase();
    if (!LAUNCHCTL_STOP_SUBCOMMANDS.has(sub)) return false;
    const rest = launchArgs.slice(1);
    if (rest.some((arg) => GEMINATION_LABEL_RE.test(arg))) {
      return true;
    }
    const nonFlags = rest.filter((arg) => !arg.startsWith("-"));
    if (sub === "bootout" && nonFlags.length === 1 && LAUNCHD_BARE_DOMAIN_RE.test(nonFlags[0] ?? "")) {
      return true;
    }
    return false;
  }

  if (executable === "systemctl") {
    const flags: string[] = [];
    const positionals: string[] = [];
    let afterDoubleDash = false;
    for (const arg of args) {
      if (!afterDoubleDash && arg === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith("-")) {
        flags.push(arg);
      } else {
        positionals.push(arg);
      }
    }
    const sub = (positionals[0] ?? "").toLowerCase();
    const isStopLike =
      SYSTEMCTL_IMMEDIATE_STOP_SUBCOMMANDS.has(sub) ||
      (SYSTEMCTL_NOW_STOP_SUBCOMMANDS.has(sub) && flags.includes("--now"));
    if (!isStopLike) return false;
    return positionals.slice(1).some((unit) => GEMINATION_UNIT_RE.test(unit));
  }

  return false;
}

function classifyCommandSafety(command: string, depth = 0): string | null {
  if (depth > 4) return null;
  const segments: string[] = [];
  collectRawSegments(command, 0, false, segments);
  for (const segment of segments) {
    for (const rule of SEGMENT_CATASTROPHIC_PATTERNS) {
      if (rule.pattern.test(segment)) {
        return rule.reason;
      }
    }
    const parsed = parseSegmentCommand(segment);
    if (!parsed) continue;
    const rmReason = getCatastrophicRmReason(parsed.executable, parsed.args);
    if (rmReason) {
      return rmReason;
    }
    if (POWER_COMMANDS.has(parsed.executable)) {
      return "System power/reboot commands are blocked";
    }
    if (isSelfServiceStopInvocation(parsed.executable, parsed.args)) {
      return SELF_SERVICE_STOP_REASON;
    }
    const inlineScript = extractShellInlineScript(parsed.executable, parsed.args);
    if (inlineScript) {
      const nestedHit = classifyCommandSafety(inlineScript, depth + 1);
      if (nestedHit) return nestedHit;
    }
  }
  return null;
}

export function checkCommandSafety(command: string): void {
  const trimmed = command.trim();
  if (!trimmed) {
    throw new SecurityError("Command must not be empty");
  }
  if (trimmed.includes("\0")) {
    throw new SecurityError("Command contains NUL byte");
  }
  const flattened = trimmed.replace(/\\\r?\n/g, "").replace(/`\r?\n/g, " ");
  for (const rule of WHOLE_COMMAND_CATASTROPHIC_PATTERNS) {
    if (rule.pattern.test(trimmed) || rule.pattern.test(flattened)) {
      throw new SecurityError(`Blocked dangerous command: ${rule.reason}`);
    }
  }
  const reason = classifyCommandSafety(trimmed) ?? classifyCommandSafety(flattened);
  if (reason) {
    throw new SecurityError(`Blocked dangerous command: ${reason}`);
  }
}

export function redactSecrets(input: string): string {
  return maskSecrets(
    input
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
      .replace(/(client_secret|refresh_token|access_token|pin)=([^\s&]+)/gi, "$1=[REDACTED]"),
  ).text;
}

export class AuditLogger {
  private readonly auditPath: string;

  constructor(configDir: string) {
    ensureDirSecure(configDir);
    this.auditPath = join(configDir, "audit.jsonl");
  }

  log(entry: Omit<AuditEntry, "ts">): void {
    const record: AuditEntry = {
      ts: new Date().toISOString(),
      ...entry,
      summary: redactSecrets(entry.summary).slice(0, 500),
      error: entry.error ? redactSecrets(entry.error).slice(0, 500) : undefined,
    };
    try {
      appendFileSync(this.auditPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      try {
        chmodSync(this.auditPath, 0o600);
      } catch {
        // Ignore chmod errors on unsupported filesystems.
      }
    } catch {
      // Never crash tool execution on audit write failure.
    }
  }

  readRecent(limit = 30): AuditEntry[] {
    if (!existsSync(this.auditPath) || limit <= 0) {
      return [];
    }
    try {
      const raw = readFileSync(this.auditPath, "utf8");
      const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
      const sliced = lines.slice(-limit);
      const entries: AuditEntry[] = [];
      for (let i = sliced.length - 1; i >= 0; i -= 1) {
        try {
          const parsed = JSON.parse(sliced[i]!) as AuditEntry;
          if (parsed && typeof parsed.ts === "string" && typeof parsed.tool === "string") {
            entries.push(parsed);
          }
        } catch {
          // Skip malformed JSONL line.
        }
      }
      return entries;
    } catch {
      return [];
    }
  }
}
