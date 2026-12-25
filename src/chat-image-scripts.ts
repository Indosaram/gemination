import type { ChatImageExtractorOptions } from "./chat-image-validation.ts";

export const ASIDE_DISCOVERY_MARKER = "__GEMINATION_IMAGES__:";
export const ASIDE_CHUNK_MARKER = "__GEMINATION_IMG_CHUNK__:";
export const ASIDE_IMAGE_CHUNK_SIZE = 40_960; // 40 KiB (within 32–48 KiB safe console.log window)

// Zero-dependency SHA-256 helper for Aside's browser/JS REPL runtime:
// prefers Web Crypto (crypto.subtle) and falls back to pure-JS RFC 6234 SHA-256
// without assuming node:crypto or node:fs exists.
const ASIDE_SHA256_FN = `async (str) => {
  const toUtf8 = (s) => {
    if (typeof TextEncoder === "function") return new TextEncoder().encode(s);
    const out = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        const c2 = s.charCodeAt(++i);
        const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return new Uint8Array(out);
  };
  const bytes = toUtf8(str);
  if (typeof globalThis.crypto?.subtle?.digest === "function") {
    const buf = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  const K = new Uint32Array([
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
  ]);
  const H = new Uint32Array([
    0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19,
  ]);
  const bitLen = bytes.length * 8;
  const paddedLen = (((bytes.length + 9) + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  const W = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((W[i - 15] >>> 7) | (W[i - 15] << 25)) ^ ((W[i - 15] >>> 18) | (W[i - 15] << 14)) ^ (W[i - 15] >>> 3);
      const s1 = ((W[i - 2] >>> 17) | (W[i - 2] << 15)) ^ ((W[i - 2] >>> 19) | (W[i - 2] << 13)) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return Array.from(H, (x) => x.toString(16).padStart(8, "0")).join("");
}`;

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

export function buildAsideReadOneImageCode(
  index: number,
  stateKey: string,
  chunkSize: number = ASIDE_IMAGE_CHUNK_SIZE,
): string {
  const keyJson = JSON.stringify(stateKey);
  const safeChunkSize = Math.max(1024, Math.floor(chunkSize));
  return `
const state = globalThis[${keyJson}];
const activeTab = state?.tab;
const item = state?.items?.[${index}];
const readFn = ${PAGE_READ_IMAGE_FN};
const sha256Hex = ${ASIDE_SHA256_FN};
delete globalThis.__geminationImgB64;
if (state) delete state.currentSha256;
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
if (typeof base64 !== "string" || base64.length === 0) {
  console.log(${JSON.stringify(ASIDE_CHUNK_MARKER)} + JSON.stringify({
    index: ${index},
    totalLen: 0,
    offset: 0,
    chunk: "",
    sha256: null,
  }));
} else {
  const totalLen = base64.length;
  const sha256 = await sha256Hex(base64);
  const chunk = base64.slice(0, ${safeChunkSize});
  if (totalLen > chunk.length) {
    globalThis.__geminationImgB64 = base64;
    if (state) state.currentSha256 = sha256;
  } else {
    delete globalThis.__geminationImgB64;
  }
  console.log(${JSON.stringify(ASIDE_CHUNK_MARKER)} + JSON.stringify({
    index: ${index},
    totalLen,
    offset: 0,
    chunk,
    sha256,
  }));
}
`;
}

export function buildAsideReadImageChunkCode(
  index: number,
  stateKey: string,
  offset: number,
  chunkSize: number = ASIDE_IMAGE_CHUNK_SIZE,
): string {
  const keyJson = JSON.stringify(stateKey);
  const safeOffset = Math.max(0, Math.floor(offset));
  const safeChunkSize = Math.max(1024, Math.floor(chunkSize));
  return `
const state = globalThis[${keyJson}];
const b64 = typeof globalThis.__geminationImgB64 === "string" ? globalThis.__geminationImgB64 : "";
const totalLen = b64.length;
const chunk = b64.slice(${safeOffset}, ${safeOffset + safeChunkSize});
const sha256 = typeof state?.currentSha256 === "string" ? state.currentSha256 : null;
if (${safeOffset} + chunk.length >= totalLen) {
  delete globalThis.__geminationImgB64;
  if (state) delete state.currentSha256;
}
console.log(${JSON.stringify(ASIDE_CHUNK_MARKER)} + JSON.stringify({
  index: ${index},
  totalLen,
  offset: ${safeOffset},
  chunk,
  sha256,
}));
`;
}

export function buildAsideCleanupCode(stateKey: string): string {
  const keyJson = JSON.stringify(stateKey);
  return `delete globalThis.__geminationImgB64; if (globalThis[${keyJson}]?.tab) { await closeTab(globalThis[${keyJson}].tab).catch(() => {}); } delete globalThis[${keyJson}];`;
}
