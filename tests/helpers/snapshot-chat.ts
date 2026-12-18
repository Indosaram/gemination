import { parseHTML } from "linkedom";

export const chatRoot = "https://gemini.google.com/u/1/app";
export const account = "fixture@example.org";
export const automatic = "1111111111111111";
export const otherMode = "2222222222222222";
export type ChatLayout = "legacy" | "sections";

// Aside's refusal of page scripts while a page it filled is open, as daemon
// builds 2.26.1205 and 2.26.1208.813 word it.
export const scriptRefusals = {
  "2.26.1205": "Page evaluation is unavailable while a tab contains values filled by Aside Vault. Use page snapshots and locators.",
  "2.26.1208": "Page evaluation is unavailable on this site while a page filled by Aside Vault is open. Use page snapshots and locators. " +
    "It works again once that page closes or loads a new document: a reload counts and clears the filled fields, going back or an in-app route change doesn't. " +
    "For five minutes after a login fill that typed only the username or failed, or a fill of a login that has an authenticator (ten when both), " +
    "every document that tab loads on the site is blocked too, so reload after that. " +
    "If a reload still doesn't bring it back, another tab or a fill that could not be tracked holds the site: don't retry.",
} as const;

function escapeText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// The hidden attribute and display: none leave an element and its text out of
// the rendering. A zero-width box is rendered, so its text stays in innerText,
// but it is not visible.
const unrendered = '[hidden], [style*="display: none"]';

function displayed(element: Element): boolean {
  return element.closest(`${unrendered}, [aria-hidden="true"]`) === null &&
    !(element.getAttribute("style") ?? "").split(";").some(rule => rule.trim() === "width: 0");
}

// Chrome's innerText line layout: br contributes a line break among its
// siblings, block elements break lines, and paragraphs/headings add a blank
// line around themselves. Empty blocks do not add a line.
const blockElements: Record<string, true> = {
  address: true, article: true, aside: true, blockquote: true, dd: true, div: true, dl: true, dt: true, fieldset: true,
  figcaption: true, figure: true, footer: true, form: true, h1: true, h2: true, h3: true, h4: true, h5: true, h6: true,
  header: true, hr: true, li: true, main: true, nav: true, ol: true, p: true, pre: true, section: true, table: true,
  tbody: true, td: true, tfoot: true, th: true, thead: true, tr: true, ul: true,
};
const spacedBlocks: Record<string, true> = { h1: true, h2: true, h3: true, h4: true, h5: true, h6: true, p: true };

function shownText(node: Node): string {
  if (node.nodeType === 3) return node.textContent ?? "";
  if (node.nodeType !== 1 || (node as Element).matches(unrendered)) return "";
  return shownInnerText(node as Element);
}

function shownInnerText(element: Element): string {
  const parts: { readonly text: string; readonly block: boolean; readonly spaced: boolean }[] = [];
  for (const child of Array.from(element.childNodes)) {
    if (child.nodeType === 3) {
      parts.push({ text: child.textContent ?? "", block: false, spaced: false });
      continue;
    }
    if (child.nodeType !== 1) continue;
    const node = child as Element;
    if (node.matches(unrendered)) continue;
    if (node.localName === "br") {
      parts.push({ text: "\n", block: false, spaced: false });
      continue;
    }
    const tag = node.localName.toLowerCase();
    const block = blockElements[tag] === true;
    const text = shownInnerText(node);
    if (block && text === "") continue;
    parts.push({ text, block, spaced: block && spacedBlocks[tag] === true });
  }
  let out = "";
  let previous: { readonly block: boolean; readonly spaced: boolean } | undefined;
  for (const part of parts) {
    if (previous && (previous.block || part.block)) out += "\n".repeat(previous.spaced || part.spaced ? 2 : 1);
    out += part.text;
    previous = part;
  }
  return out;
}

