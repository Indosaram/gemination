import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensureDirSecure } from "./config.ts";

/**
 * Browser-agnostic account surfaces.
 *
 * A driver knows how to (a) enumerate the profiles the browser already has, (b) open one profile at
 * Gemini Web, and (c) report a read-only login hint. It never copies cookies, never decrypts
 * credential stores, and never writes into a browser's own directory: the Chromium adapter opens the
 * browser with `--user-data-dir=<dir>`, which is the browser's own supported mechanism, and the Safari
 * adapter only lists profile directories that macOS created.
 */

export type BrowserKind = "chromium" | "safari";

export interface DiscoveredProfile {
  /** Stable identifier inside the browser, used as the account's `profileRef`. */
  ref: string;
  label: string;
  /** Absolute directory the browser owns for this profile. */
  path: string;
  /** True when the profile looks signed in. Read-only inference, never a credential read. */
  signedInHint: boolean;
  hint: string;
}

export interface BrowserDriver {
  kind: BrowserKind;
  /** Human label for status output. */
  label: string;
  available(): boolean;
  discover(): DiscoveredProfile[];
  /**
   * Open Gemini Web in one profile.
   * `ref` is a discovered profile ref; `dedicatedDir` is a Gemination-owned profile directory
   * (Chromium only). Returns the mechanism actually used.
   */
  open(options: { ref?: string; dedicatedDir?: string; url: string }): OpenResult;
}

export type OpenMechanism =
  | "chromium-user-data-dir"
  | "chromium-profile-directory"
  | "safari-open"
  | "system-browser"
  | "skipped";

export interface OpenResult {
  opened: boolean;
  mechanism: OpenMechanism;
  profilePath?: string;
  note?: string;
}

function isHeadlessOrDisabled(): boolean {
  return process.env.CI === "1" || process.env.CI === "true" || process.env.GEMINATION_NO_OPEN === "1";
}

function chromiumCandidates(): string[] {
  const override = process.env.GEMINATION_CHROME_BIN?.trim();
  const list: string[] = override ? [override] : [];
  if (process.platform === "darwin") {
    list.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else if (process.platform === "win32") {
    const programFiles = process.env.PROGRAMFILES ?? "C:\\Program Files";
    const localAppData = process.env.LOCALAPPDATA ?? "";
    list.push(
      join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    );
  }
  for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "brave-browser", "microsoft-edge"]) {
    const resolved = Bun.which(bin);
    if (resolved) list.push(resolved);
  }
  return list;
}

