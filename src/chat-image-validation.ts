import { lstatSync } from "node:fs";
import { basename, extname } from "node:path";
import { SecurityError } from "./security.ts";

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
  readonly skipReason?: string;
}

export interface SkippedChatImage {
  readonly index: number;
  readonly alt: string;
  readonly reason: string;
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
  readonly skipped?: readonly SkippedChatImage[];
}>;

export function isValidAsideProfileId(profile: string): boolean {
  return ASIDE_PROFILE_PATTERN.test(profile);
}

export function normalizeGeminiConversationUrl(raw: string, accountIndex?: number): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new SecurityError("conversation_url must not be empty");
  }
  const bareIdMatch = trimmed.match(/^(?:c_)?([a-fA-F0-9]{8,64})$/);
  if (bareIdMatch?.[1]) {
    const prefix = accountIndex !== undefined ? `/u/${accountIndex}` : "";
    return `https://gemini.google.com${prefix}/app/${bareIdMatch[1]}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SecurityError(`Invalid conversation_url: ${trimmed}`);
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "gemini.google.com") {
    throw new SecurityError("conversation_url must be an https://gemini.google.com/app/<id> URL or conversation ID");
  }
  if (parsed.username || parsed.password || parsed.port) {
    throw new SecurityError("conversation_url must not contain credentials or a custom port");
  }
  if (parsed.search || parsed.hash) {
    throw new SecurityError("conversation_url must not include query parameters or hash fragments");
  }
  const pathMatch = parsed.pathname.match(/^(?:\/u\/(\d+))?\/app\/(?:c_)?([a-fA-F0-9]{8,64})\/?$/);
  if (!pathMatch?.[2]) {
    throw new SecurityError("conversation_url must point to a Gemini Web conversation (/app/<id>)");
  }
  const resolvedIndex = accountIndex ?? (pathMatch[1] !== undefined ? Number(pathMatch[1]) : undefined);
  const prefix = resolvedIndex !== undefined ? `/u/${resolvedIndex}` : "";
  return `https://gemini.google.com${prefix}/app/${pathMatch[2]}`;
}

function parseLoopbackUrl(raw: string, protocols: ReadonlySet<string>, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new SecurityError(`Invalid ${label}: ${raw}`);
  }
  if (!protocols.has(parsed.protocol)) {
    throw new SecurityError(`${label} must use ${[...protocols].join(" or ")}`);
  }
  if (parsed.username || parsed.password) {
    throw new SecurityError(`${label} must not contain credentials`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new SecurityError(`${label} must target loopback (127.0.0.1, localhost, or ::1), got: ${parsed.hostname}`);
  }
  return parsed;
}

export function assertLoopbackCdpUrl(raw: string): string {
  return parseLoopbackUrl(raw, new Set(["http:", "https:"]), "cdp_url").origin;
}

export function assertLoopbackCdpWsUrl(raw: string): string {
  return parseLoopbackUrl(raw, new Set(["ws:", "wss:"]), "CDP WebSocket URL").toString();
}

export function isTrustedGeminiImageUrl(raw: string): boolean {
  const src = raw.trim();
  if (!src) return false;
  if (/^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(src)) {
    return true;
  }
  if (src.startsWith("blob:")) {
    try {
      const inner = new URL(src.slice(5));
      return inner.protocol === "https:" && inner.hostname.toLowerCase() === "gemini.google.com";
    } catch {
      return false;
    }
  }
  try {
    const parsed = new URL(src);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (src.startsWith("https://lh3.googleusercontent.com/a/")) return false;
    if (host.includes("gstatic.com") || src.toLowerCase().includes("favicon")) return false;
    return (
      host === "gemini.google.com" ||
      host === "googleusercontent.com" ||
      host.endsWith(".googleusercontent.com") ||
      host === "ggpht.com" ||
      host.endsWith(".ggpht.com")
    );
  } catch {
    return false;
  }
}

export function sniffImageMagic(bytes: Uint8Array): DetectedImageFormat | null {
  if (bytes.byteLength < 12) return null;
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return { mime: "image/png", ext: ".png" };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: ".jpg" };
  }
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return { mime: "image/webp", ext: ".webp" };
  }
  if (
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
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
  const stripped = raw.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, "").replace(/\s+/g, "");
  if (!stripped) {
    throw new Error("Empty base64 image payload");
  }
  const bytes = Buffer.from(stripped, "base64");
  if (bytes.byteLength === 0) {
    throw new Error("Decoded image payload is empty");
  }
  if (bytes.byteLength > MAX_CHAT_IMAGE_BYTES) {
    throw new SecurityError(`Image exceeds maximum allowed size (${bytes.byteLength} bytes > ${MAX_CHAT_IMAGE_BYTES} bytes)`);
  }
  const format = sniffImageMagic(bytes);
  if (!format) {
    throw new SecurityError("Decoded payload is not a valid PNG, JPEG, WebP, or GIF image");
  }
  return bytes;
}

export function assertRegularWritableDestination(targetPath: string): void {
  const st = lstatSync(targetPath, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) {
    throw new SecurityError(`Refusing to overwrite symlink: ${targetPath}`);
  }
  if (st && !st.isFile()) {
    throw new SecurityError(`Destination exists and is not a regular file: ${targetPath}`);
  }
}
