import type { ChatImageExtractorOptions } from "./chat-image-validation.ts";

// Shared page-context collector executed identically by Aside and Chromium CDP.
export const PAGE_COLLECT_IMAGES_FN = `(cfg) => {
  const isTrustedSrc = (src) => {
    if (!src) return false;
    if (/^data:image\\/[a-zA-Z0-9.+-]+;base64,/i.test(src)) return true;
    if (src.startsWith("blob:")) {
      try {
        const inner = new URL(src.slice(5));
        return inner.protocol === "https:" && inner.hostname.toLowerCase() === "gemini.google.com";
      } catch {
        return false;
      }
    }
    try {
      const u = new URL(src, location.href);
      if (u.protocol !== "https:" || u.username || u.password) return false;
      const h = u.hostname.toLowerCase();
      if (src.startsWith("https://lh3.googleusercontent.com/a/")) return false;
      if (h.includes("gstatic.com") || src.toLowerCase().includes("favicon")) return false;
      return (
        h === "gemini.google.com" ||
        h === "googleusercontent.com" ||
        h.endsWith(".googleusercontent.com") ||
        h === "ggpht.com" ||
        h.endsWith(".ggpht.com")
      );
    } catch {
      return false;
    }
  };

  const out = [];
  const seen = new Set();
  for (const img of document.querySelectorAll("img")) {
    const src = img.currentSrc || img.src || "";
    if (!src || seen.has(src) || !isTrustedSrc(src)) continue;
    if (img.closest("header, nav, [role='banner']")) continue;
    const w = img.naturalWidth || 0;
    const h = img.naturalHeight || 0;
    if (!img.complete || w < cfg.minDimension || h < cfg.minDimension) continue;
    const alt = (img.alt || "").slice(0, 200);
    const isBlobOrData = src.startsWith("blob:") || src.startsWith("data:image/");
    const isGeneratedHost =
      src.includes("lh3.googleusercontent.com/gg") || src.includes("googleusercontent.com/rd-gg");
    const isAiAlt = /ai generated/i.test(alt);
    if (cfg.onlyGenerated && !isBlobOrData && !isGeneratedHost && !isAiAlt) continue;
    let srcHost = "inline";
    if (src.startsWith("blob:")) srcHost = "blob";
    else if (src.startsWith("data:")) srcHost = "data";
    else {
      try { srcHost = new URL(src, location.href).hostname || "inline"; } catch { srcHost = "inline"; }
    }
    seen.add(src);
    out.push({ src, alt, width: w, height: h, srcHost });
  }
  return { href: location.href, items: out };
}`;

// Shared page-context reader: fetches credentials or falls back to lossless PNG canvas capture.
export const PAGE_READ_IMAGE_FN = `async (src) => {
  if (src.startsWith("data:image/")) return src;
  try {
    const resp = await fetch(src, { credentials: "include" });
    if (resp.ok) {
      const blob = await resp.blob();
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : null);
        reader.onerror = () => reject(new Error("FileReader failed"));
        reader.readAsDataURL(blob);
      });
      if (dataUrl && dataUrl.startsWith("data:image/")) return dataUrl;
    }
  } catch {}
  try {
    const img = [...document.querySelectorAll("img")].find(
      (el) => (el.currentSrc || el.src) === src && el.complete && el.naturalWidth > 0,
    );
    if (img) {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx2d = canvas.getContext("2d");
      if (ctx2d) {
        ctx2d.drawImage(img, 0, 0);
        const dataUrl = canvas.toDataURL("image/png");
        if (dataUrl && dataUrl.startsWith("data:image/")) return dataUrl;
      }
    }
  } catch {}
  return null;
}`;

