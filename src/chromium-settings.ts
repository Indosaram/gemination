import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { asideBinding, browserEnvironment } from "./aside-environment.ts";
import { ProviderError } from "./provider-release.ts";

const standardFamilies = ["chrome", "edge", "brave", "chromium"] as const;
export const family = z.enum([...standardFamilies, "ego-lite"]);
export type ChromiumFamily = z.infer<typeof family>;
export interface BrowserOptions {
  readonly browser?: string;
  readonly browserBin?: string;
  readonly browserProfileDir?: string;
  readonly browserHeadless?: boolean;
}
export const chromiumBinding = asideBinding.pick({ GEMINATION_GOOGLE_ACCOUNT: true, GEMINATION_ASIDE_MODE_ID: true }).extend({
  GEMINATION_BROWSER: family,
  GEMINATION_CHROME_BIN: z.string().refine(isAbsolute),
  GEMINATION_BROWSER_PROFILE_DIR: z.string().refine(isAbsolute),
  GEMINATION_BROWSER_HEADLESS: z.enum(["0", "1"]),
});
export type ChromiumBinding = z.infer<typeof chromiumBinding>;
const browsers = {
  chrome: { app: ["Google Chrome", "Google Chrome Canary"], exe: "Google/Chrome/Application/chrome.exe", path: ["google-chrome", "google-chrome-stable"] },
  edge: { app: ["Microsoft Edge"], exe: "Microsoft/Edge/Application/msedge.exe", path: ["microsoft-edge", "microsoft-edge-stable"] },
  brave: { app: ["Brave Browser"], exe: "BraveSoftware/Brave-Browser/Application/brave.exe", path: ["brave-browser", "brave-browser-stable"] },
  chromium: { app: ["Chromium"], exe: "Chromium/Application/chrome.exe", path: ["chromium", "chromium-browser"] },
  "ego-lite": { app: ["ego lite"], exe: "Citro Labs/ego lite/Application/ego.exe", path: [] },
} as const;

export function findChromium(binary: { readonly kind?: ChromiumFamily; readonly override?: string }, env = process.env, platform: string = process.platform) {
  // Never auto-open an agent browser (and its first-run onboarding) as the ordinary Studio shell.
  if (binary.kind === "ego-lite" && platform !== "darwin" && platform !== "win32") return null;
  if (binary.override !== undefined) return Bun.which(binary.override) ?? null;
  const kinds = binary.kind ? [binary.kind] : standardFamilies;
  for (const kind of kinds) {
    const candidate = browsers[kind];
    let paths: string[];
    if (platform === "darwin") {
      const userApps = join(env.HOME ?? homedir(), "Applications");
      const roots = kind === "ego-lite" ? [userApps, "/Applications"] : ["/Applications", userApps];
      paths = roots.flatMap(root => candidate.app.map(app => join(root, `${app}.app`, "Contents/MacOS", app)));
    } else if (platform === "win32") {
      paths = [env.PROGRAMFILES ?? "C:\\Program Files", env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", env.LOCALAPPDATA]
        .filter((root): root is string => Boolean(root)).map(root => join(root, candidate.exe));
      // Chrome and unbranded Chromium both call their binary chrome.exe;
      // do not silently select the other brand from PATH.
      if (kind === "brave" || kind === "edge") paths.push(basename(candidate.exe));
    } else paths = [...candidate.path, ...candidate.path.map(name => join("/usr/bin", name)), ...(kind === "chromium" ? ["/snap/bin/chromium"] : [])];
    for (const path of paths) {
      const found = Bun.which(path);
      if (found) return found;
    }
  }
  return null;
}

export function chromiumUserDataRoots(): string[] {
  const home = homedir();
  if (process.platform === "darwin") {
    const support = join(home, "Library", "Application Support");
    return [
      join(support, "Google", "Chrome"),
      join(support, "Chromium"),
      join(support, "BraveSoftware", "Brave-Browser"),
      join(support, "Microsoft Edge"),
    ];
  }
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    return [
      join(local, "Google", "Chrome", "User Data"),
      join(local, "Chromium", "User Data"),
      join(local, "BraveSoftware", "Brave-Browser", "User Data"),
      join(local, "Microsoft", "Edge", "User Data"),
    ];
  }
  const config = process.env.XDG_CONFIG_HOME ?? join(home, ".config");
  return [
    join(config, "google-chrome"),
    join(config, "chromium"),
    join(config, "BraveSoftware", "Brave-Browser"),
    join(config, "microsoft-edge"),
  ];
}

