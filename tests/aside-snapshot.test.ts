import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Script } from "node:vm";
import { readAsideProgram } from "../src/aside-program.ts";
import { account, automatic, chatRoot, exchange, FixtureBrowser, otherMode, SnapshotChat } from "./helpers/snapshot-chat.ts";

const nonce = "gm-5a50f5b153b44e289929b7a3658ae881";
const prompt = `Name the color.\n\nKeep  the spacing.\nRequest nonce: ${nonce}`;
const previous = "The earlier answer.";
const program = new Script(`(async () => {${readAsideProgram()}\n})()`);
type Api = { prepare(verifiedHistory?: boolean): Promise<boolean>; submit(cooldown: boolean): Promise<boolean>; finish(): Promise<void> };

async function open(browser: FixtureBrowser, options: { readonly saved?: boolean; readonly mode?: string; readonly prompt?: string } = {}) {
  const frames: string[] = [];
  const context: { gemination?: Api } & Record<string, unknown> = {
    URL, setTimeout, clearTimeout, request: {
      email: account, prompt: options.prompt ?? prompt, turnNonce: nonce, includeConversation: true, allowResend: true,
      defaultModeId: options.mode, driverDeadline: Date.now() + 115_000,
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

for (const change of ["a later question", "a folded question", "extra text beside the matching lines", "a different chat", "a duplicated nonce", "a nonce only in the answer"] as const) {
  test(`protected reply refuses ${change} after confirming the send`, async () => {
    const browser = new FixtureBrowser();
    const long = prompt + "\n" + "line of the submitted question. ".repeat(100);
    const { api, frames } = await open(browser, { prompt: long });
    expect(await api.prepare()).toBe(true);
    await dispatch(api);
    const [tab] = browser.opened;
    if (change === "a later question") tab.locator("main").one().insertAdjacentHTML("beforeend", exchange("Another question", "<p>Unrelated.</p>"));
    if (change === "a duplicated nonce") tab.locator("main").one().insertAdjacentHTML("afterbegin", exchange(nonce, "<p>Earlier.</p>"));
    if (change === "a folded question") tab.locator(".query-text").one().textContent = `${prompt}…`;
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
