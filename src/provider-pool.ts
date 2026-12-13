import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";
import { abkitDataDirectory, abkitProfileName, findAbkitHost, type AbkitTarget } from "./abkit-settings.ts";
import { asideBinding } from "./aside-environment.ts";
import { browserProxyConfigSchema, browserProxyEnvironment, resolveBrowserProxy } from "./browser-proxy.ts";
import { canonicalizePath, foldForComparison, normalizeWin32ComparisonPath } from "./canonical-path.ts";
import type { ChromiumLaunch } from "./cdp-pipe.ts";
import { dedicatedDirectory, family, findChromium, unsafeProfileLocation } from "./chromium-settings.ts";
import { ProviderError } from "./provider-release.ts";

export const MAX_POOL_CONFIG_BYTES = 1 << 20;
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const path = z.string().min(1).max(4096).refine(value => isAbsolute(value) && !value.includes("\0"));
const executable = z.string().min(1).max(4096).refine(value => !value.includes("\0"));
const common = {
  id: identifier,
  email: asideBinding.shape.GEMINATION_GOOGLE_ACCOUNT,
  modeId: asideBinding.shape.GEMINATION_ASIDE_MODE_ID,
  enabled: z.boolean().optional(),
};
const chromiumAccount = z.object({
  ...common, browser: family, profileDir: path.optional(), executable: executable.optional(),
  headless: z.boolean().optional(), proxy: identifier.optional(),
}).strict();
const asideAccount = z.object({
  ...common, asideProfile: asideBinding.shape.GEMINATION_ASIDE_PROFILE,
  asideBin: executable.optional(),
}).strict();
// The members of one data dir share one ABKit store, each in its own profile
// (the account ID unless named).
const abkitAccount = z.object({
  ...common, browser: z.literal("abkit"), executable: executable.optional(), dataDir: path.optional(), profile: abkitProfileName.optional(),
}).strict();
const configSchema = z.object({
  version: z.literal(1), id: identifier,
  maxConcurrentPerEgress: z.number().int().min(1).max(32).default(1),
  proxies: z.record(identifier, browserProxyConfigSchema).default({}),
  accounts: z.array(z.union([chromiumAccount, abkitAccount, asideAccount])).min(1).max(32),
}).strict();
const distinctAbkitProfiles = "Provider pool accounts must use distinct ABKit profiles.";
const distinctDirectories = "Provider pool browser profiles must be distinct, non-nested directories.";
export type ProviderPoolConfig = z.infer<typeof configSchema>;
export interface ProviderPoolMember {
  readonly id: string;
  readonly driverPath: string;
  readonly binding: Readonly<Record<string, string>>;
  readonly launch?: ChromiumLaunch;
  readonly abkit?: AbkitTarget;
}
export interface ProviderPoolBootstrap {
  readonly version: 1;
  readonly id: string;
  readonly maxConcurrentPerEgress: number;
  readonly accounts: readonly Pick<ProviderPoolMember, "id" | "driverPath" | "binding">[];
}
export interface PreparedProviderPool {
  readonly bootstrap: ProviderPoolBootstrap;
  readonly members: readonly ProviderPoolMember[];
}

const publicPoolStatus = z.object({
  object: z.literal("gemination.pool"), id: identifier,
  max_concurrent_per_egress: z.number().int().min(1).max(32),
  accounts: z.array(z.object({
    id: identifier, egress: z.string().regex(/^(direct|proxy-[1-9][0-9]?)$/),
    busy: z.boolean(), available: z.boolean(),
    in_flight: z.number().int().min(0).max(3).optional(),
    max_concurrent_per_account: z.number().int().min(1).max(3).optional(),
    state: z.enum(["ready", "busy", "egress_busy", "cooldown", "waiting_interval"]),
    retry_after_seconds: z.number().int().nonnegative(),
    cooldown_seconds: z.number().int().nonnegative().optional(), egress_busy: z.boolean().optional(),
    last_outcome: z.enum(["proven_no_send", "outcome_unknown", "observed_error", "completed", "not_sent"]).optional(),
    last_error_code: z.enum([
      "browser_launch_failed", "browser_profile_refused", "browser_login_required", "conversation_mismatch",
      "aside_scripts_blocked", "web_model_mismatch", "browser_timeout", "browser_canceled", "browser_failed",
      "google_sorry_cooldown", "gemini_error_cooldown", "gemini_error_reply", "browser_busy",
      "invalid_browser_tool_reply", "invalid_browser_json_reply", "idempotency_store_unavailable",
    ]).optional(),
    action: z.enum(["none", "wait", "check_browser", "check_profile", "sign_in", "inspect_last_turn",
      "enable_page_scripts", "refresh_models", "inspect_model_reply", "check_journal"]),
  })).max(32),
});

