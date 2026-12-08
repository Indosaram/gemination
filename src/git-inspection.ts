import { lstatSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, posix, resolve, sep } from "node:path";
import { canonicalizePath } from "./canonical-path.ts";
import { dedicatedProfileCheck, profileMarker } from "./chromium-settings.ts";
import { getGitNullHooksPath } from "./platform.ts";
import { assertApprovedPath, buildSanitizedChildEnv, getSensitiveDeniedPaths, isPathInside, SecurityError } from "./security.ts";
import type { GeminationConfig } from "./types.ts";

const SAFE_GIT_ARGS = [
  "-c", "core.fsmonitor=false",
  "-c", `core.hooksPath=${getGitNullHooksPath()}`,
  "-c", "diff.external=",
  "-c", "core.pager=cat",
] as const;

const DISCOVERY_LIMIT_BYTES = 512 * 1024;
// The status listing that finds dedicated profiles must be complete to be
// trusted, and it never reaches the caller. This limit only bounds memory; on
// any real worktree the command's timeout ends the listing first.
const PROFILE_LISTING_LIMIT_BYTES = 64 * 1024 * 1024;
const CASE_INSENSITIVE_PATHS = process.platform === "win32" || process.platform === "darwin";
// Keep the current ref, upstream, and subject while omitting other worktrees' paths.
const BRANCH_FORMAT = "%(HEAD) %(refname:short) %(objectname:short) "
  + "%(if)%(upstream)%(then)[%(upstream:short)%(if)%(upstream:track)%(then): %(upstream:track,nobracket)%(end)] %(end)"
  + "%(subject)";

type GitCommandResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

type RunSubprocess = (
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  maxOutputBytes: number,
) => Promise<GitCommandResult & { readonly stdoutTruncated: boolean; readonly timedOut: boolean }>;

type GitInspectionOptions = {
  readonly config: Pick<
    GeminationConfig,
    "roots" | "readonlyRoots" | "maxOutputBytes"
  >;
  readonly configDir: string;
  readonly timeoutMs: number;
};

type GitInspectionRequest = {
  readonly action: "status" | "diff" | "log" | "branch";
  readonly staged?: boolean;
  readonly limit?: number;
};

type GitInspection = {
  readonly read: (request: GitInspectionRequest) => Promise<GitCommandResult>;
};

function gitArgs(request: GitInspectionRequest, exclusions: readonly string[]): string[] {
  const paths = exclusions.length > 0 ? ["--no-renames", "--", ":/", ...exclusions] : [];
  switch (request.action) {
    case "status":
      return ["status", "--short", "--branch", "--ignore-submodules=all", ...paths];
    case "diff":
      return ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", ...(request.staged ? ["--cached"] : []), ...paths];
    case "log":
      return ["log", "-n", String(request.limit ?? 20), "--oneline", "--decorate", "--no-notes", "--no-show-signature", "--no-patch"];
    case "branch":
      return ["branch", `--format=${BRANCH_FORMAT}`];
  }
}

// Git reports these paths relative to cwd, so they keep the naming of the approved
// folders, such as a Windows 8.3 short name that Git's own absolute paths expand.
// A path that Git cannot express relatively, such as one on another drive, stays absolute.
function canonicalGitDirectory(cwd: string, path: string): string {
  const { root } = parse(path);
  const ambiguous = isAbsolute(path) ? process.platform === "win32" && root.length <= 1 : root !== "";
  if (path === "" || ambiguous || /[\r\n\0\uFFFD]/u.test(path)) {
    throw new SecurityError("Git returned an ambiguous repository path");
  }
  try {
    return canonicalizePath(resolve(cwd, path));
  } catch (err) {
    if (err instanceof Error) throw new SecurityError("A discovered Git repository path is unavailable");
    throw err;
  }
}

