// Per HTTP request, in the local REPL only. A protected turn has exactly one
// possible Send and obtains its chat ID during that Send's acknowledgement,
// never from the chat that happens to be on screen when a reply is ready.
function createSnapshotTurn() {
  let attempted = false;
  let dispatchedHref;
  let previous;
  let historyAccepted = false;
  const turns = continuation?.turns ?? 0;
  const nonce = request.turnNonce;
  snapshotRequire(/^gm-[a-f0-9]{32}$/.test(nonce) && request.prompt.includes(nonce));
  const owners = chat => chat.locator(".conversation-container");
  // Newer layouts use adjacent sibling sections with no legacy wrapper or
  // query-text classes. Pair by that sibling relation itself and fail closed
  // when neither layout is provable.
  const sectionQuestions = 'section[data-test-id="user-query"]';
  const sectionResponses = 'section[data-test-id="model-response"]';
  const pairedResponse = sectionQuestions + " + " + sectionResponses;
  async function layout(chat) {
    const legacy = await chat.locator("user-query, model-response").count();
    const sections = await chat.locator(sectionQuestions + ", " + sectionResponses).count();
    snapshotRequire(legacy === 0 || sections === 0);
    return sections ? "section" : legacy ? "legacy" : undefined;
  }
  // The application owns this sidebar control, not the message body. If a
  // fresh tab still reports the root after Send, only this visible selected
  // link can identify the assigned destination; never wait for an arbitrary ID.
  const conversations = 'conversations-list[data-test-id="all-conversations"] [role="navigation"]';
  const currentLink = conversations + ' [data-test-id="conversation"] a[aria-current="page"][href]';
  async function selectedChat(chat, root, deadline) {
    const link = chat.locator(currentLink);
    if (await link.count() !== 1 || !await link.isVisible()) return undefined;
    const raw = await link.getAttribute("href", { timeout: remainingTime(deadline) });
    if (!raw) return undefined;
    const address = new URL(raw, root);
    if (address.origin !== new URL(root).origin || address.search || address.hash) return undefined;
    const id = savedChatId(address.href) ?? /^\/app\/([A-Za-z0-9_-]{1,128})$/.exec(address.pathname)?.[1];
    return id ? root + "/" + id : undefined;
  }

  async function priorText(chat, deadline) {
    const kind = await layout(chat);
    if (kind === "legacy") {
      const exchange = owners(chat).nth(turns - 1);
      const response = exchange.locator("user-query ~ model-response");
      if (await exchange.locator("user-query").count() !== 1 || await response.count() !== 1) throw conversationMismatch("snapshot_prior_turn");
      return snapshotReply(response, deadline);
    }
    if (kind === "section") {
      const questions = await chat.locator(querySelector).count();
      const responses = await chat.locator(responseSelector).count();
      const pairs = await chat.locator(pairedResponse).count();
      if (questions !== responses || pairs !== responses || (responses !== turns && responses !== turns + 1)) {
        throw conversationMismatch("snapshot_prior_turn");
      }
      const response = chat.locator(pairedResponse).nth(turns - 1);
      if (await response.count() !== 1) throw conversationMismatch("snapshot_prior_turn");
      return snapshotReply(response, deadline);
    }
    throw conversationMismatch("snapshot_prior_turn");
  }

  async function history(chat, deadline, first) {
    const location = snapshotAddress(chat, savedHref);
    const kind = await layout(chat);
    if (kind === "legacy") {
      if (await owners(chat).count() !== turns || await chat.locator("user-query").count() !== turns ||
          await chat.locator("model-response").count() !== turns) throw conversationMismatch("snapshot_history_count");
      snapshotRequire(await chat.locator("user-query").filter({ hasText: nonce }).count() === 0);
    } else if (kind === "section") {
      if (await chat.locator(querySelector).count() !== turns || await chat.locator(responseSelector).count() !== turns ||
          await chat.locator(pairedResponse).count() !== turns) throw conversationMismatch("snapshot_history_count");
      snapshotRequire(await chat.locator(querySelector).filter({ hasText: nonce }).count() === 0);
    } else {
      snapshotRequire(turns === 0 && await chat.locator(querySelector).count() === 0 &&
        await chat.locator(responseSelector).count() === 0);
    }
    if (turns) {
      const text = await priorText(chat, deadline);
      if (first) previous = text;
      else if (!historyAccepted || previous !== text) throw conversationMismatch("snapshot_history_changed");
    }
    await snapshotIdentity(chat, deadline, location);
  }

  async function question(chat, deadline, requireResponse) {
    const kind = await layout(chat);
    if (kind === "legacy") {
      // hasText only tests membership of our own marker, never an assistant's
      // mention. The subsequent full-text read is limited to the last question.
      const questions = chat.locator("user-query");
      const marked = questions.filter({ hasText: nonce });
      snapshotRequire(await questions.count() === turns + 1 && await marked.count() === 1 && await owners(chat).count() === turns + 1);
      snapshotRequire(await questions.nth(turns).filter({ hasText: nonce }).count() === 1);
      const last = owners(chat).nth(turns);
      const query = last.locator("user-query").filter({ hasText: nonce });
      snapshotRequire(await query.count() === 1 && await query.isVisible());
      // Gemini folds a long question on screen but keeps every line in the
      // document. Each line is compared; the fold is never expanded.
      const content = query.locator(".query-text");
      snapshotRequire(await snapshotTextMatches(content, ".query-text-line", request.prompt, deadline, ".cdk-visually-hidden"));
      const match = owners(chat).filter({ has: marked });
      snapshotRequire(await match.count() === 1 && await match.locator("user-query").count() === 1);
      const responses = match.locator("user-query ~ model-response");
      const n = await responses.count();
      snapshotRequire((n === 1 || (!requireResponse && n === 0)) && await match.locator("model-response").count() === n &&
        await chat.locator("model-response").count() === turns + n);
      return responses;
    }
    snapshotRequire(kind === "section");
    // The section layout has no legacy wrapper or query-text markup. Compare
    // the whole question section's displayed text and pair it only with its
    // immediately following sibling response.
    const questions = chat.locator(querySelector);
    const marked = questions.filter({ hasText: nonce });
    snapshotRequire(await questions.count() === turns + 1 && await marked.count() === 1);
    snapshotRequire(await questions.nth(turns).filter({ hasText: nonce }).count() === 1);
    const query = questions.nth(turns);
    snapshotRequire(await query.isVisible());
    snapshotRequire(await snapshotTextMatches(query, ":scope > *", request.prompt, deadline));
    const responses = await chat.locator(responseSelector).count();
    const pairs = chat.locator(pairedResponse);
    const paired = await pairs.count();
    snapshotRequire(requireResponse ? responses === turns + 1 && paired === turns + 1
      : (responses === turns && paired === turns) || (responses === turns + 1 && paired === turns + 1));
    return pairs.nth(turns);
  }

  async function composer(chat, spec, deadline) {
    const editor = chat.locator(snapshotEditor);
    snapshotRequire(await editor.count() === 1 && await editor.isVisible());
    const quill = ((await editor.getAttribute("class", { timeout: remainingTime(deadline) })) ?? "").split(/\s+/).includes("ql-editor");
    // Quill keeps its paragraph-only layout. The section prompt input may hold
    // inline or BR lines verified line for line below, but neither may carry
    // controls or arbitrary page markup.
    const roots = quill ? "p,div,blockquote,h1,h2,h3,h4,h5,h6"
      : "p,div,blockquote,h1,h2,h3,h4,h5,h6,br,span,b,strong,i,em,u,s,sub,sup,code,a[href]";
    const controls = quill ? '[contenteditable="false"], .ql-cursor'
      : '[contenteditable="false"], [contenteditable=""], .ql-cursor, button, input, textarea, select, option, iframe, object, embed, ' +
        'svg, canvas, img, video, audio, script, style, link, meta, [role="button"], [role="checkbox"], [role="combobox"], ' +
        '[role="link"], [role="listbox"], [role="menu"], [role="menuitem"], [role="menuitemradio"], [role="option"], ' +
        '[role="radio"], [role="switch"], [role="tab"], [role="textbox"], [tabindex]';
    snapshotRequire(await editor.locator(":scope > :not(" + roots + "), " + controls).count() === 0);
    snapshotRequire(await snapshotTextMatches(editor, ":scope > *", request.prompt, deadline));
    const visibleButtons = chat.locator(spec.sendButton);
    if (await visibleButtons.count() === 0) return null;
    snapshotRequire(await visibleButtons.count() === 1 && await visibleButtons.isVisible());
    const declared = 'input-area-v2:has(' + snapshotEditor + '), form:has(' + snapshotEditor + ')';
    const parent = await chat.locator(declared).count() ? ':is(' + declared + ')'
      : ':not(body,html):has(> rich-textarea .ql-editor[role="textbox"][contenteditable="true"])';
    const owner = chat.locator(parent);
    snapshotRequire(await owner.count() === 1 && await owner.locator('[role="textbox"]').count() === 1);
    const selector = parent + " " + spec.sendButton;
    snapshotRequire(await chat.locator(selector).count() === 1);
    return selector;
  }

  async function inspect(chat, spec) {
    const deadline = spec.deadline;
    const expected = dispatchedHref ?? savedHref ?? spec.href;
    const identity = await snapshotIdentity(chat, deadline, expected);
    if (spec.action === "historyState") return { ...identity, turns: await chat.locator(responseSelector).count(),
      loading: await visibleMatch(chat.locator('[aria-busy="true"], [role="progressbar"]')) };
    if (spec.action === "history") {
      await history(chat, deadline, true);
      return identity;
    }
    if (spec.action === "reply" || spec.action === "progress") {
      snapshotRequire(dispatchedHref && identity.href === dispatchedHref);
      const response = await question(chat, deadline, spec.action === "reply");
      // question() already confirmed this prompt in the conversation.
      if (spec.action === "progress") return { ...identity, sent: true, generating: true, turns: await chat.locator(responseSelector).count() };
      if (turns && await priorText(chat, deadline) !== previous) throw conversationMismatch("snapshot_prior_changed");
      const text = await snapshotReply(response, deadline);
      await question(chat, deadline, true);
      snapshotRequire(await snapshotReply(response, deadline) === text);
      await snapshotIdentity(chat, deadline, dispatchedHref);
      return { ...identity, turns: turns + 1, text };
    }
    snapshotRequire(!attempted && (spec.action === "ready" || spec.action === "send"));
    await history(chat, deadline, false);
    const selector = await composer(chat, spec, deadline);
    if (!selector) return { ...identity, waitingForSend: true };
    if (spec.action === "ready") return identity;
    const picker = await snapshotDispatchPicker(spec.model, deadline);
    if (picker.pickerDrift || picker.pickerClosed) return { ...identity, ...picker };
    // Mark before issuing the action. A lost result is never permission to
    // send again, even if the root screen still appears empty afterwards.
    attempted = true;
    let priorSelection;
    const beforeSnapshot = async () => {
      snapshotRequire(await composer(chat, spec, deadline) === selector);
      if (turns) await history(chat, deadline, false);
      else {
        // A fresh protected turn can only be acknowledged through its newly
        // selected conversation. Do not click if the list is still hidden.
        const list = chat.locator(conversations);
        snapshotRequire(await list.count() === 1 && await list.isVisible());
        priorSelection = await selectedChat(chat, identity.href, deadline);
      }
      const final = await snapshotDispatchPicker(spec.model, deadline);
      if (final.pickerDrift || final.pickerClosed) throw new Error("web_model_mismatch");
    };
    await snapshotAction(chat, { selector, role: "button", beforeSnapshot }, "click", identity.href, deadline);
    const ack = Math.min(deadline, Date.now() + 5_000);
    let href = identity.href;
    if (!turns) {
      // The pre/post-action address is still the checked root. Learn the ID
      // from its newly selected chat, then require exactly that URL. If it
      // isn't identifiable now there was no verified send acknowledgement.
      snapshotAddress(chat, identity.href);
      href = await selectedChat(chat, identity.href, ack);
      snapshotRequire(href && href !== priorSelection && savedChatId(href));
    }
    await chat.locator(querySelector).filter({ hasText: nonce }).waitFor({ state: "visible", timeout: remainingTime(ack) });
    if (!turns && chat.url() === identity.href) await chat.waitForURL(href, { timeout: remainingTime(ack) });
    snapshotAddress(chat, href);
    await question(chat, ack, false);
    await snapshotIdentity(chat, ack, href);
    dispatchedHref = href;
    return { ...identity, href, clicked: true };
  }

  return {
    inspect,
    recheckHistory: (chat, deadline) => history(chat, deadline, false),
    get href() { return dispatchedHref; },
    get previous() { return previous; },
    acceptHistory() { snapshotRequire(turns && previous !== undefined && !historyAccepted); historyAccepted = true; },
  };
}
