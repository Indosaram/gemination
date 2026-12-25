import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Script } from "node:vm";
import { readAsideProgram } from "../src/aside-program.ts";
import { accountReaderSource } from "../src/gemini-account.ts";
import { account, automatic, chatRoot, exchange, FixtureBrowser, longPrompt, otherMode, SnapshotChat } from "./helpers/snapshot-chat.ts";

const nonce = "gm-5a50f5b153b44e289929b7a3658ae881";
const prompt = `Name the color.\n\nKeep  the spacing.\nRequest nonce: ${nonce}`;
const previous = "The earlier answer.";
const program = new Script(`(async () => {${readAsideProgram()}\n})()`);
type Api = { prepare(verifiedHistory?: boolean): Promise<boolean>; submit(cooldown: boolean): Promise<boolean>; finish(): Promise<void>; cancel(): Promise<void> };

async function open(browser: FixtureBrowser, options: {
  readonly saved?: boolean; readonly mode?: string; readonly prompt?: string;
  readonly webModel?: { readonly id: string; readonly label: string; readonly thinking?: string };
} = {}) {
  const frames: string[] = [];
  const context: { gemination?: Api } & Record<string, unknown> = {
    URL, setTimeout, clearTimeout, request: {
      email: account, prompt: options.prompt ?? prompt, turnNonce: nonce, includeConversation: true, allowResend: true,
      defaultModeId: options.mode, webModel: options.webModel, driverDeadline: Date.now() + 115_000,
      continuation: options.saved ? { id: "saved", turns: 1, replyHash: createHash("sha256").update(previous).digest("hex") } : undefined,
    },
    console: { log: (line: string) => frames.push(line) }, googleAccounts: { list: () => [{ email: account, accountId: 1 }] },
    openTab: (url: string) => browser.open(url), closeTab: (tab: SnapshotChat) => browser.closed.push(tab),
    snapshot: (tab: SnapshotChat, options: { readonly selector?: string }) => tab.snapshot(options),
  };
  await program.runInNewContext(context);
  if (!context.gemination) throw new Error("page program unavailable");
  return { api: context.gemination, frames };
}

async function dispatch(api: Api) {
  expect(await api.submit(false)).toBe(false); // readiness requires another host cooldown check
  expect(await api.submit(false)).toBe(true);
}

const replies = (frames: string[]) => frames.filter(line => line.startsWith("GEMINATION_REPLY/1 "));

for (const loss of ["click acknowledgement", "chat ID", "assigned destination"] as const) {
  test(`protected Send never opens a replacement after losing its ${loss}`, async () => {
    const browser = new FixtureBrowser();
    browser.lostClick = loss === "click acknowledgement";
    browser.neverAssigned = loss === "chat ID";
    if (loss === "assigned destination") browser.nextHref = chatRoot + "/different";
    const { api, frames } = await open(browser);
    expect(await api.prepare()).toBe(true);
    expect(await api.submit(false)).toBe(false);
    await expect(api.submit(false)).rejects.toThrow("aside_scripts_blocked");
    await expect(api.prepare()).rejects.toThrow("aside_scripts_blocked");
    expect({ sends: browser.sends, tabs: browser.opened.length, closed: browser.closed.length, denied: browser.denials })
      .toEqual({ sends: [prompt], tabs: 1, closed: 1, denied: 1 });
    expect(frames).not.toContain("GEMINATION_RESEND/1");
    expect(replies(frames)).toEqual([]);
  });
}

test("protected continuation refuses a regenerated previous response before filling or sending", async () => {
  const browser = new FixtureBrowser();
  browser.previous = exchange("Previously asked", `<p>${previous}</p>`);
  const { api, frames } = await open(browser, { saved: true });
  expect(await api.prepare()).toBe(false);
  expect(frames).toContain("GEMINATION_HISTORY/1 " + JSON.stringify(previous));
  const saved = browser.opened[1];
  saved.locator("model-response .markdown p").one().textContent = "Regenerated instead.";
  // The host verified the first read before Gemini changed the response.
  await expect(api.prepare(true)).rejects.toThrow("conversation_mismatch");
  expect({ sends: browser.sends, fills: browser.fills, closed: browser.closed.length }).toEqual({ sends: [], fills: [], closed: 2 });
});

test("protected continuation with unchanged history stays at its saved URL", async () => {
  const browser = new FixtureBrowser();
  browser.previous = exchange("Previously asked", `<p>${previous}</p>`);
  const { api, frames } = await open(browser, { saved: true });
  expect(await api.prepare()).toBe(false);
  expect(frames).toContain("GEMINATION_HISTORY/1 " + JSON.stringify(previous));
  expect(await api.prepare(true)).toBe(true);
  await dispatch(api);
  await api.finish();
  expect(browser.sends).toEqual([prompt]);
  expect(replies(frames)).toEqual(['GEMINATION_REPLY/1 {"text":"Done.","conversation":{"id":"saved","turns":2}}']);
});

for (const change of ["a later question", "a truncated question preview", "extra text beside the matching lines", "a different chat", "a duplicated nonce", "a nonce only in the answer"] as const) {
  test(`protected reply refuses ${change} after confirming the send`, async () => {
    const browser = new FixtureBrowser();
    const long = prompt + "\n" + "line of the submitted question. ".repeat(100);
    const { api, frames } = await open(browser, { prompt: long });
    expect(await api.prepare()).toBe(true);
    await dispatch(api);
    const [tab] = browser.opened;
    if (change === "a later question") tab.locator("main").one().insertAdjacentHTML("beforeend", exchange("Another question", "<p>Unrelated.</p>"));
    if (change === "a duplicated nonce") tab.locator("main").one().insertAdjacentHTML("afterbegin", exchange(nonce, "<p>Earlier.</p>"));
    if (change === "a truncated question preview") tab.locator(".query-text").one().textContent = `${prompt}…`;
    if (change === "extra text beside the matching lines") tab.locator(".query-text").one().append("unsubmitted suffix");
    if (change === "a different chat") tab.href = chatRoot + "/other"; // identical prompt, nonce, and answer
    if (change === "a nonce only in the answer") {
      tab.locator(".query-text").one().textContent = "Another question";
      tab.locator(".markdown").one().textContent = `The supplied nonce was ${nonce}.`;
    }
    await expect(api.finish()).rejects.toThrow("aside_scripts_blocked");
    expect(browser.sends).toEqual([long]);
    expect(replies(frames)).toEqual([]);
  });
}

