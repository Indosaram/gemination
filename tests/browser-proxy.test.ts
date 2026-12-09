import { expect, spyOn, test } from "bun:test";
import {
  browserProxyArguments, browserProxyConfigSchema, browserProxyEnvironment, browserProxyFromEnv,
  installBrowserProxyAuthentication, normalizeBrowserProxyServer, resolveBrowserProxy,
} from "../src/browser-proxy.ts";
import { BrowserDriverError } from "../src/page-driver.ts";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dedicatedDirectory, profileMarker } from "../src/chromium-settings.ts";
import { removeMockCliDir } from "./helpers/mock-cli.ts";
import { CdpPipe, type ChromiumLaunch } from "../src/cdp-pipe.ts";
import { openBoundBrowserLogin, openGeminiLoginWindow } from "../src/browser-launcher.ts";

test("proxy endpoints have one canonical server identity and no bypass grammar", () => {
  expect(normalizeBrowserProxyServer("HTTP://Proxy.Example/")).toBe("http://proxy.example:80");
  expect(normalizeBrowserProxyServer("https://proxy.example:0443")).toBe("https://proxy.example:443");
  expect(normalizeBrowserProxyServer("https://proxy.example.:443/")).toBe("https://proxy.example:443");
  expect(normalizeBrowserProxyServer("socks5://[0:0:0:0:0:0:0:1]")).toBe("socks5://[::1]:1080");
  for (const invalid of [
    "direct://", "socks4://proxy:1080", "http://private-user:private-password@proxy:80", "http://proxy/path",
    "http://proxy?", "http://proxy#", "http://proxy:80,direct://", "http://proxy;direct://", "http://proxy:0",
    "http://proxy:65536", "http://proxy:NaN", "http://proxy\\", " http://proxy", "http://proxy\n",
    "http://127.1", "http://0x7f000001", "http://2130706433", "http://proxy.test/.", "http://прокси.test",
    "http://-proxy.test", "http://proxy..test",
  ]) expect(() => normalizeBrowserProxyServer(invalid)).toThrow();
});

test("proxy config resolves only named secrets and rejects partial or unsupported authentication", () => {
  const config = { server: "https://proxy.example", usernameEnv: "PROXY_USER", passwordEnv: "PROXY_PASS" };
  const resolved = resolveBrowserProxy(config, { PROXY_USER: "fixture-user", PROXY_PASS: "fixture-password", API_KEY: "unrelated" });
  expect(resolved).toEqual({ server: "https://proxy.example:443", credentials: { username: "fixture-user", password: "fixture-password" } });
  expect(browserProxyFromEnv(browserProxyEnvironment(resolved))).toEqual(resolved);
  expect(browserProxyFromEnv({})).toBeUndefined();
  expect(browserProxyEnvironment()).toEqual({});
  expect(browserProxyConfigSchema.safeParse({ ...config, password: "must-not-be-inline" }).success).toBe(false);
  for (const invalid of [
    { ...config, passwordEnv: undefined }, { ...config, server: "socks5://proxy.example" },
    { ...config, usernameEnv: "bad-reference-name" }, { ...config, usernameEnv: "" },
  ]) expect(() => resolveBrowserProxy(invalid, { PROXY_USER: "fixture-user", PROXY_PASS: "fixture-password" })).toThrow();
  for (const environment of [
    {}, { PROXY_USER: "fixture-user" }, { PROXY_USER: "", PROXY_PASS: "fixture-password" },
    { PROXY_USER: "fixture-user", PROXY_PASS: "password\nheader" },
  ]) expect(() => resolveBrowserProxy(config, environment)).toThrow();
  for (const environment of [
    { GEMINATION_BROWSER_PROXY_USERNAME: "user", GEMINATION_BROWSER_PROXY_PASSWORD: "secret" },
    { GEMINATION_BROWSER_PROXY_SERVER: "http://proxy", GEMINATION_BROWSER_PROXY_USERNAME: "user" },
    { GEMINATION_BROWSER_PROXY_SERVER: "socks5://proxy", GEMINATION_BROWSER_PROXY_USERNAME: "user", GEMINATION_BROWSER_PROXY_PASSWORD: "secret" },
  ]) expect(() => browserProxyFromEnv(environment)).toThrow();
});

test("proxy credential limits match the Go transport's UTF-8 byte limit", () => {
  const config = { server: "https://proxy.example", usernameEnv: "U", passwordEnv: "P" };
  const accepted = resolveBrowserProxy(config, { U: "😀".repeat(1024), P: "가".repeat(1365) });
  expect(Buffer.byteLength(accepted.credentials!.username)).toBe(4096);
  expect(Buffer.byteLength(accepted.credentials!.password)).toBe(4095);
  expect(() => resolveBrowserProxy(config, { U: "😀".repeat(1025), P: "fixture-password" })).toThrow();
  expect(() => resolveBrowserProxy(config, { U: "fixture-user", P: "가".repeat(1366) })).toThrow();
});

