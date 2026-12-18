import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbkitBatch, AbkitSession } from "../src/abkit-driver.ts";
import { AbkitHost } from "../src/abkit-host.ts";
import { abkitDataDirectory, findAbkitHost } from "../src/abkit-settings.ts";
import { AbkitTab } from "../src/abkit-tab.ts";
import { runDriver } from "../src/page-driver.ts";
import { makeFakeAbHost, type FakeHostPlan, type FakeHostReport } from "./helpers/fake-abhost.ts";
import { prepareMockCli, removeMockCliDir } from "./helpers/mock-cli.ts";

beforeAll(prepareMockCli, 120_000);
let root: string;
beforeEach(() => { root = realpathSync.native(mkdtempSync(join(tmpdir(), "gemination-abkit-"))); });
afterEach(() => removeMockCliDir(root));

const email = "fixture@example.test";
const unsent = () => ({ prompt: "must not send", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(root, "cooldown") });

async function withTab(plan: FakeHostPlan, use: (tab: AbkitTab, refusal: { reason?: string }) => Promise<void>) {
  const { executable, report } = makeFakeAbHost(root, plan);
  const host = await AbkitHost.launch({ executable, dataDir: join(root, "data") }, AbortSignal.timeout(20_000));
  const refusal = {};
  try {
    await use(await AbkitTab.create(host, "alpha", { email, refusal }), refusal);
  } finally { await host.close(); }
  return JSON.parse(readFileSync(report, "utf8")) as FakeHostReport;
}

// The stand-in host would report its start; the session must refuse first.
test("an ABKit session refuses an unclaimed data dir before starting its host", async () => {
  const { executable, report } = makeFakeAbHost(root);
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, "left by another program"), "");
  const session = new AbkitSession({ executable, dataDir, profile: "alpha" }, email);
  await expect(runDriver(unsent(), AbortSignal.timeout(10_000), session)).rejects.toMatchObject({ message: "browser_profile_refused", exitCode: 78 });
  expect(existsSync(report)).toBe(false);
});

test("an ABKit data dir another browser claimed is refused", async () => {
  const { executable, report } = makeFakeAbHost(root);
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { mode: 0o700 });
  writeFileSync(join(dataDir, ".gemination-browser-v1"), `${dataDir}\n${process.execPath}\n`, { mode: 0o600 });
  const session = new AbkitSession({ executable, dataDir, profile: "alpha" }, email);
  await expect(runDriver(unsent(), AbortSignal.timeout(10_000), session)).rejects.toMatchObject({ message: "browser_profile_refused", exitCode: 78 });
  expect(existsSync(report)).toBe(false);
});

test("an ABKit session starts its host on the claimed data dir and evaluates in the isolated world of its named profile", async () => {
  const { executable, report } = makeFakeAbHost(root, { eval: { ok: { value: { value: 42 } } } });
  const dataDir = abkitDataDirectory(join(root, "data"));
  expect(readFileSync(join(dataDir, ".gemination-browser-v1"), "utf8")).toBe(dataDir + "\nabkit\n");
  const session = new AbkitSession({ executable, dataDir, profile: "alpha" }, email);
  const options = { signal: AbortSignal.timeout(20_000), timeout: 20_000 };
  await session.connect(options);
  const lines = await session.repl([
    'const tab = await openTab("https://gemini.google.com/app");',
    "console.log(tab.url());",
    "console.log(String(await tab.evaluate(() => 42, undefined)));",
    "await closeTab(tab);",
  ].join("\n"), options);
  await session.close();
  expect(lines).toEqual(["https://gemini.google.com/app", "42"]);
  const { argv, requests } = JSON.parse(readFileSync(report, "utf8")) as FakeHostReport;
  expect(argv).toEqual(["--data-dir", dataDir]);
  expect(requests.find(request => request.op === "open")).toMatchObject({ url: "about:blank", profile: "alpha" });
  expect(requests.find(request => request.op === "goto")).toMatchObject({ url: "https://gemini.google.com/app" });
  expect(requests.find(request => request.op === "eval")).toMatchObject({ world: "isolated", args: [null, null] });
  expect(requests.at(-1)).toMatchObject({ op: "close" });
});

