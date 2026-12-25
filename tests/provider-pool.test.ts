import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { MAX_POOL_CONFIG_BYTES, parseProviderPool, parseProviderPoolStatus, prepareProviderPool, readProviderPool } from "../src/provider-pool.ts";
import { makeMockCli, prepareMockCli, removeMockCliDir } from "./helpers/mock-cli.ts";

beforeAll(prepareMockCli, 120_000);
let root: string;
beforeEach(() => { root = realpathSync.native(mkdtempSync(join(tmpdir(), "gemination-pool-"))); });
afterEach(() => removeMockCliDir(root));
const repo = join(import.meta.dir, "..");
const browserFilename = process.platform === "win32" ? "browser-gateway.exe" : "browser-gateway";
const systemPath = [dirname(process.execPath), ...(process.platform === "win32" ? [] : ["/usr/bin", "/bin"])].join(delimiter);
const account = (id = "alpha", extra = {}) => ({ id, email: id + "@example.test", browser: "chrome", executable: process.execPath, ...extra });
const manifest = (extra = {}) => ({ version: 1, id: "work", accounts: [account()], ...extra });
const parse = (value: unknown) => parseProviderPool(JSON.stringify(value));
function writeConfig(value: unknown): string {
  const path = join(root, "pool.json");
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
}
function command(args: string[], extra: Record<string, string | undefined> = {}) {
  return Bun.spawnSync([process.execPath, "--no-env-file", "run", "provider", ...args, "--config-dir", root], {
    cwd: repo, env: {
      PATH: systemPath, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot,
      PATHEXT: process.platform === "win32" ? ".EXE" : undefined,
      GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: process.env.GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION,
      ...extra,
    }, stdout: "pipe", stderr: "pipe",
  });
}

test("manifest resolves independent bindings without creating profiles or inheriting a global account", async () => {
  const config = await parse(manifest({ accounts: [account("alpha"), account("beta", { headless: true })] }));
  const pool = prepareProviderPool(config, root, {}, {
    GEMINATION_GOOGLE_ACCOUNT: "unrelated@example.test", GEMINATION_BROWSER: "edge",
    GEMINATION_BROWSER_PROXY_SERVER: "http://unrelated.invalid:8080", GEMINATION_BROWSER_HEADLESS: "1",
  });
  expect(pool.bootstrap).toMatchObject({ version: 1, id: "work", maxConcurrentPerEgress: 1 });
  expect(pool.bootstrap.accounts.map(item => item.binding.GEMINATION_GOOGLE_ACCOUNT)).toEqual(["alpha@example.test", "beta@example.test"]);
  expect(pool.bootstrap.accounts.map(item => item.binding.GEMINATION_BROWSER_HEADLESS)).toEqual(["0", "1"]);
  expect(pool.bootstrap.accounts.every(item => !("GEMINATION_BROWSER_PROXY_SERVER" in item.binding))).toBe(true);
  expect(pool.members[0]?.launch?.profileDir).toBe(join(root, "provider", "pools", "work", "alpha", "browser-profile"));
  expect(existsSync(join(root, "provider"))).toBe(false);
}, 30_000);

test.each([
  manifest({ version: 2 }), manifest({ id: "../escape" }), manifest({ accounts: [] }),
  manifest({ maxConcurrentPerEgress: 0 }), manifest({ maxConcurrentPerEgress: 33 }),
  manifest({ maxConcurrentPerEgress: 1.5 }), manifest({ surprise: true }),
  manifest({ accounts: [account("alpha", { asideProfile: "mixed" })] }),
  manifest({ accounts: [{ id: "aside", email: "aside@example.test", asideProfile: "one", proxy: "office" }] }),
  manifest({ accounts: [account("alpha", { profileDir: "relative" })] }),
  manifest({ proxies: { office: { server: "http://proxy.invalid:8080", password: "private-value" } } }),
  manifest({ proxies: { office: { server: "http://user:private-value@proxy.invalid:8080" } } }),
  manifest({ accounts: Array.from({ length: 33 }, (_, i) => account("a" + i)) }),
  manifest({ accounts: [account("alpha", { enabled: false })] }),
])("rejects malformed or ambiguous pool configuration %#", async value => {
  await expect(parse(value)).rejects.toThrow();
});