export function egoUserDataDir(platform: string = process.platform): string | undefined {
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "Citro Labs", "ego lite");
  if (platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Citro Labs", "ego lite", "User Data");
  return undefined;
}


export function browserKind(options: BrowserOptions) {
  const value = options.browser ?? process.env.GEMINATION_BROWSER;
  if (value === undefined) return undefined;
  const parsed = family.safeParse(value);
  if (!parsed.success) throw new ProviderError(`--browser / GEMINATION_BROWSER: choose ${family.options.join(", ")}.`);
  if (parsed.data === "ego-lite" && process.platform !== "darwin" && process.platform !== "win32") {
    throw new ProviderError("ego lite is available only on macOS and Windows.");
  }
  return parsed.data;
}

// The gateway browser, executable or dedicated directory was chosen. A bare
// GEMINATION_CHROME_BIN keeps its earlier meaning: the Studio window's browser.
export function browserSelected(options: BrowserOptions): boolean {
  return options.browser !== undefined || options.browserBin !== undefined || options.browserProfileDir !== undefined
    || process.env.GEMINATION_BROWSER !== undefined || process.env.GEMINATION_BROWSER_PROFILE_DIR !== undefined;
}

export function chromiumOptions(configDir: string, options: BrowserOptions) {
  const kind = browserKind(options);
  const executable = findChromium({ kind, override: options.browserBin ?? process.env.GEMINATION_CHROME_BIN });
  if (!executable) throw new ProviderError(`Install ${kind ?? "a Chromium browser"} or specify its executable with --browser-bin / GEMINATION_CHROME_BIN.`);
  const custom = options.browserProfileDir ?? process.env.GEMINATION_BROWSER_PROFILE_DIR;
  if (custom !== undefined && !isAbsolute(custom)) throw new ProviderError("--browser-profile-dir / GEMINATION_BROWSER_PROFILE_DIR must be an absolute dedicated directory.");
  const profileDir = custom ?? join(configDir, "browser-profile");
  const value = options.browserHeadless === undefined ? process.env.GEMINATION_BROWSER_HEADLESS ?? "0" : options.browserHeadless ? "1" : "0";
  const headless = z.enum(["0", "1"]).safeParse(value);
  if (!headless.success) throw new ProviderError("GEMINATION_BROWSER_HEADLESS must be 0 (window) or 1 (headless).");
  return { kind, executable: resolve(executable), profileDir: resolve(profileDir), headless: headless.data };
}

// Claim only a new directory, or the fixed legacy Gemination browser-profile
// during an explicit visible login. CDP itself never adopts an existing profile.
const marker = ".gemination-browser-v1";
// A volume may open the marker under another spelling: a case variant (ſ for
// s included), a name with an NTFS stream suffix or trailing dots and spaces,
// or one with ignorable code points. Folded as git-inspection folds index
// names, which refuses a few names that a volume keeps apart.
const isMarkerName = (name: string): boolean => name.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "")
  .replace(/:.*$/, "").replace(/[. ]+$/, "").toUpperCase().toLowerCase() === marker;