// Chrome's innerHTML: attribute values escape & " U+00A0 < >, text escapes
// & < > U+00A0, and a void element has no end tag.
const voidElements = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const escapes: Record<string, string> = { "&": "&amp;", "\"": "&quot;", "<": "&lt;", ">": "&gt;", "\u00a0": "&nbsp;" };
function markup(node: Node): string {
  if (node.nodeType === 3) return (node.textContent ?? "").replace(/[&<>\u00a0]/g, c => escapes[c] ?? c);
  if (node.nodeType === 8) return `<!--${node.textContent ?? ""}-->`;
  if (node.nodeType !== 1) return "";
  const element = node as Element;
  const tag = element.localName;
  const attributes = Array.from(element.attributes, a => ` ${a.name}="${a.value.replace(/[&"<>\u00a0]/g, c => escapes[c] ?? c)}"`).join("");
  return `<${tag}${attributes}>` + (voidElements.has(tag) ? "" : Array.from(element.childNodes, markup).join("") + `</${tag}>`);
}

function quoted(text: string): string {
  return `"${text.replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`;
}

// One control as Aside's interactive snapshot prints it: role, accessible
// name, ref and state tokens. Aside keeps on-screen text that differs from the
// accessible name and prints it after ": ", as on Gemini's mode menu button.
function snapshotLine(node: Element, ref: string, indent: string): string {
  const text = shownText(node).replace(/\s+/g, " ").trim();
  const name = node.getAttribute("aria-label") ?? text;
  const tokens = [`${indent}- ${node.getAttribute("role") ?? node.localName}`];
  if (name) tokens.push(quoted(name));
  tokens.push(`[ref=${ref}]`);
  if (node.getAttribute("aria-checked") === "true") tokens.push("[checked]");
  if (node.matches('[disabled], [aria-disabled="true"]')) tokens.push("[disabled]");
  const shown = text && text.replace(/\s+/g, "") !== name.replace(/\s+/g, "") ? ": " + quoted(text) : "";
  return tokens.join(" ") + shown;
}

// These documents are inert fixtures. CSS queries resolve afresh, just as a
// locator does; the fixture supplies only the visible-UI methods used here.
class Locator {
  constructor(readonly elements: () => Element[], readonly page: SnapshotChat) {}
  locator(selector: string): Locator {
    return new Locator(() => this.elements().flatMap(e => this.page.select(e, selector)), this.page);
  }
  filter({ hasText, has, visible }: { readonly hasText?: string; readonly has?: Locator; readonly visible?: boolean }): Locator {
    return new Locator(() => this.elements().filter(e => (hasText === undefined || e.textContent?.includes(hasText)) &&
      (!has || has.elements().some(child => e.contains(child))) && (visible === undefined || displayed(e) === visible)), this.page);
  }
  nth(i: number): Locator { return new Locator(() => this.elements().slice(i, i + 1), this.page); }
  count(): number { return this.elements().length; }
  isVisible(): boolean { return this.elements().some(displayed); }
  one(): Element {
    const [e] = this.elements();
    if (!e || this.count() !== 1) throw new Error("fixture control is missing or ambiguous");
    return e;
  }
  getAttribute(name: string): string | null { return this.one().getAttribute(name); }
  innerText(): string { return shownText(this.one()); }
  innerHTML(): string { return Array.from(this.one().childNodes, markup).join(""); }
  textContent(): string | null { return this.one().textContent; }
  waitFor({ state }: { readonly state: string }): void {
    const ready = state === "attached" ? this.count() > 0 : state === "detached" ? this.count() === 0 : this.isVisible() === (state === "visible");
    if (!ready) throw new Error("timed out waiting for fixture element");
  }
  fill(value: string): void { this.page.input(this.one(), "fill", value); }
  click(): void { this.page.input(this.one(), "click"); }
  press(key: string): void { this.page.input(this.one(), key); }
  evaluate(): never { return this.page.evaluate(); }
}