export function parseProviderPoolStatus(value: unknown): z.infer<typeof publicPoolStatus> {
  const parsed = publicPoolStatus.safeParse(value);
  if (!parsed.success) throw new ProviderError("Invalid provider pool status response.");
  // Zod object schemas strip unknown fields at every level. A wrong or newer
  // endpoint must not turn the status command into a credential/debug dump.
  return parsed.data;
}

// Bound the parser's work even for a syntactically valid but deeply nested input.
// Values and parser errors are never included in the public diagnostic.
function checkShapeBudget(value: unknown): void {
  const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const next = pending.pop()!;
    if (++nodes > 8192 || next.depth > 12) throw new ProviderError("Provider pool configuration is too complex.");
    if (next.value && typeof next.value === "object") {
      for (const child of Object.values(next.value)) pending.push({ value: child, depth: next.depth + 1 });
    }
  }
}

export async function parseProviderPool(source: string): Promise<ProviderPoolConfig> {
  if (Buffer.byteLength(source) > MAX_POOL_CONFIG_BYTES) throw new ProviderError("Provider pool configuration exceeds 1 MiB.");
  let value: unknown;
  try { value = JSON.parse(source); }
  catch { throw new ProviderError("Provider pool configuration must be valid JSON."); }
  checkShapeBudget(value);
  // JSON.parse alone silently accepts duplicate members. Parse the already-valid
  // JSON with the existing YAML parser solely to reject duplicate object keys.
  const { parseDocument } = await import("yaml");
  if (parseDocument(source, { uniqueKeys: true, prettyErrors: false }).errors.length) {
    throw new ProviderError("Provider pool configuration has duplicate or ambiguous object keys.");
  }
  const parsed = configSchema.safeParse(value);
  if (!parsed.success) throw new ProviderError("Invalid provider pool configuration. Check version, IDs, account fields and proxy environment references; unknown fields are not accepted.");
  const config = parsed.data;
  if (Object.keys(config.proxies).length > 32) throw new ProviderError("A provider pool supports at most 32 proxy definitions.");
  const ids = new Set<string>(), emails = new Set<string>(), asides = new Set<string>(), abkits = new Set<string>();
  for (const account of config.accounts) {
    if (ids.has(account.id)) throw new ProviderError("Provider pool account IDs must be unique.");
    if (emails.has(account.email)) throw new ProviderError("Provider pool Google account email addresses must be unique.");
    ids.add(account.id); emails.add(account.email);
    if ("browser" in account && account.browser === "abkit") {
      // As written here; serving compares the resolved folders too.
      const profile = JSON.stringify([account.dataDir ?? null, account.profile ?? account.id]);
      if (abkits.has(profile)) throw new ProviderError(distinctAbkitProfiles);
      abkits.add(profile);
    } else if ("browser" in account) {
      if (account.proxy && !Object.hasOwn(config.proxies, account.proxy)) throw new ProviderError(`Pool account ${account.id} references an undefined proxy.`);
    } else {
      if (asides.has(account.asideProfile)) throw new ProviderError("Provider pool accounts must use distinct Aside profiles.");
      asides.add(account.asideProfile);
    }
  }
  if (!config.accounts.some(account => account.enabled !== false)) throw new ProviderError("Enable at least one provider pool account.");
  return config;
}