test("overlapping ABKit turns own separate tabs and closing one leaves its sibling usable", async () => {
  const { executable, report } = makeFakeAbHost(root);
  const batch = new AbkitBatch({ executable, dataDir: abkitDataDirectory(join(root, "data")), profile: "alpha" }, email);
  const first = batch.session(), second = batch.session();
  const options = { signal: AbortSignal.timeout(20_000), timeout: 20_000 };
  try {
    await Promise.all([first.connect(options), second.connect(options)]);
    await Promise.all([
      first.repl('globalThis.chat = await openTab("https://gemini.google.com/app/first");', options),
      second.repl('globalThis.chat = await openTab("https://gemini.google.com/app/second");', options),
    ]);
    await first.close();
    expect(await second.repl("console.log((await snapshot(chat)).url);", options)).toEqual(["https://gemini.google.com/app/second"]);
    await second.close();
  } finally { await batch.close(); }
  const { requests } = JSON.parse(readFileSync(report, "utf8")) as FakeHostReport;
  const opened = ["first", "second"].map(name => requests.find(r => r.op === "goto" && r.url === "https://gemini.google.com/app/" + name)?.block);
  expect(opened).not.toContain(undefined);
  expect(opened[0]).not.toBe(opened[1]);
  expect(requests.filter(r => r.op === "close").map(r => r.block)).toEqual(opened);
}, 30_000);

test("an ABKit navigation reports the address its document committed, not the one requested", async () => {
  await withTab({ commit: "https://gemini.google.com/u/0/app" }, async tab => {
    await tab.navigate("https://gemini.google.com/app");
    expect(tab.url()).toBe("https://gemini.google.com/u/0/app");
  });
});

// Chromium latches a refusal only from a document it commits; a redirect
// through the sign-in host that lands back at Gemini is no refusal.
test("an ABKit navigation that only passes through Google's sign-in host is not refused", async () => {
  await withTab({ hops: ["https://accounts.google.com/ServiceLogin", "https://gemini.google.com/app"] }, async (tab, refusal) => {
    await tab.navigate("https://gemini.google.com/app");
    expect(tab.url()).toBe("https://gemini.google.com/app");
    expect(refusal).toEqual({});
  });
});

// As a Chromium tab's address, the address follows the committed document and
// its own same-document changes, not a navigation to another origin that has
// yet to commit.
test("an ABKit tab's address follows same-document changes but not a pending navigation elsewhere", async () => {
  await withTab({ after: ["https://gemini.google.com/app/0123abcd", "https://accounts.google.com/ServiceLogin"] }, async (tab, refusal) => {
    await tab.navigate("https://gemini.google.com/app");
    expect(tab.url()).toBe("https://gemini.google.com/app/0123abcd");
    expect(refusal).toEqual({});
  });
});

// A navigation settles only on the host's answers, and on Windows CI
// expect(...).rejects never saw such a wait settle (as in the Chromium
// driver tests). Each outcome is awaited, then compared.
const failure = (navigation: Promise<void>) => navigation.then(() => undefined, (error: Error) => error);

test.each([
  ["https://www.google.com/sorry/index?continue=x", "google_sorry", 75],
  ["https://accounts.google.com/v3/signin/identifier", "browser_login_required", 77],
] as const)("an ABKit navigation that commits %s stops the request", async (commit, reason, exitCode) => {
  await withTab({ commit }, async (tab, refusal) => {
    expect(await failure(tab.navigate("https://gemini.google.com/app"))).toMatchObject({ message: reason, exitCode });
    expect(refusal).toEqual({ reason });
  });
});

test("closing a tab during navigation ends its wait even if a final progress batch arrives", async () => {
  await withTab({ holdCommit: true }, async tab => {
    const pending = failure(tab.navigate("https://gemini.google.com/app"));
    // The host holds this state read until goto has started, so close races
    // only the pending commit. It answers the long poll before replying to close.
    await tab.snapshot();
    await tab.close();
    expect(await pending).toMatchObject({ message: "browser_session_failed" });
  });
});

test("a committed ABKit page only accepts a locator once its new document has loaded", async () => {
  await withTab({ finishAfterCommit: "loaded", eval: { ok: { value: { value: { count: 1 } } } } }, async tab => {
    await tab.navigate("https://gemini.google.com/app");
    expect(await tab.getByRole("textbox", { name: /Gemini/i }).count()).toBe(1);
  });
});

test("a failed load after commit cannot reuse the previous document's loaded event", async () => {
  await withTab({ finishAfterCommit: "failed" }, async tab => {
    expect(await failure(tab.navigate("https://gemini.google.com/app"))).toMatchObject({ message: "browser_session_failed" });
  });
});

test("a gap in the ABKit event stream cannot authorize a navigation", async () => {
  await withTab({ dropped: true }, async tab => {
    expect(await failure(tab.navigate("https://gemini.google.com/app"))).toMatchObject({ message: "browser_session_failed" });
  });
});