export async function openApprovedGitRepository(
  cwd: string,
  options: GitInspectionOptions,
  run: RunSubprocess,
): Promise<GitInspection | null> {
  const gitBin = Bun.which("git");
  if (!gitBin) return null;

  const env = buildSanitizedChildEnv();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("GIT_")) delete env[key];
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_ALLOW_PROTOCOL = "";

  // Discovery emits newline-delimited paths. Keep the paths verbatim and reject an ambiguous frame.
  const discovery = await run([
    gitBin, ...SAFE_GIT_ARGS, "rev-parse", "--path-format=relative",
    "--show-toplevel", "--git-dir", "--git-common-dir", "--git-path", "objects", "--git-path", "index",
  ], cwd, env, options.timeoutMs, DISCOVERY_LIMIT_BYTES);
  if (discovery.timedOut || discovery.stdoutTruncated) {
    throw new SecurityError("Git repository discovery did not complete");
  }
  if (discovery.exitCode !== 0) return null;

  const lines = discovery.stdout.split(process.platform === "win32" ? /\r?\n/ : "\n");
  const [worktreePath, gitPath, commonPath, objectsPath, indexPath, terminator] = lines;
  if (lines.length !== 6 || terminator !== "" || discovery.stderr) {
    throw new SecurityError("Git returned ambiguous repository discovery output");
  }
  const worktree = canonicalGitDirectory(cwd, worktreePath);
  const gitDir = canonicalGitDirectory(cwd, gitPath);
  const commonDir = canonicalGitDirectory(cwd, commonPath);
  const objects = canonicalGitDirectory(cwd, objectsPath);
  if (!isPathInside(cwd, worktree)) {
    throw new SecurityError("Git discovered a worktree that does not contain the requested directory");
  }
  // Git opens the index separately from these directories. It must be the worktree's own
  // index, and later commands read only that file.
  if (basename(indexPath) !== "index" || canonicalGitDirectory(cwd, dirname(indexPath)) !== gitDir) {
    throw new SecurityError("Git reported an index outside the repository directory");
  }
  const index = join(gitDir, "index");

  const directories = new Set([cwd, worktree, gitDir, commonDir, objects]);
  const verifyRepository = (): string[] => {
    const deniedPaths = getSensitiveDeniedPaths(options.configDir);
    const policy = {
      roots: [...options.config.roots, ...(options.config.readonlyRoots ?? [])],
      deniedPaths,
    };
    try {
      for (const directory of directories) {
        if (canonicalizePath(directory) !== directory || !statSync(directory).isDirectory()) {
          throw new SecurityError("Git repository location changed during inspection");
        }
        assertApprovedPath(directory, policy);
      }
      const alternates = lstatSync(join(objects, "info", "alternates"), { throwIfNoEntry: false });
      if (alternates && (!alternates.isFile() || alternates.size > 0)) {
        throw new SecurityError("Git alternate object storage cannot be verified");
      }
      const indexStat = lstatSync(index, { throwIfNoEntry: false });
      if (indexStat && !indexStat.isFile()) {
        throw new SecurityError("Git index cannot be verified");
      }
      // Git follows a split index's shared file while it reads the index, before any later
      // check. Every entry of the Git directory whose name a case-folding volume could open
      // as `sharedindex.<hex>` must therefore be a regular file before Git runs. Names are
      // compared after compatibility normalization, without default-ignorable characters,
      // trailing dots or spaces, and without case; each check uses the entry's own listed
      // name. Other entries that merely share the prefix are left alone.
      for (const name of readdirSync(gitDir)) {
        const folded = name.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").replace(/[. ]+$/, "")
          .toUpperCase().toLowerCase();
        if (/^sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(folded) && !lstatSync(join(gitDir, name)).isFile()) {
          throw new SecurityError("Git index cannot be verified");
        }
      }
    } catch (err) {
      if (err instanceof Error) throw new SecurityError("Git repository paths must be available and within approved, unprotected workspace folders");
      throw err;
    }
    return deniedPaths;
  };

  verifyRepository();
  const worktreeDepth = worktree.split(sep).filter(Boolean).length;
  const exclude = CASE_INSENSITIVE_PATHS ? ":(top,exclude,literal,icase)" : ":(top,exclude,literal)";
  // Pin subsequent commands to the approved paths returned by discovery.
  const repoEnv = { ...env, GIT_COMMON_DIR: commonDir, GIT_OBJECT_DIRECTORY: objects, GIT_INDEX_FILE: index };
  const repoGit = [gitBin, ...SAFE_GIT_ARGS, `--git-dir=${gitDir}`, `--work-tree=${worktree}`];
  // Filter drivers run commands from config while status and diff read the worktree. Neutralize
  // every driver that repository-scoped config (local, worktree and the files they include)
  // defines; the owner's global and system drivers, such as Git LFS, stay in effect.
  const neutralizeRepositoryFilters = async (): Promise<Record<string, string>> => {
    // List every key and select drivers here: Git's own key regex skips names with bytes
    // that are not valid in the locale, which would leave such a driver active. Keys only,
    // so large unrelated values cannot exhaust the listing limit.
    const listed = await run([...repoGit, "config", "-z", "--show-scope", "--name-only", "--list"],
      cwd, repoEnv, options.timeoutMs, DISCOVERY_LIMIT_BYTES);
    if (listed.timedOut || listed.stdoutTruncated || listed.exitCode !== 0) {
      throw new SecurityError("Git filter configuration could not be read");
    }
    // Each entry is `scope NUL key NUL`. Git lowercases the section and variable names; the
    // driver name between them may hold any character, line separators included.
    const fields = listed.stdout.split("\0");
    const drivers = new Set<string>();
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [scope, key = ""] = [fields[i], fields[i + 1]];
      if (scope !== "local" && scope !== "worktree") continue;
      const variable = ["clean", "smudge", "process"].find((name) => key.endsWith(`.${name}`));
      if (!key.startsWith("filter.") || variable === undefined || key.length < "filter.".length + variable.length + 1) continue;
      const driver = key.slice("filter.".length, key.length - variable.length - 1);
      // Undecodable bytes become U+FFFD, and an override for that text would miss the real driver.
      if (driver.includes("\uFFFD")) throw new SecurityError("Git filter configuration could not be read");
      drivers.add(driver);
    }
    // Separate key and value variables keep driver names that contain `=` intact.
    const settings = [["clean", ""], ["smudge", ""], ["process", ""], ["required", "false"]] as const;
    const overrides = [...drivers].flatMap((driver) => settings.map(([name, value]) => [`filter.${driver}.${name}`, value] as const));
    return Object.fromEntries([
      ["GIT_CONFIG_COUNT", String(overrides.length)],
      ...overrides.flatMap(([key, value], position) => [[`GIT_CONFIG_KEY_${position}`, key], [`GIT_CONFIG_VALUE_${position}`, value]] as const),
    ]);
  };
  // A split index reads entries from a shared index file, which Git opens by its canonical
  // name `sharedindex.<hex>` in the repository's own Git directory. Beyond the name scan in
  // verifyRepository, which runs before Git, ask Git for the name it uses and look it up the
  // same way: the canonical name in the verified Git directory must be a regular file, as the
  // volume resolves it. Only the name is taken from Git's output; the directory it prints is
  // not interpreted.
  const verifySharedIndex = async (): Promise<void> => {
    const shared = await run([...repoGit, "rev-parse", "--shared-index-path"], cwd, repoEnv, options.timeoutMs, DISCOVERY_LIMIT_BYTES);
    if (shared.timedOut || shared.stdoutTruncated || shared.exitCode !== 0 || shared.stderr) {
      throw new SecurityError("Git index cannot be verified");
    }
    const path = shared.stdout.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "");
    if (path === "") return;
    const name = path.match(/(?:^|[\\/])(sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64}))$/)?.[1];
    if (!name || !lstatSync(join(gitDir, name), { throwIfNoEntry: false })?.isFile()) {
      throw new SecurityError("Git index cannot be verified");
    }
  };
  // Dedicated browser profiles in the worktree stay out of status and diff,
  // wherever Git keeps their marker: a profile's tracked files show even when
  // its marker is ignored. The profiles are found among the paths status
  // reports, under the repository's own untracked-files setting, so ignored
  // trees are not walked. Porcelain paths are relative to the worktree, as
  // `top` pathspecs take them.
  const dedicatedProfiles = async (exclusions: readonly string[], env: NodeJS.ProcessEnv): Promise<Set<string>> => {
    const listed = await run([...repoGit, "status", "--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=all", "--", ":/", ...exclusions],
      cwd, env, options.timeoutMs, PROFILE_LISTING_LIMIT_BYTES);
    if (listed.timedOut || listed.stdoutTruncated || listed.exitCode !== 0) {
      throw new SecurityError("Git could not list dedicated browser profiles");
    }
    const inProfile = dedicatedProfileCheck();
    const profiles = new Set<string>();
    for (const entry of listed.stdout.split("\0")) {
      if (entry === "") continue;
      const segments = entry.slice(3).replace(/\/$/, "").split("/");
      // Undecodable bytes become U+FFFD, and a check of that text would miss the profile.
      if (entry[2] !== " " || segments.includes("") || entry.includes("\uFFFD")) {
        throw new SecurityError("Git could not list dedicated browser profiles");
      }
      if (!inProfile(join(worktree, ...segments))) continue;
      // The outermost marked folder; each check also covers the folder's parents.
      // None in the worktree: a marker appeared above it after the repository check.
      const depth = segments.findIndex((_, index) => inProfile(join(worktree, ...segments.slice(0, index + 1))));
      if (depth < 0) throw new SecurityError("Git repository paths must be available and within approved, unprotected workspace folders");
      profiles.add(`${exclude}${segments.slice(0, depth + 1).join("/")}`);
    }
    return profiles;
  };
  // Profiles Git still holds although their folder left the worktree: a
  // marker, or the `Local State` file every Chromium user-data folder has, in
  // the index or, once there is a commit, in HEAD. Git runs in the requested
  // folder, so names come from the worktree root, as `top` pathspecs take them.
  const committedProfiles = async (env: NodeJS.ProcessEnv): Promise<string[]> => {
    const head = await run([...repoGit, "rev-parse", "--verify", "-q", "HEAD"], cwd, env, options.timeoutMs, DISCOVERY_LIMIT_BYTES);
    if (head.timedOut || head.stdoutTruncated || (head.exitCode !== 0 && head.exitCode !== 1)) {
      throw new SecurityError("Git could not list dedicated browser profiles");
    }
    const listed = await run([...repoGit, "ls-files", "-z", "--full-name", "--cached", ...(head.exitCode === 0 ? ["--with-tree=HEAD"] : []), "--",
      `:(top,glob,icase)**/${profileMarker}`, ":(top,glob,icase)**/Local State"], cwd, env, options.timeoutMs, DISCOVERY_LIMIT_BYTES);
    if (listed.timedOut || listed.stdoutTruncated || listed.exitCode !== 0) {
      throw new SecurityError("Git could not list dedicated browser profiles");
    }
    return listed.stdout.split("\0").filter(Boolean).map((path) => {
      const profile = posix.dirname(path);
      // A repository that is itself a profile has no part to show.
      if (profile === "." || path.includes("\uFFFD")) throw new SecurityError("Git could not list dedicated browser profiles");
      return `${exclude}${profile}`;
    });
  };
  // A running browser writes its profile while Git runs. Listing again
  // afterwards finds a profile that appeared meanwhile; the output stands only
  // when the listing did not grow.
  const withoutProfiles = async <T>(exclusions: readonly string[], env: NodeJS.ProcessEnv,
    inspect: (paths: readonly string[]) => Promise<T>): Promise<T> => {
    const committed = await committedProfiles(env);
    const profiles = await dedicatedProfiles(exclusions, env);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await inspect([...exclusions, ...committed, ...profiles]);
      const after = await dedicatedProfiles(exclusions, env);
      if ([...after].every((profile) => profiles.has(profile))) return result;
      for (const profile of after) profiles.add(profile);
    }
    throw new SecurityError("Git could not list dedicated browser profiles");
  };
  return {
    async read(request) {
      const exclusions = verifyRepository()
        .filter((path) => isPathInside(path, worktree, process.platform, CASE_INSENSITIVE_PATHS))
        .map((path) => `${exclude}${path.split(sep).filter(Boolean).slice(worktreeDepth).join("/")}`);
      await verifySharedIndex();
      const env = { ...repoEnv, ...await neutralizeRepositoryFilters() };
      const inspect = (paths: readonly string[]) => run([...repoGit, ...gitArgs(request, paths)],
        cwd, env, options.timeoutMs, options.config.maxOutputBytes);
      const result = request.action === "status" || request.action === "diff"
        ? await withoutProfiles(exclusions, env, inspect) : await inspect(exclusions);
      verifyRepository();
      const succeeded = result.exitCode === 0 && !result.timedOut;
      return {
        exitCode: result.timedOut ? 1 : result.exitCode,
        stdout: succeeded ? result.stdout : "",
        stderr: result.timedOut ? "Git inspection timed out" : succeeded ? "" : "Git inspection failed",
      };
    },
  };
}
