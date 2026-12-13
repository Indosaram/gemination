import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as z from "zod/v4";
import { version as PKG_VERSION } from "../package.json";
import { browserEnvironment } from "./aside-environment.ts";
import { buildAsideDiscoveryCode, buildAsideReadOneImageCode } from "./chat-image-scripts.ts";
import {
  isValidAsideProfileId,
  type ChatImageExtractorOptions,
  type ExtractedChatImage,
} from "./chat-image-validation.ts";
import { SecurityError } from "./security.ts";

export function findAsideBinary(): string | null {
  const envBin = process.env.GEMINATION_ASIDE_BIN?.trim();
  if (envBin) {
    const resolved = Bun.which(envBin);
    if (resolved) return resolved;
  }
  const fromPath = Bun.which("aside");
  if (fromPath) return fromPath;
  const home = process.env.HOME;
  if (home) {
    const resolved = Bun.which(join(home, ".local", "bin", "aside"));
    if (resolved) return resolved;
  }
  return null;
}

export function discoverConnectedAsideProfile(asideBin: string): string | null {
  const res = spawnSync(asideBin, ["host", "profiles"], {
    encoding: "utf8",
    timeout: 10_000,
    env: browserEnvironment(),
  });
  if (res.status !== 0 || !res.stdout) return null;
  for (const line of res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(1)) {
    const cols = line.split(/\t+|\s{2,}/).map((c) => c.trim());
    const id = cols[0];
    const status = (cols[cols.length - 1] ?? "").toLowerCase();
    if (id && status === "connected" && isValidAsideProfileId(id)) {
      return id;
    }
  }
  return null;
}

export async function extractViaAside(options: ChatImageExtractorOptions): Promise<{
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
  if (!isValidAsideProfileId(profile)) {
    throw new SecurityError(`Invalid Aside profile ID: ${profile}`);
  }

  const stateKey = `__geminationImg_${randomUUID()}`;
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
    const discoveryText = await runRepl("Gemination Discover Chat Images", buildAsideDiscoveryCode(options, stateKey));
    const marker = "__GEMINATION_IMAGES__:";
    const markerIdx = discoveryText.lastIndexOf(marker);
    if (markerIdx === -1) {
      throw new Error("Aside extraction did not emit an image payload");
    }
    const jsonLine = discoveryText.slice(markerIdx + marker.length).split(/\r?\n/, 1)[0] ?? "";
    const discovered = z.object({
      resolvedUrl: z.string(),
      images: z.array(z.object({
        index: z.number().int().nonnegative(),
        alt: z.string(),
        width: z.number().int().nonnegative(),
        height: z.number().int().nonnegative(),
        srcHost: z.string(),
      })),
    }).parse(JSON.parse(jsonLine));

    if (options.dryRun || discovered.images.length === 0) {
      return { transport: "aside", resolvedUrl: discovered.resolvedUrl, images: discovered.images };
    }

    needsCleanup = true;
    const images: ExtractedChatImage[] = [];
    for (const meta of discovered.images) {
      const oneText = await runRepl(`Gemination Fetch Image ${meta.index + 1}`, buildAsideReadOneImageCode(meta.index, stateKey));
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
    return { transport: "aside", resolvedUrl: discovered.resolvedUrl, images };
  } finally {
    if (needsCleanup) {
      const keyJson = JSON.stringify(stateKey);
      await runRepl(
        "Gemination Cleanup Chat Image Tab",
        `if (globalThis[${keyJson}]?.tab) { await closeTab(globalThis[${keyJson}].tab).catch(() => {}); } delete globalThis[${keyJson}];`,
      ).catch(() => {});
    }
    clearTimeout(timer);
    await client.close().catch(() => {});
  }
}
