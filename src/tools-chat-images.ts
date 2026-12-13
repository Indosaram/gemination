import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as z from "zod/v4";
import { version as PKG_VERSION } from "../package.json";
import { browserEnvironment } from "./aside-environment.ts";
import { hashFileStat, sha256, withFileReceiptWriter } from "./file-receipts.ts";
import { captureFileSnapshot } from "./file-undo.ts";
import { protectedPathCheck, resolveSafePath, SecurityError } from "./security.ts";
import type { UndoToolDeps } from "./tools-undo.ts";

export const MAX_CHAT_IMAGE_BYTES = 32 * 1024 * 1024;
const ALLOWED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const ASIDE_PROFILE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export type DetectedImageFormat = {
  readonly mime: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  readonly ext: ".png" | ".jpg" | ".webp" | ".gif";
};

export interface ExtractedChatImage {
  readonly index: number;
  readonly alt: string;
  readonly width: number;
  readonly height: number;
  readonly srcHost: string;
  readonly base64?: string;
}

export interface ChatImageExtractorOptions {
  readonly conversationUrl: string;
  readonly source: "auto" | "aside" | "cdp";
  readonly profile?: string;
  readonly cdpUrl?: string;
  readonly accountIndex?: number;
  readonly onlyGenerated: boolean;
  readonly limit: number;
  readonly minDimension: number;
  readonly waitMs: number;
  readonly dryRun: boolean;
}

export type ChatImageExtractor = (options: ChatImageExtractorOptions) => Promise<{
  readonly transport: "aside" | "cdp";
  readonly resolvedUrl: string;
  readonly images: readonly ExtractedChatImage[];
}>;

export interface ChatImagesToolDeps extends UndoToolDeps {
  readonly extractor?: ChatImageExtractor;
}

export function normalizeGeminiConversationUrl(raw: string, accountIndex?: number): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new SecurityError("conversation_url must not be empty");
  }
  const prefix = accountIndex !== undefined ? `/u/${accountIndex}` : "";
  // Allow bare conversation IDs such as `c_523cecedc9bc8bff` or `523cecedc9bc8bff`.
  const bareIdMatch = trimmed.match(/^(?:c_)?([a-fA-F0-9]{8,64})$/);
  if (bareIdMatch) {
    return `https://gemini.google.com${prefix}/app/${bareIdMatch[1]}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SecurityError(`Invalid conversation_url: ${trimmed}`);
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "gemini.google.com") {
    throw new SecurityError("conversation_url must be an https://gemini.google.com/ URL or conversation ID");
  }
  if (parsed.username || parsed.password) {
    throw new SecurityError("conversation_url must not contain credentials");
  }
  // Normalize /app/c_<hex> -> /app/<hex> since Gemini Web routes strip the c_ prefix.
  let normalizedPath = parsed.pathname.replace(/^(\/u\/\d+)?\/app\/c_([a-fA-F0-9]{8,64})(\/?)$/, "$1/app/$2$3");
  if (accountIndex !== undefined && !/^\/u\/\d+\//.test(normalizedPath)) {
    normalizedPath = `/u/${accountIndex}${normalizedPath.startsWith("/") ? "" : "/"}${normalizedPath}`;
  }
  parsed.pathname = normalizedPath;
  return parsed.toString();
}

export function assertLoopbackCdpUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new SecurityError(`Invalid cdp_url: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SecurityError("cdp_url must use http:// or https://");
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new SecurityError(`cdp_url must target loopback (127.0.0.1, localhost, or ::1), got: ${parsed.hostname}`);
  }
  return parsed.origin;
}

export function sniffImageMagic(bytes: Uint8Array): DetectedImageFormat | null {
  if (bytes.byteLength < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: "image/png", ext: ".png" };
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: ".jpg" };
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: "image/webp", ext: ".webp" };
  }
  // GIF: GIF87a or GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return { mime: "image/gif", ext: ".gif" };
  }
  return null;
}

