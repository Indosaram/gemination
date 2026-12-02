// Runs in a local Aside REPL session that the driver owns. The driver supplies
// request as JSON data with this program, which checks the account and defines
// gemination.submit and gemination.finish. The driver runs each in its own REPL
// call. Gemini does not start answering while the REPL call that sent the
// prompt is still running, so submit returns as soon as the prompt is sent and
// leaves the tab open; closing the last tab would end the REPL session.
//
// The driver stops at 115 s and Aside stops each call at 120 s. Gemini's reply
// must finish within 110 s from this program's start, which leaves time to read
// it and close the tab before the driver deadline.
//
// Gemini Web sometimes accepts a prompt and shows its stop button without ever
// starting a reply. When the first chat still has no chat ID and no response
// 40 s after the prompt was sent, 45 s remain before the reply deadline and
// request.allowResend is true, finish prints GEMINATION_RESEND/1 and keeps the
// tab open, and the driver runs submit and finish once more in a new chat. The
// resend presses Enter only with 30 s left. The page sends a prompt at most
// twice, and a resend cannot repeat a tool's effect: the gateway receives only
// the reply of the attempt that answered.
//
// The model picker belongs to the account, so all its tabs show the same
// checked mode. request.webModel names a listed mode by its data-mode-id and
// label. Before filling the prompt, submit checks that mode in the request's
// own tab and sends only when the reopened picker shows it checked; otherwise
// it throws web_model_mismatch without sending. When the request ends, the tab
// puts the account's previous mode back unless the tab no longer shows this
// account or the user checked another mode meanwhile. A plain request uses the
// mode on screen and reads the picker only for request.listModels; a picker it
// cannot read never stops it. The reply frame lists the modes the picker
// showed in that submit.
const replyDeadline = Date.now() + 110_000;
const resendDecisionDelay = 40_000;
const resendDecisionMargin = 45_000;
const resendSendMargin = 30_000;
const stopButton = /^(?:Stop(?: generating| response)?|(?:대답|답변|응답|생성|모델)\s*(?:생성\s*)?(?:중지|멈추기))$/i;
const matches = (await googleAccounts.list()).filter(
  account => account.email.trim().toLowerCase() === request.email,
);
if (matches.length !== 1 || !Number.isSafeInteger(matches[0].accountId) || matches[0].accountId < 0) {
  throw new Error("account_unavailable");
}
const accountPath = "/u/" + matches[0].accountId + "/app";
let tab;
// The address the tab showed and the time when the latest prompt was sent.
let sentHref;
let sentAt;
// The modes the picker listed in the latest submit, and the mode to put back.
let models;
let restore;

// Google answers unusual traffic from a network with its /sorry/ page instead
// of Gemini. The program never interacts with that page: it throws
// google_sorry, and the gateway stops every account on the machine for a
// cooldown.
function checkGooglePage(href) {
  const url = new URL(href);
  if (/^(?:www\.)?google\.[a-z.]+$/.test(url.hostname) && url.pathname.startsWith("/sorry")) throw new Error("google_sorry");
}

// Throws account_mismatch unless href is this account's Gemini chat. A fresh
// chat must be the chat root itself.
function checkAddress(href, freshChat) {
  checkGooglePage(href);
  const url = new URL(href);
  const chatRoot = matches[0].accountId === 0 && /^\/app(?:\/|$)/.test(url.pathname) ? "/app" : accountPath;
  const correctPath = url.pathname === chatRoot || (!freshChat && url.pathname.startsWith(chatRoot + "/"));
  if (url.origin !== "https://gemini.google.com" || !correctPath) throw new Error("account_mismatch");
}

// Throws account_mismatch unless the account link's label names this account.
function checkLabel(label) {
  const address = label?.match(/\(([^()\s]+@[^()\s]+)\)\s*$/)?.[1];
  if (address?.toLowerCase() !== request.email) throw new Error("account_mismatch");
}

async function verifyAccount(freshChat) {
  checkAddress(tab.url(), freshChat);
  const account = tab.locator('a.mavatar-footer-left[aria-label][href^="https://accounts.google.com/"]');
  let label;
  if (freshChat) {
    await account.waitFor({ state: "visible", timeout: 12000 });
    label = await account.getAttribute("aria-label");
  } else {
    // The final check shares the reply budget, so a late reply still ends as browser_timeout.
    await beforeDeadline(timeout => account.waitFor({ state: "visible", timeout }));
    label = await beforeDeadline(timeout => account.getAttribute("aria-label", { timeout }));
  }
  checkLabel(label);
}

function isTimeout(error) {
  return /time(?:d )?out/i.test(String(error?.message));
}

// Gemini's reply waits share the remaining budget: run gets the milliseconds
// left. A timeout is reported as browser_timeout so the gateway can answer 504
// instead of a generic failure.
async function beforeDeadline(run) {
  try {
    return await run(Math.max(1, replyDeadline - Date.now()));
  } catch (error) {
    if (isTimeout(error)) {
      checkGooglePage(tab.url());
      throw new Error("browser_timeout");
    }
    throw error;
  }
}