// Workspace tools refuse a claimed profile wherever it is and whichever
// process chose it: a marker in the path or an ancestor is the evidence. They
// also refuse any path that names a marker, so a tool cannot plant one. A
// check that cannot complete refuses.
export function dedicatedProfileCheck(): (path: string) => boolean {
  const known = new Map<string, boolean>();
  const marked = (path: string): boolean => {
    let result = known.get(path);
    if (result === undefined) {
      let found = isMarkerName(basename(path));
      if (!found) {
        try {
          found = lstatSync(join(path, marker), { throwIfNoEntry: false }) !== undefined;
        } catch (error) {
          found = !(error instanceof Error && "code" in error && error.code === "ENOTDIR");
        }
      }
      const parent = dirname(path);
      result = found || (parent !== path && marked(parent));
      known.set(path, result);
    }
    return result;
  };
  return path => marked(resolve(path));
}

const otherOwner = "The dedicated browser profile directory or a parent folder belongs to another user. Choose a new directory you own.";
const unverifiedOwner = "Could not verify the owner and permissions of the dedicated browser profile directory.";
const openToOthers = `Other users can open the dedicated browser profile. ${process.platform === "win32" ? "Remove other accounts from its permissions" : "Make it private to you again (chmod 700)"} before using it.`;
const cannotKeepPrivate = "The dedicated browser profile directory must stay private to you. Choose a volume that keeps file permissions.";
// Windows: the profile and each existing parent belong to the user,
// Administrators (what an elevated process creates), SYSTEM or TrustedInstaller.
// A claim replaces the profile's access list with full control for the user,
// Administrators and SYSTEM, as Windows protects a user profile folder. Exit 3:
// another owner; 4: another account can open it. CREATOR OWNER and OWNER RIGHTS
// stand for the trusted owner; app container SIDs (S-1-15-) for the user's
// sandboxed processes. Encoded, so no command-line quoting reaches it.
const windowsPrivacyCheck = Buffer.from(`$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.SecurityIdentifier]
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$owners = @($user, 'S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
$dir = [System.IO.DirectoryInfo]::new($env:GEMINATION_PROFILE_PATH)
for ($parent = $dir; $parent; $parent = $parent.Parent) {
  if ($parent.Exists -and ($owners -notcontains $parent.GetAccessControl('Owner').GetOwner($sid).Value)) { exit 3 }
}
if (-not $dir.Exists) { exit 0 }
if ($env:GEMINATION_PROFILE_CLAIM -eq '1') {
  $acl = [System.Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($account in $owners[0..2]) {
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid::new($account), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
  }
  $dir.SetAccessControl($acl)
}
$allowed = $owners + @('S-1-3-0', 'S-1-3-4')
foreach ($rule in $dir.GetAccessControl('Access').GetAccessRules($true, $true, $sid)) {
  $account = $rule.IdentityReference.Value
  if ($rule.AccessControlType -eq 'Allow' -and ($allowed -notcontains $account) -and -not $account.StartsWith('S-1-15-')) { exit 4 }
}`, "utf16le").toString("base64");

// Another local user must not prepare, read or replace the profile that will
// hold the signed-in session. The profile and each parent are the user's (on
// POSIX a parent may be root's, and root's shared folders need the sticky
// bit). A claim makes the profile private first. A missing profile checks
// only its parents.
function keepPrivate(dir: string, claim: boolean): void {
  if (process.platform === "win32") {
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    let exitCode: number | null;
    try {
      exitCode = Bun.spawnSync([powershell, "-NoProfile", "-NonInteractive", "-EncodedCommand", windowsPrivacyCheck], {
        env: { ...browserEnvironment(), GEMINATION_PROFILE_PATH: dir, GEMINATION_PROFILE_CLAIM: claim ? "1" : "0" },
        stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 30_000,
      }).exitCode;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw new ProviderError(unverifiedOwner);
    }
    if (exitCode === 3) throw new ProviderError(otherOwner);
    if (exitCode === 4) throw new ProviderError(claim ? cannotKeepPrivate : openToOthers);
    if (exitCode !== 0) throw new ProviderError(unverifiedOwner);
    return;
  }
  const uid = process.getuid?.();
  if (uid === undefined) throw new ProviderError(unverifiedOwner);
  for (let path = dir; ; path = dirname(path)) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && stat.uid !== uid && (path === dir || stat.uid !== 0 || ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0))) {
      throw new ProviderError(otherOwner);
    }
    if (dirname(path) === path) break;
  }
  if (!existsSync(dir)) return;
  if (claim) chmodSync(dir, 0o700);
  if ((lstatSync(dir).mode & 0o077) !== 0) throw new ProviderError(claim ? cannotKeepPrivate : openToOthers);
}

