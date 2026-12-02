import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import { makeMockCli } from "./helpers/mock-cli.ts";

const email = "owner@example.org";
const pagePath = join(import.meta.dir, "../src/aside-page.js");
const pageScript = new Script("(async () => {\n" + readFileSync(pagePath, "utf8") + "\n})()");

type PageState = Record<string, unknown> & { gemination?: { submit(): Promise<void>; finish(): Promise<void> } };

// Runs the page program and its phases as the driver's REPL calls do.
async function runPage(state: PageState): Promise<void> {
  await pageScript.runInNewContext(state);
  await state.gemination!.submit();
  await state.gemination!.finish();
}

const cases = [
  { scenario: "account absent", accounts: [], visible: [], fills: 0, tabs: 0, error: "account_unavailable" },
  { scenario: "ambiguous signed-in account", accounts: [email, email], visible: [], fills: 0, tabs: 0, error: "account_unavailable" },
  { scenario: "another account on first paint", accounts: [email], visible: ["other@example.org"], fills: 0, tabs: 1, error: "account_mismatch" },
  { scenario: "account switches after filling", accounts: [email], visible: [email, "other@example.org"], fills: 1, tabs: 1, error: "account_mismatch" },
  { scenario: "account switches while generating", accounts: [email], visible: [email, email, "other@example.org"], fills: 1, submissions: 1, tabs: 1, error: "account_mismatch" },
];

test.each(cases)("fails closed when $scenario", async ({ accounts, visible, fills, submissions = 0, tabs, error }) => {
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
        locator: () => ({ waitFor: () => {}, count: () => 0, getAttribute: () => "Google Account: Example (" + visible[checks++] + ")" }),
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
  { stage: "in the reply start window", sentAt: 0 },
  // Too little budget remains for a resend, so the page waits with beforeDeadline.
  { stage: "for the rest of the reply", sentAt: 50_000 },
])("reports google_sorry when the chat turns into Google's unusual-traffic page while waiting $stage", async ({ sentAt }) => {
  let now = 0;
  let closed = 0;
  const browserState: PageState = {
    URL,
    Date: { now: () => now },
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      let sent = false;
      return {
        url: () => sent ? sorryPage : url,
        locator: (selector: string) => ({
          waitFor: ({ timeout }: { timeout: number }) => {
            if (sent && selector.includes("copy-button")) {
              throw new Error(`locator.waitFor: timed out after ${timeout}ms waiting for Locator@${selector} to be visible`);
            }
          },
          count: () => 0,
          getAttribute: () => "Google Account: Example (" + email + ")",
        }),
        getByRole: () => ({ waitFor: () => {}, fill: () => {}, press: () => { sent = true; now = sentAt; } }),
      };
    },
    closeTab: () => { closed++; },
  };

  await expect(runPage(browserState)).rejects.toThrow("google_sorry");
  expect(closed).toBe(1);
});

test("reports a reply that starts but does not finish in time as browser_timeout", async () => {
  let closed = 0;
  const timeouts: number[] = [];
  const browserState: PageState = {
    URL,
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      let sent = false;
      return {
        url: () => url,
        locator: (selector: string) => ({
          waitFor: ({ timeout }: { timeout: number }) => {
            if (!selector.includes("copy-button")) return;
            timeouts.push(timeout);
            // The message Aside's locator.waitFor raises when it times out.
            throw new Error(`locator.waitFor: timed out after ${timeout}ms waiting for Locator@${selector} to be visible`);
          },
          // Once sent, the reply has started, so the page waits for it instead of resending.
          count: () => Number(sent && selector === "model-response"),
          getAttribute: () => "Google Account: Example (" + email + ")",
        }),
        getByRole: () => ({ waitFor: () => {}, fill: () => {}, press: () => { sent = true; } }),
      };
    },
    closeTab: () => { closed++; },
  };

  await expect(runPage(browserState)).rejects.toThrow("browser_timeout");
  expect(closed).toBe(1);
  expect(timeouts).toHaveLength(2);
  expect(timeouts[0]).toBe(25_000);
  expect(timeouts[1]).toBeGreaterThan(0);
  expect(timeouts[1]).toBeLessThanOrEqual(110_000);
});