const modeMenu = '[data-test-id="bard-mode-menu-button"]';
const modeItems = '[role="menuitemradio"][data-mode-id]';
// Picker steps share the reply budget, so putting a mode back never holds a
// reply past the driver deadline.
const pickerTimeout = () => Math.max(1, Math.min(5_000, replyDeadline - Date.now()));

// Opens the picker, reads the checked mode ID and the listed modes in menu
// order, and closes it again.
async function readPicker() {
  await tab.locator(modeMenu).click({ timeout: pickerTimeout() });
  const checked = tab.locator(modeItems + '[aria-checked="true"]');
  let id;
  const listed = [];
  try {
    await checked.waitFor({ state: "visible", timeout: pickerTimeout() });
    id = await checked.getAttribute("data-mode-id", { timeout: pickerTimeout() });
    const items = tab.locator(modeItems);
    for (let i = 0, count = await items.count(); i < count; i++) {
      listed.push(await items.nth(i).evaluate(node => ({
        id: node.getAttribute("data-mode-id"),
        label: (node.querySelector(".mode-title")?.textContent ?? "").replace(/\s+/g, " ").trim(),
      })));
    }
  } finally {
    await checked.press("Escape", { timeout: pickerTimeout() });
    await checked.waitFor({ state: "hidden", timeout: pickerTimeout() });
  }
  const ids = new Set(listed.map(mode => mode.id));
  if (!ids.has(id) || ids.size !== listed.length || listed.some(mode => !/^[a-f0-9]{16}$/.test(mode.id) || !mode.label)) {
    throw new Error("web_model_mismatch");
  }
  return { id, listed };
}

// Clicks a listed mode, which also closes the picker.
async function chooseMode(id) {
  await tab.locator(modeMenu).click({ timeout: pickerTimeout() });
  const option = tab.locator('[role="menuitemradio"][data-mode-id="' + id + '"]');
  await option.click({ timeout: pickerTimeout() });
  await option.waitFor({ state: "hidden", timeout: pickerTimeout() });
}

// Returns only when the picker shows request.webModel checked under its label.
async function selectWebModel() {
  const wanted = request.webModel;
  const lists = picker => picker.listed.some(mode => mode.id === wanted.id && mode.label === wanted.label);
  let picker = await readPicker();
  if (!lists(picker)) throw new Error("web_model_mismatch");
  if (picker.id !== wanted.id) {
    restore = { original: picker.id, selected: wanted.id };
    await chooseMode(wanted.id);
    picker = await readPicker();
    if (picker.id !== wanted.id || !lists(picker)) throw new Error("web_model_mismatch");
  }
  models = picker.listed;
}

// Puts the account's previous mode back once, in this tab. It touches the
// picker only while the tab shows this account and the request's mode is still
// checked, and it never replaces the request's own outcome.
async function putBack() {
  const pending = restore;
  restore = undefined;
  if (!pending) return;
  try {
    await verifyAccount(false);
    if ((await readPicker()).id === pending.selected) await chooseMode(pending.original);
  } catch {
    // The request's outcome stands; the account keeps the request's mode.
  }
}

