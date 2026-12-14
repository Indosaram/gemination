(function () {
  "use strict";

  const I18N = window.GeminationI18n;
  const t = (key, params) => I18N.t(key, params);

  const csrfMeta = document.querySelector('meta[name="gemination-csrf"]');
  const CSRF_TOKEN = csrfMeta ? csrfMeta.getAttribute("content") || "" : "";

  const VIEW_KEYS = {
    workspace: "nav.workspace",
    connect: "nav.connect",
    files: "nav.files",
    activity: "nav.activity",
    settings: "nav.settings",
  };

  let state = null;

  let currentView = "workspace";
  let explorerRoot = "";
  let explorerPath = "";
  let explorerParent = null;
  let tunnelRadioInitialized = false;
  let toastTimer = null;
  let consecutiveFailures = 0;
  let statusRequestId = 0;
  let lastAppliedStatusRequest = 0;
  let renderedStudioProfile = null;
  let renderedChatUrl = "";
  let studioBusy = false;
  let lastFileReceiptsKey = "";
  let lastRootsKey = "";
  let lastClientsKey = "";
  let lastEventsKey = "";
  let lastProcessesKey = "";
  let lastRecentAuditKey = "";
  let lastFullAuditKey = "";
  let lastAuditFilterKey = "";
  let lastLocalClientsKey = "";
  let lastAccountsKey = "";
  let lastSnippetJson = "";

  const shellEl = document.getElementById("appShell");
  const sidebarEl = document.getElementById("sidebar");
  const sidebarToggleEl = document.getElementById("sidebarToggle");
  const drawerBackdropEl = document.getElementById("drawerBackdrop");
  const toastEl = document.getElementById("toast");
  const mobileMedia = window.matchMedia("(max-width: 900px)");
  const composerRootSelect = document.getElementById("composerRootSelect");
  const studioChatInput = document.getElementById("studioChatUrl");
  const composerCopiedPrompt = document.getElementById("composerCopiedPrompt");
  const starPopupEl = document.getElementById("starPromptPopup");
  const STAR_STORAGE_KEY = "gemination-star-prompt-v1";
  let starPromptScheduled = false;

  function isStarDismissed() {
    try {
      return localStorage.getItem(STAR_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  }

  function dismissStarPopup() {
    try {
      localStorage.setItem(STAR_STORAGE_KEY, "1");
    } catch {
      /* private mode */
    }
    if (starPopupEl) starPopupEl.hidden = true;
  }

  function maybeShowStarPopup() {
    if (!starPopupEl || starPromptScheduled || isStarDismissed()) return;
    starPromptScheduled = true;
    setTimeout(() => {
      if (!isStarDismissed()) {
        starPopupEl.hidden = false;
      }
    }, 1200);
  }

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, 2800);
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("gemination-theme", theme);
    const useEl = document.querySelector("#themeIcon use");
    if (useEl) {
      useEl.setAttribute("href", theme === "dark" ? "#i-sun" : "#i-moon");
    }
  }

  const savedTheme = localStorage.getItem("gemination-theme") || "dark";
  applyTheme(savedTheme === "light" ? "light" : "dark");

  const langSelectEl = document.getElementById("langSelect");
  if (langSelectEl) langSelectEl.value = I18N.getLocale();
  I18N.applyStatic(document);

  function syncSidebarAccessibility() {
    if (mobileMedia.matches) {
      const open = shellEl.classList.contains("is-mobile-open");
      drawerBackdropEl.hidden = !open;
      sidebarEl.setAttribute("aria-hidden", open ? "false" : "true");
      if ("inert" in sidebarEl) {
        sidebarEl.inert = !open;
      }
      sidebarToggleEl.setAttribute("aria-expanded", open ? "true" : "false");
    } else {
      const collapsed = shellEl.classList.contains("is-collapsed");
      shellEl.classList.remove("is-mobile-open");
      drawerBackdropEl.hidden = true;
      sidebarEl.setAttribute("aria-hidden", collapsed ? "true" : "false");
      if ("inert" in sidebarEl) {
        sidebarEl.inert = collapsed;
      }
      sidebarToggleEl.setAttribute("aria-expanded", collapsed ? "false" : "true");
    }
  }

  function closeMobileDrawer(returnFocus = false) {
    if (!shellEl.classList.contains("is-mobile-open")) return;
    shellEl.classList.remove("is-mobile-open");
    syncSidebarAccessibility();
    if (returnFocus) {
      sidebarToggleEl.focus();
    }
  }

  mobileMedia.addEventListener("change", () => {
    syncSidebarAccessibility();
  });
  syncSidebarAccessibility();

  async function apiGet(path) {
    const res = await fetch(path, { cache: "no-store" });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || t("common.requestFailed"));
    }
    return data;
  }

  async function apiPost(path, body = {}) {
    const res = await fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gemination-Local-Token": CSRF_TOKEN,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || t("common.requestFailed"));
    }
    return data;
  }

  function setBusy(btn, busy, busyText) {
    if (!btn) return;
    if (btn.classList.contains("btn-icon")) {
      btn.disabled = busy;
      btn.setAttribute("aria-busy", busy ? "true" : "false");
      return;
    }
    if (busy) {
      const span = btn.querySelector("span");
      btn.dataset.origLabel = span ? span.textContent || "" : btn.textContent || "";
      btn.disabled = true;
      btn.setAttribute("aria-busy", "true");
      if (busyText) {
        if (span) span.textContent = busyText;
        else btn.textContent = busyText;
      }
    } else {
      btn.disabled = false;
      btn.setAttribute("aria-busy", "false");
      if (btn.dataset.origLabel !== undefined) {
        const span = btn.querySelector("span");
        if (span) span.textContent = btn.dataset.origLabel;
        else btn.textContent = btn.dataset.origLabel;
        delete btn.dataset.origLabel;
      }
    }
  }

  // Every approved folder, writable ones first. Read-only folders can be browsed too.
  function approvedRoots(config) {
    const writable = Array.isArray(config.roots) ? config.roots : [];
    const readonly = Array.isArray(config.readonlyRoots) ? config.readonlyRoots : [];
    return Array.from(new Set([...writable, ...readonly]));
  }

  function switchView(viewName) {
    if (!VIEW_KEYS[viewName]) return;
    currentView = viewName;
    document.getElementById("topbarTitle").textContent = t(VIEW_KEYS[viewName]);

    document.querySelectorAll(".nav-item").forEach((btn) => {
      const active = btn.getAttribute("data-view") === viewName;
      btn.classList.toggle("is-active", active);
      if (active) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });
    document.querySelectorAll(".view").forEach((panel) => {
      const match = panel.getAttribute("data-view-panel") === viewName;
      panel.classList.toggle("is-active", match);
      panel.hidden = !match;
    });

    closeMobileDrawer(false);

    const browsable = state ? approvedRoots(state.config) : [];
    if (viewName === "files" && browsable.length > 0) {
      if (!explorerRoot || !browsable.includes(explorerRoot)) {
        explorerRoot = browsable[0];
        explorerPath = explorerRoot;
        explorerParent = null;
      }
      void loadExplorer();
    }
  }

  function renderAuditRows(tbody, entries, emptyMessage) {
    tbody.replaceChildren();
    if (!entries || entries.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 5;
      td.className = "muted-meta";
      td.textContent = emptyMessage || t("audit.empty");
      tr.append(td);
      tbody.append(tr);
      return;
    }

    for (const entry of entries) {
      const tr = document.createElement("tr");
      const tdTime = document.createElement("td");
      tdTime.textContent = new Date(entry.ts).toLocaleTimeString(I18N.intlLocale());

      const tdTool = document.createElement("td");
      tdTool.textContent = entry.tool;

      const tdOk = document.createElement("td");
      if (entry.ok && ["write_file", "edit_file", "undo_file", "trash_file", "move_file"].includes(entry.tool)) {
        tdOk.textContent = t("audit.receiptOk");
      } else {
        tdOk.className = entry.ok ? "cell-ok" : "cell-err";
        tdOk.textContent = entry.ok ? "OK" : "ERR";
      }

      const tdDur = document.createElement("td");
      tdDur.textContent = `${entry.durationMs}ms`;

      const tdSum = document.createElement("td");
      let summaryText = entry.summary || "";
      if (entry.maskedSecrets && entry.maskedSecrets.length > 0) {
        summaryText += ` ${t("audit.masked", { list: entry.maskedSecrets.join(", ") })}`;
      }
      if (entry.error) {
        summaryText += ` — ${entry.error}`;
      }
      tdSum.textContent = summaryText;

      tr.append(tdTime, tdTool, tdOk, tdDur, tdSum);
      tbody.append(tr);
    }
  }

  function formatRootOptionLabel(rootPath) {
    if (!rootPath || rootPath.length <= 32) return rootPath;
    const sep = rootPath.includes("\\") ? "\\" : "/";
    const parts = rootPath.split(/[/\\]+/).filter(Boolean);
    if (parts.length <= 2) return rootPath;
    const tail = parts.slice(-2).join(sep);
    return tail.length <= 28 ? `...${sep}${tail}` : parts[parts.length - 1];
  }

  function formatTunnelLabel(mode) {
    switch (mode) {
      case "tailscale":
        return "Tailscale Funnel";
      case "quick":
        return "Quick Tunnel";
      case "custom":
        return t("tunnel.custom");
      default:
        return t("tunnel.localOnly");
    }
  }

  function describeOAuthConnection(data) {
    const summary = data?.oauthSummary;
    switch (summary?.connectionState) {
      case "connected": {
        const { at, clientName } = summary.lastSuccessfulMcpRequest;
        return [
          t("oauth.connected"),
          t("oauth.lastCall", { at: new Date(at).toLocaleString(I18N.intlLocale()), client: clientName }),
          "is-ok",
        ];
      }
      case "token_issued":
        return [t("oauth.tokenIssued"), t("oauth.tokenIssuedDesc"), "is-warn"];
      case "approval_pending":
        if (summary.pendingTokenExchange) {
          return [t("oauth.approvalExchanged"), t("oauth.approvalExchangedDesc"), "is-warn"];
        }
        return [
          data.latestPin ? t("oauth.approvalPendingPin") : t("oauth.approvalPending"),
          t("oauth.approvalPendingDesc"),
          "is-warn",
        ];
      case "denied":
        return [t("oauth.denied"), t("oauth.deniedDesc"), "is-err"];
      case "cancelled":
        return [t("oauth.cancelled"), t("oauth.cancelledDesc"), "is-warn"];
      case "disconnected":
        return [t("oauth.disconnected"), t("oauth.disconnectedDesc"), ""];
      default:
        return [t("oauth.unavailable"), t("oauth.unavailableDesc"), "is-warn"];
    }
  }

  function renderOAuthConnection(data) {
    const [label, detail, tone] = describeOAuthConnection(data);
    document.getElementById("readyOAuthText").textContent = label;
    document.getElementById("readyOAuthSub").textContent = detail;
    const pill = document.getElementById("connOAuthState");
    pill.className = tone ? `status-pill ${tone}` : "status-pill";
    pill.textContent = label;
    document.getElementById("connOAuthDetail").textContent = detail;
    setChecklistStatus("Connector", label, detail, tone);
  }

  function setChecklistStatus(item, label, detail, tone = "") {
    const pill = document.getElementById(`checklist${item}Status`);
    pill.className = tone ? `status-pill ${tone}` : "status-pill";
    pill.textContent = label;
    document.getElementById(`checklist${item}Detail`).textContent = detail;
  }

  function syncStudioControls() {
    const disabled = studioBusy || consecutiveFailures > 0 || !state?.studioState || state.accounts?.available === false;
    const newChatButton = document.getElementById("btnLaunchNewChat");
    const forgetChatButton = document.getElementById("btnForgetChat");
    newChatButton.hidden = !renderedChatUrl;
    forgetChatButton.hidden = !renderedChatUrl;
    composerRootSelect.disabled = disabled || !composerRootSelect.value;
    document.getElementById("btnLaunchTask").disabled = composerRootSelect.disabled;
    newChatButton.disabled = composerRootSelect.disabled;
    studioChatInput.disabled = disabled;
    const draft = studioChatInput.value.trim();
    document.getElementById("btnSaveChat").disabled = disabled || !draft || draft === renderedChatUrl;
    forgetChatButton.disabled = disabled;
    document.getElementById("btnChecklistChat").disabled = disabled;
  }

  function setComposerLaunchStatus(message) {
    const status = document.getElementById("composerLaunchStatus");
    status.textContent = message;
    status.hidden = !message;
  }

  function showClipboardFallback(prompt) {
    composerCopiedPrompt.value = prompt;
    document.getElementById("composerClipboardFallback").hidden = !prompt;
  }

  function renderStudio(data) {
    if (!data) {
      for (const item of ["Root", "Write", "Chat"]) setChecklistStatus(item, t("status.unknown"), "", "is-warn");
      syncStudioControls();
      return;
    }
    const prefs = data.studioState;
    const profile = prefs?.profile ?? null;
    const profileChanged = profile !== renderedStudioProfile;
    const chatUrl = prefs?.geminiChatUrl || "";
    if (profileChanged) {
      setComposerLaunchStatus("");
      showClipboardFallback("");
    }
    if (profileChanged || studioChatInput.value === renderedChatUrl) studioChatInput.value = chatUrl;
    renderedStudioProfile = profile;
    renderedChatUrl = chatUrl;

    const roots = data.studioRoots;
    const previousRoot = composerRootSelect.value;
    if (Array.from(composerRootSelect.options, (option) => option.value).join("\0") !== roots.join("\0")) {
      composerRootSelect.replaceChildren(...roots.map((root) => {
        const opt = new Option(formatRootOptionLabel(root), root);
        opt.title = root;
        return opt;
      }));
    }
    const changingRoot = studioBusy && !profileChanged && roots.includes(previousRoot);
    composerRootSelect.value = changingRoot ? previousRoot : (prefs?.lastRoot || roots[0] || "");
    document.getElementById("composerContextBadge").textContent = profile
      ? t("composer.context", { profile, count: roots.length })
      : t("common.studioUnreadable");

    if (!studioBusy) {
      document.querySelector("#btnLaunchTask span").textContent = chatUrl
        ? t("composer.copySaved")
        : t("composer.copyOpen");
    }
    document.getElementById("btnSaveChat").textContent = chatUrl ? t("chat.change") : t("chat.save");
    setChecklistStatus("Root", ...(roots.length
      ? [t("status.allowed"), formatRootOptionLabel(composerRootSelect.value), "is-ok"]
      : [t("status.rootNeeded"), t("status.rootNeededDesc"), "is-warn"]));
    // A folder in readonlyRoots stays read-only even when it is also listed as writable.
    const selectedReadonly = Array.isArray(data.config.readonlyRoots) && data.config.readonlyRoots.includes(composerRootSelect.value);
    setChecklistStatus("Write", ...(!data.config.allowWrite
      ? [t("status.readOnly"), t("status.readOnlyDesc")]
      : selectedReadonly
        ? [t("status.readOnlyFolder"), t("status.readOnlyFolderDesc")]
        : [t("status.allowed"), t("status.writeAllowedDesc"), "is-ok"]));
    if (!prefs) setChecklistStatus("Chat", t("status.unknown"), t("common.studioUnreadable"), "is-warn");
    else if (chatUrl) {
      setChecklistStatus("Chat", t("status.saved"), t("status.chatSavedDesc", { profile }), "is-ok");
    } else setChecklistStatus("Chat", t("status.optional"), t("status.chatOptionalDesc"));
    syncStudioControls();
  }

  function formatReceiptTime(at) {
    const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 60_000));
    if (minutes < 1) return t("time.justNow");
    if (minutes < 60) return t("time.minutesAgo", { count: minutes });
    if (minutes < 1440) return t("time.hoursAgo", { count: Math.floor(minutes / 60) });
    return t("time.daysAgo", { count: Math.floor(minutes / 1440) });
  }

  function renderFileReceipts(receipts) {
    const list = document.getElementById("fileReceiptsList");
    const key = JSON.stringify(receipts);
    if (key !== lastFileReceiptsKey) {
      lastFileReceiptsKey = key;
      const status = document.getElementById("fileReceiptsStatus");
      const hasReceipts = Boolean(receipts?.length);
      status.hidden = hasReceipts;
      status.textContent = receipts ? t("receipts.none") : t("receipts.unavailable");
      list.hidden = !hasReceipts;
      list.replaceChildren();
      for (const receipt of receipts || []) {
        const row = document.createElement("li");
        const path = document.createElement("code");
        path.className = "receipt-path";
        path.textContent = receipt.path;

        const details = document.createElement("div");
        details.className = "receipt-details";
        const tool = document.createElement("span");
        tool.className = "muted-meta";
        tool.textContent = I18N.has(`receipts.tool.${receipt.tool}`) ? t(`receipts.tool.${receipt.tool}`) : receipt.tool;
        const outcome = document.createElement("span");
        outcome.className = receipt.changed && !receipt.duplicateOf ? "status-pill is-ok" : "status-pill";
        outcome.textContent = receipt.duplicateOf
          ? t("receipts.duplicate")
          : receipt.changed ? t("receipts.changed") : t("receipts.unchanged");
        const sha = document.createElement("code");
        sha.className = "muted-meta";
        sha.textContent = receipt.afterSha256
          ? `SHA-256 ${receipt.afterSha256.slice(0, 12)}`
          : receipt.tool === "trash_file"
            ? t("receipts.trashedDeleted")
            : receipt.tool === "move_file"
              ? t("receipts.moveSourceRemoved")
              : t("receipts.createdCancelled");
        sha.title = receipt.afterSha256 || "";
        const time = document.createElement("time");
        time.className = "muted-meta";
        time.dateTime = receipt.at;
        time.title = new Date(receipt.at).toLocaleString(I18N.intlLocale());
        details.append(tool, outcome, sha, time);
        row.append(path, details);
        list.append(row);
      }
    }
    for (const time of list.querySelectorAll("time")) time.textContent = formatReceiptTime(time.dateTime);
  }

  function renderOfflineState() {
    document.getElementById("railStatusDot").className = "status-dot is-err";
    document.getElementById("railStatusTitle").textContent = t("tunnel.serverDownTitle");
    document.getElementById("railStatusSub").textContent = t("tunnel.serverDown");
    const pillEl = document.getElementById("topbarTunnelPill");
    pillEl.className = "status-pill is-err";
    pillEl.textContent = t("tunnel.offline");
    document.getElementById("readyTunnelText").textContent = t("tunnel.disconnected");
    document.getElementById("readyTunnelSub").textContent = t("tunnel.checkServer");
    renderOAuthConnection(null);
    renderStudio(null);
    renderFileReceipts(null);
  }

  function renderAccounts(accounts) {
    if (!accounts) return;
    const rotationToggle = document.getElementById("chkAccountsRotation");
    if (rotationToggle) rotationToggle.disabled = accounts.available === false;
    if (rotationToggle && document.activeElement !== rotationToggle) {
      rotationToggle.checked = Boolean(accounts.rotationEnabled);
    }
    const key = JSON.stringify(accounts);
    if (key === lastAccountsKey) return;
    lastAccountsKey = key;

    const list = document.getElementById("accountsList");
    list.replaceChildren();
    if (accounts.available === false) {
      document.getElementById("accountsStateText").textContent = accounts.reason === "rotation_core_unavailable"
        ? t("accounts.coreUnavailable", { command: accounts.hint })
        : t("accounts.unavailable");
      return;
    }
    for (const account of accounts.accounts || []) {
      const li = document.createElement("li");
      const row = document.createElement("div");
      row.className = "account-row";

      const name = document.createElement("span");
      name.className = "account-name";
      name.textContent = account.name;
      row.append(name);

      if (account.active) {
        const tag = document.createElement("span");
        tag.className = "tag tag-accent";
        tag.textContent = t("accounts.active");
        row.append(tag);
      }
      if (!account.available) {
        const tag = document.createElement("span");
        tag.className = "tag";
        const until = account.cooldownUntil
          ? new Date(account.cooldownUntil).toLocaleTimeString(I18N.intlLocale())
          : "-";
        tag.textContent = account.cooldownSource === "retry-after"
          ? t("accounts.cooldownRetryAfter", { until })
          : t("accounts.cooldown", { until });
        row.append(tag);
      }
      if (account.requiresReauth) {
        const tag = document.createElement("span");
        tag.className = "tag";
        tag.textContent = t("accounts.reauth");
        row.append(tag);
      }
      const detail = document.createElement("span");
      detail.className = "muted-meta";
      detail.textContent = account.profileRef
        ? `${account.browser || "chromium"} · ${account.profileLabel || account.profileRef}`
        : account.browserProfileInitialized
          ? t("accounts.profileInitialized")
          : t("accounts.profileUnset");
      row.append(detail);

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn btn-compact";
      openBtn.textContent = t("common.open");
      openBtn.addEventListener("click", async () => {
        setBusy(openBtn, true, t("common.opening"));
        try {
          const res = await apiPost("/_local/accounts/open", { name: account.name });
          showToast(res.opened ? t("accounts.opened", { name: account.name }) : (res.note || t("accounts.openFailed")));
        } catch (err) {
          showToast(err.message);
        } finally {
          setBusy(openBtn, false);
        }
      });
      row.append(openBtn);

      li.append(row);
      list.append(li);
    }

    const stateEl = document.getElementById("accountsStateText");
    const stateLabels = {
      ready: t("accounts.stateReady", { name: accounts.selected || "-" }),
      waiting_for_quota: t("accounts.stateWaiting", { at: accounts.nextRetryAt || t("accounts.stateUnknownAt") }),
      "no-accounts": t("accounts.stateNone"),
    };
    stateEl.textContent = stateLabels[accounts.state] || accounts.state || "";
  }

  function renderStatus(data) {
    consecutiveFailures = 0;
    state = data;
    const readonlyRoots = Array.isArray(data.config.readonlyRoots) ? data.config.readonlyRoots : [];
    const readonlySet = new Set(readonlyRoots);
    const roots = approvedRoots(data.config);
    const primaryRoot = roots[0] || "-";
    document.getElementById("topbarRoot").textContent = primaryRoot;

    // Rail & Topbar tunnel status
    const tState = data.tunnelState || { state: "idle", mode: data.tunnelMode || "none" };
    const dotEl = document.getElementById("railStatusDot");
    const pillEl = document.getElementById("topbarTunnelPill");
    const modeLabel = formatTunnelLabel(tState.mode || data.tunnelMode);

    if (tState.state === "connected" && tState.mode !== "none") {
      dotEl.className = "status-dot is-ok";
      pillEl.className = "status-pill is-ok";
      pillEl.textContent = t("tunnel.connected", { label: modeLabel });
      document.getElementById("railStatusTitle").textContent = t("tunnel.active", { label: modeLabel });
      document.getElementById("railStatusSub").textContent = data.publicBaseUrl;
    } else if (tState.state === "starting") {
      dotEl.className = "status-dot is-warn";
      pillEl.className = "status-pill is-warn";
      pillEl.textContent = t("tunnel.starting");
      document.getElementById("railStatusTitle").textContent = t("tunnel.connecting");
      document.getElementById("railStatusSub").textContent = modeLabel;
    } else if (tState.state === "error") {
      dotEl.className = "status-dot is-err";
      pillEl.className = "status-pill is-err";
      pillEl.textContent = t("tunnel.error");
      document.getElementById("railStatusTitle").textContent = t("tunnel.errorTitle");
      document.getElementById("railStatusSub").textContent = tState.error || t("tunnel.checkConnectTab");
    } else {
      dotEl.className = "status-dot";
      pillEl.className = "status-pill";
      pillEl.textContent = t("tunnel.localOnly");
      document.getElementById("railStatusTitle").textContent = t("tunnel.localWaiting");
      document.getElementById("railStatusSub").textContent = data.localBaseUrl;
    }

    // Rail allowed roots & selectors (only rebuild when roots or readonly modes actually change)
    const rootsKey = roots.map((r) => (readonlySet.has(r) ? `ro:${r}` : `rw:${r}`)).join("\0");
    if (rootsKey !== lastRootsKey) {
      lastRootsKey = rootsKey;

      const railRoots = document.getElementById("railRoots");
      railRoots.replaceChildren();
      for (const root of roots) {
        const isReadonly = readonlySet.has(root);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "rail-root-btn";
        btn.title = isReadonly ? t("settings.roots.readOnlySuffix", { label: root }) : root;
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("class", "ico");
        svg.setAttribute("viewBox", "0 0 24 24");
        const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
        use.setAttribute("href", "#i-folder");
        svg.append(use);
        const span = document.createElement("span");
        const baseLabel = root.split(/[/\\]+/).filter(Boolean).pop() || root;
        span.textContent = isReadonly ? `${baseLabel} (RO)` : baseLabel;
        btn.append(svg, span);
        btn.onclick = () => {
          explorerRoot = root;
          explorerPath = root;
          explorerParent = null;
          switchView("files");
        };
        railRoots.append(btn);
      }

      const settingsRoots = document.getElementById("settingsRootsList");
      settingsRoots.replaceChildren();
      for (const root of roots) {
        const isReadonly = readonlySet.has(root);
        const row = document.createElement("div");
        row.className = "root-manage-row";
        const code = document.createElement("code");
        code.textContent = root;
        row.append(code);
        if (isReadonly) {
          const roBadge = document.createElement("span");
          roBadge.className = "status-pill";
          roBadge.textContent = t("settings.roots.readOnly");
          row.append(roBadge);
        }
        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "btn btn-compact";
        rmBtn.textContent = t("settings.roots.remove");
        rmBtn.disabled = roots.length <= 1;
        rmBtn.onclick = async () => {
          try {
            await apiPost("/_local/roots", { action: "remove", path: root });
            showToast(t("toast.rootsRemoved"));
            await refresh();
          } catch (err) {
            showToast(err.message);
          }
        };
        row.append(rmBtn);
        settingsRoots.append(row);
      }
    }

    // Nav running processes count
    const procCount = Number(data.activeProcesses || 0);
    const navProc = document.getElementById("navProcCount");
    navProc.hidden = procCount === 0;
    navProc.textContent = String(procCount);

    // Readiness Strip
    const lcClients = Array.isArray(data.localClients?.clients) ? data.localClients.clients : [];
    const registeredLocalClients = lcClients.filter((c) => c.registered);
    const hasLocalClient = registeredLocalClients.length > 0;
    const isExternallyConnected = tState.state === "connected" && tState.mode !== "none";

    if (isExternallyConnected) {
      document.getElementById("readyTunnelText").textContent = t("tunnel.connected", { label: modeLabel });
      document.getElementById("readyTunnelSub").textContent =
        data.probeStatus && data.probeStatus.detail ? data.probeStatus.detail : data.publicBaseUrl;
    } else if (hasLocalClient) {
      document.getElementById("readyTunnelText").textContent = t("tunnel.localMcpReady");
      document.getElementById("readyTunnelSub").textContent =
        t("tunnel.localMcpNoTunnel", { clients: registeredLocalClients.map((c) => c.id).join(", ") });
    } else {
      document.getElementById("readyTunnelText").textContent = modeLabel;
      document.getElementById("readyTunnelSub").textContent =
        data.probeStatus && data.probeStatus.detail ? data.probeStatus.detail : data.publicBaseUrl;
    }

    const bp = data.browserProfile || {};
    const browserText = document.getElementById("readyBrowserText");
    const browserSub = document.getElementById("readyBrowserSub");
    if (bp.error) {
      browserText.textContent = t("browser.configError");
      browserSub.textContent = t("browser.configErrorSub");
    } else {
      browserText.textContent = bp.initialized
        ? t("browser.initialized")
        : bp.chromeAvailable ? t("browser.notLoggedIn") : t("browser.defaultBrowser");
      browserSub.textContent = bp.chromeAvailable ? t("browser.profileSupported") : t("browser.profileMissing");
    }

    renderOAuthConnection(data);

    // Probe badge
    const probeBadge = document.getElementById("probeBadge");
    if (data.probeStatus && data.probeStatus.ok && !data.probeStatus.skipped) {
      probeBadge.className = "status-pill is-ok";
      probeBadge.textContent = data.probeStatus.detail;
    } else if (data.probeStatus && !data.probeStatus.ok) {
      probeBadge.className = "status-pill is-warn";
      probeBadge.textContent = data.probeStatus.detail;
    } else {
      probeBadge.className = "status-pill";
      probeBadge.textContent = tState.mode === "none" ? t("tunnel.localOnly") : t("mcpPanel.probeWaiting");
    }

    // Shared MCP URL & PIN
    document.getElementById("wsMcpUrl").textContent = data.mcpUrl;
    document.getElementById("connMcpUrl").textContent = data.mcpUrl;
    const pinLabel = data.latestPin || t("mcpPanel.pinKeptLong");
    document.getElementById("wsPinValue").textContent = pinLabel;
    document.getElementById("connPinValue").textContent = pinLabel;

    // Workspace primary onboarding CTA & Quick / Tailscale / first-run notice
    document.getElementById("btnGoConnect").classList.toggle("btn-primary", !isExternallyConnected && !hasLocalClient);

    const noticeEl = document.getElementById("wsTunnelNotice");
    if (tState.mode === "quick") {
      noticeEl.hidden = false;
      noticeEl.className = "notice";
      noticeEl.textContent = t("notice.quick");
    } else if (tState.mode === "tailscale" && tState.state === "connected") {
      noticeEl.hidden = false;
      noticeEl.className = "notice is-ok";
      noticeEl.textContent = t("notice.tailscaleActive");
    } else if (!isExternallyConnected && tState.mode === "none" && hasLocalClient) {
      noticeEl.hidden = false;
      noticeEl.className = "notice is-ok";
      noticeEl.textContent = t("notice.localMcp");
    } else if (!isExternallyConnected && tState.mode === "none") {
      noticeEl.hidden = false;
      noticeEl.className = "notice";
      if (data.tailscaleStatus && data.tailscaleStatus.running && data.tailscaleStatus.dnsName) {
        noticeEl.textContent = t("notice.tunnelOffTailscale");
      } else {
        noticeEl.textContent = t("notice.tunnelOff");
      }
    } else {
      noticeEl.hidden = true;
    }

    renderStudio(data);
    renderFileReceipts(data.fileReceipts);

    // Connect & Login view (local stdio MCP clients)
    renderLocalClients(data.localClients);

    const bpBadge = document.getElementById("browserProfileBadge");
    bpBadge.className = bp.error ? "status-pill is-warn" : bp.initialized ? "status-pill is-ok" : "status-pill";
    bpBadge.textContent = bp.error
      ? t("connect.login.badgeError")
      : bp.initialized ? t("connect.login.badgeInitialized") : t("connect.login.badgePending");
    document.getElementById("browserProfilePath").textContent = bp.profileDir || "-";

    renderAccounts(data.accounts);

    const clients = data.oauthClients || [];
    const clientsKey = JSON.stringify(clients);
    if (clientsKey !== lastClientsKey) {
      lastClientsKey = clientsKey;
      const clientsUl = document.getElementById("oauthClientsList");
      clientsUl.replaceChildren();
      if (clients.length === 0) {
        const li = document.createElement("li");
        li.textContent = t("accounts.noClients");
        clientsUl.append(li);
      } else {
        for (const c of clients) {
          const li = document.createElement("li");
          li.textContent = `${c.clientName} · ${c.clientId}${c.isStatic ? t("accounts.staticClient") : t("accounts.dcrClient")}`;
          clientsUl.append(li);
        }
      }
    }

    const events = data.oauthEvents || [];
    const eventsKey = JSON.stringify(events.slice(0, 8));
    if (eventsKey !== lastEventsKey) {
      lastEventsKey = eventsKey;
      const eventsUl = document.getElementById("oauthEventsList");
      eventsUl.replaceChildren();
      if (events.length === 0) {
        const li = document.createElement("li");
        li.textContent = t("accounts.noEvents");
        eventsUl.append(li);
      } else {
        for (const ev of events.slice(0, 8)) {
          const li = document.createElement("li");
          li.textContent = `${new Date(ev.ts).toLocaleTimeString(I18N.intlLocale())} · ${ev.detail}`;
          eventsUl.append(li);
        }
      }
    }

    // Tunnel Options meta & radio selection
    const pm = data.platformMeta || {};
    const cfHint = pm.cloudflaredInstallHint || "brew install cloudflared";
    const tsHint = pm.tailscaleInstallHint || "brew install --cask tailscale";
    const tsMeta = document.getElementById("optTailscaleMeta");
    tsMeta.textContent = data.tailscaleStatus
      ? t("connect.tunnel.status", { detail: data.tailscaleStatus.detail })
      : t("connect.tunnel.statusChecking");
    const cfMeta = document.getElementById("optQuickMeta");
    cfMeta.textContent = data.cloudflaredInstalled
      ? t("connect.tunnel.cloudflaredReady")
      : t("connect.tunnel.cloudflaredMissing", { hint: cfHint });

    const keepAwakeTitleEl = document.getElementById("keepAwakeTitle");
    if (keepAwakeTitleEl && pm.platform) {
      keepAwakeTitleEl.textContent = t(`platform.keepAwake.${pm.platform}`);
    }
    const pickerLabel = pm.platform ? t(`platform.pick.${pm.platform}`) : "";
    const pickerLabelEl = document.getElementById("btnPickRootFinderLabel");
    if (pickerLabelEl && pickerLabel) {
      pickerLabelEl.textContent = pickerLabel;
    }
    const railPickEl = document.getElementById("railPickRoot");
    if (railPickEl && pickerLabel) {
      railPickEl.title = pickerLabel;
      railPickEl.setAttribute("aria-label", pickerLabel);
    }
    const svcTitleEl = document.getElementById("servicePanelTitle");
    if (svcTitleEl && pm.platform) {
      svcTitleEl.textContent = t(`platform.service.${pm.platform}`);
    }

    const connPill = document.getElementById("connTunnelStatePill");
    connPill.className = pillEl.className;
    connPill.textContent = pillEl.textContent;

    if (!tunnelRadioInitialized) {
      let desired = tState.mode || data.tunnelMode || "none";
      if (desired === "none") {
        if (data.tailscaleStatus && data.tailscaleStatus.running && data.tailscaleStatus.dnsName) {
          desired = "tailscale";
        } else if (data.cloudflaredInstalled) {
          desired = "quick";
        } else {
          desired = "tailscale";
        }
      }
      document.querySelectorAll('input[name="tunnelMode"]').forEach((el) => {
        if (el.value === desired) el.checked = true;
      });
      if (tState.publicUrl && desired === "custom") {
        document.getElementById("customUrlInput").value = tState.publicUrl;
      }
      tunnelRadioInitialized = true;
    }

    const tsNotice = document.getElementById("tailscaleActionNotice");
    if (
      typeof tState.tailscaleEnableUrl === "string"
      && tState.tailscaleEnableUrl.startsWith("https://login.tailscale.com/")
    ) {
      tsNotice.hidden = false;
      tsNotice.className = "notice";
      tsNotice.replaceChildren();
      const span = document.createElement("span");
      span.textContent = t("connect.tunnel.enableFunnel");
      const a = document.createElement("a");
      a.href = tState.tailscaleEnableUrl;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = tState.tailscaleEnableUrl;
      tsNotice.append(span, a);
    } else if (tState.state === "error" && tState.error) {
      tsNotice.hidden = false;
      tsNotice.className = "notice";
      tsNotice.textContent = t("connect.tunnel.errorPrefix", { message: tState.error });
    } else if (!data.tailscaleStatus?.installed && !data.cloudflaredInstalled) {
      tsNotice.hidden = false;
      tsNotice.className = "notice";
      tsNotice.textContent = t("connect.tunnel.toolsMissing", { tsHint, cfHint });
    } else {
      tsNotice.hidden = true;
    }

    // Settings toggles & preset highlight
    const w = Boolean(data.config.allowWrite);
    const s = Boolean(data.config.allowShell);
    document.getElementById("setAllowWrite").checked = w;
    document.getElementById("setAllowShell").checked = s;
    document.getElementById("setShieldSecrets").checked = Boolean(data.config.shieldSecrets);
    document.getElementById("setKeepAwake").checked = Boolean(data.config.keepAwake);

    document.getElementById("presetDev").classList.toggle("is-active-preset", w && s);
    document.getElementById("presetSafe").classList.toggle("is-active-preset", !w && !s);
    document.getElementById("presetEditOnly").classList.toggle("is-active-preset", w && !s);

    // Service status
    const svc = data.serviceStatus || {};
    const svcBadge = document.getElementById("serviceBadge");
    const svcPath = svc.servicePath || svc.plistPath;
    if (!svc.supported) {
      svcBadge.className = "status-pill";
      svcBadge.textContent = t("service.unsupported");
    } else if (svc.loaded) {
      svcBadge.className = "status-pill is-ok";
      svcBadge.textContent = t("service.active");
    } else if (svc.installed && svc.checked === false) {
      svcBadge.className = "status-pill";
      svcBadge.textContent = t("service.registered");
    } else if (svc.installed) {
      svcBadge.className = "status-pill is-warn";
      svcBadge.textContent = t("service.installedNotRunning");
    } else {
      svcBadge.className = "status-pill";
      svcBadge.textContent = t("service.notInstalled");
    }
    document.getElementById("serviceDetailText").textContent = svcPath
      ? t("settings.service.label", { label: svc.label, path: svcPath })
      : t("settings.service.desc");

    // Files root selector sync (memoized; reset explorerPath when active root disappears)
    const filesSelect = document.getElementById("filesRootSelect");
    if (filesSelect.dataset.rootsKey !== rootsKey) {
      const prevFilesVal = filesSelect.value;
      filesSelect.dataset.rootsKey = rootsKey;
      filesSelect.replaceChildren();
      for (const root of roots) {
        const opt = document.createElement("option");
        opt.value = root;
        opt.textContent = readonlySet.has(root)
          ? t("settings.roots.readOnlySuffix", { label: formatRootOptionLabel(root) })
          : formatRootOptionLabel(root);
        opt.title = readonlySet.has(root) ? t("settings.roots.readOnlySuffix", { label: root }) : root;
        filesSelect.append(opt);
      }
      if (explorerRoot && roots.includes(explorerRoot)) {
        filesSelect.value = explorerRoot;
      } else if (prevFilesVal && roots.includes(prevFilesVal)) {
        filesSelect.value = prevFilesVal;
        explorerRoot = prevFilesVal;
        explorerPath = explorerRoot;
        explorerParent = null;
      } else if (roots.length > 0) {
        explorerRoot = roots[0];
        explorerPath = explorerRoot;
        explorerParent = null;
        filesSelect.value = explorerRoot;
      }
    }

    // Activity: Processes & Filtered Audit (memoized to avoid clobbering focus/selection)
    const recent = data.recentAudit || [];
    const recentSlice = recent.slice(0, 6);
    const recentKey = JSON.stringify(recentSlice);
    renderProcesses(data.processes || []);
    if (recentKey !== lastRecentAuditKey) {
      lastRecentAuditKey = recentKey;
      renderAuditRows(document.getElementById("wsAuditBody"), recentSlice);
    }
    renderFilteredAudit(recent);
  }

  function renderLocalClients(localClients) {
    const lc = localClients || { clients: [], snippetJson: "" };
    const clients = Array.isArray(lc.clients) ? lc.clients : [];
    const registeredCount = clients.filter((c) => c.registered).length;
    const badge = document.getElementById("localClientsBadge");
    if (badge) {
      badge.className = registeredCount > 0 ? "status-pill is-ok" : "status-pill";
      badge.textContent = registeredCount > 0
        ? t("connect.localClients.registered", { count: registeredCount })
        : t("connect.localClients.notRegistered");
    }
    const snippetBox = document.getElementById("stdioSnippetBox");
    if (snippetBox && typeof lc.snippetJson === "string" && lc.snippetJson !== lastSnippetJson) {
      lastSnippetJson = lc.snippetJson;
      snippetBox.textContent = lc.snippetJson.trimEnd();
    }

    const listEl = document.getElementById("localClientsList");
    if (!listEl) return;
    const key = JSON.stringify(clients);
    if (key === lastLocalClientsKey) return;
    lastLocalClientsKey = key;

    listEl.replaceChildren();
    for (const c of clients) {
      const row = document.createElement("div");
      row.className = "client-row";

      const info = document.createElement("div");
      info.className = "client-info";

      const head = document.createElement("div");
      head.className = "client-head";

      const title = document.createElement("strong");
      title.textContent = c.label;

      const pill = document.createElement("span");
      if (c.registered && c.upToDate) {
        pill.className = "status-pill is-ok";
        pill.textContent = t("connect.localClients.linked");
      } else if (c.registered) {
        pill.className = "status-pill is-warn";
        pill.textContent = t("connect.localClients.needsPathUpdate");
      } else {
        pill.className = "status-pill";
        pill.textContent = t("connect.localClients.notRegistered");
      }
      head.append(title, pill);

      if (typeof c.cliInstalled === "boolean") {
        const cliTag = document.createElement("span");
        cliTag.className = "tag";
        cliTag.textContent = c.cliInstalled
          ? t("connect.localClients.cliInstalled")
          : t("connect.localClients.cliMissing");
        head.append(cliTag);
      }

      const pathEl = document.createElement("div");
      pathEl.className = "client-path";
      pathEl.textContent = c.configPath;

      info.append(head, pathEl);

      const actions = document.createElement("div");
      actions.className = "row-actions";

      const regBtn = document.createElement("button");
      regBtn.type = "button";
      regBtn.className = c.registered && c.upToDate ? "btn btn-compact" : "btn btn-primary btn-compact";
      regBtn.textContent = c.registered
        ? (c.upToDate ? t("connect.localClients.reapply") : t("connect.localClients.updatePath"))
        : t("connect.localClients.autoRegister");
      regBtn.onclick = async () => {
        setBusy(regBtn, true, t("connect.localClients.registering"));
        try {
          await apiPost("/_local/clients/register", { client: c.id });
          showToast(
            c.id === "gemini-cli"
              ? t("toast.clientRegisteredGemini")
              : c.id === "antigravity"
                ? t("toast.clientRegisteredAntigravity")
                : t("toast.clientRegistered", { label: c.label }),
          );
          await refresh();
        } catch (err) {
          showToast(err.message);
        } finally {
          setBusy(regBtn, false);
        }
      };

      const unregBtn = document.createElement("button");
      unregBtn.type = "button";
      unregBtn.className = "btn btn-compact";
      unregBtn.textContent = t("connect.localClients.unregister");
      unregBtn.disabled = !c.registered;
      unregBtn.onclick = async () => {
        setBusy(unregBtn, true, t("connect.localClients.unregistering"));
        try {
          await apiPost("/_local/clients/unregister", { client: c.id });
          showToast(t("toast.clientUnregistered", { label: c.label }));
          await refresh();
        } catch (err) {
          showToast(err.message);
        } finally {
          setBusy(unregBtn, false);
        }
      };

      actions.append(regBtn, unregBtn);
      row.append(info, actions);
      listEl.append(row);
    }
  }

  function renderFilteredAudit(entries) {
    const q = (document.getElementById("auditSearchInput").value || "").trim().toLowerCase();
    const filter = document.getElementById("auditStatusFilter").value;
    const nextAuditKey = JSON.stringify(entries);
    const nextFilterKey = `${filter}\0${q}`;
    if (nextAuditKey === lastFullAuditKey && nextFilterKey === lastAuditFilterKey) {
      return;
    }
    lastFullAuditKey = nextAuditKey;
    lastAuditFilterKey = nextFilterKey;

    const filtered = entries.filter((item) => {
      if (filter === "ok" && !item.ok) return false;
      if (filter === "err" && item.ok) return false;
      if (q) {
        const hay = `${item.tool} ${item.summary || ""} ${item.error || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const emptyMsg = entries.length > 0 ? t("audit.noMatch") : t("audit.empty");
    renderAuditRows(document.getElementById("fullAuditBody"), filtered, emptyMsg);
  }

  function renderProcesses(processes) {
    const nextProcessesKey = JSON.stringify(processes);
    if (nextProcessesKey === lastProcessesKey) {
      return;
    }
    lastProcessesKey = nextProcessesKey;
    document.getElementById("processCountLabel").textContent = t("processes.count", { count: processes.length });
    const tbody = document.getElementById("processesBody");
    tbody.replaceChildren();
    if (processes.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 6;
      td.className = "muted-meta";
      td.textContent = t("processes.empty");
      tr.append(td);
      tbody.append(tr);
      return;
    }

    for (const p of processes) {
      const tr = document.createElement("tr");
      const tdId = document.createElement("td");
      tdId.textContent = p.id;
      const tdPid = document.createElement("td");
      tdPid.textContent = String(p.pid);
      const tdStatus = document.createElement("td");
      tdStatus.textContent = p.status;
      tdStatus.className = p.status === "running" ? "cell-ok" : "";
      const tdCwd = document.createElement("td");
      tdCwd.textContent = p.cwd;
      const tdCmd = document.createElement("td");
      tdCmd.textContent = p.command;
      const tdAct = document.createElement("td");
      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.className = "btn btn-danger btn-compact";
      stopBtn.textContent = t("processes.stop");
      stopBtn.disabled = p.status !== "running";
      stopBtn.onclick = async () => {
        setBusy(stopBtn, true, t("processes.stopping"));
        try {
          await apiPost("/_local/processes/stop", { id: p.id });
          showToast(t("processes.stopped", { id: p.id }));
          await refresh();
        } catch (err) {
          showToast(err.message);
        } finally {
          setBusy(stopBtn, false);
        }
      };
      tdAct.append(stopBtn);
      tr.append(tdId, tdPid, tdStatus, tdCwd, tdCmd, tdAct);
      tbody.append(tr);
    }
  }

  async function loadExplorer() {
    if (!explorerRoot) return;
    const dirToLoad = explorerPath || explorerRoot;
    const refreshBtn = document.getElementById("btnFilesRefresh");
    setBusy(refreshBtn, true, t("common.loading"));
    try {
      const [filesRes, gitRes] = await Promise.all([
        apiGet(`/_local/files?path=${encodeURIComponent(dirToLoad)}&root=${encodeURIComponent(explorerRoot)}`),
        apiGet(`/_local/git?root=${encodeURIComponent(explorerRoot)}`),
      ]);
      explorerPath = filesRes.directory;
      explorerParent = filesRes.parent || null;
      document.getElementById("filesCurrentPath").textContent = filesRes.directory;
      document.getElementById("btnFilesUp").disabled = !explorerParent;

      const tree = document.getElementById("fileTreeList");
      tree.replaceChildren();
      if (!filesRes.entries || filesRes.entries.length === 0) {
        const empty = document.createElement("div");
        empty.className = "muted-meta";
        empty.textContent = t("files.empty");
        tree.append(empty);
      } else {
        for (const item of filesRes.entries) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "tree-row";
          const left = document.createElement("span");
          left.className = "tree-row-left";
          const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
          svg.setAttribute("class", "ico");
          svg.setAttribute("viewBox", "0 0 24 24");
          const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
          use.setAttribute("href", item.type === "directory" ? "#i-folder" : "#i-file");
          svg.append(use);
          const nameSpan = document.createElement("span");
          nameSpan.textContent = item.name;
          left.append(svg, nameSpan);

          const right = document.createElement("span");
          right.className = "tree-size";
          right.textContent = item.type === "directory" ? t("files.dir") : item.size !== undefined ? `${item.size}B` : "";

          btn.append(left, right);
          btn.onclick = () => {
            if (item.type === "directory") {
              explorerPath = item.path;
              void loadExplorer();
            } else {
              void loadFilePreview(item.path);
            }
          };
          tree.append(btn);
        }
      }

      document.getElementById("gitStatusOut").textContent =
        gitRes.isGitRepo === false ? t("git.notRepo") : gitRes.status || t("git.noChanges");
      document.getElementById("gitDiffOut").textContent = gitRes.diff || t("git.noDiff");
    } catch (err) {
      document.getElementById("gitStatusOut").textContent = t("files.loadError", { message: err.message });
      showToast(err.message);
    } finally {
      setBusy(refreshBtn, false);
    }
  }

  async function loadFilePreview(filePath) {
    document.getElementById("previewPath").textContent = filePath;
    document.getElementById("filePreviewContent").textContent = t("files.reading");
    setInspectorTab("preview");
    try {
      const res = await apiGet(
        `/_local/file-content?path=${encodeURIComponent(filePath)}&root=${encodeURIComponent(explorerRoot)}`,
      );
      document.getElementById("previewPath").textContent =
        res.path + (res.truncated ? t("files.truncated") : "");
      document.getElementById("filePreviewContent").textContent = res.content || t("files.emptyFile");
    } catch (err) {
      document.getElementById("filePreviewContent").textContent = t("files.previewFailed", { message: err.message });
      showToast(err.message);
    }
  }

  function setInspectorTab(tab) {
    const isGit = tab === "git";
    const gitBtn = document.getElementById("tabBtnGit");
    const prevBtn = document.getElementById("tabBtnPreview");
    gitBtn.classList.toggle("is-active", isGit);
    gitBtn.setAttribute("aria-selected", isGit ? "true" : "false");
    prevBtn.classList.toggle("is-active", !isGit);
    prevBtn.setAttribute("aria-selected", !isGit ? "true" : "false");
    document.getElementById("gitPane").hidden = !isGit;
    document.getElementById("previewPane").hidden = isGit;
  }

  async function refresh(afterStudioChange = false) {
    if (!afterStudioChange && document.hidden && state) return;
    const request = ++statusRequestId;
    if (afterStudioChange) lastAppliedStatusRequest = request;
    try {
      const data = await apiGet("/_local/status");
      if (request < lastAppliedStatusRequest) return;
      lastAppliedStatusRequest = request;
      renderStatus(data);
      maybeShowStarPopup();
    } catch {
      if (request < lastAppliedStatusRequest) return;
      lastAppliedStatusRequest = request;
      consecutiveFailures += 1;
      if (consecutiveFailures >= 1) {
        renderOfflineState();
      }
    }
  }

  function openStudioPanel(view, panelId) {
    switchView(view);
    const panel = document.getElementById(panelId);
    panel.querySelector("h2").focus({ preventScroll: true });
    panel.scrollIntoView({ block: "start" });
  }

  // Navigation & Topbar bindings
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.getAttribute("data-view")));
  });
  document.getElementById("btnGoConnect").addEventListener("click", () => switchView("connect"));
  document.getElementById("btnChecklistRoot").addEventListener("click", () => openStudioPanel("settings", "settingsRootsPanel"));
  document.getElementById("btnChecklistWrite").addEventListener("click", () => openStudioPanel("settings", "settingsPermissionsPanel"));
  document.getElementById("btnChecklistConnector").addEventListener("click", () => openStudioPanel("connect", "connectGuidePanel"));
  document.getElementById("btnChecklistChat").addEventListener("click", () => studioChatInput.focus());
  document.getElementById("stepCardTunnel").addEventListener("click", () => {
    switchView("connect");
    const tState = state?.tunnelState || {};
    const isExt = tState.state === "connected" && tState.mode && tState.mode !== "none";
    const hasLocal = Array.isArray(state?.localClients?.clients) && state.localClients.clients.some((c) => c.registered);
    const targetId = !isExt && hasLocal ? "connectLocalClientsPanel" : "connectTunnelPanel";
    document.getElementById(targetId).scrollIntoView({ behavior: "smooth", block: "start" });
  });
  document.getElementById("stepCardBrowser").addEventListener("click", () => {
    switchView("connect");
    document.getElementById("connectLoginPanel").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  document.getElementById("stepCardOAuth").addEventListener("click", () => openStudioPanel("connect", "connectGuidePanel"));
  document.getElementById("btnSeeAllActivity").addEventListener("click", () => switchView("activity"));

  sidebarToggleEl.addEventListener("click", () => {
    if (mobileMedia.matches) {
      shellEl.classList.remove("is-collapsed");
      const open = shellEl.classList.toggle("is-mobile-open");
      syncSidebarAccessibility();
      if (open) {
        document.getElementById("sidebarClose").focus();
      }
    } else {
      shellEl.classList.toggle("is-collapsed");
      syncSidebarAccessibility();
    }
  });
  document.getElementById("sidebarClose").addEventListener("click", () => closeMobileDrawer(true));
  drawerBackdropEl.addEventListener("click", () => closeMobileDrawer(true));

  document.getElementById("themeToggle").addEventListener("click", () => {
    const current = document.documentElement.getAttribute("data-theme") || "dark";
    applyTheme(current === "dark" ? "light" : "dark");
  });

  async function openGemini(mode, extraMessagePrefix, urlOverride) {
    try {
      const res = await apiPost("/_local/browser/open-gemini", {
        mode,
        ...(urlOverride ? { url: urlOverride } : {}),
      });
      const msg = res.usedMode === "system-browser"
        ? t("toast.geminiOpenedDefault")
        : res.opened
          ? t("toast.geminiOpenedProfile")
          : t("toast.geminiOpenUnavailable");
      showToast(extraMessagePrefix ? `${extraMessagePrefix} ${msg}` : msg);
      await refresh();
    } catch (err) {
      showToast(err.message);
    }
  }

  document.getElementById("topbarOpenGemini").addEventListener("click", () => void openGemini("dedicated"));
  document.getElementById("btnOpenDedicatedGemini").addEventListener("click", () => void openGemini("dedicated"));
  document.getElementById("btnOpenGeminiDevMode").addEventListener("click", () =>
    void openGemini("dedicated", "", "https://gemini.google.com/devmode"),
  );
  document.getElementById("btnOpenDefaultGemini").addEventListener("click", () => void openGemini("default"));

  document.getElementById("btnCopyGeminiInstall").addEventListener("click", async () => {
    const cmd = document.getElementById("geminiInstallCmd")?.textContent || "npm install -g @google/gemini-cli";
    try {
      await navigator.clipboard.writeText(cmd);
      showToast(t("toast.cliInstallCopied"));
    } catch {
      showToast(cmd);
    }
  });

  document.getElementById("btnCopyStdioSnippet").addEventListener("click", async () => {
    const snippet = state?.localClients?.snippetJson || document.getElementById("stdioSnippetBox")?.textContent || "";
    try {
      await navigator.clipboard.writeText(snippet);
      showToast(t("toast.stdioCopied"));
    } catch {
      showToast(t("toast.stdioCopyFailed"));
    }
  });

  document.getElementById("chkAccountsRotation").addEventListener("change", async (e) => {
    const toggle = e.currentTarget;
    const enabled = toggle.checked;
    try {
      await apiPost("/_local/accounts/rotation", { enabled });
      showToast(enabled ? t("toast.rotationOn") : t("toast.rotationOff"));
      await refresh();
    } catch (err) {
      toggle.checked = !enabled;
      showToast(err.message);
    }
  });

  document.getElementById("btnResetBrowserProfile").addEventListener("click", async (e) => {
    if (!window.confirm(t("toast.resetProfileConfirm"))) return;
    const btn = e.currentTarget;
    setBusy(btn, true, t("toast.resetting"));
    try {
      const res = await apiPost("/_local/browser/reset-profile");
      showToast(res.removed ? t("toast.resetProfileDone") : t("toast.resetProfileNone"));
      await refresh();
    } catch (err) {
      showToast(err.message);
    } finally {
      setBusy(btn, false);
    }
  });

  async function copyMcpUrl() {
    if (!state) return;
    const isLocalOnly = typeof state.mcpUrl === "string" && state.mcpUrl.startsWith("http://127.0.0.1");
    try {
      await navigator.clipboard.writeText(state.mcpUrl);
      showToast(isLocalOnly ? t("toast.copyLocalUrl") : t("toast.copyUrl"));
    } catch {
      showToast(`URL: ${state.mcpUrl}`);
    }
  }
  document.getElementById("btnWsCopyUrl").addEventListener("click", () => void copyMcpUrl());
  document.getElementById("btnConnCopyUrl").addEventListener("click", () => void copyMcpUrl());

  async function rotatePinAction(btn) {
    setBusy(btn, true, t("toast.pinIssuing"));
    try {
      const res = await apiPost("/_local/rotate-pin");
      try { await navigator.clipboard.writeText(res.pin); } catch {}
      showToast(t("toast.pinRotated", { pin: res.pin }));
      await refresh();
    } catch (err) {
      showToast(err.message);
    } finally {
      setBusy(btn, false);
    }
  }
  document.getElementById("btnWsRotatePin").addEventListener("click", (e) => void rotatePinAction(e.currentTarget));
  document.getElementById("btnConnRotatePin").addEventListener("click", (e) => void rotatePinAction(e.currentTarget));

  async function revokeAllAction(btn) {
    if (!window.confirm(t("toast.revokeAllConfirm"))) return;
    setBusy(btn, true, t("toast.revokeAllBlocking"));
    try {
      const res = await apiPost("/_local/revoke-all");
      showToast(t("toast.revokeAllDone", { count: res.revokedCount }));
      await refresh();
    } catch (err) {
      showToast(err.message);
    } finally {
      setBusy(btn, false);
    }
  }
  document.getElementById("btnRailKill").addEventListener("click", (e) => void revokeAllAction(e.currentTarget));
  document.getElementById("btnConnRevokeAll").addEventListener("click", (e) => void revokeAllAction(e.currentTarget));

  async function saveStudioChoice(patch, successMessage) {
    const prefs = state?.studioState;
    if (!prefs || studioBusy) return;
    studioBusy = true;
    syncStudioControls();
    try {
      const result = await apiPost("/_local/studio-state", { profile: prefs.profile, ...patch });
      if (state?.studioState?.profile === prefs.profile && Object.hasOwn(patch, "geminiChatUrl")) {
        studioChatInput.value = result.studioState.geminiChatUrl || "";
      }
      showToast(successMessage);
      await refresh(true);
    } catch (err) {
      showToast(err.message);
    } finally {
      studioBusy = false;
      renderStudio(consecutiveFailures ? null : state);
    }
  }

  studioChatInput.addEventListener("input", syncStudioControls);
  composerRootSelect.addEventListener("change", () => {
    void saveStudioChoice({ lastRoot: composerRootSelect.value }, t("toast.saveRoot"));
  });
  document.getElementById("studioChatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    void saveStudioChoice({ geminiChatUrl: studioChatInput.value.trim() }, t("toast.saveChat"));
  });
  document.getElementById("btnForgetChat").addEventListener("click", () => {
    void saveStudioChoice({ geminiChatUrl: null }, t("toast.forgetChat"));
  });

  async function launchTask(btn, newChat) {
    const profile = state?.studioState?.profile;
    const targetRoot = composerRootSelect.value;
    if (!profile || !targetRoot || studioBusy) return;
    studioBusy = true;
    setBusy(btn, true, t("toast.preparing"));
    syncStudioControls();
    setComposerLaunchStatus("");
    showClipboardFallback("");

    const prompt = document.getElementById("composerInput").value.trim() || t("composer.defaultPrompt");
    let composed = `${t("composer.rootPrefix", { root: targetRoot })}\n${prompt}`;
    let contextMessage = "";
    try {
      if (document.getElementById("chkAttachContext").checked) {
        try {
          const pack = await apiPost("/_local/context-pack", { root: targetRoot, prompt });
          composed = pack.composedPrompt;
        } catch (err) {
          contextMessage = t("toast.contextAttachFailed", { message: err.message });
        }
      }
      if (state?.studioState?.profile !== profile) return;

      let copied = false;
      let clipboardMessage = t("toast.clipboardFailed");
      try {
        await navigator.clipboard.writeText(composed);
        copied = true;
        clipboardMessage = t("toast.promptCopied");
      } catch {
        if (state?.studioState?.profile === profile) showClipboardFallback(composed);
      }

      let launchMessage;
      try {
        const launch = await apiPost("/_local/browser/open-gemini", { profile, lastRoot: targetRoot, newChat });
        if (launch.opened) {
          launchMessage = launch.resumedChat ? t("toast.launchSaved") : t("toast.launchNew");
        } else if (launch.note === "headless/CI") {
          launchMessage = t("toast.launchHeadless");
        } else {
          launchMessage = launch.note || t("toast.launchFailed");
        }
        await refresh(true);
      } catch (err) {
        launchMessage = err.message;
      }
      if (state?.studioState?.profile === profile) {
        setComposerLaunchStatus([contextMessage, clipboardMessage, launchMessage].filter(Boolean).join(" "));
        if (!copied) {
          composerCopiedPrompt.focus();
          composerCopiedPrompt.select();
        }
      }
    } finally {
      studioBusy = false;
      setBusy(btn, false);
      renderStudio(consecutiveFailures ? null : state);
    }
  }

  document.getElementById("btnLaunchTask").addEventListener("click", (e) => void launchTask(e.currentTarget, false));
  document.getElementById("btnLaunchNewChat").addEventListener("click", (e) => void launchTask(e.currentTarget, true));

  // Tunnel controls
  document.getElementById("btnTunnelApply").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const checked = document.querySelector('input[name="tunnelMode"]:checked');
    const mode = checked ? checked.value : "none";
    const customUrl = document.getElementById("customUrlInput").value.trim();

    setBusy(btn, true, t("connect.tunnel.connecting"));
    try {
      await apiPost("/_local/tunnel/start", {
        mode,
        ...(mode === "custom" ? { publicUrl: customUrl } : {}),
      });
      showToast(t("connect.tunnel.connected", { label: formatTunnelLabel(mode) }));
      await refresh();
    } catch (err) {
      showToast(err.message);
      await refresh();
    } finally {
      setBusy(btn, false);
    }
  });

  document.getElementById("btnTunnelStop").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    setBusy(btn, true, t("connect.tunnel.stopping"));
    try {
      await apiPost("/_local/tunnel/stop");
      tunnelRadioInitialized = false;
      showToast(t("toast.tunnelStopped"));
      await refresh();
    } catch (err) {
      showToast(err.message);
    } finally {
      setBusy(btn, false);
    }
  });

  document.getElementById("btnOpenTailscaleApp").addEventListener("click", async () => {
    try {
      await apiPost("/_local/tunnel/open-tailscale");
      showToast(t("toast.tailscaleOpen"));
    } catch (err) {
      showToast(err.message);
    }
  });

  // Settings controls
  async function updateSettings(patch) {
    try {
      await apiPost("/_local/settings", patch);
      showToast(t("settings.saved"));
      await refresh();
    } catch (err) {
      showToast(err.message);
    }
  }
  document.getElementById("setAllowWrite").addEventListener("change", (e) =>
    void updateSettings({ allowWrite: e.target.checked }),
  );
  document.getElementById("setAllowShell").addEventListener("change", (e) =>
    void updateSettings({ allowShell: e.target.checked }),
  );
  document.getElementById("setShieldSecrets").addEventListener("change", (e) =>
    void updateSettings({ shieldSecrets: e.target.checked }),
  );
  document.getElementById("setKeepAwake").addEventListener("change", (e) =>
    void updateSettings({ keepAwake: e.target.checked }),
  );

  document.getElementById("presetDev").addEventListener("click", () =>
    void updateSettings({ allowWrite: true, allowShell: true, shieldSecrets: true }),
  );
  document.getElementById("presetSafe").addEventListener("click", () =>
    void updateSettings({ allowWrite: false, allowShell: false, shieldSecrets: true }),
  );
  document.getElementById("presetEditOnly").addEventListener("click", () =>
    void updateSettings({ allowWrite: true, allowShell: false, shieldSecrets: true }),
  );

  async function pickFolderViaFinder(btn) {
    setBusy(btn, true, t("settings.roots.picking"));
    try {
      const res = await apiPost("/_local/roots/pick");
      if (res.unsupported) {
        showToast(t("toast.rootsPickUnsupported"));
        switchView("settings");
        const inputEl = document.getElementById("settingsAddRootInput");
        if (inputEl) inputEl.focus();
      } else if (res.cancelled) {
        showToast(t("toast.rootsPickCancelled"));
      } else {
        showToast(t("toast.rootsAddedPath", { path: res.added }));
      }
      await refresh();
    } catch (err) {
      showToast(err.message);
    } finally {
      setBusy(btn, false);
    }
  }
  document.getElementById("railPickRoot").addEventListener("click", (e) => void pickFolderViaFinder(e.currentTarget));
  document.getElementById("btnPickRootFinder").addEventListener("click", (e) => void pickFolderViaFinder(e.currentTarget));

  async function submitAddRoot() {
    const input = document.getElementById("settingsAddRootInput");
    const roCheckbox = document.getElementById("settingsAddRootReadonly");
    const btn = document.getElementById("btnSettingsAddRoot");
    const pathVal = input.value.trim();
    if (!pathVal) return;
    const readonly = Boolean(roCheckbox && roCheckbox.checked);
    setBusy(btn, true, t("settings.roots.adding"));
    try {
      await apiPost("/_local/roots", { action: "add", path: pathVal, readonly });
      input.value = "";
      if (roCheckbox) roCheckbox.checked = false;
      showToast(readonly ? t("toast.readonlyRootsAdded") : t("toast.rootsAdded"));
      await refresh();
    } catch (err) {
      showToast(err.message);
    } finally {
      setBusy(btn, false);
    }
  }
  document.getElementById("btnSettingsAddRoot").addEventListener("click", () => void submitAddRoot());
  document.getElementById("settingsAddRootInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void submitAddRoot();
    }
  });

  // Files & Git bindings
  document.getElementById("filesRootSelect").addEventListener("change", (e) => {
    explorerRoot = e.target.value;
    explorerPath = explorerRoot;
    explorerParent = null;
    void loadExplorer();
  });
  document.getElementById("btnFilesRefresh").addEventListener("click", () => void loadExplorer());
  document.getElementById("btnFilesUp").addEventListener("click", () => {
    if (explorerParent) {
      explorerPath = explorerParent;
      void loadExplorer();
    }
  });
  document.getElementById("tabBtnGit").addEventListener("click", () => setInspectorTab("git"));
  document.getElementById("tabBtnPreview").addEventListener("click", () => setInspectorTab("preview"));

  // Activity filter bindings
  document.getElementById("btnActivityRefresh").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    setBusy(btn, true, t("activity.refreshing"));
    try {
      await refresh();
    } finally {
      setBusy(btn, false);
    }
  });
  document.getElementById("auditSearchInput").addEventListener("input", () => {
    if (state) renderFilteredAudit(state.recentAudit || []);
  });
  document.getElementById("auditStatusFilter").addEventListener("change", () => {
    if (state) renderFilteredAudit(state.recentAudit || []);
  });

  // Keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeMobileDrawer(true);
      if (starPopupEl && !starPopupEl.hidden) {
        dismissStarPopup();
      }
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
      e.preventDefault();
      sidebarToggleEl.click();
    }
    if (e.metaKey || e.ctrlKey) {
      const views = ["workspace", "connect", "files", "activity", "settings"];
      const idx = Number(e.key) - 1;
      if (idx >= 0 && idx < views.length) {
        e.preventDefault();
        switchView(views[idx]);
      }
    }
  });

  ["starPopupCta", "starPopupDismiss", "starPopupClose", "topbarStarLink"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("click", dismissStarPopup);
  });

  // Language switcher
  if (langSelectEl) {
    langSelectEl.addEventListener("change", () => {
      I18N.setLocale(langSelectEl.value);
      applyLocale();
    });
  }

  function applyLocale() {
    I18N.applyStatic(document);
    if (langSelectEl) langSelectEl.value = I18N.getLocale();
    if (VIEW_KEYS[currentView]) {
      document.getElementById("topbarTitle").textContent = t(VIEW_KEYS[currentView]);
    }
    // Dynamic regions are memoized by content key; clear the keys so the next
    // refresh rebuilds every localized string instead of keeping Korean text.
    lastRootsKey = "";
    lastClientsKey = "";
    lastEventsKey = "";
    lastProcessesKey = "";
    lastRecentAuditKey = "";
    lastFullAuditKey = "";
    lastAuditFilterKey = "";
    lastLocalClientsKey = "";
    lastAccountsKey = "";
    lastFileReceiptsKey = "";
    lastSnippetJson = "";
    const filesSelectEl = document.getElementById("filesRootSelect");
    if (filesSelectEl) delete filesSelectEl.dataset.rootsKey;
    if (state) renderStatus(state);
  }

  void refresh();
  setInterval(() => void refresh(), 3000);
})();