function chromiumUserDataRoots(): string[] {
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

function readJsonFile(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Chromium keeps per-profile display names in `Local State` under `profile.info_cache`. */
function chromiumProfileNames(userDataDir: string): Record<string, string> {
  const localState = readJsonFile(join(userDataDir, "Local State"));
  const infoCache = localState?.profile as { info_cache?: Record<string, { name?: unknown }> } | undefined;
  const names: Record<string, string> = {};
  for (const [dirName, info] of Object.entries(infoCache?.info_cache ?? {})) {
    if (typeof info?.name === "string" && info.name.trim()) names[dirName] = info.name.trim();
  }
  return names;
}

function listSubdirectories(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir).filter((entry) => {
      try {
        return statSync(join(dir, entry)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}

/**
 * Read-only login hint: a Chromium profile that has a Cookies database and a `Login Data` file has
 * been used to sign in somewhere. We never open, decrypt, or copy either file.
 */
function chromiumSignedInHint(profileDir: string): { signedIn: boolean; hint: string } {
  const cookies = join(profileDir, "Cookies");
  const networkCookies = join(profileDir, "Network", "Cookies");
  const hasCookies = existsSync(cookies) || existsSync(networkCookies);
  if (!hasCookies) return { signedIn: false, hint: "쿠키 저장소 없음(로그인 기록 없음)" };
  return { signedIn: true, hint: "쿠키 저장소 존재(로그인 흔적, 읽기 전용 확인)" };
}

export function createChromiumDriver(options: { userDataDir?: string } = {}): BrowserDriver {
  const binary = chromiumCandidates().find((candidate) => {
    if (candidate.includes("/") || candidate.includes("\\")) return existsSync(candidate);
    return Boolean(Bun.which(candidate));
  }) ?? null;

  return {
    kind: "chromium",
    label: binary ? `Chromium 계열 (${binary.split(/[/\\]/).pop()})` : "Chromium 계열 (미설치)",
    available: () => binary !== null,
    discover() {
      const roots = options.userDataDir ? [options.userDataDir] : chromiumUserDataRoots();
      const found: DiscoveredProfile[] = [];
      for (const root of roots) {
        if (!existsSync(root)) continue;
        const names = chromiumProfileNames(root);
        const dirs = options.userDataDir
          ? ["Default", ...listSubdirectories(root).filter((entry) => entry.startsWith("Profile "))]
          : ["Default", ...listSubdirectories(root).filter((entry) => entry.startsWith("Profile "))];
        for (const dirName of dirs) {
          const profileDir = join(root, dirName);
          if (!existsSync(profileDir)) continue;
          const login = chromiumSignedInHint(profileDir);
          const browserName = root.split(/[/\\]/).pop() ?? "chromium";
          found.push({
            ref: `${browserName}:${dirName}`,
            label: names[dirName] ?? dirName,
            path: profileDir,
            signedInHint: login.signedIn,
            hint: login.hint,
          });
        }
      }
      return found;
    },
    open({ ref, dedicatedDir, url }) {
      if (isHeadlessOrDisabled()) return { opened: false, mechanism: "skipped", note: "headless/CI" };
      if (!binary) return { opened: false, mechanism: "skipped", note: "Chromium 계열 브라우저를 찾을 수 없습니다." };
      const args: string[] = [];
      if (dedicatedDir) {
        ensureDirSecure(dedicatedDir);
        args.push(`--user-data-dir=${dedicatedDir}`);
      } else if (ref) {
        const discovered = this.discover().find((profile) => profile.ref === ref);
        if (!discovered) return { opened: false, mechanism: "skipped", note: `프로필 ${ref}를 찾을 수 없습니다.` };
        // The profile directory already lives inside the browser's own user-data root, so opening it
        // needs the root plus the profile-directory name (Chromium's documented switch).
        const profileName = discovered.path.split(/[/\\]/).pop() ?? "Default";
        const userDataRoot = discovered.path.slice(0, discovered.path.length - profileName.length - 1);
        args.push(`--user-data-dir=${userDataRoot}`, `--profile-directory=${profileName}`);
      }
      args.push("--no-first-run", "--no-default-browser-check", url);
      try {
        const proc = Bun.spawn([binary, ...args], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          detached: true,
        });
        proc.unref();
        return {
          opened: true,
          mechanism: dedicatedDir ? "chromium-user-data-dir" : "chromium-profile-directory",
          profilePath: dedicatedDir ?? ref,
        };
      } catch (err) {
        return {
          opened: false,
          mechanism: "skipped",
          note: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

function safariProfilesRoot(): string {
  return join(homedir(), "Library", "Safari", "Profiles");
}

/**
 * macOS 14+ Safari profiles. Safari has no command-line switch for a profile, so opening one is
 * limited to launching Safari; the adapter reports that honestly instead of faking a selection.
 */
export function createSafariDriver(): BrowserDriver {
  const supported = process.platform === "darwin";
  return {
    kind: "safari",
    label: supported ? "Safari (프로필)" : "Safari (macOS 전용)",
    available: () => supported && existsSync(safariProfilesRoot()),
    discover() {
      if (!supported) return [];
      const root = safariProfilesRoot();
      return listSubdirectories(root).map((entry) => {
        const path = join(root, entry);
        // Safari stores the profile's display name in Settings.plist/Bookmarks; we only assert
        // that the directory exists and holds Safari's own databases.
        const hasTabs = existsSync(join(path, "SafariTabs.db"));
        return {
          ref: `safari:${entry}`,
          label: entry,
          path,
          signedInHint: false,
          hint: hasTabs ? "Safari 프로필 존재(로그인 상태는 읽지 않음)" : "Safari 프로필 디렉터리",
        };
      });
    },
    open({ url }) {
      if (isHeadlessOrDisabled() || !supported) {
        return { opened: false, mechanism: "skipped", note: "macOS/헤드리스 아님" };
      }
      try {
        const proc = Bun.spawn(["open", "-a", "Safari", url], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          detached: true,
        });
        proc.unref();
        return {
          opened: true,
          mechanism: "safari-open",
          note: "Safari는 프로필을 명령줄로 지정할 수 없어 마지막 사용 프로필로 열립니다.",
        };
      } catch (err) {
        return { opened: false, mechanism: "skipped", note: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

export interface BrowserDiscovery {
  drivers: Array<{ kind: BrowserKind; label: string; available: boolean }>;
  profiles: Array<DiscoveredProfile & { browser: BrowserKind }>;
}

/** Enumerate every profile the installed browsers already have (no login, no credential read). */
export function discoverBrowserProfiles(options: { chromiumUserDataDir?: string } = {}): BrowserDiscovery {
  const drivers: BrowserDriver[] = [createChromiumDriver({ userDataDir: options.chromiumUserDataDir }), createSafariDriver()];
  return {
    drivers: drivers.map((driver) => ({
      kind: driver.kind,
      label: driver.label,
      available: driver.available(),
    })),
    profiles: drivers.flatMap((driver) =>
      driver.discover().map((profile) => ({ ...profile, browser: driver.kind })),
    ),
  };
}

export function getBrowserDriver(kind: BrowserKind, options: { chromiumUserDataDir?: string } = {}): BrowserDriver {
  return kind === "safari" ? createSafariDriver() : createChromiumDriver({ userDataDir: options.chromiumUserDataDir });
}