globalThis.gemination = {
  // Opens a new chat and sends the prompt. The tab is closed only on failure.
  // A resend opens its tab before closing the stalled one, because closing the
  // session's last tab would end the REPL session.
  async submit() {
    const stalled = tab;
    // The program's only navigation: a new tab at this account's chat root.
    // Every check and read after it uses this tab's address and DOM.
    tab = await openTab("https://gemini.google.com" + accountPath);
    try {
      if (stalled) await closeTab(stalled);
      await snapshot(tab, { interactive: true });
      await verifyAccount(true);
      const editor = tab.getByRole("textbox", { name: /Gemini/i });
      await editor.waitFor({ state: "visible", timeout: 12000 });
      if (await tab.locator("model-response").count()) throw new Error("expected_new_chat");
      models = undefined;
      if (request.webModel) {
        try {
          await selectWebModel();
        } catch {
          checkGooglePage(tab.url());
          throw new Error("web_model_mismatch");
        }
      } else if (request.listModels) {
        try {
          models = (await readPicker()).listed;
        } catch {
          // A plain request sends with the mode on screen and lists no modes.
        }
      }
      await editor.fill(request.prompt);
      await verifyAccount(true);
      if (stalled && replyDeadline - Date.now() < resendSendMargin) throw new Error("browser_timeout");
      sentHref = tab.url();
      await editor.press("Enter");
      sentAt = Date.now();
    } catch (error) {
      await putBack();
      await closeTab(tab);
      throw error;
    }
  },

  // Waits for the reply, prints it as one GEMINATION_REPLY/1 frame and closes the tab.
  async finish() {
    let resend = false;
    try {
      // Use the response toolbar and the composer's generation state before reading the answer.
      const completed = tab.locator("model-response message-actions copy-button button");
      const decideAt = sentAt + resendDecisionDelay;
      // A resend is sent at least 40 s after the start, so its own decision would
      // leave less than the margin: the page resends a prompt at most once.
      if (request.allowResend === true && replyDeadline - decideAt >= resendDecisionMargin) {
        let started = true;
        try {
          await completed.waitFor({ state: "visible", timeout: Math.max(1, decideAt - Date.now()) });
        } catch (error) {
          if (!isTimeout(error)) throw error;
          checkGooglePage(tab.url());
          // Gemini gives an accepted prompt a chat ID in the address and a response element.
          started = replyDeadline - Date.now() < resendDecisionMargin || tab.url() !== sentHref ||
            await tab.locator("model-response").count() > 0;
        }
        if (!started) {
          resend = true;
          console.log("GEMINATION_RESEND/1");
          return;
        }
      }
      await beforeDeadline(timeout => completed.waitFor({ state: "visible", timeout }));
      const stop = tab.getByRole("button", { name: stopButton });
      await beforeDeadline(timeout => stop.waitFor({ state: "hidden", timeout }));
      await verifyAccount(false);
      const responses = tab.locator("model-response");
      if (await responses.count() !== 1) throw new Error("ambiguous_response");
      const answer = tab.locator("model-response message-content .markdown");
      const blocks = await answer.count();
      const parts = [];
      for (let i = 0; i < blocks; i++) {
        // Each block is read with the address and the account link of the same
        // document, so a navigation after verifyAccount cannot hand over
        // another account's reply.
        const block = await answer.nth(i).evaluate(root => {
          // Recover fenced code as well as prose. Gemini renders fences as HTML and
          // drops their labels. The gateway runs only a column-0 fence carrying the
          // request nonce, so quoted and listed content keeps its markdown prefix.
          // A list item continues at four spaces, so no fence inside it can open
          // or close a top-level fence. Only a rendered code block may write a
          // fence line: its lines carry a private marker while rendering, and any
          // other line that would open or close a fence, such as backticks or
          // tildes written in a paragraph, is escaped with a backslash.
          const own = String.fromCharCode(1);
          function prefixLines(text, first, rest) {
            return text.split("\n").map((line, index) => (index ? rest : first) + line).join("\n");
          }
          function render(node) {
            if (node.nodeType === Node.TEXT_NODE) return (node.textContent || "").replaceAll(own, "");
            if (!(node instanceof Element) || node.matches('button,script,style,[aria-hidden="true"]')) return "";
            if (node.matches("code-block,pre")) {
              const pre = node.matches("pre") ? node : node.querySelector("pre");
              if (pre) {
                const code = pre.querySelector("code") || pre;
                const content = (code.textContent || "").replaceAll(own, "");
                const tag = [code, pre, node].flatMap(el => [el.getAttribute("data-language"),
                  ...Array.from(el.classList).filter(c => c.startsWith("language-")).map(c => c.slice(9))])
                  .find(value => value && /^[\w+#.-]{1,40}$/.test(value));
                const fenceLength = Array.from(content.matchAll(/\x60+/g)).reduce((size, run) => Math.max(size, run[0].length + 1), 3);
                const fence = String.fromCharCode(96).repeat(fenceLength);
                return "\n\n" + prefixLines(fence + (tag || "") + "\n" + content.trimEnd() + "\n" + fence, own, own) + "\n\n";
              }
            }
            const children = Array.from(node.childNodes, render).join("");
            if (node.matches("br")) return "\n";
            if (node.matches("li")) return "\n" + prefixLines(children.trim(), "- ", "    ");
            if (node.matches("blockquote")) return "\n\n" + prefixLines(children.trim(), "> ", "> ") + "\n\n";
            if (node.matches("td,th")) return children.trim() + "\t";
            if (node.matches("code")) return String.fromCharCode(96) + children + String.fromCharCode(96);
            if (node.matches("a[href]")) return "[" + children + "](" + node.getAttribute("href").replaceAll(own, "") + ")";
            if (node.matches("p,div,section,tr,ul,ol,h1,h2,h3,h4,h5,h6")) return "\n\n" + children.trim() + "\n\n";
            return children;
          }
          const text = Array.from(root.childNodes, render).join("").trim().split("\n")
            .map(line => line.startsWith(own) ? line : line.replace(/^( {0,3})(\x60{3}|~{3})/, "$1\\$2"))
            .join("\n").replaceAll(own, "");
          // The function runs in the page, so it repeats verifyAccount's selector.
          const account = document.querySelector('a.mavatar-footer-left[aria-label][href^="https://accounts.google.com/"]');
          return { href: location.href, label: account?.getAttribute("aria-label"), text };
        });
        checkAddress(block.href, false);
        checkLabel(block.label);
        if (block.text) parts.push(block.text);
      }
      if (!parts.length) throw new Error("empty_response");
      console.log("GEMINATION_REPLY/1 " + JSON.stringify({ text: parts.join("\n\n"), models }));
    } finally {
      if (!resend) {
        await putBack();
        await closeTab(tab);
      }
    }
  },
};