// A legacy user turn as Gemini renders it: the question's lines after its
// screen-reader label. A question longer than four lines is folded on screen,
// with an expand control, yet every line stays in the document. A finished
// response's footer is marked complete; its actions have no copy button.
// The section layout uses adjacent sibling sections without legacy wrappers,
// legacy query markup, or message-content/markdown wrappers; its action bar
// text must never become part of the answer.
export function exchange(query: string, body: string, layout: ChatLayout = "legacy"): string {
  const lines = query.split("\n");
  if (layout === "sections") {
    const rows = lines.map(s => `<p>${escapeText(s) || "<br>"}</p>`).join("");
    return `<section data-test-id="user-query">${rows}</section>` +
      '<section data-test-id="model-response" data-turn-status="settled">' +
      `<div data-model-response-turn-id="response-body">${body}</div>` +
      '<div data-testid="chat-response-action-bar"><button aria-label="Copy response"></button>' +
      '<button aria-label="Good response"></button><span>Toolbar only</span></div></section>';
  }
  const rows = lines.map(s => `<p class="query-text-line">${escapeText(s)}</p>`).join("");
  const label = '<span class="cdk-visually-hidden screen-reader-user-query-label">You said </span>';
  const folded = lines.length > 4;
  return `<div class="conversation-container"><user-query><div class="query-text${folded ? " collapsed" : ""}">${label}${rows}</div>` +
    `${folded ? '<button aria-label="Expand" aria-expanded="false"></button>' : ""}</user-query>` +
    `<model-response><message-content><div class="markdown">${body}</div></message-content>` +
    '<message-actions><button aria-label="Good response"></button><button aria-label="Bad response"></button></message-actions>' +
    '<div class="response-footer complete"></div></model-response></div>';
}

// The shape of the first OMP request that Aside 2.26.1208's fill corrupted:
// 24,574 characters on 373 lines, with blank, indented, list, heading and
// fenced lines. The text is synthetic; only its shape is the request's.
export function longPrompt(lastLine: string): string {
  const shapes = [
    (i: number) => `## Section ${i}`,
    (i: number) => `- Rule ${i}: keep the answer short and run one tool at a time when it is needed.`,
    (i: number) => `  "argument_${i}": {"type": "string", "description": "A value the tool reads."},`,
    () => "",
    () => "```tool_call",
    (i: number) => `{"nonce": "gm-${i}", "name": "read_file", "arguments": {"path": "notes-${i}.txt"}}`,
    () => "```",
    (i: number) => `Plain paragraph ${i}, one editor line however it wraps on screen`,
  ];
  const lines = Array.from({ length: 372 }, (_, i) => shapes[i % shapes.length]!(i));
  lines.push(lastLine);
  const plain = lines.flatMap((_, i) => i % shapes.length === shapes.length - 1 && i < 372 ? [i] : []);
  const missing = 24_574 - lines.join("\n").length;
  plain.forEach((i, n) => {
    const extra = Math.floor(missing / plain.length) + (n === 0 ? missing % plain.length : 0);
    lines[i] += "abcdefghij".repeat(Math.ceil(extra / 10)).slice(0, extra);
  });
  const text = lines.join("\n");
  if (text.length !== 24_574 || lines.length !== 373) throw new Error("the long prompt lost its shape");
  return text;
}

export class FixtureBrowser {
  readonly opened: SnapshotChat[] = [];
  readonly closed: SnapshotChat[] = [];
  readonly sends: string[] = [];
  readonly fills: string[] = [];
  readonly choices: string[] = [];
  readonly inserts: string[] = [];
  denials = 0;
  refusal: string = scriptRefusals["2.26.1208"];
  selected = automatic;
  savedMode?: string;
  thinking?: { readonly mode: string; readonly labels: readonly string[]; selected: string };
  previous = "";
  body = "<p>Done.</p>";
  // The composer's text when a tab opens, as a draft left from earlier work.
  staleDraft = "";
  // Aside 2.26.1208's fill: all but the last character, then the last one typed
  // at a caret this many characters short of the end, as Quill left it.
  twoStepFill?: { readonly caretBack: number };
  lostClick = false;
  neverAssigned = false;
  nextHref = chatRoot + "/posted";
  layout: ChatLayout = "legacy";
  afterFill?: (tab: SnapshotChat) => void;
  afterClick?: (tab: SnapshotChat) => void;
  afterSnapshot?: (roots: readonly Element[]) => void;
  open(url: string): SnapshotChat {
    if (url !== chatRoot && this.savedMode) this.selected = this.savedMode;
    const tab = new SnapshotChat(url, this);
    this.opened.push(tab);
    return tab;
  }
}