export function sanitizeImageFilename(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0") || trimmed === "." || trimmed === "..") {
    throw new SecurityError(`Invalid image filename: ${raw}`);
  }
  if (/[\r\n\t]/.test(trimmed)) {
    throw new SecurityError(`Filename contains control characters: ${raw}`);
  }
  const base = basename(trimmed);
  if (base !== trimmed || base.startsWith(".")) {
    throw new SecurityError(`Invalid image filename: ${raw}`);
  }
  const ext = extname(base).toLowerCase();
  if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
    throw new SecurityError(
      `Disallowed image extension "${ext || "(none)"}" in "${raw}". Allowed: ${[...ALLOWED_IMAGE_EXTENSIONS].join(", ")}`,
    );
  }
  return base;
}

export function decodeBase64Image(raw: string): Buffer {
  const stripped = raw.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "").replace(/\s+/g, "");
  if (!stripped) {
    throw new Error("Empty base64 image payload");
  }
  const bytes = Buffer.from(stripped, "base64");
  if (bytes.byteLength === 0) {
    throw new Error("Decoded image payload is empty");
  }
  if (bytes.byteLength > MAX_CHAT_IMAGE_BYTES) {
    throw new SecurityError(
      `Image exceeds maximum allowed size (${bytes.byteLength} bytes > ${MAX_CHAT_IMAGE_BYTES} bytes)`,
    );
  }
  const format = sniffImageMagic(bytes);
  if (!format) {
    throw new SecurityError("Decoded payload is not a valid PNG, JPEG, WebP, or GIF image");
  }
  return bytes;
}

function findAsideBinary(): string | null {
  const envBin = process.env.GEMINATION_ASIDE_BIN?.trim();
  if (envBin) {
    const resolved = Bun.which(envBin);
    if (resolved) return resolved;
  }
  const fromPath = Bun.which("aside");
  if (fromPath) return fromPath;
  const home = process.env.HOME;
  if (home) {
    const localBin = join(home, ".local", "bin", "aside");
    const found = Bun.which(localBin);
    if (found) return found;
  }
  return null;
}

function discoverConnectedAsideProfile(asideBin: string): string | null {
  const res = spawnSync(asideBin, ["host", "profiles"], {
    encoding: "utf8",
    timeout: 10_000,
    env: browserEnvironment(),
  });
  if (res.status !== 0 || !res.stdout) return null;
  const lines = res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines.slice(1)) {
    const cols = line.split(/\t+|\s{2,}/).map((c) => c.trim());
    const id = cols[0];
    const status = (cols[cols.length - 1] ?? "").toLowerCase();
    if (id && status === "connected" && ASIDE_PROFILE_PATTERN.test(id)) {
      return id;
    }
  }
  return null;
}

