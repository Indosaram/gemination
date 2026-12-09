import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { asideBinding, browserEnvironment, selectEnvironment } from "./aside-environment.ts";
import { browserKind, type BrowserOptions, type ChromiumBinding, chromiumBinding, chromiumOptions, dedicatedDirectory, unsafeProfileLocation } from "./chromium-settings.ts";
import { openGeminiLoginWindow } from "./browser-launcher.ts";
import { ensureDirSecure, resolveConfigDir } from "./config.ts";
import { ensureGatewayBinary, ProviderError } from "./provider-release.ts";

const defaultPort = 8083;
const usage = "Usage: gemination provider serve [--browser chrome|edge|brave|chromium|ego-lite] [--port <port>] | login --browser <kind> | build-browser [--config-dir <dir>] | omp [<base-url>]";
const gatewaySource = join(import.meta.dir, "..", "providers", "gemini-web2api-go");
const browserFilename = process.platform === "win32" ? "browser-gateway.exe" : "browser-gateway";
const stockOsEnv = ["PATH", "SystemRoot", "WINDIR", "TMPDIR", "TEMP", "TMP", "SSL_CERT_FILE", "SSL_CERT_DIR"] as const;
const goOsEnv = [...stockOsEnv, "HOME", "USERPROFILE", "LOCALAPPDATA", "XDG_CACHE_HOME", "GOCACHE", "GOMODCACHE", "GOPATH", "GOTELEMETRY"] as const;
// The browser gateway validates its traffic and token settings at startup.
const gatewaySettingsEnv = [
  "GEMINATION_ERROR_REPLY_RETRY_DELAY", "GEMINATION_ERROR_REPLY_LIMIT", "GEMINATION_ERROR_REPLY_COOLDOWN",
  "GEMINATION_GOOGLE_SORRY_COOLDOWN", "GEMINATION_MIN_SEND_INTERVAL",
  "GEMINATION_CONTEXT_WINDOW", "GEMINATION_MAX_OUTPUT_TOKENS",
  "GEMINATION_MAX_PROMPT_BYTES", "GEMINATION_CONTEXT_COMPACTION",
  "GEMINATION_CONTINUATION_TTL", "GEMINATION_STREAM_KEEPALIVE",
] as const;

type BrowserBinding = ChromiumBinding | {
  readonly GEMINATION_ASIDE_BIN: string;
  readonly GEMINATION_ASIDE_PROFILE: string;
  readonly GEMINATION_GOOGLE_ACCOUNT: string;
  readonly GEMINATION_ASIDE_MODE_ID?: string;
};

interface ProviderOptions extends BrowserOptions {
  readonly subArgs: readonly string[];
  readonly port?: number;
  readonly configDir?: string;
  readonly profile?: string;
}

function apiRoot(value: string): string {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash) {
    throw new ProviderError("Expected a provider URL without credentials, query, or fragment.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new ProviderError("Use HTTPS or a loopback HTTP address for the provider API key.");
  }
  const prefix = url.pathname.replace(/\/+$/, "");
  if (prefix && !prefix.endsWith("/v1")) throw new ProviderError("Expected an OpenAI API base URL ending in /v1.");
  return url.origin + (prefix || "/v1");
}

