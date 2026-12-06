// Picker reads and actions on a protected tab. Selection policy, bounded
// reselection, and the restoration decisions remain in the shared page program.
async function snapshotMode(item, withDocument, deadline) {
  snapshotRequire(await item.count() === 1 && await item.isVisible());
  const id = await item.getAttribute("data-mode-id", { timeout: remainingTime(deadline) });
  const name = item.locator(".label-container > .label");
  const label = await name.count() === 1 && await name.isVisible()
    ? (await name.innerText({ timeout: remainingTime(deadline) })).replace(/\s+/g, " ").trim() : "";
  if (!withDocument) return { id, label };
  const identity = await snapshotIdentity(tab, deadline);
  return { id, label, href: identity.href, account: identity.label };
}

async function snapshotLevels(menu, deadline) {
  const identity = await snapshotIdentity(tab, deadline);
  const options = { timeout: remainingTime(deadline) };
  const row = tab.locator(levelRow);
  snapshotRequire(await row.count() === 1 && await row.isVisible() && await row.getAttribute("aria-controls", options) === menu);
  const { id: mode } = await snapshotMode(tab.locator(checkedMode), false, deadline);
  const items = tab.locator('[id="' + menu + '"] [role="menuitemradio"]');
  const levels = [];
  for (let i = 0, n = await items.count(); i < n; i++) {
    const item = items.nth(i);
    const { label } = await snapshotMode(item, false, deadline);
    const selected = await item.getAttribute("aria-checked", options) === "true" ||
      (await item.getAttribute("class", options) ?? "").split(/\s+/).includes("selected");
    const disabled = await item.getAttribute("disabled", options) !== null || await item.getAttribute("aria-disabled", options) === "true";
    levels.push({ label, selected, disabled });
  }
  await snapshotIdentity(tab, deadline, identity.href);
  return { ...identity, mode, levels };
}

async function snapshotPickerOption(target, expected, deadline, forRestore) {
  const identity = await snapshotIdentity(tab, deadline, expected.location);
  const checked = await snapshotMode(tab.locator(checkedMode), false, deadline);
  snapshotRequire(/^[a-f0-9]{16}$/.test(checked.id ?? ""));
  if (expected.mode && checked.id !== expected.mode) throw new Error("web_model_mismatch");
  let original = checked.id;
  let actionTarget;
  if (target.level === undefined) {
    const selector = '[role="menuitemradio"][data-mode-id="' + target.mode + '"]';
    actionTarget = { selector, role: "menuitemradio" };
  } else {
    if (expected.label && checked.label !== expected.label) throw new Error("web_model_mismatch");
    const menu = await tab.locator(levelRow).getAttribute("aria-controls", { timeout: remainingTime(deadline) });
    snapshotRequire(/^[\w-]+$/.test(menu ?? ""));
    const { levels, mode } = await snapshotLevels(menu, deadline);
    const selected = levels.filter(level => level.selected);
    snapshotRequire(mode === checked.id && selected.length === 1 && levels.filter(level => level.label === target.level).length === 1);
    original = selected[0].label;
    if (expected.level && original !== expected.level) throw new Error("web_model_mismatch");
    const scope = '[id="' + menu + '"]';
    actionTarget = { scope, menu, selector: scope + ' [role="menuitemradio"]', index: levels.findIndex(level => level.label === target.level), role: "menuitemradio" };
  }
  const clicked = original !== (target.level ?? target.mode);
  if (clicked) await snapshotAction(tab, { ...actionTarget, forRestore }, "click", expected.location, deadline, async ref => {
    const choice = await snapshotMode(ref, false, deadline);
    const current = await snapshotMode(tab.locator(checkedMode), false, deadline);
    snapshotRequire(current.id === checked.id && current.label === checked.label);
    if (target.level === undefined) snapshotRequire(choice.id === target.mode && (!expected.label || choice.label === expected.label));
    else {
      const latest = await snapshotLevels(actionTarget.menu, deadline);
      const selected = latest.levels.filter(level => level.selected);
      snapshotRequire(latest.mode === checked.id && selected.length === 1 && selected[0].label === original && choice.label === target.level);
    }
    const options = { timeout: remainingTime(deadline) };
    snapshotRequire(await ref.getAttribute("disabled", options) === null && await ref.getAttribute("aria-disabled", options) !== "true");
  });
  return { href: identity.href, account: identity.label, original, clicked };
}

async function snapshotDispatchPicker(model, deadline) {
  if (!model) return {};
  const checked = tab.locator(checkedMode);
  if (await checked.count() !== 1 || !await checked.isVisible()) return { pickerClosed: true };
  const mode = await snapshotMode(checked, false, deadline);
  if (mode.id !== model.id) return { pickerDrift: true };
  if (mode.label !== model.label) throw new Error("web_model_mismatch");
  if (model.thinking === undefined) return {};
  const menu = await tab.locator(levelRow).getAttribute("aria-controls", { timeout: remainingTime(deadline) });
  if (!/^[\w-]+$/.test(menu ?? "")) return { pickerClosed: true };
  const { levels, mode: owner } = await snapshotLevels(menu, deadline);
  const selected = levels.filter(level => level.selected);
  if (owner !== mode.id || selected.length !== 1 || !levels.some(level => level.label === model.thinking)) throw new Error("web_model_mismatch");
  return selected[0].label === model.thinking ? {} : { pickerDrift: true };
}