test("protected reply preserves quoted nonce, nested blocks, and the top-level multiline JSON separately", async () => {
  const browser = new FixtureBrowser();
  const json = `{\n  "nonce": "${nonce}",\n  "name": "lookup",\n  "arguments": {"query": "blue\\nsky"}\n}`;
  browser.body = `<p>Identifier: ${nonce}.</p><blockquote><pre><code>${json}</code></pre></blockquote>` +
    `<ul><li><pre><code>${json}</code></pre></li></ul><response-element><code-block><pre><code><span>${json}</span></code></pre></code-block></response-element>`;
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  const [frame] = replies(frames);
  const { text, conversation } = JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length));
  expect(text.split("\n").filter((line: string) => line === "```")).toEqual(["```", "```"]);
  expect(text).toContain(`Identifier: ${nonce}.`);
  expect(text).toContain("> ```\n> {\n");
  expect(text).toContain("- ```\n    {\n");
  expect(text.endsWith("```\n" + json + "\n```")).toBe(true);
  expect(conversation).toEqual({ id: "posted", turns: 1 });
  expect(browser.sends).toEqual([prompt]);
});

test("protected reply renders inline code and links like the ordinary renderer", async () => {
  const browser = new FixtureBrowser();
  browser.body = '<p>Run <code>uv tool install</code> now, then open <response-element><link-block>' +
    '<a href="https://example.org/a?b=1&amp;c=2" target="_blank" externallink="">the guide</a><mat-icon aria-hidden="true">open_in_new</mat-icon>' +
    '</link-block></response-element>.</p><h3>Escape <code>a&lt;b &amp; c</code> <b>first</b></h3>';
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  const [frame] = replies(frames);
  expect(JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length)).text)
    .toBe("Run `uv tool install` now, then open [the guide](https://example.org/a?b=1&c=2).\n\n\n\nEscape `a<b & c` first");
});

test("protected reply never turns fence characters in inline code into a top-level fence", async () => {
  const browser = new FixtureBrowser();
  const call = `{"nonce": "${nonce}", "name": "lookup", "arguments": {}}`;
  browser.body = "<p><code>```</code> opens a fence.</p>" + `<p>Write <code>~~~\n${call}\n~~~</code> as text.</p>`;
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  const [frame] = replies(frames);
  const { text } = JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length));
  expect(text).toBe("\\````` opens a fence.\n\n\n\nWrite `~~~\n" + call + "\n\\~~~` as text.");
  expect(text.split("\n").filter((line: string) => /^ {0,3}(?:`{3}|~{3})/.test(line))).toEqual([]);
});

for (const [shape, body] of [
  ["an image", '<p>See <img alt="chart"> here.</p>'],
  ["a link without an address", "<p><a>Nowhere</a> to go.</p>"],
  ["a button", "<p><button>Copy</button> this.</p>"],
  ["an aria-hidden element other than an icon", '<p><span aria-hidden="true">Hidden</span> text.</p>'],
  ["an icon holding other elements", '<p><mat-icon aria-hidden="true"><span>info</span></mat-icon> text.</p>'],
  ["text hidden by style", '<p>Shown <span style="display: none">and hidden</span> text.</p>'],
  ["an inert element", '<p>Shown <span inert="">and inert</span> text.</p>'],
] as const) {
  test(`protected reply refuses a paragraph with ${shape}`, async () => {
    const browser = new FixtureBrowser();
    browser.body = body;
    const { api, frames } = await open(browser);
    expect(await api.prepare()).toBe(true);
    await dispatch(api);
    await expect(api.finish()).rejects.toThrow("aside_scripts_blocked");
    expect(replies(frames)).toEqual([]);
  });
}

for (const [shape, hidden] of [
  ["hidden by style", '<span style="display: none">extra</span>'],
  ["in a zero-width box", '<span style="width: 0">extra</span>'],
] as const) {
  test(`protected reply refuses a code block with text ${shape}`, async () => {
    const browser = new FixtureBrowser();
    browser.body = `<response-element><code-block><pre><code><span>{"nonce": "${nonce}"}</span>${hidden}</code></pre></code-block></response-element>`;
    const { api, frames } = await open(browser);
    expect(await api.prepare()).toBe(true);
    await dispatch(api);
    await expect(api.finish()).rejects.toThrow("aside_scripts_blocked");
    expect(replies(frames)).toEqual([]);
  });
}

test("protected reply waits until Gemini marks the response complete", async () => {
  const browser = new FixtureBrowser();
  browser.afterClick = tab => tab.locator(".response-footer").one().classList.remove("complete");
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await expect(api.finish()).rejects.toThrow("browser_timeout");
  expect(replies(frames)).toEqual([]);
});

// Gemini folds this question on screen, as it does any question over four lines.
const sixLines = `Read notes.txt.\nThen edit it.\n\nKeep  the spacing.\nReply briefly.\nRequest nonce: ${nonce}`;

test("protected Send accepts a folded question whose lines all match, without expanding it", async () => {
  const browser = new FixtureBrowser();
  const { api, frames } = await open(browser, { prompt: sixLines });
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  expect(browser.opened[0].locator('user-query button[aria-label="Expand"]').count()).toBe(1);
  expect(browser.sends).toEqual([sixLines]);
  expect(replies(frames)).toEqual(['GEMINATION_REPLY/1 {"text":"Done.","conversation":{"id":"posted","turns":1}}']);
});

for (const [change, edit] of [
  ["a missing line", (rows: Element[]) => rows[3]?.remove()],
  ["a different line", (rows: Element[]) => rows[4]?.replaceChildren("Reply at length.")],
] as const) {
  test(`protected Send refuses a folded question with ${change}`, async () => {
    const browser = new FixtureBrowser();
    browser.afterClick = tab => edit(Array.from(tab.document.querySelectorAll(".query-text-line")));
    const { api, frames } = await open(browser, { prompt: sixLines });
    expect(await api.prepare()).toBe(true);
    expect(await api.submit(false)).toBe(false);
    await expect(api.submit(false)).rejects.toThrow("aside_scripts_blocked");
    expect(browser.sends).toEqual([sixLines]);
    expect(replies(frames)).toEqual([]);
  });
}

// Aside 2.26.1208's fill typed the last character where Quill had left the
// caret, short of the end. The request that failed had 24,574 characters on
// 373 lines; a draft left in the composer must not survive either.
for (const { shape, text, caretBack, staleDraft } of [
  { shape: "a folded question", text: sixLines, caretBack: 20, staleDraft: "" },
  { shape: "a 24,574-character, 373-line question", text: longPrompt(`Request nonce: ${nonce}`), caretBack: 368, staleDraft: "" },
  { shape: "a folded question over an earlier draft", text: sixLines, caretBack: 20, staleDraft: "An earlier draft.\n\nIt has two lines." },
]) {
  test(`protected Send enters ${shape} whole when Aside's fill would type its last character short of the end`, async () => {
    const browser = new FixtureBrowser();
    browser.twoStepFill = { caretBack };
    browser.staleDraft = staleDraft;
    const { api, frames } = await open(browser, { prompt: text });
    expect(await api.prepare()).toBe(true);
    await dispatch(api);
    await api.finish();
    expect(browser.sends).toEqual([text]);
    expect(replies(frames)).toEqual(['GEMINATION_REPLY/1 {"text":"Done.","conversation":{"id":"posted","turns":1}}']);
  });
}

