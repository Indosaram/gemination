import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import * as z from "zod/v4";
import { atomicWriteFile, PROFILE_NAME_RE } from "./config.ts";

const STUDIO_STATE_FILENAME = "studio-state.json";
const CHAT_URL_ORIGIN = "https://gemini.google.com";
const APP_URL_PATH = /^\/(?:u\/\d+\/)?app(?:\/[a-zA-Z0-9_-]+)*\/?$/;
const CHAT_URL_PATH = /^\/(?:u\/\d+\/)?app(?:\/[a-zA-Z0-9_-]+)+\/?$/;
const CHAT_URL_ERROR = "https://gemini.google.com의 채팅 주소를 입력하세요. 주소에 ? 또는 # 이후 내용이 있으면 지워 주세요.";

function geminiUrlSchema(path: RegExp) {
  return z.string().trim().max(2048)
    .regex(/^[^\s\\"'?\x00-\x1f\x7f#]+$/, CHAT_URL_ERROR)
    .pipe(z.url({ error: CHAT_URL_ERROR }))
    .transform((value, ctx) => {
      const url = new URL(value);
      if (url.origin !== CHAT_URL_ORIGIN || url.username || url.password || !path.test(url.pathname)) {
        ctx.addIssue({ code: "custom", message: CHAT_URL_ERROR });
        return z.NEVER;
      }
      return url.href;
    });
}

// Any Gemini app page, including a new chat at /app or /u/N/app.
export const geminiAppUrlSchema = geminiUrlSchema(APP_URL_PATH);
// A chat to resume needs its ID after /app; a bare /app opens a new chat.
export const geminiChatUrlSchema = geminiUrlSchema(CHAT_URL_PATH);

export const studioProfileNameSchema = z.string().regex(PROFILE_NAME_RE).refine((value) => !value.includes(".."));
export const studioRootSchema = z.string().refine(isAbsolute);

const studioProfileStateSchema = z.object({
  lastRoot: studioRootSchema.nullable(),
  geminiChatUrl: geminiChatUrlSchema.nullable(),
  updatedAt: z.iso.datetime(),
});
// Versions before 0.3.0 saved a bare /app as the chat. It names no chat to
// resume, so it reads as none instead of failing every profile in the file.
const savedStudioProfileStateSchema = studioProfileStateSchema.extend({
  geminiChatUrl: z.union([geminiChatUrlSchema, geminiAppUrlSchema.transform(() => null)]).nullable(),
});
const studioStateFileSchema = z.record(studioProfileNameSchema, savedStudioProfileStateSchema);

type StudioProfileState = Readonly<z.infer<typeof studioProfileStateSchema>>;
export type StudioState = Readonly<{
  profile: string;
  lastRoot: string | null;
  geminiChatUrl: string | null;
  updatedAt: string | null;
}>;

function readProfiles(path: string): Record<string, StudioProfileState> {
  if (!existsSync(path)) return {};
  return studioStateFileSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

export function readStudioState(configDir: string, profile: string): StudioState {
  const profiles = readProfiles(join(configDir, STUDIO_STATE_FILENAME));
  const saved = Object.hasOwn(profiles, profile) ? profiles[profile] : undefined;
  return saved ? { profile, ...saved } : { profile, lastRoot: null, geminiChatUrl: null, updatedAt: null };
}

export function updateStudioState(
  configDir: string,
  profile: string,
  patch: Partial<Pick<StudioProfileState, "lastRoot" | "geminiChatUrl">>,
): StudioState {
  studioProfileNameSchema.parse(profile);
  const path = join(configDir, STUDIO_STATE_FILENAME);
  const profiles = readProfiles(path);
  const saved = Object.hasOwn(profiles, profile) ? profiles[profile] : undefined;
  const next = studioProfileStateSchema.parse({
    lastRoot: patch.lastRoot === undefined ? saved?.lastRoot ?? null : patch.lastRoot,
    geminiChatUrl: patch.geminiChatUrl === undefined ? saved?.geminiChatUrl ?? null : patch.geminiChatUrl,
    updatedAt: new Date().toISOString(),
  });
  atomicWriteFile(path, `${JSON.stringify({ ...profiles, [profile]: next }, null, 2)}\n`, 0o600);
  return { profile, ...next };
}
