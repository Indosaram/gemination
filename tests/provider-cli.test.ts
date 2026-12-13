import { afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { browserEnvironment } from "../src/aside-environment.ts";
import { dedicatedDirectory, profileMarker } from "../src/chromium-settings.ts";
import { GATEWAY_VERSION } from "../src/provider-release.ts";
import { makeMockCli, prepareMockCli, removeMockCliDir } from "./helpers/mock-cli.ts";

beforeAll(prepareMockCli, 120_000);

const repo = join(import.meta.dir, "..");
const systemPath = [dirname(process.execPath), ...(process.platform === "win32" ? [] : ["/usr/bin", "/bin"])].join(delimiter);
const browserFilename = process.platform === "win32" ? "browser-gateway.exe" : "browser-gateway";
const browserBinding = {
  GEMINATION_ASIDE_PROFILE: "fixture-profile",
  GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test",
} as const;
const providerKey = "local-test-key";
// A temporary folder on a volume that ignores ownership (an external disk
// set to ignore it) stops every location check at that volume.
const tempVolumeIgnoresOwnership = process.platform === "darwin" && (() => {
  const mountPoint = Bun.spawnSync(["/bin/df", "-P", tmpdir()]).stdout.toString().split("\n")[1]?.split(/ +/).slice(5).join(" ");
  return Bun.spawnSync(["/sbin/mount"]).stdout.toString().split("\n").some(line => line.includes(` on ${mountPoint} (`) && /\bnoowners\b/.test(line));
})();
// Attaching a virtual disk needs an elevated process. GitHub's Windows runners
// have one, so CI always runs the test that attaches a disk.
const windowsAdmin = process.platform === "win32" && (process.env.CI === "true" || /"S-1-16-(?:12288|16384)"/.test(Bun.spawnSync(
  [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), "/groups", "/fo", "csv", "/nh"], { stdout: "pipe", stderr: "ignore" }).stdout.toString()));

let root: string;
// By its long name, as Windows opens it: the runner's temporary folder has a short (8.3) name.
beforeEach(() => { root = realpathSync.native(mkdtempSync(join(tmpdir(), "gemination-provider-cli-"))); });
afterEach(() => removeMockCliDir(root));

function run(args: readonly string[], key = "", env: Readonly<Record<string, string | undefined>> = {}) {
  return Bun.spawnSync([process.execPath, "--no-env-file", "run", "provider", ...args, "--config-dir", root], {
    cwd: repo,
    env: {
      PATH: systemPath,
      HOME: root,
      USERPROFILE: root,
      SystemRoot: process.env.SystemRoot,
      PATHEXT: process.platform === "win32" ? ".EXE" : undefined,
      PI_CODING_AGENT_DIR: root,
      API_KEY: "unrelated-application-key",
      GEMINATION_PROVIDER_API_KEY: key,
      // A test Mac that only one person uses may keep its temporary folders
      // on such a volume; the location tests below set this themselves.
      GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: process.env.GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION,
      ...env,
    },
    stdout: "pipe", stderr: "pipe",
  });
}

function cacheDamagedStockRelease(): string {
  const os = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const asset = `gemini-web2api-go_${GATEWAY_VERSION}_${os}_${arch}${os === "windows" ? ".exe" : ""}`;
  const directory = join(root, "provider");
  mkdirSync(directory);
  writeFileSync(join(directory, asset), "damaged release");
  return directory;
}

// The current Windows account's SID, as icacls takes it after a *.
function userSid(): string {
  const read = Bun.spawnSync([join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), "/user", "/fo", "csv", "/nh"], { stdout: "pipe", stderr: "ignore" });
  const sid = /"(S-1-[\d-]+)"/.exec(read.stdout.toString())?.[1];
  if (!sid) throw new Error("could not read the current account's SID");
  return sid;
}

