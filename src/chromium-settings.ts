import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { asideBinding } from "./aside-environment.ts";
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
  const proof = `${dir}\n${realpathSync(executable)}\n`;
  const file = join(dir, marker);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || stat.size !== Buffer.byteLength(proof) || readFileSync(file, "utf8") !== proof) throw new ProviderError("The dedicated profile belongs to another directory or browser executable.");
    return dir;
  }
  if (access.requireOwned) throw new ProviderError("Open a new ego lite profile with 'provider login --browser ego-lite' before starting the gateway.");
  const legacy = access.legacyLoginDir && dir === join(canonical(resolve(access.legacyLoginDir)), "browser-profile");
  if (existsSync(dir) && (!lstatSync(dir).isDirectory() || readdirSync(dir).length && !legacy)) {
    throw new ProviderError("Refusing to attach to an existing browser profile. Use a new directory and log in there once.");
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, proof, { flag: "wx", mode: 0o600 });
  return dir;
}
