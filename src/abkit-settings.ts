import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { asideBinding } from "./aside-environment.ts";
import { claimDedicatedDirectory } from "./chromium-settings.ts";

// ABKit (stencil-hq/abkit) is a WebKit host that a parent process drives over
// its standard streams. One data dir holds the website data of every profile
// that host opens, each profile in a folder of its name.
export const abkitProfileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
export const abkitBinding = asideBinding.pick({ GEMINATION_GOOGLE_ACCOUNT: true, GEMINATION_ASIDE_MODE_ID: true }).extend({
  GEMINATION_BROWSER: z.literal("abkit"),
  GEMINATION_ABKIT_BIN: z.string().refine(isAbsolute),
  GEMINATION_ABKIT_DATA_DIR: z.string().refine(isAbsolute),
  GEMINATION_ABKIT_PROFILE: abkitProfileName,
  GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: z.literal("1").optional(),
});
export type AbkitBinding = z.infer<typeof abkitBinding>;
export interface AbkitTarget {
  readonly executable: string;
  readonly dataDir: string;
  readonly profile: string;
}

// The host omp and Tern install for a user, unless an override names another.
export function findAbkitHost(override?: string, env: Readonly<Record<string, string | undefined>> = process.env, platform: string = process.platform): string | null {
  if (override !== undefined) return Bun.which(override) ?? null;
  const home = (platform === "win32" ? env.USERPROFILE : env.HOME) ?? homedir();
  return Bun.which(join(home, ".o2", "lib", "abkit", platform === "win32" ? "ABHost.exe" : "ABHost")) ?? null;
}

// Claimed as a Chromium profile is, with the same privacy checks. Every ABKit
// release reads one data format and an update moves the host's real path, so
// the claim names the engine rather than an executable.
export function abkitDataDirectory(path: string, access: { readonly checkOnly?: boolean } = {}): string {
  return claimDedicatedDirectory(path, () => "abkit", access);
}
