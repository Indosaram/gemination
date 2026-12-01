// Runs inside an owned local Aside REPL. The driver supplies request as JSON data.
const matches = (await googleAccounts.list()).filter(
  account => account.email.trim().toLowerCase() === request.email,
);
if (matches.length !== 1 || !Number.isSafeInteger(matches[0].accountId) || matches[0].accountId < 0) {
  throw new Error("account_unavailable");
}
const accountPath = "/u/" + matches[0].accountId + "/app";
const tab = await openTab("https://gemini.google.com" + accountPath);

async function verifyAccount(freshChat) {
  const url = new URL(tab.url());
  const chatRoot = matches[0].accountId === 0 && /^\/app(?:\/|$)/.test(url.pathname) ? "/app" : accountPath;
  const correctPath = url.pathname === chatRoot || (!freshChat && url.pathname.startsWith(chatRoot + "/"));
  if (url.origin !== "https://gemini.google.com" || !correctPath) throw new Error("account_mismatch");
  const account = tab.locator('a.mavatar-footer-left[aria-label][href^="https://accounts.google.com/"]');
  await account.waitFor({ state: "visible", timeout: 12000 });
  const label = await account.getAttribute("aria-label");
  const address = label?.match(/\(([^()\s]+@[^()\s]+)\)\s*$/)?.[1];
  if (address?.toLowerCase() !== request.email) throw new Error("account_mismatch");
}

try {
  await snapshot(tab, { interactive: true });
  await verifyAccount(true);
  const editor = tab.getByRole("textbox", { name: /Gemini/i });
  await editor.waitFor({ state: "visible", timeout: 12000 });
  const responses = tab.locator("model-response");
  if (await responses.count()) throw new Error("expected_new_chat");
  await editor.fill(request.prompt);
  await verifyAccount(true);
  await editor.press("Enter");

  // Use the response toolbar and the composer's generation state before reading the answer.
  const completed = tab.locator("model-response message-actions copy-button button");
  await completed.waitFor({ state: "visible", timeout: 90000 });
  const stop = tab.getByRole("button", { name: /^(?:Stop(?: generating| response)?|(?:답변|응답|생성|모델)\s*(?:생성\s*)?(?:중지|멈추기))$/i });
  await stop.waitFor({ state: "hidden", timeout: 90000 });
  await verifyAccount(false);
  if (await responses.count() !== 1) throw new Error("ambiguous_response");
  const answer = tab.locator("model-response message-content .markdown");
  const blocks = await answer.count();
  const parts = [];
  for (let i = 0; i < blocks; i++) {
    const text = await answer.nth(i).evaluate(root => {
      // Recover fenced code as well as prose. Gemini renders fences as HTML,
      // and the upstream OpenAI adapter parses the tool_call language marker.
      function render(node) {
        if (node.nodeType === Node.TEXT_NODE) return node.textContent || "";
        if (!(node instanceof Element) || node.matches('button,script,style,[aria-hidden="true"]')) return "";
        if (node.matches("code-block,pre")) {
          const pre = node.matches("pre") ? node : node.querySelector("pre");
          if (pre) {
            const code = pre.querySelector("code") || pre;
            const content = code.textContent || "";
            const tag = [code, pre, node].flatMap(el => [el.getAttribute("data-language"),
              ...Array.from(el.classList).filter(c => c.startsWith("language-")).map(c => c.slice(9))])
              .find(value => value && /^[\w+#.-]{1,40}$/.test(value));
            const toolLabel = !tag && Array.from(node.querySelectorAll("span")).some(
              el => !pre.contains(el) && el.textContent?.trim() === "tool_call",
            );
            const fenceLength = Array.from(content.matchAll(/\x60+/g)).reduce((size, run) => Math.max(size, run[0].length + 1), 3);
            const fence = String.fromCharCode(96).repeat(fenceLength);
            return "\n\n" + fence + (tag || (toolLabel ? "tool_call" : "")) + "\n" + content.trimEnd() + "\n" + fence + "\n\n";
          }
        }
        const children = Array.from(node.childNodes, render).join("");
        if (node.matches("br")) return "\n";
        if (node.matches("li")) return "\n- " + children.trim();
        if (node.matches("td,th")) return children.trim() + "\t";
        if (node.matches("code")) return String.fromCharCode(96) + children + String.fromCharCode(96);
        if (node.matches("a[href]")) return "[" + children + "](" + node.getAttribute("href") + ")";
        if (node.matches("p,div,section,tr,ul,ol,blockquote,h1,h2,h3,h4,h5,h6")) return "\n\n" + children.trim() + "\n\n";
        return children;
      }
      return Array.from(root.childNodes, render).join("").trim();
    });
    if (text) parts.push(text);
  }
  if (!parts.length) throw new Error("empty_response");
  console.log("GEMINATION_REPLY/1 " + JSON.stringify({ text: parts.join("\n\n") }));
} finally {
  await closeTab(tab);
}
