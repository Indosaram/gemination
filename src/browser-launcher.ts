import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ensureDirSecure } from "./config.ts";
import { openInBrowser } from "./setup-wizard.ts";
import { browserKind, chromiumOptions, dedicatedDirectory, findChromium, type BrowserOptions } from "./chromium-settings.ts";
import { browserEnvironment } from "./aside-environment.ts";

export const GEMINI_WEB_URL = "https://gemini.google.com/app";


export interface BrowserProfileStatus {
  profileDir: string;
  initialized: boolean;
  chromePath: string | null;
  chromeAvailable: boolean;
}

export function findChromeBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string | null {
  return findChromium({ kind: env.GEMINATION_BROWSER ? browserKind({ browser: env.GEMINATION_BROWSER }) : undefined, override: env.GEMINATION_CHROME_BIN }, env, platform);
}

export function getDedicatedBrowserProfileDir(configDir: string): string {
  return join(configDir, "browser-profile");
}

export function getUiWindowProfileDir(configDir: string): string {
  return join(configDir, "ui-window-profile");
}

export function getBrowserProfileStatus(
  configDir: string,
  env: NodeJS.ProcessEnv = process.env,
): BrowserProfileStatus {
  const profileDir = env.GEMINATION_BROWSER_PROFILE_DIR ?? getDedicatedBrowserProfileDir(configDir);
  const chromePath = findChromeBinary(env);
  const initialized =
    existsSync(join(profileDir, "Default")) || existsSync(join(profileDir, "Local State"));
  return {
    profileDir,
    initialized,
    chromePath,
    chromeAvailable: Boolean(chromePath),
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

  const chrome = findChromeBinary();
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

  const requestedMode = options.mode ?? "dedicated";
  if (requestedMode === "dedicated") {
    const browser = chromiumOptions(configDir, options);
    const dedicated = dedicatedDirectory(browser.profileDir, browser.executable, configDir);
    try {
      const proc = Bun.spawn(
        [
          browser.executable,
          `--user-data-dir=${dedicated}`,
          "--no-first-run",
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
    } catch {
      return { opened: false, usedMode: "skipped", profileDir: dedicated };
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
