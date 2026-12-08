import { parseHTML } from "linkedom";

export const chatRoot = "https://gemini.google.com/u/1/app";
export const account = "fixture@example.org";
export const automatic = "1111111111111111";
export const otherMode = "2222222222222222";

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

function shownText(node: Node): string {
  if (node.nodeType === 3) return node.textContent ?? "";
  if (node.nodeType !== 1 || (node as Element).matches(unrendered)) return "";
  return Array.from(node.childNodes, shownText).join("");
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

// A user turn as Gemini renders it: the question's lines after its
// screen-reader label. A question longer than four lines is folded on screen,
// with an expand control, yet every line stays in the document. A finished
// response's footer is marked complete; its actions have no copy button.
export function exchange(query: string, body: string): string {
  const lines = query.split("\n");
  const rows = lines.map(s => `<p class="query-text-line">${escapeText(s)}</p>`).join("");
  const label = '<span class="cdk-visually-hidden screen-reader-user-query-label">You said </span>';
  const folded = lines.length > 4;
  return `<div class="conversation-container"><user-query><div class="query-text${folded ? " collapsed" : ""}">${label}${rows}</div>` +
    `${folded ? '<button aria-label="Expand" aria-expanded="false"></button>' : ""}</user-query>` +
    `<model-response><message-content><div class="markdown">${body}</div></message-content>` +
    '<message-actions><button aria-label="Good response"></button><button aria-label="Bad response"></button></message-actions>' +
    '<div class="response-footer complete"></div></model-response></div>';
}

export class FixtureBrowser {
  readonly opened: SnapshotChat[] = [];
  readonly closed: SnapshotChat[] = [];
  readonly sends: string[] = [];
  readonly fills: string[] = [];
  readonly choices: string[] = [];
  denials = 0;
  refusal: string = scriptRefusals["2.26.1208"];
  selected = automatic;
  savedMode?: string;
  thinking?: { readonly mode: string; readonly labels: readonly string[]; selected: string };
  previous = "";
  body = "<p>Done.</p>";
  lostClick = false;
  neverAssigned = false;
  nextHref = chatRoot + "/posted";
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
  constructor(public href: string, readonly browser: FixtureBrowser) {
    this.document.body.innerHTML = `<a class="mavatar-footer-left" href="https://accounts.google.com/" aria-label="Google Account (${account})"></a>` +
      '<button data-test-id="bard-mode-menu-button" aria-label="Open the mode picker, using Fixture mode" aria-haspopup="true">' +
      '<span class="mdc-button__label"><div class="logo-pill-label-container"><span class="picker-primary-text">Fixture</span></div></span></button>' +
      '<div class="cdk-overlay-pane"></div>' +
      '<conversations-list data-test-id="all-conversations"><nav role="navigation"><div data-test-id="conversation"></div></nav></conversations-list>' +
      `<main>${href === chatRoot ? "" : browser.previous}</main>` +
      `<input-area-v2><rich-textarea><div role="textbox" aria-label="Enter a prompt for Gemini" class="ql-editor" contenteditable="true"><p><br></p></div></rich-textarea>` +
      `<div data-test-id="send-button-container"><div class="send-button has-input submit"><button disabled>Send</button></div></div></input-area-v2>`;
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
      this.draft = value;
      this.browser.fills.push(value);
      node.innerHTML = value.split("\n").map(line => `<p>${escapeText(line) || "<br>"}</p>`).join("");
      this.document.querySelector(".send-button button")?.removeAttribute("disabled");
      this.browser.afterFill?.(this);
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
    } else if (node.matches(".send-button button")) {
      this.browser.sends.push(this.draft);
      menu.replaceChildren();
      main.insertAdjacentHTML("beforeend", exchange(this.draft, this.browser.body));
      if (this.href === chatRoot && !this.browser.neverAssigned) {
        this.locator('[data-test-id="conversation"]').one().innerHTML = '<a aria-current="page" href="/app/posted">Current chat</a>';
      }
      this.browser.afterClick?.(this);
      if (this.browser.lostClick) throw new Error("fixture lost the click result");
    } else throw new Error("unexpected fixture action: " + action);
  }
}