function buildAsideDiscoveryCode(options: ChatImageExtractorOptions): string {
  const parsed = new URL(options.conversationUrl);
  const idMatch = parsed.pathname.match(/\/app\/([a-fA-F0-9]{8,64})(?:\/|$)/);
  const hasExplicitAccount = /^\/u\/\d+\//.test(parsed.pathname);
  const candidateUrls: string[] = [options.conversationUrl];
  if (idMatch && !hasExplicitAccount) {
    for (const idx of [1, 2, 3, 4]) {
      candidateUrls.push(`https://gemini.google.com/u/${idx}/app/${idMatch[1]}`);
    }
  }
  const spec = JSON.stringify({
    candidateUrls,
    expectedId: idMatch ? idMatch[1] : null,
    onlyGenerated: options.onlyGenerated,
    minDimension: options.minDimension,
    limit: options.limit,
    waitMs: options.waitMs,
    dryRun: options.dryRun,
  });
  return `
const spec = ${spec};
if (globalThis.__geminationImgTab) {
  await closeTab(globalThis.__geminationImgTab).catch(() => {});
  delete globalThis.__geminationImgTab;
  delete globalThis.__geminationImgItems;
}
const collectFn = (cfg) => {
  const imgs = [...document.querySelectorAll("img")];
  const out = [];
  const seen = new Set();
  for (const img of imgs) {
    const src = img.currentSrc || img.src || "";
    if (!src || seen.has(src)) continue;
    if (src.startsWith("https://lh3.googleusercontent.com/a/")) continue;
    if (src.includes("gstatic.com") || src.includes("favicon")) continue;
    if (img.closest("header, nav, [role='banner']")) continue;
    const w = img.naturalWidth || 0;
    const h = img.naturalHeight || 0;
    if (!img.complete || w < cfg.minDimension || h < cfg.minDimension) continue;
    const alt = (img.alt || "").slice(0, 200);
    const isBlobOrData = src.startsWith("blob:") || src.startsWith("data:image/");
    const isGeneratedHost = src.includes("lh3.googleusercontent.com/gg") || src.includes("googleusercontent.com/rd-gg");
    const isAiAlt = /ai generated/i.test(alt);
    if (cfg.onlyGenerated && !isBlobOrData && !isGeneratedHost && !isAiAlt) continue;
    let srcHost = "inline";
    if (src.startsWith("blob:")) srcHost = "blob";
    else if (src.startsWith("data:")) srcHost = "data";
    else { try { srcHost = new URL(src, location.href).hostname || "inline"; } catch { srcHost = "inline"; } }
    seen.add(src);
    out.push({ src, alt, width: w, height: h, srcHost });
  }
  return { href: location.href, items: out };
};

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
  globalThis.__geminationImgTab = activeTab;
  globalThis.__geminationImgItems = sliced;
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

function buildAsideReadOneImageCode(index: number): string {
  return `
const activeTab = globalThis.__geminationImgTab;
const items = globalThis.__geminationImgItems || [];
const item = items[${index}];
let base64 = null;
if (activeTab && item) {
  if (item.src.startsWith("data:image/")) {
    base64 = item.src;
  } else {
    // 1) Try in-page fetch (unrevoked blob:, same-origin, or CORS-enabled URLs)
    // 2) Fallback to untainted <canvas> drawImage (handles revoked blob: URLs decoded by Gemini Web)
    base64 = await activeTab.evaluate(async (src) => {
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
          if (dataUrl) return dataUrl;
        }
      } catch {}
      try {
        const img = [...document.querySelectorAll("img")].find((el) => (el.currentSrc || el.src) === src && el.complete && el.naturalWidth > 0);
        if (img) {
          const canvas = document.createElement("canvas");
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx2d = canvas.getContext("2d");
          if (ctx2d) {
            ctx2d.drawImage(img, 0, 0);
            const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
            if (dataUrl && dataUrl.startsWith("data:image/")) return dataUrl;
          }
        }
      } catch {}
      return null;
    }, item.src);

    // 3) Fallback for cross-origin https:// images (tainted canvas + CORS-blocked fetch): same-origin tab fetch
    if (!base64 && /^https:\\/\\//.test(item.src)) {
      const imgTab = await openTab(item.src);
      try {
        base64 = await imgTab.evaluate(async () => {
          const resp = await fetch(location.href, { credentials: "include" });
          if (!resp.ok) return null;
          const blob = await resp.blob();
          return await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : null);
            reader.onerror = () => reject(new Error("FileReader failed"));
            reader.readAsDataURL(blob);
          });
        });
      } finally {
        await closeTab(imgTab).catch(() => {});
      }
    }
  }
}
console.log("__GEMINATION_IMG_ONE__:" + JSON.stringify({ index: ${index}, base64 }));
`;
}

async function extractViaAside(options: ChatImageExtractorOptions): Promise<{
  readonly transport: "aside";
  readonly resolvedUrl: string;
  readonly images: readonly ExtractedChatImage[];
}> {
  const asideBin = findAsideBinary();
  if (!asideBin) {
    throw new Error("Aside CLI not found. Install Aside or pass source='cdp' with a loopback cdp_url.");
  }
  const profile = options.profile?.trim() || process.env.GEMINATION_ASIDE_PROFILE?.trim() || discoverConnectedAsideProfile(asideBin);
  if (!profile) {
    throw new Error("No connected Aside profile found. Open Aside or pass an explicit profile ID.");
  }
  if (!ASIDE_PROFILE_PATTERN.test(profile)) {
    throw new SecurityError(`Invalid Aside profile ID: ${profile}`);
  }

  const transport = new StdioClientTransport({
    command: asideBin,
    args: ["mcp", "--host", "local", "--profile", profile],
    env: browserEnvironment(),
    stderr: "ignore",
  });
  const client = new Client({ name: "gemination", version: PKG_VERSION });
  const timeoutMs = Math.max(options.waitMs + 45_000, 60_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Aside image extraction timed out")), timeoutMs);

  const replSchema = z.object({
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
    isError: z.boolean().optional(),
  });
  const runRepl = async (title: string, code: string): Promise<string> => {
    const raw = await client.callTool(
      { name: "repl", arguments: { title, code, profile_id: profile } },
      undefined,
      { signal: controller.signal, timeout: timeoutMs },
    );
    const parsed = replSchema.parse(raw);
    const fullText = parsed.content
      .filter((item) => item.type === "text" && typeof item.text === "string")
      .map((item) => item.text ?? "")
      .join("\n");
    if (parsed.isError) {
      throw new Error(`Aside extraction failed: ${fullText.slice(0, 400)}`);
    }
    return fullText;
  };

  let needsCleanup = false;
  try {
    await client.connect(transport, { signal: controller.signal, timeout: 15_000 });
    const discoveryText = await runRepl("Gemination Discover Chat Images", buildAsideDiscoveryCode(options));
    const marker = "__GEMINATION_IMAGES__:";
    const markerIdx = discoveryText.lastIndexOf(marker);
    if (markerIdx === -1) {
      throw new Error("Aside extraction did not emit an image payload");
    }
    const jsonLine = discoveryText.slice(markerIdx + marker.length).split(/\r?\n/, 1)[0] ?? "";
    const discovered = z
      .object({
        resolvedUrl: z.string(),
        images: z.array(
          z.object({
            index: z.number().int().nonnegative(),
            alt: z.string(),
            width: z.number().int().nonnegative(),
            height: z.number().int().nonnegative(),
            srcHost: z.string(),
          }),
        ),
      })
      .parse(JSON.parse(jsonLine));

    if (options.dryRun || discovered.images.length === 0) {
      return {
        transport: "aside",
        resolvedUrl: discovered.resolvedUrl,
        images: discovered.images,
      };
    }

    needsCleanup = true;
    const images: ExtractedChatImage[] = [];
    for (const meta of discovered.images) {
      const oneText = await runRepl(`Gemination Fetch Image ${meta.index + 1}`, buildAsideReadOneImageCode(meta.index));
      const oneMarker = "__GEMINATION_IMG_ONE__:";
      const oneIdx = oneText.lastIndexOf(oneMarker);
      let base64: string | undefined;
      if (oneIdx !== -1) {
        const oneJson = oneText.slice(oneIdx + oneMarker.length).split(/\r?\n/, 1)[0] ?? "";
        const parsedOne = z.object({ index: z.number(), base64: z.string().nullable() }).parse(JSON.parse(oneJson));
        if (parsedOne.base64) base64 = parsedOne.base64;
      }
      images.push({ ...meta, ...(base64 ? { base64 } : {}) });
    }

    return {
      transport: "aside",
      resolvedUrl: discovered.resolvedUrl,
      images,
    };
  } finally {
    if (needsCleanup) {
      await runRepl(
        "Gemination Cleanup Chat Image Tab",
        `if (globalThis.__geminationImgTab) { await closeTab(globalThis.__geminationImgTab).catch(() => {}); delete globalThis.__geminationImgTab; } delete globalThis.__geminationImgItems;`,
      ).catch(() => {});
    }
    clearTimeout(timer);
    await client.close().catch(() => {});
  }
}

async function cdpCall(ws: WebSocket, id: number, method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      reject(new Error(`CDP call timed out: ${method}`));
    }, timeoutMs);
    const onMessage = (event: MessageEvent) => {
      try {
        const msg = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } };
        if (msg.id !== id) return;
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        if (msg.error) reject(new Error(msg.error.message || `CDP error in ${method}`));
        else resolve(msg.result);
      } catch {
        // Ignore malformed frames
      }
    };
    ws.addEventListener("message", onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function extractViaCdp(options: ChatImageExtractorOptions): Promise<{
  readonly transport: "cdp";
  readonly resolvedUrl: string;
  readonly images: readonly ExtractedChatImage[];
}> {
  const rawCdpUrl = options.cdpUrl?.trim() || process.env.GEMINATION_CDP_URL?.trim();
  if (!rawCdpUrl) {
    throw new Error("cdp_url (or GEMINATION_CDP_URL) is required when source='cdp'");
  }
  const cdpOrigin = assertLoopbackCdpUrl(rawCdpUrl);
  const targetsResp = await fetch(`${cdpOrigin}/json/list`, { signal: AbortSignal.timeout(5_000) });
  if (!targetsResp.ok) {
    throw new Error(`Failed to query CDP targets at ${cdpOrigin}/json/list (HTTP ${targetsResp.status})`);
  }
  const targets = z
    .array(
      z.object({
        id: z.string(),
        type: z.string(),
        url: z.string(),
        webSocketDebuggerUrl: z.string().optional(),
      }),
    )
    .parse(await targetsResp.json());

  let target = targets.find((t) => t.type === "page" && t.url.startsWith(options.conversationUrl) && t.webSocketDebuggerUrl);
  let createdTargetId: string | null = null;

  if (!target) {
    const createResp = await fetch(`${cdpOrigin}/json/new?${encodeURIComponent(options.conversationUrl)}`, {
      method: "PUT",
      signal: AbortSignal.timeout(5_000),
    });
    if (!createResp.ok) {
      throw new Error(`Failed to open CDP tab at ${cdpOrigin} (HTTP ${createResp.status})`);
    }
    const created = z
      .object({
        id: z.string(),
        type: z.string().optional(),
        url: z.string().optional(),
        webSocketDebuggerUrl: z.string(),
      })
      .parse(await createResp.json());
    createdTargetId = created.id;
    target = { id: created.id, type: "page", url: created.url ?? options.conversationUrl, webSocketDebuggerUrl: created.webSocketDebuggerUrl };
  }

  const wsUrl = target.webSocketDebuggerUrl;
  if (!wsUrl) {
    throw new Error("Selected CDP target has no webSocketDebuggerUrl");
  }
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out connecting to CDP WebSocket")), 10_000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP WebSocket connection failed")); }, { once: true });
  });

  let nextId = 1;
  try {
    const expr = `(async () => {
      const cfg = ${JSON.stringify({ minDimension: options.minDimension, limit: options.limit, waitMs: options.waitMs, dryRun: options.dryRun })};
      const deadline = Date.now() + cfg.waitMs;
      let items = [];
      while (Date.now() < deadline) {
        const imgs = [...document.querySelectorAll("img")];
        const out = [];
        const seen = new Set();
        for (const img of imgs) {
          const src = img.currentSrc || img.src || "";
          if (!src || seen.has(src)) continue;
          if (src.startsWith("https://lh3.googleusercontent.com/a/")) continue;
          if (src.startsWith("https://www.gstatic.com/") || src.includes("favicon")) continue;
          if (img.closest("header, nav, [role='banner']")) continue;
          const w = img.naturalWidth || 0;
          const h = img.naturalHeight || 0;
          if (!img.complete || w < cfg.minDimension || h < cfg.minDimension) continue;
          let srcHost = "";
          try { srcHost = new URL(src, location.href).hostname; } catch { srcHost = "inline"; }
          seen.add(src);
          out.push({ src, alt: (img.alt || "").slice(0, 200), width: w, height: h, srcHost });
        }
        if (out.length > 0) { items = out; break; }
        await new Promise((r) => setTimeout(r, 300));
      }
      const sliced = items.length > cfg.limit ? items.slice(items.length - cfg.limit) : items;
      const images = [];
      for (let i = 0; i < sliced.length; i++) {
        const item = sliced[i];
        let base64;
        if (!cfg.dryRun) {
          if (item.src.startsWith("data:image/")) {
            base64 = item.src;
          } else {
            try {
              const resp = await fetch(item.src, { credentials: "include" });
              if (resp.ok) {
                const blob = await resp.blob();
                base64 = await new Promise((resolve, reject) => {
                  const reader = new FileReader();
                  reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : undefined);
                  reader.onerror = () => reject(new Error("FileReader failed"));
                  reader.readAsDataURL(blob);
                });
              }
            } catch {}
            if (!base64) {
              try {
                const img = [...document.querySelectorAll("img")].find((el) => (el.currentSrc || el.src) === item.src && el.complete && el.naturalWidth > 0);
                if (img) {
                  const canvas = document.createElement("canvas");
                  canvas.width = img.naturalWidth;
                  canvas.height = img.naturalHeight;
                  const ctx2d = canvas.getContext("2d");
                  if (ctx2d) {
                    ctx2d.drawImage(img, 0, 0);
                    const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
                    if (dataUrl && dataUrl.startsWith("data:image/")) base64 = dataUrl;
                  }
                }
              } catch {}
            }
          }
        }
        images.push({ index: i, alt: item.alt, width: item.width, height: item.height, srcHost: item.srcHost, ...(base64 ? { base64 } : {}) });
      }
      return { resolvedUrl: location.href, images };
    })()`;

    const evalRes = z
      .object({
        result: z.object({ value: z.unknown().optional() }),
        exceptionDetails: z.unknown().optional(),
      })
      .parse(
        await cdpCall(ws, nextId++, "Runtime.evaluate", {
          expression: expr,
          awaitPromise: true,
          returnByValue: true,
        }, options.waitMs + 30_000),
      );
    if (evalRes.exceptionDetails) {
      throw new Error("CDP image extraction threw an exception in page");
    }
    const payload = z
      .object({
        resolvedUrl: z.string(),
        images: z.array(
          z.object({
            index: z.number().int().nonnegative(),
            alt: z.string(),
            width: z.number().int().nonnegative(),
            height: z.number().int().nonnegative(),
            srcHost: z.string(),
            base64: z.string().optional(),
          }),
        ),
      })
      .parse(evalRes.result.value);
    return {
      transport: "cdp",
      resolvedUrl: payload.resolvedUrl,
      images: payload.images,
    };
  } finally {
    ws.close();
    if (createdTargetId) {
      await fetch(`${cdpOrigin}/json/close/${encodeURIComponent(createdTargetId)}`, { signal: AbortSignal.timeout(3_000) }).catch(() => {});
    }
  }
}

export const defaultChatImageExtractor: ChatImageExtractor = async (options) => {
  if (options.source === "aside") return await extractViaAside(options);
  if (options.source === "cdp") return await extractViaCdp(options);
  // auto: prefer connected Aside profile, fall back to loopback CDP if configured
  const asideBin = findAsideBinary();
  if (asideBin && (options.profile || process.env.GEMINATION_ASIDE_PROFILE || discoverConnectedAsideProfile(asideBin))) {
    return await extractViaAside(options);
  }
  if (options.cdpUrl || process.env.GEMINATION_CDP_URL) {
    return await extractViaCdp(options);
  }
  throw new Error(
    "No authenticated local browser transport available. Open Aside with a connected profile, or pass source='cdp' with a loopback cdp_url.",
  );
};

function assertNotSymlink(path: string): void {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) {
    throw new SecurityError(`Refusing to overwrite symlink: ${path}`);
  }
  if (st && !st.isFile()) {
    throw new SecurityError(`Destination exists and is not a regular file: ${path}`);
  }
}

export function registerChatImagesTool(deps: ChatImagesToolDeps): void {
  const { server, ctx, maxEditableBytes, isProtectedGitMetadataPath, writeAnn, runTool, jsonResult, errorResult } = deps;
  const extractor = deps.extractor ?? defaultChatImageExtractor;

  server.registerTool(
    "fetch_chat_images",
    {
      description:
        "Fetch generated images from a Gemini Web conversation via local Aside or loopback Chromium CDP and save verified image binaries directly into writable workspace directories (with optional mirror_dirs and undo snapshots).",
      inputSchema: {
        conversation_url: z
          .string()
          .min(1)
          .describe("Gemini Web conversation URL (https://gemini.google.com/app/...) or conversation ID (e.g. c_523cecedc9bc8bff)."),
        output_dir: z.string().min(1).describe("Target directory inside a writable workspace root."),
        filenames: z
          .array(z.string().min(1))
          .max(50)
          .optional()
          .describe("Optional exact image filenames (e.g. ['cover.jpg', 'scene1.jpg']) mapped in order to fetched images."),
        mirror_dirs: z
          .array(z.string().min(1))
          .max(10)
          .optional()
          .describe("Optional additional writable workspace directories to copy each saved image into."),
        source: z.enum(["auto", "aside", "cdp"]).optional().default("auto"),
        profile: z.string().min(1).optional().describe("Optional Aside browser profile ID."),
        cdp_url: z.string().min(1).optional().describe("Optional loopback Chromium CDP HTTP endpoint (e.g. http://127.0.0.1:9222)."),
        account_index: z
          .number()
          .int()
          .min(0)
          .max(9)
          .optional()
          .describe("Optional Google multi-account index (/u/<n>); when omitted, auto-probes /u/0..4 if redirected."),
        only_generated: z
          .boolean()
          .optional()
          .default(true)
          .describe("When true, filter out search thumbnails/UI icons and keep only Gemini-generated images."),
        limit: z.number().int().min(1).max(50).optional().default(20),
        min_dimension: z.number().int().min(32).max(4096).optional().default(256),
        wait_ms: z.number().int().min(500).max(60_000).optional().default(15_000),
        overwrite: z.boolean().optional().default(true),
        dry_run: z.boolean().optional().default(false),
      },
      annotations: writeAnn,
    },
    ({
      conversation_url,
      output_dir,
      filenames,
      mirror_dirs,
      source,
      profile,
      cdp_url,
      account_index,
      only_generated,
      limit,
      min_dimension,
      wait_ms,
      overwrite,
      dry_run,
    }) =>
      runTool("fetch_chat_images", `fetch_chat_images ${conversation_url} -> ${output_dir}`, async (auditReceipt) => {
        if (!dry_run && !ctx.config.allowWrite) {
          throw new SecurityError("Filesystem writes are disabled (--read-only mode)");
        }
        const normalizedUrl = normalizeGeminiConversationUrl(conversation_url, account_index);
        const normalizedCdpUrl = cdp_url ? assertLoopbackCdpUrl(cdp_url) : undefined;
        const sanitizedNames = filenames?.map((name) => sanitizeImageFilename(name));

        const safeOutputDir = resolveSafePath(output_dir, ctx.config.roots, ctx.defaultCwd, {
          allowMissingLeaf: true,
          readonlyRoots: ctx.config.readonlyRoots,
          requireWrite: !dry_run,
          configDir: ctx.configDir,
        });
        if (!dry_run && !ctx.config.allowShell && isProtectedGitMetadataPath(safeOutputDir)) {
          throw new SecurityError("Writing inside Git repository metadata is blocked when shell execution is disabled (--no-shell)");
        }
        const safeMirrorDirs = (mirror_dirs ?? []).map((dir) => {
          const resolved = resolveSafePath(dir, ctx.config.roots, ctx.defaultCwd, {
            allowMissingLeaf: true,
            readonlyRoots: ctx.config.readonlyRoots,
            requireWrite: !dry_run,
            configDir: ctx.configDir,
          });
          if (!dry_run && !ctx.config.allowShell && isProtectedGitMetadataPath(resolved)) {
            throw new SecurityError("Writing inside Git repository metadata is blocked when shell execution is disabled (--no-shell)");
          }
          return resolved;
        });

        const extracted = await extractor({
          conversationUrl: normalizedUrl,
          source,
          profile,
          cdpUrl: normalizedCdpUrl,
          accountIndex: account_index,
          onlyGenerated: only_generated,
          limit,
          minDimension: min_dimension,
          waitMs: wait_ms,
          dryRun: dry_run,
        });

        if (dry_run) {
          return jsonResult({
            dryRun: true,
            transport: extracted.transport,
            conversationUrl: extracted.resolvedUrl,
            outputDir: safeOutputDir,
            mirrorDirs: safeMirrorDirs,
            count: extracted.images.length,
            images: extracted.images.map((img) => ({
              index: img.index,
              alt: img.alt,
              width: img.width,
              height: img.height,
              srcHost: img.srcHost,
            })),
          });
        }

        if (extracted.images.length === 0) {
          return errorResult(
            `No generated images (>= ${min_dimension}px) found at ${extracted.resolvedUrl}. Confirm the conversation is signed in and has finished rendering images.`,
          );
        }

        const isProtected = protectedPathCheck(ctx.configDir);
        const saved: Array<{
          index: number;
          filename: string;
          path: string;
          mirroredPaths: string[];
          mime: string;
          bytes: number;
          width: number;
          height: number;
          alt: string;
          sha256: string;
        }> = [];
        const skipped: Array<{ index: number; reason: string; alt: string }> = [];

        return withFileReceiptWriter(ctx.configDir, (recordFileReceipt) => {
          for (let i = 0; i < extracted.images.length; i++) {
            const img = extracted.images[i]!;
            if (!img.base64) {
              skipped.push({ index: img.index, alt: img.alt, reason: "Image bytes could not be fetched from browser session" });
              continue;
            }
            const bytes = decodeBase64Image(img.base64);
            const format = sniffImageMagic(bytes)!;
            const targetFilename =
              sanitizedNames && i < sanitizedNames.length
                ? sanitizedNames[i]!
                : `image-${String(i + 1).padStart(2, "0")}${format.ext}`;

            const targetDirs = [safeOutputDir, ...safeMirrorDirs];
            const writtenPaths: string[] = [];

            for (const dir of targetDirs) {
              const targetPath = resolveSafePath(join(dir, targetFilename), ctx.config.roots, ctx.defaultCwd, {
                allowMissingLeaf: true,
                readonlyRoots: ctx.config.readonlyRoots,
                requireWrite: true,
                configDir: ctx.configDir,
              });
              if (isProtected(targetPath)) {
                throw new SecurityError(`Refusing to write protected path: ${targetPath}`);
              }
              if (!ctx.config.allowShell && isProtectedGitMetadataPath(targetPath)) {
                throw new SecurityError("Writing inside Git repository metadata is blocked when shell execution is disabled (--no-shell)");
              }
              assertNotSymlink(targetPath);
              const beforeStat = hashFileStat(targetPath);
              if (beforeStat && !overwrite) {
                throw new SecurityError(`Destination already exists (${targetPath}); pass overwrite=true to replace it`);
              }
              const afterHash = sha256(bytes);
              const changed = beforeStat?.sha256 !== afterHash;
              if (beforeStat && changed && beforeStat.bytes <= maxEditableBytes) {
                captureFileSnapshot(ctx.configDir, targetPath, beforeStat.sha256);
              }
              const receipt = recordFileReceipt(
                {
                  tool: "fetch_chat_images",
                  path: targetPath,
                  beforeSha256: beforeStat?.sha256 ?? null,
                  afterSha256: afterHash,
                  bytes: bytes.byteLength,
                  changed,
                },
                undefined,
                () => {
                  mkdirSync(dirname(targetPath), { recursive: true });
                  writeFileSync(targetPath, bytes);
                },
              );
              auditReceipt(receipt);
              writtenPaths.push(targetPath);
            }

            saved.push({
              index: img.index,
              filename: targetFilename,
              path: writtenPaths[0]!,
              mirroredPaths: writtenPaths.slice(1),
              mime: format.mime,
              bytes: bytes.byteLength,
              width: img.width,
              height: img.height,
              alt: img.alt,
              sha256: sha256(bytes),
            });
          }

          if (saved.length === 0) {
            return errorResult("Found image elements in conversation, but none returned valid downloadable image bytes.");
          }

          return jsonResult({
            transport: extracted.transport,
            conversationUrl: extracted.resolvedUrl,
            outputDir: safeOutputDir,
            mirrorDirs: safeMirrorDirs,
            savedCount: saved.length,
            skippedCount: skipped.length,
            saved,
            ...(skipped.length > 0 ? { skipped } : {}),
          });
        });
      }),
  );
}
