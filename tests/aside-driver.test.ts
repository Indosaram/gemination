import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Script } from "node:vm";
import { makeMockCli } from "./helpers/mock-cli.ts";

const email = "owner@example.org";
const pagePath = join(import.meta.dir, "../src/aside-page.js");
const pageScript = new Script(`(async () => {
  request.driverDeadline ??= Date.now() + 115_000;
  ${readFileSync(pagePath, "utf8")}
})()`);

type PageState = Record<string, unknown> & {
  gemination?: { readonly navigations: number; prepare(): Promise<boolean>; submit(cooldown: boolean): Promise<boolean>; finish(cooldown?: boolean): Promise<void> };
};

function evaluateInPage<T>(read: () => T, href: string, label: string | null = "Google Account: Example (" + email + ")"): T {
  const selector = 'a.mavatar-footer-left[aria-label][href^="https://accounts.google.com/"]';
  const account = label === null ? null : { getAttribute: (name: string) => name === "aria-label" ? label : null };
  return new Script(`(${read.toString()})()`).runInNewContext({
    location: { href },
    document: { querySelector: (candidate: string) => candidate === selector ? account : null },
  });
}

async function submitPage(state: PageState): Promise<void> {
  const page = state.gemination;
  if (!page) throw new Error("page program did not load");
  if (await page.prepare()) await page.submit(false);
}

// Runs the page program and its phases as the driver's REPL calls do.
async function runPage(state: PageState): Promise<void> {
  await pageScript.runInNewContext(state);
  await submitPage(state);
  await state.gemination!.finish();
}

const cases = [
  { scenario: "account absent", accounts: [], visible: [], fills: 0, tabs: 0, error: "account_unavailable" },
  { scenario: "ambiguous signed-in account", accounts: [email, email], visible: [], fills: 0, tabs: 0, error: "account_unavailable" },
  { scenario: "another account on first paint", accounts: [email], visible: ["other@example.org"], fills: 0, tabs: 1, error: "account_mismatch" },
  { scenario: "account switches after filling", accounts: [email], visible: [email, "other@example.org"], fills: 1, tabs: 1, error: "account_mismatch" },
  { scenario: "account switches while generating", accounts: [email], visible: [email], afterSend: "other@example.org", fills: 1, submissions: 1, tabs: 1, error: "account_mismatch" },
];

test.each(cases)("fails closed when $scenario", async ({ accounts, visible, afterSend, fills, submissions = 0, tabs, error }) => {
  let opened = 0;
  let closed = 0;
  let checks = 0;
  let fillsObserved = 0;
  let sends = 0;
  const browserState: PageState = {
    URL,
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => accounts.map((addr, i) => ({ email: addr, accountId: i + 1 })) },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      opened++;
      return {
        url: () => url,
        evaluate: <T>(read: () => T) => evaluateInPage(read, url),
        locator: () => ({
          waitFor: () => {}, count: () => 0,
          getAttribute: () => "Google Account: Example (" + ((sends ? afterSend : visible[checks++]) ?? email) + ")",
        }),
        getByRole: () => ({ waitFor: () => {}, fill: () => { fillsObserved++; }, press: () => { sends++; } }),
      };
    },
    closeTab: () => { closed++; },
  };

  await expect(runPage(browserState)).rejects.toThrow(error);
  expect({ opened, closed, fillsObserved, sends }).toEqual({ opened: tabs, closed: tabs, fillsObserved: fills, sends: submissions });
});

const sorryPage = "https://www.google.com/sorry/index?continue=https://gemini.google.com/u/1/app&q=fixture";

test("stops without sending when Google shows its unusual-traffic page instead of Gemini", async () => {
  let opened = 0;
  let closed = 0;
  let touched = 0;
  const browserState: PageState = {
    URL,
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: () => {
      opened++;
      return {
        url: () => sorryPage,
        locator: () => ({ waitFor: () => { touched++; }, count: () => 0, getAttribute: () => { touched++; return null; } }),
        getByRole: () => ({ waitFor: () => { touched++; }, fill: () => { touched++; }, press: () => { touched++; } }),
      };
    },
    closeTab: () => { closed++; },
  };

  await expect(runPage(browserState)).rejects.toThrow("google_sorry");
  expect({ opened, closed, touched }).toEqual({ opened: 1, closed: 1, touched: 0 });
});

test.each([
  { scenario: "the account is still ready", delayedLocator: true },
  { scenario: "the document shows another account", label: "Google Account: Example (other@example.org)", error: "account_mismatch" },
  { scenario: "the account link disappears", label: null, error: "account_mismatch" },
  { scenario: "the document switches account paths", href: "https://gemini.google.com/u/2/app", error: "account_mismatch" },
  { scenario: "the document redirects to Google unusual traffic", href: sorryPage, error: "google_sorry" },
  { scenario: "the snapshot completes at the page deadline", snapshotTime: 110_000, error: "browser_timeout" },
])("checks the current account without a locator wait after preparation when $scenario", async ({ delayedLocator, label, href, snapshotTime, error }) => {
  let now = 0;
  let prepared = false;
  let sends = 0;
  let closed = 0;
  const state: PageState = {
    URL,
    Date: { now: () => now },
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => ({
      // The tab's last reported URL can lag behind the current document.
      url: () => url,
      evaluate: <T>(read: () => T) => {
        const result = evaluateInPage(read, href ?? url, label);
        if (snapshotTime !== undefined) now = snapshotTime;
        return result;
      },
      locator: () => ({
        waitFor: ({ timeout }: { timeout: number }) => {
          if (prepared && delayedLocator) {
            now += timeout;
            throw new Error("locator.waitFor: timed out");
          }
        },
        count: () => 0,
        getAttribute: () => "Google Account: Example (" + email + ")",
      }),
      getByRole: () => ({ waitFor: () => {}, fill: () => {}, press: () => { sends++; } }),
    }),
    closeTab: () => { closed++; },
  };
  await pageScript.runInNewContext(state);
  const page = state.gemination!;
  expect(await page.prepare()).toBe(true);
  prepared = true;

  if (error) await expect(page.submit(false)).rejects.toThrow(error);
  else await expect(page.submit(false)).resolves.toBe(true);
  expect({ navigations: page.navigations, sends, closed }).toEqual({ navigations: 1, sends: error ? 0 : 1, closed: error ? 1 : 0 });
});

test.each(["account", "editor"])("preserves google_sorry when the $scenario wait redirects before send", async stage => {
  let address = "https://gemini.google.com/u/1/app";
  let sends = 0;
  const closed: string[] = [];
  const redirect = (waitingFor: string) => {
    if (stage !== waitingFor) return;
    address = sorryPage;
    throw new Error("locator.waitFor: timed out");
  };
  await expect(runPage({
    URL,
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: () => ({
      url: () => address,
      locator: () => ({ waitFor: () => redirect("account"), getAttribute: () => "Google Account (" + email + ")" }),
      getByRole: () => ({ waitFor: () => redirect("editor"), press: () => { sends++; } }),
    }),
    closeTab: () => {
      closed.push(address);
      if (stage === "editor") throw new Error("the session already closed the tab");
    },
  })).rejects.toThrow("google_sorry");
  expect({ sends, closed }).toEqual({ sends: 0, closed: [sorryPage] });
});

test.each([
  { stage: "at the resend decision", sentAt: 0 },
  // Too little budget remains for a resend decision, so the page waits with beforeDeadline.
  { stage: "for the rest of the reply", sentAt: 50_000 },
  { stage: "when the reply tab cannot be closed", sentAt: 50_000, closeFails: true },
])("reports google_sorry when the chat turns into Google's unusual-traffic page while waiting $stage", async ({ sentAt, closeFails }) => {
  let now = 0;
  let closed = 0;
  let waits = 0;
  const browserState: PageState = {
    URL,
    Date: { now: () => now },
    request: { email, prompt: "fixture", allowResend: true },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      let sent = false;
      return {
        url: () => sent ? sorryPage : url,
        evaluate: <T>(read: () => T) => evaluateInPage(read, url),
        locator: (selector: string) => ({
          waitFor: ({ timeout }: { timeout: number }) => {
            if (sent && selector.includes("copy-button")) {
              waits++;
              throw new Error(`locator.waitFor: timed out after ${timeout}ms waiting for Locator@${selector} to be visible`);
            }
          },
          count: () => 0,
          getAttribute: () => "Google Account: Example (" + email + ")",
        }),
        getByRole: () => ({ waitFor: () => {}, fill: () => {}, press: () => { sent = true; now = sentAt; } }),
      };
    },
    closeTab: () => {
      closed++;
      if (closeFails) throw new Error("the session already closed the tab");
    },
  };

  await expect(runPage(browserState)).rejects.toThrow("google_sorry");
  // The page stops at the first wait that ends on Google's page.
  expect({ closed, waits }).toEqual({ closed: 1, waits: 1 });
});

test.each([
  { step: "waitFor", closeFails: false },
  { step: "getAttribute", closeFails: false },
  { step: "getAttribute", closeFails: true },
])("reports final account $step past the reply deadline as browser_timeout (close fails: $closeFails)", async ({ step, closeFails }) => {
  let now = 0;
  let closed = 0;
  const timeouts: (number | undefined)[] = [];
  const timedOut = (method: string, timeout?: number) => {
    timeouts.push(timeout);
    throw new Error(`locator.${method}: timed out after ${timeout}ms`);
  };
  const browserState: PageState = {
    URL,
    Date: { now: () => now },
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      let sent = false;
      return {
        url: () => url,
        evaluate: <T>(read: () => T) => evaluateInPage(read, url),
        locator: (selector: string) => ({
          waitFor: ({ timeout }: { timeout: number }) => {
            // The reply completes 500 ms before the deadline.
            if (sent && selector.includes("copy-button")) now = 109_500;
            if (sent && step === "waitFor" && selector.includes("mavatar")) timedOut(step, timeout);
          },
          count: () => Number(sent && selector === "model-response"),
          getAttribute: (_name: string, options?: { timeout?: number }) => {
            if (sent && step === "getAttribute") timedOut(step, options?.timeout);
            return "Google Account: Example (" + email + ")";
          },
        }),
        getByRole: () => ({ waitFor: () => {}, fill: () => {}, press: () => { sent = true; } }),
      };
    },
    closeTab: () => {
      closed++;
      if (closeFails) throw new Error("the session already closed the tab");
    },
  };

  await expect(runPage(browserState)).rejects.toThrow("browser_timeout");
  expect({ closed, timeouts }).toEqual({ closed: 1, timeouts: [500] });
});

