// These selectors and the document reader run in isolated browser worlds. Only
// static program text crosses this boundary, never prompt or account values.
// Gemini can render its account menu as a plain link outside #gb, without
// the old footer class. Accept only Google's account-menu endpoint there,
// never an account-looking link supplied by a conversation or composer.
const menu = ':is([href="https://accounts.google.com/SignOutOptions"], [href^="https://accounts.google.com/SignOutOptions?"])';
const outsideContent = ':not(user-query *, model-response *, section[data-test-id="user-query"] *, section[data-test-id="model-response"] *, message-content *, rich-textarea *, [role="textbox"] *, [contenteditable] *, [inert], [inert] *, [aria-hidden="true"], [aria-hidden="true"] *)';
const labelled = ':is([aria-label], [aria-labelledby])';
export const sidebarAccount = `a.mavatar-footer-left[href^="https://accounts.google.com/"]${outsideContent}${labelled}, a${menu}:not(#gb *)${outsideContent}${labelled}`;
export const headerAccount = `#gb a[role="button"][aria-label]${menu}${outsideContent}`;

// Run the same identity check in page callbacks and in locator-only mode.
// The name and membership tier may occupy separate labelledby targets.
export function accountIdentity(direct: string | null, parts: string[], requireDirect: boolean) {
  const parse = (text?: string | null) => {
    const match = text?.match(/^([^@]*\(([^()\s@]+@[^()\s@]+)\))(?:,\s*[^@()]+)?\s*$/);
    return match && { label: match[1]!, email: match[2]!.toLowerCase() };
  };
  const conflict = { label: null, email: undefined, conflict: true };
  const primary = parse(direct);
  if (!primary && (requireDirect || direct?.includes("@"))) return conflict;
  const names = parts.filter(text => text.includes("@"));
  if (names.length > 1) return conflict;
  const linked = names.length ? parse(names[0]) ?? parse(parts.join(" ")) : null;
  if (names.length && !linked) return conflict;
  if (primary && linked && primary.email !== linked.email) return conflict;
  const identity = primary ?? linked;
  return { label: identity?.label ?? null, email: identity?.email, conflict: false };
}

function documentAccount(page: Document, sidebar: string, header: string, identify: typeof accountIdentity) {
  let account: ReturnType<typeof accountIdentity> | undefined;
  for (const selector of [sidebar, header]) {
    const controls = Array.from(page.querySelectorAll(selector)).filter(link => {
      if (link.closest?.('[inert], [aria-hidden="true"]') || link.checkVisibility?.({ visibilityProperty: true }) === false) return false;
      return !link.getClientRects || Array.from(link.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
    });
    if (controls.length > 1) return null;
    const link = controls[0];
    if (!link) continue;
    if (link.closest?.('user-query, model-response, section[data-test-id="user-query"], section[data-test-id="model-response"], message-content, rich-textarea, [role="textbox"]')) return null;
    const direct = link.getAttribute("aria-label");
    const rawIds = link.getAttribute("aria-labelledby");
    const ids = (rawIds && rawIds !== direct ? rawIds : "").trim().split(/\s+/).filter(Boolean);
    const labels = ids.map(id => page.getElementById?.(id))
      .filter(item => item && !item.closest?.('user-query, model-response, section[data-test-id="user-query"], section[data-test-id="model-response"], message-content, rich-textarea, [role="textbox"]'))
      .map(item => (item!.textContent ?? "").replace(/\s+/g, " ").trim()).filter(Boolean);
    const current = identify(direct, labels, selector === header);
    if (!current.email || (account && current.email !== account.email)) return null;
    account = current;
  }
  return account?.label ?? null;
}

// Aside serializes each callback separately, as do CDP and ABKit. Inline the
// same reader into each callback before any request data enters the program.
export const accountReaderSource = `page => (${documentAccount})(page, ${JSON.stringify(sidebarAccount)}, ${JSON.stringify(headerAccount)}, ${accountIdentity})`;