function readBrowserBinding(dir: string, options: BrowserOptions): BrowserBinding | undefined {
  const kind = browserKind(options);
  const profile = process.env.GEMINATION_ASIDE_PROFILE;
  const account = process.env.GEMINATION_GOOGLE_ACCOUNT;
  if (kind) {
    if (profile !== undefined) throw new ProviderError("Choose either GEMINATION_ASIDE_PROFILE or a Chromium --browser, not both.");
    if (!asideBinding.shape.GEMINATION_GOOGLE_ACCOUNT.safeParse(account).success) throw new ProviderError("GEMINATION_GOOGLE_ACCOUNT must be the account email address.");
    const browser = chromiumOptions(dir, options);
    const binding = chromiumBinding.safeParse({ GEMINATION_BROWSER: kind, GEMINATION_CHROME_BIN: browser.executable,
      GEMINATION_BROWSER_PROFILE_DIR: browser.profileDir, GEMINATION_BROWSER_HEADLESS: browser.headless,
      GEMINATION_GOOGLE_ACCOUNT: account, GEMINATION_ASIDE_MODE_ID: process.env.GEMINATION_ASIDE_MODE_ID,
      // The driver repeats the profile check on every request with the same setting.
      ...(unsafeProfileLocation() ? { GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: "1" } : {}) });
    if (!binding.success) throw new ProviderError("Invalid Chromium binding. Check GEMINATION_ASIDE_MODE_ID and the dedicated browser settings.");
    return { ...binding.data, GEMINATION_BROWSER_PROFILE_DIR: dedicatedDirectory(browser.profileDir, browser.executable, { requireOwned: kind === "ego-lite" }) };
  }
  if (options.browserBin !== undefined || options.browserProfileDir !== undefined || options.browserHeadless !== undefined ||
      process.env.GEMINATION_BROWSER_HEADLESS !== undefined || process.env.GEMINATION_BROWSER_PROFILE_DIR !== undefined) {
    throw new ProviderError("Choose --browser / GEMINATION_BROWSER for Chromium gateway settings.");
  }
  if (profile === undefined && account === undefined) return undefined;
  if (!profile || !account) {
    throw new ProviderError("Set both GEMINATION_ASIDE_PROFILE and GEMINATION_GOOGLE_ACCOUNT for browser mode.");
  }
  const profileResult = asideBinding.shape.GEMINATION_ASIDE_PROFILE.safeParse(profile);
  if (!profileResult.success) throw new ProviderError("GEMINATION_ASIDE_PROFILE must be a valid Aside profile ID.");
  const accountResult = asideBinding.shape.GEMINATION_GOOGLE_ACCOUNT.safeParse(account);
  if (!accountResult.success) throw new ProviderError("GEMINATION_GOOGLE_ACCOUNT must be the account email address.");
  const mode = asideBinding.shape.GEMINATION_ASIDE_MODE_ID.safeParse(process.env.GEMINATION_ASIDE_MODE_ID);
  if (!mode.success) throw new ProviderError("GEMINATION_ASIDE_MODE_ID must be a Gemini menu mode ID.");
  const aside = Bun.which(process.env.GEMINATION_ASIDE_BIN ?? "aside");
  if (!aside) throw new ProviderError("Install Aside on PATH or set GEMINATION_ASIDE_BIN to its executable.");
  return {
    GEMINATION_ASIDE_BIN: resolve(aside),
    GEMINATION_ASIDE_PROFILE: profileResult.data,
    GEMINATION_GOOGLE_ACCOUNT: accountResult.data,
    ...(mode.data === undefined ? {} : { GEMINATION_ASIDE_MODE_ID: mode.data }),
  };
}

function browserGatewayIsExecutable(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true && Boolean(Bun.which(path));
}

function browserGateway(directory: string, port: number, binding: BrowserBinding) {
  const binary = join(directory, browserFilename);
  if (!browserGatewayIsExecutable(binary)) {
    throw new ProviderError("Browser gateway is missing or not executable. Run 'bun run provider build-browser' with the same config directory.");
  }
  const driver = join(import.meta.dir, "GEMINATION_BROWSER" in binding ? "chromium-driver.ts" : "aside-driver.ts");
  if (!statSync(driver, { throwIfNoEntry: false })?.isFile()) {
    throw new ProviderError("Browser driver missing. Use a complete Gemination checkout.");
  }
  ensureDirSecure(directory);
  return {
    cmd: [binary, "--port", String(port)],
    env: {
      ...browserEnvironment(),
      ...selectEnvironment(gatewaySettingsEnv),
      ...binding,
      GEMINATION_DRIVER_BUN: process.execPath,
      GEMINATION_DRIVER_PATH: driver,
    },
  };
}

async function stockGateway(directory: string, port: number) {
  ensureDirSecure(directory);
  const binary = await ensureGatewayBinary(directory);
  const config = join(gatewaySource, "config.json");
  const database = join(directory, "gateway.db");
  // Only explicitly scoped credentials belong to this gateway. In particular an
  // unrelated SQL_DSN or API_KEY in the user's environment must not select its backend.
  return {
    cmd: [binary, "--config", config, "--port", String(port), "--db", database],
    env: {
      ...selectEnvironment(stockOsEnv),
      ADMIN_TOKEN: process.env.GEMINATION_PROVIDER_ADMIN_TOKEN?.trim() || randomBytes(32).toString("hex"),
    },
  };
}

async function waitForChild(child: Pick<Bun.Subprocess, "kill" | "exited">): Promise<number> {
  const terminate = () => child.kill("SIGTERM");
  process.on("SIGINT", terminate);
  process.on("SIGTERM", terminate);
  try {
    return await child.exited;
  } finally {
    process.off("SIGINT", terminate);
    process.off("SIGTERM", terminate);
  }
}