export async function readProviderPool(filename: string): Promise<ProviderPoolConfig> {
  let source: string;
  let fd: number | undefined;
  try {
    fd = openSync(resolve(filename), "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_POOL_CONFIG_BYTES) throw new Error("size");
    const bytes = Buffer.alloc(MAX_POOL_CONFIG_BYTES + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = readSync(fd, bytes, count, bytes.length - count, null);
      if (!read) break;
      count += read;
    }
    if (count > MAX_POOL_CONFIG_BYTES) throw new Error("size");
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count));
  } catch {
    throw new ProviderError("Cannot read provider pool configuration. Use a UTF-8 JSON file of at most 1 MiB.");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return parseProviderPool(source);
}

function profileIdentity(value: string): string {
  const canonical = canonicalizePath(value, { allowMissing: true });
  return process.platform === "win32" ? foldForComparison(normalizeWin32ComparisonPath(canonical))
    : process.platform === "darwin" ? foldForComparison(canonical) : canonical;
}

export function prepareProviderPool(
  config: ProviderPoolConfig,
  configDir: string,
  options: { readonly claimProfiles?: boolean; readonly accountId?: string } = {},
  environment: Readonly<Record<string, string | undefined>> = process.env,
): PreparedProviderPool {
  const selected = options.accountId === undefined
    ? config.accounts.filter(account => account.enabled !== false)
    : config.accounts.filter(account => account.id === options.accountId);
  if (!selected.length) throw new ProviderError("The selected provider pool account does not exist.");
  // Resolved directories: Chromium profiles and ABKit data dirs never overlap,
  // and ABKit members share a data dir only as equals.
  const directories: { readonly identity: string; readonly abkit: boolean }[] = [];
  // Every ABKit member owns its profile, enabled or not: a login selects only
  // its own member and must not open another member's folder. A profile is a
  // folder of its data dir, so names compare as the file system compares them.
  const defaultDataDir = join(configDir, "provider", "pools", config.id, "abkit-data");
  const abkitProfiles = new Set<string>();
  for (const account of config.accounts) {
    if (!("browser" in account) || account.browser !== "abkit") continue;
    let profile: string;
    try { profile = profileIdentity(join(profileIdentity(resolve(account.dataDir ?? defaultDataDir)), account.profile ?? account.id)); }
    catch { throw new ProviderError(`Pool account ${account.id}: cannot resolve the dedicated profile directory.`); }
    if (abkitProfiles.has(profile)) throw new ProviderError(distinctAbkitProfiles);
    abkitProfiles.add(profile);
  }
  const claimDirectory = (id: string, path: string, abkit: boolean) => {
    let identity: string;
    try { identity = profileIdentity(path); }
    catch { throw new ProviderError(`Pool account ${id}: cannot resolve the dedicated profile directory.`); }
    if (directories.some(other => (identity === other.identity && !(abkit && other.abkit)) ||
        identity.startsWith(other.identity + sep) || other.identity.startsWith(identity + sep))) {
      throw new ProviderError(distinctDirectories);
    }
    directories.push({ identity, abkit });
    return identity;
  };
  let members: ProviderPoolMember[] = selected.map(account => {
    const base = {
      GEMINATION_GOOGLE_ACCOUNT: account.email,
      ...(account.modeId === undefined ? {} : { GEMINATION_ASIDE_MODE_ID: account.modeId }),
    };
    if ("browser" in account && account.browser === "abkit") {
      const binary = findAbkitHost(account.executable, environment);
      if (!binary) throw new ProviderError(`Pool account ${account.id}: install ABKit (https://stencil.so/abkit.sh) or set executable to its ABHost.`);
      const abkit: AbkitTarget = { executable: resolve(binary), dataDir: resolve(account.dataDir ?? defaultDataDir), profile: account.profile ?? account.id };
      claimDirectory(account.id, abkit.dataDir, true);
      return { id: account.id, driverPath: join(import.meta.dir, "abkit-driver.ts"), abkit, binding: {
        ...base, GEMINATION_BROWSER: "abkit", GEMINATION_ABKIT_BIN: abkit.executable, GEMINATION_ABKIT_DATA_DIR: abkit.dataDir,
        GEMINATION_ABKIT_PROFILE: abkit.profile, ...(unsafeProfileLocation() ? { GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: "1" } : {}),
      } };
    }
    if (!("browser" in account)) {
      const binary = Bun.which(account.asideBin ?? "aside", { PATH: environment.PATH });
      if (!binary) throw new ProviderError(`Pool account ${account.id}: install Aside or set asideBin to its executable.`);
      return { id: account.id, driverPath: join(import.meta.dir, "aside-driver.ts"), binding: {
        ...base, GEMINATION_ASIDE_BIN: resolve(binary), GEMINATION_ASIDE_PROFILE: account.asideProfile,
      } };
    }
    if (account.browser === "ego-lite" && process.platform !== "darwin" && process.platform !== "win32") {
      throw new ProviderError("ego lite is available only on macOS and Windows.");
    }
    const binary = findChromium({ kind: account.browser, override: account.executable }, environment);
    if (!binary) throw new ProviderError(`Pool account ${account.id}: install the selected browser or set executable.`);
    const profileDir = account.profileDir ?? join(configDir, "provider", "pools", config.id, account.id, "browser-profile");
    claimDirectory(account.id, profileDir, false);
    const proxy = account.proxy === undefined ? undefined : resolveBrowserProxy(config.proxies[account.proxy]!, environment);
    const launch: ChromiumLaunch = { executable: resolve(binary), profileDir: resolve(profileDir), headless: account.headless ?? false, ...(proxy ? { proxy } : {}) };
    return { id: account.id, driverPath: join(import.meta.dir, "chromium-driver.ts"), launch, binding: {
      ...base, GEMINATION_BROWSER: account.browser, GEMINATION_CHROME_BIN: launch.executable,
      GEMINATION_BROWSER_PROFILE_DIR: launch.profileDir, GEMINATION_BROWSER_HEADLESS: launch.headless ? "1" : "0",
      ...(unsafeProfileLocation() ? { GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: "1" } : {}),
      ...(proxy ? browserProxyEnvironment(proxy) : {}),
    } };
  });
  // Read-only checks cover daily profiles and ownership as well as aliases.
  // Resolve every selected member and secret before making any profile changes.
  const withDataDir = (member: ProviderPoolMember, abkit: AbkitTarget, dataDir: string): ProviderPoolMember =>
    ({ ...member, abkit: { ...abkit, dataDir }, binding: { ...member.binding, GEMINATION_ABKIT_DATA_DIR: dataDir } });
  members = members.map(member => {
    if (member.abkit) return withDataDir(member, member.abkit, abkitDataDirectory(member.abkit.dataDir, { checkOnly: true }));
    if (!member.launch) return member;
    const profileDir = dedicatedDirectory(member.launch.profileDir, member.launch.executable, {
      checkOnly: true, requireOwned: member.binding.GEMINATION_BROWSER === "ego-lite" && options.accountId === undefined,
    });
    return { ...member, launch: { ...member.launch, profileDir }, binding: { ...member.binding, GEMINATION_BROWSER_PROFILE_DIR: profileDir } };
  });
  if (options.claimProfiles) members = members.map(member => {
    // Members that share a data dir claim it once; the next finds the claim.
    if (member.abkit) return withDataDir(member, member.abkit, abkitDataDirectory(member.abkit.dataDir));
    if (!member.launch) return member;
    const profileDir = dedicatedDirectory(member.launch.profileDir, member.launch.executable, {
      requireOwned: member.binding.GEMINATION_BROWSER === "ego-lite",
    });
    return { ...member, launch: { ...member.launch, profileDir }, binding: { ...member.binding, GEMINATION_BROWSER_PROFILE_DIR: profileDir } };
  });
  const bootstrap: ProviderPoolBootstrap = {
    version: 1, id: config.id, maxConcurrentPerEgress: config.maxConcurrentPerEgress,
    accounts: members.map(({ id, driverPath, binding }) => ({ id, driverPath, binding })),
  };
  if (Buffer.byteLength(JSON.stringify(bootstrap)) > MAX_POOL_CONFIG_BYTES) throw new ProviderError("Resolved provider pool bootstrap exceeds 1 MiB.");
  return { bootstrap, members };
}