test("protected Send fails after a same-tab chat change during the click, even with the complete question still shown", async () => {
  const browser = new FixtureBrowser();
  browser.afterClick = tab => { tab.href = chatRoot + "/another-chat"; };
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  expect(await api.submit(false)).toBe(false);
  await expect(api.submit(false)).rejects.toThrow("aside_scripts_blocked");
  expect(browser.sends).toEqual([prompt]);
  expect(replies(frames)).toEqual([]);
});

for (const [shape, change] of [
  ["a screen-reader label after the question lines", (content: Element, label: Element) => content.append(label)],
  ["a second screen-reader label", (content: Element, label: Element) => content.prepend(label.cloneNode(true))],
  ["an empty element beside the labelled question lines", (content: Element) => content.append(content.ownerDocument.createElement("span"))],
  ["an empty screen-reader label after the question lines", (content: Element, label: Element) => { label.replaceChildren(); content.append(label); }],
] as const) {
  test(`protected Send refuses ${shape}`, async () => {
    const browser = new FixtureBrowser();
    browser.afterClick = tab => {
      const content = tab.locator(".query-text").one();
      change(content, tab.locator(".query-text > .cdk-visually-hidden").one());
    };
    const { api, frames } = await open(browser);
    expect(await api.prepare()).toBe(true);
    expect(await api.submit(false)).toBe(false);
    await expect(api.submit(false)).rejects.toThrow("aside_scripts_blocked");
    expect(browser.sends).toEqual([prompt]);
    expect(replies(frames)).toEqual([]);
  });
}

test("protected Send accepts a question without Gemini's screen-reader label", async () => {
  const browser = new FixtureBrowser();
  browser.afterClick = tab => tab.locator(".query-text > .cdk-visually-hidden").one().remove();
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  expect(browser.sends).toEqual([prompt]);
  expect(replies(frames)).toEqual(['GEMINATION_REPLY/1 {"text":"Done.","conversation":{"id":"posted","turns":1}}']);
});

test("protected reply does not promote a nested Markdown root inside a quotation", async () => {
  const browser = new FixtureBrowser();
  browser.body = '<blockquote><div class="markdown"><pre><code>quoted text</code></pre></div></blockquote>';
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await expect(api.finish()).rejects.toThrow("aside_scripts_blocked");
  expect(replies(frames)).toEqual([]);
});

test("protected named mode is changed and restored on a fresh checked root, not in the submitted chat", async () => {
  const browser = new FixtureBrowser();
  const { api, frames } = await open(browser, { mode: otherMode });
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  expect(replies(frames)).toHaveLength(1);
  expect(browser.choices).toEqual([otherMode, automatic]);
  expect(browser.opened.map(tab => tab.href)).toEqual([chatRoot + "/posted", chatRoot]);
  expect(browser.closed).toHaveLength(2);
  expect(frames).toContain('GEMINATION_RESTORED/1 {"mode":"' + automatic + '","level":null,"levelsRead":true}');
});

test.each(["the request owns its picker", "another sign-in is required"] as const)("protected cancellation after a mode and level override when %s", async state => {
  const browser = new FixtureBrowser();
  const thinking = { mode: otherMode, labels: ["Low", "High"], selected: "Low" };
  browser.thinking = thinking;
  const { api } = await open(browser, { webModel: { id: otherMode, label: "Other", thinking: "High" } });
  expect(await api.prepare()).toBe(true);
  expect([browser.selected, thinking.selected]).toEqual([otherMode, "High"]);
  const signIn = state === "another sign-in is required";
  if (signIn) browser.opened[0].document.body.insertAdjacentHTML("beforeend", '<input type="password">');

  await Promise.all([api.cancel(), api.cancel()]);

  expect([browser.selected, thinking.selected]).toEqual(signIn ? [otherMode, "High"] : [automatic, "Low"]);
  expect(browser.choices).toEqual(signIn ? [otherMode] : [otherMode, automatic]);
  expect(browser.sends).toEqual([]);
  expect(browser.closed).toEqual(browser.opened);
});

