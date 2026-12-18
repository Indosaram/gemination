// Runs in the driver's local REPL, not in the page. Protected tabs expose the
// visible UI through Aside's snapshots and locators; never inject page code or
// read form values, hidden content, clipboard data or the tab's full markup.
const snapshotEditor = ':is(rich-textarea .ql-editor[role="textbox"][contenteditable="true"], [data-test-id="prompt-input"][role="textbox"][contenteditable="true"])';

function snapshotRequire(ok) {
  if (!ok) throw new Error("aside_scripts_blocked");
}

function snapshotAddress(chat, expected) {
  const href = chat.url();
  checkAddress(href, false, null);
  const root = accountId === 0 && href === "https://gemini.google.com/app" ? href : chatRoot;
  snapshotRequire(href === root || savedChatId(href));
  if (expected) snapshotRequire(href === (typeof expected === "string" ? expected : expected.root));
  if (expected?.watch) snapshotRequire(!expected.watch.changed);
  return href;
}

async function visibleMatch(locator) {
  for (let i = 0, count = await locator.count(); i < count; i++) {
    if (await locator.nth(i).isVisible()) return true;
  }
  return false;
}

async function snapshotIdentity(chat, deadline, expected) {
  const href = snapshotAddress(chat, expected);
  if (await visibleMatch(chat.locator(challengeSelector))) {
    googleSorry = true;
    throw new Error("google_sorry");
  }
  if (await visibleMatch(chat.locator('input[type="password"], input[autocomplete="one-time-code"]'))) {
    snapshotUnsafe = true;
    throw new Error("account_mismatch");
  }
  const label = await accountLabelAt(chat, deadline);
  checkLabel(label);
  snapshotRequire(snapshotAddress(chat, expected) === href);
  return { href, label };
}

// A selector-scoped snapshot includes the URL and published accessibility refs.
// Only a ref token between the quoted accessible name and the control's quoted
// on-screen text, which Aside prints after ": " when the two differ, identifies
// a control.
async function snapshotAt(chat, expected, selector, deadline) {
  const href = snapshotAddress(chat, expected);
  const { tree } = await withinDeadline(() => snapshot(chat, { selector, interactive: true }), deadline);
  const urls = typeof tree === "string" ? [...tree.matchAll(/^- title: "(?:\\.|[^"\\\n])*" \[url=([^\]\s]+)\]$/gm)] : [];
  snapshotRequire(urls.length === 1 && urls[0][1] === href && snapshotAddress(chat, expected) === href);
  return tree;
}


async function snapshotAction(chat, target, action, expected, deadline, validate) {
  if (target.beforeSnapshot) await target.beforeSnapshot();
  const before = await snapshotIdentity(chat, deadline, expected);
  const located = chat.locator(target.selector);
  const count = await located.count();
  const index = target.index ?? 0;
  snapshotRequire(count > index && (target.index !== undefined || count === 1));
  const tree = await snapshotAt(chat, expected, target.scope ?? target.selector, deadline);
  if (!target.scope) {
    const roots = tree.split("\n").filter(line => /^- (?!title:)/.test(line));
    snapshotRequire(roots.length === 1 && roots[0].startsWith("- " + target.role + " "));
  }
  const rows = [...tree.matchAll(/^\s*- (button|textbox|menuitemradio|menuitem)(?: "(?:\\.|[^"\\\n])*")?((?: \[[^\]\n]*\])+)\s*(?::(?: "(?:\\.|[^"\\\n])*")?)?$/gm)]
    .filter(row => row[1] === target.role);
  snapshotRequire(rows.length === count);
  const refs = [...rows[index][2].matchAll(/ \[ref=(e[0-9]+)\]/g)];
  snapshotRequire(refs.length === 1);
  const ref = chat.locator(refs[0][1]);
  snapshotRequire(await ref.isVisible());
  if (validate) await validate(ref);
  snapshotRequire(snapshotAddress(chat, expected) === before.href && await located.count() === count);
  // Only picker input issued by restoration can outlive cancellation. An
  // ordinary action already waiting on a ref must not gain that permission.
  if (action === "fill" && await ref.getAttribute("data-test-id", { timeout: remainingTime(deadline) }) === "prompt-input") {
    // The section layout's editor is not Quill. Do not overwrite a draft whose
    // earlier request was never confirmed; legacy Quill keeps its fill behavior.
    const draft = await ref.innerText({ timeout: remainingTime(deadline) });
    if (typeof draft !== "string" || draft.trim() !== "") throw conversationMismatch("existing_draft");
  }
  active(target.forRestore);
  const timeout = remainingTime(deadline);
  try {
    if (action === "fill") await enterPrompt(ref, chat, deadline);
    else if (action === "Escape") await ref.press("Escape", { timeout });
    else await ref.click({ timeout });
    // A changed address cannot authorize another action. Even a fresh Send
    // must first be acknowledged in the screen from which we issued it.
    await snapshotAt(chat, before.href, accountSelector, deadline);
    await snapshotIdentity(chat, deadline, expected);
  } catch (error) {
    snapshotUnsafe = true;
    checkGooglePage(chat.url());
    if (googleSorry || error?.message === "account_mismatch") throw error;
    throw new Error("aside_scripts_blocked");
  }
}

// A fresh root used for restoration must not have navigated or reloaded since
// it was checked. If navigation notifications are unavailable, do not restore.
async function watchSnapshotRoot(chat, deadline) {
  const root = snapshotAddress(chat);
  snapshotRequire(!savedChatId(root));
  const watch = { changed: false };
  const moved = () => { watch.changed = true; };
  chat.waitForEvent("framenavigated", { timeout: remainingTime(deadline) }).then(moved, moved);
  const location = { root, watch };
  await snapshotAt(chat, location, accountSelector, deadline);
  await snapshotIdentity(chat, deadline, location);
  return location;
}