test.each([
  '{"version":1,"version":1,"id":"work","accounts":[]}',
  '{"version":1,"id":"work","accounts":[{"id":"alpha","email":"alpha@example.test","browser":"chrome","browser":"edge"}]}',
  '{"version":1,"id":"work","accounts":[{"id":"alpha","email":"alpha@example.test","browser":"chrome","\\u0062rowser":"edge"}]}',
  '{"version":1,"id":"work","proxies":{"one":{"server":"http://one:80","server":"http://two:80"}},"accounts":[]}',
])("rejects duplicate JSON members before using their last value %#", async source => {
  await expect(parseProviderPool(source)).rejects.toThrow("duplicate");
});

test("bounds malformed JSON, oversized files, nesting and invalid UTF-8 without echoing input", async () => {
  await expect(parseProviderPool('{"password":"private-value",}')).rejects.toThrow("valid JSON");
  await expect(parseProviderPool(" ".repeat(MAX_POOL_CONFIG_BYTES + 1))).rejects.toThrow("1 MiB");
  await expect(parse({ nested: JSON.parse("[".repeat(20) + "0" + "]".repeat(20)) })).rejects.toThrow("too complex");
  const path = join(root, "bad.json");
  writeFileSync(path, Buffer.from([0xff]));
  await expect(readProviderPool(path)).rejects.toThrow("UTF-8");
  writeFileSync(path, " ".repeat(MAX_POOL_CONFIG_BYTES + 1));
  await expect(readProviderPool(path)).rejects.toThrow("1 MiB");
  await expect(readProviderPool(root)).rejects.toThrow("Cannot read");
});

test("normalizes Google email identity and rejects duplicate IDs, accounts and Aside profiles", async () => {
  const normalized = await parse(manifest({ accounts: [account("alpha", { email: "ALPHA@example.test" })] }));
  expect(normalized.accounts[0]?.email).toBe("alpha@example.test");
  await expect(parse(manifest({ accounts: [account(), account("alpha", { email: "different@example.test" })] }))).rejects.toThrow("IDs must be unique");
  await expect(parse(manifest({ accounts: [account(), account("beta", { email: "ALPHA@example.test" })] }))).rejects.toThrow("email addresses must be unique");
  await expect(parse(manifest({ accounts: [
    { id: "a", email: "a@example.test", asideProfile: "same" },
    { id: "b", email: "b@example.test", asideProfile: "same", asideBin: "/different" },
  ] }))).rejects.toThrow("distinct Aside profiles");
  await expect(parse(manifest({ accounts: [account("alpha", { proxy: "absent" })] }))).rejects.toThrow("undefined proxy");
});

test("disabled members need no installed browser or secret; an explicit login selects only its account", async () => {
  const config = await parse(manifest({
    proxies: { office: { server: "http://proxy.invalid", usernameEnv: "MISSING_USER", passwordEnv: "MISSING_PASS" } },
    accounts: [account(), account("beta", { enabled: false, executable: join(root, "missing"), proxy: "office" })],
  }));
  const pool = prepareProviderPool(config, root, {}, {});
  expect(pool.bootstrap.accounts.map(item => item.id)).toEqual(["alpha"]);
  expect(() => prepareProviderPool(config, root, { accountId: "missing" })).toThrow("does not exist");
  expect(() => prepareProviderPool(config, root, { accountId: "beta" })).toThrow("install");
}, 30_000);

test("proxy references resolve only into the designated member and never into the saved manifest", async () => {
  const path = writeConfig(manifest({
    proxies: { office: { server: "HTTP://proxy.invalid", usernameEnv: "POOL_USER", passwordEnv: "POOL_PASS" } },
    accounts: [account("alpha", { proxy: "office" }), account("beta")],
  }));
  const original = readFileSync(path, "utf8");
  const pool = prepareProviderPool(await readProviderPool(path), root, {}, { POOL_USER: "proxy-user", POOL_PASS: "private-value" });
  expect(pool.bootstrap.accounts[0]?.binding).toMatchObject({
    GEMINATION_BROWSER_PROXY_SERVER: "http://proxy.invalid:80",
    GEMINATION_BROWSER_PROXY_USERNAME: "proxy-user", GEMINATION_BROWSER_PROXY_PASSWORD: "private-value",
  });
  expect(pool.bootstrap.accounts[1]?.binding).not.toHaveProperty("GEMINATION_BROWSER_PROXY_PASSWORD");
  expect(readFileSync(path, "utf8")).toBe(original);
  expect(original).not.toContain("private-value");
  expect(existsSync(join(root, "provider"))).toBe(false);
}, 30_000);