test("proxy errors and Chromium arguments never contain credential values", () => {
  const proxy = resolveBrowserProxy({ server: "http://127.0.0.1:8080", usernameEnv: "U", passwordEnv: "P" }, { U: "credential-user", P: "credential-password" });
  const args = browserProxyArguments(proxy);
  expect(args).toContain("--proxy-server=http://127.0.0.1:8080");
  expect(args).toContain("--proxy-bypass-list=<-loopback>");
  expect(args.join(" ")).not.toContain("credential-user");
  expect(args.join(" ")).not.toContain("credential-password");
  expect(args.join(" ")).not.toContain("direct://");
  let error = "";
  try { resolveBrowserProxy({ server: "http://credential-user:credential-password@proxy" }); }
  catch (caught) { error = String(caught); }
  expect(error).not.toContain("credential-user");
  expect(error).not.toContain("credential-password");
  expect(browserProxyArguments()).toEqual([]);
});

type Call = { method: string; params: Record<string, unknown>; sessionId?: string };
class AuthPipe {
  readonly calls: Call[] = [];
  readonly listeners = new Map<string, Set<(params: unknown) => void>>();
  failure?: BrowserDriverError;
  send(method: string, params: object = {}, sessionId?: string): Promise<unknown> {
    this.calls.push({ method, params: params as Record<string, unknown>, sessionId });
    if (method === "Target.setAutoAttach" && sessionId === undefined) this.emit("", "Target.attachedToTarget", { sessionId: "page", targetInfo: { targetId: "page-target", type: "page" }, waitingForDebugger: true });
    return Promise.resolve({});
  }
  on(sessionId: string, method: string, listener: (params: unknown) => void) {
    const key = sessionId + "/" + method;
    const listeners = this.listeners.get(key) ?? new Set();
    listeners.add(listener); this.listeners.set(key, listeners);
    return () => { listeners.delete(listener); if (!listeners.size) this.listeners.delete(key); };
  }
  emit(sessionId: string, method: string, value: unknown) { for (const listener of this.listeners.get(sessionId + "/" + method) ?? []) listener(value); }
  fail(error: BrowserDriverError) { this.failure = error; }
  challenge(source: string | undefined, origin: string, id = "request", sessionId = "page") {
    this.emit(sessionId, "Fetch.authRequired", { requestId: id, authChallenge: { source, origin } });
  }
  get responses() { return this.calls.filter(call => call.method === "Fetch.continueWithAuth").map(call => call.params.authChallengeResponse); }
}
const proxy = resolveBrowserProxy({ server: "http://proxy.example:8080", usernameEnv: "U", passwordEnv: "P" }, { U: "fixture-user", P: "fixture-password" });

test("proxy credentials answer only the exact configured Proxy challenge, once per request", async () => {
  const pipe = new AuthPipe();
  const dispose = await installBrowserProxyAuthentication(pipe, proxy);
  try {
    pipe.challenge("Proxy", "http://proxy.example:8080");
    await Bun.sleep(0);
    expect(pipe.responses).toEqual([{ response: "ProvideCredentials", username: "fixture-user", password: "fixture-password" }]);
    expect(pipe.failure).toBeUndefined();
    pipe.challenge("Proxy", "http://proxy.example:8080");
    await Bun.sleep(0);
    expect(pipe.responses[1]).toEqual({ response: "CancelAuth" });
    expect(pipe.failure?.message).toBe("browser_proxy_auth_failed");
    pipe.challenge("Proxy", "http://proxy.example:8080", "another-request");
    await Bun.sleep(0);
    expect(pipe.responses[2]).toEqual({ response: "CancelAuth" });
  } finally { dispose(); }
  expect(pipe.listeners.size).toBe(0);
});

test("origin authentication and another proxy receive no proxy credentials", async () => {
  for (const [source, origin] of [
    ["Server", "http://proxy.example:8080"], [undefined, "http://proxy.example:8080"],
    ["Proxy", "http://different.example:8080"], ["Proxy", "https://proxy.example:8080"],
    ["Proxy", "http://proxy.example:8081"], ["Proxy", "http://proxy.example:8080/private"],
  ] as const) {
    const pipe = new AuthPipe();
    const dispose = await installBrowserProxyAuthentication(pipe, proxy);
    try {
      pipe.challenge(source, origin);
      await Bun.sleep(0);
      expect(pipe.responses).toEqual([{ response: "CancelAuth" }]);
      expect(JSON.stringify(pipe.calls.filter(call => call.method === "Fetch.continueWithAuth"))).not.toContain("fixture-password");
      expect(Boolean(pipe.failure)).toBe(source === "Proxy");
    } finally { dispose(); }
  }
});

