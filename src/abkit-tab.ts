import { z } from "zod";
import { AbkitError, type AbkitHost } from "./abkit-host.ts";
import { PageLocator, type LocatorTab } from "./cdp-locator.ts";
import { needsLogin, observeRefusal, pageValue, throwOnRefusal, type BrowserAccount, type Role } from "./cdp-tab.ts";
import { BrowserDriverError } from "./page-driver.ts";

const opened = z.object({ block: z.number().int().positive() });
// Only navigation events are read; any other event, whatever its fields,
// cannot end the follower or hide a refusal in the same batch.
const reported = z.object({ dropped: z.number().int().nonnegative(), events: z.array(z.object({ seq: z.number().int(), type: z.string(), url: z.unknown().optional() })) });
const evaluation = z.object({ value: z.unknown() });
type Reported = z.infer<typeof reported>["events"];

// ABHost has no accessibility tree query, so the page reads roles and names as
// the tree computes them for the controls the page program asks for: explicit
// roles by their first token, the implicit roles of native controls, and names
// from aria-labelledby, aria-label, a label, content (not for a textbox), then
// a title or placeholder. Hidden controls have no role, as in the tree.
function roleMatches(role: string, name: RegExp): Element[] {
  const implicit: Record<string, string> = {
    button: 'button, input[type="button"], input[type="submit"], input[type="reset"]',
    textbox: 'textarea, input:not([type]), input[type="text"], input[type="search"], input[type="email"], input[type="url"], input[type="tel"], [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
    link: "a[href]",
  };
  const text = (node: Element | null) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();
  const nameOf = (node: Element) => {
    const labelledBy = (node.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean).map(id => text(document.getElementById(id))).filter(Boolean).join(" ");
    if (labelledBy) return labelledBy;
    const label = node.getAttribute("aria-label")?.trim();
    if (label) return label;
    const labels = node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLButtonElement ? [...node.labels ?? []].map(text).filter(Boolean).join(" ") : "";
    if (labels) return labels;
    const content = role === "textbox" ? "" : text(node) || (node instanceof HTMLInputElement ? node.value.trim() : "");
    return content || (node.getAttribute("title") ?? node.getAttribute("placeholder") ?? "").trim();
  };
  const explicit = [...document.querySelectorAll("[role]")].filter(node => node.getAttribute("role")!.trim().split(/\s+/)[0] === role);
  const native = implicit[role] ? [...document.querySelectorAll(implicit[role])].filter(node => !node.hasAttribute("role")) : [];
  return [...new Set([...explicit, ...native])].filter(node => !node.closest('[aria-hidden="true"]') &&
    node.checkVisibility({ visibilityProperty: true }) && name.test(nameOf(node)));
}

// One block (web view) of a host, in one profile. Its events arrive through a
// long poll that ABHost allows once per block; navigate reads what was already
// reported before it starts, so only its own commit ends its wait.
export class AbkitTab implements LocatorTab {
  private address = "about:blank";
  // The committed document's origin; url events within it move the address.
  private origin?: string;
  private seen = 0;
  private lastCommit = 0;
  private lastLoad = 0;
  private lastFailure = 0;
  private closed = false;
  private gone = false;
  private readonly waiters = new Set<() => void>();
  private constructor(private readonly host: AbkitHost, private readonly block: number, readonly account: BrowserAccount) {}

  static async create(host: AbkitHost, profile: string, account: BrowserAccount): Promise<AbkitTab> {
    const { block } = opened.parse(await host.call("open", { url: "about:blank", width: 1280, height: 900, profile }));
    const tab = new AbkitTab(host, block, account);
    void tab.follow();
    return tab;
  }

  private async readEvents(wait: boolean) {
    const batch = reported.safeParse(await this.host.call("events", { block: this.block, after: this.seen, wait }));
    // A gap can conceal a committed document. Never proceed using an old address.
    if (!batch.success || batch.data.dropped > 0) {
      this.gone = true;
      throw new BrowserDriverError("browser_session_failed");
    }
    this.absorb(batch.data.events);
  }