test("profile aliases and nested directories are rejected before any profile is claimed", async () => {
  const profile = join(root, "one");
  for (const other of [join(root, "one", "..", "one"), join(profile, "nested")]) {
    const config = await parse(manifest({ accounts: [account("alpha", { profileDir: profile }), account("beta", { profileDir: other })] }));
    expect(() => prepareProviderPool(config, root, { claimProfiles: true })).toThrow("distinct, non-nested");
    expect(existsSync(profile)).toBe(false);
  }
  mkdirSync(profile);
  const linked = join(root, "alias");
  symlinkSync(profile, linked, process.platform === "win32" ? "junction" : "dir");
  const config = await parse(manifest({ accounts: [account("alpha", { profileDir: profile }), account("beta", { profileDir: linked })] }));
  expect(() => prepareProviderPool(config, root)).toThrow("distinct, non-nested");
});

const abkit = (id: string, extra = {}) => ({ id, email: id + "@example.test", browser: "abkit", executable: process.execPath, ...extra });

test("ABKit members share one pool data dir with a named profile each, claimed only when serving", async () => {
  const config = await parse(manifest({ accounts: [abkit("alpha"), abkit("beta", { profile: "second" }), account("gamma")] }));
  const dataDir = join(root, "provider", "pools", "work", "abkit-data");
  const pool = prepareProviderPool(config, root, {}, { GEMINATION_ABKIT_PROFILE: "unrelated", GEMINATION_ABKIT_DATA_DIR: join(root, "unrelated") });
  const [alpha, beta, gamma] = pool.bootstrap.accounts;
  expect(alpha).toMatchObject({ driverPath: join(repo, "src", "abkit-driver.ts"), binding: { GEMINATION_GOOGLE_ACCOUNT: "alpha@example.test",
    GEMINATION_BROWSER: "abkit", GEMINATION_ABKIT_BIN: process.execPath, GEMINATION_ABKIT_DATA_DIR: dataDir, GEMINATION_ABKIT_PROFILE: "alpha" } });
  expect(beta?.binding).toMatchObject({ GEMINATION_ABKIT_DATA_DIR: dataDir, GEMINATION_ABKIT_PROFILE: "second" });
  expect(gamma?.driverPath).toBe(join(repo, "src", "chromium-driver.ts"));
  for (const member of [alpha!, beta!]) {
    expect(Object.keys(member.binding).filter(name => /CHROME|ASIDE_BIN|ASIDE_PROFILE|BROWSER_PROFILE_DIR|HEADLESS|PROXY/.test(name))).toEqual([]);
  }
  expect(existsSync(join(root, "provider"))).toBe(false);
  prepareProviderPool(config, root, { claimProfiles: true }, {});
  expect(readFileSync(join(dataDir, ".gemination-browser-v1"), "utf8")).toBe(dataDir + "\nabkit\n");
}, 30_000);

test.each([
  manifest({ accounts: [abkit("alpha", { proxy: "office" })], proxies: { office: { server: "http://proxy.invalid:8080" } } }),
  manifest({ accounts: [abkit("alpha", { headless: true })] }),
  manifest({ accounts: [abkit("alpha", { profileDir: "/tmp/chromium-profile" })] }),
  manifest({ accounts: [abkit("alpha", { asideProfile: "aside" })] }),
  manifest({ accounts: [abkit("alpha", { profile: "../escape" })] }),
  manifest({ accounts: [abkit("alpha", { profile: "a/b" })] }),
  manifest({ accounts: [abkit("alpha", { dataDir: "relative" })] }),
  manifest({ accounts: [abkit("alpha", { browser: "webkit" })] }),
])("rejects an ABKit member with another browser's settings or an unsafe name %#", async value => {
  await expect(parse(value)).rejects.toThrow();
});