// A commit always names its document; one that does not cannot show whether
// Google refused, so the tab ends instead of keeping the old address.
test("an ABKit commit that names no document ends the tab", async () => {
  await withTab({ commit: "https://www.google.com/sorry/index", bareCommit: true }, async (tab, refusal) => {
    expect(await failure(tab.navigate("https://gemini.google.com/app"))).toMatchObject({ message: "browser_session_failed" });
    expect(await failure(tab.navigate("https://gemini.google.com/app"))).toMatchObject({ message: "browser_session_failed" });
    expect(tab.url()).toBe("about:blank");
    expect(refusal).toEqual({});
  });
});

test("an event the tab does not read cannot hide Google's refusal in the same batch", async () => {
  await withTab({ commit: "https://www.google.com/sorry/index", noise: true }, async (tab, refusal) => {
    expect(await failure(tab.navigate("https://gemini.google.com/app"))).toMatchObject({ message: "google_sorry", exitCode: 75 });
    expect(refusal).toEqual({ reason: "google_sorry" });
  });
});

test.each([
  [{ ok: { value: { loginRequired: true } } }, "browser_login_required", 77],
  [{ ok: { value: { mismatch: true } } }, "account_mismatch", 1],
  [{ ok: { value: { ambiguous: true } } }, "ambiguous_browser_control", 1],
  [{ error: { kind: "js", message: "private page text" } }, "browser_session_failed", 1],
  [{ error: { kind: "unresponsive", message: "private page text" } }, "browser_session_failed", 1],
] as const)("an ABKit evaluation answer %# stops with %s and no page text", async (answer, reason, exitCode) => {
  await withTab({ eval: answer }, async tab => {
    await tab.navigate("https://gemini.google.com/app");
    const error = await tab.evaluate(() => 1, undefined).then(() => undefined, (failure: Error) => failure);
    expect(error).toMatchObject({ message: reason, exitCode });
    expect(String(error)).not.toContain("private");
  });
});

test("an ABKit role lookup sends its role and name pattern as data, never as code", async () => {
  const report = await withTab({ eval: { ok: { value: { value: { count: 1, value: true } } } } }, async tab => {
    await tab.navigate("https://gemini.google.com/app");
    expect(await tab.getByRole("textbox", { name: /Gemini/i }).count()).toBe(1);
  });
  const evaluation = report.requests.find(request => request.op === "eval")!;
  expect((evaluation.args as unknown[])[1]).toEqual({ role: "textbox", source: "Gemini", flags: "i" });
  expect(String(evaluation.function)).not.toContain("Gemini");
});

test("an ABKit host older than protocol revision 2 is refused", async () => {
  const { executable } = makeFakeAbHost(root, { revision: 1 });
  await expect(AbkitHost.launch({ executable, dataDir: join(root, "data") }, AbortSignal.timeout(20_000)))
    .rejects.toMatchObject({ message: "browser_launch_failed", exitCode: 69 });
});

// Opt-in: the installed engine against the live, signed-out Gemini page. A
// fresh profile has no account, so nothing can be sent.
const live = process.env.GEMINATION_TEST_ABKIT === "1";
const liveHost = () => {
  const executable = findAbkitHost(process.env.GEMINATION_ABKIT_BIN);
  if (!executable) throw new Error("GEMINATION_TEST_ABKIT=1 requires ABKit at ~/.o2/lib/abkit or GEMINATION_ABKIT_BIN.");
  return executable;
};

test.skipIf(!live)("live ABKit: the composer resolves by role and name on Gemini's signed-out page", async () => {
  const session = new AbkitSession({ executable: liveHost(), dataDir: abkitDataDirectory(join(root, "data")), profile: "live" }, email);
  const options = { signal: AbortSignal.timeout(90_000), timeout: 90_000 };
  await session.connect(options);
  try {
    const lines = await session.repl([
      'const tab = await openTab("https://gemini.google.com/app");',
      'const editor = tab.getByRole("textbox", { name: /Gemini/i });',
      'await editor.waitFor({ state: "visible", timeout: 45000 });',
      "console.log(String(await editor.count()));",
      'console.log(String(await tab.getByRole("textbox", { name: /no such control/ }).count()));',
      "await closeTab(tab);",
    ].join("\n"), options);
    expect(lines).toEqual(["1", "0"]);
  } finally { await session.close(); }
}, 120_000);

// Gemini's signed-out page shows its sign-in as buttons, which the shared
// login check does not read, so the wait for the account link runs out
// instead: the same browser_timeout a fresh Chromium profile reports.
test.skipIf(!live)("live ABKit: a profile without a Google account stops before sending", async () => {
  const session = new AbkitSession({ executable: liveHost(), dataDir: abkitDataDirectory(join(root, "data")), profile: "live" }, email);
  await expect(runDriver(unsent(), AbortSignal.timeout(110_000), session)).rejects.toThrow(/^(browser_login_required|account_mismatch|browser_timeout)$/);
}, 120_000);