test.each(["waitFor", "getAttribute"])("reports a final account %s past the reply deadline as browser_timeout", async step => {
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
    closeTab: () => { closed++; },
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
  await browserState.gemination!.submit();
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

test("resends once in a new chat when Gemini never starts replying", async () => {
  const opened: string[] = [];
  const closed: string[] = [];
  const output: string[] = [];
  const browserState: PageState = {
    URL,
    request: { email, prompt: "fixture" },
    console: { log: (line: string) => output.push(line) },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      const id = "tab-" + (opened.length + 1);
      let sent = false;
      opened.push(id);
      return {
        id,
        url: () => url,
        locator: (selector: string) => ({
          waitFor: ({ timeout }: { timeout: number }) => {
            // The first chat never shows a reply; the second answers at once.
            if (id === "tab-1" && selector.includes("copy-button")) {
              throw new Error(`locator.waitFor: timed out after ${timeout}ms waiting for Locator@${selector} to be visible`);
            }
          },
          count: () => Number(sent && id !== "tab-1" && (selector === "model-response" || selector.endsWith(".markdown"))),
          nth: () => ({ evaluate: () => ({ href: url, label: "Google Account: Example (" + email + ")", text: "answer from " + id }) }),
          getAttribute: () => "Google Account: Example (" + email + ")",
        }),
        getByRole: () => ({ waitFor: () => {}, fill: () => {}, press: () => { sent = true; } }),
      };
    },
    closeTab: (tab: { id: string }) => { closed.push(tab.id); },
  };

  await pageScript.runInNewContext(browserState);
  await browserState.gemination!.submit();
  await browserState.gemination!.finish();
  const frames = () => output.filter(line => line.startsWith("GEMINATION_"));
  expect({ frames: frames(), opened, closed }).toEqual({ frames: ["GEMINATION_RESEND/1"], opened: ["tab-1"], closed: [] });

  output.length = 0;
  await browserState.gemination!.submit();
  await browserState.gemination!.finish();
  expect(frames()).toEqual(['GEMINATION_REPLY/1 {"text":"answer from tab-2"}']);
  expect({ opened, closed }).toEqual({ opened: ["tab-1", "tab-2"], closed: ["tab-1", "tab-2"] });
});

test("stops resending after the third attempt and reports browser_timeout", async () => {
  let opened = 0;
  let closed = 0;
  const frames: string[] = [];
  const browserState: PageState = {
    URL,
    request: { email, prompt: "fixture" },
    console: { log: (line: string) => { if (line.startsWith("GEMINATION_")) frames.push(line); } },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      opened++;
      return {
        url: () => url,
        locator: (selector: string) => ({
          // No chat ever starts replying.
          waitFor: ({ timeout }: { timeout: number }) => {
            if (selector === "model-response" || selector.includes("copy-button")) {
              throw new Error(`locator.waitFor: timed out after ${timeout}ms waiting for Locator@${selector} to be visible`);
            }
          },
          count: () => 0,
          evaluate: () => ({}),
          getAttribute: () => "Google Account: Example (" + email + ")",
        }),
        getByRole: () => ({ waitFor: () => {}, fill: () => {}, press: () => {} }),
      };
    },
    closeTab: () => { closed++; },
  };

  await pageScript.runInNewContext(browserState);
  for (let resend = 0; resend < 2; resend++) {
    await browserState.gemination!.submit();
    await browserState.gemination!.finish();
  }
  await browserState.gemination!.submit();
  await expect(browserState.gemination!.finish()).rejects.toThrow("browser_timeout");
  expect({ frames, opened, closed }).toEqual({ frames: ["GEMINATION_RESEND/1", "GEMINATION_RESEND/1"], opened: 3, closed: 3 });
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

async function runDriver(aside: string, prompt: string) {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/aside-driver.ts")], {
    stdin: new Blob([JSON.stringify({ prompt })]), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, GEMINATION_ASIDE_BIN: aside, GEMINATION_ASIDE_PROFILE: "profile-a", GEMINATION_GOOGLE_ACCOUNT: email, GEMINATION_PROVIDER_ADMIN_TOKEN: "private-fixture", API_KEY: "private-fixture" },
  });
  const [raw, error, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { raw, error: error.trim(), code };
}

test("writes only the verified return frame and sends quoted prompt data over stdin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  const prompt = 'Here are quotes, Unicode and a newline: "안녕"\n$HOME';
  try {
    // The first call declares the request and submits it; the second waits and reads the reply.
    const aside = await makeMockAside(dir, `(() => {
      let data;
      return (code, profile, call) => {
        const text = (value) => ({ content: [{ type: "text", text: value }] });
        if (profile !== "profile-a") return { content: [{ type: "text", text: "Error: Error: wrong_profile" }], isError: true };
        if (call === 0 && code.startsWith("const request = ") && code.endsWith("\\nawait gemination.submit();")) {
          const line = code.split("\\n", 1)[0];
          data = JSON.parse(line.slice("const request = ".length, -1));
          return text("");
        }
        if (call === 1 && code === "await gemination.finish();") {
          return text("driver-log\\nGEMINATION_REPLY/1 " + JSON.stringify({ text: data.email + "\\n" + data.prompt }) + "\\ncleanup");
        }
        return { content: [{ type: "text", text: "Error: Error: unexpected_call" }], isError: true };
      };
    })()`);
    const result = await runDriver(aside, prompt);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.raw)).toEqual({ text: email + "\n" + prompt });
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
      const expected = [/\\nawait gemination\\.submit\\(\\);$/, /^await gemination\\.finish\\(\\);$/, /^await gemination\\.submit\\(\\);$/, /^await gemination\\.finish\\(\\);$/];
      if (!expected[call]?.test(code)) return { content: [{ type: "text", text: "Error: Error: unexpected_call" }], isError: true };
      if (call === 1) return text("GEMINATION_RESEND/1");
      if (call === 3) return text('GEMINATION_REPLY/1 {"text":"second chat"}');
      return text("");
    }`);
    const result = await runDriver(aside, "fixture");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.raw)).toEqual({ text: "second chat" });
    expect(result.error).toBe("navigations=2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exits 124 when the browser reply times out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    // Aside reports the page's error as the first text of an error result.
    const aside = await makeMockAside(dir, `(code, profile, call) => call === 0
      ? { content: [{ type: "text", text: "" }] }
      : { content: [{ type: "text", text: "Error: Error: browser_timeout\\n    at <eval> (repl.js:1:1)" }, { type: "text", text: "opened" }], isError: true }`);
    expect(await runDriver(aside, "fixture")).toEqual({ raw: "", error: "navigations=1\nbrowser_timeout", code: 124 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exits 75 when Google shows its unusual-traffic page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `() => ({ content: [{ type: "text", text: "Error: Error: google_sorry\\n    at <eval> (repl.js:1:1)" }], isError: true })`);
    expect(await runDriver(aside, "fixture")).toEqual({ raw: "", error: "navigations=1\ngoogle_sorry", code: 75 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