async function serveGateway(dir: string, port: number, options: BrowserOptions): Promise<void> {
  const key = process.env.GEMINATION_PROVIDER_API_KEY?.trim();
  if (!key) throw new ProviderError("Set GEMINATION_PROVIDER_API_KEY for the local gateway and its clients.");
  const binding = readBrowserBinding(dir, options);
  const directory = join(dir, "provider");
  const gateway = binding ? browserGateway(directory, port, binding) : await stockGateway(directory, port);
  console.log(`Starting Gemination provider on http://127.0.0.1:${port}/v1`);
  const child = Bun.spawn(gateway.cmd, {
    cwd: directory, env: { ...gateway.env, API_KEY: key }, stdin: "ignore", stdout: "ignore", stderr: "inherit",
  });
  process.exitCode = await waitForChild(child);
}

async function buildBrowserGateway(dir: string): Promise<void> {
  const go = Bun.which(process.env.GEMINATION_GO_BINARY ?? "go");
  if (!go) throw new ProviderError("Install Go on PATH or set GEMINATION_GO_BINARY to its executable.");
  const directory = join(dir, "provider");
  ensureDirSecure(directory);
  const buildDir = mkdtempSync(join(directory, ".browser-build-"));
  const output = join(buildDir, browserFilename);
  const target = join(directory, browserFilename);
  try {
    const child = Bun.spawn([resolve(go), "build", "-trimpath", "-buildvcs=false", "-o", output, "."], {
      cwd: join(gatewaySource, "browser"),
      env: {
        ...selectEnvironment(goOsEnv),
        GOTOOLCHAIN: "local", GOENV: "off", GOWORK: "off", GOPROXY: "off", CGO_ENABLED: "0",
      },
      stdin: "ignore", stdout: "ignore", stderr: "inherit",
    });
    const code = await waitForChild(child);
    if (code !== 0) throw new ProviderError(`Go browser gateway build failed (exit ${code}).`);
    if (!browserGatewayIsExecutable(output)) throw new ProviderError("Go did not produce an executable browser gateway.");
    if (process.platform !== "win32") chmodSync(output, 0o700);
    renameSync(output, target);
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
  console.log(`Built Gemination browser gateway at ${target}`);
}

export async function runProviderCommand(options: ProviderOptions): Promise<void> {
  const [action, address, ...extra] = options.subArgs;
  const port = options.port ?? defaultPort;
  if (port < 1) throw new ProviderError("The provider requires a port between 1 and 65535.");
  if (extra.length) throw new ProviderError(usage);
  switch (action) {
    case "serve":
      if (address) throw new ProviderError(usage);
      await serveGateway(resolveConfigDir(options), port, options);
      break;
    case "login": {
      if (address || options.port !== undefined) throw new ProviderError(usage);
      if (!browserKind(options)) throw new ProviderError("Choose --browser / GEMINATION_BROWSER for a dedicated gateway login.");
      const dir = resolveConfigDir(options);
      const login = openGeminiLoginWindow(dir, options);
      if (!login.opened) throw new ProviderError("Cannot open the dedicated login window. Check the selected browser and desktop session.");
      console.log(`Sign into only the designated Google account, then quit this dedicated browser: ${login.profileDir}`);
      break;
    }
    case "build-browser":
      if (address || options.port !== undefined) throw new ProviderError(usage);
      await buildBrowserGateway(resolveConfigDir(options));
      break;
    case "omp": {
      const explicit = address ?? process.env.GEMINATION_PROVIDER_BASE_URL?.trim();
      if (explicit && options.port !== undefined) throw new ProviderError("Choose a base URL or --port.");
      const baseUrl = apiRoot(explicit || `http://127.0.0.1:${port}/v1`);
      // Older MCP installations may still have their pre-provider node_modules.
      // Load the registrar and its YAML parser only when a client requests model registration.
      const { registerOmpProvider } = await import("./omp-provider.ts");
      const path = registerOmpProvider(baseUrl);
      console.log(`Gemination provider: ${baseUrl}\nOMP registration: ${path}\nList models: omp models gemination`);
      break;
    }
    default:
      throw new ProviderError(usage);
  }
}

if (import.meta.main) {
  const { runCli } = await import("./cli.ts");
  await runCli(["provider", ...process.argv.slice(2)]);
}
