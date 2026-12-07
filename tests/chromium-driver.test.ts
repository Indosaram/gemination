import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CdpPipe } from "../src/cdp-pipe.ts";
import { ChromiumSession } from "../src/chromium-driver.ts";
import { ChromiumTab } from "../src/cdp-tab.ts";
import { family, findChromium } from "../src/chromium-settings.ts";
import { runDriver } from "../src/page-driver.ts";
import { removeMockCliDir } from "./helpers/mock-cli.ts";

const html = await Bun.file(join(import.meta.dir, "fixtures/chromium-chat.html")).text();
const second = { id: "2222222222222222", label: "Second" };
const first = { id: "1111111111111111", label: "First" };
const email = "fixture@example.test";
type Screen = "chat" | "other account" | "sorry" | "captcha" | "verification" | "signed out";

function fixtureLaunch(binary: string, dir: string, headless: boolean) {
  let executable = binary;
  if (process.platform === "darwin") {
    // A disposable offline profile must not prompt for the user's macOS
    // keychain. This flag is never used by the real login or gateway process.
    executable = join(dir, "fixture-browser");
    writeFileSync(executable, `#!/bin/sh\nexec '${binary.replaceAll("'", "'\\''")}' --use-mock-keychain '--host-resolver-rules=MAP * ~NOTFOUND' "$@"\n`, { mode: 0o700 });
  }
  return { executable, profileDir: join(dir, "profile"), headless };
}

// Fulfill *every* page request locally before DNS/TLS, including redirects
// and subresources. No test origin/extra flags can be selected by a gateway.
function interceptLocalPages(screen: Screen = "chat") {
  const events: string[] = [];
  const navigate = ChromiumTab.prototype.navigate;
  const intercept = spyOn(ChromiumTab.prototype, "navigate").mockImplementation(async function(this: ChromiumTab, url) {
    const tab = this;
    const body = screen === "other account" ? html.replace(email, "wrong@example.test")
      : screen === "captcha" ? html.replace('<div id="turns">', '<form id="captcha-form">Verify</form><div id="turns">')
      : screen === "signed out" ? '<a href="https://accounts.google.com/ServiceLogin">Sign in</a>' : html;
    tab.on("Fetch.requestPaused", raw => {
      const { requestId, resourceType } = z.object({ requestId: z.string(), resourceType: z.string() }).parse(raw);
      void tab.send("Fetch.fulfillRequest", { requestId, responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
        body: Buffer.from(resourceType === "Document" ? body : "").toString("base64"),
      }).catch(() => {}); // a closed target may cancel the fixture favicon
    });
    tab.on("Runtime.consoleAPICalled", raw => {
      const event = z.object({ args: z.array(z.object({ value: z.unknown().optional() })) }).parse(raw);
      const line = event.args[0]?.value;
      if (typeof line === "string" && line.startsWith("fixture ")) events.push(line);
    });
    await tab.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await tab.send("Runtime.enable");
    await navigate.call(tab, screen === "sorry" ? "https://www.google.com/sorry/index" : screen === "verification" ? "https://accounts.google.com/signin/challenge" : url);
  });
  return { events, [Symbol.dispose]: () => intercept.mockRestore() };
}