test("an unconfigured proxy password cancels the challenge without prompting", async () => {
  const pipe = new AuthPipe();
  const dispose = await installBrowserProxyAuthentication(pipe, { server: proxy.server });
  try {
    pipe.challenge("Proxy", "http://proxy.example:8080");
    await Bun.sleep(0);
    expect(pipe.responses).toEqual([{ response: "CancelAuth" }]);
    expect(pipe.failure?.message).toBe("browser_proxy_auth_failed");
  } finally { dispose(); }
});

test("nested workers authenticate before resuming and detach removes their handlers", async () => {
  const pipe = new AuthPipe();
  const dispose = await installBrowserProxyAuthentication(pipe, proxy);
  try {
    pipe.emit("page", "Target.attachedToTarget", { sessionId: "worker", targetInfo: { targetId: "worker-target", type: "worker" }, waitingForDebugger: true });
    await Bun.sleep(0);
    const methods = pipe.calls.filter(call => call.sessionId === "worker").map(call => call.method);
    expect(methods.indexOf("Fetch.enable")).toBeLessThan(methods.indexOf("Runtime.runIfWaitingForDebugger"));
    pipe.challenge("Proxy", "http://proxy.example:8080", "worker-request", "worker");
    await Bun.sleep(0);
    expect(pipe.responses).toEqual([{ response: "ProvideCredentials", username: "fixture-user", password: "fixture-password" }]);
    pipe.emit("page", "Target.detachedFromTarget", { sessionId: "worker" });
    pipe.challenge("Proxy", "http://proxy.example:8080", "detached-request", "worker");
    expect(pipe.responses).toHaveLength(1);
  } finally { dispose(); }
});

test("an explicit second CDP attachment does not create a second auth owner", async () => {
  const pipe = new AuthPipe();
  const dispose = await installBrowserProxyAuthentication(pipe, proxy);
  try {
    pipe.emit("", "Target.attachedToTarget", { sessionId: "manual", targetInfo: { targetId: "page-target", type: "page" }, waitingForDebugger: false });
    await Bun.sleep(0);
    expect(pipe.calls.filter(call => call.method === "Fetch.enable")).toHaveLength(1);
    pipe.challenge("Proxy", "http://proxy.example:8080", "first", "page");
    pipe.challenge("Proxy", "http://proxy.example:8080", "second", "manual");
    await Bun.sleep(0);
    expect(pipe.responses).toHaveLength(1);
  } finally { dispose(); }
});

test("profile preflight checks ownership without creating parents or claiming an empty profile", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-profile-preflight-"));
  try {
    // Windows temporary roots can use an 8.3 alias; compare their native canonical path.
    const canonicalDir = realpathSync.native(dir);
    const missing = join(dir, "parent", "profile");
    expect(dedicatedDirectory(missing, process.execPath, { checkOnly: true })).toBe(join(canonicalDir, "parent", "profile"));
    expect(existsSync(join(dir, "parent"))).toBe(false);
    const leaf = join(dir, "missing-leaf");
    expect(dedicatedDirectory(leaf, process.execPath, { checkOnly: true })).toBe(join(canonicalDir, "missing-leaf"));
    expect(existsSync(leaf)).toBe(false);
    if (process.platform !== "win32") {
      const empty = join(dir, "empty");
      mkdirSync(empty, { mode: 0o700 });
      expect(dedicatedDirectory(empty, process.execPath, { checkOnly: true })).toBe(realpathSync(empty));
      expect(existsSync(join(empty, profileMarker))).toBe(false);
      chmodSync(empty, 0o755);
      expect(() => dedicatedDirectory(empty, process.execPath, { checkOnly: true })).toThrow();
      expect(statSync(empty).mode & 0o777).toBe(0o755);
      expect(existsSync(join(empty, profileMarker))).toBe(false);
    }
  } finally { await removeMockCliDir(dir); }
});