test("ABKit members must use distinct profiles in one data dir", async () => {
  await expect(parse(manifest({ accounts: [abkit("alpha", { profile: "beta" }), abkit("beta")] }))).rejects.toThrow("distinct ABKit profiles");
  const shared = join(root, "shared");
  mkdirSync(shared);
  const linked = join(root, "linked");
  symlinkSync(shared, linked, process.platform === "win32" ? "junction" : "dir");
  const aliases = await parse(manifest({ accounts: [abkit("alpha", { dataDir: shared, profile: "same" }), abkit("beta", { dataDir: linked, profile: "same" })] }));
  expect(() => prepareProviderPool(aliases, root)).toThrow("distinct ABKit profiles");
  const variants = await parse(manifest({ accounts: [abkit("alpha", { profile: "Same" }), abkit("beta", { profile: "same" })] }));
  // A profile is a folder in the data dir, so a case variant is the same profile where folder names ignore case.
  if (process.platform === "linux") expect(prepareProviderPool(variants, root).members).toHaveLength(2);
  else expect(() => prepareProviderPool(variants, root)).toThrow("distinct ABKit profiles");
  // A disabled member owns its profile too: its login selects only itself.
  const disabled = await parse(manifest({ accounts: [abkit("alpha"),
    abkit("beta", { enabled: false, dataDir: join(root, "provider", "pools", "work", "abkit-data"), profile: "alpha" })] }));
  expect(() => prepareProviderPool(disabled, root, { accountId: "beta" })).toThrow("distinct ABKit profiles");
  expect(() => prepareProviderPool(disabled, root)).toThrow("distinct ABKit profiles");
});

test("an ABKit data dir may not overlap a Chromium profile or another ABKit data dir", async () => {
  const profile = join(root, "chromium");
  for (const dataDir of [profile, join(profile, "abkit"), root]) {
    const config = await parse(manifest({ accounts: [account("alpha", { profileDir: profile }), abkit("beta", { dataDir })] }));
    expect(() => prepareProviderPool(config, root, { claimProfiles: true })).toThrow("distinct, non-nested");
  }
  const nested = await parse(manifest({ accounts: [abkit("alpha", { dataDir: join(root, "one") }), abkit("beta", { dataDir: join(root, "one", "two") })] }));
  expect(() => prepareProviderPool(nested, root, { claimProfiles: true })).toThrow("distinct, non-nested");
  expect(existsSync(profile)).toBe(false);
});

test("an ABKit member needs an installed ABKit host", async () => {
  const config = await parse(manifest({ accounts: [abkit("alpha", { executable: join(root, "missing", "ABHost") })] }));
  expect(() => prepareProviderPool(config, root, {}, {})).toThrow("ABKit");
  const fallback = await parse(manifest({ accounts: [{ id: "alpha", email: "alpha@example.test", browser: "abkit" }] }));
  expect(() => prepareProviderPool(fallback, root, {}, { HOME: root, USERPROFILE: root })).toThrow("ABKit");
});