export class SnapshotChat {
  readonly document = parseHTML("<html><body></body></html>").document;
  private refs = new Map<string, Element>();
  private draft = "";
  private focused?: Element;
  // Aside's page.keyboard: insertText is one text input at the focused element's caret.
  readonly keyboard = { insertText: (text: string) => this.insertText(text) };
  constructor(public href: string, readonly browser: FixtureBrowser) {
    const composer = browser.layout === "sections"
      ? '<form><div data-test-id="prompt-input" role="textbox" aria-label="Enter a prompt for Gemini" contenteditable="true"><p><br></p></div>' +
        '<button data-test-id="send-button" disabled>Send</button></form>'
      : '<input-area-v2><rich-textarea><div role="textbox" aria-label="Enter a prompt for Gemini" class="ql-editor" contenteditable="true"><p><br></p></div></rich-textarea>' +
        '<div data-test-id="send-button-container"><div class="send-button has-input submit"><button disabled>Send</button></div></div></input-area-v2>';
    this.document.body.innerHTML = `<a class="mavatar-footer-left" href="https://accounts.google.com/" aria-label="Google Account (${account})"></a>` +
      '<button data-test-id="bard-mode-menu-button" aria-label="Open the mode picker, using Fixture mode" aria-haspopup="true">' +
      '<span class="mdc-button__label"><div class="logo-pill-label-container"><span class="picker-primary-text">Fixture</span></div></span></button>' +
      '<div class="cdk-overlay-pane"></div>' +
      '<conversations-list data-test-id="all-conversations"><nav role="navigation"><div data-test-id="conversation"></div></nav></conversations-list>' +
      `<main>${href === chatRoot ? "" : browser.previous}</main>` + composer;
    if (browser.staleDraft) this.enter(this.locator('[role="textbox"]').one(), browser.staleDraft);
  }
  url(): string { return this.href; }
  evaluate(): never {
    this.browser.denials++;
    throw new Error(this.browser.refusal);
  }
  select(root: ParentNode, selector: string): Element[] {
    return Array.from(root.querySelectorAll(selector.replaceAll(":enabled", ":not([disabled])")));
  }
  locator(selector: string): Locator {
    if (/^e\d+$/.test(selector)) {
      const ref = this.refs.get(selector);
      return new Locator(() => ref?.isConnected ? [ref] : [], this);
    }
    return new Locator(() => this.select(this.document, selector), this);
  }
  getByRole(role: string): Locator { return this.locator(role === "textbox" ? '[role="textbox"]' : 'button[aria-label="Stop"]'); }
  snapshot(options: { readonly selector?: string }): { tree: string; diff: string } {
    const roots = options.selector ? this.locator(options.selector).elements() : [];
    const nodes = roots.flatMap(root => [root, ...root.querySelectorAll('[role="menuitemradio"]')]);
    const lines = ["# note: interactive (clickable / focusable) elements only.", `- title: "Fixture chat" [url=${this.href}]`];
    this.refs.clear();
    for (const node of nodes) {
      const ref = "e" + (this.refs.size + 1);
      this.refs.set(ref, node);
      lines.push(snapshotLine(node, ref, roots.includes(node) ? "" : "  "));
    }
    this.browser.afterSnapshot?.(roots);
    return { tree: lines.join("\n"), diff: "" };
  }
  waitForURL(): void {
    if (this.browser.neverAssigned) throw new Error("timed out waiting for the chat ID");
    this.href = this.browser.nextHref;
  }
  waitForEvent(): Promise<void> { return new Promise(() => {}); }
  input(node: Element, action: string, value = ""): void {
    const menu = this.document.querySelector(".cdk-overlay-pane");
    const main = this.document.querySelector("main");
    if (!main || !menu) throw new Error("invalid fixture");
    const thinking = this.browser.thinking;
    if (action === "fill" && node.matches('[role="textbox"]')) {
      this.browser.fills.push(value);
      this.focused = node;
      const step = value ? this.browser.twoStepFill : undefined;
      const typed = value.slice(0, -1);
      const caret = typed.length - (step?.caretBack ?? 0);
      this.enter(node, step ? typed.slice(0, caret) + value.slice(-1) + typed.slice(caret) : value);
      if (this.draft !== value) throw new Error("Fill did not set the expected contenteditable value");
      if (value) this.browser.afterFill?.(this);
    } else if (action === "Escape") menu.replaceChildren();
    else if (node.getAttribute("data-test-id") === "bard-mode-menu-button") {
      menu.innerHTML = [[automatic, "Auto"], [otherMode, "Other"]].map(([id, label]) => `<button role="menuitemradio" data-mode-id="${id}" aria-checked="${id === this.browser.selected}"><span class="label-container"><span class="label">${label}</span></span></button>`).join("");
      if (thinking?.mode === this.browser.selected) {
        menu.insertAdjacentHTML("beforeend", '<button role="menuitem" value="thinking_level" aria-controls="fixture-levels">Thinking level</button><div id="fixture-levels"></div>');
      }
    } else if (thinking && node.getAttribute("value") === "thinking_level") {
      this.locator("#fixture-levels").one().innerHTML = thinking.labels.map(label =>
        `<button role="menuitemradio" aria-checked="${label === thinking.selected}"><span class="label-container"><span class="label">${escapeText(label)}</span></span></button>`).join("");
    } else if (thinking && node.parentElement?.id === "fixture-levels") {
      const label = node.querySelector(".label-container > .label")?.textContent;
      if (!label) throw new Error("missing fixture thinking level");
      thinking.selected = label;
      menu.replaceChildren();
    } else if (node.hasAttribute("data-mode-id")) {
      const choice = node.getAttribute("data-mode-id");
      if (!choice) throw new Error("missing fixture mode");
      this.browser.selected = choice;
      this.browser.choices.push(choice);
      menu.replaceChildren();
    } else if (node.matches('.send-button button, button[data-test-id="send-button"]')) {
      this.browser.sends.push(this.draft);
      menu.replaceChildren();
      main.insertAdjacentHTML("beforeend", exchange(this.draft, this.browser.body, this.browser.layout));
      if (this.href === chatRoot && !this.browser.neverAssigned) {
        this.locator('[data-test-id="conversation"]').one().innerHTML = '<a aria-current="page" href="/app/posted">Current chat</a>';
      }
      this.browser.afterClick?.(this);
      if (this.browser.lostClick) throw new Error("fixture lost the click result");
    } else throw new Error("unexpected fixture action: " + action);
  }
  // The caret follows the draft, as after fill("") on an emptied editor.
  insertText(text: string): void {
    if (!this.focused?.isConnected) throw new Error("no focused element to insert text into");
    this.browser.inserts.push(text);
    this.enter(this.focused, this.draft + text);
    this.browser.afterFill?.(this);
  }
  // Quill shows one paragraph per line, and Gemini enables Send only for a draft.
  private enter(editor: Element, text: string): void {
    this.draft = text;
    editor.innerHTML = text.split("\n").map(line => `<p>${escapeText(line) || "<br>"}</p>`).join("");
    const send = this.document.querySelector('.send-button button, button[data-test-id="send-button"]');
    if (text) send?.removeAttribute("disabled");
    else send?.setAttribute("disabled", "");
  }
}
