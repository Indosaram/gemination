import { z } from "zod";
import type { Role } from "./cdp-tab.ts";
import { BrowserDriverError } from "./page-driver.ts";

// A tab that runs a shipped function source in its page's isolated world,
// with a JSON argument and the one element a role lookup resolved.
export interface LocatorTab {
  readonly account: { readonly email: string };
  call(source: string, arg: unknown, role?: Role): Promise<unknown>;
}

type Step = string | number;
type Timing = { readonly timeout?: number };
const waiting = "not_ready";
const observation = z.object({ count: z.number(), value: z.unknown().optional() });

// This function runs in the tab's isolated document. Scope each CSS step to
// the previous matches, as in model-response.nth(i).locator(toolbar).
function resolveElements(steps: readonly Step[], roleRoot: Element | null, byRole: boolean) {
  let roots: (Document | Element)[] = byRole ? (roleRoot?.isConnected ? [roleRoot] : []) : [document];
  for (const step of steps) {
    if (typeof step === "number") {
      const selected = roots.at(step);
      roots = selected ? [selected] : [];
    } else roots = [...new Set(roots.flatMap(root => Array.from(root.querySelectorAll(step))))];
  }
  return roots;
}
function visible(node: Element) {
  const box = node.getBoundingClientRect();
  return node.isConnected && getComputedStyle(node).visibility === "visible" && box.width > 0 && box.height > 0;
}

export class PageLocator {
  constructor(private readonly tab: LocatorTab, private readonly steps: readonly Step[], private readonly role?: Role) {}
  nth(index: number) { return new PageLocator(this.tab, [...this.steps, index], this.role); }
  locator(selector: string) { return new PageLocator(this.tab, [...this.steps, selector], this.role); }
  private async read<A, R>(fn: (node: HTMLElement, arg: A) => R, arg?: A) {
    // Only shipped function sources enter code. Selector strings, prompt and
    // other arguments travel separately as CDP values, never as source.
    const source = `async function(spec, roleRoot) {
      const roots = (${resolveElements})(spec.steps, roleRoot, spec.byRole);
      if (roots.length !== 1) return {count: roots.length};
      return {count: 1, value: await (${fn})(roots[0], spec.arg)};
    }`;
    return observation.parse(await this.tab.call(source, { steps: this.steps, arg, byRole: Boolean(this.role) }, this.role));
  }
  private async until<R>(probe: () => Promise<{ done: true; value: R } | { done: false }>, timeout = 30_000) {
    const end = Date.now() + timeout;
    do {
      const result = await probe();
      if (result.done) return result.value;
      await Bun.sleep(Math.min(70, Math.max(0, end - Date.now())));
    } while (Date.now() < end);
    throw new BrowserDriverError("locator timed out");
  }
  async count() { return (await this.read(() => true)).count; }
  async isVisible() {
    const result = await this.read(visible);
    if (result.count > 1) throw new BrowserDriverError("ambiguous_browser_control");
    return result.value === true;
  }
  // As in Playwright, attached needs one match in the document, displayed or not.
  async waitFor({ state, timeout }: Timing & { readonly state: "attached" | "visible" | "hidden" }) {
    const reached = async () => {
      if (state !== "attached") return (await this.isVisible()) === (state === "visible");
      const count = await this.count();
      if (count > 1) throw new BrowserDriverError("ambiguous_browser_control");
      return count === 1;
    };
    await this.until(async () => await reached() ? { done: true, value: undefined } : { done: false }, timeout);
  }
  private perform<A, R>(fn: (node: HTMLElement, arg: A) => R, arg: A, timeout: number | undefined, action = false) {
    return this.until(async () => {
      const result = await this.read(fn, arg);
      if (result.count > 1) throw new BrowserDriverError("ambiguous_browser_control");
      return result.count === 0 || (action && result.value === waiting) ? { done: false } : { done: true, value: result.value };
    }, timeout);
  }
  evaluate<A, R>(fn: (node: HTMLElement, arg: A) => R, arg: A) { return this.perform(fn, arg, undefined); }
  getAttribute(name: string, { timeout }: Timing) { return this.perform((node, attr) => node.getAttribute(attr), name, timeout); }
  textContent({ timeout }: Timing = {}) { return this.perform(node => node.textContent, undefined, timeout); }
  click({ timeout }: Timing) {
    return this.perform(node => {
      node.scrollIntoView({ block: "nearest", inline: "nearest" });
      const box = node.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      if (!node.contains(hit) || node.matches(':disabled,[aria-disabled="true"]')) return "not_ready";
      node.click();
    }, undefined, timeout, true);
  }
  press(key: string, { timeout }: Timing) {
    if (key !== "Escape") throw new BrowserDriverError("unsupported_browser_key");
    return this.perform(node => {
      node.focus();
      for (const type of ["keydown", "keyup"]) node.dispatchEvent(new KeyboardEvent(type, {
        key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true,
      }));
    }, undefined, timeout);
  }
  fill(text: string, { timeout }: Timing) {
    return this.perform((node, expected) => {
      const link = document.querySelector('a.mavatar-footer-left[aria-label][href^="https://accounts.google.com/"], a.mavatar-footer-left[aria-labelledby][href^="https://accounts.google.com/"]');
      const direct = link?.getAttribute("aria-label") ?? null;
      const rawIds = link?.getAttribute("aria-labelledby") ?? null;
      const ids = (rawIds && rawIds !== direct ? rawIds : "").trim().split(/\s+/).filter(Boolean);
      const parts = ids.map(id => document.getElementById(id))
        .filter((el): el is HTMLElement => Boolean(el && !el.closest('user-query, model-response, message-content, rich-textarea, [role="textbox"]')))
        .map(el => (el.textContent ?? "").replace(/\s+/g, " ").trim())
        .filter(Boolean);
      const emailOf = (s: string | null | undefined) => s?.match(/\(([^()\s]+@[^()\s]+)\)\s*$/)?.[1]?.toLowerCase();
      const emails = [...new Set([...parts, parts.join(" "), direct].map(emailOf).filter((e): e is string => Boolean(e)))];
      const address = emails.length === 1 ? emails[0] : undefined;
      const turn = Reflect.get(document, Symbol.for("gemination.verifiedTurn"));
      if (address !== expected.email || !turn || turn.sent || turn.editor !== node || turn.href !== location.href) throw new Error("unverified_editor");
      const rect = node.getBoundingClientRect();
      if (!rect.width || !rect.height || getComputedStyle(node).visibility !== "visible" || node.matches(":disabled,[readonly]")) return "not_ready";
      node.focus();
      if (document.activeElement !== node) return "not_ready";
      if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) node.select();
      else if (node.isContentEditable) {
        const selection = document.getSelection(), range = document.createRange();
        if (!selection) return "not_ready";
        range.selectNodeContents(node);
        selection.removeAllRanges();
        selection.addRange(range);
      } else throw new Error("editor_unavailable");
      // Native editing preserves the editor's input events, undo and paragraphs;
      // assigning textContent would bypass Quill. Never synthesize an Enter/Send.
      if (!document.execCommand("insertText", false, expected.text)) throw new Error("editor_unavailable");
    }, { text, email: this.tab.account.email }, timeout, true);
  }
}