  private async follow() {
    try {
      while (!this.closed && !this.gone) await this.readEvents(true);
    } catch {
      // The next operation reports the failed session.
    } finally {
      // Closing can resolve the pending poll with an ordinary last batch.
      this.gone = true;
      for (const wake of this.waiters) wake();
    }
  }

  // url events follow the page's address, including a same-document change
  // such as a chat's new ID; they also name a navigation's target and each
  // redirect before it commits. As in ChromiumTab, the address and Google's
  // refusal follow committed documents, and a url event moves the address
  // only within the committed document's origin: another origin is always
  // another document, which commits before it counts. A commit always names
  // its document (events.md); one that does not cannot show whether Google
  // refused, so the tab ends.
  private absorb(events: Reported) {
    for (const event of events) {
      if (event.seq <= this.seen) continue;
      this.seen = event.seq;
      const href = typeof event.url === "string" ? event.url : undefined;
      const origin = href === undefined ? undefined : URL.parse(href)?.origin;
      if (event.type === "committed") {
        if (href === undefined || origin === undefined) {
          this.gone = true;
          throw new BrowserDriverError("browser_session_failed");
        }
        this.lastCommit = event.seq;
        this.address = href;
        this.origin = origin;
        observeRefusal(this.account, href);
      } else if (event.type === "url" && href !== undefined && origin !== undefined && origin === this.origin) this.address = href;
      else if (event.type === "loaded") this.lastLoad = event.seq;
      else if (event.type === "failed") this.lastFailure = event.seq;
    }
    for (const wake of this.waiters) wake();
  }

  private async until(done: () => boolean) {
    while (!done()) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.waiters.add(resolve);
      try { await promise; } finally { this.waiters.delete(resolve); }
    }
  }

  private available() {
    if (this.closed || this.gone) throw new BrowserDriverError("browser_session_failed");
    throwOnRefusal(this.account);
  }

  url() { return this.address; }
  locator(css: string) { return new PageLocator(this, [css]); }
  getByRole(role: string, options: { readonly name: RegExp }) { return new PageLocator(this, [], { role, name: options.name }); }

  async navigate(url: string) {
    this.available();
    await this.readEvents(false);
    this.available();
    const mark = this.seen;
    await this.host.call("goto", { block: this.block, url });
    // A committed URL proves the address, not that WebKit's new document
    // can run a locator. Never replay an evaluation that may have mutated it.
    await this.until(() => this.gone || this.account.refusal.reason !== undefined ||
      this.lastFailure > mark || (this.lastCommit > mark && this.lastLoad > this.lastCommit));
    this.available();
    if (this.lastFailure > this.lastCommit || this.lastLoad <= this.lastCommit) throw new BrowserDriverError("browser_session_failed");
  }

  async snapshot() {
    this.available();
    return this.host.call("state", { block: this.block });
  }

  evaluate<A, R>(fn: (arg: A) => R, arg: A) { return this.call(fn.toString(), arg); }

  // Only shipped function sources enter code. The argument and the role's
  // name pattern travel as JSON values; ABHost reports a throw by its kind.
  async call(source: string, arg: unknown, role?: Role): Promise<unknown> {
    this.available();
    const { value } = evaluation.parse(await this.host.call("eval", {
      block: this.block, world: "isolated",
      args: [arg, role ? { role: role.role, source: role.name.source, flags: role.name.flags } : null],
      function: `async (arg, role) => {
        if (location.origin !== "https://gemini.google.com") return { mismatch: true };
        if ((${needsLogin})()) return { loginRequired: true };
        let node = null;
        if (role) {
          const nodes = (${roleMatches})(role.role, new RegExp(role.source, role.flags));
          if (nodes.length > 1) return { ambiguous: true };
          node = nodes[0] ?? null;
        }
        return { value: await (${source})(arg, node) };
      }`,
    }));
    return pageValue(value, this.account, () => this.available());
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try { await this.host.call("close", { block: this.block }); }
    catch (error) { if (!(error instanceof AbkitError && error.kind === "not_found")) throw error; }
  }
}