test("protected cancellation at the history check restores the mode displaced by the saved chat", async () => {
  const browser = new FixtureBrowser();
  browser.savedMode = otherMode;
  browser.previous = exchange("Previously asked", "<p>A different answer.</p>");
  const { api, frames } = await open(browser, { saved: true });
  expect(await api.prepare()).toBe(false);
  expect(frames).toContain('GEMINATION_HISTORY/1 "A different answer."');
  expect(browser.selected).toBe(otherMode);

  await api.cancel(); // The host rejected the saved answer's digest.

  expect(browser.choices).toEqual([automatic]);
  expect(browser.fills).toEqual([]);
  expect(browser.sends).toEqual([]);
  expect(browser.closed).toEqual(browser.opened);
});

test("protected cancellation stops an ordinary picker selection already waiting on its ref", async () => {
  const browser = new FixtureBrowser();
  const { api } = await open(browser, { mode: otherMode });
  let cleanup: Promise<void> | undefined;
  browser.afterSnapshot = roots => {
    if (roots.length === 1 && roots[0].getAttribute("data-mode-id") === otherMode) {
      browser.afterSnapshot = undefined;
      cleanup = api.cancel();
    }
  };

  await expect(api.prepare()).rejects.toThrow("browser_cancelled");
  expect(cleanup).toBeDefined();
  await cleanup;

  expect(browser.choices).toEqual([]);
  expect(browser.fills).toEqual([]);
  expect(browser.sends).toEqual([]);
});

function withAccountBar(browser: FixtureBrowser, email: string, sidebar: "hidden" | "visible" | "absent") {
  const opened = browser.open.bind(browser);
  browser.open = url => {
    const tab = opened(url);
    const link = tab.document.querySelector("a.mavatar-footer-left")!;
    link.insertAdjacentHTML("beforebegin", `<div id="gb"><a role="button"
      href="https://accounts.google.com/SignOutOptions?hl=ko"
      aria-label="Google 계정: Tester (${email}), Google 멤버십"></a></div>`);
    if (sidebar === "hidden") link.setAttribute("hidden", "");
    if (sidebar === "absent") link.remove();
    return tab;
  };
}

for (const sidebar of ["hidden", "absent", "visible"] as const) {
  test(`protected Gemini verifies the Google bar with the sidebar ${sidebar}`, async () => {
    const browser = new FixtureBrowser();
    withAccountBar(browser, account, sidebar);
    const { api, frames } = await open(browser);
    expect(await api.prepare()).toBe(true);
    await dispatch(api);
    await api.finish();
    expect(browser.sends).toEqual([prompt]);
    expect(replies(frames)).toHaveLength(1);
  });
}

function withAccountLink(browser: FixtureBrowser, attributes: string, showBar = false) {
  const opened = browser.open.bind(browser);
  browser.open = url => {
    const tab = opened(url);
    tab.document.querySelector("a.mavatar-footer-left")!.outerHTML =
      `<div id="gb" ${showBar ? "" : "hidden"}><a role="button" href="https://accounts.google.com/SignOutOptions" aria-label="Other (other@example.org)"></a></div>
       <a href="https://accounts.google.com/SignOutOptions?hl=ko" ${attributes}>Account</a>
       <span id="account-name">Google 계정: Tester (${account})</span>`;
    return tab;
  };
}

test.each([
  `aria-label="Google Account: Tester (${account}), Google Membership"`,
  'aria-labelledby="account-name"',
])("a plain account menu link verifies the protected turn with %s", async attributes => {
  const browser = new FixtureBrowser();
  withAccountLink(browser, attributes);
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  expect(browser.sends).toEqual([prompt]);
  expect(replies(frames)).toHaveLength(1);
});

test("switching the plain account link after entry blocks Send", async () => {
  const browser = new FixtureBrowser();
  withAccountLink(browser, 'aria-labelledby="account-name"');
  const { api } = await open(browser);
  expect(await api.prepare()).toBe(true);
  browser.opened[0]!.document.getElementById("account-name")!.textContent = "Other (other@example.org)";
  await expect(api.submit(false)).rejects.toThrow("account_mismatch");
  expect(browser.sends).toEqual([]);
});

test("a plain account link cannot override a different visible Google bar", async () => {
  const browser = new FixtureBrowser();
  withAccountLink(browser, 'aria-labelledby="account-name"', true);
  const { api } = await open(browser);
  await expect(api.prepare()).rejects.toThrow("account_mismatch");
  expect(browser.fills).toEqual([]);
  expect(browser.sends).toEqual([]);
});

test("the document reader ignores lookalike, hidden and in-chat account links", () => {
  const browser = new FixtureBrowser();
  const { document } = browser.open(chatRoot);
  const link = `<a href="https://accounts.google.com/SignOutOptions" aria-label="Google Account (${account})">Account</a>`;
  const reader = new Script(`(${accountReaderSource})(document)`);
  for (const markup of [
    link.replace("SignOutOptions", "SignOutOptionsFake"), link.replace(".com/", ".com.example.org/"),
    `<model-response>${link}</model-response>`, `<user-query>${link}</user-query>`,
    `<rich-textarea>${link}</rich-textarea>`, `<div aria-hidden="true">${link}</div>`,
    link + link, link.replace("Google Account", "Other (other@example.org)"),
    link.replace("<a ", '<a aria-labelledby="tier" ') + '<span id="tier">Other (other@example.org), Premium</span>',
    `<div contenteditable="true">${link}</div>`, `<div inert>${link}</div>`,
    `<message-content>${link.replace("<a ", '<a class="mavatar-footer-left" ')}</message-content>`,
  ]) {
    document.body.innerHTML = markup;
    expect(reader.runInNewContext({ document })).toBeNull();
  }
  document.body.innerHTML = link;
  expect(reader.runInNewContext({ document })).toContain(account);
});

test("conflicting visible Google bar and sidebar accounts prevent entry", async () => {
  const browser = new FixtureBrowser();
  withAccountBar(browser, "other@example.org", "visible");
  const { api } = await open(browser);
  await expect(api.prepare()).rejects.toThrow("account_mismatch");
  expect(browser.fills).toEqual([]);
  expect(browser.sends).toEqual([]);
});