// Leaves only the user, SYSTEM and Administrators on a folder, as a folder made private by hand.
function makePrivate(folder: string): void {
  expect(Bun.spawnSync(["icacls", folder, "/inheritance:r", "/grant:r", `*${userSid()}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F"],
    { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
}

function serveWindowsProfile(profile: string) {
  const { exitCode, stderr } = run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", profile], providerKey, { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test" });
  return { exitCode, stderr: stderr.toString() };
}

// Serves a profile on a free drive letter that subst makes stand for target.
function serveOnSubstitute(target: string) {
  const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const letter = ["P:", "Q:", "R:", "S:", "T:"].find(drive => !existsSync(drive + "\\"));
  expect(letter).toBeDefined();
  const drive = letter ?? "P:";
  expect(Bun.spawnSync([join(system32, "subst.exe"), drive, target], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
  try {
    const { exitCode, stderr } = serveWindowsProfile(drive + "\\profile");
    return { exitCode, refused: stderr.includes("a folder above the dedicated browser profile"), created: existsSync(join(target, "profile")) };
  } finally {
    Bun.spawnSync([join(system32, "cmd.exe"), "/d", "/c", join(system32, "subst.exe"), drive, "/d"], { stdout: "ignore", stderr: "ignore" });
  }
}

// Runs a diskpart script, which needs an elevated process (see windowsAdmin).
function diskpart(name: string, commands: readonly string[]) {
  const script = join(root, name);
  writeFileSync(script, commands.join("\r\n") + "\r\n");
  const result = Bun.spawnSync([join(process.env.SystemRoot ?? "C:\\Windows", "System32", "diskpart.exe"), "/s", script], { stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, output: `${result.stdout}${result.stderr}`.trim().slice(-800) };
}

test.each([
  "http://gateway.example/v1",
  "https://user:private-value@gateway.example/v1",
  "https://gateway.example/v1?key=private-value",
  "http://127.0.0.1:8083/v1/chat/completions",
])("rejects an unsafe or non-base URL before registering %s", (url) => {
  const result = run(["omp", url]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).not.toContain("private-value");
  expect(existsSync(join(root, "models.yml"))).toBe(false);
  expect(existsSync(join(root, "extensions"))).toBe(false);
});

test("requires the provider's own key before installing or starting the gateway", () => {
  const result = run(["serve"]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("GEMINATION_PROVIDER_API_KEY");
  expect(existsSync(join(root, "provider"))).toBe(false);
});

test("refuses a modified cached release before spawning it", () => {
  const directory = cacheDamagedStockRelease();

  const result = run(["serve"], providerKey, { GEMINATION_ASIDE_BIN: root, GEMINATION_ASIDE_MODE_ID: "unused" });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("SHA-256 mismatch");
  expect(existsSync(join(directory, "gateway.db"))).toBe(false);
});

test.each([
  ["profile only", { GEMINATION_ASIDE_PROFILE: "fixture-profile" }, "Set both GEMINATION_ASIDE_PROFILE and GEMINATION_GOOGLE_ACCOUNT"],
  ["account only", { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test" }, "Set both GEMINATION_ASIDE_PROFILE and GEMINATION_GOOGLE_ACCOUNT"],
  ["explicit empty", { GEMINATION_ASIDE_PROFILE: "" }, "Set both GEMINATION_ASIDE_PROFILE and GEMINATION_GOOGLE_ACCOUNT"],
  ["option-style profile", { ...browserBinding, GEMINATION_ASIDE_PROFILE: "--fixture-profile" }, "valid Aside profile ID"],
  ["invalid account email", { ...browserBinding, GEMINATION_GOOGLE_ACCOUNT: "missing-at-sign" }, "account email address"],
  ["invalid mode", { ...browserBinding, GEMINATION_ASIDE_MODE_ID: "not-a-menu-id" }, "Gemini menu mode ID"],
] as const)("rejects %s browser binding before using the cached stock gateway", (_case, env, message) => {
  cacheDamagedStockRelease();
  const result = run(["serve"], providerKey, env);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain(message);
});

test("requires an executable Aside command for a browser binding", () => {
  cacheDamagedStockRelease();
  makeMockCli(root, "aside", "process.exit(77);");
  const result = run(["serve"], providerKey, {
    ...browserBinding, GEMINATION_ASIDE_BIN: root, PATH: [root, systemPath].join(delimiter),
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("GEMINATION_ASIDE_BIN");
});

test("requires a local browser build even if the stock release is cached", () => {
  const directory = cacheDamagedStockRelease();
  mkdirSync(join(directory, browserFilename));
  const aside = makeMockCli(root, "aside", "process.exit(77);");
  const result = run(["serve"], providerKey, { ...browserBinding, GEMINATION_ASIDE_BIN: aside });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("bun run provider build-browser");
});

test("starts the browser gateway with its driver paths, account binding and scoped environment", () => {
  const directory = cacheDamagedStockRelease();
  const aside = makeMockCli(root, "aside", "process.exit(77);");
  const report = join(root, "startup.json");
  makeMockCli(directory, browserFilename, `
    import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(report)}, JSON.stringify({
      args: process.argv.slice(2), cwd: process.cwd(), env: process.env,
    }));
  `);

  const result = run(["serve", "--port", "8194"], providerKey, {
    ...browserBinding,
    PATH: [root, systemPath].join(delimiter),
    GEMINATION_ASIDE_MODE_ID: "2222222222222222",
    TMPDIR: root,
    XDG_CONFIG_HOME: root,
    GEMINATION_PROVIDER_ADMIN_TOKEN: "unrelated-admin-token",
    ASIDE_API_TOKEN: "unrelated-aside-token",
    SQL_DSN: "unrelated-sql-credential",
    GEMINATION_ERROR_REPLY_RETRY_DELAY: "20s",
    GEMINATION_ERROR_REPLY_LIMIT: "3",
    GEMINATION_ERROR_REPLY_COOLDOWN: "30m",
    GEMINATION_GOOGLE_SORRY_COOLDOWN: "2h",
    GEMINATION_MIN_SEND_INTERVAL: "45s",
    GEMINATION_CONTEXT_WINDOW: "24576",
    GEMINATION_MAX_OUTPUT_TOKENS: "6144",
    GEMINATION_BROWSER_TIMEOUT_MS: "300000",
    GEMINATION_MAX_CONCURRENT_PER_ACCOUNT: "3",
  });

  expect(result.exitCode).toBe(0);
  const invocation = JSON.parse(readFileSync(report, "utf8"));
  expect(invocation).toMatchObject({
    args: ["--port", "8194"],
    cwd: directory,
    env: {
      ...browserBinding,
      GEMINATION_ASIDE_MODE_ID: "2222222222222222",
      API_KEY: providerKey,
      GEMINATION_ASIDE_BIN: aside,
      GEMINATION_DRIVER_BUN: process.execPath,
      GEMINATION_DRIVER_PATH: join(repo, "src", "aside-driver.ts"),
      HOME: root,
      TMPDIR: root,
      XDG_CONFIG_HOME: root,
      GEMINATION_ERROR_REPLY_RETRY_DELAY: "20s",
      GEMINATION_ERROR_REPLY_LIMIT: "3",
      GEMINATION_ERROR_REPLY_COOLDOWN: "30m",
      GEMINATION_GOOGLE_SORRY_COOLDOWN: "2h",
      GEMINATION_MIN_SEND_INTERVAL: "45s",
      GEMINATION_CONTEXT_WINDOW: "24576",
      GEMINATION_MAX_OUTPUT_TOKENS: "6144",
      GEMINATION_BROWSER_TIMEOUT_MS: "300000",
      GEMINATION_MAX_CONCURRENT_PER_ACCOUNT: "3",
    },
  });
  expect(invocation.env.PATH.split(delimiter)).toContain(root);
  for (const name of ["GEMINATION_PROVIDER_API_KEY", "ADMIN_TOKEN", "GEMINATION_PROVIDER_ADMIN_TOKEN", "ASIDE_API_TOKEN", "SQL_DSN"]) {
    expect(invocation.env).not.toHaveProperty(name);
  }
});

test("an explicit Chromium selection starts the CDP gateway with the CLI-selected dedicated profile, not Aside or the stock release", () => {
  const directory = cacheDamagedStockRelease();
  const report = join(root, "cdp.json");
  const profileDir = join(root, "dedicated");
  makeMockCli(directory, browserFilename, `
    require('node:fs').writeFileSync(${JSON.stringify(report)}, JSON.stringify(process.env));
  `);
  const result = run(["serve", "--port", "8194", "--browser", "brave", "--browser-bin", process.execPath, "--headed", "--browser-profile-dir", profileDir], providerKey, {
    GEMINATION_BROWSER: "edge", GEMINATION_CHROME_BIN: join(root, "missing"), GEMINATION_BROWSER_HEADLESS: "1",
    GEMINATION_GOOGLE_ACCOUNT: "Fixture@example.test", GEMINATION_PROVIDER_ADMIN_TOKEN: "unrelated-token",
  });
  expect(result.exitCode).toBe(0);
  const env = JSON.parse(readFileSync(report, "utf8"));
  expect(env).toMatchObject({ GEMINATION_BROWSER: "brave", GEMINATION_CHROME_BIN: process.execPath, GEMINATION_BROWSER_HEADLESS: "0", GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test",
    GEMINATION_BROWSER_PROFILE_DIR: profileDir, GEMINATION_DRIVER_PATH: join(repo, "src", "chromium-driver.ts") });
  expect(env).not.toHaveProperty("GEMINATION_ASIDE_PROFILE");
  expect(env.GEMINATION_MAX_CONCURRENT_PER_ACCOUNT).toBe("2");
  expect(env).not.toHaveProperty("GEMINATION_PROVIDER_ADMIN_TOKEN");
}, 30_000);

test("an explicit ABKit selection starts the gateway with the ABKit driver, its claimed data dir and named profile", () => {
  const directory = cacheDamagedStockRelease();
  const report = join(root, "abkit.json");
  const dataDir = join(root, "abkit-data");
  makeMockCli(directory, browserFilename, `
    require('node:fs').writeFileSync(${JSON.stringify(report)}, JSON.stringify(process.env));
  `);
  const result = run(["serve", "--port", "8196", "--browser", "abkit", "--browser-bin", process.execPath, "--browser-profile-dir", dataDir], providerKey, {
    GEMINATION_GOOGLE_ACCOUNT: "Fixture@example.test", GEMINATION_ABKIT_PROFILE: "work", GEMINATION_MAX_CONCURRENT_PER_ACCOUNT: "1",
    // A bare GEMINATION_CHROME_BIN names the Studio window's browser, not the gateway's.
    GEMINATION_CHROME_BIN: join(root, "missing"),
  });
  expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  const env = JSON.parse(readFileSync(report, "utf8"));
  expect(env).toMatchObject({ GEMINATION_BROWSER: "abkit", GEMINATION_ABKIT_BIN: process.execPath, GEMINATION_ABKIT_DATA_DIR: dataDir,
    GEMINATION_ABKIT_PROFILE: "work", GEMINATION_MAX_CONCURRENT_PER_ACCOUNT: "1", GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test", GEMINATION_DRIVER_PATH: join(repo, "src", "abkit-driver.ts") });
  for (const name of ["GEMINATION_CHROME_BIN", "GEMINATION_BROWSER_PROFILE_DIR", "GEMINATION_BROWSER_HEADLESS", "GEMINATION_ASIDE_PROFILE"]) expect(env).not.toHaveProperty(name);
  expect(readFileSync(join(dataDir, profileMarker), "utf8")).toBe(dataDir + "\nabkit\n");
}, 30_000);

test("an ABKit gateway names a default profile and data dir and refuses settings it cannot honour", () => {
  const directory = cacheDamagedStockRelease();
  const report = join(root, "abkit.json");
  makeMockCli(directory, browserFilename, `
    require('node:fs').writeFileSync(${JSON.stringify(report)}, JSON.stringify(process.env));
  `);
  const flags = ["serve", "--browser", "abkit", "--browser-bin", process.execPath];
  const account = { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test" };
  expect(run(flags, providerKey, account).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(report, "utf8"))).toMatchObject({ GEMINATION_ABKIT_DATA_DIR: join(root, "abkit-data"), GEMINATION_ABKIT_PROFILE: "gemination" });
  for (const [args, env] of [
    [[...flags, "--headless"], account],
    [[...flags, "--proxy-server", "http://proxy.invalid:8080"], account],
    [flags, { ...account, GEMINATION_ASIDE_PROFILE: "fixture-profile" }],
    [flags, { ...account, GEMINATION_ABKIT_PROFILE: "../escape" }],
    [flags, { ...account, GEMINATION_BROWSER_PROFILE_DIR: join(root, "chromium-profile") }],
    [flags, { ...account, GEMINATION_BROWSER_HEADLESS: "1" }],
    [flags, {}],
  ] as const) {
    rmSync(report, { force: true });
    const refused = run(args, providerKey, env);
    expect(refused.exitCode).toBe(1);
    expect(existsSync(report)).toBe(false);
  }
  // Without --browser-bin the host is the one omp and Tern keep in ~/.o2/lib/abkit.
  const missing = run(["serve", "--browser", "abkit"], providerKey, account);
  expect(missing.exitCode).toBe(1);
  expect(missing.stderr.toString()).toContain("ABKit");
}, 30_000);

// These checks spawn the CLI too. On a busy Windows runner process startup
// alone can exceed Bun's five-second default. Keep every exit and file check.
test("provider login never opens an automatic or default browser without choosing a gateway browser", () => {
  const result = run(["login"], "", { GEMINATION_CHROME_BIN: process.execPath });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("--browser");
  expect(existsSync(join(root, "browser-profile"))).toBe(false);
}, 30_000);

test("a Chromium gateway refuses an existing unowned profile without changing it", () => {
  const profileDir = join(root, "daily");
  mkdirSync(profileDir);
  writeFileSync(join(profileDir, "Local State"), "not inspected");
  const result = run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", profileDir], providerKey, { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test" });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("existing browser profile");
  expect(readdirSync(profileDir)).toEqual(["Local State"]);
}, 30_000);

test("a Chromium gateway keeps a new or empty dedicated directory private and refuses it once other users can open it again", () => {
  const profile = join(root, "shared");
  const openToOthers = () => {
    if (process.platform !== "win32") return chmodSync(profile, 0o755);
    expect(Bun.spawnSync(["icacls", profile, "/grant", "*S-1-5-32-545:(OI)(CI)RX"], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
  };
  // macOS and Linux claim an existing empty folder; Windows uses only one it creates.
  if (process.platform !== "win32") {
    mkdirSync(profile);
    openToOthers();
  }
  const report = join(root, "gateway.txt");
  makeMockCli(cacheDamagedStockRelease(), browserFilename, `require('node:fs').writeFileSync(${JSON.stringify(report)}, process.env.GEMINATION_BROWSER_PROFILE_DIR);`);
  const serve = () => run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", profile], providerKey, { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test" });
  // The claim succeeds only if it leaves nobody else able to open the directory.
  expect(serve().exitCode).toBe(0);
  expect(readFileSync(report, "utf8")).toBe(profile);
  if (process.platform !== "win32") expect(statSync(profile).mode & 0o077).toBe(0);
  rmSync(report);
  openToOthers();
  // The second refusal shows the first did not quietly repair the permissions.
  expect([serve(), serve()].map(({ exitCode, stderr }) => ({ exitCode, refused: stderr.toString().includes("Other users can open") })))
    .toEqual([{ exitCode: 1, refused: true }, { exitCode: 1, refused: true }]);
  expect(existsSync(report)).toBe(false);
}, 30_000);

test.if(process.platform === "darwin")("a Chromium gateway refuses an empty dedicated directory that another account owns", () => {
  // macOS ships /var/empty as an empty folder that root owns.
  expect(statSync("/var/empty").uid).not.toBe(process.getuid?.());
  const result = run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", "/var/empty"], providerKey, { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test" });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("belongs to another user");
});

test.if(process.platform === "darwin")("a Chromium gateway removes a macOS access list that a new dedicated directory inherits and refuses one added later", () => {
  const parent = join(root, "shared parent");
  mkdirSync(parent);
  const allowOthers = (path: string, rights: string) => expect(Bun.spawnSync(["/bin/chmod", "+a", `group:everyone allow ${rights}`, path]).exitCode).toBe(0);
  const accessList = (path: string) => Bun.spawnSync(["/bin/ls", "-lde", path]).stdout.toString().split("\n").slice(1).filter(Boolean);
  allowOthers(parent, "list,search,readattr,file_inherit,directory_inherit");
  const profile = join(parent, "profile");
  const report = join(root, "gateway.txt");
  makeMockCli(cacheDamagedStockRelease(), browserFilename, `require('node:fs').writeFileSync(${JSON.stringify(report)}, process.env.GEMINATION_BROWSER_PROFILE_DIR);`);
  const serve = () => run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", profile], providerKey, { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test" });
  expect(serve().exitCode).toBe(0);
  expect({ report: readFileSync(report, "utf8"), accessList: accessList(profile) }).toEqual({ report: profile, accessList: [] });
  rmSync(report);
  allowOthers(profile, "list,search,readattr");
  expect([serve(), serve()].map(({ exitCode, stderr }) => ({ exitCode, refused: stderr.toString().includes("Other users can open") })))
    .toEqual([{ exitCode: 1, refused: true }, { exitCode: 1, refused: true }]);
  expect(existsSync(report)).toBe(false);
}, 30_000);

test("a Chromium gateway passes an explicit unsafe profile location setting to its driver and refuses any other value", () => {
  const report = join(root, "setting.txt");
  makeMockCli(cacheDamagedStockRelease(), browserFilename, `require('node:fs').writeFileSync(${JSON.stringify(report)}, process.env.GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION ?? "unset");`);
  const serve = (value: string) => run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", join(root, "dedicated")], providerKey,
    { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test", GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: value });
  const allowed = serve("1").exitCode;
  const forwarded = readFileSync(report, "utf8");
  rmSync(report);
  const misspelled = serve("yes");
  expect({ allowed, forwarded, misspelled: { exitCode: misspelled.exitCode, refused: misspelled.stderr.toString().includes("GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION must be 1 or unset") }, started: existsSync(report) })
    .toEqual({ allowed: 0, forwarded: "1", misspelled: { exitCode: 1, refused: true }, started: false });
}, 30_000);

test.if(tempVolumeIgnoresOwnership)("a Chromium gateway refuses a profile on a volume that ignores ownership unless a single-user Mac allows it", () => {
  makeMockCli(cacheDamagedStockRelease(), browserFilename, "process.exit(0)");
  const profile = join(root, "profile");
  const serve = (allow?: string) => {
    const { exitCode, stderr } = run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", profile], providerKey,
      { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test", GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: allow });
    return { exitCode, refused: stderr.toString().includes("ignores ownership"), warned: stderr.toString().includes("GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1"), created: existsSync(profile) };
  };
  expect([serve(), serve("1")]).toEqual([
    { exitCode: 1, refused: true, warned: false, created: false },
    { exitCode: 0, refused: false, warned: true, created: true },
  ]);
}, 30_000);

test.if(process.platform !== "win32" && !tempVolumeIgnoresOwnership)("a Chromium gateway refuses a profile below a folder that other users can write unless the folder is sticky", () => {
  makeMockCli(cacheDamagedStockRelease(), browserFilename, "process.exit(0)");
  const parent = join(root, "shared");
  mkdirSync(parent);
  const outcome = (mode: number) => {
    chmodSync(parent, mode);
    const { exitCode, stderr } = run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", join(parent, "profile")], providerKey,
      { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test", GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: undefined });
    return { mode: mode.toString(8), exitCode, refused: stderr.toString().includes("a folder above the dedicated browser profile") };
  };
  // Group write lets other accounts change the folder whenever they share the
  // group or a POSIX access list grants it, and the mode cannot tell which.
  expect([0o777, 0o775, 0o1777].map(outcome)).toEqual([
    { mode: "777", exitCode: 1, refused: true },
    { mode: "775", exitCode: 1, refused: true },
    { mode: "1777", exitCode: 0, refused: false },
  ]);
}, 30_000);

test.if(process.platform === "darwin" && !tempVolumeIgnoresOwnership)("a Chromium gateway refuses a profile below a folder whose macOS access list lets other users add or remove entries", () => {
  makeMockCli(cacheDamagedStockRelease(), browserFilename, "process.exit(0)");
  const parent = join(root, "shared");
  mkdirSync(parent);
  expect(Bun.spawnSync(["/bin/chmod", "+a", "group:everyone allow add_subdirectory,delete_child", parent]).exitCode).toBe(0);
  const { exitCode, stderr } = run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", join(parent, "profile")], providerKey,
    { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test", GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: undefined });
  expect({ exitCode, refused: stderr.toString().includes("a folder above the dedicated browser profile"), created: existsSync(join(parent, "profile")) })
    .toEqual({ exitCode: 1, refused: true, created: false });
}, 30_000);

test.if(process.platform === "darwin" && !tempVolumeIgnoresOwnership)("a Chromium gateway on macOS creates the missing folders above a new profile without the access list they would inherit", () => {
  makeMockCli(cacheDamagedStockRelease(), browserFilename, "process.exit(0)");
  const parent = join(root, "inheriting");
  mkdirSync(parent);
  // Folders created below it would let everyone add and remove their entries.
  expect(Bun.spawnSync(["/bin/chmod", "+a", "group:everyone allow add_subdirectory,delete_child,directory_inherit,only_inherit", parent]).exitCode).toBe(0);
  const created = join(parent, "new");
  const served = run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", join(created, "deeper", "profile")], providerKey,
    { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test", GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: undefined });
  // A folder made the ordinary way inherits the entry.
  const control = join(parent, "control");
  mkdirSync(control);
  const entries = (path: string) => Bun.spawnSync(["/bin/ls", "-lde", path]).stdout.toString().split("\n").slice(1).filter(Boolean).length;
  expect({ exitCode: served.exitCode, stderr: served.stderr.toString(), created: [entries(created), entries(join(created, "deeper"))], control: entries(control) })
    .toEqual({ exitCode: 0, stderr: "", created: [0, 0], control: 1 });
}, 30_000);

// Until it is private, each folder made above a new profile carries the
// access list of the folder above it, which may let another account replace
// what the folder holds, or open the folder itself to everyone.
test.if(process.platform === "darwin")("a new macOS profile is refused when another account replaces a folder made above it with a link or opens one to everyone, and no folder a link leads to loses its access list", () => {
  const realMkdir = fs.mkdirSync;
  const realSpawn = Bun.spawnSync;
  const entries = (path: string) => Bun.spawnSync(["/bin/ls", "-lde", path]).stdout.toString().split("\n").slice(1).filter(Boolean).length;
  // mkdir: the folder is replaced right after it is made. chmod: it is
  // replaced once the folders above it start to become private. widen: the
  // folder above it is opened to everyone before its list is gone, and the
  // folder is replaced on its own turn.
  const attempt = (step: "mkdir" | "chmod" | "widen") => {
    const base = join(root, step);
    const elsewhere = join(base, "elsewhere");
    // Folders of the user's own, each with an entry the user set.
    mkdirSync(join(elsewhere, "deepest"), { recursive: true });
    for (const folder of [elsewhere, join(elsewhere, "deepest")]) expect(Bun.spawnSync(["/bin/chmod", "+a", "group:everyone allow list,search", folder]).exitCode).toBe(0);
    const made = join(base, "new", "deeper");
    let replaced = false;
    const replace = () => {
      if (replaced || !existsSync(made)) return;
      replaced = true;
      renameSync(made, join(base, "moved"));
      symlinkSync(elsewhere, made);
    };
    let chmods = 0;
    const mkdir = spyOn(fs, "mkdirSync").mockImplementation((path, options) => {
      const result = realMkdir(path, options);
      if (step === "mkdir" && typeof options === "object" && options?.recursive) replace();
      return result;
    });
    const spawn = spyOn(Bun, "spawnSync").mockImplementation(((...args: Parameters<typeof Bun.spawnSync>) => {
      if (args[0][0] === "/bin/chmod") {
        chmods++;
        if (step === "widen" && chmods === 1) chmodSync(join(base, "new"), 0o777);
        if ((step === "chmod" && chmods === 1) || (step === "widen" && chmods === 2)) replace();
      }
      return realSpawn(...args);
    }) as typeof Bun.spawnSync);
    let refusal = "";
    try {
      dedicatedDirectory(join(made, "deepest", "profile"), process.execPath);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      refusal = error.message;
    } finally {
      mkdir.mockRestore();
      spawn.mockRestore();
    }
    return { refusal, kept: [entries(elsewhere), entries(join(elsewhere, "deepest"))], created: existsSync(join(elsewhere, "deepest", "profile")) };
  };
  const linked = { refusal: expect.stringContaining("above the dedicated browser profile is a link"), kept: [1, 1], created: false };
  expect([attempt("mkdir"), attempt("chmod"), attempt("widen")]).toEqual([
    linked, linked, { refusal: expect.stringContaining("can change a folder above the dedicated browser profile"), kept: [1, 1], created: false },
  ]);
}, 30_000);

test.if(process.platform === "win32")("a Chromium gateway refuses a claimed profile whose marker or nested file another account owns", () => {
  makeMockCli(cacheDamagedStockRelease(), browserFilename, "process.exit(0)");
  const serve = (profile: string) => run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", profile], providerKey, { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test" });
  const refusals = [".gemination-browser-v1", join("Default", "Network", "Cookies")].map((entry, index) => {
    const profile = join(root, `claimed-${index}`);
    expect(serve(profile).exitCode).toBe(0);
    const path = join(profile, entry);
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) writeFileSync(path, "");
    // LOCAL SERVICE stands for another account that wrote the entry.
    const setOwner = Bun.spawnSync(["icacls", path, "/setowner", "*S-1-5-19"], { stdout: "pipe", stderr: "pipe" });
    expect({ exitCode: setOwner.exitCode, output: `${setOwner.stdout}${setOwner.stderr}` }).toMatchObject({ exitCode: 0 });
    const refused = serve(profile);
    return { exitCode: refused.exitCode, otherOwner: refused.stderr.toString().includes("belongs to another user") };
  });
  expect(refusals).toEqual(Array(2).fill({ exitCode: 1, otherOwner: true }));
}, 30_000);

test.if(process.platform === "win32")("a Chromium gateway on Windows refuses an existing empty folder and a profile that holds a link at any depth", () => {
  makeMockCli(cacheDamagedStockRelease(), browserFilename, "process.exit(0)");
  const serve = (profile: string) => run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", profile], providerKey, { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test" });
  const existing = join(root, "existing");
  const elsewhere = join(root, "elsewhere");
  mkdirSync(existing);
  mkdirSync(elsewhere);
  // A junction needs no privilege; Windows would report its target's owner.
  const cmd = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
  const refusal = (result: ReturnType<typeof serve>) => ({ exitCode: result.exitCode, stderr: result.stderr.toString() });
  const linked = ["Default", join("Default", "Network")].map((link, index) => {
    const profile = join(root, `created-${index}`);
    const created = serve(profile).exitCode;
    mkdirSync(dirname(join(profile, link)), { recursive: true });
    const junction = Bun.spawnSync([cmd, "/d", "/c", "mklink", "/J", join(profile, link), elsewhere], { stdout: "ignore", stderr: "ignore" }).exitCode;
    return { created, junction, ...refusal(serve(profile)) };
  });
  expect({ existing: refusal(serve(existing)), linked }).toMatchObject({
    existing: { exitCode: 1, stderr: expect.stringContaining("existing browser profile") },
    linked: Array(2).fill({ created: 0, junction: 0, exitCode: 1, stderr: expect.stringContaining("holds a link") }),
  });
  expect(readdirSync(existing)).toEqual([]);
}, 30_000);

test.if(process.platform === "win32")("a Chromium gateway checks every entry of a Windows profile with thousands of files", () => {
  makeMockCli(cacheDamagedStockRelease(), browserFilename, "process.exit(0)");
  const profile = join(root, "large");
  const serve = () => run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", profile], providerKey, { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test" });
  expect(serve().exitCode).toBe(0);
  // Shaped like a browser cache: 50 folders of 100 files, all the user's own.
  for (let folder = 0; folder < 50; folder++) {
    const cache = join(profile, "Default", "Cache", String(folder));
    mkdirSync(cache, { recursive: true });
    for (let file = 0; file < 100; file++) writeFileSync(join(cache, String(file)), "");
  }
  const checked = serve();
  expect({ exitCode: checked.exitCode, stderr: checked.stderr.toString() }).toMatchObject({ exitCode: 0 });
}, 60_000);

test.if(process.platform === "win32")("a Chromium gateway on Windows refuses a profile below a folder that other accounts can change", () => {
  makeMockCli(cacheDamagedStockRelease(), browserFilename, "process.exit(0)");
  const parent = join(root, "shared");
  mkdirSync(parent);
  // BUILTIN\Users may add, remove and rename entries.
  expect(Bun.spawnSync(["icacls", parent, "/grant", "*S-1-5-32-545:(OI)(CI)M"], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
  const { exitCode, stderr } = run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", join(parent, "profile")], providerKey, { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test" });
  expect({ exitCode, refused: stderr.toString().includes("a folder above the dedicated browser profile"), created: existsSync(join(parent, "profile")) })
    .toEqual({ exitCode: 1, refused: true, created: false });
}, 30_000);

// A drive letter that subst makes stand for a folder is no volume root.
test.if(process.platform === "win32")("a Chromium gateway on Windows refuses a profile on a drive letter that stands for a folder other accounts can delete", () => {
  makeMockCli(cacheDamagedStockRelease(), browserFilename, "process.exit(0)");
  const target = join(root, "substituted");
  mkdirSync(target);
  // Delete on the folder itself lets another account rename it and put its own in its place.
  expect(Bun.spawnSync(["icacls", target, "/grant", "*S-1-5-32-545:(D)"], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
  expect(serveOnSubstitute(target)).toEqual({ exitCode: 1, refused: true, created: false });
}, 30_000);

test.if(process.platform === "win32")("a Chromium gateway on Windows checks the folders above the folder that a drive letter stands for", () => {
  makeMockCli(cacheDamagedStockRelease(), browserFilename, "process.exit(0)");
  // A private folder below one that other accounts may change.
  const shared = join(root, "shared");
  const target = join(shared, "private");
  mkdirSync(target, { recursive: true });
  expect(Bun.spawnSync(["icacls", shared, "/grant", "*S-1-5-32-545:(OI)(CI)M"], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
  makePrivate(target);
  expect(serveOnSubstitute(target)).toEqual({ exitCode: 1, refused: true, created: false });
}, 30_000);

test.if(process.platform === "win32")("a Chromium gateway on Windows checks the folders above the folder that a junction leads to, and opens that folder", () => {
  const report = join(root, "gateway.txt");
  makeMockCli(cacheDamagedStockRelease(), browserFilename, `require('node:fs').writeFileSync(${JSON.stringify(report)}, process.env.GEMINATION_BROWSER_PROFILE_DIR);`);
  // exposed is private but lies below a folder that other accounts may change; own lies below the user's folders only.
  const shared = join(root, "shared");
  const exposed = join(shared, "private");
  const own = join(root, "own");
  for (const folder of [exposed, own]) mkdirSync(folder, { recursive: true });
  expect(Bun.spawnSync(["icacls", shared, "/grant", "*S-1-5-32-545:(OI)(CI)M"], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
  makePrivate(exposed);
  // Each junction lies in a folder that only the user may change.
  const junction = (target: string, name: string) => {
    const link = join(root, name);
    symlinkSync(target, link, "junction");
    return link;
  };
  const exposedLink = junction(exposed, "exposed-link");
  const direct = serveWindowsProfile(join(exposedLink, "profile"));
  // A drive letter may stand for the junction itself.
  const lettered = serveOnSubstitute(exposedLink);
  const accepted = serveWindowsProfile(join(junction(own, "own-link"), "profile"));
  expect({
    direct: { exitCode: direct.exitCode, refused: direct.stderr.includes("a folder above the dedicated browser profile") },
    lettered,
    accepted: { exitCode: accepted.exitCode, created: existsSync(join(own, "profile")) },
  }).toEqual({
    direct: { exitCode: 1, refused: true },
    lettered: { exitCode: 1, refused: true, created: false },
    accepted: { exitCode: 0, created: true },
  });
  expect(existsSync(join(exposed, "profile"))).toBe(false);
  // The browser gets the folder that was checked, not the junction, so a junction changed afterwards cannot move it.
  expect(readFileSync(report, "utf8")).toBe(join(own, "profile"));
}, 30_000);

test.if(process.platform === "win32")("a Chromium profile on Windows is refused below a junction or a file symbolic link that appears after its path was named, and nothing is made where it leads", () => {
  // A symbolic link of file type does not read as a folder. Creating one
  // needs the elevation that CI has; a junction needs none.
  const kinds = windowsAdmin ? ["junction", "file"] as const : ["junction"] as const;
  const attempt = (kind: "junction" | "file") => {
    const own = join(root, `own-${kind}`);
    mkdirSync(own);
    const later = join(root, `later-${kind}`);
    const realNative = realpathSync.native;
    // The link appears right after Gemination names the folders on the path.
    // Following a file link to a folder fails, so existsSync cannot tell.
    let linked = false;
    const native = spyOn(realpathSync, "native").mockImplementation(((path: fs.PathLike) => {
      const named = realNative(path);
      if (!linked) {
        linked = true;
        symlinkSync(own, later, kind);
      }
      return named;
    }) as typeof realpathSync.native);
    let refusal = "";
    try {
      dedicatedDirectory(join(later, "profile"), process.execPath);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      refusal = error.message;
    } finally {
      native.mockRestore();
    }
    return { refusal, created: existsSync(join(own, "profile")) };
  };
  expect(kinds.map(attempt)).toEqual(kinds.map(() => ({ refusal: expect.stringContaining("above the dedicated browser profile is a link"), created: false })));
});

test.if(process.platform === "win32")("a new Windows profile is refused when nothing is left at its path by the closing check", () => {
  const profile = join(root, "profile");
  const realWrite = fs.writeFileSync;
  // The profile moves away right after its marker is written.
  const write = spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
    realWrite(file, data, options);
    if (String(file).startsWith(profile + sep)) renameSync(profile, join(root, "moved"));
  });
  let refusal = "";
  try {
    dedicatedDirectory(profile, process.execPath);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    refusal = error.message;
  } finally {
    write.mockRestore();
  }
  // The marker went to the moved profile, so the closing check gave the refusal.
  expect({ refusal, marked: existsSync(join(root, "moved", profileMarker)) }).toEqual({ refusal: expect.stringContaining("Could not verify the owner"), marked: true });
});

// Runs the Windows profile check as Gemination starts it, in a PowerShell
// session that first runs prelude and then the check's own program, unchanged.
// seen collects what the session printed. The session's cmdlets load their
// modules: the session sees only the modules that come with Windows PowerShell,
// so loading one does not scan every module a CI runner has, and it has two
// minutes, as the tests that use it have five.
function preludeBeforeCheck(prelude: string, env: Readonly<Record<string, string>>, seen: { stdout: string; stderr: string }) {
  const realSpawn = Bun.spawnSync;
  return spyOn(Bun, "spawnSync").mockImplementation(((...args: Parameters<typeof Bun.spawnSync>) => {
    const [command, options] = args;
    const at = command.indexOf("-EncodedCommand");
    if (at < 0) return realSpawn(...args);
    const session = `$program = [System.Text.Encoding]::Unicode.GetString([System.Convert]::FromBase64String($env:GEMINATION_TEST_PROGRAM))\n${prelude}\nInvoke-Expression $program`;
    const result = realSpawn([...command.slice(0, at + 1), Buffer.from(session, "utf16le").toString("base64")], {
      env: { ...options?.env, ...env, PSModulePath: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "Modules"), GEMINATION_TEST_PROGRAM: command[at + 1] ?? "" },
      timeout: 120_000, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    seen.stdout += result.stdout.toString();
    seen.stderr += result.stderr.toString();
    return result;
  }) as typeof Bun.spawnSync);
}

// Another account that owns or can change a folder above the profile could
// make it a junction to a private folder while the check reads that folder,
// and turn it back once the check has moved on. The check must read the
// folder as one entry, its owner and its access list alike. Giving a folder
// another owner needs the elevation that CI has.
test.if(process.platform === "win32")("a Windows profile is refused below a folder that another account owns or can change, even when that folder turns into a junction to a private folder once the check starts reading it", () => {
  const target = join(root, "private");
  mkdirSync(target);
  makePrivate(target);
  const attempt = (kind: "owned" | "shared") => {
    const parent = join(root, kind);
    mkdirSync(parent);
    const profile = dedicatedDirectory(join(parent, "profile"), process.execPath);
    // LOCAL SERVICE stands for another account that owns the folder;
    // BUILTIN\Users may change the folder itself, not what it holds.
    const change = kind === "owned" ? ["/setowner", "*S-1-5-19"] : ["/grant", "*S-1-5-32-545:M"];
    expect(Bun.spawnSync(["icacls", parent, ...change], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
    const seen = { stdout: "", stderr: "" };
    // Right after the check opens the folder above the profile ($file), or
    // reads its attributes without a handle ($attributes), that folder becomes
    // the junction, and it stays one while the check judges it. It is the
    // folder again at the third of those writes, if the check gets that far.
    const spawn = preludeBeforeCheck(`$global:reads = 0
$null = Set-PSBreakpoint -Variable file, attributes -Mode Write -Action {
  $global:reads++
  if ($global:reads -eq 1) {
    [System.IO.Directory]::Move($env:GEMINATION_TEST_PARENT, $env:GEMINATION_TEST_ASIDE)
    $null = New-Item -ItemType Junction -Path $env:GEMINATION_TEST_PARENT -Value $env:GEMINATION_TEST_TARGET
    [Console]::Out.WriteLine('junction')
  }
  if ($global:reads -eq 3) {
    [System.IO.Directory]::Delete($env:GEMINATION_TEST_PARENT)
    [System.IO.Directory]::Move($env:GEMINATION_TEST_ASIDE, $env:GEMINATION_TEST_PARENT)
    [Console]::Out.WriteLine('folder')
  }
}`, { GEMINATION_TEST_PARENT: parent, GEMINATION_TEST_ASIDE: join(root, `${kind}-aside`), GEMINATION_TEST_TARGET: target }, seen);
    let refusal = "";
    try {
      dedicatedDirectory(profile, process.execPath);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      refusal = error.message;
    } finally {
      spawn.mockRestore();
    }
    return { refusal, swaps: seen.stdout.split(/\r?\n/).filter(Boolean), errors: seen.stderr };
  };
  const kinds = windowsAdmin ? ["owned", "shared"] as const : ["shared"] as const;
  const refusals = { owned: "belongs to another user", shared: "can change a folder above the dedicated browser profile" };
  expect(kinds.map(attempt)).toEqual(kinds.map(kind => ({ refusal: expect.stringContaining(refusals[kind]), swaps: expect.arrayContaining(["junction"]), errors: expect.any(String) })));
}, 300_000);

// A system policy such as AppLocker or WDAC starts PowerShell in Constrained
// Language mode, where the check cannot run.
test.if(process.platform === "win32")("a Windows profile is refused while PowerShell runs in Constrained Language mode and accepted in Full Language mode", () => {
  const profile = dedicatedDirectory(join(root, "profile"), process.execPath);
  const check = (mode: "FullLanguage" | "ConstrainedLanguage") => {
    const seen = { stdout: "", stderr: "" };
    const spawn = preludeBeforeCheck(`$ExecutionContext.SessionState.LanguageMode = '${mode}'`, {}, seen);
    let refusal = "";
    try {
      dedicatedDirectory(profile, process.execPath);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      refusal = error.message;
    } finally {
      spawn.mockRestore();
    }
    return { refusal, errors: seen.stderr };
  };
  expect({ full: check("FullLanguage"), constrained: check("ConstrainedLanguage") }).toEqual({
    full: { refusal: "", errors: expect.any(String) },
    constrained: { refusal: expect.stringContaining("Could not verify the owner"), errors: expect.any(String) },
  });
}, 300_000);

// Reaching this computer's administrative share needs an elevated process, as attaching a disk does.
test.if(windowsAdmin)("a Chromium gateway on Windows refuses a profile in a network folder, by a mapped drive letter or a UNC path", () => {
  makeMockCli(cacheDamagedStockRelease(), browserFilename, "process.exit(0)");
  const net = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "net.exe");
  // Named by its long path: a short (8.3) name need not resolve through the share.
  const local = realpathSync.native(root);
  const share = `\\\\localhost\\${local[0]}$`;
  // A letter that Windows remembers for another share reads as free, but net use lists it.
  const listed = Bun.spawnSync([net, "use"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" }).stdout.toString();
  const letter = ["M:", "N:", "O:", "U:"].find(drive => !existsSync(drive + "\\") && !listed.includes(drive));
  expect(letter).toBeDefined();
  const drive = letter ?? "M:";
  const mapped = Bun.spawnSync([net, "use", drive, share, "/persistent:no"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  // Only a mapping made here is removed afterwards.
  expect({ exitCode: mapped.exitCode, output: `${mapped.stdout}${mapped.stderr}`.trim() }).toMatchObject({ exitCode: 0 });
  try {
    const refused = (profile: string) => {
      const { exitCode, stderr } = serveWindowsProfile(profile);
      return { exitCode, refused: stderr.includes("not in a network folder") };
    };
    expect([refused(`${share}${local.slice(2)}\\unc\\profile`), refused(`${drive}${local.slice(2)}\\mapped\\profile`)])
      .toEqual(Array(2).fill({ exitCode: 1, refused: true }));
    expect([existsSync(join(root, "unc")), existsSync(join(root, "mapped"))]).toEqual([false, false]);
  } finally {
    Bun.spawnSync([net, "use", drive, "/delete", "/y"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  }
}, 30_000);

test.if(process.platform === "win32")("a Chromium gateway on Windows refuses a profile on a drive that does not exist", () => {
  makeMockCli(cacheDamagedStockRelease(), browserFilename, "process.exit(0)");
  const letter = ["J:", "K:", "L:"].find(drive => !existsSync(drive + "\\"));
  expect(letter).toBeDefined();
  const { exitCode, stderr } = serveWindowsProfile(`${letter ?? "J:"}\\profile`);
  expect({ exitCode, refused: stderr.includes("drive of the dedicated browser profile does not exist") }).toEqual({ exitCode: 1, refused: true });
}, 30_000);

test.if(process.platform === "win32")("a Chromium profile on a volume that Windows cannot name is refused with an explanation", () => {
  // Windows names no folder on a volume that bypasses its mount manager, as on some RAM disks; Bun reports EISDIR.
  const native = spyOn(realpathSync, "native").mockImplementation(() => {
    throw Object.assign(new Error("EISDIR: illegal operation on a directory, realpath"), { code: "EISDIR" });
  });
  try {
    expect(() => dedicatedDirectory(join(root, "profile"), process.execPath)).toThrow("Windows cannot name the drive");
  } finally {
    native.mockRestore();
  }
});

test.if(process.platform === "win32")("a Chromium profile on Windows is accepted while a browser's user-data folder lies on a volume that Windows cannot name", () => {
  // A stand-in for %LOCALAPPDATA%, which holds the browsers' user-data folders, on such a volume.
  const local = join(root, "local");
  mkdirSync(join(local, "Google", "Chrome", "User Data"), { recursive: true });
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = local;
  const realNative = realpathSync.native;
  const native = spyOn(realpathSync, "native").mockImplementation(((path: fs.PathLike) => {
    if (String(path).toLowerCase().startsWith(local.toLowerCase())) throw Object.assign(new Error("EISDIR: illegal operation on a directory, realpath"), { code: "EISDIR" });
    return realNative(path);
  }) as typeof realpathSync.native);
  let refusal = "";
  try {
    dedicatedDirectory(join(root, "profile"), process.execPath);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    refusal = error.message;
  } finally {
    native.mockRestore();
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
  }
  expect({ refusal, created: existsSync(join(root, "profile")) }).toEqual({ refusal: "", created: true });
});

test.if(windowsAdmin)("a Chromium gateway on Windows accepts a profile at the root of a data volume that every signed-in user may modify, but not once they may remove entries in it", () => {
  makeMockCli(cacheDamagedStockRelease(), browserFilename, "process.exit(0)");
  const letter = ["V:", "W:", "X:", "Y:", "Z:"].find(drive => !existsSync(drive + "\\"));
  expect(letter).toBeDefined();
  const drive = letter ?? "V:";
  // Detaching by the short (8.3) path of the runner's temporary folder
  // reported the disk as already detached and left it attached, so both
  // diskpart runs name the image by its long path.
  const image = join(realpathSync.native(root), "data.vhdx");
  const attached = diskpart("attach.txt", [`create vdisk file="${image}" maximum=64 type=expandable`, `select vdisk file="${image}"`, "attach vdisk",
    "create partition primary", "format fs=ntfs quick", `assign letter=${drive[0]}`]);
  let detached: ReturnType<typeof diskpart> | undefined;
  try {
    expect(attached).toMatchObject({ exitCode: 0 });
    // Windows 10 and 11 format a data volume with this entry on its root:
    // Authenticated Users may modify the root itself, Delete included. Nobody
    // can delete or rename a volume root.
    expect(Bun.spawnSync(["icacls", drive + "\\", "/grant", "*S-1-5-11:M"], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
    const profile = drive + "\\profile";
    const { exitCode, stderr } = run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", profile], providerKey, { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test" });
    expect({ exitCode, stderr: stderr.toString(), created: existsSync(profile) }).toMatchObject({ exitCode: 0, created: true });
    // Whoever may remove entries in the root could replace any folder in it.
    expect(Bun.spawnSync(["icacls", drive + "\\", "/grant", "*S-1-5-11:(DC)"], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
    const second = serveWindowsProfile(drive + "\\second");
    expect({ exitCode: second.exitCode, refused: second.stderr.includes("a folder above the dedicated browser profile"), created: existsSync(drive + "\\second") })
      .toEqual({ exitCode: 1, refused: true, created: false });
  } finally {
    detached = diskpart("detach.txt", [`select vdisk file="${image}"`, "detach vdisk"]);
  }
  // A disk left attached keeps its image open, so the folder cannot be removed.
  expect(detached).toMatchObject({ exitCode: 0 });
}, 60_000);

test.if(windowsAdmin)("a Chromium gateway on Windows refuses a profile below a folder where a volume is mounted", () => {
  const report = join(root, "gateway.txt");
  makeMockCli(cacheDamagedStockRelease(), browserFilename, `require('node:fs').writeFileSync(${JSON.stringify(report)}, process.env.GEMINATION_BROWSER_PROFILE_DIR);`);
  const image = join(root, "mounted.vhdx");
  const mount = join(root, "mount");
  mkdirSync(mount);
  // Without a drive letter, Windows names the volume's folders through the mount folder.
  const attached = diskpart("attach.txt", [`create vdisk file="${image}" maximum=64 type=expandable`, `select vdisk file="${image}"`, "attach vdisk",
    "create partition primary", "format fs=ntfs quick", "remove all noerr", `assign mount="${mount}"`]);
  let detached: ReturnType<typeof diskpart> | undefined;
  try {
    expect(attached).toMatchObject({ exitCode: 0 });
    // The owner and access list read through the mount folder are the volume root's, here made private.
    makePrivate(mount);
    const served = serveWindowsProfile(join(mount, "profile"));
    expect({ exitCode: served.exitCode, refused: served.stderr.includes("above the dedicated browser profile is a link"), created: existsSync(join(mount, "profile")), gateway: existsSync(report) ? readFileSync(report, "utf8") : undefined })
      .toEqual({ exitCode: 1, refused: true, created: false, gateway: undefined });
  } finally {
    Bun.spawnSync([join(process.env.SystemRoot ?? "C:\\Windows", "System32", "mountvol.exe"), mount + "\\", "/D"], { stdout: "ignore", stderr: "ignore" });
    detached = diskpart("detach.txt", [`select vdisk file="${image}"`, "detach vdisk"]);
  }
  expect(detached).toMatchObject({ exitCode: 0 });
}, 60_000);

test.if(process.platform === "win32")("a Chromium gateway on Windows creates the missing folders above a new profile with the profile's access list", () => {
  makeMockCli(cacheDamagedStockRelease(), browserFilename, "process.exit(0)");
  const base = join(root, "base");
  mkdirSync(base);
  // Folders created in base would let Everyone change them, as new folders in a volume root let every signed-in user.
  expect(Bun.spawnSync(["icacls", base, "/grant", "*S-1-1-0:(OI)(CI)(IO)M"], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
  const created = join(base, "new");
  const served = run(["serve", "--browser", "chrome", "--browser-bin", process.execPath, "--browser-profile-dir", join(created, "profile")], providerKey, { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test" });
  // A folder made the ordinary way inherits base's entry for Everyone.
  const control = join(base, "control");
  mkdirSync(control);
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const listAccess = Buffer.from(`$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.SecurityIdentifier]
'user ' + [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
foreach ($rule in [System.IO.DirectoryInfo]::new($env:GEMINATION_TEST_PATH).GetAccessControl('Access').GetAccessRules($true, $true, $sid)) { $rule.IdentityReference.Value }`, "utf16le").toString("base64");
  const access = (path: string) => {
    const read = Bun.spawnSync([powershell, "-NoProfile", "-NonInteractive", "-EncodedCommand", listAccess],
      { env: { ...browserEnvironment(), GEMINATION_TEST_PATH: path }, stdout: "pipe", stderr: "pipe" });
    const lines = read.stdout.toString().split(/\r?\n/).filter(Boolean);
    const user = lines.find(line => line.startsWith("user "))?.slice(5);
    const accounts = lines.filter(line => !line.startsWith("user "));
    return { read: read.exitCode, user: user !== undefined && accounts.includes(user), everyone: accounts.includes("S-1-1-0"), error: read.stderr.toString().trim().slice(0, 300) };
  };
  expect({ served: served.exitCode, created: access(created), control: access(control) }).toEqual({
    served: 0, created: { read: 0, user: true, everyone: false, error: "" }, control: { read: 0, user: true, everyone: true, error: "" },
  });
}, 30_000);

test("ego lite binds an explicitly prepared profile to its discovered executable and refuses unowned profiles", () => {
  const platform = process.platform;
  const installDir = platform === "win32" ? join(root, "Citro Labs", "ego lite", "Application") : join(root, "Applications", "ego lite.app", "Contents", "MacOS");
  mkdirSync(installDir, { recursive: true });
  const app = makeMockCli(installDir, platform === "win32" ? "ego.exe" : "ego lite", "process.exit(0)");
  const profile = join(root, "ego-dedicated");
  const flags = ["--browser", "ego-lite", "--browser-profile-dir", profile];
  const env = { GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test", PROGRAMFILES: root, LOCALAPPDATA: root };
  if (platform !== "darwin" && platform !== "win32") {
    const refused = run(["login", ...flags, "--browser-bin", app], "", env);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain("only on macOS and Windows");
    expect(existsSync(profile)).toBe(false);
    return;
  }
  const noLogin = run(["serve", ...flags], providerKey, env);
  expect(noLogin.exitCode).toBe(1);
  expect(noLogin.stderr.toString()).toContain("provider login");
  expect(existsSync(profile)).toBe(false);
  const daily = platform === "win32" ? join(root, "Citro Labs", "ego lite", "User Data") : join(root, "Library", "Application Support", "Citro Labs", "ego lite");
  const nested = join(daily, "unowned");
  expect(run(["login", "--browser", "ego-lite", "--browser-bin", app, "--browser-profile-dir", nested], "", env).stderr.toString()).toContain("normal user-data directory");
  expect(existsSync(nested)).toBe(false);
  const old = join(root, "browser-profile");
  mkdirSync(old);
  writeFileSync(join(old, "Local State"), "unowned");
  expect(run(["login", "--browser", "ego-lite", "--browser-bin", app], "", env).exitCode).toBe(1);
  expect(readdirSync(old)).toEqual(["Local State"]);
  const report = join(root, "gateway.json");
  makeMockCli(cacheDamagedStockRelease(), browserFilename, `require('node:fs').writeFileSync(${JSON.stringify(report)}, JSON.stringify({ kind: process.env.GEMINATION_BROWSER, app: process.env.GEMINATION_CHROME_BIN, profile: process.env.GEMINATION_BROWSER_PROFILE_DIR }));`);
  const login = run(["login", ...flags, "--browser-bin", app], "", env);
  expect(login.exitCode).toBe(0);
  expect(run(["serve", ...flags], providerKey, env).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(report, "utf8"))).toEqual({ kind: "ego-lite", app, profile });
}, 30_000);

function fixtureGo(name: string, exit: number): string {
  const moduleDir = realpathSync(join(repo, "providers", "gemini-web2api-go", "browser"));
  return makeMockCli(root, name, `
    import { resolve } from "node:path";
    import { writeFileSync } from "node:fs";
    const args = process.argv.slice(2);
    const output = args[args.indexOf("-o") + 1];
    if (process.cwd() !== ${JSON.stringify(moduleDir)} || args[0] !== "build" || args.at(-1) !== "."
        || !output || !resolve(output).startsWith(${JSON.stringify(root + sep)})
        || process.env.API_KEY || process.env.GEMINATION_PROVIDER_API_KEY) process.exit(75);
    writeFileSync(output, "fixture gateway", { mode: 0o755 });
    process.exit(${exit});
  `);
}

test("builds the browser module with Go from PATH and publishes the executable in the config directory", () => {
  fixtureGo("go", 0);
  const result = run(["build-browser"], providerKey, { PATH: [root, systemPath].join(delimiter) });
  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(root, "provider", browserFilename), "utf8")).toBe("fixture gateway");
});

test("retains the existing gateway and discards partial output when the selected Go executable fails", () => {
  const go = fixtureGo("selected go", 17);
  const directory = join(root, "provider");
  const target = join(directory, browserFilename);
  mkdirSync(directory);
  writeFileSync(target, "previous gateway", { mode: 0o700 });

  const result = run(["build-browser"], providerKey, { GEMINATION_GO_BINARY: go });

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("exit 17");
  expect(readFileSync(target, "utf8")).toBe("previous gateway");
  expect(readdirSync(directory)).toEqual([browserFilename]);
});