export function buildDiscoverySpec(options: ChatImageExtractorOptions) {
  const parsed = new URL(options.conversationUrl);
  const idMatch = parsed.pathname.match(/\/app\/([a-fA-F0-9]{8,64})(?:\/|$)/);
  const hasExplicitAccount = /^\/u\/\d+\//.test(parsed.pathname);
  const candidateUrls: string[] = [options.conversationUrl];
  if (idMatch?.[1] && !hasExplicitAccount) {
    for (const idx of [1, 2, 3, 4]) {
      candidateUrls.push(`https://gemini.google.com/u/${idx}/app/${idMatch[1]}`);
    }
  }
  return {
    candidateUrls,
    expectedId: idMatch?.[1] ?? null,
    onlyGenerated: options.onlyGenerated,
    minDimension: options.minDimension,
    limit: options.limit,
    waitMs: options.waitMs,
    dryRun: options.dryRun,
  };
}

export function buildAsideDiscoveryCode(options: ChatImageExtractorOptions, stateKey: string): string {
  const spec = JSON.stringify(buildDiscoverySpec(options));
  const keyJson = JSON.stringify(stateKey);
  return `
const spec = ${spec};
const stateKey = ${keyJson};
if (globalThis[stateKey]?.tab) {
  await closeTab(globalThis[stateKey].tab).catch(() => {});
  delete globalThis[stateKey];
}
const collectFn = ${PAGE_COLLECT_IMAGES_FN};
let activeTab = null;
let collected = [];
let resolvedUrl = spec.candidateUrls[0];
for (const candidateUrl of spec.candidateUrls) {
  const tab = await openTab(candidateUrl);
  const probeDeadline = Date.now() + Math.min(spec.waitMs, 4500);
  let matchedId = !spec.expectedId;
  let snap = { href: candidateUrl, items: [] };
  while (Date.now() < probeDeadline) {
    snap = await tab.evaluate(collectFn, spec);
    resolvedUrl = snap?.href || candidateUrl;
    if (!spec.expectedId || resolvedUrl.includes(spec.expectedId)) {
      matchedId = true;
      if (Array.isArray(snap?.items) && snap.items.length > 0) break;
    } else {
      await new Promise((r) => setTimeout(r, 600));
      const recheck = await tab.evaluate(() => location.href);
      if (!recheck.includes(spec.expectedId)) {
        matchedId = false;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!matchedId) {
    await closeTab(tab).catch(() => {});
    continue;
  }
  activeTab = tab;
  const deadline = Date.now() + spec.waitMs;
  while (Date.now() < deadline) {
    snap = await tab.evaluate(collectFn, spec);
    resolvedUrl = snap?.href || resolvedUrl;
    if (Array.isArray(snap?.items) && snap.items.length > 0) {
      collected = snap.items;
      await new Promise((r) => setTimeout(r, 1200));
      const settled = await tab.evaluate(collectFn, spec);
      if (Array.isArray(settled?.items) && settled.items.length >= collected.length) {
        collected = settled.items;
      }
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  break;
}
const sliced = collected.length > spec.limit ? collected.slice(collected.length - spec.limit) : collected;
if (spec.dryRun || !activeTab || sliced.length === 0) {
  if (activeTab) await closeTab(activeTab).catch(() => {});
} else {
  globalThis[stateKey] = { tab: activeTab, items: sliced };
}
console.log("__GEMINATION_IMAGES__:" + JSON.stringify({
  resolvedUrl,
  images: sliced.map((item, index) => ({
    index,
    alt: item.alt,
    width: item.width,
    height: item.height,
    srcHost: item.srcHost,
  })),
}));
`;
}

export function buildAsideReadOneImageCode(index: number, stateKey: string): string {
  const keyJson = JSON.stringify(stateKey);
  return `
const state = globalThis[${keyJson}];
const activeTab = state?.tab;
const item = state?.items?.[${index}];
const readFn = ${PAGE_READ_IMAGE_FN};
let base64 = null;
if (activeTab && item) {
  base64 = await activeTab.evaluate(readFn, item.src);
  if (!base64 && /^https:\\/\\/([a-z0-9-]+\\.)*(googleusercontent\\.com|ggpht\\.com)\\//i.test(item.src)) {
    const imgTab = await openTab(item.src);
    try {
      base64 = await imgTab.evaluate(readFn, item.src);
    } finally {
      await closeTab(imgTab).catch(() => {});
    }
  }
}
console.log("__GEMINATION_IMG_ONE__:" + JSON.stringify({ index: ${index}, base64 }));
`;
}
