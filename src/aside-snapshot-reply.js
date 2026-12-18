// Read only the visible answer in a verified exchange. Layout text by itself
// is not Markdown: in particular an indented, quoted, or prose fence must not
// become an executable top-level tool call. Unsupported structures are errors.
async function snapshotReply(response, deadline) {
  const options = () => ({ timeout: remainingTime(deadline) });
  snapshotRequire(await response.count() === 1);
  const layout = await response.getAttribute("data-test-id", options());
  snapshotRequire(layout === null || layout === "model-response");
  const own = String.fromCharCode(1);
  const prefix = (s, first, rest = first) => s.split("\n").map((line, i) => (i ? rest : first) + line).join("\n");
  const words = s => s.replace(/\s+/g, "").trim();
  const text = async loc => {
    snapshotRequire(await loc.isVisible());
    const value = await loc.innerText(options());
    snapshotRequire(typeof value === "string" && !value.includes(own) && !/\[(?:redacted|filled from Aside Vault)\]/i.test(value));
    return value;
  };
  // Like the ordinary renderer, a paragraph or heading shows inline code in
  // backticks, a link as [text](href), text styles and Gemini's link wrappers
  // by their content, and an aria-hidden icon as nothing. The element's own
  // serialized markup places them; it must reproduce the element's
  // textContent exactly and hold all of its displayed text, so no hidden text
  // is read. Any other element, attribute state or entity is refused.
  const entities = { amp: "&", lt: "<", gt: ">", quot: "\"", nbsp: "\u00a0" };
  const wrappers = /^(?:b|strong|i|em|u|s|sub|sup|span|response-element|link-block)$/;
  async function inline(node, shown) {
    const html = await node.innerHTML(options());
    const decode = (value, names) => value.replace(/&(?:([a-z]+);)?/g, (_, name) => {
      snapshotRequire(names.includes(name));
      return entities[name];
    });
    const token = /<!--[\s\S]*?-->|<\/([a-z][a-z0-9-]*)>|<([a-z][a-z0-9-]*)((?: [^\s"'>\/=]+="[^"]*")*)>|([^<]+)/y;
    const open = [{ markdown: "" }];
    let all = "";
    while (token.lastIndex < html.length) {
      const match = token.exec(html);
      snapshotRequire(match !== null);
      const [, end, start, attributes, value] = match;
      const top = open[open.length - 1];
      if (value !== undefined) {
        const decoded = decode(value, ["amp", "lt", "gt", "nbsp"]);
        all += decoded;
        top.markdown += decoded.replaceAll(own, "");
      } else if (start !== undefined) {
        const attrs = new Map(Array.from(attributes.matchAll(/ ([^\s"'>\/=]+)="([^"]*)"/g),
          ([, name, raw]) => [name, decode(raw, ["amp", "quot", "lt", "gt", "nbsp"])]));
        const icon = start === "mat-icon";
        snapshotRequire(!top.icon && icon === (attrs.get("aria-hidden") === "true") &&
          !["hidden", "inert", "contenteditable"].some(name => attrs.has(name)));
        if (start === "br") {
          top.markdown += "\n";
          continue;
        }
        snapshotRequire(icon || start === "code" || (start === "a" && attrs.has("href")) || wrappers.test(start));
        open.push({ tag: start, href: attrs.get("href"), icon, markdown: "" });
      } else if (end !== undefined) {
        const element = open.pop();
        snapshotRequire(open.length > 0 && element.tag === end);
        if (element.icon) continue;
        open[open.length - 1].markdown += element.tag === "code" ? "`" + element.markdown + "`"
          : element.tag === "a" ? "[" + element.markdown + "](" + element.href.replaceAll(own, "") + ")"
          : element.markdown;
      }
    }
    snapshotRequire(open.length === 1 && all === await node.textContent(options()) && words(all) === words(shown));
    return open[0].markdown;
  }

  async function fence(wrapper, isPre) {
    const pre = isPre ? wrapper : wrapper.locator("pre");
    snapshotRequire(await wrapper.locator("blockquote,li,ul,ol,table").count() === 0);
    snapshotRequire(await pre.count() === 1 && await pre.isVisible());
    const code = pre.locator(":scope > code");
    const body = await code.count() === 0 ? pre : code;
    snapshotRequire(await body.count() === 1 && await body.isVisible());
    // A displayed preformatted code leaf may contain syntax-highlighting
    // spans. Never read inputs, hidden descendants or arbitrary page markup.
    // CSS has no visibility selector; Aside's visible filter tests the spans.
    snapshotRequire(await body.locator(':not(span), [hidden], [inert], [aria-hidden="true"], [contenteditable]').count() === 0 &&
      await body.locator("span").filter({ visible: false }).count() === 0);
    const value = await text(body);
    snapshotRequire(value === await body.textContent(options()));
    let language = "";
    for (const node of [body, pre, wrapper]) {
      const label = await node.getAttribute("data-language", options());
      const classes = (await node.getAttribute("class", options()) ?? "").split(/\s+/);
      language = [label, ...classes.filter(c => c.startsWith("language-")).map(c => c.slice(9))].find(s => s && /^[\w+#.-]{1,40}$/.test(s)) ?? "";
      if (language) break;
    }
    const marker = "`".repeat([...value.matchAll(/`+/g)].reduce((n, m) => Math.max(n, m[0].length + 1), 3));
    // The line before the closing fence is structural. Preserve the code's
    // original newlines (including a trailing blank line) inside it.
    return "\n\n" + prefix(marker + language + "\n" + value + "\n" + marker, own) + "\n\n";
  }

  async function children(parent, depth) {
    snapshotRequire(depth < 16);
    const visibleText = await text(parent);
    const total = await parent.locator(":scope > *").count();
    if (!total) return visibleText;
    // A block holding only bare text, line breaks and inline content is
    // serialized by the same strict inline renderer used for paragraphs. Any
    // block child keeps the block-by-block path below.
    if (await parent.locator(":scope > :is(pre,code-block,div,section,response-element,blockquote,li,ol,ul,p,h1,h2,h3,h4,h5,h6)").count() === 0) {
      return await inline(parent, visibleText);
    }
    const rendered = [], accounted = [];
    for (let i = 1; i <= total; i++) {
      const base = ":scope > :nth-child(" + i + ")";
      const child = parent.locator(base);
      const is = async tags => (await parent.locator(base + ":is(" + tags + ")").count()) === 1;
      const shown = await text(child);
      accounted.push(shown);
      if (await is("pre,code-block")) {
        rendered.push(await fence(child, await is("pre")));
      } else if (await is("div,section,response-element,blockquote,li,ol,ul")) {
        const content = await children(child, depth + 1);
        if (await is("blockquote")) rendered.push("\n\n" + prefix(content.trim(), "> ") + "\n\n");
        else if (await is("li")) rendered.push("\n" + prefix(content.trim(), "- ", "    "));
        else if (await is("response-element")) rendered.push(content);
        else rendered.push("\n\n" + content.trim() + "\n\n");
      } else if (await is("p,h1,h2,h3,h4,h5,h6")) {
        rendered.push("\n\n" + (await inline(child, shown)).trim() + "\n\n");
      } else if (await is("br")) rendered.push("\n");
      else snapshotRequire(false);
    }
    // Don't lose bare text interleaved with elements, or silently accept an
    // answer that changed as its blocks were being read.
    snapshotRequire(words(accounted.join("")) === words(visibleText) && await text(parent) === visibleText);
    return rendered.join("");
  }
  async function renderBlock(block) {
    return (await children(block, 0)).trim().split("\n")
      .map(line => line.startsWith(own) ? line : line.replace(/^( {0,3})(`{3}|~{3})/, "$1\\$2"))
      .join("\n").replaceAll(own, "");
  }
  if (layout === "model-response") {
    // A section answer is final only when settled. Its content lives in
    // exactly one body in the section: a direct child, or the only child of
    // one neutral wrapper div. The action bar is UI, never answer text.
    snapshotRequire(await response.getAttribute("data-turn-status", options()) === "settled");
    const direct = response.locator(":scope > " + sectionBody);
    const wrapped = response.locator(":scope > div:has(> " + sectionBody + ")");
    const neutralWrapper = async wrapper => {
      const style = await wrapper.getAttribute("style", options()) ?? "";
      const role = await wrapper.getAttribute("role", options());
      return await wrapper.isVisible() &&
        await wrapper.getAttribute("hidden", options()) === null &&
        await wrapper.getAttribute("inert", options()) === null &&
        await wrapper.getAttribute("aria-hidden", options()) !== "true" &&
        await wrapper.getAttribute("contenteditable", options()) === null &&
        await wrapper.getAttribute("tabindex", options()) === null &&
        (role === null || role === "presentation" || role === "none") &&
        await wrapper.getAttribute("data-testid", options()) !== "chat-response-action-bar" &&
        !/(?:display|visibility)\s*:\s*(?:none|hidden)/i.test(style);
    };
    const sectionBodyOf = async () => {
      snapshotRequire(await response.locator(sectionBody).count() === 1);
      const directCount = await direct.count();
      const wrappedCount = await wrapped.count();
      if (directCount === 1 && wrappedCount === 0) return direct;
      snapshotRequire(directCount === 0 && wrappedCount === 1 && await neutralWrapper(wrapped));
      return wrapped.locator(":scope > " + sectionBody);
    };
    const body = await sectionBodyOf();
    snapshotRequire(await body.count() === 1 && await body.isVisible() &&
      await body.locator('input,textarea,select,iframe,[contenteditable],[data-testid="chat-response-action-bar"]').count() === 0 &&
      await body.getAttribute("data-testid", options()) !== "chat-response-action-bar");
    const markdown = await renderBlock(body);
    snapshotRequire(markdown !== "" && await response.getAttribute("data-turn-status", options()) === "settled");
    const settled = await sectionBodyOf();
    snapshotRequire(await settled.count() === 1 && await settled.isVisible());
    return markdown;
  }
  // Never promote a quoted or nested Markdown root to a second, top-level
  // answer. Interactive forms and embedded frames aren't answer source.
  const blocks = response.locator("message-content > .markdown");
  const count = await blocks.count();
  snapshotRequire(count > 0 && await response.locator("message-content .markdown").count() === count &&
    await response.locator("message-content message-content, blockquote message-content, li message-content").count() === 0 &&
    await blocks.locator("input,textarea,select,iframe,[contenteditable]").count() === 0);
  const result = [];
  for (let i = 0; i < count; i++) {
    const markdown = await renderBlock(blocks.nth(i));
    if (markdown) result.push(markdown);
  }
  snapshotRequire(result.length > 0 && await blocks.count() === count);
  return result.join("\n\n");
}

// Quill and Gemini display one paragraph per line. Compare actual lines, not
// whitespace-collapsed text. In particular a preview is not a full question,
// but a folded question whose lines are all in the document is complete.
// Gemini opens a submitted question with a screen-reader label, which the
// label selector matches. One such label is allowed, as the first element.
// The whole text must then start with its text, which is not part of the
// question. Any other element or text still fails the match.
async function snapshotTextMatches(content, lineSelector, expected, deadline, label) {
  if (await content.count() !== 1 || !await content.isVisible()) return false;
  const lines = expected.replace(/\r\n/g, "\n").split("\n");
  const options = () => ({ timeout: remainingTime(deadline) });
  const shown = async loc => (await loc.innerText(options())).replace(/\r\n/g, "\n");
  const rows = content.locator(lineSelector);
  const n = await rows.count();
  if (!n) return await shown(content) === lines.join("\n");
  const paragraphMismatch = async () => {
    if (n !== lines.length) return true;
    const labels = label ? await content.locator(":scope > " + label).count() : 0;
    if (labels > 1 || (labels && await content.locator(":scope > " + label + ":first-child").count() !== 1)) return true;
    if (await content.locator(":scope > *").count() !== n + labels) return true;
    const withoutBreaks = async loc => (await shown(loc)).replaceAll("\n", "");
    const prefix = labels ? await withoutBreaks(content.locator(":scope > " + label)) : "";
    const whole = await withoutBreaks(content);
    // Paragraph layout can insert extra line separators, but not text. The
    // row-by-row checks below verify the original locations of its line breaks.
    // Layout may drop the spaces around the label's text.
    if (whole !== prefix + lines.join("") && whole !== prefix.trim() + lines.join("")) return true;
    // Read in small groups so long prompts don't start thousands of operations
    // at once. Every row must represent a visible, complete line of this text.
    for (let start = 0; start < n; start += 16) {
      const equal = await Promise.all(lines.slice(start, start + 16).map(async (expectedLine, index) => {
        const row = rows.nth(start + index);
        if (!await row.isVisible()) return false;
        const value = await row.innerText(options());
        return value === expectedLine || (!expectedLine && value === "\n" && await row.locator(":scope > br:only-child").count() === 1);
      }));
      if (equal.includes(false)) return true;
    }
    return await rows.count() !== n;
  };
  // The legacy query and Quill layouts use only the paragraph/label rules
  // above. A section question or non-Quill prompt input can lay out multiline
  // text with br elements or block line boxes instead. Accept that only when
  // the whole displayed text matches line for line, every visible character
  // is accounted for, and only plain content elements are present.
  if (label || lineSelector !== ":scope > *") return !await paragraphMismatch();
  if (n === lines.length && !await paragraphMismatch()) return true;
  const classes = (await content.getAttribute("class", options())) ?? "";
  if (/(?:^|\s)ql-editor(?:\s|$)/.test(classes)) return false;
  const expectedText = lines.join("\n");
  const whole = await shown(content);
  if (whole !== expectedText) return false;
  const raw = await content.textContent(options());
  if (typeof raw !== "string" || raw.replace(/\r\n/g, "\n").replaceAll("\n", "") !== lines.join("")) return false;
  const allowed = "p,div,blockquote,h1,h2,h3,h4,h5,h6,br,span,b,strong,i,em,u,s,sub,sup,code,a[href]";
  const forbidden = '[hidden], [inert], [aria-hidden="true"], [contenteditable], .ql-cursor, :not(br):empty, ' +
    '[style*="display: none"], [style*="display:none"], [style*="visibility: hidden"], [style*="visibility:hidden"], [style*="width: 0"], ' +
    'button, input, textarea, select, option, form, iframe, object, embed, svg, canvas, img, video, audio, script, style, link, meta, ' +
    '[role="button"], [role="checkbox"], [role="combobox"], [role="link"], [role="listbox"], [role="menu"], [role="menuitem"], ' +
    '[role="menuitemradio"], [role="option"], [role="radio"], [role="switch"], [role="tab"], [role="textbox"], [tabindex]';
  if (await content.locator(":not(" + allowed + "), " + forbidden).count() !== 0) return false;
  return await content.locator(":scope > *").count() === n && await shown(content) === whole;
}
