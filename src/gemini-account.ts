// These selectors and the document reader run in isolated browser worlds. Only
// static program text crosses this boundary, never prompt or account values.
export const sidebarAccount = 'a.mavatar-footer-left[aria-label][href^="https://accounts.google.com/"], a.mavatar-footer-left[aria-labelledby][href^="https://accounts.google.com/"]';
export const headerAccount = '#gb a[role="button"][aria-label][href="https://accounts.google.com/SignOutOptions"], #gb a[role="button"][aria-label][href^="https://accounts.google.com/SignOutOptions?"]';

// In the Google bar, a comma and membership text can follow the address.
// Do not accept a second address, even in the display name or tier text.
export function headerLabel(label: string | null) {
  if (!label || label.split("@").length !== 2) return null;
  return label.match(/^([\s\S]*\([^()\s]+@[^()\s]+\))(?:,\s*[^@()]+)?\s*$/)?.[1] ?? null;
}

function documentAccount(page: Document, sidebar: string, header: string, normalize: typeof headerLabel) {
  const emailOf = (s?: string | null) => s?.match(/\(([^()\s]+@[^()\s]+)\)\s*$/)?.[1]?.toLowerCase();
  const parts: (string | null)[] = [];
  for (const selector of [sidebar, header]) {
    const controls = Array.from(page.querySelectorAll(selector)).filter(link => {
      if (link.closest?.('[inert], [aria-hidden="true"]') || link.checkVisibility?.({ visibilityProperty: true }) === false) return false;
      return !link.getClientRects || Array.from(link.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
    });
    if (controls.length > 1) return null;
    const link = controls[0];
    if (!link) continue;
    if (link.closest?.('user-query, model-response, message-content, rich-textarea, [role="textbox"]')) return null;
    const direct = link.getAttribute("aria-label");
    const rawIds = link.getAttribute("aria-labelledby");
    const ids = (rawIds && rawIds !== direct ? rawIds : "").trim().split(/\s+/).filter(Boolean);
    const labels = ids.map(id => page.getElementById?.(id))
      .filter(item => item && !item.closest?.('user-query, model-response, message-content, rich-textarea, [role="textbox"]'))
      .map(item => (item!.textContent ?? "").replace(/\s+/g, " ").trim()).filter(Boolean);
    const label = selector === header ? normalize(direct) : direct;
    if (selector === header && !label) return null;
    const references = [...labels, labels.join(" ")];
    const candidates = [...(selector === header ? references.map(normalize) : references), label];
    if (!candidates.some(emailOf)) return null;
    parts.push(...candidates);
  }
  const emails = new Set(parts.map(emailOf).filter(Boolean));
  return emails.size === 1 ? parts.find(emailOf) : null;
}

// Aside serializes each callback separately, as do CDP and ABKit. Inline the
// same reader into each callback before any request data enters the program.
export const accountReaderSource = `page => (${documentAccount})(page, ${JSON.stringify(sidebarAccount)}, ${JSON.stringify(headerAccount)}, ${headerLabel})`;