test("switching the Google bar after entry prevents Send even with a matching hidden sidebar", async () => {
  const browser = new FixtureBrowser();
  withAccountBar(browser, account, "hidden");
  const { api } = await open(browser);
  expect(await api.prepare()).toBe(true);
  browser.opened[0]!.document.querySelector("#gb a")!.setAttribute("aria-label", "Other (other@example.org)");
  await expect(api.submit(false)).rejects.toThrow("account_mismatch");
  expect(browser.sends).toEqual([]);
});

test.each(["", ", Google Membership"])("protected account labels must agree before entry with suffix '%s'", async suffix => {
  const browser = new FixtureBrowser();
  withAccountBar(browser, account, "absent");
  const opened = browser.open.bind(browser);
  browser.open = url => {
    const tab = opened(url);
    const link = tab.document.querySelector("#gb a")!;
    link.setAttribute("aria-labelledby", "active-user");
    link.insertAdjacentHTML("afterend", `<span id="active-user">Other (other@example.org)${suffix}</span>`);
    return tab;
  };
  const { api } = await open(browser);
  await expect(api.prepare()).rejects.toThrow("account_mismatch");
  expect(browser.fills).toEqual([]);
  expect(browser.sends).toEqual([]);
});

test("protected fresh chats do not send without a visible conversation list", async () => {
  const browser = new FixtureBrowser();
  withAccountBar(browser, account, "hidden");
  const { api } = await open(browser);
  expect(await api.prepare()).toBe(true);
  browser.opened[0]!.document.querySelector("conversations-list")!.setAttribute("hidden", "");
  expect(await api.submit(false)).toBe(false);
  await expect(api.submit(false)).rejects.toThrow("aside_scripts_blocked");
  expect(browser.sends).toEqual([]);
  expect(browser.closed).toEqual(browser.opened);
});

test("a hidden duplicate cannot mask a different visible account in the serialized document reader", () => {
  const browser = new FixtureBrowser();
  withAccountBar(browser, account, "hidden");
  const { document } = browser.open(chatRoot);
  const sidebar = document.querySelector("a.mavatar-footer-left")!;
  const duplicate = sidebar.cloneNode(true) as HTMLElement;
  duplicate.removeAttribute("hidden");
  sidebar.after(duplicate);
  for (const link of document.querySelectorAll("a")) {
    Object.defineProperty(link, "getClientRects", { value: () => link.hasAttribute("hidden") ? [] : [{ width: 40, height: 40 }] });
  }
  const reader = new Script(`(${accountReaderSource})(document)`);
  duplicate.setAttribute("aria-label", "Other (other@example.org)");
  expect(reader.runInNewContext({ document })).toBeNull();
  duplicate.setAttribute("aria-label", `Account (${account})`);
  sidebar.before(duplicate);
  expect(reader.runInNewContext({ document })).toContain(account);
});

test("protected path resolves aria-labelledby on a localized 'Google 계정' link", async () => {
  const browser = new FixtureBrowser();
  const opened = browser.open.bind(browser);
  browser.open = url => {
    const tab = opened(url);
    const link = tab.document.querySelector("a.mavatar-footer-left");
    if (!link) throw new Error("account link missing");
    link.setAttribute("aria-label", "Google 계정");
    link.setAttribute("aria-labelledby", "ogb-account ogb-tier");
    link.insertAdjacentHTML("afterend", `<span id="ogb-account">Google 계정: Tester (${account})</span><span id="ogb-tier">Ultra</span>`);
    return tab;
  };
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  expect(replies(frames)).toEqual([`GEMINATION_REPLY/1 {"text":"Done.","conversation":{"id":"posted","turns":1}}`]);
});

test("protected new-layout Send uses the form composer and reply reads only its settled body", async () => {
  const browser = new FixtureBrowser();
  browser.layout = "sections";
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  const [tab] = browser.opened;
  expect(tab.locator("input-area-v2, rich-textarea").count()).toBe(0);
  expect(tab.locator('form [data-test-id="prompt-input"][role="textbox"][contenteditable="true"]').count()).toBe(1);
  expect(tab.locator('[data-testid="chat-response-action-bar"]').count()).toBe(1);
  expect(browser.sends).toEqual([prompt]);
  expect(replies(frames)).toEqual(['GEMINATION_REPLY/1 {"text":"Done.","conversation":{"id":"posted","turns":1}}']);
});

test("protected new-layout reply reads direct text in the answer body", async () => {
  const browser = new FixtureBrowser();
  browser.layout = "sections";
  browser.body = "Done directly.";
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  expect(replies(frames)).toEqual(['GEMINATION_REPLY/1 {"text":"Done directly.","conversation":{"id":"posted","turns":1}}']);
});

test("protected new-layout reply renders the body strictly and excludes the action bar", async () => {
  const browser = new FixtureBrowser();
  browser.layout = "sections";
  browser.body = '<p>Run <code>uv tool install</code> now, then open <response-element><link-block>' +
    '<a href="https://example.org/a?b=1&amp;c=2" target="_blank" externallink="">the guide</a><mat-icon aria-hidden="true">open_in_new</mat-icon>' +
    '</link-block></response-element>.</p><h3>Escape <code>a&lt;b &amp; c</code> <b>first</b></h3>';
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  const [frame] = replies(frames);
  const { text, conversation } = JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length));
  expect(text).toBe("Run `uv tool install` now, then open [the guide](https://example.org/a?b=1&c=2).\n\n\n\nEscape `a<b & c` first");
  expect(conversation).toEqual({ id: "posted", turns: 1 });
});