test("pool serve claims the ABKit data dir and hands its members to the ABKit driver", () => {
  const directory = join(root, "provider");
  mkdirSync(directory, { mode: 0o700 });
  const report = join(root, "startup.json");
  makeMockCli(directory, browserFilename, `
    require("node:fs").writeFileSync(${JSON.stringify(report)}, await Bun.stdin.text());
  `);
  const path = writeConfig(manifest({ accounts: [abkit("alpha"), abkit("beta")] }));
  const validated = command(["validate", "--pool", path]);
  expect({ code: validated.exitCode, stderr: validated.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  const dataDir = join(root, "provider", "pools", "work", "abkit-data");
  expect(existsSync(dataDir)).toBe(false);
  const served = command(["serve", "--pool", path, "--port", "8197"], { GEMINATION_PROVIDER_API_KEY: "test-api-key" });
  expect({ code: served.exitCode, stderr: served.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  const bootstrap = JSON.parse(readFileSync(report, "utf8"));
  expect(bootstrap.accounts.map((member: { driverPath: string }) => member.driverPath)).toEqual([join(repo, "src", "abkit-driver.ts"), join(repo, "src", "abkit-driver.ts")]);
  expect(bootstrap.accounts.map((member: { binding: Record<string, string> }) => member.binding.GEMINATION_ABKIT_PROFILE)).toEqual(["alpha", "beta"]);
  expect(readFileSync(join(dataDir, ".gemination-browser-v1"), "utf8")).toBe(dataDir + "\nabkit\n");
}, 60_000);

test("an ABKit pool login without an interactive desktop is refused before its data dir is made", () => {
  const path = writeConfig(manifest({ accounts: [abkit("alpha")] }));
  const result = command(["login", "--pool", path, "--account", "alpha"], { CI: "true" });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toMatch(/interactive desktop|only on macOS/);
  expect(existsSync(join(root, "provider"))).toBe(false);
});

test("a missing secret fails before profile creation, with a redacted diagnostic", async () => {
  const config = await parse(manifest({
    proxies: { office: { server: "http://proxy.invalid", usernameEnv: "POOL_USER", passwordEnv: "POOL_PASS" } },
    accounts: [account("alpha"), account("beta", { proxy: "office" })],
  }));
  let message = "";
  try { prepareProviderPool(config, root, { claimProfiles: true }, { POOL_USER: "private-user" }); }
  catch (error) { message = (error as Error).message; }
  expect(message).toContain("proxy");
  expect(message).not.toContain("private-user");
  expect(existsSync(join(root, "provider"))).toBe(false);
});

test("provider validate is a read-only real CLI path and rejects conflicting settings", () => {
  const path = writeConfig(manifest());
  const valid = command(["validate", "--pool", path]);
  expect({ code: valid.exitCode, stderr: valid.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  expect(valid.stdout.toString()).toContain("1 enabled accounts");
  expect(existsSync(join(root, "provider"))).toBe(false);
  for (const env of [
    { GEMINATION_GOOGLE_ACCOUNT: "unrelated@example.test" },
    { GEMINATION_ASIDE_PROFILE: "unrelated" },
    { GEMINATION_BROWSER_PROXY_SERVER: "http://proxy.invalid:80" },
  ]) {
    const result = command(["validate", "--pool", path], env);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("pool owns");
  }
  const fromEnv = command(["validate"], { GEMINATION_PROVIDER_POOL: path });
  expect(fromEnv.exitCode).toBe(0);
}, 60_000);

test("provider validate refuses an ordinary browser profile without changing its contents", () => {
  const daily = join(root, "ordinary-profile");
  mkdirSync(daily);
  writeFileSync(join(daily, "Preferences"), "private-fixture-do-not-read");
  const path = writeConfig(manifest({ accounts: [account("alpha", { profileDir: daily })] }));
  const result = command(["validate", "--pool", path]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("personal browser profile");
  expect(result.stderr.toString()).not.toContain("private-fixture-do-not-read");
  expect(existsSync(join(daily, ".gemination-browser-v1"))).toBe(false);
  expect(readFileSync(join(daily, "Preferences"), "utf8")).toBe("private-fixture-do-not-read");
}, 30_000);

test("pool serve sends one bounded private stdin bootstrap and no member secrets in argv or gateway env", () => {
  const directory = join(root, "provider");
  // Match build-browser's private directory even with a desktop umask of 002.
  mkdirSync(directory, { mode: 0o700 });
  const report = join(root, "startup.json");
  makeMockCli(directory, browserFilename, `
    const input = await Bun.stdin.text();
    require("node:fs").writeFileSync(${JSON.stringify(report)}, JSON.stringify({ args: process.argv.slice(2), env: process.env, input: JSON.parse(input) }));
  `);
  const path = writeConfig(manifest({
    proxies: { office: { server: "http://proxy.invalid:8080", usernameEnv: "POOL_USER", passwordEnv: "POOL_PASS" } },
    accounts: [account("alpha", { proxy: "office" }), account("beta")],
  }));
  const result = command(["serve", "--pool", path, "--port", "8195"], {
    GEMINATION_PROVIDER_API_KEY: "test-api-key", POOL_USER: "proxy-user", POOL_PASS: "private-proxy-value",
    UNRELATED_SECRET: "unrelated-value",
  });
  expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  const invocation = JSON.parse(readFileSync(report, "utf8"));
  expect(invocation.args).toEqual(["--port", "8195"]);
  expect(invocation.env).toMatchObject({ GEMINATION_POOL_BOOTSTRAP: "stdin", GEMINATION_DRIVER_BUN: process.execPath, API_KEY: "test-api-key" });
  for (const name of ["POOL_USER", "POOL_PASS", "UNRELATED_SECRET", "GEMINATION_GOOGLE_ACCOUNT", "GEMINATION_BROWSER_PROXY_PASSWORD", "GEMINATION_PROVIDER_POOL"]) expect(invocation.env).not.toHaveProperty(name);
  expect(invocation.input.accounts[0].binding.GEMINATION_BROWSER_PROXY_PASSWORD).toBe("private-proxy-value");
  expect(invocation.input.accounts[1].binding).not.toHaveProperty("GEMINATION_BROWSER_PROXY_PASSWORD");
  expect(invocation.input.accounts[0].driverPath).toBe(join(repo, "src", "chromium-driver.ts"));
  expect(`${result.stdout}${result.stderr}`).not.toContain("private-proxy-value");
  expect(readFileSync(path, "utf8")).not.toContain("private-proxy-value");
}, 60_000);

// Each case starts the real CLI, like the other CLI tests in this file.
test.each([
  ["validate", "--pool"], ["validate", "--pool", "a", "--pool", "b"],
  ["serve", "--account", "alpha"], ["build-browser", "--pool", "pool.json"],
  ["omp", "--proxy-server", "http://proxy.invalid:80"],
].map(args => ({ args })))("new provider flags cannot be silently ignored %#", ({ args }) => {
  const result = command(args);
  expect(result.exitCode).toBe(1);
  expect(existsSync(join(root, "provider"))).toBe(false);
}, 30_000);

test("proxy settings on Aside or stock mode fail closed before downloading or launching", () => {
  for (const env of [{}, { GEMINATION_ASIDE_PROFILE: "aside", GEMINATION_GOOGLE_ACCOUNT: "aside@example.test" }]) {
    const result = command(["serve", "--proxy-server", "http://proxy.invalid:8080"], { GEMINATION_PROVIDER_API_KEY: "key", ...env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("explicit Chromium");
    expect(existsSync(join(root, "provider"))).toBe(false);
  }
});

test("pool login requires an explicit member and never opens a different account", () => {
  const path = writeConfig(manifest());
  expect(command(["login", "--pool", path]).stderr.toString()).toContain("--account");
  expect(command(["login", "--pool", path, "--account", "missing"]).stderr.toString()).toContain("does not exist");
  expect(existsSync(join(root, "provider"))).toBe(false);
});

test("status validation exposes only the public contract and rejects incompatible servers", () => {
  const status = {
    object: "gemination.pool", id: "work", max_concurrent_per_egress: 1, password: "private-value",
    accounts: [{ id: "alpha", egress: "proxy-1", busy: false, available: false, state: "cooldown",
      retry_after_seconds: 15, action: "wait", email: "private@example.test", credentials: { password: "private-value" } }],
  };
  const parsed = parseProviderPoolStatus(status);
  expect(JSON.stringify(parsed)).not.toContain("private");
  expect(parsed.accounts[0]).toMatchObject({ id: "alpha", state: "cooldown", retry_after_seconds: 15 });
  expect(() => parseProviderPoolStatus({ accounts: [] })).toThrow("Invalid");
  expect(() => parseProviderPoolStatus({ ...status, accounts: [{ ...status.accounts[0], action: "print-secret" }] })).toThrow("Invalid");
});

test("real pool-status CLI authenticates, strips private fields and refuses redirects", async () => {
  const requests: string[] = [];
  let mode = "valid";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname);
      expect(request.headers.get("authorization")).toBe("Bearer status-fixture-key");
      if (mode === "redirect") return Response.redirect(new URL("/elsewhere", request.url), 302);
      if (mode === "invalid") return Response.json({ accounts: [], password: "private-value" });
      return Response.json({ object: "gemination.pool", id: "work", max_concurrent_per_egress: 1, accounts: [], credentials: "private-value" });
    },
  });
  const invoke = async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", "run", "provider", "pool-status", server.url.origin + "/v1", "--config-dir", root], {
      cwd: repo, env: { PATH: systemPath, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot,
        GEMINATION_PROVIDER_API_KEY: "status-fixture-key" }, stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  };
  try {
    const good = await invoke();
    expect(good.code).toBe(0);
    expect(JSON.parse(good.stdout)).toEqual({ object: "gemination.pool", id: "work", max_concurrent_per_egress: 1, accounts: [] });
    mode = "invalid";
    expect((await invoke()).stderr).toContain("Invalid provider pool status");
    mode = "redirect";
    const redirected = await invoke();
    expect(redirected.code).toBe(1);
    expect(redirected.stderr).toContain("Cannot reach");
    expect(requests).toEqual(["/v1/pool", "/v1/pool", "/v1/pool"]);
  } finally { server.stop(true); }
}, 30_000);

// CI installs Go, so CI always runs this test; a host without Go skips it.
const goToolchain = Bun.which("go");
test.skipIf(!goToolchain && process.env.CI !== "true")("real CLI bootstrap starts the Go pool, authenticates status and cleans up its owned process", async () => {
  const go = goToolchain;
  if (!go) throw new Error("CI requires the Go toolchain for this integration test.");
  const directory = join(root, "provider");
  mkdirSync(directory, { mode: 0o700 });
  const binary = join(directory, browserFilename);
  const built = Bun.spawnSync([go, "build", "-buildvcs=false", "-o", binary, "."], {
    cwd: join(repo, "providers", "gemini-web2api-go", "browser"), stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { ...process.env, GOTOOLCHAIN: "local", GOENV: "off", GOWORK: "off", GOPROXY: "off" },
  });
  expect(built.exitCode, built.stderr.toString()).toBe(0);
  const config = writeConfig(manifest({
    proxies: { office: { server: "http://proxy.invalid:8080", usernameEnv: "POOL_USER", passwordEnv: "POOL_PASS" } },
    accounts: [account("alpha", { proxy: "office" }), account("beta")],
  }));
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = reservation.port!;
  reservation.stop(true);
  const child = Bun.spawn([process.execPath, "--no-env-file", "run", "provider", "serve", "--pool", config, "--port", String(port), "--config-dir", root], {
    cwd: repo, env: {
      PATH: systemPath, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot,
      GEMINATION_PROVIDER_API_KEY: "integration-fixture-key", POOL_USER: "proxy-user", POOL_PASS: "private-value",
      GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: process.env.GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION,
    }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const stdout = new Response(child.stdout).text(), stderr = new Response(child.stderr).text();
  const base = "http://127.0.0.1:" + port + "/v1";
  const headers = { Authorization: "Bearer integration-fixture-key" };
  const stop = async () => {
    if (child.exitCode !== null) return;
    if (process.platform === "win32") {
      // Windows TerminateProcess is not a POSIX signal. Terminate only this
      // fixture's owned CLI/gateway tree so a test never leaves a server behind.
      Bun.spawnSync([join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), "/PID", String(child.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" });
    } else child.kill("SIGTERM");
    await child.exited;
  };
  try {
    let ready = false;
    for (let attempt = 0; attempt < 300 && child.exitCode === null; attempt++) {
      const response = await fetch(base + "/pool", { headers, signal: AbortSignal.timeout(500) }).catch(() => undefined);
        if (response?.ok) {
          const status = parseProviderPoolStatus(await response.json());
          expect(status.accounts.map(item => item.id)).toEqual(["alpha", "beta"]);
          expect(status.accounts.map(item => item.egress)).toEqual(["proxy-1", "direct"]);
          expect(JSON.stringify(status)).not.toMatch(/private-value|proxy\.invalid|@example/);
          ready = true;
          break;
        }
        await response?.body?.cancel();
      await Bun.sleep(100);
    }
    if (!ready) {
      await stop();
      throw new Error("Pool did not start: " + await stderr);
    }
    const capabilities = await (await fetch(base + "/capabilities", { headers })).json() as Record<string, unknown>;
    expect(capabilities).toMatchObject({ backend: "browser", pooling: { enabled: true, account_header: "X-Gemination-Account" } });
    const denied = await fetch(base + "/pool");
    expect(denied.status).toBe(401);
    await denied.body?.cancel();
    const models = await (await fetch(base + "/models", { headers })).json() as { data: unknown[] };
    expect(models.data.length).toBeGreaterThan(0);
    await stop();
    if (process.platform !== "win32") expect(await child.exited).toBe(0);
    expect(await stdout).toContain("Starting Gemination pool work");
    expect(await stderr).not.toContain("private-value");
  } finally {
    await stop();
  }
}, 120_000);
