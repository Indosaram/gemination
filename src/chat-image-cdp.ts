import * as z from "zod/v4";
import { buildDiscoverySpec, PAGE_COLLECT_IMAGES_FN, PAGE_READ_IMAGE_FN } from "./chat-image-scripts.ts";
import {
  assertLoopbackCdpUrl,
  assertLoopbackCdpWsUrl,
  type ChatImageExtractorOptions,
  type ExtractedChatImage,
} from "./chat-image-validation.ts";
import { SecurityError } from "./security.ts";

async function cdpEvaluate(ws: WebSocket, id: number, expression: string, timeoutMs: number): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      reject(new Error("CDP call timed out: Runtime.evaluate"));
    }, timeoutMs);
    const onMessage = (event: MessageEvent) => {
      try {
        const msg = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } };
        if (msg.id !== id) return;
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        if (msg.error) reject(new Error(msg.error.message || "CDP Runtime.evaluate error"));
        else resolve(msg.result);
      } catch {
        // Ignore malformed frames
      }
    };
    ws.addEventListener("message", onMessage);
    ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  });
}

function matchesCdpTabUrl(tabUrl: string, targetUrl: string): boolean {
  const norm = targetUrl.replace(/\/+$/, "");
  return tabUrl === targetUrl || tabUrl.startsWith(`${norm}?`) || tabUrl.startsWith(`${norm}#`) || tabUrl.startsWith(`${norm}/`);
}

export async function extractViaCdp(options: ChatImageExtractorOptions): Promise<{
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
  const targets = z.array(z.object({
    id: z.string(),
    type: z.string(),
    url: z.string(),
    webSocketDebuggerUrl: z.string().optional(),
  })).parse(await targetsResp.json());

  let target = targets.find((t) => t.type === "page" && matchesCdpTabUrl(t.url, options.conversationUrl) && t.webSocketDebuggerUrl);
  let createdTargetId: string | null = null;
  if (!target) {
    const createResp = await fetch(`${cdpOrigin}/json/new?${encodeURIComponent(options.conversationUrl)}`, {
      method: "PUT",
      signal: AbortSignal.timeout(5_000),
    });
    if (!createResp.ok) {
      throw new Error(`Failed to open CDP tab at ${cdpOrigin} (HTTP ${createResp.status})`);
    }
    const created = z.object({
      id: z.string(),
      type: z.string().optional(),
      url: z.string().optional(),
      webSocketDebuggerUrl: z.string(),
    }).parse(await createResp.json());
    createdTargetId = created.id;
    target = { id: created.id, type: "page", url: created.url ?? options.conversationUrl, webSocketDebuggerUrl: created.webSocketDebuggerUrl };
  }

  const rawWsUrl = target.webSocketDebuggerUrl;
  if (!rawWsUrl) {
    throw new Error("Selected CDP target has no webSocketDebuggerUrl");
  }
  const ws = new WebSocket(assertLoopbackCdpWsUrl(rawWsUrl));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out connecting to CDP WebSocket")), 10_000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP WebSocket connection failed")); }, { once: true });
  });

  try {
    const spec = buildDiscoverySpec(options);
    const expr = `(async () => {
      const cfg = ${JSON.stringify(spec)};
      const collectFn = ${PAGE_COLLECT_IMAGES_FN};
      const readFn = ${PAGE_READ_IMAGE_FN};
      const deadline = Date.now() + cfg.waitMs;
      let snap = { href: location.href, items: [] };
      while (Date.now() < deadline) {
        snap = collectFn(cfg);
        if (snap.items.length > 0 && (!cfg.expectedId || String(snap.href || "").includes(cfg.expectedId))) {
          break;
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      const sliced = snap.items.length > cfg.limit ? snap.items.slice(snap.items.length - cfg.limit) : snap.items;
      const images = [];
      for (let i = 0; i < sliced.length; i++) {
        const item = sliced[i];
        const base64 = cfg.dryRun ? undefined : await readFn(item.src);
        images.push({ index: i, alt: item.alt, width: item.width, height: item.height, srcHost: item.srcHost, ...(base64 ? { base64 } : {}) });
      }
      return { resolvedUrl: String(snap.href || location.href), images };
    })()`;

    const evalRes = z.object({
      result: z.object({ value: z.unknown().optional() }),
      exceptionDetails: z.unknown().optional(),
    }).parse(await cdpEvaluate(ws, 1, expr, options.waitMs + 30_000));
    if (evalRes.exceptionDetails) {
      throw new Error("CDP image extraction threw an exception in page");
    }
    const payload = z.object({
      resolvedUrl: z.string(),
      images: z.array(z.object({
        index: z.number().int().nonnegative(),
        alt: z.string(),
        width: z.number().int().nonnegative(),
        height: z.number().int().nonnegative(),
        srcHost: z.string(),
        base64: z.string().optional(),
      })),
    }).parse(evalRes.result.value);
    if (payload.images.length > 0 && !payload.resolvedUrl.startsWith("https://gemini.google.com/")) {
      throw new SecurityError(`CDP tab navigated away from gemini.google.com: ${payload.resolvedUrl}`);
    }
    return { transport: "cdp", resolvedUrl: payload.resolvedUrl, images: payload.images };
  } finally {
    ws.close();
    if (createdTargetId) {
      await fetch(`${cdpOrigin}/json/close/${encodeURIComponent(createdTargetId)}`, { signal: AbortSignal.timeout(3_000) }).catch(() => {});
    }
  }
}