const required = process.env.GEMINATION_TEST_BROWSERS;
const kinds = required ? required.split(",").map(value => family.parse(value)) : family.options.filter(kind => kind !== "ego-lite" && findChromium({ kind }));
const override = process.env.GEMINATION_TEST_BROWSER_BIN;
if (override && (!required || kinds.length !== 1)) throw new Error("Select exactly one GEMINATION_TEST_BROWSERS product for GEMINATION_TEST_BROWSER_BIN.");
for (const kind of kinds) {
  const executable = findChromium({ kind, override });
  if (!executable) throw new Error(`CI requires an installed ${kind}; not downloading a browser.`);
  const headless = process.env.GEMINATION_TEST_HEADED !== "1";
  test(`${kind}: a dedicated profile sends one multiline turn, restores the mode and resumes the verified chat`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-turn-"));
    const launch = fixtureLaunch(executable, dir, headless);
    const request = { prompt: "first line\nnext line", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown"), includeConversation: true, webModel: second };
    using fixture = interceptLocalPages();
    const session = new ChromiumSession(launch, email);
    try {
      const reply = await runDriver(request, AbortSignal.timeout(20_000), session);
      expect(reply).toMatchObject({ text: "Read: first line next line", sends: 1, models: [first, { ...second, thinking: [] }], conversation: { id: "fixture-chat", turns: 1 } });
      expect(fixture.events.splice(0)).toEqual(["fixture mode " + second.id, "fixture send " + second.id, "fixture mode " + first.id]);
      const followup = new ChromiumSession(launch, email);
      const continuation = { id: "fixture-chat", turns: 1, replyHash: createHash("sha256").update(reply.text).digest("hex") };
      const final = await runDriver({ ...request, prompt: "tool result", continuation }, AbortSignal.timeout(20_000), followup);
      expect(final).toMatchObject({ text: "Read: tool result", sends: 1, conversation: { id: "fixture-chat", turns: 2 } });
      expect(fixture.events).toEqual(["fixture mode " + second.id, "fixture send " + second.id, "fixture mode " + first.id]);
    } finally { await removeMockCliDir(dir); }
  }, 45_000);
  test.each([
    ["other account", "account_mismatch"], ["sorry", "google_sorry"], ["captcha", "google_sorry"],
    ["verification", "browser_login_required"], ["signed out", "browser_login_required"],
  ] as const)(`${kind}: %s stops the local page without sending or changing its picker`, async (screen, reason) => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-refusal-"));
    using fixture = interceptLocalPages(screen);
    const session = new ChromiumSession(fixtureLaunch(executable, dir, headless), email);
    try {
      await expect(runDriver({ prompt: "must not send", allowResend: true, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown") }, AbortSignal.timeout(16_000), session)).rejects.toThrow(reason);
      expect(fixture.events).toEqual([]);
    } finally { await removeMockCliDir(dir); }
  }, 20_000);
  test(`${kind}: a locator waits for one attached element even when it is not displayed`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-locator-"));
    using fixture = interceptLocalPages();
    // TEMPORARY diagnosis of a Windows-only stall: time each CDP reply and name the unanswered calls.
    const started = performance.now(), pending = new Map<number, string>(), answered: string[] = [];
    const at = () => Math.round(performance.now() - started);
    const send = CdpPipe.prototype.send;
    let next = 0;
    const traced = spyOn(CdpPipe.prototype, "send").mockImplementation(function (this: CdpPipe, method: string, params: object = {}, sessionId?: string) {
      const id = ++next;
      pending.set(id, `${at()} ${method}`);
      return send.call(this, method, params, sessionId).then(result => {
        pending.delete(id);
        const thrown = (result as { exceptionDetails?: unknown } | undefined)?.exceptionDetails;
        answered.push(`${at()} ${method}${thrown === undefined ? "" : ` threw ${JSON.stringify(thrown).slice(0, 400)}`}`);
        return result;
      }, error => {
        pending.delete(id);
        answered.push(`${at()} ${method} failed`);
        throw error;
      });
    });
    // A watchdog, not a wait: each step is awaited on its own promise, and the
    // timer fires only when a real browser never answers, to name the stalled call.
    const bounded = <T>(label: string, step: Promise<T>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([step, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} stalled at ${at()} ms; unanswered: ${[...pending.values()].join(", ") || "none"}; answered: ${answered.slice(-14).join(", ")}`)), 8_000);
      })]).finally(() => clearTimeout(timer));
    };
    const pipe = await bounded("launch", CdpPipe.launch(fixtureLaunch(executable, dir, headless), AbortSignal.timeout(15_000)));
    try {
      const tab = await bounded("create", ChromiumTab.create(pipe, { email, refusal: {} }));
      await bounded("navigate", tab.navigate("https://gemini.google.com/app"));
      const mark = tab.locator("model-response .response-footer.complete");
      const addReply = () => bounded("add reply", tab.evaluate(() => {
        document.body.insertAdjacentHTML("beforeend", '<model-response><div class="response-footer complete"></div></model-response>');
      }, undefined));
      const outcome = (step: Promise<void>) => step.then(() => "passed", (error: Error) => error.message);
      // Nothing matches yet, so the wait must run out rather than pass as hidden.
      const first = await bounded("first attached wait", outcome(mark.waitFor({ state: "attached", timeout: 300 })));
      expect({ first, trace: answered.slice(-14) }).toMatchObject({ first: "locator timed out" });
      await addReply();
      await bounded("attached wait", mark.waitFor({ state: "attached", timeout: 5_000 }));
      // The empty footer is in the document but has no size.
      expect(await bounded("visible wait", outcome(mark.waitFor({ state: "visible", timeout: 300 })))).toBe("locator timed out");
      await addReply();
      expect(await bounded("ambiguous wait", outcome(mark.waitFor({ state: "attached", timeout: 5_000 })))).toBe("ambiguous_browser_control");
      expect(fixture.events).toEqual([]);
    } finally {
      traced.mockRestore();
      await pipe.close();
      await removeMockCliDir(dir);
    }
  }, 45_000);
}