test("protected new-layout reply never promotes fence characters in its body to a tool fence", async () => {
  const browser = new FixtureBrowser();
  browser.layout = "sections";
  const call = `{"nonce": "${nonce}", "name": "lookup", "arguments": {}}`;
  browser.body = "<p><code>```</code> opens a fence.</p>" + `<p>Write <code>~~~\n${call}\n~~~</code> as text.</p>`;
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  const [frame] = replies(frames);
  const { text } = JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length));
  expect(text).toBe("\\````` opens a fence.\n\n\n\nWrite `~~~\n" + call + "\n\\~~~` as text.");
  expect(text.split("\n").filter((line: string) => /^ {0,3}(?:`{3}|~{3})/.test(line))).toEqual([]);
});

test("protected new-layout reply reads Gemini's displayed error instead of timing out", async () => {
  const browser = new FixtureBrowser();
  browser.layout = "sections";
  const errorReply = "I encountered an error doing what you asked. Could you try again?";
  browser.body = `<p>${errorReply}</p>`;
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  expect(replies(frames)).toEqual([`GEMINATION_REPLY/1 ${JSON.stringify({ text: errorReply, conversation: { id: "posted", turns: 1 } })}`]);
});

test("protected new-layout reply waits until the section settles", async () => {
  const browser = new FixtureBrowser();
  browser.layout = "sections";
  browser.afterClick = tab => tab.locator('section[data-test-id="model-response"]').one().setAttribute("data-turn-status", "generating");
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await expect(api.finish()).rejects.toThrow("browser_timeout");
  expect(replies(frames)).toEqual([]);
});

for (const [shape, conceal] of [
  ["a nested second answer body", (body: Element, tab: SnapshotChat) => {
    const extra = tab.document.createElement("div");
    extra.setAttribute("data-model-response-turn-id", "second");
    extra.textContent = "Another answer.";
    body.append(extra);
  }],
  ["a hidden answer body", (body: Element, _tab: SnapshotChat) => body.setAttribute("style", "display: none")],
  ["a toolbar inside the answer body", (body: Element, tab: SnapshotChat) => {
    body.append(tab.locator('[data-testid="chat-response-action-bar"]').one());
  }],
] as const) {
  test(`protected new-layout reply refuses ${shape}`, async () => {
    const browser = new FixtureBrowser();
    browser.layout = "sections";
    browser.afterClick = tab => conceal(tab.locator("[data-model-response-turn-id]").one(), tab);
    const { api, frames } = await open(browser);
    expect(await api.prepare()).toBe(true);
    await dispatch(api);
    await expect(api.finish()).rejects.toThrow("aside_scripts_blocked");
    expect(replies(frames)).toEqual([]);
  });
}

test("protected new-layout reply refuses arbitrary markup inside the answer body", async () => {
  const browser = new FixtureBrowser();
  browser.layout = "sections";
  browser.body = "<p>See <button>Copy</button> here.</p>";
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await expect(api.finish()).rejects.toThrow("aside_scripts_blocked");
  expect(replies(frames)).toEqual([]);
});

for (const change of ["a later question", "a truncated question preview", "extra text beside the matching lines", "a different chat", "a duplicated nonce", "a nonce only in the answer"] as const) {
  test(`protected new-layout reply refuses ${change} after confirming the send`, async () => {
    const browser = new FixtureBrowser();
    browser.layout = "sections";
    const long = prompt + "\n" + "line of the submitted question. ".repeat(100);
    const { api, frames } = await open(browser, { prompt: long });
    expect(await api.prepare()).toBe(true);
    await dispatch(api);
    const [tab] = browser.opened;
    const query = 'section[data-test-id="user-query"]';
    if (change === "a later question") tab.locator("main").one().insertAdjacentHTML("beforeend", exchange("Another question", "<p>Unrelated.</p>", "sections"));
    if (change === "a duplicated nonce") tab.locator("main").one().insertAdjacentHTML("afterbegin", exchange(nonce, "<p>Earlier.</p>", "sections"));
    if (change === "a truncated question preview") tab.locator(query).one().textContent = `${long}…`;
    if (change === "extra text beside the matching lines") tab.locator(query).one().append("unsubmitted suffix");
    if (change === "a different chat") tab.href = chatRoot + "/other";
    if (change === "a nonce only in the answer") {
      tab.locator(query).one().textContent = "Another question";
      tab.locator("[data-model-response-turn-id] p").one().textContent = `The supplied nonce was ${nonce}.`;
    }
    await expect(api.finish()).rejects.toThrow("aside_scripts_blocked");
    expect(browser.sends).toEqual([long]);
    expect(replies(frames)).toEqual([]);
  });
}

for (const [change, edit] of [
  ["a missing line", (rows: Element[]) => rows[1]?.remove()],
  ["a different line", (rows: Element[]) => rows[4]?.replaceChildren("Reply at length.")],
] as const) {
  test(`protected new-layout Send refuses a multiline question with ${change}`, async () => {
    const browser = new FixtureBrowser();
    browser.layout = "sections";
    browser.afterClick = tab => edit(Array.from(tab.document.querySelectorAll('section[data-test-id="user-query"] > p')));
    const { api, frames } = await open(browser, { prompt: sixLines });
    expect(await api.prepare()).toBe(true);
    expect(await api.submit(false)).toBe(false);
    await expect(api.submit(false)).rejects.toThrow("aside_scripts_blocked");
    expect(browser.sends).toEqual([sixLines]);
    expect(replies(frames)).toEqual([]);
  });
}

test("protected new-layout continuation with unchanged history stays at its saved URL and sends the next turn", async () => {
  const browser = new FixtureBrowser();
  browser.layout = "sections";
  browser.previous = exchange("Previously asked", `<p>${previous}</p>`, "sections");
  const { api, frames } = await open(browser, { saved: true });
  expect(await api.prepare()).toBe(false);
  expect(frames).toContain("GEMINATION_HISTORY/1 " + JSON.stringify(previous));
  expect(await api.prepare(true)).toBe(true);
  await dispatch(api);
  await api.finish();
  expect(browser.sends).toEqual([prompt]);
  expect(browser.opened[1].locator('section[data-test-id="model-response"]').count()).toBe(2);
  expect(replies(frames)).toEqual(['GEMINATION_REPLY/1 {"text":"Done.","conversation":{"id":"saved","turns":2}}']);
});

test("protected new-layout continuation refuses a regenerated previous response before filling or sending", async () => {
  const browser = new FixtureBrowser();
  browser.layout = "sections";
  browser.previous = exchange("Previously asked", `<p>${previous}</p>`, "sections");
  const { api, frames } = await open(browser, { saved: true });
  expect(await api.prepare()).toBe(false);
  expect(frames).toContain("GEMINATION_HISTORY/1 " + JSON.stringify(previous));
  const saved = browser.opened[1];
  saved.locator("[data-model-response-turn-id] p").one().textContent = "Regenerated instead.";
  await expect(api.prepare(true)).rejects.toThrow("conversation_mismatch");
  expect({ sends: browser.sends, fills: browser.fills, closed: browser.closed.length }).toEqual({ sends: [], fills: [], closed: 2 });
});

test("protected new-layout form refuses a pre-existing draft before filling", async () => {
  const browser = new FixtureBrowser();
  browser.layout = "sections";
  browser.staleDraft = "An earlier draft.";
  const { api, frames } = await open(browser);
  await expect(api.prepare()).rejects.toThrow("conversation_mismatch");
  expect({ sends: browser.sends, fills: browser.fills, closed: browser.closed.length }).toEqual({ sends: [], fills: [], closed: 1 });
  expect(replies(frames)).toEqual([]);
});

for (const [shape, extra] of [
  ["editor", '<div data-test-id="prompt-input" role="textbox" contenteditable="true"><p><br></p></div>'],
  ["Send button", '<button data-test-id="send-button">Send</button>'],
] as const) {
  test(`protected new-layout form requires a unique ${shape}`, async () => {
    const browser = new FixtureBrowser();
    browser.layout = "sections";
    const { api } = await open(browser);
    expect(await api.prepare()).toBe(true);
    browser.opened[0].locator("form").one().insertAdjacentHTML("beforeend", extra);
    await expect(api.submit(false)).rejects.toThrow("aside_scripts_blocked");
    expect(browser.sends).toEqual([]);
  });
}

// The section prompt input and question can render multiline text with br
// elements, inline spans, or block line boxes instead of one element per line.
const escapeMarkup = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const brMarkup = (text: string, wrap: (line: string) => string = escapeMarkup) => text.split("\n").map(line => wrap(line)).join("<br>");
const blockMarkup = (text: string) => `<div>${text.split("\n").map(line => `<div>${escapeMarkup(line)}</div>`).join("")}</div>`;
const threeLines = `First line.\nKeep  the spacing.\nRequest nonce: ${nonce}`;
const lineMarkup = [
  ["bare text and BR elements", (text: string) => brMarkup(text)],
  ["inline spans and BR elements", (text: string) => brMarkup(text, line => `<span>${escapeMarkup(line)}</span>`)],
  ["one block with BR elements", (text: string) => `<p>${brMarkup(text)}</p>`],
  ["block line elements in one wrapper", (text: string) => blockMarkup(text)],
] as const;

for (const [shape, markup] of lineMarkup) {
  test(`protected new-layout Send accepts a prompt-input with ${shape}`, async () => {
    const browser = new FixtureBrowser();
    browser.layout = "sections";
    browser.afterFill = tab => { tab.locator('[data-test-id="prompt-input"]').one().innerHTML = markup(threeLines); };
    const { api, frames } = await open(browser, { prompt: threeLines });
    expect(await api.prepare()).toBe(true);
    await dispatch(api);
    await api.finish();
    expect(browser.sends).toEqual([threeLines]);
    expect(replies(frames)).toEqual(['GEMINATION_REPLY/1 {"text":"Done.","conversation":{"id":"posted","turns":1}}']);
  });
}

for (const [shape, markup] of lineMarkup) {
  test(`protected new-layout question accepts a question rendered with ${shape}`, async () => {
    const browser = new FixtureBrowser();
    browser.layout = "sections";
    browser.afterClick = tab => {
      tab.locator('section[data-test-id="user-query"]').one().innerHTML = markup(threeLines);
    };
    const { api, frames } = await open(browser, { prompt: threeLines });
    expect(await api.prepare()).toBe(true);
    await dispatch(api);
    await api.finish();
    expect(browser.sends).toEqual([threeLines]);
    expect(replies(frames)).toEqual(['GEMINATION_REPLY/1 {"text":"Done.","conversation":{"id":"posted","turns":1}}']);
  });
}

for (const [change, markup] of [
  ["a changed line", brMarkup(threeLines.replace("Keep  the spacing.", "Keep the spacing."))],
  ["a missing line", brMarkup(threeLines.replace(/^.*\n/, ""))],
  ["a lost line break", escapeMarkup(threeLines.replaceAll("\n", ""))],
  ["hidden extra text", brMarkup(threeLines) + '<span style="display: none">hidden</span>'],
  ["an extra empty element", brMarkup(threeLines) + "<span></span>"],
  ["a control", brMarkup(threeLines) + "<button>Send</button>"],
] as const) {
  test(`protected new-layout Send refuses prompt-input with ${change}`, async () => {
    const browser = new FixtureBrowser();
    browser.layout = "sections";
    browser.afterFill = tab => { tab.locator('[data-test-id="prompt-input"]').one().innerHTML = brMarkup(threeLines); };
    const { api, frames } = await open(browser, { prompt: threeLines });
    expect(await api.prepare()).toBe(true);
    browser.opened[0]!.locator('[data-test-id="prompt-input"]').one().innerHTML = markup;
    await expect(api.submit(false)).rejects.toThrow("aside_scripts_blocked");
    expect(browser.sends).toEqual([]);
    expect(replies(frames)).toEqual([]);
  });
}

for (const [change, markup] of [
  ["a changed line", brMarkup(threeLines.replace("Keep  the spacing.", "Keep the spacing."))],
  ["a missing line", brMarkup(threeLines.replace(/^.*\n/, ""))],
  ["a lost line break", escapeMarkup(threeLines.replaceAll("\n", ""))],
  ["hidden extra text", brMarkup(threeLines) + '<span style="display: none">hidden</span>'],
  ["an extra empty element", brMarkup(threeLines) + "<span></span>"],
  ["a changed block line", blockMarkup(threeLines.replace("Keep  the spacing.", "Keep the spacing."))],
] as const) {
  test(`protected new-layout Send refuses a question with ${change}`, async () => {
    const browser = new FixtureBrowser();
    browser.layout = "sections";
    browser.afterClick = tab => { tab.locator('section[data-test-id="user-query"]').one().innerHTML = markup; };
    const { api, frames } = await open(browser, { prompt: threeLines });
    expect(await api.prepare()).toBe(true);
    expect(await api.submit(false)).toBe(false);
    await expect(api.submit(false)).rejects.toThrow("aside_scripts_blocked");
    expect(browser.sends).toEqual([threeLines]);
    expect(replies(frames)).toEqual([]);
  });
}

test("protected Quill composer still refuses an inline-only line layout", async () => {
  const browser = new FixtureBrowser();
  const single = `Single line Request nonce: ${nonce}`;
  browser.afterFill = tab => { tab.locator(".ql-editor").one().innerHTML = `<span>${escapeMarkup(single)}</span>`; };
  const { api, frames } = await open(browser, { prompt: single });
  expect(await api.prepare()).toBe(true);
  await expect(api.submit(false)).rejects.toThrow("aside_scripts_blocked");
  expect(browser.sends).toEqual([]);
  expect(replies(frames)).toEqual([]);
});

test("protected new-layout reply reads bare text, inline spans and line breaks in the answer body", async () => {
  const browser = new FixtureBrowser();
  browser.layout = "sections";
  browser.body = 'Done <b>directly</b>.<br>Second <span>line</span>.';
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  expect(replies(frames)).toEqual([`GEMINATION_REPLY/1 ${JSON.stringify({ text: "Done directly.\nSecond line.", conversation: { id: "posted", turns: 1 } })}`]);
});

test("protected new-layout reply never promotes fences in bare or inline answer text", async () => {
  const browser = new FixtureBrowser();
  browser.layout = "sections";
  const call = `{"nonce": "${nonce}", "name": "lookup", "arguments": {}}`;
  browser.body = '<span>```tool_call</span><br>' + `<span>${escapeMarkup(call)}</span><br><span>~~~</span>`;
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  const [frame] = replies(frames);
  const { text } = JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length));
  expect(text).toBe("\\```tool_call\n" + call + "\n\\~~~");
  expect(text.split("\n").filter((line: string) => /^ {0,3}(?:`{3}|~{3})/.test(line))).toEqual([]);
});

for (const [shape, body] of [
  ["text hidden by style", '<span>Done</span><span style="display: none">and hidden</span>'],
  ["a button inside an inline span", "<span>Done</span><button>Copy</button>"],
  ["an aria-hidden span", '<span aria-hidden="true">Done</span>'],
] as const) {
  test(`protected new-layout reply refuses ${shape} in an inline body`, async () => {
    const browser = new FixtureBrowser();
    browser.layout = "sections";
    browser.body = body;
    const { api, frames } = await open(browser);
    expect(await api.prepare()).toBe(true);
    await dispatch(api);
    await expect(api.finish()).rejects.toThrow("aside_scripts_blocked");
    expect(replies(frames)).toEqual([]);
  });
}

function wrapResponseBody(tab: SnapshotChat, edit: (wrapper: Element) => void = () => {}) {
  const body = tab.document.querySelector('section[data-test-id="model-response"] [data-model-response-turn-id]')!;
  const wrapper = tab.document.createElement("div");
  body.parentElement!.insertBefore(wrapper, body);
  wrapper.append(body);
  edit(wrapper);
}

test("protected new-layout reply reads a unique body inside one neutral div wrapper", async () => {
  const browser = new FixtureBrowser();
  browser.layout = "sections";
  browser.afterClick = tab => wrapResponseBody(tab);
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  expect(replies(frames)).toEqual(['GEMINATION_REPLY/1 {"text":"Done.","conversation":{"id":"posted","turns":1}}']);
});

test("protected new-layout reply keeps the action bar outside a wrapped answer body", async () => {
  const browser = new FixtureBrowser();
  browser.layout = "sections";
  browser.afterClick = tab => wrapResponseBody(tab, wrapper => {
    const toolbar = wrapper.ownerDocument.querySelector('[data-testid="chat-response-action-bar"]');
    if (toolbar) wrapper.append(toolbar);
  });
  const { api, frames } = await open(browser);
  expect(await api.prepare()).toBe(true);
  await dispatch(api);
  await api.finish();
  expect(replies(frames)).toEqual(['GEMINATION_REPLY/1 {"text":"Done.","conversation":{"id":"posted","turns":1}}']);
});

for (const [shape, edit] of [
  ["a hidden wrapper", (wrapper: Element) => wrapper.setAttribute("style", "display: none")],
  ["an inert wrapper", (wrapper: Element) => wrapper.setAttribute("inert", "")],
  ["an aria-hidden wrapper", (wrapper: Element) => wrapper.setAttribute("aria-hidden", "true")],
  ["a toolbar wrapper", (wrapper: Element) => wrapper.setAttribute("data-testid", "chat-response-action-bar")],
  ["a toolbar-role wrapper", (wrapper: Element) => wrapper.setAttribute("role", "toolbar")],
  ["an interactive wrapper", (wrapper: Element) => wrapper.setAttribute("role", "button")],
  ["a tabindex wrapper", (wrapper: Element) => wrapper.setAttribute("tabindex", "0")],
  ["a contenteditable wrapper", (wrapper: Element) => wrapper.setAttribute("contenteditable", "true")],
  ["a deeper nested body", (wrapper: Element) => {
    const inner = wrapper.ownerDocument.createElement("div");
    for (const child of Array.from(wrapper.childNodes)) inner.append(child);
    wrapper.append(inner);
  }],
] as const) {
  test(`protected new-layout reply refuses ${shape} around the answer body`, async () => {
    const browser = new FixtureBrowser();
    browser.layout = "sections";
    browser.afterClick = tab => wrapResponseBody(tab, edit);
    const { api, frames } = await open(browser);
    expect(await api.prepare()).toBe(true);
    await dispatch(api);
    await expect(api.finish()).rejects.toThrow("aside_scripts_blocked");
    expect(replies(frames)).toEqual([]);
  });
}