test.skipIf(process.platform === "win32")("the pipe verifies actual proxy argv and strips secrets from the browser environment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-proxy-commandline-"));
  const script = join(dir, "fixture.ts"), capture = join(dir, "capture.json");
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(script, [
    'import { writeFileSync, writeSync } from "node:fs";',
    'const [capture, mode, ...args] = process.argv.slice(2);',
    'writeFileSync(capture, JSON.stringify({ args, environment: Object.keys(process.env) }));',
    'let reported = [...args];',
    'if (mode === "bypass") reported = reported.filter(arg => !arg.startsWith("--proxy-bypass-list="));',
    'if (mode === "direct") reported.push("--no-proxy-server");',
    'if (mode === "profile") reported = reported.map(arg => arg.startsWith("--user-data-dir=") ? "--user-data-dir=/another-profile" : arg);',
    'if (mode === "duplicate") reported.push("--proxy-server=http://another-proxy:80");',
    'let buffer = ""; const decoder = new TextDecoder();',
    'for await (const chunk of Bun.file(3).stream()) { buffer += decoder.decode(chunk, { stream: true });',
    '  for (let end; (end = buffer.indexOf("\\0")) !== -1;) {',
    '    const request = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);',
    '    writeSync(4, JSON.stringify({ id: request.id, result: request.method === "Browser.getBrowserCommandLine" ? { arguments: reported } : {} }) + "\\0");',
    '    if (request.method === "Browser.close") process.exit(0);',
    '  }',
    '}',
  ].join("\n"));
  const secretName = "GEMINATION_BROWSER_PROXY_PASSWORD";
  const previous = process.env[secretName];
  process.env[secretName] = "fixture-private-environment";
  try {
    for (const mode of ["valid", "bypass", "direct", "profile", "duplicate"]) {
      const executable = join(dir, "browser-" + mode);
      writeFileSync(executable, "#!/bin/sh\nexec " + [process.execPath, "run", "--no-env-file", script, capture, mode].map(quote).join(" ") + ' "$@"\n', { mode: 0o700 });
      const launch = CdpPipe.launch({ executable, profileDir: join(dir, "profile"), headless: true, proxy }, AbortSignal.timeout(10_000));
      if (mode === "valid") { const pipe = await launch; await pipe.close(); }
      else await expect(launch).rejects.toMatchObject({ message: "browser_launch_failed" });
      const recorded = JSON.parse(readFileSync(capture, "utf8"));
      expect(recorded.environment).not.toContain(secretName);
      expect(JSON.stringify(recorded.args)).not.toContain("fixture-password");
      expect(JSON.stringify(recorded.args)).not.toContain("fixture-user");
    }
  } finally {
    if (previous === undefined) delete process.env[secretName]; else process.env[secretName] = previous;
    await removeMockCliDir(dir);
  }
}, 30_000);

test("bound login stays owned until all windows close and restores cancellation handlers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-bound-login-"));
  const previous = { CI: process.env.CI, GEMINATION_NO_OPEN: process.env.GEMINATION_NO_OPEN };
  delete process.env.CI; delete process.env.GEMINATION_NO_OPEN;
  const interrupts = process.listenerCount("SIGINT"), terminations = process.listenerCount("SIGTERM");
  let observed: ChromiumLaunch | undefined, closes = 0, targets = 0;
  const exited = Promise.withResolvers<void>();
  const pipe = {
    async send(method: string) {
      if (method === "Target.getTargets") return { targetInfos: ++targets === 1 ? [{ targetId: "login", type: "page" }] : [] };
      if (method === "Target.attachToTarget") return { sessionId: "login-session" };
      return {};
    },
    waitForExit: () => exited.promise, assertHealthy() {},
    async close() { closes++; exited.resolve(); },
  } as unknown as CdpPipe;
  const launch = spyOn(CdpPipe, "launch").mockImplementation(async options => { observed = options; return pipe; });
  try {
    await openBoundBrowserLogin({ executable: process.execPath, profileDir: join(dir, "profile"), headless: true, proxy });
    expect(observed?.headless).toBe(false);
    expect(observed?.proxy).toEqual(proxy);
    expect(closes).toBe(1);
    expect(process.listenerCount("SIGINT")).toBe(interrupts);
    expect(process.listenerCount("SIGTERM")).toBe(terminations);
    expect(() => openGeminiLoginWindow(dir, { mode: "default", proxyServer: proxy.server })).toThrow("provider login");
  } finally {
    launch.mockRestore();
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await removeMockCliDir(dir);
  }
});

test("cancelling bound login closes its owned browser even during navigation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-bound-login-cancel-"));
  const previous = { CI: process.env.CI, GEMINATION_NO_OPEN: process.env.GEMINATION_NO_OPEN };
  delete process.env.CI; delete process.env.GEMINATION_NO_OPEN;
  const abort = new AbortController();
  let closes = 0;
  const pipe = {
    async send(method: string) {
      if (method === "Target.getTargets") return { targetInfos: [{ targetId: "login", type: "page" }] };
      if (method === "Target.attachToTarget") return { sessionId: "login-session" };
      if (method === "Page.navigate") { abort.abort(new Error("fixture cancellation")); return new Promise(() => {}); }
      return {};
    },
    async close() { closes++; },
  } as unknown as CdpPipe;
  const launch = spyOn(CdpPipe, "launch").mockResolvedValue(pipe);
  try {
    await expect(openBoundBrowserLogin({ executable: process.execPath, profileDir: join(dir, "profile"), headless: false, proxy }, { signal: abort.signal })).rejects.toThrow("fixture cancellation");
    expect(closes).toBe(1);
  } finally {
    launch.mockRestore();
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await removeMockCliDir(dir);
  }
});
