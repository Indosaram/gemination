import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync, type Stats } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { asideBinding, browserEnvironment } from "./aside-environment.ts";
import { canonicalizePath, foldForComparison, getErrnoCode, normalizeWin32ComparisonPath } from "./canonical-path.ts";
import { ProviderError } from "./provider-release.ts";
import { browserProxyFromEnv, resolveBrowserProxy } from "./browser-proxy.ts";

const standardFamilies = ["chrome", "edge", "brave", "chromium"] as const;
export const family = z.enum([...standardFamilies, "ego-lite"]);
export type ChromiumFamily = z.infer<typeof family>;
export interface BrowserOptions {
  readonly browser?: string;
  readonly browserBin?: string;
  readonly browserProfileDir?: string;
  readonly browserHeadless?: boolean;
  readonly proxyServer?: string;
  readonly proxyUsernameEnv?: string;
  readonly proxyPasswordEnv?: string;
}
export const chromiumBinding = asideBinding.pick({ GEMINATION_GOOGLE_ACCOUNT: true, GEMINATION_ASIDE_MODE_ID: true }).extend({
  GEMINATION_BROWSER: family,
  GEMINATION_CHROME_BIN: z.string().refine(isAbsolute),
  GEMINATION_BROWSER_PROFILE_DIR: z.string().refine(isAbsolute),
  GEMINATION_BROWSER_HEADLESS: z.enum(["0", "1"]),
  GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: z.literal("1").optional(),
  GEMINATION_BROWSER_PROXY_SERVER: z.string().optional(),
  GEMINATION_BROWSER_PROXY_USERNAME: z.string().optional(),
  GEMINATION_BROWSER_PROXY_PASSWORD: z.string().optional(),
}).superRefine((binding, ctx) => {
  try { browserProxyFromEnv(binding); }
  catch { ctx.addIssue({ code: "custom", message: "Invalid browser proxy binding." }); }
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

export function chromiumUserDataRoots(targetPlatform: string = process.platform): string[] {
  const home = homedir();
  if (targetPlatform === "darwin") {
    const support = join(home, "Library", "Application Support");
    return [
      join(support, "Google", "Chrome"),
      join(support, "Google", "Chrome Canary"),
      join(support, "Chromium"),
      join(support, "BraveSoftware", "Brave-Browser"),
      join(support, "Microsoft Edge"),
    ];
  }
  if (targetPlatform === "win32") {
    const local = process.env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
    return [
      join(local, "Google", "Chrome", "User Data"),
      join(local, "Google", "Chrome SxS", "User Data"),
      join(local, "Chromium", "User Data"),
      join(local, "BraveSoftware", "Brave-Browser", "User Data"),
      join(local, "Microsoft", "Edge", "User Data"),
    ];
  }
  const roots = [process.env.XDG_CONFIG_HOME?.trim(), join(home, ".config")].filter((dir): dir is string => Boolean(dir));
  return [...new Set(roots.flatMap((config) => [
    join(config, "google-chrome"),
    join(config, "chromium"),
    join(config, "BraveSoftware", "Brave-Browser"),
    join(config, "microsoft-edge"),
  ]))];
}

export function egoUserDataDir(platform: string = process.platform): string | undefined {
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "Citro Labs", "ego lite");
  if (platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Citro Labs", "ego lite", "User Data");
  return undefined;
}


export function browserKind(options: BrowserOptions) {
  const value = options.browser ?? process.env.GEMINATION_BROWSER;
  if (value === undefined) return undefined;
  if (value === "abkit") {
    throw new ProviderError("ABKit serves only 'provider serve' and 'provider login'. Studio and account windows open a Chromium-family browser: unset GEMINATION_BROWSER for them or choose " + family.options.join(", ") + ".");
  }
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
    || options.proxyServer !== undefined || options.proxyUsernameEnv !== undefined || options.proxyPasswordEnv !== undefined
    || process.env.GEMINATION_BROWSER !== undefined || process.env.GEMINATION_BROWSER_PROFILE_DIR !== undefined
    || process.env.GEMINATION_BROWSER_PROXY_SERVER !== undefined || process.env.GEMINATION_BROWSER_PROXY_USERNAME !== undefined || process.env.GEMINATION_BROWSER_PROXY_PASSWORD !== undefined;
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
  const explicitProxy = options.proxyServer !== undefined || options.proxyUsernameEnv !== undefined || options.proxyPasswordEnv !== undefined;
  if (explicitProxy && options.proxyServer === undefined) throw new ProviderError("--proxy-server is required with proxy credential environment references.");
  const proxy = explicitProxy ? resolveBrowserProxy({ server: options.proxyServer!, usernameEnv: options.proxyUsernameEnv, passwordEnv: options.proxyPasswordEnv }) : browserProxyFromEnv();
  return { kind, executable: resolve(executable), profileDir: resolve(profileDir), headless: headless.data, proxy };
}

// Claim only a new directory, or the fixed legacy Gemination browser-profile
// during an explicit visible login. CDP itself never adopts an existing profile.
export const profileMarker = ".gemination-browser-v1";
// A volume may open the marker under another spelling: a case variant (ſ for
// s included), a name with an NTFS stream suffix or trailing dots and spaces,
// or one with ignorable code points. Folded as git-inspection folds index
// names, which refuses a few names that a volume keeps apart.
const isMarkerName = (name: string): boolean => name.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "")
  .replace(/:.*$/, "").replace(/[. ]+$/, "").toUpperCase().toLowerCase() === profileMarker;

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
          found = lstatSync(join(path, profileMarker), { throwIfNoEntry: false }) !== undefined;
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
const openToOthers = "Other users can open the dedicated browser profile, so they may have changed it. Use a new directory and log in there once.";
const linkInside = "The dedicated browser profile holds a link to another location. Use a new directory and log in there once.";
const cannotKeepPrivate = "The dedicated browser profile directory must stay private to you. Choose a volume that keeps file permissions.";
const attachRefusal = "Refusing to attach to an existing browser profile. Use a new directory and log in there once.";
const checkTooSlow = "Checking the files of the dedicated browser profile took longer than 30 seconds. Use a new directory and log in there once.";
const parentShared = "Other users can change a folder above the dedicated browser profile. Choose a location whose folders only you can change.";
const sharedVolume = "The dedicated browser profile is on a volume that ignores ownership, so every user of this Mac can open it. Choose a volume that keeps ownership; see GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION in the README for a Mac that only you use.";
const unverifiedVolume = "Could not verify that the volume of the dedicated browser profile keeps ownership.";
const networkFolder = "Keep the dedicated browser profile on a drive of this computer, not in a network folder.";
const missingDrive = "The drive of the dedicated browser profile does not exist. Choose a folder on a drive of this computer.";
const parentLink = "A folder above the dedicated browser profile is a link, a mount point or a folder that cloud sync such as OneDrive manages. Choose a location below ordinary folders.";
const unnamedVolume = "Windows cannot name the drive of the dedicated browser profile, as with some RAM disks and virtual disks. Choose a folder on another drive.";
const unsafeLocationWarning = "Warning: GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1 skips the checks that keep other users of this Mac from opening or replacing the dedicated browser profile: that its volume keeps ownership and that no other user can change a folder above it. Use it only on a Mac that no one else uses.";
const unsafeLocationSetting = z.enum(["", "1"]).optional();

// A Mac that only its owner uses may keep the profile on a volume that ignores
// ownership, or below folders that others could change. Only 1 turns this on,
// and only macOS applies it.
export function unsafeProfileLocation(): boolean {
  const setting = unsafeLocationSetting.safeParse(process.env.GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION);
  if (!setting.success) throw new ProviderError("GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION must be 1 or unset.");
  return setting.data === "1";
}
// check: an existing profile, or on POSIX the parents of a missing one;
// preflight: read-only checks before claiming a missing Windows profile;
// claim: an existing empty profile (on Windows only the legacy one); create:
// a new profile, made private as it is created.
type ProfileAccess = "check" | "preflight" | "claim" | "create";
// Windows: the profile and each existing parent belong to the user,
// Administrators (what an elevated process creates), SYSTEM or TrustedInstaller,
// and every entry in the profile at any depth, the marker included, to the
// user, Administrators or SYSTEM; no entry is a link, whose owner Windows would
// read at its target and which the walk never follows. No other account may
// add, remove or rename entries in a parent or change its access list; at a
// volume root, where every signed-in user may create folders, it may only add
// them. The path names the folder that Windows opens (see dedicatedDirectory),
// so its root is a volume root, not a folder that a drive letter stands for,
// and no parent is a reparse point: the path goes on through a link or mount
// point to where it leads, which the check does not read, and one is left only
// if it appeared since or mounts a volume that has no drive letter. Folders
// that cloud sync such as OneDrive manages are reparse points too. A parent's
// attributes, owner and access list come from one handle on the entry itself,
// never on where a link leads, so it cannot read as one folder for some of
// them and as another for the rest. They are judged as they are when read: a
// handle that another account opened earlier, while it could still remove the
// folder, does not show in them. The program declares the native calls for
// that handle as it runs: Add-Type would load its cmdlet module on every
// check, which took over 20 seconds on a CI runner, and compiling C# starts
// the compiler and writes temporary files. Constrained Language mode, which a
// system policy such as AppLocker or WDAC sets, blocks these calls and the
// program's other .NET calls, so there the check fails and the profile is
// refused.
// A claim replaces the profile's access list with full control for the
// user, Administrators and SYSTEM, as Windows protects a user profile folder;
// a new profile and each missing parent are created with that list, so no
// other account can open them in between. Exit 3: another owner; 4: another
// account can open the profile; 5: the profile to create exists, or the one to
// claim is missing; 6: another account can change a parent; 7: a link in the
// profile; 8: a parent that is a reparse point; 9: a parent that is no folder,
// or is missing in a check or claim run or after Create, or a profile to check
// that is gone.
// CREATOR OWNER and OWNER RIGHTS stand for the trusted owner; app container
// SIDs (S-1-15-) for the user's sandboxed processes. Encoded, so no
// command-line quoting reaches it.
const windowsPrivacyCheck = Buffer.from(`$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.SecurityIdentifier]
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$owners = @($user, 'S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
$allowed = $owners + @('S-1-3-0', 'S-1-3-4')
$access = $env:GEMINATION_PROFILE_ACCESS
$dir = [System.IO.DirectoryInfo]::new($env:GEMINATION_PROFILE_PATH)
# Native calls for Read-Entry, declared as the program runs.
$builder = [AppDomain]::CurrentDomain.DefineDynamicAssembly([System.Reflection.AssemblyName]::new('GeminationNative'), 'Run').DefineDynamicModule('GeminationNative').DefineType('GeminationNative', 'Public, Sealed')
$handle = [Microsoft.Win32.SafeHandles.SafeFileHandle]
foreach ($call in @(
    @('kernel32.dll', 'CreateFileW', $handle, @([string], [int], [int], [IntPtr], [int], [int], [IntPtr])),
    @('kernel32.dll', 'GetFileInformationByHandleEx', [bool], @($handle, [int], [int[]], [int])),
    @('advapi32.dll', 'GetSecurityInfo', [int], @($handle, [int], [int], [IntPtr], [IntPtr], [IntPtr], [IntPtr], [IntPtr].MakeByRefType())),
    @('advapi32.dll', 'GetSecurityDescriptorLength', [int], @([IntPtr])),
    @('kernel32.dll', 'LocalFree', [IntPtr], @([IntPtr])))) {
  $builder.DefinePInvokeMethod($call[1], $call[0], 'Public, Static, PinvokeImpl', 'Standard', $call[2], [Type[]]$call[3], 'Winapi', 'Unicode').SetImplementationFlags('PreserveSig')
}
$native = $builder.CreateType()
# An entry's own attributes, owner and access list, all from one handle that
# never follows a link; attributes -1 for a missing name.
function Read-Entry($path) {
  # READ_CONTROL and FILE_READ_ATTRIBUTES, sharing read, write and delete;
  # OPEN_EXISTING; FILE_FLAG_BACKUP_SEMANTICS (a folder) and FILE_FLAG_OPEN_REPARSE_POINT.
  $file = $native::CreateFileW($path, 0x20080, 7, [IntPtr]::Zero, 3, 0x2200000, [IntPtr]::Zero)
  if ($file.IsInvalid) {
    # An entry that is there but cannot be opened ends the check.
    if ([System.IO.Directory]::Exists($path) -or [System.IO.File]::Exists($path)) { throw "cannot open $path" }
    return @{ Attributes = -1 }
  }
  try {
    # FileAttributeTagInfo: the attributes, then the reparse tag.
    $tag = [int[]]::new(2)
    if (-not $native::GetFileInformationByHandleEx($file, 9, $tag, 8)) { throw "cannot read the attributes of $path" }
    # SE_FILE_OBJECT; OWNER_SECURITY_INFORMATION and DACL_SECURITY_INFORMATION.
    $descriptor = [IntPtr]::Zero
    if ($native::GetSecurityInfo($file, 1, 5, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [ref]$descriptor) -ne 0) { throw "cannot read who may change $path" }
    try {
      $form = [byte[]]::new($native::GetSecurityDescriptorLength($descriptor))
      [System.Runtime.InteropServices.Marshal]::Copy($descriptor, $form, 0, $form.Length)
    } finally {
      $null = $native::LocalFree($descriptor)
    }
    return @{ Attributes = $tag[0]; Security = $form }
  } finally {
    $file.Dispose()
  }
}
# Only a run that has yet to create the profile may skip a missing parent:
# once the profile exists or Create has run ($made), every parent exists.
function Test-Parents($made) {
  for ($parent = $dir.Parent; $parent; $parent = $parent.Parent) {
    $entry = Read-Entry $parent.FullName
    $attributes = $entry.Attributes
    if ($attributes -eq -1) { if ($made) { exit 9 } else { continue } }
    if ($attributes -band 0x400) { exit 8 }
    if (-not ($attributes -band 0x10)) { exit 9 }
    $security = [System.Security.AccessControl.DirectorySecurity]::new()
    $security.SetSecurityDescriptorBinaryForm($entry.Security)
    if ($owners -notcontains $security.GetOwner($sid).Value) { exit 3 }
    # Write data, append data, delete children, delete, change permissions, take ownership, generic write and all.
    $change = if ($parent.Parent) { 0x500D0046 } else { 0x100C0040 }
    foreach ($rule in $security.GetAccessRules($true, $true, $sid)) {
      $account = $rule.IdentityReference.Value
      if ($rule.AccessControlType -eq 'Allow' -and -not ([int]$rule.PropagationFlags -band 2) -and ($allowed -notcontains $account) -and
          -not $account.StartsWith('S-1-15-') -and ([int]$rule.FileSystemRights -band $change)) { exit 6 }
    }
  }
}
if ($access -eq 'preflight') {
  # Only a missing, unclaimed profile uses preflight. Read fresh entries before
  # and after checking every existing ancestor; never create or change an ACL.
  if ((Read-Entry $dir.FullName).Attributes -ne -1) { exit 5 }
  Test-Parents $false
  if ((Read-Entry $dir.FullName).Attributes -ne -1) { exit 5 }
  exit 0
}
if ($dir.Exists -and ($owners -notcontains $dir.GetAccessControl('Owner').GetOwner($sid).Value)) { exit 3 }
# A profile to check or claim exists, and so does every folder above it.
Test-Parents ($access -ne 'create')
if ($access -eq 'check' -and -not $dir.Exists) { exit 9 }
if (($access -eq 'create' -and $dir.Exists) -or ($access -eq 'claim' -and -not $dir.Exists)) { exit 5 }
if ($access -ne 'check') {
  $acl = [System.Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($account in $owners[0..2]) {
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid::new($account), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
  }
  # Create also makes each missing parent, with the same list.
  if ($access -eq 'create') { $dir.Create($acl) } else { $dir.SetAccessControl($acl) }
  # Creating a folder that another account made meanwhile changes nothing.
  if ($owners -notcontains $dir.GetAccessControl('Owner').GetOwner($sid).Value) { exit 3 }
  # A parent that another account made, removed or linked meanwhile.
  Test-Parents $true
}
$pending = [System.Collections.Generic.Stack[System.IO.DirectoryInfo]]::new()
$pending.Push($dir)
while ($pending.Count -gt 0) {
  foreach ($entry in $pending.Pop().GetFileSystemInfos()) {
    if ($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { exit 7 }
    if ($owners[0..2] -notcontains $entry.GetAccessControl('Owner').GetOwner($sid).Value) { exit 3 }
    if ($entry -is [System.IO.DirectoryInfo]) { $pending.Push($entry) }
  }
}
foreach ($rule in $dir.GetAccessControl('Access').GetAccessRules($true, $true, $sid)) {
  $account = $rule.IdentityReference.Value
  if ($rule.AccessControlType -eq 'Allow' -and ($allowed -notcontains $account) -and -not $account.StartsWith('S-1-15-')) { exit 4 }
}`, "utf16le").toString("base64");

// macOS access-control entries grant access that the mode bits do not show,
// and a new folder inherits them from its parent. `ls -e` lists each entry as
// ` <n>: <who> [inherited] allow|deny <rights>`; these are the allow entries.
function macAccessEntries(dir: string): { readonly who: string; readonly rights: readonly string[] }[] {
  const listed = Bun.spawnSync(["/bin/ls", "-lde", dir], { env: {}, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  if (listed.exitCode !== 0) throw new ProviderError(unverifiedOwner);
  return [...listed.stdout.toString().matchAll(/^ *\d+: (.+?) (?:inherited )?allow (\S+)/gm)].map(([, who = "", rights = ""]) => ({ who, rights: rights.split(",") }));
}

// Rights that let another account add, remove or rename entries in a folder,
// or change who may.
const changeRights = ["add_file", "add_subdirectory", "delete_child", "delete", "writesecurity", "chown"];

// Another account that can add, remove or rename entries in a folder above the
// profile could replace the profile. In a sticky folder only an entry's owner
// can remove or rename it. Group write counts too: other accounts may share
// the group, and Linux shows a POSIX access list's mask in the group bits.
function othersCanChange(path: string, stat: Stats): boolean {
  if ((stat.mode & 0o1000) === 0 && (stat.mode & 0o022) !== 0) return true;
  if (process.platform !== "darwin") return false;
  const self = `user:${userInfo().username}`;
  return macAccessEntries(path).some(({ who, rights }) => who !== self && !rights.includes("only_inherit") && rights.some(right => changeRights.includes(right)));
}

// macOS reports each file on a volume that ignores ownership as owned by
// whoever asks, so no owner or mode check holds there.
function volumeKeepsOwnership(path: string): boolean {
  const read = (argv: string[]) => Bun.spawnSync(argv, { env: {}, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 10_000 });
  const df = read(["/bin/df", "-P", path]);
  const device = df.exitCode === 0 ? df.stdout.toString().split("\n")[1]?.split(" ")[0] : undefined;
  if (!device?.startsWith("/dev/")) throw new ProviderError(unverifiedVolume);
  const info = read(["/usr/sbin/diskutil", "info", "-plist", device]);
  const enabled = info.exitCode === 0 ? /<key>GlobalPermissionsEnabled<\/key>\s*<(true|false)\/>/.exec(info.stdout.toString())?.[1] : undefined;
  if (enabled === undefined) throw new ProviderError(unverifiedVolume);
  return enabled === "true";
}

// Another local user must not prepare, read or replace the profile that will
// hold the signed-in session. The profile and each parent are the user's (on
// POSIX a parent may be root's, and root's shared folders need the sticky
// bit), no other user can change a folder above it, and on macOS its volume
// keeps ownership. A claim makes an existing profile private; a new one is
// made private before anything is written to it. A missing profile checks
// only its parents.
function keepPrivate(dir: string, access: ProfileAccess): void {
  // POSIX already supports a read-only check of a missing profile's parents.
  if (access === "preflight" && process.platform !== "win32") return keepPrivate(dir, "check");
  if (process.platform === "win32") {
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    let exitCode: number | null, exitedDueToTimeout: boolean | undefined;
    try {
      ({ exitCode, exitedDueToTimeout } = Bun.spawnSync([powershell, "-NoProfile", "-NonInteractive", "-EncodedCommand", windowsPrivacyCheck], {
        env: { ...browserEnvironment(), GEMINATION_PROFILE_PATH: dir, GEMINATION_PROFILE_ACCESS: access },
        stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 30_000,
      }));
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw new ProviderError(unverifiedOwner);
    }
    // The walk visits every entry, so a slow check is not an ownership failure.
    if (exitedDueToTimeout) throw new ProviderError(checkTooSlow);
    if (exitCode === 3) throw new ProviderError(otherOwner);
    if (exitCode === 4) throw new ProviderError(access === "check" || access === "preflight" ? openToOthers : cannotKeepPrivate);
    if (exitCode === 5 && (access === "create" || access === "preflight")) throw new ProviderError(attachRefusal);
    if (exitCode === 6) throw new ProviderError(parentShared);
    if (exitCode === 7) throw new ProviderError(linkInside);
    if (exitCode === 8) throw new ProviderError(parentLink);
    if (exitCode !== 0) throw new ProviderError(unverifiedOwner);
    return;
  }
  const checkLocation = !(process.platform === "darwin" && unsafeProfileLocation());
  if (checkLocation && process.platform === "darwin") {
    let nearest = dir;
    while (!existsSync(nearest)) nearest = dirname(nearest);
    if (!volumeKeepsOwnership(nearest)) throw new ProviderError(sharedVolume);
  }
  if (access === "create") {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new ProviderError(attachRefusal);
      throw error;
    }
  }
  const uid = process.getuid?.();
  if (uid === undefined) throw new ProviderError(unverifiedOwner);
  for (let path = dir; ; path = dirname(path)) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && stat.uid !== uid && (path === dir || stat.uid !== 0 || ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0))) {
      throw new ProviderError(otherOwner);
    }
    if (stat && checkLocation && path !== dir && othersCanChange(path, stat)) throw new ProviderError(parentShared);
    if (dirname(path) === path) break;
  }
  if (!existsSync(dir)) return;
  if (access !== "check") {
    chmodSync(dir, 0o700);
    if (process.platform === "darwin" && Bun.spawnSync(["/bin/chmod", "-N", dir], { env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exitCode !== 0) {
      throw new ProviderError(cannotKeepPrivate);
    }
  }
  if ((lstatSync(dir).mode & 0o077) !== 0 || (process.platform === "darwin" && macAccessEntries(dir).length > 0)) {
    throw new ProviderError(access === "check" ? openToOthers : cannotKeepPrivate);
  }
}

type DirectoryAccess = { readonly legacyLoginDir?: string; readonly requireOwned?: boolean; readonly checkOnly?: boolean };

export function dedicatedDirectory(path: string, executable: string, access: DirectoryAccess = {}): string {
  return claimDedicatedDirectory(path, () => canonicalizePath(executable), access);
}

// The marker's second line names what may open the directory: a browser
// executable's canonical path, or an engine whose versions share one format.
export function claimDedicatedDirectory(path: string, owner: () => string, access: DirectoryAccess = {}): string {
  if (!isAbsolute(path) || lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new ProviderError("A dedicated, non-linked browser profile directory is required.");
  if (unsafeProfileLocation() && process.platform === "darwin") console.warn(unsafeLocationWarning);
  // macOS app-data protection can refuse to open another browser's folder
  // (EPERM) while its name still reads; a folder that is no link then
  // resolves through its parent. Windows names the folder that it opens
  // through a junction, or a drive letter that subst or a network mapping
  // made: by the drive letter of its volume, or in a network share by its UNC
  // path. A missing drive ends at its root. A volume that bypasses the Windows
  // mount manager, as some RAM disks do, has no such name (EISDIR): the
  // profile cannot be checked there, and any other folder there is compared
  // by the name it was given, since a profile that resolved cannot lie below.
  const canonical = (dir: string, unnamed: (folder: string) => string = given => given): string => {
    if (!existsSync(dir)) return dirname(dir) === dir ? dir : join(canonical(dirname(dir), unnamed), basename(dir));
    try {
      return process.platform === "win32" ? realpathSync.native(dir) : canonicalizePath(dir);
    } catch (error) {
      if (process.platform === "win32" && getErrnoCode(error) === "EISDIR") return unnamed(dir);
      if (getErrnoCode(error) !== "EPERM" || lstatSync(dir).isSymbolicLink() || dirname(dir) === dir) throw error;
      return join(canonical(dirname(dir), unnamed), basename(dir));
    }
  };
  const dir = canonical(resolve(path), () => { throw new ProviderError(unnamedVolume); });
  if (process.platform === "win32") {
    // The computer that holds a network folder decides who may change it.
    if (dir.startsWith("\\\\")) throw new ProviderError(networkFolder);
    if (!existsSync(parse(dir).root)) throw new ProviderError(missingDrive);
  }
  // Never create or claim a directory *inside* a daily browser profile,
  // including nonstandard roots and their numbered profiles. Names only.
  if (dir === canonical(homedir()) || dirname(dir) === dir) throw new ProviderError("Choose a new dedicated directory, not a home or volume root.");
  // Reject ego lite's daily root without listing its profiles in Studio.
  const normalRoots = chromiumUserDataRoots();
  const egoRoot = egoUserDataDir();
  if (egoRoot) normalRoots.push(egoRoot);
  for (const normal of normalRoots) {
    const canonicalNormal = canonical(normal);
    if (process.platform === "win32" || process.platform === "darwin") {
      const foldedDir = foldForComparison(
        process.platform === "win32" ? normalizeWin32ComparisonPath(dir) : dir,
      );
      const foldedNormal = foldForComparison(
        process.platform === "win32" ? normalizeWin32ComparisonPath(canonicalNormal) : canonicalNormal,
      );
      const prefix = foldedNormal.endsWith(sep) ? foldedNormal : foldedNormal + sep;
      if (foldedDir === foldedNormal || foldedDir.startsWith(prefix)) {
        throw new ProviderError("Refusing the browser's normal user-data directory. Choose a separate dedicated directory.");
      }
      continue;
    }
    const rel = relative(canonicalNormal, dir);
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
  const proof = `${dir}\n${owner()}\n`;
  const file = join(dir, profileMarker);
  const claimed = existing && lstatSync(file, { throwIfNoEntry: false });
  if (claimed) {
    keepPrivate(dir, "check");
    if (!claimed.isFile() || claimed.uid !== existing.uid || claimed.size !== Buffer.byteLength(proof) || readFileSync(file, "utf8") !== proof) {
      throw new ProviderError("The dedicated profile belongs to another directory or browser executable.");
    }
    return dir;
  }
  if (access.requireOwned) throw new ProviderError("Open a new ego lite profile with 'provider login --browser ego-lite' before starting the gateway.");
  const legacy = access.legacyLoginDir && dir === join(canonical(resolve(access.legacyLoginDir)), "browser-profile");
  // Windows checks access when a handle opens, so a folder that others could
  // open before the claim may still hold their handles. Only a folder
  // Gemination creates is private from the start.
  if (existing && (readdirSync(dir).length || process.platform === "win32") && !legacy) throw new ProviderError(attachRefusal);
  // A pool validates every member before claiming any profile. This path is
  // strictly read-only, including Windows ACL checks and missing parents. An
  // existing public empty directory is refused here rather than chmodded.
  if (access.checkOnly) { keepPrivate(dir, "preflight"); return dir; }
  // POSIX creates nothing under a folder that fails the check. On macOS each
  // new parent inherits the access list of the folder above, which may let
  // other accounts replace what it holds, or open the parent itself to
  // everyone, until that list is gone. So the new parents become private from
  // the top: each is checked once nobody else can change the folder that
  // holds it, loses its own list (never that of where a link leads), and is
  // checked again before the next one is trusted. They are listed before the
  // check, so one that appears meanwhile is checked too. On Windows the same
  // PowerShell run checks the parents and creates any missing one with the
  // profile's access list.
  if (!existing && process.platform !== "win32") {
    const missing: string[] = [];
    for (let parent = dirname(dir); !existsSync(parent); parent = dirname(parent)) missing.unshift(parent);
    keepPrivate(dir, "check");
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
    if (process.platform === "darwin") {
      const ownFolder = (path: string): Stats => {
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (stat?.isSymbolicLink()) throw new ProviderError(parentLink);
        if (!stat?.isDirectory() || stat.uid !== process.getuid?.()) throw new ProviderError(otherOwner);
        return stat;
      };
      for (const parent of missing) {
        ownFolder(parent);
        if (Bun.spawnSync(["/bin/chmod", "-h", "-N", parent], { env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exitCode !== 0) throw new ProviderError(cannotKeepPrivate);
        if ((ownFolder(parent).mode & 0o077) !== 0 || macAccessEntries(parent).length > 0) throw new ProviderError(parentShared);
      }
    }
  }
  // Also checks parents made meanwhile.
  keepPrivate(dir, existing ? "claim" : "create");
  // Another user may have written into the directory before it became private.
  if (readdirSync(dir).length && !legacy) throw new ProviderError(attachRefusal);
  writeFileSync(file, proof, { flag: "wx", mode: 0o600 });
  // A Windows handle that another account opened before a legacy claim
  // outlives it: check the owners of what the profile holds now, the marker
  // included.
  if (process.platform === "win32") keepPrivate(dir, "check");
  return dir;
}
