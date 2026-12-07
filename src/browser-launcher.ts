import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ensureDirSecure } from "./config.ts";
import { openInBrowser } from "./setup-wizard.ts";
import { browserEnvironment } from "./aside-environment.ts";
import { browserSelected, chromiumOptions, dedicatedDirectory, findChromium, type BrowserOptions } from "./chromium-settings.ts";
import { ProviderError } from "./provider-release.ts";

export const GEMINI_WEB_URL = "https://gemini.google.com/app";


export interface BrowserProfileStatus {
  profileDir: string;
  initialized: boolean;
  chromePath: string | null;
  chromeAvailable: boolean;
  /** The configured browser selection is invalid; the dedicated login cannot open. */
  error?: string;
}

function loginBrowser(configDir: string, options: BrowserOptions) {
  if (browserSelected(options) || process.env.GEMINATION_CHROME_BIN !== undefined) {
    return chromiumOptions(configDir, options);
  }
  const executable = findChromium({});
  return executable ? { kind: undefined, executable, profileDir: getDedicatedBrowserProfileDir(configDir) } : null;
}

export function getDedicatedBrowserProfileDir(configDir: string): string {
  return join(configDir, "browser-profile");
}

export function getUiWindowProfileDir(configDir: string): string {
  return join(configDir, "ui-window-profile");
}

export function getBrowserProfileStatus(configDir: string): BrowserProfileStatus {
  const profileDir = process.env.GEMINATION_BROWSER_PROFILE_DIR ?? getDedicatedBrowserProfileDir(configDir);
  let chromePath: string | null = null;
  let error: string | undefined;
  try {
    chromePath = loginBrowser(configDir, {})?.executable ?? null;
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    error = err.message;
  }
  const initialized =
    existsSync(join(profileDir, "Default")) || existsSync(join(profileDir, "Local State"));
  return {
    profileDir,
    initialized,
    chromePath,
    chromeAvailable: Boolean(chromePath),
    ...(error === undefined ? {} : { error }),
  };
}

function isHeadlessOrDisabled(): boolean {
  return (
    process.env.CI === "1"
    || process.env.CI === "true"
    || process.env.GEMINATION_NO_OPEN === "1"
  );
}

export function openDesktopAppWindow(url: string, configDir: string): {
  opened: boolean;
  mode: "chrome-app" | "system-browser" | "skipped";
} {
  if (isHeadlessOrDisabled()) {
    return { opened: false, mode: "skipped" };
  }

  const chrome = findChromium({ override: process.env.GEMINATION_CHROME_BIN });
  if (chrome) {
    const uiProfileDir = getUiWindowProfileDir(configDir);
    ensureDirSecure(configDir);
    if (!existsSync(uiProfileDir)) {
      mkdirSync(uiProfileDir, { recursive: true, mode: 0o700 });
    }
    try {
      const proc = Bun.spawn(
        [
          chrome,
          `--app=${url}`,
          `--user-data-dir=${uiProfileDir}`,
          "--window-size=1320,860",
          "--no-first-run",
          "--no-default-browser-check",
        ],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          detached: true,
        },
      );
      proc.unref();
      return { opened: true, mode: "chrome-app" };
    } catch {
      // Fallback to default browser below.
    }
  }

  const ok = openInBrowser(url);
  return { opened: ok, mode: ok ? "system-browser" : "skipped" };
}

export function openGeminiLoginWindow(
  configDir: string,
  options: BrowserOptions & { mode?: "dedicated" | "default"; url?: string } = {},
): {
  opened: boolean;
  usedMode: "dedicated-chrome" | "system-browser" | "skipped";
  profileDir: string;
} {
  const targetUrl = options.url ?? GEMINI_WEB_URL;
  const profileDir = options.browserProfileDir ?? process.env.GEMINATION_BROWSER_PROFILE_DIR ?? getDedicatedBrowserProfileDir(configDir);

  if (isHeadlessOrDisabled()) {
    return { opened: false, usedMode: "skipped", profileDir };
  }

  const browser = options.mode === "default" ? null : loginBrowser(configDir, options);
  if (browser) {
    const ego = browser.kind === "ego-lite";
    const dedicated = dedicatedDirectory(browser.profileDir, browser.executable, { legacyLoginDir: ego ? undefined : configDir });
    try {
      const proc = Bun.spawn(
        [
          browser.executable,
          `--user-data-dir=${dedicated}`,
          ...(ego ? [] : ["--no-first-run"]),
          "--no-default-browser-check",
          targetUrl,
        ],
        {
          env: browserEnvironment(),
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          detached: true,
        },
      );
      proc.unref();
      return { opened: true, usedMode: "dedicated-chrome", profileDir: dedicated };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (browserSelected(options) || process.env.GEMINATION_CHROME_BIN !== undefined) {
        throw new ProviderError("Could not open the selected dedicated browser. Check its executable and desktop session.");
      }
      // Legacy Studio login without a browser selection can use the system browser.
    }
  }

  const ok = openInBrowser(targetUrl);
  return {
    opened: ok,
    usedMode: ok ? "system-browser" : "skipped",
    profileDir,
  };
}

export function resetDedicatedBrowserProfile(configDir: string): boolean {
  const profileDir = getDedicatedBrowserProfileDir(configDir);
  if (!existsSync(profileDir)) {
    return false;
  }
  rmSync(profileDir, { recursive: true, force: true });
  return true;
}

export function openTailscaleApp(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): boolean {
  if (isHeadlessOrDisabled()) {
    return false;
  }

  try {
    if (platform === "darwin") {
      const proc = Bun.spawn(["open", "-a", "Tailscale"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        detached: true,
      });
      proc.unref();
      return true;
    }

    if (platform === "win32") {
      const pf = env.ProgramFiles?.trim() || env.PROGRAMFILES?.trim() || "C:\\Program Files";
      const candidates = [
        Bun.which("tailscale-ipn.exe"),
        Bun.which("tailscale-ipn"),
        join(pf, "Tailscale", "tailscale-ipn.exe"),
      ];
      for (const candidate of candidates) {
        if (candidate && existsSync(candidate)) {
          const proc = Bun.spawn([candidate], {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            detached: true,
          });
          proc.unref();
          return true;
        }
      }
      return openInBrowser("https://tailscale.com/download/windows");
    }

    return openInBrowser("https://login.tailscale.com/admin/machines");
  } catch {
    return false;
  }
}

export const openTailscaleMacApp = openTailscaleApp;