test("opens one chat tab at the account's chat root per request and moves no tab while reading the reply", async () => {
  const opened: string[] = [];
  const output: string[] = [];
  const navigate = () => { throw new Error("unexpected_navigation"); };
  const browserState: PageState = {
    URL,
    request: { email, prompt: "fixture" },
    console: { log: (line: string) => output.push(line) },
    googleAccounts: { list: () => [{ email, accountId: 2 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      opened.push(url);
      let sent = false;
      return {
        url: () => url,
        evaluate: <T>(read: () => T) => evaluateInPage(read, url),
        goto: navigate, reload: navigate, goBack: navigate, goForward: navigate,
        locator: (selector: string) => ({
          waitFor: () => {},
          count: () => Number(sent && (selector === "model-response" || selector.endsWith(".markdown"))),
          nth: () => ({ evaluate: () => ({ href: url + "/c1", label: "Google Account: Example (" + email + ")", text: "answer" }) }),
          getAttribute: () => "Google Account: Example (" + email + ")",
        }),
        getByRole: () => ({ waitFor: () => {}, fill: () => {}, press: () => { sent = true; } }),
      };
    },
    closeTab: () => {},
  };

  await pageScript.runInNewContext(browserState);
  await submitPage(browserState);
  expect(opened).toEqual(["https://gemini.google.com/u/2/app"]);
  await browserState.gemination!.finish();
  expect({ opened, output }).toEqual({ opened: ["https://gemini.google.com/u/2/app"], output: ['GEMINATION_REPLY/1 {"text":"answer"}'] });
});

// A minimal element tree for the page's reply renderer, which runs in the tab.
type FakeNode = FakeElement | { nodeType: 3; textContent: string };

class FakeElement {
  readonly nodeType = 1;
  readonly childNodes: FakeNode[];
  constructor(readonly tag: string, readonly attributes: Record<string, string>, children: (FakeNode | string)[]) {
    this.childNodes = children.map(child => typeof child === "string" ? { nodeType: 3, textContent: child } : child);
  }
  get classList(): string[] {
    return (this.attributes.class ?? "").split(" ").filter(Boolean);
  }
  get textContent(): string {
    return this.childNodes.map(child => child.textContent).join("");
  }
  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }
  // Supports the selector lists the renderer uses: tag, [attr] and [attr="value"].
  matches(selectors: string): boolean {
    return selectors.split(",").some(selector => {
      const [, tag, attribute, value] = selector.match(/^([\w-]*)(?:\[([\w-]+)(?:="([^"]*)")?\])?$/)!;
      return (!tag || tag === this.tag) &&
        (!attribute || (value === undefined ? attribute in this.attributes : this.attributes[attribute] === value));
    });
  }
  querySelector(selector: string): FakeElement | null {
    for (const child of this.childNodes) {
      if (!(child instanceof FakeElement)) continue;
      const found = child.matches(selector) ? child : child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
}

const element = (tag: string, ...children: (FakeNode | string)[]) => new FakeElement(tag, {}, children);
const codeBlock = (text: string) => element("code-block", element("pre", element("code", text)));
// The page document as the reply renderer sees it: only the account link.
function fakeDocument(label: string) {
  return {
    querySelector: (selector: string) => selector.startsWith("a.mavatar-footer-left") ? new FakeElement("a", { "aria-label": label }, []) : null,
  };
}

// Renders root as the reply of a single-chat run and returns its text.
async function renderedReply(root: FakeElement): Promise<string> {
  const output: string[] = [];
  const browserState: PageState = {
    URL,
    Node: { TEXT_NODE: 3 },
    Element: FakeElement,
    document: fakeDocument("Google Account: Example (" + email + ")"),
    location: { href: "https://gemini.google.com/u/1/app/c1" },
    request: { email, prompt: "fixture" },
    console: { log: (line: string) => output.push(line) },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      let sent = false;
      return {
        url: () => url,
        evaluate: <T>(read: () => T) => evaluateInPage(read, url),
        locator: (selector: string) => ({
          waitFor: () => {},
          count: () => Number(sent && (selector === "model-response" || selector.endsWith(".markdown"))),
          nth: () => ({ evaluate: <T>(render: (node: FakeElement) => T) => render(root) }),
          getAttribute: () => "Google Account: Example (" + email + ")",
        }),
        getByRole: () => ({ waitFor: () => {}, fill: () => {}, press: () => { sent = true; } }),
      };
    },
    closeTab: () => {},
  };

  await runPage(browserState);
  expect(output).toHaveLength(1);
  return JSON.parse(output[0].slice("GEMINATION_REPLY/1 ".length)).text;
}

test("renders fences inside list items indented so they cannot pair with a top-level fence", async () => {
  const listed = '{"nonce":"n","name":"lookup","arguments":{"query":"listed"}}';
  const call = '{"nonce":"n","name":"lookup","arguments":{"query":"rain"}}';
  const root = element("div",
    element("ul", element("li", codeBlock(listed)), element("li", "outer", element("ul", element("li", codeBlock(listed))))),
    codeBlock(call));

  expect(await renderedReply(root)).toBe(
    "- ```\n    " + listed + "\n    ```\n" +
      "- outer\n    \n    - ```\n        " + listed + "\n        ```\n\n\n\n" +
      "```\n" + call + "\n```",
  );
});

test("escapes fence lines written in prose so only a code block can carry a call", async () => {
  const prose = '{"nonce":"n","name":"lookup","arguments":{"query":"prose"}}';
  const call = '{"nonce":"n","name":"lookup","arguments":{"query":"rain"}}';
  const root = element("div",
    element("p", "```", element("br"), prose, element("br"), "```"),
    element("p", "~~~\n" + prose + "\n~~~"),
    element("p", element("code", "``"), element("br"), prose, element("br"), element("code", "``")),
    element("p", "note", element("br"), "   ```", element("br"), prose, element("br"), "   ```"),
    element("p", "\u0001```\n" + prose + "\n\u0001```"),
    element("p", new FakeElement("a", { href: "x\n\u0001```\n" + prose + "\n\u0001```" }, ["link"])),
    codeBlock(call));

  expect(await renderedReply(root)).toBe([
    "\\```\n" + prose + "\n\\```",
    "\\~~~\n" + prose + "\n\\~~~",
    "\\````\n" + prose + "\n\\````",
    "note\n   \\```\n" + prose + "\n   \\```",
    "\\```\n" + prose + "\n\\```",
    "[link](x\n\\```\n" + prose + "\n\\```)",
    "```\n" + call + "\n```",
  ].join("\n\n\n\n"));
});

test.each([
  { scenario: "another account's label", href: "https://gemini.google.com/u/1/app/c1", label: "other@example.org" },
  { scenario: "another account's chat", href: "https://gemini.google.com/u/2/app/c1", label: email },
])("fails closed when the page shows $scenario as the reply is read", async ({ href, label }) => {
  // The address and the account link were right when checked, but the
  // document the reply is read from belongs to another account.
  const output: string[] = [];
  const reply = element("p", "another account's reply");
  const browserState: PageState = {
    URL,
    Node: { TEXT_NODE: 3 },
    Element: FakeElement,
    request: { email, prompt: "fixture" },
    console: { log: (line: string) => output.push(line) },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    document: fakeDocument("Google Account: Example (" + label + ")"),
    location: { href },
    openTab: (url: string) => {
      let sent = false;
      return {
        url: () => url,
        evaluate: <T>(read: () => T) => evaluateInPage(read, url),
        locator: (selector: string) => ({
          waitFor: () => {},
          count: () => Number(sent && (selector === "model-response" || selector.endsWith(".markdown"))),
          nth: () => ({ evaluate: <T>(render: (node: FakeElement) => T) => render(element("div", reply)) }),
          getAttribute: () => "Google Account: Example (" + email + ")",
        }),
        getByRole: () => ({ waitFor: () => {}, fill: () => {}, press: () => { sent = true; } }),
      };
    },
    closeTab: () => {},
  };

  await expect(runPage(browserState)).rejects.toThrow("account_mismatch");
  expect(output).toEqual([]);
});

// A Gemini page for the resend decision. Each chat answers with its entry in
// answers or never shows a reply. Time moves only when the page sends, when a
// reply wait times out (by its timeout plus overrun) and when resendOpenAt
// sets it as the second chat opens.
type LateProgress = "chat ID" | "response element";

function resendPage({ allowResend = true, minSendIntervalMs = 0, sendAt = 0, overrun = 0, chatId = false, response = false, answers = [], resendOpenAt, progressOnOpen, progressOnDispatch, accountChangesDuringProgressCheck = false, firstFillAt = 0, pressDelay = 0 }: {
  allowResend?: boolean; minSendIntervalMs?: number; sendAt?: number; overrun?: number; chatId?: boolean; response?: boolean;
  answers?: (string | undefined)[]; resendOpenAt?: number;
  progressOnOpen?: LateProgress; progressOnDispatch?: LateProgress;
  accountChangesDuringProgressCheck?: boolean;
  firstFillAt?: number; pressDelay?: number;
}) {
  let now = 0;
  let lateProgress: LateProgress | undefined;
  let replacementInspected = false;
  let replacementAccountChanged = false;
  const opened: string[] = [];
  const closed: string[] = [];
  const frames: string[] = [];
  const presses: string[] = [];
  const pressTimes: number[] = [];
  const timeouts: number[] = [];
  const state: PageState = {
    URL,
    Date: { now: () => now },
    request: { email, prompt: "fixture", allowResend, minSendIntervalMs },
    console: { log: (line: string) => { if (line.startsWith("GEMINATION_")) frames.push(line); } },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      const id = "tab-" + (opened.length + 1);
      let answer = answers[opened.length];
      opened.push(id);
      if (id === "tab-2") {
        if (resendOpenAt !== undefined) now = resendOpenAt;
        if (progressOnOpen) lateProgress = progressOnOpen;
      }
      const firstProgress = () => id === "tab-1" ? lateProgress : undefined;
      let sent = false;
      return {
        id,
        url: () => sent && (chatId || firstProgress() === "chat ID") ? url + "/c" + id : url,
        evaluate: <T>(read: () => T) => {
          if (id === "tab-1") return evaluateInPage(read, url);
          replacementInspected = true;
          if (progressOnDispatch) lateProgress = progressOnDispatch;
          const label = replacementAccountChanged ? "Google Account: Example (other@example.org)" : undefined;
          return evaluateInPage(read, url, label);
        },
        locator: (selector: string) => ({
          waitFor: ({ timeout }: { timeout: number }) => {
            if (!selector.includes("copy-button")) return;
            if (firstProgress()) answer = "answer from tab-1";
            if (answer !== undefined) return;
            timeouts.push(timeout);
            now += timeout + overrun;
            throw new Error(`locator.waitFor: timed out after ${timeout}ms waiting for Locator@${selector} to be visible`);
          },
          count: () => {
            if (id === "tab-1" && selector === "model-response" && replacementInspected && accountChangesDuringProgressCheck) {
              replacementAccountChanged = true;
            }
            return Number(sent && (answer !== undefined
              ? selector === "model-response" || selector.endsWith(".markdown")
              : (response || firstProgress() === "response element") && selector === "model-response"));
          },
          nth: () => ({ evaluate: () => ({ href: url, label: "Google Account: Example (" + email + ")", text: answer }) }),
          getAttribute: () => "Google Account: Example (" + email + ")",
        }),
        getByRole: () => ({
          waitFor: () => {},
          fill: () => { if (id === "tab-1") now = firstFillAt; },
          press: (_key: string, options?: { timeout: number }) => {
            if (options && pressDelay > options.timeout) {
              now += options.timeout;
              throw new Error(`locator.press: timed out after ${options.timeout}ms`);
            }
            sent = true;
            presses.push(id);
            now = Math.max(now + pressDelay, sendAt);
            pressTimes.push(now);
          },
        }),
      };
    },
    closeTab: (tab: { id: string }) => { closed.push(tab.id); },
  };
  return { state, opened, closed, frames, presses, pressTimes, timeouts, startFirst: (progress: LateProgress) => { lateProgress = progress; } };
}

test.each([
  { scenario: "prompt fill reaches the deadline", firstFillAt: 110_000, pressDelay: 0 },
  { scenario: "prompt fill passes the deadline", firstFillAt: 110_001, pressDelay: 0 },
  { scenario: "the editor still needs more time to press Enter", firstFillAt: 109_500, pressDelay: 501 },
])("reports browser_timeout without a first send when $scenario", async ({ firstFillAt, pressDelay }) => {
  const page = resendPage({ firstFillAt, pressDelay });
  await pageScript.runInNewContext(page.state);
  await expect(submitPage(page.state)).rejects.toThrow("browser_timeout");
  expect({ sends: page.presses, closed: page.closed }).toEqual({ sends: [], closed: ["tab-1"] });
});

test("resends once in a new chat when Gemini keeps no trace of the prompt 40 s after sending it", async () => {
  const page = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect({ frames: page.frames, opened: page.opened, closed: page.closed, timeouts: page.timeouts })
    .toEqual({ frames: ["GEMINATION_RESEND/1"], opened: ["tab-1"], closed: [], timeouts: [40_000] });

  page.frames.length = 0;
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect(page.frames).toEqual(['GEMINATION_REPLY/1 {"text":"answer from tab-2"}']);
  expect({ opened: page.opened, closed: page.closed, presses: page.presses })
    .toEqual({ opened: ["tab-1", "tab-2"], closed: ["tab-1", "tab-2"], presses: ["tab-1", "tab-2"] });
});

test.each([
  { stage: "between calls", progress: "chat ID", extraTab: false },
  { stage: "between calls", progress: "response element", extraTab: false },
  { stage: "while opening the second tab", progress: "chat ID", extraTab: true },
  { stage: "while opening the second tab", progress: "response element", extraTab: true },
  { stage: "while checking the replacement document", progress: "response element", extraTab: true, duringDispatch: true },
  { stage: "as a network cooldown stops the resend", progress: "chat ID", extraTab: false, cooldown: true },
] as const)("reads the first reply when a $progress appears $stage", async scenario => {
  const { progress, extraTab } = scenario;
  const duringDispatch = "duringDispatch" in scenario;
  const page = resendPage({
    answers: [undefined, "answer from tab-2"],
    progressOnOpen: extraTab && !duringDispatch ? progress : undefined,
    progressOnDispatch: duringDispatch ? progress : undefined,
  });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect(page.frames).toEqual(["GEMINATION_RESEND/1"]);

  if (!extraTab) page.startFirst(progress);
  if (!("cooldown" in scenario)) await submitPage(page.state);
  await page.state.gemination!.finish("cooldown" in scenario);

  expect({ opened: page.opened, closed: page.closed, presses: page.presses, reply: page.frames.at(-1) }).toEqual({
    opened: extraTab ? ["tab-1", "tab-2"] : ["tab-1"], closed: extraTab ? ["tab-2", "tab-1"] : ["tab-1"],
    presses: ["tab-1"], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-1"}',
  });
});

test("rejects a same-address account switch during the final first-chat progress check", async () => {
  const fixture = resendPage({ accountChangesDuringProgressCheck: true });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  expect(await page.prepare()).toBe(true);

  await expect(page.submit(false)).rejects.toThrow("account_mismatch");
  expect({ sends: fixture.presses, closed: [...fixture.closed].sort() })
    .toEqual({ sends: ["tab-1"], closed: ["tab-1", "tab-2"] });
});

test.each([
  { scenario: "the chat has an ID", options: { chatId: true }, timeouts: [40_000, 70_000] },
  { scenario: "the chat shows a response", options: { response: true }, timeouts: [40_000, 70_000] },
  { scenario: "the request allows no resend", options: { allowResend: false }, timeouts: [110_000] },
  // The decision would come 40 s before the reply deadline, too late for a resend to answer.
  { scenario: "the prompt was sent too late for a resend", options: { sendAt: 30_000 }, timeouts: [80_000] },
  { scenario: "the decision comes too late for a resend", options: { overrun: 30_000 }, timeouts: [40_000, 40_000] },
  { scenario: "a 90 s minimum send interval cannot fit the original reply deadline", options: { minSendIntervalMs: 90_000 }, timeouts: [110_000] },
])("keeps waiting in the first chat when $scenario", async ({ options, timeouts }) => {
  const page = resendPage(options);
  await expect(runPage(page.state)).rejects.toThrow("browser_timeout");
  expect({ frames: page.frames, opened: page.opened, closed: page.closed, timeouts: page.timeouts })
    .toEqual({ frames: [], opened: ["tab-1"], closed: ["tab-1"], timeouts: [...timeouts] });
});

test("sends the prompt at most twice and reports browser_timeout when the second chat does not answer either", async () => {
  const page = resendPage({});
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  await submitPage(page.state);
  await expect(page.state.gemination!.finish()).rejects.toThrow("browser_timeout");
  expect({ frames: page.frames, closed: page.closed, presses: page.presses, timeouts: page.timeouts }).toEqual({
    frames: ["GEMINATION_RESEND/1"], closed: ["tab-1", "tab-2"], presses: ["tab-1", "tab-2"], timeouts: [40_000, 70_000],
  });
});

test("waits for a longer minimum send interval before pressing Enter on the resend", async () => {
  const page = resendPage({ minSendIntervalMs: 60_000, answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect({ sends: page.pressTimes, reply: page.frames.at(-1) }).toEqual({
    sends: [0, 60_000], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-2"}',
  });
});

test.each([
  { scenario: "the second tab opens too late", resendOpenAt: 85_000, pressDelay: 0 },
  { scenario: "the keypress would consume the reply margin", resendOpenAt: 79_000, pressDelay: 2_000 },
])("reports browser_timeout without a second send when $scenario", async ({ resendOpenAt, pressDelay }) => {
  const page = resendPage({ resendOpenAt, pressDelay });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  await expect(submitPage(page.state)).rejects.toThrow("browser_timeout");
  expect({ frames: page.frames, closed: page.closed.sort(), presses: page.presses })
    .toEqual({ frames: ["GEMINATION_RESEND/1"], closed: ["tab-1", "tab-2"], presses: ["tab-1"] });
});

test("can send again when the keypress leaves exactly 30 seconds for the reply", async () => {
  const page = resendPage({ resendOpenAt: 79_000, pressDelay: 1_000, answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();

  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect({ sends: page.pressTimes, reply: page.frames.at(-1) }).toEqual({
    sends: [1_000, 80_000], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-2"}',
  });
});

// A Gemini page with its model picker. The checked model is the account's
// choice, which all its tabs share. userChoice is a model the user checks in
// another tab while Gemini replies; a sticky picker keeps its checked model
// whatever is clicked; picker false shows no model picker at all. A mode in
// levels shows a thinking level row whose submenu opens on click unless
// submenu is false; each such mode starts at level, a sticky level keeps its
// selection, and userLevel is a level the user picks while Gemini replies.
const pickerModes = [
  { id: "1111111111111111", label: "Hydrogen" },
  { id: "2222222222222222", label: "Neon" },
  { id: "3333333333333333", label: "Carbon" },
];
const [hydrogen, neon, carbon] = pickerModes;
const neonLevels = ["Low", "Medium", "High"];
// The reply frame lists the thinking levels of the mode that was checked.
const listedReply = (text: string, checkedMode?: { id: string }, thinking?: string[]) => "GEMINATION_REPLY/1 " + JSON.stringify({
  text, models: pickerModes.map(mode => mode === checkedMode && thinking ? { ...mode, thinking } : mode),
});

type PickerChange = {
  readonly during: "mode read" | "mode reopen" | "reopened level read";
  readonly account?: string;
  readonly href?: string;
  readonly mode?: string;
  readonly level?: string;
};

type PickerSelectionChange = { readonly mode?: string; readonly label?: string; readonly thinking?: string };

function pickerPage({
  webModel, listModels, picker = true, sticky = false, userChoice, otherAccountAfterSend = false, fillError, afterFill, answers = ["answer"],
  checkedMode = hydrogen, levels = { [neon.id]: neonLevels }, level = "Low", submenu = true, stickyLevel = false, userLevel, afterLevelRestore,
  levelClickCloses = true, ariaLevels = false, menuId = "thinking-menu",
  replacementFails, closeFails = false, onFill, pickerChange, accountChangesBeforeChoice = false,
  onPickerOpen,
  onModeRead,
  onLevelRead,
  allowResend = true, elapsedBeforePage = 0,
  replacementHrefOnFill, replacementAccountOnFill, slowPreparation,
}: {
  webModel?: { id: string; label: string; thinking?: string }; listModels?: boolean; picker?: boolean; sticky?: boolean;
  userChoice?: string; otherAccountAfterSend?: boolean; fillError?: string; answers?: readonly (string | undefined)[];
  afterFill?: PickerSelectionChange & { readonly account?: string };
  checkedMode?: { id: string }; levels?: Record<string, readonly string[]>; level?: string; submenu?: boolean; stickyLevel?: boolean; userLevel?: string;
  afterLevelRestore?: { mode?: string; account?: string };
  levelClickCloses?: boolean; ariaLevels?: boolean; menuId?: string;
  replacementFails?: "first progress check" | "openTab" | "second progress check"; closeFails?: boolean;
  onFill?: (tab: string) => void;
  onPickerOpen?: (tab: string) => void;
  onModeRead?: () => void;
  onLevelRead?: () => void;
  pickerChange?: PickerChange;
  accountChangesBeforeChoice?: boolean;
  allowResend?: boolean;
  elapsedBeforePage?: number;
  replacementHrefOnFill?: string;
  replacementAccountOnFill?: string;
  slowPreparation?: "fill" | "account visibility" | "account label";
} = {}) {
  let now = elapsedBeforePage;
  let checked = checkedMode.id;
  let open = false;
  let submenuOpen = false;
  let labelAfterFill: string | undefined;
  let lateFirstReply: string | undefined;
  let preparationDelayed = false;
  const trace = {
    opened: [] as string[], closed: [] as string[], frames: [] as string[], fills: [] as string[],
    sends: [] as string[], choices: [] as string[], menuClicks: 0,
  };
  // The clicked levels, the level each prompt was sent with, each mode's
  // selected level and how often a level submenu was opened.
  const thinking = {
    choices: [] as string[], sent: [] as string[], opens: 0,
    selected: Object.fromEntries(Object.keys(levels).map(id => [id, level])) as Record<string, string>,
  };
  const changeSelection = ({ mode, label, thinking: newLevel }: PickerSelectionChange) => {
    if (mode) checked = mode;
    if (label) labelAfterFill = label;
    if (newLevel) thinking.selected[checked] = newLevel;
  };
  const timedOut = (step: string): never => { throw new Error(`locator.${step}: Timeout 4000ms exceeded.`); };
  const delayPreparation = (step: NonNullable<typeof slowPreparation>, timeout: number | undefined) => {
    if (step !== slowPreparation || preparationDelayed) return;
    preparationDelayed = true;
    now += timeout ?? 30_000;
    timedOut(step);
  };
  const item = (mode: { id: string; label: string }) => {
    const label = mode.id === webModel?.id ? labelAfterFill ?? mode.label : mode.label;
    return {
      getAttribute: (name: string) => ({ "data-mode-id": mode.id, "aria-checked": String(mode.id === checked) })[name] ?? null,
      querySelector: (selector: string) => selector === ".mode-title" ? { textContent: " " + label + " " } : null,
      innerText: label + "\nFixture description",
    };
  };
  // The selected level carries the selected class, or aria-checked for ariaLevels.
  const levelItem = (label: string) => ({
    classList: { contains: (name: string) => !ariaLevels && name === "selected" && thinking.selected[checked] === label },
    getAttribute: (name: string) => ariaLevels && name === "aria-checked" ? String(thinking.selected[checked] === label) : null,
    querySelector: (selector: string) => selector === ".label, .gds-title-m, .gds-label-l" ? { textContent: " " + label + " " } : null,
  });
  const closeMenu = () => { open = false; submenuOpen = false; };
  const state: PageState = {
    URL,
    Date: { now: () => now },
    request: { email, prompt: "fixture", allowResend, webModel, listModels, driverDeadline: 115_000 },
    console: { log: (line: string) => { if (line.startsWith("GEMINATION_")) trace.frames.push(line); } },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      const id = "tab-" + (trace.opened.length + 1);
      if (id === "tab-2" && replacementFails === "openTab") throw new Error("replacement did not open");
      const initialAnswer = answers[trace.opened.length];
      const answer = () => id === "tab-1" ? initialAnswer ?? lateFirstReply : initialAnswer;
      trace.opened.push(id);
      let sent = false;
      let visibleAccount = id === "tab-2" && replacementFails === "second progress check" ? "other@example.org" : undefined;
      let visibleHref = url;
      let restoreOpens = 0;
      const changePicker = (during: PickerChange["during"]) => {
        if (!sent || during !== pickerChange?.during) return;
        if (pickerChange.account) visibleAccount = pickerChange.account;
        if (pickerChange.href) visibleHref = pickerChange.href;
        if (pickerChange.mode) checked = pickerChange.mode;
        if (pickerChange.level) thinking.selected[checked] = pickerChange.level;
      };
      const accountLabel = () => "Google Account: Example (" +
        (visibleAccount ?? (sent && otherAccountAfterSend ? "other@example.org" : email)) + ")";
      const pickerDocument = {
        location: { get href() { return visibleHref; } },
        querySelector(selector: string) {
          if (selector.startsWith("a.mavatar-footer-left")) return { getAttribute: accountLabel };
          if (selector === '.cdk-overlay-pane [value="thinking_level"]' && open && checked in levels) {
            return { getAttribute: () => menuId };
          }
          return null;
        },
        querySelectorAll(selector: string) {
          const selected = pickerModes.find(mode => mode.id === checked);
          return selector === '[role="menuitemradio"][data-mode-id][aria-checked="true"]' && open && selected ? [item(selected)] : [];
        },
        getElementById(id: string) {
          if (id !== menuId || !submenuOpen) return null;
          return {
            contains: (node: { getAttribute(name: string): string | null }) => node.getAttribute("role") === "menuitem",
            querySelectorAll: () => (levels[checked] ?? []).map(levelItem),
          };
        },
      };
      const locator = (selector: string) => {
        if (selector === '[data-test-id="bard-mode-menu-button"]') {
          return {
            click: () => {
              if (!picker) timedOut("click");
              trace.menuClicks++;
              if (open) closeMenu();
              else {
                open = true;
                if (sent && ++restoreOpens === 2) changePicker("mode reopen");
                if (!sent && trace.menuClicks === 2 && accountChangesBeforeChoice) visibleAccount = "other@example.org";
                onPickerOpen?.(id);
              }
            },
          };
        }
        if (selector === '[role="menuitemradio"][data-mode-id][aria-checked="true"]') {
          return {
            waitFor: ({ state: wanted, timeout }: { state: string; timeout: number }) => {
              if (open === (wanted === "visible")) return;
              if (sent && open && !levelClickCloses) now += timeout;
              timedOut("waitFor");
            },
            getAttribute: (name: string) => {
              if (!open || name !== "data-mode-id") return timedOut("getAttribute");
              if (trace.fills.length && afterFill?.account) visibleAccount = afterFill.account;
              return checked;
            },
            evaluate: <T>(read: (node: unknown) => T) => {
              const selected = pickerModes.find(mode => mode.id === checked);
              if (!open || !selected) return timedOut("evaluate");
              return read(item(selected));
            },
            press: (key: string) => { if (!open || key !== "Escape") timedOut("press"); closeMenu(); },
          };
        }
        if (selector === '[role="menuitemradio"][data-mode-id]') {
          return {
            count: () => open ? pickerModes.length : 0,
            nth: (i: number) => ({ evaluate: <T>(read: (node: unknown) => T) => {
              const result = read(item(pickerModes[i]));
              if (i === pickerModes.length - 1) {
                changePicker("mode read");
                onModeRead?.();
              }
              return result;
            } }),
          };
        }
        if (selector === '.cdk-overlay-pane [value="thinking_level"]') {
          return {
            count: () => Number(open && checked in levels),
            getAttribute: (name: string) => open && name === "aria-controls" ? menuId : timedOut("getAttribute"),
            click: () => { if (!open) timedOut("click"); thinking.opens++; submenuOpen = submenu; },
          };
        }
        if (selector === '[id="' + menuId + '"] [role="menuitem"]') {
          const shown = () => submenuOpen ? levels[checked] ?? [] : [];
          return {
            count: () => shown().length,
            nth: (i: number) => ({
              waitFor: ({ state: wanted }: { state: string }) => { if ((shown()[i] !== undefined) !== (wanted === "visible")) timedOut("waitFor"); },
              evaluate: <T>(read: (node: unknown) => T) => {
                const label = shown()[i];
                if (label === undefined) return timedOut("evaluate");
                const option = levelItem(label);
                const result = read({
                  ...option, ownerDocument: pickerDocument,
                  getAttribute: (name: string) => name === "role" ? "menuitem" : option.getAttribute(name),
                });
                if (i === shown().length - 1) {
                  if (restoreOpens === 2) changePicker("reopened level read");
                  onLevelRead?.();
                }
                return result;
              },
              click: () => {
                const label = shown()[i];
                if (label === undefined) timedOut("click");
                thinking.choices.push(label!);
                if (!stickyLevel) thinking.selected[checked] = label!;
                if (levelClickCloses) closeMenu();
                if (sent && label === level) {
                  if (afterLevelRestore?.mode) checked = afterLevelRestore.mode;
                  if (afterLevelRestore?.account) visibleAccount = afterLevelRestore.account;
                }
              },
            }),
          };
        }
        const option = selector.match(/^\[role="menuitemradio"\]\[data-mode-id="(\w+)"\]$/)?.[1];
        if (option) {
          return {
            evaluate: <T>(read: (node: unknown) => T) => {
              const mode = pickerModes.find(mode => mode.id === option);
              if (!open || !mode) return timedOut("evaluate");
              return read({ ...item(mode), ownerDocument: pickerDocument });
            },
            click: () => {
              if (!open || !pickerModes.some(mode => mode.id === option)) timedOut("click");
              trace.choices.push(option);
              if (!sticky) checked = option;
              closeMenu();
            },
            waitFor: ({ state: wanted }: { state: string }) => { if (wanted !== "hidden" || open) timedOut("waitFor"); },
          };
        }
        return {
          waitFor: ({ timeout }: { timeout: number }) => {
            if (trace.fills.length && selector.startsWith("a.mavatar-footer-left")) {
              delayPreparation("account visibility", timeout);
            }
            if (sent && answer() === undefined && selector.includes("copy-button")) {
              now += timeout;
              timedOut("waitFor");
            }
          },
          count: () => {
            if (id === "tab-1" && selector === "model-response" && trace.frames.includes("GEMINATION_RESEND/1") &&
                (replacementFails === "first progress check" || (replacementFails === "second progress check" && trace.opened.length === 2))) {
              throw new Error("stalled progress is unavailable");
            }
            return Number(sent && answer() !== undefined && (selector === "model-response" || selector.endsWith(".markdown")));
          },
          nth: () => ({ evaluate: () => ({ href: url, label: "Google Account: Example (" + email + ")", text: answer() }) }),
          getAttribute: (_name: string, options?: { timeout: number }) => {
            if (trace.fills.length && selector.startsWith("a.mavatar-footer-left")) {
              delayPreparation("account label", options?.timeout);
            }
            return accountLabel();
          },
        };
      };
      return {
        id, url: () => visibleHref, locator,
        evaluate: <T>(read: () => T) => evaluateInPage(read, visibleHref, accountLabel()),
        getByRole: () => ({
          waitFor: () => {},
          fill: (_value: string, options?: { timeout: number }) => {
            delayPreparation("fill", options?.timeout);
            if (fillError) throw new Error(fillError);
            trace.fills.push(open ? "menu open" : checked);
            if (afterFill) changeSelection(afterFill);
            if (id === "tab-2") {
              visibleHref = replacementHrefOnFill ?? visibleHref;
              visibleAccount = replacementAccountOnFill ?? visibleAccount;
            }
            onFill?.(id);
          },
          press: () => {
            sent = true;
            trace.sends.push(checked);
            thinking.sent.push(thinking.selected[checked] ?? "");
            if (userChoice) checked = userChoice;
            if (userLevel) thinking.selected[checked] = userLevel;
          },
        }),
      };
    },
    closeTab: (tab: { id: string }) => {
      trace.closed.push(tab.id + " " + checked);
      if (closeFails && tab.id === "tab-1") throw new Error("the session already closed the tab");
    },
  };
  return { state, trace, thinking, changeSelection, elapsed: () => now, startFirst: (answer: string) => { lateFirstReply = answer; } };
}

// Only the requested mode's thinking levels are read: once after checking it.
test.each([
  { scenario: "Gemini answers", options: {}, frames: [listedReply("answer", neon, neonLevels)], choices: [neon.id, hydrogen.id], final: hydrogen.id },
  { scenario: "the reply is empty", options: { answers: [""] }, error: "empty_response", choices: [neon.id, hydrogen.id], final: hydrogen.id },
  // The user's own choice wins over the one this request replaced.
  { scenario: "the user checks another model while Gemini replies", options: { userChoice: carbon.id }, frames: [listedReply("answer", neon, neonLevels)], choices: [neon.id], final: carbon.id },
  // Another account's picker is never touched.
  { scenario: "another account shows when the reply is read", options: { otherAccountAfterSend: true }, error: "account_mismatch", choices: [neon.id], final: neon.id },
])("checks the requested web model in the request's tab before filling and puts the account's choice back when $scenario", async ({ options, error, frames = [], choices, final }) => {
  const page = pickerPage({ webModel: neon, ...options });
  if (error) await expect(runPage(page.state)).rejects.toThrow(error);
  else await runPage(page.state);
  expect({ ...page.trace, menuClicks: undefined, opens: page.thinking.opens }).toEqual({
    opened: ["tab-1"], closed: ["tab-1 " + final], frames: [...frames], fills: [neon.id], sends: [neon.id], choices: [...choices], menuClicks: undefined, opens: 1,
  });
});

test.each([true, false])("restores the model and level within the driver deadline on reply timeout (level closes picker: %p)", async levelClickCloses => {
  const page = pickerPage({
    webModel: { ...neon, thinking: "High" }, answers: [undefined], allowResend: false,
    elapsedBeforePage: 8_000, levelClickCloses,
  });

  await expect(runPage(page.state)).rejects.toThrow("browser_timeout");
  expect({ closed: page.trace.closed, sends: page.trace.sends, level: page.thinking.selected[neon.id] }).toEqual({
    closed: ["tab-1 " + hydrogen.id], sends: [neon.id], level: "Low",
  });
  expect(page.elapsed()).toBeLessThan(115_000);
});

test.each(["fill", "account visibility", "account label"] as const)("restores the picker before the driver expires when preparation stalls at %s", async slowPreparation => {
  const page = pickerPage({
    webModel: { ...neon, thinking: "High" }, elapsedBeforePage: 105_000, slowPreparation,
  });

  const [outcome] = await Promise.allSettled([runPage(page.state)]);
  expect({ outcome, closed: page.trace.closed, sends: page.trace.sends, level: page.thinking.selected[neon.id] }).toMatchObject({
    outcome: { status: "rejected", reason: { message: "browser_timeout" } },
    closed: ["tab-1 " + hydrogen.id], sends: [], level: "Low",
  });
  expect(page.elapsed()).toBeLessThan(115_000);
});

test.each([
  { scenario: "an unknown mode ID", webModel: { id: "4444444444444444", label: "Neon" }, choices: [] },
  { scenario: "another label for the mode ID", webModel: { id: neon.id, label: "Neon Pro" }, choices: [] },
  { scenario: "a picker that keeps its choice", webModel: neon, sticky: true, choices: [neon.id] },
  { scenario: "no model picker", webModel: neon, picker: false, choices: [] },
])("fails closed with web_model_mismatch and sends nothing for $scenario", async ({ webModel, sticky, picker, choices }) => {
  const page = pickerPage({ webModel, sticky, picker });
  await expect(runPage(page.state)).rejects.toThrow("web_model_mismatch");
  expect({ opened: page.trace.opened, closed: page.trace.closed, fills: page.trace.fills, sends: page.trace.sends, choices: page.trace.choices })
    .toEqual({ opened: ["tab-1"], closed: ["tab-1 " + hydrogen.id], fills: [], sends: [], choices: [...choices] });
});

test("puts the account's choice back when filling the prompt fails after the requested model was checked", async () => {
  const page = pickerPage({ webModel: neon, fillError: "locator.fill: Target page, context or browser has been closed" });
  await expect(runPage(page.state)).rejects.toThrow("locator.fill");
  expect({ closed: page.trace.closed, sends: page.trace.sends, choices: page.trace.choices })
    .toEqual({ closed: ["tab-1 " + hydrogen.id], sends: [], choices: [neon.id, hydrogen.id] });
});

test.each([
  { scenario: "the checked model changes", afterFill: { mode: carbon.id }, final: carbon.id },
  { scenario: "the checked model gets a new label", thinking: "High", afterFill: { label: "Neon Pro" }, final: neon.id },
  { scenario: "the checked thinking level changes", thinking: "High", afterFill: { thinking: "Medium" }, final: neon.id },
])("refuses to send when $scenario during prompt fill", async ({ afterFill, final, thinking }) => {
  const page = pickerPage({ webModel: { ...neon, thinking }, checkedMode: neon, level: "High", afterFill });
  await expect(runPage(page.state)).rejects.toThrow("web_model_mismatch");
  expect({ closed: page.trace.closed, fills: page.trace.fills, sends: page.trace.sends, frames: page.trace.frames })
    .toEqual({ closed: ["tab-1 " + final], fills: [neon.id], sends: [], frames: [] });
});

test.each([
  { scenario: "another mode is checked", change: { mode: carbon.id }, final: carbon.id },
  { scenario: "the checked mode is renamed", change: { label: "Neon Pro" }, final: neon.id },
  { scenario: "another thinking level is checked", change: { thinking: "Medium" }, final: neon.id },
])("rejects a stale picker after prompt preparation when $scenario", async ({ change, final }) => {
  let filled = false;
  const fixture = pickerPage({
    webModel: { ...neon, thinking: "High" }, checkedMode: neon, level: "High",
    onFill() { filled = true; },
    onPickerOpen() {
      if (!filled) return;
      filled = false;
      fixture.changeSelection(change);
    },
  });

  await expect(runPage(fixture.state)).rejects.toThrow("web_model_mismatch");
  expect({ sends: fixture.trace.sends, closed: fixture.trace.closed }).toEqual({ sends: [], closed: ["tab-1 " + final] });
});

test.each([
  { scenario: "the checked model changes", change: { mode: carbon.id }, final: carbon.id },
  { scenario: "the checked model is renamed", change: { label: "Neon Pro" }, final: neon.id },
])("sends nothing when $scenario during dispatch picker enumeration", async ({ change, final }) => {
  let filled = false;
  const fixture = pickerPage({
    webModel: neon, checkedMode: neon,
    onFill() { filled = true; },
    onModeRead() { if (filled) fixture.changeSelection(change); },
  });

  await expect(runPage(fixture.state)).rejects.toThrow("web_model_mismatch");
  expect({ fills: fixture.trace.fills, sends: fixture.trace.sends, closed: fixture.trace.closed })
    .toEqual({ fills: [neon.id], sends: [], closed: ["tab-1 " + final] });
});

test("sends nothing when the account changes during post-fill picker verification", async () => {
  const page = pickerPage({ webModel: { ...neon, thinking: "High" }, afterFill: { account: "other@example.org" } });
  await expect(runPage(page.state)).rejects.toThrow("account_mismatch");
  expect({ fills: page.trace.fills, sends: page.trace.sends, choices: page.trace.choices, closed: page.trace.closed }).toEqual({
    fills: [neon.id], sends: [], choices: [neon.id], closed: ["tab-1 " + neon.id],
  });
});

test.each([
  { scenario: "mode", webModel: neon, checkedMode: hydrogen },
  { scenario: "thinking level", webModel: { ...neon, thinking: "High" }, checkedMode: neon },
])("leaves the other account's picker alone if it switches before the requested $scenario click", async ({ webModel, checkedMode }) => {
  const fixture = pickerPage({ webModel, checkedMode, accountChangesBeforeChoice: true });
  await expect(runPage(fixture.state)).rejects.toThrow("account_mismatch");
  expect({ sends: fixture.trace.sends, modeChanges: fixture.trace.choices, levelChanges: fixture.thinking.choices, closed: fixture.trace.closed })
    .toEqual({ sends: [], modeChanges: [], levelChanges: [], closed: ["tab-1 " + checkedMode.id] });
});

test.each([
  { scenario: "the user selects another model", switchMode: true, final: carbon.id },
  { scenario: "the options are reordered", switchMode: false, final: neon.id },
])("leaves thinking preferences untouched when $scenario before the forward click", async ({ switchMode, final }) => {
  const available = [...neonLevels];
  let openings = 0;
  const fixture = pickerPage({
    webModel: { ...neon, thinking: "High" }, checkedMode: neon,
    levels: { [neon.id]: available, [carbon.id]: neonLevels },
    onPickerOpen() { if (++openings === 2 && switchMode) fixture.changeSelection({ mode: carbon.id }); },
    onLevelRead() { if (openings === 2 && !switchMode && available[0] === "Low") available.reverse(); },
  });

  await expect(runPage(fixture.state)).rejects.toThrow("web_model_mismatch");
  expect({ sends: fixture.trace.sends, closed: fixture.trace.closed, changes: fixture.thinking.choices, selected: fixture.thinking.selected })
    .toEqual({ sends: [], closed: ["tab-1 " + final], changes: [], selected: { [neon.id]: "Low", [carbon.id]: "Low" } });
});

test.each([
  { scenario: "not asked to list models", options: {}, menuClicks: 0, frame: 'GEMINATION_REPLY/1 {"text":"answer"}' },
  { scenario: "asked to list models", options: { listModels: true }, menuClicks: 1, frame: listedReply("answer", hydrogen, []) },
  // A plain request does not depend on the picker.
  { scenario: "asked to list models without a picker", options: { listModels: true, picker: false }, menuClicks: 0, frame: 'GEMINATION_REPLY/1 {"text":"answer"}' },
])("sends a plain request with the model on screen when $scenario", async ({ options, menuClicks, frame }) => {
  const page = pickerPage(options);
  await runPage(page.state);
  expect(page.trace).toEqual({
    opened: ["tab-1"], closed: ["tab-1 " + hydrogen.id], frames: [frame], fills: [hydrogen.id], sends: [hydrogen.id], choices: [], menuClicks,
  });
});

test("keeps the requested model through a resend and puts the account's choice back once", async () => {
  const page = pickerPage({ webModel: neon, answers: [undefined, "second chat"] });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect({ ...page.trace, menuClicks: undefined }).toEqual({
    opened: ["tab-1", "tab-2"], closed: ["tab-1 " + neon.id, "tab-2 " + hydrogen.id],
    frames: ["GEMINATION_RESEND/1", listedReply("second chat", neon, neonLevels)], fills: [neon.id, neon.id], sends: [neon.id, neon.id],
    choices: [neon.id, hydrogen.id], menuClicks: undefined,
  });
});

test.each([
  { scenario: "a mode with thinking levels", options: { checkedMode: neon }, frame: listedReply("answer", neon, neonLevels), sent: ["Low"] },
  // The mode's levels stay unknown, and the request still lists the modes.
  { scenario: "a level submenu that does not open", options: { checkedMode: neon, submenu: false }, frame: listedReply("answer"), sent: ["Low"] },
  { scenario: "a level submenu without a selected level", options: { checkedMode: neon, level: "None" }, frame: listedReply("answer"), sent: ["None"] },
  { scenario: "a level submenu repeating a label", options: { checkedMode: neon, levels: { [neon.id]: ["Low", "High", "High"] } }, frame: listedReply("answer"), sent: ["Low"] },
  { scenario: "a level submenu with a blank label", options: { checkedMode: neon, levels: { [neon.id]: ["Low", " "] } }, frame: listedReply("answer"), sent: ["Low"] },
])("lists the checked mode's thinking levels without changing them for $scenario", async ({ options, frame, sent }) => {
  const page = pickerPage({ listModels: true, ...options });
  await runPage(page.state);
  expect({ opened: page.trace.opened, frames: page.trace.frames, choices: page.trace.choices, levels: page.thinking.choices, sent: page.thinking.sent })
    .toEqual({ opened: ["tab-1"], frames: [frame], choices: [], levels: [], sent: [...sent] });
});

test.each([
  { scenario: "another mode is checked", options: {}, choices: [neon.id, hydrogen.id], levels: ["High", "Low"], final: "Low" },
  { scenario: "another mode with thinking levels is checked", options: { checkedMode: carbon, levels: { [neon.id]: neonLevels, [carbon.id]: neonLevels } }, choices: [neon.id, carbon.id], levels: ["High", "Low"], final: "Low" },
  { scenario: "the mode is checked at another level", options: { checkedMode: neon }, choices: [], levels: ["High", "Low"], final: "Low" },
  { scenario: "the level is already selected", options: { checkedMode: neon, level: "High" }, choices: [], levels: [], final: "High" },
  // The user's own level wins; the mode is still put back.
  { scenario: "the user picks another level while Gemini replies", options: { userLevel: "Medium" }, choices: [neon.id, hydrogen.id], levels: ["High"], final: "Medium" },
  { scenario: "a level click leaves the picker open", options: { levelClickCloses: false }, choices: [neon.id, hydrogen.id], levels: ["High", "Low"], final: "Low" },
  { scenario: "the submenu marks its level with aria-checked", options: { ariaLevels: true }, choices: [neon.id, hydrogen.id], levels: ["High", "Low"], final: "Low" },
])("selects the requested thinking level after the mode, sends with it and puts the account's level back when $scenario", async ({ options, choices, levels, final }) => {
  const page = pickerPage({ webModel: { ...neon, thinking: "High" }, ...options });
  await runPage(page.state);
  expect({ ...page.trace, menuClicks: undefined, levels: page.thinking.choices, sent: page.thinking.sent, final: page.thinking.selected[neon.id] }).toEqual({
    opened: ["tab-1"], closed: ["tab-1 " + (options.checkedMode ?? hydrogen).id], frames: [listedReply("answer", neon, neonLevels)],
    fills: [neon.id], sends: [neon.id], choices: [...choices], menuClicks: undefined, levels: [...levels], sent: ["High"], final,
  });
});

test.each([
  { scenario: "the user chooses another mode", afterLevelRestore: { mode: carbon.id }, final: carbon.id },
  { scenario: "the tab changes account", afterLevelRestore: { account: "other@example.org" }, final: neon.id },
])("keeps the current mode when $scenario during level restoration", async ({ afterLevelRestore, final }) => {
  const page = pickerPage({ webModel: { ...neon, thinking: "High" }, afterLevelRestore });
  await runPage(page.state);
  expect({ closed: page.trace.closed, choices: page.trace.choices, frames: page.trace.frames, levels: page.thinking.choices })
    .toEqual({ closed: ["tab-1 " + final], choices: [neon.id], frames: [listedReply("answer", neon, neonLevels)], levels: ["High", "Low"] });
});

test.each([
  { scenario: "the account changes during the mode read", pickerChange: { during: "mode read", account: "other@example.org" }, thinking: false, finalMode: neon.id, finalLevel: "Low" },
  { scenario: "the address changes while reopening the mode picker", pickerChange: { during: "mode reopen", href: "https://gemini.google.com/u/2/app" }, thinking: false, finalMode: neon.id, finalLevel: "Low" },
  { scenario: "the user changes mode while reopening the mode picker", pickerChange: { during: "mode reopen", mode: carbon.id }, thinking: false, finalMode: carbon.id, finalLevel: "Low" },
  { scenario: "the account changes during the reopened level read", pickerChange: { during: "reopened level read", account: "other@example.org" }, thinking: true, finalMode: neon.id, finalLevel: "High" },
  { scenario: "the address changes during the reopened level read", pickerChange: { during: "reopened level read", href: "https://gemini.google.com/u/2/app" }, thinking: true, finalMode: neon.id, finalLevel: "High" },
  { scenario: "the user changes mode during the reopened level read", pickerChange: { during: "reopened level read", mode: carbon.id }, thinking: true, finalMode: carbon.id, finalLevel: "High" },
  { scenario: "the user changes level during the reopened level read", pickerChange: { during: "reopened level read", level: "Medium" }, thinking: true, finalMode: hydrogen.id, finalLevel: "Medium" },
] as const)("avoids stale restoration when $scenario", async ({ pickerChange, thinking, finalMode, finalLevel }) => {
  const page = pickerPage({
    webModel: thinking ? { ...neon, thinking: "High" } : neon, pickerChange,
    levels: { [neon.id]: neonLevels, [carbon.id]: neonLevels },
  });
  await runPage(page.state);
  expect({
    opened: page.trace.opened, closed: page.trace.closed, sends: page.trace.sends, frames: page.trace.frames,
    choices: page.trace.choices, levels: page.thinking.choices, finalLevel: page.thinking.selected[neon.id],
  }).toEqual({
    opened: ["tab-1"], closed: ["tab-1 " + finalMode], sends: [neon.id], frames: [listedReply("answer", neon, neonLevels)],
    choices: finalMode === hydrogen.id ? [neon.id, hydrogen.id] : [neon.id], levels: thinking ? ["High"] : [], finalLevel,
  });
});

// Each picker read, mode choice and level choice opens the picker once.
test.each([
  { scenario: "a level the mode does not show", webModel: { ...neon, thinking: "Extended" }, options: {}, choices: [neon.id, hydrogen.id], levels: [], menuClicks: 5 },
  { scenario: "a mode without thinking levels", webModel: { ...hydrogen, thinking: "Low" }, options: {}, choices: [], levels: [], menuClicks: 1 },
  { scenario: "a level submenu that does not open", webModel: { ...neon, thinking: "High" }, options: { submenu: false }, choices: [neon.id, hydrogen.id], levels: [], menuClicks: 5 },
  { scenario: "a level that does not stay selected", webModel: { ...neon, thinking: "High" }, options: { stickyLevel: true }, choices: [neon.id, hydrogen.id], levels: ["High"], menuClicks: 7 },
  { scenario: "a level row naming its submenu by a quoted ID", webModel: { ...neon, thinking: "High" }, options: { menuId: 'menu"]' }, choices: [neon.id, hydrogen.id], levels: [], menuClicks: 5 },
])("fails closed with web_model_mismatch and sends nothing for $scenario", async ({ webModel, options, choices, levels, menuClicks }) => {
  const page = pickerPage({ webModel, ...options });
  await expect(runPage(page.state)).rejects.toThrow("web_model_mismatch");
  expect({ opened: page.trace.opened, closed: page.trace.closed, sends: page.trace.sends, choices: page.trace.choices, menuClicks: page.trace.menuClicks, levels: page.thinking.choices, final: page.thinking.selected[neon.id] })
    .toEqual({ opened: ["tab-1"], closed: ["tab-1 " + hydrogen.id], sends: [], choices: [...choices], menuClicks, levels: [...levels], final: "Low" });
});

test("keeps the requested thinking level through a resend and puts the account's level back once", async () => {
  const page = pickerPage({ webModel: { ...neon, thinking: "High" }, answers: [undefined, "second chat"] });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect({ opened: page.trace.opened, closed: page.trace.closed, frames: page.trace.frames, choices: page.trace.choices, levels: page.thinking.choices, sent: page.thinking.sent, final: page.thinking.selected[neon.id] }).toEqual({
    opened: ["tab-1", "tab-2"], closed: ["tab-1 " + neon.id, "tab-2 " + hydrogen.id], frames: ["GEMINATION_RESEND/1", listedReply("second chat", neon, neonLevels)],
    choices: [neon.id, hydrogen.id], levels: ["High", "Low"], sent: ["High", "High"], final: "Low",
  });
});

test.each([
  { replacementFails: "first progress check", navigations: 1, error: "stalled progress is unavailable" },
  { replacementFails: "openTab", navigations: 1, error: "replacement did not open" },
  { replacementFails: "second progress check", navigations: 2, error: "stalled progress is unavailable" },
] as const)("restores the stalled tab and preserves the replacement failure at $replacementFails", async ({ replacementFails, navigations, error }) => {
  const page = pickerPage({ webModel: { ...neon, thinking: "High" }, answers: [undefined], replacementFails, closeFails: true });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect(page.trace.frames).toEqual(["GEMINATION_RESEND/1"]);

  await expect(submitPage(page.state)).rejects.toThrow(error);
  expect({ navigations: page.state.gemination!.navigations, closed: page.trace.closed, sends: page.trace.sends, level: page.thinking.selected[neon.id] }).toEqual({
    navigations, closed: navigations === 1 ? ["tab-1 " + hydrogen.id] : ["tab-2 " + hydrogen.id, "tab-1 " + hydrogen.id],
    sends: [neon.id], level: "Low",
  });
});

test.each([
  { scenario: "the replacement editor fails" },
  { scenario: "Google blocks the replacement", replacementHrefOnFill: sorryPage, error: "google_sorry" },
  { scenario: "the replacement shows another account", replacementHrefOnFill: "https://gemini.google.com/u/2/app", error: "account_mismatch" },
  { scenario: "the replacement account label changes at the same URL", replacementAccountOnFill: "other@example.org", error: "account_mismatch" },
])("handles a late first reply when $scenario during the fill", async ({ replacementHrefOnFill, replacementAccountOnFill, error }) => {
  const page = pickerPage({
    webModel: { ...neon, thinking: "High" }, answers: [undefined],
    replacementHrefOnFill,
    replacementAccountOnFill,
    onFill: tab => {
      if (tab !== "tab-2") return;
      page.startFirst("the first reply arrived");
      throw new Error("replacement editor did not accept fill");
    },
  });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();

  if (error) {
    await expect(submitPage(page.state)).rejects.toThrow(error);
    expect({ frames: page.trace.frames, sends: page.trace.sends }).toEqual({ frames: ["GEMINATION_RESEND/1"], sends: [neon.id] });
    return;
  }

  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect({ frames: page.trace.frames, sends: page.trace.sends, closed: page.trace.closed, level: page.thinking.selected[neon.id] }).toEqual({
    frames: ["GEMINATION_RESEND/1", listedReply("the first reply arrived", neon, neonLevels)],
    sends: [neon.id], closed: ["tab-2 " + neon.id, "tab-1 " + hydrogen.id], level: "Low",
  });
});

test.each([false, true])("keeps a first reply that starts during replacement picker verification (picker fails %p)", async pickerFails => {
  let replacementFilled = false;
  const page = pickerPage({
    webModel: neon, answers: [undefined, "replacement reply"],
    onFill(tab) { replacementFilled = tab === "tab-2"; },
    onPickerOpen(tab) {
      if (tab !== "tab-2" || !replacementFilled) return;
      replacementFilled = false;
      page.startFirst("original reply");
      if (pickerFails) page.changeSelection({ mode: carbon.id });
    },
  });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();

  const [result] = await Promise.allSettled([submitPage(page.state)]);
  expect(result).toEqual({ status: "fulfilled", value: undefined });
  await page.state.gemination!.finish();
  expect({ sends: page.trace.sends, frames: page.trace.frames, closed: page.trace.closed }).toEqual({
    sends: [neon.id], frames: ["GEMINATION_RESEND/1", listedReply("original reply", neon, neonLevels)],
    closed: pickerFails ? ["tab-2 " + carbon.id, "tab-1 " + carbon.id] : ["tab-2 " + neon.id, "tab-1 " + hydrogen.id],
  });
});

test("restores the requested picker changes before closing a stalled chat during a cooldown", async () => {
  const page = pickerPage({ webModel: { ...neon, thinking: "High" }, answers: [undefined] });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect(page.trace.frames).toEqual(["GEMINATION_RESEND/1"]);

  await expect(page.state.gemination!.finish(true)).rejects.toThrow("google_sorry_cooldown");
  expect({ sends: page.trace.sends, closed: page.trace.closed, level: page.thinking.selected[neon.id] }).toEqual({
    sends: [neon.id], closed: ["tab-1 " + hydrogen.id], level: "Low",
  });
});

// A stand-in for `aside mcp`: an MCP stdio server whose repl tool answers each
// call with the result that handleRepl(code, profile, call) returns. The mock is
// bundled with the MCP SDK because the Windows mock CLI dispatcher, a compiled
// executable, cannot load the SDK from node_modules at run time.
async function makeMockAside(dir: string, handleRepl: string): Promise<string> {
  const sdk = (path: string) => JSON.stringify(Bun.resolveSync("@modelcontextprotocol/sdk/" + path, import.meta.dir));
  const entry = join(dir, "aside-entry.mjs");
  writeFileSync(entry, `
    import { Server } from ${sdk("server/index.js")};
    import { StdioServerTransport } from ${sdk("server/stdio.js")};
    import { CallToolRequestSchema } from ${sdk("types.js")};
    if (process.argv.slice(2).join(" ") !== "mcp --host local --profile profile-a"
        || process.env.GEMINATION_PROVIDER_ADMIN_TOKEN || process.env.API_KEY) process.exit(14);
    const handleRepl = ${handleRepl};
    const server = new Server({ name: "aside", version: "0" }, { capabilities: { tools: {} } });
    let call = 0;
    server.setRequestHandler(CallToolRequestSchema, ({ params }) =>
      handleRepl(params.arguments.code, params.arguments.profile_id, call++));
    process.stdin.on("end", () => process.exit(0));
    await server.connect(new StdioServerTransport());
  `);
  const [output] = (await Bun.build({ entrypoints: [entry], target: "bun" })).outputs;
  return makeMockCli(dir, "aside", await output!.text());
}

async function runDriver(aside: string, prompt: string, allowResend = true, options: Record<string, unknown> = {}) {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/aside-driver.ts")], {
    stdin: new Blob([JSON.stringify({ prompt, allowResend, minSendIntervalMs: 0, cooldownPath: join(dirname(aside), "network"), ...options })]), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, GEMINATION_ASIDE_BIN: aside, GEMINATION_ASIDE_PROFILE: "profile-a", GEMINATION_GOOGLE_ACCOUNT: email, GEMINATION_PROVIDER_ADMIN_TOKEN: "private-fixture", API_KEY: "private-fixture" },
  });
  const [raw, error, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { raw, error: error.trim(), code };
}

test.each([
  { scenario: "filling the first chat", target: "tab-1", navigations: 1, lateReply: false },
  { scenario: "filling the replacement chat", target: "tab-2", navigations: 2, lateReply: false },
  { scenario: "filling the replacement chat as the first reply starts", target: "tab-2", navigations: 2, lateReply: true },
  { scenario: "verifying the first chat's picker after fill", target: "tab-1", navigations: 1, lateReply: false, duringPicker: true },
  { scenario: "verifying the replacement chat's picker after fill", target: "tab-2", navigations: 2, lateReply: false, duringPicker: true },
])("checks machine cooldown before Enter when it starts while $scenario", async ({ target, navigations, lateReply, duringPicker }) => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  const cooldownPath = join(dir, "network");
  const tracePath = join(dir, "page-trace.json");
  try {
    // Execute the driver's real REPL calls against a persistent mock page.
    const aside = await makeMockAside(dir, `(() => {
      const { createContext, Script } = require("node:vm");
      const { writeFileSync } = require("node:fs");
      const email = ${JSON.stringify(email)};
      const pickerModes = ${JSON.stringify(pickerModes)};
      const [hydrogen, neon] = pickerModes;
      const neonLevels = ${JSON.stringify(neonLevels)};
      const evaluateInPage = ${evaluateInPage.toString()};
      const pickerPage = ${pickerPage.toString()};
      let cooldownOnModeRead = false;
      const startCooldown = () => {
        cooldownOnModeRead = false;
        writeFileSync(${JSON.stringify(cooldownPath)}, '{"until":"2099-12-31T23:59:59Z","code":"google_sorry"}');
        if (${lateReply}) page.startFirst("first chat");
      };
      const page = pickerPage({
        webModel: { ...neon, thinking: "High" }, answers: ${target === "tab-1" ? '["first chat"]' : '[undefined, "second chat"]'},
        onFill(tab) {
          if (tab !== ${JSON.stringify(target)}) return;
          if (${Boolean(duringPicker)}) cooldownOnModeRead = true;
          else startCooldown();
        },
        onModeRead() { if (cooldownOnModeRead) startCooldown(); },
      });
      const context = createContext(page.state);
      return async code => {
        const start = page.trace.frames.length;
        const text = value => [{ type: "text", text: value }];
        try {
          await new Script("(async () => {\\n" + code + "\\n})()").runInContext(context);
          return { content: text(page.trace.frames.slice(start).join("\\n")) };
        } catch (error) {
          return { content: text("Error: " + error), isError: true };
        } finally {
          const { fills, sends, closed } = page.trace;
          writeFileSync(${JSON.stringify(tracePath)}, JSON.stringify({ fills, sends, closed, level: page.thinking.selected[neon.id] }));
        }
      };
    })()`);
    const result = await runDriver(aside, "fixture", true, { cooldownPath, webModel: { ...neon, thinking: "High" } });
    if (lateReply) {
      expect({ ...result, raw: JSON.parse(result.raw) }).toEqual({
        raw: { text: "first chat", sends: 1, lastSendAgeMs: expect.any(Number), models: [hydrogen, { ...neon, thinking: neonLevels }, carbon] },
        error: "navigations=2", code: 0,
      });
    } else {
      expect(result).toEqual({ raw: "", error: `navigations=${navigations}\ngoogle_sorry_cooldown`, code: 76 });
    }
    expect(JSON.parse(readFileSync(tracePath, "utf8"))).toEqual({
      fills: navigations === 1 ? [neon.id] : [neon.id, neon.id], sends: navigations === 1 ? [] : [neon.id], level: "Low",
      closed: navigations === 1 ? ["tab-1 " + hydrogen.id] : ["tab-2 " + (lateReply ? neon.id : hydrogen.id), "tab-1 " + hydrogen.id],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([true, false])("writes only the verified return frame and sends quoted prompt data over stdin (allowResend %p)", async allowResend => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  const prompt = 'Here are quotes, Unicode and a newline: "안녕"\n$HOME';
  try {
    // The first call declares the request and prepares its chat.
    const aside = await makeMockAside(dir, `(() => {
      let data;
      return (code, profile, call) => {
        const text = (value) => ({ content: [{ type: "text", text: value }] });
        if (profile !== "profile-a") return { content: [{ type: "text", text: "Error: Error: wrong_profile" }], isError: true };
        if (call === 0 && code.startsWith("const request = ") && code.includes("if (!await gemination.prepare())")) {
          const line = code.split("\\n", 1)[0];
          data = JSON.parse(line.slice("const request = ".length, -1));
          return text("GEMINATION_SUBMIT/1 1");
        }
        if (call === 1 && code.includes("if (!await gemination.submit(false))")) return text("GEMINATION_SUBMIT/1 1");
        if (call === 2 && code === "await gemination.finish();") {
          return text("driver-log\\nGEMINATION_REPLY/1 " + JSON.stringify({ text: data.email + "\\n" + data.prompt + "\\n" + data.allowResend }) + "\\ncleanup");
        }
        return { content: [{ type: "text", text: "Error: Error: unexpected_call" }], isError: true };
      };
    })()`);
    const result = await runDriver(aside, prompt, allowResend);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.raw)).toEqual({ text: email + "\n" + prompt + "\n" + allowResend, sends: 1, lastSendAgeMs: expect.any(Number) });
    expect(result.error).toBe("navigations=1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("submits again in a new chat when the page asks for a resend", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `(code, profile, call) => {
      const text = (value) => ({ content: [{ type: "text", text: value }] });
      const prepare = /if \\(!await gemination\\.prepare\\(\\)\\)/;
      const submit = /if \\(!await gemination\\.submit\\(false\\)\\)/;
      const finish = /^await gemination\\.finish\\(\\);$/;
      const expected = [prepare, submit, finish, prepare, submit, finish];
      if (!expected[call]?.test(code)) return { content: [{ type: "text", text: "Error: Error: unexpected_call" }], isError: true };
      if (call === 2) return text("GEMINATION_RESEND/1");
      if (call === 5) return text('GEMINATION_REPLY/1 {"text":"second chat"}');
      return text(call < 2 ? "GEMINATION_SUBMIT/1 1" : "GEMINATION_SUBMIT/1 2");
    }`);
    const result = await runDriver(aside, "fixture");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.raw)).toEqual({ text: "second chat", sends: 2, lastSendAgeMs: expect.any(Number) });
    expect(result.error).toBe("navigations=2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([1, 2])("reports one send and %i navigations when the first reply starts before replacement", async expectedNavigations => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `(code, profile, call) => {
      const text = value => ({ content: [{ type: "text", text: value }] });
      if (call === 2) return text("GEMINATION_RESEND/1");
      if (call === 3) return text("GEMINATION_CONTINUE/1\\nGEMINATION_SUBMIT/1 ${expectedNavigations}");
      if (call === 4) return text('GEMINATION_REPLY/1 {"text":"first chat"}');
      return text("GEMINATION_SUBMIT/1 1");
    }`);
    const result = await runDriver(aside, "fixture");
    expect({ ...result, raw: JSON.parse(result.raw) }).toEqual({
      raw: { text: "first chat", sends: 1, lastSendAgeMs: expect.any(Number) }, error: `navigations=${expectedNavigations}`, code: 0,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  { scenario: "a shared cooldown starts", record: '{"until":"2099-12-31T23:59:59.123456789Z","code":"google_sorry"}', blocked: true },
  { scenario: "a late first reply appears despite a shared cooldown", record: '{"until":"2099-12-31T23:59:59Z"}', blocked: true, lateReply: true },
  { scenario: "the shared record is unreadable", record: "{", blocked: true },
  { scenario: "the cooldown timestamp omits seconds", record: '{"until":"2001-01-01T00:00Z","code":"google_sorry"}', blocked: true },
  { scenario: "the shared cooldown expires", record: '{"until":"2001-01-01T00:00:00Z","code":"google_sorry"}', blocked: false },
  { scenario: "the nanosecond cooldown expires", record: '{"until":"2001-01-01T00:00:00.123456789Z","code":"google_sorry"}', blocked: false },
])("checks whether a resend is allowed when $scenario as the first chat stalls", async ({ record, blocked, lateReply }) => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  const cooldownPath = join(dir, "network");
  try {
    const aside = await makeMockAside(dir, `async (code, profile, call) => {
      const text = value => ({ content: [{ type: "text", text: value }] });
      if (call === 2) {
        await Bun.write(${JSON.stringify(cooldownPath)}, ${JSON.stringify(record)});
        return text("GEMINATION_RESEND/1");
      }
      if (call === 3 && code === "await gemination.finish(true);") {
        return ${Boolean(lateReply)} ? text('GEMINATION_REPLY/1 {"text":"answer from tab-1"}')
          : { ...text("Error: Error: google_sorry_cooldown"), isError: true };
      }
      if (call === 5) return text('GEMINATION_REPLY/1 {"text":"answer from tab-2"}');
      return text(call < 2 ? "GEMINATION_SUBMIT/1 1" : "GEMINATION_SUBMIT/1 2");
    }`);
    const result = await runDriver(aside, "fixture", true, { cooldownPath });
    if (lateReply) {
      expect({ ...result, raw: JSON.parse(result.raw) }).toEqual({
        raw: { text: "answer from tab-1", sends: 1, lastSendAgeMs: expect.any(Number) }, error: "navigations=1", code: 0,
      });
    } else if (blocked) {
      expect(result).toEqual({ raw: "", error: "navigations=1\ngoogle_sorry_cooldown", code: 76 });
    } else {
      expect({ ...result, raw: JSON.parse(result.raw) }).toEqual({
        raw: { text: "answer from tab-2", sends: 2, lastSendAgeMs: expect.any(Number) }, error: "navigations=2", code: 0,
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("asks the page for one resend at most", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `(code, profile, call) => {
      const text = (value) => ({ content: [{ type: "text", text: value }] });
      const prepare = /if \\(!await gemination\\.prepare\\(\\)\\)/;
      const submit = /if \\(!await gemination\\.submit\\(false\\)\\)/;
      const finish = /^await gemination\\.finish\\(\\);$/;
      const expected = [prepare, submit, finish, prepare, submit, finish];
      if (!expected[call]?.test(code)) return { content: [{ type: "text", text: "Error: Error: unexpected_call" }], isError: true };
      return text(call === 2 || call === 5 ? "GEMINATION_RESEND/1" : call < 2 ? "GEMINATION_SUBMIT/1 1" : "GEMINATION_SUBMIT/1 2");
    }`);
    expect(await runDriver(aside, "fixture")).toEqual({ raw: "", error: "navigations=2\nmissing_verified_browser_reply", code: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exits 124 when the browser reply times out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    // Aside reports the page's error as the first text of an error result.
    const aside = await makeMockAside(dir, `(code, profile, call) => call < 2
      ? { content: [{ type: "text", text: "GEMINATION_SUBMIT/1 1" }] }
      : { content: [{ type: "text", text: "Error: Error: browser_timeout\\n    at <eval> (repl.js:1:1)" }, { type: "text", text: "opened" }], isError: true }`);
    expect(await runDriver(aside, "fixture")).toEqual({ raw: "", error: "navigations=1\nbrowser_timeout", code: 124 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  { scenario: "account discovery finds no match", accountIds: [], openFails: false, navigations: 0, error: "account_unavailable", code: 1 },
  { scenario: "account discovery is ambiguous", accountIds: [1, 2], openFails: false, navigations: 0, error: "account_unavailable", code: 1 },
  { scenario: "openTab fails", accountIds: [1], openFails: true, navigations: 0, error: "browser_session_failed", code: 1 },
  { scenario: "the opened tab shows unusual traffic", accountIds: [1], openFails: false, navigations: 1, error: "google_sorry", code: 75 },
])("reports observed navigations when $scenario", async ({ accountIds, openFails, navigations, error, code }) => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `async code => {
      const { Script } = await import("node:vm");
      const frames = [];
      const text = value => [{ type: "text", text: value }];
      try {
        await new Script("(async () => {\\n" + code + "\\n})()").runInNewContext({
          URL,
          console: { log: line => frames.push(line) },
          googleAccounts: { list: () => ${JSON.stringify(accountIds)}.map(accountId => ({ email: ${JSON.stringify(email)}, accountId })) },
          openTab: () => {
            if (${openFails}) throw new Error("tab did not open");
            return { url: () => ${JSON.stringify(sorryPage)} };
          },
          snapshot: () => ({ tree: "", diff: "" }),
          closeTab: () => {},
        });
      } catch (error) {
        return { content: text("Error: " + error), isError: true };
      }
      return { content: text(frames.join("\\n")) };
    }`);
    expect(await runDriver(aside, "fixture")).toEqual({ raw: "", error: `navigations=${navigations}\n${error}`, code });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("passes the requested web model to the page and reports the modes its picker listed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    // The page echoes its request options, so stdout shows what the driver sent.
    const aside = await makeMockAside(dir, `(() => {
      let data;
      return (code, profile, call) => {
        const text = (value) => ({ content: [{ type: "text", text: value }] });
        if (call === 0) {
          data = JSON.parse(code.split("\\n", 1)[0].slice("const request = ".length, -1));
          return text("GEMINATION_SUBMIT/1 1");
        }
        if (call === 1) return text("GEMINATION_SUBMIT/1 1");
        return text("GEMINATION_REPLY/1 " + JSON.stringify({ text: JSON.stringify([data.webModel, data.listModels]), models: ${JSON.stringify([hydrogen, { ...neon, thinking: ["Low", "High"] }])} }));
      };
    })()`);
    const result = await runDriver(aside, "fixture", true, { webModel: { ...neon, thinking: "High" }, listModels: true });
    expect({ ...result, raw: JSON.parse(result.raw) }).toEqual({
      raw: { text: JSON.stringify([{ ...neon, thinking: "High" }, true]), sends: 1, lastSendAgeMs: expect.any(Number), models: [hydrogen, { ...neon, thinking: ["Low", "High"] }] },
      error: "navigations=1", code: 0,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exits 65 when the page cannot check the requested web model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `() => ({ content: [{ type: "text", text: "GEMINATION_SUBMIT/1 1 web_model_mismatch" }] })`);
    expect(await runDriver(aside, "fixture", true, { webModel: neon })).toEqual({ raw: "", error: "navigations=1\nweb_model_mismatch", code: 65 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  { scenario: "a web model without a mode ID", options: { webModel: { label: "Neon" } } },
  { scenario: "a mode ID that is not one", options: { webModel: { id: "2222", label: "Neon" } } },
  { scenario: "a web model without a label", options: { webModel: { id: neon.id, label: "" } } },
  { scenario: "a blank thinking level", options: { webModel: { ...neon, thinking: "" } } },
  { scenario: "a list of thinking levels", options: { webModel: { ...neon, thinking: ["High"] } } },
  { scenario: "an unknown web model field", options: { webModel: { ...neon, level: "High" } } },
])("refuses $scenario before starting Aside", async ({ options }) => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `() => { process.exit(13); }`);
    expect(await runDriver(aside, "fixture", true, options)).toEqual({ raw: "", error: "browser_driver_failed", code: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  { scenario: "a mode ID that is not one", models: [{ id: "zz", label: "Neon" }] },
  { scenario: "a blank thinking level", models: [{ ...neon, thinking: ["Low", ""] }] },
  { scenario: "a single thinking level", models: [{ ...neon, thinking: "Low" }] },
  { scenario: "an unknown mode field", models: [{ ...neon, selected: "Low" }] },
])("refuses a listed mode the reply frame does not describe for $scenario", async ({ models }) => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const frame = "GEMINATION_REPLY/1 " + JSON.stringify({ text: "answer", models });
    const aside = await makeMockAside(dir, `(code, profile, call) => ({ content: [{ type: "text", text: call === 2 ? ${JSON.stringify(frame)} : "GEMINATION_SUBMIT/1 1" }] })`);
    expect(await runDriver(aside, "fixture", true, { listModels: true })).toEqual({ raw: "", error: "navigations=1\nbrowser_driver_failed", code: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