const attachRefusal = "Refusing to attach to an existing browser profile. Use a new directory and log in there once.";

export function dedicatedDirectory(path: string, executable: string, access: { readonly legacyLoginDir?: string; readonly requireOwned?: boolean } = {}): string {
  if (!isAbsolute(path) || lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new ProviderError("A dedicated, non-linked browser profile directory is required.");
  const canonical = (dir: string): string => existsSync(dir) ? realpathSync(dir) : join(canonical(dirname(dir)), basename(dir));
  const dir = canonical(resolve(path));
  // Never create or claim a directory *inside* a daily browser profile,
  // including nonstandard roots and their numbered profiles. Names only.
  if (dir === canonical(homedir()) || dirname(dir) === dir) throw new ProviderError("Choose a new dedicated directory, not a home or volume root.");
  // Reject ego lite's daily root without listing its profiles in Studio.
  const normalRoots = chromiumUserDataRoots();
  const egoRoot = egoUserDataDir();
  if (egoRoot) normalRoots.push(egoRoot);
  for (const normal of normalRoots) {
    const rel = relative(canonical(normal), dir);
    if (rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))) {
      throw new ProviderError("Refusing the browser's normal user-data directory. Choose a separate dedicated directory.");
    }
  }
  for (let parent = dir; ; parent = dirname(parent)) {
    if ((parent !== dir && existsSync(join(parent, "Local State"))) || existsSync(join(parent, "Preferences"))) {
      throw new ProviderError("Refusing a personal browser profile. Choose a new dedicated directory.");
    }
    if (dirname(parent) === parent) break;
  }
  const existing = lstatSync(dir, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) throw new ProviderError(attachRefusal);
  const proof = `${dir}\n${realpathSync(executable)}\n`;
  const file = join(dir, marker);
  const claimed = existing && lstatSync(file, { throwIfNoEntry: false });
  if (claimed) {
    keepPrivate(dir, false);
    if (!claimed.isFile() || claimed.uid !== existing.uid || claimed.size !== Buffer.byteLength(proof) || readFileSync(file, "utf8") !== proof) {
      throw new ProviderError("The dedicated profile belongs to another directory or browser executable.");
    }
    return dir;
  }
  if (access.requireOwned) throw new ProviderError("Open a new ego lite profile with 'provider login --browser ego-lite' before starting the gateway.");
  const legacy = access.legacyLoginDir && dir === join(canonical(resolve(access.legacyLoginDir)), "browser-profile");
  if (existing && readdirSync(dir).length && !legacy) throw new ProviderError(attachRefusal);
  if (!existing) {
    // POSIX creates nothing under another user's folder. A Windows claim checks
    // the parents in the same PowerShell run that sets the access list.
    if (process.platform !== "win32") keepPrivate(dir, false);
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
    // Fails if the directory appeared after the check; the claim checks parents made meanwhile.
    mkdirSync(dir, { mode: 0o700 });
  }
  keepPrivate(dir, true);
  // Another user may have written into the directory before it became private.
  if (readdirSync(dir).length && !legacy) throw new ProviderError(attachRefusal);
  writeFileSync(file, proof, { flag: "wx", mode: 0o600 });
  return dir;
}
